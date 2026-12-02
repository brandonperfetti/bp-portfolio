import { describe, expect, it } from 'vitest'

import { boundedErrorMessage } from './boundedErrorMessage'

describe('boundedErrorMessage', () => {
  it('cuts the message at 300 characters', () => {
    expect(boundedErrorMessage(new Error('x'.repeat(400)))).toHaveLength(300)
  })

  it('collapses a thrown non-Error to a constant', () => {
    expect(boundedErrorMessage('user_123 secret')).toBe('unknown')
  })

  it('replaces each withheld value, everywhere it appears (#506)', () => {
    expect(
      boundedErrorMessage(new Error('PATCH /users/user_123: user_123 locked'), [
        'user_123',
      ]),
    ).toBe('PATCH /users/[withheld]: [withheld] locked')
  })

  it('withholds before the cut, so no part of a value survives at the cut', () => {
    const id = 'user_abcdefghij'
    const message = boundedErrorMessage(new Error('x'.repeat(295) + id), [id])
    expect(message).toBe('x'.repeat(295) + '[with')
    expect(message).not.toContain('user_')
  })

  it('ignores an empty withheld value', () => {
    expect(boundedErrorMessage(new Error('fine'), [''])).toBe('fine')
  })
})
