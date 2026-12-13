import { describe, it, expect } from 'vitest';
import { clerkSessionToken } from './clerkSessionToken.js';
describe('Clerk bearer token contract', () => {
  it('uses the encoded token, never the decoded JWT object', () => {
    const session = { lastActiveToken: { jwt: { claims: { sub: 'user_1' } }, getRawString: () => 'header.payload.signature' } };
    expect(clerkSessionToken(session)).toBe('header.payload.signature');
  });
  it('fails closed while no encoded token is available', () => {
    for (const session of [null, {}, { lastActiveToken: { jwt: {} } }, { lastActiveToken: { getRawString: () => ({}) } }, { lastActiveToken: { getRawString: () => '[object Object]' } }]) {
      expect(clerkSessionToken(session)).toBeNull();
    }
  });
});
