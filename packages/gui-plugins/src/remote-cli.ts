export * as RemoteCli from "./remote-cli"

import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"

export class Failure extends Schema.TaggedError<Failure>()("RemoteCliFailure", {
  code: Schema.Literals(["platform", "version", "install"]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail
  }
}

export function quote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function requireVersion(version: string) {
  if (version !== "local" && !/^[0-9][a-zA-Z0-9.+-]*$/.test(version))
    throw new Failure({ code: "version", detail: version })

  return version
}

export function discoverScript(cacheDirectory?: string) {
  return `cli=""
if [ -x "$HOME/.shuvcode/bin/shuvcode" ]; then cli="$HOME/.shuvcode/bin/shuvcode"; fi
if [ -z "$cli" ]; then cli=$(command -v shuvcode || true); fi
${
  cacheDirectory
    ? `if [ -z "$cli" ]; then
  for binary in "$HOME"/${quote(cacheDirectory)}/*/shuvcode; do
    if [ -x "$binary" ]; then cli="$binary"; fi
  done
fi
`
    : ""
}if [ -n "$cli" ]; then printf '%s\\n' "$cli"; fi
`
}

// Adapters supply a quoted shell expression, including remote HOME or wslpath expansion.
export function versionScript(command: string) {
  return `if [ -x ${command} ]; then ${command} --version 2>/dev/null || true; fi\n`
}

export function parseVersion(output: string) {
  const line = output
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()

  if (!line) return null
  const marker = line.lastIndexOf(" v")
  const version = marker === -1 ? line : line.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

const probeTarget = `os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$os" in linux|darwin) ;; *) exit 2 ;; esac
case "$arch" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) exit 2 ;; esac
target="$os-$arch"
if [ "$arch" = x64 ]; then target="$target-baseline"; fi
if [ "$os" = linux ]; then
  if [ -f /etc/alpine-release ] || (ldd --version 2>&1 | grep -qi musl); then target="$target-musl"; fi
fi
`

export const probeScript = `set -eu
${probeTarget}printf 'OPENCODE_REMOTE_TARGET=%s\\n' "$target"
`

const registry = "https://registry.npmjs.org"

function platformArchiveUrl(target: string, version: string) {
  return `${registry}/shuvcode-${target}/-/shuvcode-${target}-${version}.tgz`
}

export function archiveUrl(target: string, version: string) {
  if (!/^(linux-(x64-baseline|arm64)(-musl)?|darwin-(x64-baseline|arm64))$/.test(target))
    throw new Failure({ code: "platform", detail: target })

  return platformArchiveUrl(target, requireVersion(version))
}

type Source =
  | { type: "download"; url: string }
  | { type: "archive" }
  | { type: "registry" }
  | { type: "binary"; command: string }

export function installScript(input: { version: string; directory?: string; source: Source }) {
  const version = requireVersion(input.version)

  return `set -eu
umask 077
destination="$HOME"/${quote(`${input.directory ?? ".shuvcode/bin"}/shuvcode`)}
mkdir -p "$(dirname "$destination")"
stage=$(mktemp -d "$(dirname "$destination")/.install-XXXXXX")
trap 'rm -rf "$stage"' EXIT
${stageBinary(input.source, version)}
chmod 755 "$stage/package/bin/shuvcode"
${verifyScript('"$stage/package/bin/shuvcode"', version)}
mv "$stage/package/bin/shuvcode" "$destination"
${input.directory === undefined ? configurePath : ""}`
}

function stageBinary(source: Source, version: string) {
  if (source.type === "binary") return `mkdir -p "$stage/package/bin"\ncp ${source.command} "$stage/package/bin/shuvcode"`

  const extract = 'tar -xzf "$stage/archive.tgz" -C "$stage" package/bin/shuvcode'

  if (source.type === "archive") return `cat > "$stage/archive.tgz"\n${extract}`

  const url =
    source.type === "download"
      ? `url=${quote(source.url)}`
      : `${probeTarget}url="${platformArchiveUrl("$target", version)}"`

  return `${url}
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --connect-timeout 15 --max-time 180 "$url" -o "$stage/archive.tgz"
else
  wget -T 180 -O "$stage/archive.tgz" "$url"
fi
${extract}`
}

const configurePath = `case ":$PATH:" in
  *":$HOME/.shuvcode/bin:"*) exit 0 ;;
esac
entry='export PATH="$HOME/.shuvcode/bin":$PATH'
user_shell=\${SHELL:-sh}
case "\${user_shell##*/}" in
  zsh) profile="\${ZDOTDIR:-$HOME}/.zshrc" ;;
  fish)
    profile="\${XDG_CONFIG_HOME:-$HOME/.config}/fish/config.fish"
    entry='fish_add_path "$HOME/.shuvcode/bin"'
    ;;
  bash)
    profile="$HOME/.bashrc"
    if [ ! -f "$profile" ]; then
      for candidate in "$HOME/.bash_profile" "$HOME/.profile"; do
        if [ -f "$candidate" ]; then profile="$candidate"; break; fi
      done
    fi
    ;;
  *) profile="$HOME/.profile" ;;
esac
if ! grep -Fqx "$entry" "$profile" 2>/dev/null; then
  mkdir -p "$(dirname "$profile")" && printf '\\n# shuvcode\\n%s\\n' "$entry" >> "$profile" || printf '%s\\n' "$entry" >&2
fi
`

function verifyScript(command: string, version: string) {
  return `test "$(${command} --version | awk '{print $NF}' | sed 's/^v//')" = ${quote(version)}`
}

const Release = Schema.Struct({ version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+-shuv\.\d+$/)) })

export const latestRelease = Effect.fn("RemoteCli.latestRelease")(function* () {
  const http = yield* HttpClient.HttpClient

  const url = `${registry}/shuvcode/latest`

  const metadata = yield* http.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
    Effect.timeout("30 seconds"),
    Effect.mapError(() => new Failure({ code: "install", detail: url })),
  )

  return metadata.version
})
