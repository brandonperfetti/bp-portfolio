import { createHash } from 'node:crypto'

import { publicPathFor, type PathableDoc } from '@/fields/slug/slugPaths'
import { flattenBlockText } from '@/lib/content/flattenBlockText'
import { hasCaseStudy } from '@/lib/content/hasVisibleContent'
import { lexicalToBlocks } from '@/lib/content/lexicalToBlocks'

/**
 * The six collections Corvus embeds (#82 decision D8(b), revisited by #208).
 *
 * @remarks D8(b) left Pages out as layout chrome. #208 took them back in, but
 * only their text blocks: {@link chunkPage} reads headings, leads, prose and
 * FAQs, and a Page with too little of that yields no chunk, so the chrome D8(b)
 * worried about still stays out. Categories/Tags remain absent — a taxonomy
 * label carries no prose. Adding a collection needs no schema change, because
 * `corvus_embeddings.collection` is a plain `text` column, not an enum.
 *
 * This list is the single source of truth for which collections carry a
 * refresh hook; wiring a hook onto a collection that is not in here (or the
 * reverse) is the drift this constant exists to prevent.
 */
export const CORVUS_EMBEDDED_COLLECTIONS = [
  'posts',
  'pages',
  'projects',
  'uses',
  'tech-stack',
  'work-history',
] as const

/** A collection slug Corvus embeds. */
export type CorvusCollectionSlug = (typeof CORVUS_EMBEDDED_COLLECTIONS)[number]

/**
 * The embedded collections with Payload drafts, whose `_status` decides
 * whether a document belongs in the index. Projects joined Posts and Pages in
 * #581.
 */
export const CORVUS_DRAFTED_COLLECTIONS = [
  'posts',
  'pages',
  'projects',
] as const

/** An embedded collection with drafts. */
export type CorvusDraftedCollectionSlug =
  (typeof CORVUS_DRAFTED_COLLECTIONS)[number]

/**
 * Whether an embedded collection has drafts.
 *
 * @param collection - An embedded collection's slug.
 * @returns `true` for Posts, Pages and Projects.
 */
export const hasCorvusDrafts = (
  collection: CorvusCollectionSlug,
): collection is CorvusDraftedCollectionSlug =>
  (CORVUS_DRAFTED_COLLECTIONS as readonly string[]).includes(collection)

/**
 * The non-CMS collection holding one document per public GitHub repo (#147).
 *
 * @remarks Deliberately NOT a member of {@link CORVUS_EMBEDDED_COLLECTIONS}.
 * That constant is documented as "the single source of truth for which
 * collections carry a refresh hook", and this collection has no Payload
 * document and therefore no hook to carry — it is written by a scheduled
 * script (`scripts/sync-github-repos.ts`), which is the whole point of #147:
 * repo facts enter the index at sync time, never at answer time. Adding it to
 * that list would wire a hook onto a collection Payload knows nothing about.
 *
 * `corvus_embeddings.collection` is a plain `text` column (#82 decision D3c
 * anticipated exactly this), so nothing about a new collection needs a
 * migration.
 */
export const CORVUS_GITHUB_REPOS_COLLECTION = 'github-repos'

/**
 * The non-CMS collection holding the one daily-driver summary chunk (#165).
 *
 * @remarks A pseudo-collection, following {@link
 * CORVUS_GITHUB_REPOS_COLLECTION} exactly, and for the same two reasons.
 *
 * **Why not a reserved `doc_id` inside `tech-stack`.** `deleteDocumentEmbeddings`
 * and the per-row refresh hook key on `(collection, doc_id)`, so a summary
 * living in the `tech-stack` namespace would sit inside the range the per-row
 * path sweeps. A future "delete every `tech-stack` row and rebuild" — which
 * `--drop-orphans` is entitled to do — would either take the summary with it
 * or need a special case written into the generic store. Separating the
 * collection puts that special case in one obvious place instead.
 *
 * **Why not a designated real row.** A `tech-stack` document named "Daily
 * drivers" would render on `/tech` as a technology, which it is not. Rejected
 * on the product surface, not on the index.
 *
 * Deliberately NOT a member of {@link CORVUS_EMBEDDED_COLLECTIONS}: that
 * constant is the registry of collections carrying a refresh HOOK, and there
 * is no Payload document here to hang one on. The summary is re-emitted by the
 * `tech-stack` hook (see `src/hooks/corvusEmbeddings.ts`) and repaired by
 * `scripts/backfill-corvus-embeddings.ts`, which is where its authority lives.
 *
 * `corvus_embeddings.collection` is a plain `text` column and `doc_id` a plain
 * integer (#82 decision D3c anticipated exactly this), so nothing about this
 * value needs a migration.
 */
export const CORVUS_TECH_STACK_SUMMARY_COLLECTION = 'tech-stack-summary'

/**
 * The non-CMS collection holding allowlisted private-repository summaries
 * (#193).
 *
 * @remarks Its own pseudo-collection, apart from
 * {@link CORVUS_GITHUB_REPOS_COLLECTION}, for two reasons. The public sync's
 * prune sweep deletes every `github-repos` document the public listing no
 * longer accounts for, and a private repository is never in that listing, so
 * sharing the namespace would delete every summary on every run. And
 * `assertIndexableRepo` refuses anything private outright; keeping summaries
 * out of that path means that guard stays exactly as strict as it is. Every
 * word in these rows is owner-written (`src/lib/ai/privateRepoSummaries.ts`).
 */
export const CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION = 'github-private-summary'

/**
 * The non-CMS collection holding Brandon's approved accounts of his work
 * (#559).
 *
 * @remarks Its own pseudo-collection for the reasons
 * {@link CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION} gives: no CMS document owns
 * these rows, so no hook refreshes them and the backfill never reads them,
 * and no other sync's sweep can reach them. Every word in a row is the text
 * Brandon approved, written in `src/lib/ai/approvedAccounts.ts`.
 */
export const CORVUS_APPROVED_ACCOUNT_COLLECTION = 'approved-account'

/**
 * The summary's document id — there is exactly one such document.
 *
 * @remarks `1` rather than `0` because `doc_id` is `NOT NULL integer` with no
 * further constraint and every other collection's ids start at 1; a zero would
 * read as "unset" to anybody scanning the table by eye.
 */
export const TECH_STACK_SUMMARY_DOC_ID = 1

/**
 * The section every role's Page lives under, and therefore the prefix a
 * `work-history` citation composes against (#137).
 *
 * @remarks Not derived from `SLUG_ROUTED_COLLECTIONS`: `/work` is a hierarchy
 * *Page* (`path: 'work'`), not a collection prefix, so there is nothing in the
 * routing map to read it from. Named here so the one place that knows it is
 * the one place that builds the citation.
 */
