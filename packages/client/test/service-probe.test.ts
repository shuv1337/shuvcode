import { expect, test } from "bun:test"
import { decideUnanswered, isProcessAlive, requestTimeout, type Unanswered } from "../src/service-probe"
import { defaultEnsureTiming } from "../src/service-timing"

const info = { pid: 123, url: "http://127.0.0.1:5678" }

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
  const observed = { alive: false, owned: false, timedOut: true }
  expect(decideUnanswered(undefined, undefined, observed, defaultEnsureTiming)._tag).toBe("recruit")
  expect(decideUnanswered(info, undefined, observed, defaultEnsureTiming)._tag).toBe("recruit")
})

test("keeps the three consecutive timeout rule for an owned contender", () => {
  const observed = { alive: true, owned: true, timedOut: true }
  const previous = { info, owned: true, count: 2 }
  expect(decideUnanswered(info, undefined, observed, defaultEnsureTiming)._tag).toBe("wait")
  expect(decideUnanswered(info, previous, { ...observed, timedOut: false }, defaultEnsureTiming)).toMatchObject({
    _tag: "wait",
    attempt: { count: 0 },
  })
  expect(decideUnanswered(info, previous, observed, defaultEnsureTiming)._tag).toBe("evict")
})

test("escalates health timeouts for an external owner before failing", () => {
  let previous: Unanswered | undefined
  const observed = { alive: true, owned: false, timedOut: true }
  for (const timeout of [2_000, 4_000, 8_000, 10_000]) {
    expect(requestTimeout(info, previous, defaultEnsureTiming)).toBe(timeout)
    const next = decideUnanswered(info, previous, observed, defaultEnsureTiming)
    expect(next._tag).toBe("wait")
    if (next._tag !== "wait") throw new Error("Expected another probe")
    previous = next.attempt
  }
  expect(requestTimeout(info, previous, defaultEnsureTiming)).toBe(10_000)
  expect(decideUnanswered(info, previous, { ...observed, timedOut: false }, defaultEnsureTiming)._tag).toBe("fail")
  expect(requestTimeout({ ...info, pid: 456 }, previous, defaultEnsureTiming)).toBe(2_000)
})
