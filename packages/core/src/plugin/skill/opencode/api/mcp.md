# mcp

## GET /api/mcp

Retrieve configured MCP servers and their connection status.

Returns: `{ location: Location.PublicRef; data: Mcp.Server[] }`

## POST /api/experimental/mcp/{server}/connect (experimental)

Connect an MCP server at runtime, overriding a disabled configuration until restart.

Returns: nothing

## POST /api/experimental/mcp/{server}/disconnect (experimental)

Disconnect an MCP server at runtime, removing its tools until reconnected.

Returns: nothing

## GET /api/mcp/resource

Retrieve resources and resource templates from connected MCP servers.

Returns: `{ location: Location.PublicRef; data: Mcp.ResourceCatalog }`

## Types

- `Location.PublicRef`: `{ directory: string }`
- `Mcp.Launch`: `Mcp.Launch.Local | Mcp.Launch.Remote` Structural summary of an active MCP server entry's effective runtime launch configuration (redacted executable, argument count, resolved cwd, key names, remote origin, and optional identity ID — never CLI argument text, environment values, header values, URL path/query/fragment/credentials, or OAuth secrets). Not a secret-free guarantee for arbitrary user-chosen file paths or key names, and not sufficient to prove equality; use `experimental.mcp.matches`.
- `Mcp.Launch.Local`: `{ type: "local"; command: string; argCount: number; cwd: string; envKeys: string[] }` Structural summary of a local MCP server's effective runtime launch configuration (redacted executable, argument count, resolved cwd, and environment key names). Omits CLI argument text and environment values, is not a secret-free guarantee for arbitrary user-chosen file paths or key names, and does not prove launch equality; use `experimental.mcp.matches` to compare a candidate config against the running server.
- `Mcp.Launch.Remote`: `{ type: "remote"; origin: string; queryKeys: string[]; headerKeys: string[]; identity?: string }` Structural summary of a remote MCP server's effective runtime launch configuration (URL origin only, query parameter names, lowercased header names, and optional identity ID). Omits URL path, query values, fragment, credentials, header values, and OAuth secrets, is not a secret-free guarantee for arbitrary key or identity names, and does not prove launch equality; use `experimental.mcp.matches` to compare a candidate config against the running server.
- `Mcp.Resource`: `{ server: string; name: string; uri: string; description?: string; mimeType?: string }`
- `Mcp.ResourceCatalog`: `{ resources: Mcp.Resource[]; templates: Mcp.ResourceTemplate[] }`
- `Mcp.ResourceTemplate`: `{ server: string; name: string; uriTemplate: string; description?: string; mimeType?: string }`
- `Mcp.Server`: `{ name: string; status: Mcp.Status.Connected | Mcp.Status.Pending | Mcp.Status.Disabled | Mcp.Status.Failed | Mcp.Status.NeedsAuth; title?: string; integrationID?: string; launch?: Mcp.Launch }`
- `Mcp.Status.Connected`: `{ status: "connected" }`
- `Mcp.Status.Disabled`: `{ status: "disabled" }`
- `Mcp.Status.Failed`: `{ status: "failed"; error: string }`
- `Mcp.Status.NeedsAuth`: `{ status: "needs_auth"; error: string }`
- `Mcp.Status.Pending`: `{ status: "pending" }`
