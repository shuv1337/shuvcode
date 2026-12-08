import { Effect, Option } from "effect"
import { Flag, GlobalFlag } from "effect/cli"
import { inferServerURL } from "./service-urls"

export const StandaloneSetting = GlobalFlag.Setting("standalone")({
  flag: Flag.Boolean("standalone").pipe(
    Flag.withDescription(
      "Run client commands with a private server; unsupported by service, pair, acp, serve, mcp add, and plugin add/update/remove",
    ),
    Flag.optional,
  ),
})

export const ServerSetting = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withDescription(
      "Connect client commands to a server URL; unsupported by service, pair, acp, serve, mcp add, and plugin add/update/remove",
    ),
    Flag.mapTryCatch(inferServerURL, () => "Expected an http(s) server URL or a host such as example.com"),
    Flag.optional,
  ),
})

export const read = Effect.fn("cli.server-flags.read")(function* () {
  const standaloneSetting = yield* Effect.serviceOption(StandaloneSetting)
  const serverSetting = yield* Effect.serviceOption(ServerSetting)
  return {
    standalone: Option.getOrElse(Option.flatten(standaloneSetting), () => false),
    server: Option.getOrUndefined(Option.flatMap(serverSetting, (value) => value)),
  }
})

export const reject = Effect.fn("cli.server-flags.reject")(function* (command: string) {
  const standalone = yield* Effect.serviceOption(StandaloneSetting)
  const server = yield* Effect.serviceOption(ServerSetting)
  if (Option.isNone(Option.flatten(standalone)) && Option.isNone(Option.flatten(server))) return
  return yield* Effect.fail(
    new Error(`${command} does not support --server or --standalone; use a client command instead`),
  )
})

export * as ServerFlags from "./server-flags"
