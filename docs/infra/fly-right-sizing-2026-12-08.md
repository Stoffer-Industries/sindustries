# Fly right-sizing — evidence record 2026-12-08

**Status:** evidence record for task `2de2673e-58e1-4eff-86c3-625fb9ba5cb8`
(AC1, AC5). **Read-only window: no provider mutation of any kind was made** —
no deploy, no resize, no restart, no Machine deletion, no IP deallocation. The
approved tech design assigns the mutation window to Quinn
(`docs/specs/right-size-fly-infrastructure-tech-design.md`, section
"`.openclaw` and operator boundary"), so this record covers only the part that
the repository and a read-only capture can settle.

**Source:** `infra/cloud/scripts/right-size-fly.mjs capture` →
`inventory --topology derived` → `reconcile --topology derived` against the
live Fly organisation, captured `2026-12-07T15:33:02.249Z` and reconciled `2026-12-07T15:33:06.672Z`.
The capture, the evidence JSON and the reconciliation JSON stay outside the
repository (mode 0600 — a capture carries raw egress addresses); this record is
the committed artefact, per runbook section 10.

**Naming:** the file name carries the NZDT date of the window; every timestamp
in this record is UTC.

**Redaction.** This record carries counts, types, sizes, provider Machine ids,
release ids and one-way egress fingerprints only. No raw IP address, token,
secret value or production request body appears in it — the build refuses to
write a record that carries one.

**Addendum — the egress audit was corrected after this window.** A second
read-only read of the same organisation at `2026-12-07T19:59:52.553Z` (the
same 9 Machines, the same 14 allocations) found that the egress audit in the
JSON excerpts BELOW was produced before commit `ab3e2d7d` and counted every
address an app holds, including the shared IPv4 and the anycast IPv6 that
ship with every app and cannot be deallocated. The corrected reading is in
**"## Addendum — the corrected egress audit"** at the end of this record.
Everything else in this record — the inventory, the reconciliation, the
prices, the eligibility verdicts — is unchanged by that fix and still stands.

---

## Header

| Field | Value |
| --- | --- |
| Record date (UTC) | 2026-12-07 (capture `2026-12-07T15:33:02.249Z`) |
| Record date (NZST) | 2026-12-08 04:33 NZDT |
| Task | `2de2673e-58e1-4eff-86c3-625fb9ba5cb8` |
| Implementation branch / commit | `task-2de2673e-right-size-fly-infra` @ `834b5a5d` |
| Operator (window owner) | Rowan — **read-only capture only**; no mutation window was opened |
| Decision owner | Tom — free-tier success definition, headroom threshold, representative write (all three still open) |
| Window start / end (UTC) | `2026-12-07T15:33:02.249Z` / `2026-12-07T15:33:06.672Z` |
| Surface | `inventory` (organisation-wide: production and staging) |
| Change type | `retain` — no change; the AC1 cleanup hypothesis yields zero candidates |
| Rollback exercised? | `no` — no mutation was made, so no rollback applies |
| Outcome | `retain` — read-only inventory; AC1 finds nothing removable, AC5 is priced but the free-tier question is Tom's |

## The chain

One row per change. This window made no change, so the chain records the
read-only window itself: the pre-read and the post-read are the same read.

| Step | Record |
| --- | --- |
| **preRead** | capture at `2026-12-07T15:33:02.249Z` — 5 apps, 9 Machines (4 started / 5 stopped), 14 egress allocations (4 static), live memory 5120 MB; Machine ids, release ids and egress fingerprints below; health routes not read (no mutation was attempted, so no health route was in the blast radius) |
| **decision** | `no change` — 0 stale and 0 canary Machines, so the AC1 cleanup hypothesis removes nothing; every stopped Machine matches the declared shape of an app the repository declares, which makes it rollback material rather than cleanup material |
| **action** | none — the CLI produced no plan and no provider call was made |
| **postRead** | not applicable — a read-only window has one read, so the post-read is the pre-read (`2026-12-07T15:33:02.249Z`) |
| **rollback** | n/a — retained; no Machine was deleted and no address was released |

## Preflight result

**Not run.** This window authorised no change: `preflight` exists to mint the
confirmation nonce that authorises `delete-machine` / `deallocate-egress`, and
a read-only inventory has nothing to authorise. The shape below keeps the
section stable for a later window; the placeholders mark what does not exist
yet.

```json
{
  "ok": "<not run: this window authorised no change>",
  "environment": "production",
  "blockers": "<not run: preflight mints the confirmation nonce, and no nonce was minted>",
  "nonce": ""
}
```

## Inventory evidence (`inventory`)

The shape `right-size-fly.mjs inventory --out` writes, as produced for this
window. Machine entries are the provider-native fields plus the classification
and its evidence line.

