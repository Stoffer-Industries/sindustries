/**
 * Conditional-read helpers for the Tasks list endpoint
 * (task `f597a4a3` — "Reduce Tasks/Neon egress from full-thread polling",
 * AC3).
 *
 * The board polls the task list continuously. Today every poll runs the full
 * list query and ships the full payload, even when nothing changed. The
 * conditional path lets the server answer `304 Not Modified` after reading a
 * single small row — the durable list revision — instead of re-querying and
 * re-shipping the collection.
 *
 * Three rules the rest of the design depends on:
 *
 * 1. **The validator carries no task data.** It is a contract version, a
 *    revision counter and a hash of the normalised query. It never contains a
 *    title, a body, a user id or a credential.
 * 2. **The revision is global; the query hash is not.** A single global
 *    revision over-invalidates filtered representations when any
 *    summary-visible task changes. That is a deliberate correctness
 *    trade-off: an occasional unnecessary full response after a real write
 *    is acceptable, serving a stale board is not.
 * 3. **Comparison is weak, per RFC 9110.** `If-None-Match` on a `GET` uses
 *    weak comparison, so `W/"x"` and `"x"` are the same validator. Unknown,
 *    malformed or unrelated tags are cache misses, never false matches.
 */

import type { AuthPrincipal } from '@sindustries/service-auth';
import { createHash } from 'node:crypto';

/**
 * The list contract version. Bumping it invalidates every outstanding
 * browser validator, which is what we want when the summary payload shape
 * changes.
 */
export const LIST_ETAG_CONTRACT_VERSION = 'tasks-summary-v2';

/** The singleton key of the durable revision row. */
export const LIST_REVISION_KEY = 'summary';

/**
 * The compact projection contract version (task `feb028e2`, slice 4).
 *
 * Bumping it invalidates every outstanding projection validator, which is
 * what we want when the compact payload shape changes.
 */
export const PROJECTION_ETAG_CONTRACT_VERSION = 'tasks-projection-v1';

/**
 * The detail-route contract version (task `ea61dc67`, AC3).
 *
 * The detail payload is a SUPERSET of the compact projection payload — it
 * carries the whole comment thread — so the two routes must never share a
 * validator. Both routes read the SAME per-task revision, so without a
 * distinct contract version a projection validator sent to the detail route
 * would match and be answered `304` for a body the client never fetched: the
 * client would then replay the projection as the task detail, silently
 * dropping every comment. A separate contract version makes that cross-match
 * impossible.
 */
export const DETAIL_ETAG_CONTRACT_VERSION = 'tasks-detail-v1';

/**
 * The query parameters that can change a list response. Every one of them
 * has to be part of the query key: two requests that differ in any of these
 * produce different representations and therefore different validators.
 */
export interface ListQueryKeyParts {
  /** Already-validated status filter values (comma-separated form, split). */
  status?: readonly string[];
  priority?: string | null;
  assignee?: string | null;
  taskType?: string | null;
  tag?: string | null;
  q?: string | null;
  dueBefore?: string | null;
  dueAfter?: string | null;
  blocked?: string | null;
  includeArchived?: string | null;
  limit: number;
  cursor?: string | null;
  sort: string;
  workflowGateOwner?: string | null;
  attentionOwner?: string | null;
}

/**
 * Build the canonical string that identifies "the same list request".
 *
 * The values are the ones the route already validated, so two requests with
 * the same key are the same query. Values are NOT case-folded: the route
 * treats some filters case-insensitively and others case-sensitively, and
 * folding here could merge two requests the database would answer
 * differently. The safe direction is to produce two validators where one
 * would do — an extra `200` costs a poll, a wrong `304` costs correctness.
 *
 * The status list is sorted because filter order does not change the result
 * set.
 */
