import { spawn } from "node:child_process"
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { Cause, Data, Duration, Effect, Exit, Schema, Semaphore } from "effect"
import type { Handoff } from "@opencode/schema/persistent-pty"
import {
  detect,
  exitStatus,
  label,
  LAUNCHCTL,
  launchctl,
  LaunchctlError,
  plist,
  resolveExecutable,
  type Launch,
} from "./launch.js"
import { scrubSensitiveRuntimeEnv } from "../pty/scrub-env.js"

const ProtocolVersion = 9
const MaxFrameBytes = 8 * 1024 * 1024

const Lifecycle = Schema.Union([
  Schema.Struct({ status: Schema.Literal("running") }),
  Schema.Struct({
    status: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ status: Schema.Literal("failed"), message: Schema.String }),
])

const PtyInfo = Schema.Struct({
  title: Schema.String,
  user_title: Schema.NullOr(Schema.String),
  foreground_process: Schema.NullOr(Schema.String),
  cols: Schema.Number,
  rows: Schema.Number,
})

export const Metadata = Schema.Record(Schema.String, Schema.Unknown)
export type Metadata = typeof Metadata.Type

const PipeInfo = Schema.Struct({
  output_path: Schema.String,
  output_lines: Schema.Number,
  output_error: Schema.optional(Schema.NullOr(Schema.String)),
  metadata: Metadata,
})

export const ProcessInfo = Schema.Struct({
  id: Schema.Number,
  mode: Schema.Literals(["pty", "pipe"]),
  pid: Schema.NullOr(Schema.Number),
  command: Schema.Array(Schema.String),
  cwd: Schema.String,
  group_id: Schema.String,
  lifecycle: Lifecycle,
  output_head: Schema.Number,
  output_tail: Schema.Number,
  started_at: Schema.Number,
  exited_at: Schema.optional(Schema.NullOr(Schema.Number)),
  pty: Schema.optional(Schema.NullOr(PtyInfo)),
  pipe: Schema.optional(Schema.NullOr(PipeInfo)),
})
export type ProcessInfo = typeof ProcessInfo.Type

export type Signal = "SIGTERM" | "SIGINT" | "SIGKILL"

const Registration = Schema.Struct({
  instance_id: Schema.String,
  pid: Schema.Number,
  protocol: Schema.Number,
  socket: Schema.String,
  token: Schema.String,
  features: Schema.Array(Schema.String),
})
type Registration = typeof Registration.Type

