import { describe, expect } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { Model } from "@opencode/core/model"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentRecovery } from "@opencode/core/session/subagent-recovery"
import { Shell } from "@opencode/core/shell"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer } from "effect"
import { tempGlobalLayer } from "../../fixture/global"
import { offlineModels } from "../../fixture/models"
import { daemonShells } from "../../fixture/shell-daemon"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { it } from "../../lib/effect"

const harness = Effect.fnUntraced(function* (shell?: Shell.Interface) {
  const context = yield* Layer.build(
    AppNodeBuilder.build(
      LayerNode.group([Database.node, Bus.node, Job.node, Session.node, SessionStore.node, SessionRestart.node]),
      [
        Database.node.replace(Database.configured({ path: ":memory:" })),
        Global.node.replace(tempGlobalLayer),
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        SessionExecution.node.replace(SessionExecution.noopLayer),
        offlineModels,
        ...(shell ? [Shell.node.replace(Layer.succeed(Shell.Service, shell))] : []),
      ],
    ),
  )
  return {
    db: Context.get(context, Database.Service).db,
    bus: Context.get(context, Bus.Service),
    jobs: Context.get(context, Job.Service),
    sessions: Context.get(context, Session.Service),
    store: Context.get(context, SessionStore.Service),
    restart: Context.get(context, SessionRestart.Service),
  }
})

const model = Model.Ref.parse("test/fixture")
const agent = Agent.ID.make("general")

const startTool = Effect.fnUntraced(function* (
  bus: Bus.Interface,
  sessionID: Session.ID,
  name: string,
  id: string,
  input: Record<string, string>,
) {
  const assistantMessageID = SessionMessage.ID.create()
  yield* bus.publish(SessionEvent.Step.Started, { sessionID, assistantMessageID, agent, model, started: 0 })
  yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID, id, name })
  yield* bus.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID, id, input, executed: false })
  return assistantMessageID
})

describe("SessionRestart Code Mode", () => {
  for (const status of ["completed", "error", "cancelled"] as const) {
    it.live(`delivers a ${status} ordinary subagent report for a reused legacy Code Mode child`, () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
        const parent = yield* h.sessions.create({ location: { directory } })
        const childID = Session.ID.create()
        yield* h.sessions.create({
          id: childID,
          parentID: parent.id,
          metadata: { [CodeModeAgents.METADATA_KEY]: { childID, structured: false } },
        })
        const notificationID = SessionMessage.ID.create()
        yield* h.db
          .insert(JobTable)
          .values({
            notification_id: notificationID,
            id: childID,
            session_id: parent.id,
            child_session_id: childID,
            kind: "subagent",
            title: "Continue inspection",
            status,
            ...(status === "completed" ? { output: "Inspection finished" } : { error: "Inspection stopped" }),
            recovery: {
              kind: "subagent",
              parentSessionID: parent.id,
              childSessionID: childID,
              agent,
              description: "Continue inspection",
            },
          })
          .run()

        yield* h.restart.resumeSuspendedSessions
        yield* h.restart.resumeSuspendedSessions

        expect(yield* h.sessions.inbox(parent.id)).toMatchObject([{ id: notificationID, type: "synthetic" }])
        expect(CodeModeAgents.isClosedWorker(childID, (yield* h.sessions.get(childID)).metadata)).toBe(false)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    )
  }

  it.live("stops a foreground shell in an unclaimed prepared child of a dead worker before settling its call", () =>
    Effect.gen(function* () {
      const daemon = yield* daemonShells()
      const directory = AbsolutePath.make(daemon.directory)
      const shell = yield* daemon.openShell(directory)
      const h = yield* harness(shell)
      const workerID = Session.ID.create()
      yield* h.sessions.create({
        id: workerID,
        location: { directory },
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: workerID, structured: false } },
      })
      const child = yield* h.sessions.create({ parentID: workerID })
      const input = { agent, description: "Inspect state", prompt: "Inspect state" }
      const assistantMessageID = yield* startTool(h.bus, workerID, "subagent", "call-child", input)
      yield* h.bus.publish(SessionEvent.Tool.SubagentPrepared, {
        sessionID: workerID,
        assistantMessageID,
        id: "call-child",
        recovery: {
          childSessionID: child.id,
          inboxID: SessionMessage.ID.create(),
          inputDigest: SubagentRecovery.digest(input),
          agent,
          model,
        },
      })
      const command = "sleep 60"
      const shellMessageID = yield* startTool(h.bus, child.id, "shell", "call-shell", { command })
      yield* shell.create({
        shell: "/bin/sh",
        cwd: directory,
        command,
        waited: true,
        toolCall: { sessionID: child.id, assistantMessageID: shellMessageID, callID: "call-shell" },
      })
      const [process] = daemon.daemon.processes
      if (!process) return yield* Effect.die("Missing daemon command")
      yield* h.store.claim(workerID)
      expect(yield* h.store.listSuspended()).toEqual([workerID])

      yield* h.restart.resumeSuspendedSessions
      yield* h.restart.resumeSuspendedSessions

      expect(daemon.signals(process.id)).toEqual(["SIGTERM"])
      expect((yield* h.sessions.context(child.id)).find((message) => message.id === shellMessageID)).toMatchObject({
        content: [{ id: "call-shell", state: { status: "error", error: { type: "aborted" } } }],
      })
      expect(yield* h.store.listSuspended()).toEqual([])
    }),
  )
})
