/**
 * Saves the changes of one opened course through the Runtime's edit command.
 *
 * - A save sends what differs from the server's copy this tab knows
 *   (`course-edit-plan.ts`). Saves of a course follow one another.
 * - When the server answers that a page has moved on, that page is read and
 *   compared with the copy it was changed from. What only one side changed is
 *   kept from that side, silently. When both changed the same thing, the page
 *   is held back and the user chooses (`page-conflicts.ts`); the rest is saved.
 * - When an answer is lost, the same command goes out again with the same key
 *   before anything newer, so it is applied once.
 */
import { mergePage, isSamePage } from '@/lib/edit/scene-echo';
import { hydratePBLScenesFromRuntime } from '@/lib/pbl/v2/runtime/hydration';
import { newCommandId } from '@/lib/utils/command-id';
import { isAnswerLost, sendCommand } from '@/lib/utils/runtime-command';
import { fetchScenesByIds, fetchStageManifest, sceneSeqOf } from '@/lib/workbench/stage-freshness';
import type { Scene } from '@/lib/types/stage';
import {
  createRuntimeClient,
  IDEMPOTENCY_KEY_HEADER,
  RuntimeApiError,
} from '@/runtime/contract/generated/sdk';

import {
  forgetPage,
  planCourseEdit,
  recordAppliedEdit,
  type CourseChanges,
  type CourseContent,
  type CourseCopy,
  type CourseEditPlan,
} from './course-edit-plan';

/**
 * How many bytes of request bodies may be on their way as keepalive requests,
 * which outlive the page. Browsers refuse more than 64 KiB in total; the rest
 * is left for other keepalive requests of the page.
 */
export const KEEPALIVE_BUDGET_BYTES = 48 * 1024;

let keepaliveBytes = 0;
/** The commands with a request on its way now that outlives the page. */
const outliving = new Set<string>();

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/** A small save goes on when the page closes while it is on its way. */
export const savingFetch: typeof fetch = async (url, init) => {
  const bytes = typeof init?.body === 'string' ? byteLength(init.body) : Infinity;
  const keepalive = keepaliveBytes + bytes <= KEEPALIVE_BUDGET_BYTES;
  const key = new Headers(init?.headers).get(IDEMPOTENCY_KEY_HEADER);
  if (keepalive) keepaliveBytes += bytes;
  if (keepalive && key) outliving.add(key);
  try {
    return await fetch(url, { ...init, credentials: 'include', keepalive });
  } finally {
    if (keepalive) keepaliveBytes -= bytes;
    if (key) outliving.delete(key);
  }
};

/** No token: the web server resolves the owner from the page's own identity. */
const runtime = createRuntimeClient({ baseUrl: '/api', fetch: savingFetch });

/** Where the pages being saved live: the store of the open course, or what a course left behind held. */
export interface CourseSource {
  read(): CourseContent;
  /** Put these pages in place of the ones held; `null` takes a page out. */
  replacePages(pages: ReadonlyMap<string, Scene | null>): void;
}

export type PageConflictKind =
  /** Both changed the page. */
  | 'changed'
  /** Removed here, changed on the server. */
  | 'removed-here'
  /** Changed here, removed on the server. */
  | 'removed-there';

export interface PageConflict {
  readonly saver: CourseSaver;
  readonly source: CourseSource;
  readonly sceneId: string;
  readonly kind: PageConflictKind;
  /** Where the page stands in the course, from 1. */
  readonly position: number;
}

/** On its way, or its answer was lost and it goes out again. */
interface PendingCommand {
  readonly key: string;
  readonly plan: CourseEditPlan;
}

/** A conflict that keeps coming back is left to the save queue's next attempt. */
const MAX_ROUNDS = 6;

const isConflict = (error: unknown) =>
  error instanceof RuntimeApiError && error.code === 'COURSE_CONFLICT';

export interface UnloadSave {
  /** Leaving now would lose a change. */
  readonly losesChanges: boolean;
  /** Whether what was sent was accepted; null when nothing was sent. */
  readonly settled: Promise<boolean> | null;
}

export class CourseSaver {
  readonly conflicts = new Map<string, PageConflict>();
  private queue: Promise<unknown> = Promise.resolve();
  private command: PendingCommand | null = null;

  constructor(
    readonly stageId: string,
    private readonly copy: CourseCopy,
    private readonly onConflict: (conflict: PageConflict) => void,
  ) {}

