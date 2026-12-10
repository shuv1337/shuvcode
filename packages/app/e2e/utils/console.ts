export const CONSOLE_URL = "https://opencode.ai/console"

// An MCP server OpenCode Console delivers through its gateway, as config reads return it: the server keeps only the
// gateway token's workspace claim and redacts its signature.
// `protocol` is the pin Console sets while the member hasn't connected their account.
export function consoleGateway(slug: string, options: { workspace?: string; protocol?: "2026-07-28" } = {}) {
  const claims = Buffer.from(JSON.stringify({ w: options.workspace ?? "org_acme" }))

  return {
    type: "remote",
    url: `${CONSOLE_URL}/api/integration-gateway/${slug}/mcp`,
    oauth: false,
    headers: { authorization: `Bearer ocgw_${claims.toString("base64url")}.[redacted]` },
    protocol: options.protocol,
  }
}

// The OpenCode Console integration with a saved sign-in.
export const consoleSignIn = {
  id: "opencode",
  name: "OpenCode",
  methods: [{ id: "oauth", type: "oauth" }],
  connections: [{ type: "credential", id: "cred_console", label: "Acme", method: "oauth" }],
}
