import { scrubClerkClientJwtOnce } from '../state/clerkTokenCache';
import { pickNewestFatalError, shouldBlockLaunch, type FatalErrorRecord } from './fatalLogEntries';
import {
  clearPersistedFatalError,
  currentUpdateId,
  persistFatalError,
  readPersistedFatalError,
  readShownFatalTimestamp,
  readUpdateLogFatalError
} from './fatalLogStore';

export type LaunchBootstrapOutcome =
  | { kind: 'app' }
  | { kind: 'fatal'; record: FatalErrorRecord };

/**
 * The launch bootstrap. It runs before the app module is evaluated.
 *
 * expo-updates records a JavaScript fatal error in its own log store and then
 * aborts the process. The log store is a file on the device, so the text of the
 * failure survives the abort. Reading it on the next launch is the only way to
 * see what actually went wrong without a new build.
 *
 * The bootstrap never throws: a failure here falls through to a normal launch.
 */
export async function runLaunchBootstrap(): Promise<LaunchBootstrapOutcome> {
  const fromLog = await readUpdateLogFatalError();
  if (fromLog) await persistFatalError(fromLog);

  const persisted = await readPersistedFatalError();
  const record = pickNewestFatalError(fromLog, persisted);

  // The keychain scrub has to finish before the first render, otherwise Clerk can
  // read the stale cached client JWT that an earlier build left behind.
  await scrubClerkClientJwtOnce();

  const alreadyShownTimestamp = await readShownFatalTimestamp();
  const shouldBlock = shouldBlockLaunch(record, {
    currentUpdateId: currentUpdateId(),
    alreadyShownTimestamp
  });

  if (record && shouldBlock) return { kind: 'fatal', record };

  // Nothing to show: drop the stale copy so it cannot resurface later.
  if (persisted) await clearPersistedFatalError();

  return { kind: 'app' };
}
