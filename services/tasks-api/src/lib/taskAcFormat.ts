/**
 * Creation-time enforcement of the canonical acceptance-criteria bullet form.
 *
 * WHY THIS EXISTS (task 6bf6e9a4-938f-4f20-8c1c-6aa93d0fed73)
 *
 * The feature-task AC-coverage gate reads a task description's acceptance
 * criteria with ONE grammar: `agents/workflows/feature-task/src/ac_parsing.rs`
 * (`parse_ac_entries_filtered` -> `task_description_acs`). Before the parser
 * fix shipped in PR #1317 that grammar required a CHECKBOX and a COLON:
 *
 *   ^\s*-\s*\[([xX ])\]\s+(?:\*\*)?(AC\d+)(?:\*\*)?:\s*(.*)$
 *
 * A description that wrote its criteria as prose bullets (`- AC1. ...`) or
 * with a dash separator (`- [x] AC1 - ...`) therefore parsed to ZERO
 * criteria, and the gate then returned `failures: []` — a VACUOUS PASS that
 * looks exactly like a clean one. Three separate live deliveries were graded
 * that way before the parser was fixed (`7a24c653` / PR #1308, `58e5523b` /
 * PR #1311, `e3a3f373` / PR #1312).
 *
 * The parser fix makes EXISTING tasks gradeable again. This module is the
 * DURABLE prevention for NEW tasks: a task cannot be created (or re-described)
 * in a shape the gate cannot grade.
 *
 * REJECT, DO NOT NORMALISE
 *
 * AC3 allows either normalising a non-canonical bullet to the checkbox form
 * or rejecting the create. Normalising is unsafe HERE, and the reason is
 * specific rather than stylistic: the task's `specChecksum` is computed over
 * the description's checkbox bullets (`specChecksumForDescription` ->
 * `acceptanceCriteriaText` in `src/routes/tasks/_spec.ts`) and is used to
 * detect acceptance-criteria DRIFT on every later patch. Rewriting the
 * description server-side would store a description whose canonical form no
 * longer matches the checksum the caller computed from the text it sent, and
 * every subsequent patch would then report spurious drift. So a non-canonical
 * create is REJECTED with an error that names the required format, and the
 * description the caller supplied is stored byte-for-byte.
 *
 * WHAT IS ENFORCED
 *
 *  1. `AC_FORMAT_NOT_CANONICAL` — a bullet (or numbered item) whose first
 *     token is an AC label (`AC1`, `AC2`, ...) must use the canonical form
 *     `- [ ] AC<n>: <outcome>`. The optional bold label form (`- [ ] **AC1**:
 *     ...`) is canonical, and `- [x] **AC1**: ...` is the form the delivery
 *     side uses, so both are accepted.
 *  2. `AC_SECTION_NOT_GRADEABLE` — a description that DECLARES an Acceptance
 *     Criteria section but contains no criterion the gate can parse is
 *     rejected. Without this rule a task can still enter the board with an
 *     empty (or prose-sentence) criteria section, which grades as ZERO
 *     criteria and passes vacuously.
 *
 * The gate parses the WHOLE task description, not just a heading section, so
 * the checks here are description-wide for the same reason.
 *
 * THE REFERENCING-BULLET GAP (task c956910e)
 *
 * Rule 1 fires on ANY list item whose first token is an AC label, including
 * one that merely MENTIONS an already-defined criterion rather than trying
 * to define a new one. The task that introduced rule 1 (`6bf6e9a4`) has
 * this exact shape in its own description:
 *
 *   - [x] AC1: `task_description_acs` (and the underlying ...) recognises ...
 *   ...
 *   - AC1 (already written above) covers the task-description side.
 *
 * AC1 is already defined canonically earlier in the description; the
 * second bullet is a cross-reference in a later "Scope" section, not an
 * attempt to redefine AC1 in the wrong shape. Rule 1 rejected it anyway,
 * which made the description -- and therefore the task -- permanently
 * un-editable (the same check runs on `PATCH /tasks/:id`).
 *
 *  4. A list item whose first token is an AC label that has ALREADY been
 *     matched in the CANONICAL form *somewhere* in the same description is
 *     treated as a reference to that criterion, not an attempt to define
 *     it, and is exempt from `AC_FORMAT_NOT_CANONICAL` -- but ONLY when it
 *     is not a criterion in the Rust gate's grammar (see the
 *     REFERENCING-BULLET SCOPE note below). A label that has never
 *     appeared canonically anywhere in the description is still held to
 *     rule 1 in full -- this only narrows the detector for a label that
 *     already has a real, gradeable definition elsewhere, so the
 *     vacuous-grading risk rule 1 exists to prevent is unchanged for
 *     every other label.
 *
 * THE REFERENCING-BULLET SCOPE (Quinn's review of PR #1368, 2027-01-02)
 *
 * The first version of rule 4 exempted ANY bullet whose label already had
 * a canonical definition. That is wider than "a reference": a bullet such
 * as
 *
 *   - AC1: The parser recognises both forms (restated)
 *
 * is not canonical in the TS gate, but it IS a criterion in the Rust gate
 * -- `PROSE_AC_LINE_RE` matches a label followed by `:`, `.` or a dash.
 * So the TS gate accepted a description the Rust gate parsed as TWO AC1
 * entries (the canonical one and the prose restatement), while
 * `specChecksum` is computed over the canonical bullets only: the
 * description the API accepted was not the description the gate graded.
 * That is the same two-parsers-drifting-apart shape this defect family
 * started with.
 *
 * Rule 4 is therefore narrowed to bullets that are NOT parseable as an AC
 * by the Rust gate's grammar. A bullet is a reference only when BOTH hold:
 *
 *   1. the Rust prose grammar does not match the line at all
 *      (`RUST_PROSE_AC_BULLET_PATTERN`, byte-identical to the Rust gate's
 *      `PROSE_AC_LINE_RE`), and
 *   2. the label is not followed by an AC separator: a colon, a full
 *      stop, or one of the three dash characters (hyphen-minus, en dash,
 *      em dash).
 *
 * The motivating case still passes: `- AC1 (already written above) covers
 * the task-description side.` has no separator after the label and the
 * Rust grammar does not match it. A same-label bullet in prose form
 * (`- AC1: ...`, `- [x] AC1 - ...`) stays `AC_FORMAT_NOT_CANONICAL`.
 *
 * THE OMISSION GAP (task 14c91c63)
 *
 * Rules 1 and 2 both fire on something that LOOKS like an attempt at a
 * criterion: an AC-labelled item in the wrong shape (rule 1), or an
 * "Acceptance Criteria" heading with nothing parseable under it (rule 2). A
 * description with NO AC-labelled line at all and NO such heading returned
 * `null` — no violation — so a `code`/`feature` task could still be created
 * with ZERO acceptance criteria. That is the same vacuous-grading risk rule 2
 * exists to prevent, arriving by omission instead of malformation.
 *
 *  3. `AC_SECTION_MISSING` — OPT-IN, and only for the task types the
 *     acceptance-criteria COVERAGE gate actually grades (`code`, `feature`).
 *     `research` and `content` have no coverage gate and are exempt, so the
 *     requirement is never forced on them. The caller opts in with
 *     `requireAcSection`; `research`/`content`/untyped tasks never set it.
 */

