import { publicPathFor } from '@/fields/slug/slugPaths'
import type { CmsArticleBlock, CmsRichText } from '@/lib/cms/types'

type LexicalNode = {
  type?: string
  [key: string]: unknown
}

const textToRichText = (node: LexicalNode): CmsRichText => {
  const format = typeof node.format === 'number' ? node.format : 0
  return {
    plainText: String(node.text ?? ''),
    annotations: {
      bold: Boolean(format & 1),
      italic: Boolean(format & 2),
      strikethrough: Boolean(format & 4),
      underline: Boolean(format & 8),
      code: Boolean(format & 16),
    },
  }
}

/**
 * The href a Lexical link node renders at, or `undefined` for no link.
 *
 * @param fields - The link node's `fields`.
 *
 * @remarks Payload's LinkFeature stores a custom link as `url` and an internal
 * one as `doc: { relationTo, value }` with no `url` (#359, case 2). An internal
 * link resolves through the target's current public path, the same rule
 * `resolveCmsHref` (`src/components/cms/CMSLink.tsx`) applies to link fields,
 * so a placed post or a nested page links where it is actually served. Two
 * shapes render no link: a bare id, which is how a read with access control
 * returns a target it cannot see (a draft), and a populated target whose
 * `_status` is not `published`, which a trusted read (`getGatedPostContent`)
 * can return; that read asks for `_status` explicitly, because a populated
 * target without one (the collections' `defaultPopulate` omits it) is taken
 * as published, the shape every access-enforced read returns. Either would otherwise point at a URL that serves nothing; the
 * text still renders. When the target is published, the cached reader is
 * refreshed by the other collection's tag (`docs/ARCHITECTURE.md` § Caching).
 */
const hrefFor = (fields: Record<string, unknown>): string | undefined => {
  if (fields.linkType !== 'internal') {
    return typeof fields.url === 'string' && fields.url ? fields.url : undefined
  }
  const doc = fields.doc as
    { relationTo?: unknown; value?: unknown } | null | undefined
  const value = doc?.value
  if (typeof doc?.relationTo !== 'string') return undefined
  if (typeof value !== 'object' || value === null) return undefined
  const status = (value as { _status?: unknown })._status
  if (status !== undefined && status !== 'published') return undefined
  return publicPathFor(doc.relationTo, value) ?? undefined
}

const inlineToRichText = (children: LexicalNode[] = []): CmsRichText[] => {
  const out: CmsRichText[] = []
  for (const child of children) {
    if (child.type === 'text') {
      out.push(textToRichText(child))
    } else if (child.type === 'linebreak') {
      out.push({ plainText: '\n' })
    } else if (child.type === 'link' || child.type === 'autolink') {
      const href = hrefFor((child.fields ?? {}) as Record<string, unknown>)
      for (const inner of (child.children as LexicalNode[]) ?? []) {
        if (inner.type === 'text') {
          out.push({ ...textToRichText(inner), href })
        } else if (inner.type === 'linebreak') {
          out.push({ plainText: '\n' })
        }
      }
    } else if (Array.isArray(child.children)) {
      out.push(...inlineToRichText(child.children as LexicalNode[]))
    }
  }
  return out
}

let autoId = 0
const block = (
  type: string,
  rest: Partial<CmsArticleBlock> = {},
): CmsArticleBlock => ({
  id: `lexical-${++autoId}`,
  type,
  ...rest,
})

