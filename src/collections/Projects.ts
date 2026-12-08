import type { CollectionConfig, TextFieldValidation } from 'payload'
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
 * or fragment. The owner follows GitHub's account-name rule (letters, digits
 * and single inner hyphens, at most 39 characters); the repository name is
 * letters, digits, `.`, `_` and `-`, and never `.` or `..`.
 */
const GITHUB_REPOSITORY_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/([A-Za-z0-9._-]{1,100})$/

/**
 * Whether a value names exactly one GitHub repository.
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
