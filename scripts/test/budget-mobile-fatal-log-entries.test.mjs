import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  JS_RUNTIME_ERROR_CODE,
  MAX_FATAL_AGE_MS,
  MAX_JS_STACK_MERGE_WINDOW_MS,
  MAX_RECOVERY_CAUSE_WINDOW_MS,
  classifyNoShow,
  fitForKeychain,
  formatFatalErrorForDisplay,
  formatFatalSelectionEvidence,
  isRecoveryAftermathError,
  mergeJsStackIntoRecord,
  pickNewestFatalError,
  selectJsRuntimeError,
  selectNewestJsRuntimeError,
  shouldBlockLaunch,
  toFatalErrorRecord
} from '../../apps/budget-mobile/src/launch/fatalLogEntries.ts';
import {
  captureJsFatal,
  describeJsError,
  installJsFatalCapture,
  readJsErrorStack
} from '../../apps/budget-mobile/src/launch/jsFatalCapture.ts';
import {
  dismissFatalDiagnostic,
  FATAL_DISMISSAL_TIMEOUT_MS
} from '../../apps/budget-mobile/src/launch/fatalDismissal.ts';

const NOW = 1_700_000_000_000;

const INDEX_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/index.ts', import.meta.url),
  'utf8'
);
const RECOVERY_ROOT_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/launch/RecoveryLaunchRoot.tsx', import.meta.url),
  'utf8'
);
const FATAL_ERROR_ROOT_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/launch/fatalErrorRoot.tsx', import.meta.url),
  'utf8'
);
const FATAL_LOG_STORE_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/launch/fatalLogStore.ts', import.meta.url),
  'utf8'
);
const BOOTSTRAP_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/src/launch/bootstrap.ts', import.meta.url),
  'utf8'
);
const METRO_CONFIG_SOURCE = readFileSync(
  new URL('../../apps/budget-mobile/metro.config.js', import.meta.url),
  'utf8'
);
const BUDGET_PACKAGE = JSON.parse(
  readFileSync(new URL('../../apps/budget-mobile/package.json', import.meta.url), 'utf8')
);
const ROOT_LOCK = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));

const FATAL_RECORD = {
  message: 'boom',
  nativeStacktrace: [],
  jsStack: null,
  timestamp: NOW,
  updateId: 'abc-123',
  source: 'update-log'
};

test('the native bundle pins React and React DOM to the same app-local version', () => {
  assert.equal(BUDGET_PACKAGE.dependencies.react, '19.1.0');
  assert.equal(BUDGET_PACKAGE.dependencies['react-dom'], BUDGET_PACKAGE.dependencies.react);
  assert.equal(ROOT_LOCK.packages['apps/budget-mobile/node_modules/react']?.version, '19.1.0');
  assert.equal(ROOT_LOCK.packages['apps/budget-mobile/node_modules/react-dom']?.version, '19.1.0');
  assert.match(METRO_CONFIG_SOURCE, /moduleName === 'react-dom'/);
  assert.match(METRO_CONFIG_SOURCE, /moduleName\.startsWith\('react-dom\/'\)/);
});

test('the recovery root is registered before risky launch modules are evaluated', () => {
  assert.match(INDEX_SOURCE, /registerRootComponent\(RecoveryLaunchRoot\)/);
  assert.doesNotMatch(INDEX_SOURCE, /^import .*launch\/bootstrap/m);
  assert.doesNotMatch(INDEX_SOURCE, /^import .*react-native-gesture-handler/m);
  assert.doesNotMatch(INDEX_SOURCE, /^import .*react-native-screens/m);
  assert.doesNotMatch(INDEX_SOURCE, /^import .*\.\/App/m);
});

