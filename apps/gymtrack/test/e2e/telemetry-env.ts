/**
 * Shared constants for the browser-telemetry e2e suite.
 *
 * Kept in its own module so `playwright.config.ts` (which starts the dev
 * server with the same build-time environment the spec asserts against) and
 * the spec itself cannot drift apart.
 */

/**
 * Synthetic commit sha used as the build-time release identifier.
 *
 * The point is to exercise the *production* resolution path: a Vercel build
 * exposes `VERCEL_GIT_COMMIT_SHA`, `vite.config.js` allow-lists exactly that
 * variable name in `envPrefix`, and the telemetry module reads it when no
 * explicit `VITE_RELEASE_TAG` is set. Asserting on this value in the browser
 * proves the whole chain end to end.
 *
 * It is deliberately not a real commit — nothing depends on it resolving in
 * a git repository.
 */
const DEFAULT_E2E_COMMIT_SHA = 'e2e00000000000000000000000000000000000000';

/**
 * A SHA-like shape: hex only, 7-64 characters.
 *
 * `GT_TELEMETRY_E2E_SHA` is interpolated into the dev-server command in
 * `playwright.config.ts`, so a value carrying a shell metacharacter could
 * alter that command. Only a SHA-like hex string is accepted; anything else
 * is a configuration error and fails the suite before the server starts.
 */
const SHA_LIKE = /^[0-9a-f]{7,64}$/i;

/**
 * Resolve the build-time release identifier for the e2e run.
 *
 * Throws on a value that is not SHA-like, rather than sanitising it: a
 * typo'd or injected value is a configuration bug, and silently rewriting it
 * would make the release assertion in the spec prove nothing.
 */
export function resolveTelemetryE2eCommitSha(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_E2E_COMMIT_SHA;
  if (!SHA_LIKE.test(value)) {
    throw new Error(
      'GT_TELEMETRY_E2E_SHA must be a SHA-like hex string (7-64 hex characters); got ' +
        JSON.stringify(value.slice(0, 32)),
    );
  }
  return value;
}

export const TELEMETRY_E2E_COMMIT_SHA = resolveTelemetryE2eCommitSha(
  process.env.GT_TELEMETRY_E2E_SHA
);

/**
 * Dummy relay token. The relay endpoint is intercepted by the test, so no
 * event ever leaves the machine; this value only has to be non-empty for the
 * browser bundle to attempt a send.
 */
export const TELEMETRY_E2E_RELAY_TOKEN = 'e2e-relay-token';

/**
 * The relay URL the browser build under test must target.
 *
 * `VITE_TELEMETRY_RELAY_URL` is the production cutover variable: once the
 * browser telemetry relay moves to Fly, the browser posts to the Fly origin
 * instead of the same-origin `/api/telemetry`. This suite points that
 * variable at a **path on the local dev server**, so the assertion in
 * `telemetry-real-app.spec.ts` can prove the browser honours the variable
 * (and does not fall back to a hard-coded same-origin path) while every
 * request is still intercepted by Playwright and never leaves the machine.
 *
 * The value is interpolated into the dev-server command in
 * `playwright.real-app.config.ts`, so it is validated against a strict
 * allow-list shape rather than sanitised: only an http URL on the local
 * dev-server host with a shell-safe path is accepted. A typo or an
 * injection attempt is a configuration error and fails the suite before the
 * server starts.
 */
const LOCAL_RELAY_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):5179\//;
const SHELL_SAFE_PATH = /^[A-Za-z0-9._:\/-]+$/;

const DEFAULT_E2E_RELAY_URL = 'http://127.0.0.1:5179/fly-relay/api/telemetry';

export function resolveTelemetryE2eRelayUrl(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_E2E_RELAY_URL;
  if (!LOCAL_RELAY_ORIGIN.test(value) || !SHELL_SAFE_PATH.test(value)) {
    throw new Error(
      'GT_TELEMETRY_E2E_RELAY_URL must be an http URL on the local dev server ' +
        '(127.0.0.1:5179 or localhost:5179) with a shell-safe path; got ' +
        JSON.stringify(value.slice(0, 80)),
    );
  }
  return value;
}

export const TELEMETRY_E2E_RELAY_URL = resolveTelemetryE2eRelayUrl(
  process.env.GT_TELEMETRY_E2E_RELAY_URL
);

/** Opt-in gate for the whole suite. */
export const TELEMETRY_E2E_ENABLED = process.env.GT_TELEMETRY_E2E === '1';
