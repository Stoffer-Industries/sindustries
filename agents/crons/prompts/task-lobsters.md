Run the Feature Factory and Content Task workflow lobsters once each.

## Execution contract

Run both lobster commands in the foreground and wait for each command to reach
a terminal state before completing this cron turn. Never append `&`, use
`nohup`, or otherwise detach a lobster process.

If `exec` returns a process/session ID because a command is still running, poll
that process with `process` until it exits. Do not proceed to the next section
or report success while either lobster is still active. Record the final exit
status and output for both commands, including when one exits non-zero; one
lobster's failure must not prevent the other lobster from reaching a terminal
state.

**START BOTH COMMANDS WITH `awaitResults: true` — the feature lobster legitimately runs for MINUTES, and the tool's default behaviour returns a still-running handle long before it finishes.**
The `exec` tool's own default `yieldMs` is 10000 (10 s, capped at 120000/2 min): without
`awaitResults: true`, a command still running at that point returns a HANDLE, not a kill —
the underlying process keeps running. The trap is reading the capture file as soon as that
handle comes back, before the lobster has actually finished writing it, which is
indistinguishable from a lobster failure unless you know to look for it. The feature lobster
sweeps every active feature task and embeds each task's full record and comment history, so
it takes **3-13 minutes** in normal operation (wall-clock duration recorded in each run's own
captured output under `/tmp/task-lobsters/`, over 49 healthy cron runs: a six-value sample of
186 s, 222 s, 240 s, 250 s, 280 s, 757 s - median ~245 s, max 757 s across the full 49-run
sample). Pass **`awaitResults: true`** AND **`timeoutSeconds: 1500`** (25 minutes - real
margin over the observed 757 s max, not just the median; `timeoutSeconds` is the tool's own
process-lifetime parameter, not `timeout`, and it is in SECONDS) on the `exec` call for BOTH
commands.

**AN EMPTY `feature.json` MEANS THE PROCESS WAS READ BEFORE IT PRINTED THE ENVELOPE (most likely a missing `awaitResults`) - it is not a parse error and not a lobster bug on its own.**
If `feature.json` is 0 bytes while `feature.err` contains only `[<taskId>:stdout]` lines and
ends mid-record with **no traceback and no envelope**, then the capture file was read while
the runner was STILL WRITING it: the shell redirect truncated `feature.json` at start and
`run.py`'s single final `print(json.dumps(...))` had not happened yet. **The correct response
is to re-run with `awaitResults: true` (or poll the returned handle with `process` to a
genuine terminal state) - not to report "could not be parsed" and not to escalate it as a
lobster defect.** A genuinely malformed envelope looks different: the file is non-empty and
fails to parse. **Discriminator:** re-run the command from scratch with `awaitResults: true`
and judge the result from the re-captured file (the command is idempotent - the runners' own
discovery handles what a prior attempt touched). If a re-run that genuinely waited for
completion still yields a 0-byte `feature.json`, the capture was NOT merely premature -
escalate it as a genuine defect rather than re-running again.

**Capture the output to files — do not rely on the tool's echoed stdout.** The
feature lobster's stdout embeds every swept task's full record and comment
history, so it is megabytes and grows monotonically with task age; echoed
unredirected it overruns the tool's output-retention cap and the decisive
middle of the envelope is discarded. Both commands (section 1 and section 2)
therefore redirect both streams to `/tmp`, and the exit status is written
alongside. Run each command exactly once, from the section that owns it — a
second invocation truncates the capture with `>` while the first run's
results are still being read.

**Do NOT read `/tmp/task-lobsters/feature.json` with the `read` tool.** The
feature envelope is ~2.8 MB (it embeds every swept task's full record and
comment history). The `read` tool returns a *truncated prefix* of a file that
large, so parsing what it hands back reports a bogus "malformed JSON" error
(e.g. `Expected double-quoted property name in JSON at position 43772`)
about a file that is perfectly valid on disk. That truncation is the tool's
output budget, not a defect in the capture.

Extract and validate the envelope with a real JSON parser instead, and print
only the fields you need:

