import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const vercelConfig = JSON.parse(
  readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8')
);

// Vercel applies `redirects` before `rewrites`, and both before the
// catch-all SPA rewrite is used for a path that no longer has a serverless
// function behind it. These helpers model that order closely enough to
// assert the routing outcome that matters: an `/api/agent/*` request must not
// fall through to the SPA shell.
function sourceToRegExp(source) {
  if (source.includes('(.*)')) {
    return { regex: new RegExp('^/(.*)$'), capture: true };
  }
  const [head, ...rest] = source.split('/:path*');
  const escapedHead = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (rest.length === 0) {
    return { regex: new RegExp(`^${escapedHead}$`), capture: false };
  }
  return { regex: new RegExp(`^${escapedHead}(?:/(.*))?$`), capture: true };
}

function expandDestination(destination, match) {
  return destination.replace(':path*', match || '');
}

function resolveRoute(path, { host = 'gymtrack.sindustries.co.nz' } = {}) {
  for (const redirect of vercelConfig.redirects || []) {
    const hostCondition = (redirect.has || []).find(
      (condition) => condition.type === 'host'
    );
    if (hostCondition) {
      const hostRegex = new RegExp(`^${hostCondition.value}$`);
      if (!hostRegex.test(host)) continue;
    }
    const { regex, capture } = sourceToRegExp(redirect.source);
    const match = regex.exec(path);
    if (!match) continue;
    return {
      kind: 'redirect',
      status: redirect.permanent ? 308 : 307,
      destination: expandDestination(redirect.destination, capture ? match[1] : '')
    };
  }
  for (const rewrite of vercelConfig.rewrites || []) {
    const { regex } = sourceToRegExp(rewrite.source);
    if (regex.test(path)) {
      return { kind: 'rewrite', destination: rewrite.destination };
    }
  }
  return { kind: 'static', destination: path };
}

describe('GymTrack production domain routing', () => {
  it('redirects the legacy Vercel hostname to the Clerk-compatible canonical domain', () => {
    expect(vercelConfig.redirects).toContainEqual({
      source: '/:path*',
      has: [
        {
          type: 'host',
          value: 'gymtrack-sigma-pied\\.vercel\\.app'
        }
      ],
      destination: 'https://gymtrack.sindustries.co.nz/:path*',
      permanent: true
    });
  });

  it('redirects the retired /api/agent/* surface to the Fly host', () => {
    expect(vercelConfig.redirects).toContainEqual({
      source: '/api/agent/:path*',
      destination: 'https://gymtrack-mcp.fly.dev/api/agent/:path*',
      permanent: true
    });
  });

  it('lists the agent redirect before the catch-all hostname redirect', () => {
    const sources = vercelConfig.redirects.map((redirect) => redirect.source);
    expect(sources.indexOf('/api/agent/:path*')).toBeLessThan(
      sources.indexOf('/:path*')
    );
  });

  it('resolves /api/agent/* to the Fly host instead of the SPA shell', () => {
    expect(resolveRoute('/api/agent/history')).toEqual({
      kind: 'redirect',
      status: 308,
      destination: 'https://gymtrack-mcp.fly.dev/api/agent/history'
    });
    expect(resolveRoute('/api/agent/exercises/Bench%20Press/progression')).toEqual({
      kind: 'redirect',
      status: 308,
      destination:
        'https://gymtrack-mcp.fly.dev/api/agent/exercises/Bench%20Press/progression'
    });
    expect(resolveRoute('/api/agent/planned-workouts').destination).not.toBe(
      '/index.html'
    );
  });

  it('keeps the SPA rewrite for paths that are not agent routes', () => {
    expect(resolveRoute('/workouts')).toEqual({
      kind: 'rewrite',
      destination: '/index.html'
    });
  });

  it('does not redirect the retained telemetry endpoint to the Fly host', () => {
    const resolved = resolveRoute('/api/telemetry');
    expect(resolved.destination).not.toContain('gymtrack-mcp.fly.dev');
  });
});
