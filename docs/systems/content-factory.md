# Content Factory

**Status:** Live  
**Last updated:** 2026-06-04  
**Owner:** Quinn (orchestration) · Ivy (content production) · Tom (approval authority)

---

## What This Is

The content factory is the operating system for keeping the SIndustries website alive. As work happens — experiments ship, systems evolve, lessons land — the factory turns internal progress into public signal without Tom having to manually remember every update.

The core loop:
1. Quinn captures candidate notes during the week as daily ops notes
2. A weekly review is produced from those notes for Tom's triage
3. Tom approves, rejects, or redirects review items
4. Approved items become Tasks API content tasks
5. Ivy picks up content tasks, writes the copy, and opens PRs
6. Quinn and Tom review and merge

Nothing publishes without review. Nothing requires Tom to write copy.

---

## Agents

### Quinn — Orchestrator

- Captures content signals during the week (heartbeat)
- Runs the weekly editorial sweep via the `sindustries-weekly-content` cron prompt
- Posts the weekly review location for Tom's triage
- Creates content tasks in the Tasks API after Tom approves review items
- Reviews and merges Quinn-approval PRs
- Runs the content-task workflow from heartbeat; the wrapper discovers active content tasks and drives each through the Lobster step chain

Quinn normally does not write final website copy. She is the orchestrator, not the author. The `sindustries-copy` skill still allows Quinn to handle one-off content tasks directly when explicitly needed.

### Ivy — Content Agent

- Discovers assigned content tasks via her own heartbeat
- Produces website copy for normal content tasks: card copy, long-form, meta description, title/dek
- Authors both PRs (Tom-approval and Quinn-approval) under her own GitHub identity (`ivystoffer`)
- Monitors PRs for review comments and iterates
- Posts `[ivy-prs]` task comment so the Lobster can detect her work
- Never changes task status — the Lobster owns all state transitions

**Ivy's worktree:** `~/workspaces/ivy/sindustries`  
**GitHub identity:** `GH_CONFIG_DIR=~/.config/gh-ivy gh ...`

#### Ivy's weekly content campaign (Content Scheduler)

For weekly-content tasks (`weekly review` / `weekly content updates` in title), Ivy queues the week's units into the Content Scheduler for Tom's Mission Control approval. The unit shape is decided by Ivy's heartbeat "Decision point" — a candidate is a **thread** only when all five conditions hold (single narrative, order carries meaning, root carries a hook, every reply advances the story, ≥ 2 parts after the concise-copy pass). Threads publish as one aggregate on a single day; standalones publish as independent posts on separate days.

Two scheduler primitives cover the campaign:

- `agents/skills/content/schedule-tweets/SKILL.md` — one standalone tweet → one `single` item.
- `agents/skills/content/schedule-tweet-thread/SKILL.md` — 2–7 ordered parts → one `thread` aggregate item (introduced for task 1016cbff PR C).

The `[ivy-tweets-queued]` traceability comment must tag each entry as `(single)` or `(thread, N parts)` with a one-line purpose per item so Tom can audit the schedule without opening every card. The lobster's `pr_transition` gate (`has_ivy_tweets_queued`) checks only that the comment matches the legacy `^\[ivy-tweets-queued\]\s+theme:\s+\S` regex; the new structured format is enforced by review.

### Tom — Approval Authority

- Provides context, approvals, and redirects during weekly review triage
- Reviews the generated weekly review artifact before content tasks are created
- Approves and merges Tom-approval PRs (strategic copy, stories, first-person voice)

### The Lobster (content-task workflow)

A resumable workflow runner that drives content tasks through their lifecycle. Quinn's heartbeat runs the `content-tasks/run.py` wrapper, which discovers all active content tasks and runs the Lobster step chain for each task.

**Script:** `agents/workflows/content-tasks/content-task.lobster.yaml`  
**Entry point:** `agents/workflows/content-tasks/run.py`

---

## Content Types

### Experiments

Bounded bets and explorations. Website placement: Studio, optionally Signals.

