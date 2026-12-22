---
status: approved
task_id: 89e43146-0b2b-477f-84ea-3f537067a43f
product_spec: n/a
shipped_pr: 1299
shipped_date: 2026-12-22
---

# Tech design — an explicit research action rule, and an `UNCLASSIFIED` branch

**Status:** approved — Quinn granted the `tech_design` approval on task `89e43146` (approval row `19b2345c`) at 2026-12-22T06:44:54Z; implementation landed in the same PR as this document.

| | |
|---|---|
| Task | `89e43146` — Give the task queue an explicit research action rule and an `UNCLASSIFIED` branch so unowned task types are visibly unowned |
| Repo | `Stoffer-Industries/sindustries` |
| Service | none — a read-only client script plus docs (no API, DB, or deploy surface in the core slice) |
| Branch | `task-89e43146-research-action-rule` |
| Worktree | `/Volumes/WD1/worktrees/rowan/task-89e43146-research-action-rule` |
| Base | `origin/main` @ `71fed2de` |
| `.openclaw` changes | none — no agent, workflow, cron or skill behaviour changes; the fix is inside the sindustries repo |

## 1. Problem

`agents/skills/ops/tasks-api/scripts/agent_task_queue.py` has **zero** occurrences of `research`
and **zero** occurrences of `UNCLASSIFIED`. Its classifier has no branch for
`taskType=research`, so every research task falls through to the terminal branch:

```python
return "WAITING_EXTERNAL", f"task state {status or 'unknown'} has no agent action rule"
```

The consequence: research tasks are **invisible**. They are never `ACTIONABLE`, never
surfaced, never closable by the queue, and — because `WAITING_EXTERNAL` is the vocabulary
for "waiting on someone else" — indistinguishable from a genuine external wait.

Measured live on 2026-12-22 (not carried forward):

- `GET /tasks?taskType=research` returns **25** research tasks; **15** are still active
  (`open`), **10** are `done`.
