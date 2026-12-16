import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { prisma } from '../lib/prisma.ts';
import { badRequest, notFound, sendError } from '../lib/http.ts';
import { requireQaOverrideRequester, requireQaOverrideFulfiller } from '../middleware/approvalAuth.ts';
import { parseTaskId } from './tasks/_validation.ts';
import { uuidPattern } from './tasks/_constants.ts';
import { mapTaskApproval } from './tasks/_mapper.ts';
import { validateEvidencePinShape } from '../lib/qaEvidenceAttestation.ts';
import { loadRequiredApprovalsConfig, gateOwnerFor, DEFAULT_APPROVAL_OWNERS } from '../config/requiredApprovals.ts';
import { recordTaskChange } from '../lib/changeCursor.ts';
import { approvalHandoffUpdate } from './taskApprovals.ts';

/**
 * Tom's `qa_agent` gate human-override request/fulfilment routes (task
 * `6e0bd691`, "Tom has no way to override the qa_agent gate in the Tasks
 * UI"). See docs/specs/qa-agent-gate-human-override-tasks-ui-tech-design.md.
 *
 * This is a DISTINCT, narrowly-scoped path from the ordinary `qa_agent`
 * approval write in `taskApprovals.ts`:
 *
 *   - `evaluateQaAttestation` in `qaEvidenceAttestation.ts` is completely
 *     untouched. A bare ordinary `qa_agent` POST — even from Tom — still
 *     goes through that gate and still fails `QA_EVIDENCE_GATE_BLOCKED`
 *     without an attestation. No actor exception is added anywhere in that
 *     file or in `ACTOR_PERMISSIONS`/`REVOKE_ONLY_PERMISSIONS`
 *     (`approvalAuth.ts`).
 *   - An override only ever exists as: (1) a REQUEST, created here by Tom
 *     with a server-derived actor/timestamp and a required reason, and
 *     then (2) a FULFILMENT, written here only by the trusted
 *     `feature_task_lobster` service credential supplying live PR evidence
 *     pins. Neither step alone grants anything; only a successful fulfil of
 *     a still-current request does.
 *   - Both routes operate on the SAME `TaskApproval` row the ordinary path
 *     writes to (`(taskId, type='qa_agent')` is unique) — there is no
 *     separate override table. This is what lets an attested grant racing a
 *     pending request win outright: it is the same compare-and-set target.
 */
export const qaAgentOverridesRouter = Router();

export const QA_OVERRIDE_NOT_REQUESTABLE = 'QA_OVERRIDE_NOT_REQUESTABLE';
export const QA_OVERRIDE_REQUEST_STALE = 'QA_OVERRIDE_REQUEST_STALE';

const QA_AGENT_TYPE = 'qa_agent' as const;
const MAX_REASON_LENGTH = 1000;

function immutableTask(res) {
  return sendError(res, 409, 'TASK_IMMUTABLE', 'Approvals cannot be changed on an archived or done task');
}

type ReasonValidation = { ok: true; reason: string } | { ok: false; message: string };

/**
 * Validate Tom's required override reason: a non-empty, trimmed string of
 * at most 1,000 characters (design contract). Pure and synchronous, mirrors
 * the shape of `normalizeNote` in `taskApprovals.ts` but is intentionally
 * NOT optional — an override reason is mandatory, where an ordinary
 * approval `note` is not.
 */
function validateOverrideReason(value: unknown): ReasonValidation {
  if (typeof value !== 'string') {
    return { ok: false, message: 'reason must be a non-empty string' };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: 'reason must not be empty' };
  }
  if (trimmed.length > MAX_REASON_LENGTH) {
    return { ok: false, message: `reason must be at most ${MAX_REASON_LENGTH} characters` };
  }
  return { ok: true, reason: trimmed };
}

function defaultQaAgentOwner(): string {
  const config = loadRequiredApprovalsConfig();
  return gateOwnerFor(config, QA_AGENT_TYPE) ?? DEFAULT_APPROVAL_OWNERS.qa_agent ?? 'Ash';
}

