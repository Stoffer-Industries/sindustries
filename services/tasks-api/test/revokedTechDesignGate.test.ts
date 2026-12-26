import { describe, expect, it } from 'vitest';
import { mapTask } from '../src/routes/tasks/_mapper.ts';

// Task 14d96fa1: a revoked `tech_design` approval is a design the reviewer
// CANNOT grant — the implementer owes a FRESH design. The derived gate must
// therefore be owned by the delivery owner (or absent entirely when there is
// no assignee) and NEVER by the reviewer.
const OPTIONS: NonNullable<Parameters<typeof mapTask>[1]> = {
  requiredApprovalTypes: ['spec', 'tech_design', 'qa_agent', 'accepted'],
  gateOwnersByType: {
    spec: 'Tom',
    tech_design: 'Quinn',
    qa_agent: 'Ash',
    accepted: 'Tom'
  }
};

function approvalRow(type: string, state: string) {
  return {
    id: `a-${type}`,
    type,
    owner: 'Quinn',
    state,
    approvedAt: new Date('2026-12-01T00:00:00.000Z'),
    revokedAt: state === 'revoked' ? new Date('2026-12-20T00:00:00.000Z') : null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-20T00:00:00.000Z')
  };
}

function readyTaskFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    title: 'Sample task',
    description: null,
    status: 'ready',
    statusChangedAt: new Date('2026-08-08T00:00:00.000Z'),
    priority: 'normal',
    assignee: 'Rowan',
    dueAt: null,
    completedAt: null,
    blocked: false,
    tags: [],
    comments: [],
    approvals: [],
    attentionOwners: [],
    dependencies: [],
    dependedOnBy: [],
    analyticsEvents: [],
    taskTags: [],
    blockedBy: [],
    dependedOnByIds: [],
    ...overrides
  };
}

function techDesignGate(task: Record<string, unknown>) {
  const result = mapTask(task, OPTIONS) as Record<string, unknown>;
  const gates = (result.workflowGates ?? []) as Array<Record<string, unknown>>;
  return gates.find((gate) => gate.gate === 'tech_design');
}

describe('mapTask — revoked tech_design gate ownership (task 14d96fa1)', () => {
  it('owns the tech_design gate by the delivery owner when the approval is revoked', () => {
    const gate = techDesignGate(
      readyTaskFixture({ approvals: [approvalRow('tech_design', 'revoked')] })
    );
    expect(gate).toBeDefined();
    expect(gate?.roleId).toBe('tech_design_gate');
    expect(gate?.owner).toBe('Rowan');
    expect(gate?.state).toBe('outstanding');
  });

  it('keeps the reviewer as the owner when the approval is pending', () => {
    // Negative control: the normal gate still belongs to Quinn.
    const gate = techDesignGate(
      readyTaskFixture({ approvals: [approvalRow('tech_design', 'pending')] })
    );
    expect(gate?.owner).toBe('Quinn');
  });

  it('keeps the reviewer as the owner when there is no approval row at all', () => {
    const gate = techDesignGate(readyTaskFixture());
    expect(gate?.owner).toBe('Quinn');
  });

  it('omits the tech_design gate when the approval is revoked and there is no assignee', () => {
    const gate = techDesignGate(
      readyTaskFixture({
        assignee: null,
        approvals: [approvalRow('tech_design', 'revoked')]
      })
    );
    expect(gate).toBeUndefined();
  });

  it('does not disturb the qa_agent gate derivation', () => {
    const result = mapTask(
      readyTaskFixture({
        status: 'doing',
        approvals: [approvalRow('qa_agent', 'pending')]
      }),
      OPTIONS
    ) as Record<string, unknown>;
    const gates = (result.workflowGates ?? []) as Array<Record<string, unknown>>;
    expect(gates).toContainEqual({
      roleId: 'qa_agent_gate',
      owner: 'Ash',
      gate: 'qa_agent',
      reason: null,
      state: 'outstanding'
    });
  });
});
