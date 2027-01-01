import { Router } from 'express';
import type { Prisma, TaskPriority } from '../../generated/prisma/index.js';
import { prisma } from '../lib/prisma.ts';
import { recordTaskChange } from '../lib/changeCursor.ts';
import { badRequest, notFound, sendError } from '../lib/http.ts';
import { acCoverageRequiredForTaskType, findAcFormatViolation } from '../lib/taskAcFormat.ts';

import {
  dependencyInclude,
  priorityOrder,
  validAssignees,
  validPriorities,
  validSorts,
  validStatuses,
  validTaskTypes
} from './tasks/_constants.ts';
import {
  acceptanceCriteriaText,
  normalizeAttentionOwners,
  normalizeDependsOnIds,
  normalizeString,
  normalizeTags,
  normalizeWorkflowHandoff,
  parseDate,
  parseLimit,
  parseTaskId
} from './tasks/_validation.ts';
import { acDigestFor, parseCreateCriteria } from './tasks/_acceptanceCriteria.ts';
import { decodeCursor, encodeCursor } from './tasks/_pagination.ts';
import {
  BOARD_ORDER_BY,
  compareTaskCreatedAtDesc,
  compareTaskIds,
  cursorWhere
} from './tasks/_ordering.ts';
import { formatTaskTitle, mapTask, mapTaskComment } from './tasks/_mapper.ts';
import { attachWorkflowGateFacts, loadWorkflowProjection } from './tasks/_workflowProjection.ts';
import {
  buildDetailEtag,
  buildListEtag,
  buildProjectionEtag,
  ifNoneMatchMatches,
  LIST_REVISION_KEY,
  normalizeListQueryKey,
  projectionScopeKey
} from './tasks/_etag.ts';
import { mapTaskSummary, TASK_SUMMARY_SELECT } from './tasks/_summary.ts';
import { descriptionHasSpecDrift, specChecksumForDescription } from './tasks/_spec.ts';
import { acSectionDigestForDescription, isStaleAcApproval } from './tasks/_acBinding.ts';
import { PR_STATES, applyWorkstreamFields } from './tasks/_workstreams.ts';
import { statusTransitionError } from './tasks/_statusTransitions.ts';
import {
  buildWorkflowGateOwnerWhere,
  connectTags,
  mapTaskOptionsFor,
  validateDependsOnIds
} from './tasks/_deps.ts';
import {
  DEFAULT_APPROVAL_OWNERS,
  gateOwnerFor,
  loadRequiredApprovalsConfig,
  requiredApprovalsFor
} from '../config/requiredApprovals.ts';

export const tasksRouter = Router();

/**
 * Upper bound on the number of candidate batches the `?workflowGateOwner`
 * narrowing may scan for one page. The SQL pre-filter over-approximates the
 * gate set, so the route may need several batches to fill a page; the bound
 * keeps a pathological data set from holding the request open.
 */
const MAX_FILTER_BATCHES = 10;

/**
 * Sort a fetched page of task rows. The list route always fetches by
 * `(createdAt desc, id desc)` and applies the requested sort in memory, so
 * cursor pagination stays approximate for the non-default sorts (unchanged
 * behaviour, extracted here so the batched gate-narrowing path sorts exactly
 * like the single-batch path).
 *
 * The tie-break is the board's OWN ordering (`./tasks/_ordering.ts`): every
 * branch falls back to `(createdAt desc, id desc)`, so the in-memory order
 * and the cursor order are the same relation and the comparator is TOTAL
 * (`id` is unique). The tie-break used to be `b.id.localeCompare(a.id)` —
 * ICU collation, which is locale-sensitive, folds case and is NOT the DB's
 * `uuid` ordering, so it could report two different ids as equal.
 *
 * This sort is applied ONLY to a read that returns the COMPLETE set in one
 * page (R2) — a page that carries a continuation keeps the cursor's
 * ordering, because re-sorting a page moves rows across the page boundary.
 * That coupling is load-bearing: if the sort were ever applied to a page
 * with a continuation, the comparator would stop being cosmetic and the
 * in-memory order and the cursor order would start to disagree.
 */
function sortTaskRows(rows, sort) {
  if (sort === 'priority') {
    return [...rows].sort((a, b) => {
      const p = priorityOrder[a.priority] - priorityOrder[b.priority];
      if (p !== 0) return p;
      const byCreatedAt = compareTaskCreatedAtDesc(a.createdAt, b.createdAt);
      if (byCreatedAt !== 0) return byCreatedAt;
      return compareTaskIds(a.id, b.id);
    });
  }
  if (sort === 'dueAt') {
    return [...rows].sort((a, b) => {
      if (!a.dueAt && !b.dueAt) {
        const byCreatedAt = compareTaskCreatedAtDesc(a.createdAt, b.createdAt);
        if (byCreatedAt !== 0) return byCreatedAt;
        return compareTaskIds(a.id, b.id);
      }
      if (!a.dueAt) return 1;
      if (!b.dueAt) return -1;
      if (a.dueAt > b.dueAt) return 1;
      if (a.dueAt < b.dueAt) return -1;
      const byCreatedAt = compareTaskCreatedAtDesc(a.createdAt, b.createdAt);
      if (byCreatedAt !== 0) return byCreatedAt;
      return compareTaskIds(a.id, b.id);
    });
  }
  return [...rows].sort((a, b) => {
    if (a[sort] > b[sort]) return -1;
    if (a[sort] < b[sort]) return 1;
    const byCreatedAt = compareTaskCreatedAtDesc(a.createdAt, b.createdAt);
    if (byCreatedAt !== 0) return byCreatedAt;
    return compareTaskIds(a.id, b.id);
  });
}

/**
 * Narrowed form of an Express query value.
 *
 * `value` is the string form of the parameter, or `undefined` when the
 * parameter was absent. `malformed` is true when the parameter was present
 * but was not a plain string — a repeated parameter arrives as an array.
 */
type NarrowedQueryValue = {
  value: string | undefined;
  malformed: boolean;
};

/**
 * Narrow an Express query value to a plain string. Express types a query
 * parameter as `string | ParsedQs | (string | ParsedQs)[]`, and only the
 * string form is a usable filter value. Narrowing once at the boundary
 * keeps the filter values type-safe instead of handing Prisma the wider
 * union.
 *
 * "Absent" and "present in a shape we do not accept" stay distinct. A
 * repeated parameter (an array) is reported as `malformed` rather than
 * collapsed to `undefined`, because collapsing it would drop the filter
 * *and* skip its validation — turning the documented `400` for an invalid
 * filter into a silently unfiltered `200`.
 */
function queryString(value: unknown): NarrowedQueryValue {
  if (value === undefined) return { value: undefined, malformed: false };
  if (typeof value === 'string') return { value, malformed: false };
  return { value: undefined, malformed: true };
}

