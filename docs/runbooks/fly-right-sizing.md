# Fly right-sizing — operator runbook

**Task:** `2de2673e-58e1-4eff-86c3-625fb9ba5cb8` — 💻 Right-size Fly infrastructure
**Approved tech design:** [`docs/specs/right-size-fly-infrastructure-tech-design.md`](../specs/right-size-fly-infrastructure-tech-design.md)
**Tooling:** [`infra/cloud/scripts/right-size-fly.mjs`](../../infra/cloud/scripts/right-size-fly.mjs)
**Evidence template:** [`docs/infra/fly-right-sizing-evidence-template.md`](../infra/fly-right-sizing-evidence-template.md)
**Owner of the tooling:** Rowan. **Owner of the production window:** Quinn. **Owner of the accept/retain decision:** Tom.

This runbook covers the Fly organisation only. Task `39b79a40` owns staging
on-demand behaviour and the removal of staging health probes; this runbook may
read staging but must not change it.

---

## 0. What the live organisation looks like (captured 2026-12-07T11:04:48Z)

Read-only, taken with the shipped CLI (`capture` → `reconcile`), no mutation.

| App | Machines | Egress | Declared runtime |
| --- | --- | --- | --- |
| `sindustries-platform-production` | 1 running 2048 MB (`platform`), 1 stopped 2048 MB | 4 (1 static egress v4, 1 static egress v6) | `8d99670f11de08` |
| `sindustries-platform-staging` | 1 running 2048 MB (`platform`), 1 stopped 2048 MB | 2 | `80ee91ef596748` |
| `sindustries-health-probe-production` | 1 running 512 MB (`app`), 1 stopped 512 MB | 4 (1 static egress v4, 1 static egress v6) | `8911e0dcee3148` |
| `sindustries-health-probe-staging` | 1 running 512 MB (`app`) | 2 | `8d96607b204048` |
| `gymtrack-mcp` | 2 stopped 1024 MB (`app`) | 2 | none (app is suspended) |

**Totals:** 5 apps, 9 Machines (4 running / 5 stopped), 14 IP allocations (4 static), 5120 MB live memory.

**Cost, priced against the published Fly price table (read 2026-12-08):**

| Line | Monthly | Notes |
| --- | --- | --- |
| Compute | **$32.76** | 4 running Machines; the platform pair at $12.69 each, the probe pair at $3.69 each |
| Static egress | **$14.40** | 4 static egress IPs at $3.60 each — **the biggest single lever** |
| Floor (compute + static egress) | **$47.16** | extensions, data transfer, certificates, support and stopped-Machine rootfs are **unresolved**, not zero |
| Platform resize 2048 → 1024 MB | −$11.98 | both platforms, the second-biggest lever |
| Probe resize 512 → 256 MB | −$3.00 | both probes |

**Free tier:** not reachable by resizing. The free plan includes $5/month and
3 Machines, and its credit does **not** cover static egress IPs, extensions or
support plans. Live compute is 6.5× the credit and there are 4 running Machines
against a limit of 3, and the static egress is billed outside the credit
entirely. After every lever above the floor lands near **$18/month**. The
realistic goal of this task is roughly halving a ~$47/month floor; reaching
$0 needs a structural change (fewer running apps), which is a different
decision.

**AC1 finding:** there is **no provably-stale Machine** in the organisation.
Every stopped Machine belongs to an app the repository declares and matches
that app's declared shape, so under the shipped classification each one is
**rollback material, not cleanup material**. Deletion yields zero candidates
until an app is genuinely undeclared *and* its stopped Machines are documented
as unreferenced.

---

## 1. The rule that governs every change

> No production deploy, restart, resize or IP deallocation happens without an
> explicit pre-change read-back, a rollback path, and a post-change health
> verification.

Every change in this runbook is recorded as the same five-step chain:

```
preRead  →  decision  →  action  →  postRead  →  rollback
```

`decision` is one of `apply | retain | deallocate`. **`retain` is a valid
outcome** — "the probe stays at 512 MB because the trial showed no headroom"
is a complete, shippable result for AC2. A change is not finished until its
`postRead` is recorded, and a change that was rolled back is finished when the
rollback's own `postRead` is recorded.

