/**
 * Global unit-test environment guard.
 *
 * src/middleware/requireSession.ts builds a real Clerk client at module-load
 * time whenever CLERK_SECRET_KEY is present in the environment, and then
 * calls the real `verifyToken` from @clerk/backend for any bearer token
 * that does not match a local session.
 *
 * That made the unit suite depend on an ambient secret. With a key exported,
 * the invalid-bearer tests in test/me.test.ts and test/session-middleware.test.ts
 * invoked the third-party SDK and printed `Clerk session resolution failed`
 * stack traces; a well-formed (but fake) JWT would have turned that into a
 * live network call to Clerk from the unit suite. CI never sets the key, so
 * CI and local runs behaved differently.
 *
 * Unit tests must never reach a real Clerk instance, so the key is removed
 * here, before any test file is imported. The one file that covers the Clerk
 * path (test/requireSession-clerk.test.ts) opts back in explicitly and mocks
 * @clerk/backend itself.
 */
delete process.env.CLERK_SECRET_KEY;
