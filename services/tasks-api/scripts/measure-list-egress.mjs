#!/usr/bin/env node
/**
 * AC1 measurement harness — Tasks board egress from Neon
 * (task `f597a4a3-027e-4146-9276-2967a8e43b59`, "Reduce Tasks/Neon egress
 * from full-thread polling"; approved tech design §"Measurement and
 * acceptance method").
 *
 * WHAT IT DOES
 *   Seeds a deterministic, production-representative task set into a
 *   throwaway database, then measures the two list-response shapes that the
 *   board used to ship and now ships:
 *
 *     before  the pre-change list row: the full task contract (description,
 *             approvals, attention owners, dependencies, tags) — the shape
 *             `origin/main` returned for every board row, every 3 seconds.
 *     after   the bounded summary row (`TASK_SUMMARY_SELECT`) plus the
 *             conditional read: unchanged polls answer `304` with no body.
 *
 *   It then projects both to a monthly figure under a documented visible-board
 *   assumption and checks the candidate against the AC1 ceiling (5 GB/month).
 *
 * WHAT IT DOES NOT DO
 *   It does not touch production, does not record task bodies in its report,
 *   and does not claim AC1 on its own — AC1 also needs the two production
 *   24-hour Neon windows recorded in `docs/ops/tasks-neon-egress-measurement.md`.
 *
 * USAGE
 *   npx tsx services/tasks-api/scripts/measure-list-egress.mjs [options]
 *   node services/tasks-api/scripts/measure-list-egress.mjs --help
 *
 *   --database-url <url>      Target database (default: the local dev DB).
 *                             The ambient DATABASE_URL is ignored on purpose,
 *                             so a stray production URL cannot be seeded.
 *   --tasks <n>               Representative task rows to seed (default 120).
 *   --limit <n>               Board page size to measure (default 50).
 *   --seed <n>               PRNG seed (default 20261210).
 *   --before-cadence <sec>    Legacy visible-board poll interval (default 3).
 *   --after-cadence <sec>     Candidate visible-board poll interval (default 30).
 *   --writes-per-hour <n>     Summary-visible writes during the simulated
 *                             hour (default 12 — one every 5 minutes).
 *   --visible-hours <n>       Visible-board hours per day (default 8).
 *   --keep                    Do not delete the seeded rows afterwards.
 *   --json                    Print the machine-readable report only.
 *
 * The script is `.mjs` but imports the service's TypeScript modules, so the
 * measurement run needs `tsx`; `--help` works under plain `node`.
 */

import process from 'node:process';

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  printHelp();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------
// The service modules read configuration at import time. Seed the same
// defaults the vitest setup uses so importing them never depends on the
// caller's shell.
process.env.NODE_ENV = process.env.NODE_ENV ?? 'test';
process.env.X_CLIENT = process.env.X_CLIENT ?? 'fake';
process.env.CONTENT_SCHEDULER_JOB_ADAPTER = process.env.CONTENT_SCHEDULER_JOB_ADAPTER ?? 'in-process';
process.env.DATABASE_URL =
  args.databaseUrl ??
  'postgresql://postgres:postgres@localhost:6432/sindustries_dev?schema=tasks_api';
process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS =
  process.env.TASKS_API_APPROVAL_SERVICE_CREDENTIALS ??
  JSON.stringify([{ token: 'egress-measurement-token-long-enough', actor: 'EgressMeasurement', approvalTypes: [] }]);
// An ambient Clerk secret must never reach a measurement process.
delete process.env.CLERK_SECRET_KEY;
delete process.env.CLERK_JWT_KEY;
delete process.env.TASKS_API_CLERK_ISSUER;
delete process.env.TASKS_API_CLERK_AUTHORIZED_USERS;
delete process.env.TASKS_API_CLERK_AUTHORIZED_PARTIES;

