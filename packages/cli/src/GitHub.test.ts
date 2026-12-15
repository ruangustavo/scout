import { expect, test } from "bun:test"
import { DateTime, Effect, Layer, Option, Predicate, Schema, Stream } from "effect"
import { HttpClient, HttpClientResponse, HttpStatus } from "effect/http"
import { Selection, Sha, type Repository } from "./domain.ts"
import { GitHub } from "./GitHub.ts"

const repository: Repository = { owner: "acme", name: "widget" }
const sha = Schema.decodeUnknownSync(Sha)("289a53f7b1fc40049219c6e69022db2fb859c356")
const newerSha = Schema.decodeUnknownSync(Sha)("1b807a063982a2463017d055ef6fc36240222217")

const respondWith = (status: HttpStatus.Literal, body: string | Uint8Array<ArrayBuffer> | null, headers: Record<string, string> = {}) => {
  const urls: Array<string> = []

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        urls.push(request.url)

        return HttpClientResponse.fromWeb(request, new Response(body, { status: HttpStatus.fromLiteral(status), headers }))
      })
    )
  )

  return { urls, layer }
}

const respondInSequence = (responses: ReadonlyArray<Response>) => {
  const urls: Array<string> = []

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const response = responses[urls.length] ?? new Response(null, { status: 500 })

        urls.push(request.url)

        return HttpClientResponse.fromWeb(request, response)
      })
    )
  )

  return { urls, layer }
}

const run = <A, E>(http: Layer.Layer<HttpClient.HttpClient>, use: (github: GitHub["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* use(yield* GitHub)
    }).pipe(Effect.provide(GitHub.layer.pipe(Layer.provide(http))))
  )

const codeload = "https://codeload.github.com/Acme/widget/legacy.tar.gz"

test("locates the archive of the default branch", async () => {
  const http = respondWith("Found", null, { location: `${codeload}/refs/heads/release%2F2` })
  const archive = await run(http.layer, (github) => github.locate(repository, Option.none()))

  expect(archive).toEqual({
    repository,
    selection: Selection.cases.Branch.make({ name: "release/2" }),
    url: `${codeload}/refs/heads/release%2F2`
  })
  expect(http.urls).toEqual(["https://api.github.com/repos/acme/widget/tarball"])
})

test("locates the archive of a selected ref", async () => {
  const http = respondWith("Found", null, { location: `${codeload}/refs/tags/v1` })
  const selection = Selection.cases.Tag.make({ name: "v1" })
  const archive = await run(http.layer, (github) => github.locate(repository, Option.some(selection)))

  expect(archive.selection).toEqual(selection)
  expect(http.urls).toEqual(["https://api.github.com/repos/acme/widget/tarball/refs%2Ftags%2Fv1"])
})

test("reads the default branch over the git protocol", async () => {
  const http = respondWith("OK", `0058${sha} HEAD symref-target:refs/heads/release/2\n0000`)
  const branch = await run(http.layer, (github) => github.defaultBranch(repository))

  expect(branch).toEqual(Selection.cases.Branch.make({ name: "release/2" }))
  expect(http.urls).toEqual(["https://github.com/acme/widget.git/git-upload-pack"])
})

test("falls back to the API for the default branch when the git protocol refuses", async () => {
  const http = respondInSequence([
    new Response("Repository not found.", { status: 401 }),
    new Response(null, { status: 302, headers: { location: `${codeload}/refs/heads/trunk` } })
  ])

  const branch = await run(http.layer, (github) => github.defaultBranch(repository))

  expect(branch).toEqual(Selection.cases.Branch.make({ name: "trunk" }))
  expect(http.urls).toEqual(["https://github.com/acme/widget.git/git-upload-pack", "https://api.github.com/repos/acme/widget/tarball"])
})

test("follows a moved repository to its archive", async () => {
  const location = `${codeload}/refs/heads/main`

  const http = respondInSequence([
    new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/42/tarball" } }),
    new Response(null, { status: 302, headers: { location } })
  ])

  const archive = await run(http.layer, (github) => github.locate(repository, Option.none()))

  expect(archive.url).toBe(location)
  expect(http.urls).toEqual(["https://api.github.com/repos/acme/widget/tarball", "https://api.github.com/repositories/42/tarball"])
})

test("fails with RepositoryNotFound when the repository is missing", async () => {
  const http = respondWith("NotFound", JSON.stringify({ message: "Not Found" }))
  const error = await run(http.layer, (github) => Effect.flip(github.locate(repository, Option.none())))

  expect(error._tag).toBe("RepositoryNotFound")
})

