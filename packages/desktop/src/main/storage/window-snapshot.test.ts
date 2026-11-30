import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { readWindowSnapshot } from "./window-snapshot"
import { migrateDatabase } from "./migration"

const roots: string[] = []

// Bun's node:sqlite shim can retain file handles on Windows after close; only these owned test directories are removed.
afterEach(() => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }).catch(() => undefined))))

test.each(["missing", "unreadable"])("a $s database distinguishes default enable state from unknown", async (input) => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-window-snapshot-"))
  roots.push(root)

  if (input === "unreadable") await Bun.write(path.join(root, "drafts.sqlite"), "not a SQLite database")

  expect(readWindowSnapshot(root, ["shell"])).toEqual(
    input === "missing" ? { storage: {}, plugins: [] } : { storage: {} },
  )
})

test.each([
  { profile: "a default profile without legacy files", legacy: false, override: false, needsImport: false },
  { profile: "a default profile with legacy files", legacy: true, override: false, needsImport: true },
  { profile: "an override profile with legacy files", legacy: true, override: true, needsImport: false },
])("the early snapshot keeps explicit plugin rows in $profile", async ({ legacy, override, needsImport }) => {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-window-snapshot-"))
  roots.push(root)
  const db = new DatabaseSync(path.join(root, "drafts.sqlite"))
  migrateDatabase(db)
  db.prepare("INSERT INTO state (name, key, value, updated_at) VALUES (?, ?, ?, 0)").run("shell", "theme", "dark")
  db.prepare("INSERT INTO plugin (id, enabled) VALUES (?, ?)").run("previous", 0)
  db.prepare("INSERT INTO plugin (id, enabled) VALUES (?, ?)").run("current", 1)
  db.close()

  if (legacy) await Bun.write(path.join(root, "default.dat"), "{}")

  expect(readWindowSnapshot(root, ["shell"], override ? path.join(root, "default-profile") : root)).toEqual({
    storage: needsImport ? {} : { shell: { items: { theme: "dark" }, revision: 0 } },
    plugins: [{ id: "previous", enabled: false }, { id: "current", enabled: true }],
  })
})
