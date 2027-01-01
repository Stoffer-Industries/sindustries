/**
 * Structured acceptance criteria — pure helpers (task `221d02ad`, M1b).
 *
 * Acceptance criteria stop being markdown parsed out of a task's
 * description and become a first-class child table
 * (`TaskAcceptanceCriterion`, task `221d02ad` M1a). This module owns the
 * parts of that contract that must be decided in ONE place:
 *
 *   - the STATUS vocabulary (`pending | met | maybe | deferred`),
 *   - LABEL assignment (`AC1`, `AC2`, ... by position) and the rule that a
 *     label is stable thereafter,
 *   - the CANONICAL serialisation that `Task.acDigest` is computed over,
 *   - the request-shape validation shared by `POST /tasks`,
 *     `PUT /tasks/:id/acceptance-criteria` and
 *     `PATCH /tasks/:id/acceptance-criteria/:criterionId`.
 *
 * Everything here is a PURE function: no DB, no clock, no request object.
 * The routes do the IO.
 *
 * WHY THE DIGEST IS OVER `(label, text, status)` AND NOT THE DESCRIPTION
 *
 * `Task.acDigest` replaces the acceptance-criteria part of the description
 * drift detection (AC6). It must change when a criterion's TEXT or STATUS
 * changes, and must NOT change when unrelated prose in the description
 * changes. A digest over the structured rows has that property by
 * construction; a digest over the description does not.
 *
 * The serialisation is a JSON array of `[label, text, status]` triples in
 * position order. JSON is used rather than a hand-rolled line format so the
 * serialisation is UNAMBIGUOUS: a criterion whose text contains a newline
 * cannot collide with a criterion boundary. The backfill migration
 * (`scripts/migrate-task-acceptance-criteria.ts`, M1c) and the API must
 * agree byte-for-byte, so both use THIS function.
 */

import { createHash } from 'node:crypto';

/**
 * The status vocabulary. These four values are a CROSS-SERVICE contract:
 * the Rust Lobster, Ash, the Python content-tasks workflow and the Tasks UI
 * all read them. The set is exported as a frozen array so a parity test can
 * assert byte-identity across those languages (the same mechanism
 * `CANONICAL_AC_BULLET_PATTERN` uses).
 */
export const AC_STATUSES = ['pending', 'met', 'maybe', 'deferred'] as const;

export type AcStatus = (typeof AC_STATUSES)[number];

/**
 * Upper bound on the number of criteria one task may carry. A bound keeps a
 * single write from becoming an unbounded bulk insert and keeps the
 * criterion list legible in the UI.
 */
export const MAX_ACCEPTANCE_CRITERIA = 100;

/**
 * Upper bound on one criterion's text. Mirrors the description length cap
 * the API already applies to other free-form task fields.
 */
export const MAX_ACCEPTANCE_CRITERION_TEXT = 2000;

/** The label assigned to the criterion at `position` (0-based). */
export function criterionLabelForPosition(position: number): string {
  return `AC${position + 1}`;
}

/** Whether `value` is one of the four canonical statuses. */
export function isAcStatus(value: unknown): value is AcStatus {
  return typeof value === 'string' && (AC_STATUSES as readonly string[]).includes(value);
}

/**
 * The canonical serialisation of a criterion set: a JSON array of
 * `[label, text, status]` triples in POSITION ORDER.
 *
 * `criteria` is any array of `{ label?, text, status? }`; the label is
 * derived from the position when it is absent, so a caller that has not
 * assigned labels yet (the create path) still produces the same serialisation
 * the persisted rows will produce.
 */
export function canonicalAcSerialisation(criteria): string {
  const triples = (criteria ?? []).map((criterion, index) => [
    typeof criterion?.label === 'string' && criterion.label.length > 0
      ? criterion.label
      : criterionLabelForPosition(index),
    typeof criterion?.text === 'string' ? criterion.text : '',
    typeof criterion?.status === 'string' ? criterion.status : 'pending'
  ]);
  return JSON.stringify(triples);
}

/**
 * sha256 over `canonicalAcSerialisation`, lowercase hex — the value stored
 * in `Task.acDigest`.
 */
export function acDigestFor(criteria): string {
  return createHash('sha256').update(canonicalAcSerialisation(criteria), 'utf8').digest('hex');
}

/**
 * A criterion as accepted by the API, after validation.
 */
export type NormalizedCriterion = {
  label: string;
  text: string;
  status: AcStatus;
};

export type CriterionParseResult = {
  /** True when the payload is a usable criterion set. */
  ok: boolean;
  /** The parsed criteria (empty when `ok` is false). */
  criteria: NormalizedCriterion[];
  /** Stable machine-readable error code, set only when `ok` is false. */
  code?: string;
  /** Human-readable reason, set only when `ok` is false. */
  message?: string;
};

