import { useEffect, useState } from 'react';
import { Avatar } from '@sindustries/ui/react';
import {
  createTaskApproval,
  deleteTaskApproval,
  fetchAuthSession,
  fetchRequiredApprovals,
  requestQaAgentOverride
} from '../tasksApi.ts';
import { assigneeDisplayName, findAssigneeUser } from '../users/assignees.js';

const APPROVAL_LABELS = {
  spec: 'Spec',
  tech_design: 'Tech Design',
  qa_agent: 'QA (Ash)',
  accepted: 'Accepted'
};

const QA_AGENT_TYPE = 'qa_agent';

/**
 * The API caps an override reason at 1,000 characters (design contract in
 * docs/specs/qa-agent-gate-human-override-tasks-ui-tech-design.md). The UI
 * mirrors that cap so the textarea cannot produce a request the API will
 * reject with `INVALID_OVERRIDE_REASON`.
 */
const OVERRIDE_MAX_REASON = 1000;

function findApprovalForType(approvals, type) {
  if (!Array.isArray(approvals)) return null;
  return (
    approvals.find((approval) => approval.type === type && approval.state === 'approved') ??
    approvals.find((approval) => approval.type === type) ??
    null
  );
}

function replaceApproval(approvals, type, approval) {
  const next = (Array.isArray(approvals) ? approvals : []).filter((entry) => entry.type !== type);
  return approval ? [...next, approval] : next;
}

function formatApprovalTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString();
}

function approvalTooltip(approval, type, isPending) {
  const label = APPROVAL_LABELS[type];
  if (isPending) return `${label} approval updating`;
  if (!approval) return `${label} pending`;
  const owner = assigneeDisplayName(approval.owner) || approval.owner;
  const timestamp = formatApprovalTimestamp(approval.approvedAt);
  if (approval.state === 'revoked') {
    return `${label} revoked by ${owner}${timestamp ? ` on ${timestamp}` : ''}`;
  }
  return `${label} approved by ${owner}${timestamp ? ` on ${timestamp}` : ''}`;
}

