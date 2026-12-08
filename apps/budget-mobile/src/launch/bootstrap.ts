import { scrubClerkClientJwtOnce } from '../state/clerkTokenCache';
import {
  mergeJsStackIntoRecord,
  pickNewestFatalError,
  shouldBlockLaunch,
  type FatalErrorRecord
} from './fatalLogEntries';
import {
  clearPersistedFatalError,
  currentUpdateId,
  persistFatalError,
  persistJsFatalCaptureWithinBudget,
  readPersistedFatalError,
  readPersistedJsFatalCapture,
  readShownFatalTimestamp,
  readUpdateLogFatalError
} from './fatalLogStore';
import { installJsFatalCapture } from './jsFatalCapture';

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
 * The log store holds the MESSAGE but not the JavaScript FRAMES, so the frames
 * are captured here, in JavaScript, by a global error handler that is installed
 * before the app module is evaluated. The capture is persisted before the error
 * is handed on, because the abort takes any write that is still in flight with
 * it.
 *
 * The bootstrap never throws: a failure here falls through to a normal launch.
 */
export async function runLaunchBootstrap(): Promise<LaunchBootstrapOutcome> {
  // A refused install means the runtime has no global error handler to hand
  // the error on to. Wrapping it anyway would swallow the fatal error instead
  // of aborting, so the runtime's own handling is left alone and the
  // diagnostic falls back to the message expo-updates logged.
  installJsFatalCapture((capture) => persistJsFatalCaptureWithinBudget(capture));

  const fromLog = await readUpdateLogFatalError();
  if (fromLog) await persistFatalError(fromLog);

  const persisted = await readPersistedFatalError();
  const jsCapture = await readPersistedJsFatalCapture();
  const record = mergeJsStackIntoRecord(pickNewestFatalError(fromLog, persisted), jsCapture);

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
