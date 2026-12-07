import 'react-native-gesture-handler';
import { enableScreens } from 'react-native-screens';

import { registerRootComponent } from 'expo';

enableScreens();

import App from './App';
import { scrubClerkClientJwtOnce } from './src/state/clerkTokenCache';

// The Clerk client JWT lives in the iOS keychain, which survives app deletion, so a
// value written by an earlier build can keep every later launch from getting past the
// auth provider. Clear it once before the first render.
void scrubClerkClientJwtOnce();

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
