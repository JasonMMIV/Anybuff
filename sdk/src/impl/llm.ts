import { buildArray } from '@codebuff/common/util/array'
import { STREAM_RECOVERY_EVENT } from '@codebuff/common/util/axiom-only-log'
import { normalizeProviderRequestBodyForCacheDebug } from '@codebuff/common/util/cache-debug'
import {
  getErrorObject,
  isTransientNetworkError,
  promptAborted,
  promptSuccess,
} from '@codebuff/common/util/error'
import {
  getErrorStatusCode,
  isContextOverflowError,
  isRetryableStatusCode,
  normalizeProviderContentPolicyError,
} from '../error-utils'
import { convertCbToModelMessages } from '@codebuff/common/util/messages'
import { StopSequenceHandler } from '@codebuff/common/util/stop-sequence'
import {
  streamText,
  generateText,
  Output,
  NoSuchToolError,
  APICallError,
  ToolCallRepairError,
  InvalidToolInputError,
  TypeValidationError,
} from 'ai'

import { loadProviderConfigSync } from '../provider-config'
import {
  MAX_RETRIES_PER_MESSAGE,
  computeBackoffDelayMs,
} from '../retry-config'
import {
  isFailoverEligibleError,
  resolveModelsToTry,
} from './failover'
import { getModelForRequest } from './model-provider'
import type { ModelPricing } from './model-provider'
import {
  anthropicReasoningProviderOptions,
  type ReasoningWireDescriptor,
} from './reasoning-wire'
import { decideContextOverflowTrim } from './context-overflow-trim'
import {
  classifyStreamEndRecovery,
  classifyThrownStreamRecovery,
  streamFinishInfoOf,
  type StreamEndRecovery,
  type StreamFinishInfo,
} from './stream-interruption'

import type {
  OpenRouterProviderOptions,
  OpenRouterProviderRoutingOptions,
} from '@codebuff/common/types/agent-template'
import type {
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredInput,
  PromptAiSdkStructuredOutput,
} from '@codebuff/common/types/contracts/llm'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { ParamsOf } from '@codebuff/common/types/function-params'
import type { ProviderMetadata } from '@codebuff/common/types/messages/provider-metadata'
import type { JSONValue } from '@codebuff/common/types/json'
import type { LanguageModel } from 'ai'

// Provider routing documentation: https://openrouter.ai/docs/features/provider-routing
// (Upstream's provider-order table was removed: local BYOK routes directly to
// the user's provider; OpenRouter routing stays under agent template control.)

/**
 * Local BYOK accounting: report the provider's real cost in cents. There is
 * no platform margin — the user pays their provider directly.
 */
function calculateUsedCredits(params: { costDollars: number }): number {
  const { costDollars } = params

  return Math.round(costDollars * 100)
}

/** The tier whose threshold the request's input tokens reach (highest wins). */
function pickPricingTier(
  tiers: ModelPricing['tiers'],
  inputTokens: number,
): NonNullable<ModelPricing['tiers']>[number] | undefined {
  if (!tiers?.length) return undefined
  let best: NonNullable<ModelPricing['tiers']>[number] | undefined
  for (const tier of tiers) {
    if (inputTokens < tier.minContextTokens) continue
    if (!best || tier.minContextTokens > best.minContextTokens) best = tier
  }
  return best
}

/**
 * M2-lite fallback: estimate spend from configured per-million pricing when
 * an endpoint does not report OpenRouter-style cost fields.
 *
 * ADR-31 extends this to the cache/reasoning/tier slots the catalog carries:
 * cache reads and writes are billed at their own rates when known (they are
 * a SUBSET of `inputTokens`, so the uncached remainder is billed at the input
 * rate), reasoning tokens are a subset of the output. Unknown rates fall back
 * to the matching input/output rate instead of being dropped.
 */
export function estimateCostDollars(
  usage:
    | {
        inputTokens?: number
        outputTokens?: number
        totalTokens?: number
        inputTokenDetails?: {
          cacheReadTokens?: number
          cacheWriteTokens?: number
        }
        outputTokenDetails?: { reasoningTokens?: number }
      }
    | undefined,
  pricing?: ModelPricing,
): number | undefined {
  if (!usage || !pricing) return undefined
  const hasRate =
    Object.entries(pricing).some(
      ([key, value]) => key !== 'currency' && typeof value === 'number',
    ) ||
    Boolean(pricing.tiers?.length) ||
    Boolean(pricing.contextOver200k)
  if (!hasRate) return undefined

  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  // Legacy >200k pricing is only used when no newer tier matched.
  const tier = pickPricingTier(pricing.tiers, input)
  const legacy =
    !tier && input > 200_000 ? pricing.contextOver200k : undefined

  const inputRate = tier?.input ?? legacy?.input ?? pricing.inputPerMillionTokens
  const outputRate =
    tier?.output ?? legacy?.output ?? pricing.outputPerMillionTokens
  const cacheReadRate =
    tier?.cacheRead ?? legacy?.cacheRead ?? pricing.cachedInputPerMillionTokens
  const cacheWriteRate =
    tier?.cacheWrite ?? legacy?.cacheWrite ?? pricing.cacheWritePerMillionTokens
  const reasoningRate = pricing.reasoningPerMillionTokens ?? outputRate

  const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0
  const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens ?? 0
  const uncachedInput = Math.max(0, input - cacheRead - cacheWrite)
  const reasoning = usage.outputTokenDetails?.reasoningTokens ?? 0
  const textOutput = Math.max(0, output - reasoning)

  const dollars =
    (uncachedInput * (inputRate ?? 0) +
      cacheRead * (cacheReadRate ?? inputRate ?? 0) +
      cacheWrite * (cacheWriteRate ?? inputRate ?? 0) +
      textOutput * (outputRate ?? 0) +
      reasoning * (reasoningRate ?? 0)) /
    1_000_000
  return dollars > 0 ? dollars : undefined
}

