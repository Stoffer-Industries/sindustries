import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  approveItem,
  createItem,
  fetchPrincipal,
  getTodayStatus,
  listItems,
  publishItem,
  removeItem,
  unapproveItem,
  updateItem
} from '../contentSchedulerApi.js';
import {
  SCHEDULER_TIME_ZONE,
  buildCalendarDays,
  dayDropBlocked,
  getAucklandDayKey,
  groupItemsForCalendar,
  rescheduleIsoForDay
} from './contentSchedulerCalendar.js';
import { ACTOR, DROP_REFUSED_MESSAGE, defaultScheduledFor, fromDatetimeLocal } from './contentSchedulerConstants.js';

// Owns the data, drag/drop, and CRUD layer for ContentSchedulerTab.
// Extracted from ContentSchedulerTab.jsx during the 2026-W30 code-garden refactor
// (audit finding 2-A: extract `useContentScheduler` hook + sub-components).

// Background refresh cadence for the scheduler queue (task `f597a4a3`,
// "Reduce Tasks/Neon egress from full-thread polling", AC4). The poll was
// 10s; it is now 30s, which matches the cadence the approved tech design
// picked for the visible-board path and cuts the request rate of this tab
// by two thirds. The interval is UI-only: it never drives publishing.
export const SCHEDULER_POLL_INTERVAL_MS = 30_000;

/**
 * Authorization state of the Content Scheduler tab.
 *
 * - `pending`   the principal probe has not answered yet
 * - `authorized` the caller may load scheduler data
 * - `forbidden`  a verified but non-allowlisted subject (403) — no data
 * - `error`     authentication failed (401) or the token could not be
 *                obtained — fail closed, no data
 */
export const SCHEDULER_AUTH_STATE = {
  PENDING: 'pending',
  AUTHORIZED: 'authorized',
  FORBIDDEN: 'forbidden',
  ERROR: 'error'
};

/**
 * Is this error an authorization failure rather than a scheduler data
 * error? `AUTH_UNAVAILABLE` is the code the client raises when the token
 * could not be obtained at all — no fetch was performed — so it is a
 * fail-closed authentication error too (AC6).
 */
function isAuthFailure(err) {
  if (!err) return false;
  if (err.status === 401 || err.status === 403) return true;
  return (
    err.code === 'AUTH_UNAVAILABLE' ||
    err.code === 'AUTH_REQUIRED' ||
    err.code === 'AUTH_FORBIDDEN'
  );
}

