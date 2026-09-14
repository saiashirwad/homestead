import { describe, expect, it } from "bun:test"
import { HerdrSdk, herdrSdkLayerFromOptions } from "@herdr/sdk"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ClaudeCode, Codex } from "../src/agent.ts"

interface HerdrRequest {
  readonly id: string
  readonly method: string
  readonly params: Record<string, unknown>
}

const workspace = {
  workspace_id: "workspace-pr-42",
  tab_id: "tab-agent",
  pane_id: "pane-agent",
  terminal_id: "terminal-agent",
}

const tab = {
  tab_id: workspace.tab_id,
  workspace_id: workspace.workspace_id,
  number: 2,
  label: "",
  focused: false,
  pane_count: 1,
  agent_status: "idle",
}

const pane = {
  pane_id: workspace.pane_id,
  terminal_id: workspace.terminal_id,
  workspace_id: workspace.workspace_id,
  tab_id: workspace.tab_id,
  focused: false,
  agent_status: "idle",
  revision: 1,
}

const agent = (status: string, interactiveReady = true) => ({
  ...pane,
  name: "claude",
  agent: "claude",
  agent_status: status,
  launch_pending: false,
  interactive_ready: interactiveReady,
  agent_session: {
    source: "claude",
    agent: "claude",
    kind: "id",
    value: "session-42",
  },
})

const responseFor = (request: HerdrRequest, status: string, interactiveReady: boolean) => {
  switch (request.method) {
    case "ping":
      return { id: request.id, result: { type: "pong", version: "0.9.0", protocol: 22 } }
    case "tab.create":
      return { id: request.id, result: { type: "tab_created", tab, root_pane: pane } }
    case "agent.start":
      return {
        id: request.id,
        result: { type: "agent_started", agent: agent("idle"), argv: ["claude"] },
      }
    case "agent.get":
      return {
        id: request.id,
        result: { type: "agent_info", agent: agent(status, interactiveReady) },
      }
    case "agent.prompt":
      return { id: request.id, result: { type: "agent_prompted", agent: agent("done") } }
    case "agent.read":
      return {
        id: request.id,
        result: {
          type: "pane_read",
          read: {
            pane_id: workspace.pane_id,
            tab_id: workspace.tab_id,
            workspace_id: workspace.workspace_id,
            source: "recent",
            format: "text",
            text: "completed",
            truncated: false,
            revision: 1,
          },
        },
      }
    case "agent.focus":
      return { id: request.id, result: { type: "agent_info", agent: agent("done") } }
    default:
      throw new Error(`Unexpected Herdr method ${request.method}`)
  }
}

const withHerdrFixture = async <A>(
  status: string,
  interactiveReady: boolean,
  use: (socketPath: string, requests: ReadonlyArray<HerdrRequest>) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "homestead-agent-"))
  const socketPath = join(directory, "herdr.sock")
  const requests: Array<HerdrRequest> = []
  const server = createServer((socket) => {
    let received = ""
    socket.on("data", (chunk) => {
      received += chunk.toString()
      const newline = received.indexOf("\n")
      if (newline < 0) return
      const request = JSON.parse(received.slice(0, newline)) as HerdrRequest
      requests.push(request)
      socket.end(`${JSON.stringify(responseFor(request, status, interactiveReady))}\n`)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  })

  try {
    return await use(socketPath, requests)
  } finally {
    await close(server)
    rmSync(directory, { recursive: true, force: true })
  }
}

const close = (server: Server): Promise<void> =>
  new Promise((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  )

const workspaceInput = {
  id: workspace.workspace_id,
  path: "/repo/.worktrees/pr-42",
  branch: "review/pr-42",
  isMain: false,
}

const run = <A, E>(socketPath: string, effect: Effect.Effect<A, E, HerdrSdk>) =>
  Effect.runPromise(effect.pipe(Effect.provide(herdrSdkLayerFromOptions({ socketPath }))))

describe("Herdr agents", () => {
  it("creates a fresh workspace tab and uses the server-owned prompt wait", async () => {
    await withHerdrFixture("idle", true, async (socketPath, requests) => {
      const result = await run(
        socketPath,
        Effect.gen(function* () {
          const session = yield* ClaudeCode.start({ workspace: workspaceInput })
          const prompted = yield* session.prompt({ text: "Prepare this PR", timeoutMs: 60_000 })
          const inspected = yield* session.inspect()
          const output = yield* session.read()
          yield* session.focus()
          return { session, prompted, inspected, output }
        }),
      )

      expect(result.session.reference).toMatchObject({
        workspaceId: workspace.workspace_id,
        paneId: workspace.pane_id,
        kind: "claude",
        session: { source: "claude", agent: "claude", kind: "id", value: "session-42" },
      })
      expect(result.session.reference.agentName).toMatch(/^claude-[0-9a-f]{8}$/)
      expect(result.prompted).toEqual({
        status: "done",
        launchPending: false,
        interactiveReady: true,
        submitted: true,
      })
      expect(result.inspected).toEqual({
        status: "idle",
        launchPending: false,
        interactiveReady: true,
      })
      expect(result.output.text).toBe("completed")
      expect(requests.map((request) => request.method)).toEqual([
        "ping",
        "tab.create",
        "agent.start",
        "agent.get",
        "agent.prompt",
        "agent.get",
        "agent.read",
        "agent.focus",
      ])
      expect(requests[1]?.params).toEqual({
        workspace_id: workspace.workspace_id,
        cwd: workspaceInput.path,
        focus: false,
        label: null,
      })
      expect(requests[2]?.params).toMatchObject({
        kind: "claude",
        pane_id: workspace.pane_id,
        timeout_ms: null,
      })
      expect(requests[2]?.params.name).toMatch(/^claude-[0-9a-f]{8}$/)
      expect(requests[4]?.params).toEqual({
        target: workspace.pane_id,
        text: "Prepare this PR",
        wait: {
          until: ["idle", "done", "blocked", "unknown"],
          timeout_ms: 60_000,
        },
      })
    })
  })

  it("does not submit a prompt until the new agent is interactive", async () => {
    await withHerdrFixture("working", false, async (socketPath, requests) => {
      const result = await run(
        socketPath,
        Effect.gen(function* () {
          const session = yield* Codex.start({ workspace: workspaceInput })
          return yield* session.prompt({ text: "Do not race an existing turn", timeoutMs: 60_000 })
        }),
      )

      expect(result).toEqual({
        status: "working",
        launchPending: false,
        interactiveReady: false,
        submitted: false,
      })
      expect(requests.map((request) => request.method)).toEqual([
        "ping",
        "tab.create",
        "agent.start",
        "agent.get",
      ])
      expect(requests[2]?.params).toMatchObject({ kind: "codex" })
      expect(requests[2]?.params.name).toMatch(/^codex-[0-9a-f]{8}$/)
    })
  })
})
