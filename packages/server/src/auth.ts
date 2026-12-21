export * as ServerAuth from "./auth"

import { Context, Layer, Option, Redacted } from "effect"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"

export type DecodedCredentials = {
  readonly username: string
  readonly password: Redacted.Redacted
}

export type Info = {
  readonly password: Option.Option<string>
  readonly username: string
  readonly rmmLeaseExpiresAt?: number
}

// RFC 6265bis caps browser cookie Max-Age at 400 days.
export const SESSION_COOKIE_SECONDS = 400 * 24 * 60 * 60
export const FILE_TICKET_TTL_SECONDS = 60 * 60

export class Config extends Context.Service<Config, Info>()("@opencode/ServerAuthConfig") {
  static configLayer(input: Pick<Info, "password" | "rmmLeaseExpiresAt">) {
    return Layer.succeed(this, this.of({ ...input, username: "opencode" }))
  }

  static get layer() {
    return this.configLayer({ password: Option.none() })
  }
}

function passwordOf(config: Info) {
  if (Option.isNone(config.password) || config.password.value === "") return undefined
  return config.password.value
}

function equalSecret(actual: string, expected: string) {
  return timingSafeEqual(createHash("sha256").update(actual).digest(), createHash("sha256").update(expected).digest())
}

export function required(config: Info) {
  return config.rmmLeaseExpiresAt !== undefined || passwordOf(config) !== undefined
}

export function leaseActive(config: Info, now: number) {
  return config.rmmLeaseExpiresAt === undefined || now < config.rmmLeaseExpiresAt
}

// Session tokens issued by pairing links are accepted anywhere the password is.
export function authorized(credentials: DecodedCredentials, config: Info, now = Date.now()) {
  const expected = passwordOf(config)
  if (expected === undefined || credentials.username !== config.username || !leaseActive(config, now)) return false
  const password = Redacted.value(credentials.password)
  return equalSecret(password, expected) || verifySession(password, config, now)
}

// Sessions are signed with a key derived from the server password, so rotating the password revokes every session.
// Keep the `<seconds>.<mac>` format with a future timestamp so already-paired tokens remain valid and newly minted
// tokens stay accepted if the server rolls back to an older version that still checks expiry.
export function issueSession(config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined || !leaseActive(config, now)) return
  if (config.rmmLeaseExpiresAt !== undefined) {
    // The existing token format has second granularity. The server separately checks the exact lease deadline.
    const stamp = String(Math.ceil(config.rmmLeaseExpiresAt / 1000))
    return `${stamp}.${sign(password, stamp, RMM_SESSION_KEY)}`
  }
  const stamp = String(Math.floor(now / 1000) + SESSION_COOKIE_SECONDS)
  return `${stamp}.${sign(password, stamp)}`
}

export function verifySession(token: string, config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined || !leaseActive(config, now)) return false
  const scoped = config.rmmLeaseExpiresAt !== undefined
  const expires = verifySignature(token, (timestamp) =>
    sign(password, timestamp, scoped ? RMM_SESSION_KEY : SESSION_KEY),
  )
  return expires !== undefined && (!scoped || now < expires * 1000)
}

// File tickets stand in for credentials on media URLs, which cannot carry a header. Each is signed with its own key
// over its expiry and the exact machine path, so it reads that one file, can't pass as a session or the reverse, and
// is revoked with the password like a session. `expires` is in milliseconds, as the API reports times.
export function issueFileTicket(config: Info, path: string, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined || !leaseActive(config, now)) return
  const deadline = Math.min(
    Math.floor(now / 1000) + FILE_TICKET_TTL_SECONDS,
    Math.ceil((config.rmmLeaseExpiresAt ?? Infinity) / 1000),
  )
  const expires = String(deadline)
  return {
    ticket: `${expires}.${sign(password, `${expires}\n${path}`, FILE_TICKET_KEY)}`,
    expires: Math.min(deadline * 1000, config.rmmLeaseExpiresAt ?? Infinity),
  }
}

export function verifyFileTicket(ticket: string, path: string, config: Info, now = Date.now()) {
  const password = passwordOf(config)
  if (password === undefined || !leaseActive(config, now)) return false
  const expires = verifySignature(ticket, (timestamp) => sign(password, `${timestamp}\n${path}`, FILE_TICKET_KEY))
  return expires !== undefined && expires * 1000 > now
}

function verifySignature(token: string, mac: (timestamp: string) => string) {
  const parts = token.split(".")
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return undefined
  const timestamp = Number(parts[0])
  if (!Number.isSafeInteger(timestamp)) return undefined
  const expected = Buffer.from(mac(parts[0]))
  const actual = Buffer.from(parts[1])
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined
  return timestamp
}

const SESSION_KEY = "opencode-session-v1"
const RMM_SESSION_KEY = "opencode-rmm-session-v1"
const FILE_TICKET_KEY = "opencode-machine-file-v1"

function sign(password: string, payload: string, label = SESSION_KEY) {
  const key = createHmac("sha256", password).update(label).digest()
  return createHmac("sha256", key).update(payload).digest("base64url")
}
