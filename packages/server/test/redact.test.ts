import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Config } from "@opencode/schema/config"
import { Schema } from "effect"
import { REDACTED, redactConfigEntries, redactModel, redactProvider } from "../src/redact"

const providerID = Provider.ID.make("custom")
const modelID = Model.ID.make("chat")

const privateKeyBlock = (label: string, block = false) => {
  const suffix = block ? "KEY BLOCK-----" : "KEY-----"
  const begin = [`-----BEGIN ${label}`, "PRIVATE", suffix].join(" ")
  const end = [`-----END ${label}`, "PRIVATE", suffix].join(" ")
  return [begin, "MIIE", end].join("\n")
}
const rsaPrivateKey = privateKeyBlock("RSA")
const pgpPrivateKey = privateKeyBlock("PGP", true)
const certificate = ["-----BEGIN CERTIFICATE-----", "MIIB", "-----END CERTIFICATE-----"].join("\n")

const tlsValue = (value: Record<string, unknown>) => value as Provider.Settings["tls"]
const variantSettings = (value: Record<string, unknown>) =>
  value as NonNullable<Model.Info["variants"][number]["settings"]>

const info = (settings: Provider.Settings, headers?: Record<string, string>, body?: Record<string, unknown>) =>
  deepFreeze<Provider.Info>({
    id: providerID,
    name: "Custom",
    activation: "auto",
    package: "@opencode/ai/providers/openai-compatible",
    settings,
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
  })

const model = (overrides: Partial<Model.Info>) =>
  deepFreeze<Model.Info>({ ...Model.Info.default(providerID, modelID), ...overrides })

