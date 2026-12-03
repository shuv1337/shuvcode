import type { DiscoverOptions } from "@opencode/client/service"

const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*))?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/

export function parseCliVersion(output: string) {
  const marker = output.lastIndexOf(" v")
  const version = marker === -1 ? output : output.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

export function serviceVersion(input: {
  readonly channel: "local" | "dev" | "beta" | "prod"
  readonly isolated?: boolean
  readonly mode: "initial" | "reconnect"
  readonly version: string
}) {
  if (input.mode === "reconnect") return undefined

  if (input.channel === "beta" && !input.isolated) return undefined

  if (input.channel !== "prod" || input.isolated) return input.version

  const bundled = parseReleaseVersion(input.version)

  if (!bundled) return input.version

  return (running: string) => {
    const version = parseReleaseVersion(running)

    if (!version) return running === input.version

    const coreOrder = compareIdentifiers(version.core, bundled.core)

    if (coreOrder !== 0) return coreOrder > 0

    // A final release outranks every prerelease with the same core version.
    if (version.prerelease.length === 0) return true

    if (bundled.prerelease.length === 0) return false

    return compareIdentifiers(version.prerelease, bundled.prerelease) >= 0
  }
}

function parseReleaseVersion(version: string) {
  const match = semverPattern.exec(version)

  if (!match || (match[1] === "0" && match[2] === "0" && match[3] === "0")) return

  const prerelease = match[4]?.split(".") ?? []

  if (prerelease.some((identifier) => /^0\d+$/.test(identifier))) return

  return { core: match.slice(1, 4), prerelease }
}

function compareIdentifiers(left: string[], right: string[]) {
  for (const [index, first] of left.entries()) {
    const second = right[index]

    if (second === undefined) return 1

    if (first === second) continue

    const firstNumeric = /^\d+$/.test(first)
    const secondNumeric = /^\d+$/.test(second)

    if (firstNumeric !== secondNumeric) return firstNumeric ? -1 : 1

    if (firstNumeric && first.length !== second.length) return first.length - second.length

    return first < second ? -1 : 1
  }

  return left.length - right.length
}

// Retrying on timeout can also replace a server stuck in a migration longer than 120 s, which is accepted.
export function shouldRetryEnsure(version: DiscoverOptions["version"], message: string) {
  if (version !== undefined) return false

  return (
    message === "Background service failed to start" ||
    message === "Timed out waiting for the background service to start"
  )
}

export function stageName(version: string, arch = process.arch) {
  return `${version}-${arch}`.replace(/[^a-zA-Z0-9._-]/g, "-")
}

export function keptStages(bundledVersion: string, runningVersion?: string, arch = process.arch) {
  const stages = [stageName(bundledVersion, arch)]

  if (runningVersion && runningVersion !== bundledVersion) stages.push(stageName(runningVersion, arch))

  return stages
}
