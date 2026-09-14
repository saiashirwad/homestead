import { Data, Effect } from "effect"
import { loadConfig } from "./config.ts"
import { prepareEnvironment, teardownEnvironment } from "./environment.ts"
import { Herdr } from "./herdr.ts"
import { git, repositoryRoot } from "./repository.ts"

export class WorkspaceNotFound extends Data.TaggedError("WorkspaceNotFound")<{
  readonly repository: string
  readonly name: string
}> {
  override get message() {
    return `No linked Herdr worktree named ${this.name} in ${this.repository}`
  }
}

export class WorkspaceDirty extends Data.TaggedError("WorkspaceDirty")<{
  readonly path: string
}> {
  override get message() {
    return `Worktree has uncommitted files; preserved ${this.path}`
  }
}

export interface CreateWorkspace {
  readonly repository: string
  readonly branch: string
  readonly base?: string
}

/** Preparation failure leaves the checkout available for inspection and a subsequent prepare call. */
export const createWorkspace = Effect.fn("Homestead.createWorkspace")(function* (
  input: CreateWorkspace,
) {
  const herdr = yield* Herdr
  const primaryRoot = yield* repositoryRoot(input.repository)
  yield* git(primaryRoot, ["check-ref-format", "--branch", input.branch])
  const config = yield* loadConfig(primaryRoot)
  const workspace = yield* herdr.create(primaryRoot, { branch: input.branch, base: input.base })
  const environment = yield* prepareEnvironment({
    primaryRoot,
    targetRoot: workspace.path,
    branch: workspace.branch,
    config,
  })
  return { ...workspace, ...environment }
})

export const listWorkspaces = Effect.fn("Homestead.listWorkspaces")(function* (repository: string) {
  const herdr = yield* Herdr
  return yield* herdr.list(yield* repositoryRoot(repository))
})

/** Names are exact Herdr workspace IDs or exact branch names, scoped to the requested repository. */
export const getWorkspace = Effect.fn("Homestead.getWorkspace")(function* (
  repository: string,
  name: string,
) {
  const workspaces = yield* listWorkspaces(repository)
  const workspace = workspaces.find(
    (entry) => !entry.isMain && (entry.id === name || entry.branch === name),
  )
  if (!workspace) return yield* new WorkspaceNotFound({ repository, name })
  return workspace
})

export const prepareWorkspace = Effect.fn("Homestead.prepareWorkspace")(function* (
  repository: string,
  name: string,
) {
  const primaryRoot = yield* repositoryRoot(repository)
  const workspace = yield* getWorkspace(primaryRoot, name)
  const environment = yield* prepareEnvironment({
    primaryRoot,
    targetRoot: workspace.path,
    branch: workspace.branch,
  })
  return { ...workspace, ...environment }
})

/** Refuse dirty checkouts before teardown. Herdr checks again on removal. Branches are always retained. */
export const removeWorkspace = Effect.fn("Homestead.removeWorkspace")(function* (
  repository: string,
  name: string,
) {
  const herdr = yield* Herdr
  const primaryRoot = yield* repositoryRoot(repository)
  const workspace = yield* getWorkspace(primaryRoot, name)
  const status = yield* git(workspace.path, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ])
  if (status.length > 0) return yield* new WorkspaceDirty({ path: workspace.path })
  yield* teardownEnvironment({ primaryRoot, targetRoot: workspace.path, branch: workspace.branch })
  yield* herdr.remove(workspace.id)
  return workspace
})
