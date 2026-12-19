import { setTreeSitterWasmPath as setCodeMapTreeSitterWasmPath } from '@codebuff/code-map/init-node'
import { setWasmDir as setCodeMapWasmDir } from '@codebuff/code-map/languages'
import { getFileTokenScores as getCodeMapFileTokenScores } from '@codebuff/code-map/parse'

export type * from '@codebuff/common/types/json'
export type * from '@codebuff/common/types/messages/codebuff-message'
export type * from '@codebuff/common/types/messages/data-content'
export type * from '@codebuff/common/types/print-mode'
export type {
  TextPart,
  ImagePart,
} from '@codebuff/common/types/messages/content-part'
export { run, STATE_SNAPSHOT_INTERRUPTION_MESSAGE } from './run'
export { getFiles } from './tools/read-files'
export type { FileFilter, FileFilterResult } from './tools/read-files'
export type {
  CodebuffClientOptions,
  RunOptions,
  MessageContent,
  TextContent,
  ImageContent,
} from './run'
export type { TraceWriter } from '@codebuff/common/types/contracts/trace'
export { buildUserMessageContent } from '@codebuff/agent-runtime/util/messages'
// Agent type exports
export type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
export type { ToolName } from '@codebuff/common/tools/constants'

export type {
  ClientToolCall,
  ClientToolName,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
export type {
  WebSearchOptions,
  WebSearchProviderId,
} from '@codebuff/common/types/contracts/agent-runtime'
export * from './client'
export * from './custom-tool'
export * from './native/ripgrep'
export * from './run-state'
export { ToolHelpers } from './tools'
export * from './constants'

export { localGetUserInfoFromApiKey as getUserInfoFromApiKey } from './impl/local-database'
export * from './credentials'
export * from './provider-config'
export { loadLocalAgents } from './agents/load-agents'
export { loadMCPConfig, loadMCPConfigSync } from './agents/load-mcp-config'
export { listMcpToolsForConfig } from './agents/mcp-connect'
export { loadSkills, loadSkillsSync, parseSkillFileContent } from './skills/load-skills'
export { formatAvailableSkillsXml } from '@codebuff/common/util/skills'
export type { LoadSkillsOptions } from './skills/load-skills'
export type { SkillDefinition, SkillsMap } from '@codebuff/common/types/skill'
export type {
  LoadedAgents,
  LoadedAgentDefinition,
  LoadLocalAgentsResult,
  AgentValidationError,
} from './agents/load-agents'
export type {
  MCPFileConfig,
  LoadedMCPConfig,
  LoadMCPConfigOptions,
} from './agents/load-mcp-config'
export type { MCPConfig } from '@codebuff/common/types/mcp'
export type { McpToolInfo } from './agents/mcp-connect'

export { validateAgents } from './validate-agents'
export type { ValidationResult, ValidateAgentsOptions } from './validate-agents'

// Free-mode capacity deferral notifications (server-side tier shedding)
export { setFreeModeCapacityDeferralListener } from './impl/model-provider'
export type { FreeModeCapacityDeferral } from './impl/model-provider'
export {
  VERIFIED_REASONING_EFFORTS,
  clampReasoningEffortToLadder,
  findVerifiedReasoningLadder,
  getVerifiedReasoningLadders,
  getVerifiedReasoningLadderRows,
  isKnownReasoningSpelling,
} from './impl/reasoning-effort'
export type { VerifiedReasoningLadder } from './impl/reasoning-effort'

// Error utilities
export {
  isRetryableStatusCode,
  getErrorStatusCode,
  sanitizeErrorMessage,
  RETRYABLE_STATUS_CODES,
  createHttpError,
  createAuthError,
  createForbiddenError,
  createPaymentRequiredError,
  createServerError,
  createNetworkError,
} from './error-utils'
export type { HttpError } from './error-utils'

// Context-overflow classification (AnyBuff context-management P0 A1)
export {
  CONTEXT_OVERFLOW_PATTERNS,
  isContextOverflowError,
  isContextOverflowMessage,
  overflowErrorText,
  parseLearnedContextWindow,
} from './error-utils'

// Context-window budget helpers (AnyBuff P0 A0, shared via common)
export {
  UNKNOWN_MODEL_CONTEXT_FALLBACK,
  CONTEXT_RESERVE_MIN_TOKENS,
  reserveTokens,
  toCompactionTriggerTokens,
} from '@codebuff/common/util/context-trim'

// Failover + overflow request-layer trim decisions (AnyBuff P0 A2/A3)
export {
  isFailoverEligibleError,
  canTrimAtRequestLayer,
} from './impl/failover'
export {
  decideContextOverflowTrim,
} from './impl/context-overflow-trim'
export type { ContextOverflowTrimDecision } from './impl/context-overflow-trim'
export {
  compactMessagesForResume,
} from './impl/resume-compaction'
export type { ResumeCompactionResult } from './impl/resume-compaction'

// Learned context-window overlay (AnyBuff P0 A2 step 4)
export {
  clearLearnedContextWindowsForTest,
  recordLearnedModelContextWindow,
  resolveEffectiveContextWindow,
  resolveModelContextOutputTokens,
  setLearnedContextWindowSink,
} from './impl/model-provider'

// models.dev model catalog (ADR-31): build-time snapshot + runtime cache
export {
  clearModelCatalogCacheForTest,
  clearModelCatalogHydrationForTest,
  configureModelCatalogCache,
  gatewayModelFactsFromResponse,
  getGatewayModelFacts,
  getModelCatalog,
  getModelCatalogStatus,
  hydrateModelCapabilities,
  lookupCatalog,
  prefetchModelCatalogForModel,
  recordGatewayModelFactsFromResponse,
  refreshModelCatalog,
  refreshModelCatalogIfStale,
  setModelCatalogOnline,
  warmModelCatalogCache,
} from './impl/model-catalog-hydration'
export type {
  HydratedCapabilities,
  ModelCatalogCacheSeam,
  ModelCatalogStatus,
} from './impl/model-catalog-hydration'
export {
  MODEL_CATALOG_SCHEMA_VERSION,
  buildModelCatalogIndex,
  catalogContextWindow,
  catalogEfforts,
  catalogGatewayFactsKey,
  catalogOutputTokens,
  lookupCatalogModel,
  normalizeApiHost,
  projectModelsDevCatalog,
} from './impl/model-catalog'
export type {
  CatalogGatewayFacts,
  CatalogLookupResult,
  CatalogModel,
  CatalogProvider,
  ModelCatalogIndex,
} from './impl/model-catalog'

// ADR-32: named reasoning wire dialects
export {
  applyOpenAIReasoningWire,
  anthropicReasoningProviderOptions,
  resolveReasoningWire,
} from './impl/reasoning-wire'
export type {
  ReasoningWireDescriptor,
  ReasoningWireProtocol,
} from './impl/reasoning-wire'

// Provider content-policy classification (failover-eligible errors)
export {
  PROVIDER_CONTENT_POLICY_ERROR_CODE,
  createProviderContentPolicyError,
  getProviderContentPolicyFinishError,
  isProviderContentPolicyError,
  isProviderContentPolicyResponse,
  normalizeProviderContentPolicyError,
} from './error-utils'
export type { ProviderContentPolicyError } from './error-utils'

// Retry configuration constants
export {
  MAX_RETRIES_PER_MESSAGE,
  RETRY_BACKOFF_BASE_DELAY_MS,
  RETRY_BACKOFF_MAX_DELAY_MS,
  RECONNECTION_MESSAGE_DURATION_MS,
  RECONNECTION_RETRY_DELAY_MS,
} from './retry-config'

export type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'

// Tree-sitter / code-map exports
export function getFileTokenScores(
  ...args: Parameters<typeof getCodeMapFileTokenScores>
): ReturnType<typeof getCodeMapFileTokenScores> {
  return getCodeMapFileTokenScores(...args)
}

export function setWasmDir(dir: string): void {
  setCodeMapWasmDir(dir)
}

export function setTreeSitterWasmPath(wasmPath: string): void {
  setCodeMapTreeSitterWasmPath(wasmPath)
}
export type { FileTokenData, TokenCallerMap } from '@codebuff/code-map'

export {
  getActiveTerminalCommandProcesses,
  runTerminalCommand,
} from './tools/run-terminal-command'
export type {
  ActiveTerminalCommandProcess,
  TerminalCommandBroker,
  TerminalCommandProcess,
  TerminalCommandSpawnRequest,
} from './tools/run-terminal-command'
export {
  COMMAND_CODE_SESSION_HEADER,
  OPENCODE_CLIENT_HEADER,
  OPENCODE_CLIENT_ID,
  OPENCODE_SESSION_HEADER,
  commandCodeModelSupportsEndpoint,
  commandCodeSessionHeaders,
  isCommandCodeBaseUrl,
  isOpenCodeBaseUrl,
  oauthStableUuid,
  openCodeSessionHeaders,
  providerSessionHeaders,
  resolveCommandCodeSessionId,
  resolveOpenCodeSessionId,
} from './impl/provider-session-headers'
export type { ProviderSessionIdentity } from './impl/provider-session-headers'
export {
  promptAiSdk,
  promptAiSdkStream,
  promptAiSdkStructured,
} from './impl/llm'
export { generateUtilityText } from './impl/utility-text'
export type { UtilityTextOptions } from './impl/utility-text'
