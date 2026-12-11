import { SystemOne } from "./system-one.js"
import type { Settings } from "../providers/typesafe-ai.js"
import { Auth } from "../route/auth.js"
import type { HttpOptions, ModelID } from "../schema/index.js"

export const typesafeEvaluationModel = (
  id: string | ModelID,
  settings?: Pick<Settings, "apiKey" | "baseURL"> & { readonly http?: HttpOptions },
) =>
  SystemOne.model({
    id,
    provider: "typesafe-ai",
    providerMetadataKey: "typesafe",
    auth: Auth.fromAuthentication(Auth.apiKey("TYPESAFE_API_KEY"), settings?.apiKey),
    baseURL: settings?.baseURL ?? "https://api.typesafe.ai/v1",
    http: settings?.http,
  })
