import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  CANONICAL_AC_BULLET_PATTERN,
  RUST_PROSE_AC_BULLET_PATTERN,
  findAcFormatViolation
} from '../src/lib/taskAcFormat.ts';

// Creation-time acceptance-criteria format gate (task
// 6bf6e9a4-938f-4f20-8c1c-6aa93d0fed73, AC3).
//
// The AC-coverage gate grades a task against the criteria it can PARSE. A
// description whose criteria are written in another shape parses to ZERO
// criteria, so the gate returns `failures: []` — a vacuous pass that looks
// exactly like a clean one. These tests pin the creation-time gate that stops
// a NEW task from entering the board in that shape.
//
// Path computation assumes vitest runs from services/tasks-api/ with
// services/tasks-api/test/<this-file>.

const REPO_ROOT = resolve(
  dirname(new URL(import.meta.url).pathname),
  '..',
  '..',
  '..'
);

describe('findAcFormatViolation', () => {
  it('accepts a description with canonical criteria', () => {
    const description = [
      '## Summary',
      'Fix the parser.',
      '',
      '## Acceptance Criteria',
      '- [ ] AC1: The parser recognises both forms',
      '- [ ] AC2: The gate grades what it parsed',
      ''
    ].join('\n');
    expect(findAcFormatViolation(description)).toBeNull();
  });

  it('accepts the bold-label and checked canonical forms', () => {
    expect(
      findAcFormatViolation('- [ ] **AC1**: Done (testID: 1)\n- [x] AC2: Done')
    ).toBeNull();
  });

  it('accepts a description with no acceptance criteria at all', () => {
    expect(findAcFormatViolation('## Summary\nJust a summary.')).toBeNull();
    expect(findAcFormatViolation(null)).toBeNull();
    expect(findAcFormatViolation(undefined)).toBeNull();
    expect(findAcFormatViolation('')).toBeNull();
  });

  it('rejects the prose bullet form with a line-accurate message', () => {
    const description = [
      '## Summary',
      'Fix the parser.',
      '',
      '- AC1. The parser recognises both forms',
      '- AC2: The gate grades what it parsed'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation).not.toBeNull();
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(4);
    expect(violation?.message).toContain('- [ ] AC<n>: <outcome>');
  });

  it('rejects the checkbox-with-dash form', () => {
    const violation = findAcFormatViolation('- [x] AC1 - regression test: both forms parse');
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(1);
  });

  it('rejects a numbered criteria item (the gate only parses bullets)', () => {
    const violation = findAcFormatViolation('1. AC1: A numbered item is not a bullet');
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
  });

  it('rejects an acceptance-criteria section with no parseable criterion', () => {
    const description = [
      '## Summary',
      'Fix the parser.',
      '',
      '**Acceptance Criteria**',
      '- The parser recognises both forms',
      '- The gate grades what it parsed'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_SECTION_NOT_GRADEABLE');
    expect(violation?.line).toBe(4);
  });

  it('does not mistake a quoted example for a criterion', () => {
    const description = [
      '## Summary',
      'The old regex was `- [ ] ACn:` and prose such as `- ACn. ...` did not parse.',
      '',
      '## Acceptance Criteria',
      '- [ ] AC1: The parser recognises both forms'
    ].join('\n');
    expect(findAcFormatViolation(description)).toBeNull();
  });

  it('accepts a criteria section that has canonical criteria plus prose notes', () => {
    const description = [
      '## Acceptance Criteria',
      '- [ ] AC1: The parser recognises both forms',
      '',
      '**Effort:** M. **Risk:** Med.'
    ].join('\n');
    expect(findAcFormatViolation(description)).toBeNull();
  });

  // Task c956910e: the gate rejected task `6bf6e9a4`'s OWN description
  // (the task that introduced this file) with AC_FORMAT_NOT_CANONICAL on
  // its line 36, a Scope-section bullet -
  // '- AC1 (already written above) covers the task-description side.' -
  // that merely REFERENCES the AC1 already defined earlier, rather than
  // trying to define it again. Because the same check runs on
  // PATCH /tasks/:id, that made the task permanently un-editable.
  it('accepts a bullet that merely references an already-defined criterion (task c956910e)', () => {
    const description = [
      '## Acceptance Criteria',
      '',
      "- [x] AC1: task_description_acs recognises both the canonical and prose forms",
      '',
      '**Scope is now explicitly both sides of the same choke point:**',
      '- AC1 (already written above) covers the task-description side.'
    ].join('\n');
    expect(findAcFormatViolation(description)).toBeNull();
  });

  it('still rejects a genuine prose-form criterion that has no earlier canonical definition (task c956910e control)', () => {
    // Same shape as the referencing bullet above (no checkbox, AC label as
    // the first token) but AC1 never appears canonically anywhere else in
    // the description, so this IS an attempt to define AC1, in the wrong
    // shape, and must still fail. This is the distinction AC2 requires:
    // the referencing bullet above passes, this one still fails.
    const description = [
      '## Acceptance Criteria',
      '',
      '- AC1. The parser recognises both forms'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(3);
  });

  it('still rejects a non-canonical bullet for a DIFFERENT, never-canonical label even when another label is canonical (task c956910e control)', () => {
    // A reference-bullet exemption must be scoped to the SAME label, not
    // to "some label somewhere is canonical" - AC2 must still fail here
    // even though AC1 is canonical, because AC2 itself is never canonical.
    const description = [
      '## Acceptance Criteria',
      '',
      '- [ ] AC1: The parser recognises both forms',
      '- AC2: The gate grades what it parsed'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.text).toContain('AC2');
  });

  // Quinn's review of PR #1368 (2027-01-02): the reference-bullet
  // exemption was WIDER than "a bullet that references an AC". It also
  // exempted a same-label bullet that the Rust AC extractor reads as a
  // CRITERION, so the two parsers disagreed about the same description:
  // the TS gate accepted a text the Rust gate parsed as TWO AC1 entries,
  // while `specChecksum` is computed over the canonical bullets only.
  // These controls pin the narrowed scope.
  it('still rejects a same-label bullet in the Rust PROSE form (task c956910e control)', () => {
    // `- AC1: ...` is not canonical in the TS gate, but it IS a criterion in
    // the Rust gate: `PROSE_AC_LINE_RE` matches a label followed by `:`. The
    // exemption must NOT swallow it.
    const description = [
      '## Acceptance Criteria',
      '',
      '- [ ] AC1: The parser recognises both forms',
      '- AC1: The parser recognises both forms (restated)'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(4);
    expect(violation?.text).toContain('restated');
  });

  it('still rejects a same-label checkbox-with-dash bullet (task c956910e control)', () => {
    // `- [x] AC1 - ...` is the other shape the Rust prose grammar reads as a
    // criterion (`PROSE_AC_LINE_RE` matches a dash separator).
    const description = [
      '## Acceptance Criteria',
      '',
      '- [ ] AC1: The parser recognises both forms',
      '- [x] AC1 - The parser recognises both forms (restated)'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(4);
  });

  it('still rejects a same-label bullet whose label is followed by a full stop (task c956910e control)', () => {
    const description = [
      '## Acceptance Criteria',
      '',
      '- [ ] AC1: The parser recognises both forms',
      '- AC1. The parser recognises both forms (restated)'
    ].join('\n');
    const violation = findAcFormatViolation(description);
    expect(violation?.code).toBe('AC_FORMAT_NOT_CANONICAL');
    expect(violation?.line).toBe(4);
  });

  it('does not treat the referencing bullet as a criterion in the Rust grammar either', () => {
    // The invariant the narrowed exemption rests on: the motivating bullet
    // is a reference in BOTH parsers, so the two never disagree about it.
    // If this ever fails, the Rust gate would parse the description as TWO
    // AC1 entries and the exemption would be unsafe.
    const rustProse = new RegExp(RUST_PROSE_AC_BULLET_PATTERN);
    expect(rustProse.test('- AC1 (already written above) covers the task-description side.')).toBe(false);
    expect(rustProse.test('- AC1: The parser recognises both forms (restated)')).toBe(true);
    expect(rustProse.test('- [x] AC1 - The parser recognises both forms (restated)')).toBe(true);
    expect(rustProse.test('- AC1. The parser recognises both forms (restated)')).toBe(true);
  });
});

describe('cross-language parity with the Rust AC gate', () => {
  it('uses the canonical pattern the Rust gate parses', () => {
    const rustSource = readFileSync(
      resolve(REPO_ROOT, 'agents/workflows/feature-task/src/ac_parsing.rs'),
      'utf8'
    );
    const match = rustSource.match(
      /const CANONICAL_AC_LINE_RE: &str =\s*r"([^"]*)"/
    );
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe(CANONICAL_AC_BULLET_PATTERN);
  });

  it('uses the prose pattern the Rust gate parses', () => {
    // Quinn's review of PR #1368: the reference-bullet exemption decides
    // "is this line a criterion in the Rust gate?" by asking the Rust
    // gate's OWN grammar. If the two grammars drift, the TS gate starts
    // accepting descriptions the Rust gate parses differently - exactly the
    // defect family this file exists to close. So the pattern must stay
    // byte-identical to the Rust gate's `PROSE_AC_LINE_RE`.
    const rustSource = readFileSync(
      resolve(REPO_ROOT, 'agents/workflows/feature-task/src/ac_parsing.rs'),
      'utf8'
    );
    const match = rustSource.match(
      /const PROSE_AC_LINE_RE: &str =\s*r"([^"]*)"/
    );
    expect(match).not.toBeNull();
    expect(match?.[1]).toBe(RUST_PROSE_AC_BULLET_PATTERN);
  });
});

describe('route wiring', () => {
  const routeSource = readFileSync(
    resolve(REPO_ROOT, 'services/tasks-api/src/routes/tasks.ts'),
    'utf8'
  );

  it('gates task creation', () => {
    const create = routeSource.slice(
      routeSource.indexOf("tasksRouter.post('/tasks'"),
      routeSource.indexOf("tasksRouter.patch('/tasks/:id'")
    );
    expect(create).toContain('findAcFormatViolation');
    expect(create).toContain('badRequest');
  });

  it('gates a description rewrite', () => {
    const patch = routeSource.slice(routeSource.indexOf("tasksRouter.patch('/tasks/:id'"));
    expect(patch).toContain('findAcFormatViolation');
  });
});
