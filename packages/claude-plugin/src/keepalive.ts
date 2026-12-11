import type { Context } from "@opencode/plugin/effect/plugin"
import { IntegrationID } from "@opencode/schema/integration-id"
import { Duration, Effect, Schedule } from "effect"
import { integrationID } from "./oauth.js"

/**
 * How often saved logins are checked. Resolution refreshes a token only within five minutes of expiry, so the
 * interval stays below that margin and no login lapses between checks.
 */
export const KEEPALIVE_INTERVAL = Duration.minutes(4)

/**
 * Resolves every saved Claude login so inactive accounts refresh before they expire, not only the one in use.
 * Resolution refreshes under the credential lock and persists the rotated tokens, so concurrent processes and
 * requests share one refresh. A failed login is skipped; the next check retries it.
 */
export const refreshSavedLogins = (integration: Pick<Context["integration"], "get" | "connection">) =>
  Effect.gen(function* () {
    const info = yield* integration
      .get({ integrationID: IntegrationID.make(integrationID) })
      .pipe(Effect.orElseSucceed(() => undefined))
    const connections = (info?.data.connections ?? []).filter((connection) => connection.type === "credential")
    yield* Effect.forEach(
      connections,
      (connection) =>
        integration.connection
          .resolve(connection)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("claude login refresh failed", { credentialID: connection.id, cause }),
            ),
          ),
      { discard: true },
    )
  })

/** Runs `refreshSavedLogins` now and then every `KEEPALIVE_INTERVAL`, forked into the plugin scope. */
export const keepSavedLoginsFresh = (integration: Pick<Context["integration"], "get" | "connection">) =>
  refreshSavedLogins(integration).pipe(
    Effect.repeat(Schedule.spaced(KEEPALIVE_INTERVAL)),
    Effect.forkScoped({ startImmediately: true }),
  )
