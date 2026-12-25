/**
 * The `courses` resource: the course library of an owner, and the courses the
 * host adds to it to read.
 *
 * A course has no event stream. Its `seq` is raised by every change of the
 * course or of one of its pages, and its snapshot lists the pages with a `seq`
 * each, so a client that kept a course reads only the pages that changed.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';
import { FolderId } from './folders';

/**
 * Not limited in length: the id of an imported course, or of one a browser
 * created, was never checked, and every course of the owner must be listed.
 */
export const CourseId = Type.String({ minLength: 1 });

const CourseName = Type.String({
  maxLength: 120,
  pattern: '\\S',
  description: 'Surrounding space is dropped.',
});

const courseFields = {
  id: CourseId,
  seq: Seq,
  name: Type.String({ description: 'May be longer than a command accepts.' }),
  description: Type.Optional(Type.String()),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  updatedAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  sceneCount: Type.Integer({ minimum: 0 }),
  folderId: Type.Optional(
    Type.String({ description: 'The folder it is filed in. Only on the owner’s own courses.' }),
  ),
  interactiveMode: Type.Optional(Type.Boolean()),
  taskEngineMode: Type.Optional(Type.Boolean()),
  owned: Type.Boolean({
    description:
      'False for a course the host adds to the library: it can be read, and every command on it answers 404.',
  }),
};

export const CourseListItem = Type.Object(courseFields);
export type CourseListItem = Static<typeof CourseListItem>;

export const CourseList = Type.Object({
  courses: Type.Array(CourseListItem),
  nextCursor: Type.Optional(
    Type.String({ description: 'Pass it as `cursor` for the next page. Absent on the last one.' }),
  ),
});
export type CourseList = Static<typeof CourseList>;

export const CourseSceneEntry = Type.Object({
  id: Type.String(),
  order: Type.Number(),
  seq: Seq,
  title: Type.String(),
  type: Type.String(),
});
export type CourseSceneEntry = Static<typeof CourseSceneEntry>;

export const CourseSnapshot = Type.Object({
  ...courseFields,
  generationComplete: Type.Boolean(),
  publishedAt: Type.Optional(
    Type.Union([Type.Number(), Type.Null()], {
      description: 'Milliseconds since 1970 for a public course, null for a private one.',
    }),
  ),
  agentIds: Type.Optional(
    Type.Array(Type.String(), { description: 'Who teaches it, of the owner’s agents.' }),
  ),
  generatedAgents: Type.Optional(
    Type.Array(Type.Record(Type.String(), Type.Unknown()), {
      description: 'The teachers made for this course, as the course format defines them.',
    }),
  ),
  scenes: Type.Array(CourseSceneEntry, { description: 'The pages, in order, without content.' }),
});
export type CourseSnapshot = Static<typeof CourseSnapshot>;

export const CourseScene = Type.Object({
  id: Type.String(),
  seq: Seq,
  content: Type.Record(Type.String(), Type.Unknown(), {
    description: 'The page as the course format (`@openmaic/dsl`) defines a scene.',
  }),
});
export type CourseScene = Static<typeof CourseScene>;

export const CourseScenes = Type.Object({
  scenes: Type.Array(CourseScene, {
    description: 'In the order asked for. A page the course does not have is left out.',
  }),
  remaining: Type.Array(Type.String(), {
    description: 'Pages asked for that did not fit into this answer: ask for them next.',
  }),
});
export type CourseScenes = Static<typeof CourseScenes>;

export const CreateCourseBody = Type.Object({
  name: CourseName,
  description: Type.Optional(Type.String({ maxLength: 4000 })),
});
export type CreateCourseBody = Static<typeof CreateCourseBody>;

