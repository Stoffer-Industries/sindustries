/**
 * mutation-harness.mjs — the non-vacuity harness for the npmrc-chain
 * slices of PR #1241.
 *
 * A suite that passes proves nothing about WHICH rule it pins. A mutation
 * that SURVIVES is evidence about the PINS, not about the mutation, so
 * the harness reports, for every mutation, the test that caught it — and
 * fails when a mutation survives, when a row could not be applied, or
 * when a catch cannot be ATTRIBUTED to the test that names the defect.
 *
 * A PIN THAT WAS NOT EXERCISED IS NOT A MEASUREMENT. The table's claim
 * about a row is that ONE test catches that defect. A mutation caught by
 * a test that does not name it leaves that claim unproven: the mutation
 * was caught, but the pin the table names was not exercised — and a green
 * run over that row is a gate that cannot say WHICH pin it held.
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
 * A TREE THAT CANNOT BE HEALED IS NOT MEASURED (Quinn review 27). If a
 * killed run left the source mutated and it has been edited since, the
 * heal declines — it will not throw the edit away — and the run then
 * STOPS before the first row: it reports no verdict, because a verdict
 * about a tree this run knows is not the head is worth nothing, and it
 * leaves the backup alone, because that file is the only copy of the
 * pristine source the operator has.
 *
 * A RUN THAT COULD NOT RUN ITS SUITE MEASURED NOTHING (Quinn review 29).
 * A mutation whose replacement does not parse leaves the suite unable to
 * load the module under mutation: node then reports ONE file-level
 * failure whose "name" is the suite's PATH, not a test title. That entry
 * is not a catch, and a summary that says "0 survived" over it is a
 * verdict about a mutation that no test caught and no test could catch.
 * Such a row is reported as SUITE DID NOT RUN, counted on its own, and it
 * is not green.
 *
 * A FAILURE THAT WAS ALREADY FAILING IS NOT A CATCH (Quinn review 29).
 * The suite is run ONCE, unmutated, as a CONTROL: a test that was already
 * failing before the mutation cannot be evidence that the mutation was
 * caught, so it is excluded from every row's catch list.
 *
 * A SUITE THAT FAILED ON ITS OWN MEASURED NOTHING (Quinn review 30).
 * node reports a container's failure at the SUITE level, so it appears in
 * no test's result and in no test's name: a `describe()` block that
 * throws is a failure that NO test accounts for. "A suite is a container"
 * is true of the EVIDENCE and false of the VERDICT — so the container's
 * failure is kept, and the process's own exit status is read, so a run
 * that failed where no test failed cannot reach a green gate.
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
/**
 * The suite's file name. It is what tells node's FILE-level failure (the
 * suite could not be loaded, so no test ran) apart from a test title.
 */
const SUITE_FILE = SUITE.slice(SUITE.lastIndexOf('/') + 1);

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
 * Is the result on this line a TEST or a SUITE?
 *
 * node's TAP report prints a YAML block after every result, and that block
 * says which it is. A SUITE is a container, not a test that caught
 * anything, so it is not part of the evidence a row reports: a suite's
 * name in a catch list reads like a test title and is not one.
 *
 * `null` when the report does not say — the entry is then KEPT, because a
 * node version that omits the field must not silently empty the evidence.
 *
 * @param {string[]} lines  the report's lines
 * @param {number} index  the line the result is on
 * @returns {'test'|'suite'|null}
 */
function resultType(lines, index) {
  for (let i = index + 1; i < lines.length && i < index + 12; i += 1) {
    const line = lines[i].trim();
    if (/^(ok|not ok) \d+ - /.test(line)) return null;
    const type = /^type: '(test|suite)'$/.exec(line);
    if (type) return type[1];
  }
  return null;
}

/**
 * WHY did the result on this line fail?
 *
 * node's TAP report puts the reason in the same YAML block as `type:`. A
 * container that failed because one of its CHILDREN failed says
 * `failureType: 'subtestsFailed'`; a container that failed ON ITS OWN says
 * something else (`testCodeFailure` for a `describe()` that threw).
 *
 * `null` when the report does not say — the failure is then UNEXPLAINED,
 * because a container whose failure cannot be attributed is a failure no
 * test accounts for.
 *
 * @param {string[]} lines  the report's lines
 * @param {number} index  the line the result is on
 * @returns {string|null}
 */
