import { resolveFlag } from "@opencode/tui/config/flag-state"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { EffectFlock } from "@opencode/util/effect-flock"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_LOCAL, OPENCODE_VERSION } from "../version"
import { Context, Duration, Effect, FileSystem, Layer, Option, Ref, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { parse, type ParseError } from "jsonc-parser"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { DesktopUpdate } from "./desktop-update"
import { RetainedImage } from "./retained-image"
import { action, parseReleaseVersion, type Policy } from "./updater-action"
import { errorMessage } from "../util/error"

declare const OPENCODE_CLI_NAME: string | undefined

// The fork publishes its own npm packages, so the update target is fixed at build
// time instead of resolved from an update service.
export const packageName =
  typeof OPENCODE_CLI_NAME === "string" && OPENCODE_CLI_NAME === "shuvcode-node" ? OPENCODE_CLI_NAME : "shuvcode"

export const methods = ["npm", "pnpm", "bun", "yarn"] as const
export type Method = (typeof methods)[number]
export type RunResult = { readonly type: "available" | "installed"; readonly version: string }
export type CheckResult = RunResult | { readonly type: "unavailable"; readonly message: string }
export type DesktopResult = DesktopUpdate.Result | { readonly type: "failed"; readonly message: string }

export class UpgradeError extends Error {
  readonly title: string
  readonly detail: string
  readonly command?: string
  readonly retry: string

  constructor(
    input: {
      readonly title: string
      readonly detail: string
      readonly command?: string
      readonly retry: string
    },
    options?: ErrorOptions,
  ) {
    super(input.detail, options)
    this.name = "UpgradeError"
    this.title = input.title
    this.detail = input.detail
    this.command = input.command
    this.retry = input.retry
  }
}

const installNames: Record<Method, string> = {
  npm: "npm",
  pnpm: "pnpm",
  bun: "Bun",
  yarn: "Yarn",
}

function conciseDetail(input: string) {
  const lines = stripVTControlCharacters(input)
    .trim()
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  const tail = lines.slice(-12).join("\n")
  const clipped = tail.length > 2_000
  const detail = clipped ? `…${tail.slice(-1_999)}` : tail
  if (!detail) return
  if (lines.length <= 12 && !clipped) return detail
  return `${detail}\n\nOutput shortened to the last 12 lines.`
}

function errorDetail(cause: unknown): string {
  if (cause instanceof AppProcess.AppProcessError) {
    const stderr = conciseDetail(cause.stderr ?? "")
    if (stderr) return stderr
    if (cause.cause !== undefined) return errorDetail(cause.cause)
    return cause.message
  }
  if (cause instanceof Error) {
    const detail = cause.cause === undefined ? undefined : errorDetail(cause.cause)
    if (!detail || detail === cause.message) return cause.message
    return `${cause.message}: ${detail}`
  }
  return errorMessage(cause)
}

function resultDetail(result: { code: number; stdout: string; stderr: string }) {
  return (
    conciseDetail(result.stderr) ??
    conciseDetail(result.stdout) ??
    `The command exited with code ${result.code} without any error output.`
  )
}

export interface Interface {
  readonly run: (onInstall?: (version: string) => void) => Effect.Effect<RunResult | undefined>
  readonly check: () => Effect.Effect<CheckResult | undefined, Error>
  readonly apply: (version: string) => Effect.Effect<void, Error>
  readonly method: () => Effect.Effect<Method | undefined>
  readonly managed: (version?: string) => Effect.Effect<UpgradeError | undefined, Error>
  readonly latest: () => Effect.Effect<string, Error>
  readonly upgrade: (method: Method, version: string) => Effect.Effect<void, Error>
  /**
   * Refreshes an installed Shuvcode Desktop from the release's Desktop asset. A Desktop problem is a result, never a
   * failure, so it cannot fail an upgrade. Returns nothing while the `desktop_update` flag is off.
   */
  readonly desktop: (version: string, onDownload?: (name: string) => void) => Effect.Effect<DesktopResult | undefined>
  readonly removal: (
    method: Method,
  ) => { readonly command: ReadonlyArray<string>; readonly run: Effect.Effect<void, Error> } | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/Updater") {}

/** The build channel the Desktop refresh checks, so a test can run it as a release build. */
export const Channel = Context.Reference<string>("@opencode/cli/Updater/Channel", {
  defaultValue: () => OPENCODE_CHANNEL,
})

export interface Manifest {
  readonly name: string
  readonly bin?: Record<string, string>
}

// Released packages ship launcher.mjs as the wrapper bin, which spawns the compiled
// binary from shuvcode[-node]-<platform>-<arch>[-baseline][-musl]/bin. The running
// process therefore lives inside the platform package, while the package manager
// only knows about the wrapper package that pulled it in.
const platformPackage = /^(shuvcode(?:-node)?)-(?:darwin|linux|windows)-(?:x64|arm64|arm)(?:-baseline)?(?:-musl)?$/

const decodePlatformMetadata = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String }) })),
)