test('a missing fatal record fails closed to a visible recovery state', () => {
  assert.match(RECOVERY_ROOT_SOURCE, /outcome\.kind === 'fatal'/);
  assert.match(RECOVERY_ROOT_SOURCE, /kind: 'unavailable'/);
  assert.match(RECOVERY_ROOT_SOURCE, /No JavaScript fatal entry was available/);
  assert.doesNotMatch(RECOVERY_ROOT_SOURCE, /outcome\.kind === 'app'[\s\S]{0,200}loadApp\(/);
});

test('only JavaScript runtime errors are treated as fatal', () => {
  assert.equal(JS_RUNTIME_ERROR_CODE, 'JSRuntimeError');

  const entries = [
    { timestamp: NOW - 10, message: 'update check failed', code: 'UpdateServerUnreachable' },
    { timestamp: NOW - 5, message: 'boom', code: JS_RUNTIME_ERROR_CODE }
  ];

  assert.equal(selectNewestJsRuntimeError(entries)?.message, 'boom');
  assert.equal(
    selectNewestJsRuntimeError([{ timestamp: NOW, message: 'x', code: 'NoUpdatesAvailable' }]),
    null
  );
  assert.equal(selectNewestJsRuntimeError(null), null);
  assert.equal(selectNewestJsRuntimeError([]), null);
});

test('the newest fatal wins when several are logged', () => {
  const entries = [
    { timestamp: NOW - 100, message: 'first', code: JS_RUNTIME_ERROR_CODE },
    { timestamp: NOW, message: 'second', code: JS_RUNTIME_ERROR_CODE },
    { timestamp: NOW - 50, message: 'third', code: JS_RUNTIME_ERROR_CODE }
  ];

  assert.equal(selectNewestJsRuntimeError(entries)?.message, 'second');
});

test('a later no-launchable recovery error does not hide the causal JavaScript fatal', () => {
  const entries = [
    {
      timestamp: NOW - 100,
      message: 'Unhandled JS Exception: TypeError: undefined is not a function',
      code: JS_RUNTIME_ERROR_CODE
    },
    {
      timestamp: NOW,
      message:
        'ErrorRecovery fatal exception: Description: No launchable updates found in database: Unknown error',
      code: JS_RUNTIME_ERROR_CODE
    }
  ];

  assert.equal(isRecoveryAftermathError(entries[1]), true);
  assert.equal(selectNewestJsRuntimeError(entries)?.message, entries[0].message);
});

test('a no-launchable recovery error remains usable when it is the only fatal evidence', () => {
  const recoveryOnly = {
    timestamp: NOW,
    message: 'No launchable updates found in database: Unknown error',
    code: JS_RUNTIME_ERROR_CODE
  };

  assert.equal(selectNewestJsRuntimeError([recoveryOnly]), recoveryOnly);
});

test('a causal fatal wins over a newer recovery aftermath however far apart they are', () => {
  const causal = {
    timestamp: NOW - 68 * 60 * 1000,
    message: 'the causal failure',
    code: JS_RUNTIME_ERROR_CODE
  };
  const recovery = {
    timestamp: NOW,
    message: 'No launchable updates found in database: Unknown error',
    code: JS_RUNTIME_ERROR_CODE
  };

  // The five-minute window was wrong for the device this diagnostic was built
  // for: the real causal -> aftermath gap was about 68 minutes, so the window
  // made the selector return the aftermath and the publish rendered the
  // screen that had already been pasted back.
  assert.equal(MAX_RECOVERY_CAUSE_WINDOW_MS, MAX_FATAL_AGE_MS);
  assert.equal(selectNewestJsRuntimeError([causal, recovery]), causal);
  assert.equal(selectJsRuntimeError([causal, recovery]).pick, 'causal');
});

test('the selection reports the evidence it used', () => {
  const causal = {
    timestamp: NOW - 68 * 60 * 1000,
    message: 'the causal failure',
    code: JS_RUNTIME_ERROR_CODE
  };
  const recovery = {
    timestamp: NOW,
    message: 'No launchable updates found in database: Unknown error',
    code: JS_RUNTIME_ERROR_CODE
  };
  const noise = {
    timestamp: NOW - 1,
    message: 'update check failed',
    code: 'UpdateServerUnreachable'
  };

  const withCausal = selectJsRuntimeError([noise, causal, recovery]);
  assert.equal(withCausal.entry, causal);
  assert.equal(withCausal.entriesRead, 3);
  assert.equal(withCausal.jsRuntimeErrorCount, 2);
  assert.equal(withCausal.pick, 'causal');

  const aftermathOnly = selectJsRuntimeError([noise, recovery]);
  assert.equal(aftermathOnly.entry, recovery);
  assert.equal(aftermathOnly.entriesRead, 2);
  assert.equal(aftermathOnly.jsRuntimeErrorCount, 1);
  assert.equal(aftermathOnly.pick, 'aftermath-fallback');

  const nothing = selectJsRuntimeError([noise]);
  assert.equal(nothing.entry, null);
  assert.equal(nothing.entriesRead, 1);
  assert.equal(nothing.jsRuntimeErrorCount, 0);
  assert.equal(nothing.pick, 'none');

  assert.deepEqual(selectJsRuntimeError(null), {
    entry: null,
    entriesRead: 0,
    jsRuntimeErrorCount: 0,
    pick: 'none'
  });
});

test('the evidence block says what was read, what was picked and where it came from', () => {
  const text = formatFatalSelectionEvidence({
    entriesRead: 42,
    jsRuntimeErrorCount: 3,
    logPick: 'causal',
    source: 'update-log',
    selectedTimestamp: NOW
  });

  assert.match(text, /Evidence:/);
  assert.match(text, /Log entries read: 42 \(JavaScript fatal entries: 3\)/);
  assert.match(text, /the causal JavaScript fatal/);
  assert.match(text, /the expo-updates log store/);
  assert.match(text, new RegExp(new Date(NOW).toISOString()));

  const fallback = formatFatalSelectionEvidence({
    entriesRead: 7,
    jsRuntimeErrorCount: 1,
    logPick: 'aftermath-fallback',
    source: 'js-capture',
    selectedTimestamp: NOW
  });
  assert.match(fallback, /the recovery aftermath/);
  assert.match(fallback, /the app's own JavaScript capture/);
});

test('a record that was not shown says why it was not shown', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW, message: 'boom', code: JS_RUNTIME_ERROR_CODE, updateId: null },
    'update-log'
  );

  assert.equal(classifyNoShow(null, { now: NOW }), 'no-entry');
  assert.equal(classifyNoShow(record, { now: NOW }), 'present-not-shown');
  // The entry WAS available, it had already been shown: that is not the same
  // fact as "no entry was available".
  assert.equal(
    classifyNoShow(record, { now: NOW, alreadyShownTimestamp: NOW }),
    'already-shown'
  );
  assert.equal(
    classifyNoShow(record, { now: NOW + MAX_FATAL_AGE_MS + 1 }),
    'stale'
  );
  assert.equal(
    classifyNoShow({ ...record, message: '' }, { now: NOW }),
    'no-message'
  );
});

