import { NodeServices } from "@effect/platform-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, FileSystem, PlatformError } from "effect"
import { ChildProcess } from "effect/process"
import { createHash } from "node:crypto"
import { symlink } from "node:fs/promises"
import path from "node:path"
import { DesktopUpdate } from "../src/services/desktop-update"
import { testEffect } from "../../core/test/lib/effect"
import { windowsSetup } from "./fixture/windows-setup"

const it = testEffect(NodeServices.layer)
// Symlinks need a privilege Windows accounts usually lack, and Windows keeps no POSIX modes.
const unix = process.platform === "win32" ? it.live.skip : it.live

const version = "2.5.1-shuv.1"
const older = "2.4.4-shuv.1"
const download = (release: string) => `https://github.com/shuv1337/shuvcode/releases/download/v${release}`
const linux = (release = version, arch = "x64") => `shuvcode-desktop-${release}-linux-${arch}.AppImage`
const mac = `shuvcode-desktop-${version}-darwin-arm64.app.tar.gz`
const windows = `shuvcode-desktop-${version}-windows-x64-setup.exe`
const production = "dev.shuv.shuvcode.desktop"
const sha256 = (content: string | Uint8Array) => createHash("sha256").update(content).digest("hex")
const published = (name: string, content: string, release = version) => ({
  [`${download(release)}/${name}`]: content,
  [`${download(release)}/${name}.sha256`]: `${sha256(content)}  ${name}\n`,
})

// The release an old install came from, which is what proves a file with its name is that Shuvcode build.
const installed = (content = "old app", release = older) => published(linux(release), content, release)

type Files = Record<string, string | Blob | number>

// A production bundle as electron-builder lays it out, reduced to what tells one release from another.
const bundleFiles = (bundled: string, id = production, short = "2.4.4"): Record<string, string> => ({
  "Shuvcode.app/Contents/Info.plist": `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>Shuvcode</string>
  <key>CFBundleIdentifier</key>
  <string>${id}</string>
  <key>CFBundleShortVersionString</key>
  <string>${short}</string>
</dict>
</plist>
`,
  "Shuvcode.app/Contents/Resources/shuvcode-cli.version": `${bundled}\n`,
  "Shuvcode.app/Contents/Resources/app.asar": `app ${bundled}`,
})

const fixture = (input: {
  readonly platform: string
  readonly arch?: string
  readonly files?: Files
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
    const write = (directory: string, files: Record<string, string>) =>
      Effect.forEach(Object.entries(files), ([file, content]) =>
        fs
          .makeDirectory(path.dirname(path.join(directory, file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(directory, file), content))),
      ).pipe(Effect.asVoid, Effect.orDie)
    // Serves release files by URL; a number is an HTTP error status and anything unlisted is a 404. `during` runs
    // while a request is in flight, standing in for whatever else happens on the machine meanwhile.
    const files: Files = { ...input.files }
    const events: string[] = []
    const during: Record<string, () => Promise<unknown>> = {}
    const host: DesktopUpdate.Host = {
      platform: input.platform,
      arch: input.arch ?? (input.platform === "darwin" ? "arm64" : "x64"),
      launcher: path.join(root, "bin", "shuvcode-desktop"),
      directories: input.platform === "darwin" ? [system, applications] : [applications],
      record: path.join(root, "state", "desktop-update.json"),
      lock: Effect.acquireRelease(
        Effect.sync(() => void events.push("lock")),
        () => Effect.sync(() => void events.push("unlock")),
      ),
      fetch: async (url) => {
        events.push(url)
        await during[url]?.()
        const file = files[url]
        if (file === undefined) return new Response("Not Found", { status: 404 })
        if (typeof file === "number") return new Response("failed", { status: file })
        return new Response(file)
      },
      // Stands in for tar: the downloaded bytes are not a real archive, so write the files it would hold.
      extract: (_, directory) => write(directory, input.archive ?? {}),
      windowsRegistry: Effect.succeed({}),
      installWindows: () => Effect.die("Unexpected Windows setup"),
    }
    const bundle = (directory: string, bundled: string, id?: string) =>
      write(directory, bundleFiles(bundled, id)).pipe(Effect.as(path.join(directory, "Shuvcode.app")))
    const asar = (app: string) => fs.readFileString(path.join(app, "Contents", "Resources", "app.asar"))
    return { fs, root, applications, system, host, files, events, during, write, bundle, asar }
  })

