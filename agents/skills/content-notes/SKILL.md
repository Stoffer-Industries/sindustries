---
name: content-notes
description: "Append SIndustries-relevant daily ops notes for the weekly content review."
---

# Content Notes

Track SIndustries-relevant signals during heartbeat by appending structured daily notes. The weekly cron reads them into Tom's review file.

---

## When to use

Append a note whenever something happens that could become public SIndustries content:
- a system or experiment changes status
- something ships or gets killed
- Tom shares context about a project in chat
- a lesson or decision is worth capturing

---

## Storage

```
brain/ops/notes/YYYY-MM-DD.md
```

One file per day. Each heartbeat appends to today's file.

## File format

```markdown
# SIndustries Notes — YYYY-MM-DD

<!-- heartbeat appends here -->
```

Rows are appended at **EOF**, in chronological order — that is the order the weekly
review reads them in. The marker is a header comment for humans; it is NOT an append
anchor (see below).

---

## Append a daily note (heartbeat)

Only append when you have observed something genuinely worth capturing. Do not append noise.

**Row format:**

```
- [YYYY-MM-DD] **<system or experiment slug>** — <what happened or changed> | why: <why this is content-relevant> | ref: <memory file, brain file, or workspace path relevant to this note>
```

Each row must be self-contained. The weekly cron agent will have no session context, so the row needs to explain itself. The `ref:` field should point to the most useful context file — a memory entry, a brain spec, a content JSON, or a relevant workspace path.

**Example:**

```
- [2026-06-01] **openclaw** — shipped Telegram group routing fix | why: marks a milestone in the OpenClaw experiment worth updating on the website | ref: codebases/sindustries/apps/website/src/content/experiments.json
```

**Append snippet** (substitute values before running):

```python
import datetime, os, pathlib, shutil

WORKSPACE = pathlib.Path("/Users/quinnstoffer/.openclaw/workspace")
TEMPLATE = "# SIndustries Notes — {date}\n\n<!-- heartbeat appends here -->\n"

note_text = "<formatted row as above>"
today = datetime.date.today()
notes_path = WORKSPACE / "brain" / "ops" / "notes" / f"{today}.md"

notes_path.parent.mkdir(parents=True, exist_ok=True)
if not notes_path.exists():
    notes_path.write_text(TEMPLATE.format(date=today))

# APPEND AT EOF, ATOMICALLY — the day's order is CHRONOLOGICAL, at EOF.
# Do NOT insert after the marker: the marker sits on line 3, so an insert there puts
# the newest row at the TOP of the day and breaks the order the weekly reader expects.
#
# One O_APPEND write cannot clobber a concurrent appender and does not depend on any
# marker. A read-modify-write can: it erases every row another writer appended
# between your read and your write, and str.replace() on a needle that is not present
# returns the file UNCHANGED, so the append silently writes nothing while still
# printing "Appended note to ...".
#
# The .bak keeps one generation of the day: brain/ is an iCloud symlink outside any
# git repo, so this file has NO history to diff and no commit to blame.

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

**Why the old snippet is gone:** it read the whole file, `str.replace()`d the marker, and
wrote the whole file back — a race with every other agent appending to the day's notes,
and an insert position that broke the file's chronological order. The byte sizes printed
above are the receipt: a row that is not in the file was never appended.
