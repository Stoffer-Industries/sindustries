import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createSupabaseRepo } from '../src/repo.js';

const MIGRATION_PATH = fileURLToPath(
  new URL(
    '../../../apps/gymtrack/supabase/migrations/20261210050000_mcp_oauth_clerk_identity.sql',
    import.meta.url
  )
);

/**
 * A minimal Supabase client double. It records every table a read touched and
 * every write's column set, which is what the Clerk-identity contract is
 * about: which columns each OAuth row type actually carries.
 */
function createFakeSupabaseClient({ tables = {} } = {}) {
  const reads = [];
  const writes = [];

  const client = {
    reads,
    writes,
    from(table) {
      reads.push(table);
      const state = { table, mode: 'select', payload: null, filters: [] };

      const builder = {
        select() {
          return builder;
        },
        eq(col, value) {
          state.filters.push({ col, value });
          return builder;
        },
        is(col, value) {
          state.filters.push({ col, value });
          return builder;
        },
        limit() {
          return builder;
        },
        insert(payload) {
          state.mode = 'insert';
          state.payload = payload;
          return builder;
        },
        update(payload) {
          state.mode = 'update';
          state.payload = payload;
          return builder;
        },
        async single() {
          const rows = tables[state.table] ?? (tables[state.table] = []);

          if (state.mode === 'insert') {
            const row = { id: `row-${rows.length + 1}`, ...state.payload };
            rows.push(row);
            writes.push({ table: state.table, mode: 'insert', payload: state.payload, row });
            return { data: row, error: null };
          }

          if (state.mode === 'update') {
            const match = rows.find((row) =>
              state.filters.every(({ col, value }) => row[col] === value)
            );
            if (!match) return { data: null, error: { message: 'no rows updated' } };
            Object.assign(match, state.payload);
            writes.push({ table: state.table, mode: 'update', payload: state.payload, row: match });
            return { data: match, error: null };
          }

          const match = rows.find((row) =>
            state.filters.every(({ col, value }) => row[col] === value)
          );
          return { data: match ?? null, error: null };
        },
        async maybeSingle() {
          return builder.single();
        }
      };

      return builder;
    }
  };

  return client;
}

function makeRepo({ tables = {}, profiles = [], userClient } = {}) {
  const adminClient = createFakeSupabaseClient({ tables });
  const callerClient = userClient ?? createFakeSupabaseClient({ tables: { profiles } });
  const userClientCalls = [];

  const repo = createSupabaseRepo({
    client: adminClient,
    env: {
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      SUPABASE_ANON_KEY: 'test-anon-key'
    },
    userClientFactory: (accessToken) => {
      userClientCalls.push(accessToken);
      return callerClient;
    }
  });

  return { repo, adminClient, callerClient, userClientCalls };
}

describe('gymtrack-mcp Clerk identity — caller resolution', () => {
  it('resolves the caller to their own profile row with a user-scoped read', async () => {
    const { repo, adminClient, callerClient, userClientCalls } = makeRepo({
      profiles: [{ id: 'profile-uuid-1', clerk_user_id: 'user_2clerkSubject' }]
    });

    const profile = await repo.resolveCallerProfile('clerk-session-jwt');

    expect(profile).toEqual({ userId: 'profile-uuid-1', clerkUserId: 'user_2clerkSubject' });
    expect(userClientCalls).toEqual(['clerk-session-jwt']);
    // The read ran against the user-scoped client...
    expect(callerClient.reads).toContain('profiles');
    // ...and never against the service-role client, which bypasses RLS.
    expect(adminClient.reads).not.toContain('profiles');
  });

  it('resolves to null when the caller has no profile row', async () => {
    const { repo } = makeRepo({ profiles: [] });

    expect(await repo.resolveCallerProfile('clerk-session-jwt')).toBeNull();
  });

  it('reports a missing Clerk subject as a null clerkUserId, not as a row', async () => {
    const { repo } = makeRepo({ profiles: [{ id: 'profile-uuid-1', clerk_user_id: null }] });

    expect(await repo.resolveCallerProfile('clerk-session-jwt')).toEqual({
      userId: 'profile-uuid-1',
      clerkUserId: null
    });
  });
});

