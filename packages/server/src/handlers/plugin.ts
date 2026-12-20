import { Plugin } from "@opencode/core/plugin"
import { PluginUpdate } from "@opencode/core/plugin/update"
import { InvalidRequestError, PluginNotFoundError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Cause, Effect, Exit } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { redactPluginInfo, redactPluginText, resolvePluginTarget } from "../redact"

export const PluginHandler = HttpApiBuilder.group(Api, "server.plugin", (handlers) =>
  handlers
    .handle("plugin.list", () =>
      Effect.gen(function* () {
        return yield* response(
          Plugin.Service.use((plugin) => plugin.list()).pipe(Effect.map((plugins) => plugins.map(redactPluginInfo))),
        )
      }),
    )
    .handle("plugin.gui", (ctx) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const bundle = yield* plugins.gui(ctx.query.id, {
          includeFiles: ctx.query.include === "files",
          revision: ctx.query.revision,
        })
        if (!bundle)
          return yield* new PluginNotFoundError({
            pluginID: ctx.query.id,
            message: `No active plugin with a ./gui-experimental manifest: ${ctx.query.id}`,
          })
        return yield* response(Effect.succeed(bundle))
      }),
    )
    .handle("plugin.check", (ctx) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const inventory = yield* plugins.list()
        const packages = packageTargets(inventory)
        const targets =
          ctx.payload.target === undefined ? packages : [yield* resolve(packages, ctx.payload.target, "target")]
        const updates = yield* PluginUpdate.Service
        const outdated = new Map(
          yield* Effect.forEach(
            targets,
            (target) => updates.check(target, { refresh: true }).pipe(Effect.map((value) => [target, value] as const)),
            { concurrency: "unbounded" },
          ),
        )
        return yield* response(
          Effect.succeed(
            inventory.map((plugin) => {
              if (plugin.source.type !== "package" || !outdated.has(plugin.source.target))
                return redactPluginInfo(plugin)
              return redactPluginInfo({
                ...plugin,
                source: {
                  type: "package" as const,
                  target: plugin.source.target,
                  ...(plugin.source.version ? { version: plugin.source.version } : {}),
                  ...(outdated.get(plugin.source.target) ? { outdated: true as const } : {}),
                  ...(plugin.source.updating ? { updating: true as const } : {}),
                },
              })
            }),
          ),
        )
      }),
    )
    .handle("plugin.update", (ctx) =>
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const packages = packageTargets(yield* plugins.list())
        const targets = yield* Effect.forEach(ctx.payload.targets, (target) => resolve(packages, target, "targets"))
        const updates = yield* PluginUpdate.Service
        // Let every update run to completion instead of interrupting the rest on the first failure.
        const failures = yield* Effect.forEach(
          targets,
          (target) =>
            updates.update(target).pipe(
              Effect.exit,
              Effect.map((exit) =>
                Exit.isFailure(exit)
                  ? [redactPluginText(`${target}: ${Cause.pretty(exit.cause)}`, { type: "package", target })]
                  : [],
              ),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((results) => results.flat()))
        if (failures.length)
          return yield* new ServiceUnavailableError({
            message: `Failed to update plugin packages: ${failures.join("; ")}`,
            service: "plugin",
          })
      }),
    ),
)

function packageTargets(inventory: readonly Plugin.Info[]) {
  return [...new Set(inventory.flatMap((plugin) => (plugin.source.type === "package" ? [plugin.source.target] : [])))]
}

// Clients name a plugin by the redacted target they listed; the credential-bearing target never leaves the server, and
// errors don't echo the input, which may be a stale target with credentials.
function resolve(targets: readonly string[], input: string, field: "target" | "targets") {
  const resolved = resolvePluginTarget(targets, input)
  if (resolved.type === "found") return Effect.succeed(resolved.target)
  return Effect.fail(
    new InvalidRequestError({
      message:
        resolved.type === "ambiguous"
          ? "Plugin package matches more than one package in the current server inventory"
          : "Plugin package is not in the current server inventory",
      field,
    }),
  )
}
