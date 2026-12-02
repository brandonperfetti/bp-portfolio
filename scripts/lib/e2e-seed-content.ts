/**
 * The rows `scripts/seed-e2e.ts` writes for the CI e2e job, kept apart from
 * the seed so a unit test can hold them to the specs' needs
 * (`scripts/lib/e2e-seed-content.test.ts`).
 *
 * @remarks Two kinds of row. The **named** rows are what content specs assert
 * on by title (`article-discovery`, `command-palette-discovery`, `tech-viz`,
 * `og-and-image-optimizer`). The **filler** rows exist only so every paginated
 * list crosses its page size: the pagination specs skip on a single page, and
 * before #446 the seed never wrote enough rows for any list to paginate, so
 * all eight skipped on every CI run. Fillers sort after the named rows (older
 * dates, higher `sortOrder`) and avoid the strings other specs search for, so
 * the named rows keep their positions and their searches keep their results.
 */

/** A published post the seed upserts by slug. */
export type E2ePost = {
  slug: string
  title: string
  excerpt: string
  publishedAt: string
}

/** Two-digit, so filler titles sort and read in order. */
const pad = (n: number): string => String(n).padStart(2, '0')

/** `count` items built from their 1-based index. */
const fill = <T>(count: number, make: (n: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index + 1))

/** The three articles the discovery and palette specs read by title. */
export const NAMED_POSTS: E2ePost[] = [
  {
    slug: 'shipping-reliable-software',
    title: 'Shipping reliable software with small, focused changes',
    excerpt:
      'How I keep delivery predictable: tight feedback loops, tests that accompany behavior, and changes small enough to reason about.',
  },
  {
    slug: 'react-server-components-in-practice',
    title: 'React Server Components in practice',
    excerpt:
      'Notes from building a content platform on the App Router — where server components pay off and where they get in the way.',
  },
  {
    slug: 'product-minded-engineering',
    title: 'Product-minded engineering',
    excerpt:
      'Engineering execution and product judgment are the same muscle. A few habits that keep the two in sync.',
  },
].map((post) => ({ ...post, publishedAt: '2026-01-01T12:00:00.000Z' }))

/**
 * Filler posts: 21, so `/articles` holds two full pages of 12 (the named three
 * plus these). One day apart through 2025, all before the named posts, so
 * newest-first keeps the named posts first and every page in a fixed order.
 */
export const FILLER_POSTS: E2ePost[] = fill(21, (n) => ({
  slug: `e2e-pagination-${pad(n)}`,
  title: `Pagination filler post ${pad(n)}`,
  excerpt: `Filler post ${pad(n)} the e2e seed writes so the list runs past one page.`,
  publishedAt: new Date(Date.UTC(2025, 11, 31 - n, 12)).toISOString(),
}))

/** Every post the seed writes, named first. */
export const E2E_POSTS: E2ePost[] = [...NAMED_POSTS, ...FILLER_POSTS]

/** A `tech-stack` row; `category` is the collection's lowercase select value. */
export type E2eTech = {
  name: string
  category:
    'frontend' | 'framework' | 'backend' | 'testing' | 'data' | 'tooling' | 'ai'
  sortOrder: number
}

/**
 * The `/tech` rows `tech-viz.spec.ts` reads: its "Frontend"/"Testing"/… filter
 * chips and the TypeScript, Playwright and Vitest cards.
 */
export const NAMED_TECH_STACK: E2eTech[] = [
  { name: 'TypeScript', category: 'tooling' as const },
  { name: 'Vitest', category: 'testing' as const },
  { name: 'Playwright', category: 'testing' as const },
  { name: 'React', category: 'frontend' as const },
  { name: 'Next.js', category: 'framework' as const },
  { name: 'Supabase', category: 'data' as const },
  { name: 'Tailwind CSS', category: 'frontend' as const },
].map((tech, index) => ({ ...tech, sortOrder: index }))

/** Filler tech rows: 53, so `/tech` holds 60 (48 on page 1, 12 on page 2). */
export const FILLER_TECH_STACK: E2eTech[] = fill(53, (n) => ({
  name: `Pagination filler tool ${pad(n)}`,
  category: 'tooling' as const,
  sortOrder: 100 + n,
}))

/** Every `tech-stack` row the seed writes, named first. */
export const E2E_TECH_STACK: E2eTech[] = [
  ...NAMED_TECH_STACK,
  ...FILLER_TECH_STACK,
]

/** A `uses` row; `category` is the collection's lowercase select value. */
export type E2eUse = {
  title: string
  category:
    | 'workstation'
    | 'development'
    | 'design'
    | 'podcasts'
    | 'productivity'
    | 'ai'
  sortOrder: number
}

/**
 * The `/uses` rows; `usesRepo` groups them into sections titled with the
 * display labels ("Workstation", "Development tools", …) `tech-viz` reads.
 */
export const NAMED_USES: E2eUse[] = [
  { title: 'Framework Laptop 16', category: 'workstation' as const },
  { title: 'Herman Miller Aeron', category: 'workstation' as const },
  { title: 'VS Code', category: 'development' as const },
  { title: 'Warp Terminal', category: 'development' as const },
  { title: 'Figma', category: 'design' as const },
].map((use, index) => ({ ...use, sortOrder: index }))

/**
 * Filler uses rows: 55, so `/uses` holds 60 (48 on page 1, 12 on page 2), all
 * in a Productivity section that sorts after the named sections.
 */
export const FILLER_USES: E2eUse[] = fill(55, (n) => ({
  title: `Pagination filler use ${pad(n)}`,
  category: 'productivity' as const,
  sortOrder: 100 + n,
}))

/** Every `uses` row the seed writes, named first. */
export const E2E_USES: E2eUse[] = [...NAMED_USES, ...FILLER_USES]

/** A `projects` row the seed upserts by slug. */
export type E2eProject = {
  slug: string
  title: string
  description: string
  sortOrder: number
}

/**
 * Projects: 30, so `/projects` holds 24 on page 1 and 6 on page 2. No spec
 * reads a project by name, so every row is filler.
 */
export const E2E_PROJECTS: E2eProject[] = fill(30, (n) => ({
  slug: `e2e-pagination-project-${pad(n)}`,
  title: `Pagination filler project ${pad(n)}`,
  description: `Filler project ${pad(n)} the e2e seed writes so the grid runs past one page.`,
  sortOrder: n,
}))
