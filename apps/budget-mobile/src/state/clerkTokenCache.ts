import * as SecureStore from 'expo-secure-store';

/**
 * Clerk's SecureStore cache survives an iOS app deletion, so a value written by an
 * older build can wedge every later launch even after a 'clean reinstall'.
 * The cache is deliberately forgiving: a cache miss or a cache read failure must
 * never take the launch path down with it.
 */

const SECURE_STORE_OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

/** Clerk's cached client JWT. It caches a derivable value, so dropping it is invisible to the user. */
export const CLERK_CLIENT_JWT_KEY = '__clerk_client_jwt';

const CLIENT_JWT_SCRUB_MARKER = 'budget-mobile.clerk-client-jwt-scrubbed.v1';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64Url(input: string): string {
  const cleaned = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = cleaned + '='.repeat((4 - (cleaned.length % 4)) % 4);
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const char of padded) {
    const index = BASE64_CHARS.indexOf(char);
    if (index < 0) continue;
    buffer = buffer * 64 + index;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      const divisor = Math.pow(2, bits);
      out += String.fromCharCode(Math.floor(buffer / divisor) % 256);
      buffer = buffer % divisor;
    }
  }
  return out;
}

/**
 * Returns the expiry of a JWT in epoch milliseconds, or null when the value is not a
 * JWT we can judge. A null result means 'do not delete it': a cached value is only
 * dropped when we can prove it is expired.
 */
export function jwtExpiryMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(decodeBase64Url(parts[1]));
    if (!payload || typeof payload.exp !== 'number') return null;
    return payload.exp * 1000;
  } catch {
    return null;
  }
}

export function isExpiredJwt(value: string | null | undefined, skewSeconds = 60): boolean {
  const expiry = jwtExpiryMs(value);
  if (expiry === null) return false;
  return expiry <= Date.now() + skewSeconds * 1000;
}

async function deleteQuietly(key: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(key, SECURE_STORE_OPTIONS);
  } catch {
    /* the cache is best-effort; a failed delete must not throw */
  }
}

/**
 * Removes a stale cached client JWT once per install. The keychain entry survives
 * app deletion on iOS, so without this a build that wrote a bad value keeps failing
 * to launch on every reinstall until the device is erased.
 */
export async function scrubClerkClientJwtOnce(): Promise<string[]> {
  try {
    const marker = await SecureStore.getItemAsync(CLIENT_JWT_SCRUB_MARKER, SECURE_STORE_OPTIONS);
    if (marker === '1') return [];
    const removed: string[] = [];
    const existing = await SecureStore.getItemAsync(CLERK_CLIENT_JWT_KEY, SECURE_STORE_OPTIONS);
    if (existing !== null && existing !== undefined) removed.push(CLERK_CLIENT_JWT_KEY);
    await deleteQuietly(CLERK_CLIENT_JWT_KEY);
    await SecureStore.setItemAsync(CLIENT_JWT_SCRUB_MARKER, '1', SECURE_STORE_OPTIONS);
    return removed;
  } catch (error) {
    console.warn('[budget-mobile] clerk client jwt scrub skipped', error);
    return [];
  }
}

export type HardenedTokenCache = {
  getToken: (key: string) => Promise<string | null>;
  saveToken: (key: string, token: string) => Promise<void>;
  clearToken: (key: string) => Promise<void>;
};

export function createHardenedTokenCache(): HardenedTokenCache {
  return {
    async getToken(key: string): Promise<string | null> {
      try {
        const value = await SecureStore.getItemAsync(key, SECURE_STORE_OPTIONS);
        if (value === null || value === undefined) return null;
        if (isExpiredJwt(value)) {
          await deleteQuietly(key);
          return null;
        }
        return value;
      } catch (error) {
        console.warn('[budget-mobile] token cache read failed, treating as absent', error);
        await deleteQuietly(key);
        return null;
      }
    },
    async saveToken(key: string, token: string): Promise<void> {
      try {
        await SecureStore.setItemAsync(key, token, SECURE_STORE_OPTIONS);
      } catch (error) {
        console.warn('[budget-mobile] token cache write failed', error);
      }
    },
    async clearToken(key: string): Promise<void> {
      await deleteQuietly(key);
    }
  };
}

export const hardenedTokenCache = createHardenedTokenCache();
