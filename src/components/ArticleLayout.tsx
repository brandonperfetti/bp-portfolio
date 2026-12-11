'use client'

import { useContext, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import Image from 'next/image'

import { AppContext } from '@/app/(frontend)/providers'
import { Container } from '@/components/Container'
import { AnimatedHeadline } from '@/components/motion/AnimatedHeadline'
import { ScrollReveal } from '@/components/motion/ScrollReveal'
import { REVEAL_ARTICLE } from '@/lib/motion/timing'
import { Prose } from '@/components/Prose'
import { formatDate } from '@/lib/formatDate'
import { getOptimizedImageUrl } from '@/lib/image-utils'

/**
 * Minimal article shape the layout needs — deliberately narrower than the
 * CMS types so any article source (Payload post, static page) can feed it.
 */
export interface ArticleLayoutArticle {
  title: string
  /**
   * The publication date shown above the title. A project's case study
   * (#582) has none, and renders without the line.
   */
  date?: string
  image?: string
  /** The hero image's alt text; the title when unset. */
  imageAlt?: string
}

function ArrowLeftIcon(props: React.ComponentPropsWithoutRef<'svg'>) {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true" {...props}>
      <path
        d="M7.25 11.25 3.75 8m0 0 3.5-3.25M3.75 8h8.5"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * Shared chrome for every `/articles/[slug]` page: back button, date,
 * animated headline, hero image, and Prose-wrapped body — so article pages
 * only supply content, never layout.
 *
 * @remarks The back button renders only when `previousPathname` exists in
 * `AppContext`, i.e. in-app navigation — `router.back()` on a direct load
 * would exit the site. The hero image stays hidden until load (or error,
 * as a fallback) so the reveal never flashes a half-loaded image.
 *
 * @remarks (#92) The hero renders `priority`, which makes Next emit a
 * `<link rel="preload">` for it — the browser can start, and finish,
 * fetching/decoding the image before hydration attaches the `onLoad`
 * handler. When that happens the native `load` event has already fired
 * and won't fire again, so `onLoad` never runs and the hero would stay
 * `opacity-0` forever. `HTMLImageElement.complete` stays readable after
 * the fact (unlike the one-shot `load` event), so the effect below checks
 * it on mount/src-change as a fallback for the missed event.
 */
export function ArticleLayout({
  article,
  children,
}: {
  article: ArticleLayoutArticle
  children: React.ReactNode
}) {
  const router = useRouter()
  const { previousPathname } = useContext(AppContext)
  const [isHeroImageLoaded, setIsHeroImageLoaded] = useState(false)
  const heroImageRef = useRef<HTMLImageElement>(null)

  // Reset image reveal choreography when navigating between article heroes,
  // then immediately recover the case where the browser already finished
  // loading the (possibly cached/preloaded) image before this effect ran —
  // see the `#92` remark above `ArticleLayout` for why `onLoad` alone can't
  // be trusted here.
  useEffect(() => {
    setIsHeroImageLoaded(false)

    if (heroImageRef.current?.complete) {
      setIsHeroImageLoaded(true)
    }
  }, [article.image])

  return (
    <Container className="mt-16 lg:mt-32">
      <div className="xl:relative">
        <div className="mx-auto max-w-2xl">
          {previousPathname && (
            <button
              type="button"
              onClick={() => router.back()}
              aria-label="Back"
              className="group mb-8 flex h-10 w-10 items-center justify-center rounded-full bg-white shadow-md ring-1 shadow-zinc-800/5 ring-zinc-900/5 transition lg:absolute lg:-left-5 lg:-mt-2 lg:mb-0 xl:-top-1.5 xl:left-0 xl:mt-0 dark:border dark:border-zinc-700/50 dark:bg-zinc-800 dark:ring-0 dark:ring-white/10 dark:hover:border-zinc-700 dark:hover:ring-white/20"
            >
              <ArrowLeftIcon className="h-4 w-4 stroke-zinc-500 transition group-hover:stroke-zinc-700 dark:stroke-zinc-500 dark:group-hover:stroke-zinc-400" />
            </button>
          )}
          <article>
            <header className="flex flex-col">
              {article.date ? (
                <time
                  dateTime={article.date}
                  className="order-first flex items-center text-base text-zinc-400 dark:text-zinc-500"
                >
                  <span className="h-4 w-0.5 rounded-full bg-zinc-200 dark:bg-zinc-500" />
                  <span className="ml-3">{formatDate(article.date)}</span>
                </time>
              ) : null}
              <AnimatedHeadline
                text={article.title}
                variant="line"
                className="mt-6 text-4xl font-bold tracking-tight text-zinc-800 sm:text-5xl dark:text-zinc-100"
              />
              {article.image ? (
                <ScrollReveal {...REVEAL_ARTICLE}>
                  <div className="mt-8 overflow-hidden rounded-2xl bg-zinc-100 dark:bg-zinc-800">
                    <Image
                      ref={heroImageRef}
                      src={getOptimizedImageUrl(article.image, {
                        width: 1600,
                        height: 900,
                        crop: 'fill',
                      })}
                      alt={article.imageAlt ?? article.title}
                      width={1600}
                      height={900}
                      sizes="(min-width: 1280px) 42rem, (min-width: 1024px) 42rem, 100vw"
                      priority
                      onLoad={() => setIsHeroImageLoaded(true)}
                      // Fallback: if image load fails, avoid leaving the hero permanently hidden.
                      onError={() => setIsHeroImageLoaded(true)}
                      className={`aspect-[16/9] w-full object-cover transition-[opacity,transform] duration-700 ease-out motion-reduce:transform-none motion-reduce:transition-none ${
                        isHeroImageLoaded
                          ? 'scale-100 opacity-100'
                          : 'scale-[1.02] opacity-0'
                      }`}
                    />
                  </div>
                </ScrollReveal>
              ) : null}
            </header>
            <Prose className="mt-8" data-mdx-content>
              {children}
            </Prose>
          </article>
        </div>
      </div>
    </Container>
  )
}
