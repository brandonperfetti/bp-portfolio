import { createHash } from 'node:crypto'

import {
  CORVUS_APPROVED_ACCOUNT_COLLECTION,
  type CorvusChunk,
  hashChunkContent,
} from '@/lib/ai/chunking'
import { DEFAULT_GITHUB_OWNER } from '@/lib/ai/githubReposFetch'
import {
  PRIVATE_REPO_SUMMARIES,
  isPublishableText,
  isSitePath,
} from '@/lib/ai/privateRepoSummaries'

/**
 * One account of Brandon's work that he approved for Corvus to retrieve
 * (#559).
 *
 * @remarks For work whose evidence is private, or public but somewhere
 * Corvus cannot read (a pull request, a release), and which has no page on
 * this site. Brandon decided on 2026-12-07 not to publish pages only to
 * inform Corvus, so an account lives here instead: every word is in this
 * file, reviewed in a pull request, and nothing is read from anywhere else.
 */
export interface ApprovedAccount {
  /**
   * A stable kebab-case key, e.g. `release-review-coverage`. The row's
   * `doc_id` is derived from it, so renaming it replaces the row.
   */
  slug: string
  /** The account's name, as the passage's opening line gives it. */
  title: string
  /** What happened, what Brandon owned, the decision and how it was verified. */
  account: string
  /**
   * The passage's last line: that Brandon approved it, and what of it is
   * public. Separate from {@link ApprovedAccount.account} so the guard can
   * require it.
   */
  notice: string
  /**
   * The public record a reader can open, or `null` when there is none.
   *
   * @remarks A site path, or a pull request, issue or release in a
   * repository {@link PUBLIC_ACCOUNT_SOURCE_REPOS} names.
   * {@link assertPublishableAccount} refuses anything else.
   */
  sourceUrl: string | null
}

/**
 * The allowlist. **Named entries only, each one approved by Brandon.**
 *
 * @remarks Both texts are the wording Brandon approved on 2026-12-08 (#559),
 * word for word. Sloane wrote the account bodies; the opener and the
 * `notice` lines were added for retrieval. Change a word here only with his
 * approval: Corvus quotes these passages almost verbatim, so a visitor reads
 * them as his voice.
 */
export const APPROVED_ACCOUNTS: readonly ApprovedAccount[] = [
  {
    slug: 'release-review-coverage',
    title: 'Maintaining review coverage through a production release',
    account:
      'For a BP Portfolio release, the hosted automated PR reviewer reached ' +
      'its review limit. The delivery team used a bounded whole-PR CLI ' +
      'review of the exact release head, preserving review coverage rather ' +
      'than counting the unavailable hosted round as a pass. That review ' +
      'completed without findings, alongside independent review, required ' +
      'checks and staging verification. Brandon retained release authority ' +
      'and executed the production merge. The team then verified the ' +
      'deployed commit and production alias, checked selected routes, and ' +
      'confirmed post-merge CI. These observations support that release’s ' +
      'review and deployment record, not a guarantee of defect-free behavior.',
    notice:
      'Brandon approved this account for Corvus. The release pull request it ' +
      'cites is public; the review notes behind it are private.',
    sourceUrl: 'https://github.com/brandonperfetti/bp-portfolio/pull/557',
  },
  {
    slug: 'authentication-recovery-verification',
    title: 'Verifying authentication recovery across agent execution contexts',
    account:
      'When an integration became unavailable on Brandon’s self-hosted agent ' +
      'platform, he required access to work in both interactive and ' +
      'scheduled agent sessions and completed the owner authentication ' +
      'steps. The team then checked those execution contexts separately ' +
      'rather than treating one successful read as proof of both. An ' +
      'isolated scheduled read succeeded, and before-and-after comparisons ' +
      'confirmed that production schedule definitions and revisions were ' +
      'unchanged. The evidence established recovered access on the checked ' +
      'paths—not reliable automatic renewal, which was still unresolved as ' +
      'of December 7, 2026.',
    notice:
      'Brandon approved this account for Corvus. It has no public page and no ' +
      'link of its own: the records behind it are private.',
    sourceUrl: null,
  },
]

/**
 * The opening words of every account passage.
 *
 * @remarks `APPROVED_ACCOUNT_RULE` is switched on by the passage's collection,
 * not by these words; the rule names them so the model can tell which passage
 * in the window it governs.
 */
export const APPROVED_ACCOUNT_OPENER = 'Approved account:'

/** An account entry that must not be indexed. */
export class UnpublishableAccountError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnpublishableAccountError'
  }
}

/**
 * The repositories an account may cite a record in, by bare name under the
 * owner. **Named one by one, each checked public.**
 *
 * @remarks A well-formed URL under the owner does not show that a visitor can
 * open it: a private repository answers 404, and that is a broken citation
 * and a hint at what is private. So a repository is cited only once it is on
 * this list, which a pull request changes and a unit test pins.
 * `bp-portfolio` is this site's own repository, public since v4.
 */
export const PUBLIC_ACCOUNT_SOURCE_REPOS: readonly string[] = ['bp-portfolio']

/** A pull request, issue or release URL in one repository of the owner. */
const GITHUB_RECORD =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/(?:pull\/\d+|issues\/\d+|releases\/tag\/[A-Za-z0-9._-]+)$/

