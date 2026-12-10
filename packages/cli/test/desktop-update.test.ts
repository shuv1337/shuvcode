import { NodeServices } from "@effect/platform-node"
import { describe, expect, test } from "bun:test"
import { Effect, FileSystem, PlatformError } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { DesktopUpdate } from "../src/services/desktop-update"
import { testEffect } from "../../core/test/lib/effect"

const it = testEffect(NodeServices.layer)
// Creating a symlink needs a privilege Windows accounts usually lack.
const unix = process.platform === "win32" ? it.live.skip : it.live

const version = "2.5.1-shuv.1"
const download = `https://github.com/shuv1337/shuvcode/releases/download/v${version}`
const linux = `shuvcode-desktop-${version}-linux-x64.AppImage`
const mac = `shuvcode-desktop-${version}-darwin-arm64.app.tar.gz`
const sha256 = (content: string) => createHash("sha256").update(content).digest("hex")
const published = (name: string, content: string) => ({
  [`${download}/${name}`]: content,
  [`${download}/${name}.sha256`]: `${sha256(content)}  ${name}\n`,
})

// Serves release files by URL; a number is an HTTP error status and anything unlisted is a 404.
function github(files: Record<string, string | number> = {}) {
  const requests: string[] = []
  return {
    requests,
    fetch: async (url: string) => {
      requests.push(url)
      const file = files[url]
      if (file === undefined) return new Response("Not Found", { status: 404 })
      if (typeof file === "number") return new Response("failed", { status: file })
      return new Response(file)
    },
  }
}

const fixture = (input: {
  readonly platform: string
  readonly arch?: string
  readonly files?: Record<string, string | number>
  readonly archive?: Record<string, string>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "opencode-desktop-update-" }))
    const applications = path.join(root, "Applications")
    const system = path.join(root, "system", "Applications")
    yield* fs.makeDirectory(applications, { recursive: true })
    yield* fs.makeDirectory(system, { recursive: true })
    yield* fs.makeDirectory(path.join(root, "bin"), { recursive: true })
    const release = github(input.files)
    const host: DesktopUpdate.Host = {
      platform: input.platform,
      arch: input.arch ?? (input.platform === "darwin" ? "arm64" : "x64"),
      launcher: path.join(root, "bin", "shuvcode-desktop"),
      directories: input.platform === "darwin" ? [system, applications] : [applications],
      fetch: release.fetch,
      // Stands in for tar: the downloaded bytes are not a real archive, so write the files it would hold.
      extract: (_, directory) =>
        Effect.forEach(Object.entries(input.archive ?? {}), ([file, content]) =>
          fs
            .makeDirectory(path.dirname(path.join(directory, file)), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(path.join(directory, file), content))),
        ).pipe(Effect.asVoid, Effect.orDie),
    }
    const bundle = (directory: string, bundled: string) =>
      Effect.gen(function* () {
        const app = path.join(directory, "Shuvcode.app")
        yield* fs.makeDirectory(path.join(app, "Contents", "Resources"), { recursive: true })
        yield* fs.writeFileString(path.join(app, "Contents", "Resources", "shuvcode-cli.version"), bundled)
        yield* fs.writeFileString(path.join(app, "Contents", "Info.plist"), `plist ${bundled}`)
        return app
      })
    return { fs, root, applications, system, host, requests: release.requests, bundle }
  })

const bundleFiles = (bundled: string) => ({
  "Shuvcode.app/Contents/Resources/shuvcode-cli.version": `${bundled}\n`,
  "Shuvcode.app/Contents/Info.plist": `plist ${bundled}`,
})

