import type { CollectionConfig, Field } from 'payload'

/** The group `@payloadcms/plugin-mcp` puts custom-tool checkboxes in. */
export const MCP_CUSTOM_TOOL_GROUP = 'payload-mcp-tool'

const findToolGroup = (
  fields: Field[],
): Extract<Field, { type: 'group' }> | undefined => {
  for (const field of fields) {
    if (
      field.type === 'group' &&
      'name' in field &&
      field.name === MCP_CUSTOM_TOOL_GROUP
    ) {
      return field
    }
    if (field.type === 'collapsible' || field.type === 'row') {
      const nested = findToolGroup(field.fields)
      if (nested) return nested
    }
  }
  return undefined
}

/**
 * Make every custom MCP tool off until someone ticks it on a key (#241).
 *
 * @remarks `@payloadcms/plugin-mcp` 3.94.2 builds a custom tool's per-key
 * checkbox with `defaultValue: true`, where its collection checkboxes default
 * to `false`. Left alone, the column would be `boolean DEFAULT true`: every
 * existing key would gain the tool when the migration runs, and every new key
 * would start with it. This sets the default to `false`, which is what the
 * key posture in `docs/SECURITY.md` promises ("new permissions default to
 * unchecked") and what the #241 decision assumed.
 *
 * It throws when the plugin's field tree is not the one it knows, so a plugin
 * upgrade that moves or renames the group cannot quietly bring back the open
 * default.
 *
 * @param toolNames - The custom tools registered in `mcp.tools`, by name.
 * @returns The plugin's `overrideApiKeyCollection` callback.
 */
export const defaultMcpCustomToolsOff =
  (toolNames: readonly string[]) =>
  (collection: CollectionConfig): CollectionConfig => {
    const group = findToolGroup(collection.fields)
    if (!group) {
      throw new Error(
        `defaultMcpCustomToolsOff: no "${MCP_CUSTOM_TOOL_GROUP}" group on the MCP API keys collection from @payloadcms/plugin-mcp; custom tools would default to enabled on every key (#241)`,
      )
    }

    const seen = new Set<string>()
    for (const field of group.fields) {
      if (field.type !== 'checkbox') {
        throw new Error(
          `defaultMcpCustomToolsOff: expected only checkboxes in "${MCP_CUSTOM_TOOL_GROUP}", found a ${field.type} field (#241)`,
        )
      }
      field.defaultValue = false
      seen.add(field.name)
    }

    const missing = toolNames.filter((name) => !seen.has(name))
    if (missing.length > 0) {
      throw new Error(
        `defaultMcpCustomToolsOff: no checkbox for ${missing.join(', ')} in "${MCP_CUSTOM_TOOL_GROUP}"; that tool's default is unknown (#241)`,
      )
    }

    return collection
  }
