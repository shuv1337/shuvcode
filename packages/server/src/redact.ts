import type { Model } from "@opencode/core/model"
import type { Provider } from "@opencode/core/provider"
import type { Agent } from "@opencode/schema/agent"
import { Config } from "@opencode/schema/config"
import type { Plugin } from "@opencode/schema/plugin"
import type { Reference } from "@opencode/schema/reference"
import { Option, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"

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
  "bearer",
  "basicauth",
  "authkey",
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
  "bearer",
  "basicauth",
  "authkey",
]
// Secret-named keys that hold limits, such as `maxToken`, keep their numbers.
const limitKey =
  /^max(?:input|output|completion|context|prompt|total|new|thinking)?tokens?$|^minp$|(?:limit|count|budget|timeout|ttl)$/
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
  const pkg = redactString(provider.package)
  const settings = provider.settings === undefined ? undefined : redactRecord(provider.settings, providerPassthrough)
  const headers = provider.headers === undefined ? undefined : redactHeaders(provider.headers)
  const body = provider.body === undefined ? undefined : redactRecord(provider.body)
  if (
    pkg === provider.package &&
    settings === provider.settings &&
    headers === provider.headers &&
    body === provider.body
  )
    return provider
  return {
    ...provider,
    package: pkg,
    ...(settings === undefined ? {} : { settings }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
  }
}

