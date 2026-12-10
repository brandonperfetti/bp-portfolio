import { render, screen } from '@testing-library/react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  collectionSlug: { value: 'pages' as string | undefined },
  dispatchFields: vi.fn(),
  formFields: {} as Record<string, { value: unknown }>,
  hasPublishedDoc: { value: false },
  setValue: vi.fn(),
  showError: { value: false },
  value: { current: '' as string },
}))

/**
 * `@payloadcms/ui` is an admin-only ESM package that expects a Payload provider
 * tree (form state, document info, i18n) — mounting the real one in jsdom is
 * not viable, and the repo has no admin Playwright suite to host a real-browser
 * check. So the hooks are mocked and this stays a Vitest component test, which
 * is what `docs/TESTING.md` prescribes for logic in a client component.
 */
vi.mock('@payloadcms/ui', () => ({
  Button: ({
    children,
    onClick,
  }: {
    children: React.ReactNode
    onClick: (e: unknown) => void
  }) => (
    <button onClick={onClick} type="button">
      {children}
    </button>
  ),
  FieldLabel: ({ label, required }: { label: string; required?: boolean }) => (
    <span>
      {label}
      {required ? ' (required)' : ''}
    </span>
  ),
  // `htmlAttributes` is spread onto the `<input>`, and spread LAST, because
  // that is what the pinned `@payloadcms/ui@3.94.2` dist does
  // (`dist/fields/Text/Input.js`: `...(htmlAttributes ?? {})` after every
  // built-in attribute). A mock that dropped it would let the a11y assertion
  // below pass against a component that never wired anything up.
  // Payload's FieldError renders the message only while the error shows, and
  // with no id of its own (`dist/fields/FieldError/index.js`).
  // It looks the message up by `path`, so the mock echoes the path it was
  // given: a wrong path shows in the text the tests assert.
  FieldError: ({ path, showError }: { path: string; showError?: boolean }) =>
    showError ? <span>{`${path} is required.`}</span> : null,
  TextInput: ({
    Error,
    htmlAttributes,
    readOnly,
    showError,
    value,
  }: {
    Error?: React.ReactNode
    htmlAttributes?: Record<string, string>
    readOnly?: boolean
    showError?: boolean
    value?: string
  }) => (
    <>
      {/* The real TextInput renders a custom `Error` in place of FieldError. */}
      {Error}
      <input
        // A probe of the prop, not Payload's markup: the real input uses
        // `showError` for its error styling and `FieldError`, not an attribute.
        data-show-error={showError ? 'true' : undefined}
        readOnly={readOnly}
        value={value ?? ''}
        onChange={() => {}}
        {...(htmlAttributes ?? {})}
      />
    </>
  ),
  useDocumentInfo: () => ({
    collectionSlug: mocks.collectionSlug.value,
    hasPublishedDoc: mocks.hasPublishedDoc.value,
  }),
  useField: () => ({
    setValue: mocks.setValue,
    showError: mocks.showError.value,
    value: mocks.value.current,
  }),
  useForm: () => ({ dispatchFields: mocks.dispatchFields }),
  useFormFields: (
    selector: (state: [Record<string, { value: unknown }>]) => unknown,
  ) => selector([mocks.formFields]),
}))

vi.mock('./index.scss', () => ({}))

import {
  SlugComponent,
  resolvedPublicPath,
  slugFieldDescription,
} from './SlugComponent'

/** The subset of `TextFieldClientProps` this component actually reads. */
const slugProps = {
  checkboxFieldPath: 'slugLock',
  field: { name: 'slug', type: 'text', label: 'Slug' },
  fieldToUse: 'title',
  path: 'slug',
} as unknown as React.ComponentProps<typeof SlugComponent>

const renderSlug = (
  overrides: Partial<React.ComponentProps<typeof SlugComponent>> = {},
) => render(<SlugComponent {...slugProps} {...overrides} />)