tasksRouter.get('/tasks', async (req, res, next) => {
  try {
    const {
      status,
      priority,
      assignee,
      taskType,
      tag,
      q,
      dueBefore,
      dueAfter,
      blocked,
      includeArchived,
      limit: rawLimit,
      cursor,
      sort = 'priority',
      workflowGateOwner,
      attentionOwner
    } = req.query;

    // Support multi-select status filter (comma-separated)
    const statusValues = status ? status.toString().split(',').map(s => s.trim()) : [];
    if (statusValues.length > 0) {
      const invalidStatuses = statusValues.filter(s => !validStatuses.has(s));
      if (invalidStatuses.length > 0) {
        return badRequest(res, 'INVALID_STATUS_FILTER', 'Invalid status filter');
      }
    }

    // Narrow the query parameters to plain strings before they are used as
    // filter values. Express types a query parameter as
    // `string | ParsedQs | (string | ParsedQs)[]`; only the string form is a
    // usable filter, so the wider union never reaches Prisma.
    const priorityParam = queryString(priority);
    const assigneeParam = queryString(assignee);
    const taskTypeParam = queryString(taskType);
    const tagParam = queryString(tag);
    const qParam = queryString(q);
    const sortParam = queryString(sort);
    const workflowGateOwnerParam = queryString(workflowGateOwner);
    const attentionOwnerParam = queryString(attentionOwner);

    // A filter parameter that is present but not a plain string (a repeated
    // parameter arrives as an array) is rejected rather than dropped. Dropping
    // it would skip the filter's validation and return an unfiltered `200`
    // where the API contract documents a `400` — the same failure class this
    // change exists to fix. `priority`, `taskType` and `sort` keep the codes
    // `main` already returned for a repeated parameter; the remaining filters
    // previously failed as a `500` or were silently ignored.
    if (priorityParam.malformed) {
      return badRequest(res, 'INVALID_PRIORITY_FILTER', 'Invalid priority filter');
    }

    if (taskTypeParam.malformed) {
      return badRequest(res, 'INVALID_TASK_TYPE_FILTER', 'Invalid taskType filter');
    }

    if (sortParam.malformed) {
      return badRequest(res, 'INVALID_SORT_VALUE', 'Invalid sort value');
    }

    if (assigneeParam.malformed) {
      return badRequest(res, 'INVALID_ASSIGNEE_FILTER', 'Invalid assignee filter');
    }

    if (tagParam.malformed) {
      return badRequest(res, 'INVALID_TAG_FILTER', 'Invalid tag filter');
    }

    if (qParam.malformed) {
      return badRequest(res, 'INVALID_Q_FILTER', 'Invalid q filter');
    }

    if (workflowGateOwnerParam.malformed) {
      return badRequest(res, 'INVALID_WORKFLOW_GATE_OWNER_FILTER', 'Invalid workflowGateOwner filter');
    }

    if (attentionOwnerParam.malformed) {
      return badRequest(res, 'INVALID_ATTENTION_OWNER_FILTER', 'Invalid attentionOwner filter');
    }

    const priorityValue = priorityParam.value;
    const assigneeValue = assigneeParam.value;
    const taskTypeValue = taskTypeParam.value;
    const tagValue = tagParam.value;
    const qValue = qParam.value;
    // A full task UUID is a valid `q` term (task 9c1ac684). The UUID branch is
    // emitted only when `parseTaskId` accepts the term, so ordinary text is
    // never cast to a PostgreSQL UUID and the existing title/description
    // search cannot break. PostgreSQL compares UUIDs case-insensitively, but
    // the value is normalised here so the query is stable and testable.
    const taskIdQuery = parseTaskId(qValue)?.toLowerCase() ?? null;
    const sortValue = sortParam.value ?? 'priority';
    const workflowGateOwnerValue = workflowGateOwnerParam.value?.trim() ?? '';
    const attentionOwnerValue = attentionOwnerParam.value?.trim() ?? '';

    if (priorityValue && !validPriorities.has(priorityValue)) {
      return badRequest(res, 'INVALID_PRIORITY_FILTER', 'Invalid priority filter');
    }

    if (taskTypeValue && !validTaskTypes.has(taskTypeValue)) {
      return badRequest(res, 'INVALID_TASK_TYPE_FILTER', 'Invalid taskType filter');
    }

    if (!validSorts.has(sortValue)) {
      return badRequest(res, 'INVALID_SORT_VALUE', 'Invalid sort value');
    }

    const dueBeforeDate = parseDate(dueBefore);
    if (dueBefore && !dueBeforeDate) {
      return badRequest(res, 'INVALID_DUE_BEFORE', 'Invalid dueBefore value');
    }

    const dueAfterDate = parseDate(dueAfter);
    if (dueAfter && !dueAfterDate) {
      return badRequest(res, 'INVALID_DUE_AFTER', 'Invalid dueAfter value');
    }

    const decodedCursor = decodeCursor(cursor);
    if (cursor && !decodedCursor) {
      return badRequest(res, 'INVALID_CURSOR', 'Invalid cursor value');
    }

    const limit = parseLimit(rawLimit);

    // The conditional-read key (AC3). Every parameter that can change the
    // list response is part of the key, so two requests that differ in any
    // of them can never share a validator. The values are the validated
    // ones, so "the same key" means "the same query".
    const listQueryKey = normalizeListQueryKey({
      status: statusValues,
      priority: priorityValue ?? null,
      assignee: assigneeValue ?? null,
      taskType: taskTypeValue ?? null,
      tag: tagValue ?? null,
      q: qValue ?? null,
      dueBefore: dueBeforeDate ? dueBeforeDate.toISOString() : null,
      dueAfter: dueAfterDate ? dueAfterDate.toISOString() : null,
      blocked: typeof blocked === 'string' ? blocked : null,
      includeArchived: typeof includeArchived === 'string' ? includeArchived : null,
      limit,
      cursor: typeof cursor === 'string' ? cursor : null,
      sort: sortValue,
      workflowGateOwner: workflowGateOwnerValue || null,
      attentionOwner: attentionOwnerValue || null
    });

    // The durable list revision (AC3). Reading this one small row is what
    // makes an unchanged board cheap: a matching `If-None-Match` answers
    // `304` without running the collection query at all.
    const revisionRow = await prisma.taskListRevision.findUnique({
      where: { key: LIST_REVISION_KEY }
    });
    if (!revisionRow) {
      // A missing revision row means the migration has not been applied.
      // That is a deploy defect, not a cache miss: answering without a
      // validator would let a client hold a stale collection forever.
      console.error('[tasks] TaskListRevision row is missing — run the list revision migration');
      return sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
    }
    const approvalPolicyHash = loadRequiredApprovalsConfig().hash;
    const listEtag = buildListEtag(revisionRow.revision, listQueryKey, approvalPolicyHash);
    res.set('ETag', listEtag);
    // Task data is per-user: a shared cache must never reuse it, and the
    // representation depends on the authorization scope.
    res.set('Cache-Control', 'private, no-cache');
    res.set('Vary', 'Authorization');
    if (ifNoneMatchMatches(req.get('if-none-match'), listEtag)) {
      return res.status(304).end();
    }

    // Build status filter
    let statusFilter = {};
    if (statusValues.length > 1) {
      statusFilter = { status: { in: statusValues } };
    } else if (statusValues.length === 1) {
      statusFilter = { status: statusValues[0] };
    }

    // Discovery filters for workflow-gate ownership and attention ownership.
    // These are independent (AC4): `workflowGateOwner` scopes to the exact
    // current-stage structured gate whose configured owner matches;
    // `attentionOwner` scopes to explicit attention rows. Combining them via
    // AND lets a user view both normal gate work and exceptional attention
    // requests without conflating the two planes.
    const workflowGateOwnerRequested = workflowGateOwnerValue.length > 0;
    const workflowGateOwnerFilter = workflowGateOwnerRequested
      ? buildWorkflowGateOwnerWhere(workflowGateOwnerValue)
      : [];
    const attentionOwnerFilter =
      attentionOwnerValue.length > 0
        ? {
            attentionOwners: {
              some: {
                owner: { equals: attentionOwnerValue, mode: 'insensitive' as const },
                position: 0
              }
            }
          }
        : {};

    const where: Prisma.TaskWhereInput = {
      ...(includeArchived === 'true' ? {} : { archivedAt: null }),
      ...statusFilter,
      ...(priorityValue ? { priority: priorityValue as TaskPriority } : {}),
      ...(taskTypeValue ? { taskType: taskTypeValue } : {}),
      ...(assigneeValue
        ? assigneeValue === 'unassigned'
          ? { OR: [{ assignee: null }, { assignee: '' }] }
          : { assignee: { equals: assigneeValue, mode: 'insensitive' as const } }
        : {}),
      ...(qValue
        ? {
            OR: [
              ...(taskIdQuery ? [{ id: taskIdQuery }] : []),
              { title: { contains: qValue, mode: 'insensitive' as const } },
              { description: { contains: qValue, mode: 'insensitive' as const } }
            ]
          }
        : {}),
      ...(tagValue
        ? {
            tags: {
              some: {
                tag: {
                  name: { equals: tagValue, mode: 'insensitive' as const }
                }
              }
            }
          }
        : {}),
      ...(dueBeforeDate || dueAfterDate
        ? {
            dueAt: {
              ...(dueBeforeDate ? { lte: dueBeforeDate } : {}),
              ...(dueAfterDate ? { gte: dueAfterDate } : {})
            }
          }
        : {}),
      ...(blocked !== undefined ? { blocked: blocked === 'true' } : {}),
      ...attentionOwnerFilter,
      ...(workflowGateOwnerRequested
        ? { AND: workflowGateOwnerFilter.length > 0 ? workflowGateOwnerFilter : [{ id: { in: [] } }] }
        : {})
    };

    const queryWhere = decodedCursor
      ? {
          AND: [
            where,
            cursorWhere(decodedCursor)
          ]
        }
      : where;

    // The relation include intentionally contains no comments. Postgres derives
    // the delivery-evidence verdict separately and returns one boolean per task.
    const taskListInclude: Prisma.TaskInclude = {
      tags: {
        include: {
          tag: true
        }
      },
      approvals: true,
      attentionOwners: { orderBy: { position: 'asc' } },
      ...dependencyInclude
    };

    // The list response contract keeps `comments` empty for every task.
    const mapListTask = (task) => {
      const mapped = mapTask(task, mapTaskOptionsFor(task));
      // Restore the legacy full-list contract — do not drop.
      return { ...mapped, comments: [] };
    };

    // `?workflowGateOwner` is narrowed on the *derived* gates, not on the SQL
    // pre-filter alone. `buildWorkflowGateOwnerWhere` runs in the database
    // and cannot see comments, so it over-approximates: it matches tasks
    // whose `qa_agent` gate is dormant because Lobster's latest
    // delivery-evidence state still carries a failure fingerprint. Narrowing
    // after mapping keeps the filter and the payload it filters in agreement
    // (AC2).
    const gateOwnerKey = workflowGateOwnerRequested
      ? workflowGateOwnerValue.toLowerCase()
      : null;
    const hasOutstandingGateForOwner = (mapped) => !gateOwnerKey
      || (mapped.workflowGates ?? []).some((gate) =>
        gate?.state === 'outstanding'
        && typeof gate.owner === 'string'
        && gate.owner.trim().toLowerCase() === gateOwnerKey
      );

    let pagePayloads = [];
    let hasNextPage = false;
    let nextCursorSource = null;

    if (!gateOwnerKey) {
      const tasks = await prisma.task.findMany({
        where: queryWhere,
        // The board's ONE ordering (R5) — the same relation the cursor
        // predicate and the in-memory sort use.
        orderBy: BOARD_ORDER_BY,
        // The board path reads the bounded summary projection (AC2): the
        // comment threads, approval rows, attention-owner rows and
        // dependency rows the detail contract carries are not read here at
        // all. They are behind `GET /tasks/:id`.
        select: TASK_SUMMARY_SELECT,
        // INVARIANT (R5): `take` is the CONSTANT `limit + 1`, independent of
        // the page slots still free. The exhaustion test below is
        // `tasks.length > limit`, which means "the DB returned fewer than
        // `limit + 1`" — i.e. the source is exhausted. That reading is only
        // valid because `take` is a constant: changing it to `remaining + 1`
        // would make the test true on a FULL batch, and the route would
        // declare exhaustion while rows remain — a silent-loss bug with no
        // failing test, because every fixture uses a constant take.
        take: limit + 1
      });

      // One ordering per read (R1). The rows are fetched in the cursor's own
      // ordering `(createdAt desc, id desc)`, so a read that paginates must
      // emit them in exactly that order: re-sorting the page in memory moves
      // rows across the page boundary, which both re-reads rows the next page
      // returns (duplicates) and drops rows the next page never sees (silent
      // loss). The in-memory sort survives only for a read that returns the
      // COMPLETE set in one page (R2) — no cursor supplied and no
      // continuation offered — where it cannot contradict a continuation. A
      // continuation read stays in the cursor's ordering even on its last,
      // short page, so every page of one read is in one ordering.
      // `sort=` stays accepted on a paginated read and is a no-op there
      // (D3 = A): the envelope and the parameter surface are unchanged.
      const hasMore = tasks.length > limit;
      const isContinuation = Boolean(decodedCursor);
      const pageTasks = hasMore || isContinuation
        ? tasks.slice(0, limit)
        : sortTaskRows(tasks, sortValue);
      hasNextPage = hasMore;
      const pageTasksWithVerdicts = await attachWorkflowGateFacts(pageTasks);
      pagePayloads = pageTasksWithVerdicts.map((task) => mapTaskSummary(task, mapTaskOptionsFor(task)));
      // The cursor is the last EMITTED row (R4), so the `limit + 1` existence
      // row is re-read by the next page instead of being dropped between two
      // pages.
      nextCursorSource = pageTasks.at(-1) ?? null;
    } else {
      // The SQL pre-filter over-approximates, so a single page can hold fewer
      // than `limit` surviving tasks. Keep fetching bounded batches until the
      // page is full or the candidate source is exhausted.
      const emitted = [];
      let batchCursor = decodedCursor;
      // R3: ONE cursor basis for this path — the last DECIDED row. Whichever
      // case the scan ends in sets it (see below); it is never a fallback
      // between two unrelated rows.
      let lastDecidedRow = null;
      let sourceExhausted = false;
      let batches = 0;

      while (emitted.length < limit && batches < MAX_FILTER_BATCHES) {
        batches += 1;
        const rows = await prisma.task.findMany({
          where: batchCursor ? { AND: [where, cursorWhere(batchCursor)] } : where,
          // The board's ONE ordering (R5) — the same relation the cursor
          // predicate and the in-memory sort use.
          orderBy: BOARD_ORDER_BY,
          include: taskListInclude,
          // INVARIANT (R5): the CONSTANT `limit + 1`, NOT `remaining + 1`.
          // The exhaustion test below is `rows.length <= limit`, which means
          // "the DB returned fewer than `limit + 1`" — i.e. the source is
          // exhausted. That reading is only valid because `take` is a
          // constant: changing it to `remaining + 1` would make the test
          // true on a FULL batch, and the route would declare exhaustion
          // while survivors remain — a silent-loss bug with no failing test,
          // because every fixture uses a constant take.
          take: limit + 1
        });
        if (rows.length === 0) {
          hasNextPage = false;
          sourceExhausted = true;
          break;
        }

        // The gate-narrowing path still loads the relations the delivery
        // evidence rule reads, because it has to derive the same `qa_agent`
        // gate state as the detail projection. Those relations are used to
        // decide whether a row survives the filter — they are never shipped.
        // R1 on this path: the batch is fetched in the cursor's own ordering
        // `(createdAt desc, id desc)`, so the survivors are TAKEN in that order
        // too. A priority re-sort here would move a survivor across the page
        // boundary — the same defect the plain path had (rows re-read as
        // duplicates, rows never re-read as silent loss). The in-memory sort
        // survives only for a read that returns the COMPLETE set in one page
        // (R2), applied once, at the end.
        const rowsWithVerdicts = await attachWorkflowGateFacts(rows);
        const candidates = rowsWithVerdicts
          .map((row) => ({
            row,
            payload: mapListTask(row),
            summary: mapTaskSummary(row, mapTaskOptionsFor(row))
          }))
          .filter((candidate) => hasOutstandingGateForOwner(candidate.payload));

        const remaining = limit - emitted.length;
        const taken = candidates.slice(0, remaining);
        emitted.push(...taken);
        const batchLastScanned = rows[rows.length - 1];

        if (candidates.length > taken.length) {
          // R3, case 1 — the page filled up and survivors remain in this
          // batch: the cursor is the LAST EMITTED SURVIVOR. The survivors that
          // did not fit are older in the cursor's ordering, so the next page
          // picks them up first. Nothing is skipped.
          hasNextPage = true;
          lastDecidedRow = taken[taken.length - 1].row;
          break;
        }
        if (rows.length <= limit) {
          // The candidate source is exhausted: this read is complete.
          hasNextPage = false;
          sourceExhausted = true;
          lastDecidedRow = batchLastScanned;
          break;
        }
        // R3, case 2 — the batch was fully consumed (every survivor in it was
        // emitted): the cursor is the LAST SCANNED ROW, so the next page
        // resumes past the whole batch. The scanned band between the last
        // survivor and the last scanned row holds only non-surviving rows.
        // The batch was fully consumed, so continue past its oldest row. The
        // narrowing only removes rows from the ordering, so no wanted task
        // is skipped.
        hasNextPage = true;
        lastDecidedRow = batchLastScanned;
        batchCursor = { createdAt: batchLastScanned.createdAt, id: batchLastScanned.id };
      }

      if (batches >= MAX_FILTER_BATCHES && emitted.length < limit) {
        console.warn('[tasks] workflowGateOwner narrowing reached the batch bound', {
          owner: workflowGateOwnerValue,
          limit,
          batches: MAX_FILTER_BATCHES
        });
      }

      // R2 — a read that returns the COMPLETE set in one page (no cursor
      // supplied and the source exhausted) is still sorted by `sort`; a
      // paginated read — and the last, short page of one — stays in the
      // cursor's ordering.
      const isCompleteRead = sourceExhausted && !decodedCursor;
      const orderedRows = isCompleteRead
        ? sortTaskRows(emitted.map((entry) => entry.row), sortValue)
        : emitted.map((entry) => entry.row);
      pagePayloads = orderedRows.map((row) => mapTaskSummary(row, mapTaskOptionsFor(row)));
      // ONE cursor basis (R3): the last decided row. Never a fallback between
      // the last emitted row and the last scanned row.
      nextCursorSource = lastDecidedRow;
    }

    return res.status(200).json({
      data: pagePayloads,
      page: {
        limit,
        nextCursor: hasNextPage && nextCursorSource
          ? encodeCursor(nextCursorSource.createdAt, nextCursorSource.id)
          : null,
        hasNextPage
      }
    });
  } catch (error) {
    return next(error);
  }
});

