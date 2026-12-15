---
status: shipped
task_id: a610bbf9-f1b7-4123-b286-28705b1d1365
product_spec: n/a (code task; task description is the source of truth)
shipped_pr: 1235
shipped_date: 2026-12-16
---

# Tasks API Python client conditional reads — tech design

## Links and delivery metadata

- Task: `a610bbf9-f1b7-4123-b286-28705b1d1365` (`💻 Switch shared tasks-api Python client to ETag/conditional reads (agent-driven Neon egress)`)
- Product spec: n/a; Tom's outcome and acceptance criteria are in the task description.
- Repository: `Stoffer-Industries/sindustries`
- Branch: `task-a610bbf9-tasks-api-client-etag`
- Worktree: `/Volumes/WD1/worktrees/rowan/task-a610bbf9-tasks-api-client-etag`
- Repositories involved: `sindustries` only.
- Primary files: `agents/skills/ops/tasks-api/tasks_api_client.py`, its test module and skill docs, and `docs/systems/tasks.md`.
- No clarification needed because the task fixes the client, storage duration, bypass requirement, shared implementation point, server contract, and required tests. The assumptions below choose only internal cache mechanics and failure handling.

## Problem and intent

The Tasks API list route already emits a query-specific private ETag and answers a matching `If-None-Match` with `304 Not Modified` before running the collection query. The shared Python client discards response headers and every separate heartbeat, cron, Lobster, and utility process sends an unconditional `GET /tasks`. Most automation callers are short-lived processes, so process memory cannot preserve a validator or last-good body between runs.

The client must make unchanged list reads cheap without weakening correctness. A conditional hit returns the exact last-good JSON body for that normalized query; a changed response atomically replaces both validator and body; and verification-sensitive callers can force an unconditional fetch.

## Assumptions

1. The deployed `GET /tasks` contract remains the source of truth for ETag generation and invalidation. The client does not calculate freshness or impose a TTL.
2. Agent identity comes from the existing `resolve_agent_id()` helper. A non-agent/manual caller uses a `default` namespace; entries are also namespaced by normalized base URL so local, staging, and production responses cannot collide.
3. The cache is private derived operational state. It stores only the list response already visible to that caller plus the ETag; it never stores credentials.
4. A forced-fresh request sends no `If-None-Match`, but a successful `200` still refreshes the durable cache.
5. Cache corruption, an unreadable cache, or an entry missing either validator or body is a cache miss and cannot prevent a live read.
6. A `200` without an ETag is returned but is not reusable; any older entry for that query is removed.

## Scope

### In scope

- Durable per-agent list-response cache.
- Canonical query-key generation for every `list_tasks()` call.
- `If-None-Match` request support and explicit `304` handling.
- A programmatic fresh-read option and a `cmd_list` CLI flag.
- Refactoring every `cmd_list` list path through `list_tasks()`.
- Unit tests for `200`, `304`, bypass, key isolation, and cache failure handling.
- Skill and system documentation for operation and recovery.

### Out of scope

- Tasks API route or database changes.
- New Neon egress measurement or billing-window evidence.
- Conditional caching for detail, workflow-projection, or mutation routes.
- Changing automation cadence.
- A second client implementation in any caller.
- Automatic write-driven invalidation; write-then-verify callers use the explicit fresh-read path.

## Ownership boundary

The natural source of truth is split cleanly:

- **API-owned contract/resource:** `services/tasks-api` owns task data, list representation, revision advancement, ETag construction, authorization variance, and the `200`/`304` decision.
- **Shared workflow/client boundary:** the one shared Python client owns transport reuse across separate automation processes and the private last-good representation needed to interpret `304`.
- **Filesystem-local operational state:** the cache file is derived, disposable state. It is not a database, workflow record, task resource, or second authoritative copy.

The durable shared-client solution is no harder than caller-local caches and avoids duplicated formats and inconsistent bypass behavior.

## Detailed design

### Cache location and privacy

