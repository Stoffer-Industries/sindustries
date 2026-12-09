// Durable task-change cursor (task a3eaf271, AC2/AC3/AC4).
//
// The Tasks board polls the full task list every three seconds from every
// visible client. This module provides the shared notification artefact that
// replaces that poll: an append-only `TaskChangeEvent` table that every
// committed task mutation writes inside its own transaction.
//
// Why a table and not an in-process emitter: the production platform runs a
// canary deploy with two Fly instances live at once, and a mutation committed
// on instance A must reach a client connected to instance B. The table is the
// only artefact every instance already talks to, and it doubles as the
// catch-up source for a reconnecting client (`Last-Event-ID`).
//
// Why not LISTEN/NOTIFY: Neon pools through PgBouncer, which does not
// reliably deliver LISTEN/NOTIFY and needs a dedicated direct connection. It
// remains a possible latency optimisation *behind* this cursor.
//
// See docs/specs/tasks-sse-change-stream-tech-design.md.

import { prisma } from './prisma.js';
import { config } from '../config/index.ts';

export const CHANGE_KINDS = [
  'created',
  'updated',
  'archived',
  'comment',
  'approval',
  'attention_owner'
] as const;

/**
 * How often the retention sweep runs. The window is minutes wide, so a
 * minute between sweeps is well inside the retention budget and keeps the
 * write path free of a DELETE per tick.
 */
export const DEFAULT_PRUNE_INTERVAL_MS = 60_000;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

export type CursorRow = {
  seq: bigint;
  taskId: string;
  kind: string;
  actor: string | null;
  changedAt: Date;
};

/**
 * The subset of the Prisma transaction client this module needs. Kept
 * structural so the write helper can be called with any transaction client
 * (`prisma.$transaction(async (tx) => ...)`) and unit-tested with a stub.
 */
export type CursorWriter = {
  taskChangeEvent: {
    create(args: {
      data: { taskId: string; kind: string; actor?: string | null };
    }): Promise<{ seq: bigint }>;
  };
};

/**
 * Write exactly one cursor row. MUST be called with the transaction client
 * of the mutation it describes, so the cursor row and the mutation commit or
 * roll back together — a cursor row can never describe a change that was not
 * committed, and a committed change can never be missing from the cursor.
 */
export async function recordTaskChange(
  tx: CursorWriter,
  change: { taskId: string; kind: ChangeKind; actor?: string | null }
): Promise<void> {
  await tx.taskChangeEvent.create({
    data: {
      taskId: change.taskId,
      kind: change.kind,
      actor: change.actor ?? null
    }
  });
}

/** BigInt is not JSON-serialisable — the cursor always crosses the wire as a decimal string. */
export function serializeSeq(seq: bigint | number | string): string {
  return typeof seq === 'bigint' ? seq.toString() : String(seq);
}

/**
 * Parse a client-supplied cursor (`Last-Event-ID`). Returns null for anything
 * that is not a non-negative integer, so a malformed header degrades to "no
 * cursor" rather than to a bogus query bound.
 */
