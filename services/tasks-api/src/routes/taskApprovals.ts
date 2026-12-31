import { Router } from 'express';
import { prisma } from '../lib/prisma.ts';
import { badRequest, notFound, sendError } from '../lib/http.ts';
import { authorizeApprovalRevocation, authorizeApprovalType, requireApprovalPrincipal, type ApprovalType } from '../middleware/approvalAuth.ts';
import { parseTaskId } from './tasks/_validation.ts';
import { acSectionDigestForDescription } from './tasks/_acBinding.ts';
import { mapTaskApproval } from './tasks/_mapper.ts';
import { validApprovalTypes } from './tasks/_constants.ts';
import { loadRequiredApprovalsConfig, requiredApprovalsFor } from '../config/requiredApprovals.ts';
import { workflowHandoffForApproval } from '../config/workflowHandoffs.ts';
import { evaluateQaAttestation, QA_EVIDENCE_GATE_BLOCKED } from '../lib/qaEvidenceAttestation.ts';
import { recordTaskChange } from '../lib/changeCursor.ts';

export const taskApprovalsRouter = Router();

function normalizeApprovalType(value): ApprovalType | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return validApprovalTypes.has(trimmed) ? trimmed as ApprovalType : null;
}

function normalizeNote(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function immutableTask(res) {
  return sendError(res, 409, 'TASK_IMMUTABLE', 'Approvals cannot be changed on an archived or done task');
}

// Exported so the qa_agent human-override fulfilment route
// (qaAgentOverrides.ts) can clear the same workflow-handoff gate on a
// successful override grant, exactly as the ordinary attested grant below
// does — one handoff-clearing implementation, not two that could drift.
export function approvalHandoffUpdate(task, type: ApprovalType, action: 'approved' | 'revoked') {
  const handoff = workflowHandoffForApproval(type);

  const update: Record<string, unknown> = {};

  if (handoff) {
    if (action === 'approved') {
      if (task.workflowHandoffGate === type) {
        update.workflowHandoffRoleId = null;
        update.workflowHandoffGate = null;
        update.workflowHandoffReason = null;
      }
    } else {
      const required = requiredApprovalsFor(loadRequiredApprovalsConfig(), task.taskType);
      if (required.includes(type)) {
        update.workflowHandoffRoleId = handoff.roleId;
        update.workflowHandoffGate = type;
        update.workflowHandoffReason = handoff.reason;
      }
    }
  }

  // AC3: approval writes no longer touch the `attentionOwners` stack. Gate
  // ownership lives in `workflowHandoffRoleId/Gate/Reason` only; the
  // ordered action/escalation stack is owned by the lobster's `api_patch`
  // path (which goes through the case-insensitive dedupe normalization in
  // routes/tasks/_validation.ts) and the new per-row endpoints in
  // routes/taskAttentionOwners.ts. The two planes never co-write.

  return Object.keys(update).length > 0 ? update : null;
}

export function approvalAuditBody(type: ApprovalType, action: 'approved' | 'revoked', actor: string) {
  return `Approval ${type} ${action} by ${actor}.`;
}

taskApprovalsRouter.get('/tasks/:id/approvals', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const task = await prisma.task.findFirst({
      where: { id, archivedAt: null },
      select: { id: true, approvals: { orderBy: [{ approvedAt: 'asc' }, { id: 'asc' }] } }
    });
    if (!task) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    return res.status(200).json({ data: task.approvals.map(mapTaskApproval) });
  } catch (error) { return next(error); }
});

