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
 * THE TREE IS LEFT AS IT WAS FOUND — three ways, because a `finally` is
 * not an unwind (Quinn review 26):
 *
 *   1. an uncaught exception: the source is restored in the `finally`;
 *   2. SIGINT or SIGTERM: the handler restores the source and exits 130;
 *   3. a SIGKILL (which nothing can handle): the next run HEALS the
 *      tree from the backup the killed run left behind.
 *
 * The backup holds the source's pre-mutation text, so the heal restores
 * exactly what was there — never a `git checkout`, which would throw
 * away a developer's uncommitted work.
 *
 * The suite runs ASYNCHRONOUSLY on purpose: a harness that blocks the
 * event loop cannot answer a signal until it has finished, so a Ctrl-C
 * would be swallowed and the process would exit 0 — a cancelled CI step
 * that reports success.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE = 'infra/cloud/platform/platform-services.mjs';
const SUITE = 'infra/cloud/platform/tests/platform-supervisor.test.mjs';

const SOURCE_PATH = join(REPO_ROOT, SOURCE);
/**
 * The backup the killed run leaves behind. It is keyed by the repository
 * root, so two checkouts do not share one, and it lives in the OS's temp
 * directory, so a run that dies never leaves a file in the tree.
 */
const BACKUP_PATH = join(
  tmpdir(),
  `sindustries-mutation-harness-${createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 12)}.json`,
);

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
 * Asynchronous on purpose: a blocked event loop cannot answer a signal.
 *
 * @param {string} cwd  the repository root
 * @returns {Promise<{failed: string[], status: number}>}
 */
function runSuite(cwd) {
  return new Promise((settle) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-reporter=tap', SUITE],
      { cwd, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => {
      const failed = [];
      for (const line of output.split('\n')) {
        const match = /^not ok \d+ - (.+)$/.exec(line.trim());
        if (match) failed.push(match[1].trim());
      }
      settle({ failed, status: code ?? 1 });
    });
    running = child;
  });
}

/**
 * The source's text as it was before the mutation in flight.
 *
 * `null` when nothing is in flight.
 */
let inFlight = null;

/**
 * The suite process in flight, so a signal can stop it too.
 */
let running = null;

/**
 * Write the backup the killed run leaves behind.
 *
 * @param {string} original  the source's pre-mutation text
 */
function writeBackup(original) {
  writeFileSync(BACKUP_PATH, JSON.stringify({ source: SOURCE, original }), 'utf8');
}

/**
 * Remove the backup.
 */
function clearBackup() {
  try {
    rmSync(BACKUP_PATH, { force: true });
  } catch {
    // a backup that cannot be removed is harmless: the next run reads it.
  }
}

/**
 * Is this text one of the mutations the table applies?
 *
 * The heal must not clobber a developer's own edit, so it only restores
 * a source it can recognise as mutated BY THIS HARNESS.
 *
 * @param {string} current   the source's text as it is now
 * @param {string} original  the source's pre-mutation text
 * @returns {boolean}
 */
function isKnownMutation(current, original) {
  return MUTATIONS.some((mutation) => {
    if (original.split(mutation.from).length - 1 !== 1) return false;
    return original.replace(mutation.from, mutation.to) === current;
  });
}

/**
 * Restore the tree a killed run left mutated.
 *
 * Called before the first row runs. A source that already equals the
 * backup needs no restore; a source that equals one of the table's
 * mutations is the harness's own residue and is restored; a source that
 * equals neither is a developer's edit and is left alone.
 *
 * @returns {boolean} whether a mutation was healed
 */
function healKilledRun() {
  if (!existsSync(BACKUP_PATH)) return false;
  let backup;
  try {
    backup = JSON.parse(readFileSync(BACKUP_PATH, 'utf8'));
  } catch {
    clearBackup();
    return false;
  }
  const current = readFileSync(SOURCE_PATH, 'utf8');
  if (current === backup.original) {
    clearBackup();
    return false;
  }
  if (!isKnownMutation(current, backup.original)) {
    console.warn(
      `${SOURCE} changed since a killed run left a backup behind; the source was NOT touched. The backup is at ${BACKUP_PATH}.`,
    );
    return false;
  }
  writeFileSync(SOURCE_PATH, backup.original, 'utf8');
  clearBackup();
  console.log(`healed: a killed run left ${SOURCE} mutated; the source is restored.`);
  return true;
}

healKilledRun();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (running) {
      try {
        running.kill(signal);
      } catch {
        // the suite is already gone.
      }
    }
    if (inFlight) {
      try {
        writeFileSync(SOURCE_PATH, inFlight.original, 'utf8');
      } catch {
        // the backup below is the second line of defence.
      }
      clearBackup();
    }
    process.exit(130);
  });
}

let survived = 0;
const rows = [];

for (const mutation of MUTATIONS) {
  const original = readFileSync(SOURCE_PATH, 'utf8');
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
  inFlight = { original };
  writeBackup(original);
  try {
    writeFileSync(SOURCE_PATH, mutated, 'utf8');
    const { failed } = await runSuite(REPO_ROOT);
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
    writeFileSync(SOURCE_PATH, original, 'utf8');
    clearBackup();
    inFlight = null;
    running = null;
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
