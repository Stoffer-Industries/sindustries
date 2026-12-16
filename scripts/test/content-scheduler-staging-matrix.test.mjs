// scripts/test/content-scheduler-staging-matrix.test.mjs
//
// Unit tests for scripts/ops/content-scheduler-staging-matrix.mjs.
//
// The runner is the AC4 evidence tool for the deployed staging cross-origin
// matrix, so the tests pin both directions: a conformant API makes every row
// pass, and each way the API can be wrong makes exactly the relevant row
// fail. A detector that cannot fail is not a detector.
//
// Run with:
//   node --test scripts/test/content-scheduler-staging-matrix.test.mjs
//
// The tests run against a local HTTP server that emulates the scheduler's
// auth contract. They never touch the network.

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRows,
  buildEvidence,
  runMatrix,
  runWakeOnly,
  parseArgs,
  validateOptions,
  probePlatform,
  probePlatformOnce,
  jwtExpiryMs,
  exitCodeFor,
  MANUAL_BROWSER_ROWS,
  MIN_PLATFORM_POLL_INTERVAL_MS,
  DEFAULT_PLATFORM_MAX_ATTEMPTS,
  DEFAULT_PLATFORM_WAIT_MS,
  DEFAULT_PLATFORM_POLL_INTERVAL_MS,
  usage,
} from '../ops/content-scheduler-staging-matrix.mjs';

const SHELL_ORIGIN = 'https://mission-control.staging.example';
const FOREIGN_ORIGIN = 'https://not-the-sindustries-shell.invalid';
// The scheduler API's liveness surface. The probe answers it WITHOUT a
// credential, exactly as the deployed API does.
const HEALTH_PATH = '/api/v1/content-scheduler/auto-post/health';

// The runner's own CLI, for the pins that are about what the operator SEES
// on the command line (and about what it does NOT write).
const RUNNER_PATH = fileURLToPath(
  new URL('../ops/content-scheduler-staging-matrix.mjs', import.meta.url),
);

