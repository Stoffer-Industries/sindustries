---
name: pr-process
description: "Generic PR lifecycle for Sindustries agent workflows: how to open, assign, review, and address comments on PRs. Reference this from HEARTBEATs and skills instead of hardcoding usernames or role logic."
---

# PR Process

Role-based entry point for Sindustries PR workflows. Read only the section for your role, then follow the linked skill.

---

## If you are opening a PR

Read and follow: `agents/skills/dev/pr-open/SKILL.md`

---

## If you are the reviewer

Read and follow: `agents/skills/dev/pr-review/SKILL.md`

**After completing your review:** submit approve or request-changes via `gh pr review`.

**Never run `gh pr merge` on a PR you reviewed — and never enqueue it.** Not with `--auto`, not with `--rebase`, not to "just check the queue", not even when your own approval is the last thing the PR was waiting for. The reviewer never merges; the assignee merges. `gh pr merge` and the merge-queue enqueue are assignee-only actions — stop at `gh pr review` and leave the merge to the assignee.

For code-garden PRs, the single question is: **does this change observable behavior or any spec/API contract?** If yes, request changes. If no, approve. The audit already assessed risk — trust it.

Do not approve with failing CI. Leave one clear review comment per PR.

**Never paste a secret value into any PR artifact** — body, review, inline comment. This repo is public, so a pasted value is published permanently. Cite the path and mode instead; see the secret-hygiene guardrail in `agents/skills/dev/pr-review/SKILL.md`.

---

## If you are the assignee

### Addressing review comments

Read and follow: `agents/skills/dev/pr-address-feedback/SKILL.md`

### Keeping the task workstream fresh

A PR action is not complete until the task's workstream `Branch:`/`PR:` lines carry it. The
mechanical script does the write: it resolves the task from the branch name, rewrites only
those two lines through `PATCH /tasks/:id/workstreams`, and reads the record back to prove
the write landed. Run it at every PR-action moment, with the PR state that the action
produced:

```bash
# draft → ready-for-review
agents/skills/dev/pr-open/scripts/set-task-workstream.sh \
  --branch "<branch>" --pr "<pr-url>" --pr-state ready_for_review

# after the merge lands
agents/skills/dev/pr-open/scripts/set-task-workstream.sh \
  --branch "<branch>" --pr "<pr-url>" --pr-state merged
```

The script exits non-zero when the write does not land. **Do not swallow that failure, and do
not hand-edit the task description to compensate.** A failed workstream write is a failed PR
action, and a hand-edit is the manual path this mechanism replaces.

### Merging after approval

**Role gate — assignee only.** Everything in this section applies ONLY when the acting agent is the PR's **assignee** (`gh pr view <number> --json assignees` names you). If you are acting as the **reviewer**, stop after `gh pr review`: do not run `gh pr merge`, do not enqueue the PR, do not pass `--auto`.

**Identity gate — the acting account must BE the assignee.** The role gate above
checks the ROLE (the PR names you as assignee). It does not check the ACCOUNT the
write actually runs as, and the two can differ. On this host the default `gh`
config is `~/.config/gh`, and that profile resolves to `quinnstoffer`
(measured 2027-01-01 with `GH_CONFIG_DIR` unset), so a write that falls back
to it runs as the DEFAULT profile's account even when the PR is assigned
to someone else. That is
exactly how PR #1354 (author + assignee `rowanstoffer`) landed with
`merged actor=quinnstoffer` on merge commit `d67dcd83` (task `b1d98dc5`).

Before you merge, assert the acting account equals the PR assignee's login:

```bash
python3 agents/skills/dev/pr-process/scripts/assert_merge_identity.py <number> \
  --repo Stoffer-Industries/sindustries
```

