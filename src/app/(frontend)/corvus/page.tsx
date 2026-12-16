import { type Metadata } from 'next'
import { Suspense } from 'react'
import { CmsPageBlocks } from '@/components/cms/CmsPageBlocks'

import { Container } from '@/components/Container'
import CorvusChat from '@/components/CorvusChat'
import { buildPageMetadata } from '@/lib/cms/pageMetadata'
import { getCmsPageByPath } from '@/lib/cms/pagesRepo'
import { getCmsSiteSettings } from '@/lib/cms/siteSettingsRepo'
import { CORVUS_ICONS } from '@/lib/seo/icons'

const defaultCorvusMeta: Metadata = {
  title: 'Corvus',
  description:
    'Ask Corvus about Brandon Perfetti’s engineering work, career and published writing, including how he directs and verifies AI-assisted development.',
}

/**
 * `/corvus` metadata: the shared page composer, plus Corvus's own tab and
 * apple-touch icons (#574). Setting `icons` here replaces the root layout's
 * whole set, so this route carries no site favicon; every other route keeps it.
 */
export async function generateMetadata(): Promise<Metadata> {
  const settings = await getCmsSiteSettings()
  const page = await getCmsPageByPath('/corvus')

  return {
    ...buildPageMetadata({
      page,
      settings,
      fallbackTitle: String(defaultCorvusMeta.title),
      fallbackDescription: String(defaultCorvusMeta.description),
      path: '/corvus',
    }),
    icons: CORVUS_ICONS,
  }
}

/**
 * Placeholder matching CorvusChat's fixed-height frame while the client chat
 * streams in (#76 B3 Suspense isolation). Motion is gated on `motion-safe` to
 * honor `prefers-reduced-motion`.
 */
function CorvusChatSkeleton() {
  return (
    <div
      className="h-full w-full rounded-3xl border border-zinc-200/60 bg-zinc-100/40 motion-safe:animate-pulse dark:border-zinc-700/40 dark:bg-zinc-800/30"
      aria-hidden="true"
    />
  )
}

export default async function CorvusPage() {
  const page = await getCmsPageByPath('/corvus')
  const headingText = page?.title || 'Corvus'
  const subtitleText = page?.subtitle || undefined

  return (
    <Container className="py-0">
      {/* CorvusChat now owns the whole identity band — a compact in-card
          agent header (raven avatar, name, subtitle, status dot), not the
          separate hero-style header + constellation backdrop this page used
          to render (Brandon: "went overboard"). This wrapper just supplies
          the atlas palette/fonts and the fixed-height flex frame so the chat
          fills the space and the composer stays pinned at the bottom. No
          background of its own — the chat card sits directly on the site
          page (zinc-50 / black), so there's no darker band behind it. No
          horizontal padding of its own: the surrounding Container already
          aligns content with the rest of the site, so an extra inset here only
          pushed the chat in past every other page's content (Brandon).
          The height gives up the space the consent notice reserves
          (`consent-inset.ts`), so the composer lands above the notice instead
          of behind it (#492). It stops at 16rem, or at the full frame if that
          is shorter: below that the composer itself would be clipped, and
          focusing it scrolls it clear instead. The frame scrolls rather than
          clips, because a long draft grows the composer past the floor and
          Send must stay reachable by touch. With no notice the inset is
          unset and the height is the plain full frame. */}
      <div className="corvus-surface flex h-[max(min(16rem,100dvh-5.75rem),100dvh-5.75rem-var(--bp-consent-banner-inset,0px))] min-h-0 flex-col overflow-x-hidden overflow-y-auto rounded-3xl pt-8 pb-2 sm:h-[max(min(16rem,100dvh-6.25rem),100dvh-6.25rem-var(--bp-consent-banner-inset,0px))] sm:pt-10 sm:pb-3">
        <div className="min-h-0 flex-1">
          {/* #76 B3: CorvusChat's `useChat` reads Math.random() (a client
              unstable value) which blocks prerender. Suspense-isolate it so the
              indexed page shell (title/subtitle + CmsPageBlocks) prerenders and
              the chat streams — the route reaches ◐ partial. */}
          <Suspense fallback={<CorvusChatSkeleton />}>
            <CorvusChat title={headingText} subtitle={subtitleText} />
          </Suspense>
        </div>
      </div>
      <CmsPageBlocks slug="corvus" />
    </Container>
  )
}