test('the bootstrap and the recovery root carry the reason and the evidence', () => {
  assert.match(BOOTSTRAP_SOURCE, /classifyNoShow\(record/);
  assert.match(BOOTSTRAP_SOURCE, /kind: 'app', reason, evidence/);
  assert.match(BOOTSTRAP_SOURCE, /kind: 'fatal', record, evidence/);
  assert.match(RECOVERY_ROOT_SOURCE, /formatFatalSelectionEvidence/);
  // The "already shown" case must not read as "no entry was available".
  assert.match(RECOVERY_ROOT_SOURCE, /already shown and dismissed/);
  assert.match(RECOVERY_ROOT_SOURCE, /No JavaScript fatal entry was available/);
});

test('the revised causal diagnostic gets a fresh one-time shown marker', () => {
  assert.match(FATAL_LOG_STORE_SOURCE, /fatal-js-error-shown\.v2/);
  assert.doesNotMatch(
    FATAL_LOG_STORE_SOURCE,
    /FATAL_SHOWN_KEY = 'budget-mobile\.fatal-js-error-shown\.v1'/
  );
});

test('a log entry becomes a fatal record with the native logger frames', () => {
  const record = toFatalErrorRecord(
    {
      timestamp: NOW,
      message: 'TypeError: undefined is not a function',
      code: JS_RUNTIME_ERROR_CODE,
      updateId: 'abc-123',
      stacktrace: ['frame one', 'frame two']
    },
    'update-log'
  );

  assert.equal(record.message, 'TypeError: undefined is not a function');
  // The log entry's stacktrace is expo-updates' own native frames, not the
  // JavaScript stack, so it is recorded under an honest name.
  assert.deepEqual(record.nativeStacktrace, ['frame one', 'frame two']);
  assert.equal(record.jsStack, null);
  assert.equal(record.timestamp, NOW);
  assert.equal(record.updateId, 'abc-123');
  assert.equal(record.source, 'update-log');
});

test('the newest of two records is kept', () => {
  const older = { message: 'old', nativeStacktrace: [], jsStack: null, timestamp: NOW - 10, updateId: null, source: 'keychain' };
  const newer = { message: 'new', nativeStacktrace: [], jsStack: null, timestamp: NOW, updateId: null, source: 'update-log' };

  assert.equal(pickNewestFatalError(older, newer)?.message, 'new');
  assert.equal(pickNewestFatalError(newer, older)?.message, 'new');
  assert.equal(pickNewestFatalError(null, newer)?.message, 'new');
  assert.equal(pickNewestFatalError(older, null)?.message, 'old');
  assert.equal(pickNewestFatalError(null, null), null);
});

test('a fresh fatal for the running update takes over the launch', () => {
  const record = { message: 'boom', nativeStacktrace: [], jsStack: null, timestamp: NOW, updateId: 'abc-123', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { now: NOW }),
    true
  );
});

