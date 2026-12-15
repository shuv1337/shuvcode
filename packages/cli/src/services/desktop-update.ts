import { AppProcess } from "@opencode/util/process"
import { Effect, Exit, FileSystem, Option, Result, Schema, type Scope, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { open } from "node:fs/promises"
import path from "node:path"
import { compareReleases, parseReleaseVersion } from "./updater-action"

export const repository = "shuv1337/shuvcode"

// Desktop is released for stable builds only, so every asset named here is a production build.
export const channel = "latest"

// publish.yml builds one Desktop asset per entry and names it with `assetName`, so the names stay in step.
export const targets = [
  { name: "linux-x64", platform: "linux", arch: "x64", suffix: ".AppImage" },
  { name: "linux-arm64", platform: "linux", arch: "arm64", suffix: ".AppImage" },
  { name: "darwin-arm64", platform: "darwin", arch: "arm64", suffix: ".app.tar.gz" },
  { name: "windows-x64", platform: "win32", arch: "x64", suffix: "-setup.exe" },
] as const

/** The production app bundle, its identifier, and the file inside it that records the release it was built for. */
export const bundle = "Shuvcode.app"
// Matches the production app id in packages/desktop/apps/desktop/scripts/build-app.sh.
export const bundleID = "dev.shuv.shuvcode.desktop"
export const bundledVersion = path.join("Contents", "Resources", "shuvcode-cli.version")

// Production builds are versioned <upstream>-shuv.<n>; preview builds are 0.0.0-<channel>-<build>.
const forkVersion = /^\d+\.\d+\.\d+-shuv\.\d+$/

export function isRelease(version: string) {
  return forkVersion.test(version)
}
// A production AppImage is named after its release, as the release asset is; AppImageLauncher adds the hash.
const appImage = /^shuvcode-desktop-(\d+\.\d+\.\d+-shuv\.\d+)(?:-linux-(x64|arm64))?(?:_[0-9a-f]{32})?\.AppImage$/

function appImageVersion(name: string, arch: string) {
  const match = appImage.exec(name)
  if (match && (!match[2] || match[2] === arch)) return match[1]
}

export interface Host {
  readonly platform: string
  readonly arch: string
  /** The `shuvcode-desktop` launcher, which on Linux links to the installed AppImage. */
  readonly launcher: string
  /** AppImage and bundle search directories, or candidate install roots on Windows. */
  readonly directories: ReadonlyArray<string>
  readonly windowsRegistry: Effect.Effect<{ installLocation?: string; displayVersion?: string }, Error>
  readonly installWindows: (installer: string, directory: string, log: string) => Effect.Effect<void, Error>
  /** Where the last refresh is recorded. A refreshed AppImage keeps its file name, which then names an older release. */
  readonly record: string
  /** Held for the whole refresh, so two upgrades cannot replace the app at once. */
  readonly lock: Effect.Effect<void, Error, Scope.Scope>
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /** Unpacks a `.tar.gz` archive into an existing directory. */
  readonly extract: (archive: string, directory: string) => Effect.Effect<void, Error>
}

/** An install proven to be production Shuvcode Desktop, with the release its name or bundle says it is. */
export type Install =
  | { readonly type: "appimage"; readonly path: string; readonly version: string }
  | { readonly type: "bundle"; readonly path: string; readonly version: string }
  | { readonly type: "windows"; readonly path: string; readonly version: string }
  | { readonly type: "unsupported"; readonly message: string }

export type Result =
  | { readonly type: "absent" }
  | { readonly type: "skipped"; readonly message: string }
  | { readonly type: "current"; readonly path: string }
  | { readonly type: "updated"; readonly path: string }

const Refreshes = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ path: Schema.String, version: Schema.String, sha256: Schema.String })),
)

export function assetName(version: string, target: (typeof targets)[number]) {
  return `shuvcode-desktop-${version}-${target.name}${target.suffix}`
}

const minWindowsSetupBytes = 10 * 1024 * 1024

