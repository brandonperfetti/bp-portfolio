/**
 * Site-content fixtures for the Corvus evals (#82).
 *
 * SOURCE: https://brandonperfetti.com — the PUBLIC, anonymous surface only.
 * CAPTURED: 2026-08-28. Endpoints, all served without authentication:
 *   - https://brandonperfetti.com/api/work-history?limit=200&depth=0
 *   - https://brandonperfetti.com/api/projects?limit=200&depth=0
 *   - https://brandonperfetti.com/api/tech-stack?limit=200&depth=0
 *   - https://brandonperfetti.com/api/uses?limit=200&depth=0
 *   - https://brandonperfetti.com/api/posts?limit=5&sort=-publishedAt&depth=0
 *   - https://brandonperfetti.com/api/pages?limit=200&depth=0 (the one Page
 *     below, captured 2026-11-25 for #208)
 * Corroborated against https://brandonperfetti.com/sitemap.xml (article slugs),
 * https://brandonperfetti.com/api/search (article titles + publish dates) and the
 * server-rendered homepage (work history). Full capture record, including the
 * transport caveat, lives in the batch evidence.
 *
 * @remarks These are **documents**, not chunks, and that is the point. The
 * eval retriever runs them through the REAL `chunkDocument`, so the fixture
 * corpus is byte-for-byte what the production pipeline would index for the
 * same records — a fixture written as pre-chunked text could drift from the
 * chunker without anything noticing.
 *
 * Three limits are deliberate and worth knowing before adding to this file:
 *
 * 1. **Metadata only, no article bodies.** The post fixtures carry no
 *    `content`, so `chunkPost` produces its documented one-chunk
 *    `"<title> — <excerpt>"` form. Titles, slugs, publish dates and the CMS
 *    `excerpt` field are all the site already renders on `/articles`; bodies
 *    would bloat the fixture and add nothing the seeded questions ask about.
 * 2. **Public by construction.** Every value here is returned by an anonymous
 *    request to the public REST API. This repo is public; nothing that is not
 *    already published may be added.
 * 3. **`id` provenance is mixed.** Post ids are the real published ids the API
 *    returned. The four flat collections' ids are FIXTURE-LOCAL — the
 *    projection used did not expose them — and are only ever used as a chunk
 *    key, never asserted as a site fact.
 *
 * This is a snapshot of live content and will drift as the site changes.
 * `docs/AI.md` carries the staleness note (Batch 6).
 */
import type { CorvusCollectionSlug } from '../../src/lib/ai/chunking'

/** ISO date this fixture corpus was captured from the live site. */
export const FIXTURE_CAPTURED_AT = '2026-08-28'

/** One captured document, in the shape the chunkers accept. */
export interface SiteFixtureDoc {
  collection: CorvusCollectionSlug
  doc: Record<string, unknown>
}

/**
 * Work-history records — `/api/work-history`, corroborated by the homepage.
 *
 * @remarks The homepage renders the same four rows with the same companies,
 * titles and start years, which is why work history is the block the evals
 * lean on hardest for `expected` values.
 */
const WORK_HISTORY: SiteFixtureDoc[] = [
  {
    collection: 'work-history',
    doc: {
      id: 1,
      company: 'Northwind',
      title: 'Senior Frontend Engineer',
      startDate: '2024-09-02T12:00:00.000Z',
      endDate: null,
      current: true,
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 2,
      company: 'Freelance',
      title: 'Software Engineer',
      startDate: '2023-07-01T12:00:00.000Z',
      endDate: '2024-09-01T12:00:00.000Z',
      current: false,
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 3,
      company: 'Lone Wolf Technologies',
      title: 'Software Engineer · Technical PM',
      startDate: '2020-12-01T12:00:00.000Z',
      endDate: '2023-07-31T12:00:00.000Z',
      current: false,
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 4,
      company: 'W+R Studios',
      title: 'Senior Data Integrations Engineer',
      startDate: '2012-07-01T12:00:00.000Z',
      endDate: '2020-12-31T12:00:00.000Z',
      current: false,
    },
  },
]

/**
 * Project records — `/api/projects`, corroborated by `/projects`.
 *
 * @remarks `_status: 'published'` since #581 gave Projects drafts: it is what
 * `isEmbeddable` gates on, and all seven are live on `/projects`.
 */
