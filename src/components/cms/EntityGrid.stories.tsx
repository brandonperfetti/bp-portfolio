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
