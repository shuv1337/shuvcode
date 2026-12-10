import { NodeServices } from "@effect/platform-node"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { expect, spyOn, test } from "bun:test"
import { Effect, FileSystem, Layer, PlatformError, Stream } from "effect"
import { OPENCODE_CHANNEL, OPENCODE_LOCAL, OPENCODE_VERSION } from "../src/version"
import { ChildProcessSpawner } from "effect/process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Updater } from "../src/services/updater"
import { testEffect } from "../../core/test/lib/effect"
import { isolatedEnv } from "./fixture/environment"

const it = testEffect(NodeServices.layer)
const hostPackage = `shuvcode-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const hostCommand = process.platform === "win32" ? "shuvcode.exe" : "shuvcode"

declare const OPENCODE_CLI_NAME: string | undefined

function fixture(
  respond: (command: {
    readonly command: string
    readonly args: ReadonlyArray<string>
    readonly path?: string
  }) => Partial<AppProcess.RunResult> & {
    error?: AppProcess.AppProcessError
  } = () => ({}),
  name = "shuvcode",
  failCleanup = false,
  manifest: Updater.Manifest = { name, bin: { shuvcode: "bin/shuvcode" } },
  layout?: "prefix" | "platform-prefix" | "volta" | "mise",
  registry: { version: string; status: number; platformStatus?: number; tarballStatus?: number } = {
    version: "2.3.4",
    status: 200,
  },
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-updater-" })
    const execPath = process.execPath
    const directory =
      layout === "prefix"
        ? path.join(root, "lib", "node_modules", name)
        : layout === "platform-prefix"
          ? path.join(root, "lib", "node_modules", name, "node_modules", manifest.name)
          : layout === "volta"
            ? path.join(root, "tools", "image", "packages", name)
            : layout === "mise"
              ? path.join(root, "installs", `npm-${name}`, "1.0.0", "lib", "node_modules", name)
              : path.join(root, "package")
    const executable = path.join(directory, "bin", "shuvcode")
    yield* fs.makeDirectory(path.dirname(executable), { recursive: true })
    yield* fs.writeFileString(executable, "binary")
    yield* fs.writeFileString(path.join(directory, "package.json"), JSON.stringify(manifest))
    if (layout === "prefix" || layout === "platform-prefix") {
      yield* fs.makeDirectory(path.join(root, "bin"), { recursive: true })
      yield* fs.writeFileString(path.join(root, "bin", "npm"), "npm")
    }
    // The updater uses global fetch; scope this replacement to each install test.
    const request = yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(globalThis, "fetch").mockImplementation(
          Object.assign(
            async (input: string | URL | Request, init?: RequestInit) => {
              const url = String(input)
              if (url === `https://registry.npmjs.org/${name}/${encodeURIComponent(OPENCODE_CHANNEL)}`)
                return Response.json({ version: registry.version }, { status: registry.status })
              const archive = /^https:\/\/registry\.npmjs\.org\/([^/]+)\/-\/\1-([^/]+)\.tgz$/.exec(url)
              if (archive && init?.method === "HEAD")
                return new Response(null, { status: registry.tarballStatus ?? 200 })
              const platform = /^https:\/\/registry\.npmjs\.org\/([^/]+)\/([^/]+)$/.exec(url)
              if (platform && (init?.method ?? "GET") === "GET") {
                const packageName = decodeURIComponent(platform[1])
                const version = decodeURIComponent(platform[2])
                return Response.json(
                  {
                    version,
                    dist: {
                      tarball: `https://registry.npmjs.org/${packageName}/-/${packageName}-${version}.tgz`,
                    },
                  },
                  { status: registry.platformStatus ?? 200 },
                )
              }
              throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url}`)
            },
            { preconnect: fetch.preconnect },
          ),
        ),
      ),
      (request) => Effect.sync(() => request.mockRestore()),
    )
    const global = Global.make({
      home: path.join(root, "home"),
      data: path.join(root, "data"),
      cache: path.join(root, "cache"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      tmp: path.join(root, "tmp"),
      bin: path.join(root, "bin"),
      log: path.join(root, "log"),
      repos: path.join(root, "repos"),
    })
    const commands: string[][] = []
    const updater = yield* Updater.Service.pipe(
      Effect.provide(Updater.layer),
      Effect.provide(
        LayerNode.compile(EffectFlock.node, {
          replacements: [Global.node.replace(Layer.succeed(Global.Service, global))],
        }),
      ),
      Effect.provideService(Global.Service, global),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        remove: (target, options) =>
          failCleanup && target.startsWith(global.cache)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "remove",
                  pathOrDescriptor: target,
                }),
              )
            : fs.remove(target, options),
        realPath: (input) => (input === execPath ? Effect.succeed(executable) : fs.realPath(input)),
      }),
      Effect.provideService(
        AppProcess.Service,
        AppProcess.Service.of({
          ...spawner,
          run: (command) =>
            Effect.suspend(() => {
              if (command._tag !== "StandardCommand") return Effect.die("Unexpected piped install command")
              const args = command.args.map(String)
              commands.push([command.command, ...args])
              const result = respond({ command: command.command, args, path: command.options.env?.PATH?.toString() })
              if (result.error) return Effect.fail(result.error)
              return Effect.succeed({
                command: command.command,
                exitCode: 0,
                stdout: Buffer.from(
                  args[0] === "pm" && args[1] === "bin"
                    ? global.bin
                    : args[0] === "--version"
                      ? `shuvcode v${commands
                          .flat()
                          .findLast((arg) => arg.startsWith(`${name}@`))
                          ?.slice(name.length + 1)}\n`
                      : "",
                ),
                stderr: Buffer.alloc(0),
                stdoutTruncated: false,
                stderrTruncated: false,
                ...result,
              })
            }),
          runStream: () => Stream.die("Unexpected streaming install command"),
        }),
      ),
    )
    return { updater, commands, global, fs, executable, root, request }
  })
}

const windows = process.platform === "win32" ? it.live : it.live.skip
const unix = process.platform === "win32" ? it.live.skip : it.live

unix("npm updates and removes the running copy through its owning prefix", () =>
  Effect.gen(function* () {
    const paths: Array<string | undefined> = []
    const test = yield* fixture(
      (command) => {
        if (command.command.endsWith(`${path.sep}npm`)) {
          paths.push(command.path)
          return { stdout: Buffer.from("shuvcode") }
        }
        return {}
      },
      "shuvcode",
      false,
      undefined,
      "prefix",
    )
    expect(yield* test.updater.method()).toBe("npm")
    yield* test.updater.upgrade("npm", "2.2.7-shuv.1")
    expect(test.commands).toContainEqual([
      path.join(test.root, "bin", "npm"),
      "install",
      "--global",
      "--prefix",
      test.root,
      "--allow-scripts=shuvcode",
      "--force",
      "shuvcode@2.2.7-shuv.1",
    ])
    expect(test.updater.removal("npm")?.command).toEqual([
      path.join(test.root, "bin", "npm"),
      "uninstall",
      "--global",
      "--prefix",
      test.root,
      "shuvcode",
    ])
    expect(test.commands.at(-1)).toEqual([path.join(test.root, "bin", "shuvcode"), "--version"])
    expect(paths).toHaveLength(2)
    expect(paths.every((value) => value?.startsWith(`${path.join(test.root, "bin")}${path.delimiter}`))).toBe(true)
  }),
)
unix("npm locates the owning prefix through the fork's nested native platform package", () =>
  Effect.gen(function* () {
    const test = yield* fixture(
      (command) => (command.args[0] === "--version" ? {} : { stdout: Buffer.from("shuvcode") }),
      "shuvcode",
      false,
      { name: hostPackage },
      "platform-prefix",
    )
    expect(yield* test.updater.method()).toBe("npm")
    yield* test.updater.upgrade("npm", "2.2.7-shuv.1")
    expect(test.commands.slice(-2)).toEqual([
      [
        path.join(test.root, "bin", "npm"),
        "install",
        "--global",
        "--prefix",
        test.root,
        "--allow-scripts=shuvcode",
        "--force",
        "shuvcode@2.2.7-shuv.1",
      ],
      [path.join(test.root, "bin", "shuvcode"), "--version"],
    ])
  }),
)
;[
  { name: "a stale version", result: { stdout: Buffer.from("shuvcode v2.2.6-shuv.1\n") } },
  { name: "a failing launcher", result: { exitCode: 1, stderr: Buffer.from("Missing platform binary package") } },
].forEach(({ name, result }) => {
  unix(`npm does not report success when the owning prefix runs ${name}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        (command) => (command.args[0] === "--version" ? result : {}),
        "shuvcode",
        false,
        undefined,
        "prefix",
      )
      const error = yield* test.updater.upgrade("npm", "2.2.7-shuv.1").pipe(Effect.flip)
      expect(error).toBeInstanceOf(Updater.UpgradeError)
      if (!(error instanceof Updater.UpgradeError)) return
      expect(error.title).toBe("Shuvcode upgrade verification failed")
      expect(error.detail).toStartWith(`npm did not provide a working ${hostPackage}@2.2.7-shuv.1. `)
      expect(error.command).toBe(
        `${path.join(test.root, "bin", "npm")} install --global --prefix ${test.root} --allow-scripts=shuvcode --force shuvcode@2.2.7-shuv.1`,
      )
      expect(test.commands.at(-1)).toEqual([path.join(test.root, "bin", "shuvcode"), "--version"])
    }),
  )
})
;[
  { name: "platform package", registry: { platformStatus: 404 }, detail: "The npm registry returned HTTP 404 for" },
  {
    name: "platform archive",
    registry: { tarballStatus: 404 },
    detail: "The platform binary archive for",
  },
].forEach(({ name, registry, detail }) => {
  it.live(`every method stops before installing while the ${name} is not served`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), "shuvcode", false, undefined, undefined, {
        version: "2.3.4",
        status: 200,
        ...registry,
      })
      yield* Effect.forEach(Updater.methods, (method) =>
        Effect.gen(function* () {
          const error = yield* test.updater.upgrade(method, "2.3.5").pipe(Effect.flip)
          expect(error).toBeInstanceOf(Updater.UpgradeError)
          if (!(error instanceof Updater.UpgradeError)) return
          expect(error.title).toBe("Shuvcode update is not ready for this platform yet")
          expect(error.detail).toStartWith(`${detail} ${hostPackage}@2.3.5`)
        }),
      )
      expect(test.commands).toEqual([])
      expect(yield* test.fs.exists(test.global.cache)).toBe(false)
    }),
  )
})
;(["volta", "mise"] as const).forEach((layout) => {
  it.live(`leaves ${layout}-managed installations to their owner`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), "shuvcode", false, undefined, layout)
      expect(yield* test.updater.method()).toBeUndefined()
      const error = yield* test.updater.managed("2.2.7-shuv.1")
      expect(error?.command).toBe(`${layout === "volta" ? "volta install " : "mise use -g npm:"}shuvcode@2.2.7-shuv.1`)
      expect(test.commands).toEqual([])
    }),
  )
})
;[
  { name: "shuvcode", channel: "latest" },
  { name: "shuvcode-node", channel: "latest" },
  { name: "shuvcode", channel: "local" },
].forEach(({ name, channel }) => {
  it.live(`checks ${name} updates on the ${channel} channel`, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-updater-check-" })
      const child = Bun.spawn(
        [
          process.execPath,
          "test",
          import.meta.path,
          "--define",
          'OPENCODE_VERSION="2.3.4"',
          "--define",
          `OPENCODE_CLI_NAME=${JSON.stringify(name)}`,
          "--define",
          `OPENCODE_CHANNEL=${JSON.stringify(channel)}`,
          "--test-name-pattern",
          "^update check respects ",
        ],
        {
          cwd: path.join(import.meta.dir, ".."),
          stdout: "ignore",
          stderr: "pipe",
          env: isolatedEnv(root, { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }),
        },
      )
      const [code, stderr] = yield* Effect.promise(() => Promise.all([child.exited, new Response(child.stderr).text()]))
      expect(code, stderr).toBe(0)
      expect(stderr).toContain("3 pass")
    }),
  )
})

