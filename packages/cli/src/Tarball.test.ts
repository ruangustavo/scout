import { BunServices } from "@effect/platform-bun"
import { afterEach, expect, test } from "bun:test"
import { Effect, Layer, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Sha } from "./domain.ts"
import { extract } from "./Tarball.ts"
import { makeTarball } from "./TarballFixture.ts"

const sha = Schema.decodeUnknownSync(Sha)("289a53f7b1fc40049219c6e69022db2fb859c356")
const directories: Array<string> = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const makeDirectory = () => {
  const directory = mkdtempSync(join(tmpdir(), "scout-tarball-"))
  directories.push(directory)

  return directory
}

const chunked = (bytes: Uint8Array, size: number) =>
  Stream.fromIterable(Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size)))

const withoutTar = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    return ChildProcessSpawner.make(() => spawner.spawn(ChildProcess.make("scout-test-missing-tar")))
  })
).pipe(Layer.provide(BunServices.layer))

const spawners = [["tar", BunServices.layer], ["no tar", withoutTar]] as const

for (const [name, spawner] of spawners) {
  const run = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
    Effect.runPromise(effect.pipe(Effect.provide(spawner)))

  test(`${name}: extracts the archive and reads its commit from the pax header`, async () => {
    const directory = makeDirectory()
    const bytes = makeTarball(sha, { "acme-widget-289a53f/README.md": "hello from widget" })

    expect(await run(extract(chunked(bytes, 7), directory))).toBe(sha)
    expect(await Bun.file(join(directory, "acme-widget-289a53f/README.md")).text()).toBe("hello from widget")
  })

  test(`${name}: fails with RemoteUnavailable when the archive has no commit`, async () => {
    const bytes = makeTarball("z".repeat(40), { "acme-widget/README.md": "hello" })
    const error = await run(Effect.flip(extract(Stream.make(bytes), makeDirectory())))

    expect(error._tag).toBe("RemoteUnavailable")
  })

  test(`${name}: fails with WriteFailed when the archive is corrupt`, async () => {
    const error = await run(Effect.flip(extract(Stream.make(new Uint8Array([1, 2, 3])), makeDirectory())))

    expect(error._tag).toBe("WriteFailed")
  })
}

test("lets a failing download through instead of a tar error", async () => {
  const bytes = makeTarball(sha, { "acme-widget/README.md": "hello" })
  const download = Stream.concat(Stream.make(bytes.subarray(0, 10)), Stream.fail("connection reset" as const))
  const error = await Effect.runPromise(Effect.flip(extract(download, makeDirectory())).pipe(Effect.provide(BunServices.layer)))

  expect(error).toBe("connection reset")
})
