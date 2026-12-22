import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { attachDeliveryEvidenceVerdicts } from '../src/routes/tasks/_deliveryEvidence.ts';

describe('attachDeliveryEvidenceVerdicts', () => {
  it('performs no query for an empty batch', async () => {
    const client = { $queryRaw: vi.fn() };
    await expect(attachDeliveryEvidenceVerdicts([], client)).resolves.toEqual([]);
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it('attaches one small boolean verdict per task', async () => {
    const tasks = [{ id: '11111111-1111-1111-1111-111111111111', title: 'one' }];
    const client = {
      $queryRaw: vi.fn().mockResolvedValue([{ taskId: tasks[0].id, blocksQa: true }])
    };
    await expect(attachDeliveryEvidenceVerdicts(tasks, client)).resolves.toEqual([
      { ...tasks[0], deliveryEvidenceBlocksQa: true }
    ]);
    const query = client.$queryRaw.mock.calls[0][0];
    expect(query.strings.join(' ')).toContain('delivery_evidence_blocks_qa');
    expect(query.strings.join(' ')).not.toContain('TaskComment');
  });

  it('keeps the runtime marker vocabulary exclusively in the migration', () => {
    const runtime = readFileSync(new URL('../src/routes/tasks/_deliveryEvidence.ts', import.meta.url), 'utf8');
    const migration = readFileSync(new URL('../prisma/migrations/20261222090000_delivery_evidence_gate_function/migration.sql', import.meta.url), 'utf8');
    const markers = [
      '[lobster-state]', '[implementer-prs]', '[rowan-prs]',
      '[feature-task-progress-checklist]', '[code-task-progress-checklist]',
      '[feature-task-blocked]', '[code-task-blocked]',
      '[qa-agent-blocked]', '[qa-agent-deferred]'
    ];
    for (const marker of markers) {
      expect(migration).toContain(marker);
      expect(runtime).not.toContain(marker);
    }
  });

  it('fails closed when Postgres omits a requested verdict', async () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([]) };
    await expect(attachDeliveryEvidenceVerdicts([
      { id: '11111111-1111-1111-1111-111111111111' }
    ], client)).rejects.toThrow('verdict missing');
  });
});