const PROJECTS: SiteFixtureDoc[] = [
  {
    collection: 'projects',
    doc: {
      id: 11,
      _status: 'published',
      title: "Brandon Perfetti's Portfolio",
      description: 'Source code for my personal site and content platform.',
      link: 'https://github.com/brandonperfetti/bp-portfolio',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 12,
      _status: 'published',
      title: 'Top Timelines',
      description: 'Event timelines made simple for teams and organizations.',
      link: 'https://toptimelines.com/',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 13,
      _status: 'published',
      title: 'macOS Portfolio',
      description:
        'Interactive macOS-inspired portfolio experience built with React, TypeScript, GSAP, Zustand, and Tailwind CSS.',
      link: 'https://macos.brandonperfetti.com/',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 14,
      _status: 'published',
      title: 'Sans Faux Studios',
      description: 'A web studio focused on modern product websites and apps.',
      link: 'https://sansfaux.com/',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 15,
      _status: 'published',
      title: 'Dev Flow',
      description: 'A Stack Overflow style question-and-answer platform.',
      link: 'https://devflow-coral2.vercel.app/',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 16,
      _status: 'published',
      title: 'Filmpire',
      description: 'A media experience for exploring and tracking movies.',
      link: 'https://filmpire-beta.vercel.app/',
    },
  },
  {
    collection: 'projects',
    doc: {
      id: 17,
      _status: 'published',
      title: 'EMP Consultants',
      description: 'A modernized web presence for a forensic engineering firm.',
      link: 'https://empconsultants.com/',
    },
  },
]

/**
 * Tech-stack records — `/api/tech-stack`.
 *
 * @remarks A 10-entry subset of the 50 the endpoint returns: every entry that
 * carries a `proficiency` label, because those are the only tech-stack facts
 * the evals assert. `/tech` itself renders client-side and returned no entries
 * to a server-side fetch, exactly as the batch handoff predicted — the REST
 * endpoint is the server-rendered substitute.
 *
 * These rows are ALSO the source of the daily-driver summary chunk (#165):
 * `summaryFixtureChunks()` in `./retriever.ts` composes it from exactly this
 * array through the real `chunkTechStackSummary`, so a block that opts in sees
 * byte-for-byte what `techStackSummarySync.ts` would write for these rows. Six
 * of the ten carry `daily`, against fourteen on production as of 2026-09-09 —
 * so the summary composed here is SHORTER than the live one, and any count
 * read off it is a count of this fixture, not of the site.
 */
const TECH_STACK: SiteFixtureDoc[] = [
  {
    collection: 'tech-stack',
    doc: {
      id: 21,
      name: 'TypeScript',
      category: 'frontend',
      proficiency: 'daily',
      url: 'https://www.typescriptlang.org/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 22,
      name: 'React',
      category: 'frontend',
      proficiency: 'daily',
      url: 'https://react.dev/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 23,
      name: 'Next.js',
      category: 'framework',
      proficiency: 'daily',
      url: 'https://nextjs.org/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 24,
      name: 'Tailwind CSS',
      category: 'frontend',
      proficiency: 'daily',
      url: 'https://tailwindcss.com/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 25,
      name: 'GraphQL',
      category: 'data',
      proficiency: 'daily',
      url: 'https://graphql.org/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 26,
      name: 'AI SDK',
      category: 'ai',
      proficiency: 'daily',
      url: 'https://ai-sdk.dev/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 27,
      name: 'Vitest',
      category: 'testing',
      proficiency: 'proficient',
      url: 'https://vitest.dev/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 28,
      name: 'PostgreSQL',
      category: 'data',
      proficiency: 'proficient',
      url: 'https://www.postgresql.org/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 29,
      name: 'Prisma',
      category: 'data',
      proficiency: 'proficient',
      url: 'https://www.prisma.io/',
    },
  },
  {
    collection: 'tech-stack',
    doc: {
      id: 30,
      name: 'SQLite',
      category: 'data',
      proficiency: 'proficient',
      url: 'https://www.sqlite.org/',
    },
  },
]

