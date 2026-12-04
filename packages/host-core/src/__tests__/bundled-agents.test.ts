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
