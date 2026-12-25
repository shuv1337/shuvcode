export * as McpLaunch from "./launch.js"

import type { Mcp } from "@opencode/schema/mcp"
import { Hash } from "@opencode/util/hash"
import { isSecretKey, isSecretQueryKey, normalizeKey } from "@opencode/util/redact"
import { McpTarget } from "./target.js"

// Secret-named keys that hold numeric limits, matching packages/server/src/redact.ts.
const limitKey =
  /^max(?:input|output|completion|context|prompt|total|new|thinking)?tokens?$|^minp$|(?:limit|count|budget|timeout|ttl)$/

// Boolean flag prefixes (such as `--no-token`) that do not consume the following argument as a secret value.
const booleanFlagPrefix = /^(?:no|enable|disable|with|without|use|skip|allow|require)-/i

// High-confidence standalone credential formats that should never leak even as positional arguments.
const knownSecretToken =
  /^(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/

const pemPrivateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const urlPattern = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi
const bearerPattern = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)/gi
const assignmentPattern = /\b([A-Za-z][\w.-]*)=(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^\s"'&,;#]+))/g
const headerLinePattern = /^([A-Za-z0-9-]+)\s*:\s*(.*)$/
const alreadyRedacted = /^\[redacted(?::[0-9a-f]{16})?\]$|^redacted-[0-9a-f]{16}$/
const envKeyPattern = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const flagNamePattern = /^[A-Za-z][A-Za-z0-9_.-]*$/

/**
 * Derives the secret-safe effective runtime launch identity for a parsed MCP target.
 * Non-secret arguments stay readable (e.g. `--profile work` vs `--profile personal`) while any secret values
 * are stripped or replaced with a deterministic hash placeholder so distinct secret values do not collide.
 */
export function fromTarget(target: McpTarget.Target, directory: string): Mcp.Launch {
  if (target.type === "local") {
    return {
      type: "local",
      command: sanitizeStandalone(target.command),
      args: sanitizeArgs(target.args),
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

export function sanitizeArgs(args: ReadonlyArray<string>): string[] {
  const result: string[] = []
  let afterSeparator = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--" && !afterSeparator) {
      afterSeparator = true
      result.push(arg)
      continue
    }
    if (afterSeparator || pemPrivateKey.test(arg)) {
      result.push(sanitizeStandalone(arg))
      continue
    }
    const eq = arg.indexOf("=")
    if (eq > 0) {
      result.push(sanitizeKeyValueArg(arg, eq))
      continue
    }
    const kind = flagKind(arg)
    if (kind !== "none") {
      result.push(arg)
      const next = args[i + 1]
      if (next !== undefined && next !== "--") {
        result.push(kind === "header" ? redactHeaderValue(next) : next === "" ? "" : masked(next))
        i++
      }
      continue
    }
    result.push(sanitizeStandalone(arg))
  }
  return result
}

function normalizeUrl(url: URL) {
  const clean = new URL(url)
  clean.username = ""
  clean.password = ""
  clean.search = ""
  clean.hash = ""
  return clean.toString()
}

function sortedUnique(values: Iterable<string>) {
  return Array.from(new Set(values)).toSorted()
}

function sortedKeys(record: Readonly<Record<string, string>> | undefined) {
  return record ? sortedUnique(Object.keys(record)) : []
}

function masked(secret: string) {
  return `[redacted:${Hash.sha256(`mcp-launch-arg\0${secret}`).slice(0, 16)}]`
}

function maskedUrlToken(secret: string) {
  return `redacted-${Hash.sha256(`mcp-launch-arg\0${secret}`).slice(0, 16)}`
}

function isSecretFlagName(name: string) {
  const normalized = normalizeKey(name)
  return isSecretKey(name) && !limitKey.test(normalized)
}

function isHeaderFlag(flag: string) {
  if (flag === "-H") return true
  if (flag.startsWith("--")) {
    const lower = flag.slice(2).toLowerCase()
    return lower === "header" || lower === "headers"
  }
  if (flag.startsWith("-") && flag.length > 2) {
    const lower = flag.slice(1).toLowerCase()
    return lower === "header" || lower === "headers"
  }
  return false
}

function flagKind(flag: string): "none" | "secret" | "header" {
  if (isHeaderFlag(flag)) return "header"
  const name = flag.startsWith("--")
    ? flag.slice(2)
    : flag.startsWith("-") && flag.length > 2
      ? flag.slice(1)
      : undefined
  if (!name || !flagNamePattern.test(name) || booleanFlagPrefix.test(name)) return "none"
  return isSecretFlagName(name) ? "secret" : "none"
}

function sanitizeKeyValueArg(arg: string, eq: number) {
  const left = arg.slice(0, eq)
  const right = arg.slice(eq + 1)
  if (isHeaderFlag(left)) return `${left}=${redactHeaderValue(right)}`
  const rawName = left.startsWith("--")
    ? left.slice(2)
    : left.startsWith("-") && left.length > 2
      ? left.slice(1)
      : undefined
  const name = rawName && flagNamePattern.test(rawName) ? rawName : envKeyPattern.test(left) ? left : undefined
  if (name && isSecretFlagName(name)) {
    if (right === "" || alreadyRedacted.test(right)) return arg
    if (booleanFlagPrefix.test(name) && /^(?:true|false)$/i.test(right)) return arg
    return `${left}=${masked(right)}`
  }
  return `${left}=${sanitizeStandalone(right)}`
}

function redactHeaderValue(value: string) {
  if (value === "" || alreadyRedacted.test(value)) return value
  const match = headerLinePattern.exec(value)
  if (match && !match[2]!.startsWith("//")) {
    const raw = match[2]!
    if (raw === "" || alreadyRedacted.test(raw)) return value
    return `${match[1]}: ${masked(raw)}`
  }
  return masked(value)
}

function sanitizeStandalone(value: string) {
  if (value === "" || alreadyRedacted.test(value)) return value
  if (pemPrivateKey.test(value) || knownSecretToken.test(value)) return masked(value)
  const header = headerLinePattern.exec(value)
  if (header && !header[2]!.startsWith("//") && isSecretFlagName(header[1]!)) {
    const raw = header[2]!
    if (raw === "" || alreadyRedacted.test(raw)) return value
    return `${header[1]}: ${masked(raw)}`
  }
  return sanitizeInline(value)
}

function sanitizeInline(value: string) {
  return value
    .replace(urlPattern, sanitizeUrl)
    .replace(bearerPattern, (match, scheme: string, token: string) =>
      alreadyRedacted.test(token) ? match : `${scheme} ${masked(token)}`,
    )
    .replace(
      assignmentPattern,
      (match, key: string, doubleQuoted?: string, singleQuoted?: string, bare?: string) => {
        if (!isSecretFlagName(key)) return match
        const raw = doubleQuoted ?? singleQuoted ?? bare ?? ""
        if (raw === "" || alreadyRedacted.test(raw)) return match
        if (doubleQuoted !== undefined) return `${key}="${masked(raw)}"`
        if (singleQuoted !== undefined) return `${key}='${masked(raw)}'`
        return `${key}=${masked(raw)}`
      },
    )
}

function sanitizeUrl(raw: string) {
  const parsed = URL.parse(raw)
  if (!parsed) return looksSensitiveUrl(raw) ? masked(raw) : raw
  const hasSecretQuery = Array.from(parsed.searchParams.keys()).some(isSecretQueryKey)
  const rawHash = parsed.hash.slice(1)
  const sanitizedHash = rawHash ? sanitizeInline(rawHash) : ""
  const hasSecretHash = rawHash !== "" && sanitizedHash !== rawHash
  if (parsed.username === "" && parsed.password === "" && !hasSecretQuery && !hasSecretHash) return raw
  if (parsed.username !== "" && !alreadyRedacted.test(parsed.username))
    parsed.username = maskedUrlToken(parsed.username)
  if (parsed.password !== "" && !alreadyRedacted.test(parsed.password))
    parsed.password = maskedUrlToken(parsed.password)
  for (const key of new Set(parsed.searchParams.keys())) {
    if (!isSecretQueryKey(key)) continue
    const values = parsed.searchParams.getAll(key)
    parsed.searchParams.delete(key)
    for (const item of values)
      parsed.searchParams.append(key, item === "" || alreadyRedacted.test(item) ? item : maskedUrlToken(item))
  }
  if (hasSecretHash) parsed.hash = `#${sanitizedHash}`
  return parsed.toString()
}

function looksSensitiveUrl(value: string) {
  const rest = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  const authority = rest.split(/[/?#]/)[0] ?? ""
  if (authority.includes("@")) return true
  const queryIndex = rest.indexOf("?")
  if (queryIndex === -1) return false
  const hashIndex = rest.indexOf("#", queryIndex)
  const query = rest.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex)
  return query.split("&").some((pair) => isSecretQueryKey(pair.split("=")[0] ?? ""))
}
