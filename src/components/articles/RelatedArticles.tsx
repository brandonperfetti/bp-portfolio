import {
  type ArticleCardItem,
  ArticlesArchiveView,
} from '@/blocks/ArticlesArchive/ArticlesArchiveView'
import { Container } from '@/components/Container'

/** The section heading, exported so tests and the story read the same words. */
export const RELATED_ARTICLES_HEADING = 'Related articles'

/**
 * The articles an editor picked in a post's `relatedPosts` field, beneath the
 * article body (#219).
 *
 * @param articles - The related articles, already filtered to the ones this
 * viewer may see and in the editor's order (`getRelatedArticleSummaries`).
 * @returns `null` when the list is empty: no heading and no empty list. An
 * article with nothing picked, or with only unpublished or gated picks, ends
 * where it always did.
 *
 * @remarks **No card markup of its own.** It renders through
 * {@link ArticlesArchiveView}'s stacked variant, the home page's single-column
 * list, so a related card is the same element as every other article card:
 * one hover treatment, one focus ring, light and dark from the same tokens, and
 * the reduced-motion behaviour `HoverMotionCard` already has. Stacked rather
 * than grid because it sits in the article's own `max-w-2xl` column, where the
 * grid would collapse to one column anyway and add a "Browse all articles"
 * link the article page does not need.
 *
 * Each card's href is `publicPathFor`'s answer, so a placed related post links
 * at its section URL rather than at `/articles/<slug>`, which would 308. The
 * card is a server-rendered `<a href>`: a crawler that runs no JavaScript still
 * sees every link, which is the point of the ticket.
 *
 * It sits outside `ArticleLayout`'s `Prose` wrapper on purpose: inside it,
 * the typography plugin would restyle the cards' links and headings as body
 * copy.
 */
export function RelatedArticles({ articles }: { articles: ArticleCardItem[] }) {
  if (!articles.length) return null
  return (
    <Container data-related-articles className="mt-4 sm:mt-8">
      <div className="mx-auto max-w-2xl">
        <ArticlesArchiveView
          articles={articles}
          heading={RELATED_ARTICLES_HEADING}
          variant="stacked"
        />
      </div>
    </Container>
  )
}
