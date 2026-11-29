import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/articles', () => ({ getAllArticles: vi.fn(async () => []) }))

import { buildPersonSchema } from '@/lib/seo/structuredData'

import { GET } from './route'

describe('the role every fallback gives (#492)', () => {
  it('describes the current job in the RSS channel', async () => {
    const xml = await (await GET()).text()

    expect(xml).toContain(
      '<description>I’m Brandon, a Senior Frontend Software Engineer based in Orange County, California.</description>',
    )
    expect(xml).not.toMatch(/project manager/i)
  })

  it('falls back to the current job title in the Person schema', () => {
    expect(JSON.stringify(buildPersonSchema('https://example.com'))).toContain(
      '"jobTitle":"Senior Frontend Software Engineer"',
    )
  })
})