test('a recovery update shows the fatal from the update it replaced', () => {
  const record = { message: 'boom', nativeStacktrace: [], jsStack: null, timestamp: NOW, updateId: 'old-update', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { now: NOW }),
    true
  );
});

test('an old fatal does not block the launch', () => {
  const record = {
    message: 'boom',
    nativeStacktrace: [],
    jsStack: null,
    timestamp: NOW - 86_400_001,
    updateId: 'abc-123',
    source: 'update-log'
  };

  assert.equal(shouldBlockLaunch(record, { now: NOW }), false);
});

test('a fatal the user already dismissed does not block the launch again', () => {
  const record = { message: 'boom', nativeStacktrace: [], jsStack: null, timestamp: NOW, updateId: 'abc-123', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { now: NOW, alreadyShownTimestamp: NOW }),
    false
  );
  assert.equal(
    shouldBlockLaunch(record, { now: NOW, alreadyShownTimestamp: NOW - 1 }),
    true
  );
});

test('an empty record never blocks', () => {
  assert.equal(shouldBlockLaunch(null, { now: NOW }), false);
  assert.equal(
    shouldBlockLaunch({ message: '', nativeStacktrace: [], jsStack: null, timestamp: NOW, updateId: null, source: 'keychain' }, { now: NOW }),
    false
  );
});

test('the diagnostic text carries the message, the JavaScript stack and the origin', () => {
  const record = toFatalErrorRecord(
    {
      timestamp: NOW,
      message: 'TypeError: undefined is not a function',
      code: JS_RUNTIME_ERROR_CODE,
      updateId: 'abc-123',
      stacktrace: ['native frame one']
    },
    'update-log'
  );

  const withJsStack = mergeJsStackIntoRecord(record, {
    stack: 'TypeError: undefined is not a function\n    at App (index.ts:1:1)',
    timestamp: NOW + 10
  });

  const text = formatFatalErrorForDisplay(withJsStack);
  assert.match(text, /TypeError: undefined is not a function/);
  assert.match(text, /JS stack:/);
  assert.match(text, /at App \(index\.ts:1:1\)/);
  assert.match(text, /abc-123/);
  // The native frames are shown, but not under the JavaScript stack heading.
  assert.match(text, /Native stack \(expo-updates logger, not the JavaScript stack\):/);
  assert.match(text, /native frame one/);
  assert.doesNotMatch(text, /JS stack:\nnative frame one/);
});

test('the diagnostic says so when no JavaScript stack was captured', () => {
  const record = toFatalErrorRecord(
    {
      timestamp: NOW,
      message: 'boom',
      code: JS_RUNTIME_ERROR_CODE,
      updateId: null,
      stacktrace: []
    },
    'update-log'
  );

  const text = formatFatalErrorForDisplay(record);
  assert.match(text, /JS stack: not captured/);
});

test('a JavaScript stack is only merged into the failure it belongs to', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW, message: 'boom', code: JS_RUNTIME_ERROR_CODE, updateId: 'abc-123' },
    'update-log'
  );

  const sameFailure = mergeJsStackIntoRecord(record, { stack: 'at App', timestamp: NOW + 250 });
  assert.equal(sameFailure?.jsStack, 'at App');

  const differentFailure = mergeJsStackIntoRecord(record, {
    stack: 'at SomethingElse',
    timestamp: NOW + MAX_JS_STACK_MERGE_WINDOW_MS + 1
  });
  assert.equal(differentFailure?.jsStack, null);

  const noStack = mergeJsStackIntoRecord(record, { stack: null, timestamp: NOW });
  assert.equal(noStack?.jsStack, null);

  assert.equal(mergeJsStackIntoRecord(null, { stack: 'at App', timestamp: NOW }), null);
});

test('a JavaScript capture newer than the log record becomes the record itself', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW - 60 * 60 * 1000, message: 'No launchable updates found in database', code: JS_RUNTIME_ERROR_CODE, updateId: 'abc-123' },
    'update-log'
  );
  const capture = {
    message: 'TypeError: undefined is not a function',
    stack: 'TypeError: undefined is not a function\n    at App (index.ts:1:1)',
    timestamp: NOW
  };

  const merged = mergeJsStackIntoRecord(record, capture);
  assert.equal(merged?.message, capture.message);
  assert.equal(merged?.jsStack, capture.stack);
  assert.equal(merged?.timestamp, NOW);
  assert.equal(merged?.source, 'js-capture');
});

