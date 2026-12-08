#!/usr/bin/env bash
# Static contract for task 02c5475c: merge/deployment gates, pinning, and concurrency.

set -euo pipefail

REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"

python3 - "$REPO_ROOT" <<'PY'
import copy
import fnmatch
import json
import pathlib
import re
import subprocess
import sys
import tempfile

import yaml

root = pathlib.Path(sys.argv[1])
workflow_dir = root / '.github' / 'workflows'
failures = []


def load(name):
    with (workflow_dir / name).open() as handle:
        return yaml.safe_load(handle)


def on_block(doc):
    # PyYAML applies YAML 1.1 and coerces bare `on` to True.
    return doc.get('on', doc.get(True, {}))


def fail(message):
    failures.append(message)


ci = load('ci.yml')
jobs = ci.get('jobs', {})
gate = jobs.get('merge-gate', {})

# Jobs intentionally excluded from merge-gate.needs. Empty today — there
# is no verification job whose failure is allowed to not block release.
# Adding a name here is a security-posture decision and requires a tech
# design, same as this one. Do NOT use `continue-on-error` as the
# advisory marker: it means fail-open, and the one job that used it
# (`gitleaks`) is now blocking by construction — its scan runs through
# `infra/cloud/scripts/run-secret-scan.sh`, which exits non-zero on a
# finding, a missing binary, a missing config and an empty scan scope.
ADVISORY_VERIFICATION_JOBS = frozenset()

# Verified live 2026-10-24 via
# `gh api repos/Stoffer-Industries/sindustries/rulesets/13513816`:
# the `main` branch ruleset's only required_status_checks entry has context
# "merge gate", and classic branch protection on `main` is absent (404) —
# merge-gate is the sole gate standing between a PR and main. Re-verify
# this during repo-audit passes if the ruleset changes; this assertion only
# catches ci.yml drifting away from the last-verified name.
REQUIRED_STATUS_CHECK_CONTEXT = 'merge gate'


def as_list(value):
    """Normalise a GitHub Actions `needs:` value to a list."""
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    return list(value)


def compute_expected_required(job_map):
    """Derive the jobs the merge gate must depend on.

    Required = every job that is neither the gate itself nor downstream of
    it, minus the explicit advisory allowlist. Deriving this from ci.yml
    removes the second hand-maintained literal that let
    `gh-with-agent-token-tests` sit out of the gate while the test still
    passed (task 5674a6c1).
    """
    required = set()
    for name, job in job_map.items():
        if name == 'merge-gate':
            continue
        if 'merge-gate' in as_list(job.get('needs')):
            continue
        if name in ADVISORY_VERIFICATION_JOBS:
            continue
        required.add(name)
    return required


expected_required = compute_expected_required(jobs)
gate_needs = set(as_list(gate.get('needs')))

if gate.get('name') != REQUIRED_STATUS_CHECK_CONTEXT:
    fail(
        "ci.yml: merge-gate must expose the stable job name "
        f"'{REQUIRED_STATUS_CHECK_CONTEXT}'"
    )
if gate.get('if') != 'always()':
    fail('ci.yml: merge-gate must run under always()')
if gate_needs != expected_required:
    missing = expected_required - gate_needs
    extra = gate_needs - expected_required
    fail(f'ci.yml: merge-gate needs mismatch; missing={sorted(missing)}, extra={sorted(extra)}')

# W44 audit T5: the contributor CI inventory in CONTRIBUTING.md must name
# every merge-gate input by its job id, and must not name a job id that no
# longer exists in ci.yml. Four consecutive audit sweeps (#895, #900, #901,
# #904) each found one more gap, because the inventory was only ever
# compared with the executable gate by a human re-read during an audit
# pass. These assertions compare the two sets mechanically, so a renamed or
# added required job fails the gate instead of drifting silently until the
# next audit.
CONTRIBUTING_INVENTORY_HEADING = 'CI currently covers:'
# Backticked inventory tokens that are deliberately not job ids. Paths, npm
# scripts and file names are excluded by the shape rule below; these are the
# exceptions that still look like a job id.
DOCUMENTED_NON_JOB_IDS = frozenset({'no-pnpm-pin'})
# Documented ids that are legitimately not merge-gate inputs: `merge-gate`
# is the gate itself, and `eas-update-production` is the one deployment job
# that runs *after* the gate (`needs: [changes, merge-gate]`). Every other
# job id the inventory names must be an input to the gate, which is the
# claim CONTRIBUTING.md makes in prose. Without this exception list the
# inventory could name a job the gate does not require (a deployment job, or
# a future advisory job) and stay green while contradicting that sentence.
DOCUMENTED_NON_GATE_INPUTS = frozenset({'merge-gate', 'eas-update-production'})
# Single-word job ids are legitimate (`changes`, `gitleaks`), so the shape
# allows zero or more dash-separated segments. Paths, npm scripts, file
# names and display names all contain a character this rejects.
JOB_ID_SHAPE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*$')


