import { describe, expect, test } from "bun:test"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Schema } from "effect"
import { freeze } from "immer"
import { REDACTED, redactModel, redactProvider } from "../src/redact"

const providerID = Provider.ID.make("custom")
const modelID = Model.ID.make("chat")

const info = (settings: Provider.Settings, headers?: Record<string, string>, body?: Record<string, unknown>) =>
  freeze<Provider.Info>(
    {
      id: providerID,
      name: "Custom",
      activation: "auto",
      package: "@opencode/ai/providers/openai-compatible",
      settings,
      ...(headers === undefined ? {} : { headers }),
      ...(body === undefined ? {} : { body }),
    },
    true,
  )

describe("redactProvider", () => {
  test("redacts the secret matrix from deeply frozen settings, headers and body", () => {
    const provider = info(
      {
        apiKey: "sk-api",
        api_key: "sk-api-snake",
        gatewayApiKey: "sk-gateway",
        authToken: "auth-token",
        accessToken: "access-token",
        token: "token",
        serviceKey: "service-key",
        credentials: { accessKeyId: "access-id", secretAccessKey: "secret-access", sessionToken: "session-token" },
        password: "password",
        passphrase: "passphrase",
        tls: { cert: "client-certificate", key: "client-key", passphrase: "tls-passphrase" },
        baseURL: "https://api.example.com/v1",
      },
      { Authorization: "Bearer header-secret", "X-Custom": "custom-secret" },
      {
        token: "body-token",
        nested: { apiKey: "nested-key" },
        queryParams: { api_key: "sk-query" },
        headers: { Authorization: "Bearer body-header-secret", "X-Api-Key": "body-header-key" },
        max_tokens: 1024,
      },
    )

    const result = redactProvider(provider)

    expect(result).not.toBe(provider)
    expect(result.settings?.apiKey).toBe(REDACTED)
    expect(result.settings?.api_key).toBe(REDACTED)
    expect(result.settings?.gatewayApiKey).toBe(REDACTED)
    expect(result.settings?.authToken).toBe(REDACTED)
    expect(result.settings?.accessToken).toBe(REDACTED)
    expect(result.settings?.token).toBe(REDACTED)
    expect(result.settings?.serviceKey).toBe(REDACTED)
    expect(result.settings?.credentials).toBe(REDACTED)
    expect(result.settings?.password).toBe(REDACTED)
    expect(result.settings?.passphrase).toBe(REDACTED)
    expect(result.settings?.tls).toEqual({ cert: "client-certificate", key: REDACTED, passphrase: REDACTED })
    expect(result.settings?.baseURL).toBe("https://api.example.com/v1")
    expect(result.headers).toEqual({ Authorization: REDACTED, "X-Custom": REDACTED })
    expect(result.body?.token).toBe(REDACTED)
    expect(result.body?.nested).toEqual({ apiKey: REDACTED })
    expect(result.body?.queryParams).toEqual({ api_key: REDACTED })
    expect(result.body?.headers).toEqual({ Authorization: REDACTED, "X-Api-Key": REDACTED })
    expect(result.body?.max_tokens).toBe(1024)

    // The frozen input stays untouched.
    expect(provider.settings?.apiKey).toBe("sk-api")
    expect(provider.headers?.["Authorization"]).toBe("Bearer header-secret")
    expect(provider.body?.token).toBe("body-token")
    expect(Object.isFrozen(provider)).toBe(true)
    expect(Object.isFrozen(provider.settings)).toBe(true)
  })

  test("masks tls key and passphrase but keeps a certificate without a private key block", () => {
    const certificate = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"
    const withCertificate = redactProvider(info({ tls: { cert: certificate, key: "client-key" } }))
    expect(withCertificate.settings?.tls).toEqual({ cert: certificate, key: REDACTED })

    const withPrivateKey = redactProvider(
      info({
        tls: {
          cert: `${certificate}\n-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----`,
          key: "client-key",
          passphrase: "passphrase",
        },
      }),
    )
    expect(withPrivateKey.settings?.tls).toEqual({ cert: REDACTED, key: REDACTED, passphrase: REDACTED })
  })

  test("masks URL credentials and secret query parameters", () => {
    const provider = redactProvider(
      info({
        baseURL: "https://user:pass@gateway.example.com/v1",
        instanceUrl: "https://instance.example.com/v1?api_key=sk-instance",
      }),
    )

    expect(provider.settings?.baseURL).toBe(REDACTED)
    expect(provider.settings?.instanceUrl).toBe(REDACTED)
  })

  test("preserves non-secret values, keyless markers and template URLs", () => {
    const snowflake = "https://${SNOWFLAKE_ACCOUNT}.snowflakecomputing.com/api/v2/cortex/v1"
    const provider = freeze<Provider.Info>(
      {
        id: providerID,
        name: "Custom",
        activation: "auto",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: snowflake,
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
          promptCacheKey: "cache-key",
          timeout: 30_000,
          headerTimeout: false,
          chunkTimeout: 60_000,
          compaction: { type: "summary" },
          cache: { ttl: "5m", warming: false },
          transport: "http",
          encoding: "gzip",
        },
      },
      true,
    )

    const result = redactProvider(provider)

    expect(result).toBe(provider)
    expect(result.settings?.apiKey).toBe("")
    expect(result.settings?.apiKeyDisabled).toBe(false)
  })

  test("keeps a conventional certificate and returns unchanged providers by reference", () => {
    const provider = info({ baseURL: "https://api.example.com/v1", region: "us-east-1" })
    expect(redactProvider(provider)).toBe(provider)
  })

  test("encodes redacted providers", () => {
    const result = redactProvider(
      info(
        { apiKey: "sk-api", password: "hunter2-secret" },
        { Authorization: "Bearer header-secret" },
        { token: "body-token" },
      ),
    )
    expect(() => Schema.encodeSync(Provider.Info)(result)).not.toThrow()
    expect(JSON.stringify(result)).not.toContain("sk-api")
    expect(JSON.stringify(result)).not.toContain("hunter2-secret")
    expect(JSON.stringify(result)).not.toContain("header-secret")
    expect(JSON.stringify(result)).not.toContain("body-token")
  })
})

