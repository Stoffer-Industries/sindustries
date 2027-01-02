---
name: tasks-api
description: Manage Stoffer Industries tasks through the Tasks API from workspace automations. Use when creating, updating, listing, prioritizing, or archiving tasks, and when migrating task workflows away from local tasks.md/tasks.json state files toward API-first state.
---

# Tasks API Ops

Use API-first task operations for all automation flows.

> **Creating a new task?** Read `agents/skills/ops/tasks-create/SKILL.md` first — it covers task type selection, required field formats, and when not to create a task at all.

## Rules

1. Prefer Tasks API as source of truth.
2. Avoid writing/reading `tasks.md` for operational state.
3. Use guarded env targeting for write automations to prevent accidental writes to the wrong environment.
4. Keep operations idempotent where possible (source tags, stable IDs).

## Base URL

`TASKS_API_BASE_URL` is the live route, owned by `~/.openclaw/.env`. Load it from
the runtime environment; the prodlike default is a local-dev fallback only, so a
caller running inside the OpenClaw runtime follows the live route instead of
pinning prodlike.

```bash
set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a
export TASKS_API_BASE_URL="${TASKS_API_BASE_URL:-http://localhost:4001/api/v1}"
```

## Script

```
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/ops/tasks-api/tasks_api_client.py
```

Run with `-h` or `<command> -h` for full usage:

```bash
python3 tasks_api_client.py -h
python3 tasks_api_client.py list -h
python3 tasks_api_client.py create -h
```

## Client path and required flags

The client is a **single file at the skill root** — not inside `scripts/`:

```
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/ops/tasks-api/tasks_api_client.py
```

`scripts/` holds `agent_task_queue.py` and `pending_tech_design_approvals.py`, plus a **deprecated forwarding shim** at
`scripts/tasks_api_client.py`. That shim execs the maintained client with the same argv and exit code and prints a
deprecation notice on stderr, so a caller still composing the old path gets a working read instead of an opaque
`No such file or directory` (exit 2). It will be removed; use the skill-root path above.

`--id` is **required** by every single-task subcommand and must be the full task UUID:

| Subcommand | Required flags |
|---|---|
| `list` | none (optional filters: `--assignee`, `--status`, `--summary`, `--heartbeat`) |
| `create` | `--title` (plus optional `--description`, `--priority`, `--type`, `--tags`) |
| `get` | `--id <full-task-uuid>` |
| `patch` | `--id <full-task-uuid>` (plus the fields to change) |
| `approve` / `revoke-approval` | `--id <full-task-uuid>` + `--type {spec,tech_design,qa_agent,accepted}` |
| `archive` | `--id <full-task-uuid>` |

Omitting `--id` fails fast with an argparse error (`the following arguments are required: --id`) and performs no request. `python3 <client> <subcommand> -h` is the authoritative flag list.

The `tasks-api` directory name contains a hyphen, so `from agents.skills.ops.tasks_api import tasks_api_client` does not import — use `importlib.util.spec_from_file_location`, or shell out to the CLI.

Programmatic use: import `get_task`, `list_tasks`, and `get_base_url` from `tasks_api_client` for scripts that need to query tasks without the CLI.

The client automatically prefers the current agent's scoped credential
(`<AGENT>_TASKS_API_APPROVAL_TOKEN`) when the runtime exposes
`OPENCLAW_AGENT_ID`, `AGENT_ID`, or an agent-scoped `CODEX_HOME`. It falls back
to `TASKS_API_APPROVAL_TOKEN` for callers without an identifiable agent. For
explicit programmatic writes, pass `token=service_token_env("<AGENT>_TASKS_API_APPROVAL_TOKEN")`.

## Common patterns

Agent heartbeat queue (recommended):
```bash
python3 scripts/agent_task_queue.py --assignee Rowan
python3 scripts/agent_task_queue.py --assignee Rowan --json
```

This read-only adapter retrieves full active tasks and classifies them as
`ACTIONABLE`, `WAITING_EXTERNAL`, `DEPENDENCY_BLOCKED`, or `BLOCKED`. Lobster
remains the sole owner of capacity and state admission. When `attentionOwners` is populated, position 0 overrides comment-derived
classification: only that owner sees actionable task work. Legacy delivery and
checklist comments remain evidence. Without an attention stack, the exact
current outstanding workflow-gate owner is actionable; assignee/PR
classification remains the fallback when no current gate is outstanding.