const { prisma } = await import('../src/lib/prisma.ts');
const { TASK_SUMMARY_SELECT, mapTaskSummary } = await import('../src/routes/tasks/_summary.ts');
const { mapTask } = await import('../src/routes/tasks/_mapper.ts');
const { dependencyInclude } = await import('../src/routes/tasks/_constants.ts');
const { buildListEtag, ifNoneMatchMatches, normalizeListQueryKey, listQueryKeyHash } =
  await import('../src/routes/tasks/_etag.ts');

const MARKER = 'egress-measure';
const TASK_COUNT = args.tasks;
const LIMIT = args.limit;
const VISIBLE_HOURS_PER_DAY = args.visibleHours;
const MONTHLY_CEILING_BYTES = 5_000_000_000;

const rand = mulberry32(args.seed);

/** The pre-change list row shape (`origin/main`, `taskListInclude`). */
const LEGACY_LIST_INCLUDE = {
  tags: { include: { tag: true } },
  approvals: true,
  attentionOwners: { orderBy: { position: 'asc' } },
  ...dependencyInclude
};

function mapLegacyListRow(task) {
  const mapped = mapTask(task);
  // `origin/main` shipped `comments: []` on every list row.
  return { ...mapped, comments: [] };
}

function representativeDescription(index) {
  const blocks = [];
  for (let b = 0; b < 4; b += 1) {
    blocks.push(
      `Section ${b + 1} of the representative task body ${index}: ` +
        'acceptance criteria, validation notes and rollout context. '.repeat(6)
    );
  }
  return blocks.join('\n\n');
}

async function seed() {
  const created = [];
  const tagNames = [];
  const base = Date.UTC(2026, 10, 1, 0, 0, 0);
  const statuses = ['open', 'doing', 'acceptance', 'done'];
  const priorities = ['low', 'medium', 'high', 'urgent'];
  const assignees = ['Rowan', 'Quinn', 'Ash', 'Tom', null];
  const taskTypes = ['feature', 'code', 'content', null];

  for (let i = 0; i < TASK_COUNT; i += 1) {
    const task = await prisma.task.create({
      data: {
        title: `${MARKER} row ${i} — representative board title`,
        description: representativeDescription(i),
        status: statuses[i % statuses.length],
        priority: priorities[i % priorities.length],
        assignee: assignees[i % assignees.length],
        taskType: taskTypes[i % taskTypes.length],
        createdAt: new Date(base - i * 60_000),
        updatedAt: new Date(base - i * 60_000)
      }
    });
    created.push(task.id);

    for (let t = 0; t < 3; t += 1) {
      const name = `${MARKER}-tag-${i}-${t}`;
      const tag = await prisma.tag.create({ data: { name } });
      tagNames.push(tag.id);
      await prisma.taskTag.create({ data: { taskId: task.id, tagId: tag.id } });
    }

    for (let c = 0; c < 2; c += 1) {
      await prisma.taskComment.create({
        data: {
          taskId: task.id,
          author: c === 0 ? 'Rowan' : 'Lobster',
          body: `Representative comment thread entry ${c} for row ${i}. `.repeat(5)
        }
      });
    }

    for (const [type, owner] of [
      ['qa_agent', 'Ash'],
      ['tech_design', 'Quinn']
    ]) {
      await prisma.taskApproval.create({
        data: { taskId: task.id, type, owner, state: 'pending' }
      });
    }

    for (const [position, owner] of [
      [0, 'Quinn'],
      [1, 'Ash']
    ]) {
      await prisma.taskAttentionOwner.create({
        data: { taskId: task.id, owner, position, addedBy: 'Lobster' }
      });
    }

    if (i > 0) {
      await prisma.taskDependency.create({
        data: { taskId: task.id, dependsOnId: created[i - 1] }
      });
    }
  }

  return { taskIds: created, tagIds: tagNames };
}

async function cleanup(seedResult) {
  await prisma.task.deleteMany({ where: { id: { in: seedResult.taskIds } } });
  await prisma.tag.deleteMany({ where: { id: { in: seedResult.tagIds } } });
}

