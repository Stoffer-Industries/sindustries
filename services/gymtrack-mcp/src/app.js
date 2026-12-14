import express from 'express';
import { randomUUID } from 'node:crypto';
import { loadConfig } from './config.js';
import { createSupabaseRepo } from './repo.js';
import { DEFAULT_SCOPE, normalizeScope, SUPPORTED_SCOPES } from './scopes.js';
import { MCP_TOOLS, callMcpTool } from './mcpTools.js';
import { pkceChallengeForVerifier, randomToken, sha256Hex } from './crypto.js';
import {
  SupabaseConfigError,
  lazySupabaseAdminClient,
  resolveSupabaseProject
} from './supabase.js';
import { createRateLimit } from './middleware/rateLimit.js';
import { createAgentApi } from './agentApi.js';
import { createTelemetryApi } from './telemetryApi.js';

function appendOAuthParams(baseUrl, params) {
  const url = new URL(baseUrl);
  Object.entries(params).forEach(([key, value]) => {
    if (value != null && value !== '') url.searchParams.set(key, value);
  });
  return url.toString();
}

function parseBearerToken(req) {
  const header = req.headers.authorization ?? req.headers.Authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

function setBearerChallengeHeader(res, issuer) {
  res.setHeader(
    'WWW-Authenticate',
    `Bearer realm="gymtrack-mcp", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`
  );
}

function oauthJsonError(res, status, error, description) {
  return res.status(status).json({ error, error_description: description });
}

// RFC 7591 §2 client metadata validation. Returns { ok: true, value } or
// { ok: false, error, description }. Unknown fields are silently dropped by
// the caller per RFC 7591 §2 — we do not reject extra metadata.
const MAX_REDIRECT_URIS = 16;
const MAX_REDIRECT_URI_LENGTH = 2000;
const MAX_CLIENT_NAME_LENGTH = 200;
const MAX_URL_LENGTH = 2000;
const MAX_CONTACTS = 10;
const MAX_SOFTWARE_ID_LENGTH = 64;
const MAX_SOFTWARE_VERSION_LENGTH = 32;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEMVERISH_REGEX = /^[A-Za-z0-9.\-+]+$/;

function isValidRedirectUri(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  if (value.includes('#')) return false;
  if (value.includes('*')) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return true;
}

function isValidHttpsUrl(value, maxLength) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxLength) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:';
}

