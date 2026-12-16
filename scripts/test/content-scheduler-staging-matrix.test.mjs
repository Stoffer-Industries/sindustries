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

import {
  buildRows,
  buildEvidence,
  runMatrix,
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
          state.delayMs &&
          (!state.delayForAuthorization || state.delayForAuthorization === auth);
        if (delayed) {
          setTimeout(finish, state.delayMs);
          return;
        }
        finish();
      };

      // The liveness surface answers WITHOUT a credential, exactly as the
      // deployed API does. `platformUp: false` emulates the platform being
      // stopped -- which is what the deploy's cleanup leaves behind.
      if (req.url === '/api/v1/content-scheduler/auto-post/health') {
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

test('the help text names only the defaults the code uses', () => {
  // The operator reads the help text, so a number in it that the runner
  // does not use is a claim about the client that nothing backs. Every
  // default and minimum the help text names has to be a shipped one --
  // in either direction: a stale number fails, and a number the code
  // changed while the text did not fails.
  const text = usage();
  const shipped = new Set(
    [
      DEFAULT_PLATFORM_WAIT_MS,
      DEFAULT_PLATFORM_MAX_ATTEMPTS,
      DEFAULT_PLATFORM_POLL_INTERVAL_MS,
      MIN_PLATFORM_POLL_INTERVAL_MS,
    ].map((value) => String(value)),
  );
  const named = [...text.matchAll(/(?:default|minimum)\s+(\d+)/g)].map((match) => match[1]);
  assert.ok(named.length > 0, 'the help text names some defaults');
  for (const value of named) {
    assert.ok(
      shipped.has(value),
      `the help text names ${value}, which is not a default the runner uses`,
    );
  }
  assert.ok(
    text.includes(`default ${DEFAULT_PLATFORM_WAIT_MS}`),
    'the help text names the default window the code uses',
  );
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
