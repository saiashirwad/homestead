import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const roots: string[] = []
const cli = join(import.meta.dir, "../src/cli.ts")
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), "homestead-cli-"))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const run = async (...args: string[]) => {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    env: { ...process.env, HERDR_SOCKET_PATH: "/tmp/homestead-no-server-for-cli-tests.sock" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

test("help works without a Herdr connection", async () => {
  const result = await run("--help")
  expect(result.code).toBe(0)
  expect(result.stdout).toContain("prepare")
})

test("init preserves user config and unrelated ignore entries, and is repeatable offline", async () => {
  const root = fixture()
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root })
  const config = "export default { setup: [] }\n"
  writeFileSync(join(root, "homestead.config.ts"), config)
  writeFileSync(join(root, ".gitignore"), "# personal\n.cache")
  expect((await run("init", "--repo", root)).code).toBe(0)
  expect((await run("init", "--repo", root)).code).toBe(0)
  expect(readFileSync(join(root, "homestead.config.ts"), "utf8")).toBe(config)
  expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe("# personal\n.cache\n.env\n")
})

test("repository failures produce a nonzero process exit", async () => {
  const result = await run("ls", "--repo", fixture())
  expect(result.code).not.toBe(0)
  expect(result.stdout + result.stderr).toContain("GitError")
})
