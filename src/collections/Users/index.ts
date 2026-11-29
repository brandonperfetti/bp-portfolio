import type { CollectionConfig } from 'payload'

import { guardsInstalled } from '@/access/guards'
import { isOwner, ownerOnly, ownerOnlyField } from '@/access/roles'
import { releaseRequestTransaction } from '@/hooks/releaseRequestTransaction'

import { changeOthersRole, manageAccounts } from './access'
import {
  defaultRole,
  refuseNonOwnerPasswordReset,
  refuseUnguardedLogin,
  refuseUnguardedRead,
  rememberUpdatedAccount,
} from './hooks/roles'

/**
 * Payload CMS accounts. Auth-enabled collection guarding `/admin`.
 *
 * @remarks Distinct from end-user (Clerk) identity — Clerk users never get
 * Payload accounts. Keep this collection minimal.
 *
 * `role` decides everything an account may do (#489): an `owner` has the whole
 * CMS; an `agent` writes drafts and uploads, over REST, GraphQL and MCP, and
 * never enters `/admin`. An account with no role has no access at all. The
 * rules live in `src/access/`; what an agent can and cannot do is described in
 * `docs/CONTENT_WORKFLOW.md`.
 */
export const Users: CollectionConfig = {
  slug: 'users',
  access: {
    // Owner only, and load-bearing beyond the screens: Payload's server
    // functions check it before they act with access overridden, scheduled
    // publishing included (`@payloadcms/ui` `schedulePublishHandler`). A
    // schedule made without the guards would not wait for an agent's save.
    admin: ({ req: { payload, user } }) =>
      isOwner(user) && guardsInstalled(payload),
    create: ownerOnly,
    delete: manageAccounts,
    // No account but an owner reads one, its own included: an agent gets 403
    // from `GET /api/users/me`.
    read: ownerOnly,
    unlock: manageAccounts,
    update: manageAccounts,
  },
  admin: {
    defaultColumns: ['name', 'email', 'role'],
    useAsTitle: 'name',
  },
  auth: true,
  fields: [
    {
      name: 'name',
      type: 'text',
    },
    {
      name: 'role',
      type: 'select',
      access: {
        create: ownerOnlyField,
        // Login and refresh answer with the account's own row whatever the
        // collection's `read` says; this keeps the role out of an agent's.
        read: ownerOnlyField,
        update: changeOthersRole,
      },
      admin: {
        description:
          'Owner: the whole CMS. Agent: drafts and its own uploads only, never publishing, and no admin panel. Empty means no access.',
      },
      options: [
        { label: 'Owner', value: 'owner' },
        { label: 'Agent (drafts only)', value: 'agent' },
      ],
    },
  ],
  hooks: {
    beforeChange: [defaultRole, rememberUpdatedAccount],
    beforeLogin: [refuseUnguardedLogin],
    beforeOperation: [refuseNonOwnerPasswordReset, releaseRequestTransaction],
    beforeRead: [refuseUnguardedRead],
  },
  timestamps: true,
}