describe('slugFieldDescription', () => {
  it('tells a published editor that the title will not move the URL', () => {
    expect(slugFieldDescription(true, true)).toMatch(
      /Locked to the published URL/,
    )
    expect(slugFieldDescription(true, true)).toMatch(/automatic redirect/)
  })

  it('warns that an unlocked published slug moves the URL', () => {
    expect(slugFieldDescription(true, false)).toMatch(/moves the published URL/)
  })

  it('says a pre-publish locked slug is generated from the title', () => {
    expect(slugFieldDescription(false, true)).toMatch(
      /Generated from the title/,
    )
  })

  it('never claims a draft is locked to a published URL', () => {
    expect(slugFieldDescription(false, false)).not.toMatch(/published URL/)
  })

  it('does not promise a pre-publish unlocked slug a lock it never gets', () => {
    // `enforceSlugFreeze` returns early on `lock === false`, so an unlocked
    // slug is never frozen — not at first publish, not after. The old sentence
    // said it locked at publish, which is the one thing this state does not
    // do, and the editor would only find out by renaming and watching the URL
    // move. Asserted as an absence plus the replacement claim, so restoring
    // the old copy fails here rather than passing on a substring.
    const description = slugFieldDescription(false, false)
    expect(description).not.toMatch(/locks? to this URL/i)
    expect(description).toMatch(/stays editable/)
    // Consistent with the post-publish unlocked sentence, which already says
    // the old URL redirects.
    expect(description).toMatch(/redirect/)
    expect(slugFieldDescription(true, false)).toMatch(/redirect/)
  })
})

describe('slugFieldDescription for a collection no route resolves (#566)', () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'promises no URL and no redirect (published %s, locked %s)',
    (published, locked) => {
      const description = slugFieldDescription(published, locked, false)
      expect(description).toMatch(/addressing key, not a URL/)
      expect(description).toMatch(/nothing redirects/)
      expect(description).not.toMatch(/published URL|automatic redirect/)
    },
  )
})

describe('slugFieldDescription for a published, unfrozen, unrouted document (#581 review)', () => {
  it('says the slug is kept, because the title no longer derives it', () => {
    const description = slugFieldDescription(true, true, false, false)
    expect(description).toMatch(/Kept since publish/)
    expect(description).not.toMatch(/Generated from the title/)
  })

  it('still says a draft derives its slug from the title', () => {
    expect(slugFieldDescription(false, true, false, false)).toMatch(
      /Generated from the title/,
    )
  })
})

describe('slugFieldDescription for a frozen, unrouted collection (#581)', () => {
  it('says a published, locked project slug is held, not derived', () => {
    const description = slugFieldDescription(true, true, false, true)
    expect(description).toMatch(/Locked since publish/)
    expect(description).not.toMatch(/Generated from the title/)
    expect(description).toMatch(/nothing redirects/)
  })

  it('says a draft project derives its slug until first publish', () => {
    expect(slugFieldDescription(false, true, false, true)).toMatch(
      /until first publish, then locked/,
    )
  })

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    'promises no URL and no redirect (published %s, locked %s)',
    (published, locked) => {
      const description = slugFieldDescription(published, locked, false, true)
      expect(description).toMatch(/not yet a URL|nothing redirects/)
      expect(description).toMatch(/nothing redirects/)
      expect(description).not.toMatch(/published URL|automatic redirect/)
    },
  )
})

