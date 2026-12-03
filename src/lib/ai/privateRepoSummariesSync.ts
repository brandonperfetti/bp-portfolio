import { sql } from '@payloadcms/db-postgres'

import {
  CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION,
  type CorvusChunk,
} from '@/lib/ai/chunking'
import {
  EMBEDDING_TIMEOUT_MS,
  embedChunks,
  getEmbeddingModelId,
} from '@/lib/ai/embeddings'
import {
  type CorvusEmbeddingsDb,
  deleteDocumentEmbeddings,
  deleteTrailingChunks,
  hasMetadataDrift,
  isContentUnchanged,
  readStoredChunks,
  updateDocumentMetadata,
  upsertChunk,
} from '@/lib/ai/embeddingsStore'
import {
  type PrivateRepoSummary,
  UnpublishableSummaryError,
  chunkPrivateRepoSummary,
  isPublishableText,
  privateRepoSummaryDocId,
} from '@/lib/ai/privateRepoSummaries'
import { repoSyncOwner } from '@/lib/ai/githubReposFetch'
import {
  GithubHttpError,
  fetchGithubJson,
} from '@/lib/integrations/github/request'

/**
 * The environment variable that holds the private-metadata token (#470).
 *
 * @remarks Its own secret, never `GITHUB_TOKEN` or `CORVUS_GITHUB_SYNC_TOKEN`:
 * those read public repositories only and must stay that way. This one is a
 * fine-grained token with the read-only **Metadata** permission on the
 * allowlisted repositories and nothing else, so even a leaked copy can read
 * no file, README or tree. Unset, nothing is fetched.
 */
export const PRIVATE_METADATA_TOKEN_ENV = 'CORVUS_GITHUB_PRIVATE_METADATA_TOKEN'

/** The `User-Agent` the metadata reads send, distinct from the public sync's. */
export const CORVUS_PRIVATE_METADATA_USER_AGENT =
  'bp-portfolio-corvus-private-metadata'

/** Where and how to read private-repository metadata. */
export interface PrivateRepoMetadataSource {
  /** The account that owns the allowlisted repositories. */
  owner: string
  /** The {@link PRIVATE_METADATA_TOKEN_ENV} token. */
  token: string
}

/** The two fields this sync ever takes from GitHub. */
export interface PrivateRepoMetadata {
  /** GitHub's description, or `null` when absent or not publishable. */
  description: string | null
  /** GitHub's topics that are GitHub-shaped topic words; possibly empty. */
  topics: string[]
}

/** A GitHub topic, as GitHub allows them: lowercase, digits and hyphens. */
const GITHUB_TOPIC = /^[a-z0-9][a-z0-9-]{0,49}$/

/**
 * The metadata source from the environment, or `null` when no token is set.
 *
 * @param env - The environment to read; `process.env` by default.
 * @returns The owner and token, or `null` so the pass uses owner fields only.
 */
