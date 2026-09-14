import { afterEach, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Herdr, type HerdrWorkspace } from "../src/herdr.ts"
import { repositoryRoot } from "../src/repository.ts"
import {
  createWorkspace,
  getWorkspace,
  listWorkspaces,
  removeWorkspace,
  WorkspaceDirty,
  WorkspaceNotFound,
} from "../src/workflows.ts"

const roots: Array<string> = []

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

const repoFixture = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-workflow-"))
  roots.push(root)
  git(root, ["init", "-q", "-b", "main"])
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Homestead Test"])
  writeFileSync(path.join(root, "README.md"), "fixture\n")
  writeFileSync(path.join(root, ".gitignore"), ".env\n")
  git(root, ["add", "README.md", ".gitignore"])
  git(root, ["commit", "-qm", "initial"])
  return root
}

const config = (root: string, setup = "", teardown = "") => {
  const steps = (label: string, command: string) =>
    command === ""
      ? "[]"
      : `[{ label: ${JSON.stringify(label)}, run: ["sh", "-c", ${JSON.stringify(command)}] }]`
  writeFileSync(
    path.join(root, "homestead.config.ts"),
    `export default { ports: [], env: {}, setup: ${steps("setup", setup)}, teardown: ${steps("teardown", teardown)} }\n`,
  )
}

const fakeHerdr = () => {
  const records = new Map<string, { repository: string; workspace: HerdrWorkspace }>()
  let nextId = 1
  let removeCalls = 0
  const layer = Layer.succeed(
    Herdr,
    Herdr.of({
      list: (repository) =>
        Effect.succeed(
          [...records.values()]
            .filter((record) => record.repository === repository)
            .map((record) => record.workspace),
        ),
      create: (repository, input) =>
        Effect.sync(() => {
          const workspaceParent = path.join(
            path.dirname(repository),
            `${path.basename(repository)}-herdr-workspaces`,
          )
          if (!roots.includes(workspaceParent)) roots.push(workspaceParent)
          const directory = path.join(
            workspaceParent,
            input.branch.replace(/[^A-Za-z0-9._-]/g, "_"),
          )
          mkdirSync(path.dirname(directory), { recursive: true })
          const existing = git(repository, [
            "branch",
            "--list",
            "--format=%(refname:short)",
            input.branch,
          ]).trim()
          git(
            repository,
            existing === ""
              ? ["worktree", "add", "-q", "-b", input.branch, directory, input.base ?? "HEAD"]
              : ["worktree", "add", "-q", directory, input.branch],
          )
          const workspace = {
            id: `workspace-${nextId++}`,
            path: directory,
            branch: input.branch,
            isMain: false,
          }
          records.set(workspace.id, { repository, workspace })
          return workspace
        }),
      remove: (workspaceId) =>
        Effect.sync(() => {
          removeCalls += 1
          const record = records.get(workspaceId)
          if (record === undefined) throw new Error(`unknown workspace ${workspaceId}`)
          git(record.repository, ["worktree", "remove", record.workspace.path])
          records.delete(workspaceId)
        }),
    }),
  )
  return {
    layer,
    records,
    get removeCalls() {
      return removeCalls
    },
  }
}

const run = <A, E>(effect: Effect.Effect<A, E, Herdr | BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Layer.merge(BunServices.layer, fake.layer))))

let fake: ReturnType<typeof fakeHerdr>

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("create prepares a real checkout and supports exact inspect/list lookup", async () => {
  const root = repoFixture()
  config(root, "echo prepared > prepared.txt")
  fake = fakeHerdr()

  const workspace = await run(createWorkspace({ repository: root, branch: "feature" }))
  expect(readFileSync(path.join(workspace.path, "prepared.txt"), "utf8")).toBe("prepared\n")
  expect((await run(listWorkspaces(root))).map((entry) => entry.id)).toEqual([workspace.id])
  expect((await run(getWorkspace(root, workspace.id))).branch).toBe("feature")
  expect((await run(getWorkspace(root, "feature"))).id).toBe(workspace.id)
})

