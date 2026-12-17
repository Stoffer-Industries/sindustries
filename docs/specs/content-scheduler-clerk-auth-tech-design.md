---
status: shipped
task_id: 7f3ba2e1-9123-4f10-8ba3-90c63645f75d
product_spec: brain/tasks/specs/in-progress/content-scheduler-clerk-auth-2026-11-24.md
shipped_pr: 1241
shipped_date: 2026-12-18
---

# Clerk login for the Content Scheduler — Tech Design

## Scope ruling (2026-12-17, Quinn)

Tom's product constraint on this task is "Content Scheduler auth should use existing tech, nothing new." That constraint overrides the shape this work had taken, so the scope was re-ruled before the delivery PR was finalised. The ruling is recorded in full on PR #1241 (comment `7802504855`) and on the task as a comment; this design is re-scoped to it.

The ruling, and what this document now says:

1. **One authenticator, shared.** The Tasks API authenticator is extracted into a workspace package (`packages/service-auth`) and consumed by both services with per-service configuration. There is no app-local copy of the authenticator in `content-scheduler-api`.
2. **No new Clerk material.** The Clerk key, the issuer and the subject allow-list are the values already provisioned for tasks-api, read by a second child. The allow-list and authorized-parties values are configuration, not a new secret namespace: no new GitHub Environment sources, no new Fly app secrets, no new per-child role plumbing, no second store of the same secret.
3. **The staging matrix runner, the mutation harness and the npm-workspace derivation leave this PR** and become their own task(s). That work is real, but it is platform/CI scope, and carrying it here is what turned a small auth change into an unreviewable 9.3k-line diff.
4. **AC4 evidence is a staging smoke**: one browser-minted Clerk session token from Mission Control → one authenticated request → `200`; one valid-but-not-allow-listed token → `403`. A mutation-pinned harness is not required evidence.
5. **One reviewable change with the ACs ticked.** No further slices; anything that does not fit moves to its own PR.

The blast-radius judgement Quinn asked for, stated here before the implementation: **the extraction is smaller than the copy it replaces**, and this is the one point on which the ruling could be changed. The Tasks API authenticator is 139 lines whose only coupling to its service is reading `../config/index.ts`; the module exports four things (`AuthPrincipal`, `AuthenticationFailure`, `resolvePrincipal`, `authenticateRequest`) and the whole consumer surface in the repository is **two middleware files** — `services/tasks-api/src/middleware/requireAuth.ts` and `services/content-scheduler-api/src/middleware/requireAuth.ts` — plus two `package.json` entries and one new package. Extracting it therefore touches fewer places than the app-local copy it replaces, and it leaves the two services reading the same boundary logic, which is the point of the ruling.

## Links and delivery coordinates

