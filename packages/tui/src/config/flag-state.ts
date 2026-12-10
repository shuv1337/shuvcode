// Flag resolution for clients that decide for themselves, without the Solid config context the hooks in "./flag" need.
import { FlagResolve } from "@opencode/core/flag/resolve"
import type { ConfigFlag } from "@opencode/schema/config/flag"

type Experimental = Record<string, boolean> | undefined

/**
 * Feature flag `key` as Core resolves it from `OPENCODE_FLAGS` and the `experimental` settings of the caller's own
 * config documents, lowest priority first, rather than the server's config, so a client and the server can differ.
 * `source` is `env` when `OPENCODE_FLAGS` decided, which no setting overrides.
 */
export function resolveFlag(key: ConfigFlag.Key, documents: ReadonlyArray<Experimental>, channel: string) {
  return FlagResolve.resolve({
    entries: documents.map((experimental) => ({ type: "document", info: { experimental } })),
    channel,
    overrides: process.env.OPENCODE_FLAGS,
  })[key]
}

/** Whether feature flag `key` is on for a client whose config is one document, as the TUI's is. */
export function flagEnabled(key: ConfigFlag.Key, experimental: Experimental, channel: string) {
  return flagState(key, experimental, channel).enabled
}

/** As {@link flagEnabled}, with what decided it. */
export function flagState(key: ConfigFlag.Key, experimental: Experimental, channel: string) {
  return resolveFlag(key, [experimental], channel)
}