/**
 * Validate the criteria carried by a `POST /tasks` body.
 *
 * The create path assigns the LABELS SERVER-SIDE by position, so a
 * `label` in the submitted payload is ignored — a caller cannot pin a label
 * and make the server's numbering disagree with the position it will store.
 * Only `text` and an optional `status` are read.
 */
export function parseCreateCriteria(value: unknown): CriterionParseResult {
  if (value === undefined || value === null) {
    return { ok: true, criteria: [] };
  }
  if (!Array.isArray(value)) {
    return {
      ok: false,
      criteria: [],
      code: 'INVALID_ACCEPTANCE_CRITERIA',
      message: 'acceptanceCriteria must be an array of { text, status? } entries'
    };
  }
  if (value.length > MAX_ACCEPTANCE_CRITERIA) {
    return {
      ok: false,
      criteria: [],
      code: 'INVALID_ACCEPTANCE_CRITERIA',
      message: `acceptanceCriteria must carry at most ${MAX_ACCEPTANCE_CRITERIA} entries`
    };
  }

  const criteria: NormalizedCriterion[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}] must be an object with a text field`
      };
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}].text must be a non-empty string`
      };
    }
    if (text.length > MAX_ACCEPTANCE_CRITERION_TEXT) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}].text must be at most ${MAX_ACCEPTANCE_CRITERION_TEXT} characters`
      };
    }
    const status = entry.status === undefined || entry.status === null
      ? 'pending'
      : entry.status;
    if (!isAcStatus(status)) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_AC_STATUS',
        message: `acceptanceCriteria[${index}].status must be one of: ${AC_STATUSES.join(', ')}`
      };
    }
    criteria.push({ label: criterionLabelForPosition(index), text, status });
  }

  return { ok: true, criteria };
}

/**
 * Validate the criteria carried by a `PUT /tasks/:id/acceptance-criteria`
 * body.
 *
 * The replace path is used by the migration and by bulk tooling, so the
 * LABELS ARE PART OF THE CONTRACT there: the server rejects a set whose
 * labels are not `AC1..ACn` in order. That is what makes a replace
 * deterministic — the label a PR body cites (`- [x] AC3: ...`) keeps
 * pointing at the same criterion.
 */
export function parseReplaceCriteria(value: unknown): CriterionParseResult {
  if (!Array.isArray(value)) {
    return {
      ok: false,
      criteria: [],
      code: 'INVALID_ACCEPTANCE_CRITERIA',
      message: 'acceptanceCriteria must be an array of { label, text, status? } entries'
    };
  }
  if (value.length > MAX_ACCEPTANCE_CRITERIA) {
    return {
      ok: false,
      criteria: [],
      code: 'INVALID_ACCEPTANCE_CRITERIA',
      message: `acceptanceCriteria must carry at most ${MAX_ACCEPTANCE_CRITERIA} entries`
    };
  }

  const criteria: NormalizedCriterion[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}] must be an object with label, text and status fields`
      };
    }
    const expectedLabel = criterionLabelForPosition(index);
    const label = typeof entry.label === 'string' ? entry.label.trim() : '';
    if (label !== expectedLabel) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}].label must be "${expectedLabel}" — a replaced set must be labelled AC1..ACn in order`
      };
    }
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}].text must be a non-empty string`
      };
    }
    if (text.length > MAX_ACCEPTANCE_CRITERION_TEXT) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_ACCEPTANCE_CRITERIA',
        message: `acceptanceCriteria[${index}].text must be at most ${MAX_ACCEPTANCE_CRITERION_TEXT} characters`
      };
    }
    const status = entry.status === undefined || entry.status === null
      ? 'pending'
      : entry.status;
    if (!isAcStatus(status)) {
      return {
        ok: false,
        criteria: [],
        code: 'INVALID_AC_STATUS',
        message: `acceptanceCriteria[${index}].status must be one of: ${AC_STATUSES.join(', ')}`
      };
    }
    criteria.push({ label, text, status });
  }

  return { ok: true, criteria };
}

/**
 * The public shape of one criterion. Used by the response mapper so every
 * route that returns criteria returns the SAME shape.
 */
export function mapAcceptanceCriterion(criterion) {
  return {
    id: criterion.id,
    label: criterion.label,
    text: criterion.text,
    status: criterion.status,
    position: criterion.position
  };
}

/**
 * Map a task's criterion rows into the public shape, ordered by position.
 *
 * Returns `undefined` (not `[]`) when the relation was NOT loaded, so a
 * caller can tell "this task has no criteria" (an empty array) from "this
 * response did not load the criteria at all" (the field absent). Without
 * that distinction a caller would read a missing relation as "the task has
 * no criteria" and silently wipe a set it never saw.
 */
export function mapAcceptanceCriteria(rows): Array<ReturnType<typeof mapAcceptanceCriterion>> | undefined {
  if (!Array.isArray(rows)) return undefined;
  return [...rows]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(mapAcceptanceCriterion);
}
