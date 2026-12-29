import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { noToolCalls } from "../../core/test/lib/tool"
import { Option } from "effect"
import type { HttpServerRequest } from "effect/http"
import { authorizedRequest } from "../src/middleware/authorization"
import { createRoutes } from "../src/routes"

const startApp = (root: string) =>
  Effect.gen(function* () {
    const app = yield* Layer.build(
      createRoutes({
        app: { version: "test-version" },
        database: { path: ":memory:" },
        config: { project: false, directory: root },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "secret",
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    const locations = Context.get(app, LocationServiceMap.Service)
    const headers = {
      "content-type": "application/json",
      authorization: `Basic ${btoa("opencode:secret")}`,
    }
    const http = (input: string, init?: RequestInit) => Effect.promise(() => handler(new Request(input, init)))
    const createSession = Effect.fnUntraced(function* (body: Record<string, unknown>) {
      const response = yield* http("http://opencode.local/api/session", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(200)
      const decoded = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
        yield* Effect.promise(() => response.json()),
      )
      return decoded.data
    })
    const provideLocation = (directory: string) =>
      locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))
    const activatePlugins = (directory: string) =>
      Plugin.awaitActivation.pipe(Effect.provide(provideLocation(directory)))
    const runCode = (input: { code: string; sessionID: Session.ID; agent: Agent.ID; directory: string }) =>
      Effect.gen(function* () {
        const permission = yield* Permission.Service
        const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
          Context.add(Location.Service, yield* Location.Service),
        )
        return yield* CodeModeTool.create({
          inventory: { tools: new Map() },
          mode: CodeModeTool.plain,
          executeTool: () => Effect.die("The program calls no tools."),
          permission,
          api,
        }).execute(
          { code: input.code },
          {
            sessionID: input.sessionID,
            agent: input.agent,
            messageID: SessionMessage.ID.create(),
            id: Tool.CallID.make("call_opencode_api"),
            progress: () => Effect.void,
            tool: noToolCalls,
          },
        )
      }).pipe(Effect.provide(provideLocation(input.directory)))
    const addMessage = (sessionID: Session.ID) =>
      Effect.gen(function* () {
        const sessions = Context.get(app, Session.Service)
        const database = Context.get(app, Database.Service)
        const bus = Context.get(app, Bus.Service)
        const inbox = yield* SessionInbox.make().pipe(
          Effect.provideService(Database.Service, database),
          Effect.provideService(Bus.Service, bus),
        )
        yield* sessions.prompt({ sessionID, text: "history", resume: false })
        yield* SessionInbox.promote(database.db, bus, sessionID, "steer").pipe(
          Effect.provideService(SessionInbox.Service, inbox),
        )
      })
    return {
      app,
      handler,
      locations,
      headers,
      http,
      createSession,
      provideLocation,
      activatePlugins,
      runCode,
      addMessage,
    }
  })

