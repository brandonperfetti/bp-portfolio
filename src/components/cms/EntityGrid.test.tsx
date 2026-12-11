import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import { EntityGrid } from '@/components/cms/EntityGrid'
import type { CmsEntityItem } from '@/lib/cms/types'

/** Reassign before `render` to mount the grid at a given URL state. */
let searchParamsMock = new URLSearchParams('')
const pushMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: pushMock }),
  usePathname: () => '/projects',
  useSearchParams: () => searchParamsMock,
}))

/* eslint-disable @next/next/no-img-element */
vi.mock('next/image', () => ({
  default: (props: any) => (
    // eslint-disable-next-line jsx-a11y/alt-text
    <img {...props} />
  ),
}))
/* eslint-enable @next/next/no-img-element */

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/components/motion/ScrollReveal', () => ({
  ScrollReveal: ({
    children,
    targets,
  }: {
    children: React.ReactNode
    targets: string
  }) => <div data-reveal-targets={targets}>{children}</div>,
}))

vi.mock('@/components/motion/HoverMotionCard', () => ({
  HoverMotionCard: ({ as: Tag = 'div', children }: any) => (
    <Tag>{children}</Tag>
  ),
}))

/** The `/projects` page size chosen in #88. */
const ENTITY_GRID_PAGE_SIZE = 24

function makeProjects(count: number): CmsEntityItem[] {
  return Array.from({ length: count }, (_, index) => ({
    slug: `project-${index + 1}`,
    name: `Project ${index + 1}`,
    description: `Description ${index + 1}`,
  }))
}

// jsdom ships no `matchMedia`, and the #183 anchor reads the shared
// reduced-motion preference through it. Stubbed to "no preference" so the
// anchor takes its smooth-scroll branch (mirrors `CookieBanner.test`).
beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  })
})

beforeEach(() => {
  searchParamsMock = new URLSearchParams('')
  pushMock.mockClear()
})

afterEach(() => {
  cleanup()
})

it('renders technology labels without adding them to the card reveal', () => {
  const [project, otherProject] = makeProjects(2)
  const { container } = render(
    <EntityGrid
      items={[
        { ...project, techLabels: ['PostgreSQL', 'pgvector'] },
        otherProject,
      ]}
      label="Projects pagination"
    />,
  )

  const stack = screen.getByRole('list', { name: 'Technology stack' })
  expect(within(stack).getByText('PostgreSQL')).toBeVisible()
  expect(within(stack).getByText('pgvector')).toBeVisible()
  const reveal = container.querySelector('[data-reveal-targets]')!
  const targets = reveal.getAttribute('data-reveal-targets')!
  expect(reveal.querySelectorAll(targets)).toHaveLength(2)
})

