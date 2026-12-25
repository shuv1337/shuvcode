import path from "node:path"
import { describe, expect, test } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Mcp } from "@opencode/schema/mcp"
import { McpLaunch } from "@opencode/core/mcp/launch"
import type { McpTarget } from "@opencode/core/mcp/target"
import { McpStdio } from "@opencode/core/mcp/stdio"
import { Global } from "@opencode/util/global"
import { REDACTED } from "@opencode/util/redact"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { remote, world } from "./harness"

const it = testEffect(Layer.empty)

const local = (fields: Partial<ConfigMCP.Local> = {}) =>
  new ConfigMCP.Local({
    type: "local",
    command: ["node", "server.js"],
    disabled: true,
    ...fields,
  })

describe("MCP effective launch summary and matching", () => {
  it.live("exposes strictly non-secret local launch summary without argument or env values", () =>
    Effect.gen(function* () {
      const absolute = path.resolve(path.sep, "opt", "mcp-server")
      const pemExecutable = [
        "-----BEGIN",
        "PRIVATE",
        "KEY-----\nMIIEowIBAAKCAQEAsecretkeymaterial\n-----END",
        "PRIVATE",
        "KEY-----",
      ].join(" ")
      const place = yield* (yield* world).open({
        servers: {
          unset: local({
            command: ["node", "server.js", "--profile", "canary-profile-value", "--token", "cli-arg-secret"],
            environment: { Z_TOKEN: "z-env-secret", A_KEY: "a-env-secret" },
          }),
          relative: local({
            command: ["bun", "run", "mcp.ts"],
            cwd: "./packages/mcp",
          }),
          tilde: local({
            command: ["python", "-m", "mcp_srv"],
            cwd: "~/mcp-tools",
          }),
          abs: local({
            command: ["mcp-bin"],
            cwd: absolute,
          }),
          credcmd: local({
            command: ["https://user:cmd-pass-secret@example.com/bin", "--secret=arg-secret"],
          }),
          pemcmd: local({
            command: [pemExecutable, "--flag"],
          }),
        },
      })

      const servers = yield* place.mcp.servers()
      const encoded = JSON.stringify(Schema.encodeSync(Schema.Array(Mcp.Server))(servers))
      for (const forbidden of [
        "server.js",
        "--profile",
        "canary-profile-value",
        "--token",
        "cli-arg-secret",
        "z-env-secret",
        "a-env-secret",
        "cmd-pass-secret",
        "arg-secret",
        "MIIEowIBAAKCAQEAsecretkeymaterial",
        "mcp.ts",
      ])
        expect(encoded).not.toContain(forbidden)

      const byName = new Map(servers.map((server) => [server.name, server]))
      expect(byName.get("unset")?.launch).toEqual({
        type: "local",
        command: "node",
        argCount: 5,
        cwd: McpStdio.resolveCwd(place.directory, undefined),
        envKeys: ["A_KEY", "Z_TOKEN"],
      })
      expect(byName.get("relative")?.launch).toEqual({
        type: "local",
        command: "bun",
        argCount: 2,
        cwd: McpStdio.resolveCwd(place.directory, "./packages/mcp"),
        envKeys: [],
      })
      expect(byName.get("tilde")?.launch).toEqual({
        type: "local",
        command: "python",
        argCount: 2,
        cwd: path.join(Global.Path.home, "mcp-tools"),
        envKeys: [],
      })
      expect(byName.get("abs")?.launch).toEqual({
        type: "local",
        command: "mcp-bin",
        argCount: 0,
        cwd: McpStdio.resolveCwd(place.directory, absolute),
        envKeys: [],
      })
      expect(byName.get("credcmd")?.launch).toMatchObject({
        type: "local",
        command: REDACTED,
        argCount: 1,
      })
      expect(byName.get("pemcmd")?.launch).toMatchObject({
        type: "local",
        command: REDACTED,
        argCount: 1,
      })
    }),
  )

  it.live("exposes remote origin only without path tokens, credentials, query, header, or OAuth secrets", () =>
    Effect.gen(function* () {
      const pathToken = ["sk", "live", "secret", "123"].join("-")
      const place = yield* (yield* world).open({
        servers: {
          oauth: remote(
            `https://alice:url-pass-secret@mcp.example.com:443/${pathToken}/mcp?z=query-z-secret&api_key=query-key-secret&z=dup#frag-secret`,
            {
              disabled: true,
              headers: {
                "X-Team": "header-team-secret",
                "x-team": "header-team-dup",
                Authorization: "Bearer header-auth-secret",
              },
              oauth: { client_id: "cid", client_secret: "oauth-client-secret" },
            },
          ),
          sso: remote("https://sso.example.com:8443/v2/mcp", {
            disabled: true,
            identity: "acme-oidc",
          }),
          opaque: remote("custom:opaque-secret-token", {
            disabled: true,
          }),
        },
      })

      const servers = yield* place.mcp.servers()
      const encoded = JSON.stringify(Schema.encodeSync(Schema.Array(Mcp.Server))(servers))
      for (const secret of [
        pathToken,
        "alice",
        "url-pass-secret",
        "query-z-secret",
        "query-key-secret",
        "frag-secret",
        "header-team-secret",
        "header-team-dup",
        "header-auth-secret",
        "oauth-client-secret",
        "opaque-secret-token",
      ])
        expect(encoded).not.toContain(secret)

      const byName = new Map(servers.map((server) => [server.name, server]))
      expect(byName.get("oauth")?.launch).toEqual({
        type: "remote",
        origin: "https://mcp.example.com",
        queryKeys: ["api_key", "z"],
        headerKeys: ["authorization", "x-team"],
      })
      expect(byName.get("sso")?.launch).toEqual({
        type: "remote",
        origin: "https://sso.example.com:8443",
        queryKeys: [],
        headerKeys: [],
        identity: "acme-oidc",
      })
      // Non-hierarchical URLs without an origin omit launch.
      expect(byName.get("opaque")?.launch).toBeUndefined()
    }),
  )

  it.live("compares local server launch configurations exactly without leaking secrets", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          work: local({
            command: ["node", "cli.js", "--profile", "work"],
            cwd: "./sub",
            environment: { B: "two", A: "one" },
            codemode: false,
            pool: true,
            protocol: "legacy",
            timeout: { startup: 5000, catalog: 4000, execution: 3000 },
          }),
          plain: local({
            command: ["node", "cli.js"],
          }),
        },
      })

      // Identical launch with resolved cwd, reordered env keys, and omitted non-launch metadata matches.
      expect(
        yield* place.mcp.matches(
          "work",
          new ConfigMCP.Local({
            type: "local",
            command: ["node", "cli.js", "--profile", "work"],
            cwd: path.resolve(place.directory, "sub"),
            environment: { A: "one", B: "two" },
          }),
        ),
      ).toBe(true)

      // Unset cwd matches explicit location.directory and "." ; undefined environment matches {}.
      expect(
        yield* place.mcp.matches(
          "plain",
          new ConfigMCP.Local({
            type: "local",
            command: ["node", "cli.js"],
            cwd: ".",
            environment: {},
          }),
        ),
      ).toBe(true)

      // Different arg value, arg order, command, env value, or cwd must not match.
      expect(
        yield* place.mcp.matches(
          "work",
          local({
            command: ["node", "cli.js", "--profile", "personal"],
            cwd: "./sub",
            environment: { A: "one", B: "two" },
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "work",
          local({
            command: ["node", "--profile", "work", "cli.js"],
            cwd: "./sub",
            environment: { A: "one", B: "two" },
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "work",
          local({
            command: ["bun", "cli.js", "--profile", "work"],
            cwd: "./sub",
            environment: { A: "one", B: "two" },
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "work",
          local({
            command: ["node", "cli.js", "--profile", "work"],
            cwd: "./sub",
            environment: { A: "one", B: "different" },
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "work",
          local({
            command: ["node", "cli.js", "--profile", "work"],
            cwd: "./other",
            environment: { A: "one", B: "two" },
          }),
        ),
      ).toBe(false)
      // Cross-type must not match.
      expect(yield* place.mcp.matches("work", remote("https://mcp.example.com/mcp"))).toBe(false)
    }),
  )

  it.live("compares remote server launch configurations exactly across query, headers, userinfo, oauth, and identity", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          api: remote("https://alice:pw1@mcp.example.com:443/mcp?profile=work&token=tok1", {
            disabled: true,
            headers: { "X-B": "b", "X-A": "a" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
            codemode: false,
            pool: false,
            protocol: "legacy",
            timeout: { startup: 2000 },
          }),
          open: new ConfigMCP.Remote({
            type: "remote",
            url: "https://open.example.com/mcp",
            disabled: true,
          }),
        },
      })

      // Same effective launch with normalized port, case-variant/reordered headers, and omitted non-launch metadata matches.
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "x-a": "a", "x-b": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(true)

      // Different pathname on the same origin must not match even though GET /api/mcp emits origin only.
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp/other?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)

      // Case-insensitive header name with different value must not match.
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "x-a": "a", "x-b": "different" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)

      // Undefined headers/oauth match empty {} objects, while oauth: false is distinct.
      expect(
        yield* place.mcp.matches(
          "open",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://open.example.com/mcp",
            headers: {},
            oauth: {},
          }),
        ),
      ).toBe(true)
      expect(
        yield* place.mcp.matches(
          "open",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://open.example.com/mcp",
            oauth: false,
          }),
        ),
      ).toBe(false)

      // Different query value, header value, userinfo, oauth client_id/client_secret, or identity must not match.
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=personal&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "changed" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw2@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-2", client_secret: "sec-1", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-2", scope: "read" },
            identity: "acme",
          }),
        ),
      ).toBe(false)
      expect(
        yield* place.mcp.matches(
          "api",
          new ConfigMCP.Remote({
            type: "remote",
            url: "https://alice:pw1@mcp.example.com/mcp?profile=work&token=tok1",
            headers: { "X-A": "a", "X-B": "b" },
            oauth: { client_id: "cid-1", client_secret: "sec-1", scope: "read" },
            identity: "other",
          }),
        ),
      ).toBe(false)
    }),
  )

  it.live("reflects runtime mcp.add overrides and mcp.remove immediately in both servers() and matches()", () =>
    Effect.gen(function* () {
      const workConfig = local({
        command: ["node", "cli.js", "--profile", "work"],
        cwd: "./work",
        environment: { WORK_KEY: "work-secret" },
      })
      const personalConfig = local({
        command: ["node", "cli.js", "--profile", "personal"],
        cwd: "./personal",
        environment: { PERSONAL_KEY: "personal-secret" },
      })
      const remoteConfig = remote("https://runtime.example.com/mcp?env=prod", {
        disabled: true,
        headers: { "X-Api-Key": "runtime-header-secret" },
      })

      const place = yield* (yield* world).open({ servers: { tool: workConfig } })

      const initial = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(initial?.launch).toEqual({
        type: "local",
        command: "node",
        argCount: 3,
        cwd: McpStdio.resolveCwd(place.directory, "./work"),
        envKeys: ["WORK_KEY"],
      })
      expect(yield* place.mcp.matches("tool", workConfig)).toBe(true)
      expect(yield* place.mcp.matches("tool", personalConfig)).toBe(false)

      yield* place.mcp.add("tool", personalConfig)
      const replacedLocal = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(replacedLocal?.launch).toEqual({
        type: "local",
        command: "node",
        argCount: 3,
        cwd: McpStdio.resolveCwd(place.directory, "./personal"),
        envKeys: ["PERSONAL_KEY"],
      })
      expect(yield* place.mcp.matches("tool", workConfig)).toBe(false)
      expect(yield* place.mcp.matches("tool", personalConfig)).toBe(true)

      yield* place.mcp.add("tool", remoteConfig)
      const replacedRemote = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(replacedRemote?.launch).toEqual({
        type: "remote",
        origin: "https://runtime.example.com",
        queryKeys: ["env"],
        headerKeys: ["x-api-key"],
      })
      expect(yield* place.mcp.matches("tool", personalConfig)).toBe(false)
      expect(yield* place.mcp.matches("tool", remoteConfig)).toBe(true)

      yield* place.mcp.remove("tool")
      expect(yield* place.mcp.servers()).toEqual([])
      expect(yield* place.mcp.matches("tool", remoteConfig)).toBe(false)
    }),
  )

  it.live("omits launch and returns false from matches for invalid or unknown server configurations", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          empty: local({ command: [], disabled: false }),
          badurl: remote("not a valid url", { disabled: false }),
          valid: local({ command: ["node", "ok.js"] }),
        },
      })
      yield* place.settled("empty")
      yield* place.settled("badurl")

      const servers = yield* place.mcp.servers()
      const encoded = Schema.encodeSync(Schema.Array(Mcp.Server))(servers)
      for (const name of ["empty", "badurl"]) {
        const item = encoded.find((entry) => entry.name === name)
        expect(item?.status.status).toBe("failed")
        expect(item && "launch" in item).toBe(false)
      }

      expect(yield* place.mcp.matches("empty", local({ command: [] }))).toBe(false)
      expect(yield* place.mcp.matches("badurl", remote("not a valid url"))).toBe(false)
      expect(yield* place.mcp.matches("valid", local({ command: [] }))).toBe(false)
      expect(yield* place.mcp.matches("unknown", local({ command: ["node", "ok.js"] }))).toBe(false)
    }),
  )

  test("distinguishes __proto__ and constructor header values in McpLaunch.matches", () => {
    const target = (headers: Record<string, string>): McpTarget.Remote => ({ type: "remote", config: remote("https://mcp.example.com/mcp", { headers }), url: new URL("https://mcp.example.com/mcp"), redirect: undefined, metadata: undefined })
    const protoA = target(JSON.parse('{"__proto__":"a"}'))
    expect([McpLaunch.matches(protoA, target(JSON.parse('{"__proto__":"a"}')), "/"), McpLaunch.matches(protoA, target(JSON.parse('{"__proto__":"b"}')), "/"), McpLaunch.matches(protoA, target({}), "/")]).toEqual([true, false, false])
    expect([McpLaunch.matches(target({ constructor: "a" }), target({ constructor: "a" }), "/"), McpLaunch.matches(target({ constructor: "a" }), target({ constructor: "b" }), "/"), McpLaunch.matches(target({ constructor: "a" }), target({}), "/")]).toEqual([true, false, false])
  })
})