it.live("sends Code Mode opencode:// requests to the server's own router with the server's credential", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-api-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const app = yield* Layer.build(
      createRoutes({
        app: { version: "test-version" },
        database: { path: ":memory:" },
        config: { project: false, directory: root.path },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "secret",
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    expect((yield* Effect.promise(() => handler(new Request("http://opencode.local/api/info")))).status).toBe(401)

    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:secret")}` },
          // opencode:// asks under opencode_api, so the session allows it without a prompt.
          body: JSON.stringify({
            location: { directory },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }),
        }),
      ).then((response) => response.json()),
    )
    const parent = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(created).data
    const locations = Context.get(app, LocationServiceMap.Service)
    const result = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
        Context.add(Location.Service, yield* Location.Service),
      )
      return yield* CodeModeTool.create({
        inventory: { tools: new Map() },
        mode: CodeModeTool.plain,
        executeTool: () => Effect.die("The program calls no tools."),
        permission,
        api,
      }).execute(
        {
          code: `const info = await (await fetch("opencode:///api/info")).json()
            const location = await (await fetch("opencode:///api/location")).json()
            const child = await (await fetch("opencode:///api/session", {
              method: "POST",
              body: JSON.stringify({ title: "child", parentID: sessionID }),
            })).json()
            return [info.version, location.directory, child.data.title, child.data.parentID]`,
        },
        {
          sessionID: parent.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_opencode_api"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
      )
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))

    expect(result.output.error, result.output.output).toBeUndefined()
    expect(JSON.parse(result.output.output)).toEqual(["test-version", directory, "child", parent.id])

    // The router-level gate blocks disallowed routes and normalization bypasses for internal callers only.
    const internal = Context.get(app, CodeModeApi.Service)
    expect(CodeModeApi.allowsRoute("POST", "/api/experimental/session/:sessionID/prompt/:inboxID/fence")).toBe(true)
    const blocked = [
      ["POST", "/api/experimental/mcp/fixture/matches"],
      ["GET", "/api/credential"],
      ["POST", "/api/pair"],
      ["POST", "/api/experimental/generate"],
      ["GET", "/openapi.json"],
      ["GET", "/api/credential;foo"],
      ["GET", "/api//credential"],
      ["GET", "/api/credential/"],
      ["GET", "/api/CREDENTIAL"],
      ["GET", "/api/%63redential"],
      ["HEAD", "/api/credential"],
      ["HEAD", "/api/info"],
      ["GET", "/api/SESSION"],
      ["GET", "/api/session/ACTIVE"],
      ["GET", "/api/vcs/STATUS"],
    ] as const
    for (const [method, target] of blocked) {
      const response = yield* internal.fetch(new Request(`http://opencode.local${target}`, { method }))
      expect(response.status, `${method} ${target}`).toBe(403)
    }
    expect((yield* internal.fetch(new Request("http://opencode.local/api/info", { method: "OPTIONS" }))).status).toBe(
      404,
    )
    expect((yield* internal.fetch(new Request(`http://opencode.local/api/session/${parent.id}`))).status).toBe(200)
    // `??auth_token=` is key `?auth_token` (matching URL.searchParams), so it must not override the injected credential.
    expect((yield* internal.fetch(new Request("http://opencode.local/api/info??auth_token=bad"))).status).toBe(200)
    expect(
      (yield* Effect.promise(() =>
        handler(new Request(`http://opencode.local/api/info??auth_token=${btoa("opencode:secret")}`)),
      )).status,
    ).toBe(401)
    // A `?auth_token=` inside a `#` fragment must not be parsed as a query parameter by direct callers.
    expect(
      yield* authorizedRequest(
        { url: `/api/info#?auth_token=${btoa("opencode:secret")}`, headers: {} } as HttpServerRequest.HttpServerRequest,
        { username: "opencode", password: Option.some("secret") },
      ),
    ).toBe(false)
    // A pre-aborted signal passed directly to CodeModeApi.Service.fetch rejects with AbortError instead of dispatching.
    const aborted = yield* internal
      .fetch(new Request("http://opencode.local/api/info", { signal: AbortSignal.abort() }))
      .pipe(Effect.exit)
    expect(aborted._tag).toBe("Failure")

    // External HTTP callers remain unrestricted.
    const authHeader = { authorization: `Basic ${btoa("opencode:secret")}` }
    expect(
      (yield* Effect.promise(() =>
        handler(new Request("http://opencode.local/api/credential", { headers: authHeader })),
      )).status,
    ).toBe(200)
    expect(
      (yield* Effect.promise(() => handler(new Request("http://opencode.local/api/INFO", { headers: authHeader }))))
        .status,
    ).toBe(200)
  }),
)

