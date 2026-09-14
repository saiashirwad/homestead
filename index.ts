export {
  ConfigError,
  loadConfig,
  type HomesteadConfig,
  type EnvironmentContext,
  type LoadConfigOptions,
} from "./src/config.ts"
export {
  prepareEnvironment,
  teardownEnvironment,
  EnvironmentError,
  CommandFailed,
  type EnvironmentRequest,
  type PreparedEnvironment,
} from "./src/environment.ts"
export {
  Herdr,
  HerdrError,
  herdrLayerWithoutDependencies,
  type HerdrApi,
  type HerdrWorkspace,
} from "./src/herdr.ts"
export { homesteadLayer, homesteadLayerFromOptions } from "./src/runtime.ts"
export { GitError, repositoryRoot } from "./src/repository.ts"
export { initRepository } from "./src/init.ts"
export {
  createWorkspace,
  prepareWorkspace,
  getWorkspace,
  listWorkspaces,
  removeWorkspace,
  WorkspaceNotFound,
  WorkspaceDirty,
  type CreateWorkspace,
} from "./src/workflows.ts"
export { HerdrSdk, herdrSdkLayer, herdrSdkLayerFromOptions } from "@herdr/sdk"
export {
  ClaudeCode,
  Codex,
  makeHerdrAgent,
  type Agent,
  type AgentSession,
  type AgentReference,
  type AgentObservation,
  type AgentPromptResult,
  type HerdrAgentOptions,
} from "./src/agent.ts"
export {
  prepareTask,
  commandCheck,
  type PrepareTask,
  type Check,
  type CheckResult,
  type CheckRecord,
} from "./src/task.ts"
