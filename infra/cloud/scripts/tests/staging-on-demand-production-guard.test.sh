#!/usr/bin/env bash
# staging-on-demand-production-guard.test.sh — executable-path guard for task 39b79a40.
set -euo pipefail

ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
failures=0
fail() { echo "FAIL: $*" >&2; failures=$((failures + 1)); }
active_code() { grep -vE '^[[:space:]]*#' "$1" || true; }

if [[ -e "${ROOT}/.github/workflows/deploy-staging-health-probe.yml" ]]; then
  fail "retired staging health-probe workflow still exists"
fi

CI_CODE="$(active_code "${ROOT}/.github/workflows/ci.yml")"
if grep -qE 'deploy-(platform|health-probe)-staging:' <<<"${CI_CODE}"; then
  fail "push CI still has a staging deployment job"
fi
if grep -qF 'deploy-staging-health-probe.yml' <<<"${CI_CODE}"; then
  fail "CI executable code still invokes the retired staging probe workflow"
fi

FAILURE_CODE="$(active_code "${ROOT}/infra/cloud/observability/failure-inject.sh")"
if grep -qE 'deploy-staging-health-probe|sindustries-health-probe-staging' <<<"${FAILURE_CODE}"; then
  fail "failure-inject.sh can still invoke or resolve the retired staging probe"
fi
for scenario in deploy-failed deploy-restored; do
  if bash "${ROOT}/infra/cloud/observability/failure-inject.sh" "${scenario}" --dry-run >/dev/null 2>&1; then
    fail "removed scenario ${scenario} is still accepted"
  fi
done
if ! grep -q 'require_production_probe_app' "${ROOT}/infra/cloud/observability/failure-inject.sh"; then
  fail "failure-inject.sh does not bind production mutation to environment facts"
fi

OBS_CODE="$(active_code "${ROOT}/infra/cloud/observability/bootstrap-observability.sh")"
if grep -qE 'flyctl (apps create|secrets set|deploy)|flyctl status' <<<"${OBS_CODE}"; then
  if ! grep -q 'refuse_staging_health_probe_mutation' "${ROOT}/infra/cloud/observability/bootstrap-observability.sh"; then
    fail "observability bootstrap retains Fly mutation paths without a retirement refusal"
  fi
fi
if grep -qF 'sindustries-health-probe-staging' "${ROOT}/infra/cloud/observability/evidence-capture.sh"; then
  fail "evidence-capture.sh defaults to the retired staging probe"
fi

# ---------- the DESTROYED staging probe must not reappear in a live surface ----------
#
# The staging health-probe app, its DNS record and its Fly certificate
# were destroyed on 2026-12-15 (task 39b79a40). A live config or an
# operator-facing document that still names it is drift in two
# directions at once: an operator reading it looks for an app that does
# not exist, and a deploy path that resolved it would fail against a
# name Fly no longer knows.
#
# The scan is REPO-WIDE, not an enumeration. An enumerated list only
# knows about the surfaces it was written for: a NEW config or doc that
# names the retired app would slip past it silently, and the list would
# need editing every time a surface is added. A scoped repo-wide grep
# catches the new surface for free.
#
# The scope is TRACKED files (git grep), less the surfaces that must
# keep the name on purpose:
#
#   - this guard and the retired-staging-apps guard: they NAME the
#     retired app as the thing they forbid.
#   - the negative tests that PROVE the retired name is refused (the
#     deploy-contract test, the provisioning-state test, the
#     stable-hostname leak guard, the register test): a refusal is
#     only proven by a test that names the thing it refuses.
#   - the two PRODUCTION DENYLIST carriers: they must keep the name
#     (asserted separately, below).
#   - the dated history under docs/repo-audits and docs/specs, which
#     records what used to be true and is left as written.
RETIRED_PROBE_APP='sindustries-health-probe-staging'
RETIRED_PROBE_HOST='health-probe.staging.sindustries.co.nz'

scan_excludes=(
  ':(exclude)infra/cloud/scripts/tests/staging-on-demand-production-guard.test.sh'
  ':(exclude)infra/cloud/scripts/tests/retired-staging-apps.test.sh'
  ':(exclude)tests/cloud/tests/check-production-deploy-contract.test.mjs'
  ':(exclude)tests/cloud/tests/check-production-provisioning-state.test.mjs'
  ':(exclude)tests/cloud/tests/stable-hostname-verification.test.mjs'
  ':(exclude)tests/cloud/tests/check-production-blockers-register.test.mjs'
  ':(exclude)infra/cloud/platform/platform-environments.mjs'
  ':(exclude)docs/cloud/production-source-contract.md'
  ':(exclude)docs/repo-audits/**'
  ':(exclude)docs/specs/**'
)

