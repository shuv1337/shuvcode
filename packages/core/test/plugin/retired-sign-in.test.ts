import { expect } from "bun:test"
import { Effect } from "effect"
import { Credential } from "@opencode/core/credential"
import { Flag } from "@opencode/core/flag"
import { Integration } from "@opencode/core/integration"
import { ManagedPolicy } from "@opencode/core/managed-policy"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

// Shuvcode removed the Google (Solstice) and Nous Portal sign-ins. Their credentials stay in opencode.db after an
// upgrade, so Core has to keep working with them there.
const it = testEffect(PluginTestLayer)
const google = Integration.ID.make("google")
const nous = Integration.ID.make("nous")
const plan = Integration.ID.make("google-ai-plan")
const future = Date.now() + 86_400_000

const oauth = (methodID: string, access: string) =>
  Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make(methodID),
    access,
    refresh: `${access}-refresh`,
    expires: future,
    metadata: { email: "dev@example.com" },
  })

// Starts the bundled providers the way a release build does, over a catalog that offers Gemini with an API key.
const start = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  const providers = yield* Provider.Service
  yield* integrations.transform((editor) => {
    editor.update(google, (integration) => {
      integration.name = "Google"
    })
    editor.method.update({ integrationID: google, method: { type: "env", names: ["GEMINI_API_KEY"] } })
    editor.method.update({ integrationID: google, method: { type: "key" } })
  })
  yield* providers.transform((editor) => {
    editor.update(Provider.ID.make("google"), (provider) => {
      provider.integrationID = google
    })
    for (const id of ["gemini-4-hydrogen", "gemini-3.5-flash"])
      editor.models.update(Provider.ID.make("google"), Model.ID.make(id), () => {})
  })
  const host = yield* PluginHost.make(yield* Plugin.Service, "test")
  for (const entry of ProviderPlugins) {
    // SAFETY: PluginTestLayer provides the services these plugins read. The assertion
    // only hides requirements this test effect's type does not list.
    yield* (entry.effect(host) as Effect.Effect<void>).pipe(
      Effect.provide(Flag.testLayer([], { app: { channel: "latest" } })),
    )
  }
  return { integrations, providers, credentials: yield* Credential.Service }
})

const seedRetired = (credentials: Credential.Interface) =>
  Effect.gen(function* () {
    yield* credentials.create({ integrationID: nous, label: "Nous Portal", value: oauth("nous-device", "nous") })
    yield* credentials.create({ integrationID: google, label: "Google AI Pro", value: oauth("google-ai-pro", "pro") })
    // The newest sign-in is the selected one, as it was before the upgrade.
    return yield* credentials.create({
      integrationID: google,
      label: "Solstice",
      value: oauth("google-solstice", "solstice"),
    })
  })

const available = (providers: Provider.Interface) =>
  providers.available().pipe(Effect.map((list) => list.map((provider) => String(provider.id))))

it.effect("a leftover Solstice sign-in does not shadow a saved Gemini API key", () =>
  withEnv({ GEMINI_API_KEY: undefined }, () =>
    Effect.gen(function* () {
      const test = yield* start
      const key = yield* test.credentials.create({
        integrationID: google,
        label: "Gemini",
        value: Credential.Key.make({ type: "key", key: "gemini-key" }),
      })
      const solstice = yield* seedRetired(test.credentials)

      // The rows stay stored, and the selected one is still the Solstice sign-in.
      expect((yield* test.credentials.all()).map((credential) => credential.id)).toContain(solstice.id)
      expect((yield* test.credentials.list(google)).at(-1)?.id).toBe(solstice.id)

      const connection = yield* test.integrations.connection.active(google)
      expect(connection).toEqual({ type: "credential", id: key.id, label: "Gemini", method: "key" })
      expect(yield* test.integrations.connection.resolve(connection!)).toEqual({ type: "key", key: "gemini-key" })
      const listed = (yield* test.integrations.list()).find((integration) => integration.id === google)
      expect(listed?.connections).toEqual([connection!])
      expect(yield* available(test.providers)).toContain("google")
    }),
  ),
)

