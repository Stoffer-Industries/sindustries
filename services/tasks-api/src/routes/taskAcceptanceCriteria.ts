import { Router } from 'express';
import { prisma } from '../lib/prisma.ts';
import { badRequest, notFound } from '../lib/http.ts';
import { parseTaskId } from './tasks/_validation.ts';
import {
  acDigestFor,
  mapAcceptanceCriteria,
  parseReplaceCriteria,
  type AcStatus
} from './tasks/_acceptanceCriteria.ts';
import { recordTaskChange } from '../lib/changeCursor.ts';

/**
 * Structured acceptance criteria — the WRITE surface (task `221d02ad`, M1b).
 *
 * Acceptance criteria are a first-class field on the task resource instead
 * of markdown parsed out of the description. The read surface is
 * `GET /tasks/:id` (which now carries `acceptanceCriteria`); this router
 * owns the two write shapes:
 *
 *   - `PUT /tasks/:id/acceptance-criteria` — replace the whole set. Used by
 *     the backfill migration and by bulk tooling. The labels are part of the
 *     contract here: a set whose labels are not `AC1..ACn` in order is
 *     rejected.
 *   - `PATCH /tasks/:id/acceptance-criteria/:criterionId` — update ONE
 *     criterion. This is what a UI editor calls, and the reason the criteria
 *     are a relational child table rather than a JSON array: two editors
 *     changing two different criteria cannot lose each other's change.
 *
 * WHY A REPLACE DOES NOT RECREATE THE ROWS
 *
 * A replace preserves the row ID of every label that survives the replace
 * (the rows are updated in place; only labels absent from the incoming set
 * are deleted). Recreating every row would change every criterion's UUID on
 * each replace, and a client holding a criterion id would then PATCH a row
 * that no longer exists. The LABEL is the stable join key the PR body cites
 * (`- [x] AC3: ...`); the row ID stays stable for the editors that use it.
 *
 * WHAT THIS ROUTE DOES NOT DO (deliberately, and it is M2's job)
 *
 * This slice does NOT wire `Task.acDigest` into the approval-binding or
 * drift-detection path. The existing approvals bind to the digest of the
 * DESCRIPTION's AC section (`_acBinding.ts`), and no approval is bound to
 * the structured field yet. Re-pointing that binding is the M2 milestone
 * ("tasks-api call sites + projection + drift"), so an approval granted
 * against a markdown AC section is neither revoked nor re-verified by a
 * write here. The digest IS maintained on every write, so M2 can read it.
 */

export const taskAcceptanceCriteriaRouter = Router();

/**
 * Load the live criterion set of a task, ordered by position.
 *
 * Returns `null` when the task does not exist (or is archived), so the
 * caller can answer 404 instead of writing criteria for a task that is
 * gone.
 */
async function loadTaskCriteria(taskId: string) {
  const task = await prisma.task.findFirst({
    where: { id: taskId, archivedAt: null },
    select: {
      id: true,
      acceptanceCriteria: { orderBy: { position: 'asc' } }
    }
  });
  if (!task) return null;
  return task.acceptanceCriteria ?? [];
}

/**
 * Recompute and persist `Task.acDigest` over the given criterion set.
 *
 * The digest is derived from the persisted rows, not from the request, so
 * the stored value always describes what is actually stored.
 */
async function persistAcDigest(tx, taskId: string, criteria): Promise<string> {
  const digest = acDigestFor(criteria);
  await tx.task.update({
    where: { id: taskId },
    data: { acDigest: digest }
  });
  return digest;
}

