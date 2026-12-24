/*
 * Android-Release signieren, ohne android/ von Hand zu pflegen (expo prebuild erzeugt den Ordner neu).
 * Liest den Upload-Schlüssel aus Umgebungsvariablen der Build-Maschine – nie aus dem Repo:
 *   KABA_UPLOAD_STORE_FILE, KABA_UPLOAD_STORE_PASSWORD, KABA_UPLOAD_KEY_ALIAS, KABA_UPLOAD_KEY_PASSWORD
 * Ohne diese Variablen bleibt es beim Debug-Schlüssel (nur zum Testen installierbar, nicht für Google Play).
 */
const { withAppBuildGradle } = require('expo/config-plugins');

const MARK = '// kaba-release-signing';

module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    let g = cfg.modResults.contents;
    if (g.includes(MARK)) return cfg;
    g = g.replace(
      /signingConfigs\s*\{/,
      `signingConfigs {
        ${MARK}
        release {
            if (System.getenv('KABA_UPLOAD_STORE_FILE')) {
                storeFile file(System.getenv('KABA_UPLOAD_STORE_FILE'))
                storePassword System.getenv('KABA_UPLOAD_STORE_PASSWORD')
                keyAlias System.getenv('KABA_UPLOAD_KEY_ALIAS')
                keyPassword System.getenv('KABA_UPLOAD_KEY_PASSWORD')
            }
        }`,
    );
    // Im release-Block: eigener Schlüssel, wenn vorhanden, sonst wie bisher (debug)
    g = g.replace(
      /(release\s*\{[^}]*?)signingConfig signingConfigs\.debug/,
      "$1signingConfig System.getenv('KABA_UPLOAD_STORE_FILE') ? signingConfigs.release : signingConfigs.debug",
    );
    cfg.modResults.contents = g;
    return cfg;
  });
};
