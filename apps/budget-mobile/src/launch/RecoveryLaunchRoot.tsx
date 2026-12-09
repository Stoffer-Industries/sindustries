import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { FatalErrorScreen } from './FatalErrorScreen';
import { dismissFatalDiagnostic } from './fatalDismissal';
import {
  formatFatalSelectionEvidence,
  type FatalErrorRecord,
  type FatalNoShowReason,
  type FatalSelectionEvidence
} from './fatalLogEntries';

type LaunchState =
  | { kind: 'checking' }
  | { kind: 'fatal'; record: FatalErrorRecord; evidence: FatalSelectionEvidence }
  | { kind: 'unavailable'; detail: string; evidence: FatalSelectionEvidence | null }
  | { kind: 'app'; component: React.ComponentType };

function describeFailure(error: unknown): string {
  if (error instanceof Error) return error.stack || error.message;
  return String(error);
}

/**
 * The text for the case where a fatal record exists but is not shown.
 *
 * "No JavaScript fatal entry was available" used to be the message for every
 * outcome without a record, including the case where the entry WAS available
 * and was suppressed as already-shown. The next paste-back has to say which
 * one it is, so each reason gets its own sentence.
 */
function describeUnavailable(reason: FatalNoShowReason): string {
  if (reason === 'already-shown') {
    return 'A JavaScript fatal entry was available in the expo-updates log store, but it was already shown and dismissed, so it does not take over the launch again.';
  }
  if (reason === 'stale') {
    return 'A JavaScript fatal entry was available in the expo-updates log store, but it is older than the 24-hour window, so it is not shown again.';
  }
  if (reason === 'no-message') {
    return 'A fatal entry was available in the expo-updates log store, but it carried no message, so there is nothing to show.';
  }
  if (reason === 'present-not-shown') {
    return 'A JavaScript fatal entry was available, but it was not shown.';
  }
  return 'No JavaScript fatal entry was available in the expo-updates log store, the persisted keychain copy, or the app\u2019s own JavaScript capture.';
}

/**
 * A recovery-first root that is registered before any optional native module or
 * app module is evaluated.
 *
 * The first diagnostic OTA tried to finish the async bootstrap before it
 * registered a root. If the log entry was unavailable, or the bootstrap itself
 * failed, it loaded the crashing app module and the device showed no diagnostic
 * at all. This root renders first and fails closed to a visible recovery screen.
 */
export function RecoveryLaunchRoot() {
  const [state, setState] = useState<LaunchState>({ kind: 'checking' });

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        // Keep SecureStore and expo-updates out of the module graph needed for
        // the first render. A failure while loading either module is itself
        // diagnostic evidence and must not prevent the screen from appearing.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { runLaunchBootstrap } = require('./bootstrap') as typeof import('./bootstrap');
        const outcome = await runLaunchBootstrap();
        if (cancelled) return;

        if (outcome.kind === 'fatal') {
          setState({ kind: 'fatal', record: outcome.record, evidence: outcome.evidence });
          return;
        }

        setState({
          kind: 'unavailable',
          detail: describeUnavailable(outcome.reason),
          evidence: outcome.evidence
        });
      } catch (error) {
        if (cancelled) return;
        setState({
          kind: 'unavailable',
          detail: `Launch bootstrap failed: ${describeFailure(error)}`,
          evidence: null
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Dismisses the diagnostic: the same cleanup the fatal-error root does.
   *
   * Without it the persisted fatal is never marked as shown and never cleared,
   * so the next launch reads the same keychain record and presents the same
   * fatal again: the diagnostic would not be dismissible at all.
   */
  const dismissFatal = async (record: FatalErrorRecord) => {
    try {
      // SecureStore is required lazily: it has to stay out of the module graph
      // that renders the recovery screen.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const store = require('./fatalLogStore') as typeof import('./fatalLogStore');
      await dismissFatalDiagnostic(record, store);
    } catch (error) {
      console.warn('[budget-mobile] could not clear the persisted fatal error', error);
    }
  };

  const loadApp = () => {
    try {
      // These modules are part of the app path, not the recovery screen path.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('react-native-gesture-handler');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { enableScreens } = require('react-native-screens') as typeof import('react-native-screens');
      enableScreens();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { default: App } = require('../../App') as typeof import('../../App');
      setState({ kind: 'app', component: App });
    } catch (error) {
      setState({
        kind: 'unavailable',
        detail: `App module failed to load: ${describeFailure(error)}`,
        evidence: null
      });
    }
  };

  if (state.kind === 'app') {
    const App = state.component;
    return <App />;
  }

  if (state.kind === 'fatal') {
    return (
      <FatalErrorScreen
        record={state.record}
        evidence={state.evidence}
        onDismiss={() => {
          // The cleanup finishes before the app is loaded, so the fatal it
          // dismisses cannot take over the next launch.
          void dismissFatal(state.record).then(loadApp);
        }}
      />
    );
  }

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Budget Mobile recovery</Text>
        <Text style={styles.body}>
          {state.kind === 'checking'
            ? 'The recovery update loaded. Reading the previous launch error…'
            : 'The recovery update loaded, but it could not recover the previous error text. Send a screenshot of this screen; build 8 is still blocked.'}
        </Text>
        {state.kind === 'unavailable' ? (
          <Text selectable style={styles.code}>
            {state.detail}
          </Text>
        ) : null}
        {state.kind === 'unavailable' && state.evidence ? (
          <Text selectable style={styles.code}>
            {formatFatalSelectionEvidence(state.evidence)}
          </Text>
        ) : null}
      </ScrollView>
      {state.kind === 'unavailable' ? (
        <TouchableOpacity style={styles.button} onPress={loadApp} accessibilityRole="button">
          <Text style={styles.buttonText}>Try the app anyway</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#101418',
    paddingTop: 48,
    paddingBottom: 24,
    paddingHorizontal: 20
  },
  content: {
    paddingBottom: 16
  },
  title: {
    color: '#f5f7fa',
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 12
  },
  body: {
    color: '#c3cbd6',
    fontSize: 14,
    lineHeight: 20,
    marginBottom: 16
  },
  code: {
    color: '#ff9d9d',
    fontSize: 12,
    lineHeight: 18,
    fontFamily: 'Menlo'
  },
  button: {
    alignItems: 'center',
    borderColor: '#3a4654',
    borderRadius: 8,
    borderWidth: 1,
    paddingVertical: 12
  },
  buttonText: {
    color: '#f5f7fa',
    fontSize: 15,
    fontWeight: '600'
  }
});