tasksRouter.get('/tasks/:id', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    // The durable per-task revision (AC3). Reading this one small row is
    // what makes an unchanged task cheap: a matching `If-None-Match` is
    // answered `304` BEFORE the full detail query runs, so the comment
    // thread is never loaded and never shipped.
    //
    // The revision is the SAME per-task row the compact projection route
    // reads, and the triggers that advance it cover every write that can
    // change this payload: the task row, its tags, its comments, its
    // approvals, its attention owners and its dependencies. The detail
    // payload is a superset of the projection payload, so one revision
    // serves both routes.
    const revisionRow = await prisma.taskProjectionRevision.findUnique({
      where: { taskId: id }
    });
    if (!revisionRow) {
      // A missing revision row means either the task does not exist, or the
      // migration has not been applied. The first is a 404 — the route has
      // always answered that for an unknown id. The second is a deploy
      // defect, not a cache miss: answering without a validator would let a
      // client hold a stale read forever.
      const exists = await prisma.task.findUnique({
        where: { id },
        select: { id: true }
      });
      if (!exists) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
      console.error('[tasks] TaskProjectionRevision row is missing — run the projection revision migration');
      return sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
    }
    const approvalPolicyHash = loadRequiredApprovalsConfig().hash;
    const detailEtag = buildDetailEtag(
      revisionRow.revision,
      approvalPolicyHash,
      projectionScopeKey(req.user)
    );
    res.set('ETag', detailEtag);
    // Task data is per-user: a shared cache must never reuse it, and the
    // representation depends on the authorization scope.
    res.set('Cache-Control', 'private, no-cache');
    // `res.vary` APPENDS to an existing Vary header; `res.set('Vary', ...)`
    // would drop one the stack already set (e.g. `Accept-Encoding`).
    res.vary('Authorization');
    if (ifNoneMatchMatches(req.get('if-none-match'), detailEtag)) {
      return res.status(304).end();
    }

    const task = await prisma.task.findFirst({
      where: { id, archivedAt: null },
      include: {
        tags: {
          include: {
            tag: true
          }
        },
        comments: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
        },
        approvals: true,
        attentionOwners: { orderBy: { position: 'asc' } },
        // Structured acceptance criteria (task `221d02ad`, M1b). The detail
        // route is the read surface for the criteria; the relation is
        // ordered by position so the response order matches the label order.
        acceptanceCriteria: { orderBy: { position: 'asc' } },
        ...dependencyInclude
      }
    });

    if (!task) {
      return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    }

    const [taskWithVerdict] = await attachWorkflowGateFacts([task]);
    return res.status(200).json({ data: mapTask(taskWithVerdict, mapTaskOptionsFor(taskWithVerdict)) });
  } catch (error) {
    return next(error);
  }
});