def inventory_section_lines(doc_lines):
    """The CONTRIBUTING.md CI inventory section: the lines after its heading."""
    start = None
    for index, line in enumerate(doc_lines):
        if line.strip() == CONTRIBUTING_INVENTORY_HEADING:
            start = index
            break
    if start is None:
        return None
    section = []
    for line in doc_lines[start + 1:]:
        if line.startswith('### ') or line.startswith('## '):
            break
        section.append(line)
    return section


def inventory_job_ids(doc_lines):
    """Job-id-shaped backticked tokens in the CONTRIBUTING.md CI inventory."""
    section = inventory_section_lines(doc_lines)
    if section is None:
        return None
    tokens = []
    for line in section:
        tokens.extend(re.findall(r'`([^`\n]+)`', line))
    return {token for token in tokens if JOB_ID_SHAPE.match(token)}


def inventory_prose_job_ids(section):
    """Job-id-shaped backticked tokens in the inventory section's prose.

    The bullet list names the jobs the inventory covers; the paragraphs
    after it state the rule that list follows ("every job listed above
    except ... is an input to the merge-gate job") and name the exceptions
    to that rule. Only the prose is read here, so the bullet list's own job
    ids are not mistaken for exceptions.
    """
    tokens = []
    for line in section:
        if line.lstrip().startswith('-'):
            continue
        tokens.extend(re.findall(r'`([^`\n]+)`', line))
    return {token for token in tokens if JOB_ID_SHAPE.match(token)}


def inventory_parity_failures(gate_inputs, documented_ids, job_ids):
    """Parity failures between the merge gate and the documented inventory."""
    problems = []
    undocumented = sorted(gate_inputs - documented_ids)
    if undocumented:
        problems.append(
            'CONTRIBUTING.md: merge-gate inputs missing from the CI inventory: '
            f'{undocumented}'
        )
    unknown = sorted(documented_ids - job_ids - DOCUMENTED_NON_JOB_IDS)
    if unknown:
        problems.append(
            'CONTRIBUTING.md: CI inventory names job ids that do not exist in '
            f'ci.yml: {unknown}'
        )
    not_inputs = sorted(
        documented_ids
        - gate_inputs
        - DOCUMENTED_NON_GATE_INPUTS
        - DOCUMENTED_NON_JOB_IDS
    )
    if not_inputs:
        problems.append(
            'CONTRIBUTING.md: CI inventory names jobs that are not merge-gate '
            f'inputs: {not_inputs}'
        )
    return problems


def exception_set_failures(prose_ids, code_exceptions, gate_inputs):
    """Failures when the prose exception set and the code exception set differ.

    The inventory's prose names the ids that are exempt from the "every
    documented job is a merge-gate input" rule, and the parity check
    encodes the same exemptions in DOCUMENTED_NON_GATE_INPUTS. Without an
    assertion tying the two together they are independent sources of truth
    for one fact: the check can exempt an id the prose never names, and the
    prose can be edited to name a different set, with the gate green in
    both cases.
    """
    prose_exceptions = prose_ids - gate_inputs - DOCUMENTED_NON_JOB_IDS
    problems = []
    only_prose = sorted(prose_exceptions - code_exceptions)
    only_code = sorted(code_exceptions - prose_exceptions)
    if only_prose:
        problems.append(
            'CONTRIBUTING.md: the CI inventory prose names exception ids that '
            f'the parity check does not exempt: {only_prose}'
        )
    if only_code:
        problems.append(
            'CONTRIBUTING.md: the parity check exempts exception ids that the '
            f'CI inventory prose does not name: {only_code}'
        )
    return problems


contributing_path = root / 'CONTRIBUTING.md'
if not contributing_path.exists():
    fail('CONTRIBUTING.md: missing from the repository root')
