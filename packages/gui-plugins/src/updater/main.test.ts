import { expect, test } from "bun:test"
import type { MainContext } from "@opencode/plugin/gui/main"
import setup from "./main"

test("the disabled Shuvcode updater registers neither IPC nor a menubar contribution", async () => {
  const registrations: string[] = []
  const noop = () => undefined

  const storage: MainContext["storage"] = {
    store: (_key, options) => ({ value: options.initial, ready: () => true, set: noop, update: noop }),
    remove: noop,
  }

  const context: Partial<MainContext> = {
    app: { name: "shuvcode", packaged: false, platform: "desktop", channel: "dev", version: "2.4.2-shuv.3" },
    signal: new AbortController().signal,
    log: { write: noop },
    storage,
    onCleanup: noop,
    provide: (token) => {
      registrations.push(token.id)

      return { changed: noop, emit: noop, dispose: noop }
    },
    add: (token) => {
      registrations.push(token.id)

      return noop
    },
  }

  // SAFETY: the fixture supplies every context member used by setup before it registers the updater and menu.
  await setup(context as MainContext)
  expect(registrations).toEqual([])
})
