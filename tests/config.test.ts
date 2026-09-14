import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { decodeConfig, loadConfig } from "../src/config.ts"

test("loadConfig defaults when the trusted primary checkout has no config", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  try {
    const config = await Effect.runPromise(loadConfig(root).pipe(Effect.provide(BunServices.layer)))
    expect(config).toEqual({ ports: [], env: {}, setup: [], teardown: [] })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("decodeConfig rejects unsupported legacy behavior instead of ignoring it", async () => {
  const exit = await Effect.runPromiseExit(
    decodeConfig({ ports: [], services: [] }, "homestead.config.ts"),
  )
  expect(exit._tag).toBe("Failure")
})

test("decodeConfig rejects ignored options inside a command step", async () => {
  const exit = await Effect.runPromiseExit(
    decodeConfig(
      { setup: [{ label: "install", run: ["bun", "install"], injectEnv: ["SECRET"] }] },
      "homestead.config.ts",
    ),
  )
  expect(exit._tag).toBe("Failure")
})

test("loadConfig validates a trusted module at its boundary", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  try {
    writeFileSync(
      path.join(root, "homestead.config.ts"),
      'export default { ports: [{ key: "PORT", base: 43000 }], setup: [{ label: "check", run: ["true"] }] }\n',
    )
    const config = await Effect.runPromise(loadConfig(root).pipe(Effect.provide(BunServices.layer)))
    expect(config.ports).toEqual([{ key: "PORT", base: 43000 }])
    expect(config.setup[0]?.run).toEqual(["true"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
