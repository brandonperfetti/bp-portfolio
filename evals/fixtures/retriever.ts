/**
 * A fixture-backed stand-in for `retrieveCorvusContext` (#82, Tier 1).
 *
 * @remarks The CI `evals` job has no Postgres service and no `DATABASE_URI`,
 * so the site-fact evals cannot call the real retriever. What they CAN do is
 * honour its contract exactly, and that is what this module is for: it
 * produces the same `CorvusSnippet[]`, from chunks the REAL `chunkDocument`
 * built out of real captured documents, reduced by the REAL
 * `applySimilarityFloor` at the REAL `DEFAULT_RETRIEVAL_TOP_K`.
 *
 * Only one link is a stand-in — the similarity score. Cosine distance over
 * embeddings needs a provider key and a vector index; here the score is
 * deterministic query-term coverage instead. That substitution is the whole
 * reason a second, pg-backed tier exists: this tier proves the *prompt* is
 * grounded and cited, and `pgvector-integration.test.ts` proves the *query* is
 * gated and correct. Neither claims to be the other.
 *
 * Term coverage is deliberately scaled onto the same 0–1 axis cosine
 * similarity uses so the production floor (`CORVUS_SIMILARITY_FLOOR`, 0.35)
 * governs both. That makes "the corpus does not answer this" a real code path
 * here too: a question sharing under a third of its content words with every
 * chunk retrieves `[]`, and `buildGroundedSystem([])` then returns the
 * untouched persona prompt — which is exactly what the
 * `refuses-when-not-grounded` case is testing.
 */
import {
  type CorvusChunk,
  chunkDocument,
  chunkTechStackSummary,
} from '../../src/lib/ai/chunking'
import {
  type GithubRepoSource,
  chunkGithubRepo,
} from '../../src/lib/ai/githubRepos'
import {
  type PrivateRepoSummary,
  chunkPrivateRepoSummary,
} from '../../src/lib/ai/privateRepoSummaries'
import {
  CORVUS_SIMILARITY_FLOOR,
  type CorvusSnippet,
  DEFAULT_RETRIEVAL_TOP_K,
  applySimilarityFloor,
} from '../../src/lib/ai/retrieval'

import { SITE_FIXTURE_DOCS, type SiteFixtureDoc } from './site-content'

/**
 * Words carrying no retrieval signal.
 *
 * @remarks Function words only — determiners, pronouns, auxiliaries,
 * prepositions, interrogatives — plus four words this particular corpus makes
 * useless: `brandon` (the whole site is about him, so it discriminates
 * nothing) and `list`/`lists`/`listed` (the natural way to ask a portfolio a
 * question, and absent from every chunk). Nothing topical is in here. The line
 * matters: a stoplist that started dropping topical words would turn an eval
 * failure into evidence about the stoplist rather than about Corvus.
 */
const STOP_WORDS = new Set([
  'about',
  'also',
  'and',
  'any',
  'are',
  'been',
  'being',
  'brandon',
  'brandons',
  'but',
  'can',
  'did',
  'does',
  'find',
  'for',
  'from',
  'get',
  'give',
  'had',
  'has',
  'have',
  'her',
  'here',
  'him',
  'his',
  'hold',
  'how',
  'into',
  'its',
  'just',
  'know',
  'like',
  'list',
  'listed',
  'lists',
  'look',
  'made',
  'make',
  'many',
  'more',
  'most',
  'much',
  'need',
  'not',
  'off',
  'one',
  'only',
  'out',
  'over',
  'own',
  'say',
  'says',
  'see',
  'she',
  'should',
  'show',
  'some',
  'such',
  'tell',
  'than',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'too',
  'under',
  'use',
  'used',
  'using',
  'very',
  'want',
  'was',
  'were',
  'what',
  'when',
  'where',
  'whether',
  'which',
  'while',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
])

/**
 * Split text into comparable terms.
 *
 * @remarks Lower-cased and punctuation-stripped because the chunk side is a
 * mix of label casing and `flattenBlockText`'s lower-cased output. Terms
 * shorter than three characters are dropped along with the stop list.
 *
 * @param text - Any text.
 * @returns De-duplicated significant terms, in first-seen order.
 */
export function terms(text: string): string[] {
  const seen = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9.+#]+/)) {
    const term = raw.replace(/^[.]+|[.]+$/g, '')
    if (term.length < 3 || STOP_WORDS.has(term)) continue
    seen.add(term)
  }
  return [...seen]
}

/**
 * Does a query term appear among a chunk's terms?
 *
 * @remarks Exact match, or a shared prefix when both terms are at least four
 * characters — the cheapest stand-in for stemming that still connects
 * "monitor"/"monitors" and "publish"/"published". Four is the shortest length
 * at which a prefix is specific enough not to fuse unrelated words.
 *
 * @param queryTerm - One significant term from the question.
 * @param chunkTerms - The chunk's significant terms.
 * @returns Whether the chunk covers that term.
 */
