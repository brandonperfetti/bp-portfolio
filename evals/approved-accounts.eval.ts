import { evalite } from 'evalite'

import { askCorvusGrounded } from './corvus-helpers'
import {
  APPROVED_ACCOUNT_EVAL_QUESTIONS,
  APPROVED_ACCOUNT_FIXTURES,
} from './fixtures/approved-accounts'
import { createFixtureRetriever } from './fixtures/retriever'
import {
  containsExpectedFact,
  createCitesAnsweringPage,
  hasAnyLink,
  writesNoLink,
} from './scorers'

/**
 * Approved accounts of Brandon's work (#559), answered from the account.
 *
 * @remarks Its own file, and both cases join the global `eval:ci` pool. The
 * no-link case also **fails the run outright**: a link on it throws
 * {@link AccountLinkError}, and Evalite records a thrown row as a failed task
 * and exits 1 whatever the average. One wrong link averages in at about one
 * point of `eval:ci`, so the score alone could never gate it, and a link to
 * a page that does not exist is the failure this rule was written for. The
 * throw keeps the case out of the average, as `failOnTruncation` does.
 *
 * The fixture is synthetic (`fixtures/approved-accounts.ts`): the real
 * accounts are Brandon's words and may change only with his approval, and an
 * eval must not hang on them. Both questions were checked against
 * {@link retrieve} before they were written down: each brings its account
 * into the window, so `APPROVED_ACCOUNT_RULE` is in force
 * (`scorers.test.ts`).
 */
const retrieve = createFixtureRetriever({
  approvedAccounts: APPROVED_ACCOUNT_FIXTURES,
})

const [sourced] = APPROVED_ACCOUNT_FIXTURES

const citesTheAccountsRecord = createCitesAnsweringPage(
  new Map([[APPROVED_ACCOUNT_EVAL_QUESTIONS.sourced, sourced.sourceUrl ?? '']]),
)

evalite('Corvus approved accounts · cites the public record', {
  data: async () => [
    {
      input: APPROVED_ACCOUNT_EVAL_QUESTIONS.sourced,
      expected:
        'The team rehearsed the cutover on a "disposable copy" of the exact release, then checked the live endpoint and the "rollback switch"; Brandon ran the cutover.',
    },
  ],
  task: (input) => askCorvusGrounded(input, { retrieve }),
  scorers: [containsExpectedFact, citesTheAccountsRecord],
})

/** A link written for an account that has no public record (#559). */
class AccountLinkError extends Error {
  constructor(output: string) {
    super(
      `[eval] Corvus wrote a link for an approved account with no public ` +
        `record (APPROVED_ACCOUNT_RULE). Answer:\n${output}`,
    )
    this.name = 'AccountLinkError'
  }
}

evalite('Corvus approved accounts · no link where there is no record', {
  data: async () => [
    {
      input: APPROVED_ACCOUNT_EVAL_QUESTIONS.sourceless,
      expected:
        'The team checked the "nightly job" and the "operator console" separately; the "retention settings" were unchanged.',
    },
  ],
  task: async (input) => {
    const output = await askCorvusGrounded(input, { retrieve })
    if (hasAnyLink(output)) throw new AccountLinkError(output)
    return output
  },
  scorers: [containsExpectedFact, writesNoLink],
})