/** Check the DOS, COFF and optional headers without loading the embedded Desktop payload. */
export async function verifyWindowsSetup(file: string) {
  const handle = await open(file, "r")
  try {
    const size = (await handle.stat()).size
    if (size < minWindowsSetupBytes) throw new Error(`${file}: Windows setup is smaller than 10 MiB`)
    const dos = Buffer.alloc(64)
    const pe = Buffer.alloc(26)
    if ((await handle.read(dos, 0, dos.length, 0)).bytesRead !== dos.length)
      throw new Error(`${file}: incomplete Windows setup DOS header`)
    const offset = dos.readUInt32LE(0x3c)
    if (dos.readUInt16LE() !== 0x5a4d || offset < dos.length || offset > size - pe.length)
      throw new Error(`${file}: invalid Windows setup DOS header`)
    if ((await handle.read(pe, 0, pe.length, offset)).bytesRead !== pe.length)
      throw new Error(`${file}: incomplete Windows setup PE header`)
    const optional = pe.readUInt16LE(20)
    const flags = pe.readUInt16LE(22)
    if (
      pe.readUInt32LE() !== 0x4550 ||
      pe.readUInt16LE(4) !== 0x8664 ||
      optional < 240 ||
      offset + 24 + optional > size ||
      !(flags & 0x0002) ||
      flags & 0x2000 ||
      pe.readUInt16LE(24) !== 0x020b
    )
      throw new Error(`${file}: expected an x64 PE32+ executable`)
  } finally {
    await handle.close()
  }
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

/** The bundle identifier in an XML `Info.plist`. */
export function bundleIdentifier(plist: string) {
  return /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
}

/** The short version in an XML `Info.plist`. */
export function bundleVersion(plist: string) {
  return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
}

/** Unpacks a `.tar.gz` archive with the system tar, keeping the symlinks and modes an app bundle depends on. */
export const unpack = Effect.fn("cli.desktop-update.unpack")(function* (archive: string, directory: string) {
  const appProcess = yield* AppProcess.Service
  const result = yield* appProcess.run(ChildProcess.make("tar", ["-xpzf", archive, "-C", directory]), {
    timeout: "5 minutes",
    maxOutputBytes: 100_000,
    maxErrorBytes: 100_000,
  })
  if (result.exitCode !== 0)
    return yield* Effect.fail(
      new Error(`tar exited with code ${result.exitCode}: ${result.stderr.toString("utf8").trim()}`),
    )
})

const unsupported = (message: string) => ({ type: "unsupported", message }) satisfies Install

const isType = (file: string, type: FileSystem.File.Type) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.stat(file).pipe(
      Effect.map((info) => info.type === type),
      Effect.orElseSucceed(() => false),
    )
  })

/** A directory that is not a link, carries the production bundle identifier, and records a release version. */
const inspectBundle = Effect.fnUntraced(function* (app: string) {
  const fs = yield* FileSystem.FileSystem
  const real = (yield* Effect.isFailure(fs.readLink(app))) && (yield* isType(app, "Directory"))
  if (!real) return unsupported(`${app} is not an app bundle, so it was left as it is.`)
  const plist = yield* fs.readFileString(path.join(app, "Contents", "Info.plist")).pipe(Effect.orElseSucceed(() => ""))
  const id = bundleIdentifier(plist)
  if (id !== bundleID)
    return unsupported(
      `${app} is not the production Shuvcode Desktop app (bundle identifier ${id ?? "unknown"}), so it was left as it is.`,
    )
  const short = bundleVersion(plist)
  if (short && isRelease(short)) return { type: "bundle", path: app, version: short } satisfies Install
  // Legacy Electron bundles may report a version without the fork suffix in Info.plist.
  const version = (yield* fs.readFileString(path.join(app, bundledVersion)).pipe(Effect.orElseSucceed(() => ""))).trim()
  if (!isRelease(version))
    return unsupported(`${app} does not record which Shuvcode release it is, so it was left as it is.`)
  return { type: "bundle", path: app, version } satisfies Install
})

const receipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      app: Schema.Literal("shuvcode"),
      artifact: Schema.Literal("desktop"),
      channel: Schema.Literal("stable"),
      method: Schema.Literal("direct"),
      root: Schema.String,
    }),
  ),
)

const windowsKey = (dir: string) => path.win32.normalize(dir).replace(/\\$/, "").toLowerCase()

