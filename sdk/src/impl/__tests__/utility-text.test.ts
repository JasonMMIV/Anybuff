import { beforeEach, describe, expect, mock, test } from 'bun:test'

let nextResult: { aborted: boolean; value?: string } = { aborted: false, value: 'Title' }
const calls: any[] = []
const injected: Record<string, string>[] = []

mock.module('../llm', () => ({
  promptAiSdk: async (params: any) => {
    calls.push(params)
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
    expect(params.maxOutputTokens).toBe(1024)
    expect(params.chargeUser).toBe(false)
    expect(params.apiKey).toBe('')
    expect(params.messages).toHaveLength(1)
    expect(params.messages[0].role).toBe('user')
    // This only proves the WRAPPER adds no providerOptions. The real default-
    // effort behavior is locked at the getModelForRequest layer by
    // adaptive-reasoning.test.ts ("Default never sends").
    expect(params.providerOptions).toBeUndefined()
    expect(injected).toEqual([{ openai: 'key' }])
  })

  test('returns an empty string when the request is aborted', async () => {
    nextResult = { aborted: true }
    await expect(generateUtilityText({ model: 'openai/gpt-5.5', prompt: 'x' })).resolves.toBe('')
  })
})