taskApprovalsRouter.post('/tasks/:id/approvals', requireApprovalPrincipal, async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const type = normalizeApprovalType(req.body?.type);
    if (!type) return badRequest(res, 'INVALID_APPROVAL_TYPE', `type must be one of: ${Array.from(validApprovalTypes).sort().join(', ')}`);
    if (!authorizeApprovalType(req, res, type)) return;
    if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'owner')) {
      return badRequest(res, 'FORGEABLE_APPROVAL_OWNER', 'owner is server-derived and must not be supplied');
    }
    const note = normalizeNote(req.body?.note);
    if (note === undefined) return badRequest(res, 'INVALID_APPROVAL_NOTE', 'note must be a string when provided');
    const actor = req.approvalPrincipal!.actor;

    // AC1 of task ad8346ee: a `qa_agent` grant is refused unless it carries a
    // fresh attestation minted from the live mechanical AC-evidence check.
    // Scoped to `qa_agent` only (design decision D4) — `spec`, `tech_design`,
    // and `accepted` approvals are unaffected and carry no attestation.
    //
    // Enforced at this choke point deliberately: it is the single route through
    // which EVERY `qa_agent` approval is written, so the gate cannot be
    // bypassed by a future writer forgetting to call something first.
    // All three pins must be written together. `verifiedPrNumber` is not
    // redundant with the head SHA: it records *which* PR was attested, which
    // is what lets AC3's invalidation pass detect the #803 -> replacement-PR
    // swap (a grant minted on #803 whose pins still match a PR that no longer
    // belongs to the task). Validating a pin without persisting it would make
    // the third pin dead code.
    let evidencePins: { verifiedPrNumber: number; verifiedPrHeadSha: string; verifiedAcSectionDigest: string } | null = null;
    // task `6e0bd691`: every successful qa_agent grant through THIS route is
    // Ash's mechanically-attested path, never Tom's human override (that is
    // the separate qaAgentOverrides.ts fulfilment route, authorized only
    // for the feature_task_lobster credential). qaGrantSource is set below
    // so the two paths are distinguishable in the audit trail (AC1 of task
    // 6e0bd691), and the four override* fields are ALWAYS cleared on a
    // fresh attested grant — including when an outstanding override
    // request exists on this row — because an attested grant racing a
    // pending request wins (the request becomes stale; a later fulfil of
    // it returns 409 QA_OVERRIDE_REQUEST_STALE). For any non-qa_agent type
    // these fields were never populated in the first place; clearing them
    // unconditionally here is a safe no-op.
    const qaOverrideFieldsForWrite: {
      qaGrantSource: 'attested' | 'human_override' | null;
      overrideRequestId: string | null;
      overrideRequestedBy: string | null;
      overrideRequestedAt: Date | null;
      overrideReason: string | null;
    } = {
      qaGrantSource: null,
      overrideRequestId: null,
      overrideRequestedBy: null,
      overrideRequestedAt: null,
      overrideReason: null
    };
    if (type === 'qa_agent') {
      const verdict = evaluateQaAttestation(req.body);
      // `verdict.ok === false`, not `!verdict.ok`: with `strictNullChecks`
      // off (this service's tsconfig), TS only narrows a discriminated
      // union through an explicit literal-equality check on the
      // discriminant — negation and if/else-on-truthy narrowing both fail
      // to narrow `verdict` to the `ok: false` branch below.
      if (verdict.ok === false) {
        // No approval row is written on this path — that absence is asserted
        // directly by the AC1 test, because "returned a 4xx" alone would not
        // catch a regression that logged the rejection but still persisted.
        return res.status(409).json({
          error: {
            code: QA_EVIDENCE_GATE_BLOCKED,
            message: verdict.message,
            details: { reason: verdict.reason, failures: verdict.failures }
          }
        });
      }
      evidencePins = {
        verifiedPrNumber: verdict.prNumber,
        verifiedPrHeadSha: verdict.headSha,
        verifiedAcSectionDigest: verdict.acSectionDigest
      };
      qaOverrideFieldsForWrite.qaGrantSource = 'attested';
    }

    const result = await prisma.$transaction(async (tx) => {
      const task = await tx.task.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          archivedAt: true,
          taskType: true,
          description: true,
          workflowHandoffRoleId: true,
          workflowHandoffGate: true,
          workflowHandoffReason: true,
          attentionOwners: { orderBy: { position: 'asc' } }
        }
      });
      if (!task) return { kind: 'missing' } as const;
      if (task.archivedAt || task.status === 'done') return { kind: 'immutable' } as const;
      const existing = await tx.taskApproval.findUnique({ where: { taskId_type: { taskId: id, type } } });
      // D3 (tech design `7ef87027`, slice 2): the `tech_design` row binds to
      // the acceptance-criteria section it certified. The digest is computed
      // HERE, server-side, from the task description — the request body
      // cannot supply it, exactly like `owner` is server-derived. A task with
      // no parseable ACs gets `null`: no binding, never the retired empty-list
      // `specChecksum` identity (AC3).
      //
      // The `qa_agent` lane is untouched: its digest is the bare-hex PR-body
      // attestation family, a DIFFERENT family on the same column. Mixing the
      // two silently would mass-revoke QA grants fleet-wide.
      const taskAcDigest = type === 'tech_design'
        ? acSectionDigestForDescription(task.description)
        : null;
      const acBindingFields = type === 'tech_design'
        ? { verifiedAcSectionDigest: taskAcDigest }
        : {};
      // The identical-state no-op arm must NOT swallow a stale binding. That
      // arm returns the STORED row unchanged, so a `tech_design` row granted
      // before this feature existed — `verifiedAcSectionDigest: null`, which
      // is every live row including this task's own — could never acquire a
      // binding: `isStaleAcApproval` deliberately leaves an unbound row
      // alone, so the exact defect this task exists to close survived on it,
      // silently, forever. A binding that is not the task's CURRENT AC
      // section therefore defeats the no-op, and the grant falls through to
      // the upsert below, which writes `...acBindingFields`: a re-approval
      // REFRESHES the binding, which is what makes it an actual
      // re-certification (D3).
      const bindingIsCurrent =
        type !== 'tech_design' ||
        (existing?.verifiedAcSectionDigest ?? null) === taskAcDigest;
      if (existing?.state === 'approved' && existing.owner === actor && existing.note === note && bindingIsCurrent) {
        const handoffUpdate = approvalHandoffUpdate(task, type, 'approved');
        if (handoffUpdate) {
          await tx.task.update({ where: { id }, data: handoffUpdate });
          // Durable change cursor (task a3eaf271) - clearing the handoff is
          // a committed, board-visible task change, so it gets its own
          // cursor row inside the same transaction.
          await recordTaskChange(tx, { taskId: id, kind: 'approval', actor });
        }
        return { kind: 'approval', approval: existing } as const;
      }
      const now = new Date();
      const approval = await tx.taskApproval.upsert({
        where: { taskId_type: { taskId: id, type } },
        create: {
          taskId: id,
          type,
          owner: actor,
          note,
          state: 'approved',
          approvedAt: now,
          ...evidencePins,
          ...acBindingFields,
          ...(type === 'qa_agent' ? { qaGrantSource: qaOverrideFieldsForWrite.qaGrantSource } : {})
        },
        // A re-approval overwrites the pins with the freshly attested values.
        // This is what makes the attestation single-use in practice: a stale
        // grant cannot survive a later approval, it is replaced by evidence
        // that was checked at that moment. Spreading the optional fields
        // (rather than assigning `undefined`) keeps Prisma from stripping the
        // keys and treating them as "no change".
        update: {
          owner: actor,
          note,
          state: 'approved',
          approvedAt: now,
          revokedAt: null,
          ...(evidencePins ?? { verifiedPrNumber: null, verifiedPrHeadSha: null, verifiedAcSectionDigest: null }),
          // A re-approval REFRESHES the binding: the row now certifies the
          // task's CURRENT AC section, not the one it certified before. This
          // is what makes a re-approval an actual re-certification.
          ...acBindingFields,
          ...qaOverrideFieldsForWrite
        }
      });
      const handoffUpdate = approvalHandoffUpdate(task, type, 'approved');
      if (handoffUpdate) await tx.task.update({ where: { id }, data: handoffUpdate });
      await tx.taskComment.create({ data: { taskId: id, author: actor, body: approvalAuditBody(type, 'approved', actor) } });
      // Durable change cursor (task a3eaf271) - written INSIDE the approval's
      // own transaction, so a cursor row can never describe an approval that
      // was rolled back, and a committed approval can never be missing
      // from the cursor. An approval change is board-visible: the board
      // shows the approval badge, so a client must be told to refresh it.
      await recordTaskChange(tx, { taskId: id, kind: 'approval', actor });
      return { kind: 'approval', approval } as const;
    });
    if (result.kind === 'missing') return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    if (result.kind === 'immutable') return immutableTask(res);
    return res.status(200).json({ data: mapTaskApproval(result.approval) });
  } catch (error) { return next(error); }
});