function validateRegistrationRequest(body) {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      error: 'invalid_request',
      description: 'Body is not a JSON object.'
    };
  }

  const redirectUris = body.redirect_uris;
  if (redirectUris == null) {
    return {
      ok: false,
      error: 'invalid_request',
      description: 'redirect_uris is required.'
    };
  }
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: 'redirect_uris must be a non-empty array.'
    };
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: `redirect_uris must contain at most ${MAX_REDIRECT_URIS} entries.`
    };
  }
  for (const entry of redirectUris) {
    if (!isValidRedirectUri(entry)) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        description: 'redirect_uris must not contain wildcards, fragments, or non-http(s) schemes.'
      };
    }
  }

  if (body.token_endpoint_auth_method != null && body.token_endpoint_auth_method !== 'none') {
    return {
      ok: false,
      error: 'invalid_client_metadata',
      description: "token_endpoint_auth_method must be 'none'."
    };
  }

  if (body.client_name != null) {
    if (typeof body.client_name !== 'string' || body.client_name.length > MAX_CLIENT_NAME_LENGTH) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: `client_name must be a string of at most ${MAX_CLIENT_NAME_LENGTH} characters.`
      };
    }
  }

  for (const field of ['client_uri', 'logo_uri', 'policy_uri', 'tos_uri']) {
    if (body[field] != null && !isValidHttpsUrl(body[field], MAX_URL_LENGTH)) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: `${field} must be an https URL of at most ${MAX_URL_LENGTH} characters.`
      };
    }
  }

  if (body.contacts != null) {
    if (!Array.isArray(body.contacts) || body.contacts.length > MAX_CONTACTS) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: `contacts must be an array of at most ${MAX_CONTACTS} entries.`
      };
    }
    for (const contact of body.contacts) {
      if (typeof contact !== 'string' || contact.length === 0 || contact.length > 320) {
        return {
          ok: false,
          error: 'invalid_client_metadata',
          description: 'contacts entries must be non-empty strings of at most 320 characters.'
        };
        }
      if (!EMAIL_REGEX.test(contact)) {
        return {
          ok: false,
          error: 'invalid_client_metadata',
          description: 'contacts entries must be email-shaped strings.'
        };
      }
    }
  }

  if (body.software_id != null) {
    if (
      typeof body.software_id !== 'string' ||
      body.software_id.length === 0 ||
      body.software_id.length > MAX_SOFTWARE_ID_LENGTH
    ) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: `software_id must be a string of at most ${MAX_SOFTWARE_ID_LENGTH} characters.`
      };
    }
  }

  if (body.software_version != null) {
    if (
      typeof body.software_version !== 'string' ||
      body.software_version.length === 0 ||
      body.software_version.length > MAX_SOFTWARE_VERSION_LENGTH ||
      !SEMVERISH_REGEX.test(body.software_version)
    ) {
      return {
        ok: false,
        error: 'invalid_client_metadata',
        description: `software_version must be a semver-ish string of at most ${MAX_SOFTWARE_VERSION_LENGTH} characters.`
      };
    }
  }

  // Whitelist the metadata fields we persist; drop anything else silently
  // per RFC 7591 §2. The endpoint never echoes client_secret because we
  // never issue secrets (public-only clients).
  const clientName = typeof body.client_name === 'string' ? body.client_name : null;
  const value = {
    redirectUris,
    clientName: clientName ? clientName.slice(0, MAX_CLIENT_NAME_LENGTH) : null,
    clientUri: body.client_uri ?? null,
    logoUri: body.logo_uri ?? null,
    contacts: body.contacts ?? null,
    policyUri: body.policy_uri ?? null,
    tosUri: body.tos_uri ?? null,
    softwareId: body.software_id ?? null,
    softwareVersion: body.software_version ?? null
  };

  return { ok: true, value };
}

// Strip token-shaped strings, Bearer-prefixed values, and Supabase URLs from
// error text. The client contract caps the result at 80 characters so the
// response shape stays predictable; the server-side log keeps more room,
// because a PostgREST message truncated into uselessness is exactly the
// "error surface is inadequate" failure the server log exists to prevent.
const CLIENT_ERROR_MAX = 80;
const LOG_ERROR_MAX = 500;

function scrubSecrets(text) {
  return String(text)
    .replace(/[A-Za-z0-9_-]{32,}/g, '…[redacted]…')
    .replace(/Bearer\s+\S+/gi, 'Bearer …[redacted]…')
    .replace(/https?:\/\/[^\s]*supabase[^\s]*/gi, '…[redacted-supabase-url]…');
}

// Client-facing: bounded and non-leaking. Never a raw upstream message.
function redactErrorForResponse(message) {
  if (message == null) return '';
  const redacted = scrubSecrets(message);
  return redacted.length > CLIENT_ERROR_MAX
    ? `${redacted.slice(0, CLIENT_ERROR_MAX)}…`
    : redacted;
}