The unified queue includes `authoredPrConflict` for an agent's open PR where
GitHub reports merge conflicts. This remains actionable even when CI is green
and review feedback is absent: rebase onto the base branch, preserve both
sides of content conflicts, push with `--force-with-lease`, and re-request the
original reviewer because the push dismisses the approval.

That force-push path is for **genuine content conflicts**. A branch that is
merely behind `main` (`mergeStateStatus: BEHIND`) is not a conflict: GitHub
refuses the merge with "the head branch is not up to date with the base
branch", and the fix is GitHub's update-branch operation, which refreshes the
branch without rewriting the reviewed commits — see the "When the merge is
refused because the branch is behind `main`" section of
`agents/skills/dev/pr-process/SKILL.md`.

### Conditional list reads (ETag / 304)

`GET /tasks` answers a matching `If-None-Match` with `304 Not Modified`. The
shared client uses that: every list read keeps the response's `ETag` and its
last-good body in a durable per-agent cache, and a later read of the same
query sends the validator and replays the cached body instead of re-running
the collection query.

- **One implementation.** `agents/skills/ops/tasks-api/tasks_api_client.py` owns
  the mechanism. `list_tasks()`, `list_tasks_envelope()` and the `list` CLI all
  go through it, and the discovery scripts (`agent_task_queue.py`,
  `pending_tech_design_approvals.py`, `identify_skipped_qa_tasks.py`, the
  tasks-analytics scripts) reuse it — there is no second copy to keep in step.
- **Cache location.** `~/.openclaw/cache/tasks-api/<agent>/list-responses-v1.json`,
  mode `0600`, written atomically under an advisory lock. Override the path
  with `TASKS_API_LIST_CACHE_PATH`. It is derived state: delete the file and
  the next read is an ordinary `200`.
- **Isolation.** Entries are namespaced by base URL *and* by authorization
  scope, so a local, staging or production read — and two different
  credentials — never share an entry.
- **Forcing a fresh read.** `list_tasks(..., fresh=True)`, or
  `python3 tasks_api_client.py list --fresh`, sends no validator. Use it after
  a write, when the next read must not be served from cache. A successful
  `200` still refreshes the cache.
- **The cache is never an offline fallback.** Only a server-confirmed `304`
  authorises reuse; every other failure propagates and leaves the last-good
  entry untouched.

### Conditional projection reads (ETag / 304)

`GET /tasks/:id/workflow-projection` answers a matching `If-None-Match` with
`304 Not Modified` (the server keeps a per-task revision; see task
`feb028e2`). The shared client uses that the same way the list read does:
every projection read keeps the response's `ETag` and its last-good body in
a durable per-agent cache, and a later read of the same task sends the
validator and replays the cached body.

- **Cache location.** `~/.openclaw/cache/tasks-api/<agent>/projection-responses-v1.json`,
  mode `0600`, written atomically under an advisory lock. Override the path
  with `TASKS_API_PROJECTION_CACHE_PATH`. It is a SEPARATE file from the list
  cache, so a list entry and a projection entry can never answer for one
  another. It is derived state: delete the file and the next read is an
  ordinary `200`.
- **Isolation.** Entries are namespaced by base URL *and* by authorization
  scope, so two different credentials never replay each other's body.
- **Forcing a fresh read.** `get_workflow_projection(task_id, fresh=True)`
  sends no validator. Use it after a write, when the next read must not be
  served from cache. A successful `200` still refreshes the cache.
- **The cache is never an offline fallback.** Only a server-confirmed `304`
  authorises reuse; every other failure propagates and leaves the last-good
  entry untouched. A `304` that arrives without a cached entry raises
  `ListCacheProtocolError` rather than silently re-querying.

### Status transition enforcement (task `fb5c4e40`)

Two status transitions are validated at the API boundary. `PATCH /tasks/:id`
rejects them with `409 Conflict` and a stable code, and leaves the task
entirely unchanged:

| Transition | Requires | Rejection code |
|---|---|---|
| `doing` → `acceptance` | a granted `qa_agent` approval, when the task type requires it | `QA_APPROVAL_REQUIRED` / `QA_APPROVAL_REVOKED` |
| `acceptance` → `done` | a granted `accepted` approval, when the task type requires it | `ACCEPTANCE_APPROVAL_REQUIRED` |

