// Per-connection SSE state machine (task a3eaf271, AC2).
//
// Every limit here is per connection, applied to the fan-out from the
// per-instance tailer:
//
//   - coalescing: ten writes to one task inside one window produce ONE frame
//     that lists that task once;
//   - delivery limit: at most one frame per `minIntervalMs`;
//   - bounded queue: the pending map is capped; overflow emits `resync`
//     instead of growing without bound;
//   - backpressure: a socket that stops draining is marked lagging, and if it
//     stays lagging past the grace window the server closes it with `resync`
//     rather than queueing more work in memory.
//
// The client reconnects with `Last-Event-ID` and catches up from the durable
// cursor, so a slow client costs bounded memory, never unbounded memory.
//
// See docs/specs/tasks-sse-change-stream-tech-design.md.

export type SseEventName = 'hello' | 'task-change' | 'resync' | 'heartbeat';

export type SseConnectionOptions = {
  /** Writes a raw SSE chunk. Returns false when the socket is backpressured. */
  write: (chunk: string) => boolean;
  /** Minimum milliseconds between two emitted frames. */
  minIntervalMs: number;
  /** Maximum task ids carried by a single `task-change` frame. */
  maxIdsPerEvent: number;
  /** Maximum distinct task ids buffered before the connection is resynced. */
  maxPendingIds: number;
  /** How long a connection may stay lagging before it is closed. */
  lagGraceMs: number;
  now?: () => number;
  onClose?: (reason: string) => void;
  /**
   * Called when the connection gives up on an incremental catch-up and
   * tells the client to reload instead. The reason and the cursor are the
   * client's half of the evidence; the server logs its own half (task
   * 19690ed8, tech design 1d) so a board that "refreshed randomly" can be
   * explained from BOTH sides instead of from one.
   */
  onResync?: (info: { reason: string; cursor: string }) => void;
};

export type SseChange = {
  taskId: string;
  kind: string;
  seq: bigint;
  changedAt?: Date;
};

export function formatSseFrame(event: SseEventName, data: unknown, id?: string): string {
  const payload = JSON.stringify(data);
  const idLine = id === undefined ? '' : `id: ${id}\n`;
  return `${idLine}event: ${event}\ndata: ${payload}\n\n`;
}

export class SseConnection {
  private readonly pending = new Map<string, { kind: string; seq: bigint; changedAt?: Date }>();
  private lastSeq = 0n;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private laggingSince: number | null = null;
  private closed = false;
  /** Called when the connection closes, with the close reason. */
  onClose: ((reason: string) => void) | undefined;

