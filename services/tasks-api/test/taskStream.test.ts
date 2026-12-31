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
    async oldestChangedAt() {
      return rows.length ? rows[0].changedAt : null;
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
    const resyncs: { reason: string; cursor: string }[] = [];
    const connection = new SseConnection({
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
      minIntervalMs: 500,
      maxIdsPerEvent: 200,
      maxPendingIds: 2,
      lagGraceMs: 10_000,
      onResync: (info) => resyncs.push(info)
    });

    connection.push({ taskId: 'task-a', kind: 'updated', seq: 1n });
    connection.push({ taskId: 'task-b', kind: 'updated', seq: 2n });
    connection.push({ taskId: 'task-c', kind: 'updated', seq: 3n });

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('resync');
    expect(frames[0].data.reason).toBe('pending_overflow');
    // The server's own half of the evidence: the reason and the cursor the
    // client was reset to. Without it, this reason exists only in the frame
    // the client happens to see (task 19690ed8, tech design 1d).
    expect(resyncs).toEqual([{ reason: 'pending_overflow', cursor: '0' }]);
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
      const resyncs: { reason: string; cursor: string }[] = [];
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
        onClose: (reason) => closed.push(reason),
        onResync: (info) => resyncs.push(info)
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
      // The server's own half of the evidence, for this reason too.
      expect(resyncs).toEqual([{ reason: 'lag_timeout', cursor: '0' }]);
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
    // The server's own record of WHY it asked the client to reload: the
    // reason and the cursor, so the board's trace and the server log can be
    // correlated (task 19690ed8, tech design 1d).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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
    // The resync frame carries the server's current cursor as its SSE id,
    // so the client can reset its resume point instead of re-entering the
    // expiry path on every reconnect.
    expect(resync!.id).toBe('100');

    // ... and the log line carries the reason and the cursor, so the two
    // sides can be tied together by the cursor alone.
    const logLine = warn.mock.calls.find((call) => call[0] === '[tasks-api] task stream resync');
    expect(logLine).toBeDefined();
    expect(logLine![1]).toMatchObject({ reason: 'cursor_expired', cursor: '100' });
    warn.mockRestore();
  });
});

/** Tolerant frame parser: skips blocks that are not complete yet. */
function parseFramesTolerant(text: string): { event: string; data: any; id?: string }[] {
  const frames: { event: string; data: any; id?: string }[] = [];
  for (const block of text.split('\n\n')) {
    if (!block.trim()) continue;
    const lines = block.split('\n');
    const idLine = lines.find((line) => line.startsWith('id: '));
    const eventLine = lines.find((line) => line.startsWith('event: '));
    const dataLine = lines.find((line) => line.startsWith('data: '));
    if (!eventLine || !dataLine) continue;
    let data: any = null;
    try {
      data = JSON.parse(dataLine.slice('data: '.length));
    } catch {
      continue;
    }
    frames.push({
      event: eventLine.slice('event: '.length),
      id: idLine ? idLine.slice('id: '.length) : undefined,
      data
    });
  }
  return frames;
}

