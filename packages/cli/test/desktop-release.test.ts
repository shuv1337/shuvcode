import { NodeServices } from "@effect/platform-node"
import { $ } from "bun"
import { expect, test } from "bun:test"
import { Effect, FileSystem } from "effect"
import { createHash } from "node:crypto"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { desktopAssets, readRelease, stageDesktopAsset, verifyDesktopAssets } from "../script/desktop-release"
import { DesktopUpdate } from "../src/services/desktop-update"
import { testEffect } from "../../core/test/lib/effect"

const it = testEffect(NodeServices.layer)
const version = "2.5.1-shuv.1"
const release = { version, channel: "latest" }
const names = [
  "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage",
  "shuvcode-desktop-2.5.1-shuv.1-linux-arm64.AppImage",
  "shuvcode-desktop-2.5.1-shuv.1-darwin-arm64.app.tar.gz",
]

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "opencode-desktop-release-" }))
  const packed = path.join(root, "packed")
  yield* fs.makeDirectory(packed, { recursive: true })
  return { fs, root, packed, outdir: path.join(root, "assets") }
})

async function packMac(
  packed: string,
  extension: ".app.tar" | ".app.tar.gz",
  options: { id?: string; short?: string; marker?: string | null; bundle?: string } = {},
) {
  const bundle = options.bundle ?? "Shuvcode.app"
  const contents = path.join(packed, bundle, "Contents")
  await Bun.write(
    path.join(contents, "Info.plist"),
    `<plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>${options.id ?? "dev.shuv.shuvcode.desktop"}</string>
      <key>CFBundleShortVersionString</key><string>${options.short ?? version}</string>
    </dict></plist>`,
  )
  if (options.marker !== null) {
    await Bun.write(path.join(contents, "Resources", "shuvcode-cli.version"), `${options.marker ?? version}\n`)
  }
  const archive = path.join(packed, `Shuvcode${extension}`)
  await $`tar ${extension === ".app.tar" ? "-cf" : "-czf"} ${archive} -C ${packed} ${bundle}`.quiet()
  return archive
}