Add a cache-path helper with an override for tests and operators:

```text
TASKS_API_LIST_CACHE_PATH=<explicit file>
default: ~/.openclaw/cache/tasks-api/<agent-or-default>/list-responses-v1.json
```

The client creates parent directories as needed and writes user-only mode `0600`. The path is per agent, and the JSON has an origin namespace beneath that to isolate different `TASKS_API_BASE_URL` values. The origin is configuration, not a credential.

No repository-tracked or Gateway configuration change is required. The only `.openclaw` effect is runtime creation of this disposable file. Deleting it is the recovery action; the next read becomes an unconditional `200`.

### Cache schema

Use a versioned envelope:

```json
{
  "version": 1,
  "origins": {
    "https://tasks.example/api/v1": {
      "/tasks?assignee=Rowan&limit=20&status=doing": {
        "etag": "W/\"tasks-summary-v2-...\"",
        "body": {"data": []}
      }
    }
  }
}
```

An entry is valid only when `etag` is a non-empty string and `body` is a JSON object. Unknown versions or malformed structures are empty.

Use a lock file plus `fcntl.flock` around read/merge/write so concurrent agent processes do not erase one another's entries. Write to a sibling temporary file, flush it, set `0600`, and atomically install it with `os.replace`. Reads take a shared lock. This prevents partial JSON and lost updates.

### Query normalization

Build list parameters once in `list_tasks()`, convert booleans and limits to existing wire strings, sort key/value pairs deterministically, then encode with `urllib.parse.urlencode`. The exact normalized path/query is the entry key, for example `/tasks?assignee=Rowan&limit=20&status=doing`. Multi-status reads continue to fan out and each status gets its own key. Base URL is an outer namespace.

### Conditional transport

Keep `api_request()` backward-compatible for non-list consumers. Add a focused GET helper that accepts request headers and returns status, response headers, and parsed JSON:

- With a valid entry and `fresh=False`, send `If-None-Match: <etag>`.
- `urllib` surfaces `304` as `HTTPError`; recognize only 304 as the successful conditional path and return the cached body.
- On `200`, parse the body first. If an ETag exists, atomically replace the entry. If it does not, evict the old entry and return the live body.
- Other HTTP or transport failures preserve existing reporting and propagate. The cache is not an offline fallback; only server-confirmed `304` authorizes reuse.
- Keep the proxy-free opener because Tasks API calls must not traverse the protected-secret egress proxy.

A `304` is requested only from a structurally valid entry, so it has a body. If a non-conforming server returns `304` without valid state, raise a specific cache-protocol error rather than returning empty data or issuing a second query.

### Programmatic and CLI bypass

Extend `list_tasks(..., fresh: bool = False)` and propagate `fresh` through recursive multi-status calls.

Add `tasks_api_client.py list --fresh` and pass it through every `cmd_list` mode. This is the supported write-then-verify mechanism:

```python
tasks = list_tasks(assignee="Rowan", fresh=True)
```

```bash
python3 agents/skills/ops/tasks-api/tasks_api_client.py list --assignee Rowan --fresh
```

The existing signature remains compatible because the option defaults to conditional reuse.

### One shared implementation

Refactor `cmd_list` so it no longer builds raw `/tasks?...` paths and calls `api_request()` directly. Heartbeat, multi-status, one-status, and unfiltered modes call `list_tasks()`; summary mode still performs separate detail reads for comments after obtaining the list.

Existing callers importing `list_tasks()`—including queue, approval discovery, skipped-QA identification, analytics, bookmark/content automation, and other scripts—gain conditional reads without copied code. The deprecated forwarding shim still executes this maintained module.

## API, data, workflow, and infrastructure changes

- API contract: no server change; consume the existing ETag contract.
- Database/data model: no change.
- Workflow/cron/skill: no scheduler or cadence change. Update Tasks API skill docs with cache and bypass behavior.
- `.openclaw`: runtime cache directory/file only; no definitions, secrets, scheduler, or Gateway config changes.
- System docs: update `docs/systems/tasks.md` in the implementation PR.
- App spec/E2E: no user-visible behavior, so `apps/tasks/SPEC.md` and browser E2E are not applicable.

