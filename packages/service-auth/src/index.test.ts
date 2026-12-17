// @sindustries/service-auth — the boundary's own tests.
//
// The Clerk verification is MOCKED: this module's job is the ORDER and the
// OUTCOME of the checks (machine credential first, then issuer, then the
// subject allow-list, then the failure shapes), not Clerk's cryptography.
// A test that mocks the verifier and asserts the wrong credential still
// gets 401 is the test that matters here.

import { describe, expect, it, vi } from 'vitest';

const verifyToken = vi.fn();
vi.mock('@clerk/backend', () => ({
  verifyToken: (...args: unknown[]) => verifyToken(...args)
}));

const {
  AuthenticationFailure,
  createAuthenticator
} = await import('./index.ts');

const CREDENTIAL = 'a-machine-token-that-is-long-enough';
const CREDENTIALS = JSON.stringify([
  { token: CREDENTIAL, actor: 'auto_post_worker', approvalTypes: ['any'] }
]);
const AUTHORIZED_USERS = JSON.stringify([
  { clerkUserId: 'user_authorized', actor: 'quinn' }
]);

function request(authorization?: string) {
  return { headers: authorization ? { authorization } : {} } as never;
}

function authenticator(overrides: Partial<Parameters<typeof createAuthenticator>[0]> = {}) {
  return createAuthenticator({
    serviceCredentials: CREDENTIALS,
    serviceCredentialsName: 'TEST_SERVICE_CREDENTIALS',
    clerk: {
      issuer: 'https://issuer.example.test',
      authorizedUsers: AUTHORIZED_USERS,
      authorizedParties: ['https://app.example.test'],
      jwtKey: 'jwt-key'
    },
    forbiddenMessage: 'This account is not authorized for the test service',
    ...overrides
  });
}

describe('the machine-credential path', () => {
  it('resolves a matching bearer token to the service actor', async () => {
    verifyToken.mockReset();
    const principal = await authenticator().resolvePrincipal(
      request(`Bearer ${CREDENTIAL}`)
    );
    expect(principal).toEqual({
      actor: 'auto_post_worker',
      kind: 'service',
      approvalTypes: ['any']
    });
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('never sends a machine credential to Clerk verification', async () => {
    verifyToken.mockReset();
    verifyToken.mockRejectedValue(new Error('not a jwt'));
    await expect(
      authenticator().resolvePrincipal(request('Bearer wrong-token'))
    ).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
    expect(verifyToken).toHaveBeenCalledTimes(1);
  });
});

describe('the browser-credential path', () => {
  it('resolves an allow-listed subject to its actor', async () => {
    verifyToken.mockReset();
    verifyToken.mockResolvedValue({
      iss: 'https://issuer.example.test',
      sub: 'user_authorized'
    });
    const principal = await authenticator().resolvePrincipal(
      request('Bearer a-session-token')
    );
    expect(principal).toEqual({
      actor: 'quinn',
      clerkUserId: 'user_authorized',
      kind: 'clerk_session'
    });
  });

  it('rejects a token from another issuer with a 401', async () => {
    verifyToken.mockReset();
    verifyToken.mockResolvedValue({
      iss: 'https://other-issuer.example.test',
      sub: 'user_authorized'
    });
    await expect(
      authenticator().resolvePrincipal(request('Bearer a-session-token'))
    ).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
  });

  it('rejects a valid subject that is not allow-listed with a 403', async () => {
    verifyToken.mockReset();
    verifyToken.mockResolvedValue({
      iss: 'https://issuer.example.test',
      sub: 'user_not_allowed'
    });
    await expect(
      authenticator().resolvePrincipal(request('Bearer a-session-token'))
    ).rejects.toMatchObject({
      status: 403,
      code: 'AUTH_FORBIDDEN',
      message: 'This account is not authorized for the test service'
    });
  });

  it('passes the service authorized parties to the verifier', async () => {
    verifyToken.mockReset();
    verifyToken.mockResolvedValue({
      iss: 'https://issuer.example.test',
      sub: 'user_authorized'
    });
    await authenticator().resolvePrincipal(request('Bearer a-session-token'));
    expect(verifyToken).toHaveBeenCalledWith(
      'a-session-token',
      expect.objectContaining({
        jwtKey: 'jwt-key',
        authorizedParties: ['https://app.example.test']
      })
    );
  });

  it('uses the backend secret only when no JWT key is configured', async () => {
    verifyToken.mockReset();
    verifyToken.mockResolvedValue({
      iss: 'https://issuer.example.test',
      sub: 'user_authorized'
    });
    const withoutKey = authenticator({
      clerk: {
        issuer: 'https://issuer.example.test',
        authorizedUsers: AUTHORIZED_USERS,
        authorizedParties: [],
        secretKey: 'secret-key'
      }
    });
    await withoutKey.resolvePrincipal(request('Bearer a-session-token'));
    expect(verifyToken).toHaveBeenCalledWith(
      'a-session-token',
      expect.objectContaining({ secretKey: 'secret-key' })
    );
  });
});

describe('the failure shapes', () => {
  it('refuses a request with no credential', async () => {
    verifyToken.mockReset();
    await expect(authenticator().resolvePrincipal(request())).rejects.toMatchObject(
      { status: 401, code: 'AUTH_REQUIRED' }
    );
    expect(verifyToken).not.toHaveBeenCalled();
  });

  it('never leaks why a credential failed', async () => {
    verifyToken.mockReset();
    verifyToken.mockRejectedValue(new Error('jwt signature mismatch'));
    const failure = await authenticator()
      .resolvePrincipal(request('Bearer a-session-token'))
      .catch((error: unknown) => error as AuthenticationFailure);
    expect(failure).toBeInstanceOf(AuthenticationFailure);
    expect((failure as AuthenticationFailure).message).toBe(
      'A valid bearer credential is required'
    );
  });
});

describe('the credential store', () => {
  it('fails at build time when the store is not valid JSON', () => {
    expect(() =>
      createAuthenticator({
        serviceCredentials: '{not json',
        serviceCredentialsName: 'TEST_SERVICE_CREDENTIALS',
        clerk: {
          authorizedUsers: '[]',
          authorizedParties: []
        },
        forbiddenMessage: 'nope'
      })
    ).toThrow(/TEST_SERVICE_CREDENTIALS must be valid JSON/);
  });

  it('fails at build time when a credential row is malformed', () => {
    expect(() =>
      createAuthenticator({
        serviceCredentials: JSON.stringify([{ token: 'short' }]),
        serviceCredentialsName: 'TEST_SERVICE_CREDENTIALS',
        clerk: {
          authorizedUsers: '[]',
          authorizedParties: []
        },
        forbiddenMessage: 'nope'
      })
    ).toThrow(/TEST_SERVICE_CREDENTIALS\[0\] is invalid/);
  });
});
