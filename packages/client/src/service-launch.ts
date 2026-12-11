import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs"
import { userInfo } from "node:os"
import { delimiter, join, resolve } from "node:path"

type Systemd = { readonly path: string; readonly version: number }
export type ServiceLaunch = ReturnType<typeof chooseLaunch>

export function chooseLaunch(input: {
  readonly platform: NodeJS.Platform
  readonly systemd?: Systemd
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly unit: string
}) {
  // --collect requires systemd 236; scope OOMPolicy was added in 253.
  if (input.platform !== "linux" || input.systemd === undefined || input.systemd.version < 236)
    return { scoped: false, command: input.command, args: input.args }
  return {
    scoped: true,
    command: input.systemd.path,
    args: [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${input.unit}`,
      "--description=Shuvcode background service",
      ...(input.systemd.version >= 253 ? ["--property=OOMPolicy=continue"] : []),
      "--",
      input.command,
      ...input.args,
    ],
  }
}

export function systemdPreflight(
  env: NodeJS.ProcessEnv,
  persistentManager = hasPersistentManager,
): Systemd | undefined {
  if (process.platform !== "linux") return
  const runtime = env.XDG_RUNTIME_DIR
  if (!runtime || !["systemd/private", "bus"].some((file) => isSocket(join(runtime, file)))) return
  if (!persistentManager()) return
  const path = [...(env.PATH?.split(delimiter) ?? []), "/usr/bin", "/bin"]
    .map((dir) => resolve(dir, "systemd-run"))
    .find(isExecutable)
  if (!path) return
  const result = spawnSync(path, ["--version"], {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
    killSignal: "SIGKILL",
  })
  const version = /^systemd (\d+)\b/.exec(result.stdout ?? "")?.[1]
  if (result.status === 0 && version !== undefined) return { path, version: Number(version) }
}

export function serviceLaunch(command: string, args: ReadonlyArray<string>, systemd?: Systemd) {
  if (systemd === undefined) return { scoped: false, command, args }
  return chooseLaunch({
    platform: process.platform,
    command,
    args,
    systemd,
    unit: `shuvcode-service-${randomBytes(4).toString("hex")}`,
  })
}

export function userManagerKeepsScope(uid: number, cgroup: string, lingering: boolean) {
  return lingering || cgroup.split(/[/\n]/).includes(`user@${uid}.service`)
}

function hasPersistentManager() {
  try {
    const user = userInfo()
    const lingering = existsSync(join("/var/lib/systemd/linger", user.username))
    if (lingering) return true
    return userManagerKeepsScope(user.uid, readFileSync("/proc/self/cgroup", "utf8"), false)
  } catch {
    return false
  }
}

function isSocket(file: string) {
  try {
    return statSync(file).isSocket()
  } catch {
    return false
  }
}

function isExecutable(file: string) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}
