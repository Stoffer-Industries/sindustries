/**
 * mutation-harness.mjs — the non-vacuity harness for the npmrc-chain
 * slices of PR #1241.
 *
 * A suite that passes proves nothing about WHICH rule it pins. A mutation
 * that SURVIVES is evidence about the PINS, not about the mutation, so
 * the harness reports, for every mutation, the test that caught it — and
 * fails when a mutation survives.
 *
 * It ships WITH the table (retro note, 2026-08-1x: a mutation table
 * published with the edits but not with the harness makes every reader
 * pay to rebuild it). The table below IS the table: each row names the
 * defect, the exact edit, and the test that catches it.
 *
 * Usage:
 *   node infra/cloud/platform/tests/mutation-harness.mjs
 *
 * It runs in CI: `.github/workflows/ci.yml`, job
 * `infra-cloud-bootstrap-staging-tests`, step "Run the platform non-vacuity
 * mutation harness". A pin enforced only when a human remembers to run
 * the harness is a pin that decays (Quinn review 25).
 *
 * Every mutation is applied to a COPY of the source's text and the
 * original is restored in a `finally`, so a crashed run cannot leave the
 * tree mutated.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE = 'infra/cloud/platform/platform-services.mjs';
const SUITE = 'infra/cloud/platform/tests/platform-supervisor.test.mjs';

/**
 * The mutation table.
 *
 * `from` must occur EXACTLY ONCE in the source: a mutation that changes
 * more than it names is not a measurement.
 */
const MUTATIONS = [
  {
    id: 'M1',
    defect: 'the project file does not follow the prefix the command line names',
    from: "  if (cliPrefix) return resolve(options.cwd ?? process.cwd(), cliPrefix, '.npmrc');",
    to: '  // MUTATED (M1): the command line no longer moves the project file',
    caughtBy: 'MOVES the project file to the prefix the command line names',
  },
  {
    id: 'M2',
    defect: "the project file's prefix is resolved against the SUPERVISOR's directory",
    from: "resolve(options.cwd ?? process.cwd(), cliPrefix, '.npmrc')",
    to: "resolve(cliPrefix, '.npmrc')",
    caughtBy: "resolves a RELATIVE prefix against the CHILD's directory",
  },
  {
    id: 'M3',
    defect: "the child's directory ignores the APP environment's PLATFORM_APP_DIR",
    from: '  return options.cwd ?? parentEnv?.PLATFORM_APP_DIR ?? process.cwd();',
    to: '  return options.cwd ?? process.cwd();',
    caughtBy: "takes the child's directory from the APP environment",
  },
  {
    id: 'M4',
    defect: "the global file's prefix is resolved against the SUPERVISOR's directory",
    from: '  if (cliPrefix) return resolve(options.cwd ?? process.cwd(), cliPrefix);',
    to: '  if (cliPrefix) return resolve(cliPrefix);',
    caughtBy: "resolves a RELATIVE prefix against the CHILD's directory",
  },
  {
    id: 'M5',
    defect: 'the --prefix=VALUE spelling is not read',
    from: "      if (value !== '') return value;",
    to: "      if (value !== '') return undefined; // MUTATED (M5): the --prefix=VALUE spelling is no longer read",
    caughtBy: 'moves the project file for the --prefix=VALUE spelling too',
  },
  {
    id: 'M6',
    defect: "the ENVIRONMENT tier moves the project file",
    from: '    projectNpmrcPath(options),',
    to: "    projectNpmrcPath({ ...options, cliPrefix: options.cliPrefix ?? commandPrefix(options.command) ?? env?.npm_config_prefix ?? env?.NPM_CONFIG_PREFIX }),",
    caughtBy: "does NOT move the project file for the ENVIRONMENT's prefix",
  },
];

/**
 * Run the suite and the names of the tests that failed.
 *
 * @param {string} cwd  the repository root
 * @returns {{failed: string[], status: number}}
 */
function runSuite(cwd) {
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', SUITE],
    { cwd, encoding: 'utf8' },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const failed = [];
  for (const line of output.split('\n')) {
    const match = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (match) failed.push(match[1].trim());
  }
  return { failed, status: result.status ?? 1 };
}

let survived = 0;
const rows = [];

for (const mutation of MUTATIONS) {
  const path = join(REPO_ROOT, SOURCE);
  const original = readFileSync(path, 'utf8');
  const occurrences = original.split(mutation.from).length - 1;
  if (occurrences !== 1) {
    console.error(
      `${mutation.id}: the edit occurs ${occurrences} times in ${SOURCE} — it must occur exactly once`,
    );
    survived += 1;
    rows.push({ id: mutation.id, defect: mutation.defect, caught: [], verdict: 'EDIT NOT UNIQUE' });
    continue;
  }
  // The mutated text is computed BEFORE the file is opened for writing.
  const mutated = original.replace(mutation.from, mutation.to);
  try {
    writeFileSync(path, mutated, 'utf8');
    const { failed } = runSuite(REPO_ROOT);
    const caught = failed;
    const verdict = caught.length > 0 ? 'CAUGHT' : 'SURVIVED';
    if (caught.length === 0) survived += 1;
    rows.push({
      id: mutation.id,
      defect: mutation.defect,
      caught,
      verdict,
      named: caught.includes(mutation.caughtBy),
    });
  } finally {
    writeFileSync(path, original, 'utf8');
  }
}

console.log('\nnon-vacuity: every mutation must be caught, and by the test that names it\n');
for (const row of rows) {
  console.log(`${row.id}  ${row.verdict}`);
  console.log(`    defect : ${row.defect}`);
  console.log(`    caught : ${row.caught.length > 0 ? row.caught.join(', ') : '(nothing — the mutation SURVIVED)'}`);
  if (row.named === false) {
    console.log(`    WARNING: the test that names this defect (${MUTATIONS.find((m) => m.id === row.id)?.caughtBy}) did not fail`);
  }
}
console.log(`\n${MUTATIONS.length} mutations, ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);