it.live("stages the AppImage under the name and checksum the upgrade command downloads", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    yield* test.fs.writeFileString(path.join(test.packed, "shuvcode-desktop-linux-x86_64.AppImage"), "new app")
    yield* test.fs.writeFileString(path.join(test.packed, "shuvcode-desktop-linux-amd64.deb"), "package")

    const staged = yield* Effect.promise(() =>
      stageDesktopAsset({ ...release, target: "linux-x64", packed: test.packed, outdir: test.outdir }),
    )

    expect((yield* test.fs.readDirectory(test.outdir)).sort()).toEqual([
      "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage",
      "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage.sha256",
    ])
    expect(staged.sha256).toBe(createHash("sha256").update("new app").digest("hex"))

    // An installed app is refreshed from exactly these two files, served as the release serves them.
    const applications = path.join(test.root, "Applications")
    const image = path.join(applications, "shuvcode-desktop-2.4.4-shuv.1.AppImage")
    yield* test.fs.makeDirectory(applications)
    yield* test.fs.writeFileString(image, "old app")
    const published = DesktopUpdate.asset(version, "linux", "x64")
    // The installed file is the build an earlier release published under the name it still has.
    const earlier = path.join(test.root, "earlier.sha256")
    yield* test.fs.writeFileString(
      earlier,
      `${createHash("sha256").update("old app").digest("hex")}  shuvcode-desktop-2.4.4-shuv.1-linux-x64.AppImage\n`,
    )
    const files = new Map([
      [published?.url, staged.file],
      [published?.checksum, `${staged.file}.sha256`],
      [DesktopUpdate.asset("2.4.4-shuv.1", "linux", "x64")?.checksum, earlier],
    ])
    const result = yield* DesktopUpdate.refresh(
      {
        platform: "linux",
        arch: "x64",
        launcher: path.join(test.root, "bin", "shuvcode-desktop"),
        directories: [applications],
        record: path.join(test.root, "state", "desktop-update.json"),
        lock: Effect.void,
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

it.live("stages a Rune app archive without double-gzipping, and gzips a plain tarball", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const stage = () =>
      stageDesktopAsset({ ...release, target: "darwin-arm64", packed: test.packed, outdir: test.outdir })
    const gzipped = yield* Effect.promise(() => packMac(test.packed, ".app.tar.gz"))
    const staged = yield* Effect.promise(stage)
    expect(staged.name).toBe(names[2])
    expect(yield* test.fs.readFile(staged.file)).toEqual(yield* test.fs.readFile(gzipped))
    expect(yield* test.fs.readFileString(`${staged.file}.sha256`)).toBe(
      `${createHash("sha256")
        .update(yield* test.fs.readFile(gzipped))
        .digest("hex")}  ${staged.name}\n`,
    )
    yield* test.fs.remove(gzipped)
    const plain = yield* Effect.promise(() => packMac(test.packed, ".app.tar"))
    yield* Effect.promise(stage)
    expect(gunzipSync(yield* test.fs.readFile(staged.file))).toEqual(Buffer.from(yield* test.fs.readFile(plain)))
  }),
)

test.each([
  [{ bundle: "Other.app" }, "could not read Shuvcode.app/Contents/Info.plist"],
  [{ id: "dev.shuv.shuvcode.desktop.dev" }, "macOS bundle identifier is dev.shuv.shuvcode.desktop.dev"],
  [{ short: "2.5.1" }, "CFBundleShortVersionString is 2.5.1"],
  [{ marker: null }, "could not read Shuvcode.app/Contents/Resources/shuvcode-cli.version"],
  [{ marker: "2.4.4-shuv.1" }, "shuvcode-cli.version does not match"],
] as const)("rejects a macOS archive with mismatched release contents: %j", (options, message) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* workspace
      yield* Effect.promise(() => packMac(test.packed, ".app.tar.gz", options))
      yield* Effect.promise(async () => {
        await expect(
          stageDesktopAsset({ ...release, target: "darwin-arm64", packed: test.packed, outdir: test.outdir }),
        ).rejects.toThrow(message)
      })
      expect(yield* test.fs.exists(test.outdir)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  ),
)

it.live("refuses a target without a release asset and an ambiguous pack output", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const stage = (target: string, channel = "latest") =>
      Effect.tryPromise({
        try: () => stageDesktopAsset({ version, channel, target, packed: test.packed, outdir: test.outdir }),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }).pipe(Effect.flip)

    expect(yield* stage("windows-x64")).toContain("No Desktop release asset is defined for target windows-x64")
    // A production asset name is only ever given to a production build.
    yield* test.fs.writeFileString(path.join(test.packed, "only.AppImage"), "a preview build")
    expect(yield* stage("linux-x64", "beta")).toContain("on the beta channel")
    expect(yield* stage("linux-x64", "canary")).toContain("on the canary channel")
    yield* test.fs.remove(path.join(test.packed, "only.AppImage"))
    expect(yield* stage("linux-x64")).toContain("found none")
    yield* test.fs.writeFileString(path.join(test.packed, "a.AppImage"), "a")
    yield* test.fs.writeFileString(path.join(test.packed, "b.AppImage"), "b")
    expect(yield* stage("linux-x64")).toContain("found a.AppImage, b.AppImage")
    expect(yield* test.fs.exists(test.outdir)).toBe(false)
  }),
)

