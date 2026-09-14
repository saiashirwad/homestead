import {
  HerdrSdk,
  type Agent as HerdrAgent,
  type AgentStatus,
  type HerdrTransportRequestError,
  type PaneReadResult,
  type PaneReadSource,
} from "@herdr/sdk"
import { Duration, Effect, Option } from "effect"
import { randomUUID } from "node:crypto"
import type { HerdrWorkspace } from "./herdr.ts"

export interface AgentReference {
  readonly workspaceId: string
  readonly paneId: string
  readonly agentName?: string | undefined
  readonly kind?: string | undefined
  readonly session?: {
    readonly source: string
    readonly agent: string
    readonly kind: "id" | "path"
    readonly value: string
  }
}

export interface AgentObservation {
  readonly status: AgentStatus
  readonly launchPending?: boolean | undefined
  readonly interactiveReady?: boolean | undefined
}

export interface AgentPromptResult extends AgentObservation {
  readonly submitted: boolean
}

export interface AgentSession<E = never, R = never> {
  readonly reference: AgentReference
  readonly inspect: () => Effect.Effect<AgentObservation, E, R>
  readonly prompt: (input: {
    readonly text: string
    readonly timeoutMs: number
  }) => Effect.Effect<AgentPromptResult, E, R>
  readonly read: (input?: {
    readonly source?: PaneReadSource | undefined
    readonly lines?: number | undefined
    readonly format?: "text" | "ansi" | undefined
    readonly stripAnsi?: boolean | undefined
  }) => Effect.Effect<PaneReadResult, E, R>
  readonly focus: () => Effect.Effect<void, E, R>
}

export interface Agent<E = never, R = never> {
  readonly start: (input: {
    readonly workspace: HerdrWorkspace
  }) => Effect.Effect<AgentSession<E, R>, E, R>
}

export interface HerdrAgentOptions {
  readonly kind: string
  readonly name: string
}

const observe = (agent: HerdrAgent): AgentObservation => ({
  status: agent.status,
  launchPending: agent.launchPending === true,
  interactiveReady: agent.interactiveReady === true,
})

const referenceFrom = (agent: HerdrAgent, options: HerdrAgentOptions): AgentReference => ({
  workspaceId: agent.workspaceId,
  paneId: agent.paneId,
  agentName: options.name,
  kind: options.kind,
  ...(Option.isSome(agent.agentSession) ? { session: agent.agentSession.value } : {}),
})

const isReadyForPrompt = (observation: AgentObservation) =>
  (observation.status === "idle" || observation.status === "done") &&
  observation.launchPending === false &&
  observation.interactiveReady === true

const settledStatuses: ReadonlyArray<AgentStatus> = ["idle", "done", "blocked", "unknown"]

const sessionFor = (
  sdk: HerdrSdk["Service"],
  agent: HerdrAgent,
  options: HerdrAgentOptions,
): AgentSession<HerdrTransportRequestError, HerdrSdk> => {
  const reference = referenceFrom(agent, options)
  const target = { paneId: agent.paneId }
  const inspect = () => sdk.agents.get(target).pipe(Effect.map(observe))

  return {
    reference,
    inspect,
    prompt: (input) =>
      Effect.gen(function* () {
        const current = yield* inspect()
        if (!isReadyForPrompt(current)) return { ...current, submitted: false }

        const prompted = yield* sdk.agents.prompt(
          target,
          {
            text: input.text,
            wait: { until: settledStatuses, timeoutMs: input.timeoutMs },
          },
          { requestTimeout: Duration.millis(input.timeoutMs + 5_000) },
        )
        return { ...observe(prompted), submitted: true }
      }),
    read: (input = {}) =>
      sdk.agents.read(target, {
        source: input.source ?? "recent",
        ...(input.lines === undefined ? {} : { lines: input.lines }),
        ...(input.format === undefined ? {} : { format: input.format }),
        ...(input.stripAnsi === undefined ? {} : { stripAnsi: input.stripAnsi }),
      }),
    focus: () => sdk.agents.focus(target).pipe(Effect.asVoid),
  }
}

export const makeHerdrAgent = (
  options: HerdrAgentOptions,
): Agent<HerdrTransportRequestError, HerdrSdk> => ({
  start: ({ workspace }) =>
    Effect.gen(function* () {
      const sdk = yield* HerdrSdk
      const launch = { ...options, name: `${options.name}-${randomUUID().slice(0, 8)}` }
      const tab = yield* sdk.tabs.create({
        workspaceId: sdk.ids.workspace(workspace.id),
        cwd: sdk.ids.absolutePath(workspace.path),
        focus: false,
      })
      const started = yield* sdk.agents.start({
        kind: launch.kind,
        name: launch.name,
        paneId: tab.rootPane.id,
      })

      return sessionFor(sdk, started.agent, launch)
    }),
})

export const ClaudeCode = makeHerdrAgent({ kind: "claude", name: "claude" })
export const Codex = makeHerdrAgent({ kind: "codex", name: "codex" })
