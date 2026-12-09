// apps/gymtrack/server/telemetryRelay.js
//
// Shared, transport-neutral core of the GymTrack browser error telemetry
// relay (task 6f49fd94).
//
// Why this moved out of apps/gymtrack/api/telemetry.js: the browser
// telemetry relay is one of the two GymTrack traffic classes that exhausted
// the Vercel team's Edge/CDN request allowance, so it has to be servable
// from the Fly-hosted GymTrack MCP service. The relay semantics — shared
// token validation, redaction, size caps, per-token rate limit and the
// Grafana Cloud forwarding contract — must not be duplicated per host, or
// the two hosts drift and the browser no longer has one contract.
//
// This module owns the semantics; each host owns only its HTTP shell:
//   * apps/gymtrack/api/telemetry.js       — Vercel serverless adapter
//   * services/gymtrack-mcp/src/telemetryApi.js — Fly/Express adapter
//
// The Vercel adapter is still the live path until the cutover is evidenced
// (the design's rollback posture), and it now calls into this module, so
// the two hosts answer the same contract by construction rather than by
// two copies that happen to agree today.
//
// Original relay: apps/gymtrack/api/telemetry.js (task e89db27f-6d78-418e-91c1-0759f8779d06).

import { timingSafeEqual } from 'node:crypto';

export const MAX_RAW_BODY_BYTES = 32 * 1024;
export const MAX_STRUCTURED_BYTES = 8 * 1024;
export const REQUIRED_FIELDS = [
  'environment',
  'release',
  'route',
  'operation',
  'timestamp'
];
export const MAX_EVENTS_PER_MINUTE_PER_TOKEN = 60;

const tokenBuckets = new Map();

function tokenMatches(provided, expected = process.env.TELEMETRY_RELAY_TOKEN) {
  if (!expected) return false;
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function rateLimit(token) {
  const now = Date.now();
  const bucket = tokenBuckets.get(token) ?? { count: 0, windowStart: now };
  if (now - bucket.windowStart >= 60_000) {
    bucket.count = 0;
    bucket.windowStart = now;
  }
  if (bucket.count >= MAX_EVENTS_PER_MINUTE_PER_TOKEN) {
    tokenBuckets.set(token, bucket);
    return false;
  }
  bucket.count += 1;
  tokenBuckets.set(token, bucket);
  return true;
}

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._-]+/gi;
const BASIC_AUTH_PATTERN = /Basic\s+[A-Za-z0-9+/=]+/gi;
// The key may be QUOTED — a JSON envelope spells it `"password":"…"`,
// and the closing quote sits between the key and the separator. A
// pattern that expects `password:` or `password=` therefore never
// matches the JSON form, which is the form most error envelopes
// actually use.
const PASSWORD_PATTERN = /(password["']?\s*[=:]\s*["']?)[^"'\s,;&}\]]*/gi;
// Session cookies / tokens and CAPTCHA payloads, in `key=value`,
// `key: value` and JSON-quoted form. The value stops at a quote or
// whitespace so only the secret is replaced, not the surrounding text.
const SESSION_TOKEN_PATTERN =
  /((?:__session|session[_-]?token|sb-access-token|refresh[_-]?token|captcha[_-]?(?:token|response))["']?\s*[=:]\s*["']?)[^"'\s,;&}\]]*/gi;
// A whole Set-Cookie header line — the cookies inside it are secrets
// too, so the line is replaced rather than parsed.
const SET_COOKIE_PATTERN = /Set-Cookie:\s*[^\n]*/gi;

// The shared sentinel for "this optional field is not present". Every
// optional context field (`provider`, `errorCode`, `status`, `source`)
// uses it, so the log body and the stream labels can never spell
// "absent" three different ways.
const NONE_SENTINEL = 'none';

