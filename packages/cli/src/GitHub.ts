import { Array, Config, Context, DateTime, Effect, flow, Layer, Option, Schedule, Schema, Stream } from "effect";
import { FetchHttpClient, Headers, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse, HttpStatus } from "effect/http"
import { Repository, Selection, Sha } from "./domain.ts"

export class RepositoryNotFound extends Schema.TaggedError<RepositoryNotFound>()("RepositoryNotFound", {
  repository: Repository
}) {}

export class RefNotFound extends Schema.TaggedError<RefNotFound>()("RefNotFound", {
  repository: Repository,
  selection: Selection
}) {}

export class RateLimited extends Schema.TaggedError<RateLimited>()("RateLimited", {
  resetAt: Schema.DateTimeUtc
}) {}

export class RemoteUnavailable extends Schema.TaggedError<RemoteUnavailable>()("RemoteUnavailable", {
  cause: Schema.Defect()
}) {}

export interface Archive {
  readonly repository: Repository
  readonly selection: Selection
  readonly url: string
}

export class GitHub extends Context.Service<GitHub, {
  locate(
    repository: Repository,
    selection: Option.Option<Selection>
  ): Effect.Effect<Archive, RepositoryNotFound | RateLimited | RemoteUnavailable>

  defaultBranch(repository: Repository): Effect.Effect<Selection, RepositoryNotFound | RateLimited | RemoteUnavailable>

  download(
    archive: Archive
  ): Effect.Effect<Stream.Stream<Uint8Array, RemoteUnavailable>, RefNotFound | RateLimited | RemoteUnavailable>

  downloadPublic(
    repository: Repository,
    selection: Option.Option<Selection>
  ): Effect.Effect<Stream.Stream<Uint8Array, RemoteUnavailable>, RateLimited | RemoteUnavailable>

