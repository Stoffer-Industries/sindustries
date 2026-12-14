# GymTrack — Behavioural spec

Task: `18256740` (Shape GymTrack MVP from saved prototype), `f520c396` (Agent-Powered Workouts), `72d7cc3b` (Public Sign-Up with Social Login), `1474d515` (GymTrack MCP Server with OAuth Auth), `2306125e` (Workouts Tab with Connect to Your Agent CTA), `bb09eaed` (Migrate identity from Supabase Auth to Clerk — Phase 3 code cutover).
Tech design: `docs/specs/gymtrack-mvp-tech-design.md`, `docs/specs/gymtrack-agent-powered-workouts-tech-design.md`, `docs/specs/gymtrack-public-signup-social-login-tech-design.md`, `docs/specs/gymtrack-mcp-server-oauth-auth-tech-design.md`, `docs/specs/gymtrack-workouts-tab-connect-agent-cta-tech-design.md`, `docs/specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md`.
Product spec: `brain/tasks/specs/gymtrack-mvp-2026-07-07.md`, `brain/tasks/specs/in-progress/gymtrack-agent-powered-workouts.md`, `brain/tasks/specs/in-progress/gymtrack-signup-social-login-2026-07-27.md`, `brain/tasks/specs/in-progress/gymtrack-mcp-server-oauth-2026-07-27.md`, `brain/tasks/specs/in-progress/gymtrack-workouts-tab-connect-agent-2026-07-27.md`.

## Overview

GymTrack is a workout tracker SPA deployed at a stable URL, accessible from iOS Safari without an app install. Workouts are persisted in Supabase, scoped per-user via RLS. Any visitor can create their own account via a public sign-up page — GymTrack is a real multi-tenant product, not a single-user app.

### Identity provider switch (task `bb09eaed` Phase 3 cutover)

GymTrack's identity layer is gated on `VITE_AUTH_PROVIDER`:

- `supabase` (default) — Supabase Auth signs the user in directly; supabase-js sends a Supabase JWT to Supabase Postgres. The provider mounts and owns its own session: the shared supabase-js client is constructed WITHOUT the `accessToken` option, so `supabase.auth` is the SDK's real auth client and the mount effect's `getSession()` resolves.
- `clerk` — Clerk signs the user in; supabase-js sends the Clerk session JWT, which Supabase Third-Party Auth validates against Clerk's JWKS. RLS reads the verified text subject from `auth.jwt()->>'sub'`; `auth.uid()` remains UUID-typed and must not be used for Clerk's `user_...` subjects. Workouts, MCP OAuth rows, and planned-workout rows reference `public.profiles.id`, while their policies resolve that UUID through `profiles.clerk_user_id`.

The flag is read at build time by Vite (no runtime inspection); rollback is one env-var flip and a re-deploy. Apple stays in `DISABLED_OAUTH_PROVIDERS` regardless of the active provider until Quinn wires the Apple Developer account.

The two providers' `supabase.auth` surfaces differ **by design**. supabase-js (2.x) does not build its own auth client when the `accessToken` option is present — it installs a proxy over `client.auth` that throws on every property access — so the shared client in `apps/gymtrack/src/lib/supabase.js` carries that option on the Clerk path only. On the Supabase path the client is constructed without it, the provider owns its session through `supabase.auth`, and no Clerk token can reach a Supabase request. The Clerk path's three unguarded `supabase.auth` call sites are a separate defect tracked in the tech design's risk R1.

GymTrack now exposes **two agent surfaces**:

1. **OAuth-protected REST agent endpoints** under `/api/agent/*`, served by the Fly-hosted MCP service (the static bearer-key path was decommissioned in task `1eb6e48c`).
2. **A discoverable MCP server** (`services/gymtrack-mcp`) that uses OAuth 2.1 Authorization Code + PKCE, issues hashed access/refresh tokens, and lets a user approve or revoke an external client without any manual database work.

The user-facing app surfaces planned workouts (created via either agent surface), lets the user log actuals against planned sets, and now includes an **Agents** settings screen where the user can see and revoke connected MCP clients.

### Identity verification — Slice B (Phase 3)

