/**
 * Pure helpers for the launch-time fatal-error bootstrap.
 *
 * This module imports nothing on purpose: it holds the decision logic, so it can
 * be unit tested without a device, an emulator or the expo-updates native module.
 *
 * Background: expo-updates writes a JavaScript fatal error to its own log store
 * before it aborts the process (ErrorRecovery.handle(error:) ->
 * writeErrorOrExceptionToLog -> startPipeline -> crash()). That log store is a
 * file on disk, it survives the abort, and it is the only place the original
 * exception MESSAGE exists. The bootstrap reads it on the next launch.
 *
 * The log store does NOT hold the JavaScript frames: `serialize(error:)` copies
 * `localizedDescription`, `localizedFailureReason` and `underlyingError`, and
 * never `userInfo`, so `RCTJSStackTraceKey` never reaches it. The `stacktrace`
 * field of a log entry is `Thread.callStackSymbols` taken at the logger call
 * site, i.e. expo-updates' own NATIVE frames. The JavaScript frames are
 * captured in JavaScript instead (see jsFatalCapture.ts) and merged in here.
 */

/** The expo-updates log code for a JavaScript runtime error. */
export const JS_RUNTIME_ERROR_CODE = 'JSRuntimeError';

/**
 * expo-updates caps the log lookback at one day, so asking for more is pointless.
 */
export const MAX_LOG_LOOKBACK_MS = 86_400_000;

/**
 * A fatal older than this is history, not the current failure, so it must not
 * wedge the app.
 */
export const MAX_FATAL_AGE_MS = 86_400_000;

/**
 * Keychain values are small. The persisted copy is a fallback for the case where
 * the expo-updates log store has already rotated the entry away.
 */
export const MAX_PERSISTED_MESSAGE_CHARS = 1200;

/**
 * The captured JavaScript stack is persisted in its own keychain item, so it
 * stays inside the keychain size limit on its own.
 */
export const MAX_PERSISTED_JS_STACK_CHARS = 1200;

/**
 * The captured JavaScript stack is only merged into a log entry when both come
 * from the same failure. The log store and the JavaScript capture are written
 * by different layers, so they are a moment apart, not a day apart.
 */
export const MAX_JS_STACK_MERGE_WINDOW_MS = 300_000;

/** A recovery aftershock must be close enough to belong to the causal fatal. */
export const MAX_RECOVERY_CAUSE_WINDOW_MS = 300_000;

/** The shape of an expo-updates log entry, narrowed to the fields we use. */
export type UpdatesLogEntryLike = {
  timestamp: number;
  message: string;
  code: string;
  level?: string | null;
  updateId?: string | null;
  stacktrace?: string[] | null;
};

/** A captured JavaScript fatal error. */
export type FatalErrorRecord = {
  /** The fatal message as expo-updates logged it. */
  message: string;
  /**
   * expo-updates' own NATIVE frames, taken at its logger call site. This is
   * NOT the JavaScript stack.
   */
  nativeStacktrace: string[];
  /**
   * The JavaScript stack frames, captured by the app's own global error
   * handler. Null when the failure happened before the app could capture it.
   */
  jsStack: string | null;
  /** When the fatal happened, in epoch milliseconds. */
  timestamp: number;
  /** The update that was running when it happened, when known. */
  updateId: string | null;
  /** Where the record came from. */
  source: 'update-log' | 'keychain' | 'js-capture';
};

export function isJsRuntimeError(entry: UpdatesLogEntryLike | null | undefined): boolean {
  return !!entry && entry.code === JS_RUNTIME_ERROR_CODE;
}

/**
 * expo-updates logs the application error first, then may log another
 * JSRuntimeError while its recovery pipeline fails to find a cached update.
 * The latter is an aftermath of the first failure, not its root cause.
 */
export function isRecoveryAftermathError(entry: UpdatesLogEntryLike): boolean {
  return entry.message.includes('No launchable updates found in database');
}

/**
 * Picks the most recent causal JavaScript fatal from expo-updates' log entries.
 *
 * When error recovery itself later fails, expo-updates records another
 * JSRuntimeError saying that no launchable update exists. Prefer the newest
 * non-recovery entry so the diagnostic shows the error that started the
 * pipeline. Keep the recovery entry as a fallback when it is the only evidence.
 * Other log entries (update checks, asset failures) are ignored on purpose.
 */
export function selectNewestJsRuntimeError(
  entries: readonly UpdatesLogEntryLike[] | null | undefined
): UpdatesLogEntryLike | null {
  if (!Array.isArray(entries)) return null;

  let newest: UpdatesLogEntryLike | null = null;
  let newestCausal: UpdatesLogEntryLike | null = null;
  for (const entry of entries) {
    if (!isJsRuntimeError(entry)) continue;
    if (!newest || (entry.timestamp ?? 0) > (newest.timestamp ?? 0)) newest = entry;
    if (
      !isRecoveryAftermathError(entry) &&
      (!newestCausal || (entry.timestamp ?? 0) > (newestCausal.timestamp ?? 0))
    ) {
      newestCausal = entry;
    }
  }
  if (!newestCausal || !newest) return newest;
  if (!isRecoveryAftermathError(newest)) return newestCausal;

  return newest.timestamp - newestCausal.timestamp <= MAX_RECOVERY_CAUSE_WINDOW_MS
    ? newestCausal
    : newest;
}