export function normalizeListQueryKey(parts: ListQueryKeyParts): string {
  const status = [...(parts.status ?? [])].sort();
  const fields: Array<[string, string]> = [
    ['status', status.join(',')],
    ['priority', parts.priority ?? ''],
    ['assignee', parts.assignee ?? ''],
    ['taskType', parts.taskType ?? ''],
    ['tag', parts.tag ?? ''],
    ['q', parts.q ?? ''],
    ['dueBefore', parts.dueBefore ?? ''],
    ['dueAfter', parts.dueAfter ?? ''],
    ['blocked', parts.blocked ?? ''],
    ['includeArchived', parts.includeArchived ?? ''],
    ['limit', String(parts.limit)],
    ['cursor', parts.cursor ?? ''],
    ['sort', parts.sort],
    ['workflowGateOwner', parts.workflowGateOwner ?? ''],
    ['attentionOwner', parts.attentionOwner ?? '']
  ];
  return fields.map(([key, value]) => `${key}=${value}`).join('&');
}

/** Short, stable hash of a normalised query key. */
export function listQueryKeyHash(queryKey: string): string {
  return createHash('sha256').update(queryKey).digest('hex').slice(0, 16);
}

/**
 * Build the weak entity tag for a list representation.
 *
 * Format: `W/"<contract-version>-<revision>-<policy-hash>-<query-hash>"`.
 *
 * `representationHash` covers non-database inputs that shape the response.
 * Today that is the resolved required-approvals policy used to derive
 * `workflowGates`. Without it, an owner/policy change could leave a browser's
 * previous validator valid even though the card representation changed.
 */
export function buildListEtag(
  revision: bigint | number | string,
  queryKey: string,
  representationHash = ''
): string {
  return `W/"${LIST_ETAG_CONTRACT_VERSION}-${String(revision)}-${listQueryKeyHash(representationHash)}-${listQueryKeyHash(queryKey)}"`;
}

/**
 * Build the weak entity tag for ONE task's compact projection.
 *
 * Format: `W/"<contract-version>-<revision>-<representation-hash>-<scope-hash>"`.
 *
 * The two hashes close the two ways a per-task validator can be wrong:
 *
 *  - `representationHash` covers the non-database inputs that shape the
 *    response — today the resolved required-approvals policy, which decides
 *    the gate verdicts the projection carries. A policy change changes the
 *    payload of every task without changing any task row, so without the
 *    hash a policy change would leave every client's validator valid.
 *  - `scopeKey` covers the authorization scope of the caller, so a cache
 *    that ignores `Vary: Authorization` cannot replay one scope's body to
 *    another scope. See `projectionScopeKey`.
 *
 * The revision is PER TASK — the durable `TaskProjectionRevision` row — not
 * the board's global list revision. Two reasons, and the second is the one
 * that matters:
 *
 *  1. A write to one task must not invalidate another task's cached read
 *     (AC4). A global revision cannot satisfy that.
 *  2. The automation fleet writes to the board constantly. Against a global
 *     revision every write invalidates every reader, so the hit rate is
 *     close to zero and the conditional read costs a revision read for
 *     nothing.
 *
 * The validator carries no task data: a contract version and a counter, never
 * a title, a body, a user id or a credential.
 */
export function buildProjectionEtag(
  revision: bigint | number | string,
  representationHash = '',
  scopeKey = ''
): string {
  return `W/"${PROJECTION_ETAG_CONTRACT_VERSION}-${String(revision)}-${listQueryKeyHash(representationHash)}-${listQueryKeyHash(scopeKey)}"`;
}

