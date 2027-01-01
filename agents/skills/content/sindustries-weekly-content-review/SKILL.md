---
name: sindustries-weekly-content-review
description: "Create the SIndustries weekly content review from ops notes, memory, and current website content."
---

# SIndustries Weekly Content Review

Quinn's native workflow for the SIndustries weekly content review. Compares recent daily ops notes against live website content, then proposes specific content changes for Tom's triage.

**Do not create Tasks API tasks.** Tasks are only created after Tom approves the review.

---

## Overview

The goal is not to classify notes. It is to:
1. Read current website content to understand what is already published
2. Read the last 7 days of daily notes to understand what has happened
3. Identify specific content items (experiments, systems, stacks, releases, stories) that should be **added**, **edited**, or **removed** given the notes
4. Write a review file for Tom's triage — brief, actionable, opinionated
5. Post a short notification that the file is ready

---

## Step 1 — Determine review date and window

Use today's date as the review date (`REVIEW_DATE`). The note window is `REVIEW_DATE - 6 days` through `REVIEW_DATE` inclusive (7-day rolling window).

---

## Step 2 — Collect safe daily notes and memory

**Ops notes** — read from:
```
/Users/quinnstoffer/.openclaw/workspace/brain/ops/notes/YYYY-MM-DD.md
```
Collect files whose stem falls within the 7-day window. Copy the raw bullet lines as-is.

**Memory files** — also read from:
```
/Users/quinnstoffer/.openclaw/workspace/memory/YYYY-MM-DD*.md
```
Collect memory files whose stem starts with a date in the 7-day window. Read them for narrative context — what was being worked on, what broke, what shipped, what the arc of the week looked like. Do not copy memory lines verbatim into the review; synthesise them at a high level (e.g. "struggled with approval routing reliability before landing the fix", not the raw debug logs). Memory adds colour to the ops notes; ops notes remain the primary signal.

**Safety rule:** Skip any file whose name or content contains markers like `sindustries weekly content review`, `needs approval from tom`, `review queue`. These are generated output, not input.

---

## Step 3 — Read current website content

The SIndustries website content lives at:
```
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/apps/website/src/content/
```

Read each of these files in full:
- `experiments.json` — Studio experiments (title, slug, status, summary, currentLearning, updatedAt)
- `systems.json` — Operating systems (title, slug, status, summary, proof, updatedAt)
- `stacks.json` — Technology stacks (name, category, status, summary, updatedAt)
- `releases.json` — Shipped releases (title, slug, releasedAt, summary, type)
- `stories/*.json` — Published long-form stories (title, slug, draftedAt, publishedAt, body)

Build a mental model of: what is currently published, what statuses exist, when each item was last updated.

Then run the stale-content checker:

```bash
python3 /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/content/sindustries-stale-content/check_stale_content.py
```

Treat each stale item as an additional weekly-review signal. Do not append stale
items to `brain/ops/notes/`; the weekly review is the place where stale content
is triaged.

---

## Step 4 — Compare and generate change items

For each daily note bullet, ask:
- Does this note signal a change that should be reflected on the website?
- Which content item does it relate to? (experiment, system, stack, release, story)
- What specifically needs to change: **add**, **edit**, or **remove**?
- Is the change factual/technical (Quinn can execute) or strategic/narrative/first-person (needs Tom)?

For each stale-content checker item, add one of:
- `EDIT experiment/<slug> — review stale status/update date (<N> days old)`
- `EDIT system/<slug> — review stale status/update date (<N> days old)`

Classify these as **Quinn can execute** when the only likely change is a factual
`updatedAt`, status, or `currentLearning` refresh with evidence. Classify as
**Needs Tom approval** when the stale item needs narrative repositioning,
summary rewrites, or strategic context.

Produce a flat list of proposed change items. Each item should be:
- One line, starting with the action: `ADD`, `EDIT`, or `REMOVE`
- Specifying the content type and slug/name
- Describing what specifically changes (one clause)

Example items:
```
EDIT experiment/ops-notes-system — add to currentLearning: "weekly content pipeline now live and feeding review files"
ADD release — "Content ops pipeline" (system, releasedAt: 2026-06-01): new automated content review system shipped
EDIT system/openclaw — update proof: reference the content pipeline as an active workflow outcome
EDIT experiment/social-content — update currentLearning to note posting cadence gap still open
```

