import { Automation } from "@opencode/core/automation"
import { Instance } from "@opencode/core/instance/service"
import { Permission } from "@opencode/core/permission"
import { Session } from "@opencode/core/session"
import { AutomationNotFoundError, ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
import type { CreatePayload, ListQuery, UpdatePayload } from "@opencode/protocol/groups/automation"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"
import { CodeModeCaller } from "../internal"
import { requireCodeModeTargetFor } from "../codemode-caller"
import { missingSession } from "./session-error"

/** `automation.*` in the `server.experimental` group. Every route requires automations to be enabled where it runs. */
export const makeAutomation = Effect.gen(function* () {
  const automations = yield* Automation.Service
  const session = yield* Session.Service
  const instances = yield* Instance.Service
  const requireTarget = (caller: Session.ID, target: Session.ID) =>
    requireCodeModeTargetFor(session, instances)(caller, target).pipe(
      Effect.mapError((error) => new ForbiddenError({ message: error.message })),
    )
  const targetOf = (action?: CreatePayload["action"] | UpdatePayload["action"] | Automation.Action) => {
    if (action?.type !== "prompt" || action.to === undefined || !("session" in action.to)) return undefined
    return action.to.session
  }
  const guardCreate = Effect.fnUntraced(function* (payload: CreatePayload) {
    const caller = yield* CodeModeCaller
    if (caller === undefined) return
    if (payload.sessionID !== caller)
      return yield* new InvalidRequestError({
        message: "opencode:// automations must be created from the calling session.",
      })
    const target = targetOf(payload.action)
    if (target !== undefined) yield* requireTarget(caller, target)
  })
  const guardExisting = Effect.fnUntraced(function* (id: Automation.ID, action?: UpdatePayload["action"]) {
    const caller = yield* CodeModeCaller
    if (caller === undefined) return
    const record = yield* automations.get(id).pipe(
      Effect.catchTags({
        "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
        "Automation.DisabledError": () => Effect.fail(disabled()),
      }),
    )
    if (record.sessionID !== undefined) yield* requireTarget(caller, record.sessionID)
    for (const target of [targetOf(record.action), targetOf(action)]) {
      if (target !== undefined) yield* requireTarget(caller, target)
    }
  })

  return {
    create: (payload: CreatePayload) =>
      guardCreate(payload).pipe(
        Effect.andThen(
          // Stateless HTTP callers have no guaranteed UI listener to answer an interactive ask, so settle asks unattended.
          automations.create(payload).pipe(
            Effect.provideService(Permission.Unattended, []),
            Effect.map((data) => ({ data })),
            Effect.catchTags({
              "Automation.InvalidError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message, kind: "automation" })),
              "Automation.DisabledError": () => Effect.fail(disabled()),
              "Permission.BlockedError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
              "Permission.CorrectedError": (error) => Effect.fail(new ForbiddenError({ message: error.feedback })),
              "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
            }),
          ),
        ),
      ),
    update: (id: Automation.ID, payload: UpdatePayload) =>
      guardExisting(id, payload.action).pipe(
        Effect.andThen(
          automations.update({ ...payload, id }).pipe(
            Effect.provideService(Permission.Unattended, []),
            Effect.map((data) => ({ data })),
            Effect.catchTags({
              "Automation.InvalidError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message, kind: "automation" })),
              "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
              "Automation.DisabledError": () => Effect.fail(disabled()),
              "Permission.BlockedError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
              "Permission.CorrectedError": (error) => Effect.fail(new ForbiddenError({ message: error.feedback })),
              "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
            }),
          ),
        ),
      ),
    list: (query: ListQuery) =>
      automations.list(query).pipe(
        Effect.map((data) => ({ data })),
        Effect.catchTags({
          "Automation.InvalidError": (error) =>
            Effect.fail(new InvalidRequestError({ message: error.message, kind: "automation" })),
          "Automation.DisabledError": () => Effect.fail(disabled()),
          "Session.NotFoundError": (error) => Effect.fail(missingSession(error)),
        }),
      ),
    get: (id: Automation.ID) => managed(automations.get(id).pipe(Effect.map((data) => ({ data })))),
    pause: (id: Automation.ID) =>
      guardExisting(id).pipe(
        Effect.andThen(
          automations.pause(id).pipe(
            Effect.map((data) => ({ data })),
            Effect.catchTags({
              "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
              "Automation.DisabledError": () => Effect.fail(disabled()),
            }),
          ),
        ),
      ),
    resume: (id: Automation.ID) =>
      guardExisting(id).pipe(
        Effect.andThen(
          automations.resume(id).pipe(
            Effect.map((data) => ({ data })),
            Effect.catchTags({
              "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
              "Automation.DisabledError": () => Effect.fail(disabled()),
            }),
          ),
        ),
      ),
    run: (id: Automation.ID) =>
      guardExisting(id).pipe(
        Effect.andThen(
          automations.runNow(id).pipe(
            Effect.map((data) => ({ data })),
            Effect.catchTags({
              "Automation.InvalidError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message, kind: "automation" })),
              "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
              "Automation.DisabledError": () => Effect.fail(disabled()),
            }),
          ),
        ),
      ),
    remove: (id: Automation.ID) =>
      guardExisting(id).pipe(
        Effect.andThen(
          automations.remove(id).pipe(
            Effect.as(HttpApiSchema.NoContent.make()),
            Effect.catchTags({
              "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
              "Automation.DisabledError": () => Effect.fail(disabled()),
            }),
          ),
        ),
      ),
  }
})

function managed<A>(effect: Effect.Effect<A, Automation.NotFoundError | Automation.DisabledError>) {
  return effect.pipe(
    Effect.catchTags({
      "Automation.NotFoundError": (error) => Effect.fail(missingAutomation(error)),
      "Automation.DisabledError": () => Effect.fail(disabled()),
    }),
  )
}

function missingAutomation(error: { readonly automationID: Automation.ID }) {
  return new AutomationNotFoundError({
    automationID: error.automationID,
    message: `Automation not found: ${error.automationID}`,
  })
}

function disabled() {
  return new ForbiddenError({ message: new Automation.DisabledError().message })
}
