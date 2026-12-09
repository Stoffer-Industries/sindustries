import { scrubClerkClientJwtOnce } from '../state/clerkTokenCache';
import {
  classifyNoShow,
  mergeJsStackIntoRecord,
  pickNewestFatalError,
  shouldBlockLaunch,
  type FatalErrorRecord,
  type FatalNoShowReason,
  type FatalSelectionEvidence
} from './fatalLogEntries';
import {
  clearPersistedFatalError,
  persistFatalError,
  persistJsFatalCaptureWithinBudget,
  readPersistedFatalError,
  readPersistedJsFatalCapture,
  readShownFatalTimestamp,
  readUpdateLogFatalError
} from './fatalLogStore';
import { installJsFatalCapture } from './jsFatalCapture';

export type LaunchBootstrapOutcome =
  | { kind: 'app'; reason: FatalNoShowReason; evidence: FatalSelectionEvidence }
  | { kind: 'fatal'; record: FatalErrorRecord; evidence: FatalSelectionEvidence };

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
  if (fromLog.record) await persistFatalError(fromLog.record);

  const persisted = await readPersistedFatalError();
  const jsCapture = await readPersistedJsFatalCapture();
  const record = mergeJsStackIntoRecord(
    pickNewestFatalError(fromLog.record, persisted),
    jsCapture
  );

  // The keychain scrub has to finish before the first render, otherwise Clerk can
  // read the stale cached client JWT that an earlier build left behind.
  await scrubClerkClientJwtOnce();

  const now = Date.now();
  const alreadyShownTimestamp = await readShownFatalTimestamp();
  const shouldBlock = shouldBlockLaunch(record, {
    now,
    alreadyShownTimestamp
  });

  // The evidence travels with the outcome: the diagnostic has to be able to
  // say what it read, what it picked and where the shown record came from.
  const evidence: FatalSelectionEvidence = {
    entriesRead: fromLog.entriesRead,
    jsRuntimeErrorCount: fromLog.jsRuntimeErrorCount,
    logPick: fromLog.pick,
    source: record?.source ?? null,
    selectedTimestamp: record?.timestamp ?? null
  };

  if (record && shouldBlock) return { kind: 'fatal', record, evidence };

  // The record exists but is not shown. Say WHY: "there was no entry" and
  // "there was an entry and it was already shown" are different facts, and one
  // message for both made the second device result unreadable.
  const reason = classifyNoShow(record, { now, alreadyShownTimestamp });

  // Nothing to show: drop the stale copy so it cannot resurface later.
  if (persisted) await clearPersistedFatalError();

  return { kind: 'app', reason, evidence };
}
