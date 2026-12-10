import { expect, test } from "bun:test"
import { Schema } from "effect"
import { ConflictingSelectors, InvalidSha } from "./domain.ts"
import { InvalidInvocation } from "./ScoutError.ts"

const cli = new URL("./cli.ts", import.meta.url).pathname

const scout = (...args: Array<string>) => {
  const result = Bun.spawnSync(["bun", cli, ...args])

  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const decodeStderr = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, stderr: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.toCodecJson(schema)))(stderr)

test.each([
  ["add", "https://github.com/effect-ts/effect"],
  ["remove", "effect-ts/effect"]
])("scout %s with a short commit sha prints InvalidSha on stderr only", (command, repository) => {
  const result = scout(command, repository, "--commit", "553c78f")

  expect(result.exitCode).toBe(2)
  expect(result.stdout).toBe("")
  expect(decodeStderr(InvalidSha, result.stderr)).toEqual(new InvalidSha({ sha: "553c78f" }))
  expect(JSON.parse(result.stderr).message).toBe("Can't select commit 553c78f. --commit needs the full 40-character sha.")
})

test("scout add with two selectors prints ConflictingSelectors on stderr only", () => {
  const result = scout("add", "https://github.com/effect-ts/effect", "--tag", "v1", "--branch", "main")

  expect(result.exitCode).toBe(2)
  expect(result.stdout).toBe("")
  expect(decodeStderr(ConflictingSelectors, result.stderr)).toEqual(new ConflictingSelectors({ selectors: ["branch", "tag"] }))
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
  expect(decodeStderr(InvalidInvocation, result.stderr).commandPath).toEqual(commandPath)
  expect(JSON.parse(result.stderr)).toMatchObject({
    message: expect.any(String),
    next: [{ command: `${commandPath.join(" ")} --help` }]
  })
})
