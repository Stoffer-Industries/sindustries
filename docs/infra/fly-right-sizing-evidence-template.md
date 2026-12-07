# Fly right-sizing — evidence record template

**Status:** template for task `2de2673e-58e1-4eff-86c3-625fb9ba5cb8` (AC1–AC6).
**Copy this file to `docs/infra/fly-right-sizing-YYYY-MM-DD.md` after each window and fill it in.**
**Replace every `<...>` placeholder. Keep the section order stable so consecutive records diff line-by-line.**

The runbook is [`docs/runbooks/fly-right-sizing.md`](../runbooks/fly-right-sizing.md). This
file is the record; that file is the procedure.

**Redaction rule.** A committed record carries **counts, types, sizes, ids that
prove a target, timestamps and one-way fingerprints only**. Never commit a raw
IP address, a token, a secret value, a production request body, or a candidate
config. The shipped evidence builder refuses a document containing a raw
address, so a record with one is not a record — it is a leak.

---

## Header

| Field | Value |
| --- | --- |
| Record date (UTC) | `<YYYY-MM-DD>` |
| Record date (NZST) | `<YYYY-MM-DD NZST>` |
| Task | `2de2673e-58e1-4eff-86c3-625fb9ba5cb8` |
| Implementation branch / commit | `<branch> @ <short SHA>` |
| Operator (window owner) | `<name>` |
| Decision owner | `<name>` |
| Window start / end (UTC) | `<ISO-8601>` / `<ISO-8601>` |
| Surface | `<platform | health-probe | egress | inventory>` |
| Change type | `<apply | retain | deallocate>` |
| Rollback exercised? | `<yes | no>` |
| Outcome | `<pass | fail | retain | unresolved>` |

## The chain

One row per change. Every change has all five cells filled, including a
change that was retained or rolled back.

| Step | Record |
| --- | --- |
| **preRead** | capture at `<ISO-8601>`, release `<release-id>`, Machines `<ids>`, sizes `<mb>`, restarts/OOMs `<counts>`, egress fingerprints `<fingerprints>`, health routes `<route list>` |
| **decision** | `<apply 1024 MB | retain 2048 MB | deallocate egress | no change>` and the reason `<one line>` |
| **action** | `<exact command or provider call>` |
| **postRead** | capture at `<ISO-8601>`, release `<release-id>`, restarts/OOMs `<counts>`, memory headroom `<observed>`, health `<route list>` |
| **rollback** | `<exact command or provider call>` and where the rollback artefact lives `<path or "n/a — retained">`. For a Machine deletion the rollback is a recreate path and it carries `app`, `machineId`, `region` and `memoryMb`; for an egress deallocation it carries `app`, `fingerprints` and the `allowlistChange` the new address forces (runbook §9). The preflight refuses a rollback that does not. |

## Preflight result

Paste the JSON `preflight` printed. `ok: true` is the only state that carries a
nonce; a non-empty `blockers` array is the record of what stopped the change.

```json
{
  "ok": false,
  "environment": "<production|staging>",
  "blockers": [
    { "code": "<blocker-code>", "message": "<why>" }
  ],
  "nonce": ""
}
```

The `environment` is the scope the preflight was made in. It is part of the
nonce, so a nonce minted in one environment does not authorise a change in
the other, and the plan the CLI writes records the environment it was made
for.

## Inventory evidence (`inventory`)

The shape `right-size-fly.mjs inventory --out` writes. Machine entries are the
provider-native fields plus the classification and its evidence line.

```json
{
  "schemaVersion": 1,
  "capturedAt": "<ISO-8601>",
  "organisation": "<organisation name>",
  "apps": [
    {
      "name": "<fly app name>",
      "declared": true,
      "machines": [
        {
          "id": "<provider machine id>",
          "app": "<fly app name>",
          "state": "<started | stopped | destroyed | ...>",
          "release": "<release id>",
          "processGroup": "<process group>",
          "memoryMb": 0,
          "createdAt": "<ISO-8601>",
          "image": "<image reference>",
          "classification": "<declared-runtime | canary | stale | unknown>",
          "evidence": ["<one line per reason>"]
        }
      ],
      "egress": {
        "fingerprints": ["<sha256 prefix>"],
        "owners": ["<dependency owner>"],
        "allowlistedFingerprints": ["<sha256 prefix>"],
        "decision": "<retain | deallocate | unresolved>",
        "reason": "<one line>"
      }
    }
  ],
  "change": null,
  "billing": null
}
```

**The classification is the decision surface.** `stale` and `canary` are the
only removable classifications; `declared-runtime` is the runtime of a
declared app; `unknown` means the evidence did not classify it, which is not
the same as removable. `egress.decision` is `unresolved` until a dependency
owner confirms the allocation is unused and no fingerprint is allowlisted.

## Reconciliation (`reconcile`)

The shape `right-size-fly.mjs reconcile --out` writes. The two eligibility
verdicts are separate questions and both belong in the record.

