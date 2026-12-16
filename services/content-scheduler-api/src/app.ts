import express from 'express';
import helmet from 'helmet';
import { config, resolveRedisUrl } from './config/index.ts';
import { contentSchedulerRouter } from './routes/contentScheduler.ts';
import { contentSchedulerServiceRouter } from './routes/contentSchedulerService.ts';
import { contentSchedulerAutoPostRouter } from './routes/contentSchedulerAutoPost.ts';
import { xTweetRouter } from './routes/xTweet.ts';
import { createInProcessJobSchedulerAdapter } from './routes/contentSchedulerJobs.inProcess.ts';
import { createBullMqJobSchedulerAdapter } from './routes/contentSchedulerJobs.bullmq.ts';
import {
  getJobSchedulerAdapterKind,
  setJobSchedulerAdapter,
} from './routes/contentSchedulerJobs.ts';
import { processAutoPostJob } from './workers/autoPostWorker.ts';
import { createRateLimit } from './middleware/rateLimit.ts';
import {
  optionalAuthenticatedUser,
  requireAuthenticatedUser
} from './middleware/requireAuth.ts';
import { autoPostHealthHandler } from './routes/contentSchedulerAutoPost.ts';
import { healthRouter } from './routes/health.ts';
import { sendError } from './lib/http.ts';

// Adapter selection mirrors the worker entrypoint:
//   - CONTENT_SCHEDULER_JOB_ADAPTER=bullmq → BullMQ + Redis (durable across
//     restarts; required for production and cloud).
//   - CONTENT_SCHEDULER_JOB_ADAPTER=in-process (default) → in-memory
//     setTimeout queue. Survives the API's lifetime but not restart.
//     Suitable for local dev and unit tests.
// The selection is logged so an operator can see which adapter is live.
let _adapterInstalled = false;
function installDefaultAdapter() {
  if (_adapterInstalled) return;
  if (getJobSchedulerAdapterKind()) return;
  const adapterKind = config.CONTENT_SCHEDULER_JOB_ADAPTER;
  if (adapterKind === 'bullmq') {
    const adapter = createBullMqJobSchedulerAdapter({ redisUrl: resolveRedisUrl() });
    setJobSchedulerAdapter(adapter, 'bullmq');
    // eslint-disable-next-line no-console
    console.log(
      `[content-scheduler-api] JobSchedulerAdapter=bullmq (CONTENT_SCHEDULER_JOB_ADAPTER=bullmq)`,
    );
  } else {
    const adapter = createInProcessJobSchedulerAdapter();
    adapter.setHandler(async (job) => {
      await processAutoPostJob(job);
    });
    setJobSchedulerAdapter(adapter, 'in-process');
    // eslint-disable-next-line no-console
    console.log(
      `[content-scheduler-api] JobSchedulerAdapter=in-process (default)`,
    );
  }
  _adapterInstalled = true;
}

function getAllowedOrigins(): Set<string> {
  if (config.CORS_ALLOWED_ORIGINS.length > 0) {
    return new Set(config.CORS_ALLOWED_ORIGINS);
  }
  return new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:4173',
    'http://localhost:5175',
    'http://localhost:5176',
  ]);
}

