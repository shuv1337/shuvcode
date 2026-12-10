import type { Model } from "@opencode/core/model"
import type { Provider } from "@opencode/core/provider"
import { Config } from "@opencode/schema/config"
import { Schema } from "effect"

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

type ConfigInfo = (typeof Config.Document.Encoded)["info"]
type ConfigProvider = NonNullable<ConfigInfo["providers"]>[string]
type ConfigMcpServer = NonNullable<NonNullable<ConfigInfo["mcp"]>["servers"]>[string]
type ConfigLsp = Exclude<NonNullable<ConfigInfo["lsp"]>, boolean>[string]
type ConfigFormatter = Exclude<NonNullable<ConfigInfo["formatter"]>, boolean>[string]
type ConfigReference = NonNullable<ConfigInfo["references"]>[string]
type ConfigPlugin = NonNullable<ConfigInfo["plugins"]>[number]

const encodeConfigDocument = Schema.encodeSync(Config.Document)
const decodeConfigDocument = Schema.decodeSync(Config.Document)

/**
 * Redacts the config documents a client reads. Core keeps the plaintext; config updates patch the file in place, so a
 * client never writes these placeholders back.
 */
export function redactConfigEntries(entries: readonly Config.Entry[]) {
  return entries.map((entry) => {
    if (entry.type !== "document") return entry
    const encoded = encodeConfigDocument(entry)
    return decodeConfigDocument({ ...encoded, info: redactConfigInfo(encoded.info) })
  })
}

function redactConfigInfo(info: ConfigInfo): ConfigInfo {
  return {
    ...info,
    ...(info.enterprise?.url === undefined
      ? {}
      : { enterprise: { ...info.enterprise, url: redactString(info.enterprise.url) } }),
    ...(info.agents === undefined
      ? {}
      : {
          agents: mapValues(info.agents, (agent) =>
            agent.request === undefined
              ? agent
              : { ...agent, request: { ...agent.request, ...redactOverlays(agent.request) } },
          ),
        }),
    ...(info.lsp === undefined || typeof info.lsp === "boolean" ? {} : { lsp: mapValues(info.lsp, redactLsp) }),
    ...(info.formatter === undefined || typeof info.formatter === "boolean"
      ? {}
      : { formatter: mapValues(info.formatter, redactFormatter) }),
    ...(info.mcp?.servers === undefined
      ? {}
      : { mcp: { ...info.mcp, servers: mapValues(info.mcp.servers, redactMcpServer) } }),
    ...(info.skills === undefined ? {} : { skills: info.skills.map(redactString) }),
    ...(info.instructions === undefined ? {} : { instructions: info.instructions.map(redactString) }),
    ...(info.references === undefined ? {} : { references: mapValues(info.references, redactReference) }),
    ...(info.plugins === undefined ? {} : { plugins: info.plugins.map(redactPlugin) }),
    ...(info.providers === undefined ? {} : { providers: mapValues(info.providers, redactConfigProvider) }),
  }
}

function redactConfigProvider(provider: ConfigProvider): ConfigProvider {
  return {
    ...provider,
    ...redactOverlays(provider, providerPassthrough),
    ...(provider.models === undefined
      ? {}
      : {
          models: mapValues(provider.models, (model) => ({
            ...model,
            ...redactOverlays(model, modelPassthrough),
            ...(model.variants === undefined
              ? {}
              : {
                  variants: model.variants.map((variant) => ({
                    ...variant,
                    ...redactOverlays(variant, variantPassthrough),
                  })),
                }),
          })),
        }),
  }
}

function redactOverlays<S extends Readonly<Record<string, unknown>>, B extends Readonly<Record<string, unknown>>>(
  value: {
    readonly settings?: S | undefined
    readonly headers?: Readonly<Record<string, string>> | undefined
    readonly body?: B | undefined
  },
  passthrough: ReadonlySet<string> = noPassthrough,
) {
  return {
    ...(value.settings === undefined ? {} : { settings: redactRecord(value.settings, passthrough) }),
    ...(value.headers === undefined ? {} : { headers: redactHeaders(value.headers) }),
    ...(value.body === undefined ? {} : { body: redactRecord(value.body) }),
  }
}

function redactMcpServer(server: ConfigMcpServer): ConfigMcpServer {
  if (server.type === "local")
    return {
      ...server,
      command: server.command.map(redactString),
      ...(server.environment === undefined ? {} : { environment: redactHeaders(server.environment) }),
    }
  return {
    ...server,
    url: redactString(server.url),
    ...(server.headers === undefined ? {} : { headers: redactMcpHeaders(server.headers) }),
    ...(server.oauth === undefined || server.oauth === false ? {} : { oauth: redactRecord(server.oauth) }),
  }
}

function redactLsp(entry: ConfigLsp): ConfigLsp {
  if (!("command" in entry)) return entry
  return {
    ...entry,
    command: entry.command.map(redactString),
    ...(entry.env === undefined ? {} : { env: redactHeaders(entry.env) }),
    ...(entry.initialization === undefined ? {} : { initialization: redactRecord(entry.initialization) }),
  }
}

function redactFormatter(entry: ConfigFormatter): ConfigFormatter {
  return {
    ...entry,
    ...(entry.command === undefined ? {} : { command: entry.command.map(redactString) }),
    ...(entry.environment === undefined ? {} : { environment: redactHeaders(entry.environment) }),
  }
}

function redactReference(reference: ConfigReference): ConfigReference {
  if (typeof reference === "string") return redactString(reference)
  if ("repository" in reference) return { ...reference, repository: redactString(reference.repository) }
  return reference
}

function redactPlugin(plugin: ConfigPlugin): ConfigPlugin {
  if (typeof plugin === "string") return redactString(plugin)
  return {
    ...plugin,
    package: redactString(plugin.package),
    ...(plugin.options === undefined ? {} : { options: redactRecord(plugin.options) }),
  }
}

function mapValues<T>(record: Readonly<Record<string, T>>, map: (value: T) => T) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]))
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

// Console's gateway token is `ocgw_<base64url claims>.<signature>`. The app reads the workspace from the claims, which
// grant nothing without the signature.
function redactMcpHeaders(headers: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      const claims = name.toLowerCase() === "authorization" ? /^Bearer ocgw_[^.]+\./.exec(value)?.[0] : undefined
      return [name, claims === undefined ? REDACTED : `${claims}${REDACTED}`]
    }),
  )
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