  constructor(private readonly options: SseConnectionOptions) {
    this.onClose = options.onClose;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get cursor(): bigint {
    return this.lastSeq;
  }

  /** Buffer a change. Coalesces by task id; overflow resyncs. */
  push(change: SseChange): void {
    if (this.closed) return;
    // The catch-up replay and the live tailer can both deliver the same row.
    // The connection keeps a high-water mark, so a row the client has
    // already seen is never delivered twice.
    if (change.seq <= this.lastSeq) return;
    const existing = this.pending.get(change.taskId);
    if (existing) {
      // Only a NEWER row may replace the coalesced entry. The live tailer
      // and the replay can deliver the same task out of order, and the
      // older row must not overwrite the newer kind/seq.
      if (change.seq > existing.seq) {
        existing.kind = change.kind;
        existing.seq = change.seq;
        existing.changedAt = change.changedAt ?? existing.changedAt;
      }
    } else {
      if (this.pending.size >= this.options.maxPendingIds) {
        // Bounded queue: drop everything and tell the client to reload.
        this.pending.clear();
        this.writeFrame(
          'resync',
          { reason: 'pending_overflow' },
          this.lastSeq.toString()
        );
        this.options.onResync?.({
          reason: 'pending_overflow',
          cursor: this.lastSeq.toString()
        });
        return;
      }
      this.pending.set(change.taskId, {
        kind: change.kind,
        seq: change.seq,
        changedAt: change.changedAt
      });
    }
    this.scheduleFlush();
  }

  /**
   * Deliver an ordered batch of changes immediately, bypassing the
   * coalescing map. The catch-up replay uses this: a replay can carry more
   * ids than the bounded pending map allows, and it must not be coalesced
   * with live rows.
   *
   * Rows at or below the connection's high-water mark are skipped, so the
   * replay and the live tailer cannot deliver the same row twice.
   */
  deliver(rows: SseChange[]): void {
    if (this.closed) return;
    const fresh = rows.filter((row) => row.seq > this.lastSeq);
    if (fresh.length === 0) return;
    for (let index = 0; index < fresh.length; index += this.options.maxIdsPerEvent) {
      const slice = fresh.slice(index, index + this.options.maxIdsPerEvent);
      const ids: string[] = [];
      const kinds: string[] = [];
      let frameCursor = this.lastSeq;
      let changedAt: Date | undefined;
      for (const row of slice) {
        ids.push(row.taskId);
        kinds.push(row.kind);
        if (row.seq > frameCursor) frameCursor = row.seq;
        if (row.changedAt && (!changedAt || row.changedAt > changedAt)) {
          changedAt = row.changedAt;
        }
      }
      this.lastSeq = frameCursor;
      this.writeFrame(
        'task-change',
        {
          cursor: frameCursor.toString(),
          taskIds: ids,
          kinds,
          changedAt: (changedAt ?? new Date()).toISOString()
        },
        frameCursor.toString()
      );
    }
  }

  /** Emit an out-of-band frame (hello, resync, heartbeat). */
  writeFrame(event: SseEventName, data: Record<string, unknown>, id?: string): void {
    if (this.closed) return;
    const chunk = formatSseFrame(event, data, id);
    const ok = this.options.write(chunk);
    const now = this.options.now ? this.options.now() : Date.now();
    if (!ok) {
      if (this.laggingSince === null) this.laggingSince = now;
    } else {
      this.laggingSince = null;
    }
  }

  /** Close the connection. `reason` is reported to the client as a `resync`. */
  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending.clear();
    this.onClose?.(reason);
  }

  /**
   * Called on every tick. Closes a connection that has been lagging longer
   * than the grace window (bounded memory for slow clients).
   */
  checkLag(): void {
    if (this.closed || this.laggingSince === null) return;
    const now = this.options.now ? this.options.now() : Date.now();
    if (now - this.laggingSince >= this.options.lagGraceMs) {
      this.writeFrame('resync', { reason: 'lag_timeout' }, this.lastSeq.toString());
      this.options.onResync?.({
        reason: 'lag_timeout',
        cursor: this.lastSeq.toString()
      });
      this.close('lag_timeout');
    }
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.options.minIntervalMs);
    this.flushTimer.unref?.();
  }

  /** Emit the buffered changes as one or more `task-change` frames. */
  flush(): void {
    if (this.closed) return;
    if (this.pending.size === 0) return;

    const entries = Array.from(this.pending.entries()).filter(
      ([, meta]) => meta.seq > this.lastSeq
    );
    this.pending.clear();

    let frameCursor = this.lastSeq;
    for (let index = 0; index < entries.length; index += this.options.maxIdsPerEvent) {
      const slice = entries.slice(index, index + this.options.maxIdsPerEvent);
      const ids: string[] = [];
      const kinds: string[] = [];
      // `changedAt` is per frame, not per flush: a split frame must not
      // carry the previous slice's timestamp.
      let changedAt: Date | undefined;
      for (const [taskId, meta] of slice) {
        ids.push(taskId);
        kinds.push(meta.kind);
        if (meta.seq > frameCursor) frameCursor = meta.seq;
        if (meta.changedAt && (!changedAt || meta.changedAt > changedAt)) {
          changedAt = meta.changedAt;
        }
      }
      this.lastSeq = frameCursor;
      this.writeFrame(
        'task-change',
        {
          cursor: frameCursor.toString(),
          taskIds: ids,
          kinds,
          changedAt: (changedAt ?? new Date()).toISOString()
        },
        frameCursor.toString()
      );
    }
  }
}