Slice A (PR #734, MERGED 2026-09-23) shipped the `AuthProvider` dispatcher + Clerk SDK + supabase-js JWT bridge. Slice B closes the live data-plane verification gap against the wired Clerk instance:

- `apps/gymtrack/test/e2e/signin-clerk.spec.ts` exercises the email + password sign-in path through Clerk. It runs only when `CLERK_TEST_URL` is set and then requires dedicated `CLERK_TEST_EMAIL` + `CLERK_TEST_PASSWORD` credentials; Supabase-only E2E configuration never activates it.
- `apps/gymtrack/supabase/migrations/20260924000000_clerk_rls_third_party_auth_assert.sql` is the forward repair migration: it rewrites every user-owned policy from UUID-only `auth.uid()` to the verified text `auth.jwt()->>'sub'` claim, then asserts all eight policies and the Phase 2 FK shape.
- `infra/cloud/scripts/run-clerk-rls-test.sh` verifies the control-plane integration, mints real session JWTs for two existing Clerk test users, seeds one workout each, and queries Supabase's public Data API with those bearer tokens. It passes only when each user sees exactly its own fixture.

Live e2e + RLS verification is gated on `VITE_CLERK_PUBLISHABLE_KEY` + `CLERK_SECRET_KEY` landing in Vercel + the staging environment (Quinn / Tom Phase 0 work, complete as of 2026-09-23 per Quinn beat 293); the Slice B runbook is the assertion that produces the AC1 evidence.

The custom browser flow uses Clerk v6's resource methods. Before choosing a credential strategy, GymTrack calls `signIn.create({ identifier })` and treats Clerk's `supportedFirstFactors` as the source of truth. Password-enabled accounts continue with `signIn.password()`; accounts imported from Google without a Clerk password use their supported `email_code` first factor instead, so the browser never submits the invalid password strategy that Clerk rejects with `strategy_for_user_invalid`. The code form records whether it is completing that first factor or a later `needs_client_trust` challenge and calls `signIn.emailCode.verifyCode()` or `signIn.mfa.verifyEmailCode()` respectively before `finalize()`. Google starts with `signIn.sso()`. The requested protected-route destination is stored in same-origin session storage before SSO and consumed once by `/sso-callback`; invalid or cross-origin destinations fall back to `/workout`. The email/password forms mount `#clerk-captcha` before they invoke Clerk so Turnstile can settle in the page instead of falling back to a detached invisible challenge. Failed credentials and failed sign-up attempts restore the enabled submit button and display Clerk's user-facing `longMessage` inline; a stalled sign-up security check times out after 15 seconds and becomes retryable. `https://gymtrack.sindustries.co.nz` is the canonical production origin because it shares the `sindustries.co.nz` site boundary with `clerk.sindustries.co.nz`; requests to the legacy `gymtrack-sigma-pied.vercel.app` hostname permanently redirect to the canonical origin with their path and query string preserved before Clerk loads.

### Identity verification — Slice C (Phase 4 verified-email linking)

Slice C (PR #809, MERGED 2026-10-12 — merge commit `e0cc3be0` against task `bb09eaed`) wires the post-sign-in link from a freshly-issued Clerk session to the legacy `public.profiles` row that the Phase 2 FK repoint left behind. The user-visible flow runs entirely in the browser once the Clerk session is established; there is no extra UI step for the user:

1. After a successful Clerk sign-in, `apps/gymtrack/src/lib/clerkAuth.jsx` watches `useUser()` + `useSession()` and, on a user/session change where the user has a `primaryEmailAddress` with `verification.status === 'verified'`, calls `supabase.rpc('link_clerk_user_to_profile', { p_clerk_user_id, p_email, p_email_verified: true, p_signup_source })`.
2. The RPC `public.link_clerk_user_to_profile(p_clerk_user_id text, p_email text, p_email_verified boolean, p_signup_source text default 'clerk_first_login')` is `SECURITY DEFINER` and is granted `EXECUTE` to the `authenticated` role only. It enforces three idempotent cases, in order, and returns the resulting `public.profiles` row:
   - **Already linked** — a profile with `clerk_user_id = p_clerk_user_id` already exists. Return it; no write.
   - **Verified-email match** — a profile with `clerk_user_id IS NULL` and `lower(email) = lower(p_email)` exists. Set its `clerk_user_id` to the new Clerk subject, record `signup_source` (`google_oauth` / `email_password` / `clerk_first_login` per the inferred provider + `passwordEnabled` flag from `externalAccounts[0]`), set `linked_at`, and return the row.
   - **Fresh insert** — no existing row matches. Insert a new `public.profiles` row with `clerk_user_id`, `email`, `signup_source`, and `linked_at = now()`, and return it.
3. The RPC rejects unverified-email matches against a legacy row by raising `unverified_email_cannot_link` (`SQLSTATE P0001`); the caller logs and ignores it. Per `docs/ARCHITECTURE.md` § Account linking, only `email_verified: true` may merge into an existing account — verified-email ownership is the proof-of-control signal Google issues for OAuth logins.
4. RPC errors are caught in the `useEffect` and logged but do **not** block sign-in. The function is idempotent (each of the three cases is a no-op or a single upsert keyed on `clerk_user_id`), so a transient failure self-heals on the next session change.
5. From the user's perspective, the link is invisible: a returning Google user who previously signed up via Supabase lands on `/workout` with their existing workout history already attached to the Clerk session, and a brand-new Clerk sign-in gets a fresh `public.profiles` row created on the spot.

References: task `bb09eaed` (Migrate GymTrack identity from Supabase Auth to Clerk); PR #809 (`e0cc3be0`); migration `apps/gymtrack/supabase/migrations/20261013000000_clerk_phase_4_link_existing_users.sql`; tests in `apps/gymtrack/src/lib/clerkPhase4Linking.test.js`; tech design § Phase 4 in `docs/specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md`.

**Verification layer (non-e2e).** The user-visible flow above is exercised end-to-end by the live Clerk + Supabase boundary test Quinn ran on 2026-10-08 (referenced in PR #809 / task `bb09eaed`), where two real Production Clerk users drove the actual `link_clerk_user_to_profile` RPC through PostgREST and each saw exactly its own profile + workout. The in-repo unit test `apps/gymtrack/src/lib/clerkPhase4Linking.test.js` is a Vitest fixture that re-derives the same assertions locally: it reads the migration SQL + `clerkAuth.jsx` from disk, strips SQL comments, and asserts (a) the SECURITY DEFINER function signature, (b) the verified-email → set-`clerk_user_id` case, (c) the unverified-email → `unverified_email_cannot_link` case, (d) the no-row → fresh-insert case, and (e) the `clerkAuth.jsx` `.rpc('link_clerk_user_to_profile', …)` wiring. A real Playwright e2e spec under `apps/gymtrack/test/e2e/` driving a live Clerk sign-in through `/login` and asserting the resulting `public.profiles` row is a follow-up (gated on `CLERK_TEST_URL` + a real Clerk test deployment; out of scope for this docs-only PR per the original task AC2 — "no code, migration, or test files are touched by this PR").

## Users

- **Anyone** — can self-sign-up at `/signup` with email + password or Google. Apple is gated on the Supabase project having Apple configured — currently disabled, so the Apple button is not rendered.
- **Existing GymTrack users** — can sign in at `/login` with email + password, or with Google when the flow originates from a protected route such as `/agent-consent`.
- **MCP clients** — authenticate through the GymTrack MCP OAuth flow. The issued bearer token is scoped to one GymTrack user and one consent record; it can discover tools, plan workouts, read history, and read exercise progression, but only for that user. The same OAuth token is accepted by both the MCP server (`/mcp`) and the REST endpoints under `/api/agent/*`.

## Flows

### Sign up

1. An unauthenticated visitor can reach `/signup` directly or from the `/login` link.
2. The page renders Google as the primary OAuth CTA. Apple stays hidden while it remains in `DISABLED_OAUTH_PROVIDERS`.
3. A collapsed "Use email + password instead" panel reveals the fallback form.
4. On success, Supabase creates the user and the visitor is redirected to `/workout` or to the originally intended protected destination.
5. When the identity provider reports that the new account still needs its email address verified (`data.needsVerification`), no session exists yet, so the page renders a verification-code step instead of navigating. The provider has already emailed the one-time code. The step mirrors the sign-in verification UI: a "Verification code" input, a "Verify and create account" button, and an inline error region. The address and password the visitor already entered stay mounted, and the Create-account button is disabled and relabelled "Verification pending", so a mistyped or expired code can be corrected and retried without retyping the credentials and without creating the account twice. A correct code completes the sign-up and redirects to the same destination as the immediate-session path.
6. Errors render inline and the buttons re-enable for retry.
7. Clicking the Google CTA either redirects to Google's consent screen or shows a visible inline error — it never fails silently. The OAuth click is owned by the shared `useOAuthRedirect()` hook (`apps/gymtrack/src/lib/useOAuthRedirect.js`), which both `/login` and `/signup` consume, so the two pages behave identically. Every provider failure carries a non-empty message: a provider error with an empty or missing `message` is normalised to the fallback copy rather than rendering nothing. While the redirect is in flight the page shows "Redirecting to Google…" and the Google button stays disabled, so a second click cannot cancel the pending fallback; if the provider accepts the request but the browser has not navigated after 5 seconds, the hook surfaces "Could not start Google sign-in. Try again, or use email + password instead." Errors render outside the collapsed email panel, so an OAuth failure is visible on the default (panel-collapsed) view. Starting the email + password flow clears any OAuth error, so a failed Google attempt cannot linger above the email form.

### Sign in

1. Open the app while signed out → land on `/login`.
2. Sign in with email + password, or with Google when continuing into a protected route.
3. If Clerk reports that the account has no password factor but does support `email_code`, GymTrack sends a one-time email code and asks the user to enter it; the entered password is not submitted to Clerk.
4. On success → redirect to `/workout` or back to the protected destination that triggered the redirect.
5. On error → inline error banner; controls re-enable.
6. The Google CTA follows the same contract as sign-up: redirect or visible inline error, never a silent no-op (shared `useOAuthRedirect()` hook, 5-second bounded fallback, "Redirecting to Google…" status while in flight, button disabled while the redirect is in flight). Every provider failure carries a non-empty message, and starting the email + password flow clears any OAuth error so it cannot linger above the email or verification form.

### Connect and authorize an external MCP client

1. When `/workouts` finds no active OAuth consent, it shows **Connect to your agent** with explicit Claude and ChatGPT options, the remote MCP URL, and the seeded public client IDs.
   - **Claude deep link.** `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=<name>&connectorUrl=<url>` — the contract Anthropic actually shipped, per the maintainer's closing comment on [anthropics/claude-ai-mcp#74](https://github.com/anthropics/claude-ai-mcp/issues/74) (@localden, 2026-05-13). The path (`/customize/connectors`) and param names (`connectorName`, `connectorUrl`) are load-bearing: the earlier proposal in that issue's opener used `/settings/connectors?mcpName=...&mcpServerUrl=...`, which Anthropic did *not* ship. With the wrong shape the Add Custom Connector modal opens generically without pre-filling the Name and Remote MCP server URL fields. `connectorName` is the seeded OAuth client display name; `connectorUrl` is the GymTrack MCP base URL with `/mcp` appended (URL-encoded). The link opens Claude's Add Custom Connector modal with both fields pre-filled.
   - **ChatGPT connector.** OpenAI's published docs confirm Developer Mode / custom MCP connectors with write actions are available on **any paid ChatGPT plan** — Plus, Pro, Business, Enterprise, or Edu — and only the Free tier is excluded ([OpenAI: Developer mode and MCP apps in ChatGPT](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)). ChatGPT does not offer a pre-fillable deep link for the connector screen the way Anthropic does, so the card links to `https://chatgpt.com/` (the ChatGPT root) and walks the user through Settings → Apps → Create (Developer Mode), adding GymTrack with the GymTrack MCP URL, choosing OAuth, scanning tools, authorising, and saving. The seeded `chatgpt` OAuth client row in `public.gymtrack_oauth_clients` (registered redirect URI `https://chatgpt.com/connector_platform_oauth_redirect`, migration `20260804070000_mcp_oauth.sql`) is reused end-to-end — no new migration, no new env var, no new service. Card copy includes a Free-tier note so a Free-tier user is not led into a dead end. Re-added under task `696f2487-4817-4ecb-83fb-480b6ce654cc` (2026-09-10) after Tom verified on a paid-tier ChatGPT account that Developer Mode / custom MCP connectors with write actions are reachable on Plus-or-above plans. The prior task `91994011-5c34-4af5-8ef4-40daac604e64` (2026-08-23) removed ChatGPT on a now-superseded assumption that custom MCP connectors with write actions were Business / Enterprise / Edu only; that design is annotated as superseded by `docs/specs/gymtrack-readd-chatgpt-connect-option-2026-09-10-tech-design.md`.
2. Selecting a provider opens its real MCP connector configuration. The user adds `https://gymtrack-mcp.fly.dev/mcp`; the external client generates OAuth state + a PKCE challenge and starts OAuth against `GET /oauth/authorize` on the GymTrack MCP server.
3. **Redirect target depends on the device.** If the connecting app registered a loopback `redirect_uri` and can actually receive the redirect on this device (e.g. a desktop listener on `http://127.0.0.1:8789/callback`), the browser returns there and the connecting app exchanges the code silently. Otherwise the redirect lands on the hosted page at `https://<gymtrack-app-host>/oauth/callback` — see "Hosted OAuth callback page" below.
4. The MCP server validates `client_id`, `redirect_uri`, requested `scope`, and PKCE (`code_challenge`, `code_challenge_method=S256`), then redirects the browser into GymTrack at `/agent-consent?...`.
5. If the user is not signed in, `<AuthGate>` redirects them to `/login`, preserving the full consent URL. The user can continue with Google or email/password and lands back on `/agent-consent`.
6. `/agent-consent` shows the client name (with `client_id` fallback) and the requested scopes. The registered `redirect_uri` is intentionally not surfaced to the user — it is a server-side OAuth concern, and the security-relevant signal the user actually inspects is the requested scopes.
7. Approve → GymTrack POSTs the decision to the MCP server with the signed-in Supabase access token; the MCP server verifies the user session, creates/updates the consent row, stores a hashed authorization code, and returns the client redirect URL with `code` and `state`.
8. Cancel → the user is redirected back with `error=access_denied`.
9. The external client exchanges the code at `POST /oauth/token` with a PKCE verifier. GymTrack returns a short-lived bearer access token plus a rotated refresh token. Plaintext tokens are never stored in Supabase.

### Hosted OAuth callback page

1. When the redirect target above is the hosted `https://<gymtrack-app-host>/oauth/callback` route (i.e. the user's device cannot receive a loopback redirect), GymTrack renders `AgentOAuthCallbackPage` with the OAuth `code` / `state` / `error` / `error_description` query parameters.
2. `?code=…&state=…` → success view: the page displays the one-time authorization code in a labelled `<output>` and provides a copy-to-clipboard button. The page itself never calls back to any server — the connecting app exchanges the code at `POST /oauth/token` with its PKCE verifier.
3. `?error=…&error_description=…` → denial view: the page surfaces the OAuth error and `error_description` (falling back to the bare error code when no description is supplied) inside a `role="alert"` banner so a screen reader announces it.
4. Neither parameter present → the page renders an "no authorization code was returned" fallback so the route is never blank. The page is intentionally NOT wrapped in `<AuthGate>` — the user lands here from the external MCP client, possibly on a different device than the one that started the flow.

### Manage connected agents

1. From `/workouts`, tap the **Agents** tab to open `/settings/agents`.
2. The page lists active MCP consents, newest first, showing client name, granted time, requested scopes, and last-used time when available.
3. Tap **Revoke access** → the consent row is marked revoked immediately.
4. Any future MCP tool call or refresh-token exchange for that consent fails because the server checks `consent.revoked_at` on every use.

### Log a workout

1. From `/workout`, the date defaults to today.
2. Pick an exercise from the catalogue or choose "Other" and type a custom name.
3. Enter reps and weight; select kg/lb.
4. Tap "Add set" → the set appears under "In this workout", grouped by exercise.
5. Repeat for additional sets/exercises. Remove a set via its Remove button.
6. Tap "Save workout" → creates the workout + all sets in Supabase.
7. On success → success banner; pending list cleared.
8. On error → error banner; pending list retained so the user can retry.

### View history

1. From `/history`, the last 30 days of workouts load.
2. Workouts are grouped by date (newest first). Each workout shows its set count and the per-set breakdown.
3. Empty state: "No workouts in the last 30 days. Log one from the Log tab."

### Browse planned workouts

1. From `/workout` or `/history`, tap the "Workouts" tab → land on `/workouts`.
2. The page fetches the signed-in user's pending planned workouts (`planned` or `started`), ordered soonest-first by `scheduled_for` ascending.
3. Each workout renders as a card with title, scheduled date, exercise/set summary, and Today/Overdue badge when relevant.
4. If there is no active agent consent, the provider-specific connection CTA appears independently of whether pending workouts exist.
5. Empty state: "No upcoming workouts yet. Once connected, your agent can plan one for you."
6. Tap a workout card → land on `/workout?date=YYYY-MM-DD`; if a plan exists for that date, plan mode is rendered.
7. Error state: inline error banner with retry by reload.

### Log a workout against a plan

1. From `/workout`, if a planned workout exists for the selected date (`planned`/`started`), the screen renders plan mode instead of the freeform form.
2. Plan mode shows the plan title and optional notes, then one table per exercise. Each row shows target reps/weight and editable actual inputs pre-filled from the target values.
3. An "Add an extra (non-planned) set" form remains available below the plan.
4. Tap "Save workout" → creates a `workouts` row linked to the plan and one `workout_sets` row per planned set, plus any extra freeform sets. The plan is marked `completed`.
5. On success → success banner; completed plans no longer re-render for that date.
6. If no plan exists for the selected date, the screen falls back to freeform logging.

### Sign out

- From `/workout`, tap "Sign out" → session cleared → redirect to `/login`.

## Screens

| Route | Component | Notes |
|---|---|---|
| `/` | redirect | → `/workout` if signed in, else `/login`. |
| `/login` | `LoginScreen` | Email/password form plus Google CTA when available; preserves protected-route destination, selects only factors Clerk supports for the account, and handles first-factor and client-trust email codes. The Google CTA is a total error boundary (shared `useOAuthRedirect()` hook): redirect or visible inline error, never a silent no-op. |
| `/signup` | `SignUpPage` | Public sign-up — Google CTA + collapsed email/password panel. Errors render outside the collapsed panel so an OAuth failure is always visible. When the provider requires email verification, a code-entry step renders below the form and the entered address/password are preserved. |
| `/sso-callback` | Clerk `HandleSSOCallback` | Public continuation route for Google SSO when Clerk needs another sign-in or sign-up step. |
| `/agent-consent` | `AgentConsentPage` | Protected consent review screen for external MCP clients. |
| `/workout` | `WorkoutLogger` | Date picker + exercise picker + pending sets; accepts `?date=YYYY-MM-DD`. |
| `/history` | `HistoryList` | Last-30-days grouped history. |
| `/workouts` | `WorkoutsTab` | Pending planned workouts, soonest-first, with Today/Overdue badges; users with no active consent also see the Claude and ChatGPT connector deep links (task `696f2487-4817-4ecb-83fb-480b6ce654cc` re-added ChatGPT after the prior task `91994011` removal). |
| `/oauth/callback` | `AgentOAuthCallbackPage` | Hosted OAuth callback page; renders the one-time authorization code on success (with copy-to-clipboard) and the OAuth error / `error_description` on denial. NOT wrapped in `<AuthGate>` — see "Hosted OAuth callback page". |
| `/settings/agents` | `ConnectedAgentsPage` | Lists and revokes active MCP consents. |
| `*` | redirect | → `/`. |

All protected routes (`/workout`, `/history`, `/workouts`, `/agent-consent`, `/settings/agents`) are wrapped in `<AuthGate>` which renders a loading placeholder while the session resolves and redirects to `/login` when no session exists.

## Persistence

- `public.workouts` — one row per workout session. RLS compares `auth.jwt()->>'sub'` with the owning `profiles.clerk_user_id`.
- `public.workout_sets` — one row per set. RLS resolves the parent workout's profile and compares its Clerk subject with `auth.jwt()->>'sub'`.
- `public.planned_workouts` / `public.planned_workout_sets` — planned workout state created by MCP clients via OAuth. `planned_workouts.consent_id` (FK → `gymtrack_oauth_consents.id`) records which connected agent authored the plan.
- `public.gymtrack_oauth_clients` — static allowlist of supported MCP clients and their registered redirect URIs.
- `public.gymtrack_oauth_consents` — one active consent per `user_id + client_id`; drives the Agents settings page and is the only credential path for agent access to workout data.
- `public.gymtrack_oauth_authorization_codes` — hashed authorization codes with PKCE challenge metadata.
- `public.gymtrack_oauth_tokens` — hashed access/refresh tokens, refresh-token family ids, rotation metadata, and revocation timestamps.

## Auth

- Browser identity is issued by Clerk (gated on `VITE_AUTH_PROVIDER=clerk`); the `supabase` value is a one-env-var rollback path that the dispatcher in `apps/gymtrack/src/lib/authDispatch.jsx` still supports. See the "Identity provider switch" section above for the cutover shape and the `public.profiles` linking contract.
- supabase-js attaches the Clerk session JWT to every PostgREST request; Supabase Third-Party Auth verifies the JWT against Clerk's JWKS, and RLS compares the verified text `auth.jwt()->>'sub'` claim against `public.profiles.clerk_user_id` for every user-owned row. `auth.uid()` remains UUID-typed and must not be used for Clerk `user_...` subjects.
- Email/password and Google OAuth sign-in/sign-up go through Clerk. The browser wiring lives in `apps/gymtrack/src/lib/clerkAuth.jsx` (Clerk SDK + supabase-js accessToken bridge) and the dispatcher above; the first post-migration Google sign-in links the Clerk subject to the user's existing `public.profiles` row by verified email — see "Identity verification — Slice C" above.
- Clerk custom flows identify the account before choosing a factor, use the v6 `password`, first-factor email-code, `sso`, MFA email-code, and `finalize` methods, and consume returned `{ error }` values. Both password forms own the required `#clerk-captcha` mount point. A 15-second sign-up timeout prevents a stalled Turnstile request from leaving the UI disabled indefinitely.
- Clerk handles its own redirect and callback parsing through `<ClerkProvider>` in `apps/gymtrack/src/main.jsx`; the pre-migration `detectSessionInUrl: true` setting on the Supabase client is no longer the source of truth for the Clerk path.
- The shared supabase-js client is built from the active provider: `apps/gymtrack/src/lib/supabase.js` resolves `getActiveProvider()` once and supplies the `accessToken` option only on the Clerk path. On the Supabase path the client keeps `persistSession` / `autoRefreshToken` / `detectSessionInUrl` enabled, mounts without throwing, and resolves the session from `supabase.auth.getSession()`.
- Apple is out of scope for the Clerk migration per the Phase 0 decision in `docs/specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md` (item 4); re-enabling Apple becomes a Phase 5+ question once Clerk is the canonical issuer, not a Phase 3 cutover concern.

## Error handling

- Browser helpers return `{ data, error }` for Supabase queries and render inline banners on failure.
- The app fails fast at startup if `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are missing.
- MCP OAuth endpoints return standard OAuth JSON errors (`invalid_request`, `invalid_grant`, etc.).
- MCP JSON-RPC errors use standard JSON-RPC envelopes with GymTrack-specific messages.
- Production browser errors (uncaught exceptions, unhandled promise rejections, and explicitly handled Clerk/Supabase auth failures) are reported to the hosted Grafana observability stack via the Fly-hosted GymTrack MCP service relay (`services/gymtrack-mcp/src/telemetryApi.js`). The Vercel serverless adapter (`apps/gymtrack/api/telemetry.js`) still serves the same contract until the cutover is evidenced, and both adapters share one relay implementation (`apps/gymtrack/server/telemetryRelay.js`), so the browser contract cannot drift between the two hosts. The browser targets the relay through the build-time `VITE_TELEMETRY_RELAY_URL` and falls back to the same-origin `/api/telemetry` while that variable is unset. The telemetry surface is opt-in (`VITE_TELEMETRY_ENABLED=1`) and never bundles the Grafana Cloud credentials — only a per-deploy shared token. No user-visible UI change; failures still render inline as before. The redaction allow-list, dedupe, and volume cap are part of the public spec contract (see `docs/systems/observability.md` § "Browser-side error telemetry" and `docs/specs/gymtrack-browser-error-telemetry-tech-design.md`). Authentication events are context-only: the provider, operation, safe error code, and status are reported, while the raw Clerk/Supabase envelope cannot reach the serializer and the event's `message` and `stack` fields are always null. The operator contract for the hosted tenant is the Loki query `{service_name="gymtrack"}` — the relay emits the service identity as a resource attribute so the tenant indexes it — with the per-event fields (`source`, `errorCode`, `operation`, `route`) read from the sanitized JSON body via a selective `| json <field>="<field>"` extraction; `source` is the event source (`auth`, `window.error`, `unhandledrejection`), never the literal string `browser`.

### Browser telemetry — release identifier and coverage mapping

Every exported event carries a `release` that identifies the build that produced it. Resolution order: `VITE_RELEASE_TAG` (explicit per-deploy tag) → `VERCEL_GIT_COMMIT_SHA` → `VERCEL_DEPLOYMENT_ID` → `unknown` for a production build / `dev` for a development build. A production build is **never** labelled `dev`: a build with no release metadata reports `unknown`, so a production event can never be mistaken for a local one. `vite.config.js` allow-lists exactly `VERCEL_GIT_COMMIT_SHA` and `VERCEL_DEPLOYMENT_ID` in `envPrefix` — the bare `VERCEL_` prefix is deliberately not enabled, so no other Vercel-provided variable reaches the browser bundle.

Coverage mapping:

| Contract | Covered by |
| --- | --- |
| Redaction allow-list, dedupe, volume cap, never-throws | `apps/gymtrack/src/lib/browserTelemetry.test.js` (unit) |
| The relay target — same-origin `/api/telemetry` fallback and the absolute Fly relay URL from `VITE_TELEMETRY_RELAY_URL` | `apps/gymtrack/src/lib/browserTelemetry.test.js` § "relay URL selection" (unit) |
| The Fly relay contract — shared token check, raw and structured size caps, required fields, authoritative redaction, Grafana forwarding, upstream failure mapping, per-IP rate limit | `services/gymtrack-mcp/test/telemetryApi.test.js` (unit) |
| Auth envelopes are context-only — no email, token, session, stack, or message sentinel reaches the POST body | `apps/gymtrack/src/lib/browserTelemetry.test.js` § "never lets a Clerk envelope reach the POST body" (unit) |
| `release` resolution — explicit tag, Vercel commit, deployment id, production-never-`dev` | `apps/gymtrack/src/lib/browserTelemetry.test.js` § "release identifier" (unit) |
| Export of an uncaught exception and an auth failure with the retained field set, and the `release` identifier reaching the relay in a real browser | `apps/gymtrack/test/e2e/telemetry-resilience.spec.ts` (Playwright, `GT_TELEMETRY_E2E=1`) |
| A blocked / failing relay is non-blocking — page rendering and navigation are unaffected | `apps/gymtrack/test/e2e/telemetry-resilience.spec.ts` § "AC3: a blocked relay does not break page rendering or navigation" (Playwright) |
| A real sign-in failure still renders inline in the application | `apps/gymtrack/test/e2e/telemetry-resilience.spec.ts` § "live app" (Playwright, gated on `CLERK_TEST_URL` + credentials) |
| A blocked relay is non-blocking in the **real application** — failed sign-in, failed sign-up, and an authenticated routed navigation all render and stay usable, with the relay aborted | `apps/gymtrack/test/e2e/telemetry-real-app.spec.ts` (Playwright, `npm run e2e:telemetry-real-app` — credential-free, local build, identity-provider HTTP stubbed) |
| A sign-in failure at the identifier step (unknown or unregistered address) is exported, not swallowed before the telemetry report | `apps/gymtrack/src/lib/clerkAuth.test.jsx` § "browser telemetry contract" (unit) |
| A blocked relay is non-blocking in the **deployed** application — sign-in failure, sign-up, and routed navigation all keep working with `/api/telemetry` aborted | production verification, 2026-11-12 (Playwright against `https://gymtrack.sindustries.co.nz` with the relay route aborted) |

The Playwright suite intercepts the relay endpoint, so no event leaves the machine during a test run.

## Agent surfaces

### OAuth-protected REST endpoints

Server-side endpoints served by the Fly-hosted GymTrack MCP service (`services/gymtrack-mcp/src/agentApi.js`), using the shared data access in `apps/gymtrack/server/agentData.js`. The Vercel serverless handlers under `apps/gymtrack/api/agent/` were removed once the Fly cutover was evidenced (PR #1181, task `6f49fd94`, WS3), so the Fly service is the only host that answers these routes and no agent request consumes the Vercel team's Edge/CDN allowance. `apps/gymtrack/vercel.json` 308-redirects `/api/agent/*` to `https://gymtrack-mcp.fly.dev/api/agent/*` (`permanent: true`, so the method and body are preserved), which keeps a stale Vercel-hosted integration on a clean API response instead of the SPA shell. A failed bearer token answers `401 { error: 'invalid_token' }` (the RFC 6750 bearer code; it was `invalid_api_key` while the static-key path still existed) and a token without the route's scope answers the same `401 { error: 'invalid_token' }`.

- `POST /api/agent/planned-workouts` (scope: `workouts:write`)
- `GET /api/agent/history?limit=1..50` (scope: `history:read`)
- `GET /api/agent/exercises/:exerciseName/progression?limit=1..200` (scope: `progression:read`)

Every route authenticates with `Authorization: Bearer <oauth access token>` and resolves the caller through `gymtrack_oauth_tokens` + `gymtrack_oauth_consents` (both checked for `revoked_at` and active expiry on every request). The resolved identity is `{ user_id, clerk_user_id, consent_id, client_id, scope }`. Scope enforcement is per-route and per-method — `plan_workout` requires `workouts:write`, `read_history` requires `history:read`, `read_exercise_progression` requires `progression:read`. The legacy static-key credential system was decommissioned in task `1eb6e48c`; OAuth is the only credential path for agent access to workout data.

`POST /api/agent/planned-workouts` writes a `planned_workouts` row whose `clerk_user_id` is **NOT NULL** (migration `20260922000200_repoint_agent_keys_fk.sql`), so the write path carries the owning profile's Clerk subject — taken from the OAuth identity (`token.clerk_user_id`, falling back to `consent.clerk_user_id`), which is the same value the consent was written with. The Clerk subject comes from `gymtrack_oauth_tokens.clerk_user_id`, which is `NOT NULL` and was backfilled from `public.profiles.clerk_user_id`, so the write path cannot be missing one; the `409 { error: 'identity_not_linked' }` is a guard on that invariant rather than a failure mode the system can currently reach, and the `plan_workout` MCP tool publishes the same machine-readable code (HTTP 409, JSON-RPC `error.data.code`) so the two transports agree. The row's RLS policy resolves the owner through `profiles.clerk_user_id` via `planned_workouts.user_id`; the inserted `planned_workouts.clerk_user_id` is a copy of the profile's Clerk subject that the policy does not constrain and that no FK constrains. The shared validator also accepts canonical numeric strings for `reps` and `weight` (`"5"` → `5`): agent lanes are LLM-driven clients that routinely serialise numeric tool arguments as strings, and the `plan_workout` schema advertises `type: 'integer'`, so a canonical numeric string carries an unambiguous intent. Anything that is not a canonical numeric literal is still rejected with the original error.

Agent-data routes are rate limited on the Fly host: a fixed-window per-IP limit runs before authentication, and a second fixed-window limit keyed on the authenticated OAuth token bounds a single noisy agent. Exceeding either limit answers `429` with `{ "error": "rate_limited" }`; the limits are configurable through `GYMTRACK_MCP_AGENT_RATE_LIMIT`, `GYMTRACK_MCP_AGENT_RATE_WINDOW_MS`, and `GYMTRACK_MCP_AGENT_IDENTITY_RATE_LIMIT`. The status codes and JSON bodies of the successful and error paths are unchanged from the Vercel handlers, so existing agent clients keep working against the Fly host.

### Browser telemetry relay

`POST /api/telemetry` is served by the Fly-hosted GymTrack MCP service (`services/gymtrack-mcp/src/telemetryApi.js`). The relay semantics — shared token validation, redaction, size caps, the per-token rate limit and the Grafana Cloud forwarding contract — live in the shared module `apps/gymtrack/server/telemetryRelay.js`, which the Vercel serverless adapter (`apps/gymtrack/api/telemetry.js`) also calls; there is one implementation and two hosts.

The browser posts to the relay named by the build-time `VITE_TELEMETRY_RELAY_URL` (for example `https://gymtrack-mcp.fly.dev/api/telemetry`). While the variable is unset the client posts to the same-origin `/api/telemetry`, which keeps local development, preview builds and the pre-cutover production bundle working unchanged.

The caller is authenticated with the per-deploy shared relay token (`VITE_TELEMETRY_TOKEN` in the browser bundle, `TELEMETRY_RELAY_TOKEN` server-side), and the payload is re-redacted before it is forwarded to the hosted Grafana tenant with the server-held credential. The status codes are unchanged from the Vercel relay: `204` (forwarded, or the relay is not configured in that environment), `400 { error: 'invalid_request', message }`, `401 { error: 'invalid_token' }`, `405 { error: 'method_not_allowed' }`, `413 { error: 'payload_too_large' }`, `429 { error: 'rate_limited' }`, `502 { error: 'upstream_failure', message }`, `502 { error: 'misconfigured_endpoint', message }`. Rate limiting: a fixed-window per-IP limit runs before the request body is read (`GYMTRACK_MCP_TELEMETRY_RATE_LIMIT`, default `120`, over `GYMTRACK_MCP_TELEMETRY_RATE_WINDOW_MS`, default `60000`), and the relay's shared per-token limit (60 events per minute) applies as it did on Vercel. Both window counters are per-process, the same accepted posture as the OAuth limiter in this service.

### MCP server

`services/gymtrack-mcp` exposes:

- `POST /mcp` — JSON-RPC endpoint supporting `initialize`, `notifications/initialized`, `tools/list`, and `tools/call`. A `notifications/initialized` JSON-RPC notification (no `id`, no response expected by the spec) is acknowledged with `HTTP 202 Accepted` and an empty body so standards-conformant MCP clients can move on to `tools/list` on the same bearer token. The dispatcher explicitly guards on `!Object.hasOwn(rpc, 'id')` so an `initialize`-shaped body cannot accidentally match this branch.
- `POST /oauth/register` — RFC 7591 Dynamic Client Registration. The response always includes the registered `redirect_uris` so a client can confirm what was stored server-side. The response never includes a `client_secret` — GymTrack only supports `token_endpoint_auth_method: 'none'` (public clients using PKCE).
- `GET /.well-known/oauth-authorization-server`
- `GET /.well-known/oauth-protected-resource`
- `GET /oauth/authorize`
- `POST /oauth/token`
- `POST /oauth/revoke`

Available tools:

- `plan_workout`
- `read_history`
- `read_exercise_progression`

The MCP server always derives the acting `user_id` from the validated OAuth access token. Tool arguments never supply or override the owner id, so an MCP client authorized for one user cannot read or write another user's data. The MCP server and the REST endpoints share the same `gymtrack_oauth_*` tables; a token issued by the MCP OAuth flow can be presented to either surface, with the same revocation semantics.

## Coverage and tests

| Behaviour | Coverage |
|---|---|
| Clerk factor-aware login + sign-up, including password accounts, passwordless/imported accounts using a first-factor email code, structured errors, CAPTCHA settlement, client-trust email-code verification, and bounded sign-up settlement | `src/lib/clerkAuth.test.jsx`, `src/components/LoginScreen.test.jsx`, `src/components/SignUpPage.test.jsx`, and live-browser `test/e2e/signin-clerk.spec.ts` with `CLERK_TEST_URL`; the passwordless production path additionally gates on `CLERK_PASSWORDLESS_TEST_EMAIL` |
| Sign-up email-verification step — the page renders a code-entry field when the provider reports `needsVerification`, verifies the emailed code, completes the sign-up, and preserves the entered address and password when the code is wrong | `src/components/SignUpPage.test.jsx` (Vitest component: AC1–AC4 — the field renders, a correct code routes to `/workout`, a wrong code shows an inline alert without losing the credentials, and the whole flow runs in one test); `src/lib/clerkAuth.test.jsx` and `src/lib/supabaseAuth.test.jsx` (Vitest provider contract: the `needsVerification` / `verificationMode` envelope, `verifySignUpCode`, and the no-finalize-on-failure rule). There is no live-e2e layer yet: the Clerk path needs a fresh, never-used address plus inbox access per run, and the Supabase path needs a project with email confirmation enabled — the opposite of the auto-confirm setup `test/e2e/signup.spec.ts` requires today |
| Supabase provider path mounts — the shared supabase-js client is built without the `accessToken` option on the Supabase path, so `supabase.auth.getSession()` resolves and `SupabaseAuthProvider` reaches `loading === false` | `src/lib/supabaseClientOptions.test.js` (provider → client-options contract for both branches) and `src/lib/supabaseAuthMount.test.jsx` (real supabase-js 2.118.0 client, no SDK mock: `getSession()` resolves, `onAuthStateChange` is callable, and the provider mounts) |
| Production hostname canonicalization keeps Clerk on its direct first-party Frontend API instead of an unavailable `/__clerk` proxy | `src/lib/vercelRouting.test.js` for the Vercel host-scoped redirect contract and live-browser `test/e2e/signin-clerk.spec.ts` against `gymtrack.sindustries.co.nz` |
| Google social login wiring | `src/lib/clerkAuth.test.jsx` asserts the Clerk v6 SSO contract; live-browser `test/e2e/signin-clerk.spec.ts` proves the production redirect starts without a client-side method error |
| Planned workouts browse + connect-agent CTA visibility/provider links | `test/e2e/workouts-tab.spec.ts` + `src/components/WorkoutsTab.test.jsx` |
| Connected agents list + revoke UI | `src/components/ConnectedAgentsPage.test.jsx` |
| OAuth-protected REST handlers | `src/lib/oauthAuth.test.js`, `src/lib/plannedWorkoutsHandler.test.js`, `src/lib/historyHandler.test.js`, `src/lib/progressionHandler.test.js` |
| MCP OAuth flow, PKCE exchange, refresh rotation, tool discovery | `services/gymtrack-mcp/test/app.test.js` |
| DCR response shape (RFC 7591 §3.2.1 — `redirect_uris` echoed, no `client_secret`) and `notifications/initialized` 202 acknowledgement | `services/gymtrack-mcp/test/app.test.js` |
| Hosted OAuth callback page — success with copy, denial with `error_description`, empty-state fallback | `apps/gymtrack/src/components/AgentOAuthCallbackPage.test.jsx` |
| Clerk first-sign-in verified-email linking (Slice C) — the browser calls `public.link_clerk_user_to_profile` with the Clerk subject + verified email + inferred `signup_source`; errors are logged but do not block sign-in | `test/e2e/signin-clerk.spec.ts` Slice C e2e (gated on `CLERK_TEST_URL` + dedicated credentials + `CLERK_SECRET_KEY`; a short-lived backend sign-in ticket avoids consuming the production client-trust email code) for the browser→RPC wiring + idempotent landing on `/workout`; `src/lib/clerkPhase4Linking.test.js` (Vitest unit) for the RPC contract (signature, JWT guard ordering, three idempotent cases, `unverified_email_cannot_link` rejection, EXECUTE grant to `authenticated`, case-insensitive email) and the `clerkAuth.jsx` wiring (RPC invocation, verified-email read, error logging, signup-source mapping) |

Playwright runs against the Vite dev server on port 5179 by default and against the exact URL in `CLERK_TEST_URL` for live Clerk/production auth verification, always with `iPhone 13` device emulation. There is still no end-to-end Playwright spec that drives a real external MCP client through OAuth against a live Supabase project; the current branch covers that surface with service integration tests instead.

## Out of scope (v1)

- HealthKit / Apple Health sync.
- Offline queue / sync.
- Magic-link auth.
- Push notifications.
- Rest timer.
- Exercise categories / favourites.
- Volume / PR analytics.
- Automatic dynamic client registration for arbitrary MCP clients.

## Non-goals

- Building GymTrack-owned planning intelligence.
- Shipping every OAuth provider on day one; Google is the minimum supported social-login path.
- Replacing or breaking the existing `/api/agent/*` integrations (already OAuth-only; see Agent surfaces → OAuth-protected REST endpoints).