// Compact workflow projection for automation clients (task f597a4a3, slice 2).
//
// Additive: the detail route above is untouched and every existing client
// keeps working unchanged. This route exists so an automation client can
// hydrate a task WITHOUT pulling its whole comment thread — the fleet's
// detail traffic is the bulk of AC1's measured egress, and the queue reads
// seven comment-derived facts, not the thread.
//
// The projection is derived by the same helpers as the detail payload, from
// the same rows, so its `workflowGates`, `approvals` and `attentionOwners`
// are identical to the detail route's for the same task.
tasksRouter.get('/tasks/:id/workflow-projection', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    // The durable PER-TASK revision (task feb028e2, slice 4 — AC3/AC4).
    // Reading this one small row is what makes an unchanged task cheap: a
    // matching `If-None-Match` answers `304` without running the projection
    // query at all.
    //
    // The revision is per task, not the board's global list revision: a write
    // to one task must not invalidate another task's cached read, and the
    // fleet's own writes must not over-invalidate the readers.
    const revisionRow = await prisma.taskProjectionRevision.findUnique({
      where: { taskId: id }
    });
    if (!revisionRow) {
      // A missing revision row means either the task does not exist, or the
      // migration has not been applied. The first is a 404 — the route has
      // always answered that for an unknown id. The second is a deploy
      // defect, not a cache miss: answering without a validator would let a
      // client hold a stale read forever.
      const exists = await prisma.task.findUnique({
        where: { id },
        select: { id: true }
      });
      if (!exists) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
      console.error('[tasks] TaskProjectionRevision row is missing — run the projection revision migration');
      return sendError(res, 500, 'INTERNAL_SERVER_ERROR', 'Internal server error');
    }
    const approvalPolicyHash = loadRequiredApprovalsConfig().hash;
    const projectionEtag = buildProjectionEtag(
      revisionRow.revision,
      approvalPolicyHash,
      projectionScopeKey(req.user)
    );
    res.set('ETag', projectionEtag);
    // Task data is per-user: a shared cache must never reuse it, and the
    // representation depends on the authorization scope.
    res.set('Cache-Control', 'private, no-cache');
    // `res.vary` APPENDS to an existing Vary header; `res.set('Vary', ...)`
    // would drop one the stack already set (e.g. `Accept-Encoding`).
    res.vary('Authorization');
    if (ifNoneMatchMatches(req.get('if-none-match'), projectionEtag)) {
      return res.status(304).end();
    }

    const projection = await loadWorkflowProjection(id);
    if (!projection) {
      return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    }

    return res.status(200).json({ data: projection });
  } catch (error) {
    return next(error);
  }
});