test('a JavaScript capture is not dropped when the log store has no entry', () => {
  const capture = {
    message: 'TypeError: undefined is not a function',
    stack: 'at App (index.ts:1:1)',
    timestamp: NOW
  };

  const merged = mergeJsStackIntoRecord(null, capture);
  assert.equal(merged?.message, capture.message);
  assert.equal(merged?.jsStack, capture.stack);
  assert.equal(merged?.timestamp, NOW);
  assert.equal(merged?.source, 'js-capture');
});

test('an older JavaScript capture does not replace a newer log record', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW, message: 'boom', code: JS_RUNTIME_ERROR_CODE, updateId: 'abc-123' },
    'update-log'
  );
  const capture = {
    message: 'an older failure',
    stack: 'at SomethingElse',
    timestamp: NOW - 60 * 60 * 1000
  };

  const merged = mergeJsStackIntoRecord(record, capture);
  assert.equal(merged?.message, record.message);
  assert.equal(merged?.jsStack, null);
  assert.equal(merged?.source, 'update-log');
});

test('a capture taken after a dismissal is newer than the shown fatal and blocks the launch', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW - 60 * 60 * 1000, message: 'No launchable updates found in database', code: JS_RUNTIME_ERROR_CODE, updateId: null },
    'update-log'
  );
  const capture = {
    message: 'TypeError: undefined is not a function',
    stack: 'at App (index.ts:1:1)',
    timestamp: NOW
  };

  const merged = mergeJsStackIntoRecord(record, capture);
  assert.equal(merged?.timestamp, NOW);
  // The dismissal marked the OLDER fatal as shown; the newer capture is a
  // different failure and must still take over the launch.
  assert.equal(shouldBlockLaunch(merged, { now: NOW, alreadyShownTimestamp: NOW - 60 * 60 * 1000 }), true);
});

test('a record that already has a stack keeps it', () => {
  const record = toFatalErrorRecord(
    { timestamp: NOW, message: 'boom', code: JS_RUNTIME_ERROR_CODE, updateId: null },
    'update-log'
  );

  const merged = mergeJsStackIntoRecord({ ...record, jsStack: 'first' }, { stack: 'second', timestamp: NOW });
  assert.equal(merged?.jsStack, 'first');
});

test('the persisted copy stays inside the keychain size limit', () => {
  const long = 'x'.repeat(5000);
  const fitted = fitForKeychain(long);

  assert.ok(fitted.length < 5000);
  assert.match(fitted, /\[truncated\]$/);
  assert.equal(fitForKeychain('short'), 'short');
});

test('a JavaScript error is captured with its message and stack', () => {
  const error = new TypeError('undefined is not a function');
  const capture = captureJsFatal(error, NOW);

  assert.equal(capture.message, 'undefined is not a function');
  assert.match(capture.stack ?? '', /TypeError: undefined is not a function/);
  assert.equal(capture.timestamp, NOW);
});

test('a thrown value without a stack still yields a message', () => {
  assert.equal(describeJsError('plain string'), 'plain string');
  assert.equal(describeJsError({ message: 'from an object' }), 'from an object');
  assert.equal(describeJsError(null), 'Unknown JavaScript error');
  assert.equal(readJsErrorStack('plain string'), null);
  assert.equal(readJsErrorStack({ stack: '   ' }), null);
});

test('the global error handler captures the stack and hands the error on', () => {
  let handler = null;
  const previousCalls = [];
  const scope = {
    ErrorUtils: {
      getGlobalHandler: () => (e, isFatal) => previousCalls.push([e, isFatal]),
      setGlobalHandler: (next) => {
        handler = next;
      }
    }
  };

  const installed = installJsFatalCapture(() => undefined, scope);
  assert.equal(installed, true);

  const error = new Error('boom');
  handler(error, true);

  // The previous handler is called with the original error.
  assert.equal(previousCalls.length, 1);
  assert.equal(previousCalls[0][0], error);
  assert.equal(previousCalls[0][1], true);
});

test('the capture refuses to install when the runtime has no previous handler', () => {
  let installedHandler = null;
  const scope = {
    ErrorUtils: {
      getGlobalHandler: () => undefined,
      setGlobalHandler: (next) => {
        installedHandler = next;
      }
    }
  };

  const installed = installJsFatalCapture(() => undefined, scope);

  // Nothing is wrapped, so the runtime keeps its own handling and this module
  // cannot swallow a fatal error.
  assert.equal(installed, false);
  assert.equal(installedHandler, null);
});

