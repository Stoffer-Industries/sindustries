import { isAllowedExternalSignInOrigin } from './externalSignInTarget.js';

const DESTINATION_KEY = 'gymtrack:clerk-sso-destination';

/**
 * In-memory fallback for the SSO destination.
 *
 * `window.sessionStorage` can throw a `SecurityError` — most commonly on
 * iOS Safari when cookies are blocked (ITP) or in certain private-browsing
 * states. That throw used to escape `rememberClerkSsoDestination()` before
 * the provider's own `try` block, which turned a Google sign-in click into
 * a silent no-op (task 7e7826c5). Every storage access here is therefore
 * guarded, and the destination is mirrored in memory so the current page can
 * still read it back.
 *
 * Documented degradation: when `sessionStorage` is unavailable the
 * destination cannot survive the off-site round trip, so `/sso-callback`
 * falls back to `/workout` (the helper's existing default) instead of the
 * user's requested destination. Losing the destination is far better than a
 * dead button.
 */
let memoryDestination = null;

function safeInternalDestination(value) {
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin === window.location.origin) {
      return `${url.pathname}${url.search}${url.hash}`;
    }
    // A cross-app destination is allowed ONLY for the frontends that share
    // this Clerk instance (task ddd2f57d): the visitor came from the Tasks
    // app or Mission Control, and must land back there rather than in
    // GymTrack. Any other origin is refused.
    if (isAllowedExternalSignInOrigin(url.origin)) return url.toString();
    return '/workout';
  } catch {
    return '/workout';
  }
}

export function rememberClerkSsoDestination(destination) {
  const safe = safeInternalDestination(destination);
  memoryDestination = safe;
  try {
    window.sessionStorage.setItem(DESTINATION_KEY, safe);
  } catch {
    // Storage unavailable — the in-memory copy above is the fallback.
  }
}

export function clearClerkSsoDestination() {
  memoryDestination = null;
  try {
    window.sessionStorage.removeItem(DESTINATION_KEY);
  } catch {
    // Storage unavailable — nothing to clear.
  }
}

/**
 * Put the destination on the same-origin callback URL as a second,
 * stateless fallback for the OAuth round trip.
 *
 * Google leaves GymTrack and comes back through Clerk before Clerk sends the
 * browser to /sso-callback. Normally sessionStorage carries the destination
 * across that trip, but a privacy mode or browser partitioning can make that
 * storage unavailable or empty on return. The callback URL is already part
 * of the signed Clerk flow, so carrying the validated value in its query is
 * more reliable than depending on storage alone. The callback still validates
 * it again before any browser navigation.
 */
export function clerkSsoCallbackUrlFor(destination, origin = window.location.origin) {
  const callback = new URL('/sso-callback', origin);
  callback.searchParams.set('destination', safeInternalDestination(destination));
  return callback.toString();
}

export function consumeClerkSsoDestination(callbackSearch = window.location.search) {
  const callbackDestination = new URLSearchParams(callbackSearch ?? '').get('destination');
  if (callbackDestination) {
    const destination = safeInternalDestination(callbackDestination);
    clearClerkSsoDestination();
    return destination;
  }

  let stored = null;
  try {
    stored = window.sessionStorage.getItem(DESTINATION_KEY);
  } catch {
    stored = null;
  }
  const destination = stored ?? memoryDestination ?? '/workout';
  clearClerkSsoDestination();
  return safeInternalDestination(destination);
}
