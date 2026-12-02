import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  type PrivateRepoSummary,
  UnpublishableSummaryError,
  chunkPrivateRepoSummary,
  privateRepoSummaryDocId,
} from '@/lib/ai/privateRepoSummaries'
import {
  PRIVATE_METADATA_TOKEN_ENV,
  mergePrivateRepoMetadata,
  privateRepoMetadataUrl,
  resolvePrivateMetadataSource,
  syncPrivateRepoSummaries,
} from '@/lib/ai/privateRepoSummariesSync'

/**
 * The `github-private-summary` write path (#193), asserted as counts: what is
 * embedded, what is skipped for free, and what an allowlist removal deletes.
 * The database is a recording fake, as in `techStackSummarySync.test.ts`.
 */

const { embedChunksMock } = vi.hoisted(() => ({
  embedChunksMock: vi.fn(async (values: readonly string[]) =>
    values.map(() => new Array(1536).fill(0.001)),
  ),
}))

vi.mock('@/lib/ai/embeddings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/embeddings')>()
  return { ...actual, embedChunks: embedChunksMock }
})

const entry: PrivateRepoSummary = {
  name: 'sample-private',
  description: 'Reusable review checklists.',
  topics: ['code-review'],
  blurb: 'Where the review checklists live while they become a toolkit.',
}

/**
 * A recording fake: `indexed` documents (an id, or an id with the title its
 * row holds), and stored rows per doc id.
 */
function createFakeDb(
  indexed: Array<number | { doc_id: number; title: string | null }> = [],
  stored: Record<number, Array<Record<string, unknown>>> = {},
) {
  const statements: string[] = []
  // The numeric parameters of each DELETE, so a test can name which rows a
  // pass removed, not only how many statements it ran.
  const deletedParams: number[][] = []
  return {
    statements,
    deletedParams,
    execute: async (query: unknown) => {
      const chunks = (query as { queryChunks?: unknown[] }).queryChunks ?? []
      const isText = (part: unknown) =>
        Array.isArray((part as { value?: unknown } | null)?.value)
      const text = chunks
        .filter(isText)
        .map((part) => (part as { value: string[] }).value.join(''))
        .join(' ')
      const params = chunks.filter((part) => !isText(part))
      statements.push(text)
      if (text.includes('DELETE')) {
        deletedParams.push(
          params.filter((value): value is number => typeof value === 'number'),
        )
      }
      if (text.includes('DISTINCT')) {
        return {
          rows: indexed.map((row) =>
            typeof row === 'number' ? { doc_id: row, title: '' } : row,
          ),
        }
      }
      if (text.includes('SELECT') && text.includes('chunk_index')) {
        const docId = params.find(
          (value): value is number =>
            typeof value === 'number' && stored[value] !== undefined,
        )
        return { rows: docId === undefined ? [] : stored[docId] }
      }
      return { rows: [], rowCount: 0 }
    },
  }
}

const storedRowFor = (summary: PrivateRepoSummary) => {
  const chunk = chunkPrivateRepoSummary(summary)
  return {
    chunk_index: 0,
    content_hash: chunk.contentHash,
    visibility: chunk.visibility,
    published_at: null,
    source_url: chunk.sourceUrl,
    model: 'text-embedding-3-small',
  }
}

