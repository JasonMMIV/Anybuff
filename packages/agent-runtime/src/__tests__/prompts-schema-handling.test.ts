import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { asSchema, type ToolSet } from 'ai'
import { parseToolCall } from 'ai/internal'
import { describe, test, expect, mock } from 'bun:test'
import { convertJsonSchemaToZod } from 'zod-from-json-schema'
import { z } from 'zod/v4'

import { getMCPToolData } from '../mcp'
import {
  buildAgentToolInputSchema,
  buildAgentToolSet,
} from '../templates/prompts'
import { tryTransformAgentToolCall } from '../tools/tool-executor'
import { handleLookupAgentInfo } from '../tools/handlers/tool/lookup-agent-info'
import {
  ensureZodSchema,
  buildToolDescription,
  getToolSet,
} from '../tools/prompts'
import { serveInputSchema } from '../tools/serve-input-schema'
import { cloneDeepKeepingZod } from '../util/zod-safe-clone'

import type { AgentTemplate } from '../templates/types'

/** Create a mock logger using bun:test mock() for better test consistency */
const createMockLogger = () => ({
  debug: mock(() => {}),
  info: mock(() => {}),
  warn: mock(() => {}),
  error: mock(() => {}),
})

describe('Schema handling error recovery', () => {
  describe('ensureJsonSchemaCompatible in templates/prompts.ts', () => {
    test('handles schema that cannot be converted to JSON Schema', async () => {
      // Create a schema that will fail JSON Schema conversion
      // z.function() cannot be converted to JSON Schema
      const problematicSchema = z.function()

      const agentTemplate: AgentTemplate = {
        id: 'test-agent',
        displayName: 'Test Agent',
        spawnerPrompt: 'Test spawner prompt',
        model: 'gpt-4o-mini',
        inputSchema: {
          prompt: z.string().describe('A test prompt'),
          params: problematicSchema as unknown as z.ZodType<
            Record<string, unknown> | undefined
          >,
        },
        outputMode: 'last_message',
        includeMessageHistory: false,
        inheritParentSystemPrompt: false,
        mcpServers: {},
        toolNames: [],
        spawnableAgents: [],
        systemPrompt: '',
        instructionsPrompt: '',
        stepPrompt: '',
      }

      // buildAgentToolSet uses ensureJsonSchemaCompatible internally
      // It should not throw even with problematic schema
      const toolSet = await buildAgentToolSet({
        spawnableAgents: ['test-agent'],
        agentTemplates: { 'test-agent': agentTemplate },
        logger: createMockLogger(),
        apiKey: TEST_AGENT_RUNTIME_IMPL.apiKey,
        databaseAgentCache: TEST_AGENT_RUNTIME_IMPL.databaseAgentCache,
        fetchAgentFromDatabase: TEST_AGENT_RUNTIME_IMPL.fetchAgentFromDatabase,
      })

      // Should have created a tool without throwing
      expect(toolSet['test_agent']).toBeDefined()
      expect(toolSet['test-agent']).toBeUndefined()
    })

    test('buildAgentToolInputSchema handles valid schemas', () => {
      const agentTemplate: AgentTemplate = {
        id: 'valid-agent',
        displayName: 'Valid Agent',
        spawnerPrompt: 'Valid spawner prompt',
        model: 'gpt-4o-mini',
        inputSchema: {
          prompt: z.string().describe('A valid prompt'),
          params: z.object({ foo: z.string() }),
        },
        outputMode: 'last_message',
        includeMessageHistory: false,
        inheritParentSystemPrompt: false,
        mcpServers: {},
        toolNames: [],
        spawnableAgents: [],
        systemPrompt: '',
        instructionsPrompt: '',
        stepPrompt: '',
      }

      const inputSchema = buildAgentToolInputSchema(agentTemplate)

      // Should return a valid schema that can be converted to JSON Schema
      expect(() => z.toJSONSchema(inputSchema, { io: 'input' })).not.toThrow()
    })

    test('buildAgentToolInputSchema handles empty inputSchema', () => {
      const agentTemplate: AgentTemplate = {
        id: 'empty-schema-agent',
        displayName: 'Empty Schema Agent',
        spawnerPrompt: 'Empty schema spawner prompt',
        model: 'gpt-4o-mini',
        inputSchema: {},
        outputMode: 'last_message',
        includeMessageHistory: false,
        inheritParentSystemPrompt: false,
        mcpServers: {},
        toolNames: [],
        spawnableAgents: [],
        systemPrompt: '',
        instructionsPrompt: '',
        stepPrompt: '',
      }

      const inputSchema = buildAgentToolInputSchema(agentTemplate)

      // Should return a valid schema
      expect(() => z.toJSONSchema(inputSchema, { io: 'input' })).not.toThrow()
    })
  })

  describe('direct subagent tool names', () => {
    test('uses underscored tool aliases while preserving hyphenated agent IDs', () => {
      const transformed = tryTransformAgentToolCall({
        toolName: 'file_picker',
        input: { prompt: 'Find relevant files' },
        spawnableAgents: ['codebuff/file-picker@1.0.0'],
      })

      expect(transformed).toEqual({
        toolName: 'spawn_agents',
        input: {
          agents: [
            {
              agent_type: 'codebuff/file-picker@1.0.0',
              prompt: 'Find relevant files',
            },
          ],
        },
      })
    })
  })

  describe('ensureJsonSchemaCompatible in tools/prompts.ts', () => {
    test('buildToolDescription handles problematic schemas gracefully', () => {
      // z.promise() cannot be converted to JSON Schema
      const problematicSchema = z.promise(z.string())

      // Should not throw when building tool description
      const description = buildToolDescription({
        toolName: 'test_tool',
        schema: problematicSchema as unknown as z.ZodType,
        description: 'A test tool',
        endsAgentStep: false,
      })

      expect(description).toContain('test_tool')
      expect(description).toContain('A test tool')
      // Should have Params section with fallback (either 'None' or empty object)
      expect(description).toContain('Params:')
    })

    test('buildToolDescription uses fallback for schemas that fail toJSONSchema', () => {
      // z.function() cannot be converted to JSON Schema
      const problematicSchema = z.function()

      const description = buildToolDescription({
        toolName: 'fallback_test',
        schema: problematicSchema as unknown as z.ZodType,
        description: 'Testing fallback behavior',
        endsAgentStep: false,
      })

      // Should use fallback - verify the Params section exists and doesn't crash
      expect(description).toContain('### fallback_test')
      expect(description).toContain('Testing fallback behavior')
      // The fallback schema is z.object({}).passthrough() which has no properties
      // So it should show 'Params: None'
      expect(description).toContain('Params: None')
    })

    test('buildToolDescription handles valid schemas', () => {
      const validSchema = z.object({
        path: z.string().describe('File path'),
        content: z.string().describe('File content'),
      })

      const description = buildToolDescription({
        toolName: 'write_file',
        schema: validSchema,
        description: 'Write a file',
        endsAgentStep: false, // endsAgentStep=false to avoid schema combination issues
      })

      expect(description).toContain('write_file')
      expect(description).toContain('Write a file')
      // The schema properties should be in the JSON output
      expect(description).toContain('path')
      expect(description).toContain('content')
    })

    test('buildToolDescription preserves MCP params when schema is represented as allOf', () => {
      const mcpSchema = convertJsonSchemaToZod({
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
        required: ['name'],
        additionalProperties: false,
      })

      const description = buildToolDescription({
        toolName: 'greet__greet',
        schema: mcpSchema,
        description: 'Call greet',
        endsAgentStep: true,
      })

      expect(description).toContain('greet__greet')
      expect(description).toContain('Params: {')
      expect(description).toContain('allOf')
      expect(description).toContain('name')
      expect(description).not.toContain('Params: None')
    })

    test('getToolSet handles custom tools with problematic schemas', async () => {
      // Create a custom tool definition with a schema that can't be converted
      const customToolDefs = {
        problematic_tool: {
          description: 'A problematic tool',
          inputSchema: z.function() as unknown as z.ZodType,
          endsAgentStep: true,
        },
      }

      const toolSet = await getToolSet({
        toolNames: [],
        windowedFileReads: false,
        additionalToolDefinitions: async () => customToolDefs,
        agentTools: {},
        skills: {},
      })

      // Should have the tool defined without throwing
      expect(toolSet['problematic_tool']).toBeDefined()
    })

    test('ensureZodSchema converts JSON Schema to Zod schema', () => {
      const jsonSchema = {
        type: 'object',
        properties: {
          name: { type: 'string' },
          age: { type: 'number' },
        },
        required: ['name'],
      }

      const zodSchema = ensureZodSchema(jsonSchema)

      // Should be able to parse valid data
      const result = zodSchema.safeParse({ name: 'test', age: 25 })
      expect(result.success).toBe(true)
    })

    test('ensureZodSchema returns Zod schema unchanged', () => {
      const zodSchema = z.object({
        name: z.string(),
      })

      const result = ensureZodSchema(zodSchema)

      // Should return the same schema
      expect(result).toBe(zodSchema)
    })
  })

  describe('toJSONSchema error handling in lookup-agent-info.ts', () => {
    test('handles schemas that cannot be converted to JSON Schema', async () => {
      // Create an agent template with a problematic output schema
      const agentTemplate: AgentTemplate = {
        id: 'problematic-output-agent',
        displayName: 'Problematic Output Agent',
        spawnerPrompt: 'Test',
        model: 'gpt-4o-mini',
        inputSchema: {
          prompt: z.string(),
        },
        outputMode: 'structured_output',
        outputSchema: z.function() as unknown as z.ZodType, // This cannot be converted
        includeMessageHistory: false,
        inheritParentSystemPrompt: false,
        mcpServers: {},
        toolNames: [],
        spawnableAgents: [],
        systemPrompt: '',
        instructionsPrompt: '',
        stepPrompt: '',
      }

      const localAgentTemplates = {
        'problematic-output-agent': agentTemplate,
      }

      const result = await handleLookupAgentInfo({
        toolCall: {
          toolCallId: 'test-call',
          toolName: 'lookup_agent_info',
          input: { agentId: 'problematic-output-agent' },
        },
        previousToolCallFinished: Promise.resolve(),
        apiKey: TEST_AGENT_RUNTIME_IMPL.apiKey,
        databaseAgentCache: TEST_AGENT_RUNTIME_IMPL.databaseAgentCache,
        localAgentTemplates,
        logger: createMockLogger(),
        fetchAgentFromDatabase: TEST_AGENT_RUNTIME_IMPL.fetchAgentFromDatabase,
      })

      // Should return a result without throwing
      expect(result.output).toBeDefined()

      // Parse the output to check the fallback
      const outputValue = result.output[0]
      expect(outputValue.type).toBe('json')
      if (outputValue.type === 'json') {
        const parsed = outputValue.value as {
          found: boolean
          agent?: { outputSchema?: unknown }
        }
        expect(parsed.found).toBe(true)
        // The outputSchema should be the fallback
        expect(parsed.agent?.outputSchema).toEqual({
          type: 'object',
          description: 'Schema unavailable',
        })
      }
    })

    test('handles valid schemas correctly', async () => {
      const agentTemplate: AgentTemplate = {
        id: 'valid-output-agent',
        displayName: 'Valid Output Agent',
        spawnerPrompt: 'Test',
        model: 'gpt-4o-mini',
        inputSchema: {
          prompt: z.string().describe('User prompt'),
          params: z.object({
            verbose: z.boolean().optional(),
          }),
        },
        outputMode: 'structured_output',
        outputSchema: z.object({
          result: z.string(),
          success: z.boolean(),
        }),
        includeMessageHistory: false,
        inheritParentSystemPrompt: false,
        mcpServers: {},
        toolNames: ['read_files'],
        spawnableAgents: [],
        systemPrompt: '',
        instructionsPrompt: '',
        stepPrompt: '',
      }

      const localAgentTemplates = {
        'valid-output-agent': agentTemplate,
      }

      const result = await handleLookupAgentInfo({
        toolCall: {
          toolCallId: 'test-call',
          toolName: 'lookup_agent_info',
          input: { agentId: 'valid-output-agent' },
        },
        previousToolCallFinished: Promise.resolve(),
        apiKey: TEST_AGENT_RUNTIME_IMPL.apiKey,
        databaseAgentCache: TEST_AGENT_RUNTIME_IMPL.databaseAgentCache,
        localAgentTemplates,
        logger: createMockLogger(),
        fetchAgentFromDatabase: TEST_AGENT_RUNTIME_IMPL.fetchAgentFromDatabase,
      })

      const outputValue = result.output[0]
      expect(outputValue.type).toBe('json')
      if (outputValue.type === 'json') {
        const parsed = outputValue.value as {
          found: boolean
          agent?: {
            outputSchema?: {
              type?: string
              properties?: Record<string, unknown>
            }
            inputSchema?: { prompt?: unknown; params?: unknown }
          }
        }
        expect(parsed.found).toBe(true)
        // Should have proper JSON Schema output
        expect(parsed.agent?.outputSchema?.type).toBe('object')
        expect(parsed.agent?.outputSchema?.properties).toHaveProperty('result')
        expect(parsed.agent?.outputSchema?.properties).toHaveProperty('success')
        // Input schema should also be converted
        expect(parsed.agent?.inputSchema?.prompt).toBeDefined()
        expect(parsed.agent?.inputSchema?.params).toBeDefined()
      }
    })

    test('returns not found for non-existent agent', async () => {
      const result = await handleLookupAgentInfo({
        toolCall: {
          toolCallId: 'test-call',
          toolName: 'lookup_agent_info',
          input: { agentId: 'non-existent-agent' },
        },
        previousToolCallFinished: Promise.resolve(),
        apiKey: TEST_AGENT_RUNTIME_IMPL.apiKey,
        databaseAgentCache: TEST_AGENT_RUNTIME_IMPL.databaseAgentCache,
        localAgentTemplates: {},
        logger: createMockLogger(),
        fetchAgentFromDatabase: TEST_AGENT_RUNTIME_IMPL.fetchAgentFromDatabase,
      })

      const outputValue = result.output[0]
      expect(outputValue.type).toBe('json')
      if (outputValue.type === 'json') {
        const parsed = outputValue.value as { found: boolean; error?: string }
        expect(parsed.found).toBe(false)
        expect(parsed.error).toContain('not found')
      }
    })
  })

  describe('Schema with endsAgentStep parameter', () => {
    test('toJsonSchemaSafe handles problematic schema with endsAgentStep', () => {
      // When endsAgentStep is true, the schema is combined with another schema
      // This tests that the combined schema also handles errors gracefully
      const problematicSchema = z.promise(z.string())

      const description = buildToolDescription({
        toolName: 'async_tool',
        schema: problematicSchema as unknown as z.ZodType,
        description: 'An async tool',
        endsAgentStep: true,
      })

      // Should produce valid output without throwing
      expect(description).toContain('async_tool')
      expect(description).toContain('An async tool')
    })
  })

  describe('MCP tool schema fidelity (raw JSON Schema pass-through)', () => {
    /** The shape chrome-devtools-mcp@1.15.0 advertises for click. */
    const chromeClickSchema = {
      type: 'object',
      properties: {
        pageId: { type: 'number' },
        uid: { type: 'string' },
        includeSnapshot: { type: 'boolean' },
      },
      required: ['pageId', 'uid'],
      additionalProperties: false,
    }

    const mcpServerConfig = {
      type: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@1.15.0'],
      env: {},
    }

    test('cloneDeepKeepingZod passes zod v4 instances through by reference', () => {
      const schema = z.object({ pageId: z.number() })
      const original = { inputSchema: schema, nested: { value: 1 } }

      const cloned = cloneDeepKeepingZod(original)

      // The schema itself survives (its non-enumerable `_zod` internals are
      // exactly what lodash's cloneDeep used to destroy).
      expect(cloned.inputSchema).toBe(schema)
      expect(() =>
        z.toJSONSchema(cloned.inputSchema, { io: 'input' }),
      ).not.toThrow()
      const jsonSchema = z.toJSONSchema(cloned.inputSchema, {
        io: 'input',
      }) as { properties?: Record<string, unknown> }
      expect(jsonSchema.properties?.pageId).toEqual({ type: 'number' })
      // Plain data is still deep-cloned, not shared.
      expect(cloned.nested).toEqual({ value: 1 })
      expect(cloned.nested).not.toBe(original.nested)
    })

    test('getMCPToolData stores raw JSON Schema and getToolSet serves it verbatim', async () => {
      const writeTo: Record<string, any> = {}
      await getMCPToolData({
        toolNames: ['chrome-devtools/click'],
        mcpServers: { 'chrome-devtools': mcpServerConfig },
        writeTo,
        requestMcpToolData: async () => [
          {
            name: 'click',
            description: 'Clicks an element',
            inputSchema: chromeClickSchema,
          },
        ],
      })

      // The MCP server's JSON Schema is stored as-is (JSON-serializable), not
      // pre-converted into a Zod instance.
      expect(writeTo['chrome-devtools__click'].inputSchema).toEqual(
        chromeClickSchema,
      )

      const toolSet = await getToolSet({
        toolNames: [],
        windowedFileReads: false,
        additionalToolDefinitions: async () => writeTo,
        agentTools: {},
        skills: {},
      })

      const served = asSchema(toolSet['chrome-devtools__click']!.inputSchema)
      const servedJson = served.jsonSchema as {
        properties?: Record<string, { type?: unknown }>
        required?: string[]
      }
      expect(servedJson.properties?.pageId?.type).toBe('number')
      expect(servedJson.properties?.includeSnapshot?.type).toBe('boolean')
      expect(servedJson.required).toEqual(['pageId', 'uid'])
      // Never degrade to an empty passthrough object.
      expect(Object.keys(servedJson.properties ?? {})).not.toHaveLength(0)
    })

    test('the served schema rejects a string pageId (AI SDK invalid path) and accepts the number', () => {
      // The repair in parseRawCustomToolCall only runs because the AI SDK marks
      // a validate() failure as an invalid tool-call that still flows through.
      const served = asSchema(serveInputSchema(chromeClickSchema) as never) as {
        validate?: (value: unknown) => { success: boolean }
      }

      expect(served.validate).toBeFunction()
      expect(served.validate!({ pageId: '1', uid: '1_11' }).success).toBe(false)
      expect(served.validate!({ pageId: 1, uid: '1_11' }).success).toBe(true)
    })

    test('serveInputSchema backfills type: object without mutating the input', () => {
      const raw = { properties: { x: { type: 'string' } } }

      const served = serveInputSchema(raw)
      const servedJson = asSchema(served as never).jsonSchema as {
        type?: unknown
        properties?: Record<string, unknown>
      }

      expect(servedJson.type).toBe('object')
      expect(servedJson.properties).toEqual({ x: { type: 'string' } })
      expect(raw).not.toHaveProperty('type')
    })

    test('validate forwards the original payload so undeclared keys are never stripped', () => {
      const evaluateScriptSchema = {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          function: { type: 'string' },
          sourcePath: { type: 'string' },
        },
        required: ['pageId'],
        additionalProperties: false,
      }
      const served = asSchema(
        serveInputSchema(evaluateScriptSchema) as never,
      ) as {
        validate?: (value: unknown) => { success: boolean; value?: unknown }
      }

      const payload = { pageId: 1, expression: '() => 1' }
      const result = served.validate!(payload)

      expect(result.success).toBe(true)
      expect(result.value).toEqual(payload)
    })

    test('preserves long multi-line function scripts byte-for-byte', () => {
      const evaluateScriptSchema = {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          function: { type: 'string' },
        },
        required: ['pageId'],
      }
      const served = asSchema(
        serveInputSchema(evaluateScriptSchema) as never,
      ) as {
        validate?: (value: unknown) => { success: boolean; value?: unknown }
      }

      const script =
        '() => {\n' +
        Array.from(
          { length: 20 },
          (_, index) => `  const v${index} = ${index}`,
        ).join('\n') +
        '\n  return 20\n}'
      const payload = { pageId: 1, function: script }
      const result = served.validate!(payload)

      expect(result.success).toBe(true)
      expect(result.value).toEqual(payload)
      if (result.success) {
        expect((result.value as { function: string }).function).toBe(script)
      }
    })

    // NOTE: `warnedUnknownParameters` in serve-input-schema.ts is a
    // module-level Set that lives for the whole process. Any future test
    // asserting warning counts must use a unique tool name (this test uses
    // `..._logging_test`) or it will silently observe zero warnings.
    test('logs undeclared parameters once by name and never logs their values', () => {
      const warnings: Array<{
        context: Record<string, unknown>
        message: string
      }> = []
      const logger = {
        warn: (context: Record<string, unknown>, message: string) => {
          warnings.push({ context, message })
        },
      } as never
      const schema = {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          function: { type: 'string' },
        },
        required: ['pageId'],
        additionalProperties: false,
      }
      const served = asSchema(
        serveInputSchema(schema, {
          name: 'chrome-devtools__evaluate_script_logging_test',
          logger,
        }) as never,
      ) as {
        validate?: (value: unknown) => { success: boolean; value?: unknown }
      }

      const payload = {
        pageId: 1,
        expression: '() => { const secretValue = 1; return secretValue }',
      }
      const first = served.validate!(payload)
      const second = served.validate!(payload)

      expect(first.success).toBe(true)
      expect(second.success).toBe(true)
      expect(first.value).toEqual(payload)
      const unknownParameterWarnings = warnings.filter(
        (warning) => warning.context.parameter === 'expression',
      )
      expect(unknownParameterWarnings).toHaveLength(1)
      expect(unknownParameterWarnings[0]?.message).toContain(
        '[anybuff-mcp] unknown-parameter',
      )
      expect(unknownParameterWarnings[0]?.message).toContain('expression')
      // Names and byte counts only — the script value never reaches the log.
      expect(JSON.stringify(unknownParameterWarnings)).not.toContain(
        'secretValue',
      )
    })

    test('AI SDK parseToolCall keeps undeclared keys in the executed tool input', async () => {
      // Locks the integration point the v3.42 fix depends on: AI SDK's
      // parseToolCall adopts the value returned by `validate` as the
      // tool-call input. Imported from 'ai/internal' on purpose — if an `ai`
      // upgrade moves parseToolCall or changes which value it adopts, this
      // test must fail loudly instead of letting the incident regress
      // silently.
      const evaluateScriptSchema = {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          function: { type: 'string' },
          sourcePath: { type: 'string' },
        },
        required: ['pageId'],
        additionalProperties: false,
      }
      const served = serveInputSchema(evaluateScriptSchema, {
        name: 'chrome-devtools__evaluate_script_e2e',
        logger: { warn: () => {} } as never,
      })
      const tools: ToolSet = {
        'chrome-devtools__evaluate_script_e2e': {
          inputSchema: served as never,
        },
      }

      const script = `() => {
  const value = 41
  return value + 1
}`
      const parsed = await parseToolCall({
        toolCall: {
          type: 'tool-call',
          toolCallId: 'call-evaluate-script-e2e',
          toolName: 'chrome-devtools__evaluate_script_e2e',
          input: JSON.stringify({
            pageId: 1,
            expression: script,
            waitForStableDom: false,
          }),
        },
        tools,
        repairToolCall: undefined,
        instructions: undefined,
        messages: [],
      })

      expect(parsed.type).toBe('tool-call')
      expect(parsed.toolName).toBe('chrome-devtools__evaluate_script_e2e')
      expect('invalid' in parsed).toBe(false)
      expect(parsed.input).toEqual({
        pageId: 1,
        expression: script,
        waitForStableDom: false,
      })

      // A wrong-typed declared parameter must still be rejected, proving the
      // validation gate is live — otherwise a passthrough/fail-open schema
      // would make the assertion above pass vacuously.
      const rejected = await parseToolCall({
        toolCall: {
          type: 'tool-call',
          toolCallId: 'call-evaluate-script-e2e-invalid',
          toolName: 'chrome-devtools__evaluate_script_e2e',
          input: JSON.stringify({ pageId: '1' }),
        },
        tools,
        repairToolCall: undefined,
        instructions: undefined,
        messages: [],
      })
      expect('invalid' in rejected).toBe(true)
    })

    test('a broken JSON Schema degrades that tool only', async () => {
      const brokenSchema = {
        type: 'object',
        properties: {
          a: { type: 'string', pattern: '[' },
        },
      }
      const writeTo: Record<string, any> = {}
      await getMCPToolData({
        toolNames: [],
        mcpServers: { broken: mcpServerConfig },
        writeTo,
        requestMcpToolData: async () => [
          { name: 'bad', description: 'Broken', inputSchema: brokenSchema },
          {
            name: 'good',
            description: 'Fine',
            inputSchema: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q'],
            },
          },
        ],
      })

      // Serving the broken schema must not throw, and must still advertise the
      // server's original JSON Schema to the model.
      const toolSet = await getToolSet({
        toolNames: [],
        windowedFileReads: false,
        additionalToolDefinitions: async () => writeTo,
        agentTools: {},
        skills: {},
      })
      const brokenJson = asSchema(toolSet['broken__bad']!.inputSchema)
        .jsonSchema as { properties?: Record<string, unknown> }
      expect(brokenJson.properties?.a).toBeDefined()

      // The sibling tool from the same server is untouched.
      const goodJson = asSchema(toolSet['broken__good']!.inputSchema)
        .jsonSchema as {
        properties?: Record<string, { type?: unknown }>
        required?: string[]
      }
      expect(goodJson.properties?.q?.type).toBe('string')
      expect(goodJson.required).toEqual(['q'])
    })
  })
})
