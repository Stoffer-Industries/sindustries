---
status: approved
task_id: ad77df27-d1d9-463c-a3df-ed5bdc8fa95e
product_spec: n/a (reliability fix — restores a broken protocol endpoint)
shipped_pr: null
shipped_date: null
---

# GymTrack MCP OAuth dynamic client registration 500 — tech design

## Links

- Task: `ad77df27-d1d9-463c-a3df-ed5bdc8fa95e` — *gymtrack-mcp /oauth/register throws 500 `TypeError: fetch failed`, blocking all agent OAuth logins*
- Task API: `…/api/v1/tasks/ad77df27-d1d9-463c-a3df-ed5bdc8fa95e`
- Incident: Task Lobsters cron 2026-12-07 07:52 NZDT — every `openclaw mcp login gymtrack` fails immediately with `MCP sign-in could not be started.` (`mcp.authLogin` → `errorCode=INVALID_REQUEST`, ~4.2 s round trip).
- Live reproduction 2026-12-07 (run twice, identical both times):

  ```
  POST https://gymtrack-mcp.fly.dev/oauth/register
  → HTTP/1.1 500 Internal Server Error
  {"error":"server_error","error_description":"TypeError: fetch failed"}
  ```

- Upstream of the failure, healthy at the time: `GET /mcp` → 401 with a well-formed `WWW-Authenticate`; `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource` → valid metadata (issuer, authorization/token/registration endpoints all resolve).

## Scope

- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-ad77df27-gymtrack-mcp-oauth-register` (from `origin/main`)
- Worktree: `<WD1 worktree root>/rowan/gymtrack-mcp-oauth-register`
- Primary code surfaces:
  - `services/gymtrack-mcp/src/app.js` (the `/oauth/register` route, the error mapping, the `/health` route)
  - `services/gymtrack-mcp/src/supabase.js` (the Supabase admin client and its env contract)
  - `services/gymtrack-mcp/src/repo.js` (the `gymtrack_oauth_clients` write)
  - `services/gymtrack-mcp/test/app.test.js` (the existing `/oauth/register` tests — validation/error paths only today)
  - `infra/cloud/scripts/**` (a deploy-time self-check for the production project URL — see M3)
- Out of scope: the `apps/gymtrack` web app's own Supabase client (same cloud project, same `VITE_SUPABASE_URL` name — see *Open questions*), and any change to the OAuth wire protocol.

## The call chain, and where the failure actually comes from

Read from the code, not assumed:

1. `services/gymtrack-mcp/src/app.js:368` — `POST /oauth/register` → body-shape check → `validateRegistrationRequest` (400 on a bad body) → `randomUUID()` for the `client_id`.
2. `services/gymtrack-mcp/src/app.js:381` — `repo.createDynamicOAuthClient({...})`.
3. `services/gymtrack-mcp/src/repo.js:21` — supabase-js `.from('gymtrack_oauth_clients').insert({...}).select().single()`.
4. supabase-js issues that insert as an HTTPS request to the project REST endpoint through undici's `fetch`.
5. `services/gymtrack-mcp/src/app.js:403` — the `catch` turns the throw into `oauthJsonError(res, 500, 'server_error', redactErrorForResponse(error.message))`.

Two facts follow from that read, and they narrow AC2 sharply:

- **There is no other network call in the DCR path.** `git grep 'fetch(' services/gymtrack-mcp/src/app.js` returns nothing; the only outbound request in this handler is the Supabase insert in step 3/4. "The internal `fetch()` that throws `TypeError: fetch failed`" is therefore *the Supabase client's HTTP request*, not a hidden call to another internal service.
- **This is a transport failure, not an HTTP error.** PostgREST answers a bad service key with 401/403 and a missing table with 404/ PGRST205 — supabase-js turns those into an `error` object, and the body would say something like `JWT expired` or `permission denied`. `TypeError: fetch failed` is undici's transport-level wrapper; the real cause (ENOTFOUND / EAI_AGAIN / ECONNREFUSED / connect timeout / TLS) is on `error.cause` and never reached the client.
- **The env vars are present.** `services/gymtrack-mcp/src/supabase.js:8-10` throws `GymTrack MCP: VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.` when either is missing, and supabase-js rejects a malformed URL with `Invalid supabaseUrl`. Neither message is what production returned, so both variables are set and the configured URL parsed as an absolute URL. **The request left the process and never completed.**

The ~4.2 s round trip in the Gateway log is consistent with a connect timeout rather than an immediate refusal.

### Candidate causes, to be discriminated — not guessed

| # | Cause | Signature | Layer that owns the fix |
|---|-------|-----------|---------------------------|
| a | The deployed project URL points at a host that does not resolve or refuses the connection (e.g. a copied local dev value like `http://localhost:54322`, a wrong project ref, a typo'd region host) | `ECONNREFUSED` / `ENOTFOUND` | host-side Fly secret + repo-side guard |
| b | DNS/egress failure from the `syd` Fly machine to the project host | `EAI_AGAIN` / timeout | host-side network policy/region |
| c | IPv6 / interface routing to the project host | `EAFNOSUPPORT` etc. | host-side |
| d | Transient upstream fault (DNS blip, provider incident) | intermittent across attempts | no code fix; add monitoring |
| e | Wrong service role key | **excluded** — would be an HTTP 401/403, not a transport error | — |

M1 exists to produce the actual cause code from the running service. This design deliberately does **not** pick one of (a)–(d) in advance.

## Root cause

**Status: the failure class is confirmed; the specific cause code is NOT recoverable and the condition no longer reproduces — M3 was therefore promoted ahead of the fix (M1's fallback clause).**

What the code and the production response together establish:

- The `/oauth/register` handler makes exactly one outbound call — the Supabase insert in `services/gymtrack-mcp/src/repo.js:21` — and that call fails at the **transport layer** (`TypeError: fetch failed`), not with an HTTP status from PostgREST. The request never completed.
- The project URL and service key are present and the URL is a syntactically valid absolute URL (the "must be set" and `Invalid supabaseUrl` paths are both excluded by the response body).
- Therefore the cause is one of (a)–(d) above — a bad host value, a network/DNS failure, or a transient fault — and **the discriminating evidence is the `error.cause` code, which the current `catch` discards**.

### What M1 actually produced (2026-12-09)

M1 could not produce a cause code, and that is itself the finding:

- **The cause code is unrecoverable.** The 2026-12-07 deployment caught the failure at `services/gymtrack-mcp/src/app.js:403` and returned `redactErrorForResponse(error.message)`, which **discarded `error.cause`** — the only place undici keeps the transport code (`ENOTFOUND` / `ECONNREFUSED` / `ETIMEDOUT` / `EAI_AGAIN` / `UND_ERR_*`). The service was never re-instrumented to log the cause, so the one-off host-side cause code cannot be recovered after the fact.
- **The condition no longer reproduces.** Fly release `v25` was created 2026-12-09T06:28:53Z (image `gymtrack-mcp:deployment-01M9CQQFCDV221D93M7A4WEB2E`); from this host at 2026-12-09 ~21:12 NZDT the exact repro body returned **HTTP 201** with a `client_id` (the same body returned `500 {"error":"server_error","error_description":"TypeError: fetch failed"}` on 2026-12-07). `GET /health` → 200.
- **The unblocking change was not a repo commit.** `services/gymtrack-mcp/**` on `main` is unchanged since 2026-11-07 (`5e769cc8`), so the recovery was host-side (Fly secret / release state) or a deploy from outside `main` — M2a/M2b territory, outside this repository and outside Rowan's write boundary.
- **Consequence.** M1's fallback clause applies verbatim: *"If M1 cannot produce a cause code, that itself is the finding: the error surface is inadequate and M3 is promoted ahead of the fix."* M3 (canonical `SUPABASE_URL`, validated project URL, stable RFC-shaped error contract, server-side cause logging, `/health` degradation reporting) and M4 (the tests) are therefore the fix that ships, ahead of M2.

**Residual risk, stated plainly:** the specific host-side cause of the 2026-12-07 failure remains unproven, so a recurrence is possible. M3 shrinks the blast radius — the next occurrence is diagnosable from the server side instead of a bare `TypeError: fetch failed` — but it does not remove the unknown host-side cause. AC2 is therefore **partially closed**: the failure class and the fix are evidenced; the one-off cause code is not recoverable.

## Ownership boundary

- **Natural source of truth:** this is deploy-time configuration plus a service-boundary defect, and the durable fix lives in the service, not in a shim.
- The client-id registry (`gymtrack_oauth_clients`) is **database-backed domain data** owned by the GymTrack cloud project (`apps/gymtrack/supabase/migrations/20260822120000_oauth_dcr.sql` already defines the dynamic-registration columns). `services/gymtrack-mcp` is a legitimate direct consumer of that project — it already reads clients, consents and approvals from it for `/oauth/authorize` and `/oauth/token`. **No new table, no new service, no shared package, no cross-app contract change is required.**
- **Two contracts are wrong today, and both are cheap to fix durably, so this design fixes them durably rather than shipping a shim:**
  1. **The server-side project URL is named `VITE_SUPABASE_URL`** — a browser-prefixed name — in `services/gymtrack-mcp/src/supabase.js:6` (and identically in `apps/gymtrack/server/oauthAuth.js:43`). A server reading a `VITE_`-prefixed variable is a standing invitation to point the server at a browser value. Durable fix: `SUPABASE_URL` becomes the canonical server-side name, `VITE_SUPABASE_URL` is accepted as a documented fallback with a deprecation log, and the value is **validated** (absolute `https:`, host present, no loopback/`localhost`) before it is used.
  2. **The failure surface leaks a raw `TypeError` string and hides the cause** (`app.js:404` passes `error.message` through `redactErrorForResponse`). Durable fix: infrastructure failures map to the OAuth error codes the RFCs already allow (`server_error`, `temporarily_unavailable`) with a stable, non-leaking message, while the cause chain (`error.cause.code`, target host) is logged server-side.
- **Interim-shim check:** no interim shim is proposed. Both fixes are about as easy as any workaround, and a shim here (e.g. "retry the insert twice") would hide the misconfiguration instead of surfacing it.

## Implementation plan

Each milestone is independently mergeable and reversible.

**M0 — this document.** Quinn approves the structured `tech_design` approval; the Lobster promotes the task to `ready`/`doing`. No implementation starts before that.

**M1 — Diagnose (bounded, read-only, no code change).**
- Read the deployed `gymtrack-mcp` app's effective environment and record the **project URL host only** (never a key value).
- Capture the underlying cause code from the running service: the current `catch` discards `error.cause`, so M1 needs one instrumented request (or one `flyctl` console/log inspection) to surface `error.cause.code`.
- Deliverable: the root cause recorded as a task comment and added to this document's *Root cause* section, in the form "cause (d) — `<cause code>` against host `<host>`".
- If M1 cannot produce a cause code, that itself is the finding: the error surface is inadequate and M3 is promoted ahead of the fix.
- **Outcome (2026-12-09):** the fallback clause fired — no cause code was recoverable (the deployed `catch` discarded `error.cause`), and the condition stopped reproducing after Fly release `v25`. Recorded under *Root cause*; M3 + M4 shipped ahead of M2.

**M2 — Fix at the identified layer.**
- **2a (cause a — wrong host value):** correct the deployed value. This is host-side Fly secret state, outside this repo and outside Rowan's write boundary → route to Quinn at `attentionOwners[0]` with the exact value to set and the rollback. Repo-side companion: the M3 validation, so the same mistake cannot recur silently.
- **2b (causes b/c — network):** host-side egress/DNS/region change → same routing to Quinn. Repo-side: error mapping so the failure is diagnosable from the outside (M3), plus a deploy-time probe that fails before the deploy rather than after.
- **2d (cause d — transient):** no code fix; re-verify with repeated attempts, and add the observability from M3 so the next occurrence is diagnosable without a code change.

**M3 — Hardening (repo; same branch).**
- `services/gymtrack-mcp/src/supabase.js`: prefer `SUPABASE_URL`, fall back to `VITE_SUPABASE_URL` with a deprecation warning; validate the URL shape (absolute `https:`, host present, no loopback host); expose the validation result so the route can distinguish "misconfigured" from "upstream down".
- `services/gymtrack-mcp/src/app.js`: map a misconfigured project URL to `503 temporarily_unavailable` and a transport failure to `500 server_error`, both with stable, non-leaking `error_description` strings; log the cause chain (`error.cause.code`, target host, request id) server-side; never echo the URL or any key to the client.
- `/health` (`app.js:348`) reports the degraded state so the failure is visible to the platform and to operators without a client request.
- `infra/cloud/scripts/`: a deploy-time self-check that asserts the deployed app's project URL host is the expected production host, run in the `gymtrack-mcp` deploy job so a wrong value fails the deploy instead of production. **The expected host comes from the one existing deploy manifest (`infra/cloud/cutover/manifest.mjs`) — not from a second literal in the new script.**

**M4 — Tests (AC4).**
- `services/gymtrack-mcp/test/app.test.js`: add a **success-path** test for `POST /oauth/register` (201; `client_id` present; `redirect_uris` echoed per RFC 7591 §3.2.1; **no** `client_secret` for `token_endpoint_auth_method: none`) against the existing stubbed repo, plus tests for the misconfigured-URL case (503 + stable message, no URL/key leak) and the transport-failure case (stable message, cause logged).
- These run in the existing `gymtrack-mcp tests` CI job.

**M5 — Deploy and verify.**
- Merge → the normal CI deploy path for `gymtrack-mcp` (Fly) → re-run the DCR `curl` → then `openclaw mcp login gymtrack` for at least one agent (AC3) → `openclaw mcp doctor`.

## Amendment 2026-12-10 — M6: the Clerk identity defect found while closing AC3

**Status: APPROVED (Quinn, 2026-12-09) and implemented on this branch.** M0–M5 are approved (2026-12-08) and M3/M4 are shipped on this branch. M6 is
*new scope*, discovered after that approval while running the interactive authorize leg for AC3 (see the task's
`[rowan-progress]` comment of 2026-12-09T11:52Z). Quinn approved open question 7 on 2026-12-09: the **user-scoped
PostgREST read** (the proposal below) was approved and the service-role alternative was rejected, and
`SUPABASE_ANON_KEY` was provisioned on the deployed `gymtrack-mcp` app.

### What was found

The dynamic-registration path (M3/M4) is fixed and green, but the **authorize** leg cannot complete, for a reason
that has nothing to do with the register path:

- `services/gymtrack-mcp/src/app.js` passes the verified user id straight into `repo.upsertConsent()` and
  `repo.createAuthorizationCode()`, and `src/repo.js` writes that value only into `user_id`.
- `apps/gymtrack/supabase/migrations/20260922000300_repoint_mcp_oauth_fk.sql` repointed `user_id` at
  `public.profiles(id)` and promoted `clerk_user_id text` to **NOT NULL** on `gymtrack_oauth_consents`,
  `gymtrack_oauth_authorization_codes` and `gymtrack_oauth_tokens`.
- So every consent / code / token write from the service fails the NOT NULL check (and the FK), because the service
  still writes the pre-Clerk identity shape.
- The identity the service holds is a Supabase auth uid (`client.auth.getUser()` -> `user.id`), which is *not* the
  Clerk subject. `auth.uid()` is UUID-typed and must not be used for Clerk `user_...` subjects
  (`apps/gymtrack/SPEC.md`).

### The source of truth

`public.profiles` is the mapping table: `id` (uuid — the FK target for `user_id`) and `clerk_user_id` (text — the
Clerk subject). The durable repair resolves the caller to a profiles row and persists **both** columns on all three
OAuth row types.

### How the caller is resolved (the decision)

The browser already sends the Clerk session JWT as the bearer to `/oauth/authorize/decision`. The service resolves
the caller through a **user-scoped PostgREST read** — a request-scoped Supabase client carrying the caller's own
`Authorization` header, never the service-role key:

- Supabase validates the JWT against Clerk's JWKS (third-party auth), and `profiles_self_select` is
  `using ((select auth.jwt() ->> 'sub') = clerk_user_id)`, so the read returns **exactly the caller's own profile
  row** — `id` and `clerk_user_id` — and nothing else.
- This is the boundary `apps/gymtrack` already uses for every user-owned read (`src/lib/supabase.js`: `createClient(
  url, anonKey, { accessToken: async () => <Clerk session token> })`). The MCP service joins that boundary instead of
  inventing a second identity path.
- The service-role client must **not** be used for this read: it bypasses RLS and `auth.jwt()` is null for it, so it
  resolves no row at all.
- No JWT payload is decoded in this service and no `sub` claim is trusted here: the mapping is enforced by Postgres,
  not by the service.

**Env-contract consequence:** the read needs the project's *anon* key (`SUPABASE_ANON_KEY`) in the MCP service. The
anon key is public by design and safe to ship in a server process precisely because RLS is in force; the service-role
key remains the only key that may write.

### M6 — Clerk identity repair (repo; same branch)

1. `services/gymtrack-mcp/src/supabase.js`: a request-scoped **user** client factory (anon key + the caller's
   `accessToken`). The service-role client stays the only writer.
2. `services/gymtrack-mcp/src/repo.js`:
   - new `resolveCallerProfile(accessToken)` -> `{ userId: profiles.id, clerkUserId: profiles.clerk_user_id }`.
     No profile row -> a stable `invalid_request` on the route; the error body carries no subject, no row and no key.
   - `upsertConsent`, `createAuthorizationCode` and `createToken` take `clerkUserId` and write it next to `user_id`.
     The consent upsert also backfills `clerk_user_id` on an existing row, so a consent written before the repair is
     repaired on the next consent.
   - the code -> token exchange copies `clerk_user_id` from the consumed authorization-code row.
3. `apps/gymtrack/supabase/migrations/<timestamp>_mcp_oauth_clerk_identity.sql`:
   - `gymtrack_consume_oauth_authorization_code` must return `clerk_user_id` next to `user_id` (a return-type change
     -> drop + recreate, keeping today's `security definer` + `service_role` grants), and
   - `gymtrack_rotate_oauth_refresh_token` must copy `clerk_user_id` onto the rotated token row (today it inserts the
     old column set).
   - No new column, no new table, no new index: the columns and the NOT NULL constraints already exist.
4. `services/gymtrack-mcp/test/clerkIdentity.test.js` (new) plus `test/app.test.js`: the consent -> code -> token flow
   against a repo double that records the written column sets, asserting that every one of the three row types
   carries **both** `user_id` and `clerk_user_id`, that the rotate path carries it too, and that a caller with no
   profiles row gets a stable error and no write at all.

### Acceptance mapping

M6 is what unblocks AC3: without it no consent row can be written, so no agent can complete
`openclaw mcp login gymtrack` (the live symptom on 2026-12-09 was exactly this — dynamic registration succeeded, the
authorize step then failed to persist consent). AC1, AC2 and AC4 are unaffected by M6 and stay as they are.

### Deploy dependency (the env var is host-side; the migration is not)

Two deploy dependencies, and only one of them is outside this repository:

1. **The migration is applied by CI, in this repository.** `apps/gymtrack/supabase/migrations/…` is pushed by
   `gymtrack-deploy.yml` (`supabase db push --linked --yes`), which the `deploy-gymtrack-production` CI job runs on
   merge to `main`. The `deploy-gymtrack-mcp-production` job therefore depends on it: the MCP service must not go live
   before the migration has been applied, or the new service ships against the old database functions and every
   refresh grant fails with 500.
2. **`SUPABASE_ANON_KEY` is host-side state.** The env var must exist on the deployed `gymtrack-mcp` app before M6
   ships. Fly env state is outside this repository and outside Rowan's write boundary -> routed to Quinn with the exact
   variable name and how to verify (`/health` stays `ok`, and the DCR `curl` still returns 201). Quinn provisioned it
   on the deployed app on 2026-12-09.

### Rollback

M6 reverts in one revert: the service writes only `user_id` again, which fails exactly as it does today. There is no
partial state to clean up — each consent / code / token row is written in one statement.

## Data model / API contract changes

- **No schema change.** `gymtrack_oauth_clients` already carries the dynamic-registration columns.
- **No protocol change.** `/oauth/register` keeps RFC 7591 semantics: 201 with `client_id`, `client_id_issued_at` and echoed `redirect_uris`; no `client_secret` for public clients.
- **One narrow error-contract change**, already permitted by the RFCs the endpoint implements: infrastructure failures return a stable `error`/`error_description` pair — `temporarily_unavailable` (503) for a misconfigured project URL, `server_error` (500) for a transport failure — instead of a raw `TypeError` string. RFC 6749 §4.1.2.1 and RFC 7591 §3.2.2 define both codes.
- **One env-contract change** (server-side, MCP service only): `SUPABASE_URL` is canonical; `VITE_SUPABASE_URL` remains accepted as a fallback with a deprecation warning so no deploy breaks on the rename. **M6 adds a second one: `SUPABASE_ANON_KEY` is now REQUIRED** on the deployed `gymtrack-mcp` app — the anon (publishable) key, public by design, needed for the user-scoped caller read. The service-role key stays the only key that may write.

## Test plan — AC-by-AC verification matrix

| AC | Verification | Layer | Why this layer |
|----|--------------|-------|----------------|
| **AC1** — `POST https://gymtrack-mcp.fly.dev/oauth/register` returns 201 with a valid `client_id`, not a 500 | Re-run the exact DCR `curl` against the deployed service after the fix; assert 201 and a `client_id` | Live protocol E2E (manual, post-deploy; evidence recorded in the implementation PR body) | The failure is a deployed-protocol failure; a mocked handler test cannot show it |
| **AC2** — root cause identified and fixed | The M1 cause code is recorded on the branch (this document's *Root cause* section) and in the implementation PR; the same probe after the fix does not reproduce it | Live diagnostic + code review | The cause must be observed in the running service, not inferred from source |
| **AC3** — `openclaw mcp login gymtrack` completes for at least one agent and `openclaw mcp doctor` shows gymtrack authorized | Run the login and the doctor command from an agent session; capture the output | App-flow E2E, **manual** — not automatable in CI: the OAuth loopback callback needs an interactive client session, and no CI runner can complete an agent OAuth grant | Fallback layer is the protocol-level `curl` above (AC1) plus the doctor output; the interactive step is performed by an agent in a real session and recorded as evidence |
| **AC4** — a regression test covers the `/oauth/register` success path | New success-path test in `services/gymtrack-mcp/test/app.test.js`, run by the `gymtrack-mcp tests` CI job; assert the job is green on the PR | Integration (supertest against the app with a stubbed repo) | Today's tests cover only the validation/error paths, which is why the success path could rot unnoticed |

## `.openclaw` boundary

- **The deployed Fly secret/env value for the project URL is host-side state** — not in this repository and not writable by Rowan. Whichever of M2a/2b applies, the change routes to Quinn at `attentionOwners[0]` with: the exact value to set, the command to run, how to verify (`/health`, the DCR `curl`), and the rollback.
- This repository carries only: the service code, the tests, and the deploy-time self-check.

## Open questions and risks

1. **Which host does the deployed `gymtrack-mcp` resolve to today?** Still unanswered — M1 could not recover the cause code (see *Root cause*), so the host at the time of the failure is unknown. M3's deploy-time self-check closes this for the future, and it needs the expected production host in `infra/cloud/cutover/manifest.mjs` first (OQ2).
2. **Is the expected production host already in the deploy manifest?** If not, M3's self-check needs the manifest updated first — a dependency, not an optional extra.
3. **If the deployed URL is wrong, other paths in the same service are wrong too** (`/oauth/authorize` and `/oauth/token` read the same project). The fix then restores more than DCR — worth telling Quinn explicitly, because the "unblock the agents" symptom may not disappear until a real client completes an authorize round trip.
4. **Degraded mode vs hard boot refusal.** A boot-time refusal on a bad URL would take the whole MCP endpoint down for every agent; the design instead starts, reports the misconfiguration on `/health`, and returns `503 temporarily_unavailable` on the affected paths. Deliberate trade-off — flagged for Quinn; if she prefers a hard refusal, that is a one-line change to M3.
5. **Renaming `VITE_SUPABASE_URL` → `SUPABASE_URL` touches `apps/gymtrack/server/oauthAuth.js:43` as well.** This task stays on the MCP service — the consumer that is actually broken. The app-side rename is a follow-up unless the shared value is wrong for both, in which case it is in scope and must be stated in the implementation PR.
6. **Risk that the same class of failure recurs for another service.** The deploy-time self-check (M3) is written for `gymtrack-mcp`; whether it should generalise to every service that talks to Supabase is a separate decision, recorded here rather than silently taken.
7. **M6 — is a request-scoped user-scoped read the right boundary for the MCP service, or should the
   Clerk subject come from the verified token instead?** **RESOLVED 2026-12-09 — APPROVED by Quinn:** the
   user-scoped read (RLS-enforced, no claim trusted in the service). The alternative — decoding the verified token's
   `sub` and resolving it with the service-role client — was rejected: it needs no new env var, but it moves the
   identity mapping into the service and drops RLS from the only layer that can enforce it. The choice fixed the env
   contract: the MCP service now requires `SUPABASE_ANON_KEY`.
