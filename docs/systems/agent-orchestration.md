# Agent Orchestration

> The high-level map of how work flows through our setup. If something looks weird, start here, then drill into the linked system doc.

**Last reviewed:** 2026-09-23
**Owner:** Quinn (chief of staff)
**Audience:** Tom — when you need to remember what runs where

---

## Master View

```mermaid
flowchart TB
  tom[Tom]

  subgraph inputs[Inputs]
    xb[X Bookmarks]
    web[Web research]
    tick[Heartbeat tick every 30min]
  end

  subgraph core[Core processing]
    bm[brain/bookmarks/]
    hb[Heartbeat]
    notes[brain/ops/notes/]
    tasks_api[Tasks API]
    content[Content pipeline]
  end

  subgraph agents[Agents]
    quinn[Quinn]
    rowan[Rowan]
    ivy[Ivy]
    lox[Lox]
    vara[Vara]
  end

  subgraph surfaces[Surfaces to Tom]
    prs[Pull requests]
    brief[Morning brief]
    alerts[Telegram alerts]
    main[main branch]
  end

  xb --> bm
  web --> bm
  tick --> hb
  bm --> hb
  hb --> tasks_api
  hb --> content
  hb --> notes
  notes --> content

  tom --> quinn
  quinn --> rowan
  quinn --> ivy
  quinn --> lox
  quinn --> vara
  tasks_api --> rowan
  content --> ivy

  rowan --> prs
  ivy --> prs
  prs --> main
  prs --> tom
  hb --> brief
  brief --> tom
  lox --> alerts
  alerts --> tom
```

**Four read paths for Tom:**
1. You ask Quinn → Quinn orchestrates → Rowan / Ivy / Lox → PR → you merge
2. Heartbeat ticks → finds actionable work → advances state → reports in morning brief
3. X bookmark or web link → ingest → curate → spec → task → Rowan → PR
4. Recall question → Quinn delegates to Vara → grounded answer with exact wiki citations

The morning brief also includes a dedicated **Tom's attention** section for every
active task where Tom appears in the ordered `attentionOwners` stack. Position 0
is labelled as action needed now; later positions are shown as escalation context.
This keeps the brief aligned with the same attention-owner routing surface used by
the heartbeat and Lobsters, rather than relying on assignee or legacy workflow-gate
fields.

---

## 1. Bookmark Workflow

Inbound links (X bookmarks, web research) become actionable tasks.

```mermaid
flowchart LR
  src[X / web source] --> ing[x-bookmark-ingest]
  ing --> bm[brain/bookmarks/]
  bm -->|lobster summarize| summarized
  summarized -->|heartbeat curate| curated
  curated -->|score above threshold| spec_req[spec_requested]
  curated -->|score below threshold| summarized
  spec_req -->|heartbeat writes spec| spec_created[spec_created]
  spec_created --> approval[approval_pending]
  approval -->|Tom approves| tasked
  tasked -->|Rowan implements| pr_opened[PR opened]
  pr_opened -->|merged| done
```

Bookmark workflow details live in `docs/systems/bookmark-workflow.md`. This document only needs the orchestration-level shape: bookmarks enter through ingest, Quinn curates and writes specs during heartbeat, Lobster owns approval delivery and task creation, and Rowan implements approved tasks.

**High-level guardrails**
- State transitions must go through the bookmark workflow state machine.
- Once a bookmark is tasked, secondary curations do not generate new specs by design.
- Tom sees approval messages for ready specs, not raw curation noise.

---

## 2. Content Pipeline

Public content flows from two streams that converge on the website:

1. **Ad hoc signals** (event-driven) — Lox incidents + Quinn ops notes + heartbeat observations land in daily notes
2. **Weekly review** (cron-driven) — Quinn compares last 7 days of notes against live website content, proposes edits
3. **Tom triage** — Quinn can execute items ship directly; Tom approval items move to a task
4. **Task → Ivy** — content-tasks dispatcher spawns Ivy, who drafts two PRs

