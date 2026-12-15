import { Effect, Option, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { constants, gunzipSync } from "node:zlib"
import { Sha } from "./domain.ts"
import { WriteFailed, writeFailed } from "./FileErrors.ts"
import { RemoteUnavailable } from "./GitHub.ts"

const tarBlock = 512
const headerBytes = 8 * tarBlock
const paxComment = /^\d+ comment=(\S+)$/m

const commitOf = (header: Uint8Array) =>
  Effect.try(() => gunzipSync(header, { finishFlush: constants.Z_SYNC_FLUSH })).pipe(
    Effect.map((tar) => new TextDecoder("latin1").decode(tar.subarray(tarBlock, 2 * tarBlock))),
    Effect.flatMap((pax) => Schema.decodeUnknownEffect(Sha)(paxComment.exec(pax)?.[1])),
    Effect.mapError((cause) => new RemoteUnavailable({ cause }))
  )

const extractBuffered = Effect.fnUntraced(function* <E>(archive: Stream.Stream<Uint8Array, E>, directory: string) {
  const bytes = yield* Stream.mkUint8Array(archive)

  yield* Effect.tryPromise({
    try: () => new Bun.Archive(bytes).extract(directory),
    catch: writeFailed(directory)
  })

  return yield* commitOf(bytes.subarray(0, headerBytes))
})

export const extract = Effect.fnUntraced(function* <E>(archive: Stream.Stream<Uint8Array, E>, directory: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const tar = yield* spawner.spawn(ChildProcess.make("tar", ["-xzf", "-", "-C", directory], { stdout: "ignore" })).pipe(
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    Effect.mapError(writeFailed(directory))
  )

  if (Option.isNone(tar)) return yield* extractBuffered(archive, directory)

  const header: Array<Uint8Array> = []
  let headerLength = 0

  const keepHeader = (chunk: Uint8Array) =>
    Effect.sync(() => {
      if (headerLength >= headerBytes) return

      header.push(chunk)
      headerLength += chunk.length
    })

  const [, exitCode, stderr] = yield* Effect.all([
    archive.pipe(
      Stream.tap(keepHeader),
      Stream.run(tar.value.stdin)
    ),
    tar.value.exitCode,
    tar.value.stderr.pipe(Stream.decodeText(), Stream.mkString)
  ], { concurrency: "unbounded" }).pipe(
    Effect.catchTag("PlatformError", (error) => Effect.fail(new WriteFailed({ path: directory, cause: error })))
  )

  if (exitCode !== 0) return yield* new WriteFailed({ path: directory, cause: stderr })

  return yield* commitOf(new Uint8Array(Bun.concatArrayBuffers(header)).subarray(0, headerBytes))
}, Effect.scoped)
