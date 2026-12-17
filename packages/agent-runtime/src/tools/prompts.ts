import { toolParams } from '@codebuff/common/tools/list'
import { codeSearchDisplayVariants } from '@codebuff/common/tools/params/tool/code-search'
import { readFilesDisplayVariants } from '@codebuff/common/tools/params/tool/read-files'
import { AVAILABLE_SKILLS_PLACEHOLDER } from '@codebuff/common/tools/params/tool/skill'
import { formatAvailableSkillsXml } from '@codebuff/common/util/skills'
import type z from 'zod/v4'

import { cloneDeepKeepingZod } from '../util/zod-safe-clone'
import { ensureZodSchema, serveInputSchema } from './serve-input-schema'

import type { ToolName } from '@codebuff/common/tools/constants'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { SkillsMap } from '@codebuff/common/types/skill'
import type { CustomToolDefinitions } from '@codebuff/common/util/file'
import type { ToolSet } from 'ai'

// Re-exported for existing consumers (tool-executor.ts, tests).
export { ensureZodSchema }

// The legacy XML tool-instruction builders that used to live here
// (getToolsInstructions and friends, ADR-47) are gone: tools reach the model
// exclusively through native schemas built by getToolSet().

const readStyleDisplayVariants: Partial<
  Record<ToolName, { legacy: DisplayVariant; windowed: DisplayVariant }>
> = {
  read_files: readFilesDisplayVariants,
  code_search: codeSearchDisplayVariants,
}

type DisplayVariant = { description: string; inputSchema: z.ZodType }

export async function getToolSet(params: {
  toolNames: string[]
  windowedFileReads: boolean
  additionalToolDefinitions: () => Promise<CustomToolDefinitions>
  agentTools: ToolSet
  skills: SkillsMap
  logger?: Logger
}): Promise<ToolSet> {
  const {
    toolNames,
    windowedFileReads,
    additionalToolDefinitions,
    agentTools,
    skills,
    logger,
  } = params

  // Generate available skills XML for the skill tool description
  const availableSkillsXml = formatAvailableSkillsXml(skills)
  const toolSet: ToolSet = {}
  for (const toolName of toolNames) {
    if (toolName in toolParams) {
      const baseToolDef = toolParams[toolName as ToolName]
      const displayVariants = readStyleDisplayVariants[toolName as ToolName]
      const toolDef = displayVariants
        ? {
            ...baseToolDef,
            ...(windowedFileReads
              ? displayVariants.windowed
              : displayVariants.legacy),
          }
        : baseToolDef

      // For the skill tool, replace the placeholder with actual available skills
      if (toolName === 'skill' && availableSkillsXml) {
        let description = toolDef.description ?? ''
        description = description.replace(
          AVAILABLE_SKILLS_PLACEHOLDER,
          availableSkillsXml,
        )
        toolSet[toolName] = {
          ...toolDef,
          description,
        }
      } else if (toolName === 'skill') {
        // Explicitly state no skills are available
        let description = toolDef.description ?? ''
        description = description.replace(
          AVAILABLE_SKILLS_PLACEHOLDER,
          'There are no skills available. Do not use this tool because there are no skills to load.',
        )
        toolSet[toolName] = {
          ...toolDef,
          description,
        }
      } else {
        toolSet[toolName] = toolDef
      }
    }
  }

  const toolDefinitions = await additionalToolDefinitions()
  for (const [toolName, toolDefinition] of Object.entries(toolDefinitions)) {
    const clonedDef = cloneDeepKeepingZod(toolDefinition)
    // Custom/MCP tool inputSchema is typically a raw JSON Schema object (or a
    // Zod schema for in-process custom tools). Serve raw JSON Schema verbatim
    // so the model sees every declared property/type/required field. Use the
    // pre-clone reference: serveInputSchema does not mutate it, and stable
    // identity keeps the compiled-schema cache warm across steps.
    const safeSchema = serveInputSchema(toolDefinition.inputSchema, {
      name: toolName,
      logger,
    })
    toolSet[toolName] = {
      ...clonedDef,
      inputSchema: safeSchema,
    } as (typeof toolSet)[string]
  }

  // Add agent tools (agents as direct tool calls)
  for (const [toolName, toolDefinition] of Object.entries(agentTools)) {
    toolSet[toolName] = toolDefinition
  }

  return toolSet
}
