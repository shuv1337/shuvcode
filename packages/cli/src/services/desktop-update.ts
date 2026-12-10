import { Effect, FileSystem, Stream } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"

export const repository = "shuv1337/shuvcode"

// publish.yml builds one Desktop asset per entry and names it with `asset`, so the names stay in step.
export const targets = [
  { name: "linux-x64", platform: "linux", arch: "x64", extension: "AppImage" },
  { name: "darwin-arm64", platform: "darwin", arch: "arm64", extension: "app.tar.gz" },
] as const

/** The production app bundle, and the file inside it that records the release it was built for. */
export const bundle = "Shuvcode.app"
export const bundledVersion = path.join("Contents", "Resources", "shuvcode-cli.version")
const appImage = /^shuvcode-desktop(?:[-_.].*)?\.AppImage$/i

export interface Host {
  readonly platform: string
  readonly arch: string
  /** The `shuvcode-desktop` launcher, which on Linux links to the installed AppImage. */
  readonly launcher: string
  /** Directories that hold AppImages on Linux and app bundles on macOS. */
  readonly directories: ReadonlyArray<string>
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /** Unpacks a `.tar.gz` archive into an existing directory. */
  readonly extract: (archive: string, directory: string) => Effect.Effect<void, Error>
}

export type Install =
  | { readonly type: "appimage"; readonly path: string }
  | { readonly type: "bundle"; readonly path: string }
  | { readonly type: "unsupported"; readonly message: string }

export type Result =
  | { readonly type: "absent" }
  | { readonly type: "skipped"; readonly message: string }
  | { readonly type: "current"; readonly path: string }
  | { readonly type: "updated"; readonly path: string }

export function assetName(version: string, target: (typeof targets)[number]) {
  return `shuvcode-desktop-${version}-${target.name}.${target.extension}`
}

export function asset(version: string, platform: string, arch: string) {
  const target = targets.find((item) => item.platform === platform && item.arch === arch)
  if (!target) return
  const name = assetName(version, target)
  const url = `https://github.com/${repository}/releases/download/v${version}/${name}`
  return { name, url, checksum: `${url}.sha256` }
}

/** Reads one file's digest from `sha256sum` output. */
export function parseChecksum(text: string, name: string) {
  return text
    .split("\n")
    .map((line) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim()))
    .find((match) => match?.[2] === name)?.[1]
    .toLowerCase()
}

export const locate = Effect.fnUntraced(function* (host: Host) {
  const fs = yield* FileSystem.FileSystem
  if (host.platform === "darwin") {
    const bundles = yield* Effect.filter(
      host.directories.map((directory) => path.join(directory, bundle)),
      (candidate) => fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
    )
    if (bundles.length === 0) return
    if (bundles.length === 1) return { type: "bundle", path: bundles[0] } satisfies Install
    return {
      type: "unsupported",
      message: `Found ${bundles.join(" and ")}. Keep one copy of ${bundle} so the upgrade knows which to update.`,
    } satisfies Install
  }
  if (host.platform !== "linux") return
  // A dangling launcher link falls through to the directory scan.
  const launcher = yield* fs.realPath(host.launcher).pipe(Effect.orElseSucceed(() => undefined))
  if (launcher !== undefined) {
    if (appImage.test(path.basename(launcher))) return { type: "appimage", path: launcher } satisfies Install
    return {
      type: "unsupported",
      message: `${host.launcher} does not link to a Shuvcode Desktop AppImage.`,
    } satisfies Install
  }
  const images = (yield* Effect.forEach(host.directories, (directory) =>
    fs.readDirectory(directory).pipe(
      Effect.orElseSucceed((): string[] => []),
      Effect.map((names) => names.filter((name) => appImage.test(name)).map((name) => path.join(directory, name))),
    ),
  ))
    .flat()
    .sort()
  if (images.length === 0) return
  if (images.length === 1) return { type: "appimage", path: images[0] } satisfies Install
  return {
    type: "unsupported",
    message: `Found ${images.length} Shuvcode Desktop AppImages (${images.join(", ")}). Keep one, or link ${host.launcher} to the one to update.`,
  } satisfies Install
})

/**
 * Brings an installed Shuvcode Desktop to `version` from that release's Desktop asset. `onDownload` runs once the
 * asset is known to be needed, before the download starts.
 */
