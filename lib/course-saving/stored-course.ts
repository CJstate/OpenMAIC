/**
 * Courses this tab writes without having them on screen: one added with its
 * content, and a change to one on the server, such as the address of a picture
 * that was stored after the user left.
 */
import type { AppDocument } from '@/lib/document-store/persistence-types';
import { getDocumentStore } from '@/lib/document-store/store';
import type { Scene } from '@/lib/types/stage';
import { isStageDeleted } from '@/lib/utils/deleted-stages';
import { sendCommand } from '@/lib/utils/runtime-command';
import {
  createRuntimeClient,
  RuntimeApiError,
  type AddCourseBody,
} from '@/runtime/contract/generated/sdk';

import { planCourseEdit, type CourseContent } from './course-edit-plan';
import { savingFetch } from './course-saver';

/** How often the course is read again when a page changes meanwhile. */
const MAX_READS = 6;

/** Makes its change in place, and answers whether it changed anything. */
export type CourseChange = (content: { stage: CourseContent['stage']; scenes: Scene[] }) => boolean;

export interface StoredCourses {
  /**
   * Add a course with its content. Refused with the code `COURSE_EXISTS`,
   * `COURSE_DELETED` or `COURSE_ID_TAKEN` when its id was used before.
   */
  add(document: AppDocument): Promise<void>;
  /**
   * Read the course, let `change` make its change, and save what came of it. A
   * page someone else wrote since the read is not written over: the course is
   * read and changed again. False when there was nothing to change, or the
   * course is gone.
   */
  change(stageId: string, change: CourseChange): Promise<boolean>;
}

export function storedCoursesOver(server: {
  fetch: typeof fetch;
  loadDocument(stageId: string): Promise<AppDocument | null>;
}): StoredCourses {
  const runtime = createRuntimeClient({ baseUrl: '/api', fetch: server.fetch });

  /** The revision of each page, or null for a course that is gone or not this owner's. */
  async function revisions(id: string): Promise<Map<string, number> | null> {
    try {
      const { owned, scenes } = await runtime.getCourseSnapshot({ id });
      return owned ? new Map(scenes.map((scene) => [scene.id, scene.seq])) : null;
    } catch (error) {
      if (error instanceof RuntimeApiError && error.status === 404) return null;
      throw error;
    }
  }

  return {
    async add(document) {
      const { id } = document.stage;
      await sendCommand('add-course', (idempotencyKey) =>
        runtime.addCourse({ id, idempotencyKey, body: document as unknown as AddCourseBody }),
      );
    },

    async change(stageId, change) {
      for (let read = 0; read < MAX_READS; read += 1) {
        // Before the pages: one written in between is then refused, not overwritten.
        const seqs = await revisions(stageId);
        const stored = seqs && (await server.loadDocument(stageId));
        if (!stored) return false;
        const { stage } = stored;
        const scenes = stored.scenes as Scene[];
        const content = structuredClone({ stage, scenes });
        if (!change(content)) return false;
        const plan = planCourseEdit(
          {
            pages: new Map(
              scenes.map((scene) => [
                scene.id,
                { scene, order: scene.order, seq: seqs.get(scene.id) ?? null },
              ]),
            ),
            gone: new Set(),
            stage,
            outline: undefined,
          },
          content,
          {
            pages: new Set(scenes.map(({ id }) => id)),
            structure: false,
            stage: true,
            outline: false,
          },
        );
        if (!plan) return true;
        // A page added between the two reads.
        if (plan.unknown.length > 0) continue;
        if (isStageDeleted(stageId)) return false;
        try {
          await sendCommand('edit-course', (idempotencyKey) =>
            runtime.editCourse({ id: stageId, idempotencyKey, body: plan.body }),
          );
          return true;
        } catch (error) {
          if (!(error instanceof RuntimeApiError) || error.code !== 'COURSE_CONFLICT') throw error;
        }
      }
      throw new Error(`Course ${stageId} keeps changing on the server`);
    },
  };
}

/** Those of whoever has this page open. */
export const storedCourses = storedCoursesOver({
  fetch: savingFetch,
  loadDocument: (stageId) =>
    getDocumentStore().loadDocument(stageId) as Promise<AppDocument | null>,
});
