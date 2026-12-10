import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  PayloadRequest,
} from 'payload'

import {
  corvusTransaction,
  queueCorvusAfterCommit,
} from '@/hooks/corvusAfterCommit'
import {
  type CorvusCollectionSlug,
  type CorvusDraftedCollectionSlug,
  hasCorvusDrafts,
  visibilityOf,
} from '@/lib/ai/chunking'
import {
  type CorvusEmbeddingsDb,
  deleteDocumentEmbeddings,
  syncDocumentEmbeddings,
  tightenEmbeddingAccess,
} from '@/lib/ai/embeddingsStore'
import {
  EmbeddingSourceChangedError,
  guardEmbeddingSource,
  guardTechStackSummary,
  guardFlatEmbeddingSource,
} from '@/lib/ai/embeddingSourceGuard'
import { refreshTechStackSummary } from '@/lib/ai/techStackSummarySync'
import {
  type Deadline,
  createDeadline,
  withDeadline,
} from '@/lib/ai/withDeadline'

/**
 * Makes a restrictive publish-state change atomic with the source update.
 * The committed source is reloaded for the separate, potentially slow refresh.
 *
 * @remarks A project has no `access` or `publishedAt` (#581): its rows are
 * always public and undated, so only its publish state is read, and there is
 * nothing to tighten.
 */
async function protectChangedDocument(
  req: PayloadRequest,
  collection: CorvusDraftedCollectionSlug,
  id: number,
  isDraftOutput: boolean,
): Promise<boolean> {
  const transaction = await corvusTransaction(req)
  if (!transaction) return true
  const db = transaction.session.db as unknown as CorvusEmbeddingsDb
  const published = (await req.payload.db.findOne({
    collection,
    where: { id: { equals: id } },
    select:
      collection === 'projects'
        ? { _status: true }
        : { _status: true, access: true, publishedAt: true },
    req,
  })) as HookDoc | null
  if (!published || !isPublished(published)) {
    await deleteDocumentEmbeddings(db, collection, id)
    return true
  }
  if (isDraftOutput) return false
  if (collection === 'projects') return true
  const date = published.publishedAt
  await tightenEmbeddingAccess(
    db,
    collection,
    id,
    visibilityOf(published),
    typeof date === 'string' && date ? date : null,
  )
  return true
}

/**
 * The one collection whose write also re-emits a derived summary chunk (#165).
 *
 * @remarks A per-row hook cannot refresh a summary of ALL rows — it is handed
 * one `doc` — so the summary gets its own step, which re-reads the collection.
 * Named here rather than inlined so the two hooks below agree about it and so
 * the condition is greppable from the summary's own module.
 */
const SUMMARY_SOURCE_COLLECTION: CorvusCollectionSlug = 'tech-stack'

/**
 * Wall-clock bound on the provider call a single content save may trigger.
 *
 * @remarks Shorter than the read path's budget: this one sits in the admin
 * editor's save request, and a hung provider must not wedge it (research §3.7,
 * non-negotiable 5). When the signal fires, the embed rejects, the hook logs,
 * and the save completes with a stale row that the backfill repairs.
 */
export const HOOK_EMBEDDING_TIMEOUT_MS = 8_000

/** The document shape both hooks read; deliberately structural, not per-collection. */
type HookDoc = Record<string, unknown> & { id?: unknown; _status?: unknown }

const isPublished = (doc: HookDoc | null | undefined): boolean =>
  doc?._status === 'published'

/**
 * The embedded collections whose drafts autosave (`versions.drafts.autosave`).
 *
 * @remarks Pinned against the collection configs by test, so a collection
 * that gains or loses autosave cannot drift from it.
 */
export const AUTOSAVE_COLLECTIONS: ReadonlySet<CorvusCollectionSlug> = new Set([
  'pages',
  'posts',
])

/**
 * Is this save an autosave tick?
 *
 * @remarks Posts run `versions.drafts.autosave` at a 100ms interval, so
 * `afterChange` fires constantly while someone types. Autosave writes a DRAFT
 * version, so the published-status guard below already catches the common
 * case; this is the explicit belt to that braces, and it keeps working if
 * Payload ever autosaves a published doc directly. Payload puts the flag on
 * `req.query.autosave`.
 *
 * @param req - The Payload request.
 * @returns `true` when the write came from autosave.
 */
