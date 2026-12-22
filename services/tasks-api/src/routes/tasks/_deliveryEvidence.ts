import { Prisma } from '../../../generated/prisma/index.js';
import { prisma } from '../../lib/prisma.ts';
import { qualifiedRelation } from '../../lib/schemaPreflight.ts';

type DeliveryEvidenceVerdictRow = { taskId: string; blocksQa: boolean };

export type DeliveryEvidenceClient = {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
};

/** Load Postgres-owned verdicts without transferring comment bodies. */
export async function attachDeliveryEvidenceVerdicts<T extends { id: string }>(
  tasks: readonly T[],
  client: DeliveryEvidenceClient = prisma
): Promise<Array<T & { deliveryEvidenceBlocksQa: boolean }>> {
  if (tasks.length === 0) return [];
  const ids = tasks.map((task) => task.id);
  const rows = await client.$queryRaw<DeliveryEvidenceVerdictRow[]>(Prisma.sql`
    SELECT ids.task_id::text AS "taskId",
      ${qualifiedRelation('delivery_evidence_blocks_qa')}(ids.task_id) AS "blocksQa"
    FROM unnest(ARRAY[${Prisma.join(ids)}]::uuid[]) AS ids(task_id)
  `);
  const verdicts = new Map(rows.map((row) => [row.taskId, row.blocksQa]));
  return tasks.map((task) => {
    if (!verdicts.has(task.id)) throw new Error(`delivery-evidence verdict missing for task ${task.id}`);
    return { ...task, deliveryEvidenceBlocksQa: verdicts.get(task.id) === true };
  });
}
