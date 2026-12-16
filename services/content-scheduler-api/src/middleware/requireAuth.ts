// Authentication middleware for the content-scheduler-api user surface.
//
// This module is the Express-facing wrapper around the principal resolver in
// ./authenticate.ts. The resolver owns the credential semantics:
//
//   1. Bearer token matched (constant time) against
//      CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS -> `kind: 'service'`
//   2. Bearer token verified as a Clerk session JWT (exact issuer, exact
//      authorized party, unexpired) and its immutable `sub` resolved
//      through CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS
//      -> `kind: 'clerk_session'`
//   3. Anything else -> 401 AUTH_REQUIRED; a valid Clerk token for a
//      subject outside the allowlist -> 403 AUTH_FORBIDDEN.
//
// The legacy `tasks_api_session` cookie path — cookie parsing, token hashing,
// the cross-schema `tasks_api."ApprovalSession"` read, and the
// `browser_session` principal kind — is gone. The browser credential for
// this service is a bearer token, never a cookie, so there is exactly one
// browser identity source.
//
// On success: `req.user = { actor, kind }` (plus `clerkUserId` for a Clerk
// principal). On failure: 401/403 with a uniform, sanitized error body that
// carries no content, approval, claim, or credential detail.
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md
// Task: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d

import type { NextFunction, Request, Response } from 'express';
import { sendError } from '../lib/http.ts';
import {
  AuthenticationFailure,
  authenticateRequest
} from './authenticate.ts';

export type { SchedulerPrincipal } from './authenticate.ts';

/**
 * Middleware: authenticate the request via a service bearer credential or a
 * Clerk session bearer token. On success sets `req.user`. On failure returns
 * 401 AUTH_REQUIRED or 403 AUTH_FORBIDDEN.
 */
export async function requireAuthenticatedUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    await authenticateRequest(req);
    return next();
  } catch (error) {
    if (error instanceof AuthenticationFailure) {
      return sendError(res, error.status, error.code, error.message);
    }
    return next(error);
  }
}

/**
 * Middleware: resolve the principal when a credential is presented, but do
 * not require one.
 *
 * Used by the auto-post health endpoint, which must answer an
 * UNAUTHENTICATED probe: the stable-hostname verification harness fetches
 * `GET /api/v1/content-scheduler/auto-post/health` with no Authorization
 * header and requires a 2xx (AC5; `docs/cloud/production-blockers.md` lists
 * that exact URL as a staging requirement). The route is mounted ABOVE the
 * browser gate and answers that probe with a liveness-only payload, while an
 * authenticated caller still gets the full diagnostic payload.
 *
 * Contract:
 *   - no Authorization header at all  -> no principal; the request continues
 *     as an anonymous liveness probe
 *   - a valid credential              -> `req.user` is set; the request
 *     continues as an authenticated call
 *   - a credential presented but rejected -> 401 AUTH_REQUIRED /
 *     403 AUTH_FORBIDDEN
 *
 * A presented-but-rejected credential is an authentication FAILURE, not an
 * anonymous request: it must never be answered with the public payload
 * (AC6, fail closed).
 */
export async function optionalAuthenticatedUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (req.headers.authorization === undefined) {
    return next();
  }
  try {
    await authenticateRequest(req);
    return next();
  } catch (error) {
    if (error instanceof AuthenticationFailure) {
      return sendError(res, error.status, error.code, error.message);
    }
    return next(error);
  }
}

/**
 * Build a method-scoped gate. Mirrors tasks-api's gateMutations helper
 * (`services/tasks-api/src/app.ts`); kept inline because it's a one-liner
 * and exposing it from the shared extraction would be premature.
 */
export function methodGate(
  methods: ReadonlySet<string>,
  handler: (req: Request, res: Response, next: NextFunction) => unknown
): (req: Request, res: Response, next: NextFunction) => unknown {
  return (req, res, next) =>
    methods.has(req.method.toUpperCase()) ? handler(req, res, next) : next();
}