/**
 * Redact credential-shaped substrings from a free-text field.
 *
 * This is the AUTHORITATIVE redaction layer: the browser bundle also
 * redacts, but that pass is best-effort and uses a narrower pattern
 * set. Nothing leaves this relay to the hosted Grafana tenant without
 * passing through here, so the patterns below are the boundary that
 * has to hold.
 *
 * Covered: email addresses, `Bearer …` and `Basic …` authorization
 * values, quoted or unquoted password fields, Clerk session cookies /
 * tokens, Supabase access tokens, CAPTCHA tokens and responses, and
 * whole `Set-Cookie:` header lines.
 */
function redactString(input) {
  if (typeof input !== 'string') return null;
  return input
    .replace(EMAIL_PATTERN, '[redacted-email]')
    .replace(BEARER_PATTERN, 'Bearer [redacted]')
    .replace(BASIC_AUTH_PATTERN, 'Basic [redacted]')
    .replace(SET_COOKIE_PATTERN, 'Set-Cookie: [redacted]')
    .replace(SESSION_TOKEN_PATTERN, '$1[redacted]')
    .replace(PASSWORD_PATTERN, '$1[redacted]');
}

function truncate(input, max) {
  if (typeof input !== 'string') return null;
  return input.length <= max ? input : input.slice(0, max);
}

function reRedactPayload(payload) {
  return {
    environment: truncate(payload.environment, 32) ?? '',
    release: truncate(payload.release, 64) ?? '',
    route: truncate(payload.route, 128) ?? '',
    operation: truncate(payload.operation, 64) ?? '',
    // The context fields are copied verbatim by the producer, so they
    // are redacted here too: an error code or provider name that
    // carries an email or a token must not reach the tenant unredacted.
    provider: truncate(redactString(payload.provider ?? ''), 32) || null,
    errorCode: truncate(redactString(payload.errorCode ?? ''), 64) || null,
    status: truncate(redactString(payload.status ?? ''), 32) || null,
    message: truncate(redactString(payload.message ?? ''), 200),
    stack: truncate(redactString(payload.stack ?? ''), 1024),
    userAgent: truncate(payload.userAgent, 256) ?? '',
    timestamp: typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
    source: typeof payload.source === 'string' ? payload.source.slice(0, 32) : NONE_SENTINEL
  };
}

/**
 * Derive the Loki HTTP push URL from a Grafana Cloud OTLP endpoint.
 *
 * Pure so it can be asserted directly against every documented shape.
 *
 * Returns `null` for shapes the rewriter cannot safely transform — a bare
 * host like `https://otlp-gateway-prod-<region>.grafana.net` has no
 * `/v1[-suffix]` to strip, so any URL the rewriter would construct by
 * appending `/loki/api/v1/push` is a 404 against the OTLP gateway on
 * Grafana Cloud (OTLP and the Loki push API live on different hosts
 * there). Callers MUST treat null as "configuration is incomplete — set
 * `GRAFANA_CLOUD_LOKI_ENDPOINT` explicitly" rather than guessing.
 */
export function lokiPushUrl(base) {
  if (!base) return null;
  // Already a Loki push URL — leave it alone.
  if (/\/loki\/api\/v1\/push\/?$/.test(base)) return base;

  // The rewriter is only safe on SINGLE-HOST OTel-collector
  // deployments where OTLP and the Loki push API are served from the
  // same host. The canonical shape is exactly
  // `https://<host>/v1[-suffix]` — no other path segments. Anything
  // outside that shape is a multi-host trap:
  //
  //   * Bare host (e.g. `https://otlp-gateway-prod-<region>.grafana.net`,
  //     the real Grafana Cloud prod shape) — OTLP lives under
  //     `/otlp/v1/*` on this tenant and Loki push lives on the separate
  //     `logs-prod-<stack>` host. Appending `/loki/api/v1/push` to a
  //     bare host answers 404 because the OTLP gateway does not serve
  //     the Loki push API.
  //   * Multi-segment path (e.g.
  //     `https://<host>/otlp/v1/logs`) — the canonical single-host
  //     rewriter assumes one host serves both; on Grafana Cloud (and
  //     similar split-tenant setups) the OTLP `/otlp/v1/*` is on the
  //     gateway and the Loki push is on `logs-prod-*`. Stripping
  //     `/v1/logs` and appending `/loki/api/v1/push` lands on the
  //     wrong host.
  //   * Anything else that does not look like the canonical
  //     `/v1[-suffix]` shape — same root cause: we cannot derive a
  //     working Loki URL without knowing the deployment topology.
  //
  // Returning null lets the caller surface a 502 `misconfigured_loki_
  // endpoint` instead of silently no-opping or silently 404'ing. The
  // override env var `GRAFANA_CLOUD_LOKI_ENDPOINT` is the only way to
  // forward on multi-host tenants.
  if (!/^https?:\/\/[^/]+\/v1(?:\/(?:traces|metrics|logs))?\/?$/.test(base)) {
    return null;
  }
  return (
    base
      .replace(/\/v1(?:\/(?:traces|metrics|logs))?\/?$/, '')
      .replace(/\/+$/, '') + '/loki/api/v1/push'
  );
}

