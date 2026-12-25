import path from "node:path"
import { describe, expect, test } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Mcp } from "@opencode/schema/mcp"
import { McpLaunch } from "@opencode/core/mcp/launch"
import { McpStdio } from "@opencode/core/mcp/stdio"
import { Global } from "@opencode/util/global"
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

describe("McpLaunch.sanitizeArgs", () => {
  test("keeps non-secret arguments readable verbatim", () => {
    const args = [
      "server.js",
      "--profile",
      "work",
      "--profile=personal",
      "--port",
      "8080",
      "-h",
      "--no-token",
      "--profile",
      "kept",
      "--max-tokens",
      "4096",
      "--max-token=4096",
      "--timeout",
      "5000",
      "--url",
      "https://mcp.example.com/v1?profile=work",
      "/workspace/project",
    ]
    expect(McpLaunch.sanitizeArgs(args)).toEqual(args)
  })

  test("redacts secret flag values deterministically without colliding distinct secrets", () => {
    const first = McpLaunch.sanitizeArgs([
      "server.js",
      "--token",
      "secret-token-a",
      "--api-key=secret-key-a",
      "--profile",
      "work",
    ])
    const second = McpLaunch.sanitizeArgs([
      "server.js",
      "--token",
      "secret-token-b",
      "--api-key=secret-key-b",
      "--profile",
      "work",
    ])
    const repeat = McpLaunch.sanitizeArgs([
      "server.js",
      "--token",
      "secret-token-a",
      "--api-key=secret-key-a",
      "--profile",
      "work",
    ])

    expect(first).toEqual(repeat)
    expect(first[0]).toBe("server.js")
    expect(first[1]).toBe("--token")
    expect(first[2]).toMatch(/^\[redacted:[0-9a-f]{16}\]$/)
    expect(first[3]).toMatch(/^--api-key=\[redacted:[0-9a-f]{16}\]$/)
    expect(first[4]).toBe("--profile")
    expect(first[5]).toBe("work")
    expect(first[2]).not.toBe(second[2])
    expect(first[3]).not.toBe(second[3])
    expect(JSON.stringify(first)).not.toContain("secret-token-a")
    expect(JSON.stringify(first)).not.toContain("secret-key-a")
    expect(JSON.stringify(second)).not.toContain("secret-token-b")
    expect(JSON.stringify(second)).not.toContain("secret-key-b")
  })

  test("redacts headers, bearer tokens, credential URLs, assignments, known tokens, and PEM keys", () => {
    // Built from parts so secret scanners do not flag synthetic credential fixtures.
    const ghpToken = ["ghp", "1234567890abcdefghij1234567890"].join("_")
    const jwtToken = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyIn0", "signatureSecretValue12345"].join(".")
    const pemBlock = [
      "-----BEGIN",
      "PRIVATE",
      "KEY-----\nMIIEowIBAAKCAQEAsecretkeymaterial\n-----END",
      "PRIVATE",
      "KEY-----",
    ].join(" ")
    const secrets = [
      "header-bearer-secret",
      "custom-header-secret",
      "inline-header-secret",
      "standalone-bearer-secret",
      "basic-auth-secret",
      "url-user-secret",
      "url-pass-secret",
      "url-query-secret",
      "url-hash-secret",
      "dsn-pass-secret",
      ghpToken,
      jwtToken,
      "MIIEowIBAAKCAQEAsecretkeymaterial",
    ]
    const args = [
      "--header",
      "Authorization: Bearer header-bearer-secret",
      "-H",
      "X-Api-Key: custom-header-secret",
      "--header=X-Custom: inline-header-secret",
      "Authorization: Bearer standalone-bearer-secret",
      "Basic basic-auth-secret",
      "--endpoint=https://url-user-secret:url-pass-secret@mcp.example.com/sse?api_key=url-query-secret&profile=work#access_token=url-hash-secret",
      "--dsn",
      "host=db password=dsn-pass-secret dbname=app",
      ghpToken,
      jwtToken,
      pemBlock,
    ]

    const sanitized = McpLaunch.sanitizeArgs(args)
    const serialized = JSON.stringify(sanitized)

    for (const secret of secrets) expect(serialized).not.toContain(secret)
    expect(sanitized[1]).toMatch(/^Authorization: \[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[3]).toMatch(/^X-Api-Key: \[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[4]).toMatch(/^--header=X-Custom: \[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[5]).toMatch(/^Authorization: \[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[6]).toMatch(/^Basic \[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[7]).toContain("profile=work")
    expect(sanitized[9]).toMatch(/^host=db password=\[redacted:[0-9a-f]{16}\] dbname=app$/)
    expect(sanitized[10]).toMatch(/^\[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[11]).toMatch(/^\[redacted:[0-9a-f]{16}\]$/)
    expect(sanitized[12]).toMatch(/^\[redacted:[0-9a-f]{16}\]$/)
    // Idempotent when applied twice.
    expect(McpLaunch.sanitizeArgs(sanitized)).toEqual(sanitized)
  })
})

describe("MCP effective launch identity", () => {
  it.live("exposes local launch identity with resolved cwd, sorted envKeys, and zero env value leakage", () =>
    Effect.gen(function* () {
      const absolute = path.resolve(path.sep, "opt", "mcp-server")
      const place = yield* (yield* world).open({
        servers: {
          unset: local({
            command: ["node", "server.js", "--profile", "work"],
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
        },
      })

      const servers = yield* place.mcp.servers()
      const encoded = JSON.stringify(Schema.encodeSync(Schema.Array(Mcp.Server))(servers))
      expect(encoded).not.toContain("z-env-secret")
      expect(encoded).not.toContain("a-env-secret")

      const byName = new Map(servers.map((server) => [server.name, server]))
      expect(byName.get("unset")?.launch).toEqual({
        type: "local",
        command: "node",
        args: ["server.js", "--profile", "work"],
        cwd: McpStdio.resolveCwd(place.directory, undefined),
        envKeys: ["A_KEY", "Z_TOKEN"],
      })
      expect(byName.get("relative")?.launch).toEqual({
        type: "local",
        command: "bun",
        args: ["run", "mcp.ts"],
        cwd: McpStdio.resolveCwd(place.directory, "./packages/mcp"),
        envKeys: [],
      })
      expect(byName.get("tilde")?.launch).toEqual({
        type: "local",
        command: "python",
        args: ["-m", "mcp_srv"],
        cwd: path.join(Global.Path.home, "mcp-tools"),
        envKeys: [],
      })
      expect(byName.get("abs")?.launch).toEqual({
        type: "local",
        command: "mcp-bin",
        args: [],
        cwd: McpStdio.resolveCwd(place.directory, absolute),
        envKeys: [],
      })
    }),
  )

  it.live("exposes remote launch identity with normalized url, sorted keys, identity, and zero secret leakage", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          oauth: remote(
            "https://alice:url-pass-secret@mcp.example.com:443/v1/mcp?z=query-z-secret&api_key=query-key-secret&z=dup#frag-secret",
            {
              disabled: true,
              headers: { "X-Team": "header-team-secret", Authorization: "Bearer header-auth-secret" },
              oauth: { client_id: "cid", client_secret: "oauth-client-secret" },
            },
          ),
          sso: remote("https://sso.example.com:8443/mcp", {
            disabled: true,
            identity: "acme-oidc",
          }),
        },
      })

      const servers = yield* place.mcp.servers()
      const encoded = JSON.stringify(Schema.encodeSync(Schema.Array(Mcp.Server))(servers))
      for (const secret of [
        "alice",
        "url-pass-secret",
        "query-z-secret",
        "query-key-secret",
        "frag-secret",
        "header-team-secret",
        "header-auth-secret",
        "oauth-client-secret",
      ])
        expect(encoded).not.toContain(secret)

      const byName = new Map(servers.map((server) => [server.name, server]))
      expect(byName.get("oauth")?.launch).toEqual({
        type: "remote",
        url: "https://mcp.example.com/v1/mcp",
        queryKeys: ["api_key", "z"],
        headerKeys: ["Authorization", "X-Team"],
      })
      expect(byName.get("sso")?.launch).toEqual({
        type: "remote",
        url: "https://sso.example.com:8443/mcp",
        queryKeys: [],
        headerKeys: [],
        identity: "acme-oidc",
      })
    }),
  )

  it.live("reflects runtime mcp.add overrides and mcp.remove immediately", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          tool: local({
            command: ["node", "cli.js", "--profile", "work"],
            cwd: "./work",
            environment: { WORK_KEY: "work-secret" },
          }),
        },
      })

      const initial = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(initial?.launch).toEqual({
        type: "local",
        command: "node",
        args: ["cli.js", "--profile", "work"],
        cwd: McpStdio.resolveCwd(place.directory, "./work"),
        envKeys: ["WORK_KEY"],
      })

      yield* place.mcp.add(
        "tool",
        local({
          command: ["node", "cli.js", "--profile", "personal"],
          cwd: "./personal",
          environment: { PERSONAL_KEY: "personal-secret" },
        }),
      )
      const replacedLocal = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(replacedLocal?.launch).toEqual({
        type: "local",
        command: "node",
        args: ["cli.js", "--profile", "personal"],
        cwd: McpStdio.resolveCwd(place.directory, "./personal"),
        envKeys: ["PERSONAL_KEY"],
      })

      yield* place.mcp.add(
        "tool",
        remote("https://runtime.example.com/mcp?env=prod", {
          disabled: true,
          headers: { "X-Api-Key": "runtime-header-secret" },
        }),
      )
      const replacedRemote = (yield* place.mcp.servers()).find((item) => item.name === "tool")
      expect(replacedRemote?.launch).toEqual({
        type: "remote",
        url: "https://runtime.example.com/mcp",
        queryKeys: ["env"],
        headerKeys: ["X-Api-Key"],
      })

      yield* place.mcp.remove("tool")
      expect(yield* place.mcp.servers()).toEqual([])
    }),
  )

  it.live("omits launch for invalid server configurations", () =>
    Effect.gen(function* () {
      const place = yield* (yield* world).open({
        servers: {
          empty: local({ command: [], disabled: false }),
          badurl: remote("not a valid url", { disabled: false }),
        },
      })
      yield* place.settled("empty")
      yield* place.settled("badurl")

      const servers = yield* place.mcp.servers()
      const encoded = Schema.encodeSync(Schema.Array(Mcp.Server))(servers)
      for (const item of encoded) {
        expect(item.status.status).toBe("failed")
        expect("launch" in item).toBe(false)
      }
    }),
  )
})
