# GymTrack

**Status:** Live (SPA + legacy REST agent API + MCP OAuth server)
**Last updated:** 2026-11-22
**Owner:** Rowan (engineering) · Tom (product)
**Repos:** `Stoffer-Industries/sindustries`
**Related tasks:** `18256740`, `f520c396`, `72d7cc3b`, `1474d515`, `bb09eaed`
**Related tech designs:**
- [GymTrack MVP](../specs/gymtrack-mvp-tech-design.md)
- [Agent-powered workouts](../specs/gymtrack-agent-powered-workouts-tech-design.md)
- [Public signup + social login](../specs/gymtrack-public-signup-social-login-tech-design.md)
- [MCP server + OAuth auth](../specs/gymtrack-mcp-server-oauth-auth-tech-design.md)
- [Clerk identity migration](../specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md)

---

## What this is

GymTrack is a Supabase-backed workout tracker SPA (`apps/gymtrack`) plus the server-side agent integration surfaces:

1. **OAuth-protected REST agent endpoints** under `/api/agent/*`, served by the Fly-hosted MCP service (`services/gymtrack-mcp/src/agentApi.js`). The Vercel serverless handlers under `apps/gymtrack/api/agent/*` were the previous host; they were removed once the Fly cutover was evidenced (task `6f49fd94`, WS3), so the Fly service is now the only host for these routes.
2. **A dedicated MCP OAuth server** under `services/gymtrack-mcp` that exposes tool discovery and invocation through JSON-RPC, with OAuth 2.1 Authorization Code + PKCE, hashed tokens, refresh-token rotation, and user revocation.
3. **A browser error telemetry relay** under `POST /api/telemetry`, served by the Fly-hosted MCP service (`services/gymtrack-mcp/src/telemetryApi.js`). The Vercel serverless adapter (`apps/gymtrack/api/telemetry.js`) is the previous host and stays in place until the Fly cutover is evidenced (task `6f49fd94`).

The browser app remains the user-facing product. The MCP service is a separate machine-facing boundary that uses the same Supabase project and the same per-user data model.

---

## Architecture and ownership

### Code

- `apps/gymtrack/` — Vite + React SPA, Clerk browser identity, Supabase data client, public sign-up/sign-in, workout logging/history/planned-workout UI, and the `AgentConsentPage` + `ConnectedAgentsPage`.
- `apps/gymtrack/api/agent/*` — the previous Vercel host for the agent-data routes; removed in PR #1181 (task `6f49fd94`, WS3) once the Fly cutover was evidenced. `apps/gymtrack/vercel.json` 308-redirects `/api/agent/*` to the Fly host so a stale Vercel client gets an API response rather than the SPA shell.
- `services/gymtrack-mcp/src/agentApi.js` — the Fly host for the agent-data routes: bearer parsing, OAuth identity resolution, per-route scope enforcement, and per-IP plus per-identity rate limiting.
- `apps/gymtrack/server/agentData.js` — shared data access/validation used by both the legacy REST handlers and the new MCP service so behaviour cannot drift silently.
- `apps/gymtrack/server/telemetryRelay.js` — shared relay semantics (shared-token validation, redaction, size caps, per-token rate limit, Grafana forwarding) used by both the Vercel adapter and the Fly relay, so the browser contract cannot drift between hosts.
- `services/gymtrack-mcp/src/telemetryApi.js` — the Fly host for `POST /api/telemetry`: per-IP rate limiting in front of the shared relay core.
- `services/gymtrack-mcp/src/app.js` — Express app exposing OAuth metadata, `/oauth/*`, and `/mcp`.
- `services/gymtrack-mcp/src/mcpTools.js` — MCP tool registry and per-tool scope enforcement.
- `services/gymtrack-mcp/src/repo.js` — Supabase-backed repository for OAuth clients, consents, codes, and tokens.
- `apps/gymtrack/supabase/migrations/20260804070000_mcp_oauth.sql` — static clients + consent/code/token schema + RLS.

### Service boundary

GymTrack owns its own domain in `apps/gymtrack` and its Supabase project. The MCP server is a separate runtime because it has a different transport and auth lifecycle from the browser SPA, but it still belongs to the GymTrack product boundary rather than to `services/tasks-api` or another shared backend.

The MCP service owns:

- OAuth authorization, token exchange, refresh rotation, and revocation for GymTrack agent access
- MCP tool discovery and invocation
- Verification that OAuth bearer tokens map to a single GymTrack user

The SPA owns:

- Human sign-in/sign-up UX
- Consent review UX (`/agent-consent`)
- Connected-agent visibility and revocation UX (`/settings/agents`)
- Workout logging, history, and planned-workout browsing

---

## Runtime behaviour and operational flow

### Browser auth and consent

1. The user signs in to GymTrack through Clerk. GymTrack identifies the account before selecting a factor: password-enabled accounts use password, imported/Google accounts without a password use a first-factor email code, and Google SSO remains available explicitly. A separate email-code mode handles Clerk's `needs_client_trust` challenge.
2. An external MCP client starts OAuth against `services/gymtrack-mcp`.
3. `/oauth/authorize` validates the client + redirect URI + PKCE parameters, then redirects the browser into `apps/gymtrack` at `/agent-consent`.
4. The app checks the Clerk session via `<AuthGate>`; if needed, it redirects through `/login` and preserves the full destination.
5. `AgentConsentPage` loads the client metadata from `public.gymtrack_oauth_clients`, then POSTs the user's approve/deny decision back to the MCP service with the current Supabase access token.
6. The MCP service verifies that Supabase token server-side, creates or updates `gymtrack_oauth_consents`, stores a hashed authorization code, and returns the client redirect URL.

### Shared Supabase client construction

The browser talks to Supabase through one shared supabase-js client (`apps/gymtrack/src/lib/supabase.js`) that is also the PostgREST transport. Its options are derived from the active identity provider, which is the single source of truth (`getActiveProvider()` in `apps/gymtrack/src/lib/clerkConfig.js`, read at module load).

- **Clerk path** — the client carries the `accessToken` option, so supabase-js sends the Clerk session JWT as the bearer token and Supabase Third-Party Auth resolves `auth.uid()` to the Clerk subject at the RLS boundary. supabase-js does not build its own auth client when that option is present: `client.auth` is a proxy that throws on every property access.
- **Supabase path** — the client is built **without** the `accessToken` option, so `client.auth` is the SDK's real auth client, the provider owns its session through `supabase.auth`, and no Clerk token can reach a Supabase request. The `supabase` value of `VITE_AUTH_PROVIDER` is therefore a runnable one-env-var rollback path, not only a dispatcher branch.

The two providers' `supabase.auth` surfaces differ by design. Three Clerk-path call sites still reach `supabase.auth` without a provider guard (`workouts-auth.js`, `connectedAgents.js`) and therefore hit the throwing proxy; the durable fix is to resolve identity from the provider-agnostic auth context rather than to add another provider guard.

### Sign-up email verification

Creating an account is a two-step flow whenever the identity provider requires the new email address to be verified. The browser contract is provider-agnostic and lives in `apps/gymtrack/src/lib/authContext.jsx`; both providers implement it.

- `signUp(email, password) -> { data, error }` returns `data.needsVerification === true` when the account was created but no session was issued. `data.verificationMode` names the mechanism (`'signup_email_code'` for both providers today). When a session is issued immediately, `data.needsVerification === false`.
- `verifySignUpCode(code) -> { data: { session }, error }` completes the pending sign-up. **The page never supplies the email address** — each provider already owns the pending sign-up attempt — so the view never becomes a second source of truth for it.

| Provider | Where the pending verification lives | How the code is verified |
|---|---|---|
| Clerk (`VITE_AUTH_PROVIDER=clerk`, production) | the `signUp` resource — `signUp.verifications` | `signUp.verifications.verifyEmailCode({ code })`, then `signUp.finalize()` |
| Supabase (`VITE_AUTH_PROVIDER=supabase`, rollback path) | the provider's stored pending sign-up email, consumed with the token | `supabase.auth.verifyOtp({ email, token, type: 'signup' })` |

`verifySignUpCode` is deliberately a separate method from `verifySignInCode`: the sign-in code and the sign-up code live on different provider resources (`signIn` vs `signUp`) and are different OTP types, so one combined method would put a provider-shaped switch in the shared contract.

