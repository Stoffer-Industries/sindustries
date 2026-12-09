import { registerRootComponent } from 'expo';

import { RecoveryLaunchRoot } from './src/launch/RecoveryLaunchRoot';

// Register a visible root synchronously, before evaluating SecureStore,
// expo-updates, gesture-handler, react-native-screens, or the app module. The
// recovery screen must remain available even when one of those modules is the
// launch failure we are trying to diagnose.
registerRootComponent(RecoveryLaunchRoot);
