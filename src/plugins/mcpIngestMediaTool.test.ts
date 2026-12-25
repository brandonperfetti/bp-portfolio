// @vitest-environment node
import type {
  CollectionConfig,
  Config,
  Field,
  PayloadHandler,
  PayloadRequest,
  SanitizedConfig,
} from 'payload'

import { getLocalI18n, sanitizeConfig } from 'payload'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import { plugins } from '@/plugins'

import { MCP_ENDPOINT_PATH } from './bufferMcpResponses'
import {
  defaultMcpCustomToolsOff,
  MCP_CUSTOM_TOOL_GROUP,
} from './mcpCustomToolDefaults'
import {
  INGEST_MEDIA_NOT_STAFF_ERROR,
  INGEST_MEDIA_TOOL_NAME,
  ingestMediaTool,
} from './mcpIngestMediaTool'

/**
 * Pins for the `ingestMedia` MCP tool (#241).
 *
 * The authority is the real plugin chain, built as in
 * `limitMcpRequests.test.ts`: the exported `plugins` list, applied and
 * sanitized as Payload does, so a call goes through the real
 * `@payloadcms/plugin-mcp` handler, `mcp-handler` and the SDK. Only the
 * database and the source fetch are stubbed. That is what proves the three
 * things a unit test of the handler cannot: the parameter shape (built with
 * zod 3 beside an app on zod 4) is one the SDK accepts and validates with,
 * the per-key tick decides whether the tool exists at all, and the column's
 * default is off.
 */

const MCP_URL = 'http://localhost:3000/api/mcp'
const SECRET = 'test-secret-not-real'
const API_KEY = 'synthetic-mcp-key-for-tests'
const SOURCE =
  'https://res.cloudinary.com/dgwdyrmsn/image/upload/v1/bp-portfolio/images/articles/my-post/cover-A.png'
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])

// `mcp-handler` does not await its own request handler, so a failure that
// reaches it surfaces only as an unhandled rejection. No test may leave one.
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason)
}
beforeAll(() => {
  process.on('unhandledRejection', onUnhandled)
})
afterAll(() => {
  process.off('unhandledRejection', onUnhandled)
})
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 25))
  const seen = unhandled.splice(0)
  expect(seen).toEqual([])
  vi.unstubAllGlobals()
})

// Every collection `mcpPlugin` enables in `src/plugins/index.ts`, plus the
// auth collection API keys belong to: the handler builds a JSON schema for
// each enabled slug on every request.
const STUB_SLUGS = [
  'posts',
  'pages',
  'projects',
  'tech-stack',
  'uses',
  'categories',
  'tags',
  'work-history',
  'media',
]

type Chain = { config: SanitizedConfig; keyIndex: string; post: PayloadHandler }
let chain: Promise<Chain> | undefined

const realChain = (): Promise<Chain> => {
  chain ??= (async () => {
    const sorted = [...plugins].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    let config = {
      admin: { user: 'users' },
      collections: [
        { auth: true, fields: [], slug: 'users' },
        ...STUB_SLUGS.map((slug): CollectionConfig => ({
          fields: [{ name: 'title', type: 'text' }],
          slug,
        })),
      ],
      secret: SECRET,
    } as unknown as Config
    for (const plugin of sorted) config = await plugin(config)
    const sanitized = await sanitizeConfig(config)
    const posts = (sanitized.endpoints || []).filter(
      (e) => e.path === MCP_ENDPOINT_PATH && e.method === 'post',
    )
    expect(posts).toHaveLength(1)

    // Build the synthetic key record as Payload does when saving an API key.
    // The MCP endpoint still has to query by the exact index to find the row.
    const collection = sanitized.collections.find(
      (entry) => entry.slug === 'payload-mcp-api-keys',
    )
    const field = collection?.fields.find(
      (entry): entry is Extract<Field, { type: 'text' }> =>
        entry.type === 'text' && entry.name === 'apiKeyIndex',
    )
    const setIndex = field?.hooks?.beforeValidate?.[0]
    if (!collection || !field || !setIndex) {
      throw new Error('Missing the Payload API key index hook')
    }
    const data = { apiKey: API_KEY }
    const keyIndex: unknown = await setIndex({
      blockData: undefined,
      collection,
      context: {},
      data,
      field,
      global: null,
      indexPath: [],
      operation: 'create',
      path: ['apiKeyIndex'],
      req: { payload: { secret: SECRET } } as PayloadRequest,
      schemaPath: ['apiKeyIndex'],
      siblingData: data,
      siblingFields: collection.fields,
    })
    if (typeof keyIndex !== 'string' || !keyIndex) {
      throw new Error('Payload did not generate an index for the synthetic key')
    }
    return { config: sanitized, keyIndex, post: posts[0].handler }
  })()
  return chain
}

