import { SystemOne } from "../protocols/system-one.js"
import { Provider } from "../provider.js"
import { Auth } from "../route/auth.js"
import type { HttpOptions, ModelID } from "../schema/index.js"
import { typesafeEvaluation } from "./typesafe-evaluation.js"

const baseURL = "https://api.typesafe.ai/v1"
const auth = Auth.apiKey("TYPESAFE_API_KEY")
export const typesafeAI = Provider.make({
  id: "typesafe-ai",
  baseURL,
  auth,
  metadataKey: "typesafe",
  // Required for images; text-only requests are unchanged with it.
  apis: { decision: SystemOne.api.with({ headers: { "TypeSafe-Danger-Zone-Images": "true" } }) },
})

export type Settings = Provider.SettingsOf<typeof typesafeAI>

export const evaluation = (
  modelID: string | ModelID,
  settings?: Pick<Settings, "apiKey" | "baseURL"> & { readonly http?: HttpOptions },
) =>
  typesafeEvaluation({
    id: modelID,
    provider: "typesafe-ai",
    auth: Auth.fromAuthentication(auth, settings?.apiKey),
    baseURL: settings?.baseURL ?? baseURL,
    http: settings?.http,
  })

export * as TypeSafeAI from "./typesafe-ai.js"
