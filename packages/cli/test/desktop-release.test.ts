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
import { windowsSetup } from "./fixture/windows-setup"

const it = testEffect(NodeServices.layer)
const version = "2.5.1-shuv.1"
const release = { version, channel: "latest" }
const names = [
  "shuvcode-desktop-2.5.1-shuv.1-linux-x64.AppImage",
  "shuvcode-desktop-2.5.1-shuv.1-linux-arm64.AppImage",
  "shuvcode-desktop-2.5.1-shuv.1-darwin-arm64.app.tar.gz",
  "shuvcode-desktop-2.5.1-shuv.1-windows-x64-setup.exe",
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
        windowsRegistry: Effect.die("Linux does not query the registry"),
        installWindows: () => Effect.die("Linux does not run setup"),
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

    expect(yield* stage("windows-arm64")).toContain("No Desktop release asset is defined for target windows-arm64")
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

it.live("selects exactly one x64 setup and rejects malformed Windows executables before staging", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const input = { ...release, target: "windows-x64", packed: test.packed, outdir: test.outdir }
    const rejected = (reason: string) =>
      Effect.promise(async () => {
        await expect(stageDesktopAsset(input)).rejects.toThrow(reason)
      })
    yield* test.fs.writeFileString(path.join(test.packed, "other-windows-arm64-setup.exe"), "other")
    yield* rejected("found none")
    const source = path.join(test.packed, `Shuvcode-Rune-${version}-windows-x64-setup.exe`)
    yield* test.fs.writeFileString(source, "small")
    yield* rejected("smaller than 10 MiB")
    const extra = path.join(test.packed, "extra-windows-x64-setup.exe")
    yield* test.fs.writeFileString(extra, "extra")
    yield* rejected("Expected one")
    yield* test.fs.remove(extra)
    const bytes = windowsSetup()
    for (const [offset, invalid, reason] of [
      [0, 0, "DOS header"],
      [60, 2, "DOS header"],
      [60, 0xffffffff, "DOS header"],
      [128, 0, "PE32+"],
      [132, 0xaa64, "PE32+"],
      [148, 0x002200ef, "PE32+"], // Keep executable flags, shorten the optional header to 239 bytes.
      [150, 0, "PE32+"],
      [150, 0x2002, "PE32+"],
      [152, 0x10b, "PE32+"],
    ] as const) {
      const saved = bytes.readUInt32LE(offset)
      bytes.writeUInt32LE(invalid, offset)
      yield* test.fs.writeFile(source, bytes)
      yield* rejected(reason)
      bytes.writeUInt32LE(saved, offset)
    }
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

it.live("verifies the PR targets without macOS but still requires macOS for a release", () =>
  Effect.gen(function* () {
    const test = yield* workspace
    const targets = ["linux-x64", "linux-arm64", "windows-x64"]
    const input = { ...release, directory: test.outdir }
    yield* test.fs.writeFileString(path.join(test.packed, "desktop.AppImage"), "app")
    yield* test.fs.writeFile(path.join(test.packed, "desktop-windows-x64-setup.exe"), windowsSetup())
    yield* Effect.promise(async () => {
      await Promise.all(
        targets.map((target) => stageDesktopAsset({ ...release, target, packed: test.packed, outdir: test.outdir })),
      )
      const script = path.join(import.meta.dir, "../script/desktop-release.ts")
      const result = await $`${process.execPath} ${script} --verify=${test.outdir} --targets=${targets.join(",")}`
        .env({ ...process.env, OPENCODE_VERSION: version, OPENCODE_CHANNEL: release.channel })
        .quiet()
      expect(result.text().trim()).toBe(`Verified ${names[0]}, ${names[1]}, ${names[3]}`)
      await expect(verifyDesktopAssets(input)).rejects.toThrow(`${names[2]} is missing or empty`)
    })
    yield* test.fs.remove(path.join(test.outdir, names[1]))
    yield* Effect.promise(async () => {
      await expect(verifyDesktopAssets({ ...input, targets })).rejects.toThrow(`${names[1]} is missing or empty`)
    })
  }),
)

test("rejects empty, unknown and duplicate Desktop verification targets", async () => {
  for (const targets of [[], [""], ["linux-x64", ""], ["linux-x64", "other"], ["linux-x64", "linux-x64"]]) {
    await expect(verifyDesktopAssets({ ...release, directory: ".", targets })).rejects.toThrow(
      "Invalid Desktop targets",
    )
  }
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
    expect(yield* verify().pipe(Effect.flip)).toContain(`${names[3]} is missing or empty`)
    const bytes = windowsSetup()
    yield* test.fs.writeFile(path.join(test.packed, `Shuvcode-Rune-${version}-windows-x64-setup.exe`), bytes)
    const setup = yield* Effect.promise(() =>
      stageDesktopAsset({
        ...release,
        target: "windows-x64",
        packed: test.packed,
        outdir: test.outdir,
      }),
    )
    expect(setup.name).toBe(names[3])
    expect(yield* test.fs.readFileString(`${setup.file}.sha256`)).toBe(
      `${createHash("sha256").update(bytes).digest("hex")}  ${names[3]}\n`,
    )
    expect(yield* verify()).toEqual(names)

    bytes.writeUInt16LE(0x2002, 150)
    yield* test.fs.writeFile(setup.file, bytes)
    yield* test.fs.writeFileString(
      `${setup.file}.sha256`,
      `${createHash("sha256").update(bytes).digest("hex")}  ${setup.name}\n`,
    )
    expect(yield* verify().pipe(Effect.flip)).toContain("PE32+")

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

// Only the Linux release build uses this Bash/jq resolver.
test.skipIf(process.platform !== "linux").each([
  ["exact stable archive coordinates", (url: string) => url, true],
  ["dev archive URLs in the stable feed", (url: string) => url.replace("/latest-", "/dev-"), false],
  ["a different release directory", (url: string) => url.replace(/(-\d+)-123-1\//, "-99-123-1/"), false],
  ["a different archive version", (url: string) => url.replace(/\.\d+-linux-arm64/, ".99-linux-arm64"), false],
  ["a different archive architecture", (url: string) => url.replace("linux-arm64.tar.zst", "linux-x64.tar.zst"), false],
] as const)("resolves Linux engine pins from %s", (_description, archive, trusted) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const test = yield* workspace
      yield* Effect.promise(async () => {
        const write = (name: string, data: string) => Bun.write(path.join(test.root, name), data)
        const feed = (name: string, version: string, targets: Record<string, { url: string; sha256: string }>) =>
          JSON.stringify({
            name,
            version,
            channel: "latest",
            distribution: "opencode",
            active: true,
            metadata: {
              targets: Object.fromEntries(
                Object.entries(targets).map(([key, entry]) => [key, { ...entry, size: 4096 }]),
              ),
            },
          })
        const browserPin = "1".repeat(64)
        const cefPin = "2".repeat(64)
        const officePin = "3".repeat(64)
        await Promise.all([
          write("apps/browser-engine/Cargo.lock", 'name = "cef-dll-sys"\nversion = "158.1.0+158.0.7"\n'),
          write("apps/office-engine/Cargo.lock", 'name = "betteroffice-opc"\nversion = "0.5.1"\n'),
          write("crates/browser-pane/src/installer.rs", "pub const ENGINE_REVISION: u32 = 63;\n"),
          write("features/office/src/engine/installer.rs", "pub const OFFICE_ENGINE_REVISION: u32 = 11;\n"),
          write(
            "browser-engine.json",
            feed("browser-engine", "158.0.7-63", {
              "linux-arm64-wrapper": {
                url: archive(
                  "https://opencode.ai/files/bin/latest-158.0.7-63-123-1/OpenCode-Browser-Engine-Wrapper-158.0.7.63-linux-arm64.tar.zst",
                ),
                sha256: browserPin,
              },
              "linux-arm64-cef": {
                url: "https://opencode.ai/files/bin/latest-158.0.7-62-123-1/OpenCode-Browser-CEF-158.0.7-linux-arm64.tar.zst",
                sha256: cefPin,
              },
            }),
          ),
          write(
            "office-engine.json",
            feed("office-engine", "0.5.1-11", {
              "linux-arm64": {
                url: archive(
                  "https://opencode.ai/files/bin/latest-0.5.1-11-123-1/OpenCode-Office-Engine-0.5.1.11-linux-arm64.tar.zst",
                ),
                sha256: officePin,
              },
            }),
          ),
        ])
        const resolver = path.resolve(
          import.meta.dir,
          "../../desktop/apps/desktop/scripts/resolve-linux-engine-pins.sh",
        )
        const child = Bun.spawn(
          [
            "bash",
            "-c",
            `
            curl() {
              local output
              while [ "$#" -gt 1 ]; do
                if [ "$1" = -o ]; then output="$2"; shift; fi
                shift
              done
              case "$1" in
                https://opencode.ai/update/api/latest/browser-engine/opencode) cat browser-engine.json > "$output" ;;
                https://opencode.ai/update/api/latest/office-engine/opencode) cat office-engine.json > "$output" ;;
                *) return 1 ;;
              esac
              printf 200
            }
            source "$1" arm64
          `,
            "desktop-engine-fixture",
            resolver,
          ],
          {
            cwd: test.root,
            env: { ...process.env, GITHUB_ENV: undefined, GITHUB_STEP_SUMMARY: undefined },
            stdout: "pipe",
            stderr: "pipe",
          },
        )
        const [pins, summary, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        if (code !== 0) throw new Error(`Engine resolver exited ${code}: ${summary}`)
        expect(pins).toBe(
          `OPENCODE_BROWSER_ENGINE_TRUST=${trusted ? `sha256:${browserPin}` : ""}
OPENCODE_BROWSER_CEF_TRUST=${trusted ? `sha256:${cefPin}` : ""}
OPENCODE_OFFICE_ENGINE_TRUST=${trusted ? `sha256:${officePin}` : ""}
`,
        )
        if (trusted) {
          expect(summary).toBe("")
          return
        }
        expect(summary).toContain("no trusted pins for browser-engine 158.0.7-63")
        expect(summary).toContain("no trusted pins for office-engine 0.5.1-11")
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  ),
)
