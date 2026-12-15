import { BunServices } from "@effect/platform-bun"
import { afterEach, expect, test } from "bun:test"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Selection, Sha, type Repository } from "./domain.ts"
import { GitHub, RemoteUnavailable, RepositoryNotFound } from "./GitHub.ts"
import { branchTtl, RemoveResult, RepositoryNotCached, SnapshotCache } from "./SnapshotCache.ts"
import { makeTarball } from "./TarballFixture.ts"

const repository: Repository = { owner: "acme", name: "widget" }
const sha = Schema.decodeUnknownSync(Sha)("289a53f7b1fc40049219c6e69022db2fb859c356")
const main = Selection.cases.Branch.make({ name: "main" })
const v1 = Selection.cases.Tag.make({ name: "v1" })
const newerSha = Schema.decodeUnknownSync(Sha)("1b807a063982a2463017d055ef6fc36240222217")

const readme = { "acme-widget/README.md": "hello from widget" }
const tarball = (commit: string, files: Record<string, string> = readme) => Stream.make(makeTarball(commit, files))

const roots: Array<string> = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "scout-test-"))
  roots.push(root)

  return root
}

const makeGitHub = (options: { readonly public?: boolean; readonly files?: Record<string, string> } = {}) => {
  const calls = { locate: 0, tarball: 0 }
  const remote = { sha }

  const layer = Layer.succeed(
    GitHub,
    GitHub.of({
      locate: (repository, selection) => Effect.sync(() => {
        calls.locate++

        return { repository, selection: Option.getOrElse(selection, () => main), url: "https://codeload.example/widget" }
      }),
      defaultBranch: () => Effect.succeed(main),
      download: () => Effect.sync(() => {
        calls.tarball++

        return tarball(remote.sha, options.files)
      }),
      downloadPublic: () => options.public ?? true
        ? Effect.sync(() => {
          calls.tarball++

          return tarball(remote.sha, options.files)
        })
        : Effect.fail(new RemoteUnavailable({ cause: "private" })),
      resolve: () => Effect.sync(() => remote.sha)
    })
  )

  return { calls, remote, layer }
}

const withCache = <A, E>(
  root: string,
  github: Layer.Layer<GitHub>,
  use: (cache: SnapshotCache["Service"]) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    return yield* use(yield* SnapshotCache)
  }).pipe(
    Effect.provide(SnapshotCache.layer(root)),
    Effect.provide(Layer.mergeAll(github, BunServices.layer)),
    Effect.provide(TestClock.layer())
  )

const add = (root: string, github: Layer.Layer<GitHub>, selection: Option.Option<Selection>) =>
  withCache(root, github, (cache) => cache.add(repository, selection))

test("downloads a snapshot of the selected branch", async () => {
  const root = makeRoot()
  const result = await Effect.runPromise(add(root, makeGitHub().layer, Option.some(main)))

  expect(result._tag).toBe("Downloaded")
  expect(result.snapshot.selection).toEqual(main)
  expect(result.snapshot.sha).toBe(sha)
  expect(await Bun.file(join(result.snapshot.path, "README.md")).text()).toBe("hello from widget")
})

test("publishes a repository that ships its own .scout.json.tmp", async () => {
  const root = makeRoot()

  const files = {
    "acme-widget-289a53f/README.md": "hello from widget",
    "acme-widget-289a53f/.scout.json.tmp/keep": "a file of the repository"
  }

  const result = await Effect.runPromise(add(root, makeGitHub({ files }).layer, Option.some(main)))

  expect(await Bun.file(join(result.snapshot.path, ".scout.json.tmp/keep")).text()).toBe("a file of the repository")
})

test("refuses a tarball with an entry outside the snapshot", async () => {
  const parent = makeRoot()
  const root = join(parent, "scout")

  const files = {
    "acme-widget-289a53f/README.md": "hello from widget",
    "acme-widget-289a53f/../../../../escaped.txt": "outside"
  }

  const error = await Effect.runPromise(Effect.flip(add(root, makeGitHub({ files }).layer, Option.some(main))))

  expect(error._tag).toBe("WriteFailed")
  expect(await Array.fromAsync(new Bun.Glob("**/escaped.txt").scan({ cwd: parent, dot: true }))).toEqual([])
})