/** Uses records — `/api/uses`, corroborated by the server-rendered `/uses`. */
const USES: SiteFixtureDoc[] = [
  {
    collection: 'uses',
    doc: {
      id: 41,
      title: '14-inch MacBook Pro, Apple M2 Pro, 16GB RAM (2023)',
      category: 'workstation',
      description:
        'Strong performance for daily development, project management, and content work.',
    },
  },
  {
    collection: 'uses',
    doc: {
      id: 42,
      title: 'Dual 27-inch LG UltraFine UHD 4K HDR monitors',
      category: 'workstation',
      description:
        'When attention to detail pays the bills, multiple 4K screens are always preferred.',
    },
  },
  {
    collection: 'uses',
    doc: {
      id: 43,
      title: 'Apple Magic Keyboard',
      category: 'workstation',
      description: "A dependable, low-friction setup I've used for years.",
    },
  },
  {
    collection: 'uses',
    doc: {
      id: 44,
      title: 'Visual Studio Code',
      category: 'development',
      description:
        'The extension ecosystem and speed make VS Code my daily driver for most engineering work.',
    },
  },
  {
    collection: 'uses',
    doc: {
      id: 45,
      title: 'GitKraken',
      category: 'development',
      description:
        'Helpful when I need high-level context across many repositories and branching workflows.',
    },
  },
  {
    collection: 'uses',
    doc: {
      id: 46,
      title: 'Figma',
      category: 'design',
      description:
        'Started as a design tool and became a collaborative workspace for planning and iteration.',
    },
  },
]

/**
 * Post records — `/api/posts`, the five most recently published.
 *
 * @remarks `_status: 'published'` is what `isEmbeddable` gates on and is a
 * statement of fact about these documents: all five are live on
 * `/articles/<slug>` and appear in `sitemap.xml`. `access.visibility` is
 * `'public'` on every one because a probe of
 * `?where[access.visibility][equals]=gated` returned `totalDocs: 0` — there is
 * no gated post in production today, which is why the gating assertions live
 * in the pg-backed tier against clearly synthetic records instead.
 */
const POSTS: SiteFixtureDoc[] = [
  {
    collection: 'posts',
    doc: {
      id: 55,
      title: 'Your Runbook Is Rotting. Teach It to an Agent Instead.',
      slug: 'runbooks-to-agent-skills',
      publishedAt: '2026-08-18T12:00:00.000Z',
      _status: 'published',
      access: { visibility: 'public' },
      excerpt:
        'A real Next.js modernization produced a playbook — and instead of letting it rot in a wiki, I turned it into a tested AI agent skill.',
    },
  },
  {
    collection: 'posts',
    doc: {
      id: 54,
      title:
        'The Cheapest Database Migration Is the One You Do Before Production Exists',
      slug: 'from-neon-to-supabase',
      publishedAt: '2026-08-14T12:00:00.000Z',
      _status: 'published',
      access: { visibility: 'public' },
      excerpt:
        "I moved my portfolio's Postgres from Neon to Supabase in one evening — and the real reason it was easy is timing.",
    },
  },
  {
    collection: 'posts',
    doc: {
      id: 53,
      title: 'I Was Paying $20 a Month to Email Myself',
      slug: 'from-sendgrid-to-resend',
      publishedAt: '2026-08-11T12:00:00.000Z',
      _status: 'published',
      access: { visibility: 'public' },
      excerpt:
        'A $19.95/month plan whose only job was delivering my own contact form — until a paywall forced the audit.',
    },
  },
  {
    collection: 'posts',
    doc: {
      id: 52,
      title:
        "The Stack I'll Reuse: My 2026 Next.js Foundation, and the Rules That Keep It Current",
      slug: 'the-nextjs-stack-i-reuse',
      publishedAt: '2026-08-10T12:00:00.000Z',
      _status: 'published',
      access: { visibility: 'public' },
      excerpt:
        'The production-proven stack from my portfolio rebuild — Next.js 16, Payload, Tailwind v4, Clerk, the AI SDK, and a real testing spine',
    },
  },
  {
    collection: 'posts',
    doc: {
      id: 51,
      title:
        "From Notion to Payload: Why I Rebuilt My Portfolio's Content Engine",
      slug: 'from-notion-to-payload',
      publishedAt: '2026-08-10T12:00:00.000Z',
      _status: 'published',
      access: { visibility: 'public' },
      excerpt:
        'A field report from replacing a five-system Notion content pipeline with Payload embedded in Next.js',
    },
  },
]

