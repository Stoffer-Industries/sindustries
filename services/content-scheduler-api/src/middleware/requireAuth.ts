// Authentication middleware for the content-scheduler-api user surface.
//
// This module is the Express-facing wrapper around the SHARED authenticator
// (@sindustries/service-auth). The authenticator owns the credential
// semantics, and they are the same ones tasks-api uses:
//
//   1. Bearer token matched (constant time) against
//      CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS -> `kind: 'service'`
//   2. Bearer token verified as a Clerk session JWT (exact issuer, exact
//      authorized party, unexpired) and its immutable `sub` resolved
//      through CLERK_AUTHORIZED_USERS -> `kind: 'clerk_session'`
//   3. Anything else -> 401 AUTH_REQUIRED; a valid Clerk token for a
//      subject outside the allowlist -> 403 AUTH_FORBIDDEN.
//
// There is no app-local copy of that logic here: this file is the SERVICE'S
// CONFIG (its own credential store, its own issuer and subject allow-list,
// its own authorized parties, its own 403 wording) and nothing else. The
// AUTHORIZED PARTIES are this service's own CORS allow-list, so the browser
// origin contract and the token `azp` contract are the same list.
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
import {
  AuthenticationFailure,
  createAuthenticator
} from '@sindustries/service-auth';
import { sendError } from '../lib/http.ts';
import { config } from '../config/index.ts';

export type { AuthPrincipal as SchedulerPrincipal } from '@sindustries/service-auth';

/**
 * THIS SERVICE'S CONFIG for the shared authenticator.
 *
 * The credential store stays per-service (a leaked content-scheduler token
 * must not unlock tasks-api), and so do the issuer, the subject allow-list
 * and the 403 wording. The AUTHORIZED PARTIES are the scheduler's own CORS
 * allow-list, which the environment manifest derives from the Mission
 * Control origin: the set of browser origins that may call this API and the
 * set of token `azp` values this API accepts are then the same list, and the
 * boundary is exactly as narrow as the service's own CORS contract.
 */
const authenticator = createAuthenticator({
  serviceCredentials: config.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS ?? '',
  serviceCredentialsName: 'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS',
  clerk: {
    issuer: config.CLERK_ISSUER,
    authorizedUsers: config.CLERK_AUTHORIZED_USERS,
    authorizedParties: config.CORS_ALLOWED_ORIGINS,
    jwtKey: config.CLERK_JWT_KEY,
    secretKey: config.CLERK_SECRET_KEY
  },
  forbiddenMessage: 'This account is not authorized for the Content Scheduler'
});

const { authenticateRequest } = authenticator;

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Normalize a request path into a ROUTE TEMPLATE: every uuid-shaped path
 * segment becomes `:id`. Item ids are not secret, but a template keeps the
 * event shape stable and avoids turning the log into an item index.
 */
function routeTemplate(req: Request): string {
  const raw = `${req.baseUrl ?? ''}${req.path ?? ''}`;
  const normalized = raw
    .split('/')
    .map((segment) => (UUID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/');
  return normalized || '/';
}

/**
 * Correlation id for an auth failure, taken from the caller's request id
 * header when it is safe to echo (strict charset and length). Anything
 * else is dropped rather than sanitized-and-logged.
 */
function correlationId(req: Request): string | null {
  const raw = req.headers['x-request-id'] ?? req.headers['x-correlation-id'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string' && SAFE_REQUEST_ID.test(value)) return value;
  return null;
}

/**
 * Sanitized structured auth-failure event (AC6).
 *
 * Emitted ONLY with: route template, method, status, reason category,
 * environment, correlation id, and the principal kind when it is known.
 *
 * It never carries: bearer values, cookies, raw Clerk claims, a full Clerk
 * user id, service credential material, item content, or approval data.
 * The principal kind is `clerk_session` for a 403 (the token verified but
 * the subject is not allowlisted) and `unknown` for a 401 (the credential
 * could not be resolved to a principal at all).
 */
export function reportAuthFailure(req: Request, status: number, code: string): void {
  const event = {
    event: 'auth_failure',
    service: 'content-scheduler-api',
    environment: config.NODE_ENV,
    routeTemplate: routeTemplate(req),
    method: req.method,
    status,
    reason: code,
    principalKind: status === 403 ? 'clerk_session' : 'unknown',
    correlationId: correlationId(req)
  };
  // eslint-disable-next-line no-console
  console.warn(JSON.stringify(event));
}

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
      reportAuthFailure(req, error.status, error.code);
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
      reportAuthFailure(req, error.status, error.code);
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