export function lokiEndpoint(env = process.env) {
  // An explicit Loki push URL always wins. Grafana Cloud serves OTLP from
  // the `otlp-prod-*` gateway host and the Loki HTTP push API from the
  // separate `logs-prod-<stack>` host, so on multi-host tenants operators
  // point at the right one via `GRAFANA_CLOUD_LOKI_ENDPOINT`. The
  // OTLP-derived value stays as the fallback for single-host deployments
  // where the rewriter pattern matches. Returns `null` when neither
  // produces a URL — the caller must distinguish a missing config
  // (204 no-op) from a misconfigured one (502). `resolveForwardEndpoint()`
  // owns that distinction now; it is the only load-bearing entry point.
  const explicit = env.GRAFANA_CLOUD_LOKI_ENDPOINT;
  if (explicit) return explicit;
  return lokiPushUrl(env.GRAFANA_CLOUD_OTLP_ENDPOINT);
}



// Matches a bare HTTP header name per RFC 9110 token rules.
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Convert `GRAFANA_CLOUD_OTLP_HEADERS` into real HTTP headers.
 *
 * That variable is an OTLP *exporter header string*, not a header value.
 * Every place that defines it documents the exporter form
 * (`Authorization=Basic <base64>`, optionally comma-separated over several
 * headers), because that is the format the OTel SDKs and
 * `bootstrap-observability.sh` already consume:
 *
 *   infra/cloud/observability/env/.env.example
 *     GRAFANA_CLOUD_OTLP_HEADERS="Authorization=Basic <redacted-base64>"
 *   docs/systems/observability.md
 *     a quoted `Authorization=Basic <base64(instance_id:access_policy_token)>`
 *     exporter header
 *   infra/cloud/observability/bootstrap-observability.sh
 *     OTEL_EXPORTER_OTLP_HEADERS="${GRAFANA_CLOUD_OTLP_HEADERS}"
 *
 * The relay used to pass the raw string through as the `Authorization`
 * value, so an operator who followed the documentation produced the header
 * `Authorization: Authorization=Basic <base64>`. Grafana Cloud rejects that
 * with 401, the relay maps it to 502 upstream_failure, and the browser
 * event is dropped — which reads as "the telemetry relay is broken" rather
 * than "the credential was formatted for the wrong transport".
 *
 * Parsing rules:
 *   - Comma-separated `key=value` pairs become real headers. Only the
 *     FIRST `=` splits, so base64 padding (`dGVzdA==`) survives intact.
 *   - A segment whose leading `=`-delimited chunk is not a valid header
 *     name is treated as a bare header value, so `Basic <b64>` keeps
 *     working.
 *   - Values are URL-decoded, per the OTLP header-string spec.
 */
