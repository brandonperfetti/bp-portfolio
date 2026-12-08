// @vitest-environment node
import type { Field, PayloadRequest } from 'payload'

import { describe, expect, it } from 'vitest'

import {
  Certifications,
  expiryNotBeforeIssued,
  isHttpsUrl,
  validateCredentialUrl,
  validateExpiryDate,
} from '@/collections/Certifications'

/**
 * Config and rule pins for the Certifications collection (#566).
 *
 * @remarks Asserts the exported config and its validators rather than booting
 * Payload: the migration and `payload-types.ts` are generated from this object,
 * and the validators are plain functions Payload calls on save.
 */
const findField = (name: string): Field | undefined =>
  Certifications.fields.find((field) => 'name' in field && field.name === name)

type AccessFn = (args: { req: { user: unknown } }) => unknown
const access = (operation: 'create' | 'read' | 'update' | 'delete') =>
  Certifications.access?.[operation] as unknown as AccessFn

const anonymous = { req: { user: null } }
const staff = { req: { user: { collection: 'users', id: 1 } } }

// The validators, and Payload's own text and date checks they call first,
// read only these from Payload's options bag.
const validationOptions = (siblingData: Record<string, unknown> = {}) =>
  ({
    name: 'field',
    req: {
      payload: { config: {} },
      t: (key: string) => key,
    } as unknown as PayloadRequest,
    required: false,
    siblingData,
  }) as never

describe('Certifications access (#566)', () => {
  it('shows anonymous readers published certifications only', () => {
    expect(access('read')(anonymous)).toEqual({
      _status: { equals: 'published' },
    })
  })

  it('shows CMS staff every certification, drafts included', () => {
    expect(access('read')(staff)).toBe(true)
  })

  it.each(['create', 'update', 'delete'] as const)(
    'refuses %s to anyone but CMS staff',
    (operation) => {
      expect(access(operation)(anonymous)).toBe(false)
      expect(
        access(operation)({ req: { user: { collection: 'mcp-keys' } } }),
      ).toBe(false)
      expect(access(operation)(staff)).toBe(true)
    },
  )

  it('keeps publish state in Payload drafts, which the read rule keys on', () => {
    expect(Certifications.versions).toMatchObject({ drafts: expect.anything() })
  })

  it('validates draft saves too, so no draft holds a value publish would refuse', () => {
    // Payload skips field validation on a draft save unless this is on.
    expect(Certifications.versions).toMatchObject({
      drafts: { validate: true },
    })
  })
})

describe('Certifications fields (#566)', () => {
  it('requires a name, an issuer and an issue date', () => {
    for (const name of ['name', 'issuer', 'issuedDate']) {
      expect(findField(name)).toMatchObject({ required: true })
    }
  })

  it('leaves the expiry, credential, badge and tech optional', () => {
    for (const name of [
      'expiryDate',
      'credentialUrl',
      'credentialId',
      'badge',
      'tech',
    ]) {
      expect(findField(name)).not.toMatchObject({ required: true })
    }
  })

  it('relates to many tech-stack items and one media badge', () => {
    expect(findField('tech')).toMatchObject({
      type: 'relationship',
      hasMany: true,
      relationTo: 'tech-stack',
    })
    expect(findField('badge')).toMatchObject({
      type: 'upload',
      relationTo: 'media',
    })
  })

  it('carries a unique slug derived from the name, so bpOS can address one', () => {
    // Required: a name with no Latin letters or digits formats to an empty
    // slug, and bpOS's ingest refuses a document with an empty slug.
    expect(findField('slug')).toMatchObject({
      type: 'text',
      required: true,
      unique: true,
    })
    expect(findField('slugLock')).toMatchObject({ type: 'checkbox' })
  })

  it('sorts by sortOrder', () => {
    expect(findField('sortOrder')).toMatchObject({ type: 'number' })
    expect(Certifications.defaultSort).toBe('sortOrder')
  })
})

describe('credentialUrl (#566)', () => {
  it.each([
    'https://hq.mega.dev/certificates/517f29e20b5c90',
    'https://example.com',
  ])('accepts %s', (value) => {
    expect(isHttpsUrl(value)).toBe(true)
    expect(validateCredentialUrl(value, validationOptions())).toBe(true)
  })

  it.each([
    'http://example.com/certificate',
    'javascript:alert(1)',
    'data:text/html,hi',
    '/certificates/1',
    'example.com/certificate',
    'https://',
    // Parses as absolute, but a browser resolves this href against the page
    // it sits on (same special scheme), so it would point at bpOS's own host.
    'https:issuer.example/cert',
    'https:/issuer.example/cert',
    'https:\\\\issuer.example\\cert',
    ' https://issuer.example/cert',
  ])('refuses %s', (value) => {
    expect(isHttpsUrl(value)).toBe(false)
    expect(validateCredentialUrl(value, validationOptions())).toEqual(
      expect.stringContaining('https://'),
    )
  })

  it('refuses an array, which would be stored as JSON text', () => {
    expect(
      validateCredentialUrl(
        ['https://issuer.example/cert'] as never,
        validationOptions(),
      ),
    ).toEqual(expect.stringContaining('single https://'))
  })

  it.each([undefined, null, ''])('accepts an empty value (%s)', (value) => {
    expect(validateCredentialUrl(value as never, validationOptions())).toBe(
      true,
    )
  })
})

describe('expiryDate (#566)', () => {
  it('accepts an expiry on or after the issue date', () => {
    expect(expiryNotBeforeIssued('2026-04-01', '2026-04-01')).toBe(true)
    // The same day in two forms: issue stored at noon UTC, expiry sent bare
    // (midnight UTC). Day-only fields compare by day, not by instant.
    expect(
      expiryNotBeforeIssued('2026-04-01T12:00:00.000Z', '2026-04-01'),
    ).toBe(true)
    expect(
      validateExpiryDate(
        '2028-04-01T12:00:00.000Z' as never,
        validationOptions({ issuedDate: '2026-04-01T12:00:00.000Z' }),
      ),
    ).toBe(true)
  })

  it('refuses an expiry before the issue date', () => {
    expect(expiryNotBeforeIssued('2026-04-01', '2026-03-31')).toBe(false)
    // Extended years: an ISO string slice would compare these wrongly.
    expect(expiryNotBeforeIssued('+010000-01-02', '+010000-01-01')).toBe(false)
    expect(expiryNotBeforeIssued('9999-12-31', '+010000-01-01')).toBe(true)
    expect(
      validateExpiryDate(
        '2025-04-01T12:00:00.000Z' as never,
        validationOptions({ issuedDate: '2026-04-01T12:00:00.000Z' }),
      ),
    ).toEqual(expect.stringContaining('earlier than the issue date'))
  })

  it('accepts no expiry, and leaves a missing issue date to its own rule', () => {
    expect(
      validateExpiryDate(
        undefined as never,
        validationOptions({ issuedDate: '2026-04-01T12:00:00.000Z' }),
      ),
    ).toBe(true)
    expect(expiryNotBeforeIssued(undefined, '2026-04-01')).toBe(true)
    expect(
      expiryNotBeforeIssued(new Date('2026-04-01'), new Date('2027-04-01')),
    ).toBe(true)
  })
})
