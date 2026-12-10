import semver from "semver"
import { explicitChannel, parseForkVersion } from "./version.js"

export const REPOSITORY = "shuv1337/shuvcode"
export const REF = "integration-v2"

/**
 * The `gh` arguments that dispatch the fork's publish workflow. Releases only run from `integration-v2` on the fork,
 * and the workflow takes only `version`, `channel` and `desktop`. A `latest` release must be `<base>-shuv.<n>`, and no
 * channel takes a bare upstream version.
 */
export function publishDispatch(input: {
  readonly version: string
  readonly channel?: string
  readonly desktop?: boolean
}) {
  const channel = explicitChannel(input.channel) ?? "latest"
  if (channel === "latest" && !parseForkVersion(input.version))
    throw new Error(`Releases on latest must be <upstream>-shuv.<n>, got ${JSON.stringify(input.version)}`)
  if (!semver.parse(input.version)?.prerelease.length)
    throw new Error(`Release versions must be semver with a prerelease part, got ${JSON.stringify(input.version)}`)
  return [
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
  ]
}
