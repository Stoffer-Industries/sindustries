import { describe, expect, it } from 'vitest';
import {
  EMPTY_AC_LIST_SPEC_CHECKSUM,
  TASK_AC_DIGEST_PREFIX,
  acSectionDigestForDescription,
  isStaleAcApproval,
  isTaskAcDigest,
} from '../src/routes/tasks/_acBinding.ts';

/**
 * AC1 / AC3 — the acceptance-criteria BINDING digest.
 *
 * Contract (per the task `7ef87027` tech design, Slice 1):
 *   - `acSectionDigestForDescription` returns `null` when the description has
 *     no parseable acceptance criteria (no `- [ ]` / `- [x]` lines): such a
 *     task has NO binding.
 *   - Otherwise it returns `taskac:v1:` + sha256 of `"taskac:v1\n" + JSON(criteria)`.
 *   - The digest is checkbox-independent (ticking a box must not change the
 *     binding) and is unaffected by the retired `**Approved by Tom**` marker.
 *   - The digest is NEVER the retired empty-list `specChecksum` value.
 *   - `isTaskAcDigest` recognises only this family, not the bare-hex
 *     `qa_agent` attestation family.
 */
describe('acSectionDigestForDescription', () => {
  it('returns null for an empty description', () => {
    expect(acSectionDigestForDescription('')).toBeNull();
    expect(acSectionDigestForDescription(null)).toBeNull();
    expect(acSectionDigestForDescription(undefined)).toBeNull();
  });

  it('returns null when the description has no parseable acceptance criteria', () => {
    const description = [
      'Just a paragraph of prose.',
      '',
      '- a dash bullet that is NOT a checkbox',
      '- [ ]no-space-after-the-marker',
      '- [x]AC1: also-no-space',
      '1. a numbered list item',
    ].join('\n');
    expect(acSectionDigestForDescription(description)).toBeNull();
  });

  it('never produces the retired empty-list spec checksum (AC3)', () => {
    const digest = acSectionDigestForDescription('- [ ] AC1: something real');
    expect(digest).not.toBe(EMPTY_AC_LIST_SPEC_CHECKSUM);
    // Asserted against the LITERAL, not a recomputed expectation: the value
    // `517f06ae…` is the one nine live tasks carry on their `specChecksum`.
    expect(EMPTY_AC_LIST_SPEC_CHECKSUM).toBe(
      '517f06ae561c3af7bc417fe553f68875b52aea856641fcc85cf6ccb5d6c4df05',
    );
  });

  it('is prefixed and stable for identical input', () => {
    const description = '- [ ] AC1: first\n- [ ] AC2: second';
    const first = acSectionDigestForDescription(description);
    const second = acSectionDigestForDescription(description);
    expect(first).toBe(second);
    expect(first).toMatch(new RegExp(`^${TASK_AC_DIGEST_PREFIX}[a-f0-9]{64}$`));
  });

  it('changes when one acceptance criterion character changes', () => {
    const before = acSectionDigestForDescription('- [ ] AC1: first\n- [ ] AC2: second');
    const after = acSectionDigestForDescription('- [ ] AC1: first\n- [ ] AC2: seconD');
    expect(before).not.toBe(after);
  });

  it('changes when a criterion is added or removed', () => {
    const one = acSectionDigestForDescription('- [ ] AC1: first');
    const two = acSectionDigestForDescription('- [ ] AC1: first\n- [ ] AC2: second');
    expect(one).not.toBe(two);
  });

  it('is unchanged by a `- [ ]` -> `- [x]` checkbox flip', () => {
    const unchecked = acSectionDigestForDescription('- [ ] AC1: first\n- [x] AC2: second');
    const checked = acSectionDigestForDescription('- [x] AC1: first\n- [x] AC2: second');
    expect(checked).toBe(unchecked);
  });

  it('is unchanged by the retired `**Approved by Tom**` marker toggling', () => {
    const withoutMarker = acSectionDigestForDescription('- [ ] AC1: first');
    const withMarker = acSectionDigestForDescription(
      '- [ ] AC1: first\n- [x] **Approved by Tom**',
    );
    expect(withMarker).toBe(withoutMarker);
  });

  it('ignores non-acceptance-criteria lines', () => {
    const withProse = acSectionDigestForDescription(
      'Some prose before.\n\n- [ ] AC1: first\n\nMore prose after.',
    );
    const bare = acSectionDigestForDescription('- [ ] AC1: first');
    expect(withProse).toBe(bare);
  });
});

describe('isTaskAcDigest', () => {
  it('accepts a digest of this family', () => {
    expect(isTaskAcDigest(acSectionDigestForDescription('- [ ] AC1: first'))).toBe(true);
  });

  it('rejects the bare-hex qa_agent attestation family', () => {
    expect(isTaskAcDigest('bb0c7ff99f4e8a482e48d235957ce9e9c8b88e06bd6476a155f16bacc8034c64')).toBe(
      false,
    );
  });

  it('rejects null, undefined and non-strings', () => {
    expect(isTaskAcDigest(null)).toBe(false);
    expect(isTaskAcDigest(undefined)).toBe(false);
    expect(isTaskAcDigest(42)).toBe(false);
    expect(isTaskAcDigest({})).toBe(false);
  });

  it('rejects a digest of another domain', () => {
    expect(isTaskAcDigest('taskac:v2:abc')).toBe(false);
    expect(isTaskAcDigest('sha256:abc')).toBe(false);
  });
});

describe('isStaleAcApproval', () => {
  const stored = acSectionDigestForDescription('- [ ] AC1: first');
  const next = acSectionDigestForDescription('- [ ] AC1: first\n- [ ] AC2: second');

  it('marks a tech_design row stale when its bound AC section differs', () => {
    expect(isStaleAcApproval({ type: 'tech_design', verifiedAcSectionDigest: stored }, next)).toBe(true);
  });

  it('leaves a tech_design row whose binding still matches alone', () => {
    expect(isStaleAcApproval({ type: 'tech_design', verifiedAcSectionDigest: next }, next)).toBe(false);
  });

  it('leaves an UNBOUND tech_design row alone (AC3)', () => {
    // No binding, nothing to compare, and AC3 forbids inventing one from an
    // empty list. This is also the conservative outcome for a row written by
    // hand or by a future script without the prefix.
    expect(isStaleAcApproval({ type: 'tech_design', verifiedAcSectionDigest: null }, next)).toBe(false);
    expect(isStaleAcApproval({ type: 'tech_design', verifiedAcSectionDigest: undefined }, next)).toBe(false);
    expect(isStaleAcApproval({ type: 'tech_design', verifiedAcSectionDigest: 'bb0c7ff99f4e8a482e48d235957ce9e9c8b88e06bd6476a155f16bacc8034c64' }, next)).toBe(false);
  });

  it('marks a qa_agent and an accepted row stale on an AC-text change', () => {
    expect(isStaleAcApproval({ type: 'qa_agent', verifiedAcSectionDigest: 'bb0c7ff99f4e8a482e48d235957ce9e9c8b88e06bd6476a155f16bacc8034c64' }, next)).toBe(true);
    expect(isStaleAcApproval({ type: 'accepted', verifiedAcSectionDigest: null }, next)).toBe(true);
  });

  it('never touches the spec row (D6)', () => {
    expect(isStaleAcApproval({ type: 'spec', verifiedAcSectionDigest: null }, next)).toBe(false);
  });

  it('ignores a row it does not recognise', () => {
    expect(isStaleAcApproval(null, next)).toBe(false);
    expect(isStaleAcApproval({}, next)).toBe(false);
  });
});
