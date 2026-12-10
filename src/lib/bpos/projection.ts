import type {
  Certification,
  Identity,
  Media,
  Post,
  Project,
  TechStack,
  Use,
  WorkHistory,
} from '@/payload-types'
import { isHttpsUrl } from '@/collections/Certifications'
import { formatSlug } from '@/fields/slug/formatSlug'

/**
 * The bpOS snapshot, version 1: the one public projection bpOS (the
 * macOS-style portfolio rebuild at https://bpos.brandonperfetti.com) reads at
 * build time (#568).
 *
 * @remarks The field list is the bpOS lead's, recorded on #568. **Versioning
 * rule:** `v1` changes only additively. A rename, a removal or a changed type
 * ships as `v2` beside it, and `v1` stays until bpOS has moved. The contract
 * test (`projection.test.ts`) pins every key and type, so a field renamed here
 * fails CI here rather than breaking bpOS's next build.
 *
 * Every optional value is an explicit `null`, never an absent key. Every
 * list (`sameAs`, `tech`, `tags` and the collections) is always an array,
 * empty when there is nothing, so bpOS can iterate it without a null check. A
 * relation that cannot be read (a draft, a deleted document, an unpopulated
 * id) is dropped rather than sent as a bare id.
 */
export interface BposSnapshotV1 {
  version: 1
  generatedAt: string
  identity: BposIdentity
  projects: BposProject[]
  workHistory: BposWorkHistory[]
  techStack: BposTech[]
  uses: BposUse[]
  posts: BposPost[]
  certifications: BposCertification[]
}

/** An image relation, resolved. */
export interface BposImage {
  url: string
  alt: string
}

/** The owner's identity, with the site's own fallbacks applied. */
export interface BposIdentity {
  name: string
  jobTitle: string | null
  email: string | null
  image: BposImage | null
  resume: { url: string } | null
  sameAs: { url: string }[]
  summary: string
}

/** One project, in `sortOrder`. */
export interface BposProject {
  id: number
  slug: string | null
  title: string
  description: string | null
  link: string | null
  repository: string | null
  /** Lexical JSON as stored, or `null` when it holds no visible content. */
  caseStudy: Project['caseStudy'] | null
  coverImage: BposImage | null
  logo: BposImage | null
  tech: { name: string }[]
  featured: boolean
  year: number | null
}

/** One work-history entry, in `sortOrder`. */
export interface BposWorkHistory {
  id: number
  company: string
  title: string
  description: string | null
  logo: BposImage | null
  startDate: string
  endDate: string | null
}

/** One tech-stack entry, in `sortOrder`. */
export interface BposTech {
  id: number
  name: string
  category: TechStack['category']
  logo: BposImage | null
  proficiency: TechStack['proficiency'] | null
  url: string | null
  featured: boolean
}

/** One uses entry, in `sortOrder`. */
export interface BposUse {
  id: number
  title: string
  category: Use['category']
  description: string | null
  link: string | null
}

/** One published post, newest first. */
export interface BposPost {
  id: number
  slug: string
  title: string
  excerpt: string | null
  publishedAt: string | null
  /** The canonical address, the same as the feed's `<item><link>`. */
  url: string
  heroImage: BposImage | null
  tags: { title: string }[]
  visibility: Post['access']['visibility']
  /** Lexical JSON, only for a `public` post; `null` for a gated one. */
  content: Post['content'] | null
}

/** One published certification, in `sortOrder`. */
export interface BposCertification {
  id: number
  slug: string
  name: string
  issuer: string
  issuedDate: string
  expiryDate: string | null
  credentialUrl: string | null
  credentialId: string | null
  badge: BposImage | null
  tech: { name: string }[]
}