```json
{
  "schemaVersion": 1,
  "generatedAt": "<ISO-8601>",
  "organisation": "<organisation name>",
  "capturedAt": "<ISO-8601>",
  "apps": [
    {
      "name": "<fly app name>",
      "declared": true,
      "machines": [ { "id": "<id>", "state": "<state>", "memoryMb": 0, "processGroup": "<group>", "classification": "<classification>" } ],
      "egress": {
        "allocationCount": 0,
        "types": { "<egress type>": 0 },
        "decision": "<retain | deallocate | unresolved>",
        "reason": "<one line>"
      },
      "differences": []
    }
  ],
  "totals": {
    "apps": 0,
    "machines": 0,
    "startedMachines": 0,
    "stoppedMachines": 0,
    "egressAllocations": 0,
    "staticEgressAllocations": 0,
    "liveMemoryMb": 0
  },
  "cost": {
    "facts": { "source": "https://docs.fly.io/about/pricing", "readAt": "<YYYY-MM-DD>", "currency": "USD" },
    "compute": { "status": "<priced | unresolved>", "usd": 0, "startedMachineCount": 0, "items": [] },
    "egress": { "status": "<priced | unresolved>", "usd": 0, "items": [] },
    "unresolved": ["<extensions, data transfer, certificates, support, stopped rootfs — the invoice is the only source>"]
  },
  "eligibility": {
    "plan": "<plan the allowance is evaluated against>",
    "allowance": {
      "monthlyCreditUsd": 5,
      "machineLimit": 3,
      "creditCovers": ["<...>"],
      "creditExcludes": ["<...>"],
      "source": "https://docs.fly.io/about/pricing",
      "readAt": "<YYYY-MM-DD>"
    },
    "compute": { "status": "<eligible | ineligible>", "runningMachineCount": 0, "monthlyComputeUsd": 0, "reasons": ["<...>"] },
    "account": { "status": "<eligible | ineligible>", "reasons": ["<...>"] }
  },
  "notes": ["<the record's own caveats>"]
}
```

**Read `cost` as a floor.** `unresolved` is not zero. The estimate excludes
extensions, data transfer, certificates, the support plan and the rootfs size
of a stopped Machine, because the invoice is the only source for those.

**Read the two eligibility verdicts separately.** `compute` asks whether the
live compute fits the free allowance. `account` asks whether the whole account
can be free — and the free credit does not cover static egress IPs,
extensions or support plans, so a topology can pass `compute` and still fail
`account`. Which plan the organisation is actually on is not exposed by the
API; the record says so rather than implying a plan it cannot read.

## Verification record (`verify`)

The shape `right-size-fly.mjs verify --out` writes. A section that could not
be read is `unresolved` — an unread section is not an empty one.

**The post-read INPUT** is the file `--post-read` names. It is the same read
as the pre-read, and it is judged, not only filed:

```json
{
  "capturedAt": "<ISO-8601>",
  "organisation": "<the Fly organisation slug the read was taken in>",
  "health":  { "routes": [{ "path": "/__status", "ok": true }] },
  "topology": { "apps": [{ "name": "<app>", "machineCount": 1 }] },
  "events":  { "ooms": 0, "restarts": 0 },
  "memory":  { "limitMb": 256, "peakWorkingSetMb": 180 }
}
```

- `health` — every route must be `ok: true`. A route that is not is a failed
  trial, not a note.
- `organisation` — the organisation the read was taken in. It must be the
  organisation the evidence document describes, and it must be named at all:
  a read of another organisation is a read of another organisation, however
  healthy and stable it looks, so a mismatch is a BLOCKER
  (`post-read-organisation-mismatch`) and an unnamed read is a BLOCKER
  (`post-read-organisation-unknown`). A pre-change read that names no
  organisation leaves the match unprovable (`post-read-organisation-unprovable`).
- `topology.apps` — the apps the read covered. It must name EVERY app the
  pre-change read covered: a read that skips an app says nothing about that
  app, so it cannot verify the change to it (`post-read-app-absent`). Read
  the whole organisation, exactly as the pre-change read did.
- `capturedAt` — the moment the post-change read was taken. It must be AFTER
  the capture time of the pre-change read (the evidence document's own
  `capturedAt`). A read taken at or before it describes the organisation as
  it was BEFORE the change, so it proves nothing about it: that is a
  BLOCKER (`post-read-not-after-change`). A capture time that cannot be read
  leaves the order unprovable (`post-read-order-unprovable`).
- `events` — the OOM and restart counts SINCE the pre-read, so a Machine that
  restarted before the trial is not counted against it.
- `memory` — the Machine's limit and the peak working set observed under
  representative load. The threshold is the operator's judgement (only Tom
  accepts it, and it differs per surface), so the record carries the numbers
  and names that judgement `unjudged`.
- A section that is missing, empty or carries no counters is a BLOCKER
  (`post-read-incomplete`), because an unread section proves nothing.

