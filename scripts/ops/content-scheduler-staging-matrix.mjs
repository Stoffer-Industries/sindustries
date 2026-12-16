#!/usr/bin/env node
// scripts/ops/content-scheduler-staging-matrix.mjs
//
// AC4 evidence runner for the deployed staging cross-origin matrix on the
// Content Scheduler API (task 7f3ba2e1, PR #1241).
//
// The design (docs/specs/content-scheduler-clerk-auth-tech-design.md,
// "Acceptance-criterion verification matrix", AC4) requires DEPLOYED staging
// evidence across the cross-subdomain origin arrangement: a signed-out
// browser, an allowed browser, a forbidden browser, and one sign-in with no
// second prompt. Until now that evidence was a hand-run sequence of requests
// with no fixed order, no recorded result, and no machine-readable output.
//
// This runner makes the API-observable half of that matrix one command and
// writes a machine-readable evidence file. The browser half (one sign-in, the
// native Content Scheduler tab, a reversible mutation, the "Not authorized"
// state) cannot be automated from a CLI: Clerk anti-bot may block automated
// sign-in against a custom domain, which the design explicitly anticipates
// ("record the exact blocker and run the same staging matrix manually").
// Those rows are emitted as a manual checklist with the exact observation to
// record, so the evidence run is reproducible rather than ad-hoc.
//
// Usage:
//   CONTENT_SCHEDULER_MATRIX_BEARER=<clerk jwt> \
//   node scripts/ops/content-scheduler-staging-matrix.mjs \
//     --api-base https://content-scheduler-api.staging.example \
//     --shell-origin https://mission-control.staging.example \
//     --out /tmp/ac4-staging-matrix.json
//
// Credentials are read from the environment and are NEVER written to the
// evidence file or to stdout.
//
// A short-lived credential is a skip, not a failure. A Clerk session token
// lives for 60 seconds by default, and the operator copies it out of the
// browser before running this command. A credential that was already expired
// when the request went out never tested the API, so the row is recorded as
// `skipped` with the reason -- it is never reported as a contract failure.
// The expiry is read from the token's `exp` claim without verifying the
// signature; the API still does the verifying.
//
// Exit codes: 0 = every executed row passed, 1 = at least one row failed,
// 2 = usage or configuration error, 3 = incomplete (a row was skipped, so
// the run did not test the whole contract).
//
// The platform's liveness is OBSERVED at the moment of the run and recorded
// in the evidence file. The deploy workflow stops every platform Machine
// when its window ends, so "the platform is up" is a claim with a timestamp,
// not a state -- and a deploy cannot grant "one machine running for the
// operator run". A platform that does not answer makes the run INCOMPLETE,
// not FAILED: the rows never reached the API, so they cannot be evidence of
// a contract violation.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import http from 'node:http';
import https from 'node:https';

export const READ_PATH = '/api/v1/content-scheduler/today-status';
/**
 * The scheduler API's liveness surface, answered WITHOUT a credential.
 *
 * It is the same path the stable-hostname verification harness probes for
 * this surface (`tests/cloud/scripts/stable-hostname-verification.mjs`), so
 * a 200 here means the DEPLOYED platform answered -- not a local stub.
 */
export const PLATFORM_HEALTH_PATH = '/api/v1/content-scheduler/auto-post/health';
export const DEFAULT_FOREIGN_ORIGIN = 'https://not-the-sindustries-shell.invalid';
export const DEFAULT_TIMEOUT_MS = 10000;
// The platform's Fly config stops the Machine when it is idle
// (`auto_stop_machines = 'stop'`), so the FIRST request to a stopped
// platform IS the wake-up request -- and it answers 502 while the machine
// boots. A single probe therefore throws away the wake-up it just caused:
// the run records every row as skipped, exits 3, and produces no evidence.
// So the probe waits for a bounded window and records the wait.
// The window has to cover a COLD boot, not only a warm one. The platform
// stops its Machine when it is idle (`auto_stop_machines = 'stop'`), so
// the operator's first request IS the wake-up request -- and the Machine
// then has to pull, boot nginx, spawn four children and wait for the
// scheduler API to LISTEN. Measured on the deployed staging platform on
// 2026-12-16 (Ash's cold runs A and B): the API answered 200 about 72 s
// after the wake-up in one run, and about 211 s after it in another. A
// 60 s window expired BEFORE the platform was healthy in both: the run
// ended INCOMPLETE (all nine rows skipped, exit 3) with the platform
// healthy seconds later. So the window was reporting the COLD BOOT as
// though the platform were broken, and it burned a scarce human operator
// window (two browser-minted Clerk tokens) to do it.
//
// The default is therefore 5 minutes -- it covers the worst observed cold
// boot (211 s) with margin. A window is a budget, not a stop condition
// (PR #1241 slice 15), so it does not make a healthy platform slower:
// the wait ends the moment the platform answers. 60 s is still reachable
// explicitly (`--platform-wait-ms 60000`) for a platform that is already
// running.
export const DEFAULT_PLATFORM_WAIT_MS = 300000;
export const DEFAULT_PLATFORM_POLL_INTERVAL_MS = 2000;
// The poll interval has a FLOOR. A client that asks faster than this turns
// a readiness wait into a load test against a machine that is still
// booting: with a 1ms interval and the shipped 60s window the probe would
// ask ~60,000 times (PR #1241 review 11). Below the floor is a usage
// error, so the request rate is bounded by the client, not by the
// operator's patience.
export const MIN_PLATFORM_POLL_INTERVAL_MS = 100;
// The wait has an attempt BUDGET. Whatever the window and the interval
// say, the probe asks at most this many times. The cap is recorded in the
// evidence file, so a large `attempts` value reads as a fact about the
// CLIENT's configuration rather than a fact about the platform.
export const DEFAULT_PLATFORM_MAX_ATTEMPTS = 200;

export const CREDENTIAL_ENV = {
  bearer: 'CONTENT_SCHEDULER_MATRIX_BEARER',
  forbiddenBearer: 'CONTENT_SCHEDULER_MATRIX_FORBIDDEN_BEARER',
  serviceBearer: 'CONTENT_SCHEDULER_MATRIX_SERVICE_BEARER',
};