if (OPENCODE_VERSION === "2.3.4") {
  ;(
    [
      { layout: undefined, owner: undefined, command: undefined },
      { layout: "volta", owner: "Volta", command: "volta install " },
      { layout: "mise", owner: "mise", command: "mise use -g npm:" },
    ] as const
  ).forEach(({ layout, owner, command }) => {
    it.live(`update check respects ${layout ?? "unmanaged"} installation state`, () =>
      Effect.gen(function* () {
        const registry = { version: "2.3.4", status: 200 }
        const test = yield* fixture(() => ({}), Updater.packageName, false, undefined, layout, registry)
        if (OPENCODE_LOCAL) {
          expect(yield* test.updater.check()).toEqual({
            type: "unavailable",
            message: "This build runs from a source checkout. Use an installed Shuvcode release to check for updates.",
          })
          expect(test.request).not.toHaveBeenCalled()
          expect(test.commands).toEqual([])
          return
        }
        expect(yield* test.updater.check()).toBeUndefined()
        expect(test.request).toHaveBeenCalledTimes(1)
        registry.version = "2.3.5"
        expect(yield* test.updater.check()).toEqual(
          owner
            ? {
                type: "unavailable",
                message: `Shuvcode is managed by ${owner}. Update it with ${command}${Updater.packageName}@2.3.5`,
              }
            : { type: "available", version: "2.3.5" },
        )
        expect(test.request).toHaveBeenCalledTimes(2)
        registry.version = "invalid"
        expect((yield* test.updater.check().pipe(Effect.flip)).message).toBe("Invalid version: invalid")
        registry.status = 503
        const error = yield* test.updater.check().pipe(Effect.flip)
        expect(error).toBeInstanceOf(Updater.UpgradeError)
        expect(error.message).toBe("The npm registry returned HTTP 503.")
        expect(test.commands).toEqual([])
      }),
    )
  })
}

