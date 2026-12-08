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