export const WireResponse = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("pong"),
    instance_id: Schema.String,
    pid: Schema.Number,
    protocol: Schema.Number,
    features: Schema.Array(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("created"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("processes"), processes: Schema.Array(ProcessInfo) }),
  Schema.Struct({ type: Schema.Literal("process"), process: ProcessInfo }),
  Schema.Struct({ type: Schema.Literal("ok") }),
  Schema.Struct({ type: Schema.Literal("owned") }),
  Schema.Struct({ type: Schema.Literal("handoff"), ticket: Schema.String, expires_at: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    process: ProcessInfo,
    text: Schema.String,
    checkpoint_base64: Schema.String,
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("rows"),
    process: ProcessInfo,
    lines: Schema.Array(Schema.String),
    cursor_x: Schema.Number,
    cursor_y: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("attached"),
    process: ProcessInfo,
    role: Schema.Literals(["controller", "observer"]),
    generation: Schema.Number,
    requested_offset: Schema.Number,
    available_offset: Schema.Number,
    end_offset: Schema.Number,
    truncated: Schema.Boolean,
    replay_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("resized"),
    cols: Schema.Number,
    rows: Schema.Number,
    generation: Schema.Number,
    checkpoint_base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("exited"),
    exit_code: Schema.NullOr(Schema.Number),
    signal: Schema.optional(Schema.NullOr(Schema.String)),
    final_offset: Schema.Number,
    // Pipe processes only.
    output_lines: Schema.optional(Schema.Number),
    output_error: Schema.optional(Schema.NullOr(Schema.String)),
    exited_at: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("controller_changed"),
    attachment_id: Schema.NullOr(Schema.String),
    generation: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("title_changed"), title: Schema.String }),
  Schema.Struct({ type: Schema.Literal("foreground_process_changed"), process: Schema.NullOr(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
])
export type WireResponse = typeof WireResponse.Type
export type Exited = Extract<WireResponse, { type: "exited" }>

export type Role = "controller" | "observer"

export type StreamEvent =
  | { readonly type: "output"; readonly start: number; readonly end: number; readonly data: Uint8Array }
  | {
      readonly type: "resized"
      readonly cols: number
      readonly rows: number
      readonly generation: number
      readonly checkpoint: Uint8Array
    }
  | { readonly type: "exited"; readonly exitCode?: number; readonly finalOffset: number }
  | { readonly type: "controller_changed"; readonly attachmentID?: string; readonly generation: number }
  | { readonly type: "title_changed"; readonly title: string }
  | { readonly type: "foreground_process_changed"; readonly process: string | null }

export type SubscribeInput = {
  readonly cursor: number
  readonly attachmentID: string
  readonly role: Role
  readonly takeover?: boolean
  readonly onEvent: (event: StreamEvent) => void
  readonly onEnd: () => void
}

export type DaemonAttachment = {
  readonly terminal: ProcessInfo
  readonly role: Role
  readonly generation: number
  readonly replay: {
    readonly requestedOffset: number
    readonly availableOffset: number
    readonly endOffset: number
    readonly truncated: boolean
    readonly data: Uint8Array
  }
  readonly activate: () => void
  readonly detach: () => void
}

/**
 * `connect`, `spawn`, `registration` and `protocol` mean the daemon could not be reached or started and the
 * request never ran. `response` means the request was sent but its reply was lost. `request` is the daemon's
 * own `error` reply. `launchd` means the macOS job that ran the daemon could not be removed.
 */
export class DaemonError extends Data.TaggedError("PersistentPty.DaemonError")<{
  readonly kind: "connect" | "response" | "registration" | "protocol" | "spawn" | "request" | "launchd"
  readonly message: string
  readonly pid?: number
}> {}

export interface DaemonTransport {
  readonly request: (value: object, start?: boolean) => Effect.Effect<WireResponse, DaemonError>
  readonly requestIfRunning: (value: object) => Effect.Effect<WireResponse | undefined, DaemonError>
  /** Waits on its own connection, with no timeout, until the pipe process exits. Never starts the daemon. */
  readonly wait: (id: number) => Effect.Effect<Exited, DaemonError>
  readonly shutdown: Effect.Effect<WireResponse | undefined, DaemonError>
  readonly handoff: Effect.Effect<Handoff | null, DaemonError>
  readonly subscribe: (id: number, input: SubscribeInput) => Effect.Effect<DaemonAttachment, DaemonError>
}

export const makeDaemonTransport = Effect.fn("PersistentPty.makeDaemonTransport")(function* (
  root: string,
  initialID: string,
  binary: () => Promise<string> = () => Promise.resolve(process.env.OPENCODE_PTY_BIN || "opencode-pty"),
  inherited?: Handoff,
  options: {
    readonly detect?: () => Promise<Launch>
    /** The launchctl to run; tests substitute a stand-in. */
    readonly launchctl?: string
  } = {},
) {
  const command = options.launchctl ?? LAUNCHCTL
  const startup = Semaphore.makeUnsafe(1)
  // Each daemon owns the runtime directory `<root>/<id>`.
  let id = initialID
  let registration: Registration | undefined
  let owner: Awaited<ReturnType<typeof openOwner>> | undefined
  let closed = false
  // Set once a daemon we spawned turned out to speak another protocol.
  let incompatible: DaemonError | undefined
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true
      owner?.socket.destroy()
    }),
  )

  const claim = (current: Registration, ticket?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const connection = await openOwner(current, ticket, signal)
        if (closed || signal.aborted) {
          connection.socket.destroy()
          throw new Error("PTY owner scope is closed")
        }
        owner = connection
        registration = current
        connection.socket.once("close", () => {
          if (owner !== connection) return
          owner = undefined
          registration = undefined
        })
      },
      catch: (cause) => failure("connect", cause),
    }).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(5),
        orElse: () => Effect.fail(new DaemonError({ kind: "connect", message: "PTY ownership claim timed out" })),
      }),
    )

  const discover = Effect.fn("PersistentPty.daemon.discover")(function* (directory = path.join(root, id)) {
    const value = yield* Effect.tryPromise({
      try: () => readFile(path.join(directory, "service.json"), "utf8"),
      catch: (cause) => failure("connect", cause),
    })
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Registration))(value).pipe(
      Effect.mapError((cause) => failure("protocol", cause)),
    )
    if (decoded.protocol !== ProtocolVersion)
      return yield* Effect.fail(
        new DaemonError({
          kind: "protocol",
          message: `opencode-pty protocol mismatch: daemon=${decoded.protocol}, client=${ProtocolVersion}`,
          pid: decoded.pid,
        }),
      )
    const response = yield* oneShot(decoded, { op: "ping" })
    if (
      response.type !== "pong" ||
      response.instance_id !== decoded.instance_id ||
      response.pid !== decoded.pid ||
      response.protocol !== ProtocolVersion
    )
      return yield* Effect.fail(new DaemonError({ kind: "protocol", message: "opencode-pty registration mismatch" }))
    return decoded
  })

  // Read once: a server does not change login session.
  const launch = yield* Effect.cached(
    Effect.promise(options.detect ?? detect).pipe(
      Effect.tap((launch) =>
        launch.type === "gui"
          ? Effect.logInfo("Starting opencode-pty in the macOS GUI session", {
              session: launch.session,
              domain: launch.domain,
            })
          : launch.warning
            ? Effect.logWarning(launch.warning)
            : Effect.void,
      ),
    ),
  )

  const spawnDaemon = Effect.fn("PersistentPty.daemon.spawn")(function* () {
    const executable = yield* Effect.tryPromise({ try: binary, catch: (cause) => failure("spawn", cause) })
    const how = yield* launch
    yield* sweepJobs
    const program = [executable, "daemon", "--runtime-dir", root, "--name", id]
    // Starting a process and registering its cleanup cannot be split by an interruption, or the process outlives us.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // A refused job still leaves terminals that work, only outside the GUI session.
        const child =
          how.type === "gui"
            ? yield* startJob(how.domain, program).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Starting opencode-pty outside the macOS GUI session", {
                    cause: error.message,
                  }).pipe(Effect.andThen(startChild(program))),
                ),
              )
            : yield* startChild(program)
        return yield* restore(ready(child)).pipe(Effect.onError(() => child.stop))
      }),
    )
  })

  const ready = Effect.fnUntraced(function* (child: Started) {
    const deadline = Date.now() + 5_000
    let last: DaemonError | undefined
    while (Date.now() < deadline) {
      const exited = yield* child.exited
      if (exited !== undefined) return yield* Effect.fail(new DaemonError({ kind: "connect", message: exited }))
      const found = yield* discover().pipe(
        Effect.map((value) => ({ value })),
        Effect.catch((error) => {
          // The binary we just started speaks another protocol: waiting longer cannot help.
          if (error.kind === "protocol" && error.pid !== undefined && child.owns(error.pid)) {
            incompatible = error
            return Effect.fail(error)
          }
          last = error
          return Effect.succeed(undefined)
        }),
      )
      if (found) {
        yield* claim(found.value)
        return found.value
      }
      yield* Effect.sleep(50)
    }
    return yield* Effect.fail(
      last ?? new DaemonError({ kind: "connect", message: "opencode-pty did not become ready" }),
    )
  })

  const startChild = (program: readonly string[]) =>
    Effect.tryPromise({
      try: () =>
        new Promise<ReturnType<typeof spawn>>((resolve, reject) => {
          const child = spawn(program[0], program.slice(1), {
            detached: true,
            windowsHide: true,
            stdio: "ignore",
            env: scrubSensitiveRuntimeEnv(process.env),
          })
          child.once("spawn", () => {
            child.unref()
            resolve(child)
          })
          child.once("error", reject)
        }),
      catch: (cause) => failure("spawn", cause),
    }).pipe(
      Effect.map(
        (child): Started => ({
          exited: Effect.sync(() =>
            child.exitCode === null && child.signalCode === null ? undefined : "opencode-pty exited during startup",
          ),
          owns: (pid) => pid === child.pid,
          stop: Effect.sync(() => void child.kill("SIGTERM")),
        }),
      ),
    )

  // The job record beside the runtime directory outlives this server, so a successor or a later start can remove the
  // job; launchd keeps a job loaded after its process exits. The job's pid is not ours to watch: the fresh runtime
  // directory stands in for it, and `launchctl print` reports an early exit.
  const startJob = Effect.fnUntraced(function* (domain: string, program: readonly string[]) {
    const job = { domain, label: label(id) }
    const file = path.join(root, `${id}.plist`)
    const record = path.join(root, `${id}.job`)
    const environment = Object.fromEntries(
      ["PATH", "OPENCODE_PTY_SOCKET_DIR"].flatMap((key) => {
        const value = process.env[key]
        return value === undefined ? [] : [[key, value]]
      }),
    )
    yield* Effect.tryPromise({
      try: async () => {
        const executable = await resolveExecutable(program[0])
        await mkdir(root, { recursive: true })
        // A job left loaded under this label would make bootstrap fail.
        await launchctl(["bootout", `${domain}/${job.label}`], command).catch((error) => {
          if (!(error instanceof LaunchctlError && error.absent)) throw error
        })
        await writeFile(file, plist({ label: job.label, program: [executable, ...program.slice(1)], environment }))
        await writeFile(record, JSON.stringify(job))
        // launchd copies the definition when it loads the job.
        await launchctl(["bootstrap", domain, file], command)
          .catch(async (error) => {
            await rm(record, { force: true }).catch(() => {})
            throw error
          })
          .finally(() => rm(file, { force: true }).catch(() => {}))
      },
      catch: (cause) => failure("spawn", cause),
    })
    let peek = Date.now() + 500
    return {
      exited: Effect.suspend(() => {
        if (Date.now() < peek) return Effect.succeed(undefined)
        peek = Date.now() + 500
        return Effect.promise(() =>
          launchctl(["print", `${domain}/${job.label}`], command).then(
            (output) => {
              const status = exitStatus(output)
              return status === undefined ? undefined : `opencode-pty exited during startup (${status})`
            },
            () => undefined,
          ),
        )
      }),
      owns: () => true,
      stop: removeJob(id).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not remove the opencode-pty launchd job", { cause: error.message }),
        ),
      ),
    } satisfies Started
  })

  // Booting out a job also stops its daemon if it still runs. Only a job that is already gone is not an error.
  const removeJob = (name: string) =>
    Effect.tryPromise({
      try: async () => {
        const record = path.join(root, `${name}.job`)
        const job = await readJob(record)
        if (job) await bootout(job, record)
      },
      catch: (cause) => failure("launchd", cause),
    })

  const bootout = async (job: { domain: string; label: string }, record: string) => {
    await launchctl(["bootout", `${job.domain}/${job.label}`], command).catch((error) => {
      if (!(error instanceof LaunchctlError && error.absent)) throw error
    })
    await rm(record, { force: true })
  }

  // A server that crashed, or one that shut down without stopping its daemon, leaves a job behind once that daemon
  // exits. Another server may be starting a job right now, before launchd has loaded it or its daemon has registered,
  // so only launchd's own word that the job ran and exited removes one. A record whose job never loaded is dropped
  // long after any start could still be under way.
  const sweepJobs = Effect.gen(function* () {
    const names = yield* Effect.promise(() =>
      readdir(root).then(
        (entries) => entries.flatMap((entry) => (entry.endsWith(".job") ? [entry.slice(0, -4)] : [])),
        () => [],
      ),
    )
    yield* Effect.forEach(
      names.filter((name) => name !== id),
      (name) =>
        sweepJob(name).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not remove a stale opencode-pty launchd job", { cause: error.message }),
          ),
        ),
      { discard: true },
    )
  })

  const sweepJob = (name: string) =>
    Effect.tryPromise({
      try: async () => {
        const record = path.join(root, `${name}.job`)
        const job = await readJob(record)
        if (!job) return
        const state = await launchctl(["print", `${job.domain}/${job.label}`], command).then(
          (output) => (exitStatus(output) === undefined ? "running" : "exited"),
          (error) => {
            if (error instanceof LaunchctlError && error.absent) return "unloaded"
            throw error
          },
        )
        if (state === "exited") return bootout(job, record)
        if (state === "unloaded" && Date.now() - (await stat(record)).mtimeMs > STALE_RECORD)
          await rm(record, { force: true })
      },
      catch: (cause) => failure("launchd", cause),
    })

  // An unreachable daemon, or one left by another release, can still hold this directory's lock, so retry once in a
  // fresh directory. A binary that cannot be spawned, or that speaks another protocol, fails the same way again.
  const start = () =>
    spawnDaemon().pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.kind === "spawn" || error === incompatible) return yield* Effect.fail(error)
          yield* Effect.logWarning("Starting opencode-pty in a fresh runtime directory", { cause: error.message })
          abandon()
          return yield* spawnDaemon()
        }),
      ),
    )

  const abandon = () => {
    owner?.socket.destroy()
    owner = undefined
    registration = undefined
    id = crypto.randomUUID()
  }

  const connect = Effect.fn("PersistentPty.daemon.connect")(function* (shouldStart: boolean) {
    if (closed) return yield* Effect.fail(new DaemonError({ kind: "connect", message: "PTY owner scope is closed" }))
    if (registration) return registration
    return yield* startup.withPermit(
      Effect.gen(function* () {
        if (registration) return registration
        const found = yield* discover().pipe(
          Effect.catch((error) => {
            // Starting the same incompatible binary again would only fail again.
            if (shouldStart && error.kind === "connect") return incompatible ? Effect.fail(incompatible) : start()
            return Effect.fail(error)
          }),
        )
        if (!owner) yield* claim(found)
        registration = found
        return found
      }),
    )
  })

  // Runs against the live registration and forgets it when the daemon rejects it as stale.
  const withRegistration = <A>(shouldStart: boolean, run: (current: Registration) => Effect.Effect<A, DaemonError>) =>
    Effect.gen(function* () {
      const current = yield* connect(shouldStart)
      return yield* run(current).pipe(
        Effect.catch((error) => {
          if (error.kind === "registration" && registration === current) registration = undefined
          return Effect.fail(error)
        }),
      )
    })

  const attempt = (value: object, shouldStart: boolean) =>
    withRegistration(shouldStart, (current) => oneShot(current, value))

  const request = Effect.fnUntraced(function* (value: object, shouldStart = false) {
    return yield* attempt(value, shouldStart).pipe(
      Effect.catch((error) => {
        if (error.kind === "registration") return attempt(value, shouldStart)
        if (error.kind !== "connect") return Effect.fail(error)
        registration = undefined
        if (!shouldStart) return Effect.fail(error)
        return attempt(value, true)
      }),
    )
  })

  const requestIfRunning = (value: object) =>
    request(value).pipe(
      Effect.catch((error) => (error.kind === "connect" ? Effect.succeed(undefined) : Effect.fail(error))),
    )

  const wait = Effect.fn("PersistentPty.daemon.wait")(function* (processID: number) {
    const attempt = withRegistration(false, (current) =>
      Effect.tryPromise({
        try: (signal) => waitPromise(current, processID, signal),
        catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
      }),
    )
    return yield* attempt.pipe(Effect.catch((error) => (error.kind === "registration" ? attempt : Effect.fail(error))))
  })

  // The launchd job goes too, whoever started it and however its daemon ended, even when the shutdown request failed.
  // Both failures are kept.
  const shutdown = Effect.gen(function* () {
    const stopped = yield* stopDaemon.pipe(Effect.exit)
    const removed = yield* removeJob(id).pipe(Effect.exit)
    if (Exit.isFailure(stopped))
      return yield* Effect.failCause(
        Exit.isFailure(removed) ? Cause.combine(stopped.cause, removed.cause) : stopped.cause,
      )
    if (Exit.isFailure(removed)) return yield* Effect.failCause(removed.cause)
    return stopped.value
  })

  const stopDaemon = Effect.gen(function* () {
    const response = yield* requestIfRunning({ op: "shutdown" }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          registration = undefined
        }),
      ),
    )
    if (response !== undefined && !(yield* stoppedBy(Date.now() + 5_000)))
      return yield* Effect.fail(new DaemonError({ kind: "connect", message: "opencode-pty did not stop" }))
    return response
  })

  const stoppedBy = Effect.fnUntraced(function* (deadline: number) {
    while (Date.now() < deadline) {
      const running = yield* discover().pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (!running) return true
      yield* Effect.sleep(50)
    }
    return false
  })

  const handoff = startup.withPermit(
    Effect.gen(function* () {
      const current = owner
      const registered = registration
      if (!current || !registered) return null
      const response = yield* Effect.tryPromise({
        try: (signal) => current.exchange({ op: "prepare_handoff" }, signal),
        catch: (cause) => failure("response", cause),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () =>
            Effect.fail(new DaemonError({ kind: "response", message: "PTY handoff preparation timed out" })),
        }),
      )
      if (response.type !== "handoff")
        return yield* Effect.fail(new DaemonError({ kind: "protocol", message: "Expected PTY handoff ticket" }))
      return {
        directory: path.join(root, id),
        instanceID: registered.instance_id,
        ticket: response.ticket,
        expiresAt: response.expires_at,
      }
    }),
  )

  const subscribe = Effect.fn("PersistentPty.daemon.subscribe")(function* (terminalID: number, input: SubscribeInput) {
    const attempt = withRegistration(false, (current) =>
      Effect.tryPromise({
        try: () => subscribePromise(current, terminalID, input),
        catch: (cause) => (cause instanceof DaemonError ? cause : failure("connect", cause)),
      }),
    )
    return yield* attempt.pipe(Effect.catch((error) => (error.kind === "registration" ? attempt : Effect.fail(error))))
  })

  // A replacement must own its inherited daemon before the server becomes ready. Terminals are
  // best-effort: any failure abandons the old daemon so the restart itself always succeeds.
  if (inherited) {
    let found: Registration | undefined
    yield* Effect.gen(function* () {
      if (inherited.expiresAt <= Date.now())
        return yield* Effect.fail(new DaemonError({ kind: "registration", message: "PTY restart handoff expired" }))
      id = path.basename(inherited.directory)
      found = yield* discover(inherited.directory)
      if (found.instance_id !== inherited.instanceID)
        return yield* Effect.fail(new DaemonError({ kind: "registration", message: "PTY restart daemon changed" }))
      yield* claim(found, inherited.ticket)
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause)) return yield* Effect.failCause(cause)
          yield* Effect.logWarning("Discarding PTY restart handoff; persistent terminals will start fresh", {
            cause: Cause.pretty(cause),
          })
          if (found) yield* oneShot(found, { op: "shutdown" }).pipe(Effect.ignore)
          abandon()
        }),
      ),
    )
  }

  return { request, requestIfRunning, wait, shutdown, handoff, subscribe } satisfies DaemonTransport
})

