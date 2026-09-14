import { afterEach, expect, test } from "bun:test"
import { BunServices } from "@effect/platform-bun"
import type { BunServices as BunPlatformServices } from "@effect/platform-bun/BunServices"
import { Cause, Effect, Option } from "effect"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { parseEnv } from "node:util"
import { type ResolvedConfig } from "../src/config.ts"
import { prepareEnvironment } from "../src/environment.ts"

const roots: Array<string> = []

const temporaryDirectory = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "homestead-environment-"))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const run = <A, E>(effect: Effect.Effect<A, E, BunPlatformServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)))

test("concurrent preparations assign unique ports across targets and keys", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const first = path.join(root, "first")
  const second = path.join(root, "second")
  for (const directory of [primaryRoot, first, second]) mkdirSync(directory)
  const config: ResolvedConfig = {
    ports: [
      { key: "WEB_PORT", base: 46000 },
      { key: "API_PORT", base: 46000 },
    ],
    env: {},
    setup: [],
    teardown: [],
  }

  const prepared = await run(
    Effect.forEach(
      [first, second],
      (targetRoot) =>
        prepareEnvironment({
          primaryRoot,
          targetRoot,
          branch: path.basename(targetRoot),
          config,
          stateDirectory: path.join(root, "state"),
        }),
      { concurrency: 2 },
    ),
  )

  const ports = prepared.flatMap((environment) => Object.values(environment.ports))
  expect(new Set(ports).size).toBe(4)
  expect(ports.every((port) => port >= 46000 && port <= 65535)).toBe(true)
})

test("separate processes serialize their durable port claims", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const first = path.join(root, "first")
  const second = path.join(root, "second")
  const stateDirectory = path.join(root, "state")
  for (const directory of [primaryRoot, first, second]) mkdirSync(directory)
  const program = `
    import { BunServices } from "@effect/platform-bun"
    import { Effect } from "effect"
    import { prepareEnvironment } from "./src/environment.ts"
    const [primaryRoot, targetRoot, stateDirectory] = process.argv.slice(-3)
    Effect.runPromise(prepareEnvironment({
      primaryRoot,
      targetRoot,
      branch: targetRoot.split("/").at(-1),
      stateDirectory,
      config: { ports: [{ key: "PORT", base: 46500 }], env: {}, setup: [], teardown: [] },
    }).pipe(Effect.provide(BunServices.layer))).catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
  `
  const processes = [first, second].map((targetRoot) =>
    Bun.spawn(["bun", "-e", program, primaryRoot, targetRoot, stateDirectory], {
      cwd: process.cwd(),
      stderr: "inherit",
      stdout: "ignore",
    }),
  )
  const exits = await Promise.all(processes.map((child) => child.exited))
  expect(exits).toEqual([0, 0])
  const ports = [first, second].map((targetRoot) =>
    Number(readFileSync(path.join(targetRoot, ".env"), "utf8").match(/^PORT=(\d+)$/m)?.[1]),
  )
  expect(new Set(ports).size).toBe(2)
})

test("no environment policy does not create env or shared state files", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const targetRoot = path.join(root, "target")
  const stateDirectory = path.join(root, "state")
  mkdirSync(primaryRoot)
  mkdirSync(targetRoot)

  const environment = await run(
    prepareEnvironment({ primaryRoot, targetRoot, branch: "target", stateDirectory }),
  )

  expect(environment.ports).toEqual({})
  expect(existsSync(path.join(targetRoot, ".env"))).toBe(false)
  expect(existsSync(path.join(stateDirectory, "environment-ports.json"))).toBe(false)
})

test("existing env values are preserved and only configured ports become metadata", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const targetRoot = path.join(root, "target")
  mkdirSync(primaryRoot)
  mkdirSync(targetRoot)
  writeFileSync(path.join(targetRoot, ".env"), "KEEP=edited\nPORT=47001\nBUILD_NUMBER=42\n")
  const config: ResolvedConfig = {
    ports: [{ key: "PORT", base: 47000 }],
    env: { derive: () => ({ KEEP: "generated", DERIVED: "yes", BUILD_NUMBER: "43" }) },
    setup: [],
    teardown: [],
  }

  const environment = await run(
    prepareEnvironment({
      primaryRoot,
      targetRoot,
      branch: "target",
      config,
      stateDirectory: path.join(root, "state"),
    }),
  )

  expect(environment.ports).toEqual({ PORT: 47001 })
  expect(readFileSync(path.join(targetRoot, ".env"), "utf8")).toBe(
    "KEEP=edited\nPORT=47001\nBUILD_NUMBER=42\nDERIVED=yes\n",
  )
})