describe("desktop release assets", () => {
  test("names one asset per published target and none for other platforms", () => {
    expect(DesktopUpdate.asset(version, "linux", "x64")).toEqual({
      name: linux(),
      url: `${download(version)}/${linux()}`,
      checksum: `${download(version)}/${linux()}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "linux", "arm64")).toEqual({
      name: linux(version, "arm64"),
      url: `${download(version)}/${linux(version, "arm64")}`,
      checksum: `${download(version)}/${linux(version, "arm64")}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "darwin", "arm64")).toEqual({
      name: mac,
      url: `${download(version)}/${mac}`,
      checksum: `${download(version)}/${mac}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "darwin", "x64")).toBeUndefined()
    expect(DesktopUpdate.asset(version, "win32", "x64")).toEqual({
      name: windows,
      url: `${download(version)}/${windows}`,
      checksum: `${download(version)}/${windows}.sha256`,
    })
    expect(DesktopUpdate.asset(version, "win32", "arm64")).toBeUndefined()
  })

  test("reads the named file's digest from sha256sum output", () => {
    const digest = sha256("app")
    expect(DesktopUpdate.parseChecksum(`${digest}  ${linux()}\n`, linux())).toBe(digest)
    expect(
      DesktopUpdate.parseChecksum(`${sha256("other")}  other.AppImage\n${digest.toUpperCase()} *${linux()}`, linux()),
    ).toBe(digest)
    expect(DesktopUpdate.parseChecksum(`${digest}  other.AppImage\n`, linux())).toBeUndefined()
    expect(DesktopUpdate.parseChecksum(`not-a-digest  ${linux()}\n`, linux())).toBeUndefined()
  })
})

describe("desktop install detection", () => {
  unix("follows the launcher link to an AppImageLauncher-renamed AppImage", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const image = path.join(test.applications, `shuvcode-desktop-${older}_3d127d5a71583da57287ce7e22224ecc.AppImage`)
      yield* test.fs.writeFileString(image, "old")
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop-2.4.3-shuv.1.AppImage"), "older")
      yield* test.fs.symlink(image, test.host.launcher)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "appimage", path: image, version: older })
    }),
  )

  unix("accepts a launcher only when it links to a production AppImage", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const refused = {
        type: "unsupported",
        message: `${test.host.launcher} does not link to a production Shuvcode Desktop AppImage.`,
      } satisfies DesktopUpdate.Install
      // One production AppImage sits in the directory throughout: a launcher that is not proven hides it.
      yield* test.fs.writeFileString(path.join(test.applications, linux(older)), "old")

      yield* test.fs.writeFileString(test.host.launcher, "#!/bin/sh\nexec electron .\n")
      expect(yield* DesktopUpdate.locate(test.host)).toEqual(refused)

      const candidates = {
        "a preview build": path.join(test.applications, "shuvcode-desktop-0.0.0-dev-202612091900.AppImage"),
        "an unversioned build": path.join(test.applications, "shuvcode-desktop-linux-x86_64.AppImage"),
        "a directory": path.join(test.root, linux(older)),
      }
      yield* test.fs.writeFileString(candidates["a preview build"], "dev")
      yield* test.fs.writeFileString(candidates["an unversioned build"], "unknown")
      yield* test.fs.makeDirectory(candidates["a directory"])
      yield* Effect.forEach(Object.entries(candidates), ([label, target]) =>
        Effect.gen(function* () {
          yield* test.fs.remove(test.host.launcher)
          yield* test.fs.symlink(target, test.host.launcher)
          expect([label, yield* DesktopUpdate.locate(test.host)]).toEqual([label, refused])
        }),
      )

      // A dangling link names nothing, so the directory is searched as if there were no launcher.
      yield* test.fs.remove(test.host.launcher)
      yield* test.fs.symlink(path.join(test.root, "missing", linux(older)), test.host.launcher)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({
        type: "appimage",
        path: path.join(test.applications, linux(older)),
        version: older,
      })

      // A link that cannot be followed for any other reason, such as a loop, is not treated as dangling.
      const loop = path.join(test.root, "loop")
      yield* test.fs.symlink(`${loop}-b`, `${loop}-a`)
      yield* test.fs.symlink(`${loop}-a`, `${loop}-b`)
      yield* test.fs.remove(test.host.launcher)
      yield* test.fs.symlink(`${loop}-a`, test.host.launcher)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({
        type: "unsupported",
        message: `Could not follow ${test.host.launcher} to the Desktop AppImage it links to.`,
      })
    }),
  )

  it.live("finds the only production AppImage among other files", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const others = [
        "shuv2code-nightly_75da33c5.AppImage",
        "Warp-x86_64.AppImage",
        "shuvcode-desktop.AppImage",
        "shuvcode-desktop-linux-x86_64.AppImage",
        "shuvcode-desktop-0.0.0-dev-202612091900.AppImage",
        "shuvcode-desktop-2.4.4.AppImage",
        "shuvcode-desktop-2.4.4-shuv.1-linux-arm64.AppImage",
      ]
      yield* Effect.forEach(others, (name) => test.fs.writeFileString(path.join(test.applications, name), "other"))
      yield* test.fs.makeDirectory(path.join(test.applications, "shuvcode-desktop-2.4.2-shuv.1.AppImage"))
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()

      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old")
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "appimage", path: image, version: older })
    }),
  )

  it.live("ignores AppImages named for another architecture", () =>
    Effect.gen(function* () {
      for (const [arch, other] of [
        ["arm64", "x64"],
        ["x64", "arm64"],
      ]) {
        const test = yield* fixture({ platform: "linux", arch })
        yield* test.fs.writeFileString(path.join(test.applications, linux(older, other)), "other architecture")
        expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()

        const image = path.join(test.applications, linux(older, arch))
        yield* test.fs.writeFileString(image, "native architecture")
        expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "appimage", path: image, version: older })
      }
    }),
  )

  unix("does not follow a link found in the applications directory", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      const elsewhere = path.join(test.root, "elsewhere.AppImage")
      yield* test.fs.writeFileString(elsewhere, "someone else's file")
      yield* test.fs.symlink(elsewhere, path.join(test.applications, linux(older)))
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "absent" })
      expect(yield* test.fs.readFileString(elsewhere)).toBe("someone else's file")
    }),
  )

  it.live("does not guess between several production AppImages", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux" })
      yield* test.fs.writeFileString(path.join(test.applications, "shuvcode-desktop-2.4.3-shuv.1.AppImage"), "a")
      yield* test.fs.writeFileString(path.join(test.applications, linux(older)), "b")
      const several = yield* DesktopUpdate.locate(test.host)
      expect(several).toMatchObject({
        type: "unsupported",
        message: expect.stringContaining("Found 2 Shuvcode Desktop AppImages"),
      })
    }),
  )

  it.live("finds the production macOS bundle, and refuses to pick between two copies", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin" })
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      const user = yield* test.bundle(test.applications, older)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "bundle", path: user, version: older })
      yield* test.bundle(test.system, older)
      expect((yield* DesktopUpdate.locate(test.host))?.type).toBe("unsupported")
    }),
  )

  it.live("prefers the Rune plist version and accepts legacy Electron's marker", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin" })
      const app = yield* test.bundle(test.applications, older)
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "bundle", path: app, version: older })

      yield* test.write(test.applications, bundleFiles(older, production, version))
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "bundle", path: app, version })
      yield* test.fs.remove(path.join(app, "Contents", "Resources", "shuvcode-cli.version"))
      expect(yield* DesktopUpdate.locate(test.host)).toEqual({ type: "bundle", path: app, version })
    }),
  )

  it.live("refuses a macOS bundle it cannot prove is production Shuvcode", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin", files: published(mac, "archive") })
      const app = path.join(test.applications, "Shuvcode.app")
      const refused = (files: Record<string, string>) =>
        Effect.gen(function* () {
          yield* test.fs.remove(app, { recursive: true, force: true })
          yield* test.write(test.applications, files)
          const located = yield* DesktopUpdate.locate(test.host)
          // Nothing is downloaded for an app that is not proven, let alone replaced.
          expect(yield* DesktopUpdate.refresh(test.host, version)).toMatchObject({ type: "skipped" })
          return located?.type === "unsupported" ? located.message : located
        })
      const files = bundleFiles(older)
      const plist = "Shuvcode.app/Contents/Info.plist"
      const recorded = "Shuvcode.app/Contents/Resources/shuvcode-cli.version"

      expect(yield* refused(bundleFiles(older, "dev.shuv.shuvcode.desktop.dev"))).toContain(
        "bundle identifier dev.shuv.shuvcode.desktop.dev",
      )
      expect(yield* refused({ ...files, [plist]: "bplist00" })).toContain("bundle identifier unknown")
      expect(yield* refused({ [recorded]: older })).toContain("bundle identifier unknown")
      expect(yield* refused({ [plist]: files[plist] })).toContain("does not record which Shuvcode release")
      expect(yield* refused({ ...files, [recorded]: "0.0.0-dev-202612091900" })).toContain(
        "does not record which Shuvcode release",
      )
      expect(yield* refused({ "Shuvcode.app": "a file" })).toContain("is not an app bundle")
      expect(test.events.filter((event) => event.startsWith("https://"))).toEqual([])
    }),
  )

  unix("refuses a macOS bundle that is a link", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin", files: published(mac, "archive") })
      const real = yield* test.bundle(path.join(test.root, "elsewhere"), older)
      yield* test.fs.symlink(real, path.join(test.applications, "Shuvcode.app"))
      expect(yield* DesktopUpdate.locate(test.host)).toMatchObject({
        type: "unsupported",
        message: expect.stringContaining("is not an app bundle"),
      })
      expect(yield* DesktopUpdate.refresh(test.host, version)).toMatchObject({ type: "skipped" })
      expect(yield* test.asar(real)).toBe(`app ${older}`)
    }),
  )

  it.live("ignores platforms without a Desktop install layout", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "freebsd" })
      yield* test.fs.writeFileString(path.join(test.applications, linux(older)), "old")
      expect(yield* DesktopUpdate.locate(test.host)).toBeUndefined()
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "absent" })
      expect(test.events).toEqual(["lock", "unlock"])
    }),
  )
})

describe("Windows Desktop", () => {
  const url = `${download(version)}/${windows}`
  const receipt = (root: string) => ({
    root,
    app: "shuvcode",
    artifact: "desktop",
    channel: "stable",
    method: "direct",
  })
  const direct = Effect.gen(function* () {
    const test = yield* fixture({ platform: "win32" })
    const dir = path.join(test.applications, "Shuvcode Desktop")
    const host = { ...test.host, directories: [dir] }
    const marker = path.join(dir, "shuvcode-cli.version")
    const manifest = path.join(dir, "install.json")
    const exe = path.join(dir, "shuvcode-rune.exe")
    yield* test.write(dir, {
      "shuvcode-rune.exe": "loader",
      "shuvcode-cli.version": `${older}\n`,
      "install.json": JSON.stringify(receipt(dir)),
    })
    const serve = (bytes: Buffer<ArrayBuffer>) => {
      test.files[url] = new Blob([bytes])
      test.files[`${url}.sha256`] = `${sha256(bytes)}  ${windows}\n`
    }
    return { ...test, dir, host, marker, manifest, exe, serve }
  })

  it.live("finds a custom registered root and only trusts its display version when the marker is missing", () =>
    Effect.gen(function* () {
      const t = yield* direct
      const expected = { type: "windows", path: t.dir, version: older } satisfies DesktopUpdate.Install
      const reg = Effect.succeed({ installLocation: t.dir, displayVersion: version })
      const custom = { ...t.host, directories: [path.join(t.root, "absent")], windowsRegistry: reg }
      expect(yield* DesktopUpdate.locate(custom)).toEqual(expected)
      expect(yield* DesktopUpdate.locate({ ...t.host, windowsRegistry: reg })).toEqual(expected)
      yield* t.fs.writeFileString(t.manifest, JSON.stringify(receipt(t.dir.toUpperCase())))
      expect(yield* DesktopUpdate.locate(t.host)).toEqual(expected)
      yield* t.fs.writeFileString(t.marker, "2.5.0")
      expect((yield* DesktopUpdate.locate(custom))?.type).toBe("unsupported")
      yield* t.fs.remove(t.marker)
      expect(yield* DesktopUpdate.locate(custom)).toEqual({ ...expected, version })
      const stale = Effect.succeed({ installLocation: path.join(t.root, "missing"), displayVersion: version })
      expect((yield* DesktopUpdate.locate({ ...t.host, windowsRegistry: stale }))?.type).toBe("unsupported")
      expect((yield* DesktopUpdate.locate({ ...custom, directories: [t.system] }))?.type).toBe("unsupported")
      yield* t.fs.remove(t.dir, { recursive: true })
      expect(yield* DesktopUpdate.refresh(custom, version)).toEqual({ type: "absent" })
    }),
  )

  it.live("leaves foreign, incomplete and ambiguous installations alone without downloading", () =>
    Effect.gen(function* () {
      const t = yield* direct
      for (const change of [
        { app: "opencode" },
        { artifact: "cli" },
        { channel: "dev" },
        { method: "store" },
        { root: t.root },
      ]) {
        yield* t.fs.writeFileString(t.manifest, JSON.stringify({ ...receipt(t.dir), ...change }))
        expect((yield* DesktopUpdate.refresh(t.host, version)).type).toBe("skipped")
      }
      yield* t.fs.writeFileString(t.manifest, "{")
      expect((yield* DesktopUpdate.locate(t.host))?.type).toBe("unsupported")
      yield* t.fs.remove(t.manifest)
      expect((yield* DesktopUpdate.locate(t.host))?.type).toBe("unsupported")
      yield* t.fs.writeFileString(t.manifest, JSON.stringify(receipt(t.dir)))
      yield* t.fs.writeFileString(path.join(t.dir, "OpenCode.exe"), "upstream")
      expect((yield* DesktopUpdate.locate(t.host))?.type).toBe("unsupported")
      yield* t.fs.remove(path.join(t.dir, "OpenCode.exe"))
      yield* t.fs.remove(t.exe)
      expect((yield* DesktopUpdate.locate(t.host))?.type).toBe("unsupported")
      expect(t.events.every((event) => event === "lock" || event === "unlock")).toBe(true)
    }),
  )

  it.live("rejects a registered Windows install link even with trailing separators", () =>
    Effect.gen(function* () {
      const t = yield* direct
      const link = path.join(t.root, "linked")
      yield* Effect.promise(() => symlink(t.dir, link, process.platform === "win32" ? "junction" : "dir"))
      yield* t.fs.writeFileString(t.manifest, JSON.stringify(receipt(link)))
      for (const suffix of ["/", "\\", "\\//"]) {
        const windowsRegistry = Effect.succeed({ installLocation: link + suffix })
        const found = yield* DesktopUpdate.locate({ ...t.host, directories: [], windowsRegistry })
        expect(found?.type).toBe("unsupported")
      }
    }),
  )

  unix("rejects linked Windows install roots and launchers", () =>
    Effect.gen(function* () {
      const t = yield* direct
      const link = path.join(t.root, "linked")
      yield* t.fs.symlink(t.dir, link)
      yield* t.fs.writeFileString(t.manifest, JSON.stringify(receipt(link)))
      expect((yield* DesktopUpdate.locate({ ...t.host, directories: [link] }))?.type).toBe("unsupported")
      yield* t.fs.writeFileString(t.manifest, JSON.stringify(receipt(t.dir)))
      yield* t.fs.rename(t.exe, `${t.exe}.original`)
      yield* t.fs.symlink(`${t.exe}.original`, t.exe)
      expect((yield* DesktopUpdate.locate(t.host))?.type).toBe("unsupported")
    }),
  )

  it.live("runs verified setup under the lock and confirms the new release before reporting success", () =>
    Effect.gen(function* () {
      const t = yield* direct
      expect((yield* DesktopUpdate.refresh(t.host, older)).type).toBe("current")
      expect((yield* DesktopUpdate.refresh(t.host, "2.3.0-shuv.1")).type).toBe("skipped")
      expect((yield* DesktopUpdate.refresh({ ...t.host, arch: "arm64" }, version)).type).toBe("skipped")
      expect(t.events).toEqual(["lock", "unlock", "lock", "unlock", "lock", "unlock"])
      t.events.length = 0
      const bytes = windowsSetup()
      t.serve(bytes)
      const host: DesktopUpdate.Host = {
        ...t.host,
        installWindows: (file, directory, log) =>
          Effect.gen(function* () {
            expect(directory).toBe(t.dir)
            expect(file.endsWith(".exe")).toBe(true)
            expect(path.dirname(log)).toBe(path.dirname(file))
            expect(sha256(yield* t.fs.readFile(file))).toBe(sha256(bytes))
            t.events.push(file)
            yield* t.fs.writeFileString(t.marker, `${version}\n`)
          }),
      }
      expect(yield* DesktopUpdate.refresh(host, version, (name) => t.events.push(name))).toEqual({
        type: "updated",
        path: t.dir,
      })
      expect(t.events).toEqual(["lock", `${url}.sha256`, windows, url, expect.stringMatching(/setup\.exe$/), "unlock"])
      expect(yield* t.fs.exists(t.events[4])).toBe(false)
    }),
  )

  it.live("rejects missing, corrupt or wrong-architecture setup and checks the receipt again after download", () =>
    Effect.gen(function* () {
      const t = yield* direct
      expect((yield* DesktopUpdate.refresh(t.host, version)).type).toBe("skipped")
      t.files[`${url}.sha256`] = "bad"
      const failure = (host: DesktopUpdate.Host) => DesktopUpdate.refresh(host, version).pipe(Effect.flip)
      expect((yield* failure(t.host)).message).toContain("no SHA-256")
      const bytes = windowsSetup()
      bytes.writeUInt16LE(0xaa64, 132)
      t.serve(bytes)
      t.files[url] = "corrupt"
      expect((yield* failure(t.host)).message).toContain("failed its SHA-256")
      t.serve(bytes)
      expect((yield* failure(t.host)).message).toContain("PE32+")
      bytes.writeUInt16LE(0x8664, 132)
      t.serve(bytes)
      t.during[url] = () => Bun.write(t.manifest, JSON.stringify(receipt(t.dir), null, 2))
      expect((yield* DesktopUpdate.refresh(t.host, version)).type).toBe("skipped")
      t.during[url] = () => Bun.write(t.marker, version)
      expect((yield* DesktopUpdate.refresh(t.host, version)).type).toBe("skipped")
    }),
  )

  it.live("reports setup failure and a successful exit that left the old version installed", () =>
    Effect.gen(function* () {
      const t = yield* direct
      t.serve(windowsSetup())
      const run = (result: Effect.Effect<void, Error>) =>
        DesktopUpdate.refresh({ ...t.host, installWindows: () => result }, version).pipe(Effect.flip)
      expect((yield* run(Effect.fail(new Error("setup log: file in use")))).message).toContain("file in use")
      expect((yield* run(Effect.void)).message).toContain("did not install")
    }),
  )
})

describe("desktop refresh on Linux", () => {
  it.live("replaces the AppImage in place, under the lock, after its checksum verifies", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...installed() } })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      yield* test.fs.chmod(image, 0o750)
      const downloads: string[] = []

      const result = yield* DesktopUpdate.refresh(test.host, version, (name) => downloads.push(name))

      expect(result).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(image)).toBe("new app")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
      expect(test.events).toEqual([
        "lock",
        `${download(version)}/${linux()}.sha256`,
        `${download(older)}/${linux(older)}.sha256`,
        `${download(version)}/${linux()}`,
        "unlock",
      ])
      expect(downloads).toEqual([linux()])
      // The install's permissions carry over exactly: nobody gains access to the new file.
      if (process.platform !== "win32") expect((yield* test.fs.stat(image)).mode & 0o777).toBe(0o750)
    }),
  )

  unix("gives a non-executable install execute for its owner only", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...installed() } })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      yield* test.fs.chmod(image, 0o640)

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })
      expect((yield* test.fs.stat(image)).mode & 0o777).toBe(0o740)
    }),
  )

  unix("keeps the launcher link pointing at the refreshed AppImage", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...installed() } })
      const image = path.join(test.applications, `shuvcode-desktop-${older}_3d127d5a71583da57287ce7e22224ecc.AppImage`)
      yield* test.fs.writeFileString(image, "old app")
      yield* test.fs.symlink(image, test.host.launcher)

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(test.host.launcher)).toBe("new app")
    }),
  )

  it.live("contacts nobody when the AppImage is named for the requested release or a newer one", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux(), "new app") })
      const same = path.join(test.applications, linux())
      yield* test.fs.writeFileString(same, "this release, built by hand")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "current", path: same })

      yield* test.fs.remove(same)
      const newer = path.join(test.applications, linux("2.6.0-shuv.1"))
      yield* test.fs.writeFileString(newer, "newer app")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `${newer} is Shuvcode Desktop 2.6.0-shuv.1, newer than ${version}, so it was left as it is.`,
      })
      expect(yield* test.fs.readFileString(newer)).toBe("newer app")
      expect(test.events.filter((event) => event.startsWith("https://"))).toEqual([])
    }),
  )

  it.live("does not downgrade an AppImage it refreshed, whose name still says the old release", () =>
    Effect.gen(function* () {
      const previous = "2.5.0-shuv.1"
      const test = yield* fixture({
        platform: "linux",
        files: {
          ...published(linux(), "new app"),
          ...published(linux(previous), "previous app", previous),
          ...installed(),
        },
      })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })

      // The CLI is then moved back a release: Desktop stays where it is.
      expect(yield* DesktopUpdate.refresh(test.host, previous)).toEqual({
        type: "skipped",
        message: `${image} is Shuvcode Desktop ${version}, newer than ${previous}, so it was left as it is.`,
      })
      expect(yield* test.fs.readFileString(image)).toBe("new app")
      expect(test.events.filter((event) => event.includes(previous))).toEqual([])
    }),
  )

  it.live("recognizes the release by content when the name is stale, and remembers it", () =>
    Effect.gen(function* () {
      const previous = "2.5.0-shuv.1"
      const test = yield* fixture({
        platform: "linux",
        files: { ...published(linux(), "new app"), ...published(linux(previous), "previous app", previous) },
      })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "new app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "current", path: image })
      expect(test.events.filter((event) => event.startsWith("https://"))).toEqual([
        `${download(version)}/${linux()}.sha256`,
      ])
      expect(yield* DesktopUpdate.refresh(test.host, previous)).toMatchObject({ type: "skipped" })
      expect(yield* test.fs.readFileString(image)).toBe("new app")
    }),
  )

  it.live("leaves a file that only has a production AppImage's name", () =>
    Effect.gen(function* () {
      const check = (files: Files, record?: object) =>
        Effect.gen(function* () {
          const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...files } })
          const image = path.join(test.applications, linux(older))
          yield* test.fs.writeFileString(image, "not Shuvcode at all")
          if (record)
            yield* test.write(path.dirname(test.host.record), {
              [path.basename(test.host.record)]: JSON.stringify([{ path: image, ...record }]),
            })

          expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
            type: "skipped",
            message: `${image} could not be verified as Shuvcode Desktop ${older}: its contents match neither an earlier refresh nor the checksum published with that release. It was left as it is.`,
          })
          expect(yield* test.fs.readFileString(image)).toBe("not Shuvcode at all")
          expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
          expect(test.events).not.toContain(`${download(version)}/${linux()}`)
        })
      // The release its name claims published another digest, published none, or cannot be asked.
      yield* check(installed("the real 2.4.4 build"))
      yield* check({})
      yield* check({ [`${download(older)}/${linux(older)}.sha256`]: 503 })
      // A record of an earlier refresh vouches for the bytes it was written for, not for whatever is there now.
      yield* check({}, { version: "2.5.0-shuv.1", sha256: sha256("what the refresh installed") })
    }),
  )

  it.live("refreshes again an AppImage it refreshed before, whose name no longer proves anything", () =>
    Effect.gen(function* () {
      const next = "2.6.0-shuv.1"
      const test = yield* fixture({
        platform: "linux",
        files: { ...published(linux(), "new app"), ...published(linux(next), "next app", next), ...installed() },
      })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })

      // Nothing published for 2.4.4 matches the file any more; the record of the first refresh vouches for it.
      // A refresh that fails at the last step must leave that record standing.
      const failed = yield* DesktopUpdate.refresh(test.host, next).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...test.fs,
          rename: (from, to) =>
            to === image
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
      expect(failed.message).toContain("PermissionDenied")
      expect(yield* test.fs.readFileString(image)).toBe("new app")

      expect(yield* DesktopUpdate.refresh(test.host, next)).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(image)).toBe("next app")
    }),
  )

  it.live("replaces nothing when the refresh cannot be recorded", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...installed() } })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      // The record's directory cannot be created where a file already has its name.
      yield* test.fs.writeFileString(path.dirname(test.host.record), "in the way")

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(Effect.flip)

      expect(error.message).toBe(`Could not record the refresh in ${test.host.record}, so ${image} was left as it is.`)
      expect(yield* test.fs.readFileString(image)).toBe("old app")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
    }),
  )

  it.live("leaves an AppImage that changed while its update was downloading", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: { ...published(linux(), "new app"), ...installed() } })
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")
      test.during[`${download(version)}/${linux()}`] = () =>
        Effect.runPromise(test.fs.writeFileString(image, "updated by someone else"))

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `${image} changed while its update was downloading, so it was left as it is. Run shuvcode upgrade again.`,
      })
      expect(yield* test.fs.readFileString(image)).toBe("updated by someone else")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual([path.basename(image)])
    }),
  )

  it.live("keeps the installed AppImage when the download fails its checksum", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "linux",
        files: { ...published(linux(), "new app"), ...installed(), [`${download(version)}/${linux()}`]: "tampered" },
      })
      const image = path.join(test.applications, linux(older))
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
        files: { ...published(linux(), "new app"), ...installed(), [`${download(version)}/${linux()}`]: 503 },
      })
      const image = path.join(test.applications, linux(older))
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
      const image = path.join(test.applications, linux(older))
      yield* test.fs.writeFileString(image, "old app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `Release v${version} has no Desktop asset ${linux()}, so ${image} was left as it is.`,
      })
      expect(yield* test.fs.readFileString(image)).toBe("old app")
    }),
  )

  it.live("skips an install on an architecture without a published build", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", arch: "riscv64", files: published(linux(), "new app") })
      const image = path.join(test.applications, `shuvcode-desktop-${older}.AppImage`)
      yield* test.fs.writeFileString(image, "old app")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `Shuvcode publishes no Desktop build for linux riscv64, so ${image} was left as it is.`,
      })
      expect(test.events.filter((event) => event.startsWith("https://"))).toEqual([])
    }),
  )

  it.live("updates a Linux arm64 AppImage integrated by AppImageLauncher", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "linux",
        arch: "arm64",
        files: {
          ...published(linux(version, "arm64"), "new arm64 app"),
          ...published(linux(older, "arm64"), "old arm64 app", older),
        },
      })
      const filename = linux(older, "arm64").replace(".AppImage", "_0123456789abcdef0123456789abcdef.AppImage")
      const image = path.join(test.applications, filename)
      yield* test.fs.writeFileString(image, "old arm64 app")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: image })
      expect(yield* test.fs.readFileString(image)).toBe("new arm64 app")
    }),
  )

  it.live("reports no install without contacting GitHub", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "linux", files: published(linux(), "new app") })
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "absent" })
      expect(test.events).toEqual(["lock", "unlock"])
    }),
  )
})

describe("desktop refresh on macOS", () => {
  // Fails the move of the new bundle into place, and optionally the move that puts the old one back.
  const failing = (fs: FileSystem.FileSystem, app: string, restore: boolean): FileSystem.FileSystem => ({
    ...fs,
    rename: (from, to) =>
      to === app && (restore || from.includes("unpacked"))
        ? Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "rename",
              pathOrDescriptor: to,
            }),
          )
        : fs.rename(from, to),
  })

  it.live("swaps in the bundle from the verified archive", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.system, older)
      yield* test.fs.writeFileString(path.join(app, "Contents", "removed-in-new-version"), "stale")

      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "updated", path: app })
      expect(yield* test.asar(app)).toBe(`app ${version}`)
      expect(yield* test.fs.exists(path.join(app, "Contents", "removed-in-new-version"))).toBe(false)
      expect(yield* test.fs.readDirectory(test.system)).toEqual(["Shuvcode.app"])
      expect(test.events).toEqual([
        "lock",
        `${download(version)}/${mac}.sha256`,
        `${download(version)}/${mac}`,
        "unlock",
      ])
    }),
  )

  it.live("contacts nobody when the bundle is the requested release or a newer one", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin", files: published(mac, "archive") })
      const app = yield* test.bundle(test.applications, version)
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({ type: "current", path: app })

      // The CLI is already on the requested release while Desktop is ahead of it.
      yield* test.bundle(test.applications, "2.5.2-shuv.1")
      expect(yield* DesktopUpdate.refresh(test.host, version)).toEqual({
        type: "skipped",
        message: `${app} is Shuvcode Desktop 2.5.2-shuv.1, newer than ${version}, so it was left as it is.`,
      })
      expect(yield* test.asar(app)).toBe("app 2.5.2-shuv.1")
      expect(test.events.filter((event) => event.startsWith("https://"))).toEqual([])
    }),
  )

  it.live("keeps the bundle when the archive holds another release or another app", () =>
    Effect.gen(function* () {
      const check = (archive: Record<string, string>, reason: string) =>
        Effect.gen(function* () {
          const test = yield* fixture({ platform: "darwin", files: published(mac, "archive"), archive })
          const app = yield* test.bundle(test.applications, older)

          const error = yield* DesktopUpdate.refresh(test.host, version).pipe(Effect.flip)

          expect(error.message).toContain(reason)
          expect(yield* test.asar(app)).toBe(`app ${older}`)
          expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
        })
      yield* check(bundleFiles("2.5.0-shuv.1"), `does not hold Shuvcode.app ${version}: found 2.5.0-shuv.1`)
      yield* check(bundleFiles(version, "com.example.other"), "bundle identifier com.example.other")
      yield* check({ "Other.app/Contents/Info.plist": "plist" }, "is not an app bundle")
    }),
  )

  it.live("leaves a bundle that changed while its update was downloading", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.applications, older)
      test.during[`${download(version)}/${mac}`] = () =>
        Effect.runPromise(test.bundle(test.applications, "2.5.2-shuv.1"))

      expect(yield* DesktopUpdate.refresh(test.host, version)).toMatchObject({
        type: "skipped",
        message: expect.stringContaining("changed while its update was downloading"),
      })
      expect(yield* test.asar(app)).toBe("app 2.5.2-shuv.1")
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }),
  )

  it.live("puts the old bundle back when the new one cannot be moved into place", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.applications, older)

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(
        Effect.provideService(FileSystem.FileSystem, failing(test.fs, app, false)),
        Effect.flip,
      )

      expect(error.message).toContain("PermissionDenied")
      expect(yield* test.asar(app)).toBe(`app ${older}`)
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }),
  )

  it.live("keeps the old bundle and says where it is when it cannot be put back", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.applications, older)

      const error = yield* DesktopUpdate.refresh(test.host, version).pipe(
        Effect.provideService(FileSystem.FileSystem, failing(test.fs, app, true)),
        Effect.flip,
      )

      // Only the parked bundle is left, outside the staging directory that was cleaned up.
      const left = yield* test.fs.readDirectory(test.applications)
      expect(left).toEqual([expect.stringMatching(/^\.shuvcode-desktop-previous-/)])
      const parked = path.join(test.applications, left[0], "Shuvcode.app")
      expect(yield* test.asar(parked)).toBe(`app ${older}`)
      expect(error.message).toBe(
        `The update failed and ${app} could not be put back. Your app is at ${parked}; move it back to ${app}.`,
      )
    }),
  )

  it.live("finishes a swap that is interrupted halfway", () =>
    Effect.gen(function* () {
      const test = yield* fixture({
        platform: "darwin",
        files: published(mac, "archive"),
        archive: bundleFiles(version),
      })
      const app = yield* test.bundle(test.applications, older)
      const moving = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      // The old bundle is already parked when the move of the new one stalls here.
      const stalled: FileSystem.FileSystem = {
        ...test.fs,
        rename: (from, to) =>
          to === app && from.includes("unpacked")
            ? Deferred.succeed(moving, undefined).pipe(
                Effect.andThen(Deferred.await(proceed)),
                Effect.andThen(test.fs.rename(from, to)),
              )
            : test.fs.rename(from, to),
      }

      const fiber = yield* DesktopUpdate.refresh(test.host, version).pipe(
        Effect.provideService(FileSystem.FileSystem, stalled),
        Effect.forkChild({ startImmediately: true }),
      )
      yield* Deferred.await(moving)
      expect(yield* test.fs.exists(app)).toBe(false)
      const interrupt = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(proceed, undefined)
      yield* Fiber.join(interrupt)

      expect(yield* test.asar(app)).toBe(`app ${version}`)
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }),
  )

  unix("unpacks a real archive with its links and modes intact", () =>
    Effect.gen(function* () {
      const test = yield* fixture({ platform: "darwin" })
      const appProcess = yield* AppProcess.Service
      const source = path.join(test.root, "source")
      yield* test.write(source, {
        ...bundleFiles(version, production, version),
        "Shuvcode.app/Contents/MacOS/Shuvcode": "executable",
        "Shuvcode.app/Contents/Frameworks/Electron.framework/Versions/A/Electron": "framework",
      })
      yield* test.fs.chmod(path.join(source, "Shuvcode.app/Contents/MacOS/Shuvcode"), 0o755)
      yield* test.fs.chmod(path.join(source, "Shuvcode.app/Contents/Info.plist"), 0o644)
      yield* test.fs.symlink(
        "A",
        path.join(source, "Shuvcode.app/Contents/Frameworks/Electron.framework/Versions/Current"),
      )
      const archive = path.join(test.root, mac)
      const packed = yield* appProcess.run(ChildProcess.make("tar", ["-czf", archive, "-C", source, "Shuvcode.app"]))
      expect(packed.exitCode).toBe(0)
      test.files[`${download(version)}/${mac}`] = Bun.file(archive)
      test.files[`${download(version)}/${mac}.sha256`] = `${sha256(yield* test.fs.readFile(archive))}  ${mac}\n`
      const app = yield* test.bundle(test.applications, older)

      const result = yield* DesktopUpdate.refresh(
        {
          ...test.host,
          extract: (file, directory) =>
            DesktopUpdate.unpack(file, directory).pipe(Effect.provideService(AppProcess.Service, appProcess)),
        },
        version,
      )

      expect(result).toEqual({ type: "updated", path: app })
      const frameworks = path.join(app, "Contents/Frameworks/Electron.framework/Versions")
      expect(yield* test.fs.readLink(path.join(frameworks, "Current"))).toBe("A")
      expect(yield* test.fs.readFileString(path.join(frameworks, "Current", "Electron"))).toBe("framework")
      expect((yield* test.fs.stat(path.join(app, "Contents/MacOS/Shuvcode"))).mode & 0o777).toBe(0o755)
      expect((yield* test.fs.stat(path.join(app, "Contents/Info.plist"))).mode & 0o777).toBe(0o644)
      expect(yield* test.fs.readDirectory(test.applications)).toEqual(["Shuvcode.app"])
    }).pipe(Effect.provide(LayerNode.compile(AppProcess.node))),
  )
})