- Product spec: `brain/tasks/specs/in-progress/content-scheduler-clerk-auth-2026-11-24.md` (Tom-approved through the task's structured `spec` approval)
- Task ID: `7f3ba2e1-9123-4f10-8ba3-90c63645f75d`
- Task title: `Clerk login for the Content Scheduler`
- Branch: `task-7f3ba2e1-content-scheduler-clerk-auth`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-7f3ba2e1-content-scheduler-clerk-auth`
- Primary repository: `Stoffer-Industries/sindustries`
- Product-spec repository: private OpenClaw workspace/brain repository (outside this repository)
- Predecessor designs:
  - `docs/specs/content-scheduler-auth-tech-design.md` — service credentials and the legacy browser-cookie seam
  - `docs/specs/mission-control-tasks-clerk-auth-tech-design.md` — shared Clerk identity and Mission Control shell gate; section 238 explicitly leaves Content Scheduler API privacy to an owner-specific design
- System references: `docs/systems/content-scheduler.md`, `docs/systems/mission-control.md`, and `docs/ARCHITECTURE.md`

## Product intent summary

The Content Scheduler browser surface must use the same Sindustries Clerk identity already used by Mission Control and Tasks. An anonymous browser must see no scheduler data. A signed-in but non-authorized Clerk subject must receive a clear not-authorized state and no scheduler data. An authorized person signs in once through the shared Clerk experience and then uses the Content Scheduler tab without another sign-in prompt.

This change must not replace or expose machine credentials. Existing agents, the CTO Craft importer, the publish worker, and other automation callers remain machine principals using their current service credentials or route-specific shared secrets. A browser Clerk token is never accepted as a worker/import identity, and client-controlled `x-actor`, request-body, email, or unverified JWT claims never select an actor.

The scheduling, approval, auto-post, X publishing, and data models do not change.

## Current-state gap

Mission Control is already protected by Clerk, but that shell gate is presentation policy rather than a Content Scheduler API authorization boundary. The browser client currently calls the dedicated Content Scheduler API cross-origin with `credentials: 'include'` and no bearer token. The API still resolves the legacy `tasks_api_session` cookie through a cross-schema read of `tasks_api."ApprovalSession"`, even though the Tasks Clerk cutover retired that browser-session model.

The scheduler's read routes are public, its browser mutations use the legacy cookie-or-service middleware, and service routes are mounted separately. Therefore a green Mission Control shell does not prove scheduler data is protected. The existing design intentionally deferred this work, and the sibling Mission Control/Tasks design names it as separate owner-specific scope.

## Ownership boundary check

- **Browser identity source of truth:** Clerk's verified issuer and immutable `sub`. Email is display metadata and never an authorization key. Content Scheduler reuses the existing Sindustries Clerk application and identity pool; it does not create a second Clerk application, user pool, or sign-up flow.
- **API-owned authorization resource:** `content-scheduler-api` owns its product allowlist as deployment configuration mapping Clerk `sub` to the scheduler actor. It independently verifies and authorizes every browser request before a route handler or Prisma query runs.
- **Database-backed domain data:** Content Scheduler items, approvals, threads, publish attempts, and scheduler state remain in the `content_scheduler` schema. No domain migration is required.
- **UI-local state:** Mission Control owns only loading, signed-out, authorized, forbidden, and retry presentation. Clerk owns browser session state and token refresh. The app never persists JWTs or machine credentials.
- **Shared package/cross-app contract:** the durable contract is Clerk issuer + exact authorized party + immutable subject, carried as a bearer JWT. It now lives in ONE place — the `packages/service-auth` workspace package — because two services already consume the identical contract and a second copy of the boundary logic is a second thing to audit. Each service supplies its own configuration; the package supplies the logic.
- **Workflow/cron/skill/OpenClaw boundary:** agents, cron jobs, skills, importers, and workers receive no Clerk token. They keep their current service bearer or route-specific secret. No OpenClaw workflow change is required.
- **Deployment boundary:** Clerk dashboard configuration, Fly/platform secrets, Vercel values, and live identity checks are operator-owned outside repository code. The repository records and validates the required contract — and, under this ruling, records NO new one.

The durable API-owned boundary is about as small as an interim proxy or browser shim, so this design implements it directly. Mission Control must not proxy scheduler requests through Tasks API, and CORS must not be treated as authentication.

## Deployed browser topology

### Hosts and request path

| Environment | Browser app | Content Scheduler API |
| --- | --- | --- |
| Staging | `https://mission-control.staging.sindustries.co.nz` | `https://content-scheduler-api.staging.sindustries.co.nz/api/v1` |
| Production | `https://mission-control.sindustries.co.nz` | `https://content-scheduler-api.sindustries.co.nz/api/v1` |

Content Scheduler is a native React tab inside Mission Control. It is **not an iframe**. The Tasks app is the iframe-based tab; its sandbox and `frame-ancestors` policy do not grant access to Content Scheduler. No new iframe origin, `postMessage` contract, sandbox capability, or CSP `frame-ancestors` entry is added here.

Mission Control's existing `ClerkProvider` and `AuthBoundary` establish the shared Sindustries session. Once the shell is authorized, the Content Scheduler client obtains a fresh token through the existing in-memory `getAccessToken()` seam and sends:

~~~http
Authorization: Bearer <Clerk session JWT>
Origin: https://mission-control.sindustries.co.nz
~~~

The API does not depend on a cross-subdomain app cookie. Remove `credentials: 'include'` from `contentSchedulerApi.js`; the Clerk-managed browser cookie remains private to Clerk/Mission Control session handling and is exchanged for a bearer JWT by Clerk's SDK. The API never reads `tasks_api_session`.

### CORS

For each environment, `CORS_ALLOWED_ORIGINS` contains only the matching exact Mission Control origin. The API:

- reflects `Access-Control-Allow-Origin` only for an exact configured origin;
- allows `Authorization` and `Content-Type` on preflight;
- varies on `Origin`;
- never uses a wildcard with credentials;
- leaves production preview domains untrusted;
- answers `OPTIONS` without reading scheduler data.

Because browser API authentication is bearer-based, `Access-Control-Allow-Credentials` is not required for the new contract and should be removed unless a separately documented caller still needs it. CORS refusal and authentication refusal are tested independently: CORS protects browsers; the bearer boundary protects the service from every client.

**The CORS allow-list is also the token authorized-parties list.** The environment manifest already derives `corsAllowedOrigins.contentSchedulerApi` from the Mission Control origin, and the supervisor already maps it onto the child's `CORS_ALLOWED_ORIGINS`. The scheduler's Clerk `azp` check therefore reads the SAME list, for two reasons that matter:

- the browser-origin contract and the token-`azp` contract cannot drift apart — one value, one list, one review;
- the scheduler's boundary stays exactly as narrow as its own CORS list. It does **not** inherit the Tasks API's wider list (which also admits the Tasks app origin), because inheriting that would let a Tasks-app-minted token satisfy the scheduler's browser boundary.

## Authentication and authorization contract

### Principal resolution

The credential semantics live once, in `packages/service-auth`, and both services consume it:

1. Parse `Authorization: Bearer <token>`. Missing bearer returns `401 AUTH_REQUIRED`.
2. Compare the token in constant time against the service's own machine-credential store. An exact match returns the unchanged service actor and a distinct `kind: 'service'` principal.
3. Otherwise verify it as a Clerk session JWT with `@clerk/backend`: signature, expiry/not-before, exact configured issuer, and exact `azp`/authorized party for the current environment.
4. Resolve the verified immutable `sub` through the service's subject allow-list. A match returns `{ kind: 'clerk_session', actor, clerkUserId }`.
5. A valid Clerk token for a non-allowlisted subject returns `403 AUTH_FORBIDDEN`. Invalid, expired, wrong-issuer, wrong-party, malformed, or missing tokens return the same sanitized `401 AUTH_REQUIRED` envelope.
6. Populate `req.user` once and reuse it. The actor is never taken from `x-actor`, email, a request body, or unverified claims.

Service matching happens before Clerk verification to preserve current opaque service tokens byte-for-byte and to avoid sending machine credentials to Clerk verification. Principal kinds remain distinct throughout the request so a browser token cannot acquire service-only capabilities.

Each service supplies only configuration:

| Input | tasks-api | content-scheduler-api |
| --- | --- | --- |
| Machine-credential store | `TASKS_API_APPROVAL_SERVICE_CREDENTIALS` | `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS` |
| Clerk issuer | `TASKS_API_CLERK_ISSUER` | `CLERK_ISSUER` |
| Subject allow-list | `TASKS_API_CLERK_AUTHORIZED_USERS` | `CLERK_AUTHORIZED_USERS` |
| Authorized parties | `TASKS_API_CLERK_AUTHORIZED_PARTIES` | `CORS_ALLOWED_ORIGINS` (its own browser-origin list) |
| Verification material | `CLERK_JWT_KEY` / `CLERK_SECRET_KEY` | `CLERK_SECRET_KEY` (the same app-level secret, read by a second child) |
| 403 wording | "not authorized for Tasks" | "not authorized for the Content Scheduler" |

The credential stores stay per-service: a leaked content-scheduler token must not unlock tasks-api, and the subject allow-list stays per-service so each service can revoke access independently.

Refactor `requireAuth.ts` in both services to delegate to the package. In the scheduler, delete cookie parsing, token hashing for `tasks_api_session`, the cross-schema `ApprovalSession` query, and the `browser_session` principal kind.

### Content Scheduler-specific server configuration

The scheduler reads these names:

- `CLERK_SECRET_KEY` — the Clerk backend secret, mapped by the supervisor onto the EXISTING `PLATFORM_TASKS_API_CLERK_SECRET_KEY` app-level secret;
- `CLERK_ISSUER` — mapped onto the EXISTING `PLATFORM_TASKS_API_CLERK_ISSUER`;
- `CLERK_AUTHORIZED_USERS='[{"clerkUserId":"user_...","actor":"Tom"}]'` — mapped onto the EXISTING `PLATFORM_TASKS_API_CLERK_AUTHORIZED_USERS`;
- `CORS_ALLOWED_ORIGINS` — the scheduler's own exact Mission Control origin, already mapped and already provisioned; it is also the authorized-parties list;
- existing `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS` — unchanged.

There is **no** `CONTENT_SCHEDULER_API_CLERK_*` name, no new GitHub Environment source, and no new Fly app secret. The three Clerk values are the ones already provisioned for tasks-api; a second child reads the same app-level secret, so the value is stored once and there is no second store of it.

The Clerk `azp` check is the ENVIRONMENT SEPARATOR. The authorized-parties list is derived per environment from that environment's own Mission Control origin, so a staging-origin token is rejected by the production scheduler even when both environments share one Clerk instance and therefore one issuer. A shared issuer is survivable rather than fatal.

Because the authorized parties are the CORS list, that allow-list is AUTHORIZATION-RELEVANT, not only a transport list: adding an origin to it also widens the set of `azp` values the scheduler accepts. An edit to `corsAllowedOrigins.contentSchedulerApi` is a security change and must be reviewed as one.

**Fail-closed placement.** The requirement that browser verification material exists is enforced by the **API entrypoint** (`src/server.ts`), not by the shared config loader: the auto-post worker loads the same config from the same source tree and never verifies a browser token, so demanding a Clerk secret key there would hand a queue consumer a credential it never uses. In production the API refuses to start without verification material, an issuer, an exact HTTPS authorized-party list and a subject mapping. The worker is unaffected. No secret or user identifier is printed on validation failure.

### Route matrix

Route ordering is security-significant. Register public probes and `OPTIONS`, then route-specific machine endpoints, then the Clerk-or-service browser gate, then browser routers. A blanket gate must not shadow a route that owns a different machine credential.

| Surface | Accepted principal | Result |
| --- | --- | --- |
| `GET /health`, `GET /api/v1/health`, `OPTIONS` | Public | Minimal liveness only; no item IDs, queue state, approval data, or credential facts |
| `GET /api/v1/auth/principal` | Clerk or scheduler service bearer | Returns only the caller's own actor and principal kind |
| Browser item reads, `today-status`, create/edit/approve/unapprove/remove/reorder/posted-url | Clerk or scheduler service bearer | Auth before Prisma; verified actor is authoritative |
| Browser manual publish | Clerk or scheduler service bearer | New explicit browser command that calls the existing publish service as `manual` |
| `POST /content-scheduler/items/:id/publish` and `retry-publish` worker paths | Existing `x-actor-secret` | Contract and caller headers stay unchanged; Clerk bearer alone is rejected |
| `POST /content-scheduler/imports/cto-craft` | Existing `x-content-ingest-secret` | Contract and caller headers stay unchanged; Clerk bearer alone is rejected |
| Auto-post diagnostics/reconciliation | Scheduler service bearer | Data-bearing health/items and reconcile are not public browser reads |
| Generic `/x/tweets/**` automation surface | Existing owning contract; no Clerk widening | Separate service boundary; this task neither turns it browser-facing nor treats a Clerk token as X-publishing authority |

The existing `/items/:id/publish` path is worker/service-owned and currently shadows the browser gate. Do not broaden it to accept Clerk credentials. Add a separate browser route such as `POST /content-scheduler/items/:id/manual-publish`, update Mission Control's `publishItem` client to use it, and reuse the same domain publishing service. That keeps worker automation unchanged and makes the browser/service boundary reviewable.

Production route-specific shared secrets must be required by production configuration; the current "unset means pass-through" behavior remains available only in explicit development/test modes. This prevents a missing production secret from silently opening a service route.

## Browser flow and unauthorized UX

1. Mission Control loads under its existing Clerk boundary. Before Clerk and Tasks/Mission Control authorization complete, the Content Scheduler tab does not mount and makes no requests.
2. A signed-out visitor is redirected to the existing shared Sindustries sign-in URL with no sign-up CTA.
3. When the user opens Content Scheduler, the tab calls the scheduler's `GET /api/v1/auth/principal` with a fresh Clerk token before loading items.
4. `200` permits scheduler queries. `403` renders a tab-local "Not authorized" state and mounts no scheduler calendar or composer. `401` triggers the fail-closed authentication error/retry state; it never falls back to public reads.
5. Every subsequent scheduler API request obtains a fresh token through `getAccessToken()` and sends it in `Authorization`. A token-acquisition failure performs no fetch.
6. Signing out clears the existing in-memory token getter. No scheduler JWT is stored in localStorage, sessionStorage, app cookies, or application state.

Mission Control's Tasks authorization and Content Scheduler authorization are intentionally separate. A subject may be allowed into the shell and still receive a scheduler `403`; the tab handles that state explicitly.

## Fail-closed behavior and observability

Authentication and authorization run before handlers and Prisma. On failure:

- `401 AUTH_REQUIRED` for missing, invalid, expired, wrong-issuer, or wrong-party credentials;
- `403 AUTH_FORBIDDEN` for a verified but non-allowlisted Clerk subject;
- no content item, body, approval, publish-attempt, queue, or actor data in the response;
- no automatic retry under a service identity;
- no fallback to legacy cookies or public reads.

Emit sanitized structured auth-failure events or counters with route template, method, status, reason category, environment, request/correlation ID, and principal kind only when known. Never log bearer values, cookies, raw Clerk claims, full Clerk user IDs, service tokens, item content, approval data, or route secrets. Health remains public but reports only service/database liveness and deployed revision.

## Implementation plan and file/module scope

### 1. The shared authenticator

- `packages/service-auth/` (new workspace package): the principal resolver, the `AuthPrincipal` shape, the `AuthenticationFailure` class, and the service-configuration factory. The package's own tests cover the order (machine credential first), the issuer and party checks, the allow-list outcome, the 401/403 shapes, and the uniform failure message.
- `services/tasks-api/src/middleware/authenticate.ts`: reduced to this service's configuration (credential store, issuer, allow-list, authorized parties, verification material, 403 wording). The import paths the rest of the service uses are unchanged.
- `services/content-scheduler-api/src/middleware/requireAuth.ts`: this service's configuration, bound to the package. There is **no** app-local authenticator module in the scheduler.
- `services/content-scheduler-api/src/config/env.ts`: `CLERK_ISSUER` and `CLERK_AUTHORIZED_USERS` replace the four `CONTENT_SCHEDULER_API_CLERK_*` names; the CORS list is validated as exact origins (it is now also the authorized-parties list); the production verification-material requirement moves to the API entrypoint.
- `services/content-scheduler-api/src/server.ts`: the API entrypoint refuses to start in production without verification material, an issuer, an exact HTTPS authorized-party list and a subject mapping.
- **The image contract.** A workspace package is not copied into the platform image by the workspace glob: the images name every workspace package EXPLICITLY. `infra/cloud/docker/platform.Dockerfile` copies `packages/<name>/package.json` before `npm ci` and the package directory after it, and names the package in its `npm ci --workspace` list; the three retired per-service images (`tasks-api`, `content-scheduler-api`, `auto-post-worker`) do the same. A new package that is not in those lists makes `npm ci` fail inside the image on the `file:` dependency — a staging deploy break, not a build warning. So `packages/service-auth` is added to all four: manifest copy before `npm ci`, the `--workspace` entry, and the directory copy after it.
- The package is plain TypeScript source with `main`/`exports` pointing at `./src/index.ts` and no build step, exactly like `packages/otel-node`: the services run through `tsx`, so no compiled artefact is needed and no image step has to produce one.
- Tests in both services: verifier adapter, allow-list, wrong-party/issuer, no-Prisma-on-failure, route ordering, CORS, principal probe, manual-versus-worker publish, service-credential compatibility, and sanitized observability.

### 2. Mission Control bearer client and UX

- `apps/mission-control/src/contentSchedulerApi.js`: import `getAccessToken`, add a fresh bearer to every browser request, remove cookie reliance, and switch manual publish to the browser-specific route.
- `apps/mission-control/src/contentSchedulerApi.test.js`: assert all browser methods carry bearer, no fetch occurs without a token, credentials are not included, and `401/403` preserve structured errors.
- `apps/mission-control/src/tabs/useContentScheduler.js` and Content Scheduler tab components: run the scheduler principal probe before data fetch, clear stale data on auth failure, and render clear forbidden/error states.
- Component/E2E tests: signed-out, authorized, forbidden, cross-origin bearer, and no-second-prompt flows.

Mission Control already owns `@clerk/react`, its provider, publishable key, and shared sign-in URL. Do not add a second provider, Clerk application, or frontend secret.

### 3. Deployment contract

- `infra/cloud/platform/platform-services.mjs`: the scheduler child maps `CLERK_SECRET_KEY`, `CLERK_ISSUER` and `CLERK_AUTHORIZED_USERS` onto the EXISTING `PLATFORM_TASKS_API_CLERK_*` app-level secrets, and requires them for that child. **No other platform file changes.**
- `infra/cloud/docker/platform.Dockerfile` (and the three retired per-service images): `packages/service-auth` joins the explicit workspace-package copies and the `npm ci --workspace` list — see the image contract in §1.
- The manifest, the provisioner, the bootstrap, the env examples and the deploy workflows are **unchanged**: there is no new source, no new secret and no new provisioning path. The Clerk material was already being provisioned for tasks-api, and it is now read by a second child.

### 4. Shipped documentation

In the implementation PR:

- mark this design `shipped` with PR/date AFTER the delivery PR merges, in its own commit — the post-merge marker convention. The marker does not ship inside the delivery PR.
- update `docs/systems/content-scheduler.md` from public reads/legacy cookie auth to Clerk bearer + service principals;
- update `docs/systems/mission-control.md` to record the native-tab, cross-origin bearer topology;
- update `apps/mission-control/SPEC.md` with signed-out, forbidden, and authorized Content Scheduler flows plus E2E links.

### Out of scope — moved to their own task(s)

The following were built on this branch and are **not** part of this delivery. They are real work; they are platform/CI scope, and they are what made this PR unreviewable:

- the staging cross-origin matrix runner (`scripts/ops/content-scheduler-staging-matrix.mjs` and its test) and its readiness/credential/skip handling;
- the mutation harness (`infra/cloud/platform/tests/mutation-harness.mjs`) and its non-vacuity gate;
- the npm-workspace derivation work (the workspace resolution npm performs, the `.npmrc` chain, the plural selector) and the per-child role/derivation machinery it introduced.

AC4's evidence is a staging smoke (§ Acceptance-criterion verification matrix), so none of this is needed to accept this delivery.

## Data model and API contract changes

No database migration is required.

| Request | Response |
| --- | --- |
| Browser data request without bearer | `401 AUTH_REQUIRED` before Prisma |
| Invalid/expired/wrong-party/wrong-issuer bearer | `401 AUTH_REQUIRED` before Prisma |
| Valid Clerk JWT, subject not allowlisted | `403 AUTH_FORBIDDEN` before Prisma |
| Valid allowlisted Clerk JWT | Existing data/command result; actor comes from configured subject mapping |
| Valid scheduler service bearer | Existing service behavior and actor preserved |
| Clerk JWT on worker/import route | Rejected; no service-principal fallback |
| Valid route-specific worker/import secret | Existing behavior preserved |
| `GET /api/v1/auth/principal` | Existing `{ actor, kind }` response for the caller only |

The browser request contract changes from implicit cookie to `Authorization: Bearer <Clerk JWT>`. The legacy `tasks_api_session` cookie is no longer a scheduler credential.

## Rollout and rollback

1. Land code and contract tests.
2. Provision the staging Clerk verification material, subject allow-list, exact Mission Control origin, CORS origin, and the existing service/shared-secret credentials. Nothing new is provisioned: the Clerk values already exist for tasks-api.
3. Before browser promotion, prove every registered service bearer and each route-specific importer/worker secret against staging. Prove Clerk tokens cannot call service-only endpoints.
4. Deploy the protected staging API, then Mission Control, in one coordinated window. An old browser build fails closed during the interval; it must never recover through public reads.
5. **Staging smoke (AC4):** sign in to Mission Control once, open the native Content Scheduler tab, and observe one authenticated request answering `200`; then present a valid-but-not-allow-listed token and observe `403`. No second sign-in prompt appears, and the browser origin is the cross-subdomain Mission Control origin.
6. Provision and verify production values, deploy API then Mission Control, and repeat the safe smoke checks. Record deployed revision identity for both surfaces.
7. Roll back API and Mission Control together to their paired releases. Never reopen reads, restore the legacy cookie path, or disable auth to recover a frontend mismatch.

## Acceptance-criterion verification matrix

| AC | Planned verification |
| --- | --- |
| AC1 | API integration tests call list, today-status, representative read/write, and data-bearing auto-post routes without a token and assert `401 AUTH_REQUIRED` before handlers/Prisma. Mission Control component/E2E proves a clean signed-out browser redirects before the Content Scheduler tab mounts or fetches. |
| AC2 | Config/unit tests pin the existing Clerk application/key family and prohibit email authorization or sign-up UI. The scheduler's Clerk values are the ones already provisioned for tasks-api, so there is no second identity surface to create. Staging browser evidence signs in with the existing Sindustries identity and opens Content Scheduler without creating a second identity. |
| AC3 | API tests use a valid JWT for a non-allowlisted `sub` and assert `403 AUTH_FORBIDDEN` on reads and writes with no data. The staging smoke's second leg is the same boundary live: a valid-but-not-allow-listed token answers `403`. The tab component/E2E renders "Not authorized," clears stale content, and never mounts the calendar/composer. |
| AC4 | Unit tests prove every browser request obtains a fresh token and sends `Authorization`; exact-origin CORS/preflight tests cover staging and production pairs. The deployed **staging smoke** signs into Mission Control once, opens the native Content Scheduler tab, performs one authenticated request that answers `200`, and presents one valid-but-not-allow-listed token that answers `403`. That is a cross-subdomain bearer/CORS test, not an iframe-cookie test; a mutation-pinned harness is not required evidence. |
| AC5 | Contract tests exercise the current scheduler service bearer, CTO Craft ingest secret, worker publish/retry secret, and automation clients without new flags or headers. They assert service actor behavior remains identical, Clerk tokens fail on service-only routes, browser `x-actor` cannot override either principal, and the separate browser manual-publish command uses only the verified human actor. |
| AC6 | Invalid, malformed, expired, wrong-issuer, wrong-party credentials and unauthorized subjects produce sanitized `401/403`, no Prisma access, and no content/approval fields. Tests capture structured failure events or counters without tokens, claims, content, or PII; the staging smoke correlates a deliberate failure with scheduler boundary telemetry. |

User-visible browser flows use component and deployed E2E coverage. Clerk anti-bot or testing-token policy may prevent fully automated sign-in against custom domains; if so, record the exact blocker and run the same staging smoke manually in Chromium and WebKit. Localhost-only evidence cannot satisfy AC4.

## Risks and resolved decisions

1. **The extraction is the only place the ruling could be wrong.** The judgement is that it is smaller than the copy: two middleware files consume the authenticator, and the module's only coupling to its service was its config module. If a review finds otherwise, the fallback is a shared package that exports a factory without moving either service's call sites — but that would leave two copies of the boundary logic, which is the thing the ruling is about.
2. **Reusing the Tasks Clerk material must not widen the scheduler's boundary.** The key, the issuer and the subject allow-list are shared values; the authorized parties are NOT — they are the scheduler's own CORS list. Reusing the Tasks API's authorized-parties list would admit a Tasks-app-minted token that the scheduler's own CORS list does not admit.
3. **Manual publish currently collides with a worker route.** Resolve by adding a distinct browser manual-publish command and retaining the worker path and secret unchanged. Do not make a Clerk token a worker credential.
4. **Shell authorization can differ from scheduler authorization.** This is deliberate service ownership. The tab handles a real scheduler `403`.
5. **Current cookie design crosses a database boundary.** Delete it rather than retaining two browser identity sources.
6. **Production route secrets are optional in current code.** Make missing production secrets a boot error for service-only routes; retain pass-through only in explicit dev/test configuration.
7. **Auxiliary auto-post routes currently expose operational data and mutations.** Protect data and reconcile routes. If a public liveness endpoint is required, split it to a minimal non-sensitive response.
8. **Generic `/x/tweets/**` has a separate automation security history.** This task must not widen it to Clerk or claim it is covered. Any remaining credential gap stays separately tracked; it cannot justify leaving scheduler data public.
9. **No standalone Scheduler SPA exists.** AC1's redirect is owned by Mission Control. Direct unauthenticated API calls return JSON `401`, not an HTML redirect.
10. **Deployed Clerk topology must be proven live.** Current Mission Control relies on same-root-domain Clerk behavior rather than the older explicit satellite draft. Staging evidence must validate the current production-shaped configuration, not localhost assumptions.
11. **Observability can leak identity or content if implemented casually.** Log categories and request IDs, not credentials, claims, full subjects, item data, or approval data.
12. **Coordinated rollout creates a short fail-closed window.** This is acceptable and safer than compatibility fallbacks; paired rollback releases are required.