export function toFatalErrorRecord(
  entry: UpdatesLogEntryLike,
  source: FatalErrorRecord['source']
): FatalErrorRecord {
  const nativeStacktrace = Array.isArray(entry.stacktrace)
    ? entry.stacktrace.filter((frame): frame is string => typeof frame === 'string')
    : [];

  return {
    message: typeof entry.message === 'string' ? entry.message : '',
    nativeStacktrace,
    jsStack: null,
    timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : 0,
    updateId: typeof entry.updateId === 'string' && entry.updateId.length > 0 ? entry.updateId : null,
    source
  };
}

/**
 * Turns a JavaScript capture into a fatal record of its own.
 *
 * The capture is the app's own evidence of a JavaScript fatal: the global
 * error handler wrote it (message, stack and timestamp) before the process
 * was aborted. It therefore stands on its own, without a matching
 * expo-updates log entry.
 *
 * That case is real: expo-updates writes its log entry from an asynchronous
 * queue, so its write can lose the race with the abort, while the app's own
 * capture is written before the error is handed on. The capture is then the
 * only evidence of the failure, and dropping it loses the causal error.
 */
export function toFatalErrorRecordFromJsCapture(capture: {
  message: string;
  stack: string | null;
  timestamp: number;
}): FatalErrorRecord {
  return {
    message: capture.message,
    nativeStacktrace: [],
    jsStack: capture.stack,
    timestamp: Number.isFinite(capture.timestamp) ? capture.timestamp : 0,
    updateId: null,
    source: 'js-capture'
  };
}

export function pickNewestFatalError(
  a: FatalErrorRecord | null,
  b: FatalErrorRecord | null
): FatalErrorRecord | null {
  if (!a) return b;
  if (!b) return a;
  return b.timestamp > a.timestamp ? b : a;
}

/**
 * Merges a JavaScript stack capture into a fatal record.
 *
 * The capture is only merged when it belongs to the same failure: a capture
 * from a different moment is a different error and would be misleading. A
 * record that already carries a stack keeps it.
 */
export function mergeJsStackIntoRecord(
  record: FatalErrorRecord | null,
  capture: { message?: string; stack: string | null; timestamp: number } | null | undefined,
  options: { maxDeltaMs?: number } = {}
): FatalErrorRecord | null {
  if (!capture) return record;

  const maxDeltaMs = options.maxDeltaMs ?? MAX_JS_STACK_MERGE_WINDOW_MS;
  // A capture without a message carries no evidence of its own: it can only
  // enrich a record that already exists.
  const captureRecord = capture.message
    ? toFatalErrorRecordFromJsCapture({
        message: capture.message,
        stack: capture.stack,
        timestamp: capture.timestamp
      })
    : null;

  if (!record) return captureRecord;
  if (record.jsStack) return record;

  if (Math.abs(capture.timestamp - record.timestamp) <= maxDeltaMs) {
    if (!capture.stack) return record;
    return { ...record, jsStack: capture.stack };
  }

  // The capture is from a LATER failure than the record, so it is a different
  // error and must not be merged into the record. It is also the more recent
  // failure, so it is the one the diagnostic has to show: dropping it would
  // hide the causal error behind an older, already dismissed one.
  if (capture.timestamp > record.timestamp && captureRecord) return captureRecord;

  return record;
}

/**
 * Decides whether a captured fatal should take over the launch.
 *
 * It must not:
 *  - block on a fatal that is older than the lookback window;
 *  - block on a fatal the user has already been shown and dismissed.
 *
 * A fatal from a different update MUST still block. Error recovery downloads a
 * new update after the old update crashes, so the recovery update is expected
 * to have a different update ID from the log entry it needs to display. Treating
 * that mismatch as proof of a fix skips the diagnostic, evaluates the crashing
 * app module, and can make expo-updates reject the recovery update as failed.
 */
export function shouldBlockLaunch(
  record: FatalErrorRecord | null | undefined,
  options: {
    now?: number;
    maxAgeMs?: number;
    alreadyShownTimestamp?: number | null;
  } = {}
): boolean {
  if (!record) return false;
  if (!record.message) return false;

  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? MAX_FATAL_AGE_MS;

  if (now - record.timestamp > maxAgeMs) return false;

  if (options.alreadyShownTimestamp != null && record.timestamp <= options.alreadyShownTimestamp) {
    return false;
  }

  return true;
}

/** The text shown on the diagnostic screen. */
export function formatFatalErrorForDisplay(record: FatalErrorRecord): string {
  const lines: string[] = [];

  lines.push(record.message.trim());

  if (record.jsStack) {
    lines.push('');
    lines.push('JS stack:');
    lines.push(...record.jsStack.split('\n'));
  } else {
    lines.push('');
    lines.push('JS stack: not captured (the failure happened before the app could record it)');
  }

  if (record.nativeStacktrace.length > 0) {
    lines.push('');
    lines.push('Native stack (expo-updates logger, not the JavaScript stack):');
    lines.push(...record.nativeStacktrace);
  }

  lines.push('');
  lines.push(`Fatal at: ${new Date(record.timestamp).toISOString()}`);
  lines.push(`Update: ${record.updateId ?? 'embedded (no update id)'}`);

  return lines.join('\n');
}

/** Keeps a persisted copy small enough for the keychain. */
export function fitForKeychain(text: string, maxChars: number = MAX_PERSISTED_MESSAGE_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[truncated]`;
}
