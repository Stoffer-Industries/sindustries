// Compact workflow projection for automation clients (task f597a4a3, slice 2).
//
// The agent queue hydrates every task it scans from `GET /tasks/:id`, and that
// route loads the task's ENTIRE comment thread. For the two hottest tasks in
// the fleet that thread is 100-580 KB, and the fleet's detail traffic is the
// bulk of AC1's measured egress (docs/ops/tasks-neon-egress-measurement.md).
//
// This module derives the facts the queue actually reads from a comment thread
// — and only those — at the database, so the thread never crosses the wire.
// The derivation is query-bounded: two `EXISTS` probes for the booleans and
// two `ORDER BY createdAt DESC, id DESC LIMIT 1` probes for the two comments.
// The full thread is never loaded server-side, so the Neon -> API transfer
// moves with the query and not only with the response bytes.
//
// Parity rules this module must not break (Quinn, task comment e30ef0b2):
//
//   1. `attentionOwners` is the detail contract's array of NAME STRINGS. The
//      queue's `top_attention_owner()` takes `owners[0]` and returns `None`
//      unless it is a string, so the object shape would silently answer
//      "no owner" for every task.
//   2. `approvals` is `mapTaskApproval` output VERBATIM, `revokedAt`
//      included. The client reads only `type` + `state`, so a slimmed shape
//      would let a REVOKED approval read as approved.
//   3. The comment facts match the client's TRIM-then-startsWith rule
//      (`_comment_texts` -> `strip()` -> `lstrip()` -> `startswith()`).
//   4. "Last" means the detail route's own order — `(createdAt asc, id asc)`,
//      last match wins — so the server orders `createdAt DESC, id DESC` and
//      takes one row. The two comment fields are returned WHOLE: a truncated
//      delivery comment reads client-side as "no delivery posted" and inverts
//      a verdict, so there is no cap.
//
// The gate is derived by the SAME helpers the detail projection uses
// (`deliveryEvidenceCommentWhere()` + `mapTask`), from the SAME rows, so the
// projection's `workflowGates` cannot drift from the detail's.

import { Prisma } from '../../../generated/prisma/index.js';
import { prisma } from '../../lib/prisma.ts';
import { mapTask, mapTaskComment } from './_mapper.ts';
import { mapTaskOptionsFor } from './_deps.ts';
import { dependencyInclude } from './_constants.ts';
import { deliveryEvidenceCommentWhere } from './_deliveryEvidence.ts';

// The six client prefixes. These mirror the queue script's constants
// (agents/skills/ops/tasks-api/scripts/agent_task_queue.py). They are the
// CLIENT's vocabulary; the API has no opinion about the queue's marker names,
// it just derives the facts the client reads.
export const TECH_DESIGN_TAG = '[tech-design]';
export const TECH_DESIGN_WAIVER_TAG = '[tech-design-not-required]';
export const DELIVERY_TAGS = ['[implementer-prs]', '[rowan-prs]'];
export const PROGRESS_TAGS = ['[feature-task-progress-checklist]', '[code-task-progress-checklist]'];

/**
 * The client's matching rule, in JS: strip the text, then test the prefix.
 *
 * The SQL below implements the same rule with `btrim` + `starts_with`. This
 * function is the reference the SQL is written against and the one the
 * contract tests exercise on the adversarial inputs — a comment that merely
 * CONTAINS `[tech-design]` must not match, and a comment that starts with
 * WHITESPACE then `[tech-design]` must match.
 */
export function commentStartsWithPrefix(text: unknown, prefix: string): boolean {
  if (typeof text !== 'string') return false;
  return text.trim().startsWith(prefix);
}

/**
 * `btrim(body, <whitespace>)` strips the same whitespace Python's
 * `str.strip()` strips, so `starts_with(btrim(body, ws), prefix)` is the SQL
 * spelling of `commentStartsWithPrefix(body, prefix)`.
 *
 * `starts_with` (not `LIKE 'prefix%'`) avoids wildcard semantics entirely:
 * the prefixes contain no `%` or `_`, but a future marker might.
 */
const TRIMMED_BODY_SQL = Prisma.raw(`btrim(c."body", E' \\t\\n\\r\\v\\f')`);

type WorkflowFactsRow = {
  hasTechDesign: boolean;
  hasTechDesignWaiver: boolean;
  deliveryId: string | null;
  deliveryBody: string | null;
  deliveryAuthor: string | null;
  deliveryCreatedAt: Date | null;
  deliveryUpdatedAt: Date | null;
  progressId: string | null;
  progressBody: string | null;
  progressAuthor: string | null;
  progressCreatedAt: Date | null;
  progressUpdatedAt: Date | null;
};

/**
 * The seven comment-derived facts, derived in the database.
 *
 * `hasDeliveryMarker` is not probed separately: it is true exactly when a
 * delivery comment exists, which is the same probe that returns the latest
 * one.
 */
