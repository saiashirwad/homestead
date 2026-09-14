#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/unstable/cli"
import pkg from "../package.json" with { type: "json" }
import { initRepository } from "./init.ts"
import { homesteadLayer } from "./runtime.ts"
import {
  createWorkspace,
  getWorkspace,
  listWorkspaces,
  prepareWorkspace,
  removeWorkspace,
} from "./workflows.ts"

const repository = Flag.string("repo").pipe(
  Flag.withDefault(process.cwd()),
  Flag.withDescription("Repository directory"),
)
const name = Argument.string("workspace")
const print = (value: object) => Console.log(JSON.stringify(value, null, 2))

const create = Command.make(
  "create",
  {
    repository,
    branch: Argument.string("branch"),
    base: Flag.optional(Flag.string("from")),
  },
  ({ repository, branch, base }) =>
    createWorkspace({
      repository,
      branch,
      base: Option.getOrUndefined(base),
    }).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("Create and prepare a Herdr worktree; retain it if setup fails"))

const prepare = Command.make("prepare", { repository, name }, ({ repository, name }) =>
  prepareWorkspace(repository, name).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("Prepare an existing Herdr worktree or retry failed setup"))

const list = Command.make("ls", { repository }, ({ repository }) =>
  listWorkspaces(repository).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("List Herdr worktrees for this repository"))

const inspect = Command.make("inspect", { repository, name }, ({ repository, name }) =>
  getWorkspace(repository, name).pipe(Effect.flatMap(print)),
).pipe(Command.withDescription("Inspect a worktree by workspace ID or branch"))

const remove = Command.make("rm", { repository, name }, ({ repository, name }) =>
  removeWorkspace(repository, name).pipe(
    Effect.flatMap((workspace) =>
      Console.log(`Removed ${workspace.path}; retained branch ${workspace.branch}`),
    ),
  ),
).pipe(Command.withDescription("Run teardown and remove a clean worktree; always keep its branch"))

const init = Command.make("init", { repository }, ({ repository }) =>
  initRepository(repository).pipe(Effect.flatMap((path) => Console.log(path))),
).pipe(Command.withDescription("Write a starter config without replacing an existing one"))

const command = Command.make("homestead").pipe(
  Command.withDescription("Prepared worktrees and composable Effect workflows in Herdr"),
  Command.withSubcommands([init, create, prepare, list, inspect, remove]),
)

BunRuntime.runMain(
  Command.run(command, { version: pkg.version }).pipe(Effect.provide(homesteadLayer)),
)