describe("desktop release assets", () => {
  test("names one asset per published target and none for other platforms", () => {
    expect(DesktopUpdate.asset(version, "linux", "x64")).toEqual({
      name: linux,
      url: `${download}/${linux}`,
      checksum: `${download}/${linux}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "darwin", "arm64")).toEqual({
      name: mac,
      url: `${download}/${mac}`,
      checksum: `${download}/${mac}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "linux", "arm64")).toBeUndefined()
    expect(DesktopUpdate.asset(version, "darwin", "x64")).toBeUndefined()
    expect(DesktopUpdate.asset(version, "win32", "x64")).toBeUndefined()
  })

  test("reads the named file's digest from sha256sum output", () => {
    const digest = sha256("app")
    expect(DesktopUpdate.parseChecksum(`${digest}  ${linux}\n`, linux)).toBe(digest)
    expect(
      DesktopUpdate.parseChecksum(`${sha256("other")}  other.AppImage\n${digest.toUpperCase()} *${linux}`, linux),
    ).toBe(digest)
    expect(DesktopUpdate.parseChecksum(`${digest}  other.AppImage\n`, linux)).toBeUndefined()
    expect(DesktopUpdate.parseChecksum(`not-a-digest  ${linux}\n`, linux)).toBeUndefined()
  })
})

describe("desktop install detection", () => {
  unix("follows the launcher link to an AppImageLauncher-renamed AppImage", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const image = path.join(
        test.applications,
        "shuvcode-desktop-2.4.4-shuv.1_3d127d5a71583da57287ce7e22224ecc.AppImage",
      )
      yield* test.fs.writeFileString(image, "old")
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop-2.4.3-shuv.1.AppImage"), "older")
      yield* test.fs.symlink(image, test.host.launcher)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "appimage", path: image })
    }),
  )

  it.live("finds the only Shuvcode AppImage among other apps", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      yield* test.fs.writeFileString(path.join(test.applications, "shuv2code-nightly_75da33c5.AppImage"), "other")
      yield* test.fs.writeFileString(path.join(test.applications, "Warp-x86_64.AppImage"), "other")
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "old")
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "appimage", path: image })
    }),
  )

  it.live("does not guess between several AppImages or accept a launcher that is not a link to one", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop-2.4.3-shuv.1.AppImage"), "a")
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop-2.4.4-shuv.1.AppImage"), "b")
      const several = yield* DesktopUpdate.locate(test.host)
      expect(several?.type).toBe("unsupported")
      expect(several).toMatchObject({ message: expect.stringContaining("Found 2 Shuvcode Desktop AppImages") })

      yield* test.fs.writeFileString(test.host.launcher, "#!/bin/sh\nexec electron .\n")
      const script = yield* DesktopUpdate.locate(test.host)
      expect(script).toEqual({
        type: "unsupported",
        message: `${test.host.launcher} does not link to a Shuvcode Desktop AppImage.`,
      })
    }),
  )

  it.live("finds the macOS app bundle, and refuses to pick between two copies", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin" })
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      const user = yield* test.bundle(test.applications, "2.4.4-shuv.1")
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "bundle", path: user })
      yield* test.bundle(test.system, "2.4.4-shuv.1")
      expect((yield* DesktopUpdate.locate(test.host))?.type).toBe("unsupported")
    }),
  )

  it.live("ignores platforms without a Desktop install layout", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "win32" })
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop.AppImage"), "old")
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "absent" })
      expect(test.requests).toEqual([])
    }),
  )
})