export function getProviderOptions(params: {
  model: string
  runId: string
  clientSessionId: string
  providerOptions?: ProviderMetadata
  agentProviderOptions?: OpenRouterProviderRoutingOptions
  n?: number
  costMode?: string
  cacheDebugCorrelation?: string
  extraCodebuffMetadata?: Record<string, string>
}): ProviderMetadata {
  const { providerOptions, agentProviderOptions } = params

  return {
    ...providerOptions,
    // Local BYOK: no hosted codebuff_metadata is attached to requests.
    // Agent-supplied OpenRouter routing options pass through untouched so
    // users who route through openrouter.ai keep provider-order control.
    ...(agentProviderOptions ? { openrouter: agentProviderOptions } : {}),
  }
}

// Usage accounting type for OpenRouter/Codebuff backend responses
// Forked from https://github.com/OpenRouterTeam/ai-sdk-provider/
type OpenRouterUsageAccounting = {
  cost: number | null
  costDetails: {
    upstreamInferenceCost: number | null
  }
}

function getModelProvider(model: LanguageModel): string {
  if (typeof model === 'string') return model
  return model.provider
}

/**
 * Inject a configured reasoning effort into the provider-option namespaces the
 * resolved provider may read. The resolved provider's own namespace wins so
 * custom gateway ids (e.g. "deepseek") receive the effort, while the legacy
 * "openaiCompatible"/"openai" names stay covered for stock providers.
 * ADR-27 (MC-1.5): per-model reasoning params (e.g. DashScope thinking_budget)
 * ride along under the same namespaces — each param keeps its own name
 * (keys pass through verbatim, no renaming to vendor-canonical spellings).
 */
/** One warning per provider — this runs on every request. */
const warnedAnthropicParams = new Set<string>()

