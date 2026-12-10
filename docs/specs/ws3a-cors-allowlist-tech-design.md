# Tech design — WS3a: widen the deployed gymtrack-mcp CORS allow-list

**Status:** proposed — awaiting Quinn's `tech_design` approval on task `4b6d901c` (approval row `b8fc9220`, currently `pending`).
**Slice of:** `docs/specs/gymtrack-agent-telemetry-fly-migration-tech-design.md` (the approved parent design; this is its slice 2).

| | |
|---|---|
| Task | `4b6d901c` — WS3a — widen the deployed gymtrack-mcp CORS allow-list to the production web origin |
| Parent task | `6f49fd94` — Move GymTrack agent/telemetry endpoints off Vercel CDN onto Fly |
| Repo | `Stoffer-Industries/sindustries` |
| Service | `services/gymtrack-mcp` (the deployed Fly app) |
| Product spec | `apps/gymtrack/SPEC.md` — canonical production origin `https://gymtrack.sindustries.co.nz`; the legacy Vercel host redirects there |
| Branch | `task-6f49fd94-cors-allowlist` — the WS3a vehicle (per Quinn's kickoff on `4b6d901c`); PR #1180 |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-6f49fd94-cors-allowlist` |
| `.openclaw` changes | none — no agent, workflow, cron or skill behaviour changes in this slice |

## Problem

The deployed `gymtrack-mcp` answers a CORS preflight for exactly ONE origin — the legacy Vercel hostname
(`config.webOrigin`). The canonical production origin `https://gymtrack.sindustries.co.nz` gets a 204 preflight with
**no** `access-control-allow-origin` header. The browser cutover (SPA `VITE_TELEMETRY_RELAY_URL` → Fly) is one Vercel
env var away, and the browser that follows the legacy hostname's redirect arrives with an origin the service refuses.
Result: every production telemetry beacon would be preflight-blocked and dropped, with no user-visible error.

A widened allow-list is therefore a **precondition** of the cutover, not an optimisation: the list must be in place and
provably effective against the DEPLOYED service before anyone repoints the SPA.

## Design

**Effective allow-list = `GYMTRACK_WEB_ORIGINS` (comma separated) ∪ `{ GYMTRACK_WEB_ORIGIN }`.**

- `GYMTRACK_WEB_ORIGIN` keeps its meaning and stays allowed on its own, so a single-origin deployment (today's shape) is
  byte-for-byte unchanged and the list can only ever **add** origins.
- `GYMTRACK_WEB_ORIGINS` is optional. When unset or empty, the effective list is exactly today's single origin.
- Each entry is normalised to `scheme://host[:port]` and compared exactly against the request `Origin`. There is **no
  origin reflection** (the service echoes only the literal origin that matched a list entry, never the request's value
  re-serialised) and **no wildcard** (`*` is not a valid entry and is rejected).
- An entry that is not an absolute `http(s)` origin **throws at startup**. A silently ignored origin is a silently blocked
  browser request — the failure mode this whole task exists to prevent — so a malformed list must fail the deploy, not
  the browser.
- `GYMTRACK_APP_URL` (the agent-consent URL) is untouched: it is a separate config field and widening the browser
  allow-list must not change where an agent is sent to consent.

**Config surface (`services/gymtrack-mcp/src/config.js`).** `webOrigins` is derived at config load: parse
`GYMTRACK_WEB_ORIGINS` → normalised list; union with the normalised `GYMTRACK_WEB_ORIGIN`; de-duplicate; keep the
primary origin first. `config.webOrigin` stays on the object so nothing else has to change.

**Request path (`services/gymtrack-mcp/src/app.js`).** The origin check becomes a membership test against
`config.webOrigins` instead of `origin === config.webOrigin`. The response keeps `Vary: Origin` and continues to echo
only a matched origin.

## Implementation plan

1. `services/gymtrack-mcp/src/config.js` — parse + validate `GYMTRACK_WEB_ORIGINS`, derive `webOrigins`.
2. `services/gymtrack-mcp/src/app.js` — membership check against `config.webOrigins`.
3. `services/gymtrack-mcp/test/webOrigins.test.js` — unit coverage for the parser, the config derivation and the preflight
   behaviour (including the negative control: an unlisted origin gets no allow-origin header, so the widening cannot
   quietly become "allow everything").
4. `services/gymtrack-mcp/README.md` + `docs/systems/gymtrack.md` — document the new env var and the cutover ordering.

## Test plan

- `services/gymtrack-mcp` vitest suite — new `webOrigins.test.js` (parsing, defaults, invalid-entry rejection, listed
  origin allowed, primary origin allowed, unlisted origin refused) plus the existing suite for regressions.
- **Deployed** verification (not a dev server): after merge and after the Fly secret is set, re-run the live preflight
  against `https://gymtrack-mcp.fly.dev` for BOTH origins and record the raw output on the task.

## Acceptance criteria → verification

| AC | How it is verified | Evidence |
|---|---|---|
| AC1 — The deployed gymtrack-mcp accepts a browser preflight from `https://gymtrack.sindustries.co.nz` on `POST /api/telemetry` and on the `/api/agent/*` routes, returning `access-control-allow-origin: https://gymtrack.sindustries.co.nz`. | Live preflight against the DEPLOYED service, both routes, after merge + secret set. | Raw `OPTIONS` probe output pasted on the task. |
| AC2 — The allow-list is configurable as a comma-separated set of web origins (`GYMTRACK_WEB_ORIGINS`) that defaults to today's single `GYMTRACK_WEB_ORIGIN` value, and the existing `GYMTRACK_APP_URL` semantics for the agent-consent URL are unchanged — widening the list must not change the consent URL. No origin reflection and no wildcard. | Unit tests over the parser + config derivation (default, multi-entry, invalid entry, wildcard rejected) and the preflight tests (listed origin echoed, unlisted origin gets no header, `*` never echoed). | `services/gymtrack-mcp/test/webOrigins.test.js`, vitest run id in the PR body. |
| AC3 — The `GYMTRACK_WEB_ORIGINS` secret is set on the production gymtrack-mcp Fly app and includes `https://gymtrack.sindustries.co.nz`; the legacy Vercel hostname stays allowed for as long as the SPA is still served from it. | Operator step (Quinn) on the Fly app, then confirmed by the deployed preflight for both origins. | Secret-set confirmation + the live probe output on the task. |
| AC4 — The origin check has unit coverage — a listed origin is allowed, an unlisted origin is refused. | Unit tests. | Same test file, CI job id in the PR body. |
| AC5 — After merge, the live preflight is re-run against the DEPLOYED service and the raw probe output for BOTH origins is recorded on this task. A dev-server test does not satisfy this AC. | Post-merge live probe (both origins) recorded on this task as a comment. | Raw probe output on task `4b6d901c`. |

## Out of scope for this slice

- The browser cutover itself (`VITE_TELEMETRY_RELAY_URL` on the Vercel production build + SPA redeploy) — operator step,
  held until AC1–AC5 are met.
- WS3b (removing the Vercel `apps/gymtrack/api/agent/*` handlers and `apps/gymtrack/api/telemetry.js`) — follows the
  cutover, so no request is ever sent to a handler that is already gone.
- Rate limiting on the agent-data routes (parent task AC4) and the OAuth-migration decision (parent task AC3).

## Open questions

1. Who applies the Fly secret step: Quinn (operator) or Rowan with operator credentials? Quinn's kickoff assigns the
   operator gate to Quinn; the secret must be set before the deployed preflight can pass.
2. Should the legacy Vercel hostname stay in the list after the SPA is repointed? Kept for now — the SPA is still served
   from it, and the list only ever adds origins.
3. Does the widening need a second env var at all, or should `GYMTRACK_WEB_ORIGIN` become the list directly? Kept as two
   vars so today's deployments keep working without a config change.
