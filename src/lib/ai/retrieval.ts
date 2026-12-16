import { sql } from '@payloadcms/db-postgres'
import { getPayload } from 'payload'
import configPromise from '@payload-config'

import { withAboutCorvusSnippet } from '@/lib/ai/aboutCorvus'
import { fuseReciprocalRank } from '@/lib/ai/rankFusion'
import {
  EMBEDDING_TIMEOUT_MS,
  embedQuery,
  toVectorLiteral,
} from '@/lib/ai/embeddings'

/** One retrieved passage, ready to be rendered into the grounded context. */
export interface CorvusSnippet {
  collection: string
  title: string | null
  content: string
  sourceUrl: string | null
  /** Cosine similarity in [-1, 1]; 1 is identical. */
  score: number
  /**
   * The subject the visitor's question is about, when retrieval could tell.
   *
   * @remarks Routing metadata, not content — nothing renders it into the
   * prompt. It exists because the two halves of subject routing are split
   * across a boundary they cannot see over: `retrieveCorvusContext` knows the
   * QUESTION and `buildGroundedSystem` knows the PASSAGES, and
   * `src/app/api/ai/chat/route.ts` calls the second with only the first's
   * output. Carrying a one-word classification on the passages is how the
   * question's shape reaches the prompt builder without changing that call.
   *
   * Only `'site'` is set, and only because that subject cannot be inferred
   * from the passages at all: the whole #167 failure is a "what was this site
   * built on?" turn where NO repository came back and the rule stayed silent.
   * The Corvus subject needs no marker — its passage is its own signal.
   */
  questionSubject?: 'site'
}

/** Default number of snippets handed to the model (`CORVUS_RETRIEVAL_TOP_K`). */
export const DEFAULT_RETRIEVAL_TOP_K = 5

/**
 * Rows fetched per requested snippet before the similarity floor is applied.
 *
 * @remarks Over-fetching is what makes the floor meaningful. A distance-sorted
 * query with `LIMIT 5` ALWAYS returns five rows if five rows exist,
 * however unrelated they are — a vector index has no notion of "no match". So
 * we ask for 4× and let TypeScript discard everything under the floor, which
 * is how "the query misses" becomes a real, testable code path that returns
 * `[]` instead of five confident irrelevancies.
 */
export const RETRIEVAL_OVERFETCH_FACTOR = 4

/**
 * Minimum cosine similarity for a chunk to count as grounding.
 *
 * @remarks Not an env var on purpose — #82's env surface is five names, and a
 * sixth tuning knob nobody has data for is worse than a constant with a
 * comment. 0.35 is a conservative starting point for
 * `text-embedding-3-small`: normalized OpenAI embeddings of genuinely related
 * short passages sit well above it, and unrelated ones sit below. Tune it here
 * with eval evidence (Batch 4), not in production env.
 */
export const CORVUS_SIMILARITY_FLOOR = 0.35

/**
 * Wall-clock ceiling for the vector query, in milliseconds.
 *
 * @remarks The embedding call above it is already bounded by
 * {@link EMBEDDING_TIMEOUT_MS}; this bounds the half that was not. Retrieval
 * is awaited BEFORE `streamText`, so an unbounded query does not merely make
 * retrieval slow — it delays time-to-first-token for the whole answer, up to
 * the route's `maxDuration = 60`. 5s is generous for an HNSW lookup over this
 * corpus and keeps the pre-token worst case at roughly 15s (10s embed + 5s
 * query) instead of a minute.
 */
export const RETRIEVAL_QUERY_TIMEOUT_MS = 5_000

/**
 * Reject after `ms` if `work` has not settled.
 *
 * @remarks A `Promise.race` bounds the WAIT, not the query: the statement
 * keeps running in Postgres, holding its pooled connection, until it finishes
 * on its own. For the vector query that is the accepted trade. A server-side
 * `SET LOCAL statement_timeout` only survives inside a transaction, which
 * would add round trips to the answer's critical path, and the session-level
 * alternative would leak the setting to whatever runs next on a
 * Supavisor-pooled connection. A timeout lands in
 * {@link retrieveCorvusContext}'s existing catch, which degrades to an
 * ungrounded answer exactly as a provider outage already does.
 *
 * The keyword query takes the server-side bound anyway, and pays for it:
 * {@link executeWithStatementTimeout} (#618 review). It runs beside the vector
 * query, but the lookup waits for both before the answer streams, so its
 * `BEGIN`, `set_config` and `COMMIT` add about three round trips to that wait
 * whenever the keyword query is the slower of the two.
 *
 * @param work - The promise to bound.
 * @param ms - Milliseconds to wait.
 * @param message - Error message used when the bound is hit.
 * @returns `work`'s value, or a rejection once `ms` elapses.
 */