| App | Declared | Machines | Started | Stopped | declared-runtime | canary | stale | unknown | Egress allocations | Egress decision |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `gymtrack-mcp` | yes | 2 | 0 | 2 | 0 | 0 | 0 | 2 | 2 | unresolved |
| `sindustries-health-probe-production` | yes | 2 | 1 | 1 | 1 | 0 | 0 | 1 | 4 | unresolved |
| `sindustries-health-probe-staging` | yes | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 2 | unresolved |
| `sindustries-platform-production` | yes | 2 | 1 | 1 | 1 | 0 | 0 | 1 | 4 | unresolved |
| `sindustries-platform-staging` | yes | 2 | 1 | 1 | 1 | 0 | 0 | 1 | 2 | unresolved |

| Machine id | App | State | Process group | Memory | Classification | Release |
| --- | --- | --- | --- | --- | --- | --- |
| `6837e41ce42628` | `gymtrack-mcp` | stopped | `app` | 1024 MB | unknown | rel_p98o263d4mk323ld |
| `18577d1ad99218` | `gymtrack-mcp` | stopped | `app` | 1024 MB | unknown | rel_p98o263d4mk323ld |
| `8911e0dcee3148` | `sindustries-health-probe-production` | started | `app` | 512 MB | declared-runtime | rel_l716z0lg9xvgzmn8 |
| `82dd151c2035e8` | `sindustries-health-probe-production` | stopped | `app` | 512 MB | unknown | rel_l716z0lg9xvgzmn8 |
| `8d96607b204048` | `sindustries-health-probe-staging` | started | `app` | 512 MB | declared-runtime | rel_v6gwzpwq8m0m29ok |
| `8d99670f11de08` | `sindustries-platform-production` | started | `platform` | 2048 MB | declared-runtime | rel_8ld7y4lmok992nwo |
| `83dd10da117278` | `sindustries-platform-production` | stopped | `platform` | 2048 MB | unknown | rel_8ld7y4lmok992nwo |
| `84eed25a455e48` | `sindustries-platform-staging` | stopped | `platform` | 2048 MB | unknown | rel_gop4y7emnjwnzn89 |
| `80ee91ef596748` | `sindustries-platform-staging` | started | `platform` | 2048 MB | declared-runtime | rel_gop4y7emnjwnzn89 |

