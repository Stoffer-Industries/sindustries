import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const fetchRequiredApprovalsMock = vi.fn();
const createTaskApprovalMock = vi.fn();
const deleteTaskApprovalMock = vi.fn();
const fetchAuthSessionMock = vi.fn();
const requestQaAgentOverrideMock = vi.fn();

vi.mock('../tasksApi.ts', async () => {
  const actual = await vi.importActual('../tasksApi.ts');
  return {
    ...actual,
    fetchRequiredApprovals: (...args) => fetchRequiredApprovalsMock(...args),
    createTaskApproval: (...args) => createTaskApprovalMock(...args),
    deleteTaskApproval: (...args) => deleteTaskApprovalMock(...args),
    fetchAuthSession: (...args) => fetchAuthSessionMock(...args),
    requestQaAgentOverride: (...args) => requestQaAgentOverrideMock(...args)
  };
});

const { ApprovalsSection } = await import('./ApprovalsSection.jsx');

const required = (types = ['spec', 'tech_design', 'qa_agent', 'accepted']) => ({
  taskType: 'feature', requiredApprovals: types, version: 1, source: 'builtin-default'
});
const approved = {
  id: 'a1', type: 'spec', owner: 'Tom', state: 'approved',
  approvedAt: '2026-08-08T05:00:00.000Z', revokedAt: null, note: null,
  createdAt: '2026-08-08T05:00:00.000Z', updatedAt: '2026-08-08T05:00:00.000Z'
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('ApprovalsSection', () => {
  beforeEach(() => {
    fetchRequiredApprovalsMock.mockReset();
    createTaskApprovalMock.mockReset();
    deleteTaskApprovalMock.mockReset();
    fetchAuthSessionMock.mockReset().mockResolvedValue({ actor: 'Tom', approvalTypes: ['spec', 'qa_agent'] });
    requestQaAgentOverrideMock.mockReset();
  });

  afterEach(() => vi.clearAllMocks());

  it('renders interactive rows and preserves approved owner avatar and tooltip', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required());
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [approved] }} />);

    expect(await screen.findByRole('checkbox', { name: 'Spec approval' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Tech Design approval' })).toBeDisabled();
    expect(screen.getByLabelText(/Spec approved by Tom/)).toBeInTheDocument();
    expect(screen.getByLabelText('Tom')).toBeInTheDocument();
  });

  it('renders Tom\'s tech_design checkbox enabled and replaces the QA grant checkbox with the override action (task 2c3bf69b + 6e0bd691)', async () => {
    // Tom's session includes tech_design + qa_agent as additive override
    // permissions (ACTOR_PERMISSIONS.Tom extended, task 2c3bf69b). The
    // component trusts approvalTypes from the server, so the tech_design
    // checkbox must render enabled.
    //
    // The `qa_agent` GRANT checkbox is deliberately NOT offered to Tom any
    // more (task 6e0bd691): every qa_agent grant runs the attestation gate,
    // so a bare Tom POST is refused with QA_EVIDENCE_GATE_BLOCKED — an
    // enabled checkbox would be a control that can only ever fail. Tom gets
    // the distinct "Request human override" action instead (the approved
    // design: "Request human override on an unapproved QA row, not an
    // enabled ordinary QA checkbox"). Revoking an already-granted QA row is
    // unchanged and still available through the checkbox.
    fetchAuthSessionMock.mockResolvedValue({ actor: 'Tom', approvalTypes: ['spec', 'accepted', 'tech_design', 'qa_agent'] });
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec', 'tech_design', 'qa_agent', 'accepted']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    expect(await screen.findByRole('checkbox', { name: 'Spec approval' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Tech Design approval' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Accepted approval' })).toBeEnabled();
    expect(screen.queryByRole('checkbox', { name: 'QA (Ash) approval' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request human override' })).toBeEnabled();
  });

  it('shows the Clerk actor without rendering password or local logout controls', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    expect(await screen.findByText('Signed in as Tom')).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Log out' })).not.toBeInTheDocument();
  });

  it('optimistically approves one row, disables only that row, and refreshes the parent', async () => {
    const mutation = deferred();
    const onTaskRefresh = vi.fn().mockResolvedValue(undefined);
    fetchAuthSessionMock.mockResolvedValue({ actor: 'Tom', approvalTypes: ['spec', 'tech_design', 'qa_agent'] });
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec', 'tech_design']));
    createTaskApprovalMock.mockReturnValue(mutation.promise);
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} onTaskRefresh={onTaskRefresh} />);

    const spec = await screen.findByRole('checkbox', { name: 'Spec approval' });
    const techDesign = screen.getByRole('checkbox', { name: 'Tech Design approval' });
    await userEvent.click(spec);

    expect(spec).toBeChecked();
    expect(spec).toBeDisabled();
    expect(techDesign).toBeEnabled();
    expect(createTaskApprovalMock).toHaveBeenCalledWith('task-1', { type: 'spec' });

    mutation.resolve(approved);
    await waitFor(() => expect(onTaskRefresh).toHaveBeenCalledWith('task-1'));
    await waitFor(() => expect(spec).toBeEnabled());
  });

  it('optimistically revokes an approved row through DELETE', async () => {
    const mutation = deferred();
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec']));
    deleteTaskApprovalMock.mockReturnValue(mutation.promise);
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [approved] }} />);

    const checkbox = await screen.findByRole('checkbox', { name: 'Spec approval' });
    await userEvent.click(checkbox);
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeDisabled();
    expect(deleteTaskApprovalMock).toHaveBeenCalledWith('task-1', 'spec');

    mutation.resolve({ ...approved, state: 'revoked' });
    await waitFor(() => expect(checkbox).toBeEnabled());
  });

  it('rolls back a failed mutation and exposes a row-level accessible error', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec']));
    createTaskApprovalMock.mockRejectedValue(new Error('Not allowed'));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    const checkbox = await screen.findByRole('checkbox', { name: 'Spec approval' });
    await userEvent.click(checkbox);

    expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed');
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeEnabled();
    expect(checkbox).toHaveAccessibleDescription('Not allowed');
  });

  it.each([
    [{ archivedAt: '2026-08-09T00:00:00.000Z', status: 'ready' }, 'archived'],
    [{ archivedAt: null, status: 'done' }, 'done']
  ])('keeps %s tasks immutable', async (immutableFields) => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['spec']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [], ...immutableFields }} />);
    expect(await screen.findByRole('checkbox', { name: 'Spec approval' })).toBeDisabled();
  });

  it('shows empty, missing-type, and fetch-error states', async () => {
    fetchRequiredApprovalsMock.mockResolvedValueOnce(required([]));
    const { rerender } = render(<ApprovalsSection task={{ id: '1', taskType: 'feature', approvals: [] }} />);
    expect(await screen.findByText('No approvals required for this task type.')).toBeInTheDocument();

    rerender(<ApprovalsSection task={{ id: '1', taskType: null, approvals: [] }} />);
    expect(screen.getByText('Select a task type to view required approvals.')).toBeInTheDocument();

    fetchRequiredApprovalsMock.mockRejectedValueOnce(new Error('boom'));
    rerender(<ApprovalsSection task={{ id: '1', taskType: 'code', approvals: [] }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
  });

  // --- qa_agent human override (task 6e0bd691, AC3) ------------------------

  const pendingOverride = {
    id: 'qa-1', type: 'qa_agent', owner: 'Ash', state: 'pending',
    approvedAt: null, revokedAt: null, note: null,
    createdAt: '2026-12-15T00:00:00.000Z', updatedAt: '2026-12-15T00:00:00.000Z',
    qaGrantSource: null,
    overrideRequestId: 'b5f3c0e2-0000-4000-8000-000000000001',
    overrideRequestedBy: 'Tom',
    overrideRequestedAt: '2026-12-15T00:00:00.000Z',
    overrideReason: 'Ash is unavailable; QA evidence reviewed manually.'
  };

  it.each([
    ['Quinn', ['tech_design']],
    ['Ash', ['qa_agent']],
    ['unknown-actor', []]
  ])('hides the override action from %s', async (actor, approvalTypes) => {
    fetchAuthSessionMock.mockResolvedValue({ actor, approvalTypes });
    fetchRequiredApprovalsMock.mockResolvedValue(required(['qa_agent']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    await screen.findByRole('checkbox', { name: 'QA (Ash) approval' });
    expect(screen.queryByRole('button', { name: 'Request human override' })).not.toBeInTheDocument();
  });

  it('requires a reason before sending the override request', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['qa_agent']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    await userEvent.click(await screen.findByRole('button', { name: 'Request human override' }));
    const dialog = await screen.findByRole('dialog', { name: 'Request human override' });
    expect(dialog).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Request override' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A reason is required for a human override.');
    expect(requestQaAgentOverrideMock).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText('Override reason (required)'), '  Ash is unavailable.  ');
    await userEvent.click(screen.getByRole('button', { name: 'Request override' }));

    await waitFor(() => expect(requestQaAgentOverrideMock).toHaveBeenCalledWith('task-1', {
      reason: 'Ash is unavailable.'
    }));
  });

  it('shows the pending override state after the request is recorded', async () => {
    const onTaskRefresh = vi.fn().mockResolvedValue(undefined);
    fetchRequiredApprovalsMock.mockResolvedValue(required(['qa_agent']));
    requestQaAgentOverrideMock.mockResolvedValue(pendingOverride);
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} onTaskRefresh={onTaskRefresh} />);

    await userEvent.click(await screen.findByRole('button', { name: 'Request human override' }));
    await userEvent.type(screen.getByLabelText('Override reason (required)'), 'Ash is unavailable.');
    await userEvent.click(screen.getByRole('button', { name: 'Request override' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Override requested by Tom');
    expect(screen.queryByRole('button', { name: 'Request human override' })).not.toBeInTheDocument();
    await waitFor(() => expect(onTaskRefresh).toHaveBeenCalledWith('task-1'));
  });

  it('surfaces an override request failure and keeps the modal open', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['qa_agent']));
    requestQaAgentOverrideMock.mockRejectedValue(new Error('qa_agent is already approved'));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [] }} />);

    await userEvent.click(await screen.findByRole('button', { name: 'Request human override' }));
    await userEvent.type(screen.getByLabelText('Override reason (required)'), 'Ash is unavailable.');
    await userEvent.click(screen.getByRole('button', { name: 'Request override' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('qa_agent is already approved');
    expect(screen.getByRole('dialog', { name: 'Request human override' })).toBeInTheDocument();
  });

  it('labels the grant source of an approved QA row', async () => {
    fetchRequiredApprovalsMock.mockResolvedValue(required(['qa_agent']));
    render(<ApprovalsSection task={{ id: 'task-1', taskType: 'feature', approvals: [
      { ...pendingOverride, state: 'approved', qaGrantSource: 'human_override', approvedAt: '2026-12-15T01:00:00.000Z' }
    ] }} />);

    expect(await screen.findByText('human override')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request human override' })).not.toBeInTheDocument();
  });
});
