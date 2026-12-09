import { createClient } from '@supabase/supabase-js';

let cached = null;

/**
 * Server-side project URL contract.
 *
 * `SUPABASE_URL` is canonical for a server process. `VITE_SUPABASE_URL` is a
 * browser-prefixed name that a server should never be the primary source of
 * truth for — it is accepted as a documented fallback so an existing deploy
 * keeps working, but it logs a deprecation warning on every use.
 */
export const SUPABASE_URL_ENV = 'SUPABASE_URL';
export const SUPABASE_URL_FALLBACK_ENV = 'VITE_SUPABASE_URL';

/**
 * Raised when the project URL (or the service role key) is missing or does not
 * satisfy the shape contract. The `reason` is a stable, non-sensitive code —
 * never a URL, never a key.
 */
export class SupabaseConfigError extends Error {
  constructor(reason) {
    super('GymTrack MCP: Supabase project configuration is invalid.');
    this.name = 'SupabaseConfigError';
    this.code = 'supabase_config_invalid';
    this.reason = reason;
  }
}

function isLoopbackHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost')
  );
}

/**
 * Resolve and validate the Supabase project URL.
 *
 * Returns `{ ok: true, url, host, source }` or
 * `{ ok: false, reason, source, url: null, host: null }` where `reason` is one
 * of: missing_project_url | malformed_project_url | project_url_not_https |
 * missing_project_host | loopback_project_host.
 */
export function resolveSupabaseProject(env = process.env) {
  const canonical = env?.[SUPABASE_URL_ENV];
  const fallback = env?.[SUPABASE_URL_FALLBACK_ENV];
  const raw = canonical || fallback || '';
  const source = canonical ? SUPABASE_URL_ENV : fallback ? SUPABASE_URL_FALLBACK_ENV : null;

  if (!raw) {
    return { ok: false, reason: 'missing_project_url', source, url: null, host: null };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, reason: 'malformed_project_url', source, url: null, host: null };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'project_url_not_https', source, url: null, host: null };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'missing_project_host', source, url: null, host: null };
  }
  if (isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'loopback_project_host', source, url: null, host: null };
  }

  return { ok: true, reason: null, source, url: parsed.toString(), host: parsed.hostname };
}

export function createSupabaseAdminClient(env = process.env) {
  const project = resolveSupabaseProject(env);
  if (!project.ok) {
    throw new SupabaseConfigError(project.reason);
  }

  if (project.source === SUPABASE_URL_FALLBACK_ENV) {
    console.warn(
      `[gymtrack-mcp] ${SUPABASE_URL_FALLBACK_ENV} is deprecated for the MCP server; set ${SUPABASE_URL_ENV} instead.`
    );
  }

  const serviceKey = env?.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    throw new SupabaseConfigError('missing_service_role_key');
  }

  return createClient(project.url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

/**
 * A deferred Supabase client. The real client is built on first use so a
 * misconfigured project URL degrades the affected OAuth path (503
 * temporarily_unavailable) instead of crashing the process at boot.
 */
export function lazySupabaseAdminClient(env = process.env) {
  let real = null;
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (!real) real = createSupabaseAdminClient(env);
        const value = real[prop];
        return typeof value === 'function' ? value.bind(real) : value;
      }
    }
  );
}

export function supabaseAdminClient(env = process.env) {
  if (!cached) cached = createSupabaseAdminClient(env);
  return cached;
}

export function resetSupabaseAdminClientForTests() {
  cached = null;
}
