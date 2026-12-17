import { describe, expect, test } from 'bun:test'
import { bundledAgents } from '../agents/bundled-agents'

describe('bundledAgents["researcher-web"] (Patch #8)', () => {
  test('simplifies prompts, preserves stepPrompt/tools, and strips handleSteps', () => {
    const agent = bundledAgents['researcher-web']
    expect(agent).toBeDefined()
    expect(agent.systemPrompt).not.toContain('NOT evidence')
    expect(agent.systemPrompt).toContain('read_url')
    expect(agent.instructionsPrompt).not.toContain('HARD RULE')
    expect(agent.instructionsPrompt).toContain('official or primary-source')
    expect(typeof agent.stepPrompt).toBe('string')
    expect(agent.stepPrompt.trim().length).toBeGreaterThan(0)
    expect(agent.handleSteps).toBeUndefined()
    expect(agent.toolNames).toEqual(['web_search', 'read_url'])
    expect(agent.spawnableAgents).toEqual([])
  })
})

describe('bundledAgents["browser-use"] (Patch #9)', () => {
  const agent = bundledAgents['browser-use']
  const chrome = (agent.mcpServers as Record<string, any>)['chrome-devtools']
  const args: string[] = chrome.args

  test('pins chrome-devtools-mcp with the AnyBuff desktop flags', () => {
    expect(agent).toBeDefined()
    expect(chrome.command).toBe('npx')
    expect(args).toContain('chrome-devtools-mcp@1.15.0')
    expect(args.some((arg) => arg.includes('@latest'))).toBe(false)
    for (const flag of [
      '--page-id-routing',
      '--screenshot-format',
      '--idle-timeout',
      '--no-category-performance',
      '--no-category-memory',
      '--no-usage-statistics',
      '--no-performance-crux',
    ]) {
      expect(args).toContain(flag)
    }
    expect(args[args.indexOf('--screenshot-format') + 1]).toBe('jpeg')
    expect(args[args.indexOf('--idle-timeout') + 1]).toBe('15m')
    expect(chrome.env?.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS).toBe('1')
    expect(agent.compactContext).toBe(true)
  })

  test('rewrites the prompts for the v1.15.0 tool contract', () => {
    const systemPrompt: string = agent.systemPrompt
    expect(systemPrompt).toContain('pageId')
    expect(systemPrompt).toContain('new_page')
    expect(systemPrompt).toContain('includeSnapshot')
    expect(systemPrompt).toContain('isolatedContext')
    // The stale upstream example taught press_key with a uid.
    expect(systemPrompt).not.toContain('"uid": "...", "key": "Enter"')
    expect(systemPrompt).toContain('"key": "Enter"')
  })

  test('pins the evaluate_script parameter contract (no expression/script/code, no sourcePath)', () => {
    const systemPrompt: string = agent.systemPrompt
    expect(systemPrompt).toContain(
      'there is no `expression`, `script`, or `code` parameter',
    )
    expect(systemPrompt).toContain('Never pass `sourcePath`')
    expect(systemPrompt).toContain('Multi-line scripts are fine')
    expect(agent.instructionsPrompt).toContain(
      '`function` is the only script parameter',
    )
  })

  test('fails fast when the MCP server is missing and recovers a lost target', () => {
    const instructions: string = agent.instructionsPrompt
    expect(instructions).toContain('chrome-devtools__')
    expect(instructions).toContain('overallStatus: "failure"')
    expect(instructions).toContain('CDP')
    expect(instructions).toContain('list_pages')
    expect(instructions).toContain('new_page')
  })
})

describe('bundledAgents editor prompts (ADR-46 native tool calls)', () => {
  const EDITOR_IDS = ['editor', 'editor-implementor'] as const

  test('purges the legacy XML tool call teaching from the shipped prompts', () => {
    for (const id of EDITOR_IDS) {
      const agent = bundledAgents[id]
      expect(agent).toBeDefined()
      const instructionsPrompt: string = agent.instructionsPrompt
      expect(instructionsPrompt).not.toContain('codebuff_tool_call')
      expect(instructionsPrompt).not.toContain('cb_tool_name')
    }
  })

  test('teaches the native edit tools instead', () => {
    const editorPrompt: string = bundledAgents['editor'].instructionsPrompt
    expect(editorPrompt).toContain('str_replace')
    expect(editorPrompt).toContain('write_file')
    const implementorPrompt: string =
      bundledAgents['editor-implementor'].instructionsPrompt
    expect(implementorPrompt).toContain('propose_str_replace')
    expect(implementorPrompt).toContain('propose_write_file')
  })
})
