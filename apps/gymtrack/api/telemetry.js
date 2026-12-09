// apps/gymtrack/api/telemetry.js
//
// Vercel serverless adapter for the GymTrack browser error telemetry relay.
//
// Task: e89db27f-6d78-418e-91c1-0759f8779d06 (Add GymTrack browser error
// telemetry to Grafana).
// Migration: 6f49fd94-ebf0-494c-a927-207b6f87bb22 (move GymTrack agent and
// telemetry traffic off Vercel onto Fly).
//
// This file is now the HTTP shell only. The relay semantics — shared token
// validation, redaction, size caps, the per-token rate limit and the Grafana
// Cloud forwarding contract — live in the shared module
// `apps/gymtrack/server/telemetryRelay.js`, which the Fly-hosted service
// (`services/gymtrack-mcp/src/telemetryApi.js`) also calls. One
// implementation, two hosts: the browser contract cannot drift between the
// Vercel path that is live today and the Fly path that replaces it.
//
// The browser bundle cannot hold the hosted Grafana Cloud OTLP
// credentials — bundling them leaks the operator's instance key. This
// relay accepts sanitized browser events over HTTPS, validates a
// per-deploy shared token, re-redacts the payload (defence in depth),
// rate-limits the caller, and forwards to the hosted Grafana Cloud
// Loki/OTLP push endpoint with the server-held Authorization header.
//
// Contract:
//   POST /api/telemetry
//   Authorization: Bearer <VITE_TELEMETRY_TOKEN>
//   Content-Type: application/json
//   Body: { environment, release, route, operation, provider, errorCode,
//           status, message, stack, userAgent, timestamp, source }
//
// Responses:
//   204 No Content             — success (also: relay not configured yet)
//   400 { error: 'invalid_request', message: '<reason>' }
//   401 { error: 'invalid_token' }
//   405 { error: 'method_not_allowed' }   Allow: POST
//   413 { error: 'payload_too_large' }
//   429 { error: 'rate_limited' }
//   502 { error: 'upstream_failure', message: '<reason>' }
//   502 { error: 'misconfigured_endpoint', message: '<actionable>' }
//
// The function never returns the relay token or the upstream response
// body to the browser.

import {
  processTelemetryEvent,
  readRawBody
} from '../server/telemetryRelay.js';

export {
  buildLokiPayload,
  buildOtlpLogsPayload,
  lokiAuthHeaders,
  lokiEndpoint,
  lokiPushUrl,
  otlpEndpoint,
  otlpLogsUrl,
  parseOtlpHeaderString,
  resolveForwardEndpoint
} from '../server/telemetryRelay.js';

export { _testInternals } from '../server/telemetryRelay.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  // The body is read inside the shared core, AFTER the shared token check,
  // so an unauthenticated caller cannot make the relay buffer a payload.
  const result = await processTelemetryEvent({
    readBody: () => readRawBody(req),
    authHeader: req.headers.authorization ?? ''
  });

  if (result.body === undefined) {
    return res.status(result.status).end();
  }
  return res.status(result.status).json(result.body);
}
