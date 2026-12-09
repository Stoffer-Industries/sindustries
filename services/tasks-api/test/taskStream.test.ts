import express from 'express';
import type { Server } from 'node:http';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { ChangeHub, ChangeSource, CursorRow } from '../src/lib/changeCursor.ts';
import { SseConnection } from '../src/lib/sseConnection.ts';
import { createTaskStreamRouter } from '../src/routes/taskStream.ts';

function makeRow(seq: bigint, taskId: string, kind = 'updated'): CursorRow {
  return {
    seq,
    taskId,
    kind,
    actor: 'Rowan',
    changedAt: new Date('2026-12-09T01:12:54.980Z')
  };
}

function makeSource(rows: CursorRow[]): ChangeSource & { rows: CursorRow[] } {
  return {
    rows,
    async currentCursor() {
      return rows.length ? rows[rows.length - 1].seq : 0n;
    },
    async oldestCursor() {
      return rows.length ? rows[0].seq : 0n;
    },
    async readAfter(after: bigint, limit: number) {
      return rows.filter((row) => row.seq > after).slice(0, limit);
    },
    async prune() {
      return 0;
    }
  };
}

function parseFrames(chunks: string[]): { event: string; data: any; id?: string }[] {
  const text = chunks.join('');
  return text
    .split('\n\n')
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const lines = block.split('\n');
      const idLine = lines.find((line) => line.startsWith('id: '));
      const eventLine = lines.find((line) => line.startsWith('event: '));
      const dataLine = lines.find((line) => line.startsWith('data: '));
      return {
        event: eventLine ? eventLine.slice('event: '.length) : 'message',
        id: idLine ? idLine.slice('id: '.length) : undefined,
        data: dataLine ? JSON.parse(dataLine.slice('data: '.length)) : null
      };
    });
}

