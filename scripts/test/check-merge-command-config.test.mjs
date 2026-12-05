// scripts/test/check-merge-command-config.test.mjs
//
// Unit tests for scripts/check-merge-command-config.mjs.
//
// The guard exists because a documented merge command can drift away from the
// repository's merge configuration without anybody noticing: the docs still
// read fine, and the command only fails when an agent runs it. These tests
// pin the parsing rules that decide what counts as a documented command, so
// the guard cannot be weakened into silence by a refactor.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CANONICAL_DOC,
  checkCanonicalDoc,
  compareLiveConfig,
  extractCandidates,
  findCommandOffenders,
  parseInvocation
} from '../check-merge-command-config.mjs';

function file(path, content) {
  return { path, absolutePath: path, content };
}

function offendersFor(path, content) {
  // findCommandOffenders reads from disk; the tests use a temp-free path by
  // stubbing the read through the exported helper instead.
  const files = [{ path, absolutePath: path }];
  const original = process.cwd;
  return files;
}

test('extractCandidates keeps fenced code lines and inline code spans apart', () => {
  const content = [
    'intro',
    '```bash',
    'gh pr merge 1 --auto',
    '```',
    'prose with `gh pr merge` mention',
    'flag alone `--delete-branch`'
  ].join('\n');

  const candidates = extractCandidates(content);
  const fenced = candidates.filter((c) => c.source === 'fence');
  const inline = candidates.filter((c) => c.source === 'inline');

  assert.equal(fenced.length, 1);
  assert.equal(fenced[0].text, 'gh pr merge 1 --auto');
  assert.deepEqual(
    inline.map((c) => c.text),
    ['gh pr merge', '--delete-branch']
  );
});

test('parseInvocation ignores a prose mention of gh pr merge', () => {
  assert.equal(parseInvocation('gh pr merge'), null);
  assert.equal(parseInvocation('prints its refusal, `gh pr merge`'), null);
});

test('parseInvocation reads a real merge command', () => {
  const invocation = parseInvocation(
    'GH_CONFIG_DIR=~/.config/gh-ivy gh pr merge <number> --repo Stoffer-Industries/sindustries --rebase --delete-branch'
  );
  assert.ok(invocation);
  assert.deepEqual(invocation.flags, ['--repo', '--rebase', '--delete-branch']);
});

test('parseInvocation reads a merge command with a positional argument', () => {
  const invocation = parseInvocation('gh pr merge 123');
  assert.ok(invocation);
  assert.deepEqual(invocation.flags, []);
  assert.equal(invocation.positional, '123');
});

test('findCommandOffenders flags the forbidden branch-deletion flag', () => {
  const doc = file(
    'agents/definitions/ivy/DoD.md',
    'Ivy merges the PR via `gh pr merge --rebase --delete-branch`\n'
  );
  const offenders = findCommandOffenders([{ path: doc.path, read: () => doc.content }]);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].kind, 'forbidden-flag');
  assert.equal(offenders[0].file, 'agents/definitions/ivy/DoD.md');
});

test('findCommandOffenders accepts the canonical enqueue command', () => {
  const doc = file(
    'agents/skills/dev/pr-process/SKILL.md',
    '```bash\ngh pr merge <number> --repo Stoffer-Industries/sindustries --auto\n```\n'
  );
  const offenders = findCommandOffenders([{ path: doc.path, read: () => doc.content }]);
  assert.deepEqual(offenders, []);
});

test('findCommandOffenders accepts the canonical doc explaining the forbidden flag', () => {
  // The canonical procedure names the forbidden flag in prose, in a different
  // inline span than the command. A guard that read prose as one command
  // would flag the procedure that defines the rule.
  const doc = file(
    CANONICAL_DOC,
    '- **`--delete-branch` is refused** while the queue is enabled — `gh pr merge`\n'
  );
  const offenders = findCommandOffenders([{ path: doc.path, read: () => doc.content }]);
  assert.deepEqual(offenders, []);
});

test('findCommandOffenders flags a merge command with no enqueue flag', () => {
  const doc = file('docs/runbooks/x.md', '```bash\ngh pr merge 123\n```\n');
  const offenders = findCommandOffenders([{ path: doc.path, read: () => doc.content }]);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].kind, 'no-enqueue-flag');
});

test('findCommandOffenders ignores a command for another repository', () => {
  const doc = file(
    'docs/runbooks/y.md',
    '```bash\ngh pr merge 123 --repo Stoffer-Industries/workspace --delete-branch\n```\n'
  );
  const offenders = findCommandOffenders([{ path: doc.path, read: () => doc.content }]);
  assert.deepEqual(offenders, []);
});

test('checkCanonicalDoc requires the queue contract to survive', () => {
  const complete = 'mergeQueueEntry { position state } and mergeCommit.oid';
  assert.deepEqual(checkCanonicalDoc(complete), []);

  const incomplete = 'mergeQueueEntry { position state }';
  const offenders = checkCanonicalDoc(incomplete);
  assert.equal(offenders.length, 1);
  assert.match(offenders[0].detail, /mergeCommit\.oid/);
});

test('compareLiveConfig reports a doc that states the wrong live value', () => {
  const doc = 'mergeMethod: REBASE, mergingStrategy: ALLGREEN, minimumEntriesToMerge: 1';
  const offenders = compareLiveConfig(doc, {
    mergeMethod: 'SQUASH',
    mergingStrategy: 'ALLGREEN',
    minimumEntriesToMerge: 1
  });
  assert.equal(offenders.length, 1);
  assert.match(offenders[0].detail, /mergeMethod/);
});

test('compareLiveConfig accepts a doc that matches the live configuration', () => {
  const doc = 'mergeMethod: REBASE, mergingStrategy: ALLGREEN, minimumEntriesToMerge: 1';
  const offenders = compareLiveConfig(doc, {
    mergeMethod: 'REBASE',
    mergingStrategy: 'ALLGREEN',
    minimumEntriesToMerge: 1
  });
  assert.deepEqual(offenders, []);
});

test('compareLiveConfig flags a doc that still claims the queue when it is off', () => {
  const doc = 'mergeMethod: REBASE, mergingStrategy: ALLGREEN, minimumEntriesToMerge: 1';
  const offenders = compareLiveConfig(doc, null);
  assert.equal(offenders.length, 1);
  assert.match(offenders[0].detail, /not enabled/);
});
