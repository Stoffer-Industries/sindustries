import { createHash } from 'node:crypto';
import { acceptanceCriteriaText } from './_validation.ts';

/**
 * The acceptance-criteria BINDING digest.
 *
 * An approval row (`tech_design`, and eventually the other lane that will be
 * widened to it) records WHICH acceptance-criteria section it certified. This
 * module owns that binding in two directions:
 *
 *   - `acSectionDigestForDescription` — the WRITE side. It hashes the task
 *     description's acceptance-criteria list into a domain-separated digest
 *     and is called at the single grant choke point.
 *   - `isTaskAcDigest` — the READ side. It recognises a digest of this
 *     family, so a row that carries one can be compared against the task's
 *     CURRENT AC section.
 *
 * Two digest families exist on `TaskApproval.verifiedAcSectionDigest` and they
 * must never be confused:
 *
 *   | family | shape | written by | meaning |
 *   |---|---|---|---|
 *   | QA attestation | bare sha256 hex | the Rust `feature-task` crate, from the PR body | the PR body the QA agent attested to |
 *   | THIS family | `taskac:v1:<sha256hex>` | this module, from the task description | the task AC section the approval certified |
 *
 * A row that carries a digest of the OTHER family reads as UNBOUND here, which
 * is the conservative outcome: an unbound row is left alone, never spuriously
 * revoked.
 *
 * Domain separation is a value-format convention, not a schema constraint:
 * nothing in the database enforces the prefix. The prefix is what keeps the
 * two families apart, so the only writer and the only reader both check it.
 */

/** The domain-separation prefix for this digest family. */
export const TASK_AC_DIGEST_PREFIX = 'taskac:v1:';

/**
 * The digest of a task with NO parseable acceptance criteria, as computed by
 * the RETIRED `specChecksum` lane (`sha256('{"acceptanceCriteria":[]}')`).
 *
 * It is recorded here as a named constant purely so the regression test can
 * assert against the LITERAL value rather than recomputing it — nine live
 * tasks carry this value on their `specChecksum`, and it must never be
 * mistaken for an AC-section identity.
 */
export const EMPTY_AC_LIST_SPEC_CHECKSUM =
  '517f06ae561c3af7bc417fe553f68875b52aea856641fcc85cf6ccb5d6c4df05';

/**
 * Compute the binding digest for a task description's acceptance-criteria
 * section.
 *
 * Returns `null` when the description has NO parseable acceptance criteria:
 * a task with no AC section has NO binding, and must not be given a digest
 * that a later comparison could mistake for an identity (the `517f06ae…`
 * failure mode this task exists to close).
 *
 * The digest is checkbox-independent: `acceptanceCriteriaText` strips the
 * `- [ ]` / `- [x]` marker and keeps the criterion text, so ticking a box
 * does not change the binding. The retired `**Approved by Tom**` marker line
 * is excluded by the same helper.
 */
export function acSectionDigestForDescription(description: string | null | undefined): string | null {
  const criteria = acceptanceCriteriaText(description);
  if (criteria.length === 0) return null;
  const hash = createHash('sha256')
    .update('taskac:v1\n' + JSON.stringify(criteria))
    .digest('hex');
  return TASK_AC_DIGEST_PREFIX + hash;
}

/**
 * Whether a stored value is a digest of THIS family.
 *
 * The bare-hex `qa_agent` attestation family is deliberately NOT recognised:
 * a `tech_design` row carrying one is unbound, not mismatched.
 */
export function isTaskAcDigest(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(TASK_AC_DIGEST_PREFIX);
}

/**
 * Whether an approval row has become STALE because the task's
 * acceptance-criteria TEXT changed (design decision D4 of task 7ef87027).
 *
 * The unifying rule: *an approval certifies something about the acceptance
 * criteria. When the acceptance criteria text changes, every approval that
 * certified the old text is stale.*
 *
 * | row | stored binding | stale? |
 * |---|---|---|
 * | `tech_design` | `taskac:v1:…` | yes, when it differs from the task's CURRENT AC section |
 * | `tech_design` | none (null, or the other family) | no - there is nothing to compare, and AC3 forbids inventing one from an empty list |
 * | `qa_agent` | bare-hex PR-body family | yes - the PR body is not reachable from the API, so the task's AC change is what says the attestation is out of date |
 * | `accepted` | none | yes - Tom signed off on the delivery of the old AC text |
 * | `spec` | - | not this rule's business; the existing specChecksum-driven revocation owns it (D6) |
 */
export function isStaleAcApproval(
  row: { type?: string | null; verifiedAcSectionDigest?: string | null } | null | undefined,
  nextAcDigest: string | null,
): boolean {
  const type = row?.type;
  if (type === 'tech_design') {
    const stored = row.verifiedAcSectionDigest;
    // Unbound rows are left alone: the conservative outcome is no
    // revocation, never a cross-family mismatch and never a spurious one.
    if (!isTaskAcDigest(stored)) return false;
    return stored !== nextAcDigest;
  }
  if (type === 'qa_agent' || type === 'accepted') return true;
  return false;
}
