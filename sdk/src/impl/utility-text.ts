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
import { withRunOverrides } from './run-overrides'

export interface UtilityTextOptions {
  /** `${providerId}/${model}` or a bare model id routed by the provider layer. */
  model: string
  prompt: string
  /** Injected host keys (ADR-12: never via process.env). */
  apiKeyOverrides?: Record<string, string>
  maxOutputTokens?: number
  timeoutMs?: number
  /** Stable conversation id for provider session-attribution headers. */
  conversationId?: string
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

  // AnyBuff: title generation must use the requested title model. Agentless
  // requests otherwise fall back to anybuff.json's `defaultModel` (the active
  // model), and a configured global reasoning effort would be sent too — a
  // title needs no reasoning and a reasoning model can exhaust the 2048-token
  // output cap / 120s timeout before emitting text. `'default'` is the host
  // sentinel meaning "write no reasoning key" (ADR-10/32); the provider layer
  // normalizes it to undefined before the request is built. The guard keeps an
  // opt-in `adaptiveReasoning` from picking an effort; failover stays on the
  // same global `failoverModels` chain as normal agent runs.
  const result = await withRunOverrides(
    {
      defaultModel: opts.model,
      defaultReasoningEffort: 'default',
      disableAdaptiveReasoning: true,
      ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
    },
    () =>
      promptAiSdk({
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
        maxOutputTokens: opts.maxOutputTokens ?? 2_048,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
        sendAction: () => {},
        trackEvent: () => {},
        logger: NOOP_LOGGER,
      }),
  )

  if (result.aborted) return ''
  return result.value
}
