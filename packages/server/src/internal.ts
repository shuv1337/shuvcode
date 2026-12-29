import type { Session } from "@opencode/core/session"
import { Context } from "effect"

export const InternalRequest = Context.Reference<boolean>("@opencode/server/InternalRequest", {
  defaultValue: () => false,
})

/** The calling session of an internal `opencode://` request, decoded by the internal gate. */
export const CodeModeCaller = Context.Reference<Session.ID | undefined>("@opencode/server/CodeModeCaller", {
  defaultValue: () => undefined,
})
