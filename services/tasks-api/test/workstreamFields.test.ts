import { describe, expect, it } from 'vitest';

import { acceptanceCriteriaText } from '../src/routes/tasks/_validation.ts';
import {
  PENDING_PR,
  applyWorkstreamFields,
  formatPrEntries,
  mergePrEntries,
  parsePrEntries,
  parseWorkstreamSection,
  selectWorkstreamBullet
} from '../src/routes/tasks/_workstreams.ts';

const DESCRIPTION = [
  '**Context:** a task with a workstreams block.',
  '',
  '---',
  '',
  '**Acceptance Criteria**',
  '',
  '- [ ] AC1: The write lands in the same action that opens the PR.',
  '- [ ] AC2: The record is refreshed when the PR is flipped or merged.',
  '',
  '---',
  '',
  '**Workstreams**',
  '',
  '- Owner: Rowan',
  '  Repo: Stoffer-Industries/sindustries',
  '  Branch: (pending)',
  '  PR: (pending)',
  ''
].join('\n');

describe('parseWorkstreamSection', () => {
  it('finds the workstreams heading and its top-level bullets', () => {
    const section = parseWorkstreamSection(DESCRIPTION);
    expect(section).not.toBeNull();
    expect(section!.bullets).toHaveLength(1);
    expect(section!.bullets[0].owner).toBe('Rowan');
  });

  it('returns null when the description has no workstreams section', () => {
    expect(parseWorkstreamSection('**Context:** nothing here')).toBeNull();
  });

  it('defaults a bullet with no Owner tag to Implementer', () => {
    const section = parseWorkstreamSection(['**Workstreams**', '', '- Branch: x'].join('\n'));
    expect(section!.bullets[0].owner).toBe('Implementer');
  });
});

describe('selectWorkstreamBullet', () => {
  const multi = [
    '**Workstreams**',
    '',
    '- Owner: Rowan',
    '  Branch: task-a',
    '- Owner: Lox',
    '  Branch: task-b',
    ''
  ].join('\n');

  it('selects by owner', () => {
    const section = parseWorkstreamSection(multi);
    const selection = selectWorkstreamBullet(section, 'lox');
    expect(selection.ok).toBe(true);
    expect(selection.ok && selection.bullet.owner).toBe('Lox');
  });

  it('refuses an ambiguous task when no owner is given', () => {
    const selection = selectWorkstreamBullet(parseWorkstreamSection(multi));
    expect(selection.ok).toBe(false);
    expect(selection.ok === false && selection.reason).toBe('ambiguous');
  });

  it('selects the only bullet when the task has one', () => {
    const selection = selectWorkstreamBullet(parseWorkstreamSection(DESCRIPTION));
    expect(selection.ok).toBe(true);
  });

  it('reports not_found for an owner that is not on the task', () => {
    const selection = selectWorkstreamBullet(parseWorkstreamSection(DESCRIPTION), 'Ivy');
    expect(selection.ok === false && selection.reason).toBe('not_found');
  });
});

