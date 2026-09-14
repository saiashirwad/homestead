# Homestead

Homestead provides composable Effect operations for prepared worktrees in Herdr.
Herdr owns terminal and agent lifecycles. Reuse `@herdr/sdk` for its protocol.

## Code

- Keep workflow functions linear and named with `Effect.fn`.
- Introduce services for capabilities with an actual replaceable dependency.
- Decode config, persisted data, and external responses at their boundary.
- Carry specific errors through Effect; preserve causes and meaningful failure states.
- Provide concrete dependencies at the composition root. Share one SDK graph.
- Use scopes for temporary resources. Cancellation never implies deleting user work.
- Use plain interfaces and values internally; add schemas where data is decoded.
- Prefer explicit domain operations over generic managers, registries, and workflow engines.

## Changes

- Preserve branches and dirty worktrees. Teardown failures must remain visible.
- Test behavior at real filesystem/process boundaries and use isolated Herdr sessions for live tests.
- Keep CLI and programmatic behavior consistent.
- Run `bun run check`; validate the binary when changing packaging or runtime composition.
- Do not expand into PR automation until the core and its public API are correct.
