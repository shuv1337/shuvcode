#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

fail() {
  echo "::error::$1" >&2
  exit 1
}

for name in CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_TEAM_ID OPENCODE_VERSION; do
  [[ ${!name:-} =~ [^[:space:]] ]] || fail "Missing $name"
done
[[ $APPLE_TEAM_ID =~ ^[A-Z0-9]{10}$ ]] || fail "Invalid APPLE_TEAM_ID"

if [[ ${1:-} == --check-env-only ]]; then
  private=$(mktemp -d "${TMPDIR:-/tmp}/shuvcode-check.XXXXXX")
else
  private="${RUNNER_TEMP:?}/shuvcode-signing"
  mkdir "$private"
fi
keychain=
cleanup() {
  local status=0
  if [[ -n $keychain ]]; then
    security list-keychains -d user -s "${original[@]}" || status=1
    security delete-keychain "$keychain" || status=1
    keychain=
  fi
  rm -rf "$private"
  return "$status"
}
trap cleanup EXIT

decode() {
  local data
  data=$(printf '%s' "$1" | tr -d '[:space:]')
  [[ $data =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || fail "Invalid base64 in $3"
  printf '%s' "$data" | base64 --decode > "$2" || fail "Cannot decode $3"
  [[ -s $2 ]] || fail "Empty $3"
}
P12="$private/signing.p12"
KEY_FILE="$private/notary.p8"
NOTARY_ZIP="$private/notary.zip"
certificate=$(printf '%s' "$CSC_LINK" | tr -d '[:space:]')
decode "${certificate#data:application/x-pkcs12;base64,}" "$P12" CSC_LINK
header='-----BEGIN PRIVATE KEY-----'
APPLE_API_KEY=${APPLE_API_KEY#"${APPLE_API_KEY%%[![:space:]]*}"}
if [[ $APPLE_API_KEY == "$header"* ]]; then
  printf '%s\n' "$APPLE_API_KEY" > "$KEY_FILE"
else
  decode "$APPLE_API_KEY" "$KEY_FILE" APPLE_API_KEY
fi
grep -Eq "^${header}[[:space:]]*$" "$KEY_FILE" || fail "Invalid APPLE_API_KEY PEM header"
unset CSC_LINK certificate APPLE_API_KEY
if [[ ${1:-} == --check-env-only ]]; then exit 0; fi

ASSET_NAME="shuvcode-desktop-${OPENCODE_VERSION}-darwin-arm64.app.tar.gz"
APP="$RUNNER_TEMP/work/Shuvcode.app"
OUT="$RUNNER_TEMP/mac-signed"
mkdir "$RUNNER_TEMP/work" "$OUT"
(
  cd "$RUNNER_TEMP/mac-unsigned"
  [[ $(cut -c67- "$ASSET_NAME.sha256") == "$ASSET_NAME" ]] || fail "Wrong archive in checksum"
  shasum -a 256 -c "$ASSET_NAME.sha256"
  tar -xpzf "$ASSET_NAME" -C "$RUNNER_TEMP/work"
)
contents="$APP/Contents"
plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$contents/Info.plist"; }
[[ $(plist CFBundleIdentifier) == dev.shuv.shuvcode.desktop ]] || fail "Wrong bundle identifier"
[[ $(plist CFBundleShortVersionString) == "$OPENCODE_VERSION" ]] || fail "Wrong bundle version"
[[ $(<"$contents/Resources/shuvcode-cli.version") == "$OPENCODE_VERSION" ]] || fail "Wrong CLI version"
[[ $(plist CFBundleExecutable) == shuvcode-rune ]] || fail "Wrong bundle executable"
[[ $(lipo -archs "$contents/MacOS/shuvcode-rune") == arm64 ]] || fail "Expected arm64"
[[ -s $contents/Resources/icon.icns ]] || fail "Missing icon.icns"
if plist CFBundleIconName >/dev/null 2>&1; then
  [[ -s $contents/Resources/Assets.car ]] || fail "Missing Assets.car for named icon"
fi
legacy=$(find "$contents" \( -name Squirrel.framework -o -name opencode-desktop \) -print)
[[ -z $legacy ]] || fail "Unexpected Squirrel framework or legacy trampoline"

# create-keychain changes the search list. Capture it first, preserving spaces in paths.
security list-keychains -d user > "$private/search-list"
original=()
while IFS='"' read -r _ path _; do
  if [[ -n $path ]]; then original+=("$path"); fi
done < "$private/search-list"
[[ ${#original[@]} -gt 0 ]] || fail "Cannot read original keychain list"
keychain="$RUNNER_TEMP/shuvcode-signing.keychain-db"
password=$(openssl rand -hex 32)
echo "::add-mask::$password"
security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain" "${original[@]}"
security import "$P12" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign
unset CSC_KEY_PASSWORD
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$password" "$keychain"
unset password
security find-identity -v -p codesigning "$keychain" > "$private/identities"
IDENTITY=$(awk -F'"' -v team="$APPLE_TEAM_ID" '$2 ~ "^Developer ID Application: .*\\(" team "\\)$" {print $2}' "$private/identities")
[[ -n $IDENTITY && $IDENTITY != *$'\n'* ]] || fail "Expected exactly one Developer ID Application identity for APPLE_TEAM_ID"

sign() {
  local args=(--force --timestamp --options runtime --keychain "$keychain" --sign "$IDENTITY")
  if [[ $1 != *.dylib ]]; then
    args+=(--entitlements .github/scripts/entitlements-desktop-macos.plist)
  fi
  codesign "${args[@]}" "$1"
}
find "$contents" -depth \( -type f -o \( -type d \( -name '*.framework' -o -name '*.app' -o -name '*.bundle' -o -name '*.xpc' -o -name '*.appex' \) \) \) -print0 > "$private/nested"
while IFS= read -r -d '' item; do
  if [[ -f $item ]]; then
    kind=$(file -b "$item")
    [[ $kind == Mach-O* ]] || continue
  fi
  sign "$item"
done < "$private/nested"
sign "$APP"
codesign --verify --deep --strict --verbose=4 "$APP"
details=$(codesign -d --verbose=4 "$APP" 2>&1)
grep -q '^Authority=Developer ID Application:' <<< "$details" || fail "Wrong signing authority"
grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<< "$details" || fail "Wrong signing team"
grep -Fxq 'Identifier=dev.shuv.shuvcode.desktop' <<< "$details" || fail "Wrong signed identifier"
grep -Eq 'flags=.*\(.*runtime.*\)' <<< "$details" || fail "Missing hardened runtime"
codesign -d --entitlements - --xml "$APP" > "$private/entitlements.plist"
plutil -lint "$private/entitlements.plist"
[[ $(/usr/libexec/PlistBuddy -c 'Print :com.apple.security.device.audio-input' "$private/entitlements.plist") == true ]] || fail "Missing microphone entitlement"
if /usr/libexec/PlistBuddy -c 'Print :com.apple.security.app-sandbox' "$private/entitlements.plist" >/dev/null 2>&1; then
  fail "Unexpected app sandbox entitlement"
fi

ditto -c -k --sequesterRsrc --keepParent "$APP" "$NOTARY_ZIP"
auth=(--key "$KEY_FILE" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER")
result="$private/submission.json"
if ! xcrun notarytool submit "$NOTARY_ZIP" "${auth[@]}" --wait --timeout 30m --output-format json > "$result" ||
   ! jq -e '.status == "Accepted"' "$result" >/dev/null; then
  if SUBMISSION_ID=$(jq -er '.id' "$result"); then
    xcrun notarytool log "$SUBMISSION_ID" "${auth[@]}" || true
  fi
  fail "Apple notarization failed"
fi
xcrun stapler staple "$APP"
xcrun stapler validate "$APP"
codesign --verify --deep --strict --verbose=4 "$APP"
spctl --assess --type execute --verbose=4 "$APP"

# Remove signing material before launching the app.
cleanup
trap - EXIT
unset APPLE_API_KEY_ID APPLE_API_ISSUER auth
OPENCODE_RUNE_SMOKE_HEADLESS=1 bash packages/desktop/apps/desktop/scripts/smoke-app.sh "$APP"
COPYFILE_DISABLE=1 tar --no-mac-metadata -czf "$OUT/$ASSET_NAME" -C "$RUNNER_TEMP/work" Shuvcode.app
(cd "$OUT" && shasum -a 256 "$ASSET_NAME" > "$ASSET_NAME.sha256")
