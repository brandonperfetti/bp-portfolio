import { defaultRehypePlugins } from 'streamdown'
import { describe, expect, it } from 'vitest'

import { CORVUS_REHYPE_PLUGINS } from '@/components/corvus/replyMarkdown'

/**
 * #626: a Corvus reply's rehype list is Streamdown's defaults without
 * `rehype-harden`, taken from the real export, not a copy of it.
 */
describe('CORVUS_REHYPE_PLUGINS (#626)', () => {
  it('names the defaults it filters, so an upgrade that renames them fails here', () => {
    // If Streamdown renames `harden`, the filter would keep it silently.
    expect(Object.keys(defaultRehypePlugins)).toEqual([
      'raw',
      'sanitize',
      'undoubleClobberPrefix',
      'harden',
    ])
  })

  it('is raw, sanitize and undoubleClobberPrefix, the very entries Streamdown exports', () => {
    expect(CORVUS_REHYPE_PLUGINS).toHaveLength(3)
    expect(CORVUS_REHYPE_PLUGINS[0]).toBe(defaultRehypePlugins.raw)
    expect(CORVUS_REHYPE_PLUGINS[1]).toBe(defaultRehypePlugins.sanitize)
    expect(CORVUS_REHYPE_PLUGINS[2]).toBe(
      defaultRehypePlugins.undoubleClobberPrefix,
    )
  })

  it('leaves harden out', () => {
    const harden = defaultRehypePlugins.harden
    const hardenPlugin = Array.isArray(harden) ? harden[0] : harden
    for (const entry of CORVUS_REHYPE_PLUGINS) {
      const plugin = Array.isArray(entry) ? entry[0] : entry
      expect(plugin).not.toBe(hardenPlugin)
    }
  })
})
