import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Option, Schema } from "effect"
import { CLI_NAME, CLI_RESOURCE, cliResource, cliVersionPath } from "../src/main/identity"

const CLI_VERSION = "latest"

// Keep in sync with the service registration filename in packages/cli/src/services/service-config.ts:
// only these channels read and write the shared `service.json`.
export const SHARED_SERVICE_CHANNELS = ["latest", "dev", "beta", "next"] as const

export const LINUX_TARGETS = ["AppImage", "deb", "rpm"] as const

export type LinuxTarget = (typeof LINUX_TARGETS)[number]

const CHANNEL_TAIL_BYTES = 2 * 1024 * 1024

const MAX_CHANNEL_LENGTH = 256

const USER_AGENT_MARKER = "--user-agent=opencode/"

const ManifestJson = Schema.fromJsonString(Schema.Unknown)

const ManifestVersion = Schema.Struct({ version: Schema.NonEmptyString })

const ManifestChannel = Schema.Struct({ channel: Schema.optional(Schema.NonEmptyString) })

export type Channel = "dev" | "beta" | "prod"

export function resolveChannel(): Channel {
  const raw = process.env.OPENCODE_CHANNEL

  if (raw === "dev" || raw === "beta" || raw === "prod") return raw

  if (raw === "latest") return "prod"

  return "dev"
}

export function resolveLinuxTargets(raw = process.env.OPENCODE_DESKTOP_LINUX_TARGETS): LinuxTarget[] {
  if (raw === undefined) return [...LINUX_TARGETS]

  const targets: LinuxTarget[] = []

  for (const segment of raw.split(",")) {
    const target = segment.trim()
    const match = LINUX_TARGETS.find((candidate) => candidate === target)

    if (match === undefined)
      throw new Error(
        `Invalid OPENCODE_DESKTOP_LINUX_TARGETS value "${raw}": expected a comma-separated subset of ${LINUX_TARGETS.join(", ")}`,
      )

    if (!targets.includes(match)) targets.push(match)
  }

  return targets
}

// Preview builds are `0.0.0-<channel>-<build>`. The channel can contain hyphens and digits, so the
// trailing build number is what bounds it.
export function parsePreviewChannel(version: string): string | undefined {
  if (version === "local") return "local"

  return /^0\.0\.0-(.+)-\d+(?:\.\d+)?$/.exec(version)?.[1]
}

// The compiled CLI carries its build channel in the `--user-agent=opencode/<channel>/<version>/cli`
// execArgv string. Anchor on the version so channels that contain `/` still parse.
export function extractBinaryChannel(text: string, version: string): string | undefined {
  const anchor = `/${version}/cli`
  let anchorIndex = text.lastIndexOf(anchor)

  // A binary can hold several copies of the user agent, and only some are preceded by the marker.
  // Walk earlier anchors so an unrelated trailing occurrence cannot hide the real one.
  while (anchorIndex > USER_AGENT_MARKER.length) {
    const markerIndex = text.lastIndexOf(USER_AGENT_MARKER, anchorIndex)

    if (markerIndex !== -1) {
      const channel = text.slice(markerIndex + USER_AGENT_MARKER.length, anchorIndex)

      if (channel.length > 0 && channel.length <= MAX_CHANNEL_LENGTH && !/[\s\0]/.test(channel)) return channel
    }

    anchorIndex = text.lastIndexOf(anchor, anchorIndex - 1)
  }

  return
}

// Never executes the binary, so cross-compiling for another platform works. The execArgv string lives
// in the compiled metadata near the end; scan the tail first and fall back to streaming the rest.
export async function readBinaryChannel(binaryPath: string, version: string): Promise<string | undefined> {
  const file = Bun.file(binaryPath)
  const size = file.size
  const tailOffset = Math.max(0, size - CHANNEL_TAIL_BYTES)
  const tail = Buffer.from(await file.slice(tailOffset).arrayBuffer()).toString("latin1")
  const found = extractBinaryChannel(tail, version)

  if (found !== undefined) return found

  if (size <= CHANNEL_TAIL_BYTES) return

  // Keep enough overlap that a full user-agent string split across two reads is still contiguous.
  const overlap = USER_AGENT_MARKER.length + MAX_CHANNEL_LENGTH + `/${version}/cli`.length

  const reader = file
    .slice(0, tailOffset + overlap)
    .stream()
    .getReader()

  let carry = ""

  while (true) {
    const { done, value } = await reader.read()

    if (done) break

    const text = carry + Buffer.from(value).toString("latin1")
    const channel = extractBinaryChannel(text, version)

    if (channel !== undefined) {
      await reader.cancel()

      return channel
    }

    carry = text.slice(-overlap)
  }

  return extractBinaryChannel(carry, version)
}

