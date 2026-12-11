import { describe, expect, test } from 'bun:test'
import {
  buildConversationTitlePrompt,
  conversationTitleFromPrompt,
  displayWidth,
  extractTitleInput,
  sanitizeGeneratedTitle,
  taskDisplayTitle,
} from '../sessions/task-title'

describe('taskDisplayTitle', () => {
  test('prefers the stored title and falls back to the prompt', () => {
    expect(taskDisplayTitle({ title: 'LLM title', prompt: 'raw prompt' })).toBe('LLM title')
    expect(taskDisplayTitle({ title: '   ', prompt: 'raw prompt' })).toBe('raw prompt')
  })

  test('conversationTitleFromPrompt keeps one line and caps at 120', () => {
    expect(conversationTitleFromPrompt('  fix\n the button  ')).toBe('fix')
    expect(conversationTitleFromPrompt(undefined)).toBe('Conversation')
    expect(conversationTitleFromPrompt('x'.repeat(200)).length).toBeLessThanOrEqual(120)
  })
})

describe('displayWidth', () => {
  test('counts CJK as two columns and ASCII as one', () => {
    expect(displayWidth('abc')).toBe(3)
    expect(displayWidth('修正登入')).toBe(8)
  })
})

describe('sanitizeGeneratedTitle', () => {
  test('strips labels, quotes and trailing punctuation', () => {
    expect(sanitizeGeneratedTitle('Title: "Fix the login flow。"', 'please fix login')).toBe(
      'Fix the login flow',
    )
  })

  test('rejects empty, too short, too wide, refusal and echoed input', () => {
    expect(sanitizeGeneratedTitle('', 'prompt')).toBeNull()
    expect(sanitizeGeneratedTitle('OK', 'prompt')).toBeNull()
    expect(sanitizeGeneratedTitle('x'.repeat(120), 'prompt')).toBeNull()
    expect(sanitizeGeneratedTitle('Sorry, I cannot name this', 'prompt')).toBeNull()
    expect(sanitizeGeneratedTitle('please fix login', 'please fix login')).toBeNull()
  })
})

describe('extractTitleInput', () => {
  test('first-turn scope uses the first turn answer', () => {
    const input = extractTitleInput(
      [
        { kind: 'user', text: 'First question' },
        { kind: 'assistant', text: 'First answer' },
        { kind: 'user', text: 'Second question' },
        { kind: 'assistant', text: 'Second answer' },
      ],
      'first-turn',
    )
    expect(input).toEqual({
      firstMessage: 'First question',
      firstUserText: 'First question',
      finalAnswer: 'First answer',
      userCount: 2,
    })
  })

  test('history scope uses the latest answer', () => {
    const input = extractTitleInput(
      [
        { kind: 'user', text: 'First question' },
        { kind: 'assistant', text: 'First answer' },
        { kind: 'user', text: 'Second question' },
        { kind: 'assistant', text: 'Second answer' },
      ],
      'history',
    )
    expect(input.finalAnswer).toBe('Second answer')
  })

  test('image-only turns become [image attachment]', () => {
    const input = extractTitleInput([{ kind: 'user' }], 'history')
    expect(input.firstMessage).toBe('[image attachment]')
    expect(input.firstUserText).toBe('')
  })
})

describe('buildConversationTitlePrompt', () => {
  test('omits the final-answer block when there is no answer', () => {
    const prompt = buildConversationTitlePrompt('Fix login', '')
    expect(prompt).toContain('<first_message>\nFix login\n</first_message>')
    expect(prompt).not.toContain('<final_answer>')
  })

  test('includes the final answer when present', () => {
    expect(buildConversationTitlePrompt('Fix login', 'Done')).toContain(
      '<final_answer>\nDone\n</final_answer>',
    )
  })
})
