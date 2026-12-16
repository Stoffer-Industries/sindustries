// Principal resolution for content-scheduler-api.
//
// The browser-facing Content Scheduler surface uses the shared Sindustries
// Clerk identity (same application and user pool as Mission Control and the
// Tasks app). This module resolves exactly one authoritative principal per
// request:
//
//   1. `Authorization: Bearer <token>` is compared in constant time against
//      CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS. An exact match
//      returns the unchanged service actor and a distinct `kind: 'service'`
//      principal. Service matching happens FIRST so that machine credentials
//      keep working byte-for-byte and are never sent to Clerk verification.
//
//   2. Otherwise the token is verified as a Clerk session JWT with
//      `@clerk/backend`: signature, expiry / not-before, the exact configured
//      issuer, and the exact authorized party (`azp`) for the environment.
//
//   3. The verified immutable `sub` is resolved through
//      CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS. A match returns
//      `{ kind: 'clerk_session', actor, clerkUserId }`.
//
// The legacy `tasks_api_session` cookie path and its cross-schema
// `tasks_api."ApprovalSession"` read are gone: the browser credential for
// this service is a bearer token, never a cookie.
//
// Failure modes are sanitized and uniform:
//   - missing / malformed / invalid / expired / wrong-issuer / wrong-party
//     credential -> 401 AUTH_REQUIRED
//   - valid Clerk token for a subject outside the product allowlist
//     -> 403 AUTH_FORBIDDEN
//
// The actor is never taken from `x-actor`, a request body, an email, or an
// unverified claim.
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md
// Task: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d

import crypto from 'node:crypto';
import { verifyToken } from '@clerk/backend';
import type { Request } from 'express';
import { config } from '../config/index.ts';

export type SchedulerPrincipal =
  | { actor: string; kind: 'service'; approvalTypes: string[] }
  | { actor: string; kind: 'clerk_session'; clerkUserId: string };

type ServiceCredential = {
  token: string;
  actor: string;
  approvalTypes: string[];
};

type AuthorizedUser = { clerkUserId: string; actor: string };

export class AuthenticationFailure extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly code: 'AUTH_REQUIRED' | 'AUTH_FORBIDDEN',
    message: string
  ) {
    super(message);
    this.name = 'AuthenticationFailure';
  }
}

/**
 * Parse the service credential store at module load so malformed JSON fails
 * process boot rather than the first authenticated request. The credential
 * stores are intentionally per-service: a leaked content-scheduler token must
 * not unlock tasks-api.
 */
function parseServiceCredentials(): ServiceCredential[] {
  const raw = config.CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS;
  if (!raw || raw === '[]') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS must be valid JSON: ${(error as Error).message}`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      'CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS must be a JSON array'
    );
  }
  return parsed.map((value, index) => {
    const row = value as Partial<ServiceCredential>;
    if (
      typeof row.token !== 'string' ||
      row.token.length < 16 ||
      typeof row.actor !== 'string' ||
      !Array.isArray(row.approvalTypes)
    ) {
      throw new Error(
        `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS[${index}] is invalid`
      );
    }
    return row as ServiceCredential;
  });
}

/** Parse the Clerk subject allowlist. Validation lives in config/env.ts. */
function parseAuthorizedUsers(): AuthorizedUser[] {
  const raw = config.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_USERS;
  if (!raw || raw === '[]') return [];
  const parsed = JSON.parse(raw) as AuthorizedUser[];
  return Array.isArray(parsed) ? parsed : [];
}

const SERVICE_CREDENTIALS = parseServiceCredentials();
const AUTHORIZED_USERS = parseAuthorizedUsers();

function tokenMatches(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    crypto.timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function bearerToken(req: Request): string | null {
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  return match?.[1] ?? null;
}

/**
 * Verification material for Clerk session tokens.
 *
 * The PEM JWT key is preferred because it verifies the token offline. The
 * backend secret is used only when no JWT key is provisioned, because it
 * makes the service fetch JWKS over the network. Exactly one credential is
 * passed, so a configured secret is never handed to the verifier needlessly.
 */
function clerkVerificationOptions(): { jwtKey?: string; secretKey?: string } {
  if (config.CLERK_JWT_KEY) return { jwtKey: config.CLERK_JWT_KEY };
  if (config.CLERK_SECRET_KEY) return { secretKey: config.CLERK_SECRET_KEY };
  return {};
}

/** Resolve the request's single authoritative service or Clerk principal. */
export async function resolvePrincipal(req: Request): Promise<SchedulerPrincipal> {
  const token = bearerToken(req);
  if (!token) {
    throw new AuthenticationFailure(
      401,
      'AUTH_REQUIRED',
      'A valid bearer credential is required'
    );
  }

  const service = SERVICE_CREDENTIALS.find((entry) =>
    tokenMatches(token, entry.token)
  );
  if (service) {
    return {
      actor: service.actor,
      kind: 'service',
      approvalTypes: [...service.approvalTypes]
    };
  }

  let verification: unknown;
  try {
    verification = await verifyToken(token, {
      ...clerkVerificationOptions(),
      authorizedParties: config.CONTENT_SCHEDULER_API_CLERK_AUTHORIZED_PARTIES
    });
  } catch {
    throw new AuthenticationFailure(
      401,
      'AUTH_REQUIRED',
      'A valid bearer credential is required'
    );
  }

  // @clerk/backend exposes verifyToken as a legacy-return wrapper: valid
  // tokens resolve to the claims directly, while invalid tokens throw. Keep
  // accepting the lower-level { data, errors } shape too so this boundary is
  // resilient across SDK versions and easy to unit-test.
  const envelope = (verification ?? {}) as { data?: unknown; errors?: unknown };
  const claims = (
    verification && typeof verification === 'object' && 'data' in verification
      ? envelope.data
      : verification
  ) as { iss?: unknown; sub?: unknown } | undefined;

  if (!claims || envelope.errors) {
    throw new AuthenticationFailure(
      401,
      'AUTH_REQUIRED',
      'A valid bearer credential is required'
    );
  }
  if (
    config.CONTENT_SCHEDULER_API_CLERK_ISSUER &&
    claims.iss !== config.CONTENT_SCHEDULER_API_CLERK_ISSUER
  ) {
    throw new AuthenticationFailure(
      401,
      'AUTH_REQUIRED',
      'A valid bearer credential is required'
    );
  }
  if (typeof claims.sub !== 'string' || !claims.sub) {
    throw new AuthenticationFailure(
      401,
      'AUTH_REQUIRED',
      'A valid bearer credential is required'
    );
  }

  const user = AUTHORIZED_USERS.find((entry) => entry.clerkUserId === claims.sub);
  if (!user) {
    throw new AuthenticationFailure(
      403,
      'AUTH_FORBIDDEN',
      'This account is not authorized for the Content Scheduler'
    );
  }
  return {
    actor: user.actor,
    clerkUserId: user.clerkUserId,
    kind: 'clerk_session'
  };
}

declare global {
  namespace Express {
    interface Request {
      user?: SchedulerPrincipal;
    }
  }
}

/** Resolve the principal once per request and reuse it downstream. */
export async function authenticateRequest(req: Request): Promise<SchedulerPrincipal> {
  if (req.user) return req.user;
  const principal = await resolvePrincipal(req);
  req.user = principal;
  return principal;
}
