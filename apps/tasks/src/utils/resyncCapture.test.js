// Tests for the resync capture harness (task 19690ed8, AC1).
//
// The network and the clock are injected, so the harness is exercised without
// a server: the tests assert what the evidence record must contain for a
// captured `resync` frame to be usable as AC1 evidence - the reason the
// server named, the cursor it wants the client to resume from, and a
// timestamp that can be correlated with the server log.

import { describe, it, expect } from 'vitest';
import { captureResyncFrame, parseSseFrames } from './resyncCapture.js';

/**
 * A fetch stand-in that answers with a scripted stream of SSE text.
 * @param {string[]} chunks text chunks, delivered in order
 * @param {number} [status] HTTP status
 */
function scriptedFetch(chunks, status = 200) {
  return async (url, options) => {
    let index = 0;
    return {
      ok: status >= 200 && status < 300,
      status,
      body: {
        getReader() {
          return {
            async read() {
              if (index >= chunks.length) return { done: true, value: undefined };
              const value = new TextEncoder().encode(chunks[index]);
              index += 1;
              return { done: false, value };
            },
            releaseLock() {}
          };
        }
      }
    };
  };
}

const HELLO = 'event: hello\ndata: {"cursor":"41500","serverTime":"2026-12-27T16:00:00.000Z"}\n\n';
const RESYNC =
  'id: 41500\nevent: resync\ndata: {"reason":"cursor_expired","cursor":"41500"}\n\n';

describe('parseSseFrames', () => {
  it('splits frames on the blank line and keeps the event, id and data', () => {
    const { frames, rest } = parseSseFrames(`${HELLO}${RESYNC}`);
    expect(frames).toHaveLength(2);
    expect(frames[0].event).toBe('hello');
    expect(frames[0].data.cursor).toBe('41500');
    expect(frames[1].event).toBe('resync');
    expect(frames[1].id).toBe('41500');
    expect(frames[1].data.reason).toBe('cursor_expired');
    expect(rest).toBe('');
  });

  it('keeps an incomplete frame in the buffer instead of dropping it', () => {
    const { frames, rest } = parseSseFrames('event: resync\ndata: {"reason":"lag_time');
    expect(frames).toHaveLength(0);
    expect(rest).toBe('event: resync\ndata: {"reason":"lag_time');
  });

  it('reports a frame whose data is not JSON rather than swallowing it', () => {
    const { frames } = parseSseFrames('event: resync\ndata: not-json\n\n');
    expect(frames).toHaveLength(1);
    expect(frames[0].data).toBe('not-json');
  });
});

describe('captureResyncFrame', () => {
  it('captures the reason, the cursor and a timestamp from the resync frame', async () => {
    const stamps = [
      new Date('2026-12-27T16:00:00.000Z'),
      new Date('2026-12-27T16:00:01.000Z'),
      new Date('2026-12-27T16:00:01.500Z')
    ];
    let tick = 0;
    const evidence = await captureResyncFrame({
      baseUrl: 'https://tasks-api.example/api/v1',
      token: 'secret-token',
      lastEventId: '1',
      fetchImpl: scriptedFetch([HELLO, RESYNC]),
      now: () => stamps[Math.min(tick++, stamps.length - 1)]
    });

    expect(evidence.outcome).toBe('resync-captured');
    expect(evidence.resync.reason).toBe('cursor_expired');
    expect(evidence.resync.cursor).toBe('41500');
    expect(evidence.resync.receivedAt).toBe('2026-12-27T16:00:01.500Z');
    expect(evidence.capturedAt).toBe('2026-12-27T16:00:00.000Z');
    // The resume cursor is part of the evidence: it is what correlates the
    // client capture with the server log line.
    expect(evidence.request.lastEventId).toBe('1');
    // The credential must never end up in the evidence record.
    expect(JSON.stringify(evidence)).not.toContain('secret-token');
  });

  it('presents the stale cursor to the server the way the board does', async () => {
    let seen = null;
    await captureResyncFrame({
      baseUrl: 'https://tasks-api.example/api/v1',
      token: 'secret-token',
      lastEventId: '1',
      fetchImpl: async (url, options) => {
        seen = { url, headers: options.headers };
        return scriptedFetch([RESYNC])(url, options);
      }
    });
    expect(seen.url).toBe('https://tasks-api.example/api/v1/tasks/stream');
    expect(seen.headers['last-event-id']).toBe('1');
    expect(seen.headers.accept).toBe('text/event-stream');
  });

  it('reports a stream that never resyncs instead of claiming a capture', async () => {
    const evidence = await captureResyncFrame({
      baseUrl: 'https://tasks-api.example/api/v1',
      token: 'secret-token',
      fetchImpl: scriptedFetch([HELLO])
    });
    expect(evidence.outcome).toBe('stream-ended');
    expect(evidence.resync).toBeNull();
  });

  it('reports an http error with its status instead of throwing', async () => {
    const evidence = await captureResyncFrame({
      baseUrl: 'https://tasks-api.example/api/v1',
      token: 'secret-token',
      fetchImpl: scriptedFetch([], 401)
    });
    expect(evidence.outcome).toBe('http-error');
    expect(evidence.httpStatus).toBe(401);
    expect(evidence.resync).toBeNull();
  });
});
