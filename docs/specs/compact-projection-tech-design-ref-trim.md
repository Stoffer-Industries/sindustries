# Compact projection — trim `techDesignRef` to a reference (AC1's letter)

**Task:** feb028e2 — Compact task reads for automation clients (agent-driven Neon egress)
**Branch:** `feb028e2-ac1-tdref-trim` (from `origin/main` @ `ec30ab96`)
**Status:** working spec — implementation not started. This document is the
spec-first artifact for the slice; the code lands on this same branch and both
go out in one PR.

## 1. Problem

AC1 reads: *"An automation client can learn a task's stage, owner, workflow
gates, dependency state and whether delivery evidence, a tech design or a
tech-design waiver exists, **without receiving any comment text**."*

The compact projection (`GET /tasks/:id/workflow-projection`) carries no
comment thread — the seven derived facts replaced it — but `techDesignRef`
still carries the **body of the `[tech-design]` comment** whenever that
comment's tagged value has prose after the reference.

Measured on production at `2026-12-18T17:31Z` over the live 61-task set
(`/Volumes/WD1/tmp/rowan/tdref-rule-2026-12-19-0627.json`):

| measure | value |
|---|---|
| tasks with a non-empty `techDesignRef` | 30 of 61 |
| of those, the reference is on line 1 and is the whole line | **27** |
| the reference is on line 1 but shares the line with prose | 1 (`89df92c8`) |
| line 1 is prose; the reference is deeper in the value | 1 (`95545741`) |
| the value carries **no URL at all** (a repo path instead) | 1 (`5279b310`) |

The AC5 differential (`docs/ops/tasks-compact-projection-ac5-differential.md`)
measured the size side: comment prose inside `techDesignRef` is 80 435 B, 17.5%
of all projection bytes, and it is the root cause of most of the tasks that
sit below AC2's 10x bar.

So the trim is **necessary for AC1's letter** and, on its own, **not
sufficient for AC2's bar** — 38 of the 56 sub-bar tasks carry no
`techDesignRef` prose at all.

## 2. The shape taxonomy — why a naive trim is wrong

Three distinct shapes exist in production today. A "first line" trim and a
"first URL token" trim each lose information on a different task:

| task | value shape | first-line trim | first-URL-token trim |
|---|---|---|---|
| 27 tasks | `<ref>` + newline + prose | `<ref>` ✅ | `<ref>` ✅ |
| `89df92c8` | `<ref> -- design of record for this task is …` (same line) | keeps the prose ❌ | `<ref>` ✅ |
| `95545741` | prose first; the ref appears ~2.2 kB in (`…/pull/1141).`) | keeps a prose paragraph ❌ | the ref, but with the trailing `).` ❌ |
| `5279b310` | a repo path (`docs/specs/…md`), then prose; **no URL** | the path ✅ | nothing — the pointer is lost ❌ |

Any rule that ships a fixed prefix of the value either leaks prose (AC1 fails
again) or drops the pointer for a task whose tech design is then unreachable
by the client.

## 3. Proposed rule (the contract)

`techDesignRef` becomes **the reference**, not the tagged value:

1. Take the tagged value (the text after `[tech-design]`, trimmed) — unchanged.
2. Find the **first URL token**: the first whitespace-delimited token that
   starts with `http://` or `https://`. Strip trailing sentence punctuation
   (`).`, `,`, `.`, `;`) from it.
3. If there is no URL token, take the **first line** — but only if that line
   is a single whitespace-free token (a repo path, e.g.
   `docs/specs/foo.md`). A first line with spaces is prose and is dropped.
4. If neither yields a reference, `techDesignRef` is `null` and
   `hasTechDesign` stays `true` — the *fact* survives, only the pointer is
   absent.

Under this rule every one of the 30 non-empty production values yields a
reference, no comment prose crosses the wire, and the two awkward shapes are
handled explicitly rather than by accident.

**The client applies the same rule.** `pending_tech_design_approvals.tech_design_url()`
today returns the raw tagged value, so on a projection-hydrated task it
returns `URL + prose` — a URL the client then tries to fetch. The trim has to
land on both sides or the parity test (`test_projection_fact_parity.py`) will
pin two different rules to each other.

## 4. In scope / out of scope

**In scope**

- `services/tasks-api/src/routes/tasks/_workflowProjection.ts` — the server
  rule (one exported helper + the call site).
- `agents/skills/ops/tasks-api/scripts/pending_tech_design_approvals.py` — the
  client rule, applied to both the projection field and the legacy thread path.
- `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py` — the
  shared case table, extended with the four shapes above.
- `services/tasks-api/test/workflow-projection-facts.test.ts` — the server-side
  unit cases.
- `docs/systems/tasks.md` — the projection contract line (the field's meaning
  changes from "the tagged value" to "the reference").

**Out of scope**

- **AC2's bar.** The trim moves the aggregate from 5.0x to 6.06x and lifts at
  most one more task over the 10x line. AC2's wording has to change, or the
  compact route has to shed more than the tech-design prose. Rewording an AC
  is the spec owner's call (Quinn/Tom), not Rowan's — this slice does not
  touch the task's AC text.
- AC6-egress / AC7 — the measurement window closes `2026-12-20T13:09:16Z` and
  cannot be taken before then.

## 5. Service boundary and data ownership

The projection is owned by `services/tasks-api`. The rule belongs to the
server (it is the thing that must not leak prose); the client keeps a mirror
of it only because the legacy thread path still exists. No schema change, no
new endpoint, no new consumer.

## 6. Test plan

1. **Parity (Python, fast):** extend `TECH_DESIGN_CASES` with the four shapes;
   the client rule and the server rule must agree on each.
2. **Server unit (vitest):** `techDesignRef` for URL-only, URL+prose,
   same-line prose, prose-first, and path-only values; `null` for prose-only.
3. **Integration:** the SQL selection cases stay unchanged — the trim is
   applied to the selected value, not to the selection.
4. **No regression:** the `hasTechDesign` / `hasTechDesignWaiver` booleans and
   the delivery/progress facts are untouched; the queue classifier's verdicts
   must be unchanged (AC5).

## 7. AC mapping (verification planned before implementation)

| AC | how this slice moves it |
|---|---|
| AC1 | closes the "without receiving any comment text" clause for `techDesignRef` — the last comment-derived field that carried prose |
| AC2 | not closed by this slice; it is necessary but not sufficient (see §4) |
| AC5 | must stay closed — the verdicts are unchanged by a trim of one field |

## 8. Open questions

1. **AC2's wording** — reword, or shed more of the payload? A scope decision
   for the spec owner, not for this branch.
2. **`95545741`'s trailing `).`** — strip sentence punctuation from a URL
   token (proposed) or leave the token verbatim?
3. **`5279b310`'s path-only reference** — ship the path (proposed), or null?
