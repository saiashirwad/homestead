import { Effect } from "effect"
import { createWorkspace, HerdrSdk, homesteadLayer } from "../index.ts"

// Run inside Herdr: bun examples/custom-workflow.ts feature-name
const program = Effect.gen(function* () {
  const workspace = yield* createWorkspace({
    repository: process.cwd(),
    branch: process.argv[2] ?? "custom-workflow",
  })
  const herdr = yield* HerdrSdk
  yield* herdr.notifications.show({ title: "Environment prepared", body: workspace.branch })
  return workspace
})

await Effect.runPromise(program.pipe(Effect.provide(homesteadLayer)))