type Started = {
  /** Why the process ended before it became ready, once it has. */
  readonly exited: Effect.Effect<string | undefined>
  readonly owns: (pid: number) => boolean
  readonly stop: Effect.Effect<void>
}

async function openOwner(registration: Registration, ticket: string | undefined, signal: AbortSignal) {
  const socket = net.createConnection({ path: registration.socket })
  const frames = decoder(socket)
  const abort = () => socket.destroy()
  signal.addEventListener("abort", abort, { once: true })
  const exchange = async (request: object, signal: AbortSignal) => {
    if (signal.aborted) throw new Error("PTY ownership request interrupted")
    signal.addEventListener("abort", abort, { once: true })
    try {
      socket.write(encode({ token: registration.token, request }))
      const frame = await frames.next()
      if (frame.done) throw new Error("PTY daemon closed its ownership connection")
      const response = decode(frame.value)
      if (response.type === "error") throw new Error(response.message)
      return response
    } finally {
      signal.removeEventListener("abort", abort)
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
      socket.once("close", () => reject(new Error("PTY ownership connection closed")))
    })
    const response = await exchange({ op: "own", instance_id: registration.instance_id, ticket }, signal)
    if (response.type !== "owned") throw new Error("PTY daemon does not support server ownership")
    socket.unref()
    return { socket, exchange }
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    signal.removeEventListener("abort", abort)
  }
}

