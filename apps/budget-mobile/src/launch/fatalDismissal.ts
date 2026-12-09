import type { FatalErrorRecord } from './fatalLogEntries';

/**
 * The storage operations that dismissing a diagnostic needs.
 *
 * They are injected instead of imported so this policy can be unit tested
 * without a device: `fatalLogStore.ts` imports expo-secure-store, which only
 * exists on a device.
 */
export type FatalDismissalStorage = {
  /** Records that the user has seen this fatal error. */
  markFatalShown(timestamp: number): Promise<void>;
  /** Drops the persisted copy of the fatal error. */
  clearPersistedFatalError(): Promise<void>;
  /** Drops the persisted JavaScript stack of the fatal error. */
  clearPersistedJsFatalCapture(): Promise<void>;
};

/**
 * How long the dismissal cleanup may take before the app is loaded anyway.
 *
 * The cleanup is best effort: the diagnostic has to be dismissible, so a
 * keychain that never answers must not keep the user on the recovery screen.
 */
export const FATAL_DISMISSAL_TIMEOUT_MS = 2000;

/**
 * Dismisses a fatal diagnostic.
 *
 * The order matters. The shown timestamp is written FIRST, so the same fatal
 * cannot take over the next launch even when the cleanup is cut short by the
 * timeout. The persisted copies are dropped afterwards, so the diagnostic text
 * does not come back and the keychain does not keep the failure around.
 *
 * Both launch roots use this: the fatal-error root and the recovery root. The
 * recovery root is the one that runs on a device that replaced the crashed
 * update, and it is where this cleanup was missing, so the sequence lives in
 * one place instead of being copied into each root.
 */
export async function dismissFatalDiagnostic(
  record: FatalErrorRecord,
  storage: FatalDismissalStorage,
  options: { timeoutMs?: number } = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? FATAL_DISMISSAL_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      (async () => {
        try {
          await storage.markFatalShown(record.timestamp);
          await storage.clearPersistedFatalError();
          await storage.clearPersistedJsFatalCapture();
        } catch {
          /* best effort: a failed cleanup must not throw */
        }
      })(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