export function redactModel(model: Model.Info): Model.Info {
  const pkg = model.package === undefined ? undefined : redactString(model.package)
  const settings = model.settings === undefined ? undefined : redactRecord(model.settings, modelPassthrough)
  const headers = model.headers === undefined ? undefined : redactHeaders(model.headers)
  const body = model.body === undefined ? undefined : redactRecord(model.body)
  const variants = redactVariants(model.variants)
  if (
    pkg === model.package &&
    settings === model.settings &&
    headers === model.headers &&
    body === model.body &&
    variants === model.variants
  )
    return model
  return {
    ...model,
    ...(pkg === undefined ? {} : { package: pkg }),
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

export function redactAgent(agent: Agent.Info): Agent.Info {
  return {
    ...agent,
    permissions: redactRules(agent.permissions),
    request: {
      settings: redactRecord(agent.request.settings, providerPassthrough),
      headers: redactHeaders(agent.request.headers),
      body: redactRecord(agent.request.body),
    },
  }
}

export function redactReferenceInfo(reference: Reference.Info): Reference.Info {
  if (reference.source.type !== "git") return reference
  const repository = redactUrl(reference.source.repository)
  if (repository === reference.source.repository) return reference
  return { ...reference, source: { ...reference.source, repository } }
}

export function redactPluginInfo(plugin: Plugin.Info): Plugin.Info {
  const source =
    plugin.source.type === "package" ? { ...plugin.source, target: redactUrl(plugin.source.target) } : plugin.source
  const state =
    plugin.state.status === "failed"
      ? {
          ...plugin.state,
          error: redactPluginText(plugin.state.error, plugin.source),
          ...(plugin.state.ref === undefined ? {} : { ref: redactPluginText(plugin.state.ref, plugin.source) }),
        }
      : plugin.state
  return { ...plugin, source, state }
}

/**
 * Redacts a plugin's own target wherever its text quotes it, then scans for other credentials. The scan is best-effort:
 * a secret quoted in free form can still pass.
 */
export function redactPluginText(text: string, source: Plugin.Info["source"]) {
  if (source.type !== "package" || source.target === "") return redactText(text)
  return redactText(text.replaceAll(source.target, redactUrl(source.target)))
}

/**
 * Finds the inventory target a client named. Clients only see redacted targets, so a target matches when it is the
 * input or its redacted form is; more than one match is ambiguous.
 */
export function resolvePluginTarget(targets: readonly string[], input: string) {
  const [target, ...others] = new Set(targets.filter((target) => target === input || redactUrl(target) === input))
  if (target === undefined) return { type: "missing" as const }
  if (others.length) return { type: "ambiguous" as const }
  return { type: "found" as const, target }
}

/** Redacts credentials quoted in free text, such as an error message: URLs, private keys and auth values. */
export function redactText(value: string) {
  return value
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
      REDACTED,
    )
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi, redactUrl)
    .replace(/\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(assignment, redactAssignment)
}

// Quoted values may escape their own quote, such as `detail="password=\\"a b\\""`.
const assignment = /\b([A-Za-z][\w.-]*)=(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"'&,;]+)/g
// Inside a quoted value, a nested value is quoted with escaped quotes.
const nestedAssignment =
  /\b([A-Za-z][\w.-]*)=(?:\\(["'])(?:(?!\\\2)[\s\S])*\\\2|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|(?:[^\s"'&,;\\]|\\(?!["']))+)/g

// A quoted value under a non-secret key can itself quote an assignment, such as `detail="password=..."`.
function redactAssignment(match: string, key: string): string {
  const quote = match[key.length + 1]
  const quoted = quote === '"' || quote === "'"
  if (isSecretKey(key)) return quoted ? `${key}=${quote}${REDACTED}${quote}` : `${key}=${REDACTED}`
  if (!quoted) return match
  const inner = match.slice(key.length + 2, -1).replace(nestedAssignment, (nested, name: string, escaped?: string) => {
    if (!isSecretKey(name)) return escaped ? nested : redactAssignment(nested, name)
    if (escaped) return `${name}=\\${escaped}${REDACTED}\\${escaped}`
    const nestedQuote = nested[name.length + 1]
    return nestedQuote === '"' || nestedQuote === "'"
      ? `${name}=${nestedQuote}${REDACTED}${nestedQuote}`
      : `${name}=${REDACTED}`
  })
  return `${key}=${quote}${inner}${quote}`
}

type ConfigInfo = (typeof Config.Document.Encoded)["info"]
type ConfigProvider = NonNullable<ConfigInfo["providers"]>[string]
type ConfigMcpServer = NonNullable<NonNullable<ConfigInfo["mcp"]>["servers"]>[string]
type ConfigLsp = Exclude<NonNullable<ConfigInfo["lsp"]>, boolean>[string]
type ConfigFormatter = Exclude<NonNullable<ConfigInfo["formatter"]>, boolean>[string]
type ConfigReference = NonNullable<ConfigInfo["references"]>[string]
type ConfigPlugin = NonNullable<ConfigInfo["plugins"]>[number]
type ConfigIdentity = NonNullable<ConfigInfo["identities"]>[string]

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
    ...(info.$schema === undefined ? {} : { $schema: redactUrl(info.$schema) }),
    ...(info.enterprise?.url === undefined
      ? {}
      : { enterprise: { ...info.enterprise, url: redactString(info.enterprise.url) } }),
    ...(info.agents === undefined
      ? {}
      : {
          agents: mapValues(info.agents, (agent) => ({
            ...agent,
            ...(agent.permissions === undefined ? {} : { permissions: redactRules(agent.permissions) }),
            ...(agent.request === undefined ? {} : { request: { ...agent.request, ...redactOverlays(agent.request) } }),
          })),
        }),
    ...(info.lsp === undefined || typeof info.lsp === "boolean" ? {} : { lsp: mapValues(info.lsp, redactLsp) }),
    ...(info.formatter === undefined || typeof info.formatter === "boolean"
      ? {}
      : { formatter: mapValues(info.formatter, redactFormatter) }),
    ...(info.mcp?.servers === undefined
      ? {}
      : { mcp: { ...info.mcp, servers: mapValues(info.mcp.servers, redactMcpServer) } }),
    ...(info.skills === undefined ? {} : { skills: info.skills.map(redactString) }),
    // Templates can contain expanded secrets in arbitrary text; the command list does not need them.
    ...(info.commands === undefined
      ? {}
      : { commands: mapValues(info.commands, (command) => ({ ...command, template: REDACTED })) }),
    ...(info.instructions === undefined ? {} : { instructions: info.instructions.map(redactString) }),
    ...(info.references === undefined ? {} : { references: mapValues(info.references, redactReference) }),
    ...(info.plugins === undefined ? {} : { plugins: info.plugins.map(redactPlugin) }),
    ...(info.identities === undefined ? {} : { identities: mapValues(info.identities, redactIdentity) }),
    ...(info.providers === undefined ? {} : { providers: mapValues(info.providers, redactConfigProvider) }),
    ...(info.permissions === undefined ? {} : { permissions: redactRules(info.permissions) }),
    ...(info.policies === undefined ? {} : { policies: redactRules(info.policies) }),
    ...(info.experimental === undefined
      ? {}
      : {
          experimental: {
            ...info.experimental,
            ...(info.experimental.machine_relays === undefined || info.experimental.machine_relays === false
              ? {}
              : { machine_relays: info.experimental.machine_relays.map(redactUrl) }),
            ...(info.experimental.policies === undefined ? {} : { policies: redactRules(info.experimental.policies) }),
          },
        }),
  }
}

