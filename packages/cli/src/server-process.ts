export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION, RMM_BUILD } from "./version"
import { ServerPairing } from "@opencode/server/pairing"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { Clock, Deferred, Effect, Option, Redacted, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { databasePath } from "./database-path"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  return yield* processEffect(options).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(process.env.OPENCODE_CONFIG_DIR ? { config: process.env.OPENCODE_CONFIG_DIR } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options) {
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const findIncumbent =
        registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      if (findIncumbent !== undefined && (yield* findIncumbent) !== undefined) return
      if (options.mode === "service") {
        const dropped = ServiceConfig.inheritedGitHubTokens(process.env, config.env)
        dropped.forEach(unsetEnvEverywhere)
        if (dropped.length > 0)
          yield* Effect.logInfo("dropped inherited GitHub tokens from the service environment", { keys: dropped })
      }
      // Older Desktop builds launch the service without its saved environment. This covers variables read at runtime;
      // startup-only ones such as NODE_EXTRA_CA_CERTS must already be in the spawn environment.
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // Keep a package-manager install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed())
        yield* RetainedImage.retain(global.cache, "service")
      const stdioInitEnabled = options.mode === "stdio" && truthy(process.env.OPENCODE_STDIO_INIT)
      unsetEnvEverywhere("OPENCODE_STDIO_INIT")
      if (RMM_BUILD && !stdioInitEnabled) {
        return yield* Effect.fail(new Error("RMM builds require serve --stdio with OPENCODE_STDIO_INIT enabled"))
      }
      const stdioInit = stdioInitEnabled ? yield* readStdioInitPayload() : undefined
      if (!RMM_BUILD && (stdioInit?.pairing !== undefined || stdioInit?.expiresAt !== undefined)) {
        return yield* Effect.fail(new Error("RMM stdio options require an RMM build"))
      }
      const rmmLeaseExpiresAt = RMM_BUILD ? yield* requireRmmLease(stdioInit?.expiresAt) : undefined
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      const environmentPassword = yield* Env.password
      const legacyConfigContent = process.env.OPENCODE_CONFIG_CONTENT
      // Keep server passwords, inline configs, and tunnel credentials out of process.env; inject optional
      // runtime provider tokens delivered via stdin (scrubbed from child shells & PTYs by scrub-env / hooks).
      if (options.mode === "stdio") {
        scrubStartupProcessEnv()
        if (stdioInit?.env) {
          for (const [k, v] of Object.entries(stdioInit.env)) {
            process.env[k] = v
          }
        }
      }
      const password =
        options.mode === "service"
          ? config.password || randomBytes(32).toString("base64url")
          : stdioInit?.password ||
            (environmentPassword ? Redacted.value(environmentPassword) : randomBytes(32).toString("base64url"))
      if (!password) return yield* Effect.fail(new Error("Missing server password"))
      const configContent = stdioInit?.configContent ?? legacyConfigContent
      const instanceID = randomUUID()
      const transform = yield* WebUi.handler()
      const remote = { urls: [] as ReadonlyArray<string> }
      const launch = start(
        {
          app: {
            name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname,
          port,
          cors: options.cors ?? config.cors,
          password,
          pairing: stdioInit?.pairing,
          rmmLeaseExpiresAt,
          pty: { handoff },
          simulation: truthy(process.env.OPENCODE_SIMULATE),
          database: {
            path: databasePath(global.data),
          },
          models: {
            url: process.env.OPENCODE_MODELS_URL,
            file: process.env.OPENCODE_MODELS_PATH,
            fetch: !truthy(process.env.OPENCODE_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: process.env.OPENCODE_CONFIG_DIR,
            project: !truthy(
              process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
            ),
            // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
            ),
            file: process.env.OPENCODE_CONFIG,
            content: configContent,
          },
          instructions: {
            claude: !(
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
            ),
          },
          windows: {
            gitbash: process.env.OPENCODE_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(
              process.env.OPENCODE_FILEWATCHER_DISABLE ??
                process.env.OPENCODE_DISABLE_FILEWATCHER ??
                process.env.OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER,
            ),
            fff:
              process.env.OPENCODE_DISABLE_FFF === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.OPENCODE_DISABLE_FFF),
          },
          // Bus treats a missing persist flag as false and then omits event rows.
          // Session log replay and restart recovery only see log.synced in that mode.
          events: { persist: true },
        },
        registrationFile === undefined
          ? undefined
          : {
              onListen: (address, shutdown) =>
                Effect.gen(function* () {
                  if (!config.password) yield* ServiceConfig.password(password)
                  const registrationInterval = process.env.OPENCODE_TEST_HOME
                    ? Number(process.env.OPENCODE_SERVICE_REGISTRATION_INTERVAL_MS)
                    : Number.NaN
                  return yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: registrationFile,
                    shutdown,
                    checkInterval:
                      Number.isFinite(registrationInterval) && registrationInterval > 0
                        ? registrationInterval
                        : undefined,
                  })
                }),
            },
        transform,
        () => remote.urls,
      )
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || !addressInUse(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            const bindTimeout = process.env.OPENCODE_TEST_HOME
              ? Number(process.env.OPENCODE_SERVICE_BIND_TIMEOUT_MS)
              : Number.NaN
            const deadline = Date.now() + (Number.isFinite(bindTimeout) && bindTimeout > 0 ? bindTimeout : 15_000)
            while (Date.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value !== undefined) return
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(Effect.catchIf(addressInUse, () => Effect.void))
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            const range =
              port === undefined || owner !== undefined ? undefined : yield* PortOwner.reserved(port, hostname)
            return yield* Effect.fail(
              new Error(
                range === undefined
                  ? `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                    PortOwner.remedy(owner)
                  : `Managed service port ${port} on ${hostname} is in a range Windows reserves (${range}). ` +
                    "Configure another port with `shuvcode service set port <port>` and start the service again.",
                { cause: error },
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        const denied = yield* server.remoteAccessDenied
        yield* denied !== undefined
          ? Effect.logError(`${denied}; not starting the remote access tunnel`)
          : Effect.forkScoped(
              RemoteTunnel.run({
                route: config.remote.route,
                target,
                onURL: (url) => {
                  remote.urls = url === undefined ? [] : [url]
                },
              }),
            )
      }
      const url = HttpServer.formatAddress(server.address)
      let stdioRemoteUrl: string | undefined
      if (options.mode === "stdio" && stdioInit?.tunnel !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        const denied = yield* server.remoteAccessDenied
        if (denied !== undefined) {
          return yield* Effect.fail(new Error(`${denied}; cannot attach ephemeral remote tunnel`))
        }
        const attached = yield* Deferred.make<string, Error>()
        yield* Effect.forkScoped(
          RemoteTunnel.runMemory({
            api: stdioInit.tunnel.api,
            route: stdioInit.tunnel.route ?? RemoteTunnel.route(),
            target,
            identity: stdioInit.tunnel.identity,
            onURL: (tunnelUrl) => {
              remote.urls = tunnelUrl === undefined ? [] : [tunnelUrl]
              if (tunnelUrl !== undefined) Effect.runSync(Deferred.succeed(attached, tunnelUrl))
            },
            onFatal: (error) => {
              const err = error instanceof Error ? error : new Error(String(error))
              Effect.runSync(Deferred.fail(attached, err))
            },
          }),
        )
        const ready = Deferred.await(attached).pipe(
          Effect.timeoutOrElse({
            duration: "20 seconds",
            orElse: () => Effect.fail(new Error("Timed out attaching ephemeral shuvtunnel bridge")),
          }),
        )
        stdioRemoteUrl = yield* RMM_BUILD ? Effect.raceFirst(ready, server.shutdown.pipe(Effect.as(undefined))) : ready
        if (stdioRemoteUrl === undefined) return
      }
      console.log(
        options.mode === "stdio"
          ? JSON.stringify(stdioRemoteUrl ? { url, remoteUrl: stdioRemoteUrl } : { url })
          : `server listening on ${url}`,
      )
      if (foreground && !environmentPassword) console.log(`server password ${password}`)
      if (options.mode === "stdio") {
        const stdin = waitForStdinClose()
        return yield* RMM_BUILD ? Effect.raceFirst(stdin, server.shutdown) : stdin
      }
      return yield* options.mode === "service" ? server.shutdown : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

const StdioTunnelIdentity = Schema.Struct({
  id: Schema.NonEmptyString,
  hostname: Schema.NonEmptyString,
  token: Schema.NonEmptyString,
  privateKey: Schema.NonEmptyString,
  certificate: Schema.NonEmptyString,
  chain: Schema.NonEmptyString,
  certificateExpiry: Schema.NonEmptyString,
})

const StdioInitSchema = Schema.Struct({
  password: Schema.optional(Schema.NonEmptyString),
  pairing: Schema.optional(ServerPairing.Seed),
  expiresAt: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  configContent: Schema.optional(Schema.String),
  env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  tunnel: Schema.optional(
    Schema.Struct({
      api: Schema.NonEmptyString,
      route: Schema.optional(Schema.NonEmptyString),
      identity: StdioTunnelIdentity,
    }),
  ),
})

export function decodeStdioInitPayload(line: string) {
  // Schema errors can contain the rejected input, including secrets in malformed JSON.
  return Schema.decodeUnknownEffect(Schema.fromJsonString(StdioInitSchema))(line).pipe(
    Effect.mapError(() => new Error("Invalid OPENCODE_STDIO_INIT payload")),
  )
}

export const requireRmmLease = Effect.fnUntraced(function* (expiresAt: number | undefined) {
  const now = yield* Clock.currentTimeMillis
  if (expiresAt === undefined || expiresAt <= now || expiresAt > now + 4 * 60 * 60 * 1000) {
    return yield* Effect.fail(
      new Error("RMM requires an expiresAt deadline within the next four hours (Unix milliseconds)"),
    )
  }
  return expiresAt
})

const STARTUP_SCRUB_EXACT_ENV = new Set([
  "OPENCODE_PASSWORD",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_STDIO_INIT",
])
const STARTUP_SCRUB_PREFIX_ENV = ["SHUVTUNNEL_", "OPENCODE_SERVER_"]

const unsetNativeEnv: (key: string) => void = (() => {
  if (typeof globalThis.Bun === "undefined") return () => {}
  try {
    // Dynamic require keeps server-process portable across Node and Bun runtimes.
    const { dlopen, FFIType, ptr } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi")
    if (process.platform === "win32") {
      const k32 = dlopen("kernel32.dll", {
        SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      })
      const ucrt = (() => {
        try {
          return dlopen("ucrtbase.dll", {
            _putenv_s: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
          })
        } catch {
          return undefined
        }
      })()
      const emptyVal = Buffer.from("\0", "utf8")
      return (key: string) => {
        if (!key || key.includes("\0") || key.includes("=")) return
        const wide = Buffer.from(`${key}\0`, "utf16le")
        k32.symbols.SetEnvironmentVariableW(ptr(wide), null)
        if (ucrt) {
          const narrow = Buffer.from(`${key}\0`, "utf8")
          ucrt.symbols._putenv_s(ptr(narrow), ptr(emptyVal))
        }
      }
    }
    const candidates = process.platform === "darwin" ? ["libSystem.B.dylib"] : ["libc.so.6", "libc.so"]
    for (const libName of candidates) {
      try {
        const libc = dlopen(libName, {
          unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 },
        })
        return (key: string) => {
          if (!key || key.includes("\0") || key.includes("=")) return
          const cstr = Buffer.from(`${key}\0`, "utf8")
          libc.symbols.unsetenv(ptr(cstr))
        }
      } catch {}
    }
  } catch {}
  return () => {}
})()

function unsetEnvEverywhere(key: string) {
  delete process.env[key]
  unsetNativeEnv(key)
}

function scrubStartupProcessEnv() {
  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase()
    if (STARTUP_SCRUB_EXACT_ENV.has(upper) || STARTUP_SCRUB_PREFIX_ENV.some((prefix) => upper.startsWith(prefix))) {
      unsetEnvEverywhere(key)
    }
  }
}

const MAX_STDIO_INIT_BYTES = 256 * 1024

function readStdioInitPayload() {
  return Effect.gen(function* () {
    const line = yield* Effect.callback<string, Error>((resume) => {
      const chunks: Buffer[] = []
      let total = 0
      let settled = false

      const cleanup = () => {
        process.stdin.off("data", onData)
        process.stdin.off("end", onEnd)
        process.stdin.off("close", onEnd)
        process.stdin.off("error", onError)
        process.stdin.pause()
      }

      const fail = (message: string) => {
        if (settled) return
        settled = true
        cleanup()
        resume(Effect.fail(new Error(message)))
      }

      const onData = (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8")
        const nl = buf.indexOf(0x0a)
        if (nl !== -1) {
          const head = buf.subarray(0, nl)
          const rest = buf.subarray(nl + 1)
          total += head.length
          if (total > MAX_STDIO_INIT_BYTES) {
            fail("OPENCODE_STDIO_INIT payload exceeded 256 KiB")
            return
          }
          chunks.push(head)
          settled = true
          cleanup()
          if (rest.length > 0) process.stdin.unshift(rest)
          const raw = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "")
          resume(Effect.succeed(raw))
          return
        }
        total += buf.length
        if (total > MAX_STDIO_INIT_BYTES) {
          fail("OPENCODE_STDIO_INIT payload exceeded 256 KiB")
          return
        }
        chunks.push(buf)
      }

      const onEnd = () => fail("stdin closed before OPENCODE_STDIO_INIT JSON newline arrived")
      const onError = (err: Error) => fail(`Failed reading OPENCODE_STDIO_INIT stdin: ${err.message}`)

      if (process.stdin.readableEnded || process.stdin.destroyed) {
        onEnd()
        return Effect.void
      }
      process.stdin.on("data", onData)
      process.stdin.once("end", onEnd)
      process.stdin.once("close", onEnd)
      process.stdin.once("error", onError)
      process.stdin.resume()
      return Effect.sync(cleanup)
    }).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(new Error("Timed out waiting for OPENCODE_STDIO_INIT JSON line on stdin")),
      }),
    )

    return yield* decodeStdioInitPayload(line)
  })
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    const drain = () => {}
    process.stdin.on("data", drain)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("data", drain)
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
