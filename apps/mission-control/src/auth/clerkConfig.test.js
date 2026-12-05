import { describe, expect, it } from 'vitest';
import { clerkConfig } from './clerkConfig.js';

describe('Mission Control Clerk configuration', () => {
  it('shares the primary Clerk session via default same-root-domain auth (no satellite needed)', () => {
    expect(clerkConfig({
      VITE_CLERK_PUBLISHABLE_KEY: 'pk_test_shared',
      VITE_CLERK_SIGN_IN_URL: 'https://primary.example.test/sign-in'
    })).toMatchObject({
      publishableKey: 'pk_test_shared',
      signInUrl: 'https://primary.example.test/sign-in'
    });
  });

  it('fails closed when the publishable key is missing', () => {
    expect(() => clerkConfig({
      VITE_CLERK_SIGN_IN_URL: 'https://primary.example.test/sign-in'
    })).toThrow('VITE_CLERK_PUBLISHABLE_KEY is required');
  });

  it('fails closed when the sign-in URL is missing', () => {
    expect(() => clerkConfig({
      VITE_CLERK_PUBLISHABLE_KEY: 'pk_test_shared'
    })).toThrow('VITE_CLERK_SIGN_IN_URL is required');
  });
});
