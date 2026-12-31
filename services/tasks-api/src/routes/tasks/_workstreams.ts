// tasks-api — narrow Workstream `Branch:`/`PR:` write primitive.
//
// Task `0626a7b6` AC1/AC2: a task's Workstream `Branch:`/`PR:` lines must be
// refreshed in the SAME action that opens, flips or merges the PR, so the
// record can never read `(pending)` while a real PR exists. The write has to
// be safe enough for an automated caller to make, so this module never
// accepts caller-supplied acceptance-criteria text and rewrites ONLY the
// `Branch:` and `PR:` lines of ONE workstream bullet. Every other byte of the
// description is returned unchanged, so the stored `specChecksum` cannot drift
// and no approval can be revoked by a workstream refresh.
//
// The section shape mirrors the Lobster's Rust parser
// (`agents/workflows/feature-task/src/product_spec_parsing.rs`): a
// `**Workstreams**` heading, then top-level `- ` bullets, each carrying an
// `Owner:` tag. Keeping the two in agreement is the point — the Lobster must
// keep seeing the same bullets after this write.

export const PENDING_PR = '(pending)';

export const PR_STATES = ['opened', 'ready_for_review', 'merged', 'closed'] as const;
export type PrState = (typeof PR_STATES)[number];

export type PrEntry = { url: string; state: PrState | null };

export type WorkstreamBullet = {
  owner: string;
  /** First line index of the bullet (0-based, into the description's lines). */
  startLine: number;
  /** Exclusive last line index of the bullet. */
  endLine: number;
  /** Line index of the `Branch:` line inside the bullet, or null. */
  branchLine: number | null;
  /** Line index of the `PR:` line inside the bullet, or null. */
  prLine: number | null;
};

export type WorkstreamSection = {
  /** Line index of the first line after the `**Workstreams**` heading. */
  startLine: number;
  /** Exclusive line index of the end of the section. */
  endLine: number;
  bullets: WorkstreamBullet[];
};

export type BulletSelection =
  | { ok: true; bullet: WorkstreamBullet }
  | { ok: false; reason: 'no_workstreams' | 'not_found' | 'ambiguous' };

export type WorkstreamFieldUpdate = {
  /** New branch name. `undefined` leaves the field untouched. */
  branch?: string | null;
  /** PR URL to record. Existing entries are kept, de-duplicated and appended. */
  pr?: string | null;
  /** State annotation for `pr`, when known. */
  prState?: PrState | null;
  /** Which workstream bullet to write. Omitted when the task has exactly one. */
  owner?: string | null;
};

export type ApplyResult =
  | { ok: true; description: string; changed: boolean }
  | { ok: false; reason: 'no_workstreams' | 'not_found' | 'ambiguous' };

const HEADING = '**Workstreams**';
const OWNER_RE = /Owner:[ \t]*([^;\n]+)/i;
const BRANCH_RE = /^([ \t]*)Branch:[ \t]*(.*)$/;
const PR_RE = /^([ \t]*)PR:[ \t]*(.*)$/;
const BULLET_RE = /^-[ \t]+/;
const SECTION_END_RE = /^(?:#{1,6}[ \t]+|\*\*[^*\n]+\*\*[ \t]*)$/;
const PR_ENTRY_STATE_RE = /^(.*?)[ \t]*\((opened|ready_for_review|merged|closed)\)$/;

/**
 * Locate the `**Workstreams**` section and the top-level bullets inside it.
 *
 * Returns `null` when the description has no `**Workstreams**` heading — the
 * Lobster's "task description must include workstreams" check is a separate
 * existence gate and is not this module's business.
 */
export function parseWorkstreamSection(description: string): WorkstreamSection | null {
  const lines = description.split('\n');
  let headingLine = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === HEADING) {
      headingLine = i;
      break;
    }
  }
  if (headingLine === -1) return null;

  const startLine = headingLine + 1;
  let endLine = lines.length;
  for (let i = startLine; i < lines.length; i += 1) {
    if (SECTION_END_RE.test(lines[i].trim())) {
      endLine = i;
      break;
    }
  }

  const bullets: WorkstreamBullet[] = [];
  let current: WorkstreamBullet | null = null;
  for (let i = startLine; i < endLine; i += 1) {
    const line = lines[i];
    if (BULLET_RE.test(line)) {
      if (current) {
        current.endLine = i;
        bullets.push(current);
      }
      current = {
        owner: 'Implementer',
        startLine: i,
        endLine: endLine,
        branchLine: null,
        prLine: null
      };
      continue;
    }
    if (!current) continue;
    if (current.branchLine === null && BRANCH_RE.test(line)) current.branchLine = i;
    if (current.prLine === null && PR_RE.test(line)) current.prLine = i;
  }
  if (current) {
    current.endLine = endLine;
    bullets.push(current);
  }

  for (const bullet of bullets) {
    const body = lines.slice(bullet.startLine, bullet.endLine).join('\n');
    const match = OWNER_RE.exec(body);
    if (match) {
      const owner = match[1].trim().replace(/[.,]+$/, '').trim();
      if (owner) bullet.owner = owner;
    }
  }

  return { startLine, endLine, bullets };
}