The required set is the config-driven one from `requiredApprovalsFor()`, so
`content` and `research` tasks are unaffected and the policy stays editable
without a deploy.

**A caller that hits a 409 must not work around it by moving the task some
other way.** The repair is to grant the approval properly (Ash for `qa_agent`,
Tom for `accepted`) or to move the task back to `doing` for redelivery. There
is no route that reaches `acceptance` without the QA gate — that is the point
of the guard.

### Identifying tasks that already skipped the gate (read-only)

`agents/skills/ops/tasks-api/scripts/identify_skipped_qa_tasks.py` finds tasks
that reached a gate without a granted `qa_agent` approval, and reports the
repair options per task. It writes nothing — no approval, no status, no
attention owner.

```bash
python3 agents/skills/ops/tasks-api/scripts/identify_skipped_qa_tasks.py
python3 agents/skills/ops/tasks-api/scripts/identify_skipped_qa_tasks.py --json
```

It reports two classes, because they mean different things:

- `skipped_gate` — the `qa_agent` row was materialised and never granted.
  This is the defect's signature and needs a repair decision.
- `no_gate_row` — no `qa_agent` row was ever created, so the task predates
  the QA gate. Not damage from the transition defect. A task still in
  `acceptance` is itemised (it owes a decision); closed ones are only
  counted.

### Draft PRs are never merge candidates

The unified queue excludes **draft** PRs from `mergeCandidates`. GitHub refuses
to merge a draft, and the draft flag is the author's own signal that the work
is not ready to land, so a draft PR is never a merge candidate regardless of
its approval, CI or mergeability state.

A draft is not silently dropped. Drafts authored by the agent are reported in
the dedicated `authoredDraftPrs` collection, which carries the PR's draft
state, the reason it is not a merge candidate, and the next action:

```jsonc
{
  "id": "Stoffer-Industries/sindustries#979",
  "number": 979,
  "isDraft": true,
  "eligibleExceptDraft": true,   // every other merge precondition is met
  "reason": "authored PR is a draft; GitHub refuses to merge a draft PR",
  "nextAction": "convert the PR to ready-for-review once the implementation is complete, then merge after the blocking approval and green CI"
}
```

`eligibleExceptDraft` is `true` when the draft satisfies every other merge
precondition — blocking approval present, CI green, `mergeable`, no
outstanding changes requested — so the only thing standing between it and a
merge is the draft flag itself.

`authoredDraftPrs` is **visibility only**: its entries are emitted into the
`queue` list with `actionable: false`, so a draft can never become the
queue's `topCandidate`. A deliberate draft must not displace real work — task
`c2e3a106` tracked the defect where PR #979 was ranked as the top merge
candidate on every heartbeat despite being a draft that was explicitly meant
to stay a draft.

### Attention owners: ordered action and escalation stack

Use `agents/skills/ops/attention-owner-routing/SKILL.md` for the complete
decision and mutation procedure. This section records the shared data model;
the routing skill is the single procedure for adds, replacements, escalations,
repairs, and self-resolves.

`attentionOwners` is the primary blocker/handoff control plane. It is an ordered
list of role slots, not a set: position 0 is the next actionable owner and later
positions are only genuine, explicitly justified escalation targets. Repeated
names are meaningful when they represent distinct active role slots; do not
create passive watchlist entries. Quinn is the highest agent escalation; if
Quinn cannot resolve the blocker, Quinn moves Tom to position 0.
`attentionOwners=["Tom"]` is the terminal human action state: no fallback slot
is required and no escalation exists beyond Tom.

### Reason-bearing write contract

Every agent- or Lobster-driven add, replacement, repair, or escalation must
record a non-empty task-specific reason and the authenticated actor. A bracketed
comment is useful audit evidence, but it does not replace the reason on the
attention-owner row. Do not use the legacy `PATCH /tasks/:id` attention-owner
fields for automated handoffs: that full-stack compatibility path can recreate
rows with `addedBy=null` and `note=null`.