/**
 * Is `value` a public record a reader can open?
 *
 * @remarks Either a site path ({@link isSitePath}) or a pull request, issue
 * or release in a repository {@link PUBLIC_ACCOUNT_SOURCE_REPOS} names, under
 * the owner, with no query, fragment or trailing path. A repository that
 * `PRIVATE_REPO_SUMMARIES` names as private is refused even if it is ever
 * listed by mistake: the two lists contradicting each other is a bug to
 * surface, not a link to write.
 *
 * @param value - The candidate `sourceUrl`.
 * @returns `true` only for a site path or an allowed GitHub record.
 */
export function isPublicAccountSource(value: unknown): boolean {
  if (isSitePath(value)) return true
  if (typeof value !== 'string') return false
  const match = GITHUB_RECORD.exec(value)
  if (!match) return false
  // `.` and `..` fit the segment pattern but resolve to another resource
  // (`releases/tag/..` is the releases listing), not the record named.
  if (value.split('/').some((segment) => /^\.+$/.test(segment))) return false
  const [, owner, repo] = match
  if (owner.toLowerCase() !== DEFAULT_GITHUB_OWNER.toLowerCase()) return false
  const named = (name: string) =>
    name.trim().toLowerCase() === repo.toLowerCase()
  if (PRIVATE_REPO_SUMMARIES.some((entry) => named(entry.name))) return false
  return PUBLIC_ACCOUNT_SOURCE_REPOS.some(named)
}

/**
 * Refuse an entry that could put anything but its approved text into the
 * index.
 *
 * @remarks Runs inside {@link chunkApprovedAccount}, so no path to a row can
 * skip it. A URL in the text is refused because the prompt would hand it to
 * the model to repeat; the only address an account may carry is its checked
 * `sourceUrl`.
 *
 * @param entry - An allowlist entry.
 * @throws {@link UnpublishableAccountError} naming what was refused.
 */
export function assertPublishableAccount(entry: ApprovedAccount): void {
  const slug = typeof entry.slug === 'string' ? entry.slug : ''
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new UnpublishableAccountError(
      `[corvus:accounts] refusing account "${String(entry.slug)}": the slug ` +
        `must be lowercase words joined by single hyphens.`,
    )
  }
  for (const field of ['title', 'account', 'notice'] as const) {
    const text = entry[field]
    if (typeof text !== 'string' || !text.trim()) {
      throw new UnpublishableAccountError(
        `[corvus:accounts] refusing account "${slug}": its ${field} is empty.`,
      )
    }
    if (!isPublishableText(text)) {
      throw new UnpublishableAccountError(
        `[corvus:accounts] refusing account "${slug}": a URL or github.com ` +
          `address appears in its ${field}. Put a public record in sourceUrl.`,
      )
    }
  }
  if (entry.sourceUrl !== null && !isPublicAccountSource(entry.sourceUrl)) {
    throw new UnpublishableAccountError(
      `[corvus:accounts] refusing account "${slug}": sourceUrl must be a ` +
        `path on this site or a pull request, issue or release in a ` +
        `repository PUBLIC_ACCOUNT_SOURCE_REPOS names.`,
    )
  }
}

/**
 * The account's `doc_id`: a stable positive `int4` from its slug.
 *
 * @remarks The first 31 bits of the slug's SHA-256, never zero, as
 * `privateRepoSummaryDocId` derives a summary's. The collection is its own
 * namespace, so only two accounts can collide, and the sync refuses that.
 *
 * @param slug - The account's slug.
 * @returns An integer in `[1, 2^31 - 1]`.
 */
export function approvedAccountDocId(slug: string): number {
  const digest = createHash('sha256').update(slug.trim()).digest()
  return digest.readUInt32BE(0) & 0x7fffffff || 1
}

/**
 * The row title for an account, as stored and as the grounded prompt heads it.
 *
 * @param title - The account's title.
 * @returns The title marked as an approved account.
 */
export function approvedAccountRowTitle(title: string): string {
  return `${title.trim()} (approved account)`
}

/**
 * The one chunk an approved account contributes.
 *
 * @remarks Built field by field, never by spreading the entry, so an object
 * carrying anything else contributes none of it. The `approved-account`
 * collection is what turns on `APPROVED_ACCOUNT_RULE` in the grounded prompt;
 * the passage opens with {@link APPROVED_ACCOUNT_OPENER}, the words that rule
 * names.
 *
 * @param entry - An allowlist entry.
 * @returns The chunk, `visibility: 'public'` and undated, because every word
 * in it is approved for any visitor.
 * @throws {@link UnpublishableAccountError} via {@link assertPublishableAccount}.
 */
export function chunkApprovedAccount(entry: ApprovedAccount): CorvusChunk {
  assertPublishableAccount(entry)
  const content = [
    `${APPROVED_ACCOUNT_OPENER} ${entry.title.trim()}`,
    entry.account.trim(),
    entry.notice.trim(),
  ].join('\n')
  return {
    collection: CORVUS_APPROVED_ACCOUNT_COLLECTION,
    docId: approvedAccountDocId(entry.slug),
    chunkIndex: 0,
    title: approvedAccountRowTitle(entry.title),
    content,
    contentHash: hashChunkContent(content),
    sourceUrl: entry.sourceUrl,
    visibility: 'public',
    publishedAt: null,
  }
}