describe("redactProvider", () => {
  test("redacts the secret matrix from deeply frozen settings, headers and body", () => {
    const provider = info(
      {
        apiKey: "api-key-value",
        api_key: "api-key-snake",
        api_keys: "api-keys-value",
        apiKeys: "api-keys-camel",
        gatewayApiKey: "gateway-api-key",
        authToken: "auth-token-value",
        accessToken: "access-token-value",
        token: "token-value",
        serviceKey: "service-key-value",
        clientSecret: "client-secret-value",
        apiSecret: "api-secret-value",
        proxyPassword: "proxy-password-value",
        awsCredentials: { accessKeyId: "access-id", secretAccessKey: "secret-access" },
        credentials: { accessKeyId: "access-id", secretAccessKey: "secret-access", sessionToken: "session-token" },
        password: "password-value",
        passphrase: "passphrase-value",
        tls: tlsValue({
          cert: certificate,
          key: "client-key-value",
          passphrase: "tls-passphrase-value",
          pfx: "client-pfx-value",
          ca: certificate,
          privateKey: "tls-private-key-value",
          extra: "extra-value",
        }),
        baseURL: "https://api.example.com/v1",
      },
      { Authorization: "header-authorization-value", "X-Custom": "header-custom-value" },
      {
        token: "body-token-value",
        nested: { apiKey: "nested-api-key-value" },
        queryParams: { key: "query-key-value", "api-version": "2024-01-01", api_key: "query-api-key-value" },
        query: { code: "query-code-value", page: 2 },
        headers: { Authorization: "body-header-authorization", "X-Api-Key": "body-header-api-key" },
        extraHeaders: { "X-Extra": "extra-header-value" },
        defaultHeaders: { "X-Default": "default-header-value" },
        items: [{ apiKey: "array-api-key-value" }, "https://user:pass@array.example.com/v1"],
        max_tokens: 1024,
        maxToken: 100,
      },
    )

    const result = redactProvider(provider)

    expect(result).not.toBe(provider)
    expect(result.settings?.apiKey).toBe(REDACTED)
    expect(result.settings?.api_key).toBe(REDACTED)
    expect(result.settings?.api_keys).toBe(REDACTED)
    expect(result.settings?.apiKeys).toBe(REDACTED)
    expect(result.settings?.gatewayApiKey).toBe(REDACTED)
    expect(result.settings?.authToken).toBe(REDACTED)
    expect(result.settings?.accessToken).toBe(REDACTED)
    expect(result.settings?.token).toBe(REDACTED)
    expect(result.settings?.serviceKey).toBe(REDACTED)
    expect(result.settings?.clientSecret).toBe(REDACTED)
    expect(result.settings?.apiSecret).toBe(REDACTED)
    expect(result.settings?.proxyPassword).toBe(REDACTED)
    expect(result.settings?.awsCredentials).toBe(REDACTED)
    expect(result.settings?.credentials).toBe(REDACTED)
    expect(result.settings?.password).toBe(REDACTED)
    expect(result.settings?.passphrase).toBe(REDACTED)
    expect(result.settings?.tls as Record<string, unknown>).toEqual({
      cert: certificate,
      key: REDACTED,
      passphrase: REDACTED,
      pfx: REDACTED,
      ca: certificate,
      privateKey: REDACTED,
      extra: "extra-value",
    })
    expect(result.settings?.baseURL).toBe("https://api.example.com/v1")
    expect(result.headers).toEqual({ Authorization: REDACTED, "X-Custom": REDACTED })
    expect(result.body?.token).toBe(REDACTED)
    expect(result.body?.nested).toEqual({ apiKey: REDACTED })
    expect(result.body?.queryParams).toEqual({ key: REDACTED, "api-version": "2024-01-01", api_key: REDACTED })
    expect(result.body?.query).toEqual({ code: REDACTED, page: 2 })
    expect(result.body?.headers).toEqual({ Authorization: REDACTED, "X-Api-Key": REDACTED })
    expect(result.body?.extraHeaders).toEqual({ "X-Extra": REDACTED })
    expect(result.body?.defaultHeaders).toEqual({ "X-Default": REDACTED })
    expect(result.body?.items).toEqual([{ apiKey: REDACTED }, REDACTED])
    expect(result.body?.max_tokens).toBe(1024)
    expect(result.body?.maxToken).toBe(100)

    // The frozen input stays untouched.
    expect(provider.settings?.apiKey).toBe("api-key-value")
    expect(provider.headers?.["Authorization"]).toBe("header-authorization-value")
    expect(provider.body?.token).toBe("body-token-value")
    expect(Object.isFrozen(provider)).toBe(true)
    expect(Object.isFrozen(provider.settings)).toBe(true)
  })

  test("masks tls key, pfx and passphrase while keeping a certificate without a private key block", () => {
    const withCertificate = redactProvider(
      info({
        tls: tlsValue({
          cert: certificate,
          key: "",
          pfx: "client-pfx-value",
          ca: certificate,
          privateKey: "tls-private-key-value",
          passphrase: "tls-passphrase-value",
        }),
      }),
    )
    expect(withCertificate.settings?.tls as Record<string, unknown>).toEqual({
      cert: certificate,
      key: "",
      pfx: REDACTED,
      ca: certificate,
      privateKey: REDACTED,
      passphrase: REDACTED,
    })

    const withPrivateKey = redactProvider(
      info({ tls: tlsValue({ cert: `${certificate}\n${rsaPrivateKey}`, key: "client-key-value" }) }),
    )
    expect(withPrivateKey.settings?.tls).toEqual({ cert: REDACTED, key: REDACTED })

    const withPgpKey = redactProvider(info({ tls: tlsValue({ cert: pgpPrivateKey, key: "client-key-value" }) }))
    expect(withPgpKey.settings?.tls).toEqual({ cert: REDACTED, key: REDACTED })
  })

  test("masks URL credentials and secret query parameters across schemes", () => {
    const urls = {
      baseURL: "https://user:pass@gateway.example.com/v1",
      socksProxy: "socks5://user:pass@proxy:1080",
      instanceUrl: "https://instance.example.com/v1?api_key=query-api-key",
      keyUrl: "https://host.example.com/v1?key=query-key",
      sigUrl: "https://host.example.com/v1?sig=query-sig",
      signatureUrl: "https://host.example.com/v1?signature=query-signature",
      authUrl: "https://host.example.com/v1?auth=bearer",
      codeUrl: "https://host.example.com/v1?code=query-code",
      templateUrl: "https://${HOST}:${PORT}/path?api%5Fkey=query-api-key?foo=1",
    }
    const result = redactProvider(info(urls))

    for (const [key, value] of Object.entries(urls)) {
      expect((result.settings as Record<string, unknown>)[key]).toBe(REDACTED)
      expect(JSON.stringify(result)).not.toContain(value)
    }
  })

  test("preserves non-secret values, keyless markers and template URLs", () => {
    const snowflake = "https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1"
    const provider = info({
      baseURL: snowflake,
      versionedURL: "https://host.example.com/v1?api-version=2024-01-01",
      region: "us-east-1",
      profile: "default",
      accountId: "account",
      gatewayId: "gateway",
      location: "us",
      project: "project",
      instanceUrl: "https://instance.example.com",
      auth: "sigv4",
      apiKey: "",
      apiKeyDisabled: false,
      max_tokens: 1024,
      maxTokens: 1024,
      max_completion_tokens: 1024,
      budgetTokens: 512,
      maxToken: 100,
      promptCacheKey: "cache-key",
      timeout: 30_000,
      headerTimeout: false,
      chunkTimeout: 60_000,
      compaction: { type: "summary" },
      cache: { ttl: "5m", warming: false },
      transport: "http",
      encoding: "gzip",
    })

    const result = redactProvider(provider)

    expect(result).toBe(provider)
    expect(result.settings?.apiKey).toBe("")
    expect(result.settings?.apiKeyDisabled).toBe(false)
    expect(result.settings?.maxToken).toBe(100)
  })

  test("preserves apiKey: false and numeric secret-named limits", () => {
    const provider = redactProvider(info({ apiKey: false, maxToken: 100 }))
    expect(provider.settings?.apiKey).toBe(false)
    expect(provider.settings?.maxToken).toBe(100)
  })

  test("returns unchanged providers and empty nested header maps by reference", () => {
    const provider = info({ baseURL: "https://api.example.com/v1", region: "us-east-1" })
    expect(redactProvider(provider)).toBe(provider)

    const withEmptyHeaders = info({}, {}, {})
    expect(redactProvider(withEmptyHeaders)).toBe(withEmptyHeaders)

    const withBodyHeaders = info({}, undefined, { headers: {} })
    expect(redactProvider(withBodyHeaders)).toBe(withBodyHeaders)
  })

  test("encodes redacted providers with tls and cache", () => {
    const result = redactProvider(
      info(
        {
          apiKey: "api-key-value",
          password: "password-value",
          cache: { ttl: "5m" },
          tls: tlsValue({ cert: certificate, key: "client-key-value" }),
        },
        { Authorization: "header-authorization-value" },
        { token: "body-token-value" },
      ),
    )
    expect(() => Schema.encodeSync(Provider.Info)(result)).not.toThrow()
    const encoded = JSON.stringify(result)
    expect(encoded).not.toContain("api-key-value")
    expect(encoded).not.toContain("password-value")
    expect(encoded).not.toContain("client-key-value")
    expect(encoded).not.toContain("header-authorization-value")
    expect(encoded).not.toContain("body-token-value")
  })
})

