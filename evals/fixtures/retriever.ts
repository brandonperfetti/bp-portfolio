/**
 * A fixture-backed stand-in for `retrieveCorvusContext` (#82, Tier 1).
 *
 * @remarks The CI `evals` job has no Postgres service and no `DATABASE_URI`,
 * so the site-fact evals cannot call the real retriever. What they CAN do is
 * honour its contract exactly, and that is what this module is for: it
 * produces the same `CorvusSnippet[]`, from chunks the REAL `chunkDocument`
 * built out of real captured documents, reduced by the REAL
 * `applyHybridFloor` at the REAL `DEFAULT_RETRIEVAL_TOP_K`.
 *
 * Two links are stand-ins, both scores. Cosine distance over embeddings
 * needs a provider key and a vector index; here the similarity score is
 * deterministic query-term coverage instead. And the keyword half of hybrid
 * retrieval is Postgres full-text search scored by BM25 in production
 * (`buildKeywordQuery`); here it is BM25 over this module's own tokenizer
 * ({@link keywordScores}). The fusion and the floor are the real
 * `applyHybridFloor`, so the window is assembled exactly as production
 * assembles it from two ranked lists. That substitution is the whole
 * reason a second, pg-backed tier exists: this tier proves the *prompt* is
 * grounded and cited, and `pgvector-integration.test.ts` and
 * `keyword-retrieval-integration.test.ts` prove the *queries* are gated and
 * correct. Neither claims to be the other.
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
  type ApprovedAccount,
  chunkApprovedAccount,
} from '../../src/lib/ai/approvedAccounts'
import {
  type PrivateRepoSummary,
  chunkPrivateRepoSummary,
} from '../../src/lib/ai/privateRepoSummaries'
import {
  BM25_B,
  BM25_K1,
  CORVUS_SIMILARITY_FLOOR,
  type CorvusSnippet,
  DEFAULT_RETRIEVAL_TOP_K,
  RETRIEVAL_OVERFETCH_FACTOR,
  applyHybridFloor,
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
  return [...new Set(tokens(text))]
}

/**
 * Every significant term in text, repeats kept, for term frequency.
 *
 * @param text - Any text.
 * @returns The terms {@link terms} would return, once per occurrence.
 */
export function tokens(text: string): string[] {
  const out: string[] = []
  for (const raw of text.toLowerCase().split(/[^a-z0-9.+#]+/)) {
    const term = raw.replace(/^[.]+|[.]+$/g, '')
    if (term.length < 3 || STOP_WORDS.has(term)) continue
    out.push(term)
  }
  return out
}

/**
 * BM25 scores of every document for a query: the eval tier's keyword ranker.
 *
 * @remarks The stand-in for `buildKeywordQuery`'s Postgres full-text BM25,
 * with the same constants. Terms match exactly here: the prefix matching that
 * {@link coversTerm} uses for the similarity stand-in would make this a second
 * copy of that score rather than a literal ranker. Document length is the
 * count of distinct terms, as production's `length(tsvector)` is.
 *
 * @param query - The visitor's question.
 * @param documents - Each chunk's searchable text.
 * @returns One score per document, `0` where no query term occurs.
 */
export function keywordScores(query: string, documents: string[]): number[] {
  const queryTerms = terms(query)
  const docs = documents.map((text) => {
    const tf = new Map<string, number>()
    for (const term of tokens(text)) tf.set(term, (tf.get(term) ?? 0) + 1)
    return tf
  })
  const avgdl =
    docs.reduce((sum, tf) => sum + tf.size, 0) / Math.max(docs.length, 1) || 1
  const df = new Map(
    queryTerms.map((term) => [term, docs.filter((tf) => tf.has(term)).length]),
  )
  return docs.map((tf) =>
    queryTerms.reduce((score, term) => {
      const f = tf.get(term) ?? 0
      if (!f) return score
      const n = df.get(term) ?? 0
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))
      return (
        score +
        (idf * f * (BM25_K1 + 1)) /
          (f + BM25_K1 * (1 - BM25_B + (BM25_B * tf.size) / avgdl))
      )
    }, 0),
  )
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
   * Approved accounts (#559) to add, each through the real
   * `chunkApprovedAccount`, so the passage is what the sync would write.
   */
  approvedAccounts?: ApprovedAccount[]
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
    approvedAccounts = [],
  } = options
  const chunks = [
    ...fixtureChunks(docs),
    ...repoFixtureChunks(repos),
    ...(summary ? summaryFixtureChunks(docs) : []),
    ...privateSummaries.map((entry) => chunkPrivateRepoSummary(entry)),
    ...approvedAccounts.map((entry) => chunkApprovedAccount(entry)),
  ]

  const texts = chunks.map((chunk) => `${chunk.title ?? ''}\n${chunk.content}`)

  return (query: string): CorvusSnippet[] => {
    // Shaped as raw rows, then reduced by the production fusion, floor and
    // top-k logic — the same function the real retriever calls on rows out of
    // Postgres, given the question so the career-intent nudge (#236) orders
    // this window exactly as it orders production's.
    const rows = chunks.map((chunk, index) => ({
      collection: chunk.collection,
      title: chunk.title,
      content: chunk.content,
      source_url: chunk.sourceUrl,
      score: coverage(query, texts[index]),
    }))
    // The keyword list as `buildKeywordQuery` returns it: matching rows only,
    // best BM25 first, over-fetched like the vector query, each carrying its
    // similarity score for the floor.
    const bm25 = keywordScores(query, texts)
    const keywordRows = rows
      .map((row, index) => ({ ...row, keyword_score: bm25[index] }))
      .filter((row) => row.keyword_score > 0)
      .sort((a, b) => b.keyword_score - a.keyword_score)
      .slice(0, topK * RETRIEVAL_OVERFETCH_FACTOR)
    // The vector list as `buildRetrievalQuery` returns it: the over-fetch
    // window by similarity, so a chunk past it gets no vector rank in fusion.
    // Built after the keyword list, whose BM25 lookup reads chunk order.
    const vectorRows = [...rows]
      .sort((a, b) => b.score - a.score)
      .slice(0, topK * RETRIEVAL_OVERFETCH_FACTOR)
    return applyHybridFloor(vectorRows, keywordRows, topK, floor, query)
  }
}