const oneShot = Effect.fnUntraced(function* (registration: Registration, request: object) {
  const payload = yield* Effect.try({
    try: () => encode({ token: registration.token, request }),
    catch: (cause) => failure("protocol", cause),
  })
  let dispatched = false
  return yield* Effect.acquireUseRelease(
    Effect.tryPromise({
      try: (signal) =>
        new Promise<net.Socket>((resolve, reject) => {
          const socket = net.createConnection({ path: registration.socket, signal })
          socket.once("connect", () => resolve(socket))
          socket.once("error", reject)
        }),
      catch: (cause) => failure("connect", cause),
    }),
    (socket) =>
      Effect.gen(function* () {
        yield* Effect.try({
          try: () => {
            dispatched = true
            socket.write(payload)
          },
          catch: (cause) => failure("response", cause),
        })
        const first = yield* Effect.tryPromise({
          try: async (signal) => {
            const frames = decoder(socket)
            const abort = () => socket.destroy()
            signal.addEventListener("abort", abort, { once: true })
            try {
              const frame = await frames.next()
              if (frame.done) throw new Error("opencode-pty closed without response")
              return frame.value
            } finally {
              signal.removeEventListener("abort", abort)
            }
          },
          catch: (cause) => failure("response", cause),
        })
        const response = yield* Effect.try({
          try: () => decode(first),
          catch: (cause) => failure("response", cause),
        })
        if (response.type === "error") return yield* Effect.fail(responseError(response.message))
        return response
      }),
    (socket) => Effect.sync(() => socket.destroy()),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(5),
      orElse: () =>
        Effect.fail(
          new DaemonError({
            kind: dispatched ? "response" : "connect",
            message: "opencode-pty request timed out",
          }),
        ),
    }),
  )
})

