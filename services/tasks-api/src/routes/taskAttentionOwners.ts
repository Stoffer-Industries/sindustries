import { Router } from 'express';
import { prisma } from '../lib/prisma.ts';
import { badRequest, notFound, sendError } from '../lib/http.ts';
import {
  MAX_ATTENTION_OWNERS,
  MAX_ATTENTION_OWNER_LENGTH,
  normalizeAttentionOwners,
  parseTaskId
} from './tasks/_validation.ts';
import { mapTask } from './tasks/_mapper.ts';
import { mapTaskOptionsFor } from './tasks/_deps.ts';
import { recordTaskChange } from '../lib/changeCursor.ts';

/**
 * Per-row write endpoints for the attention-owner stack.
 *
 * The PATCH `/tasks/:id` endpoint already accepts a full-replacement
 * `attentionOwners` array; that contract is preserved. These per-row
 * endpoints cover the cases where the caller needs to:
 *   - add a single row with a required reason (closes AC2),
 *   - move, rename, or edit the note on an existing row,
 *   - delete a single row without disturbing the rest of the stack,
 *   - remove the caller's own current top slot ("resolve my blocker").
 *
 * Every write here goes through `requireAuth`. The workflow lobster uses the
 * reconciliation endpoint below so automated additions carry the same
 * actor/reason metadata as human attention-owner writes.
 */

export const taskAttentionOwnersRouter = Router();

const MAX_NOTE_LENGTH = 500;

function normalizeOwnerString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_ATTENTION_OWNER_LENGTH) return null;
  return trimmed;
}

function normalizeNoteString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_NOTE_LENGTH) return null;
  return trimmed;
}

function normalizePosition(value) {
  if (value === undefined || value === null) return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  if (n > MAX_ATTENTION_OWNERS) return null;
  return n;
}

