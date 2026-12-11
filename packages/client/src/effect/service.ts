import { Clock, Effect, FileSystem, Option, Schedule, Schema } from "effect"
import type { DiscoverOptions, EnsureOptions, StopOptions } from "../service.js"
import { contenderPool } from "../service-contender.js"
import { defaultEnsureTiming, ensureTiming, type EnsureTiming } from "../service-timing.js"
import { matchesVersion } from "../service-version.js"
import { PtyHandoff } from "../pty-handoff.js"
import {
  deadlineError,
  decide,
  decideUnanswered,
  fallback,
  headers,
  isProcessAlive,
  probeResult,
  requestTimeout,
  same,
  signalDenied,
  type Unanswered,
} from "../service-probe.js"

export * from "../service.js"
export { headers }
/** Contents of the local service registration file. */
export type Info = typeof Info.Type

// Find, start, and stop the local opencode background service.
//
// The service daemon advertises itself through a registration file in the
// user's state directory: url, pid, version, and the private password, with
// 0600 permissions. That file is the complete discovery contract — reading it
// is all a client needs to connect. The daemon's own configuration (port,
// persisted password) is CLI-owned and never read here.

// Read-only lookup: registration file plus health check and version gate.
// Never spawns; escalation to ensure() is the caller's policy.
/** Discover a healthy, compatible local service without starting one. */
export const discover = Effect.fn("service.discover")(function* (options: DiscoverOptions = {}) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  const found = (yield* Effect.promise((signal) => probeResult(info, undefined, signal))).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
})

/** Recognize an authenticated compatible service bound to an expected URL, including while it starts or fails. */
export const incumbent = Effect.fn("service.incumbent")(function* (
  options: DiscoverOptions & { readonly url: string },
) {
  const info = yield* read(options.file)
  if (info === undefined) return undefined
  const found = (yield* Effect.promise(() => probeResult({ ...info, url: options.url }))).service
  if (!found?.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return { endpoint: found.endpoint, state: found.state }
})

/** Ensure a healthy, compatible local service is running. */
export const ensure = Effect.fn("service.ensure")(function* (options: EnsureOptions = {}) {
  const timing = ensureTiming(options)
  const deadline = (yield* Clock.currentTimeMillis) + timing.promiseTimeout
  const pool = contenderPool(timing)
  let unanswered: Unanswered | undefined
  let announced = false
  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) =>
    Effect.sync(() => {
      if (announced) return
      announced = true
      options.onStart?.(reason, previousVersion)
    })
  const attempt = Effect.gen(function* () {
    const info = yield* read(options.file)
    const started = yield* Clock.currentTimeMillis
    const remaining = deadline - started
    if (remaining <= 0) return
    const response =
      info === undefined
        ? undefined
        : yield* Effect.promise((signal) =>
            probeResult(info, Math.min(requestTimeout(info, unanswered, timing, started), remaining), signal),
          )
    const service = response?.service
    if (service === undefined) {
      const now = yield* Clock.currentTimeMillis
      const decision = decideUnanswered(
        info,
        unanswered,
        {
          alive: info !== undefined && isProcessAlive(info.pid),
          owned: info !== undefined && pool.owns(info.pid),
          failure: response?.failure ?? "other",
          started,
          now,
        },
        timing,
      )
      unanswered = "attempt" in decision ? decision.attempt : undefined
      if (decision._tag === "fail") return yield* Effect.fail(decision.error)
      if (decision._tag === "wait") {
        const pause = Math.min(decision.delay, deadline - now)
        if (pause > 0) yield* Effect.sleep(pause)
        return
      }
      if (decision._tag === "evict") {
        const current = yield* read(options.file)
        if (current === undefined || !same(current, decision.info)) return
        yield* announce("missing")
        yield* Effect.logWarning("Background service is unresponsive; recovery cannot preserve persistent terminals")
        yield* Effect.tryPromise(() => PtyHandoff.clear(options.file ?? fallback()))
        yield* terminate(decision.info, options, timing)
        pool.evict(decision.info.pid)
        return
      }
      const failed = pool.reap()
      if (failed !== undefined) return yield* Effect.fail(failed)
      const stale = decision._tag === "recruit-stale"
      if (!pool.shouldRecruit(now, stale)) return
      const [command, ...args] = options.command ?? ["shuvcode", "serve", "--service"]
      if (command === undefined) return yield* Effect.fail(new Error("Missing service command"))
      const env = yield* Effect.tryPromise(() => PtyHandoff.environment(options.file ?? fallback(), options.env))
      const launch = yield* Effect.sync(() =>
        pool.launch(command, args, options.systemdScope ?? options.command === undefined, env),
      )
      if (!same(yield* read(options.file), info)) return
      yield* announce("missing")
      const spawning = yield* Clock.currentTimeMillis
      yield* Effect.try({
        try: () => pool.spawn(launch, env, spawning, stale),
        catch: (cause) => new Error("Failed to start server", { cause }),
      })
      return
    }

    unanswered = undefined
    pool.serviceAnswered()
    const decision = decide(service, options)
    if (decision._tag === "fail") return yield* Effect.fail(decision.error)
    if (decision._tag === "reuse") {
      yield* Effect.tryPromise(() => PtyHandoff.complete(options.file ?? fallback(), service.info))
      return service.endpoint
    }
    if (decision._tag !== "replace") return
    const current = yield* read(options.file)
    if (current === undefined || !same(current, service.info)) return
    yield* announce("version-mismatch", service.version)
    if (service.state !== "ready")
      yield* Effect.logWarning("Background service is not ready; replacement cannot preserve persistent terminals")
    yield* prepareStop(service.info, { file: options.file, pty: decision.pty })
    yield* terminate(service.info, options, timing).pipe(Effect.ignore)
    pool.evict(service.info.pid)
  })
  return yield* Effect.gen(function* () {
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const endpoint = yield* attempt
      if (endpoint !== undefined) return endpoint
      const remaining = deadline - (yield* Clock.currentTimeMillis)
      if (remaining > 0) yield* Effect.sleep(Math.min(timing.pollInterval, remaining))
    }
    return yield* Effect.fail(deadlineError(unanswered, pool.failure()))
  }).pipe(Effect.ensuring(Effect.sync(() => pool.releaseAll())))
})

