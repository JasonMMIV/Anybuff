import { beforeEach, describe, expect, mock, test } from 'bun:test'

import { getRunOverrides } from '../run-overrides'

let nextResult: { aborted: boolean; value?: string } = { aborted: false, value: 'Title' }
const calls: any[] = []
const injected: Record<string, string>[] = []
const overrides: any[] = []

mock.module('../llm', () => ({
  promptAiSdk: async (params: any) => {
    calls.push(params)
    overrides.push(getRunOverrides())
    return nextResult.aborted
      ? { aborted: true }
      : { aborted: false, value: nextResult.value ?? '' }
  },
}))

mock.module('../model-provider', () => ({
  setProviderApiKeyOverrides: (keys: Record<string, string>) => {
    injected.push(keys)
  },
}))

const { generateUtilityText } = await import('../utility-text')

beforeEach(() => {
  calls.length = 0
  injected.length = 0
  overrides.length = 0
  nextResult = { aborted: false, value: 'Title' }
})

describe('generateUtilityText', () => {
  test('calls promptAiSdk once with bounded params and no wrapper-level reasoning overrides', async () => {
    const text = await generateUtilityText({
      model: 'openai/gpt-5.5',
      prompt: 'Name this conversation',
      apiKeyOverrides: { openai: 'key' },
    })

    expect(text).toBe('Title')
    expect(calls).toHaveLength(1)
    const params = calls[0]
    expect(params.model).toBe('openai/gpt-5.5')
    expect(params.maxRetries).toBe(0)
    expect(params.maxOutputTokens).toBe(2048)
    expect(params.chargeUser).toBe(false)
    expect(params.apiKey).toBe('')
    expect(params.messages).toHaveLength(1)
    expect(params.messages[0].role).toBe('user')
    // This only proves the WRAPPER adds no providerOptions. The real default-
    // effort behavior is locked at the getModelForRequest layer by
    // adaptive-reasoning.test.ts ("Default never sends").
    expect(params.providerOptions).toBeUndefined()
    expect(injected).toEqual([{ openai: 'key' }])
    // The wrapper must pin the requested model and suppress the global
    // default reasoning effort; otherwise an agentless request falls back to
    // anybuff.json's defaultModel and inherits e.g. `max`. This is the Android
    // title-failure regression (reasoning consumes the output cap). The
    // global failoverModels chain stays enabled (same as agent runs).
    expect(overrides).toEqual([
      {
        defaultModel: 'openai/gpt-5.5',
        defaultReasoningEffort: 'default',
        disableAdaptiveReasoning: true,
      },
    ])
    expect(getRunOverrides()).toBeUndefined()
  })

  test('propagates a conversation id into the run overrides', async () => {
    await generateUtilityText({
      model: 'openai/gpt-5.5',
      prompt: 'Name this conversation',
      conversationId: 'task-123',
    })

    expect(overrides).toEqual([
      {
        defaultModel: 'openai/gpt-5.5',
        defaultReasoningEffort: 'default',
        disableAdaptiveReasoning: true,
        conversationId: 'task-123',
      },
    ])
    expect(getRunOverrides()).toBeUndefined()
  })

  test('returns an empty string when the request is aborted', async () => {
    nextResult = { aborted: true }
    await expect(generateUtilityText({ model: 'openai/gpt-5.5', prompt: 'x' })).resolves.toBe('')
  })
})
