# Shared host service

A Shuvcode host runs one background V2 server for the interactive TUI and for
every local or remote client. The server owns sessions, projects, integrations,
providers, agents, plugins, MCP servers, skills, and instructions.

The first client that needs the server starts it, and the registration file
decides who owns it. There is no systemd unit to install or `manager` setting.

## Paths

`Global.app` is `shuvcode`, so everything lives under the `shuvcode` XDG roots.
File names inside them are upstream formats and stay as upstream:

- `~/.config/shuvcode/opencode.json` — preferences
- `~/.config/shuvcode/service.json` — `shuvcode service set` values
  (`hostname`, `port`, `password`, `cors`, `env`); mode `0600`
- `~/.local/state/shuvcode/service.json` — live registration (`id`, `version`,
  `url`, `pid`, `password`) written by the running server; mode `0600`
- `~/.local/share/shuvcode/opencode.db` — the elected channel database
- `~/.local/share/shuvcode/log/opencode.log`
- `~/.cache/shuvcode/bin/opencode-pty/<version>/` — the persistent-terminal
  sidecar
- `~/.local/share/shuvcode/shell/<project-id>/sh_*.out` — shell command
  output. An hourly sweep deletes a finished command's file 7 days after it
  was last written. Removing a shell from the TUI or web app ("Kill shell
  command", or cancelling its job) deletes its file at once; the agent's own
  stop keeps it.
- `~/.local/share/shuvcode/tool-output/` — full output of truncated tool
  results. A separate hourly sweep deletes each file 7 days after it was
  written.
- `$TMPDIR/shuvcode` (normally `/tmp/shuvcode`) — the server's shared temporary
  root for uploads, generated media, and other temporary files.
- `$TMPDIR/shuvcode/sessions/db-<hash>/` — private, pre-approved scratch
  directories created on demand for local sessions, grouped by database.
  Each database's hourly sweep only visits its own `db-<hash>` root and
  removes session directories named with exactly 64 lowercase hex characters
  after 24 hours without changes anywhere in them. It keeps sessions with
  active execution or background jobs and leaves other entries alone. Deleting
  a session removes its scratch directory. Disposing an in-memory host removes
  its own root; file-backed roots survive shutdown. The OS may clear temporary
  files on reboot or on its own schedule. Keep files that must
  outlive a session somewhere durable. Older unscoped scratch directories are
  left to the OS's temp cleanup because they do not identify their database.

Preview channels use `service-<channel>.json` and `opencode-<channel>.db`.
`shuvcode debug paths` prints the resolved set. Nothing reads
`~/.config/opencode`; do not set `OPENCODE_CONFIG_DIR` on a Shuvcode host.

## Configure and start

```sh
shuvcode service set hostname <tailscale-ip>   # tailnet address, or 0.0.0.0
shuvcode service set port 4919                 # default is 0x1337 already
shuvcode service start
shuvcode service status
```

The default port is `4919` (`0x1337`); the `local` channel uses `4920`.
Configure while the server is stopped; `service set` does not restart it.

`service start`, the TUI, `shuvcode run`, and every other command that needs a
server call the same `Service.ensure`: they reuse a ready registered server
and spawn `shuvcode serve --service` when there is no live registration. If a
live server does not respond, they retry health checks with longer timeouts.
If the port consistently refuses connections, they can start one contender
without signalling the registered PID. Use `shuvcode service restart` to
explicitly replace a stuck server, or pass `--server` to connect to another server. The TUI
(`shuvcode` and `shuvcode mini`) can also replace a server that answers with a
different version.
`service start`, `run`, `api` and the other commands reuse a server of any
version, and `service status` only prints the registered URL.

The server keeps running after the client exits. On Linux with a reachable
systemd user manager, a new service starts in its own transient user scope
when lingering is enabled for the user or the caller is already inside
`user@<uid>.service`. The scope protects it when the caller's unit stops.
For the scope to survive logout, the user manager must stay running, for
example through lingering. When scope preflight fails or `systemd-run` cannot
be executed, Shuvcode spawns directly and the process inherits the caller's
cgroup. If `systemd-run` executes and returns an error, the client reports it.
Nothing starts the service at boot; a remote-only host needs one
`shuvcode service start` after a reboot.

## Check which agent a workspace loads

Before sending a prompt, inspect the effective agent and its `data.permissions`
with a read-only request:

```sh
shuvcode api agent.get --param agentID=reviewer --param "location[directory]=/absolute/workspace"
```

`shuvcode api` gives a cold Location up to five seconds for plugin activation
before reading agent and skill catalogs. This also works with `--standalone`.
Use `shuvcode api skill.list` and `shuvcode api plugin.list` with the same
Location parameter to see registered skills and active or failed plugins.

After replacing an entire workspace at the same path, run
`shuvcode api location.reload` before checking its effective permissions. This
rebuilds all loaded Locations.

## Restart and upgrade

- `shuvcode service restart` is explicit: it shuts persistent terminals down,
  stops the server, and starts a new one.
- Automatic replacement preserves terminals. When a newer client finds an
  older server (`npm install -g shuvcode@<version>` followed by `shuvcode`),
  the TUI hands the persistent-terminal sidecar off through the registration
  file, stops the old server, and starts the new one; running terminals keep
  their processes and reappear under the new server. Verified on a throwaway
  host with a `2.0.3-shuv.1` → `2.0.3-shuv.2` upgrade: the sidecar and its
  child pids were unchanged across the replacement.
- `shuvcode service stop` stops the server and the sidecar.

After installing a new version, `shuvcode service start` leaves the old server
running. To upgrade and keep persistent terminals, open the new TUI once and
confirm the version the server reports:

```sh
npm install -g shuvcode@<version>
shuvcode --version                            # prints "shuvcode v<version>"
shuvcode                                      # replaces the old server; quit once it opens
shuvcode api get /api/info                    # "version": "<version>"
```

The `version` field of `/api/info` has no `v`: it must equal what
`shuvcode --version` prints after `shuvcode v`.

On a host with no terminal to open the TUI in, `shuvcode service restart`
replaces the server too, but shuts persistent terminals down; check
`/api/info` the same way afterwards.

## Durable session logs

All CLI `serve` modes retain durable session events in the selected SQLite
database. `GET /api/experimental/session/:sessionID/log` replays those events
after a server restart; `?after=<sequence>` resumes after a previously consumed
event. Ephemeral notifications are not retained.

Event retention follows the session lifetime: deleting a session removes its
event payloads and sequence row. Replay reads at most 512 durable rows per
database page, but retained sessions have no automatic age, row-count, or
byte-size limit. Paging bounds each database read, not disk growth.

From `packages/cli`, `bun test test/event-persist.test.ts` verifies replay after
an abrupt server exit, cursor resumption, and deletion cleanup in isolated
HOME/XDG/database state. To exercise a local compiled build, set
`SHUVCODE_EVENT_TEST_BINARY` to its absolute executable path for the same test.

## Pairing remote clients

```sh
shuvcode pair --url https://<host>.<tailnet>.ts.net:4919
```

`pair` prints the advertised URL, the username `opencode`, the service
password, and a QR code for the web and mobile apps. `--url` advertises an
external URL instead of the bind address; point it at whatever reverse proxy
fronts the port (for the tailnet, `tailscale serve --bg --https=4919
http://127.0.0.1:4919`). The password is the one in
`~/.config/shuvcode/service.json`; `shuvcode service set password <value>`
rotates it for every client.

Unauthenticated requests get `401`. The health endpoint is `GET /api/info`
(`server.info`). It reports the server version, pid and URLs, and answers
while the server is still starting: `200` when ready, `503` while starting or
stopping, `500` if startup failed.
There is no `/api/status`: it returns `401` without the credential and `404`
with it. `shuvcode api get /api/info` sends the credential for you.

## Cutover from the systemd-managed host

Preconditions: shuvbot-discord runs on its own host, and the goal-plugin entry
is gone from `~/.config/shuvcode/opencode.json`.

```sh
systemctl --user disable --now shuvcode.service
rm ~/.config/systemd/user/shuvcode.service
rm -r ~/.config/systemd/user/shuvcode.service.d
systemctl --user daemon-reload
rm ~/.config/opencode            # the compatibility symlink
shuvcode service set hostname <tailscale-ip>
shuvcode service set port 4919
shuvcode service start
tailscale serve --bg --https=4919 http://127.0.0.1:4919
shuvcode pair --url https://<host>.<tailnet>.ts.net:4919
```

`BUN_TMPDIR` is no longer needed: bun 1.4.2 extracts one content-hashed
library per binary and reuses it. Keep `bun-compile-tmp-cleanup.timer` only if
tmpfs pressure returns.