/** Stop the registered local service. */
export const stop = Effect.fn("service.stop")(function* (options: StopOptions = {}) {
  const info = yield* read(options.file)
  yield* prepareStop(info, options)
  if (info !== undefined) yield* terminate(info, options, ensureTiming(options))
})

const prepareStop = (info: Info | undefined, options: StopOptions) =>
  // Terminal handoff is best-effort; it must never keep the old service running.
  Effect.tryPromise(() =>
    options.pty === "handoff" && info !== undefined
      ? PtyHandoff.prepare(options.file ?? fallback(), info, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(options.file ?? fallback()),
  ).pipe(Effect.catch((cause) => Effect.logWarning("Failed to prepare persistent terminals for replacement", cause)))

/** Schema for the local service registration file. */
export const Info = Schema.Struct({
  id: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  url: Schema.String,
  pid: Schema.Int.check(Schema.isGreaterThan(0)),
  password: Schema.optional(Schema.String),
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Info))
// A missing or corrupt file means no valid info; callers treat both
// the same (the registering server self-evicts, clients rediscover).
const read = Effect.fnUntraced(function* (file?: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file ?? fallback()).pipe(Effect.option)
  if (Option.isNone(text)) return undefined
  return yield* decode(text.value).pipe(Effect.option, Effect.map(Option.getOrUndefined))
})

// 50ms cadence bounded by the service's shutdown deadline, for stop escalation.
const poll = (timing: EnsureTiming) =>
  Schedule.max([Schedule.spaced(timing.stopPollInterval), Schedule.recurs(timing.stopPollAttempts)])

const stopped = Effect.fnUntraced(function* (pid: number) {
  if (!isProcessAlive(pid)) return true
  return yield* Effect.fail(new Error(`Server process ${pid} is still running`))
})

const terminate = Effect.fnUntraced(function* (info: Info, options: { readonly file?: string }, timing: EnsureTiming) {
  const current = yield* read(options.file)
  if (current === undefined || !same(current, info)) return
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  const denied = yield* Effect.sync(() => signalDenied(info.pid, "SIGTERM"))
  if (!denied) {
    const done = yield* stopped(info.pid).pipe(Effect.retry(poll(timing)), Effect.option)
    if (Option.isNone(done) && !(yield* Effect.sync(() => signalDenied(info.pid, "SIGKILL"))))
      yield* stopped(info.pid).pipe(Effect.retry(poll(timing)))
  }
  const latest = yield* read(options.file)
  if (latest === undefined || !same(latest, info)) return
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(options.file ?? fallback()).pipe(Effect.ignore)
})

/** Effect-based local service lifecycle operations. */
export const Service = { discover, incumbent, ensure, stop, headers, Info }
