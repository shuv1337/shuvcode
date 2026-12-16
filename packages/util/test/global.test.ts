import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Context, Effect, Layer } from "effect"
import { Global } from "../src/global.js"

describe("global", () => {
  test("importing the module does not create directories", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-import-"))
    try {
      runGlobal(root, `const { Global } = await loadGlobal(); void Global.Path.tmp`)
      for (const directory of ["data", "cache", "config", "state", "tmp"]) {
        expect(fs.existsSync(path.join(root, directory, Global.app))).toBe(false)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("building layerWith creates service directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-layer-"))
    try {
      const directories = {
        data: path.join(root, "data"),
        config: path.join(root, "config"),
        state: path.join(root, "state"),
        log: path.join(root, "log"),
        bin: path.join(root, "bin"),
        repos: path.join(root, "repos"),
        tmp: path.join(root, "tmp"),
      }

      const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith(directories))))

      Object.values(directories).forEach((directory) => expect(fs.statSync(directory).isDirectory()).toBe(true))
      expect(Context.get(context, Global.Service).tmp).toBe(directories.tmp)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("both global layers canonicalize the current tmp override and fall back when it is cleared", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-tmpdir-"))
    try {
      const target = path.join(root, "target")
      const link = path.join(root, "link")
      fs.mkdirSync(target)
      // Junctions do not require symlink privileges on Windows.
      fs.symlinkSync(target, link, "junction")
      const uncanonicalPath = path.join(link, "nested")

      runGlobal(
        root,
        `
          import assert from "node:assert/strict"
          import fs from "node:fs"
          import os from "node:os"
          import path from "node:path"
          import { Context, Effect, Layer } from "effect"
          const { LayerNode } = await import(${JSON.stringify(layerNode)})
          const { Global } = await loadGlobal()
          const explicitTmp = ${JSON.stringify(uncanonicalPath)}
          const changedTmp = ${JSON.stringify(path.join(root, "changed"))}
          const defaultTmp = path.join(os.tmpdir(), Global.app)
          const readTmp = async (layer) => {
            const context = await Effect.runPromise(Effect.scoped(Layer.build(layer)))
            return Context.get(context, Global.Service).tmp
          }
          const layers = [LayerNode.compile(Global.node), Global.layerWith({})]
          const checkTmp = async (directory) => {
            for (const layer of layers) {
              const actual = await readTmp(layer)
              assert.equal(actual, fs.realpathSync.native(directory))
            }
          }

          assert.equal(Global.Path.tmp, explicitTmp)
          await checkTmp(${JSON.stringify(path.join(target, "nested"))})
          process.env.OPENCODE_TMP_DIR = changedTmp
          await checkTmp(changedTmp)
          assert.equal(await readTmp(Global.layerWith({ tmp: explicitTmp })), explicitTmp)

          delete process.env.OPENCODE_TMP_DIR
          await checkTmp(defaultTmp)
          process.env.OPENCODE_TMP_DIR = "   "
          await checkTmp(defaultTmp)
        `,
        `  ${uncanonicalPath}  `,
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test("an unchanged relative tmp override stays rooted at the import directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-global-relative-"))
    try {
      runGlobal(
        root,
        `
          import assert from "node:assert/strict"
          import fs from "node:fs"
          import path from "node:path"
          import { Context, Effect, Layer } from "effect"
          process.chdir(${JSON.stringify(root)})
          const { Global } = await loadGlobal()
          const other = path.join(process.cwd(), "other")
          fs.mkdirSync(other)
          process.chdir(other)
          const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith({}))))
          assert.equal(Context.get(context, Global.Service).tmp, fs.realpathSync.native(Global.Path.tmp))
        `,
        "relative",
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

const globalModule = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
const layerNode = pathToFileURL(path.join(import.meta.dir, "../src/effect/layer-node.ts")).href

function runGlobal(root: string, script: string, override = "") {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "state"),
    OPENCODE_TMP_DIR: override,
    // os.tmpdir() reads TMPDIR on POSIX and TEMP on Windows.
    TMPDIR: path.join(root, "tmp"),
    TEMP: path.join(root, "tmp"),
  }
  delete env.OPENCODE_CONFIG_DIR
  const result = Bun.spawnSync({
    cmd: [process.execPath, "-e", `const loadGlobal = () => import(${JSON.stringify(globalModule)})\n${script}`],
    cwd: path.join(import.meta.dir, ".."),
    env,
    stderr: "pipe",
  })

  expect(result.exitCode, result.stderr.toString()).toBe(0)
}