async function subscribePromise(
  registration: Registration,
  id: number,
  input: SubscribeInput,
): Promise<DaemonAttachment> {
  const socket = net.createConnection(registration.socket)
  const frames = decoder(socket)
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
    })
    socket.write(
      encode({
        token: registration.token,
        request: {
          op: "subscribe",
          id,
          offset: input.cursor,
          attachment_id: input.attachmentID,
          role: input.role,
          takeover: input.takeover ?? false,
        },
      }),
    )
    const initial = await frames.next()
    if (initial.done) throw new Error("opencode-pty closed before attachment")
    const response = decode(initial.value)
    if (response.type === "error") throw responseError(response.message)
    if (response.type !== "attached") throw new Error(`unexpected opencode-pty response: ${response.type}`)
    let detached = false
    const pump = async () => {
      try {
        for await (const frame of frames) {
          if (frame[0] === 0) {
            if (frame.length < 17) throw new Error("invalid opencode-pty output frame")
            input.onEvent({
              type: "output",
              start: Number(frame.readBigUInt64BE(1)),
              end: Number(frame.readBigUInt64BE(9)),
              data: frame.subarray(17),
            })
            continue
          }
          const event = decode(frame)
          if (event.type === "resized")
            input.onEvent({
              type: "resized",
              cols: event.cols,
              rows: event.rows,
              generation: event.generation,
              checkpoint: Buffer.from(event.checkpoint_base64, "base64"),
            })
          if (event.type === "controller_changed")
            input.onEvent({
              type: "controller_changed",
              attachmentID: event.attachment_id ?? undefined,
              generation: event.generation,
            })
          if (event.type === "title_changed") input.onEvent({ type: "title_changed", title: event.title })
          if (event.type === "foreground_process_changed")
            input.onEvent({ type: "foreground_process_changed", process: event.process })
          if (event.type === "exited") {
            input.onEvent({
              type: "exited",
              exitCode: event.exit_code ?? undefined,
              finalOffset: event.final_offset,
            })
            return
          }
        }
      } finally {
        if (!detached) input.onEnd()
      }
    }
    let activated = false
    return {
      terminal: response.process,
      role: response.role,
      generation: response.generation,
      replay: {
        requestedOffset: response.requested_offset,
        availableOffset: response.available_offset,
        endOffset: response.end_offset,
        truncated: response.truncated,
        data: Buffer.from(response.replay_base64, "base64"),
      },
      activate() {
        if (activated || detached) return
        activated = true
        void pump().catch(() => {})
      },
      detach() {
        if (detached) return
        detached = true
        socket.destroy()
      },
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function waitPromise(registration: Registration, id: number, signal: AbortSignal): Promise<Exited> {
  const socket = net.createConnection({ path: registration.socket })
  const abort = () => socket.destroy()
  signal.addEventListener("abort", abort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve)
      socket.once("error", reject)
    })
    socket.write(encode({ token: registration.token, request: { op: "wait", id } }))
    const frame = await decoder(socket).next()
    // The connection was open, so a missing reply means the daemon went away while the process ran.
    if (frame.done) throw failure("connect", "opencode-pty closed before the process exited")
    const response = decode(frame.value)
    if (response.type === "error") throw responseError(response.message)
    if (response.type !== "exited") throw failure("response", `unexpected opencode-pty response: ${response.type}`)
    return response
  } finally {
    signal.removeEventListener("abort", abort)
    socket.destroy()
  }
}

