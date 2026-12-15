# sindustries monorepo

Sindustries is organized as a monorepo with explicit boundaries between product surfaces, backend execution, shared code, and operations.

## Monorepo layout

- `apps/` — user-facing runnable applications (web + mobile surfaces)
  - `apps/tasks/` — focused task-management web app
  - `apps/website/` — public-facing company website v1
  - `apps/mission-control/` — cross-app aggregate shell/orchestrator UI
  - `apps/gymtrack/` — GymTrack web app
  - `apps/budget-mobile/` — Expo mobile app for Budget
- `services/` — backend APIs, workers, and long-running service processes
  - `services/tasks-api/` — Tasks domain API
  - `services/budget-api/` — Budget domain API
  - `services/content-scheduler-api/` — Content Scheduler service (extracted from tasks-api; runs its own HTTP app + BullMQ worker)
  - `services/gymtrack-mcp/` — GymTrack Model Context Protocol server (OAuth 2.1 with PKCE)
- `packages/` — shared libraries, types, utilities, and cross-cutting configs
- `infra/` — infrastructure, environments, and deployment/runtime definitions
- `docs/` — current system references, build specs, design notes, and repo audits
  - `docs/systems/` — current system and workflow references
  - `docs/specs/` — build-against specs and older planning artifacts
  - `docs/repo-audits/` — weekly repository audits (the W3X ledger)

## Direction

Current repo state is **active product + agent operation**: Tasks, Budget, Content Scheduler, and GymTrack MCP all run as separate domain services with dedicated test matrices and deployment workflows; agent-driven delivery (Rust task workflow + Python content workflows) is wired through cron + heartbeat infrastructure. Runtime targets split across dev / prodlike local stacks, one consolidated Fly staging platform with shared deployment fate, and Vercel website staging; production deployment of select services is in progress.

Product evolution:
1. Tasks, Budget, and GymTrack each ship independently behind their own domain API.
2. Mission Control hosts cross-app workflows that span those domains without owning their data.
3. Domain boundaries stay strict so apps can ship independently while sharing stable packages/services.

## System references

- `docs/systems/agent-orchestration.md` — high-level map of agent workflows, heartbeat, content, tasks, and incident handling.
- `docs/systems/bookmark-workflow.md` — detailed bookmark pipeline state machine, scripts, curation, approval, and task creation.
- `docs/systems/cloud-platform.md` — consolidated staging topology, shared deployment fate, operator handover, and rollback context.

## Local setup (dev + prodlike)

### Prerequisites
- macOS with Homebrew
- Node.js 22+

### One-time bootstrap
From repo root:

```bash
make bootstrap
```

This installs local tooling (`colima`, `docker` CLI, `tilt`, `node` if missing) and npm deps for current app/service packages.

### Local runtime modes

`make up`, `make down`, and `make reset-db` are mode-aware via `MODE=<dev|prodlike>`.

| | dev | prodlike |
| --- | --- | --- |
| Compose project | `sindustries-dev` | `sindustries-prodlike` |
| Postgres | `localhost:6432` | `localhost:7432` |
| API | `localhost:4000` | `localhost:4001` |
| App | `localhost:5173` | `localhost:5174` |
| Tilt port | `10350` | `10351` |
| Grafana | `localhost:3000` | `localhost:3001` |
| Prometheus | `localhost:9090` | `localhost:9091` |
| Tempo | `localhost:3200` | `localhost:3201` |
| OTLP (HTTP/gRPC) | `localhost:4318` / `4317` | `localhost:4328` / `4327` |

### `make up` parameters

| Parameter | Values | Default | Description |
| --- | --- | --- | --- |
| `MODE` | `dev`, `prodlike` | `dev` | Which stack to start (separate ports, DB, Compose project) |
| `OBSERVABILITY` | `0`, `1` | `1` | Enable the per-mode Grafana/Tempo/Prometheus/OTel Collector stack |

Examples:

```bash
make up                              # dev + observability
make up MODE=prodlike                # prodlike + observability
make up OBSERVABILITY=0              # dev, no observability containers
make up MODE=prodlike OBSERVABILITY=0
```

### Observability