describe('EntityGrid pagination (#88)', () => {
  it('is a no-op at a realistic projects count — no control, every card rendered', () => {
    render(<EntityGrid items={makeProjects(9)} label="Projects pagination" />)

    expect(
      screen.queryByRole('navigation', { name: 'Projects pagination' }),
    ).not.toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(9)
  })

  it('renders nothing at exactly the page size', () => {
    render(
      <EntityGrid
        items={makeProjects(ENTITY_GRID_PAGE_SIZE)}
        label="Projects pagination"
      />,
    )

    expect(
      screen.queryByRole('navigation', { name: 'Projects pagination' }),
    ).not.toBeInTheDocument()
  })

  it('windows once the collection exceeds the page size', () => {
    render(
      <EntityGrid
        items={makeProjects(ENTITY_GRID_PAGE_SIZE + 1)}
        label="Projects pagination"
      />,
    )

    expect(
      screen.getByRole('navigation', { name: 'Projects pagination' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Project 1')).toBeInTheDocument()
    expect(
      screen.queryByText(`Project ${ENTITY_GRID_PAGE_SIZE + 1}`),
    ).not.toBeInTheDocument()
  })

  it('renders the page requested by ?page', () => {
    searchParamsMock = new URLSearchParams('page=2')
    render(
      <EntityGrid
        items={makeProjects(ENTITY_GRID_PAGE_SIZE + 1)}
        label="Projects pagination"
      />,
    )

    expect(
      screen.getByText(`Project ${ENTITY_GRID_PAGE_SIZE + 1}`),
    ).toBeInTheDocument()
    expect(screen.queryByText('Project 1')).not.toBeInTheDocument()
  })

  it('clamps an out-of-range ?page to the first page', () => {
    searchParamsMock = new URLSearchParams('page=99')
    render(
      <EntityGrid
        items={makeProjects(ENTITY_GRID_PAGE_SIZE + 1)}
        label="Projects pagination"
      />,
    )

    expect(screen.getByText('Project 1')).toBeInTheDocument()
  })

  it('pushes ?page on page navigation', async () => {
    const user = userEvent.setup()
    render(
      <EntityGrid
        items={makeProjects(ENTITY_GRID_PAGE_SIZE + 1)}
        label="Projects pagination"
      />,
    )

    await user.click(screen.getByRole('link', { name: 'Go to page 2' }))

    expect(pushMock).toHaveBeenCalledWith('/projects?page=2', { scroll: false })
  })

  it('re-anchors scroll and focus to the results list on a page step (#183)', async () => {
    const user = userEvent.setup()
    const items = makeProjects(ENTITY_GRID_PAGE_SIZE + 1)
    const { rerender } = render(
      <EntityGrid items={items} label="Projects pagination" />,
    )
    // Queried by role and name, not by `[tabindex]`: the anchor is a focus
    // target, so it has to announce itself (#183 / `docs/ACCESSIBILITY.md`).
    const results = screen.getByRole('list', { name: 'Projects results' })
    // jsdom implements no layout and no `scrollIntoView`; the stub is the
    // assertion surface.
    const scrollIntoView = vi.fn()
    Object.defineProperty(results, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    })

    await user.click(screen.getByRole('link', { name: 'Go to page 2' }))
    // `next/navigation` is mocked, so mirror the navigation the push would
    // have caused — that is the render the anchor effect runs in.
    searchParamsMock = new URLSearchParams('page=2')
    rerender(<EntityGrid items={items} label="Projects pagination" />)

    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    })
    expect(document.activeElement).toBe(results)
  })
})

describe('EntityGrid case-study cards (#582)', () => {
  afterEach(cleanup)

  it('links a card with its own page there, and says so', () => {
    searchParamsMock = new URLSearchParams('')
    render(
      <EntityGrid
        items={[
          {
            slug: 'corvus',
            name: 'Corvus',
            description: 'The site’s assistant.',
            href: '/projects/corvus',
            link: { href: 'https://example.com', label: 'example.com' },
          },
        ]}
        label="Projects pagination"
      />,
    )
    const link = screen.getByRole('link', { name: 'Corvus' })
    expect(link).toHaveAttribute('href', '/projects/corvus')
    // An internal page opens in place.
    expect(link).not.toHaveAttribute('target')
    expect(screen.getByText('Read the case study')).toBeInTheDocument()
    expect(screen.queryByText('example.com')).not.toBeInTheDocument()
  })

  it('leaves a card without its own page on the live link', () => {
    searchParamsMock = new URLSearchParams('')
    render(
      <EntityGrid
        items={[
          {
            slug: 'filmpire',
            name: 'Filmpire',
            description: 'Movies.',
            link: { href: 'https://example.com', label: 'example.com' },
          },
        ]}
        label="Projects pagination"
      />,
    )
    const link = screen.getByRole('link', { name: 'Filmpire' })
    expect(link).toHaveAttribute('href', 'https://example.com')
    expect(link).toHaveAttribute('target', '_blank')
    expect(screen.getByText('example.com')).toBeInTheDocument()
    expect(screen.queryByText('Read the case study')).not.toBeInTheDocument()
  })
})