export function parseSeq(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

/**
 * The read side of the cursor, behind an interface so the tailer and the
 * route can be exercised without a database.
 */
export type ChangeSource = {
  /** Highest cursor value currently stored (0 when the table is empty). */
  currentCursor(): Promise<bigint>;
  /** Oldest cursor value still retained (0 when the table is empty). */
  oldestCursor(): Promise<bigint>;
  /** Timestamp of the oldest retained row (null when the table is empty). */
  oldestChangedAt(): Promise<Date | null>;
  /** Rows with `seq > after`, ascending, at most `limit` rows. */
  readAfter(after: bigint, limit: number): Promise<CursorRow[]>;
  /** Delete rows older than `before`, at most `limit` rows. Returns the count. */
  prune(before: Date, limit: number): Promise<number>;
};

export const prismaChangeSource: ChangeSource = {
  async currentCursor() {
    const row = await prisma.taskChangeEvent.findFirst({
      orderBy: { seq: 'desc' },
      select: { seq: true }
    });
    return row?.seq ?? 0n;
  },
  async oldestCursor() {
    const row = await prisma.taskChangeEvent.findFirst({
      orderBy: { seq: 'asc' },
      select: { seq: true }
    });
    return row?.seq ?? 0n;
  },
  async oldestChangedAt() {
    const row = await prisma.taskChangeEvent.findFirst({
      orderBy: { changedAt: 'asc' },
      select: { changedAt: true }
    });
    return row?.changedAt ?? null;
  },
  async readAfter(after: bigint, limit: number) {
    const rows = await prisma.taskChangeEvent.findMany({
      where: { seq: { gt: after } },
      orderBy: { seq: 'asc' },
      take: limit
    });
    return rows.map((row) => ({
      seq: row.seq,
      taskId: row.taskId,
      kind: row.kind,
      actor: row.actor,
      changedAt: row.changedAt
    }));
  },
  async prune(before: Date, limit: number) {
    // Bounded delete. `deleteMany` has no `take`, so a plain `deleteMany`
    // removes EVERY expired row in one unbounded statement - the contract
    // is "at most `limit` rows", so the doomed rows are selected first and
    // then deleted by key.
    const doomed = await prisma.taskChangeEvent.findMany({
      where: { changedAt: { lt: before } },
      orderBy: { seq: 'asc' },
      take: limit,
      select: { seq: true }
    });
    if (doomed.length === 0) return 0;
    const result = await prisma.taskChangeEvent.deleteMany({
      where: { seq: { in: doomed.map((row) => row.seq) } }
    });
    return result.count;
  }
};

export type ChangeListener = (rows: CursorRow[]) => void;
/**
 * Per-instance change hub: one tailer per API instance, fanning rows out to
 * the instance's local SSE connections.
 *
 * The hub never owns the cursor: the cursor lives in the database, so a
 * restarted instance resumes from the same shared position as every other
 * instance.
 */
export class ChangeHub {
  private readonly listeners = new Set<ChangeListener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private startPromise: Promise<void> | null = null;
  private lastSeen = 0n;
  private pruning = false;
  private lastPruneAt = 0;
  private consecutiveFailures = 0;
  private readonly pruneIntervalMs: number;

  constructor(
    private readonly source: ChangeSource,
    private readonly options: {
      tickMs: number;
      batchSize: number;
      retentionMs: number;
      /** Minimum milliseconds between two prune passes. */
      pruneIntervalMs?: number;
    }
  ) {
    this.pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  }

  subscribe(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Cursor the instance has already delivered. */
  get cursor(): bigint {
    return this.lastSeen;
  }

  /**
   * Start tailing. The tailer begins from the current maximum cursor: a
   * freshly started instance must not replay history into clients that were
   * never connected to it. A client that wants history asks for it explicitly
   * with `Last-Event-ID`, which is answered from the table, not from memory.
   *
   * Concurrent calls share ONE start. The guard used to straddle an `await`,
   * so two clients connecting in the same tick both passed it and the second
   * assignment orphaned the first interval - unreachable, never cleared, and
   * racing the second tailer on the shared cursor for the life of the
   * process.
   */
  async start(): Promise<void> {
    if (this.timer) return;
    if (!this.startPromise) {
      this.startPromise = this.startTailer().finally(() => {
        this.startPromise = null;
      });
    }
    return this.startPromise;
  }

  private async startTailer(): Promise<void> {
    this.lastSeen = await this.source.currentCursor();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.options.tickMs);
    // Never hold the process open for the tailer.
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** One tail pass: read new rows, fan them out, prune occasionally. */
  async tick(): Promise<void> {
    try {
      const rows = await this.source.readAfter(this.lastSeen, this.options.batchSize);
      if (rows.length > 0) {
        this.lastSeen = rows[rows.length - 1].seq;
        this.consecutiveFailures = 0;
        for (const listener of this.listeners) {
          try {
            listener(rows);
          } catch (error) {
            // A broken connection must not stop the fan-out for the others -
            // but it must not be silent either.
            console.warn('[change-cursor] change listener threw', {
              error: error instanceof Error ? error.message : String(error),
              cursor: this.lastSeen.toString()
            });
          }
        }
      }
      await this.maybePrune();
    } catch (error) {
      // A transient database error must not kill the tailer: the next tick
      // re-reads from the same cursor, so nothing is lost. It must not be
      // SILENT either - a tailer that dies permanently leaves every board
      // quietly stale, with nothing in the logs and nothing in the incident
      // queue.
      this.consecutiveFailures += 1;
      console.warn('[change-cursor] tailer tick failed', {
        error: error instanceof Error ? error.message : String(error),
        cursor: this.lastSeen.toString(),
        consecutiveFailures: this.consecutiveFailures
      });
    }
  }

  private async maybePrune(): Promise<void> {
    if (this.pruning) return;
    const now = Date.now();
    // Pruning used to run on EVERY tick - four DELETEs a second against the
    // hottest new table in the write path. It is a background chore, not
    // part of the tail.
    if (now - this.lastPruneAt < this.pruneIntervalMs) return;
    this.pruning = true;
    this.lastPruneAt = now;
    try {
      const cutoff = new Date(now - this.options.retentionMs);
      const oldest = await this.source.oldestChangedAt();
      // Nothing is expired while the oldest retained row is still inside the
      // retention window: skip the DELETE entirely.
      if (!oldest || oldest >= cutoff) return;
      await this.source.prune(cutoff, this.options.batchSize);
    } catch (error) {
      // Pruning is best-effort; an unbounded table is an operational problem,
      // not a correctness one - but it must be visible.
      console.warn('[change-cursor] prune failed', {
        error: error instanceof Error ? error.message : String(error),
        cursor: this.lastSeen.toString()
      });
    } finally {
      this.pruning = false;
    }
  }
}

/**
 * The process-wide change hub: one tailer per API instance, fanning cursor
 * rows out to that instance's SSE connections. Every instance tails the same
 * table, which is what makes the stream correct across instances (AC4).
 */
export const changeHub = new ChangeHub(prismaChangeSource, {
  tickMs: config.TASKS_API_SSE_TICK_MS,
  batchSize: config.TASKS_API_SSE_BATCH_SIZE,
  retentionMs: config.TASKS_API_SSE_RETENTION_MS
});
