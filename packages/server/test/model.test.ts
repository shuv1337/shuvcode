import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("lists configured models filtered by type", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-model-endpoint-")))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(tmp.path, "opencode.json"),
        JSON.stringify({
          providers: {
            custom: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { apiKey: "secret" },
              models: { chat: {} },
            },
          },
        }),
      ),
    )
    const server = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: tmp.path },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    yield* server.pluginsLoaded(tmp.path)
    const url = new URL("/api/model", "http://opencode.local")
    url.searchParams.set("location[directory]", tmp.path)
    const response = yield* Effect.promise(() => server.fetch(url))

    expect(response.status).toBe(200)
    const body: unknown = yield* Effect.promise(() => response.json())
    if (!isRecord(body) || !Array.isArray(body["data"])) throw new Error("Expected a model list response")
    expect(
      body["data"].some((model) => isRecord(model) && model["providerID"] === "custom" && model["id"] === "chat"),
    ).toBeTrue()

    url.searchParams.set("types", "image")
    const images = yield* Effect.promise(() => server.fetch(url))
    expect(images.status).toBe(200)
    const imageBody: unknown = yield* Effect.promise(() => images.json())
    if (!isRecord(imageBody) || !Array.isArray(imageBody["data"])) throw new Error("Expected a model list response")
    expect(imageBody["data"].some((model) => isRecord(model) && model["providerID"] === "custom")).toBeFalse()

    url.searchParams.append("types", "chat")
    const both = yield* Effect.promise(() => server.fetch(url))
    expect(both.status).toBe(200)
    const bothBody: unknown = yield* Effect.promise(() => both.json())
    if (!isRecord(bothBody) || !Array.isArray(bothBody["data"])) throw new Error("Expected a model list response")
    expect(bothBody["data"].some((model) => isRecord(model) && model["id"] === "chat")).toBeTrue()
  }),
)

it.live(
  "catalog routes redact model and provider secrets while Core keeps them",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-model-redact-")))
      const secrets = [
        "provider-api-secret",
        "provider-header-secret",
        "model-api-secret",
        "model-header-secret",
        "model-body-secret",
        "variant-settings-secret",
        "variant-header-secret",
        "variant-body-secret",
      ]
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            model: "custom/chat",
            providers: {
              custom: {
                package: "aisdk:@ai-sdk/openai-compatible",
                settings: { apiKey: "provider-api-secret" },
                headers: { Authorization: "Bearer provider-header-secret" },
                models: {
                  chat: {
                    settings: { apiKey: "model-api-secret" },
                    headers: { "X-Model": "model-header-secret" },
                    body: { token: "model-body-secret" },
                    variants: [
                      {
                        id: "fast",
                        settings: { accessKey: "variant-settings-secret" },
                        headers: { "X-Variant": "variant-header-secret" },
                        body: { token: "variant-body-secret" },
                      },
                    ],
                  },
                  inherit: {},
                },
              },
            },
          }),
        ),
      )
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/model", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const response = yield* Effect.promise(() => server.fetch(url))
      expect(response.status).toBe(200)
      const text = yield* Effect.promise(() => response.clone().text())
      for (const secret of secrets) expect(text).not.toContain(secret)

      const body = (yield* Effect.promise(() => response.json())) as {
        data: Array<{
          id: string
          providerID: string
          settings?: Record<string, unknown>
          headers?: Record<string, string>
          body?: Record<string, unknown>
          variants?: Array<{
            id: string
            settings?: Record<string, unknown>
            headers?: Record<string, string>
            body?: Record<string, unknown>
          }>
        }>
      }
      const chat = body.data.find((model) => model.providerID === "custom" && model.id === "chat")
      expect(chat?.settings?.["apiKey"]).toBe("[redacted]")
      expect(chat?.headers).toEqual({ Authorization: "[redacted]", "X-Model": "[redacted]" })
      expect(chat?.body?.["token"]).toBe("[redacted]")
      expect(chat?.variants?.[0]?.settings?.["accessKey"]).toBe("[redacted]")
      expect(chat?.variants?.[0]?.headers).toEqual({ "X-Variant": "[redacted]" })
      expect(chat?.variants?.[0]?.body?.["token"]).toBe("[redacted]")

      const inherit = body.data.find((model) => model.providerID === "custom" && model.id === "inherit")
      expect(inherit?.settings?.["apiKey"]).toBe("[redacted]")
      expect(inherit?.headers).toEqual({ Authorization: "[redacted]" })

      const defaultUrl = new URL("/api/model/default", "http://opencode.local")
      defaultUrl.searchParams.set("location[directory]", tmp.path)
      const defaultResponse = yield* Effect.promise(() => server.fetch(defaultUrl))
      expect(defaultResponse.status).toBe(200)
      const defaultText = yield* Effect.promise(() => defaultResponse.clone().text())
      for (const secret of secrets) expect(defaultText).not.toContain(secret)
      const defaultBody = (yield* Effect.promise(() => defaultResponse.json())) as {
        data?: { id: string; providerID: string; settings?: Record<string, unknown> }
      }
      expect(defaultBody.data?.id).toBe("chat")
      expect(defaultBody.data?.settings?.["apiKey"]).toBe("[redacted]")

      const locations = Context.get(server.context, LocationServiceMap.Service)
      const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }))
      const models = yield* Model.Service.pipe(Effect.provide(locations.get(ref)))
      const core = yield* models.get(Provider.ID.make("custom"), Model.ID.make("chat"))
      expect(core?.settings?.apiKey).toBe("model-api-secret")
      expect(core?.headers?.["X-Model"]).toBe("model-header-secret")
      expect(core?.body?.["token"]).toBe("model-body-secret")
      expect(core?.variants[0]?.settings?.accessKey).toBe("variant-settings-secret")

      const coreInherit = yield* models.get(Provider.ID.make("custom"), Model.ID.make("inherit"))
      expect(coreInherit?.settings?.apiKey).toBe("provider-api-secret")
      expect(coreInherit?.headers?.["Authorization"]).toBe("Bearer provider-header-secret")
    }),
  15_000,
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
