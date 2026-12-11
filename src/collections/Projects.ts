import type { CollectionConfig, FieldHook, TextFieldValidation } from 'payload'
import { validations } from 'payload'

import { authenticated } from '@/access/authenticated'
import { authenticatedOrPublished } from '@/access/authenticatedOrPublished'
import { slugField } from '@/fields/slug'
import {
  revalidateCollectionTag,
  revalidateCollectionTagDelete,
} from '@/hooks/revalidateCollection'
import {
  deleteCorvusEmbeddings,
  refreshCorvusEmbeddings,
} from '@/hooks/corvusEmbeddings'
import { capturePublishedSlug } from '@/hooks/capturePublishedSlug'
import { createPathRedirect } from '@/hooks/createPathRedirect'
import { refuseDraftWithoutTransaction } from '@/hooks/refuseDraftWithoutTransaction'
import {
  captureServedBeforeDelete,
  captureServedForBpos,
  queueBposDeployOnChange,
  queueBposDeployOnDelete,
} from '@/hooks/queueBposDeployHook'
import {
  revalidateProjectPath,
  revalidateProjectPathDelete,
} from '@/hooks/revalidateProjectPath'
import {
  lastPublishedSlugField,
  trackLastPublishedSlug,
} from '@/hooks/trackLastPublishedSlug'

/**
 * A GitHub repository address: `https://github.com/<owner>/<repo>`, exactly.
 *
 * @remarks bpOS joins a project to its GitHub data by this owner and
 * repository pair (#567), so the stored text must have that shape and nothing
 * else: no `www.`, no `http:`, no trailing slash, `.git`, path, query or
 * fragment. The owner is letters, digits and hyphens, at most 39 characters,
 * starting with a letter or digit. That is looser than GitHub's signup rule on
 * purpose: older accounts such as `Test-` end in a hyphen or hold two in a
 * row, and their repositories are real. The repository name is letters,
 * digits, `.`, `_` and `-`, and never `.` or `..`.
 *
 * **This checks the shape, not that a repository exists.** Some of GitHub's
 * own pages share the shape (`/topics/react`, `/education/students`), and so
 * do a typo and a deleted repository. No offline rule tells them apart from a
 * real repository: a list of GitHub's route names also refuses real
 * repositories, because older accounts hold some of those names
 * (`Customer-Stories`). bpOS joins only against the repositories it has
 * fetched, so an address that names no repository it knows means no GitHub
 * data for that project, not a broken join.
 */
const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/([A-Za-z0-9._-]{1,100})$/

/**
 * Whether a value has the shape of one GitHub repository address.
 *
 * @param value - The stored text.
 * @returns `true` for `https://github.com/<owner>/<repo>`.
 */
export const isGitHubRepositoryUrl = (value: string): boolean => {
  const repo = GITHUB_REPOSITORY_URL.exec(value)?.[1]
  return (
    repo !== undefined &&
    repo !== '.' &&
    repo !== '..' &&
    !repo.toLowerCase().endsWith('.git')
  )
}

/**
 * Stores a cleared `repository` as `null`, not `""`.
 *
 * @remarks The admin form sends an emptied text input as `""`. bpOS reads
 * "no repository" as `null` or absent (#567), never as an empty string.
 */
export const emptyRepositoryToNull: FieldHook = ({ value }) =>
  value === '' ? null : value

/**
 * Whether a node of a Lexical document carries no content: a paragraph that
 * is empty or holds only whitespace text and line breaks.
 *
 * @remarks Deliberately narrow. Any other node (a heading, list, quote,
 * upload or link) counts as content, even when it is empty, so the rule can
 * only ever turn a document an editor emptied into `null`, never drop
 * something they wrote.
 */
