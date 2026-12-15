import type { TrackEventFn } from './analytics'
import type { ConsumeCreditsWithFallbackFn } from './billing'
import type {
  HandleStepsLogChunkFn,
  RequestFilesFn,
  RequestMcpToolDataFn,
  RequestOptionalFileFn,
  RequestToolCallFn,
  SendActionFn,
  SendSubagentChunkFn,
} from './client'
import type {
  AddAgentStepFn,
  DatabaseAgentCache,
  FetchAgentFromDatabaseFn,
  FinishAgentRunFn,
  GetUserInfoFromApiKeyFn,
  StartAgentRunFn,
} from './database'
import type { ClientEnv, CiEnv } from './env'
import type {
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredFn,
} from './llm'
import type { Logger } from './logger'
import type { TraceWriter } from './trace'

/**
 * Selectable web search providers for the web_search tool (AnyBuff BYOK seam).
 * DuckDuckGo is retired: its HTML endpoint is behind an anti-bot wall, so it
 * no longer returns usable results.
 */
export type WebSearchProviderId =
  | 'firecrawl'
  | 'anysearch'
  | 'exa-mcp'
  | 'brave'
  | 'tavily'
  | 'tinyfish'

/**
 * Host-injected web search configuration. Keys travel via the run-options
 * channel (ADR-12) — they must never be written to process.env.
 */
export type WebSearchOptions = {
  provider: WebSearchProviderId
  /**
   * Per-provider API keys (optional). Keyless providers — Firecrawl,
   * AnySearch and Exa MCP — serve requests without an entry and only use the
   * key for higher quota; Brave/Tavily/Tinyfish require one. Every configured
   * key is forwarded so the fallback chain can use it, not just the primary's.
   */
  keys?: Partial<Record<WebSearchProviderId, string>>
}

/** One image produced by the image generation seam. */
export type GeneratedImage = {
  imageId: string
  path: string
  mimeType: string
  width: number
  height: number
  model: string
  /** Set when the edit source was an image_path (project-relative display value). */
  sourcePath?: string
  /** Set when the edit source was one or more image_ids. */
  editedFrom?: string[]
}

/**
 * Host/SDK image generation seam. The SDK owns provider resolution, HTTP,
 * byte validation and asset storage; agent-runtime only speaks tool semantics.
 */
export type ImageGenerationDeps = {
  /** `${providerId}/${model}` — display and diagnostics. */
  model: string
  maxPerRun: number
  /** max(8, maxPerRun + 4); counts failed attempts too. */
  maxAttempts: number
  /** True only when the chat model accepts image input; listing works either way. */
  canViewImages: boolean
  /** False in Chat mode: image_path is not available there. */
  allowProjectPaths: boolean
  createImage: (input: {
    prompt: string
    aspectRatio: string
    signal: AbortSignal
  }) => Promise<GeneratedImage>
  editImage: (input: {
    prompt: string
    aspectRatio?: string
    /** Mutually exclusive with sourcePath. */
    sourceImageIds?: string[]
    /** Mutually exclusive with sourceImageIds. */
    sourcePath?: string
    signal: AbortSignal
  }) => Promise<GeneratedImage>
  viewImage: (input: {
    /** Mutually exclusive with imagePath. */
    imageId?: string
    /** Mutually exclusive with imageId. */
    imagePath?: string
    signal: AbortSignal
  }) => Promise<{
    path: string
    data: string
    mimeType: string
    width: number
    height: number
  }>
  listImages: (input: {
    offset?: number
    signal: AbortSignal
  }) => Promise<{
    images: Array<{
      imageId: string
      mimeType: string
      width: number
      height: number
      source: 'generated' | 'edited' | 'attachment'
      createdAt: number
      sourcePath?: string
    }>
    total: number
    nextOffset?: number
  }>
}

/** Shared dependencies */
export type AgentRuntimeDeps = {
  // Environment
  clientEnv: ClientEnv
  ciEnv: CiEnv

  // Database
  getUserInfoFromApiKey: GetUserInfoFromApiKeyFn
  fetchAgentFromDatabase: FetchAgentFromDatabaseFn
  startAgentRun: StartAgentRunFn
  finishAgentRun: FinishAgentRunFn
  addAgentStep: AddAgentStepFn

  // Billing
  consumeCreditsWithFallback: ConsumeCreditsWithFallbackFn

  // LLM
  promptAiSdkStream: PromptAiSdkStreamFn
  promptAiSdk: PromptAiSdkFn
  promptAiSdkStructured: PromptAiSdkStructuredFn

  // Mutable State
  databaseAgentCache: DatabaseAgentCache

  // Analytics
  trackEvent: TrackEventFn

  // Other
  logger: Logger
  /** Optional debug trace of agent message histories (see TraceWriter) */
  traceWriter?: TraceWriter
  fetch: typeof globalThis.fetch
  /** Web search provider config for the web_search tool. Optional —
   *  absent means the Firecrawl default (keyless). */
  webSearch?: WebSearchOptions
  /** Image generation seam; absent means generate_image/view_image are off. */
  imageGeneration?: ImageGenerationDeps

  /**
   * Resolve the actual context window for a given agent/model from the
   * provider config. When provided, the context meter and pruner use the
   * real window instead of the 1M unknown-model fallback.
   * Fallback: UNKNOWN_MODEL_CONTEXT_FALLBACK (plan §3.3 v3).
   */
  resolveContextWindow?: (agentId?: string, model?: string) => number | undefined
  /**
   * Resolve the model's declared max output tokens (plan §3.3 context.outputTokens).
   * Feeds the output reserve in toCompactionTriggerTokens so small-output models
   * trigger compaction closer to their window. Optional — undefined means only
   * the flat 12% reserve applies.
   */
  resolveContextOutputTokens?: (agentId?: string, model?: string) => number | undefined
}

/** Per-run dependencies */
export type AgentRuntimeScopedDeps = {
  // Client (WebSocket)
  handleStepsLogChunk: HandleStepsLogChunkFn
  requestToolCall: RequestToolCallFn
  requestMcpToolData: RequestMcpToolDataFn
  requestFiles: RequestFilesFn
  requestOptionalFile: RequestOptionalFileFn
  sendAction: SendActionFn
  sendSubagentChunk: SendSubagentChunkFn

  apiKey: string
}
