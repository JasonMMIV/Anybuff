/**
 * Built-in preset capability metadata (AnyBuff P1 B1a/B1c/B4).
 *
 * The preset tables are a safety boundary: every windowTokens value feeds
 * the §3.3 compaction trigger, so a typo (or a new list member added without
 * capabilities — B1c's ordering rule) silently degrades into the 1M
 * unknown-window fallback. These tests pin the values and the wiring.
 */

import { describe, expect, test } from 'bun:test'

import {
  ANYBUFF_PROVIDER_PRESETS,
  createProviderPresetConfig,
  resolveConfiguredProviderModel,
  resolveModelCapabilities,
} from '../provider-config'

/** Resolve capabilities for a preset member through the full config pipeline. */
function resolvePresetCapabilities(providerId: string, model: string) {
  const config = createProviderPresetConfig(providerId)
  return resolveModelCapabilities({
    providerId,
    model,
    loadedConfig: { config, sourceFilePaths: [] },
  })
}

describe('provider presets (B1a capability metadata)', () => {
  test('every member of every preset declares a window and output cap (ollama exempt)', () => {
    // Generalized from the opencode-go-only loop (P1.5 review B1): a member
    // added to ANY preset's models list without a matching capability entry
    // silently degrades to the 1M unknown-window fallback — the §3.3 trigger
    // then over-runs the real window and the task dies on overflow. ollama is
    // the documented exemption: local models vary with num_ctx per pull, so
    // A2 error-message learning is the source of truth there (plan §5 B1a).
    for (const [presetId, preset] of Object.entries(ANYBUFF_PROVIDER_PRESETS)) {
      if (presetId === 'ollama') continue
      const provider = (preset.config.providers as Record<string, any>)[
        presetId
      ] as {
        models: readonly string[]
        modelCapabilities: Record<
          string,
          { context: { windowTokens: number; outputTokens: number } }
        >
      }

      for (const model of provider.models) {
        const capability = provider.modelCapabilities[model]
        if (capability === undefined) {
          throw new Error(
            `${presetId}/${model} is in the preset models list but has no modelCapabilities entry — every non-ollama preset member must declare windowTokens and outputTokens (B1c ordering rule; a missing entry silently degrades to the 1M fallback)`,
          )
        }
        expect(capability.context.windowTokens).toBeGreaterThan(0)
        expect(capability.context.outputTokens).toBeGreaterThan(0)
      }
    }
  })

  test('opencode-go: kimi-k2.6 keeps its 262,144-window regression pin (plan B1a table)', () => {
    const capabilities = resolvePresetCapabilities('opencode-go', 'kimi-k2.6')
    expect(capabilities.context?.windowTokens).toBe(262_144)
    expect(capabilities.context?.outputTokens).toBe(262_144)
  })

  test('opencode-go: new-gen members from the B1c refresh resolve (kimi-k3, glm-5.3, minimax-m3)', () => {
    expect(resolvePresetCapabilities('opencode-go', 'kimi-k3').context).toEqual({
      windowTokens: 1_048_576,
      outputTokens: 131_072,
    })
    expect(resolvePresetCapabilities('opencode-go', 'glm-5.3').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 131_072,
    })
    expect(resolvePresetCapabilities('opencode-go', 'minimax-m3').context).toEqual({
      windowTokens: 1_048_576,
      outputTokens: 512_000,
    })
  })

  test('opencode-go: glm-5.3-flash confirmed at 1M/131k (§11 #3 close-out, plan-mode model)', () => {
    // Three independent sources agree: z.ai docs (1M ctx / 128k max output),
    // models.dev TOML (1,000,000/131,072), upstream base-chat table (1M).
    expect(resolvePresetCapabilities('opencode-go', 'glm-5.3-flash').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 131_072,
    })
  })

  test('openai: gpt-5.2-chat-latest is the 128k floor and gpt-5.5 uses limit.input (922k)', () => {
    expect(resolvePresetCapabilities('openai', 'gpt-5.2-chat-latest').context).toEqual({
      windowTokens: 128_000,
      outputTokens: 16_384,
    })
    expect(resolvePresetCapabilities('openai', 'gpt-5.5').context).toEqual({
      windowTokens: 922_000,
      outputTokens: 128_000,
    })
  })

  test('openrouter: values come from models.dev lab files, not OpenRouter aggregates', () => {
    expect(
      resolvePresetCapabilities('openrouter', 'anthropic/claude-sonnet-4.5').context,
    ).toEqual({ windowTokens: 200_000, outputTokens: 64_000 })
  })

  test('glm: glm-4.5-air is a 131k window — symptom-② trap covered', () => {
    expect(resolvePresetCapabilities('glm', 'glm-4.5-air').context).toEqual({
      windowTokens: 131_072,
      outputTokens: 98_304,
    })
  })

  test('anthropic: every member is a 200k prompt window', () => {
    for (const model of [
      'claude-opus-4-5',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-opus-4-1',
      'claude-sonnet-4-0',
    ]) {
      expect(
        resolvePresetCapabilities('anthropic', model).context?.windowTokens,
      ).toBe(200_000)
    }
  })

  test('bedrock: claude family covered; nova/llama members removed (§11 #2 close-out)', () => {
    expect(
      resolvePresetCapabilities('bedrock', 'apac.anthropic.claude-opus-4-8').context,
    ).toEqual({ windowTokens: 1_000_000, outputTokens: 128_000 })
    const preset = ANYBUFF_PROVIDER_PRESETS['bedrock']
    const models = (
      (preset.config.providers as Record<string, any>)['bedrock'] as {
        models: readonly string[]
      }
    ).models
    for (const removed of [
      'us.amazon.nova-premier-v1:0',
      'us.amazon.nova-pro-v1:0',
      'us.meta.llama3-3-70b-instruct-v1:0',
    ]) {
      expect(models).not.toContain(removed)
    }
  })

  test('opencode-go: Hunyuan / LongCat B1c additions resolve (hy3 input-window rule)', () => {
    // hy3 has both limit.input (192k) and limit.context (256k) in models.dev;
    // fill rule takes limit.input ?? limit.context → 192k (§3.3 v2).
    expect(resolvePresetCapabilities('opencode-go', 'hy3').context).toEqual({
      windowTokens: 192_000,
      outputTokens: 128_000,
    })
    expect(resolvePresetCapabilities('opencode-go', 'hy4-preview').context).toEqual({
      windowTokens: 1_024_000,
      outputTokens: 64_000,
    })
    expect(resolvePresetCapabilities('opencode-go', 'longcat-2.0').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 131_072,
    })
  })

  test('opencode-go: deepseek-v4-flash pinned at the models.dev value (§11 #2 定案)', () => {
    expect(resolvePresetCapabilities('opencode-go', 'deepseek-v4-flash').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 384_000,
    })
  })

  test('ollama: deliberately unfilled — local num_ctx varies, A2 learning is the source', () => {
    expect(
      resolvePresetCapabilities('ollama', 'qwen2.5-coder:32b').context?.windowTokens,
    ).toBeUndefined()
  })

  test('deprecated models are gone from the opencode-go list (B1c)', () => {
    const preset = ANYBUFF_PROVIDER_PRESETS['opencode-go']
    const models = (
      (preset.config.providers as Record<string, any>)['opencode-go'] as {
        models: readonly string[]
      }
    ).models
    for (const deprecated of ['glm-5', 'minimax-m2.5', 'kimi-k2.5']) {
      expect(models).not.toContain(deprecated)
    }
  })
})