it.live("keeps opencode:// session creation and forks within the calling session's permissions", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-perms-")))
    const directory = path.join(root.path, "project")
    const other = path.join(root.path, "other")
    yield* Effect.promise(() => Promise.all([fs.mkdir(directory), fs.mkdir(other)]))
    const server = yield* startApp(root.path)
    const denied = [{ action: "shell", resource: "*", effect: "deny" as const }]
    const rootSession = yield* server.createSession({
      location: { directory },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    })
    const caller = yield* server.createSession({
      location: { directory },
      agent: "build",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }, ...denied],
    })
    yield* server.activatePlugins(directory)
    yield* server.addMessage(rootSession.id)
    yield* server.addMessage(caller.id)

    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("build"),
      directory,
      code: `
        const results = {}
        const create = async (name, init) => {
          try {
            const response = await fetch("opencode:///api/session", init)
            const json = await response.json()
            results[name] = response.ok ? json.data : { status: response.status, message: json.message }
          } catch (error) {
            results[name] = { error: error.message }
          }
        }
        await create("none", { method: "POST" })
        await create("empty", { method: "POST", body: "" })
        await create("null", { method: "POST", body: null })
        await create("blank", { method: "POST", body: "{}" })
        await create("plain", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({ title: "plain" }),
        })
        await create("cross", {
          method: "POST",
          body: JSON.stringify({ title: "cross", location: { directory: ${JSON.stringify(other)} } }),
        })
        await create("explicitParent", {
          method: "POST",
          body: JSON.stringify({ title: "explicit", parentID: sessionID }),
        })
        await create("spoofParent", {
          method: "POST",
          body: JSON.stringify({ title: "spoof", parentID: ${JSON.stringify(rootSession.id)} }),
        })
        await create("nullParent", { method: "POST", body: JSON.stringify({ parentID: null }) })
        await create("permissions", { method: "POST", body: JSON.stringify({ permissions: [] }) })
        await create("reuseRootID", {
          method: "POST",
          body: JSON.stringify({ id: ${JSON.stringify(rootSession.id)} }),
        })
        const forkRootResponse = await fetch(
          "opencode:///api/session/${rootSession.id}/fork",
          { method: "POST", body: "{}" },
        )
        const forkRootBody = await forkRootResponse.json()
        results.forkRoot = { status: forkRootResponse.status, message: forkRootBody.message }
        const forkOwnResponse = await fetch("opencode:///api/session/" + sessionID + "/fork", {
          method: "POST",
          body: "{}",
        })
        const forkOwnBody = await forkOwnResponse.json()
        results.forkOwn = forkOwnResponse.ok
          ? forkOwnBody.data
          : { status: forkOwnResponse.status, message: forkOwnBody.message }
        return results
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    type Created = {
      id?: string
      parentID?: string
      title?: string
      permissions?: ReadonlyArray<{ action: string; resource: string; effect: string }>
      location?: { directory: string }
      fork?: { sessionID: string }
      status?: number
      message?: string
      error?: string
    }
    const results = JSON.parse(result.output.output) as Record<string, Created>
    const accepted = ["none", "empty", "null", "blank", "plain", "cross", "explicitParent"]
    for (const name of accepted) {
      const created = results[name]!
      expect(created.id, name).toBeString()
      expect(created.parentID, name).toBe(caller.id)
      expect(created.location?.directory, name).toBe(directory)
      expect(created.permissions, name).toEqual(
        expect.arrayContaining([{ action: "shell", resource: "*", effect: "deny" }]),
      )
    }
    expect(results.plain?.title).toBe("plain")
    expect(results.cross?.title).toBe("cross")
    expect(results.explicitParent?.title).toBe("explicit")
    expect(results.spoofParent?.error).toContain("another parent")
    expect(results.nullParent?.error).toContain("another parent")
    expect(results.permissions?.error).toContain("cannot set session permissions")
    expect(results.reuseRootID?.status).toBe(400)
    expect(results.reuseRootID?.message).toContain("reuse an existing session")
    expect(results.forkRoot?.status).toBe(400)
    expect(results.forkRoot?.message).toContain("wider permissions")
    expect(results.forkOwn?.id).toBeString()
    expect(results.forkOwn?.fork?.sessionID).toBe(caller.id)
    expect(results.forkOwn?.permissions).toEqual(
      expect.arrayContaining([{ action: "shell", resource: "*", effect: "deny" }]),
    )

    const childID = Session.ID.make(results.blank!.id!)
    const permissions = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const source = {
        type: "tool" as const,
        messageID: SessionMessage.ID.create(),
        id: Tool.CallID.make("call_inherited_permission"),
      }
      const blocked = yield* permission
        .assert({
          sessionID: childID,
          agent: Agent.ID.make("build"),
          action: "shell",
          resources: ["echo denied"],
          source,
        })
        .pipe(Effect.flip)
      yield* permission.assert({
        sessionID: childID,
        agent: Agent.ID.make("build"),
        action: "opencode_api",
        resources: ["POST /api/session/{sessionID}/prompt"],
        source,
      })
      return blocked
    }).pipe(Effect.provide(server.provideLocation(directory)))
    expect(permissions).toMatchObject({ _tag: "Permission.BlockedError", permission: "shell" })
  }),
)

it.live("preserves agent restrictions when opencode:// switches a session's agent", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-agent-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const server = yield* startApp(root.path)
    yield* server.activatePlugins(directory)
    const caller = yield* server.createSession({
      location: { directory },
      agent: "plan",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
    })

    const result = yield* server.runCode({
      sessionID: caller.id,
      agent: Agent.ID.make("plan"),
      directory,
      code: `
        const response = await fetch("opencode:///api/session/" + sessionID + "/agent", {
          method: "POST",
          body: JSON.stringify({ agent: "build" }),
        })
        return { status: response.status }
      `,
    })
    expect(result.output.error, result.output.output).toBeUndefined()
    expect(JSON.parse(result.output.output)).toEqual({ status: 204 })

    const response = yield* server.http(`http://opencode.local/api/session/${caller.id}`, {
      headers: server.headers,
    })
    const after = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
      yield* Effect.promise(() => response.json()),
    ).data
    expect(after.agent).toBe(Agent.ID.make("build"))
    expect(after.permissions).toEqual(expect.arrayContaining([{ action: "edit", resource: "*", effect: "deny" }]))
    const blocked = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      return yield* permission
        .assert({
          sessionID: caller.id,
          agent: Agent.ID.make("build"),
          action: "edit",
          resources: [path.join(directory, "file.txt")],
          source: {
            type: "tool",
            messageID: SessionMessage.ID.create(),
            id: Tool.CallID.make("call_plan_edit"),
          },
        })
        .pipe(Effect.flip)
    }).pipe(Effect.provide(server.provideLocation(directory)))
    expect(blocked).toMatchObject({ _tag: "Permission.BlockedError", permission: "edit" })

    // External HTTP clients remain unrestricted and keep their exact permission ruleset.
    const external = yield* server.createSession({
      location: { directory },
      agent: "plan",
      permissions: [{ action: "opencode_api", resource: "*", effect: "allow" }],
    })
    const switched = yield* server.http(`http://opencode.local/api/session/${external.id}/agent`, {
      method: "POST",
      headers: server.headers,
      body: JSON.stringify({ agent: "build" }),
    })
    expect(switched.status).toBe(204)
    const externalResponse = yield* server.http(`http://opencode.local/api/session/${external.id}`, {
      headers: server.headers,
    })
    const externalAfter = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
      yield* Effect.promise(() => externalResponse.json()),
    ).data
    expect(externalAfter.agent).toBe(Agent.ID.make("build"))
    expect(externalAfter.permissions).toEqual([{ action: "opencode_api", resource: "*", effect: "allow" }])
  }),
)
