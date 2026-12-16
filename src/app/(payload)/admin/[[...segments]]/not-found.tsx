/* THIS FILE WAS GENERATED AUTOMATICALLY BY PAYLOAD. */
/* DO NOT MODIFY IT BECAUSE IT COULD BE REWRITTEN AT ANY TIME. */
import type { Metadata } from 'next'

import config from '@payload-config'
import { NotFoundPage, generatePageMetadata } from '@payloadcms/next/views'
import { withSiteFavicon } from '@/lib/seo/icons'

import { importMap } from '../importMap'

type Args = {
  params: Promise<{
    segments: string[]
  }>
  searchParams: Promise<{
    [key: string]: string | string[]
  }>
}

/**
 * Payload's admin metadata, with the site `favicon.ico` put back ahead of
 * Payload's own favicons (#574): the admin has its own root layout, and the
 * ICO left Next's `app/favicon.ico` file convention for `public/`. If Payload
 * re-scaffolds this file, `page.test.ts` beside it fails until the wrapper is
 * restored.
 */
export const generateMetadata = async ({
  params,
  searchParams,
}: Args): Promise<Metadata> =>
  withSiteFavicon(await generatePageMetadata({ config, params, searchParams }))

const NotFound = ({ params, searchParams }: Args) =>
  NotFoundPage({ config, params, searchParams, importMap })

export default NotFound
