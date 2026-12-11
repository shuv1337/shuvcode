import { expect, test } from "bun:test"
import { decideUnanswered, isProcessAlive, requestTimeout, type Unanswered } from "../src/service-probe"
import { defaultEnsureTiming } from "../src/service-timing"

const info = { pid: 123, url: "http://127.0.0.1:5678" }
const live = { alive: true, owned: false, failure: "timeout", started: 0, now: 2_000 } as const

test.each([
  { code: "EPERM", alive: true },
  { code: "ESRCH", alive: false },
  { code: "UNKNOWN", alive: true },
])("treats kill(pid, 0) returning $code as alive=$alive", ({ code, alive }) => {
  expect(
    isProcessAlive(info.pid, () => {
      throw Object.assign(new Error(), { code })
    }),
  ).toBe(alive)
})

test("starts a contender for a missing or dead registration", () => {
  const observed = { ...live, alive: false }
  expect(decideUnanswered(undefined, undefined, observed, defaultEnsureTiming)._tag).toBe("recruit")
  expect(decideUnanswered(info, undefined, observed, defaultEnsureTiming)._tag).toBe("recruit")
})

test("keeps the three consecutive timeout rule for an owned contender", () => {
  const observed = { ...live, owned: true }
  const previous = { info, owned: true, count: 2, until: 34_000, onlyRefused: false }
  expect(decideUnanswered(info, undefined, observed, defaultEnsureTiming)._tag).toBe("wait")
  expect(decideUnanswered(info, previous, { ...observed, failure: "refused" }, defaultEnsureTiming)).toMatchObject({
    _tag: "wait",
    attempt: { count: 0 },
  })
  expect(decideUnanswered(info, previous, observed, defaultEnsureTiming)._tag).toBe("evict")
})

test("escalates health timeouts for an external owner before failing", () => {
  let previous: Unanswered | undefined
  let now = 0
  for (const timeout of [2_000, 4_000, 8_000, 10_000]) {
    expect(requestTimeout(info, previous, defaultEnsureTiming, now)).toBe(timeout)
    const next = decideUnanswered(info, previous, { ...live, started: now, now: now + timeout }, defaultEnsureTiming)
    expect(next._tag).toBe("wait")
    if (next._tag !== "wait") throw new Error("Expected another probe")
    previous = next.attempt
    now += timeout
  }
  expect(requestTimeout(info, previous, defaultEnsureTiming, now)).toBe(10_000)
  expect(requestTimeout({ ...info, pid: 456 }, previous, defaultEnsureTiming, now)).toBe(2_000)
  for (const failure of ["timeout", "refused", "other"] as const)
    expect(
      decideUnanswered(info, previous, { ...live, failure, started: now, now: 34_000 }, defaultEnsureTiming)._tag,
    ).toBe("fail")
})

test.each(["refused", "other"] as const)("paces prompt %s probes and spends the same time budget", (failure) => {
  const first = decideUnanswered(info, undefined, { ...live, failure, now: 1 }, defaultEnsureTiming)
  expect(first).toMatchObject({ _tag: "wait", delay: 2_000 })
  if (first._tag !== "wait") throw new Error("Expected another probe")
  const repeated = { ...first.attempt, count: 16 }
  expect(decideUnanswered(info, repeated, { ...live, failure, now: 33_999 }, defaultEnsureTiming)).toMatchObject({
    _tag: "wait",
    delay: 1,
  })
  expect(decideUnanswered(info, repeated, { ...live, failure, now: 34_000 }, defaultEnsureTiming)._tag).toBe(
    failure === "refused" ? "recruit-stale" : "fail",
  )
})
