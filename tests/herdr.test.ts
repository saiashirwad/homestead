import { describe, expect, it } from "bun:test"
import { herdrSdkLayerFromOptions } from "@herdr/sdk"
import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Herdr, herdrLayerWithoutDependencies } from "../src/herdr.ts"

interface HerdrRequest {
  readonly id: string
  readonly method: string
  readonly params: Record<string, unknown>
}

const worktree = {
  path: "/repo/.worktrees/pr-42",
  branch: "review/pr-42",
  is_bare: false,
  is_detached: false,
  is_prunable: false,
  is_linked_worktree: true,
  open_workspace_id: "workspace-pr-42",
  label: "PR 42",
}

const workspace = {
  workspace_id: "workspace-pr-42",
  number: 42,
  label: "PR 42",
  focused: false,
  pane_count: 1,
  tab_count: 1,
  active_tab_id: "tab-pr-42",
  agent_status: "idle",
}

const tab = {
  tab_id: "tab-pr-42",
  workspace_id: "workspace-pr-42",
  number: 1,
  label: "PR 42",
  focused: false,
  pane_count: 1,
  agent_status: "idle",
}

const rootPane = {
  pane_id: "pane-pr-42",
  terminal_id: "terminal-pr-42",
  workspace_id: "workspace-pr-42",
  tab_id: "tab-pr-42",
  focused: false,
  agent_status: "idle",
  revision: 0,
}

const responseFor = (request: HerdrRequest) => {
  switch (request.method) {
    case "ping":
      return { id: request.id, result: { type: "pong", version: "0.9.0", protocol: 22 } }
    case "worktree.list":
      return {
        id: request.id,
        result: {
          type: "worktree_list",
          source: {
            repo_key: "repo",
            repo_name: "repo",
            repo_root: "/repo",
            source_checkout_path: "/repo",
          },
          worktrees: [
            {
              ...worktree,
              path: "/repo",
              branch: "main",
              is_linked_worktree: false,
              open_workspace_id: null,
            },
            worktree,
            {
              ...worktree,
              path: "/repo/.worktrees/closed",
              branch: "review/closed",
              open_workspace_id: null,
            },
          ],
        },
      }
    case "worktree.create":
      return {
        id: request.id,
        result: { type: "worktree_created", worktree, workspace, tab, root_pane: rootPane },
      }
    case "worktree.remove":
      return {
        id: request.id,
        result: {
          type: "worktree_removed",
          workspace_id: "workspace-pr-42",
          path: "/repo/.worktrees/pr-42",
          forced: false,
        },
      }
    default:
      throw new Error(`Unexpected Herdr method ${request.method}`)
  }
}

const withHerdrFixture = async <A>(
  use: (socketPath: string, requests: ReadonlyArray<HerdrRequest>) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "homestead-herdr-"))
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
      socket.end(`${JSON.stringify(responseFor(request))}\n`)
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

describe("Herdr", () => {
  it("uses the protocol-22 SDK to list linked workspaces, create one, and remove it without force", async () => {
    await withHerdrFixture(async (socketPath, requests) => {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const herdr = yield* Herdr
          const listed = yield* herdr.list("/repo")
          const created = yield* herdr.create("/repo", {
            branch: "review/pr-42",
            base: "origin/main",
          })
          yield* herdr.remove(created.id)
          return { listed, created }
        }).pipe(
          Effect.provide(herdrLayerWithoutDependencies),
          Effect.provide(herdrSdkLayerFromOptions({ socketPath })),
        ),
      )

      expect(result.listed).toEqual([
        {
          id: "workspace-pr-42",
          path: "/repo/.worktrees/pr-42",
          branch: "review/pr-42",
          isMain: false,
        },
      ])
      expect(result.created).toEqual({
        id: "workspace-pr-42",
        path: "/repo/.worktrees/pr-42",
        branch: "review/pr-42",
        isMain: false,
      })
      expect(requests.map((request) => request.method)).toEqual([
        "ping",
        "worktree.list",
        "worktree.create",
        "worktree.remove",
      ])
      expect(requests[1]?.params).toEqual({
        workspace_id: null,
        cwd: "/repo",
        trust_repository: true,
      })
      expect(requests[2]?.params).toEqual({
        workspace_id: null,
        cwd: "/repo",
        branch: "review/pr-42",
        base: "origin/main",
        path: null,
        label: null,
        focus: false,
        trust_repository: true,
      })
      expect(requests[3]?.params).toEqual({
        workspace_id: "workspace-pr-42",
        force: false,
        trust_repository: true,
      })
    })
  })
})
