## [API](https://opencode.ai/docs/build/api)

Shuvcode exposes an HTTP API from its server.

Use your built-in tools first (including `tools.shuvcode.*`, discoverable with
`search({ namespace: "shuvcode" })`, and other Code Mode namespaces in
`search(...)`). Only fall back to `fetch("opencode:///api/...")`
for things they do not cover. It reaches this Shuvcode server,
already signed in, and uses the session's directory. The `sessionID` global
holds the calling session's ID:

```js
const session = await (await fetch(`opencode:///api/session/${sessionID}`)).json()
```

Read `skill://shuvcode/api.md` for the available endpoints, then the file it
points to for the group you need. Only the listed endpoints are available
through Code Mode. String request bodies default to
`Content-Type: application/json`.
