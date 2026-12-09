import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  formatFatalErrorForDisplay,
  formatFatalSelectionEvidence,
  type FatalErrorRecord,
  type FatalSelectionEvidence
} from './fatalLogEntries';

type Props = {
  record: FatalErrorRecord;
  evidence?: FatalSelectionEvidence;
  onDismiss: () => void;
};

/**
 * The screen shown when the previous launch ended in a JavaScript fatal error.
 *
 * The text is selectable so it can be copied, and it is the only copy of the
 * failure: expo-updates deletes its own copy of the error on the next remote
 * update check.
 */
export function FatalErrorScreen({ record, evidence, onDismiss }: Props) {
  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Budget Mobile could not start</Text>
        <Text style={styles.body}>
          The previous launch ended in a JavaScript error and the app was closed. The
          text below is what the device recorded. Send it as it is: it is the only copy
          of the failure.
        </Text>
        <Text selectable style={styles.code}>
          {formatFatalErrorForDisplay(record)}
        </Text>
        {evidence ? (
          <Text selectable style={styles.code}>
            {formatFatalSelectionEvidence(evidence)}
          </Text>
        ) : null}
      </ScrollView>
      <TouchableOpacity style={styles.button} onPress={onDismiss} accessibilityRole="button">
        <Text style={styles.buttonText}>Try the app anyway</Text>
      </TouchableOpacity>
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
