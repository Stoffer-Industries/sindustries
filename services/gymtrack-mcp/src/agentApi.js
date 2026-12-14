// services/gymtrack-mcp/src/agentApi.js
//
// Fly-hosted equivalents of the GymTrack agent-data endpoints that used to
// run as Vercel serverless functions under apps/gymtrack/api/agent/*:
//
//   GET  /api/agent/history
//   POST /api/agent/planned-workouts
//   GET  /api/agent/exercises/:exerciseName/progression
//
// Why this lives in the service: the GymTrack agent/telemetry traffic is what
// exhausted the Vercel team's Edge/CDN request allowance (task 6f49fd94), so
// the request-serving surface moves to the Fly service that already owns
// GymTrack OAuth, the MCP tools, and Supabase access. The SPA stays a static
// Vercel deploy; only agent traffic moves.
//
// Contracts preserved from the Vercel handlers (status codes and JSON shapes
// are unchanged so existing agent clients keep working). The one exception is
// the 401 auth code: it used to be `invalid_api_key`, which named the static
// key path decommissioned in task 1eb6e48c, and is now the RFC 6750 bearer
// code `invalid_token`:
//   200 { workouts: [...] }                  — history
//   201 { plannedWorkoutId, setCount }       — planned workouts
//   200 { exerciseName, sets: [...] }        — progression
//   400 { error: 'invalid_request', message }
//   401 { error: 'invalid_token' }
//   405 { error: 'method_not_allowed' }
//   429 { error: 'rate_limited', message }    — new; the Vercel path had no limit
//   500 { error: 'server_error', message }
//
// Authentication is OAuth-only (AC3): the bearer token is resolved through the
// service's own token/consent lookup, and each route requires its own scope
// (history:read, workouts:write, progression:read). There is no legacy static
// `gymtrack_agent_api_keys` path. A token that is missing, malformed, expired,
// revoked, or lacks the route's scope answers 401 exactly as the Vercel
// handlers did.
//
// Rate limiting (AC4): a fixed-window per-IP limit runs as route middleware so
// an unauthenticated flood is bounded before any database work, and a second
// per-identity limit is applied after authentication so one noisy token
// cannot consume the whole population's allowance. The identity limit keys on
// the OAuth token row id, falling back to the consent id.

import { Router } from 'express';
import {
  createPlannedWorkout,
  exerciseNameErrorMessage,
  fetchExerciseProgression,
  fetchWorkoutHistory,
  normalizeExerciseName,
  parseHistoryLimit,
  parseProgressionLimit,
  validatePlannedWorkoutBody
} from '../../../apps/gymtrack/server/agentData.js';
import { scopeAllows } from './scopes.js';
import { createRateLimit } from './middleware/rateLimit.js';

const AGENT_RATE_LIMIT_MAX = 120;
const AGENT_RATE_LIMIT_WINDOW_MS = 60_000;
const AGENT_IDENTITY_RATE_LIMIT_MAX = 600;

function defaultRetryAfterSeconds(resetMs, nowMs) {
  return Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
}

/**
 * Fixed-window per-identity counter. Keeps one bucket per authenticated token
 * row (falling back to the consent id) so a single abusive agent is bounded
 * without penalising every other caller.
 */
function createIdentityLimiter({ windowMs, max, now }) {
  const buckets = new Map();

  function consume(key) {
    const currentMs = now();
    const bucket = buckets.get(key);
    if (!bucket || bucket.windowStartMs + windowMs <= currentMs) {
      buckets.set(key, { windowStartMs: currentMs, count: 1 });
      return { allowed: true, remaining: max - 1, resetMs: currentMs + windowMs };
    }

    bucket.count += 1;
    const resetMs = bucket.windowStartMs + windowMs;
    if (bucket.count > max) {
      return { allowed: false, remaining: 0, resetMs };
    }
    return { allowed: true, remaining: max - bucket.count, resetMs };
  }

  consume._buckets = buckets;
  return consume;
}

/**
 * @param {object} options
 * @param {object} options.config          service config (issuer + limits)
 * @param {object} options.repo            OAuth token/consent repository
 * @param {object} options.gymtrackClient  Supabase service-role client
 * @param {Function} options.now           clock
 * @param {Function} options.resolveIdentity  async (req) => identity | null
 */
