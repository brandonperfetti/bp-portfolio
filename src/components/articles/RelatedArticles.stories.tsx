import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, within } from 'storybook/test'

import type { ArticleCardItem } from '@/blocks/ArticlesArchive/ArticlesArchiveView'
import {
  RELATED_ARTICLES_HEADING,
  RelatedArticles,
} from '@/components/articles/RelatedArticles'

const ARTICLES: ArticleCardItem[] = [
  {
    slug: 'the-nextjs-stack-i-reuse',
    title: 'The Next.js stack I reuse',
    date: '2026-08-10',
    description:
      'The pieces that survive from one project to the next, and why each one earned its place.',
  },
  {
    slug: 'northwind',
    path: 'work/northwind',
    title: 'Northwind, placed under Work',
    date: '2026-07-02',
    description:
      'A placed article: its card links at its section URL, never at the archive URL that 308s.',
  },
]

/**
 * The editor's related picks beneath an article (#219). The cards are the
 * archive block's stacked cards, so these stories pin the section around them,
 * the hrefs and the empty state; the card itself is pinned in
 * `ArticlesArchiveView.stories.tsx`.
 */
const meta = {
  title: 'Articles/RelatedArticles',
  component: RelatedArticles,
  tags: ['autodocs'],
  args: { articles: ARTICLES },
} satisfies Meta<typeof RelatedArticles>

export default meta
type Story = StoryObj<typeof meta>

/** A heading, one card per pick, each card one link at its public path. */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)

    await expect(
      canvas.getByRole('heading', { name: RELATED_ARTICLES_HEADING }).tagName,
    ).toBe('H2')
    await expect(canvas.getAllByRole('article')).toHaveLength(2)
    await expect(
      canvas.getByRole('link', { name: `Read article: ${ARTICLES[0].title}` }),
    ).toHaveAttribute('href', `/articles/${ARTICLES[0].slug}`)
    await expect(
      canvas.getByRole('link', { name: `Read article: ${ARTICLES[1].title}` }),
    ).toHaveAttribute('href', `/${ARTICLES[1].path}`)
    // The stacked variant: no "Browse all articles" link under an article.
    await expect(canvas.queryByText(/Browse all articles/)).toBeNull()
  },
}

/** The same section in the dark theme, for the parity check. */
export const Dark: Story = {
  globals: { theme: 'dark' },
  play: Default.play,
}

/** One column at phone width, as in the article's own column. */
export const Mobile: Story = {
  globals: { viewport: { value: 'mobile1' } },
  play: Default.play,
}

/** Nothing picked, or nothing showable: no heading, no empty section. */
export const Empty: Story = {
  args: { articles: [] },
  play: async ({ canvasElement }) => {
    await expect(
      canvasElement.querySelector('[data-related-articles]'),
    ).toBeNull()
    await expect(within(canvasElement).queryByRole('heading')).toBeNull()
  },
}
