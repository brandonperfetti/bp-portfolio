import { describe, expect, it } from 'vitest'

import { RRF_K, fuseReciprocalRank } from '@/lib/ai/rankFusion'

/**
 * Reciprocal rank fusion, the merge step of Corvus's hybrid retrieval.
 *
 * Items are plain strings keyed by themselves unless a case needs otherwise,
 * so every expected score is arithmetic a reader can check by hand.
 */
const self = (item: string) => item

describe('fuseReciprocalRank', () => {
  it('scores an item 1 / (k + rank) per list, ranks counted from 1', () => {
    const [only] = fuseReciprocalRank([['a']], self)
    expect(only).toEqual({ item: 'a', score: 1 / (RRF_K + 1), ranks: [1] })
  })

  it('sums an item’s contributions across lists', () => {
    const fused = fuseReciprocalRank(
      [
        ['a', 'b'],
        ['b', 'a'],
      ],
      self,
    )
    const a = fused.find((entry) => entry.item === 'a')!
    expect(a.score).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 12)
    expect(a.ranks).toEqual([1, 2])
  })

  it('gives the same ranks in different lists bit-identical scores', () => {
    // x holds ranks 1, 2, 6 and y holds 2, 6, 1. With k = 0, summing in list
    // order gives 1.6666666666666667 for x and 1.6666666666666665 for y, and
    // the higher one would win on rounding alone.
    const fused = fuseReciprocalRank(
      [
        ['x', 'y'],
        ['p', 'x', 'q', 'r', 's', 'y'],
        ['y', 't', 'u', 'v', 'w', 'x'],
      ],
      self,
      { k: 0 },
    )
    const score = (item: string) =>
      fused.find((entry) => entry.item === item)!.score
    expect(score('x')).toBe(score('y'))
  })

  it('puts an item both lists hold above one only a single list leads with', () => {
    // `shared` is second in both; `solo` is first in one and absent from the
    // other. 2/62 > 1/61, which is the whole argument for fusion.
    const fused = fuseReciprocalRank(
      [
        ['solo', 'shared'],
        ['other', 'shared'],
      ],
      self,
    )
    expect(fused[0].item).toBe('shared')
  })

  it('records null for a list that did not hold the item', () => {
    const fused = fuseReciprocalRank([['a'], ['b']], self)
    expect(fused.find((entry) => entry.item === 'b')?.ranks).toEqual([null, 1])
  })

  it('keeps a single list’s order exactly', () => {
    const list = ['e', 'd', 'c', 'b', 'a']
    expect(fuseReciprocalRank([list], self).map((e) => e.item)).toEqual(list)
  })

  it('keeps the first list’s copy of an item both lists hold', () => {
    const vector = [{ id: 'x', from: 'vector' }]
    const keyword = [{ id: 'x', from: 'keyword' }]
    const [only] = fuseReciprocalRank([vector, keyword], (item) => item.id)
    expect(only.item.from).toBe('vector')
  })

  it('counts a duplicate inside one list once, at its better rank', () => {
    const [a] = fuseReciprocalRank([['a', 'a', 'a']], self)
    expect(a.score).toBe(1 / (RRF_K + 1))
    expect(a.ranks).toEqual([1])
  })

  it('breaks a full tie by first appearance, earlier lists first', () => {
    // Each scores 1/(k+1) with a best rank of 1, so only order of appearance
    // separates them.
    const fused = fuseReciprocalRank([['b'], ['a']], self)
    expect(fused.map((e) => e.item)).toEqual(['b', 'a'])
  })

  it('prefers the better best rank when fused scores tie', () => {
    // With k = 0, x scores 1/1 from one first place and y scores 1/2 + 1/2
    // from two second places: equal sums, and x's best rank is better.
    const fused = fuseReciprocalRank(
      [
        ['y1', 'y'],
        ['x', 'y'],
      ],
      self,
      { k: 0 },
    )
    const x = fused.find((e) => e.item === 'x')!
    const y = fused.find((e) => e.item === 'y')!
    expect(x.score).toBe(y.score)
    expect(fused.indexOf(x)).toBeLessThan(fused.indexOf(y))
  })

  it('gives tied scores one rank, so arrival order inside a tie decides nothing', () => {
    // The first list cannot tell a, b and c apart; the second prefers c.
    const fused = fuseReciprocalRank(
      [
        ['a', 'b', 'c'],
        ['c', 'b', 'a'],
      ],
      self,
      { scores: [[0.5, 0.5, 0.5]] },
    )
    expect(fused.map((e) => e.ranks)).toEqual([
      [1, 1],
      [1, 2],
      [1, 3],
    ])
    expect(fused[0].item).toBe('c')
  })

  it('ranks a tie with competition ranking: 1, 2, 2, 4', () => {
    const fused = fuseReciprocalRank([['a', 'b', 'c', 'd']], self, {
      scores: [[0.9, 0.7, 0.7, 0.5]],
    })
    expect(fused.map((e) => e.ranks[0])).toEqual([1, 2, 2, 4])
  })

  it('ranks by position for a list given no scores', () => {
    const fused = fuseReciprocalRank([['a', 'b'], ['c']], self, {
      scores: [undefined, [1]],
    })
    expect(fused.map((e) => e.ranks)).toEqual([
      [1, null],
      [null, 1],
      [2, null],
    ])
  })

  it('rejects scores that do not align with their list', () => {
    expect(() =>
      fuseReciprocalRank([['a', 'b']], self, { scores: [[1]] }),
    ).toThrow(RangeError)
  })

  it('returns [] for no lists or only empty lists', () => {
    expect(fuseReciprocalRank([], self)).toEqual([])
    expect(fuseReciprocalRank([[], []], self)).toEqual([])
  })

  it('rejects a negative or non-finite constant', () => {
    expect(() => fuseReciprocalRank([['a']], self, { k: -1 })).toThrow(
      RangeError,
    )
    expect(() => fuseReciprocalRank([['a']], self, { k: Number.NaN })).toThrow(
      RangeError,
    )
  })

  it('does not mutate the lists it is given', () => {
    const lists = [
      ['a', 'b'],
      ['b', 'c'],
    ]
    const copy = structuredClone(lists)
    fuseReciprocalRank(lists, self)
    expect(lists).toEqual(copy)
  })
})