/**
 * Convert Payload Lexical rich text into the v3 `CmsArticleBlock[]` shape.
 *
 * @remarks Bridge for the retained v3 rendering pipeline (`ArticleBody`,
 * markdown export, search text). Handles the node types the migration
 * produces; unknown nodes degrade to paragraphs of their inline text.
 * TODO(brandon): retire alongside the v3 block renderer if we move article
 * bodies to a native Lexical renderer in a later polish pass.
 *
 * Embedded blocks (`type: 'block'`) are mapped by their `blockType`: `code`
 * and `banner` from the page-builder Prose editor, plus `mediaBlock` — the
 * one media node a Posts body can embed (`Banner`, `Code`, `MediaBlock` are
 * the Posts editor's `BlocksFeature`). `mediaBlock` maps to an `image` block
 * exactly as a bare `upload` node does, which settles #44's #45: without this
 * case an embedded media block rendered nothing in article bodies. The Prose
 * *block* editor deliberately omits `mediaBlock` (see `Prose/config.ts`), so
 * this case is reached only by Posts content, never by a page's prose block.
 */
export const lexicalToBlocks = (content: unknown): CmsArticleBlock[] => {
  const root = (content as { root?: { children?: LexicalNode[] } } | null)?.root
  if (!root?.children) return []
  const out: CmsArticleBlock[] = []

  const walk = (nodes: LexicalNode[]) => {
    for (const node of nodes) {
      switch (node.type) {
        case 'paragraph':
          out.push(
            block('paragraph', {
              richText: inlineToRichText(node.children as LexicalNode[]),
            }),
          )
          break
        case 'heading': {
          const tag = String(node.tag ?? 'h2')
          const type =
            tag === 'h1'
              ? 'heading_1'
              : tag === 'h3'
                ? 'heading_3'
                : 'heading_2'
          out.push(
            block(type, {
              richText: inlineToRichText(node.children as LexicalNode[]),
            }),
          )
          break
        }
        case 'list': {
          const listType = String(node.listType ?? 'bullet')
          for (const item of (node.children as LexicalNode[]) ?? []) {
            const itemType =
              listType === 'number'
                ? 'numbered_list_item'
                : listType === 'check'
                  ? 'to_do'
                  : 'bulleted_list_item'
            out.push(
              block(itemType, {
                richText: inlineToRichText(item.children as LexicalNode[]),
                ...(listType === 'check'
                  ? { checked: Boolean(item.checked) }
                  : {}),
              }),
            )
          }
          break
        }
        case 'quote':
          out.push(
            block('quote', {
              richText: inlineToRichText(node.children as LexicalNode[]),
            }),
          )
          break
        case 'horizontalrule':
          out.push(block('divider'))
          break
        case 'upload': {
          const value = node.value as
            { url?: string; alt?: string } | number | undefined
          if (value && typeof value === 'object' && value.url) {
            out.push(
              block('image', {
                url: value.url,
                caption: value.alt ? [{ plainText: value.alt }] : [],
              }),
            )
          }
          break
        }
        case 'block': {
          const fields = (node.fields ?? {}) as {
            blockType?: string
            code?: string
            language?: string
            content?: unknown
            style?: string
            media?: unknown
          }
          if (fields.blockType === 'code') {
            out.push(
              block('code', {
                richText: [{ plainText: String(fields.code ?? '') }],
                language: fields.language,
              }),
            )
          } else if (fields.blockType === 'banner') {
            out.push(
              block('callout', {
                richText: lexicalToBlocks(fields.content).flatMap(
                  (b) => b.richText ?? [],
                ),
              }),
            )
          } else if (fields.blockType === 'mediaBlock') {
            // #45: an embedded media block. Mirror the bare `upload` case —
            // emit an `image` block only when the upload is populated (a depth
            // that returns a bare ID leaves it out rather than rendering broken).
            const media = fields.media as
              { url?: string; alt?: string } | number | undefined
            if (media && typeof media === 'object' && media.url) {
              out.push(
                block('image', {
                  url: media.url,
                  caption: media.alt ? [{ plainText: media.alt }] : [],
                }),
              )
            }
          }
          break
        }
        default:
          if (Array.isArray(node.children)) {
            const richText = inlineToRichText(node.children as LexicalNode[])
            if (richText.some((r) => r.plainText.trim())) {
              out.push(block('paragraph', { richText }))
            }
          }
      }
    }
  }

  walk(root.children)
  return out
}
