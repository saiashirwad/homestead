import { Effect, FileSystem, Path } from "effect"
import { repositoryRoot } from "./repository.ts"

const starter = `import type { HomesteadConfig } from "homestead"

export default {
  ports: [{ key: "PORT", base: 3000 }],
  setup: [],
  teardown: [],
} satisfies HomesteadConfig
`

export const initRepository = Effect.fn("Homestead.initRepository")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* repositoryRoot(directory)
  const configPath = path.join(root, "homestead.config.ts")
  if (!(yield* fs.exists(configPath)))
    yield* fs.writeFileString(configPath, starter, { flag: "wx" })
  const ignorePath = path.join(root, ".gitignore")
  const ignore = (yield* fs.exists(ignorePath)) ? yield* fs.readFileString(ignorePath) : ""
  if (!ignore.split("\n").some((line) => line.trim() === ".env")) {
    yield* fs.writeFileString(
      ignorePath,
      `${ignore}${ignore.endsWith("\n") || !ignore ? "" : "\n"}.env\n`,
    )
  }
  return configPath
})
