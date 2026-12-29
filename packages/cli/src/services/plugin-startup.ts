import type { OpenCodeClient } from "@opencode/client"
import { EOL } from "node:os"
import { Duration, Effect, Schedule, Schema } from "effect"

import { requireConfig } from "./config-diagnostics"

export class PluginsNotLoadedError extends Schema.TaggedError<PluginsNotLoadedError>()("PluginsNotLoadedError", {
  directory: Schema.String,
  timeout: Schema.String,
}) {
  override get message() {
    return `No plugins were active in ${this.directory} after ${this.timeout}, so the result would be incomplete`
  }
}

// Catalog reads return whatever is loaded, and a cold Location lists no plugins until its first activation.
// One-shot commands read once and exit, so they give that activation a moment before reading.
export const waitForPlugins = (
  client: OpenCodeClient,
  directory: string,
  fail: "never" | "any" = "never",
  timeout: Duration.Input = "5 seconds",
) =>
  Effect.tryPromise({
    try: (signal) => requireConfig(client, directory, signal, fail),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.andThen(waitForPluginActivation(client, directory, timeout)),
    Effect.flatMap((status) =>
      status === "timed-out"
        ? Effect.fail(
            new PluginsNotLoadedError({ directory, timeout: Duration.format(Duration.fromInputUnsafe(timeout)) }),
          )
        : Effect.void,
    ),
  )

export const waitForPluginActivation = (
  client: OpenCodeClient,
  directory?: string,
  timeout: Duration.Input = "5 seconds",
) =>
  Effect.tryPromise((signal) => client.plugin.list(directory ? { location: { directory } } : {}, { signal })).pipe(
    Effect.repeat({
      until: (plugins) => plugins.data.length > 0,
      schedule: Schedule.spaced("25 millis"),
    }),
    Effect.as("ready" as const),
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed("timed-out" as const) }),
    Effect.orElseSucceed(() => "unavailable" as const),
  )

// For commands that print a catalog for scripts: report the timeout on stderr and exit non-zero instead of printing.
export const reportPluginsNotLoaded = (error: PluginsNotLoadedError) =>
  Effect.sync(() => {
    process.stderr.write(error.message + EOL)
    process.exitCode = 1
  })