function resultFailureType(lines, index) {
  for (let i = index + 1; i < lines.length && i < index + 12; i += 1) {
    const line = lines[i].trim();
    if (/^(ok|not ok) \d+ - /.test(line)) return null;
    const type = /^failureType: '(.*)'$/.exec(line);
    if (type) return type[1];
  }
  return null;
}

/**
 * Run the suite and the names of the tests that failed.
 *
 * Asynchronous on purpose: a blocked event loop cannot answer a signal.
 *
 * The TAP report says more than which tests failed: it says whether the
 * suite FILE could be loaded at all. When the module under mutation does
 * not parse, node reports ONE file-level failure whose "name" is the
 * suite's PATH rather than a test title, and no test ran. That entry is
 * not a catch, so it is separated out here instead of being pushed into
 * the failed list (Quinn review 29).
 *
 * @param {string} cwd  the repository root
 * @returns {Promise<{failed: string[], okCount: number, fileFailure: string|null,
 *   status: number, exitSignal: string|null,
 *   suiteFailures: {name: string, explained: boolean}[]}>}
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
    child.on('close', (code, signal) => {
      const failed = [];
      const suiteFailures = [];
      let fileFailure = null;
      let okCount = 0;
      const lines = output.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const trimmed = lines[index].trim();
        const notOk = /^not ok \d+ - (.+)$/.exec(trimmed);
        const ok = /^ok \d+ - (.+)$/.exec(trimmed);
        if (!notOk && !ok) continue;
        const name = (notOk ?? ok)[1].trim();
        if (notOk && name.endsWith(SUITE_FILE)) {
          // node's file-level failure: the "name" is the suite's PATH.
          fileFailure = name;
          continue;
        }
        // A SUITE is a container: its name in a catch list reads like a
        // test title and is not one, so it is not EVIDENCE. Its FAILURE is
        // another matter: node reports a container as failed when one of
        // its children failed, and it reports a container that failed ON
        // ITS OWN the same way. The report tells the two apart — a
        // container whose child failed says so — and a failure that no
        // child accounts for is a failure the run must not swallow.
        if (resultType(lines, index) === 'suite') {
          if (notOk) {
            suiteFailures.push({
              name,
              explained: resultFailureType(lines, index) === 'subtestsFailed',
            });
          }
          continue;
        }
        if (ok) {
          okCount += 1;
          continue;
        }
        failed.push(name);
      }
      // The SIGNAL is carried next to the status: a process killed by a
      // signal has no exit code, and `code ?? 1` would report an exit
      // code the run never had (Quinn review 32).
      settle({ failed, okCount, fileFailure, status: code ?? 1, exitSignal: signal ?? null, suiteFailures });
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
 * equals neither is a developer's own edit on top of that residue and
 * CANNOT be healed.
 *
 * @returns {'none'|'healed'|'blocked'} `blocked` means the tree is not
 *   known to be the head: the caller must stop before it measures
 *   anything.
 */
function healKilledRun() {
  if (!existsSync(BACKUP_PATH)) return 'none';
  let backup;
  try {
    backup = JSON.parse(readFileSync(BACKUP_PATH, 'utf8'));
  } catch {
    // A killed run may have died while writing the backup, so the tree
    // may or may not be mutated and this run cannot prove it is not.
    // Fail closed, and keep the file for inspection.
    console.error(
      `${SOURCE} may have been left mutated by a killed run, and the backup that run left behind at ${BACKUP_PATH} cannot be read. THIS RUN STOPPED BEFORE THE FIRST MUTATION: no verdict is reported, because the tree is not known to be the head. The source was NOT touched. Inspect that file, then delete it to continue.`,
    );
    return 'blocked';
  }
  const current = readFileSync(SOURCE_PATH, 'utf8');
  if (current === backup.original) {
    clearBackup();
    return 'none';
  }
  if (!isKnownMutation(current, backup.original)) {
    // The developer's own edit sits on top of the residue, so the heal
    // will not restore — that would throw the edit away. It does not
    // measure the tree either, and it does not overwrite the backup:
    // that file is the only copy of the pristine source left.
    console.error(
      `${SOURCE} was left mutated by a killed run and has been edited since, so this run can neither heal it nor measure it. THIS RUN STOPPED BEFORE THE FIRST MUTATION: no verdict is reported, because the tree is not the head. The source was NOT touched. The pre-mutation copy of the source is at ${BACKUP_PATH} — diff it against the current file to recover your edit, then delete that file.`,
    );
    return 'blocked';
  }
  writeFileSync(SOURCE_PATH, backup.original, 'utf8');
  clearBackup();
  console.log(`healed: a killed run left ${SOURCE} mutated; the source is restored.`);
  return 'healed';
}