it.effect("a leftover Solstice sign-in leaves GEMINI_API_KEY in use", () =>
  withEnv({ GEMINI_API_KEY: "env-gemini-key" }, () =>
    Effect.gen(function* () {
      const test = yield* start
      yield* seedRetired(test.credentials)
      const connection = yield* test.integrations.connection.active(google)
      expect(connection).toEqual({ type: "env", name: "GEMINI_API_KEY" })
      expect(yield* test.integrations.connection.resolve(connection!)).toEqual({ type: "key", key: "env-gemini-key" })
      expect(yield* available(test.providers)).toContain("google")
    }),
  ),
)

it.effect("a leftover sign-in alone leaves Google and Nous unconnected instead of sending its token as a key", () =>
  withEnv({ GEMINI_API_KEY: undefined }, () =>
    Effect.gen(function* () {
      const test = yield* start
      yield* seedRetired(test.credentials)
      expect(yield* test.integrations.connection.active(google)).toBeUndefined()
      expect((yield* test.integrations.get(google))?.connections).toEqual([])
      expect(yield* test.integrations.connection.active(nous)).toBeUndefined()
      expect(yield* test.integrations.get(nous)).toBeUndefined()
      expect((yield* test.integrations.list()).map((integration) => String(integration.id))).not.toContain("nous")
      const providers = yield* available(test.providers)
      expect(providers).not.toContain("google")
      expect(providers).not.toContain("nous")
    }),
  ),
)

it.effect("a leftover Solstice sign-in does not affect the Google AI Ultra plan sign-in", () =>
  withEnv({ GEMINI_API_KEY: undefined }, () =>
    Effect.gen(function* () {
      const test = yield* start
      expect(yield* available(test.providers)).not.toContain("google-ai-plan")
      const signIn = yield* test.credentials.create({
        integrationID: plan,
        label: "dev@example.com",
        value: oauth("google", "plan-access"),
      })
      yield* seedRetired(test.credentials)
      const connection = yield* test.integrations.connection.active(plan)
      expect(connection).toEqual({ type: "credential", id: signIn.id, label: "dev@example.com", method: "oauth" })
      expect(yield* test.integrations.connection.resolve(connection!)).toMatchObject({
        type: "oauth",
        access: "plan-access",
      })
      const providers = yield* available(test.providers)
      expect(providers).toContain("google-ai-plan")
      expect(providers).not.toContain("google")
    }),
  ),
)

it.effect("a leftover Solstice sign-in does not distort managed policy account selection", () =>
  withEnv({ GEMINI_API_KEY: undefined }, () =>
    Effect.gen(function* () {
      const test = yield* start
      yield* test.credentials.create({
        integrationID: google,
        label: "Gemini",
        value: Credential.Key.make({ type: "key", key: "gemini-key", metadata: { orgID: "org_acme" } }),
      })
      yield* seedRetired(test.credentials)

      const accounts = ManagedPolicy.accounts(yield* test.credentials.all())
      expect(accounts.get("google")).toBe("org_acme")
      expect(accounts.has("nous")).toBe(false)

      const statements = [
        { action: "integration.use" as const, resource: "google", effect: "deny" as const, message: "Denied" },
        {
          action: "integration.use" as const,
          resource: "google#org_acme",
          effect: "allow" as const,
          message: "Allowed",
        },
      ]
      expect(
        ManagedPolicy.decision(
          statements,
          "integration.use",
          ManagedPolicy.integrationResource("google", accounts.get("google")),
        ),
      ).toBe("allow")
    }),
  ),
)

it.effect("Object.prototype integration IDs like constructor do not crash retired sign-in checks", () =>
  Effect.gen(function* () {
    const test = yield* start
    const protoID = Integration.ID.make("constructor")
    yield* test.integrations.transform((editor) => {
      editor.update(protoID, (integration) => {
        integration.name = "Constructor"
      })
      editor.method.update({
        integrationID: protoID,
        method: { type: "oauth", id: Integration.MethodID.make("oauth"), label: "OAuth" },
        authorize: () => Effect.die(new Error("unused")),
      })
    })
    const created = yield* test.credentials.create({
      integrationID: protoID,
      label: "Proto",
      value: oauth("oauth", "proto-access"),
    })
    expect(Credential.isRetired(created)).toBe(false)
    expect(yield* test.integrations.connection.active(protoID)).toEqual({
      type: "credential",
      id: created.id,
      label: "Proto",
      method: "oauth",
    })
    expect((yield* test.integrations.get(protoID))?.connections).toHaveLength(1)
    expect(ManagedPolicy.accounts(yield* test.credentials.all()).has("constructor")).toBe(true)
  }),
)