**Classification rule:**
- **Quinn can execute**: factual status updates, `updatedAt` bumps, `currentLearning` additions with evidence, new release entries for shipped infrastructure, stack status changes
- **Needs Tom approval**: changes to `summary`, `why`, `body` (narrative voice), `successCriteria`, new experiment creation, removing published items, new story content, any public commitment or claim about revenue/customers
- **Defer / needs more context**: notes that signal something happened but not enough detail to know what the content change should be

---

## Step 5 — Write the review file

Write to:
```
/Users/quinnstoffer/.openclaw/workspace/brain/content/sindustries-weekly-content/YYYY-MM-DD.md
```

Use `REVIEW_DATE` for the filename and the heading date.

File structure:

```markdown
# SIndustries Weekly Content — YYYY-MM-DD

## Quinn can execute

_Factual updates, status changes, currentLearning additions, release entries — no Tom needed._

- EDIT experiment/ops-notes-system — add to currentLearning: "..."
- ADD release — ...
- ...

## Needs Tom approval

_Narrative changes, summary rewrites, new experiments, strategic claims, first-person voice._

- EDIT experiment/social-content — update summary to reflect...
- ...

## Defer / needs more context

_Signals noted but insufficient detail to act on._

- [note slug] — unclear which content item this maps to; needs Tom context

---

## Reference — Daily notes collected (YYYY-MM-DD to YYYY-MM-DD)

<!-- Raw notes appended for context. Do not re-ingest these in subsequent runs. -->

[paste raw note bullets here, grouped by date]

## Reference — Stale content check

[paste stale-content checker output here, or `STALE_CHECK_OK: ...` if nothing is stale]
```

**Rules:**
- If a section has no items, write `<!-- no items this week -->` rather than leaving it blank
- Keep change items brief — one line each, enough for Tom to approve or redirect without reading paragraphs
- The reference section must be clearly separated with `---` so it is not mistaken for actionable items

---

## Step 6 — Update state-of-the-nation

Read `docs/state-of-the-nation.md`. Using the ops notes already collected, apply changes directly.

- Add a new bullet to **What Already Exists** when something shipped (new system, pipeline stage, skill, or cron). One line, present tense, naming the key artifact.
- Mark a bullet in **Current Frictions** as resolved when ops notes or memory show it was addressed: replace with ~~strikethrough~~ + `(resolved YYYY-MM-DD)`.
- Add a new bullet to **Current Frictions** when memory files reveal a recurring problem, blockers, or pain points that kept coming up this week and aren't already listed. One line, present tense, concrete. Only add if it genuinely recurred — not a one-off debug session.

**Rules:**
- Surgical additions and removals only — do not rewrite sections
- If nothing changed this week that affects the doc, skip this step silently

---

## Step 7 — Weekly workspace roll-up commit

After updating `docs/state-of-the-nation.md`, bundle ALL pending changes in the workspace repo into a single weekly commit and open a PR. This catches memory files, daily notes, HEARTBEAT updates, skill edits, and anything else that accumulated since the last commit.

**Run the roll-up through the script — do not re-implement the sequence by hand.**

```bash
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/content/sindustries-weekly-content-review/scripts/rollup_workspace.sh \
  --summary "- Weekly content review created from the <window-start> through <window-end> window; N change items (X Quinn / Y Tom / Z defer)."
```

The script stages the shared working tree through an **isolated index** (`GIT_INDEX_FILE`) and builds the commit with `git commit-tree`, so the shared checkout's HEAD, its real index and its working tree are never modified. There is no `git checkout` anywhere in it — so there is no checkout-back that can delete a working-tree file. If the branch already exists from a prior run this week, the script builds on that branch's tip instead of starting a new one.

**Ordering — read this before changing the script.**

