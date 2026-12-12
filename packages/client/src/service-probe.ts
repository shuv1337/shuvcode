import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Endpoint, EnsureOptions, Info } from "./service.js"
import { defaultEnsureTiming, type EnsureTiming } from "./service-timing.js"
import { matchesVersion } from "./service-version.js"

// Shared by the Effect and Promise clients. Keep this module free of Effect so the
// Promise client never loads the Effect runtime.

export type LocalService = {
  readonly info: Info
  readonly endpoint: Endpoint
  readonly version?: string
  readonly state: "ready" | "waiting" | "failed"
  readonly compatible: boolean
}

/**
 * What `ensure()` does with a registered service that answered: return it, keep polling while
 * it starts, replace it because its version does not meet the requirement, or fail.
 */
export function decide(service: LocalService, options: EnsureOptions) {
  if (options.mismatch !== "ignore" && !matchesVersion(service.version, options)) {
    if (options.mismatch === "error") return fail("Background server version does not match this client")
    return { _tag: "replace", pty: service.state === "ready" ? "handoff" : "clear" } as const
  }
  if (!service.compatible)
    return fail(
      "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
    )
  if (service.state === "ready") return { _tag: "reuse" } as const
  if (service.state === "failed") return fail("Background service failed to start")
  return { _tag: "wait" } as const
}

function fail(message: string) {
  return { _tag: "fail" as const, error: new Error(message) }
}

export function isProcessAlive(pid: number, kill = process.kill) {
  try {
    kill(pid, 0)
    return true
  } catch (cause) {
    // EPERM and unexpected errors do not prove the process is gone.
    return errorCode(cause) !== "ESRCH"
  }
}

/** Whether signalling this PID was denied. A foreign process is not ours to stop. */
export function signalDenied(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal)
    return false
  } catch (cause) {
    return errorCode(cause) === "EPERM"
  }
}

function errorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? cause.code : undefined
}

type ProbeFailure = "timeout" | "refused" | "other"
export type Unanswered = {
  readonly info: Info
  readonly owned: boolean
  readonly count: number
  readonly until: number
  readonly onlyRefused: boolean
  readonly stale?: boolean
}

export function requestTimeout(info: Info, previous: Unanswered | undefined, timing: EnsureTiming, now: number) {
  if (previous === undefined || previous.owned || !same(previous.info, info) || now >= previous.until)
    return timing.requestTimeout
  const retries = timing.unresponsiveRetryTimeouts
  return Math.min(retries[previous.count - 1] ?? retries.at(-1) ?? timing.requestTimeout, previous.until - now)
}

/** Decide what a missing health response authorizes. Only an owned process can be signalled. */
export function decideUnanswered(
  info: Info | undefined,
  previous: Unanswered | undefined,
  observed: {
    readonly alive: boolean
    readonly owned: boolean
    readonly failure: ProbeFailure
    readonly started: number
    readonly now: number
  },
  timing: EnsureTiming,
) {
  if (info === undefined || !observed.alive) return { _tag: "recruit" } as const
  const prior = previous?.owned === observed.owned && same(previous.info, info) ? previous : undefined
  const timedOut = observed.failure === "timeout"
  const count = observed.owned && !timedOut ? 0 : (prior?.count ?? 0) + 1
  if (observed.owned && count >= 3) return { _tag: "evict", info } as const
  const until =
    prior?.until ??
    observed.started +
      timing.unresponsiveRetryTimeouts.reduce((total, timeout) => total + timeout, timing.requestTimeout)
  const onlyRefused = observed.failure === "refused" && (prior?.onlyRefused ?? true)
  // A contender can answer with its own PID before publishing its registration.
  const stale = prior?.stale === true || (!observed.owned && observed.now >= until && onlyRefused)
  const attempt = { info, owned: observed.owned, count, until, onlyRefused, stale }
  if (!observed.owned && observed.now >= until) {
    if (stale) return { _tag: "recruit-stale", attempt } as const
    return { _tag: "fail", error: unresponsiveError(info) } as const
  }
  const delay = observed.owned || timedOut ? 0 : Math.min(timing.requestTimeout, until - observed.now)
  return { _tag: "wait", attempt, delay } as const
}

function unresponsiveError(info: Info) {
  return new Error(
    `The background service at ${info.url} (registered pid ${info.pid}) is not responding. ` +
      "Run `shuvcode service restart` to recover, or pass --server.",
  )
}

