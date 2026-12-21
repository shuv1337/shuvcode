import { expect } from "bun:test"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { testEffect } from "../../core/test/lib/effect"
import { ServerPairing } from "../src/pairing"

const it = testEffect(LayerNode.compile(ServerPairing.node))
const code = "test_0123456789-abcd"

it.effect("consumes a seed once even when several requests redeem it concurrently", () =>
  Effect.gen(function* () {
    const pairing = yield* ServerPairing.Service
    yield* pairing.seed(Redacted.make(code), "10 seconds")
    expect(yield* pairing.consume(`${code}x`)).toBe(false)
    const results = yield* Effect.all(
      Array.from({ length: 10 }, () => pairing.consume(code)),
      {
        concurrency: "unbounded",
      },
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(yield* pairing.consume(code)).toBe(false)
  }),
)

it.effect("expires a seed at its configured TTL", () =>
  Effect.gen(function* () {
    const pairing = yield* ServerPairing.Service
    yield* pairing.seed(Redacted.make(code), "10 seconds")
    yield* TestClock.adjust("10 seconds")
    expect(yield* pairing.consume(code)).toBe(false)
    const regular = yield* pairing.issue()
    expect(regular.expires_in).toBe(300)
    expect(yield* pairing.consume(regular.code)).toBe(true)
  }),
)
