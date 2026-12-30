# Tech design — publish guard: refuse local scratch and daily memory at the publish path

**Task:** `b96af03b-8963-4d14-962f-0f762920bd56` — "Publish guard: stop staging local scratch and daily-memory into the public sindustries repo"
**Status:** proposed — awaiting Quinn's `tech_design` approval.
**Design target:** `origin/main` @ `f85c90e3` (2026-12-30T08:59:04Z)

## 1. The exposure

On 2026-12-15 a publish path staged `.openclaw/tmp` (including two depot TLS private keys) and `memory/YYYY-MM-DD.md` into the **public** `Stoffer-Industries/sindustries` repo. The published leaf certificates expired on 2026-12-15 inside 5-minute validity windows, so the published keypair was already dead by the time it was noticed. The same path publishing a **live** keypair would publish a working credential, so the fix belongs at the publish path, not at the key.

Measured 2026-12-30T09:58Z against `origin/main` = `f85c90e3`: `.gitignore` is 84 lines and ignores only `.openclaw/workspace-state.json` (L36) and `.openclaw/tmp/` (L84) — **not** `.openclaw/` wholesale and **not** `memory/`. There is no source-level refusal in the publish/agent-sync path. The retained blob `605305c5d01cf99591e11a243e4fbb471cfd2a38` is still served anonymously by SHA (HTTP 200, 1678 B, and its body opens with a PEM `PRIVATE KEY` header).

## 2. Scope — what this design does and does not do

This is **prevention at the publish path**. It is explicitly **not** a history rewrite: the exposure SHA is not an ancestor of `origin/main`, a blob in a public repo stays reachable by SHA, and rewriting published history breaks every existing clone reference. (AC4.)

## 3. Design

### 3.1 Deny at the publish path (AC2) — the control that actually holds

The publish/agent-sync code path resolves the exact set of paths it is about to stage and **refuses** — non-zero exit, the offending path named, nothing staged — when any staged path is under `.openclaw/` or `memory/`.

* **Fail closed.** An unreadable or unknown path set is a refusal, not a pass. A guard that can be bypassed by making it unable to decide is not a guard.
* **Whole trees, not the two paths `.gitignore` happens to list.** A file at `.openclaw/foo` (outside `tmp/`) is precisely the case the current `.gitignore` misses; likewise `memory/` is not covered at all today.
* **Source-level rule, not a drop commit and not a convention.** This is the difference between AC2 and AC1: `.gitignore` does not stop `git add -f`, a programmatic `git add <path>`, or a `git commit -a` of an already-tracked path.
* **No allow-list in this task.** The allow-list is intentionally empty. If a specific path must be published it gets its own explicit rule in a later task, not an exception carved here.

### 3.2 `.gitignore` hardening (AC1)

Add `.openclaw/` and `memory/` to `sindustries/.gitignore`, so a workspace holding both a `.openclaw/tmp/` file and a `memory/YYYY-MM-DD.md` file reports neither in `git status --porcelain`. Defence in depth — §3.1 is the control; §3.2 is the visible, conventional guard that stops the accident before the refusal path is ever reached.

### 3.3 Secret-shaped content scan (defence in depth)

Before staging, scan candidate blobs for a PEM private-key header and refuse. The header is
five dashes, `BEGIN`, optional uppercase words, `PRIVATE KEY`, five dashes (the literal is written
here in words rather than in bytes, because a byte-literal PEM header in a tracked file is itself a
`private-key` finding for the repository secret scan - see `.gitleaks.toml`). An implementation must
either assemble that header from its parts or add one narrowly-anchored `private-key` allowlist
entry for the exact file and the exact value, following the convention the other reviewed
false positives in `.gitleaks.toml` already use.

Rationale: the path rule stops the **known** scratch locations. A key written outside them (anywhere in the tree) would still publish. The content scan is an independent second control that does not depend on knowing where scratch files live.

### 3.4 History

Not rewritten. AC4 records the exposure SHAs and states plainly that the retained blob remains anonymously reachable by SHA, so this fix is prevention, not erasure.

## 4. Verification (AC3)

1. **Published tree is clean:** `git ls-tree -r --name-only <published sha>` filtered on `^\(\.openclaw\|memory\)/` returns **0** paths.
2. **The refusal is exercised:** a committed test drives the publish step with a staged `.openclaw/tmp/x` and a staged `memory/YYYY-MM-DD.md`, and asserts the publish step refuses (and that neither path reaches the commit).
3. **The guard is load-bearing:** the same test **FAILS when the refusal is removed.** A test that passes with the control deleted proves nothing; the mutation check is part of the acceptance evidence, not an optional extra.

## 5. Acceptance-criteria map

| AC | Covered by |
|---|---|
| AC1 — `.gitignore` ignores `.openclaw/` wholesale and `memory/` | §3.2 |
| AC2 — the publish path refuses at source, with a test | §3.1 (+ §3.3) |
| AC3 — published tree has 0 such paths; the test fails without the refusal | §4 |
| AC4 — records the exposure SHAs; states this is prevention, not a rewrite | §2, §3.4 |

## 6. Risks and tradeoffs

* **A refusal that is too broad blocks legitimate publishes.** §3.1's empty allow-list makes the failure mode a loud refusal with a named path, never a silent leak. That is the correct trade for a control protecting a public repo.
* **`.gitignore` growth is not self-enforcing.** If §3.1 is not implemented, §3.2 alone still leaves the explicit-`git add` path open — which is why AC2 and AC1 are separate ACs and why the mutation check in §4.3 exists.
* **The content scan has false positives.** A repository that legitimately contains an example private key (for example a test fixture) would be refused. The scan therefore needs an explicit, narrow fixture exemption — and that exemption is itself a rule that must be written down, not a pattern-matching shrug.
