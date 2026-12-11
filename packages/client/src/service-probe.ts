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
    return !(cause instanceof Error && "code" in cause && cause.code === "ESRCH")
  }
}

export type Unanswered = { readonly info: Info; readonly owned: boolean; readonly count: number }

export function requestTimeout(info: Info, previous: Unanswered | undefined, timing: EnsureTiming) {
  if (previous !== undefined && !previous.owned && same(previous.info, info))
    return timing.unresponsiveRetryTimeouts[previous.count - 1] ?? timing.requestTimeout
  return timing.requestTimeout
}

/** Decide what a missing health response authorizes. Only an owned process can be signalled. */
export function decideUnanswered(
  info: Info | undefined,
  previous: Unanswered | undefined,
  observed: { readonly alive: boolean; readonly owned: boolean; readonly timedOut: boolean },
  timing: EnsureTiming,
) {
  if (info === undefined || !observed.alive) return { _tag: "recruit" } as const
  const count =
    previous !== undefined && previous.owned === observed.owned && same(previous.info, info) ? previous.count + 1 : 1
  if (observed.owned && observed.timedOut && count >= 3) return { _tag: "evict", info } as const
  if (!observed.owned && count > timing.unresponsiveRetryTimeouts.length)
    return { _tag: "fail", error: unresponsiveError(info) } as const
  return {
    _tag: "wait",
    attempt: { info, owned: observed.owned, count: observed.owned && !observed.timedOut ? 0 : count },
  } as const
}

function unresponsiveError(info: Info) {
  return new Error(
    `Background service at ${info.url} (pid ${info.pid}) is not responding; it was left running. ` +
      "Run `shuvcode service restart` to replace it, or pass --server.",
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

/** Whether two registrations describe the same service instance. */
export function same(left: Info, right: Info) {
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
  const endpoint = {
    url: info.url,
    auth: info.password === undefined ? undefined : { type: "basic", username: "opencode", password: info.password },
  } satisfies Endpoint
  const timer = AbortSignal.timeout(timeout)
  const signal = cancel === undefined ? timer : AbortSignal.any([timer, cancel])
  const result = await fetch(new URL("/api/info", info.url), { headers: headers(endpoint), signal })
    .then(async (response) => ({
      response,
      body: response.status === 404 ? undefined : ((await response.json()) as unknown),
    }))
    .catch(() => undefined)
  if (result === undefined) return { service: undefined, timedOut: timer.aborted }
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
      timedOut: false,
    }
  const serverInfo = decodeInfo(result.body)
  if (serverInfo === undefined) return { service: undefined, timedOut: false }
  if (serverInfo.pid !== info.pid) return { service: undefined, timedOut: false }
  if (info.version !== undefined && serverInfo.version !== info.version) return { service: undefined, timedOut: false }
  return {
    service: {
      info,
      endpoint,
      version: serverInfo.version,
      state: response.ok ? "ready" : response.status === 500 ? "failed" : "waiting",
      compatible: true,
    } satisfies LocalService,
    timedOut: false,
  }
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
