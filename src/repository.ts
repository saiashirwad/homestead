import { Data, Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"

export class GitError extends Data.TaggedError("GitError")<{
  readonly directory: string
  readonly args: ReadonlyArray<string>
  readonly exitCode?: number
  readonly detail?: string
  readonly cause?: unknown
}> {
  override get message() {
    return `git ${this.args.join(" ")} failed in ${this.directory}${this.exitCode === undefined ? "" : ` (exit ${this.exitCode})`}${this.detail ? `: ${this.detail.trim()}` : ""}`
  }
}

/** Capture Git output and check its exit status. Every process belongs to this call's scope. */
export const git = Effect.fn("Git.run")(function* (directory: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const process = yield* spawner.spawn(ChildProcess.make("git", args, { cwd: directory }))
      return yield* Effect.all(
        {
          stdout: Stream.mkString(Stream.decodeText(process.stdout)),
          stderr: Stream.mkString(Stream.decodeText(process.stderr)),
          exitCode: process.exitCode,
        },
        { concurrency: "unbounded" },
      )
    }),
  ).pipe(Effect.mapError((cause) => new GitError({ directory, args, cause })))
  if (result.exitCode !== 0) {
    return yield* new GitError({
      directory,
      args,
      exitCode: result.exitCode,
      detail: result.stderr,
    })
  }
  return result.stdout
})

/** Git's first worktree is the primary checkout, including repositories with a separate git-dir. */
export const repositoryRoot = Effect.fn("Git.repositoryRoot")(function* (directory: string) {
  const args = ["worktree", "list", "--porcelain", "-z"]
  const output = yield* git(directory, args)
  const primary = output.split("\0\0")[0]?.split("\0") ?? []
  const path = primary.find((field) => field.startsWith("worktree "))?.slice(9)
  if (!path || primary.includes("bare")) {
    return yield* new GitError({
      directory,
      args,
      detail: "A primary, non-bare checkout is required",
    })
  }
  return path
})
