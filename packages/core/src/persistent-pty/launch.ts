import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access } from "node:fs/promises"
import path from "node:path"

/**
 * Every shell opencode-pty runs inherits the daemon's macOS login session, and the daemon inherits the session of the
 * server that starts it. A server started over SSH runs in the Background session, where the login keychain is out of
 * reach and `codesign` fails with errSecInternalComponent. Such a server starts the daemon as a launchd job in the
 * user's GUI domain instead, or warns when the user has no GUI login.
 */
export type Launch =
  | { readonly type: "direct"; readonly warning?: string }
  | { readonly type: "gui"; readonly domain: string; readonly session: string }

/** launchd ignores the caller's PATH, and so does this: a server's PATH must not pick another launchctl. */
export const LAUNCHCTL = "/bin/launchctl"

export function choose(input: {
  readonly platform: NodeJS.Platform
  /** `launchctl managername`; undefined when it could not be read. */
  readonly session?: string
  readonly uid?: number
  /** Whether `gui/<uid>` exists, which it does while the user is logged in at the desktop. */
  readonly gui: boolean
}): Launch {
  if (input.platform !== "darwin" || input.session === undefined || input.session === "Aqua" || input.uid === undefined)
    return { type: "direct" }
  if (input.gui) return { type: "gui", domain: `gui/${input.uid}`, session: input.session }
  return {
    type: "direct",
    warning:
      `This server runs in the macOS ${input.session} session and user ${input.uid} has no desktop login, so ` +
      "terminal commands cannot use the login keychain (codesign fails with errSecInternalComponent). Log in at the " +
      "desktop, then restart the server.",
  }
}

export async function detect(): Promise<Launch> {
  if (process.platform !== "darwin") return { type: "direct" }
  const uid = process.getuid?.()
  const session = await launchctl(["managername"]).then(
    (output) => output.trim() || undefined,
    () => undefined,
  )
  // Only a server outside the GUI session needs to know whether one exists.
  const gui =
    session !== undefined &&
    session !== "Aqua" &&
    uid !== undefined &&
    (await launchctl(["print", `gui/${uid}`]).then(
      () => true,
      () => false,
    ))
  return choose({ platform: process.platform, session, uid, gui })
}

/**
 * One job per daemon, named after the daemon's runtime directory. Servers that share a state root (the service and a
 * `--standalone` command) run separate daemons at once, so a label shared by the root would let one server boot out
 * the other's daemon. A successor finds the job through the definition kept beside the runtime directory instead.
 */
export function label(name: string) {
  return `dev.shuvcode.opencode-pty.${name}`
}

/**
 * A job that runs once and is never restarted. It keeps the processes it leaves behind, as a detached child would,
 * and gets only the variables the daemon itself reads: each shell receives its whole environment in its request.
 */
export function plist(input: {
  readonly label: string
  readonly program: readonly string[]
  readonly environment: Readonly<Record<string, string>>
}) {
  const string = (value: string) => `<string>${escape(value)}</string>`
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `<key>Label</key>${string(input.label)}`,
    `<key>ProgramArguments</key><array>${input.program.map(string).join("")}</array>`,
    `<key>EnvironmentVariables</key><dict>${Object.entries(input.environment)
      .map(([key, value]) => `<key>${escape(key)}</key>${string(value)}`)
      .join("")}</dict>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><false/>",
    "<key>AbandonProcessGroup</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
}

/**
 * How a job's process ended, from `launchctl print`: an exit code, or the signal that killed it, which launchd reports
 * instead of an exit code. A process still running reports "(never exited)" and neither, or an earlier run's status,
 * so an explicit running state wins.
 */
export function exitStatus(print: string) {
  if (/^\s*state = running\s*$/m.test(print)) return undefined
  const code = /last exit code = (.+)/.exec(print)?.[1]?.trim()
  if (code !== undefined && code !== "(never exited)") return code
  return /last terminating signal = (.+)/.exec(print)?.[1]?.trim()
}

export class LaunchctlError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly code: number | undefined,
    detail: string,
  ) {
    super(`launchctl ${args.join(" ")} failed: ${detail}`)
  }

  /** `bootout` of a job that is not loaded: 3 ("No such process") or 113 ("Could not find service"). */
  get absent() {
    return this.code === 3 || this.code === 113
  }
}

export function launchctl(args: readonly string[], command = LAUNCHCTL) {
  return new Promise<string>((resolve, reject) =>
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      reject(
        new LaunchctlError(
          args,
          typeof error.code === "number" ? error.code : undefined,
          stderr.trim() || error.message,
        ),
      )
    }),
  )
}

/** launchd starts the job without the server's PATH or working directory, so the program must be an absolute path. */
export async function resolveExecutable(command: string, search = process.env.PATH ?? "") {
  if (path.isAbsolute(command)) return command
  if (command.includes("/") || command.includes(path.sep)) return path.resolve(command)
  for (const directory of search.split(path.delimiter).filter(Boolean)) {
    const candidate = path.resolve(directory, command)
    if (
      await access(candidate, constants.X_OK).then(
        () => true,
        () => false,
      )
    )
      return candidate
  }
  throw new Error(`Cannot find ${command} on PATH`)
}

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