tasksRouter.post('/tasks', async (req, res, next) => {
  try {
    const rawTitle = normalizeString(req.body?.title);
    const description = normalizeString(req.body?.description) || null;
    const status = req.body?.status ?? 'open';
    const priority = req.body?.priority ?? 'medium';
    const assignee = normalizeString(req.body?.assignee) || null;
    const dueAt = req.body?.dueAt ? parseDate(req.body.dueAt) : null;
    const tags = normalizeTags(req.body?.tags);
    const blocked = req.body?.blocked ?? false;
    const taskType = req.body?.taskType || null;
    const specChecksum = normalizeString(req.body?.specChecksum) || null;

    // Structured acceptance criteria (task `221d02ad`, M1b). The create path
    // assigns the LABELS SERVER-SIDE by position, so the submitted payload
    // carries only `text` and an optional `status`.
    const parsedAcceptanceCriteria = parseCreateCriteria(req.body?.acceptanceCriteria);
    if (!parsedAcceptanceCriteria.ok) {
      return badRequest(res, parsedAcceptanceCriteria.code, parsedAcceptanceCriteria.message);
    }
    const acceptanceCriteria = parsedAcceptanceCriteria.criteria;

    // Validation
    if (!rawTitle) return badRequest(res, 'TITLE_REQUIRED', 'title is required');
    if (taskType && !validTaskTypes.has(taskType)) {
      return badRequest(res, 'INVALID_TASK_TYPE', 'taskType must be content, code, research, or feature');
    }
    if (specChecksum && !/^[a-f0-9]{64}$/.test(specChecksum)) {
      return badRequest(res, 'INVALID_SPEC_CHECKSUM', 'specChecksum must be a lowercase sha256 hex digest');
    }
    if (!validStatuses.has(status)) return badRequest(res, 'INVALID_STATUS_VALUE', 'Invalid status value');
    if (!validPriorities.has(priority)) return badRequest(res, 'INVALID_PRIORITY_VALUE', 'Invalid priority value');
    if (req.body?.dueAt && !dueAt) return badRequest(res, 'INVALID_DUE_AT', 'Invalid dueAt value');
    if (req.body?.tags && !tags) return badRequest(res, 'INVALID_TAGS', 'tags must be an array of strings');
    if (assignee && !validAssignees.has(assignee)) {
      return badRequest(res, 'INVALID_ASSIGNEE', 'Assignee must be one of: Tom, Quinn, Rowan, Lox, Ivy');
    }

    // Creation-time acceptance-criteria format gate (task 6bf6e9a4). The
    // AC-coverage gate grades a task against the criteria it can PARSE, so a
    // description whose criteria are in another shape is graded against ZERO
    // criteria and passes vacuously. Reject rather than normalise: the
    // caller's specChecksum is computed over the description text, so a
    // server-side rewrite would silently invalidate it.
    const acFormatViolation = findAcFormatViolation(description, {
      // Task 14c91c63: a `code`/`feature` task must declare acceptance
      // criteria AT ALL. The AC-coverage gate grades a task against the
      // criteria it can parse, so a task with zero criteria is graded against
      // ZERO criteria and passes vacuously. `research`/`content` tasks have
      // no coverage gate and are exempt, and an untyped task is not graded
      // either.
      requireAcSection: acCoverageRequiredForTaskType(taskType) && acceptanceCriteria.length === 0
    });
    if (acFormatViolation) {
      return badRequest(res, acFormatViolation.code, acFormatViolation.message);
    }

    const tagRecords = await connectTags(tags);
    const now = new Date();
    const title = formatTaskTitle(rawTitle, taskType);

    // Resolve the required approvals for the task type so we can materialise
    // `pending` rows for each required gate in the same transaction as the
    // task row (task d9cd8a83). Empty list → no rows created, matching the
    // pre-existing behaviour for `taskType: null` and research tasks.
    const requiredApprovalTypes = requiredApprovalsFor(
      loadRequiredApprovalsConfig(),
      taskType
    );

    const created = await prisma.$transaction(async (tx) => {
      // `select: { id: true }` would let us avoid the second `findFirst`,
      // but Prisma's transaction client returns the just-inserted row in
      // full when `include` is supplied — using `include` here mirrors the
      // pre-existing call shape (pre task d9cd8a83) and keeps the test
      // mocks simple: they only need to stub `task.create`, not a follow-up
      // `task.findFirst`. The previous iteration added a redundant
      // `findFirst` re-load as a paranoid safety check; removing it
      // surfaced three test-mock gaps instead, which this shape resolves
      // without per-test mock maintenance.
      const task = await tx.task.create({
        data: {
          title,
          description,
          status,
          priority,
          assignee,
          dueAt,
          statusChangedAt: now,
          completedAt: status === 'done' ? now : null,
          blocked,
          taskType,
          specChecksum,
          // Structured acceptance criteria (task `221d02ad`, M1b). The rows
          // are created in the SAME transaction as the task, so a task can
          // never exist with a criteria set that was only half written, and
          // `acDigest` describes exactly the rows that were persisted.
          acDigest: acceptanceCriteria.length > 0 ? acDigestFor(acceptanceCriteria) : null,
          acceptanceCriteria: {
            create: acceptanceCriteria.map((criterion, index) => ({
              label: criterion.label,
              text: criterion.text,
              status: criterion.status,
              position: index
            }))
          },
          tags: {
            create: tagRecords.map((tag) => ({ tag: { connect: { id: tag.id } } }))
          }
        },
        include: {
          tags: {
            include: {
              tag: true
            }
          },
          approvals: true,
          attentionOwners: { orderBy: { position: 'asc' } },
          acceptanceCriteria: { orderBy: { position: 'asc' } },
          ...dependencyInclude
        }
      });

      if (requiredApprovalTypes.length > 0) {
        const config = loadRequiredApprovalsConfig();
        // One `create` per required gate rather than `createMany` — the
        // task-creation use case only has 1-3 required gates per task,
        // and per-row `create` keeps the call portable across test mocks
        // (which mirror the Prisma client model-by-model and don't all
        // stub `createMany`). Same transactional semantics: any failure
        // rolls back the whole task creation including the pending rows.
        // The (taskId, type) unique index in the schema would surface a
        // race as P2002; taskId is a fresh UUID so this branch only runs
        // once per task, never in a hot loop.
        for (const approvalType of requiredApprovalTypes) {
          const configuredOwner = gateOwnerFor(config, approvalType)
            ?? DEFAULT_APPROVAL_OWNERS[approvalType]
            ?? null;
          await tx.taskApproval.create({
            data: {
              taskId: task.id,
              type: approvalType as never,
              owner: configuredOwner ?? 'Unknown',
              state: 'pending' as const
              // approvedAt / revokedAt intentionally omitted (null defaults).
              // `note` intentionally omitted — task creation is a system
              // event with no decision to record; audit trail lives on
              // transitions, not on the initial materialisation.
            }
          });
        }
      }

      // Durable change cursor (task a3eaf271). Written INSIDE the task's own
      // transaction, so the cursor row and the task commit or roll back
      // together - a cursor row can never describe an uncommitted change.
      await recordTaskChange(tx, {
        taskId: task.id,
        kind: 'created',
        actor: req.user.actor
      });

      return task;
    });

    return res.status(201).json({ data: mapTask(created, mapTaskOptionsFor(created)) });
  } catch (error) {
    return next(error);
  }
});