const createMock = vi.fn()
const findByIDMock = vi.fn()
const fetchMock = vi.fn()

beforeEach(() => {
  createMock.mockReset().mockResolvedValue({ id: 99 })
  findByIDMock.mockReset().mockResolvedValue({
    filename: 'my-post-cover-A-Zq1x.png',
    id: 99,
    url: 'https://store.example/my-post-cover-A-Zq1x.png',
  })
  fetchMock
    .mockReset()
    .mockImplementation(
      async () =>
        new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    )
  vi.stubGlobal('fetch', fetchMock)
})

type KeyGrants = Record<string, unknown>

/**
 * One JSON-RPC message through the real `POST /api/mcp`, as the key whose
 * document carries `grants`. The stubbed database finds that key only by the
 * index generated by Payload for the synthetic key.
 */
const rpc = async (
  message: Record<string, unknown>,
  grants: KeyGrants,
  url = MCP_URL,
) => {
  const { config, keyIndex, post } = await realChain()
  const find = vi.fn(
    async (args: { where: { apiKeyIndex: { equals: string } } }) => ({
      docs:
        args.where.apiKeyIndex.equals === keyIndex
          ? [{ id: 1, user: { email: 'mcp@example.test', id: 7 }, ...grants }]
          : [],
    }),
  )
  const payload = {
    config,
    create: createMock,
    db: { defaultIDType: 'number' },
    find,
    findByID: findByIDMock,
    logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    secret: SECRET,
  }
  const request = new Request(url, {
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', ...message }),
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${API_KEY}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  })
  const i18n = await getLocalI18n({ config, language: 'en' })
  const req = Object.assign(request, { i18n, payload })
  const response = await post(req as unknown as PayloadRequest)
  expect(response.status).toBe(200)
  const text = await response.text()
  // Streamable HTTP answers as JSON or as one server-sent event.
  const data = text
    .split('\n')
    .find((line) => line.startsWith('data: '))
    ?.slice('data: '.length)
  return JSON.parse(data ?? text) as {
    error?: { code: number; message: string }
    id: number
    result?: {
      content?: { text: string; type: string }[]
      isError?: boolean
      tools?: {
        description?: string
        inputSchema: {
          properties?: Record<string, { description?: string; type?: string }>
          required?: string[]
        }
        name: string
      }[]
    }
  }
}

const TICKED: KeyGrants = { [MCP_CUSTOM_TOOL_GROUP]: { ingestMedia: true } }
const UNTICKED: KeyGrants = { [MCP_CUSTOM_TOOL_GROUP]: { ingestMedia: false } }
/** A key row from before the column existed, or one the read left bare. */
const NO_GROUP: KeyGrants = {}

const call = (args: unknown, grants: KeyGrants, url?: string) =>
  rpc(
    {
      method: 'tools/call',
      params: { arguments: args, name: INGEST_MEDIA_TOOL_NAME },
    },
    grants,
    url,
  )

describe('ingestMedia: the per-key grant', () => {
  it('is a checkbox named for the tool, and it defaults to off', async () => {
    const { config } = await realChain()
    const keys = config.collections.find(
      (collection) => collection.slug === 'payload-mcp-api-keys',
    )
    expect(keys).toBeDefined()
    const groups: Field[] = []
    const walk = (fields: Field[]) => {
      for (const field of fields) {
        if (field.type === 'group' && 'name' in field) groups.push(field)
        if ('fields' in field) walk(field.fields)
      }
    }
    walk(keys!.fields)
    const tools = groups.find(
      (field) => 'name' in field && field.name === MCP_CUSTOM_TOOL_GROUP,
    )
    expect(tools && 'fields' in tools && tools.fields).toMatchObject([
      { defaultValue: false, name: 'ingestMedia', type: 'checkbox' },
    ])
  })

  it('lists the tool for a key that has it ticked, with both parameters required', async () => {
    const { result } = await rpc({ method: 'tools/list' }, TICKED)
    const tool = result?.tools?.find(
      (entry) => entry.name === INGEST_MEDIA_TOOL_NAME,
    )
    expect(tool).toBeDefined()
    expect(tool!.description).toContain('res.cloudinary.com')
    expect(Object.keys(tool!.inputSchema.properties ?? {}).sort()).toEqual([
      'alt',
      'url',
    ])
    expect(tool!.inputSchema.properties).toMatchObject({
      alt: { type: 'string' },
      url: { type: 'string' },
    })
    expect([...(tool!.inputSchema.required ?? [])].sort()).toEqual([
      'alt',
      'url',
    ])
  }, 20_000)

  it.each([
    ['unticked', UNTICKED],
    ['with no tool group at all', NO_GROUP],
  ])(
    'does not list the tool for a key %s',
    async (_, grants) => {
      const { result } = await rpc({ method: 'tools/list' }, grants)
      expect((result?.tools ?? []).map((entry) => entry.name)).not.toContain(
        INGEST_MEDIA_TOOL_NAME,
      )
    },
    20_000,
  )

  it.each([
    ['unticked', UNTICKED],
    ['with no tool group at all', NO_GROUP],
  ])(
    'refuses a call from a key %s before anything is fetched',
    async (_, grants) => {
      const answer = await call({ alt: 'Cover', url: SOURCE }, grants)

      const refused = answer.error
        ? answer.error.message
        : answer.result?.isError
          ? answer.result.content?.[0]?.text
          : undefined
      expect(refused).toMatch(/not found/i)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(createMock).not.toHaveBeenCalled()
    },
    20_000,
  )
})

