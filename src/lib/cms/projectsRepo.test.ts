import { describe, expect, it, vi } from 'vitest'

import { getCmsProjects } from '@/lib/cms/projectsRepo'

const { find } = vi.hoisted(() => ({ find: vi.fn() }))

vi.mock('next/cache', () => ({ cacheTag: vi.fn(), cacheLife: vi.fn() }))
vi.mock('payload', () => ({ getPayload: vi.fn(async () => ({ find })) }))

describe('getCmsProjects', () => {
  it('preserves technology order and skips unresolved or duplicate labels', async () => {
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 1,
          title: 'Recipe Search',
          tech: [
            { id: 3, name: 'PostgreSQL' },
            4,
            { id: 5, name: 'pgvector' },
            { id: 6, name: 'PostgreSQL' },
          ],
        },
        { id: 2, title: 'Recipe Journal' },
      ],
    })

    const projects = await getCmsProjects()

    expect(projects?.map((project) => project.techLabels)).toEqual([
      ['PostgreSQL', 'pgvector'],
      [],
    ])
  })
})
