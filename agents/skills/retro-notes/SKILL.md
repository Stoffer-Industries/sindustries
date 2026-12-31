---
name: retro-notes
description: "Append a note when you repeatedly see the same good or bad pattern, for periodic retro review. Not for single-instance issues — use incident/ops-state for those."
---

# Retro Notes

Any agent (Quinn, Rowan, Ivy, Lox) can append a note here when they notice the **same
kind of thing happening more than once** — a recurring source of friction, or a
recurring thing that's working well. Notes accumulate for periodic (weekly) retro
review; nothing reads them urgently and nothing pages anyone.

---

## When to use — and when not to

**Use retro-notes when:**
- You've now seen the same failure shape, workaround, or friction point at least twice
  (e.g. "this is the third time a PR patch call silently mutated a field nobody asked
  it to touch")
- You've noticed a working pattern worth reinforcing or copying elsewhere (e.g. "the
  bearer-token auth pattern the lobster uses has never had an auth regression, unlike
  the cookie-based frontends")
- The point is retrospective signal, not something that needs fixing right now

**Do not use retro-notes for:**
- A single-instance problem that needs action now — that's Quinn's `quinn-ops-state.json`
  or Lox's `lox-incident-state.json` (see `docs/systems/agent-incidents.md`). Retro-notes
  has no `needsTom`, no severity, no escalation — it is pure pattern-tracking.
- The first time you see something. Wait for the second occurrence before logging a
  pattern, or note it as a single observation only if you're confident it'll recur.

---

## Storage

```
brain/ops/retro-notes/YYYY-MM-DD.md
```

One file per day, same layout as `agents/skills/content-notes/SKILL.md`. A weekly retro
reads the last 7 days of files.

## File format

```markdown
# Retro Notes — YYYY-MM-DD

<!-- agents appends here -->
```

Rows are appended at **EOF** in the order they were written. The marker is a header
comment for humans — it is NOT an append anchor (see "Append a note" below).

---

## Append a note

Only append when you're confident this is a recurring pattern, not noise.

**Row format:**

```
- [YYYY-MM-DD] **<agent>** — <good|bad> — **<pattern-slug>** — <what you observed, one line> | evidence: <task ids / PR numbers / file paths>
```

Each row must be self-contained — the weekly reader has no session context. `pattern-slug`
should be a short, stable kebab-case label so the same pattern can be grouped across
multiple observations (e.g. `patch-field-drift`, `bearer-token-auth-resilience`).

**Examples:**

```
- [2026-08-18] **quinn** — bad — **patch-field-drift** — Task priority silently flipped high→urgent after a title/description-only PATCH; second time a partial patch call has mutated an untouched field (first was a cron `update` stripping tools). | evidence: task f6a4d56a, cron d0779b38
- [2026-08-18] **quinn** — good — **bearer-token-auth-resilience** — The feature-task lobster's Bearer-token auth (agents/workflows/feature-task/src/main.rs) was completely unaffected by the db967e2 cookie-auth regression that broke two browser frontends; worth defaulting system-to-system Tasks API calls to bearer tokens over cookies going forward. | evidence: PR #467, agents/workflows/feature-task/src/main.rs
```

**Append snippet** (substitute values before running):

```python
import datetime, os, pathlib, shutil

WORKSPACE = pathlib.Path("/Users/quinnstoffer/.openclaw/workspace")
TEMPLATE = "# Retro Notes — {date}\n\n<!-- agents appends here -->\n"

note_text = "<formatted row as above>"
today = datetime.date.today()
notes_path = WORKSPACE / "brain" / "ops" / "retro-notes" / f"{today}.md"

notes_path.parent.mkdir(parents=True, exist_ok=True)
if not notes_path.exists():
    notes_path.write_text(TEMPLATE.format(date=today))

# APPEND AT EOF, ATOMICALLY. Do not read-modify-write this file.
#
# Why: today's ledger is shared by every agent, and a whole-file read-modify-write
# erases every row another writer appended between your read and your write. A
# marker needle is not a safe anchor either: str.replace() on a needle that is not
# present returns the file UNCHANGED, so the append silently writes NOTHING while
# still printing "Appended note to ...".
#
# One O_APPEND write cannot clobber a concurrent appender and does not depend on
# any marker, so the row lands after whatever is already there.
#
# The .bak keeps one generation of the ledger: brain/ is an iCloud symlink outside
# any git repo, so this file has NO history to diff and no commit to blame.

before = notes_path.stat().st_size
shutil.copy2(notes_path, notes_path.with_suffix(notes_path.suffix + ".bak"))

data = (note_text.rstrip("\n") + "\n").encode("utf-8")

# Terminate the previous row so the new row starts on its own line. The file may
# not end with "\n" — a previous writer may have appended a row with no terminator —
# and O_APPEND does not add one.
prefix = b""
if before > 0:
    with open(notes_path, "rb") as f:
        f.seek(-1, os.SEEK_END)
        if f.read(1) != b"\n":
            prefix = b"\n"
data = prefix + data

# 0o600 explicitly: os.open's mode default is 0o777, and under this host's umask
# 077 a ledger created here would land 0o700 instead of 0o600.
fd = os.open(notes_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
try:
    written = os.write(fd, data)
finally:
    os.close(fd)
if written != len(data):
    raise RuntimeError(f"partial append: wrote {written} of {len(data)} bytes")

after = notes_path.stat().st_size
print(f"Appended note to {notes_path} ({before} -> {after} B, +{after - before} B)")
```

**Why the old snippet is gone:** it read the whole file, `str.replace()`d a marker, and
wrote the whole file back. That is a race with every other agent writing today's file,
and on 2026-12-24 it destroyed >=5 rows with no audit trail. The marker text also
drifted — the live files say `<!-- agents appends here -->` while this skill searched
for `<!-- agents append here -->` — so the snippet could not match its own target and
no-op'd silently. The byte sizes printed above are the receipt: a row that is not in
the file was never appended.

---

## Marking a pattern fixed

When a PR lands that addresses a logged pattern, mark it — same convention as
`agents/skills/dev/code-garden/SKILL.md` uses for audit findings.

Append a `**Status:** ✅ [PR #<n>](<url>) (merged <date>)` line directly under the pattern's
`###` heading (or after the row, if it's still in the compact one-line format). If the PR only
fixes part of a bundled pattern, say so and name what's still open — don't mark the whole
pattern done if a sub-issue remains:

```markdown
### `some-pattern-slug`

**Status:** ✅ [PR #517](https://github.com/Stoffer-Industries/sindustries/pull/517) (merged 2026-08-23).
```

Whoever opens the fix PR (or Quinn, if she's the one who actioned a direct-ask fix) is
responsible for coming back and adding this line — it's part of closing the loop, not a
separate task. `agents/skills/ops/factory-retro/SKILL.md` Step 0 skips any pattern already
carrying a `✅ [PR #...]` status line when scoring/ranking, so a fixed pattern doesn't keep
generating new auto-created tasks.

---

## Consumption

`agents/skills/ops/factory-retro/SKILL.md` is the weekly consumer, alongside its
gate-failure analytics (see Step 0 there for scoring, and the "Marking a pattern fixed"
section above for how already-fixed patterns get excluded).
