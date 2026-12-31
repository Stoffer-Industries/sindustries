/**
 * Capture a real `resync` frame from the tasks-api change stream.
 *
 * Task 19690ed8 (the Tasks board "visibly refreshes/jumps randomly") has two
 * acceptance criteria that the client alone cannot settle:
 *
 *   AC1 - reproduce the unprompted board refresh and capture WHICH SSE
 *          frame/reason triggers it, with a timestamp Tom can correlate.
 *   AC3 - "Tom confirms (or a recorded repro session shows) the board no
 *          longer visibly jumps while he is actively viewing it".
 *
 * The board's own diagnostics trace only records a resync AFTER the server has
 * sent one. If the frame never arrives, the trace is empty and the trigger
 * stays unknown. This module connects to the stream the way the board does -
 * same endpoint, same `Last-Event-ID` resume header - and captures the first
 * `resync` frame with the reason the server named, the cursor it wants the
 * client to resume from, and a timestamp.
 *
 * The resume cursor is the interesting part: the server answers a cursor that
 * has fallen outside its retention window with `resync`/`cursor_expired`, and
 * the client's answer to that frame is a FULL background list reload. That
 * full reload is the mechanism that used to make the board jump under a
 * viewer who was only looking at it.
 *
 * The network is injected so the behaviour is unit-testable without a server:
 * `fetchImpl` is the only side-effecting dependency, and the clock is injected
 * so a capture is reproducible in a test.
 */

/** Reasons the server uses when it cannot serve an incremental catch-up. */
export const RESYNC_REASONS = Object.freeze([
  'cursor_expired',
  'replay_truncated',
  'pending_overflow',
  'lag_timeout'
]);

/**
 * Split a raw SSE buffer into frames.
 *
 * A frame ends at a blank line. Each frame carries an `event:` name, an
 * optional `id:` (the SSE resume id) and one or more `data:` lines. The
 * server writes `data:` as a JSON object, so the data is parsed when it is
 * valid JSON and kept as the raw string when it is not - a malformed frame
 * must still be reported, not swallowed.
 *
 * @param {string} buffer accumulated stream text
 * @returns {{ frames: Array<{event: string, id: string|null, data: any, raw: string}>, rest: string }}
 */
export function parseSseFrames(buffer) {
  const frames = [];
  let rest = buffer.replace(/\r\n/g, '\n');

  let boundary = rest.indexOf('\n\n');
  while (boundary !== -1) {
    const raw = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const frame = parseSseFrame(raw);
    if (frame) frames.push(frame);
    boundary = rest.indexOf('\n\n');
  }

  return { frames, rest };
}

function parseSseFrame(raw) {
  let event = 'message';
  let id = null;
  const dataLines = [];

  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue; // comment / keep-alive
    const separator = line.indexOf(':');
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? '' : line.slice(separator + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') event = value;
    else if (field === 'id') id = value;
    else if (field === 'data') dataLines.push(value);
  }

  if (event === 'message' && id === null && dataLines.length === 0) return null;

  const dataText = dataLines.join('\n');
  let data = dataText;
  if (dataText) {
    try {
      data = JSON.parse(dataText);
    } catch {
      data = dataText; // keep the raw payload rather than dropping the frame
    }
  }

  return { event, id, data, raw };
}

/**
 * Connect to the change stream and capture the first `resync` frame.
 *
 * @param {object} options
 * @param {string} options.baseUrl       tasks-api base URL, e.g. https://tasks-api.sindustries.co.nz/api/v1
 * @param {string} options.token         bearer credential
 * @param {string} [options.lastEventId] resume cursor to present; the default
 *                                        is deliberately far in the past so the
 *                                        server has to answer with a resync
 * @param {number} [options.timeoutMs]   how long to wait for the frame
 * @param {Function} [options.fetchImpl] injected fetch
 * @param {Function} [options.now]       injected clock, returns a Date
 * @returns {Promise<object>} the evidence record
 */
export async function captureResyncFrame(options) {
  const {
    baseUrl,
    token,
    lastEventId = '1',
    timeoutMs = 15000,
    fetchImpl = globalThis.fetch,
    now = () => new Date()
  } = options;

  const startedAt = now();
  const url = `${String(baseUrl).replace(/\/+$/, '')}/tasks/stream`;
  const evidence = {
    capturedAt: startedAt.toISOString(),
    request: { url, lastEventId },
    frames: [],
    resync: null,
    outcome: 'no-resync',
    httpStatus: null
  };

  if (typeof fetchImpl !== 'function') {
    evidence.outcome = 'no-fetch';
    return evidence;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'text/event-stream',
        'last-event-id': String(lastEventId)
      },
      signal: controller.signal
    });

    evidence.httpStatus = response.status ?? null;
    if (!response.ok) {
      evidence.outcome = 'http-error';
      return evidence;
    }

    const body = response.body;
    if (!body || typeof body.getReader !== 'function') {
      evidence.outcome = 'no-body';
      return evidence;
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseFrames(buffer);
      buffer = parsed.rest;

      for (const frame of parsed.frames) {
        // One clock read per frame: the frame's timestamp and the resync
        // record's timestamp are the same instant, so the two can be
        // correlated with the server log line without a rounding gap.
        const receivedAt = now().toISOString();
        evidence.frames.push({
          event: frame.event,
          id: frame.id,
          data: frame.data,
          receivedAt
        });
        if (frame.event === 'resync' && !evidence.resync) {
          const data = frame.data && typeof frame.data === 'object' ? frame.data : {};
          evidence.resync = {
            reason: data.reason ?? null,
            cursor: data.cursor ?? null,
            id: frame.id,
            receivedAt
          };
          evidence.outcome = 'resync-captured';
        }
      }

      if (evidence.resync) break;
    }

    if (!evidence.resync && evidence.outcome === 'no-resync') {
      evidence.outcome = 'stream-ended';
    }
    return evidence;
  } catch (error) {
    if (!evidence.resync) {
      evidence.outcome = error?.name === 'AbortError' ? 'timeout' : 'stream-error';
      evidence.error = error?.message ? String(error.message) : String(error);
    }
    return evidence;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