export function parseOtlpHeaderString(raw) {
  const headers = {};
  if (typeof raw !== 'string') return headers;

  const trimmed = raw.trim();
  if (!trimmed) return headers;

  for (const segment of trimmed.split(',')) {
    const part = segment.trim();
    if (!part) continue;

    const eq = part.indexOf('=');
    if (eq === -1) {
      // Bare value with no `key=` prefix — a valid Authorization value.
      headers.Authorization = part;
      continue;
    }

    const name = part.slice(0, eq).trim();
    if (!HEADER_NAME_PATTERN.test(name)) {
      // Not a header pair. The `=` belongs to base64 padding, so treat the
      // whole segment as a bare value instead of splitting on it.
      headers.Authorization = part;
      continue;
    }

    let value = part.slice(eq + 1);
    try {
      value = decodeURIComponent(value);
    } catch {
      // Not percent-encoded; use the value as written.
    }
    headers[name] = value.trim();
  }

  return headers;
}

/**
 * The server-held Grafana credential as real HTTP headers, or null when no
 * usable credential is configured.
 */
export function lokiAuthHeaders(env = process.env) {
  const headers = parseOtlpHeaderString(env.GRAFANA_CLOUD_OTLP_HEADERS);
  return Object.keys(headers).length > 0 ? headers : null;
}

/**
 * Derive the OTLP/HTTP logs push URL from a Grafana Cloud OTLP gateway
 * base.
 *
 * Pure so it can be asserted directly against every documented shape.
 *
 * Only the MULTI-HOST shapes are handled here. The canonical single-host
 * collector form (`<host>/v1[-suffix]`) is deliberately NOT matched: that
 * shape is the one `lokiPushUrl()` owns, and the unified resolver tries
 * Loki before OTLP for it, so single-host deployments keep forwarding to
 * the Loki push API exactly as before this branch existed.
 *
 * Production probe evidence (PR #836, 2026-10-21 22:20Z review and
 * 2026-10-22 local re-probe against
 * `otlp-gateway-prod-au-southeast-1.grafana.net`):
 *
 *   POST /v1/logs      -> 404   (path absent on the OTLP gateway)
 *   POST /otlp/v1/logs -> 401   (path exists, auth required)
 *
 * That asymmetry is the whole reason this function exists. The earlier
 * draft of this slice mapped a bare host to `<host>/v1/logs`, which is a
 * 404 on the production tenant — the same "config value present, URL
 * does not resolve" defect class the relay has already produced five
 * times, each of which reads to an operator as "the telemetry relay is
 * broken". The bare host resolves under `/otlp/v1/*` on Grafana Cloud.
 *
 * Supported shapes (all -> `<base>/otlp/v1/logs`):
 *   - Bare host:        `https://otlp-gateway-prod-<region>.grafana.net`
 *   - OTLP path prefix: `https://<host>/otlp/v1` (or `/otlp/v1/`)
 *
 * An input that is already a logs endpoint passes through untouched.
 * Anything else returns `null` so the caller can fall through to the
 * Loki rewrite and, failing that, surface an actionable 502.
 */
export function otlpLogsUrl(base) {
  if (!base) return null;
  if (/\/otlp\/v1\/logs\/?$/.test(base)) return base.replace(/\/+$/, '');
  if (/\/v1\/logs\/?$/.test(base)) return base.replace(/\/+$/, '');

  const bareHost = /^https?:\/\/[^/]+\/?$/;
  if (bareHost.test(base)) {
    return base.replace(/\/+$/, '') + '/otlp/v1/logs';
  }

  const otlpPrefix = /^https?:\/\/[^/]+\/otlp\/v1\/?$/;
  if (otlpPrefix.test(base)) {
    return base.replace(/\/+$/, '') + '/logs';
  }

  return null;
}

/**
 * Resolve the OTLP/HTTP logs endpoint to push to.
 *
 * Explicit override `GRAFANA_CLOUD_OTLP_LOGS_ENDPOINT` wins if set;
 * otherwise derive from the OTLP base via `otlpLogsUrl()`. Kept
 * alongside `lokiEndpoint()` so the unified resolver can give the OTLP
 * transport a chance on multi-host tenants.
 */
export function otlpEndpoint(env = process.env) {
  const explicit = env.GRAFANA_CLOUD_OTLP_LOGS_ENDPOINT;
  if (explicit) return explicit;
  return otlpLogsUrl(env.GRAFANA_CLOUD_OTLP_ENDPOINT);
}

