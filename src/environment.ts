import { Data, Effect, Exit, FileSystem, Path, Predicate, Schema } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import * as net from "node:net"
import * as os from "node:os"
import * as nodePath from "node:path"
import { parseEnv } from "node:util"
import {
  type CommandStep,
  decodeConfig,
  type HomesteadConfig,
  type ResolvedConfig,
  loadConfig,
} from "./config.ts"

export class EnvironmentError extends Data.TaggedError("EnvironmentError")<{
  readonly operation: string
  readonly path: string
  readonly reason: string
}> {
  override get message() {
    return `${this.operation} ${this.path}: ${this.reason}`
  }
}

export class CommandFailed extends Data.TaggedError("CommandFailed")<{
  readonly command: string
  readonly exitCode: number
}> {
  override get message() {
    return `${this.command} exited ${this.exitCode}`
  }
}

export interface EnvironmentRequest {
  readonly primaryRoot: string
  readonly targetRoot: string
  readonly branch: string
  /** Useful for embedding and tests; callers normally let prepare load trusted config. */
  readonly config?: HomesteadConfig | ResolvedConfig | undefined
  /** One host-wide state directory. Never derive it from a repository name. */
  readonly stateDirectory?: string | undefined
}

export interface PreparedEnvironment {
  readonly ports: Readonly<Record<string, number>>
}

interface PortClaim {
  readonly targetRoot: string
  readonly key: string
  readonly port: number
}

const ClaimsSchema = Schema.Struct({
  version: Schema.Literal(1),
  claims: Schema.Array(
    Schema.Struct({ targetRoot: Schema.String, key: Schema.String, port: Schema.Int }),
  ),
})

const stateDirectoryFor = (request: EnvironmentRequest): string =>
  request.stateDirectory ??
  process.env.HOMESTEAD_STATE_DIR ??
  nodePath.join(os.homedir(), ".homestead", "state")

const failure = (operation: string, path: string, cause: unknown): EnvironmentError =>
  new EnvironmentError({ operation, path, reason: String(cause) })

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value)

const readEnvVar = (content: string, key: string): string | undefined => parseEnv(content)[key]

const encodeEnvValue = (value: string): string | undefined =>
  [value, `'${value}'`, `"${value}"`].find(
    (encoded) => parseEnv(`VALUE=${encoded}`).VALUE === value,
  )

const setEnvVar = (lines: ReadonlyArray<string>, key: string, value: string): Array<string> => {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`^(?:export\\s+)?${escaped}\\s*=`)
  const encoded = encodeEnvValue(value) ?? value
  const exists = lines.some((line) => match.test(line.trim()))
  const next = lines.map((line) => (match.test(line.trim()) ? `${key}=${encoded}` : line))
  if (!exists) {
    const insertion =
      next.length > 0 && next[next.length - 1] === "" ? next.length - 1 : next.length
    next.splice(insertion, 0, `${key}=${encoded}`)
  }
  return next
}

const setEnvVarWhenMissing = (
  lines: ReadonlyArray<string>,
  key: string,
  value: string,
): Array<string> =>
  readEnvVar(lines.join("\n"), key) === undefined ? setEnvVar(lines, key, value) : [...lines]

const parsePort = (
  key: string,
  value: string,
  path: string,
): Effect.Effect<number, EnvironmentError> => {
  const port = Number(value)
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? Effect.succeed(port)
    : new EnvironmentError({
        operation: "allocate-port",
        path,
        reason: `${key} must be an integer in 1..65535, received ${JSON.stringify(value)}`,
      })
}

const atomicWrite = (file: string, content: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      const temp = yield* fs.makeTempFileScoped({
        directory: path.dirname(file),
        prefix: ".homestead-",
      })
      yield* fs.chmod(temp, 0o600)
      yield* fs.writeFileString(temp, content)
      yield* fs.rename(temp, file)
    }),
  ).pipe(Effect.mapError((cause) => failure("write", file, cause)))

