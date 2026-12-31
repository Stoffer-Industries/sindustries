// Compact workflow projection for automation clients (task f597a4a3, slice 2).
//
// The agent queue hydrates every task it scans from `GET /tasks/:id`, and that
// route loads the task's ENTIRE comment thread. For the two hottest tasks in
// the fleet that thread is 100-580 KB, and the fleet's detail traffic is the
// bulk of AC1's measured egress (docs/ops/tasks-neon-egress-measurement.md).
//
// This module derives the facts the queue actually reads from a comment thread
// — and only those — at the database, so the thread never crosses the wire.
// The derivation is query-bounded: two `EXISTS` probes for the booleans and
// two `ORDER BY createdAt DESC, id DESC LIMIT 1` probes for the two comments.
// The full thread is never loaded server-side, so the Neon -> API transfer
// moves with the query and not only with the response bytes.
//
// Parity rules this module must not break (Quinn, task comment e30ef0b2):
//
//   1. `attentionOwners` is the detail contract's array of NAME STRINGS. The
//      queue's `top_attention_owner()` takes `owners[0]` and returns `None`
//      unless it is a string, so the object shape would silently answer
//      "no owner" for every task.
//   2. `approvals` is `mapTaskApproval` output VERBATIM, `revokedAt`
//      included. The client reads only `type` + `state`, so a slimmed shape
//      would let a REVOKED approval read as approved.
//   3. The comment facts match the client's TRIM-then-startsWith rule
//      (`_comment_texts` -> `strip()` -> `lstrip()` -> `startswith()`).
//      "Trim" here means Python's `str.strip()` set EXACTLY — see
//      `CLIENT_STRIP_CODEPOINTS`. The SQL and the JS reference are rendered
//      from that one list, and the client's rule is narrowed to nothing:
//      a comment the Python queue classifies as carrying a marker is one the
//      API classifies the same way.
//   4. "Last" means the detail route's own order — `(createdAt asc, id asc)`,
//      last match wins — so the server orders `createdAt DESC, id DESC` and
//      takes one row. The two comment fields are returned WHOLE: a truncated
//      delivery comment reads client-side as "no delivery posted" and inverts
//      a verdict, so there is no cap.
//
// The gate is derived by the same Postgres function the list and detail routes
// use, so the projection's `workflowGates` cannot drift from either contract.

import { Prisma } from '../../../generated/prisma/index.js';
import { prisma } from '../../lib/prisma.ts';
import { mapTask } from './_mapper.ts';
import { mapTaskOptionsFor } from './_deps.ts';
import { dependencyInclude } from './_constants.ts';
import { attachDeliveryEvidenceVerdicts } from './_deliveryEvidence.ts';
import { qualifiedRelation } from '../../lib/schemaPreflight.ts';

// The six client prefixes. These mirror the queue script's constants
// (agents/skills/ops/tasks-api/scripts/agent_task_queue.py). They are the
// CLIENT's vocabulary; the API has no opinion about the queue's marker names,
// it just derives the facts the client reads.
export const TECH_DESIGN_TAG = '[tech-design]';
export const TECH_DESIGN_WAIVER_TAG = '[tech-design-not-required]';
export const DELIVERY_TAGS = ['[implementer-prs]', '[rowan-prs]'];
export const PROGRESS_TAGS = ['[feature-task-progress-checklist]', '[code-task-progress-checklist]'];

/**
 * The needle the CLIENT's checklist rule tests for: the latest progress
 * comment reports the implementer delivery as missing.
 *
 * The client's rule is a substring test on the LOWERCASED comment text
 * (`agent_task_queue.py`: `"missing `[implementer-prs]`" in latest_progress.lower()`).
 * The server ships the same FACT rather than the prose it was read from, so
 * the comment body can be dropped without losing the verdict (task
 * feb028e2, slice 3b).
 */
export const MISSING_DELIVERY_NEEDLE = 'missing `[implementer-prs]`';

