// Clerk's `jwt` is a decoded object, not an HTTP bearer credential.
export function clerkSessionToken(session) {
  const token = session?.lastActiveToken?.getRawString?.();
  return typeof token === 'string' && token.trim() && !/\s/.test(token) ? token : null;
}
