import { expect, test } from "bun:test"
import { captionSymbolColor, firstPaintBackground, nativeThemeSource } from "./first-paint"

test.each([
  { stored: undefined, system: "light", source: "dark", background: "#05080f", caption: "#94a3b8" },
  { stored: "invalid", system: "light", source: "dark", background: "#05080f", caption: "#94a3b8" },
  { stored: "light", system: "dark", source: "light", background: "#f9fbfc", caption: "#64748b" },
  { stored: "system", system: "light", source: "system", background: "#f9fbfc", caption: "#64748b" },
] as const)("paints the first frame for stored scheme $stored and $system system", (row) => {
  const source = nativeThemeSource(row.stored)
  const tone = source === "system" ? row.system : source

  expect(source).toBe(row.source)
  expect(firstPaintBackground(tone)).toBe(row.background)
  expect(captionSymbolColor(tone)).toBe(row.caption)
})
