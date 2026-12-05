export function clerkConfig(env = import.meta.env) {
  const publishableKey = env.VITE_CLERK_PUBLISHABLE_KEY;
  const signInUrl = env.VITE_CLERK_SIGN_IN_URL;
  if (!publishableKey) throw new Error('VITE_CLERK_PUBLISHABLE_KEY is required');
  if (!signInUrl) throw new Error('VITE_CLERK_SIGN_IN_URL is required');
  return {
    publishableKey,
    signInUrl,
    afterSignOutUrl: window.location.origin
  };
}
