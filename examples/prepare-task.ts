import { Effect } from "effect"
import { ClaudeCode, commandCheck, homesteadLayer, prepareTask } from "../index.ts"

// Run deliberately: this creates a worktree and launches a real agent in Herdr.
// bun examples/prepare-task.ts /path/to/repository fix/login "Fix the login regression"
const [repository, branch, objective] = process.argv.slice(2)
if (!repository || !branch || !objective) {
  throw new Error("Usage: bun examples/prepare-task.ts <repository> <branch> <objective>")
}

const program = Effect.gen(function* () {
  const task = yield* prepareTask({
    repository,
    branch,
    objective,
    agent: ClaudeCode,
    checks: [commandCheck("tests", ["bun", "test"])],
  })
  yield* Effect.log(task.review.brief, `Review record: ${task.reviewPath}`)
  yield* task.session.focus()
  // The same session remains in Herdr for human follow-up. No background loop remains.
})

await Effect.runPromise(program.pipe(Effect.provide(homesteadLayer)))