function withConfiguredReasoningEffort(
  providerOptions: ProviderMetadata | undefined,
  reasoningEffort: string | undefined,
  providerName: string | undefined,
  reasoningParams?: Record<string, string | number | boolean>,
  reasoningWire?: ReasoningWireDescriptor,
): ProviderMetadata | undefined {
  // ADR-32: Anthropic-compatible endpoints read `anthropic.effort` /
  // `anthropic.thinking` — `reasoningEffort` is not in their schema and was
  // silently stripped before this. `claude.none` / auto-with-no-effort writes
  // nothing (never `thinking:{type:'disabled'}`, ADR-10).
  if (reasoningWire?.protocol === 'anthropic') {
    // ADR-32: Anthropic provider options only accept `effort` / `thinking`;
    // scalar `reasoning.params` have no expressible slot (the SDK schema would
    // strip them silently). Say so once instead of dropping them in silence
    // (§2.5 — a rejected setting is never console-quiet).
    if (reasoningParams && Object.keys(reasoningParams).length > 0) {
      const key = providerName ?? 'anthropic'
      if (!warnedAnthropicParams.has(key)) {
        warnedAnthropicParams.add(key)
        console.info(
          `[anybuff-compat] reasoning-params-dropped: ${key} — scalar reasoning.params cannot be expressed in Anthropic provider options; use reasoning.wire=claude.budget instead`,
        )
      }
    }
    const anthropicOptions = anthropicReasoningProviderOptions(
      reasoningWire,
      reasoningEffort,
    )
    if (!anthropicOptions) return providerOptions
    const merged: ProviderMetadata = { ...(providerOptions ?? {}) }
    merged.anthropic = {
      ...((merged.anthropic as Record<string, JSONValue | undefined> | undefined) ??
        {}),
      ...(anthropicOptions as Record<string, JSONValue | undefined>),
    }
    return merged
  }
  if (!reasoningEffort || reasoningEffort === 'default') return providerOptions
  const namespaces = new Set<string>(['openaiCompatible', 'openai'])
  if (providerName) namespaces.add(providerName)
  // Review round 1: reserved option keys — a declared param with one of these
  // names would clobber the option it collides with, so it is dropped here
  // (fail-loud at the endpoint is better than a silently rewritten effort).
  const reservedKeys = new Set(['reasoningEffort', 'enableThinking', 'thinkingBudget'])
  const params = Object.fromEntries(
    Object.entries(reasoningParams ?? {}).filter(([key]) => !reservedKeys.has(key)),
  )
  const merged: ProviderMetadata = { ...(providerOptions ?? {}) }
  for (const ns of namespaces) {
    merged[ns] = {
      ...((merged[ns] as Record<string, JSONValue | undefined> | undefined) ??
        {}),
      reasoningEffort,
      ...params,
    }
  }
  return merged
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Shared two-tier failure policy (PLAN.md §9.1):
 * - inner retries: transient network errors and retryable HTTP statuses,
 *   bounded by MAX_RETRIES_PER_MESSAGE with jittered exponential backoff;
 * - outer failover: auth (401/403), terminal 5xx after retries, content-policy
 *   blocks and context-overflow 400s (P0 A3) switch to the next configured
 *   failoverModels entry;
 * - overflow trim-retry (P0 A2): a context-overflow 400 first gets ONE
 *   in-place trim + same-model re-run before any failover classification.
 * Errors that are neither retry- nor failover-eligible (e.g. plain 400s)
 * throw immediately.
 */
async function runGenerationWithFailover<T>(params: {
  signal: AbortSignal
  model?: string
  /** Original request messages — input to the overflow trim decision (P0 A2). */
  messages?: Message[]
  logger: {
    warn: (obj: unknown, msg: string) => void
    error: (obj: unknown, msg: string) => void
    info?: (obj: unknown, msg: string) => void
  }
}, run: (args: {
  requestedModel?: string
  verbatim: boolean
  /** Trimmed request messages for the overflow retry (P0 A2). */
  messagesOverride?: Message[]
}) => Promise<T>): Promise<T> {
  const modelsToTry = resolveModelsToTry(params.model, loadProviderConfigSync())
  for (let m = 0; m < modelsToTry.length; m++) {
    let retries = 0
    let attemptMessages: Message[] | undefined
    let didTrimRetry = false
    let didMediaRetry = false
    while (true) {
      try {
        return await run({
          requestedModel: modelsToTry[m],
          verbatim: m > 0,
          messagesOverride: attemptMessages,
        })
      } catch (error) {
        if (params.signal.aborted) throw error
        const statusCode = getErrorStatusCode(error)
        // P0 A2: one in-place trim + same-model retry before any other
        // classification (only while nothing has been yielded — the generate
        // path cannot yield partials, so no flags needed here).
        if (isContextOverflowError(error) && !didTrimRetry) {
          const decision = decideContextOverflowTrim({
            error,
            messages: attemptMessages ?? params.messages ?? [],
            model: modelsToTry[m],
            alreadyTrimmed: false,
            logger: {
              info: (obj: unknown, msg?: string) =>
                (params.logger.info ?? params.logger.warn)(obj, msg ?? ''),
              warn: (obj: unknown, msg?: string) => params.logger.warn(obj, msg ?? ''),
              debug: () => undefined,
              error: () => undefined,
            },
          })
          if (decision.trim) {
            didTrimRetry = true
            attemptMessages = decision.messages
            continue
          }
          // no-window / irreducible: fall through to failover classification.
        }
        // ADR-43: a plain 400 with images in the request is usually the chat
        // model rejecting media. Strip images once and retry the same model
        // before treating the 400 as terminal. Never retry after partial
        // output (the generate path has none).
        if (
          (statusCode === 400 || statusCode === 413 || statusCode === 422) &&
          !didMediaRetry
        ) {
          const strippedMessages = stripImageInputs(
            attemptMessages ?? params.messages ?? [],
          )
          if (strippedMessages) {
            didMediaRetry = true
            attemptMessages = strippedMessages
            commitMediaStrip(params.messages, strippedMessages, didTrimRetry)
            params.logger.warn(
              {
                model: modelsToTry[m],
                code: 'media-rejected',
                error: error instanceof Error ? error.message : String(error),
              },
              '[anybuff-image] provider rejected image input; retrying without media once',
            )
            continue
          }
        }
        const failoverEligible = isFailoverEligibleError(error)
        const retryEligible =
          (statusCode !== undefined && isRetryableStatusCode(statusCode)) ||
          isTransientNetworkError(error)
        if (!failoverEligible && !retryEligible) {
          throw normalizeProviderContentPolicyError(error) ?? error
        }
        if (
          !failoverEligible &&
          retryEligible &&
          retries < MAX_RETRIES_PER_MESSAGE - 1
        ) {
          retries++
          params.logger.warn(
            {
              model: modelsToTry[m],
              attempt: retries,
              statusCode,
              error: error instanceof Error ? error.message : String(error),
            },
            'Transient LLM error; retrying the same model',
          )
          await sleep(computeBackoffDelayMs({ attempt: retries - 1 }))
          continue
        }
        if (m < modelsToTry.length - 1) {
          params.logger.warn(
            {
              failedModel: modelsToTry[m],
              nextModel: modelsToTry[m + 1],
              statusCode,
              failoverEligible,
              error: error instanceof Error ? error.message : String(error),
            },
            failoverEligible
              ? 'Failover-eligible LLM error; switching to next configured model'
              : 'LLM retries exhausted; failing over to next configured model',
          )
          break
        }
        throw normalizeProviderContentPolicyError(error) ?? error
      }
    }
  }
  throw new Error('AnyBuff model failover loop exited unexpectedly')
}

export const MEDIA_STRIPPED_TEXT =
  '[Image omitted: the provider rejected image input.]'

/**
 * ADR-43: a chat provider can reject an image that `view_image` returned (a
 * format/size limit, or a model that is not actually vision-capable). Strip
 * image parts from the request exactly once and retry the same model so a
 * single rejected attachment cannot wedge the conversation forever.
 */
function commitStrippedMessages(
  target: Message[] | undefined,
  stripped: Message[],
): void {
  if (!target) return
  // `params.messages` is the runtime's append-only history array. Mutating it
  // in place means later agent steps do not replay the same rejected media
  // and pay the failing request again. If a caller passed a copy this is a
  // harmless no-op on its own request (which uses `attemptMessages`).
  try {
    target.splice(0, target.length, ...stripped)
  } catch {
    // Read-only history copy: the request still uses attemptMessages.
  }
}

/**
 * Commit a media strip to the runtime history.
 *
 * When a context-overflow trim already rewrote `attemptMessages`, committing
 * that copy would make a per-request trim permanent. Commit the ORIGINAL
 * history minus images instead, so the next agent step does not replay the
 * same rejected media and pay for the failing request again.
 */
export function commitMediaStrip(
  target: Message[] | undefined,
  strippedAttempt: Message[],
  alreadyTrimmed: boolean,
): void {
  if (!target) return
  if (alreadyTrimmed) {
    const strippedOriginal = stripImageInputs(target)
    if (strippedOriginal) commitStrippedMessages(target, strippedOriginal)
    return
  }
  commitStrippedMessages(target, strippedAttempt)
}

export function stripImageInputs(messages: Message[]): Message[] | undefined {
  let changed = false
  const stripped = messages.map((message) => {
    if (message.role === 'user' && Array.isArray(message.content)) {
      const content = message.content.filter((part) => part.type !== 'image')
      if (content.length !== message.content.length) {
        changed = true
        // Always leave a marker, even when the message still has text. Silently
        // dropping the picture makes the model answer as if it had seen it.
        return {
          ...message,
          content: [
            ...content,
            {
              type: 'text' as const,
              text: MEDIA_STRIPPED_TEXT,
            },
          ],
        }
      }
    }
    if (message.role === 'tool' && Array.isArray(message.content)) {
      const content = message.content.filter((part) => part.type !== 'media')
      if (content.length !== message.content.length) {
        changed = true
        // A rejected `view_image` must not leave its `viewed: true` metadata
        // behind — the model would claim it saw pixels it never received.
        if (message.toolName === 'view_image') {
          return {
            ...message,
            content: [
              {
                type: 'json' as const,
                value: {
                  errorMessage:
                    'The provider rejected the image. Do not claim you saw it; describe the edit from the user\'s words instead.',
                },
              },
            ],
          }
        }
        return {
          ...message,
          content:
            content.length > 0
              ? content
              : [
                  {
                    type: 'json' as const,
                    value: { errorMessage: MEDIA_STRIPPED_TEXT },
                  },
                ],
        }
      }
    }
    return message
  })
  return changed ? stripped : undefined
}

function emitCacheDebugProviderRequest(params: {
  callback?: (params: {
    provider: string
    rawBody: unknown
    normalizedBody?: unknown
  }) => void
  provider: string
  rawBody: unknown
}) {
  if (!params.callback) return

  const normalized = normalizeProviderRequestBodyForCacheDebug({
    provider: params.provider,
    body: params.rawBody,
  })

  params.callback({
    provider: params.provider,
    rawBody: params.rawBody,
    normalizedBody: normalized,
  })
}

function emitCacheDebugUsage(params: {
  callback?: (usage: {
    inputTokens: number
    outputTokens: number
    reasoningOutputTokens?: number
    cachedInputTokens: number
    totalTokens: number
  }) => void
  usage: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    inputTokenDetails?: {
      cacheReadTokens?: number
    }
    outputTokenDetails?: {
      reasoningTokens?: number
    }
  }
}) {
  if (!params.callback) return

  params.callback({
    inputTokens: params.usage.inputTokens ?? 0,
    outputTokens: params.usage.outputTokens ?? 0,
    ...(params.usage.outputTokenDetails?.reasoningTokens !== undefined
      ? {
          reasoningOutputTokens:
            params.usage.outputTokenDetails.reasoningTokens,
        }
      : {}),
    cachedInputTokens: params.usage.inputTokenDetails?.cacheReadTokens ?? 0,
    totalTokens: params.usage.totalTokens ?? 0,
  })
}