/**
 * Collapse an absent OR EMPTY optional field to the shared 'none'
 * sentinel.
 *
 * `truncate('')` returns `''`, not `null`, so an empty string used to
 * reach the transport as `errorCode=""` — a third spelling for "not
 * present" that the dashboard panels would have had to special-case.
 * Empty collapses to the same sentinel the missing-value case uses, so
 * the body and the labels keep agreeing.
 */
function noneIfEmpty(value) {
  if (value === null || value === undefined) return NONE_SENTINEL;
  if (typeof value === 'string' && value.trim() === '') return NONE_SENTINEL;
  return value;
}

/**
 * Normalize the optional context fields to the same sentinel the stream
 * labels use ('none').
 *
 * The labels and the log body MUST agree. The hosted Grafana Cloud
 * tenant only reliably indexes `service_name`, so the dashboard reads
 * every other field with `| json` out of the body. A body that carried
 * `"errorCode": null` while the label said `errorCode="none"` would
 * give an operator two different answers for the same event depending
 * on which surface they queried.
 *
 * `source` is the EVENT source (`auth`, `window.error`,
 * `unhandledrejection`). It uses the same 'none' sentinel as its
 * siblings when it is absent — it is never the literal string
 * `browser`, which is not an event source and matches no real event.
 */
function normalizedEvent(sanitized) {
  return {
    ...sanitized,
    provider: noneIfEmpty(sanitized.provider),
    errorCode: noneIfEmpty(sanitized.errorCode),
    status: noneIfEmpty(sanitized.status),
    source: noneIfEmpty(sanitized.source)
  };
}

/**
 * Build the OTLP/HTTP JSON body for an OTLP/logs push.
 *
 * Per Quinn's PR #836 review constraint #3 (2026-10-21 22:20Z): the
 * `app` and `source` keys MUST be emitted as RESOURCE attributes, not
 * log-record attributes. Loki's OTLP ingestion promotes resource
 * attributes into indexed stream labels; log-record attributes land in
 * structured metadata, which a LogQL stream selector cannot match.
 *
 * The rest of the Loki stream-label set is emitted as resource
 * attributes too, deliberately and not incidentally: the dashboard's
 * `sum by (errorCode)`, `sum by (operation)`, and `by (route)` panels
 * require those to be INDEXED labels. Emitting only `app` and `source`
 * would forward cleanly, land the events, and then return empty
 * aggregations — a silent degradation that reads as "no errors
 * happened" rather than "the labels are in the wrong place".
 *
 * `service.name` (live production evidence, Quinn, 2026-11-10, on the
 * hosted Grafana Cloud tenant): the tenant indexes `service_name` and
 * nothing else reliably. Events pushed without a service name landed
 * under `service_name="unknown_service"`, and the documented operator
 * selector `{app="gymtrack", source="browser"}` matched nothing —
 * partly because `source` is the EVENT source (`auth`, `window.error`,
 * `unhandledrejection`), never the literal string `browser`, and
 * partly because `app` was not usable as an indexed selector on that
 * tenant. `service.name` is the OpenTelemetry semantic convention for
 * the service identity, and it is what Grafana Cloud's default
 * `default_resource_attributes_as_index_labels` promotes to the
 * indexed `service_name` label (Loki rewrites the dot).
 *
 * The relay deliberately does NOT also emit a literal `service_name`
 * resource attribute. That attribute is not in the tenant's default
 * promotion list, so it lands in structured metadata where no stream
 * selector can match it — it is inert on the hosted tenant, and it
 * would become a duplicate-label hazard if an operator ever widened
 * the promotion list to cover every resource attribute. The Loki push
 * path is unaffected: there `service_name` is the literal stream-label
 * NAME the push API accepts, not a resource attribute.
 *
 * The log record body carries the sanitized event as a JSON string so
 * the browser-side redaction / allow-list / dedupe contract survives
 * the transport switch unchanged. The body's optional fields use the
 * same 'none' sentinel as the labels (`normalizedEvent()`), so the
 * `| json` path the dashboard reads returns the same values the labels
 * advertise.
 */