export const AddCourseBody = Type.Object(
  {
    dslVersion: Type.Optional(
      Type.String({
        description:
          'The version of the format the content is in. An older one is brought up to date; without it the content is taken for the oldest.',
      }),
    ),
    stage: Type.Record(Type.String(), Type.Unknown(), {
      description: 'The course itself: `id`, as in the path, `name` and its settings.',
    }),
    scenes: Type.Array(Type.Record(Type.String(), Type.Unknown()), {
      description: 'Its pages, each as `CourseScene.content`.',
    }),
    outline: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { description: 'A whole course, as an export of one holds it.' },
);
export type AddCourseBody = Static<typeof AddCourseBody>;

export const RenameCourseBody = Type.Object({ name: CourseName });
export type RenameCourseBody = Static<typeof RenameCourseBody>;

export const MoveCourseBody = Type.Object({
  folderId: Type.Union([FolderId, Type.Null()], { description: 'null: in no folder.' }),
});
export type MoveCourseBody = Static<typeof MoveCourseBody>;

export const CopyCourseBody = Type.Object(
  {
    locale: Type.Optional(
      Type.String({ maxLength: 35, description: 'The language of the “(copy)” in its name.' }),
    ),
  },
  { additionalProperties: false },
);
export type CopyCourseBody = Static<typeof CopyCourseBody>;

export const CourseIssues = Type.Object({
  issues: Type.Array(
    Type.Object({
      id: Type.String({ description: 'The same for the same problem each time it is read.' }),
      kind: Type.String(),
      sceneId: Type.String(),
      elementId: Type.Optional(Type.String()),
      actionId: Type.Optional(Type.String()),
      severity: Type.Union([Type.Literal('error'), Type.Literal('warning')]),
      source: Type.Union([Type.Literal('document'), Type.Literal('run'), Type.Literal('runtime')]),
      evidence: Type.Optional(
        Type.Literal('local-audio-unchecked', {
          description: 'The audio may be in the owner’s browser, where only it can look.',
        }),
      ),
    }),
  ),
});
export type CourseIssues = Static<typeof CourseIssues>;

const EditedPageId = Type.String({ minLength: 1 });

export const EditCourseBody = Type.Object(
  {
    scenes: Type.Optional(
      Type.Array(
        Type.Object({
          id: EditedPageId,
          baseSeq: Type.Integer({
            minimum: 0,
            description:
              'The `seq` of the page this content was made from; 0 for a page the course does not have, one that was removed included.',
          }),
          content: Type.Record(Type.String(), Type.Unknown(), {
            description: 'The whole page, as `CourseScene.content`. It replaces the stored one.',
          }),
        }),
        { description: 'Pages to write. Each has its `order` in its content.' },
      ),
    ),
    moved: Type.Optional(
      Type.Array(Type.Object({ id: EditedPageId, order: Type.Number() }), {
        description:
          'Pages that get another position and keep the content they have, whoever wrote it last. One the course no longer has is left out.',
      }),
    ),
    removed: Type.Optional(
      Type.Array(Type.Object({ id: EditedPageId, baseSeq: Type.Integer({ minimum: 0 }) }), {
        description: 'Pages to remove. One the course no longer has counts as removed.',
      }),
    ),
    stage: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description:
          'Fields of the course itself to set, or to drop with null; the others stay as they are. Not `id`, `name` (rename the course instead), `createdAt` and `updatedAt`.',
      }),
    ),
    outline: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: 'Fields of the outline to set, or to drop with null; the others stay.',
      }),
    ),
  },
  {
    description:
      'A page is named once in all three lists. A page not named keeps its content and its position, unless a page written or moved here takes that position: it then goes after the last page.',
  },
);
export type EditCourseBody = Static<typeof EditCourseBody>;

export const DEFAULT_COURSE_PAGE = 100;

export const ListCoursesQuery = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 500,
      default: DEFAULT_COURSE_PAGE,
      description: 'How many courses a page holds.',
    }),
  ),
  cursor: Type.Optional(
    Type.String({ description: 'The `nextCursor` of the page before. Opaque.' }),
  ),
});

export const CourseScenesQuery = Type.Object({
  ids: Type.String({
    minLength: 1,
    maxLength: 16384,
    description:
      'Page ids separated by commas, each percent-encoded where it holds a comma or a percent sign.',
  }),
});
