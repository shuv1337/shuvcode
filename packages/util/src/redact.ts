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
const secretQueryKeys = new Set(["key", "sig", "signature", "auth", "code"])
const pemPrivateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/

export function redactString(value: string) {
  return hasSensitiveUrl(value) || pemPrivateKey.test(value) ? REDACTED : value
}

/** Skill sources can be URLs or paths. Classify the input before path normalization can disguise a credential. */
export function redactSkillSource(value: string) {
  const trimmed = value.trim()
  return redactString(trimmed) === REDACTED || redactText(trimmed) !== trimmed ? REDACTED : value
}

/** Keeps a URL valid: credentials and secret query values become placeholders instead of the whole URL. */
export function redactUrl(value: string) {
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

export function normalizeKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "")
}

export function isSecretKey(key: string) {
  const normalized = normalizeKey(key)
  return (
    secretKeys.has(normalized) ||
    normalized.startsWith("secret") ||
    secretSuffixes.some((suffix) => normalized.endsWith(suffix))
  )
}

export function isSecretQueryKey(rawKey: string) {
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