test("skips the GitHub API when the public archive is available", async () => {
  const root = makeRoot()
  const github = makeGitHub()

  await Effect.runPromise(add(root, github.layer, Option.some(main)))
  await Effect.runPromise(add(root, github.layer, Option.some(v1)))
  await Effect.runPromise(add(root, github.layer, Option.none()))

  expect(github.calls.locate).toBe(0)
})

test("downloads through the located archive when the public one is unavailable", async () => {
  const root = makeRoot()
  const github = makeGitHub({ public: false })
  const result = await Effect.runPromise(add(root, github.layer, Option.some(main)))

  expect(result._tag).toBe("Downloaded")
  expect(await Bun.file(join(result.snapshot.path, "README.md")).text()).toBe("hello from widget")
  expect(github.calls).toEqual({ locate: 1, tarball: 1 })
})

test("selects the default branch when no selection is given", async () => {
  const root = makeRoot()
  const result = await Effect.runPromise(add(root, makeGitHub().layer, Option.none()))

  expect(result.snapshot.selection).toEqual(main)
})

test("keeps an existing snapshot instead of downloading again", async () => {
  const root = makeRoot()
  const github = makeGitHub()
  const first = await Effect.runPromise(add(root, github.layer, Option.some(main)))
  const second = await Effect.runPromise(add(root, github.layer, Option.some(main)))

  expect(second._tag).toBe("AlreadyCached")
  expect(second.snapshot).toEqual(first.snapshot)
  expect(github.calls).toEqual({ locate: 0, tarball: 1 })
})

test("answers from the cache without the network once the default branch is known", async () => {
  const root = makeRoot()
  const github = makeGitHub()
  const first = await Effect.runPromise(add(root, github.layer, Option.none()))
  const second = await Effect.runPromise(add(root, github.layer, Option.none()))

  expect(second._tag).toBe("AlreadyCached")
  expect(second.snapshot).toEqual(first.snapshot)
  expect(github.calls).toEqual({ locate: 0, tarball: 1 })
})

test("finds a cached default branch that was added by name", async () => {
  const root = makeRoot()
  const github = makeGitHub()
  const first = await Effect.runPromise(add(root, github.layer, Option.some(main)))
  const second = await Effect.runPromise(add(root, github.layer, Option.none()))
  const listed = await Effect.runPromise(withCache(root, github.layer, (cache) => cache.list(Option.none())))

  expect(second._tag).toBe("AlreadyCached")
  expect(second.snapshot).toEqual(first.snapshot)
  expect(listed).toEqual([first.snapshot])
})

test("lets GitHub errors through", async () => {
  const root = makeRoot()

  const github = Layer.succeed(
    GitHub,
    GitHub.of({
      locate: () => Effect.fail(new RepositoryNotFound({ repository })),
      defaultBranch: () => Effect.fail(new RepositoryNotFound({ repository })),
      download: () => Effect.succeed(tarball(sha)),
      downloadPublic: () => Effect.succeed(tarball(sha)),
      resolve: () => Effect.fail(new RepositoryNotFound({ repository }))
    })
  )

  const error = await Effect.runPromise(Effect.flip(add(root, github, Option.none())))

  expect(error._tag).toBe("RepositoryNotFound")
})

test("lists nothing when the cache is empty", async () => {
  const root = makeRoot()
  const snapshots = await Effect.runPromise(withCache(root, makeGitHub().layer, (cache) => cache.list(Option.none())))

  expect(snapshots).toEqual([])
})

test("lists the snapshots of repositories matching the query", async () => {
  const root = makeRoot()
  const github = makeGitHub().layer

  const snapshots = await Effect.runPromise(withCache(root, github, (cache) =>
    Effect.gen(function* () {
      const widget = yield* cache.add(repository, Option.some(main))

      yield* cache.add({ owner: "acme", name: "gadget" }, Option.some(main))

      return { widget, listed: yield* cache.list(Option.some("WIDGET")) }
    })))

  expect(snapshots.listed).toEqual([snapshots.widget.snapshot])
})

