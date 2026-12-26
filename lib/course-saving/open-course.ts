/** The savers (`savers.ts`) over the stage store. */
import { recordAgentChange } from '@/lib/edit/course-edit';
import { applyKnownMediaAllocations } from '@/lib/media/reconcile-scene-media';
import {
  flushStageSave,
  markStagePersistenceDirty,
  saveCourseLeftBehind,
  useStageStore,
} from '@/lib/store/stage';
import type { Scene } from '@/lib/types/stage';
import { isStageWriteStale, stageDeletionEpoch } from '@/lib/utils/deleted-stages';

import type { CourseContent, CourseOutlineState } from './course-edit-plan';
import { CourseSaver, type CourseSource, type PageConflict } from './course-saver';
import { courseSaver, recordQuestion, setCourseSaver } from './savers';

/** The prompt is loaded when there is something to ask. */
function askAbout(conflict: PageConflict): void {
  recordQuestion(conflict.saver);
  void import('./page-conflict-notice')
    .then((module) => module.askAboutPage(conflict))
    .catch(() => undefined);
}

export function outlineStateOf(
  outline: CourseOutlineState | undefined,
): CourseOutlineState | undefined {
  return (
    outline && {
      outlines: outline.outlines,
      generationComplete: !!outline.generationComplete,
    }
  );
}

/**
 * The course was read whole. The read does not say the revisions of its pages.
 * `seqs` are those a read before it gave; without them the freshness sync brings
 * them, and until then a page is read before it is written.
 */
export function openCourseSaver(
  stageId: string,
  content: CourseContent,
  seqs?: ReadonlyMap<string, number>,
): CourseSaver {
  const saver = saverOver(stageId, content, seqs);
  setCourseSaver(saver);
  return saver;
}

/** A saver that starts from this content of the server, without being the one of the open course. */
export function saverOver(
  stageId: string,
  content: CourseContent,
  seqs: ReadonlyMap<string, number> = new Map(),
): CourseSaver {
  return new CourseSaver(
    stageId,
    {
      pages: new Map(
        content.scenes.map((scene) => [
          scene.id,
          { scene, order: scene.order, seq: seqs.get(scene.id) ?? null },
        ]),
      ),
      gone: new Set(),
      stage: content.stage,
      outline: outlineStateOf(content.outline),
    },
    askAbout,
  );
}

/** What this tab holds of the course, with the media stored meanwhile in its place. */
function withStoredMedia(stageId: string, content: CourseContent): CourseContent {
  const applied = applyKnownMediaAllocations(stageId, content.stage, content.scenes);
  if (!applied) return content;
  return { ...content, stage: applied.stage ?? content.stage, scenes: applied.scenes };
}

function withPages(scenes: readonly Scene[], pages: ReadonlyMap<string, Scene | null>): Scene[] {
  const held = new Set(scenes.map((scene) => scene.id));
  const next = scenes.flatMap((scene) => {
    const page = pages.get(scene.id);
    return page === null ? [] : [page ?? scene];
  });
  for (const [id, page] of pages) if (page && !held.has(id)) next.push(page);
  return next.sort((a, b) => a.order - b.order);
}

/** One for each saver, so an open question sees what was edited after it was asked. */
const sources = new WeakMap<CourseSaver, ReturnType<typeof newSource>>();

/**
 * The course on screen while it is open in this saver, else `content`: what the
 * caller holds of it. What a course held when it was `left` stays: a save that
 * began before that is older.
 */
export function courseSource(
  saver: CourseSaver,
  content: CourseContent,
  left = false,
): CourseSource {
  const source = sources.get(saver) ?? newSource(saver, content);
  sources.set(saver, source);
  source.hold(content, left);
  return source;
}

function newSource(saver: CourseSaver, initial: CourseContent) {
  const { stageId } = saver;
  let content = initial;
  let hasLeft = false;
  const live = () => {
    const state = useStageStore.getState();
    return state.stage?.id === stageId && courseSaver(stageId) === saver ? state : null;
  };
  return {
    hold(next: CourseContent, left: boolean) {
      if (hasLeft && !left) return;
      content = next;
      hasLeft = left;
    },
    read() {
      const state = live();
      if (state?.stage) {
        const { stage, scenes, outlines, generationComplete } = state;
        content = { stage, scenes, outline: { outlines, generationComplete } };
      }
      return withStoredMedia(stageId, content);
    },
    replacePages(pages: ReadonlyMap<string, Scene | null>) {
      content = { ...content, scenes: withPages(content.scenes, pages) };
      const before = live();
      if (!before) return;
      const scenes = withPages(before.scenes, pages);
      const kept = scenes.some((scene) => scene.id === before.currentSceneId);
      useStageStore.setState({
        scenes,
        stageSyncApplied: before.stageSyncApplied + 1,
        ...(kept ? {} : { currentSceneId: scenes.at(-1)?.id ?? null }),
      });
      // A step of its own, like what the sync brings: undo reaches the version it replaced.
      recordAgentChange(before);
    },
  };
}

/** Save what the user chose, now when the course is still open. */
export async function saveAfterChoice(conflict: PageConflict): Promise<void> {
  const { saver, source, sceneId, kind } = conflict;
  // A page deleted here while the question was open is one to remove now.
  const structure =
    kind !== 'changed' || !source.read().scenes.some((scene) => scene.id === sceneId);
  const isOpen =
    courseSaver(saver.stageId) === saver && useStageStore.getState().stage?.id === saver.stageId;
  if (isOpen) {
    markStagePersistenceDirty([
      { kind: 'scene', sceneId },
      ...(structure ? [{ kind: 'structure' } as const] : []),
    ]);
    // What fails stays in the queue of the open course.
    await flushStageSave().catch(() => undefined);
    return;
  }
  const epoch = stageDeletionEpoch(saver.stageId);
  await saveCourseLeftBehind(saver.stageId, async () => {
    await saver.save(
      source,
      { pages: new Set([sceneId]), structure, stage: false, outline: false },
      () => isStageWriteStale(saver.stageId, epoch),
    );
    return true;
  });
}
