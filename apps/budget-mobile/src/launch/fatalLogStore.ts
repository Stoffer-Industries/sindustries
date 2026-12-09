import * as SecureStore from 'expo-secure-store';
import * as Updates from 'expo-updates';

import {
  MAX_LOG_LOOKBACK_MS,
  MAX_PERSISTED_JS_STACK_CHARS,
  MAX_PERSISTED_MESSAGE_CHARS,
  fitForKeychain,
  selectJsRuntimeError,
  toFatalErrorRecord,
  type FatalErrorRecord,
  type LogSelection,
  type UpdatesLogEntryLike
} from './fatalLogEntries';
import type { JsFatalCapture } from './jsFatalCapture';

/**
 * Device-side storage for the captured fatal error.
 *
 * Two sources are used:
 *  - the expo-updates log store, which holds the original entry (and is deleted
 *    on the device after a day, or when the log file rotates);
 *  - the keychain, which holds a bounded copy so the evidence survives a restart
 *    even when the log store has moved on.
 *
 * Every read is best effort: a failure here must never take the launch path
 * down with it.
 */

const SECURE_STORE_OPTIONS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

const FATAL_ERROR_KEY = 'budget-mobile.fatal-js-error.v1';
// v2 intentionally gives the causal-error selector one fresh display. v1 may
// contain the later recovery-aftershock timestamp that the first diagnostic
// showed, which would otherwise suppress the earlier root-cause entry.
export const FATAL_SHOWN_KEY = 'budget-mobile.fatal-js-error-shown.v2';
const FATAL_JS_STACK_KEY = 'budget-mobile.fatal-js-stack.v1';

/**
 * How long the capture is allowed to take before the error is handed on to the
 * previous handler anyway. The process is aborted right after the error is
 * reported, so a write that hangs must not stop the abort from happening.
 */
export const FATAL_CAPTURE_TIMEOUT_MS = 2000;

/** What the expo-updates log store held, and what was picked out of it. */
export type UpdateLogRead = {
  record: FatalErrorRecord | null;
  entriesRead: number;
  jsRuntimeErrorCount: number;
  pick: LogSelection['pick'];
};

/**
 * Reads the causal JavaScript fatal error from the expo-updates log store.
 *
 * The counts and the pick travel with the record: the diagnostic has to be
 * able to say what it read and what it chose, otherwise a screen that comes
 * back unchanged cannot be read as "there was no causal entry to select".
 */
export async function readUpdateLogFatalError(): Promise<UpdateLogRead> {
  try {
    const entries = (await Updates.readLogEntriesAsync(MAX_LOG_LOOKBACK_MS)) as
      | UpdatesLogEntryLike[]
      | undefined;
    const selection = selectJsRuntimeError(entries);
    return {
      record: selection.entry ? toFatalErrorRecord(selection.entry, 'update-log') : null,
      entriesRead: selection.entriesRead,
      jsRuntimeErrorCount: selection.jsRuntimeErrorCount,
      pick: selection.pick
    };
  } catch (error) {
    console.warn('[budget-mobile] could not read the expo-updates log', error);
    return { record: null, entriesRead: 0, jsRuntimeErrorCount: 0, pick: 'none' };
  }
}

/** Reads the bounded keychain copy of the last captured fatal error. */
export async function readPersistedFatalError(): Promise<FatalErrorRecord | null> {
  try {
    const raw = await SecureStore.getItemAsync(FATAL_ERROR_KEY, SECURE_STORE_OPTIONS);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as { message?: unknown; timestamp?: unknown; updateId?: unknown };
    if (!parsed || typeof parsed.message !== 'string') return null;

    const timestamp = Number(parsed.timestamp);

    return {
      message: parsed.message,
      // The persisted copy is the message only: the JavaScript stack has its
      // own keychain item and the native frames belong to expo-updates.
      nativeStacktrace: [],
      jsStack: null,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
      updateId: typeof parsed.updateId === 'string' && parsed.updateId.length > 0 ? parsed.updateId : null,
      source: 'keychain'
    };
  } catch (error) {
    console.warn('[budget-mobile] could not read the persisted fatal error', error);
    return null;
  }
}