The chain lives in the evidence record, not in a chat message. Use the
template: `docs/infra/fly-right-sizing-evidence-template.md`.

---

## 2. The tool

```sh
node infra/cloud/scripts/right-size-fly.mjs <command> [flags]
```

| Command | What it does | Mutates? |
| --- | --- | --- |
| `capture --out <file> [--apps a,b]` | Reads the WHOLE organisation read-only (apps, Machines, egress) and writes a capture | no |
| `inventory --capture <file> --topology derived\|<file> [--out <file>]` | Classifies every Machine and every egress allocation against the declared topology | no |
| `reconcile --capture <file> --topology derived\|<file> [--out <file>]` | Prices the live topology and reports compute vs account free-tier eligibility | no |
| `topology [--out <file>]` | Prints the declared topology derived from the committed configuration | no |
| `candidate-config --surface platform\|health-probe --memory-mb <n> [--environment production] [--out <file>]` | Renders the committed production overlay plus one `[[vm]]` memory block and proves ONLY the VM memory differs | no |
| `preflight --evidence <file> --environment <production\|staging> --target <machine-id>\|--egress-app <app> [--rollback <file>] [--health <file>] [--now <iso>] [--current-release <id>] [--declared-memory-mb <n>]` | Decides whether one exact change is authorised, and prints the confirmation nonce | no |
| `delete-machine --evidence <file> --environment <production\|staging> --machine <id> --confirm <nonce> [--rollback <file>] [--health <file>] [--out <file>]` | Plans the deletion of exactly ONE Machine and prints the plan | no — it produces the plan; the operator executes the provider change |
| `deallocate-egress --evidence <file> --environment <production\|staging> --app <app> --confirm <nonce> [--rollback <file>] [--health <file>] [--out <file>]` | Plans the deallocation of ONE app's egress allocations | no — it produces the plan; the operator executes the provider change |
| `verify --evidence <file> --post-read <file> [--out <file>]` | JUDGES the post-change read (availability, stability, completeness, chronology, identity, coverage) and appends it to the evidence record; a failed verification exits non-zero | no |

**The CLI never performs the mutation.** It reads, classifies, prices, refuses
and produces a plan; the operator executes the provider change against Fly and
records the post-read. `capture` is the only command that shells out to
`flyctl`, and it only reads.

**Two hard rules the tool enforces for you:**

1. **Captures and candidate configs are never written inside the repository.**
   A capture carries raw egress addresses and a candidate config is production
   topology; both are written outside the working tree, mode 0600. The CLI
   refuses a path inside a git tree rather than writing it.
2. **A mutation touches exactly ONE object.** A comma, a glob or a space in a
   target is refused (`bulk-target-refused`), not trimmed.

### The declared-topology input

`inventory` and `reconcile` take `--topology`. **Use `derived`**: the
declared topology is then PRODUCED from the committed configuration —
the same renderer that produces what Fly deploys — so it cannot drift
from the repository:

```sh
node infra/cloud/scripts/right-size-fly.mjs topology
```

The derived topology names each app, its declared process groups and
their memory:

```json
{
  "apps": {
    "sindustries-platform-production": {
      "processGroups": [{ "name": "platform", "memoryMb": 2048 }]
    }
  }
}
```

Where each fact comes from:

- the platform and health-probe app names come from the **environment
  manifest** (`infra/cloud/platform/platform-environments.mjs`), and the
  rendered config must agree with it — a config that names another app
  is refused, not followed;
- the app name of a standalone app comes from its own committed config;
- the process groups and the memory come from the **rendered** config, so
  a sizing trial that changed a committed overlay changes the declared
  size with it.

**The producer fails closed.** A missing config, a config with no app
name, a config that disagrees with the manifest, a config with no
process group, a config with no declared memory and a config with two
`[[vm]]` blocks are all errors. None of them is "skip this app": an
omitted app is an app whose stopped Machines look removable, and a
missing memory turns every running Machine into a canary.

A `--topology <file>` is still accepted, for reproducing an old
reconciliation against the topology that was in force when the capture
was taken. The reconciliation record says which was used
(`topologySource`).

