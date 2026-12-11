import type { Meta, StoryObj } from '@storybook/nextjs-vite'
import { expect, userEvent, within } from 'storybook/test'

import { EntityGrid } from '@/components/cms/EntityGrid'

const meta = {
  title: 'CMS/EntityGrid',
  component: EntityGrid,
  parameters: {
    nextjs: { appDirectory: true, navigation: { pathname: '/projects' } },
  },
} satisfies Meta<typeof EntityGrid>

export default meta
type Story = StoryObj<typeof meta>

export const Projects: Story = {
  args: {
    label: 'Projects pagination',
    items: [
      {
        slug: 'recipe-search',
        name: 'Recipe Search',
        description: 'Search a recipe collection by ingredient.',
        link: { href: 'https://example.com', label: 'example.com' },
        techLabels: ['TypeScript', 'PostgreSQL', 'pgvector'],
      },
      {
        slug: 'recipe-journal',
        name: 'Recipe Journal',
        description: 'A notebook for recipes and kitchen experiments.',
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const link = await canvas.findByRole('link', { name: 'Recipe Search' })
    const stack = canvas.getByRole('list', { name: 'Technology stack' })

    await expect(within(stack).getByText('PostgreSQL')).toBeVisible()
    await expect(link).toHaveAttribute('href', 'https://example.com')
    await userEvent.tab()
    await expect(link).toHaveFocus()
  },
}

/** A project with a case study links to its page on this site (#582). */
export const WithCaseStudy: Story = {
  args: {
    label: 'Projects pagination',
    items: [
      {
        slug: 'recipe-search',
        name: 'Recipe Search',
        description: 'Search a recipe collection by ingredient.',
        href: '/projects/recipe-search',
        link: { href: 'https://example.com', label: 'example.com' },
        techLabels: ['TypeScript', 'PostgreSQL'],
      },
      {
        slug: 'recipe-journal',
        name: 'Recipe Journal',
        description: 'A notebook for recipes and kitchen experiments.',
        link: { href: 'https://example.org', label: 'example.org' },
      },
    ],
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const caseStudy = await canvas.findByRole('link', { name: 'Recipe Search' })
    // Each card leaves the accessibility tree until its reveal reaches it, so
    // wait for this one too rather than reading it straight after the first.
    const live = await canvas.findByRole('link', { name: 'Recipe Journal' })

    await expect(caseStudy).toHaveAttribute('href', '/projects/recipe-search')
    await expect(canvas.getByText('Read the case study')).toBeVisible()
    await expect(live).toHaveAttribute('href', 'https://example.org')
  },
}