export function createAgentApi({ config, repo, gymtrackClient, now, resolveIdentity }) {
  const router = Router();

  const ipLimitMax = config.agentRateLimitMax ?? AGENT_RATE_LIMIT_MAX;
  const ipLimitWindowMs = config.agentRateLimitWindowMs ?? AGENT_RATE_LIMIT_WINDOW_MS;
  const identityLimitMax = config.agentIdentityRateLimitMax ?? AGENT_IDENTITY_RATE_LIMIT_MAX;

  // Pre-auth / per-IP limit. Runs before any database work so an
  // unauthenticated flood cannot reach Supabase.
  const ipRateLimit = createRateLimit({
    name: 'agent',
    windowMs: ipLimitWindowMs,
    max: ipLimitMax,
    now: () => now().getTime()
  });

  const consumeIdentity = createIdentityLimiter({
    windowMs: ipLimitWindowMs,
    max: identityLimitMax,
    now: () => now().getTime()
  });

  async function requireIdentity(req, res, requiredScope) {
    let identity = null;
    try {
      identity = await resolveIdentity(req);
    } catch (error) {
      res.status(500).json({
        error: 'server_error',
        message: error?.message ?? 'Auth lookup failed.'
      });
      return null;
    }

    if (!identity) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer realm="gymtrack-mcp", resource_metadata="${config.issuer}/.well-known/oauth-protected-resource"`
      );
      res.status(401).json({ error: 'invalid_token' });
      return null;
    }

    if (!scopeAllows(identity.scope, requiredScope)) {
      res.status(401).json({ error: 'invalid_token' });
      return null;
    }

    const key = identity.tokenId ?? identity.consentId ?? 'unknown';
    const verdict = consumeIdentity(key);
    res.setHeader('X-RateLimit-Limit', String(identityLimitMax));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, verdict.remaining)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(verdict.resetMs / 1000)));
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(defaultRetryAfterSeconds(verdict.resetMs, now().getTime())));
      res.status(429).json({ error: 'rate_limited', message: 'Too many requests; try again later' });
      return null;
    }

    return identity;
  }

  router.get('/history', ipRateLimit, async (req, res) => {
    const identity = await requireIdentity(req, res, 'history:read');
    if (!identity) return;

    const limit = parseHistoryLimit(req.query?.limit);
    if (typeof limit === 'string') {
      return res.status(400).json({ error: 'invalid_request', message: limit });
    }

    try {
      const result = await fetchWorkoutHistory(gymtrackClient, {
        userId: identity.userId,
        limit
      });
      return res.status(200).json(result);
    } catch (error) {
      return res.status(500).json({
        error: 'server_error',
        message: error?.message ?? 'History lookup failed.'
      });
    }
  });

  router.all('/history', (req, res) => {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  });

  router.post('/planned-workouts', ipRateLimit, async (req, res) => {
    const identity = await requireIdentity(req, res, 'workouts:write');
    if (!identity) return;

    if (!identity.clerkUserId) {
      return res.status(409).json({
        error: 'identity_not_linked',
        message:
          'This GymTrack profile has no linked Clerk identity, so a planned workout cannot be attributed.'
      });
    }

    const body = typeof req.body === 'string' ? safeJsonParse(req.body) : req.body;
    const validationError = validatePlannedWorkoutBody(body);
    if (validationError) {
      return res.status(400).json({ error: 'invalid_request', message: validationError });
    }

    try {
      const result = await createPlannedWorkout(gymtrackClient, {
        userId: identity.userId,
        clerkUserId: identity.clerkUserId,
        consentId: identity.consentId,
        body
      });
      return res.status(201).json(result);
    } catch (error) {
      return res.status(500).json({
        error: 'server_error',
        message: error?.message ?? 'Insert failed.'
      });
    }
  });

  router.all('/planned-workouts', (req, res) => {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  });

  router.get('/exercises/:exerciseName/progression', ipRateLimit, async (req, res) => {
    const identity = await requireIdentity(req, res, 'progression:read');
    if (!identity) return;

    const rawExerciseName = req.params?.exerciseName;
    const exerciseName = normalizeExerciseName(rawExerciseName);
    if (exerciseName == null) {
      return res.status(400).json({
        error: 'invalid_request',
        message: exerciseNameErrorMessage(rawExerciseName) ?? 'exerciseName is required.'
      });
    }

    const limit = parseProgressionLimit(req.query?.limit);
    if (typeof limit === 'string') {
      return res.status(400).json({ error: 'invalid_request', message: limit });
    }

    try {
      const result = await fetchExerciseProgression(gymtrackClient, {
        userId: identity.userId,
        exerciseName,
        limit
      });
      return res.status(200).json(result);
    } catch (error) {
      return res.status(500).json({
        error: 'server_error',
        message: error?.message ?? 'Progression lookup failed.'
      });
    }
  });

  router.all('/exercises/:exerciseName/progression', (req, res) => {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  });

  return router;
}

function safeJsonParse(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
