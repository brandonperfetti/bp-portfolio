import type { MCPPluginConfig } from '@payloadcms/plugin-mcp'
// The plugin's `parameters` contract uses zod 3. Build the shape from the
// app's `zod/v3` compatibility entry to match that contract.
import { z } from 'zod/v3'

import { isStaff } from '@/access/authenticated'
import { ingestMediaFromUrl } from '@/lib/media/ingestMediaFromUrl'

/** One entry of the plugin's `mcp.tools`. */
export type McpCustomTool = NonNullable<
  NonNullable<MCPPluginConfig['mcp']>['tools']
>[number]

/** The tool's name: the MCP tool id and the per-key checkbox field name. */
export const INGEST_MEDIA_TOOL_NAME = 'ingestMedia'

/** Refusal for a request whose principal is not a CMS account. */
export const INGEST_MEDIA_NOT_STAFF_ERROR =
  'ingestMedia needs an MCP API key that belongs to a CMS account'

/**
 * The tool's input, as a raw zod 3 shape.
 *
 * @remarks Cast, not assigned: this shape is typed by zod 4's `zod/v3` copy
 * and the plugin's type by zod 3.25, and comparing the two copies
 * structurally overruns the compiler's depth limit (TS2589). The pairing is
 * proven at run time instead: `mcpIngestMediaTool.test.ts` drives a real
 * `tools/call` through the plugin and the SDK.
 */
const INGEST_MEDIA_PARAMETERS = {
  url: z
    .string()
    .describe(
      'HTTPS URL on res.cloudinary.com under the BP Portfolio Cloudinary account. No redirects.',
    ),
  alt: z.string().describe('Alt text for the image. Required.'),
} as unknown as McpCustomTool['parameters']

/**
 * `ingestMedia { url, alt }`: create a Media row from an image URL, for a
 * caller that holds only an MCP API key (#241).
 *
 * @remarks The same ingest as `POST /api/media/ingest`, with the same rails
 * (`ingestMediaFromUrl`). The plugin registers the tool for a request only
 * when that key's `payload-mcp-tool.ingestMedia` box is ticked, so an unticked
 * key never reaches this handler. The grant is separate from the key's
 * `media` boxes: a ticked key creates Media through this tool whatever those
 * say.
 *
 * The create runs as the route's does, on the Local API with its default
 * access, and without the MCP `req`: Payload reads `req.query.uploadEdits` on
 * an upload, so passing the request through would let a query string on the
 * MCP URL crop or resize the ingest.
 *
 * A refusal is thrown, not returned: the MCP SDK turns a throw into a result
 * with `isError: true` and the message as its text, and the plugin's result
 * type has no other way to flag a failure. The caller gets an explicit
 * authorization refusal or the shared ingest error, with the Media id if
 * creation succeeded but its read-back failed.
 *
 * The description below is also the checkbox's help text in /admin and is
 * emitted into `src/payload-types.ts`: rewording it needs
 * `pnpm generate:types`.
 */
export const ingestMediaTool: McpCustomTool = {
  name: INGEST_MEDIA_TOOL_NAME,
  description:
    'Create a Media document from an image URL. Use an HTTPS URL on res.cloudinary.com under the BP Portfolio Cloudinary account. The image must be a PNG, JPEG, GIF, WebP or AVIF of at most 12 MB. Returns the stored id, url and filename. Attach the image by id.',
  parameters: INGEST_MEDIA_PARAMETERS,
  handler: async (args, req) => {
    if (!isStaff(req.user)) throw new Error(INGEST_MEDIA_NOT_STAFF_ERROR)

    const result = await ingestMediaFromUrl({
      alt: args.alt,
      getPayload: () => req.payload,
      url: args.url,
    })

    if (!result.ok) {
      throw new Error(
        result.media
          ? `${result.error} (media id ${result.media.id})`
          : result.error,
      )
    }

    return {
      content: [
        {
          type: 'text',
          text: `Media created from the source URL. Attach it by id.\n\`\`\`json\n${JSON.stringify(result.media)}\n\`\`\``,
        },
      ],
    }
  },
}