tasksRouter.patch('/tasks/:id', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const existing = await prisma.task.findFirst({
      where: { id, archivedAt: null },
      include: {
        tags: { include: { tag: true } },
        attentionOwners: { orderBy: { position: 'asc' } },
        // The status-transition guard reads the task's approval rows to
        // decide whether `doing → acceptance` and `acceptance → done` are
        // legal. Task `fb5c4e40` AC1.
        approvals: true,
        ...dependencyInclude
      }
    });
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const updates = {};
    const hasDependencyUpdate = req.body?.dependsOnIds !== undefined;
    const dependsOnIds = hasDependencyUpdate ? normalizeDependsOnIds(req.body.dependsOnIds) : undefined;
    const title = normalizeString(req.body?.title);
    const description = req.body?.description === undefined ? undefined : normalizeString(req.body.description);
    const resyncSpecChecksum = req.body?.resyncSpecChecksum === true;
    const assignee = req.body?.assignee === undefined ? undefined : normalizeString(req.body.assignee);
    if (req.body?.workflowHandoff !== undefined) {
      const handoff = normalizeWorkflowHandoff(req.body.workflowHandoff);
      if (!handoff) return badRequest(res, 'INVALID_WORKFLOW_HANDOFF', 'workflowHandoff must be null or { roleId, optional gate, optional reason } with a supported roleId');
      updates.workflowHandoffRoleId = handoff.roleId;
      updates.workflowHandoffGate = handoff.gate;
      updates.workflowHandoffReason = handoff.reason;
    }

    if (req.body?.title !== undefined) {
      if (!title) return badRequest(res, 'TITLE_EMPTY', 'title cannot be empty');
      updates.title = title;
    }

    if (hasDependencyUpdate && !dependsOnIds) {
      return badRequest(res, 'INVALID_DEPENDS_ON_IDS', 'dependsOnIds must be an array of UUID strings');
    }

    // Description is passed through verbatim. The legacy task-description
    // `Approved by Tom` approval marker (the `- [x]` checkbox line) is no
    // longer auto-unchecked here — approval state is structured via
    // `TaskApproval` rows; the lobster revokes those rows on drift and Tom re-issues
    // approval via the structured endpoint. See task `e2aba106`.
    const nextDescription = description === undefined ? undefined : description || null;
    // Same acceptance-criteria format gate as POST /tasks (task 6bf6e9a4):
    // a task must not be able to be re-described into a shape the AC-coverage
    // gate cannot grade.
    //
    // Task 14c91c63 AC2 (Quinn review, must-fix 2): the gate is conditioned on
    // the EFFECTIVE type requiring criteria, NOT on this request carrying a
    // description. The old `if (description !== undefined)` wrapper meant a
    // PATCH that changed ONLY the type never reached the gate, so a task could
    // be flipped from `content` to `code` while carrying no criteria at all.
    // Both inputs are therefore taken in their EFFECTIVE form:
    //   - the effective type: this PATCH's `taskType` when supplied, else the
    //     stored one;
    //   - the effective description: this PATCH's `description` when supplied,
    //     else the stored one.
    //
    // WHEN the gate runs: whenever this request can change the coverage
    // RELEVANT state — it carries a description, or it carries a taskType.
    // A request that carries neither (an attention-owner write, a workflow
    // handoff, a status change) leaves the task's type and description
    // exactly as they were, so the pre-existing shape of a legacy task is not
    // this request's business; the gate fires the moment anyone touches
    // either field. Running it unconditionally instead would reject EVERY
    // write to a legacy `code`/`feature` task whose stored description is not
    // gradeable — measured live, 11 of the 86 active `code`/`feature` tasks —
    // and it broke 10 of the shipped route tests that PATCH a code task
    // without touching its description (the Lobster's own attention-owner and
    // workflow-handoff writes). One-line widening if that is still wanted.
    const patchedTaskType = req.body?.taskType === undefined
      ? existing.taskType
      : (req.body.taskType || null);
    const effectiveDescription = description === undefined
      ? existing.description
      : (description || null);
    if (description !== undefined || req.body?.taskType !== undefined) {
      const acFormatViolation = findAcFormatViolation(effectiveDescription, {
        requireAcSection: acCoverageRequiredForTaskType(patchedTaskType)
      });
      if (acFormatViolation) {
        return badRequest(res, acFormatViolation.code, acFormatViolation.message);
      }
    }
    if (req.body?.resyncSpecChecksum !== undefined && req.body.resyncSpecChecksum !== true) {
      return badRequest(res, 'INVALID_SPEC_CHECKSUM_RESYNC', 'resyncSpecChecksum must be true when supplied');
    }
    if (resyncSpecChecksum && description === undefined) {
      return badRequest(res, 'DESCRIPTION_REQUIRED_FOR_SPEC_CHECKSUM_RESYNC', 'description is required when resyncSpecChecksum is true');
    }
    if (resyncSpecChecksum && !['Tom', 'Quinn'].includes(req.user?.actor ?? '')) {
      return sendError(res, 403, 'SPEC_CHECKSUM_RESYNC_FORBIDDEN', 'Only Tom or Quinn may intentionally revise and relock acceptance criteria');
    }
    if (resyncSpecChecksum && req.body?.specChecksum !== undefined) {
      return badRequest(res, 'SPEC_CHECKSUM_RESYNC_CONFLICT', 'Do not submit specChecksum when resyncSpecChecksum is true; the server computes it');
    }
    const specApprovalRevocationRequired = !resyncSpecChecksum && description !== undefined
      && descriptionHasSpecDrift(existing, nextDescription ?? '');
    // D4 (task 7ef87027): the AC-section binding trigger. It is NOT gated on
    // `task.specChecksum` being non-null (the gap that let two live tasks
    // change their ACs with no revocation at all), and it is built from the
    // AC TEXT list, so a checkbox flip or a marker toggle does not fire it.
    //
    // `resyncSpecChecksum` is deliberately NOT an exemption: the
    // deliberate-revision path changes the AC text too, so the rows that
    // certified the old text are stale there as well (tech design section 9).
    // The `spec` row keeps its existing behaviour either way (D6).
    const prevAcDigest = acSectionDigestForDescription(existing.description ?? '');
    const nextAcDigest = description === undefined
      ? prevAcDigest
      : acSectionDigestForDescription(nextDescription ?? '');
    const acApprovalInvalidationRequired = description !== undefined && prevAcDigest !== nextAcDigest;
    if (nextDescription !== undefined) updates.description = nextDescription;
    if (resyncSpecChecksum) updates.specChecksum = specChecksumForDescription(nextDescription ?? '');
    if (assignee !== undefined) {
      if (assignee && !validAssignees.has(assignee)) {
        return badRequest(res, 'INVALID_ASSIGNEE', 'Assignee must be one of: Tom, Quinn, Rowan, Lox, Ivy');
      }
      updates.assignee = assignee || null;
    }

    if (req.body?.priority !== undefined) {
      if (!validPriorities.has(req.body.priority)) {
        return badRequest(res, 'INVALID_PRIORITY_VALUE', 'Invalid priority value');
      }
      updates.priority = req.body.priority;
    }

    // The EFFECTIVE task type — the type the task will have once this
    // request is applied — is resolved BEFORE the status guard runs.
    //
    // Task `fb5c4e40` review finding: the guard used to read
    // `existing.taskType`, the type the task has NOW, while the SAME
    // request was also allowed to change that type. A task typed
    // `research` — which requires no approval for the acceptance
    // transition — could PATCH `taskType: 'code'` and
    // `status: 'acceptance'` in ONE request: the guard saw the old
    // type, required nothing, allowed the transition, and the write
    // then produced a CODE task sitting at acceptance with no
    // `qa_agent` approval. That is the exact bypass the guard exists
    // to prevent, and a single PATCH was enough to reach it.
    //
    // The guard must therefore evaluate the type the task WILL have,
    // not the one it happens to have while the request is still in
    // flight. The taskType is validated here as well, so an invalid
    // type is refused before the guard reasons about it.
    let effectiveTaskType: string | null = existing.taskType;
    if (req.body?.taskType !== undefined) {
      if (req.body.taskType && !validTaskTypes.has(req.body.taskType)) {
        return badRequest(res, 'INVALID_TASK_TYPE', 'taskType must be content, code, research, or feature');
      }
      effectiveTaskType = req.body.taskType || null;
      updates.taskType = effectiveTaskType;
    }

    if (req.body?.status !== undefined) {
      if (!validStatuses.has(req.body.status)) {
        return badRequest(res, 'INVALID_STATUS_VALUE', 'Invalid status value');
      }
      // Task `fb5c4e40` AC1/AC2: the API is the enforcement boundary for
      // the workflow gate order. An illegal transition is rejected with a
      // 409 BEFORE any write happens, so the task — status, statusChangedAt
      // and completedAt — is left entirely unchanged.
      const requiredApprovalsConfig = loadRequiredApprovalsConfig();
      const transitionError = statusTransitionError({
        fromStatus: existing.status,
        toStatus: req.body.status,
        requiredApprovals: requiredApprovalsFor(
          requiredApprovalsConfig,
          effectiveTaskType
        ),
        approvals: existing.approvals ?? [],
        gateOwners: requiredApprovalsConfig.owners
      });
      if (transitionError) {
        return sendError(
          res,
          transitionError.status,
          transitionError.code,
          transitionError.message
        );
      }
      if (req.body.status !== existing.status) {
        updates.status = req.body.status;
        updates.statusChangedAt = new Date();
        updates.completedAt = req.body.status === 'done' ? new Date() : null;
      }
    }

    if (req.body?.dueAt !== undefined) {
      if (req.body.dueAt === null) {
        updates.dueAt = null;
      } else {
        const dueAt = parseDate(req.body.dueAt);
        if (!dueAt) return badRequest(res, 'INVALID_DUE_AT', 'Invalid dueAt value');
        updates.dueAt = dueAt;
      }
    }

    if (req.body?.blocked !== undefined) {
      updates.blocked = Boolean(req.body.blocked);
    }

    if (hasDependencyUpdate) {
      const validDependencies = await validateDependsOnIds(res, id, dependsOnIds);
      if (!validDependencies) return;
    }

    if (req.body?.specChecksum !== undefined) {
      const specChecksum = normalizeString(req.body.specChecksum);
      if (specChecksum && !/^[a-f0-9]{64}$/.test(specChecksum)) {
        return badRequest(res, 'INVALID_SPEC_CHECKSUM', 'specChecksum must be a lowercase sha256 hex digest');
      }
      if (existing.specChecksum && specChecksum !== null && specChecksum !== existing.specChecksum) {
        return sendError(
          res,
          409,
          'SPEC_CHECKSUM_LOCKED',
          'specChecksum is locked after spec approval -- write a new spec to change scope'
        );
      }
      updates.specChecksum = specChecksum || null;
    }

    const hasTagUpdate = req.body?.tags !== undefined;
    let tagRecords = null;
    if (req.body?.tags !== undefined) {
      const tags = normalizeTags(req.body.tags);
      if (!tags) return badRequest(res, 'INVALID_TAGS', 'tags must be an array of strings');
      const currentTags = (existing.tags ?? []).map(({ tag }) => tag.name).sort();
      const nextTags = [...tags].sort();
      if (JSON.stringify(currentTags) !== JSON.stringify(nextTags)) {
        tagRecords = await connectTags(tags);
      }
    }

    // Attention-owner replacement. `attentionOwners` is a full-replacement
    // array: omission = no change, `[]` = clear all rows. `null` is also
    // accepted as a no-op so a UI that serializes empty fields as `null`
    // (e.g. after the user clears a form input) doesn't surface as 400.
    // Clearing does NOT touch `task.blocked`, dependencies, assignee, or
    // approvals — the persistence step below only operates on the
    // `TaskAttentionOwner` rows. See task 66054ab4 AC2 + AC7 + AC8.
    const hasAttentionUpdate = req.body?.attentionOwners !== undefined
      && req.body?.attentionOwners !== null;
    let attentionOwnersUpdate: string[] | null = null;
    let attentionOwnersCollapsed: string[] = [];
    if (hasAttentionUpdate) {
      const normalized = normalizeAttentionOwners(req.body.attentionOwners);
      if (!normalized) {
        return badRequest(
          res,
          'INVALID_ATTENTION_OWNERS',
          'attentionOwners must be an array of non-empty strings (max 16 entries, 64 chars each)'
        );
      }
      attentionOwnersUpdate = normalized.owners;
      attentionOwnersCollapsed = normalized.collapsed;
    }

    // Acceptance is a terminal human handoff. When Tom moves a task back to
    // delivery, that terminal head slot is stale and must not continue to
    // suppress the implementer. Apply this only when the caller omitted an
    // explicit attentionOwners replacement; an explicit list is authoritative.
    if (
      !hasAttentionUpdate
      && existing.status === 'acceptance'
      && req.body?.status === 'doing'
      && existing.attentionOwners?.[0]?.owner?.trim().toLowerCase() === 'tom'
    ) {
      attentionOwnersUpdate = existing.attentionOwners.slice(1).map((row) => row.owner);
    }

    const currentAttentionOwners = (existing.attentionOwners ?? []).map(({ owner }) => owner);
    const shouldPersistAttentionOwners = attentionOwnersUpdate !== null
      && (
        attentionOwnersUpdate.length !== currentAttentionOwners.length
        || attentionOwnersUpdate.some((owner, index) => owner !== currentAttentionOwners[index])
      );
    const currentDependsOnIds = (existing.dependencies ?? []).map(({ dependsOn }) => dependsOn.id).sort();
    const nextDependsOnIds = hasDependencyUpdate ? [...dependsOnIds].sort() : [];
    const shouldPersistDependencies = hasDependencyUpdate
      && JSON.stringify(currentDependsOnIds) !== JSON.stringify(nextDependsOnIds);
    const shouldPersistTags = hasTagUpdate && tagRecords !== null;
    const scalarValueChanged = (key, value) => {
      const current = existing[key];
      if (current instanceof Date && value instanceof Date) {
        return current.getTime() !== value.getTime();
      }
      return current !== value;
    };
    const shouldUpdateTask = Object.entries(updates).some(([key, value]) => scalarValueChanged(key, value));
    const shouldRecordTaskChange = shouldUpdateTask
      || shouldPersistTags
      || shouldPersistDependencies
      || shouldPersistAttentionOwners
      || specApprovalRevocationRequired
      || acApprovalInvalidationRequired
      || resyncSpecChecksum
      || attentionOwnersCollapsed.length > 0;

    const task = await prisma.$transaction(async (tx) => {
      if (shouldUpdateTask) {
        await tx.task.update({
          where: { id },
          data: updates
        });
      }

      if (specApprovalRevocationRequired) {
        const specApproval = await tx.taskApproval.findUnique({
          where: { taskId_type: { taskId: id, type: 'spec' } }
        });
        if (specApproval?.state === 'approved') {
          await tx.taskApproval.update({
            where: { taskId_type: { taskId: id, type: 'spec' } },
            data: { state: 'revoked', revokedAt: new Date() }
          });
          await tx.taskComment.create({
            data: {
              taskId: id,
              author: 'Tasks API',
              body: 'Approval spec revoked by Tasks API after acceptance criteria changed.'
            }
          });
        }
      }

      if (resyncSpecChecksum) {
        await tx.taskComment.create({
          data: {
            taskId: id,
            author: req.user.actor,
            body: `Acceptance criteria intentionally revised and specChecksum atomically relocked by ${req.user.actor}.`
          }
        });
      }

      if (acApprovalInvalidationRequired) {
        // D4: every APPROVED row that certified the OLD acceptance-criteria
        // text is revoked, with one audit comment per revoked row. Pending
        // rows are never touched - a pending row has certified nothing.
        //
        // The `spec` row is NOT part of this pass: it keeps its existing,
        // specChecksum-driven revocation exactly as it was (D6).
        const staleCandidates = (await tx.taskApproval.findMany({
          where: {
            taskId: id,
            state: 'approved',
            type: { in: ['tech_design', 'qa_agent', 'accepted'] }
          }
        })) ?? [];
        for (const row of staleCandidates) {
          if (!isStaleAcApproval(row, nextAcDigest)) continue;
          await tx.taskApproval.update({
            where: { taskId_type: { taskId: id, type: row.type } },
            data: { state: 'revoked', revokedAt: new Date() }
          });
          await tx.taskComment.create({
            data: {
              taskId: id,
              author: 'Tasks API',
              body: `Approval ${row.type} revoked by Tasks API after acceptance criteria changed.`
            }
          });
        }
      }

      if (shouldPersistTags) {
        await tx.taskTag.deleteMany({ where: { taskId: id } });
        if (tagRecords.length > 0) {
          await tx.taskTag.createMany({
            data: tagRecords.map((tag) => ({ taskId: id, tagId: tag.id })),
            skipDuplicates: true
          });
        }
      }

      if (shouldPersistDependencies) {
        await tx.taskDependency.deleteMany({ where: { taskId: id } });
        if (dependsOnIds.length > 0) {
          await tx.taskDependency.createMany({
            data: dependsOnIds.map((dependsOnId) => ({ taskId: id, dependsOnId })),
            skipDuplicates: true
          });
        }
      }

      if (shouldPersistAttentionOwners) {
        // Full-replacement semantics: delete-then-create within the same
        // transaction. Each array entry is a distinct ordered role slot;
        // case-insensitive duplicate names are dropped by the normalization
        // step above, so the persisted set never carries two rows for the
        // same person. The detail-level add/update endpoint
        // (routes/taskAttentionOwners.ts) is the right place for callers
        // who need to preserve per-row metadata; this PATCH is a stack
        // replacement with case-insensitive dedupe.
        await tx.taskAttentionOwner.deleteMany({ where: { taskId: id } });
        if (attentionOwnersUpdate.length > 0) {
          await tx.taskAttentionOwner.createMany({
            data: attentionOwnersUpdate.map((owner, position) => ({ taskId: id, owner, position }))
          });
        }
        // AC1 audit trail — one comment per dropped duplicate. Idempotent:
        // re-PATCHing the same input collapses the same names again and
        // emits the same comment trail; a self-resolving client wants the
        // PATCH to be safe on retry.
        if (attentionOwnersCollapsed.length > 0) {
          for (const dropped of attentionOwnersCollapsed) {
            await tx.taskComment.create({
              data: {
                taskId: id,
                author: 'Tasks API',
                body: `Attention owners normalized: dropped duplicate "[${dropped}]" (case-insensitive)`
              }
            });
          }
        }
      }

      // Durable change cursor (task a3eaf271) - same transaction as the
      // update, so the cursor can never describe an uncommitted change.
      if (shouldRecordTaskChange) {
        await recordTaskChange(tx, {
          taskId: id,
          kind: 'updated',
          actor: req.user.actor
        });
      }

      return tx.task.findFirst({
        where: { id },
        include: {
          tags: { include: { tag: true } },
          approvals: true,
          attentionOwners: { orderBy: { position: 'asc' } },
          // Structured acceptance criteria (task `221d02ad`, M1b) so a PATCH
          // response describes the same task shape as a GET.
          acceptanceCriteria: { orderBy: { position: 'asc' } },
          ...dependencyInclude
        }
      });
    });

    return res.status(200).json({ data: mapTask(task, mapTaskOptionsFor(task)) });
  } catch (error) {
    return next(error);
  }
});