```json
{
  "title": "...",
  "slug": "...",
  "tag": "...",
  "status": "idea | active | paused | shipped | killed",
  "summary": "...",
  "why": "...",
  "successCriteria": "...",
  "currentLearning": [],
  "startedAt": "YYYY-MM-DD",
  "updatedAt": "YYYY-MM-DD",
  "links": [],
  "image": "/brand/studio/<slug>-hero.jpg",
  "visibility": "draft | review | published | archived"
}
```

File: `apps/website/src/content/experiments.json`

### Systems

Repeatable operating assets that compound. Website placement: Systems, optionally Stacks.

```json
{
  "title": "...",
  "slug": "...",
  "tag": "...",
  "status": "designing | building | operating | retired",
  "summary": "...",
  "problem": "...",
  "howItWorks": "...",
  "proof": "...",
  "updatedAt": "YYYY-MM-DD",
  "links": [],
  "image": "/brand/systems/<slug>-hero.jpg",
  "visibility": "draft | review | published | archived"
}
```

File: `apps/website/src/content/systems.json`

### Releases

Things that left the building. Website placement: Ships, optionally Signals.

```json
{
  "title": "...",
  "slug": "...",
  "releasedAt": "YYYY-MM-DD",
  "summary": "...",
  "type": "product | system | content | experiment | infrastructure",
  "links": [],
  "evidence": "...",
  "visibility": "draft | review | published | archived"
}
```

File: `apps/website/src/content/releases.json`

### Stories

Narrative posts: founder notes, lessons, build-in-public reflections. Website placement: Stories.

```json
{
  "title": "...",
  "slug": "...",
  "dek": "...",
  "body": "...",
  "source": "internal | original | x-thread | bookmark-review | project-retro | release-note",
  "topics": [],
  "draftedAt": "YYYY-MM-DD",
  "publishedAt": "YYYY-MM-DD | null",
  "canonicalUrl": "...",
  "displayOrder": 0,
  "visibility": "draft | review | published | archived"
}
```

File: `apps/website/src/content/stories/<slug>.json`

Stories always require Tom approval. First-person voice is fine — stories are written in Tom's voice and routed through the Tom-approval PR. Quotes are welcome.

### Stacks

Tools and operating choices behind the company. Website placement: Stacks.

```json
{
  "name": "...",
  "category": "agent | model | infra | app | workflow | design",
  "summary": "...",
  "whyWeUseIt": "...",
  "status": "core | testing | retired",
  "links": [],
  "updatedAt": "YYYY-MM-DD",
  "visibility": "draft | review | published | archived"
}
```

File: `apps/website/src/content/stacks.json`

---

## Weekly Cycle

### During the week (Quinn heartbeat)

Quinn appends short candidate notes to daily ops note files. One line per signal, with enough context for the weekly cron to understand it without session history.

File location: `brain/ops/notes/YYYY-MM-DD.md`

Format:

```markdown
- [YYYY-MM-DD] **<system or experiment slug>** — <what happened or changed> | why: <why this is content-relevant> | ref: <memory file, brain file, or workspace path relevant to this note>
```

### Weekly cron

1. Cron fires the weekly review prompt
2. Quinn reads the last 7 days of `brain/ops/notes/*.md`
3. Quinn compares the notes against current website content
4. Quinn writes the weekly review with these sections:
   - `Quinn can execute`
   - `Needs Tom approval`
   - `Defer / needs more context`
   - `Reference — Daily notes collected (...)`
5. Quinn posts a short notification with the review file path
6. Tom approves items, redirects them, or provides missing context
7. Approved items become content tasks in the Tasks API

Review file location: `brain/content/sindustries-weekly-content/YYYY-MM-DD.md`

### Content task creation

```bash
python3 tasks_api_client.py create \
  --title "SIndustries weekly content updates — YYYY-MM-DD" \
  --priority high \
  --type content \
  --tags "weekly-review,content-ops" \
  --description "..."
```

Task description format:

```
**Source:** brain/content/sindustries-weekly-content/YYYY-MM-DD.md

**Review window:** YYYY-MM-DD to YYYY-MM-DD

---

## Quinn can execute

- [ ] ADD/EDIT/REMOVE ...

## Needs Tom approval

- [ ] ADD/EDIT/REMOVE ...

## Defer / needs more context

- [ ] ...
```

---

## Content Task Lifecycle

```
open → ready → doing → acceptance → done
```

The `content-tasks/run.py` wrapper discovers active `content` tasks in `open`, `ready`, `doing`, and `acceptance`, then runs the Lobster step chain for each one. A task can pass through multiple consecutive gates in one wrapper run when later criteria are already satisfied.

| Transition | Criteria |
|---|---|
| `open → ready` | Task body has a source `brain/...md` file or URL, plus one or more Tom/Quinn owner headings with checkbox ACs. Lobster assigns the task to Ivy. |
| `ready → doing` | Task is assigned to Ivy and Ivy's current unblocked `doing` content task count is below the capacity limit (default: 1). |
| `doing → acceptance` | Ivy has posted the latest labelled `[ivy-prs]` comment; Lobster records the explicit `tom:` / `quinn:` route, injects each link under the matching owner heading (repairing misplaced links), rejects positional/unlabelled routing, verifies PR CI, verifies each PR body contains exactly the ACs for its routed owner section, and verifies Ivy is the sole assignee with the matching approver as reviewer. |
| `acceptance → done` | All recorded PRs are merged to `main`. Before merge, the current implementation treats `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or any returned inline review comments on an unmerged PR as Ivy revision work and routes that feedback back to Ivy. |

If earlier criteria regress, the Lobster moves the task backwards and posts a comment explaining why. While a task is in `acceptance`, the Lobster can also route PR review feedback back to Ivy by posting a task comment.

**Workflow invocation (Quinn heartbeat):**

```bash
TASKS_API_BASE_URL=http://localhost:4001/api/v1 python3 \
  /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/workflows/content-tasks/run.py --json
