// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

/**
 * The root `(frontend)` layout's `icons`: the site favicon set every route
 * gets unless it sets its own, as `/corvus` does (#574). The providers and the
 * CMS reads are stubbed; only `generateMetadata` is exercised.
 */

vi.mock('@/app/(frontend)/providers', () => ({ Providers: () => null }))
vi.mock('@/components/auth/AuthProvider', () => ({ AuthProvider: () => null }))
vi.mock('@/components/Layout', () => ({ Layout: () => null }))
vi.mock('@vercel/analytics/next', () => ({ Analytics: () => null }))
vi.mock('@vercel/speed-insights/next', () => ({ SpeedInsights: () => null }))
vi.mock('@/lib/cms/consentRepo', () => ({
  getCmsConsentConfig: vi.fn(async () => ({})),
}))
vi.mock('@/lib/cms/siteSettingsRepo', () => ({
  getCmsSiteSettings: vi.fn(async () => ({
    siteName: 'Brandon Perfetti',
    siteTitle: 'Brandon Perfetti',
    siteDescription: 'Product and software.',
    canonicalUrl: 'https://example.com',
  })),
}))

import { generateMetadata } from '@/app/(frontend)/layout'

describe('root layout metadata — site favicon set (#574)', () => {
  it('links the site favicon.ico, PNG favicons and apple-touch-icon', async () => {
    const meta = await generateMetadata()

    expect(meta.icons).toEqual({
      icon: [
        { url: '/favicon.ico', sizes: '16x16', type: 'image/x-icon' },
        {
          url: '/assets/favicons/favicon-32x32.png',
          sizes: '32x32',
          type: 'image/png',
        },
        {
          url: '/assets/favicons/favicon-16x16.png',
          sizes: '16x16',
          type: 'image/png',
        },
      ],
      apple: '/assets/favicons/apple-touch-icon.png',
    })
    expect(JSON.stringify(meta.icons)).not.toContain('/corvus/')
  })
})
