export * as SkillScan from "./skill-scan.js"

import { FSUtil } from "@opencode/util/fs-util"
import path from "path"
import { Effect } from "effect"
import { AbsolutePath } from "../../schema.js"
import type { Skill } from "../../skill.js"

const MAX_DEPTH = 6

export const ignore = [...FSUtil.ignoreGlobs, "**/.*", "**/.*/**"]

export const scan = Effect.fn("SkillScan.scan")(function* (
  root: string,
  reject: (path: AbsolutePath, reason: Skill.Discovery["rejected"][number]["reason"]) => void,
) {
  const fs = yield* FSUtil.Service
  const files: string[] = []
  const queue = [{ directory: root, depth: 0 }]
  let exists = true
  for (const item of queue) {
    const entries = yield* fs.readDirectoryEntries(item.directory).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          if (item.depth === 0) exists = yield* fs.isDir(root)
          if (exists) reject(AbsolutePath.make(item.directory), "unreadable-directory")
          return []
        }),
      ),
    )
    const children = yield* Effect.forEach(
      entries.filter((entry) => {
        const hidden = entry.name.startsWith(".")
        const ignored = FSUtil.ignoredDirectories.includes(entry.name)
        if (!hidden && !ignored) return true
        if (entry.type === "Directory" || entry.type === "SymbolicLink" || entry.name.endsWith(".md"))
          reject(AbsolutePath.make(path.join(item.directory, entry.name)), hidden ? "hidden" : "ignored-directory")
        return false
      }),
      (entry) => {
        const target = path.join(item.directory, entry.name)
        if (entry.type !== "SymbolicLink") return Effect.succeed({ name: entry.name, path: target, type: entry.type })
        return fs.stat(target).pipe(
          Effect.map((info) => info.type),
          Effect.orElseSucceed(() => "Unknown" as const),
          Effect.map((type) => ({ name: entry.name, path: target, type })),
        )
      },
    )
    const skill = children.find((child) => child.type === "File" && child.name === "SKILL.md")
    if (skill) {
      files.push(skill.path)
      continue
    }
    if (item.depth === 0)
      files.push(
        ...children.filter((child) => child.type === "File" && child.name.endsWith(".md")).map((child) => child.path),
      )
    for (const child of children.filter((child) => child.type === "Directory")) {
      if (item.depth < MAX_DEPTH) queue.push({ directory: child.path, depth: item.depth + 1 })
      if (item.depth === MAX_DEPTH) reject(AbsolutePath.make(child.path), "depth-limit")
    }
  }
  return { exists, files: files.toSorted() }
})
