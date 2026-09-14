import { Data, Effect, FileSystem, Path, Predicate, Schema } from "effect"
import { pathToFileURL } from "node:url"

export interface PortConfig {
  readonly key: string
  readonly base: number
}

export interface CommandStep {
  readonly label: string
  readonly run: ReadonlyArray<string>
}

export interface EnvironmentContext {
  readonly primaryRoot: string
  readonly targetRoot: string
  readonly branch: string
}

export interface EnvironmentConfig {
  readonly source?: string | undefined
  readonly fallback?: string | undefined
  readonly derive?: ((context: EnvironmentContext) => Readonly<Record<string, string>>) | undefined
}

/** Trusted, local authoring configuration. It is validated before use, never persisted. */
export interface HomesteadConfig {
  readonly ports?: ReadonlyArray<PortConfig> | undefined
  readonly env?: EnvironmentConfig | undefined
  readonly setup?: ReadonlyArray<CommandStep> | undefined
  readonly teardown?: ReadonlyArray<CommandStep> | undefined
}

/** Normalized form returned from the trusted-config boundary. */
export interface ResolvedConfig {
  readonly ports: ReadonlyArray<PortConfig>
  readonly env: EnvironmentConfig
  readonly setup: ReadonlyArray<CommandStep>
  readonly teardown: ReadonlyArray<CommandStep>
}

export interface LoadConfigOptions {
  /** `null` disables the environment override, primarily useful for embedding and tests. */
  readonly globalConfigPath?: string | null | undefined
}

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly path: string
  readonly reason: string
}> {
  override get message() {
    return `${this.path}: ${this.reason}`
  }
}

const PortSchema = Schema.Struct({ key: Schema.String, base: Schema.Finite })
const CommandStepSchema = Schema.Struct({
  label: Schema.String,
  run: Schema.Array(Schema.String),
})
const EnvironmentSchema = Schema.Struct({
  source: Schema.optional(Schema.String),
  fallback: Schema.optional(Schema.String),
  // Functions are permitted only in this trusted local file. The environment
  // module persists their resulting strings, never the closure.
  derive: Schema.optional(Schema.Unknown),
})

export const ConfigSchema = Schema.Struct({
  ports: Schema.optional(Schema.Array(PortSchema)),
  env: Schema.optional(EnvironmentSchema),
  setup: Schema.optional(Schema.Array(CommandStepSchema)),
  teardown: Schema.optional(Schema.Array(CommandStepSchema)),
})

const DEFAULT_CONFIG: ResolvedConfig = { ports: [], env: {}, setup: [], teardown: [] }
const CONFIG_NAMES = ["homestead.config.ts", "homestead.config.js", "homestead.config.mjs"] as const
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value)

const isDerive = (value: unknown): value is NonNullable<EnvironmentConfig["derive"]> =>
  typeof value === "function"

const validRelativeFile = (value: string): boolean =>
  value.length > 0 && !value.startsWith("/") && !value.split(/[\\/]/).includes("..")

/** Validate one trusted source before it participates in global/local composition. */
const decodeConfigSource = (
  input: unknown,
  path: string,
): Effect.Effect<HomesteadConfig, ConfigError> =>
  Effect.gen(function* () {
    if (!isRecord(input)) {
      return yield* new ConfigError({ path, reason: "default export must be an object" })
    }
    const decoded = yield* Schema.decodeUnknownEffect(ConfigSchema)(input, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError((cause) => new ConfigError({ path, reason: String(cause) })))
    const ports = decoded.ports
    const seen = new Set<string>()
    for (const port of ports ?? []) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(port.key)) {
        return yield* new ConfigError({ path, reason: `invalid port key: ${port.key}` })
      }
      if (!Number.isInteger(port.base) || port.base < 1 || port.base > 65535) {
        return yield* new ConfigError({
          path,
          reason: `port ${port.key} base must be an integer in 1..65535`,
        })
      }
      if (seen.has(port.key)) {
        return yield* new ConfigError({ path, reason: `duplicate port key: ${port.key}` })
      }
      seen.add(port.key)
    }
    const env = decoded.env
    for (const file of [env?.source, env?.fallback]) {
      if (file !== undefined && !validRelativeFile(file)) {
        return yield* new ConfigError({
          path,
          reason: `environment file must be a relative path: ${file}`,
        })
      }
    }
    const derive = env?.derive
    if (derive !== undefined && !isDerive(derive)) {
      return yield* new ConfigError({ path, reason: "env.derive must be a function" })
    }
    for (const [kind, steps] of [
      ["setup", decoded.setup],
      ["teardown", decoded.teardown],
    ] as const) {
      for (const step of steps ?? []) {
        if (step.label.trim() === "" || step.run.length === 0 || step.run[0]?.trim() === "") {
          return yield* new ConfigError({
            path,
            reason: `${kind} steps need a label and non-empty argv`,
          })
        }
      }
    }

    return {
      ports,
      env:
        env === undefined
          ? undefined
          : {
              ...(env.source === undefined ? {} : { source: env.source }),
              ...(env.fallback === undefined ? {} : { fallback: env.fallback }),
              ...(isDerive(derive) ? { derive } : {}),
            },
      setup: decoded.setup,
      teardown: decoded.teardown,
    }
  })