- Of the 15 active ones: **10** are assigned to Quinn (9 `Quinn` + 1 `quinn` — the task
  description's list of ten IDs matches exactly), **1** to Lox, **4** have no assignee.
- **0 of the 15** active research tasks carry a closing comment. They have been read and
  re-read every pass for days and can be closed by none of them.
- Rowan's own queue is unaffected today: all **66** of its tasks are `code`/`feature`
  (7 `open`/ACTIONABLE, 28 `ready`, 23 `feature`/`open`, the rest `acceptance`/`doing`).
  The blast radius of this change on Rowan's own queue is **zero**.

## 2. What the source actually says (read, not assumed)

`agents/skills/ops/tasks-api/scripts/agent_task_queue.py` (1949 lines, `origin/main` @ `71fed2de`):

- `IMPLEMENTATION_TYPES = {"feature", "code"}` (line 63) — the only types with rules.
- `ACTIVE_STATUSES = ("open", "ready", "doing", "acceptance")` (line 67).
- Comment markers: `DELIVERY_TAGS` (68), `TECH_DESIGN_TAG = "[tech-design]"` (69),
  `TECH_DESIGN_WAIVER_TAG` (70), `PROGRESS_TAGS` (71).
- `classify_task()` (604) evaluates, in order: outstanding workflow handoff → `dependencyBlocked`
  → `blocked` → `open`+implementation type → `ready`+implementation type → `doing`+implementation type
  → `acceptance` (all types) → `status in {"ready","doing"}` (all types, line 704) → terminal
  fall-through (line 706).
- `build_queue()` (720) sorts by `order = {"ACTIONABLE": 0, "WAITING_EXTERNAL": 1,
  "DEPENDENCY_BLOCKED": 2, "BLOCKED": 3}` (757) and returns `actionableCount` + `items`.
- `build_unified_queue()` (1638) computes `actionable = classification == "ACTIONABLE"`;
  `build_work_queue()` (1707) returns the JSON payload (`queue`, `topCandidate`, `tasks`,
  `actionableTaskCount`, the GitHub buckets, `attentionOwner`, `workflowGateOwner`).
- `print_human()` (1749) prints `actionableCount` and one line per item.

Facts about research tasks, from the API and the repo:

- `taskType` is one of `content | code | research | feature` (`services/tasks-api/src/routes/tasks/_constants.ts:11`).
- `research` requires **no** approvals (`docs/systems/tasks.md:457`, `research: []`), so a
  research task has no tech-design gate, no QA gate and no lobster workflow. It is not
  dispatched by any workflow: `docs/systems/tasks.md:1054` — *"investigation with no
  implementation PR yet — use `research`"*.
- **A closing convention already exists in the live data but is documented nowhere.**
  Task `db74f2ed` (research, assignee Rowan, now `done`) was closed with a task comment
  whose first line is `[research-verdict] W44 F2/F3 research complete — AC1, AC2, AC3, AC4
  answered.` naming the deliverable (`brain/research/akahu-sync-completeness-and-deadlines.md`)
  and the ACs it answered. `git grep research-verdict` across the repo returns **nothing** —
  the convention lives only in that one comment.
- `docs/systems/tasks.md` is the task-shaped source of truth; `docs/systems/agent-incidents.md`
  documents the **incident** queue (`reportable`/`actionable`/`monitored`, `UNVERIFIED`), not
  the task queue's classifier.

### 2.1 Consumers of the classification vocabulary (grepped, not assumed)

`git grep -n "classification"` across `*.py *.rs *.ts *.mjs *.js` outside the queue script
returns **only** the unrelated bookmark-spec `classification` domain
(`agents/workflows/bookmarks/classification_schema.py`) and `agents/workflows/bookmarks/scripts/common.py:759`.
No other script, workflow, or agent definition branches on the task queue's
`classification` value. **Adding a fifth classification value breaks no downstream switch.**
The two places that must learn the new value are the queue script itself and its own tests.

## 3. Design

Two changes, one file, one PR. **One rule, one owner** — the rule lives in
`agent_task_queue.py` only; no second copy of the research rule is introduced anywhere
(including the incident queue, which is a different domain).

### 3.1 The research action rule (AC1)

One rule, covering **every** research status, placed before the `acceptance` branch and
before the type-blind `status in {"ready","doing"}` catch-all:

```python
if task_type == RESEARCH_TYPE:
    if facts["hasResearchVerdict"]:
        return "ACTIONABLE", "research verdict is posted; close the task by setting status to done"
    return (
        "ACTIONABLE",
        "research task has no [research-verdict] comment: produce the deliverable named in "
        "the task description (research convention: brain/research/<slug>.md), post a "
        "[research-verdict] comment naming the deliverable and the ACs answered, then set "
        "status to done",
    )
```

Why it must cover every status, not just `open`:

- a research task in `ready`/`doing` currently hits the **type-blind** branch at line 704
  and is classified `ACTIONABLE` with the reason *"research task is in ready"* — actionable
  but with **no closing action named**. That is the same defect as the `open` case, in a
  different branch, and it would survive a fix that only patched the terminal fall-through;
- a research task in `acceptance` hits the `acceptance` branch and gets *"verify review, QA,
  and post-merge state"* — mechanics (a delivery PR, a QA approval, a post-merge sweep)
  that do not exist for a research task.

Why `ACTIONABLE` and not a new classification: the reason string carries the closing
action, so the queue routes the task and the heartbeat can close it. The task's AC1
forbids classifying a research task as `ACTIONABLE` *merely to make it visible* — this
rule is the opposite: it is `ACTIONABLE` **because it names what to produce, where to post
it, and how to close it**. The classification carries the instruction, so the classification
is earned.

The verdict marker is **formalised**, not invented: `RESEARCH_VERDICT_TAG = "[research-verdict]"`
joins `TECH_DESIGN_TAG` and `DELIVERY_TAGS` in the same constants block, and the fact is
derived through the existing `_comment_facts` funnel so every reader keeps one shape:

- `_facts_from_texts` → `_has_prefix(texts, (RESEARCH_VERDICT_TAG,))` — detail-hydrated tasks;
- `_facts_from_projection` → `bool(projection.get("hasResearchVerdict"))` — compact-projection
  tasks, where the server does not yet ship the fact, so this is `False` today;
- `_legacy_projection_texts` → unchanged; it rebuilds texts and routes through
  `_facts_from_texts`, so the key is present and `False`.

**Known limitation, stated rather than hidden:** with the compact projection (the production
path, `TASKS_QUEUE_PROJECTION=1`) the queue cannot see a verdict that was already posted,
so a research task whose verdict is in still reads as "no verdict". The agent that picks the
task up reads the task's comment thread anyway and finds the verdict, so the outcome is
correct — but the *reason* is stale. Two ways out, offered as an open question (§6, Q2):
ship the `hasResearchVerdict` projection fact from `services/tasks-api` (a second, separable
slice), or accept the verdict-independent reason.

### 3.2 The `UNCLASSIFIED` branch (AC2)

The terminal fall-through stops being "no rule → pretend it is an external wait" and
becomes "no rule → say so":

```python
return "UNCLASSIFIED", f"task type '{task_type or 'none'}' has no action rule in the task queue (task state {status})"
```

`UNCLASSIFIED` is **never actionable** — `build_unified_queue` computes
`actionable = classification == "ACTIONABLE"`, so an `UNCLASSIFIED` task can never become a
`topCandidate` and can never pull an agent into work that has no rule. It sorts **last**
(`order` gains `"UNCLASSIFIED": 4`), leaving the relative order of the four existing
classifications untouched.

Population it covers today (measured, page 1 of 200 live tasks):

- **9** `open` research tasks (Quinn's) + **1** Lox + **4** unassigned;
- **1** `open` task with `taskType: null`;
- `content` tasks: **8** exist; whether they fall here is an open question (§6, Q1) — content
  tasks are owned by the **content-task lobster** (`agents/workflows/content-tasks/`), a
  different lane, so "unowned" is not literally true for them.

Visibility in the structured output — the AC says *"`counts` and the actionable/monitored
lists"*. The task queue's JSON has **no** `counts` object and **no** actionable/monitored
split (those belong to the incident queue's `build_queue`), so the design adds the missing
surface rather than pretending it exists:

- `classificationCounts` — `{classification: count}` over every classification, in the payload
  next to `actionableCount`;
- `unclassifiedCount` and an `unclassified` list (`id`, `title`, `status`, `taskType`,
  `reason`) so an unowned task type is *visibly unowned* and not merely countable;
- every item in the flat `tasks` list already carries its `classification`, so the
  `UNCLASSIFIED` items are visible there too;
- `print_human()` gains a line for the `UNCLASSIFIED` count and the items.

### 3.3 What this change deliberately does NOT do

- **No weighting or ordering change.** `e547c3ed` ("weight in-progress tasks ahead of
  open/ready") also touches this file. This change adds one key to the `order` map and one
  branch to the classifier; it does not touch `sort_key`, `TASK_PRIORITY_ORDER`,
  `TASK_STATUS_STAGE_ORDER` or `QUEUE_KIND_ORDER`. The two changes stay separable.
- **No change to `IMPLEMENTATION_TYPES`.** Research is not an implementation type: it has no
  delivery PR, no tech-design gate and no QA gate.
- **No change to the incident queue** (`agents/lib/incident_queue.py`) — a different domain,
  a different vocabulary, a different owner.
- **No change to the Tasks API** in the core slice (see §6, Q2 for the optional follow-up).

## 4. Implementation plan

Slice 1 — one PR, one branch (the branch above), draft → ready-for-review:

1. `agents/skills/ops/tasks-api/scripts/agent_task_queue.py`
   - `RESEARCH_TYPE = "research"` and `RESEARCH_VERDICT_TAG = "[research-verdict]"` in the
     constants block next to `TECH_DESIGN_TAG` / `DELIVERY_TAGS`.
   - `hasResearchVerdict` added to `_facts_from_texts` and `_facts_from_projection` (uniform
     fact shape across all three producers).
   - the research rule in `classify_task()`, before the `acceptance` branch.
   - the terminal fall-through → `UNCLASSIFIED`.
   - `build_queue()`: `order` gains `"UNCLASSIFIED": 4`; returns `classificationCounts`.
   - `build_work_queue()`: payload gains `classificationCounts`, `unclassifiedCount`,
     `unclassified`.
   - `print_human()`: the `UNCLASSIFIED` line.
2. `agents/skills/ops/tasks-api/scripts/test_agent_task_queue.py` — the tests in §5.
   (CI discovers this directory: `.github/workflows/ci.yml:136`
   `python -m unittest discover -s agents/skills/ops/tasks-api/scripts -p 'test_*.py'`.)
3. `agents/skills/ops/tasks-api/SKILL.md` — the research action rule, the `[research-verdict]`
   marker, the `UNCLASSIFIED` classification (AC5).
4. `docs/systems/tasks.md` — the same, in the task-shaped source of truth: what a research
   task must produce, where to post it, and how it closes (AC5).

Slice 2 (separate, only if Quinn wants the precision — §6, Q2): `services/tasks-api` ships
`hasResearchVerdict` in the bounded summary projection, mirroring how it already ships
`hasTechDesign` / `hasTechDesignWaiver` / `hasDeliveryMarker`. Additive; no migration.

## 5. Test plan and AC verification matrix

> The matrix lives **in this document only**. It must not be copied into the PR body **while
> the code has not landed**: the lobster reads AC checkboxes in a merged PR body as "covered by
> implementation", and these ACs are not covered until the code lands.
>
> Once the implementation lands in that same PR, the PR body carries the task's AC list with
> evidence annotations — a different artifact from this matrix: no Verification/Layer columns,
> no mapping prose, only the verbatim AC text and its evidence. That list is what the
> `doing` → `acceptance` gate reads (`docs/systems/tasks.md`, "AC text check (doing →
> acceptance, pre-merge)"), so it cannot be dropped from an implementation PR body: without it
> the gate reports "AC1 missing from open PR #1299" and the task cannot leave `doing`. The rule
> in this section is about the matrix, and about a design-only PR body — not about the gate's
> AC list in the PR that ships the code.

| AC | Verification | Layer |
|---|---|---|
| **AC1** — explicit research action rule, reason names the closing action, not `WAITING_EXTERNAL` | `test_open_research_task_is_actionable_with_the_closing_action`: `classify_task(task(taskType="research", status="open"))` → `ACTIONABLE`; reason contains `[research-verdict]` and `done`; not `WAITING_EXTERNAL`. Plus `test_research_task_in_doing_still_carries_the_closing_action` (guards the type-blind branch at line 704) and `test_research_task_with_a_verdict_is_actionable_to_close`. | unit (`agents/skills/ops/tasks-api/scripts/test_agent_task_queue.py`) |
| **AC2** — distinct `UNCLASSIFIED` classification, visible in the structured output | `test_unknown_task_type_is_unclassified_not_waiting_external`: `task(taskType="spec", status="open")` → `UNCLASSIFIED` (not `WAITING_EXTERNAL`). Plus `test_unclassified_appears_in_the_queue_counts_and_output`: `build_queue(...)` → `classificationCounts["UNCLASSIFIED"] == 1`, `unclassified` contains the task id, and the `build_work_queue(...)` payload carries both. Plus a `print_human` assertion that the `UNCLASSIFIED` line is printed. | unit |
| **AC3** — one regression test covering both halves, failing against the pre-fix script | The two tests above in one class (`ResearchActionRuleAndUnclassifiedTests`). **Pre-fix proof (a verification step, not a claim):** copy `origin/main`'s `agent_task_queue.py` into a temp dir, point the test module at it, and show the new tests fail against it — recorded in the PR body as the before-state. | unit + pre-fix diff |
| **AC4** — live end-to-end proof | Before: `TASKS_QUEUE_PROJECTION=1 python3 agents/skills/ops/tasks-api/scripts/agent_task_queue.py --assignee Quinn --json` → the ten IDs (`bb6138c9`, `97d417a9`, `4ed6d681`, `452090c4`, `9ce21f32`, `f9b85112`, `244641c6`, `1b039ae4`, `bea37daa`, `1b4c386d`) are `WAITING_EXTERNAL` with reason *"task state open has no agent action rule"*. After: the same ten are classified by the research rule with the closing action in the reason, and `taskProjectionOmissionCount` stays **0**. The before-state table goes in the PR body. | live service |
| **AC5** — the rule and the branch are documented | `test_skill_and_system_docs_document_the_research_rule_and_unclassified`: assert `agents/skills/ops/tasks-api/SKILL.md` and `docs/systems/tasks.md` each contain the research action rule, the `[research-verdict]` marker and `UNCLASSIFIED`. | doc-contract (unit) |

E2E: not applicable. No user-visible or app-flow behaviour changes — the queue's output is a
machine contract consumed by agents, and the unit + live-service layers above cover it
directly.

## 6. Open questions for Quinn

**Q1 — does `UNCLASSIFIED` cover `content` and `taskType: null` tasks?**
Content tasks are owned by the content-task lobster (a different lane), so "unowned" is not
literally true for them; untyped tasks are genuinely unowned but are rare (1 in the first
200 live tasks). *Proposal:* `UNCLASSIFIED` covers every task type with no rule **except**
`content`, which keeps `WAITING_EXTERNAL` with a distinct reason naming its owning lane
("handled by the content-task lobster; not a task-queue action"). The alternative — one
`UNCLASSIFIED` bucket for everything with no rule — is simpler but paints owned content work
as unowned.

**Q2 — should the verdict-posted state be visible to the queue (a server change)?**
The precise reason ("the verdict is in; close it") needs the compact projection to carry
`hasResearchVerdict`, i.e. an additive `services/tasks-api` change plus a deploy. *Proposal:*
ship the core client-only (no deploy, no service risk) and file the projection fact as a
separate follow-up task; the agent reads the comment thread either way, so the outcome is
correct without it. If you want the precision now, slice 2 lands in the same PR and the
deploy becomes a precondition of AC4.

**Q3 — what exactly closes a research task?**
The reason says "set status to done". Does the API allow `open → done` for a research task,
or must it walk `open → ready → doing → acceptance → done`? `research: []` means no approval
gate blocks the move, and the API's own integration test moves a research task `open → doing`
directly, but the full ladder has not been observed for a research task. *Proposal:* the
implementation verifies the path with one live PATCH on a research task in the agent's own
scope and pins the observed path in the reason string + a test; if the ladder is required,
the reason names the ladder steps instead. (This is the only question that changes the reason
text, so it is worth answering before the code lands.)

**Q4 — whose research tasks does this unblock, and does Quinn want the load?**
The fix makes 10 Quinn research tasks `ACTIONABLE` where they were invisible. Quinn's
`topCandidate` will change, and her open-ops unit will pick up research tasks it currently
re-reads without being able to close. *Proposal:* proceed — visibility is the point of the
task — and confirm Quinn is ready to own 10 newly-actionable tasks.

**Q5 — the four unassigned research tasks stay invisible.**
`fetch_agent_tasks(agent)` filters by assignee, so an unassigned research task appears in
nobody's queue and `UNCLASSIFIED` will not surface it either. Surfacing unassigned work needs
a board-level read, which is outside this task's scope. *Proposal:* out of scope; note it for
a follow-up so the gap is on record rather than assumed solved.

## 7. Risks, hazards, rollback

- **Another agent's queue changes shape.** Quinn's queue gains 10 `ACTIONABLE` tasks and a
  new `UNCLASSIFIED` count; her `topCandidate` may change. This is the intent of the task,
  and it is the reason §6/Q4 exists.
- **A stale reason on the projection path** (§3.1): a research task whose verdict is posted
  still reads as "no verdict" until the server ships the fact. Worst case: an agent re-reads
  a task it has already finished and closes it. No data loss, no duplicate work.
  **Resolved on the client side (PR #1299 review, finding 2):** the projection path cannot see
  a posted verdict, so the reason now covers both states ("if a [research-verdict] comment is
  posted, close it by setting status to done; otherwise …") instead of asserting a verdict is
  missing. The fact itself still needs the server change (slice 2, §6/Q2 — follow-up task
  `b1316ee5-3645-4171-a10d-a4592402ec00`), which would make the reason precise again.
- **Unassigned research tasks remain invisible** (§6/Q5).
- **Rollback:** revert the commit. There is no migration, no persisted state, and no server
  change in the core slice; the queue returns to today's behaviour (research → `WAITING_EXTERNAL`).
  If slice 2 ships, reverting the client alone leaves an unused projection field — harmless
  and additive.
- **Coordination:** `e547c3ed` touches the same file. This change does not alter weighting
  or ordering (§3.3), so the two can merge in either order; if both land in the same week,
  the merge should take the other branch first and rebase.

## 8. Out of scope

- The Tasks API's projection facts (slice 2, §6/Q2).
- Any change to the incident queue's vocabulary.
- Surfacing unassigned research tasks to a lane (§6/Q5).
- The queue's weighting/ordering behaviour (`e547c3ed`).

## 9. Review outcome (PR #1299)

Quinn reviewed PR #1299 on 2026-12-22 (07:53Z) and requested changes — two findings, both
MEDIUM, and *"not a rework"*.

**Finding 1 — the AC matrix is in the PR body.** Quinn read §5's note as forbidding the AC
list in any PR body and asked for the `## Acceptance Criteria` block to be dropped.

*Accepted in spirit, resolved by scoping.* The §5 note now says what it means: the matrix
must not be copied into a PR body **while the code has not landed**. The PR body's AC list is
not the matrix — it is the gate's machine-readable AC list, without the Verification/Layer
columns — and `docs/systems/tasks.md` ("AC text check (doing → acceptance, pre-merge)") makes
that list a precondition for the `doing` → `acceptance` transition: without it the gate
reports "AC1 missing from open PR #1299" and the task stays in `doing`; the post-merge check
reverts it with the `uncovered_acs` fingerprint. So the block stays, and the design doc, the
system doc and the PR body now say the same thing. Reverting this decision is one edit to the
PR body, and it re-blocks the delivery gate.

**Finding 2 — `hasResearchVerdict` is always False on the compact-projection path.** Correct:
the server does not ship the fact, so the projection path could not see a posted verdict and
the reason asserted a false absence — naming work that was already done on exactly the tasks
that were ready to close. Quinn's option (b) — make the reason cover both states — is
implemented: `hasResearchVerdict` is tri-state (`True` / `False` / `None`, where `None` means
"this path cannot see the thread"), and the research rule's reason on a blind path reads "if
a [research-verdict] comment is posted, close it by setting status to done; otherwise produce
the deliverable, post a [research-verdict] comment …, then set status to done". The detail
route stays precise; the projection path stops asserting an absence it never checked. Four
new tests cover the three paths, and the projection stops hedging automatically once the
server ships the fact (follow-up task `b1316ee5-3645-4171-a10d-a4592402ec00`).
