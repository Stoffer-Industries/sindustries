import { useCallback, useEffect, useRef, useState } from 'react';
import { archiveTask as archiveTaskRequest, createTask as createTaskRequest, createTaskComment as createTaskCommentRequest, fetchTask as fetchTaskRequest, fetchTasks, updateTask as updateTaskRequest } from './tasksApi';
import { useTaskChangeStream } from './hooks/useTaskChangeStream';

const DEFAULT_REFRESH_INTERVAL_MS = 30000;
// Degraded path: the stream could not be established, so the board polls -
// but slower than the pre-stream cadence, because a degraded API should not
// be hammered by every visible board. The cadence matches the visible
// polling rate: every poll is a conditional read, so an unchanged board
// answers `304` without transferring a payload.
const STREAM_FALLBACK_REFRESH_INTERVAL_MS = 30000;
// Above this many changed ids a full list refresh is cheaper than the same
// number of detail calls.
const MAX_TARGETED_REFRESH = 50;
const TARGETED_REFRESH_CONCURRENCY = 4;
// The diagnostics ring buffer keeps the last N reload events so the viewer
// can paste a timestamped trace of what the board did and why (task
// 19690ed8). It is bounded on purpose: a board left open for a day must not
// grow an unbounded array in memory.
const DIAGNOSTICS_LIMIT = 50;
const SUMMARY_OWNED_FIELDS = [
  'id', 'title', 'status', 'statusChangedAt', 'priority', 'dueAt',
  'completedAt', 'assignee', 'archivedAt', 'blocked', 'createdAt',
  'updatedAt', 'taskType', 'tags', 'dependencyBlocked',
  'attentionOwners', 'workflowGates'
];

/**
 * Compare two board rows by value.
 *
 * The summary endpoint hands back a fresh array/object for every row on
 * every read, so a reference comparison would report "changed" for every
 * row on every poll and the board would re-render for no reason. Arrays and
 * objects are compared structurally instead.
 */
function rowsEquivalent(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const left = a[key];
    const right = b[key];
    if (left === right) continue;
    if (left && right && typeof left === 'object' && typeof right === 'object') {
      if (JSON.stringify(left) === JSON.stringify(right)) continue;
      return false;
    }
    return false;
  }
  return true;
}

/**
 * Reconcile an incoming list over the rows the board is already showing.
 *
 * A full list reload used to REPLACE the whole array, so a write to an
 * unrelated task reshuffled the board and the viewer watched a card they
 * were reading move under them. This keeps the previous order for every id
 * that is still on the board and appends the new ones, so a card only moves
 * when its OWN row changed. When nothing changed at all the previous array
 * is returned unchanged, and React does not re-render the board at all.
 *
 * `positions` is the map of the index each id held on the board, keyed by
 * id. It is how a row that comes BACK (archived, then unarchived) finds
 * its place again: without it a returning row is a row the board is not
 * showing, and it would be appended at the tail of the array - the one
 * write that parks a card at the bottom of its column. The map is
 * optional, so the function still works on its own.
 */
export function reconcileTaskRows(current, incoming, positions) {
  const incomingById = new Map(incoming.map((row) => [String(row.id), row]));

  const next = [];
  let changed = current.length !== incoming.length;
  for (const row of current) {
    const replacement = incomingById.get(String(row.id));
    // The id is gone (archived, or filtered out by a status change).
    if (!replacement) {
      changed = true;
      continue;
    }
    incomingById.delete(String(row.id));
    // The row is unchanged: the PREVIOUS object is kept, so the card the
    // viewer is reading is not re-created under them.
    if (rowsEquivalent(row, replacement)) {
      next.push(row);
      continue;
    }
    changed = true;
    next.push(replacement);
  }
  // Rows the board was not showing yet are appended in the order the API
  // returned them. They never displace a row the viewer is looking at.
  const fresh = [];
  for (const row of incoming) {
    if (!incomingById.has(String(row.id))) continue;
    incomingById.delete(String(row.id));
    changed = true;
    fresh.push(row);
  }

  if (positions && fresh.length > 0) {
    // A row that comes BACK goes to the position it held before it left,
    // not to the tail: an unarchive is a write to a row the board already
    // knows, and parking it at the end contradicts the rule stated above.
    // A row the board has never shown is still appended in the API's order.
    const returning = [];
    const brandNew = [];
    for (const row of fresh) {
      const remembered = positions.get(String(row.id));
      if (remembered === undefined) {
        brandNew.push(row);
        continue;
      }
      returning.push({ row, index: remembered });
    }
    // Lowest remembered index first, so the rows the board is showing keep
    // their relative order.
    returning.sort((a, b) => a.index - b.index);
    for (const { row, index } of returning) {
      next.splice(Math.min(Math.max(index, 0), next.length), 0, row);
    }
    next.push(...brandNew);
  } else {
    next.push(...fresh);
  }

  if (positions) {
    // Remember where every row sits. A row that left the board KEEPS its
    // last known index: that is the place it comes back to.
    next.forEach((row, index) => positions.set(String(row.id), index));
  }

  return changed ? next : current;
}