scan_hits="$(git -C "$ROOT" grep -n -I \
  -e "$RETIRED_PROBE_APP" -e "$RETIRED_PROBE_HOST" -- . "${scan_excludes[@]}" || true)"
if [[ -n "$scan_hits" ]]; then
  fail "a live surface still names the retired staging probe:"
  printf '%s\n' "$scan_hits" | sed 's/^/  /' >&2
fi

# The surfaces the cleanup touched must still EXIST. The repo-wide scan
# above proves they no longer name the retired app; this proves they
# were not renamed or deleted out from under the cleanup.
LIVE_SURFACES=(
  infra/cloud/observability/health-probe/fly.toml
  infra/cloud/observability/health-probe/fly.production.overlay.toml
  infra/cloud/observability/health-probe/Dockerfile
  infra/cloud/hostname-matrix.json
  infra/cloud/README.md
  docs/cloud/production-blockers.md
  docs/cloud/production-source-contract.md
  docs/runbooks/platform-consolidation-rollback.md
  docs/runbooks/staging-on-demand.md
  docs/systems/cloud-platform.md
  docs/systems/observability.md
  tests/cloud/fixtures/production-provisioning-state.example.json
)
for surface in "${LIVE_SURFACES[@]}"; do
  if [[ ! -f "${ROOT}/${surface}" ]]; then
    fail "${surface} is missing — the retired-probe cleanup lost a surface"
  fi
done

# ---------- ... but the PRODUCTION DENYLIST must still name it ----------
#
# The retired app name is exactly the string an operator still has in a
# copy-pasted secret value or a stale config, so it stays on the
# production secret denylist even though the app is gone. Dropping it
# would only widen the hole; this assertion keeps that defense in
# place, and keeps it visible that the name is deliberate rather than
# an oversight.
#
# There are TWO carriers of that denylist and both must keep the name:
# the manifest that enforces it (platform-environments.mjs) and the
# operator-facing contract that documents it (production-source-contract.md).
DENYLIST_CARRIERS=(
  infra/cloud/platform/platform-environments.mjs
  docs/cloud/production-source-contract.md
)
for carrier in "${DENYLIST_CARRIERS[@]}"; do
  if ! grep -qF "${RETIRED_PROBE_APP}" "${ROOT}/${carrier}"; then
    fail "the production secret denylist in ${carrier} no longer names ${RETIRED_PROBE_APP} — the retired app name must stay refused"
  fi
done

node --input-type=module - "${ROOT}" <<'NODE'
import fs from 'node:fs';
const root = process.argv[2];
const environments = await import(`file://${root}/infra/cloud/platform/platform-environments.mjs`);
const staging = environments.getPlatformEnvironment('staging');
const production = environments.getPlatformEnvironment('production');
if (staging.healthProbe?.app || staging.healthProbe?.baseUrl || staging.healthProbe?.artifact) {
  console.error('FAIL: staging environment still declares health-probe facts');
  process.exitCode = 1;
}
if (production.healthProbeApp !== 'sindustries-health-probe-production') {
  console.error('FAIL: production health-probe facts are missing or wrong');
  process.exitCode = 1;
}
const matrix = JSON.parse(fs.readFileSync(`${root}/infra/cloud/hostname-matrix.json`, 'utf8'));
if (JSON.stringify(matrix.staging ?? {}).includes('health-probe')) {
  console.error('FAIL: staging hostname matrix still advertises health-probe');
  process.exitCode = 1;
}
NODE

for workflow in .github/workflows/deploy-staging-platform.yml .github/workflows/cloud-staging-validate.yml; do
  if ! grep -qF 'sindustries-platform-staging' "${ROOT}/${workflow}"; then fail "${workflow} does not target the consolidated staging app"; fi
  if grep -qF 'sindustries-platform-production' "${ROOT}/${workflow}"; then fail "${workflow} contains a production app target"; fi
done

if [[ "${failures}" -gt 0 ]]; then
  echo "staging-on-demand-production-guard: ${failures} failure(s)" >&2
  exit 1
fi
echo "staging-on-demand-production-guard: ok"