  resolve(
    repository: Repository,
    selection: Selection
  ): Effect.Effect<Sha, RepositoryNotFound | RefNotFound | RateLimited | RemoteUnavailable>
}>()("scout/GitHub") {
  static readonly layer = Layer.effect(
    GitHub,
    Effect.gen(function* () {
      const token = yield* Config.option(Config.Redacted("GITHUB_TOKEN"))

      const http = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.setHeader("User-Agent", "scout-cli")),
        HttpClient.retryTransient({ schedule: Schedule.exponential(200), times: 2 })
      )

      const api = http.pipe(
        HttpClient.mapRequest(flow(
          HttpClientRequest.prependUrl("https://api.github.com"),
          (request) => Option.match(token, {
            onNone: () => request,
            onSome: (secret) => HttpClientRequest.bearerToken(request, secret)
          })
        ))
      )

      const failIfRateLimited = (response: HttpClientResponse.HttpClientResponse) =>
        Headers.get(response.headers, "x-ratelimit-remaining").pipe(
          Option.filter((remaining) => remaining === "0"),
          Option.flatMap(() => Headers.get(response.headers, "x-ratelimit-reset")),
          Option.flatMap((seconds) => DateTime.make(Number(seconds) * 1000)),
          Option.match({
            onNone: () => Effect.succeed(response),
            onSome: (resetAt) => Effect.fail(new RateLimited({ resetAt }))
          })
        )

      const get = Effect.fnUntraced(function* (client: HttpClient.HttpClient, url: string, accept: string) {
        const response = yield* client.get(url, { headers: { accept } }).pipe(
          Effect.mapError((cause) => new RemoteUnavailable({ cause }))
        )

        return yield* HttpClientResponse.matchStatus(response, {
          [HttpStatus.fromLiteral("Forbidden")]: failIfRateLimited,
          [HttpStatus.fromLiteral("TooManyRequests")]: failIfRateLimited,
          orElse: (other) => Effect.succeed(other)
        })
      })

      const unexpected = (response: HttpClientResponse.HttpClientResponse) =>
        new RemoteUnavailable({ cause: `GitHub answered ${response.status} for ${response.request.url}` })

      const repositoryPath = (repository: Repository) =>
        `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`

      const archiveResponse = Effect.fnUntraced(function* (
        path: string,
        hops: number
      ): Effect.fn.Return<HttpClientResponse.HttpClientResponse, RateLimited | RemoteUnavailable> {
        const response = yield* get(api, path, "application/vnd.github+json").pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })
        )

        if (hops === 0 || !movedStatuses.has(response.status)) return response

        const moved = Headers.get(response.headers, "location").pipe(
          Option.flatMap((location) => Option.fromNullishOr(URL.parse(location))),
          Option.filter((url) => url.origin === "https://api.github.com")
        )

        return Option.isSome(moved) ? yield* archiveResponse(`${moved.value.pathname}${moved.value.search}`, hops - 1) : response
      })

      const locate = Effect.fn("GitHub.locate")(function* (
        repository: Repository,
        selection: Option.Option<Selection>
      ) {
        const ref = Option.match(selection, { onNone: () => "", onSome: (selected) => `/${encodeURIComponent(refOf(selected))}` })
        const response = yield* archiveResponse(`${repositoryPath(repository)}/tarball${ref}`, movedRepositoryHops)

        return yield* HttpClientResponse.matchStatus(response, {
          [HttpStatus.fromLiteral("Found")]: (found) =>
            Headers.get(found.headers, "location").pipe(
              Option.flatMap((url) =>
                Option.orElse(selection, () => defaultBranchIn(url)).pipe(
                  Option.map((selected): Archive => ({ repository, selection: selected, url }))
                )
              ),
              Option.match({
                onNone: () => Effect.fail(unexpected(found)),
                onSome: Effect.succeed
              })
            ),
          [HttpStatus.fromLiteral("NotFound")]: () => new RepositoryNotFound({ repository }),
          orElse: unexpected
        })
      })

      const gitProtocol = HttpClient.filterStatusOk(http)

      const lsRefs = (repository: Repository, ...options: ReadonlyArray<LsRefsOption>) =>
        gitProtocol.post(
          `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}.git/git-upload-pack`,
          {
            headers: { "git-protocol": "version=2" },
            body: HttpBody.text(
              `${pktLine("command=ls-refs\n")}0001${options.map((option) => pktLine(`${option}\n`)).join("")}0000`,
              "application/x-git-upload-pack-request"
            )
          }
        ).pipe(
          Effect.flatMap((ok) => ok.text),
          Effect.option
        )

      const defaultBranch = Effect.fn("GitHub.defaultBranch")(function* (repository: Repository) {
        const advertised = (yield* lsRefs(repository, "symrefs", "ref-prefix HEAD")).pipe(
          Option.flatMap((text) => Option.fromNullishOr(headSymref.exec(text)?.[1]))
        )

        if (Option.isSome(advertised)) return Selection.cases.Branch.make({ name: advertised.value })

        return (yield* locate(repository, Option.none())).selection
      })

      const bodyOf = (ok: HttpClientResponse.HttpClientResponse) =>
        Effect.succeed(ok.stream.pipe(Stream.mapError((cause) => new RemoteUnavailable({ cause }))))

      const download = Effect.fn("GitHub.download")(function* (archive: Archive) {
        const response = yield* get(http, archive.url, "application/octet-stream")

        return yield* HttpClientResponse.matchStatus(response, {
          [HttpStatus.fromLiteral("OK")]: bodyOf,
          [HttpStatus.fromLiteral("NotFound")]: () =>
            new RefNotFound({ repository: archive.repository, selection: archive.selection }),
          orElse: unexpected
        })
      })

      const downloadPublic = Effect.fn("GitHub.downloadPublic")(function* (
        repository: Repository,
        selection: Option.Option<Selection>
      ) {
        const ref = Option.match(selection, { onNone: () => "HEAD", onSome: refOf }).split("/").map(encodeURIComponent).join("/")
        const url = `https://codeload.github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/tar.gz/${ref}`
        const response = yield* get(http, url, "application/octet-stream")

        return yield* HttpClientResponse.matchStatus(response, {
          [HttpStatus.fromLiteral("OK")]: bodyOf,
          orElse: unexpected
        })
      })

      const resolve = Effect.fn("GitHub.resolve")(function* (repository: Repository, selection: Selection) {
        if (!Selection.guards.Commit(selection)) {
          const ref = refOf(selection)

          const advertised = (yield* lsRefs(repository, "peel", `ref-prefix ${ref}`)).pipe(
            Option.flatMap((text) => advertisedCommit(text, ref))
          )

          if (Option.isSome(advertised)) return advertised.value
        }

        const response = yield* get(
          api,
          `${repositoryPath(repository)}/commits/${encodeURIComponent(refOf(selection))}`,
          "application/vnd.github.sha"
        )

        return yield* HttpClientResponse.matchStatus(response, {
          [HttpStatus.fromLiteral("OK")]: (ok) => ok.text.pipe(
            Effect.flatMap((text) => Schema.decodeUnknownEffect(Sha)(text.trim())),
            Effect.mapError((cause) => new RemoteUnavailable({ cause }))
          ),
          [HttpStatus.fromLiteral("NotFound")]: () => new RepositoryNotFound({ repository }),
          [HttpStatus.fromLiteral("UnprocessableEntity")]: () => new RefNotFound({ repository, selection }),
          orElse: unexpected
        })
      })

      return GitHub.of({ locate, defaultBranch, download, downloadPublic, resolve })
    })
  )
}

const refOf = (selection: Selection) =>
  Selection.match(selection, {
    Branch: (branch) => `refs/heads/${branch.name}`,
    Tag: (tag) => `refs/tags/${tag.name}`,
    Commit: (commit) => commit.sha
  })

type LsRefsOption = "symrefs" | "peel" | `ref-prefix ${string}`

const pktLine = (line: string) => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, "0")}${line}`
const headSymref = / HEAD symref-target:refs\/heads\/(\S+)/
const advertisedRef = /^[0-9a-f]{4}(\S+) (\S+)(?: peeled:(\S+))?$/

const advertisedCommit = (text: string, ref: string) =>
  Array.findFirst(text.split("\n"), (line) => advertisedRef.exec(line)?.[2] === ref).pipe(
    Option.flatMap((line) => Option.fromNullishOr(advertisedRef.exec(line))),
    Option.flatMap(([, sha, , peeled]) => Schema.decodeUnknownOption(Sha)(peeled ?? sha))
  )

const movedStatuses = new Set([301, 307, 308])
const movedRepositoryHops = 3

const defaultBranchPath = /\/refs\/heads\/([^?#]+)$/

const defaultBranchIn = (url: string) =>
  Option.fromNullishOr(URL.parse(url)).pipe(
    Option.flatMap((parsed) => Option.fromNullishOr(defaultBranchPath.exec(parsed.pathname)?.[1])),
    Option.map((name) => Selection.cases.Branch.make({ name: decodeURIComponent(name) }))
  )
