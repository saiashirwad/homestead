import { expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import { Cause, Effect, Option } from "effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { decodeConfig, loadConfig } from "../src/config.ts"

test("loadConfig defaults when the trusted primary checkout has no config", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  try {
    const config = await Effect.runPromise(
      loadConfig(root, { globalConfigPath: null }).pipe(Effect.provide(BunServices.layer)),
    )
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
    const config = await Effect.runPromise(
      loadConfig(root, { globalConfigPath: null }).pipe(Effect.provide(BunServices.layer)),
    )
    expect(config.ports).toEqual([{ key: "PORT", base: 43000 }])
    expect(config.setup[0]?.run).toEqual(["true"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an absent global config is optional, but an explicit missing path identifies its source", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  try {
    const config = await Effect.runPromise(
      loadConfig(root, { globalConfigPath: null }).pipe(Effect.provide(BunServices.layer)),
    )
    expect(config.ports).toEqual([])

    const missing = path.join(root, "missing.config.ts")
    const exit = await Effect.runPromiseExit(
      loadConfig(root, { globalConfigPath: missing }).pipe(Effect.provide(BunServices.layer)),
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause)).path).toBe(missing)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("local policy replaces arrays and shallow-merges environment fields over explicit global policy", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  const global = path.join(root, "global.config.ts")
  try {
    writeFileSync(
      global,
      `export default {
        ports: [{ key: "PORT", base: 43000 }],
        env: { source: ".global.env", fallback: ".global.example" },
        setup: [{ label: "global setup", run: ["true"] }],
        teardown: [{ label: "global teardown", run: ["true"] }],
      }\n`,
    )
    writeFileSync(
      path.join(root, "homestead.config.ts"),
      `export default {
        ports: [],
        env: { fallback: ".local.example" },
        setup: [],
      }\n`,
    )
    const config = await Effect.runPromise(
      loadConfig(root, { globalConfigPath: global }).pipe(Effect.provide(BunServices.layer)),
    )
    expect(config.ports).toEqual([])
    expect(config.setup).toEqual([])
    expect(config.teardown[0]?.label).toBe("global teardown")
    expect(config.env).toEqual({ source: ".global.env", fallback: ".local.example" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("HOMESTEAD_CONFIG is opt-in and errors retain global-file provenance", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-config-"))
  const global = path.join(root, "global.config.ts")
  const invalidGlobal = path.join(root, "invalid-global.config.ts")
  const previous = process.env.HOMESTEAD_CONFIG
  try {
    writeFileSync(global, 'export default { ports: [{ key: "PORT", base: 44000 }] }\n')
    process.env.HOMESTEAD_CONFIG = global
    const config = await Effect.runPromise(loadConfig(root).pipe(Effect.provide(BunServices.layer)))
    expect(config.ports).toEqual([{ key: "PORT", base: 44000 }])

    writeFileSync(invalidGlobal, "export default { services: [] }\n")
    process.env.HOMESTEAD_CONFIG = invalidGlobal
    const exit = await Effect.runPromiseExit(
      loadConfig(root).pipe(Effect.provide(BunServices.layer)),
    )
    expect(exit._tag).toBe("Failure")
    if (exit._tag === "Failure") {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause)).path).toBe(invalidGlobal)
    }
  } finally {
    if (previous === undefined) delete process.env.HOMESTEAD_CONFIG
    else process.env.HOMESTEAD_CONFIG = previous
    rmSync(root, { recursive: true, force: true })
  }
})