describe('preset defaults (B1c decision, 2026-09-05)', () => {
  test('opencode-go defaults to kimi-k3 (1M) in default and plan modes', () => {
    const config = createProviderPresetConfig('opencode-go')
    expect(config.defaultModel).toBe('opencode-go/kimi-k3')
    expect(config.modes?.default).toBe('opencode-go/kimi-k3')
    expect(config.modes?.plan).toBe('opencode-go/glm-5.3')
  })

  test('seeded agents inherit the kimi-k3 default', () => {
    const config = createProviderPresetConfig('opencode-go')
    expect(config.agents?.['evaluator']).toBe('opencode-go/kimi-k3')
  })
})

describe('command-code preset', () => {
  test('targets the Provider API over OpenAI-compatible transport', () => {
    const config = createProviderPresetConfig('command-code')
    const provider = (config.providers as Record<string, any>)['command-code']
    expect(provider.type).toBe('openai-compatible')
    expect(provider.baseURL).toBe('https://api.commandcode.ai/provider/v1')
    expect(provider.apiKeyEnv).toBe('COMMAND_CODE_API_KEY')
    expect(provider.compatibility).toMatchObject({
      stripCacheControl: true,
      supportsTools: true,
      supportsStopSequences: false,
      stripProviderMetadata: true,
    })
    expect(
      (provider.models as string[]).some((model) => /claude/i.test(model)),
    ).toBe(false)
    expect(provider.models).toContain('deepseek/deepseek-v4.1-flash')
    expect(provider.models).toContain('moonshotai/Kimi-K3')
    expect(provider.models).toContain('zai-org/GLM-5.3')
  })

  test('capabilities follow the models.dev input-window rule', () => {
    expect(
      resolvePresetCapabilities('command-code', 'deepseek/deepseek-v4.1-flash')
        .context,
    ).toEqual({ windowTokens: 1_000_000, outputTokens: 384_000 })
    expect(resolvePresetCapabilities('command-code', 'gpt-5.6-luna').context).toEqual({
      windowTokens: 922_000,
      outputTokens: 128_000,
    })
    expect(resolvePresetCapabilities('command-code', 'moonshotai/Kimi-K3').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 1_000_000,
    })
    expect(resolvePresetCapabilities('command-code', 'zai-org/GLM-5.3').context).toEqual({
      windowTokens: 1_000_000,
      outputTokens: 131_072,
    })
  })

  test('defaults and seeded agents use DeepSeek v4.1 Flash; plan uses GPT-5.6 Luna', () => {
    const config = createProviderPresetConfig('command-code')
    expect(config.defaultModel).toBe('command-code/deepseek/deepseek-v4.1-flash')
    expect(config.modes?.default).toBe('command-code/deepseek/deepseek-v4.1-flash')
    expect(config.modes?.plan).toBe('command-code/gpt-5.6-luna')
    expect(config.agents?.['evaluator']).toBe(
      'command-code/deepseek/deepseek-v4.1-flash',
    )
  })

  test('routes prefixed model ids without stripping vendor prefixes on the wire', () => {
    const config = createProviderPresetConfig('command-code')
    const resolved = resolveConfiguredProviderModel({
      model: 'command-code/deepseek/deepseek-v4.1-flash',
      loadedConfig: { config, sourceFilePaths: [] },
      apiKeyOverrides: { 'command-code': 'test-key' },
    })
    expect(resolved?.providerId).toBe('command-code')
    expect(resolved?.providerModel).toBe('deepseek/deepseek-v4.1-flash')
  })
})

describe('preset error branding (B4)', () => {
  test('unknown preset errors say AnyBuff, not Openbuff', () => {
    expect(() => createProviderPresetConfig('nonexistent')).toThrow(
      /Unknown AnyBuff provider preset/,
    )
  })
})