```mermaid
flowchart LR
  subgraph capture[Daily capture]
    lox_daily[Lox daily checks]
    chat[Chat session]
    hb_tick[Heartbeat tick]
  end

  lox_daily -->|signal| notes[brain/ops/notes/YYYY-MM-DD.md]
  chat -->|signal| notes
  hb_tick -->|content signal| notes
  stale_check[Stale content check] -->|weekly cron| review

  notes -->|weekly cron| review[sindustries-weekly-content-review skill]
  website[apps/website/src/content/] --> review
  review --> review_file[brain/content/sindustries-weekly-content/YYYY-MM-DD.md]

  review_file --> tom{Tom triage}
  tom -->|Quinn executes| quinn_changes[Apply factual edits]
  tom -->|Needs Tom| tom_changes[Strategic / narrative edits]
  quinn_changes --> merged[Website updated]
  tom_changes --> task[Tasks API task]
  task --> ivy[Ivy]
  ivy --> prs[Two PRs]
  prs --> tom_review{Tom reviews}
  tom_review --> merged
```

**Cadence**

| Step | Cadence | Trigger |
|---|---|---|
| Daily ops notes | Continuous | Reflexive — write when something happens (per `memory/feedback_ops_notes_bar.md`) |
| Stale content check | Weekly | Weekly content review runs `sindustries-stale-content` |
| Weekly review | Weekly | Cron `sindustries-weekly-content` triggers `sindustries-weekly-content-review` skill |
| Tom triage | Weekly | Quinn notifies when review file ready |
| Content task dispatch | Every heartbeat tick | Heartbeat runs `content-tasks/run.py`; script discovers all active content tasks and runs the lobster pipeline once per task |

**How the content-tasks dispatcher works (heartbeat-driven, every tick):**

1. Heartbeat invokes `content-tasks/run.py` once per tick.
2. Script's `discover_tasks()` queries Tasks API for tasks in states `[open, ready, doing, acceptance]` where `taskType == "content"`. Dedupes by id.
3. For each found task, `run_workflow(task_id, capacity_limit)` spawns one `lobster run --mode tool` against `content-tasks/content-task.lobster.yaml` with `{taskId, ivyCapacityLimit}` as args.
4. The lobster pipeline is what actually orchestrates Ivy and owns all status transitions. Quinn just dispatches and reports failures / blocked PRs / meaningful transitions.

So: **1 heartbeat tick = 1 invocation of `content-tasks/run.py` = N lobster runs (one per active content task).** The script's CLI docstring says it explicitly: "Run one content-task workflow pass for every active content task."

**Why two streams:** Tom's bar for public content is high. Ops notes are cheap to capture; the weekly review applies judgment; Tom only sees a short triage list, not the raw notes.

**Key files**
- Notes: `brain/ops/notes/YYYY-MM-DD.md`
- Reviews: `brain/content/sindustries-weekly-content/YYYY-MM-DD.md`
- Content source: `codebases/sindustries/apps/website/src/content/`
- Skills: `agents/skills/content-notes/`, `agents/skills/content/sindustries-weekly-content-review/`, `agents/skills/content/sindustries-stale-content/`
- Dispatcher: `agents/workflows/content-tasks/run.py`
- Cron: `agents/crons/prompts/sindustries-weekly-content.md`

**Rules baked in from MEMORY.md**
- Ivy must not include internal technical refs (PR numbers, code module names, internal tool names like "Tasks API") in public content
- Quinn dispatches; Lobster owns status transitions
- Each weekly review **must** include both "Quinn can execute" and "Needs Tom approval" sections — never mirror a prior week whose Tom section was empty

---

## 3. Task Lifecycle

Cross-cutting workflow for everything in the Tasks API.

```mermaid
stateDiagram-v2
  [*] --> created
  created --> doing
  doing --> in_review
  in_review --> in_acceptance
  in_acceptance --> done
  doing --> declined
  doing --> cancelled
  in_review --> doing
```

**Who can do what**
- **Agents (Rowan, Ivy):** open PRs, write code/copy, comment progress. **Cannot** change task state.
- **Quinn:** advances state via the Tasks API during heartbeat, after workflow-specific validation passes.
- **Tom:** reviews PRs, merges, approves in-acceptance items.