```json
{
  "schemaVersion": 1,
  "capturedAt": "2026-12-07T15:33:02.249Z",
  "organisation": "personal",
  "apps": [
    {
      "name": "gymtrack-mcp",
      "declared": true,
      "machines": [
        {
          "id": "6837e41ce42628",
          "app": "gymtrack-mcp",
          "state": "stopped",
          "release": "rel_p98o263d4mk323ld",
          "processGroup": "app",
          "memoryMb": 1024,
          "createdAt": "2026-11-26T01:48:20Z",
          "image": "gymtrack-mcp",
          "classification": "unknown",
          "evidence": [
            "machine 6837e41ce42628 is stopped but matches the declared runtime shape of app \"gymtrack-mcp\"; a stopped machine of a declared app is rollback material, not proof of staleness"
          ]
        },
        {
          "id": "18577d1ad99218",
          "app": "gymtrack-mcp",
          "state": "stopped",
          "release": "rel_p98o263d4mk323ld",
          "processGroup": "app",
          "memoryMb": 1024,
          "createdAt": "2026-09-24T06:47:07Z",
          "image": "gymtrack-mcp",
          "classification": "unknown",
          "evidence": [
            "machine 18577d1ad99218 is stopped but matches the declared runtime shape of app \"gymtrack-mcp\"; a stopped machine of a declared app is rollback material, not proof of staleness"
          ]
        }
      ],
      "egress": {
        "fingerprints": [
          "0ffd366e57ea5cd5",
          "3a428ed72bce0fba"
        ],
        "owners": [],
        "allowlistedFingerprints": [],
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
      }
    },
    {
      "name": "sindustries-health-probe-production",
      "declared": true,
      "machines": [
        {
          "id": "8911e0dcee3148",
          "app": "sindustries-health-probe-production",
          "state": "started",
          "release": "rel_l716z0lg9xvgzmn8",
          "processGroup": "app",
          "memoryMb": 512,
          "createdAt": "2026-11-16T10:10:14Z",
          "image": "sindustries-health-probe-production",
          "classification": "declared-runtime",
          "evidence": [
            "machine 8911e0dcee3148 is the declared runtime of app \"sindustries-health-probe-production\" (process group app, 512 MB)"
          ]
        },
        {
          "id": "82dd151c2035e8",
          "app": "sindustries-health-probe-production",
          "state": "stopped",
          "release": "rel_l716z0lg9xvgzmn8",
          "processGroup": "app",
          "memoryMb": 512,
          "createdAt": "2026-11-16T10:09:49Z",
          "image": "sindustries-health-probe-production",
          "classification": "unknown",
          "evidence": [
            "machine 82dd151c2035e8 is stopped but matches the declared runtime shape of app \"sindustries-health-probe-production\"; a stopped machine of a declared app is rollback material, not proof of staleness"
          ]
        }
      ],
      "egress": {
        "fingerprints": [
          "48f3b87be499549a",
          "ac294179d43bcccb",
          "aef31db29d65184f",
          "68225110b31a1afc"
        ],
        "owners": [],
        "allowlistedFingerprints": [],
        "decision": "unresolved",
        "reason": "4 of 4 address(es) have no owner confirmation that they are unused"
      }
    },
    {
      "name": "sindustries-health-probe-staging",
      "declared": true,
      "machines": [
        {
          "id": "8d96607b204048",
          "app": "sindustries-health-probe-staging",
          "state": "started",
          "release": "rel_v6gwzpwq8m0m29ok",
          "processGroup": "app",
          "memoryMb": 512,
          "createdAt": "2026-12-07T10:05:33Z",
          "image": "sindustries-health-probe-staging",
          "classification": "declared-runtime",
          "evidence": [
            "machine 8d96607b204048 is the declared runtime of app \"sindustries-health-probe-staging\" (process group app, 512 MB)"
          ]
        }
      ],
      "egress": {
        "fingerprints": [
          "281717fb518b50db",
          "9ce49844d8a0440b"
        ],
        "owners": [],
        "allowlistedFingerprints": [],
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
      }
    },
    {
      "name": "sindustries-platform-production",
      "declared": true,
      "machines": [
        {
          "id": "8d99670f11de08",
          "app": "sindustries-platform-production",
          "state": "started",
          "release": "rel_8ld7y4lmok992nwo",
          "processGroup": "platform",
          "memoryMb": 2048,
          "createdAt": "2026-11-16T10:03:58Z",
          "image": "sindustries-platform-production",
          "classification": "declared-runtime",
          "evidence": [
            "machine 8d99670f11de08 is the declared runtime of app \"sindustries-platform-production\" (process group platform, 2048 MB)"
          ]
        },
        {
          "id": "83dd10da117278",
          "app": "sindustries-platform-production",
          "state": "stopped",
          "release": "rel_8ld7y4lmok992nwo",
          "processGroup": "platform",
          "memoryMb": 2048,
          "createdAt": "2026-11-16T10:03:45Z",
          "image": "sindustries-platform-production",
          "classification": "unknown",
          "evidence": [
            "machine 83dd10da117278 is stopped but matches the declared runtime shape of app \"sindustries-platform-production\"; a stopped machine of a declared app is rollback material, not proof of staleness"
          ]
        }
      ],
      "egress": {
        "fingerprints": [
          "6af0d4d04f26392e",
          "4c4f88f8eccecfd0",
          "55679b951e2d611d",
          "652b0710adf22256"
        ],
        "owners": [],
        "allowlistedFingerprints": [],
        "decision": "unresolved",
        "reason": "4 of 4 address(es) have no owner confirmation that they are unused"
      }
    },
    {
      "name": "sindustries-platform-staging",
      "declared": true,
      "machines": [
        {
          "id": "84eed25a455e48",
          "app": "sindustries-platform-staging",
          "state": "stopped",
          "release": "rel_gop4y7emnjwnzn89",
          "processGroup": "platform",
          "memoryMb": 2048,
          "createdAt": "2026-11-07T08:32:56Z",
          "image": "sindustries-platform-staging",
          "classification": "unknown",
          "evidence": [
            "machine 84eed25a455e48 is stopped but matches the declared runtime shape of app \"sindustries-platform-staging\"; a stopped machine of a declared app is rollback material, not proof of staleness"
          ]
        },
        {
          "id": "80ee91ef596748",
          "app": "sindustries-platform-staging",
          "state": "started",
          "release": "rel_gop4y7emnjwnzn89",
          "processGroup": "platform",
          "memoryMb": 2048,
          "createdAt": "2026-11-26T07:21:57Z",
          "image": "sindustries-platform-staging",
          "classification": "declared-runtime",
          "evidence": [
            "machine 80ee91ef596748 is the declared runtime of app \"sindustries-platform-staging\" (process group platform, 2048 MB)"
          ]
        }
      ],
      "egress": {
        "fingerprints": [
          "83c5375a662d94b1",
          "0cf2d2ec2530cb67"
        ],
        "owners": [],
        "allowlistedFingerprints": [],
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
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
the same as removable. `egress.decision` is `unresolved` for every app: no
dependency owner has confirmed that an allocation is unused and no
fingerprint has been matched against a live allowlist, so **no allocation is
removable on this evidence** (AC4 open).

## Reconciliation (`reconcile`)

The shape `right-size-fly.mjs reconcile --out` writes. The two eligibility
verdicts are separate questions and both belong in the record.

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-07T15:33:06.672Z",
  "organisation": "personal",
  "capturedAt": "2026-12-07T15:33:02.249Z",
  "topologySource": {
    "kind": "derived",
    "derivedFrom": [
      "infra/cloud/fly/platform.fly.toml",
      "infra/cloud/observability/health-probe/fly.toml",
      "services/gymtrack-mcp/fly.toml"
    ]
  },
  "apps": [
    {
      "name": "gymtrack-mcp",
      "declared": true,
      "declaredProcessGroups": [
        {
          "name": "app",
          "memoryMb": 1024
        }
      ],
      "machineCount": 2,
      "startedMachineCount": 0,
      "stoppedMachineCount": 2,
      "classifications": {
        "declared-runtime": 0,
        "canary": 0,
        "stale": 0,
        "unknown": 2
      },
      "liveMemoryMb": 0,
      "machines": [
        {
          "id": "6837e41ce42628",
          "app": "gymtrack-mcp",
          "state": "stopped",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 1024,
          "processGroup": "app",
          "classification": "unknown"
        },
        {
          "id": "18577d1ad99218",
          "app": "gymtrack-mcp",
          "state": "stopped",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 1024,
          "processGroup": "app",
          "classification": "unknown"
        }
      ],
      "egress": {
        "allocationCount": 2,
        "types": {
          "v6": 1,
          "shared_v4": 1
        },
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
      },
      "differences": [
        "2 stopped Machine(s) of \"gymtrack-mcp\" match the declared shape: rollback material that still bills its rootfs",
        "the egress of \"gymtrack-mcp\" is unresolved: 2 of 2 address(es) have no owner confirmation that they are unused"
      ]
    },
    {
      "name": "sindustries-health-probe-production",
      "declared": true,
      "declaredProcessGroups": [
        {
          "name": "app",
          "memoryMb": 512
        }
      ],
      "machineCount": 2,
      "startedMachineCount": 1,
      "stoppedMachineCount": 1,
      "classifications": {
        "declared-runtime": 1,
        "canary": 0,
        "stale": 0,
        "unknown": 1
      },
      "liveMemoryMb": 512,
      "machines": [
        {
          "id": "8911e0dcee3148",
          "app": "sindustries-health-probe-production",
          "state": "started",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 512,
          "processGroup": "app",
          "classification": "declared-runtime"
        },
        {
          "id": "82dd151c2035e8",
          "app": "sindustries-health-probe-production",
          "state": "stopped",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 512,
          "processGroup": "app",
          "classification": "unknown"
        }
      ],
      "egress": {
        "allocationCount": 4,
        "types": {
          "v6": 1,
          "shared_v4": 1,
          "egress_v4": 1,
          "egress_v6": 1
        },
        "decision": "unresolved",
        "reason": "4 of 4 address(es) have no owner confirmation that they are unused"
      },
      "differences": [
        "1 stopped Machine(s) of \"sindustries-health-probe-production\" match the declared shape: rollback material that still bills its rootfs",
        "the egress of \"sindustries-health-probe-production\" is unresolved: 4 of 4 address(es) have no owner confirmation that they are unused"
      ]
    },
    {
      "name": "sindustries-health-probe-staging",
      "declared": true,
      "declaredProcessGroups": [
        {
          "name": "app",
          "memoryMb": 512
        }
      ],
      "machineCount": 1,
      "startedMachineCount": 1,
      "stoppedMachineCount": 0,
      "classifications": {
        "declared-runtime": 1,
        "canary": 0,
        "stale": 0,
        "unknown": 0
      },
      "liveMemoryMb": 512,
      "machines": [
        {
          "id": "8d96607b204048",
          "app": "sindustries-health-probe-staging",
          "state": "started",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 512,
          "processGroup": "app",
          "classification": "declared-runtime"
        }
      ],
      "egress": {
        "allocationCount": 2,
        "types": {
          "v6": 1,
          "shared_v4": 1
        },
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
      },
      "differences": [
        "the egress of \"sindustries-health-probe-staging\" is unresolved: 2 of 2 address(es) have no owner confirmation that they are unused"
      ]
    },
    {
      "name": "sindustries-platform-production",
      "declared": true,
      "declaredProcessGroups": [
        {
          "name": "platform",
          "memoryMb": 2048
        }
      ],
      "machineCount": 2,
      "startedMachineCount": 1,
      "stoppedMachineCount": 1,
      "classifications": {
        "declared-runtime": 1,
        "canary": 0,
        "stale": 0,
        "unknown": 1
      },
      "liveMemoryMb": 2048,
      "machines": [
        {
          "id": "8d99670f11de08",
          "app": "sindustries-platform-production",
          "state": "started",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "processGroup": "platform",
          "classification": "declared-runtime"
        },
        {
          "id": "83dd10da117278",
          "app": "sindustries-platform-production",
          "state": "stopped",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "processGroup": "platform",
          "classification": "unknown"
        }
      ],
      "egress": {
        "allocationCount": 4,
        "types": {
          "v6": 1,
          "shared_v4": 1,
          "egress_v4": 1,
          "egress_v6": 1
        },
        "decision": "unresolved",
        "reason": "4 of 4 address(es) have no owner confirmation that they are unused"
      },
      "differences": [
        "1 stopped Machine(s) of \"sindustries-platform-production\" match the declared shape: rollback material that still bills its rootfs",
        "the egress of \"sindustries-platform-production\" is unresolved: 4 of 4 address(es) have no owner confirmation that they are unused"
      ]
    },
    {
      "name": "sindustries-platform-staging",
      "declared": true,
      "declaredProcessGroups": [
        {
          "name": "platform",
          "memoryMb": 2048
        }
      ],
      "machineCount": 2,
      "startedMachineCount": 1,
      "stoppedMachineCount": 1,
      "classifications": {
        "declared-runtime": 1,
        "canary": 0,
        "stale": 0,
        "unknown": 1
      },
      "liveMemoryMb": 2048,
      "machines": [
        {
          "id": "84eed25a455e48",
          "app": "sindustries-platform-staging",
          "state": "stopped",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "processGroup": "platform",
          "classification": "unknown"
        },
        {
          "id": "80ee91ef596748",
          "app": "sindustries-platform-staging",
          "state": "started",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "processGroup": "platform",
          "classification": "declared-runtime"
        }
      ],
      "egress": {
        "allocationCount": 2,
        "types": {
          "v6": 1,
          "shared_v4": 1
        },
        "decision": "unresolved",
        "reason": "2 of 2 address(es) have no owner confirmation that they are unused"
      },
      "differences": [
        "1 stopped Machine(s) of \"sindustries-platform-staging\" match the declared shape: rollback material that still bills its rootfs",
        "the egress of \"sindustries-platform-staging\" is unresolved: 2 of 2 address(es) have no owner confirmation that they are unused"
      ]
    }
  ],
  "totals": {
    "apps": 5,
    "machines": 9,
    "startedMachines": 4,
    "stoppedMachines": 5,
    "egressAllocations": 14,
    "staticEgressAllocations": 4,
    "liveMemoryMb": 5120
  },
  "cost": {
    "facts": {
      "source": "https://docs.fly.io/about/pricing",
      "readAt": "2026-12-08",
      "currency": "USD"
    },
    "compute": {
      "status": "priced",
      "usd": 32.76,
      "startedMachineCount": 4,
      "items": [
        {
          "machineId": "8911e0dcee3148",
          "app": "sindustries-health-probe-production",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 512,
          "usd": 3.69,
          "basis": "the published price of a shared-1x Machine with 512 MB"
        },
        {
          "machineId": "8d96607b204048",
          "app": "sindustries-health-probe-staging",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 512,
          "usd": 3.69,
          "basis": "the published price of a shared-1x Machine with 512 MB"
        },
        {
          "machineId": "8d99670f11de08",
          "app": "sindustries-platform-production",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "usd": 12.69,
          "basis": "the shared-1x base price plus 1.75 GB of additional RAM at $6/GB/month"
        },
        {
          "machineId": "80ee91ef596748",
          "app": "sindustries-platform-staging",
          "cpuKind": "shared",
          "cpus": 1,
          "memoryMb": 2048,
          "usd": 12.69,
          "basis": "the shared-1x base price plus 1.75 GB of additional RAM at $6/GB/month"
        }
      ]
    },
    "egress": {
      "status": "priced",
      "usd": 14.4,
      "items": [
        {
          "type": "v6",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "shared_v4",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "v6",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "shared_v4",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "egress_v4",
          "usd": 3.6,
          "basis": "a static egress IP"
        },
        {
          "type": "egress_v6",
          "usd": 3.6,
          "basis": "a static egress IP"
        },
        {
          "type": "v6",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "shared_v4",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "v6",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "shared_v4",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "egress_v4",
          "usd": 3.6,
          "basis": "a static egress IP"
        },
        {
          "type": "egress_v6",
          "usd": 3.6,
          "basis": "a static egress IP"
        },
        {
          "type": "v6",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        },
        {
          "type": "shared_v4",
          "usd": 0,
          "basis": "a shared IPv4 or anycast IPv6 address, which every plan includes"
        }
      ]
    },
    "stoppedMachines": {
      "status": "unresolved",
      "count": 5,
      "usd": null,
      "basis": "the provider does not expose the rootfs size of a stopped Machine, so its $0.15/GB/month charge cannot be read"
    },
    "extensions": {
      "status": "unresolved",
      "usd": null,
      "basis": "Fly bills extensions such as Upstash at the provider list price; only the invoice says what they cost"
    },
    "dataTransfer": {
      "status": "unresolved",
      "usd": null,
      "basis": "outbound data volume is only visible on the invoice"
    },
    "certificates": {
      "status": "unresolved",
      "usd": null,
      "basis": "the certificate count is not exposed by the Machine inventory"
    },
    "support": {
      "status": "unresolved",
      "usd": null,
      "basis": "the organisation support plan is not exposed by the API"
    },
    "floorUsd": 47.16,
    "floorMeans": "the compute and egress charges that could be read from the live topology; every other section is named as unresolved above"
  },
  "eligibility": {
    "plan": "free",
    "allowance": {
      "monthlyCreditUsd": 5,
      "machineLimit": 3,
      "creditCovers": [
        "machines",
        "volumes",
        "data-transfer",
        "sprites",
        "managed-postgres-developer"
      ],
      "creditExcludes": [
        "static-egress-ip",
        "dedicated-ipv4",
        "extensions",
        "support-plans",
        "ssl-certificates"
      ],
      "source": "https://docs.fly.io/about/pricing",
      "readAt": "2026-12-08"
    },
    "compute": {
      "status": "ineligible",
      "runningMachineCount": 4,
      "monthlyComputeUsd": 32.76,
      "reasons": [
        "the live compute costs $32.76/month, above the $5/month the free plan includes",
        "4 running Machines are above the free plan limit of 3 Machines"
      ]
    },
    "account": {
      "status": "ineligible",
      "reasons": [
        "the live compute costs $32.76/month, above the $5/month the free plan includes",
        "4 running Machines are above the free plan limit of 3 Machines",
        "4 static egress IPs cost $14.4/month and the free plan credit does not cover static egress IPs"
      ]
    }
  },
  "notes": [
    "the estimate is a floor: extensions, data transfer, certificates, the support plan and the rootfs size of a stopped Machine are named as unresolved in `cost`",
    "the eligibility verdict is computed against the free-tier allowance; the plan the organisation is actually on is not exposed by the API",
    "compute eligibility and account eligibility are reported separately because the free plan credit does not cover static egress IPs, extensions or support plans"
  ]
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

- the estimate is a floor: extensions, data transfer, certificates, the support plan and the rootfs size of a stopped Machine are named as unresolved in `cost`
- the eligibility verdict is computed against the free-tier allowance; the plan the organisation is actually on is not exposed by the API
- compute eligibility and account eligibility are reported separately because the free plan credit does not cover static egress IPs, extensions or support plans

## Verification record (`verify`)

**Not run.** `verify` appends the post-change read to an evidence record after
a mutation. This window changed nothing, so there is no post-change read to
append. The shape below keeps the section stable for the first mutation
window.

```json
{
  "schemaVersion": 1,
  "capturedAt": "<not run: this window made no change>",
  "organisation": "personal",
  "apps": [],
  "change": {
    "verifiedAt": "<not run: this window made no change>",
    "postRead": {
      "health":   { "status": "<not run>", "reason": "no change was made", "value": [] },
      "topology": { "status": "<not run>", "reason": "no change was made", "value": [] },
      "events":   { "status": "<not run>", "reason": "no change was made", "value": [] },
      "memory":   { "status": "<not run>", "reason": "no change was made", "value": [] }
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
| Every organisation app captured (name, Machines, releases, egress) | yes — 5 apps, 9 Machines, 14 egress allocations |
| Every Machine classified (`declared-runtime` / `canary` / `stale` / `unknown`) | yes — 4 declared-runtime, 0 canary, 0 stale, 5 unknown |
| Stopped Machines assessed as rollback material or cleanup material | yes — 5 stopped Machines; every one matches the declared shape of a declared app, so all are rollback material |
| No declared-runtime Machine marked removable | yes |
| Cleanup candidates and the evidence for each | **0** — the `stale`/`canary` sets are empty, so the AC1 cleanup hypothesis removes nothing |

**AC2 — probe at 256 MB**

| Observation | Result |
| --- | --- |
| Candidate diff is VM-memory only | not run — no candidate was rendered in this window; the renderer proof for the 256 MB candidate is in the runbook's Procedure B and is not exercised here |
| Startup clean | not run — no trial |
| `/healthz` and `/metrics` healthy | not run — no trial |
| Two production Fly-probe cycles | not run — no trial |
| One hourly DB-probe cycle | not run — no trial |
| Telemetry intact | not run — no trial |
| Restart count and OOM events | not run — no trial |
| Peak working set and headroom vs the 80% threshold | not run — no trial, and Tom has not yet accepted the threshold |
| Decision | **not run** — blocked on Quinn's production window and Tom's headroom threshold |

**AC3 — platform at 1 GB**

| Observation | Result |
| --- | --- |
| Candidate diff is VM-memory only | not run — no candidate was rendered in this window |
| Every supervisor child healthy | not run — no trial |
| `/__status` | not run — no trial |
| Fly checks | not run — no trial |
| Authenticated read | not run — no trial |
| Reversible write (which one, and why it is reversible) | not run — no trial; the representative write is one of Tom's three open decisions |
| Queue enqueue-to-consume | not run — no trial |
| Restart count and OOM events | not run — no trial |
| Peak working set and headroom vs the 80% threshold | not run — no trial, and Tom has not yet accepted the threshold |
| Decision | **not run** — blocked on Quinn's production window and Tom's headroom threshold |

**AC4 — egress**

| Observation | Result |
| --- | --- |
| Dependency owner named for every allocation | **no** — no owner has been confirmed for any of the 14 allocations (4 static), so every app's egress decision is `unresolved` |
| Fingerprints compared against the live allowlists | **no** — the live allowlists are external and were not supplied; the repository's `egress-allowlist-facts.mjs` facts were not sufficient to close any allocation |
| Allowlisted allocations retained | yes by default — an allocation with no owner confirmation is retained, never deallocated |
| Before/after fingerprints recorded | before only — this window changed no address, so there is no after state |
| Production connectivity proven after the change | not run — no change |
| Allowlist change needed after reallocation (new address) | not run — no reallocation |
| Decision | **retain all** — no allocation is demonstrably unused, so none may be deallocated (AC4 open) |

**AC5 — topology, billing and free tier**

| Observation | Result |
| --- | --- |
| Declared topology source (`topologySource` in the reconciliation record) | `derived` — `infra/cloud/fly/platform.fly.toml`, `infra/cloud/observability/health-probe/fly.toml`, `services/gymtrack-mcp/fly.toml` |
| Live vs declared topology reconciled (counts, sizes, egress) | yes — 5 apps, 9 Machines, 4 started / 5 stopped, live memory 5120 MB, 14 egress allocations; every Machine matches a declared app's shape, so there is no live-vs-declared divergence to resolve |
| Compute cost | **$32.76/month** (priced) |
| Static egress cost | **$14.40/month** (priced) |
| Floor and what is still unresolved | the estimate is a **floor**; 0 cost components are unresolved (extensions, data transfer, certificates, support, stopped rootfs) and only the invoice can price them |
| Compute eligibility | **ineligible** |
| Account eligibility | **ineligible** |
| Free tier reachable? | **no** — the live compute costs $32.76/month, above the $5/month the free plan includes; 4 running Machines are above the free plan limit of 3 Machines; the account additionally fails on static egress. Which plan the organisation is on is not exposed by the API, so the verdict is computed against the free allowance. Whether "roughly halved" is the acceptable outcome is Tom's call, and the free-tier success definition is still open |

**AC6 — availability, guards and recovery**

| Observation | Result |
| --- | --- |
| Production available throughout (no failed health route in the window) | yes — no production change was made in this window, so no production route was put at risk; no health route was read, so the record does not claim a health observation |
| Pre-change read-back recorded | yes — the capture at `2026-12-07T15:33:02.249Z` |
| Rollback path recorded and exercised or proven unused | proven unused — nothing was changed, so no rollback applied |
| Post-change health verification recorded | not applicable — no change |
| Staging-only changes cannot target production | yes — every right-sizing command requires an explicit `--environment`, the scope is read from the environment manifest, and the environment is bound into the confirmation nonce (a nonce minted in one environment cannot authorise a change in the other) |
| Cleanup recoverable (or proven irreversible and therefore not attempted) | proven irreversible and therefore not attempted — Fly cannot restore a deleted Machine, which is why `missing-rollback` is a hard preflight blocker; the egress path is recoverable only by reallocating a new address and updating the external allowlist, and no egress allocation is removable on this evidence |

## Decision record

Nothing changed in this window, and that is the finding: the live
organisation holds 9 Machines across 5 apps
and **not one of them is removable on the evidence** — the `stale` and
`canary` sets are empty, and the 5 stopped Machines
all belong to apps the repository still declares, which makes them rollback
material rather than cleanup material (AC1's cleanup hypothesis yields zero
candidates, so AC1 needs no deletion). AC5 is now priced from the live
topology against Fly's published table: **$32.76/month
compute plus $14.40/month egress**, which is above the
free plan's $5/month credit on compute alone, and four running Machines are
above its three-Machine limit, so **both the compute and the account
eligibility verdicts are `ineligible`** — the free tier is not reachable for
this topology at its current sizes. The next reader must know three things
before acting: AC2 and AC3 need a production window that the approved design
assigns to Quinn, not to the implementer; AC4 cannot proceed until a
dependency owner names the owner of each egress allocation and the live
allowlists are checked, because an allocation with no owner confirmation is
retained by rule; and the AC5 free-tier verdict is a price, not a decision —
Tom still owes the free-tier success definition, the headroom threshold and
the choice of a reversible representative write, and until he does, the
headroom threshold that AC2 and AC3 are measured against is undefined.

## Open items carried forward

| Item | Owner | Blocking? |
| --- | --- | --- |
| AC2 probe trial at 256 MB — production window, headroom threshold, candidate deploy and post-read | Quinn (window) / Tom (threshold) | yes |
| AC3 platform trial at 1 GB — production window, headroom threshold, representative read/write and queue load | Quinn (window) / Tom (threshold and write choice) | yes |
| AC4 egress — dependency-owner confirmation and live allowlist comparison for the **4 static egress allocations** (the other 10 allocations are the plan-included shared IPv4 and anycast IPv6 and cannot be deallocated, so they need no owner confirmation — corrected by the addendum below) | Quinn / dependency owners | yes |
| AC5 free-tier success definition — what "near free tier" means for the account, given compute and account eligibility are both `ineligible` | Tom | yes |
| `docs/systems/cloud-platform.md` — accepted topology, before/after cost, free-tier result and paid-resource owners | Rowan | no — lands with the trial outcome |

## Addendum — the corrected egress audit

**Second read-only read.** `2026-12-07T19:59:52.553Z` (the first window in
this record read the organisation at `2026-12-07T15:33:02.249Z`). The second
read found **the same 9 Machines across the same 5 apps, in the same states,
with the same 14 egress allocations** — nothing about the organisation
changed between the two reads. The read was read-only: `fly apps list`,
`fly machines list`, `fly ips list`, through the allowlisted runner. No
deploy, no resize, no restart, no Machine deletion, no IP deallocation.

**What the second read changed, and why.** The egress audit in the JSON
excerpts above was produced by code that flattened the capture's typed
allocations to a bare address list before the audit saw them, so the audit
could not tell a chargeable static egress IP from a shared IPv4 or the
anycast IPv6 that ship with every app. The audit therefore counted, and
asked about, addresses that **cannot be deallocated at all** — and it
reported an egress difference for every app in the organisation, including
the three apps whose allocations are entirely plan-included. Commit
`ab3e2d7d` carries the allocation type into the decision: the plan-included
allocations are recorded and counted, and the decision — the allowlist check
and the owner confirmation — speaks about the rest.

**The corrected audit.**

| App | allocations by type | audited (static egress) | plan-included | decision |
| --- | --- | --- | --- | --- |
| `gymtrack-mcp` | `shared_v4` 1, `v6` 1 | 0 | 2 | `retain` — every address is included in the plan and cannot be deallocated |
| `sindustries-health-probe-production` | `egress_v4` 1, `egress_v6` 1, `shared_v4` 1, `v6` 1 | 2 | 2 | `unresolved` — "2 of 2 address(es) have no owner confirmation that they are unused" |
| `sindustries-health-probe-staging` | `shared_v4` 1, `v6` 1 | 0 | 2 | `retain` — nothing to deallocate |
| `sindustries-platform-production` | `egress_v4` 1, `egress_v6` 1, `shared_v4` 1, `v6` 1 | 2 | 2 | `unresolved` — "2 of 2 address(es) have no owner confirmation that they are unused" |
| `sindustries-platform-staging` | `shared_v4` 1, `v6` 1 | 0 | 2 | `retain` — nothing to deallocate |

**What it means for the reconciliation.** The three apps that carry only
plan-included addresses no longer appear as carrying an egress difference —
the excerpt above lists them as `the egress of "<app>" is unresolved: 2 of 2
address(es) have no owner confirmation that they are unused`, which was true
of the address list and false of the audited set. The two production apps
still do, and now say "2 of 2" instead of "4 of 4", because the two static
egress IPs are the two addresses an operator can actually act on.

**What it does NOT change.** The price table is unchanged by the fix: the
billing floor stays **$47.16/month** (compute $32.76 + egress $14.40), the
free-plan compute verdict stays `ineligible` ($32.76 above the $5 credit;
4 running Machines above the 3-Machine limit) and the account verdict stays
`ineligible` (the $14.40 of static egress is outside the credit). The
inventory is unchanged: 9 Machines, 4 started, 5 stopped, **0 stale and 0
canary**, so AC1's cleanup hypothesis still yields zero candidates and the
AC1 deletion leg still needs an operator's word on which stopped Machines
are superseded rather than rollback material.
