import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Mcp } from "../src/mcp.js"

describe("Mcp resources", () => {
  test("decodes resource catalogs and omits absent metadata", () => {
    const value = Schema.decodeUnknownSync(Mcp.ResourceCatalog)({
      resources: [{ server: "docs", name: "Readme", uri: "docs://readme" }],
      templates: [{ server: "docs", name: "File", uriTemplate: "docs://{path}" }],
    })

    expect(Schema.encodeSync(Mcp.ResourceCatalog)(value)).toEqual({
      resources: [{ server: "docs", name: "Readme", uri: "docs://readme" }],
      templates: [{ server: "docs", name: "File", uriTemplate: "docs://{path}" }],
    })
  })

  test("preserves text and base64 blob contents", () => {
    expect(
      Schema.decodeUnknownSync(Mcp.ResourceContent)({
        server: "docs",
        uri: "docs://readme",
        contents: [
          { type: "text", uri: "docs://readme", text: "hello", mimeType: "text/plain" },
          { type: "blob", uri: "docs://logo", blob: "aGVsbG8=", mimeType: "image/png" },
        ],
      }),
    ).toEqual({
      server: "docs",
      uri: "docs://readme",
      contents: [
        { type: "text", uri: "docs://readme", text: "hello", mimeType: "text/plain" },
        { type: "blob", uri: "docs://logo", blob: "aGVsbG8=", mimeType: "image/png" },
      ],
    })
  })
})

describe("Mcp server launch identity", () => {
  test("keeps launch optional for backwards compatibility", () => {
    const server = Schema.decodeUnknownSync(Mcp.Server)({
      name: "docs",
      status: { status: "connected" },
    })
    expect(server).toEqual({ name: "docs", status: { status: "connected" } })
    expect(Schema.encodeSync(Mcp.Server)(server)).toEqual({
      name: "docs",
      status: { status: "connected" },
    })
  })

  test("decodes and encodes local launch summary and rejects negative argCount", () => {
    const input = {
      name: "local",
      status: { status: "disabled" as const },
      launch: {
        type: "local" as const,
        command: "node",
        argCount: 3,
        cwd: "/workspace/tools",
        envKeys: ["NODE_ENV", "PROFILE"],
      },
    }
    const decoded = Schema.decodeUnknownSync(Mcp.Server)(input)
    expect(decoded).toEqual(input)
    expect(Schema.encodeSync(Mcp.Server)(decoded)).toEqual(input)
    expect(() =>
      Schema.decodeUnknownSync(Mcp.Server)({
        ...input,
        launch: { ...input.launch, argCount: -1 },
      }),
    ).toThrow()
  })

  test("decodes and encodes remote launch identity with optional identity", () => {
    const anonymous = Schema.decodeUnknownSync(Mcp.Server)({
      name: "remote",
      status: { status: "connected" },
      launch: {
        type: "remote",
        url: "https://mcp.example.com/v1/mcp",
        queryKeys: ["profile"],
        headerKeys: ["Authorization"],
      },
    })
    expect(Schema.encodeSync(Mcp.Server)(anonymous)).toEqual({
      name: "remote",
      status: { status: "connected" },
      launch: {
        type: "remote",
        url: "https://mcp.example.com/v1/mcp",
        queryKeys: ["profile"],
        headerKeys: ["Authorization"],
      },
    })

    const withIdentity = Schema.decodeUnknownSync(Mcp.Server)({
      name: "sso",
      status: { status: "needs_auth", error: "sign in" },
      launch: {
        type: "remote",
        url: "https://mcp.example.com/v1/mcp",
        queryKeys: [],
        headerKeys: [],
        identity: "acme-sso",
      },
    })
    expect(Schema.encodeSync(Mcp.Server)(withIdentity)).toEqual({
      name: "sso",
      status: { status: "needs_auth", error: "sign in" },
      launch: {
        type: "remote",
        url: "https://mcp.example.com/v1/mcp",
        queryKeys: [],
        headerKeys: [],
        identity: "acme-sso",
      },
    })
  })
})
