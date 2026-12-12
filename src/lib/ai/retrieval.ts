import { sql } from '@payloadcms/db-postgres'
import { getPayload } from 'payload'
import configPromise from '@payload-config'

import { withAboutCorvusSnippet } from '@/lib/ai/aboutCorvus'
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
 * @remarks A `Promise.race`, NOT a server-side `SET LOCAL statement_timeout`,
 * and the difference is worth recording. `SET LOCAL` only survives inside a
 * transaction, so applying it here would mean opening one on Payload's own
 * pooled connection purely to bound a single read — an extra round trip plus a
 * transaction on the hot path, on a Supavisor-pooled connection where the
 * session-level alternative would leak the setting to whatever runs next.
 *
 * The honest cost of the race is that it bounds the WAIT, not the query: the
 * statement keeps running in Postgres until it finishes on its own. That is
 * the right trade here because the harm being prevented is a stalled
 * time-to-first-token, not database load — and a timeout lands in
 * {@link retrieveCorvusContext}'s existing catch, which degrades to an
 * ungrounded answer exactly as a provider outage already does.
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
 * A question about one named employer ("What did Brandon do at Brytecore?")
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
 * It lives here rather than in SQL because this is the one function both the
 * production retriever and the eval tier's fixture retriever call, so the
 * eval measures the same ordering production serves.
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
  const careerIntent = isCareerIntentQuestion(query)
  const rank = (snippet: CorvusSnippet): number =>
    careerIntent && isCareerSource(snippet)
      ? snippet.score + CAREER_INTENT_BOOST
      : snippet.score
  return rows
    .map((row) => ({
      collection: String(row.collection ?? ''),
      title: row.title == null ? null : String(row.title),
      content: String(row.content ?? ''),
      sourceUrl: row.source_url == null ? null : String(row.source_url),
      score: Number(row.score),
    }))
    .filter(
      (snippet) =>
        snippet.content.length > 0 &&
        Number.isFinite(snippet.score) &&
        snippet.score >= floor,
    )
    .sort((a, b) => rank(b) - rank(a))
    .slice(0, topK)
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
 * embedded alone put the `/work/brytecore` passage that answers it under the
 * floor; joined with "What is Brandon's current role at Brytecore?" it ranked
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
 * Embed one query, run the gated vector search, and apply the floor.
 *
 * @remarks Both round trips are bounded, as {@link retrieveCorvusContext}
 * documents, and the viewer's auth state is bound into the query's gating
 * predicate on every call, so a follow-up's second lookup is gated exactly as
 * the first. The career nudge reads the text that was embedded.
 *
 * @param text - The text to search for.
 * @param isAuthenticated - Whether the visitor has a Clerk session.
 * @param topK - Maximum snippets to return.
 * @param embed - Embeds the query with the caller's approved provider.
 * @returns Snippets above the floor, best first. Rejects on any failure.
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
  const result = await withTimeout(
    payload.db.drizzle.execute(
      buildRetrievalQuery(
        toVectorLiteral(embedding),
        isAuthenticated,
        topK * RETRIEVAL_OVERFETCH_FACTOR,
      ),
    ),
    RETRIEVAL_QUERY_TIMEOUT_MS,
    `[corvus] retrieval query exceeded ${RETRIEVAL_QUERY_TIMEOUT_MS}ms`,
  )

  return applySimilarityFloor(
    toRows(result),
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