test("failed setup preserves the checkout and created branch for repair", async () => {
  const root = repoFixture()
  config(root, "exit 7")
  fake = fakeHerdr()

  const exit = await Effect.runPromiseExit(
    createWorkspace({ repository: root, branch: "needs-repair" }).pipe(
      Effect.provide(Layer.merge(BunServices.layer, fake.layer)),
    ),
  )
  expect(exit._tag).toBe("Failure")
  const workspace = [...fake.records.values()][0]?.workspace
  expect(workspace && existsSync(workspace.path)).toBe(true)
  expect(git(root, ["show-ref", "--verify", "refs/heads/needs-repair"]).trim()).not.toBe("")
})

test("remove retains an adopted branch", async () => {
  const root = repoFixture()
  git(root, ["branch", "adopted"])
  fake = fakeHerdr()
  const workspace = await run(createWorkspace({ repository: root, branch: "adopted" }))

  await run(removeWorkspace(root, workspace.id))
  expect(fake.removeCalls).toBe(1)
  expect(existsSync(workspace.path)).toBe(false)
  expect(git(root, ["show-ref", "--verify", "refs/heads/adopted"]).trim()).not.toBe("")
})

test("dirty removal refuses before teardown or Herdr removal", async () => {
  const root = repoFixture()
  config(root, "", "touch teardown-ran")
  fake = fakeHerdr()
  const workspace = await run(createWorkspace({ repository: root, branch: "dirty" }))
  writeFileSync(path.join(workspace.path, "uncommitted.txt"), "keep me\n")

  const result = await run(Effect.result(removeWorkspace(root, workspace.id)))
  expect(Result.isFailure(result)).toBe(true)
  if (Result.isFailure(result)) {
    expect(Option.getOrThrow(Result.getFailure(result))).toBeInstanceOf(WorkspaceDirty)
  }
  expect(fake.removeCalls).toBe(0)
  expect(existsSync(path.join(workspace.path, "teardown-ran"))).toBe(false)
})

test("failed teardown preserves the checkout and reports failure", async () => {
  const root = repoFixture()
  config(root, "", "exit 9")
  fake = fakeHerdr()
  const workspace = await run(createWorkspace({ repository: root, branch: "teardown-fails" }))

  const exit = await Effect.runPromiseExit(
    removeWorkspace(root, workspace.id).pipe(
      Effect.provide(Layer.merge(BunServices.layer, fake.layer)),
    ),
  )
  expect(exit._tag).toBe("Failure")
  expect(fake.removeCalls).toBe(0)
  expect(existsSync(workspace.path)).toBe(true)
  expect(git(root, ["show-ref", "--verify", "refs/heads/teardown-fails"]).trim()).not.toBe("")
})

test("lookup is repository-scoped and excludes the primary checkout", async () => {
  const root = repoFixture()
  const other = repoFixture()
  fake = fakeHerdr()
  const workspace = await run(createWorkspace({ repository: root, branch: "feature" }))

  expect((await run(getWorkspace(root, workspace.id))).id).toBe(workspace.id)
  const primary = await run(Effect.result(getWorkspace(root, "main")))
  expect(Result.isFailure(primary)).toBe(true)
  if (Result.isFailure(primary)) {
    expect(Option.getOrThrow(Result.getFailure(primary))).toBeInstanceOf(WorkspaceNotFound)
  }
  const wrongRepository = await run(Effect.result(getWorkspace(other, workspace.id)))
  expect(Result.isFailure(wrongRepository)).toBe(true)
})

test("repositoryRoot resolves a linked worktree with a separate git-dir", async () => {
  const root = repoFixture()
  const linked = path.join(root, "linked")
  git(root, ["worktree", "add", "-q", "-b", "linked", linked, "main"])

  const resolved = await Effect.runPromise(
    repositoryRoot(linked).pipe(Effect.provide(BunServices.layer)),
  )
  expect(realpathSync(resolved)).toBe(realpathSync(root))
  expect(readFileSync(path.join(linked, ".git"), "utf8")).toContain("gitdir:")
})
