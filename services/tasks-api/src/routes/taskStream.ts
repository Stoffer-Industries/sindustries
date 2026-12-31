// SSE change-stream endpoint (task a3eaf271, AC1/AC2/AC3/AC4).
//
// `GET /api/v1/tasks/stream` is mounted under the existing `/api/v1/tasks`
// router chain, so it is already behind `requireAuthenticatedUser` — the
// stream introduces no new credential and no new auth path.
//
// The endpoint is a notification channel, not a data channel: it emits
// "these task ids changed, here is the change kind and a cursor" and the
// client refreshes only the affected tasks.
//
// See docs/specs/tasks-sse-change-stream-tech-design.md.

import { Router } from 'express';
import { config } from '../config/index.ts';
import { SseConnection } from '../lib/sseConnection.ts';
import {
  ChangeHub,
  ChangeSource,
  changeHub,
  parseSeq,
  prismaChangeSource
} from '../lib/changeCursor.ts';

export type TaskStreamDeps = {
  hub: ChangeHub;
  source: ChangeSource;
};

export function createTaskStreamRouter(deps: TaskStreamDeps = { hub: changeHub, source: prismaChangeSource }) {
  const hub = deps.hub;
  const source = deps.source;
  const router = Router();
  const connections = new Set<SseConnection>();

  /**
   * Replay every row after `after`, in batches, until the durable cursor is
   * caught up.
   *
   * The read used to be a SINGLE bounded read: `readAfter` is `take: limit`,
   * so everything past the first batch was silently dropped - and because the
   * rows are ordered ascending, the dropped rows were the NEWEST ones. A
   * client that was offline for ten minutes while six hundred mutations
   * committed came back "caught up" to a stale point with no `resync` and no
   * error. The loop is the fix: the batch size is a page size, not a cutoff.
   */
  async function replayFrom(connection: SseConnection, after: bigint): Promise<bigint> {
    let cursor = after;
    for (;;) {
      const rows = await source.readAfter(cursor, config.TASKS_API_SSE_BATCH_SIZE);
      if (rows.length === 0) break;
      connection.deliver(
        rows.map((row) => ({
          taskId: row.taskId,
          kind: row.kind,
          seq: row.seq,
          changedAt: row.changedAt
        }))
      );
      const last = rows[rows.length - 1].seq;
      if (last > cursor) cursor = last;
      if (rows.length < config.TASKS_API_SSE_BATCH_SIZE) break;
    }
    return cursor;
  }

  router.get('/tasks/stream', async (req, res, next) => {
    // Bounded long-lived sockets: over the cap the client is told to back
    // off rather than the server accepting an unbounded number of streams.
    if (connections.size >= config.TASKS_API_SSE_MAX_CONNECTIONS) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({
        error: {
          code: 'SSE_CONNECTION_CAP',
          message: 'Too many concurrent task streams'
        }
      });
      return;
    }

    try {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      // `no-transform` + `X-Accel-Buffering: no` keep the in-container nginx
      // router from buffering frames (infra/cloud/platform/nginx.conf.template
      // also sets `proxy_buffering off;` on the tasks-api location).
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      // The client's resume cursor. It is parsed after the connection is
      // built, but the connection's resync log needs it, so it is declared
      // here and filled in below.
      let lastEventId: bigint | null = null;

      const connection = new SseConnection({
        write: (chunk: string) => res.write(chunk),
        minIntervalMs: config.TASKS_API_SSE_MIN_INTERVAL_MS,
        maxIdsPerEvent: config.TASKS_API_SSE_MAX_IDS_PER_EVENT,
        maxPendingIds: config.TASKS_API_SSE_MAX_PENDING_IDS,
        lagGraceMs: config.TASKS_API_SSE_LAG_GRACE_MS,
        // The connection gives up on an incremental catch-up in two ways the
        // route cannot see - the pending map overflows, or the socket stops
        // draining. Both tell the client to reload, so both have to be
        // logged HERE, in the same shape as the route's own resync log:
        // otherwise two of the four resync reasons exist only in the frame
        // the client sees and never in the server's own record of why
        // (task 19690ed8, tech design 1d).
        onResync: ({ reason, cursor }) => {
          console.warn('[tasks-api] task stream resync', {
            reason,
            cursor,
            lastEventId: lastEventId === null ? null : lastEventId.toString()
          });
        }
      });
      connections.add(connection);

      let cleanup = () => {};
      connection.onClose = () => {
        cleanup();
      };

      let unsubscribe = () => {};
      const heartbeat = setInterval(() => {
        connection.writeFrame('heartbeat', {
          cursor: connection.cursor.toString(),
          ts: Date.now()
        });
        connection.checkLag();
      }, config.TASKS_API_SSE_HEARTBEAT_MS);
      heartbeat.unref?.();

      cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        connections.delete(connection);
      };

      req.on('close', cleanup);
      res.on('close', cleanup);

      // `hello` is always the first frame: a client always learns the server's
      // current cursor, even when it has nothing to catch up on.
      const cursor = await source.currentCursor();
      connection.writeFrame('hello', {
        cursor: cursor.toString(),
        serverTime: new Date().toISOString()
      });

      // Catch-up path: the client resumes from the durable cursor. A cursor
      // older than the retention window cannot be replayed, so the client is
      // told to reload instead.
      lastEventId = parseSeq(req.headers['last-event-id']);
      let replayCursor = lastEventId;
      let resyncSent = false;
      const sendResync = (reason: string, cursorValue: bigint) => {
        if (resyncSent) return;
        resyncSent = true;
        // The client is told WHY it cannot catch up incrementally, but the
        // reason used to exist only in that one frame. Log it here as well:
        // the board's own trace and the server log can then be correlated by
        // cursor, which is what turns "the board jumped" into a cause
        // (task 19690ed8).
        console.warn('[tasks-api] task stream resync', {
          reason,
          cursor: cursorValue.toString(),
          lastEventId: lastEventId === null ? null : lastEventId.toString()
        });
        // The resync frame carries the server's current cursor as its SSE
        // id, so the client can RESET its resume point instead of
        // re-entering the same path on every reconnect.
        connection.writeFrame(
          'resync',
          { reason, cursor: cursorValue.toString() },
          cursorValue.toString()
        );
      };
      if (lastEventId !== null) {
        const oldest = await source.oldestCursor();
        if (oldest > 0n && lastEventId + 1n < oldest) {
          sendResync('cursor_expired', cursor);
          replayCursor = cursor;
        } else {
          // Snapshot the target BEFORE the replay: rows committed during the
          // replay are picked up by the gap-closing read below, while rows
          // that DISAPPEAR during the replay (pruned by the retention sweep)
          // are a real truncation and have to be reported.
          const target = await source.currentCursor();
          replayCursor = await replayFrom(connection, lastEventId);
          if (target > replayCursor) {
            sendResync('replay_truncated', target);
          }
        }
      }

      // The live subscription is registered AFTER the replay. The old order
      // (subscribe, then replay) let the two paths overlap: a row committed
      // between the subscribe and the replay read was delivered twice, and
      // the coalescing map let the older copy overwrite the newer kind/seq.
      // The connection's high-water mark drops the duplicate; the
      // gap-closing read below covers the window between the replay and this
      // subscribe.
      unsubscribe = hub
        ? hub.subscribe((rows) => {
            for (const row of rows) {
              connection.push({
                taskId: row.taskId,
                kind: row.kind,
                seq: row.seq,
                changedAt: row.changedAt
              });
            }
            connection.checkLag();
          })
        : () => {};

      if (lastEventId !== null) {
        // Close the gap between the replay and the live subscription: rows
        // committed while the replay was running are read once more from the
        // durable cursor.
        const gapTarget = await source.currentCursor();
        replayCursor = await replayFrom(connection, replayCursor);
        if (gapTarget > replayCursor) {
          sendResync('replay_truncated', gapTarget);
        }
      }

      if (hub) {
        await hub.start();
      }
    } catch (error) {
      next(error);
    }
  });

  return router;
}