describe('gymtrack-mcp Clerk identity — the written column sets', () => {
  it('writes user_id and clerk_user_id on a new consent row', async () => {
    const { repo, adminClient } = makeRepo();

    await repo.upsertConsent({
      userId: 'profile-uuid-1',
      clerkUserId: 'user_2clerkSubject',
      clientId: 'openclaw',
      scope: 'workouts:read',
      grantedAt: new Date('2026-12-10T00:00:00.000Z')
    });

    const consentWrite = adminClient.writes.find(
      (write) => write.table === 'gymtrack_oauth_consents' && write.mode === 'insert'
    );
    expect(consentWrite).toBeDefined();
    expect(consentWrite.payload.user_id).toBe('profile-uuid-1');
    expect(consentWrite.payload.clerk_user_id).toBe('user_2clerkSubject');
  });

  it('backfills clerk_user_id on a consent row written before the repair', async () => {
    const { repo, adminClient } = makeRepo({
      tables: {
        gymtrack_oauth_consents: [
          {
            id: 'consent-1',
            user_id: 'profile-uuid-1',
            clerk_user_id: null,
            client_id: 'openclaw',
            scope: 'workouts:read',
            revoked_at: null
          }
        ]
      }
    });

    await repo.upsertConsent({
      userId: 'profile-uuid-1',
      clerkUserId: 'user_2clerkSubject',
      clientId: 'openclaw',
      scope: 'workouts:read',
      grantedAt: new Date('2026-12-10T00:00:00.000Z')
    });

    const consentWrite = adminClient.writes.find(
      (write) => write.table === 'gymtrack_oauth_consents' && write.mode === 'update'
    );
    expect(consentWrite).toBeDefined();
    expect(consentWrite.payload.clerk_user_id).toBe('user_2clerkSubject');
  });

  it('writes user_id and clerk_user_id on an authorization code', async () => {
    const { repo, adminClient } = makeRepo();

    await repo.createAuthorizationCode({
      consentId: 'consent-1',
      userId: 'profile-uuid-1',
      clerkUserId: 'user_2clerkSubject',
      clientId: 'openclaw',
      codeHash: 'hash',
      redirectUri: 'http://127.0.0.1:8789/callback',
      scope: 'workouts:read',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      expiresAt: new Date('2026-12-10T00:10:00.000Z')
    });

    const codeWrite = adminClient.writes.find(
      (write) => write.table === 'gymtrack_oauth_authorization_codes'
    );
    expect(codeWrite).toBeDefined();
    expect(codeWrite.payload.user_id).toBe('profile-uuid-1');
    expect(codeWrite.payload.clerk_user_id).toBe('user_2clerkSubject');
  });

  it('writes user_id and clerk_user_id on a token', async () => {
    const { repo, adminClient } = makeRepo();

    await repo.createToken({
      consentId: 'consent-1',
      userId: 'profile-uuid-1',
      clerkUserId: 'user_2clerkSubject',
      clientId: 'openclaw',
      scope: 'workouts:read',
      familyId: 'family-1',
      accessTokenHash: 'access-hash',
      refreshTokenHash: 'refresh-hash',
      accessTokenExpiresAt: new Date('2026-12-10T01:00:00.000Z'),
      refreshTokenExpiresAt: new Date('2026-12-13T00:00:00.000Z')
    });

    const tokenWrite = adminClient.writes.find((write) => write.table === 'gymtrack_oauth_tokens');
    expect(tokenWrite).toBeDefined();
    expect(tokenWrite.payload.user_id).toBe('profile-uuid-1');
    expect(tokenWrite.payload.clerk_user_id).toBe('user_2clerkSubject');
  });
});

describe('gymtrack-mcp Clerk identity — the rotation path', () => {
  it('carries clerk_user_id onto the rotated token row', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');

    const rotateFunction = sql.slice(
      sql.indexOf('create or replace function public.gymtrack_rotate_oauth_refresh_token')
    );
    const insertStatement = rotateFunction.slice(
      rotateFunction.indexOf('insert into public.gymtrack_oauth_tokens'),
      rotateFunction.indexOf('returning * into v_next;')
    );

    expect(insertStatement).toContain('clerk_user_id');
    expect(insertStatement).toContain('v_source.clerk_user_id');
  });

  it('returns clerk_user_id next to user_id from the consume function', () => {
    const sql = readFileSync(MIGRATION_PATH, 'utf8');

    expect(sql).toContain('drop function if exists public.gymtrack_consume_oauth_authorization_code');
    expect(sql).toContain('create function public.gymtrack_consume_oauth_authorization_code');
    expect(sql).toContain('return to_jsonb(v_code);');
    // The grants a drop removes are re-established on the recreated function.
    expect(sql).toContain(
      'grant execute on function public.gymtrack_consume_oauth_authorization_code(text, text, text, timestamptz) to service_role;'
    );
  });
});