export function isAutosaveRequest(req: unknown): boolean {
  const query = (req as { query?: Record<string, unknown> } | null)?.query
  const flag = query?.autosave
  return flag === true || flag === 'true'
}

/**
 * Is this draft write sitting on top of a document whose published version
 * still serves?
 *
 * @remarks "Save draft" on a published Post or Page (#208 review) fires
 * `afterChange` with `doc._status: 'draft'`, the same shape as an unpublish,
 * but Payload writes only a new version: the collection's own row stays
 * published and keeps serving. Treated as an unpublish, that save deleted the
 * live document's embeddings until its next publish or backfill.
 *
 * The flag that tells them apart, `?draft=true`, is not readable here: the
 * hook receives no `draft` argument, and a Local-API `draft: true` never
 * reaches `req.query` (docs/PAYLOAD.md § Local API gotchas). So it asks the
 * collection row directly, on this request's transaction (`req` is
 * forwarded): after a draft save that row is still `published`; after an
 * unpublish this same transaction has already set it to `draft`.
 *
 * It reads through the database adapter (`payload.db.findOne`), not
 * `payload.findByID`: the Local API operation calls `killTransaction(req)`
 * when it fails, which rolls back the save this hook is running inside and
 * lets it report success anyway (#208 review). The adapter call takes `req`
 * for the transaction and does nothing else on failure.
 *
 * A database error throws {@link DraftLookupError}, which the hook rethrows
 * instead of swallowing. The error happened inside the save's own
 * transaction, so the save cannot be trusted to commit; failing it loudly is
 * the honest outcome, where the hook's usual fail-open would report a save
 * that may not have happened.
 *
 * **Not raced against the hook's deadline**, deliberately (#208 re-review).
 * A read on the save's transaction cannot be abandoned: the save's COMMIT
 * queues behind it on the same connection, so a race would bound nothing,
 * and a failure arriving after the race had settled would be swallowed while
 * PostgreSQL turned the COMMIT into a ROLLBACK the caller never sees. It is a
 * primary-key read on the transaction the save is already using, so it is
 * bounded exactly as the save's own statements are.
 *
 * With no adapter `findOne` (not Postgres; a test double without one), it
 * answers `false`.
 *
 * @param req - The Payload request of the save.
 * @param collection - The collection the hook is wired onto.
 * @param id - The saved document's id.
 * @returns `true` only when the collection row is verifiably published.
 * @throws {@link DraftLookupError} when the lookup itself fails.
 */
async function isDraftOverPublished(
  req: unknown,
  collection: CorvusCollectionSlug,
  id: number,
): Promise<boolean> {
  const db = (req as { payload?: { db?: { findOne?: unknown } } } | null)
    ?.payload?.db
  if (typeof db?.findOne !== 'function') return false
  let row: HookDoc | null
  try {
    row = (await (
      db.findOne as (args: Record<string, unknown>) => Promise<unknown>
    ).call(db, {
      collection,
      where: { id: { equals: id } },
      select: { _status: true },
      req,
    })) as HookDoc | null
  } catch (error) {
    throw new DraftLookupError(collection, id, error)
  }
  return isPublished(row)
}

/**
 * The draft-over-published lookup failed inside the save's transaction.
 *
 * @remarks The one error the afterChange hook does not swallow; see
 * {@link isDraftOverPublished}.
 */
class DraftLookupError extends Error {
  constructor(collection: string, id: number, cause: unknown) {
    super(
      `[corvus] could not read ${collection}#${id}'s published status; ` +
        `failing the save rather than reporting one that may not commit`,
      { cause },
    )
    this.name = 'DraftLookupError'
  }
}

/**
 * Payload's drizzle handle, or `null` when the adapter is not Postgres.
 *
 * @param payload - The Payload instance from `req`.
 * @returns The drizzle instance, or `null`.
 */