const installs = [
  {
    method: "npm",
    command: ["npm", "install", "--global", "--allow-scripts=shuvcode", "--force", "shuvcode@2.3.4-beta.1"],
  },
  {
    method: "pnpm",
    command: ["pnpm", "add", "--global", "--allow-build=shuvcode", "shuvcode@2.3.4-beta.1"],
  },
  { method: "yarn", command: ["yarn", "global", "add", "shuvcode@2.3.4-beta.1"] },
] as const

installs.forEach(({ method, command }) => {
  it.live(`${method} installs the explicit fork package version without a leading v`, () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      yield* test.updater.upgrade(method, "v2.3.4-beta.1")
      expect(test.commands).toEqual([[...command]])
    }),
  )
})
;[0, 1].forEach((exitCode) => {
  it.live(`bun isolates and removes its install cache after exit ${exitCode}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => {
        if (command.args[0] !== "install") return {}
        expect(command.command).toBe("bun")
        expect(existsSync(command.args[4])).toBe(true)
        return { exitCode, stderr: Buffer.from("bun install failed") }
      })
      const result = yield* test.updater.upgrade("bun", "v2.3.4-beta.1").pipe(Effect.flip, Effect.option)
      const cache = test.commands[0]?.[5]
      expect(cache).toStartWith(path.join(test.global.cache, "update-"))
      expect(test.commands).toEqual([
        [
          "bun",
          "install",
          "--global",
          "--trust",
          "--cache-dir",
          cache,
          "shuvcode@2.3.4-beta.1",
          `${hostPackage}@2.3.4-beta.1`,
        ],
        ...(exitCode === 0
          ? [
              ["bun", "pm", "bin", "-g"],
              [path.join(test.global.bin, hostCommand), "--version"],
            ]
          : []),
      ])
      expect(yield* test.fs.readDirectory(test.global.cache)).toEqual([])
      expect(result._tag).toBe(exitCode === 0 ? "None" : "Some")
      if (result._tag === "Some") expect(result.value.message).toBe("bun install failed")
    }),
  )
})

it.live("bun ignores install cache cleanup failures", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => ({}), "shuvcode", true)
    yield* test.updater.upgrade("bun", "v2.3.4-beta.1")
    expect(test.commands).toHaveLength(3)
  }),
)
;["shuvcode-darwin-arm64", "shuvcode-linux-x64-baseline-musl"].forEach((platform) => {
  it.live(`bun requires and verifies the matching ${platform} package`, () =>
    Effect.gen(function* () {
      const test = yield* fixture(() => ({}), "shuvcode", false, { name: platform })
      yield* test.updater.upgrade("bun", "2.2.7-shuv.1")
      expect(test.commands[0].slice(-2)).toEqual(["shuvcode@2.2.7-shuv.1", `${platform}@2.2.7-shuv.1`])
      expect(test.commands.slice(1)).toEqual([
        ["bun", "pm", "bin", "-g"],
        [path.join(test.global.bin, hostCommand), "--version"],
      ])
    }),
  )
})
;[
  {
    name: "missing platform package",
    result: { exitCode: 1, stderr: Buffer.from("Failed to find Shuvcode binary package") },
  },
  { name: "stale binary", result: { stdout: Buffer.from("shuvcode v2.2.6-shuv.1") } },
  { name: "missing executable", result: { error: new AppProcess.AppProcessError({ command: "shuvcode" }) } },
].forEach(({ name, result }) => {
  it.live(`bun does not report success after installing a ${name}`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => (command.args[0] === "--version" ? result : {}), "shuvcode", false, {
        name: "shuvcode-darwin-arm64",
      })
      const error = yield* test.updater.upgrade("bun", "2.2.7-shuv.1").pipe(Effect.flip)
      expect(error).toBeInstanceOf(Updater.UpgradeError)
      expect(error.message).toContain("Bun did not provide a working shuvcode-darwin-arm64@2.2.7-shuv.1")
      if (!(error instanceof Updater.UpgradeError)) return
      expect(error.title).toBe("Shuvcode upgrade verification failed")
      expect(error.command).toBe(
        "bun install --global --trust shuvcode@2.2.7-shuv.1 shuvcode-darwin-arm64@2.2.7-shuv.1",
      )
      expect(yield* test.fs.readDirectory(test.global.cache)).toEqual([])
    }),
  )
})

it.live("bun rejects an unavailable global bin directory instead of checking PATH", () =>
  Effect.gen(function* () {
    const test = yield* fixture((command) => (command.args[0] === "pm" ? { stdout: Buffer.alloc(0) } : {}))
    const error = yield* test.updater.upgrade("bun", "2.2.7-shuv.1").pipe(Effect.flip)
    expect(error.message).toContain("absolute global bin directory")
    expect(test.commands).toHaveLength(2)
  }),
)

test("fork supports only package managers, not a curl installer", () => {
  expect(Updater.methods).toEqual(["npm", "pnpm", "bun", "yarn"])
})

it.live("invalid version targets never execute a command or create a cache", () =>
  Effect.gen(function* () {
    const test = yield* fixture()
    yield* Effect.forEach(Updater.methods, (method) =>
      Effect.forEach(
        ["", "latest", "2.3", "01.2.3", "vv2.3.4", "2.3.4; echo unsafe", "--global", "v2.3.4\n--force"],
        (version) =>
          Effect.gen(function* () {
            const error = yield* test.updater.upgrade(method, version).pipe(Effect.flip)
            expect(error.message).toBe(`Invalid version: ${version}`)
          }),
      ),
    )
    expect(test.commands).toEqual([])
    expect(yield* test.fs.exists(test.global.cache)).toBe(false)
  }),
)

it.live("install failures expose stderr and process errors do not report success", () =>
  Effect.gen(function* () {
    const failed = yield* fixture(() => ({ exitCode: 1, stderr: Buffer.from("  registry denied access\n") }))
    const error = yield* failed.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(error.message).toBe("registry denied access")
    const missing = yield* fixture(() => ({ error: new AppProcess.AppProcessError({ command: "npm" }) }))
    const unavailable = yield* missing.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(unavailable.message).toBe("Failed to update with npm")
    expect(failed.commands).toHaveLength(1)
    expect(missing.commands).toHaveLength(1)
  }),
)
;(["npm", "pnpm", "bun", "yarn", undefined] as const).forEach((method) => {
  it.live(`method detection identifies ${method ?? "an unknown installation"} using the fork package`, () =>
    Effect.gen(function* () {
      const test = yield* fixture((command) => ({
        stdout: Buffer.from(command.command === method ? "shuvcode@2.3.4" : "@opencode/cli@2.3.4 opencode-ai@1.0.0"),
      }))
      expect(yield* test.updater.method()).toBe(method)
      expect(test.commands).toEqual([
        ["npm", "list", "-g", "--depth=0", "shuvcode"],
        ["pnpm", "list", "-g", "--depth=0", "shuvcode"],
        ["bun", "pm", "ls", "-g"],
        ["yarn", "global", "list"],
      ])
    }),
  )
})

it.live("method detection maps the launched platform package back to the fork package", () =>
  Effect.gen(function* () {
    // launcher.mjs spawns node_modules/shuvcode-<platform>-<arch>/bin/shuvcode, so the
    // manifest next to the running binary is the platform package without a bin field.
    const test = yield* fixture(
      (command) => ({ stdout: Buffer.from(command.command === "npm" ? "shuvcode@2.3.4" : "") }),
      "shuvcode",
      false,
      { name: "shuvcode-darwin-arm64" },
    )
    expect(yield* test.updater.method()).toBe("npm")
    expect(test.commands[0]).toEqual(["npm", "list", "-g", "--depth=0", "shuvcode"])
    expect(test.updater.removal("npm")?.command).toEqual(["npm", "uninstall", "--global", "shuvcode"])
  }),
)

it.live("method detection ignores unrelated packages next to the binary", () =>
  Effect.gen(function* () {
    const test = yield* fixture(() => ({ stdout: Buffer.from("shuvcode@2.3.4") }), "shuvcode", false, {
      name: "bun",
      bin: { bun: "bin/bun" },
    })
    expect(yield* test.updater.method()).toBeUndefined()
    expect(test.commands).toEqual([])
  }),
)

test("installedPackageName resolves wrapper and platform package layouts", () => {
  const bin = path.join(path.sep, "prefix", "lib", "node_modules", "pkg", "bin", "shuvcode")
  expect(Updater.installedPackageName(bin, { name: "shuvcode", bin: { shuvcode: "./bin/shuvcode" } })).toBe("shuvcode")
  expect(
    Updater.installedPackageName(bin, { name: "shuvcode", bin: { shuvcode: "./bin/launcher.mjs" } }),
  ).toBeUndefined()
  expect(Updater.installedPackageName(bin, { name: "shuvcode-darwin-arm64" })).toBe("shuvcode")
  expect(Updater.installedPackageName(bin, { name: "shuvcode-linux-x64-baseline-musl" })).toBe("shuvcode")
  expect(Updater.installedPackageName(bin, { name: "shuvcode-node-windows-x64" })).toBe("shuvcode-node")
  expect(Updater.installedPackageName(bin, { name: "shuvcode-darwin-arm64-extra" })).toBeUndefined()
  expect(Updater.installedPackageName(bin, { name: "bun", bin: { bun: "bin/shuvcode" } })).toBeUndefined()
  expect(
    Updater.installedPackageName(path.join(path.sep, "cache", "shuvcode-darwin-arm64", "shuvcode"), {
      name: "shuvcode-darwin-arm64",
    }),
  ).toBeUndefined()
})

it.live("method detection tolerates unavailable package managers", () =>
  Effect.gen(function* () {
    const test = yield* fixture((command) =>
      command.command === "yarn"
        ? { stdout: Buffer.from("shuvcode@2.3.4") }
        : { error: new AppProcess.AppProcessError({ command: command.command }) },
    )
    expect(yield* test.updater.method()).toBe("yarn")
    expect(test.commands).toHaveLength(4)
  }),
)

// Links are named shuvcode-upgrade-<pid>-<random>.exe; read them from inside the installer run.
const links = (directory: string) =>
  existsSync(directory) ? readdirSync(directory).filter((name) => name.startsWith("shuvcode-")) : []
const upgradeLinks = (directory: string) =>
  links(directory).filter((name) => name.startsWith(`shuvcode-upgrade-${process.pid}-`))

windows("windows keeps a second link to the running binary in the cache while the installer runs", () =>
  Effect.gen(function* () {
    const layout = { executable: "", cache: "" }
    const test = yield* fixture(() => {
      expect(readFileSync(layout.executable, "utf8")).toBe("binary")
      const held = upgradeLinks(layout.cache)
      expect(held).toHaveLength(1)
      expect(readFileSync(path.join(layout.cache, held[0]), "utf8")).toBe("binary")
      return {}
    })
    layout.executable = test.executable
    layout.cache = test.global.cache
    yield* test.fs.makeDirectory(test.global.cache, { recursive: true })
    // pid 999999999 does not exist; pid 4 is System, alive but not openable (EPERM).
    yield* test.fs.writeFileString(path.join(test.global.cache, "shuvcode-upgrade-999999999-dead.exe"), "exited")
    yield* test.fs.writeFileString(path.join(test.global.cache, "shuvcode-service-4-aa.exe"), "inaccessible")
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(test.commands).toHaveLength(3)
    // The installed path never disappears; the extra link is released and only dead ones are swept.
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
    expect(links(test.global.cache)).toEqual(["shuvcode-service-4-aa.exe"])
  }),
)

windows("windows releases the link when the installer fails", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(() => {
      expect(upgradeLinks(layout.cache)).toHaveLength(1)
      return { exitCode: 1, stderr: Buffer.from("registry denied access") }
    })
    layout.cache = test.global.cache
    const error = yield* test.updater.upgrade("npm", "2.3.4").pipe(Effect.flip)
    expect(error.message).toBe("registry denied access")
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
    expect(links(test.global.cache)).toEqual([])
  }),
)

windows("windows keeps the uninstall link in the temporary directory, not the removed cache", () =>
  Effect.gen(function* () {
    const layout = { tmp: "" }
    const test = yield* fixture(() => {
      expect(upgradeLinks(layout.tmp)).toHaveLength(1)
      return {}
    })
    layout.tmp = test.global.tmp
    yield* test.fs.makeDirectory(test.global.cache, { recursive: true })
    const removal = test.updater.removal("bun")
    if (!removal) return yield* Effect.die("Expected bun removal command")
    yield* removal.run
    expect(test.commands).toEqual([["bun", "remove", "--global", "shuvcode"]])
    expect(links(test.global.cache)).toEqual([])
    expect(links(test.global.tmp)).toEqual([])
  }),
)

windows("windows leaves a source checkout's runtime alone", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(() => {
      expect(links(layout.cache)).toEqual([])
      return {}
    }, "not-shuvcode")
    layout.cache = test.global.cache
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(test.commands).toHaveLength(3)
  }),
)

unix("other platforms never link the running binary", () =>
  Effect.gen(function* () {
    const layout = { cache: "" }
    const test = yield* fixture(() => {
      expect(links(layout.cache)).toEqual([])
      return {}
    })
    layout.cache = test.global.cache
    yield* test.updater.upgrade("bun", "2.3.4")
    expect(yield* test.fs.readFileString(test.executable)).toBe("binary")
  }),
)

test("Node distribution honors the compile-time CLI name", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      import.meta.path,
      "--define",
      'OPENCODE_CLI_NAME="shuvcode-node"',
      "--test-name-pattern",
      "^Node distribution resolves the published npm package$",
    ],
    {
      cwd: path.join(import.meta.dir, ".."),
      stdout: "ignore",
      stderr: "pipe",
      // Bun 1.4 can reuse cached modules compiled with different --define values.
      env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    },
  )
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(code, stderr).toBe(0)
  expect(stderr).toContain("1 pass")
})

if (typeof OPENCODE_CLI_NAME === "string" && OPENCODE_CLI_NAME === "shuvcode-node") {
  it.live("Node distribution resolves the published npm package", () =>
    Effect.gen(function* () {
      const test = yield* fixture(
        (command) =>
          command.args[0] === "list" || command.args[1] === "list" || command.args[1] === "ls"
            ? { stdout: Buffer.from(command.command === "npm" ? "shuvcode-node@2.3.4" : "") }
            : {},
        "shuvcode-node",
      )
      expect(yield* test.updater.method()).toBe("npm")
      yield* test.updater.upgrade("npm", "v2.3.4")
      yield* test.updater.upgrade("pnpm", "v2.3.4")
      expect(test.commands).toEqual([
        ["npm", "list", "-g", "--depth=0", "shuvcode-node"],
        ["pnpm", "list", "-g", "--depth=0", "shuvcode-node"],
        ["bun", "pm", "ls", "-g"],
        ["yarn", "global", "list"],
        ["npm", "install", "--global", "--allow-scripts=shuvcode-node", "shuvcode-node@2.3.4"],
        ["pnpm", "add", "--global", "--allow-build=shuvcode-node", "shuvcode-node@2.3.4"],
      ])
      yield* test.updater.upgrade("bun", "v2.3.4")
      expect(test.commands[6].slice(-2)).toEqual([
        "shuvcode-node@2.3.4",
        `${hostPackage.replace("shuvcode-", "shuvcode-node-")}@2.3.4`,
      ])
      expect(test.commands.at(-1)).toEqual([
        path.join(test.global.bin, process.platform === "win32" ? "shuvcode-node.exe" : "shuvcode-node"),
        "--version",
      ])
    }),
  )
}

it.live("turns the Desktop refresh on from the global config documents, as Core resolves them", () =>
  Effect.gen(function* () {
    // An ambient OPENCODE_FLAGS would decide the flag before any config is read.
    const ambient = process.env.OPENCODE_FLAGS
    yield* Effect.acquireRelease(
      Effect.sync(() => void delete process.env.OPENCODE_FLAGS),
      () => Effect.sync(() => void (ambient === undefined || (process.env.OPENCODE_FLAGS = ambient))),
    )
    // The refresh reports something whenever it runs, and nothing while the flag keeps it off. This is a release
    // build with no Desktop installed in its home, so it never gets as far as the network.
    const refreshes = (documents: Record<string, object>, channel = "latest") =>
      Effect.gen(function* () {
        const test = yield* fixture().pipe(Effect.provideService(Updater.Channel, channel))
        yield* test.fs.makeDirectory(test.global.config, { recursive: true })
        yield* Effect.forEach(Object.entries(documents), ([name, document]) =>
          test.fs.writeFileString(path.join(test.global.config, name), JSON.stringify(document)),
        )
        return (yield* test.updater.desktop("2.5.1-shuv.1")) !== undefined
      })
    const flag = (value: boolean) => ({ experimental: { desktop_update: value } })

    expect(yield* refreshes({})).toBe(false)
    expect(yield* refreshes({ "opencode.json": flag(true) })).toBe(true)
    expect(yield* refreshes({ "opencode.jsonc": flag(true) })).toBe(true)
    // opencode.jsonc outranks opencode.json, and a flag named there outranks all_flags anywhere.
    expect(yield* refreshes({ "opencode.json": flag(true), "opencode.jsonc": flag(false) })).toBe(false)
    expect(yield* refreshes({ "opencode.json": flag(false), "opencode.jsonc": flag(true) })).toBe(true)
    expect(
      yield* refreshes({ "opencode.json": { experimental: { all_flags: true } }, "opencode.jsonc": flag(false) }),
    ).toBe(false)
    // all_flags survives a higher document whose experimental block is about something else.
    expect(
      yield* refreshes({
        "opencode.json": { experimental: { all_flags: true } },
        "opencode.jsonc": { experimental: { rich_media: false } },
      }),
    ).toBe(true)
    // config.json holds the V1 update policy and is not a config document.
    expect(yield* refreshes({ "config.json": flag(true) })).toBe(false)
    // Only stable builds have Desktop releases.
    expect(yield* refreshes({ "opencode.json": flag(true) }, "beta")).toBe(false)
  }),
)