/** One Lexical paragraph or heading, as the Page's `prose` block stores it. */
const lexicalNode = (type: 'heading' | 'paragraph', text: string) => ({
  type,
  ...(type === 'heading' ? { tag: 'h3' } : {}),
  children: [{ type: 'text', text }],
})

/**
 * Page records — `/api/pages`, captured 2026-11-25 for #208.
 *
 * @remarks One role Page, trimmed to its lead and its first two prose
 * sections, verbatim. It is here so the evals see what #208 changed: the
 * narrative on `/work/northwind` (the Strapi CMS behind each tenant, the
 * GraphQL layer) is in no other fixture, so the case that asks for it can
 * only pass through `chunkPage`. The `workHistoryCard` block is kept so the
 * fixture also exercises the skip of a block that renders another collection.
 */
const PAGES: SiteFixtureDoc[] = [
  {
    collection: 'pages',
    doc: {
      id: 19,
      title: 'Northwind',
      subtitle: 'Senior Frontend Engineer, 2024 – present.',
      slug: 'northwind',
      path: 'work/northwind',
      publishedAt: '2026-09-06T22:41:46.916Z',
      _status: 'published',
      layout: [
        {
          blockType: 'lead',
          text: "I lead frontend engineering for Northwind's multi-tenant real-estate platform — Next.js and TypeScript sites for brokerages across North America, built on a shared component architecture I own.",
        },
        { blockType: 'workHistoryCard', entry: 1 },
        {
          blockType: 'prose',
          content: {
            root: {
              children: [
                lexicalNode('heading', 'The platform problem'),
                lexicalNode(
                  'paragraph',
                  'One platform, many brokerages: every tenant gets its own Next.js site powered by its own Strapi headless CMS, and all of them consume a shared package I build and maintain — design-system components, listing search and mapping, and edge middleware for bot detection, geo-aware consent, and visitor identity. A GraphQL layer feeds structured CMS content into each app, so the content model and the component architecture have to evolve together.',
                ),
                lexicalNode('heading', 'The role runs well past UI'),
                lexicalNode(
                  'paragraph',
                  'Three fronts get most of my attention. Technical SEO at fleet scale: schema.org structured data, sitemap and canonical correctness, ISR caching strategy, and SSR crawlability guards that catch regressions at build time rather than in search consoles. Privacy and analytics integrity: consent management across opt-in and opt-out markets, consent-gated network blocking, and first-party analytics you can trust — bot filtering, event dedupe, attribution. And test infrastructure: colocated Vitest suites plus a shared Playwright E2E registrar that gives every tenant a fleet-wide spec suite from a single source.',
                ),
              ],
            },
          },
        },
      ],
    },
  },
]

/**
 * Work-history records as production serves them — `/api/work-history`,
 * captured 2026-12-02 for #236; descriptions re-captured 2026-12-19 for #630,
 * after #551 reworded the unsourced outcome figures out of production.
 *
 * @remarks Opt-in, NOT in {@link SITE_FIXTURE_DOCS}. The default corpus keeps
 * the 2026-08-28 capture, which predates the role slugs (#137) and the
 * descriptions, so its rows are cited at `/`; every block that existed before
 * #236 was scored against that and still is. The career block needs what
 * production has: each row cited at its `/work/<slug>` role Page, with the
 * description that carries the words a career question shares with it.
 */
