export * as SessionRestart from "./restart.js"

import { Cause, Context, DateTime, Deferred, Effect, Exit, Layer, Option, Schema } from "effect"
import { isReadonlyArrayNonEmpty } from "effect/Array"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { ID } from "@opencode/schema/shell"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { Agent } from "../../agent.js"
import { BlobStore } from "../../blob-store.js"
import { Bus } from "../../bus.js"
import { Database } from "../../database/database.js"
import { Environments } from "../../environments.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { Instance } from "../../instance/service.js"
import { Job } from "../../job.js"
import { Permission } from "../../permission.js"
import { Plugin } from "../../plugin.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeJob } from "../../codemode/job.js"
import { CodeModeRepl } from "../../codemode/repl.js"
import { CodeModeSnapshotFile } from "../../codemode/snapshot-file.js"
import { CodeModeSnapshots } from "../../codemode/snapshots.js"
import { Session } from "../../session.js"
import { SessionContext } from "../context.js"
import { Shell } from "../../shell.js"
import { ImageGenerateTool } from "../../tool/plugin/image-generate.js"
import { ShellTool } from "../../tool/plugin/shell.js"
import { VideoGenerateTool } from "../../tool/plugin/video-generate.js"
import { VideoGeneration } from "../../video-generation.js"
import { SessionEvent } from "../event.js"
import { SessionExecution } from "../execution.js"
import { SessionHistory } from "../history.js"
import { SessionInbox } from "../inbox.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"
import { SessionInboxTable, SessionPartTable } from "../sql.js"
import { ShellResult } from "../../shell/result.js"
import { Tool } from "../../tool.js"
import { waitOffered } from "../../tool/wait-guidance.js"
import { ToolOutput } from "../../tool-output.js"
import { SubagentCompletion } from "../subagent-completion.js"
import { SubagentJob } from "../subagent-job.js"
import { SubagentRecovery } from "../subagent-recovery.js"
import { SubagentTool } from "../../tool/plugin/subagent.js"
import { SessionMessage } from "../message.js"
import { StepFailedError } from "../error.js"
import { SessionStopTree } from "../stop-tree.js"
import { SubagentReport } from "./subagent-report.js"

const CONTINUE_AFTER_SERVER_RESTART =
  "The server restarted while you were working. Continue from where you left off without repeating completed work."

const RESUME_EXHAUSTED = {
  type: "aborted",
  message: "Execution was interrupted repeatedly and will not be resumed automatically.",
} as const

export interface Options {
  /**
   * Times a single turn may be resumed before it is terminalized instead.
   * The counter is durable and only a terminal event resets it, so a turn
   * that keeps dying cannot crash-loop across restarts. Turns that complete
   * never accumulate: the budget is per-turn, not per-session.
   */
  readonly maxAttempts?: number
}

const DEFAULT_MAX_ATTEMPTS = 10

type Notices = Pick<Session.Interface, "synthetic">

/** The data an execute call saves: the run its snapshot and remote work are keyed by. */
const CodeModeRunData = Schema.Struct({ runID: Schema.String })

// Records an execute call whose Code Mode shells a boot sweep must not stop: its script job may resume and wait on
// the commands the call started. The sweep protects by call ID, because the job record carries only the run ID.
const protectCodeModeCall = (
  protectedCalls: Map<SessionSchema.ID, Set<string>>,
  sessionID: SessionSchema.ID,
  callID: string,
) => {
  const calls = protectedCalls.get(sessionID) ?? new Set<string>()
  calls.add(callID)
  protectedCalls.set(sessionID, calls)
}

export interface Interface {
  /**
   * Resumes Sessions whose execution claim was never released — turns orphaned
   * by a process that died without teardown, or interrupted by a graceful
   * shutdown (which preserves the claim on purpose). Unrecoverable executions
   * are released; recoverable ones keep the claim until settlement.
   */
  readonly resumeSuspendedSessions: Effect.Effect<void>
}

