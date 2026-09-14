# homestead

Prepare isolated development environments in [Herdr](https://herdr.dev), and compose your own workflows with Effect.

Herdr owns worktrees, terminals, agents, and session state. Homestead adds repository configuration, isolated ports, environment derivation, and setup/teardown. Its CLI and library use the same operations.

## Run locally

Requires Bun 1.3.14+, Git, and a running Herdr 0.9.0 server (protocol 22).

```sh
bun install
bun run homestead init
bun run homestead create feature-a --from main
bun run homestead ls
bun run homestead inspect feature-a
bun run homestead prepare feature-a
bun run homestead rm feature-a
```

`--repo /path/to/repo` selects a repository. The library accepts explicit repository paths. Herdr's SDK selects the socket from `HERDR_SOCKET_PATH`, `HERDR_SESSION`, or its default; use `homesteadLayerFromOptions({ socketPath })` for an explicit connection shared by Homestead and SDK operations.

`create` prepares a new worktree. If setup fails, its checkout and branch remain available; fix the cause and run `prepare` to retry. Setup steps should tolerate reruns. `prepare` also works on an existing branch-backed worktree opened in Herdr. `ls` and `inspect` describe currently open linked Herdr worktrees.

`rm` refuses uncommitted changes before teardown, stops on teardown failure, and never deletes branches. Herdr checks for dirty files again when removing the checkout. Teardown commands may have partial effects when they fail; make them safe to retry. Closing a Herdr workspace directly does not run Homestead teardown.

## Repository configuration

`homestead.config.ts` is trusted code, loaded from the primary checkout even when operating on a linked worktree. Unsupported configuration keys fail validation.

Personal defaults are opt-in: set `HOMESTEAD_CONFIG` to a trusted config file. Homestead validates both files, then applies the repository's values over the personal defaults. Arrays (`ports`, `setup`, `teardown`) replace rather than concatenate; `[]` clears inherited steps. `env` merges by field. A missing explicitly selected personal file is an error. There is no implicit search that executes files from your home directory. For embedding, `loadConfig(root, { globalConfigPath: null })` disables personal defaults.

```ts
import type { HomesteadConfig } from "homestead"

export default {
  ports: [{ key: "PORT", base: 3000 }],
  env: {
    source: ".env",
    fallback: ".env.example",
    derive: ({ branch }) => ({ DATABASE_NAME: branch.replace(/\W/g, "_") }),
  },
  setup: [{ label: "install", run: ["bun", "install"] }],
  teardown: [],
} satisfies HomesteadConfig
```

When there are source values or generated settings, each worktree receives its own `.env`. The defaults copy the primary checkout's `.env`, falling back to the target's `.env.example`. Existing target values are preserved. Port assignments are coordinated across Homestead projects on the host, and fresh assignments check for live listeners. External programs can still claim a port after preparation; this is allocation, not network isolation. Keep `.env` gitignored (`init` adds this entry). Environment values are never printed by Homestead.

Port claims live in `HOMESTEAD_STATE_DIR` or `~/.homestead/state`. A hard process crash can leave `environment.lock`; remove it only after confirming no preparation is running. Homestead never steals a potentially active lock.

Commands are argv arrays, executed in the target checkout with inherited terminal output. Use an explicit shell command when needed. Programs should load their own `.env`; Homestead does not inject it into the calling shell. Start shared services through setup commands.

## Compose Effect workflows

```ts
import { Effect } from "effect"
import { createWorkspace, HerdrSdk, homesteadLayer } from "homestead"

const program = Effect.gen(function* () {
  const workspace = yield* createWorkspace({
    repository: process.cwd(),
    branch: "feature-a",
    base: "main",
  })
  const herdr = yield* HerdrSdk
  yield* herdr.notifications.show({
    title: "Environment prepared",
    body: workspace.branch,
  })
  return workspace
})

await Effect.runPromise(program.pipe(Effect.provide(homesteadLayer)))
```

Public operations: `createWorkspace`, `listWorkspaces`, `getWorkspace`, `prepareWorkspace`, `removeWorkspace`, `prepareEnvironment`, `teardownEnvironment`, `repositoryRoot`, and `initRepository`. The lower-level environment operations let you provision worktrees created directly through the SDK. `HerdrSdk` exposes agents, panes, worktrees, events, and notifications for custom workflows; Homestead does not duplicate that API.

Failures retain their typed Effect error channels. Preparation and teardown failures do not silently succeed. A failed or timed-out Herdr request may already have taken effect: inspect before retrying a mutation. Cancelling an operation stops local work; it does not delete its worktree or retract a Herdr request.

## Prepare an agent task

Pass an executable agent wrapper, not a provider string:

```ts
import { Effect } from "effect"
import { ClaudeCode, commandCheck, prepareTask } from "homestead"

const prepare = (repository: string) =>
  Effect.gen(function* () {
    const task = yield* prepareTask({
      repository,
      branch: "fix/login",
      objective: "Fix the login regression",
      agent: ClaudeCode,
      checks: [commandCheck("tests", ["bun", "test"])],
    })
    yield* task.session.focus()
    return task
  })
```

Provide the program with `homesteadLayer`; [examples/prepare-task.ts](./examples/prepare-task.ts) is runnable. `ClaudeCode` and `Codex` are values implementing `Agent<E, R>`. You can decorate either value or implement that interface yourself, retaining your own Effect error and dependency types. `makeHerdrAgent` adapts additional agent kinds supported by your Herdr installation. Homestead doesn't embed another Claude Code or Codex runtime. For a later, explicitly requested follow-up, call `task.session.prompt({ text, timeoutMs })` on the returned session or interact directly in its Herdr pane.

The operation prepares a checkout, launches the wrapper in a fresh Herdr tab, submits one objective with a bounded wait, and runs checks only after a submitted turn settles. It returns the same session plus a concise brief and a private JSON review record under the repository's common Git directory (`homestead/reviews`). Records survive worktree removal and include check commands, exit codes, timestamps, observed Git state, and the pane reference; they do not dirty the checkout. Command output goes to the terminal, not the review record. Nonzero checks produce `checks-failed`, not an exception. A skipped prompt, blocked agent, or local wait timeout produces `needs-attention` and skips checks. Timeouts record submission as unknown (`null`), since the prompt may already have reached Herdr. `ready` means configured checks passed, not proof that the objective is correct; no configured checks produces `unverified`.

There is no background automation after the call returns. A timed-out or externally controlled agent may still be working: `needs-attention` is not a promise of exclusive human ownership. Inspect the agent in Herdr before editing or sending another prompt. Transport, configuration, and process-launch failures retain their typed error channels; the checkout is preserved, but these failures may occur before a review record is written. SDK server/request deadlines are also errors, distinct from the local wait deadline. Reviews are snapshots, not certificates for later edits or follow-up turns. There is no automatic prompt retry, push, or merge.

Custom agent wrappers and check definitions can be **named exports** from personal or repository config modules. Import them directly into a workflow; the default export remains strictly validated provisioning config. For example, `export const reviewer = ClaudeCode` is valid alongside `export default { setup: [] }`. Named exports are ordinary TypeScript, not names resolved by a registry or automatically merged by the config loader.

## Development

```sh
bun run check
bun run build:bin
```

`bun run test:live` starts an isolated named Herdr session and exercises real worktree creation, setup failure, and removal. It requires Herdr, Git, and `expect` (tested on macOS). Set `HOMESTEAD_TEST_BINARY` to an absolute compiled binary path to exercise that CLI instead of the source entrypoint.

The SDK is built from Dillon Mulroy's pinned source with its Effect dependencies aligned to this project. It is currently unpublished upstream; the local tarball, license, provenance, and rebuild command live in [vendor](./vendor/herdr-sdk-0.9.0-77abbf8-rc109.provenance.md).

The previous Homestead daemon/RPC, generic file and command services, provider framework, and Worktree/Workspace compatibility APIs have been removed. There is no task queue, PR policy engine, auto-merge, or agent loop in this core.

The next layer can give humans and agents shared task discovery, explicit ownership and takeover, and a supervisor that inspects agents and queued work. Auto can reuse preparation and verification before an explicitly configured finish action. Durable task scheduling, exclusive ownership, cross-process session reattachment, and Auto are not implemented yet.