describe("desktop refresh", () => {
  it.live("replaces the AppImage in place after its checksum verifies", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux, "new app") })
      const image = path.join(test.applications, "shuvcode-desktop-2.4.4-shuv.1.AppImage")
      yield* test.fs.writeFileString(image, "old app")
      yield* test.fs.chmod(image, 0o750)
      const downloads: string[] = []

      const result = yield* DesktopUpdate.refresh(test.host, version, (name) => downloads.push(name))

      expect(result).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(image)).toBe("new app")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
      expect(test.requests).toEqual([`${download}/${linux}.sha256`, `${download}/${linux}`])
      expect(downloads).toEqual([linux])
      if (process.platform !== "win32") expect((yield* test.fs.stat(image)).mode & 0o777).toBe(0o751)
    }),
  )

  unix("keeps the launcher link pointing at the refreshed AppImage", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux, "new app") })
      const image = path.join(test.applications, "shuvcode-desktop-2.4.4-shuv.1_3d127d5a.AppImage")
      yield* test.fs.writeFileString(image, "old app")
      yield* test.fs.symlink(image, test.host.launcher)

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(test.host.launcher)).toBe("new app")
    }),
  )

  it.live("downloads nothing when the installed AppImage already matches the release", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux, "new app") })
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "new app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "current", path: image })
      expect(test.requests).toEqual([`${download}/${linux}.sha256`])
    }),
  )

  it.live("keeps the installed AppImage when the download fails its checksum", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "linux",
        files: { ...published(linux, "new app"), [`${download}/${linux}`]: "tampered" },
      })
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "old app")

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(Effect.flip)

      expect(error.message).toContain("failed its SHA-256 check")
      expect(yield* test.fs.readFileString(image)).toBe("old app")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
    }),
  )

  it.live("keeps the installed AppImage when the download is refused", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "linux",
        files: { ...published(linux, "new app"), [`${download}/${linux}`]: 503 },
      })
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "old app")

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(Effect.flip)

      expect(error.message).toContain("HTTP 503")
      expect(yield* test.fs.readFileString(image)).toBe("old app")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
    }),
  )

  it.live("skips a release that has no Desktop asset", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "old app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `Release v${version} has no Desktop asset ${linux}, so ${image} was left as it is.`,
      })
      expect(yield* test.fs.readFileString(image)).toBe("old app")
    }),
  )

  it.live("skips an install on an architecture without a published build", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", arch: "arm64", files: published(linux, "new app") })
      const image = path.join(test.applications, "shuvcode-desktop.AppImage")
      yield* test.fs.writeFileString(image, "old app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `Shuvcode publishes no Desktop build for linux arm64, so ${image} was left as it is.`,
      })
      expect(test.requests).toEqual([])
    }),
  )

  it.live("reports no install without contacting GitHub", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux, "new app") })
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "absent" })
      expect(test.requests).toEqual([])
    }),
  )

  it.live("swaps in the macOS bundle from the verified archive", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.system, "2.4.4-shuv.1")
      yield* test.fs.writeFileString(path.join(app, "Contents", "removed-in-new-version"), "stale")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: app })
      expect(yield* test.fs.readFileString(path.join(app, "Contents", "Info.plist"))).toBe(`plist ${version}`)
      expect(yield* test.fs.exists(path.join(app, "Contents", "removed-in-new-version"))).toBe(false)
      expect(yield* test.fs.readDirectory(test.system)).toEqual(["Shuvcode.app"])
      expect(test.requests).toEqual([`${download}/${mac}.sha256`, `${download}/${mac}`])
    }),
  )

  it.live("downloads nothing when the macOS bundle is already the release", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin", files: published(mac, "archive") })
      const app = yield* test.bundle(test.applications, `${version}\n`)

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "current", path: app })
      expect(test.requests).toEqual([])
    }),
  )

  it.live("keeps the macOS bundle when the archive holds another version", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles("2.5.0-shuv.1"),
      })
      const app = yield* test.bundle(test.applications, "2.4.4-shuv.1")

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(Effect.flip)

      expect(error.message).toContain(`holds Shuvcode.app 2.5.0-shuv.1, expected ${version}`)
      expect(yield* test.fs.readFileString(path.join(app, "Contents", "Info.plist"))).toBe("plist 2.4.4-shuv.1")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }),
  )

  it.live("puts the old macOS bundle back when the new one cannot be moved into place", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.applications, "2.4.4-shuv.1")

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...test.fs,
          rename: (from, to) =>
            to === app && from.includes("unpacked")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                  }),
                )
              : test.fs.rename(from, to),
        }),
        Effect.flip,
      )

      expect(error.message).toContain("PermissionDenied")
      expect(yield* test.fs.readFileString(path.join(app, "Contents", "Info.plist"))).toBe("plist 2.4.4-shuv.1")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }),
  )
})