if (healKilledRun() === 'blocked') {
  // A run that knows its tree is not the head must not report a verdict
  // about the head, and must not destroy its own recovery artefact: the
  // first row's writeBackup() would overwrite the backup and the row's
  // finally would delete it.
  process.exit(1);
}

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

// The CONTROL RUN: the suite, unmutated, once. A test that was already
// failing before any mutation cannot be evidence that the mutation was
// caught, so it is excluded from every row's catch list. Without this
// control, every `not ok` line in a mutated run is attributed to the
// mutation, including one that was there before it (Quinn review 29).
const control = await runSuite(REPO_ROOT);
if (control.fileFailure !== null || control.okCount + control.failed.length === 0) {
  // The suite does not run on this tree at all, so no mutation can be
  // measured. Fail closed before the first row, and leave the tree alone.
  console.error(
    `the suite ${SUITE} does not run on this tree (${control.fileFailure ?? 'no test reported a result'}), so no mutation can be measured. THIS RUN STOPPED BEFORE THE FIRST MUTATION: no verdict is reported. The source was NOT touched.`,
  );
  process.exit(1);
}
// A container that failed ON ITS OWN is a failure that NO test accounts
// for: the run says nothing about the tree, so nothing can be measured
// against it. A container that failed because one of its CHILDREN failed
// IS accounted for, and that child's failure is the control's evidence.
const controlUnexplained = control.suiteFailures.filter((failure) => !failure.explained);
if (controlUnexplained.length > 0 || (control.status !== 0 && control.failed.length === 0)) {
  console.error(
    `the suite ${SUITE} failed on this tree before any mutation (node reported: ${controlUnexplained.map((failure) => failure.name).join(', ') || 'a failure no test reported'}), and no test accounts for it, so this run cannot tell a mutation's failure from the tree's own. THIS RUN STOPPED BEFORE THE FIRST MUTATION: no verdict is reported. The source was NOT touched.`,
  );
  process.exit(1);
}
const alreadyFailing = new Set(control.failed);
if (alreadyFailing.size > 0) {
  console.log(
    `control: ${alreadyFailing.size} test(s) were already failing before any mutation, so a failure in this set is not a catch: ${[...alreadyFailing].join(', ')}`,
  );
}

let survived = 0;
let notAttributed = 0;
let notApplied = 0;
let notMeasured = 0;
const rows = [];

