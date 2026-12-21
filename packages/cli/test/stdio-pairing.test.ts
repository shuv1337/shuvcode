import { expect, test } from "bun:test"
import { Clock, Effect, Redacted, Result } from "effect"
import { TestClock } from "effect/testing"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { decodeStdioInitPayload, requireRmmLease } from "../src/server-process"
import { isolatedEnv } from "./fixture/environment"

const code = "test_0123456789-abcd"

test.each([
  { code: "a".repeat(16), ttlSecs: 10 },
  { code, ttlSecs: 30 },
  { code: "z".repeat(64), ttlSecs: 60 },
])("accepts valid stdio pairing payload %#", async (pairing) => {
  const decoded = await Effect.runPromise(decodeStdioInitPayload(JSON.stringify({ pairing })))
  expect(decoded.pairing?.code && Redacted.value(decoded.pairing.code)).toBe(pairing.code)
  expect(decoded.pairing?.ttlSecs).toBe(pairing.ttlSecs)
})

test.each(
  [
    null,
    code,
    [code, 10],
    {},
    { code },
    { ttlSecs: 10 },
    { code: 42, ttlSecs: 10 },
    { code: "a".repeat(15), ttlSecs: 10 },
    { code: "a".repeat(65), ttlSecs: 10 },
    { code: `${code}!`, ttlSecs: 10 },
    { code: `${code}\n`, ttlSecs: 10 },
    { code, ttlSecs: 9 },
    { code, ttlSecs: 61 },
    { code, ttlSecs: 10.5 },
    { code, ttlSecs: "10" },
    { code, ttlSecs: 10, typo: true },
  ].map((pairing) => [pairing] as const),
)("rejects malformed stdio pairing payload %#", async (pairing) => {
  const decoded = await Effect.runPromise(Effect.result(decodeStdioInitPayload(JSON.stringify({ pairing }))))
  expect(Result.isFailure(decoded) && decoded.failure.message).toBe("Invalid OPENCODE_STDIO_INIT payload")
})

test("accepts legacy init and redacts malformed JSON errors", async () => {
  expect(await Effect.runPromise(decodeStdioInitPayload("{}"))).toEqual({})
  const decoded = await Effect.runPromise(Effect.result(decodeStdioInitPayload(`{"pairing":{"code":"${code}"`)))
  expect(Result.isFailure(decoded) && decoded.failure.message).toBe("Invalid OPENCODE_STDIO_INIT payload")
})

it.effect("RMM requires an absolute future lease within the supervisor's four-hour ceiling", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(1_800_000_000_000)
    const now = yield* Clock.currentTimeMillis
    for (const deadline of [undefined, now - 1, now, now + 14_400_001]) {
      expect(Result.isFailure(yield* Effect.result(requireRmmLease(deadline)))).toBe(true)
    }
    expect(yield* requireRmmLease(now + 14_400_000)).toBe(now + 14_400_000)
  }),
)

function launchStdio(root: string, rmm: boolean) {
  return Bun.spawn(
    [
      process.execPath,
      "run",
      ...(rmm ? ["--define=OPENCODE_RMM_BUILD:true"] : []),
      path.join(import.meta.dir, "../src/index.ts"),
      "serve",
      "--stdio",
      "--port",
      "0",
    ],
    {
      env: isolatedEnv(root, { OPENCODE_STDIO_INIT: "1", OPENCODE_CONFIG_CONTENT: undefined }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(25_000),
    },
  )
}

test.each([
  { rmm: true, pairing: { code, ttlSecs: 0 }, lease: true, error: "Invalid OPENCODE_STDIO_INIT payload" },
  { rmm: false, pairing: { code, ttlSecs: 60 }, lease: false, error: "RMM stdio options require an RMM build" },
  { rmm: false, pairing: undefined, lease: true, error: "RMM stdio options require an RMM build" },
])(
  "rejects invalid or wrong-binary RMM startup before announcing readiness %#",
  async ({ rmm, pairing, lease, error }) => {
    await using root = await tmpdir("rmm-init-invalid-")
    const child = launchStdio(root.path, rmm)
    try {
      child.stdin.write(JSON.stringify({ pairing, expiresAt: lease ? Date.now() + 120_000 : undefined }) + "\n")
      await child.stdin.flush()
      const [stdout, stderr, exit] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(stdout).toBe("")
      expect(stderr).toContain(error)
      expect(stderr.includes(code)).toBe(false)
      expect(exit).toBe(1)
    } finally {
      child.stdin.end()
    }
  },
)

test("an RMM stdio process serves the seeded code exactly once without printing it", async () => {
  await using root = await tmpdir("rmm-init-valid-")
  const child = launchStdio(root.path, true)
  const stderr = new Response(child.stderr).text()
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
  try {
    child.stdin.write(
      JSON.stringify({ password: "test-password", pairing: { code, ttlSecs: 60 }, expiresAt: Date.now() + 120_000 }) +
        "\n",
    )
    await child.stdin.flush()
    let stdout = ""
    while (!stdout.includes("\n")) {
      const result = await reader.read()
      if (result.done) throw new Error(await stderr)
      stdout += result.value
    }
    expect(stdout.includes(code)).toBe(false)
    const init: { url: string } = JSON.parse(stdout)
    const base = init.url
    const redemption = new URL(`/auth/connect/${code}`, base)
    const fetchOptions = { signal: AbortSignal.timeout(5_000) }
    const pair = await fetch(new URL("/api/pair", base), {
      ...fetchOptions,
      method: "POST",
      headers: { authorization: `Basic ${btoa("opencode:test-password")}` },
    })
    expect(pair.status).toBe(403)
    expect((await fetch(redemption, fetchOptions)).status).toBe(200)
    expect((await fetch(redemption, fetchOptions)).status).toBe(401)
  } finally {
    child.stdin.end()
    await reader.cancel()
    expect(await child.exited).toBe(0)
    expect((await stderr).includes(code)).toBe(false)
  }
})
