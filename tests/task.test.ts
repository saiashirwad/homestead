import { afterEach, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Context, Data, Effect, Layer, Result } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Herdr, type HerdrWorkspace } from "../src/herdr.ts"
import { type Agent, type AgentPromptResult, type AgentSession } from "../src/agent.ts"
import { commandCheck, prepareTask } from "../src/task.ts"
import { removeWorkspace } from "../src/workflows.ts"

const roots: Array<string> = []
const git = (cwd: string, args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const repository = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-task-"))
  roots.push(root)
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Homestead Test"])
  git(root, ["config", "commit.gpgsign", "false"])
  writeFileSync(path.join(root, ".gitignore"), ".env\n")
  writeFileSync(path.join(root, "README.md"), "task fixture\n")
  git(root, ["add", "."])
  git(root, ["commit", "-qm", "initial"])
  return root
}

const herdrFixture = () => {
  const records = new Map<string, { repository: string; workspace: HerdrWorkspace }>()
  let nextId = 1
  const layer = Layer.succeed(
    Herdr,
    Herdr.of({
      list: (root) =>
        Effect.succeed(
          [...records.values()]
            .filter((record) => record.repository === root)
            .map((record) => record.workspace),
        ),
      create: (root, input) =>
        Effect.sync(() => {
          const parent = path.join(path.dirname(root), `${path.basename(root)}-worktrees`)
          if (!roots.includes(parent)) roots.push(parent)
          const target = path.join(parent, input.branch.replace(/[^A-Za-z0-9._-]/g, "_"))
          const exists = git(root, [
            "branch",
            "--list",
            "--format=%(refname:short)",
            input.branch,
          ]).trim()
          git(
            root,
            exists === ""
              ? ["worktree", "add", "-q", "-b", input.branch, target, input.base ?? "HEAD"]
              : ["worktree", "add", "-q", target, input.branch],
          )
          const workspace = {
            id: `task-${nextId++}`,
            path: target,
            branch: input.branch,
            isMain: false,
          }
          records.set(workspace.id, { repository: root, workspace })
          return workspace
        }),
      remove: (id) =>
        Effect.sync(() => {
          const record = records.get(id)
          if (record === undefined) throw new Error(`unknown workspace ${id}`)
          git(record.repository, ["worktree", "remove", record.workspace.path])
          records.delete(id)
        }),
    }),
  )
  return { layer, records }
}

const run = <A, E>(effect: Effect.Effect<A, E, Herdr | BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(BunServices.layer, fixture.layer))))

const agentFixture = (response: AgentPromptResult | "timeout") => {
  let promptCount = 0
  const session: AgentSession<never, never> = {
    reference: { workspaceId: "task-workspace", paneId: "task-pane" },
    inspect: () =>
      Effect.succeed({
        status: response === "timeout" ? "working" : response.status,
        launchPending: false,
        interactiveReady: true,
      }),
    prompt: () => {
      promptCount += 1
      return response === "timeout" ? Effect.never : Effect.succeed(response)
    },
    read: () => Effect.die("unused in task tests"),
    focus: () => Effect.void,
  }
  const agent: Agent<never, never> = { start: () => Effect.succeed(session) }
  return {
    agent,
    session,
    get promptCount() {
      return promptCount
    },
  }
}

class TransportFailure extends Data.TaggedError("TransportFailure")<{}> {}

class CustomAgent extends Context.Service<CustomAgent, { readonly mode: "success" | "fail" }>()(
  "tests/task/CustomAgent",
) {}

class CustomAgentFailure extends Data.TaggedError("CustomAgentFailure")<{}> {}

