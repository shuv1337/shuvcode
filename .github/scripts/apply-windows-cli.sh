#!/usr/bin/env bash
set -euo pipefail
signed="$RUNNER_TEMP/win-signed"
(cd "$signed" && sha256sum --strict -c SHA256SUMS.txt)

cd packages/cli/dist
# Require a checksum for every package that will ship, including any future Windows target.
files=(shuvcode-windows-*/bin/shuvcode.exe node/shuvcode-node-windows-*/bin/shuvcode-node.exe)
[[ ${#files[@]} == 5 ]]
manifest="$RUNNER_TEMP/windows-destinations.txt"
sed 's|  bun/|  |' "$signed/SHA256SUMS.txt" > "$manifest"
diff -u <(printf '%s\n' "${files[@]}" | sort) <(cut -c67- "$manifest" | sort)
for file in "${files[@]}"; do
  case $file in
    node/*) cp "$signed/$file" "$file" ;;
    *) cp "$signed/bun/$file" "$file" ;;
  esac
done
sha256sum --strict -c "$manifest"