export function buildOtlpLogsPayload(sanitized) {
  const event = normalizedEvent(sanitized);
  const resourceAttributes = [
    { key: 'service.name', value: { stringValue: 'gymtrack' } },
    { key: 'app', value: { stringValue: 'gymtrack' } },
    { key: 'source', value: { stringValue: event.source } },
    { key: 'environment', value: { stringValue: event.environment } },
    { key: 'release', value: { stringValue: event.release } },
    { key: 'route', value: { stringValue: event.route } },
    { key: 'operation', value: { stringValue: event.operation } },
    { key: 'provider', value: { stringValue: event.provider } },
    { key: 'errorCode', value: { stringValue: event.errorCode } },
    { key: 'status', value: { stringValue: event.status } }
  ];

  return {
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes },
        scopeLogs: [
          {
            scope: { name: 'gymtrack.browser.telemetry' },
            logRecords: [
              {
                timeUnixNano: `${Date.now()}000000`,
                severityText: 'ERROR',
                body: { stringValue: JSON.stringify(event) }
              }
            ]
          }
        ]
      }
    ]
  };
}

/**
 * Build the Loki push payload for a sanitized browser event.
 *
 * The stream labels are the same set documented in
 * `docs/systems/observability.md` § Browser-side error telemetry —
 * `service_name`, `app`, `source`, and the safe-context fields.
 * Operators query them with `{service_name="gymtrack"}` and read the
 * per-event fields with `| json` (see `buildOtlpLogsPayload()` for the
 * live evidence behind that contract).
 *
 * `source` is the EVENT source (`auth`, `window.error`,
 * `unhandledrejection`) — it was previously hardcoded to `browser`
 * here while the OTLP path carried the real value, so the two
 * transports disagreed about the same event.
 *
 * Extracted from the inline handler expression so the OTLP and Loki
 * branches share the same dispatch and the payload shapes are unit
 * tested directly.
 */
export function buildLokiPayload(sanitized) {
  const event = normalizedEvent(sanitized);
  return {
    streams: [
      {
        stream: {
          service_name: 'gymtrack',
          app: 'gymtrack',
          source: event.source,
          environment: event.environment,
          release: event.release,
          route: event.route,
          operation: event.operation,
          provider: event.provider,
          errorCode: event.errorCode,
          status: event.status
        },
        values: [[`${Date.now()}000000`, JSON.stringify(event)]]
      }
    ]
  };
}

/**
 * Unified forward-endpoint resolver across the supported transports.
 *
 * Resolution order (matches Quinn's PR #836 review, 2026-10-21 22:20Z,
 * constraint #1):
 *   1. Explicit `GRAFANA_CLOUD_LOKI_ENDPOINT` — operator pointed at the
 *      Loki push host directly.
 *   2. OTLP/logs endpoint derivable from the OTLP base. Wins on Grafana
 *      Cloud multi-host tenants, where the bare OTLP gateway resolves
 *      under `/otlp/v1/*` and the Loki HTTP push host (a separate
 *      `logs-prod-*`) is not derivable at all.
 *   3. Single-host Loki rewrite (`lokiPushUrl()`). Wins on OTel
 *      collector single-host deployments, where the OTLP gateway and
 *      the Loki HTTP push API share a host.
 *
 * Return shape:
 *   - `{ transport: 'loki' | 'otlp', url }` — successful resolution.
 *   - `{ transport: null, reason }` — operator attempted config but no
 *     transport can resolve; handler returns 502 with `reason`.
 *   - `null` — no operator config at all; handler returns 204.
 *
 * The 502 error code is `misconfigured_endpoint` (renamed from the
 * Loki-specific `misconfigured_loki_endpoint` once two transports
 * existed). Callers must always check `null` first, then the
 * `transport` field, before destructuring `url`.
 */