function drizzleOf(payload: unknown): CorvusEmbeddingsDb | null {
  const db = (payload as { db?: { drizzle?: unknown } } | null)?.db?.drizzle
  return db && typeof (db as CorvusEmbeddingsDb).execute === 'function'
    ? (db as CorvusEmbeddingsDb)
    : null
}

/**
 * Logs a failed refresh and lets the save complete, except a failed
 * draft-status lookup, which fails the save (see `isDraftOverPublished`).
 *
 * @param payload - The Payload instance whose logger records the failure.
 * @param error - What the refresh threw.
 * @param collection - The collection being refreshed.
 */
function failOpen(
  payload: Pick<PayloadRequest['payload'], 'logger'>,
  error: unknown,
  collection: CorvusCollectionSlug,
): void {
  if (error instanceof DraftLookupError) throw error
  payload.logger.error(
    `[corvus] embedding refresh failed for ${collection}; leaving the ` +
      `existing rows in place (payload run scripts/backfill-corvus-embeddings.ts repairs it): ${String(error)}`,
  )
}

/**
 * afterChange hook keeping one collection's Corvus embeddings fresh (#82).
 *
 * @remarks Refresh is hook-driven, not scheduled, which is what discharges
 * #82's "published-content edits reflect in retrieval without a redeploy" AC.
 * Five behaviors are load-bearing, and each one exists because of a specific
 * failure it prevents:
 *
 * - **`context.disableRevalidate` is honoured**, exactly as the revalidation
 *   hooks beside this one do. The e2e seed and any bulk import set it, so a
 *   seed run spends no provider dollars and takes no provider latency. A
 *   project's withdrawal is the exception (#581): it still deletes the rows,
 *   because the index must follow the stored publish state.
 * - **Drafts, unpublished docs, and autosave ticks are skipped.** Without
 *   this, a 100ms autosave interval would embed on every keystroke batch. The
 *   autosave guard runs BEFORE the unpublish branch: an autosave on a
 *   published document presents exactly the published → draft shape that
 *   branch deletes on, so checking it second deleted a live document's
 *   embeddings on an ordinary keystroke.
 * - **Unchanged content is skipped before the provider is called**, by
 *   `content_hash` comparison inside `syncDocumentEmbeddings`. The common save
 *   is one indexed SELECT and nothing else. The one thing that skip must NOT
 *   swallow is a change to `visibility` or `published_at`: those are stored
 *   per-row and are what retrieval filters on, so the store repairs them with a
 *   plain UPDATE (still no provider call) and reports `metadataUpdated`, which
 *   is logged distinctly below.
 * - **An unpublish DELETES the document's rows.** Unpublishing must remove
 *   content from retrieval, not merely stop refreshing it — otherwise
 *   unpublishing an article leaves Corvus still quoting it. Inside a
 *   transaction, `protectChangedDocument` reads the stored collection row and
 *   deletes the rows of a Page, Post or Project that is no longer published,
 *   in that same transaction, so a failed delete fails the unpublish. The
 *   `previousDoc` → `doc` transition below (published → not published, as
 *   `revalidatePost` detects it) is the delete for a write with no
 *   transaction; Projects refuse such an unpublish outright
 *   (`refuseDraftWithoutTransaction`, #581). Every after-commit refresh, and
 *   a project's refresh with no transaction, checks its source row before
 *   each statement (`guardEmbeddingSource` for Pages and Posts, the row's
 *   `xmin` for the rest), so a concurrent unpublish wins. Only Posts and Pages
 *   autosave, so only there does `?autosave=true` skip the hook.
 * - **A provider outage does not fail a content save.** Refresh failures are
 *   logged and the backfill can repair stale rows. Transaction checks and
 *   access restrictions can fail the save when its index safety cannot be
 *   established. See also the draft-status lookup in `isDraftOverPublished`.
 * - **A draft saved over a published document deletes nothing** (#208): the
 *   collection row is still published and still serving.
 * - **The stored document is chunked, never the hook's `doc`** (#468): an
 *   update's `select` projection reaches this hook, and a document chunked
 *   without its body loses its rows while it is still published. See
 *   `refreshStored`.
 *
 * - **On `tech-stack` only, the daily-driver summary is re-emitted** after the
 *   per-row sync and inside the same `try` (#165). A per-row hook cannot
 *   refresh a summary of all rows, so this step re-reads the collection and
 *   re-composes one chunk carrying the whole `daily` tier. It is inside the
 *   existing `try` on purpose: a failure logs and leaves the stale summary,
 *   and never fails the save. The production refresh reads after PostgreSQL confirms
 *   the commit, so both the row and the summary reflect committed content.
 *
 * The provider call is awaited rather than fired and forgotten, bounded by
 * {@link HOOK_EMBEDDING_TIMEOUT_MS}: a floating promise in a serverless
 * function is not guaranteed to run at all, and an awaited-but-bounded call
 * has a knowable worst case.
 *
 * **ONE deadline, for the sync and summary steps.** The bound above is
 * shared by these steps, not given to each, so a single
 * {@link createDeadline} call is made once, after the draft-status read and
 * the unpublish delete (neither is under it: see `isDraftOverPublished`),
 * cancelled in a `finally`, and shared by the per-row sync and the summary
 * re-emit. Giving
 * the summary step a second, independent timeout would silently double the
 * steps' worst case while this docblock went on naming one
 * constant. Each step gets the signal AND is raced against it through
 * {@link withDeadline}, because the signal alone only reaches `embedChunks` —
 * the drizzle statements and `refreshTechStackSummary`'s `payload.find` over
 * the whole collection take no signal, and on a slow database the `find` is
 * the likelier stall than the provider. So these steps together wait at most
 * {@link HOOK_EMBEDDING_TIMEOUT_MS}, once, whatever the step count.
 *
 * **The deadline does not bound the whole save (#461).** After a commit, the
 * commit-status query in `corvusAfterCommit`, the flat collections' row guard
 * and the read of the committed document also run before it starts. A database
 * that stalls there holds the save response after the content is committed.
 *
 * @param collection - Which embedded collection this hook is wired onto.
 * @returns An `afterChange` hook.
 */
