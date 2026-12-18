import { describe, expect, test } from "bun:test"
import { isSensitiveRuntimeEnvKey, scrubProcessEnvInPlace, scrubSensitiveRuntimeEnv } from "../../src/pty/scrub-env.js"

describe("scrubSensitiveRuntimeEnv", () => {
  test("strips LTC_*, SHUVTUNNEL_*, OPENCODE_SERVER_*, and sensitive exact keys case-insensitively", () => {
    const input = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-home",
      LTC_EPHEMERAL_TOKEN: "ltc-secret",
      ltc_claim_code: "claim-secret",
      SHUVTUNNEL_ADMIN_TOKEN: "st-secret",
      shuvtunnel_token: "st-secret-2",
      OPENCODE_SERVER_PASSWORD: "pw-1",
      Opencode_Server_Username: "opencode",
      OPENCODE_PASSWORD: "pw-2",
      OPENCODE_CONFIG_CONTENT: '{"secret":true}',
      OPENCODE_STDIO_INIT: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-secret",
      CLAUDE_SETUP_TOKEN: "sk-ant-oat01-setup",
      NORMAL_VAR: "keep-me",
    }

    const scrubbed = scrubSensitiveRuntimeEnv(input)
    expect(scrubbed).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-home",
      NORMAL_VAR: "keep-me",
    })
    expect(isSensitiveRuntimeEnvKey("ltc_anything")).toBe(true)
    expect(isSensitiveRuntimeEnvKey("SHUVTUNNEL_API")).toBe(true)
    expect(isSensitiveRuntimeEnvKey("PATH")).toBe(false)
  })

  test("scrubProcessEnvInPlace mutates target env object cleanly", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      LTC_LEASE_JWT: "eyJ...",
      SHUVTUNNEL_TOKEN: "tok",
      OPENCODE_SERVER_PASSWORD: "pw",
    }
    scrubProcessEnvInPlace(env)
    expect(env).toEqual({ PATH: "/usr/bin" })
  })
})
