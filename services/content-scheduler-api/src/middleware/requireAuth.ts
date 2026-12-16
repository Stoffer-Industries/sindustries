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
