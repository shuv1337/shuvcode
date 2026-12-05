import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Provider } from "@opencode/core/provider"
import { Plugin } from "@opencode/plugin/effect"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Deferred, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createRoutes } from "../src/routes"
import { serveRoutes } from "./fixture/routes"

it.live(
  "catalog reads answer while plugins are still activating",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-provider-endpoints-")
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const context = yield* Layer.build(
        createRoutes({
          password: "secret",
          database: { path: ":memory:" },
          models: { fetch: false },
          fs: { filewatcher: false },
          config: {
            directory: tmp.path,
            project: false,
            content: JSON.stringify({
              providers: {
                custom: {
                  name: "Configured Custom Provider",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { apiKey: "secret" },
                  models: { chat: {} },
                },
              },
              agents: { reviewer: { description: "Reviews changes" } },
            }),
          },
        }).pipe(Layer.provide(HttpServer.layerServices)),
      )
      const sdk = Context.get(context, SdkPlugins.Service)
      yield* sdk.register(
        Plugin.define({
          id: "slow-plugin",
          effect: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
            }),
        }),
      )
      const handler = Context.get(context, HttpRouter.HttpRouter)
        .asHttpEffect()
        .pipe(HttpEffect.toWebHandlerWith(context))
      const request = (method: "GET" | "POST", route: string) =>
        Effect.promise((signal) => {
          const url = new URL(route, "http://opencode.local")
          url.searchParams.set("location[directory]", tmp.path)
          return handler(
            new Request(url, {
              method,
              headers: { authorization: `Basic ${btoa("opencode:secret")}` },
              signal,
            }),
          )
        })
      // Config providers and agents activate after SDK plugins. Reads return the current snapshot without waiting,
      // and clients refresh on the matching *.updated events.
      yield* request("GET", "/api/provider").pipe(Effect.timeout("2 seconds"))
      yield* Deferred.await(started)
      for (const route of ["/api/provider", "/api/agent", "/api/model", "/api/skill", "/api/integration"]) {
        const response = yield* request("GET", route).pipe(Effect.timeout("2 seconds"))
        expect(response.status).toBe(200)
      }
      const list = yield* request("GET", "/api/provider").pipe(Effect.timeout("2 seconds"))
      expect(yield* Effect.promise(() => list.json())).toMatchObject({
        location: { directory: tmp.path },
        data: expect.not.arrayContaining([expect.objectContaining({ id: "custom" })]),
      })
      const get = yield* request("GET", "/api/provider/custom").pipe(Effect.timeout("2 seconds"))
      expect(get.status).toBe(404)
      expect(yield* Effect.promise(() => get.json())).toMatchObject({
        _tag: "ProviderNotFoundError",
        providerID: "custom",
      })
      yield* Deferred.succeed(release, undefined)
    }),
  15_000,
)

it.live(
  "catalog routes redact provider secrets while Core keeps them",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-provider-redact-")))
      const secrets = [
        "provider-api-secret",
        "provider-tls-key-secret",
        "provider-header-secret",
        "provider-custom-header-secret",
        "provider-body-token-secret",
      ]
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            providers: {
              custom: {
                name: "Configured Custom Provider",
                package: "@opencode/ai/providers/openai-compatible",
                settings: {
                  apiKey: "provider-api-secret",
                  baseURL: "https://gateway.example.com/v1",
                  tls: { cert: "client-certificate", key: "provider-tls-key-secret" },
                },
                headers: {
                  Authorization: "Bearer provider-header-secret",
                  "X-Custom": "provider-custom-header-secret",
                },
                body: { token: "provider-body-token-secret" },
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
      const url = new URL("/api/provider", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const text = yield* Effect.promise(() => server.fetch(url)).pipe(
        Effect.flatMap((r) => Effect.promise(() => r.text())),
      )
      for (const secret of secrets) expect(text).not.toContain(secret)

      const response = yield* Effect.promise(() => server.fetch(url))
      const body = (yield* Effect.promise(() => response.json())) as {
        data: Array<{
          id: string
          settings?: Record<string, unknown>
          headers?: Record<string, string>
          body?: Record<string, unknown>
        }>
      }
      const custom = body.data.find((provider) => provider.id === "custom")
      expect(custom?.settings?.["apiKey"]).toBe("[redacted]")
      expect(custom?.settings?.["baseURL"]).toBe("https://gateway.example.com/v1")
      expect(custom?.settings?.["tls"]).toEqual({ cert: "client-certificate", key: "[redacted]" })
      expect(custom?.headers).toEqual({ Authorization: "[redacted]", "X-Custom": "[redacted]" })
      expect(custom?.body).toEqual({ token: "[redacted]" })

      const singleUrl = new URL("/api/provider/custom", "http://opencode.local")
      singleUrl.searchParams.set("location[directory]", tmp.path)
      const single = yield* Effect.promise(() => server.fetch(singleUrl))
      expect(single.status).toBe(200)
      const singleText = yield* Effect.promise(() => single.text())
      for (const secret of secrets) expect(singleText).not.toContain(secret)

      const locations = Context.get(server.context, LocationServiceMap.Service)
      const ref = LocationServiceMap.canonical(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }))
      const providers = yield* Provider.Service.pipe(Effect.provide(locations.get(ref)))
      const core = yield* providers.get(Provider.ID.make("custom"))
      expect(core?.settings?.apiKey).toBe("provider-api-secret")
      expect(core?.settings?.tls?.key).toBe("provider-tls-key-secret")
      expect(core?.headers?.["Authorization"]).toBe("Bearer provider-header-secret")
      expect(core?.body?.["token"]).toBe("provider-body-token-secret")
    }),
  15_000,
)