type StreamAttemptFlags = {
  /** Any visible answer content was already streamed to the consumer. */
  yieldedContent: boolean
  /** A tool call was streamed: actionable even with no text. */
  yieldedToolCall: boolean
  /** Native reasoning streamed: failover would duplicate the segment. */
  yieldedReasoning: boolean
}

/**
 * Streaming prompt with two-tier failure handling (PLAN.md §9.1). The inner
 * retry and outer failover loops only restart a model attempt while NOTHING
 * has been yielded — partial output is never duplicated or truncated by a
 * failover.
 */
export async function* promptAiSdkStream(
  params: ParamsOf<PromptAiSdkStreamFn>,
): ReturnType<PromptAiSdkStreamFn> {
  const { logger } = params
  const { providerOptions: originalProviderOptions } = params

  if (params.signal.aborted) {
    logger.info(
      {
        userId: params.userId,
        userInputId: params.userInputId,
      },
      'Skipping stream due to canceled user input',
    )
    return promptAborted('User cancelled input')
  }

  const primaryModel =
    typeof params.model === 'string'
      ? params.model
      : ((params.model as unknown as { toString(): string } | undefined)?.toString() ??
        undefined)
  const modelsToTry = resolveModelsToTry(primaryModel, loadProviderConfigSync())

  for (let m = 0; m < modelsToTry.length; m++) {
    let retries = 0
    // P0 A2: per-model-attempt trim state. `attemptMessages` holds the
    // (possibly trimmed) request for the current model; reset per model.
    let attemptMessages: Message[] | undefined
    let didTrimRetry = false
    let didMediaRetry = false
    while (true) {
      const flags: StreamAttemptFlags = {
        yieldedContent: false,
        yieldedToolCall: false,
        yieldedReasoning: false,
      }
      try {
        const result = yield* streamOnce(
          params,
          originalProviderOptions,
          modelsToTry[m],
          m > 0,
          flags,
          attemptMessages,
        )
        return result
      } catch (error) {
        if (params.signal.aborted || flags.yieldedContent || flags.yieldedToolCall || flags.yieldedReasoning) {
          throw error
        }
        const statusCode = getErrorStatusCode(error)
        // P0 A2: context-overflow 400 → one in-place trim + same-model retry
        // before failover classification. Only valid while nothing has been
        // yielded (guaranteed by the guard above).
        if (isContextOverflowError(error) && !didTrimRetry) {
          const decision = decideContextOverflowTrim({
            error,
            messages: attemptMessages ?? params.messages,
            model: modelsToTry[m],
            alreadyTrimmed: false,
            logger,
          })
          if (decision.trim) {
            didTrimRetry = true
            attemptMessages = decision.messages
            continue
          }
          // no-window / irreducible: fall through to failover classification.
        }
        // ADR-43: strip rejected image input once, same model. The guard above
        // guarantees nothing was streamed yet, so this cannot duplicate output.
        if (
          (statusCode === 400 || statusCode === 413 || statusCode === 422) &&
          !didMediaRetry
        ) {
          const strippedMessages = stripImageInputs(
            attemptMessages ?? params.messages ?? [],
          )
          if (strippedMessages) {
            didMediaRetry = true
            attemptMessages = strippedMessages
            commitMediaStrip(params.messages, strippedMessages, didTrimRetry)
            logger.warn(
              {
                model: modelsToTry[m],
                code: 'media-rejected',
                error: error instanceof Error ? error.message : String(error),
              },
              '[anybuff-image] provider rejected image input; retrying without media once',
            )
            continue
          }
        }
        const failoverEligible = isFailoverEligibleError(error)
        const retryEligible =
          (statusCode !== undefined && isRetryableStatusCode(statusCode)) ||
          isTransientNetworkError(error)
        if (!failoverEligible && !retryEligible) {
          throw normalizeProviderContentPolicyError(error) ?? error
        }
        if (
          !failoverEligible &&
          retryEligible &&
          retries < MAX_RETRIES_PER_MESSAGE - 1
        ) {
          retries++
          logger.warn(
            {
              model: modelsToTry[m],
              attempt: retries,
              statusCode,
              error: error instanceof Error ? error.message : String(error),
            },
            'Transient LLM stream error; retrying the same model',
          )
          await sleep(computeBackoffDelayMs({ attempt: retries - 1 }))
          continue
        }
        if (m < modelsToTry.length - 1) {
          logger.warn(
            {
              failedModel: modelsToTry[m],
              nextModel: modelsToTry[m + 1],
              statusCode,
              failoverEligible,
              error: error instanceof Error ? error.message : String(error),
            },
            failoverEligible
              ? 'Failover-eligible LLM stream error; switching to next configured model'
              : 'LLM stream retries exhausted; failing over to next configured model',
          )
          break
        }
        throw normalizeProviderContentPolicyError(error) ?? error
      }
    }
  }
  throw new Error('AnyBuff model failover loop exited unexpectedly')
}