function sameOwner(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Resolve `req.user.actor` against the current top of the attention stack
 * (after the case-insensitive compare). Returns `true` when the actor is
 * the actionable owner. `Tom` and `Quinn` always pass because they are
 * the documented override path (matching the lobster's escalation policy).
 */
function isAuthorizedForRow(actor, currentTopOwner) {
  if (!actor || typeof actor !== 'string') return false;
  if (actor.trim().toLowerCase() === 'tom') return true;
  if (actor.trim().toLowerCase() === 'quinn') return true;
  if (!currentTopOwner) return false;
  return sameOwner(actor, currentTopOwner);
}

async function loadTask(id) {
  return prisma.task.findFirst({
    where: { id, archivedAt: null },
    include: {
      tags: { include: { tag: true } },
      approvals: true,
      attentionOwners: { orderBy: { position: 'asc' } },
      dependencies: { include: { dependsOn: true } }
    }
  });
}

async function loadTaskWithAttentionOwners(id) {
  return prisma.task.findFirst({
    where: { id, archivedAt: null },
    include: { attentionOwners: { orderBy: { position: 'asc' } } }
  });
}

/**
 * Guard the normal workflow boundary before an agent can write an
 * attention-owner stack. The API rejects invalid new writes before the
 * transaction; it does not infer intent from, or delete, existing tail rows.
 * Lobster remains responsible only for its own workflow-owned head slot.
 *
 * A deliberate Quinn -> Tom terminal handoff is authorized by Quinn's
 * authenticated write and persisted reason, never by a reusable task comment.
 * Tom may also act directly. Ordinary agent heartbeats may not manufacture
 * either state, even when legacy `[quinn-escalation]` audit text exists.
 */
function attentionOwnerPolicyFailure(task, owners, authenticatedActor) {
  if (task?.status !== 'doing') return null;

  const actor = typeof authenticatedActor === 'string'
    ? authenticatedActor.trim().toLowerCase()
    : '';
  const tomPositions = owners
    .map((owner, position) => ({ owner: owner.trim().toLowerCase(), position }))
    .filter(({ owner }) => owner === 'tom')
    .map(({ position }) => position);
  if (tomPositions.length > 0 && (actor !== 'quinn' && actor !== 'tom')) {
    return {
      code: 'TOM_NOT_ACTIONABLE',
      message: 'Tom may only be routed on a doing task by an authenticated Quinn escalation; acceptance is not yet the current gate'
    };
  }
  if (tomPositions.length > 0 && (tomPositions[0] !== 0 || owners.length !== 1)) {
    return {
      code: 'TOM_NOT_ACTIONABLE',
      message: 'A doing-task escalation to Tom must make Tom the sole terminal attention owner'
    };
  }

  const dormantQuinn = owners.some((owner, position) =>
    position > 0 && owner.trim().toLowerCase() === 'quinn'
  );
  if (dormantQuinn) {
    return {
      code: 'DORMANT_QUINN_SLOT',
      message: 'Quinn is an active position-0 runtime unblocker, not a dormant escalation slot'
    };
  }

  return null;
}

/**
 * POST /tasks/:id/attention-owners/reconcile
 * Body: `{ attentionOwners: string[], note: string }`
 * Auth: the authenticated workflow actor.
 *
 * Reconcile the ordered stack while preserving metadata for rows that remain
 * in the stack. New rows (and legacy rows missing metadata) receive the
 * authenticated actor and the supplied reason. This is deliberately a
 * separate endpoint from PATCH /tasks/:id: the latter is a legacy
 * full-replacement contract and cannot safely represent why an automated
 * owner was added.
 */
taskAttentionOwnersRouter.post('/tasks/:id/attention-owners/reconcile', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }

    const normalized = normalizeAttentionOwners(req.body?.attentionOwners);
    if (!normalized) {
      return badRequest(
        res,
        'INVALID_ATTENTION_OWNERS',
        'attentionOwners must be an array of non-empty strings (max 16 entries, 64 chars each)'
      );
    }
    const note = normalizeNoteString(req.body?.note);
    if (!note) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER_NOTE', 'note is required (max 500 chars, non-empty after trim)');
    }

    const existing = await loadTaskWithAttentionOwners(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const policyFailure = attentionOwnerPolicyFailure(
      existing,
      normalized.owners,
      authenticatedActor
    );
    if (policyFailure) {
      return sendError(res, 409, policyFailure.code, policyFailure.message);
    }

    const reconciliation = await prisma.$transaction(async (tx) => {
      const currentRows = await tx.taskAttentionOwner.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });
      const rowsByOwner = new Map();
      for (const row of currentRows) {
        const key = row.owner.trim().toLowerCase();
        if (!rowsByOwner.has(key)) rowsByOwner.set(key, []);
        rowsByOwner.get(key).push(row);
      }

      const desiredRows = normalized.owners.map((owner, position) => {
        const candidates = rowsByOwner.get(owner.toLowerCase()) ?? [];
        const row = candidates.shift() ?? null;
        return { owner, position, row };
      });
      const retainedIds = new Set(desiredRows.filter(({ row }) => row).map(({ row }) => row.id));
      const removedRows = currentRows.filter((row) => !retainedIds.has(row.id));

      // Move every current row outside the live range before reordering;
      // this keeps @@unique([taskId, position]) valid for every intermediate
      // update in the transaction.
      const temporaryBase = currentRows.length + normalized.owners.length + 1;
      for (const [index, row] of currentRows.entries()) {
        await tx.taskAttentionOwner.update({
          where: { id: row.id },
          data: { position: temporaryBase + index }
        });
      }
      for (const row of removedRows) {
        await tx.taskAttentionOwner.delete({ where: { id: row.id } });
      }

      const created = [];
      const repaired = [];
      let reordered = false;
      for (const { owner, position, row } of desiredRows) {
        if (row) {
          const data: Record<string, string | number> = { owner, position };
          if (row.position !== position) reordered = true;
          if (!row.note || !row.addedBy) {
            data.note = row.note || note;
            data.addedBy = row.addedBy || authenticatedActor;
            repaired.push({ owner, position });
          }
          await tx.taskAttentionOwner.update({ where: { id: row.id }, data });
          continue;
        }

        await tx.taskAttentionOwner.create({
          data: { taskId: id, owner, addedBy: authenticatedActor, note, position }
        });
        created.push({ owner, position });
      }

      for (const { owner, position } of [...created, ...repaired]) {
        const kind = created.some((item) => item.owner === owner) ? 'added' : 'metadata repaired';
        await tx.taskComment.create({
          data: {
            taskId: id,
            author: authenticatedActor,
            body: `Attention owner "${owner}" ${kind} at position ${position} by ${authenticatedActor}: ${note}`
          }
        });
      }

      // Durable change cursor (task a3eaf271) - the attention-owner stack is
      // part of the task's board-visible state, so a change to it gets a
      // cursor row inside the same transaction as the rows it describes.
      // Nothing is written when the reconcile was a no-op (same owners in
      // the same positions): the cursor must not announce a change that
      // did not happen.
      if (created.length > 0 || repaired.length > 0 || removedRows.length > 0 || reordered) {
        await recordTaskChange(tx, { taskId: id, kind: 'attention_owner', actor: authenticatedActor });
      }

      return { created, repaired, removed: removedRows.map((row) => row.owner) };
    });

    const refreshed = await loadTask(id);
    return res.status(200).json({
      data: mapTask(refreshed, mapTaskOptionsFor(refreshed)),
      reconciliation
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /tasks/:id/attention-owners
 * Body: `{ owner: string, note: string, position?: number }`
 * Auth: any authenticated actor (Tom/Quinn/Rowan/Lox/Ivy/...)
 * Effect: insert a single new row with the supplied reason. `note` is
 *   required (closes AC2). Default position is 0 (head insert); a
 *   non-zero position inserts at that index and shifts the tail down.
 * Audit: TaskComment `Attention owner "<owner>" added at position <n> by
 *   <actor>: <note>`.
 */
taskAttentionOwnersRouter.post('/tasks/:id/attention-owners', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }

    const owner = normalizeOwnerString(req.body?.owner);
    if (!owner) return badRequest(res, 'INVALID_ATTENTION_OWNER', 'owner must be a non-empty string (max 64 chars)');

    const note = normalizeNoteString(req.body?.note);
    if (!note) return badRequest(res, 'INVALID_ATTENTION_OWNER_NOTE', 'note is required (max 500 chars, non-empty after trim)');

    const position = normalizePosition(req.body?.position);
    if (position === null && req.body?.position !== undefined && req.body?.position !== null) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER_POSITION', 'position must be a non-negative integer');
    }
    const requestedPosition = position === null ? 0 : position;

    const existing = await loadTaskWithAttentionOwners(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const created = await prisma.$transaction(async (tx) => {
      const currentRows = await tx.taskAttentionOwner.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });

      // Reject case-insensitive duplicates on insert. The PATCH /tasks/:id
      // path silently dedupes; the per-row path requires explicit intent,
      // so duplicates are a client error rather than a silent collapse.
      const duplicate = currentRows.find((row) => sameOwner(row.owner, owner));
      if (duplicate) {
        return { kind: 'duplicate', existingPosition: duplicate.position } as const;
      }

      const insertIndex = Math.min(requestedPosition, currentRows.length);
      const rowsToShift = currentRows.slice(insertIndex);

      // Renumber the tail that shifts down by one to make room at the
      // insert slot. We do it in a single transaction with the insert so
      // the @@unique([taskId, position]) constraint is never violated.
      for (let i = rowsToShift.length - 1; i >= 0; i--) {
        const row = rowsToShift[i];
        await tx.taskAttentionOwner.update({
          where: { id: row.id },
          data: { position: row.position + 1 }
        });
      }

      const newRow = await tx.taskAttentionOwner.create({
        data: {
          taskId: id,
          owner,
          addedBy: authenticatedActor,
          note,
          position: insertIndex
        }
      });

      await tx.taskComment.create({
        data: {
          taskId: id,
          author: authenticatedActor,
          body: `Attention owner "${owner}" added at position ${insertIndex} by ${authenticatedActor}: ${note}`
        }
      });

      // Durable change cursor (task a3eaf271) - same transaction as the
      // insert, so a client is told about the new owner exactly when the
      // row is committed.
      await recordTaskChange(tx, { taskId: id, kind: 'attention_owner', actor: authenticatedActor });

      return { kind: 'created', row: newRow } as const;
    });

    if (created.kind === 'duplicate') {
      return badRequest(
        res,
        'DUPLICATE_ATTENTION_OWNER',
        `Attention owner "${owner}" already exists at position ${created.existingPosition} (case-insensitive match)`
      );
    }

    const refreshed = await loadTask(id);
    return res.status(200).json({
      data: mapTask(refreshed, mapTaskOptionsFor(refreshed)),
      row: created.row
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * PATCH /tasks/:id/attention-owners/:rowId
 * Body: `{ owner?: string, note?: string, position?: number }`
 * Auth: top-of-stack actor (current actionable owner) OR Tom/Quinn.
 * Effect: rename / move / edit note on a single row. At least one mutable
 *   field is required. Reordering preserves the relative order of every
 *   other row. `position` move validation: equal to current position is
 *   a no-op (200). Move conflicts (case-insensitive duplicate at the
 *   target) return 409.
 * Audit: TaskComment `Attention owner "<old>" updated by <actor>: <changes>`.
 */
taskAttentionOwnersRouter.patch('/tasks/:id/attention-owners/:rowId', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const rowId = req.params.rowId;
    if (!rowId || typeof rowId !== 'string') {
      return badRequest(res, 'INVALID_ROW_ID', 'rowId must be a non-empty path segment');
    }

    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }

    const newOwnerRaw = req.body?.owner;
    const newNoteRaw = req.body?.note;
    const newPositionRaw = req.body?.position;
    const hasOwner = newOwnerRaw !== undefined;
    const hasNote = newNoteRaw !== undefined;
    const hasPosition = newPositionRaw !== undefined;
    if (!hasOwner && !hasNote && !hasPosition) {
      return badRequest(res, 'NO_FIELDS', 'At least one of owner, note, or position must be supplied');
    }

    const newOwner = hasOwner ? normalizeOwnerString(newOwnerRaw) : null;
    if (hasOwner && newOwner === null) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER', 'owner must be a non-empty string (max 64 chars)');
    }
    const newNote = hasNote ? normalizeNoteString(newNoteRaw) : null;
    if (hasNote && newNote === null) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER_NOTE', 'note must be a non-empty string (max 500 chars) when supplied');
    }
    const newPosition = hasPosition ? normalizePosition(newPositionRaw) : null;
    if (hasPosition && newPosition === null) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER_POSITION', 'position must be a non-negative integer');
    }

    const existing = await loadTaskWithAttentionOwners(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const currentTop = existing.attentionOwners[0]?.owner;
    if (!isAuthorizedForRow(authenticatedActor, currentTop)) {
      return sendError(res, 403, 'NOT_TOP_OWNER', 'Only the current top-of-stack actor (or Tom/Quinn) may modify attention-owner rows');
    }

    const updated = await prisma.$transaction(async (tx) => {
      const target = await tx.taskAttentionOwner.findUnique({ where: { id: rowId } });
      if (!target || target.taskId !== id) {
        return { kind: 'missing' } as const;
      }

      const allRows = await tx.taskAttentionOwner.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });

      // Case-insensitive duplicate detection across the rest of the stack
      // when renaming. The target row itself is excluded so renaming to
      // the same casing is fine.
      if (newOwner && !sameOwner(newOwner, target.owner)) {
        const conflict = allRows.find((row) => row.id !== target.id && sameOwner(row.owner, newOwner));
        if (conflict) {
          return { kind: 'duplicate', existingPosition: conflict.position } as const;
        }
      }

      // Move: re-number the slot at the new position out of the way,
      // then re-number the freed slot down. Single transaction so the
      // @@unique([taskId, position]) constraint never trips.
      //
      // Implementation note: we cannot bump sibling rows in place while
      // the target still occupies a position inside the shifted range.
      // Postgres rejects the first UPDATE that targets a position another
      // row still occupies. The safe shape is a three-step temp-position
      // dance inside the same `$transaction`:
      //   1. Move the target row to a guaranteed-unused position (one
      //      greater than every existing row's max). Because target is
      //      now outside the [0..N] range, the sibling bumps below cannot
      //      collide with it.
      //   2. Shift the affected siblings into the slot the target is
      //      vacating (move-up: +1 within [targetIndex, currentIndex);
      //      move-down: -1 within (currentIndex, targetIndex]). Each
      //      shift lands on a slot the target no longer occupies.
      //   3. Move the target to the requested final position. Because
      //      step 2 already cleared that slot, the UPDATE never trips
      //      the unique constraint.
      const movingToDifferentPosition = newPosition !== null && newPosition !== target.position;
      if (movingToDifferentPosition) {
        const targetIndex = newPosition;
        const currentIndex = allRows.findIndex((row) => row.id === target.id);
        if (targetIndex !== currentIndex) {
          const maxPosition = allRows.reduce((acc, row) => Math.max(acc, row.position), -1);
          const tempPosition = maxPosition + 1;

          // Step 1: move target out of the way.
          await tx.taskAttentionOwner.update({
            where: { id: target.id },
            data: { position: tempPosition }
          });

          // Step 2: shift the siblings into the vacated slot. Iterate in
          // the right direction so each shift lands on a slot the prior
          // shift already cleared — the constraint is satisfied because
          // target is now at tempPosition (outside the range the siblings
          // move within) AND we never bump a sibling into a slot another
          // sibling in this batch still occupies.
          if (currentIndex < targetIndex) {
            // Move down: targetIndex > currentIndex. Siblings strictly
            // between currentIndex and targetIndex shift DOWN by one
            // (toward currentIndex). Ascending order so each shift lands
            // on the slot the previous bump cleared.
            const sorted = [...allRows]
              .filter((row) => row.id !== target.id)
              .filter((row) => row.position > currentIndex && row.position <= targetIndex)
              .sort((a, b) => a.position - b.position);
            for (const row of sorted) {
              await tx.taskAttentionOwner.update({
                where: { id: row.id },
                data: { position: row.position - 1 }
              });
            }
          } else {
            // Move up: targetIndex < currentIndex. Siblings strictly
            // between targetIndex and currentIndex shift UP by one
            // (away from targetIndex). Descending order so each shift
            // lands on the slot the previous bump cleared.
            const sorted = [...allRows]
              .filter((row) => row.id !== target.id)
              .filter((row) => row.position >= targetIndex && row.position < currentIndex)
              .sort((a, b) => b.position - a.position);
            for (const row of sorted) {
              await tx.taskAttentionOwner.update({
                where: { id: row.id },
                data: { position: row.position + 1 }
              });
            }
          }

          // Step 3: place target at the requested final slot. The slot
          // is empty because step 2 already shifted every sibling that
          // occupied it. The target's own previous position (now
          // tempPosition) is also out of the way, so no row is left
          // with a duplicate (taskId, position) pair.
          await tx.taskAttentionOwner.update({
            where: { id: target.id },
            data: { position: targetIndex }
          });
        }
      }

      const data = {};
      if (newOwner !== null) data.owner = newOwner;
      if (newNote !== null) data.note = newNote;
      const patch = await tx.taskAttentionOwner.update({
        where: { id: rowId },
        data
      });

      // The move dance above (step 3) already persisted the final
      // position; reflect that on the returned row so callers see the
      // updated stack ordering without a second round-trip.
      if (movingToDifferentPosition) {
        patch.position = newPosition;
      }

      const changes: string[] = [];
      if (newOwner !== null && newOwner !== target.owner) changes.push(`owner "${target.owner}" -> "${newOwner}"`);
      if (newNote !== null && newNote !== target.note) changes.push(`note updated`);
      if (movingToDifferentPosition) changes.push(`position ${target.position} -> ${newPosition}`);
      if (changes.length > 0) {
        await tx.taskComment.create({
          data: {
            taskId: id,
            author: authenticatedActor,
            body: `Attention owner "${target.owner}" updated by ${authenticatedActor}: ${changes.join('; ')}`
          }
        });
        // Durable change cursor (task a3eaf271) - only when the row
        // actually changed; a patch that renames to the same owner, keeps
        // the same note and stays in the same slot is not a change.
        await recordTaskChange(tx, { taskId: id, kind: 'attention_owner', actor: authenticatedActor });
      }

      return { kind: 'updated', row: patch } as const;
    });

    if (updated.kind === 'missing') return notFound(res, 'ROW_NOT_FOUND', 'Attention-owner row not found on this task');
    if (updated.kind === 'duplicate') {
      return badRequest(
        res,
        'DUPLICATE_ATTENTION_OWNER',
        `Renaming would collide with "${updated.existingPosition}" — case-insensitive duplicate in the stack`
      );
    }

    const refreshed = await loadTask(id);
    return res.status(200).json({
      data: mapTask(refreshed, mapTaskOptionsFor(refreshed)),
      row: updated.row
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /tasks/:id/attention-owners/:rowId
 * Auth: top-of-stack actor OR Tom/Quinn.
 * Effect: removes exactly the targeted row; renumbers positions
 *   contiguously. Records an audit comment.
 */
taskAttentionOwnersRouter.delete('/tasks/:id/attention-owners/:rowId', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const rowId = req.params.rowId;
    if (!rowId || typeof rowId !== 'string') {
      return badRequest(res, 'INVALID_ROW_ID', 'rowId must be a non-empty path segment');
    }

    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }

    const existing = await loadTaskWithAttentionOwners(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const currentTop = existing.attentionOwners[0]?.owner;
    if (!isAuthorizedForRow(authenticatedActor, currentTop)) {
      return sendError(res, 403, 'NOT_TOP_OWNER', 'Only the current top-of-stack actor (or Tom/Quinn) may remove attention-owner rows');
    }

    const removed = await prisma.$transaction(async (tx) => {
      const target = await tx.taskAttentionOwner.findUnique({ where: { id: rowId } });
      if (!target || target.taskId !== id) {
        return { kind: 'missing' } as const;
      }
      const reasonRaw = req.body?.reason;
      const reason = typeof reasonRaw === 'string' ? reasonRaw.trim() : '';
      await tx.taskAttentionOwner.delete({ where: { id: rowId } });
      // Renumber positions contiguously so a UI re-render shows the
      // expected [0..n-1] ordering.
      const remaining = await tx.taskAttentionOwner.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });
      for (let i = 0; i < remaining.length; i++) {
        const row = remaining[i];
        if (row.position !== i) {
          await tx.taskAttentionOwner.update({ where: { id: row.id }, data: { position: i } });
        }
      }
      await tx.taskComment.create({
        data: {
          taskId: id,
          author: authenticatedActor,
          body: `Attention owner "${target.owner}" removed by ${authenticatedActor}${reason ? `: ${reason}` : ''}`
        }
      });
      // Durable change cursor (task a3eaf271) - same transaction as the
      // removal and the renumbering.
      await recordTaskChange(tx, { taskId: id, kind: 'attention_owner', actor: authenticatedActor });
      return { kind: 'removed', row: target } as const;
    });

    if (removed.kind === 'missing') return notFound(res, 'ROW_NOT_FOUND', 'Attention-owner row not found on this task');

    const refreshed = await loadTask(id);
    return res.status(200).json({
      data: mapTask(refreshed, mapTaskOptionsFor(refreshed)),
      removed: removed.row
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /tasks/:id/attention-owners/self-resolve
 * Body: `{ note?: string }`
 * Auth: authenticated actor whose case-insensitive name equals
 *   `task.attentionOwners[0]` (the current actionable owner).
 * Effect: removes ONLY the current top row; later rows renumber up by
 *   one. Preserves `task.blocked`, `dependencyBlocked`, `assignee`,
 *   `approvals`, and `workflowHandoffRoleId/Gate/Reason`.
 * Returns 403 if attentionOwners is empty or the current top doesn't match.
 */
taskAttentionOwnersRouter.post('/tasks/:id/attention-owners/self-resolve', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }

    const noteRaw = req.body?.note;
    const note = typeof noteRaw === 'string' ? noteRaw.trim() : '';

    const existing = await loadTaskWithAttentionOwners(id);
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const top = existing.attentionOwners[0];
    if (!top) {
      return sendError(res, 403, 'NO_ACTIVE_BLOCKER', 'attentionOwners is empty; nothing to resolve');
    }
    // The Tom/Quinn override path runs BEFORE the same-owner check so the
    // call path "actor=Tom, current top=Quinn" succeeds without hitting the
    // generic 403. The override is the documented escape hatch matching the
    // lobster's escalation policy; see the per-row write endpoints' authz
    // section in docs/specs/attention-owner-escalations-tech-design.md.
    if (!isAuthorizedForRow(authenticatedActor, top.owner)) {
      return sendError(
        res,
        403,
        'NOT_TOP_OWNER',
        `Current top is "${top.owner}"; authenticated actor "${authenticatedActor}" cannot resolve`
      );
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.taskAttentionOwner.delete({ where: { id: top.id } });
      // Renumber so position 0 is the new top. Subsequent callers (UI
      // re-render, lobster sweep) read the same ordered invariant.
      const remaining = await tx.taskAttentionOwner.findMany({
        where: { taskId: id },
        orderBy: { position: 'asc' }
      });
      for (let i = 0; i < remaining.length; i++) {
        const row = remaining[i];
        if (row.position !== i) {
          await tx.taskAttentionOwner.update({ where: { id: row.id }, data: { position: i } });
        }
      }
      const nextTop = remaining[0]?.owner ?? null;
      await tx.taskComment.create({
        data: {
          taskId: id,
          author: authenticatedActor,
          body: `Attention blocker for ${authenticatedActor} resolved${note ? `: ${note}` : ''}. New top: ${nextTop ?? '(empty)'}`
        }
      });
      // Durable change cursor (task a3eaf271) - the top of the stack
      // changed, which is the single most board-visible attention event.
      await recordTaskChange(tx, { taskId: id, kind: 'attention_owner', actor: authenticatedActor });
      return { kind: 'resolved', nextTop } as const;
    });

    const refreshed = await loadTask(id);
    return res.status(200).json({
      data: mapTask(refreshed, mapTaskOptionsFor(refreshed)),
      resolved: top.owner,
      nextTopOwner: result.nextTop
    });
  } catch (error) {
    return next(error);
  }
});
