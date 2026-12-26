/**
 * Two writers at once, end to end (see `_tabs.ts`): what the editor settles
 * alone, what it asks, and a random run that looks for a lost change.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { asked } = vi.hoisted(() => ({ asked: [] as unknown[] }));
vi.mock('@/lib/course-saving/page-conflict-notice', () => ({
  askAboutPage: (conflict: unknown) => asked.push(conflict),
}));
vi.mock('@/lib/utils/chat-storage-lock', () => ({
  withRuntimeStorageSharedLock: (callback: () => unknown) => callback(),
  withRuntimeStorageExclusiveLockUntilSettled: (callback: () => unknown) => callback(),
}));
vi.mock('@/lib/utils/chat-storage', () => ({
  ChatStorageLockUnavailableError: class extends Error {},
  saveChatSessions: vi.fn().mockResolvedValue(undefined),
  loadChatSessions: vi.fn().mockResolvedValue([]),
  deleteChatSessions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/document-store/current-scene', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-store/current-scene')>()),
  saveCurrentScene: vi.fn().mockResolvedValue(undefined),
  loadCurrentScene: vi.fn().mockResolvedValue(null),
}));

import type { PageConflict } from '@/lib/course-saving/course-saver';
import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { Scene } from '@/lib/types/stage';

import { bootKernel, SERVICE_KEY, type Kernel } from '../kernel/server/_kernel';
import { installTabFetch, openTab, page, storedCourse, type Tab } from './_tabs';

describe.skipIf(!process.env.PG_CONTRACT_URL)('two writers of one course', () => {
  let kernel: Kernel;
  let ownerId: string;
  let cookie: string;
  let id: string;
  let serial = 0;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_conflicts_test');
  });
  afterAll(() => kernel?.close());

  beforeEach(async () => {
    asked.length = 0;
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    installTabFetch();
    const visitor = crypto.randomUUID();
    cookie = `anonymous_id=${visitor}`;
    ownerId = `anon:${visitor}`;
    id = `shared-${process.pid}-${(serial += 1)}`;
    await (
      await documents()
    ).saveDocument({
      stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
      scenes: [page(id, 'a', 1), page(id, 'b', 2), page(id, 'c', 3)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const documents = () => getOwnerScopedDocumentStore(ownerId);
  const stored = () => storedCourse(ownerId, id);
  const tab = async (): Promise<Tab> => {
    const opened = await openTab(() => cookie);
    await opened.open(id);
    return opened;
  };
  const question = async () => {
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    return asked[0] as PageConflict;
  };
  const choose = (who: Tab, conflict: PageConflict, keep: 'mine' | 'theirs') =>
    who.choose(conflict, keep);

  async function bothRetitle() {
    const [one, two] = [await tab(), await tab()];
    one.retitle('a', 'By one');
    await one.settle();
    two.retitle('a', 'By two');
    two.retitle('b', 'Also by two');
    await two.settle();
    return { two, conflict: await question() };
  }

  it('asks which version stays when both tabs changed the page, and saves the rest', async () => {
    const { two, conflict } = await bothRetitle();
    expect(conflict).toMatchObject({ sceneId: 'a', kind: 'changed', position: 1 });
    expect((await stored()).titles).toMatchObject({ a: 'By one', b: 'Also by two' });
    // Nothing is lost by accident while the question is open.
    expect(two.title('a')).toBe('By two');
    expect(two.stage.hasUnsavedSceneEdit(id, 'a')).toBe(true);
    two.retitle('c', 'Saved meanwhile');
    await two.settle();
    expect((await stored()).titles.c).toBe('Saved meanwhile');
    expect(two.close()).toEqual({ asked: true });
  });

  it('keeps mine', async () => {
    const { two, conflict } = await bothRetitle();
    await choose(two, conflict, 'mine');
    expect((await stored()).titles.a).toBe('By two');
    expect(two.stage.hasUnsavedSceneEdit(id, 'a')).toBe(false);
  });

  it('deletes a page that was deleted here while the question was open', async () => {
    const { two, conflict } = await bothRetitle();
    two.remove('a');
    await two.settle();
    expect((await stored()).ids).toEqual(['a', 'b', 'c']);
    await choose(two, conflict, 'mine');
    expect((await stored()).ids).toEqual(['b', 'c']);
  });

  it('brings back such a page when the other version is chosen', async () => {
    const { two, conflict } = await bothRetitle();
    two.remove('a');
    await two.settle();
    await choose(two, conflict, 'theirs');
    expect(two.title('a')).toBe('By one');
    expect(await stored()).toMatchObject({ ids: ['a', 'b', 'c'], titles: { a: 'By one' } });
  });

  it('takes the other version, and undo brings mine back', async () => {
    const { two, conflict } = await bothRetitle();
    await choose(two, conflict, 'theirs');
    expect(two.title('a')).toBe('By one');
    two.retitle('a', 'Edited after');
    await two.settle();
    expect((await stored()).titles.a).toBe('Edited after');
    expect(asked).toHaveLength(1);
  });

  it('asks before it deletes a page that was changed elsewhere', async () => {
    const [one, two] = [await tab(), await tab()];
    one.retitle('b', 'By one');
    await one.settle();
    two.remove('b');
    await two.settle();
    const conflict = await question();
    expect(conflict).toMatchObject({ sceneId: 'b', kind: 'removed-here', position: 2 });
    expect((await stored()).titles.b).toBe('By one');
    await choose(two, conflict, 'theirs');
    expect(two.pages().map((scene) => scene.id)).toEqual(['a', 'b', 'c']);
    two.remove('b');
    await two.settle();
    expect((await stored()).ids).toEqual(['a', 'c']);
  });

  it('asks about an edited page that was deleted elsewhere', async () => {
    const [one, two] = [await tab(), await tab()];
    one.remove('b');
    await one.settle();
    two.retitle('b', 'By two');
    await two.settle();
    const conflict = await question();
    expect(conflict).toMatchObject({ sceneId: 'b', kind: 'removed-there', position: 2 });
    await choose(two, conflict, 'mine');
    expect(await stored()).toMatchObject({ ids: ['a', 'b', 'c'], titles: { b: 'By two' } });
  });

  it('does not ask when the agent only saved the page again unchanged', async () => {
    const one = await tab();
    const store = await documents();
    await store.saveDocument((await store.loadDocument(id))!);
    one.retitle('a', 'By the user');
    await one.settle();
    expect((await stored()).titles.a).toBe('By the user');
    expect(asked).toHaveLength(0);
  });

  it('joins the narration the agent stored with the text the user edited', async () => {
    const one = await tab();
    const actions = [{ id: 's1', type: 'speech', text: 'Hello', audioId: 'asset-1' }];
    await (
      await documents()
    ).putScene(id, { ...page(id, 'a', 1), actions } as unknown as Scene as never);
    one.retitle('a', 'By the user');
    await one.settle();
    expect((await stored()).scenes[0]).toMatchObject({ title: 'By the user', actions });
    expect(one.pages()[0]).toMatchObject({ title: 'By the user', actions });
    expect(asked).toHaveLength(0);
  });

  it.each([
    ['saved', true],
    ['still waiting', false],
  ])(
    'keeps asking about a course that was left, with a later edit %s',
    async (_when, settled) => {
      const { two, conflict } = await bothRetitle();
      const other = `${id}-other`;
      await (
        await documents()
      ).saveDocument({
        stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
        scenes: [page(other, 'x', 1)],
        outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
      } as never);
      two.retitle('a', 'By two, later');
      if (settled) await two.settle();
      await two.open(other);
      const wouldLose = () => two.run(async () => two.stage.writePendingChangesForUnload());
      expect(await wouldLose()).toBe(true);

      let cut = true;
      two.network.before = ({ method, path }) => {
        if (cut && method !== 'GET' && path.endsWith('/edit'))
          throw new TypeError('Failed to fetch');
      };
      const { saveAfterChoice } = await two.run(() => import('@/lib/course-saving/open-course'));
      await two.run(() => conflict.saver.settleConflict(conflict, 'mine'));
      const saved = two.run(() => saveAfterChoice(conflict));
      expect(await wouldLose()).toBe(true);
      cut = false;
      await saved;
      expect((await stored()).titles.a).toBe('By two, later');
      expect(await wouldLose()).toBe(false);
    },
    20_000,
  );

  it('goes on saving a course that was left while offline', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    let cut = true;
    one.network.before = ({ method }) => {
      if (cut && method !== 'GET') throw new TypeError('Failed to fetch');
    };
    one.retitle('a', 'Left behind');
    await one.open(other);
    expect(one.close).toBeTypeOf('function');
    cut = false;
    await vi.waitFor(async () => expect((await stored()).titles.a).toBe('Left behind'), 5_000);
    expect((await storedCourse(ownerId, other)).ids).toEqual(['x']);
  });

  it('saves what was left behind also when the course is opened again before', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    let cut = true;
    one.network.before = ({ method }) => {
      if (cut && method !== 'GET') throw new TypeError('Failed to fetch');
    };
    one.retitle('a', 'Left behind');
    await one.open(other);
    await one.open(id);
    expect(one.title('a')).toBe('Page a');
    cut = false;
    await vi.waitFor(async () => expect((await stored()).titles.a).toBe('Left behind'), 5_000);
    one.retitle('b', 'After it was opened again');
    await one.settle();
    expect((await stored()).titles).toMatchObject({
      a: 'Left behind',
      b: 'After it was opened again',
    });
  });

  it('keeps what others wrote on a page left behind whose saves lose their answers', async () => {
    const one = await tab();
    const other = `${id}-other`;
    await (
      await documents()
    ).saveDocument({
      stage: { id: other, name: 'Other', createdAt: 1, updatedAt: 1 },
      scenes: [page(other, 'x', 1)],
      outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
    } as never);
    // The tab knows the page's revision, so its next save is refused.
    one.retitle('a', 'First');
    await one.settle();
    const actions = [{ id: 's1', type: 'speech', text: 'Hello', audioId: 'asset-1' }];
    await (
      await documents()
    ).putScene(id, { ...page(id, 'a', 1, 'First'), actions } as unknown as Scene as never);
    let edits = 0;
    one.network.before = ({ path }) => {
      if (!path.endsWith('/edit')) return;
      edits += 1;
      // The first is refused; the second joins both changes, and is sent twice.
      if (edits === 2) one.network.loseAnswers = 2;
    };
    one.retitle('a', 'Left behind');
    await one.open(other);
    // Sent twice in vain, then again by the next attempt.
    await vi.waitFor(() => expect(edits).toBeGreaterThanOrEqual(4), 5_000);
    await vi.waitFor(() => expect(one.close()).toEqual({ asked: false }), 5_000);
    expect((await stored()).scenes[0]).toMatchObject({ title: 'Left behind', actions });
  }, 20_000);

  /**
   * Three tabs, each with its own pages to edit, and an agent, all adding,
   * editing, moving and removing at random over a network that loses answers.
   * Every page has one author, so whatever its author saved last must be there.
   */
  it.each([1, 2, 3, 4])(
    'loses no saved change in a random run (%i)',
    async (seed) => {
      let state = seed * 7919;
      const random = (below: number) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return Math.floor((state / 2147483648) * below);
      };
      const tabs = [await tab(), await tab(), await tab()];
      /** Page → its title, or null once its author removed it. */
      const expected = new Map<string, string | null>();
      const own = tabs.map((_, index) => [['a', 'b', 'c'][index]!]);
      for (const [index, pages] of own.entries()) expected.set(pages[0]!, `Page ${'abc'[index]}`);
      let step = 0;

      const act = async (index: number) => {
        const who = tabs[index]!;
        const mine = own[index]!.filter((sceneId) => expected.get(sceneId) !== null);
        const target = mine[random(mine.length)]!;
        const title = `t${index}-${(step += 1)}`;
        switch (random(6)) {
          case 0: {
            const added = `p${index}-${step}`;
            who.add(added, target);
            own[index]!.push(added);
            expected.set(added, `Page ${added}`);
            break;
          }
          case 1:
            if (mine.length < 2) break;
            who.remove(target);
            expected.set(target, null);
            break;
          case 2: {
            const ids = who.pages().map((scene) => scene.id);
            const [moved] = ids.splice(random(ids.length), 1);
            ids.splice(random(ids.length + 1), 0, moved!);
            who.reorder(ids);
            break;
          }
          default:
            who.retitle(target, title);
            expected.set(target, title);
        }
        if (random(4) === 0) who.network.loseAnswers = 1 + random(3);
        if (random(2) === 0) await who.settle();
      };
      const agent = async (round: number) => {
        const sceneId = `agent-${round}`;
        await (await documents()).putScene(id, page(id, sceneId, 1_000 + round, sceneId));
        expected.set(sceneId, sceneId);
      };

      for (let round = 0; round < 15; round += 1) {
        await Promise.all([act(0), act(1), act(2), ...(round % 5 === 0 ? [agent(round)] : [])]);
      }
      for (const who of tabs) {
        who.network.loseAnswers = 0;
        await who.settle();
      }

      const { titles, scenes } = await stored();
      expect(titles).toEqual(
        Object.fromEntries([...expected].filter(([, title]) => title !== null)),
      );
      expect(new Set(scenes.map((scene) => scene.order)).size).toBe(scenes.length);
      expect(asked).toHaveLength(0);
    },
    60_000,
  );
});