`verify` exits non-zero when the verification fails, and still writes the
record: a failed trial is the evidence of a failed trial.

```json
{
  "schemaVersion": 1,
  "capturedAt": "<ISO-8601>",
  "organisation": "<organisation name>",
  "apps": [],
  "change": {
    "verifiedAt": "<ISO-8601>",
    "verification": {
      "status": "<verified | failed>",
      "judged": ["availability", "stability", "completeness", "chronology", "identity", "coverage"],
      "unjudged": ["headroom-threshold"],
      "preReadCapturedAt": "<ISO-8601>",
      "postReadCapturedAt": "<ISO-8601>",
      "organisation": "<the organisation the change was made in>",
      "postReadOrganisation": "<the organisation the post-change read describes>",
      "headroom": { "limitMb": 256, "peakWorkingSetMb": 180, "peakRatio": 0.703 },
      "blockers": []
    },
    "postRead": {
      "health":   { "status": "<read | unresolved>", "reason": "<if unresolved>", "value": [] },
      "topology": { "status": "<read | unresolved>", "reason": "<if unresolved>", "value": [] },
      "events":   { "status": "<read | unresolved>", "reason": "<if unresolved>", "value": [] },
      "memory":   { "status": "<read | unresolved>", "reason": "<if unresolved>", "value": [] }
    }
  },
  "billing": null
}
```

## Per-AC observation checklists

Fill the rows that this record covers. An unrun observation is `not run`, with
the reason — never a blank.

**AC1 — inventory and delete safety**

| Observation | Result |
| --- | --- |
| Every organisation app captured (name, Machines, releases, egress) | `<...>` |
| Every Machine classified (`declared-runtime` / `canary` / `stale` / `unknown`) | `<...>` |
| Stopped Machines assessed as rollback material or cleanup material | `<...>` |
| No declared-runtime Machine marked removable | `<yes>` |
| Cleanup candidates and the evidence for each | `<count>` |

**AC2 — probe at 256 MB**

| Observation | Result |
| --- | --- |
| Candidate diff is VM-memory only | `<true / false>` |
| Startup clean | `<...>` |
| `/healthz` and `/metrics` healthy | `<...>` |
| Two production Fly-probe cycles | `<...>` |
| One hourly DB-probe cycle | `<...>` |
| Telemetry intact | `<...>` |
| Restart count and OOM events | `<...>` |
| Peak working set and headroom vs the 80% threshold | `<...>` |
| Decision | `<apply 256 MB | retain 512 MB>` |

**AC3 — platform at 1 GB**

| Observation | Result |
| --- | --- |
| Candidate diff is VM-memory only | `<true / false>` |
| Every supervisor child healthy | `<...>` |
| `/__status` | `<...>` |
| Fly checks | `<...>` |
| Authenticated read | `<...>` |
| Reversible write (which one, and why it is reversible) | `<...>` |
| Queue enqueue-to-consume | `<...>` |
| Restart count and OOM events | `<...>` |
| Peak working set and headroom vs the 80% threshold | `<...>` |
| Decision | `<apply 1 GB | retain 2 GB>` |

**AC4 — egress**

| Observation | Result |
| --- | --- |
| Dependency owner named for every allocation | `<...>` |
| Fingerprints compared against the live allowlists | `<...>` |
| Allowlisted allocations retained | `<...>` |
| Before/after fingerprints recorded | `<...>` |
| Production connectivity proven after the change | `<...>` |
| Allowlist change needed after reallocation (new address) | `<...>` |
| Decision | `<deallocate <app> | retain <app>>` |

**AC5 — topology, billing and free tier**

| Observation | Result |
| --- | --- |
| Declared topology source (`topologySource` in the reconciliation record) | `<derived | file: <path>>` |
| Live vs declared topology reconciled (counts, sizes, egress) | `<...>` |
| Compute cost | `<$...>` |
| Static egress cost | `<$...>` |
| Floor and what is still unresolved | `<...>` |
| Compute eligibility | `<eligible | ineligible>` |
| Account eligibility | `<eligible | ineligible>` |
| Free tier reachable? | `<yes | no — because <...>>` |

**AC6 — availability, guards and recovery**

| Observation | Result |
| --- | --- |
| Production available throughout (no failed health route in the window) | `<...>` |
| Pre-change read-back recorded | `<...>` |
| Rollback path recorded and exercised or proven unused | `<...>` |
| Post-change health verification recorded | `<...>` |
| Staging-only changes cannot target production | `<...>` |
| Cleanup recoverable (or proven irreversible and therefore not attempted) | `<...>` |

## Decision record

One paragraph, written for someone reading this in six months:

```
<What changed, what it cost, what was decided, and what the next reader must
know before acting. If the answer was "retain", say so plainly and say why.>
```

## Open items carried forward

| Item | Owner | Blocking? |
| --- | --- | --- |
| `<...>` | `<...>` | `<yes / no>` |
