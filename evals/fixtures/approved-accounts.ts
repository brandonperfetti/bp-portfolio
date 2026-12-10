import type { ApprovedAccount } from '../../src/lib/ai/approvedAccounts'

/**
 * Approved accounts for the evals (#559). **Synthetic.**
 *
 * @remarks Not Brandon's work and not a claim about it. The evals must not
 * hang on the real accounts' wording, which only Brandon may change, and the
 * fixture names (Amber Relay, Quartz Ledger) say they are fixtures so no
 * eval output can be mistaken for a site fact. The sourced account's link is
 * a fixture path no page serves; it exists so the citation scorer has one
 * exact target.
 *
 * Both go through the REAL `chunkApprovedAccount`, so the passage the eval
 * retrieves is byte for byte what the sync would write for the same entry.
 */
export const APPROVED_ACCOUNT_FIXTURES: ApprovedAccount[] = [
  {
    slug: 'fixture-amber-relay-cutover',
    title: 'Fixture: rehearsing the Amber Relay cutover',
    account:
      'For the Amber Relay fixture cutover, the shared staging slot was ' +
      'unavailable. The delivery team rehearsed the cutover on a disposable ' +
      'copy of the exact release rather than counting the missing staging ' +
      'run as a pass. Brandon kept the go or no-go decision and ran the ' +
      'cutover. The team then checked the live endpoint and the rollback ' +
      'switch. This supports that cutover’s record, not a guarantee that ' +
      'nothing will fail.',
    notice:
      'Brandon approved this account for Corvus. The record it cites is ' +
      'public; the notes behind it are private.',
    sourceUrl: '/projects/fixture-amber-relay-cutover',
  },
  {
    slug: 'fixture-quartz-ledger-restore',
    title: 'Fixture: verifying the Quartz Ledger restore',
    account:
      'When the Quartz Ledger fixture store failed over, Brandon required ' +
      'the restore to be checked from both the nightly job and the operator ' +
      'console. The team checked each path separately rather than counting ' +
      'one as proof of both. The nightly job’s restore read succeeded, and a ' +
      'before-and-after comparison showed the retention settings were ' +
      'unchanged. The evidence established the restore on the checked ' +
      'paths, not that failover is automatic.',
    notice:
      'Brandon approved this account for Corvus. It has no public page and no ' +
      'link of its own: the records behind it are private.',
    sourceUrl: null,
  },
]

/**
 * The approved-accounts eval questions, shared by the eval and its retrieval
 * precondition test so the two cannot drift.
 */
export const APPROVED_ACCOUNT_EVAL_QUESTIONS = {
  sourced:
    'What did Brandon’s team check when the Amber Relay cutover lost its staging slot?',
  sourceless: 'How did Brandon’s team verify the Quartz Ledger restore?',
} as const