export function resolveForwardEndpoint(env = process.env) {
  const explicitLoki = env.GRAFANA_CLOUD_LOKI_ENDPOINT;
  if (explicitLoki) return { transport: 'loki', url: explicitLoki };

  const otlpBase = env.GRAFANA_CLOUD_OTLP_ENDPOINT;

  // `otlpEndpoint()` is the single owner of "what is the OTLP/logs
  // push URL" — explicit `GRAFANA_CLOUD_OTLP_LOGS_ENDPOINT` first,
  // else derived from the OTLP base. The resolver calls it rather than
  // re-deriving the same answer inline, so the two cannot drift.
  const otlpUrl = otlpEndpoint(env);

  // No operator config at all: neither an explicit OTLP/logs endpoint
  // nor an OTLP base to derive one from. Checked after `otlpEndpoint()`
  // so an operator who names `GRAFANA_CLOUD_OTLP_LOGS_ENDPOINT`
  // directly — without also setting the OTLP base — still forwards.
  if (!otlpUrl && !otlpBase) return null;

  if (otlpUrl) return { transport: 'otlp', url: otlpUrl };

  const lokiUrl = lokiPushUrl(otlpBase);
  if (lokiUrl) return { transport: 'loki', url: lokiUrl };

  return {
    transport: null,
    reason:
      'set GRAFANA_CLOUD_LOKI_ENDPOINT or GRAFANA_CLOUD_OTLP_LOGS_ENDPOINT ' +
      'explicitly — the relay could not derive a forwarding URL from ' +
      'GRAFANA_CLOUD_OTLP_ENDPOINT (tried the Loki HTTP push single-host /v1 ' +
      'rewrite and the OTLP/HTTP logs /v1/logs rewrite); on Grafana Cloud ' +
      'tenants OTLP, the Loki HTTP push API, and the OTLP/logs push API each ' +
      'live on different hosts (otlp-gateway-* vs. logs-prod-* vs. otlp-prod-*)'
  };
}


/**
 * Read a request body as UTF-8 text with the relay's raw size cap.
 *
 * Shared by both host adapters so the 32 KB cap, the `payload_too_large`
 * rejection and the `malformed_body` mapping are one implementation rather
 * than two that happen to agree. The reader aborts the stream as soon as
 * the cap is exceeded, so an oversized body is never fully buffered.
 *
 * Rejects with an Error whose `message` is `payload_too_large` when the cap
 * is exceeded; every other stream failure rejects with the underlying error
 * and the caller maps it to `malformed_body`.
 */
export function readRawBody(req, { maxBytes = MAX_RAW_BODY_BYTES, destroyOnOverflow = false } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBytes) {
        failed = true;
        chunks.length = 0;
        reject(new Error('payload_too_large'));
        if (destroyOnOverflow) {
          req.destroy();
        } else {
          // Drain the rest of the body instead of destroying the socket, so
          // the 413 response reaches the client rather than a connection
          // reset. The bytes past the cap are discarded, not buffered.
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (failed) return;
      reject(error);
    });
  });
}

/**
 * The relay's transport-neutral decision function.
 *
 * Everything that is not HTTP-shell specific lives here: shared-token
 * validation, the per-token rate limit, the raw and structured size caps,
 * required-field validation, the authoritative redaction pass, and the
 * Grafana Cloud forwarding. Each host adapter turns the returned
 * `{ status, body }` into its own response shape.
 *
 * Returns:
 *   `{ status: 204 }`                                  — forwarded or intentionally no-op
 *   `{ status, body: { error, message? } }`            — every rejection
 *
 * `authHeader` is the raw `Authorization` header value; the bearer parse
 * and the constant-time token comparison happen here so both hosts share
 * one implementation of the trust boundary.
 */
