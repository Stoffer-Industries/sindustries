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

      const connection = new SseConnection({
        write: (chunk: string) => res.write(chunk),
        minIntervalMs: config.TASKS_API_SSE_MIN_INTERVAL_MS,
        maxIdsPerEvent: config.TASKS_API_SSE_MAX_IDS_PER_EVENT,
        maxPendingIds: config.TASKS_API_SSE_MAX_PENDING_IDS,
        lagGraceMs: config.TASKS_API_SSE_LAG_GRACE_MS
      });
      connections.add(connection);

      let cleanup = () => {};
      connection.onClose = () => {
        cleanup();
      };

      const unsubscribe = hub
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
      const lastEventId = parseSeq(req.headers['last-event-id']);
      if (lastEventId !== null) {
        const oldest = await source.oldestCursor();
        if (oldest > 0n && lastEventId + 1n < oldest) {
          connection.writeFrame('resync', {
            reason: 'cursor_expired',
            cursor: cursor.toString()
          });
        } else {
          const rows = await source.readAfter(lastEventId, config.TASKS_API_SSE_BATCH_SIZE);
          for (const row of rows) {
            connection.push({
              taskId: row.taskId,
              kind: row.kind,
              seq: row.seq,
              changedAt: row.changedAt
            });
          }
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
