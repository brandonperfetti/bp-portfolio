import { sql } from '@payloadcms/db-postgres'

import {
  type ApprovedAccount,
  UnpublishableAccountError,
  approvedAccountDocId,
  approvedAccountRowTitle,
  chunkApprovedAccount,
} from '@/lib/ai/approvedAccounts'
import {
  CORVUS_APPROVED_ACCOUNT_COLLECTION,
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

/** What one account pass did. */
export interface ApprovedAccountSyncTotals {
  /** Entries on the allowlist. */
  listed: number
  /** Accounts embedded and written. */
  written: number
  /** Accounts whose stored text already matched — no provider call. */
  skipped: number
  /** Accounts whose source link alone changed — updated without re-embedding. */
  metadataUpdated: number
  /** Account documents removed because they left the allowlist. */
  deleted: number
}

/**
 * Every account document in the index, with the title its row holds.
 *
 * @param db - Payload's drizzle instance.
 * @returns One `{ docId, title }` per distinct stored document.
 */
async function readIndexedAccounts(
  db: CorvusEmbeddingsDb,
): Promise<Array<{ docId: number; title: string }>> {
  const result = await db.execute(sql`
    SELECT DISTINCT "doc_id", "title"
    FROM "corvus_embeddings"
    WHERE "collection" = ${CORVUS_APPROVED_ACCOUNT_COLLECTION}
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
 * Bring the `approved-account` collection in line with the allowlist (#559).
 *
 * @remarks The private-summary pass's order and guarantees
 * (`privateRepoSummariesSync.ts`), without its GitHub metadata step:
 *
 * - **Validate every entry first.** A refused entry, or two entries that
 *   derive one `doc_id`, fail the pass before any write, and each keeps the
 *   row it already had.
 * - **Sweep before any provider call.** The allowlist is code and cannot be
 *   partially read, so a stored account it no longer names was removed on
 *   purpose, and removing an account is a revocation that must not wait on
 *   an embedding. A row whose title is not the claiming entry's is stale too.
 * - **Embed only what changed.** An unchanged account costs nothing; a moved
 *   `sourceUrl` alone is a metadata update.
 *
 * A dry run counts what the apply would do, with no provider call and no
 * write. Two runs at once are not serialized, as `docs/AI.md` § Private
 * repositories says of the summary pass this one runs beside.
 *
 * @param args - Database handle, the allowlist, `dryRun`, and `abortSignal`
 * to stop the pass after the sweep (it also bounds each embed).
 * @returns What the pass did, or would have done on a dry run.
 * @throws {@link UnpublishableAccountError} for a refused entry, whatever
 * the store or provider throws, or the signal's error once aborted.
 */
export async function syncApprovedAccounts(args: {
  db: CorvusEmbeddingsDb
  accounts: readonly ApprovedAccount[]
  dryRun?: boolean
  abortSignal?: AbortSignal
}): Promise<ApprovedAccountSyncTotals> {
  const { db, accounts, dryRun = false } = args
  const collection = CORVUS_APPROVED_ACCOUNT_COLLECTION
  const rowKey = (docId: number, title: string | null) =>
    `${docId}\u0000${title}`
  const chunks: CorvusChunk[] = []
  const refusals: string[] = []
  const protectedRows = new Set<string>()
  for (const entry of accounts) {
    try {
      chunks.push(chunkApprovedAccount(entry))
    } catch (error) {
      if (!(error instanceof UnpublishableAccountError)) throw error
      refusals.push(error.message)
      if (typeof entry.slug === 'string' && typeof entry.title === 'string') {
        protectedRows.add(
          rowKey(
            approvedAccountDocId(entry.slug),
            approvedAccountRowTitle(entry.title),
          ),
        )
      }
    }
  }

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
      `[corvus:accounts] refusing the allowlist: ` +
        `${claimants.map((chunk) => `"${chunk.title}"`).join(' and ')} ` +
        `derive doc_id ${docId}. Rename one slug, or remove the duplicate.`,
    )
    for (const chunk of claimants) protectedRows.add(rowKey(docId, chunk.title))
  }

  const totals: ApprovedAccountSyncTotals = {
    listed: accounts.length,
    written: 0,
    skipped: 0,
    metadataUpdated: 0,
    deleted: 0,
  }

  const titleFor = new Map(valid.map((chunk) => [chunk.docId, chunk.title]))
  const stale = [
    ...new Set(
      (await readIndexedAccounts(db))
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

  if (refusals.length > 0) {
    throw new UnpublishableAccountError(refusals.join('\n'))
  }

  for (const chunk of valid) {
    args.abortSignal?.throwIfAborted()
    const stored = await readStoredChunks(db, collection, chunk.docId)
    if (isContentUnchanged([chunk], stored)) {
      if (!hasMetadataDrift([chunk], stored)) {
        totals.skipped += 1
        continue
      }
      if (!dryRun) {
        args.abortSignal?.throwIfAborted()
        await updateDocumentMetadata(
          db,
          collection,
          chunk.docId,
          chunk.visibility,
          chunk.publishedAt,
          chunk.sourceUrl,
        )
      }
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
    args.abortSignal?.throwIfAborted()
    await upsertChunk(db, chunk, embedding, getEmbeddingModelId())
    await deleteTrailingChunks(db, collection, chunk.docId, 1)
    totals.written += 1
  }
  return totals
}