1. **The daily memory note is APPENDED, never overwritten.** The summary line goes in with `>>`. A whole-file write replaces the note's contents and loses the day's append-only history; that is a second, independent way the roll-up destroys shared runtime state. The script asserts, after the write, that the note did not shrink and that every pre-run bullet anchor survived.
2. **The roll-up never leaves the shared checkout on a branch and never checks out.** `git checkout -b <branch>` inside `~/.openclaw/workspace`, followed by `git checkout main`, deletes every path the branch tracked that main lacks — including `memory/YYYY-MM-DD.md` and its `.bak` backups, because `git add --all` had just staged them onto the branch. Do not reintroduce a checkout-back.
3. **A roll-up run must never delete a shared runtime file.** If a change to this step can remove a file from the shared working tree, it is wrong, however convenient it looks. `scripts/verify_rollup_preserves_memory.sh` proves that property against the live workspace and must stay green.
4. **The roll-up stages in TWO TIERS, then verifies the STAGED set.** Tier 1 is **tracked content**: `git add -u` over the whole tree minus the junk rules, so every tracked file's modification and deletion is carried. A tracked content file can no longer be dropped by an allow-list written against the wrong layout — Quinn's review on PR #1362 measured **126 tracked content files silently omitted** (every agent's `MEMORY.md`, all 20 of Lox's heartbeat instruments, Rowan's dispatch-contract scripts and 28 fixtures, the `.agents/` copy of the skills and its lockfile). Tier 2 is **new content**: only new files under the intended content trees (the docs, the root and per-agent memory notes, the skills, the runbooks, the tracked app/service content) are taken, so an untracked scratch file dropped next to agent content is never swept in — that was the original defect. The junk rules (`*.bak*`, `*.tar*`, `*.tgz`, `*.zip`, `*.gz`, `*.err`, `*.out`, `*.patch`, `*.png`, `*.jpg`, `*.jpeg`, `.DS_Store`, `node_modules`, `.gh-shim.sh`, `.worktree-dirty-backup/**`, `media/inbound/**`) plus the named agent scratch files are excluded from both tiers. After staging, the script inspects the STAGED SET — not the working tree — and fails loudly, naming the offending path, if a binary blob or a backup artifact still reached it. `git add --all` must not come back: it is what put 826 files of scratch and binaries into workspace#124.
5. **The roll-up builds on the REMOTE branch ref.** A local branch left behind by an earlier run can be a pre-rebuild tip that is not an ancestor of what was merged; building on it makes the push fail as non-fast-forward. The script fetches the branch and prefers `refs/remotes/origin/<branch>`; the local ref is used only for a branch that was never pushed.
6. **The roll-up PROVES it covered the workspace, and it never stages a deletion it cannot justify.** Two checks run after staging. The **coverage check** compares the staged set against the tracked files that changed (baseline: what *this checkout* tracks, not `origin/main`) and fails the run, naming any path that is neither staged nor matched by a named exclusion — a tracked file that changed and fell outside the intake is a silent omission, and that failure is the point of the check. The **deletion guard** restores any staged deletion whose path this checkout's own `HEAD` does not track: the workspace checkout is fast-forwarded by a separate job and can trail `origin/main` by hundreds of commits, so a file that has not arrived here yet is not a deletion (measured: **1,445 bogus deletions** against base `91a37733` — left unchecked they would delete real content from the repository on the next run).

**Verification.**

```bash
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/content/sindustries-weekly-content-review/scripts/verify_rollup_preserves_memory.sh
/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/content/sindustries-weekly-content-review/scripts/verify_rollup_staging_scope.sh
```

The check runs against the live shared checkout: it first reproduces the old deletion in a throwaway linked worktree (so the defect is shown to be real, not hypothetical), then proves that the new path leaves HEAD on `main`, keeps `memory/YYYY-MM-DD.md` and every `.bak` intact, and appends rather than overwrites.

The mechanism leg (1/4) **skips** once its precondition is gone — when the shared checkout's local `main` is reconciled and now tracks the note, or when the roll-up branch is cleaned up. "The bug is fixed" is not a regression: a `SKIP` on that leg is the expected result after the fix lands, and the fix legs (2/4, 3/4, 4/4) must still pass. A `FAIL` anywhere is a real regression.

**Staging scope.** `scripts/verify_rollup_staging_scope.sh` proves the staging scope on throwaway workspaces: the allow-list stages the intended content, the #124 payload shapes (`.worktree-dirty-backup/**`, agent scratch scripts, `*.bak-*`, `*.tar.gz`) stay unstaged, a binary blob that reaches the staged set fails the run with the offending path named, and the roll-up base is the remote ref rather than a stale local tip. It never touches the shared checkout.

---

## Step 8 — Notify

After writing the file, post a short message to the session that triggered this skill:

> Weekly content review ready: `brain/content/sindustries-weekly-content/YYYY-MM-DD.md` — N change items (X Quinn / Y Tom / Z defer). Ready for your triage.

Keep the notification to 2 lines maximum. Do not summarise all the change items in the message.

---

## What NOT to do

- Do not create Tasks API tasks — tasks are only created after Tom approves
- Do not distil or classify notes with a separate LLM call — read and reason natively
- Do not re-ingest the output review file as input on subsequent runs
- Do not write vague items like "review the experiment" — every item must specify add/edit/remove and what changes
