// Metro für das pnpm-Monorepo: @kaba/shared/native direkt aus dem TypeScript-Quelltext (wie Vite im Web)
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const sharedSrc = path.resolve(__dirname, '../../packages/shared/src');

config.watchFolders = [...(config.watchFolders ?? []), sharedSrc];
const upstream = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@kaba/shared/native') {
    return { type: 'sourceFile', filePath: path.join(sharedSrc, 'native.ts') };
  }
  // Quelltext von shared importiert mit „.js“-Endung (ESM-Stil) – im Quelltext liegt „.ts“
  if (context.originModulePath.startsWith(sharedSrc) && moduleName.startsWith('.') && moduleName.endsWith('.js')) {
    return { type: 'sourceFile', filePath: path.resolve(path.dirname(context.originModulePath), moduleName.replace(/\.js$/, '.ts')) };
  }
  return (upstream ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = config;
