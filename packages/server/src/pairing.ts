export * as ServerPairing from "./pairing"

import { Cache, Clock, Context, Duration, Effect, Layer, Redacted, Ref, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

const TTL = Duration.minutes(5)

export const Seed = Schema.Record(Schema.String, Schema.Unknown)
  .check(Schema.makeFilter((pairing) => Object.keys(pairing).length === 2))
  .pipe(
    Schema.decodeTo(
      Schema.Struct({
        code: Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,64}$/))),
        ttlSecs: Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 60 })),
      }),
    ),
  )

export interface Interface {
  readonly seed: (code: Redacted.Redacted, ttl: Duration.Input) => Effect.Effect<void>
  readonly issue: () => Effect.Effect<{ readonly code: string; readonly expires_in: number }>
  readonly consume: (code: string) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ServerPairing") {}

// Codes are inserted via Cache.set and removed via invalidateWhen, so the lookup never runs.
const noLookup = () => Effect.die(new Error("ServerPairing cache must be used via set/invalidateWhen, never get"))

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const cache = yield* Cache.make<string, true>({ capacity: 1_000, lookup: noLookup, timeToLive: TTL })
    const seeded = yield* Ref.make<{ digest: Buffer; expiresAt: number } | undefined>(undefined)
    return Service.of({
      seed: Effect.fn("ServerPairing.seed")(function* (code, ttl) {
        const expiresAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.fromInputUnsafe(ttl))
        yield* Ref.set(seeded, { digest: digest(Redacted.value(code)), expiresAt })
      }),
      issue: Effect.fn("ServerPairing.issue")(function* () {
        const code = randomBytes(16).toString("base64url")
        yield* Cache.set(cache, code, true)
        return { code, expires_in: Duration.toSeconds(TTL) }
      }),
      consume: Effect.fn("ServerPairing.consume")(function* (code) {
        const consumed = yield* Clock.clockWith((clock) =>
          Ref.modify(seeded, (seed) => {
            if (seed === undefined || clock.currentTimeMillisUnsafe() >= seed.expiresAt) return [false, undefined]
            if (timingSafeEqual(digest(code), seed.digest)) return [true, undefined]
            return [false, seed]
          }),
        )
        if (consumed) return true
        return yield* Cache.invalidateWhen(cache, code, () => true)
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })

function digest(code: string) {
  return createHash("sha256").update(code).digest()
}
