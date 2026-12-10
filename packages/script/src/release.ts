import semver from "semver"
import { channelName, explicitChannel, parseForkVersion } from "./version.js"

export const REPOSITORY = "shuv1337/shuvcode"
export const REF = "integration-v2"
export const PACKAGE = "shuvcode"

/**
 * The `gh` arguments that dispatch the fork's publish workflow, with the effective channel. Releases only run from
 * `integration-v2` on the fork, and the workflow takes only `version`, `channel` and `desktop`. The channel defaults
 * to `latest` only when none is given. The version is dispatched exactly as given, so it must already be canonical:
 * `<upstream>-shuv.<n>` on any channel, or a preview build `0.0.0-<channel>-<build>` on that channel when it isn't
 * `latest`.
 */
export function publishDispatch(input: {
  readonly version: string
  readonly channel?: string
  readonly desktop?: boolean
}) {
  const channel = input.channel === undefined ? "latest" : explicitChannel(input.channel)
  if (channel === undefined) throw new Error("The channel must not be empty; leave it out to release on latest")
  // npm refuses a dist-tag that is also a valid SemVer range, such as `1` or `2.x`.
  if (semver.validRange(channel) !== null)
    throw new Error(
      `The channel must be a dist-tag name such as beta, not a version range, got ${JSON.stringify(channel)}`,
    )
  if (semver.valid(input.version) !== input.version || !forkVersion(input.version, channel))
    throw new Error(
      channel === "latest"
        ? `Releases on latest must be <upstream>-shuv.<n>, got ${JSON.stringify(input.version)}`
        : `Releases on ${channel} must be <upstream>-shuv.<n> or 0.0.0-${channelName(channel)}-<build>, got ${JSON.stringify(input.version)}`,
    )
  return {
    channel,
    args: [
      "workflow",
      "run",
      "publish.yml",
      "--repo",
      REPOSITORY,
      "--ref",
      REF,
      "-f",
      `version=${input.version}`,
      "-f",
      `channel=${channel}`,
      "-f",
      `desktop=${input.desktop ?? true}`,
    ],
  }
}

/** Fails unless `version` is greater than the version npm's `latest` dist-tag of the fork's package points at. */
export async function assertNewerThanLatest(version: string, fetch: typeof globalThis.fetch = globalThis.fetch) {
  const response = await fetch(`https://registry.npmjs.org/${PACKAGE}/latest`)
  // A package never published has no latest to stay above.
  if (response.status === 404) return
  if (!response.ok) throw new Error(`npm registry answered ${response.status} for ${PACKAGE}@latest`)
  const data: unknown = await response.json()
  if (typeof data !== "object" || data === null || !("version" in data) || typeof data.version !== "string")
    throw new Error(`Unexpected npm registry response for ${PACKAGE}@latest`)
  if (!semver.gt(version, data.version)) throw new NotNewerError(version, data.version)
}

/** The version is not above the one npm's `latest` already has; a registry that can't be read fails otherwise. */
export class NotNewerError extends Error {
  constructor(version: string, latest: string) {
    super(`${version} is not newer than ${PACKAGE}@latest (${latest})`)
  }
}

function forkVersion(version: string, channel: string) {
  if (parseForkVersion(version)) return true
  if (channel === "latest") return false
  const preview = `0.0.0-${channelName(channel)}-`
  return version.startsWith(preview) && /^\d+(\.\d+)?$/.test(version.slice(preview.length))
}