// PATCH /tasks/:id/workstreams - narrow Workstream `Branch:`/`PR:` write.
//
// Task `0626a7b6` AC1/AC2: the Workstream `Branch:`/`PR:` lines must be
// refreshed in the SAME action that opens, flips or merges a PR, so the
// record can never read `(pending)` while a real PR exists.
//
// The general `PATCH /tasks/:id` takes the WHOLE description, so a caller
// has to reproduce the acceptance-criteria text verbatim; a botched write
// trips spec drift and revokes approvals, which is exactly why the update
// was skipped under time pressure in the first place. This endpoint cannot
// do that: it rewrites ONLY the `Branch:`/`PR:` lines of one workstream
// bullet, refuses to write when the AC text would change, and never touches
// `specChecksum` - so the stored checksum stays LOCKED and no approval can
// be revoked by a workstream refresh.
//
// The write is deliberately narrow so an automated caller (the PR-event
// webhook, the pr-open/pr-process tooling) can make it without ever holding
// the description.
tasksRouter.patch('/tasks/:id/workstreams', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const branchRaw = req.body?.branch;
    const prRaw = req.body?.pr;
    const prStateRaw = req.body?.prState;
    const ownerRaw = req.body?.owner;
    for (const [name, value] of [
      ['branch', branchRaw],
      ['pr', prRaw],
      ['prState', prStateRaw],
      ['owner', ownerRaw]
    ] as const) {
      if (value !== undefined && typeof value !== 'string') {
        return badRequest(res, 'INVALID_WORKSTREAM_FIELD', `${name} must be a string`);
      }
    }

    const branch = branchRaw === undefined ? undefined : normalizeString(branchRaw);
    const pr = prRaw === undefined ? undefined : normalizeString(prRaw);
    const prState = prStateRaw === undefined ? undefined : normalizeString(prStateRaw);
    const owner = ownerRaw === undefined ? undefined : normalizeString(ownerRaw);

    if (branch === undefined && pr === undefined) {
      return badRequest(res, 'WORKSTREAM_FIELDS_REQUIRED', 'branch and/or pr are required');
    }
    if (branch !== undefined && !branch) {
      return badRequest(res, 'BRANCH_EMPTY', 'branch cannot be empty');
    }
    if (pr !== undefined && !pr) {
      return badRequest(res, 'PR_EMPTY', 'pr cannot be empty');
    }
    if (prState !== undefined && (!prState || !PR_STATES.includes(prState as never))) {
      return badRequest(res, 'INVALID_PR_STATE', `prState must be one of: ${PR_STATES.join(', ')}`);
    }

    const existing = await prisma.task.findFirst({
      where: { id, archivedAt: null },
      include: {
        tags: { include: { tag: true } },
        approvals: true,
        attentionOwners: { orderBy: { position: 'asc' } },
        ...dependencyInclude
      }
    });
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const current = existing.description ?? '';
    const applied = applyWorkstreamFields(current, {
      branch: branch ?? null,
      pr: pr ?? null,
      prState: prState ?? null,
      owner: owner ?? null
    });
    if (applied.ok === false) {
      if (applied.reason === 'ambiguous') {
        return sendError(
          res,
          409,
          'WORKSTREAM_OWNER_AMBIGUOUS',
          'The task has more than one workstream bullet; name the owner explicitly'
        );
      }
      if (applied.reason === 'not_found') {
        return notFound(res, 'WORKSTREAM_OWNER_NOT_FOUND', 'No workstream bullet matches the requested owner');
      }
      return badRequest(res, 'WORKSTREAMS_SECTION_MISSING', 'The task description has no **Workstreams** section');
    }

    // The endpoint rewrites two lines and nothing else, so the AC text is
    // byte-identical by construction. Assert it anyway: a workstream refresh
    // must never be able to trip spec drift or revoke an approval.
    if (
      JSON.stringify(acceptanceCriteriaText(applied.description))
      !== JSON.stringify(acceptanceCriteriaText(current))
    ) {
      return sendError(res, 409, 'AC_TEXT_CHANGED', 'Refusing to write: the acceptance criteria text would change');
    }

    if (!applied.changed) {
      return res.status(200).json({ data: mapTask(existing, mapTaskOptionsFor(existing)), changed: false });
    }

    const updated = await prisma.$transaction(async (tx) => {
      await tx.task.update({
        where: { id },
        data: { description: applied.description }
      });

      // Durable change cursor (task a3eaf271) - written INSIDE the task's own
      // transaction, so the cursor row and the task commit or roll back
      // together.
      await recordTaskChange(tx, {
        taskId: id,
        kind: 'updated',
        actor: req.user.actor
      });

      return tx.task.findFirst({
        where: { id },
        include: {
          tags: { include: { tag: true } },
          approvals: true,
          attentionOwners: { orderBy: { position: 'asc' } },
          ...dependencyInclude
        }
      });
    });

    return res.status(200).json({ data: mapTask(updated, mapTaskOptionsFor(updated)), changed: true });
  } catch (error) {
    return next(error);
  }
});

