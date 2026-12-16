import { describe, expect, it, vi } from 'vitest'

// The route module is a thin Payload-scaffolded wrapper; stub what it imports
// so reading its exports never boots Payload in jsdom.
vi.mock('@payload-config', () => ({ default: {} }))
vi.mock('@payloadcms/next/views', () => ({
  RootPage: vi.fn(),
  NotFoundPage: vi.fn(),
  // Payload 3.94's own icons when `admin.meta.icons` is unset
  // (`@payloadcms/next/dist/utilities/meta.js`), with stand-in URLs.
  generatePageMetadata: vi.fn(async () => ({
    title: 'Login - BP Portfolio Admin',
    icons: [
      {
        type: 'image/png',
        rel: 'icon',
        sizes: '32x32',
        url: '/payload-favicon-dark.png',
      },
      {
        type: 'image/png',
        media: '(prefers-color-scheme: dark)',
        rel: 'icon',
        sizes: '32x32',
        url: '/payload-favicon-light.png',
      },
    ],
  })),
}))
vi.mock('../importMap', () => ({ importMap: {} }))

import { generateMetadata as notFoundMetadata } from '@/app/(payload)/admin/[[...segments]]/not-found'
import {
  generateMetadata,
  instant,
} from '@/app/(payload)/admin/[[...segments]]/page'

const args = {
  params: Promise.resolve({ segments: ['login'] }),
  searchParams: Promise.resolve({}),
}

describe('/admin/[[...segments]] render mode (#216)', () => {
  it('is [block]: allowed to block, since the runtime reads live inside @payloadcms/next', () => {
    // Guards the one line we add to a file Payload may re-scaffold.
    expect(instant).toBe(false)
  })
})

describe.each([
  ['page', generateMetadata],
  ['not-found', notFoundMetadata],
])('/admin/[[...segments]] %s icons (#574)', (_name, metadata) => {
  it("links the site favicon.ico first, then Payload's own favicons", async () => {
    const meta = await metadata(args)

    // Pinned as literals: the admin's own root layout never gets SITE_ICONS,
    // and the ICO left the app/ file convention that used to reach it.
    expect(meta.icons).toEqual([
      { url: '/favicon.ico', sizes: '48x48', type: 'image/x-icon' },
      {
        type: 'image/png',
        rel: 'icon',
        sizes: '32x32',
        url: '/payload-favicon-dark.png',
      },
      {
        type: 'image/png',
        media: '(prefers-color-scheme: dark)',
        rel: 'icon',
        sizes: '32x32',
        url: '/payload-favicon-light.png',
      },
    ])
    expect(meta.title).toBe('Login - BP Portfolio Admin')
  })
})