export async function loadWorkflowFacts(taskId: string): Promise<WorkflowFactsRow> {
  const rows = await prisma.$queryRaw<WorkflowFactsRow[]>(Prisma.sql`
    SELECT
      EXISTS (
        SELECT 1 FROM "TaskComment" c
        WHERE c."taskId" = ${taskId}
          AND starts_with(${TRIMMED_BODY_SQL}, ${TECH_DESIGN_TAG})
      ) AS "hasTechDesign",
      EXISTS (
        SELECT 1 FROM "TaskComment" c
        WHERE c."taskId" = ${taskId}
          AND starts_with(${TRIMMED_BODY_SQL}, ${TECH_DESIGN_WAIVER_TAG})
      ) AS "hasTechDesignWaiver",
      d."id" AS "deliveryId",
      d."body" AS "deliveryBody",
      d."author" AS "deliveryAuthor",
      d."createdAt" AS "deliveryCreatedAt",
      d."updatedAt" AS "deliveryUpdatedAt",
      p."id" AS "progressId",
      p."body" AS "progressBody",
      p."author" AS "progressAuthor",
      p."createdAt" AS "progressCreatedAt",
      p."updatedAt" AS "progressUpdatedAt"
    FROM (SELECT 1) AS anchor
    LEFT JOIN LATERAL (
      SELECT c."id", c."body", c."author", c."createdAt", c."updatedAt"
      FROM "TaskComment" c
      WHERE c."taskId" = ${taskId}
        AND (
          starts_with(${TRIMMED_BODY_SQL}, ${DELIVERY_TAGS[0]})
          OR starts_with(${TRIMMED_BODY_SQL}, ${DELIVERY_TAGS[1]})
        )
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT 1
    ) d ON true
    LEFT JOIN LATERAL (
      SELECT c."id", c."body", c."author", c."createdAt", c."updatedAt"
      FROM "TaskComment" c
      WHERE c."taskId" = ${taskId}
        AND (
          starts_with(${TRIMMED_BODY_SQL}, ${PROGRESS_TAGS[0]})
          OR starts_with(${TRIMMED_BODY_SQL}, ${PROGRESS_TAGS[1]})
        )
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT 1
    ) p ON true
  `);
  const row = rows?.[0];
  if (!row) {
    return {
      hasTechDesign: false,
      hasTechDesignWaiver: false,
      deliveryId: null,
      deliveryBody: null,
      deliveryAuthor: null,
      deliveryCreatedAt: null,
      deliveryUpdatedAt: null,
      progressId: null,
      progressBody: null,
      progressAuthor: null,
      progressCreatedAt: null,
      progressUpdatedAt: null
    };
  }
  return row;
}

function projectionComment(row: {
  id?: string | null;
  body?: string | null;
  author?: string | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}) {
  if (!row?.id) return null;
  return mapTaskComment({
    id: row.id,
    author: row.author ?? null,
    body: row.body ?? '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt
  });
}

/**
 * Load the compact projection for one task, or `null` when the task does not
 * exist (the route turns that into 404).
 */
export async function loadWorkflowProjection(taskId: string) {
  const task = await prisma.task.findFirst({
    where: { id: taskId, archivedAt: null },
    include: {
      tags: {
        include: {
          tag: true
        }
      },
      // Only the comments the delivery-evidence rule can read — the same
      // bounded filter the list route uses. The full thread is never loaded.
      comments: {
        where: deliveryEvidenceCommentWhere(),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
      },
      approvals: true,
      attentionOwners: { orderBy: { position: 'asc' } },
      ...dependencyInclude
    }
  });

  if (!task) return null;

  const [facts] = await Promise.all([loadWorkflowFacts(taskId)]);
  const mapped = mapTask(task, mapTaskOptionsFor(task));

  return {
    id: mapped.id,
    title: mapped.title,
    status: mapped.status,
    taskType: mapped.taskType,
    priority: mapped.priority,
    assignee: mapped.assignee,
    blocked: mapped.blocked,
    dependencyBlocked: mapped.dependencyBlocked,
    tags: mapped.tags,
    updatedAt: mapped.updatedAt,

    // The seven comment-derived facts, replacing the thread.
    hasTechDesign: facts.hasTechDesign === true,
    hasTechDesignWaiver: facts.hasTechDesignWaiver === true,
    hasDeliveryMarker: Boolean(facts.deliveryId),
    latestProgressComment: projectionComment({
      id: facts.progressId,
      body: facts.progressBody,
      author: facts.progressAuthor,
      createdAt: facts.progressCreatedAt,
      updatedAt: facts.progressUpdatedAt
    }),
    latestDeliveryComment: projectionComment({
      id: facts.deliveryId,
      body: facts.deliveryBody,
      author: facts.deliveryAuthor,
      createdAt: facts.deliveryCreatedAt,
      updatedAt: facts.deliveryUpdatedAt
    }),

    // Unchanged from the detail contract, verbatim.
    approvals: mapped.approvals,
    attentionOwners: mapped.attentionOwners,
    workflowGates: mapped.workflowGates
  };
}