async function* streamOnce(
  params: ParamsOf<PromptAiSdkStreamFn>,
  originalProviderOptions: ProviderMetadata | undefined,
  requestedModel: string | undefined,
  verbatim: boolean,
  flags: StreamAttemptFlags,
  /** Trimmed request messages for the overflow retry (P0 A2). */
  messagesOverride?: Message[],
): ReturnType<PromptAiSdkStreamFn> {
  const { providerOptions: _ignoredOriginal, ...streamParams } = params

  const { logger } = params
  const agentChunkMetadata =
    params.agentId != null ? { agentId: params.agentId } : undefined

  const { model: aiSDKModel, reasoningEffort, reasoningParams, reasoningWire, compatibility, pricing } = await getModelForRequest({
    apiKey: params.apiKey,
    model: requestedModel ?? params.model,
    agentId: params.agentId,
    preferModelParam: verbatim ? true : undefined,
  })
  const resolvedProviderName =
    typeof aiSDKModel === 'object' && aiSDKModel !== null && 'provider' in aiSDKModel
      ? String((aiSDKModel as { provider: unknown }).provider).split('.')[0].trim()
      : undefined

  // §9.2 compat: strict OpenAI-compatible endpoints reject Anthropic-style
  // cache_control metadata; strip unless the provider opts into caching.
  const effectiveParams = {
    ...params,
    ...(messagesOverride !== undefined ? { messages: messagesOverride } : {}),
    includeCacheControl:
      compatibility?.stripCacheControl === true ? false : params.includeCacheControl,
  }

  void logger

  const response = streamText({
    ...streamParams,
    abortSignal: params.signal,
    prompt: undefined,
    model: aiSDKModel,
    messages: convertCbToModelMessages(effectiveParams),
    allowSystemInMessages: true,
    include: {
      ...streamParams.include,
      requestBody: true,
    },
    providerOptions: withConfiguredReasoningEffort(
      getProviderOptions({
        ...params,
        providerOptions: originalProviderOptions,
        agentProviderOptions: params.agentProviderOptions,
      }),
      reasoningEffort,
      resolvedProviderName,
      reasoningParams,
      reasoningWire,
    ),
    // Handle tool call errors gracefully by passing them through to our validation layer
    // instead of throwing (which would halt the agent). The only special case is when
    // the tool name matches a spawnable agent - transform those to spawn_agents calls.
    experimental_repairToolCall: async ({ toolCall, tools, error }) => {
      const { spawnableAgents = [], localAgentTemplates = {} } = params
      const toolName = toolCall.toolName

      // Check if this is a NoSuchToolError for a spawnable agent
      // If so, transform to spawn_agents call
      if (NoSuchToolError.isInstance(error) && 'spawn_agents' in tools) {
        // Also check for underscore variant (e.g., "file_picker" -> "file-picker")
        const toolNameWithHyphens = toolName.replace(/_/g, '-')

        const matchingAgentId = spawnableAgents.find((agentId) => {
          const withoutVersion = agentId.split('@')[0]
          const parts = withoutVersion.split('/')
          const agentName = parts[parts.length - 1]
          return (
            agentName === toolName ||
            agentName === toolNameWithHyphens ||
            agentId === toolName
          )
        })
        const isSpawnableAgent = matchingAgentId !== undefined
        const isLocalAgent =
          toolName in localAgentTemplates ||
          toolNameWithHyphens in localAgentTemplates

        if (isSpawnableAgent || isLocalAgent) {
          // Transform agent tool call to spawn_agents
          const deepParseJson = (value: unknown): unknown => {
            if (typeof value === 'string') {
              try {
                return deepParseJson(JSON.parse(value))
              } catch {
                return value
              }
            }
            if (Array.isArray(value)) return value.map(deepParseJson)
            if (value !== null && typeof value === 'object') {
              return Object.fromEntries(
                Object.entries(value).map(([k, v]) => [k, deepParseJson(v)]),
              )
            }
            return value
          }

          let input: Record<string, unknown> = {}
          try {
            const rawInput =
              typeof toolCall.input === 'string'
                ? JSON.parse(toolCall.input)
                : (toolCall.input as Record<string, unknown>)
            input = deepParseJson(rawInput) as Record<string, unknown>
          } catch {
            // If parsing fails, use empty object
          }

          const prompt =
            typeof input.prompt === 'string' ? input.prompt : undefined
          const agentParams = Object.fromEntries(
            Object.entries(input).filter(
              ([key, value]) =>
                !(key === 'prompt' && typeof value === 'string'),
            ),
          )

          // Use the matching agent ID or corrected name with hyphens
          const correctedAgentType =
            matchingAgentId ??
            (toolNameWithHyphens in localAgentTemplates
              ? toolNameWithHyphens
              : toolName)

          const spawnAgentsInput = {
            agents: [
              {
                agent_type: correctedAgentType,
                ...(prompt !== undefined && { prompt }),
                ...(Object.keys(agentParams).length > 0 && {
                  params: agentParams,
                }),
              },
            ],
          }

          logger.info(
            { originalToolName: toolName, transformedInput: spawnAgentsInput },
            'Transformed agent tool call to spawn_agents',
          )

          return {
            ...toolCall,
            toolName: 'spawn_agents',
            input: JSON.stringify(spawnAgentsInput),
          }
        }
      }

      // For all other cases (invalid args, unknown tools, etc.), pass through
      // the original tool call.
      logger.info(
        {
          toolName,
          errorType: error.name,
          error: error.message,
        },
        'Tool error - passing through for graceful error handling',
      )
      return toolCall
    },
  })

  let usageReported = false
  let usageIncompleteReported = false
  const reportUsageIncomplete = () => {
    if (usageReported || usageIncompleteReported) return
    usageIncompleteReported = true
    params.onUsageIncomplete?.()
  }
  const reportUsage = (usage: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    inputTokenDetails?: {
      cacheReadTokens?: number
    }
    outputTokenDetails?: {
      reasoningTokens?: number
    }
  }) => {
    if (usageReported || usageIncompleteReported) return
    usageReported = true
    emitCacheDebugUsage({
      callback: params.onCacheDebugUsageReceived,
      usage,
    })
    emitCacheDebugUsage({
      callback: params.onUsageReceived,
      usage,
    })
  }

  let costReported = false
  let finishProviderMetadata: ProviderMetadata | undefined
  const reportCost = async (
    providerMetadata: ProviderMetadata | undefined,
    fallbackDollars?: number,
  ) => {
    if (costReported) return
    const openrouterUsage = providerMetadata?.codebuff?.usage as
      | OpenRouterUsageAccounting
      | undefined
    let costOverrideDollars = openrouterUsage
      ? (openrouterUsage.cost ?? 0) +
        (openrouterUsage.costDetails?.upstreamInferenceCost ?? 0)
      : undefined
    // M2-lite: endpoints that report no OpenRouter-style cost still get real
    // spend when the provider config declares per-million pricing.
    if (!costOverrideDollars && fallbackDollars) {
      costOverrideDollars = fallbackDollars
    }
    if (!params.onCostCalculated || !costOverrideDollars) return
    costReported = true
    await params.onCostCalculated(
      calculateUsedCredits({ costDollars: costOverrideDollars }),
    )
  }

  const stopSequenceHandler = new StopSequenceHandler(params.stopSequences)

  // Track if we've yielded any content - if so, we can't safely fall back
  let hasYieldedContent = false
  // Native reasoning is not visible answer content, but it distinguishes a
  // silent model stop from a legitimate empty completion.
  let hasReceivedReasoning = false
  // Tool calls tracked separately: a step that produced tool calls is
  // actionable even with no text, so it is never a silent stop.
  let hasYieldedToolCall = false

  // A healthy stream always delivers a finish part with a real finishReason
  // (and usage) before ending; its absence after the loop means the
  // connection was cut mid-response. See stream-interruption.ts.
  let finishInfo: StreamFinishInfo | undefined
  // Bun/undici can throw when a response body is severed instead of ending the
  // iterator cleanly. Feed that through the same capped continuation path as a
  // clean end without a finish marker.
  let thrownStreamRecovery: StreamEndRecovery | undefined
  const streamIterator = response.stream[Symbol.asyncIterator]()
  const recoverThrownStream = (error: unknown): StreamEndRecovery | null => {
    const recovery = classifyThrownStreamRecovery({
      aborted: params.signal.aborted,
      error,
    })
    if (!recovery) return null
    // These final-result promises can reject with the same transport error.
    // Observe them now so the recovery yield below cannot leave an unhandled
    // rejection while the consumer starts the continuation step.
    void Promise.allSettled([
      response.response,
      response.request,
      response.usage,
      response.providerMetadata,
    ])
    return recovery
  }

  while (true) {
    let iteration: Awaited<ReturnType<typeof streamIterator.next>>
    try {
      iteration = await streamIterator.next()
    } catch (error) {
      if (params.signal.aborted) reportUsageIncomplete()
      const recovery = recoverThrownStream(error)
      if (!recovery) throw error
      thrownStreamRecovery = recovery
      break
    }
    if (iteration.done) break
    const chunkValue = iteration.value
    if (chunkValue.type === 'finish-step') {
      finishProviderMetadata = chunkValue.providerMetadata as
        | ProviderMetadata
        | undefined
    }
    if (chunkValue.type === 'finish') {
      finishInfo = streamFinishInfoOf(
        chunkValue,
        typeof aiSDKModel !== 'string' &&
          aiSDKModel.specificationVersion === 'v2',
      )
      if (finishInfo.hasUsage) reportUsage(chunkValue.totalUsage)
      await reportCost(finishProviderMetadata)
    }
    if (chunkValue.type !== 'text-delta') {
      const flushed = stopSequenceHandler.flush()
      if (flushed) {
        hasYieldedContent = true
        flags.yieldedContent = true
        yield {
          type: 'text',
          text: flushed,
          ...(agentChunkMetadata ?? {}),
        }
      }
    }
    if (chunkValue.type === 'error') {
      if (params.signal.aborted) reportUsageIncomplete()
      // Error chunks are usually model/tool/API failures. Some runtimes surface
      // a response-body transport drop here instead of rejecting iterator.next;
      // the final branch below recognizes that one recoverable exception.

      const errorBody = APICallError.isInstance(chunkValue.error)
        ? chunkValue.error.responseBody
        : undefined
      const mainErrorMessage =
        chunkValue.error instanceof Error
          ? chunkValue.error.message
          : typeof chunkValue.error === 'string'
            ? chunkValue.error
            : JSON.stringify(chunkValue.error)
      const errorMessage = buildArray([mainErrorMessage, errorBody]).join('\n')

      // Pass these errors back to the agent so it can see what went wrong and retry.
      // Note: If you find any other error types that should be passed through to the agent, add them here!
      if (
        NoSuchToolError.isInstance(chunkValue.error) ||
        InvalidToolInputError.isInstance(chunkValue.error) ||
        ToolCallRepairError.isInstance(chunkValue.error) ||
        TypeValidationError.isInstance(chunkValue.error)
      ) {
        logger.warn(
          {
            chunk: { ...chunkValue, error: undefined },
            error: getErrorObject(chunkValue.error),
            model: params.model,
          },
          'Tool call error in AI SDK stream - passing through to agent to retry',
        )
        yield {
          type: 'error',
          message: errorMessage,
        }
        continue
      }

      // A transport error can also arrive as an AI SDK error chunk instead of
      // making iterator.next() reject. Recover both runtime shapes identically.
      const recovery = recoverThrownStream(chunkValue.error)
      if (recovery) {
        thrownStreamRecovery = recovery
        break
      }

      logger.error(
        {
          chunk: { ...chunkValue, error: undefined },
          error: getErrorObject(chunkValue.error),
          model: params.model,
        },
        'Error in AI SDK stream',
      )

      // For all other errors, throw them -- they are fatal.
      throw chunkValue.error
    }
    if (chunkValue.type === 'reasoning-delta') {
      if (chunkValue.text) {
        hasReceivedReasoning = true
        // Reasoning is not answer content, but a failover restart after it
        // streamed would duplicate the whole thinking segment in the UI.
        flags.yieldedReasoning = true
      }
      const reasoningExcluded = (['openrouter', 'codebuff'] as const).some(
        (p) =>
          (params.providerOptions?.[p] as OpenRouterProviderOptions | undefined)
            ?.reasoning?.exclude,
      )
      if (!reasoningExcluded) {
        yield {
          type: 'reasoning',
          text: chunkValue.text,
        }
      }
    }
    if (chunkValue.type === 'reasoning-end') {
      if (chunkValue.providerMetadata) {
        hasReceivedReasoning = true
        yield {
          type: 'reasoning',
          text: '',
          providerOptions: chunkValue.providerMetadata as ProviderMetadata,
        }
      }
    }
    if (chunkValue.type === 'text-delta') {
      if (!params.stopSequences) {
        if (chunkValue.text) {
          hasYieldedContent = true
          flags.yieldedContent = true
          yield {
            type: 'text',
            text: chunkValue.text,
            ...(agentChunkMetadata ?? {}),
          }
        }
        continue
      }

      const stopSequenceResult = stopSequenceHandler.process(chunkValue.text)
      if (stopSequenceResult.text) {
        hasYieldedContent = true
        flags.yieldedContent = true
        yield {
          type: 'text',
          text: stopSequenceResult.text,
          ...(agentChunkMetadata ?? {}),
        }
      }
    }
    if (chunkValue.type === 'tool-call') {
      hasYieldedToolCall = true
      flags.yieldedToolCall = true
      yield chunkValue
    }
  }
  const flushed = stopSequenceHandler.flush()
  if (flushed) {
    hasYieldedContent = true
    flags.yieldedContent = true
    yield {
      type: 'text',
      text: flushed,
      ...(agentChunkMetadata ?? {}),
    }
  }

  if (params.signal.aborted) reportUsageIncomplete()
  if (thrownStreamRecovery && params.signal.aborted) {
    return promptAborted('User cancelled input')
  }
  const recovery =
    thrownStreamRecovery ??
    classifyStreamEndRecovery({
      aborted: params.signal.aborted,
      finish: finishInfo,
      receivedReasoning: hasReceivedReasoning,
      yieldedText: hasYieldedContent,
      yieldedToolCall: hasYieldedToolCall,
    })
  if (recovery) {
    reportUsageIncomplete()
    // The stream ended in a recoverable silent stop (connection cut, or
    // reasoning ended without an answer). Yield an error chunk instead of
    // ending like a normal completion: the agent loop appends the note to
    // the conversation and forces another step (with a consecutive cap), so
    // the model continues rather than the turn silently stopping.
    logger.warn(
      {
        // axiomEvent bypasses the CLI's default redaction of non-error log
        // payloads (see common/src/util/axiom-only-log.ts) — without it,
        // `source`/`model`/etc. below would ship to Axiom as a
        // {kind, keyCount, keys} shape summary instead of real values,
        // since only error/fatal-level CLI logs ship raw data otherwise.
        // Queryable via scripts/logs/stream-interruptions.ts — one event per
        // detection. Outcomes (rescued/gave_up) are emitted by the agent
        // loop, which knows the consecutive streak.
        axiomEvent: STREAM_RECOVERY_EVENT,
        metric: 'stream_recovery_detected',
        source: recovery.source,
        model: params.model,
        userId: params.userId,
        userInputId: params.userInputId,
        finishReason: finishInfo?.finishReason,
        hasYieldedContent,
        hasReceivedReasoning,
      },
      'Completion stream ended without a usable response; forcing a retry step',
    )
    yield {
      type: 'error',
      source: recovery.source,
      message: recovery.message,
    }
  }

  // A thrown response body has no reliable final metadata to collect. The
  // recovery chunk above preserves partial output and forces a fresh agent
  // step, which continues from that saved context.
  if (thrownStreamRecovery) return promptSuccess(null)

  const responseValue = await response.response
  const messageId = responseValue.id

  const requestMetadata = await response.request
  emitCacheDebugProviderRequest({
    callback: params.onCacheDebugProviderRequestBuilt,
    provider: getModelProvider(aiSDKModel),
    rawBody: requestMetadata.body,
  })

  const usageResult = await response.usage
  if (finishInfo?.hasUsage) reportUsage(usageResult)
  else reportUsageIncomplete()

  const providerMetadata = (await response.providerMetadata) ?? {}
  await reportCost(
    providerMetadata as ProviderMetadata,
    estimateCostDollars(usageResult, pricing),
  )

  return promptSuccess(messageId)
}