export const CURRENT_WORK_HISTORY_FIXTURE_DOCS: SiteFixtureDoc[] = [
  {
    collection: 'work-history',
    doc: {
      id: 1,
      company: 'Northwind',
      title: 'Senior Frontend Engineer',
      slug: 'northwind',
      startDate: '2024-09-02T12:00:00.000Z',
      endDate: null,
      current: true,
      description:
        "Leads frontend for Northwind's multi-tenant real-estate platform: Next.js and TypeScript sites for brokerages across North America, all consuming a shared component package — design system, listing search and mapping, and edge middleware for bot detection, consent, and visitor identity. Owns fleet-scale technical SEO, consent and analytics integrity, and shared Vitest/Playwright test infrastructure. Joined September 2024 as a Frontend Developer; took the frontend lead in May 2025.",
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 6,
      company: 'Freelance',
      title: 'Software Engineer',
      slug: 'freelance',
      startDate: '2023-07-01T12:00:00.000Z',
      endDate: '2024-09-01T12:00:00.000Z',
      current: false,
      description:
        'Fourteen months independent as sole engineer and client contact. Rebuilt client sites on Next.js, React, and TypeScript, running each engagement end to end — scoping, build, launch, and post-launch support — with API and integration work managed in Agile/Scrum.',
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 2,
      company: 'Lone Wolf Technologies',
      title: 'Software Engineer · Technical PM',
      slug: 'lone-wolf-technologies',
      startDate: '2020-12-01T12:00:00.000Z',
      endDate: '2023-07-31T12:00:00.000Z',
      current: false,
      description:
        'Led the architectural overhaul of MLS data-ingestion tooling in React, TypeScript, and GraphQL to streamline data-source integration. Extended the SAML/JWT SSO architecture across products and MLS partner integrations, and authored administrator and API documentation to support onboarding and self-service.',
    },
  },
  {
    collection: 'work-history',
    doc: {
      id: 3,
      company: 'W+R Studios',
      title: 'Senior Data Integrations Engineer',
      slug: 'wr-studios',
      startDate: '2012-07-01T12:00:00.000Z',
      endDate: '2020-12-31T12:00:00.000Z',
      current: false,
      description:
        'Eight years and four roles, from Manager of Product Support to Senior Data Integrations Engineer. Started in product support, then moved into the data: MLS integrations over RETS and the RESO Web API, SSO across 100+ third-party MLS platforms, and the React/GraphQL ingestion platform administering 250+ feeds and 10M+ records.',
    },
  },
]

/**
 * The `/about` Page — `/api/pages`, captured 2026-12-21 for #636 (first
 * captured 2026-12-02 for #236; the live Page was last updated 2026-12-10).
 *
 * @remarks Opt-in, NOT in {@link SITE_FIXTURE_DOCS}, so every block that
 * existed before #236 retrieves exactly the corpus its recorded score was
 * measured against. The career block indexes it because it is one of the two
 * passages that won the citation on production for broad career questions
 * (2026-12-02): a career question must be able to cite `/about` here before
 * "cite `/work` instead" measures anything.
 *
 * Verbatim and trimmed: the opening heading, the lead and the prose block's
 * first three sections; the closing "Let's compare notes" section and the
 * images and social links are left out. The production Page nests them in a
 * `container` → `column`; they sit at the top level here, which `chunkPage`
 * reads the same way. The "How I Work" link is kept as its text.
 */
export const ABOUT_PAGE_FIXTURE: SiteFixtureDoc = {
  collection: 'pages',
  doc: {
    id: 2,
    title:
      'I build production web platforms with frontend excellence, full-stack depth, and AI-augmented discipline.',
    subtitle: '',
    slug: 'about',
    path: 'about',
    publishedAt: '2026-08-13T13:21:23.888Z',
    _status: 'published',
    layout: [
      {
        blockType: 'prose',
        content: {
          root: {
            children: [
              lexicalNode(
                'heading',
                'An engineer who tames repeated complexity',
              ),
            ],
          },
        },
      },
      {
        blockType: 'lead',
        text: "I'm Brandon Perfetti, a Senior Software Engineer in Orange County, California. I build software, lead technical work, and turn thin briefs into coherent systems. Frontend is my anchor, but the work has taken me through data integrations, platform engineering and building products of my own.",
      },
      {
        blockType: 'prose',
        content: {
          root: {
            children: [
              lexicalNode('heading', 'From integrations to engineering'),
              lexicalNode(
                'paragraph',
                'I started in product support at W+R Studios before moving into data integrations, custom themes and larger integration systems. After W+R became part of Lone Wolf, I combined software engineering with technical product work on the data platform I’d helped build. A stretch of freelance work put me on both sides of the conversation: the person scoping the work with a client and the engineer responsible for delivering it.',
              ),
              lexicalNode(
                'paragraph',
                'Today I lead frontend for a multi-tenant real-estate platform. That background gives me more than one way into a problem: what someone needs from the software, how the data gets there, how the interface behaves, and what it takes to carry the work through.',
              ),
              lexicalNode('heading', 'What keeps me interested'),
              lexicalNode(
                'paragraph',
                'Taming repeated complexity is what drives me. I am drawn to problems where the same difficult decisions keep coming back, and where a better foundation can make the next piece of work easier to reason about.',
              ),
              lexicalNode(
                'paragraph',
                'That shows up in platform work, reusable tools and the products I build under Sans Faux. My skills span frontend development, platform engineering, technical leadership and product building. Those are different parts of the work, not separate identities I need to choose between.',
              ),
              lexicalNode(
                'paragraph',
                'I want to make something useful out of an incomplete starting point. The engineering includes deciding what belongs, what does not, and how the pieces fit—not only implementing the parts that have already been decided.',
              ),
              lexicalNode(
                'paragraph',
                'In the 30-day window from November 5 through December 4, 2026, my Build dashboard showed commits in 26 repositories for my account, as of December 4, 2026. That includes public and private work, with AI agents contributing to delivery; it describes the breadth of the recorded work.',
              ),
              lexicalNode('heading', 'Sans Faux: no faking it'),
              lexicalNode(
                'paragraph',
                'Sans Faux means “without the false.” For me, that is about how I work: no faking it. Show what actually works rather than polishing a status report.',
              ),
              lexicalNode(
                'paragraph',
                'AI is part of my engineering practice, but it is not the whole story of what I bring. My How I Work page gets into the practical details. This is the through-line: I want the work to hold up when someone looks closely.',
              ),
            ],
          },
        },
      },
    ],
  },
}

