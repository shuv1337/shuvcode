import { randomBytes } from "node:crypto"
import { accessSync, constants, existsSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"

export function chooseLaunch(input: {
  readonly platform: NodeJS.Platform
  readonly systemdRun?: string
  readonly userManager: boolean
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly unit: string
}) {
  if (input.platform !== "linux" || !input.systemdRun || !input.userManager)
    return { scoped: false, command: input.command, args: input.args }
  return {
    scoped: true,
    command: input.systemdRun,
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${input.unit}`,
      "--description=Shuvcode background service",
      "--",
      input.command,
      ...input.args,
    ],
  }
}

export function serviceLaunch(command: string, args: ReadonlyArray<string>, scope: boolean, env: NodeJS.ProcessEnv) {
  if (!scope || process.platform !== "linux") return { scoped: false, command, args }
  const runtime = env.XDG_RUNTIME_DIR
  const userManager = !!runtime && ["systemd/private", "bus"].some((file) => existsSync(join(runtime, file)))
  if (!userManager) return { scoped: false, command, args }
  return chooseLaunch({
    platform: process.platform,
    command,
    args,
    userManager,
    systemdRun: [...(env.PATH?.split(delimiter) ?? []), "/usr/bin", "/bin"]
      .map((dir) => resolve(dir, "systemd-run"))
      .find((file) => {
        try {
          accessSync(file, constants.X_OK)
          return true
        } catch {
          return false
        }
      }),
    unit: `shuvcode-service-${randomBytes(4).toString("hex")}`,
  })
}

/** Match scope setup diagnostics, not a generic "Failed to…" from the daemon after exec. */
export function scopeSetupFailed(stderr: string) {
  return /^Failed to (?:connect to (?:bus|user (?:scope )?bus)\b|start transient scope unit\b|create (?:transient )?scope\b)/.test(
    stderr,
  )
}