**Key files**
- API client: `agents/skills/ops/tasks-api/tasks_api_client.py`
- Tasks API: `TASKS_API_BASE_URL` — the live route, owned by `~/.openclaw/.env`. Since the 2026-11-23 production cutover this is `https://tasks-api.sindustries.co.nz/api/v1`; `http://localhost:4001/api/v1` (prodlike) is the local-dev fallback only.

---

## 4. Heartbeat

Runs every 30 min. Inspects state, advances what is actionable, reports.

```mermaid
flowchart TB
  tick[Every 30 min] --> sections
  sections --> s1[1. Bookmark curation]
  sections --> s2[2. Spec dispatch]
  sections --> s3[3. Content task lobster check]
  sections --> s4[4. Quinn PR review]
  sections --> s5[5. Task inspection]
  
  s1 --> report[Heartbeat summary]
  s2 --> report
  s3 --> report
  s4 --> report
  s5 --> report
```

**Sections in detail**

| # | Section | What it does | State it touches |
|---|---|---|---|
| 1 | Bookmark curation | Scores curated bookmarks against topics, refreshes stale curations | `bookmark-review-state.json` |
| 2 | Spec dispatch | Writes spec markdown for `spec_requested` items, max 2 per heartbeat | `bookmark-review-state.json` |
| 3 | Content task lobster | Reports only failures / blocked / meaningful transitions | none (read-only) |
| 4 | PR review | Lists open PRs assigned to Quinn, reviews for blockers | none (read-only) |
| 5 | Task inspection | Inspects heartbeat task set, advances valid tasks | Tasks API |