/**
 * Recovery for orphaned executions. Claims are written at turn start by
 * SessionExecution, so this sweep needs no cooperation from the previous
 * process: crash, SIGKILL, isolate eviction, and graceful restart all leave
 * the same durable signature.
 *
 * Recovery is at-least-once: local coordination prevents concurrent drains,
 * not repeated external side effects after a crash.
 *
 * The sweep assumes every orphaned claim's owner is dead. The managed-server
 * protocol guarantees this: a successor is only spawned after the previous
 * process is confirmed dead (client service `kill`/`evict` poll the PID), the
 * registration lock admits one managed server at a time, and unregistered
 * servers sharing the database never sweep. The service is inert until called
 * — the managed server invokes it at boot; embedders may call it from their
 * own start-up.
 */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRestart") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const execution = yield* SessionExecution.Service
      const bus = yield* Bus.Service
      const jobs = yield* Job.Service
      const sessions = yield* Session.Service
      const instances = yield* Instance.Service
      const snapshots = yield* CodeModeSnapshots.Service
      const repl = yield* CodeModeRepl.Service
      const db = (yield* Database.Service).db
      const scope = yield* Effect.scope
      const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
      const preparedInFlight = new Set<SessionSchema.ID>()

      const wake = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const owner = yield* store.get(sessionID)
        if (owner && !owner.revert) yield* execution.wake(sessionID)
      })
      const { stopTree } = SessionStopTree.make(sessions, jobs)

      // The boot-only Code Mode cleanup depends on data and retained shells that only full_codemode writes.
      const fullCodemode = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return false
        return yield* Flag.enabled("full_codemode").pipe(
          instances.provide(session),
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)),
        )
      })

      const waitOfferedFor = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return false
        return yield* Flag.Service.use((flags) => Effect.succeed(waitOffered(flags))).pipe(
          instances.provide(session),
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(false)),
        )
      })
      const subagentJoinFor = SubagentReport.subagentJoinEnabledFor(store, instances)

      const prepareResume = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, withinExecution = false) {
        // Durable before the resume runs, so a crash inside the resumed turn is
        // counted by the next sweep and the budget cannot be dodged.
        const attempts = yield* store.countResume(sessionID)
        if (attempts === undefined) return false
        if (attempts > maxAttempts) {
          // A prepared execution settles its own failure; other recovery paths
          // still terminalize here because they have not registered ownership.
          if (!withinExecution)
            yield* bus.publish(
              SessionEvent.Execution.Failed,
              { sessionID, error: RESUME_EXHAUSTED },
              { commit: (seq) => store.release(sessionID, seq) },
            )
          return false
        }
        yield* bus.publish(SessionEvent.Synthetic, {
          sessionID,
          text: CONTINUE_AFTER_SERVER_RESTART,
          description: "Continuing after restart",
          metadata: { notice: "restart" },
        })
        return true
      })

      const restartMessage = (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
        failure?: string,
      ) => {
        if (recovery.kind === "codemode") return CodeModeJob.notice(background)
        const state = background.status === "running" ? "cancelled" : background.status
        if (recovery.kind === "shell") {
          const text =
            background.status === "running"
              ? "Command cancelled because the server restarted"
              : state === "completed"
                ? (background.output ?? "Command completed")
                : state === "error"
                  ? (background.error ?? "Command failed")
                  : "Command cancelled"
          return {
            description: recovery.command,
            ...ShellResult.notification({
              jobID: background.id,
              shellID: recovery.shellID,
              command: recovery.command,
              state,
              text,
            }),
          }
        }
        if (recovery.kind === "video") {
          const body =
            background.status === "running"
              ? `Video request for ${recovery.path} couldn't be saved after the server restarted: ${failure ?? "an unexpected recovery error"}.`
              : state === "completed"
                ? (background.output ?? `Video request finished. Saved video: ${recovery.path}.`)
                : state === "error"
                  ? (background.error ?? `Video request failed for ${recovery.path}.`)
                  : `Video request for ${recovery.path} was cancelled.`
          return {
            description: "Video generation",
            text: VideoGenerateTool.notice({ id: background.id, state, body }),
            metadata: { source: VideoGenerateTool.name, jobID: background.id, state, path: recovery.path },
          }
        }
        const body =
          background.status === "running"
            ? `Image request for ${recovery.path} was cancelled because the server restarted.`
            : state === "completed"
              ? (background.output ?? `Image request finished. Saved image: ${recovery.path} (${recovery.model}).`)
              : state === "error"
                ? (background.error ?? `Image request failed for ${recovery.path}.`)
                : `Image request for ${recovery.path} was cancelled.`
        return {
          description: "Image generation",
          text: ImageGenerateTool.notice({ id: background.id, state, body }),
          metadata: {
            source: "generate_image",
            jobID: background.id,
            state,
            path: recovery.path,
          },
        }
      }

      const recoverToolJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Exclude<Job.Recovery, { kind: "subagent" }>,
        /** A Code Mode interruption notice wakes its idle owner, which has no execution left to report it. */
        notice?: { readonly notices: Notices; readonly resume: boolean },
        /** Why a still-running video job could not be recovered, reported instead of guessing a cause. */
        failure?: string,
      ) {
        const delivered = yield* (notice?.notices ?? sessions)
          .synthetic({
            id: background.notificationID,
            sessionID: recovery.sessionID,
            ...restartMessage(background, recovery, failure),
            // Restart notices must not revive idle owners of long-lived background tools.
            // Interrupted executions resume separately after their notices are admitted.
            resume: notice?.resume ?? false,
          })
          .pipe(
            Effect.as(true),
            // The owner may be deleted after the pending row was read; the notice is owed
            // to nobody, so acknowledge the row instead of failing the whole sweep.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Retain the owner's row: the conflict proves another item already owns the ID,
            // so deleting it would lose the notice without admitting anything.
            Effect.catchTag("Session.SyntheticConflictError", (error) =>
              Effect.logWarning("Failed to admit recovered tool notification due to ID conflict", {
                notificationID: background.notificationID,
                sessionID: recovery.sessionID,
                error,
              }).pipe(Effect.as(false)),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("Unexpected failure delivering recovered tool notification", {
                    notificationID: background.notificationID,
                    sessionID: recovery.sessionID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        if (!delivered) return delivered
        yield* jobs.completeBackground(background.notificationID)
        return delivered
      })

      // The video service keeps polling a running video itself, here or in another server, so the tool's wait, copy and
      // notice just continue. Without the session's Location it is reported as lost.
      const recoverVideoJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "video" }>,
        notices: Notices,
      ) {
        if (background.status !== "running") return yield* recoverToolJob(background, recovery)
        const session = yield* store.get(recovery.sessionID)
        if (!session) return yield* recoverToolJob(background, recovery, undefined, "its session no longer exists")
        const optional = <I, S>(service: Context.Service<I, S>) =>
          Effect.map(Effect.serviceOption(service), Option.getOrUndefined)
        const recovered = yield* Effect.all([
          optional(VideoGeneration.Service),
          optional(BlobStore.Service),
          optional(Environment.Service),
          optional(Environments.Service),
          optional(FileAccess.Service),
          optional(Permission.Service),
        ]).pipe(
          instances.provide(session),
          Effect.map((services) => ({ _tag: "Available" as const, services })),
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () =>
            Effect.succeed({ _tag: "DirectoryNotFound" as const }),
          ),
        )
        if (recovered._tag === "DirectoryNotFound")
          return yield* recoverToolJob(background, recovery, undefined, "its project folder no longer exists")
        const [videos, blobs, environment, environments, access, permission] = recovered.services
        if (!videos || !blobs || !environment)
          return yield* recoverToolJob(background, recovery, undefined, "an unexpected recovery error")
        const trackBase = {
          jobs,
          sessions: notices,
          videos,
          blobs,
          scope,
          notificationID: background.notificationID,
          sessionID: recovery.sessionID,
          videoID: recovery.videoID,
          path: recovery.path,
        }
        if (!recovery.target) return yield* VideoGenerateTool.track({ ...trackBase, files: environment.files })
        if (!environments || !access || !permission)
          return yield* recoverToolJob(background, recovery, undefined, "an unexpected recovery error")
        const target = recovery.target
        const environmentOf = (id: Environment.ID) =>
          id === environment.id ? Effect.succeed(environment) : environments.get(id)
        const targetEnvironment = yield* environmentOf(target.base.environment.id)
        const cwd = target.cwd
          ? { absolute: target.cwd.absolute, environment: yield* environmentOf(target.cwd.environment.id) }
          : undefined
        const resume = VideoGenerateTool.track({
          ...trackBase,
          files: targetEnvironment.files,
          authorization: {
            access,
            permission,
            context: {
              sessionID: recovery.sessionID,
              agent: target.agent ?? session.agent ?? Agent.defaultID,
              messageID: target.messageID,
              id: target.callID,
            },
            base: target.base,
            authorizedExternal: new Set(target.authorizedExternal),
          },
        })
        yield* cwd ? Effect.provideService(resume, Environment.CurrentWorkingDirectory, cwd) : resume
      })

      // With full_codemode every execute call is a job, and its run ID is the job's ID, so a planned handoff leaves a
      // snapshot the next server can wait on again. Without a usable snapshot the job is reported as interrupted.
      type CodeModeCall = {
        readonly messageID: SessionMessage.ID
        readonly callID: string
        readonly executed: boolean
        readonly running: boolean
        readonly runID: string
        /** The input the call ran with, which its after hook reports when a resumed run settles. */
        readonly input: Record<string, unknown>
      }

      /**
       * A script this boot can resume, collected before its job starts. Recovery settles every other saved run first, so
       * an `agent()` child is classified before the resumed script waits on it.
       */
      type ResumableCodeModeScript = {
        readonly sessionID: SessionSchema.ID
        /** The execute call the script runs, whose started commands the shell sweep must spare. */
        readonly callID: string
        readonly background: Job.Background
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
        readonly worker: boolean
        readonly closed: Effect.Effect<boolean>
        readonly started: Effect.Effect<void>
      }

      // One execute call, running or (after a resume) completed with its job's ID.
      const codeModeCall = (messageID: SessionMessage.ID, part: SessionMessage.AssistantContent) => {
        if (part.type !== "tool" || part.name !== "execute") return undefined
        if (part.state.status === "running") {
          const data = Option.getOrUndefined(Schema.decodeUnknownOption(CodeModeRunData)(part.state.data))
          return data === undefined
            ? undefined
            : {
                messageID,
                callID: part.id,
                executed: part.executed === true,
                running: true,
                runID: data.runID,
                input: part.state.input,
              }
        }
        if (part.state.status !== "completed") return undefined
        const jobID = part.state.metadata?.jobID
        return typeof jobID === "string"
          ? {
              messageID,
              callID: part.id,
              executed: part.executed === true,
              running: false,
              runID: jobID,
              input: part.state.input,
            }
          : undefined
      }

      // The execute calls in a session's messages, running or (after a resume) completed with their job's ID.
      const codeModeCalls = (messages: ReadonlyArray<SessionMessage.Info>) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) => {
                const call = codeModeCall(message.id, part)
                return call === undefined ? [] : [call]
              })
            : [],
        )

      // `load` reads from the latest completed compaction, so a call can fall out of view while its job keeps running.
      // Find the saved part by the run ID that keys its snapshot instead.
      const codeModeCallForRun = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, runID: string) {
        const row = yield* db
          .select()
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, sessionID),
              eq(SessionPartTable.type, "tool"),
              sql`(json_extract(${SessionPartTable.data}, '$.state.data.runID') = ${runID} or json_extract(${SessionPartTable.data}, '$.state.metadata.jobID') = ${runID})`,
            ),
          )
          .orderBy(asc(SessionPartTable.ordinal))
          .get()
          .pipe(Effect.orDie)
        if (!row) return undefined
        const part = Option.getOrUndefined(Schema.decodeUnknownOption(SessionMessage.AssistantContent)(row.data))
        return part === undefined ? undefined : codeModeCall(row.message_id, part)
      })

      // Builds the session's execute tool the way a turn does and asks it to wait on the call's saved run. Flag off and
      // an unavailable Location are distinct: the first is today's restart, the second is a run whose session cannot
      // be reached at all and whose interruption must still be reported.
      type ResumedCodeMode = {
        readonly _tag: "Resumed"
        readonly execute: Effect.Effect<Tool.NormalizedResult, Tool.Error>
        readonly output: ToolOutput.Interface
      }
      const resumeCodeModeCall = (
        session: SessionSchema.Info,
        call: CodeModeCall,
      ): Effect.Effect<ResumedCodeMode | { readonly _tag: "FlagOff" } | { readonly _tag: "Unavailable" }> =>
        Effect.gen(function* () {
          if (!(yield* Flag.enabled("full_codemode"))) return { _tag: "FlagOff" } as const
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          const context = yield* SessionContext.Service
          const selection = yield* context.select(session.id)
          const resume = selection.tools.resume
          if (resume === undefined) return { _tag: "Unavailable" } as const
          const output = yield* Effect.serviceOption(ToolOutput.Service)
          if (Option.isNone(output)) return { _tag: "Unavailable" } as const
          const waiting = yield* resume({
            sessionID: session.id,
            agent: selection.agent.id,
            messageID: call.messageID,
            callID: Tool.CallID.make(call.callID),
            runID: call.runID,
            input: call.input,
          })
          if (Option.isNone(waiting)) return { _tag: "Unavailable" } as const
          return {
            _tag: "Resumed",
            // The job outlives this call's instance selection, so it holds the Location's lease itself.
            execute: instances
              .provide(session)(waiting.value)
              .pipe(Effect.mapError((error) => new Tool.Error({ message: error.message }))),
            output: output.value,
          } as const
        }).pipe(
          instances.provide(session),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause as Cause.Cause<never>)
              : Effect.logDebug("Code Mode run cannot resume from its session", {
                  sessionID: session.id,
                  runID: call.runID,
                  cause,
                }).pipe(Effect.as({ _tag: "Unavailable" as const })),
          ),
        )

      // Discards a saved run the sweep refuses to resume, through the execute tool's cancel phase, which stops the work
      // its calls had running before removing its snapshot. The registry, not a request's filtered inventory, finds
      // the saved tools, so a discarded run still stops its shell with full_codemode off or execute hidden.
      const discardCodeModeRun = Effect.fnUntraced(function* (
        session: SessionSchema.Info | undefined,
        sessionID: SessionSchema.ID,
        runID: string,
        call?: CodeModeCall,
      ) {
        // The cancel runs under the call's own ID when its part is known; otherwise under a fresh ID, since the saved
        // run records its own call inside the snapshot.
        const messageID = call?.messageID ?? SessionMessage.ID.create()
        const callID = Tool.CallID.make(call?.callID ?? runID)
        if (session) {
          const discarded = yield* Effect.gen(function* () {
            // Cold-boot Locations activate plugins asynchronously; wait so a plugin's durable tool is registered.
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const tools = yield* Tool.Service
            yield* tools.discard({
              sessionID,
              agent: session.agent ?? Agent.defaultID,
              messageID,
              callID,
              runID,
            })
          }).pipe(instances.provide(session), Effect.exit)
          if (Exit.isSuccess(discarded)) return
          if (Cause.hasInterruptsOnly(discarded.cause))
            return yield* Effect.failCause(discarded.cause as Cause.Cause<never>)
          yield* Effect.logDebug("Failed to discard a Code Mode run through its tools", {
            sessionID,
            runID,
            cause: discarded.cause,
          })
        }
        // The session or its Location services are gone: the snapshot store is global, so remove the run's file itself
        // once its header proves it belongs to this run and session.
        const saved = yield* snapshots.read(runID)
        if (Option.isNone(saved)) return
        if (saved.value.header.runID !== runID || saved.value.header.sessionID !== sessionID) return
        yield* snapshots.remove(runID)
      })

      const backgrounded = (sessionID: SessionSchema.ID, call: CodeModeCall, jobID: string) =>
        call.running
          ? bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: call.messageID,
              id: call.callID,
              content: [{ type: "text", text: CodeModeJob.backgrounded(jobID) }],
              metadata: { jobID },
              executed: call.executed,
            })
          : Effect.void

      // Settles a running execute part whose run no boot will wait on again, so it cannot report a second time.
      const failCodeModeCall = (sessionID: SessionSchema.ID, call: CodeModeCall) =>
        bus.publish(SessionEvent.Tool.Failed, {
          sessionID,
          assistantMessageID: call.messageID,
          id: call.callID,
          error: { type: "aborted", message: "Interrupted by server restart." },
          executed: call.executed,
        })

      // A resumed job's session was marked closed while no worker was open here. The in-process handle set is empty at
      // boot, so ask the persisted marker instead.
      const closedWorker = (sessionID: SessionSchema.ID) =>
        Effect.map(
          store.get(sessionID),
          (session) => session === undefined || CodeModeAgents.isClosedWorker(session.id, session.metadata),
        )

      // A resumed script, with the call it runs so the shell sweep knows which started commands it still waits on.
      const makeResumable = (input: {
        readonly session: SessionSchema.Info
        readonly sessionID: SessionSchema.ID
        readonly background: Job.Background
        readonly call: CodeModeCall
        readonly resumed: ResumedCodeMode
      }): ResumableCodeModeScript => ({
        sessionID: input.sessionID,
        callID: input.call.callID,
        background: input.background,
        execute: input.resumed.execute,
        output: input.resumed.output,
        worker: CodeModeAgents.isWorkerSession(input.session),
        closed: closedWorker(input.sessionID),
        started: backgrounded(input.sessionID, input.call, input.background.id),
      })

      // A job this boot refuses: discard its run, replay its settled report, and settle its running part once so a
      // later boot cannot report it again. The call is recorded as settled, so the shell sweep stops the commands it
      // started instead of sparing them for a job that will never wait on them.
      const failJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        session: SessionSchema.Info | undefined,
        call: CodeModeCall | undefined,
        settled: Set<string>,
        notices: Notices,
      ) {
        yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
        // A running job this boot cannot resume has no execution left to report it, so its interruption notice wakes
        // an idle non-worker like the job's own delivery would. A worker is never revived, and with the flag off the
        // notice stays admit-only for every background tool.
        const resume =
          background.status === "running" &&
          session !== undefined &&
          !CodeModeAgents.isWorkerSession(session) &&
          (yield* fullCodemode(session.id))
        const delivered = yield* recoverToolJob(background, recovery, { notices, resume })
        if (call === undefined) return
        settled.add(call.callID)
        if (delivered && call.running) yield* failCodeModeCall(recovery.sessionID, call)
      })

      const recoverCodeModeJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "codemode" }>,
        settled: Set<string>,
        notices: Notices,
      ): Effect.fn.Return<ResumableCodeModeScript | undefined> {
        // This process already resumed the job; its watcher owns the notice. A settled in-memory entry whose notice
        // failed on an earlier sweep is still replayed.
        if ((yield* jobs.get(background.id))?.status === "running") return
        const session = yield* store.get(recovery.sessionID)
        if (!session) {
          yield* failJob(background, recovery, undefined, undefined, settled, notices)
          return
        }
        // Only a caller cancellation persists a cancelled row; a handoff leaves the row running (or writes none) so
        // its snapshot can be resumed. Any row that isn't running, or a call that can't be found or resumed, is
        // reported interrupted and its snapshot discarded through the execute cancel.
        // The indexed lookup finds a compacted part too, without loading the whole session for every job.
        const found =
          (yield* codeModeCallForRun(recovery.sessionID, background.id)) ??
          (yield* SessionHistory.load(db, recovery.sessionID, "latest").pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
            Effect.map((messages) =>
              codeModeCalls(messages)
                .filter((item) => item.runID === background.id)
                .at(-1),
            ),
          ))
        // Settle the part with the notice, so a second crash before the turn resumes cannot report it again.
        if (background.status !== "running" || found === undefined) {
          yield* failJob(background, recovery, session, found, settled, notices)
          return
        }
        const resumed = yield* resumeCodeModeCall(session, found)
        if (resumed._tag !== "Resumed") {
          yield* failJob(background, recovery, session, found, settled, notices)
          return
        }
        return makeResumable({ session, sessionID: recovery.sessionID, background, call: found, resumed })
      })

      // Reports a script this boot will not resume and settles its running call as interrupted. The notice ID is the
      // run's own, so a later boot that still sees the part cannot admit a second one. A worker's owner waits on its
      // result, so its notice stays admit-only instead of waking a worker nobody asked for.
      const settleInterruptedCodeModeCall = Effect.fnUntraced(function* (input: {
        readonly sessionID: SessionSchema.ID
        readonly call: CodeModeCall
        readonly notices: Notices
        readonly resume: boolean
      }): Effect.fn.Return<boolean> {
        const delivered = yield* input.notices
          .synthetic({
            id: CodeModeJob.noticeID(input.call.runID),
            sessionID: input.sessionID,
            ...CodeModeJob.notice({ id: input.call.runID, status: "running" }),
            resume: input.resume,
          })
          .pipe(
            Effect.as(true),
            // A deleted session has nobody left to tell.
            Effect.catchTag("Session.NotFoundError", () => Effect.succeed(true)),
            // Another item owns the ID. This boot cannot tell the session, so the part is settled to stop it
            // repeating on the next one.
            Effect.catchTag("Session.SyntheticConflictError", () => Effect.succeed(true)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("failed to deliver a Code Mode interruption notice", {
                    sessionID: input.sessionID,
                    runID: input.call.runID,
                    cause,
                  }).pipe(Effect.as(false)),
            ),
          )
        // A failed notice leaves the running part for the next boot to retry.
        if (!delivered) return false
        yield* failCodeModeCall(input.sessionID, input.call)
        return true
      })

      // A handoff's suspend can end the foreground job before its row is written, leaving only the call's saved data.
      // Resume that call as a new job with the run's ID, or report it interrupted when no snapshot survives.
      const recoverCodeModeCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        notices: Notices,
        pending: ReadonlySet<string>,
      ): Effect.fn.Return<ReadonlyArray<ResumableCodeModeScript>, never> {
        const session = yield* store.get(sessionID)
        if (!session) return []
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        // A turn can run several execute calls at once; each running call is a script to resume or report.
        const calls = [
          ...new Map(
            codeModeCalls(messages)
              .filter((item) => item.running && !pending.has(item.runID))
              .map((item) => [item.runID, item]),
          ).values(),
        ]
        if (calls.length === 0) return []
        const resumable: ResumableCodeModeScript[] = []
        yield* Effect.forEach(
          calls,
          (call) =>
            Effect.gen(function* () {
              if ((yield* jobs.get(call.runID))?.status === "running") return
              const resumed = yield* resumeCodeModeCall(session, call)
              // The flag off is a restart that doesn't resume Code Mode; discard the saved run so a later wait can't
              // pick it up. No notice: without the flag, restart behaviour is today's.
              if (resumed._tag === "FlagOff") return yield* discardCodeModeRun(session, sessionID, call.runID, call)
              if (resumed._tag === "Unavailable") {
                // Every snapshot this boot can't resume is discarded through the execute cancel.
                yield* discardCodeModeRun(session, sessionID, call.runID, call)
                yield* settleInterruptedCodeModeCall({
                  sessionID,
                  call,
                  notices,
                  resume: !CodeModeAgents.isWorkerSession(session),
                })
                return
              }
              resumable.push(
                makeResumable({
                  session,
                  sessionID,
                  background: {
                    id: call.runID,
                    notificationID: SessionMessage.ID.create(),
                    recovery: { kind: "codemode", sessionID, jobID: call.runID },
                    status: "running",
                  },
                  call,
                  resumed,
                }),
              )
            }),
          { discard: true },
        )
        return resumable
      })

      // The Shell of a session's Location, booted so it takes back the commands the daemon still runs for it.
      const shellOf = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const session = yield* store.get(sessionID)
        if (!session) return undefined
        return yield* Effect.serviceOption(Shell.Service).pipe(
          instances.provide(session),
          Effect.map(Option.getOrUndefined),
          // The session's directory is gone: its commands are reported like any lost background work.
          Effect.catchTag("FileSystem.DirectoryNotFoundError", () => Effect.succeed(undefined)),
        )
      })

      // A command whose call cannot resume is stopped and released, so the daemon may forget its retained shell.
      const stopAndReleaseShell = (shell: Shell.Interface, id: ID) =>
        shell.stop(id, "killed").pipe(Effect.ignore, Effect.andThen(shell.release(id).pipe(Effect.ignore)))

      // A command a dead worker left is always stopped. Only full_codemode retains shells, so releasing one is Code
      // Mode's cleanup; a flag-off boot stops the command exactly as it did before retention existed.
      const stopDeadWorkerShell = (sessionID: SessionSchema.ID, shell: Shell.Interface, id: ID) =>
        Effect.gen(function* () {
          yield* shell.stop(id, "killed").pipe(Effect.ignore)
          if (yield* fullCodemode(sessionID)) yield* shell.release(id).pipe(Effect.ignore)
        })

      // Running commands a Code Mode script started record the execute call as `metadata.callID`. When that call will
      // not resume — its session is a dead worker, this boot refused its job, or its part is no longer running — nobody
      // waits on the command: stop it and release the retained shell. A running part whose job may still resume keeps
      // it, and a plain shell call records its own ID rather than an execute call's, so it is left to shell recovery.
      const settleCodeModeShells = Effect.fnUntraced(function* (input: {
        readonly sessionID: SessionSchema.ID
        /** The session is a dead worker: none of its calls can resume. */
        readonly dead?: boolean
        /**
         * Execute call IDs whose script job may still resume and wait on the commands it started. Only that call's
         * shells are spared; a shell another call started is settled as before.
         */
        readonly protected?: ReadonlySet<string>
        /**
         * Execute call IDs whose job this boot could not resume. Their part may still read as running, but nothing
         * will wait on it again, so its shells are stopped instead of spared.
         */
        readonly settled?: ReadonlySet<string>
      }) {
        if (!(yield* fullCodemode(input.sessionID))) return
        const shell = yield* shellOf(input.sessionID)
        if (!shell) return
        const running = (yield* shell.list()).flatMap((info) =>
          Schema.is(Schema.String)(info.metadata.callID) && info.metadata.sessionID === input.sessionID
            ? [{ id: info.id, callID: info.metadata.callID, persistent: ShellPersistent.isMarked(info.metadata) }]
            : [],
        )
        if (running.length === 0) return
        const parts = yield* db
          .select({ callID: SessionPartTable.call_id, data: SessionPartTable.data })
          .from(SessionPartTable)
          .where(
            and(
              eq(SessionPartTable.session_id, input.sessionID),
              eq(SessionPartTable.type, "tool"),
              inArray(
                SessionPartTable.call_id,
                running.map((item) => item.callID),
              ),
            ),
          )
          .all()
          .pipe(Effect.orDie)
        const calls = new Map(
          parts.flatMap((row) =>
            row.callID !== null && row.data.type === "tool" && row.data.name === "execute"
              ? [[row.callID, row.data.state.status] as const]
              : [],
          ),
        )
        yield* Effect.forEach(
          running,
          (item) => {
            const status = calls.get(item.callID)
            // A persistent shell outlives its starting call; only a dead worker's cleanup stops it.
            if (input.dead !== true && item.persistent) return Effect.void
            // A script job that may resume still waits on the command, so its call's shells stay retained.
            if (input.dead !== true && input.protected?.has(item.callID) === true) return Effect.void
            // A plain shell call records its own ID here, and no execute part has that ID, so a direct call is
            // skipped and shell recovery reattaches or settles it. A Code Mode command whose execute part is missing
            // (dropped or compacted away) is skipped for the same reason: without that part the sweep cannot tell it
            // apart from a plain shell call.
            if (status === undefined) return Effect.void
            // A running part may still be resumed and wait on the command, unless this boot has already refused
            // its job. A dead worker never resumes.
            if (!input.dead && status === "running" && input.settled?.has(item.callID) !== true) return Effect.void
            return stopAndReleaseShell(shell, item.id)
          },
          { discard: true },
        )
      })

      // A shell job the previous server left running is watched again if its command is still known (running or
      // finished during the restart); otherwise it is reported as lost.
      const recoverShellJob = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "shell" }>,
        notices: Notices,
        reattached: Set<string>,
      ) {
        const shell = background.status === "running" ? yield* shellOf(recovery.sessionID) : undefined
        const info =
          shell && Schema.is(ID)(recovery.shellID)
            ? yield* shell.get(recovery.shellID).pipe(Effect.option)
            : Option.none()
        if (!shell || Option.isNone(info)) return yield* recoverToolJob(background, recovery)
        reattached.add(info.value.id)
        yield* ShellTool.reattach({
          shell,
          jobs,
          sessions: notices,
          sessionID: recovery.sessionID,
          info: info.value,
          notificationID: background.notificationID,
        })
      })

      const foregroundShellCalls = (sessionID: SessionSchema.ID) =>
        Effect.map(SessionHistory.incompleteAssistants(db, sessionID), (messages) =>
          messages.flatMap((message) =>
            message.type === "assistant"
              ? message.content.flatMap((part) =>
                  part.type === "tool" && part.name === ShellTool.name && part.state.status === "running"
                    ? [{ call: { sessionID, assistantMessageID: message.id, callID: part.id }, part }]
                    : [],
                )
              : [],
          ),
        )

      // A server that stopped (shut down or killed) during a foreground shell call leaves the call unsettled, its
      // command still running in the daemon. Settle the call as moved to the background and watch the command.
      const settleBackgroundedCalls = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        notices: Notices,
        reattached: ReadonlySet<string>,
      ) {
        const calls = yield* foregroundShellCalls(sessionID)
        if (calls.length === 0) return
        const shell = yield* shellOf(sessionID)
        if (!shell) return
        const wait = yield* waitOfferedFor(sessionID)
        yield* Effect.forEach(
          calls,
          Effect.fnUntraced(function* (entry) {
            const info = yield* shell.byToolCall(entry.call)
            if (!info) return
            const result = ShellTool.backgroundToolResult(info, wait)
            if (!isReadonlyArrayNonEmpty(result.content)) return
            yield* bus.publish(SessionEvent.Tool.Success, {
              sessionID,
              assistantMessageID: entry.call.assistantMessageID,
              id: entry.call.callID,
              content: result.content,
              metadata: result.metadata,
              executed: entry.part.executed === true,
            })
            // Backgrounded but stopped before the call was settled: its job row was already reattached (and, for a
            // command that already finished, may even be done).
            if (reattached.has(info.id)) return
            yield* ShellTool.reattach({
              shell,
              jobs,
              sessions: notices,
              sessionID,
              info,
            })
          }),
          { discard: true },
        )
      })

      // Ends the work a dead worker left: its saved execute runs and Code Mode shells. Runs after recovery, so a script
      // this boot took over has already protected the work it still owns.
      const cleanupDeadWorker = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
        const messages = yield* SessionHistory.incompleteAssistants(db, sessionID).pipe(
          Effect.orElseSucceed(() => [] as ReadonlyArray<SessionMessage.Info>),
        )
        const calls = messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === ShellTool.name && part.state.status === "running"
                  ? [{ assistantMessageID: message.id, part }]
                  : [],
              )
            : [],
        )
        const session = yield* store.get(sessionID)
        // A call whose script this boot cannot resume is discarded through the execute cancel, which stops the work
        // its calls had running, and its part fails without a notice: the session stays asleep.
        for (const call of codeModeCalls(messages).filter((call) => call.running)) {
          yield* discardCodeModeRun(session, sessionID, call.runID, call)
          yield* failCodeModeCall(sessionID, call)
        }
        const shell = calls.length > 0 ? yield* shellOf(sessionID) : undefined
        if (shell) {
          yield* Effect.forEach(
            calls,
            (call) =>
              shell
                .byToolCall({ sessionID, assistantMessageID: call.assistantMessageID, callID: call.part.id })
                .pipe(Effect.flatMap((info) => (info ? stopDeadWorkerShell(sessionID, shell, info.id) : Effect.void))),
            { discard: true },
          )
        }
        yield* settleCodeModeShells({ sessionID, dead: true })
      })

      const deliverSubagentSafe = Effect.fnUntraced(function* (
        notices: Notices,
        notificationID: Job.Background["notificationID"],
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        result: Pick<Job.Background, "status" | "output" | "error">,
        child?: SessionSchema.Info,
      ) {
        yield* Effect.gen(function* () {
          const join =
            (recovery.outstanding?.length ?? 0) > 0
              ? yield* subagentJoinFor(child ?? recovery.childSessionID)
              : false
          yield* SubagentCompletion.deliver(
            notices,
            jobs,
            {
              ...result,
              recovery,
              notificationID,
            },
            { join },
          )
        }).pipe(
          // A deleted parent owes nothing to the report; clear its row.
          Effect.catchTag("Session.NotFoundError", () => jobs.completeBackground(notificationID)),
          // Retain the outbox row for the next boot: the notification ID is
          // already owned by another item, so deleting it would lose the report.
          Effect.catchTag("Session.SyntheticConflictError", (error) =>
            Effect.logWarning("Failed to admit recovered subagent notification due to ID conflict", {
              notificationID,
              parentSessionID: recovery.parentSessionID,
              childSessionID: recovery.childSessionID,
              error,
            }),
          ),
          // One bad row must never abort the sweep for other Sessions. A deleted parent
          // is acknowledged; any other failure keeps the row for the next boot.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : store.get(recovery.parentSessionID).pipe(
                  Effect.flatMap((parent) =>
                    parent === undefined
                      ? jobs.completeBackground(notificationID)
                      : Effect.logWarning("Unexpected failure delivering recovered subagent notification", {
                          notificationID,
                          parentSessionID: recovery.parentSessionID,
                          childSessionID: recovery.childSessionID,
                          cause,
                        }),
                  ),
                ),
          ),
        )
      })

      const recoverSubagent = Effect.fnUntraced(function* (
        background: Job.Background,
        recovery: Extract<Job.Recovery, { kind: "subagent" }>,
        notices: Notices,
        ambiguous: ReadonlySet<SessionSchema.ID>,
        suspendedClaims: ReadonlySet<SessionSchema.ID>,
      ): Effect.fn.Return<"resume" | "held" | "none"> {
        const child = yield* store.get(recovery.childSessionID)
        if (!child || child.parentID !== recovery.parentSessionID || !(yield* store.get(recovery.parentSessionID))) {
          yield* jobs.completeBackground(background.notificationID)
          return "none" as const
        }

        if (background.status !== "running") {
          // Replay the settled report using the work captured with it.
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, background, child)
          return "none" as const
        }

        if (ambiguous.has(recovery.childSessionID)) {
          yield* deliverSubagentSafe(notices, background.notificationID, recovery, {
            status: "error",
            error: "Child tool outcome is ambiguous after restart",
          })
          return "none"
        }
        if (yield* execution.isActive(recovery.childSessionID)) return "none"
        // When join is enabled, an unclaimed running job represents a child whose execution
        // already settled. Rehydrate the held job without counting another resume.
        if (!suspendedClaims.has(recovery.childSessionID) && (yield* subagentJoinFor(child))) return "held"
        // prepareResume publishes Execution.Failed directly on the bus outside the
        // coordinator, so the settle hook never reports an exhausted child.
        if (!(yield* prepareResume(recovery.childSessionID))) {
          yield* deliverSubagentSafe(
            notices,
            background.notificationID,
            recovery,
            {
              status: "error",
              error: RESUME_EXHAUSTED.message,
            },
            child,
          )
          return "none" as const
        }
        // Defer the start until every suspended session has counted its attempt; a fast
        // resumed child settling in Phase 1 would wake its parent past that budget.
        return "resume" as const
      })

      // Until nested prepared calls can be coordinated before their own drain, stop the
      // entire in-flight subtree rather than let settleStaleToolCalls turn a
      // possibly executed effect into a retryable model-visible tool error.
      const stopStaleChild = Effect.fnUntraced(function* (
        sessionID: SessionSchema.ID,
        abandoned?: Set<SessionSchema.ID>,
      ): Effect.fn.Return<boolean> {
        if (abandoned) {
          if (abandoned.has(sessionID) || (yield* execution.isActive(sessionID))) return false
          abandoned.add(sessionID)
          // Stop daemon commands before settling the calls used to find them, including prepared descendants.
          const calls = yield* foregroundShellCalls(sessionID).pipe(Effect.orElseSucceed(() => []))
          const shell = calls.length > 0 ? yield* shellOf(sessionID) : undefined
          if (shell) {
            for (const entry of calls) {
              const info = yield* shell.byToolCall(entry.call)
              if (info) yield* shell.stop(info.id, "killed").pipe(Effect.ignore)
            }
          }
        }
        const calls = (yield* store.context(sessionID).pipe(Effect.orDie)).flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((tool) =>
                tool.type === "tool" && tool.state.status === "running" && tool.executed !== true
                  ? [{ messageID: message.id, tool }]
                  : [],
              )
            : [],
        )
        if (calls.length === 0) {
          if (abandoned)
            yield* db
              .transaction(() => SessionInbox.retireWakes(db, sessionID).pipe(Effect.andThen(store.release(sessionID))))
              .pipe(Effect.orDie)
          return false
        }
        for (const call of calls) {
          const operation = SubagentRecovery.prepared(call.tool)
          const child = operation && (yield* store.get(operation.childSessionID))
          if (child?.parentID === sessionID) yield* stopStaleChild(child.id, abandoned)
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID: call.messageID,
            id: call.tool.id,
            error: {
              type: "aborted",
              message: abandoned
                ? "Code Mode script did not survive the restart."
                : operation
                  ? `Nested subagent recovery stopped (sessionID: ${operation.childSessionID})`
                  : `Tool outcome is ambiguous after restart: ${call.tool.name}`,
            },
            metadata: operation
              ? { sessionID: operation.childSessionID }
              : call.tool.state.status === "running"
                ? call.tool.state.metadata
                : {},
            executed: false,
          })
        }
        yield* bus.publish(
          SessionEvent.Execution.Failed,
          {
            sessionID,
            error: {
              type: "aborted",
              message: abandoned
                ? "Execution stopped: the Code Mode script did not survive the restart."
                : "Execution stopped: a child tool outcome is ambiguous after restart.",
            },
          },
          { commit: (seq) => store.release(sessionID, seq) },
        )
        return true
      })

      const recoverPreparedCall = Effect.fn("SessionRestart.recoverPreparedCall")(function* (
        sessionID: SessionSchema.ID,
        assistantMessageID: SessionMessage.ID,
        tool: SessionMessage.AssistantTool,
        ambiguous: ReadonlySet<SessionSchema.ID>,
      ) {
        const operation = SubagentRecovery.prepared(tool)
        if (!operation) return
        const decoded = Schema.decodeUnknownOption(SubagentTool.Input)(tool.state.input)
        if (Option.isNone(decoded)) return yield* Effect.die(new Error(`Invalid prepared subagent input: ${tool.id}`))
        const input = decoded.value
        const previous = yield* store.get(operation.childSessionID)
        if (previous && previous.parentID !== sessionID)
          return yield* Effect.die(new Error(`Subagent child ownership mismatch: ${operation.childSessionID}`))
        if (!previous && input.sessionID)
          return yield* Effect.die(new Error(`Continued subagent child disappeared: ${input.sessionID}`))
        const child =
          previous ??
          (yield* sessions.create({
            id: operation.childSessionID,
            parentID: sessionID,
            title: input.description,
            agent: operation.agent,
            model: operation.model,
          }))
        const pending = previous && (yield* sessions.inbox(child.id)).find((item) => item.id === operation.inboxID)
        if (
          pending &&
          previous.outcome === "interrupted" &&
          (input.sessionID === undefined ||
            (previous.time.idle &&
              DateTime.toEpochMillis(previous.time.idle) >= DateTime.toEpochMillis(pending.time.created)))
        ) {
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID,
            id: tool.id,
            error: { type: "aborted", message: `Subagent cancelled before admission (sessionID: ${child.id})` },
            metadata: { sessionID: child.id },
            executed: false,
          })
          return false
        }
        yield* sessions.prompt({
          id: operation.inboxID,
          sessionID: child.id,
          text: input.sessionID
            ? input.prompt
            : ["You are a subagent spawned by another session.", input.prompt].join("\n"),
          resume: false,
        })
        const settled = yield* SubagentRecovery.settled(sessions, child.id, operation.inboxID)
        // The direct-claim sweep may already have failed this child's ambiguous tool.
        // That failure must stop the prepared parent too, not look like an ordinary result.
        if (ambiguous.has(child.id) || (!settled && (yield* stopStaleChild(child.id)))) {
          yield* bus.publish(SessionEvent.Tool.Failed, {
            sessionID,
            assistantMessageID,
            id: tool.id,
            error: { type: "aborted", message: `Subagent recovery stopped (sessionID: ${child.id})` },
            metadata: { sessionID: child.id },
            executed: false,
          })
          return false
        }
        const recovery = {
          kind: "subagent" as const,
          parentSessionID: sessionID,
          childSessionID: child.id,
          agent: String(operation.agent),
          description: input.description,
        }
        if (!settled && (yield* jobs.get(child.id))?.status !== "completed")
          yield* SubagentJob.start(jobs, execution, recovery, {
            notificationID: SubagentRecovery.notificationID(operation),
            stopTree,
          })
        // New launches are always backgrounded upstream. Old prepared foreground calls
        // are also settled as backgrounded, retaining the same child and inbox identity.
        if (settled)
          yield* SubagentCompletion.deliver(sessions, jobs, {
            status:
              settled.status === "succeeded" ? "completed" : settled.status === "interrupted" ? "cancelled" : "error",
            output: settled.output,
            error: settled.status,
            notificationID: SubagentRecovery.notificationID(operation),
            recovery,
            resume: false,
          })
        const output = SubagentTool.backgroundResult(child.id)
        yield* bus.publish(SessionEvent.Tool.Success, {
          sessionID,
          assistantMessageID,
          id: tool.id,
          content: [{ type: "text", text: output.output }],
          metadata: { sessionID: child.id, status: output.status },
          executed: false,
        })
        return true
      })

      const failPrepared = (
        sessionID: SessionSchema.ID,
        call: {
          messageID: SessionMessage.ID
          tool: SessionMessage.AssistantTool
          operation: { childSessionID: SessionSchema.ID }
        },
        message: string,
      ) =>
        bus.publish(SessionEvent.Tool.Failed, {
          sessionID,
          assistantMessageID: call.messageID,
          id: call.tool.id,
          error: { type: "aborted", message },
          metadata: { sessionID: call.operation.childSessionID },
          executed: false,
        })

      type ResumableSubagent = {
        readonly background: Job.Background
        readonly recovery: Extract<Job.Recovery, { kind: "subagent" }>
      }

      return Service.of({
        resumeSuspendedSessions: Effect.gen(function* () {
          const active = yield* execution.active
          const allPending = yield* jobs.pendingBackground
          const ordinaryChildren = new Set(
            allPending.flatMap(({ recovery }) => (recovery.kind === "subagent" ? [recovery.childSessionID] : [])),
          )
          const marked = yield* db
            .selectDistinct({ sessionID: SessionInboxTable.session_id })
            .from(SessionInboxTable)
            .where(eq(SessionInboxTable.wake_on_restart, true))
            .all()
            .pipe(Effect.orDie)
          // Dead Code Mode workers (closed or orphaned unclosed workers with no surviving script) and their
          // descendants: drop their jobs, stop their daemon shells, settle their calls and retire their wakes.
          const orphanedWorkers = new Map<SessionSchema.ID, SessionSchema.Info>()
          const deadWorkerCache = new Map<SessionSchema.ID, boolean>()
          const adoptedWorkers = new Set<SessionSchema.ID>()
          const isDeadWorkerTree = Effect.fnUntraced(function* (
            sessionID: SessionSchema.ID,
          ): Effect.fn.Return<boolean> {
            const path: Array<SessionSchema.ID> = []
            const seen = new Set<SessionSchema.ID>()
            let current: SessionSchema.ID | undefined = sessionID
            let dead = false
            while (current !== undefined) {
              const cached = deadWorkerCache.get(current)
              if (cached !== undefined) {
                dead = cached
                break
              }
              if (seen.has(current)) break
              seen.add(current)
              path.push(current)
              const session: SessionSchema.Info | undefined = yield* store.get(current)
              if (!session) break
              const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
              if (marker !== undefined) {
                if (marker.closed === true) {
                  dead = true
                  break
                }
                // This worker's resumed script owns it, so its ordinary descendants are live too.
                if (adoptedWorkers.has(session.id)) break
                // An ordinary subagent job may reuse a legacy worker and still owe its parent a report after settling.
                if (
                  !active.has(session.id) &&
                  !ordinaryChildren.has(session.id) &&
                  !CodeModeAgents.isOpenWorker(session.id)
                ) {
                  orphanedWorkers.set(session.id, session)
                  dead = true
                  break
                }
              }
              current = session.parentID
            }
            for (const id of path) deadWorkerCache.set(id, dead)
            return dead
          })
          const abandoned = new Set<SessionSchema.ID>()
          // Classify before recovering and clean up only afterwards: recovery takes over the Code Mode scripts it can,
          // and what it could not resume is what the dead-worker sweep settles.
          const pending: Job.Background[] = []
          const deadPending: Job.Background[] = []
          const isDeadJob = Effect.fnUntraced(function* (background: Job.Background) {
            const recovery = background.recovery
            const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
            return (
              (yield* isDeadWorkerTree(owner)) ||
              (recovery.kind === "subagent" && (yield* isDeadWorkerTree(recovery.childSessionID)))
            )
          })
          for (const background of allPending) {
            if (yield* isDeadJob(background)) deadPending.push(background)
            else pending.push(background)
          }
          // Suspended sessions a dead worker owns: none of their calls can resume, so Code Mode recovery skips them
          // and the sweep below cleans them.
          const deadSessions = new Set<SessionSchema.ID>()
          for (const sessionID of yield* store.listSuspended()) {
            if (active.has(sessionID) || !(yield* isDeadWorkerTree(sessionID))) continue
            deadSessions.add(sessionID)
          }
          const deadMarked = new Set<SessionSchema.ID>()
          for (const { sessionID } of marked) {
            if (active.has(sessionID) || !(yield* isDeadWorkerTree(sessionID))) continue
            deadMarked.add(sessionID)
          }
          const suspendedClaims = new Set(yield* store.listSuspended())
          const children = new Set<SessionSchema.ID>()
          for (const background of pending) {
            if (background.status !== "running" || background.recovery.kind !== "subagent") continue
            const childID = background.recovery.childSessionID
            if (!suspendedClaims.has(childID) && (yield* subagentJoinFor(childID))) continue
            children.add(childID)
          }
          yield* store.releaseOrphanedChildClaims()
          // Job.cancel persists the cancellation before interrupting the execution. A crash
          // in between leaves its claim behind. Settlement writes an error to the
          // outbox atomically with release; such an older report can coexist with a new claim.
          const releaseCancelledChildren = (backgrounds: Iterable<Job.Background>) =>
            Effect.forEach(
              backgrounds,
              Effect.fnUntraced(function* ({ status, recovery, error }: Job.Background) {
                if (status !== "cancelled" || recovery.kind !== "subagent" || error !== undefined) return
                if (active.has(recovery.childSessionID) || children.has(recovery.childSessionID)) return
                yield* store.release(recovery.childSessionID)
                return recovery.childSessionID
              }),
            )
          yield* releaseCancelledChildren(pending)
          // Early notices wait for recovery's accounting, including Sessions that exhaust their budget. Dead workers
          // are left out: their calls are cleaned below, never resumed.
          const suspended = new Set(
            [...suspendedClaims, ...children].filter(
              (sessionID) => !active.has(sessionID) && !deadSessions.has(sessionID),
            ),
          )
          const recoverable = Effect.fnUntraced(function* (background: Job.Background) {
            return (yield* jobs.get(background.id))?.status !== "running"
          })
          const state = { defer: true }
          const wakes = new Set(
            marked.map((row) => row.sessionID).filter((id) => !suspended.has(id) && !deadMarked.has(id)),
          )
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              state.defer = false
              yield* Effect.forEach(
                wakes,
                (sessionID) => (abandoned.has(sessionID) ? Effect.void : Effect.ignoreCause(wake(sessionID))),
                { discard: true },
              )
              suspended.clear()
            }),
          )
          // Hold notice wakes until every suspended session has counted its attempt, so a woken
          // child cannot settle mid-sweep and wake its parent past that budget.
          const notices: Notices = {
            synthetic: (input) =>
              sessions.synthetic({ ...input, resume: false }).pipe(
                Effect.tap(() => {
                  // A notice that asks for no wake stays in the inbox; a torn-down or worker session is not revived.
                  if (input.resume === false || suspended.has(input.sessionID) || abandoned.has(input.sessionID))
                    return Effect.void
                  if (!state.defer) return wake(input.sessionID)
                  wakes.add(input.sessionID)
                  return Effect.void
                }),
                Effect.uninterruptible,
              ),
          }
          // Shell and tool outcomes first, then calls a killed server left unsettled, and only then recovered children,
          // whose first resume would otherwise fail their own unsettled shell calls.
          const reattached = new Set<string>()
          const pendingIDs = new Set(pending.map((item) => item.id))
          const protectedCodeModeCalls = new Map<SessionSchema.ID, Set<string>>()
          /** Execute calls whose job this boot refused, so the shell sweep stops the commands they started. */
          const settledCodeModeCalls = new Set<string>()
          const resumableScripts: ResumableCodeModeScript[] = []
          /** The runs this process still executes, whether resumed by this sweep or already running before it. */
          const liveCodeModeJobs = new Set<string>()
          // The exact runs this boot takes over, and the session each belongs to.
          const resumedRunSessions = new Map<string, SessionSchema.ID>()

          // A resumed script still waits on the commands its call started. Its part is completed now, so the shell
          // sweep can no longer tell from the part alone that the script is live.
          const collectScript = (script: ResumableCodeModeScript) => {
            resumedRunSessions.set(script.background.id, script.sessionID)
            liveCodeModeJobs.add(script.background.id)
            resumableScripts.push(script)
            protectCodeModeCall(protectedCodeModeCalls, script.sessionID, script.callID)
          }
          const recoverCodeModeJobs = (backgrounds: Iterable<Job.Background>) =>
            Effect.forEach(
              backgrounds,
              Effect.fnUntraced(function* (background) {
                const recovery = background.recovery
                if (recovery.kind !== "codemode") return
                if (!(yield* recoverable(background))) {
                  // This process already runs the job, so its watcher owns the notice, but the script still waits on
                  // the commands its call started. Its part is completed, so protect those shells by the call's ID.
                  liveCodeModeJobs.add(background.id)
                  const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
                  if (call !== undefined) protectCodeModeCall(protectedCodeModeCalls, recovery.sessionID, call.callID)
                  return
                }
                const script = yield* recoverCodeModeJob(background, recovery, settledCodeModeCalls, notices)
                if (script !== undefined) collectScript(script)
              }),
              { discard: true },
            )
          const recoverCodeModeSession = (sessionIDs: Iterable<SessionSchema.ID>) =>
            Effect.forEach(
              sessionIDs,
              (sessionID) =>
                recoverCodeModeCalls(sessionID, notices, pendingIDs).pipe(
                  Effect.tap((scripts) => Effect.sync(() => scripts.forEach(collectScript))),
                  Effect.catch((error) =>
                    Effect.logWarning("failed to resume a Code Mode script", { sessionID, error }),
                  ),
                ),
              { discard: true },
            )

          // Code Mode resume runs before the dead-worker and shell sweeps: a script this boot takes over still owns
          // the calls and commands it started, while one that cannot resume is reported and discarded here. Collect
          // each script it will run instead of starting it yet: an agent() child is classified and cleaned up before
          // the resumed script can wait on it again.
          yield* recoverCodeModeJobs(pending)
          // A foreground execute leaves no job row, so its running call is recovered from its snapshot. A handoff can
          // also settle the job before its row is written, leaving only that call and the saved data.
          yield* recoverCodeModeSession(suspended)

          // A durable agent() child has nobody else to run it: only the wait of the exact run that started it
          // reconnects to it. Keep such a child's claim and marker so that wait can resume it, while an agent.start()
          // worker, and a child whose own run did not resume, stays dead.
          const keptAgentChild = (session: SessionSchema.Info) => {
            const marker = CodeModeAgents.sessionMarker(session.id, session.metadata)
            return (
              marker?.kind === "agent" &&
              marker.runID !== undefined &&
              marker.closed !== true &&
              session.parentID !== undefined &&
              resumedRunSessions.get(marker.runID) === session.parentID
            )
          }

          // A kept child was classified dead only because no surviving run was known to wait on it yet. Recover it
          // as an ordinary suspended session before any resumed parent waits on it: its own scripts, saved calls and
          // pending jobs, or the turn would settle them as interrupted. Round by round, because a child's resumed
          // script can keep its own agent() children too.
          while (true) {
            const candidate = new Map(orphanedWorkers)
            for (const sessionID of deadSessions) {
              const session = yield* store.get(sessionID)
              if (session) candidate.set(sessionID, session)
            }
            // A descendant's own background jobs may be the only row naming it in the dead sweep.
            for (const background of deadPending) {
              const recovery = background.recovery
              const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
              if (candidate.has(owner)) continue
              const session = yield* store.get(owner)
              if (session) candidate.set(owner, session)
            }
            const adopted: SessionSchema.Info[] = []
            for (const session of candidate.values()) {
              if (keptAgentChild(session)) {
                adopted.push(session)
                continue
              }
              // A non-marker SubagentTool descendant under a kept agent() child belongs to that child's live
              // tree: adopt it too so the dead-worker sweep does not stop its work.
              let current = session.parentID
              const seen = new Set<SessionSchema.ID>()
              while (current !== undefined && !seen.has(current)) {
                seen.add(current)
                const parent = candidate.get(current) ?? (yield* store.get(current))
                if (parent === undefined) break
                if (keptAgentChild(parent)) {
                  adopted.push(session)
                  break
                }
                current = parent.parentID
              }
            }
            if (adopted.length === 0) break
            const revived = new Set<SessionSchema.ID>()
            for (const session of adopted) {
              adoptedWorkers.add(session.id)
              orphanedWorkers.delete(session.id)
              revived.add(session.id)
            }
            deadWorkerCache.clear()
            for (const sessionID of deadSessions) {
              if (yield* isDeadWorkerTree(sessionID)) continue
              deadSessions.delete(sessionID)
              revived.add(sessionID)
            }
            const moved: Job.Background[] = []
            for (let index = deadPending.length - 1; index >= 0; index--) {
              const background = deadPending[index]!
              if (yield* isDeadJob(background)) continue
              deadPending.splice(index, 1)
              pending.push(background)
              pendingIDs.add(background.id)
              moved.push(background)
              if (background.status === "running" && background.recovery.kind === "subagent") {
                children.add(background.recovery.childSessionID)
                if (!active.has(background.recovery.childSessionID)) revived.add(background.recovery.childSessionID)
              }
            }
            for (const sessionID of yield* releaseCancelledChildren(moved)) {
              if (sessionID !== undefined && !adoptedWorkers.has(sessionID)) revived.delete(sessionID)
            }
            for (const sessionID of revived) {
              suspended.add(sessionID)
              wakes.delete(sessionID)
            }
            for (const sessionID of deadMarked) {
              if (yield* isDeadWorkerTree(sessionID)) continue
              deadMarked.delete(sessionID)
              if (!suspended.has(sessionID)) wakes.add(sessionID)
            }
            // Index revived job rows first; a running execute part can name the very same run.
            yield* recoverCodeModeJobs(moved)
            yield* recoverCodeModeSession(revived)
          }
          // Dead-worker and shell cleanup now that recovery has taken over what it could. A dead worker is never told
          // its script was interrupted: the notice would wake it for a turn nobody waits on, so only its part is
          // settled, which the next boot cannot report again.
          const deadCandidates = new Set([...deadSessions, ...orphanedWorkers.keys(), ...deadMarked])
          for (const background of deadPending) {
            const recovery = background.recovery
            const owner = recovery.kind === "subagent" ? recovery.parentSessionID : recovery.sessionID
            if (yield* isDeadWorkerTree(owner)) deadCandidates.add(owner)
            if (recovery.kind === "subagent" && (yield* isDeadWorkerTree(recovery.childSessionID)))
              deadCandidates.add(recovery.childSessionID)
            if (active.has(owner)) continue
            if (recovery.kind === "codemode") {
              // The worker's script job names the run its saved call left behind, even when the call's part was
              // already settled at shutdown. The registry has no standalone execute entry, even with the flag on.
              const call = yield* codeModeCallForRun(recovery.sessionID, background.id)
              const session = yield* store.get(recovery.sessionID)
              yield* discardCodeModeRun(session, recovery.sessionID, background.id, call)
              if (session && call?.running) yield* failCodeModeCall(recovery.sessionID, call)
            }
            if (recovery.kind === "shell" && background.status === "running") {
              const shell = yield* shellOf(recovery.sessionID)
              if (shell && Schema.is(ID)(recovery.shellID))
                yield* stopDeadWorkerShell(recovery.sessionID, shell, recovery.shellID)
            }
            yield* jobs.completeBackground(background.notificationID)
          }
          const dead = yield* Effect.filter(
            deadCandidates,
            Effect.fnUntraced(function* (sessionID) {
              if (active.has(sessionID)) return false
              const session = yield* store.get(sessionID)
              // The resumed script still waits on this child: it already resumed as a living session, so keep its
              // claim and in-flight work for that wait instead of cleaning it up as dead.
              return !session || !keptAgentChild(session)
            }),
          )
          // Keep all dead workers' call records available until the Code Mode sweep is done: a prepared
          // parent's recursive cleanup can otherwise settle a descendant before we cancel its saved work.
          for (const sessionID of dead) {
            yield* cleanupDeadWorker(sessionID)
          }
          for (const sessionID of dead) {
            yield* stopStaleChild(sessionID, abandoned)
          }
          for (const session of orphanedWorkers.values()) {
            if (active.has(session.id) || keptAgentChild(session)) continue
            yield* sessions
              .setMetadata({
                sessionID: session.id,
                metadata: CodeModeAgents.closedMetadata(session.id, session.metadata),
              })
              .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
          }
          // Hold resumed script waits until the restart sweep has settled ambiguous calls and installed
          // the prepared and ordinary subagent owners.
          const scriptsReady = yield* Deferred.make<void>()
          // If the sweep aborts, release the waiters without starting scripts against partially recovered sessions.
          yield* Effect.addFinalizer(() => Deferred.interrupt(scriptsReady))
          // Shell, video and directly durable jobs resume after the Code Mode sweep. Recovered children start later
          // still, so their first resume cannot fail on an unsettled shell call of their own.
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (recovery.kind === "subagent" || recovery.kind === "codemode") return
              if (!(yield* recoverable(background))) return
              if (recovery.kind === "shell") return yield* recoverShellJob(background, recovery, notices, reattached)
              if (recovery.kind === "video") return yield* recoverVideoJob(background, recovery, notices)
              yield* recoverToolJob(background, recovery)
            }),
            { discard: true },
          )
          // Sessions whose script job did not resume but which may still own retained Code Mode shells.
          const settledCodeModeSessions = new Set(
            pending.flatMap((background) =>
              background.recovery.kind === "codemode" && !liveCodeModeJobs.has(background.id)
                ? [background.recovery.sessionID]
                : [],
            ),
          )
          // A session that is not suspended can still own retained Code Mode shells after its script job ended. A
          // session can also have both a settled job and a resumable one; only the resumable call's shells are spared.
          // Code Mode recovery ran first: a call it took over is protected now, and the shell sweep must see the final
          // status recovery left on its part.
          yield* Effect.forEach(
            new Set([...suspended, ...settledCodeModeSessions]),
            (sessionID) =>
              Effect.suspend(() =>
                suspended.has(sessionID) ? settleBackgroundedCalls(sessionID, notices, reattached) : Effect.void,
              ).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to settle backgrounded shell calls", { sessionID, error }),
                ),
                Effect.andThen(
                  Effect.suspend(() =>
                    settleCodeModeShells({
                      sessionID,
                      protected: protectedCodeModeCalls.get(sessionID),
                      settled: settledCodeModeCalls,
                    }),
                  ).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning("failed to settle orphaned Code Mode shells", { sessionID, error }),
                    ),
                  ),
                ),
              ),
            { discard: true },
          )
          // Register deepest scripts first and keep execution gated until their child jobs are ready.
          const resumeScript = (script: ResumableCodeModeScript) =>
            CodeModeJob.resume({
              jobs,
              notices,
              output: script.output,
              scope,
              background: script.background,
              sessionID: script.sessionID,
              worker: script.worker,
              closed: script.closed,
              execute: Deferred.await(scriptsReady).pipe(Effect.andThen(script.execute)),
              started: script.started,
              repl,
            })
          const normalScripts: ResumableCodeModeScript[] = []
          const joinScripts: ResumableCodeModeScript[] = []
          for (const script of resumableScripts) {
            if (yield* subagentJoinFor(script.sessionID)) joinScripts.push(script)
            else normalScripts.push(script)
          }
          yield* Effect.forEach(normalScripts.reverse(), resumeScript, { discard: true })
          const ambiguous = new Set(abandoned)
          const preparedChildren = new Set<SessionSchema.ID>()
          for (const sessionID of suspended) {
            if (abandoned.has(sessionID)) continue
            const calls = (yield* store.context(sessionID).pipe(Effect.orDie)).flatMap((message) =>
              message.type === "assistant"
                ? message.content.flatMap((tool) =>
                    tool.type === "tool" && tool.state.status === "running" && tool.executed !== true
                      ? [{ messageID: message.id, tool }]
                      : [],
                  )
                : [],
            )
            const nested = children.has(sessionID)
              ? yield* Effect.forEach(calls, (call) => {
                  const operation = SubagentRecovery.prepared(call.tool)
                  return operation
                    ? store
                        .get(operation.childSessionID)
                        .pipe(
                          Effect.flatMap((child) =>
                            child?.parentID === sessionID ? stopStaleChild(child.id) : Effect.succeed(false),
                          ),
                        )
                    : Effect.succeed(false)
                })
              : []
            const stopped = nested.some(Boolean)
            if (!stopped && !calls.some((call) => !SubagentRecovery.prepared(call.tool))) {
              for (const call of calls) {
                const operation = SubagentRecovery.prepared(call.tool)
                if (operation) preparedChildren.add(operation.childSessionID)
              }
              continue
            }
            ambiguous.add(sessionID)
            for (const call of calls) {
              const operation = SubagentRecovery.prepared(call.tool)
              yield* bus.publish(SessionEvent.Tool.Failed, {
                sessionID,
                assistantMessageID: call.messageID,
                id: call.tool.id,
                error: {
                  type: "aborted",
                  message: operation
                    ? stopped
                      ? `Nested subagent recovery stopped (sessionID: ${operation.childSessionID})`
                      : `Subagent recovery stopped with an ambiguous sibling (sessionID: ${operation.childSessionID})`
                    : `Tool outcome is ambiguous after restart: ${call.tool.name}`,
                },
                metadata: operation
                  ? { sessionID: operation.childSessionID }
                  : call.tool.state.status === "running"
                    ? call.tool.state.metadata
                    : {},
                executed: call.tool.executed === true,
              })
            }
            yield* bus.publish(
              SessionEvent.Execution.Failed,
              {
                sessionID,
                error: { type: "aborted", message: "Execution stopped: a tool outcome is ambiguous after restart." },
              },
              { commit: (seq) => store.release(sessionID, seq) },
            )
          }
          const resumable: ResumableSubagent[] = []
          const heldSubagents: ResumableSubagent[] = []
          yield* Effect.forEach(
            pending,
            Effect.fnUntraced(function* (background) {
              const recovery = background.recovery
              if (
                recovery.kind !== "subagent" ||
                abandoned.has(recovery.parentSessionID) ||
                !(yield* recoverable(background))
              )
                return
              const recovered = yield* recoverSubagent(background, recovery, notices, ambiguous, suspendedClaims)
              if (recovered === "resume") resumable.push({ background, recovery })
              if (recovered === "held") heldSubagents.push({ background, recovery })
            }),
            { discard: true },
          )

          // Prepared recoveries own their parent before admission, but must not launch
          // children until the other suspended roots have charged their restart budgets.
          const recoveryReady = yield* Deferred.make<void>()
          // A failed sweep must also release the parent owners waiting at this barrier.
          yield* Effect.addFinalizer(() => Deferred.succeed(recoveryReady, undefined))
          const recovering = new Set<SessionSchema.ID>()
          for (const sessionID of yield* store.listSuspended()) {
            // The prepared parent owns this subtree, regardless of claim iteration order.
            if (preparedChildren.has(sessionID) || abandoned.has(sessionID)) continue
            const calls = (yield* store.context(sessionID).pipe(Effect.orDie)).flatMap((message) =>
              message.type === "assistant"
                ? message.content.flatMap((tool) => {
                    const operation = tool.type === "tool" ? SubagentRecovery.prepared(tool) : undefined
                    return tool.type === "tool" && operation ? [{ messageID: message.id, tool, operation }] : []
                  })
                : [],
            )
            if (calls.length === 0) continue
            if (preparedInFlight.has(sessionID)) continue
            preparedInFlight.add(sessionID)
            recovering.add(sessionID)
            for (const call of calls) recovering.add(call.operation.childSessionID)
            const counted = yield* Deferred.make<void>()
            yield* Effect.gen(function* () {
              yield* execution.resume(sessionID, {
                continued: true,
                prepare: Effect.gen(function* () {
                  // Register execution before the first durable recovery step, so
                  // any prompt wake joins this owner instead of dropping prepare.
                  if (
                    !(yield* prepareResume(sessionID, true).pipe(Effect.ensuring(Deferred.succeed(counted, undefined))))
                  ) {
                    yield* Effect.forEach(calls, (call) => failPrepared(sessionID, call, RESUME_EXHAUSTED.message), {
                      discard: true,
                    })
                    return yield* new StepFailedError({ error: RESUME_EXHAUSTED })
                  }
                  yield* Deferred.await(recoveryReady)
                  for (const [index, call] of calls.entries()) {
                    const recovered = yield* recoverPreparedCall(sessionID, call.messageID, call.tool, ambiguous).pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Effect.interrupt
                          : Effect.logError("Prepared subagent recovery stopped", { sessionID, cause }).pipe(
                              Effect.andThen(failPrepared(sessionID, call, "Subagent recovery stopped")),
                              Effect.as(false),
                            ),
                      ),
                    )
                    if (recovered) continue
                    yield* Effect.forEach(
                      calls.slice(index + 1),
                      (rest) => failPrepared(sessionID, rest, "Subagent recovery stopped"),
                      { discard: true },
                    )
                    return yield* new StepFailedError({
                      error: {
                        type: "aborted",
                        message: "Subagent recovery stopped; inspect the child before continuing.",
                      },
                    })
                  }
                }),
              })
            }).pipe(
              Effect.catchCause((cause) => Effect.logError("Prepared subagent recovery stopped", { sessionID, cause })),
              Effect.ensuring(Effect.sync(() => preparedInFlight.delete(sessionID))),
              Effect.ensuring(Deferred.succeed(counted, undefined)),
              Effect.forkIn(scope, { startImmediately: true }),
            )
            yield* Deferred.await(counted)
          }

          // A directly driven child can also settle and wake its parent. Account for every
          // claimed execution before starting any of them, leaving running jobs to SubagentJob.
          const resumed = yield* execution.active
          const direct = yield* Effect.filter(
            (yield* store.listSuspended()).filter(
              (sessionID) =>
                !resumed.has(sessionID) &&
                !children.has(sessionID) &&
                !abandoned.has(sessionID) &&
                !preparedChildren.has(sessionID) &&
                !recovering.has(sessionID) &&
                !preparedInFlight.has(sessionID),
            ),
            Effect.fnUntraced(function* (sessionID) {
              // A Code Mode child is never resumed by this loop. An agent.start() worker has nobody awaiting it after
              // a restart, and a durable agent() child is resumed by the wait of the script whose run this boot took
              // over. That wait needs the child's claim and marker, so release only a child without a resumed script.
              const session = yield* store.get(sessionID)
              if (
                session &&
                CodeModeAgents.sessionMarker(session.id, session.metadata) !== undefined &&
                !CodeModeAgents.isOpenWorker(session.id)
              ) {
                suspended.delete(sessionID)
                if (!keptAgentChild(session)) yield* store.release(sessionID)
                return false
              }
              return yield* prepareResume(sessionID)
            }),
          )
          yield* Effect.forEach(
            direct,
            Effect.fnUntraced(function* (sessionID) {
              suspended.delete(sessionID)
              yield* execution.resume(sessionID, { continued: true }).pipe(Effect.ignore, Effect.forkIn(scope))
            }),
            { concurrency: "unbounded", discard: true },
          )

          yield* Deferred.succeed(recoveryReady, undefined)

          // Start children only now: their settlement reports wake parents, so the parent's
          // restart budget must already be charged. SessionExecution's settle hook owns the
          // report, so no jobs.wait observer is needed.
          yield* Effect.forEach(
            resumable,
            Effect.fnUntraced(function* ({ background, recovery }) {
              yield* SubagentJob.start(jobs, execution, recovery, {
                notificationID: background.notificationID,
                continued: true,
                stopTree,
              })
              suspended.delete(recovery.childSessionID)
            }),
            { discard: true },
          )

          // Rehydrate unclaimed running subagent rows as held jobs with their existing notification id.
          // They are idle (their turn already settled), so after all tool recovery wake if inbox has
          // work, report if blocking is gone, else stay held.
          yield* Effect.forEach(
            heldSubagents,
            Effect.fnUntraced(function* ({ background, recovery }) {
              if ((yield* jobs.get(background.id))?.status === "running") return
              if (execution.restoreHeldSubagent)
                yield* execution.restoreHeldSubagent(recovery.childSessionID, recovery.afterSeq)
              yield* SubagentJob.rehydrate(jobs, execution, recovery, {
                notificationID: background.notificationID,
                stopTree,
              })
            }),
            { discard: true },
          )
          yield* Effect.forEach(joinScripts.reverse(), resumeScript, { discard: true })
          yield* Deferred.succeed(scriptsReady, undefined)
          const wakeHeld = (sessionID: SessionSchema.ID) =>
            Effect.gen(function* () {
              if (suspended.has(sessionID)) return
              if (!state.defer) return yield* wake(sessionID)
              wakes.add(sessionID)
            })
          yield* Effect.forEach(
            heldSubagents,
            Effect.fnUntraced(function* ({ recovery }) {
              if (execution.recheckSubagent)
                yield* execution.recheckSubagent(recovery.childSessionID, wakeHeld)
            }),
            { discard: true },
          )
        }).pipe(Effect.scoped),
      })
    }),
  )

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [
    SessionStore.node,
    SessionExecution.node,
    Bus.node,
    CodeModeRepl.node,
    Job.node,
    Session.node,
    Instance.node,
    Database.node,
    Shell.daemonNode,
    CodeModeSnapshotFile.node,
  ],
})