describe('SlugComponent required and error state (#566)', () => {
  beforeEach(() => {
    mocks.showError.value = false
  })

  it('passes the required flag to the label and showError to the input', () => {
    mocks.showError.value = true
    renderSlug({
      field: { name: 'slug', type: 'text', label: 'Slug', required: true },
    } as never)
    expect(screen.getByText('Slug (required)')).toBeTruthy()
    expect(screen.getByRole('textbox').getAttribute('data-show-error')).toBe(
      'true',
    )
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBe(
      'true',
    )
    // The guidance stays linked while the editor corrects the field, and the
    // error text is linked beside it.
    const ids = (
      screen.getByRole('textbox').getAttribute('aria-describedby') ?? ''
    ).split(' ')
    expect(ids).toHaveLength(2)
    expect(document.getElementById(ids[0])?.className).toBe(
      'slug-field-description',
    )
    expect(document.getElementById(ids[1])?.textContent).toBe(
      'slug is required.',
    )
    expect(screen.getByRole('textbox').getAttribute('aria-required')).toBe(
      'true',
    )
  })

  it('does not mark a required slug invalid before Payload shows an error', () => {
    renderSlug({
      field: { name: 'slug', type: 'text', label: 'Slug', required: true },
    } as never)
    expect(screen.getByText('Slug (required)')).toBeTruthy()
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByRole('textbox').getAttribute('aria-required')).toBe(
      'true',
    )
    // No error shown, so only the guidance describes the input.
    expect(
      screen.getByRole('textbox').getAttribute('aria-describedby'),
    ).not.toContain(' ')
  })

  it('gives each mounted slug field its own description and error ids', () => {
    // A Post editor and a Page opened in its Parent drawer: two forms, both
    // with a top-level `slug`, mounted at once.
    mocks.showError.value = true
    render(
      <>
        <SlugComponent
          {...slugProps}
          field={{ name: 'slug', type: 'text', label: 'Slug' } as never}
        />
        <SlugComponent
          {...slugProps}
          field={{ name: 'slug', type: 'text', label: 'Slug' } as never}
        />
      </>,
    )
    const [first, second] = screen.getAllByRole('textbox')
    const firstIds = (first.getAttribute('aria-describedby') ?? '').split(' ')
    const secondIds = (second.getAttribute('aria-describedby') ?? '').split(' ')
    expect(firstIds).toHaveLength(2)
    expect(secondIds).toHaveLength(2)
    for (const id of [...firstIds, ...secondIds]) {
      expect(document.querySelectorAll(`[id="${id}"]`)).toHaveLength(1)
    }
    expect(firstIds.some((id) => secondIds.includes(id))).toBe(false)
  })

  it('passes neither for an optional slug with no error', () => {
    renderSlug()
    expect(screen.queryByText('Slug (required)')).toBeNull()
    expect(
      screen.getByRole('textbox').getAttribute('data-show-error'),
    ).toBeNull()
    expect(screen.getByRole('textbox').getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByRole('textbox').getAttribute('aria-required')).toBeNull()
  })
})

describe('resolvedPublicPath', () => {
  it('resolves a new top-level page from its slug alone', () => {
    expect(resolvedPublicPath('pages', undefined, 'colophon')).toBe('/colophon')
  })

  it('keeps the ancestor prefix when a placed page is re-slugged', () => {
    // The whole point: an editor renaming `brytecore` must see the URL that
    // will actually move, not the bare slug (#120's lesson, #148's fix).
    expect(resolvedPublicPath('pages', 'work/brytecore', 'brytecore-inc')).toBe(
      '/work/brytecore-inc',
    )
  })

  it('resolves a depth-3 page', () => {
    expect(resolvedPublicPath('pages', 'a/b/c', 'c2')).toBe('/a/b/c2')
  })

  it('shows the site root as /', () => {
    expect(resolvedPublicPath('pages', 'home', 'home')).toBe('/')
  })

  it('shows an unplaced post under /articles', () => {
    expect(resolvedPublicPath('posts', undefined, 'hello-world')).toBe(
      '/articles/hello-world',
    )
    // Null and empty stored paths are the same state — unplaced — and must not
    // be synthesised into `path: slug`, which would read as `/hello-world`.
    expect(resolvedPublicPath('posts', null, 'hello-world')).toBe(
      '/articles/hello-world',
    )
    expect(resolvedPublicPath('posts', '', 'hello-world')).toBe(
      '/articles/hello-world',
    )
  })

  it('shows a PLACED post at its section path (#153)', () => {
    expect(resolvedPublicPath('posts', 'work/brytecore', 'brytecore')).toBe(
      '/work/brytecore',
    )
  })

  it('keeps the section prefix when a placed post is re-slugged', () => {
    expect(resolvedPublicPath('posts', 'work/brytecore', 'brytecore-inc')).toBe(
      '/work/brytecore-inc',
    )
  })

  it('shows nothing for a collection with no public URL, or with no slug yet', () => {
    expect(resolvedPublicPath('categories', undefined, 'ai')).toBeNull()
    expect(resolvedPublicPath('pages', 'work', '')).toBeNull()
    expect(resolvedPublicPath(undefined, 'work', 'x')).toBeNull()
  })
})

