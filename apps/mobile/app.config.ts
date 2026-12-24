import type { ExpoConfig } from 'expo/config';

// Set a unique identifier for signed builds.
const ID = process.env.KABA_APP_ID || 'org.example.kaba';
/** Fortlaufende Buildnummer aus der CI (muss je Store-Upload steigen); lokal 1 */
const BUILD = Number(process.env.KABA_BUILD_NUMBER ?? '1');

const config: ExpoConfig = {
  name: 'KaBa',
  slug: 'kaba',
  version: '0.1.0',
  scheme: 'kaba',
  orientation: 'default',
  userInterfaceStyle: 'automatic',
  ios: {
    bundleIdentifier: ID,
    buildNumber: String(BUILD),
    supportsTablet: true,
    config: { usesNonExemptEncryption: false },
  },
  android: {
    package: ID,
    versionCode: BUILD,
    // Sitzungen und Verbindungen nicht in Cloud-Backups (Token gehören nur zu diesem Gerät)
    allowBackup: false,
  },
  plugins: ['expo-router', 'expo-secure-store', 'expo-sqlite', 'expo-web-browser', './plugins/withReleaseSigning'],
  experiments: { typedRoutes: true },
};

export default config;