test("leaves a branch alone while it is within the TTL", async () => {
  const root = makeRoot()

  const results = await Effect.runPromise(withCache(root, makeGitHub().layer, (cache) =>
    Effect.gen(function* () {
      yield* cache.add(repository, Option.some(main))
      yield* TestClock.adjust("30 minutes")

      return yield* cache.update(repository)
    })))

  expect(results.map((result) => result._tag)).toEqual(["Fresh"])
})

test("refreshes fetchedAt when a stale branch has not moved", async () => {
  const root = makeRoot()
  const github = makeGitHub()

  const results = await Effect.runPromise(withCache(root, github.layer, (cache) =>
    Effect.gen(function* () {
      yield* cache.add(repository, Option.some(main))
      yield* TestClock.adjust(branchTtl)
      yield* TestClock.adjust("1 minute")

      return { updated: yield* cache.update(repository), listed: yield* cache.list(Option.none()) }
    })))

  expect(results.updated.map((result) => result._tag)).toEqual(["Unchanged"])
  expect(results.listed).toEqual(results.updated.map((result) => result.snapshot))
  expect(github.calls.tarball).toBe(1)
})

test("publishes a new revision when a stale branch has moved", async () => {
  const root = makeRoot()
  const github = makeGitHub()

  const results = await Effect.runPromise(withCache(root, github.layer, (cache) =>
    Effect.gen(function* () {
      const added = yield* cache.add(repository, Option.some(main))

      github.remote.sha = newerSha
      yield* TestClock.adjust("2 hours")

      return { added, updated: yield* cache.update(repository), listed: yield* cache.list(Option.none()) }
    })))

  const [updated] = results.updated

  expect(updated?._tag).toBe("Updated")
  expect(updated?.snapshot.sha).toBe(newerSha)
  expect(updated?.snapshot.path).not.toBe(results.added.snapshot.path)
  expect(results.listed).toEqual(results.updated.map((result) => result.snapshot))
})

test("never updates tags", async () => {
  const root = makeRoot()

  const results = await Effect.runPromise(withCache(root, makeGitHub().layer, (cache) =>
    Effect.gen(function* () {
      yield* cache.add(repository, Option.some(v1))
      yield* TestClock.adjust("2 hours")

      return yield* cache.update(repository)
    })))

  expect(results).toEqual([])
})

test("fails to update a repository that is not cached", async () => {
  const root = makeRoot()
  const error = await Effect.runPromise(Effect.flip(withCache(root, makeGitHub().layer, (cache) => cache.update(repository))))

  expect(error).toEqual(new RepositoryNotCached({ repository }))
})

test("removes one selection or the whole repository", async () => {
  const root = makeRoot()

  const results = await Effect.runPromise(withCache(root, makeGitHub().layer, (cache) =>
    Effect.gen(function* () {
      const branch = yield* cache.add(repository, Option.some(main))
      const tag = yield* cache.add(repository, Option.some(v1))
      const removedTag = yield* cache.remove(repository, Option.some(v1))
      const afterTag = yield* cache.list(Option.none())
      const removedRest = yield* cache.remove(repository, Option.none())
      const removedAgain = yield* cache.remove(repository, Option.none())

      return { branch, tag, removedTag, afterTag, removedRest, removedAgain, afterAll: yield* cache.list(Option.none()) }
    })))

  expect(results.removedTag).toEqual(RemoveResult.cases.Removed.make({ snapshots: [results.tag.snapshot] }))
  expect(results.afterTag).toEqual([results.branch.snapshot])
  expect(results.removedRest).toEqual(RemoveResult.cases.Removed.make({ snapshots: [results.branch.snapshot] }))
  expect(results.removedAgain).toEqual(RemoveResult.cases.Unchanged.make({}))
  expect(results.afterAll).toEqual([])
})