export async function withTimeout<T>(
  work: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    // Always clear it: a pending timer keeps the serverless function's event
    // loop alive after the answer has already streamed.
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Is retrieval switched off?
 *
 * @remarks Follows the repo's established "empty var ⇒ zero code" kill-switch
 * idiom (`CORVUS_DISABLE_CHAT`, `CORVUS_DISABLE_IMAGE`, Sentry, Turnstile):
 * unset or anything but the exact string `'true'` leaves retrieval on. When
 * on, the switch short-circuits BEFORE the embedding call and before any
 * database access, so flipping it is a true one-flag revert to the
 * pre-#82 chat path, not a more expensive way to get the same answer.
 *
 * @returns `true` when `CORVUS_DISABLE_RETRIEVAL === 'true'`.
 */
export function isRetrievalDisabled(): boolean {
  return process.env.CORVUS_DISABLE_RETRIEVAL === 'true'
}

/**
 * Is the keyword half of hybrid retrieval switched off?
 *
 * @remarks The same exact-`'true'` idiom as {@link isRetrievalDisabled}. On,
 * each turn runs the vector search alone, which is retrieval as it was before
 * hybrid search: a one-flag revert of the ranking change that needs no code
 * change (an environment change, live once a redeploy picks it up) and
 * leaves the vector path, the floor and the gating untouched.
 *
 * @returns `true` when `CORVUS_DISABLE_HYBRID === 'true'`.
 */
export function isHybridDisabled(): boolean {
  return process.env.CORVUS_DISABLE_HYBRID === 'true'
}

/**
 * The configured top-k.
 *
 * @returns `CORVUS_RETRIEVAL_TOP_K` when it parses to a positive integer,
 * otherwise {@link DEFAULT_RETRIEVAL_TOP_K}.
 */
export function getRetrievalTopK(): number {
  const parsed = Number(process.env.CORVUS_RETRIEVAL_TOP_K)
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : DEFAULT_RETRIEVAL_TOP_K
}

/**
 * Build the vector-search query.
 *
 * @remarks Two predicates carry all the safety in this feature, and neither is
 * optional:
 *
 * - `($isAuthenticated::boolean OR visibility = 'public')` is the gating
 *   filter. `src/access/canAccess.ts` is described in-tree as "THE single
 *   authoritative check — RSCs/routes must call it before including gated
 *   bodies in any payload sent to the client", and a grounded chat answer is
 *   such a payload. Anonymous turns pass `false`, which collapses the
 *   disjunction to `visibility = 'public'`; signed-in turns pass `true`, which
 *   short-circuits it. The boolean truth table this produces is pinned by
 *   test, because a regression here is a gated-content bypass, not a bug.
 * - `(published_at IS NULL OR published_at <= now())` excludes scheduled-future
 *   posts, matching how the rest of the site treats them
 *   (`isFuturePublicationDate`). `NULL` means "not a scheduled thing" — the
 *   four flat collections — and must stay retrievable.
 *
 * `<=>` is pgvector's COSINE DISTANCE operator (0 = identical), which is why
 * the score is `1 - distance` and the sort is ASCENDING. It is also the
 * operator class the migration's HNSW index was built with
 * (`vector_cosine_ops`); using `<->` or `<#>` here would silently stop using
 * that index.
 *
 * Executed through `payload.db.drizzle` — Payload's OWN pool. A second pool
 * would be a real hazard under Supavisor transaction-mode pooling, and a
 * direct `pg` client would be a new dependency for something the adapter
 * already exposes.
 *
 * @param vectorLiteral - The query embedding as a pgvector `[..]` literal.
 * @param isAuthenticated - Whether the requester has a Clerk session.
 * @param limit - Row limit (already over-fetched by the caller).
 * @returns A drizzle SQL fragment with every value bound as a parameter.
 */
export function buildRetrievalQuery(
  vectorLiteral: string,
  isAuthenticated: boolean,
  limit: number,
) {
  return sql`
    SELECT "collection", "title", "content", "source_url",
           1 - ("embedding" <=> ${vectorLiteral}::vector) AS "score"
    FROM "corvus_embeddings"
    WHERE (${isAuthenticated}::boolean OR "visibility" = 'public')
      AND ("published_at" IS NULL OR "published_at" <= now())
    ORDER BY "embedding" <=> ${vectorLiteral}::vector
    LIMIT ${limit}
  `
}

/** A drizzle SQL fragment, as `sql` builds it. */
type SQL = ReturnType<typeof sql>

/** The part of Payload's drizzle handle that {@link executeWithStatementTimeout} uses. */
export interface TransactionalDb {
  transaction<T>(
    work: (tx: { execute: (query: SQL) => Promise<unknown> }) => Promise<T>,
  ): Promise<T>
}

/**
 * Run one read with a server-side statement timeout, in its own transaction.
 *
 * @remarks {@link withTimeout} stops the wait, not the statement, so a slow
 * query kept its pooled connection until Postgres finished it. Here Postgres
 * cancels the statement at `ms` (SQLSTATE 57014), drizzle rolls the
 * transaction back, and the connection returns to the pool (#618 review).
 * `set_config(…, true)` is `SET LOCAL` with the value bound as a parameter:
 * it lasts until the transaction ends, so nothing leaks to the next user of
 * a Supavisor transaction-mode connection. The timer starts when the query
 * statement starts, after `begin` and `set_config`, so callers keep the
 * client-side {@link withTimeout} too: it bounds the whole wait, connection
 * checkout included. It is `async`, so even a synchronous throw reaches the
 * caller as a rejection, and the keyword half degrades to the vector rows.
 *
 * @param db - Payload's drizzle handle (`payload.db.drizzle`).
 * @param query - The read to run.
 * @param ms - Statement timeout, in milliseconds.
 * @returns The driver's result for `query`.
 */
export async function executeWithStatementTimeout(
  db: TransactionalDb,
  query: SQL,
  ms: number,
): Promise<unknown> {
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT set_config('statement_timeout', ${String(Math.ceil(ms))}, true)`,
    )
    return tx.execute(query)
  })
}

/** BM25's term-frequency saturation; the conventional 1.2. */
export const BM25_K1 = 1.2

/** BM25's document-length normalization; the conventional 0.75. */
export const BM25_B = 0.75

/**
 * The most distinct question terms the keyword query scores.
 *
 * @remarks Request bodies are already bounded, so this only caps the work one
 * pasted wall of text can ask of the BM25 step. A real question has well
 * under a dozen terms after stop words. Past the cap the terms kept are the
 * first in `tsvector` order (alphabetical), not the most useful: choosing by
 * rarity would cost a corpus scan per term, for input no visitor types.
 */
export const MAX_KEYWORD_TERMS = 32

/**
 * Build the keyword half of hybrid retrieval: full-text match, BM25 scored.
 *
 * @remarks The vector search finds passages that MEAN what the question means,
 * and it is weakest exactly where a visitor is most literal: a project, tool or
 * article named outright, whose name is one token among many in a 400-token
 * chunk. This query finds the passages that CONTAIN the question's words.
 *
 * - **Matching.** The question goes through `to_tsvector('english', …)`, the
 *   same configuration as the stored `search_tsv` column, so stemming and stop
 *   words agree on both sides. Its distinct lexemes are OR-ed into a `tsquery`:
 *   a natural question is not a boolean query, and AND would demand that a
 *   chunk contain "built" to match "What is Corvus built with?". The `@@`
 *   match uses the column's GIN index.
 * - **Scoring is BM25, not `ts_rank`.** `ts_rank` and `ts_rank_cd` have no
 *   inverse document frequency, so a chunk saying "built" five times would
 *   outrank the one chunk that names the project. BM25 weighs each term by how
 *   rare it is in the visible corpus, which is what makes an exact name win.
 *   Document length is the number of distinct lexemes (`length(tsvector)`), on
 *   both the row and the average, so the normalization is consistent.
 * - **The same two safety predicates as {@link buildRetrievalQuery}**, on
 *   both the corpus statistics and the matches. A gated chunk is never
 *   returned to an anonymous turn, and it does not shape the term statistics
 *   either.
 * - **Each row carries its cosine similarity too** (`score`), because the
 *   relevance floor is applied to it before fusion
 *   ({@link applyHybridFloor}): a keyword match the embedding does not
 *   recognize as related stays a miss. The floor is not applied here,
 *   before the `LIMIT`, on purpose. That would keep sub-floor rows from
 *   taking over-fetch slots, but it fills those slots with qualifying rows
 *   that share only a common word with the question, and each of them then
 *   gains a second-list score in the fusion. Measured over production's
 *   public corpus, it lowered the rare-word set's rank-1 hits from 17 to 15 of 40
 *   and changed nothing else (docs/AI.md § Hybrid retrieval).
 *
 * A lexeme holding a quote or backslash (the default parser does not produce
 * one) is dropped rather than escaped, so the `tsquery` text built from the
 * rest needs no escaping beyond `quote_literal`.
 *
 * @param queryText - The visitor's question, bound as a parameter.
 * @param vectorLiteral - The same query embedding the vector search used.
 * @param isAuthenticated - Whether the requester has a Clerk session.
 * @param limit - Row limit (already over-fetched by the caller).
 * @returns A drizzle SQL fragment with every value bound as a parameter.
 */
export function buildKeywordQuery(
  queryText: string,
  vectorLiteral: string,
  isAuthenticated: boolean,
  limit: number,
) {
  return sql`
    WITH "terms" AS (
      SELECT "lexeme"
      FROM unnest(tsvector_to_array(to_tsvector('english', ${queryText}))) AS "lexeme"
      WHERE strpos("lexeme", chr(39)) = 0 AND strpos("lexeme", chr(92)) = 0
      LIMIT ${MAX_KEYWORD_TERMS}
    ),
    "tsq" AS (
      SELECT string_agg(quote_literal("lexeme"), ' | ')::tsquery AS "q"
      FROM "terms"
    ),
    "corpus" AS (
      SELECT count(*)::float8 AS "n",
             coalesce(avg(length("search_tsv")), 1)::float8 AS "avgdl"
      FROM "corvus_embeddings"
      WHERE (${isAuthenticated}::boolean OR "visibility" = 'public')
        AND ("published_at" IS NULL OR "published_at" <= now())
    ),
    "matches" AS (
      SELECT c."id", c."search_tsv"
      FROM "corvus_embeddings" c CROSS JOIN "tsq"
      WHERE "tsq"."q" IS NOT NULL
        AND c."search_tsv" @@ "tsq"."q"
        AND (${isAuthenticated}::boolean OR c."visibility" = 'public')
        AND (c."published_at" IS NULL OR c."published_at" <= now())
    ),
    "hits" AS (
      SELECT m."id", t."lexeme",
             cardinality(t."positions")::float8 AS "tf",
             length(m."search_tsv")::float8 AS "dl"
      FROM "matches" m
      CROSS JOIN LATERAL unnest(m."search_tsv") AS t
      JOIN "terms" ON "terms"."lexeme" = t."lexeme"
    ),
    "df" AS (
      SELECT "lexeme", count(*)::float8 AS "df" FROM "hits" GROUP BY "lexeme"
    ),
    "scored" AS (
      SELECT h."id",
             sum(
               ln(1 + (k."n" - d."df" + 0.5) / (d."df" + 0.5))
               * h."tf" * (${BM25_K1}::float8 + 1)
               / (h."tf" + ${BM25_K1}::float8
                  * (1 - ${BM25_B}::float8 + ${BM25_B}::float8 * h."dl" / k."avgdl"))
             ) AS "keyword_score"
      FROM "hits" h
      JOIN "df" d ON d."lexeme" = h."lexeme"
      CROSS JOIN "corpus" k
      GROUP BY h."id"
    )
    SELECT c."collection", c."title", c."content", c."source_url",
           1 - (c."embedding" <=> ${vectorLiteral}::vector) AS "score",
           s."keyword_score"
    FROM "scored" s
    JOIN "corvus_embeddings" c ON c."id" = s."id"
    ORDER BY s."keyword_score" DESC, c."id"
    LIMIT ${limit}
  `
}

/** A raw row as the driver returns it. */
type RetrievalRow = Record<string, unknown>

/**
 * Normalize whatever the drizzle adapter hands back into rows.
 *
 * @remarks `NodePgDatabase.execute` resolves to a node-postgres `QueryResult`
 * (`.rows`), but the adapter's type is a union that also covers a replica
 * wrapper, and other drizzle drivers resolve straight to an array. Accepting
 * both costs three lines and removes a whole class of "worked in tests, threw
 * in production" failure.
 *
 * @param result - The raw `execute` result.
 * @returns The row array, or `[]` when the shape is unrecognized.
 */
export function toRows(result: unknown): RetrievalRow[] {
  if (Array.isArray(result)) return result as RetrievalRow[]
  const rows = (result as { rows?: unknown } | null)?.rows
  return Array.isArray(rows) ? (rows as RetrievalRow[]) : []
}

/**
 * How far a career source is lifted, in cosine-similarity units, when the
 * question is about Brandon's career (#236).
 *
 * @remarks Measured, not guessed [measured, text-embedding-3-small over
 * production's public corpus, 2026-12-02; the experiment is in the sansfaux
 * agent store under evidence/2026-12-02-bp-236-career-intent/]. On "What has
 * Brandon done in his career?", "What roles has Brandon held?" and "What kind
 * of engineering work has Brandon done recently?", the GitHub profile README's
 * chunks and the `/about` Page sat 0.01–0.05 above the best work-history row,
 * so the top five held no `/work` passage at all and the answers cited
 * `/about` and the profile. At +0.05 a work-history row reached the window on
 * every career phrasing measured; at +0.08 one ranked first on every one, and
 * `/about` still appeared alongside on most. Past +0.10 nothing more changed
 * for those questions, and a larger lift only widens what a mis-read question
 * would cost.
 *
 * It is a nudge and not a reservation: a passage more than this far ahead
 * still wins, and a career row under the floor is never lifted into the
 * window (see {@link applySimilarityFloor}).
 */
export const CAREER_INTENT_BOOST = 0.08

/**
 * Phrasings that ask about Brandon's employment: who he has worked for, in
 * what roles, and what that work was.
 *
 * @remarks Built from the career nouns and verbs, not from "work" alone,
 * because "work" alone is three other questions: "How does Brandon work?"
 * (`/how-i-work`), "What work has Brandon done with Next.js?" (`/tech` and the
 * repositories) and "Tell me about Brandon's work on this site" (the site's
 * own repository). `kind of … work` is in the set because #236's production
 * phrasing "What kind of engineering work has Brandon done recently?" carries
 * no other career word. Bare "engineering work" is not: "How does Brandon use
 * AI in his engineering work?" is a question about his process.
 *
 * A question about one named employer ("What did Brandon do at Northwind?")
 * is not matched and does not need to be: the company name already puts that
 * role's row and Page first (#208).
 *
 * Known false positives, accepted: `jobs`, `roles`, `positions` and `company`
 * also match "How does this site run background jobs?", "What ARIA roles does
 * the site use?" or "Which company hosts this site?". A wrong match costs
 * little, because the nudge only reorders career rows that already cleared
 * the floor on their own, and those questions' career rows score far below
 * their right sources. "His experience with Next.js" is excluded, because
 * that is a `/tech` question.
 *
 * The pattern ends in a lookahead, not `\b`: JavaScript's `\b` counts only
 * ASCII word characters, so "résumé" followed by a full stop or the end of
 * the question never matched.
 */
const CAREER_INTENT_PATTERN =
  /\b(careers?|work history|employment|employers?|jobs?|r[eé]sum[eé]|roles?|positions?|companies|company|professional (?:background|experience|history)|work experience|(?:what|his|brandon'?s) experience(?! (?:with|in|using)\b)|worked (?:at|for)|works? (?:at|for)|currently work\w*|where (?:has|did|does) (?:he|brandon) (?:\w+ )?work(?:ed)?(?! (?:on|from|best)\b)|kind of (?:\w+ )?work|for work)(?![\wÀ-ɏ])/i

/**
 * Is this question about Brandon's career?
 *
 * @param query - The visitor's latest message.
 * @returns True when the question asks about his jobs, roles or employers.
 */
export function isCareerIntentQuestion(
  query: string | null | undefined,
): boolean {
  return typeof query === 'string' && CAREER_INTENT_PATTERN.test(query)
}

/**
 * Does this passage come from Brandon's work history?
 *
 * @remarks Two shapes carry it: a `work-history` row (cited at `/work/<slug>`,
 * or `/` when seeded before its slug existed) and a role Page under the
 * `/work` section (#137, embedded since #208). `/about` is deliberately not
 * one: #236's acceptance is that a career question cites `/work` or a role,
 * and `/about` may sit alongside but must not take that place.
 *
 * @param snippet - A passage's collection and citation.
 * @returns True for work-history rows and `/work` Pages.
 */
export function isCareerSource(
  snippet: Pick<CorvusSnippet, 'collection' | 'sourceUrl'>,
): boolean {
  if (snippet.collection === 'work-history') return true
  return (
    snippet.collection === 'pages' &&
    typeof snippet.sourceUrl === 'string' &&
    /^\/work(?:\/|$)/.test(snippet.sourceUrl)
  )
}

/**
 * Map rows to snippets, drop everything below the floor, and take the top k.
 *
 * @remarks Pure, so the "a total miss yields `[]`" behavior is unit-testable
 * without a database. Rows arrive already distance-sorted from Postgres; the
 * sort here is defensive and free at these sizes.
 *
 * ## The career-intent nudge (#236)
 *
 * When `query` asks about Brandon's career ({@link isCareerIntentQuestion}),
 * work-history rows and `/work` role Pages ({@link isCareerSource}) sort as if
 * they scored {@link CAREER_INTENT_BOOST} higher. Three things stay as they
 * were, each on purpose:
 *
 * - **The floor reads the raw score.** A career row the embedding did not
 *   match is still a miss, so the nudge orders grounding and never invents it.
 * - **The reported `score` is the raw one.** It is what the embedding said.
 * - **No query, or any other question, sorts exactly as before.** The nudge
 *   only reorders the over-fetched rows Postgres already returned, so it adds
 *   no query and no index change.
 *
 * It lives here rather than in SQL so the eval tier's fixture retriever
 * measures the same ordering production serves. Since hybrid retrieval (#615)
 * neither retriever calls this function: both call {@link applyHybridFloor},
 * whose vector list is this ordering, untruncated. It stays exported as the
 * vector-only reference, the window {@link applyHybridFloor} must reproduce
 * when it has no keyword rows, and the tests hold it to that.
 *
 * @param rows - Raw rows from {@link buildRetrievalQuery}.
 * @param topK - Maximum snippets to return.
 * @param floor - Minimum similarity, defaulting to {@link CORVUS_SIMILARITY_FLOOR}.
 * @param query - The visitor's question, which turns the career nudge on.
 * @returns Snippets above the floor, best first.
 */
export function applySimilarityFloor(
  rows: RetrievalRow[],
  topK: number,
  floor: number = CORVUS_SIMILARITY_FLOOR,
  query?: string,
): CorvusSnippet[] {
  return rankVectorRows(rows, floor, query).slice(0, topK)
}

/**
 * Map a raw row to a snippet.
 *
 * @param row - A raw row from either query.
 * @returns The snippet, its `score` the row's cosine similarity.
 */
function toSnippet(row: RetrievalRow): CorvusSnippet {
  return {
    collection: String(row.collection ?? ''),
    title: row.title == null ? null : String(row.title),
    content: String(row.content ?? ''),
    sourceUrl: row.source_url == null ? null : String(row.source_url),
    score: Number(row.score),
  }
}

/**
 * Does this snippet count as grounding?
 *
 * @param snippet - A mapped row.
 * @param floor - Minimum cosine similarity.
 * @returns True for content with a finite score at or above `floor`.
 */
function clearsFloor(snippet: CorvusSnippet, floor: number): boolean {
  return (
    snippet.content.length > 0 &&
    Number.isFinite(snippet.score) &&
    snippet.score >= floor
  )
}

/**
 * The score the vector list sorts by: cosine, plus the career nudge on a
 * career question.
 *
 * @param query - The visitor's question, which turns the career nudge on.
 * @returns A function from snippet to its sort score.
 */
function vectorRankScore(query?: string): (snippet: CorvusSnippet) => number {
  const careerIntent = isCareerIntentQuestion(query)
  return (snippet) =>
    careerIntent && isCareerSource(snippet)
      ? snippet.score + CAREER_INTENT_BOOST
      : snippet.score
}

/**
 * The vector list as {@link applySimilarityFloor} orders it, untruncated:
 * floored, then sorted by score with the career nudge applied.
 *
 * @param rows - Raw rows from {@link buildRetrievalQuery}.
 * @param floor - Minimum cosine similarity.
 * @param query - The visitor's question, which turns the career nudge on.
 * @returns Snippets above the floor, best first.
 */
function rankVectorRows(
  rows: RetrievalRow[],
  floor: number,
  query?: string,
): CorvusSnippet[] {
  const rank = vectorRankScore(query)
  return rows
    .map(toSnippet)
    .filter((snippet) => clearsFloor(snippet, floor))
    .sort((a, b) => rank(b) - rank(a))
}

/**
 * The identity of a passage across the two lists: the same chunk is the same
 * collection, citation and text, as {@link fillFromContext} also counts it.
 *
 * @param snippet - A passage.
 * @returns A key that is equal for the same chunk from either query.
 */
function snippetKey(snippet: CorvusSnippet): string {
  return `${snippet.collection}\u0000${snippet.sourceUrl ?? ''}\u0000${snippet.content}`
}

/**
 * Fuse the vector and keyword lists by reciprocal rank, behind the same
 * relevance floor (hybrid retrieval).
 *
 * @remarks Three steps, in this order on purpose:
 *
 * 1. **Each list is floored on cosine similarity first.** The keyword query
 *    returns every row's cosine score alongside its BM25 score, so the bar a
 *    passage must clear to ground an answer is the one it always was,
 *    {@link CORVUS_SIMILARITY_FLOOR}, whichever ranker found it. A question
 *    the corpus does not answer still retrieves `[]` and Corvus still
 *    declines: a word in common is not grounding. What the keyword half adds
 *    is reach and order among passages that already clear the bar, including
 *    ones the vector search's over-fetch never returned.
 * 2. **The vector list keeps its own order**, career nudge included
 *    ({@link applySimilarityFloor}); the keyword list is in BM25 order. On a
 *    career question ({@link isCareerIntentQuestion}) the career sources that
 *    cleared the floor form a third list, best cosine first, so #236's nudge
 *    survives fusion: with two lists alone, passages leading both pushed the
 *    work-history row out of the window. With no keyword list there is
 *    nothing to counter, so no third list either.
 * 3. **Reciprocal rank fusion merges them** ({@link fuseReciprocalRank}), and
 *    the top `topK` are kept. A passage both rankers hold beats one only a
 *    single ranker likes. Equal scores share a rank, so a list that cannot
 *    tell two passages apart leaves the choice to the others. The reported
 *    `score` stays the raw cosine.
 *
 * With no keyword row over the floor the result is exactly
 * {@link applySimilarityFloor}'s, career questions included: that is the
 * degraded path when the keyword query fails, times out or is switched off.
 *
 * @param vectorRows - Raw rows from {@link buildRetrievalQuery}.
 * @param keywordRows - Raw rows from {@link buildKeywordQuery}, BM25 order.
 * @param topK - Maximum snippets to return.
 * @param floor - Minimum cosine similarity, defaulting to
 * {@link CORVUS_SIMILARITY_FLOOR}.
 * @param query - The visitor's question, which turns the career nudge on.
 * @returns Snippets above the floor, best fused rank first.
 */
export function applyHybridFloor(
  vectorRows: RetrievalRow[],
  keywordRows: RetrievalRow[],
  topK: number,
  floor: number = CORVUS_SIMILARITY_FLOOR,
  query?: string,
): CorvusSnippet[] {
  const vector = rankVectorRows(vectorRows, floor, query)
  const vectorScore = vectorRankScore(query)
  // Defensive, as the vector sort is: rows arrive in BM25 order already.
  const keyword = keywordRows
    .map((row) => ({
      snippet: toSnippet(row),
      keywordScore: Number(row.keyword_score),
    }))
    .filter(
      ({ snippet, keywordScore }) =>
        Number.isFinite(keywordScore) && clearsFloor(snippet, floor),
    )
    .sort((a, b) => b.keywordScore - a.keywordScore)
  // Nothing to fuse: the vector window as it was. Fusion keys passages, so
  // running it on one list would merge two chunks with the same text.
  if (keyword.length === 0) return vector.slice(0, topK)

  const lists = [vector, keyword.map(({ snippet }) => snippet)]
  const scores = [
    vector.map(vectorScore),
    keyword.map(({ keywordScore }) => keywordScore),
  ]
  if (isCareerIntentQuestion(query)) {
    // #236's nudge, as a third ranked list: career sources that cleared the
    // floor in either list, best cosine first. Fusing two lists alone diluted
    // it — measured, see docs/AI.md § Hybrid retrieval. Only with a keyword
    // list to counter: alone, the vector list already carries the nudge, and
    // a third list would reorder it.
    const seen = new Set<string>()
    const career = [...lists[0], ...lists[1]]
      .filter((snippet) => {
        const id = snippetKey(snippet)
        if (!isCareerSource(snippet) || seen.has(id)) return false
        seen.add(id)
        return true
      })
      .sort((a, b) => b.score - a.score)
    lists.push(career)
    scores.push(career.map((snippet) => snippet.score))
  }
  return fuseReciprocalRank(lists, snippetKey, { scores })
    .slice(0, topK)
    .map(({ item }) => item)
}

/**
 * The text retrieval should search for, taken from the latest user message.
 *
 * @remarks This is the query every turn is answered from first. Concatenating
 * the whole window would blur the query vector across topics and make
 * retrieval worse the longer a conversation ran — the opposite of what more
 * context implies. A follow-up that names no subject ("what did he do before
 * that?") is the one case that loses by it, and {@link extractContextQuery}
 * covers it without blurring this one (#560).
 *
 * @param messages - The validated, windowed UI messages.
 * @returns The latest user turn's text, or `''` when there is none.
 */
export function extractRetrievalQuery(messages: unknown[]): string {
  return userTurnTexts(messages).at(-1) ?? ''
}

/**
 * The text of every user turn that has some, oldest first.
 *
 * @param messages - The validated, windowed UI messages.
 * @returns One string per user turn with text; turns with none are skipped.
 */
function userTurnTexts(messages: unknown[]): string[] {
  const texts: string[] = []
  for (const entry of messages) {
    const message = entry as
      { role?: unknown; parts?: unknown } | null | undefined
    if (message?.role !== 'user') continue
    const parts = Array.isArray(message.parts) ? message.parts : []
    const text = parts
      .map((part) => {
        const typed = part as { type?: unknown; text?: unknown }
        return typed?.type === 'text' && typeof typed.text === 'string'
          ? typed.text
          : ''
      })
      .filter(Boolean)
      .join(' ')
      .trim()
    if (text) texts.push(text)
  }
  return texts
}

/**
 * The text a follow-up's second lookup searches for: the previous user turn
 * and the latest one, on two lines (#560).
 *
 * @remarks A follow-up often leaves its subject in the turn before it. In
 * #560's A02, "What did he do before he stepped into the lead role there?"
 * embedded alone put the `/work/northwind` passage that answers it under the
 * floor; joined with "What is Brandon's current role at Northwind?" it ranked
 * in the top five. Three choices, each measured or deliberate:
 *
 * - **Two turns, not the window.** On the recorded follow-ups a third turn
 *   changed no window, and every extra turn is more of the blur
 *   {@link extractRetrievalQuery} avoids.
 * - **User turns only.** The visitor's own words name the subject. Corvus's
 *   replies are model output, and searching on them would ground a turn in
 *   whatever the last answer happened to say, right or wrong.
 * - **It only fills.** {@link retrieveCorvusContext} uses this window for the
 *   slots the latest turn left empty ({@link fillFromContext}), so a visitor
 *   who changes topic keeps the window their new question earned.
 *
 * @param messages - The validated, windowed UI messages.
 * @returns The two turns joined by a newline, or `''` when there are fewer
 * than two user turns with text.
 */
export function extractContextQuery(messages: unknown[]): string {
  const texts = userTurnTexts(messages)
  return texts.length < 2 ? '' : texts.slice(-2).join('\n')
}

/**
 * Fill the slots the latest turn's window left empty with passages from the
 * previous-turn window (#560).
 *
 * @remarks The latest turn's passages keep their places and their order; the
 * previous-turn window only adds what is not already there, in its own order,
 * up to `topK`. That is what makes the second lookup safe for a topic switch:
 * a question that fills its own window is answered from exactly that window.
 * Both windows have already passed the floor, so a fill is never a passage the
 * embedding did not match. A passage is the same one when its collection,
 * citation and text all match, so one fact under two citations stays two
 * passages, as it is in the index.
 *
 * Pure and exported so the eval tier composes a follow-up's window with the
 * function production uses.
 *
 * @param primary - The latest turn's window, best first.
 * @param context - The previous-turn window, best first.
 * @param topK - Maximum snippets to return.
 * @returns `primary`, then unseen `context` passages, at most `topK` in all.
 */
export function fillFromContext(
  primary: CorvusSnippet[],
  context: CorvusSnippet[],
  topK: number,
): CorvusSnippet[] {
  if (primary.length >= topK) return primary
  const key = (s: CorvusSnippet) =>
    `${s.collection}\u0000${s.sourceUrl ?? ''}\u0000${s.content}`
  const seen = new Set(primary.map(key))
  const filled = [...primary]
  for (const snippet of context) {
    if (filled.length >= topK) break
    if (seen.has(key(snippet))) continue
    seen.add(key(snippet))
    filled.push(snippet)
  }
  return filled
}

/**
 * Something that names THIS site rather than a project, a repo, or Brandon.
 *
 * @remarks A referent is required, and it is what keeps the classifier honest:
 * "what was TopTimelines built with?" is a project question and must not be
 * marked, however stack-shaped its phrasing. `here` is in the set for "what is
 * under the hood here?", which names the site by standing in it.
 */
const SITE_REFERENT_PATTERN =
  /\b(this site|this website|the site|this page|your site|brandonperfetti\.com|here)\b/i

/**
 * Asking what something is BUILT ON, in any of the phrasings #167 measured.
 *
 * @remarks The widened set the prompt rule already spells out — run on / built
 * on / built with / made with / powered by / under the hood — plus the plain
 * "tech"/"stack" nouns. #167's second production failure was purely a phrasing
 * miss ("built on" where #147 had written "run on"), so the two places that
 * enumerate these phrasings are this constant and
 * `SUBJECT_DISAMBIGUATION_RULE`, and `groundedSystem.test.ts` asserts the rule
 * still names every one of them.
 */
const SITE_STACK_PHRASE_PATTERN =
  /\b(runs? on|running on|built on|built with|build with|made with|powered by|powers|under the hood|stack|tech|technolog\w*)\b/i

/**
 * Is this question about what THIS SITE is built on?
 *
 * @remarks Both halves are required. A referent with no stack phrase ("what is
 * this site about?") is not a stack question, and a stack phrase with no
 * referent ("what technologies does Brandon use?") is the #147 mirror case
 * that must keep answering from `/tech`.
 *
 * @param query - The visitor's latest message.
 * @returns True when the site's own stack is the subject.
 */
export function isSiteSubjectQuestion(
  query: string | null | undefined,
): boolean {
  if (typeof query !== 'string') return false
  return (
    SITE_REFERENT_PATTERN.test(query) && SITE_STACK_PHRASE_PATTERN.test(query)
  )
}

/**
 * Stamp `questionSubject: 'site'` on passages for a site-stack question.
 *
 * @remarks The fix for the gap the orchestrator measured: the subject rule was
 * gated on a repository or About-Corvus passage being present, so the exact
 * turn #167 filed — "what tech was this site built on?" with no repository in
 * the top-k — got no rule at all. That is also the case this repo's own docs
 * record as worst, since the `Brandon Perfetti's Portfolio` PROJECT entry can
 * outrank the repository passage. Gating on the QUESTION as well as on the
 * passages means the rule fires exactly when the visitor could be misanswered,
 * rather than only when the right passage happened to be retrieved.
 *
 * Pure, and testable with no provider key or database.
 *
 * @param query - The visitor's latest message.
 * @param snippets - The passages to stamp.
 * @returns The same passages, marked when the subject is this site.
 */
export function markSiteSubject(
  query: string | null | undefined,
  snippets: readonly CorvusSnippet[],
): CorvusSnippet[] {
  if (!isSiteSubjectQuestion(query)) return [...snippets]
  return snippets.map((snippet) => ({
    ...snippet,
    questionSubject: 'site' as const,
  }))
}

/**
 * A log line for a failed keyword query that carries no visitor text.
 *
 * @remarks A Drizzle query error's message holds the query and its bound
 * parameters, and the keyword query binds the visitor's question. Logging
 * the error would copy chat text into the server logs, which the site tells
 * visitors it does not keep (`aboutCorvus.ts`, the retention passage). So the
 * log names the Postgres error code, or repeats this module's own timeout
 * message, and nothing else.
 *
 * @param error - Whatever the keyword query rejected with.
 * @returns `postgres <code>`, the timeout message, or a generic label.
 */
export function describeQueryError(error: unknown): string {
  const codeOf = (value: unknown): string | undefined => {
    if (typeof value !== 'object' || value === null) return undefined
    const code = (value as { code?: unknown }).code
    return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
      ? code
      : undefined
  }
  const code =
    codeOf(error) ??
    codeOf(
      typeof error === 'object' && error !== null
        ? (error as { cause?: unknown }).cause
        : undefined,
    )
  if (code) return `postgres ${code}`
  if (error instanceof Error && error.message.startsWith('[corvus] '))
    return error.message
  return 'query error (details withheld: they can hold the question)'
}

/**
 * Embed one query, run the gated vector and keyword searches side by side,
 * and fuse what clears the floor.
 *
 * @remarks Every round trip is bounded, as {@link retrieveCorvusContext}
 * documents, and the viewer's auth state is bound into both queries' gating
 * predicates on every call, so a follow-up's second lookup is gated exactly as
 * the first. The career nudge reads the text that was embedded.
 *
 * The keyword half is an addition, never a dependency: if it fails or runs
 * past its timeout, the lookup logs it and answers from the vector rows
 * alone, which is exactly what retrieval did before hybrid search. With
 * `CORVUS_DISABLE_HYBRID=true` it is not sent at all.
 *
 * @param text - The text to search for.
 * @param isAuthenticated - Whether the visitor has a Clerk session.
 * @param topK - Maximum snippets to return.
 * @param embed - Embeds the query with the caller's approved provider.
 * @returns Snippets above the floor, best fused rank first. Rejects when the
 * embedding or the vector search fails.
 */
async function searchWindow(
  text: string,
  isAuthenticated: boolean,
  topK: number,
  embed: typeof embedQuery,
): Promise<CorvusSnippet[]> {
  const embedding = await embed(text, {
    abortSignal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
  })

  const payload = await getPayload({ config: configPromise })
  const vectorLiteral = toVectorLiteral(embedding)
  const limit = topK * RETRIEVAL_OVERFETCH_FACTOR
  const vectorWork = withTimeout(
    payload.db.drizzle.execute(
      buildRetrievalQuery(vectorLiteral, isAuthenticated, limit),
    ),
    RETRIEVAL_QUERY_TIMEOUT_MS,
    `[corvus] retrieval query exceeded ${RETRIEVAL_QUERY_TIMEOUT_MS}ms`,
  )
  // Started together, but the lookup waits for both before the answer
  // streams: when the keyword half is the slower one, its transaction's
  // `BEGIN`, `set_config` and `COMMIT` add about three round trips to that
  // wait (#618 review). Its failure is never the answer's: the vector half
  // alone is what retrieval was before hybrid search, so it degrades to
  // exactly that.
  const keywordWork = isHybridDisabled()
    ? Promise.resolve([] as RetrievalRow[])
    : withTimeout(
        // Postgres stops the statement at the same bound, so a query that
        // runs past it gives its pooled connection back (#618 review).
        executeWithStatementTimeout(
          payload.db.drizzle,
          buildKeywordQuery(text, vectorLiteral, isAuthenticated, limit),
          RETRIEVAL_QUERY_TIMEOUT_MS,
        ),
        RETRIEVAL_QUERY_TIMEOUT_MS,
        `[corvus] keyword query exceeded ${RETRIEVAL_QUERY_TIMEOUT_MS}ms`,
      ).then(toRows, (error: unknown) => {
        console.error(
          '[corvus] keyword retrieval failed; using vector results alone:',
          describeQueryError(error),
        )
        return [] as RetrievalRow[]
      })

  const [vectorResult, keywordRows] = await Promise.all([
    vectorWork,
    keywordWork,
  ])

  return applyHybridFloor(
    toRows(vectorResult),
    keywordRows,
    topK,
    CORVUS_SIMILARITY_FLOOR,
    text,
  )
}

/**
 * Search the latest turn, then fill its empty slots from the previous turn
 * plus the latest one (#560).
 *
 * @remarks The one place the follow-up rule lives, so production and the eval
 * tier run the same step with different searches: {@link retrieveCorvusContext}
 * passes the gated vector search, the eval harness its fixture retriever. The
 * second search runs only when `contextQuery` is non-empty, differs from
 * `query`, and the latest turn's window is short of `topK`. Its failure keeps
 * the latest turn's passages; a failure of the first search rejects, as it
 * always has, into the caller's catch.
 *
 * @param query - The latest user turn.
 * @param contextQuery - The previous user turn plus the latest one, or empty.
 * @param topK - Maximum snippets to return.
 * @param search - One floored window for a text, best first.
 * @returns The latest turn's window, filled by {@link fillFromContext}.
 */
export async function searchWithFollowUp(
  query: string,
  contextQuery: string | undefined,
  topK: number,
  search: (text: string) => CorvusSnippet[] | Promise<CorvusSnippet[]>,
): Promise<CorvusSnippet[]> {
  const primary = await search(query)
  const context = contextQuery?.trim()
  if (!context || context === query || primary.length >= topK) return primary
  try {
    return fillFromContext(primary, await search(context), topK)
  } catch (error) {
    console.error(
      '[corvus] follow-up retrieval failed; keeping the latest turn:',
      error,
    )
    return primary
  }
}

/** Arguments for {@link retrieveCorvusContext}. */
export interface RetrieveCorvusContextArgs {
  /** The visitor's latest message. */
  query: string
  /**
   * The previous user turn and the latest one ({@link extractContextQuery}),
   * searched only when the latest turn's window has empty slots (#560).
   */
  contextQuery?: string
  /** Whether the visitor has a Clerk session — the gating input. */
  isAuthenticated: boolean
  /** Overrides `CORVUS_RETRIEVAL_TOP_K`. */
  topK?: number
  /** Uses the selected provider for both retrieval windows in this request. */
  embed?: typeof embedQuery
}

/**
 * Retrieve grounding passages for one chat turn. NEVER REJECTS.
 *
 * @remarks This is the whole dark-launch contract in one function. Every
 * failure path — kill switch, empty query, provider outage, embedding-dimension
 * mismatch, database error, an empty table, a query that simply misses —
 * returns `[]` (or, when only a follow-up's second lookup fails, the latest
 * turn's own passages; see below), and `buildGroundedSystem([])` returns
 * `CORVUS_SYSTEM_PROMPT` byte-identical. So the worst case of this entire
 * feature is exactly today's behavior, and #82's "no chat guardrail changes /
 * degrade gracefully" ACs are discharged by construction rather than by
 * hoping.
 *
 * That is also why the `catch` is deliberately broad and swallowing: a
 * rethrow, or a rejected promise escaping to the route, would turn a retrieval
 * hiccup into a failed chat response. The failure is logged, not surfaced.
 *
 * BOTH round trips are bounded, which is what keeps "degrade gracefully" a
 * time guarantee and not just an error-handling one: the embedding call by
 * {@link EMBEDDING_TIMEOUT_MS} and the vector query by
 * {@link RETRIEVAL_QUERY_TIMEOUT_MS}. A slow query therefore costs a bounded
 * delay and an ungrounded answer, rather than holding time-to-first-token
 * hostage until the route's `maxDuration`.
 *
 * ## A follow-up's second lookup (#560)
 *
 * When `contextQuery` is given and the latest turn's window has fewer than
 * `topK` passages, the previous user turn plus the latest one is searched too,
 * under the same gate, floor and bounds, and fills the empty slots
 * ({@link searchWithFollowUp}). A turn whose own window is full makes exactly
 * the one embedding and one query it always did. If the second lookup fails,
 * the latest turn's passages are kept rather than dropped. The about-Corvus
 * passage and the site-subject mark still read the latest turn alone. A thin
 * follow-up pays one more bounded round trip before its first token.
 *
 * ## The one passage that is not retrieved (#167)
 *
 * A question addressed to Corvus about Corvus is answered from a code-owned
 * passage (`aboutCorvus.ts`), offered here rather than looked up. Three
 * consequences worth stating, because each is a decision:
 *
 * - It is offered on the way OUT, wrapping every non-kill-switch return
 *   including the `catch`. So "what are you built with?" is answered
 *   correctly even when the embedding provider is down and the vector query
 *   never ran — which is the one subject where an ungrounded turn has no
 *   excuse, since the answer was never in the database to begin with.
 * - The kill switch still returns `[]`. `CORVUS_DISABLE_RETRIEVAL` is
 *   documented as "a true one-flag revert to the pre-#82 chat path", and a
 *   flag that left one passage behind would not be that.
 * - An empty query still returns `[]`. There is no question to be addressed
 *   to anyone.
 *
 * The empty-array contract survives intact: a turn that retrieves nothing and
 * is not about Corvus still returns `[]`, and `buildGroundedSystem([])` is
 * still `CORVUS_SYSTEM_PROMPT` byte for byte.
 *
 * @param args - Query, optional follow-up context query, viewer auth state,
 * optional top-k override.
 * @returns Snippets above the similarity floor, with the about-Corvus passage
 * first when the question is addressed to Corvus; `[]` on any failure.
 */
export async function retrieveCorvusContext(
  args: RetrieveCorvusContextArgs,
): Promise<CorvusSnippet[]> {
  const query = args.query?.trim()

  try {
    if (isRetrievalDisabled()) return []

    if (!query) return []

    const topK = args.topK ?? getRetrievalTopK()
    const snippets = await searchWithFollowUp(
      query,
      args.contextQuery,
      topK,
      (text) =>
        searchWindow(
          text,
          args.isAuthenticated,
          topK,
          args.embed ?? embedQuery,
        ),
    )

    // The question's subject is the latest turn's, whatever came before it.
    return markSiteSubject(query, withAboutCorvusSnippet(query, snippets))
  } catch (error) {
    console.error('[corvus] retrieval failed; answering ungrounded:', error)
    return markSiteSubject(query, withAboutCorvusSnippet(query, []))
  }
}
