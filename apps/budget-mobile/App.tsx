import React, { useRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { NavigationContainer, type NavigationContainerRef } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ClerkProvider } from '@clerk/expo';

import { AppEdgeSwipeBack } from './src/components/AppEdgeSwipeBack';
import { LaunchErrorBoundary } from './src/components/LaunchErrorBoundary';
import { UpdateBanner } from './src/components/UpdateBanner';
import { AlertsScreen } from './src/screens/AlertsScreen';
import { CategoryTransactionsScreen } from './src/screens/CategoryTransactionsScreen';
import { DashboardScreen } from './src/screens/DashboardScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { TokenSpecimenScreen } from './src/screens/TokenSpecimenScreen';
import { TransactionsScreen } from './src/screens/TransactionsScreen';
import { SessionProvider } from './src/state/SessionContext';
import { hardenedTokenCache } from './src/state/clerkTokenCache';
import type { RootStackParamList } from './src/navigation/types';
import { CLERK_PUBLISHABLE_KEY } from './src/config';

const Stack = createNativeStackNavigator<RootStackParamList>();

function MissingPublishableKey() {
  return (
    <View style={styles.fatal}>
      <Text style={styles.fatalTitle}>Budget Mobile could not start</Text>
      <Text style={styles.fatalBody}>
        EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY is not set in this build, so authentication
        cannot be initialised. Send a screenshot of this screen.
      </Text>
    </View>
  );
}

export default function App() {
  const navigationRef = useRef<NavigationContainerRef<RootStackParamList>>(null);

  // A missing key is rendered, not thrown: a throw here would kill the app natively
  // with no visible message.
  if (!CLERK_PUBLISHABLE_KEY) return <MissingPublishableKey />;

  return (
    <LaunchErrorBoundary>
      <ClerkProvider publishableKey={CLERK_PUBLISHABLE_KEY} tokenCache={hardenedTokenCache}>
        <GestureHandlerRootView style={{ flex: 1 }}>
        <SafeAreaProvider>
          <SessionProvider>
            <NavigationContainer
              ref={navigationRef}
              linking={{
                enabled: false,
                prefixes: [],
                config: {
                  screens: {
                    Dashboard: '',
                    Transactions: 'transactions',
                    CategoryTransactions: 'transactions/:category',
                    Alerts: 'alerts',
                    Settings: 'settings',
                    TokenSpecimen: 'tokens'
                  }
                }
              }}
            >
              <UpdateBanner />
              <Stack.Navigator
                initialRouteName="Dashboard"
                screenOptions={{
                  gestureEnabled: true,
                  gestureResponseDistance: { start: 80 }
                }}
              >
                <Stack.Screen
                  name="Dashboard"
                  component={DashboardScreen}
                  options={{ headerShown: false }}
                />
                <Stack.Screen
                  name="Transactions"
                  component={TransactionsScreen}
                  options={{ headerShown: false }}
                />
                <Stack.Screen
                  name="CategoryTransactions"
                  component={CategoryTransactionsScreen}
                  options={{ headerShown: false }}
                />
                <Stack.Screen
                  name="Alerts"
                  component={AlertsScreen}
                  options={{
                    title: 'Alerts',
                    headerBackTitle: 'Back',
                    headerBackButtonDisplayMode: 'generic'
                  }}
                />
                <Stack.Screen
                  name="Settings"
                  component={SettingsScreen}
                  options={{ headerShown: false }}
                />
                <Stack.Screen
                  name="TokenSpecimen"
                  component={TokenSpecimenScreen}
                  options={{ headerShown: false }}
                />
              </Stack.Navigator>
              <AppEdgeSwipeBack navigationRef={navigationRef} />
            </NavigationContainer>
          </SessionProvider>
        </SafeAreaProvider>
        </GestureHandlerRootView>
      </ClerkProvider>
    </LaunchErrorBoundary>
  );
}

const styles = StyleSheet.create({
  fatal: { flex: 1, padding: 24, paddingTop: 64, backgroundColor: '#11161d' },
  fatalTitle: { color: '#f5f7fa', fontSize: 20, fontWeight: '600', marginBottom: 12 },
  fatalBody: { color: '#c3ccd8', fontSize: 15, lineHeight: 22 }
});