const withGlobalLock = <A, E, R>(stateDirectory: string, use: Effect.Effect<A, E, R>) => {
  const lock = nodePath.join(stateDirectory, "environment.lock")
  const acquire = Effect.fn("homestead/environment-lock")(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs
      .makeDirectory(stateDirectory, { recursive: true })
      .pipe(Effect.mapError((cause) => failure("lock", lock, cause)))
    // This lock is intentionally never reclaimed. A PID-only stale-lock check
    // can unlink a fresh lock in a race; manual recovery is conservative.
    for (let attempt = 0; attempt < 200; attempt++) {
      const attempt = yield* Effect.exit(
        fs.writeFileString(lock, `${process.pid}\n`, { flag: "wx" }),
      )
      const acquired = Exit.isSuccess(attempt)
        ? true
        : yield* fs.exists(lock).pipe(
            Effect.mapError((cause) => failure("lock", lock, cause)),
            Effect.flatMap((exists) =>
              exists
                ? Effect.succeed(false)
                : new EnvironmentError({
                    operation: "lock",
                    path: lock,
                    reason: String(attempt.cause),
                  }),
            ),
          )
      if (acquired) return lock
      yield* Effect.sleep("25 millis")
    }
    return yield* new EnvironmentError({
      operation: "lock",
      path: lock,
      reason:
        "timed out waiting for another environment preparation; remove this lock only after confirming no preparation is running",
    })
  })
  return Effect.acquireUseRelease(
    acquire(),
    () => use,
    (file) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.remove(file).pipe(Effect.ignore)
      }),
  )
}

const readClaims = (
  file: string,
): Effect.Effect<ReadonlyArray<PortClaim>, EnvironmentError, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (
      !(yield* fs.exists(file).pipe(Effect.mapError((cause) => failure("exists", file, cause))))
    ) {
      return []
    }
    const content = yield* fs
      .readFileString(file)
      .pipe(Effect.mapError((cause) => failure("read", file, cause)))
    const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ClaimsSchema))(
      content,
    ).pipe(Effect.mapError((cause) => failure("decode", file, cause)))
    return decoded.claims
  })

const liveClaims = (claims: ReadonlyArray<PortClaim>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const live: Array<PortClaim> = []
    for (const claim of claims) {
      const envPath = path.join(claim.targetRoot, ".env")
      const exists = yield* fs
        .exists(envPath)
        .pipe(Effect.mapError((cause) => failure("exists", envPath, cause)))
      if (!exists) continue
      const content = yield* fs
        .readFileString(envPath)
        .pipe(Effect.mapError((cause) => failure("read", envPath, cause)))
      if (readEnvVar(content, claim.key) === String(claim.port)) live.push(claim)
    }
    return live
  })

const runSteps = (steps: ReadonlyArray<CommandStep>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    for (const step of steps) {
      const command = step.run[0]
      if (command === undefined) continue // guarded by config decoding
      const code = yield* spawner
        .exitCode(
          ChildProcess.make(command, step.run.slice(1), {
            cwd,
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
          }),
        )
        .pipe(Effect.mapError((cause) => failure("run-command", cwd, cause)))
      if (Number(code) !== 0) {
        return yield* new CommandFailed({ command: step.run.join(" "), exitCode: Number(code) })
      }
    }
  })

const portIsListening = (port: number) =>
  Effect.callback<boolean>((resume) => {
    const socket = new net.Socket()
    const settle = (listening: boolean) => {
      socket.destroy()
      resume(Effect.succeed(listening))
    }
    socket.setTimeout(100)
    socket.once("connect", () => settle(true))
    socket.once("timeout", () => settle(false))
    socket.once("error", () => settle(false))
    socket.connect(port, "127.0.0.1")
    return Effect.sync(() => socket.destroy())
  })

/**
 * Render a target `.env` and durably claim its configured ports. The one
 * host-wide lock remains held only through claims + atomic env write; setup
 * runs afterwards so a slow install never blocks other workspaces.
 */
