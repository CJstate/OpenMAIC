/**
 * Tabs and the agent changing one course at random, over a network that drops
 * out and loses answers. Every change adds a word to the title of a page, after
 * the words the writer saw there, so a word that is missing at the end was
 * overwritten by a writer who had not seen it, unless a user chose that.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/course-saving/page-conflict-notice', () => ({ askAboutPage: () => undefined }));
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

import { getOwnerScopedDocumentStore } from '@/lib/server/agent-runtime/owner-scoped-documents';
import type { Scene } from '@/lib/types/stage';

import { bootKernel, SERVICE_KEY, type Kernel } from '../kernel/server/_kernel';
import { installTabFetch, openTab, page, storedCourse, type Tab } from './_tabs';

const PAGES = ['a', 'b', 'c', 'd', 'e', 'f'];
const words = (title: string | undefined) => title?.split(' ').filter(Boolean) ?? [];

describe.skipIf(!process.env.PG_CONTRACT_URL)('writers that interleave at random', () => {
  let kernel: Kernel;

  beforeAll(async () => {
    kernel = await bootKernel('openmaic_course_interleaving_test');
  });
  afterAll(() => kernel?.close());
  beforeEach(() => {
    vi.stubEnv('OWNER_SINGLE_USER', undefined);
    vi.stubEnv('OPENMAIC_RUNTIME_URL', kernel.connection.url);
    vi.stubEnv('OPENMAIC_RUNTIME_SERVICE_KEY', SERVICE_KEY);
    for (const level of ['info', 'log', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation(() => {});
    }
    installTabFetch();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([1, 2, 3, 4])(
    'lose no change nobody gave up (seed %i)',
    async (first) => {
      let seed = first * 7919;
      const random = (limit: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return (seed >> 8) % limit;
      };
      const visitor = crypto.randomUUID();
      const ownerId = `anon:${visitor}`;
      const id = `random-${process.pid}-${first}`;
      const documents = await getOwnerScopedDocumentStore(ownerId);
      await documents.saveDocument({
        stage: { id, name: 'Plants', createdAt: 1, updatedAt: 1 },
        scenes: PAGES.map((name, index) => page(id, name, index + 1, `${name}0`)),
        outline: { outlines: [], generationComplete: true, createdAt: 1, updatedAt: 1 },
      } as never);
      const stored = () => storedCourse(ownerId, id);

      /** Every word written, and those a user deleted or gave up for another version. */
      const written = new Set(PAGES.map((name) => `${name}0`));
      const givenUp = new Set<string>();
      const pause = () => new Promise((resolve) => setTimeout(resolve, random(12)));

      const edit = (tab: Tab, name: string, step: number) => {
        const pages = tab.pages();
        const target = pages[random(pages.length || 1)];
        const word = `${name}-${step}`;
        const action = random(10);
        if (!target || action === 0) {
          const added = `${name}-page-${step}`;
          tab.add(added, target?.id ?? '');
          if (!tab.title(added)) return;
          tab.retitle(added, word);
        } else if (action === 1 && pages.length > 3) {
          words(target.title).forEach((seen) => givenUp.add(seen));
          tab.remove(target.id);
          return;
        } else if (action === 2) {
          const ids = pages.map((scene) => scene.id);
          ids.splice(random(ids.length), 0, ...ids.splice(random(ids.length), 1));
          tab.reorder(ids);
          return;
        } else {
          tab.retitle(target.id, `${target.title} ${word}`);
        }
        written.add(word);
      };
      const user = async (tab: Tab, name: string) => {
        for (let step = 0; step < 20; step += 1) {
          edit(tab, name, step);
          const weather = random(8);
          tab.network.offline = weather === 0;
          if (weather === 1) tab.network.loseAnswers = 1;
          await pause();
          await tab.run(() => tab.stage.flushStageSave()).catch(() => undefined);
        }
        tab.network.offline = false;
        tab.network.loseAnswers = 0;
      };
      const agent = async () => {
        for (let step = 0; step < 20; step += 1) {
          await pause();
          const { ids } = await stored();
          const word = `agent-${step}`;
          await documents.mutateScene(id, ids[random(ids.length)]!, (latest) => {
            if (!latest) return null;
            written.add(word);
            return { ...latest, title: `${latest.title} ${word}` };
          });
        }
      };

      const tabs: Tab[] = [];
      for (let index = 0; index < 3; index += 1) {
        const tab = await openTab(() => `anonymous_id=${visitor}`);
        await tab.open(id);
        tabs.push(tab);
      }
      await Promise.all([...tabs.map((tab, index) => user(tab, `u${index}`)), agent()]);

      // The users answer what they were asked, one after the other.
      let questions = 0;
      for (const tab of tabs) {
        await tab.settle();
        for (let conflict = tab.conflicts()[0]; conflict; conflict = tab.conflicts()[0]) {
          questions += 1;
          const { sceneId } = conflict;
          const theirs = words((await stored()).titles[sceneId]);
          const mine = words(tab.title(sceneId));
          const keep = random(2) ? 'mine' : 'theirs';
          const [kept, dropped] = keep === 'mine' ? [mine, theirs] : [theirs, mine];
          dropped.filter((word) => !kept.includes(word)).forEach((word) => givenUp.add(word));
          await tab.choose(conflict, keep);
          await tab.settle();
        }
      }
      for (const tab of tabs) await tab.settle();

      const course = await stored();
      const found = Object.values(course.titles).flatMap(words);
      expect([...written].filter((word) => !givenUp.has(word) && !found.includes(word))).toEqual(
        [],
      );
      expect(new Set(found).size).toBe(found.length);
      expect(new Set(course.scenes.map((scene: Scene) => scene.order)).size).toBe(
        course.ids.length,
      );
      // The run was one worth making.
      expect(questions).toBeGreaterThan(0);
      // How many words are left depends on which pages the users deleted, and when.
      expect(written.size).toBeGreaterThan(40);
      expect(found.length).toBeGreaterThan(0);

      const again = await openTab(() => `anonymous_id=${visitor}`);
      await again.open(id);
      expect(again.pages().map(({ id: sceneId, title }) => [sceneId, title])).toEqual(
        course.scenes.map(({ id: sceneId, title }) => [sceneId, title]),
      );
    },
    60_000,
  );
});
