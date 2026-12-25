export * as McpLaunch from "./launch.js"

import { createHash, timingSafeEqual } from "node:crypto"
import type { Mcp } from "@opencode/schema/mcp"
import { redactString, redactUrl } from "@opencode/util/redact"
import type { Schema } from "effect"
import { canonicalJson } from "../util/canonical-json.js"
import { McpTarget } from "./target.js"

/**
 * Derives the strictly non-secret runtime launch summary for `GET /api/mcp`.
 * Never emits CLI argument values, environment values, header values, URL credentials/query/hash,
 * or OAuth secrets. Clients verifying exact launch equality must call `experimental.mcp.matches`.
 */
export function fromTarget(target: McpTarget.Target, directory: string): Mcp.Launch {
  if (target.type === "local") {
    return {
      type: "local",
      command: redactString(target.command),
      argCount: target.args.length,
      cwd: McpTarget.resolveCwd(directory, target.config.cwd),
      envKeys: sortedKeys(target.config.environment),
    }
  }
  return {
    type: "remote",
    url: normalizeUrl(target.url),
    queryKeys: sortedUnique(target.url.searchParams.keys()),
    headerKeys: sortedKeys(target.config.headers),
    ...(target.config.identity ? { identity: target.config.identity } : {}),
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
    headers: target.config.headers ?? {},
    oauth: canonicalOAuth(target.config.oauth),
    identity: target.config.identity || null,
  })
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

function normalizeUrl(url: URL) {
  const clean = new URL(url)
  clean.username = ""
  clean.password = ""
  clean.search = ""
  clean.hash = ""
  return redactString(redactUrl(clean.toString()))
}

function sortedUnique(values: Iterable<string>) {
  return Array.from(new Set(values)).toSorted()
}

function sortedKeys(record: Readonly<Record<string, string>> | undefined) {
  return record ? sortedUnique(Object.keys(record)) : []
}
