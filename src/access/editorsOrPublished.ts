import type { Access } from 'payload'

import { isAgent, isOwner } from './roles'

const published = { _status: { equals: 'published' } } as const

/**
 * Collection `read` access for draft-enabled content whose drafts agents may
 * read (Posts): owners and agents see everything; everyone else gets only
 * published docs, expressed as a `_status` query constraint so drafts never
 * leave the API.
 *
 * @remarks This is the draft/published gate only. The gated-body
 * restriction on Posts is layered on top via field-level access on
 * `Posts.content` plus the server-side `canAccess` check.
 */
export const editorsOrPublished: Access = ({ req: { user } }) =>
  isOwner(user) || isAgent(user) ? true : published

/**
 * Collection `read` access for draft-enabled content only owners work on
 * (Pages): an agent reads what a visitor reads.
 */
export const ownerOrPublished: Access = ({ req: { user } }) =>
  isOwner(user) ? true : published
