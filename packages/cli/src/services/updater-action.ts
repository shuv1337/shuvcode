export type Policy = "disable" | "notify" | "auto"
export type Action = "none" | "notify" | "auto"

const maximumComponent = "9007199254740991"
const versionPattern =
  /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function action(current: string, latest: string, policy: Policy): Action {
  if (policy === "disable") return "none"
  const currentVersion = parseReleaseVersion(current)
  const latestVersion = parseReleaseVersion(latest)
  if (!currentVersion || !latestVersion || sameRelease(currentVersion, latestVersion)) return "none"
  return policy
}

export function parseReleaseVersion(input: string) {
  if (input.length > 256) return
  const match = input.trim().match(versionPattern)
  if (!match) return
  if ([match[1], match[2], match[3]].some(invalidComponent)) return
  if (
    match[4]
      ?.split(".")
      .some((identifier) => identifier.length > 1 && identifier.startsWith("0") && /^[0-9]+$/.test(identifier))
  )
    return
  return {
    major: match[1],
    core: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4]?.split(".") ?? [],
  }
}

/** Orders two release versions by semver precedence; undefined when either is not a release version. */
export function compareReleases(left: string, right: string) {
  const a = parseReleaseVersion(left)
  const b = parseReleaseVersion(right)
  if (!a || !b) return
  const core = compareIdentifiers(a.core.split("."), b.core.split("."))
  if (core !== 0) return core
  // A release outranks its own prereleases; between prereleases, the one that runs out of identifiers first is lower.
  if (a.prerelease.length === 0 || b.prerelease.length === 0)
    return Math.sign(b.prerelease.length - a.prerelease.length)
  return compareIdentifiers(a.prerelease, b.prerelease) || Math.sign(a.prerelease.length - b.prerelease.length)
}

function compareIdentifiers(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  return (
    left
      .slice(0, right.length)
      .map((identifier, index) => {
        const other = right[index]
        const numeric = /^[0-9]+$/.test(identifier)
        // Numeric identifiers rank below alphanumeric ones.
        if (numeric !== /^[0-9]+$/.test(other)) return numeric ? -1 : 1
        if (numeric) return Math.sign(Number(identifier) - Number(other))
        return identifier === other ? 0 : identifier < other ? -1 : 1
      })
      .find((order) => order !== 0) ?? 0
  )
}

function sameRelease(current: NonNullable<ReturnType<typeof parseReleaseVersion>>, latest: typeof current) {
  if (current.core !== latest.core || current.prerelease.length !== latest.prerelease.length) return false
  return current.prerelease.every((identifier, index) => {
    const other = latest.prerelease[index]
    if (identifier === other) return true
    // semver compares oversized numeric prerelease identifiers after numeric coercion.
    return /^[0-9]+$/.test(identifier) && /^[0-9]+$/.test(other) && Number(identifier) === Number(other)
  })
}

function invalidComponent(value: string) {
  if (value.length > 1 && value.startsWith("0")) return true
  if (value.length !== maximumComponent.length) return value.length > maximumComponent.length
  return value > maximumComponent
}