```

---

## Ivy's PR Workflow

### Discovery

Each heartbeat, Ivy queries Tasks API by assignee/status:

```
assignee=Ivy AND status=doing
assignee=Ivy AND status=acceptance
assignee=Ivy AND blocked=true
```

Ivy's workflow is scoped to content tasks; the current CLI query does not expose a `taskType` filter, so Ivy filters by task type after reading the returned tasks. For each `doing` content task, Ivy checks if `[ivy-prs]` has already been posted. If not, she proceeds to produce content and open PRs. For each `acceptance` task, she monitors linked PRs for review feedback and updates the same branches. Blocked tasks are escalated to Quinn rather than resolved directly by Ivy.

### PR naming

- Quinn-approval PR: `content/YYYY-MM-DD-<short-slug>-quinn`
- Tom-approval PR: `content/YYYY-MM-DD-<short-slug>-tom`

Both target `main`. Always branch from `main`.

### PR description

Every PR must:
- Copy all ACs from the task body under the relevant owner heading
- Mark ACs as `- [x]` when completed in the PR
- Include the task ID for traceability
- Use the `content-task` label

### Signalling completion

Immediately after opening PRs, Ivy posts a task comment:

```
[ivy-prs] tom: <url>, quinn: <url>
```

If both PRs exist, keep the order `tom` then `quinn`. If only one PR was opened, include just that labelled URL.

The Lobster parses the latest labelled `[ivy-prs]` comment on the next pass, records the explicit owner-to-PR mapping in Lobster state, injects links into the matching task-description owner sections, and advances the task to `acceptance` only when routing, PR metadata, CI, and exact per-owner AC coverage all pass. It never infers routing from URL order.

### Review iteration

While in `acceptance`, Ivy monitors for review comments and pushes new commits to the same branch. Never opens a new PR to address review feedback.

---

## Approval Rules

### Quinn can approve and merge

- Typo fixes
- Factual metadata updates (dates, links, status changes)
- Stack list additions or updates
- Release entries for already-public completed work
- `currentLearning` additions backed by task/release evidence
- Experiment status changes (`active → paused/shipped`) with evidence

### Tom must approve and merge

- Blog and story posts (all stories go to Tom regardless)
- Public strategic claims
- Copy in Tom's first-person voice
- Pricing, revenue, customer, or investment claims
- Anything referring to Tom's employer or family
- Anything that could look like a public commitment

---

## Copy Principles

Non-negotiable for all content:

1. **Specific beats clever.** Numbers and facts over adjectives.
2. **Proof beats promise.** Link evidence. If there's no evidence, say so.
3. **No fake certainty.** Never write "proven" or "best-in-class" without data.
4. **No startup theater.** No "disrupting", "revolutionising", "game-changing".
5. **No private context.** No inMusic, family, salary, or anything not already public.
6. **No implementation detail.** Don't expose internal paths, port numbers, or infrastructure names. Agent names (Ivy, Quinn, Rowan) are fine — they add personality.

For stories specifically: first-person voice is fine and encouraged. Quotes are welcome. All stories route through Tom-approval PRs before publishing.

---

## Images

Experiments and systems require an image. Use the `sindustries-hero-image` skill to generate:

```
agents/skills/content/sindustries-hero-image/SKILL.md
```

Save to:
- Systems: `apps/website/public/brand/systems/<slug>-hero.jpg` or `.png`
- Experiments: `apps/website/public/brand/studio/<slug>-hero.jpg` or `.png`

A PR with an `image` field pointing to a non-existent file will fail CI.

---

## Privacy and Safety Rules

Before any content moves to review:

- No secrets, keys, tokens, private URLs, or internal hostnames
- No private family details
- No private employer details
- No confidential third-party information
- No claims about customers or revenue unless approved
- No screenshots containing private chats, calendars, tasks, or logs
- No accidental impersonation of Tom

---

## Stale Content

The weekly content review cron flags experiments and systems with `updatedAt` older than 30 days as potentially stale. These appear in the weekly review as candidate updates, not automatic changes.

---

## Weekly Roll-Up Safety

The weekly content review ends with a workspace roll-up commit. Two rules govern it, and both exist because a checkout-back in the shared workspace checkout destroys shared runtime state on a schedule:

1. **The roll-up never leaves `~/.openclaw/workspace` on a branch and never checks out.** Staging the shared working tree with `git add --all` puts untracked runtime files — `memory/YYYY-MM-DD.md` and its `.bak` backups — onto the roll-up branch. A `git checkout main` afterwards deletes every path the branch tracks that main lacks, which is exactly those files. The roll-up therefore stages through an isolated index (`GIT_INDEX_FILE`) and builds its commit with `git commit-tree`; the shared checkout's HEAD, index and working tree are never touched.
2. **The daily memory note is appended, never overwritten.** The cron's summary line goes in with `>>`. A whole-file write replaces the note and loses the day's append-only history.
3. **The roll-up stages in two tiers and then verifies the staged set.** `git add --all` swept every untracked path in the shared tree, so scratch scripts, binary tarballs and `.bak` copies landed in the roll-up commit (live payload: workspace#124, 826 changed files). The roll-up now stages in two tiers: **tracked content** (`git add -u` over the whole tree, minus the junk rules) so every tracked file's change is carried, and **new content** (only new files under the intended content trees — docs, root and per-agent memory notes, skills, runbooks, tracked app/service content) so untracked scratch is never swept in. The scratch shapes (`*.bak*`, `*.tar*`, `*.tgz`, `*.zip`, `*.gz`, `*.err`, `*.out`, `*.patch`, `*.png`, `*.jpg`, `.DS_Store`, `node_modules`, `.gh-shim.sh`, `.worktree-dirty-backup/**`, `media/inbound/**`) and the named agent scratch files are excluded from both tiers. The staged set is then inspected: a binary blob or a backup artifact that still reached it fails the run and names the path.
4. **The roll-up proves its coverage, and it never stages a deletion it cannot justify.** A tracked file that changed and fell outside the intake used to be omitted *silently* — no error, no failed run, no line in the output (PR #1362 review: 126 tracked content files, including every agent's `MEMORY.md`). The roll-up now compares the staged set against the tracked-and-changed set and fails the run, naming any path that is neither staged nor matched by a named exclusion. It also restores any staged deletion whose path this checkout's own `HEAD` does not track: the workspace checkout is fast-forwarded by a separate job and can trail `origin/main` by hundreds of commits, so a file that has not arrived yet is not a deletion (measured: 1,445 bogus deletions against base `91a37733`). The roll-up also builds on the remote branch ref, so a stale local tip left by an earlier run cannot turn a same-date re-run into a non-fast-forward push.

**A roll-up run must never commit scratch, and must never silently drop content.** `agents/skills/content/sindustries-weekly-content-review/scripts/verify_rollup_staging_scope.sh` proves the staging scope on throwaway workspaces: the intended content is staged, the #124 payload shapes stay unstaged, a staged binary fails the run with the offending path named, the base is the remote ref rather than a stale local tip, and tracked content that falls outside the old allow-list still rolls up while a tracked junk file is refused by name. Keep it green.

**A roll-up run must never delete a shared runtime file.** `agents/skills/content/sindustries-weekly-content-review/scripts/verify_rollup_preserves_memory.sh` proves this against the live workspace: it reproduces the old deletion in a throwaway linked worktree, then checks that the new path leaves HEAD on `main`, keeps `memory/YYYY-MM-DD.md` and every `.bak` intact, and appends rather than overwrites. Keep it green. The mechanism leg skips (rather than fails) once its precondition is gone — a reconciled local `main` or a cleaned-up roll-up branch — because "the bug is fixed" is not a regression; the fix legs must still pass.

---

## Key File Locations

| What | Where |
|---|---|
| Content files | `apps/website/src/content/` |
| Content notes skill | `agents/skills/content-notes/SKILL.md` |
| Content authoring skill | `agents/skills/content/sindustries-copy/SKILL.md` |
| Weekly content review skill | `agents/skills/content/sindustries-weekly-content-review/SKILL.md` |
| Weekly roll-up script | `agents/skills/content/sindustries-weekly-content-review/scripts/rollup_workspace.sh` |
| Roll-up safety check | `agents/skills/content/sindustries-weekly-content-review/scripts/verify_rollup_preserves_memory.sh` |
| Lobster YAML | `agents/workflows/content-tasks/content-task.lobster.yaml` |
| Lobster entry point | `agents/workflows/content-tasks/run.py` |
| Transition scripts | `agents/workflows/content-tasks/scripts/` |
| Hero image skill | `agents/skills/content/sindustries-hero-image/SKILL.md` |
| Ivy agent docs | `workspace: agents/ivy/` |
| Daily ops notes | `workspace: brain/ops/notes/YYYY-MM-DD.md` |
| Weekly review files | `workspace: brain/content/sindustries-weekly-content/YYYY-MM-DD.md` |

---

## Known Gaps

- Story files are loaded and rendered, but story JSON is not schema-validated in `apps/website/src/content/index.js` yet.
- `canonicalUrl` is optional for stories and populated only when there is an external canonical source.
- Content authoring skill field mapping table shows minimum fields only; Ivy should refer to the JSON schema examples in this doc for the full field list.
- The `sindustries-copy` skill is stricter than this spec in one place: it routes release entries as `medium` risk/Tom approval, while the website content contribution guide and this spec allow Quinn to approve low-risk release entries for already-completed public work.
- Some supporting docs still have stale wording or paths: Ivy workspace docs point at older source/spec paths (`brain/reviews/...` or `brain/specs/...`), and the content-notes skill summary says the weekly cron creates tasks even though the current weekly-review skill only writes the review file. This `content-factory` spec should become the canonical reference going forward.
