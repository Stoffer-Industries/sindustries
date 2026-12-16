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
  runMatrix,
  parseArgs,
  MANUAL_BROWSER_ROWS,
} from '../ops/content-scheduler-staging-matrix.mjs';

const SHELL_ORIGIN = 'https://mission-control.staging.example';
const FOREIGN_ORIGIN = 'https://not-the-sindustries-shell.invalid';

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
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const auth = req.headers.authorization;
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
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body));
      };

      if (!auth) {
        send(state.signedOutStatus, state.signedOutBody);
        return;
      }
      if (auth === 'Bearer good-jwt' || auth === 'Bearer service-jwt') {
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