/**
 * The CLIENT's whitespace set — the exact characters Python's `str.strip()`
 * removes (CPython's `Py_UNICODE_ISSPACE`): ASCII whitespace, the four ASCII
 * separators U+001C-U+001F, NEL (U+0085), NBSP (U+00A0) and the Unicode space
 * separators. Python 3 does NOT treat U+FEFF (BOM) as whitespace.
 *
 * This is Python's set, NOT JavaScript's. `String.prototype.trim()` removes
 * U+FEFF and does NOT remove U+001C-U+001F or U+0085, so using `trim()` as
 * the reference drifts from the Python queue in BOTH directions — the drift
 * caught in review 6309288329, where the old `E' \t\n\r\v\f'` set stripped the
 * LETTER 'v' because PostgreSQL E-strings have no `\v` escape.
 *
 * One list, two consumers: the JS reference strips with it and the SQL binds
 * the same set as `btrim`'s character set, so the two cannot disagree.
 */
export const CLIENT_STRIP_CODEPOINTS: readonly number[] = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, // \t \n \v \f \r
  0x001c, 0x001d, 0x001e, 0x001f, // file / group / record / unit separator
  0x0020, // space
  0x0085, // NEL
  0x00a0, // NBSP
  0x1680, // OGHAM SPACE MARK
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, // line / paragraph separator
  0x202f, // narrow no-break space
  0x205f, // medium mathematical space
  0x3000 // ideographic space
];

/** The same set as a string — `btrim`'s second argument. */
export const CLIENT_STRIP_CHARS = CLIENT_STRIP_CODEPOINTS.map((codePoint) =>
  String.fromCodePoint(codePoint)
).join('');

const CLIENT_STRIP_SET = new Set(CLIENT_STRIP_CODEPOINTS);

/**
 * Strip the client's whitespace set from both ends — the JS spelling of
 * Python's `str.strip()`.
 */