/**
 * Render the diagnostics ring buffer as the text the viewer pastes into a
 * bug report. One line per reload, newest last, every line timestamped so
 * it can be correlated against the server log.
 */
export function formatDiagnostics(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  return entries.map((entry) => {
    const rest = Object.entries(entry)
      .filter(([key]) => key !== 'at')
      .map(([key, value]) => `${key}=${value === null || value === undefined ? '-' : value}`)
      .join(' ');
    return `${entry.at} ${entry.cause} ${rest}`.replace(/\s+/g, ' ').trim();
  }).join('\n');
}
function preserveSummaryFields(detail, current) {
  const merged = { ...detail };
  for (const field of SUMMARY_OWNED_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(current, field)) merged[field] = current[field];
  }
  return merged;
}

export function useTasks(filters, options = {}) {
  const {
    autoRefresh = true,
    pauseAutoRefresh = false,
    refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS,
    enableStream = true,
    getDirtyTaskIds
  } = options;

  const [tasks, setTasks] = useState([]);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const latestRequestRef = useRef(0);
  const dirtyTaskIdsRef = useRef(getDirtyTaskIds);
  dirtyTaskIdsRef.current = getDirtyTaskIds;
  // The detail rows the board has already fetched, keyed by task id. A
  // summary row is merged over the cached detail so a list refresh never
  // strips the detail-only fields the open editor needs.
  const detailsRef = useRef(new Map());
  // The index every row held on the board, keyed by task id. A row that
  // comes BACK (archived, then unarchived) is put back at the index it
  // held instead of at the tail of the array.
  const positionsRef = useRef(new Map());
  const [hydratedTaskIds, setHydratedTaskIds] = useState(() => new Set());
  // The last reload events, newest last. Bounded by DIAGNOSTICS_LIMIT.
  const diagnosticsRef = useRef([]);
  const [diagnostics, setDiagnostics] = useState([]);
  // The last reload the board performed: its cause and whether it was a
  // background catch-up. The board needs this to tell a background catch-up
  // (which must not move what the viewer is reading) from a user-initiated
  // reload (which keeps its current behaviour).
  const [lastReload, setLastReload] = useState(null);

  /**
   * Record WHY the board reloaded. Every reload call site is labelled, so a
   * trace copied from the board says which of the six causes ran - the
   * report Tom filed could not be answered while all of them looked the
   * same from the viewer's seat.
   */
  const recordDiagnostic = useCallback((cause, detail = {}) => {
    const entry = { at: new Date().toISOString(), cause, ...detail };
    diagnosticsRef.current = [...diagnosticsRef.current, entry].slice(-DIAGNOSTICS_LIMIT);
    setDiagnostics(diagnosticsRef.current);
    return entry;
  }, []);

  const markHydrated = useCallback((id) => {
    const key = String(id);
    setHydratedTaskIds((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }, []);

  /**
   * Merge a summary row over the cached detail for that task: the summary
   * fields are the fresh ones, the detail-only fields come from the cache.
   */
  const mergeRow = useCallback((summary) => {
    const cached = detailsRef.current.get(String(summary.id));
    return cached ? { ...cached, ...summary } : summary;
  }, []);

  const reloadTasks = useCallback(async ({ suppressErrors = false, background = false, cause = 'unknown', detail = {} } = {}) => {
    const requestId = latestRequestRef.current + 1;
    latestRequestRef.current = requestId;
    // A background poll must not flash the board's loading state; only the
    // initial load and a user-requested refresh show loading feedback.
    if (!background) setIsLoading(true);

    try {
      const result = await fetchTasks(filters);
      if (latestRequestRef.current !== requestId) return result;
      // `304 Not Modified`: nothing changed. The rows on screen stay exactly
      // as they are - same array identity, no re-render, no loading flash.
      if (!result.notModified) {
        // Reconcile by id instead of replacing the array: an unrelated task
        // changing must not move the card the viewer is reading.
        setTasks((current) => reconcileTaskRows(current, result.tasks.map(mergeRow), positionsRef.current));
      }
      recordDiagnostic(cause, {
        ...detail,
        outcome: result.notModified ? 'not-modified' : 'reloaded',
        rows: result.notModified ? null : result.tasks.length
      });
      setLastReload({ cause, background, at: new Date().toISOString() });
      setError('');
      if (!background) setIsLoading(false);
      return result;
    } catch (e) {
      if (latestRequestRef.current !== requestId) throw e;
      recordDiagnostic(cause, { ...detail, outcome: 'failed', error: e?.message ?? String(e) });
      if (!suppressErrors) setError(e.message);
      if (!background) setIsLoading(false);
      throw e;
    }
  }, [filters, mergeRow, recordDiagnostic]);

  const runMutation = useCallback(async (request) => {
    setError('');
    try {
      const result = await request();
      // A task mutation answers with the full task: keep it as the cached
      // detail so the open editor keeps its detail-only fields.
      if (result && typeof result === 'object' && 'title' in result && 'status' in result) {
        detailsRef.current.set(String(result.id), result);
        markHydrated(String(result.id));
      }
      await reloadTasks({ suppressErrors: true, cause: 'mutation' });
      return result;
    } catch (e) {
      setError(e.message);
      throw e;
    }
  }, [reloadTasks, markHydrated]);

  /**
   * Targeted refresh: fetch only the tasks the stream says changed and merge
   * them into local state. The full list endpoint is not called.
   *
   * Tasks with an unsaved draft are skipped - the draft wins until the user
   * saves or discards it.
   *
   * `kinds` travels parallel to `taskIds`. An ARCHIVED task has no detail
   * row any more (the detail endpoint filters `archivedAt: null`), so it is
   * removed from the board instead of being refreshed - and a detail fetch
   * that answers 404 means the same thing: the task is gone.
   */
  const refreshTasksByIds = useCallback(async (taskIds, kinds) => {
    const dirtyIds = dirtyTaskIdsRef.current?.() ?? [];
    const dirty = new Set(dirtyIds.map(String));
    const targets = [...new Set(taskIds.map(String))].filter((id) => !dirty.has(id));
    if (targets.length === 0) return;

    const archived = new Set();
    (Array.isArray(kinds) ? kinds : []).forEach((kind, index) => {
      if (kind === 'archived' && taskIds[index] !== undefined) {
        archived.add(String(taskIds[index]));
      }
    });

    const gone = new Set();
    for (let index = 0; index < targets.length; index += TARGETED_REFRESH_CONCURRENCY) {
      const batch = targets.slice(index, index + TARGETED_REFRESH_CONCURRENCY);
      const refreshed = await Promise.all(batch.map(async (id) => {
        if (archived.has(id)) {
          gone.add(id);
          return null;
        }
        try {
          return await fetchTaskRequest(id);
        } catch (e) {
          // 404: the task is gone (archived or deleted). Drop it from the
          // board - a swallowed error left the row on the board forever,
          // because the board does not poll while the stream is live.
          if (e && e.status === 404) {
            gone.add(id);
          }
          return null;
        }
      }));
      const updated = refreshed.filter(Boolean);

      if (updated.length === 0 && gone.size === 0) continue;

      // A detail fetch hydrates the row: the editor may render it.
      updated.forEach((task) => {
        detailsRef.current.set(String(task.id), task);
        markHydrated(String(task.id));
      });

      setTasks((current) => {
        const byId = new Map(current.map((task) => [String(task.id), task]));
        let changed = false;
        for (const id of gone) {
          if (byId.delete(id)) changed = true;
        }
        for (const task of updated) {
          const key = String(task.id);
          // Only rows the board is already showing are updated here. A task
          // that is not part of the current filter is the list refresh's job.
          if (!byId.has(key)) continue;
          byId.set(key, { ...byId.get(key), ...task });
          changed = true;
        }
        return changed ? [...byId.values()] : current;
      });
    }
  }, [markHydrated]);

  const handleTaskChange = useCallback((taskIds, kinds) => {
    if (!Array.isArray(taskIds) || taskIds.length === 0) return;
    // Hidden-tab suppression: no refresh while the tab is hidden.
    if (document.visibilityState === 'hidden') return;
    if (taskIds.length > MAX_TARGETED_REFRESH) {
      reloadTasks({ suppressErrors: true, background: true, cause: 'stream-overflow', detail: { changedIds: taskIds.length } }).catch(() => {});
      return;
    }
    refreshTasksByIds(taskIds, kinds).catch(() => {});
  }, [reloadTasks, refreshTasksByIds]);

  /**
   * The server tells the client WHY it cannot catch up incrementally
   * (`cursor_expired`, `replay_truncated`, `pending_overflow`,
   * `lag_timeout`). The reason used to be thrown away here, so the board
   * could not answer the question the report actually asked.
   */
  const handleResync = useCallback((resync = {}) => {
    const reason = resync?.reason ?? null;
    const cursor = resync?.cursor ?? null;
    recordDiagnostic('stream-resync', { reason, cursor });
    reloadTasks({ suppressErrors: true, background: true, cause: 'stream-resync', detail: { reason, cursor } }).catch(() => {});
  }, [reloadTasks, recordDiagnostic]);

  /**
   * The stream's lifecycle is part of the answer to "what triggered this
   * reload?". A board whose stream dropped to `fallback` reloads on the
   * fallback interval with NO server frame involved, so the trace has to
   * record the transition: without it a trace of steady 30-second reloads
   * cannot say whether the stream was up.
   *
   * AC1 names this path explicitly - "which SSE frame/reason (resync reason,
   * or fallback-interval poll) triggers it" - and the two are only
   * distinguishable when the stream's status is in the trace.
   */
  const lastStreamStatusRef = useRef(null);
  /**
   * The stream is DOWN from the moment it drops to `fallback` until it is
   * live again - and `connecting` is a retry state INSIDE that window, not
   * a way out of it: a fallback board keeps retrying in the background, and
   * every attempt puts the status back to `connecting`.
   *
   * Latched, because the poll that fires during such an attempt is still
   * the FALLBACK-INTERVAL poll - the board is polling because the stream
   * is not live - and labelling it by the status alone named it an
   * ordinary `poll`. Both intervals are 30 000 ms, so `intervalMs` did not
   * disambiguate it either: the trace could not answer AC1's question
   * ("resync reason, or fallback-interval poll?") for exactly the state it
   * was asked about. Measured on the running board: a `stream-status
   * status=fallback from=connecting` entry, then the 30 s poll recorded as
   * `poll cause=poll intervalMs=30000 streamStatus=connecting`.
   */
  const streamDownRef = useRef(false);
  const handleStreamStatus = useCallback((change = {}) => {
    const to = change?.to ?? null;
    const from = change?.from ?? null;
    // The latch is set and cleared by the STATUS, and a `connecting` inside
    // a fallback window leaves it set: the stream is still down.
    if (to === 'fallback') streamDownRef.current = true;
    else if (to === 'live') streamDownRef.current = false;
    // `connecting` is an internal retry state and a fallback board retries
    // forever: recording every retry would push the reload events out of
    // the bounded trace. Only the states the viewer can act on are kept,
    // and only when the state actually changed.
    if (to === 'connecting' || to === from) return;
    if (lastStreamStatusRef.current === to) return;
    lastStreamStatusRef.current = to;
    recordDiagnostic('stream-status', {
      status: to,
      from
    });
  }, [recordDiagnostic]);

  const streamEnabled = autoRefresh && !pauseAutoRefresh && enableStream;
  // The stream status has to be readable INSIDE the interval callback, not
  // only when the effect is set up: the stream can drop to `fallback`
  // between two polls, and the poll that fires after that has to be
  // labelled as the fallback poll.
  const streamStatusRef = useRef('idle');
  const { status: streamStatus } = useTaskChangeStream({
    enabled: streamEnabled,
    onTaskChange: handleTaskChange,
    onResync: handleResync,
    onStatusChange: handleStreamStatus
  });
  streamStatusRef.current = streamStatus;

  useEffect(() => {
    reloadTasks({ cause: 'initial' }).catch(() => {});
  }, [reloadTasks]);

  // While the stream is live the board does not poll: the stream is the fast
  // path. When it cannot be established the board falls back to slower
  // polling, and it keeps trying to reconnect in the background.
  const effectiveRefreshIntervalMs = streamStatus === 'live'
    ? null
    : streamStatus === 'fallback'
      ? STREAM_FALLBACK_REFRESH_INTERVAL_MS
      : refreshIntervalMs;

  useEffect(() => {
    if (!autoRefresh || pauseAutoRefresh) return undefined;

    function refreshVisibleTasks(cause, detail = {}) {
      if (document.visibilityState === 'hidden') return;
      reloadTasks({ suppressErrors: true, background: true, cause, detail }).catch(() => {});
    }

    const intervalId = effectiveRefreshIntervalMs === null
      ? null
      : window.setInterval(() => {
          // The fallback-interval poll is a DIFFERENT trigger from the
          // ordinary auto-refresh poll, and AC1 asks which one fired: when
          // the stream could not be established the board reloads on the
          // fallback interval with no server frame involved. The trace says
          // which interval drove the reload and what the stream was doing.
          const status = streamStatusRef.current;
          // The trigger is the FALLBACK poll whenever the stream is down,
          // including the window where a reconnect attempt is in flight -
          // that window is exactly when the board is polling instead of
          // streaming, so it is exactly when the label has to be right.
          const streamDown = streamDownRef.current || status === 'fallback';
          const cause = streamDown ? 'fallback-poll' : 'poll';
          refreshVisibleTasks(cause, {
            intervalMs: effectiveRefreshIntervalMs,
            streamStatus: status,
            streamDown
          });
        }, effectiveRefreshIntervalMs);
    // A window focus and a tab becoming visible are two different causes and
    // they are labelled as such: they are NOT the same event, and the trace
    // the viewer pastes has to say which one fired.
    const onWindowFocus = () => refreshVisibleTasks('window-focus');
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') return;
      refreshVisibleTasks('tab-visible');
    };
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      if (intervalId !== null) window.clearInterval(intervalId);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [autoRefresh, pauseAutoRefresh, effectiveRefreshIntervalMs, reloadTasks]);

  const createTask = useCallback((payload) => runMutation(() => createTaskRequest(payload)), [runMutation]);
  const updateTask = useCallback((id, patch) => runMutation(() => updateTaskRequest(id, patch)), [runMutation]);
  const archiveTask = useCallback((id) => runMutation(() => archiveTaskRequest(id)), [runMutation]);
  const createTaskComment = useCallback((id, payload) => runMutation(() => createTaskCommentRequest(id, payload)), [runMutation]);
  const refreshTask = useCallback(async (id) => {
    setError('');
    const listRequestAtStart = latestRequestRef.current;
    try {
      const task = await fetchTaskRequest(id);
      const key = String(id);
      detailsRef.current.set(key, task);
      markHydrated(key);
      setTasks((current) => {
        const existingIndex = current.findIndex((entry) => String(entry.id) === key);
        if (existingIndex === -1) return [...current, task];
        return current.map((entry, index) => {
          if (index !== existingIndex) return entry;
          // A list request that started after this detail read owns the fresh
          // card projection. Preserve all summary-owned fields so a slower,
          // older detail response cannot restore stale blocked/owner state.
          return latestRequestRef.current !== listRequestAtStart
            ? { ...entry, ...preserveSummaryFields(task, entry) }
            : { ...entry, ...task };
        });
      });
      return task;
    } catch (e) {
      setError(e.message);
      throw e;
    }
  }, [markHydrated]);

  return {
    tasks,
    error,
    isLoading,
    reloadTasks,
    createTask,
    updateTask,
    archiveTask,
    createTaskComment,
    refreshTask,
    streamStatus,
    // Ids whose detail has been fetched. A card may only open its editor
    // after the detail is hydrated - the summary row carries no
    // description, approvals or dependencies.
    hydratedTaskIds,
    // The last reload events, newest last, bounded to DIAGNOSTICS_LIMIT.
    // `diagnosticsText` is the copy/paste form for a bug report.
    diagnostics,
    diagnosticsText: formatDiagnostics(diagnostics),
    // The last reload: `{ cause, background, at }`. `background: true` means
    // the board caught itself up on its own, and the board must not disturb
    // what the viewer is reading when that happens.
    lastReload
  };
}