// Server-side: the same secret scrubbing with a longer cap. Server log only —
// this value is never returned to a client.
function redactForServerLog(message, max = LOG_ERROR_MAX) {
  if (message == null) return null;
  const redacted = scrubSecrets(message);
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

// RFC 6749 §4.1.2.1 and RFC 7591 §3.2.2 — infrastructure failures return a
// stable error code with a stable, non-leaking description. The diagnostic
// detail (cause chain, target host) is logged server-side only; a client must
// never receive a raw TypeError, a URL, or a key.
const UPSTREAM_UNAVAILABLE_DESCRIPTION =
  'The authorization server is temporarily unavailable. Please retry.';
const UPSTREAM_ERROR_DESCRIPTION = 'The authorization server could not complete the request.';
// Stable, non-identifying descriptions for a caller that cannot be resolved
// to a GymTrack identity. They never carry a subject, a row, or a key.
const NO_PROFILE_DESCRIPTION = 'This session is not linked to a GymTrack profile.';
const NO_CLERK_IDENTITY_DESCRIPTION = 'This session has no linked GymTrack identity.';

function isSupabaseConfigError(error) {
  return error instanceof SupabaseConfigError || error?.name === 'SupabaseConfigError';
}

function isSupabaseUserClientError(error) {
  return error?.name === 'SupabaseUserClientError';
}

// undici wraps transport failures as `TypeError: fetch failed` and keeps the
// discriminating code (ENOTFOUND / EAI_AGAIN / ECONNREFUSED / ETIMEDOUT / ...)
// on `error.cause`. The old handler dropped `error.cause`, which is why the
// operator only ever saw a bare TypeError.
function transportFailureDetails(error) {
  const cause = error?.cause;
  const rawCode = cause?.code ?? error?.code ?? null;
  return {
    // PostgREST sets `code` to '' for a 401/403 — an empty string is not a
    // cause code, so it is normalised to null instead of being logged.
    code: rawCode ? String(rawCode) : null,
    host: cause?.hostname ?? cause?.host ?? null
  };
}

// Server-side failure log. The client gets a stable, non-leaking description;
// every diagnostic detail that is safe to keep lives here and only here.
// A PostgREST/HTTP failure (invalid or rotated service-role key -> 401, missing
// RLS permission -> 403, missing table/column -> 404 / PGRST205) carries no
// `error.cause` and an empty `error.code`, so while this log carried only the
// cause chain the whole HTTP-error class logged as
// {"reason":null,"code":"","host":null} and the message was recorded nowhere.
function logUpstreamFailure(scope, error, requestId) {
  const { code, host } = transportFailureDetails(error);
  console.error(
    `[gymtrack-mcp] ${scope} failed`,
    JSON.stringify({
      requestId: requestId ?? null,
      reason: error?.reason ?? null,
      name: error?.name ?? null,
      code: code ?? null,
      host: host ?? null,
      status: error?.status ?? error?.statusCode ?? null,
      message: redactForServerLog(error?.message),
      details: redactForServerLog(error?.details),
      hint: redactForServerLog(error?.hint),
      stack: redactForServerLog(error?.stack, 2000)
    })
  );
}

function jsonRpcSuccess(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } };
}

async function validateClientRedirect(repo, clientId, redirectUri) {
  if (!clientId) return { error: 'client_id is required.' };
  if (!redirectUri) return { error: 'redirect_uri is required.' };

  const oauthClient = await repo.getOAuthClient(clientId);
  if (!oauthClient) return { error: 'Unknown client_id.' };

  const allowed = Array.isArray(oauthClient.redirect_uris)
    ? oauthClient.redirect_uris
    : [];
  if (!allowed.includes(redirectUri)) {
    return { error: 'redirect_uri is not registered for this client.' };
  }

  return { oauthClient };
}

function validateAuthorizeRequest(query) {
  if (query.response_type !== 'code') {
    return 'response_type must be code.';
  }
  if (!String(query.state ?? '').trim()) {
    return 'state is required.';
  }
  if (!query.code_challenge) {
    return 'code_challenge is required.';
  }
  if (query.code_challenge_method !== 'S256') {
    return 'code_challenge_method must be S256.';
  }
  const normalized = normalizeScope(query.scope ?? DEFAULT_SCOPE);
  if (normalized.error) return normalized.error;
  return null;
}

