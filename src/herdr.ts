import { HerdrSdk, type Worktree } from "@herdr/sdk"
import { Context, Data, Effect, Layer, Option } from "effect"

export interface HerdrWorkspace {
  readonly id: string
  readonly path: string
  readonly branch: string
  readonly isMain: boolean
}

export class HerdrError extends Data.TaggedError("HerdrError")<{
  readonly operation: "list" | "create" | "remove"
  readonly message: string
  readonly cause: unknown
}> {}

export interface HerdrApi {
  readonly list: (repoRoot: string) => Effect.Effect<ReadonlyArray<HerdrWorkspace>, HerdrError>
  readonly create: (
    repoRoot: string,
    input: { readonly branch: string; readonly base?: string | undefined },
  ) => Effect.Effect<HerdrWorkspace, HerdrError>
  readonly remove: (workspaceId: string) => Effect.Effect<void, HerdrError>
}

export class Herdr extends Context.Service<Herdr, HerdrApi>()("homestead/herdr/Herdr") {}

const failure = (operation: HerdrError["operation"], cause: unknown) =>
  new HerdrError({
    operation,
    message: `Herdr ${operation} failed. Inspect the Herdr session before retrying.`,
    cause,
  })

const absolutePath = (
  herdr: HerdrSdk["Service"],
  repoRoot: string,
  operation: HerdrError["operation"],
) =>
  Effect.try({
    try: () => herdr.ids.absolutePath(repoRoot),
    catch: (cause) => failure(operation, cause),
  })

const workspaceFromWorktree = (
  worktree: Worktree,
  workspaceId: string,
  operation: HerdrError["operation"],
): Effect.Effect<HerdrWorkspace, HerdrError> =>
  !worktree.isLinkedWorktree || worktree.isDetached || Option.isNone(worktree.branch)
    ? Effect.fail(failure(operation, new Error("Herdr returned a non-open linked branch")))
    : Effect.succeed({
        id: workspaceId,
        path: worktree.path,
        branch: worktree.branch.value,
        isMain: false,
      })

export const makeHerdr = Effect.gen(function* () {
  const sdk = yield* HerdrSdk

  return Herdr.of({
    list: (repoRoot) =>
      Effect.gen(function* () {
        const cwd = yield* absolutePath(sdk, repoRoot, "list")
        const result = yield* sdk.worktrees
          .list({ cwd, trustRepository: true })
          .pipe(Effect.mapError((cause) => failure("list", cause)))

        return result.worktrees.flatMap((worktree) =>
          worktree.isLinkedWorktree &&
          !worktree.isDetached &&
          Option.isSome(worktree.openWorkspaceId) &&
          Option.isSome(worktree.branch)
            ? [
                {
                  id: worktree.openWorkspaceId.value,
                  path: worktree.path,
                  branch: worktree.branch.value,
                  isMain: false,
                },
              ]
            : [],
        )
      }),
    create: (repoRoot, input) =>
      Effect.gen(function* () {
        const cwd = yield* absolutePath(sdk, repoRoot, "create")
        const result = yield* sdk.worktrees
          .create({
            cwd,
            branch: input.branch,
            ...(input.base === undefined ? {} : { base: input.base }),
            focus: false,
            trustRepository: true,
          })
          .pipe(Effect.mapError((cause) => failure("create", cause)))

        return yield* workspaceFromWorktree(result.worktree, result.workspace.id, "create")
      }),
    remove: (workspaceId) =>
      Effect.gen(function* () {
        const id = yield* Effect.try({
          try: () => sdk.ids.workspace(workspaceId),
          catch: (cause) => failure("remove", cause),
        })
        yield* sdk.worktrees
          .remove(id, { force: false, trustRepository: true })
          .pipe(Effect.mapError((cause) => failure("remove", cause)))
      }),
  })
})

export const herdrLayerWithoutDependencies = Layer.effect(Herdr, makeHerdr)
