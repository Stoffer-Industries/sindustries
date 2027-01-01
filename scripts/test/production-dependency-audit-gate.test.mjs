#!/usr/bin/env node
/**
 * The production-dependency audit gate must FAIL when an in-scope
 * critical/high finding carries no DECISION.
 *
 * Task: 1cbf0b19-c17e-4c15-b2c1-26cec29e18d5 (AC6 / AC7).
 *
 * The policy says every actionable critical/high must be `fixed` or `accepted`
 * with a written rationale, but the check the gate ran was
 * `known.decision === 'open' || !known.rationale`. A baseline entry whose
 * decision was `triaged` (in a shipped closure, no request path) or
 * `not-actionable` (build tooling / dev-only) carries a rationale, so it
 * passed the gate with no decision at all once the finding escalated to
 * critical/high, or moved into a shipped closure.
 *
 * This test drives the exported decision rule directly, so it needs no
 * `npm audit` call, no network egress and no credential.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateBaselineDecision } from '../audit/production-dependency-audit.mjs';

/** A current in-scope critical/high finding. */
const IN_SCOPE = {
  package: 'left-pad',
  severity: 'critical',
  closure: 'server-closure',
  reachableFrom: ['services/tasks-api'],
};

test('a finding with no baseline entry is a NEW in-scope failure', () => {
  assert.match(evaluateBaselineDecision(null, IN_SCOPE), /NEW in-scope critical finding/);
});

test('a finding decided fixed and present again is a regression', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'fixed', rationale: 'pinned to >=2.0.8' },
    IN_SCOPE,
  );
  assert.match(failure, /the fix regressed/);
});

test('a triaged classification is not a decision for an in-scope critical/high', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'triaged', rationale: 'moderate while it was classified' },
    IN_SCOPE,
  );
  assert.match(failure, /decision is 'triaged'/);
  assert.match(failure, /must be recorded as fixed or accepted/);
});

test('a not-actionable classification is not a decision either', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'not-actionable', rationale: 'reached only through devDependencies' },
    IN_SCOPE,
  );
  assert.match(failure, /decision is 'not-actionable'/);
});

test('an open decision fails', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'open', rationale: null },
    IN_SCOPE,
  );
  assert.match(failure, /decision is 'open'/);
});

test('an acceptance without a written rationale fails', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'accepted', rationale: null },
    IN_SCOPE,
  );
  assert.match(failure, /carries no written rationale/);
});

test('an acceptance with a written rationale passes', () => {
  const failure = evaluateBaselineDecision(
    { package: 'left-pad', decision: 'accepted', rationale: 'not exploitable on the deploy target' },
    IN_SCOPE,
  );
  assert.equal(failure, null);
});