function encode(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value))
  if (payload.length > MaxFrameBytes) throw new Error("opencode-pty frame too large")
  const output = Buffer.allocUnsafe(payload.length + 4)
  output.writeUInt32BE(payload.length)
  payload.copy(output, 4)
  return output
}

async function* decoder(socket: net.Socket) {
  let pending = Buffer.alloc(0)
  for await (const value of socket) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0)
      if (length > MaxFrameBytes) throw new Error("opencode-pty frame too large")
      if (pending.length < length + 4) break
      yield pending.subarray(4, length + 4)
      pending = pending.subarray(length + 4)
    }
  }
  if (pending.length !== 0) throw new Error("opencode-pty truncated frame")
}

const decodeWireResponse = Schema.decodeUnknownSync(Schema.fromJsonString(WireResponse))

// Well past the startup deadline, so a record written by a start still under way is never taken for an orphan.
const STALE_RECORD = 10 * 60_000

/** `<root>/<name>.job`: the launchd job that runs the daemon named `<name>`. Missing means there is none. */
async function readJob(record: string) {
  const text = await readFile(record, "utf8").catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  })
  return text === undefined ? undefined : decodeJob(text)
}

const decodeJob = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ domain: Schema.String, label: Schema.String })),
)

function decode(payload: Uint8Array) {
  return decodeWireResponse(Buffer.from(payload).toString("utf8"))
}

function responseError(message: string) {
  return new DaemonError({ kind: message === "authentication failed" ? "registration" : "request", message })
}

function failure(kind: DaemonError["kind"], cause: unknown) {
  return new DaemonError({ kind, message: cause instanceof Error ? cause.message : String(cause) })
}
