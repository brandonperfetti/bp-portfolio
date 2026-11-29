import type { GlobalConfig } from 'payload'

import { anyone } from '@/access/anyone'
import { ownerOnly } from '@/access/roles'
import { revalidateGlobal } from '@/hooks/revalidateGlobal'

/** Header + primary navigation (v3 nav ported; Corvus sits after Tech). */
export const Navigation: GlobalConfig = {
  slug: 'navigation',
  access: {
    read: anyone,
    update: ownerOnly,
  },
  fields: [
    {
      name: 'headerLinks',
      type: 'array',
      fields: [
        { name: 'label', type: 'text', required: true },
        { name: 'href', type: 'text', required: true },
      ],
    },
  ],
  hooks: {
    afterChange: [revalidateGlobal('navigation')],
  },
}