taskAcceptanceCriteriaRouter.put('/tasks/:id/acceptance-criteria', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const parsed = parseReplaceCriteria(req.body?.acceptanceCriteria);
    if (!parsed.ok) {
      return badRequest(res, parsed.code, parsed.message);
    }
    const criteria = parsed.criteria;

    const existing = await loadTaskCriteria(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const result = await prisma.$transaction(async (tx) => {
      const existingByLabel = new Map(existing.map((row) => [row.label, row]));
      const keptLabels = new Set(criteria.map((criterion) => criterion.label));

      // Update in place where the label survives, so a criterion's row ID
      // stays stable across a replace.
      for (const criterion of criteria) {
        const current = existingByLabel.get(criterion.label);
        if (current) {
          await tx.taskAcceptanceCriterion.update({
            where: { id: current.id },
            data: {
              text: criterion.text,
              status: criterion.status,
              position: Number(criterion.label.slice(2)) - 1
            }
          });
        } else {
          await tx.taskAcceptanceCriterion.create({
            data: {
              taskId: id,
              label: criterion.label,
              text: criterion.text,
              status: criterion.status,
              position: Number(criterion.label.slice(2)) - 1
            }
          });
        }
      }

      // Delete only the labels the incoming set does not carry.
      const removed = existing.filter((row) => !keptLabels.has(row.label));
      if (removed.length > 0) {
        await tx.taskAcceptanceCriterion.deleteMany({
          where: { id: { in: removed.map((row) => row.id) } }
        });
      }

      const persisted = await tx.taskAcceptanceCriterion.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });
      const acDigest = await persistAcDigest(tx, id, persisted);

      await recordTaskChange(tx, {
        taskId: id,
        kind: 'updated',
        actor: req.user?.actor ?? 'Tasks API'
      });

      return { criteria: persisted, acDigest };
    });

    return res.status(200).json({
      data: {
        acceptanceCriteria: mapAcceptanceCriteria(result.criteria),
        acDigest: result.acDigest
      }
    });
  } catch (error) {
    return next(error);
  }
});

taskAcceptanceCriteriaRouter.patch('/tasks/:id/acceptance-criteria/:criterionId', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const criterionId = typeof req.params.criterionId === 'string' ? req.params.criterionId.trim() : '';
    if (!criterionId) {
      return badRequest(res, 'INVALID_ACCEPTANCE_CRITERION_ID', 'criterionId is required');
    }

    const hasText = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'text');
    const hasStatus = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'status');
    if (!hasText && !hasStatus) {
      return badRequest(
        res,
        'INVALID_ACCEPTANCE_CRITERION',
        'Provide at least one of text or status to update'
      );
    }

    let text: string | undefined;
    if (hasText) {
      const raw = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!raw) {
        return badRequest(res, 'INVALID_ACCEPTANCE_CRITERION', 'text must be a non-empty string');
      }
      text = raw;
    }
    let status: AcStatus | undefined;
    if (hasStatus) {
      const raw = req.body?.status;
      const allowed: AcStatus[] = ['pending', 'met', 'maybe', 'deferred'];
      if (typeof raw !== 'string' || !allowed.includes(raw as AcStatus)) {
        return badRequest(res, 'INVALID_AC_STATUS', `status must be one of: ${allowed.join(', ')}`);
      }
      status = raw as AcStatus;
    }

    const existing = await loadTaskCriteria(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    const target = existing.find((row) => row.id === criterionId);
    if (!target) {
      return notFound(res, 'ACCEPTANCE_CRITERION_NOT_FOUND', 'Acceptance criterion not found');
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.taskAcceptanceCriterion.update({
        where: { id: criterionId },
        data: {
          ...(text === undefined ? {} : { text }),
          ...(status === undefined ? {} : { status })
        }
      });

      const persisted = await tx.taskAcceptanceCriterion.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });
      const acDigest = await persistAcDigest(tx, id, persisted);

      await recordTaskChange(tx, {
        taskId: id,
        kind: 'updated',
        actor: req.user?.actor ?? 'Tasks API'
      });

      return { criteria: persisted, acDigest };
    });

    return res.status(200).json({
      data: {
        acceptanceCriteria: mapAcceptanceCriteria(result.criteria),
        acDigest: result.acDigest
      }
    });
  } catch (error) {
    return next(error);
  }
});
