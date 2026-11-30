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