  /**
   * Bring the server to what `source` holds. `isStale` says the course was
   * deleted since: nothing more is written, and the save answers false.
   */
  save(source: CourseSource, changes: CourseChanges, isStale: () => boolean): Promise<boolean> {
    return this.inTurn(async () => {
      await this.finishCommand(source, isStale);
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        if (isStale()) return false;
        const plan = this.plan(source.read(), changes);
        if (!plan) return true;
        if (plan.unknown.length > 0) {
          await this.reconcile(plan.unknown, source);
          continue;
        }
        const command = { key: newCommandId('edit-course'), plan };
        if (await this.send(command, source)) return true;
      }
      throw new Error(`The pages of course ${this.stageId} keep changing on the server`);
    });
  }

  /**
   * Send what is left while the page unloads: one request, started before this
   * returns. Nothing is sent when a page with a project was touched: the regular
   * save stores the learner's part of it first, which takes more than one request.
   */
  saveOnUnload(content: CourseContent, changes: CourseChanges): UnloadSave {
    const plan = this.plan(content, changes);
    // The learner's part of a project is no change of the course, so no plan names it.
    const studied = content.scenes.some(
      (scene) => scene.content.type === 'pbl' && changes.pages.has(scene.id),
    );
    if (studied) return { losesChanges: true, settled: null };
    const underway = this.command?.plan;
    // What is on its way may still land: with nothing else to say, it was undone here.
    if (!plan) return { losesChanges: this.conflicts.size > 0 || !!underway, settled: null };
    if (underway && JSON.stringify(wireOf(underway)) === JSON.stringify(wireOf(plan))) {
      // Nothing to send again; between two attempts there is no request to outlive the page.
      return { losesChanges: !outliving.has(this.command!.key), settled: null };
    }
    const bytes = byteLength(JSON.stringify(plan.body));
    if (
      plan.unknown.length > 0 ||
      plan.written.some((scene) => scene.content.type === 'pbl') ||
      keepaliveBytes + bytes > KEEPALIVE_BUDGET_BYTES
    ) {
      return { losesChanges: true, settled: null };
    }
    const settled = runtime
      .editCourse({
        id: this.stageId,
        idempotencyKey: newCommandId('edit-course'),
        body: plan.body,
      })
      .then(
        () => {
          recordAppliedEdit(this.copy, plan);
          return true;
        },
        () => false,
      );
    return {
      // Of two saves the second to arrive is refused when they share a page, and
      // what only the first one says was undone here.
      losesChanges: this.conflicts.size > 0 || !!underway,
      settled,
    };
  }

  /** What the server holds, as another read of this tab saw it. */
  recordServerPage(scene: Scene): void {
    const seq = sceneSeqOf(scene) ?? null;
    const known = this.copy.pages.get(scene.id);
    if (this.conflicts.has(scene.id)) return;
    if (known && known.seq !== null && seq !== null && seq < known.seq) return;
    this.copy.pages.set(scene.id, { scene, order: scene.order, seq });
  }

  recordServerRemoval(sceneId: string): void {
    if (!this.conflicts.has(sceneId)) forgetPage(this.copy, sceneId);
  }

  /** Fields of the course the server holds, taken into the store by the sync. */
  recordServerStage(fields: Partial<CourseCopy['stage']>): void {
    this.copy.stage = { ...this.copy.stage, ...fields };
  }

  /** The revision the page on the server had when this tab last wrote or read it. */
  knownSeq(sceneId: string): number | null | undefined {
    return this.copy.pages.get(sceneId)?.seq;
  }

  /** The user chose between two versions of a page. */
  settleConflict(conflict: PageConflict, keep: 'mine' | 'theirs'): Promise<void> {
    const { sceneId, source, kind } = conflict;
    return this.inTurn(async () => {
      if (this.conflicts.get(sceneId) !== conflict) return;
      const server = (await this.readPages([sceneId])).get(sceneId);
      // Whatever can fail comes first: the question stays open until all of it is here.
      const [shown] =
        server && keep === 'theirs'
          ? await hydratePBLScenesFromRuntime(this.stageId, [server])
          : [];
      this.conflicts.delete(sceneId);
      const known = this.copy.pages.get(sceneId);
      if (server) {
        this.copy.pages.set(sceneId, {
          scene: server,
          order: server.order,
          seq: sceneSeqOf(server) ?? null,
        });
      } else {
        forgetPage(this.copy, sceneId);
      }
      if (keep === 'mine') return;
      const local = source.read().scenes.find((scene) => scene.id === sceneId);
      // A page that comes back goes where it was.
      const order = local?.order ?? (kind === 'removed-here' ? known?.order : undefined);
      source.replacePages(
        new Map([[sceneId, shown ? { ...shown, order: order ?? shown.order } : null]]),
      );
    });
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(work, work);
    this.queue = turn.catch(() => undefined);
    return turn;
  }

  private plan(content: CourseContent, changes: CourseChanges): CourseEditPlan | null {
    return planCourseEdit(this.copy, content, changes, new Set(this.conflicts.keys()));
  }

  /** The command whose answer was lost, sent again until it has one. */
  private async finishCommand(source: CourseSource, isStale: () => boolean): Promise<void> {
    if (this.command && !isStale()) await this.send(this.command, source);
  }

  /** Whether the edit was applied. Not when a page had moved on: what is known of it is current then. */
  private async send(command: PendingCommand, source: CourseSource): Promise<boolean> {
    const { key, plan } = command;
    this.command = command;
    try {
      await sendCommand(
        'edit-course',
        (idempotencyKey) =>
          runtime.editCourse({ id: this.stageId, idempotencyKey, body: plan.body }),
        key,
      );
    } catch (error) {
      if (isAnswerLost(error)) throw error;
      this.command = null;
      if (!isConflict(error)) throw error;
      const { scenes = [], removed = [] } = plan.body;
      await this.reconcile(
        [...scenes, ...removed].map(({ id }) => id),
        source,
        new Map(plan.written.map((scene) => [scene.id, scene])),
      );
      return false;
    }
    this.command = null;
    recordAppliedEdit(this.copy, plan);
    return true;
  }

  /** The pages as the server holds them now; one that is not in the course is left out. */
  private async readPages(ids: readonly string[]): Promise<Map<string, Scene>> {
    const manifest = await fetchStageManifest(this.stageId);
    if (manifest.status === 'missing') {
      throw new RuntimeApiError(404, 'NOT_FOUND', `No course ${this.stageId} of this owner`);
    }
    if (manifest.status !== 'ok') {
      throw new Error(`Course ${this.stageId} could not be read (${manifest.status})`);
    }
    const present = new Set(manifest.manifest.scenes.map(({ id }) => id));
    const wanted = ids.filter((id) => present.has(id));
    const scenes = await fetchScenesByIds(this.stageId, wanted);
    if (scenes.length < wanted.length) {
      throw new Error(`Pages of course ${this.stageId} could not be read`);
    }
    return new Map(scenes.map((scene) => [scene.id, scene]));
  }

  /**
   * Bring what this tab knows of these pages up to date, and take into the
   * course what changed on the server and not here. `sent` is what a refused
   * save carried: found on the server, it was this tab's own.
   */
  private async reconcile(
    ids: readonly string[],
    source: CourseSource,
    sent: ReadonlyMap<string, Scene> = new Map(),
  ): Promise<void> {
    const read = await this.readPages(ids);
    // The learner's work on a project is kept apart from the page.
    const shown = new Map(
      await Promise.all(
        [...read].map(async ([id, scene]): Promise<[string, Scene]> => {
          const [folded] = await hydratePBLScenesFromRuntime(this.stageId, [scene]);
          return [id, folded!];
        }),
      ),
    );
    const { scenes } = source.read();
    const taken = new Map<string, Scene | null>();
    for (const id of ids) {
      const server = read.get(id);
      const local = scenes.find((scene) => scene.id === id);
      const known = this.copy.pages.get(id);
      const own = sent.get(id);
      const base = server && own && isSamePage(own, server) ? own : known?.scene;
      if (!server) {
        if (local && base && !isSamePage(base, local)) {
          this.hold(id, 'removed-there', source, scenes.indexOf(local));
          continue;
        }
        if (local && base) taken.set(id, null);
        forgetPage(this.copy, id);
        continue;
      }
      let merged: Scene | null | undefined;
      if (local) {
        // The place it had here counts as moved only against the place known then.
        const from = base && { ...base, order: known?.order ?? base.order };
        merged = mergePage(from, local, shown.get(id)!);
      } else if (base && isSamePage(base, server)) {
        merged = undefined;
      } else {
        merged = null;
      }
      if (merged === null) {
        this.hold(
          id,
          local ? 'changed' : 'removed-here',
          source,
          local ? scenes.indexOf(local) : -1,
        );
        continue;
      }
      this.copy.pages.set(id, {
        scene: server,
        order: server.order,
        seq: sceneSeqOf(server) ?? null,
      });
      if (merged && merged !== local) taken.set(id, merged);
    }
    if (taken.size > 0) source.replacePages(taken);
  }

  private hold(sceneId: string, kind: PageConflictKind, source: CourseSource, index: number): void {
    const { scenes } = source.read();
    const order = this.copy.pages.get(sceneId)?.order ?? 0;
    // A page that is not on screen any more is named by the place it had.
    const position = index >= 0 ? index : scenes.filter((scene) => scene.order < order).length;
    const conflict = { saver: this, source, sceneId, kind, position: position + 1 };
    this.conflicts.set(sceneId, conflict);
    this.onConflict(conflict);
  }
}

/** What an edit says, without the revisions and times that differ between two sendings. */
function wireOf({ body }: CourseEditPlan) {
  return {
    ...body,
    scenes: body.scenes?.map(({ id, content }) => ({ id, ...content, createdAt: 0, updatedAt: 0 })),
  };
}
