import { readFile, rm } from "node:fs/promises"
import type { DiscoverOptions, Endpoint, Info, EnsureOptions, StopOptions } from "../service.js"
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
export { fallback, headers }

// Find, start, and stop the local opencode background service.
//
// The registration file is the complete discovery contract. This module is
// intentionally implemented with Node APIs so Promise clients do not need
// Effect or @effect/platform-node at runtime.

/** Discover a healthy, compatible local service without starting one. */
export async function discover(options: DiscoverOptions = {}) {
  const info = await read(options.file)
  if (info === undefined) return undefined
  const found = (await probeResult(info)).service
  if (found?.state !== "ready") return undefined
  if (!found.compatible) return undefined
  if (!matchesVersion(found.version, options)) return undefined
  return found.endpoint
}

/** Ensure a healthy, compatible local service is running. */
export async function ensure(options: EnsureOptions = {}): Promise<Endpoint> {
  const timing = ensureTiming(options)
  const deadline = Date.now() + timing.promiseTimeout
  const pool = contenderPool(timing)
  let unanswered: Unanswered | undefined
  let announced = false

  const announce = (reason: "missing" | "version-mismatch", previousVersion?: string) => {
    if (announced) return
    announced = true
    options.onStart?.(reason, previousVersion)
  }
  const attempt = async () => {
    const info = await read(options.file)
    const started = Date.now()
    const remaining = deadline - started
    if (remaining <= 0) return
    const response =
      info === undefined
        ? undefined
        : await probeResult(info, Math.min(requestTimeout(info, unanswered, timing, started), remaining))
    const service = response?.service
    if (service === undefined) {
      const now = Date.now()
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
      if (decision._tag === "fail") throw decision.error
      if (decision._tag === "wait") {
        const pause = Math.min(decision.delay, deadline - now)
        if (pause > 0) await delay(pause)
        return
      }
      if (decision._tag === "evict") {
        const current = await read(options.file)
        if (current === undefined || !same(current, decision.info)) return
        announce("missing")
        console.warn("Background service is unresponsive; recovery cannot preserve persistent terminals")
        await PtyHandoff.clear(options.file ?? fallback())
        await terminate(decision.info, options, timing)
        pool.evict(decision.info.pid)
        return
      }
      const failed = pool.reap()
      if (failed !== undefined) throw failed
      const stale = decision._tag === "recruit-stale"
      if (!pool.shouldRecruit(now, stale)) return
      const [command, ...args] = options.command ?? ["shuvcode", "serve", "--service"]
      if (command === undefined) throw new Error("Missing service command")
      const env = await PtyHandoff.environment(options.file ?? fallback(), options.env)
      const launch = pool.launch(command, args, options.systemdScope ?? options.command === undefined, env)
      if (!same(await read(options.file), info)) return
      announce("missing")
      try {
        pool.spawn(launch, env, Date.now(), stale)
      } catch (cause) {
        throw new Error("Failed to start server", { cause })
      }
      return
    }

    unanswered = undefined
    pool.serviceAnswered()
    const decision = decide(service, options)
    if (decision._tag === "fail") throw decision.error
    if (decision._tag === "reuse") {
      await PtyHandoff.complete(options.file ?? fallback(), service.info)
      return service.endpoint
    }
    if (decision._tag !== "replace") return
    const current = await read(options.file)
    if (current === undefined || !same(current, service.info)) return
    announce("version-mismatch", service.version)
    if (service.state !== "ready")
      console.warn("Background service is not ready; replacement cannot preserve persistent terminals")
    await prepareStop(service.info, { file: options.file, pty: decision.pty })
    await terminate(service.info, options, timing).catch(() => undefined)
    pool.evict(service.info.pid)
  }

  try {
    while (Date.now() < deadline) {
      const endpoint = await attempt()
      if (endpoint !== undefined) return endpoint
      const remaining = deadline - Date.now()
      if (remaining > 0) await delay(Math.min(timing.pollInterval, remaining))
    }
    throw deadlineError(unanswered, pool.failure())
  } finally {
    pool.releaseAll()
  }
}

/** Stop the registered local service. */
export async function stop(options: StopOptions = {}) {
  const info = await read(options.file)
  await prepareStop(info, options)
  if (info !== undefined) await terminate(info, options, ensureTiming(options))
}

async function prepareStop(info: Info | undefined, options: StopOptions) {
  // Terminal handoff is best-effort; it must never keep the old service running.
  await (
    options.pty === "handoff" && info !== undefined
      ? PtyHandoff.prepare(options.file ?? fallback(), info, defaultEnsureTiming.requestTimeout)
      : PtyHandoff.clear(options.file ?? fallback())
  ).catch((cause: unknown) => console.warn("Failed to prepare persistent terminals for replacement", cause))
}

async function read(file?: string) {
  const text = await readFile(file ?? fallback(), "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  try {
    const info: unknown = JSON.parse(text)
    if (isRegistration(info)) return info
  } catch {
    return undefined
  }
}

function isRegistration(info: unknown): info is Info {
  if (typeof info !== "object" || info === null) return false
  if (!("pid" in info) || typeof info.pid !== "number" || !Number.isSafeInteger(info.pid) || info.pid <= 0) return false
  if (!("url" in info) || typeof info.url !== "string") return false
  if ("id" in info && typeof info.id !== "string") return false
  if ("version" in info && typeof info.version !== "string") return false
  return !("password" in info) || typeof info.password === "string"
}

async function waitUntilStopped(pid: number, timing: EnsureTiming) {
  for (let attempt = 0; attempt <= timing.stopPollAttempts; attempt++) {
    if (!isProcessAlive(pid)) return true
    if (attempt < timing.stopPollAttempts) await delay(timing.stopPollInterval)
  }
  return false
}

async function terminate(info: Info, options: { readonly file?: string }, timing: EnsureTiming) {
  const current = await read(options.file)
  if (current === undefined || !same(current, info)) return
  // The registration can disappear or change hands before this process exits. Only the PID we
  // signalled can tell us whether it has stopped, so escalate based on that process.
  if (
    !signalDenied(info.pid, "SIGTERM") &&
    !(await waitUntilStopped(info.pid, timing)) &&
    !signalDenied(info.pid, "SIGKILL") &&
    !(await waitUntilStopped(info.pid, timing))
  )
    throw new Error(`Server process ${info.pid} is still running`)
  const latest = await read(options.file)
  if (latest === undefined || !same(latest, info)) return
  await rm(options.file ?? fallback(), { force: true })
}

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}

/** Promise-based local service lifecycle operations. */
export const Service = { discover, ensure, stop, headers }
