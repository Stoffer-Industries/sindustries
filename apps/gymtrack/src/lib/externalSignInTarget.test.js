import { describe, it, expect } from 'vitest';
import {
  ALLOWED_EXTERNAL_SIGN_IN_ORIGINS,
  clerkRedirectUrlFor,
  externalSignInSearchFrom,
  isAllowedExternalSignInOrigin,
  readExternalSignInTarget
} from './externalSignInTarget.js';

describe('the cross-app sign-in destination', () => {
  it('reads the destination Clerk appended for an allow-listed frontend', () => {
    const target = readExternalSignInTarget(
      '?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F%3Fboard%3D1'
    );
    expect(target).toBe('https://tasks.sindustries.co.nz/?board=1');
  });

  it('refuses a destination on any other origin', () => {
    expect(readExternalSignInTarget('?redirect_url=https%3A%2F%2Fattacker.example%2Fsteal')).toBeNull();
  });

  it('refuses a relative destination, which would land on this origin', () => {
    expect(readExternalSignInTarget('?redirect_url=%2Fworkout')).toBeNull();
  });

  it('refuses a destination with no query parameter at all', () => {
    expect(readExternalSignInTarget('')).toBeNull();
    expect(readExternalSignInTarget('?other=1')).toBeNull();
  });

  it('refuses a malformed destination instead of throwing', () => {
    expect(readExternalSignInTarget('?redirect_url=http%3A%2F%2F%2F')).toBeNull();
  });

  it('allows exactly the frontends that share this Clerk instance', () => {
    expect(isAllowedExternalSignInOrigin('https://tasks.sindustries.co.nz')).toBe(true);
    expect(isAllowedExternalSignInOrigin('https://mission-control.sindustries.co.nz')).toBe(true);
    expect(isAllowedExternalSignInOrigin('https://gymtrack.sindustries.co.nz')).toBe(false);
    expect(isAllowedExternalSignInOrigin('https://tasks.sindustries.co.nz.evil.example')).toBe(false);
    expect(ALLOWED_EXTERNAL_SIGN_IN_ORIGINS.has('https://tasks.sindustries.co.nz')).toBe(true);
  });
});

describe('the redirect URL Clerk is given', () => {
  it('keeps an internal destination on this origin', () => {
    expect(clerkRedirectUrlFor('/history?tab=logs', 'https://gymtrack.sindustries.co.nz'))
      .toBe('https://gymtrack.sindustries.co.nz/history?tab=logs');
  });

  it('never hands Clerk a cross-origin destination', () => {
    // Clerk refuses a redirect URL that is not on the instance's allow
    // list, so a cross-app destination must not reach it: the sign-in
    // would fail outright whenever that origin is not allow-listed in the
    // Clerk dashboard.
    expect(clerkRedirectUrlFor('https://tasks.sindustries.co.nz/board', 'https://gymtrack.sindustries.co.nz'))
      .toBe('https://gymtrack.sindustries.co.nz/workout');
  });

  it('treats a relative destination as an internal destination', () => {
    expect(clerkRedirectUrlFor('/history', 'https://gymtrack.sindustries.co.nz'))
      .toBe('https://gymtrack.sindustries.co.nz/history');
  });

  it('falls back to this origin for a destination that cannot be parsed', () => {
    expect(clerkRedirectUrlFor('http://[', 'https://gymtrack.sindustries.co.nz'))
      .toBe('https://gymtrack.sindustries.co.nz/workout');
  });
});

describe('finding the query string Clerk actually used', () => {
  it('prefers an ordinary query string when present', () => {
    expect(externalSignInSearchFrom({ search: '?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F', hash: '' }))
      .toBe('?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F');
  });

  it('falls back to a query string hidden inside a hash route (verified live in production 2026-12-11)', () => {
    // Clerk's redirectToSignIn landed Mission Control visitors on
    // /login#/?redirect_url=... in production: location.search was empty
    // and the whole query lived inside the hash fragment.
    expect(
      externalSignInSearchFrom({
        search: '',
        hash: '#/?redirect_url=https%3A%2F%2Fmission-control.sindustries.co.nz%2F'
      })
    ).toBe('?redirect_url=https%3A%2F%2Fmission-control.sindustries.co.nz%2F');
  });

  it('returns an empty string when neither the search nor the hash carries a query', () => {
    expect(externalSignInSearchFrom({ search: '', hash: '' })).toBe('');
    expect(externalSignInSearchFrom({ search: '', hash: '#/workout' })).toBe('');
  });

  it('tolerates a missing location object', () => {
    expect(externalSignInSearchFrom({})).toBe('');
  });
});