else:
    contributing_lines = contributing_path.read_text().split('\n')
    documented_ids = inventory_job_ids(contributing_lines)
    if documented_ids is None:
        fail(
            'CONTRIBUTING.md: missing the '
            f'"{CONTRIBUTING_INVENTORY_HEADING}" inventory section'
        )
    else:
        for problem in inventory_parity_failures(
            gate_needs, documented_ids, set(jobs)
        ):
            fail(problem)

        # The prose paragraph names the ids exempt from the rule the bullet
        # list follows, and the parity check encodes the same exemptions in
        # DOCUMENTED_NON_GATE_INPUTS. Assert the two name the same ids, so
        # the paragraph and the check cannot drift away from each other.
        prose_ids = inventory_prose_job_ids(
            inventory_section_lines(contributing_lines)
        )
        for problem in exception_set_failures(
            prose_ids, DOCUMENTED_NON_GATE_INPUTS, gate_needs
        ):
            fail(problem)

        # Self-test: the exception-set assertion must be able to go red in
        # both directions. An id named only in the prose must be reported
        # (the check does not exempt it), and an id only the check exempts
        # must be reported (the prose never names it). Each sentinel is
        # matched against the message of its own assertion, so one direction
        # cannot satisfy the other's proof.
        sentinel_prose_only = 'sentinel-prose-only-exception'
        exception_failures = exception_set_failures(
            prose_ids | {sentinel_prose_only},
            DOCUMENTED_NON_GATE_INPUTS,
            gate_needs,
        )
        if not any(
            'names exception ids that the parity check does not exempt'
            in problem
            and sentinel_prose_only in problem
            for problem in exception_failures
        ):
            fail(
                'ci-deployment-gates: the CONTRIBUTING.md inventory '
                'exception-set check did not report an exception id that the '
                'prose names but the parity check does not exempt'
            )
        sentinel_code_only = 'sentinel-code-only-exception'
        exception_failures = exception_set_failures(
            prose_ids,
            DOCUMENTED_NON_GATE_INPUTS | {sentinel_code_only},
            gate_needs,
        )
        if not any(
            'exempts exception ids that the CI inventory prose does not name'
            in problem
            and sentinel_code_only in problem
            for problem in exception_failures
        ):
            fail(
                'ci-deployment-gates: the CONTRIBUTING.md inventory '
                'exception-set check did not report an exception id that the '
                'parity check exempts but the prose does not name'
            )

        # Self-test: the parity assertions must be able to go red. Add a
        # required job nobody documented and confirm it is reported, then
        # document a job id that no job in ci.yml provides and confirm that
        # is reported too. Without this, the two comparisons above could
        # pass for the wrong reason.
        sentinel_input = 'sentinel-undocumented-merge-gate-input'
        sentinel_failures = inventory_parity_failures(
            gate_needs | {sentinel_input}, documented_ids, set(jobs)
        )
        if not any(sentinel_input in problem for problem in sentinel_failures):
            fail(
                'ci-deployment-gates: the CONTRIBUTING.md inventory parity check '
                'did not report an undocumented merge-gate input'
            )
        sentinel_documented = 'sentinel-documented-without-a-ci-job'
        sentinel_failures = inventory_parity_failures(
            gate_needs, documented_ids | {sentinel_documented}, set(jobs)
        )
        # Each sentinel is matched against the message of its own assertion.
        # Both sentinels are absent from ci.yml, so both trip both the
        # "no job in ci.yml" and the "not a merge-gate input" comparisons; a
        # bare substring match would let either assertion's message satisfy
        # the other sentinel's proof.
        if not any(
            'do not exist in ci.yml' in problem
            and sentinel_documented in problem
            for problem in sentinel_failures
        ):
            fail(
                'ci-deployment-gates: the CONTRIBUTING.md inventory parity check '
                'did not report a documented job id with no job in ci.yml'
            )
        # The converse direction needs its own non-vacuity proof: a
        # documented job id that the gate does NOT require must be reported,
        # otherwise the inventory's sentence ("every job listed above except
        # eas-update-production is an input to the merge-gate job") stays
        # prose-only and can drift.
        sentinel_not_input = 'sentinel-documented-without-a-gate-input'
        sentinel_failures = inventory_parity_failures(
            gate_needs, documented_ids | {sentinel_not_input}, set(jobs)
        )
        if not any(
            'not merge-gate inputs' in problem
            and sentinel_not_input in problem
            for problem in sentinel_failures
        ):
            fail(
                'ci-deployment-gates: the CONTRIBUTING.md inventory parity check '
                'did not report a documented job id that is not a merge-gate input'
            )