export function assertBundledCliChannel(pkg: string, version: string, channel: string | undefined): void {
  if (channel !== undefined && !SHARED_SERVICE_CHANNELS.some((shared) => shared === channel)) {
    const service = `service-${channel.replace(/[^a-zA-Z0-9._-]/g, "-")}.json`
    throw new Error(
      `Bundled CLI in ${pkg} was built for the "${channel}" channel, which registers ${service} instead of service.json and cannot share the desktop's service. Rebuild it with OPENCODE_CHANNEL=dev (or beta, latest, next), for example: OPENCODE_CHANNEL=dev bun run --cwd packages/cli build --single --baseline`,
    )
  }

  if (channel === undefined && version.startsWith("0.0.0-")) {
    throw new Error(
      `Bundled CLI in ${pkg} has preview version "${version}" but records no usable build channel. Rebuild it with OPENCODE_CHANNEL=dev (or beta, latest, next), for example: OPENCODE_CHANNEL=dev bun run --cwd packages/cli build --single --baseline`,
    )
  }
}

export async function validateBundledCliPackage(pkg: string, binaryPath: string) {
  const parsed = Schema.decodeUnknownOption(ManifestJson)(await Bun.file(join(pkg, "package.json")).text())

  if (Option.isNone(parsed)) throw new Error(`Bundled CLI package has invalid JSON: ${pkg}`)

  const manifestVersion = Schema.decodeUnknownOption(ManifestVersion)(parsed.value)

  if (Option.isNone(manifestVersion)) throw new Error(`Bundled CLI package has no version: ${pkg}`)

  const manifestChannel = Schema.decodeUnknownOption(ManifestChannel)(parsed.value)

  if (Option.isNone(manifestChannel)) throw new Error(`Bundled CLI package has an invalid channel: ${pkg}`)

  const version = manifestVersion.value.version

  const channel =
    manifestChannel.value.channel ?? (await readBinaryChannel(binaryPath, version)) ?? parsePreviewChannel(version)

  assertBundledCliChannel(pkg, version, channel)

  return { version, channel }
}

export const CLI_BINARIES: Array<{ target: string; package: string; os: string; cpu: string }> = [
  {
    target: "darwin-arm64",
    package: "shuvcode-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
  },
  {
    target: "darwin-x64",
    package: "shuvcode-darwin-x64-baseline",
    os: "darwin",
    cpu: "x64",
  },
  {
    target: "windows-arm64",
    package: "shuvcode-windows-arm64",
    os: "win32",
    cpu: "arm64",
  },
  {
    target: "windows-x64",
    package: "shuvcode-windows-x64-baseline",
    os: "win32",
    cpu: "x64",
  },
  {
    target: "linux-x64",
    package: "shuvcode-linux-x64-baseline",
    os: "linux",
    cpu: "x64",
  },
  {
    target: "linux-arm64",
    package: "shuvcode-linux-arm64",
    os: "linux",
    cpu: "arm64",
  },
]

function nativeTarget() {
  const { platform, arch } = process

  if (platform === "darwin") return arch === "arm64" ? "darwin-arm64" : "darwin-x64"

  if (platform === "win32") return arch === "arm64" ? "windows-arm64" : "windows-x64"

  if (platform === "linux") return arch === "arm64" ? "linux-arm64" : "linux-x64"
  throw new Error(`Unsupported platform: ${platform}/${arch}`)
}

export function getCurrentCli(target = process.env.OPENCODE_TARGET ?? nativeTarget()) {
  const binaryConfig = CLI_BINARIES.find((item) => item.target === target)

  if (!binaryConfig) throw new Error(`CLI configuration not available for target '${target}'`)

  return binaryConfig
}

export function nodePtyPackage(target?: string) {
  const cli = getCurrentCli(target)

  return `@lydell/node-pty-${cli.os}-${cli.cpu}`
}

export async function downloadCliToResources(
  version = CLI_VERSION,
  dest = join("resources", cliResource(getCurrentCli().os)),
) {
  const { $ } = await import("bun")
  const cli = getCurrentCli()
  const directory = await mkdtemp(join(tmpdir(), `${CLI_RESOURCE}-`))

  try {
    await $`bun install --no-save --cwd ${directory} ${`${cli.package}@${version}`} ${`--os=${cli.os}`} ${`--cpu=${cli.cpu}`}`
    await copyCliToResources(join(directory, "node_modules", cli.package), dest)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }

  console.log(`Copied ${cli.package}@${version} to ${dest}`)
}

export async function copyBuiltCliToResources(root: string, dest = join("resources", cliResource(getCurrentCli().os))) {
  const cli = getCurrentCli()
  await copyCliToResources(join(root, cli.package), dest)
}

// The package directory is an npm package: its package.json version is the string the executable
// prints for --version. Writing it next to the executable spares the desktop a ~400 ms spawn of the
// 200 MB binary on first launch.
async function copyCliToResources(pkg: string, dest: string) {
  const cli = getCurrentCli()
  const source = join(pkg, "bin", cli.os === "win32" ? `${CLI_NAME}.exe` : CLI_NAME)

  // Reject a CLI that would register its own service file before touching the destination, so a
  // failed build leaves an existing resources/ bundle intact.
  const { version } = await validateBundledCliPackage(pkg, source)

  await copyFile(source, dest)
  await prepareCli(dest)
  await Bun.write(cliVersionPath(dest), version)
}

async function prepareCli(dest: string) {
  const { $ } = await import("bun")

  if (process.platform !== "win32") await chmod(dest, 0o755)

  if (process.platform === "darwin") await $`codesign --force --sign - ${dest}`
}