async function measurePayloads() {
  const legacyRows = await prisma.task.findMany({
    where: { title: { startsWith: MARKER } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    include: LEGACY_LIST_INCLUDE,
    take: LIMIT
  });
  const summaryRows = await prisma.task.findMany({
    where: { title: { startsWith: MARKER } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: TASK_SUMMARY_SELECT,
    take: LIMIT
  });

  const legacyBody = Buffer.byteLength(JSON.stringify(legacyRows.map(mapLegacyListRow)), 'utf8');
  const summaryBody = Buffer.byteLength(JSON.stringify(summaryRows.map(mapTaskSummary)), 'utf8');

  return {
    legacyBodyBytes: legacyBody,
    summaryBodyBytes: summaryBody,
    legacyRows: legacyRows.length,
    summaryRows: summaryRows.length
  };
}

async function readRevision() {
  const row = await prisma.taskListRevision.findUnique({ where: { key: 'summary' } });
  if (!row) {
    throw new Error(
      'TaskListRevision row "summary" is missing — run `npm run prisma:migrate --workspace services/tasks-api` against the target database first.'
    );
  }
  return row.revision;
}

/**
 * Simulate one hour of visible-board traffic against the candidate and count
 * the bytes that would leave Neon.
 *
 * The conditional-read decision uses the service's own ETag helpers and the
 * durable revision, so the 304/200 split is the one the route makes.
 */
async function simulateAfter(cadenceSeconds, writesPerHour) {
  const requestsPerHour = Math.floor(3600 / cadenceSeconds);
  const queryKey = normalizeListQueryKey({ status: null, priority: null, tag: null, assignee: null, sort: 'createdAt', limit: LIMIT });
  const queryKeyHash = listQueryKeyHash(queryKey);

  let revision = await readRevision();
  // The server's validator for the current revision, and the validator the
  // browser holds. They only match while nothing summary-visible changed.
  let serverEtag = buildListEtag(revision, queryKeyHash);
  let clientEtag = null;
  let conditionalRequests = 0;
  let notModified = 0;
  let fullResponses = 0;
  let responseBytes = 0;
  let triggerAdvanced = true;

  const summaryRows = await prisma.task.findMany({
    where: { title: { startsWith: MARKER } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: TASK_SUMMARY_SELECT,
    take: LIMIT
  });
  const summaryBodyBytes = Buffer.byteLength(JSON.stringify(summaryRows.map(mapTaskSummary)), 'utf8');

  // One summary-visible write every `3600 / writesPerHour` seconds: the
  // trigger advances the revision, so the next poll has to ship a new body.
  const writeIntervalSeconds = writesPerHour > 0 ? Math.floor(3600 / writesPerHour) : Infinity;

  for (let i = 0; i < requestsPerHour; i += 1) {
    const elapsedSeconds = i * cadenceSeconds;
    if (writesPerHour > 0 && elapsedSeconds > 0 && elapsedSeconds % writeIntervalSeconds === 0) {
      const target = summaryRows[Math.floor(rand() * Math.max(summaryRows.length, 1))];
      if (target) {
        await prisma.task.update({
          where: { id: target.id },
          data: { title: `${target.title} (r${revision.toString()})` }
        });
      }
      const next = await readRevision();
      if (next === revision) triggerAdvanced = false;
      revision = next;
      serverEtag = buildListEtag(revision, queryKeyHash);
    }

    conditionalRequests += 1;
    if (clientEtag !== null && ifNoneMatchMatches(clientEtag, serverEtag)) {
      notModified += 1; // 304 — no body, no list query
    } else {
      fullResponses += 1;
      responseBytes += summaryBodyBytes;
      clientEtag = serverEtag;
    }
  }

  return {
    cadenceSeconds,
    requestsPerHour,
    conditionalRequests,
    notModified,
    fullResponses,
    responseBytes,
    bytesPerHour: responseBytes,
    triggerAdvanced
  };
}

function simulateBefore(cadenceSeconds, legacyBodyBytes) {
  const requestsPerHour = Math.floor(3600 / cadenceSeconds);
  const responseBytes = requestsPerHour * legacyBodyBytes;
  return {
    cadenceSeconds,
    requestsPerHour,
    fullResponses: requestsPerHour,
    responseBytes,
    bytesPerHour: responseBytes
  };
}

function projectMonthly(bytesPerHour) {
  return bytesPerHour * VISIBLE_HOURS_PER_DAY * 30;
}

function formatBytes(bytes) {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(2)} KB`;
  return `${bytes} B`;
}

async function main() {
  const startedAt = new Date().toISOString();
  const seedResult = await seed();

  try {
    const payloads = await measurePayloads();
    const before = simulateBefore(args.beforeCadence, payloads.legacyBodyBytes);
    const after = await simulateAfter(args.afterCadence, args.writesPerHour);

    const beforeMonthly = projectMonthly(before.bytesPerHour);
    const afterMonthly = projectMonthly(after.bytesPerHour);
    const withinCeiling = afterMonthly <= MONTHLY_CEILING_BYTES;

    // Sensitivity: how many representative rows still fit under the ceiling
    // at the candidate cadence (the summary body scales with the page size).
    const perRowSummaryBytes = payloads.summaryBodyBytes / Math.max(payloads.summaryRows, 1);
    const fullResponsesPerHour = after.fullResponses;
    const maxRows =
      perRowSummaryBytes > 0
        ? Math.floor(
            MONTHLY_CEILING_BYTES /
              (VISIBLE_HOURS_PER_DAY * 30 * fullResponsesPerHour * perRowSummaryBytes)
          )
        : 0;

    const report = {
      startedAt,
      database: process.env.DATABASE_URL.replace(/:\/\/([^:]+):([^@]+)@/, '://$1:***@'),
      seed: args.seed,
      representativeTasks: TASK_COUNT,
      boardPageSize: LIMIT,
      visibleHoursPerDay: VISIBLE_HOURS_PER_DAY,
      payloads: {
        legacyBodyBytes: payloads.legacyBodyBytes,
        summaryBodyBytes: payloads.summaryBodyBytes,
        legacyRowsMeasured: payloads.legacyRows,
        summaryRowsMeasured: payloads.summaryRows,
        legacyBytesPerRow: Math.round(payloads.legacyBodyBytes / Math.max(payloads.legacyRows, 1)),
        summaryBytesPerRow: Math.round(payloads.summaryBodyBytes / Math.max(payloads.summaryRows, 1)),
        reductionRatio:
          payloads.legacyBodyBytes > 0 ? payloads.summaryBodyBytes / payloads.legacyBodyBytes : 0
      },
      before,
      after,
      projection: {
        monthlyCeilingBytes: MONTHLY_CEILING_BYTES,
        beforeMonthlyBytes: beforeMonthly,
        afterMonthlyBytes: afterMonthly,
        beforeMonthly: formatBytes(beforeMonthly),
        afterMonthly: formatBytes(afterMonthly),
        reductionFactor: beforeMonthly > 0 ? beforeMonthly / afterMonthly : 0,
        withinCeiling,
        maxRepresentativeRowsWithinCeiling: maxRows
      }
    };

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
    }

    if (!withinCeiling) {
      process.exitCode = 1;
      console.error('\nFAIL: the candidate projection is above the 5 GB/month AC1 ceiling.');
    }
    if (!after.triggerAdvanced) {
      console.error(
        '\nWARNING: the list-revision trigger did not advance on a summary-visible write — the 304 share above is optimistic.'
      );
      process.exitCode = 1;
    }
  } finally {
    if (!args.keep) {
      await cleanup(seedResult);
    }
    await prisma.$disconnect();
  }
}

function printReport(report) {
  const p = report.payloads;
  console.log('Tasks board egress — AC1 measurement (task f597a4a3)');
  console.log('======================================================');
  console.log(`database                 ${report.database}`);
  console.log(`seed                     ${report.seed}`);
  console.log(`representative tasks     ${report.representativeTasks} (board page ${report.boardPageSize})`);
  console.log(`visible-board hours/day   ${report.visibleHoursPerDay}`);
  console.log('');
  console.log('Payload per list response');
  console.log(`  before (full row)       ${p.legacyBodyBytes} B (${p.legacyBytesPerRow} B/row)`);
  console.log(`  after  (summary row)    ${p.summaryBodyBytes} B (${p.summaryBytesPerRow} B/row)`);
  console.log(`  reduction               ${(p.reductionRatio * 100).toFixed(1)}% of the before payload`);
  console.log('');
  console.log('Simulated visible-board hour');
  console.log(
    `  before @ ${report.before.cadenceSeconds}s   ${report.before.requestsPerHour} requests, ` +
      `${report.before.fullResponses} full bodies, ${formatBytes(report.before.bytesPerHour)}/h`
  );
  console.log(
    `  after  @ ${report.after.cadenceSeconds}s   ${report.after.requestsPerHour} requests, ` +
      `${report.after.fullResponses} full bodies, ${report.after.notModified} 304s, ` +
      `${formatBytes(report.after.bytesPerHour)}/h`
  );
  console.log('');
  console.log('30-day projection (visible-board hours only)');
  console.log(`  before                  ${report.projection.beforeMonthly}`);
  console.log(`  after                   ${report.projection.afterMonthly}`);
  console.log(`  ceiling                 ${formatBytes(report.projection.monthlyCeilingBytes)}/month`);
  console.log(`  within ceiling          ${report.projection.withinCeiling ? 'YES' : 'NO'}`);
  console.log(
    `  reduction factor        ${report.projection.reductionFactor.toFixed(1)}x ` +
      `(headroom to ${report.projection.maxRepresentativeRowsWithinCeiling} representative rows on one page)`
  );
  console.log('');
  console.log(
    'Note: the production 24-hour Neon windows recorded in ' +
      'docs/ops/tasks-neon-egress-measurement.md are the other half of AC1.'
  );
}

function printHelp() {
  console.log(
    [
      'measure-list-egress.mjs — AC1 measurement harness for task f597a4a3 (Tasks/Neon egress).',
      '',
      'Usage:',
      '  npx tsx services/tasks-api/scripts/measure-list-egress.mjs [options]',
      '  node services/tasks-api/scripts/measure-list-egress.mjs --help',
      '',
      'Options:',
      '  --database-url <url>     Target database (default: local dev DB; the ambient',
      '                           DATABASE_URL is ignored so production cannot be seeded).',
      '  --tasks <n>              Representative task rows to seed (default 120).',
      '  --limit <n>              Board page size to measure (default 50).',
      '  --seed <n>               PRNG seed (default 20261210).',
      '  --before-cadence <sec>   Legacy poll interval (default 3).',
      '  --after-cadence <sec>    Candidate poll interval (default 30).',
      '  --writes-per-hour <n>    Summary-visible writes per simulated hour (default 12).',
      '  --visible-hours <n>      Visible-board hours per day (default 8).',
      '  --keep                   Keep the seeded rows.',
      '  --json                   Machine-readable report only.',
      ''
    ].join('\n')
  );
}

function parseArgs(argv) {
  const out = {
    help: false,
    json: false,
    keep: false,
    databaseUrl: null,
    tasks: 120,
    limit: 50,
    seed: 20261210,
    beforeCadence: 3,
    afterCadence: 30,
    writesPerHour: 12,
    visibleHours: 8
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--keep':
        out.keep = true;
        break;
      case '--database-url':
        out.databaseUrl = next();
        break;
      case '--tasks':
        out.tasks = Number.parseInt(next(), 10);
        break;
      case '--limit':
        out.limit = Number.parseInt(next(), 10);
        break;
      case '--seed':
        out.seed = Number.parseInt(next(), 10);
        break;
      case '--before-cadence':
        out.beforeCadence = Number.parseInt(next(), 10);
        break;
      case '--after-cadence':
        out.afterCadence = Number.parseInt(next(), 10);
        break;
      case '--writes-per-hour':
        out.writesPerHour = Number.parseInt(next(), 10);
        break;
      case '--visible-hours':
        out.visibleHours = Number.parseInt(next(), 10);
        break;
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    }
  }
  return out;
}

/** Deterministic PRNG so a seeded run is reproducible. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

await main();
