import { describe, expect, it } from 'vitest'

import {
  ARTICLES_PAGE_SIZE,
  ENTITY_GRID_PAGE_SIZE,
  TECH_PAGE_SIZE,
  USES_PAGE_SIZE,
} from '../../src/lib/listPageSizes'

import {
  CASE_STUDY_PROJECT,
  E2E_POSTS,
  E2E_PROJECTS,
  E2E_TECH_STACK,
  E2E_USES,
  NAMED_POSTS,
  NAMED_TECH_STACK,
  NAMED_USES,
} from './e2e-seed-content'

/**
 * The e2e seed is what the pagination specs (`e2e/articles-pagination.spec.ts`,
 * `e2e/pagination-anchor.spec.ts`) walk. Each skips when its list fits on one
 * page, so a seed that drops below a page size turns eight specs into silent
 * skips (#446). These checks fail the unit tier first.
 */
describe('e2e seed content', () => {
  it.each([
    ['/articles', E2E_POSTS.length, ARTICLES_PAGE_SIZE],
    ['/tech', E2E_TECH_STACK.length, TECH_PAGE_SIZE],
    ['/uses', E2E_USES.length, USES_PAGE_SIZE],
    ['/projects', E2E_PROJECTS.length, ENTITY_GRID_PAGE_SIZE],
  ])('%s gets more rows than one page holds', (_route, rows, pageSize) => {
    expect(rows).toBeGreaterThan(pageSize)
  })

  // #219: the related pass resolves slugs to ids after the upserts; a slug
  // that names no seeded post, or the post itself, would throw mid-seed.
  it('relates posts only to other seeded posts', () => {
    const slugs = new Set(E2E_POSTS.map((post) => post.slug))
    const withRelated = E2E_POSTS.filter((post) => post.relatedSlugs?.length)
    expect(withRelated.length).toBeGreaterThan(0)
    for (const post of withRelated) {
      for (const slug of post.relatedSlugs ?? []) {
        expect(slugs.has(slug)).toBe(true)
        expect(slug).not.toBe(post.slug)
      }
    }
  })

  it('keeps every slug and name unique, so the upserts stay idempotent', () => {
    const unique = (values: string[]) => new Set(values).size === values.length
    expect(unique(E2E_POSTS.map((post) => post.slug))).toBe(true)
    expect(unique(E2E_TECH_STACK.map((tech) => tech.name))).toBe(true)
    expect(unique(E2E_USES.map((use) => use.title))).toBe(true)
    expect(unique(E2E_PROJECTS.map((project) => project.slug))).toBe(true)
  })

  // The named rows are what the other specs assert on: the palette needs the
  // three named posts among its first six entries (newest first), and
  // `tech-viz` reads the Workstation section on page 1 of /uses.
  it('sorts every filler after the named rows', () => {
    const fillerPosts = E2E_POSTS.filter((post) => !NAMED_POSTS.includes(post))
    const oldestNamed = Math.min(
      ...NAMED_POSTS.map((post) => Date.parse(post.publishedAt)),
    )
    for (const post of fillerPosts) {
      expect(Date.parse(post.publishedAt)).toBeLessThan(oldestNamed)
    }

    const sortsAfter = (
      all: { sortOrder: number }[],
      named: { sortOrder: number }[],
    ) => {
      const lastNamed = Math.max(...named.map((row) => row.sortOrder))
      for (const row of all.filter((entry) => !named.includes(entry))) {
        expect(row.sortOrder).toBeGreaterThan(lastNamed)
      }
    }
    sortsAfter(E2E_TECH_STACK, NAMED_TECH_STACK)
    sortsAfter(E2E_USES, NAMED_USES)
    for (const use of E2E_USES.filter((entry) => !NAMED_USES.includes(entry))) {
      expect(use.category).not.toBe('workstation')
    }
  })

  // Substring searches other specs make, which must keep matching only the
  // named rows they target (`article-discovery`, `command-palette-discovery`,
  // `tech-viz`).
  // The palette ranks by word, not by phrase, so the words of its query are
  // checked one by one too.
  it.each([
    'server components',
    'server',
    'components',
    'no matching reader article',
  ])('no filler post matches the query "%s"', (query) => {
    for (const post of E2E_POSTS.filter((p) => !NAMED_POSTS.includes(p))) {
      expect(`${post.title} ${post.excerpt}`.toLowerCase()).not.toContain(query)
    }
  })

  it.each(['typescript', 'playwright', 'vitest'])(
    'no filler tech row matches the query "%s"',
    (query) => {
      for (const tech of E2E_TECH_STACK.filter(
        (row) => !NAMED_TECH_STACK.includes(row),
      )) {
        expect(tech.name.toLowerCase()).not.toContain(query)
      }
    },
  )

  // #582: the case-study spec and the axe sweep read this project by slug.
  it('seeds exactly one project with a case study, first in the grid', () => {
    const withCaseStudy = E2E_PROJECTS.filter(
      (project) => project.caseStudy?.length,
    )
    expect(withCaseStudy).toEqual([CASE_STUDY_PROJECT])
    expect(Math.min(...E2E_PROJECTS.map((project) => project.sortOrder))).toBe(
      CASE_STUDY_PROJECT.sortOrder,
    )
  })
})