gate_script = '\n'.join(
    step.get('run', '') for step in gate.get('steps', []) if isinstance(step, dict)
)
if 'python3 infra/cloud/scripts/check-ci-results.py' not in gate_script:
    fail('ci.yml: merge-gate must execute the checked-in result validator')

validator = root / 'infra' / 'cloud' / 'scripts' / 'check-ci-results.py'
validator_cases = (
    ({'unit': {'result': 'success'}, 'optional': {'result': 'skipped'}}, 0),
    ({'unit': {'result': 'failure'}}, 1),
    ({'unit': {'result': 'cancelled'}}, 1),
    ({'unit': {'result': None}}, 1),
)
for results, expected_code in validator_cases:
    completed = subprocess.run(
        [sys.executable, str(validator)],
        env={'REQUIRED_RESULTS': json.dumps(results)},
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != expected_code:
        fail(
            f'check-ci-results.py: expected exit {expected_code} for {results}, '
            f'got {completed.returncode}: {completed.stderr.strip()}'
        )

# AC3 (task 5674a6c1): a failing required job must actually fail the gate.
# Drive the validator with the REAL merge-gate.needs job names rather than
# synthetic ones, forcing the job that was previously omitted from the gate
# to fail. Exit code 1 plus the job name in stderr proves the gate reads
# real job names; the deploy_jobs loop below separately proves every
# deployment job's condition requires the aggregate to have succeeded, so a
# failing required job blocks deployment.
AC3_PROBE_JOB = 'gh-with-agent-token-tests'
if AC3_PROBE_JOB not in gate_needs:
    fail(
        f'ci.yml: merge-gate must depend on {AC3_PROBE_JOB} for AC3 to be provable'
    )
else:
    ac3_results = {
        name: {'result': 'success'} for name in sorted(gate_needs)
    }
    ac3_results[AC3_PROBE_JOB] = {'result': 'failure'}
    ac3 = subprocess.run(
        [sys.executable, str(validator)],
        env={'REQUIRED_RESULTS': json.dumps(ac3_results)},
        capture_output=True,
        text=True,
        check=False,
    )
    if ac3.returncode != 1:
        fail(
            f'check-ci-results.py: expected exit 1 when {AC3_PROBE_JOB} fails, '
            f'got {ac3.returncode}: {ac3.stderr.strip()}'
        )
    if AC3_PROBE_JOB not in ac3.stderr:
        fail(
            f'check-ci-results.py: failure output must name {AC3_PROBE_JOB}, '
            f'got: {ac3.stderr.strip()}'
        )

# AC4 (task 5674a6c1): the derived expected-set must be able to go red on a
# future omission. Write a temporary copy of ci.yml with a sentinel
# verification job that nobody wired into merge-gate.needs, parse it back
# through the same loader the real assertion uses, and assert the comparison
# fails AND names the omitted job; then wire the sentinel into
# merge-gate.needs in that copy and assert the comparison passes. This proves
# the contract test catches a job nobody added to the gate, instead of only
# describing the gap after the fact.
sentinel_name = 'sentinel-unwired-verification-job'
with tempfile.TemporaryDirectory() as tmpdir:
    tmp_ci = pathlib.Path(tmpdir) / 'ci.yml'
    mutated_doc = copy.deepcopy(ci)
    # Normalise the gate to the derived set for the sentinel-free job map
    # first, so this fixture is hermetic: the ONLY defect under test is the
    # sentinel. Without this normalisation the fixture inherits whatever
    # omissions the live ci.yml happens to have, and a pre-existing
    # omission would make the sentinel assertion fail for a different
    # cause — reporting a sentinel-specific message about an unrelated
    # missing job. The live ci.yml's own completeness is asserted
    # separately above.
    mutated_doc['jobs']['merge-gate']['needs'] = sorted(
        compute_expected_required(mutated_doc['jobs'])
    )
    mutated_doc['jobs'][sentinel_name] = {'needs': 'changes'}
    tmp_ci.write_text(yaml.safe_dump(mutated_doc, sort_keys=False))
    mutated_jobs = yaml.safe_load(tmp_ci.read_text())['jobs']
    mutated_expected = compute_expected_required(mutated_jobs)
    mutated_gate_needs = set(as_list(mutated_jobs['merge-gate'].get('needs')))
    if mutated_gate_needs == mutated_expected:
        fail(
            'ci-deployment-gates: sentinel unwired job must be detected as '
            'missing from merge-gate.needs'
        )
    else:
        omitted = mutated_expected - mutated_gate_needs
        if sentinel_name not in omitted:
            fail(
                'ci-deployment-gates: the merge-gate needs diff must name the '
                f'omitted job {sentinel_name}, got {sorted(omitted)}'
            )
    mutated_doc['jobs']['merge-gate']['needs'] = sorted(
        mutated_gate_needs | {sentinel_name}
    )
    tmp_ci.write_text(yaml.safe_dump(mutated_doc, sort_keys=False))
    rewired_jobs = yaml.safe_load(tmp_ci.read_text())['jobs']
    if compute_expected_required(rewired_jobs) != set(
        as_list(rewired_jobs['merge-gate'].get('needs'))
    ):
        fail(
            'ci-deployment-gates: adding the sentinel job to merge-gate.needs '
            'must make the derived comparison pass'
        )

deploy_jobs = {
    'deploy-website-staging',
    'deploy-website-production',
    'deploy-gymtrack-production',
    'deploy-gymtrack-mcp-production',
    'eas-update-production',
}
# Task 39b79a40 (staging on-demand) removed deploy-platform-staging and
# deploy-health-probe-staging from the merge-gated CI deploy set:
# staging no longer deploys automatically on a push to main. Assert the
# removal explicitly rather than merely omitting them from deploy_jobs,
# so a reintroduction (even under a different name mapping to the same
# `uses:` target) is caught.
for job_name, workflow in (
    ('deploy-platform-staging', 'deploy-staging-platform.yml'),
    ('deploy-health-probe-staging', 'deploy-staging-health-probe.yml'),
):
    if job_name in jobs:
        fail(
            f'ci.yml: {job_name} must not exist any more — task 39b79a40 made '
            f'the staging deploy on-demand only ({workflow} is workflow_dispatch, '
            'not called from push-to-main CI)'
        )
retired_deploy_jobs = {
    'deploy-tasks-api-staging',
    'deploy-budget-api-staging',
    'deploy-content-scheduler-api-staging',
    'deploy-auto-post-worker-staging',
}
for job_name in sorted(retired_deploy_jobs):
    if job_name in jobs:
        fail(f'ci.yml: retired deployment job {job_name} is still present')

retired_changes_outputs = {
    'tasks_api',
    'budget_api',
    'content_scheduler_api',
    'auto_post_worker',
}
present_retired_outputs = sorted(
    retired_changes_outputs & set(jobs.get('changes', {}).get('outputs', {}))
)
if present_retired_outputs:
    fail(
        'ci.yml: changes job still exports retired deployment outputs: '
        f'{present_retired_outputs}'
    )

for job_name in sorted(deploy_jobs):
    job = jobs.get(job_name)
    if not job:
        fail(f'ci.yml: missing deployment job {job_name}')
        continue
    needs = job.get('needs', [])
    if isinstance(needs, str):
        needs = [needs]
    if 'merge-gate' not in needs:
        fail(f'ci.yml: {job_name} does not depend on merge-gate')
    if 'always()' not in str(job.get('if', '')):
        fail(f'ci.yml: {job_name} must override skipped-ancestor propagation with always()')
    # AC3 (task 5674a6c1): the second half of "a failing required job prevents
    # deployment" is that every deployment job's condition actually requires
    # the aggregate to have SUCCEEDED — not merely that it lists merge-gate as
    # a dependency. Without this clause a deployment job could still be
    # scheduled while the aggregate failed, and the AC3 fixture above would
    # prove nothing about deployment.
    if "needs.merge-gate.result == 'success'" not in str(job.get('if', '')):
        fail(
            f'ci.yml: {job_name} must require the aggregate merge gate to have '
            "succeeded (needs.merge-gate.result == 'success')"
        )

production_jobs = {name for name in deploy_jobs if name.endswith('production')}
for job_name in sorted(production_jobs):
    condition = str(jobs.get(job_name, {}).get('if', ''))
    if "github.ref == 'refs/heads/main'" not in condition:
        fail(f'ci.yml: {job_name} is not explicitly restricted to main')

website_production_needs = jobs.get('deploy-website-production', {}).get('needs', [])
if 'deploy-website-staging' not in website_production_needs:
    fail('ci.yml: website production must depend on website staging smoke success')

called_workflows = {
    'website-deploy.yml',
    'gymtrack-deploy.yml',
    'gymtrack-mcp-deploy.yml',
    'deploy-production-platform.yml',
    'deploy-production-health-probe.yml',
}
docs = {name: load(name) for name in called_workflows}
for name, doc in docs.items():
    triggers = on_block(doc)
    if not isinstance(triggers, dict) or 'workflow_call' not in triggers:
        fail(f'{name}: must be a reusable workflow_call workflow')
        continue
    forbidden = {'push', 'pull_request', 'workflow_dispatch'} & set(triggers)
    if forbidden:
        fail(f'{name}: independent deployment triggers bypass CI: {sorted(forbidden)}')

# deploy-staging-platform.yml is a SEPARATE case (task 39b79a40): staging
# deploy is on-demand only, dispatched by an operator, never invoked
# automatically from CI. It must be workflow_dispatch and must carry no
# automatic trigger CI (or a push/PR) could invoke by accident.
# deploy-staging-health-probe.yml is deleted entirely — the staging
# health probe was retired, not merely detached from CI.
if (workflow_dir / 'deploy-staging-health-probe.yml').exists():
    fail(
        'deploy-staging-health-probe.yml must not exist — task 39b79a40 retired '
        'the staging health probe entirely'
    )
docs['deploy-staging-platform.yml'] = load('deploy-staging-platform.yml')
staging_platform_triggers = on_block(docs['deploy-staging-platform.yml'])
if not isinstance(staging_platform_triggers, dict) or 'workflow_dispatch' not in staging_platform_triggers:
    fail(
        'deploy-staging-platform.yml: must be workflow_dispatch — staging deploy is '
        'operator-triggered on-demand (task 39b79a40), never automatic'
    )
automatic_triggers = {'push', 'pull_request', 'workflow_call'} & set(staging_platform_triggers or {})
if automatic_triggers:
    fail(
        'deploy-staging-platform.yml: an automatic trigger would defeat the '
        f'on-demand design: {sorted(automatic_triggers)}'
    )

fly_names = {
    'deploy-staging-platform.yml',
    'gymtrack-mcp-deploy.yml',
    'deploy-production-platform.yml',
    'deploy-production-health-probe.yml',
}
sha_ref = re.compile(r'^superfly/flyctl-actions/setup-flyctl@[0-9a-f]{40}$')
for name in sorted(fly_names):
    deploy = docs[name].get('jobs', {}).get('deploy', {})
    steps = deploy.get('steps', [])
    preflight_indexes = [
        index for index, step in enumerate(steps)
        if step.get('name') == 'Require Fly deployment credential'
    ]
    setup_indexes = [
        index for index, step in enumerate(steps)
        if str(step.get('uses', '')).startswith('superfly/flyctl-actions/setup-flyctl@')
    ]
    if len(preflight_indexes) != 1 or len(setup_indexes) != 1:
        fail(f'{name}: expected exactly one Fly credential preflight and one Fly setup step')
        continue
    if preflight_indexes[0] > setup_indexes[0]:
        fail(f'{name}: Fly credential preflight must run before Fly setup')
    preflight = steps[preflight_indexes[0]]
    if preflight.get('env', {}).get('FLY_API_TOKEN') != '${{ secrets.FLY_API_TOKEN }}':
        fail(f'{name}: Fly preflight must read the masked FLY_API_TOKEN secret')
    if '::error::FLY_API_TOKEN is not configured' not in preflight.get('run', ''):
        fail(f'{name}: Fly preflight error is not explicit')
    setup = steps[setup_indexes[0]]
    if not sha_ref.match(str(setup.get('uses', ''))):
        fail(f'{name}: Fly setup action is not pinned to a full commit SHA')
    version = str(setup.get('with', {}).get('version', ''))
    if not version or version == 'latest':
        fail(f'{name}: flyctl must be pinned to an explicit version')

platform_steps = docs['deploy-staging-platform.yml'].get('jobs', {}).get('deploy', {}).get('steps', [])
platform_preflight = next(
    (
        step for step in platform_steps
        if step.get('name') == 'Require Fly deployment credential'
    ),
    None,
)
if not platform_preflight:
    fail('deploy-staging-platform.yml: missing Fly deployment credential preflight')
elif platform_preflight.get('env', {}).get('FLY_API_TOKEN') != '${{ secrets.FLY_API_TOKEN }}':
    fail('deploy-staging-platform.yml: Fly preflight must read the masked FLY_API_TOKEN secret')

for name in ('deploy-staging-platform.yml', 'deploy-production-platform.yml'):
    deploy_steps = docs[name].get('jobs', {}).get('deploy', {}).get('steps', [])
    deploy_command = '\n'.join(
        str(step.get('run', ''))
        for step in deploy_steps
        if step.get('name') == 'Deploy (canary)'
    )
    if '--env GIT_COMMIT_SHA=${{ github.sha }}' not in deploy_command:
        fail(f'{name}: deploy must expose the immutable GitHub SHA to runtime health/version checks')

supabase_steps = docs['gymtrack-deploy.yml']['jobs']['deploy']['steps']
supabase = next((s for s in supabase_steps if str(s.get('uses', '')).startswith('supabase/setup-cli@')), None)
if not supabase:
    fail('gymtrack-deploy.yml: missing Supabase setup action')
else:
    if not re.match(r'^supabase/setup-cli@[0-9a-f]{40}$', str(supabase.get('uses', ''))):
        fail('gymtrack-deploy.yml: Supabase action is not pinned to a full commit SHA')
    version = str(supabase.get('with', {}).get('version', ''))
    if not version or version == 'latest':
        fail('gymtrack-deploy.yml: Supabase CLI must be pinned to an explicit version')

# Task 39b79a40: deploy-staging-platform.yml no longer cancels an
# in-progress run. It shares the staging-platform-lifecycle concurrency
# group with cloud-staging-validate.yml specifically so one workflow can
# never cancel another mid-cleanup and leave a Machine running — the
# opposite of the pre-on-demand "staging always cancels" contract this
# loop used to assert.
staging_platform_concurrency = docs['deploy-staging-platform.yml'].get('concurrency', {})
if staging_platform_concurrency.get('cancel-in-progress') is not False:
    fail(
        'deploy-staging-platform.yml: must set cancel-in-progress: false — a '
        'cancelled run could leave a Machine running with no cleanup step left '
        'to stop it (task 39b79a40)'
    )
if staging_platform_concurrency.get('group') != 'staging-platform-lifecycle':
    fail(
        "deploy-staging-platform.yml: concurrency group must be "
        "'staging-platform-lifecycle', shared with cloud-staging-validate.yml "
        '(task 39b79a40)'
    )
cloud_staging_validate = load('cloud-staging-validate.yml')
validate_concurrency = cloud_staging_validate.get('concurrency', {})
if validate_concurrency.get('group') != 'staging-platform-lifecycle':
    fail(
        "cloud-staging-validate.yml: concurrency group must be "
        "'staging-platform-lifecycle', shared with deploy-staging-platform.yml "
        '(task 39b79a40)'
    )
if validate_concurrency.get('cancel-in-progress') is not False:
    fail('cloud-staging-validate.yml: must set cancel-in-progress: false (task 39b79a40)')

for name in ('gymtrack-deploy.yml', 'gymtrack-mcp-deploy.yml',
              'deploy-production-platform.yml', 'deploy-production-health-probe.yml'):
    if docs[name].get('concurrency', {}).get('cancel-in-progress') is not False:
        fail(f'{name}: production must never cancel an in-progress deployment')

website_concurrency = docs['website-deploy.yml']['jobs']['deploy'].get('concurrency', {})
if "inputs.target == 'staging'" not in str(website_concurrency.get('cancel-in-progress', '')):
    fail('website-deploy.yml: cancellation must be enabled only for staging')

eas = jobs.get('eas-update-production', {})
if eas.get('environment') != 'production':
    fail('ci.yml: EAS update must use the production environment')
if eas.get('concurrency', {}).get('cancel-in-progress') is not False:
    fail('ci.yml: EAS production update must never cancel in progress')

# W43 audit F1: every `needs.changes.outputs.<name>` reference must resolve
# to a declared job output. The earlier contract suite checked merge-gate
# dependency + always() on the deploy job but not the producer/consumer
# mapping, which is how the unexported `content_scheduler_api` filter
# slipped through. Pair this with the path-fixture block below so the
# regression stays caught even when the workflow is re-shaped.
changes_outputs = set(jobs.get('changes', {}).get('outputs', {}).keys())
output_ref_re = re.compile(r'needs\.changes\.outputs\.([A-Za-z_][A-Za-z0-9_]*)')
consumer_refs = set()
for job_name, job in jobs.items():
    if not isinstance(job, dict):
        continue
    condition = str(job.get('if', ''))
    consumer_refs.update(output_ref_re.findall(condition))
if not consumer_refs:
    fail('ci.yml: no needs.changes.outputs references found in deploy/clippy conditions')
missing_producers = sorted(consumer_refs - changes_outputs)
if missing_producers:
    fail(
        'ci.yml: needs.changes.outputs references without a matching producer: '
        f'{missing_producers}'
    )

# W43 audit F1 (AC3) — self-test: if the platform producer is removed, the
# producer/consumer check above must fail. Run the assertion against a
# mutated copy of the changes outputs and confirm it trips. Skipped only
# when the suite has nothing to prove (zero consumers), which the check
# above already guards against.
mutated_outputs = set(changes_outputs)
if 'website' in mutated_outputs:
    mutated_outputs.discard('website')
    if not (consumer_refs - mutated_outputs):
        fail(
            'ci.yml: producer/consumer check did not fail when website '
            'was removed from the changes job outputs — regression test is broken'
        )

# W43 audit F1 (AC2) — schedule-only path fixtures: a scheduler-only
# change must select the scheduler API deployment; an unrelated change
# must not. Parse the dorny/paths-filter `filters:` block so the fixture
# exercises the same matcher the real action uses, instead of relying on
# substring heuristics that drift when filter entries are added.
filter_step = next(
    (
        step for step in jobs.get('changes', {}).get('steps', [])
        if isinstance(step, dict) and step.get('id') == 'filter'
    ),
    None,
)
if not filter_step:
    fail('ci.yml: changes job must include a dorny/paths-filter step with id=filter')
else:
    filters_text = str(filter_step.get('with', {}).get('filters', ''))
    parsed_filters = yaml.safe_load(filters_text) or {}
    if not isinstance(parsed_filters, dict):
        fail('ci.yml: paths-filter filters must parse to a mapping')

    def matches_filter(changed_path, globs):
        if not isinstance(globs, list):
            return False
        for glob in globs:
            if not isinstance(glob, str):
                continue
            if fnmatch.fnmatch(changed_path, glob):
                return True
        return False

    def selected_outputs(changed_paths):
        return {
            name
            for name, globs in parsed_filters.items()
            if any(matches_filter(path, globs) for path in changed_paths)
        }

    # 'platform' is NOT in this set: task 39b79a40 removed its only
    # staging consumer (deploy-platform-staging), but deploy-platform-
    # production still gates on needs.changes.outputs.platform, exactly
    # as it did before this task, so an unrelated push to main does not
    # redeploy the production platform. 'health_probe' has no remaining
    # consumer after task 39b79a40 and must stay retired.
    retired_filters = {'content_scheduler_api', 'auto_post_worker', 'health_probe'}
    present_retired_filters = sorted(retired_filters & set(parsed_filters))
    if present_retired_filters:
        fail(
            'ci.yml: paths-filter still declares retired filter(s) '
            f'{present_retired_filters} — task 39b79a40 removed the push-to-main '
            'staging platform/health-probe deploy jobs these outputs fed'
        )
    if 'platform' not in parsed_filters:
        fail(
            'ci.yml: paths-filter is missing the platform filter — '
            'deploy-platform-production still needs it to avoid redeploying '
            'production on an unrelated push to main'
        )

    scheduler_only_change = ['services/content-scheduler-api/src/server.ts']
    selected_scheduler_only = selected_outputs(scheduler_only_change)
    for retired_filter in ('content_scheduler_api', 'auto_post_worker'):
        if retired_filter in selected_scheduler_only:
            fail(
                f'ci.yml: scheduler-only change selected retired filter {retired_filter!r}: '
                f'changed={scheduler_only_change}, selected={sorted(selected_scheduler_only)}'
            )

    unrelated_change = ['apps/website/src/pages/index.tsx']
    selected_unrelated = selected_outputs(unrelated_change)
    for retired_filter in ('content_scheduler_api', 'auto_post_worker'):
        if retired_filter in selected_unrelated:
            fail(
                f'ci.yml: unrelated website change selected retired filter {retired_filter!r}: '
                f'changed={unrelated_change}, selected={sorted(selected_unrelated)}'
            )
    if 'website' not in selected_unrelated:
        fail(
            'ci.yml: unrelated website change did not select the website filter: '
            f'changed={unrelated_change}, selected={sorted(selected_unrelated)}'
        )

if failures:
    for message in failures:
        print(f'FAIL: {message}', file=sys.stderr)
    raise SystemExit(1)

print('ci-deployment-gates: ok')
PY