/**
 * The canonical bullet form the AC-coverage gate parses.
 *
 * Exported as a STRING (not just a RegExp) so the cross-language parity test
 * can assert it is byte-identical to the Rust gate's canonical pattern
 * (`CANONICAL_AC_LINE_RE` in `agents/workflows/feature-task/src/ac_parsing.rs`).
 * Two grammars drifting apart is exactly how this defect family started.
 */
export const CANONICAL_AC_BULLET_PATTERN =
  '^\\s*-\\s*\\[([xX ])\\]\\s+(?:\\*\\*)?(AC\\d+)(?:\\*\\*)?:\\s*(.*)$';

const CANONICAL_AC_BULLET = new RegExp(CANONICAL_AC_BULLET_PATTERN);

/**
 * Any list item whose first token is an AC label, in ANY shape. This is the
 * "something is trying to be a criterion" detector: it fires on the canonical
 * form too, so a caller can tell "not a criterion at all" from "a criterion
 * in the wrong shape".
 */
const AC_LABELLED_ITEM =
  /^\s*(?:-|\d+[.)])\s+(?:\[[ xX]\]\s+)?(?:\*\*)?(AC\d+)\b/i;

/** An Acceptance Criteria heading, in either markdown form. */
const AC_SECTION_HEADING =
  /^\s*(?:#{1,6}\s*)?\**\s*(?:acceptance criteria|acs?)\s*\**\s*:?\s*$/i;

/**
 * The Rust gate's PROSE acceptance-criteria line form: `- ACn. text`,
 * `- ACn: text` (no checkbox) and the checkbox-with-dash form
 * `- [x] ACn - text`.
 *
 * Exported as a STRING (not just a RegExp) so the cross-language parity
 * test can assert it is byte-identical to the Rust gate's prose pattern
 * (`PROSE_AC_LINE_RE` in `agents/workflows/feature-task/src/ac_parsing.rs`).
 * Two grammars drifting apart is exactly how this defect family started.
 */
export const RUST_PROSE_AC_BULLET_PATTERN =
  '^\\s*-\\s*(?:\\[([xX ])\\]\\s*)?(?:\\*\\*)?(AC\\d+)(?:\\*\\*)?(?:\\s+[-–—]\\s+|\\s*[.:]\\s*)(.+)$';

const RUST_PROSE_AC_BULLET = new RegExp(RUST_PROSE_AC_BULLET_PATTERN);

/**
 * An AC separator directly after an AC label: a colon, a full stop, or one
 * of the three dash characters (hyphen-minus, en dash, em dash). These are
 * exactly the separators the Rust gate's prose grammar accepts after a
 * label, so a label followed by one of them is a CRITERION ATTEMPT in the
 * Rust gate's grammar, not a reference to an existing criterion.
 */
const AC_SEPARATOR_AFTER_LABEL = /^\s*[:.\-–—]/;

/**
 * True when this bullet REFERENCES an already-defined criterion rather than
 * defining one in a shape the Rust gate would read as a criterion.
 *
 * Both checks are required (see the "REFERENCING-BULLET SCOPE" note in the
 * file header):
 *
 *  1. the Rust prose grammar must not match the line at all, and
 *  2. the label must not be followed by an AC separator.
 *
 * `labelMatchEnd` is the offset just past the AC label in `raw`, so the
 * separator check reads the text that follows the label.
 */
function isReferenceToDefinedCriterion(raw: string, labelMatchEnd: number): boolean {
  if (RUST_PROSE_AC_BULLET.test(raw)) {
    return false;
  }
  return !AC_SEPARATOR_AFTER_LABEL.test(raw.slice(labelMatchEnd));
}

export type AcFormatViolation = {
  /** Stable machine-readable code, surfaced as the API error code. */
  code: 'AC_FORMAT_NOT_CANONICAL' | 'AC_SECTION_NOT_GRADEABLE' | 'AC_SECTION_MISSING';
  /** Human-readable reason, naming the required format. */
  message: string;
  /**
   * 1-based line number in the submitted description, or `null` when the
   * violation is not tied to a line (`AC_SECTION_MISSING`).
   */
  line: number | null;
  /**
   * The offending source line, trimmed, or `null` when the violation is not
   * tied to a line (`AC_SECTION_MISSING`).
   */
  text: string | null;
};

/**
 * The task types the acceptance-criteria COVERAGE gate actually grades.
 *
 * `research` and `content` tasks have no AC-coverage gate
 * (`docs/systems/tasks.md`), so the "you declared no acceptance criteria at
 * all" rule must not be forced on them (task 14c91c63 AC3).
 */
export const AC_COVERAGE_REQUIRED_TASK_TYPES = ['code', 'feature'] as const;

/**
 * Whether the AC-COVERAGE requirement applies to a task type.
 *
 * An untyped task (`taskType: null`) is NOT covered: the coverage gate does
 * not grade it, so demanding criteria it will never be graded against would
 * reject descriptions the gate is happy with.
 */
export function acCoverageRequiredForTaskType(
  taskType: string | null | undefined
): boolean {
  if (!taskType) return false;
  return (AC_COVERAGE_REQUIRED_TASK_TYPES as readonly string[]).includes(taskType);
}

/** Options for `findAcFormatViolation`. */
export type AcFormatCheckOptions = {
  /**
   * When true, a description that declares NO acceptance criteria at all (no
   * canonical criterion, no AC-labelled item, no AC heading) is a violation
   * with code `AC_SECTION_MISSING` (task 14c91c63).
   *
   * It ALSO covers an ABSENT description: a `code`/`feature` task with no
   * description at all declares no acceptance criteria, which is the same
   * omission case (task 14c91c63, Quinn review must-fix 1).
   */
  requireAcSection?: boolean;
};

/**
 * The `AC_SECTION_MISSING` violation.
 *
 * Factored out because the omission case has TWO entry points that must carry
 * the SAME message: a description that is present but declares no criteria,
 * and a description that is absent entirely (task 14c91c63, Quinn review
 * must-fix 1).
 */
function acSectionMissingViolation(): AcFormatViolation {
  return {
    code: 'AC_SECTION_MISSING',
    message:
      'The description declares no acceptance criteria. A code/feature task must declare its ' +
      'acceptance criteria as canonical `- [ ] AC<n>: <outcome>` lines, because the ' +
      'acceptance-criteria gate grades a task against the criteria it can parse — a task with ' +
      'ZERO criteria is graded against ZERO criteria and passes vacuously.',
    line: null,
    text: null
  };
}

/**
 * Inspect a task description and return the first acceptance-criteria format
 * violation, or `null` when the description is gradeable.
 *
 * Read-only: it never mutates the description.
 */
export function findAcFormatViolation(
  description: string | null | undefined,
  options?: AcFormatCheckOptions
): AcFormatViolation | null {
  const requireAcSection = options?.requireAcSection === true;

  // Task 14c91c63 (Quinn review, must-fix 1): the requirement must win over
  // the early return for an absent description. A `code`/`feature` task with
  // NO description (or a whitespace-only one) declares no acceptance criteria
  // at all — that IS the omission case, not an exemption. The old early
  // return let `POST /tasks` create an AC-less code task, which the app
  // reaches whenever the create form's description box is left empty.
  if (!description || !description.trim()) {
    return requireAcSection ? acSectionMissingViolation() : null;
  }

  const lines = description.split(/\r?\n/);

  // Task c956910e: collect every AC label that appears in the CANONICAL
  // form ANYWHERE in the description, in a first pass. A later line whose
  // first token is the SAME label but is not itself canonical is a
  // cross-reference to the already-defined criterion, not a second attempt
  // to define it -- see the "REFERENCING-BULLET GAP" note above the
  // detector regexes.
  const canonicalLabels = new Set<string>();
  for (const raw of lines) {
    const canonicalMatch = CANONICAL_AC_BULLET.exec(raw);
    if (canonicalMatch) {
      canonicalLabels.add(canonicalMatch[2].toUpperCase());
    }
  }

  let labelledCount = 0;
  let heading: { line: number; text: string } | null = null;
  let nonCanonical: { line: number; text: string } | null = null;

  lines.forEach((raw, index) => {
    const lineNumber = index + 1;
    const trimmed = raw.trim();

    if (CANONICAL_AC_BULLET.test(raw)) {
      labelledCount += 1;
      return;
    }
    const labelMatch = AC_LABELLED_ITEM.exec(raw);
    if (labelMatch) {
      const label = labelMatch[1].toUpperCase();
      if (
        canonicalLabels.has(label) &&
        isReferenceToDefinedCriterion(raw, labelMatch[0].length)
      ) {
        // Task c956910e: this label already has a canonical definition
        // elsewhere in the description, AND this line is not a criterion in
        // the Rust gate's grammar -- so it is a reference to it (e.g.
        // "- AC1 (already written above) covers ..."), not an attempt to
        // define AC1 in a non-canonical shape. Not a violation, and not
        // counted again -- the canonical occurrence already counted it
        // toward `labelledCount`.
        //
        // The `isReferenceToDefinedCriterion` half is load-bearing
        // (Quinn's review of PR #1368): a same-label bullet in a shape the
        // Rust gate DOES read as a criterion (`- AC1: ...`, `- [x] AC1 - ...`)
        // is a second criterion in the Rust gate's eyes, so the two parsers
        // would disagree about the same description. It is rejected.
        return;
      }
      labelledCount += 1;
      if (!nonCanonical) {
        nonCanonical = { line: lineNumber, text: trimmed };
      }
      return;
    }
    if (!heading && AC_SECTION_HEADING.test(raw)) {
      heading = { line: lineNumber, text: trimmed };
    }
  });

  if (nonCanonical) {
    return {
      code: 'AC_FORMAT_NOT_CANONICAL',
      message:
        `Acceptance criterion on line ${nonCanonical.line} is not in the canonical form ` +
        '`- [ ] AC<n>: <outcome>` (found: ' +
        nonCanonical.text +
        '). The acceptance-criteria gate grades a task against the criteria it can parse, ' +
        'so a criterion in another shape is graded against ZERO criteria and passes vacuously.',
      line: nonCanonical.line,
      text: nonCanonical.text
    };
  }

  if (heading && labelledCount === 0) {
    return {
      code: 'AC_SECTION_NOT_GRADEABLE',
      message:
        `The Acceptance Criteria section on line ${heading.line} contains no criterion in the ` +
        'canonical form `- [ ] AC<n>: <outcome>`. A task whose criteria cannot be parsed is ' +
        'graded against ZERO criteria and passes vacuously.',
      line: heading.line,
      text: heading.text
    };
  }

  // Task 14c91c63: the description declares NO acceptance criteria at all —
  // no canonical criterion, no AC-labelled item, no AC heading. (A heading
  // with nothing parseable under it was already rejected above with
  // `AC_SECTION_NOT_GRADEABLE`, so reaching here means there is no heading
  // either.) Opt-in, because `research`/`content` tasks have no AC-coverage
  // gate and are exempt.
  if (requireAcSection && labelledCount === 0) {
    return acSectionMissingViolation();
  }

  return null;
}