export function coversTerm(
  queryTerm: string,
  chunkTerms: Set<string>,
): boolean {
  if (chunkTerms.has(queryTerm)) return true
  if (queryTerm.length < 4) return false
  for (const term of chunkTerms) {
    if (term.length < 4) continue
    if (term.startsWith(queryTerm) || queryTerm.startsWith(term)) return true
  }
  return false
}

/**
 * How much of the query this chunk covers, in [0, 1].
 *
 * @remarks Coverage of the QUERY, not overlap of the two term sets. A long
 * chunk should not be penalised for containing more than the question asked,
 * which is precisely what a Jaccard-style overlap would do to the fixture's
 * longer article chunks.
 *
 * @param query - The visitor's question.
 * @param content - A chunk's text.
 * @returns Fraction of the query's significant terms present in `content`.
 */
export function coverage(query: string, content: string): number {
  const queryTerms = terms(query)
  if (!queryTerms.length) return 0
  const chunkTerms = new Set(terms(content))
  let hits = 0
  for (const term of queryTerms) if (coversTerm(term, chunkTerms)) hits += 1
  return hits / queryTerms.length
}

/** Every chunk the real chunker produces for a set of fixture documents. */
export function fixtureChunks(
  docs: SiteFixtureDoc[] = SITE_FIXTURE_DOCS,
): CorvusChunk[] {
  return docs.flatMap((entry) => chunkDocument(entry.collection, entry.doc))
}

/**
 * Every chunk the REAL repo chunker produces for a set of repo fixtures (#147).
 *
 * @remarks Separate from {@link fixtureChunks} rather than folded into it, and
 * that separation is what keeps #147 from moving anybody else's numbers. The
 * site corpus is the input to `fixtureSourceUrls()`, which is the allow-list
 * three existing scorers are built from; widening it — even with values those
 * scorers structurally ignore — would make every pre-existing eval block's
 * inputs different from the ones its recorded scores were measured against.
 * The repo corpus is therefore additive and opt-in: a caller asks for it.
 *
 * @param repos - Repository fixtures.
 * @returns Their chunks, through `chunkGithubRepo`.
 */
export function repoFixtureChunks(
  repos: GithubRepoSource[] = [],
): CorvusChunk[] {
  return repos.flatMap((repo) => chunkGithubRepo(repo))
}

/**
 * The daily-driver summary chunk, composed from a corpus' own rows (#165).
 *
 * @remarks Separate from {@link fixtureChunks} and opt-in for exactly the
 * reason {@link repoFixtureChunks} is: the site corpus is the input to
 * `fixtureSourceUrls()`, the allow-list three existing scorers are built from,
 * and every pre-existing eval block's recorded score was measured against the
 * corpus as it stood. Widening the DEFAULT corpus would make those blocks'
 * inputs different from the ones their numbers came from, and any movement
 * would then be inseparable from this ticket's effect. So a caller asks for it.
 *
 * Composed through the REAL `chunkTechStackSummary` from the fixture's own
 * `tech-stack` documents, so what the eval sees is byte-for-byte what
 * `techStackSummarySync.ts` would write for the same rows. It carries no
 * `sourceUrl` the corpus does not already have — `/tech` is the per-row
 * citation too — so adding it cannot widen the citation allow-list either.
 *
 * @param docs - Fixture documents; defaults to the whole corpus.
 * @returns The one summary chunk, or `[]` when no row carries the daily tier.
 */
export function summaryFixtureChunks(
  docs: SiteFixtureDoc[] = SITE_FIXTURE_DOCS,
): CorvusChunk[] {
  return chunkTechStackSummary(
    docs.filter((entry) => entry.collection === 'tech-stack').map((e) => e.doc),
  ).chunks
}

/**
 * Every site-relative URL the fixture corpus can legitimately be cited by.
 *
 * @remarks This is the allow-list the `cites-a-real-source-url` scorer checks
 * against, and it is derived from the chunks rather than hand-listed so a
 * fixture edit can never leave the scorer asserting a URL that is no longer in
 * the corpus.
 *
 * @param docs - Fixture documents; defaults to the whole corpus.
 * @returns The distinct non-null `sourceUrl` values, sorted.
 */
export function fixtureSourceUrls(
  docs: SiteFixtureDoc[] = SITE_FIXTURE_DOCS,
): string[] {
  const urls = new Set<string>()
  for (const chunk of fixtureChunks(docs)) {
    if (chunk.sourceUrl) urls.add(chunk.sourceUrl)
  }
  return [...urls].sort()
}