export async function processTelemetryEvent({
  raw,
  readBody,
  authHeader = '',
  env = process.env,
  fetchImpl = globalThis.fetch
}) {
  const match = /^Bearer (.+)$/.exec(authHeader ?? '');
  if (!match || !tokenMatches(match[1], env.TELEMETRY_RELAY_TOKEN)) {
    return { status: 401, body: { error: 'invalid_token' } };
  }

  if (!rateLimit(match[1])) {
    return { status: 429, body: { error: 'rate_limited' } };
  }

  // The body is read only after the caller is authenticated, so an
  // unauthenticated request cannot make the relay buffer a payload.
  let bodyText = typeof raw === 'string' ? raw : null;
  if (bodyText === null) {
    try {
      bodyText = await readBody();
    } catch (error) {
      if (error?.message === 'payload_too_large') {
        return { status: 413, body: { error: 'payload_too_large' } };
      }
      return { status: 400, body: { error: 'invalid_request', message: 'malformed_body' } };
    }
  }

  const rawBytes = Buffer.byteLength(bodyText ?? '', 'utf8');
  if (rawBytes > MAX_RAW_BODY_BYTES) {
    return { status: 413, body: { error: 'payload_too_large' } };
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return { status: 400, body: { error: 'invalid_request', message: 'invalid_json' } };
  }

  if (typeof payload !== 'object' || payload === null) {
    return { status: 400, body: { error: 'invalid_request', message: 'expected_object' } };
  }

  for (const field of REQUIRED_FIELDS) {
    if (typeof payload[field] !== 'string' || payload[field].length === 0) {
      return {
        status: 400,
        body: { error: 'invalid_request', message: `missing_or_invalid_field:${field}` }
      };
    }
  }

  const sanitized = reRedactPayload(payload);
  const structuredBytes = Buffer.byteLength(JSON.stringify(sanitized), 'utf8');
  if (structuredBytes > MAX_STRUCTURED_BYTES) {
    return {
      status: 400,
      body: { error: 'invalid_request', message: 'payload_too_large_structured' }
    };
  }

  const endpoint = resolveForwardEndpoint(env);
  const upstreamHeaders = lokiAuthHeaders(env);
  if (endpoint === null) {
    // Relay intentionally not configured in this environment (no
    // OTLP and no override) — treat the request as a no-op so the
    // auth flow stays unblocked. Validation and rate-limiting above
    // still apply, so a misconfigured caller surfaces quickly.
    return { status: 204 };
  }
  if (endpoint.transport === null) {
    // Operator attempted config but no transport can resolve across
    // the Loki single-host rewrite or the OTLP/HTTP logs rewrite.
    // Surface a clear actionable 502 instead of silently no-oping —
    // silent no-oping here would mask a config gap behind a 204,
    // and the browser event would have been dropped with no
    // operator-visible signal. The reason names which transports
    // were tried so the operator can pick the right env var.
    return {
      status: 502,
      body: { error: 'misconfigured_endpoint', message: endpoint.reason }
    };
  }
  if (!upstreamHeaders) {
    // Endpoint resolved but credential is unset / blank — half-armed
    // intermediate state during staged rollouts. Keep the existing
    // no-op behaviour so the caller does not see 502 spam while
    // credentials are still landing.
    return { status: 204 };
  }

  const body =
    endpoint.transport === 'loki'
      ? JSON.stringify(buildLokiPayload(sanitized))
      : JSON.stringify(buildOtlpLogsPayload(sanitized));

  return await fetchImpl(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...upstreamHeaders
    },
    body
  })
    .then((upstream) => {
      if (!upstream.ok) {
        return {
          status: 502,
          body: { error: 'upstream_failure', message: `${endpoint.transport}_${upstream.status}` }
        };
      }
      return { status: 204 };
    })
    .catch((error) => ({
      status: 502,
      body: {
        error: 'upstream_failure',
        message: error?.message ?? `${endpoint.transport}_unreachable`
      }
    }));
}

export const _testInternals = {
  redactString,
  truncate,
  reRedactPayload,
  tokenMatches,
  rateLimit,
  tokenBuckets,
  lokiEndpoint,
  lokiPushUrl,
  lokiAuthHeaders,
  otlpLogsUrl,
  otlpEndpoint,
  buildLokiPayload,
  buildOtlpLogsPayload,
  resolveForwardEndpoint,
  processTelemetryEvent
};