describe('syncPrivateRepoSummaries', () => {
  it('writes nothing and calls no provider for the default empty allowlist', async () => {
    embedChunksMock.mockClear()
    const db = createFakeDb()

    const totals = await syncPrivateRepoSummaries({ db, summaries: [] })

    expect(totals).toEqual({
      listed: 0,
      written: 0,
      skipped: 0,
      metadataUpdated: 0,
      deleted: 0,
      metadataFetched: 0,
      metadataFallbacks: 0,
    })
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('embeds a new summary once', async () => {
    embedChunksMock.mockClear()
    const db = createFakeDb()

    const totals = await syncPrivateRepoSummaries({ db, summaries: [entry] })

    expect(totals.written).toBe(1)
    expect(embedChunksMock).toHaveBeenCalledTimes(1)
    expect(embedChunksMock.mock.calls[0][0]).toEqual([
      chunkPrivateRepoSummary(entry).content,
    ])
  })

  it('skips an unchanged summary with zero provider calls', async () => {
    embedChunksMock.mockClear()
    const id = privateRepoSummaryDocId(entry.name)
    const db = createFakeDb(
      [{ doc_id: id, title: chunkPrivateRepoSummary(entry).title }],
      { [id]: [storedRowFor(entry)] },
    )

    const totals = await syncPrivateRepoSummaries({ db, summaries: [entry] })

    expect(totals.deleted).toBe(0)
    expect(totals.skipped).toBe(1)
    expect(totals.written).toBe(0)
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('removes a summary that left the allowlist, even when it is now empty', async () => {
    const id = privateRepoSummaryDocId(entry.name)
    const db = createFakeDb([id], { [id]: [storedRowFor(entry)] })

    const totals = await syncPrivateRepoSummaries({ db, summaries: [] })

    expect(totals.deleted).toBe(1)
    expect(db.statements.some((text) => text.includes('DELETE'))).toBe(true)
  })

  it('reports without writing on a dry run', async () => {
    embedChunksMock.mockClear()
    const stale = privateRepoSummaryDocId('gone')
    const db = createFakeDb([stale])

    const totals = await syncPrivateRepoSummaries({
      db,
      summaries: [entry],
      dryRun: true,
    })

    // The new entry is counted as a planned write, so the dry-run line names
    // what the apply will do (#193 review).
    expect(totals).toMatchObject({ listed: 1, deleted: 1, written: 1 })
    expect(embedChunksMock).not.toHaveBeenCalled()
    expect(
      db.statements.some((text) => /INSERT|DELETE|UPDATE/.test(text)),
    ).toBe(false)
  })

  it('revokes a removed entry even when another entry’s embed fails (#193 review)', async () => {
    embedChunksMock.mockClear()
    embedChunksMock.mockRejectedValueOnce(new Error('provider down'))
    const removed = privateRepoSummaryDocId('gone')
    const db = createFakeDb([removed])

    await expect(
      syncPrivateRepoSummaries({ db, summaries: [entry] }),
    ).rejects.toThrow(/provider down/)
    expect(db.statements.some((text) => text.includes('DELETE'))).toBe(true)
  })

  it('refuses two entries that derive the same doc_id (#193 review)', async () => {
    embedChunksMock.mockClear()
    // A measured sha256 collision in the first 31 bits.
    expect(privateRepoSummaryDocId('fixture-2607')).toBe(
      privateRepoSummaryDocId('fixture-70509'),
    )
    const db = createFakeDb()

    await expect(
      syncPrivateRepoSummaries({
        db,
        summaries: [
          { ...entry, name: 'fixture-2607' },
          { ...entry, name: 'fixture-70509' },
        ],
      }),
    ).rejects.toThrow(/doc_id/)
    expect(embedChunksMock).not.toHaveBeenCalled()
    expect(
      db.statements.some((text) => /INSERT|DELETE|UPDATE/.test(text)),
    ).toBe(false)
  })

  it('still revokes a removed entry when another entry is refused (#193 review)', async () => {
    embedChunksMock.mockClear()
    const removed = privateRepoSummaryDocId('gone')
    const invalid = {
      ...entry,
      name: 'sample-new',
      blurb: 'See https://internal.example/runbook.',
    }
    // The refused entry already has a row from its last valid version: it
    // keeps it.
    const kept = privateRepoSummaryDocId('sample-new')
    const db = createFakeDb([
      removed,
      { doc_id: kept, title: 'sample-new (private repository)' },
    ])

    await expect(
      syncPrivateRepoSummaries({ db, summaries: [invalid] }),
    ).rejects.toThrow(UnpublishableSummaryError)
    // Exactly the dropped summary's row goes; the refused entry's row stays.
    expect(db.deletedParams).toHaveLength(1)
    expect(db.deletedParams[0]).toContain(removed)
    expect(db.deletedParams.flat()).not.toContain(kept)
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('revokes a removed entry whose id a new entry now claims (#193 review)', async () => {
    // fixture-2607 was indexed; the allowlist now names only fixture-70509,
    // which hashes to the same doc_id. Its embed fails. The old summary must
    // still go, before any provider call.
    embedChunksMock.mockClear()
    embedChunksMock.mockRejectedValueOnce(new Error('provider down'))
    const removed = { ...entry, name: 'fixture-2607' }
    const added = { ...entry, name: 'fixture-70509' }
    const id = privateRepoSummaryDocId(added.name)
    const db = createFakeDb([
      { doc_id: id, title: chunkPrivateRepoSummary(removed).title },
    ])

    await expect(
      syncPrivateRepoSummaries({ db, summaries: [added] }),
    ).rejects.toThrow(/provider down/)
    const deleteAt = db.statements.findIndex((text) => text.includes('DELETE'))
    expect(deleteAt).toBeGreaterThan(-1)
  })

  it('validates every entry before writing any', async () => {
    embedChunksMock.mockClear()
    const db = createFakeDb()

    await expect(
      syncPrivateRepoSummaries({
        db,
        summaries: [entry, { ...entry, name: 'owner/leak' }],
      }),
    ).rejects.toThrow(/bare repository name/)
    expect(embedChunksMock).not.toHaveBeenCalled()
  })
})

/**
 * #470: `description` and `topics` read from GitHub for what the owner left
 * empty. GitHub is a stub throughout: `fetch` is replaced, and any URL other
 * than the repository's metadata resource fails the test.
 */
describe('syncPrivateRepoSummaries with GitHub metadata (#470)', () => {
  const source = { owner: 'brandonperfetti', token: 'test-not-a-token' }
  const bare: PrivateRepoSummary = {
    name: 'sample-bare',
    blurb: 'A summary whose frame comes from GitHub.',
  }
  const other: PrivateRepoSummary = {
    name: 'sample-other',
    blurb: 'A second summary, so one failure can be shown not to spread.',
  }

  /** Metadata the stub serves, by repository name; `number` is an HTTP error. */
  type Served = Record<string, number | Error | Record<string, unknown>>

  /**
   * Replace `fetch` with a stub that answers only the metadata resource of a
   * known repository, and records every URL and header it is sent.
   */
  function stubGithub(served: Served, order?: string[]) {
    const requests: Array<{ url: string; authorization: string | null }> = []
    const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      requests.push({ url, authorization: headers.get('Authorization') })
      order?.push(`fetch ${url}`)
      const name = Object.keys(served).find(
        (key) => url === privateRepoMetadataUrl(source.owner, key),
      )
      if (name === undefined) {
        throw new Error(`unexpected GitHub request: ${url}`)
      }
      const answer = served[name]
      if (answer instanceof Error) throw answer
      if (typeof answer === 'number') {
        return new Response('{"message":"Not Found"}', { status: answer })
      }
      return new Response(JSON.stringify(answer), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    return { requests, fetchMock }
  }

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  /** The content each embed call was given, in order. */
  const embeddedContents = () =>
    embedChunksMock.mock.calls.map(([values]) => values[0] as string)

  it('requests only GET /repos/{owner}/{repo}, nothing else', async () => {
    embedChunksMock.mockClear()
    const { requests } = stubGithub({
      'sample-bare': { description: 'From GitHub.', topics: ['tooling'] },
      'sample-other': { description: 'Also from GitHub.', topics: [] },
    })

    await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [bare, other],
      metadataSource: source,
    })

    // The guard is the stub: any other URL throws inside the pass and turns
    // into a fallback, so assert on the recorded list too.
    expect(requests.map((request) => request.url)).toEqual([
      'https://api.github.com/repos/brandonperfetti/sample-bare',
      'https://api.github.com/repos/brandonperfetti/sample-other',
    ])
    for (const { url, authorization } of requests) {
      expect(url).not.toMatch(/readme|contents|git\/|trees|blob|issues/i)
      expect(authorization).toBe(`Bearer ${source.token}`)
    }
  })

  it('fails the test if the pass asks GitHub for anything but metadata', async () => {
    // The stub's own contract, pinned: a README request is not answered.
    stubGithub({ 'sample-bare': { description: 'x', topics: [] } })
    await expect(
      fetch('https://api.github.com/repos/brandonperfetti/sample-bare/readme'),
    ).rejects.toThrow(/unexpected GitHub request/)
  })

  it('fills what the owner left empty, and the owner’s values win', async () => {
    embedChunksMock.mockClear()
    stubGithub({
      'sample-bare': {
        description: 'GitHub’s description.',
        topics: ['github-topic'],
      },
      'sample-mixed': {
        description: 'GitHub’s description, which must lose.',
        topics: ['github-topic'],
      },
    })
    const mixed: PrivateRepoSummary = {
      name: 'sample-mixed',
      description: 'The owner’s description.',
      blurb: 'The owner’s blurb.',
    }

    const totals = await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [bare, mixed],
      metadataSource: source,
    })

    const [bareContent, mixedContent] = embeddedContents()
    expect(bareContent).toContain('Description: GitHub’s description.')
    expect(bareContent).toContain('Topics: github-topic')
    expect(bareContent).toContain(
      'About: A summary whose frame comes from GitHub.',
    )
    expect(mixedContent).toContain('Description: The owner’s description.')
    expect(mixedContent).not.toContain('must lose')
    expect(mixedContent).toContain('Topics: github-topic')
    expect(mixedContent).toContain('About: The owner’s blurb.')
    expect(totals).toMatchObject({ written: 2, metadataFetched: 2 })
  })

  it('makes no request for an entry whose owner wrote both fields', async () => {
    embedChunksMock.mockClear()
    const { fetchMock } = stubGithub({})

    const totals = await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [entry],
      metadataSource: source,
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(totals).toMatchObject({ written: 1, metadataFetched: 0 })
  })

  it('makes no GitHub request at all without the token', async () => {
    embedChunksMock.mockClear()
    const { fetchMock } = stubGithub({})

    const totals = await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [bare],
      metadataSource: resolvePrivateMetadataSource({}),
    })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(totals).toMatchObject({ written: 1, metadataFallbacks: 0 })
    expect(embeddedContents()[0]).not.toContain('Description:')
  })

  it('falls back to the owner fields for a failed read, and the next entry still gets its metadata', async () => {
    embedChunksMock.mockClear()
    stubGithub({
      'sample-bare': 404,
      'sample-other': { description: 'Read fine.', topics: ['ok'] },
      'sample-third': new Error('socket closed'),
    })
    const third: PrivateRepoSummary = {
      name: 'sample-third',
      description: 'Owner line kept.',
      blurb: 'A third summary.',
    }
    const messages: string[] = []

    const totals = await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [bare, other, third],
      metadataSource: source,
      log: (message) => messages.push(message),
    })

    const [bareContent, otherContent, thirdContent] = embeddedContents()
    expect(bareContent).not.toContain('Description:')
    expect(otherContent).toContain('Description: Read fine.')
    expect(thirdContent).toContain('Description: Owner line kept.')
    expect(totals).toMatchObject({
      written: 3,
      metadataFetched: 1,
      metadataFallbacks: 2,
    })
    expect(messages).toEqual([
      expect.stringContaining('"sample-bare" (HTTP 404)'),
      expect.stringContaining('"sample-third" (Error)'),
    ])
    // The log line reaches a public Actions log: no URL, no response body.
    for (const message of messages) {
      expect(message).not.toMatch(/https?:|api\.github|Not Found/)
    }
  })

  it('stores no URL, github.com address or other response field', async () => {
    embedChunksMock.mockClear()
    stubGithub({
      'sample-bare': {
        description: 'See https://github.com/brandonperfetti/sample-bare',
        topics: ['fine', 'github.com', 'Not A Topic', 'https://x.test'],
        homepage: 'https://github.com/brandonperfetti/sample-bare',
        html_url: 'https://github.com/brandonperfetti/sample-bare',
        readme: 'SECRET README TEXT',
        full_name: 'brandonperfetti/sample-bare',
      },
    })

    await syncPrivateRepoSummaries({
      db: createFakeDb(),
      summaries: [bare],
      metadataSource: source,
    })

    const [content] = embeddedContents()
    expect(content).not.toMatch(/github\.com|https?:|SECRET|brandonperfetti/i)
    expect(content).not.toContain('Description:')
    expect(content).toContain('Topics: fine')
  })

  it('revokes a removed entry before any GitHub read, even when every read fails', async () => {
    embedChunksMock.mockClear()
    const order: string[] = []
    stubGithub({ 'sample-bare': 500 }, order)
    const removedId = privateRepoSummaryDocId('sample-removed')
    const db = createFakeDb([
      { doc_id: removedId, title: 'sample-removed (private repository)' },
    ])
    const execute = db.execute
    db.execute = async (query: unknown) => {
      const result = await execute(query)
      const last = db.statements[db.statements.length - 1]
      if (last.includes('DELETE')) order.push('delete')
      return result
    }
    // 500 is retried with back-off; a fake clock keeps the test fast.
    vi.useFakeTimers()
    try {
      const pass = syncPrivateRepoSummaries({
        db,
        summaries: [bare],
        metadataSource: source,
      })
      await vi.runAllTimersAsync()
      const totals = await pass
      expect(totals).toMatchObject({ deleted: 1, metadataFallbacks: 1 })
    } finally {
      vi.useRealTimers()
    }
    expect(db.deletedParams.flat()).toContain(removedId)
    expect(order[0]).toBe('delete')
    expect(order.some((step) => step.startsWith('fetch '))).toBe(true)
  })

  it('starts no metadata read once the run is aborted, after the sweep', async () => {
    embedChunksMock.mockClear()
    const { fetchMock } = stubGithub({})
    const removedId = privateRepoSummaryDocId('sample-removed')
    const db = createFakeDb([
      { doc_id: removedId, title: 'sample-removed (private repository)' },
    ])
    const controller = new AbortController()
    controller.abort()

    await expect(
      syncPrivateRepoSummaries({
        db,
        summaries: [bare, other],
        metadataSource: source,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(db.deletedParams.flat()).toContain(removedId)
  })

  it('writes nothing when the run is aborted during a store read', async () => {
    embedChunksMock.mockClear()
    // The stored row matches the content but not the citation, so the pass
    // would update metadata after reading it.
    const drifted = { ...storedRowFor(entry), source_url: '/articles/old' }
    const db = createFakeDb([], {
      [privateRepoSummaryDocId(entry.name)]: [drifted],
    })
    const controller = new AbortController()
    const execute = db.execute
    db.execute = async (query: unknown) => {
      const result = await execute(query)
      const last = db.statements[db.statements.length - 1]
      if (last.includes('SELECT') && last.includes('chunk_index')) {
        controller.abort()
      }
      return result
    }

    await expect(
      syncPrivateRepoSummaries({
        db,
        summaries: [entry],
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(
      db.statements.some((text) => /INSERT|UPDATE|DELETE/.test(text)),
    ).toBe(false)
    expect(embedChunksMock).not.toHaveBeenCalled()
  })

  it('writes nothing when the run is aborted during an embed', async () => {
    embedChunksMock.mockClear()
    const controller = new AbortController()
    embedChunksMock.mockImplementationOnce(async (values) => {
      controller.abort()
      return values.map(() => new Array(1536).fill(0.001))
    })
    const db = createFakeDb()

    await expect(
      syncPrivateRepoSummaries({
        db,
        summaries: [entry],
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(
      db.statements.some((text) => /INSERT|UPDATE|DELETE/.test(text)),
    ).toBe(false)
  })

  it('reads metadata on a dry run but writes nothing', async () => {
    embedChunksMock.mockClear()
    const { fetchMock } = stubGithub({
      'sample-bare': { description: 'From GitHub.', topics: [] },
    })
    const db = createFakeDb()

    const totals = await syncPrivateRepoSummaries({
      db,
      summaries: [bare],
      metadataSource: source,
      dryRun: true,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(totals).toMatchObject({ written: 1, metadataFetched: 1 })
    expect(embedChunksMock).not.toHaveBeenCalled()
    expect(
      db.statements.some((text) => /INSERT|UPDATE|DELETE/.test(text)),
    ).toBe(false)
  })
})

describe('resolvePrivateMetadataSource', () => {
  it('is null without the token, so the pass reads nothing', () => {
    expect(resolvePrivateMetadataSource({})).toBeNull()
    expect(
      resolvePrivateMetadataSource({ [PRIVATE_METADATA_TOKEN_ENV]: '  ' }),
    ).toBeNull()
  })

  it('never takes the public sync’s token', () => {
    expect(
      resolvePrivateMetadataSource({
        GITHUB_TOKEN: 'public',
        CORVUS_GITHUB_SYNC_TOKEN: 'public-pat',
      }),
    ).toBeNull()
    expect(
      resolvePrivateMetadataSource({ [PRIVATE_METADATA_TOKEN_ENV]: 'private' })
        ?.token,
    ).toBe('private')
  })

  it('resolves the owner from the same environment it is given', () => {
    expect(
      resolvePrivateMetadataSource({
        [PRIVATE_METADATA_TOKEN_ENV]: 'private',
        CORVUS_GITHUB_OWNER: 'someone-else',
      })?.owner,
    ).toBe('someone-else')
  })
})

describe('mergePrivateRepoMetadata', () => {
  it('keeps the owner’s name, blurb and publicUrl and carries nothing else', () => {
    const merged = mergePrivateRepoMetadata(
      {
        name: 'sample',
        blurb: 'Owner blurb.',
        publicUrl: '/articles/sample',
        readme: 'never',
      } as PrivateRepoSummary & { readme: string },
      { description: 'GitHub line.', topics: ['t'] },
    )
    expect(merged).toEqual({
      name: 'sample',
      description: 'GitHub line.',
      topics: ['t'],
      blurb: 'Owner blurb.',
      publicUrl: '/articles/sample',
    })
  })
})