export async function promptAiSdk(
  params: ParamsOf<PromptAiSdkFn>,
): ReturnType<PromptAiSdkFn> {
  const { logger } = params

  if (params.signal.aborted) {
    logger.info(
      {
        userId: params.userId,
        userInputId: params.userInputId,
      },
      'Skipping prompt due to canceled user input',
    )
    return promptAborted('User cancelled input')
  }

  return runGenerationWithFailover(
    { signal: params.signal, model: typeof params.model === 'string' ? params.model : undefined, messages: params.messages, logger },
    async ({ requestedModel, verbatim, messagesOverride }) => {
    const { model: aiSDKModel, reasoningEffort, reasoningParams, reasoningWire, compatibility, pricing } = await getModelForRequest({
      apiKey: params.apiKey,
      model: requestedModel ?? params.model,
      agentId: params.agentId,
      preferModelParam: verbatim ? true : undefined,
    })
    const effectiveParams = {
      ...params,
      ...(messagesOverride !== undefined ? { messages: messagesOverride } : {}),
      includeCacheControl:
        compatibility?.stripCacheControl === true ? false : params.includeCacheControl,
    }

    const response = await generateText({
      ...params,
      prompt: undefined,
      model: aiSDKModel,
      messages: convertCbToModelMessages(effectiveParams),
      allowSystemInMessages: true,
      include: {
        ...params.include,
        requestBody: true,
      },
      providerOptions: withConfiguredReasoningEffort(
        getProviderOptions({
          ...params,
          agentProviderOptions: params.agentProviderOptions,
          cacheDebugCorrelation: params.cacheDebugCorrelation,
        }),
        reasoningEffort,
        getModelProvider(aiSDKModel).split('.')[0].trim(),
        reasoningParams,
        reasoningWire,
      ),
    })
    emitCacheDebugProviderRequest({
      callback: params.onCacheDebugProviderRequestBuilt,
      provider: getModelProvider(aiSDKModel),
      rawBody: response.request?.body,
    })
    emitCacheDebugUsage({
      callback: params.onCacheDebugUsageReceived,
      usage: response.usage,
    })
    const content = response.text

    const providerMetadata = response.providerMetadata ?? {}
    let costOverrideDollars: number | undefined
    if (providerMetadata.codebuff) {
      if (providerMetadata.codebuff.usage) {
        const openrouterUsage = providerMetadata.codebuff
          .usage as OpenRouterUsageAccounting

        costOverrideDollars =
          (openrouterUsage.cost ?? 0) +
          (openrouterUsage.costDetails?.upstreamInferenceCost ?? 0)
      }
    }

    // Call the cost callback if provided
    // Pricing fallback (M2-lite) for endpoints without cost fields
    let effectiveCostDollars = costOverrideDollars
    if (!effectiveCostDollars) {
      effectiveCostDollars = estimateCostDollars(response.usage, pricing)
    }
    if (params.onCostCalculated && effectiveCostDollars) {
      await params.onCostCalculated(
        calculateUsedCredits({ costDollars: effectiveCostDollars }),
      )
    }

    return promptSuccess(content)
    },
  )
}

