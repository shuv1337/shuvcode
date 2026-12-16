# Shuvcode Desktop fork contract

`packages/desktop` ships from `shuv1337/shuvcode` on `integration-v2`.
PR #585 imported the Rune baseline at `9898e5b273` from `anomalyco/opencode`.
The original `anomalyco/opencode-rune` fork deltas were ported from
`shuv1337/shuvcode-rune` (`e1450ea3e..6d28b710a`). Preserve the MIT license,
upstream credits and third-party notices. Sync through the monorepo preflight.

## Product and ownership

Stable builds display **Shuvcode** (`Shuvcode.app`), handle `shuvcode://`, and use
`dev.shuv.shuvcode.desktop` for the bundle, Windows AUMID, Linux desktop ID and
WM class. The Linux launcher is `shuvcode-rune`; its version line is
`shuvcode-rune <version> (stable)`. Keep the `shuvcode-rune.stable` profile
apart from dev, local, debug and PR profiles. Web uses `shuvcode-rune-storage`.

Never replace, migrate, unregister or uninstall upstream Windows apps. Install only
into an empty directory or one with a matching Shuvcode receipt. The Windows payload uses `shuvcode-rune.exe` and `shuvcode-rune.dll`.
Cargo packages, `OPENCODE_*` build inputs, protocol vocabulary,
Basic username `opencode`, read-only seed paths and shared engine directory are
compatibility surfaces. None grants ownership of upstream installs.

CLI bundling is opt-in. There is no Squirrel bridge or legacy executable trampoline.
The Anomaly updater is disabled, including manual checks and staged applies;
ordinary Rune handoff still works. Stable publishing builds and verifies the Linux
x64, Linux arm64, macOS arm64 and Windows x64 Desktop release assets before npm staging.
The Windows setup embeds `shuvcode-cli.version` beside the loader. With Windows
signing enabled, sign the loader and DLL first, package them on an unprivileged
runner, then sign and smoke-install setup. Browser and Office sidecars retain
their upstream publisher checks.

## Runtime

- Discover Shuvcode state then config before compatibility files. The fallback is
  `http://127.0.0.1:4919`. Match passwords only to the registered base or its
  same-port loopback aliases. Never manage the local service. Pairing can read
  remote access through a resolved Shuvcode CLI but cannot enable it or restart it.
- Home aggregates recent sessions across hosts. Foreground opens switch hosts;
  background opens preserve the current one.
- Use S2Code Dark (`s2-dark`, canvas `#0c1119`) over `oc-2` defaults. Keep the
  Shuvcode wordmarks, provider exclusions and permission cancellation handling.
- Explicit speed metadata wins. Infer a tier only with wire evidence and a base
  on that provider, retaining the evidence through compact and streamed reads.

Run `scripts/guardrails.sh` here (including `fork-boundary`), then run
`bun run sync:preflight --gate --since origin/integration-v2` at the repository root.