export function deadlineError(previous: Unanswered | undefined, failure: Error | undefined) {
  if (previous !== undefined && !previous.owned) return unresponsiveError(previous.info)
  return failure ?? new Error("Timed out waiting for the background service to start")
}

/**
 * The default registration file. An empty `XDG_STATE_HOME` means unset, matching the XDG
 * specification and `roots()` in `packages/util/src/global-roots.ts`, so the client and server
 * always resolve the same registration path.
 */
export function fallback() {
  return join(process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state"), "shuvcode", "service.json")
}

export async function readRegistration(file = fallback()) {
  const info: unknown = await readFile(file, "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => undefined)
  return isRegistration(info) ? info : undefined
}

function isRegistration(info: unknown): info is Info {
  if (typeof info !== "object" || info === null) return false
  if (!("pid" in info) || typeof info.pid !== "number" || !Number.isSafeInteger(info.pid) || info.pid <= 0) return false
  if (!("url" in info) || typeof info.url !== "string") return false
  if ("id" in info && typeof info.id !== "string") return false
  if ("version" in info && typeof info.version !== "string") return false
  return !("password" in info) || typeof info.password === "string"
}

/** Whether two registrations describe the same service instance. */
export function same(left: Info | undefined, right: Info | undefined) {
  if (left === undefined || right === undefined) return left === right
  return (
    left.id === right.id &&
    left.version === right.version &&
    left.url === right.url &&
    left.pid === right.pid &&
    left.password === right.password
  )
}

/** Ask a registered owner for its health and classify the answer. */
export async function probeResult(info: Info, timeout = defaultEnsureTiming.requestTimeout, cancel?: AbortSignal) {
  if (!URL.canParse("/api/info", info.url)) return { service: undefined, failure: "other" } as const
  const endpoint = {
    url: info.url,
    auth: info.password === undefined ? undefined : { type: "basic", username: "opencode", password: info.password },
  } satisfies Endpoint
  const timer = AbortSignal.timeout(timeout)
  const signal = cancel === undefined ? timer : AbortSignal.any([timer, cancel])
  const result = await fetch(new URL("/api/info", info.url), { headers: headers(endpoint), signal })
    .then(
      async (response) => ({
        response,
        body: response.status === 404 ? undefined : ((await response.json()) as unknown),
      }),
      (cause: unknown) => ({ refused: connectionRefused(cause) }),
    )
    .catch(() => ({ refused: false }))
  if ("refused" in result)
    return { service: undefined, failure: timer.aborted ? "timeout" : result.refused ? "refused" : "other" } as const
  const response = result.response
  // A missing health endpoint identifies protocol incompatibility, not an older
  // version. Only an unmet version requirement lets ensure replace this owner.
  if (response.status === 404)
    return {
      service: {
        info,
        endpoint,
        version: info.version,
        state: "ready",
        compatible: false,
      } satisfies LocalService,
    }
  const serverInfo = decodeInfo(result.body)
  if (serverInfo?.pid !== info.pid || (info.version !== undefined && serverInfo.version !== info.version))
    return { service: undefined, failure: "other" } as const
  return {
    service: {
      info,
      endpoint,
      version: serverInfo.version,
      state: response.ok ? "ready" : response.status === 500 ? "failed" : "waiting",
      compatible: true,
    } satisfies LocalService,
  }
}

function connectionRefused(cause: unknown) {
  if (errorCode(cause) === "ECONNREFUSED") return true
  if (!(cause instanceof Error)) return false
  const nested = cause.cause
  if (nested instanceof AggregateError)
    return nested.errors.length > 0 && nested.errors.every((error) => errorCode(error) === "ECONNREFUSED")
  return errorCode(nested) === "ECONNREFUSED"
}

/** Create HTTP authentication headers for a service endpoint. */
export function headers(endpoint: Endpoint) {
  if (endpoint.auth === undefined) return undefined
  return {
    authorization: "Basic " + Buffer.from(endpoint.auth.username + ":" + endpoint.auth.password).toString("base64"),
  }
}

function decodeInfo(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if (!("version" in input) || typeof input.version !== "string") return
  if (!("pid" in input) || typeof input.pid !== "number" || !Number.isInteger(input.pid) || input.pid < 0) return
  return { version: input.version, pid: input.pid }
}