export const refreshCorvusEmbeddings = (
  collection: CorvusCollectionSlug,
): CollectionAfterChangeHook => {
  // Only a collection that autosaves can produce an autosave tick. Projects
  // do not (#581), so a request flagged `?autosave=true` is an ordinary save
  // there and still reaches the unpublish delete.
  const isAutosaveTick = (req: unknown) =>
    AUTOSAVE_COLLECTIONS.has(collection) && isAutosaveRequest(req)
  const refresh = async (
    { doc, previousDoc, req }: Parameters<CollectionAfterChangeHook>[0],
    afterCommit = false,
    guardedDb?: CorvusEmbeddingsDb,
  ) => {
    const { payload, context } = req
    if (context?.disableRevalidate) return doc

    // Declared out here so the `finally` can cancel the timer on EVERY exit —
    // including the early returns inside the `try` — rather than leaving it
    // pending for the rest of the budget in a serverless function.
    let deadline: Deadline | null = null
    try {
      const current = doc as HookDoc
      // A row-guarded handle wins; otherwise a committed Page or Post write
      // checks its source row's publish state before each statement.
      const db =
        guardedDb ??
        (afterCommit && (collection === 'pages' || collection === 'posts')
          ? guardEmbeddingSource(payload.db.drizzle, collection, current)
          : drizzleOf(payload))
      if (!db) return doc

      const previous = previousDoc as HookDoc | undefined
      const docId = Number(current?.id)
      if (!Number.isFinite(docId)) return doc

      // FIRST — before the unpublish branch, not after it. Payload autosave
      // writes a DRAFT version of a still-PUBLISHED document and fires
      // `afterChange` with `doc._status: 'draft'` against a
      // `previousDoc._status: 'published'`, which is byte-identical to a real
      // unpublish. With this guard second, every autosave tick on a published
      // post ran the delete branch below and wiped the live document's
      // embeddings while the published version was still serving them. The
      // ordering is the fix, so it is load-bearing: do not move this back.
      if (isAutosaveTick(req)) return doc

      // A draft saved over a still-published document changes nothing a
      // reader can see, so it must not reach the unpublish branch or the
      // store's draft rule below, both of which delete the live rows.
      if (
        current?._status === 'draft' &&
        (await isDraftOverPublished(req, collection, docId))
      ) {
        return doc
      }

      // Unpublish (published → draft), detected exactly as revalidatePost
      // detects it. Delete first and return: an unpublished doc is not
      // embeddable, so falling through would only re-derive the same delete.
      if (isPublished(previous) && !isPublished(current)) {
        await deleteDocumentEmbeddings(db, collection, docId)
        payload.logger.info(
          `[corvus] unpublished ${collection}#${docId}: embeddings deleted`,
        )
        return doc
      }

      // ONE deadline, created here and shared by every timed
      // step below — see the docblock. `withDeadline` is what extends it over
      // the work the signal cannot reach (drizzle statements; the summary's
      // `find`); the signal itself is still passed in so the provider call
      // aborts at the source rather than merely being abandoned.
      deadline = createDeadline(HOOK_EMBEDDING_TIMEOUT_MS)

      const result = await withDeadline(
        syncDocumentEmbeddings({
          db,
          collection,
          doc: current,
          abortSignal: deadline.signal,
        }),
        deadline.signal,
      )

      if (result.metadataUpdated > 0) {
        // Logged distinctly from a re-embed: this path spends NO provider
        // dollars and is how a public → gated flip (or a re-date) takes effect
        // immediately rather than waiting for an unrelated body edit.
        payload.logger.info(
          `[corvus] embedding metadata corrected for ${collection}#${docId}: ` +
            `rows=${result.metadataUpdated} (visibility/published_at, no re-embed)`,
        )
      } else if (!result.skipped) {
        payload.logger.info(
          `[corvus] embeddings refreshed for ${collection}#${docId}: ` +
            `written=${result.written} deleted=${result.deleted}`,
        )
      }

      // #165 — the daily-driver summary, AFTER the per-row sync and INSIDE
      // this same `try`. Both halves of that placement are load-bearing:
      //
      // - After, because the summary is a view of the collection this save
      //   just changed; composing it first would embed the previous tier.
      // - Inside, and NOT in a second try/catch of its own, because this
      //   hook's refresh work is fail-open. A failure to rebuild
      //   the summary therefore lands in the `catch` below, logs, and leaves
      //   the STALE summary row in place — a content save can never fail on
      //   it, and the backfill is the repair path exactly as it is for every
      //   other failure here.
      //
      // `context.disableRevalidate` is honoured by the guard at the top of the
      // hook, so the e2e seed and bulk imports still spend nothing. And the
      // ordinary save spends nothing either: `isContentUnchanged` compares
      // `content_hash` before the provider is called, so editing a
      // technology's `notes` re-composes the same line of names and makes zero
      // embedding calls. The cost of this step on a no-op save is one `find`
      // over ~50 rows plus one indexed SELECT. In the production hook the
      // read runs after the save commits.
      //
      // It shares `deadline` with the per-row sync above rather than starting
      // its own: the two steps have one budget, so whatever the per-row
      // step already spent comes out of this step's budget. Note the two
      // returns UPSTREAM of here — the autosave guard and the unpublish branch
      // — skip this step entirely. Inert today, because `tech-stack` is
      // draft-free and neither fires for it; if the collection ever gains
      // drafts, the summary would stop refreshing on unpublish, which is the
      // same tier-shrinks direction the `afterDelete` mirror exists to cover.
      if (collection === SUMMARY_SOURCE_COLLECTION) {
        const summaryDb = afterCommit
          ? await withDeadline(
              guardTechStackSummary(payload.db.drizzle),
              deadline.signal,
            )
          : db
        await withDeadline(
          refreshTechStackSummary({
            payload,
            db: summaryDb,
            req,
            abortSignal: deadline.signal,
          }),
          deadline.signal,
        )
      }
    } catch (error) {
      // NEVER throw (but for a failed draft-status lookup): a provider outage
      // or a database hiccup must not fail the content save. The stale row
      // stays; the backfill script repairs it.
      failOpen(payload, error, collection)
    } finally {
      deadline?.done()
    }

    return doc
  }

  /**
   * Refreshes from the stored document, never from the hook's `doc` (#468).
   *
   * @remarks An update's `select` is applied in `afterRead`, before this hook
   * runs, so `doc` holds only the fields the caller asked for. Chunked as it
   * is, a Page without `layout` or a Post without `content` yields no chunks,
   * and the store deletes the rows of a document that is still published. So
   * every path reads the document back in full first; Pages, Posts and
   * Projects read the published view (`draft: false`), the collection row a
   * reader is served.
   * A document that is gone is deleted from the index, as an afterDelete would.
   *
   * @param args - The hook's arguments, `req` already the one to refresh under.
   * @param id - The saved document's id, already checked to be a number.
   * @param afterCommit - Whether the content transaction has committed.
   * @param guardedDb - A row-guarded handle: a flat collection's or a
   * project's, after a commit or with no transaction.
   */
  const refreshStored = async (
    args: Parameters<CollectionAfterChangeHook>[0],
    id: number,
    afterCommit: boolean,
    guardedDb?: CorvusEmbeddingsDb,
  ) => {
    const { doc, req } = args
    const current = await req.payload.findByID({
      collection,
      id,
      depth: 1,
      overrideAccess: true,
      disableErrors: true,
      ...(hasCorvusDrafts(collection) ? { draft: false } : {}),
    })
    if (!current) {
      await deleteCorvusEmbeddings(collection)({
        collection: args.collection,
        context: req.context,
        doc,
        id,
        req,
      })
      return
    }
    await refresh({ ...args, doc: current }, afterCommit, guardedDb)
  }

  /**
   * The refresh of a write with no transaction to wait for.
   *
   * @remarks A failed read never fails the save. For Pages, Posts and Projects
   * it fails closed: the save may have unpublished the document or dated it
   * into the future, and only the read could show it, so the document's rows are
   * removed rather than left publicly eligible (the transactional path makes
   * those changes inside the transaction for the same reason). The next save
   * or the backfill restores them. A draft-free collection has no such state
   * and keeps its rows. With no transaction there is none for the read to
   * kill. The hook returns Payload's own `doc`, so the response keeps the
   * caller's projection.
   *
   * **A project's row is guarded here (#581).** Both callers reach here with
   * no transaction: `req.transactionID` absent, or a promise that resolves to
   * none, which is the only case in which `queueCorvusAfterCommit` declines
   * (an inactive session throws instead). The write has committed, so a
   * project's revision (`xmin`) is captured before the read and checked before
   * each statement, as after a commit, and a concurrent unpublish wins;
   * Projects also refuse a withdrawal without a transaction
   * (`refuseDraftWithoutTransaction`). Pages and Posts keep their pre-#581
   * unguarded write here: the Postgres retrieval tier drives this path with
   * synthetic posts that have no source row, and moving them is its own
   * change.
   *
   * The fail-closed cleanup after a failed read runs under the same guard
   * when one was captured. If a later save has moved the project's row, that
   * save owns its embeddings and may already have refreshed them, so the
   * cleanup steps aside instead of deleting its rows. When the revision
   * itself could not be read there is no guard to run under, so a project's
   * rows are left as they are rather than deleted unguarded (#591): a save
   * on this path never carries a withdrawal, since one without a transaction
   * is refused, so the rows can be stale but never newly withdrawn.
   *
   * @param args - The hook's arguments.
   */
  const refreshNow = async (args: Parameters<CollectionAfterChangeHook>[0]) => {
    const { doc, req } = args
    const id = Number(doc?.id)
    if (!Number.isFinite(id)) return doc
    let guardedDb: CorvusEmbeddingsDb | undefined
    let revisionUnread = false
    try {
      // A row that is already gone yields no guard; the read below then finds
      // nothing and deletes the rows.
      if (collection === 'projects') {
        try {
          guardedDb =
            (await guardFlatEmbeddingSource(
              req.payload.db.drizzle,
              collection,
              id,
            )) ?? undefined
        } catch (error) {
          revisionUnread = true
          throw error
        }
      }
      await refreshStored(args, id, false, guardedDb)
    } catch (error) {
      if (revisionUnread) {
        req.payload.logger.error(
          `[corvus] could not read ${collection}#${id}'s revision after its ` +
            `save; its embeddings were left in place, since an unguarded ` +
            `cleanup could remove a later save's rows (payload run scripts/backfill-corvus-embeddings.ts refreshes them): ${String(error)}`,
        )
        return doc
      }
      if (!(error instanceof DraftLookupError) && hasCorvusDrafts(collection)) {
        const db = guardedDb ?? drizzleOf(req.payload)
        if (!db) return doc
        try {
          await deleteDocumentEmbeddings(db, collection, id)
          req.payload.logger.error(
            `[corvus] could not read ${collection}#${id} after its save; its ` +
              `embeddings were removed (payload run scripts/backfill-corvus-embeddings.ts restores them): ${String(error)}`,
          )
        } catch (deleteError) {
          if (deleteError instanceof EmbeddingSourceChangedError) {
            req.payload.logger.warn(
              `[corvus] could not refresh ${collection}#${id} after its save; a ` +
                `later save owns its embeddings, so they were left in place: ${String(error)}`,
            )
            return doc
          }
          req.payload.logger.error(
            `[corvus] could not read ${collection}#${id} after its save, nor ` +
              `remove its embeddings; rows that may now be withdrawn remain ` +
              `(payload run scripts/backfill-corvus-embeddings.ts -- --drop-orphans repairs them): ` +
              `read: ${String(error)}; delete: ${String(deleteError)}`,
          )
        }
        return doc
      }
      failOpen(req.payload, error, collection)
    }
    return doc
  }

  /**
   * A project's withdrawal, kept under `context.disableRevalidate` (#581).
   *
   * @remarks The flag lets trusted server code skip refresh work, but a
   * project's Corvus rows must follow its stored publish state whatever the
   * caller suppresses. Inside a transaction the stored row decides, as on the
   * ordinary path (`protectChangedDocument`, which also keeps a draft saved
   * over a live project). With none there is nothing to withdraw: Projects
   * refuse any status but `published` without a transaction
   * (`refuseDraftWithoutTransaction`), and the hook's `doc` cannot say
   * otherwise, since a `select` projection may have dropped its `_status`.
   *
   * @param args - The hook's arguments.
   */
  const withdrawSuppressed = async (
    args: Parameters<CollectionAfterChangeHook>[0],
  ) => {
    const { doc, req } = args
    const id = Number(doc?.id)
    if (!Number.isFinite(id)) return
    if (await corvusTransaction(req)) {
      await protectChangedDocument(req, 'projects', id, true)
    }
  }

  return async (args) => {
    const { doc, req } = args
    if (req.context?.disableRevalidate) {
      if (collection === 'projects') await withdrawSuppressed(args)
      return doc
    }
    if (isAutosaveTick(req)) return doc
    if (!req.transactionID) return refreshNow(args)
    const id = Number(doc?.id)
    if (!Number.isFinite(id)) return doc
    if (
      hasCorvusDrafts(collection) &&
      !(await protectChangedDocument(
        req,
        collection,
        id,
        doc._status === 'draft',
      ))
    )
      return doc
    const committedReq = {
      ...req,
      context: { ...req.context },
      transactionID: undefined,
    }
    const queued = await queueCorvusAfterCommit(
      req,
      `${collection}:${id}`,
      async () => {
        // Pages and Posts take the publish-state guard inside `refresh`; the
        // rest, Projects included (#581), guard their row's revision: any
        // write moves `xmin`, publish state included.
        const guardedDb =
          collection === 'pages' || collection === 'posts'
            ? undefined
            : await guardFlatEmbeddingSource(
                req.payload.db.drizzle,
                collection,
                id,
              )
        if (guardedDb === null) return
        await refreshStored({ ...args, req: committedReq }, id, true, guardedDb)
      },
    )
    return queued ? doc : refreshNow(args)
  }
}