export function stripClientWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && CLIENT_STRIP_SET.has(text.charCodeAt(start))) start += 1;
  while (end > start && CLIENT_STRIP_SET.has(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * The client's matching rule, in JS: strip the text, then test the prefix.
 *
 * The SQL below implements the same rule with `btrim` + `starts_with`. This
 * function is the reference the SQL is written against and the one the
 * contract tests exercise on the adversarial inputs — a comment that merely
 * CONTAINS `[tech-design]` must not match, and a comment that starts with
 * WHITESPACE then `[tech-design]` must match.
 */
export function commentStartsWithPrefix(text: unknown, prefix: string): boolean {
  if (typeof text !== 'string') return false;
  return stripClientWhitespace(text).startsWith(prefix);
}

/**
 * The CLIENT's URL rule — `URL_RE = re.compile(r"https?://[^\s)>]+")` plus its
 * `rstrip(".,)")` tail trim, in `agent_task_queue.py`.
 *
 * WHY THE SERVER OWNS IT (task feb028e2, slice 3a):
 *
 * The queue's delivery gate does not read a marker class — it reads the
 * URLS. `_delivery_urls` (`agent_task_queue.py:286`) finds them in the
 * delivery comment's BODY, and `fetch_linked_delivery_prs` (`:1435`) turns
 * them into the linked-PR set the queue hydrates. Slice 3 removes the body
 * from the projection, so the URL has to become a fact the server ships. A
 * marker class is not a URL: `[implementer-prs]` names a vocabulary, the
 * queue acts on `https://github.com/.../pull/N`.
 *
 * This is the same "one rule, two consumers" pattern as
 * `CLIENT_STRIP_CODEPOINTS` above: the rule is spelled once here, and the
 * Python copy in the client is pinned to the SAME expectations by the
 * client-parity test, so the two cannot drift silently.
 */
export const CLIENT_URL_PATTERN = /https?:\/\/[^\s)>]+/g;

/** The characters Python's `rstrip(".,)")` removes from a URL's tail. */
export const CLIENT_URL_TRAILING_CHARS = '.,)';

/**
 * The URLs in a comment body, in the client's order, with the client's tail
 * trim and the client's de-duplication.
 */
export function extractDeliveryUrls(body: string | null | undefined): string[] {
  if (typeof body !== 'string' || body.length === 0) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(CLIENT_URL_PATTERN)) {
    let url = match[0];
    while (url.length > 0 && CLIENT_URL_TRAILING_CHARS.includes(url[url.length - 1])) {
      url = url.slice(0, -1);
    }
    if (url.length > 0 && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

/**
 * The marker a comment carries — the FIRST prefix the comment starts with,
 * after the client's whitespace trim.
 *
 * The marker class is what the delivery-evidence rule matches; the URLs are
 * what the queue acts on. The projection ships both, so neither has to be
 * read out of prose.
 */
export function markerClassFor(
  body: string | null | undefined,
  prefixes: readonly string[]
): string | null {
  if (typeof body !== 'string') return null;
  const stripped = stripClientWhitespace(body);
  for (const prefix of prefixes) {
    if (stripped.startsWith(prefix)) return prefix;
  }
  return null;
}

/**
 * The value a tagged comment carries — the text AFTER the tag, trimmed with
 * the client's whitespace set.
 *
 * This mirrors the client's `tagged_values`
 * (`pending_tech_design_approvals.py:104`): trim, and only a comment that
 * STARTS WITH the tag counts, so a comment that merely mentions
 * `[tech-design]` is ignored.
 *
 * The projection selects the FIRST NON-EMPTY tagged value, matching the
 * legacy detail-path `tech_design_url` rule. `taggedUrl` then exposes only
 * that value's first HTTP(S) URL as the machine-readable reference, so the
 * surrounding comment prose never crosses the compact API boundary.
 */
/**
 * Whether the comment reports the implementer delivery as missing.
 *
 * The client's rule is a case-insensitive substring test on the comment
 * text; the server computes the same boolean, so the client reads a fact
 * instead of the prose (task feb028e2, slice 3b). The expectation table in
 * `test/workflow-projection-facts.test.ts` and
 * `agents/skills/ops/tasks-api/tests/test_projection_fact_parity.py` pins
 * the two implementations to each other.
 */
export function reportsMissingDelivery(body: string | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  return body.toLowerCase().includes(MISSING_DELIVERY_NEEDLE);
}

export function taggedValue(body: string | null | undefined, tag: string): string | null {
  if (typeof body !== 'string') return null;
  const stripped = stripClientWhitespace(body);
  if (!stripped.startsWith(tag)) return null;
  const value = stripClientWhitespace(stripped.slice(tag.length));
  return value.length > 0 ? value : null;
}

/**
 * The first URL carried by a tagged comment, without any surrounding prose.
 *
 * `techDesignRef` is a machine-readable reference, not a copy of the tagged
 * comment. Keeping URL extraction at the API boundary prevents the compact
 * projection from re-exporting the comment body through that field.
 */
export function taggedUrl(body: string | null | undefined, tag: string): string | null {
  const value = taggedValue(body, tag);
  return value ? (extractDeliveryUrls(value)[0] ?? null) : null;
}

/**
 * `btrim(body, characters)` strips the CLIENT's whitespace set — the same
 * characters Python's `str.strip()` removes — so
 * `starts_with(btrim(body, <set>), prefix)` is the SQL spelling of
 * `commentStartsWithPrefix(body, prefix)`.
 *
 * The set is rendered as `chr()` terms from `CLIENT_STRIP_CODEPOINTS`, the
 * same list the JS reference strips with, so the two cannot drift. `chr()`
 * terms are used rather than an E-string because PostgreSQL E-strings have no
 * `\v` escape (the letter 'v' would be trimmed) and cannot spell the Unicode
 * space separators at all.
 *
 * `starts_with` (not `LIKE 'prefix%'`) avoids wildcard semantics entirely:
 * the prefixes contain no `%` or `_`, but a future marker might.
 */
/**
 * The schema the task tables live in, and the schema-qualified name of the
 * comment relation this module's raw SQL reads.
 *
 * WHY THIS IS NEEDED (production 500 on every task id, 2026-12-12T02:42Z):
 * the raw query below named the relation UNQUALIFIED (`"TaskComment"`). An
 * unqualified relation name is resolved through the Postgres SESSION
 * `search_path`, and the session path is NOT the schema Prisma uses — the
 * DSN's `?schema=tasks_api` tells PRISMA which schema to qualify its own
 * model queries with, it does not set the session `search_path`. Production's
 * session path is `"$user", public` (task `f6131c8e`), so the query raised
 * `42P01 relation "TaskComment" does not exist` and the route returned 500.
 *
 * The unit suite mocks the Prisma client, and local/CI sessions resolve the
 * unqualified name, so no test could see it. The relation is therefore
 * qualified with the SAME authority Prisma uses — the `?schema=` parameter of
 * `DATABASE_URL`, falling back to `public` (Prisma's own default) — never a
 * hard-coded schema name, and the integration test pins the session
 * `search_path` to production's shape.
 */
export { tasksSchemaName } from '../../lib/schemaPreflight.ts';

/** The comment relation, schema-qualified so the session `search_path` is irrelevant. */
export function taskCommentRelation(): Prisma.Sql {
  return qualifiedRelation('TaskComment');
}

const TRIMMED_BODY_SQL = Prisma.raw(
  `btrim(c."body", ${CLIENT_STRIP_CODEPOINTS.map((codePoint) => `chr(${codePoint})`).join(' || ')})`
);

/**
 * The CLIENT's whitespace set as `btrim`'s character-set argument, for a
 * string other than `c."body"` — the tagged remainder, for example.
 */
const CLIENT_STRIP_CHARS_SQL = Prisma.raw(
  CLIENT_STRIP_CODEPOINTS.map((codePoint) => `chr(${codePoint})`).join(' || ')
);

type WorkflowFactsRow = {
  hasTechDesign: boolean;
  techDesignBody: string | null;
  deliveryId: string | null;
  deliveryBody: string | null;
  deliveryAuthor: string | null;
  deliveryCreatedAt: Date | null;
  deliveryUpdatedAt: Date | null;
  progressId: string | null;
  progressBody: string | null;
  progressAuthor: string | null;
  progressCreatedAt: Date | null;
  progressUpdatedAt: Date | null;
};

type TechDesignWaiverRow = {
  taskId: string;
  hasTechDesignWaiver: boolean;
};

/**
 * Attach the existing compact-projection waiver fact to task rows.
 *
 * Every route that derives workflow gates calls this helper, so the marker
 * vocabulary and trim semantics have one runtime implementation. Only a
 * UUID and boolean cross the database boundary; comment bodies stay in
 * Postgres.
 */
export async function attachTechDesignWaiverFacts<T extends { id: string }>(
  tasks: readonly T[],
  client: WorkflowFactsClient = prisma
): Promise<Array<T & { hasTechDesignWaiver: boolean }>> {
  if (tasks.length === 0) return [];
  const ids = tasks.map((task) => task.id);
  const rows = await client.$queryRaw<TechDesignWaiverRow[]>(Prisma.sql`
    SELECT ids.task_id::text AS "taskId",
      EXISTS (
        SELECT 1 FROM ${taskCommentRelation()} c
        WHERE c."taskId" = ids.task_id
          AND starts_with(${TRIMMED_BODY_SQL}, ${TECH_DESIGN_WAIVER_TAG})
      ) AS "hasTechDesignWaiver"
    FROM unnest(ARRAY[${Prisma.join(ids)}]::uuid[]) AS ids(task_id)
  `);
  const facts = new Map(rows.map((row) => [row.taskId, row.hasTechDesignWaiver]));
  return tasks.map((task) => {
    if (!facts.has(task.id)) throw new Error(`tech-design waiver fact missing for task ${task.id}`);
    return { ...task, hasTechDesignWaiver: facts.get(task.id) === true };
  });
}

/** Attach all database-owned workflow-gate facts in parallel. */
export async function attachWorkflowGateFacts<T extends { id: string }>(
  tasks: readonly T[]
): Promise<Array<T & { deliveryEvidenceBlocksQa: boolean; hasTechDesignWaiver: boolean }>> {
  const [withDeliveryVerdict, withWaiver] = await Promise.all([
    attachDeliveryEvidenceVerdicts(tasks),
    attachTechDesignWaiverFacts(tasks)
  ]);
  const waivers = new Map(withWaiver.map((task) => [task.id, task.hasTechDesignWaiver]));
  return withDeliveryVerdict.map((task) => ({
    ...task,
    hasTechDesignWaiver: waivers.get(task.id) === true
  }));
}

/**
 * The seven comment-derived facts, derived in the database.
 *
 * `hasDeliveryMarker` is not probed separately: it is true exactly when a
 * delivery comment exists, which is the same probe that returns the latest
 * one.
 */
export type WorkflowFactsClient = {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
};

export async function loadWorkflowFacts(
  taskId: string,
  client: WorkflowFactsClient = prisma
): Promise<WorkflowFactsRow> {
  const rows = await client.$queryRaw<WorkflowFactsRow[]>(Prisma.sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${taskCommentRelation()} c
        WHERE c."taskId" = CAST(${taskId} AS uuid)
          AND starts_with(${TRIMMED_BODY_SQL}, ${TECH_DESIGN_TAG})
      ) AS "hasTechDesign",
      t."body" AS "techDesignBody",
      d."id" AS "deliveryId",
      d."body" AS "deliveryBody",
      d."author" AS "deliveryAuthor",
      d."createdAt" AS "deliveryCreatedAt",
      d."updatedAt" AS "deliveryUpdatedAt",
      p."id" AS "progressId",
      p."body" AS "progressBody",
      p."author" AS "progressAuthor",
      p."createdAt" AS "progressCreatedAt",
      p."updatedAt" AS "progressUpdatedAt"
    FROM (SELECT 1) AS anchor
    LEFT JOIN LATERAL (
      SELECT c."id", c."body", c."author", c."createdAt", c."updatedAt"
      FROM ${taskCommentRelation()} c
      WHERE c."taskId" = CAST(${taskId} AS uuid)
        AND (
          starts_with(${TRIMMED_BODY_SQL}, ${DELIVERY_TAGS[0]})
          OR starts_with(${TRIMMED_BODY_SQL}, ${DELIVERY_TAGS[1]})
        )
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT 1
    ) d ON true
    LEFT JOIN LATERAL (
      SELECT c."id", c."body", c."author", c."createdAt", c."updatedAt"
      FROM ${taskCommentRelation()} c
      WHERE c."taskId" = CAST(${taskId} AS uuid)
        AND (
          starts_with(${TRIMMED_BODY_SQL}, ${PROGRESS_TAGS[0]})
          OR starts_with(${TRIMMED_BODY_SQL}, ${PROGRESS_TAGS[1]})
        )
      ORDER BY c."createdAt" DESC, c."id" DESC
      LIMIT 1
    ) p ON true
    -- The OLDEST tagged comment whose remainder is NON-EMPTY -- the client's
    -- tech_design_url rule (the first non-empty tagged value). The
    -- remainder is sliced from the TRIMMED body, exactly as taggedValue
    -- slices the trimmed body: substr is 1-based over the raw body, so a
    -- comment with whitespace BEFORE the tag yields a garbage remainder
    -- ("  [tech-design]" -> "n]"), which is non-empty, so the row was
    -- selected, and the trimmed rule then returned null for it. Because the
    -- join is LIMIT 1, that shadowed a later, valid [tech-design] comment
    -- and the projection reported hasTechDesign: true with
    -- techDesignRef: null. After slice 3(c) there is no thread left to
    -- re-derive the value from, so the filter has to agree with the rule.
    LEFT JOIN LATERAL (
      SELECT c."id", c."body"
      FROM ${taskCommentRelation()} c
      WHERE c."taskId" = CAST(${taskId} AS uuid)
        AND starts_with(${TRIMMED_BODY_SQL}, ${TECH_DESIGN_TAG})
        AND length(
          btrim(substr(${TRIMMED_BODY_SQL}, CAST(${TECH_DESIGN_TAG.length + 1} AS integer)), ${CLIENT_STRIP_CHARS_SQL})
        ) > 0
      ORDER BY c."createdAt" ASC, c."id" ASC
      LIMIT 1
    ) t ON true
  `);
  const row = rows?.[0];
  if (!row) {
    return {
      hasTechDesign: false,
      techDesignBody: null,
      deliveryId: null,
      deliveryBody: null,
      deliveryAuthor: null,
      deliveryCreatedAt: null,
      deliveryUpdatedAt: null,
      progressId: null,
      progressBody: null,
      progressAuthor: null,
      progressCreatedAt: null,
      progressUpdatedAt: null
    };
  }
  return row;
}

function projectionComment(
  row: {
    id?: string | null;
    body?: string | null;
    author?: string | null;
    createdAt?: Date | null;
    updatedAt?: Date | null;
  },
  kind: 'progress' | 'delivery'
) {
  if (!row?.id) return null;
  // Slice 3(c): the comment BODY no longer crosses the wire. The comment
  // is described by the facts a reader acts on — never by its prose.
  // `mapTaskComment` (which carries `text`) is deliberately not used here:
  // the projection is the compact contract, and the compact contract
  // carries facts, not comment text.
  return {
    id: row.id,
    author: row.author ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt,
    // Which of the two derived comments this is. The kind is the only thing
    // that tells the two slots apart now that the body is gone.
    kind,
    // The marker the comment carries. This is the vocabulary; it is NOT the
    // URL — the queue acts on the URL, so `deliveryUrls` carries that too.
    markerClass: markerClassFor(row.body, kind === 'delivery' ? DELIVERY_TAGS : PROGRESS_TAGS),
    // The URLs the client finds in the body, in the client's order, with the
    // client's tail trim and de-duplication. With the body gone this IS the
    // delivery fact: the URL, not the prose that carried it.
    deliveryUrls: kind === 'delivery' ? extractDeliveryUrls(row.body) : [],
    // Whether the comment reports the implementer delivery as missing — the
    // fact the queue's checklist rule reads out of the PROGRESS comment's
    // body. With the body gone this IS the checklist verdict.
    reportsMissingDelivery:
      kind === 'progress' ? reportsMissingDelivery(row.body) : false
  };
}

/**
 * Load the compact projection for one task, or `null` when the task does not
 * exist (the route turns that into 404).
 */
export async function loadWorkflowProjection(taskId: string) {
  const task = await prisma.task.findFirst({
    where: { id: taskId, archivedAt: null },
    include: {
      tags: {
        include: {
          tag: true
        }
      },
      approvals: true,
      attentionOwners: { orderBy: { position: 'asc' } },
      ...dependencyInclude
    }
  });

  if (!task) return null;

  const [facts, tasksWithVerdict] = await Promise.all([
    loadWorkflowFacts(taskId),
    attachWorkflowGateFacts([task])
  ]);
  const taskWithVerdict = tasksWithVerdict[0];
  const mapped = mapTask(taskWithVerdict, mapTaskOptionsFor(taskWithVerdict));

  return {
    id: mapped.id,
    title: mapped.title,
    // The spec fields, taken from the SAME `mapTask` result the route
    // already computes — no extra query, no second round trip.
    //
    // A reader that reads the description (the spec-reading gates do) cannot
    // migrate onto the compact route alone without them: the projection would
    // blind it. Task feb028e2, slice 1.
    description: mapped.description,
    status: mapped.status,
    taskType: mapped.taskType,
    specChecksum: mapped.specChecksum,
    priority: mapped.priority,
    assignee: mapped.assignee,
    blocked: mapped.blocked,
    dependencyBlocked: mapped.dependencyBlocked,
    tags: mapped.tags,
    updatedAt: mapped.updatedAt,

    // The seven comment-derived facts, replacing the thread.
    hasTechDesign: facts.hasTechDesign === true,
    hasTechDesignWaiver: taskWithVerdict.hasTechDesignWaiver === true,
    hasDeliveryMarker: Boolean(facts.deliveryId),
    // The tech-design document the task points at — the value the
    // `[tech-design]` comment carries. The projection carried only the
    // BOOLEAN before, which is not enough for a reader that has to print the
    // link (`pending_tech_design_approvals.py`). With slice 3(c) the body
    // no longer ships, so this IS the value a reader gets.
    techDesignRef: taggedUrl(facts.techDesignBody, TECH_DESIGN_TAG),
    latestProgressComment: projectionComment({
      id: facts.progressId,
      body: facts.progressBody,
      author: facts.progressAuthor,
      createdAt: facts.progressCreatedAt,
      updatedAt: facts.progressUpdatedAt
    }, 'progress'),
    latestDeliveryComment: projectionComment({
      id: facts.deliveryId,
      body: facts.deliveryBody,
      author: facts.deliveryAuthor,
      createdAt: facts.deliveryCreatedAt,
      updatedAt: facts.deliveryUpdatedAt
    }, 'delivery'),

    // Unchanged from the detail contract, verbatim.
    approvals: mapped.approvals,
    attentionOwners: mapped.attentionOwners,
    workflowGates: mapped.workflowGates
  };
}
