/**
 * One-shot text generation for host utilities (currently conversation titles).
 *
 * Deliberately NOT an agent run: no system prompt, tools, transcript, agent
 * state, or run registry entry. It still goes through `promptAiSdk`, so BYOK
 * key injection, provider compatibility rules, reasoning-wire handling,
 * failover and pricing stay in the one shared implementation.
 */

import { userMessage } from '@codebuff/common/util/messages'
import type { Logger } from '@codebuff/common/types/contracts/logger'

import { promptAiSdk } from './llm'
import { setProviderApiKeyOverrides } from './model-provider'

export interface UtilityTextOptions {
  /** `${providerId}/${model}` or a bare model id routed by the provider layer. */
  model: string
  prompt: string
  /** Injected host keys (ADR-12: never via process.env). */
  apiKeyOverrides?: Record<string, string>
  maxOutputTokens?: number
  timeoutMs?: number
}

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

/**
 * Returns the model's text, or an empty string when the request was aborted
 * (caller timeout/Stop). Network/provider errors propagate so the host can log
 * them and keep the heuristic title.
 */
export async function generateUtilityText(opts: UtilityTextOptions): Promise<string> {
  // `promptAiSdk` has no per-call override parameter; it reads the module-level
  // map inside getModelForRequest. The host passes the same full key map that a
  // normal run installs, so a concurrent run sees identical values (ADR-12:
  // keys never enter process.env).
  if (opts.apiKeyOverrides) setProviderApiKeyOverrides(opts.apiKeyOverrides)

  const result = await promptAiSdk({
    apiKey: '',
    runId: 'anybuff-title',
    messages: [userMessage(opts.prompt)],
    clientSessionId: 'anybuff-title',
    fingerprintId: 'anybuff-title',
    userInputId: 'anybuff-title',
    model: opts.model,
    userId: undefined,
    chargeUser: false,
    maxRetries: 0,
    maxOutputTokens: opts.maxOutputTokens ?? 1024,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    sendAction: () => {},
    trackEvent: () => {},
    logger: NOOP_LOGGER,
  })

  if (result.aborted) return ''
  return result.value
}