let fixture: ReturnType<typeof herdrFixture>
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("prepareTask returns one session, records a failed check, and writes review metadata outside the checkout", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "done",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  const task = await run(
    prepareTask({
      repository: root,
      branch: "task",
      objective: "prepare the change",
      agent: agent.agent,
      checks: [commandCheck("failing check", ["sh", "-c", "exit 4"])],
    }),
  )

  expect(task.session).toBe(agent.session)
  expect(task.review.outcome).toBe("checks-failed")
  expect(task.review.checks).toMatchObject([
    { label: "failing check", passed: false, argv: ["sh", "-c", "exit 4"] },
  ])
  expect(existsSync(task.reviewPath)).toBe(true)
  expect(task.reviewPath).not.toContain(task.workspace.path)
  expect(JSON.parse(readFileSync(task.reviewPath, "utf8")).objective).toBe("prepare the change")
  expect(git(task.workspace.path, ["status", "--short"])).toBe("")

  await run(removeWorkspace(root, task.workspace.id))
  expect(existsSync(task.reviewPath)).toBe(true)
})

test("blocked agents skip checks and hand off the retained session", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "blocked",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  let checks = 0
  const task = await run(
    prepareTask({
      repository: root,
      branch: "blocked",
      objective: "wait for a credential",
      agent: agent.agent,
      checks: [
        {
          label: "must not run",
          run: () =>
            Effect.sync(() => {
              checks += 1
              return { passed: true }
            }),
        },
      ],
    }),
  )

  expect(task.review.outcome).toBe("needs-attention")
  expect(task.review.checks).toEqual([])
  expect(checks).toBe(0)
  expect(task.session).toBe(agent.session)
})

test("a timed-out prompt skips checks and retains the checkout", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture("timeout")
  let checks = 0
  const task = await run(
    prepareTask({
      repository: root,
      branch: "timed-out",
      objective: "continue until the deadline",
      agent: agent.agent,
      timeoutMs: 10,
      checks: [
        {
          label: "must not run",
          run: () =>
            Effect.sync(() => {
              checks += 1
              return { passed: true }
            }),
        },
      ],
    }),
  )

  expect(task.review.timedOut).toBe(true)
  expect(task.review.submitted).toBeNull()
  expect(task.review.outcome).toBe("needs-attention")
  expect(task.review.checks).toEqual([])
  expect(checks).toBe(0)
  expect(existsSync(task.workspace.path)).toBe(true)
})

test("submitted false is not a completed agent turn even when status is idle", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "idle",
    submitted: false,
    launchPending: false,
    interactiveReady: true,
  })
  const task = await run(
    prepareTask({
      repository: root,
      branch: "not-submitted",
      objective: "send only when ready",
      agent: agent.agent,
      checks: [commandCheck("must skip", ["sh", "-c", "exit 9"])],
    }),
  )

  expect(task.review.outcome).toBe("needs-attention")
  expect(task.review.submitted).toBe(false)
  expect(task.review.checks).toEqual([])
})

test("launch-pending agents skip checks even when the submitted status is idle", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "idle",
    submitted: true,
    launchPending: true,
    interactiveReady: true,
  })
  const task = await run(
    prepareTask({
      repository: root,
      branch: "launch-pending",
      objective: "wait for launch",
      agent: agent.agent,
      checks: [commandCheck("must skip", ["sh", "-c", "exit 9"])],
    }),
  )

  expect(task.review.status).toBe("idle")
  expect(task.review.submitted).toBe(true)
  expect(task.review.outcome).toBe("needs-attention")
  expect(task.review.checks).toEqual([])
})

test("agent transport failures are preserved after the checkout is created", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent: Agent<TransportFailure, never> = {
    start: () => Effect.fail(new TransportFailure()),
  }
  const result = await Effect.runPromise(
    prepareTask({ repository: root, branch: "transport-fails", objective: "run", agent }).pipe(
      Effect.result,
      Effect.provide(Layer.merge(BunServices.layer, fixture.layer)),
    ),
  )

  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(TransportFailure)
  const workspace = [...fixture.records.values()][0]?.workspace
  expect(workspace && existsSync(workspace.path)).toBe(true)
  expect(git(root, ["show-ref", "--verify", "refs/heads/transport-fails"]).trim()).not.toBe("")
})