The code is sent exactly once, at sign-up time (`signUp.verifications.sendEmailCode()` / the provider's own confirmation email). The verification step never re-sends it — a second send would invalidate the code the user already has.

### OAuth token lifecycle

1. The external client exchanges the authorization code at `POST /oauth/token` with `code_verifier`.
2. GymTrack validates PKCE, checks consent status, and issues:
   - a short-lived access token;
   - a long-lived refresh token.
3. Only SHA-256 hashes are stored in `public.gymtrack_oauth_tokens`; plaintext tokens are never written to the database.
4. `grant_type=refresh_token` rotates the refresh token. Re-using an already-rotated refresh token revokes the whole consent family.
5. `POST /oauth/revoke` revokes the full consent family for the presented token.
6. Browser-side revocation from `/settings/agents` sets `consent.revoked_at`; every MCP access-token validation and refresh exchange checks that field, so revoked connections stop working immediately.

### Agent connection entry point

When a signed-in user has no active row in `gymtrack_oauth_consents`, `/workouts` renders explicit Claude and ChatGPT connection options. Each option links to that provider's real MCP connector setup and displays GymTrack's remote MCP URL plus the seeded public client ID. The provider—not the SPA—must generate OAuth state and the PKCE challenge before calling `/oauth/authorize`.

Production URLs, redirect allowlists, provider steps, and remaining operator checks were previously in `docs/runbooks/gymtrack-agent-connect.md` (retired in PR #583). The provider-specific flows live in `docs/specs/gymtrack-mcp-oauth-dcr-tech-design.md` + `docs/specs/gymtrack-mcp-openclaw-oauth-client-tech-design.md`; re-create the operator runbook at `~/.openclaw/workspace/infra/runbooks/gymtrack-agent-connect.md` (the canonical workspace runbook directory per `agents/definitions/README.md` "Where operational runbooks live"; add a row to that repo's `infra/RUNBOOKS.md` when it is written) if Quinn needs to onboard a new MCP connector provider.

### MCP tool flow

1. The external client calls `POST /mcp` with `Authorization: Bearer <oauth access token>`.
2. The MCP service hashes the token, loads the token row and consent row, verifies expiry and revocation, and derives the acting `user_id` from the token record.
3. `tools/list` advertises:
   - `plan_workout`
   - `read_history`
   - `read_exercise_progression`
4. `tools/call` dispatches into `apps/gymtrack/server/agentData.js`, which reuses the same validation and Supabase query logic the legacy REST handlers use.
5. The acting user is always the token's `user_id`; tool arguments never supply the owner id, which is how the service enforces per-user isolation.

### Agent data endpoints on Fly

### Telemetry relay on Fly

The `/api/telemetry` relay is served by the Fly-hosted MCP service. The browser posts to the target named by the build-time `VITE_TELEMETRY_RELAY_URL` and falls back to the same-origin `/api/telemetry` while that variable is unset. The caller is authenticated with the per-deploy shared relay token (`VITE_TELEMETRY_TOKEN` in the bundle, `TELEMETRY_RELAY_TOKEN` server-side), and the payload is re-redacted before it is forwarded to the hosted Grafana tenant with the server-held credential. The relay semantics live in `apps/gymtrack/server/telemetryRelay.js`, which the Vercel adapter also calls, so the two hosts answer the same contract. The Fly route adds a per-IP limit in front of the relay's shared per-token limit (`GYMTRACK_MCP_TELEMETRY_RATE_LIMIT`, default `120` per `GYMTRACK_MCP_TELEMETRY_RATE_WINDOW_MS`, default `60000`).

### Agent data endpoints on Fly

The `/api/agent/planned-workouts`, `/api/agent/history`, and `/api/agent/exercises/:name/progression` routes are served by the Fly-hosted MCP service. Authentication is OAuth-only: the bearer token is resolved through `gymtrack_oauth_tokens` + `gymtrack_oauth_consents` (revocation and expiry checked on every request), and each route enforces its own scope (`workouts:write`, `history:read`, `progression:read`). There is no legacy static `gymtrack_agent_api_keys` path — it was decommissioned in task `1eb6e48c`. Request/response contracts are unchanged from the Vercel handlers, which preserves existing integrations from task `f520c396`. The routes are rate limited per IP before authentication and per authenticated token afterwards.

`POST /api/agent/planned-workouts` also carries the caller's Clerk subject onto the inserted `planned_workouts` row, because that column is `NOT NULL` (migration `20260922000200_repoint_agent_keys_fk.sql`). The value comes from the OAuth identity (`token.clerk_user_id`, falling back to `consent.clerk_user_id`); the Clerk subject comes from `gymtrack_oauth_tokens.clerk_user_id`, which is `NOT NULL` and was backfilled from `public.profiles.clerk_user_id`, so the write path cannot be missing one and the `409 { error: 'identity_not_linked' }` is a guard on that invariant rather than a failure mode the system can currently reach; the `plan_workout` MCP tool publishes the same machine-readable code (HTTP 409, JSON-RPC `error.data.code`) so the two transports agree. The row's RLS policy resolves the owner through `profiles.clerk_user_id` via `planned_workouts.user_id`; the inserted `planned_workouts.clerk_user_id` is a copy of the profile's Clerk subject that the policy does not constrain and that no FK constrains. The shared validator accepts canonical numeric strings for `reps` and `weight`, because agent lanes serialise numeric tool arguments as strings and the `plan_workout` schema advertises integers.

---

## Data contracts

### Supabase tables

| Table | Purpose | Notes |
|---|---|---|
| `workouts` | Logged workout sessions | `user_id`-scoped via RLS |
| `workout_sets` | Logged sets | Scoped through parent workout |
| `planned_workouts` | Planned workout shells | Shared by legacy REST and MCP |
| `planned_workout_sets` | Planned target sets | Shared by legacy REST and MCP |
| `gymtrack_agent_api_keys` | Legacy static REST credentials | Hashed token only |
| `gymtrack_oauth_clients` | MCP client allowlist | Static redirect-URI registration |
| `gymtrack_oauth_consents` | User-visible MCP connections | One active consent per user/client |
| `gymtrack_oauth_authorization_codes` | PKCE-bound authorization codes | Hashed code only |
| `gymtrack_oauth_tokens` | Access + refresh tokens | Hashed tokens only; family metadata for rotation/replay detection |

### MCP tools

| Tool | Required scope | Behaviour |
|---|---|---|
| `plan_workout` | `workouts:write` | Creates a `planned_workouts` row (with the profile's `clerk_user_id`) and child `planned_workout_sets` rows for the token's user |
| `read_history` | `history:read` | Reads recent workouts and set history for the token's user |
| `read_exercise_progression` | `progression:read` | Reads per-exercise progression for the token's user |

### OAuth metadata

- `GET /.well-known/oauth-authorization-server`
- `GET /.well-known/oauth-protected-resource`
- Public-client OAuth only (`token_endpoint_auth_methods_supported: ["none"]`)
- Authorization Code + PKCE (`code_challenge_method=S256`)
- Supported scopes: `workouts:write`, `history:read`, `progression:read`

---

## Runbook notes and failure modes

### Required env/config

SPA (`apps/gymtrack`):
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `VITE_AUTH_PROVIDER=clerk`
- `VITE_CLERK_PUBLISHABLE_KEY`
- `VITE_GYMTRACK_MCP_BASE_URL` when the MCP service is on a different origin

MCP service (`services/gymtrack-mcp`):
- `SUPABASE_URL` — canonical server-side project URL. Must be an absolute `https:` URL with a non-loopback host; the service validates it at startup and degrades to `503 temporarily_unavailable` on the affected OAuth paths if it is invalid.
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_ANON_KEY` — the project's publishable/anon key. Used only for the user-scoped read that resolves the caller to their `public.profiles` row; RLS is the gate, so the anon key is safe in a server process. The service-role key stays the only key that may write. Without it, `/oauth/authorize/decision` degrades to `503 temporarily_unavailable`.
- `GYMTRACK_MCP_ISSUER`
- `GYMTRACK_APP_URL`
- `GYMTRACK_WEB_ORIGIN` — the primary GymTrack web origin. It is always allowed by the CORS check.
- `GYMTRACK_WEB_ORIGINS` — optional, comma-separated list of additional web origins allowed to call the browser-facing routes (the telemetry relay and the agent consent flow). `GYMTRACK_WEB_ORIGIN` stays on the allow-list, so this only ever adds origins. Entries are normalised to scheme + host + port; an entry that is not an absolute `http(s)` origin fails the service at startup rather than being dropped, because a silently ignored origin is a silently blocked browser request. The production cutover needs both the canonical host and the legacy Vercel host that still serves the agent consent flow.
- `VITE_SUPABASE_URL` — deprecated fallback for the MCP service only, accepted when `SUPABASE_URL` is unset and logged as a deprecation warning on use. A server reading a `VITE_`-prefixed variable is a standing invitation to point the server at a browser value; do not add new consumers of it.
- `GYMTRACK_MCP_AGENT_RATE_LIMIT` — per-IP request allowance for the `/api/agent/*` routes, applied before authentication (default `120`).
- `GYMTRACK_MCP_AGENT_RATE_WINDOW_MS` — window for both agent limits (default `60000`).
- `GYMTRACK_MCP_AGENT_IDENTITY_RATE_LIMIT` — per-authenticated-token allowance for the `/api/agent/*` routes (default `600`).
- `GYMTRACK_MCP_TELEMETRY_RATE_LIMIT` — per-IP allowance for `POST /api/telemetry`, applied before the body is read (default `120`).
- `GYMTRACK_MCP_TELEMETRY_RATE_WINDOW_MS` — window for the telemetry per-IP allowance (default `60000`).
- `TELEMETRY_RELAY_TOKEN` — the shared relay token the browser presents as a bearer token. Provision it as a Fly secret on `gymtrack-mcp` with the same value as the Vercel project env var, so the two hosts accept the same token.
- `GRAFANA_CLOUD_OTLP_ENDPOINT` / `GRAFANA_CLOUD_OTLP_HEADERS` — the server-held Grafana credential used to forward a relayed event. Without them the relay answers `204` (intentional no-op) rather than failing the browser.

### Common failure modes

- **Dynamic client registration returns `500 server_error` / `503 temporarily_unavailable`** — `/oauth/register` makes exactly one outbound call: the Supabase insert of the new `gymtrack_oauth_clients` row. `503 temporarily_unavailable` means the project URL is missing or invalid (misconfiguration — check `SUPABASE_URL`); `500 server_error` means the request to the Supabase project failed at the transport layer. The response body carries a stable `error_description` and never a raw `TypeError`, URL, or key; the cause chain (cause code, target host, request id) is logged server-side only, so read the service logs rather than the client response. `GET /health` reports `degraded` with a `degradedReason` while the project URL is invalid.

- **`strategy_for_user_invalid` during sign-in** — the browser selected a factor that is not in Clerk's `supportedFirstFactors` for that account. Treat the factor list as the source of truth. In particular, Google-imported accounts can have `email_code` and `oauth_google` but no password; GymTrack must send the first-factor email code instead of submitting a password.
- **Client-trust code prepared as a first factor, or vice versa** — Clerk exposes both flows as email codes, but they use different methods. Preserve GymTrack's `verificationMode`: first-factor codes use `signIn.emailCode.verifyCode()`, while `needs_client_trust` codes use `signIn.mfa.verifyEmailCode()`.
- **Legacy `*.vercel.app` login errors on Safari** — production auth must begin at `https://gymtrack.sindustries.co.nz`. The legacy hostname redirects there before Clerk loads so Clerk uses its direct first-party Frontend API rather than deriving an unavailable `/__clerk` proxy.
- **MCP client redirect URI mismatch** — `/oauth/authorize` returns `invalid_client` / `redirect_uri is not registered`. Fix the row in `gymtrack_oauth_clients` (or add the right client metadata before rollout).
- **`/oauth/authorize/decision` returns `400 invalid_request` with "This session is not linked to a GymTrack profile."** — the caller's session is valid, but the user-scoped read of `public.profiles` returned no row, so the service cannot write the OAuth consent row (both `user_id` and `clerk_user_id` are NOT NULL). The caller's GymTrack profile must exist and carry a Clerk subject. The same response with "This session has no linked GymTrack identity." means the profile row exists but its `clerk_user_id` is still null (a pre-cutover account that has not signed in since the Clerk migration).
- **Consent appears revoked but a client still holds a token** — expected: the client may still possess the old plaintext token, but MCP requests fail because the service checks `consent.revoked_at` at request time.
- **Refresh-token replay** — the family is revoked. The user must reconnect the client through the browser flow.
- **Missing service-role key** — both legacy REST and MCP OAuth server fail closed; they do not fall back to browser anon auth for server-side routes.
- **Google sign-in does nothing on click (silent no-op)** — the OAuth click is owned by the shared `useOAuthRedirect()` hook (`apps/gymtrack/src/lib/useOAuthRedirect.js`), which is the single total error boundary for both `/login` and `/signup`. It never rejects, so a provider that throws surfaces as an inline error instead of an unhandled promise rejection; a provider error with an empty or missing `message` is normalised to the fallback copy so the banner always has something to render; a provider that resolves without navigating is caught by a 5-second bounded fallback that tells the user to retry or use email + password. The Google button stays disabled while a redirect is in flight, and starting the email + password flow clears the OAuth error so it cannot linger above the email or verification form. If the button now shows that error, the next question is the Clerk instance, not the app: the Clerk Backend API `GET /v1/oauth_applications` must return a Google OAuth application, with `https://gymtrack.sindustries.co.nz` and `https://gymtrack.sindustries.co.nz/sso-callback` allowlisted as redirect URLs. Google OAuth client credentials are Tom-only, so that wiring is a separate `[openclaw-needed]` escalation, not a code fix.
- **Sign-up leaves the user at `/workout` and is bounced back to `/login`** — the account was created but no session was issued, so the provider reported `needsVerification` and the page did not render the code-entry step. Check that `signUp` returns `data.needsVerification` (not a boolean the page ignores) and that `SignUpPage` renders the verification block when it is set. The same symptom appears if the code was emailed but the page never asks for it. Note that a *wrong* code is expected to surface as an inline error with the entered credentials preserved — that is the designed behaviour, not this failure.
- **SSO destination lost after the Clerk round trip** — `sessionStorage` is unavailable (iOS Safari with cookies blocked, some private-browsing states). The helper never throws now, and `/sso-callback` falls back to `/workout` instead of the requested protected route. Losing the destination is the accepted degradation; the sign-in itself still completes.

### Manual checks after deploy

1. Hit `GET /.well-known/oauth-authorization-server` and confirm issuer + endpoints are correct.
2. Hit `GET /health` and confirm `status` is `ok` — a `degraded` status with a `degradedReason` means the project URL is missing or invalid.
3. POST a dynamic client registration body to `/oauth/register` and confirm `201` with a `client_id` and the echoed `redirect_uris`, and no `client_secret` for a public client.
4. Start an OAuth flow from a registered client and confirm `/agent-consent` loads with the expected scopes.
5. On a fresh iOS Safari session, open `/login`, tap "Continue with Google", and confirm the Google consent screen appears. If the page instead shows "Could not start Google sign-in…" or a Clerk error, the app is behaving correctly (no silent no-op) and the Clerk OAuth application / redirect allowlist is missing.
6. Approve, exchange the code, call `tools/list`, then revoke from `/settings/agents` and verify the same token stops working.
7. Re-run the three legacy REST curl examples from `apps/gymtrack/README.md` with an existing static key.
8. In a fresh Safari/WebKit context, verify both a password-enabled account and an account without a password reach the correct code/session state without `strategy_for_user_invalid`.

### Lockfile-fidelity gate (CI)

The `gymtrack-mcp production` deploy job builds the production Dockerfile and asserts that the dependency graph installed inside the resulting image matches the root `package-lock.json` exactly, for every direct production dependency `services/gymtrack-mcp/package.json` declares. The expected versions come from the lockfile; the observed graph comes from `npm ls --omit=dev --depth=0 --json` inside the image.

The observed graph is piped into `services/gymtrack-mcp/scripts/verify-lockfile-fidelity.mjs` over **stdin**. It is never placed in an argv element or an environment variable. The image's hoisted workspace install makes that document large — npm ls enumerates every extraneous package — and passing it as a command-line argument exceeded the runner's per-argument exec limit, so node never started and the fidelity assertions never ran at all. The failure looked identical for a healthy image and a drifted one.

The verifier's exit codes are the diagnostic:

| Exit | Meaning |
|---|---|
| `0` | The installed graph matches the lockfile exactly. |
| `1` | `npm ls` reported an invalid dependency graph (root or a nested node). |
| `2` | A direct dependency is missing from the installed graph. |
| `3` | An installed version differs from the lockfile version. |
| `4` | The input was unusable (unreadable lockfile, malformed or empty JSON). |

On failure every diagnostic line — the summary and the supporting detail — is written to stderr, so the CI log shows the whole explanation next to the failed step.

The gate runs in the `gymtrack-mcp production` job only. It does not block a staging deploy, and it does not depend on the `FLY_API_TOKEN` production secret — but the job as a whole does. `FLY_API_TOKEN` is now registered on the production GitHub environment, so the job authenticates there; the repo-level copy remains as the fallback the job has always used.

### OAuth discovery smoke check and workflow shell-syntax guard (CI)

After the deploy, the same job asserts that the running app advertises the expected OAuth discovery document: it fetches `/.well-known/oauth-authorization-server` and greps for the `registration_endpoint` the MCP clients use to register dynamically.

That step failed on `main` with a shell syntax error rather than a verdict, while the deployment it was checking was healthy. The cause was a `stable-fallback` annotation comment placed between the two halves of a backslash-continued pipeline:

```bash
curl --fail ... --max-time 15 \
  "https://${FLY_APP}.fly.dev/.well-known/oauth-authorization-server" \
  # stable-fallback: ...
  | grep -F '"registration_endpoint":"..."'
```

Bash removes the backslash-newline, so the comment swallowed the rest of the logical line — including the `| grep` — and the next physical line began with a bare `|`. The machine had already been updated when the step died, so a healthy deployment read as a failed one and the job exited non-zero with no explanation of what had actually been deployed.

The annotation now sits after the command, clear of the continuation.

Because a `run:` block is not parsed by the workflow engine, a shell syntax error inside one stays invisible until the job runs it — and then it fails during a production deploy, after the machine has already been updated. `tests/cloud/scripts/check-workflow-shell-syntax.mjs` now parses every `run:` block in every workflow with bash, and `tests/cloud/tests/check-workflow-shell-syntax.test.mjs` covers it. The failure lands on the PR that introduced it. The check is deliberately syntax-only: it asserts that the script parses, not that the service it calls is healthy.

---

## Future extraction: generic MCP OAuth server

The OAuth 2.1 Authorization Code + PKCE server in `services/gymtrack-mcp/src/app.js` (authorize/token/refresh/revoke, PKCE validation, hashed code/token storage, refresh-token rotation) is protocol-generic — nothing in that logic is GymTrack-specific. What *is* GymTrack-specific today is the persistence layer: `src/repo.js` reads/writes GymTrack's own Supabase tables (`gymtrack_oauth_clients`, `gymtrack_oauth_consents`, `gymtrack_oauth_authorization_codes`, `gymtrack_oauth_tokens`), and the seeded OAuth clients (`claude-desktop`, `chatgpt`, `local-dev`) are GymTrack-only rows.

This is a deliberate one-consumer build, consistent with `docs/ARCHITECTURE.md`'s guidance not to build speculative shared infrastructure before a second consumer exists. It does brush against that same doc's "do not build a bespoke OAuth server inside a product service" principle — acceptable for now because Sindustries has no canonical cross-product identity plane yet (per `docs/ARCHITECTURE.md`, that's explicitly future work, not a shipped system).

**When a second product needs "let an external agent connect via OAuth":** don't copy-paste this server. Extract the OAuth 2.1 authorize/token/refresh/revoke mechanics from `services/gymtrack-mcp/src/app.js` into a shared package or standalone `services/oauth-server`-style domain service, with the client/consent/code/token persistence parameterized per product (or migrated onto the shared identity plane if that exists by then). GymTrack's `src/repo.js` is the template for what a product-specific adapter into that shared server would look like.

## Related specs, tasks, and PRs

- Tasks: `18256740`, `f520c396`, `72d7cc3b`, `1474d515`, `bb09eaed`, `83edc146`
- Tech designs:
  - `docs/specs/gymtrack-mvp-tech-design.md`
  - `docs/specs/gymtrack-agent-powered-workouts-tech-design.md`
  - `docs/specs/gymtrack-public-signup-social-login-tech-design.md`
  - `docs/specs/gymtrack-mcp-server-oauth-auth-tech-design.md`
  - `docs/specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md`
  - `docs/specs/fix-gymtrack-lockfile-verification-argv-overflow-tech-design.md`
- Agent connection rollout runbook: `~/.openclaw/workspace/infra/runbooks/gymtrack-agent-connect.md` (canonical workspace location per `agents/definitions/README.md` "Where operational runbooks live"; was at `docs/runbooks/gymtrack-agent-connect.md`; retired in PR #583 — re-create there, with a row in that repo's `infra/RUNBOOKS.md`, when onboarding a new MCP connector provider)
