import { spawn, type ChildProcess } from "node:child_process"
import { serviceLaunch, systemdPreflight, type ServiceLaunch } from "./service-launch.js"
import type { EnsureTiming } from "./service-timing.js"

export type ServiceContender = {
  readonly child: ChildProcess
  readonly error: () => Error | undefined
  readonly exited: () => boolean
  readonly stderr: () => string
  readonly scopeSpawnFailed: () => boolean
  readonly release: () => void
}

const stderrLimit = 8 * 1024
// A process the server started can inherit its stderr and keep it open after the server exits, so
// stderr may never close. Wait this long after exit for the last output, then stop waiting for EOF.
const stderrDrain = 100
// Set by the AppImage runtime for Desktop itself. Tools that inherit them can mistake Desktop's AppImage for their own.
const appImageEnv = Object.fromEntries(["APPIMAGE", "APPDIR", "ARGV0", "OWD"].map((key) => [key, undefined]))
// STATUS_ILLEGAL_INSTRUCTION: how Windows reports what Unix reports as SIGILL.
const windowsIllegalInstruction = 0xc000001d
// An illegal instruction at startup almost always means the CPU lacks instructions the Bun runtime needs.
const unsupportedCpuHint =
  ". If this happens on every start, this CPU may be too old for Shuvcode: https://opencode.ai/docs/troubleshooting#illegal-instruction-at-startup"

export function spawnServiceContender(
  command: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
  scoped = false,
): ServiceContender {
  const child = spawn(command, args, {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...appImageEnv, ...env },
  })
  let error: Error | undefined
  let scopeSpawnFailed = false
  let exited = false
  let stderr = Buffer.alloc(0)
  const onStderr = (chunk: Buffer) => {
    const tail = chunk.subarray(-stderrLimit)
    stderr =
      tail.length === stderrLimit
        ? Buffer.from(tail)
        : Buffer.concat([stderr.subarray(-(stderrLimit - tail.length)), tail])
  }
  child.stderr?.on("data", onStderr)
  if (child.stderr !== null && "unref" in child.stderr && typeof child.stderr.unref === "function") child.stderr.unref()
  child.once("error", (cause) => {
    scopeSpawnFailed = "code" in cause && (cause.code === "ENOENT" || cause.code === "EACCES")
    error = new Error("Failed to start server", { cause })
  })
  child.once("exit", () => {
    setTimeout(() => {
      exited = true
    }, stderrDrain).unref()
  })
  child.once("close", () => {
    exited = true
  })
  child.unref()
  return {
    child,
    error: () => error,
    exited: () => exited,
    stderr: () => stderr.toString("utf8").trim(),
    scopeSpawnFailed: () => scoped && scopeSpawnFailed,
    release: () => {
      child.stderr?.off("data", onStderr)
      child.stderr?.resume()
      stderr = Buffer.alloc(0)
    },
  }
}

/**
 * The startup attempts of one `ensure()` call. It keeps at most two attempts alive, remembers
 * the first startup failure, and backs off when attempts exit cleanly because another one won.
 */
export function contenderPool(timing: EnsureTiming, preflight = systemdPreflight) {
  const contenders = new Map<ServiceContender, boolean>()
  let failure: Error | undefined
  let spawnDelay = timing.spawnDelay
  let lastSpawn: number | undefined
  let direct = false
  let systemd: ReturnType<typeof preflight> | null = null
  let recruitedStale = false
  const add = (contender: ServiceContender, now: number, stale = false) => {
    contenders.set(contender, stale)
    lastSpawn = now
    if (stale) recruitedStale = true
  }
  return {
    /** The first startup failure seen since the last eviction. */
    failure: () => failure,
    /** A registered service answered, so the next attempt waits the base delay again. */
    serviceAnswered() {
      spawnDelay = timing.spawnDelay
    },
    owns(pid: number) {
      for (const contender of contenders.keys()) {
        if (contender.child.pid !== pid) continue
        return contender.child.exitCode === null && contender.child.signalCode === null && !contenderFinished(contender)
      }
      return false
    },
    /**
     * The owner `pid` was replaced. Drop its attempt and any finished ones, forget their
     * failure, and restart the spawn clock.
     */
    evict(pid: number) {
      for (const item of contenders.keys()) {
        if (item.child.pid === pid || contenderFinished(item)) {
          item.release()
          contenders.delete(item)
        }
      }
      failure = undefined
      lastSpawn = undefined
    },
    /** Collect finished attempts. Returns the startup failure once no attempt is left alive. */
    reap() {
      for (const [contender, stale] of contenders) {
        if (!contenderFinished(contender)) continue
        contenders.delete(contender)
        if (contender.scopeSpawnFailed()) {
          if (!direct) lastSpawn = undefined
          direct = true
          if (stale) recruitedStale = false
          contender.release()
          continue
        }
        failure ??= contenderFailure(contender)
        if (contender.child.exitCode === 0) spawnDelay = Math.min(spawnDelay * 2, timing.maxSpawnDelay)
        contender.release()
      }
      return contenders.size === 0 ? failure : undefined
    },
    /** A stale live registration gets at most one contender after repeated refusals. */
    shouldRecruit(now: number, stale = false) {
      // Keep one candidate plus one lock probe for pre-lock stalls. After a failure, let the
      // survivors finish without recruiting replacements that could hide the error indefinitely.
      return (
        (!stale || !recruitedStale) &&
        failure === undefined &&
        contenders.size < 2 &&
        (lastSpawn === undefined || now - lastSpawn >= spawnDelay)
      )
    },
    launch(command: string, args: ReadonlyArray<string>, scope: boolean, env: NodeJS.ProcessEnv) {
      if (scope && !direct && systemd === null) systemd = preflight({ ...process.env, ...appImageEnv, ...env })
      return serviceLaunch(command, args, scope && !direct ? (systemd ?? undefined) : undefined)
    },
    add,
    spawn(launch: ServiceLaunch, env: NodeJS.ProcessEnv, now: number, stale = false) {
      const contender = spawnServiceContender(launch.command, launch.args, env, launch.scoped)
      add(contender, now, stale)
      return contender
    },
    releaseAll() {
      contenders.forEach((_, contender) => contender.release())
    },
  }
}

function contenderFailure(contender: ServiceContender) {
  const error = contender.error()
  if (error !== undefined) return error
  if (contender.child.exitCode !== null && contender.child.exitCode !== 0)
    return startupError(
      `Server process exited with code ${contender.child.exitCode}${contender.child.exitCode === windowsIllegalInstruction ? unsupportedCpuHint : ""}`,
      contender.stderr(),
    )
  if (contender.child.signalCode !== null)
    return startupError(
      `Server process terminated by ${contender.child.signalCode}${contender.child.signalCode === "SIGILL" ? unsupportedCpuHint : ""}`,
      contender.stderr(),
    )
  return undefined
}

export function contenderFinished(contender: ServiceContender) {
  return contender.error() !== undefined || contender.exited()
}

function startupError(message: string, stderr: string) {
  return new Error(stderr ? `${message}\n${stderr}` : message)
}
