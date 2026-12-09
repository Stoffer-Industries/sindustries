// Cross-instance delivery for the task change stream (task a3eaf271, AC4/AC6).
//
// AC4 requires the fan-out to stay correct when the API runs more than one
// instance, and it explicitly rejects an in-process-only emitter as the
// production design. The platform deploys with a canary strategy, so two
// instances really are live at the same time in production.
//
// This test models exactly that: two API instances, each with its own tailer
// and its own database client, both reading the SAME durable cursor table.
// A mutation committed on instance A is delivered to a client connected to
// instance B.
//
// The negative claim matters as much as the positive one: instance B holds no
// reference to instance A and shares no memory with it. The only channel
// between the two instances is the cursor table, so a delivery to B is proof
// that the shared artefact - not an in-process emitter - carries the change.

import express from 'express';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ChangeHub, ChangeSource, CursorRow } from '../src/lib/changeCursor.ts';
import { createTaskStreamRouter } from '../src/routes/taskStream.ts';

type TableRow = {
  seq: bigint;
  taskId: string;
  kind: string;
  actor: string | null;
  changedAt: Date;
};

/**
 * The durable `TaskChangeEvent` table. One table, shared by every instance -
 * this is the artefact that makes cross-instance delivery work.
 */
function makeTable() {
  const rows: TableRow[] = [];
  let nextSeq = 1n;
  return {
    rows,
    /** Simulates a committed mutation: the write path appends the cursor row inside its own transaction. */
    append(taskId: string, kind = 'updated'): TableRow {
      const row: TableRow = {
        seq: nextSeq++,
        taskId,
        kind,
        actor: 'Rowan',
        changedAt: new Date('2026-12-09T02:00:00.000Z')
      };
      rows.push(row);
      return row;
    }
  };
}

/**
 * One instance's view of the shared table. Each instance gets its own source
 * object (its own database client), and every read is logged against that
 * instance, so a test can prove *which* instance read *which* rows.
 */
function makeInstanceSource(table: ReturnType<typeof makeTable>): ChangeSource & { reads: bigint[] } {
  const reads: bigint[] = [];
  return {
    reads,
    async currentCursor() {
      return table.rows.length ? table.rows[table.rows.length - 1].seq : 0n;
    },
    async oldestCursor() {
      return table.rows.length ? table.rows[0].seq : 0n;
    },
    async oldestChangedAt() {
      return table.rows.length ? table.rows[0].changedAt : null;
    },
    async readAfter(after: bigint, limit: number) {
      reads.push(after);
      return table.rows.filter((row) => row.seq > after).slice(0, limit) as CursorRow[];
    },
    async prune() {
      return 0;
    }
  };
}

function parseFrames(text: string): { event: string; id?: string; data: any }[] {
  // Only frames that arrived complete (terminated by a blank line) are parsed;
  // a partially received tail is ignored rather than throwing.
  const end = text.lastIndexOf('\n\n');
  if (end === -1) return [];
  const frames: { event: string; id?: string; data: any }[] = [];
  for (const block of text.slice(0, end).split('\n\n')) {
    if (!block.trim()) continue;
    const lines = block.split('\n');
    const idLine = lines.find((line) => line.startsWith('id: '));
    const eventLine = lines.find((line) => line.startsWith('event: '));
    const dataLine = lines.find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    frames.push({
      event: eventLine ? eventLine.slice('event: '.length) : 'message',
      id: idLine ? idLine.slice('id: '.length) : undefined,
      data: JSON.parse(dataLine.slice('data: '.length))
    });
  }
  return frames;
}

function frameReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let received = '';
  return {
    async pumpUntil(needle: string, deadlineMs = 5_000): Promise<string> {
      const deadline = Date.now() + deadlineMs;
      while (Date.now() < deadline && !received.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      return received;
    },
    text(): string {
      return received;
    }
  };
}

describe('task change stream across API instances (AC4)', () => {
  const servers: Server[] = [];
  const controllers: AbortController[] = [];

  afterEach(async () => {
    while (controllers.length) {
      const controller = controllers.pop();
      try {
        controller?.abort();
      } catch {
        // ignore
      }
    }
    while (servers.length) {
      const server = servers.pop();
      if (!server) continue;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startInstance(source: ChangeSource) {
    const hub = new ChangeHub(source, { tickMs: 10, batchSize: 100, retentionMs: 60_000 });
    const app = express();
    app.use('/api/v1', createTaskStreamRouter({ hub, source }));
    const server = app.listen(0);
    servers.push(server);
    await new Promise((resolve) => server.once('listening', resolve));
    const port = (server.address() as any).port;
    return { hub, port };
  }

  async function connect(port: number, headers: Record<string, string> = {}) {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/tasks/stream`, {
      headers,
      signal: controller.signal
    });
    expect(response.status).toBe(200);
    return frameReader(response);
  }

  it('delivers a mutation committed on one instance to a client connected to another instance', async () => {
    const table = makeTable();
    const sourceA = makeInstanceSource(table);
    const sourceB = makeInstanceSource(table);

    const instanceA = await startInstance(sourceA);
    const instanceB = await startInstance(sourceB);

    // The client is connected to instance B and nothing has changed yet.
    const client = await connect(instanceB.port);
    await client.pumpUntil('hello');
    expect(parseFrames(client.text())[0].event).toBe('hello');

    // Instance A commits a mutation: the task write and its cursor row commit
    // together, exactly as the write path does it inside its transaction.
    const row = table.append('task-on-a', 'updated');

    // Instance B knows nothing about that write - it can only learn about it
    // by reading the shared cursor table.
    await client.pumpUntil('task-change');

    const change = parseFrames(client.text()).find((frame) => frame.event === 'task-change');
    expect(change).toBeDefined();
    expect(change!.data.taskIds).toEqual(['task-on-a']);
    expect(change!.data.cursor).toBe(row.seq.toString());

    // The delivery went through the durable cursor: instance B's own reader
    // pulled the row from the shared table.
    expect(sourceB.reads.length).toBeGreaterThan(0);
    // And instance A's in-memory state was never shared with instance B -
    // they are separate objects with separate cursors.
    expect(sourceB).not.toBe(sourceA);
    expect(instanceB.hub).not.toBe(instanceA.hub);
  });

  it('catches up from the durable cursor after an instance restart instead of losing the window', async () => {
    const table = makeTable();
    const sourceBefore = makeInstanceSource(table);
    const sourceAfter = makeInstanceSource(table);

    const instanceBefore = await startInstance(sourceBefore);
    const client = await connect(instanceBefore.port);
    await client.pumpUntil('hello');

    const first = table.append('task-before-restart');
    await client.pumpUntil('task-change');
    const seen = parseFrames(client.text()).find((frame) => frame.event === 'task-change');
    expect(seen!.data.cursor).toBe(first.seq.toString());

    // The instance restarts: a new tailer over a new database client, the
    // same durable table.
    const instanceAfter = await startInstance(sourceAfter);

    // A mutation lands while the client is disconnected.
    const second = table.append('task-after-restart');

    // The client reconnects with the cursor it retained. The missed rows come
    // from the table, not from anything the previous instance held in memory.
    const reconnected = await connect(instanceAfter.port, { 'Last-Event-ID': first.seq.toString() });
    await reconnected.pumpUntil('task-change');

    const change = parseFrames(reconnected.text()).find((frame) => frame.event === 'task-change');
    expect(change).toBeDefined();
    expect(change!.data.taskIds).toEqual(['task-after-restart']);
    expect(change!.data.cursor).toBe(second.seq.toString());
    expect(sourceAfter.reads.length).toBeGreaterThan(0);
  });
});