**Heartbeat never:**
- Modifies code
- Sends Tom approval requests for specs (that is the lobster's job)
- Skips the validate step (idempotent, safe to re-run)

**Key files**
- Config: `HEARTBEAT.md`
- Heartbeat state: `memory/heartbeat-state.json`
- Task list view: `tasks_api_client.py list --heartbeat`

---

## 5. Incidents and Ops Notes

How things go wrong, get noticed, and reach Tom.

**Two surfaces, one shared language:**

- **Lox (infra)** — runs health checks, catches infra incidents, writes runbooks and incident reviews, escalates via Telegram
- **Quinn (ops)** — notices workflow / process / agent anomalies during chat or heartbeat, writes ops notes, escalates via ops state and morning brief

Both can produce **content signals** that flow into the Content Pipeline.

```mermaid
flowchart LR
  subgraph lox_side[Lox side]
    lox_check[Daily health check] -->|anomaly| lox_runbook[workspace infra/runbooks/]
    lox_check -->|incident| lox_ir[workspace docs/infra/incident-reviews/]
    lox_ir -->|severity high| lox_alert[Telegram alert]
  end

  subgraph quinn_side[Quinn side]
    chat[Chat session] -->|anomaly| op_note[ops note]
    hb[Heartbeat] -->|anomaly| op_note
    op_note -->|escalate| op_state[quinn-ops-state.json]
  end

  lox_alert --> tom[Tom]
  op_state --> brief[Heartbeat morning brief]
  brief --> tom

  lox_ir -.->|content signal| daily_notes[brain/ops/notes/]
  op_note -.->|content signal| daily_notes
```

**Lox → Tom**
- Cron failures → `notify-soft-fail` skill → sessions_send to Lox → Lox investigates → `openclaw message send --channel telegram --account lox` to Tom
- Hard failures: cron `failureAlert` (infrastructure level safety net)
- Soft failures: agent-level via `notify-soft-fail`
- Crons **never** message Tom directly — they go through Lox

**Quinn → Tom**
- Ops notes written reflexively in chat or heartbeat (per `memory/feedback_ops_notes_bar.md`)
- Escalations tracked in `quinn-ops-state.json` with severity, attempts, status
- Surface paths: heartbeat morning brief (most), direct Telegram (rare, only when urgent)
- Bar is LOW for notes; bar is HIGH for escalation

**Shared language:** Anything either side produces that could be public content becomes a row in `brain/ops/notes/YYYY-MM-DD.md` and feeds the Content Pipeline (see section 2).

**Key files**
- Lox logs: workspace `docs/infra/lox-daily-YYYY-MM-DD.md`
- Lox runbooks: `~/.openclaw/workspace/infra/runbooks/` (moved out of this repo in PR #583 — see `agents/definitions/README.md` "Where operational runbooks live")
- Lox incident reviews: workspace `docs/infra/incident-reviews/`
- Lox notify: `agents/skills/ops/notify-soft-fail/`
- Quinn ops state: `quinn-ops-state.json` (in workspace root)
- Quinn ops notes: `memory/YYYY-MM-DD.md` (narrative) + `brain/ops/notes/YYYY-MM-DD.md` (content signals)

---

## Doc Tree — Where Things Live

| Location | Purpose | Owner |
|---|---|---|
| `brain/bookmarks/` | Inbound material (X, links, research) | x-bookmark-ingest |
| `brain/reviews/` | Our opinions / analysis on bookmarks | Quinn |
| `brain/tasks/specs/` | Implementation-target docs for feature tasks | Quinn / Rowan |
| `brain/wiki/` | Grounded recall catalog + append-only recall/lint history | Vara |
| `brain/posts/` | Public content (blog, social) | Ivy |
| `brain/ops/notes/` | Daily content signals (feeds weekly review) | Quinn / Lox |
| `brain/content/sindustries-weekly-content/` | Weekly review files for Tom triage | Quinn |
| workspace `infra/runbooks/` | Operational runbooks — the canonical home, indexed by that repo's `infra/RUNBOOKS.md` (see `agents/definitions/README.md` "Where operational runbooks live") | Quinn / Lox |
| workspace `docs/infra/` | Incident reviews, Lox daily logs and setup docs — its legacy `runbooks/` subdirectory is not the runbook home | Quinn / Lox |
| `docs/systems/` (in sindustries repo) | Current system references and operational workflow docs | Quinn |
| `docs/specs/` (in sindustries repo) | Build-against specs and older planning artifacts | Quinn |

**Rule of thumb (from AGENTS.md):**
- raw / inbound idea → `brain/bookmarks/`
- interpretation / opinion → `brain/reviews/`
- build-against plan → `brain/tasks/specs/`
- publishable content → `brain/posts/`
- daily content signal → `brain/ops/notes/`
- weekly review for triage → `brain/content/sindustries-weekly-content/`
- system / workflow reference → `docs/systems/`
- current system / runbook → workspace `infra/runbooks/` (indexed by that repo's `infra/RUNBOOKS.md`)

---

## Agent Roster

| Agent | Role | Writes | State it owns |
|---|---|---|---|
| **Quinn** | Orchestrator + front door | `MEMORY.md`, `AGENTS.md`, daily logs, workflow docs, ops notes | All task state transitions |
| **Rowan** | Developer | Code, PRs | Nothing (reads state, writes code) |
| **Ivy** | Content | Blog posts, public copy, website content edits | Nothing (read-only) |
| **Lox** | Infra + incidents | Runbooks, daily health logs, incident reviews | Incident state, ops alerts |
| **Vara** | Grounded recall | `brain/wiki/index.md`, `brain/wiki/log.md` through the helper | Wiki catalog + lint/query history |

**Critical rule:** Agents (Rowan, Ivy, Lox) **never** change task status, blocked, or completedAt. Only Quinn during heartbeat.

---

## When Something Looks Weird

Quick troubleshooting pointer — find the symptom and check the file.

| Symptom | First place to look |
|---|---|
| Bookmark stuck in a state | `brain/state/bookmark-review-state.json` |
| Spec never written | `brain/state/spec-output.json` last entry + validate step output |
| Task not advancing | `HEARTBEAT.md` + task comments for failed criteria |
| Heartbeat silently broken | `HEARTBEAT.md` + `cron list` |
| PR not appearing | `gh pr list --repo Stoffer-Industries/sindustries` |
| Curation scores stale | `brain/state/bookmark-review-state.json` → check `curation.createdAt` |
| Weekly content review missing | `agents/crons/prompts/sindustries-weekly-content.md` + last entry in `brain/content/sindustries-weekly-content/` |
| Wiki citation looks wrong or missing | `brain/wiki/index.md` + `brain/wiki/log.md` + `agents/workflows/wiki/wiki_catalog.py lint --json` |
| Infra incident | workspace `docs/infra/incident-reviews/` + Lox daily log |
| Lox did not escalate | `agents/skills/ops/notify-soft-fail/SKILL.md` delivery chain |
| Quinn escalation stuck | `quinn-ops-state.json` → check `attempts` and `severity` |

---

## 6. Grounded Recall

Vara owns the markdown-first recall layer over selected workspace knowledge.

- `brain/wiki/index.md` is the sole catalog and citation allowlist.
- `brain/wiki/log.md` is the sole append-only history for ingest, query, and lint events.
- Summary completion, spec validation, and bookmark-spec → task-spec moves update the wiki incrementally through `agents/workflows/wiki/wiki_catalog.py`.
- Recall answers must cite exact indexed paths and must not broaden into uncatalogued `brain/` content or deep external research.
- Daily dead-link lint is isolated in `agents/crons/prompts/vara-deadlink-lint.md`; broken references alert Lox/Quinn but are never auto-deleted.

This keeps personal knowledge recall inside the workspace/OpenClaw boundary rather than introducing a product service or hidden index.

---

## 7. OpenClaw Runtime

OpenClaw is the gateway process that runs all agents. It handles channel routing, session lifecycle, cron scheduling, tool execution, and model calls.

```
Tom's machine
  openclaw gateway (node process)
    ├── Channel adapters (Telegram, Signal)
    ├── Session manager (per-agent conversation contexts)
    ├── Cron scheduler (fires agent sessions on schedule)
    ├── Tool executor (exec, web_fetch, sessions_send, etc.)
    └── Model router (Anthropic / OpenAI)

~/.openclaw/
  openclaw.json      gateway config
  workspace/         Quinn's home (sindustries repo lives here)
  .env               secrets (API keys, tokens)
```

**Session keys:**

| Agent | Session key | Primary channel |
|---|---|---|
| Quinn | `agent:quinn` | Telegram DMs / Sindustries group |
| Rowan | `agent:rowan` | Sindustries infra topic |
| Ivy | `agent:ivy` | Internal only |
| Lox | `agent:lox` | Sindustries infra topic |
| Vara | `agent:vara` | Internal only |

**Channel routing:** Messages arrive via Telegram and are routed to the correct agent based on chat ID and topic ID. Authorized senders are configured in `openclaw.json` under `channels.telegram.allowFrom`. Only Tom's number is allowlisted.

**Brain:** `~/.openclaw/workspace/brain/` is a symlink into iCloud Drive. It holds private data (product specs, state files, ops notes) that must not live in git. Git worktrees for sindustries branches must not materialise a real `brain/` directory — the path must always remain a symlink.

**`.openclaw/` write boundary:** Only Quinn can write to `~/.openclaw/`. When Rowan or another agent needs a gateway config change, they post `[openclaw-needed]` on the task; Quinn applies it during heartbeat and posts `[openclaw-done]`.

### Per-agent GitHub identity

Rowan, Ash, and Ivy share the host shell environment but must author and review
GitHub work as their own accounts. Shell init sources
`~/.openclaw/workspace/agents/<agent>/.gh-shim.sh`, which loads the shared
`agents/lib/gh-with-agent-token.sh` wrapper. The generated snippets do **not**
export `AGENT_ID`: `~/.zshenv` is host-global and sourcing several identity
exports would make the last agent win for every session.

At each `gh` call, the wrapper resolves identity in this order:

1. `GH_SHIM_AGENT` — explicit override for cron or isolated scripts.
2. `OPENCLAW_AGENT_ID` — runtime identity when OpenClaw exposes it directly.
3. The agent segment in per-agent `CODEX_HOME`.
4. `AGENT_ID` — legacy fallback.

For allow-listed agents (`rowan`, `ash`, `ivy`), it removes ambient
`GITHUB_TOKEN`/`GH_TOKEN` from the child environment, selects
`~/.config/gh-<agent>`, and supplies `<AGENT>_GITHUB_TOKEN` as `GH_TOKEN` when
available. Quinn and Lox are intentionally outside the allow-list, preserving
their explicit ambient-token workflow; Lox's **writes** are still identity-gated
by the write gate below. The wrapper is compatible with both bash and zsh and
must not change caller shell options or print function bodies during shell
startup.

**Write identity gate (task `b1d98dc5`).** Before any *write* — for every
agent, allow-listed or not — the wrapper resolves the per-agent profile
`~/.config/gh-<agent>`, asserts that the acting account
(`gh api user --jq .login`) equals that agent's expected login, and **fails
closed**: non-zero exit, no write, when the agent identity cannot be resolved
at all, when the profile is missing, or when the account differs. Reads are
not gated, so read paths are unaffected. Two host facts
make this necessary:

- `env -u GH_TOKEN -u GITHUB_TOKEN gh ...` **without** `GH_CONFIG_DIR` is not a
  safe way to drop an ambient credential. It strips the token and leaves the
  default profile `~/.config/gh` in place, so the write runs as the DEFAULT
  profile's account instead of the agent's own. Measured on PR #1354: authored
  and assigned to `rowanstoffer`, merged as `quinnstoffer` (merge commit
  `d67dcd83`); the default profile's account was `quinnstoffer` at that time
  and resolves to `quinnstoffer` when measured on 2027-01-01 with
  `GH_CONFIG_DIR` unset — wrong for every agent except Quinn either way.
  Which account the default profile holds is beside the point: it is never
  the calling agent's own account.
- An ambient `GH_TOKEN`/`GITHUB_TOKEN` makes `GH_CONFIG_DIR` a **no-op**: `gh`
  prefers the environment token over the selected profile's credential, so the
  profile is never consulted and a "scoped" identity is only a label.
- `gh api <path> --input <file>` **POSTs** with no method flag (measured on
  this host 2027-01-01: `gh api --verbose <path> --input body.json` ->
  `> POST <path> HTTP/1.1`), so the write gate must classify `--input` as a
  write. The gate treats an explicit `--method GET` as a read and a bare
  `gh api <path>` as a read; every other `gh api` shape is a write.

`~/.config/gh-lox` is not provisioned yet (task `f09d9c62`), so Lox's writes
fail closed with that pointer instead of falling back to the default profile.
The merge path has its own second gate:
`agents/skills/dev/pr-process/scripts/assert_merge_identity.py` refuses to
merge when the acting account is not the PR's assignee, even when the
assignee-only role precondition is satisfied. It reads the assignee from
`gh pr view --json assignees` (a LIST - `gh pr view` has no singular
`assignee` field, and asking for one makes gh fail with `Unknown JSON
field: assignee`, which would refuse every merge instead of comparing
accounts) and compares it with `gh api user --jq .login`. It exits 4 and
refuses the merge when either lookup fails.

**Failure modes and checks:**

- `gh auth status` reports `quinnstoffer` in Rowan/Ash/Ivy: verify `CODEX_HOME`
  identifies the current agent and that the matching `*_GITHUB_TOKEN` or
  keyring profile is available.
- Shell startup prints `bad substitution`, `BASH_SOURCE`, or function bodies:
  the installed shared shim is stale; rerun
  `scripts/ops/sync-agent-definitions.sh` from current `main`.
- A cron has no per-agent runtime context: set `GH_SHIM_AGENT=<agent>` before
  sourcing the shared shim. A write attempted with no resolvable agent
  identity is REFUSED (`refusing write: agent identity could not be resolved`)
  rather than attributed to the default profile.
- A write is refused with `refusing write: acting account ... does not match
  the expected account ...`: the profile at `~/.config/gh-<agent>` resolves to
  another account, or the call ran without the per-agent shim. A refusal with
  `per-agent gh profile ... is missing` means the profile is not provisioned —
  fix that, never fall back to `~/.config/gh`. A refusal with `agent identity
  could not be resolved` means the session carried no agent context at all —
  export `GH_SHIM_AGENT=<agent>` (or `OPENCLAW_AGENT_ID`) for that call.

Operational recovery and credential-precedence detail live in
`infra/runbooks/github-ambient-token-override.md`.

### Shared credential resolution for repository-owned `gh` callers

`agents/lib/github_cli.py` owns credential resolution for every repository-owned
caller that shells out to `gh`. `resolve_gh_credentials()` is the single entry
point; callers must not re-derive credential precedence on their own.

It resolves one identity per call and returns a `GhCredentials` value carrying:

- `source` — `env-token`, `keyring`, or `none`.
- `token` — the value the caller injects into the shared wrapper. `None` means
  the wrapper should use the credential at `GH_CONFIG_DIR`.
- `login` — the GitHub login the selected credential authenticated as.
- `reason` — why a fallback happened, or why no credential is available.

**Resolution order.** The `<AGENT>_GITHUB_TOKEN` env token is probed first. If
it authenticates, it is used. If it does not, the resolver falls back to the
keyring credential at `GH_CONFIG_DIR`, and `reason` records `stale-token-fallback`.
A rotated or revoked token therefore stops shadowing a working keyring
credential — the failure mode that used to degrade the agent task queue's PR
projection into an empty result that read as "nothing assigned".

**Identity enforcement.** A credential whose resolved login is not the expected
agent identity is refused rather than used for attribution: `source` becomes
`none` and `reason` becomes `identity-mismatch`. Attribution recorded under
another agent's identity is worse than no attribution.

**Caching.** The resolution is cached per process. The cache key includes a
fingerprint of the token, so a rotated token is re-probed instead of inheriting
the previous verdict. A per-key lock with double-checked locking keeps the
agent task queue's threaded PR-hydration fan-out to one probe per identity per
process.

**Agent task queue envelope.** The queue's JSON envelope exposes
`credentialSource` and `credentialReason`. An empty PR projection is only
meaningful next to those fields: "no open PRs" and "the credential did not
resolve, so the projection is empty" are different states, and the reader must
be able to tell them apart.

**Failure modes and checks:**

- `credentialSource` is `none` in the queue envelope: read `credentialReason`
  first. `identity-mismatch` means the credential belongs to another GitHub
  account; `identity-unprovisioned` means the agent has neither a profile nor
  a token and no probe was attempted; `unknown-identity` means no expected
  GitHub login could be derived, so attribution was refused; `no-valid-credential`
  means neither the env token nor the keyring authenticated; `probe-error`
  means the probe itself failed (network, timeout, or a non-authentication
  error) — check connectivity before rotating anything.
- A probe that times out is reported as `probe-error`, not as a stale token.
  The probe runs through the shared wrapper so ambient credentials cannot make
  a keyring-only check succeed for the wrong identity. Its timeout is shared
  with the GitHub endpoint timeout, so a slow link cannot make the probe fail
  while the endpoint it authorises would have succeeded.
- Probe diagnostics are redacted: the exact token and any token-shaped
  substring — including GitHub Enterprise (`ghe_`) tokens — are replaced
  before the detail reaches a log line.

### Shared subprocess helper

`agents/lib/subprocess_safe.py` is the shared wrapper for bounded-time
subprocess calls. It exposes `safe_run` (blocking `subprocess.run` with a
default timeout) and `safe_popen` (a `Popen` proxy whose `.wait()` is bounded).

The contract that matters to callers:

- **A timeout kills the child.** `safe_popen` starts the child in its own
  session (`start_new_session=True`), so on timeout `wait()` kills the child's
  whole process group and reaps it before re-raising `TimeoutExpired`. The child
  does not survive the parent's exit, and neither do processes the child forked.
- **The exception is unchanged.** `TimeoutExpired` still propagates with the same
  `.cmd`/`.timeout` attributes; only the child's fate changed. Callers own the
  policy (raise, retry, or record-and-skip) as before.
- **A call site that opts out loses the guarantee.** Passing an explicit
  `start_new_session=False` or a custom `preexec_fn` to `safe_popen` breaks the
  process-group-leader assumption, and the helper degrades to a direct-child
  kill — grandchildren survive. `tests/test_runner_cleanup_on_timeout.py` fails
  if a lobster-spawning runner does this.

The three lobster-spawning runners — `agents/workflows/feature-task/run.py`,
`agents/workflows/content-tasks/run.py`, and `agents/workflows/bookmarks/run.py`
— all inherit this cleanup path because the fix lives in the helper rather than
in three duplicated call-site wrappers.

**Config:** `openclaw.json` — edit via `openclaw config set <field> <value>` or direct JSON edit. Restart after changes: `openclaw gateway restart`. Key fields: `agents.defaults.workspace`, `agents.defaults.heartbeat.every`, `channels.telegram.allowFrom`, `crons`.

**Cron jobs:** Defined in `agents/crons/prompts/` as `.md` files. Registered in `openclaw.json`. Run `cron list` to verify. `openclaw gateway status` / `openclaw gateway restart` for health.

---

## 8. Publish Guard — what may enter this public repo

This repo is **public**. On 2026-12-15 a publish path staged `.openclaw/tmp`
(including two depot TLS private keys) and `memory/YYYY-MM-DD.md` into it.
An earlier reading held that the published leaf certificates had already
expired, so the exposure was harmless by accident. **That reading was wrong
by one year and is withdrawn** (task `c62e8f4e`): both leaf certificates
are valid until 2027-12-15 and both published private keys match their leaf
certificates, so the published credential is **live and usable**. The
path-rule control below prevents a recurrence; it does not retire the
credential that is already published.

**The control is `scripts/ops/publish-guard.sh`, not `.gitignore`.**
`.gitignore` is a convention: it does not stop `git add -f`, a programmatic
`git add <path>`, or `git commit -a` of an already-tracked path. The publish
guard resolves the exact set of paths that is about to be published and
**refuses** — offending path named, nothing staged — when any of them is under
`.openclaw/` or `memory/`. Whole trees, no allow-list, fail closed: an
unreadable path set is a refusal, not a pass.

**A path rule cannot see a credential, so the guard also scans CONTENT.**
A private key can be committed under any path, with any name, in any file
type. The guard therefore also refuses a staged file — and a new blob in the
commits about to be pushed — whose content carries a PEM private-key block.
A PEM **certificate** is public material (the depot CA is published next to
its key) and is deliberately not matched.

| Surface | Mode | What it does |
|---|---|---|
| `pre-commit` hook | `--staged` | resolves the staged path set, **drops** the offending paths from the index, refuses the commit |
| `pre-push` hook | `--push` | refuses to push a history that carries those paths, even if the commit was made elsewhere |
| both | both | refuses a staged file / new blob whose **content** carries a PEM private-key block, whatever its path |

**Installing:** `scripts/install-hooks.sh` writes both hooks. It **preserves**
a hook it did not write (moved to `pre-commit.preexisting` and delegated to),
so installing it never removes the workspace repo's
`openclaw-sindustries-main-guard` hook that refuses commits in the
Edge-managed canonical checkout.

**Tests:** `scripts/ops/tests/publish-guard.test.sh` — the contract test. It
also proves the rule is load-bearing: with the refusal removed the suite
fails (see task `b96af03b` AC3, and task `c62e8f4e` AC3 for the content
rule).

**History is not rewritten.** A blob in a public repo stays reachable by SHA,
so the exposure SHA `605305c5d01cf99591e11a243e4fbb471cfd2a38` is not an
ancestor of `main` and cannot be purged by rewriting `main`. This is
prevention at the publish path, not erasure.

---

## See Also

- `docs/systems/bookmark-workflow.md` — bookmark workflow state machine and script map
- `docs/systems/tasks.md` — Tasks API data model, comment tag protocol, dependency system, all three workflows
- `docs/specs/kill-child-on-timeout-subprocess-safe-tech-design.md` — design for the shared helper's cleanup-on-timeout contract
- `infra/runbooks/github-ambient-token-override.md` — per-agent GitHub credential recovery and diagnostics
- `AGENTS.md` — workspace conventions
- `MEMORY.md` — long-term memory (includes guardrails and lessons learned)
- `agents/rowan/SOUL.md` — Rowan's operating contract
- `agents/skills/` — individual skill docs (bookmarks/curate, product/spec-author, ops/tasks-api, content-notes, sindustries-weekly-content-review, ops/notify-soft-fail, growth/prospect-finder)
