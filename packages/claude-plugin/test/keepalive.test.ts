import { expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Credential } from "@opencode/schema/credential"
import { Effect } from "effect"
import { refreshSavedLogins } from "../src/keepalive.js"
import { methodID } from "../src/oauth.js"

type Integration = Pick<Context["integration"], "get" | "connection">
type Connection = Parameters<Integration["connection"]["resolve"]>[0]

const credential = (id: string) => ({ type: "credential", id, label: `${id}@example.test` }) as unknown as Connection

const fixture = (connections: Connection[], fail: ReadonlySet<string> = new Set()) => {
  const resolved: string[] = []
  const integration = {
    get: () => Effect.succeed({ data: { connections } }),
    connection: {
      active: () => Effect.succeed(connections[0]),
      resolve: (connection: Connection) =>
        Effect.suspend(() => {
          const id = connection.type === "credential" ? connection.id : connection.name
          resolved.push(id)
          return fail.has(id)
            ? Effect.fail(new Error("refresh rejected"))
            : Effect.succeed(Credential.OAuth.make({ type: "oauth", methodID, access: id, refresh: id, expires: 0 }))
        }),
      status: () => Effect.void,
    },
  } as unknown as Integration
  return { integration, resolved }
}

test("every saved login resolves, including inactive ones; env connections are left alone", async () => {
  const env = { type: "env", name: "CLAUDE_CODE_OAUTH_TOKEN" } as unknown as Connection
  const { integration, resolved } = fixture([credential("active"), credential("backup"), env])
  await Effect.runPromise(refreshSavedLogins(integration))
  expect(resolved).toEqual(["active", "backup"])
})

test("one failed login does not stop the others", async () => {
  const { integration, resolved } = fixture([credential("broken"), credential("backup")], new Set(["broken"]))
  await Effect.runPromise(refreshSavedLogins(integration))
  expect(resolved).toEqual(["broken", "backup"])
})

test("a missing integration is a no-op", async () => {
  const integration = {
    get: () => Effect.fail(new Error("Integration not found: anthropic")),
    connection: { resolve: () => Effect.die("must not resolve") },
  } as unknown as Integration
  await Effect.runPromise(refreshSavedLogins(integration))
})
