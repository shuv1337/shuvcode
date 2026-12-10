import { Reference } from "@opencode/core/reference"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"
import { redactReferenceInfo } from "../redact"

export const ReferenceHandler = HttpApiBuilder.group(Api, "server.reference", (handlers) =>
  handlers.handle("reference.list", () =>
    response(
      Reference.Service.use((reference) => reference.list()).pipe(
        Effect.map((references) => references.map(redactReferenceInfo)),
      ),
    ),
  ),
)