It compares `gh pr view <number> --json assignees --jq '.assignees[].login'` with
`gh api user --jq '.login'` and **refuses** (non-zero exit, no merge, no
enqueue) when they differ, and fails closed when either lookup fails. Note the
field is `assignees` (a list): `gh pr view` has no singular `assignee` field,
and asking for one makes gh fail with `Unknown JSON field: assignee` - which
would refuse every merge rather than compare accounts. The role
precondition passing is NOT enough: refusing the merge because the account
differs is the point. Run the check in the same shell and environment as the
merge, and run the merge itself through the per-agent gh profile
(`agents/lib/gh-with-agent-token.sh`) — `env -u GH_TOKEN -u GITHUB_TOKEN gh ...`
without `GH_CONFIG_DIR` is unsafe on this host, because stripping the token
without scoping the profile falls back to the default profile's account. That
shim's write gate fails closed in three cases: the agent identity cannot be
resolved at all, the agent's own profile is missing, or the acting account is
not that agent's expected login. A cron or a script with no session context
must export `GH_SHIM_AGENT=<agent>` before sourcing the shim, or the write is
refused rather than attributed to the default profile.

Every precondition in this section — `approvedBy` populated, `reviewDecision: APPROVED`, `mergeStateStatus: CLEAN`, CI green — describes **the PR's state, not who is allowed to merge it.** An approval is permission for the assignee to merge; it is never a trigger for the reviewer to merge.

Poll for review state in your heartbeat. If a PR appears in the unified queue's
`mergeCandidates`, its designated blocking reviewers have **already approved** —
that's a precondition for appearing in the list at all, not a pending
requirement. The `approvedBy` field on each entry names who gave that approval;
do not re-query reviewer identities through GraphQL. A PR in `mergeCandidates`
is actionable now — do not defer it. Then verify the aggregate decision, CI, and
merge state with scope-safe scalar fields:

```bash
gh pr view <number> --repo Stoffer-Industries/sindustries \
  --json reviewDecision,statusCheckRollup,mergeStateStatus,isDraft,url
```

Avoid `--json reviews,reviewRequests`: those identity/team fields require
`read:org` / `read:discussion`, which repo-only agent tokens intentionally do not
have. Merge when **you are the assignee** and the queue confirms the required
approval(s) are in (`approvedBy` populated), `reviewDecision` is `APPROVED`,
`mergeStateStatus` is `CLEAN`, and CI passes. Those four readings are the PR's
state: they authorise the assignee to merge, and they authorise nobody else —

```bash
gh pr merge <number> --repo Stoffer-Industries/sindustries --auto
```

**Repo merge policy:** `main` is protected by a **merge queue**, so the queue —
not the caller — owns the merge strategy and performs the merge. The live
configuration is `mergeMethod: REBASE`, `mergingStrategy: ALLGREEN`,
`minimumEntriesToMerge: 1`:

```bash
gh api graphql -f query='query {
  repository(owner:"Stoffer-Industries", name:"sindustries") {
    mergeQueue(branch:"main") { configuration { mergeMethod mergingStrategy } }
  }
}'
```

`--auto` enqueues the PR (`--rebase` enqueues it too, and prints a strategy
notice). Two facts about the command output:

- **`--delete-branch` is refused** while the queue is enabled — `gh pr merge`
  answers *"Cannot use -d or --delete-branch when merge queue enabled"*. Do
  not pass it. It is also unnecessary: the queue deletes the remote branch
  itself once the entry merges.
- **The exit code carries no information.** `gh pr merge` prints its refusal
  (*"The merge strategy for main is set by the merge queue"*), its
  already-queued notice (*"Pull request … is already queued to merge"*) and
  its success notice, all with exit status `0`. Only the queue entry and the
  PR state distinguish the outcomes.

**Wait for the queue entry, not for the PR state.** After enqueueing, the PR
keeps reading `state: OPEN` with `mergedAt: null` for the whole queue window
(~4 minutes on this repo, `AWAITING_CHECKS` while the queue rebuilds and
re-checks the PR).

**An open PR is NOT evidence that nobody queued it.** `state: OPEN` with
`mergedAt: null` is exactly what a queued PR looks like for the whole queue
window, so reading "the PR is still open" as "the PR was not merged" reports a
false negative while the queue is merging it. Before asserting that a PR was
not merged, check the two facts that actually carry it: the **merge-queue
entry** (`mergeQueueEntry { position state }` — a live entry means it is queued
or already merging) and the **landed commit** (`mergeCommit.oid` — a non-null
OID together with `mergedAt` means it landed). Only when both are absent may
you state that the PR was not merged.

Poll the entry instead:

```bash
gh api graphql -f query='query {
  repository(owner:"Stoffer-Industries", name:"sindustries") {
    pullRequest(number:<number>) {
      mergeQueueEntry { position state }
    }
  }
}'
```

`state` goes `AWAITING_CHECKS` → `MERGED`, and the entry disappears
(`mergeQueueEntry: null`) once the PR is merged.

**Read the landed commit from `mergeCommit.oid`, not from the authored head.**
The queue rebuilds the head before merging, so the merge commit is a
different SHA than the head that was reviewed. Once the entry reports
`MERGED`:

```bash
gh pr view <number> --repo Stoffer-Industries/sindustries \
  --json state,mergedAt,mergeCommit
```

`mergeCommit.oid` is what landed on `main`.

#### When the merge is refused because the branch is behind `main`

`mergeStateStatus: BEHIND` means the head branch is behind the base branch, and
the merge then refuses with *"the head branch is not up to date with the base
branch"* even though the approval is in and every check is green.
The unified queue still lists such a PR under `mergeCandidates`, so this
refusal is the normal outcome of a branch that `main` has moved past — it is
not a reason to abandon the merge or to wait for a new review.

**When an approval is live, refresh the branch with GitHub's update-branch
operation.** It merges the base into the head branch, leaves the reviewed
commits and the reviewed diff untouched, and keeps the approval:

```bash
gh api -X PUT repos/Stoffer-Industries/sindustries/pulls/<number>/update-branch \
  -f expected_head_sha=<current head sha>
```

Then wait for CI to re-run green on the new head, read back
`mergeStateStatus` and `reviewDecision` (the refresh adds a commit to the head,
so confirm the approval is still reported), and merge as above.

**Do not use a local rebase plus `git push --force-with-lease` while an
approval exists.** A force-push rewrites the very commits the approval was
given on, and this repository's `main` ruleset sets
`dismiss_stale_reviews_on_push: true`, so the reviewed state can be dismissed
out from under the merge. Reserve the rebase + force-push path for a genuine
content conflict (the `authoredPrConflict` case), where the reviewer has to
re-review the branch anyway.

**Auth — always use your own token explicitly:** The default `gh` config has no token and will fail. Check your TOOLS.md for the correct config or env var to use. Before any write operation, verify you are authenticated as yourself:

```bash
gh api user --jq '.login'
```

**Never use another agent's token to work around a scope error.** Borrowing credentials changes the PR author, breaks reviewer assignment, and corrupts the audit trail. If your token lacks a required scope, escalate — do not improvise.

