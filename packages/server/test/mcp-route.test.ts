import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Config } from "@opencode/schema/config"
import { Mcp } from "@opencode/schema/mcp"
import { Effect, Schema } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"
import { startServer } from "./fixture/server"

it.live("routes MCP server names longer than 100 characters to their handler (#53401)", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-mcp-route-")
    const server = yield* startServer(tmp.path)
    const name = `t3-code-${"a".repeat(150)}`
    const url = new URL(`/api/experimental/mcp/${name}`, server.base)
    url.searchParams.set("location[directory]", tmp.path)

    const response = yield* Effect.promise(() => fetch(url, { method: "DELETE", headers: server.headers }))

    expect(response.status).toBe(404)
    expect(yield* Effect.promise(() => response.text())).toContain(name)
  }),
)

it.live("refuses an MCP App's call of a tool its server does not offer it", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-mcp-app-route-")
    const server = yield* startServer(tmp.path)
    const url = new URL("/api/experimental/mcp/charts/app/call", server.base)
    url.searchParams.set("location[directory]", tmp.path)

    const response = yield* Effect.promise(() =>
      fetch(url, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ sessionID: "ses_app", name: "refresh" }),
      }),
    )

    expect(response.status).toBe(403)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "ForbiddenError" })
  }),
)

it.live("returns non-secret launch summaries on GET /api/mcp and supports exact comparison via matches", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-mcp-launch-route-")
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const configPath = path.join(project, "opencode.json")
    yield* Effect.promise(() =>
      Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]),
    )
    const pathToken = ["sk", "live", "secret", "123"].join("-")
    yield* Effect.promise(() =>
      fs.writeFile(
        configPath,
        JSON.stringify({
          mcp: {
            servers: {
              local: {
                type: "local",
                command: ["node", "server.js", "--profile", "profile-alpha"],
                cwd: "./subdir",
                environment: { SECRET_TOKEN: "env-super-secret", NODE_ENV: "prod" },
                disabled: true,
              },
              remote: {
                type: "remote",
                url: `https://alice:url-pass-secret@mcp.example.com/${pathToken}/mcp?token=query-super-secret&profile=work#frag-secret`,
                headers: { Authorization: "Bearer header-super-secret", "X-Team": "team-secret" },
                oauth: { client_id: "cid", client_secret: "oauth-super-secret" },
                disabled: true,
              },
              invalid: {
                type: "local",
                command: [],
              },
            },
          },
        }),
      ),
    )

    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: global },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    yield* withEnv({ OPENCODE_CONFIG_DIR: undefined }, () => server.pluginsLoaded(project))

    const mcpUrl = (suffix = "") => {
      const url = new URL(suffix ? `/api/experimental/mcp/${suffix}` : "/api/mcp", "http://opencode.local")
      url.searchParams.set("location[directory]", project)
      return url
    }
    const listMcp = () =>
      Effect.promise(async () => {
        const res = await server.fetch(mcpUrl())
        const text = await res.text()
        return {
          status: res.status,
          text,
          data: Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Array(Mcp.Server) }))(JSON.parse(text)).data,
        }
      })
    const matchesMcp = (name: string, config: Record<string, unknown>) =>
      Effect.promise(async () => {
        const res = await server.fetch(mcpUrl(`${name}/matches`), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ config }),
        })
        const body = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.Struct({ matches: Schema.Boolean }) }))(
          await res.json(),
        )
        return { status: res.status, matches: body.data.matches }
      })

    const initial = yield* listMcp()
    expect(initial.status).toBe(200)
    for (const forbidden of [
      "server.js",
      "--profile",
      "profile-alpha",
      pathToken,
      "env-super-secret",
      "alice",
      "url-pass-secret",
      "query-super-secret",
      "frag-secret",
      "header-super-secret",
      "team-secret",
      "oauth-super-secret",
    ])
      expect(initial.text).not.toContain(forbidden)

    const initialByName = new Map(initial.data.map((item) => [item.name, item]))
    expect(initialByName.get("local")?.launch).toEqual({
      type: "local",
      command: "node",
      argCount: 3,
      cwd: path.resolve(project, "./subdir"),
      envKeys: ["NODE_ENV", "SECRET_TOKEN"],
    })
    expect(initialByName.get("remote")?.launch).toEqual({
      type: "remote",
      origin: "https://mcp.example.com",
      queryKeys: ["profile", "token"],
      headerKeys: ["authorization", "x-team"],
    })
    expect(initialByName.get("invalid")?.launch).toBeUndefined()
    const rawInvalid = (JSON.parse(initial.text) as { data: Array<Record<string, unknown>> }).data.find(
      (item) => item["name"] === "invalid",
    )
    expect(rawInvalid && "launch" in rawInvalid).toBe(false)

    // Daemon-side exact matching compares unredacted args/env/query/headers/oauth/userinfo without exposing them.
    const workCandidate = {
      type: "local",
      command: ["node", "server.js", "--profile", "profile-alpha"],
      cwd: path.resolve(project, "subdir"),
      environment: { NODE_ENV: "prod", SECRET_TOKEN: "env-super-secret" },
    }
    expect(yield* matchesMcp("local", workCandidate)).toEqual({ status: 200, matches: true })
    expect(
      yield* matchesMcp("local", {
        ...workCandidate,
        command: ["node", "server.js", "--profile", "personal"],
      }),
    ).toEqual({ status: 200, matches: false })
    expect(
      yield* matchesMcp("local", {
        ...workCandidate,
        environment: { NODE_ENV: "prod", SECRET_TOKEN: "wrong-secret" },
      }),
    ).toEqual({ status: 200, matches: false })

    const remoteCandidate = {
      type: "remote",
      url: `https://alice:url-pass-secret@mcp.example.com/${pathToken}/mcp?token=query-super-secret&profile=work#frag-secret`,
      headers: { "x-team": "team-secret", authorization: "Bearer header-super-secret" },
      oauth: { client_id: "cid", client_secret: "oauth-super-secret" },
    }
    expect(yield* matchesMcp("remote", remoteCandidate)).toEqual({ status: 200, matches: true })
    expect(
      yield* matchesMcp("remote", {
        ...remoteCandidate,
        url: "https://alice:url-pass-secret@mcp.example.com/different-path/mcp?token=query-super-secret&profile=work#frag-secret",
      }),
    ).toEqual({ status: 200, matches: false })
    expect(
      yield* matchesMcp("remote", {
        ...remoteCandidate,
        url: `https://alice:url-pass-secret@mcp.example.com/${pathToken}/mcp?token=query-super-secret&profile=personal#frag-secret`,
      }),
    ).toEqual({ status: 200, matches: false })
    expect(
      yield* matchesMcp("remote", {
        ...remoteCandidate,
        headers: { "x-team": "different-team-secret", authorization: "Bearer header-super-secret" },
      }),
    ).toEqual({ status: 200, matches: false })
    expect(
      yield* matchesMcp("remote", {
        ...remoteCandidate,
        oauth: { client_id: "cid", client_secret: "wrong-oauth-secret" },
      }),
    ).toEqual({ status: 200, matches: false })
    expect(yield* matchesMcp("invalid", { type: "local", command: [] })).toEqual({ status: 200, matches: false })
    expect(yield* matchesMcp("missing", workCandidate)).toEqual({ status: 200, matches: false })

    // Replace configured local server at runtime via PUT /api/experimental/mcp/:server.
    const personalRuntime = {
      type: "local",
      command: ["node", "server.js", "--profile", "personal", "--api-key=cli-super-secret"],
      cwd: "./runtime-dir",
      environment: { RUNTIME_KEY: "runtime-env-secret" },
    }
    const putLocal = yield* Effect.promise(() =>
      server.fetch(mcpUrl("local"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { ...personalRuntime, disabled: true } }),
      }),
    )
    expect(putLocal.status).toBe(204)

    const afterLocal = yield* listMcp()
    expect(afterLocal.status).toBe(200)
    for (const forbidden of ["personal", "--api-key", "cli-super-secret", "runtime-env-secret"])
      expect(afterLocal.text).not.toContain(forbidden)
    expect(afterLocal.data.find((item) => item.name === "local")?.launch).toEqual({
      type: "local",
      command: "node",
      argCount: 4,
      cwd: path.resolve(project, "./runtime-dir"),
      envKeys: ["RUNTIME_KEY"],
    })
    expect(yield* matchesMcp("local", workCandidate)).toEqual({ status: 200, matches: false })
    expect(yield* matchesMcp("local", personalRuntime)).toEqual({ status: 200, matches: true })

    // /api/config still shows the original configured entry while /api/mcp and matches reflect the runtime override.
    const configUrl = new URL("/api/config", "http://opencode.local")
    configUrl.searchParams.set("location[directory]", project)
    const configRes = yield* Effect.promise(() => server.fetch(configUrl))
    expect(configRes.status).toBe(200)
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(yield* Effect.promise(() => configRes.json()))
    const doc = entries.find(
      (entry): entry is Config.Document => entry.type === "document" && entry.path === configPath,
    )
    expect(doc?.info.mcp?.servers?.["local"]).toMatchObject({
      type: "local",
      cwd: "./subdir",
    })

    // Replace local with remote at runtime.
    const remoteRuntime = {
      type: "remote",
      url: "https://runtime.example.com/mcp?profile=personal&token=runtime-query-secret",
      headers: { "X-Runtime": "runtime-header-secret" },
      identity: "personal-sso",
    }
    const putRemote = yield* Effect.promise(() =>
      server.fetch(mcpUrl("local"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { ...remoteRuntime, disabled: true } }),
      }),
    )
    expect(putRemote.status).toBe(204)

    const afterRemote = yield* listMcp()
    expect(afterRemote.text).not.toContain("runtime-query-secret")
    expect(afterRemote.text).not.toContain("runtime-header-secret")
    expect(afterRemote.data.find((item) => item.name === "local")?.launch).toEqual({
      type: "remote",
      origin: "https://runtime.example.com",
      queryKeys: ["profile", "token"],
      headerKeys: ["x-runtime"],
      identity: "personal-sso",
    })
    expect(yield* matchesMcp("local", personalRuntime)).toEqual({ status: 200, matches: false })
    expect(yield* matchesMcp("local", remoteRuntime)).toEqual({ status: 200, matches: true })

    // Remove the server and verify it disappears from GET /api/mcp and matches returns false.
    const del = yield* Effect.promise(() => server.fetch(mcpUrl("local"), { method: "DELETE" }))
    expect(del.status).toBe(204)
    const afterRemove = yield* listMcp()
    expect(afterRemove.data.map((item) => item.name)).toEqual(["invalid", "remote"])
    expect(yield* matchesMcp("local", remoteRuntime)).toEqual({ status: 200, matches: false })
  }),
)