/**
 * afterDelete companion to {@link refreshCorvusEmbeddings}.
 *
 * @remarks The refresh work never throws, for the same reason: its failure must
 * not fail the delete. The row delete of a transactional delete is different: it
 * runs on the content transaction, so its error fails the delete. The asymmetry with the afterChange path is that a
 * failed delete leaves content in the index that no longer exists on the site,
 * so it logs at error level and names the repair path explicitly.
 *
 * The deadline's scope depends on the path. With no transaction, the row delete
 * and the summary re-emit share one {@link HOOK_EMBEDDING_TIMEOUT_MS}, for the
 * reason {@link refreshCorvusEmbeddings} gives. In a transaction, the row delete
 * runs before the commit with no deadline, and only the `tech-stack` summary
 * has one, started after the commit-status query. Neither bounds the whole
 * delete (#461).
 *
 * @param collection - Which embedded collection this hook is wired onto.
 * @returns An `afterDelete` hook.
 */
export const deleteCorvusEmbeddings = (
  collection: CorvusCollectionSlug,
): CollectionAfterDeleteHook => {
  // A deleted project's rows go whatever the caller suppresses (#581): the
  // flag skips refresh work, and a project's index must follow its stored
  // state. Its delete is one indexed statement with no provider call.
  const suppressed = (req: PayloadRequest) =>
    Boolean(req.context?.disableRevalidate) && collection !== 'projects'
  const remove = async (
    { doc, req }: Parameters<CollectionAfterDeleteHook>[0],
    afterCommit = false,
  ) => {
    const { payload } = req
    if (suppressed(req)) return doc

    let deadline: Deadline | null = null
    try {
      const db = drizzleOf(payload)
      if (!db) return doc

      const docId = Number((doc as HookDoc)?.id)
      if (!Number.isFinite(docId)) return doc

      // One deadline for the steps below: the re-emit, and the row delete when
      // there was no transaction to run it in.
      deadline = createDeadline(HOOK_EMBEDDING_TIMEOUT_MS)

      if (!afterCommit) {
        await withDeadline(
          deleteDocumentEmbeddings(db, collection, docId),
          deadline.signal,
        )
        payload.logger.info(
          `[corvus] embeddings deleted for ${collection}#${docId}`,
        )
      }

      // #165 — a deleted technology can SHRINK the daily-driver tier, and a
      // summary that still names it is worse than a stale one: Corvus would
      // cite `/tech` for a technology the page no longer lists. So the
      // re-emit runs here too, after the row's own delete and inside the same
      // never-throw `try`. When the last daily driver goes, the composer
      // returns no chunk and the sync DELETES the summary row rather than
      // embedding an empty tier — see `syncTechStackSummaryEmbeddings`.
      if (collection === SUMMARY_SOURCE_COLLECTION) {
        const summaryDb = afterCommit
          ? await withDeadline(
              guardTechStackSummary(payload.db.drizzle),
              deadline.signal,
            )
          : db
        await withDeadline(
          refreshTechStackSummary({
            payload,
            db: summaryDb,
            req,
            abortSignal: deadline.signal,
          }),
          deadline.signal,
        )
      }
    } catch (error) {
      payload.logger.error(
        `[corvus] embedding delete failed for ${collection}; stale rows may ` +
          `remain (payload run scripts/backfill-corvus-embeddings.ts -- --drop-orphans ` +
          `repairs it): ${String(error)}`,
      )
    } finally {
      deadline?.done()
    }

    return doc
  }

  return async (args) => {
    const { doc, req } = args
    if (suppressed(req)) return doc
    if (!req.transactionID) return remove(args)
    const id = Number(doc?.id)
    if (!Number.isFinite(id)) return doc
    const transaction = await corvusTransaction(req)
    if (transaction) {
      await deleteDocumentEmbeddings(
        transaction.session.db as unknown as CorvusEmbeddingsDb,
        collection,
        id,
      )
      if (collection !== SUMMARY_SOURCE_COLLECTION) return doc
    }
    const committedReq = {
      ...req,
      context: { ...req.context },
      transactionID: undefined,
    }
    const queued = await queueCorvusAfterCommit(
      req,
      `${collection}:${id}`,
      async () => {
        await remove({ ...args, req: committedReq }, true)
      },
    )
    return queued ? doc : remove(args)
  }
}
