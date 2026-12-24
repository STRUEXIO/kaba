#!/bin/sh
# iOS-Build auf dem Mac: Archiv bauen, signieren und zu App Store Connect (TestFlight) hochladen.
# Braucht den App-Store-Connect-API-Schlüssel (nie im Repo):
#   APPLE_TEAM_ID, ASC_KEY_ID, ASC_ISSUER_ID und ASC_KEY_PATH (Pfad zur .p8-Datei)
# Ohne Schlüssel (KABA_IOS_UPLOAD=0): nur übersetzen für den Simulator – prüft, dass alles baut.
set -e
cd "$(dirname "$0")/.."
: "${KABA_BUILD_NUMBER:=1}"
export KABA_BUILD_NUMBER
CI=1 npx expo prebuild --clean --platform ios
cd ios
if [ "${KABA_IOS_UPLOAD:-0}" = "0" ]; then
  xcodebuild -workspace KaBa.xcworkspace -scheme KaBa -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' build CODE_SIGNING_ALLOWED=NO | tail -20
  exit 0
fi
: "${APPLE_TEAM_ID:?APPLE_TEAM_ID fehlt}" "${ASC_KEY_ID:?ASC_KEY_ID fehlt}" "${ASC_ISSUER_ID:?ASC_ISSUER_ID fehlt}" "${ASC_KEY_PATH:?ASC_KEY_PATH fehlt}"
AUTH="-allowProvisioningUpdates -authenticationKeyPath $ASC_KEY_PATH -authenticationKeyID $ASC_KEY_ID -authenticationKeyIssuerID $ASC_ISSUER_ID"
xcodebuild -workspace KaBa.xcworkspace -scheme KaBa -configuration Release -destination 'generic/platform=iOS' \
  -archivePath build/KaBa.xcarchive archive DEVELOPMENT_TEAM="$APPLE_TEAM_ID" CODE_SIGN_STYLE=Automatic $AUTH | tail -20
cat > build/export.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>${APPLE_TEAM_ID}</string>
  <key>signingStyle</key><string>automatic</string>
  <key>uploadSymbols</key><true/>
</dict></plist>
PLIST
# destination=upload: lädt direkt zu App Store Connect hoch; danach erscheint der Build in TestFlight
xcodebuild -exportArchive -archivePath build/KaBa.xcarchive -exportOptionsPlist build/export.plist -exportPath build/export $AUTH | tail -20
echo "Hochgeladen. Der Build erscheint nach der Verarbeitung (meist 10–30 Minuten) in TestFlight."