/** The site-level values the projection needs and cannot read from a doc. */
export interface ProjectionContext {
  /** Absolute site origin with no trailing slash, e.g. `https://brandonperfetti.com`. */
  siteUrl: string
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A non-empty string, or `null`: the snapshot's "empty optional" rule. */
const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null

/**
 * Make a root-relative media URL absolute. Cloudinary URLs are already
 * absolute; a local upload's `/api/media/file/…` is not, and bpOS fetches from
 * another origin.
 */
const absoluteUrl = (url: string, { siteUrl }: ProjectionContext): string =>
  url.startsWith('/') ? `${siteUrl}${url}` : url

/**
 * A populated media relation as `{ url, alt }`, or `null` when it is unset,
 * an unpopulated id, or has no URL.
 */
export const projectImage = (
  media: unknown,
  ctx: ProjectionContext,
): BposImage | null => {
  if (!isObject(media)) return null
  const url = text((media as Partial<Media>).url)
  if (!url) return null
  return {
    url: absoluteUrl(url, ctx),
    alt: typeof media.alt === 'string' ? media.alt : '',
  }
}

/** Populated relations' names; unreadable entries (bare ids) are dropped. */
const names = (relations: unknown): { name: string }[] =>
  Array.isArray(relations)
    ? relations.flatMap((entry) =>
        isObject(entry) && text(entry.name)
          ? [{ name: entry.name as string }]
          : [],
      )
    : []

/**
 * Characters that render as nothing: Unicode white space and the default
 * ignorable code points. That covers the zero-width, direction, joiner and
 * filler marks an editor paste can carry (U+00AD, U+061C, U+180E,
 * U+200B–U+200F, U+202A–U+202E, U+2060–U+206F, U+FEFF and the rest).
 *
 * @remarks Not `\p{Cf}`: some format characters render visibly on their own,
 * such as U+0600 ARABIC NUMBER SIGN, and a case study of one is not blank
 * (Unicode core spec §9.2).
 */
const INVISIBLE = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/gu

/**
 * Whether a Lexical document holds any visible text.
 *
 * @remarks The #567 decision is about visible **text**: #567 stores the common
 * emptied state (only blank paragraphs) as `null` at save time, and a body of
 * only tabs, zero-width or direction marks slips past it by design and is
 * nulled here, on #568's acceptance list. An image with no words is not a
 * case study, so non-text nodes do not count.
 */
export const hasVisibleContent = (node: unknown): boolean => {
  if (!isObject(node)) return false
  if (
    typeof node.text === 'string' &&
    node.text.replace(INVISIBLE, '') !== ''
  ) {
    return true
  }
  const children = isObject(node.root) ? [node.root] : node.children
  return Array.isArray(children) && children.some(hasVisibleContent)
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/

/**
 * The UTC day number of a stored date, or `null` when it is not a real date.
 *
 * @remarks The calendar date is checked on its own, because `Date.parse`
 * rolls an impossible day forward (`2025-02-29` reads as 1 March) instead of
 * refusing it. A day number rather than an ISO slice, as in #566's validator,
 * so the comparison never depends on string shape.
 */
const utcDay = (value: unknown): number | null => {
  if (typeof value !== 'string') return null
  const match = ISO_DATE.exec(value)
  if (!match) return null
  const [year, month, day] = match.slice(1).map(Number)
  // `setUTCFullYear`, not `Date.UTC`: the latter maps years 0–99 to 1900–1999.
  const calendar = new Date(0)
  calendar.setUTCFullYear(year, month - 1, day)
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null
  }
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : Math.floor(time / 86_400_000)
}

/**
 * `expiryDate` under #566's contract: a real date on or after the issue
 * date's UTC day, otherwise `null`.
 *
 * @remarks Save-time validation covers the admin form; a raw API write can
 * still store `0` or an earlier day (#566, option A). This is the read-time
 * half of that decision.
 */
export const projectExpiry = (
  expiryDate: unknown,
  issuedDate: unknown,
): string | null => {
  // A numeric `0` written through the API lands as the epoch itself (#566).
  // It applies to the expiry only: an issue date may be any real day.
  if (typeof expiryDate === 'string' && Date.parse(expiryDate) === 0) {
    return null
  }
  const expiry = utcDay(expiryDate)
  if (expiry === null) return null
  const issued = utcDay(issuedDate)
  if (issued !== null && expiry < issued) return null
  return expiryDate as string
}

/**
 * `credentialUrl` under #566's contract: a single string that #566's own
 * {@link isHttpsUrl} accepts, otherwise `null`.
 */
export const projectCredentialUrl = (value: unknown): string | null =>
  typeof value === 'string' && isHttpsUrl(value) ? value : null

/**
 * A certification slug the site's own formatter would have produced.
 *
 * @remarks A raw API write of `["aws"]` is stored as the JSON text
 * `'["aws"]'`, which is a non-empty string; the formatter would never write
 * it, so the fixed-point check leaves it out (#566).
 */
const isFormattedSlug = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && formatSlug(value) === value

/**
 * Identity fields with the shared Site Settings description.
 *
 * @remarks The required name falls back to the site constant. Optional
 * Identity fields the owner clears are represented by `null` or `[]`.
 */
export const projectIdentity = (
  identity: Partial<Identity> | null | undefined,
  site: { name: string; summary: string },
  ctx: ProjectionContext,
): BposIdentity => {
  const resume = projectImage(identity?.resume, ctx)
  return {
    name: text(identity?.name) ?? site.name,
    jobTitle: text(identity?.jobTitle),
    email: text(identity?.email)?.trim() ?? null,
    image: projectImage(identity?.image, ctx),
    resume: resume ? { url: resume.url } : null,
    sameAs: (identity?.sameAs ?? []).flatMap((entry) =>
      text(entry?.url) ? [{ url: entry.url }] : [],
    ),
    summary: site.summary,
  }
}

/** One project; a case study with no visible content becomes `null`. */
export const projectProject = (
  project: Project,
  ctx: ProjectionContext,
): BposProject => ({
  id: project.id,
  slug: text(project.slug),
  title: project.title,
  description: text(project.description),
  link: text(project.link),
  repository: text(project.repository),
  caseStudy:
    project.caseStudy && hasVisibleContent(project.caseStudy)
      ? project.caseStudy
      : null,
  coverImage: projectImage(project.coverImage, ctx),
  logo: projectImage(project.logo, ctx),
  tech: names(project.tech),
  featured: project.featured === true,
  year: typeof project.year === 'number' ? project.year : null,
})

/** One work-history entry. */
export const projectWorkHistory = (
  entry: WorkHistory,
  ctx: ProjectionContext,
): BposWorkHistory => ({
  id: entry.id,
  company: entry.company,
  title: entry.title,
  description: text(entry.description),
  logo: projectImage(entry.logo, ctx),
  startDate: entry.startDate,
  endDate: text(entry.endDate),
})

/** One tech-stack entry. */
export const projectTech = (
  tech: TechStack,
  ctx: ProjectionContext,
): BposTech => ({
  id: tech.id,
  name: tech.name,
  category: tech.category,
  logo: projectImage(tech.logo, ctx),
  proficiency: tech.proficiency ?? null,
  url: text(tech.url),
  featured: tech.featured === true,
})

/** One uses entry. */
export const projectUse = (use: Use): BposUse => ({
  id: use.id,
  title: use.title,
  category: use.category,
  description: text(use.description),
  link: text(use.link),
})

/**
 * One post, or `null` when it has no slug (it has no public URL).
 *
 * @param path - The post's public path from `publicPathFor`, or `null`.
 * @param content - The body read for this post, used only when the post is
 *   `public`. A gated post's body is `null` here whatever is passed, on top of
 *   the field-level access rule that already withholds it from anonymous reads.
 */
export const projectPost = (
  post: Post,
  path: string | null,
  content: Post['content'] | null | undefined,
  ctx: ProjectionContext,
): BposPost | null => {
  const slug = text(post.slug)
  if (!slug || !path) return null
  const visibility = post.access?.visibility === 'gated' ? 'gated' : 'public'
  return {
    id: post.id,
    slug,
    title: post.title,
    excerpt: text(post.excerpt),
    publishedAt: text(post.publishedAt),
    url: `${ctx.siteUrl}${path}`,
    heroImage: projectImage(post.heroImage, ctx),
    tags: (post.tags ?? []).flatMap((tag) =>
      isObject(tag) && text(tag.title) ? [{ title: tag.title as string }] : [],
    ),
    visibility,
    content: visibility === 'public' && content ? content : null,
  }
}

/**
 * One certification under #566's read-time contract, or `null` (left out)
 * when its slug is not one the site's formatter would produce.
 */
export const projectCertification = (
  cert: Certification,
  ctx: ProjectionContext,
): BposCertification | null => {
  if (!isFormattedSlug(cert.slug)) return null
  const slug = cert.slug
  return {
    id: cert.id,
    slug,
    name: cert.name,
    issuer: cert.issuer,
    issuedDate: cert.issuedDate,
    expiryDate: projectExpiry(cert.expiryDate, cert.issuedDate),
    credentialUrl: projectCredentialUrl(cert.credentialUrl),
    credentialId: text(cert.credentialId),
    badge: projectImage(cert.badge, ctx),
    tech: names(cert.tech),
  }
}