describe("redactModel", () => {
  const model = (overrides: Partial<Model.Info>) =>
    freeze<Model.Info>({ ...Model.Info.default(providerID, modelID), ...overrides }, true)

  test("redacts model and variant overlays from deeply frozen input", () => {
    const value = model({
      settings: { apiKey: "sk-model", password: "model-password", max_tokens: 1024 },
      headers: { Authorization: "Bearer model-header" },
      body: { token: "model-body-token", nested: { serviceKey: { id: "nested-key" } } },
      variants: [
        {
          id: Model.VariantID.make("fast"),
          settings: { accessKey: "variant-access", max_tokens: 512 },
          headers: { "X-Variant": "variant-header" },
          body: { credentials: { secretAccessKey: "variant-secret" } },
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
    expect(result.variants[0]?.headers).toEqual({ "X-Variant": REDACTED })
    expect(result.variants[0]?.body?.credentials).toBe(REDACTED)
    expect(result.variants[1]).toBe(value.variants[1])

    expect(value.settings?.apiKey).toBe("sk-model")
    expect(value.headers?.["Authorization"]).toBe("Bearer model-header")
    expect(Object.isFrozen(value)).toBe(true)
  })

  test("returns unchanged models by reference", () => {
    const value = model({})
    expect(redactModel(value)).toBe(value)
  })

  test("encodes redacted models", () => {
    const result = redactModel(
      model({
        settings: { apiKey: "sk-model" },
        headers: { Authorization: "Bearer model-header" },
        variants: [{ id: Model.VariantID.make("fast"), body: { token: "variant-token" } }],
      }),
    )
    expect(() => Schema.encodeSync(Model.Info)(result)).not.toThrow()
    expect(JSON.stringify(result)).not.toContain("sk-model")
    expect(JSON.stringify(result)).not.toContain("model-header")
    expect(JSON.stringify(result)).not.toContain("variant-token")
  })
})
