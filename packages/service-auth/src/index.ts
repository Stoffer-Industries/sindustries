// @sindustries/service-auth — the ONE request authenticator for the
// Sindustries services.
//
// WHY THIS EXISTS
// ---------------
// Two services accept a browser credential today (tasks-api and the
// Content Scheduler) and both must answer the same questions about it: is
// this a machine credential or a person, who is it, and is it allowed.
// When each service owns a copy of that logic, the two copies drift: a
// fix to one is a fix the other does not get, and a security review has
// to read both to know what the boundary actually is.
//
// So the LOGIC lives here once, and each service supplies only its own
// CONFIG. The config is deliberately per-service:
//
//   - the machine-credential store is per-service (a leaked
//     content-scheduler token must not unlock tasks-api), so each service
//     names its own credential array;
//   - the Clerk issuer, the subject allow-list and the authorized parties
//     are per-service, because a browser origin that may call one service
//     is not automatically a browser origin that may call another;
//   - the 403 wording is per-service, because it is the service's own
//     boundary speaking to the caller.
//
// WHAT THIS MODULE DOES NOT DO
// ----------------------------
// It never trusts `x-actor`, a request body, an email address or an
// unverified claim; the actor always comes from a credential that was
// matched or verified here. It never reads a cookie: the browser
// credential for these services is a bearer token, never a cookie. It
// never returns content: failures are a status and a sanitized message.
//
// FAILURE MODES
// -------------
//   - no bearer credential, a malformed one, an invalid one, an expired
//     one, a wrong issuer, or a wrong authorized party
//     -> 401 AUTH_REQUIRED (one uniform message, so nothing leaks)
//   - a valid Clerk token whose subject is not allow-listed
//     -> 403 AUTH_FORBIDDEN
//
// Tech design: docs/specs/content-scheduler-clerk-auth-tech-design.md
// Task: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d

import crypto from 'node:crypto';
import { verifyToken } from '@clerk/backend';
import type { Request } from 'express';

/** A machine credential: a bearer token bound to an actor. */
export type ServiceCredential = {
  token: string;
  actor: string;
  approvalTypes: string[];
};

/** A person: the immutable Clerk subject mapped to a service actor. */
export type AuthorizedUser = { clerkUserId: string; actor: string };

/**
 * The single authoritative principal for a request.
 *
 * `kind: 'service'` is a machine (worker, agent, import); `kind:
 * 'clerk_session'` is a signed-in person. The two are never
 * interchangeable: a browser credential can never impersonate a service
 * actor, and a service credential never reaches the person path.
 */
export type AuthPrincipal =
  | { actor: string; kind: 'service'; approvalTypes: string[] }
  | { actor: string; kind: 'clerk_session'; clerkUserId: string };

/** The per-service configuration this authenticator is built from. */
export type ServiceAuthOptions = {
  /**
   * The service's own machine-credential store, as the raw JSON array
   * string. It is parsed here (not by the caller) so the shape rules and
   * the fail-at-boot behaviour are the same in every service.
   */
  serviceCredentials: string;
  /**
   * The name of the env var the credential store came from. It appears in
   * the parse failure, so an operator sees which value is malformed.
   */
  serviceCredentialsName: string;
  clerk: {
    /** The exact issuer the session tokens are minted by. */
    issuer?: string;
    /**
     * The subject allow-list, as the raw JSON array string of
     * `{ clerkUserId, actor }`. The service's own config layer validates
     * its shape; this module only reads it.
     */
    authorizedUsers: string;
    /**
     * The exact browser origins a session token may be used from. An
     * empty list means no browser origin is accepted at all.
     */
    authorizedParties: string[];
    /**
     * The PEM JWT key. Preferred, because it verifies the token offline.
     */
    jwtKey?: string;
    /**
     * The backend secret. Used only when no JWT key is provisioned,
     * because it makes the service fetch JWKS over the network.
     */
    secretKey?: string;
  };
  /**
   * The 403 message for a verified subject that is not allow-listed. It
   * is the service's own boundary wording.
   */
  forbiddenMessage: string;
};

