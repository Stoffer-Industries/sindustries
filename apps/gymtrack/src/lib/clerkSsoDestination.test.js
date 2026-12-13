import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clerkSsoCallbackUrlFor,
  clearClerkSsoDestination,
  consumeClerkSsoDestination,
  rememberClerkSsoDestination
} from './clerkSsoDestination.js';

/**
 * `sessionStorage` access throws a `SecurityError` on iOS Safari when
 * cookies are blocked, and in some private-browsing states. That throw used
 * to escape `rememberClerkSsoDestination()` before the provider's own
 * `try` block, which made the Google sign-in button a silent no-op
 * (task 7e7826c5). These tests pin the never-throw contract.
 */
function breakStorage(method) {
  vi.spyOn(Storage.prototype, method).mockImplementation(() => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  try {
    window.sessionStorage.clear();
  } catch {
    // storage may still be broken in the test that broke it
  }
  clearClerkSsoDestination();
});

describe('clerkSsoDestination', () => {
  it('remembers an internal destination and consumes it once', () => {
    rememberClerkSsoDestination('/history?tab=logs');
    expect(consumeClerkSsoDestination()).toBe('/history?tab=logs');
    expect(consumeClerkSsoDestination()).toBe('/workout');
  });

  it('rejects an off-site destination', () => {
    rememberClerkSsoDestination('https://evil.example/steal');
    expect(consumeClerkSsoDestination()).toBe('/workout');
  });

  it('carries a cross-app destination through the provider round trip', () => {
    // The visitor came from the Tasks app: the OAuth/SSO round trip
    // leaves this origin and comes back to the SSO callback, which then
    // sends the visitor to the app that started the flow.
    rememberClerkSsoDestination('https://tasks.sindustries.co.nz/board');
    expect(consumeClerkSsoDestination()).toBe('https://tasks.sindustries.co.nz/board');
  });

  it('puts a validated destination on the callback URL as a storage-independent fallback', () => {
    expect(clerkSsoCallbackUrlFor(
      'https://mission-control.sindustries.co.nz/',
      'https://gymtrack.sindustries.co.nz'
    )).toBe(
      'https://gymtrack.sindustries.co.nz/sso-callback?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F'
    );
  });

  it('consumes the callback URL destination before consulting storage', () => {
    rememberClerkSsoDestination('/workout');
    expect(
      consumeClerkSsoDestination(
        '?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F'
      )
    ).toBe('https://mission-control.sindustries.co.nz/');
    expect(consumeClerkSsoDestination()).toBe('/workout');
  });

  it('rejects a cross-app destination on an origin that is not allow-listed', () => {
    rememberClerkSsoDestination('https://tasks.sindustries.co.nz.evil.example/board');
    expect(consumeClerkSsoDestination()).toBe('/workout');
  });

  it('does not throw when sessionStorage.setItem is unavailable', () => {
    breakStorage('setItem');
    expect(() => rememberClerkSsoDestination('/history')).not.toThrow();
  });

  it('falls back to the in-memory destination when storage is unavailable', () => {
    rememberClerkSsoDestination('/history');
    breakStorage('getItem');
    expect(consumeClerkSsoDestination()).toBe('/history');
  });

  it('does not throw when sessionStorage.getItem is unavailable and no memory value exists', () => {
    breakStorage('getItem');
    expect(() => consumeClerkSsoDestination()).not.toThrow();
    expect(consumeClerkSsoDestination()).toBe('/workout');
  });

  it('does not throw when sessionStorage.removeItem is unavailable', () => {
    breakStorage('removeItem');
    expect(() => clearClerkSsoDestination()).not.toThrow();
  });
});
