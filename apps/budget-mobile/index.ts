import 'react-native-gesture-handler';
import { enableScreens } from 'react-native-screens';

import { registerRootComponent } from 'expo';

import { runLaunchBootstrap } from './src/launch/bootstrap';

enableScreens();

// The app module is loaded after the launch bootstrap, not before.
//
// expo-updates writes a JavaScript fatal error to its own log store and then
// aborts the process, so the text of the failure only exists on the device. The
// bootstrap reads that store on the next launch, and the app module is only
// evaluated once the bootstrap has decided what to render: if a fatal was
// captured, the diagnostic screen renders instead of the app.
//
// The Clerk client JWT scrub moved into the bootstrap (src/launch/bootstrap.ts)
// so it finishes before the first render instead of racing it.
void runLaunchBootstrap().then((outcome) => {
  if (outcome.kind === 'fatal') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createFatalErrorRootComponent } = require('./src/launch/fatalErrorRoot') as
      typeof import('./src/launch/fatalErrorRoot');
    registerRootComponent(createFatalErrorRootComponent(outcome.record));
    return;
  }

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: App } = require('./App') as typeof import('./App');
  registerRootComponent(App);
});
