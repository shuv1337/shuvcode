import type { OpenCodeClient } from "@opencode/client"
import { Effect, Schedule } from "effect"
import { requireConfig } from "./config-diagnostics"

// Catalog reads return whatever is loaded, and a cold Location lists no plugins until its first activation.
// One-shot commands read once and exit, so they give that activation a moment before reading.
export const waitForPlugins = (client: OpenCodeClient, directory: string, fail: "never" | "any" = "never") =>
  Effect.tryPromise({ try: (signal) => requireConfig(client, directory, signal, fail), catch: (cause) => cause }).pipe(
    Effect.andThen(waitForPluginActivation(client, directory)),
    Effect.asVoid,
  )

export const waitForPluginActivation = (client: OpenCodeClient, directory?: string) =>
  Effect.tryPromise((signal) => client.plugin.list(directory ? { location: { directory } } : {}, { signal })).pipe(
    Effect.repeat({
      until: (plugins) => plugins.data.length > 0,
      schedule: Schedule.spaced("25 millis"),
    }),
    Effect.as("ready" as const),
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed("timed-out" as const) }),
    Effect.orElseSucceed(() => "unavailable" as const),
  )