/** Persists a bounded copy of the fatal error in the keychain. */
export async function persistFatalError(record: FatalErrorRecord): Promise<void> {
  try {
    // Only the message is worth keeping here: the JavaScript stack has its own
    // keychain item, and the native frames are expo-updates' logger frames.
    const bounded = {
      message: fitForKeychain(record.message, MAX_PERSISTED_MESSAGE_CHARS),
      timestamp: record.timestamp,
      updateId: record.updateId
    };
    await SecureStore.setItemAsync(FATAL_ERROR_KEY, JSON.stringify(bounded), SECURE_STORE_OPTIONS);
  } catch (error) {
    console.warn('[budget-mobile] could not persist the fatal error', error);
  }
}

/**
 * Persists the JavaScript stack of a fatal error.
 *
 * This runs while the app is dying: the write has to be finished before the
 * error is handed on, otherwise the abort takes the write with it.
 */
export async function persistJsFatalCapture(capture: JsFatalCapture): Promise<void> {
  try {
    const bounded = {
      message: fitForKeychain(capture.message, 600),
      stack: capture.stack ? fitForKeychain(capture.stack, MAX_PERSISTED_JS_STACK_CHARS) : null,
      timestamp: capture.timestamp
    };
    await SecureStore.setItemAsync(FATAL_JS_STACK_KEY, JSON.stringify(bounded), SECURE_STORE_OPTIONS);
  } catch (error) {
    console.warn('[budget-mobile] could not persist the JavaScript stack', error);
  }
}

/**
 * Persists the capture, but never longer than FATAL_CAPTURE_TIMEOUT_MS: the
 * error still has to reach the previous handler so the app can abort.
 */
export async function persistJsFatalCaptureWithinBudget(capture: JsFatalCapture): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      persistJsFatalCapture(capture),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FATAL_CAPTURE_TIMEOUT_MS);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Reads the persisted JavaScript stack of the last fatal error. */
export async function readPersistedJsFatalCapture(): Promise<JsFatalCapture | null> {
  try {
    const raw = await SecureStore.getItemAsync(FATAL_JS_STACK_KEY, SECURE_STORE_OPTIONS);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as { message?: unknown; stack?: unknown; timestamp?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;

    const timestamp = Number(parsed.timestamp);
    return {
      message: typeof parsed.message === 'string' ? parsed.message : '',
      stack: typeof parsed.stack === 'string' ? parsed.stack : null,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0
    };
  } catch (error) {
    console.warn('[budget-mobile] could not read the persisted JavaScript stack', error);
    return null;
  }
}

/** Drops the persisted JavaScript stack. */
export async function clearPersistedJsFatalCapture(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(FATAL_JS_STACK_KEY, SECURE_STORE_OPTIONS);
  } catch {
    /* best effort: a failed delete must not throw */
  }
}

/** Drops the persisted copy, for example once the diagnostic has been dismissed. */
export async function clearPersistedFatalError(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(FATAL_ERROR_KEY, SECURE_STORE_OPTIONS);
  } catch {
    /* best effort: a failed delete must not throw */
  }
}

/** The timestamp of the last fatal error that was already shown to the user. */
export async function readShownFatalTimestamp(): Promise<number | null> {
  try {
    const raw = await SecureStore.getItemAsync(FATAL_SHOWN_KEY, SECURE_STORE_OPTIONS);
    if (!raw) return null;

    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Records that the user has seen this fatal error, so the same entry does not
 * take over every later launch.
 */
export async function markFatalShown(timestamp: number): Promise<void> {
  try {
    await SecureStore.setItemAsync(FATAL_SHOWN_KEY, String(timestamp), SECURE_STORE_OPTIONS);
  } catch {
    /* best effort: a failed write must not throw */
  }
}