describe("redactModel", () => {
  test("redacts model and variant overlays from deeply frozen input", () => {
    const value = model({
      settings: { apiKey: "model-api-key-value", password: "model-password-value", max_tokens: 1024 },
      headers: { Authorization: "model-header-value" },
      body: { token: "model-body-token-value", nested: { serviceKey: { id: "nested-key" } } },
      variants: [
        {
          id: Model.VariantID.make("fast"),
          settings: variantSettings({
            accessKey: "variant-access-key-value",
            max_tokens: 512,
            compaction: { type: "summary" },
            cache: { apiKey: "variant-cache-secret" },
          }),
          headers: { "X-Variant": "variant-header-value" },
          body: { credentials: { secretAccessKey: "variant-secret-value" } },
        },
        { id: Model.VariantID.make("plain") },
      ],
    })

    const result = redactModel(value)

    expect(result).not.toBe(value)
    expect(result.settings?.apiKey).toBe(REDACTED)
    expect(result.settings?.password).toBe(REDACTED)
    expect(result.settings?.max_tokens).toBe(1024)
    expect(result.headers).toEqual({ Authorization: REDACTED })
    expect(result.body?.token).toBe(REDACTED)
    expect(result.body?.nested).toEqual({ serviceKey: REDACTED })
    expect(result.variants[0]?.settings?.accessKey).toBe(REDACTED)
    expect(result.variants[0]?.settings?.max_tokens).toBe(512)
    expect(result.variants[0]?.settings?.compaction).toEqual({ type: "summary" })
    expect(result.variants[0]?.settings?.cache).toEqual({ apiKey: REDACTED })
    expect(result.variants[0]?.headers).toEqual({ "X-Variant": REDACTED })
    expect(result.variants[0]?.body?.credentials).toBe(REDACTED)
    expect(result.variants[1]).toBe(value.variants[1])

    expect(value.settings?.apiKey).toBe("model-api-key-value")
    expect(value.headers?.["Authorization"]).toBe("model-header-value")
    expect(Object.isFrozen(value)).toBe(true)
  })

  test("returns unchanged models and empty nested header maps by reference", () => {
    const value = model({})
    expect(redactModel(value)).toBe(value)

    const withEmptyHeaders = model({ headers: {} })
    expect(redactModel(withEmptyHeaders)).toBe(withEmptyHeaders)
  })

  test("encodes redacted models", () => {
    const result = redactModel(
      model({
        settings: { apiKey: "model-api-key-value" },
        headers: { Authorization: "model-header-value" },
        variants: [{ id: Model.VariantID.make("fast"), body: { token: "variant-token-value" } }],
      }),
    )
    expect(() => Schema.encodeSync(Model.Info)(result)).not.toThrow()
    const encoded = JSON.stringify(result)
    expect(encoded).not.toContain("model-api-key-value")
    expect(encoded).not.toContain("model-header-value")
    expect(encoded).not.toContain("variant-token-value")
  })
})

