import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Messenger } from '@/components/home/Messenger'
import { MAILING_LIST_OPT_IN_LABEL } from '@/lib/email/mailingListOptIn'
import { TURNSTILE_RETRY_MESSAGE } from '@/lib/security/useTurnstileToken'

/**
 * The contact form's Turnstile handling (#405): it sends the token it waited
 * for, and a timed-out check sends nothing and asks for a retry.
 */

const requestToken = vi.hoisted(() => vi.fn())

vi.mock('@/lib/security/useTurnstileToken', async (importOriginal) => ({
  // The real constants, so the retry copy asserted below is the shipped one.
  ...(await importOriginal<
    typeof import('@/lib/security/useTurnstileToken')
  >()),
  useTurnstileToken: () => ({
    containerRef: { current: null },
    requestToken,
    load: vi.fn(),
  }),
}))

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

/** Fill every required field, found by its label, and press Send. */
function fillAndSend() {
  fireEvent.change(screen.getByLabelText('Full name'), {
    target: { value: 'Ada Reader' },
  })
  fireEvent.change(screen.getByLabelText('Email address'), {
    target: { value: 'reader@example.test' },
  })
  fireEvent.change(screen.getByLabelText('Subject'), {
    target: { value: 'Hello' },
  })
  fireEvent.change(screen.getByLabelText('Message'), {
    target: { value: 'A question.' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
}

/**
 * The fields' names and labels (#456): each `name` is the `/api/contact` body
 * key the field fills, and each field takes its accessible name from a real
 * `<label>`, not from a placeholder that disappears once someone types.
 */
describe('Messenger fields (#456)', () => {
  it.each([
    ['Full name', 'fullname', 'name'],
    ['Email address', 'email', 'email'],
    ['Subject', 'subject', undefined],
    ['Message', 'message', undefined],
  ])('labels %s and names it %s', (label, name, autoComplete) => {
    render(<Messenger />)

    const field = screen.getByLabelText(label)

    expect(field).toHaveAttribute('name', name)
    expect(field).toBeRequired()
    if (autoComplete)
      expect(field).toHaveAttribute('autocomplete', autoComplete)
    // A visible `<label>` element, not an aria-label: the text stays on
    // screen once someone types. (A click on it focusing the field is a
    // browser behaviour jsdom does not run; the story's play proves it.)
    expect(screen.getByText(label, { selector: 'label' })).toBeVisible()
  })

  it('names the opt-in for the subscribe key', () => {
    render(<Messenger />)

    expect(
      screen.getByRole('checkbox', { name: MAILING_LIST_OPT_IN_LABEL }),
    ).toHaveAttribute('name', 'subscribe')
  })

  it('posts the body under the same keys the fields are named for', async () => {
    requestToken.mockResolvedValue({ status: 'inactive' })
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'ok' }), { status: 200 }),
    )
    const { container } = render(<Messenger />)

    fillAndSend()

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    const names = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        'input[name], textarea[name]',
      ),
    ).map((field) => field.name)
    expect(names.sort()).toEqual(
      ['email', 'fullname', 'message', 'subject', 'subscribe'].sort(),
    )
    for (const name of names) expect(body).toHaveProperty(name)
  })
})

describe('Messenger Turnstile (#405)', () => {
  it('posts the token the check returned', async () => {
    requestToken.mockResolvedValue({ status: 'token', token: 'fresh-token' })
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'ok' }), { status: 200 }),
    )
    render(<Messenger />)
    // The live region exists, empty, before any message.
    expect(screen.getByRole('status')).toBeEmptyDOMElement()

    fillAndSend()

    await waitFor(() =>
      expect(
        screen.getByText('Thanks. Your message has been delivered.'),
      ).toBeInTheDocument(),
    )
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/contact')
    expect(JSON.parse(init.body as string)).toMatchObject({
      email: 'reader@example.test',
      subscribe: false,
      turnstileToken: 'fresh-token',
    })
  })

  it('sends nothing and asks for a retry when the check times out', async () => {
    requestToken.mockResolvedValue({ status: 'timeout' })
    render(<Messenger />)

    fillAndSend()

    // Announced: the message lands in the always-mounted live region.
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        TURNSTILE_RETRY_MESSAGE,
      ),
    )
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite')
    expect(fetchMock).not.toHaveBeenCalled()
    // The visitor's message is kept for the retry.
    expect(screen.getByLabelText('Message')).toHaveValue('A question.')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })
})
