# Production-dependency audit policy

**Task:** `1cbf0b19-c17e-4c15-b2c1-26cec29e18d5` (AC6)
**Owner:** Rowan
**Status:** active

## Why this policy exists

`npm audit` on this repo reports **88 findings in the production closure**
(3 critical, 23 high, 62 moderate). That raw count cannot be triaged:

- all three criticals are **Windows-only or build tooling** (`cross-spawn` —
  Windows-only, reached through the build tooling tree; `shell-quote`, `tar` —
  the Expo CLI / jsdom tree), and we deploy Linux;
- the majority of the highs are **build tooling or browser-only libraries**;
- a handful are **directly on a request path** and are exploitable in
  production.

Reporting a raw count means every audit looks like a crisis and nobody knows
what to fix. The number that matters is the **reachable** one.

## The rule

1. **The gate scope is the production closure:** `npm audit --omit=dev`.
   Dev-only findings are not production risk and are not gated.
2. **A finding is actionable when its package is in the production closure of a
   shipped server or a shipped web app.** The shipped roots are listed in
   `scripts/audit/production-dependency-audit.mjs` (`SERVER_ROOTS`,
   `WEB_ROOTS`, `MOBILE_ROOTS`).
3. **A finding that is only reachable through devDependencies or build tooling
   is classified, not actionable.** It is recorded with that classification so
   the next audit is a **diff of reachable findings**, not a diff of a raw
   count.
4. **Every actionable critical/high finding must be either fixed or explicitly
   accepted** with a written rationale in
   `docs/repo-audits/production-dependency-audit-baseline.json`.
5. **The gate fails** when a new actionable critical/high finding appears, when
   an actionable finding that was supposed to be fixed is still present, or
   when an actionable critical/high carries no decision. A classification is
   not a decision: a finding that was recorded `triaged` or `not-actionable`
   while it was moderate (or out of any shipped closure) fails the gate once it
   is actionable, until it is recorded as `fixed` or `accepted` with a
   rationale.

## How to run it

```bash
# the gate (exit 1 on a new or unfixed actionable critical/high)
node scripts/audit/production-dependency-audit.mjs

# the full classified report
node scripts/audit/production-dependency-audit.mjs --report

# regenerate the baseline after a deliberate triage decision
node scripts/audit/production-dependency-audit.mjs --write-baseline
```

CI wiring status, stated plainly:

- The **body-parser limit guard** (`scripts/test/express-body-limits.test.mjs`)
  runs in the `offline-contract-tests` CI job. It is offline by construction: it
  reads the service sources from the checked-out tree.
- The **audit gate itself is not yet wired into CI.** `npm audit` needs network
  access and the gate needs its own merge-gate registration, so until that
  exists the gate is a **documented manual gate** — run it before merging any
  change that touches `package.json`, `package-lock.json`, `apps/**`,
  `packages/**` or `services/**`. That is the fallback the approved tech
  design allows ("a documented manual gate if CI wiring is heavier than the
  policy"), and the CI job is the tracked follow-up.

## What is NOT covered

- Findings in the Expo/Metro/jsdom/eslint/Vitest closure. They are classified
  `not-in-shipped-closure` (or `mobile-bundle` for the Expo mobile app) and are
  recorded, not gated. A future Expo upgrade may change this.
- The `@opentelemetry/sdk-node` 0.303.0 major jump. It is tracked separately
  from the pins, because it is a breaking change for every service.