// --- Public: Tom requests an override --------------------------------------
//
// POST /tasks/:id/approvals/qa_agent/override-requests  { "reason": "..." }
//
// Authorized ONLY for a live Clerk session whose actor is exactly Tom
// (requireQaOverrideRequester, approvalAuth.ts). Every other human and every
// service credential — including one misconfigured with actor "Tom" — gets
// 403 QA_OVERRIDE_FORBIDDEN before this handler ever runs.
qaAgentOverridesRouter.post(
  '/tasks/:id/approvals/qa_agent/override-requests',
  requireQaOverrideRequester,
  async (req, res, next) => {
    try {
      const id = parseTaskId(req.params.id);
      if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

      // The requester is server-derived from the Clerk principal
      // (requireQaOverrideRequester already proved it is exactly "Tom").
      // Forbid a client from supplying its own actor/owner field the same
      // way the ordinary approval POST forbids a forged `owner` — the audit
      // trail must never be client-writable.
      if (
        Object.prototype.hasOwnProperty.call(req.body ?? {}, 'owner') ||
        Object.prototype.hasOwnProperty.call(req.body ?? {}, 'requestedBy')
      ) {
        return badRequest(
          res,
          'FORGEABLE_OVERRIDE_ACTOR',
          'The override requester is server-derived and must not be supplied'
        );
      }

      const reasonValidation = validateOverrideReason(req.body?.reason);
      // `reasonValidation.ok === false`, not `!reasonValidation.ok`: with
      // `strictNullChecks` off (this service's tsconfig), TS only narrows a
      // discriminated union through an explicit literal-equality check on
      // the discriminant (same caveat documented on `evaluateQaAttestation`
      // in qaEvidenceAttestation.ts) — negation does not narrow `.message`
      // into scope below.
      if (reasonValidation.ok === false) {
        return badRequest(res, 'INVALID_OVERRIDE_REASON', reasonValidation.message);
      }

      const actor = req.user!.actor;
      const now = new Date();
      const requestId = randomUUID();

      const result = await prisma.$transaction(async (tx) => {
        const task = await tx.task.findUnique({
          where: { id },
          select: { id: true, status: true, archivedAt: true }
        });
        if (!task) return { kind: 'missing' } as const;
        if (task.archivedAt || task.status === 'done') return { kind: 'immutable' } as const;

        const existing = await tx.taskApproval.findUnique({
          where: { taskId_type: { taskId: id, type: QA_AGENT_TYPE } }
        });
        // Design contract: "Approved rows -> 409 QA_OVERRIDE_NOT_REQUESTABLE."
        // An already-granted qa_agent gate (via either path) is not
        // requestable; it must be revoked first. A pending or revoked row —
        // including one with a stale/previous override request already on
        // it — IS requestable; a fresh request simply replaces the prior
        // request fields (new id, new timestamp, new reason), which also
        // naturally invalidates whatever request id was there before.
        if (existing?.state === 'approved') {
          return { kind: 'not_requestable' } as const;
        }

        const overrideFields = {
          overrideRequestId: requestId,
          overrideRequestedBy: actor,
          overrideRequestedAt: now,
          overrideReason: reasonValidation.reason
        };

        const approval = existing
          ? await tx.taskApproval.update({
              where: { taskId_type: { taskId: id, type: QA_AGENT_TYPE } },
              data: overrideFields
            })
          : await tx.taskApproval.create({
              data: {
                taskId: id,
                type: QA_AGENT_TYPE,
                owner: defaultQaAgentOwner(),
                state: 'pending',
                ...overrideFields
              }
            });

        await tx.taskComment.create({
          data: {
            taskId: id,
            author: actor,
            body: `QA override requested by ${actor} (request ${requestId}): ${reasonValidation.reason}`
          }
        });
        // Durable change cursor (task a3eaf271): a new/updated override
        // request is board-visible (the UI shows the pending-override
        // state), so it gets its own cursor row in the same transaction as
        // the write.
        await recordTaskChange(tx, { taskId: id, kind: 'approval', actor });

        return { kind: 'ok', approval } as const;
      });

      if (result.kind === 'missing') return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
      if (result.kind === 'immutable') return immutableTask(res);
      if (result.kind === 'not_requestable') {
        return sendError(
          res,
          409,
          QA_OVERRIDE_NOT_REQUESTABLE,
          'qa_agent is already approved; revoke it before requesting an override'
        );
      }
      return res.status(200).json({ data: mapTaskApproval(result.approval) });
    } catch (error) {
      return next(error);
    }
  }
);

