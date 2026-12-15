#!/bin/sh
# Checks a signed Shuvcode.app / Shuvcode Dev.app: its Info.plist, --version output, Developer ID
# signature, URL scheme, local-network usage text, stable's icon assets, signing team, hardened
# runtime, and entitlements.
#   apps/desktop/scripts/validate-app.sh "<App.app>" <version> <channel>
set -eu

[ "$#" -eq 3 ] || { echo "Usage: $0 <App.app> <version> <channel>" >&2; exit 1; }
bundle=$1
version=$2
channel=$3
case "$channel" in
  stable) default_name=Shuvcode default_id=dev.shuv.shuvcode.desktop default_scheme=shuvcode ;;
  dev) default_name="Shuvcode Dev" default_id=dev.shuv.shuvcode.desktop.dev default_scheme=shuvcode-dev ;;
  beta) default_name="Shuvcode Beta" default_id=dev.shuv.shuvcode.desktop.beta default_scheme=shuvcode-beta ;;
  *) default_name="Shuvcode Local" default_id=dev.shuv.shuvcode.desktop.local default_scheme=shuvcode-local ;;
esac
expected_name=${OPENCODE_RUNE_APP_NAME:-$default_name}
expected_exe=${OPENCODE_RUNE_EXECUTABLE:-shuvcode-rune}
expected_id=${OPENCODE_RUNE_BUNDLE_ID:-$default_id}
expected_scheme=${OPENCODE_RUNE_URL_SCHEME:-$default_scheme}
team_id=${SEER_TEAM_ID:?Set SEER_TEAM_ID to the Apple Developer signing team}
plist="$bundle/Contents/Info.plist"

fail() {
  echo "$expected_name.app validation failed: $*" >&2
  exit 1
}

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$plist"
}

[ -d "$bundle" ] || fail "$bundle does not exist"
[ "$(basename "$bundle")" = "$expected_name.app" ] || fail "expected $expected_name.app, found $(basename "$bundle")"
[ "$(plist_value CFBundleIdentifier)" = "$expected_id" ] || fail "wrong bundle identifier"
[ "$(plist_value CFBundleExecutable)" = "$expected_exe" ] || fail "wrong executable name"
[ "$(plist_value CFBundleName)" = "$expected_name" ] || fail "wrong bundle name"
[ "$(plist_value CFBundleShortVersionString)" = "$version" ] || fail "wrong version"
plist_value NSMicrophoneUsageDescription > /dev/null || fail "no microphone usage description"
[ -n "$(plist_value NSLocalNetworkUsageDescription 2>/dev/null)" ] || fail "no local network usage description"
plist_value CFBundleURLTypes:0:CFBundleURLSchemes 2>/dev/null | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -Fxq "$expected_scheme" || fail "URL schemes do not include $expected_scheme"
# Stable's Liquid Glass icon (build-app.sh), unless the build was given another icon.
if [ "$channel" = stable ] && [ -z "${OPENCODE_RUNE_ICON:-}" ]; then
  [ -n "$(plist_value CFBundleIconName 2>/dev/null)" ] || fail "no icon name"
  [ -s "$bundle/Contents/Resources/Assets.car" ] || fail "Assets.car is missing or empty"
fi
exe="$bundle/Contents/MacOS/$expected_exe"
[ -x "$exe" ] || fail "packaged executable is missing"
[ "$(lipo -archs "$exe")" = "$(uname -m)" ] || fail "packaged executable does not match the native verify runner"
[ "$("$exe" --version)" = "shuvcode-rune $version ($channel)" ] || fail "$expected_exe --version is not $version ($channel)"

codesign --verify --deep --strict --verbose=2 "$bundle"
# Every library of the bundle: the hardened runtime loads one only with the app's own team's signature.
for code in "$bundle"/Contents/Frameworks/*.dylib; do
  [ -f "$code" ] || continue
  [ "$(lipo -archs "$code")" = "$(uname -m)" ] || fail "${code##*/} does not match the native verify runner"
  codesign -d --verbose=4 "$code" 2>&1 | grep -Fq "TeamIdentifier=$team_id" || fail "${code##*/} is not signed by the app's team"
done
[ ! -e "$bundle/Contents/Frameworks/Squirrel.framework" ] || fail "unexpected Squirrel bridge"
[ ! -e "$bundle/Contents/MacOS/opencode-desktop" ] || fail "unexpected legacy trampoline"
# Bundled opencode-cli, when this build ships one: arch matches and signed by the app's team.
cli="$bundle/Contents/Resources/opencode-cli"
if [ -e "$cli" ]; then
  [ -x "$cli" ] || fail "bundled opencode-cli is not executable"
  [ "$(lipo -archs "$cli")" = "$(uname -m)" ] || fail "bundled opencode-cli does not match the native verify runner"
  codesign -d --verbose=4 "$cli" 2>&1 | grep -Fq "TeamIdentifier=$team_id" || fail "bundled opencode-cli is not signed by the app's team"
  [ -s "$bundle/Contents/Resources/opencode-cli.version" ] || fail "bundled opencode-cli.version is missing or empty"
fi
signature=$(codesign -d --verbose=4 "$bundle" 2>&1)
printf '%s\n' "$signature" | grep -Fq "Identifier=$expected_id" || fail "code signature has the wrong identifier"
printf '%s\n' "$signature" | grep -Fq "TeamIdentifier=$team_id" || fail "code signature has the wrong team"
printf '%s\n' "$signature" | grep -Fq 'Authority=Developer ID Application:' || fail "not signed for Developer ID distribution"
printf '%s\n' "$signature" | grep -Eq 'flags=.*runtime' || fail "not signed with the hardened runtime"
entitlements=$(codesign -d --entitlements - "$bundle" 2>/dev/null)
printf '%s\n' "$entitlements" | grep -Fq 'com.apple.security.device.audio-input' || fail "microphone entitlement is missing"
if printf '%s\n' "$entitlements" | grep -Fq 'com.apple.security.app-sandbox'; then
  fail "$expected_name must not be sandboxed"
fi

echo "$bundle"