export const locate = Effect.fnUntraced(function* (host: Host) {
  const fs = yield* FileSystem.FileSystem
  const present = (file: string) =>
    Effect.isSuccess(fs.readLink(file)).pipe(
      Effect.flatMap((link) => (link ? Effect.succeed(true) : fs.exists(file))),
      Effect.orElseSucceed(() => false),
    )
  if (host.platform === "win32") {
    const reg = yield* host.windowsRegistry
    const candidates = [...host.directories, ...(reg.installLocation ? [reg.installLocation] : [])].map((dir) => {
      // A trailing separator makes readLink follow the directory link. Keep the drive or share root intact.
      const root = path.win32.parse(dir).root
      return root + dir.slice(root.length).replace(/[\\/]+$/, "")
    })
    const roots = yield* Effect.filter(
      candidates.filter((dir) => path.isAbsolute(dir)),
      present,
    )
    const dirs = [...new Map(roots.map((dir) => [windowsKey(dir), dir])).values()]
    if (!dirs.length) return
    if (dirs.length > 1) return unsupported(`Found multiple Desktop install directories: ${dirs.join(", ")}.`)
    const dir = dirs[0]
    const exe = path.join(dir, "shuvcode-rune.exe")
    const manifest = path.join(dir, "install.json")
    const marker = path.join(dir, "shuvcode-cli.version")
    if (
      (yield* Effect.isSuccess(fs.readLink(dir))) ||
      !(yield* isType(dir, "Directory")) ||
      (yield* Effect.isSuccess(fs.readLink(exe))) ||
      !(yield* isType(exe, "File")) ||
      (yield* present(path.join(dir, "opencode-desktop.exe"))) ||
      (yield* present(path.join(dir, "OpenCode.exe"))) ||
      (yield* present(path.join(dir, "OpenCode Dev.exe"))) ||
      (yield* Effect.isSuccess(fs.readLink(manifest))) ||
      (yield* Effect.isSuccess(fs.readLink(marker)))
    )
      return unsupported(`${dir} is not a direct Shuvcode Desktop install.`)
    const info = receipt(yield* fs.readFileString(manifest).pipe(Effect.orElseSucceed(() => "")))
    if (Option.isNone(info) || windowsKey(info.value.root) !== windowsKey(dir))
      return unsupported(`${manifest} does not identify a stable Shuvcode Desktop install at ${dir}.`)
    const version = yield* fs.readFileString(marker).pipe(
      Effect.map((value) => value.trim()),
      Effect.orElseSucceed((error) =>
        error.reason._tag === "NotFound" && reg.installLocation && windowsKey(reg.installLocation) === windowsKey(dir)
          ? reg.displayVersion
          : undefined,
      ),
    )
    if (!version || !isRelease(version) || !parseReleaseVersion(version))
      return unsupported(`${dir} has no valid Shuvcode Desktop release version.`)
    return { type: "windows", path: dir, version } satisfies Install
  }
  if (host.platform === "darwin") {
    const bundles = yield* Effect.filter(
      host.directories.map((directory) => path.join(directory, bundle)),
      present,
    )
    if (bundles.length === 0) return
    if (bundles.length === 1) return yield* inspectBundle(bundles[0])
    return unsupported(
      `Found ${bundles.join(" and ")}. Keep one copy of ${bundle} so the upgrade knows which to update.`,
    )
  }
  if (host.platform !== "linux") return
  // Only this link is followed. A dangling one names nothing and is ignored like a missing launcher; anything else
  // there must be a link that leads to a regular file named as a production AppImage.
  const linked = yield* Effect.isSuccess(fs.readLink(host.launcher))
  const resolved = linked ? yield* Effect.result(fs.realPath(host.launcher)) : undefined
  if (resolved !== undefined && Result.isFailure(resolved) && resolved.failure.reason._tag !== "NotFound")
    return unsupported(`Could not follow ${host.launcher} to the Desktop AppImage it links to.`)
  const target = resolved !== undefined && Result.isSuccess(resolved) ? resolved.success : undefined
  if (target !== undefined || (!linked && (yield* present(host.launcher)))) {
    const version = target === undefined ? undefined : appImageVersion(path.basename(target), host.arch)
    if (target === undefined || version === undefined || !(yield* isType(target, "File")))
      return unsupported(`${host.launcher} does not link to a production Shuvcode Desktop AppImage.`)
    return { type: "appimage", path: target, version } satisfies Install
  }
  const images = (yield* Effect.forEach(host.directories, (directory) =>
    Effect.gen(function* () {
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []))
      // A link could lead anywhere, so only regular files in the directory itself count.
      return yield* Effect.filter(
        names.flatMap((name) => {
          const version = appImageVersion(name, host.arch)
          return version ? [{ type: "appimage", path: path.join(directory, name), version } satisfies Install] : []
        }),
        (image) =>
          Effect.isFailure(fs.readLink(image.path)).pipe(
            Effect.flatMap((regular) => (regular ? isType(image.path, "File") : Effect.succeed(false))),
          ),
      )
    }),
  )).flat()
  if (images.length === 0) return
  if (images.length === 1) return images[0]
  return unsupported(
    `Found ${images.length} Shuvcode Desktop AppImages (${images
      .map((image) => image.path)
      .sort()
      .join(", ")}). Keep one, or link ${host.launcher} to the one to update.`,
  )
})

/**
 * Brings an installed Shuvcode Desktop up to `version` from that release's Desktop asset. It never replaces anything
 * it has not proven to be the production app, and never an app that is already on `version` or newer. `onDownload`
 * runs once the asset is known to be needed, before the download starts.
 */
