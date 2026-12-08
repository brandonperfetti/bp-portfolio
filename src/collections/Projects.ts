import type { CollectionConfig, FieldHook, TextFieldValidation } from 'payload'
import { validations } from 'payload'

import { anyone } from '@/access/anyone'
import { authenticated } from '@/access/authenticated'
import { slugField } from '@/fields/slug'
import {
  revalidateCollectionTag,
  revalidateCollectionTagDelete,
} from '@/hooks/revalidateCollection'
import {
  deleteCorvusEmbeddings,
  refreshCorvusEmbeddings,
} from '@/hooks/corvusEmbeddings'

/**
 * A GitHub repository address: `https://github.com/<owner>/<repo>`, exactly.
 *
 * @remarks bpOS joins a project to its GitHub data by this owner and
 * repository pair (#567), so the stored text must name one repository and
 * nothing else: no `www.`, no `http:`, no trailing slash, `.git`, path, query
 * or fragment. The owner is letters, digits and hyphens, at most 39
 * characters, starting with a letter or digit. That is looser than GitHub's
 * signup rule on purpose: older accounts such as `Test-` end in a hyphen or
 * hold two in a row, and their repositories are real. The repository name is
 * letters, digits, `.`, `_` and `-`, and never `.` or `..`.
 */
const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/

/**
 * GitHub's own top-level routes that take a second path segment, so that
 * `https://github.com/<route>/<name>` has the repository shape but is a
 * GitHub page (`/topics/react`, `/orgs/acme`, `/sponsors/someone`).
 *
 * @remarks No account can be named any of these, so refusing them never
 * refuses a real repository. The list is not exhaustive: a typo or a deleted
 * repository is just as well-formed and still fails bpOS's join, which reads
 * a missing repository as no GitHub data.
 */
const GITHUB_RESERVED_ROUTES = new Set([
  'about',
  'account',
  'apps',
  'blog',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'dashboard',
  'enterprise',
  'enterprises',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'pricing',
  'pulls',
  'readme',
  'resources',
  'search',
  'security',
  'settings',
  'site',
  'solutions',
  'sponsors',
  'stars',
  'team',
  'teams',
  'topics',
  'trending',
  'users',
  'watching',
])

/**
 * Whether a value names exactly one GitHub repository.
 *
 * @param value - The stored text.
 * @returns `true` for `https://github.com/<owner>/<repo>`.
 */
export const isGitHubRepositoryUrl = (value: string): boolean => {
  const match = GITHUB_REPOSITORY_URL.exec(value)
  if (!match) return false
  const [, owner, repo] = match
  return (
    !GITHUB_RESERVED_ROUTES.has(owner.toLowerCase()) &&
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

/** Portfolio projects shown on /projects. */
export const Projects: CollectionConfig = {
  slug: 'projects',
  access: {
    create: authenticated,
    delete: authenticated,
    read: anyone,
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
    ...slugField(),
  ],
  hooks: {
    afterChange: [
      revalidateCollectionTag('projects', ['/projects']),
      refreshCorvusEmbeddings('projects'),
    ],
    afterDelete: [
      revalidateCollectionTagDelete('projects', ['/projects']),
      deleteCorvusEmbeddings('projects'),
    ],
  },
  defaultSort: 'sortOrder',
}
