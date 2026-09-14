import { Clock, Effect, FileSystem, Option } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import type { Agent } from "./agent.ts"
import { ConfigError } from "./config.ts"
import type { HerdrWorkspace } from "./herdr.ts"
import { git } from "./repository.ts"
import { createWorkspace, type CreateWorkspace } from "./workflows.ts"

export interface CheckResult {
  readonly passed: boolean
  readonly detail?: string
  readonly exitCode?: number
}

/** A check is executable Effect code, not the name of a registered checker. */
export interface Check<E = never, R = never> {
  readonly label: string
  readonly argv?: ReadonlyArray<string>
  readonly run: (workspace: HerdrWorkspace) => Effect.Effect<CheckResult, E, R>
}

export interface CheckRecord extends CheckResult {
  readonly label: string
  readonly argv?: ReadonlyArray<string>
  readonly durationMs: number
}

/** Nonzero exits are check results. Failure to launch remains a typed platform error. */
export const commandCheck = (label: string, argv: readonly [string, ...string[]]) => ({
  label,
  argv,
  run: Effect.fn("Homestead.commandCheck")(function* (workspace: HerdrWorkspace) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const process = yield* spawner.spawn(
          ChildProcess.make(argv[0], argv.slice(1), {
            cwd: workspace.path,
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
          }),
        )
        return yield* process.exitCode
      }),
    )
    return { passed: exitCode === 0, exitCode, detail: `Exited ${exitCode}` }
  }),
})

export interface PrepareTask<EA, RA, EC = never, RC = never> extends CreateWorkspace {
  readonly objective: string
  readonly agent: Agent<EA, RA>
  readonly checks?: ReadonlyArray<Check<EC, RC>>
  /** Deadline for sending the objective and observing the agent settle, not a remote kill timer. */
  readonly timeoutMs?: number
  readonly checkTimeoutMs?: number
}

const writeReview = Effect.fn("Homestead.writeReview")(function* (
  workspace: HerdrWorkspace,
  review: unknown,
) {
  const fs = yield* FileSystem.FileSystem
  // Git metadata is outside the checkout: recording evidence never dirties the user's changes.
  const commonDirectory = (yield* git(workspace.path, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])).trim()
  const directory = join(commonDirectory, "homestead", "reviews")
  const file = join(directory, `${randomUUID()}.json`)
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true })
      const temp = yield* fs.makeTempFileScoped({ directory, prefix: ".review-" })
      yield* fs.chmod(temp, 0o600)
      yield* fs.writeFileString(temp, JSON.stringify(review, null, 2) + "\n")
      yield* fs.rename(temp, file)
    }),
  )
  return file
})

/**
 * One preparation, one agent turn, recorded checks, then a handoff. No background
 * loop survives this call. A timeout cancels local waiting, not the remote agent;
 * a needs-attention result must not be treated as exclusive human ownership.
 */
export const prepareTask = Effect.fn("Homestead.prepareTask")(function* <
  EA,
  RA,
  EC = never,
  RC = never,
>(input: PrepareTask<EA, RA, EC, RC>) {
  const timeoutMs = input.timeoutMs ?? 600_000
  const checkTimeoutMs = input.checkTimeoutMs ?? 120_000
  if (
    input.objective.trim() === "" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isSafeInteger(checkTimeoutMs) ||
    checkTimeoutMs <= 0
  ) {
    return yield* new ConfigError({
      path: "prepareTask",
      reason: "objective must be non-empty and timeouts must be positive integer milliseconds",
    })
  }
  const workspace = yield* createWorkspace(input)
  const baseHead = (yield* git(workspace.path, ["rev-parse", "HEAD"])).trim()
  const session = yield* input.agent.start({ workspace })
  const response = yield* session
    .prompt({ text: input.objective, timeoutMs })
    .pipe(Effect.timeoutOption(timeoutMs))
  const observation = Option.getOrElse(response, () => ({
    status: "unknown" as const,
    // The request may already have reached Herdr when local waiting expires.
    submitted: null,
    launchPending: false,
  }))
  const settled =
    observation.submitted === true &&
    !observation.launchPending &&
    (observation.status === "idle" || observation.status === "done")
  const checks: Array<CheckRecord> = []
  if (settled) {
    for (const check of input.checks ?? []) {
      const started = yield* Clock.currentTimeMillis
      const result = yield* check.run(workspace).pipe(Effect.timeoutOption(checkTimeoutMs))
      const finished = yield* Clock.currentTimeMillis
      checks.push({
        label: check.label,
        ...(check.argv === undefined ? {} : { argv: check.argv }),
        ...Option.getOrElse(result, () => ({
          passed: false,
          detail: `Timed out after ${checkTimeoutMs}ms`,
        })),
        durationMs: finished - started,
      })
    }
  }
  const outcome = !settled
    ? ("needs-attention" as const)
    : checks.length === 0
      ? ("unverified" as const)
      : checks.some((check) => !check.passed)
        ? ("checks-failed" as const)
        : ("ready" as const)
  const head = (yield* git(workspace.path, ["rev-parse", "HEAD"])).trim()
  const changes = yield* git(workspace.path, ["status", "--short"])
  const diff = yield* git(workspace.path, ["diff", "--stat", baseHead])
  const brief = [
    input.objective,
    `Outcome: ${outcome}. Agent: ${observation.status}.`,
    `Checkout: ${workspace.path}`,
    ...checks.map(
      (check) =>
        `${check.passed ? "PASS" : "FAIL"} ${check.label}${check.detail ? `: ${check.detail}` : ""}`,
    ),
    checks.length === 0
      ? settled
        ? "No checks configured; this is not verified success."
        : "Checks skipped; agent needs attention."
      : "",
    diff.trim(),
    changes.trim(),
  ]
    .filter(Boolean)
    .join("\n")
  const review = {
    version: 1,
    objective: input.objective,
    workspace,
    agent: session.reference,
    status: observation.status,
    submitted: observation.submitted,
    timedOut: Option.isNone(response),
    outcome,
    checks,
    baseHead,
    head,
    changes,
    brief,
    createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
  }
  const reviewPath = yield* writeReview(workspace, review)
  return { workspace, session, review, reviewPath }
})
