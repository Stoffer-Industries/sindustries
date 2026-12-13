---
name: schedule-tweets
description: Queue a single tweet into the Content Scheduler with a scheduled post time. Use whenever an agent needs to add one tweet to the scheduler for future publication.
---

# schedule-tweets

A low-level primitive: given a tweet body and a `scheduledFor` datetime, POST it to the Content Scheduler and return the item id.

Any agent can use this. No campaign logic, no theme picking, no arc drafting — that lives in the caller (e.g. Ivy's HEARTBEAT.md for the weekly cadence). This skill just queues one tweet.

## When to use

- Any time an agent has a fully drafted tweet ready to be added to the scheduler for future publication.
- Every tweet queued this way lands with `status=queued`. Tom approves in Mission Control; auto-post fires at `scheduledFor`.

**Do not use** for:
- Publishing immediately (that's `/items/:id/publish`, only after approval).
- Editing an existing item (that's `PATCH /items/:id`).
- Bulk import from CSV or files (build a caller that iterates and calls this skill per row).

## Inputs

- **`body`** (string, max 280 chars) — the tweet text, already voiced and slop-checked by the caller.
- **`scheduledFor`** (ISO 8601 datetime) — when the tweet should publish. Must be a valid ISO string with the correct `Pacific/Auckland` offset (see timezone note below).
- **`source`** (enum, optional, default `manual`) — one of `ops_notes`, `cto_craft`, `manual`, `other`. Use `ops_notes` when the tweet came from a weekly review or an ops signal.
- **`sourceRef`** (string, optional) — a URL or file path pointing back to the source signal (e.g. `brain/content/sindustries-weekly-content/YYYY-MM-DD.md`).
- **`actor`** (string, default = the calling agent's name) — sent as the `x-actor` header for audit attribution. It must match the actor bound to the caller's content-scheduler credential (i.e. the `actor` field of the matching entry in `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS`).

## Base URL

```bash
set -a
[ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"
set +a
: "${CONTENT_SCHEDULER_BASE_URL:?load CONTENT_SCHEDULER_BASE_URL from ~/.openclaw/.env}"
export CONTENT_SCHEDULER_API_BASE_URL="${CONTENT_SCHEDULER_BASE_URL%/}/api/v1"
```

`CONTENT_SCHEDULER_BASE_URL` is the live route owned by `~/.openclaw/.env`; the skill derives the API prefix from it. Prodlike uses `http://localhost:4004` and production uses the stable Content Scheduler origin. For standalone local dev, set `CONTENT_SCHEDULER_BASE_URL=http://localhost:4003` (per `.env.example`). The previous `:4001` was documentation drift — that port is tasks-api and does not serve this route.

## Authentication

`CONTENT_SCHEDULER_API_APPROVAL_TOKEN` is mandatory. This is a **content-scheduler-specific** bearer credential, **not** a Tasks API token — the two services have intentionally separate credential stores (see `docs/specs/content-scheduler-auth-tech-design.md`). A leaked content-scheduler token does NOT unlock tasks-api and vice versa.

Each agent has their own per-agent credential, and **in `~/.openclaw/.env` it is stored under the calling agent's prefix** - `IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN` for Ivy, `QUINN_...` for Quinn, `ROWAN_...` for Rowan, `ASH_...` for Ash, `LOX_...` for Lox. The host deliberately defines **no** generic `CONTENT_SCHEDULER_API_APPROVAL_TOKEN`, because the actor is bound to the credential server-side and a shared name would hand one agent's actor to another. Tokens are configured server-side in `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS` as a JSON array of `{ token, actor, approvalTypes }` entries. Never borrow another agent's token.

**Resolve your own credential before the first request.** Set `CONTENT_SCHEDULER_ACTOR_PREFIX` to **your own** agent prefix first — the `Base URL` block above has already exported everything in `~/.openclaw/.env`, so the per-agent variable is in the environment. The prefix is never inferred from the environment: `~/.openclaw/.env` carries **every** agent's prefixed credential, so an inferred or copy-pasted prefix can silently authenticate you as somebody else. The mapping below is exhaustive — there is no fallback branch, so a missing per-agent variable **fails** instead of resolving to another agent's credential.

```bash
# YOUR per-agent credential. CONTENT_SCHEDULER_ACTOR_PREFIX must be the prefix of
# the agent you ARE - IVY, QUINN, ROWAN, ASH or LOX - and never another agent's.
case "${CONTENT_SCHEDULER_ACTOR_PREFIX:?set CONTENT_SCHEDULER_ACTOR_PREFIX to your own agent prefix - IVY, QUINN, ROWAN, ASH or LOX}" in
  IVY)   CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" ;;
  QUINN) CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${QUINN_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" ;;
  ROWAN) CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${ROWAN_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" ;;
  ASH)   CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${ASH_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" ;;
  LOX)   CONTENT_SCHEDULER_API_APPROVAL_TOKEN="${LOX_CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" ;;
  *) echo "unknown content-scheduler actor prefix '${CONTENT_SCHEDULER_ACTOR_PREFIX}' - expected IVY, QUINN, ROWAN, ASH or LOX" >&2; exit 1 ;;
esac
: "${CONTENT_SCHEDULER_API_APPROVAL_TOKEN:?your own per-agent content-scheduler credential is missing - that is a provisioning gap, escalate it; never borrow the credential of another agent}"
export CONTENT_SCHEDULER_API_APPROVAL_TOKEN
```

If your per-agent variable is missing, that is a provisioning gap: escalate it, and do not fall back to another agent's credential — never borrow another agent's token. `requireAuthenticatedUser` matches the Bearer against `CONTENT_SCHEDULER_API_APPROVAL_SERVICE_CREDENTIALS` and sets `req.user.actor` from the matched credential; `actor()` treats that authenticated value as authoritative (over the `x-actor` header, which is audit-only and triggers a `console.warn` on mismatch). This is the same model tasks-api uses — the actor is bound to the credential at server-config time, then derived from the bearer on every request.

Fail before making a request when the token is missing:

```bash
: "${CONTENT_SCHEDULER_API_APPROVAL_TOKEN:?content-scheduler bearer credential is required - set it from YOUR per-agent variable (<ACTOR>_CONTENT_SCHEDULER_API_APPROVAL_TOKEN, e.g. IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN for Ivy); it is per-agent and distinct from tasks-api TASKS_API_APPROVAL_TOKEN}"
: "${CONTENT_SCHEDULER_API_BASE_URL:?content-scheduler base URL is required (default http://localhost:4004/api/v1 for prodlike)}"
```

## Output

The scheduler returns the created `ContentSchedulerItem` JSON, including the server-assigned `id`. The caller should capture the `id` — it is needed for any follow-up (traceability comments, `PATCH`, approve, remove).

## Steps

### 1. Validate inputs

- `body`: non-empty, ≤ 280 chars. Fail fast if the body would truncate on X.
- `scheduledFor`: must be an ISO 8601 datetime with an explicit offset (`+13:00`, `+12:00`, or `Z`). Do not accept naive local times.

### 2. Build the correct `scheduledFor`

Compute the ISO in `Pacific/Auckland` with the correct NZST (+12:00) / NZDT (+13:00) offset for the target date. The reference implementation is `zonedDateTimeToIso` in `apps/mission-control/src/tabs/contentSchedulerCalendar.js`; it handles the DST edge (last Sunday of September).

**Never hardcode `+12:00` or `+13:00`.** Compute it from the target date.

### 3. POST to the scheduler

```bash
: "${CONTENT_SCHEDULER_API_APPROVAL_TOKEN:?content-scheduler bearer credential is required - set it from YOUR per-agent variable (<ACTOR>_CONTENT_SCHEDULER_API_APPROVAL_TOKEN, e.g. IVY_CONTENT_SCHEDULER_API_APPROVAL_TOKEN for Ivy); it is per-agent and distinct from tasks-api TASKS_API_APPROVAL_TOKEN}"
: "${CONTENT_SCHEDULER_API_BASE_URL:?content-scheduler base URL is required (default http://localhost:4004/api/v1 for prodlike)}"

curl -sS -X POST "${CONTENT_SCHEDULER_API_BASE_URL}/content-scheduler/items" \
  -H "Authorization: Bearer ${CONTENT_SCHEDULER_API_APPROVAL_TOKEN}" \
  -H 'content-type: application/json' \
  -H "x-actor: ${actor}" \
  -d '{
    "body": "<tweet text>",
    "source": "<source>",
    "sourceRef": "<sourceRef>",
    "scheduledFor": "<ISO datetime with correct NZ offset>",
    "status": "queued"
  }'
```

Endpoint: `${CONTENT_SCHEDULER_API_BASE_URL}/content-scheduler/items`. Route is documented in `docs/systems/content-scheduler.md`.

### 4. Handle the response

- **`200`/`201`** → parse the returned JSON, capture the `id`, return it to the caller.
- **`4xx`** with a structured `{ error: { code, message } }` body → return the error code to the caller. Common codes:
  - `AUTH_REQUIRED` — missing, stale, or invalid agent bearer credential.
  - `body_too_long` — 281+ chars.
  - `invalid_scheduled_for` — bad ISO or missing offset.
- **`5xx`** or connection failure → escalate via `agents/skills/ops/notify-soft-fail/SKILL.md`. Do not silently retry.

## Guardrails

- **Only `status: queued`.** Never send `status: published` from this skill. Publishing is a separate gated route.
- **One tweet per call.** No batching. Callers that need multiple tweets call this skill in a loop.
- **Use the calling agent's credential** - your own `<ACTOR>_CONTENT_SCHEDULER_API_APPROVAL_TOKEN` from `~/.openclaw/.env`. Never use Quinn's token (or any other agent's) as a fallback for another agent.
- **Do not post traceability comments here.** That is the caller's responsibility — a traceability comment scope depends on the context (a single-tweet caller may not need one; a weekly-campaign caller posts `[ivy-tweets-queued]`).
- **Do not write to `~/.openclaw/`.**

## Escalate if

- The scheduler API returns 4xx/5xx on the queue call.
- The `x-actor` identity fails auth.
- The reference implementation for the NZ offset (`zonedDateTimeToIso`) is missing or the timezone math cannot be verified.