// A rule's resource can name a credential-bearing target, such as the exact Git URL a `plugin.use` policy allows.
function redactRules<R extends { readonly resource: string }>(rules: readonly R[]): R[] {
  return rules.map((rule) => ({ ...rule, resource: redactText(rule.resource) }))
}

function redactConfigProvider(provider: ConfigProvider): ConfigProvider {
  return {
    ...provider,
    ...(provider.package === undefined ? {} : { package: redactString(provider.package) }),
    ...redactOverlays(provider, providerPassthrough),
    ...(provider.models === undefined
      ? {}
      : {
          models: mapValues(provider.models, (model) => ({
            ...model,
            ...(model.package === undefined ? {} : { package: redactString(model.package) }),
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
      command: redactCommand(server.command),
      ...(server.environment === undefined ? {} : { environment: redactHeaders(server.environment) }),
    }
  const gateway = isConsoleGateway(server)
  return {
    ...server,
    url: redactString(server.url),
    ...(server.headers === undefined
      ? {}
      : {
          headers: Object.fromEntries(
            Object.entries(server.headers).map(([name, value]) => [
              name,
              gateway && name.toLowerCase() === "authorization" ? redactGatewayAuthorization(value) : REDACTED,
            ]),
          ),
        }),
    ...(server.oauth === undefined || server.oauth === false ? {} : { oauth: redactRecord(server.oauth) }),
  }
}

function redactLsp(entry: ConfigLsp): ConfigLsp {
  if (!("command" in entry)) return entry
  return {
    ...entry,
    command: redactCommand(entry.command),
    ...(entry.env === undefined ? {} : { env: redactHeaders(entry.env) }),
    ...(entry.initialization === undefined ? {} : { initialization: redactRecord(entry.initialization) }),
  }
}

function redactFormatter(entry: ConfigFormatter): ConfigFormatter {
  return {
    ...entry,
    ...(entry.command === undefined ? {} : { command: redactCommand(entry.command) }),
    ...(entry.environment === undefined ? {} : { environment: redactHeaders(entry.environment) }),
  }
}

function redactReference(reference: ConfigReference): ConfigReference {
  if (typeof reference === "string") return redactString(reference)
  if ("repository" in reference) return { ...reference, repository: redactString(reference.repository) }
  return reference
}

function redactIdentity(identity: ConfigIdentity): ConfigIdentity {
  if (identity.type === "command") return { ...identity, command: redactCommand(identity.command) }
  return {
    ...identity,
    issuer: redactString(identity.issuer),
    ...(identity.client_secret === undefined ? {} : { client_secret: REDACTED }),
    ...(identity.redirect_uri === undefined ? {} : { redirect_uri: redactString(identity.redirect_uri) }),
  }
}

function redactPlugin(plugin: ConfigPlugin): ConfigPlugin {
  if (typeof plugin === "string") return redactString(plugin)
  return {
    ...plugin,
    package: redactString(plugin.package),
    ...(plugin.options === undefined ? {} : { options: redactRecord(plugin.options) }),
  }
}

// Arguments can carry tokens in any form (`--token x`, `--header "Authorization: ..."`), so only the executable shows.
function redactCommand(command: readonly string[]) {
  return command.map((arg, index) => (index === 0 ? redactString(arg) : REDACTED))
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
  if (isSecretKey(key) && isCredential(value, key)) return REDACTED
  if (preserved(value)) return value
  const normalized = normalizeKey(key)
  if (normalized.endsWith("headers")) return maskValues(value)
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
  if ((key === "key" || key === "pfx") && isCredential(value, key)) return REDACTED
  return redactValue(value, key)
}

function redactQuery(value: unknown) {
  if (!isRecord(value)) return redactUnknown(value)
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(
    ([key, child]) =>
      [key, isSecretQueryKey(key) && isCredential(child, key) ? REDACTED : redactValue(child, key)] as const,
  )
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : Object.fromEntries(next)
}

function redactHeaders(headers: Readonly<Record<string, string>>) {
  const entries = Object.entries(headers)
  if (entries.length === 0) return headers
  const next = entries.map(([key]) => [key, REDACTED] as const)
  return next.every(([, value], index) => value === entries[index]?.[1]) ? headers : Object.fromEntries(next)
}

// Console delivers gateway servers as `<console>/api/integration-gateway/<slug>/mcp` with `oauth: false`, the same
// shape the app recognizes.
function isConsoleGateway(server: Extract<ConfigMcpServer, { type: "remote" }>) {
  return (
    server.oauth === false &&
    URL.canParse(server.url) &&
    /\/api\/integration-gateway\/[^/]+\/mcp$/.test(new URL(server.url).pathname)
  )
}

// Console's gateway token is `ocgw_<base64url claims>.<signature>`. The app reads the workspace (`w`) from the claims,
// so only that claim is kept, without the signature that would make the token usable.
function redactGatewayAuthorization(value: string) {
  // Accepts the redacted form this returns, so redacting twice keeps the workspace.
  const claims = /^Bearer ocgw_([A-Za-z0-9_-]+)\.(?:[A-Za-z0-9_-]+|\[redacted\])$/.exec(value)?.[1]
  const decoded = claims === undefined ? undefined : Result.getOrUndefined(Base64Url.decodeString(claims))
  const workspace = decoded === undefined ? undefined : Option.getOrUndefined(decodeGatewayClaims(decoded))?.w
  if (workspace === undefined) return REDACTED
  return `Bearer ocgw_${Base64Url.encode(JSON.stringify({ w: workspace }))}.${REDACTED}`
}

const decodeGatewayClaims = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ w: Schema.String })))

/** Keeps a URL valid: credentials and secret query values become placeholders instead of the whole URL. */
function redactUrl(value: string) {
  if (!hasSensitiveUrl(value)) return value
  if (!URL.canParse(value)) return REDACTED
  const url = new URL(value)
  if (url.username !== "") url.username = REDACTED
  if (url.password !== "") url.password = REDACTED
  Array.from(url.searchParams.keys())
    .filter(isSecretQueryKey)
    .forEach((key) => url.searchParams.set(key, REDACTED))
  return url.toString()
}

function maskValues(value: unknown): unknown {
  if (typeof value === "string" || typeof value === "number") return REDACTED
  if (Array.isArray(value)) {
    if (value.length === 0) return value
    const next = value.map(maskValues)
    return next.every((item, index) => item === value[index]) ? value : next
  }
  if (!isRecord(value)) return value
  const entries = Object.entries(value)
  if (entries.length === 0) return value
  const next = entries.map(([key, child]) => [key, maskValues(child)] as const)
  return next.every(([, child], index) => child === entries[index]?.[1]) ? value : Object.fromEntries(next)
}

// Strings and numbers under credential keys are secrets; empty, boolean and null values mark a missing or disabled
// credential, and limits such as `maxToken` keep their numbers.
function isCredential(value: unknown, key: string) {
  if (typeof value === "number") return !limitKey.test(normalizeKey(key))
  return !preserved(value)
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
