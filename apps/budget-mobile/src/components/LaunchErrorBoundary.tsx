import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

type Props = { children: React.ReactNode };

type State = { error: Error | null; componentStack: string | null };

/**
 * A launch-path error boundary.
 *
 * Without one, any throw during the first render becomes a native RCTFatal and the
 * app dies with no UI and no JS error text, which is why the real-device launch crash
 * produced no crash log we could read. With this boundary the failure stays in JS and
 * is rendered on screen, so a screenshot carries the exact error.
 */
export class LaunchErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null, componentStack: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }): void {
    console.error('[budget-mobile] launch error', error, info?.componentStack ?? '');
    this.setState({ error, componentStack: info?.componentStack ?? null });
  }

  render(): React.ReactNode {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    return (
      <View style={styles.container}>
        <Text style={styles.title}>Budget Mobile could not start</Text>
        <Text style={styles.body}>
          The app hit an error while starting up. A screenshot of this screen contains the
          exact failure - please send it.
        </Text>
        <ScrollView style={styles.detail}>
          <Text selectable style={styles.mono}>
            {error.name}: {error.message}
          </Text>
          {error.stack ? <Text selectable style={styles.mono}>{error.stack}</Text> : null}
          {componentStack ? <Text selectable style={styles.mono}>{componentStack}</Text> : null}
        </ScrollView>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 24, paddingTop: 64, backgroundColor: '#11161d' },
  title: { color: '#f5f7fa', fontSize: 20, fontWeight: '600', marginBottom: 12 },
  body: { color: '#c3ccd8', fontSize: 15, lineHeight: 22, marginBottom: 16 },
  detail: { flex: 1 },
  mono: {
    color: '#9fb3c8',
    fontSize: 12,
    lineHeight: 18,
    fontFamily: 'Menlo',
    marginBottom: 12
  }
});