test("the returned session is reusable for a follow-up prompt", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "done",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  const task = await run(
    prepareTask({
      repository: root,
      branch: "follow-up",
      objective: "prepare",
      agent: agent.agent,
    }),
  )
  const followUp = await Effect.runPromise(task.session.prompt({ text: "continue", timeoutMs: 10 }))

  expect(followUp.submitted).toBe(true)
  expect(agent.promptCount).toBe(2)
  expect(task.session).toBe(agent.session)
  expect(task.review.outcome).toBe("unverified")
})

test("a timed-out check is recorded as failed without aborting the handoff", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "done",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  const task = await run(
    prepareTask({
      repository: root,
      branch: "check-timeout",
      objective: "run the slow check",
      agent: agent.agent,
      checkTimeoutMs: 10,
      checks: [{ label: "slow", run: () => Effect.never }],
    }),
  )

  expect(task.review.outcome).toBe("checks-failed")
  expect(task.review.checks).toMatchObject([
    { label: "slow", passed: false, detail: "Timed out after 10ms" },
  ])
  expect(existsSync(task.workspace.path)).toBe(true)
})

class CheckFailure extends Data.TaggedError("CheckFailure")<{}> {}

test("typed check failures retain the checkout and remain in the error channel", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent = agentFixture({
    status: "done",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  const result = await Effect.runPromise(
    prepareTask({
      repository: root,
      branch: "check-fails-to-launch",
      objective: "run a typed check",
      agent: agent.agent,
      checks: [{ label: "transport", run: () => Effect.fail(new CheckFailure()) }],
    }).pipe(Effect.result, Effect.provide(Layer.merge(BunServices.layer, fixture.layer))),
  )

  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(CheckFailure)
  const workspace = [...fixture.records.values()][0]?.workspace
  expect(workspace && existsSync(workspace.path)).toBe(true)
  expect(git(root, ["show-ref", "--verify", "refs/heads/check-fails-to-launch"]).trim()).not.toBe(
    "",
  )
})

test("a custom agent wrapper resolves its own service without a registry", async () => {
  const root = repository()
  fixture = herdrFixture()
  const base = agentFixture({
    status: "done",
    submitted: true,
    launchPending: false,
    interactiveReady: true,
  })
  let resolvedMode: CustomAgent["Service"]["mode"] | undefined
  const agent: Agent<CustomAgentFailure, CustomAgent> = {
    start: () =>
      Effect.gen(function* () {
        const service = yield* CustomAgent
        resolvedMode = service.mode
        return base.session
      }),
  }
  const task = await Effect.runPromise(
    prepareTask({
      repository: root,
      branch: "custom-agent",
      objective: "use the custom wrapper",
      agent,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          BunServices.layer,
          fixture.layer,
          Layer.succeed(CustomAgent, { mode: "success" }),
        ),
      ),
    ),
  )

  expect(resolvedMode).toBe("success")
  expect(task.session).toBe(base.session)
  expect(task.review.outcome).toBe("unverified")
})

test("a custom agent's typed failure remains in prepareTask's error channel", async () => {
  const root = repository()
  fixture = herdrFixture()
  const agent: Agent<CustomAgentFailure, CustomAgent> = {
    start: () =>
      Effect.gen(function* () {
        yield* CustomAgent
        return yield* new CustomAgentFailure()
      }),
  }
  const result = await Effect.runPromise(
    prepareTask({
      repository: root,
      branch: "custom-agent-fails",
      objective: "preserve the custom error",
      agent,
    }).pipe(
      Effect.result,
      Effect.provide(
        Layer.mergeAll(
          BunServices.layer,
          fixture.layer,
          Layer.succeed(CustomAgent, { mode: "fail" }),
        ),
      ),
    ),
  )

  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) expect(result.failure).toBeInstanceOf(CustomAgentFailure)
  const workspace = [...fixture.records.values()][0]?.workspace
  expect(workspace && existsSync(workspace.path)).toBe(true)
  expect(git(root, ["show-ref", "--verify", "refs/heads/custom-agent-fails"]).trim()).not.toBe("")
})