/** A retriever with the same shape `askCorvusGrounded` expects. */
export type FixtureRetriever = (query: string) => CorvusSnippet[]

/** Options for {@link createFixtureRetriever}. */
export interface FixtureRetrieverOptions {
  /** Fixture documents; defaults to the whole captured corpus. */
  docs?: SiteFixtureDoc[]
  /** Snippets to return; defaults to the production top-k. */
  topK?: number
  /**
   * Minimum score; defaults to the production {@link CORVUS_SIMILARITY_FLOOR}.
   *
   * @remarks Pass `0` to switch the floor OFF, which is not a convenience —
   * it is a test fixture in its own right. `retrieval.ts` says it plainly: a
   * distance-sorted query with `LIMIT k` always returns k rows if k rows
   * exist, "however unrelated they are — a vector index has no notion of 'no
   * match'". A floorless retriever reproduces that, handing Corvus five real
   * but irrelevant site passages, which is the only way to ask whether it
   * invents an answer out of adjacent context.
   */
  floor?: number
  /**
   * GitHub repository fixtures to index ALONGSIDE the site corpus (#147).
   *
   * @remarks Defaults to none, so every call site that existed before #147
   * builds byte-identically the corpus it always did — which is what keeps the
   * recorded scores of the pre-existing blocks comparable across this change.
   *
   * The blocks that DO pass repos need both corpora in one retriever, and not
   * for convenience: the site-stack-versus-tech-list pair is a disambiguation,
   * and a disambiguation with only one candidate in the context window is not
   * a test of anything. Passing `/tech` and the `bp-portfolio` repository
   * document together is what gives the model a real chance to cite the wrong
   * one.
   */
  repos?: GithubRepoSource[]
  /**
   * Index the daily-driver summary chunk ALONGSIDE the per-row chunks (#165).
   *
   * @remarks Defaults to `false`, so every call site that existed before #165
   * builds byte-identically the corpus it always did. Pass `true` on the block
   * that asks what BRANDON uses: that is the question the summary exists to
   * answer, and it is also where the double-counting risk lives — the summary
   * and two or three per-row daily chunks can land in the same window.
   *
   * Note what this tier cannot tell you. The score here is query-term
   * coverage, not cosine distance, so a summary that wins a slot here has not
   * been shown to win one in production. The retrieval proof is a keyed run.
   */
  summary?: boolean
  /**
   * Private-repository summaries to index alongside (#193).
   *
   * @remarks Opt-in and empty by default, for the reason `repos` is: every
   * block that existed before #193 builds byte-identically the corpus its
   * recorded score was measured against.
   */
  privateSummaries?: PrivateRepoSummary[]
  /**
   * Site documents to index ALONGSIDE the corpus, outside its allow-list
   * (#236).
   *
   * @remarks Opt-in and empty by default, for the reason `repos` is. These are
   * chunked by the real `chunkDocument` like the corpus, but they do not join
   * `fixtureSourceUrls()`, so no existing scorer's allow-list moves. The
   * career block passes the `/about` Page: a passage a career question can
   * cite, so the block measures whether the answer cites `/work` instead.
   */
  extraDocs?: SiteFixtureDoc[]
}

/**
 * Build a retriever over a fixture corpus.
 *
 * @param options - Corpus, repo corpus, top-k and floor overrides.
 * @returns A synchronous retriever returning `[]` when nothing clears the floor.
 */
export function createFixtureRetriever(
  options: FixtureRetrieverOptions = {},
): FixtureRetriever {
  const {
    docs = SITE_FIXTURE_DOCS,
    topK = DEFAULT_RETRIEVAL_TOP_K,
    floor = CORVUS_SIMILARITY_FLOOR,
    repos = [],
    summary = false,
    privateSummaries = [],
    extraDocs = [],
  } = options
  const chunks = [
    ...fixtureChunks(docs),
    ...fixtureChunks(extraDocs),
    ...repoFixtureChunks(repos),
    ...(summary ? summaryFixtureChunks(docs) : []),
    ...privateSummaries.map((entry) => chunkPrivateRepoSummary(entry)),
  ]

  return (query: string): CorvusSnippet[] => {
    // Shaped as raw rows, then reduced by the production floor+top-k logic —
    // the same function the real retriever calls on rows out of Postgres,
    // given the question so the career-intent nudge (#236) orders this
    // window exactly as it orders production's.
    const rows = chunks.map((chunk) => ({
      collection: chunk.collection,
      title: chunk.title,
      content: chunk.content,
      source_url: chunk.sourceUrl,
      score: coverage(query, `${chunk.title ?? ''}\n${chunk.content}`),
    }))
    return applySimilarityFloor(rows, topK, floor, query)
  }
}