// --- Private: the feature-task workflow fulfils an override ----------------
//
// POST /tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill
//   { "prNumber": 1234, "headSha": "<sha>", "acSectionDigest": "<sha256>" }
//
// Authorized ONLY for the `feature_task_lobster` service credential
// (requireQaOverrideFulfiller, approvalAuth.ts). No human session — Tom's
// own included — can satisfy this: the pins must come from the workflow's
// own live PR fetch, immediately before this call, never from a browser.
qaAgentOverridesRouter.post(
  '/tasks/:id/approvals/qa_agent/override-requests/:requestId/fulfill',
  requireQaOverrideFulfiller,
  async (req, res, next) => {
    try {
      const id = parseTaskId(req.params.id);
      if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

      const requestId = req.params.requestId;
      if (typeof requestId !== 'string' || !uuidPattern.test(requestId)) {
        return badRequest(res, 'INVALID_OVERRIDE_REQUEST_ID', 'requestId must be a 36-char UUID');
      }

      if (Object.prototype.hasOwnProperty.call(req.body ?? {}, 'owner')) {
        return badRequest(res, 'FORGEABLE_OVERRIDE_ACTOR', 'owner is server-derived and must not be supplied');
      }

      // Pin-shape validation ONLY (reused from qaEvidenceAttestation.ts) —
      // all three pins are required and structurally validated exactly as
      // the ordinary attestation gate validates them. This route does NOT
      // call evaluateQaAttestation itself: there is no attestation object
      // here (no failures array, no verifiedAt/TTL) because the approving
      // judgment is Tom's human override, not a live mechanical re-check.
      const pinVerdict = validateEvidencePinShape(req.body);
      if (pinVerdict.ok === false) {
        return badRequest(res, 'INVALID_OVERRIDE_EVIDENCE', pinVerdict.message);
      }

      const now = new Date();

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
            workflowHandoffReason: true
          }
        });
        if (!task) return { kind: 'missing' } as const;
        if (task.archivedAt || task.status === 'done') return { kind: 'immutable' } as const;

        const existing = await tx.taskApproval.findUnique({
          where: { taskId_type: { taskId: id, type: QA_AGENT_TYPE } }
        });
        // Compare-and-set against the CURRENT pending request only. Any of
        // the following make the request stale:
        //   - no row, or a row with no matching overrideRequestId at all
        //     (never requested, or a different/earlier request)
        //   - the row is already `approved` (an attested grant raced and
        //     won in the meantime — design contract: "An Ash attestation
        //     racing the request ... wins ... Fulfillment then returns 409
        //     QA_OVERRIDE_REQUEST_STALE" — or this exact request was
        //     already fulfilled once before, which also clears the id)
        // Same 409 code either way: from the workflow's perspective, "this
        // specific request id is no longer the one to act on" is a single
        // condition, not two.
        if (
          !existing ||
          existing.overrideRequestId !== requestId ||
          existing.state === 'approved' ||
          !existing.overrideRequestedBy ||
          !existing.overrideReason
        ) {
          return { kind: 'stale' } as const;
        }

        const approval = await tx.taskApproval.update({
          where: { taskId_type: { taskId: id, type: QA_AGENT_TYPE } },
          data: {
            owner: 'Tom',
            note: existing.overrideReason,
            state: 'approved',
            approvedAt: now,
            revokedAt: null,
            verifiedPrNumber: pinVerdict.prNumber,
            verifiedPrHeadSha: pinVerdict.headSha,
            verifiedAcSectionDigest: pinVerdict.acSectionDigest,
            qaGrantSource: 'human_override',
            // The request is consumed exactly once: clear it rather than
            // leaving it pointing at its own now-fulfilled id, so a later
            // re-request can never collide with it.
            overrideRequestId: null,
            overrideRequestedBy: null,
            overrideRequestedAt: null,
            overrideReason: null
          }
        });

        const handoffUpdate = approvalHandoffUpdate(task, QA_AGENT_TYPE, 'approved');
        if (handoffUpdate) {
          await tx.task.update({ where: { id }, data: handoffUpdate });
        }

        // Distinct audit comment from the ordinary `approvalAuditBody`
        // wording in taskApprovals.ts (AC1: distinguishable from an
        // Ash-verified grant), naming Tom as the human overrider and the
        // original requested reason, not "Ash".
        await tx.taskComment.create({
          data: {
            taskId: id,
            author: 'Tom',
            body: `qa_agent human override granted (request ${requestId}), reason: ${existing.overrideReason}`
          }
        });
        await recordTaskChange(tx, { taskId: id, kind: 'approval', actor: 'Tom' });

        return { kind: 'ok', approval } as const;
      });

      if (result.kind === 'missing') return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
      if (result.kind === 'immutable') return immutableTask(res);
      if (result.kind === 'stale') {
        return sendError(res, 409, QA_OVERRIDE_REQUEST_STALE, 'This override request is no longer current');
      }
      return res.status(200).json({ data: mapTaskApproval(result.approval) });
    } catch (error) {
      return next(error);
    }
  }
);
