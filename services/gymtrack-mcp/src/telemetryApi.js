// services/gymtrack-mcp/src/telemetryApi.js
//
// Fly-hosted GymTrack browser telemetry relay (task 6f49fd94).
//
//   POST /api/telemetry
//
// This is the Fly counterpart of the Vercel serverless function at
// apps/gymtrack/api/telemetry.js. The relay semantics live in the shared
// module apps/gymtrack/server/telemetryRelay.js — shared token validation,
// redaction, size caps, the per-token rate limit and the Grafana Cloud
// forwarding contract — so the two hosts answer the same contract by
// construction instead of by two copies that happen to agree today.
//
// Why it moves: browser telemetry beacons are one of the two GymTrack
// traffic classes that exhausted the Vercel team's Edge/CDN request
// allowance. The SPA stays a static Vercel deploy; only the telemetry
// request moves to Fly.
//
// The browser bundle never holds the Grafana Cloud credentials — only the
// per-deploy shared relay token, which it presents as a bearer token. The
// Grafana credential stays server-side here.
//
// Contract (identical to the Vercel relay):
//   204 — forwarded, or the relay is not configured in this environment
//   400 { error: 'invalid_request', message }
//   401 { error: 'invalid_token' }
//   405 { error: 'method_not_allowed' }   Allow: POST
//   413 { error: 'payload_too_large' }
//   429 { error: 'rate_limited' }
//   502 { error: 'upstream_failure', message }
//   502 { error: 'misconfigured_endpoint', message }
//
// Rate limiting: the shared per-token limit (60 events/minute) applies as it
// does on Vercel, and a per-IP limit is added in front of it so an
// unauthenticated flood from one address is bounded before any body is
// read. Both are per-process; the service runs as a single Fly app in
// `syd`, so the window state is one map — the same accepted posture as the
// OAuth limiter in this service.

import { Router } from 'express';
import {
  processTelemetryEvent,
  readRawBody
} from '../../../apps/gymtrack/server/telemetryRelay.js';

const TELEMETRY_IP_RATE_LIMIT_MAX = 120;
const TELEMETRY_RATE_LIMIT_WINDOW_MS = 60_000;

function defaultRetryAfterSeconds(resetMs, nowMs) {
  return Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
}

/**
 * Fixed-window per-IP counter. Mirrors the per-identity limiter in
 * agentApi.js so both relocated surfaces share one limiter shape.
 */
function createIpLimiter({ max, windowMs, now }) {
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

function clientIp(req) {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

/**
 * @param {object} options
 * @param {object} options.config  service config (rate-limit settings)
 * @param {object} options.env     process environment (relay + Grafana secrets)
 * @param {Function} options.now   clock
 */
export function createTelemetryApi({ config = {}, env = process.env, now = () => new Date() } = {}) {
  const router = Router();

  const ipLimitMax = config.telemetryRateLimitMax ?? TELEMETRY_IP_RATE_LIMIT_MAX;
  const ipLimitWindowMs = config.telemetryRateLimitWindowMs ?? TELEMETRY_RATE_LIMIT_WINDOW_MS;

  const consumeIp = createIpLimiter({
    max: ipLimitMax,
    windowMs: ipLimitWindowMs,
    now: () => now().getTime()
  });

  router.post('/telemetry', (req, res) => {
    const verdict = consumeIp(clientIp(req));
    res.setHeader('X-RateLimit-Limit', String(ipLimitMax));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, verdict.remaining)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(verdict.resetMs / 1000)));
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(defaultRetryAfterSeconds(verdict.resetMs, now().getTime())));
      return res.status(429).json({ error: 'rate_limited' });
    }

    return processTelemetryEvent({
      // The body is read inside the shared core, AFTER the shared token
      // check, so an unauthenticated caller cannot make the relay buffer a
      // payload.
      readBody: () => readRawBody(req),
      authHeader: req.headers.authorization ?? '',
      env
    }).then((result) => {
      if (result.body === undefined) {
        return res.status(result.status).end();
      }
      return res.status(result.status).json(result.body);
    });
  });

  router.all('/telemetry', (_req, res) => {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  });

  return router;
}