test('a previous handler that throws is not swallowed', () => {
  let handler = null;
  const scope = {
    ErrorUtils: {
      // React Native's own default handler rethrows the error, and that throw
      // is the abort.
      getGlobalHandler: () => (error) => {
        throw error;
      },
      setGlobalHandler: (next) => {
        handler = next;
      }
    }
  };

  assert.equal(installJsFatalCapture(() => undefined, scope), true);

  const error = new Error('boom');
  assert.throws(
    () => handler(error, true),
    (thrown) => thrown === error
  );
});

test('the error is handed on only after an asynchronous capture is safe', async () => {
  const order = [];
  let handler = null;
  const scope = {
    ErrorUtils: {
      getGlobalHandler: () => () => order.push('previous'),
      setGlobalHandler: (next) => {
        handler = next;
      }
    }
  };

  installJsFatalCapture(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push('captured');
  }, scope);

  handler(new Error('boom'), true);
  assert.deepEqual(order, []);

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ['captured', 'previous']);
});

test('a non-fatal error is handed on without a capture', () => {
  const order = [];
  let handler = null;
  const scope = {
    ErrorUtils: {
      getGlobalHandler: () => () => order.push('previous'),
      setGlobalHandler: (next) => {
        handler = next;
      }
    }
  };

  installJsFatalCapture(() => order.push('captured'), scope);
  handler(new Error('boom'), false);

  assert.deepEqual(order, ['previous']);
});

test('dismissing the diagnostic marks the fatal shown and clears the persisted copies', async () => {
  const calls = [];
  const storage = {
    markFatalShown: async (timestamp) => {
      calls.push(['markFatalShown', timestamp]);
    },
    clearPersistedFatalError: async () => {
      calls.push(['clearPersistedFatalError']);
    },
    clearPersistedJsFatalCapture: async () => {
      calls.push(['clearPersistedJsFatalCapture']);
    }
  };

  await dismissFatalDiagnostic(FATAL_RECORD, storage);

  // The shown timestamp is written first: it is what stops the same fatal from
  // taking over the next launch.
  assert.deepEqual(calls, [
    ['markFatalShown', NOW],
    ['clearPersistedFatalError'],
    ['clearPersistedJsFatalCapture']
  ]);
});

test('a cleanup that hangs does not keep the user on the diagnostic screen', async () => {
  let cleared = false;
  const storage = {
    markFatalShown: () => new Promise(() => {}),
    clearPersistedFatalError: async () => {
      cleared = true;
    },
    clearPersistedJsFatalCapture: async () => {}
  };

  const started = Date.now();
  await dismissFatalDiagnostic(FATAL_RECORD, storage, { timeoutMs: 20 });
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 2000, `the dismissal must not block the app load (took ${elapsed}ms)`);
  assert.equal(cleared, false, 'the cleanup was cut off by the timeout');
  assert.equal(FATAL_DISMISSAL_TIMEOUT_MS, 2000);
});

test('a failing cleanup never throws', async () => {
  const storage = {
    markFatalShown: async () => {
      throw new Error('the keychain is unhappy');
    },
    clearPersistedFatalError: async () => {},
    clearPersistedJsFatalCapture: async () => {}
  };

  await dismissFatalDiagnostic(FATAL_RECORD, storage);
});

test('the recovery root clears the persisted fatal before it loads the app', () => {
  const dismissCall = RECOVERY_ROOT_SOURCE.indexOf('dismissFatal(state.record)');
  const loadCall = RECOVERY_ROOT_SOURCE.indexOf('.then(loadApp)');

  assert.ok(dismissCall > -1, 'the recovery root must dismiss the fatal before loading the app');
  assert.ok(loadCall > dismissCall, 'the cleanup must finish before the app is loaded');

  // The broken wiring loaded the app straight from the diagnostic screen, so
  // the persisted fatal was never cleared and the same fatal came back on the
  // next launch.
  assert.doesNotMatch(RECOVERY_ROOT_SOURCE, /onDismiss=\{loadApp\}/);
});

test('both launch roots dismiss the fatal through the same cleanup', () => {
  assert.match(FATAL_ERROR_ROOT_SOURCE, /dismissFatalDiagnostic\(record/);
  assert.match(RECOVERY_ROOT_SOURCE, /dismissFatalDiagnostic/);
});