test("lists Desktop assets for stable releases only", async () => {
  expect(desktopAssets(release).map((asset) => asset.name)).toEqual(names)
  expect(desktopAssets({ version, channel: "beta" })).toEqual([])
  expect(desktopAssets({ version: "0.0.0-canary-42", channel: "canary" })).toEqual([])

  // The release workflow reads this output, so nothing else may reach stdout.
  const list = async (channel: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../script/desktop-release.ts"), "--list"], {
      env: { ...process.env, OPENCODE_VERSION: version, OPENCODE_CHANNEL: channel },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { stdout, exitCode }
  }
  const [stable, canary, padded] = await Promise.all([list("latest"), list("canary"), list(" latest ")])
  expect(stable).toEqual({ stdout: `${names.join("\n")}\n`, exitCode: 0 })
  expect(canary).toEqual({ stdout: "", exitCode: 0 })
  // npm would publish " latest " to the latest dist-tag, so it must not plan as a channel without Desktop.
  expect(padded.stdout).toBe("")
  expect(padded.exitCode).not.toBe(0)
})

test("reads the release as the publish scripts do, and plans nothing it cannot name", () => {
  expect(readRelease({ OPENCODE_VERSION: version, OPENCODE_CHANNEL: "latest" })).toEqual(release)
  expect(() => readRelease({ OPENCODE_VERSION: version, OPENCODE_CHANNEL: " latest " })).toThrow(
    "must not have leading or trailing whitespace",
  )
  expect(() => readRelease({ OPENCODE_VERSION: version, OPENCODE_CHANNEL: "latest\n" })).toThrow()
  expect(() => readRelease({ OPENCODE_VERSION: version })).toThrow("Set OPENCODE_VERSION and OPENCODE_CHANNEL")
  expect(() => readRelease({ OPENCODE_CHANNEL: "latest" })).toThrow("Set OPENCODE_VERSION and OPENCODE_CHANNEL")
  // A stable release without a release version has no production name to give its assets.
  expect(() => desktopAssets({ version: "2.5.1", channel: "latest" })).toThrow("must be versioned")
  expect(() => desktopAssets({ version: "0.0.0-latest-42", channel: "latest" })).toThrow("must be versioned")
})

it.live("verifies that a directory holds every asset of the release, intact", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const verify = (channel = "latest") =>
      Effect.tryPromise({
        try: () => verifyDesktopAssets({ version, channel, directory: test.outdir }),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      })
    const stageImage = (arch: string) =>
      Effect.gen(function* () {
        const source = path.join(test.packed, `Shuvcode-Rune-${version}-linux-${arch}.AppImage`)
        const bytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff])
        yield* test.fs.writeFile(source, bytes)
        const staged = yield* Effect.promise(() =>
          stageDesktopAsset({ ...release, target: `linux-${arch}`, packed: test.packed, outdir: test.outdir }),
        )
        expect(yield* test.fs.readFile(staged.file)).toEqual(bytes)
        yield* test.fs.remove(source)
      })

    // Nothing was downloaded at all: the directory does not exist.
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[0]} is missing or empty`)

    // A leg of the build matrix that produced nothing is caught before anything is published.
    yield* stageImage("x64")
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[1]} is missing or empty`)
    yield* stageImage("arm64")
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[2]} is missing or empty`)
    yield* Effect.promise(() => packMac(test.packed, ".app.tar.gz"))
    yield* Effect.promise(() =>
      stageDesktopAsset({ ...release, target: "darwin-arm64", packed: test.packed, outdir: test.outdir }),
    )
    expect(yield* verify()).toEqual(names)

    // A matching checksum does not make an invalid archive publishable.
    const invalid = "not a macOS archive"
    yield* test.fs.writeFileString(path.join(test.outdir, names[2]), invalid)
    yield* test.fs.writeFileString(
      path.join(test.outdir, `${names[2]}.sha256`),
      `${createHash("sha256").update(invalid).digest("hex")}  ${names[2]}\n`,
    )
    expect(yield* verify().pipe(Effect.flip)).toContain("could not read Shuvcode.app/Contents/Info.plist")

    yield* test.fs.writeFileString(path.join(test.outdir, names[0]), "damaged in transit")
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[0]} is `)
    yield* test.fs.remove(path.join(test.outdir, `${names[1]}.sha256`))
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[1]}.sha256 is missing`)

    // Another channel has no Desktop assets to hold up its release.
    expect(yield* verify("canary")).toEqual([])
  }),
)