### The environment scope of a change

`preflight`, `delete-machine` and `deallocate-egress` require
`--environment <production|staging>`. **A change with no environment has
no scope and is refused** (`environment-implicit`).

The evidence document is organisation-wide: it holds the staging apps and
the production apps together, so it cannot say which environment a Machine
belongs to. The scope comes from the environment manifest, which names the
platform app and the health-probe app of each environment. An app that
belongs to the OTHER environment is refused (`environment-mismatch`), so a
staging Machine cannot be authorised by an operator working in production,
and a production Machine cannot be authorised by an operator working in
staging.

The environment is part of the confirmation nonce, so a nonce minted in one
environment does not authorise a change in the other, and the plan records
the environment it was made for.

One limit, stated plainly: an app the repository no longer declares
belongs to NO environment — the manifest does not name it. Such an app is
the AC1 cleanup case, and its removal is authorised by the evidence itself
(the app is undeclared and the Machine is stopped), not by the scope. If a
retired app is in fact the other environment's, the operator must say so in
the evidence; the tool cannot infer it from a name.

---

## 3. The guards (what refuses a change, and why)

`preflight` is fail-closed: every blocker below stops the change. `ok: false`
means no nonce is issued.

| Blocker | What it refuses | What the operator must do |
| --- | --- | --- |
| `evidence-invalid` | The evidence document does not satisfy the evidence schema | Rebuild the evidence with `inventory`; an unknown schema version fails closed |
| `evidence-unreadable` | The evidence carries no readable capture time | Re-capture; an unreadable time is not a fresh capture |
| `evidence-stale` | The evidence is **older than 30 minutes** | Take a fresh `capture` and re-run `preflight` |
| `target-unknown` | The target is not in the evidence | A target nobody assessed cannot be changed |
| `target-not-classified` | The Machine classifies as `unknown` | Classify it first — unknown is not provably removable |
| `target-declared-runtime` | The Machine IS the declared runtime of its app | **Never removable.** A running production Machine is not a cleanup candidate |
| `target-active` | The Machine is still serving | Stop it deliberately, or do not change it |
| `target-not-stopped` | The Machine is in a state that is neither active nor stopped | Read the state; do not guess |
| `concurrent-release` | The provider now reports a different release than the evidence did | A deploy is in flight. Re-capture and re-run preflight after it settles |
| `config-drift` | The manifests now declare a different size than the evidence recorded | The declared shape moved. Re-capture, re-read the overlays, re-decide |
| `egress-allowlisted` | The allocation appears in a live allowlist | Retained. Removing it would break a dependency |
| `egress-unresolved` | No owner has confirmed the allocation is unused | Get the dependency owner's confirmation (AC4) before asking again |
| `egress-unowned` | The allocation has no declared dependency owner | Name the owner first; an unowned allocation is retained by default |
| `egress-nothing-to-deallocate` | The app holds NO static egress allocation — every allocation it carries is plan-included | There is nothing to deallocate. A shared or anycast address is not a billable static egress IP, and releasing it is not an AC4 win |
| `health-unreadable` | No health read was supplied, or the read contains no route | Supply a real health read. **A missing read is not a healthy read** |
| `unhealthy-route` | A named route is not healthy | Fix or roll back before changing anything else |
| `missing-rollback` | No rollback was recorded | Record the rollback first; a change that cannot be undone is not authorised |
| `rollback-incomplete` | The rollback names no restore step, or it lacks the facts the restore needs (app / region / size for a Machine, allocations / allowlist change for an egress address) | Write the rollback as the recreate or reallocation it is — see §9 |
| `rollback-mismatch` | The rollback restores a DIFFERENT object than the one being changed | A rollback for another object is worse than none: it looks like one |
| `bulk-target-refused` | The target names more than one object | One exact object per change |
| `preflight-refused` | The preflight did not pass | Clear the blockers above |
| `environment-implicit` | No environment was named | Name the environment the change is made in — a change with no scope is refused |
| `environment-unknown` | The named environment is not one this tool knows | Use `production` or `staging` |
| `environment-unreadable` | The app scope of the environment could not be read | Fix the read; an unreadable scope is never an empty one |
| `environment-mismatch` | The target's app belongs to the OTHER environment | A staging app is not changed under a production scope, and the other way round |

