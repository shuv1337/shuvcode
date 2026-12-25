export * as McpLaunch from "./launch.js"

import { createHash, timingSafeEqual } from "node:crypto"
import type { Mcp } from "@opencode/schema/mcp"
import { redactString, redactText } from "@opencode/util/redact"
import type { Schema } from "effect"
import { canonicalJson } from "../util/canonical-json.js"
import { McpTarget } from "./target.js"

/**
 * Derives the structural runtime launch summary for `GET /api/mcp`.
 * Omits CLI argument text, environment values, header values, URL path/query/fragment/credentials,
 * and OAuth secrets. Clients verifying exact launch equality must call `experimental.mcp.matches`.
 */
export function fromTarget(target: McpTarget.Target, directory: string): Mcp.Launch | undefined {
  if (target.type === "local") {
    return {
      type: "local",
      command: redactText(redactString(target.command)),
      argCount: target.args.length,
      cwd: redactText(McpTarget.resolveCwd(directory, target.config.cwd)),
      envKeys: sortedKeys(target.config.environment),
    }
  }
  // Omit launch summary for non-hierarchical schemes that have no origin, avoiding opaque URL leaks.
  if (target.url.origin === "null") return undefined
  return {
    type: "remote",
    origin: target.url.origin,
    queryKeys: sortedUnique(target.url.searchParams.keys()),
    headerKeys: sortedLowerKeys(target.config.headers),
    ...(target.config.identity ? { identity: redactText(target.config.identity) } : {}),
  }
}

/**
 * Compares two parsed targets for exact effective launch equality inside the daemon without exposing
 * secrets. Non-launch metadata (`disabled`, `codemode`, `timeout`, `protocol`, `pool`) is ignored so
 * callers without runtime/transport options can still match an identically launched server.
 */
export function matches(active: McpTarget.Target, candidate: McpTarget.Target, directory: string): boolean {
  if (active.type !== candidate.type) return false
  return timingSafeEqual(digest(active, directory), digest(candidate, directory))
}

function digest(target: McpTarget.Target, directory: string) {
  return createHash("sha256").update(canonicalLaunch(target, directory)).digest()
}

function canonicalLaunch(target: McpTarget.Target, directory: string) {
  if (target.type === "local") {
    return canonicalJson({
      type: "local",
      command: target.command,
      args: [...target.args],
      cwd: McpTarget.resolveCwd(directory, target.config.cwd),
      environment: target.config.environment ?? {},
    })
  }
  return canonicalJson({
    type: "remote",
    url: target.url.href,
    headers: canonicalHeaders(target.config.headers),
    oauth: canonicalOAuth(target.config.oauth),
    identity: target.config.identity || null,
  })
}

// Mirrors Fetch `RequestInit.headers` / `Headers`: HTTP header names are case-insensitive and duplicate
// names differing only by case fold in insertion order joined by `, `.
function canonicalHeaders(headers: Readonly<Record<string, string>> | undefined): Array<[string, string]> {
  if (!headers) return []
  const folded = new Map<string, string>()
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    folded.set(lower, folded.has(lower) ? `${folded.get(lower)}, ${value}` : value)
  }
  return Array.from(folded.entries()).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function canonicalOAuth(oauth: Mcp.RemoteConfig["oauth"]): Schema.Json {
  if (oauth === false) return false
  return {
    client_id: oauth?.client_id ?? null,
    client_secret: oauth?.client_secret ?? null,
    scope: oauth?.scope ?? null,
    callback_port: oauth?.callback_port ?? null,
    redirect_uri: oauth?.redirect_uri ?? null,
    auth_server_metadata_url: oauth?.auth_server_metadata_url ?? null,
  } satisfies Record<keyof Mcp.OAuthConfig, Schema.Json>
}

function sortedUnique(values: Iterable<string>) {
  return Array.from(new Set(values)).toSorted()
}

function sortedKeys(record: Readonly<Record<string, string>> | undefined) {
  return record ? sortedUnique(Object.keys(record)) : []
}

function sortedLowerKeys(record: Readonly<Record<string, string>> | undefined) {
  return record ? sortedUnique(Object.keys(record).map((key) => key.toLowerCase())) : []
}