const isBlankParagraph = (node: unknown): boolean => {
  if (!node || typeof node !== 'object') return false
  const { type, children } = node as { type?: unknown; children?: unknown }
  if (type !== 'paragraph') return false
  if (children === undefined) return true
  if (!Array.isArray(children)) return false
  return children.every((child) => {
    if (!child || typeof child !== 'object') return false
    const leaf = child as { type?: unknown; text?: unknown }
    if (leaf.type === 'linebreak') return true
    return (
      leaf.type === 'text' &&
      typeof leaf.text === 'string' &&
      leaf.text.trim() === ''
    )
  })
}

/**
 * Stores a case study an editor emptied the usual way as `null`, not as an
 * empty document.
 *
 * @remarks The admin editor saves its serialized state when its contents
 * change, so deleting the last paragraph stores a root holding one blank
 * paragraph. bpOS reads "no case study" as `null` or absent (#567). This
 * catches that common case: a root whose children are all paragraphs holding
 * nothing but whitespace text and line breaks (or no children at all).
 * An empty string also becomes `null`. Anything else is returned untouched
 * for the editor's own validation.
 *
 * **It does not catch every document with no visible text**, and does not
 * try to. A pasted tab (a `tab` node), a zero-width space (U+200B, which
 * `trim()` keeps) and similar shapes are kept as documents; the list of such
 * shapes has a long tail.
 * Brandon decided on 2026-12-08 that the bpOS projection (#568) enforces
 * "no visible text means `null`" at read time instead.
 */
export const emptyCaseStudyToNull: FieldHook = ({ value }) => {
  if (value === '') return null
  if (!value || typeof value !== 'object') return value
  const root = (value as { root?: unknown }).root
  if (!root || typeof root !== 'object') return value
  const children = (root as { children?: unknown }).children
  if (!Array.isArray(children)) return value
  return children.every(isBlankParagraph) ? null : value
}

/**
 * `repository` validation: empty, or one GitHub repository address.
 *
 * @remarks Runs Payload's own text validation first, so a future `maxLength`
 * or `required` on the field still applies. A non-string value is refused
 * before the pattern test: an array would otherwise pass on its string
 * coercion and be written to the column as JSON text.
 */
export const validateRepository: TextFieldValidation = (value, options) => {
  const base = validations.text(value, options)
  if (base !== true) return base
  if (value === null || value === undefined || value === '') return true
  if (typeof value !== 'string') {
    return 'Use a single https://github.com/<owner>/<repo> address.'
  }
  return isGitHubRepositoryUrl(value)
    ? true
    : 'Use the repository address in the form https://github.com/owner/repo, with nothing after the name.'
}

/**
 * Portfolio projects shown on /projects, in Corvus and in the bpOS snapshot.
 *
 * @remarks
 * - **Published means Payload's draft status** (#581), as on Posts, Pages and
 *   Certifications: `authenticatedOrPublished` turns it into a `_status`
 *   constraint, so an anonymous read never returns an unpublished project. A
 *   case study can be drafted and reviewed before it goes public, and a
 *   project can be taken down without being deleted. Drafts without autosave,
 *   like Certifications: a project is saved deliberately, and autosave would
 *   make `previousDoc` the latest draft rather than the served row.
 *   `drafts.validate` is on, so a draft cannot hold a repository address
 *   publish would refuse.
 * - **Corvus follows publish state.** `refreshCorvusEmbeddings` embeds a
 *   project when it is published and deletes its rows when it is unpublished,
 *   the way it treats Posts and Pages.
 * - The purge hooks run on every save, publish and unpublish included, and
 *   purge the `projects` tag, `/projects` and the project's own
 *   `/projects/<slug>` (#582), the old path too after a rename.
 * - **The slug is unique and required** (#581, #582): `/projects/<slug>` and
 *   bpOS's canonical link resolve a project by it, so two projects may not
 *   share one and none may lack one. The migration that added the unique
 *   constraint refuses to run over duplicate slugs rather than rewrite one.
 * - **The slug is routed** (#582): `projects` is in `SLUG_ROUTED_COLLECTIONS`,
 *   so `enforceSlugFreeze` keeps a published project's slug unless the editor
 *   unlocks it, and a published rename leaves a redirect from the old
 *   `/projects/<slug>` (`capturePublishedSlug` → `createPathRedirect`). That
 *   holds through an unpublish and republish under a new slug too:
 *   `lastPublishedSlug` remembers the slug the project was last served at.
 *   `/projects/<slug>` renders only a project with a case study; a project
 *   without one still gets the freeze and the redirect, so a link made
 *   before a case study is added keeps working after.
 */
