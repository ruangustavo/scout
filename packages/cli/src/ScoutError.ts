import { Console, DateTime, Effect, Match, Runtime, Schema } from "effect"
import { CliError } from "effect/cli"
import { ConflictingSelectors, InvalidSha, Selection, type Repository } from "./domain.ts"
import { ReadFailed, WriteFailed } from "./FileErrors.ts"
import { RateLimited, RefNotFound, RemoteUnavailable, RepositoryNotFound } from "./GitHub.ts"
import { SkillConflict } from "./Skill.ts"
import { RepositoryNotCached } from "./SnapshotCache.ts"

export class InvalidInvocation extends Schema.TaggedError<InvalidInvocation>()("InvalidInvocation", {
  commandPath: Schema.Array(Schema.String),
  issues: Schema.Array(CliError.NonShowHelpErrors)
}) {
  override readonly [Runtime.errorExitCode] = 2
}

export const ScoutError = Schema.Union([
  InvalidInvocation,
  ConflictingSelectors,
  InvalidSha,
  RepositoryNotFound,
  RefNotFound,
  RateLimited,
  RemoteUnavailable,
  ReadFailed,
  WriteFailed,
  SkillConflict,
  RepositoryNotCached
])

export type ScoutError = typeof ScoutError.Type

interface NextStep {
  readonly command: string
  readonly when?: string
}

interface Recovery {
  readonly message: string
  readonly next?: ReadonlyArray<NextStep>
}

const slug = (repository: Repository) => `${repository.owner}/${repository.name}`

const recovery = (error: ScoutError): Recovery =>
  Match.valueTags(error, {
    InvalidInvocation: (invalid) => ({
      message: invalid.issues.map((issue) => issue.message).join("\n"),
      next: [{ command: `${invalid.commandPath.join(" ")} --help` }]
    }),
    ConflictingSelectors: (conflict) => ({
      message: `Can't use ${conflict.selectors.map((selector) => `--${selector}`).join(" with ")}. Pass at most one of --branch, --tag, or --commit.`
    }),
    InvalidSha: (invalid) => ({
      message: `Can't select commit ${invalid.sha}. --commit needs the full 40-character sha.`
    }),
    RepositoryNotFound: (notFound) => ({
      message: `Couldn't find repository ${slug(notFound.repository)} on GitHub. If it's private, set GITHUB_TOKEN.`
    }),
    RefNotFound: (notFound) => ({
      message: `Couldn't find ${Selection.match(notFound.selection, {
        Branch: (branch) => `branch ${branch.name}`,
        Tag: (tag) => `tag ${tag.name}`,
        Commit: (commit) => `commit ${commit.sha}`
      })} in ${slug(notFound.repository)}.`
    }),
    RateLimited: (limited) => ({
      message: `Too many requests to the GitHub API. Try again after ${DateTime.formatIso(limited.resetAt)}, or set GITHUB_TOKEN for a higher limit.`
    }),
    RemoteUnavailable: () => ({ message: "Couldn't get a response from GitHub." }),
    ReadFailed: (failed) => ({ message: `Couldn't read ${failed.path}.` }),
    WriteFailed: (failed) => ({ message: `Couldn't write ${failed.path}.` }),
    SkillConflict: (conflict) => ({
      message: `Can't link the scout skill. ${conflict.path} already exists.`,
      next: [{ command: "scout skill install", when: `After moving ${conflict.path} away` }]
    }),
    RepositoryNotCached: (notCached) => ({
      message: `Couldn't find ${slug(notCached.repository)} in the cache.`,
      next: [
        { command: `scout add https://github.com/${slug(notCached.repository)}` },
        { command: "scout list", when: "To see what is cached" }
      ]
    })
  })

const encode = Schema.encodeEffect(Schema.toCodecJson(ScoutError))

export const printError = (error: ScoutError) =>
  encode(error).pipe(
    Effect.flatMap((encoded) => Console.error(JSON.stringify(Object.assign({}, encoded, recovery(error))))),
    Effect.orDie
  )
