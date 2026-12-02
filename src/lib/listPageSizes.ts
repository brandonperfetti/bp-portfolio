/**
 * Page sizes of the four `?page=N` list surfaces (#88), in a module with no
 * client dependencies.
 *
 * @remarks Each list renders its pagination control only above
 * `total > pageSize`. They live here, not in their components, so the e2e
 * seed's unit test (`scripts/lib/e2e-seed-content.test.ts`) can hold the seed
 * above every one of them without importing a client component and its motion
 * stack: if the seed fits on one page, the pagination e2e specs skip (#446).
 */

/**
 * Articles per page on `/articles` (#88, decided at build: 12).
 *
 * @remarks Three rows of the `lg:grid-cols-3` card grid. At the measured
 * 52-post corpus this is five pages; the set is still fetched whole and only
 * *rendered* a page at a time (option (b) — see `docs/SEO.md` and #121).
 */
export const ARTICLES_PAGE_SIZE = 12

/**
 * Tech entries per page on `/tech` (#88).
 *
 * @remarks Sized above the current tech-stack corpus on purpose: the shared
 * `total > pageSize` threshold makes `/tech` an automatic no-op on the
 * production corpus today (the control renders nothing, the grid is unchanged)
 * while inheriting the URL contract the moment the collection outgrows a single
 * screen. Sixteen rows of the `lg:grid-cols-3` card grid.
 */
export const TECH_PAGE_SIZE = 48

/**
 * Uses entries per page on `/uses` (#88).
 *
 * @remarks Sized above the current corpus (16 items measured when #88 was
 * filed) on purpose: the shared `total > pageSize` threshold makes `/uses` an
 * automatic no-op on the production corpus today — the control renders nothing
 * and every section shows in full — while inheriting the URL contract the
 * moment the collection grows.
 */
export const USES_PAGE_SIZE = 48

/**
 * Entity cards per page on `/projects` (#88).
 *
 * @remarks Sized above the current projects corpus on purpose: the shared
 * `total > pageSize` threshold makes `/projects` an automatic no-op on the
 * production corpus today while inheriting the URL contract the moment the
 * collection grows.
 */
export const ENTITY_GRID_PAGE_SIZE = 24