/**
 * Build the weak entity tag for ONE task's FULL detail representation
 * (task `ea61dc67`, AC3).
 *
 * The three parts and the reasoning behind them are the projection
 * validator's:
 *
 *  - `revision` is the durable PER-TASK revision row, the same row the
 *    compact projection route reads. The triggers that advance it cover
 *    every write that can change the detail payload: the task row, its
 *    tags, its comments, its approvals, its attention owners and its
 *    dependencies. The detail payload is a superset of the projection
 *    payload, so one revision covers both routes.
 *  - `representationHash` covers the non-database inputs that shape the
 *    response — the resolved required-approvals policy, which decides the
 *    gate verdicts the payload carries.
 *  - `scopeKey` covers the authorization scope of the caller, so a cache
 *    that ignores `Vary: Authorization` cannot replay one scope's body to
 *    another scope.
 *
 * The validator carries no task data: a contract version and a counter,
 * never a title, a body, a user id or a credential.
 */
export function buildDetailEtag(
  revision: bigint | number | string,
  representationHash = '',
  scopeKey = ''
): string {
  return `W/"${DETAIL_ETAG_CONTRACT_VERSION}-${String(revision)}-${listQueryKeyHash(representationHash)}-${listQueryKeyHash(scopeKey)}"`;
}

/**
 * The authorization scope of a caller, as a stable string.
 *
 * The compact projection is a per-caller representation: the route serves it
 * to an authenticated principal, and the payload it derives (gate verdicts,
 * approvals, attention owners) is only meaningful for that principal. The
 * validator therefore folds the scope in, so a cache that ignores `Vary`
 * cannot hand one scope's body to another scope.
 *
 * The scope is the PRINCIPAL, never the credential: a bearer token is a
 * secret and must not reach a response header. Two callers with the same
 * actor and the same authority share a scope (and therefore a cache entry),
 * which is the point — the fleet's service credentials are many, but they
 * read the same representation.
 */
export function projectionScopeKey(principal: AuthPrincipal | undefined | null): string {
  if (!principal) return 'anonymous';
  if (principal.kind === 'service') {
    const types = [...(principal.approvalTypes ?? [])].sort().join(',');
    return `service|${principal.actor}|${types}`;
  }
  return `clerk|${principal.actor}|${principal.clerkUserId}`;
}

/**
 * Does an `If-None-Match` header match the validator this response would
 * carry?
 *
 * Weak comparison, per RFC 9110 §13.1.2: the `W/` prefix is ignored on both
 * sides. `*` matches any existing representation. Unparseable or unrelated
 * tags are a cache miss — never a false match.
 */
export function ifNoneMatchMatches(header: string | undefined | null, etag: string): boolean {
  if (!header || !etag) return false;
  const target = opaqueTag(etag);
  if (target === null) return false;
  for (const candidate of parseIfNoneMatch(header)) {
    if (candidate === '*') return true;
    const opaque = opaqueTag(candidate);
    if (opaque !== null && opaque === target) return true;
  }
  return false;
}

/**
 * Parse the tag list of an `If-None-Match` header.
 *
 * A quoted tag may legally contain a comma, so the header is split on commas
 * that are OUTSIDE quoted strings rather than with a plain `split(',')`.
 */
function parseIfNoneMatch(header: string): string[] {
  const tags: string[] = [];
  let current = '';
  let inQuotes = false;
  for (const char of header) {
    if (char === '"') {
      inQuotes = !inQuotes;
      current += char;
      continue;
    }
    if (char === ',' && !inQuotes) {
      if (current.trim().length > 0) tags.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) tags.push(current.trim());
  return tags;
}

/**
 * Extract the opaque value of an entity tag, ignoring the weak prefix.
 *
 * Returns `null` for anything that is not a syntactically valid entity tag,
 * so a malformed validator is a cache miss rather than a crash.
 */
function opaqueTag(tag: string): string | null {
  const trimmed = tag.trim();
  const match = /^(?:W\/)?"([^"]*)"$/.exec(trimmed);
  if (match) return match[1];
  // An unquoted token is not a valid entity tag, but browsers and proxies
  // occasionally send one. Treat it as an opaque value so a matching
  // unquoted token still hits, and a non-matching one still misses.
  if (/^[!#-'*+\-.0-9A-Z^-z|~]+$/.test(trimmed)) return trimmed;
  return null;
}

