#!/usr/bin/env bash
# Resolve only the optional sidecars that match this checkout and the stable Rune feed.
set -euo pipefail

arch=${1:?Usage: resolve-linux-engine-pins.sh <x64|arm64>}
[[ "$arch" = x64 || "$arch" = arm64 ]] || { echo "Unsupported Linux engine architecture: $arch" >&2; exit 1; }

lock_version() {
  awk -v package="$1" '$0 == "name = \"" package "\"" { getline; gsub(/"/, "", $3); print $3; exit }' "$2"
}

cef=$(lock_version cef-dll-sys apps/browser-engine/Cargo.lock)
cef=${cef#*+}
browser_rev=$(sed -n 's/^pub const ENGINE_REVISION: u32 = \([0-9][0-9]*\);$/\1/p' crates/browser-pane/src/installer.rs)
office=$(lock_version betteroffice-opc apps/office-engine/Cargo.lock)
office_rev=$(sed -n 's/^pub const OFFICE_ENGINE_REVISION: u32 = \([0-9][0-9]*\);$/\1/p' features/office/src/engine/installer.rs)
if ! [[ "$cef" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$office" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ &&
        "$browser_rev" =~ ^[0-9]+$ && "$office_rev" =~ ^[0-9]+$ ]]; then
  echo "Could not determine the Linux engine versions from this checkout" >&2
  exit 1
fi

manifest=$(mktemp)
trap 'rm -f "$manifest"' EXIT
exec 3>&2
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then exec 3>>"$GITHUB_STEP_SUMMARY"; fi

resolve() {
  local name=$1 version=$2 status pins
  local url="https://opencode.ai/update/api/latest/$name/opencode"
  status=$(curl -sS --retry 3 --connect-timeout 15 --max-time 30 -o "$manifest" -w '%{http_code}' "$url") || return 1
  case "$status" in
    404)
      printf -- '- Linux %s: %s %s unavailable (latest feed returned 404); sidecar disabled.\n' \
        "$arch" "$name" "$version" >&3
      return
      ;;
    200) ;;
    *) echo "$url returned HTTP $status" >&2; return 1 ;;
  esac

  # Match the upstream resolver: authoritative coordinates, non-revoked active/history entries,
  # and both browser pins from the same release with the exact CEF runtime.
  pins=$(jq -r --arg name "$name" --arg version "$version" --arg target "linux-$arch" --arg cef "$cef" '
    def normalize:
      if type == "string" and test("^\\s*\\+?[0-9]+[.-]\\+?[0-9]+[.-]\\+?[0-9]+[.-]\\+?[0-9]+\\s*$") then
        gsub("\\s|\\+"; "") | split("[.-]"; "") | map(tonumber) | join(".")
      else null end;
    def valid_pin:
      (.url | type == "string" and startswith("https://opencode.ai/files/"))
      and (.size | type == "number" and . > 0 and floor == .)
      and (.sha256 | type == "string" and test("^[0-9a-f]{64}$"));
    # Upstream uploads under latest-<release>[-<run id>-<attempt>], with a dotted version in the filename.
    def archive_url($file):
      "https://opencode.ai/files/bin/latest-\($version)" as $prefix
      | split("/")
      | (.[0:-1] | join("/")) as $folder
      | .[-1] == $file and (
          $folder == $prefix or
          ($folder | startswith($prefix + "-") and (ltrimstr($prefix + "-") | test("^[0-9]+-[0-9]+$")))
        );
    def revocations:
      [.[] | select(has("revoked_versions")) | .revoked_versions] +
      [.[] | select(has("revokedVersions")) | .revokedVersions]
      | if all(.[]; type == "array" and all(.[]; type == "string")) then add // []
        else error("invalid engine feed revocations") end;
    if .channel == "latest" and .name == $name and .distribution == "opencode" and .active == true
      and (.version | normalize) != null and (.metadata.targets | type == "object")
      and ((.metadata.history // []) | type == "array")
    then . else error("invalid or inactive stable engine feed: " + $name) end
    | ($version | normalize) as $want
    | ([., .metadata] | revocations | map(normalize)) as $revoked
    | if ($revoked | index($want)) != null then empty else . end
    | first(
        ({ version, targets: .metadata.targets }, .metadata.history[]?)
        | select((.version | normalize) == $want)
        | if $name == "browser-engine" then
            .targets[$target + "-wrapper"] as $wrapper | .targets[$target + "-cef"] as $runtime
            | select(($wrapper | valid_pin) and ($runtime | valid_pin)
              and ($wrapper.url | archive_url("OpenCode-Browser-Engine-Wrapper-\($want)-\($target).tar.zst"))
              and ($runtime.url | endswith("/OpenCode-Browser-CEF-\($cef)-\($target).tar.zst")))
            | [$wrapper.sha256, $runtime.sha256]
          else
            .targets[$target] | select(valid_pin
              and (.url | archive_url("OpenCode-Office-Engine-\($want)-\($target).tar.zst"))) | [.sha256]
          end
      ) | join(" ")
  ' "$manifest") || return 1
  if [ -z "$pins" ]; then
    printf -- '- Linux %s: no trusted pins for %s %s on the latest feed; sidecar disabled.\n' \
      "$arch" "$name" "$version" >&3
  fi
  printf '%s\n' "$pins"
}

browser_pins=$(resolve browser-engine "$cef-$browser_rev")
office_pin=$(resolve office-engine "$office-$office_rev")
read -r browser_pin cef_pin <<< "$browser_pins"
if [ -n "${GITHUB_ENV:-}" ]; then exec >> "$GITHUB_ENV"; fi
printf 'OPENCODE_BROWSER_ENGINE_TRUST=%s\n' "${browser_pin:+sha256:$browser_pin}"
printf 'OPENCODE_BROWSER_CEF_TRUST=%s\n' "${cef_pin:+sha256:$cef_pin}"
printf 'OPENCODE_OFFICE_ENGINE_TRUST=%s\n' "${office_pin:+sha256:$office_pin}"
