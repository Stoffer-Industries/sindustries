/**
 * Cross-app sign-in destination.
 *
 * The Tasks app and Mission Control both send an unauthenticated visitor
 * to THIS page: their `VITE_CLERK_SIGN_IN_URL` points at the GymTrack
 * login screen, because the Clerk instance is hosted on the GymTrack
 * hostname. Clerk appends the page the visitor came from as
 * `redirect_url`, so the visitor can be returned to the app that sent
 * them here instead of being dropped into GymTrack.
 *
 * The destination is CROSS-ORIGIN, so it cannot be trusted on its own: it
 * is honoured only when its origin is one of the Sindustries frontends
 * that share this Clerk instance. Anything else is refused and the
 * visitor stays in GymTrack.
 */

/**
 * The frontends allowed to receive a visitor back after sign-in.
 *
 * These are the apps whose sign-in flows point at this page (task
 * `ddd2f57d`): the Tasks board and the Mission Control shell, in both
 * production and staging.
 */
export const ALLOWED_EXTERNAL_SIGN_IN_ORIGINS = new Set([
  'https://tasks.sindustries.co.nz',
  'https://mission-control.sindustries.co.nz',
  'https://tasks.staging.sindustries.co.nz',
  'https://mission-control.staging.sindustries.co.nz'
]);

/**
 * Is this origin allowed to receive a post-sign-in destination?
 *
 * @param {string} origin
 * @returns {boolean}
 */
export function isAllowedExternalSignInOrigin(origin) {
  return ALLOWED_EXTERNAL_SIGN_IN_ORIGINS.has(String(origin ?? ''));
}

/**
 * The redirect URL Clerk itself is given for a sign-in.
 *
 * Clerk validates the redirect URL against the instance's allowed redirect
 * URLs. A cross-app destination lives on a DIFFERENT origin (the Tasks app
 * or Mission Control), and the sign-in must not depend on that origin
 * being allow-listed in the Clerk dashboard: if it is not, Clerk refuses
 * the sign-in outright and the visitor cannot get back to the app they
 * came from at all.
 *
 * Clerk therefore only ever sees a destination on this origin. The
 * cross-app destination travels separately — in the SSO destination store
 * for the provider round trip, and in the explicit browser navigation for
 * the password flow — and the SSO callback sends the visitor there.
 *
 * @param {string} destination where the visitor wants to end up
 * @param {string} origin this app's origin
 * @returns {string} an absolute URL on this origin
 */
export function clerkRedirectUrlFor(destination, origin = window.location.origin) {
  const fallback = new URL('/workout', origin).toString();
  try {
    const url = new URL(destination, origin);
    if (url.origin === origin) return url.toString();
  } catch {
    return fallback;
  }
  return fallback;
}

/**
 * The query string Clerk actually put the cross-app destination in.
 *
 * `clerk.redirectToSignIn({ redirectUrl })` does not always land on this
 * page with `redirect_url` in the ordinary query string
 * (`location.search`). When Clerk treats the destination as a hash route —
 * which it does for this page in production — it lands on
 * `/login#/?redirect_url=...` instead: the whole query string is inside
 * the hash fragment, and `location.search` is empty. Verified against the
 * live production redirect from Mission Control (2026-12-11): Clerk sent
 * the visitor to exactly that hash-shaped URL, which the ordinary
 * `location.search` read silently missed, leaving the visitor in GymTrack
 * with GymTrack's own sign-up link still showing (task ddd2f57d regressed).
 *
 * Order of preference: an ordinary query string wins when present (it is
 * the simpler, more common shape); otherwise fall back to any `?...` found
 * inside the hash.
 *
 * @param {{ search?: string, hash?: string }} location
 * @returns {string} a query string (possibly empty), without the hash's
 *   leading route segment
 */
export function externalSignInSearchFrom(location) {
  const search = location?.search;
  if (search) return search;
  const hash = location?.hash ?? '';
  const queryIndex = hash.indexOf('?');
  return queryIndex === -1 ? '' : hash.slice(queryIndex);
}

/**
 * Read the cross-app destination Clerk put in the query string.
 *
 * `redirect_url` is attacker-controllable (anyone can link to
 * `/login?redirect_url=…`), so it is validated twice: the origin must be
 * an allow-listed frontend, and the path must be a path rather than a
 * bare host. An untrusted value is refused, which leaves the visitor in
 * GymTrack — the safe default.
 *
 * @param {string} search the query string (e.g. `location.search`)
 * @returns {string|null} the absolute destination, or null when there is
 *   none or it is not allowed
 */
export function readExternalSignInTarget(search) {
  const raw = new URLSearchParams(search ?? '').get('redirect_url');
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw, 'https://gymtrack.sindustries.co.nz');
  } catch {
    return null;
  }
  if (!isAllowedExternalSignInOrigin(url.origin)) return null;
  if (!url.pathname.startsWith('/')) return null;
  return url.toString();
}