export function createApp() {
  installDefaultAdapter();
  const app = express();
  const allowedOrigins = getAllowedOrigins();
  const rateLimitWindowMs = config.CONTENT_SCHEDULER_API_RATE_LIMIT_WINDOW_MS;
  const rateLimitMax = config.CONTENT_SCHEDULER_API_RATE_LIMIT_MAX;

  app.use(helmet());

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      // Browser credentials are bearer tokens, not cookies: the scheduler
      // never reads a cross-subdomain app cookie, so credentialed CORS is
      // not part of this contract (docs/specs/content-scheduler-clerk-auth-tech-design.md).
      res.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PATCH, DELETE, OPTIONS',
      );
      // The browser surface authenticates with `Authorization` and nothing
      // else. `x-actor-secret` is a MACHINE credential for the worker and
      // the CTO Craft import — the browser must never hold it, so it is
      // not on the browser's allowed-header list (Quinn's review note on
      // PR #1241: "the list is now wider than the contract it serves").
      // `x-actor` stays because the Mission Control client still sends it
      // as an audit signal; the server ignores it in favour of the
      // verified principal (routes/contentScheduler.ts `actor()`), so it
      // can never override who the caller is.
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, x-actor',
      );
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  const writeEndpointRateLimit = createRateLimit({
    name: 'content-scheduler-write-endpoints',
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
  });
  app.use('/api/v1/content-scheduler/items/:id/publish', writeEndpointRateLimit);

  app.get('/health', (_req, res) => {
    // `version` exposes the deployed commit SHA so the cloud-staging
    // validation harness (tests/cloud/staging-workflows.mjs) can confirm
    // `matchesIntent === true`. Set by infra/cloud/bin/deploy at deploy
    // time via `--env GIT_COMMIT_SHA=<sha>`; null in local dev.
    res.status(200).json({
      status: 'ok',
      service: 'content-scheduler-api',
      version: process.env.GIT_COMMIT_SHA ?? null
    });
  });

  // Runtime identity probe (task 3c004590). A non-mutating endpoint that
  // lets a deployment prove that every registered service credential still
  // authenticates as its intended actor.
  //
  // `requireAuthenticatedUser` is listed explicitly in the route chain
  // rather than inherited from `methodGate(WRITE_METHODS, ...)` below.
  // The content-scheduler GET surface stays public by design (Phase-1
  // Auth matrix), so this route must NOT be swept into that rule — it
  // always requires a credential. Registration happens before the routers
  // are mounted (including the service-to-service router above) so no
  // later router can shadow the path.
  //
  // The response carries ONLY the caller's own identity: the actor name
  // and the middleware's own `kind` discriminator ('service' for a Bearer
  // service credential, 'clerk_session' for a verified Clerk browser
  // session). It never returns token material, the configured credential
  // list, other actors' names, approval types, or digests/hashes.
  app.get('/api/v1/auth/principal', requireAuthenticatedUser, (req, res) => {
    const user = req.user;
    if (!user) {
      // Defensive only: `requireAuthenticatedUser` always sets req.user on
      // success and answers 401 AUTH_REQUIRED otherwise. Kept on the same
      // uniform error body so the two failure paths cannot diverge.
      return sendError(
        res,
        401,
        'AUTH_REQUIRED',
        'A valid session or service credential is required'
      );
    }
    return res.status(200).json({ actor: user.actor, kind: user.kind });
  });

  // Service-to-service routes (x-actor-secret + x-content-ingest-secret
  // gates) must be mounted BEFORE the auth middleware so the Fly headless
  // worker and the CTO Craft LangGraph pipeline can call the API without
  // a Bearer token or session cookie. The auth middleware gates the
  // user-facing mutation surface only. Do not replace the path/method
  // scoping below with a bare `app.use('/api/v1/content-scheduler',
  // requireAuthenticatedUser)` — that reintroduces the W34 T1.1 auth
  // collision (docs/specs/content-scheduler-cto-craft-import-auth-tech-design.md)
  // that 401s the CTO-Craft import path in production.
  app.use('/api/v1', contentSchedulerServiceRouter);

  // Gate the browser-facing Content Scheduler surface on either a verified
  // Clerk session bearer token or a scheduler service bearer credential
  // (CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS).
  //
  // Reads are gated as well as writes: the Phase-1 "public GET" matrix from
  // docs/specs/content-scheduler-auth-tech-design.md (task bd755ad4 / W36 A1)
  // is superseded by docs/specs/content-scheduler-clerk-auth-tech-design.md,
  // which requires that an unauthenticated visitor cannot VIEW scheduler data
  // (AC1) and that a verified-but-unauthorized Clerk subject gets 403
  // AUTH_FORBIDDEN (AC3). The gate runs before any route handler and before
  // Prisma, so an unauthenticated request never reaches the database.
  //
  // The worker/import routes are mounted ABOVE this gate on purpose: they own
  // their own machine credentials (`x-actor-secret`, `x-content-ingest-secret`)
  // and must not be shadowed by the browser gate.
  app.use('/api/v1/content-scheduler/items', requireAuthenticatedUser);
  app.use('/api/v1/content-scheduler/reorder', requireAuthenticatedUser);
  app.use('/api/v1/content-scheduler/today-status', requireAuthenticatedUser);

  // Auto-post health is mounted ABOVE the browser gate on purpose. The
  // stable-hostname verification harness fetches
  // `GET /api/v1/content-scheduler/auto-post/health` with NO Authorization
  // header and requires a 2xx (AC5; `docs/cloud/production-blockers.md` lists
  // that exact URL as a staging requirement, and
  // `tests/cloud/scripts/stable-hostname-verification.mjs` probes it via
  // `HEALTH_PATHS_BY_SURFACE`). Behind the gate the probe would get a 401
  // and the stable-hostname AC5 clause would be false after this lands.
  //
  // The route therefore resolves a principal OPTIONALLY: an anonymous probe
  // gets a liveness-only payload (no queue state, no overdue item ids, no
  // Prisma query, no Redis ping), and an authenticated caller — the staging
  // workflow sends the scheduler service bearer — still gets the full
  // diagnostic payload it asserts on. AC1 holds: the anonymous shape
  // contains no browser-facing scheduler data.
  //
  // Every OTHER auto-post route (reconcile, items) stays behind the gate
  // below.
  app.get(
    '/api/v1/content-scheduler/auto-post/health',
    optionalAuthenticatedUser,
    autoPostHealthHandler
  );

  // Auto-post diagnostics and reconciliation expose scheduler item data and
  // queue state; they are no longer public.
  app.use('/api/v1/content-scheduler/auto-post', requireAuthenticatedUser);

  app.use('/api/v1', healthRouter);
  app.use('/api/v1', contentSchedulerRouter);
  app.use('/api/v1', contentSchedulerAutoPostRouter);
  app.use('/api/v1', xTweetRouter());

  app.use((req, res) => {
    res.status(404).json({
      error: 'NotFound',
      message: `No route for ${req.method} ${req.path}`,
    });
  });

  return app;
}