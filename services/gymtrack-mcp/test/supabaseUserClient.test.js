import { beforeEach, describe, expect, it, vi } from 'vitest';

// The anon key IS the identity contract this PR ships: the caller read must
// run with the anon key so RLS applies. A service-role key there would bypass
// RLS, resolve no row, and reintroduce the defect M6 exists to fix - with
// every other test in the suite still green. These tests assert on the
// ARGUMENTS handed to `createClient`, so a key swap fails here.
const { createClientMock } = vi.hoisted(() => ({
  createClientMock: vi.fn((url, key, options) => ({ url, key, options }))
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args) => createClientMock(...args)
}));

import { createClient } from '@supabase/supabase-js';
import {
  SUPABASE_ANON_KEY_ENV,
  SupabaseUserClientError,
  createSupabaseUserClient
} from '../src/supabase.js';

const ENV = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key-value',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key-value'
};

describe('gymtrack-mcp user-scoped client — the anon key is the contract', () => {
  beforeEach(() => {
    createClientMock.mockClear();
    createClientMock.mockImplementation((url, key, options) => ({ url, key, options }));
  });

  it('calls createClient with the ANON key, never the service-role key', () => {
    createSupabaseUserClient('caller-session-jwt', ENV);

    expect(createClientMock).toHaveBeenCalledTimes(1);
    const [url, key] = createClientMock.mock.calls[0];
    expect(url).toBe('https://project.supabase.co/');
    expect(key).toBe(ENV[SUPABASE_ANON_KEY_ENV]);
    // The decisive assertions: the key argument must not be the service-role
    // key, and it must not merely LOOK like one.
    expect(key).not.toBe(ENV.SUPABASE_SERVICE_ROLE_KEY);
    expect(key).not.toContain('service-role');
  });

  it('passes the caller access token in the options object', async () => {
    createSupabaseUserClient('caller-session-jwt', ENV);

    const options = createClientMock.mock.calls[0][2];
    expect(options).toBeTruthy();
    expect(typeof options.accessToken).toBe('function');
    await expect(options.accessToken()).resolves.toBe('caller-session-jwt');
    expect(options.auth).toMatchObject({
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    });
  });

  it('throws SupabaseUserClientError when the anon key is missing', () => {
    const env = { ...ENV };
    delete env[SUPABASE_ANON_KEY_ENV];

    expect(() => createSupabaseUserClient('caller-session-jwt', env)).toThrow(SupabaseUserClientError);
    try {
      createSupabaseUserClient('caller-session-jwt', env);
    } catch (error) {
      expect(error.reason).toBe('missing_anon_key');
    }
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('throws SupabaseUserClientError when the anon key is blank', () => {
    expect(() =>
      createSupabaseUserClient('caller-session-jwt', { ...ENV, [SUPABASE_ANON_KEY_ENV]: '   ' })
    ).toThrow(SupabaseUserClientError);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('throws SupabaseUserClientError when the caller token is missing or blank', () => {
    expect(() => createSupabaseUserClient(undefined, ENV)).toThrow(SupabaseUserClientError);
    expect(() => createSupabaseUserClient('', ENV)).toThrow(SupabaseUserClientError);
    expect(() => createSupabaseUserClient('   ', ENV)).toThrow(SupabaseUserClientError);
    expect(createClientMock).not.toHaveBeenCalled();
  });
});
