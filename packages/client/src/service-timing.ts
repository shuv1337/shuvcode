import { shutdownDeadline, shutdownLogFlush } from "./service.js"

export type EnsureTiming = {
  readonly pollInterval: number
  readonly requestTimeout: number
  readonly unresponsiveRetryTimeouts: ReadonlyArray<number>
  readonly spawnDelay: number
  readonly maxSpawnDelay: number
  readonly promiseTimeout: number
  readonly stopPollInterval: number
  readonly stopPollAttempts: number
}

const timings = new WeakMap<object, EnsureTiming>()
const stopPollInterval = 50

// A freshly spawned service registers in ~250 ms, so the poll cadence is a large share of the
// time a client waits for it. Probes are sequential, so the wait between them only matters while
// the connection is refused; both variants give up after promiseTimeout of wall-clock time.
export const defaultEnsureTiming: EnsureTiming = {
  pollInterval: 25,
  requestTimeout: 2_000,
  unresponsiveRetryTimeouts: [4_000, 8_000, 10_000, 10_000],
  spawnDelay: 5_000,
  maxSpawnDelay: 30_000,
  promiseTimeout: 120_000,
  stopPollInterval,
  // Give a stopping service its whole shutdown deadline before SIGKILL cuts its teardown short.
  stopPollAttempts: Math.ceil((shutdownDeadline + shutdownLogFlush) / stopPollInterval),
}

export function ensureTiming(options: object) {
  const override = timings.get(options)
  if (override !== undefined) return override
  if (!process.env.OPENCODE_TEST_HOME) return defaultEnsureTiming
  const requestTimeout = Number(process.env.OPENCODE_SERVICE_PROBE_TIMEOUT_MS)
  if (!Number.isSafeInteger(requestTimeout) || requestTimeout < 1) return defaultEnsureTiming
  return {
    ...defaultEnsureTiming,
    requestTimeout,
    unresponsiveRetryTimeouts: defaultEnsureTiming.unresponsiveRetryTimeouts.map((timeout) =>
      Math.round((timeout / defaultEnsureTiming.requestTimeout) * requestTimeout),
    ),
  }
}

// Keep test timing out of the public lifecycle option types.
export function withEnsureTiming<A extends object>(options: A, overrides: Partial<EnsureTiming>): A {
  timings.set(options, { ...defaultEnsureTiming, ...overrides })
  return options
}