function runCli(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [RUNNER_PATH, ...args],
      { timeout: 30000 },
      (err, stdout, stderr) => {
        resolve({
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

/**
 * Build an unsigned JWT with the given payload.
 *
 * The runner only reads the `exp` claim and never verifies the signature --
 * the API does that -- so an unsigned token is enough to exercise the
 * expiry handling.
 */
function makeJwt(payload) {
  const encode = (value) =>
    Buffer.from(JSON.stringify(value))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${encode({ alg: 'none' })}.${encode(payload)}.signature`;
}

/**
 * Build a local server that emulates the scheduler API contract.
 *
 * `overrides` lets a test break exactly one behaviour: the server still
 * answers everything else conformantly, so a failing row points at the
 * behaviour under test and not at noise.
 */
function startServer(overrides = {}) {
  const state = {
    requests: [],
    allowOrigin: overrides.allowOrigin ?? ((origin) => origin === SHELL_ORIGIN),
    signedOutStatus: overrides.signedOutStatus ?? 401,
    signedOutBody: overrides.signedOutBody ?? { error: { code: 'AUTH_REQUIRED', message: 'nope' } },
    forbiddenBody: overrides.forbiddenBody ?? {
      error: { code: 'AUTH_FORBIDDEN', message: 'not authorized' },
    },
    delayMs: overrides.delayMs ?? 0,
    delayForAuthorization: overrides.delayForAuthorization ?? null,
    // The API rows are slow but the liveness probe answers at once --
    // the shape of a warm platform whose rows take time. `apiDelayMs`
    // delays the API rows only; `delayMs` delays everything, the probe
    // included.
    apiDelayMs: overrides.apiDelayMs ?? 0,
    acceptBearer: overrides.acceptBearer ?? null,
    platformUp: overrides.platformUp ?? true,
    // The platform is WAKING UP: it answers 502 for the first N liveness
    // probes (the machine is booting) and 200 after that. This is what the
    // idle-stop Fly config produces -- the first request is the wake-up
    // request.
    platformUpAfter: overrides.platformUpAfter ?? null,
    healthProbes: 0,
    // The platform answers the liveness probe and then goes away: every
    // later request has its socket destroyed, so it never reaches the API.
    dieAfterProbe: overrides.dieAfterProbe ?? false,
    probeAnswered: false,
    // One credential's requests die of a transport error while the rest of
    // the run answers normally.
    destroyAuth: overrides.destroyAuth ?? null,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      // The platform answered the liveness probe and then went away, so
      // every later request has its socket destroyed before it reaches the
      // API. This is the state the deploy's cleanup leaves behind, and it
      // can happen MID-RUN (PR #1241 slice 13, Quinn review 9).
      if (state.dieAfterProbe && state.probeAnswered) {
        req.socket.destroy();
        return;
      }
      const auth = req.headers.authorization;
      // One row's request dies of a transport error while the rest of the
      // run answers normally.
      if (state.destroyAuth && auth === state.destroyAuth) {
        req.socket.destroy();
        return;
      }
      state.requests.push({ method: req.method, url: req.url, headers: req.headers });

      const origin = req.headers.origin;
      if (origin && state.allowOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-actor');
      }
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const send = (status, body) => {
        const finish = () => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };
        const delayed =
          (req.url === HEALTH_PATH ? state.delayMs : state.apiDelayMs || state.delayMs) &&
          (!state.delayForAuthorization || state.delayForAuthorization === auth);
        if (delayed) {
          setTimeout(
            finish,
            req.url === HEALTH_PATH ? state.delayMs : state.apiDelayMs || state.delayMs,
          );
          return;
        }
        finish();
      };

      // The liveness surface answers WITHOUT a credential, exactly as the
      // deployed API does. `platformUp: false` emulates the platform being
      // stopped -- which is what the deploy's cleanup leaves behind.
      if (req.url === HEALTH_PATH) {
        if (state.dieAfterProbe) state.probeAnswered = true;
        state.healthProbes += 1;
        if (!state.platformUp) {
          send(502, { error: { code: 'BAD_GATEWAY', message: 'platform stopped' } });
          return;
        }
        if (state.platformUpAfter !== null && state.healthProbes <= state.platformUpAfter) {
          send(502, { error: { code: 'BAD_GATEWAY', message: 'platform is booting' } });
          return;
        }
        send(200, {
          data: {
            status: 'ok',
            adapter: 'bullmq',
            scope: 'liveness',
            now: new Date().toISOString(),
          },
        });
        return;
      }

      if (!auth) {
        send(state.signedOutStatus, state.signedOutBody);
        return;
      }
      if (
        auth === 'Bearer good-jwt' ||
        auth === 'Bearer service-jwt' ||
        (state.acceptBearer && auth === state.acceptBearer)
      ) {
        send(200, { ok: true, items: [] });
        return;
      }
      if (auth === 'Bearer forbidden-jwt') {
        send(403, state.forbiddenBody);
        return;
      }
      send(401, { error: { code: 'AUTH_REQUIRED', message: 'nope' } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        state,
        apiBase: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function withServer(overrides, fn) {
  const server = await startServer(overrides);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

function matrixOptions(apiBase, extra = {}) {
  return {
    apiBase,
    shellOrigin: SHELL_ORIGIN,
    foreignOrigin: FOREIGN_ORIGIN,
    timeoutMs: 5000,
    // The probe's readiness wait is opt-in per test: a test that wants the
    // platform to be found DOWN must not spend the production wait window
    // discovering it.
    platformWaitMs: 0,
    platformPollIntervalMs: 1,
    bearer: 'good-jwt',
    forbiddenBearer: 'forbidden-jwt',
    serviceBearer: 'service-jwt',
    ...extra,
  };
}

function rowResult(results, id) {
  const row = results.find((r) => r.id === id);
  assert.ok(row, `expected a row named ${id}`);
  return row;
}

test('a conformant API passes every executed row', async () => {
  await withServer({}, async (server) => {
    const { results, summary } = await runMatrix(matrixOptions(server.apiBase));
    assert.equal(summary.fail, 0, JSON.stringify(results, null, 2));
    assert.equal(summary.pass, summary.total);
    assert.equal(summary.skipped, 0);
  });
});

test('a signed-out read that returns data fails the signed-out row', async () => {
  await withServer(
    { signedOutStatus: 200, signedOutBody: { items: [{ id: 'leaked' }] } },
    async (server) => {
      const { results } = await runMatrix(matrixOptions(server.apiBase));
      const row = rowResult(results, 'signed_out_read_is_401_json');
      assert.equal(row.status, 'fail');
      assert.match(row.detail, /expected 401/);
    },
  );
});

test('a signed-out read that answers HTML instead of JSON fails the signed-out row', async () => {
  const server = await startServer({});
  // Emulate an HTML redirect: a browser-facing unauthenticated request must
  // not be answered with a login page from the API.
  server.state.signedOutStatus = 302;
  try {
    const { results } = await runMatrix(matrixOptions(server.apiBase));
    const row = rowResult(results, 'signed_out_read_is_401_json');
    assert.equal(row.status, 'fail');
    assert.match(row.detail, /expected 401/);
  } finally {
    await server.close();
  }
});

test('a forbidden subject that still receives item data fails the forbidden row', async () => {
  await withServer(
    { forbiddenBody: { error: { code: 'AUTH_FORBIDDEN' }, items: [{ id: 'leaked' }] } },
    async (server) => {
      const { results } = await runMatrix(matrixOptions(server.apiBase));
      const row = rowResult(results, 'forbidden_subject_is_403');
      assert.equal(row.status, 'fail');
      assert.match(row.detail, /items payload/);
    },
  );
});

test('an API that echoes every origin fails both foreign-origin rows', async () => {
  await withServer({ allowOrigin: () => true }, async (server) => {
    const { results } = await runMatrix(matrixOptions(server.apiBase));
    assert.equal(rowResult(results, 'cors_preflight_refuses_foreign_origin').status, 'fail');
    assert.equal(
      rowResult(results, 'cors_get_from_foreign_origin_has_no_allow_origin').status,
      'fail',
    );
    // The allowed-origin row must still pass: the failure is scoped to the
    // foreign origin, not to CORS as a whole.
    assert.equal(rowResult(results, 'cors_preflight_allows_shell_origin').status, 'pass');
  });
});

test('an API that refuses the shell origin fails the allowed preflight row', async () => {
  await withServer({ allowOrigin: () => false }, async (server) => {
    const { results } = await runMatrix(matrixOptions(server.apiBase));
    const row = rowResult(results, 'cors_preflight_allows_shell_origin');
    assert.equal(row.status, 'fail');
    assert.match(row.detail, /access-control-allow-origin/);
  });
});

test('a row whose credential was not supplied is skipped, never passed', async () => {
  await withServer({}, async (server) => {
    const options = matrixOptions(server.apiBase, {
      bearer: undefined,
      forbiddenBearer: undefined,
      serviceBearer: undefined,
    });
    const { results, summary } = await runMatrix(options);
    assert.equal(summary.fail, 0);
    assert.equal(summary.pass, summary.total - 3);
    assert.equal(summary.skipped, 3);
    assert.equal(rowResult(results, 'authorized_read_is_200').status, 'skipped');
    assert.equal(rowResult(results, 'forbidden_subject_is_403').status, 'skipped');
    assert.equal(rowResult(results, 'service_bearer_still_authorized').status, 'skipped');
  });
});

test('the legacy cookie is not treated as a credential by the runner', async () => {
  await withServer({}, async (server) => {
    const { results } = await runMatrix(matrixOptions(server.apiBase));
    const row = rowResult(results, 'legacy_cookie_is_not_a_credential');
    assert.equal(row.status, 'pass');
    const cookieRequest = server.state.requests.find((r) => r.headers.cookie);
    assert.ok(cookieRequest, 'the runner must actually send the legacy cookie');
    assert.match(cookieRequest.headers.cookie, /tasks_api_session=/);
  });
});

test('the matrix covers every AC4 API-observable row and the manual browser rows', () => {
  const rows = buildRows({
    shellOrigin: SHELL_ORIGIN,
    foreignOrigin: FOREIGN_ORIGIN,
    bearer: 'good-jwt',
    forbiddenBearer: 'forbidden-jwt',
    serviceBearer: 'service-jwt',
  });
  const ids = rows.map((r) => r.id);
  for (const expected of [
    'signed_out_read_is_401_json',
    'legacy_cookie_is_not_a_credential',
    'malformed_bearer_is_401',
    'forbidden_subject_is_403',
    'authorized_read_is_200',
    'cors_preflight_allows_shell_origin',
    'cors_preflight_refuses_foreign_origin',
    'cors_get_from_foreign_origin_has_no_allow_origin',
    'service_bearer_still_authorized',
  ]) {
    assert.ok(ids.includes(expected), `missing matrix row: ${expected}`);
  }
  // The browser half is recorded, not silently dropped.
  assert.ok(MANUAL_BROWSER_ROWS.length >= 4);
  for (const row of MANUAL_BROWSER_ROWS) {
    assert.ok(row.steps.length > 0, `${row.id} needs steps`);
    assert.ok(row.expected.length > 0, `${row.id} needs an expected observation`);
    assert.ok('blocker' in row, `${row.id} needs a blocker field`);
  }
});

test('an expired credential skips its row instead of failing it', async () => {
  const expired = makeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
  await withServer({}, async (server) => {
    const { results, summary } = await runMatrix(
      matrixOptions(server.apiBase, { bearer: expired }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped', JSON.stringify(row, null, 2));
    assert.match(row.detail, /credential expired/);
    assert.equal(summary.fail, 0, 'an expired credential is not a contract failure');
    // The row was never tested, so the request was never sent.
    const sent = server.state.requests.filter((r) => r.headers.authorization === `Bearer ${expired}`);
    assert.equal(sent.length, 0, 'an expired credential must not be sent');
  });
});

test('an already-expired credential is reported as a warning that carries no credential', async () => {
  const expired = makeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
  await withServer({}, async (server) => {
    const { warnings } = await runMatrix(matrixOptions(server.apiBase, { bearer: expired }));
    assert.equal(warnings.length, 1, JSON.stringify(warnings, null, 2));
    assert.equal(warnings[0].credential, 'CONTENT_SCHEDULER_MATRIX_BEARER');
    assert.match(warnings[0].note, /already expired/);
    assert.ok(!JSON.stringify(warnings).includes(expired), 'no credential material in the warnings');
  });
});

test('a credential that expires while the request is in flight keeps the failure and says why', async () => {
  const shortLived = makeJwt({ exp: Math.floor(Date.now() / 1000) + 2 });
  const server = await startServer({
    delayMs: 3000,
    delayForAuthorization: `Bearer ${shortLived}`,
  });
  try {
    const { results } = await runMatrix(matrixOptions(server.apiBase, { bearer: shortLived }));
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'fail', 'an in-flight expiry is still a tested row');
    assert.match(row.detail, /expired during this request/);
  } finally {
    await server.close();
  }
});

test('a credential that is still valid is unaffected by the expiry handling', async () => {
  const valid = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const server = await startServer({ acceptBearer: `Bearer ${valid}` });
  try {
    const { results, summary, warnings } = await runMatrix(
      matrixOptions(server.apiBase, { bearer: valid }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'pass', JSON.stringify(row, null, 2));
    assert.equal(summary.fail, 0);
    assert.equal(warnings.length, 0);
  } finally {
    await server.close();
  }
});

test('jwtExpiryMs reads exp without verifying the signature and tolerates junk', () => {
  const token = makeJwt({ exp: 1893456000 });
  assert.equal(jwtExpiryMs(token), 1893456000000);
  assert.equal(jwtExpiryMs('not-a-jwt'), null);
  assert.equal(jwtExpiryMs(''), null);
  assert.equal(jwtExpiryMs(undefined), null);
  assert.equal(jwtExpiryMs('a.b.c'), null);
});

test('parseArgs rejects an unknown argument and reads the documented flags', () => {
  const options = parseArgs([
    '--api-base',
    'https://api.example',
    '--shell-origin',
    SHELL_ORIGIN,
    '--out',
    'evidence.json',
    '--timeout-ms',
    '2500',
  ]);
  assert.equal(options.apiBase, 'https://api.example');
  assert.equal(options.shellOrigin, SHELL_ORIGIN);
  assert.equal(options.out, 'evidence.json');
  assert.equal(options.timeoutMs, 2500);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

// ---------------------------------------------------------------------------
// The run verdict.
//
// A row that was skipped never tested the API, so a run with skipped rows
// has not demonstrated the contract -- whatever the row counts say. The
// exit code is what a shell and a gate read, so it is where that has to be
// visible: a run that skipped the AC2/AC3 rows must not read as a pass.
// ---------------------------------------------------------------------------

test('a run in which every row ran is complete and exits 0', async () => {
  await withServer({}, async (server) => {
    const { summary } = await runMatrix(matrixOptions(server.apiBase));
    assert.equal(summary.skipped, 0);
    assert.equal(summary.complete, true);
    assert.equal(exitCodeFor(summary), 0);
  });
});

test('a run with a skipped row is incomplete and does not exit 0', async () => {
  const expired = makeJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
  await withServer({}, async (server) => {
    const { summary } = await runMatrix(
      matrixOptions(server.apiBase, { bearer: expired }),
    );
    assert.equal(summary.fail, 0, 'an expired credential is not a failure');
    assert.ok(summary.skipped > 0, 'the expired credential skips its rows');
    assert.equal(summary.complete, false, 'a skipped row was never tested');
    assert.notEqual(exitCodeFor(summary), 0, 'an incomplete run is not a passing run');
    assert.equal(exitCodeFor(summary), 3, 'incomplete has its own exit code');
  });
});

test('a run with no credential supplied at all is incomplete and does not exit 0', async () => {
  await withServer({}, async (server) => {
    const { summary } = await runMatrix(
      matrixOptions(server.apiBase, { bearer: undefined, forbiddenBearer: undefined }),
    );
    assert.equal(summary.fail, 0);
    assert.ok(summary.skipped > 0);
    assert.equal(summary.complete, false);
    assert.equal(exitCodeFor(summary), 3);
  });
});

test('a failed row outranks an incomplete run', async () => {
  await withServer({ signedOutStatus: 200 }, async (server) => {
    const { summary } = await runMatrix(matrixOptions(server.apiBase));
    assert.ok(summary.fail > 0);
    assert.equal(exitCodeFor(summary), 1, 'a real failure is reported as a failure');
  });
});

test('the run observes the platform liveness at the moment of the run', async () => {
  await withServer({}, async (server) => {
    const { platformObservation } = await runMatrix(matrixOptions(server.apiBase));
    assert.equal(platformObservation.healthy, true);
    assert.equal(platformObservation.status, 200);
    assert.equal(platformObservation.scope, 'liveness');
    assert.ok(platformObservation.observedAt, 'the observation carries its timestamp');
    assert.ok(
      platformObservation.detail.includes('answered'),
      `unexpected detail: ${platformObservation.detail}`,
    );
  });
});

test('the evidence file carries the platform observation', async () => {
  await withServer({}, async (server) => {
    const options = matrixOptions(server.apiBase);
    const { results, summary, warnings, platformObservation } = await runMatrix(options);
    const evidence = buildEvidence({ options, results, summary, warnings, platformObservation });
    assert.ok(evidence.platformObservation, 'the evidence names the platform state');
    assert.equal(evidence.platformObservation.healthy, true);
    assert.ok(evidence.platformObservation.observedAt);
    assert.equal(
      evidence.platformObservationAfterFailure,
      null,
      'a run in which nothing failed carries no second observation',
    );
  });
});

test('a platform that is not up makes the run INCOMPLETE, not FAILED', async () => {
  await withServer({ platformUp: false }, async (server) => {
    const { results, summary, platformObservation } = await runMatrix(
      matrixOptions(server.apiBase),
    );
    assert.equal(platformObservation.healthy, false, 'the platform did not answer');
    assert.equal(summary.fail, 0, 'a stopped platform is not a contract violation');
    assert.equal(summary.pass, 0, 'nothing was tested, so nothing passed');
    assert.ok(summary.skipped > 0, 'the rows were never tested');
    assert.equal(summary.complete, false);
    assert.equal(exitCodeFor(summary), 3, 'incomplete has its own exit code');
    const row = rowResult(results, 'signed_out_read_is_401_json');
    assert.equal(row.status, 'skipped');
    assert.ok(
      row.detail.includes('not tested'),
      `the reason must say the row was never tested: ${row.detail}`,
    );
  });
});

test('a stopped platform does not hide a missing credential', async () => {
  await withServer({ platformUp: false }, async (server) => {
    const { results } = await runMatrix(
      matrixOptions(server.apiBase, { bearer: undefined }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.ok(
      row.detail.includes('no credential supplied'),
      `the credential reason is the specific one: ${row.detail}`,
    );
  });
});

// ---------------------------------------------------------------------------
// A platform that goes away MID-RUN (PR #1241 slice 13, Quinn review 9).
//
// The liveness probe is a point-in-time observation taken at the door. If
// the platform dies while the rows are in flight, every request dies of a
// TRANSPORT error -- and a transport error is not a contract violation: the
// row never reached the API, so it was never TESTED. Recording it as a
// failure would make the evidence say "the contract is broken" about a
// deployment state, and would report `complete: true` and exit 1.
// ---------------------------------------------------------------------------

test('a platform that dies mid-run makes the run INCOMPLETE, not FAILED', async () => {
  await withServer({ dieAfterProbe: true }, async (server) => {
    const { results, summary, platformObservation, platformObservationAfterFailure } =
      await runMatrix(matrixOptions(server.apiBase));

    assert.equal(platformObservation.healthy, true, 'the probe answered at the door');
    assert.equal(summary.fail, 0, 'a platform that went away is not a contract violation');
    assert.equal(summary.pass, 0, 'nothing reached the API, so nothing passed');
    assert.equal(summary.skipped, summary.total, 'every row was never tested');
    assert.equal(summary.complete, false, 'a run that tested nothing is not complete');
    assert.equal(exitCodeFor(summary), 3, 'incomplete has its own exit code');

    const row = rowResult(results, 'signed_out_read_is_401_json');
    assert.equal(row.status, 'skipped');
    assert.ok(
      row.detail.includes('not tested'),
      `the reason must say the row was never tested: ${row.detail}`,
    );
    assert.ok(
      row.detail.includes('request error'),
      `the reason must carry the transport error: ${row.detail}`,
    );

    assert.ok(
      platformObservationAfterFailure,
      'the platform is observed again at the moment of the failure',
    );
    assert.equal(
      platformObservationAfterFailure.healthy,
      false,
      'the platform had gone away by the time of the failure',
    );
    assert.ok(
      platformObservationAfterFailure.observedAt >= platformObservation.observedAt,
      'the second observation is at or after the first',
    );
  });
});

test('a transport error on one row does not fail the rows that were tested', async () => {
  // The forbidden row's request dies of a transport error; every other row
  // is answered normally. The run is INCOMPLETE (one row was never
  // tested) and reports NO failure, because no row reached the API and
  // found it wrong.
  await withServer({ destroyAuth: 'Bearer forbidden-jwt' }, async (server) => {
    const { results, summary, platformObservationAfterFailure } = await runMatrix(
      matrixOptions(server.apiBase),
    );

    assert.equal(summary.fail, 0, 'a transport error is not a contract failure');
    assert.ok(summary.pass > 0, 'the rows that were tested still passed');
    assert.ok(summary.skipped > 0, 'the row that died was never tested');
    assert.equal(summary.complete, false, 'a row that was never tested is not a tested row');
    assert.equal(exitCodeFor(summary), 3, 'incomplete has its own exit code');

    const skipped = results.filter((r) => r.status === 'skipped');
    assert.equal(skipped.length, summary.skipped);
    for (const row of skipped) {
      assert.ok(
        row.detail.includes('request error'),
        `the skipped row carries the transport error: ${row.detail}`,
      );
    }

    assert.ok(
      platformObservationAfterFailure,
      'the platform is observed again at the moment of the failure',
    );
    assert.equal(
      platformObservationAfterFailure.healthy,
      true,
      'the platform was still answering -- so the row is "not tested", not "the platform is down"',
    );
  });
});

test('the evidence file carries the platform state at the moment of the failure', async () => {
  await withServer({ dieAfterProbe: true }, async (server) => {
    const options = matrixOptions(server.apiBase);
    const { results, summary, warnings, platformObservation, platformObservationAfterFailure } =
      await runMatrix(options);
    const evidence = buildEvidence({
      options,
      results,
      summary,
      warnings,
      platformObservation,
      platformObservationAfterFailure,
    });

    assert.equal(evidence.complete, false, 'the run did not test the contract');
    assert.equal(evidence.summary.fail, 0);
    assert.ok(
      evidence.platformObservationAfterFailure,
      'the failure observation is in the evidence file',
    );
    assert.equal(evidence.platformObservationAfterFailure.healthy, false);
    assert.ok(evidence.platformObservationAfterFailure.observedAt);
  });
});

// ---------------------------------------------------------------------------
// A platform that is WAKING UP (PR #1241 slice 14).
//
// The platform's Fly config stops the Machine when it is idle
// (`auto_stop_machines = 'stop'`), so the FIRST request to a stopped
// platform IS the wake-up request -- and it answers 502 while the machine
// boots. A single probe therefore throws away the wake-up it just caused:
// the run records every row as skipped, exits 3, and produces NO evidence.
// Measured live at 14:15:25Z: the probe answered 502, the machine started,
// and the run recorded 0 passed / 0 failed / 9 skipped, exit 3.
//
// The probe therefore waits for a bounded window and records the wait.
// The wait fails CLOSED: a platform that is still not ready when the
// window ends is `healthy: false`, so the run stays INCOMPLETE.
// ---------------------------------------------------------------------------

test('a platform that is waking up is waited for, and the rows are then tested', async () => {
  await withServer({ platformUpAfter: 2 }, async (server) => {
    const { results, summary, platformObservation } = await runMatrix(
      matrixOptions(server.apiBase, { platformWaitMs: 5000, platformPollIntervalMs: 5 }),
    );
    assert.equal(platformObservation.healthy, true, 'the platform became ready inside the window');
    assert.equal(platformObservation.attempts, 3, 'two 502s, then the 200');
    assert.equal(platformObservation.waitWindowMs, 5000);
    assert.ok(platformObservation.waitedMs >= 0);
    assert.ok(summary.pass > 0, 'the rows ran once the platform was up');
    assert.equal(summary.complete, true, 'the run tested the contract');
    assert.equal(exitCodeFor(summary), 0);
  });
});

test('the evidence file carries the wait the probe made', async () => {
  await withServer({ platformUpAfter: 1 }, async (server) => {
    const options = matrixOptions(server.apiBase, {
      platformWaitMs: 5000,
      platformPollIntervalMs: 5,
    });
    const { results, summary, warnings, platformObservation } = await runMatrix(options);
    const evidence = buildEvidence({ options, results, summary, warnings, platformObservation });
    assert.equal(evidence.platformObservation.attempts, 2);
    assert.equal(evidence.platformObservation.waitWindowMs, 5000);
    assert.ok(
      evidence.platformObservation.waitedMs >= 0,
      'the wait is part of the evidence, not an implementation detail',
    );
  });
});

test('a platform that is never ready inside the window is INCOMPLETE, and says so', async () => {
  await withServer({ platformUp: false }, async (server) => {
    const { summary, platformObservation } = await runMatrix(
      matrixOptions(server.apiBase, { platformWaitMs: 60, platformPollIntervalMs: 5 }),
    );
    assert.equal(platformObservation.healthy, false, 'the platform never became ready');
    assert.ok(platformObservation.attempts > 1, 'the probe asked more than once');
    assert.ok(
      platformObservation.detail.includes('did not become ready'),
      `the detail must say the window expired: ${platformObservation.detail}`,
    );
    assert.equal(summary.fail, 0, 'a platform that never woke up is not a contract violation');
    assert.equal(summary.complete, false);
    assert.equal(exitCodeFor(summary), 3, 'incomplete has its own exit code');
  });
});

test('the documented default waits for the platform it wakes', () => {
  const options = parseArgs(['--api-base', 'https://api.example', '--shell-origin', SHELL_ORIGIN]);
  assert.equal(options.platformWaitMs, 300000, 'the wait window has a default');
  assert.equal(options.platformPollIntervalMs, 2000);
  const explicit = parseArgs([
    '--api-base',
    'https://api.example',
    '--shell-origin',
    SHELL_ORIGIN,
    '--platform-wait-ms',
    '1500',
    '--platform-poll-interval-ms',
    '250',
  ]);
  assert.equal(explicit.platformWaitMs, 1500);
  assert.equal(explicit.platformPollIntervalMs, 250);
});

// ---------------------------------------------------------------------------
// The default window has to cover a COLD boot (PR #1241, slice 18 --
// Ash's pass-169 finding: the readiness window is not a bound on the
// platform's cold boot).
//
// Measured on the deployed staging platform on 2026-12-16 (Ash's cold
// runs A and B): the scheduler API answered 200 about 72 s after the
// wake-up in one run and about 211 s after it in another. The shipped
// 60 s window expired BEFORE the platform was healthy in both, so the
// operator run ended INCOMPLETE (all nine rows skipped, exit 3) while the
// platform was healthy seconds later -- a scarce human window (two
// browser-minted Clerk tokens) burned on a platform that was merely
// booting. The window was reporting the cold boot as a broken platform.
//
// These are PINS, not restatements: they fail if someone lowers the
// default window back under the measured cold boot, or if the default
// request budget starts ending the default wait before the window does
// (which would report the client's own budget as a fact about the
// platform -- the failure mode of PR #1241 review 11).
test('the default window covers the cold boot that was measured', () => {
  // 211 s: the longest wake-up-to-API-answering interval measured on the
  // deployed staging platform (2026-12-16). The default must cover it.
  const MEASURED_COLD_BOOT_MS = 211000;
  assert.ok(
    DEFAULT_PLATFORM_WAIT_MS >= MEASURED_COLD_BOOT_MS,
    `the default window (${DEFAULT_PLATFORM_WAIT_MS}ms) must cover the measured cold boot (${MEASURED_COLD_BOOT_MS}ms)`,
  );
});

test('the default request budget does not end the default wait', () => {
  // At the default poll interval the window allows at most
  // ceil(window / interval) attempts. The cap has to be above that, or
  // the CLIENT's budget ends the wait before the operator's window does
  // and the run reports a platform that is still booting as broken.
  const attemptsTheWindowAllows = Math.ceil(
    DEFAULT_PLATFORM_WAIT_MS / DEFAULT_PLATFORM_POLL_INTERVAL_MS,
  );
  assert.ok(
    DEFAULT_PLATFORM_MAX_ATTEMPTS > attemptsTheWindowAllows,
    `the default cap (${DEFAULT_PLATFORM_MAX_ATTEMPTS}) must not bind before the default window (${attemptsTheWindowAllows} attempts)`,
  );
});

test('the help text names each flag ITS OWN default', () => {
  // The operator reads the help text, so a number in it that the runner
  // does not use for that flag is a claim about the client that nothing
  // backs. A SET-membership check cannot tell which number belongs to
  // which flag: naming the window's default on the poll-interval line
  // leaves the suite green while the operator polls every five minutes
  // (PR #1241 review 15, finding 2). So the check is PER FLAG: the line
  // that documents a flag must name that flag's own number.
  const text = usage();
  const lines = text.split('\n');
  // A block starts at a line that begins with two spaces and a flag, and
  // runs until the next such line.
  const blocks = new Map();
  let current = null;
  for (const line of lines) {
    const flag = line.match(/^ {2}(--[a-z-]+)\b/);
    if (flag) {
      current = flag[1];
      blocks.set(current, []);
    }
    if (current) blocks.get(current).push(line);
  }

  const expected = new Map([
    ['--platform-wait-ms', DEFAULT_PLATFORM_WAIT_MS],
    ['--platform-max-attempts', DEFAULT_PLATFORM_MAX_ATTEMPTS],
    ['--platform-poll-interval-ms', DEFAULT_PLATFORM_POLL_INTERVAL_MS],
  ]);
  for (const [flag, value] of expected) {
    const block = blocks.get(flag);
    assert.ok(block, `the help text documents ${flag}`);
    const named = [...block.join('\n').matchAll(/default\s+(\d+)/g)].map((m) => Number(m[1]));
    assert.deepEqual(
      named,
      [value],
      `${flag} must name its own default (${value}) and no other number`,
    );
  }

  // The poll interval also has a floor, and it belongs to that flag.
  const pollBlock = blocks.get('--platform-poll-interval-ms').join('\n');
  const minimums = [...pollBlock.matchAll(/minimum\s+(\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(minimums, [MIN_PLATFORM_POLL_INTERVAL_MS]);

  // And no number anywhere in the help text may be a default the runner
  // does not use -- a stray number is a claim about nothing.
  const shipped = new Set(
    [...expected.values(), MIN_PLATFORM_POLL_INTERVAL_MS].map((value) => String(value)),
  );
  for (const match of text.matchAll(/(?:default|minimum)\s+(\d+)/g)) {
    assert.ok(
      shipped.has(match[1]),
      `the help text names ${match[1]}, which is not a default the runner uses`,
    );
  }
});

// ---------------------------------------------------------------------------
// The wait can SPEND the credential (PR #1241, slice 19 -- Quinn review 15,
// finding 1).
//
// The operator supplies the two browser-minted Clerk tokens BEFORE the run,
// and the platform wait happens INSIDE the run. The cold boot was measured
// at 72 s and 211 s; a Clerk session token lives 60 s by default. So on
// every measured cold boot the two browser-token rows were skipped as
// expired, `complete` was false and the run exited 3 -- with the platform
// healthy seconds later. The window was fixed (slice 18); the OTHER half
// of the same path is the credential's lifetime.
//
// So the credential is checked BEFORE the wait (a warning after the wait is
// a warning about a token that is already dead), and the runner grows a
// mode that lets the operator wake the platform FIRST and mint the token
// after it answers.
test('the credential is checked BEFORE the wait, so the operator is told before it is spent', async () => {
  // A credential that lives 5 s, against a 60 s wait window: the wait can
  // spend it.
  const shortLived = makeJwt({ exp: Math.floor(Date.now() / 1000) + 5 });
  await withServer({ acceptBearer: `Bearer ${shortLived}`, delayMs: 30 }, async (server) => {
    const { warnings, platformObservation } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: shortLived,
        platformWaitMs: 60000,
        platformPollIntervalMs: 100,
      }),
    );
    const preWait = warnings.filter((w) => w.phase === 'pre-wait');
    assert.equal(preWait.length, 1, 'the credential that the wait can spend is named');
    assert.match(preWait[0].credential, /CONTENT_SCHEDULER_MATRIX_BEARER/);
    assert.ok(preWait[0].remainingMs > 0, 'the credential is alive right now');
    assert.ok(
      preWait[0].remainingMs <= preWait[0].waitWindowMs,
      'the warning is about a credential the window can spend',
    );
    assert.match(preWait[0].note, /--wake-only/);
    // ORDER: the warning is issued BEFORE the platform was even asked.
    // A warning issued after the wait is a warning about a token that is
    // already dead.
    assert.ok(
      preWait[0].issuedAtMs < Date.parse(platformObservation.observedAt),
      'the credential is checked before the wait, not after it',
    );
  });
});

test('a credential that outlives the wait window produces no lifetime warning', async () => {
  const longLived = makeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  await withServer({ acceptBearer: `Bearer ${longLived}` }, async (server) => {
    const { warnings } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: longLived,
        platformWaitMs: 60000,
        platformPollIntervalMs: 100,
      }),
    );
    assert.equal(
      warnings.filter((w) => w.phase === 'pre-wait').length,
      0,
      'a credential the wait cannot spend is not warned about',
    );
  });
});

test('a row skipped because the platform wait spent the credential says so, and names the way out', async () => {
  // The platform never answers inside the window, so the wait runs for the
  // whole window -- longer than this credential's life.
  const token = makeJwt({ exp: (Date.now() + 500) / 1000 });
  await withServer({ platformUp: false }, async (server) => {
    const { results } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: token,
        platformWaitMs: 900,
        platformPollIntervalMs: 100,
      }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.match(row.detail, /the platform wait spent it/);
    assert.match(row.detail, /Mint the credential after the platform answers/);
  });
});

// ---------------------------------------------------------------------------
// The skip reason must not assert the platform's state without checking it
// (PR #1241, slice 21 -- Quinn review 17, finding).
//
// The second arm of the skip branch said "the platform took 2401ms to
// answer ... the platform is awake now" with no `healthy` check anywhere in
// it. It is reachable with a platform that NEVER answered -- the wait ends
// on the window, the platform is still booting -- so both clauses were
// false at the moment they were printed, and the advice ("mint the
// credential after the platform answers and run again") sent the operator
// back into the same loop, now with a false belief about the platform.
test('a row skipped because the platform wait spent the credential never claims the platform is awake when it did not answer', async () => {
  const token = makeJwt({ exp: (Date.now() + 500) / 1000 });
  await withServer({ platformUp: false }, async (server) => {
    const { results } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: token,
        platformWaitMs: 900,
        platformPollIntervalMs: 100,
      }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.doesNotMatch(
      row.detail,
      /awake/,
      'a platform that never answered is not awake, and the reason must not say it is',
    );
    assert.doesNotMatch(
      row.detail,
      /to answer/,
      'the parenthetical cannot claim the platform answered when it did not',
    );
    assert.match(
      row.detail,
      /the wait took \d+ms/,
      'the parenthetical claims the WAIT, which is the fact it has',
    );
    assert.match(
      row.detail,
      /did not answer/,
      'the platform did not answer, and the reason says so',
    );
    assert.doesNotMatch(
      row.detail,
      /so the next run will reach this row/,
      'a platform that did not answer is not a way to reach the row',
    );
    assert.match(
      row.detail,
      /the next run needs a live platform as well/,
      'a platform that did not answer has to come up first',
    );
  });
});

test('a row skipped because the platform wait spent the credential says the platform answered when it did', async () => {
  // The SAME arm, with a platform that becomes ready inside the wait: the
  // wait spent the credential AND the platform answered. The reason says
  // both -- it does not go quiet about the platform when the platform is
  // the one thing the operator needs to know.
  const token = makeJwt({ exp: (Date.now() + 250) / 1000 });
  await withServer({ delayMs: 400 }, async (server) => {
    const { results } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: token,
        platformWaitMs: 900,
        platformPollIntervalMs: 100,
      }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.match(row.detail, /the platform wait spent it/);
    assert.match(
      row.detail,
      /the platform was observed again at \d{4}-\d{2}-\d{2}T[^ ]+: answered/,
      'a platform that answered is reported as having answered',
    );
    assert.match(
      row.detail,
      /so the next run will reach this row/,
      'a platform that answered is the way out of this arm',
    );
    assert.doesNotMatch(
      row.detail,
      /the next run needs a live platform as well/,
      'a platform that answered does not need to come up first',
    );
  });
});

test('a skip reason that mentions the platform quotes a FRESH observation, with its timestamp', async () => {
  // "The platform is awake NOW" is a claim with a timestamp, not a state:
  // the door observation can be as old as the run's own latency, and the
  // platform stops its Machine when it goes idle. The transport-error path
  // in the same function already re-observes the platform for exactly this
  // reason; the expiry path now does the same (PR #1241 review 17).
  const token = makeJwt({ exp: (Date.now() + 400) / 1000 });
  // The platform is WAKING UP (the first five liveness probes answer 502,
  // so the wait ends on its answer) and every API row takes 300 ms, so the
  // fresh observation lands about a second after the one at the door. The
  // gap is what makes the two distinguishable: without it they can share
  // a millisecond, and a pin that cannot tell them apart cannot catch a
  // reason that quotes the OLD one.
  await withServer({ platformUpAfter: 5, apiDelayMs: 300 }, async (server) => {
    const { results, platformObservation, platformObservationAfterSkip } = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: token,
        platformWaitMs: 2400,
        platformPollIntervalMs: 100,
      }),
    );
    const row = rowResult(results, 'authorized_read_is_200');
    assert.ok(platformObservationAfterSkip, 'the platform is observed again at the skip');
    assert.ok(
      platformObservationAfterSkip.observedAt >= platformObservation.observedAt,
      'the observation behind the claim is not older than the one at the door',
    );
    assert.match(
      row.detail,
      /the platform was observed again at \d{4}-\d{2}-\d{2}T[^ ]+: (answered|did not answer)/,
      'the claim about the platform carries the timestamp of the observation behind it',
    );
    assert.ok(
      row.detail.includes(platformObservationAfterSkip.observedAt),
      'the claim quotes the FRESH observation, not the one at the door',
    );
    assert.ok(
      !row.detail.includes(platformObservation.observedAt),
      'the observation at the door is not the one the claim quotes',
    );
    const evidence = buildEvidence({
      options: { apiBase: server.apiBase },
      results,
      summary: { total: 1, pass: 0, fail: 0, skipped: 1, complete: false },
      warnings: [],
      platformObservation,
      platformObservationAfterSkip,
    });
    assert.ok(
      evidence.platformObservationAfterSkip,
      'the evidence file carries the observation behind the skip reason',
    );
  });
});

// ---------------------------------------------------------------------------
// The skip reason names WHICH of the three things happened (PR #1241,
// slice 20 -- Quinn review 16, finding 1).
//
// The note and the runbook said three: already expired when the run
// started, spent by the platform wait, or expired between rows. The code
// had TWO, and the else-branch covered the first AND the third -- so a
// credential that died WHILE THE ROWS WERE RUNNING was reported with the
// "already expired when the run started" sentence and the advice "mint it
// right before the run", which is exactly what the operator had just
// done. The advice does not converge, so the runner must say which of the
// three happened -- in a DIFFERENT SENTENCE, not only a different
// timestamp.
test('a credential that dies between rows is not reported as one that was already expired', async () => {
  // The platform answers at once and every API row takes 300 ms, so a
  // credential that lives 250 ms past the start of the run is ALIVE when
  // the run starts and DEAD by the time its row is sent. The wait did not
  // spend it (the platform answered at once): it died BETWEEN rows.
  await withServer({ apiDelayMs: 300 }, async (server) => {
    const token = makeJwt({ exp: (Date.now() + 250) / 1000 });
    const { results } = await runMatrix(matrixOptions(server.apiBase, { bearer: token }));
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.match(row.detail, /died between rows/);
    assert.doesNotMatch(
      row.detail,
      /already expired when the run started/,
      'a credential that died between rows is not one that was already expired',
    );
    assert.match(row.detail, /Mint it again and re-run/);
    assert.doesNotMatch(
      row.detail,
      /Mint it right before the run/,
      'the advice for a credential that died between rows must not be the advice the operator already followed',
    );
  });
});

test('a credential that was already expired when the run started says THAT, and not that it died between rows', async () => {
  await withServer({ apiDelayMs: 300 }, async (server) => {
    const token = makeJwt({ exp: (Date.now() - 250) / 1000 });
    const { results } = await runMatrix(matrixOptions(server.apiBase, { bearer: token }));
    const row = rowResult(results, 'authorized_read_is_200');
    assert.equal(row.status, 'skipped');
    assert.match(row.detail, /already expired when the run started/);
    assert.doesNotMatch(row.detail, /died between rows/);
    assert.match(row.detail, /Mint it right before the run/);
  });
});

test('the three skip reasons are three different sentences, not one sentence with three timestamps', async () => {
  // Quinn's observation: strip the timestamp and the two sentences were
  // byte-identical, so the runner could not tell the operator which of
  // the two had happened -- and it told them to fix the one that was not
  // broken. So the pin is on the DIFFERENCE, not on a phrase.
  const details = {};
  await withServer({ apiDelayMs: 300 }, async (server) => {
    const already = makeJwt({ exp: (Date.now() - 250) / 1000 });
    const a = await runMatrix(matrixOptions(server.apiBase, { bearer: already }));
    details.already = rowResult(a.results, 'authorized_read_is_200').detail;
    // Minted RIGHT BEFORE the run: a token minted before the previous
    // run would be stale by the time this one starts, which is the
    // already-expired case and not this one.
    const between = makeJwt({ exp: (Date.now() + 250) / 1000 });
    const b = await runMatrix(matrixOptions(server.apiBase, { bearer: between }));
    details.between = rowResult(b.results, 'authorized_read_is_200').detail;
  });
  await withServer({ platformUp: false }, async (server) => {
    const spent = makeJwt({ exp: (Date.now() + 500) / 1000 });
    const c = await runMatrix(
      matrixOptions(server.apiBase, {
        bearer: spent,
        platformWaitMs: 900,
        platformPollIntervalMs: 100,
      }),
    );
    details.spent = rowResult(c.results, 'authorized_read_is_200').detail;
  });

  // Strip the timestamp (and the env var name that follows it): what is
  // left is the sentence the operator actually reads. The platform's
  // observation timestamp and the wait's length go too -- they are
  // numbers that MOVE, so leaving them in would let two sentences that
  // differ only in a number look different.
  const sentences = Object.fromEntries(
    Object.entries(details).map(([k, v]) => [
      k,
      v
        .replace(/credential expired at [^;]+;/, 'credential expired at <time>;')
        .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>')
        .replace(/\d+ms/g, '<ms>')
        .replace(/\d+ attempt/g, '<n> attempt'),
    ]),
  );
  assert.equal(
    new Set(Object.values(sentences)).size,
    3,
    `the three reasons must be three different sentences: ${JSON.stringify(sentences, null, 2)}`,
  );
});

test('--wake-only waits for the platform, runs no rows, and says which way it went', async () => {
  await withServer({}, async (server) => {
    const up = await runWakeOnly({ apiBase: server.apiBase, platformWaitMs: 2000 });
    assert.equal(up.exitCode, 0);
    assert.equal(up.observation.healthy, true);
    assert.equal(up.rows, undefined, 'a wake-only run runs no rows');
    assert.equal(up.results, undefined, 'a wake-only run has no row results');
  });
  await withServer({ platformUp: false }, async (server) => {
    const down = await runWakeOnly({
      apiBase: server.apiBase,
      platformWaitMs: 200,
      platformPollIntervalMs: 100,
      platformMaxAttempts: 2,
    });
    assert.equal(down.exitCode, 3, 'a platform that never answered is not a pass');
    assert.equal(down.observation.healthy, false);
  });
});

test('--wake-only writes no evidence file, so it can never be mistaken for the AC4 evidence', async () => {
  await withServer({}, async (server) => {
    const out = join(tmpdir(), `ac4-wake-only-${process.pid}-${Date.now()}.json`);
    const { code, stdout } = await runCli([
      '--wake-only',
      '--api-base',
      server.apiBase,
      '--out',
      out,
    ]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /PLATFORM UP/);
    assert.match(stdout, /No evidence file written/);
    assert.equal(existsSync(out), false, 'a wake-only run must not write an evidence file');
  });
});

// ---------------------------------------------------------------------------
// The wait has TWO bounds (PR #1241, slice 15 -- Quinn review 11 §4).
//
// The window alone is not a budget: a 1ms poll interval against the
// shipped 60s window asks the platform ~60,000 times while it is still
// booting, and the evidence file then carries a six-digit `attempts`
// number that reads like a fact about the PLATFORM rather than a fact
// about the CLIENT's configuration.
//
// So the wait also has an attempt budget, the poll interval has a floor,
// and the window is a real wall-clock budget: a probe request may not
// outlive it, so the wait is at most the window (not the window plus one
// more request timeout). Both bounds fail CLOSED -- a platform that is
// still not ready when the wait ends is `healthy: false`, the rows are
// skipped and the run exits 3, never a pass.
// ---------------------------------------------------------------------------

test('the poll interval has a floor, and the attempt cap is the client-side bound', () => {
  const base = {
    apiBase: 'https://api.example',
    shellOrigin: SHELL_ORIGIN,
    timeoutMs: 5000,
    platformWaitMs: 60000,
    platformMaxAttempts: DEFAULT_PLATFORM_MAX_ATTEMPTS,
  };
  assert.equal(
    validateOptions({ ...base, platformPollIntervalMs: 1 }),
    `--platform-poll-interval-ms must be at least ${MIN_PLATFORM_POLL_INTERVAL_MS}ms`,
    'a readiness wait must not turn into a load test against a booting machine',
  );
  assert.equal(
    validateOptions({ ...base, platformPollIntervalMs: MIN_PLATFORM_POLL_INTERVAL_MS }),
    null,
    'the floor itself is accepted',
  );
  assert.equal(
    validateOptions({ ...base, platformPollIntervalMs: 2000 }),
    null,
    'the shipped default is accepted',
  );
  assert.equal(
    validateOptions({ ...base, platformPollIntervalMs: 2000, platformMaxAttempts: 0 }),
    '--platform-max-attempts must be a positive integer',
  );
  assert.equal(
    validateOptions({ ...base, platformPollIntervalMs: 2000, platformMaxAttempts: 1.5 }),
    '--platform-max-attempts must be a positive integer',
  );
});

test('the wait stops at the attempt cap, and says which bound ended it', async () => {
  await withServer({ platformUp: false }, async (server) => {
    const { summary, platformObservation } = await runMatrix(
      matrixOptions(server.apiBase, {
        platformWaitMs: 60000,
        platformPollIntervalMs: 5,
        platformMaxAttempts: 3,
      }),
    );
    assert.equal(platformObservation.attempts, 3, 'the client asked exactly three times');
    assert.equal(platformObservation.waitEndedBy, 'attempt-cap');
    assert.equal(platformObservation.attemptCap, 3);
    assert.equal(platformObservation.healthy, false);
    assert.ok(
      platformObservation.detail.includes('attempt cap (3)'),
      `the detail must name the bound that ended the wait: ${platformObservation.detail}`,
    );
    assert.equal(summary.fail, 0, 'a platform that never woke up is not a contract violation');
    assert.equal(summary.complete, false);
    assert.equal(exitCodeFor(summary), 3);
  });
});

test('the evidence file carries the attempt cap and the bound that ended the wait', async () => {
  await withServer({}, async (server) => {
    const options = matrixOptions(server.apiBase);
    const { results, summary, warnings, platformObservation } = await runMatrix(options);
    const evidence = buildEvidence({ options, results, summary, warnings, platformObservation });
    assert.equal(
      evidence.platformObservation.attemptCap,
      DEFAULT_PLATFORM_MAX_ATTEMPTS,
      'the cap is in the evidence, so a large attempts count reads as client behaviour',
    );
    assert.equal(evidence.platformObservation.waitEndedBy, 'ready');
  });
});

test('the after-failure observation stays a single request, with no cap and no wait', async () => {
  const requestImpl = async () => ({ status: 502, json: {} });
  const observation = await probePlatformOnce(
    { apiBase: 'http://example.invalid', timeoutMs: 10000 },
    requestImpl,
  );
  assert.equal(observation.attempts, 1);
  assert.equal(observation.waitedMs, 0);
  assert.equal(observation.attemptCap, null);
  assert.equal(observation.waitEndedBy, 'single-request');
});

test('a probe request cannot outlive the wait window', async () => {
  const seenTimeouts = [];
  const requestImpl = async (_apiBase, request) => {
    seenTimeouts.push(request.timeoutMs);
    return { status: 502, json: {} };
  };
  const observation = await probePlatform(
    {
      apiBase: 'http://example.invalid',
      timeoutMs: 10000,
      platformWaitMs: 60,
      platformPollIntervalMs: 5,
      platformMaxAttempts: DEFAULT_PLATFORM_MAX_ATTEMPTS,
    },
    requestImpl,
    async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  );
  assert.equal(observation.healthy, false);
  assert.equal(observation.waitEndedBy, 'window');
  assert.ok(seenTimeouts.length >= 2, 'the probe asked more than once');
  for (const timeoutMs of seenTimeouts) {
    assert.ok(
      timeoutMs <= 60,
      `a probe request may not outlive the window: ${timeoutMs}ms against a 60ms window`,
    );
  }
});

// The operator-facing detail line must name the bound that ACTUALLY ended
// the wait. When the attempt cap ends it, the window was never covered,
// so naming the window there asserts a bound the wait never reached
// (PR #1241 review 12: the string said 60000ms, the wait covered 1.9s).
// The detail IS the operator's headline (`PLATFORM DOWN <detail>`), so it
// has to be true, not merely informative.
// ---------------------------------------------------------------------------

test('when the attempt cap ends the wait, the detail names the attempt budget', async () => {
  const requestImpl = async () => ({ status: 502, json: {} });
  const observation = await probePlatform(
    {
      apiBase: 'http://example.invalid',
      timeoutMs: 10000,
      platformWaitMs: 60000,
      platformPollIntervalMs: 100,
      platformMaxAttempts: 20,
    },
    requestImpl,
    async () => {}, // no sleep: the cap binds long before the window
  );
  assert.equal(observation.waitEndedBy, 'attempt-cap');
  assert.equal(observation.attempts, 20);
  assert.equal(observation.healthy, false);
  assert.ok(
    !observation.detail.includes('within 60000ms'),
    `the detail must not claim a window the wait never covered: ${observation.detail}`,
  );
  assert.ok(
    observation.detail.includes('it did not become ready in 20 attempt(s)'),
    `the detail must name the attempt budget: ${observation.detail}`,
  );
  assert.ok(
    observation.detail.includes('the attempt cap (20) was reached'),
    `the detail must name the bound that ended the wait: ${observation.detail}`,
  );
});

test('when the window ends the wait, the detail still names the window', async () => {
  const requestImpl = async () => ({ status: 502, json: {} });
  const observation = await probePlatform(
    {
      apiBase: 'http://example.invalid',
      timeoutMs: 10000,
      platformWaitMs: 60,
      platformPollIntervalMs: 5,
      platformMaxAttempts: DEFAULT_PLATFORM_MAX_ATTEMPTS,
    },
    requestImpl,
    async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
  );
  assert.equal(observation.waitEndedBy, 'window');
  assert.ok(
    observation.detail.includes('within 60ms'),
    `the window bound is the one that ended the wait, so the detail names it: ${observation.detail}`,
  );
  assert.ok(
    !observation.detail.includes('attempt cap'),
    `the attempt cap did not end this wait, so the detail does not claim it: ${observation.detail}`,
  );
});

test('the CLI reads the attempt cap, and its default is documented', () => {
  const options = parseArgs(['--api-base', 'https://api.example', '--shell-origin', SHELL_ORIGIN]);
  assert.equal(options.platformMaxAttempts, DEFAULT_PLATFORM_MAX_ATTEMPTS);
  const explicit = parseArgs([
    '--api-base',
    'https://api.example',
    '--shell-origin',
    SHELL_ORIGIN,
    '--platform-max-attempts',
    '12',
  ]);
  assert.equal(explicit.platformMaxAttempts, 12);
});