export async function promptAiSdkStructured<T>(
  params: PromptAiSdkStructuredInput<T>,
): PromptAiSdkStructuredOutput<T> {
  const { logger } = params

  if (params.signal.aborted) {
    logger.info(
      {
        userId: params.userId,
        userInputId: params.userInputId,
      },
      'Skipping structured prompt due to canceled user input',
    )
    return promptAborted('User cancelled input')
  }

  return runGenerationWithFailover(
    { signal: params.signal, model: typeof params.model === 'string' ? params.model : undefined, messages: params.messages, logger },
    async ({ requestedModel, verbatim, messagesOverride }) => {
    const { model: aiSDKModel, reasoningEffort, reasoningParams, reasoningWire, compatibility, pricing } = await getModelForRequest({
      apiKey: params.apiKey,
      model: requestedModel ?? params.model,
      agentId: params.agentId,
      preferModelParam: verbatim ? true : undefined,
    })
    const effectiveParams = {
      ...params,
      ...(messagesOverride !== undefined ? { messages: messagesOverride } : {}),
      includeCacheControl:
        compatibility?.stripCacheControl === true ? false : params.includeCacheControl,
    }

    const response = await generateText({
      ...params,
      prompt: undefined,
      model: aiSDKModel,
      output: Output.object({ schema: params.schema }),
      messages: convertCbToModelMessages(effectiveParams),
      allowSystemInMessages: true,
      include: { requestBody: true },
      providerOptions: withConfiguredReasoningEffort(
        getProviderOptions({
          ...params,
          agentProviderOptions: params.agentProviderOptions,
          cacheDebugCorrelation: params.cacheDebugCorrelation,
        }),
        reasoningEffort,
        getModelProvider(aiSDKModel).split('.')[0].trim(),
        reasoningParams,
        reasoningWire,
      ),
    })

    emitCacheDebugProviderRequest({
      callback: params.onCacheDebugProviderRequestBuilt,
      provider: getModelProvider(aiSDKModel),
      rawBody: response.request?.body,
    })
    emitCacheDebugUsage({
      callback: params.onCacheDebugUsageReceived,
      usage: response.usage,
    })

    const content = response.output

    const providerMetadata = response.providerMetadata ?? {}
    let costOverrideDollars: number | undefined
    if (providerMetadata.codebuff) {
      if (providerMetadata.codebuff.usage) {
        const openrouterUsage = providerMetadata.codebuff
          .usage as OpenRouterUsageAccounting

        costOverrideDollars =
          (openrouterUsage.cost ?? 0) +
          (openrouterUsage.costDetails?.upstreamInferenceCost ?? 0)
      }
    }

    // Call the cost callback if provided
    // Pricing fallback (M2-lite) for endpoints without cost fields
    let effectiveCostDollars = costOverrideDollars
    if (!effectiveCostDollars) {
      effectiveCostDollars = estimateCostDollars(response.usage, pricing)
    }
    if (params.onCostCalculated && effectiveCostDollars) {
      await params.onCostCalculated(
        calculateUsedCredits({ costDollars: effectiveCostDollars }),
      )
    }

    return promptSuccess(content)
    },
  )
}