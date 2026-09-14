import { Effect } from "effect"
import { ClaudeCode, type HomesteadConfig } from "./index.ts"

// Import this value into your workflow and pass `agent: Reviewer`.
// Named exports are ordinary code; the provisioning loader uses only the default export.
export const Reviewer = {
  start: Effect.fn("Reviewer.start")(function* (input: Parameters<typeof ClaudeCode.start>[0]) {
    const session = yield* ClaudeCode.start(input)
    return {
      ...session,
      prompt: (turn: Parameters<typeof session.prompt>[0]) =>
        session.prompt({
          ...turn,
          text: `${turn.text}\nKeep the diff small; explain any unresolved decisions.`,
        }),
    }
  }),
} satisfies typeof ClaudeCode

export default {
  ports: [{ key: "PORT", base: 3000 }],
  env: {
    source: ".env",
    fallback: ".env.example",
    derive: ({ branch }) => ({ DATABASE_NAME: branch.replace(/\W/g, "_") }),
  },
  setup: [{ label: "install", run: ["bun", "install"] }],
  teardown: [],
} satisfies HomesteadConfig
