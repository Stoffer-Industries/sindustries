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
 * exception text exists. The bootstrap reads it on the next launch.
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
  /** The JS stack frames, when expo-updates captured them. */
  stacktrace: string[];
  /** When the fatal happened, in epoch milliseconds. */
  timestamp: number;
  /** The update that was running when it happened, when known. */
  updateId: string | null;
  /** Where the record came from. */
  source: 'update-log' | 'keychain';
};

export function isJsRuntimeError(entry: UpdatesLogEntryLike | null | undefined): boolean {
  return !!entry && entry.code === JS_RUNTIME_ERROR_CODE;
}

/**
 * Picks the most recent JavaScript fatal from a set of expo-updates log entries.
 * Other log entries (update checks, asset failures) are ignored on purpose.
 */
export function selectNewestJsRuntimeError(
  entries: readonly UpdatesLogEntryLike[] | null | undefined
): UpdatesLogEntryLike | null {
  if (!Array.isArray(entries)) return null;

  let newest: UpdatesLogEntryLike | null = null;
  for (const entry of entries) {
    if (!isJsRuntimeError(entry)) continue;
    if (!newest || (entry.timestamp ?? 0) > (newest.timestamp ?? 0)) newest = entry;
  }
  return newest;
}

export function toFatalErrorRecord(
  entry: UpdatesLogEntryLike,
  source: FatalErrorRecord['source']
): FatalErrorRecord {
  const stacktrace = Array.isArray(entry.stacktrace)
    ? entry.stacktrace.filter((frame): frame is string => typeof frame === 'string')
    : [];

  return {
    message: typeof entry.message === 'string' ? entry.message : '',
    stacktrace,
    timestamp: Number.isFinite(entry.timestamp) ? entry.timestamp : 0,
    updateId: typeof entry.updateId === 'string' && entry.updateId.length > 0 ? entry.updateId : null,
    source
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
 * Decides whether a captured fatal should take over the launch.
 *
 * It must not:
 *  - block on a fatal that belongs to a different update than the one running now
 *    (that update already fixed it, so showing the old failure is just noise);
 *  - block on a fatal that is older than the lookback window;
 *  - block on a fatal the user has already been shown and dismissed.
 */
export function shouldBlockLaunch(
  record: FatalErrorRecord | null | undefined,
  options: {
    currentUpdateId?: string | null;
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

  const currentUpdateId = options.currentUpdateId ?? null;
  if (record.updateId && currentUpdateId && record.updateId !== currentUpdateId) return false;

  return true;
}

/** The text shown on the diagnostic screen. */
export function formatFatalErrorForDisplay(record: FatalErrorRecord): string {
  const lines: string[] = [];

  lines.push(record.message.trim());

  if (record.stacktrace.length > 0) {
    lines.push('');
    lines.push('JS stack:');
    lines.push(...record.stacktrace);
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
