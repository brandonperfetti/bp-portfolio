import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getBposSnapshot, connection } = vi.hoisted(() => ({
  getBposSnapshot: vi.fn(),
  connection: vi.fn(async () => undefined),
}))

vi.mock('@/lib/bpos/snapshot', () => ({ getBposSnapshot }))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  connection,
}))

import * as route from './route'

const snapshot = { version: 1, generatedAt: '2026-12-09T00:00:00.000Z' }

beforeEach(() => {
  vi.clearAllMocks()
  getBposSnapshot.mockResolvedValue(snapshot)
})

describe('/api/public/v1/snapshot (#568)', () => {
  it('answers GET with the snapshot as JSON', async () => {
    const response = await route.GET()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual(snapshot)
  })

  it('stays dynamic, so each request reads the tag-purged data cache', async () => {
    await route.GET()
    expect(connection).toHaveBeenCalled()
  })

  it('gives shared caches no lifetime a tag purge could not reach', async () => {
    const response = await route.GET()
    expect(response.headers.get('cache-control')).toBe(
      'public, max-age=0, must-revalidate',
    )
  })

  it('sends no CORS header: bpOS reads it server-side', async () => {
    const response = await route.GET()
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers HEAD like GET, with no body', async () => {
    const response = await route.HEAD()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.text()).toBe('')
  })

  it('refuses OPTIONS and exports no write method', async () => {
    const response = route.OPTIONS()
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('GET, HEAD')
    expect(Object.keys(route).sort()).toEqual(['GET', 'HEAD', 'OPTIONS'])
  })
})
