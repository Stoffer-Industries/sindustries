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
const SUMMARY_OWNED_FIELDS = [
  'id', 'title', 'status', 'statusChangedAt', 'priority', 'dueAt',
  'completedAt', 'assignee', 'archivedAt', 'blocked', 'createdAt',
  'updatedAt', 'taskType', 'tags', 'dependencyBlocked',
  'attentionOwners', 'workflowGates'
];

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
  const [hydratedTaskIds, setHydratedTaskIds] = useState(() => new Set());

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

  const reloadTasks = useCallback(async ({ suppressErrors = false, background = false } = {}) => {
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
        setTasks(result.tasks.map(mergeRow));
      }
      setError('');
      if (!background) setIsLoading(false);
      return result;
    } catch (e) {
      if (latestRequestRef.current !== requestId) throw e;
      if (!suppressErrors) setError(e.message);
      if (!background) setIsLoading(false);
      throw e;
    }
  }, [filters, mergeRow]);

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
      await reloadTasks({ suppressErrors: true });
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
      reloadTasks({ suppressErrors: true, background: true }).catch(() => {});
      return;
    }
    refreshTasksByIds(taskIds, kinds).catch(() => {});
  }, [reloadTasks, refreshTasksByIds]);

  const handleResync = useCallback(() => {
    reloadTasks({ suppressErrors: true, background: true }).catch(() => {});
  }, [reloadTasks]);

  const streamEnabled = autoRefresh && !pauseAutoRefresh && enableStream;
  const { status: streamStatus } = useTaskChangeStream({
    enabled: streamEnabled,
    onTaskChange: handleTaskChange,
    onResync: handleResync
  });

  useEffect(() => {
    reloadTasks().catch(() => {});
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

    function refreshVisibleTasks() {
      if (document.visibilityState === 'hidden') return;
      reloadTasks({ suppressErrors: true, background: true }).catch(() => {});
    }

    const intervalId = effectiveRefreshIntervalMs === null
      ? null
      : window.setInterval(refreshVisibleTasks, effectiveRefreshIntervalMs);
    window.addEventListener('focus', refreshVisibleTasks);
    document.addEventListener('visibilitychange', refreshVisibleTasks);

    return () => {
      if (intervalId !== null) window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshVisibleTasks);
      document.removeEventListener('visibilitychange', refreshVisibleTasks);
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
    hydratedTaskIds
  };
}