/**
 * Pick the one bullet to write.
 *
 * An explicit `owner` must match exactly one bullet. With no `owner`, a task
 * that has exactly one bullet is unambiguous. Anything else is refused: an
 * ambiguous task must not be silently mis-recorded.
 */
export function selectWorkstreamBullet(
  section: WorkstreamSection | null,
  owner?: string | null
): BulletSelection {
  if (!section) return { ok: false, reason: 'no_workstreams' };
  const wanted = owner?.trim().toLowerCase();
  const candidates = wanted
    ? section.bullets.filter((bullet) => bullet.owner.toLowerCase() === wanted)
    : section.bullets;
  if (candidates.length === 0) return { ok: false, reason: 'not_found' };
  if (candidates.length > 1) return { ok: false, reason: 'ambiguous' };
  return { ok: true, bullet: candidates[0] };
}

/** Parse a `PR:` value into its entries. `(pending)` means "no PR yet". */
export function parsePrEntries(value: string): PrEntry[] {
  const trimmed = value.trim();
  if (!trimmed || trimmed === PENDING_PR) return [];
  const entries: PrEntry[] = [];
  for (const part of trimmed.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const match = PR_ENTRY_STATE_RE.exec(piece);
    if (match) entries.push({ url: match[1].trim(), state: match[2] as PrState });
    else entries.push({ url: piece, state: null });
  }
  return entries;
}

/** Render `PR:` entries back into the comma-separated form. */
export function formatPrEntries(entries: PrEntry[]): string {
  return entries.map((entry) => (entry.state ? `${entry.url} (${entry.state})` : entry.url)).join(', ');
}

/**
 * Add or update one PR entry.
 *
 * The list is never truncated: a task may legitimately list many PRs. A URL
 * that is already present keeps its position and only has its state
 * annotation refreshed, so replaying the same event twice is a no-op.
 */
export function mergePrEntries(existing: PrEntry[], url: string, state?: PrState | null): PrEntry[] {
  const trimmed = url.trim();
  const merged = existing.map((entry) => ({ ...entry }));
  const index = merged.findIndex((entry) => entry.url === trimmed);
  if (index === -1) merged.push({ url: trimmed, state: state ?? null });
  else if (state) merged[index] = { url: merged[index].url, state };
  return merged;
}

function ownerLineIndex(lines: string[], bullet: WorkstreamBullet): number {
  for (let i = bullet.startLine; i < bullet.endLine; i += 1) {
    if (OWNER_RE.test(lines[i])) return i;
  }
  return bullet.startLine;
}

/**
 * Rewrite the `Branch:` / `PR:` lines of one workstream bullet.
 *
 * Only those two lines are touched: the acceptance-criteria text, the
 * approval markers and every other byte of the description come back
 * unchanged, so `descriptionHasSpecDrift()` cannot fire and no approval can be
 * revoked by a workstream refresh. Replaying the same update yields the same
 * description.
 */
export function applyWorkstreamFields(
  description: string,
  update: WorkstreamFieldUpdate
): ApplyResult {
  const section = parseWorkstreamSection(description);
  const selection = selectWorkstreamBullet(section, update.owner);
  if (selection.ok === false) return { ok: false, reason: selection.reason };

  const bullet = selection.bullet;
  const lines = description.split('\n');
  const edits = new Map<number, string>();
  const inserts = new Map<number, string[]>();

  if (typeof update.branch === 'string') {
    const value = update.branch.trim();
    if (bullet.branchLine !== null) {
      const match = BRANCH_RE.exec(lines[bullet.branchLine])!;
      edits.set(bullet.branchLine, `${match[1]}Branch: ${value}`);
    } else {
      const at = ownerLineIndex(lines, bullet);
      const list = inserts.get(at) ?? [];
      list.push(`  Branch: ${value}`);
      inserts.set(at, list);
    }
  }

  if (typeof update.pr === 'string') {
    const current = bullet.prLine !== null ? (PR_RE.exec(lines[bullet.prLine])![2] ?? '') : '';
    const entries = mergePrEntries(parsePrEntries(current), update.pr, update.prState ?? null);
    const value = formatPrEntries(entries);
    if (bullet.prLine !== null) {
      const match = PR_RE.exec(lines[bullet.prLine])!;
      edits.set(bullet.prLine, `${match[1]}PR: ${value}`);
    } else {
      const at = ownerLineIndex(lines, bullet);
      const list = inserts.get(at) ?? [];
      list.push(`  PR: ${value}`);
      inserts.set(at, list);
    }
  }

  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    out.push(edits.get(i) ?? lines[i]);
    const extra = inserts.get(i);
    if (extra) out.push(...extra);
  }

  const next = out.join('\n');
  return { ok: true, description: next, changed: next !== description };
}
