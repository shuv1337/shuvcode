import { Effect } from "effect"
import { HttpServer } from "effect/http"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { ServerProcess } from "../../src/process"

export const startServer = Effect.fnUntraced(function* (directory: string) {
  const temporary = yield* tmpdirScoped()
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    app: { version: "test-version" },
    database: { path: ":memory:" },
    config: { directory },
    fs: { filewatcher: false, tmp: temporary.path },
    models: { fetch: false },
  })
  return {
    base: HttpServer.formatAddress(server.address),
    headers: { authorization: `Basic ${btoa("opencode:secret")}` },
  }
})