const WORK_SECTION_PREFIX = '/work'

/**
 * Every value that may appear in `corvus_embeddings.collection`.
 *
 * @remarks Wider than {@link CorvusCollectionSlug} on purpose. The CMS-facing
 * functions in this module — `chunkDocument`, `isEmbeddable`, and the hook
 * wiring that calls them — keep the narrow type, because handing them a
 * `github-repos` "document" is meaningless. What has to widen is the shape of
 * a ROW: `CorvusChunk` describes what gets written, and `github-repos` rows are
 * written by `src/lib/ai/githubReposSync.ts` through the same store primitives.
 *
 * `tech-stack-summary` (#165) widens it for the second time on the same
 * grounds: the daily-driver summary is a ROW derived from every published
 * `tech-stack` document and belonging to none of them, written by
 * `src/lib/ai/techStackSummarySync.ts` through those same primitives.
 */
export type CorvusChunkCollection =
  | CorvusCollectionSlug
  | typeof CORVUS_GITHUB_REPOS_COLLECTION
  | typeof CORVUS_TECH_STACK_SUMMARY_COLLECTION
  | typeof CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION
  | typeof CORVUS_APPROVED_ACCOUNT_COLLECTION

/**
 * One row destined for `corvus_embeddings`, minus the vector itself.
 *
 * @remarks Field names mirror the migration's columns
 * (`20260828_155359_corvus_embeddings.ts`) in camelCase. `visibility` and
 * `publishedAt` are denormalized copies of the source document's gating and
 * schedule state so retrieval can filter on them in SQL without joining back
 * into Payload — see `src/access/canAccess.ts` for why the filter is
 * mandatory, not an optimization.
 */
export interface CorvusChunk {
  collection: CorvusChunkCollection
  docId: number
  chunkIndex: number
  title: string | null
  content: string
  contentHash: string
  sourceUrl: string | null
  visibility: 'public' | 'gated'
  publishedAt: string | null
}

/**
 * Target chunk size in estimated tokens (research §3.5: ~300–500 tokens).
 *
 * @remarks A chunk closes as soon as it reaches TARGET, and never grows past
 * MAX unless a single source block is itself larger than MAX (a long code
 * block, say) — an oversized block is kept whole rather than cut mid-token,
 * because splitting inside one is worse for retrieval than one fat chunk.
 */
export const TARGET_CHUNK_TOKENS = 400

/** Hard ceiling before a new block is forced into the next chunk. */
export const MAX_CHUNK_TOKENS = 500

/** Tokens of trailing text repeated at the head of the next chunk. */
export const CHUNK_OVERLAP_TOKENS = 50

/**
 * Rough token count — deliberately a heuristic, not a tokenizer.
 *
 * @remarks ~4 characters per token is the standard OpenAI rule of thumb. A
 * real tokenizer (`js-tiktoken`) would be a new runtime dependency for a
 * decision that only picks chunk boundaries; being 15% off just makes chunks
 * slightly larger or smaller, which retrieval quality is insensitive to at
 * this corpus size.
 *
 * @param text - Text to size.
 * @returns Estimated token count.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.trim().length / 4)
}

/**
 * Stable content fingerprint — the column that makes hook-driven refresh cheap.
 *
 * @remarks sha256 hex, matching the migration's `content_hash` comment. The
 * hook compares this against the stored row BEFORE calling the embedding
 * provider, so a metadata-only edit (a tag change, a re-slug) re-embeds
 * nothing and costs nothing.
 *
 * @param content - The exact chunk text that will be embedded.
 * @returns Lowercase hex sha256 digest.
 */