## Implementation milestones

1. **Cache primitives:** path resolution, schema validation, normalized keys, locking, private atomic writes, lookup/update/eviction, and helper tests.
2. **Conditional list transport:** focused GET helper and `list_tasks()` wiring for `200` replacement and `304` reuse while preserving auth and proxy behavior.
3. **Bypass and CLI convergence:** `fresh=False`, `list --fresh`, and all `cmd_list` list reads through `list_tasks()`.
4. **Documentation and validation:** skill/system docs, complete client tests, and parser/help verification.

These are reviewable cuts within one PR. The cache format is versioned and reversible without server or schema rollback.

## Test plan and AC verification

Tests use a temporary cache path and fake opener/response; no live API or Neon call is required.

| Acceptance criterion | Planned verification |
|---|---|
| Durable per-agent ETag + last-good body keyed by normalized request path/query | Two independent helper/client invocations use one temp file; assert the versioned entry contains normalized path, ETag, and body. Equivalent parameter order maps to one key; distinct filters stay isolated. |
| Same-query call sends `If-None-Match` | Seed a `200`, invoke again, and assert the next `Request` carries the exact validator. |
| `304` returns cached result without error/re-fetch | Fake `HTTPError(304)`; assert `list_tasks()` returns the seeded list and the second invocation makes exactly one network attempt. |
| `200` replaces ETag + body | Return two changed `200` responses; assert the durable entry contains the second pair and a later `304` returns the second body. |
| Explicit fresh fetch bypass | Test `list_tasks(fresh=True)` and `cmd_list --fresh`; no validator header is sent, and successful `200` refreshes cache. |
| One shared client for all callers | Unit/static coverage proves heartbeat, multi-status, one-status, and unfiltered `cmd_list` paths delegate to `list_tasks()`. Legacy shim remains green. |
| Existing test coverage extended | Add explicit cache-miss (`200`), cache-hit (`304`), and bypass tests to `test_tasks_api_client.py` and run the whole module. |

Additional resilience tests: malformed/unknown-version cache becomes a live miss; `200` without ETag evicts stale state; non-304 errors propagate without replacing last-good state; file mode is `0600`; origin/agent namespaces do not cross; parser exposes `--fresh`.

No browser E2E is planned because there is no user-visible app flow. Unit HTTP/cache contract tests plus existing server ETag route tests are the proportionate layers.

## Risks and mitigations

1. **Concurrent corruption or lost entries:** advisory lock, merge under exclusive lock, and atomic replace.
2. **Cross-environment or cross-agent reuse:** per-agent file plus base-URL namespace.
3. **Authorization leakage:** existing agent credential ownership, `0600` file, no stored token.
4. **Stale reuse after a write:** server revision changes ETag; verification flows additionally use `fresh=True`. Network errors never serve cache.
5. **Unbounded query cardinality:** normal automation queries are bounded. Add an entry cap only if implementation inspection proves caller-supplied search values create growth; do not invent a second freshness policy.
6. **Missing ETag or malformed response:** return valid live data without reuse, evict old state, and keep failures visible.
7. **`fcntl` portability:** current macOS/Linux hosts support it; isolate locking for future replacement.

## Rollout and rollback

After merge, the first invocation per query receives `200` and seeds the file; later unchanged invocations receive `304`. No coordinated server deploy is needed.

Rollback is reverting client changes and optionally deleting the derived cache file. The server remains compatible with unconditional GETs. A future cache-version bump can invalidate old entries without migration.

## Open questions

No product or architecture decision blocks implementation.

Implementation may choose helper names and internal layout, but must preserve: one shared implementation, per-agent private durable state, base-URL/query isolation, locked atomic updates, no offline fallback, and an explicit unconditional-read path.