/** The whole captured corpus, in the order the collections are listed above. */
export const SITE_FIXTURE_DOCS: SiteFixtureDoc[] = [
  ...WORK_HISTORY,
  ...PROJECTS,
  ...TECH_STACK,
  ...USES,
  ...POSTS,
  ...PAGES,
]

/**
 * The corpus the career block retrieves from (#236): the default corpus with
 * its work-history rows swapped for {@link CURRENT_WORK_HISTORY_FIXTURE_DOCS},
 * plus {@link ABOUT_PAGE_FIXTURE}.
 *
 * @remarks Built here, from the same parts, so the block's retriever and its
 * citation allow-list (`fixtureSourceUrls(CAREER_FIXTURE_DOCS)`) cannot be
 * built from two different corpora.
 */
export const CAREER_FIXTURE_DOCS: SiteFixtureDoc[] = [
  ...CURRENT_WORK_HISTORY_FIXTURE_DOCS,
  ...SITE_FIXTURE_DOCS.filter((entry) => entry.collection !== 'work-history'),
  ABOUT_PAGE_FIXTURE,
]

/**
 * The corpus the case-study block retrieves from (#582): the default corpus
 * with the Portfolio project given its production slug and a case study.
 *
 * @remarks **The case-study body is SYNTHETIC.** No production project had a
 * case study when #582 shipped, so there was none to capture. Its two
 * paragraphs state only what this repository already records as true of the
 * site (`AGENTS.md`'s product line and invariants), so an answer built from
 * them is still true of Brandon's portfolio. Replace it with the real case
 * study once one is published. The slug, `bp-portfolio`, is production's.
 *
 * Opt-in, NOT in {@link SITE_FIXTURE_DOCS}, so every other block retrieves
 * the corpus its recorded scores were measured against, and the block's
 * retriever and citation allow-list are built from this one list.
 */
export const CASE_STUDY_FIXTURE_DOCS: SiteFixtureDoc[] = SITE_FIXTURE_DOCS.map(
  (entry) =>
    entry.collection === 'projects' && entry.doc.id === 11
      ? {
          ...entry,
          doc: {
            ...entry.doc,
            slug: 'bp-portfolio',
            caseStudy: {
              root: {
                children: [
                  lexicalNode('heading', 'Publishing without a deploy'),
                  lexicalNode(
                    'paragraph',
                    'Payload CMS is the only content source, embedded in the Next.js app, so Brandon publishes and rearranges everything from the CMS without a deploy.',
                  ),
                  lexicalNode('heading', 'Two rules every screen keeps'),
                  lexicalNode(
                    'paragraph',
                    'Every animated surface honours reduced motion with a static, working fallback, and light and dark theme parity is an acceptance criterion for every UI change.',
                  ),
                ],
              },
            },
          },
        }
      : entry,
)