/** Interactive, authenticated approval controls for the task editor. */
export function ApprovalsSection({ task, onTaskRefresh }) {
  const taskType = task?.taskType ?? null;
  const [requiredApprovals, setRequiredApprovals] = useState([]);
  const [approvals, setApprovals] = useState(task?.approvals ?? []);
  const [pendingTypes, setPendingTypes] = useState(() => new Set());
  const [rowErrors, setRowErrors] = useState({});
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [actor, setActor] = useState(null);
  const [authStatus, setAuthStatus] = useState('loading');
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideError, setOverrideError] = useState(null);
  const [overridePending, setOverridePending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchAuthSession()
      .then((currentActor) => {
        if (!cancelled) {
          setActor(currentActor);
          setAuthStatus('authenticated');
        }
      })
      .catch(() => {
        if (!cancelled) setAuthStatus('error');
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    setApprovals(task?.approvals ?? []);
  }, [task?.approvals]);

  useEffect(() => {
    if (!taskType) {
      setRequiredApprovals([]);
      setError(null);
      return;
    }
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    fetchRequiredApprovals(taskType)
      .then((response) => {
        if (!cancelled) setRequiredApprovals(response.requiredApprovals);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load required approvals');
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => { cancelled = true; };
  }, [taskType]);

  function requestToggle(type) {
    void toggleApproval(type);
  }

  async function toggleApproval(type) {
    const snapshot = findApprovalForType(approvals, type);
    const wasApproved = snapshot?.state === 'approved';
    const optimistic = wasApproved
      ? { ...snapshot, state: 'revoked', revokedAt: new Date().toISOString() }
      : {
          ...(snapshot ?? {}),
          id: snapshot?.id ?? `optimistic-${type}`,
          type,
          owner: snapshot?.owner ?? '',
          state: 'approved',
          approvedAt: new Date().toISOString(),
          revokedAt: null
        };

    setRowErrors((current) => ({ ...current, [type]: null }));
    setPendingTypes((current) => new Set(current).add(type));
    setApprovals((current) => replaceApproval(current, type, optimistic));

    try {
      const result = wasApproved
        ? await deleteTaskApproval(task.id, type)
        : await createTaskApproval(task.id, { type });
      setApprovals((current) => replaceApproval(current, type, result));
      if (onTaskRefresh) {
        try {
          await onTaskRefresh(task.id);
        } catch {
          setRowErrors((current) => ({
            ...current,
            [type]: 'Approval updated, but the task could not be refreshed.'
          }));
        }
      }
    } catch (err) {
      setApprovals((current) => replaceApproval(current, type, snapshot));
      setRowErrors((current) => ({
        ...current,
        [type]: err instanceof Error ? err.message : `Failed to update ${APPROVAL_LABELS[type]} approval`
      }));
    } finally {
      setPendingTypes((current) => {
        const next = new Set(current);
        next.delete(type);
        return next;
      });
    }
  }

  function openOverrideModal() {
    setOverrideReason('');
    setOverrideError(null);
    setOverrideOpen(true);
  }

  function closeOverrideModal() {
    if (overridePending) return;
    setOverrideOpen(false);
    setOverrideReason('');
    setOverrideError(null);
  }

  /**
   * Ask the API for Tom's human override of the `qa_agent` gate.
   *
   * The request is NOT a grant: the API records a pending request (server
   * derived requester/time/reason) and the next `verify_delivery` workflow
   * pass seals it with live PR evidence pins. The UI says so explicitly so
   * nobody reads "requested" as "approved".
   */
  async function submitOverride() {
    const reason = overrideReason.trim();
    if (!reason) {
      setOverrideError('A reason is required for a human override.');
      return;
    }
    setOverridePending(true);
    setOverrideError(null);
    try {
      const result = await requestQaAgentOverride(task.id, { reason });
      setApprovals((current) => replaceApproval(current, QA_AGENT_TYPE, result));
      setOverrideOpen(false);
      setOverrideReason('');
      if (onTaskRefresh) {
        try {
          await onTaskRefresh(task.id);
        } catch {
          setRowErrors((current) => ({
            ...current,
            [QA_AGENT_TYPE]: 'Override requested, but the task could not be refreshed.'
          }));
        }
      }
    } catch (err) {
      setOverrideError(err instanceof Error ? err.message : 'Failed to request a QA override');
    } finally {
      setOverridePending(false);
    }
  }

  if (!taskType) {
    return (
      <div className="approvals-section" aria-label="Approvals">
        <div className="approvals-header"><h4 className="si-font-display">Approvals</h4></div>
        <p className="small approvals-empty">Select a task type to view required approvals.</p>
      </div>
    );
  }

  const isImmutable = Boolean(task?.archivedAt) || task?.status === 'done';
  // The API authorises the override request for a live Clerk session whose
  // actor is exactly "Tom" (`requireQaOverrideRequester`). The client mirrors
  // that rule so no other actor is even offered the control — the server
  // refuses them regardless.
  const isTom = authStatus === 'authenticated' && actor?.actor === 'Tom';

  return (
    <div className="approvals-section" aria-label="Approvals">
      <div className="approvals-header">
        <h4 className="si-font-display">Approvals</h4>
        {isLoading ? <span className="small">Loading…</span> : null}
        {authStatus === 'authenticated' ? (
          <span className="approvals-session small">Signed in as {actor?.displayName || actor?.actor || actor?.username}</span>
        ) : authStatus === 'error' ? <span className="small approvals-error">Unable to verify current user</span> : null}
        {error ? <span className="small approvals-error" role="alert">{error}</span> : null}
      </div>
      {requiredApprovals.length === 0 ? (
        <p className="small approvals-empty">No approvals required for this task type.</p>
      ) : (
        <ul className="approvals-list" aria-label="Required approvals">
          {requiredApprovals.map((type) => {
            const approval = findApprovalForType(approvals, type);
            const owner = approval?.owner || null;
            const ownerUser = owner ? findAssigneeUser(owner) : null;
            const ownerLabel = owner ? assigneeDisplayName(owner) || owner : APPROVAL_LABELS[type];
            const state = approval?.state ?? 'pending';
            const isApproved = state === 'approved';
            const isRevoked = state === 'revoked';
            const isPending = pendingTypes.has(type);
            const isAuthorized = authStatus !== 'authenticated' || actor?.approvalTypes?.includes(type);
            const tooltip = authStatus === 'authenticated' && !isAuthorized
              ? `${APPROVAL_LABELS[type]} approval requires an authorized actor`
              : approvalTooltip(approval, type, isPending);
            // A `qa_agent` grant always runs the attestation gate, so an
            // ordinary Tom POST is refused with QA_EVIDENCE_GATE_BLOCKED. On
            // an unapproved QA row Tom therefore gets the override action
            // instead of a checkbox that could only ever fail.
            const isQaRow = type === QA_AGENT_TYPE;
            const hasPendingOverride = isQaRow && !isApproved && Boolean(approval?.overrideRequestId);
            const showOverrideAction = isQaRow && isTom && !isApproved && !hasPendingOverride;
            // Tom never gets the ordinary QA GRANT checkbox: every qa_agent
            // grant runs the attestation gate, so a bare Tom POST is refused
            // with QA_EVIDENCE_GATE_BLOCKED. The REVOKE path is unchanged —
            // an already-granted QA row still renders its checkbox.
            const hideQaCheckbox = isQaRow && isTom && !isApproved;

            const label = (
              <span className="approvals-row-label" title={tooltip} aria-label={tooltip}>
                {hideQaCheckbox ? null : (
                  <input
                    type="checkbox"
                    checked={isApproved}
                    disabled={isImmutable || isPending || authStatus !== 'authenticated' || !isAuthorized}
                    onChange={() => requestToggle(type)}
                    aria-label={`${APPROVAL_LABELS[type]} approval`}
                    aria-describedby={rowErrors[type] ? `approval-error-${type}` : undefined}
                  />
                )}
                <Avatar
                  size="sm"
                  src={ownerUser?.avatarSrc ?? null}
                  alt={ownerLabel}
                  aria-label={ownerLabel}
                  className={`approvals-avatar${isApproved ? ' is-approved' : ''}${isRevoked ? ' is-revoked' : ' is-pending'}`}
                />
                <span className="approvals-row-type">{APPROVAL_LABELS[type]}</span>
              </span>
            );

            return (
              <li key={type} className="approvals-row" data-state={state}>
                {label}
                {showOverrideAction ? (
                  <button
                    type="button"
                    className="approvals-override-button"
                    onClick={openOverrideModal}
                    disabled={isImmutable || isPending}
                  >
                    Request human override
                  </button>
                ) : null}
                {hasPendingOverride ? (
                  <span className="small approvals-override-pending" role="status">
                    Override requested by {approval.overrideRequestedBy || 'Tom'}
                    {approval.overrideRequestedAt ? ` on ${formatApprovalTimestamp(approval.overrideRequestedAt)}` : ''}
                    {' — awaiting the delivery workflow'}
                    {approval.overrideReason ? ` · Reason: ${approval.overrideReason}` : ''}
                  </span>
                ) : null}
                {isApproved && approval?.qaGrantSource ? (
                  <span className="small approvals-grant-source">
                    {approval.qaGrantSource === 'human_override' ? 'human override' : 'attested'}
                  </span>
                ) : null}
                {rowErrors[type] ? (
                  <span id={`approval-error-${type}`} className="small approvals-error" role="alert">
                    {rowErrors[type]}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {overrideOpen ? (
        <div className="approvals-override-modal" role="dialog" aria-modal="true" aria-labelledby="approval-override-title">
          <h5 id="approval-override-title" className="si-font-display">Request human override</h5>
          <p className="small">
            Overrides the QA (Ash) gate on this task. The request is recorded with your name and the
            time, and is sealed by the delivery workflow on its next pass — it is not an approval yet.
          </p>
          <label className="small" htmlFor="approval-override-reason">Override reason (required)</label>
          <textarea
            id="approval-override-reason"
            className="approvals-override-reason"
            value={overrideReason}
            maxLength={OVERRIDE_MAX_REASON}
            onChange={(event) => setOverrideReason(event.target.value)}
            aria-describedby="approval-override-hint"
            disabled={overridePending}
          />
          <p id="approval-override-hint" className="small">
            Stored permanently as a task comment. Do not include secrets.
          </p>
          {overrideError ? <span className="small approvals-error" role="alert">{overrideError}</span> : null}
          <div className="approvals-override-actions">
            <button type="button" onClick={closeOverrideModal} disabled={overridePending}>Cancel</button>
            <button type="button" onClick={submitOverride} disabled={overridePending}>
              {overridePending ? 'Requesting…' : 'Request override'}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
