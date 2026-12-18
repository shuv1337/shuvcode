import { dlopen, FFIType, ptr } from "bun:ffi"
import { spawn } from "bun-pty"
import type { Opts, Proc } from "./pty.js"
import { isSensitiveRuntimeEnvKey } from "./scrub-env.js"

export type { Disp, Exit, Opts, Proc } from "./pty.js"

const unsetNativeEnvKey: (key: string) => void = (() => {
  if (process.platform === "win32") {
    try {
      const k32 = dlopen("kernel32.dll", {
        SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      })
      const ucrt = (() => {
        try {
          return dlopen("ucrtbase.dll", {
            _putenv_s: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
          })
        } catch {
          return undefined
        }
      })()
      const emptyVal = Buffer.from("\0", "utf8")
      return (key: string) => {
        if (!key || key.includes("\0") || key.includes("=")) return
        const wide = Buffer.from(`${key}\0`, "utf16le")
        k32.symbols.SetEnvironmentVariableW(ptr(wide), null)
        if (ucrt) {
          const narrow = Buffer.from(`${key}\0`, "utf8")
          ucrt.symbols._putenv_s(ptr(narrow), ptr(emptyVal))
        }
      }
    } catch {
      return () => {}
    }
  }
  const candidates = process.platform === "darwin" ? ["libSystem.B.dylib"] : ["libc.so.6", "libc.so"]
  for (const libName of candidates) {
    try {
      const libc = dlopen(libName, {
        unsetenv: { args: [FFIType.ptr], returns: FFIType.i32 },
      })
      return (key: string) => {
        if (!key || key.includes("\0") || key.includes("=")) return
        const cstr = Buffer.from(`${key}\0`, "utf8")
        libc.symbols.unsetenv(ptr(cstr))
      }
    } catch {}
  }
  return () => {}
})()

if (process.platform === "win32") {
  const library = dlopen("kernel32.dll", {
    SetConsoleCtrlHandler: { args: ["ptr", "i32"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  })
  try {
    // Detached servers start with Ctrl+C ignored, and ConPTY shells inherit it.
    // Clear that attribute once before spawning shells; keep registered handlers.
    if (library.symbols.SetConsoleCtrlHandler(null, 0) === 0)
      throw new Error(`Failed to enable PTY Ctrl+C handling: Windows error ${library.symbols.GetLastError()}`)
  } finally {
    library.close()
  }
}

function spawnPty(file: string, args: string[], opts: Opts): Proc {
  for (const key of Object.keys(process.env)) {
    if (isSensitiveRuntimeEnvKey(key)) unsetNativeEnvKey(key)
  }
  const pty = spawn(file, args, opts)
  return {
    pid: pty.pid,
    onData(listener) {
      return pty.onData(listener)
    },
    onExit(listener) {
      return pty.onExit(listener)
    },
    write(data) {
      pty.write(data)
    },
    resize(cols, rows) {
      pty.resize(cols, rows)
    },
    kill(signal) {
      pty.kill(signal)
    },
  }
}

export { spawnPty as spawn }