/** The authenticator a service builds from its own configuration. */
export type ServiceAuthenticator = {
  resolvePrincipal(req: Request): Promise<AuthPrincipal>;
  authenticateRequest(req: Request): Promise<AuthPrincipal>;
};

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
 * Parse the machine-credential store at build time so malformed JSON fails
 * process boot rather than the first authenticated request.
 */
function parseServiceCredentials(
  raw: string,
  name: string
): ServiceCredential[] {
  if (!raw || raw === '[]') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `${name} must be valid JSON: ${(error as Error).message}`
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON array`);
  }
  return parsed.map((value, index) => {
    const row = value as Partial<ServiceCredential>;
    if (
      typeof row.token !== 'string' ||
      row.token.length < 16 ||
      typeof row.actor !== 'string' ||
      !Array.isArray(row.approvalTypes)
    ) {
      throw new Error(`${name}[${index}] is invalid`);
    }
    return row as ServiceCredential;
  });
}

/** Parse the subject allow-list. Its shape is validated by the service. */
function parseAuthorizedUsers(raw: string): AuthorizedUser[] {
  if (!raw || raw === '[]') return [];
  const parsed = JSON.parse(raw) as AuthorizedUser[];
  return Array.isArray(parsed) ? parsed : [];
}

/** Constant-time comparison: a length mismatch must not short-circuit. */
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
 * Build the authenticator for one service.
 *
 * Exactly one verification credential is passed to the verifier: a
 * configured secret is never handed over needlessly.
 */
export function createAuthenticator(
  options: ServiceAuthOptions
): ServiceAuthenticator {
  const serviceCredentials = parseServiceCredentials(
    options.serviceCredentials,
    options.serviceCredentialsName
  );
  const authorizedUsers = parseAuthorizedUsers(options.clerk.authorizedUsers);
  const forbiddenMessage = options.forbiddenMessage;

  const verificationOptions = (): { jwtKey?: string; secretKey?: string } => {
    if (options.clerk.jwtKey) return { jwtKey: options.clerk.jwtKey };
    if (options.clerk.secretKey) return { secretKey: options.clerk.secretKey };
    return {};
  };

  /** Resolve the request's single authoritative service or Clerk principal. */
  async function resolvePrincipal(req: Request): Promise<AuthPrincipal> {
    const token = bearerToken(req);
    if (!token) {
      throw new AuthenticationFailure(
        401,
        'AUTH_REQUIRED',
        'A valid bearer credential is required'
      );
    }

    // Machine credentials are matched FIRST, so they keep working
    // byte-for-byte and are never sent to Clerk verification.
    const service = serviceCredentials.find((entry) =>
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
        ...verificationOptions(),
        authorizedParties: options.clerk.authorizedParties
      });
    } catch {
      throw new AuthenticationFailure(
        401,
        'AUTH_REQUIRED',
        'A valid bearer credential is required'
      );
    }

    // @clerk/backend exposes verifyToken as a legacy-return wrapper: valid
    // tokens resolve to the claims directly, while invalid tokens throw.
    // Keep accepting the lower-level { data, errors } shape too, so this
    // boundary is resilient across SDK versions and easy to unit-test.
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
    if (options.clerk.issuer && claims.iss !== options.clerk.issuer) {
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

    const user = authorizedUsers.find((entry) => entry.clerkUserId === claims.sub);
    if (!user) {
      throw new AuthenticationFailure(403, 'AUTH_FORBIDDEN', forbiddenMessage);
    }
    return {
      actor: user.actor,
      clerkUserId: user.clerkUserId,
      kind: 'clerk_session'
    };
  }

  /** Resolve the principal once per request and reuse it downstream. */
  async function authenticateRequest(req: Request): Promise<AuthPrincipal> {
    if (req.user) return req.user;
    const principal = await resolvePrincipal(req);
    req.user = principal;
    return principal;
  }

  return { resolvePrincipal, authenticateRequest };
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPrincipal;
    }
  }
}
