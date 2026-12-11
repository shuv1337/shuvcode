import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Agent } from "@opencode/schema/agent"
import { Config } from "@opencode/schema/config"
import { Plugin } from "@opencode/schema/plugin"
import { Reference } from "@opencode/schema/reference"
import { AbsolutePath } from "@opencode/schema/schema"
import { Schema } from "effect"
import {
  REDACTED,
  redactAgent,
  redactConfigEntries,
  redactModel,
  redactPluginInfo,
  redactProvider,
  redactReferenceInfo,
  redactText,
  resolvePluginTarget,
} from "../src/redact"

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

  test("masks numeric credentials in query, nested header and tls branches", () => {
    const provider = redactProvider(
      info({
        query: { apiKey: 12345, page: 2 },
        nestedHeaders: { password: 6789 },
        tls: tlsValue({ cert: certificate, key: 1, passphrase: 2468 }),
        minioAccessKey: 13579,
        minioSessionToken: 97531,
        minInputToken: 4321,
        maxOutputTokens: 2048,
        temperature: 0.2,
        topP: 0.9,
        maxTokens: 1024,
        maxOutputToken: 512,
        minP: 0.1,
        tokenTimeout: 30,
      }),
    )
    expect(provider.settings).toMatchObject({
      query: { apiKey: REDACTED, page: 2 },
      nestedHeaders: { password: REDACTED },
      tls: { cert: certificate, key: REDACTED, passphrase: REDACTED },
      minioAccessKey: REDACTED,
      minioSessionToken: REDACTED,
      minInputToken: REDACTED,
      maxOutputTokens: 2048,
      temperature: 0.2,
      topP: 0.9,
      maxTokens: 1024,
      maxOutputToken: 512,
      minP: 0.1,
      tokenTimeout: 30,
    })
  })

  test("redacts a credential-bearing package and keeps a plain one by reference", () => {
    const provider = deepFreeze<Provider.Info>({
      ...info({}),
      package: "https://user:package-pass@registry.example.com/provider.tgz",
    })
    expect(redactProvider(provider).package).toBe(REDACTED)

    const value = model({ package: "https://registry.example.com/model.tgz?token=model-package-token" })
    expect(redactModel(value).package).toBe(REDACTED)
    const plain = model({ package: "@ai-sdk/openai" })
    expect(redactModel(plain)).toBe(plain)
  })

  test("masks numeric credentials and bearer values, including inside arrays of objects", () => {
    const provider = redactProvider(
      info({
        password: 1234,
        apiKey: 987654,
        accounts: [{ token: 42, region: "us" }],
        bearer: "bearer-value",
        basicAuth: "basic-auth-value",
        auth: "sigv4",
        pin: 1234,
        maxToken: 100,
        tokenLimit: 5,
        enabled: true,
      }),
    )
    expect(provider.settings).toMatchObject({
      password: REDACTED,
      apiKey: REDACTED,
      accounts: [{ token: REDACTED, region: "us" }],
      bearer: REDACTED,
      basicAuth: REDACTED,
      auth: "sigv4",
      pin: 1234,
      maxToken: 100,
      tokenLimit: 5,
      enabled: true,
    })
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
  const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const claims = base64url({ u: "user_1", w: "wrk_1", d: 1 })
  const gatewayUrl = "https://opencode.ai/console/api/integration-gateway/slack/mcp"
  const document = (info: unknown) =>
    Schema.decodeUnknownSync(Config.Document)({ type: "document", path: "/tmp/opencode.json", info })

  test("classifies every top-level Config.Info field and redacts each credential fixture", () => {
    const secret = "config-redaction-sentinel"
    const url = `https://example.com/resource?token=${secret}`
    const headers = { Authorization: secret }
    // This guard covers top-level fields only; each fixture exercises one credential path.
    const redacted = {
      $schema: url,
      agents: { custom: { request: { headers } } },
      commands: { custom: { template: `deploy --token ${secret} --target https://example.com` } },
      enterprise: { url },
      experimental: { machine_relays: [url] },
      formatter: { custom: { command: ["fmt", secret] } },
      identities: { custom: { type: "command", name: "Token", command: ["get-token", secret] } },
      instructions: [url],
      lsp: { custom: { command: ["lsp", secret] } },
      mcp: { servers: { custom: { type: "remote", url } } },
      permissions: [{ action: "shell", resource: `curl ${url}`, effect: "allow" }],
      plugins: [url],
      policies: [{ action: "plugin.use", resource: url, effect: "allow" }],
      providers: { custom: { headers } },
      references: { custom: { repository: url } },
      skills: [url],
    } satisfies typeof Config.Info.Encoded
    // Fields without credential settings. Free text such as warming prompts is passed through.
    const safe = [
      "automations",
      "compaction",
      "default_agent",
      "media",
      "model",
      "share",
      "shell",
      "snapshots",
      "timezone",
      "tool_output",
      "update",
      "username",
      "warming",
      "watcher",
      "websearch",
      "worktree",
    ]
    expect([...Object.keys(redacted), ...safe].sort(), "Classify each Config.Info field as redacted or safe").toEqual(
      Object.keys(Config.Info.fields).sort(),
    )

    const encode = Schema.encodeSync(Schema.Array(Config.Entry))
    for (const [field, value] of Object.entries(redacted)) {
      const entries = [document({ [field]: value })]
      expect(JSON.stringify(encode(entries)), `${field} fixture must contain the sentinel`).toContain(secret)
      expect(JSON.stringify(encode(redactConfigEntries(entries))), `${field} must redact the sentinel`).not.toContain(
        secret,
      )
    }
  })

  test("redacts every secret-bearing config field and keeps what clients read", () => {
    const input = document({
      shell: "/bin/zsh",
      enterprise: { url: "https://user:enterprise-pass@share.example.com" },
      agents: {
        // A secret-sounding name is a name, not a secret.
        token: { request: { headers: { "X-Agent": "agent-header-value" }, body: { apiKey: "agent-body-key" } } },
      },
      experimental: {
        machine_relays: ["https://relay.example.com/?key=relay-secret&region=us", "https://relay2.example.com"],
      },
      providers: {
        custom: {
          package: "https://user:provider-package-pass@registry.example.com/provider.tgz",
          env: ["CUSTOM_API_KEY"],
          settings: { apiKey: "provider-api-key", baseURL: "https://api.example.com/v1", timeout: 1000 },
          headers: { Authorization: "provider-header-value" },
          body: { token: "provider-body-token" },
          models: {
            chat: {
              package: "https://registry.example.com/model.tgz?token=model-package-token",
              settings: { apiKey: "model-api-key", password: 4242 },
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
      skills: [
        "https://skills.example.com/index.json?token=skills-token",
        "  https://user:skills-password@skills.example.com/catalog/",
        "Basic dXNlcjpwYXNz",
        "./skills",
      ],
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
      "skills-password",
      "dXNlcjpwYXNz",
      "instructions-pass",
      "reference-pass",
      "reference-url-pass",
      "plugin-pass",
      "plugin-key",
      "relay-secret",
      "provider-package-pass",
      "model-package-token",
      "4242",
      "user_1",
    ])
      expect(encoded).not.toContain(secret)

    const servers = result.info.mcp?.servers ?? {}
    expect(servers["console"]).toMatchObject({
      url: "https://opencode.ai/console/api/integration-gateway/slack/mcp",
      oauth: false,
      headers: { Authorization: `Bearer ocgw_${base64url({ w: "wrk_1" })}.${REDACTED}`, "X-Other": REDACTED },
    })
    expect(servers["oauth"]).toMatchObject({
      oauth: { client_id: "public-client", client_secret: REDACTED, scope: "read" },
    })
    expect(servers["local"]).toMatchObject({
      command: ["mcp-server", REDACTED],
      environment: { GITHUB_TOKEN: REDACTED, PATH: REDACTED },
    })
    expect(result.info.experimental?.machine_relays).toEqual([
      "https://relay.example.com/?key=%5Bredacted%5D&region=us",
      "https://relay2.example.com",
    ])
    expect(result.info.shell).toBe("/bin/zsh")
    expect(result.info.agents?.["token"]?.request?.headers).toEqual({ "X-Agent": REDACTED })
    expect(result.info.providers?.["custom"]).toMatchObject({
      env: ["CUSTOM_API_KEY"],
      settings: { apiKey: REDACTED, baseURL: "https://api.example.com/v1", timeout: 1000 },
    })
    expect(result.info.skills).toEqual([REDACTED, REDACTED, REDACTED, "./skills"])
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

  test("keeps only the workspace claim of a Console gateway token, and only on a gateway server", () => {
    const authorization = (server: Record<string, unknown>) => {
      const [result] = redactConfigEntries([document({ mcp: { servers: { console: { type: "remote", ...server } } } })])
      if (result?.type !== "document") throw new Error("Expected a config document")
      const redacted = result.info.mcp?.servers?.["console"]
      return redacted?.type === "remote" ? redacted.headers?.["authorization"] : undefined
    }
    const gateway = (token: string) => ({ url: gatewayUrl, oauth: false, headers: { authorization: token } })

    expect(authorization(gateway(`Bearer ocgw_${claims}.signature`))).toBe(
      `Bearer ocgw_${base64url({ w: "wrk_1" })}.${REDACTED}`,
    )
    // Malformed tokens, tokens without a workspace, and tokens outside a gateway server are masked whole.
    expect(authorization(gateway("Bearer ocgw_!!!.signature"))).toBe(REDACTED)
    expect(authorization(gateway(`Bearer ocgw_${base64url({ u: "user_1" })}.signature`))).toBe(REDACTED)
    expect(authorization(gateway("Bearer oc_sk_key"))).toBe(REDACTED)
    expect(authorization(gateway(`Bearer ocgw_${claims}.`))).toBe(REDACTED)
    expect(authorization(gateway(`Bearer ocgw_${claims}`))).toBe(REDACTED)
    expect(authorization(gateway(`Bearer ocgw_${claims}.signature trailing`))).toBe(REDACTED)
    // The redacted form reads back as itself.
    expect(authorization(gateway(`Bearer ocgw_${base64url({ w: "wrk_1" })}.${REDACTED}`))).toBe(
      `Bearer ocgw_${base64url({ w: "wrk_1" })}.${REDACTED}`,
    )
    expect(authorization({ url: gatewayUrl, headers: { authorization: `Bearer ocgw_${claims}.signature` } })).toBe(
      REDACTED,
    )
    expect(authorization({ ...gateway(`Bearer ocgw_${claims}.signature`), url: "https://mcp.example.com/mcp" })).toBe(
      REDACTED,
    )
  })

  test("shows only the executable of local commands", () => {
    const command = ["node", "server.js", "--token", "argv-token", "--header", "Authorization: Bearer argv-bearer"]
    const [result] = redactConfigEntries([
      document({
        mcp: { servers: { local: { type: "local", command } } },
        lsp: { custom: { command } },
        formatter: { custom: { command } },
      }),
    ])
    if (result?.type !== "document") throw new Error("Expected a config document")
    const masked = ["node", ...command.slice(1).map(() => REDACTED)]

    expect(result.info.mcp?.servers?.["local"]).toMatchObject({ command: masked })
    expect(result.info.lsp).toMatchObject({ custom: { command: masked } })
    expect(result.info.formatter).toMatchObject({ custom: { command: masked } })
  })

  test("redacts credential-bearing resources in permissions and policies", () => {
    const target = "git+https://user:policy-pass@github.com/acme/plugin.git"
    const masked = "git+https://%5Bredacted%5D:%5Bredacted%5D@github.com/acme/plugin.git"
    const [result] = redactConfigEntries([
      document({
        permissions: [{ action: "shell", resource: "curl https://user:perm-pass@api.example.com", effect: "allow" }],
        policies: [
          { action: "plugin.use", resource: target, effect: "allow" },
          { action: "experimental.server.pair", resource: "*", effect: "deny" },
        ],
        experimental: { policies: [{ action: "plugin.use", resource: target, effect: "allow" }] },
        agents: { build: { permissions: [{ action: "plugin.use", resource: target, effect: "allow" }] } },
      }),
    ])
    if (result?.type !== "document") throw new Error("Expected a config document")

    expect(result.info.permissions).toEqual([
      { action: "shell", resource: "curl https://%5Bredacted%5D:%5Bredacted%5D@api.example.com/", effect: "allow" },
    ])
    expect(result.info.policies).toEqual([
      { action: "plugin.use", resource: masked, effect: "allow" },
      { action: "experimental.server.pair", resource: "*", effect: "deny" },
    ])
    expect(result.info.experimental?.policies).toEqual([{ action: "plugin.use", resource: masked, effect: "allow" }])
    expect(result.info.agents?.["build"]?.permissions).toEqual([
      { action: "plugin.use", resource: masked, effect: "allow" },
    ])
  })

  test("redacts identity client secrets, credential-bearing URLs and token command arguments", () => {
    const [result] = redactConfigEntries([
      document({
        identities: {
          sso: {
            type: "oidc",
            name: "Acme SSO",
            issuer: "https://user:issuer-pass@sso.example.com",
            client_id: "shuvcode",
            client_secret: "identity-client-secret",
            redirect_uri: "http://127.0.0.1:8123/callback?token=redirect-token",
          },
          public: { type: "oidc", name: "Public", issuer: "https://sso.example.com", client_id: "public" },
          cli: { type: "command", name: "Acme CLI", command: ["acme-token", "--password", "command-secret"] },
        },
      }),
    ])
    if (result?.type !== "document") throw new Error("Expected a config document")
    const encoded = JSON.stringify(Schema.encodeSync(Schema.Array(Config.Entry))([result]))

    for (const secret of ["issuer-pass", "identity-client-secret", "redirect-token", "command-secret"])
      expect(encoded).not.toContain(secret)
    expect(result.info.identities?.["sso"]).toMatchObject({
      issuer: REDACTED,
      client_id: "shuvcode",
      client_secret: REDACTED,
      redirect_uri: REDACTED,
    })
    expect(result.info.identities?.["public"]).toMatchObject({
      type: "oidc",
      name: "Public",
      issuer: "https://sso.example.com",
      client_id: "public",
    })
    expect(result.info.identities?.["cli"]).toMatchObject({ command: ["acme-token", REDACTED, REDACTED] })
  })

  test("leaves already redacted documents unchanged", () => {
    const once = redactConfigEntries([
      document({
        mcp: {
          servers: {
            console: {
              type: "remote",
              url: gatewayUrl,
              oauth: false,
              headers: { Authorization: `Bearer ocgw_${claims}.sig` },
            },
            local: { type: "local", command: ["mcp", "--token", "x"], environment: { TOKEN: "x" } },
          },
        },
        providers: { custom: { settings: { apiKey: "key", password: 1 } } },
        references: { repo: { repository: "https://user:pass@github.com/acme/repo.git" } },
        experimental: { machine_relays: ["https://relay.example.com/?key=secret"] },
      }),
    ])
    const twice = redactConfigEntries(once)

    expect(Schema.encodeSync(Schema.Array(Config.Entry))(twice)).toEqual(
      Schema.encodeSync(Schema.Array(Config.Entry))(once),
    )
  })
})

describe("route redaction", () => {
  test("redacts agent request headers and body and keeps sampling settings", () => {
    const agent = deepFreeze({
      ...Agent.Info.default(Agent.ID.make("reviewer")),
      request: {
        settings: { temperature: 0.2, topP: 0.9, apiKey: "agent-settings-key" },
        headers: { Authorization: "agent-header" },
        body: { token: "agent-body", mode: "fast" },
      },
    })

    expect(redactAgent(agent).request).toEqual({
      settings: { temperature: 0.2, topP: 0.9, apiKey: REDACTED },
      headers: { Authorization: REDACTED },
      body: { token: REDACTED, mode: "fast" },
    })
    expect(agent.request.headers["Authorization"]).toBe("agent-header")
  })

  test("redacts credential-bearing agent permission resources", () => {
    const agent: Agent.Info = deepFreeze({
      ...Agent.Info.default(Agent.ID.make("reviewer")),
      permissions: [
        { action: "plugin.use", resource: "git+https://user:agent-pass@github.com/acme/plugin.git", effect: "allow" },
        { action: "shell", resource: "git *", effect: "allow" },
      ],
    })

    expect(redactAgent(agent).permissions).toEqual([
      {
        action: "plugin.use",
        resource: "git+https://%5Bredacted%5D:%5Bredacted%5D@github.com/acme/plugin.git",
        effect: "allow",
      },
      { action: "shell", resource: "git *", effect: "allow" },
    ])
  })

  test("keeps reference repository URLs valid without their credentials", () => {
    const reference = (repository: string): Reference.Info => ({
      name: "repo",
      path: AbsolutePath.make("/tmp/repo"),
      source: { type: "git", repository },
    })
    const redacted = redactReferenceInfo(reference("https://user:reference-pass@github.com/acme/repo.git?token=t"))

    expect(redacted.source).toEqual({
      type: "git",
      repository: "https://%5Bredacted%5D:%5Bredacted%5D@github.com/acme/repo.git?token=%5Bredacted%5D",
    })
    expect(redactReferenceInfo(redacted)).toEqual(redacted)
    const plain = reference("git@github.com:acme/repo.git")
    expect(redactReferenceInfo(plain)).toBe(plain)
  })

  test("redacts package plugin targets and their failure text", () => {
    const target = "git+https://user:plugin-pass@github.com/acme/plugin.git"
    const plugin: Plugin.Info = {
      source: { type: "package", target },
      features: { server: true },
      state: { status: "failed", error: `Could not install ${target}`, ref: "err_1" },
    }
    const redacted = "git+https://%5Bredacted%5D:%5Bredacted%5D@github.com/acme/plugin.git"

    expect(redactPluginInfo(plugin)).toEqual({
      source: { type: "package", target: redacted },
      features: { server: true },
      state: { status: "failed", error: `Could not install ${redacted}`, ref: "err_1" },
    })
    const plain: Plugin.Info = {
      source: { type: "package", target: "acme-plugin" },
      features: {},
      state: { status: "active" },
    }
    expect(redactPluginInfo(plain)).toEqual(plain)
  })

  test("redacts the plugin's own target wherever its failure text quotes it", () => {
    const target = "git+https://us'er:pa'ss@github.com/acme/plugin.git"
    const plugin: Plugin.Info = {
      source: { type: "package", target },
      features: { server: true },
      state: { status: "failed", error: `fatal: could not read '${target}'`, ref: "err_1" },
    }
    const error = redactPluginInfo(plugin).state
    if (error.status !== "failed") throw new Error("Expected a failed plugin")

    expect(error.error).not.toContain("pa'ss")
    expect(error.error).not.toContain("us'er")
    expect(error.error).toContain("@github.com/acme/plugin.git")
  })

  test("redacts credentials in the failure text of any plugin", () => {
    const plugin: Plugin.Info = {
      source: { type: "package", target: "acme-plugin" },
      features: { server: true },
      state: {
        status: "failed",
        error: "Could not fetch https://user:registry-pass@registry.example.com/acme-plugin.tgz (404)",
        ref: "err_1",
      },
    }

    expect(redactPluginInfo(plugin).state).toEqual({
      status: "failed",
      error: "Could not fetch https://%5Bredacted%5D:%5Bredacted%5D@registry.example.com/acme-plugin.tgz (404)",
      ref: "err_1",
    })
  })

  test("redacts URLs, private keys and auth values quoted in free text", () => {
    const pem = privateKeyBlock("RSA")

    expect(
      redactText(
        `GET https://api.example.com/v1?api_key=query-key failed with Authorization: Bearer bearer-token, token=env-token mode=fast\n${pem}`,
      ),
    ).toBe(
      `GET https://api.example.com/v1?api_key=${REDACTED} failed with Authorization: Bearer ${REDACTED}, token=${REDACTED} mode=fast\n${REDACTED}`,
    )
    expect(redactText("Plugin failed to load")).toBe("Plugin failed to load")
    expect(redactText(`authorization: bearer lower-token; BASIC upper-token`)).toBe(
      `authorization: bearer ${REDACTED}; BASIC ${REDACTED}`,
    )
    expect(redactText(`password="a b c" secret='d e' mode="x y"`)).toBe(
      `password="${REDACTED}" secret='${REDACTED}' mode="x y"`,
    )
    expect(redactText(`detail="connection failed password=example" note='token=abc ok'`)).toBe(
      `detail="connection failed password=${REDACTED}" note='token=${REDACTED} ok'`,
    )
    expect(redactText(String.raw`detail="connection failed password=\"example value\" code=7" path="C:\tmp\x"`)).toBe(
      String.raw`detail="connection failed password=\"${REDACTED}\" code=7" path="C:\tmp\x"`,
    )
    expect(redactText(String.raw`detail="token=a\b mode=fast"`)).toBe(String.raw`detail="token=${REDACTED} mode=fast"`)
    expect(redactText(`detail="note='password=example' code=7"`)).toBe(`detail="note='password=${REDACTED}' code=7"`)
  })

  test("resolves the redacted plugin target a client lists back to the real one", () => {
    const secret = "git+https://user:plugin-pass@github.com/acme/plugin.git"
    const redacted = "git+https://%5Bredacted%5D:%5Bredacted%5D@github.com/acme/plugin.git"

    expect(resolvePluginTarget([secret, "acme-plugin"], redacted)).toEqual({ type: "found", target: secret })
    expect(resolvePluginTarget([secret, "acme-plugin"], "acme-plugin")).toEqual({
      type: "found",
      target: "acme-plugin",
    })
    expect(resolvePluginTarget([secret], secret)).toEqual({ type: "found", target: secret })
    // A target whose raw text equals another target's redacted form collides with it.
    expect(resolvePluginTarget([secret, redacted], redacted)).toEqual({ type: "ambiguous" })
    expect(resolvePluginTarget([secret, "git+https://other:pass@github.com/acme/plugin.git"], redacted)).toEqual({
      type: "ambiguous",
    })
    expect(resolvePluginTarget([secret], "other-plugin")).toEqual({ type: "missing" })
  })
})

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}
