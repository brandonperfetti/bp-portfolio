/**
 * Reciprocal rank fusion: merge ranked lists that score on different scales.
 *
 * @remarks Corvus's hybrid retrieval has two rankers whose scores cannot be
 * compared: cosine similarity from pgvector, in [-1, 1], and BM25 from
 * Postgres full-text search, unbounded and corpus-dependent. Adding or
 * averaging them would let whichever scale is larger decide. RRF uses only
 * each item's RANK in each list: an item scores `1 / (k + rank)` per list it
 * appears in (ranks from 1), and the sums order the merged list. An item both
 * rankers place near the top beats one only a single ranker likes, and no
 * score normalization is needed (Cormack, Clarke and Büttcher, SIGIR 2009).
 *
 * Pure and generic so production and the eval tier's fixture retriever fuse
 * with the same function.
 */

/**
 * The RRF constant.
 *
 * @remarks 60 is the value from the original paper and the common default.
 * It damps the head of each list: with k = 60, first place is worth 1/61 and
 * tenth place 1/70, so one ranker's first place does not swamp an item both
 * rankers hold a few places down. Not tuned on this corpus; the hybrid
 * measurement in `docs/AI.md` § Hybrid retrieval used this value.
 */
export const RRF_K = 60

/** One item of a fused list, with what it scored and where. */
export interface FusedItem<T> {
  /** The item, as it appeared in the first list that held it. */
  item: T
  /** The summed reciprocal-rank score; higher is better. */
  score: number
  /**
   * The item's 1-based rank in each input list, in input order; `null` where
   * that list did not hold it.
   */
  ranks: (number | null)[]
}

/** Options for {@link fuseReciprocalRank}. */
export interface FuseOptions {
  /** The RRF constant; defaults to {@link RRF_K}. */
  k?: number
  /**
   * Each list's own scores, aligned with its items, for tie handling.
   *
   * @remarks A list given scores ranks tied items equally: an item whose
   * score equals the one before it shares that item's rank (competition
   * ranking, "1, 2, 2, 4"). Without it, a list that cannot tell two items
   * apart would still hand them different ranks by the order they happened
   * to arrive in, and fusion would read that accident as a preference. A
   * list given no scores ranks strictly by position.
   */
  scores?: readonly (readonly number[] | undefined)[]
}

/**
 * Fuse ranked lists by reciprocal rank.
 *
 * @remarks Each list must already be in its own best-first order, and an item
 * is the same item across lists when `key` returns the same string. A
 * duplicate key inside one list keeps its first (best) rank. Ties in fused
 * score keep a deterministic order: the better best rank first, then the
 * order of first appearance, earlier lists before later ones.
 *
 * @param lists - Ranked lists, best first.
 * @param key - Identity of an item across lists.
 * @param options - The RRF constant and per-list scores for ties.
 * @returns Every distinct item, best fused score first.
 */
export function fuseReciprocalRank<T>(
  lists: readonly (readonly T[])[],
  key: (item: T) => string,
  { k = RRF_K, scores = [] }: FuseOptions = {},
): FusedItem<T>[] {
  if (!Number.isFinite(k) || k < 0) {
    throw new RangeError(`RRF constant must be a non-negative number: ${k}`)
  }
  scores.forEach((listScores, listIndex) => {
    if (listScores && listScores.length !== lists[listIndex]?.length) {
      throw new RangeError(
        `RRF scores for list ${listIndex} must align with its items`,
      )
    }
  })
  const fused = new Map<string, FusedItem<T> & { order: number }>()
  lists.forEach((list, listIndex) => {
    const listScores = scores[listIndex]
    let rank = 0
    list.forEach((item, index) => {
      // Competition ranking: a tie with the previous item keeps its rank.
      const tied =
        listScores !== undefined &&
        index > 0 &&
        listScores[index] === listScores[index - 1]
      if (!tied) rank = index + 1
      const id = key(item)
      let entry = fused.get(id)
      if (!entry) {
        entry = {
          item,
          score: 0,
          ranks: lists.map(() => null),
          order: fused.size,
        }
        fused.set(id, entry)
      }
      // A repeat inside the same list keeps its first, better rank.
      if (entry.ranks[listIndex] !== null) return
      entry.ranks[listIndex] = rank
    })
  })
  // Summed best rank first, so two passages holding the same ranks in
  // different lists get bit-identical scores: float addition depends on
  // order, and the tie-breaks below must not be decided by rounding.
  for (const entry of fused.values()) {
    entry.score = entry.ranks
      .filter((rank): rank is number => rank !== null)
      .sort((a, b) => a - b)
      .reduce((sum, rank) => sum + 1 / (k + rank), 0)
  }
  const bestRank = (entry: FusedItem<T>) =>
    Math.min(...entry.ranks.map((rank) => rank ?? Number.POSITIVE_INFINITY))
  return [...fused.values()]
    .sort(
      (a, b) =>
        b.score - a.score || bestRank(a) - bestRank(b) || a.order - b.order,
    )
    .map(({ item, score, ranks }) => ({ item, score, ranks }))
}