test("streams the bytes of an archive", async () => {
  const bytes = new Uint8Array([31, 139, 8, 0])
  const http = respondWith("OK", bytes)
  const archive = { repository, selection: Selection.cases.Branch.make({ name: "main" }), url: `${codeload}/refs/heads/main` }

  const chunks = await run(http.layer, (github) =>
    github.download(archive).pipe(Effect.flatMap(Stream.runCollect)))

  expect(new Uint8Array(Bun.concatArrayBuffers([...chunks]))).toEqual(bytes)
  expect(http.urls).toEqual([archive.url])
})

test("fails with RefNotFound when the archive of a ref is missing", async () => {
  const selection = Selection.cases.Branch.make({ name: "nope" })
  const http = respondWith("NotFound", "404: Not Found")
  const archive = { repository, selection, url: `${codeload}/refs/heads/nope` }
  const error = await run(http.layer, (github) => Effect.flip(github.download(archive)))

  expect(error._tag).toBe("RefNotFound")
})

const advertise = (lines: ReadonlyArray<string>) =>
  `${lines.map((line) => `${(Buffer.byteLength(line) + 5).toString(16).padStart(4, "0")}${line}\n`).join("")}0000`

test("resolves a branch over the git protocol", async () => {
  const http = respondWith("OK", advertise([`${newerSha} refs/heads/feature/x-old`, `${sha} refs/heads/feature/x`]))
  const selection = Selection.cases.Branch.make({ name: "feature/x" })

  expect(await run(http.layer, (github) => github.resolve(repository, selection))).toBe(sha)
  expect(http.urls).toEqual(["https://github.com/acme/widget.git/git-upload-pack"])
})

test("measures git protocol lines in bytes", async () => {
  const requests: Array<string> = []

  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        if (Predicate.isTagged(request.body, "Uint8Array")) requests.push(new TextDecoder().decode(request.body.body))

        return HttpClientResponse.fromWeb(request, new Response(advertise([`${sha} refs/heads/ação`])))
      })
    )
  )

  const selection = Selection.cases.Branch.make({ name: "ação" })

  expect(await run(http, (github) => github.resolve(repository, selection))).toBe(sha)
  expect(requests).toEqual(["0014command=ls-refs\n00010009peel\n0021ref-prefix refs/heads/ação\n0000"])
})

test("resolves an annotated tag to the commit it points at", async () => {
  const http = respondWith("OK", advertise([`${newerSha} refs/tags/v1 peeled:${sha}`]))
  const selection = Selection.cases.Tag.make({ name: "v1" })

  expect(await run(http.layer, (github) => github.resolve(repository, selection))).toBe(sha)
})

test("falls back to the API to resolve a ref the git protocol does not advertise", async () => {
  const http = respondInSequence([new Response("0000"), new Response(sha)])
  const selection = Selection.cases.Branch.make({ name: "feature/x" })

  expect(await run(http.layer, (github) => github.resolve(repository, selection))).toBe(sha)
  expect(http.urls).toEqual([
    "https://github.com/acme/widget.git/git-upload-pack",
    "https://api.github.com/repos/acme/widget/commits/refs%2Fheads%2Ffeature%2Fx"
  ])
})

test("fails with RefNotFound when the ref is missing", async () => {
  const http = respondWith("UnprocessableEntity", JSON.stringify({ message: "No commit found for SHA: refs/tags/v9" }))
  const selection = Selection.cases.Tag.make({ name: "v9" })
  const error = await run(http.layer, (github) => Effect.flip(github.resolve(repository, selection)))

  expect(error._tag).toBe("RefNotFound")
})

test("fails with RateLimited when the quota is exhausted", async () => {
  const http = respondWith("Forbidden", JSON.stringify({ message: "API rate limit exceeded" }), {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1800000000"
  })

  const resetAt = await run(http.layer, (github) =>
    github.locate(repository, Option.none()).pipe(
      Effect.andThen(() => Effect.die("expected RateLimited")),
      Effect.catchTag("RateLimited", (error) => Effect.succeed(error.resetAt))
    ))

  expect(DateTime.toEpochMillis(resetAt)).toBe(1_800_000_000_000)
})

test("fails with RemoteUnavailable when GitHub answers with an unexpected status", async () => {
  const http = respondWith("Unauthorized", JSON.stringify({ message: "Bad credentials" }))
  const error = await run(http.layer, (github) => Effect.flip(github.locate(repository, Option.none())))

  expect(error._tag).toBe("RemoteUnavailable")
})