const mergeConfigs = (
  global: HomesteadConfig | undefined,
  local: HomesteadConfig | undefined,
): HomesteadConfig => ({
  ports: local?.ports ?? global?.ports,
  env:
    global?.env === undefined && local?.env === undefined
      ? undefined
      : { ...global?.env, ...local?.env },
  setup: local?.setup ?? global?.setup,
  teardown: local?.teardown ?? global?.teardown,
})

const resolveConfig = (config: HomesteadConfig): ResolvedConfig => ({
  ports: config.ports ?? DEFAULT_CONFIG.ports,
  env: config.env ?? DEFAULT_CONFIG.env,
  setup: config.setup ?? DEFAULT_CONFIG.setup,
  teardown: config.teardown ?? DEFAULT_CONFIG.teardown,
})

/** Validate a direct config value and apply normal defaults. */
export const decodeConfig = (
  input: unknown,
  path: string,
): Effect.Effect<ResolvedConfig, ConfigError> =>
  decodeConfigSource(input, path).pipe(Effect.map(resolveConfig))

const importConfig = (file: string): Effect.Effect<HomesteadConfig, ConfigError> =>
  Effect.gen(function* () {
    const module = yield* Effect.tryPromise({
      try: () => import(pathToFileURL(file).href) as Promise<unknown>,
      catch: (cause) =>
        new ConfigError({ path: file, reason: `failed to import: ${String(cause)}` }),
    })
    if (!isRecord(module) || !("default" in module)) {
      return yield* new ConfigError({ path: file, reason: "module must have a default export" })
    }
    return yield* decodeConfigSource(module.default, file)
  })

/**
 * Load trusted provisioning policy. A global source runs only when its exact
 * path is explicitly supplied through HOMESTEAD_CONFIG (or the options override).
 */
export const loadConfig = (
  primaryRoot: string,
  options: LoadConfigOptions = {},
): Effect.Effect<ResolvedConfig, ConfigError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const requestedGlobal =
      options.globalConfigPath === undefined
        ? process.env.HOMESTEAD_CONFIG
        : options.globalConfigPath
    const global =
      requestedGlobal === undefined || requestedGlobal === null
        ? undefined
        : yield* Effect.gen(function* () {
            const file = path.resolve(requestedGlobal)
            const exists = yield* fs
              .exists(file)
              .pipe(
                Effect.mapError((cause) => new ConfigError({ path: file, reason: String(cause) })),
              )
            if (!exists) {
              return yield* new ConfigError({
                path: file,
                reason: "explicit global config file was not found",
              })
            }
            return yield* importConfig(file)
          })

    let local: HomesteadConfig | undefined
    for (const name of CONFIG_NAMES) {
      const file = path.join(primaryRoot, name)
      if (
        !(yield* fs
          .exists(file)
          .pipe(Effect.mapError((cause) => new ConfigError({ path: file, reason: String(cause) }))))
      ) {
        continue
      }
      local = yield* importConfig(file)
      break
    }
    return resolveConfig(mergeConfigs(global, local))
  })