describe("redactConfigEntries", () => {
  const claims = Buffer.from(JSON.stringify({ u: "user_1", w: "wrk_1" })).toString("base64url")
  const document = (info: unknown) =>
    Schema.decodeUnknownSync(Config.Document)({ type: "document", path: "/tmp/opencode.json", info })

  test("redacts every secret-bearing config field and keeps what clients read", () => {
    const input = document({
      shell: "/bin/zsh",
      enterprise: { url: "https://user:enterprise-pass@share.example.com" },
      agents: {
        // A secret-sounding name is a name, not a secret.
        token: { request: { headers: { "X-Agent": "agent-header-value" }, body: { apiKey: "agent-body-key" } } },
      },
      providers: {
        custom: {
          env: ["CUSTOM_API_KEY"],
          settings: { apiKey: "provider-api-key", baseURL: "https://api.example.com/v1", timeout: 1000 },
          headers: { Authorization: "provider-header-value" },
          body: { token: "provider-body-token" },
          models: {
            chat: {
              settings: { apiKey: "model-api-key" },
              headers: { "X-Model": "model-header-value" },
              variants: [{ id: "fast", headers: { "X-Variant": "variant-header-value" } }],
            },
          },
        },
      },
      mcp: {
        servers: {
          console: {
            type: "remote",
            url: "https://opencode.ai/console/api/integration-gateway/slack/mcp",
            oauth: false,
            headers: { Authorization: `Bearer ocgw_${claims}.gateway-signature`, "X-Other": "mcp-header-value" },
          },
          bearer: {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            headers: { authorization: "Bearer plain-token" },
          },
          query: { type: "remote", url: "https://mcp.example.com/mcp?api_key=mcp-query-key" },
          oauth: {
            type: "remote",
            url: "https://mcp.example.com/oauth",
            oauth: { client_id: "public-client", client_secret: "oauth-client-secret", scope: "read" },
          },
          local: {
            type: "local",
            command: ["mcp-server", "https://user:mcp-command-pass@example.com"],
            environment: { GITHUB_TOKEN: "mcp-env-token", PATH: "/usr/bin" },
          },
        },
      },
      lsp: { custom: { command: ["lsp"], env: { LSP_TOKEN: "lsp-env-token" }, initialization: { token: "lsp-init" } } },
      formatter: { custom: { command: ["fmt"], environment: { FMT_SECRET: "formatter-env-secret" } } },
      skills: ["https://skills.example.com/index.json?token=skills-token", "./skills"],
      instructions: ["https://user:instructions-pass@example.com/AGENTS.md"],
      references: {
        repo: { repository: "https://user:reference-pass@github.com/acme/repo.git" },
        url: "https://user:reference-url-pass@github.com/acme/other.git",
        local: { path: "../local" },
      },
      plugins: [
        "git+https://user:plugin-pass@github.com/acme/plugin.git",
        { package: "acme", options: { apiKey: "plugin-key" } },
      ],
    })

    const [result] = redactConfigEntries([input])
    if (result?.type !== "document") throw new Error("Expected a config document")
    const encoded = JSON.stringify(Schema.encodeSync(Config.Document)(result))
    for (const secret of [
      "enterprise-pass",
      "agent-header-value",
      "agent-body-key",
      "provider-api-key",
      "provider-header-value",
      "provider-body-token",
      "model-api-key",
      "model-header-value",
      "variant-header-value",
      "gateway-signature",
      "mcp-header-value",
      "plain-token",
      "mcp-query-key",
      "oauth-client-secret",
      "mcp-command-pass",
      "mcp-env-token",
      "lsp-env-token",
      "lsp-init",
      "formatter-env-secret",
      "skills-token",
      "instructions-pass",
      "reference-pass",
      "reference-url-pass",
      "plugin-pass",
      "plugin-key",
    ])
      expect(encoded).not.toContain(secret)

    const servers = result.info.mcp?.servers ?? {}
    expect(servers["console"]).toMatchObject({
      url: "https://opencode.ai/console/api/integration-gateway/slack/mcp",
      oauth: false,
      headers: { Authorization: `Bearer ocgw_${claims}.${REDACTED}`, "X-Other": REDACTED },
    })
    expect(servers["oauth"]).toMatchObject({
      oauth: { client_id: "public-client", client_secret: REDACTED, scope: "read" },
    })
    expect(servers["local"]).toMatchObject({ environment: { GITHUB_TOKEN: REDACTED, PATH: REDACTED } })
    expect(result.info.shell).toBe("/bin/zsh")
    expect(result.info.agents?.["token"]?.request?.headers).toEqual({ "X-Agent": REDACTED })
    expect(result.info.providers?.["custom"]).toMatchObject({
      env: ["CUSTOM_API_KEY"],
      settings: { apiKey: REDACTED, baseURL: "https://api.example.com/v1", timeout: 1000 },
    })
    expect(result.info.skills).toEqual([REDACTED, "./skills"])
    expect(result.info.references?.["local"]).toEqual({ path: "../local" })
    expect(result.info.plugins?.[1]).toEqual({ package: "acme", options: { apiKey: REDACTED } })
  })

  test("keeps the input documents and directories intact", () => {
    const input = document({
      mcp: { servers: { a: { type: "remote", url: "https://x", headers: { A: "secret-a" } } } },
    })
    const directory = Schema.decodeUnknownSync(Config.Directory)({ type: "directory", path: "/tmp/config" })

    const result = redactConfigEntries([input, directory])

    expect(result[1]).toBe(directory)
    expect(input.info.mcp?.servers?.["a"]).toMatchObject({ headers: { A: "secret-a" } })
  })
})

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}