export function installedPackageName(executable: string, manifest: Manifest): string | undefined {
  const directory = path.dirname(path.dirname(executable))
  if (/^shuvcode(?:-node)?$/.test(manifest.name)) {
    if (Object.values(manifest.bin ?? {}).some((bin) => path.resolve(directory, bin) === executable))
      return manifest.name
    return
  }
  const match = platformPackage.exec(manifest.name)
  if (!match) return
  if (path.basename(path.dirname(executable)) !== "bin") return
  return match[1]
}

export function decodePolicy(text: string): Policy | undefined {
  // The CLI only projects this host-level preference instead of initializing
  // the location-scoped server configuration graph.
  const errors: ParseError[] = []
  const input: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof input !== "object" || input === null) return
  if ("update" in input) {
    const value = input.update
    if (value === "disable" || value === "notify" || value === "auto") return value
    return
  }
  if (!("autoupdate" in input)) return
  if (input.autoupdate === false) return "disable"
  if (input.autoupdate === "notify") return "notify"
  if (input.autoupdate === true) return "auto"
}

/** The boolean `experimental` settings of a global config document, which hold its feature flags. */
export function decodeExperimental(text: string): Record<string, boolean> | undefined {
  const errors: ParseError[] = []
  const input: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof input !== "object" || input === null || !("experimental" in input)) return
  const value = input.experimental
  if (typeof value !== "object" || value === null) return
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
  )
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const global = yield* Global.Service
  const channel = yield* Channel
  const appProcess = yield* AppProcess.Service
  const flock = yield* EffectFlock.Service
  const installedVersion = yield* Ref.make(OPENCODE_VERSION)
  const installed = yield* Effect.gen(function* () {
    const executable = yield* fs.realPath(process.execPath)
    const directory = path.dirname(path.dirname(executable))
    const manifest: Manifest = yield* fs
      .readFileString(path.join(directory, "package.json"))
      .pipe(Effect.flatMap((text) => Effect.try(() => JSON.parse(text))))
    // Source invocations run inside Bun or Node, which may themselves be npm packages.
    return { name: installedPackageName(executable, manifest), manifest: manifest.name, executable }
  }).pipe(Effect.orElseSucceed(() => undefined))
  const installedPackage = installed?.name
  const executable = installed?.executable ?? process.execPath
  // Volta packages (tools/image/packages) and mise's npm backend (installs/npm-<name>) keep their own record of the
  // installed version, so updating the copy in place would leave it stale. npm globals under a Volta or mise Node
  // (tools/image/node, installs/node) are ordinary npm installs.
  const installedOwner = !installedPackage
    ? undefined
    : /[\\/]tools[\\/]image[\\/]packages[\\/]/.test(executable)
      ? { name: "Volta", command: "volta install " }
      : /[\\/]installs[\\/]npm-[^\\/]+[\\/]/.test(executable)
        ? { name: "mise", command: "mise use -g npm:" }
        : undefined
  // npm keeps global packages in <prefix>/lib/node_modules on POSIX. The npm on PATH may belong to another Node
  // install (fnm, nvm, mise) or prefix, so target the prefix that owns the running binary. Windows uses
  // <prefix>\node_modules, which Bun and pnpm global installs share, so it keeps the npm on PATH.
  const packageDirectory = path.dirname(path.dirname(executable))
  // The fork executable may live in a nested optional platform package rather
  // than the launcher package. Its validated identity still belongs to this prefix.
  const npmModules = packageDirectory.indexOf("/lib/node_modules/")
  const npmPrefix =
    installedPackage && !installedOwner && process.platform !== "win32" && npmModules >= 0
      ? packageDirectory.slice(0, npmModules) || "/"
      : undefined
  const npmPrefixArgs = npmPrefix ? ["--prefix", npmPrefix] : []
  const npmBin = npmPrefix ? path.join(npmPrefix, "bin") : undefined
  const prefixNpm =
    npmBin && (yield* fs.exists(path.join(npmBin, "npm")).pipe(Effect.orElseSucceed(() => false)))
      ? path.join(npmBin, "npm")
      : undefined
  const npm = prefixNpm ?? "npm"

  const readConfig = <A>(names: ReadonlyArray<string>, decode: (text: string) => A | undefined) =>
    Effect.forEach(names, (name) =>
      fs.readFileString(path.join(global.config, name)).pipe(
        Effect.map(decode),
        Effect.orElseSucceed(() => undefined),
      ),
    )

  const readPolicy = () =>
    readConfig(["config.json", "opencode.json", "opencode.jsonc"], decodePolicy).pipe(
      Effect.map((values) => values.findLast((value) => value !== undefined) ?? "notify"),
    )

  const exec = Effect.fnUntraced(function* (command: string[], timeout: Duration.Input = "30 seconds") {
    // npm and the launchers it links run under the Node in the same prefix, which may not be on PATH.
    const options =
      npmBin && path.dirname(command[0]) === npmBin
        ? { env: { PATH: [npmBin, process.env.PATH].filter(Boolean).join(path.delimiter) }, extendEnv: true }
        : undefined
    return yield* appProcess
      .run(ChildProcess.make(command[0], command.slice(1), options), {
        timeout,
        maxOutputBytes: 100_000,
        maxErrorBytes: 100_000,
      })
      .pipe(
        Effect.map((result) => ({
          code: result.exitCode,
          stdout: result.stdout.toString("utf8"),
          stderr: result.stderr.toString("utf8"),
        })),
      )
  })

  const method = Effect.fnUntraced(function* () {
    if (!installedPackage || installedOwner) return
    const checks: ReadonlyArray<{ method: Method; command: string[] }> = [
      { method: "npm", command: [npm, "list", "-g", "--depth=0", ...npmPrefixArgs, installedPackage] },
      { method: "pnpm", command: ["pnpm", "list", "-g", "--depth=0", installedPackage] },
      { method: "bun", command: ["bun", "pm", "ls", "-g"] },
      { method: "yarn", command: ["yarn", "global", "list"] },
    ]
    const results = yield* Effect.forEach(
      checks,
      (check) =>
        exec(check.command).pipe(
          Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" })),
          Effect.map((result) => ({ check, result })),
        ),
      { concurrency: "unbounded" },
    )
    return results.find((result) => result.result.stdout.includes(installedPackage))?.check.method
  })

  const removal = (method: Method) => {
    if (!installedPackage) return undefined
    const commands = {
      npm: [npm, "uninstall", "--global", ...npmPrefixArgs, installedPackage],
      pnpm: ["pnpm", "remove", "--global", installedPackage],
      bun: ["bun", "remove", "--global", installedPackage],
      yarn: ["yarn", "global", "remove", installedPackage],
    }
    const command = commands[method]
    return {
      command,
      run: retaining(
        exec(command, "5 minutes").pipe(
          Effect.flatMap((result) => (result.code === 0 ? Effect.void : Effect.fail(new Error(resultDetail(result))))),
        ),
        global.tmp,
      ),
    }
  }

  const release = Effect.fnUntraced(function* () {
    // The channel is an npm dist-tag on the fork's own package; there is no update service.
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(`https://registry.npmjs.org/${encodeURIComponent(packageName)}/${encodeURIComponent(OPENCODE_CHANNEL)}`, {
          headers: { "User-Agent": `shuvcode/${OPENCODE_VERSION}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        }),
      catch: (cause) =>
        new UpgradeError(
          {
            title: "Could not check for Shuvcode updates",
            detail: errorDetail(cause),
            retry: "Check your network, then run shuvcode upgrade again.",
          },
          { cause },
        ),
    })
    if (!response.ok)
      return yield* Effect.fail(
        new UpgradeError({
          title: "Could not check for Shuvcode updates",
          detail: `The npm registry returned HTTP ${response.status}.`,
          retry: "Try again in a few minutes.",
        }),
      )
    const data: { version: string } = yield* Effect.tryPromise({
      try: () => response.json(),
      catch: (cause) =>
        new UpgradeError(
          {
            title: "Could not read the Shuvcode update information",
            detail: errorDetail(cause),
            retry: "Try again in a few minutes.",
          },
          { cause },
        ),
    })
    return { package: packageName, version: data.version }
  })

  const latest = () => release().pipe(Effect.map((data) => data.version))

  // Preserve baseline/musl variants from the running binary's manifest.
  const resolveTargetPlatform = (targetPackage: string) =>
    installed?.name && platformPackage.test(installed.manifest)
      ? installed.manifest.replace(installed.name, targetPackage)
      : `${targetPackage}-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`

  // npm may serve a wrapper's dist-tag before this platform's package or archive. Installing then
  // leaves the wrapper without a binary, so check both before touching the installation.
  const verifyPlatformAvailable = Effect.fnUntraced(function* (platform: string, version: string) {
    const request = (url: string, method: "GET" | "HEAD") =>
      Effect.tryPromise({
        try: (signal) =>
          fetch(url, {
            method,
            headers: { "User-Agent": `shuvcode/${OPENCODE_VERSION}`, "Cache-Control": "no-cache" },
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          }),
        catch: (cause) =>
          new UpgradeError(
            {
              title: "Could not check for Shuvcode updates",
              detail: errorDetail(cause),
              retry: "Check your network, then run shuvcode upgrade again.",
            },
            { cause },
          ),
      })
    const notReady = (detail: string) =>
      new UpgradeError({
        title: "Shuvcode update is not ready for this platform yet",
        detail,
        retry:
          "Wait a few minutes for npm to finish publishing all platform packages, then run shuvcode upgrade again.",
      })
    const cancelBody = (res: Response) =>
      Effect.promise(() => res.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore)
    const response = yield* request(
      `https://registry.npmjs.org/${encodeURIComponent(platform)}/${encodeURIComponent(version)}`,
      "GET",
    )
    if (response.status !== 200) {
      yield* cancelBody(response)
      return yield* Effect.fail(
        notReady(`The npm registry returned HTTP ${response.status} for ${platform}@${version}.`),
      )
    }
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) =>
        new UpgradeError(
          {
            title: "Could not check for Shuvcode updates",
            detail: errorDetail(cause),
            retry: "Check your network, then run shuvcode upgrade again.",
          },
          { cause },
        ),
    })
    const tarball = Option.getOrUndefined(decodePlatformMetadata(text))?.dist.tarball
    if (!tarball?.startsWith("https://"))
      return yield* Effect.fail(
        notReady(`The npm registry metadata for ${platform}@${version} is missing its binary archive URL.`),
      )
    const tarballResponse = yield* request(tarball, "HEAD")
    yield* cancelBody(tarballResponse)
    if (tarballResponse.status !== 200)
      return yield* Effect.fail(
        notReady(`The platform binary archive for ${platform}@${version} returned HTTP ${tarballResponse.status}.`),
      )
  })

  const checkVersion = Effect.fnUntraced(function* (executable: string, version: string) {
    const result = yield* exec([executable, "--version"])
    if (result.code !== 0) return yield* Effect.fail(new Error(resultDetail(result)))
    const actual = stripVTControlCharacters(result.stdout)
      .trim()
      .replace(/^shuvcode(?:-node)?\s+/, "")
      .replace(/^v/, "")
    if (actual !== version)
      return yield* Effect.fail(new Error(`Expected version ${version}, received ${actual || "no version"}.`))
  })

  const managedError = (owner: { name: string; command: string }, target: string) =>
    new UpgradeError({
      title: `Shuvcode is managed by ${owner.name}`,
      detail: `This copy was installed with ${owner.name}, which keeps its own record of the installed version, so Shuvcode won't update it directly.`,
      command: `${owner.command}${target}`,
      retry: "Run the command above, then restart Shuvcode.",
    })

  const managedMessage = (error: UpgradeError) => `${error.title}. Update it with ${error.command}`

  const managed = Effect.fnUntraced(function* (input?: string) {
    if (!installedOwner) return
    if (input !== undefined && !parseReleaseVersion(input))
      return yield* Effect.fail(new Error(`Invalid version: ${input}`))
    const data = yield* release()
    return managedError(installedOwner, `${data.package}@${input?.trim().replace(/^v/, "") ?? data.version}`)
  })

  const temporaryDirectory = (prefix: string) =>
    Effect.acquireRelease(fs.makeTempDirectory({ directory: global.cache, prefix }), (directory) =>
      fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
    )

  // On Windows the installer must delete or replace the running binary, which only works
  // while another link to it exists (see RetainedImage). Upgrades keep that link in the
  // cache; uninstall has already removed the cache, so it uses the temporary directory.
  const retaining = <A, E, R>(effect: Effect.Effect<A, E, R>, directory = global.cache) => {
    if (process.platform !== "win32") return effect
    // Only the installed binary is at stake; source checkouts run inside bun or node.
    if (!installedPackage) return effect
    return Effect.scoped(RetainedImage.retain(directory, "upgrade").pipe(Effect.andThen(effect))).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    )
  }

  const runUpgrade = (input: {
    readonly method: Method
    readonly command: string[]
    readonly displayCommand?: string[]
  }) => {
    const failure = (detail: string, cause?: unknown) =>
      new UpgradeError(
        {
          title: `${installNames[input.method]} could not install Shuvcode`,
          detail,
          command: (input.displayCommand ?? input.command).join(" "),
          retry: "Fix the issue above, then run shuvcode upgrade again.",
        },
        cause === undefined ? undefined : { cause },
      )
    return exec(input.command, "5 minutes").pipe(
      Effect.flatMap((result) =>
        result.code === 0 ? Effect.succeed(result) : Effect.fail(failure(resultDetail(result))),
      ),
      Effect.mapError((cause) =>
        cause instanceof UpgradeError
          ? cause
          : failure(
              cause instanceof AppProcess.AppProcessError && cause.stderr === undefined && cause.cause === undefined
                ? `Failed to update with ${input.method}`
                : errorDetail(cause),
              cause,
            ),
      ),
    )
  }

  const upgrade = Effect.fnUntraced(function* (method: Method, input: string) {
    if (!parseReleaseVersion(input)) return yield* Effect.fail(new Error(`Invalid version: ${input}`))
    const version = input.trim().replace(/^v/, "")
    const targetPackage = (yield* release()).package
    const target = `${targetPackage}@${version}`
    if (installedPackage && targetPackage !== installedPackage && (method === "pnpm" || method === "yarn")) {
      return yield* Effect.fail(new Error(`Reinstall ${target} with ${method} to migrate from ${installedPackage}.`))
    }
    const platform = resolveTargetPlatform(targetPackage)
    yield* verifyPlatformAvailable(platform, version)
    const commands: Record<Exclude<Method, "bun">, string[]> = {
      // Keep the old package: uninstalling it can unlink the replacement command.
      npm: [
        npm,
        "install",
        "--global",
        ...npmPrefixArgs,
        `--allow-scripts=${targetPackage}`,
        ...((OPENCODE_ARTIFACT === "cli" &&
          !installedPackage?.endsWith("-node") &&
          !installedPackage?.endsWith("/cli-node")) ||
        (installedPackage && targetPackage !== installedPackage)
          ? ["--force"]
          : []),
        target,
      ],
      pnpm: ["pnpm", "add", "--global", `--allow-build=${targetPackage}`, target],
      yarn: ["yarn", "global", "add", target],
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        // Other Shuvcode processes may be installing at the same time. Wait longer than one
        // package-manager install.
        yield* flock.acquire("cli-upgrade", undefined, { timeoutMs: Duration.toMillis("15 minutes") })
        if (method === "bun") {
          // Bun does not prune old versions from its shared package cache.
          yield* fs.makeDirectory(global.cache, { recursive: true })
          const cache = yield* temporaryDirectory("update-")
          // Optional dependencies can be skipped even when Bun reports success. Make
          // the running platform a required, version-pinned global dependency instead.
          const binaryTarget = `${platform}@${version}`
          const command = ["bun", "install", "--global", "--trust", target, binaryTarget]
          return yield* retaining(
            Effect.gen(function* () {
              yield* runUpgrade({
                method,
                command: ["bun", "install", "--global", "--trust", "--cache-dir", cache, target, binaryTarget],
                displayCommand: command,
              })
              const failure = (detail: string) =>
                new UpgradeError({
                  title: "Shuvcode upgrade verification failed",
                  detail: `Bun did not provide a working ${binaryTarget}. ${detail}`,
                  command: command.join(" "),
                  retry: "Run the command above to reinstall both packages, then run shuvcode --version.",
                })
              // Resolve Bun's own bin directory, not a different shuvcode on PATH.
              // The launcher checks the platform package version and binary before
              // --version proves that the newly installed executable can actually run.
              yield* Effect.gen(function* () {
                const bin = yield* exec(["bun", "pm", "bin", "-g"])
                if (bin.code !== 0) return yield* Effect.fail(new Error(resultDetail(bin)))
                if (!path.isAbsolute(bin.stdout.trim()))
                  return yield* Effect.fail(new Error("Bun did not report an absolute global bin directory."))
                yield* checkVersion(
                  path.join(bin.stdout.trim(), `${targetPackage}${process.platform === "win32" ? ".exe" : ""}`),
                  version,
                )
              }).pipe(Effect.mapError((cause) => failure(errorDetail(cause))))
            }),
          )
        }
        yield* retaining(runUpgrade({ method, command: commands[method] }))
        // npm can also skip a platform package and still exit 0. With a known owning prefix,
        // run the linked command there so the launcher proves the new binary runs.
        if (method !== "npm" || !npmBin) return
        yield* checkVersion(path.join(npmBin, targetPackage), version).pipe(
          Effect.mapError(
            (cause) =>
              new UpgradeError({
                title: "Shuvcode upgrade verification failed",
                detail: `npm did not provide a working ${platform}@${version}. ${errorDetail(cause)}`,
                command: commands.npm.join(" "),
                retry: "Run the command above to reinstall Shuvcode, then run shuvcode --version.",
              }),
          ),
        )
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof UpgradeError
          ? cause
          : new UpgradeError(
              {
                title: "Could not prepare the Shuvcode upgrade",
                detail: errorDetail(cause),
                retry: "Fix the issue above, then run shuvcode upgrade again.",
              },
              { cause },
            ),
      ),
      Effect.asVoid,
    )
  })

  const inspect = Effect.fnUntraced(function* () {
    if (OPENCODE_LOCAL || ["1", "true"].includes(process.env.OPENCODE_DISABLE_AUTOUPDATE?.toLowerCase() ?? "")) {
      yield* Effect.logInfo("update check skipped", {
        reason: OPENCODE_LOCAL ? "local-install" : "disabled",
        version: OPENCODE_VERSION,
        channel: OPENCODE_CHANNEL,
      })
      return undefined
    }
    const policy = yield* readPolicy()
    if (policy === "disable") {
      yield* Effect.logInfo("update check skipped", { reason: "policy-disabled" })
      return undefined
    }

    const current = yield* Ref.get(installedVersion)
    const version = yield* latest()
    yield* Effect.logInfo("update check", {
      current,
      latest: version,
    })
    const next = action(current, version, policy)
    if (next === "none") {
      yield* Effect.logInfo("update check done", { action: "up-to-date" })
      return undefined
    }
    yield* Effect.logInfo("Shuvcode update available", { current, latest: version, action: next })
    return { policy, version }
  })

  const install = Effect.fnUntraced(function* (version: string) {
    const detected = yield* method()
    if (!detected) {
      yield* Effect.logWarning("update skipped: installation method not found")
      return false
    }
    const current = yield* Ref.get(installedVersion)
    yield* upgrade(detected, version)
    yield* Ref.set(installedVersion, version)
    yield* Effect.logInfo("updated Shuvcode", { from: current, to: version, method: detected })
    return true
  })

  const apply = Effect.fn("cli.updater.apply")(function* (version: string) {
    if (yield* install(version)) return
    const error = yield* managed(version)
    return yield* Effect.fail(new Error(error ? managedMessage(error) : "Installation method not found"))
  })

  const check = Effect.fn("cli.updater.check")(function* () {
    if (OPENCODE_LOCAL)
      return {
        type: "unavailable" as const,
        message: "This build runs from a source checkout. Use an installed Shuvcode release to check for updates.",
      }
    const version = yield* latest()
    if (!parseReleaseVersion(version)) return yield* Effect.fail(new Error(`Invalid version: ${version}`))
    const current = yield* Ref.get(installedVersion)
    if (action(current, version, "auto") === "none") {
      // An earlier check may have installed the update while this client is still running.
      return action(OPENCODE_VERSION, current, "auto") === "none"
        ? undefined
        : { type: "installed" as const, version: current }
    }
    if (installedOwner)
      return {
        type: "unavailable" as const,
        message: managedMessage(managedError(installedOwner, `${packageName}@${version}`)),
      }
    return { type: "available" as const, version }
  })

  const run = Effect.fn("cli.updater.run")(
    function* (onInstall: (version: string) => void = () => {}) {
      const result = yield* inspect()
      if (!result) return undefined
      if (result.policy === "notify") return { type: "available" as const, version: result.version }
      onInstall(result.version)
      if (!(yield* install(result.version))) return yield* Effect.fail(new Error("Installation method not found"))
      return { type: "installed" as const, version: result.version }
    },
    Effect.catch((error) => Effect.logWarning("update check failed", { error }).pipe(Effect.as(undefined))),
  )

  const desktop = Effect.fn("cli.updater.desktop")(function* (input: string, onDownload?: (name: string) => void) {
    if (channel !== DesktopUpdate.channel) return undefined
    // The upgrade runs without a server, so it reads the global config documents itself, in Core's order.
    const documents = yield* readConfig(["opencode.json", "opencode.jsonc"], decodeExperimental)
    if (!resolveFlag("desktop_update", documents, channel).enabled) return undefined
    return yield* DesktopUpdate.refresh(
      {
        platform: process.platform,
        arch: process.arch,
        launcher: path.join(global.home, ".local", "bin", "shuvcode-desktop"),
        directories:
          process.platform === "win32"
            ? [
                path.join(
                  process.env.LOCALAPPDATA || path.join(global.home, "AppData", "Local"),
                  "Programs",
                  DesktopUpdate.bundleID,
                ),
              ]
            : process.platform === "darwin"
              ? ["/Applications", path.join(global.home, "Applications")]
              : [path.join(global.home, "Applications")],
        windowsRegistry: Effect.gen(function* () {
          const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${DesktopUpdate.bundleID}`
          const result = yield* exec([
            path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe"),
            "query",
            key,
          ])
          if (result.code !== 0) return {}
          return {
            installLocation: /^\s*InstallLocation\s+REG_SZ\s+(.+)$/im.exec(result.stdout)?.[1].trim(),
            displayVersion: /^\s*DisplayVersion\s+REG_SZ\s+(.+)$/im.exec(result.stdout)?.[1].trim(),
          }
        }),
        installWindows: Effect.fnUntraced(function* (installer, directory, log) {
          // Explicit --silent suppresses --updated's default relaunch.
          const result = yield* exec(
            [installer, "--updated", "--silent", "--dir", directory, "--log", log],
            "5 minutes",
          )
          if (result.code === 0) return
          const detail = yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ""))
          return yield* Effect.fail(
            new Error(
              `Windows setup exited with code ${result.code}: ${conciseDetail(detail) ?? resultDetail(result)}`,
            ),
          )
        }),
        record: path.join(global.state, "desktop-update.json"),
        // Another upgrade may be downloading the app; wait longer than one download.
        lock: flock.acquire("desktop-upgrade", undefined, { timeoutMs: Duration.toMillis("35 minutes") }),
        fetch: (url, init) => fetch(url, init),
        extract: (archive, directory) =>
          DesktopUpdate.unpack(archive, directory).pipe(Effect.provideService(AppProcess.Service, appProcess)),
      },
      input.trim().replace(/^v/, ""),
      onDownload,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.catch((cause) => Effect.succeed<DesktopResult>({ type: "failed", message: errorDetail(cause) })),
    )
  })

  return Service.of({ run, check, apply, method, managed, latest, upgrade, removal, desktop })
})

export const layer = Layer.effect(Service, make)

export * as Updater from "./updater"
export { action, type Action, type Policy } from "./updater-action"
