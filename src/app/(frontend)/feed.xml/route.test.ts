import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/articles', () => ({ getAllArticles: vi.fn(async () => []) }))
vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: vi.fn(async () => ({
    siteDescription: 'The description from Site Settings.',
  })),
}))

import { buildPersonSchema } from '@/lib/seo/structuredData'

import { GET } from './route'

describe('RSS and Person metadata', () => {
  it('uses the CMS description in the RSS channel', async () => {
    const xml = await (await GET()).text()

    expect(xml).toContain(
      '<description>The description from Site Settings.</description>',
    )
  })

  it('falls back to the current job title in the Person schema', () => {
    expect(JSON.stringify(buildPersonSchema('https://example.com'))).toContain(
      '"jobTitle":"Senior Frontend Software Engineer"',
    )
  })
})
