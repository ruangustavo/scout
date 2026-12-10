import { afterAll, expect, test } from "bun:test"
import { Schema } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConflictingSelectors, InvalidSha } from "./domain.ts"
import { InvalidInvocation } from "./ScoutError.ts"
import { RemoveResult } from "./SnapshotCache.ts"

const cli = new URL("./cli.ts", import.meta.url).pathname

const home = mkdtempSync(join(tmpdir(), "scout-cli-"))

afterAll(() => rmSync(home, { recursive: true, force: true }))

const scout = (...args: Array<string>) => {
  const result = Bun.spawnSync(["bun", cli, ...args], { env: { ...process.env, SCOUT_HOME: home } })

  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, output: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.toCodecJson(schema)))(output)

test.each([
  ["add", "https://github.com/effect-ts/effect"],
  ["remove", "effect-ts/effect"]
])("scout %s with a short commit sha prints InvalidSha on stderr only", (command, repository) => {
  const result = scout(command, repository, "--commit", "553c78f")

  expect(result.exitCode).toBe(2)
  expect(result.stdout).toBe("")
  expect(decodeJson(InvalidSha, result.stderr)).toEqual(new InvalidSha({ sha: "553c78f" }))
  expect(JSON.parse(result.stderr).message).toBe("Can't select commit 553c78f. --commit needs the full 40-character sha.")
})

test("scout add with two selectors prints ConflictingSelectors on stderr only", () => {
  const result = scout("add", "https://github.com/effect-ts/effect", "--tag", "v1", "--branch", "main")

  expect(result.exitCode).toBe(2)
  expect(result.stdout).toBe("")
  expect(decodeJson(ConflictingSelectors, result.stderr)).toEqual(new ConflictingSelectors({ selectors: ["branch", "tag"] }))
  expect(JSON.parse(result.stderr).message).toBe("Can't use --branch with --tag. Pass at most one of --branch, --tag, or --commit.")
})

test.each([
  ["an unknown option", ["add", "https://github.com/effect-ts/effect", "--brnach", "main"], ["scout", "add"]],
  ["an invalid argument", ["add", "not-a-url"], ["scout", "add"]],
  ["an unknown command", ["frobnicate"], ["scout"]]
])("an invocation with %s prints InvalidInvocation on stderr only and exits 2", (_, args, commandPath) => {
  const result = scout(...args)

  expect(result.exitCode).toBe(2)
  expect(result.stdout).toBe("")
  expect(result.stderr.trimEnd().split("\n")).toHaveLength(1)
  expect(decodeJson(InvalidInvocation, result.stderr).commandPath).toEqual(commandPath)
  expect(JSON.parse(result.stderr)).toMatchObject({
    message: expect.any(String),
    next: [{ command: `${commandPath.join(" ")} --help` }]
  })
})

test("scout list keys the snapshots by noun", () => {
  const result = scout("list")

  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual({ snapshots: [] })
})

test("scout remove of a repository that is not cached reports Unchanged", () => {
  const result = scout("remove", "acme/widget")

  expect(result.exitCode).toBe(0)
  expect(decodeJson(RemoveResult, result.stdout)).toEqual(RemoveResult.cases.Unchanged.make({}))
})

test.each([
  [["help"], ["--help"]],
  [["help", "add"], ["add", "--help"]],
  [["help", "skill", "install"], ["skill", "install", "--help"]]
])("scout %p prints the same help as scout %p", (helpArgs, flagArgs) => {
  const result = scout(...helpArgs)

  expect(result.exitCode).toBe(0)
  expect(result.stderr).toBe("")
  expect(result.stdout).toBe(scout(...flagArgs).stdout)
})
