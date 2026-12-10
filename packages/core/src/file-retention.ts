export * as FileRetention from "./file-retention.js"

import { Clock, Duration, Effect, Option, Schedule } from "effect"
import { FSUtil } from "@opencode/util/fs-util"

export const cutoff = (retention: Duration.Input) =>
  Clock.currentTimeMillis.pipe(Effect.map((now) => now - Duration.toMillis(retention)))

export const hourly = <A, R>(sweep: Effect.Effect<A, never, R>) =>
  sweep.pipe(Effect.repeat(Schedule.spaced(Duration.hours(1))), Effect.forkScoped)

export const cleanup = Effect.fn("FileRetention.cleanup")(function* (
  fs: FSUtil.Interface,
  files: ReadonlyArray<string>,
  retention: Duration.Input,
) {
  const expiresBefore = yield* cutoff(retention)
  yield* Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined))
        const mtime = info && Option.getOrUndefined(info.mtime)
        if (!mtime || mtime.getTime() >= expiresBefore) return
        yield* fs.remove(file).pipe(Effect.ignore)
      }),
    { concurrency: 8, discard: true },
  )
})
