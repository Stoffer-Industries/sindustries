import assert from 'node:assert/strict';
import test from 'node:test';

import {
  JS_RUNTIME_ERROR_CODE,
  fitForKeychain,
  formatFatalErrorForDisplay,
  pickNewestFatalError,
  selectNewestJsRuntimeError,
  shouldBlockLaunch,
  toFatalErrorRecord
} from '../../apps/budget-mobile/src/launch/fatalLogEntries.ts';

const NOW = 1_700_000_000_000;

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

test('a log entry becomes a fatal record with its stack', () => {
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
  assert.deepEqual(record.stacktrace, ['frame one', 'frame two']);
  assert.equal(record.timestamp, NOW);
  assert.equal(record.updateId, 'abc-123');
  assert.equal(record.source, 'update-log');
});

test('the newest of two records is kept', () => {
  const older = { message: 'old', stacktrace: [], timestamp: NOW - 10, updateId: null, source: 'keychain' };
  const newer = { message: 'new', stacktrace: [], timestamp: NOW, updateId: null, source: 'update-log' };

  assert.equal(pickNewestFatalError(older, newer)?.message, 'new');
  assert.equal(pickNewestFatalError(newer, older)?.message, 'new');
  assert.equal(pickNewestFatalError(null, newer)?.message, 'new');
  assert.equal(pickNewestFatalError(older, null)?.message, 'old');
  assert.equal(pickNewestFatalError(null, null), null);
});

test('a fresh fatal for the running update takes over the launch', () => {
  const record = { message: 'boom', stacktrace: [], timestamp: NOW, updateId: 'abc-123', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { currentUpdateId: 'abc-123', now: NOW }),
    true
  );
});

test('a fatal from a different update does not block the launch', () => {
  const record = { message: 'boom', stacktrace: [], timestamp: NOW, updateId: 'old-update', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { currentUpdateId: 'new-update', now: NOW }),
    false
  );
});

test('an old fatal does not block the launch', () => {
  const record = {
    message: 'boom',
    stacktrace: [],
    timestamp: NOW - 86_400_001,
    updateId: 'abc-123',
    source: 'update-log'
  };

  assert.equal(shouldBlockLaunch(record, { currentUpdateId: 'abc-123', now: NOW }), false);
});

test('a fatal the user already dismissed does not block the launch again', () => {
  const record = { message: 'boom', stacktrace: [], timestamp: NOW, updateId: 'abc-123', source: 'update-log' };

  assert.equal(
    shouldBlockLaunch(record, { currentUpdateId: 'abc-123', now: NOW, alreadyShownTimestamp: NOW }),
    false
  );
  assert.equal(
    shouldBlockLaunch(record, { currentUpdateId: 'abc-123', now: NOW, alreadyShownTimestamp: NOW - 1 }),
    true
  );
});

test('an empty record never blocks', () => {
  assert.equal(shouldBlockLaunch(null, { now: NOW }), false);
  assert.equal(
    shouldBlockLaunch({ message: '', stacktrace: [], timestamp: NOW, updateId: null, source: 'keychain' }, { now: NOW }),
    false
  );
});

test('the diagnostic text carries the message, the stack and the origin', () => {
  const record = toFatalErrorRecord(
    {
      timestamp: NOW,
      message: 'TypeError: undefined is not a function',
      code: JS_RUNTIME_ERROR_CODE,
      updateId: 'abc-123',
      stacktrace: ['frame one']
    },
    'update-log'
  );

  const text = formatFatalErrorForDisplay(record);
  assert.match(text, /TypeError: undefined is not a function/);
  assert.match(text, /JS stack:/);
  assert.match(text, /frame one/);
  assert.match(text, /abc-123/);
});

test('the persisted copy stays inside the keychain size limit', () => {
  const long = 'x'.repeat(5000);
  const fitted = fitForKeychain(long);

  assert.ok(fitted.length < 5000);
  assert.match(fitted, /\[truncated\]$/);
  assert.equal(fitForKeychain('short'), 'short');
});
