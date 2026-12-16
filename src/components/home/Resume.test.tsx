import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Resume } from '@/components/home/Resume'

// The card renders CMS work history, or a fallback of past roles when the
// collection is empty. The fallback has no current role: a placeholder
// employer would read as a real one (#618 review).
const getCmsWorkHistory = vi.fn()
const getCmsIdentity = vi.fn()

vi.mock('@/lib/cms/workHistoryRepo', () => ({
  getCmsWorkHistory: (...args: unknown[]) => getCmsWorkHistory(...args),
}))
vi.mock('@/lib/cms/identityRepo', () => ({
  getCmsIdentity: (...args: unknown[]) => getCmsIdentity(...args),
}))

/* eslint-disable @next/next/no-img-element */
vi.mock('next/image', () => ({
  default: (props: Record<string, unknown>) => (
    // eslint-disable-next-line jsx-a11y/alt-text
    <img {...props} />
  ),
}))
/* eslint-enable @next/next/no-img-element */

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...rest
  }: {
    children: React.ReactNode
    href: string
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

beforeEach(() => {
  getCmsWorkHistory.mockReset()
  getCmsIdentity.mockReset()
  getCmsIdentity.mockResolvedValue({ resumeUrl: undefined })
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('Resume', () => {
  it('renders a fallback of past roles with no current role on an empty CMS', async () => {
    getCmsWorkHistory.mockResolvedValue([])

    render(await Resume())

    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('Lone Wolf Technologies')).toBeInTheDocument()
    expect(screen.queryByText('Present')).not.toBeInTheDocument()
    expect(screen.queryByText('Northwind')).not.toBeInTheDocument()
    for (const time of document.querySelectorAll('time'))
      expect(time).toHaveAttribute('dateTime', time.textContent)
  })

  it('renders CMS work-history entries when present, preserving their end date', async () => {
    getCmsWorkHistory.mockResolvedValue([
      {
        company: 'Acme',
        title: 'Engineer',
        logo: undefined,
        start: '2020',
        end: '2024',
      },
    ])

    render(await Resume())

    expect(screen.getByText('Acme')).toBeInTheDocument()
    expect(screen.getByText('Engineer')).toBeInTheDocument()
    // The fallback's roles must not appear.
    expect(screen.queryByText('Lone Wolf Technologies')).not.toBeInTheDocument()
  })

  it('renders a current CMS role with its year as the end dateTime', async () => {
    getCmsWorkHistory.mockResolvedValue([
      {
        company: 'Acme',
        title: 'Engineer',
        logo: undefined,
        start: '2024',
        end: { label: 'Present', dateTime: '2026' },
      },
    ])

    render(await Resume())

    const present = screen.getByText('Present')
    expect(present.tagName).toBe('TIME')
    expect(present).toHaveAttribute('dateTime', '2026')
  })

  it('prefers the CMS resume URL for the download button, else the static asset', async () => {
    getCmsWorkHistory.mockResolvedValue([])
    getCmsIdentity.mockResolvedValue({ resumeUrl: '/uploads/cv.pdf' })

    render(await Resume())

    expect(screen.getByRole('link', { name: /download cv/i })).toHaveAttribute(
      'href',
      '/uploads/cv.pdf',
    )
  })
})