describe('catch-up replay', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop();
      if (!server) continue;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function readStream(
    source: ChangeSource,
    hub: ChangeHub,
    lastEventId: string | null,
    isComplete: (frames: { event: string; data: any; id?: string }[]) => boolean,
    timeoutMs = 5_000
  ): Promise<{ event: string; data: any; id?: string }[]> {
    const app = express();
    app.use('/api/v1', createTaskStreamRouter({ hub, source }));

    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as any).port;

    const controller = new AbortController();
    const headers: Record<string, string> = {};
    if (lastEventId !== null) headers['Last-Event-ID'] = lastEventId;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/tasks/stream`, {
      headers,
      signal: controller.signal
    });

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isComplete(parseFramesTolerant(received))) break;
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    controller.abort();
    hub.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return parseFramesTolerant(received);
  }

  it('delivers every missed row when the backlog is larger than one batch', async () => {
    // The batch size is a PAGE size, not a cutoff: a client that was
    // offline while more than one batch of mutations committed used to
    // receive only the OLDEST batch - the newest rows were dropped with no
    // `resync` and no error, and the client looked caught up to a stale
    // point.
    const rows = Array.from({ length: 1200 }, (_, index) =>
      makeRow(BigInt(index + 1), `task-${index + 1}`)
    );
    const source = makeSource(rows);
    const hub = new ChangeHub(source, { tickMs: 10_000, batchSize: 100, retentionMs: 60_000 });

    const countDelivered = (frames: { event: string; data: any }[]) =>
      frames
        .filter((frame) => frame.event === 'task-change')
        .reduce((total, frame) => total + frame.data.taskIds.length, 0);

    const frames = await readStream(source, hub, '0', (parsed) => countDelivered(parsed) >= 1200);

    expect(countDelivered(frames)).toBe(1200);
    const ids = frames
      .filter((frame) => frame.event === 'task-change')
      .flatMap((frame) => frame.data.taskIds);
    expect(new Set(ids).size).toBe(1200);
    // No row is delivered twice, and nothing was silently dropped.
    expect(frames.some((frame) => frame.event === 'resync')).toBe(false);
  });

  it('reports a resync when the backlog cannot be replayed in full', async () => {
    const base = makeSource([makeRow(10n, 'task-a')]);
    // The table reports a cursor far beyond the rows that can still be
    // read: the retention sweep pruned rows underneath the replay.
    const source: ChangeSource = {
      ...base,
      async currentCursor() {
        return 99n;
      }
    };
    const hub = new ChangeHub(source, { tickMs: 10_000, batchSize: 100, retentionMs: 60_000 });

    const frames = await readStream(source, hub, '10', (parsed) =>
      parsed.some((frame) => frame.event === 'resync')
    );

    const resync = frames.find((frame) => frame.event === 'resync');
    expect(resync).toBeDefined();
    expect(resync!.data.reason).toBe('replay_truncated');
    expect(resync!.id).toBe('99');
  });
});

describe('ChangeHub', () => {
  it('starts a single tailer when start() is called concurrently', async () => {
    const source = makeSource([]);
    const hub = new ChangeHub(source, { tickMs: 10_000, batchSize: 100, retentionMs: 60_000 });
    const spy = vi.spyOn(globalThis, 'setInterval');

    // Two clients connecting in the same tick used to both pass the
    // `if (this.timer) return` guard (it straddled an await), and the
    // second assignment orphaned the first interval: unreachable, never
    // cleared, and racing the second tailer on the shared cursor.
    await Promise.all([hub.start(), hub.start(), hub.start()]);

    const timerCalls = spy.mock.calls.filter((call) => call[1] === 10_000).length;
    expect(timerCalls).toBe(1);
    hub.stop();
    spy.mockRestore();
  });

  it('prunes at most once per prune interval instead of on every tick', async () => {
    let pruneCalls = 0;
    const base = makeSource([makeRow(1n, 'task-a')]);
    const source: ChangeSource = {
      ...base,
      async oldestChangedAt() {
        // Older than the retention window: there is something to prune.
        return new Date(Date.now() - 120_000);
      },
      async prune() {
        pruneCalls += 1;
        return 0;
      }
    };
    const hub = new ChangeHub(source, {
      tickMs: 10_000,
      batchSize: 100,
      retentionMs: 60_000,
      pruneIntervalMs: 60_000
    });

    await hub.tick();
    await hub.tick();
    await hub.tick();

    expect(pruneCalls).toBe(1);
  });

  it('skips the prune while the oldest retained row is still inside the window', async () => {
    let pruneCalls = 0;
    const base = makeSource([makeRow(1n, 'task-a')]);
    const source: ChangeSource = {
      ...base,
      async oldestChangedAt() {
        return new Date();
      },
      async prune() {
        pruneCalls += 1;
        return 0;
      }
    };
    const hub = new ChangeHub(source, {
      tickMs: 10_000,
      batchSize: 100,
      retentionMs: 60_000,
      pruneIntervalMs: 0
    });

    await hub.tick();

    expect(pruneCalls).toBe(0);
  });
});

describe('SseConnection delivery', () => {
  function makeConnection(chunks: string[], maxIdsPerEvent = 200) {
    return new SseConnection({
      write: (chunk) => {
        chunks.push(chunk);
        return true;
      },
      minIntervalMs: 500,
      maxIdsPerEvent,
      maxPendingIds: 500,
      lagGraceMs: 10_000
    });
  }

  it('keeps the newer kind when an older row for the same task arrives late', () => {
    const chunks: string[] = [];
    const connection = makeConnection(chunks);

    connection.push({ taskId: 'task-a', kind: 'updated', seq: 5n });
    // The live tailer and the replay can deliver the same task out of
    // order: the older row must not overwrite the newer kind/seq.
    connection.push({ taskId: 'task-a', kind: 'comment', seq: 3n });
    connection.flush();

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(1);
    expect(frames[0].data.kinds).toEqual(['updated']);
    expect(frames[0].data.cursor).toBe('5');
  });

  it('never delivers the same row twice when the replay and the tailer overlap', () => {
    const chunks: string[] = [];
    const connection = makeConnection(chunks);

    connection.deliver([{ taskId: 'task-a', kind: 'updated', seq: 7n }]);
    connection.push({ taskId: 'task-a', kind: 'updated', seq: 7n });
    connection.flush();

    const frames = parseFrames(chunks);
    expect(frames.filter((frame) => frame.event === 'task-change')).toHaveLength(1);
  });

  it('resets changedAt for each frame slice', () => {
    const chunks: string[] = [];
    const connection = makeConnection(chunks, 1);

    connection.push({
      taskId: 'task-a',
      kind: 'updated',
      seq: 1n,
      changedAt: new Date('2026-12-09T01:00:00.000Z')
    });
    connection.push({
      taskId: 'task-b',
      kind: 'updated',
      seq: 2n,
      changedAt: new Date('2026-12-09T02:00:00.000Z')
    });
    connection.flush();

    const frames = parseFrames(chunks);
    expect(frames).toHaveLength(2);
    expect(frames[0].data.changedAt).toBe('2026-12-09T01:00:00.000Z');
    expect(frames[1].data.changedAt).toBe('2026-12-09T02:00:00.000Z');
  });
});
