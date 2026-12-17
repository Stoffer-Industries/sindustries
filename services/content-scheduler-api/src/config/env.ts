import 'dotenv/config';
import { z } from 'zod';

const CsvList = z
  .string()
  .optional()
  .transform((value) =>
    value
      ? value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  );

const envSchema = z.object({
  PORT: z
    .string()
    .default('4003')
    .transform((s) => Number.parseInt(s, 10))
    .pipe(z.number().int().positive()),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required (Content Scheduler Postgres connection).'),
  CORS_ALLOWED_ORIGINS: CsvList,
  CONTENT_SCHEDULER_API_RATE_LIMIT_WINDOW_MS: z
    .string()
    .default('60000')
    .transform((s) => Number.parseInt(s, 10))
    .pipe(z.number().int().positive()),
  CONTENT_SCHEDULER_API_RATE_LIMIT_MAX: z
    .string()
    .default('120')
    .transform((s) => Number.parseInt(s, 10))
    .pipe(z.number().int().positive()),

  // Content Scheduler — service credentials for the user-facing mutation
  // surface (POST/PATCH/DELETE /api/v1/content-scheduler/items*). Parsed as
  // a JSON array of { token, actor, approvalTypes } at module load with
  // fail-fast semantics on malformed input. Optional so dev / local /
  // CI can run with the gate pass-through (matches the Phase-1 trade-off
  // in docs/specs/content-scheduler-auth-tech-design.md: an empty
  // credential set disables the gate; the HTTP service is not
  // Fly-deployed today, so this is latent — A1 in repo-audit-2026-W36).
  CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS: z
    .string()
    .optional(),

  // Content Scheduler — browser authentication.
  //
  // The scheduler reuses the shared Sindustries Clerk application and user
  // pool (same identity as Mission Control and the Tasks app); it never
  // creates a second application, user pool, or sign-up flow. Email is
  // display metadata and is never an authorization key — the allowlist is
  // keyed by the immutable Clerk `sub`.
  //
  // The VALUES are the ones already provisioned for tasks-api. The
  // supervisor maps these child names onto the EXISTING
  // PLATFORM_TASKS_API_CLERK_* app-level secrets, so there is no new GitHub
  // Environment source, no new Fly app secret, and no second store of the
  // same Clerk key.
  //
  // The AUTHORIZED PARTIES are not a separate value: they are this
  // service's own CORS allow-list, which the environment manifest already
  // derives from the Mission Control origin. The browser-origin contract
  // and the token `azp` contract are then the SAME list by construction
  // and cannot drift — and the scheduler's boundary stays exactly as
  // narrow as its own CORS list, rather than inheriting the Tasks app's
  // wider one.
  //
  // CLERK_JWT_KEY is preferred because it verifies the session token
  // offline; CLERK_SECRET_KEY is the fallback that fetches JWKS.
  //
  // The workspace runs TWO processes from this source tree and this config
  // loader: the HTTP API (which verifies browser Clerk sessions) and the
  // auto-post worker (a queue consumer that never verifies a Clerk token).
  // The requirement that browser verification material exists therefore
  // lives in the API ENTRYPOINT (src/server.ts), not here: the worker
  // shares this loader and must not be handed a Clerk secret it never
  // uses.
  CLERK_JWT_KEY: z.string().min(1).optional(),
  CLERK_SECRET_KEY: z.string().min(1).optional(),
  CLERK_ISSUER: z.string().url().optional(),
  // JSON array of { clerkUserId, actor }.
  CLERK_AUTHORIZED_USERS: z.string().default('[]'),

  // Content Scheduler — X (Twitter) publishing.
  X_CLIENT: z.enum(['fake', 'real']).default('fake'),
  X_API_KEY: z.string().min(1).optional(),
  X_API_SECRET: z.string().min(1).optional(),
  X_ACCESS_TOKEN: z.string().min(1).optional(),
  X_ACCESS_TOKEN_SECRET: z.string().min(1).optional(),
  X_ACTOR_SECRET: z
    .string()
    .min(32, 'X_ACTOR_SECRET must be at least 32 chars; generate with openssl rand -hex 32')
    .optional(),
  X_HANDLE: z.string().default('sindustries'),

  // Content Scheduler — trusted internal batch import (CTO Craft LangGraph
  // pipeline; see task 9dfe56e4). When set, callers MUST send a matching
  // x-content-ingest-secret header on POST /api/v1/content-scheduler/imports.
  // When UNSET (dev / local / CI), the import gate is pass-through so
  // local workflows stay usable.
  CONTENT_SCHEDULER_INGEST_SECRET: z
    .string()
    .min(32, 'CONTENT_SCHEDULER_INGEST_SECRET must be at least 32 chars; generate with openssl rand -hex 32')
    .optional(),

  // Content Scheduler — auto-post job adapter.
  CONTENT_SCHEDULER_JOB_ADAPTER: z.enum(['in-process', 'bullmq']).default('in-process'),
  CONTENT_SCHEDULER_REDIS_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),

  // OpenTelemetry — pass-through; the otel-node package reads these itself.
  OTEL_SERVICE_NAME: z.string().optional(),
  OTEL_SERVICE_NAMESPACE: z.string().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_TRACES_EXPORTER: z.string().optional(),
  OTEL_METRICS_EXPORTER: z.string().optional(),
  OTEL_LOGS_EXPORTER: z.string().optional(),
  OTEL_ENVIRONMENT: z.string().optional(),
  OTEL_SDK_DISABLED: z.string().optional(),
}).superRefine((cfg, ctx) => {
  // Clerk subject allowlist: a JSON array of { clerkUserId, actor } with
  // non-blank strings and no duplicate subjects. Validated here so a
  // malformed allowlist fails process boot, not the first browser request.
  let authorizedUsers: unknown = [];
  try {
    authorizedUsers = JSON.parse(cfg.CLERK_AUTHORIZED_USERS);
  } catch {
    ctx.addIssue({
      code: 'custom',
      path: ['CLERK_AUTHORIZED_USERS'],
      message: 'CLERK_AUTHORIZED_USERS must be valid JSON'
    });
  }
  if (Array.isArray(authorizedUsers)) {
    const seen = new Set<string>();
    authorizedUsers.forEach((value, index) => {
      const row = value as { clerkUserId?: unknown; actor?: unknown };
      if (
        typeof row?.clerkUserId !== 'string' ||
        !row.clerkUserId.trim() ||
        typeof row?.actor !== 'string' ||
        !row.actor.trim()
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['CLERK_AUTHORIZED_USERS'],
          message: `CLERK_AUTHORIZED_USERS[${index}] must contain non-blank clerkUserId and actor strings`
        });
        return;
      }
      if (seen.has(row.clerkUserId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['CLERK_AUTHORIZED_USERS'],
          message: `CLERK_AUTHORIZED_USERS contains duplicate clerkUserId ${row.clerkUserId}`
        });
      }
      seen.add(row.clerkUserId);
    });
  } else if (authorizedUsers !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['CLERK_AUTHORIZED_USERS'],
      message: 'CLERK_AUTHORIZED_USERS must be a JSON array'
    });
  }

  // The CORS allow-list IS this service's authorized-parties list, so it
  // must be EXACT origins — no wildcard, no path, no trailing slash. A
  // wildcard here would silently widen the browser boundary AND the set
  // of token `azp` values the scheduler accepts.
  cfg.CORS_ALLOWED_ORIGINS.forEach((origin, index) => {
    try {
      const url = new URL(origin);
      if (
        origin.includes('*') ||
        url.origin !== origin ||
        !['http:', 'https:'].includes(url.protocol)
      ) {
        throw new Error('not an exact origin');
      }
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ALLOWED_ORIGINS'],
        message: `CORS_ALLOWED_ORIGINS[${index}] must be an exact HTTP(S) origin`
      });
    }
  });

  // The PRODUCTION requirement that browser verification material exists
  // lives in the API ENTRYPOINT (src/server.ts), not in this shared
  // loader: the auto-post worker loads this config too, and it never
  // verifies a browser token. The entrypoint is the process that must
  // refuse to start without it.

  if (cfg.X_CLIENT === 'real') {
    for (const key of ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_TOKEN_SECRET'] as const) {
      if (!cfg[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} is required when X_CLIENT=real`,
        });
      }
    }
  }
  if (cfg.CONTENT_SCHEDULER_JOB_ADAPTER === 'bullmq' && !cfg.CONTENT_SCHEDULER_REDIS_URL && !cfg.REDIS_URL) {
    ctx.addIssue({
      code: 'custom',
      path: ['CONTENT_SCHEDULER_REDIS_URL'],
      message: 'CONTENT_SCHEDULER_REDIS_URL or REDIS_URL is required when CONTENT_SCHEDULER_JOB_ADAPTER=bullmq',
    });
  }
  // DATABASE_URL must point to the content_scheduler schema.
  const matched = /[?&]schema=([a-zA-Z0-9_-]+)/.exec(cfg.DATABASE_URL);
  if (!matched || matched[1] !== 'content_scheduler') {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: 'DATABASE_URL must include ?schema=content_scheduler (this service owns the content_scheduler schema)',
    });
  }
});

export type Env = z.infer<typeof envSchema>;

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

let _cached: Env | null = null;

export function loadEnv(): Env {
  if (_cached) return _cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    // eslint-disable-next-line no-console
    console.error(`[content-scheduler-api] Invalid environment configuration:\n${issues}`);
    throw new ConfigValidationError('Invalid environment configuration');
  }
  _cached = parsed.data;
  return _cached;
}

export const config = loadEnv();