export function resolvePrivateMetadataSource(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PrivateRepoMetadataSource | null {
  const token = env[PRIVATE_METADATA_TOKEN_ENV]?.trim()
  if (!token) return null
  return { owner: repoSyncOwner(env), token }
}

/**
 * The one URL this pass requests for an entry: the repository resource.
 *
 * @remarks `GET /repos/{owner}/{repo}` is the endpoint the fine-grained
 * **Metadata** permission covers. No `/readme`, `/contents`, `/git/trees` or
 * any other path is built anywhere in this module, and a test fails if any
 * other URL is requested.
 *
 * @param owner - The owner login.
 * @param name - The allowlist name, already validated as a bare name.
 * @returns The absolute api.github.com URL.
 */
export function privateRepoMetadataUrl(owner: string, name: string): string {
  return (
    `https://api.github.com/repos/${encodeURIComponent(owner)}/` +
    encodeURIComponent(name.trim())
  )
}

/**
 * Read an allowlisted repository's `description` and `topics` (#470).
 *
 * @remarks The response holds much more (its URLs, owner, homepage, counts);
 * only the two fields are read, and each is checked before it is returned:
 * a description holding a URL or `github.com` address is dropped, and so is
 * any topic that is not a GitHub-shaped topic word. Nothing else in the
 * response can reach a row.
 *
 * @param name - The allowlist name.
 * @param source - Owner and token.
 * @returns The publishable subset of the two fields.
 * @throws {@link GithubHttpError} or a network error; the caller falls back.
 */
export async function fetchPrivateRepoMetadata(
  name: string,
  source: PrivateRepoMetadataSource,
): Promise<PrivateRepoMetadata> {
  const body = await fetchGithubJson<{
    description?: unknown
    topics?: unknown
  }>(privateRepoMetadataUrl(source.owner, name), source.token, {
    userAgent: CORVUS_PRIVATE_METADATA_USER_AGENT,
  })
  const raw = typeof body?.description === 'string' ? body.description : ''
  const description =
    raw.trim() && isPublishableText(raw)
      ? raw.trim().replace(/\s+/g, ' ')
      : null
  const topics = Array.isArray(body?.topics)
    ? body.topics.filter(
        (topic): topic is string =>
          typeof topic === 'string' && GITHUB_TOPIC.test(topic),
      )
    : []
  return { description, topics }
}

/** The owner's description, or `undefined` when they left it blank. */
function ownerDescription(entry: PrivateRepoSummary): string | undefined {
  return entry.description?.trim() ? entry.description : undefined
}

/** The owner's non-blank topics; empty when they wrote none. */
function ownerTopics(entry: PrivateRepoSummary): string[] {
  return (entry.topics ?? []).filter((topic) => topic.trim())
}

/**
 * Does the owner's entry already hold both fields GitHub could fill?
 *
 * @remarks Uses the same two helpers as {@link mergePrivateRepoMetadata}, so
 * "skip the read" and "the merge would ignore it" cannot drift apart.
 */
function ownerWroteBoth(entry: PrivateRepoSummary): boolean {
  return ownerDescription(entry) !== undefined && ownerTopics(entry).length > 0
}

/**
 * The entry with GitHub's values in the fields the owner left empty.
 *
 * @remarks The owner's value wins wherever it is present; the `name`,
 * `blurb` and `publicUrl` are always the owner's. Built field by field, never
 * by spreading either object, so nothing else on them is carried.
 *
 * @param entry - The allowlist entry.
 * @param metadata - What {@link fetchPrivateRepoMetadata} returned.
 * @returns The merged entry.
 */
export function mergePrivateRepoMetadata(
  entry: PrivateRepoSummary,
  metadata: PrivateRepoMetadata,
): PrivateRepoSummary {
  const topics = ownerTopics(entry)
  return {
    name: entry.name,
    description: ownerDescription(entry) ?? metadata.description ?? undefined,
    topics: topics.length > 0 ? topics : metadata.topics,
    blurb: entry.blurb,
    publicUrl: entry.publicUrl,
  }
}

/** What one summary pass did. */
export interface PrivateSummarySyncTotals {
  /** Entries on the allowlist. */
  listed: number
  /** Summaries embedded and written. */
  written: number
  /** Summaries whose stored text already matched — no provider call. */
  skipped: number
  /** Summaries whose citation alone changed — updated without re-embedding. */
  metadataUpdated: number
  /** Summary documents removed because they left the allowlist. */
  deleted: number
  /** Entries whose GitHub metadata was read (#470). */
  metadataFetched: number
  /** Entries whose metadata read failed, kept on their owner fields (#470). */
  metadataFallbacks: number
}

/**
 * Every summary document currently in the index, with the title it holds.
 *
 * @remarks The title is read so a `doc_id` can be checked against the entry
 * that now claims it. Two names can hash to the same id (#193 review), so an
 * id alone does not say whose summary a row is.
 *
 * @param db - Payload's drizzle instance.
 * @returns One `{ docId, title }` per distinct stored document.
 */
async function readIndexedSummaries(
  db: CorvusEmbeddingsDb,
): Promise<Array<{ docId: number; title: string }>> {
  const result = await db.execute(sql`
    SELECT DISTINCT "doc_id", "title"
    FROM "corvus_embeddings"
    WHERE "collection" = ${CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION}
    ORDER BY "doc_id"
  `)
  const rows = Array.isArray(result)
    ? (result as Array<Record<string, unknown>>)
    : (((result as { rows?: unknown } | null)?.rows as
        Array<Record<string, unknown>> | undefined) ?? [])
  return rows
    .map((row) => ({ docId: Number(row.doc_id), title: String(row.title) }))
    .filter((row) => Number.isInteger(row.docId))
}

/**
 * Bring the summary collection in line with the allowlist (#193).
 *
 * @remarks The same statements as every other write path
 * (`embeddingsStore.ts`), in the same order: hashes are compared before the
 * provider is called, so an unchanged allowlist spends nothing.
 *
 * **The sweep always runs, and that is safe here in a way it is not for the
 * public sync.** `github-repos` must refuse to prune after a partial listing,
 * because a repository it failed to read looks exactly like one that was
 * removed. The allowlist is a constant in the code: it cannot be partially
 * read, so every summary row it does not name is one an owner removed, and
 * removing an entry must take its row out of the index on the next run. An
 * empty allowlist therefore empties the collection.
 *
 * The sweep runs FIRST, before any provider call (#193 review): a removal is
 * a revocation, and it must not wait on an embedding that can fail. Removing
 * one repository while adding another whose embed then fails still takes the
 * removed one out of the index.
 *
 * Every entry is validated before anything is written, so one bad entry
 * fails the pass without indexing any entry. That includes two entries that
 * derive the same `doc_id`: they would share one row, and the second would
 * silently overwrite the first. A bad entry does not block the sweep (#193
 * review): rows the allowlist dropped are still removed, and the bad entry
 * keeps the row it already had, from the last version that passed.
 *
 * **GitHub metadata comes after the sweep (#470).** With `metadataSource`
 * set, each valid entry that leaves its `description` or `topics` empty has
 * them read from the repository's metadata endpoint, and the owner's values
 * win where present. The reads run after the sweep, so a revocation never
 * waits on GitHub, and each is caught on its own: a failed read logs, keeps
 * that entry on its owner fields and moves to the next entry. A summary's
 * title and `doc_id` come from its name alone, so the metadata cannot change
 * which rows the sweep keeps. `abortSignal` covers the pass after the sweep:
 * an aborted run starts no further metadata read, store read or write (an
 * upsert already started finishes with its trailing-chunk cleanup), and the
 * sweep has already run.
 *
 * A dry run reads the stored rows and counts each entry as the apply would
 * (written, skipped or metadata-updated), with no provider call and no
 * write. It does read GitHub metadata, so its counts match the apply's.
 *
 * Two runs at once are not serialized: a run that has embedded an entry can
 * write it back after a second run, with an allowlist that omits it, has
 * swept it. That needs two runs from different allowlists at the same time
 * (the scheduled run and a local apply from another commit), and the next
 * run removes the row. `docs/AI.md` § Private repositories says not to
 * apply locally while a scheduled run is in flight.
 *
 * @param args - Database handle, the allowlist, `dryRun` to report
 * without writing, an optional `metadataSource` (no GitHub read without
 * one), `log` for a metadata fallback, and `abortSignal` to stop the pass
 * after the sweep (it also bounds each embed).
 * @returns What the pass did, or would have done on a dry run.
 * @throws `UnpublishableSummaryError` for an entry that fails validation, or
 * whatever the store or provider throws, or the signal's `AbortError` once
 * `abortSignal` has aborted.
 */
export async function syncPrivateRepoSummaries(args: {
  db: CorvusEmbeddingsDb
  summaries: readonly PrivateRepoSummary[]
  dryRun?: boolean
  abortSignal?: AbortSignal
  metadataSource?: PrivateRepoMetadataSource | null
  log?: (message: string) => void
}): Promise<PrivateSummarySyncTotals> {
  const { db, summaries, dryRun = false, metadataSource = null } = args
  const log = args.log ?? (() => {})
  const collection = CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION
  // Validate every entry, but let a bad one block only its own write: the
  // sweep below must still revoke what the allowlist dropped (#193 review).
  // An invalid entry keeps whatever row it already has (the last version
  // that passed), so its id and title are protected from the sweep.
  const chunks: CorvusChunk[] = []
  const entryFor = new Map<CorvusChunk, PrivateRepoSummary>()
  const refusals: string[] = []
  const protectedRows = new Set<string>()
  const rowKey = (docId: number, title: string | null) =>
    `${docId}\u0000${title}`
  const titleOf = (name: string) => `${name.trim()} (private repository)`
  for (const entry of summaries) {
    try {
      const chunk = chunkPrivateRepoSummary(entry)
      chunks.push(chunk)
      entryFor.set(chunk, entry)
    } catch (error) {
      if (!(error instanceof UnpublishableSummaryError)) throw error
      refusals.push(error.message)
      protectedRows.add(
        rowKey(privateRepoSummaryDocId(entry.name), titleOf(entry.name)),
      )
    }
  }
  const totals: PrivateSummarySyncTotals = {
    listed: summaries.length,
    written: 0,
    skipped: 0,
    metadataUpdated: 0,
    deleted: 0,
    metadataFetched: 0,
    metadataFallbacks: 0,
  }

  // Two entries that derive one `doc_id` would share a row, and the second
  // would silently overwrite the first: both are refused, and both keep
  // whatever row they already have.
  const claims = new Map<number, CorvusChunk[]>()
  for (const chunk of chunks) {
    claims.set(chunk.docId, [...(claims.get(chunk.docId) ?? []), chunk])
  }
  const valid: CorvusChunk[] = []
  for (const [docId, claimants] of claims) {
    if (claimants.length === 1) {
      valid.push(claimants[0])
      continue
    }
    refusals.push(
      `[corvus:private] refusing the allowlist: ` +
        `${claimants.map((chunk) => `"${chunk.title}"`).join(' and ')} ` +
        `derive doc_id ${docId}. Rename one, or remove the duplicate.`,
    )
    for (const chunk of claimants) protectedRows.add(rowKey(docId, chunk.title))
  }

  // Stale: an id no valid entry claims, or one whose stored title is not the
  // claiming entry's. The second is a removed repository whose name hashed
  // to the same id as a newly added one (#193 review); left in place, it
  // would stay retrievable whenever the new entry's embed failed.
  const titleFor = new Map(valid.map((chunk) => [chunk.docId, chunk.title]))
  const stale = [
    ...new Set(
      (await readIndexedSummaries(db))
        .filter(
          ({ docId, title }) =>
            titleFor.get(docId) !== title &&
            !protectedRows.has(rowKey(docId, title)),
        )
        .map(({ docId }) => docId),
    ),
  ]
  if (dryRun) {
    totals.deleted = stale.length
  } else {
    for (const docId of stale) {
      await deleteDocumentEmbeddings(db, collection, docId)
      totals.deleted += 1
    }
  }

  // A refused entry fails the pass after the sweep and before any write, so
  // no entry is indexed from an allowlist that holds a bad one.
  if (refusals.length > 0) {
    throw new UnpublishableSummaryError(refusals.join('\n'))
  }

  // GitHub fills only what the owner left empty, one entry at a time, and a
  // failure for one entry never reaches another (#470).
  const resolved: CorvusChunk[] = []
  for (const chunk of valid) {
    // A cancelled run goes no further (PR #527 review). A metadata read
    // already in flight ends on `fetchGithubJson`'s own timeout: the shared
    // request layer takes no signal.
    args.abortSignal?.throwIfAborted()
    const entry = entryFor.get(chunk)
    if (!metadataSource || !entry || ownerWroteBoth(entry)) {
      resolved.push(chunk)
      continue
    }
    try {
      const metadata = await fetchPrivateRepoMetadata(
        entry.name,
        metadataSource,
      )
      resolved.push(
        chunkPrivateRepoSummary(mergePrivateRepoMetadata(entry, metadata)),
      )
      totals.metadataFetched += 1
    } catch (error) {
      // The status, never the response body or URL: this line reaches a
      // public Actions log.
      const reason =
        error instanceof GithubHttpError
          ? `HTTP ${error.status}`
          : error instanceof Error
            ? error.name
            : 'unknown error'
      log(
        `[corvus:private] metadata read failed for "${entry.name.trim()}" ` +
          `(${reason}); using the owner-written fields`,
      )
      totals.metadataFallbacks += 1
      resolved.push(chunk)
    }
  }

  // A dry run classifies every entry the way a real run would, from reads
  // alone, so its counts line names what the apply will write (#193 review).
  for (const chunk of resolved) {
    args.abortSignal?.throwIfAborted()
    const stored = await readStoredChunks(db, collection, chunk.docId)
    if (isContentUnchanged([chunk], stored)) {
      if (!hasMetadataDrift([chunk], stored)) {
        totals.skipped += 1
        continue
      }
      if (dryRun) {
        totals.metadataUpdated += 1
        continue
      }
      // Checked again right before each write, after the read it follows
      // (PR #527).
      args.abortSignal?.throwIfAborted()
      await updateDocumentMetadata(
        db,
        collection,
        chunk.docId,
        chunk.visibility,
        chunk.publishedAt,
        chunk.sourceUrl,
      )
      totals.metadataUpdated += 1
      continue
    }
    if (dryRun) {
      totals.written += 1
      continue
    }
    const [embedding] = await embedChunks([chunk.content], {
      abortSignal:
        args.abortSignal ?? AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
    })
    // After the embed, before the write. The upsert and its trailing-chunk
    // cleanup then complete as a pair, so a row is never left half-updated.
    args.abortSignal?.throwIfAborted()
    await upsertChunk(db, chunk, embedding, getEmbeddingModelId())
    await deleteTrailingChunks(db, collection, chunk.docId, 1)
    totals.written += 1
  }
  return totals
}