describe('ingestMedia: a call from a ticked key', () => {
  it('fetches the source, creates one Media row and answers with id, url and filename', async () => {
    const answer = await call({ alt: 'Cover for my post', url: SOURCE }, TICKED)

    expect(answer.error).toBeUndefined()
    expect(answer.result?.isError).toBeFalsy()
    const text = answer.result?.content?.[0]?.text ?? ''
    const json = /```json\n(.+)\n```/.exec(text)?.[1]
    expect(JSON.parse(json ?? 'null')).toEqual({
      filename: 'my-post-cover-A-Zq1x.png',
      id: 99,
      url: 'https://store.example/my-post-cover-A-Zq1x.png',
    })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [target, init] = fetchMock.mock.calls[0]
    expect(String(target)).toBe(SOURCE)
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)

    expect(createMock).toHaveBeenCalledOnce()
    const args = createMock.mock.calls[0][0]
    expect(Object.keys(args).sort()).toEqual(['collection', 'data', 'file'])
    expect(args.collection).toBe('media')
    expect(args.data).toEqual({ alt: 'Cover for my post' })
    expect(args.file.mimetype).toBe('image/png')
    expect(args.file.name).toBe('my-post-cover-A.png')
  }, 20_000)

  it('gives the create nothing from the MCP request, whatever its query string says', async () => {
    const answer = await call(
      { alt: 'Cover', url: SOURCE },
      TICKED,
      `${MCP_URL}?uploadEdits[crop][width]=1&draft=true&depth=9`,
    )

    expect(answer.result?.isError).toBeFalsy()
    const args = createMock.mock.calls[0][0]
    expect(Object.keys(args).sort()).toEqual(['collection', 'data', 'file'])
    expect(args.data).toEqual({ alt: 'Cover' })
    expect(findByIDMock).toHaveBeenCalledExactlyOnceWith({
      collection: 'media',
      depth: 0,
      id: 99,
    })
  }, 20_000)

  it.each([
    ['another host', 'https://evil.example/a.png'],
    ['plain http', 'http://res.cloudinary.com/demo/a.png'],
    ['a private address', 'https://169.254.169.254/latest/meta-data'],
  ])(
    'answers a tool error for %s, with nothing fetched',
    async (_, url) => {
      const answer = await call({ alt: 'Cover', url }, TICKED)

      expect(answer.result?.isError).toBe(true)
      expect(answer.result?.content?.[0]?.text).toContain(
        'url host must be one of: res.cloudinary.com',
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(createMock).not.toHaveBeenCalled()
    },
    20_000,
  )

  it('answers a tool error for another Cloudinary account before fetching', async () => {
    const answer = await call(
      {
        alt: 'Cover',
        url: 'https://res.cloudinary.com/another-cloud/image/upload/cover.png',
      },
      TICKED,
    )

    expect(answer.result?.isError).toBe(true)
    expect(answer.result?.content?.[0]?.text).toContain(
      'url must use the BP Portfolio Cloudinary account',
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  }, 20_000)

  it('answers a tool error when the source bytes are not an image', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          headers: { 'content-type': 'image/png' },
        }),
    )
    const answer = await call({ alt: 'Cover', url: SOURCE }, TICKED)

    expect(answer.result?.isError).toBe(true)
    expect(answer.result?.content?.[0]?.text).toContain(
      'source bytes are not a PNG, JPEG, GIF, WebP or AVIF image',
    )
    expect(createMock).not.toHaveBeenCalled()
  }, 20_000)

  it.each([
    ['no alt', { url: SOURCE }],
    ['no url', { alt: 'Cover' }],
    ['a url that is not a string', { alt: 'Cover', url: 42 }],
  ])(
    'is refused by the SDK for %s, before the handler runs',
    async (_, args) => {
      const answer = await call(args, TICKED)

      const refused = answer.error
        ? answer.error.message
        : answer.result?.isError
          ? answer.result.content?.[0]?.text
          : undefined
      expect(refused).toMatch(/input validation error: invalid arguments/i)
      expect(fetchMock).not.toHaveBeenCalled()
      expect(createMock).not.toHaveBeenCalled()
    },
    20_000,
  )
})