Each mode gets its own isolated observability stack (`sindustries-dev-o11y`, `sindustries-prodlike-o11y`) with separate host ports so both can run simultaneously. See the port table above.

When observability is off (`OBSERVABILITY=0`), `up.sh` sets `OTEL_SDK_DISABLED=1` so the API doesn't spam export errors.

**Follow-ups:** Loki/Promtail for logs, `trace_id` in structured logs, `traceparent` from the tasks app for browser-linked traces.

### Start stacks

```bash
make up                    # dev
make up MODE=prodlike      # prodlike
```

Run both simultaneously from two terminals.

### Stop stacks

```bash
make down                  # dev
make down MODE=prodlike    # prodlike
```

### Reset DB (mode-aware)

Dev reset (includes seed by default):

```bash
make reset-db MODE=dev
```

Prod-like reset (no seed by default):

```bash
make reset-db MODE=prodlike
```

Optional overrides:

```bash
# Force seed prodlike once
SEED_DB=true make reset-db MODE=prodlike

# Skip seed in dev once
SEED_DB=false make reset-db MODE=dev
```

### Migrate only (with backup)

Apply checked-in Prisma migrations without resetting schemas:

```bash
make migrate-db MODE=dev
make migrate-db MODE=prodlike
```

This first creates a timestamped backup of the target database under `.db-backups/<mode>/` when the database already exists, then runs `prisma migrate deploy`.

For the known local drift case where the `blocked` / `ready` columns already exist but Prisma still has `20260308000000_add_blocked_ready_columns` marked unfinished, `make migrate-db` will auto-recover and continue.

Optional override:

```bash
BACKUP_ROOT=/path/to/backups make migrate-db MODE=prodlike
```

### Cron/automation targeting

Use explicit API base URLs:

- Dev: `http://localhost:4000/api/v1`
- Prod-like: `http://localhost:4001/api/v1`

### Runtime and data ownership guardrails

- Mode config source of truth: `scripts/dev/mode-env.sh`.
- Each mode uses an isolated Postgres database: `sindustries_dev` or `sindustries_prodlike`.
- Each service owns its schema and migrations. Current API ownership schema: `tasks_api`; reserved app-side schema boundary: `tasks_app`.
- Cross-service reads and writes must go through service APIs/contracts, not direct table access.
- `scripts/dev/*` are the operational source of truth; wrappers such as Make targets should call scripts rather than duplicate runtime logic.

### Validation tiers

Three tiers, one command each, so the pre-push check does not have to be
discovered by reading CI YAML:

| Tier | Command | Covers | Needs credentials or a database | CI mapping |
| --- | --- | --- | --- | --- |
| Fast (pre-push) | `npm run check` (or `make check`) | design-token sync check, design-system lint, root script lint tests | no | `design-system-sync` job runs `npm run check:design-sync`; the root lint tests run under `node --test` |
| Full (local) | `make test-all` | Tasks/Budget APIs, website, Tasks app + e2e | local dev services | convenience target only — it is not a CI parity, see below |
| CI only | — | Mission Control, content scheduler, GymTrack, MCP, agent verification, typecheck gates, deploy contracts | CI secrets | every job in `.github/workflows/ci.yml` |

`npm run check` is the fast tier: it needs no database, no credentials and no
browsers, so it is safe to run before every push.

### Run tests

```bash
make test
```

Or run individually:

```bash
make test-api
make test-app
make test-e2e
```

`make test-all` is also available, but note it is a local convenience
target, not a full local parity with CI: it covers the Tasks/Budget
APIs, the website, and the Tasks app + e2e, and intentionally omits
Mission Control, the content scheduler, GymTrack, MCP, and agent
verification (those run from their own workspaces or under CI). For
the full CI surface and per-job coverage, see `CONTRIBUTING.md`
("CI currently covers" section).

## Working method

For non-trivial work, use spec-first delivery:
- write/update a spec in `docs/specs/`, or a current system reference in `docs/systems/` when documenting live workflow behavior
- implement in small mergeable slices
- validate before merge
- document risks and mitigations

See `CONTRIBUTING.md` for the full Definition of Done. Have fun!