export function useContentScheduler() {
  const [items, setItems] = useState(null);
  const [today, setToday] = useState(null);
  const [error, setError] = useState(null);
  const [authState, setAuthState] = useState(SCHEDULER_AUTH_STATE.PENDING);
  const [authMessage, setAuthMessage] = useState(null);
  const [principal, setPrincipal] = useState(null);
  const [body, setBody] = useState('');
  const [source, setSource] = useState('manual');
  const [scheduledFor, setScheduledFor] = useState(defaultScheduledFor());
  // Thread composer state (task 1016cbff PR B). The composer has two modes:
  // 'single' uses the existing `body` field; 'thread' uses an ordered
  // `threadParts` array of { body } entries (2..7). Switching kinds clears
  // the other surface so the operator cannot accidentally mix them.
  const [composerKind, setComposerKind] = useState('single');
  const [threadParts, setThreadParts] = useState([{ body: '' }, { body: '' }]);
  const [draggingItemId, setDraggingItemId] = useState(null);
  const [dragOverZone, setDragOverZone] = useState(null);
  const [dropError, setDropError] = useState(null); // { dayKey, message } | null

  const handleAuthFailure = useCallback((err) => {
    // Clear stale scheduler content on an auth failure: the previous
    // session's items must not stay on screen after the credential stops
    // being accepted (AC3 / AC6).
    setItems(null);
    setToday(null);
    setError(null);
    setAuthState(
      err?.status === 403
        ? SCHEDULER_AUTH_STATE.FORBIDDEN
        : SCHEDULER_AUTH_STATE.ERROR
    );
    setAuthMessage(err?.message ?? 'Not authorized');
  }, []);

  const reload = useCallback(async () => {
    try {
      const [list, status] = await Promise.all([listItems(), getTodayStatus()]);
      setItems(list ?? []);
      setToday(status);
      setError(null);
    } catch (err) {
      if (isAuthFailure(err)) {
        handleAuthFailure(err);
        return;
      }
      setError(err?.message ?? String(err));
    }
  }, [handleAuthFailure]);

  // The principal probe runs BEFORE any scheduler data is loaded. A
  // signed-in but non-allowlisted subject must never see scheduler data,
  // so the tab asks the API who it is first and only loads data when the
  // answer is 200 (AC3, AC4).
  const probePrincipal = useCallback(async () => {
    try {
      const resolved = await fetchPrincipal();
      setPrincipal(resolved ?? null);
      setAuthState(SCHEDULER_AUTH_STATE.AUTHORIZED);
      setAuthMessage(null);
      await reload();
    } catch (err) {
      if (isAuthFailure(err)) {
        handleAuthFailure(err);
        return;
      }
      setError(err?.message ?? String(err));
    }
  }, [reload, handleAuthFailure]);

  useEffect(() => {
    probePrincipal();
  }, [probePrincipal]);

  // Auth state mirrored into a ref so the polling effect does not have to
  // re-subscribe (and restart its interval) on every state change.
  const authStateRef = useRef(authState);
  useEffect(() => {
    authStateRef.current = authState;
  }, [authState]);

  // AC6: refresh the queue + today-status every 30s while the tab is
  // mounted so auto-posted items (driven by the worker's delayed job)
  // show up in the UI within one refresh cycle. The interval is UI-only;
  // it does not drive publishing.
  //
  // AC4 (task `f597a4a3`): hidden-tab suppression — no interval work
  // while the tab is hidden — plus an immediate refresh on `window.focus`
  // and on visibility restoration, so returning to the tab does not wait
  // for the next tick. This is the same shape the Tasks board uses.
  useEffect(() => {
    function refreshVisibleItems() {
      if (document.visibilityState === 'hidden') return;
      // A forbidden or failed authorization does not recover on its own:
      // stop polling so the tab does not keep hammering an endpoint it is
      // not allowed to read. The operator retries explicitly.
      if (authStateRef.current === SCHEDULER_AUTH_STATE.FORBIDDEN) return;
      if (authStateRef.current === SCHEDULER_AUTH_STATE.ERROR) return;
      reload();
    }

    const intervalId = window.setInterval(refreshVisibleItems, SCHEDULER_POLL_INTERVAL_MS);
    window.addEventListener('focus', refreshVisibleItems);
    document.addEventListener('visibilitychange', refreshVisibleItems);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshVisibleItems);
      document.removeEventListener('visibilitychange', refreshVisibleItems);
    };
  }, [reload]);

  const days = useMemo(() => buildCalendarDays(new Date(), SCHEDULER_TIME_ZONE), [items]); // eslint-disable-line react-hooks/exhaustive-deps
  const grouped = useMemo(() => groupItemsForCalendar(items, days, SCHEDULER_TIME_ZONE), [items, days]);

  const captureError = useCallback(async (fn) => {
    try {
      await fn();
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }, []);

  const handleCreate = useCallback(async () => {
    if (composerKind === 'thread') {
      // Validate client-side: the server enforces the same rules, but a
      // local check gives the operator feedback before a round-trip and
      // keeps the submit button disabled. Server still authoritatively
      // rejects on race conditions / edge cases.
      const trimmedParts = threadParts.map((p) => ({ body: p.body.trim() }));
      if (trimmedParts.length < 2 || trimmedParts.length > 7) {
        setError('Thread must have 2–7 parts');
        return;
      }
      if (trimmedParts.some((p) => p.body.length === 0)) {
        setError('Every thread part must be non-empty');
        return;
      }
      await captureError(async () => {
        await createItem({
          kind: 'thread',
          parts: trimmedParts,
          source,
          scheduledFor: fromDatetimeLocal(scheduledFor),
          actor: ACTOR
        });
        setThreadParts([{ body: '' }, { body: '' }]);
        setScheduledFor(defaultScheduledFor());
        await reload();
      });
      return;
    }
    if (!body.trim()) return;
    await captureError(async () => {
      await createItem({
        body: body.trim(),
        source,
        scheduledFor: fromDatetimeLocal(scheduledFor),
        actor: ACTOR
      });
      setBody('');
      setScheduledFor(defaultScheduledFor());
      await reload();
    });
  }, [composerKind, threadParts, body, source, scheduledFor, reload, captureError]);

  // Thread part composer helpers (task 1016cbff PR B). The composer keeps
  // 2..7 ordered parts; addPart / removePart clamp to those bounds.
  const addThreadPart = useCallback(() => {
    setThreadParts((parts) => (parts.length >= 7 ? parts : [...parts, { body: '' }]));
  }, []);
  const removeThreadPart = useCallback((index) => {
    setThreadParts((parts) => (parts.length <= 2 ? parts : parts.filter((_, i) => i !== index)));
  }, []);
  const moveThreadPart = useCallback((index, direction) => {
    setThreadParts((parts) => {
      const target = index + direction;
      if (target < 0 || target >= parts.length) return parts;
      const next = parts.slice();
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  }, []);
  const setThreadPartBody = useCallback((index, value) => {
    setThreadParts((parts) => parts.map((p, i) => (i === index ? { body: value } : p)));
  }, []);

  const handleApprove = useCallback((id) => captureError(async () => {
    await approveItem(id, ACTOR);
    await reload();
  }), [reload, captureError]);

  const handleUnapprove = useCallback((id) => captureError(async () => {
    await unapproveItem(id, ACTOR);
    await reload();
  }), [reload, captureError]);

  const handlePublish = useCallback((id) => captureError(async () => {
    await publishItem(id);
    await reload();
  }), [reload, captureError]);

  const handleRemove = useCallback((id) => captureError(async () => {
    await removeItem(id, ACTOR);
    await reload();
  }), [reload, captureError]);

  const handleSave = useCallback((id, patch) => captureError(async () => {
    await updateItem(id, patch, { actor: ACTOR });
    await reload();
  }), [reload, captureError]);

  // Save a thread's full part list as one aggregate PATCH (task 1016cbff
  // PR B). The server performs the delete+create replacement atomically
  // and clears approval if the item was approved. We mirror that on the
  // client: editing an approved thread always requires re-approval.
  const handleSaveThread = useCallback((id, parts) => captureError(async () => {
    const trimmed = parts.map((p) => ({ body: p.body.trim() }));
    if (trimmed.length < 2 || trimmed.length > 7) {
      setError('Thread must have 2–7 parts');
      return;
    }
    if (trimmed.some((p) => p.body.length === 0)) {
      setError('Every thread part must be non-empty');
      return;
    }
    await updateItem(id, { kind: 'thread', parts: trimmed }, { actor: ACTOR });
    await reload();
  }), [reload, captureError]);

  const handleDragStart = useCallback((id) => {
    setDraggingItemId(id);
    setDropError(null);
  }, []);

  const handleDayDragOver = useCallback(
    (e, dayKey) => {
      if (!draggingItemId) return;
      const item = (items ?? []).find((i) => i.id === draggingItemId);
      if (!item || item.status === 'published') return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      setDragOverZone(`day:${dayKey}`);
      const { blocked } = dayDropBlocked(grouped.publishedByDayKey, dayKey, draggingItemId);
      if (blocked) {
        setDropError({ dayKey, message: DROP_REFUSED_MESSAGE });
      } else if (dropError?.dayKey === dayKey) {
        setDropError(null);
      }
    },
    [draggingItemId, items, grouped.publishedByDayKey, dropError]
  );

  const handleDayDrop = useCallback(
    async (e, dayKey) => {
      e.preventDefault();
      setDragOverZone(null);
      const sourceId = e.dataTransfer.getData('text/plain') || draggingItemId;
      setDraggingItemId(null);
      if (!sourceId) return;
      const item = (items ?? []).find((i) => i.id === sourceId);
      if (!item || item.status === 'published') {
        setDropError(null);
        return;
      }
      const { blocked } = dayDropBlocked(grouped.publishedByDayKey, dayKey, sourceId);
      if (blocked) {
        setDropError({ dayKey, message: DROP_REFUSED_MESSAGE });
        return;
      }
      const currentDayKey = getAucklandDayKey(item.scheduledFor, SCHEDULER_TIME_ZONE);
      if (currentDayKey === dayKey) {
        // No-op drop on the same day; clear any stale error.
        setDropError(null);
        return;
      }
      const nextIso = rescheduleIsoForDay(item, dayKey, SCHEDULER_TIME_ZONE);
      if (!nextIso) {
        setError('Failed to compute new scheduled time.');
        return;
      }
      try {
        await updateItem(sourceId, { scheduledFor: nextIso }, { actor: ACTOR });
        setDropError(null);
        await reload();
      } catch (err) {
        setError(err?.message ?? String(err));
      }
    },
    [draggingItemId, items, grouped.publishedByDayKey, reload]
  );

  const handleUnscheduledDragOver = useCallback((e) => {
    if (!draggingItemId) return;
    const item = (items ?? []).find((i) => i.id === draggingItemId);
    if (!item || item.status === 'published') return;
    e.preventDefault();
    setDragOverZone('unscheduled');
  }, [draggingItemId, items]);

  const handleUnscheduledDrop = useCallback(
    async (e) => {
      e.preventDefault();
      setDragOverZone(null);
      const sourceId = e.dataTransfer.getData('text/plain') || draggingItemId;
      setDraggingItemId(null);
      if (!sourceId) return;
      const item = (items ?? []).find((i) => i.id === sourceId);
      if (!item || item.status === 'published') return;
      if (!item.scheduledFor) {
        // Already unscheduled — no-op.
        return;
      }
      try {
        await updateItem(sourceId, { scheduledFor: null }, { actor: ACTOR });
        await reload();
      } catch (err) {
        setError(err?.message ?? String(err));
      }
    },
    [draggingItemId, items, reload]
  );

  return {
    items,
    today,
    error,
    authState,
    authMessage,
    principal,
    body,
    source,
    scheduledFor,
    setBody,
    setSource,
    setScheduledFor,
    // Thread composer surface (task 1016cbff PR B).
    composerKind,
    setComposerKind,
    threadParts,
    addThreadPart,
    removeThreadPart,
    moveThreadPart,
    setThreadPartBody,
    days,
    grouped,
    reload,
    retryAuth: probePrincipal,
    handleCreate,
    handleApprove,
    handleUnapprove,
    handlePublish,
    handleRemove,
    handleSave,
    handleSaveThread,
    handleDragStart,
    handleDayDragOver,
    handleDayDrop,
    handleUnscheduledDragOver,
    handleUnscheduledDrop,
    dragOverZone,
    dropError
  };
}