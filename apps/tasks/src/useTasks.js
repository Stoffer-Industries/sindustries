import { useCallback, useEffect, useRef, useState } from 'react';
import { archiveTask as archiveTaskRequest, createTask as createTaskRequest, createTaskComment as createTaskCommentRequest, fetchTask as fetchTaskRequest, fetchTasks, updateTask as updateTaskRequest } from './tasksApi';

// The board polls the list endpoint, and the list endpoint ships every task's
// comment thread on every row. At 3s that was ~28,800 full list reads a day
// per open tab — measured at ~690 MB/day of egress out of Neon project
// `sindustries`, which is what pushed the free tier past its 5 GB/project
// allowance on 2026-12-08. 15s keeps the board feeling live (agents' task
// states still land within one cycle) at a fifth of the egress.
//
// The structural fix is not here: `GET /api/v1/tasks` should not carry
// comments and approvals on every list row. See the open egress work item.
const DEFAULT_REFRESH_INTERVAL_MS = 15000;

export function useTasks(filters, options = {}) {
  const {
    autoRefresh = true,
    pauseAutoRefresh = false,
    refreshIntervalMs = DEFAULT_REFRESH_INTERVAL_MS
  } = options;

  const [tasks, setTasks] = useState([]);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const latestRequestRef = useRef(0);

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

  useEffect(() => {
    reloadTasks().catch(() => {});
  }, [reloadTasks]);

  useEffect(() => {
    if (!autoRefresh || pauseAutoRefresh) return undefined;

    function refreshVisibleTasks() {
      if (document.visibilityState === 'hidden') return;
      reloadTasks({ suppressErrors: true }).catch(() => {});
    }

    const intervalId = window.setInterval(refreshVisibleTasks, refreshIntervalMs);
    window.addEventListener('focus', refreshVisibleTasks);
    document.addEventListener('visibilitychange', refreshVisibleTasks);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshVisibleTasks);
      document.removeEventListener('visibilitychange', refreshVisibleTasks);
    };
  }, [autoRefresh, pauseAutoRefresh, refreshIntervalMs, reloadTasks]);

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
    refreshTask
  };
}