describe('ingestMedia: the handler', () => {
  type Handler = (
    args: { alt: string; url: string },
    req: PayloadRequest,
    extra: unknown,
  ) => Promise<{ content: { text: string; type: string }[] }>
  const handler = ingestMediaTool.handler as unknown as Handler

  const reqFor = (user: unknown) =>
    ({
      payload: {
        create: createMock,
        findByID: findByIDMock,
        logger: { error: vi.fn() },
      },
      user,
    }) as unknown as PayloadRequest

  it.each([
    ['no user', null],
    [
      'a principal of the key collection',
      { collection: 'payload-mcp-api-keys', id: 1 },
    ],
    ['a user with no collection', { id: 7 }],
  ])('refuses %s before anything is fetched', async (_, user) => {
    await expect(
      handler({ alt: 'Cover', url: SOURCE }, reqFor(user), {}),
    ).rejects.toThrow(INGEST_MEDIA_NOT_STAFF_ERROR)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createMock).not.toHaveBeenCalled()
  })

  it('names the created id when the read-back fails, so the caller does not ingest twice', async () => {
    findByIDMock.mockRejectedValue(new Error('connection reset'))
    await expect(
      handler(
        { alt: 'Cover', url: SOURCE },
        reqFor({ collection: 'users', id: 7 }),
        {},
      ),
    ).rejects.toThrow(
      'media created, but reading it back failed: look it up by id (media id 99)',
    )
  })

  it('throws the fixed text when the create is rejected, never the cause', async () => {
    createMock.mockRejectedValue(
      new Error('insert failed: connection to 10.0.0.7:5432 refused'),
    )
    await expect(
      handler(
        { alt: 'Cover', url: SOURCE },
        reqFor({ collection: 'users', id: 7 }),
        {},
      ),
    ).rejects.toThrow(/^media creation rejected \(unsupported type\?\)$/)
  })
})

describe('defaultMcpCustomToolsOff', () => {
  const checkbox = (name: string): Field => ({
    defaultValue: true,
    name,
    type: 'checkbox',
  })
  const keysCollection = (fields: Field[]): CollectionConfig => ({
    fields,
    slug: 'payload-mcp-api-keys',
  })
  const toolsPanel = (fields: Field[]): Field => ({
    fields: [
      { fields, label: false, name: MCP_CUSTOM_TOOL_GROUP, type: 'group' },
    ],
    label: 'Tools',
    type: 'collapsible',
  })

  it('turns every custom-tool checkbox off, and leaves other fields alone', () => {
    const other = checkbox('find')
    const collection = keysCollection([
      { fields: [other], name: 'posts', type: 'group' },
      toolsPanel([checkbox('ingestMedia'), checkbox('anotherTool')]),
    ])

    const result = defaultMcpCustomToolsOff(['ingestMedia'])(collection)

    expect(result).toBe(collection)
    expect(other).toMatchObject({ defaultValue: true })
    expect(result.fields[1]).toMatchObject({
      fields: [
        {
          fields: [
            { defaultValue: false, name: 'ingestMedia' },
            { defaultValue: false, name: 'anotherTool' },
          ],
        },
      ],
    })
  })

  it('throws when the plugin no longer builds the group', () => {
    expect(() =>
      defaultMcpCustomToolsOff(['ingestMedia'])(
        keysCollection([{ name: 'label', type: 'text' }]),
      ),
    ).toThrow(/no "payload-mcp-tool" group/)
  })

  it('throws when a named tool has no checkbox', () => {
    expect(() =>
      defaultMcpCustomToolsOff(['ingestMedia', 'missingTool'])(
        keysCollection([toolsPanel([checkbox('ingestMedia')])]),
      ),
    ).toThrow(/no checkbox for missingTool/)
  })

  it('throws when the group holds something other than a checkbox', () => {
    expect(() =>
      defaultMcpCustomToolsOff(['ingestMedia'])(
        keysCollection([toolsPanel([{ name: 'ingestMedia', type: 'text' }])]),
      ),
    ).toThrow(/expected only checkboxes/)
  })
})
