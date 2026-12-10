import { NodeServices } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect, FileSystem } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { stageDesktopAsset } from "../script/desktop-release"
import { DesktopUpdate } from "../src/services/desktop-update"
import { testEffect } from "../../core/test/lib/effect"

const it = testEffect(NodeServices.layer)
const version = "2.5.1-shuv.1"

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "opencode-desktop-release-" }))
  const packed = path.join(root, "dist", "desktop")
  yield* fs.makeDirectory(packed, { recursive: true })
  return { fs, root, packed, outdir: path.join(root, "assets") }
})

it.live("stages the AppImage under the name and checksum the upgrade command downloads", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    yield* test.fs.writeFileString(path.join(test.packed, "shuvcode-desktop-linux-x86_64.AppImage"), "new app")
    yield* test.fs.writeFileString(path.join(test.packed, "shuvcode-desktop-linux-amd64.deb"), "package")

    const staged = yield* Effect.promise(() =>
      stageDesktopAsset({ version, target: "linux-x64", packed: test.packed, outdir: test.outdir }),
    )

    expect((yield* test.fs.readDirectory(test.outdir)).sort()).toEqual([
      "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage",
      "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage.sha256",
    ])
    expect(staged.sha256).toBe(createHash("sha256").update("new app").digest("hex"))

    // An installed app is refreshed from exactly these two files, served as the release serves them.
    const applications = path.join(test.root, "Applications")
    const image = path.join(applications, "shuvcode-desktop.AppImage")
    yield* test.fs.makeDirectory(applications)
    yield* test.fs.writeFileString(image, "old app")
    const release = DesktopUpdate.asset(version, "linux", "x64")
    const files = new Map([
      [release?.url, staged.file],
      [release?.checksum, `${staged.file}.sha256`],
    ])
    const result = yield* DesktopUpdate.refresh(
      {
        platform: "linux",
        arch: "x64",
        launcher: path.join(test.root, "bin", "shuvcode-desktop"),
        directories: [applications],
        fetch: async (url) => {
          const file = files.get(url)
          return file ? new Response(Bun.file(file)) : new Response("Not Found", { status: 404 })
        },
        extract: () => Effect.die("An AppImage is not unpacked"),
      },
      version,
    )
    expect(result).toEqual({ type: "updated", path: image })
    expect(yield* test.fs.readFileString(image)).toBe("new app")
  }),
)

it.live("stages the macOS app tarball gzipped, with the checksum of the gzipped asset", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    yield* test.fs.writeFileString(path.join(test.packed, "shuvcode-desktop-mac-arm64.app.tar"), "app tarball")

    const staged = yield* Effect.promise(() =>
      stageDesktopAsset({ version, target: "darwin-arm64", packed: test.packed, outdir: test.outdir }),
    )

    expect(staged.name).toBe("shuvcode-desktop-2.5.1-shuv.1-darwin-arm64.app.tar.gz")
    const asset = yield* test.fs.readFile(staged.file)
    expect(gunzipSync(asset).toString()).toBe("app tarball")
    expect(DesktopUpdate.parseChecksum(yield* test.fs.readFileString(`${staged.file}.sha256`), staged.name)).toBe(
      createHash("sha256").update(asset).digest("hex"),
    )
  }),
)

it.live("refuses a target without a release asset and an ambiguous pack output", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const stage = (target: string) =>
      Effect.tryPromise({
        try: () => stageDesktopAsset({ version, target, packed: test.packed, outdir: test.outdir }),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Effect.flip)

    expect(yield* stage("windows-x64")).toContain("No Desktop release asset is defined for target windows-x64")
    expect(yield* stage("linux-x64")).toContain("found none")
    yield* test.fs.writeFileString(path.join(test.packed, "a.AppImage"), "a")
    yield* test.fs.writeFileString(path.join(test.packed, "b.AppImage"), "b")
    expect(yield* stage("linux-x64")).toContain("found a.AppImage, b.AppImage")
    expect(yield* test.fs.exists(test.outdir)).toBe(false)
  }),
)
