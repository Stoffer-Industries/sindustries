import React, { useEffect, useState } from 'react';

import { FatalErrorScreen } from './FatalErrorScreen';
import { dismissFatalDiagnostic } from './fatalDismissal';
import { clearPersistedFatalError, clearPersistedJsFatalCapture, markFatalShown } from './fatalLogStore';
import type { FatalErrorRecord } from './fatalLogEntries';

/**
 * The root component for a launch that found a captured fatal error.
 *
 * The app module is only required when the user asks for it, so the module graph
 * that crashed the previous launch is not evaluated on this launch. That is the
 * whole point: the diagnostic screen has to render instead of the app.
 */
export function createFatalErrorRootComponent(record: FatalErrorRecord) {
  return function FatalErrorRoot() {
    const [AppComponent, setAppComponent] = useState<React.ComponentType | null>(null);
    const [dismissed, setDismissed] = useState(false);

    useEffect(() => {
      if (!dismissed || AppComponent) return;

      let cancelled = false;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const appModule = require('../../App') as { default: React.ComponentType };
      if (!cancelled) setAppComponent(() => appModule.default);

      return () => {
        cancelled = true;
      };
    }, [AppComponent, dismissed]);

    if (AppComponent) return <AppComponent />;

    return (
      <FatalErrorScreen
        record={record}
        onDismiss={() => {
          void (async () => {
            await dismissFatalDiagnostic(record, {
              markFatalShown,
              clearPersistedFatalError,
              clearPersistedJsFatalCapture
            });
            setDismissed(true);
          })();
        }}
      />
    );
  };
}
