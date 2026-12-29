import { describe, expect, test } from "bun:test"
import os from "node:os"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"

const fixture = path.join(import.meta.dir, "fixture/subagent-recovery-process.ts")

describe("confirmed subagent recovery after process death", () => {
  for (const phase of [
    "prepared",
    "created",
    "admitted",
    "running",
    "prompted",
    "settled",
    "result",
    "background-prepared",
    "background-admitted",
    "background-running",
    "background-settled",
    "background-cancelled",
    "unprepared",
    "exhausted",
    "cancelled",
    "cancelled-pending",
    "ambiguous",
  ] as const) {
    test(`reconciles the ${phase} boundary without a second child, admission, or result`, async () => {
      await using dir = await tmpdir("opencode-subagent-recovery-")
      const env = {
        ...process.env,
        // Reuse transpiled modules across phases while keeping each database and app cache isolated.
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: path.join(os.tmpdir(), "opencode-test-transpiler-cache"),
        HOME: dir.path,
        XDG_CONFIG_HOME: path.join(dir.path, "config"),
        XDG_DATA_HOME: path.join(dir.path, "data"),
        XDG_STATE_HOME: path.join(dir.path, "state"),
        XDG_CACHE_HOME: path.join(dir.path, "cache"),
        OPENCODE_CHANNEL: "latest",
      }
      let readySeen = false
      const seed = Bun.spawn([process.execPath, fixture, "seed", dir.path, phase], {
        cwd: import.meta.dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
        // Leave 10s of the 30s test budget for recovery and room for cleanup.
        timeout: 18_000,
        ipc(message, child) {
          if (message !== phase) return
          readySeen = true
          child.kill("SIGKILL")
        },
      })
      const [stdout, stderr] = await Promise.all([
        new Response(seed.stdout).text(),
        new Response(seed.stderr).text(),
        seed.exited,
      ])
      if (!readySeen)
        throw new Error(
          `Seed failed before ready (exit=${seed.exitCode} signal=${seed.signalCode}): stdout=${stdout} stderr=${stderr}`,
        )

      const recovery = Bun.spawnSync({
        cmd: [process.execPath, fixture, "recover", dir.path, phase],
        cwd: import.meta.dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      })
      expect(new TextDecoder().decode(recovery.stderr)).not.toContain("Error")
      expect(recovery.exitCode).toBe(0)
      const unsafe = ["ambiguous", "unprepared", "exhausted", "cancelled-pending"].includes(phase)
      const line = new TextDecoder()
        .decode(recovery.stdout)
        .split("\n")
        .find((item) => (unsafe ? item.startsWith('{"outcome"') : item.startsWith('{"childCount"')))
      if (!line) throw new Error("Recovery fixture did not return counts")
      if (unsafe) {
        expect(JSON.parse(line)).toEqual({
          outcome: "failed",
          tool: "error",
          childCount: phase.startsWith("cancelled") ? 1 : 0,
          ...(phase === "ambiguous" ? { effectInvocations: 1 } : {}),
        })
        return
      }
      expect(JSON.parse(line)).toEqual({
        childCount: 1,
        admissionCount: 1,
        childRuns: phase.endsWith("cancelled") ? 0 : 1,
        first: ["completed"],
        second: ["completed"],
        results: 1,
        ...(phase === "prompted" ? { parentDrains: ["completed"] } : {}),
        ...(phase.startsWith("background-") || phase === "cancelled" ? { notices: 1 } : {}),
        ...(phase.endsWith("cancelled") ? { noticeState: "cancelled" } : {}),
      })
    }, 30_000)
  }
})