describe('applyWorkstreamFields', () => {
  it('rewrites only the Branch and PR lines', () => {
    const result = applyWorkstreamFields(DESCRIPTION, {
      branch: 'task-0626a7b6-workstream-pr-freshness',
      pr: 'https://github.com/Stoffer-Industries/sindustries/pull/1306',
      prState: 'opened'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.changed).toBe(true);
    expect(result.description).toContain('  Branch: task-0626a7b6-workstream-pr-freshness');
    expect(result.description).toContain(
      '  PR: https://github.com/Stoffer-Industries/sindustries/pull/1306 (opened)'
    );
    // Every non-workstream line is byte-identical.
    const before = DESCRIPTION.split('\n');
    const after = result.description.split('\n');
    expect(after).toHaveLength(before.length);
    for (let i = 0; i < before.length; i += 1) {
      if (before[i].includes('Branch:') || before[i].includes('PR:')) continue;
      expect(after[i]).toBe(before[i]);
    }
  });

  it('leaves the acceptance criteria text byte-identical', () => {
    const result = applyWorkstreamFields(DESCRIPTION, {
      branch: 'task-0626a7b6-workstream-pr-freshness',
      pr: 'https://github.com/Stoffer-Industries/sindustries/pull/1306'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(acceptanceCriteriaText(result.description)).toEqual(acceptanceCriteriaText(DESCRIPTION));
  });

  it('is idempotent', () => {
    const update = {
      branch: 'task-0626a7b6-workstream-pr-freshness',
      pr: 'https://github.com/Stoffer-Industries/sindustries/pull/1306',
      prState: 'opened' as const
    };
    const first = applyWorkstreamFields(DESCRIPTION, update);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = applyWorkstreamFields(first.description, update);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.description).toBe(first.description);
    expect(second.changed).toBe(false);
  });

  it('never truncates an existing PR list', () => {
    const withList = [
      '**Workstreams**',
      '',
      '- Owner: Rowan',
      '  Branch: task-a',
      '  PR: https://github.com/o/r/pull/1, https://github.com/o/r/pull/2 (merged)',
      ''
    ].join('\n');
    const result = applyWorkstreamFields(withList, {
      pr: 'https://github.com/o/r/pull/3',
      prState: 'ready_for_review'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.description).toContain('https://github.com/o/r/pull/1');
    expect(result.description).toContain('https://github.com/o/r/pull/2 (merged)');
    expect(result.description).toContain('https://github.com/o/r/pull/3 (ready_for_review)');
  });

  it('replaces the (pending) sentinel on first write', () => {
    const result = applyWorkstreamFields(DESCRIPTION, {
      pr: 'https://github.com/o/r/pull/9'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    // Only the PR line is written here, so the Branch line keeps its own
    // `(pending)` sentinel - the write must not touch fields it was not given.
    expect(result.description).toContain('  PR: https://github.com/o/r/pull/9');
    expect(result.description).not.toContain(`PR: ${PENDING_PR}`);
  });

  it('annotates an existing PR with a new state without duplicating it', () => {
    const withPr = ['**Workstreams**', '', '- Owner: Rowan', '  PR: https://github.com/o/r/pull/7', ''].join('\n');
    const result = applyWorkstreamFields(withPr, {
      pr: 'https://github.com/o/r/pull/7',
      prState: 'merged'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.description).toContain('https://github.com/o/r/pull/7 (merged)');
    expect(result.description.match(/pull\/7/g)).toHaveLength(1);
  });

  it('inserts the fields when the bullet has no Branch or PR line', () => {
    const bare = ['**Workstreams**', '', '- Owner: Rowan', '  Repo: Stoffer-Industries/sindustries', ''].join('\n');
    const result = applyWorkstreamFields(bare, {
      branch: 'task-new',
      pr: 'https://github.com/o/r/pull/11'
    });
    expect(result.ok).toBe(true);
    if (result.ok === false) return;
    expect(result.description).toContain('  Branch: task-new');
    expect(result.description).toContain('  PR: https://github.com/o/r/pull/11');
  });

  it('refuses to write to an ambiguous task', () => {
    const multi = [
      '**Workstreams**',
      '',
      '- Owner: Rowan',
      '  Branch: task-a',
      '- Owner: Lox',
      '  Branch: task-b',
      ''
    ].join('\n');
    const result = applyWorkstreamFields(multi, { branch: 'task-c' });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('ambiguous');
  });

  it('reports no_workstreams when the section is absent', () => {
    const result = applyWorkstreamFields('**Context:** nothing', { branch: 'task-a' });
    expect(result.ok === false && result.reason).toBe('no_workstreams');
  });
});

describe('PR entry helpers', () => {
  it('parses and formats entries with state annotations', () => {
    const entries = parsePrEntries('https://github.com/o/r/pull/1, https://github.com/o/r/pull/2 (merged)');
    expect(entries).toEqual([
      { url: 'https://github.com/o/r/pull/1', state: null },
      { url: 'https://github.com/o/r/pull/2', state: 'merged' }
    ]);
    expect(formatPrEntries(entries)).toBe(
      'https://github.com/o/r/pull/1, https://github.com/o/r/pull/2 (merged)'
    );
  });

  it('treats (pending) as an empty list', () => {
    expect(parsePrEntries(PENDING_PR)).toEqual([]);
  });

  it('merges without duplicating and without truncating', () => {
    const existing = parsePrEntries('https://github.com/o/r/pull/1');
    const merged = mergePrEntries(existing, 'https://github.com/o/r/pull/2', 'opened');
    expect(merged).toHaveLength(2);
    const same = mergePrEntries(merged, 'https://github.com/o/r/pull/1', 'merged');
    expect(same).toHaveLength(2);
    expect(same[0]).toEqual({ url: 'https://github.com/o/r/pull/1', state: 'merged' });
  });
});