test("a fresh target does not copy source ports and skips a live listener", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const targetRoot = path.join(root, "target")
  mkdirSync(primaryRoot)
  mkdirSync(targetRoot)
  writeFileSync(path.join(primaryRoot, ".env"), "PORT=49999\nSECRET=preserved\n")
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("expected TCP listener")
  try {
    const environment = await run(
      prepareEnvironment({
        primaryRoot,
        targetRoot,
        branch: "target",
        config: {
          ports: [{ key: "PORT", base: address.port }],
          env: { source: ".env" },
          setup: [],
          teardown: [],
        },
        stateDirectory: path.join(root, "state"),
      }),
    )
    expect(environment.ports.PORT).toBe(address.port + 1)
    expect(readFileSync(path.join(targetRoot, ".env"), "utf8")).toContain(
      `PORT=${address.port + 1}`,
    )
    expect(statSync(path.join(targetRoot, ".env")).mode & 0o777).toBe(0o600)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test("a failed setup reports CommandFailed and leaves the prepared env for repair", async () => {
  const root = temporaryDirectory()
  const primaryRoot = path.join(root, "primary")
  const targetRoot = path.join(root, "target")
  mkdirSync(primaryRoot)
  mkdirSync(targetRoot)
  const config: ResolvedConfig = {
    ports: [{ key: "PORT", base: 48000 }],
    env: {},
    setup: [{ label: "fail", run: ["sh", "-c", "exit 7"] }],
    teardown: [],
  }

  const exit = await Effect.runPromiseExit(
    prepareEnvironment({
      primaryRoot,
      targetRoot,
      branch: "target",
      config,
      stateDirectory: path.join(root, "state"),
    }).pipe(Effect.provide(BunServices.layer)),
  )

  expect(exit._tag).toBe("Failure")
  if (exit._tag === "Failure") {
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause))
    expect(error._tag).toBe("CommandFailed")
  }
  expect(readFileSync(path.join(targetRoot, ".env"), "utf8")).toContain("PORT=48000")
})

test("derived strings preserve dotenv meaning and existing commented ports stay stable", async () => {
  const root = temporaryDirectory()
  const targetRoot = path.join(root, "target")
  mkdirSync(targetRoot)
  writeFileSync(path.join(targetRoot, ".env"), "export PORT = 47002 # retained\n")
  const values = { WORDS: "hello # world", QUOTED: 'say "hello"', PATH_VALUE: "some\\path" }
  const environment = await run(
    prepareEnvironment({
      primaryRoot: root,
      targetRoot,
      branch: "target",
      stateDirectory: path.join(root, "state"),
      config: { ports: [{ key: "PORT", base: 47000 }], env: { derive: () => values } },
    }),
  )
  expect(environment.ports).toEqual({ PORT: 47002 })
  expect(parseEnv(readFileSync(path.join(targetRoot, ".env"), "utf8"))).toEqual({
    PORT: "47002",
    ...values,
  })
})

test("malformed derive output is a typed failure before writing the environment", async () => {
  const root = temporaryDirectory()
  const targetRoot = path.join(root, "target")
  mkdirSync(targetRoot)
  writeFileSync(
    path.join(root, "homestead.config.ts"),
    "export default { env: { derive: () => null } }\n",
  )
  const error = await run(
    Effect.flip(
      prepareEnvironment({
        primaryRoot: root,
        targetRoot,
        branch: "target",
        stateDirectory: path.join(root, "state"),
      }),
    ),
  )
  expect(error._tag).toBe("EnvironmentError")
  expect(existsSync(path.join(targetRoot, ".env"))).toBe(false)
})