describe('SlugComponent', () => {
  beforeEach(() => {
    mocks.setValue.mockClear()
    mocks.dispatchFields.mockClear()
    mocks.collectionSlug.value = 'pages'
    mocks.value.current = 'runbooks-to-agent-skills'
    mocks.formFields = {
      slugLock: { value: true },
      title: { value: 'A brand new title' },
    }
    mocks.hasPublishedDoc.value = false
  })

  it('shows the resolved full public path, not the bare slug', () => {
    mocks.value.current = 'brytecore'
    mocks.formFields.path = { value: 'work/brytecore' }

    renderSlug()

    expect(screen.getByText('/work/brytecore')).toBeInTheDocument()
  })

  it('puts the resolved path inside the description the input points at', () => {
    // Sighted-only would repeat the #120 defect this component exists to fix.
    mocks.value.current = 'brytecore'
    mocks.formFields.path = { value: 'work/brytecore' }

    renderSlug()

    const describedBy = screen
      .getByRole('textbox')
      .getAttribute('aria-describedby')

    expect(document.getElementById(describedBy as string)).toHaveTextContent(
      /Served at \/work\/brytecore/,
    )
  })

  it('omits the path line for a collection with no public URL', () => {
    mocks.collectionSlug.value = 'categories'

    renderSlug()

    expect(screen.queryByText(/Served at/)).not.toBeInTheDocument()
  })

  it('does NOT re-derive the slug once the document is published (#120)', () => {
    mocks.hasPublishedDoc.value = true

    renderSlug()

    expect(mocks.setValue).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).toHaveValue('runbooks-to-agent-skills')
  })

  it('still derives from the title before first publish', () => {
    renderSlug()

    expect(mocks.setValue).toHaveBeenCalledWith('a-brand-new-title')
  })

  it('leaves an unlocked draft slug alone', () => {
    mocks.formFields.slugLock = { value: false }

    renderSlug()

    expect(mocks.setValue).not.toHaveBeenCalled()
  })

  it('keeps a locked input read-only and offers Unlock', () => {
    mocks.hasPublishedDoc.value = true

    renderSlug()

    expect(screen.getByRole('textbox')).toHaveAttribute('readonly')
    expect(screen.getByRole('button')).toHaveTextContent('Unlock')
  })

  it('tells a published project’s editor its slug is locked (#581)', () => {
    // Through the component, so the frozen flag it passes is what is tested.
    mocks.collectionSlug.value = 'projects'
    mocks.hasPublishedDoc.value = true

    renderSlug()

    expect(screen.getByText(/Locked since publish/)).toBeInTheDocument()
    expect(screen.queryByText(/Served at/)).not.toBeInTheDocument()
  })

  it('shows the frozen-URL explanation on a published document', () => {
    mocks.hasPublishedDoc.value = true

    renderSlug()

    expect(screen.getByText(/Locked to the published URL/)).toBeInTheDocument()
  })

  it('associates the description with the input for a screen reader', () => {
    // `TextInput` wires no `aria-describedby` of its own (measured against the
    // pinned dist), and this component renders its own `<p>` rather than using
    // the `description` prop — so without the explicit association the
    // four-state sentence is visible and silent. Assert the pointer AND its
    // target, since a dangling id reads as no description at all.
    mocks.hasPublishedDoc.value = true

    renderSlug()

    const describedBy = screen
      .getByRole('textbox')
      .getAttribute('aria-describedby')

    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy as string)).toHaveTextContent(
      /Locked to the published URL/,
    )
  })

  it('scopes the description id to the field path', () => {
    // Two slug fields in one form must not collide on the id, so the id has
    // to FOLLOW the path — a hardcoded 'field-slug-description' would pass a
    // default-path render and still collide. A nested path also exercises the
    // dot-to-underscore fold, because a dot inside an id is legal HTML but a
    // trap for any querySelector('#…') that meets it unescaped.
    renderSlug({
      path: 'meta.slug',
    } as Partial<React.ComponentProps<typeof SlugComponent>>)

    const describedBy = screen
      .getByRole('textbox')
      .getAttribute('aria-describedby')
    // The path, then a per-instance suffix (see the two-form test above).
    expect(describedBy).toMatch(/^field-meta__slug-[A-Za-z0-9]+-description$/)
    expect(document.querySelector(`#${describedBy}`)?.className).toBe(
      'slug-field-description',
    )
  })
})