**Open PRs through `agents/skills/dev/pr-open/scripts/open-pr.sh`.** It runs the opener-identity check, the reviewer capability + domain check, and the `requested_reviewers` postcondition, and it refuses to create a PR whose reviewer set cannot reach the merge gate. A bare `gh pr create` bypasses all three (task `36c77c05`, measured on PR #1335). Every step fails closed: an unresolvable or empty changed-path set is refused with the failed resolutions named, and a PR that GitHub records no requested reviewer for is closed instead of left open.

**A reviewer that holds `read` cannot satisfy the merge gate.** `ashstoffer` holds `read` on `sindustries` (measured 2026-12-31), so her APPROVE never counts toward `required_approving_review_count: 1`, and `loxstoffer` holds `read` too. Both are registered as *visibility* reviewers in `agents/skills/dev/pr-open/reviewer-routing.json`: a PR that requests them must ALSO request a `write`-capable, domain-relevant blocking reviewer. Being a collaborator is not being capable — read-only IS a collaborator.

---

## PR Labels

Every PR must carry at least one label identifying its origin. Apply labels at `gh pr create` time via `--label`.

### Task-type labels (apply based on `taskType`)

| Label | When to use |
|---|---|
| `feature-task` | PR created by the feature task lobster workflow |
| `content-task` | PR created by the content task lobster workflow |
| `code-task` | PR created by the code task lobster workflow |
| `code-garden` | Code quality / structural cleanup PRs (existing) |
| `code-audit` | Weekly repo audit PRs (existing) |

### Origin labels (apply based on who initiated the work)

| Label | When to use |
|---|---|
| `workflow-garden` | Proactive fixes or improvements Quinn opens on her own initiative (no task, no direct ask) |
| `direct-ask` | PR requested directly by Tom in chat — include the original ask in the PR body |
| `retro-fix` | Same-day fix opened by the `retro-daily-fix` skill for the top `bad` pattern in yesterday's retro notes |

Labels are not mutually exclusive. A PR can be both `workflow-garden` and `direct-ask` if Tom spotted an issue in chat and Quinn fixed it.

---

## Example role mappings

This skill is role-based, not agent-based. Any agent can play any role on a given PR. The split is: one assignee owns the PR, one or more review it, and the assignee is responsible for merging once the required approval(s) are given and CI is green.

Concrete patterns in our workflows:

- **Feature tasks:** The task implementer is the PR assignee. The blocking reviewer is Quinn; Tom may be added as a visibility-only reviewer for GitHub inbox visibility. The assignee merges after the required approval (normally Quinn's) and CI is green — do not wait for Tom's PR approval or ask Tom to merge. Tom tests post-merge in main; his sign-off is the structured `qa` TaskApproval. The feature-task workflow is role-based: implementer is assignee/merger, reviewer reviews. Do not hardcode a specific agent into the workflow. Apply `--label feature-task` at PR creation.
- **Content tasks:** Assignee opens (`--assignee <self>`, `--reviewer quinnstoffer,Stoff81`, `--label content-task`). Quinn and Tom review. Assignee merges after the required approvals.
- **Code-garden tasks:** Assignee opens with `--label code-garden`, reviewer reviews against the code-garden guardrail (no behavior change). Assignee merges after approval.
- **Cross-repo PRs (workspace repo, infra scripts):** same pattern — assignee opens, reviewer reviews, assignee merges after approval.
- **Direct-ask PRs (Tom asked in chat, bypassing the task queue):** the `direct-ask` label describes *origin*, not reviewer routing — it does not replace the blocking reviewer. Quinn is still the blocking reviewer (`--reviewer quinnstoffer`); add Tom too (`--reviewer quinnstoffer,Stoff81`) for visibility since he's the one who asked. Do not request only Tom — he's not in any agent's `reviewRequests` heartbeat queue, so a Tom-only review request means nobody's automation will ever pick it up, and it relies entirely on Tom manually noticing.

The reviewer never merges. The assignee owns getting the PR accepted and merged.

### Reviewer logins must be real collaborators, and the opener cannot review itself

`quinn` is **not** a collaborator on this repository. It is an unrelated GitHub account
(id 3764), and the repo has no teams. GitHub accepts `gh pr create --reviewer quinn,...`
with exit code 0 and prints the PR URL, but **silently drops** the request — the PR ends
up with one fewer reviewer than instructed and no error to show for it. The
`requested_reviewers` REST postcondition in `pr-open` is the only thing that catches this;
`gh pr list --json reviewDecision` is not (it reflects branch protection, not assignment).

Use the real account logins: `quinnstoffer`, `rowanstoffer`, `ivystoffer`, `ashstoffer`, `Stoff81`.

**A requested reviewer must be able to satisfy the merge gate and be relevant to the change.** `agents/skills/dev/pr-open/scripts/assert-reviewer-capability.py` enforces this against the live GitHub permission and `agents/skills/dev/pr-open/reviewer-routing.json`: a `blocking` reviewer needs `write` or better and a registered domain that covers the changed paths; a `visibility` reviewer (`ashstoffer`, `loxstoffer`, `Stoff81`) needs `read` and is exempt from the domain rule; and the request set must contain at least one permission-capable, domain-relevant blocking reviewer who is not the PR opener.

Two consequences worth knowing before you pick a reviewer:

1. **An agent that opens as `quinnstoffer` cannot request `quinnstoffer`.** Lox shares the
   `quinnstoffer` identity with Quinn, so a Lox-opened PR has no available Quinn reviewer and
   needs a different blocking reviewer (for example `rowanstoffer`, or `ivystoffer`/`ashstoffer`).
   Lox is also not the merge owner for such a PR.
2. **Prefer a reviewer whose heartbeat is actually running.** A review request only reaches an
   agent's queue if that agent's heartbeat is healthy. Check `openclaw cron list` for the
   reviewer's heartbeat job before treating the request as routed.