taskApprovalsRouter.delete('/tasks/:id/approvals/:type', requireApprovalPrincipal, async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const type = normalizeApprovalType(req.params.type);
    if (!type) return badRequest(res, 'INVALID_APPROVAL_TYPE', `type must be one of: ${Array.from(validApprovalTypes).sort().join(', ')}`);
    // Revocation is authorised against the wider `revocationTypes` set so
    // the lobster can invalidate a stale `qa_agent` grant (AC3 of task
    // ad8346ee) while still being unable to grant one.
    if (!authorizeApprovalRevocation(req, res, type)) return;
    const actor = req.approvalPrincipal!.actor;

    const result = await prisma.$transaction(async (tx) => {
      const task = await tx.task.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          archivedAt: true,
          taskType: true,
          workflowHandoffRoleId: true,
          workflowHandoffGate: true,
          workflowHandoffReason: true,
          attentionOwners: { orderBy: { position: 'asc' } }
        }
      });
      if (!task) return { kind: 'missing' } as const;
      if (task.archivedAt || task.status === 'done') return { kind: 'immutable' } as const;
      const existing = await tx.taskApproval.findUnique({ where: { taskId_type: { taskId: id, type } } });
      if (!existing || existing.state === 'revoked') {
        if (existing?.state === 'revoked') {
          const handoffUpdate = approvalHandoffUpdate(task, type, 'revoked');
          if (handoffUpdate) {
            await tx.task.update({ where: { id }, data: handoffUpdate });
            // Durable change cursor (task a3eaf271) - restoring the
            // handoff gate is a committed, board-visible task change.
            await recordTaskChange(tx, { taskId: id, kind: 'approval', actor });
          }
        }
        return { kind: 'approval', approval: existing ?? null } as const;
      }
      const approval = await tx.taskApproval.update({
        where: { taskId_type: { taskId: id, type } },
        data: { state: 'revoked', revokedAt: new Date() }
      });
      const handoffUpdate = approvalHandoffUpdate(task, type, 'revoked');
      if (handoffUpdate) await tx.task.update({ where: { id }, data: handoffUpdate });
      await tx.taskComment.create({ data: { taskId: id, author: actor, body: approvalAuditBody(type, 'revoked', actor) } });
      // Durable change cursor (task a3eaf271) - same transaction as the
      // revocation, for the same reason as the approval path.
      await recordTaskChange(tx, { taskId: id, kind: 'approval', actor });
      return { kind: 'approval', approval } as const;
    });
    if (result.kind === 'missing') return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    if (result.kind === 'immutable') return immutableTask(res);
    return res.status(200).json({ data: result.approval ? mapTaskApproval(result.approval) : null });
  } catch (error) { return next(error); }
});