// The browser half of the matrix. A CLI cannot open the Mission Control tab
// or observe a second Clerk prompt, so these rows are emitted with the exact
// steps and the exact observation to record. The operator fills in
// `observation` (and `blocker` when the run is blocked) in the evidence file,
// or records the blocker in the task comment.
export const MANUAL_BROWSER_ROWS = [
  {
    id: 'browser_single_sign_in_no_second_prompt',
    ac: 'AC4',
    steps: [
      'Open the Mission Control staging origin in a clean browser profile.',
      'Sign in once with the existing Sindustries Clerk identity.',
      'Open the native Content Scheduler tab (not the Tasks iframe).',
      'Observe whether any second sign-in prompt appears.',
    ],
    expected:
      'No second sign-in prompt. The tab requests carry Authorization: Bearer <Clerk JWT> cross-origin.',
    observation: '',
    blocker: '',
  },
  {
    id: 'browser_native_tab_read',
    ac: 'AC4',
    steps: [
      'With the Content Scheduler tab open, confirm the queue and today-status load.',
      'Confirm the DevTools network entry for the scheduler API carries an Authorization header.',
      'Confirm no request carries a scheduler cookie.',
    ],
    expected:
      'The tab loads scheduler data over a bearer-authorized cross-origin request, with no cookie credential.',
    observation: '',
    blocker: '',
  },
  {
    id: 'browser_reversible_mutation',
    ac: 'AC4',
    steps: [
      'Perform one reversible scheduler mutation (for example reorder the item list).',
      'Restore the original order immediately afterwards.',
      'Confirm the restored order by reloading the tab.',
    ],
    expected:
      'The mutation succeeds with the browser credential and the restore returns the list to its original order.',
    observation: '',
    blocker: '',
  },
  {
    id: 'browser_forbidden_identity_not_authorized',
    ac: 'AC3',
    steps: [
      'Sign in with a valid Clerk identity that is NOT on the scheduler allow-list.',
      'Open the native Content Scheduler tab.',
    ],
    expected:
      'The tab shows "Not authorized". No scheduler item data is fetched and neither the calendar nor the composer mounts.',
    observation: '',
    blocker: '',
  },
];

function errorCode(json) {
  return json && typeof json === 'object' ? json.error?.code : undefined;
}

function hasItemsPayload(json) {
  return Boolean(json && typeof json === 'object' && 'items' in json);
}

function allowOriginHeader(res) {
  return res.headers['access-control-allow-origin'];
}

function allowHeadersHeader(res) {
  return String(res.headers['access-control-allow-headers'] || '');
}

/**
 * Read the expiry of a JWT WITHOUT verifying it.
 *
 * The runner never validates the signature -- the API does that. This only
 * reads the `exp` claim so that a credential which was already expired when
 * the request went out is reported as a skip ("this row was never actually
 * tested") instead of a contract failure ("the API answered wrongly").
 *
 * That distinction is the difference between an operator re-minting a
 * short-lived Clerk session token and an operator going to debug a healthy
 * API. A Clerk session token lives for 60 seconds by default, and the
 * operator copies it out of the browser before running this command.
 *
 * Returns the expiry in milliseconds, or `null` when the token is not a
 * readable JWT (an opaque machine credential, for example).
 */
export function jwtExpiryMs(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  let payload;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), '=');
    payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return null;
  }
  return payload.exp * 1000;
}

/**
 * Warn about credentials whose lifetime the platform WAIT can spend.
 *
 * The operator supplies the credentials before the run, and the platform
 * wait happens INSIDE the run: so on a cold boot the wait is inside the
 * credential's life, and a credential that is alive when the command
 * starts can be DEAD by the time the first row is sent. Measured on the
 * deployed staging platform (2026-12-16): the cold boot took 72 s and
 * 211 s, and a Clerk session token lives 60 s by default -- so on every
 * measured cold boot the browser-token rows were skipped as expired and
 * the run exited 3 with the platform healthy (PR #1241 review 15,
 * finding 1).
 *
 * So the lifetime is checked BEFORE the wait, and the operator is told
 * before the wait spends the credential -- a warning after the wait is a
 * warning about a token that is already dead. The window is a BUDGET, not
 * a stop condition: the wait ends the moment the platform answers, so
 * this warns; it never fails the run.
 *
 * Returns one warning per credential whose remaining life is shorter
 * than the wait budget. A credential that outlives the window produces
 * nothing, and so does one that was already expired (the run reports
 * that separately).
 */
export function credentialLifetimeWarnings(
  options,
  nowMs = Date.now(),
  waitWindowMs = DEFAULT_PLATFORM_WAIT_MS,
) {
  const warnings = [];
  for (const key of Object.keys(CREDENTIAL_ENV)) {
    const token = options[key];
    if (!token) continue;
    const expMs = jwtExpiryMs(token);
    // An opaque credential (a machine bearer) has no `exp` claim, so
    // there is no lifetime to compare against the window.
    if (expMs === null) continue;
    const remainingMs = expMs - nowMs;
    // Already expired: the run reports that on its own.
    if (remainingMs <= 0) continue;
    // Outlives the window: the wait cannot spend it.
    if (remainingMs > waitWindowMs) continue;
    warnings.push({
      credential: CREDENTIAL_ENV[key],
      expiresAt: new Date(expMs).toISOString(),
      remainingMs,
      waitWindowMs,
      issuedAtMs: nowMs,
      phase: 'pre-wait',
      note:
        `this credential expires in ${remainingMs}ms, but the platform wait budget is ${waitWindowMs}ms -- ` +
        'if the platform is still booting the wait spends the credential. Start the platform ' +
        'first (--wake-only) and mint the credential after it answers, or mint it right ' +
        'before a run against a platform that is already up.',
    });
  }
  return warnings;
}

/**
 * Build the API-observable matrix rows.
 *
 * Each row is `{ id, ac, expectation, requires, request, check }`. `check`
 * receives the HTTP result and returns `{ pass, detail }`. `requires` names a
 * credential that, when absent, turns the row into a recorded skip rather
 * than a failure -- an unprovisioned staging is a fact to report, not a
 * reason to claim the matrix passed.
 */