Use `POST /tasks/:id/attention-owners/reconcile` with the complete ordered
`attentionOwners` array and a concise `note` explaining who acts, why now, and
what the next action is. Use the single-owner POST endpoint when adding one
owner, and the self-resolve endpoint when the current actor is done. Preserve
genuine tail slots; remove stale or unjustified escalation slots rather than
carrying them forward. Quinn is an exceptional OpenClaw/runtime unblocker, not
a normal QA, acceptance, review, or delivery-workflow owner. Tom is added only
when a concrete action requires Tom now. The reason-bearing reconcile API
rejects attempts to put Tom on a `doing` task unless the authenticated actor is
Quinn (or Tom acting directly), the reason is non-empty, and Tom is the sole
terminal attention owner. It also rejects Quinn as a dormant non-zero slot. Legacy
`[quinn-escalation]` comments authorize nothing. This prevents a stale comment
or ordinary heartbeat from paging Tom while Lobster is still reporting an
unresolved delivery fingerprint.

**Client helper.** `agents/skills/ops/tasks-api/tasks_api_client.py` exposes
`reconcile_attention_owners(task_id, attention_owners, note, *, base_url=None, token=None)`
as the supported path. Use it instead of constructing the POST manually. The
`/tasks/:id/attention-owners/reconcile` route is POST-only; an `OPTIONS` or
`GET` probe returns 404 and that 404 is normal — do not treat it as a
deployment or credential regression. To verify reachability, call the helper
(or POST directly) with an authenticated credential.

Delivery (`assignee`) and gate eligibility/context (`workflowGates` and
structured approvals) remain independent. During ordinary delivery evidence
work a normal state is `assignee=Rowan`, `qa_agent` gate owner `Ash`, and
`attentionOwners=[]`; Rowan is already actionable through the assignee queue.
A Tom row is only valid at `acceptance`, or as a deliberate Quinn-to-Tom
terminal escalation. Do not hide Ash and do not deduplicate Rowan across those
roles.

An ordinary Lobster delivery checklist is not itself an escalation. When the
checklist asks the delivery assignee to correct PR/AC evidence, keep
`attentionOwners` empty and let the assignee queue surface the task as
actionable. Keep the downstream QA gate dormant until Lobster clears the
evidence. Add an explicit attention row only for a genuine blocker or a
cross-role handoff that needs ordered escalation.

### Completed delivery handoff

When an implementation delivery is complete, the delivery assignee must not
remain at `attentionOwners[0]` merely because the `assignee` field is still
theirs. After the implementation PRs are merged, the acceptance-criteria
evidence and required delivery marker are present, and no real delivery blocker
remains, the current agent must read back the stack and self-resolve or advance
only its own top attention slot through the reason-bearing endpoint. Preserve
the delivery assignee and every genuine later slot. The reason must name the
completed evidence and the next gate/actor. If QA is already approved, the next
actor is the acceptance gate rather than the delivery assignee.

If a later Lobster checklist claims that delivery evidence is missing, verify
the merged PR bodies and task evidence before acting. Address a real gap from
the assignee queue; if an older sweep left the assignee in the attention stack
solely for that checklist, clear the stale row. Do not leave the assignee in
the attention stack as a passive watch state.

```http
POST /tasks/<task-uuid>/attention-owners/reconcile
{"attentionOwners":["Ash"],"note":"QA verification is required for the delivered implementation."}
```

OpenClaw/runtime blockers route to Quinn by putting Quinn first. Legacy
`[openclaw-needed]`, checklist, and other bracketed comments are audit history;
they are not routing state. The heartbeat queue automatically fetches the invoking agent's attention-owned
and current gate-owned tasks. A populated attention stack is authoritative and
only position 0 acts. With an empty stack, the exact current outstanding gate
owner is the fallback actor. Lower escalation slots and stale/future gates remain
dormant.

Safe helpers perform a fetch → mutate → PATCH round trip. Because duplicate
slots are valid, callers must intentionally remove/advance the resolved slot,
not case-insensitively collapse the list.

Raw agent task view (grouped by status):
```bash
python3 tasks_api_client.py list --assignee Rowan --status ready --status doing --status acceptance --summary
```

Heartbeat view (all active + 10 open):
```bash
python3 tasks_api_client.py list --heartbeat
```

## Tech-design approval queue (heartbeat helper)

For Quinn's heartbeat tech-design approval pass:

```bash
python3 agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py
python3 agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py --json
```