tasksRouter.post('/tasks/:id/comments', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');
    const existing = await prisma.task.findFirst({ where: { id, archivedAt: null } });
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');
    // Comments are meta-discussion, not scope changes. The drift check
    // belongs on PATCH (where ACs can actually be modified), not on comment
    // creation. Checking here blocks all discussion on drifted tasks, which
    // is the opposite of what we want — the new ACs need to be discussed.

    // Comment author is derived from the authenticated user (task 0719a8e3).
    // The `author` field on the request body is ignored unless it matches
    // the authenticated actor; a mismatch is a hard 403 rather than a
    // silent overwrite, so the caller gets a visible security signal.
    const authenticatedActor = req.user?.actor;
    if (!authenticatedActor) {
      // Defensive: the requireAuthenticatedUser middleware runs ahead of
      // this handler and would have already returned 401. Reaching here
      // means the middleware was bypassed (e.g. direct handler invocation
      // in a test) — refuse rather than fall back to body-supplied author.
      return sendError(res, 401, 'AUTH_REQUIRED', 'A valid session or service credential is required');
    }
    const requestedAuthor = normalizeString(req.body?.author);
    if (requestedAuthor && requestedAuthor !== authenticatedActor) {
      return sendError(
        res,
        403,
        'COMMENT_AUTHOR_FORBIDDEN',
        'author is derived from the authenticated session; body.author must match'
      );
    }
    const text = normalizeString(req.body?.text);
    if (!text) return badRequest(res, 'COMMENT_TEXT_REQUIRED', 'text is required');

    const comment = await prisma.$transaction(async (tx) => {
      const created = await tx.taskComment.create({
        data: {
          taskId: id,
          author: authenticatedActor,
          body: text
        }
      });
      // Durable change cursor (task a3eaf271) - same transaction as the
      // comment, so a client can never see a comment that was rolled back.
      await recordTaskChange(tx, {
        taskId: id,
        kind: 'comment',
        actor: authenticatedActor
      });
      return created;
    });

    return res.status(201).json({ data: mapTaskComment(comment) });
  } catch (error) {
    return next(error);
  }
});

tasksRouter.delete('/tasks/:id', async (req, res, next) => {
  try {
    const id = parseTaskId(req.params.id);
    if (!id) return badRequest(res, 'INVALID_TASK_ID', 'Task id must be a 36-char UUID');

    const existing = await prisma.task.findFirst({ where: { id, archivedAt: null } });
    if (!existing) return notFound(res, 'TASK_NOT_FOUND', 'Task not found');

    const archived = await prisma.$transaction(async (tx) => {
      const updated = await tx.task.update({
        where: { id },
        data: { archivedAt: new Date() }
      });
      // Durable change cursor (task a3eaf271) - same transaction as the
      // archive, so the cursor can never describe an uncommitted change.
      await recordTaskChange(tx, {
        taskId: id,
        kind: 'archived',
        actor: req.user.actor
      });
      return updated;
    });

    return res.status(200).json({ data: { id: archived.id, archivedAt: archived.archivedAt } });
  } catch (error) {
    return next(error);
  }
});
