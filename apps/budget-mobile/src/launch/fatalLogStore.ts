import * as SecureStore from 'expo-secure-store';
import * as Updates from 'expo-updates';

import {
  MAX_LOG_LOOKBACK_MS,
  fitForKeychain,
  selectNewestJsRuntimeError,
  toFatalErrorRecord,
  type FatalErrorRecord,
  type UpdatesLogEntryLike
} from './fatalLogEntries';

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
const FATAL_SHOWN_KEY = 'budget-mobile.fatal-js-error-shown.v1';

export function currentUpdateId(): string | null {
  try {
    return Updates.updateId ?? null;
  } catch {
    return null;
  }
}

/** Reads the newest JavaScript fatal error from the expo-updates log store. */
export async function readUpdateLogFatalError(): Promise<FatalErrorRecord | null> {
  try {
    const entries = (await Updates.readLogEntriesAsync(MAX_LOG_LOOKBACK_MS)) as
      | UpdatesLogEntryLike[]
      | undefined;
    const newest = selectNewestJsRuntimeError(entries);
    return newest ? toFatalErrorRecord(newest, 'update-log') : null;
  } catch (error) {
    console.warn('[budget-mobile] could not read the expo-updates log', error);
    return null;
  }
}

/** Reads the bounded keychain copy of the last captured fatal error. */
export async function readPersistedFatalError(): Promise<FatalErrorRecord | null> {
  try {
    const raw = await SecureStore.getItemAsync(FATAL_ERROR_KEY, SECURE_STORE_OPTIONS);
    if (!raw) return null;

    const parsed = JSON.parse(raw) as FatalErrorRecord;
    if (!parsed || typeof parsed.message !== 'string') return null;

    return { ...parsed, source: 'keychain' };
  } catch (error) {
    console.warn('[budget-mobile] could not read the persisted fatal error', error);
    return null;
  }
}

/** Persists a bounded copy of the fatal error in the keychain. */
export async function persistFatalError(record: FatalErrorRecord): Promise<void> {
  try {
    const bounded = { ...record, message: fitForKeychain(record.message) };
    await SecureStore.setItemAsync(FATAL_ERROR_KEY, JSON.stringify(bounded), SECURE_STORE_OPTIONS);
  } catch (error) {
    console.warn('[budget-mobile] could not persist the fatal error', error);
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
