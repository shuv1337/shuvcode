/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { createStore, produce } from "solid-js/store"
import { SidebarContext } from "../../src/feature-plugins/sidebar/context"

function context(options?: { cost?: number; tokens?: number; limit?: number; collapsed?: boolean }) {
  const color = RGBA.fromInts(200, 200, 200)
  const [collapsed, setCollapsed] = createStore({ root: options?.collapsed === true })
  return {
    theme: { text: { base: color, muted: color } },
    storage: {
      store: () =>
        [
          collapsed,
          (mutation: (draft: { root: boolean }) => void) => {
            setCollapsed(produce(mutation))
            return Promise.resolve()
          },
        ] as const,
    },
    data: {
      session: {
        get: () => ({ location: { directory: "/workspace" } }),
        cost: () => options?.cost ?? 0,
        message: {
          list: () =>
            options?.tokens
              ? [
                  {
                    id: "message",
                    type: "assistant",
                    model: { providerID: "provider", id: "model" },
                    tokens: {
                      input: options.tokens,
                      output: 0,
                      reasoning: 0,
                      cache: { read: 0, write: 0 },
                    },
                  },
                ]
              : [],
        },
      },
      location: {
        model: {
          list: () =>
            options?.limit
              ? [{ providerID: "provider", id: "model", limit: { context: options.limit } }]
              : [],
        },
      },
    },
  } as unknown as Context
}

test("sidebar omits context before usage is available", async () => {
  const app = await testRender(() => <SidebarContext context={context()} sessionID="session" />, {
    width: 42,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Context")
    expect(app.captureCharFrame()).not.toContain("Not measured")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows available context usage", async () => {
  const app = await testRender(() => <SidebarContext context={context({ tokens: 1234 })} sessionID="session" />, {
    width: 42,
    height: 8,
  })

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Context")
    expect(app.captureCharFrame()).toContain("1,234 tokens")
  } finally {
    app.renderer.destroy()
  }
})

test("collapsed context shows a compact token count and percent", async () => {
  const app = await testRender(
    () => (
      <SidebarContext
        context={context({ tokens: 308_000, limit: 500_000, collapsed: true, cost: 19.35 })}
        sessionID="session"
      />
    ),
    { width: 42, height: 8 },
  )

  try {
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Context")
    expect(frame).toContain("308k 62%")
    expect(frame).not.toContain("tokens")
    expect(frame).not.toContain("spent")
  } finally {
    app.renderer.destroy()
  }
})

test("clicking the context header collapses the detail", async () => {
  const app = await testRender(
    () => (
      <SidebarContext context={context({ tokens: 308_000, limit: 500_000, cost: 19.35 })} sessionID="session" />
    ),
    { width: 42, height: 8 },
  )

  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("308,000 tokens")
    const row = app.captureCharFrame().split("\n").findIndex((line) => line.includes("Context"))
    expect(row).toBeGreaterThanOrEqual(0)
    await app.mockMouse.click(2, row)
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("308k 62%")
    expect(frame).not.toContain("tokens")
    expect(frame).not.toContain("spent")
  } finally {
    app.renderer.destroy()
  }
})

test("sidebar shows cold start, warm cache hit %, and subagent spend breakdown", async () => {
  const color = RGBA.fromInts(200, 200, 200)
  const makeCtx = (opts: {
    input: number
    cacheRead: number
    cacheWrite?: number
    cost: number
    subagentCost: number
    supportsCache?: boolean
  }) => {
    const [collapsed, setCollapsed] = createStore({ root: false })
    return {
      theme: { text: { base: color, muted: color } },
      storage: {
        store: () =>
          [
            collapsed,
            (mutation: (draft: { root: boolean }) => void) => {
              setCollapsed(produce(mutation))
              return Promise.resolve()
            },
          ] as const,
      },
      data: {
        session: {
          get: () => ({ location: { directory: "/workspace" }, cost: opts.cost }),
          cost: () => opts.cost + opts.subagentCost,
          message: {
            list: () => [
              {
                id: "m1",
                type: "assistant",
                model: { providerID: "opencode", id: "deepseek-v4.1-flash" },
                tokens: {
                  input: opts.input,
                  output: 50,
                  reasoning: 0,
                  cache: { read: opts.cacheRead, write: opts.cacheWrite ?? 0 },
                },
              },
            ],
          },
        },
        location: {
          model: {
            list: () =>
              opts.supportsCache
                ? [{ providerID: "opencode", id: "deepseek-v4.1-flash", limit: { context: 128_000 }, cost: [{ input: 0.12, output: 0.48, cache: { read: 0.0024, write: 0 } }] }]
                : [],
          },
        },
      },
    } as unknown as Context
  }

  // Non-caching provider (no cache pricing and zero cache tokens) must not show a false "cold start" label.
  const noCache = await testRender(
    () => <SidebarContext context={makeCtx({ input: 5000, cacheRead: 0, cost: 0.1, subagentCost: 0 })} sessionID="s0" />,
    { width: 42, height: 10 },
  )
  try {
    await noCache.renderOnce()
    expect(noCache.captureCharFrame()).not.toContain("cold start")
    expect(noCache.captureCharFrame()).not.toContain("cached")
  } finally {
    noCache.renderer.destroy()
  }

  // Caching model on cold start (or with cacheWrite > 0) shows "cold start · 0% cached".
  const cold = await testRender(
    () => (
      <SidebarContext
        context={makeCtx({ input: 5000, cacheRead: 0, cost: 0.1, subagentCost: 0, supportsCache: true })}
        sessionID="s1"
      />
    ),
    { width: 42, height: 10 },
  )
  try {
    await cold.renderOnce()
    expect(cold.captureCharFrame()).toContain("cold start · 0% cached")
    expect(cold.captureCharFrame()).not.toContain("subagents")
  } finally {
    cold.renderer.destroy()
  }

  const warm = await testRender(
    () => (
      <SidebarContext
        context={makeCtx({ input: 100, cacheRead: 99_900, cost: 0.12, subagentCost: 0.45 })}
        sessionID="s2"
      />
    ),
    { width: 42, height: 10 },
  )
  try {
    await warm.renderOnce()
    const frame = warm.captureCharFrame()
    expect(frame).toContain("99.9% cached")
    expect(frame).toContain("$0.57 spent")
    expect(frame).toContain("$0.45 subagents")
  } finally {
    warm.renderer.destroy()
  }
})
