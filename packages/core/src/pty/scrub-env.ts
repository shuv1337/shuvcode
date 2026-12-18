const SENSITIVE_EXACT_KEYS = new Set([
  "OPENCODE_PASSWORD",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_STDIO_INIT",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
])

const SENSITIVE_PREFIXES = ["LTC_", "SHUVTUNNEL_", "OPENCODE_SERVER_", "CLAUDE_"]

export function isSensitiveRuntimeEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (SENSITIVE_EXACT_KEYS.has(upper)) return true
  return SENSITIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

export function scrubSensitiveRuntimeEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isSensitiveRuntimeEnvKey(key)) continue
    out[key] = value
  }
  return out
}

export function scrubProcessEnvInPlace(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (isSensitiveRuntimeEnvKey(key)) {
      delete env[key]
    }
  }
}
