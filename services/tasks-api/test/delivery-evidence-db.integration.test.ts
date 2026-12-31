import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '../generated/prisma/index.js';
import { prisma } from '../src/lib/prisma.ts';
import { attachDeliveryEvidenceVerdicts } from '../src/routes/tasks/_deliveryEvidence.ts';

const taskIds: string[] = [];
const state = (fingerprint: string | null) =>
  `[lobster-state]\n\`\`\`json\n{"version":1,"failureFingerprint":${fingerprint === null ? 'null' : JSON.stringify(fingerprint)}}\n\`\`\``;

async function fixture(name: string, bodies: string[]) {
  const task = await prisma.task.create({
    data: {
      title: `delivery evidence db ${name} ${Date.now()}`,
      status: 'doing',
      priority: 'low',
      taskType: 'code',
      comments: { create: bodies.map((body, index) => ({
        author: 'IntegrationTest', body,
        createdAt: new Date(Date.UTC(2026, 11, 22, 0, index, 0))
      })) }
    }
  });
  taskIds.push(task.id);
  return task;
}

afterAll(async () => {
  if (taskIds.length) await prisma.task.deleteMany({ where: { id: { in: taskIds } } });
  await prisma.$disconnect();
});

describe('delivery_evidence_blocks_qa', () => {
  it.each([
    ['failed checklist', ['[code-task-progress-checklist]\nMissing delivery.', state('missing delivery')], true],
    ['fresh delivery after failure', [state('missing delivery'), '[implementer-prs] https://example.test/pr/1'], true],
    ['qa suppression', ['[qa-agent-blocked]\nQA pending.', state('qa pending')], false],
    ['clean state', ['[code-task-progress-checklist]\nOld failure.', state(null)], false],
    ['malformed state', ['[code-task-progress-checklist]\nOld failure.', '[lobster-state]\n```json\n{nope}\n```'], false],
    ['no state', ['[code-task-progress-checklist]\nMissing delivery.'], false],
    ['alternate delivery marker', [state('missing delivery'), '  [rowan-prs] https://example.test/pr/2'], true],
    ['deferred suppression', ['\u00a0[qa-agent-deferred]\nWait.', state('waiting')], false],
    ['marker mentioned only in prose', ['Human says [code-task-progress-checklist] is a marker.', state('missing')], false],
    ['blocked marker', ['\ufeff[feature-task-blocked]\nBlocked.', state('blocked')], true]
  ] as const)('%s', async (_name, bodies, expected) => {
    const task = await fixture(_name, [...bodies]);
    const [result] = await attachDeliveryEvidenceVerdicts([task]);
    expect(result.deliveryEvidenceBlocksQa).toBe(expected);
  });

  it('works when the session search_path omits the Tasks schema', async () => {
    const task = await fixture('search path', ['[code-task-progress-checklist]\nMissing.', state('missing')]);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL search_path = pg_catalog, public');
      const [result] = await attachDeliveryEvidenceVerdicts([task], tx);
      expect(result.deliveryEvidenceBlocksQa).toBe(true);
      await expect(tx.$queryRaw(Prisma.sql`SELECT "TaskComment"."body" FROM "TaskComment" LIMIT 1`))
        .rejects.toMatchObject({ code: 'P2010' });
    });
  });
});