export const Projects: CollectionConfig = {
  slug: 'projects',
  access: {
    create: authenticated,
    delete: authenticated,
    read: authenticatedOrPublished,
    update: authenticated,
  },
  admin: {
    defaultColumns: ['title', 'year', 'featured'],
    useAsTitle: 'title',
  },
  fields: [
    {
      name: 'title',
      type: 'text',
      required: true,
    },
    {
      name: 'description',
      type: 'textarea',
    },
    {
      name: 'link',
      type: 'text',
      admin: {
        description:
          'The live site or primary URL. Put a GitHub repository in Repository.',
      },
    },
    {
      name: 'repository',
      type: 'text',
      validate: validateRepository,
      hooks: {
        beforeValidate: [emptyRepositoryToNull],
      },
      admin: {
        description:
          'The GitHub repository, as https://github.com/owner/repo. Optional.',
      },
    },
    {
      name: 'linkLabel',
      type: 'text',
      admin: {
        description: 'Display label for the link (defaults to the hostname).',
      },
    },
    {
      name: 'logo',
      type: 'upload',
      relationTo: 'media',
    },
    {
      name: 'coverImage',
      type: 'upload',
      relationTo: 'media',
      admin: {
        description:
          'A wide image for the case study. The logo stays the mark. Optional.',
      },
    },
    {
      name: 'caseStudy',
      type: 'richText',
      hooks: {
        beforeValidate: [emptyCaseStudyToNull],
      },
      admin: {
        description:
          'The long-form case study. Leave empty for a project without one.',
      },
    },
    {
      name: 'tech',
      type: 'relationship',
      hasMany: true,
      relationTo: 'tech-stack',
    },
    {
      name: 'featured',
      type: 'checkbox',
      admin: {
        position: 'sidebar',
      },
      defaultValue: false,
    },
    {
      name: 'year',
      type: 'number',
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'sortOrder',
      type: 'number',
      admin: {
        description: 'Lower numbers sort first on /projects.',
        position: 'sidebar',
      },
    },
    ...slugField('title', {
      slugOverrides: {
        required: true,
        unique: true,
        admin: {
          description:
            'The project’s address: /projects/<slug> on this site, and bpOS’s link to it. Derived from the title until the project is published, then fixed unless you unlock it. One project per slug.',
        },
      },
    }),
    lastPublishedSlugField,
  ],
  hooks: {
    // `capturePublishedSlug` reads the stored `lastPublishedSlug` before
    // `trackLastPublishedSlug` sets this write's.
    beforeChange: [
      refuseDraftWithoutTransaction,
      capturePublishedSlug,
      trackLastPublishedSlug,
      captureServedForBpos,
    ],
    afterChange: [
      revalidateCollectionTag('projects', ['/projects']),
      revalidateProjectPath,
      createPathRedirect,
      refreshCorvusEmbeddings('projects'),
      queueBposDeployOnChange,
    ],
    beforeDelete: [captureServedBeforeDelete],
    afterDelete: [
      revalidateCollectionTagDelete('projects', ['/projects']),
      revalidateProjectPathDelete,
      deleteCorvusEmbeddings('projects'),
      queueBposDeployOnDelete,
    ],
  },
  versions: {
    drafts: {
      validate: true,
    },
  },
  defaultSort: 'sortOrder',
}