export const prepareEnvironment = Effect.fn("homestead/prepare-environment")(function* (
  request: EnvironmentRequest,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const config =
    request.config === undefined
      ? yield* loadConfig(request.primaryRoot)
      : yield* decodeConfig(request.config, "provided config")
  const targetEnvPath = path.join(request.targetRoot, ".env")
  const stateDirectory = stateDirectoryFor(request)
  const claimsPath = path.join(stateDirectory, "environment-ports.json")

  const prepared = yield* withGlobalLock(
    stateDirectory,
    Effect.gen(function* () {
      const targetExists = yield* fs
        .exists(targetEnvPath)
        .pipe(Effect.mapError((cause) => failure("exists", targetEnvPath, cause)))
      const sourcePath = targetExists
        ? targetEnvPath
        : path.join(request.primaryRoot, config.env.source ?? ".env")
      const fallbackPath = path.join(request.targetRoot, config.env.fallback ?? ".env.example")
      const sourceExists = yield* fs
        .exists(sourcePath)
        .pipe(Effect.mapError((cause) => failure("exists", sourcePath, cause)))
      const fallbackExists = yield* fs
        .exists(fallbackPath)
        .pipe(Effect.mapError((cause) => failure("exists", fallbackPath, cause)))
      let sourceContent = ""
      if (sourceExists) {
        sourceContent = yield* fs
          .readFileString(sourcePath)
          .pipe(Effect.mapError((cause) => failure("read", sourcePath, cause)))
      } else if (fallbackExists) {
        sourceContent = yield* fs
          .readFileString(fallbackPath)
          .pipe(Effect.mapError((cause) => failure("read", fallbackPath, cause)))
      }

      const derive = config.env.derive
      const derived =
        derive === undefined
          ? {}
          : yield* Effect.try({
              try: () =>
                derive({
                  primaryRoot: request.primaryRoot,
                  targetRoot: request.targetRoot,
                  branch: request.branch,
                }),
              catch: (cause) => failure("derive-environment", targetEnvPath, cause),
            })
      if (
        !isRecord(derived) ||
        Object.entries(derived).some(
          ([key, value]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
            typeof value !== "string" ||
            value.includes("\n") ||
            value.includes("\r") ||
            encodeEnvValue(value) === undefined,
        )
      ) {
        return yield* new EnvironmentError({
          operation: "derive-environment",
          path: targetEnvPath,
          reason: "env.derive must return environment-safe string values",
        })
      }
      if (
        !targetExists &&
        !sourceExists &&
        !fallbackExists &&
        config.ports.length === 0 &&
        Object.keys(derived).length === 0
      ) {
        return { ports: {} } satisfies PreparedEnvironment
      }

      const priorClaims = yield* readClaims(claimsPath)
      const retainedClaims = (yield* liveClaims(priorClaims)).filter(
        (claim) => path.resolve(claim.targetRoot) !== path.resolve(request.targetRoot),
      )
      const used = new Map<number, PortClaim>()
      for (const claim of retainedClaims) used.set(claim.port, claim)
      const configuredKeys = new Set(config.ports.map((port) => port.key))
      for (const key of Object.keys(derived)) {
        if (configuredKeys.has(key)) {
          return yield* new EnvironmentError({
            operation: "derive-environment",
            path: targetEnvPath,
            reason: `env.derive must not override configured port ${key}`,
          })
        }
      }

      const ports: Record<string, number> = {}
      for (const spec of config.ports) {
        const existing = targetExists ? readEnvVar(sourceContent, spec.key) : undefined
        let port: number
        if (existing !== undefined) {
          port = yield* parsePort(spec.key, existing, targetEnvPath)
        } else {
          port = spec.base
          while (
            port <= 65535 &&
            (used.has(port) ||
              Object.values(ports).includes(port) ||
              (yield* portIsListening(port)))
          ) {
            port += 1
          }
          if (port > 65535) {
            return yield* new EnvironmentError({
              operation: "allocate-port",
              path: targetEnvPath,
              reason: `no free port for ${spec.key} at or above ${spec.base}`,
            })
          }
        }
        const owner = used.get(port)
        if (owner !== undefined) {
          return yield* new EnvironmentError({
            operation: "allocate-port",
            path: targetEnvPath,
            reason: `${spec.key}=${port} is already claimed by ${owner.targetRoot}`,
          })
        }
        if (Object.values(ports).includes(port)) {
          return yield* new EnvironmentError({
            operation: "allocate-port",
            path: targetEnvPath,
            reason: `${spec.key}=${port} duplicates another configured port`,
          })
        }
        ports[spec.key] = port
      }

      let lines = sourceContent.split("\n")
      for (const [key, value] of Object.entries(derived)) {
        lines = targetExists
          ? setEnvVarWhenMissing(lines, key, value)
          : setEnvVar(lines, key, value)
      }
      for (const [key, port] of Object.entries(ports)) {
        lines = targetExists
          ? setEnvVarWhenMissing(lines, key, String(port))
          : setEnvVar(lines, key, String(port))
      }
      const claims: ReadonlyArray<PortClaim> = [
        ...retainedClaims,
        ...Object.entries(ports).map(([key, port]) => ({
          targetRoot: request.targetRoot,
          key,
          port,
        })),
      ]
      const encoded = JSON.stringify({ version: 1, claims }) + "\n"
      // Persist the claim before the env. A crash in this small window is
      // recovered by liveClaims because the matching env value is absent.
      yield* atomicWrite(claimsPath, encoded)
      yield* atomicWrite(targetEnvPath, lines.join("\n"))
      return { ports } satisfies PreparedEnvironment
    }),
  )
  yield* runSteps(config.setup, request.targetRoot)
  return prepared
})

/** Teardown is explicit and best-effort policy is deliberately not hidden: a failing command fails. */
export const teardownEnvironment = Effect.fn("homestead/teardown-environment")(function* (
  request: EnvironmentRequest,
) {
  const config =
    request.config === undefined
      ? yield* loadConfig(request.primaryRoot)
      : yield* decodeConfig(request.config, "provided config")
  yield* runSteps(config.teardown, request.targetRoot)
})