Reads the structured `tech_design` TaskApproval state used by the Lobster. Comments provide the design URL only and never count as approval.

Grant or revoke an approval with the caller's scoped service credential:

```bash
export TASKS_API_APPROVAL_TOKEN="$QUINN_TASKS_API_APPROVAL_TOKEN" # actor-specific; never share tokens
python3 tasks_api_client.py approve --id <full-task-uuid> --type tech_design
python3 tasks_api_client.py revoke-approval --id <full-task-uuid> --type tech_design
```

The client sends the token as `Authorization: Bearer`; the server derives actor and permitted approval types. Never pass `owner`, post legacy approval tags, or borrow another actor's credential.

## Content task creation

When Tom approves a weekly content review, create the task with `--type content`:

```bash
python3 tasks_api_client.py create \
  --title "SIndustries weekly content updates — YYYY-MM-DD" \
  --priority high \
  --type content \
  --tags "weekly-review,content-ops" \
  --description "$(cat <<'EOF'
**Source:** brain/content/sindustries-weekly-content/YYYY-MM-DD.md

**Review window:** YYYY-MM-DD to YYYY-MM-DD

---

## Quinn can execute

- [ ] ADD/EDIT/REMOVE ...

## Needs Tom approval

- [ ] ADD/EDIT/REMOVE ...

## Defer / needs more context

- [ ] ...
EOF
)"
```

Rules:
- `--type content` is required
- Each change item becomes one `- [ ]` checkbox line
- Omit empty sections
- Always include `--tags "weekly-review,content-ops"`


## Task classifications

`agent_task_queue.py` classifies every task in the assignee's active queue into
exactly one of five classifications:

| Classification | Meaning |
|---|---|
| `ACTIONABLE` | Rowan can advance it now; the reason names the next action. |
| `WAITING_EXTERNAL` | Waiting on someone else (a review, an approval, another lane). |
| `DEPENDENCY_BLOCKED` | One or more task dependencies are incomplete. |
| `BLOCKED` | The task's blocked flag is set. |
| `UNCLASSIFIED` | The task type has **no action rule** in the queue — it is visibly unowned. |

`UNCLASSIFIED` is never actionable: it can never become a `topCandidate`. It sorts
last, so the relative order of the other four classifications is unchanged. The
queue JSON carries `classificationCounts`, `unclassifiedCount` and an `unclassified`
list (`id`, `title`, `status`, `taskType`, `reason`) so an unowned task type is
visible rather than indistinguishable from a genuine external wait.

`content` tasks are **not** `UNCLASSIFIED`: they are owned by the content-task
lobster, a different lane, and keep `WAITING_EXTERNAL` with a reason naming that
lane.

### The research action rule

A `research` task has no delivery PR, no tech-design gate and no QA gate
(`research: []` in `docs/systems/tasks.md`), so it is closed by a deliverable and a
verdict rather than by an implementation PR. The queue classifies it with an
explicit rule that names the closing action:

- **No verdict yet** → `ACTIONABLE`, reason: *"research task has no
  [research-verdict] comment: produce the deliverable named in the task description
  (research convention: brain/research/<slug>.md), post a [research-verdict] comment
  naming the deliverable and the ACs answered, then set status to done (observed
  path: open -> done in one PATCH, no ladder)"*.
- **Verdict posted** → `ACTIONABLE`, reason: *"research verdict is posted; close the
  task by setting status to done (observed path: open -> done in one PATCH, no
  ladder)"*.
- **Verdict not visible from this path** → `ACTIONABLE`, reason: *"research task: if a
  [research-verdict] comment is posted, close it by setting status to done; otherwise
  produce the deliverable named in the task description (research convention:
  brain/research/<slug>.md), post a [research-verdict] comment naming the deliverable
  and the ACs answered, then set status to done (observed path: open -> done in one
  PATCH, no ladder)"*.

  The compact projection ships no `hasResearchVerdict` fact yet (follow-up task
  `b1316ee5-3645-4171-a10d-a4592402ec00`), so on that path the queue cannot tell
  whether a verdict is posted. It says so rather than asserting that the verdict is
  missing. The detail route reads the comment thread and stays precise.