```
python3 - <<'PY'
import json
d = json.load(open('/tmp/task-lobsters/feature.json'))   # raises => genuinely malformed
print(json.dumps({k: d.get(k) for k in ('ok','count','aborted','abortedAfterTaskId','skippedCount','errors')}, indent=2, default=str)[:8000])
print('result_task_ids:', [r.get('taskId') for r in d.get('results', [])])
print('skipped_task_ids:', [r.get('taskId') for r in d.get('skipped', [])])
PY
```

`json.load` raising is the only trustworthy "the capture is malformed"
signal. A parse error from parsing text you read back yourself is not.

Read `ok`, `errors`, `aborted`, `abortedAfterTaskId`, `count`, `skipped`
and `skippedCount` from that summary (its `results[]` holds the per-task
envelopes; `skipped` holds the per-task results for any task archived
mid-sweep - reported as a skip, not a failure or a silent drop), and the
per-task stderr from `/tmp/task-lobsters/feature.err`. Note that
`feature.err` legitimately contains the lobster's stdout envelopes: the
runner mirrors each task's stdout to stderr with a `[<taskId>:stdout]`
prefix so progress is visible while it runs. That is expected, not an
anomaly.

Judge success from the **captured file**, never from the tool's retained
stdout: a completion whose middle was discarded is not a completion you can
reason from.

**On retry (this is attempt > 1 within the same cron run):** always re-run both lobsters from scratch. Do not assume a prior attempt's session completed, try to inspect or attach to its processes, or spend time reasoning about what state it left behind — treat this as a clean, independent run and let the runners' own idempotent discovery (active-task queries) handle anything the prior attempt already touched.

## 1. Feature Task Lobster

```
mkdir -p /tmp/task-lobsters
set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a; TASKS_API_BASE_URL=${TASKS_API_BASE_URL:-http://localhost:4001/api/v1} python3 /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/workflows/feature-task/run.py > /tmp/task-lobsters/feature.json 2> /tmp/task-lobsters/feature.err; echo "exit=$?"
```

The runner discovers active tasks in `open`, `ready`, `doing`, and `acceptance` where `taskType == "feature"` (or `feature-factory` tag), then invokes Lobster for each task.


**If the lobster reports `ready_checks_blocked` due to missing `[tech-design]`:**
- Check if Rowan is free (no tasks in `doing` assigned to Rowan):
  `set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a; TASKS_API_BASE_URL="${TASKS_API_BASE_URL:?load TASKS_API_BASE_URL from ~/.openclaw/.env}" python3 /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/ops/tasks-api/tasks_api_client.py list --assignee Rowan --status doing --summary`
- If Rowan is free: read the tech-design skill and spawn Rowan as a background subagent to write the tech design:
  `/Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/dev/tech-design/SKILL.md`
- If Rowan is busy: do **not** create or update an incident. The task's `attentionOwners[0]` is the authoritative handoff surface; the feature-task lobster's workflow-attention reconciliation should route the missing tech-design gate to Quinn. If the task still has no attention owner after the lobster run, use the Tasks API attention-owner helper to add Quinn while preserving the existing ordered stack, then leave an audit comment on the task. A task gate failure belongs in Tasks API state, not the agent incident registry.

## 2. Content Task Lobster

```
mkdir -p /tmp/task-lobsters
set -a; [ -f "$HOME/.openclaw/.env" ] && . "$HOME/.openclaw/.env"; set +a; TASKS_API_BASE_URL=${TASKS_API_BASE_URL:-http://localhost:4001/api/v1} python3 /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/workflows/content-tasks/run.py --json > /tmp/task-lobsters/content.json 2> /tmp/task-lobsters/content.err; echo "exit=$?"
```

Read `ok`, `count`, `results` and `errors` from
`/tmp/task-lobsters/content.json` and the exit status from the echoed
`exit=` line.

Report only failures, blocked closed-unmerged PRs, or meaningful transitions.

## Soft-fail handling

Read /Users/quinnstoffer/.openclaw/workspace/codebases/sindustries/agents/skills/ops/notify-soft-fail/SKILL.md and follow it.
If either lobster exits non-zero or returns `ok: false`, escalate the **lobster/runtime failure** to Lox's main session. Do not turn an individual task's blocked gate or missing prerequisite into an incident; those route through `attentionOwners`.
If both succeed with no actionable output, say exactly: NO_REPLY