async function resolveOAuthIdentity(repo, token, now = new Date()) {
  if (!token) return null;
  const row = await repo.findTokenByAccessHash(sha256Hex(token));
  if (!row) return null;
  const consent = await repo.getConsent(row.consent_id);
  if (!consent) return null;
  if (row.revoked_at || consent.revoked_at) return null;
  if (new Date(row.access_token_expires_at).getTime() <= now.getTime()) return null;

  repo.touchTokenUsage({ tokenId: row.id, consentId: consent.id, usedAt: now }).catch(() => {});

  return {
    tokenId: row.id,
    consentId: consent.id,
    userId: row.user_id,
    // The Clerk subject of the owning profile. The OAuth rows carry it (the
    // consent is only written for a profile that has one), and it is the
    // value `planned_workouts.clerk_user_id` must carry.
    clerkUserId: row.clerk_user_id ?? consent.clerk_user_id ?? null,
    clientId: row.client_id,
    scope: row.scope
  };
}

export function createApp({
  config = loadConfig(),
  env = process.env,
  repo = createSupabaseRepo({ env }),
  gymtrackClient = lazySupabaseAdminClient(env),
  now = () => new Date()
} = {}) {
  const app = express();

  // Trust the first proxy hop so `req.ip` reflects the actual client IP
  // behind Fly's edge. Required for the OAuth rate limiter to discriminate
  // abusive clients; without it, every request would appear to come from
  // the Fly proxy and the limiter would gate the entire client population
  // together.
  app.set('trust proxy', 1);

  // Correlation id for server-side failure logs. It ties a log line to the
  // request that produced it without leaking anything into the error body.
  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  });

  // Fixed-window per-IP rate limit for the OAuth write surface
  // (/oauth/register, /oauth/token, /oauth/authorize*). Health and discovery
  // GETs are explicitly exempt — see exemptPaths. Wired here, after the
  // CORS preflight handler, so OPTIONS preflights never count against the
  // limit.
  const oauthRateLimit = createRateLimit({
    name: 'oauth',
    windowMs: config.oauthRateLimitWindowMs ?? 60_000,
    max: config.oauthRateLimitMax ?? 10,
    exemptPaths: ['/health', '/.well-known'],
    now: () => now().getTime()
  });

  // CORS allow-list for the browser-facing routes. `webOrigins` is the full
  // set of GymTrack web origins (task 6f49fd94): the primary `webOrigin`
  // plus any extra origins from GYMTRACK_WEB_ORIGINS. Callers that build a
  // config by hand (tests, embedders) may only set `webOrigin`, so fall back
  // to it when the list is absent.
  const allowedWebOrigins = Array.isArray(config.webOrigins) && config.webOrigins.length > 0
    ? config.webOrigins
    : (config.webOrigin ? [config.webOrigin] : []);

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedWebOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // GymTrack browser telemetry relay, served from Fly instead of the Vercel
  // serverless function at apps/gymtrack/api/telemetry.js (task 6f49fd94).
  // Mounted BEFORE the global JSON body parser on purpose: the relay's own
  // raw-body cap (32 KB) and its "authenticate first, then read the body"
  // ordering are part of the trust boundary, and the shared relay core reads
  // the request stream itself. The CORS handler above already answers the
  // preflight and restricts the allowed origin to the GymTrack web origin.
  app.use('/api', createTelemetryApi({ config, env, now }));

  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'gymtrack-mcp',
      mcpEndpoint: `${config.issuer}/mcp`,
      authorizationServer: `${config.issuer}/.well-known/oauth-authorization-server`
    });
  });

  app.get('/health', (_req, res) => {
    // A misconfigured project URL must be visible to operators without a
    // client request — the 500/503 surface alone is not enough to diagnose.
    const project = resolveSupabaseProject(env);
    res.status(200).json({
      status: project.ok ? 'ok' : 'degraded',
      service: 'gymtrack-mcp',
      ...(project.ok ? {} : { degradedReason: project.reason })
    });
  });

  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.status(200).json({
      issuer: config.issuer,
      authorization_endpoint: `${config.issuer}/oauth/authorize`,
      token_endpoint: `${config.issuer}/oauth/token`,
      revocation_endpoint: `${config.issuer}/oauth/revoke`,
      registration_endpoint: `${config.issuer}/oauth/register`,
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      registration_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SUPPORTED_SCOPES
    });
  });

  app.post('/oauth/register', oauthRateLimit, async (req, res) => {
    try {
      if (req.body == null || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return oauthJsonError(res, 400, 'invalid_request', 'Body is not a JSON object.');
      }

      const validation = validateRegistrationRequest(req.body);
      if (!validation.ok) {
        return oauthJsonError(res, 400, validation.error, validation.description);
      }

      const clientId = randomUUID();
      await repo.createDynamicOAuthClient({
        clientId,
        clientName: validation.value.clientName,
        redirectUris: validation.value.redirectUris,
        clientUri: validation.value.clientUri,
        logoUri: validation.value.logoUri,
        contacts: validation.value.contacts,
        policyUri: validation.value.policyUri,
        tosUri: validation.value.tosUri,
        softwareId: validation.value.softwareId,
        softwareVersion: validation.value.softwareVersion,
        registeredAt: now()
      });

      // RFC 7591 §3.2.1 — the registration response MUST echo the registered
      // redirect_uris so the client can confirm what the server stored. Public
      // clients (token_endpoint_auth_method: 'none') do NOT receive a
      // client_secret; omit it entirely.
      return res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(now().getTime() / 1000),
        redirect_uris: validation.value.redirectUris
      });
    } catch (error) {
      logUpstreamFailure('oauth.register', error, req.requestId);
      if (isSupabaseConfigError(error)) {
        return oauthJsonError(res, 503, 'temporarily_unavailable', UPSTREAM_UNAVAILABLE_DESCRIPTION);
      }
      return oauthJsonError(res, 500, 'server_error', UPSTREAM_ERROR_DESCRIPTION);
    }
  });

  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.status(200).json({
      resource: `${config.issuer}/mcp`,
      authorization_servers: [config.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: SUPPORTED_SCOPES
    });
  });

  app.get('/oauth/authorize', oauthRateLimit, async (req, res) => {
    try {
      const requestError = validateAuthorizeRequest(req.query);
      if (requestError) return oauthJsonError(res, 400, 'invalid_request', requestError);

      const clientResult = await validateClientRedirect(
        repo,
        req.query.client_id,
        req.query.redirect_uri
      );
      if (clientResult.error) {
        return oauthJsonError(res, 400, 'invalid_client', clientResult.error);
      }

      const consentUrl = new URL('/agent-consent', config.appUrl);
      [
        'client_id',
        'redirect_uri',
        'response_type',
        'scope',
        'state',
        'code_challenge',
        'code_challenge_method'
      ].forEach((key) => {
        const value = req.query[key];
        if (value != null) consentUrl.searchParams.set(key, value);
      });

      return res.redirect(302, consentUrl.toString());
    } catch (error) {
      return oauthJsonError(res, 500, 'server_error', redactErrorForResponse(error.message));
    }
  });

  app.post('/oauth/authorize/decision', oauthRateLimit, async (req, res) => {
    try {
      const bearer = parseBearerToken(req);
      if (!bearer) {
        setBearerChallengeHeader(res, config.issuer);
        return oauthJsonError(res, 401, 'invalid_request', 'Missing user access token.');
      }

      const user = await repo.verifySupabaseUserAccessToken(bearer);
      if (!user) {
        setBearerChallengeHeader(res, config.issuer);
        return oauthJsonError(res, 401, 'access_denied', 'User session is not valid.');
      }

      // Resolve the caller to their GymTrack profile row with a USER-scoped
      // read (the caller's own bearer token, RLS enforced). The service never
      // decodes the token and never trusts a `sub` claim — Postgres owns the
      // `profiles.id` <-> `clerk_user_id` mapping.
      const profile = await repo.resolveCallerProfile(bearer);
      if (!profile?.userId) {
        return oauthJsonError(res, 400, 'invalid_request', NO_PROFILE_DESCRIPTION);
      }
      if (!profile.clerkUserId) {
        return oauthJsonError(res, 400, 'invalid_request', NO_CLERK_IDENTITY_DESCRIPTION);
      }

      const requestError = validateAuthorizeRequest({
        ...req.body,
        response_type: 'code'
      });
      if (requestError) return oauthJsonError(res, 400, 'invalid_request', requestError);

      const clientResult = await validateClientRedirect(repo, req.body.client_id, req.body.redirect_uri);
      if (clientResult.error) return oauthJsonError(res, 400, 'invalid_client', clientResult.error);

      if (req.body.approve === false) {
        return res.status(200).json({
          redirectTo: appendOAuthParams(req.body.redirect_uri, {
            error: 'access_denied',
            state: req.body.state ?? ''
          })
        });
      }

      const normalizedScope = normalizeScope(req.body.scope ?? DEFAULT_SCOPE);
      if (normalizedScope.error) {
        return oauthJsonError(res, 400, 'invalid_scope', normalizedScope.error);
      }

      const consent = await repo.upsertConsent({
        userId: profile.userId,
        clerkUserId: profile.clerkUserId,
        clientId: req.body.client_id,
        scope: normalizedScope.scope,
        grantedAt: now()
      });

      const code = randomToken(24);
      await repo.createAuthorizationCode({
        consentId: consent.id,
        userId: profile.userId,
        clerkUserId: profile.clerkUserId,
        clientId: req.body.client_id,
        codeHash: sha256Hex(code),
        redirectUri: req.body.redirect_uri,
        scope: normalizedScope.scope,
        codeChallenge: req.body.code_challenge,
        codeChallengeMethod: req.body.code_challenge_method,
        expiresAt: new Date(now().getTime() + config.authorizationCodeTtlSeconds * 1000)
      });

      return res.status(200).json({
        redirectTo: appendOAuthParams(req.body.redirect_uri, {
          code,
          state: req.body.state ?? ''
        })
      });
    } catch (error) {
      logUpstreamFailure('oauth.authorize.decision', error, req.requestId);
      if (isSupabaseConfigError(error) || isSupabaseUserClientError(error)) {
        return oauthJsonError(res, 503, 'temporarily_unavailable', UPSTREAM_UNAVAILABLE_DESCRIPTION);
      }
      return oauthJsonError(res, 500, 'server_error', redactErrorForResponse(error.message));
    }
  });

  app.post('/oauth/token', oauthRateLimit, async (req, res) => {
    try {
      const grantType = req.body.grant_type;
      const clientId = req.body.client_id;
      if (!grantType) return oauthJsonError(res, 400, 'invalid_request', 'grant_type is required.');
      if (!clientId) return oauthJsonError(res, 400, 'invalid_request', 'client_id is required.');

      const oauthClient = await repo.getOAuthClient(clientId);
      if (!oauthClient) return oauthJsonError(res, 400, 'invalid_client', 'Unknown client_id.');

      if (grantType === 'authorization_code') {
        const code = req.body.code;
        const redirectUri = req.body.redirect_uri;
        const verifier = req.body.code_verifier;
        if (!code || !redirectUri || !verifier) {
          return oauthJsonError(
            res,
            400,
            'invalid_request',
            'code, redirect_uri, and code_verifier are required.'
          );
        }

        const clientResult = await validateClientRedirect(repo, clientId, redirectUri);
        if (clientResult.error) return oauthJsonError(res, 400, 'invalid_client', clientResult.error);

        const codeRow = await repo.consumeAuthorizationCode({
          codeHash: sha256Hex(code),
          clientId,
          redirectUri,
          consumedAt: now()
        });

        if (!codeRow) return oauthJsonError(res, 400, 'invalid_grant', 'Authorization code is not valid.');
        if (codeRow.code_challenge_method !== 'S256') {
          return oauthJsonError(res, 400, 'invalid_grant', 'Unsupported PKCE challenge method.');
        }
        if (pkceChallengeForVerifier(verifier) !== codeRow.code_challenge) {
          return oauthJsonError(res, 400, 'invalid_grant', 'PKCE verification failed.');
        }

        const consent = await repo.getConsent(codeRow.consent_id);
        if (!consent || consent.revoked_at) {
          return oauthJsonError(res, 400, 'invalid_grant', 'Consent has been revoked.');
        }

        const accessToken = randomToken(32);
        const refreshToken = randomToken(32);
        // The consumed authorization-code row carries the Clerk subject; the
        // consent row is the fallback for a code written before the repair.
        const clerkUserId = codeRow.clerk_user_id ?? consent.clerk_user_id ?? null;
        if (!clerkUserId) {
          return oauthJsonError(
            res,
            400,
            'invalid_grant',
            'The authorization code is not linked to a GymTrack identity.'
          );
        }
        await repo.createToken({
          consentId: consent.id,
          userId: codeRow.user_id ?? consent.user_id,
          clerkUserId,
          clientId: consent.client_id,
          scope: consent.scope,
          familyId: randomUUID(),
          accessTokenHash: sha256Hex(accessToken),
          refreshTokenHash: sha256Hex(refreshToken),
          accessTokenExpiresAt: new Date(now().getTime() + config.accessTokenTtlSeconds * 1000),
          refreshTokenExpiresAt: new Date(now().getTime() + config.refreshTokenTtlSeconds * 1000)
        });

        return res.status(200).json({
          token_type: 'Bearer',
          access_token: accessToken,
          expires_in: config.accessTokenTtlSeconds,
          refresh_token: refreshToken,
          scope: consent.scope
        });
      }

      if (grantType === 'refresh_token') {
        const refreshToken = req.body.refresh_token;
        if (!refreshToken) {
          return oauthJsonError(res, 400, 'invalid_request', 'refresh_token is required.');
        }

        const accessToken = randomToken(32);
        const nextRefreshToken = randomToken(32);
        const rotation = await repo.rotateRefreshToken({
          refreshTokenHash: sha256Hex(refreshToken),
          clientId,
          rotatedAt: now(),
          nextAccessTokenHash: sha256Hex(accessToken),
          nextRefreshTokenHash: sha256Hex(nextRefreshToken),
          nextAccessTokenExpiresAt: new Date(now().getTime() + config.accessTokenTtlSeconds * 1000),
          nextRefreshTokenExpiresAt: new Date(now().getTime() + config.refreshTokenTtlSeconds * 1000)
        });

        if (rotation.status === 'invalid') {
          return oauthJsonError(res, 400, 'invalid_grant', 'Refresh token is not valid.');
        }

        if (rotation.status === 'consent_revoked') {
          return oauthJsonError(res, 400, 'invalid_grant', 'Consent has been revoked.');
        }

        if (rotation.status === 'replayed') {
          return oauthJsonError(res, 400, 'invalid_grant', 'Refresh token has already been used.');
        }

        if (rotation.status === 'expired') {
          return oauthJsonError(res, 400, 'invalid_grant', 'Refresh token has expired.');
        }

        if (rotation.status !== 'rotated') {
          return oauthJsonError(res, 500, 'server_error', redactErrorForResponse(`Unexpected refresh rotation status: ${rotation.status}`));
        }

        return res.status(200).json({
          token_type: 'Bearer',
          access_token: accessToken,
          expires_in: config.accessTokenTtlSeconds,
          refresh_token: nextRefreshToken,
          scope: rotation.consent.scope
        });
      }

      return oauthJsonError(res, 400, 'unsupported_grant_type', `Unsupported grant_type: ${grantType}`);
    } catch (error) {
      return oauthJsonError(res, 500, 'server_error', redactErrorForResponse(error.message));
    }
  });

  app.post('/oauth/revoke', async (req, res) => {
    try {
      const token = req.body.token;
      if (!token) return res.status(200).end();

      const tokenHash = sha256Hex(token);
      const row =
        (await repo.findTokenByAccessHash(tokenHash)) ??
        (await repo.findTokenByRefreshHash(tokenHash));

      if (row) {
        await repo.revokeConsentFamily({
          consentId: row.consent_id,
          revokedAt: now(),
          reason: 'oauth_revocation'
        });
      }

      return res.status(200).end();
    } catch (error) {
      return oauthJsonError(res, 500, 'server_error', redactErrorForResponse(error.message));
    }
  });

  // GymTrack agent-data endpoints, served from Fly instead of the Vercel
  // serverless functions under apps/gymtrack/api/agent/* (task 6f49fd94).
  // Same routes, same status codes, same JSON shapes — only the host moves.
  app.use(
    '/api/agent',
    createAgentApi({
      config,
      repo,
      gymtrackClient,
      now,
      resolveIdentity: (req) => resolveOAuthIdentity(repo, parseBearerToken(req), now())
    })
  );

  app.post('/mcp', async (req, res) => {
    const rpc = req.body;
    if (!rpc || typeof rpc !== 'object') {
      return res.status(400).json(jsonRpcError(null, -32700, 'Invalid JSON-RPC payload.'));
    }

    try {
      const identity = await resolveOAuthIdentity(repo, parseBearerToken(req), now());
      if (!identity) {
        setBearerChallengeHeader(res, config.issuer);
        return res.status(401).json(jsonRpcError(rpc.id ?? null, -32001, 'Unauthorized.'));
      }

      if (rpc.method === 'initialize') {
        return res.status(200).json(
          jsonRpcSuccess(rpc.id ?? null, {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'gymtrack-mcp', version: '0.1.0' }
          })
        );
      }

      // MCP transport spec — after `initialize`, a conformant client sends the
      // `notifications/initialized` JSON-RPC notification (no `id`, no body,
      // and the server MUST NOT send a JSON-RPC response). Acknowledge it
      // with `202 Accepted` and an empty body so the next call (`tools/list`)
      // can proceed on the same bearer token. The `!Object.hasOwn(rpc, 'id')`
      // guard keeps an `initialize`-shaped body from accidentally matching.
      if (rpc.method === 'notifications/initialized' && !Object.hasOwn(rpc, 'id')) {
        return res.status(202).end();
      }

      if (rpc.method === 'tools/list') {
        return res.status(200).json(jsonRpcSuccess(rpc.id ?? null, { tools: MCP_TOOLS }));
      }

      if (rpc.method === 'tools/call') {
        const result = await callMcpTool({
          client: gymtrackClient,
          identity,
          name: rpc.params?.name,
          args: rpc.params?.arguments ?? {}
        });
        return res.status(200).json(jsonRpcSuccess(rpc.id ?? null, result));
      }

      return res.status(404).json(jsonRpcError(rpc.id ?? null, -32601, `Method not found: ${rpc.method}`));
    } catch (error) {
      const status = error?.status ?? 500;
      const code = status === 400 ? -32602 : status === 403 ? -32003 : -32000;
      // A machine-readable error code travels in the JSON-RPC error's `data`,
      // so this transport publishes the same token the REST route publishes in
      // `{ error: 'identity_not_linked' }`.
      const data = typeof error?.code === 'string' ? { code: error.code } : undefined;
      return res
        .status(status)
        .json(jsonRpcError(rpc.id ?? null, code, redactErrorForResponse(error.message), data));
    }
  });

  return app;
}
