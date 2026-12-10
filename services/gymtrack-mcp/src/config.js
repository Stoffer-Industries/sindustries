// Extra GymTrack web origins allowed to call the browser-facing routes.
// Comma separated, absolute http(s) origins.
export const WEB_ORIGIN_LIST_ENV = 'GYMTRACK_WEB_ORIGINS';

// Origins are compared as scheme + host + port, because that is exactly
// what the browser sends in the `Origin` header. A configured value with a
// trailing slash, a path or a query string is normalised away so
// `https://gymtrack.example/` still matches `Origin: https://gymtrack.example`.
// An unparseable entry throws instead of being dropped: a silently ignored
// origin is a silently blocked browser request, which is the failure mode
// this list exists to prevent.
export function parseWebOrigins(value) {
  if (value == null) return [];
  if (typeof value !== 'string') {
    throw new Error(`${WEB_ORIGIN_LIST_ENV} must be a comma-separated string.`);
  }
  const origins = [];
  for (const entry of value.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    let origin;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('unsupported protocol');
      origin = url.origin;
    } catch {
      throw new Error(
        `${WEB_ORIGIN_LIST_ENV} contains an invalid origin: "${trimmed}". ` +
          'Use absolute http(s) origins, comma separated (for example ' +
          '"https://gymtrack.example,https://gymtrack.example.co.nz").'
      );
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

export function loadConfig(env = process.env) {
  const issuer = env.GYMTRACK_MCP_ISSUER ?? `http://localhost:${env.GYMTRACK_MCP_PORT ?? '8787'}`;
  const appUrl = env.GYMTRACK_APP_URL ?? 'http://localhost:5173';
  const webOrigin = env.GYMTRACK_WEB_ORIGIN ?? new URL(appUrl).origin;
  // The CORS allow-list. `GYMTRACK_WEB_ORIGIN` stays the primary origin (and
  // stays allowed on its own, so the existing single-origin deployment keeps
  // working unchanged); `GYMTRACK_WEB_ORIGINS` adds further GymTrack web
  // origins on top. Task 6f49fd94 needs more than one: the canonical
  // production host and the legacy Vercel host that still serves the agent
  // consent flow both call this service.
  const webOrigins = [...new Set([webOrigin, ...parseWebOrigins(env[WEB_ORIGIN_LIST_ENV])])];

  return {
    port: Number(env.GYMTRACK_MCP_PORT ?? 8787),
    issuer,
    appUrl,
    webOrigin,
    webOrigins,
    accessTokenTtlSeconds: Number(env.GYMTRACK_MCP_ACCESS_TOKEN_TTL_SECONDS ?? 3600),
    refreshTokenTtlSeconds: Number(env.GYMTRACK_MCP_REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 90),
    authorizationCodeTtlSeconds: Number(env.GYMTRACK_MCP_AUTH_CODE_TTL_SECONDS ?? 600),
    oauthRateLimitMax: Number(env.GYMTRACK_MCP_OAUTH_RATE_LIMIT ?? 10),
    oauthRateLimitWindowMs: Number(env.GYMTRACK_MCP_OAUTH_RATE_WINDOW_MS ?? 60_000),
    // Agent-data endpoints relocated from Vercel to this service (task
    // 6f49fd94). `agentRateLimitMax` bounds a single caller per IP before
    // authentication; `agentIdentityRateLimitMax` bounds one authenticated
    // OAuth token so one noisy agent cannot spend the population's budget.
    agentRateLimitMax: Number(env.GYMTRACK_MCP_AGENT_RATE_LIMIT ?? 120),
    agentRateLimitWindowMs: Number(env.GYMTRACK_MCP_AGENT_RATE_WINDOW_MS ?? 60_000),
    agentIdentityRateLimitMax: Number(env.GYMTRACK_MCP_AGENT_IDENTITY_RATE_LIMIT ?? 600),
    // Browser telemetry relay (task 6f49fd94). The per-IP limit sits in
    // front of the relay's shared per-token limit so an unauthenticated
    // flood from one address is bounded before any body is read.
    telemetryRateLimitMax: Number(env.GYMTRACK_MCP_TELEMETRY_RATE_LIMIT ?? 120),
    telemetryRateLimitWindowMs: Number(env.GYMTRACK_MCP_TELEMETRY_RATE_WINDOW_MS ?? 60_000),
    protectedResourceMetadataUrl: `${issuer}/.well-known/oauth-protected-resource`
  };
}