describe('SseConnection', () => {
  it('coalesces repeated writes to one task into a single frame', () => {
    const chunks: string[] = [];
    const connection = new SseConnection({
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
      minIntervalMs: 500,
      maxIdsPerEvent: 200,
      maxPendingIds: 500,
      lagGraceMs: 10_000
    });

    connection.push({ taskId: 'task-a', kind: 'updated', seq: 1n });
    connection.push({ taskId: 'task-a', kind: 'comment', seq: 2n });
    connection.flush();

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('task-change');
    expect(frames[0].data.taskIds).toEqual(['task-a']);
    expect(frames[0].data.cursor).toBe('2');
  });

  it('emits a resync instead of growing without bound when the pending map overflows', () => {
    const chunks: string[] = [];
    const connection = new SseConnection({
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
      minIntervalMs: 500,
      maxIdsPerEvent: 200,
      maxPendingIds: 2,
      lagGraceMs: 10_000
    });

    connection.push({ taskId: 'task-a', kind: 'updated', seq: 1n });
    connection.push({ taskId: 'task-b', kind: 'updated', seq: 2n });
    connection.push({ taskId: 'task-c', kind: 'updated', seq: 3n });

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('resync');
    expect(frames[0].data.reason).toBe('pending_overflow');
  });

  it('splits a frame that carries more ids than the per-frame limit', () => {
    const chunks: string[] = [];
    const connection = new SseConnection({
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
      minIntervalMs: 500,
      maxIdsPerEvent: 2,
      maxPendingIds: 500,
      lagGraceMs: 10_000
    });

    connection.push({ taskId: 'task-a', kind: 'updated', seq: 1n });
    connection.push({ taskId: 'task-b', kind: 'updated', seq: 2n });
    connection.push({ taskId: 'task-c', kind: 'updated', seq: 3n });
    connection.flush();

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(2);
    expect(frames[0].data.taskIds).toEqual(['task-a', 'task-b']);
    expect(frames[1].data.taskIds).toEqual(['task-c']);
    expect(frames[1].id).toBe('3');
  });

  it('closes a lagging connection after the grace window', () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const chunks: string[] = [];
      const closed: string[] = [];
      const connection = new SseConnection({
        write: (chunk) => {
          chunks.push(chunk);
          return false;
        },
        minIntervalMs: 500,
        maxIdsPerEvent: 200,
        maxPendingIds: 500,
        lagGraceMs: 10_000,
        now: () => now,
        onClose: (reason) => closed.push(reason)
      });

      connection.writeFrame('hello', { cursor: '1' });
      expect(connection.isClosed).toBe(false);

      now += 10_000;
      connection.checkLag();

      expect(connection.isClosed).toBe(true);
      expect(closed).toEqual(['lag_timeout']);
      const frames = parseFrames(chunks);
      const resync = frames.find((frame) => frame.event === 'resync');
      expect(resync).toBeDefined();
      expect(resync!.data.reason).toBe('lag_timeout');
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits at most one frame per throttle window (AC2 delivery limit)', () => {
    vi.useFakeTimers();
    try {
      const chunks: string[] = [];
      const connection = new SseConnection({
        write: (chunk) => {
          chunks.push(chunk);
          return true;
        },
        minIntervalMs: 500,
        maxIdsPerEvent: 200,
        maxPendingIds: 500,
        lagGraceMs: 10_000
      });

      // Two changes inside one window are coalesced into a single frame.
      connection.push({ taskId: 'task-a', kind: 'updated', seq: 1n });
      connection.push({ taskId: 'task-b', kind: 'updated', seq: 2n });

      vi.advanceTimersByTime(499);
      expect(parseFrames(chunks)).toHaveLength(0);

      vi.advanceTimersByTime(1);
      const first = parseFrames(chunks);
      expect(first).toHaveLength(1);
      expect(first[0].data.taskIds).toEqual(['task-a', 'task-b']);

      // A change inside the next window is held back until that window ends:
      // the connection never emits a second frame early.
      connection.push({ taskId: 'task-c', kind: 'updated', seq: 3n });
      vi.advanceTimersByTime(499);
      expect(parseFrames(chunks)).toHaveLength(1);

      vi.advanceTimersByTime(1);
      const second = parseFrames(chunks);
      expect(second).toHaveLength(2);
      expect(second[1].data.taskIds).toEqual(['task-c']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GET /api/v1/tasks/stream', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop();
      if (!server) continue;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('requires authentication', async () => {
    const response = await request(createApp({ checkDatabase: async () => {} })).get('/api/v1/tasks/stream');
    expect(response.status).toBe(401);
  });

  it('greets an authenticated client with the current cursor and replays the missed rows', async () => {
    const source = makeSource([makeRow(10n, 'task-a'), makeRow(11n, 'task-b')]);
    const hub = new ChangeHub(source, { tickMs: 10_000, batchSize: 100, retentionMs: 60_000 });
    const app = express();
    app.use('/api/v1', createTaskStreamRouter({ hub, source }));

    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as any).port;

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/tasks/stream`, {
      headers: { 'Last-Event-ID': '10' },
      signal: controller.signal
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('cache-control')).toContain('no-transform');
    expect(response.headers.get('x-accel-buffering')).toBe('no');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !received.includes('task-change')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    controller.abort();
    hub.stop();

    const frames = parseFrames([received]);
    expect(frames[0].event).toBe('hello');
    expect(frames[0].data.cursor).toBe('11');
    const change = frames.find((frame) => frame.event === 'task-change');
    expect(change).toBeDefined();
    expect(change!.data.taskIds).toEqual(['task-b']);
    expect(change!.data.cursor).toBe('11');
  });

  it('answers an expired cursor with a resync instead of a replay', async () => {
    const source = makeSource([makeRow(100n, 'task-a')]);
    const hub = new ChangeHub(source, { tickMs: 10_000, batchSize: 100, retentionMs: 60_000 });
    const app = express();
    app.use('/api/v1', createTaskStreamRouter({ hub, source }));

    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as any).port;

    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/tasks/stream`, {
      headers: { 'Last-Event-ID': '5' },
      signal: controller.signal
    });

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !received.includes('resync')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    controller.abort();
    hub.stop();

    const frames = parseFrames([received]);
    const resync = frames.find((frame) => frame.event === 'resync');
    expect(resync).toBeDefined();
    expect(resync!.data.reason).toBe('cursor_expired');
  });
});
