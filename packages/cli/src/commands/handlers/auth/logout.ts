import { intro, outro, spinner } from "@clack/prompts"
import type { IntegrationInfo, OpenCodeClient } from "@opencode/client"
import { isHiddenProvider } from "@opencode/util/hidden-provider"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { waitForPlugins } from "../../../services/plugin-startup"
import { handlePromptErrors, requireInteractive } from "../../../ui/prompt"
import { createClient, loadIntegrations, request } from "./shared"
import { chooseCredential, chooseIntegration } from "./account"

export default Runtime.handler(
  Commands.commands.auth.commands.logout,
  Effect.fn("cli.auth.logout")((input) =>
    logout({
      target: Option.getOrUndefined(input.target),
      credential: Option.getOrUndefined(input.credential),
    }).pipe(handlePromptErrors),
  ),
)

const findActiveCredentialByID = (integrations: IntegrationInfo[], target: string, credential: string) =>
  chooseIntegration(integrations, target).pipe(
    Effect.map((integration) => {
      const exact = integration.connections.find((c) => c.type === "credential" && c.id === credential)
      return exact?.type === "credential" ? Option.some({ integration, credentialID: exact.id }) : Option.none()
    }),
    Effect.orElseSucceed(() => Option.none()),
  )

const mergeStoredCredentials = Effect.fn("cli.auth.logout.stored")(function* (
  client: OpenCodeClient,
  integrations: IntegrationInfo[],
) {
  const stored = yield* request((signal) => client.credential.list({ signal }))
  // Retired sign-ins stay stored in opencode.db; include them in logout even after their connections leave Integration.
  const byID = new Map(integrations.map((integration) => [integration.id, integration]))
  const extra = new Map<string, IntegrationInfo["connections"]>()
  for (const item of stored) {
    if (isHiddenProvider(item.integrationID)) continue
    if (byID.get(item.integrationID)?.connections.some((c) => c.type === "credential" && c.id === item.id)) continue
    const list = extra.get(item.integrationID) ?? []
    list.push({ type: "credential", id: item.id, label: item.label, method: item.value.type })
    extra.set(item.integrationID, list)
  }
  const merged = integrations.map((integration) => {
    const added = extra.get(integration.id)
    if (!added) return integration
    extra.delete(integration.id)
    return { ...integration, connections: [...integration.connections, ...added] }
  })
  for (const [id, connections] of extra) merged.push({ id, name: id, methods: [], connections })
  return merged
})

const logout = Effect.fn("cli.auth.logout.run")(function* (input: { target?: string; credential?: string }) {
  if (!input.target)
    yield* requireInteractive("Pass an integration ID or name when running without an interactive terminal")
  if (!input.credential)
    yield* requireInteractive("Pass a credential ID or label when running without an interactive terminal")
  intro("Log out of an account")
  const client = yield* createClient()
  const active = yield* loadIntegrations(client)
  const direct =
    input.target && input.credential
      ? yield* findActiveCredentialByID(active, input.target, input.credential)
      : Option.none()
  const resolved = Option.isSome(direct)
    ? direct.value
    : yield* Effect.gen(function* () {
        const all = yield* mergeStoredCredentials(client, active)
        const integration = yield* chooseIntegration(all, input.target)
        const credentialID = yield* chooseCredential(integration, "log out", input.credential)
        return { integration, credentialID }
      })
  const progress = spinner()
  progress.start("Removing credential...")
  // Credentials are global, so removal runs in the global config Location; its plugins must be loaded for a sign-in
  // method to revoke the credential remotely first.
  const global = yield* Global.Service
  yield* waitForPlugins(client, global.config).pipe(Effect.ignore)
  yield* request((signal) => client.credential.remove({ credentialID: resolved.credentialID }, { signal })).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Removed account from ${resolved.integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Failed to remove credential", 1))),
  )
  outro("Done")
})