export function hashChunkContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * The site URL a chunk cites, per collection.
 *
 * @remarks Posts get their own article page; the four flat collections have no
 * per-document route, so they cite the index page that renders them. Corvus
 * renders these as markdown links in its grounded answers — the chat surface
 * already renders markdown, which is why citations need no client change.
 *
 * ## The one absolute URL (#147)
 *
 * `github-repos` is the exception, and it is an exception by nature rather
 * than by convenience: a repo's canonical address is on github.com, and this
 * site has no page that documents an individual repository. So the citation
 * this collection produces is `https://github.com/<owner>/<repo>` — the only
 * `sourceUrl` in the index that is not site-relative.
 *
 * Three downstream consequences, all deliberate and all already handled:
 *
 * - `buildGroundedSystem` renders it under the same `Source:` label, so it is
 *   a citation Corvus is permitted to write. Its extra `github-repos`
 *   paragraph is what stops the model reading the existing "the site's own
 *   page is the citation" sentence as a ban on citing the repo.
 * - `resolveCorvusLink` (#144) answers `external` for it, so a visitor
 *   clicking it gets streamdown's external-link confirmation. That is correct:
 *   the link really does leave the site.
 * - The eval scorers' `citedPaths` ignores non-site absolute URLs entirely, so
 *   a repo citation is invisible to `cites-a-real-source-url` and needs its
 *   own scorer rather than a widened one. See `evals/scorers.ts`.
 *
 * ## What the second argument is (#153)
 *
 * A **document**, for `posts` — because a placed post's citation is its section
 * URL and a slug alone cannot name `/work/northwind`. That is the same
 * narrowing `canonicalizeArticleUrl` took in this change, and the two seams
 * agree on purpose: a bare slug for a post is now a lie the type system can see.
 * A bare string is still accepted and read as a slug, because `github-repos`
 * genuinely has no document here — its identity is the `owner/name` string the
 * GitHub sync holds — and the four flat collections pass nothing at all.
 *
 * @param collection - Collection slug.
 * @param ref - For `posts`, the document (or any projection carrying `slug` and,
 * when placed, `path`); a bare slug string is accepted and read as unplaced. For
 * `work-history`, the document or slug naming the role's Page under `/work`
 * (#137): the document's `rolePage` when set (#552), else its `slug`; a row
 * with neither still cites `/`. For `github-repos`, the repo's
 * `owner/name` full name. For `projects`, the document carrying `slug` and
 * `caseStudy`: one with a case study cites `/projects/<slug>` (#582), any
 * other the index. Unused by `uses` and `tech-stack`, which cite the single
 * index page that renders them.
 * @returns A URL for the chunk to cite, or `null` when none applies.
 */
export function sourceUrlFor(
  collection: CorvusChunkCollection,
  ref?:
    string | (PathableDoc & { caseStudy?: unknown; rolePage?: unknown }) | null,
): string | null {
  const doc: PathableDoc & { caseStudy?: unknown; rolePage?: unknown } =
    typeof ref === 'string' ? { slug: ref } : (ref ?? {})
  switch (collection) {
    case 'posts':
      // Through the one path seam (#153): a PLACED post is cited at its section
      // URL, an unplaced one at `/articles/<slug>` exactly as before. Chunks
      // carry `sourceUrl` at write time, so a placement change has to reach the
      // stored rows — and it does NOT do so by re-embedding. A placement moves
      // `parent` and nothing else, so every chunk hash still matches and
      // `isContentUnchanged` short-circuits before the provider is ever called.
      // The refresh instead lands through `hasMetadataDrift`, which watches
      // `source_url` alongside `visibility` and `published_at` and repairs it
      // with a metadata-only UPDATE — no vectors, no tokens, no touched content
      // hash. See `src/lib/ai/embeddingsStore.ts`.
      return publicPathFor('posts', doc)
    case 'pages':
      // The served path (#208): a nested Page is cited at its full path —
      // `/work/northwind` — and the root Page at `/`. A path change moves no
      // text, so it reaches stored chunks through the metadata-only repair
      // described above, not a re-embed.
      return publicPathFor('pages', doc)
    case 'projects':
      // #582: a project with a case study is cited at its own page, by the
      // same rule that decides whether that page exists, so Corvus never
      // links a `/projects/<slug>` that 404s. Every other project is still a
      // row on the index.
      return hasCaseStudy({
        slug: typeof doc.slug === 'string' ? doc.slug : '',
        caseStudy: (doc.caseStudy ?? null) as never,
      })
        ? publicPathFor('projects', doc)
        : '/projects'
    case 'uses':
      return '/uses'
    case 'tech-stack':
      return '/tech'
    case 'work-history': {
      // #137: a role's public home is its Page under the `/work` section, and
      // `work-history` rows carry a slug precisely so this citation can be
      // composed without a route of their own. Composed here rather than
      // through `publicPathFor` on purpose: `work-history` is deliberately NOT
      // in `SLUG_ROUTED_COLLECTIONS` (nothing routes on its slug, and putting
      // it there would extend the #120 slug freeze to a collection with no URL
      // to protect), so this is the one place that knows the `/work` prefix.
      //
      // The fallback to `/` is the pre-#137 behaviour and is deliberately
      // kept: a row seeded before the slug field existed has no slug, and a
      // citation of `/work/` — a URL that 404s — would be strictly worse than
      // the homepage it used to cite.
      //
      // `rolePage` comes first (#552): a second title at one employer is its
      // own row with its own unique slug, but its story is told on the first
      // row's Page, so the row names that Page and is cited there. A blank one
      // falls through to the slug, never to `/work/`.
      const rolePage =
        typeof doc.rolePage === 'string' ? doc.rolePage.trim() : ''
      const slug = typeof doc.slug === 'string' ? doc.slug.trim() : ''
      const segment = rolePage || slug
      return segment ? `${WORK_SECTION_PREFIX}/${segment}` : '/'
    }
    case CORVUS_TECH_STACK_SUMMARY_COLLECTION:
      // The SAME citation the per-row chunks carry (#165). The summary is a
      // different view of exactly the page those rows render on, so whichever
      // passage answers, the visitor is sent to `/tech`.
      return '/tech'
    case CORVUS_APPROVED_ACCOUNT_COLLECTION:
      // Never derived (#559): an account's citation is the public source its
      // entry names, or none, and only the entry knows which.
      return null
    case CORVUS_PRIVATE_REPO_SUMMARY_COLLECTION:
      // Never derived (#193). A summary's citation is the `publicUrl` its
      // owner wrote, or none; there is no path this function could compose
      // that would not risk pointing at the private repository itself.
      return null
    case CORVUS_GITHUB_REPOS_COLLECTION: {
      const fullName = typeof ref === 'string' ? ref.trim() : ''
      // `owner/name`, both segments present. A half-formed value would
      // otherwise produce `https://github.com/brandonperfetti` — a real page
      // that is not this repo, which is a worse citation than none at all.
      return /^[\w.-]+\/[\w.-]+$/.test(fullName)
        ? `https://github.com/${fullName}`
        : null
    }
  }
}

/** Minimal structural view of a document; the chunkers never need Payload types. */
type SourceDoc = Record<string, unknown>

const str = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : ''

/**
 * Render one `"Field: value"` line, or `null` when there is no value.
 *
 * @remarks Coerces finite numbers because `str()` returns `''` for anything
 * non-string, and several labelled fields are numeric — `projects.year` is
 * `type: 'number'`, so `Year: 2026` never reached the embedded text and
 * "when was that project built" had no grounding even though the data was
 * right there. `NaN` and `Infinity` are deliberately still dropped: they are
 * corrupt data, not facts worth embedding.
 *
 * Booleans are deliberately NOT coerced. No call site labels a boolean today
 * (`work-history.current` is the only boolean any chunker reads, and it picks
 * the words `'Present'` and `employmentHistoryLead`'s `Current` rather than
 * emitting `true`), and a bare
 * `"Featured: true"` is worse grounding text than a purpose-written phrase.
 * A boolean field that earns a place in a chunk should get real wording at
 * its call site, which is a decision this helper should not silently make.
 *
 * @param name - Field label.
 * @param value - Raw field value.
 * @returns The rendered line, or `null` when the value is empty.
 */
const label = (name: string, value: unknown): string | null => {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : str(value)
  return text ? `${name}: ${text}` : null
}

/**
 * Take roughly `tokens` worth of trailing words from `text`.
 *
 * @remarks Word-aligned so the overlap never starts mid-word, which would
 * hand the embedding model a nonsense leading fragment.
 *
 * @param text - Source text.
 * @param tokens - Approximate token budget for the tail.
 * @returns The trailing slice, or `''` when `text` is empty.
 */
export function takeTailTokens(text: string, tokens: number): string {
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (!words.length) return ''

  const budget = tokens * 4
  const kept: string[] = []
  let size = 0
  for (let i = words.length - 1; i >= 0; i--) {
    const next = size + words[i].length + (kept.length ? 1 : 0)
    if (next > budget && kept.length) break
    kept.unshift(words[i])
    size = next
  }
  return kept.join(' ')
}

/**
 * Visibility of a document, defaulting to public exactly as `canAccess` does.
 *
 * @remarks Mirrors `canAccess`'s `doc?.access?.visibility ?? 'public'` so a
 * document with no access group is treated identically in both places. Any
 * value other than the two known ones is read as `'gated'` — an unrecognized
 * visibility must fail closed, never open.
 *
 * @param doc - The source document.
 * @returns `'public'` or `'gated'`.
 */
export function visibilityOf(doc: SourceDoc): 'public' | 'gated' {
  const access = doc.access as { visibility?: unknown } | null | undefined
  const raw = access?.visibility
  if (raw === undefined || raw === null || raw === 'public') return 'public'
  return 'gated'
}

/**
 * A Lexical rich-text value as one text segment per top-level block.
 *
 * @param value - A Lexical editor state (or anything else, which yields none).
 * @returns The non-empty plain-text segments, in document order.
 */
function richTextSegments(value: unknown): string[] {
  return lexicalToBlocks(value)
    .map((block) => flattenBlockText([block]))
    .filter((text) => text.length > 0)
}

/**
 * Pack text segments into chunk bodies near {@link TARGET_CHUNK_TOKENS}.
 *
 * @remarks Moved out of `chunkPost` unchanged when Pages started sharing it
 * (#208); posts chunk byte-identically, which `chunking.test.ts` pins. Each
 * body after the first opens with the tail of the one before it
 * ({@link CHUNK_OVERLAP_TOKENS}), so a sentence split across a boundary is
 * still findable from either side.
 *
 * @param segments - Plain-text segments, in document order.
 * @returns The chunk bodies; empty when there are no segments.
 */
function packSegments(segments: readonly string[]): string[] {
  const bodies: string[] = []
  let current: string[] = []
  let tokens = 0
  let overlap = ''

  const flush = () => {
    if (!current.length) return
    const body = current.join('\n')
    bodies.push(body)
    overlap = takeTailTokens(body, CHUNK_OVERLAP_TOKENS)
    current = []
    tokens = 0
  }

  for (const segment of segments) {
    const segmentTokens = estimateTokens(segment)
    if (current.length && tokens + segmentTokens > MAX_CHUNK_TOKENS) {
      flush()
    }
    if (!current.length && overlap) {
      current.push(overlap)
      tokens = estimateTokens(overlap)
    }
    current.push(segment)
    tokens += segmentTokens
    if (tokens >= TARGET_CHUNK_TOKENS) {
      flush()
    }
  }
  flush()
  return bodies
}

/**
 * Chunk a Post body into overlapping, block-aligned passages.
 *
 * @remarks Reuses the search index's existing text path
 * (`lexicalToBlocks` → `flattenBlockText`) rather than writing a second
 * Lexical walker. `flattenBlockText` is called one block at a time — it joins
 * everything it is handed into a single string, so passing the whole array
 * would destroy exactly the block boundaries this chunker splits on. Neither
 * helper is modified.
 *
 * Note that `flattenBlockText` lowercases its output. That is pre-existing
 * behavior shared with `/api/search`, and harmless here: embedding models are
 * effectively case-insensitive, and the human-readable identity of the chunk
 * comes from the title/excerpt prefix, which is not passed through it.
 *
 * Every chunk carries a `"<title> — <excerpt>"` prefix so a passage from deep
 * inside an article still says which article it is — without it, a chunk
 * about "the third approach" is unusable as grounding.
 *
 * A published post with an empty body still yields one prefix-only chunk, so
 * the article remains findable by title.
 *
 * @param doc - A Post document (published; the caller decides eligibility).
 * @returns Ordered chunks, `chunkIndex` starting at 0.
 */
export function chunkPost(doc: SourceDoc): CorvusChunk[] {
  const docId = Number(doc.id)
  const title = str(doc.title) || null
  const excerpt = str(doc.excerpt)
  const prefixParts = [title, excerpt].filter(Boolean) as string[]
  const prefix = prefixParts.join(' — ')

  const bodies = packSegments(richTextSegments(doc.content))

  if (!bodies.length) {
    if (!prefix) return []
    bodies.push('')
  }

  const visibility = visibilityOf(doc)
  const publishedAt = str(doc.publishedAt) || null
  // The document, not its slug: a placed post cites its section URL (#153).
  const sourceUrl = sourceUrlFor('posts', doc)

  return bodies.map((body, index) => {
    const content = prefix && body ? `${prefix}\n\n${body}` : prefix || body
    return {
      collection: 'posts',
      docId,
      chunkIndex: index,
      title,
      content,
      contentHash: hashChunkContent(content),
      sourceUrl,
      visibility,
      publishedAt,
    }
  })
}

/**
 * Page blocks whose text is the page's own writing, and so worth embedding
 * (#208). Every other block type is layout or a view of another collection.
 *
 * @remarks Decision D8(b) kept Pages out of the index as "mostly layout
 * chrome", and for most of them it still holds: of production's 15 published
 * Pages on 2026-11-25, seven carry nothing but a `spacer`, an archive, a form
 * or a photo strip `[measured, public /api/pages]`. What changed is that
 * `/work/<role>`, `/about` and `/how-i-work` now hold the site's longest prose,
 * none of it in any embedded collection. So a Page contributes only these
 * blocks, walked through `container` → `column` nesting, and a Page whose
 * text is below {@link MIN_PAGE_TEXT_TOKENS} contributes nothing at all: the
 * chrome stays out without an editor having to set anything.
 *
 * `workHistoryCard`, `featureCardGrid`, `postRollup`, `articlesArchive` and
 * the like are left out on purpose: they render rows another collection
 * already embeds, so taking their text would put the same fact in the window
 * twice under two citations.
 */
export const PAGE_TEXT_BLOCK_TYPES = [
  'heading',
  'lead',
  'prose',
  'content',
  'faqList',
] as const

/** The layout blocks a Page's text blocks may be nested inside. */
const PAGE_NESTING_BLOCKS: Record<string, string> = {
  container: 'columns',
  column: 'content',
}

/**
 * Below this many estimated tokens of text, a Page is not embedded (#208).
 *
 * @remarks Sized against production on 2026-11-25: the four `/work/<role>`
 * Pages, `/about`, `/how-i-work` and `/privacy` clear it by a wide margin,
 * and `/work` — a one-line lead over a card grid of the roles — does not.
 * A one-line page is a heading, not a passage; embedding it would put a
 * near-empty chunk into every career question's window.
 */
export const MIN_PAGE_TEXT_TOKENS = 60

/**
 * The text segments of a Page's layout, in reading order.
 *
 * @param blocks - The `layout` array, or a nested blocks array.
 * @returns One segment per heading, lead, paragraph or FAQ entry.
 */
function pageTextSegments(blocks: unknown): string[] {
  return [...new Set(collectPageText(blocks))]
}

/**
 * Walk a layout for {@link pageTextSegments}, duplicates included.
 *
 * @remarks The de-duplication sits one level up because the walk recurses:
 * the same paragraph placed twice, once `desktopOnly` and once `mobileOnly`
 * (the pattern `src/blocks/visibility.ts` exists for), is one passage to a
 * reader and must be one to retrieval too.
 *
 * @param blocks - The `layout` array, or a nested blocks array.
 * @returns Every text segment in reading order.
 */
function collectPageText(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return []
  const segments: string[] = []
  for (const raw of blocks) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    const type = str(block.blockType)
    const nested = PAGE_NESTING_BLOCKS[type]
    if (nested) {
      segments.push(...collectPageText(block[nested]))
      continue
    }
    switch (type) {
      case 'heading':
      case 'lead': {
        const text = str(block.text)
        if (text) segments.push(text)
        break
      }
      case 'prose':
        segments.push(...richTextSegments(block.content))
        break
      case 'content':
        for (const column of Array.isArray(block.columns)
          ? block.columns
          : []) {
          segments.push(
            ...richTextSegments(
              (column as { richText?: unknown } | null)?.richText,
            ),
          )
        }
        break
      case 'faqList': {
        const heading = str(block.heading)
        if (heading) segments.push(heading)
        for (const item of Array.isArray(block.items) ? block.items : []) {
          const entry = (item ?? {}) as { question?: unknown; answer?: unknown }
          const answer = richTextSegments(entry.answer).join('\n')
          const qa = [str(entry.question), answer].filter(Boolean).join('\n')
          if (qa) segments.push(qa)
        }
        break
      }
    }
  }
  return segments
}

/**
 * Chunk a Page by its text blocks only (#208).
 *
 * @remarks See {@link PAGE_TEXT_BLOCK_TYPES} for what is read and why. The
 * prefix is the title and subtitle, as a post's is its title and excerpt;
 * the citation is the Page's served path (`publicPathFor`), so a nested role
 * Page cites `/work/<slug>` and the root Page `/`. Drafts never reach here:
 * {@link isEmbeddable} refuses an unpublished Page exactly as it does a post.
 *
 * @param doc - The Page document.
 * @returns Ordered chunks, or `[]` for a Page with too little text.
 */
export function chunkPage(doc: SourceDoc): CorvusChunk[] {
  const segments = pageTextSegments(doc.layout)
  const textTokens = segments.reduce(
    (sum, segment) => sum + estimateTokens(segment),
    0,
  )
  if (textTokens < MIN_PAGE_TEXT_TOKENS) return []

  const title = str(doc.title) || null
  const prefix = [title, str(doc.subtitle)].filter(Boolean).join(' — ')
  const visibility = visibilityOf(doc)
  const publishedAt = str(doc.publishedAt) || null
  const sourceUrl = sourceUrlFor('pages', doc)

  return packSegments(segments).map((body, index) => {
    const content = prefix ? `${prefix}\n\n${body}` : body
    return {
      collection: 'pages',
      docId: Number(doc.id),
      chunkIndex: index,
      title,
      content,
      contentHash: hashChunkContent(content),
      sourceUrl,
      visibility,
      publishedAt,
    }
  })
}

const techNames = (value: unknown): string => {
  if (!Array.isArray(value)) return ''
  return value
    .map((entry) =>
      entry && typeof entry === 'object'
        ? str((entry as { name?: unknown }).name)
        : '',
    )
    .filter(Boolean)
    .join(', ')
}

const dateOnly = (value: unknown): string => str(value).slice(0, 10)

/**
 * The values `tech_stack.proficiency` may hold.
 *
 * @remarks Mirrors the `options` on `src/collections/TechStack.ts`. Written
 * out rather than derived from that config for the reason the label map below
 * gives — importing the collection would drag Payload's field types into a
 * module the eval fixtures load — and pinned against it by test, so the two
 * cannot disagree.
 */
export type TechProficiency = 'daily' | 'proficient' | 'familiar' | 'exploring'

/**
 * `tech_stack.proficiency`'s stored values, mapped to their admin labels.
 *
 * @remarks A copy of the `options` on `src/collections/TechStack.ts`, and
 * deliberately a copy rather than an import: that module pulls in Payload's
 * field types, and `chunking.ts` is imported by the eval fixture retriever
 * and by `scorers.test.ts`, neither of which should drag a CMS config in.
 * `chunking.test.ts` pins the pair against each other, so the copy cannot
 * drift silently.
 *
 * The label is what gets embedded (#165). The stored value is an enum —
 * `Proficiency: daily` — and "daily" in isolation reads as a frequency, not a
 * ranking, so a question phrased "what do you use most" had nothing in the
 * passage to match on. `Proficiency: Daily driver` says the thing the field
 * means, in the words a visitor would use.
 *
 * Keyed by {@link TechProficiency} rather than by `string`, so a typo cannot
 * silently produce a map with no `daily` key — which would disable the lead
 * sentence and the ranking signal with it, and would do so without failing
 * anything but a keyed eval run.
 */
export const TECH_PROFICIENCY_LABELS: Record<TechProficiency, string> = {
  daily: 'Daily driver',
  proficient: 'Proficient',
  familiar: 'Familiar',
  exploring: 'Exploring',
}

/**
 * The stored `proficiency` value that marks Brandon's everyday stack.
 *
 * @remarks Named because three things key on it: the lead sentence below, the
 * ranking rule in `groundedSystem.ts`, and the docs. Ten rows carry it on the
 * production database — TypeScript, Node.js, React, Next.js, GraphQL,
 * Tailwind CSS, Clerk, Supabase, Vercel and AI SDK — measured 2026-09-04
 * (#165).
 */
export const DAILY_DRIVER_PROFICIENCY: TechProficiency = 'daily'

/**
 * The human label for a stored proficiency value.
 *
 * @param proficiency - The stored enum value, possibly empty.
 * @returns The admin label, or the raw value when it is not one we know
 * (a value added to the collection before this map catches up embeds as
 * itself rather than disappearing from the chunk).
 */
export function techProficiencyLabel(proficiency: string): string {
  // Widened to `string` at the boundary on purpose: `doc.proficiency` arrives
  // from a Payload document as unknown data, so the lookup has to tolerate a
  // value the union does not name. The `??` below is what handles that, and
  // the return type says an unknown value passes through rather than
  // disappearing from the chunk.
  return (
    (TECH_PROFICIENCY_LABELS as Record<string, string | undefined>)[
      proficiency
    ] ?? proficiency
  )
}

/**
 * The sentence that opens a daily-driver technology's chunk (#165).
 *
 * @remarks The measured defect: asked "What tech do you use?" on production
 * (2026-09-04) Corvus answered TypeScript, TanStack, Vite, Vercel and Expo —
 * Next.js and React, the stack behind most of Brandon's repositories, absent.
 * Retrieval is pure vector similarity, so the answer was whichever `tech-stack`
 * rows happened to embed nearest the phrasing, and a bare `Proficiency: daily`
 * line gave the ranking signal almost no surface to be found by.
 *
 * A sentence, not another label, and FIRST in the chunk: labelled fields embed
 * as a list of attributes, while prose about what Brandon reaches for most days
 * is the shape a "what do you use?" question actually resembles.
 *
 * Its VOCABULARY is constrained, and measurably so. The eval tier scores by
 * query-term coverage rather than cosine distance (`fixtures/retriever.ts`),
 * so a word in this sentence is a word every daily-driver chunk now matches
 * on. A first draft carrying "stack", "technologies" and "works" lifted all
 * six daily fixture rows over the Vitest and PostgreSQL rows for
 * "which testing tool appears in the tech stack" and
 * "what proficiency does the tech stack give PostgreSQL", breaking four
 * retrieval preconditions in `evals/scorers.test.ts` `[measured, 2026-09-04]`.
 * The wording below deliberately avoids the vocabulary those questions share
 * with the labels. That is an artefact of the stand-in retriever, not of
 * production embeddings — but the preconditions it protects are what keep a
 * keyed eval run measuring Corvus rather than measuring a fixture.
 *
 * Note this changes chunk TEXT, so it changes `contentHash` — the four rows
 * this affects re-embed on their next save, and
 * `scripts/backfill-corvus-embeddings.ts` is what applies it to the whole
 * corpus at once. Until one of those runs, stored rows keep the old wording;
 * the prompt rule ships independently and does not wait for them.
 *
 * @param proficiency - The stored proficiency value.
 * @param name - The technology's name, so the sentence names it.
 * @returns The lead sentence, or `null` for every other proficiency.
 */
export function dailyDriverLead(
  proficiency: string,
  name: string,
): string | null {
  if (proficiency !== DAILY_DRIVER_PROFICIENCY) return null
  const subject = name || 'This'
  return `${subject} is one of Brandon Perfetti's daily drivers — he reaches for it most days, rather than having only tried it.`
}

/**
 * The sentence that opens a `work-history` chunk (#236).
 *
 * @remarks The measured defect: on staging (2026-09-15) the same career
 * question retrieved the work-history passages on one ask and repository or
 * project notes on the next, and "Tell me about Brandon's work history and the
 * companies he's worked at" declined for lack of grounding. A role embedded as
 * bare `Company:` / `Title:` / `Period:` labels shares almost no vocabulary
 * with a career question, so on production's public corpus those passages sat
 * at 0.35–0.43 cosine — level with the "Brandon Perfetti's Portfolio" project
 * — and on that last question none cleared `CORVUS_SIMILARITY_FLOOR`
 * [measured 2026-11-25: text-embedding-3-small over the public posts,
 * projects, uses, tech-stack and work-history API corpus plus the repo
 * fixtures, 10 queries].
 *
 * With this sentence first, work history ranks first on all seven
 * career-shaped queries measured (0.45–0.48 on the work-history question),
 * the current role ranks first for "where does he currently work", and the top
 * five for "what does this site run on", "what tech does Brandon use" and
 * "has Brandon built anything with Next.js" are identical to before.
 *
 * The WORDING is the finding, not a detail. A draft that opened "Brandon's
 * current job … he works at" (the `dailyDriverLead` shape) won the career
 * questions too, but then took four of the five slots on "what tech does
 * Brandon use" — a sentence about Brandon resembles every question about
 * Brandon. "Employer" and "work history" are career words a stack or project
 * question does not use, so keep the name out of it. A longer draft ("…, the
 * company where he worked as …") started taking a slot on "has Brandon built
 * anything with Next.js"; this one did not. "Work history" and "employment
 * history" both ranked work history first on all seven career queries;
 * "work history" is also what the eval tier's term-coverage retriever needs
 * to match "work history" and "worked" (`evals/fixtures/retriever.ts`).
 *
 * Note this changes chunk TEXT, so it changes `contentHash`: the four rows
 * re-embed on their next save or the next `backfill-corvus-embeddings.ts` run
 * (the weekly `corvus-backfill.yml`).
 *
 * @param company - The employer's name.
 * @param title - The role's title.
 * @param current - Whether this is the role he holds now.
 * @returns The lead sentence, or `null` when there is no company to name.
 */
export function employmentHistoryLead(
  company: string,
  title: string,
  current: boolean,
): string | null {
  if (!company) return null
  const role = title ? `${title} at ${company}` : company
  return `${current ? 'Current' : 'Past'} employer in his work history: ${role}.`
}

/**
 * The second tier the summary is allowed to NAME, and the only one (#165).
 *
 * @remarks `TECH_PROFICIENCY_RANKING_RULE` asks for two tiers and says which
 * is which, so naming `proficient` is what the prompt already expects. It
 * stops there on purpose: the same rule says "never headline a Familiar or
 * Exploring entry as something he uses", and a summary chunk carrying those
 * two would hand the model exactly the material that rule forbids it to
 * headline, in the passage most likely to be retrieved for a stack question.
 * Carrying them is the one shape here that could make Corvus WORSE.
 */
const SUMMARY_SECOND_TIER: TechProficiency = 'proficient'

/**
 * One `tech-stack` row, as the summary composer needs to read it.
 *
 * @remarks Both fields are `unknown` and the rest of the document is tolerated,
 * because this is fed straight from `payload.find` and from the eval fixtures:
 * the composer's whole job on the way in is to decide what it can trust, not to
 * assume the shape it was handed. See {@link chunkTechStackSummary}.
 */
export interface TechStackSummaryRow {
  name?: unknown
  proficiency?: unknown
  [key: string]: unknown
}

/** What {@link chunkTechStackSummary} composed, and what it had to drop. */
export interface TechStackSummaryComposition {
  /** The chunk, or `[]` when no row carries the daily tier. */
  chunks: CorvusChunk[]
  /** Daily-driver names, in the order the rows arrived. */
  daily: string[]
  /**
   * Rows that carry neither a usable name nor a known tier.
   *
   * @remarks Returned rather than logged, because this module is pure and the
   * eval fixtures import it. `techStackSummarySync.ts` is what puts these
   * through `payload.logger`. See the wave-7 learning this guards against:
   * production data can be missing the field a shipped feature depends on with
   * no error anywhere — all four `work-history` rows carried `slug: null` and
   * would have re-embedded citing the homepage. The analogue here is a row
   * Brandon believes is `daily` carrying `''`: the summary silently omits it
   * and the failure looks like a retrieval problem rather than a data one.
   */
  skipped: Array<{ name: string; proficiency: string }>
}

/**
 * Compose the one chunk that carries Brandon's whole daily-driver tier (#165).
 *
 * @remarks **The measured problem is granularity, not ranking.** Retrieval
 * hands the model five passages (`DEFAULT_RETRIEVAL_TOP_K`) and a `tech-stack`
 * row is one chunk each, so five slots can never carry fourteen daily drivers
 * — `[measured, 2026-09-10]` fourteen per-row chunks are ~730 estimated tokens
 * against a window of ~255. One passage can. That arithmetic is the whole
 * design: no query-shape detection is added, so there is nothing new to
 * collide with #167's routing, and the fix is measurable in the ordinary way.
 *
 * **It sits ALONGSIDE the per-row chunks, never replacing them.** The per-row
 * chunk is the only passage carrying a technology's `Category`, `URL` and
 * `Notes`, and four retrieval preconditions in `evals/scorers.test.ts` assert
 * that a narrow question ("what proficiency does the tech stack give
 * PostgreSQL") still lands on its own row. Deleting those would be a
 * regression, not a trade-off. Nothing in this function touches them —
 * `chunking.test.ts` pins that as an assertion rather than an intention.
 *
 * **Shape "C", compact by construction.** One line of names, one sentence
 * saying the line is the COMPLETE tier (in the clean case — see the `skipped`
 * paragraph below for what it says instead), one sentence naming the second
 * tier.
 * `[measured, this tree's estimator]` ~87 estimated tokens for fourteen daily
 * drivers — comfortably one chunk under {@link TARGET_CHUNK_TOKENS}, so no
 * splitting logic applies and none is written. In the clean case the
 * "complete tier" sentence is also the double-counting mitigation: with the
 * summary and two or three
 * per-row daily chunks in the same window the model sees some names twice, and
 * a passage that says "these are all of them" makes the duplicate read as
 * detail rather than as a second, shorter list.
 *
 * Whenever `skipped` is non-empty the passage stops vouching for the page.
 * The third sentence is DROPPED: it asserts something about every other row,
 * and a skipped row is precisely one whose tier this composer could not read —
 * leaving it in would embed a confident claim about rows nobody classified.
 * The second sentence is QUALIFIED for the same reason: a skipped row may
 * itself be a daily driver whose stored tier is unreadable, so "the complete
 * tier, all N of them" is a claim the composer cannot make either (CodeRabbit
 * on #235 — Corvus would cite `/tech` for a list it cannot know is whole,
 * against the never-fabricate rule). The line of names stays exactly as true
 * as it was; what changes is how much the passage claims about it.
 *
 * **It costs nothing against #138.** The 1024-token ceiling is
 * `maxOutputTokens`, a COMPLETION budget; a retrieved passage is input and
 * does not touch it `[source: evals/corvus-helpers.ts, src/lib/security/guardrails.ts]`.
 *
 * `proficiency` is read defensively on purpose — see {@link
 * TechStackSummaryComposition.skipped}.
 *
 * @param rows - Every published `tech-stack` row, in the order to name them.
 * @returns The chunk plus what was named and what was dropped.
 */
export function chunkTechStackSummary(
  rows: readonly TechStackSummaryRow[],
): TechStackSummaryComposition {
  const daily: string[] = []
  const skipped: Array<{ name: string; proficiency: string }> = []

  for (const row of rows) {
    const name = str(row.name)
    const proficiency = str(row.proficiency)
    // An unnamed row cannot appear in a line of names, and a row whose tier is
    // `''` or a value this module does not know is NOT silently treated as
    // daily — it is reported. Both are the same failure from the summary's
    // point of view: a row that should have been in the tier and is not.
    //
    // `Object.hasOwn`, not `in`: `in` walks the prototype chain, so a stored
    // value of `toString` (or `constructor`, or `valueOf`) would test TRUE
    // against an object literal and sail past this guard — neither named in the
    // tier nor reported in `skipped`, which is exactly the silent swallow this
    // channel exists to prevent. Unlikely from a Payload select field, and the
    // guard's whole job is paranoia about what the database actually holds.
    if (!name || !Object.hasOwn(TECH_PROFICIENCY_LABELS, proficiency)) {
      skipped.push({ name, proficiency })
      continue
    }
    if (proficiency === DAILY_DRIVER_PROFICIENCY) daily.push(name)
  }

  // No daily tier, no summary. Returning `[]` rather than a chunk saying "he
  // has no daily drivers" is what lets the sync DELETE the row: an empty tier
  // is a data state the index must reflect, not a sentence to embed.
  if (!daily.length) return { chunks: [], daily, skipped }

  const dailyLabel = TECH_PROFICIENCY_LABELS[DAILY_DRIVER_PROFICIENCY]
  const secondLabel = TECH_PROFICIENCY_LABELS[SUMMARY_SECOND_TIER]
  // Both claims about the page are gated on nothing having been SKIPPED: a
  // skipped row is one whose tier is `''` or unrecognised, so "the complete
  // tier" and "other entries are marked <second tier> or lower" are each a
  // claim about exactly the rows this composition could not read. The clean
  // case keeps both verbatim — the "complete" sentence is the double-counting
  // mitigation the docblock argues for; the qualified one gives up that
  // mitigation rather than state a completeness it cannot know.
  const content = [
    `${dailyLabel}s: ${daily.join(', ')}.`,
    skipped.length
      ? `Those are the ${daily.length} entries Brandon Perfetti's /tech page currently marks ${dailyLabel}; the list may be incomplete.`
      : `That is the complete ${dailyLabel} tier on Brandon Perfetti's /tech page — all ${daily.length} of them, not a sample.`,
    skipped.length
      ? null
      : `Other entries on that page are marked ${secondLabel} or lower, not ${dailyLabel}.`,
  ]
    .filter(Boolean)
    .join('\n')

  return {
    chunks: [
      {
        collection: CORVUS_TECH_STACK_SUMMARY_COLLECTION,
        docId: TECH_STACK_SUMMARY_DOC_ID,
        chunkIndex: 0,
        title: `${dailyLabel}s`,
        content,
        contentHash: hashChunkContent(content),
        sourceUrl: sourceUrlFor(CORVUS_TECH_STACK_SUMMARY_COLLECTION),
        // Public by construction, exactly as the per-row `tech-stack` chunks
        // are: `/tech` is an anonymous page, and every name here is already
        // rendered on it.
        visibility: 'public',
        publishedAt: null,
      },
    ],
    daily,
    skipped,
  }
}

/**
 * Render one flat-collection document as a single labelled record.
 *
 * @remarks These four collections are small, flat, and draft-free — a
 * Project or a WorkHistory entry is already about the size of one chunk, so
 * splitting it would only separate a job title from its dates. The labelled
 * `"Field: value"` shape is what makes them answer the questions #82 says
 * Corvus currently paraphrases from the persona prompt ("where has Brandon
 * worked", "what's in his stack").
 *
 * A project with a case study (#582) is the one exception to "one chunk": its
 * record stays chunk 0, and the case study follows as article-style chunks,
 * all citing `/projects/<slug>`.
 *
 * @param collection - One of the four flat collections.
 * @param doc - The document.
 * @returns The record chunk (plus a project's case-study chunks), or `[]`
 * when the record is empty.
 */
export function chunkFlatRecord(
  collection: Exclude<CorvusCollectionSlug, 'posts'>,
  doc: SourceDoc,
): CorvusChunk[] {
  let title: string | null = null
  let lines: Array<string | null> = []

  switch (collection) {
    case 'projects':
      title = str(doc.title) || null
      lines = [
        label('Project', doc.title),
        label('Year', doc.year),
        label('Description', doc.description),
        label('Link', doc.link),
        label('Tech', techNames(doc.tech)),
      ]
      break
    case 'uses':
      title = str(doc.title) || null
      lines = [
        label('Uses entry', doc.title),
        label('Category', doc.category),
        label('Description', doc.description),
        label('Link', doc.link),
      ]
      break
    case 'tech-stack': {
      title = str(doc.name) || null
      const proficiency = str(doc.proficiency)
      lines = [
        dailyDriverLead(proficiency, str(doc.name)),
        label('Technology', doc.name),
        label('Category', doc.category),
        label('Proficiency', techProficiencyLabel(proficiency)),
        label('URL', doc.url),
        label('Notes', doc.notes),
      ]
      break
    }
    case 'work-history': {
      const company = str(doc.company)
      const role = str(doc.title)
      title = [company, role].filter(Boolean).join(' — ') || null
      const start = dateOnly(doc.startDate)
      // One status for the lead AND the period. The collection says an empty
      // `endDate` means a current role and does not require `current`, so a
      // row with neither must read as current in both places, not "Past
      // employer" beside "– Present" (#236 review).
      const endDate = dateOnly(doc.endDate)
      const isCurrent = doc.current === true || !endDate
      lines = [
        employmentHistoryLead(company, role, isCurrent),
        label('Company', company),
        label('Title', role),
        start ? `Period: ${start} – ${isCurrent ? 'Present' : endDate}` : null,
        label('Description', doc.description),
      ]
      break
    }
  }

  const content = lines.filter(Boolean).join('\n')
  if (!content) return []

  const sourceUrl = sourceUrlFor(collection, {
    slug: typeof doc.slug === 'string' ? doc.slug : undefined,
    caseStudy: doc.caseStudy,
    rolePage: doc.rolePage,
  })
  const visibility = visibilityOf(doc)

  return [
    {
      collection,
      docId: Number(doc.id),
      chunkIndex: 0,
      title,
      content,
      contentHash: hashChunkContent(content),
      // The document, not nothing: `work-history` composes
      // `/work/<rolePage ?? slug>` from it (#137, #552), and a project with a
      // case study cites `/projects/<slug>` (#582). `uses` and `tech-stack`
      // cite a fixed index page and ignore the argument entirely, so passing
      // it is free.
      sourceUrl,
      // These four collections carry no access group — they render on public
      // pages, so they are public by construction. Reading through
      // `visibilityOf` anyway means a future access group on any of them is
      // honoured the day it is added, instead of silently embedding as public.
      visibility,
      publishedAt: null,
    },
    ...(collection === 'projects'
      ? caseStudyChunks(doc, title, sourceUrl, visibility)
      : []),
  ]
}

/**
 * A project's case study as chunks after its record chunk (#582).
 *
 * @remarks Chunked like an article body (`packSegments`), because a case
 * study is prose of any length, not a labelled row. Each chunk opens with
 * the project's title so a retrieved passage still says which project it is
 * about. Only a case study that would be served counts ({@link hasCaseStudy});
 * one with no visible text adds nothing, so the record chunk at index 0 stays
 * byte-identical for every project without one and their stored rows are not
 * re-embedded.
 */
function caseStudyChunks(
  doc: SourceDoc,
  title: string | null,
  sourceUrl: string | null,
  visibility: CorvusChunk['visibility'],
): CorvusChunk[] {
  if (
    !hasCaseStudy({
      slug: typeof doc.slug === 'string' ? doc.slug : '',
      caseStudy: (doc.caseStudy ?? null) as never,
    })
  ) {
    return []
  }
  const prefix = title ? `${title} — case study` : 'Case study'
  return packSegments(richTextSegments(doc.caseStudy)).map((body, index) => {
    const content = `${prefix}\n\n${body}`
    return {
      collection: 'projects',
      docId: Number(doc.id),
      chunkIndex: index + 1,
      title,
      content,
      contentHash: hashChunkContent(content),
      sourceUrl,
      visibility,
      publishedAt: null,
    }
  })
}

/**
 * Chunk any embedded collection's document.
 *
 * @param collection - Collection slug.
 * @param doc - The document.
 * @returns Ordered chunks for that document.
 */
export function chunkDocument(
  collection: CorvusCollectionSlug,
  doc: SourceDoc,
): CorvusChunk[] {
  if (collection === 'posts') return chunkPost(doc)
  if (collection === 'pages') return chunkPage(doc)
  return chunkFlatRecord(collection, doc)
}

/**
 * Is this document eligible to be in the index at all?
 *
 * @remarks Posts, Pages and Projects are drafts-enabled, so only a published
 * `_status` is embeddable: every autosave tick writes a draft version and must
 * cost zero provider dollars, and a draft Page or an unpublished project must
 * never become a passage an anonymous chat can quote (#208, #581). The three
 * other flat collections have no drafts, so they are always eligible.
 *
 * Future-dated posts ARE embedded, and excluded at QUERY time by retrieval's
 * `published_at <= now()` predicate rather than here. That is deliberate and
 * is the only correct place for it: nothing fires a hook when a clock passes a
 * timestamp, so a write-time skip would leave a scheduled post missing from
 * the index indefinitely after its publication date arrived. Filtering in SQL
 * makes it appear the moment it is due, with no re-embed and no cron.
 *
 * @param collection - Collection slug.
 * @param doc - The document.
 * @returns `true` when the document's chunks belong in `corvus_embeddings`.
 */
export function isEmbeddable(
  collection: CorvusCollectionSlug,
  doc: SourceDoc,
): boolean {
  if (!hasCorvusDrafts(collection)) return true
  return doc._status === 'published'
}