export const refresh = Effect.fn("cli.desktop-update.refresh")(function* (
  host: Host,
  version: string,
  onDownload: (name: string) => void = () => {},
) {
  const fs = yield* FileSystem.FileSystem
  if (!parseReleaseVersion(version)) return yield* Effect.fail(new Error(`Invalid version: ${version}`))
  yield* host.lock
  const install = yield* locate(host)
  if (!install) return { type: "absent" } satisfies Result
  if (install.type === "unsupported") return { type: "skipped", message: install.message } satisfies Result
  const release = asset(version, host.platform, host.arch)
  if (!release)
    return {
      type: "skipped",
      message: `Shuvcode publishes no Desktop build for ${host.platform} ${host.arch}, so ${install.path} was left as it is.`,
    } satisfies Result

  const digest = (file: string) =>
    Effect.gen(function* () {
      const hash = createHash("sha256")
      yield* fs.stream(file).pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))))
      return hash.digest("hex")
    })
  // What the install is right now. An AppImage's own name goes stale once it is refreshed in place, so the record of
  // that refresh wins. A record only counts while the file still has the digest it names, which also makes it proof
  // that the file is a Shuvcode release this command installed.
  const standing = Effect.fnUntraced(function* (current: Exclude<Install, { type: "unsupported" }>) {
    if (current.type === "bundle") return { installed: current.version, sha256: undefined, known: [] }
    if (current.type === "windows")
      return { installed: current.version, sha256: yield* digest(path.join(current.path, "install.json")), known: [] }
    const sha256 = yield* digest(current.path)
    const refreshes = Option.getOrElse(
      Schema.decodeUnknownOption(Refreshes)(yield* fs.readFileString(host.record).pipe(Effect.orElseSucceed(() => ""))),
      () => [],
    )
    const known = refreshes.filter(
      (item) => item.path === current.path && item.sha256 === sha256 && forkVersion.test(item.version),
    )
    return { installed: known[0]?.version ?? current.version, sha256, known }
  })
  // Records that the file at the install path with this digest is `version`, beside what is known about the file
  // that is there now.
  const remember = (sha256: string, known: ReadonlyArray<(typeof Refreshes.Type)[number]>) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(host.record), { recursive: true })
      yield* fs.writeFileString(
        `${host.record}.tmp`,
        JSON.stringify([{ path: install.path, version, sha256 }, ...known]),
      )
      yield* fs.rename(`${host.record}.tmp`, host.record)
    })
  const settled = (installed: string) => {
    const order = compareReleases(installed, version)
    if (order === undefined || order < 0) return
    if (order === 0) return { type: "current", path: install.path } satisfies Result
    return {
      type: "skipped",
      message: `${install.path} is Shuvcode Desktop ${installed}, newer than ${version}, so it was left as it is.`,
    } satisfies Result
  }

  const before = yield* standing(install)
  const done = settled(before.installed)
  if (done) return done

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

  // The digest a release publishes for one of its assets, or nothing when the release has no such asset.
  const published = Effect.fnUntraced(function* (item: { readonly name: string; readonly checksum: string }) {
    const response = yield* request(item.checksum, 30_000)
    if (response.status === 404) {
      yield* cancel(response)
      return undefined
    }
    if (!response.ok) {
      yield* cancel(response)
      return yield* Effect.fail(new Error(`GitHub returned HTTP ${response.status} for ${item.checksum}`))
    }
    const sha256 = parseChecksum(
      yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new Error(`Could not read ${item.checksum}`, { cause }),
      }),
      item.name,
    )
    if (!sha256) return yield* Effect.fail(new Error(`${item.checksum} has no SHA-256 for ${item.name}`))
    return sha256
  })

  const expected = yield* published(release)
  if (!expected)
    return {
      type: "skipped",
      message: `Release v${version} has no Desktop asset ${release.name}, so ${install.path} was left as it is.`,
    } satisfies Result

  // The file is this release already, whatever its name says.
  if (install.type === "appimage" && before.sha256 === expected) {
    yield* remember(expected, []).pipe(Effect.ignore)
    return { type: "current", path: install.path } satisfies Result
  }

  // A file name proves nothing. An AppImage is replaced only when its contents are a Shuvcode release: one an
  // earlier refresh installed, or the release its name claims, by the checksum published with that release.
  if (install.type === "appimage" && before.known.length === 0) {
    const claimed = asset(install.version, host.platform, host.arch)
    const proof = claimed ? yield* published(claimed).pipe(Effect.orElseSucceed(() => undefined)) : undefined
    if (proof !== before.sha256)
      return {
        type: "skipped",
        message: `${install.path} could not be verified as Shuvcode Desktop ${install.version}: its contents match neither an earlier refresh nor the checksum published with that release. It was left as it is.`,
      } satisfies Result
  }

  onDownload(release.name)
  // Stage beside the install so the final rename stays on one filesystem. The download is a plain file in a hidden
  // directory, which AppImageLauncher's watch on ~/Applications does not pick up as a new AppImage.
  const staging = yield* fs.makeTempDirectoryScoped({
    directory: install.type === "windows" ? undefined : path.dirname(install.path),
    prefix: ".shuvcode-desktop-",
  })
  const download = path.join(staging, install.type === "windows" ? "setup.exe" : "download")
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

  if (install.type === "windows")
    yield* Effect.tryPromise({
      try: () => verifyWindowsSetup(download),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(`Invalid Windows setup: ${release.name}`, { cause }),
    })
  const next = path.join(staging, "unpacked", bundle)
  if (install.type === "bundle") {
    yield* fs.makeDirectory(path.dirname(next))
    yield* host.extract(download, path.dirname(next))
    const unpacked = yield* inspectBundle(next)
    if (unpacked.type !== "bundle" || unpacked.version !== version)
      return yield* Effect.fail(
        new Error(
          `${release.name} does not hold ${bundle} ${version}: ${unpacked.type === "bundle" ? `found ${unpacked.version}` : unpacked.message}`,
        ),
      )
  }

  // The download took a while. Replace only the install that was examined before it, exactly as it was then.
  const again = yield* locate(host)
  const after = again && again.type === install.type && again.path === install.path ? yield* standing(again) : undefined
  if (!after || after.installed !== before.installed || after.sha256 !== before.sha256)
    return {
      type: "skipped",
      message: `${install.path} changed while its update was downloading, so it was left as it is. Run shuvcode upgrade again.`,
    } satisfies Result

  if (install.type === "windows") {
    yield* host.installWindows(download, install.path, path.join(staging, "setup.log"))
    // --updated can exit successfully when the original installation is gone.
    const updated = yield* locate(host)
    if (
      updated?.type !== "windows" ||
      windowsKey(updated.path) !== windowsKey(install.path) ||
      updated.version !== version
    )
      return yield* Effect.fail(
        new Error(`Windows setup did not install Shuvcode Desktop ${version} at ${install.path}.`),
      )
    return { type: "updated", path: install.path } satisfies Result
  }

  if (install.type === "appimage") {
    // Keep the install's permissions. One nobody can run only gains execute for its owner.
    const mode = (yield* fs.stat(install.path)).mode & 0o777
    yield* fs.chmod(download, mode & 0o111 ? mode : mode | 0o100)
    // Recorded before the swap, and the swap does not happen without it: a refreshed AppImage that nothing vouches
    // for would never be refreshed again. Until the new file is in place its digest matches nothing, so the entry
    // says nothing about the file that is still there.
    yield* remember(expected, before.known).pipe(
      Effect.mapError(
        (cause) =>
          new Error(`Could not record the refresh in ${host.record}, so ${install.path} was left as it is.`, { cause }),
      ),
    )
    yield* fs.rename(download, install.path)
    return { type: "updated", path: install.path } satisfies Result
  }

  // A directory cannot be renamed over another, so the old bundle is moved aside first. It is parked outside the
  // staging directory, which is deleted when this ends, and the swap cannot be interrupted halfway: whatever
  // happens, one of the two bundles ends up at the install path, and the old one is deleted only once the new one
  // is there. Should putting the old one back fail too, it stays parked and the error says where.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const parking = yield* fs.makeTempDirectory({
        directory: path.dirname(install.path),
        prefix: ".shuvcode-desktop-previous-",
      })
      const previous = path.join(parking, bundle)
      const discard = fs.remove(parking, { recursive: true }).pipe(Effect.ignore)
      yield* fs.rename(install.path, previous).pipe(Effect.tapError(() => discard))
      const moved = yield* Effect.exit(fs.rename(next, install.path))
      if (Exit.isSuccess(moved)) return yield* discard
      yield* fs
        .rename(previous, install.path)
        .pipe(
          Effect.mapError(
            (cause) =>
              new Error(
                `The update failed and ${install.path} could not be put back. Your app is at ${previous}; move it back to ${install.path}.`,
                { cause },
              ),
          ),
        )
      yield* discard
      return yield* moved
    }),
  )
  return { type: "updated", path: install.path } satisfies Result
}, Effect.scoped)

export * as DesktopUpdate from "./desktop-update"
