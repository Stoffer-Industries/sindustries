import 'dotenv/config';
import { createApp } from './app.ts';
import { config, ConfigValidationError } from './config/env.ts';

const { PORT } = config;

/**
 * The API ENTRYPOINT refuses to start without browser verification
 * material.
 *
 * The requirement lives HERE, not in the shared config loader, because the
 * auto-post worker loads the same config from the same source tree and
 * never verifies a browser token: requiring a Clerk secret key in a queue
 * consumer would hand it a credential it never uses. The process that
 * authorizes browser requests is the one that must refuse to start without
 * the material to do it.
 *
 * Every failure is fail-closed: the API does not start in a state where it
 * would answer an authenticated request with a 401 it could have prevented,
 * and it never serves browser data in that state either.
 */
function assertBrowserAuthConfigured(): void {
  if (config.NODE_ENV !== 'production') return;

  const problems: string[] = [];
  if (!config.CLERK_JWT_KEY && !config.CLERK_SECRET_KEY) {
    problems.push(
      'CLERK_JWT_KEY or CLERK_SECRET_KEY is required in production'
    );
  }
  if (!config.CLERK_ISSUER) {
    problems.push('CLERK_ISSUER is required in production');
  }
  if (config.CORS_ALLOWED_ORIGINS.length === 0) {
    problems.push(
      'at least one authorized party (a CORS origin) is required in production'
    );
  }
  if (config.CORS_ALLOWED_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
    problems.push('production authorized parties must use HTTPS');
  }
  let authorizedUserCount = 0;
  try {
    const parsed = JSON.parse(config.CLERK_AUTHORIZED_USERS) as unknown;
    if (Array.isArray(parsed)) authorizedUserCount = parsed.length;
  } catch {
    // The config loader already refuses a malformed allow-list; this
    // process simply refuses to start as well.
  }
  if (authorizedUserCount === 0) {
    problems.push('at least one authorized Clerk subject is required in production');
  }
  if (problems.length > 0) {
    throw new ConfigValidationError(
      `browser authentication is not configured: ${problems.join('; ')}`
    );
  }
}

function start() {
  assertBrowserAuthConfigured();
  const app = createApp();
  app.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(
      `[content-scheduler-api] listening on http://localhost:${PORT} (env=${config.NODE_ENV})`,
    );
  });
}

try {
  start();
} catch (err) {
  if (err instanceof ConfigValidationError) {
    // eslint-disable-next-line no-console
    console.error(`[content-scheduler-api] config error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
