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
const secretSuffixes = [
  "token",
  "authorization",
  "cookie",
  "apikey",
  "apikeys",
  "accesskey",
  "accesskeyid",
  "secretkey",
  "privatekey",
  "signingkey",
  "servicekey",
  "secret",
  "password",
  "passphrase",
  "credential",
  "credentials",
]
const secretQueryKeys = new Set(["key", "sig", "signature", "auth", "code"])
const pemPrivateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/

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
const variantPassthrough = new Set(["compaction", "encoding"])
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
  const settings = variant.settings === undefined ? undefined : redactRecord(variant.settings, variantPassthrough)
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
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(([key, child]) => [key, passthrough.has(key) ? child : redactValue(child, key)] as const)
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : (Object.fromEntries(next) as T)
}

function redactValue(value: unknown, key: string): unknown {
  if (preserved(value)) return value
  if (isSecretKey(key)) return REDACTED
  const normalized = normalizeKey(key)
  if (normalized.endsWith("headers")) return maskStrings(value)
  if (normalized === "tls" && isRecord(value)) return redactTls(value)
  if (normalized === "queryparams" || normalized === "query") return redactQuery(value)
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
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(([key, child]) => [key, redactTlsValue(child, key)] as const)
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : Object.fromEntries(next)
}

function redactTlsValue(value: unknown, key: string) {
  if (preserved(value)) return value
  if (key === "key" || key === "pfx") return REDACTED
  return redactValue(value, key)
}

function redactQuery(value: unknown) {
  if (!isRecord(value)) return redactUnknown(value)
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(
    ([key, child]) => [key, preserved(child) || !isSecretQueryKey(key) ? redactUnknown(child) : REDACTED] as const,
  )
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : Object.fromEntries(next)
}

function redactHeaders(headers: Readonly<Record<string, string>>) {
  const entries = Object.entries(headers)
  if (entries.length === 0) return headers
  const next = entries.map(([key]) => [key, REDACTED] as const)
  return next.every(([, value], index) => value === entries[index]?.[1]) ? headers : Object.fromEntries(next)
}

function maskStrings(value: unknown): unknown {
  if (typeof value === "string") return REDACTED
  if (Array.isArray(value)) {
    if (value.length === 0) return value
    const next = value.map(maskStrings)
    return next.every((item, index) => item === value[index]) ? value : next
  }
  if (!isRecord(value)) return value
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(([key, child]) => [key, maskStrings(child)] as const)
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : Object.fromEntries(next)
}

function preserved(value: unknown) {
  return (
    value === undefined || value === null || value === "" || typeof value === "boolean" || typeof value === "number"
  )
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

function isSecretKey(key: string) {
  const normalized = normalizeKey(key)
  return (
    secretKeys.has(normalized) ||
    normalized.startsWith("secret") ||
    secretSuffixes.some((suffix) => normalized.endsWith(suffix))
  )
}

function isSecretQueryKey(rawKey: string) {
  const decoded = rawKey.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  return secretQueryKeys.has(normalizeKey(decoded)) || isSecretKey(decoded)
}

function hasSensitiveUrl(value: string) {
  const trimmed = value.trim()
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false
  if (URL.canParse(trimmed)) {
    const url = new URL(trimmed)
    return url.username !== "" || url.password !== "" || Array.from(url.searchParams.keys()).some(isSecretQueryKey)
  }
  const rest = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
  const authority = rest.split(/[/?#]/)[0] ?? ""
  if (authority.includes("@")) return true
  const queryIndex = rest.indexOf("?")
  if (queryIndex === -1) return false
  const hashIndex = rest.indexOf("#", queryIndex)
  const query = rest.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex)
  return query.split("&").some((pair) => isSecretQueryKey(pair.split("=")[0] ?? ""))
}

function hasPemPrivateKey(value: string) {
  return pemPrivateKey.test(value)
}