export function buildRows({
  shellOrigin,
  foreignOrigin,
  bearer,
  forbiddenBearer,
  serviceBearer,
}) {
  const readHeaders = { Accept: 'application/json' };
  const rows = [];

  rows.push({
    id: 'signed_out_read_is_401_json',
    ac: 'AC1',
    expectation:
      'A signed-out read is 401 AUTH_REQUIRED JSON -- not an HTML redirect, and not data.',
    request: { method: 'GET', path: READ_PATH, headers: { ...readHeaders } },
    check: (res) => {
      const problems = [];
      if (res.status !== 401) problems.push(`status ${res.status} (expected 401)`);
      const contentType = String(res.headers['content-type'] || '');
      if (!contentType.includes('application/json')) {
        problems.push(`content-type ${contentType || '(none)'} (expected application/json)`);
      }
      const code = errorCode(res.json);
      if (code !== 'AUTH_REQUIRED') {
        problems.push(`error.code ${JSON.stringify(code)} (expected AUTH_REQUIRED)`);
      }
      if (hasItemsPayload(res.json)) {
        problems.push('response carries an items payload before authorization');
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? `401 ${code} (JSON)` : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'legacy_cookie_is_not_a_credential',
    ac: 'AC1',
    expectation:
      'The legacy tasks_api_session cookie is not a scheduler credential -- a request carrying it is still 401.',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Cookie: 'tasks_api_session=not-a-real-session' },
    },
    check: (res) => {
      const problems = [];
      if (res.status !== 401) problems.push(`status ${res.status} (expected 401)`);
      const code = errorCode(res.json);
      if (code !== 'AUTH_REQUIRED') {
        problems.push(`error.code ${JSON.stringify(code)} (expected AUTH_REQUIRED)`);
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? `401 ${code} with a legacy cookie present` : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'malformed_bearer_is_401',
    ac: 'AC1',
    expectation: 'A malformed bearer is 401 AUTH_REQUIRED, not 500 and not a data response.',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Authorization: 'Bearer not-a-jwt' },
    },
    check: (res) => {
      const problems = [];
      if (res.status !== 401) problems.push(`status ${res.status} (expected 401)`);
      const code = errorCode(res.json);
      if (code !== 'AUTH_REQUIRED') {
        problems.push(`error.code ${JSON.stringify(code)} (expected AUTH_REQUIRED)`);
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? `401 ${code}` : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'forbidden_subject_is_403',
    ac: 'AC3',
    expectation:
      'A valid Clerk identity that is not on the allow-list gets 403 AUTH_FORBIDDEN with no item payload.',
    requires: 'forbiddenBearer',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Authorization: `Bearer ${forbiddenBearer}` },
    },
    check: (res) => {
      const problems = [];
      if (res.status !== 403) problems.push(`status ${res.status} (expected 403)`);
      const code = errorCode(res.json);
      if (code !== 'AUTH_FORBIDDEN') {
        problems.push(`error.code ${JSON.stringify(code)} (expected AUTH_FORBIDDEN)`);
      }
      if (hasItemsPayload(res.json)) {
        problems.push('response carries an items payload for a forbidden subject');
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? `403 ${code}` : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'authorized_read_is_200',
    ac: 'AC2',
    expectation: 'An allow-listed Clerk identity reads the scheduler surface with 200 JSON.',
    requires: 'bearer',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Authorization: `Bearer ${bearer}` },
    },
    check: (res) => {
      const problems = [];
      if (res.status !== 200) problems.push(`status ${res.status} (expected 200)`);
      const contentType = String(res.headers['content-type'] || '');
      if (!contentType.includes('application/json')) {
        problems.push(`content-type ${contentType || '(none)'} (expected application/json)`);
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? '200 JSON' : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'cors_preflight_allows_shell_origin',
    ac: 'AC4',
    expectation:
      'A preflight from the exact Mission Control origin is answered 204 with that origin echoed back and Authorization allowed.',
    request: {
      method: 'OPTIONS',
      path: READ_PATH,
      headers: {
        Origin: shellOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    },
    check: (res) => {
      const problems = [];
      if (res.status < 200 || res.status > 299) {
        problems.push(`status ${res.status} (expected 2xx)`);
      }
      const allowOrigin = allowOriginHeader(res);
      if (allowOrigin !== shellOrigin) {
        problems.push(`access-control-allow-origin ${JSON.stringify(allowOrigin)} (expected ${JSON.stringify(shellOrigin)})`);
      }
      if (!allowHeadersHeader(res).toLowerCase().includes('authorization')) {
        problems.push(
          `access-control-allow-headers ${JSON.stringify(allowHeadersHeader(res))} does not allow authorization`,
        );
      }
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? `204 with exact-origin allow` : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'cors_preflight_refuses_foreign_origin',
    ac: 'AC4',
    expectation: 'A preflight from a foreign origin is not echoed back, so the browser blocks it.',
    request: {
      method: 'OPTIONS',
      path: READ_PATH,
      headers: {
        Origin: foreignOrigin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    },
    check: (res) => {
      const allowOrigin = allowOriginHeader(res);
      const problems = [];
      if (allowOrigin === foreignOrigin) {
        problems.push(`access-control-allow-origin echoes the foreign origin ${foreignOrigin}`);
      }
      return {
        pass: problems.length === 0,
        detail:
          problems.length === 0
            ? `foreign origin not echoed (allow-origin: ${allowOrigin ?? '(none)'})`
            : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'cors_get_from_foreign_origin_has_no_allow_origin',
    ac: 'AC4',
    expectation:
      'A cross-origin GET from a foreign origin carries no allow-origin header, so the browser withholds the response.',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Origin: foreignOrigin },
    },
    check: (res) => {
      const allowOrigin = allowOriginHeader(res);
      const problems = [];
      if (allowOrigin === foreignOrigin) {
        problems.push(`access-control-allow-origin echoes the foreign origin ${foreignOrigin}`);
      }
      return {
        pass: problems.length === 0,
        detail:
          problems.length === 0
            ? `foreign origin not echoed (allow-origin: ${allowOrigin ?? '(none)'})`
            : problems.join('; '),
      };
    },
  });

  rows.push({
    id: 'service_bearer_still_authorized',
    ac: 'AC5',
    expectation:
      'The scheduler service bearer still reads the surface with 200 -- automation is unchanged by the Clerk cutover.',
    requires: 'serviceBearer',
    request: {
      method: 'GET',
      path: READ_PATH,
      headers: { ...readHeaders, Authorization: `Bearer ${serviceBearer}` },
    },
    check: (res) => {
      const problems = [];
      if (res.status !== 200) problems.push(`status ${res.status} (expected 200)`);
      return {
        pass: problems.length === 0,
        detail: problems.length === 0 ? '200 with the service bearer' : problems.join('; '),
      };
    },
  });

  return rows;
}

/** Minimal HTTP client: full header control, no dependency on fetch semantics. */
export function httpRequest(baseUrl, { method, path, headers, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(path, baseUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        method,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Wait for `ms` milliseconds. Injectable so a test can drive the poll loop
 * without paying for it in wall-clock time.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * ONE liveness observation: a single request, no waiting.
 *
 * The waiting is the CALLER's job: the wait is a claim about the platform's
 * state over a window of time, and only the caller knows which claim it is
 * making -- a readiness wait at the door, or a point-in-time snapshot at
 * the moment a request failed.
 */
async function observePlatformOnce(options, requestImpl, path, attemptTimeoutMs) {
  const requestTimeoutMs = attemptTimeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    const res = await requestImpl(options.apiBase, {
      method: 'GET',
      path,
      headers: {},
      timeoutMs: requestTimeoutMs,
    });
    const healthy = res.status === 200;
    const scope = res.json?.data?.scope ?? null;
    return {
      status: res.status,
      healthy,
      scope,
      detail: healthy
        ? `the platform answered the liveness probe with HTTP 200${scope ? ` (scope=${scope})` : ''}`
        : `the platform did not answer the liveness probe (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      status: null,
      healthy: false,
      scope: null,
      detail: `the platform did not answer the liveness probe: ${err.message}`,
    };
  }
}

/**
 * A point-in-time snapshot of the platform's liveness. ONE request.
 *
 * Used for the SECOND observation -- the state at the moment a request died
 * -- where a wait would blur the very moment the observation exists to
 * capture.
 */
export async function probePlatformOnce(options, requestImpl = httpRequest) {
  const path = options.platformHealthPath ?? PLATFORM_HEALTH_PATH;
  const observation = await observePlatformOnce(options, requestImpl, path);
  return {
    observedAt: new Date().toISOString(),
    path,
    status: observation.status,
    healthy: observation.healthy,
    scope: observation.scope,
    attempts: 1,
    waitedMs: 0,
    waitWindowMs: 0,
    attemptCap: null,
    waitEndedBy: 'single-request',
    detail: observation.detail,
  };
}

/**
 * The platform's state, in the clause a skip reason ends with.
 *
 * TWO rules, both from PR #1241 review 17:
 *
 *  - A platform that NEVER answered is never described as awake. The
 *    second arm of the skip branch used to say "the platform took 2401ms
 *    to answer ... the platform is awake now" with no `healthy` check
 *    anywhere in it -- so a run whose wait ended on the WINDOW, with the
 *    platform still booting, told the operator a false belief about the
 *    platform and sent them back into the same non-converging loop.
 *  - "The platform is awake NOW" is a claim with a TIMESTAMP, not a
 *    state, so the timestamp travels with the claim. The door
 *    observation can be as old as the run's own latency, and the
 *    platform stops its Machine when it goes idle. The transport-error
 *    path in this same function already honours that: it re-observes
 *    the platform and reports "the platform was observed again at
 *    <observedAt>: answered / did not answer". The expiry path now does
 *    the same.
 */
function platformNote(observation) {
  const observed = `the platform was observed again at ${observation.observedAt}: ${observation.healthy ? 'answered' : 'did not answer'}`;
  return observation.healthy
    ? `${observed}, so the next run will reach this row`
    : `${observed} (${observation.detail}), so the next run needs a live platform as well`;
}

/**
 * Observe the platform's liveness at the moment of the run, WAITING for it
 * to become ready inside a bounded window.
 *
 * "The platform is up" is a claim with a timestamp, not a state: the deploy
 * workflow stops every platform Machine when its window ends, and a
 * hand-started machine has been observed stopping minutes later. A deploy
 * cannot grant "one machine running for the operator run" -- so the
 * precondition is CHECKED here, at the moment of the run, and the
 * observation is recorded in the evidence file.
 *
 * The platform stops its Machine when it is idle, so the FIRST request to a
 * stopped platform IS the wake-up request -- and it answers 502 while the
 * machine boots. One probe therefore throws away the wake-up it just
 * caused: every row is skipped, the run exits 3, and the operator has to
 * run it again. So the probe polls for a bounded window, and the wait is
 * recorded in the evidence file.
 *
 * A platform that does not answer is not a contract violation: the rows
 * never reached the API, so they are skipped (see `runMatrix`). The wait
 * fails CLOSED: a platform that is still not ready when the window ends is
 * `healthy: false`, exactly as before, so the run stays INCOMPLETE
 * (exit 3) rather than passing.
 *
 * The wait has TWO bounds, and the evidence says which one ended it:
 *
 *  - the WINDOW (`--platform-wait-ms`), a wall-clock budget. A probe
 *    request may not outlive the window, so the total wait is at most
 *    `waitWindowMs` -- not `waitWindowMs + timeoutMs` (PR #1241 review
 *    11: the operator's worst case was ~70s against a 60s window).
 *  - the ATTEMPT CAP (`--platform-max-attempts`), a request budget. The
 *    window is a deadline, not a licence to ask thousands of times.
 */
export async function probePlatform(options, requestImpl = httpRequest, sleepImpl = sleep) {
  const path = options.platformHealthPath ?? PLATFORM_HEALTH_PATH;
  const waitWindowMs = options.platformWaitMs ?? DEFAULT_PLATFORM_WAIT_MS;
  const pollIntervalMs = options.platformPollIntervalMs ?? DEFAULT_PLATFORM_POLL_INTERVAL_MS;
  const attemptCap = options.platformMaxAttempts ?? DEFAULT_PLATFORM_MAX_ATTEMPTS;
  const requestTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();
  let attempts = 0;
  let observation = null;
  let waitEndedBy = 'ready';
  for (;;) {
    // The window is a DEADLINE: once it has passed, no further request
    // goes out. The FIRST observation always happens -- it is the door
    // observation, not a wait, and a window of 0 still means "look once".
    const elapsedBeforeAttempt = Date.now() - startedAt;
    if (attempts > 0 && elapsedBeforeAttempt >= waitWindowMs) {
      waitEndedBy = 'window';
      break;
    }
    attempts += 1;
    // The window is a wall-clock budget: an attempt may not outlive it,
    // so the wait ends at the window rather than at the window plus one
    // more request timeout. A window that has ALREADY expired still gets
    // one observation at the full timeout -- that is the door
    // observation, not a wait.
    const remainingMs = waitWindowMs - (Date.now() - startedAt);
    const attemptTimeoutMs =
      remainingMs > 0 ? Math.min(requestTimeoutMs, remainingMs) : requestTimeoutMs;
    observation = await observePlatformOnce(options, requestImpl, path, attemptTimeoutMs);
    if (observation.healthy) {
      waitEndedBy = 'ready';
      break;
    }
    // The request budget: the client stops asking, and says so.
    if (attempts >= attemptCap) {
      waitEndedBy = 'attempt-cap';
      break;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed >= waitWindowMs) {
      waitEndedBy = 'window';
      break;
    }
    await sleepImpl(Math.min(pollIntervalMs, waitWindowMs - elapsed));
  }
  const waitedMs = Date.now() - startedAt;
  // The detail is the OPERATOR-facing line -- `PLATFORM DOWN <detail>` is
  // the headline the operator reads to decide whether the platform is slow
  // or dead -- so it must name the bound that ACTUALLY ended the wait.
  //
  // When the attempt cap ends the wait, the window was never covered: the
  // wait stopped early because the client ran out of budget, and naming
  // the window there claims a bound the wait never reached (PR #1241
  // review 12: the string said 60000ms, the wait covered 1.9s). The
  // window and the cap are BOTH in the evidence file, so the string only
  // has to be TRUE: it names the attempt budget, and the elapsed time.
  const notReadyDetail =
    waitEndedBy === 'attempt-cap'
      ? `${observation.detail} -- it did not become ready in ${attempts} attempt(s) (${waitedMs}ms waited); the attempt cap (${attemptCap}) was reached`
      : `${observation.detail} -- it did not become ready within ${waitWindowMs}ms (${attempts} attempt(s), ${waitedMs}ms waited)`;
  return {
    observedAt: new Date().toISOString(),
    path,
    status: observation.status,
    healthy: observation.healthy,
    scope: observation.scope,
    attempts,
    waitedMs,
    waitWindowMs,
    attemptCap,
    waitEndedBy,
    detail: observation.healthy
      ? observation.detail
      : notReadyDetail,
  };
}

/**
 * Run the matrix. Returns one record per row plus a summary.
 * A row whose credential was not supplied is `skipped`, never `pass`.
 */
/**
 * Wake the platform and stop there.
 *
 * The credential's lifetime is the other half of the cold-boot problem:
 * the operator supplies the browser token BEFORE the run, so a wait that
 * covers a cold boot (72 s and 211 s measured) spends a token that lives
 * 60 s. The runner cannot re-mint it -- the credentials come from the
 * environment, at start-up. So the wait has to happen in a run of its
 * own: wake the platform, THEN mint, THEN run the matrix against a warm
 * platform (PR #1241 review 15, finding 1, option (c)).
 *
 * This mode runs NO rows and writes NO evidence file: a wake-only run
 * tests nothing, so it must never be mistaken for the AC4 evidence. The
 * exit code says what happened -- 0 when the platform answered, 3 when
 * the window ended without an answer (the platform is still booting or
 * unreachable; not a contract violation).
 */
export async function runWakeOnly(options, requestImpl = httpRequest) {
  const observation = await probePlatform(options, requestImpl);
  return {
    observation,
    healthy: observation.healthy,
    exitCode: observation.healthy ? 0 : 3,
  };
}

export async function runMatrix(options, requestImpl = httpRequest) {
  const rows = buildRows(options);
  const results = [];
  const warnings = [];
  const startedAt = Date.now();
  // The platform's state AGAIN, observed at the moment of a transport
  // failure. Null until a request fails.
  let platformObservationAfterFailure = null;
  // The platform's state AGAIN, observed at the moment a row was skipped
  // because its credential was dead. Null until a row is skipped for
  // expiry -- the same shape as the transport-error observation above,
  // because a skip reason that talks about the platform needs a
  // FRESH observation to talk about (PR #1241 review 17).
  let platformObservationAfterSkip = null;

  // The credential's lifetime is checked BEFORE the wait, because the
  // wait happens inside the credential's life: the operator supplies the
  // browser token before the run, so a cold boot can spend it. The
  // operator is told BEFORE the wait, not after (PR #1241 review 15,
  // finding 1). The window is a budget, so this warns; it never fails
  // the run.
  const waitWindowMs = options.platformWaitMs ?? DEFAULT_PLATFORM_WAIT_MS;
  warnings.push(...credentialLifetimeWarnings(options, Date.now(), waitWindowMs));

  // The platform's liveness is observed FIRST, at the moment of the run,
  // because the matrix cannot be evidence of anything if the platform does
  // not answer: the deploy stops every platform Machine when its window
  // ends, and a hand-started machine has been observed stopping minutes
  // later. The observation goes into the evidence file either way.
  const platformObservation = await probePlatform(options, requestImpl);

  // A credential that was already expired when the request went out did not
  // test the API at all, so its row is SKIPPED with a reason -- never a
  // failure. Reading `exp` does not verify the token (the API does that); it
  // only tells us whether the credential could still have been valid.
  const expiry = new Map();
  for (const key of Object.keys(CREDENTIAL_ENV)) {
    const expMs = jwtExpiryMs(options[key]);
    if (expMs === null) continue;
    expiry.set(key, expMs);
    if (expMs <= startedAt) {
      warnings.push({
        credential: CREDENTIAL_ENV[key],
        expiresAt: new Date(expMs).toISOString(),
        note: 'the supplied credential was already expired when the run started; rows that need it are skipped, not failed',
      });
    }
  }

  for (const row of rows) {
    const key = row.requires;
    const credential = key ? options[key] : undefined;
    if (key && !credential) {
      results.push({
        id: row.id,
        ac: row.ac,
        status: 'skipped',
        expectation: row.expectation,
        detail: `no credential supplied (${CREDENTIAL_ENV[key]})`,
      });
      continue;
    }
    const expMs = key ? expiry.get(key) : undefined;
    const sentAt = Date.now();
    if (expMs !== undefined && expMs <= sentAt) {
      // THREE different facts, and the operator needs the right one:
      // the credential was ALREADY dead when the run started, the
      // platform wait SPENT it, or it died BETWEEN rows -- while the run
      // was in progress. The ADVICE differs in each case, so the
      // sentence must differ too: "mint it right before the run" is
      // exactly what the operator ALREADY did when the credential died
      // between rows, so that advice does not converge (PR #1241 review
      // 16, finding 1).
      const expiredBeforeRun = expMs <= startedAt;
      const spentByTheWait =
        !expiredBeforeRun && expMs <= startedAt + platformObservation.waitedMs;
      const expiredAt = new Date(expMs).toISOString();
      const env = CREDENTIAL_ENV[key];
      let detail;
      if (expiredBeforeRun) {
        detail = `credential expired at ${expiredAt} (${env}); this row was not tested -- it was already expired when the run started. Mint it right before the run.`;
      } else if (spentByTheWait) {
        // The wait SPENT the credential. Whether the platform ANSWERED is
        // a SEPARATE fact, and the old sentence asserted it without
        // checking: "the platform took 2401ms to answer ... the platform
        // is awake now" was printed on a run whose platform never
        // answered at all (PR #1241 review 17, finding). The parenthetical
        // can only claim the WAIT's length; whether the platform answered
        // is what the re-observation says.
        if (!platformObservationAfterSkip) {
          platformObservationAfterSkip = await probePlatformOnce(options, requestImpl);
        }
        detail = `credential expired at ${expiredAt} (${env}); this row was not tested -- the platform wait spent it (the wait took ${platformObservation.waitedMs}ms). Mint the credential after the platform answers and run again; ${platformNote(platformObservationAfterSkip)}.`;
      } else {
        // Alive when the run started, dead before this row was sent: it
        // died WHILE THE RUN WAS IN PROGRESS. The way out is a fresh
        // credential and another run, not a different minting habit --
        // and the platform's state is named, because "the platform is
        // awake" is a claim with a timestamp, not a state.
        if (!platformObservationAfterSkip) {
          platformObservationAfterSkip = await probePlatformOnce(options, requestImpl);
        }
        detail = `credential expired at ${expiredAt} (${env}); this row was not tested -- it was alive when the run started and expired before this row was sent (it died between rows). Mint it again and re-run; ${platformNote(platformObservationAfterSkip)}.`;
      }
      results.push({
        id: row.id,
        ac: row.ac,
        status: 'skipped',
        expectation: row.expectation,
        detail,
      });
      continue;
    }
    if (!platformObservation.healthy) {
      // The platform did not answer, so this row never reached the API. It
      // is SKIPPED, never a failure: a failure verdict would blame the
      // contract for a deployment state (the same rule an expired
      // credential follows).
      results.push({
        id: row.id,
        ac: row.ac,
        status: 'skipped',
        expectation: row.expectation,
        detail: `not tested -- ${platformObservation.detail} at ${platformObservation.observedAt}`,
      });
      continue;
    }
    try {
      const res = await requestImpl(options.apiBase, {
        ...row.request,
        timeoutMs: options.timeoutMs,
      });
      const verdict = row.check(res);
      const answeredAt = Date.now();
      // A credential that expired WHILE the request was in flight may still
      // be the reason for a 401, so say so rather than asserting the API is
      // wrong. It stays a failure -- the row was genuinely tested -- but the
      // detail carries the ambiguity instead of hiding it.
      const expiredInFlight = expMs !== undefined && expMs <= answeredAt && !verdict.pass;
      results.push({
        id: row.id,
        ac: row.ac,
        status: verdict.pass ? 'pass' : 'fail',
        expectation: row.expectation,
        httpStatus: res.status,
        detail: expiredInFlight
          ? `${verdict.detail} (the ${CREDENTIAL_ENV[key]} credential expired during this request; a 401 here may be expiry rather than a contract violation)`
          : verdict.detail,
      });
    } catch (err) {
      // A TRANSPORT error is not a contract violation: the request never
      // reached the API, so this row was never TESTED. The rule an expired
      // credential follows, and the rule an unreachable platform follows,
      // applies here too: the row is SKIPPED, so the run is INCOMPLETE
      // (exit 3) instead of reporting a broken contract.
      //
      // The platform can stop underneath a run -- the deploy's cleanup
      // stops every Machine, and a hand-started one has been observed
      // stopping minutes later -- so a run that raced that must not say
      // "the contract is broken". The platform is observed AGAIN here, so
      // the evidence carries the state the run actually ran against and
      // not only the state at the door.
      if (!platformObservationAfterFailure) {
        platformObservationAfterFailure = await probePlatformOnce(options, requestImpl);
      }
      results.push({
        id: row.id,
        ac: row.ac,
        status: 'skipped',
        expectation: row.expectation,
        detail: `request error: ${err.message} -- this row was not tested, so it is not a contract failure (the platform was observed again at ${platformObservationAfterFailure.observedAt}: ${platformObservationAfterFailure.healthy ? 'answered' : 'did not answer'})`,
      });
    }
  }

  const finishedAt = Date.now();
  for (const [key, expMs] of expiry) {
    if (expMs > startedAt && expMs <= finishedAt) {
      warnings.push({
        credential: CREDENTIAL_ENV[key],
        expiresAt: new Date(expMs).toISOString(),
        note: 'the supplied credential expired during the run; rows after that point are not evidence',
      });
    }
  }

  const summary = {
    total: results.length,
    pass: results.filter((r) => r.status === 'pass').length,
    fail: results.filter((r) => r.status === 'fail').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    // `complete` is the run-level verdict, not the row-level one. A row
    // that was skipped never tested the API, so a run with skipped rows
    // has not demonstrated the whole contract -- whatever the row counts
    // say. The exit code reads this, and the evidence file carries it.
    complete: results.every((r) => r.status !== 'skipped'),
  };
  return {
    results,
    summary,
    warnings,
    platformObservation,
    platformObservationAfterFailure,
    platformObservationAfterSkip,
  };
}

/**
 * Build the evidence file. Exported so the shape it writes is testable
 * without shelling out to the CLI.
 */
export function buildEvidence({
  options,
  results,
  summary,
  warnings,
  platformObservation,
  platformObservationAfterFailure = null,
  platformObservationAfterSkip = null,
}) {
  return {
    generatedAt: new Date().toISOString(),
    apiBase: options.apiBase,
    shellOrigin: options.shellOrigin,
    foreignOrigin: options.foreignOrigin,
    note: 'Credentials are never recorded in this file.',
    rows: results,
    // The platform's state at the moment of the run, with its timestamp.
    // "The platform is up" is a claim with a timestamp, not a state.
    platformObservation,
    // The platform's state AGAIN, observed at the moment a request died of
    // a transport error. A run that raced a platform going away carries
    // both observations, so the evidence shows the state at the door AND
    // the state at the failure. Null when no request failed.
    platformObservationAfterFailure,
    // The platform's state AGAIN, observed at the moment a row was
    // skipped because its credential was dead. A skip reason that talks
    // about the platform needs a FRESH observation, not the one at the
    // door -- the door observation can be as old as the run's own latency,
    // and the platform stops its Machine when it goes idle. Null when no
    // row was skipped for expiry.
    platformObservationAfterSkip,
    manualBrowserRows: MANUAL_BROWSER_ROWS,
    credentialWarnings: warnings,
    // Top-level, greppable: `complete: false` means the run did not test
    // every row, whatever the counts in `summary` say. The AC4 sign-off
    // must not accept a run whose evidence says it was incomplete.
    complete: summary.complete,
    summary,
  };
}

/**
 * The run-level exit code.
 *
 * A run that skipped a row is an INCOMPLETE run, not a passing one: the
 * two rows that carry AC2 and AC3 (the browser-auth contract this change
 * exists to deliver) are exactly the rows that go skipped when the
 * operator's session token has expired, and "the token was stale" is not
 * evidence that the contract holds. A distinct non-zero code keeps that
 * visible to a shell or a gate, and a failure still outranks it.
 */
export function exitCodeFor(summary) {
  if (summary.fail > 0) return 1;
  if (!summary.complete) return 3;
  return 0;
}

export function parseArgs(argv) {
  const options = {
    apiBase: undefined,
    shellOrigin: undefined,
    foreignOrigin: DEFAULT_FOREIGN_ORIGIN,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    platformWaitMs: DEFAULT_PLATFORM_WAIT_MS,
    platformPollIntervalMs: DEFAULT_PLATFORM_POLL_INTERVAL_MS,
    platformMaxAttempts: DEFAULT_PLATFORM_MAX_ATTEMPTS,
    out: undefined,
    wakeOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      i += 1;
      return value;
    };
    switch (arg) {
      case '--api-base':
        options.apiBase = next();
        break;
      case '--shell-origin':
        options.shellOrigin = next();
        break;
      case '--foreign-origin':
        options.foreignOrigin = next();
        break;
      case '--timeout-ms':
        options.timeoutMs = Number(next());
        break;
      case '--platform-wait-ms':
        options.platformWaitMs = Number(next());
        break;
      case '--platform-poll-interval-ms':
        options.platformPollIntervalMs = Number(next());
        break;
      case '--platform-max-attempts':
        options.platformMaxAttempts = Number(next());
        break;
      case '--out':
        options.out = next();
        break;
      case '--wake-only':
        options.wakeOnly = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export function usage() {
  return [
    'Usage: node scripts/ops/content-scheduler-staging-matrix.mjs \\',
    '         --api-base <scheduler api url> --shell-origin <mission control origin> [--out <file>]',
    '         [--platform-wait-ms <ms>] [--platform-poll-interval-ms <ms>]',
    '         [--platform-max-attempts <n>]',
    '',
    'Credentials (environment only; never written to the evidence file):',
    `  ${CREDENTIAL_ENV.bearer}            allow-listed Clerk JWT`,
    `  ${CREDENTIAL_ENV.forbiddenBearer}   valid Clerk JWT, subject not allow-listed`,
    `  ${CREDENTIAL_ENV.serviceBearer}     scheduler service bearer`,
    '',
    'A credential that is expired when its row is sent skips that row',
    '(skipped, never a failure), and the reason says WHICH of the three',
    'happened: already expired when the run started, spent by the platform',
    'wait, or expired while the rows were running. A Clerk session token',
    'is short-lived -- mint it immediately before the run.',
    '',
    'When the reason mentions the platform, it is a FRESH observation of it:',
    'a platform that never answered is never described as awake, and the',
    'observation carries its own timestamp.',
    '',
    'The platform liveness is observed before the rows, and recorded in the',
    'evidence file. The probe WAITS for a bounded window (--platform-wait-ms,',
    'default 300000) because the platform stops its Machine when it is idle:',
    'the first request is the wake-up request, and it answers 502 while the',
    'machine boots. The default window covers a COLD boot -- measured at',
    '72 s and 211 s from the wake-up to the API answering on 2026-12-16 --',
    'so it does not expire while the platform is still coming up.',
    '',
    'The wait ends at whichever bound comes first:',
    '  --platform-wait-ms        the wall-clock window (default 300000). A',
    '                            probe request cannot outlive the window, so',
    '                            the wait is at most this long.',
    '  --platform-max-attempts   the request budget (default 200). The window',
    '                            is a deadline, not a licence to ask',
    '                            thousands of times.',
    '  --platform-poll-interval-ms  the gap between attempts (default 2000,',
    '                            minimum 100 -- asking faster turns a',
    '                            readiness wait into a load test against a',
    '                            machine that is still booting).',
    '  --wake-only                wake the platform and stop: wait for it to',
    '                            answer, report, and exit. It runs no rows',
    '                            and writes no evidence file, so it can',
    '                            never be mistaken for the AC4 evidence.',
    '',
    'A SHORT-LIVED credential and a long wait do not fit. The credential is',
    'supplied before the run and the wait happens inside it, so a cold boot',
    'can spend it: the cold boot was measured at 72 s and 211 s, and a',
    'Clerk session token lives 60 s by default. The runner checks the',
    'credential BEFORE the wait and says so, and --wake-only lets the',
    'operator wake the platform first and mint the token after it answers.',
    '',
    'The evidence file records the attempts, the cap and which bound ended',
    'the wait. A platform that is still not ready when the wait ends makes',
    'the run INCOMPLETE (exit 3), never a failure -- the rows never reached',
    'the API.',
    '',
    'A request that dies of a TRANSPORT error is the same thing: the row was',
    'never tested, so it is skipped, not failed. The platform is observed',
    'again at the moment of the failure and that second observation is in',
    'the evidence file too.',
    '',
    'Exit codes:',
    '  0  every row ran and passed (a complete run)',
    '  1  at least one row failed',
    '  3  incomplete -- at least one row was skipped, so the run did NOT test',
    '     the whole contract. A skipped row is not a passing row.',
    '  2  usage error',
  ].join('\n');
}

/**
 * Validate the parsed options. Returns the first error message, or null.
 *
 * The poll interval has a FLOOR here, at the CLI boundary: a readiness
 * wait that asks faster than 10x/second is a load test against a machine
 * that is still booting. The function-level bound is the attempt cap in
 * `probePlatform`, which applies however the options were set.
 */
export function validateOptions(options) {
  if (!options.apiBase) {
    return '--api-base is required';
  }
  // A wake-only run runs no rows, so it needs no origin.
  if (!options.wakeOnly && !options.shellOrigin) {
    return '--shell-origin is required';
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return '--timeout-ms must be a positive number';
  }
  if (!Number.isFinite(options.platformWaitMs) || options.platformWaitMs < 0) {
    return '--platform-wait-ms must be a non-negative number';
  }
  if (
    !Number.isFinite(options.platformPollIntervalMs) ||
    options.platformPollIntervalMs < MIN_PLATFORM_POLL_INTERVAL_MS
  ) {
    return `--platform-poll-interval-ms must be at least ${MIN_PLATFORM_POLL_INTERVAL_MS}ms`;
  }
  if (!Number.isInteger(options.platformMaxAttempts) || options.platformMaxAttempts < 1) {
    return '--platform-max-attempts must be a positive integer';
  }
  return null;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const optionError = validateOptions(options);
  if (optionError) {
    console.error(usage());
    console.error(`\nerror: ${optionError}`);
    return 2;
  }

  // The wake-only mode runs BEFORE the credentials are read: it needs
  // none. It waits for the platform and stops, so the operator can mint
  // the browser token AFTER the platform answers -- the only way a cold
  // boot and a 60 s token can both fit in one operator session.
  if (options.wakeOnly) {
    const { observation, exitCode } = await runWakeOnly({
      apiBase: options.apiBase,
      timeoutMs: options.timeoutMs,
      platformWaitMs: options.platformWaitMs,
      platformPollIntervalMs: options.platformPollIntervalMs,
      platformMaxAttempts: options.platformMaxAttempts,
    });
    console.log(
      `${observation.healthy ? 'PLATFORM UP  ' : 'PLATFORM DOWN'} ${observation.detail} at ${observation.observedAt}`,
    );
    if (observation.healthy) {
      console.log(
        'The platform is awake. Mint the browser tokens NOW and run the matrix: the wait will end in seconds.',
      );
    } else {
      console.log(
        'The platform did not answer inside the window -- it is still booting or unreachable. No rows were tested.',
      );
    }
    console.log('No evidence file written: this run tested no rows, so it is not AC4 evidence.');
    return exitCode;
  }

  const credentials = {
    bearer: process.env[CREDENTIAL_ENV.bearer],
    forbiddenBearer: process.env[CREDENTIAL_ENV.forbiddenBearer],
    serviceBearer: process.env[CREDENTIAL_ENV.serviceBearer],
  };

  const {
    results,
    summary,
    warnings,
    platformObservation,
    platformObservationAfterFailure,
    platformObservationAfterSkip,
  } = await runMatrix({
      apiBase: options.apiBase,
      shellOrigin: options.shellOrigin,
      foreignOrigin: options.foreignOrigin,
      timeoutMs: options.timeoutMs,
      platformWaitMs: options.platformWaitMs,
      platformPollIntervalMs: options.platformPollIntervalMs,
      platformMaxAttempts: options.platformMaxAttempts,
      ...credentials,
    });

  const evidence = buildEvidence({
    options,
    results,
    summary,
    warnings,
    platformObservation,
    platformObservationAfterFailure,
    platformObservationAfterSkip,
  });

  console.log(
    `${platformObservation.healthy ? 'PLATFORM UP  ' : 'PLATFORM DOWN'} ${platformObservation.detail} at ${platformObservation.observedAt}`,
  );
  if (platformObservationAfterFailure) {
    console.log(
      `PLATFORM AT FAILURE  ${platformObservationAfterFailure.detail} at ${platformObservationAfterFailure.observedAt}`,
    );
  }
  if (platformObservationAfterSkip) {
    console.log(
      `PLATFORM AT SKIP  ${platformObservationAfterSkip.detail} at ${platformObservationAfterSkip.observedAt}`,
    );
  }
  for (const row of results) {
    const mark = row.status === 'pass' ? 'PASS' : row.status === 'fail' ? 'FAIL' : 'SKIP';
    const status = row.httpStatus ? ` [HTTP ${row.httpStatus}]` : '';
    console.log(`${mark}  ${row.id} (${row.ac})${status} -- ${row.detail}`);
  }
  console.log(
    `\n${summary.pass} passed, ${summary.fail} failed, ${summary.skipped} skipped, ${summary.total} total`,
  );
  if (!summary.complete) {
    console.log(
      `INCOMPLETE  ${summary.skipped} row(s) were skipped -- this run did not test them, so it is NOT a passing run.`,
    );
  }
  console.log(
    `${MANUAL_BROWSER_ROWS.length} browser rows are manual -- record them in the evidence file or the task comment.`,
  );
  for (const warning of warnings) {
    console.log(
      `WARN  ${warning.credential} expires at ${warning.expiresAt} -- ${warning.note}`,
    );
  }

  if (options.out) {
    await mkdir(dirname(options.out), { recursive: true });
    await writeFile(options.out, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    console.log(`evidence written to ${options.out}`);
  }

  return exitCodeFor(summary);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`error: ${err.message}`);
      process.exitCode = 2;
    });
}
