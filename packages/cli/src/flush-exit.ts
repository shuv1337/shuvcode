/**
 * Exits once stdout and stderr have handed every queued write to their reader. `process.exit` alone drops output
 * still queued for a pipe, so a large `shuvcode api` response used to reach a slow reader cut short with exit code 0.
 */
export function flushAndExit(status: number | string) {
  // A stream that already failed may never call back; the process then exits on its own with this status.
  process.exitCode = status
  void Promise.all(
    [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.end(() => resolve()))),
  ).then(() => process.exit(status))
}