**Not a preflight blocker — a refusal of the command itself:**

| Refusal | What it refuses | What the operator must do |
| --- | --- | --- |
| `nonce-mismatch` | The `--confirm` nonce does not match this target, this environment and this evidence snapshot | Re-run `preflight` against the SAME evidence and copy the nonce it prints. A nonce minted from an older capture authorises nothing |

**Not a preflight blocker — a FAILED post-change verification:**

`verify` judges the read that comes AFTER the change. The preflight's health
rules (`health-unreadable`, `unhealthy-route`) apply to it unchanged, plus
five that only make sense after a change: production must be STABLE, the
read must be COMPLETE, the read must be LATER than the pre-change read, it
must be OF the organisation that was changed, and it must COVER that
organisation. A failed verification is recorded in the evidence AND exits
non-zero, so a trial that left production unhealthy cannot read as a green
run — a read taken before the change cannot pass as a verification of it, and
a read of another organisation (or of one app of this one) is not a
verification of this organisation at all.

| Refusal | What it refuses | What the operator must do |
| --- | --- | --- |
| `post-read-missing` | There is no post-change read, or it carries no capture time | Take the post-read. A change that was never read back was never verified |
| `post-read-incomplete` | A section of the post-change read could not be read, is empty, or carries no OOM/restart counters | Read the section. An unread section proves nothing — the same rule the preflight applies |
| `post-read-not-after-change` | The post-change read was captured at or BEFORE the pre-change read | Take the read AFTER the change. A read from before the trial describes the organisation as it was before the change, so it proves nothing about it |
| `post-read-order-unprovable` | One of the two capture times cannot be read, so the order of the reads cannot be established | Re-capture the pre-change read, then the post-change read. An unreadable timestamp is not an order |
| `post-read-organisation-mismatch` | The post-change read names an organisation other than the one the change was made in | Take the read of the organisation you changed. A read of another organisation is a read of another organisation, whatever it looks like |
| `post-read-organisation-unknown` | The post-change read names no organisation, so it cannot be matched to the organisation that was changed | Name the organisation in the post-read. An unnamed read cannot be matched to the one you changed |
| `post-read-organisation-unprovable` | The pre-change read names no organisation, so the organisation the post-change read describes cannot be established | Re-capture the pre-change read. Without an organisation on both sides the two reads cannot be matched |
| `post-read-app-absent` | The post-change read's topology does not name an app the pre-change read covered | Read the whole organisation. A read that skips an app says nothing about that app, so it cannot verify the change to it |
| `production-unstable` | The post-change read records an OOM or a restart since the pre-read | Roll back to the committed size and record "retain `<size>` MB" with the evidence |

**The headroom threshold is the operator's judgement, not the tool's.** The
record carries the observed `limitMb`, `peakWorkingSetMb` and the ratio, and
names the threshold judgement as `unjudged`, because the accepted threshold
differs per surface and only Tom has accepted it (§5). The tool judges
availability, stability and completeness; the headroom call stays with the
operator against the accepted threshold.

**This table is checked, not trusted.**
`infra/cloud/scripts/tests/right-size-fly.test.mjs` reads this section and the
refusal sites in the code, and fails when the two disagree — in either
direction. A refusal the operator is never told about is a refusal the
operator cannot act on, and a documented refusal the tool can no longer emit
is a guard that has quietly changed.

**The provider is reached through one guarded runner.** Every `fly` command
this tool runs goes through `runFlyJson`, and that runner refuses every
command outside the read-only allowlist (`apps list`, `machines list`,
`ips list`) BEFORE the process starts. `fly machines delete`, `fly ips
release`, `fly deploy`, `fly scale`, `fly restart` and `fly destroy` are
therefore unreachable from this tool, and a test proves the runner is the
only path to the process. The tool produces a plan; the operator executes
it.

**The confirmation nonce** is derived from the evidence and the target
(`sha256(schemaVersion|capturedAt|kind|id)`, first 16 hex characters). It
changes when the evidence changes, so a nonce pasted from an older preflight
cannot authorise a newer state.

---

