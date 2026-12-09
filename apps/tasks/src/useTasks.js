import { useCallback, useEffect, useRef, useState } from 'react';
import { archiveTask as archiveTaskRequest, createTask as createTaskRequest, createTaskComment as createTaskCommentRequest, fetchTask as fetchTaskRequest, fetchTasks, updateTask as updateTaskRequest } from './tasksApi';
import { useTaskChangeStream } from './hooks/useTaskChangeStream';

const DEFAULT_REFRESH_INTERVAL_MS = 3000;
// Degraded path: the stream could not be established, so the board polls -
// but slower than the pre-stream cadence, because a degraded API should not
// be hammered by every visible board.
const STREAM_FALLBACK_REFRESH_INTERVAL_MS = 10000;
// Above this many changed ids a full list refresh is cheaper than the same
// number of detail calls.
const MAX_TARGETED_REFRESH = 50;
const TARGETED_REFRESH_CONCURRENCY = 4;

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

  const reloadTasks = useCallback(async ({ suppressErrors = false } = {}) => {
    const requestId = latestRequestRef.current + 1;
    latestRequestRef.current = requestId;
    setIsLoading(true);

    try {
      const nextTasks = await fetchTasks(filters);
      if (latestRequestRef.current !== requestId) return nextTasks;
      setTasks(nextTasks);
      setError('');
      setIsLoading(false);
      return nextTasks;
    } catch (e) {
      if (latestRequestRef.current !== requestId) throw e;
      if (!suppressErrors) setError(e.message);
      setIsLoading(false);
      throw e;
    }
  }, [filters]);

  const runMutation = useCallback(async (request) => {
    setError('');
    try {
      const result = await request();
      await reloadTasks({ suppressErrors: true });
      return result;
    } catch (e) {
      setError(e.message);
      throw e;
    }
  }, [reloadTasks]);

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
          byId.set(key, task);
          changed = true;
        }
        return changed ? [...byId.values()] : current;
      });
    }
  }, []);

  const handleTaskChange = useCallback((taskIds, kinds) => {
    if (!Array.isArray(taskIds) || taskIds.length === 0) return;
    // Hidden-tab suppression: no refresh while the tab is hidden.
    if (document.visibilityState === 'hidden') return;
    if (taskIds.length > MAX_TARGETED_REFRESH) {
      reloadTasks({ suppressErrors: true }).catch(() => {});
      return;
    }
    refreshTasksByIds(taskIds, kinds).catch(() => {});
  }, [reloadTasks, refreshTasksByIds]);

  const handleResync = useCallback(() => {
    reloadTasks({ suppressErrors: true }).catch(() => {});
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
      reloadTasks({ suppressErrors: true }).catch(() => {});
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
    try {
      const task = await fetchTaskRequest(id);
      setTasks((current) => {
        const existingIndex = current.findIndex((entry) => String(entry.id) === String(id));
        if (existingIndex === -1) return [...current, task];
        return current.map((entry, index) => (index === existingIndex ? task : entry));
      });
      return task;
    } catch (e) {
      setError(e.message);
      throw e;
    }
  }, []);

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
    streamStatus
  };
}