for (const mutation of MUTATIONS) {
  const original = readFileSync(SOURCE_PATH, 'utf8');
  const occurrences = original.split(mutation.from).length - 1;
  if (occurrences !== 1) {
    console.error(
      `${mutation.id}: the edit occurs ${occurrences} times in ${SOURCE} — it must occur exactly once; this row was NOT APPLIED, so nothing was measured for it`,
    );
    // A row that could not be applied is NOT a surviving mutation: the
    // mutation was never in the tree, so no test was measured against
    // it. It is not a measurement either, so the harness is not green.
    notApplied += 1;
    rows.push({
      id: mutation.id,
      defect: mutation.defect,
      caught: [],
      verdict: 'NOT APPLIED',
      measured: false,
      applied: false,
    });
    continue;
  }
  // The mutated text is computed BEFORE the file is opened for writing.
  const mutated = original.replace(mutation.from, mutation.to);
  inFlight = { original };
  writeBackup(original);
  try {
    writeFileSync(SOURCE_PATH, mutated, 'utf8');
    const { failed, okCount, fileFailure, status, exitSignal, suiteFailures } = await runSuite(REPO_ROOT);
    if (fileFailure !== null || okCount + failed.length === 0) {
      // NO TEST RAN. The suite could not load the module under mutation,
      // so this run measured nothing about the pin: it is not a catch, not
      // a survival, and not a measurement. The row is not green.
      notMeasured += 1;
      rows.push({
        id: mutation.id,
        defect: mutation.defect,
        caught: [],
        verdict: 'SUITE DID NOT RUN',
        measured: false,
        applied: true,
        fileFailure,
      });
      continue;
    }
    // The suite RAN and it FAILED, and no test accounts for the failure:
    // a container threw, so the failure is in no test's result and in no
    // test's name. That is not a catch (no test caught it) and not a
    // survival (nothing was measured against it): the row is not green,
    // exactly like a suite that could not run.
    const unexplained = suiteFailures.filter((failure) => !failure.explained);
    if (unexplained.length > 0 || (status !== 0 && failed.length === 0)) {
      notMeasured += 1;
      // The failures this mutation ADDED are evidence, and the parser
      // holds their names: a test ran and failed. The row's catch list
      // stays EMPTY — a suite that failed at the suite level is not a
      // clean measurement, so no catch is attributed — but the evidence
      // is carried onto the row instead of being dropped on the floor
      // (Quinn review 31).
      const newFailures = failed.filter((name) => !alreadyFailing.has(name));
      rows.push({
        id: mutation.id,
        defect: mutation.defect,
        caught: [],
        verdict: 'SUITE FAILED',
        measured: false,
        applied: true,
        suiteFailures: unexplained.map((failure) => failure.name),
        failedTests: newFailures,
        exitStatus: status,
        exitSignal,
      });
      continue;
    }
    // A failure that was ALREADY failing before the mutation is not a
    // catch: the mutation did not cause it, so it cannot be evidence
    // that this defect was caught.
    const caught = failed.filter((name) => !alreadyFailing.has(name));
    const named = caught.includes(mutation.caughtBy);
    // A catch by a test that does not NAME this defect proves nothing
    // about the pin the table names: the table's claim is that THIS test
    // catches this defect. The mutation was caught, but the pin was NOT
    // exercised, so the row is not green.
    if (caught.length === 0) survived += 1;
    else if (!named) notAttributed += 1;
    rows.push({
      id: mutation.id,
      defect: mutation.defect,
      caught,
      verdict: caught.length === 0 ? 'SURVIVED' : named ? 'CAUGHT' : 'CAUGHT BY ANOTHER TEST',
      measured: true,
      applied: true,
      named,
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
  // A suite-level failure the harness OBSERVED and a suite that merely
  // exited non-zero are two different mechanisms, and the line says which
  // one this row is (Quinn review 32).
  const suiteFailedPhrase =
    row.verdict === 'SUITE FAILED' && row.suiteFailures.length === 0
      ? '(nothing — no catch is attributed: the suite exited non-zero and no test reported a failure)'
      : '(nothing — no catch is attributed: the suite failed at the suite level)';
  console.log(
    `    caught : ${
      row.caught.length > 0
        ? row.caught.join(', ')
        : row.verdict === 'SUITE DID NOT RUN'
          ? '(nothing — the suite could not run, so no test was measured)'
          : row.verdict === 'SUITE FAILED'
            ? suiteFailedPhrase
            : row.measured
              ? '(nothing — the mutation SURVIVED)'
              : '(nothing — the row was NOT APPLIED, so no test was measured)'
    }`,
  );
  if (row.verdict === 'SUITE DID NOT RUN') {
    // No test ran, so there is nothing to catch and nothing to survive:
    // the row is not green, and the summary counts it on its own.
    console.log(
      `    the suite could not run under this mutation (node reported: ${row.fileFailure}) — no test was measured, so this pin was NOT exercised`,
    );
  }
  if (row.verdict === 'SUITE FAILED') {
    // The suite ran and it failed where no test accounts for the failure:
    // the failure is in no test's result, so it caught nothing. The row is
    // not green, and the summary counts it on its own.
    //
    // The tests that DID fail are evidence, and the row says so: a row
    // that claims "no test was measured" while the parser holds the
    // pin's own failing test contradicts itself (Quinn review 31). The
    // catch list stays empty — the run is not a clean measurement — and
    // the report says what the run DID measure.
    const failedTests = row.failedTests ?? [];
    if (row.suiteFailures.length === 0) {
      // The suite exited non-zero, NO test reported a failure, and the
      // harness observed NO suite-level failure: the failure is outside
      // the report, so the row must not name a suite-level failure it
      // never saw (Quinn review 32). The row is still not green — the
      // suite did not pass — and the exit code is still 1.
      const how = row.exitSignal
        ? `the suite process was KILLED by ${row.exitSignal}`
        : `the suite exited with code ${row.exitStatus}`;
      console.log(
        `    ${how} under this mutation — no test reported a failure and NO suite-level failure was observed, so the failure is in no test's result and no catch is attributed`,
      );
    } else if (failedTests.length === 0) {
      console.log(
        `    the suite failed under this mutation at the suite level (node reported: ${row.suiteFailures.join(', ') || 'a failure no test reported'}) — no test was measured, so this pin was NOT exercised`,
      );
    } else {
      const pin = MUTATIONS.find((m) => m.id === row.id)?.caughtBy;
      const pinFailed = pin !== undefined && failedTests.includes(pin);
      console.log(`    failed : ${failedTests.join(', ')}`);
      console.log(
        `    the suite also failed at the suite level (node reported: ${row.suiteFailures.join(', ') || 'a failure no test reported'}); ${failedTests.length} test(s) failed under this mutation${
          pinFailed ? `, including "${pin}"` : `, but the test that names this defect (${pin}) did not fail`
        } — this row's catch list is empty, so no catch is attributed`,
      );
    }
  }
  if (row.named === false) {
    // Not a warning any more: this row is not green, and the exit code
    // says so. The sentence names the pin that was NOT exercised.
    console.log(
      `    the test that names this defect (${MUTATIONS.find((m) => m.id === row.id)?.caughtBy}) did not fail — this pin was NOT exercised`,
    );
  }
}
const applied = rows.filter((row) => row.applied).length;
const measured = rows.filter((row) => row.measured).length;
const unattributed = rows.filter((row) => row.measured && row.named === false).map((row) => row.id);
const unmeasured = rows.filter((row) => row.verdict === 'SUITE DID NOT RUN').map((row) => row.id);
// The two SUITE FAILED mechanisms are counted on their own: a suite-level
// failure the harness OBSERVED, and a suite that exited non-zero with no
// failing test and no suite-level failure observed (Quinn review 32).
const suiteFailed = rows
  .filter((row) => row.verdict === 'SUITE FAILED' && row.suiteFailures.length > 0)
  .map((row) => row.id);
const suiteExited = rows
  .filter((row) => row.verdict === 'SUITE FAILED' && row.suiteFailures.length === 0)
  .map((row) => row.id);
console.log(
  `\n${applied} of ${MUTATIONS.length} mutations applied${
    measured === applied ? '' : `, ${measured} measured`
  }, ${survived} survived${
    unattributed.length > 0
      ? `, ${unattributed.length} not attributed (${unattributed.join(', ')}: the test that names the defect did not fail)`
      : ''
  }${
    unmeasured.length > 0
      ? `, ${unmeasured.length} not measured (${unmeasured.join(', ')}: the suite could not run, so no test was measured)`
      : ''
  }${
    suiteFailed.length > 0
      ? `, ${suiteFailed.length} not measured (${suiteFailed.join(', ')}: the suite failed at the suite level, so no catch is attributed)`
      : ''
  }${
    suiteExited.length > 0
      ? `, ${suiteExited.length} not measured (${suiteExited.join(', ')}: the suite exited non-zero with no failing test and no suite-level failure, so no catch is attributed)`
      : ''
  }${
    notApplied > 0 ? `, ${notApplied} not applied (nothing was measured for those rows)` : ''
  }`,
);
// Five ways this harness is not green, and the summary says which one
// happened: a mutation SURVIVED, a row was NOT APPLIED (the pin was
// never exercised), a catch could not be ATTRIBUTED to the test that
// names the defect (the pin was not exercised either — some OTHER test
// caught the mutation), the suite could not RUN under a mutation (so
// no test was measured at all), or the suite FAILED at the suite level
// (the failure is in no test's result, so no catch is attributed). An
// unmeasured or unattributed pin is not a green harness.
process.exit(
  survived === 0 && notAttributed === 0 && notApplied === 0 && notMeasured === 0 ? 0 : 1,
);