## 4. Procedure A — read-only inventory (safe, repeatable, no window needed)

```sh
# 1. capture the live organisation (read-only; refused inside the repo)
node infra/cloud/scripts/right-size-fly.mjs capture \
  --out "$HOME/fly-evidence/capture-$(date -u +%Y%m%dT%H%MZ).json"

# 2. classify it against the declared topology (derived from the committed config)
node infra/cloud/scripts/right-size-fly.mjs inventory \
  --capture "$HOME/fly-evidence/capture-....json" \
  --topology derived \
  --out "$HOME/fly-evidence/evidence-....json"

# 3. price it and answer the free-tier question
node infra/cloud/scripts/right-size-fly.mjs reconcile \
  --capture "$HOME/fly-evidence/capture-....json" \
  --topology derived \
  --out "$HOME/fly-evidence/reconciliation-....json"
```

Read the reconciliation for the totals, the cost and the two eligibility
verdicts. **`compute` eligibility and `account` eligibility are different
questions** — a topology can fit the compute allowance and still not be free,
because static egress, extensions and support are billed outside the credit.

---

## 5. Procedure B — AC2: the production health probe at 256 MB

**Human-gated.** Quinn schedules the production window; Tom has already
accepted the headroom thresholds (no OOM, no restart, peak working set ≤80%
under representative load, stable latency and error rate). This procedure
mutates production and must not be run unattended.

```sh
# 0. render the candidate and read the diff BEFORE the window
node infra/cloud/scripts/right-size-fly.mjs candidate-config \
  --surface health-probe --memory-mb 256 \
  --out "$HOME/fly-evidence/probe-256mb.toml"
```

The candidate record must show `onlyVmMemoryChanged: true` and exactly two
changed lines (`memory` and `memory_mb`). If it does not, the candidate is
refused — do not work around it.

**Then, inside the window:**

1. **preRead.** Capture fresh evidence; confirm no deploy is in flight and
   record the current release, the Machine ids, restarts/OOM counts, the
   egress fingerprints and the health routes.
2. **decision.** `apply` (256 MB) or `retain` (512 MB).
3. **action.** Canary-deploy the candidate.
4. **Observe, do not assume.** Startup, `/healthz` and `/metrics`, **two
   production Fly-probe cycles and one hourly DB-probe cycle**, telemetry,
   the restart counter, OOM events and the memory headroom.
5. **postRead.** The same read as the preRead. `verify --evidence … --post-read …`
   appends it AND judges it: a section that could not be read is recorded as
   `unresolved`, never as empty, and a health check that came back down, an
   OOM or a restart fails the verification and exits non-zero. A failed
   verification is still written to the evidence — it is the record of a
   failed trial.
6. **Outcome.** On pass, add the `[[vm]]` override to
   `infra/cloud/observability/health-probe/fly.production.overlay.toml`. On
   failure, roll back and record "retain 512 MB" with the evidence. Staging
   sizes do not change. The headroom threshold is the operator's call against
   Tom's accepted value — the record carries the observed numbers and marks
   that judgement `unjudged`.

## 6. Procedure C — AC3: the consolidated production platform at 1 GB

Same shape, different surface, and a heavier observation list because one
Machine hosts every child service.

```sh
node infra/cloud/scripts/right-size-fly.mjs candidate-config \
  --surface platform --memory-mb 1024 \
  --out "$HOME/fly-evidence/platform-1gb.toml"
```

Observe: every supervisor child (the platform has several), the Fly checks,
`/__status`, an **authenticated read**, a **reversible write**, a
**queue enqueue-to-consume** cycle, Fly events (restarts/OOMs) and memory
headroom. The design names one open question that only Tom can answer: which
reversible write or queue job to use, so that no external post and no
customer-visible finance mutation is triggered.

On pass, add the `[[vm]]` override to
`infra/cloud/fly/platform.production.overlay.toml`. On failure, roll back and
record "retain 2 GB" with the evidence.

## 7. Procedure D — AC4: egress

1. Name the **dependency owner** of every allocation. An unowned allocation is
   retained by default.
2. Compare the allocation fingerprints against the live allowlists
   (`infra/cloud/platform/egress-allowlist-facts.mjs`). An allowlisted
   allocation is retained.
