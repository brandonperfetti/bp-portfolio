import { isFuturePublicationDate, toValidDate } from '@/lib/date'

/**
 * Flattens multiline markdown fragments into a safe single-line value for
 * plain-text llms index output.
 */
export function sanitizeInlineMarkdown(value: string) {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Converts updated/published timestamps into a sortable epoch value.
 * Invalid or missing dates intentionally fall back to 0 for deterministic sort.
 */
export function toFreshnessTimestamp(updatedAt?: string, date?: string) {
  const parsed = toValidDate(updatedAt) || toValidDate(date)
  return parsed ? parsed.getTime() : 0
}

type PublicArticleCandidate = {
  date: string
  updatedAt?: string
  noindex?: boolean
}

/** Drops articles no public index may list: noindex and future-dated ones. */
function publicArticles<T extends PublicArticleCandidate>(articles: T[]) {
  return articles.filter(
    (article) => !article.noindex && !isFuturePublicationDate(article.date),
  )
}

/**
 * Public articles for the full llms index: most recently changed first, capped.
 */
export function getPublicSortedArticles<T extends PublicArticleCandidate>(
  articles: T[],
  maxArticles: number,
) {
  return publicArticles(articles)
    .sort((a, b) => {
      const aFresh = toFreshnessTimestamp(a.updatedAt, a.date)
      const bFresh = toFreshnessTimestamp(b.updatedAt, b.date)
      return bFresh - aFresh
    })
    .slice(0, maxArticles)
}

/**
 * Public articles for the short llms index: most recently published first,
 * capped.
 *
 * @remarks Publish date, not `updatedAt` (#492): the list is called recent and
 * is cut short, so a bulk edit of old articles must not push new ones out of it.
 */
export function getRecentlyPublishedArticles<T extends PublicArticleCandidate>(
  articles: T[],
  maxArticles: number,
) {
  return publicArticles(articles)
    .sort(
      (a, b) =>
        toFreshnessTimestamp(undefined, b.date) -
        toFreshnessTimestamp(undefined, a.date),
    )
    .slice(0, maxArticles)
}
