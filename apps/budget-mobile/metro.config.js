// Learn more: https://docs.expo.dev/guides/monorepos/
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// Watch the whole monorepo so linked workspace packages
// (@sindustries/ui, @sindustries/design-tokens) are bundled from source.
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// The workspace root hoists React and React DOM 18 for the web packages, but
// react-native 0.81 and this app use React 19. Clerk imports React DOM even in
// its native module graph, so forcing only `react` makes React DOM 18 consume
// React 19 internals and crash at launch (`ReactCurrentBatchConfig` is absent).
// Keep both packages on the app-local React 19 line for every import.
const appNodeModules = path.resolve(projectRoot, 'node_modules');
const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const isAppReactPackage =
    moduleName === 'react' ||
    moduleName.startsWith('react/') ||
    moduleName === 'react-dom' ||
    moduleName.startsWith('react-dom/');
  if (isAppReactPackage) {
    return {
      type: 'sourceFile',
      filePath: require.resolve(moduleName, { paths: [appNodeModules] }),
    };
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
