export function loadConfig(env = process.env) {
  const issuer = env.GYMTRACK_MCP_ISSUER ?? `http://localhost:${env.GYMTRACK_MCP_PORT ?? '8787'}`;
  const appUrl = env.GYMTRACK_APP_URL ?? 'http://localhost:5173';
  const webOrigin = env.GYMTRACK_WEB_ORIGIN ?? new URL(appUrl).origin;

  return {
    port: Number(env.GYMTRACK_MCP_PORT ?? 8787),
    issuer,
    appUrl,
    webOrigin,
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