- **Verdict posted AND open acceptance criteria remain** → `ACTIONABLE`, reason:
  *"research verdict is posted but AC5, AC6 are still open: advance the task against
  the remaining acceptance criteria instead of closing it (a verdict closes the research
  phase only, not the remaining criteria)"*.

  The close-vs-advance decision reads the task's **own acceptance criteria** — the
  `- [ ]` / `- [x]` checklist in the task description — not the presence of a comment.
  A verdict closes the RESEARCH phase only. Never close a research row that still has
  unticked acceptance criteria: advance it against the criteria it still names (task
  `59cd9780`).

The closing path is **observed, not asserted**: on 2026-12-22 a live research task
moved `open` → `done` in one PATCH, with no ladder (observation task
`0978d20d-d471-4c5b-9344-951f572b3c1b`).

**What an agent must produce to close a research task**

1. The deliverable named in the task description (research convention:
   `brain/research/<slug>.md`).
2. A task comment whose first line is `[research-verdict] <one-line verdict>` that
   names the deliverable and the ACs it answered.
3. The status moved to `done`.


## Workflow-projection hydration: default ON, explicit opt-out

`agent_task_queue.py` hydrates every task through the compact
`GET /tasks/:id/workflow-projection` route **by default**. The raw detail
route (`GET /tasks/:id`) loads and returns the full comment thread and is now
the exception that needs an explicit opt-out:

```bash
TASKS_QUEUE_PROJECTION=0   # force the raw detail route for one lane (rollback)
TASKS_QUEUE_PROJECTION=1   # still accepted; means the same as unset
```

**A default-off rollout flag is a trap.** The projection shipped behind an
opt-in flag (task `f597a4a3`, rollout step 3) and no real fleet lane ever set
it -- only a disabled measurement cron did. For 14 days every heartbeat still
paid the full comment-thread cost on production (70,352 detail calls /
2,160,711 rows, ~2.2GB) while the cheap path sat there looking "available".
Shipping a cost-saving path behind a default-off flag does not reduce traffic
when real callers never set the flag. A rollout flag that gates a cost-saving
path defaults to the cheap path, and the rollback is the opt-out.

Projection hydration stays fail-closed: a projection read failure omits that
task and increments `taskProjectionOmissionCount`; it never falls back to the
raw detail route, because that fallback would hide an outage and restore the
egress spike.

### `get_task()` caller audit (task `0e7a467f` AC2)

Every Python `get_task()` caller found by repository search, and its
disposition. Projection payload fields are defined by
`services/tasks-api/src/routes/tasks/_workflowProjection.ts` (title, description,
status, assignee, and the derived workflow facts; the projection filters to
tasks that are not archived and does not carry `completedAt`).

| Caller | Disposition |
| --- | --- |
| `agents/skills/ops/tasks-api/scripts/agent_task_queue.py` | Compact projection by default; raw detail only when the lane sets `TASKS_QUEUE_PROJECTION=0`. |
| `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` | Already projection-first; the legacy detail fallback runs only when an older server omits `techDesignRef`. |
| `agents/workflows/bookmarks/scripts/list_spec_requests.py` | Keep the raw detail route: the liveness test reads `completedAt`, which the compact projection does not carry (it filters to `archivedAt IS NULL` and returns title/description/status/assignee). Migrating it would turn a completed task into an apparently active one. |
| `agents/workflows/content-tasks/scripts/check_off_quinn_acs.py` | Migrated to the compact projection: it reads `description` only, so `fetch_task_description()` calls `get_workflow_projection()` and never touches the detail route on the happy path. The raw detail route remains a fallback for a task the projection cannot serve (e.g. an archived task, which the projection filters out). |
| `agents/workflows/content-tasks/scripts/common.py` (`get_task`) and `scripts/load_task.py` | Keep the raw detail route: `parse_lobster_state()` reads comment bodies and the content workflow writes and re-reads those comments. |
| `agents/skills/ops/tasks-api/tasks_api_client.py` (`cmd_get`, `--summary` output, `remove_attention_owner`) | Keep the raw detail route: the CLI contract is the full task resource, the summary renders `_blocking_comment()` prose, and the attention-owner write re-reads the authoritative resource before patching it. |
| `scripts/record_capacity_gate_fixture.py` | Fixture/forensic script: keeps the full resource so it can compare the complete payload. |
| Rust callers under `agents/workflows/feature-task/**` | Out of scope: they use their own API client and the full `Task` resource contract, not this Python helper. |