export const refresh = Effect.fn("cli.desktop-update.refresh")(function* (
  host: Host,
  version: string,
  onDownload: (name: string) => void = () => {},
) {
  const fs = yield* FileSystem.FileSystem
  const install = yield* locate(host)
  if (!install) return { type: "absent" } satisfies Result
  if (install.type === "unsupported") return { type: "skipped", message: install.message } satisfies Result
  const release = asset(version, host.platform, host.arch)
  if (!release)
    return {
      type: "skipped",
      message: `Shuvcode publishes no Desktop build for ${host.platform} ${host.arch}, so ${install.path} was left as it is.`,
    } satisfies Result

  const readVersion = (app: string) =>
    fs.readFileString(path.join(app, bundledVersion)).pipe(
      Effect.map((text) => text.trim()),
      Effect.orElseSucceed(() => undefined),
    )
  if (install.type === "bundle" && (yield* readVersion(install.path)) === version)
    return { type: "current", path: install.path } satisfies Result

  const request = (url: string, timeout: number) =>
    Effect.tryPromise({
      try: (signal) =>
        host.fetch(url, {
          headers: { "User-Agent": "shuvcode" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        }),
      catch: (cause) => new Error(`Could not download ${url}`, { cause }),
    })
  const cancel = (response: Response) =>
    Effect.promise(() => response.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore)

  const checksums = yield* request(release.checksum, 30_000)
  if (checksums.status === 404) {
    yield* cancel(checksums)
    return {
      type: "skipped",
      message: `Release v${version} has no Desktop asset ${release.name}, so ${install.path} was left as it is.`,
    } satisfies Result
  }
  if (!checksums.ok) {
    yield* cancel(checksums)
    return yield* Effect.fail(new Error(`GitHub returned HTTP ${checksums.status} for ${release.checksum}`))
  }
  const expected = parseChecksum(
    yield* Effect.tryPromise({
      try: () => checksums.text(),
      catch: (cause) => new Error(`Could not read ${release.checksum}`, { cause }),
    }),
    release.name,
  )
  if (!expected) return yield* Effect.fail(new Error(`${release.checksum} has no SHA-256 for ${release.name}`))

  if (install.type === "appimage") {
    const installed = createHash("sha256")
    yield* fs.stream(install.path).pipe(Stream.runForEach((chunk) => Effect.sync(() => installed.update(chunk))))
    if (installed.digest("hex") === expected) return { type: "current", path: install.path } satisfies Result
  }

  onDownload(release.name)
  // Stage beside the install so the final rename stays on one filesystem. The download is a plain file in a hidden
  // directory, which AppImageLauncher's watch on ~/Applications does not pick up as a new AppImage.
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: path.dirname(install.path),
    prefix: ".shuvcode-desktop-",
  })
  const download = path.join(staging, "download")
  const response = yield* request(release.url, 30 * 60_000)
  const body = response.body
  if (!response.ok || !body) {
    yield* cancel(response)
    return yield* Effect.fail(new Error(`GitHub returned HTTP ${response.status} for ${release.url}`))
  }
  const received = createHash("sha256")
  yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: (cause) => new Error(`Could not download ${release.url}`, { cause }),
  }).pipe(
    Stream.tap((chunk) => Effect.sync(() => received.update(chunk))),
    Stream.run(fs.sink(download)),
  )
  const actual = received.digest("hex")
  if (actual !== expected)
    return yield* Effect.fail(
      new Error(`${release.name} failed its SHA-256 check: expected ${expected}, received ${actual}`),
    )

  if (install.type === "appimage") {
    yield* fs.chmod(download, ((yield* fs.stat(install.path)).mode & 0o777) | 0o111)
    yield* fs.rename(download, install.path)
    return { type: "updated", path: install.path } satisfies Result
  }

  const unpacked = path.join(staging, "unpacked")
  yield* fs.makeDirectory(unpacked)
  yield* host.extract(download, unpacked)
  const next = path.join(unpacked, bundle)
  const found = yield* readVersion(next)
  if (found !== version)
    return yield* Effect.fail(
      new Error(`${release.name} holds ${found ? `${bundle} ${found}` : `no ${bundle}`}, expected ${version}`),
    )
  // A directory cannot be renamed over another, so move the old bundle aside and put it back if the swap fails.
  const previous = path.join(staging, "previous.app")
  yield* fs.rename(install.path, previous)
  yield* fs
    .rename(next, install.path)
    .pipe(Effect.tapError(() => fs.rename(previous, install.path).pipe(Effect.ignore)))
  return { type: "updated", path: install.path } satisfies Result
}, Effect.scoped)

export * as DesktopUpdate from "./desktop-update"
