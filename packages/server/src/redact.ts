import type { Model } from "@opencode/core/model"
import type { Provider } from "@opencode/core/provider"

export const REDACTED = "[redacted]"

const secretKeys = new Set([
  "apikey",
  "servicekey",
  "accesskey",
  "accesskeyid",
  "privatekey",
  "signingkey",
  "secret",
  "password",
  "passphrase",
  "credential",
  "credentials",
])
const secretSuffixes = ["token", "authorization", "cookie", "apikey", "accesskey", "secretkey", "privatekey"]
const pemPrivateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/

const providerPassthrough = new Set([
  "timeout",
  "headerTimeout",
  "chunkTimeout",
  "compaction",
  "cache",
  "transport",
  "encoding",
])
const modelPassthrough = new Set(["compaction", "cache", "encoding"])
const noPassthrough: ReadonlySet<string> = new Set()

export function redactProvider(provider: Provider.Info): Provider.Info {
  const settings = provider.settings === undefined ? undefined : redactRecord(provider.settings, providerPassthrough)
  const headers = provider.headers === undefined ? undefined : redactHeaders(provider.headers)
  const body = provider.body === undefined ? undefined : redactRecord(provider.body)
  if (settings === provider.settings && headers === provider.headers && body === provider.body) return provider
  return {
    ...provider,
    ...(settings === undefined ? {} : { settings }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
  }
}

export function redactModel(model: Model.Info): Model.Info {
  const settings = model.settings === undefined ? undefined : redactRecord(model.settings, modelPassthrough)
  const headers = model.headers === undefined ? undefined : redactHeaders(model.headers)
  const body = model.body === undefined ? undefined : redactRecord(model.body)
  const variants = redactVariants(model.variants)
  if (settings === model.settings && headers === model.headers && body === model.body && variants === model.variants)
    return model
  return {
    ...model,
    ...(settings === undefined ? {} : { settings }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
    variants,
  }
}

function redactVariants(variants: Model.Info["variants"]) {
  const next = variants.map(redactVariant)
  return next.every((variant, index) => variant === variants[index]) ? variants : next
}

function redactVariant(variant: Model.Info["variants"][number]): Model.Info["variants"][number] {
  const settings = variant.settings === undefined ? undefined : redactRecord(variant.settings, modelPassthrough)
  const headers = variant.headers === undefined ? undefined : redactHeaders(variant.headers)
  const body = variant.body === undefined ? undefined : redactRecord(variant.body)
  if (settings === variant.settings && headers === variant.headers && body === variant.body) return variant
  return {
    ...variant,
    ...(settings === undefined ? {} : { settings }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
  }
}

function redactRecord<T extends Readonly<Record<string, unknown>>>(
  value: T,
  passthrough: ReadonlySet<string> = noPassthrough,
): T {
  const next: Record<string, unknown> = {}
  let changed = false
  for (const [key, child] of Object.entries(value)) {
    const redacted = passthrough.has(key) ? child : redactValue(child, key)
    if (redacted !== child) changed = true
    next[key] = redacted
  }
  return changed ? (next as T) : value
}

function redactValue(value: unknown, key: string): unknown {
  if (preserved(value)) return value
  if (isSecretKey(key)) return REDACTED
  const normalized = normalizeKey(key)
  if (normalized === "headers") return maskStrings(value)
  if (normalized === "tls" && isRecord(value)) return redactTls(value)
  return redactUnknown(value)
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") return redactString(value)
  if (Array.isArray(value)) return redactArray(value)
  if (isRecord(value)) return redactRecord(value)
  return value
}

function redactArray(value: readonly unknown[]) {
  const next = value.map(redactUnknown)
  return next.every((item, index) => item === value[index]) ? value : next
}

function redactString(value: string) {
  return hasSensitiveUrl(value) || hasPemPrivateKey(value) ? REDACTED : value
}

function redactTls(value: Readonly<Record<string, unknown>>) {
  const key = value.key !== undefined && value.key !== null ? REDACTED : value.key
  const passphrase = value.passphrase !== undefined && value.passphrase !== null ? REDACTED : value.passphrase
  const cert = typeof value.cert === "string" && hasPemPrivateKey(value.cert) ? REDACTED : value.cert
  if (key === value.key && passphrase === value.passphrase && cert === value.cert) return value
  return {
    ...value,
    ...(key === value.key ? {} : { key }),
    ...(passphrase === value.passphrase ? {} : { passphrase }),
    ...(cert === value.cert ? {} : { cert }),
  }
}

function redactHeaders(headers: Readonly<Record<string, string>>) {
  return Object.fromEntries(Object.keys(headers).map((key) => [key, REDACTED]))
}

function maskStrings(value: unknown): unknown {
  if (typeof value === "string") return REDACTED
  if (Array.isArray(value)) return value.map(maskStrings)
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskStrings(child)]))
  return value
}

function preserved(value: unknown) {
  return value === undefined || value === null || value === "" || typeof value === "boolean"
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

function isSecretKey(key: string) {
  const normalized = normalizeKey(key)
  return secretKeys.has(normalized) || secretSuffixes.some((suffix) => normalized.endsWith(suffix))
}

function hasSensitiveUrl(value: string) {
  if (!/^(https?|wss?):\/\//i.test(value)) return false
  if (URL.canParse(value)) {
    const url = new URL(value)
    return url.username !== "" || url.password !== "" || Array.from(url.searchParams.keys()).some(isSecretKey)
  }
  const rest = value.replace(/^(https?|wss?):\/\//i, "")
  const authority = rest.split(/[/?#]/)[0] ?? ""
  if (authority.includes("@")) return true
  const query = rest.split("#")[0]?.split("?")[1]
  if (!query) return false
  return query.split("&").some((pair) => isSecretKey(pair.split("=")[0] ?? ""))
}

function hasPemPrivateKey(value: string) {
  return pemPrivateKey.test(value)
}
