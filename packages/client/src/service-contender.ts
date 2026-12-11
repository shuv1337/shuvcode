import { spawn, type ChildProcess } from "node:child_process"
import { scopeSetupFailed, serviceLaunch } from "./service-launch.js"
import type { EnsureTiming } from "./service-timing.js"

export type ServiceContender = {
  readonly child: ChildProcess
  readonly error: () => Error | undefined
  readonly exited: () => boolean
  readonly stderr: () => string
  readonly scopeFailed: () => boolean
  readonly release: () => void
}

const stderrLimit = 8 * 1024
// A process the server started can inherit its stderr and keep it open after the server exits, so
// stderr may never close. Wait this long after exit for the last output, then stop waiting for EOF.
const stderrDrain = 100
// Set by the AppImage runtime for Desktop itself. Tools that inherit them can mistake Desktop's AppImage for their own.
const appImageEnv = Object.fromEntries(["APPIMAGE", "APPDIR", "ARGV0", "OWD"].map((key) => [key, undefined]))

function spawnServiceContender(
  command: string,
  args: ReadonlyArray<string>,
  scope: boolean,
  env?: NodeJS.ProcessEnv,
): ServiceContender {
  const environment = { ...process.env, ...appImageEnv, ...env }
  const launch = serviceLaunch(command, args, scope, environment)
  const child = spawn(launch.command, launch.args, {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: environment,
  })
  let error: Error | undefined
  let scopeSpawnFailed = false
  let exited = false
  let stderr = Buffer.alloc(0)
  let stderrStart = ""
  const onStderr = (chunk: Buffer) => {
    if (launch.scoped && stderrStart.length < 256)
      stderrStart += chunk.subarray(0, 256 - stderrStart.length).toString("utf8")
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
    scopeFailed: () =>
      launch.scoped &&
      (scopeSpawnFailed || (child.exitCode !== null && child.exitCode !== 0 && scopeSetupFailed(stderrStart))),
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
export function contenderPool(timing: EnsureTiming) {
  const contenders = new Map<ServiceContender, boolean>()
  let failure: Error | undefined
  let spawnDelay = timing.spawnDelay
  let lastSpawn: number | undefined
  let direct = false
  return {
    /** The first startup failure seen since the last eviction. */
    failure: () => failure,
    /** A registered service answered, so the next attempt waits the base delay again. */
    serviceAnswered() {
      spawnDelay = timing.spawnDelay
    },
    observeRegistration(pid: number) {
      for (const contender of contenders.keys()) {
        if (contender.child.pid !== pid) continue
        contenders.set(contender, true)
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
      for (const [contender, registered] of contenders) {
        if (!contenderFinished(contender)) continue
        if (!registered && contender.scopeFailed()) {
          if (!direct) lastSpawn = undefined
          direct = true
        } else {
          failure ??= contenderFailure(contender)
          if (contender.child.exitCode === 0) spawnDelay = Math.min(spawnDelay * 2, timing.maxSpawnDelay)
        }
        contender.release()
        contenders.delete(contender)
      }
      return contenders.size === 0 ? failure : undefined
    },
    /** Whether to start another attempt while there is no live registration. */
    shouldRecruit(now: number) {
      // Keep one candidate plus one lock probe for pre-lock stalls. After a failure, let the
      // survivors finish without recruiting replacements that could hide the error indefinitely.
      return failure === undefined && contenders.size < 2 && (lastSpawn === undefined || now - lastSpawn >= spawnDelay)
    },
    spawn(command: string, args: ReadonlyArray<string>, scope: boolean, env: NodeJS.ProcessEnv, now: number) {
      contenders.set(spawnServiceContender(command, args, scope && !direct, env), false)
      lastSpawn = now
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
    return startupError(`Server process exited with code ${contender.child.exitCode}`, contender.stderr())
  if (contender.child.signalCode !== null)
    return startupError(`Server process terminated by ${contender.child.signalCode}`, contender.stderr())
  return undefined
}

export function contenderFinished(contender: ServiceContender) {
  return contender.error() !== undefined || contender.exited()
}

function startupError(message: string, stderr: string) {
  return new Error(stderr ? `${message}\n${stderr}` : message)
}
