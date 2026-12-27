import { useEffect, useRef, useState } from 'react';
import { openTaskChangeStream } from '../tasksApi';

const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30000;

/**
 * Live task updates over Server-Sent Events (task a3eaf271).
 *
 * The stream is a *notification* channel, not a data channel: a `task-change`
 * frame says which task ids changed so the caller can refresh only those
 * tasks, and a `resync` frame says the client cannot catch up incrementally
 * and has to reload the full list.
 *
 * `fetch` + a streamed body is used instead of `EventSource` because the
 * bearer credential has to travel in the `Authorization` header - an
 * `EventSource` cannot send headers, and a token in the query string would
 * land in every access log.
 *
 * `status` is the contract with the caller:
 *   - `live`     the stream is connected and delivering frames
 *   - `connecting` a connection attempt is in flight
 *   - `fallback` the stream could not be established; the caller falls back to
 *                slower polling while this hook keeps retrying with backoff
 *   - `idle`     the stream is closed (disabled, or the tab is hidden)
 */
export function useTaskChangeStream({ enabled = true, onTaskChange, onResync }) {
  const [status, setStatus] = useState('idle');
  const lastEventIdRef = useRef(null);
  const handlersRef = useRef({ onTaskChange, onResync });
  handlersRef.current = { onTaskChange, onResync };

  useEffect(() => {
    if (!enabled) {
      setStatus('idle');
      return undefined;
    }

    let cancelled = false;
    let attempt = 0;
    let reconnectTimer = null;
    let controller = null;

    const clearReconnectTimer = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const scheduleReconnect = () => {
      if (cancelled) return;
      const delay = Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
      attempt += 1;
      clearReconnectTimer();
      reconnectTimer = window.setTimeout(connect, delay);
    };

    async function connect() {
      if (cancelled) return;
      controller = new AbortController();
      setStatus('connecting');
      try {
        await openTaskChangeStream({
          lastEventId: lastEventIdRef.current,
          signal: controller.signal,
          onFrame: (frame) => {
            if (frame?.id) lastEventIdRef.current = frame.id;
            if (frame?.event === 'hello') {
              attempt = 0;
              setStatus('live');
              return;
            }
            if (frame?.event === 'resync') {
              // The server names WHY it cannot catch up incrementally
              // (`cursor_expired`, `replay_truncated`, `pending_overflow`,
              // `lag_timeout`) and sends the cursor it wants the client to
              // resume from. Both used to be dropped on the floor here, so
              // the board could not answer "what triggered this reload?".
              handlersRef.current.onResync?.({
                reason: frame?.data?.reason ?? null,
                cursor: frame?.data?.cursor ?? null
              });
              return;
            }
            if (frame?.event === 'task-change') {
              const taskIds = Array.isArray(frame?.data?.taskIds) ? frame.data.taskIds : [];
              // The change kind travels with the ids: an ARCHIVED task has no
              // detail row any more, so the board has to be able to remove
              // it instead of trying to refresh a row that will 404.
              const kinds = Array.isArray(frame?.data?.kinds) ? frame.data.kinds : [];
              handlersRef.current.onTaskChange?.(taskIds, kinds);
            }
          }
        });
        if (cancelled) return;
        // The server closed the stream without an error. Treat it like a
        // failure and reconnect from the retained cursor.
        setStatus('fallback');
        scheduleReconnect();
      } catch {
        if (cancelled || controller.signal.aborted) return;
        setStatus('fallback');
        scheduleReconnect();
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        // Hidden tab: close the stream and issue no refresh. The retained
        // cursor lets the next connection catch up from the durable log.
        controller?.abort();
        setStatus('idle');
        return;
      }
      // Visible again: reconnect straight away with the retained cursor.
      clearReconnectTimer();
      attempt = 0;
      connect();
    };

    connect();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      clearReconnectTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      controller?.abort();
      controller = null;
    };
  }, [enabled]);

  return { status, lastEventId: lastEventIdRef.current };
}
