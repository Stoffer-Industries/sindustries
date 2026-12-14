import type { Prisma } from '../../../generated/prisma/index.js';
import { deliveryEvidenceCommentWhere } from './_deliveryEvidence.ts';
import { formatTaskTitle, mapTask, type MapTaskOptions } from './_mapper.ts';

/**
 * The bounded list projection for `GET /api/v1/tasks`
 * (task `f597a4a3` — "Reduce Tasks/Neon egress from full-thread polling",
 * AC2).
 *
 * The list response used to be the full task contract minus comments: every
 * row still carried the description, the approval rows, the attention-owner
 * rows and the dependency rows. The board polls that route every few
 * seconds, so those relations were re-read and re-shipped continuously even
 * when nothing changed.
 *
 * The summary projection is the explicit `select` below. It keeps exactly
 * the fields a board card needs to render a row, and it keeps nothing else:
 * comment threads, approvals, derived workflow gates, attention owners and
 * dependencies are detail-only and live behind `GET /tasks/:id`.
 *
 * Two rules make the split safe:
 *
 * 1. **The summary is a subset of the detail contract.** Every field here is
 *    mapped by `mapTask` too, with the same value, so a client can render a
 *    row from the summary and then hydrate it with the detail response
 *    without reconciling two different shapes.
 * 2. **The revision that guards the summary covers exactly these fields.**
 *    The database triggers that advance the durable list revision fire on
 *    any write to `Task`, `TaskTag`, `Tag`, `TaskApproval`,
 *    `TaskAttentionOwner`, `TaskDependency` or `TaskComment` — the tables
 *    whose contents can affect this projection. The triggers are not
 *    column-scoped: a write to
 *    a detail-only task column also advances the revision, which
 *    over-invalidates rather than hiding a change. `Tag` is covered
 *    because the summary carries the tag *name*, so a rename changes the
 *    payload of every task carrying that tag. A `304 Not Modified`
 *    therefore never hides a change to a field the summary actually
 *    carries.
 */
export const TASK_SUMMARY_SELECT = {
  id: true,
  title: true,
  status: true,
  statusChangedAt: true,
  priority: true,
  dueAt: true,
  completedAt: true,
  assignee: true,
  archivedAt: true,
  blocked: true,
  createdAt: true,
  updatedAt: true,
  taskType: true,
  tags: {
    select: {
      tag: { select: { name: true } }
    }
  },
  // Compact card ownership projection. Only ordered owner strings ship;
  // reason and audit metadata remain detail-only.
  attentionOwners: {
    orderBy: { position: 'asc' },
    select: { owner: true, position: true }
  },
  // Only fields required to derive the current workflow gate.
  approvals: {
    select: { type: true, state: true, revokedAt: true }
  },
  // Marker-bearing comments feed qa_agent gate visibility. They are read but
  // never mapped into the list response.
  comments: {
    where: deliveryEvidenceCommentWhere(),
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { body: true }
  },
  // Dependency titles and histories stay detail-only; cards need only status.
  dependencies: {
    select: {
      dependsOn: { select: { status: true } }
    }
  }
} satisfies Prisma.TaskSelect;

/**
 * Map a summary row to the public list contract.
 *
 * The title is formatted the same way `mapTask` formats it (the task-type
 * prefix is part of the API contract, not of the stored title), so a card
 * rendered from the summary shows the same title as the same card rendered
 * from the detail response.
 */
export function mapTaskSummary(task, options?: MapTaskOptions) {
  const cardRelations = mapTask(task, options);
  return {
    id: task.id,
    title: formatTaskTitle(task.title, task.taskType),
    status: task.status,
    statusChangedAt: task.statusChangedAt,
    priority: task.priority,
    dueAt: task.dueAt,
    completedAt: task.completedAt,
    assignee: task.assignee,
    archivedAt: task.archivedAt,
    blocked: task.blocked ?? false,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    taskType: task.taskType ?? null,
    tags: task.tags?.map((taskTag) => taskTag.tag?.name).filter(Boolean) ?? [],
    dependencyBlocked: cardRelations.dependencyBlocked,
    attentionOwners: cardRelations.attentionOwners,
    workflowGates: cardRelations.workflowGates
  };
}

/**
 * The exact key set of a summary row. The contract test asserts the list
 * payload matches this set and nothing more, so a field cannot quietly
 * reappear in the list response.
 */
export const TASK_SUMMARY_KEYS = Object.freeze([
  'id',
  'title',
  'status',
  'statusChangedAt',
  'priority',
  'dueAt',
  'completedAt',
  'assignee',
  'archivedAt',
  'blocked',
  'createdAt',
  'updatedAt',
  'taskType',
  'tags',
  'dependencyBlocked',
  'attentionOwners',
  'workflowGates'
]);
