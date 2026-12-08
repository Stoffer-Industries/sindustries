/**
 * Captures the JavaScript stack of a fatal error.
 *
 * Why this module exists: expo-updates logs the MESSAGE of a JavaScript fatal
 * error, but not the JavaScript FRAMES.
 *
 *  - `ErrorRecovery.serialize(error:)` builds the logged text from
 *    `localizedDescription`, `localizedFailureReason` and `underlyingError`.
 *    `userInfo` is not part of it, so `RCTJSStackTraceKey` never reaches the log
 *    store.
 *  - `ErrorRecovery.crash()` is the only place that reads
 *    `userInfo[RCTJSStackTraceKey]`, and it uses it to build the NSException it
 *    raises (that is why the JS frames can be bounded in the .ips report).
 *  - The `stacktrace` field of a log entry is `Thread.callStackSymbols` from the
 *    logger call site, i.e. expo-updates' own NATIVE frames.
 *
 * So the frames have to be captured in JavaScript, where they exist: the global
 * error handler receives the error with its `stack`.
 *
 * This module imports nothing on purpose: it holds the capture logic, so it can
 * be unit tested without a device or an emulator.
 */

/** A captured JavaScript fatal error. */
export type JsFatalCapture = {
  /** The JavaScript error message. */
  message: string;
  /** The JavaScript stack frames, when the error carried them. */
  stack: string | null;
  /** When the capture happened, in epoch milliseconds. */
  timestamp: number;
};

export type GlobalErrorHandler = (error: unknown, isFatal?: boolean) => void;

export type ErrorUtilsLike = {
  getGlobalHandler?: () => GlobalErrorHandler | undefined;
  setGlobalHandler?: (handler: GlobalErrorHandler) => void;
};

type ErrorUtilsScope = { ErrorUtils?: ErrorUtilsLike | null };

function errorUtilsScope(scope?: ErrorUtilsScope): ErrorUtilsLike | null {
  if (scope) return scope.ErrorUtils ?? null;
  return (globalThis as { ErrorUtils?: ErrorUtilsLike | null }).ErrorUtils ?? null;
}

/** The message of an unknown thrown value. */
export function describeJsError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || 'Unknown JavaScript error';
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return 'Unknown JavaScript error';
}

/** The JavaScript stack of an unknown thrown value, when it has one. */
export function readJsErrorStack(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;

  const stack = (error as { stack?: unknown }).stack;
  if (typeof stack !== 'string') return null;

  const trimmed = stack.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Turns an unknown thrown value into a capture. */
export function captureJsFatal(error: unknown, now: number = Date.now()): JsFatalCapture {
  return {
    message: describeJsError(error),
    stack: readJsErrorStack(error),
    timestamp: now
  };
}

/**
 * Installs a global error handler that captures the JavaScript stack of a fatal
 * error before handing the error on.
 *
 * The capture is handed to `onFatal`, which persists it. When persisting is
 * asynchronous the previous handler is only called once the capture is safe,
 * because the process is aborted right after the error is reported: an
 * asynchronous write that is still in flight when the abort happens would be
 * lost.
 *
 * Returns false when the runtime has no global error handler to hook into.
 */
export function installJsFatalCapture(
  onFatal: (capture: JsFatalCapture) => void | Promise<void>,
  scope?: ErrorUtilsScope
): boolean {
  const errorUtils = errorUtilsScope(scope);
  if (!errorUtils || typeof errorUtils.setGlobalHandler !== 'function') return false;

  const previous = typeof errorUtils.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : undefined;

  errorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
    if (isFatal) {
      let capture: JsFatalCapture;
      try {
        capture = captureJsFatal(error);
      } catch {
        capture = { message: 'Unknown JavaScript error', stack: null, timestamp: Date.now() };
      }

      try {
        const result = onFatal(capture);
        if (result && typeof (result as Promise<void>).then === 'function') {
          const handOver = () => {
            try {
              previous?.(error, isFatal);
            } catch {
              /* the previous handler must not break the hand-over */
            }
          };
          (result as Promise<void>).then(handOver, handOver);
          return;
        }
      } catch {
        /* fall through: the error still has to reach the previous handler */
      }
    }

    try {
      previous?.(error, isFatal);
    } catch {
      /* the previous handler must not break the launch */
    }
  });

  return true;
}