3. The dependency owner confirms the allocation is unused.
4. Only then does `preflight --egress-app <app>` become possible. The
   allocation's `decision` must be `deallocate`, it must have owners, and no
   fingerprint may be allowlisted.
5. **Rollback is reallocation**, and it is not the same address: a reallocated
   address differs, so the external allowlist has to change with it. Record the
   rollback path (and the allowlist change) BEFORE deallocating.

**Currently unresolved for all 5 apps.** The 4 static egress IPs on the two
production apps are the ones that actually cost money ($14.40/month). The
allowlist and owner facts do not exist yet, so this procedure cannot run
until they are supplied.

## 8. Procedure E — AC1: Machine deletion

Only a Machine that is classified `stale` or `canary`, is stopped, is not the
declared runtime, has no owner-routing, and has its declared count preserved
elsewhere is eligible. **There are currently zero such Machines.** Do not
manufacture one: the five stopped Machines are the rollback material of
declared apps.

---

## 9. Rollback

| Change | Rollback | Notes |
| --- | --- | --- |
| Probe resize | Re-deploy the committed production overlay (512 MB) | The committed overlay is the only source of the production size |
| Platform resize | Re-deploy the committed production overlay (2 GB) | Same; the candidate was never committed |
| Machine deletion | Fly cannot restore a deleted Machine | This is why the rollback requirement is a **preflight blocker**, not a note |
| Egress deallocation | Reallocate — a NEW address | The external allowlist must be updated too; record that as part of the rollback |

**A deleted Machine is gone.** That asymmetry is the reason `missing-rollback`
is a hard blocker rather than a warning.

### What a rollback record has to carry

The preflight checks the rollback against the object it has to undo, so a
record that only says "restore" is refused (`rollback-incomplete`) and a
record for a different object is refused (`rollback-mismatch`).

**A Machine deletion** — Fly cannot restore a deleted Machine, so the
rollback is a RECREATE path and it has to carry the facts a recreate needs:

```json
{
  "restore": "fly machine run --app <app> --region <region> --memory-mb <size>",
  "app": "<the app the Machine belongs to>",
  "machineId": "<the Machine being deleted>",
  "region": "<the region it ran in>",
  "memoryMb": 512
}
```

The app, the Machine id and the size are cross-checked against the evidence:
a rollback that recreates the Machine at another size, or in another app, is
a different Machine and is refused.

**An egress deallocation** — a reallocated address is a DIFFERENT address, so
the allowlist has to change with it and the rollback carries that change:

```json
{
  "restore": "fly ips allocate --app <app> --region <region>",
  "app": "<the app whose allocation is deallocated>",
  "fingerprints": ["<the allocation being deallocated>"],
  "allowlistChange": "<how the external allowlist is updated>"
}
```

The fingerprints are cross-checked against the app's allocations in the
evidence, so a rollback cannot quietly reallocate something else.

---

## 10. Where the evidence lives

- **Captures, candidates, evidence and reconciliation JSON:** outside the
  repository, mode 0600. A capture carries raw egress addresses; a candidate
  config is production topology. Neither belongs in source control.
- **The dated evidence record:** a copy of
  `docs/infra/fly-right-sizing-evidence-template.md` filled in and committed
  to the implementation branch as `docs/infra/fly-right-sizing-YYYY-MM-DD.md`.
  It carries **counts, types, sizes and one-way fingerprints only** — never a
  raw IP, a token, a secret value or a production request body.
- **The task comment:** each change is summarised on task `2de2673e` with the
  commit, the evidence and the outcome.

## 11. Open items that block this runbook from completing the task

1. **AC2/AC3 trials** need Quinn's production window and Tom's accepted
   thresholds. Not started.
2. **AC4 egress** needs the allowlist and dependency-owner facts. Unresolved.
3. **The CLI produces a PLAN; it never mutates.** `delete-machine` and
   `deallocate-egress` authorise a plan and write it out. Executing the
   provider change is the operator's step, under the window.
4. **The free-tier question is answered negatively** for this topology. Tom
   decides whether "roughly halved" is the acceptable outcome.
