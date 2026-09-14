import { describe, expect, it } from "bun:test"
import { herdrSdkLayerFromOptions } from "@herdr/sdk"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Herdr, herdrLayerWithoutDependencies } from "../src/herdr.ts"

const live = process.env.HERDR_LIVE_TEST === "1"

const git = (cwd: string, args: ReadonlyArray<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

const waitFor = async (condition: () => boolean, description: string) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return
    await Bun.sleep(100)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

const run = <A, E>(socketPath: string, effect: Effect.Effect<A, E, Herdr>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(herdrLayerWithoutDependencies),
      Effect.provide(herdrSdkLayerFromOptions({ socketPath })),
    ),
  )

const herdrCommand = (
  environment: Record<string, string | undefined>,
  args: ReadonlyArray<string>,
) => {
  const result = Bun.spawnSync(["herdr", ...args], {
    env: environment,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (result.exitCode !== 0) {
    throw new Error(`herdr ${args.join(" ")} failed: ${result.stderr.toString().trim()}`)
  }
}

describe.skipIf(!live)("Herdr live", () => {
  it("creates, lists, and removes a native worktree without deleting its branch", async () => {
    // Unix-domain socket paths have a small platform limit; macOS's default
    // temporary directory is often already too long for Herdr's session path.
    const fixtureRoot = mkdtempSync("/tmp/hs-")
    const repo = join(fixtureRoot, "repo")
    const session = `hs-${randomUUID().slice(0, 8)}`
    const configPath = join(fixtureRoot, "herdr", "config.toml")
    const socketPath = join(fixtureRoot, "herdr", "sessions", session, "herdr.sock")
    const environment = {
      ...process.env,
      XDG_CONFIG_HOME: fixtureRoot,
      HERDR_CONFIG_PATH: configPath,
      HERDR_TEST_SESSION: session,
    }
    const server = Bun.spawn(
      ["expect", "-c", "spawn -noecho herdr --session $env(HERDR_TEST_SESSION); expect eof"],
      {
        env: environment,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    )
    let workspaceId: string | undefined
    let testFailure: unknown

    try {
      mkdirSync(repo)
      git(repo, ["init", "--initial-branch=main"])
      git(repo, ["config", "user.name", "Homestead live test"])
      git(repo, ["config", "user.email", "herdr-live@example.invalid"])
      git(repo, ["config", "commit.gpgsign", "false"])
      writeFileSync(join(repo, "README.md"), "# isolated Herdr live test\n")
      git(repo, ["add", "README.md"])
      git(repo, ["commit", "-m", "Initial commit"])

      await waitFor(() => existsSync(socketPath), "the isolated Herdr socket")

      const before = await run(
        socketPath,
        Effect.gen(function* () {
          const herdr = yield* Herdr
          return yield* herdr.list(repo)
        }),
      )
      expect(before).toEqual([])

      const branch = `review/live-${randomUUID().slice(0, 8)}`
      const created = await run(
        socketPath,
        Effect.gen(function* () {
          const herdr = yield* Herdr
          return yield* herdr.create(repo, { branch, base: "main" })
        }),
      )
      workspaceId = created.id

      expect(created).toMatchObject({ branch, isMain: false })
      expect(existsSync(created.path)).toBe(true)
      expect(git(repo, ["worktree", "list", "--porcelain"])).toContain(`worktree ${created.path}`)

      const listed = await run(
        socketPath,
        Effect.gen(function* () {
          const herdr = yield* Herdr
          return yield* herdr.list(repo)
        }),
      )
      expect(listed).toContainEqual(created)

      await run(
        socketPath,
        Effect.gen(function* () {
          const herdr = yield* Herdr
          yield* herdr.remove(created.id)
        }),
      )
      workspaceId = undefined

      expect(existsSync(created.path)).toBe(false)
      expect(git(repo, ["branch", "--list", branch])).toBe(branch)

      writeFileSync(
        join(repo, "homestead.config.ts"),
        'export default { setup: [{ label: "failure", run: ["sh", "-c", "exit 7"] }] }\n',
      )
      const executable = process.env.HOMESTEAD_TEST_BINARY
      const command = executable
        ? [executable]
        : [process.execPath, join(import.meta.dir, "../src/cli.ts")]
      const cliEnvironment = {
        ...environment,
        HERDR_SOCKET_PATH: socketPath,
        HOMESTEAD_STATE_DIR: join(fixtureRoot, "state"),
      }
      const failed = Bun.spawnSync([...command, "create", "cli-failure", "--repo", repo], {
        env: cliEnvironment,
      })
      const remaining = await run(
        socketPath,
        Effect.flatMap(Herdr, (herdr) => herdr.list(repo)),
      )
      const repairable = remaining.find((workspace) => workspace.branch === "cli-failure")
      workspaceId = repairable?.id
      expect(failed.exitCode).toBe(1)
      expect(failed.stdout.toString() + failed.stderr.toString()).toContain("exited 7")
      expect(repairable).toBeDefined()
      const removed = Bun.spawnSync([...command, "rm", "cli-failure", "--repo", repo], {
        env: cliEnvironment,
      })
      expect(removed.exitCode).toBe(0)
      workspaceId = undefined
      expect(git(repo, ["branch", "--list", "cli-failure"])).toBe("cli-failure")
    } catch (cause) {
      testFailure = cause
    }

    const teardownFailures: Array<unknown> = []
    const captureTeardown = async (cleanup: () => void | Promise<void>) => {
      try {
        await cleanup()
      } catch (cause) {
        teardownFailures.push(cause)
      }
    }

    await captureTeardown(async () => {
      const id = workspaceId
      if (id !== undefined && existsSync(socketPath)) {
        await run(
          socketPath,
          Effect.gen(function* () {
            const herdr = yield* Herdr
            yield* herdr.remove(id)
          }),
        )
      }
    })
    await captureTeardown(() => herdrCommand(environment, ["session", "stop", session]))
    await captureTeardown(async () => {
      await Promise.race([server.exited, Bun.sleep(5_000)])
      if (server.exitCode === null) server.kill()
    })
    await captureTeardown(() => herdrCommand(environment, ["session", "delete", session]))
    await captureTeardown(() => rmSync(fixtureRoot, { recursive: true, force: true }))

    if (testFailure !== undefined || teardownFailures.length > 0) {
      throw new AggregateError(
        [...(testFailure === undefined ? [] : [testFailure]), ...teardownFailures],
        "Herdr live test failed",
      )
    }
  }, 30_000)
})
