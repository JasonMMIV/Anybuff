import { writeFileAtomic } from '../files/atomic-write'
import {
  isChatModelCandidate,
  isImageModelCandidate,
  parseImageModelRoute,
} from '@codebuff/common/util/image-models'
import { taskDisplayTitle } from '../sessions/task-title'
import { existsSync, mkdirSync, promises as fsPromises, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { McpServerRecord, McpServerOverride } from '../mcp/mcp-settings'
import { hostPaths, hostSecrets, hostKeyOverrides, hostKeyPersistence, globalSkillsScope } from '../env'
import {
  catalogContextWindow,
  catalogEfforts,
  catalogOutputTokens,
  findVerifiedReasoningLadder,
  getModelCatalog,
  getVerifiedReasoningLadderRows,
  getVerifiedReasoningLadders,
  lookupCatalog,
  providerConfigFileSchema,
  REASONING_WIRE_DIALECTS,
} from '@codebuff/sdk'

/**
 * Provider settings management (multi-provider).
 * - Each provider can have multiple models; any number of OpenAI-compatible providers can be added.
 * - API keys are encrypted via the host SecretStore seam (Electron safeStorage /
 *   DPAPI on Windows, ADR-11; in-memory Keystore-backed store on Android) and
 *   stored per-provider in the host data dir.
 * - Provider settings are written as anybuff.json (SDK provider config format),
 *   referenced via the ANYBUFF_PROVIDER_CONFIG environment variable.
 */

export type ProviderType = 'openai-compatible' | 'anthropic-compatible'
/**
 * ADR-27 (MC-0.2b): the selected-effort domain is OPEN — any non-empty
 * string a ladder declares is a legal pick ('xhigh', vendor-specific rungs).
 * The literal members stay for autocomplete; 'default' remains the host-menu
 * sentinel that is never sent on the wire (writeProviderConfigFile skips it).
 */
export type ReasoningEffort =
  | 'default'
  | 'high'
  | 'medium'
  | 'low'
  | 'minimal'
  | 'none'
  | 'extra-high'
  | 'max'
  | (string & {})
export type ApprovalMode = 'balanced' | 'strict' | 'allow-all'

/** #17 run-options guardrails: max steps per run (loop fuse) and cost mode.
 *  maxAgentSteps 0 = use the SDK default (600); costMode 'normal' is default. */
export type RunMaxAgentSteps = number // 0 (default) or 1..1000
export type RunCostMode = 'normal' | 'max' | 'lite'

/** ADR-31: declared pricing block (USD per 1M tokens; catalog values are
 *  never persisted — this is the user's own declaration surface). */
export interface ProviderModelPricing {
  inputPerMillionTokens?: number
  outputPerMillionTokens?: number
  cachedInputPerMillionTokens?: number
  cacheWritePerMillionTokens?: number
  reasoningPerMillionTokens?: number
  currency?: string
  contextOver200k?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }
  tiers?: Array<{
    minContextTokens: number
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
  }>
}

export interface ProviderConfig {
  id: string
  label: string
  type: ProviderType
  baseURL: string
  apiKeyEnv: string
  models: string[]
  enableThinking?: boolean
  customBody?: Record<string, unknown> | string
  /** Per-model capability metadata (windowTokens/outputTokens) learned from
   *  overflow errors (A2) or lazy catalog hydration (P1 B1d). Written into
   *  the generated anybuff.json so the SDK reads it; never set by hand here —
   *  explicit anybuff.json entries still win at resolution time. */
  modelCapabilities?: Record<string, {
    /** Vision/file input declarations (ADR-43 view_image gate). */
    input?: { image?: boolean; file?: boolean }
    /** Image-generation declarations (ADR-43; ADR-31 keeps catalog read-only). */
    image?: {
      sizes?: string[]
      aspectRatios?: string[]
      resolution?: '1k' | '2k'
      params?: Record<string, string | number | boolean>
      supportsEdit?: boolean
      editMode?: 'openai-multipart' | 'xai-json'
    }
    context?: { windowTokens?: number; outputTokens?: number }
    /** ADR-25: declared reasoning ladders flow through to anybuff.json and
     * the Desktop menus (explicit declarations win over the SDK seed table). */
    reasoning?: {
      supported?: boolean
      efforts?: string[]
      defaultEffort?: string
      /** ADR-27 (§3.2/MC-0.5): per-model non-enum reasoning params riding
       * the effort pick (e.g. DashScope thinking_budget). Mirrors the SDK slot. */
      params?: Record<string, string | number | boolean>
      /** ADR-32: named reasoning wire format (`auto` when absent). */
      wire?: string
      /** ADR-32: thinking budget for the budget/thinking_budget dialects. */
      budgetTokens?: number
    }
    /** ADR-31: declared pricing (catalog values are never persisted here). */
    pricing?: ProviderModelPricing
  }>
  /**
   * ADR-31: explicit models.dev provider id for provider identification
   * (`my-deepseek` → `deepseek`). Preserved across Settings saves.
   */
  catalogProvider?: string
  /** ADR-31: per-model models.dev id overrides (`model` → `lab/model`). */
  catalogKeys?: Record<string, string>
}

import type { FileChange, TaskMessage, TodoItem } from '../contracts/types'
/**
 * Transcript-message / file-change / todo shapes — canonical contract types
 * (ADR-21 single source of truth, see contracts/types.ts). Re-exported here so
 * existing `from './settings'` imports across host-core keep typechecking.
 */
export type { FileChange, TaskMessage, TodoItem } from '../contracts/types'

export type TaskMode = 'default' | 'plan' | 'chat'

/** Per-conversation composer selection (ADR-38 follow-up). */
export interface TaskSelection {
  mode?: TaskMode
  /** `${providerId}/${model}`; empty/undefined means the global default. */
  model?: string
  /** Reasoning effort literal; `default` means inherit the configured value. */
  reasoningEffort?: string
}

export interface TaskRecord {
  id: string
  /** Immutable original first message (≤300 chars). */
  prompt: string
  /** Display title (LLM or user rename); `prompt` stays the immutable original message. */
  title?: string
  createdAt: number
  updatedAt?: number
  /** Durable mode/model/reasoning choice for this conversation. */
  selection?: TaskSelection
}

export interface ProjectRecord {
  path: string
  name: string
  tasks: TaskRecord[]
}

/** Per-agent model route: `${providerId}/${model}` plus an optional reasoning effort. */
export interface AgentRoute {
  model: string
  reasoningEffort?: ReasoningEffort
}

/** Selectable web search providers (mirrors the SDK's WebSearchProviderId).
 *  DuckDuckGo is retired: its HTML endpoint is behind an anti-bot wall. */
export type WebSearchProviderId =
  | 'firecrawl'
  | 'anysearch'
  | 'exa-mcp'
  | 'brave'
  | 'tavily'
  | 'tinyfish'

/** Every selectable provider, in fallback priority order (ADR-17). */
export const WEB_SEARCH_PROVIDER_IDS: readonly WebSearchProviderId[] = [
  'firecrawl',
  'anysearch',
  'exa-mcp',
  'brave',
  'tavily',
  'tinyfish'
]

/** Narrow an arbitrary value (renderer payload / legacy settings file). */
export function isWebSearchProviderId(
  value: unknown
): value is WebSearchProviderId {
  return (
    typeof value === 'string' &&
    (WEB_SEARCH_PROVIDER_IDS as readonly string[]).includes(value)
  )
}

export interface AppSettings {
  providers: ProviderConfig[]
  activeModel: string // `${providerId}/${model}`
  reasoningEffort: ReasoningEffort
  approvalMode: ApprovalMode
  cwd: string | null
  hasProvider: boolean
  providerHasKey: Record<string, boolean>
  projects: ProjectRecord[]
  /** Per-agent model routing overrides, keyed by agent ID. Empty = use the global default model. */
  agentRouting: Record<string, AgentRoute>
  /** Active web search provider for the web_search tool. */
  webSearchProvider: WebSearchProviderId
  /** Whether a Tinyfish/Firecrawl search key is stored (DPAPI). */
  webSearchHasKey: Record<WebSearchProviderId, boolean>
  /** Skills page: scan the home dir's global skills folders (~/.agents/skills,
   * ~/.claude/skills) when starting a run — drives SDK includeHomeSkills
   * (default ON; see the skills plan D2). */
  globalSkillsEnabled: boolean
  /** DERIVED from HostEnv.globalSkillsScope (skills plan D6) — never
   * persisted, never part of a save payload. Desktop ('shared') = false: the
   * global skills dir is shared with other harnesses, so the Skills list is
   * read-only. Android ('managed') = true: app-private rootfs, edit/delete
   * allowed. */
  globalSkillsEditable: boolean
  /** #17 max agent steps per run (0 = SDK default). Drives the loop fuse. */
  maxAgentSteps: number
  /** #17 cost mode flag forwarded to the SDK run. */
  costMode: RunCostMode
  /** ADR-25 per-model reasoning-effort ladders for the UI menus: keys are
   * provider-qualified `${providerId}/${model}` (explicit declarations,
   * which win for that route) or bare model ids (SDK-verified seed ladders). */
  reasoningLadders: Record<string, string[]>
  /** ADR-31: models.dev online refresh (default true). */
  modelCatalogOnline: boolean
  /** LLM conversation titles for new conversations (default true). */
  titleGenerationEnabled: boolean
  /** `${providerId}/${model}`; absent = same as the conversation's model. */
  titleModel?: string
  /** `${providerId}/${model}` used by generate_image. Absent = image tools off. */
  imageModel?: string
  /** Per-run image cap (1–10, default 4). */
  imageMaxPerRun: number
}

const SETTINGS_FILE = 'AnyBuff-app-settings.json'

interface PersistedSettings {
  providers: ProviderConfig[]
  activeModel: string
  reasoningEffort: ReasoningEffort
  approvalMode: ApprovalMode
  cwd?: string
  encryptedKeys?: Record<string, string> // providerId -> base64 encrypted key
  projects?: ProjectRecord[]
  agentRouting?: Record<string, AgentRoute>
  /** Active web search provider (default firecrawl). */
  webSearchProvider?: WebSearchProviderId
  /** Global-skills scan opt-in (default true; omitted = legacy → true). */
  globalSkillsEnabled?: boolean
  /** #17 max agent steps per run (0 = SDK default; omitted = legacy). */
  maxAgentSteps?: number
  /** #17 SDK cost mode ('normal' | 'max' | 'lite'). */
  costMode?: RunCostMode
  /** App-managed MCP servers (Settings → MCP Tools). */
  mcpServers?: McpServerRecord[]
  /** App-level overrides for mcp.json-discovered servers, keyed by opaque file id. */
  mcpOverrides?: Record<string, McpServerOverride>
  /**
   * ADR-31: models.dev catalog online refresh. Absent = true. `false` keeps
   * the built-in snapshot only (offline / privacy-sensitive installs). There
   * is deliberately no UI in P0 — it is an advanced anybuff.json knob that
   * this field preserves across regenerations.
   */
  modelCatalogOnline?: boolean
  /** LLM conversation titles (absent = legacy → true). */
  titleGenerationEnabled?: boolean
  /** `${providerId}/${model}`; absent = same as the conversation's model. */
  titleModel?: string
  /** `${providerId}/${model}` used by generate_image. Absent = image tools off. */
  imageModel?: string
  /** Per-run image cap (1–10, default 4). */
  imageMaxPerRun?: number
}

const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    id: 'openai',
    label: 'OpenAI API',
    type: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    models: ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.2', 'gpt-5.2-codex', 'gpt-4.1', 'gpt-4.1-mini']
  },
  {
    id: 'anthropic',
    label: 'Anthropic API',
    type: 'anthropic-compatible',
    baseURL: 'https://api.anthropic.com/v1',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    models: ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1', 'claude-sonnet-4-0']
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    type: 'openai-compatible',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    models: ['anthropic/claude-sonnet-4.5', 'anthropic/claude-opus-4.1', 'anthropic/claude-haiku-4.5', 'openai/gpt-5.5', 'openai/gpt-4.1']
  }
]

function settingsPath(): string {
  return join(hostPaths().dataDir, SETTINGS_FILE)
}

/** Automatically migrate settings, keys, and tasks from legacy 'openbuff-windows' directory if present. */
function migrateLegacyUserData(): void {
  try {
    const currentDir = hostPaths().dataDir
    const currentSettings = join(currentDir, SETTINGS_FILE)

    const appData = hostPaths().appDataDir
    const legacyDir = join(appData, 'openbuff-windows')
    const legacySettings = join(legacyDir, SETTINGS_FILE)
    if (!existsSync(legacySettings)) return

    // Check if current settings is missing or essentially empty (no projects and no keys)
    let shouldMigrateSettings = true
    if (existsSync(currentSettings)) {
      try {
        const currentData = JSON.parse(readFileSync(currentSettings, 'utf-8')) as PersistedSettings
        const hasKeys = currentData.encryptedKeys && Object.keys(currentData.encryptedKeys).length > 0
        const hasProjects = Array.isArray(currentData.projects) && currentData.projects.length > 0
        if (hasKeys || hasProjects) {
          shouldMigrateSettings = false
        }
      } catch {
        shouldMigrateSettings = true
      }
    }

    mkdirSync(currentDir, { recursive: true })

    if (shouldMigrateSettings) {
      writeFileSync(currentSettings, readFileSync(legacySettings, 'utf-8'), 'utf-8')

      const legacyOpenbuffJson = join(legacyDir, 'openbuff.json')
      if (existsSync(legacyOpenbuffJson)) {
        writeFileSync(join(currentDir, 'anybuff.json'), readFileSync(legacyOpenbuffJson, 'utf-8'), 'utf-8')
      }

      const legacyWindowState = join(legacyDir, 'window-state.json')
      if (existsSync(legacyWindowState)) {
        writeFileSync(join(currentDir, 'window-state.json'), readFileSync(legacyWindowState, 'utf-8'), 'utf-8')
      }
    }

    // Always copy any missing task transcripts
    const legacyTasksDir = join(legacyDir, 'tasks')
    if (existsSync(legacyTasksDir)) {
      const currentTasksDir = join(currentDir, 'tasks')
      mkdirSync(currentTasksDir, { recursive: true })
      const files = readdirSync(legacyTasksDir)
      for (const f of files) {
        try {
          const src = join(legacyTasksDir, f)
          const dst = join(currentTasksDir, f)
          if (statSync(src).isFile() && !existsSync(dst)) {
            writeFileSync(dst, readFileSync(src))
          }
        } catch {
          // ignore single file copy error
        }
      }
    }
  } catch {
    // ignore migration failure
  }
}

function defaultSettings(): PersistedSettings {
  return {
    providers: DEFAULT_PROVIDERS.map((p) => ({ ...p, models: [...p.models] })),
    activeModel: 'openai/gpt-5.5',
    reasoningEffort: 'default',
    approvalMode: 'balanced',
    projects: [],
    webSearchProvider: 'firecrawl',
    globalSkillsEnabled: true,
    maxAgentSteps: 0,
    costMode: 'normal',
    titleGenerationEnabled: true,
    imageMaxPerRun: 4
  }
}

export function loadSettings(): PersistedSettings {
  migrateLegacyUserData()
  const file = settingsPath()
  if (!existsSync(file)) return defaultSettings()
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<PersistedSettings>
    const base = defaultSettings()
    // Migrate legacy format (single provider) → new multi-provider format
    const legacy = parsed as unknown as Record<string, unknown>
    if (Array.isArray(parsed.providers) && parsed.providers.length > 0) {
      base.providers = parsed.providers
    } else if (typeof legacy.providerType === 'string' && legacy.baseURL !== undefined) {
      const id = String(legacy.providerType)
      const models = Array.isArray(legacy.models)
        ? (legacy.models as string[])
        : legacy.model
          ? [String(legacy.model)]
          : []
      base.providers = [
        {
          id,
          label: id,
          type: id === 'anthropic' ? 'anthropic-compatible' : 'openai-compatible',
          baseURL: String(legacy.baseURL ?? ''),
          apiKeyEnv: id === 'anthropic' ? 'ANTHROPIC_API_KEY' : id === 'openrouter' ? 'OPENROUTER_API_KEY' : 'OPENAI_API_KEY',
          models
        }
      ]
      if (typeof legacy.model === 'string' && legacy.model) {
        base.activeModel = `${id}/${legacy.model}`
      }
    }
    if (typeof parsed.activeModel === 'string' && parsed.activeModel) base.activeModel = parsed.activeModel
    if (parsed.reasoningEffort) base.reasoningEffort = parsed.reasoningEffort
    if (parsed.approvalMode) base.approvalMode = parsed.approvalMode
    if (typeof parsed.cwd === 'string') base.cwd = parsed.cwd
    if (parsed.encryptedKeys && typeof parsed.encryptedKeys === 'object') base.encryptedKeys = parsed.encryptedKeys
    if (Array.isArray(parsed.projects)) base.projects = parsed.projects
    if (parsed.agentRouting && typeof parsed.agentRouting === 'object') {
      base.agentRouting = Object.fromEntries(
        Object.entries(parsed.agentRouting).filter(([, v]) => v && typeof v.model === 'string' && v.model.trim())
      )
    }
    // Web search provider (default firecrawl; validate against the known set).
    // A retired id (e.g. a legacy `duckduckgo`) fails this guard and falls
    // back to the Firecrawl default — no migration write needed.
    if (isWebSearchProviderId(parsed.webSearchProvider)) {
      base.webSearchProvider = parsed.webSearchProvider
    }
    // Global skills opt-in (default true; explicit boolean wins — a corrupt
    // non-boolean value falls back to the ON default rather than silently
    // disabling the whole home-dir skill scan).
    if (typeof parsed.globalSkillsEnabled === 'boolean') {
      base.globalSkillsEnabled = parsed.globalSkillsEnabled
    }
    // ADR-31: catalog online flag (advanced config; absent = true).
    if (typeof parsed.modelCatalogOnline === 'boolean') {
      base.modelCatalogOnline = parsed.modelCatalogOnline
    }
    // LLM conversation titles (default ON; explicit boolean wins).
    if (typeof parsed.titleGenerationEnabled === 'boolean') {
      base.titleGenerationEnabled = parsed.titleGenerationEnabled
    }
    if (typeof parsed.titleModel === 'string' && parsed.titleModel.trim()) {
      base.titleModel = parsed.titleModel.trim()
    }
    // ADR-43 image generation: preserve an invalid/stale route here; the run
    // seam ignores it and strips the tools. Only an explicit None clears it.
    if (typeof parsed.imageModel === 'string' && parsed.imageModel.trim()) {
      base.imageModel = parsed.imageModel.trim()
    }
    if (typeof parsed.imageMaxPerRun === 'number' && Number.isFinite(parsed.imageMaxPerRun)) {
      base.imageMaxPerRun = Math.min(10, Math.max(1, Math.floor(parsed.imageMaxPerRun)))
    }
    // #17 run guardrails (clamped so a corrupt settings file can never send
    // a runaway or negative step cap into the SDK).
    if (typeof parsed.maxAgentSteps === 'number' && Number.isFinite(parsed.maxAgentSteps)) {
      const steps = Math.floor(parsed.maxAgentSteps)
      base.maxAgentSteps = steps <= 0 ? 0 : Math.min(steps, 1_000)
    }
    if (parsed.costMode === 'max' || parsed.costMode === 'lite' || parsed.costMode === 'normal') {
      base.costMode = parsed.costMode
    }
    if (Array.isArray(parsed.mcpServers)) base.mcpServers = parsed.mcpServers
    if (parsed.mcpOverrides && typeof parsed.mcpOverrides === 'object') base.mcpOverrides = parsed.mcpOverrides
    // Legacy single-key migration
    if (!base.encryptedKeys && typeof legacy.encryptedApiKey === 'string') {
      const first = base.providers[0]
      if (first) base.encryptedKeys = { [first.id]: legacy.encryptedApiKey as string }
    }
    return base
  } catch {
    return defaultSettings()
  }
}

export function saveSettings(settings: PersistedSettings): void {
  writeFileAtomic(settingsPath(), JSON.stringify(settings, null, 2))
}


/** Mark a task as recently active (drives sidebar newest-first sorting). */
function touchTaskUpdated(taskId: string): void {
  try {
    const s = loadSettings()
    for (const p of s.projects ?? []) {
      const t = p.tasks.find((x) => x.id === taskId)
      if (t) {
        t.updatedAt = Date.now()
        saveSettings(s)
        return
      }
    }
  } catch {
    // best-effort
  }
}

/**
 * ADR-25: per-model reasoning-effort ladders for the UI menus. Merges the
 * SDK-verified seed table (bare model ids — vendor-documented native levels,
 * variant-tolerant) with provider-declared `modelCapabilities` (qualified
 * `${providerId}/${model}` keys, which win for that route). Pure — no
 * host-env seams — so it is unit-testable without installing a host.
 */
export function buildReasoningLadders(
  providers: ProviderConfig[]
): Record<string, string[]> {
  const ladders: Record<string, string[]> = {}
  for (const [bareModel, efforts] of Object.entries(
    getVerifiedReasoningLadders()
  )) {
    ladders[bareModel] = [...efforts]
  }
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      const declared = provider.modelCapabilities?.[model]?.reasoning?.efforts
      const efforts = declared?.length
        ? declared
        : findVerifiedReasoningLadder(model)?.efforts
      if (efforts?.length) {
        ladders[`${provider.id}/${model}`] = [...efforts]
        continue
      }
      // ADR-31: catalog efforts are the third rung (plan §5.2) — a model the
      // seed table has never heard of still gets a real menu instead of the
      // conservative fallback.
      const catalog = lookupCatalog({
        providerId: provider.id,
        baseURL: provider.baseURL,
        model,
        ...(provider.catalogProvider
          ? { catalogProvider: provider.catalogProvider }
          : {}),
        ...(provider.catalogKeys
          ? { catalogKeys: provider.catalogKeys }
          : {}),
      })
      const catalogRungs = catalogEfforts(catalog?.model)
      if (catalogRungs.length > 0) {
        ladders[`${provider.id}/${model}`] = catalogRungs
      }
    }
  }
  return ladders
}

/** ADR-27 (MC-0.4): provenance for a resolved ladder — every menu value must
 * answer "who says so" (§2.5): verified seed (with verifiedAt/source), a
 * user's explicit declaration, or unknown (no ladder anywhere — the Desktop
 * menu shows its conservative fallback). */
export type ReasoningLadderSource =
  | 'verified'
  | 'declared'
  | 'catalog'
  | 'unknown'

export interface ReasoningLadderInfo {
  /** Effective rungs, exactly what the menu shows. Empty for 'unknown'. */
  efforts: string[]
  /** Where the effective efforts came from. */
  source: ReasoningLadderSource
  /** Seed provenance — present iff source === 'verified'. */
  verifiedAt?: string
  verifiedBy?: string
  /** The user's declaration — present iff source === 'declared'. */
  declared?: {
    efforts?: string[]
    defaultEffort?: string
    supported?: boolean
    /** ADR-27 (MC-1.5): declared per-model reasoning params. */
    params?: Record<string, string | number | boolean>
    /** ADR-32: declared reasoning wire dialect. */
    wire?: string
    /** ADR-32: declared thinking budget for budget dialects. */
    budgetTokens?: number
  }
  /** The seed row this declaration overrides — present iff source ===
   * 'declared' AND a seed exists for the model (P1 "restore to seed"). */
  overriddenSeed?: { efforts: string[]; verifiedAt: string }
  /** Per-model context overrides when present in settings. */
  context?: { windowTokens?: number; outputTokens?: number }
  /** Effective context/output for this route (settings first, then models.dev). */
  effectiveContext?: { windowTokens?: number; outputTokens?: number }
  /** Where effectiveContext came from. */
  contextSource?: 'declared' | 'catalog'
  /** The declared or seed default rung, when one exists. */
  defaultEffort?: string
  /** ADR-31: catalog provenance — present when catalog facts (reasoning rungs or gateway limits) contributed. */
  catalog?: {
    snapshotAt: string
    fetchedAt?: string
    matchedBy: string
    /** Context/output came from the gateway's `/models`, not models.dev. */
    limitSource?: 'gateway'
    confidence: number
  }
}

/**
 * The full capabilities listing surface for the P1 UI (§3.4): one row per
 * configured provider model (plus the bare seed ids), each carrying its
 * source badge and provenance. Effort literals pass through VERBATIM —
 * `xhigh` and `extra-high` are different wire strings (§2.1).
 */
export function buildReasoningLadderInfos(
  providers: ProviderConfig[]
): Record<string, ReasoningLadderInfo> {
  const infos: Record<string, ReasoningLadderInfo> = {}
  for (const [bareModel, row] of Object.entries(
    getVerifiedReasoningLadderRows()
  )) {
    infos[bareModel] = {
      efforts: [...row.efforts],
      source: 'verified',
      verifiedAt: row.verifiedAt,
      verifiedBy: row.source,
      defaultEffort: row.defaultEffort,
    }
  }
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      const cap = provider.modelCapabilities?.[model]
      const declaredEfforts = cap?.reasoning?.efforts
      const seed = findVerifiedReasoningLadder(model)
      const key = `${provider.id}/${model}`
      const declaredContext = cap?.context
      // The catalog is only consulted when it can actually fill something:
      // no declared ladder/seed, or a missing context/output field.
      const needsCatalog =
        (!declaredEfforts?.length && !seed) ||
        declaredContext?.windowTokens === undefined ||
        declaredContext?.outputTokens === undefined
      // One lookup per pair: its rows feed both the ladder and the effective
      // context/output (declared settings still win field by field).
      const catalog = needsCatalog
        ? lookupCatalog({
            providerId: provider.id,
            baseURL: provider.baseURL,
            model,
            ...(provider.catalogProvider
              ? { catalogProvider: provider.catalogProvider }
              : {}),
            ...(provider.catalogKeys
              ? { catalogKeys: provider.catalogKeys }
              : {}),
          })
        : null
      const catalogRungs = catalog ? catalogEfforts(catalog.model) : []
      const catalogWindow = catalog ? catalogContextWindow(catalog.model) : undefined
      const catalogOutput = catalog ? catalogOutputTokens(catalog.model) : undefined
      const contextFields: Pick<
        ReasoningLadderInfo,
        'effectiveContext' | 'contextSource'
      > = {}
      if (
        declaredContext?.windowTokens !== undefined ||
        declaredContext?.outputTokens !== undefined
      ) {
        contextFields.effectiveContext = {
          ...(declaredContext.windowTokens !== undefined
            ? { windowTokens: declaredContext.windowTokens }
            : catalogWindow !== undefined
              ? { windowTokens: catalogWindow }
              : {}),
          ...(declaredContext.outputTokens !== undefined
            ? { outputTokens: declaredContext.outputTokens }
            : catalogOutput !== undefined
              ? { outputTokens: catalogOutput }
              : {}),
        }
        contextFields.contextSource = 'declared'
      } else if (catalogWindow !== undefined || catalogOutput !== undefined) {
        contextFields.effectiveContext = {
          ...(catalogWindow !== undefined ? { windowTokens: catalogWindow } : {}),
          ...(catalogOutput !== undefined ? { outputTokens: catalogOutput } : {}),
        }
        contextFields.contextSource = 'catalog'
      }
      // ADR-32: a wire/budget-only declaration (no efforts) must still reach
      // the editor, so the declared block is emitted whenever ANY reasoning
      // field was declared — only the badge depends on the efforts.
      const declaredBlock: ReasoningLadderInfo['declared'] | undefined =
        declaredEfforts?.length ||
        cap?.reasoning?.wire !== undefined ||
        cap?.reasoning?.budgetTokens !== undefined ||
        cap?.reasoning?.params !== undefined
          ? {
              ...(declaredEfforts?.length
                ? { efforts: [...declaredEfforts] }
                : {}),
              defaultEffort: cap?.reasoning?.defaultEffort,
              supported: cap?.reasoning?.supported,
              ...(cap?.reasoning?.params !== undefined
                ? { params: { ...cap.reasoning.params } }
                : {}),
              ...(cap?.reasoning?.wire !== undefined
                ? { wire: cap.reasoning.wire }
                : {}),
              ...(cap?.reasoning?.budgetTokens !== undefined
                ? { budgetTokens: cap.reasoning.budgetTokens }
                : {}),
            }
          : undefined
      if (declaredEfforts?.length) {
        infos[key] = {
          efforts: [...declaredEfforts],
          source: 'declared',
          ...(declaredBlock ? { declared: declaredBlock } : {}),
          // The seed this declaration overrides (P1's "restore to seed"
          // button needs to know one exists underneath).
          ...(seed
            ? { overriddenSeed: { efforts: [...seed.efforts], verifiedAt: seed.verifiedAt } }
            : {}),
          context: cap?.context,
          ...contextFields,
          defaultEffort: cap?.reasoning?.defaultEffort,
        }
      } else if (seed) {
        infos[key] = {
          efforts: [...seed.efforts],
          source: 'verified',
          verifiedAt: seed.verifiedAt,
          verifiedBy: seed.source,
          defaultEffort: cap?.reasoning?.defaultEffort ?? seed.defaultEffort,
          context: cap?.context,
          ...contextFields,
          ...(declaredBlock ? { declared: declaredBlock } : {}),
        }
      } else {
        // ADR-31: catalog efforts are the third rung (plan §5.2). The menu
        // gets a real ladder and the badge says where it came from (D3).
        const index = getModelCatalog()
        const catalogProvenance: ReasoningLadderInfo['catalog'] = catalog
          ? {
              snapshotAt: index.snapshotAt,
              ...(index.fetchedAt ? { fetchedAt: index.fetchedAt } : {}),
              matchedBy: catalog.matchedBy,
              ...(catalog.limitSource
                ? { limitSource: catalog.limitSource }
                : {}),
              confidence: catalog.confidence,
            }
          : undefined
        infos[key] =
          catalog && catalogRungs.length > 0
            ? {
                efforts: catalogRungs,
                source: 'catalog',
                context: cap?.context,
                ...contextFields,
                ...(catalogProvenance ? { catalog: catalogProvenance } : {}),
                ...(declaredBlock ? { declared: declaredBlock } : {}),
              }
            : {
                efforts: [],
                source: 'unknown',
                context: cap?.context,
                ...contextFields,
                // Gateway limits may be known even when models.dev has no
                // reasoning ladder; keep the provenance so the UI can say
                // where the context/output values came from.
                ...(catalogProvenance ? { catalog: catalogProvenance } : {}),
                ...(declaredBlock ? { declared: declaredBlock } : {}),
              }
      }
    }
  }
  return infos
}

/**
 * ADR-43: true when `route` resolves to a configured provider/model pair that
 * is a chat model. Unknown/incomplete routes return false — there is no pair
 * to classify.
 */
function isChatModelRoute(providers: ProviderConfig[], route: string): boolean {
  const { providerId, modelId } = parseImageModelRoute(route)
  const provider = providers.find((p) => p.id === providerId)
  if (!provider || !modelId || !(provider.models ?? []).includes(modelId)) return false
  return isChatModelCandidate(provider, modelId)
}

/**
 * ADR-43: true when `route` resolves to a configured provider/model pair that
 * is an image-generation model (by name family or `modelCapabilities.image`).
 * Unknown/incomplete routes pass through — there is no pair to classify.
 */
function isImageModelRoute(providers: ProviderConfig[], route: string): boolean {
  const { providerId, modelId } = parseImageModelRoute(route)
  const provider = providers.find((p) => p.id === providerId)
  if (!provider || !modelId || !(provider.models ?? []).includes(modelId)) return false
  return !isChatModelCandidate(provider, modelId)
}

/**
 * ADR-43: keep the main (`activeModel`) model off image-generation models.
 * A rejected candidate falls back to the previous main model when it is still
 * a configured chat route, else the first configured chat model; when no chat
 * model exists at all the value is returned untouched (nothing better to offer).
 */
function sanitizeMainModel(
  providers: ProviderConfig[],
  candidate: string | undefined,
  previous?: string,
): string {
  const route = candidate?.trim() ?? ''
  if (!route || !isImageModelRoute(providers, route)) return route
  if (previous && previous.trim() && isChatModelRoute(providers, previous)) return previous
  for (const provider of providers) {
    for (const model of provider.models ?? []) {
      if (isChatModelCandidate(provider, model)) return `${provider.id}/${model}`
    }
  }
  return route
}

export function getAppSettings(): AppSettings {
  const s = loadSettings()

  // Self-heal Gemini-style model ids persisted with a "models/" prefix:
  // /chat/completions expects the bare id, and selectors should render clean
  // names. Normalize providers' lists and activeModel in one pass.
  let dirty = false
  for (const p of s.providers) {
    if (Array.isArray(p.models) && p.models.some((m) => m.startsWith('models/'))) {
      p.models = [...new Set(p.models.map((m) => m.replace(/^models\//, '')))]
      dirty = true
    }
  }
  if (typeof s.activeModel === 'string' && s.activeModel.includes('/models/')) {
    s.activeModel = s.activeModel.replace(/\/models\//, '/')
    dirty = true
  }
  // ADR-43: an image-generation model can never be the main model. Repair a
  // stale persisted activeModel (picked before the composer excluded image
  // models) so anybuff.json's defaultModel stays a chat model.
  const mainModel = sanitizeMainModel(s.providers, s.activeModel)
  if (mainModel !== s.activeModel) {
    s.activeModel = mainModel
    dirty = true
  }
  if (dirty) saveSettings(s)

  // Last-used-project self-heal: a persisted cwd that no longer resolves to a
  // known project (removed, or a legacy dangling entry) would otherwise make
  // the app boot into a deleted project forever. Point cwd at the most recent
  // project instead; with no projects at all it resets to null (welcome
  // screen). Mirrors the models/-prefix self-heal above.
  if (s.cwd) {
    const known = (s.projects ?? []).some((p) => p.path === s.cwd)
    if (!known) {
      const latest = (s.projects ?? [])[0]
      s.cwd = latest?.path ?? null
      saveSettings(s)
    }
  }

  const activeProviderId = s.activeModel.split('/')[0] ?? ''
  const activeProvider = s.providers.find((p) => p.id === activeProviderId) ?? s.providers[0]
  const hasKey = activeProvider ? getProviderApiKey(activeProvider.id) !== undefined : false
  const isLocal = activeProvider ? /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(activeProvider.baseURL) : false
  const providerHasKey: Record<string, boolean> = {}
  for (const p of s.providers) {
    providerHasKey[p.id] = getProviderApiKey(p.id) !== undefined
  }
  return {
    providers: s.providers,
    activeModel: s.activeModel,
    reasoningEffort: s.reasoningEffort,
    approvalMode: s.approvalMode,
    cwd: s.cwd ?? null,
    hasProvider: Boolean(activeProvider) && (hasKey || isLocal),
    providerHasKey,
    projects: s.projects ?? [],
    agentRouting: s.agentRouting ?? {},
    webSearchProvider: s.webSearchProvider ?? 'firecrawl',
    globalSkillsEnabled: s.globalSkillsEnabled ?? true,
    globalSkillsEditable: globalSkillsScope() === 'managed',
    maxAgentSteps: s.maxAgentSteps ?? 0,
    costMode: s.costMode ?? 'normal',
    modelCatalogOnline: s.modelCatalogOnline !== false,
    titleGenerationEnabled: s.titleGenerationEnabled !== false,
    titleModel: s.titleModel,
    imageModel: s.imageModel,
    imageMaxPerRun: Math.min(10, Math.max(1, s.imageMaxPerRun ?? 4)),
    reasoningLadders: buildReasoningLadders(s.providers),
    webSearchHasKey: Object.fromEntries(
      WEB_SEARCH_PROVIDER_IDS.map((id) => [
        id,
        decryptSearchKey(s, id) !== undefined
      ])
    ) as Record<WebSearchProviderId, boolean>
  }
}

/** Search-provider key storage id (DPAPI, ADR-11). Distinct from model keys.
 *  Every provider may hold a key: Firecrawl/AnySearch/Exa MCP use theirs for
 *  higher quota, Brave/Tavily/Tinyfish require one. */
function searchKeyId(provider: WebSearchProviderId): string | null {
  return isWebSearchProviderId(provider) ? `search-${provider}` : null
}

/**
 * Save a web search provider's API key (ADR-17: every provider may hold one —
 * optional for Firecrawl/AnySearch/Exa MCP, required for the rest). Empty
 * string deletes it. DPAPI is mandatory (ADR-11) — same policy as model keys.
 */
export function saveSearchApiKey(provider: WebSearchProviderId, apiKey: string): void {
  const id = searchKeyId(provider)
  if (!id) return
  // Android headless host: the shell's Keystore is the durable store (the
  // renderer mirrors the key into it via the native bridge under this same
  // vault-key id, ADR-17); the host only refreshes the live in-memory overlay.
  const persistence = hostKeyPersistence()
  if (persistence) {
    if (apiKey) persistence.save(id, apiKey)
    else persistence.remove(id)
    const overlays = hostKeyOverrides()
    if (apiKey) overlays[id] = apiKey
    else delete overlays[id]
    return
  }
  const s = loadSettings()
  s.encryptedKeys = s.encryptedKeys ?? {}
  if (!apiKey) {
    delete s.encryptedKeys[id]
  } else if (hostSecrets().isEncryptionAvailable()) {
    s.encryptedKeys[id] = hostSecrets().encryptString(apiKey).toString('base64')
  } else {
    throw new Error(
      'OS credential encryption (DPAPI) is unavailable, so the search API key cannot be stored safely. Set the key as an environment variable instead.'
    )
  }
  saveSettings(s)
}

/**
 * Decrypt one search key out of an already-loaded settings snapshot.
 * getAppSettings / getWebSearchConfig need several keys at once, so they load
 * the file once instead of re-reading and re-parsing it per provider.
 */
function decryptSearchKey(
  s: PersistedSettings,
  provider: WebSearchProviderId
): string | undefined {
  const id = searchKeyId(provider)
  if (!id) return undefined
  // In-memory overlay first (Android: Keystore values hydrated at boot, or
  // freshly-saved keys relayed over saveSettings — same precedence as
  // getProviderApiKey).
  const overlay = hostKeyOverrides()[id]
  if (overlay !== undefined) return overlay
  const enc = s.encryptedKeys?.[id]
  if (!enc) return undefined
  if (enc.startsWith('plain:')) {
    console.warn(`[anybuff] stored search key for '${provider}' is legacy plaintext; re-entry required`)
    return undefined
  }
  try {
    return hostSecrets().decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return undefined
  }
}

/** Decrypt a stored web search provider API key (undefined when absent).
 *  Kept for the public host surface: resolves the overlay before touching
 *  disk, so Android's Keystore-backed overlay never pays for a settings read. */
export function getSearchApiKey(provider: WebSearchProviderId): string | undefined {
  const id = searchKeyId(provider)
  if (!id) return undefined
  const overlay = hostKeyOverrides()[id]
  if (overlay !== undefined) return overlay
  return decryptSearchKey(loadSettings(), provider)
}

/** Generic DPAPI vault helper (ADR-11) — used by MCP server inline secrets. Empty value deletes. */
export function saveSecret(key: string, value: string): void {
  const s = loadSettings()
  s.encryptedKeys = s.encryptedKeys ?? {}
  if (!value) {
    delete s.encryptedKeys[key]
  } else if (hostSecrets().isEncryptionAvailable()) {
    s.encryptedKeys[key] = hostSecrets().encryptString(value).toString('base64')
  } else {
    throw new Error(
      'OS credential encryption (DPAPI) is unavailable, so the secret cannot be stored safely. Use a $ENV_VAR reference instead.'
    )
  }
  saveSettings(s)
}

/** Decrypt a stored vault entry (undefined when absent or legacy plaintext). */
export function getSecret(key: string): string | undefined {
  const s = loadSettings()
  const enc = s.encryptedKeys?.[key]
  if (!enc || enc.startsWith('plain:')) return undefined
  try {
    return hostSecrets().decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return undefined
  }
}

/**
 * Build the per-run webSearch option for the SDK. Keys travel via the
 * run-options channel (ADR-12) and never enter process.env.
 */
export function getWebSearchConfig(): {
  provider: WebSearchProviderId
  keys: Partial<Record<WebSearchProviderId, string>>
} {
  const s = loadSettings()
  const provider = s.webSearchProvider ?? 'firecrawl'
  // Always forward every stored key, not just the active provider's: the
  // fallback chain (ADR-17) may switch to any of them mid-request, so a saved
  // key must be available even when the primary provider differs.
  const keys: Partial<Record<WebSearchProviderId, string>> = {}
  for (const id of WEB_SEARCH_PROVIDER_IDS) {
    const key = decryptSearchKey(s, id)
    if (key) keys[id] = key
  }
  return { provider, keys }
}

/** Set the active web search provider. */
export function setWebSearchProvider(provider: WebSearchProviderId): void {
  // Renderer payloads are untrusted input; never persist a retired/unknown id.
  if (!isWebSearchProviderId(provider)) return
  const s = loadSettings()
  s.webSearchProvider = provider
  saveSettings(s)
}

/** Toggle the home-dir global-skills scan (default ON). */
export function setGlobalSkillsEnabled(enabled: boolean): void {
  const s = loadSettings()
  s.globalSkillsEnabled = enabled
  saveSettings(s)
}

/** #17: persist run guardrails (maxAgentSteps 0 = SDK default). */
export function updateRunGuardrails(maxAgentSteps: number, costMode: RunCostMode): void {
  const s = loadSettings()
  const steps = Math.floor(Number(maxAgentSteps) || 0)
  s.maxAgentSteps = steps <= 0 ? 0 : Math.min(steps, 1_000)
  s.costMode = costMode === 'max' || costMode === 'lite' ? costMode : 'normal'
  saveSettings(s)
}

/**
 * Merge the conversation-title settings. Omitted fields are untouched (the
 * renderer's guardrail saves never reset them); `model: null`/empty clears the
 * override back to `same as conversation`. Invalid routes are ignored and the
 * previous value is preserved.
 */
export function setTitleSettings(patch: { enabled?: boolean; model?: string | null }): void {
  const s = loadSettings()
  let changed = false

  if (typeof patch.enabled === 'boolean' && s.titleGenerationEnabled !== patch.enabled) {
    s.titleGenerationEnabled = patch.enabled
    changed = true
  }

  if (patch.model === null) {
    if (s.titleModel !== undefined) {
      delete s.titleModel
      changed = true
    }
  } else if (typeof patch.model === 'string') {
    const model = patch.model.trim()
    if (!model) {
      if (s.titleModel !== undefined) {
        delete s.titleModel
        changed = true
      }
    } else {
      const slash = model.indexOf('/')
      const providerId = slash > 0 ? model.slice(0, slash) : ''
      const modelId = slash > 0 ? model.slice(slash + 1) : ''
      // Only accept a route whose provider still exists; a model removed from
      // the provider's list is left to the generator's own fallback.
      if (providerId && modelId && s.providers.some((p) => p.id === providerId)) {
        if (s.titleModel !== model) {
          s.titleModel = model
          changed = true
        }
      }
    }
  }

  // Settings auto-saves every debounce; skip the second atomic write when the
  // title fields did not actually change.
  if (changed) saveSettings(s)
}

/**
 * ADR-43: persist the image model + per-run cap. Only an explicit `model:
 * null` (the UI's None) clears the model; a stale/invalid route keeps the old
 * value and lets the run seam ignore it, so saving Theme can never silently
 * drop the image model.
 */
export function setImageSettings(patch: {
  model?: string | null
  maxPerRun?: number
}): { error?: string } {
  const s = loadSettings()
  let changed = false

  if (patch.model === null) {
    if (s.imageModel !== undefined) {
      delete s.imageModel
      changed = true
    }
  } else if (typeof patch.model === 'string') {
    const model = patch.model.trim()
    if (!model) {
      if (s.imageModel !== undefined) {
        delete s.imageModel
        changed = true
      }
    } else {
      const { providerId, modelId } = parseImageModelRoute(model)
      const provider = s.providers.find((p) => p.id === providerId)
      // A stale route is preserved (Theme saves must not drop it) even when
      // its provider/model no longer exists. Only a newly selected route has
      // to pass the shared image-model classifier.
      const existing = s.imageModel === model
      if (!provider || !modelId || !provider.models.includes(modelId)) {
        if (!existing) {
          return {
            error: `Image model '${model}' is not in the provider's model list.`,
          }
        }
      } else if (!isImageModelCandidate(provider, modelId) && !existing) {
        return {
          error: `'${model}' is not an image-generation model. Declare modelCapabilities.image for a custom image model.`,
        }
      }
      if (!existing) {
        s.imageModel = model
        changed = true
      }
    }
  }

  if (typeof patch.maxPerRun === 'number' && Number.isFinite(patch.maxPerRun)) {
    const next = Math.min(10, Math.max(1, Math.floor(patch.maxPerRun)))
    if (s.imageMaxPerRun !== next) {
      s.imageMaxPerRun = next
      changed = true
    }
  }

  if (changed) saveSettings(s)
  return {}
}

/** Per-run image config for start-run; undefined means strip both tools. */
export function getImageGenerationConfig():
  | { model: string; maxPerRun: number; outputDir: string }
  | undefined {
  const s = loadSettings()
  const model = s.imageModel?.trim()
  if (!model) return undefined

  const { providerId, modelId } = parseImageModelRoute(model)
  const provider = s.providers.find((p) => p.id === providerId)
  if (!provider || !modelId || !provider.models.includes(modelId)) {
    console.warn(`[anybuff-image] ignoring invalid imageModel=${model}`)
    return undefined
  }
  if (!isImageModelCandidate(provider, modelId)) {
    // A stale chat model (e.g. an old `p/gpt-5.5` route) must not keep the
    // image tools mounted: the UI and host now share this classifier.
    console.warn(`[anybuff-image] ignoring non-image model=${model}`)
    return undefined
  }
  return {
    model,
    maxPerRun: Math.min(10, Math.max(1, s.imageMaxPerRun ?? 4)),
    outputDir: join(hostPaths().dataDir, 'images'),
  }
}

export function saveCwd(cwd: string): void {
  const s = loadSettings()
  s.cwd = cwd
  saveSettings(s)
}

/** Update the provider list and preferences (does not touch API keys). */
export function updateProviders(
  providers: ProviderConfig[],
  activeModel: string,
  reasoningEffort: ReasoningEffort,
  approvalMode: ApprovalMode
): void {
  const s = loadSettings()
  // ADR-31: host-only/provider-payload fields the renderer does not know
  // must survive a Settings save (the renderer round-trips modelCapabilities
  // but not catalogProvider/catalogKeys). Merge by id — a provider the user
  // actually removed stays removed.
  const previous = new Map(s.providers.map((p) => [p.id, p]))
  s.providers = providers.map((p) => {
    const old = previous.get(p.id)
    if (!old) return p
    return {
      ...p,
      ...(p.catalogProvider === undefined && old.catalogProvider !== undefined
        ? { catalogProvider: old.catalogProvider }
        : {}),
      ...(p.catalogKeys === undefined && old.catalogKeys !== undefined
        ? { catalogKeys: old.catalogKeys }
        : {}),
      ...(p.modelCapabilities === undefined &&
      old.modelCapabilities !== undefined
        ? { modelCapabilities: old.modelCapabilities }
        : {}),
    }
  })
  // ADR-43: the main model can never be an image-generation model; selecting
  // one falls back to the previous main model or the first configured chat model.
  s.activeModel = sanitizeMainModel(s.providers, activeModel || s.activeModel, s.activeModel)
  s.reasoningEffort = reasoningEffort
  s.approvalMode = approvalMode
  saveSettings(s)
}

/** ADR-31: toggle the catalog's online refresh (advanced config, no UI). */
export function setModelCatalogOnline(enabled: boolean): void {
  const s = loadSettings()
  s.modelCatalogOnline = enabled
  saveSettings(s)
}

/** Replace the per-agent model routing table (empty values are dropped). */
export function updateAgentRouting(routing: Record<string, AgentRoute>): void {
  const s = loadSettings()
  s.agentRouting = Object.fromEntries(
    Object.entries(routing).filter(([, v]) => v && typeof v.model === 'string' && v.model.trim())
  )
  saveSettings(s)
}

/** Save a single provider's API key; empty string deletes that provider's key.
 * ADR-11: DPAPI is mandatory — when safeStorage is unavailable we refuse to
 * store the key rather than silently downgrading to reversible plaintext.
 * The UI surfaces the error and directs the user to an env-var workflow.
 *
 * Android (Phase B): when the shell installs a keyPersistence seam, the key is
 * handed to the shell for Keystore storage + re-hydration instead of being
 * disk-encrypted by the (decrypt-only) in-memory SecretStore. */
export function saveProviderApiKey(providerId: string, apiKey: string): void {
  const persistence = hostKeyPersistence()
  if (persistence) {
    if (apiKey) persistence.save(providerId, apiKey)
    else persistence.remove(providerId)
    // The in-memory overlay is the live read path on Android; refresh it so
    // the UI and the next run see the change immediately.
    const overlays = hostKeyOverrides()
    if (apiKey) overlays[providerId] = apiKey
    else delete overlays[providerId]
    return
  }
  const s = loadSettings()
  s.encryptedKeys = s.encryptedKeys ?? {}
  if (!apiKey) {
    delete s.encryptedKeys[providerId]
  } else if (hostSecrets().isEncryptionAvailable()) {
    s.encryptedKeys[providerId] = hostSecrets().encryptString(apiKey).toString('base64')
  } else {
    throw new Error(
      'OS credential encryption (DPAPI) is unavailable, so the API key cannot be stored safely. Set the key as an environment variable instead.'
    )
  }
  saveSettings(s)
}

export function getProviderApiKey(providerId: string): string | undefined {
  // In-memory overlay first (Android Keystore hydration / dev secrets); the
  // shell decrypts before host-core runs so plaintext never sits on disk.
  const overlay = hostKeyOverrides()[providerId]
  if (overlay !== undefined) return overlay
  const s = loadSettings()
  const enc = s.encryptedKeys?.[providerId]
  if (!enc) return undefined
  // ADR-11: legacy plaintext entries are never silently reused — the user
  // must re-enter the key so it can be stored encrypted.
  if (enc.startsWith('plain:')) {
    console.warn(`[anybuff] stored key for '${providerId}' is legacy plaintext; re-entry required`)
    return undefined
  }
  try {
    return hostSecrets().decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return undefined
  }
}

/** ADR-12: build the per-run keyMap for the SDK injection channel. Keys stay
 * inside the main process; they are never written to process.env, so
 * agent-spawned child processes cannot read them. */
export function getProviderApiKeyOverrides(): Record<string, string> {
  // In-memory overlay entries take precedence over (and include) disk keys.
  const overrides: Record<string, string> = { ...hostKeyOverrides() }
  const s = loadSettings()
  for (const p of s.providers) {
    if (overrides[p.id]) continue
    const key = getProviderApiKey(p.id)
    if (key) overrides[p.id] = key
  }
  return overrides
}

/**
 * Persist a learned/hydrated context window for a provider model (P1 B1d).
 * Accepts either a bare model id or a routable `${providerId}/${model}`
 * string; the routable form wins when it names a known provider. Only fills
 * gaps — an explicit capability recorded here before (or a model with no
 * matching provider entry) is left untouched. Best-effort: never throws.
 */
export function recordProviderModelCapability(params: {
  providerId?: string
  model: string
  windowTokens?: number
  outputTokens?: number
  /**
   * ADR-27 (MC-0.5): learned reasoning metadata — an efforts ladder and/or
   * per-model reasoning params. Explicit declarations are never overridden
   * (same rule as the A2 context write-back), and a learned context write
   * never blocks a reasoning write (each field is guarded independently).
   */
  reasoning?: {
    efforts?: string[]
    params?: Record<string, string | number | boolean>
  }
}): void {
  try {
    const { providerId: explicitProviderId, model, windowTokens, outputTokens, reasoning } = params
    const validWindow = windowTokens !== undefined && Number.isFinite(windowTokens) && windowTokens > 0
    const validOutput = outputTokens !== undefined && Number.isFinite(outputTokens) && outputTokens > 0
    const efforts = reasoning?.efforts?.filter(
      (effort) => typeof effort === 'string' && effort.length > 0 && effort !== 'default'
    )
    const reasoningParams = reasoning?.params
      ? Object.fromEntries(
          Object.entries(reasoning.params).filter(
            ([key, value]) =>
              key.length > 0 &&
              (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
          )
        )
      : undefined
    const hasReasoning =
      (efforts !== undefined && efforts.length > 0) ||
      (reasoningParams !== undefined && Object.keys(reasoningParams).length > 0)
    if (!validWindow && !validOutput && !hasReasoning) return
    const s = loadSettings()
    // Resolve provider: explicit id first, then the routable prefix, then any
    // provider whose model list contains the bare model id.
    const bareModel = model.includes('/') ? model.split('/').pop()! : model
    const provider =
      (explicitProviderId ? s.providers.find((p) => p.id === explicitProviderId) : undefined) ??
      (model.includes('/')
        ? s.providers.find((p) => p.id === model.split('/')[0])
        : undefined) ??
      s.providers.find((p) => p.models.includes(bareModel))
    if (!provider) return
    const modelId = provider.models.includes(bareModel)
      ? bareModel
      : model.includes('/')
        ? model.slice(model.indexOf('/') + 1)
        : model

    provider.modelCapabilities ??= {}
    const existing = provider.modelCapabilities[modelId]
    // Same write-back rule as A2: never override an explicit entry — per
    // field, so one guarded write never drops a learnable sibling field.
    const context: { windowTokens?: number; outputTokens?: number } = {
      ...existing?.context,
    }
    if (validWindow && existing?.context?.windowTokens === undefined) context.windowTokens = windowTokens
    if (validOutput && existing?.context?.outputTokens === undefined) context.outputTokens = outputTokens
    const nextReasoning: {
      supported?: boolean
      efforts?: string[]
      defaultEffort?: string
      params?: Record<string, string | number | boolean>
    } = { ...existing?.reasoning }
    if (efforts !== undefined && efforts.length > 0 && !existing?.reasoning?.efforts?.length) {
      nextReasoning.efforts = [...efforts]
    }
    if (reasoningParams !== undefined && Object.keys(reasoningParams).length > 0) {
      const mergedParams: Record<string, string | number | boolean> = {
        ...existing?.reasoning?.params,
      }
      for (const [key, value] of Object.entries(reasoningParams)) {
        if (mergedParams[key] === undefined) mergedParams[key] = value
      }
      if (Object.keys(mergedParams).length > 0) nextReasoning.params = mergedParams
    }
    provider.modelCapabilities[modelId] = {
      ...existing,
      ...(Object.keys(context).length > 0 ? { context } : {}),
      ...(Object.keys(nextReasoning).length > 0 ? { reasoning: nextReasoning } : {}),
    }
    saveSettings(s)
  } catch {
    // Best-effort persistence — never break a run over bookkeeping.
  }
}

export function hasAnyApiKey(): boolean {
  if (Object.keys(hostKeyOverrides()).length > 0) return true
  const s = loadSettings()
  return Object.values(s.encryptedKeys ?? {}).some(Boolean)
}

/* ─── ADR-27 model-capability maintenance (MC-1.3) ─────────────────────── */

/** A single capability declaration for one model on one provider. All fields
 * optional — omitted fields simply don't change the stored entry. */
export interface ModelCapabilityUpsert {
  providerId: string
  model: string
  /** Explicit clear: delete the whole stored entry (the field-merge never
   * clears on its own — an absent field means "keep", not "remove"). */
  clear?: boolean
  reasoning?: {
    supported?: boolean
    efforts?: string[]
    defaultEffort?: string
    params?: Record<string, string | number | boolean>
    /** ADR-32: named reasoning wire format (`auto` when absent). */
    wire?: string
    /** ADR-32: thinking budget for the budget/thinking_budget dialects. */
    budgetTokens?: number
  }
  context?: { windowTokens?: number; outputTokens?: number }
  /** ADR-31: declared pricing (catalog values are never persisted). */
  pricing?: ProviderModelPricing
}

/** Normalize one upsert's fields; returns an error string for invalid
 * shapes so callers can report per-line instead of throwing (§2.4). */
function validateCapabilityUpsert(upsert: ModelCapabilityUpsert): string | undefined {
  if (!upsert?.providerId || typeof upsert.providerId !== 'string') return 'missing providerId'
  if (!upsert?.model || typeof upsert.model !== 'string') return 'missing model'
  const reasoning = upsert.reasoning
  if (reasoning !== undefined) {
    if (typeof reasoning !== 'object' || Array.isArray(reasoning)) return 'reasoning must be an object'
    if (
      reasoning.supported !== undefined &&
      typeof reasoning.supported !== 'boolean'
    ) {
      return 'reasoning.supported must be a boolean'
    }
    if (
      reasoning.efforts !== undefined &&
      (!Array.isArray(reasoning.efforts) ||
        reasoning.efforts.some(
          (e) => typeof e !== 'string' || e.length === 0 || e === 'default',
        ))
    ) {
      return "reasoning.efforts must be non-empty strings ('default' is a menu sentinel, not a rung)"
    }
    if (
      reasoning.defaultEffort !== undefined &&
      (typeof reasoning.defaultEffort !== 'string' ||
        reasoning.defaultEffort.length === 0 ||
        reasoning.defaultEffort === 'default')
    ) {
      return 'reasoning.defaultEffort must be a non-empty string'
    }
    if (reasoning.params !== undefined) {
      if (typeof reasoning.params !== 'object' || Array.isArray(reasoning.params)) {
        return 'reasoning.params must be an object'
      }
      for (const [key, value] of Object.entries(reasoning.params)) {
        if (
          key.length === 0 ||
          (typeof value !== 'string' &&
            typeof value !== 'number' &&
            typeof value !== 'boolean')
        ) {
          return 'reasoning.params values must be string/number/boolean with non-empty keys'
        }
      }
    }
    // ADR-32: `wire` is a closed dialect domain (unknown values would be
    // silently downgraded to auto by the SDK schema — report them instead).
    if (
      reasoning.wire !== undefined &&
      !(REASONING_WIRE_DIALECTS as readonly string[]).includes(reasoning.wire)
    ) {
      return `reasoning.wire must be one of: ${REASONING_WIRE_DIALECTS.join(', ')}`
    }
    if (
      reasoning.budgetTokens !== undefined &&
      (typeof reasoning.budgetTokens !== 'number' ||
        !Number.isFinite(reasoning.budgetTokens) ||
        reasoning.budgetTokens <= 0 ||
        !Number.isInteger(reasoning.budgetTokens))
    ) {
      return 'reasoning.budgetTokens must be a positive integer'
    }
  }
  const pricing = upsert.pricing
  if (pricing !== undefined) {
    if (typeof pricing !== 'object' || Array.isArray(pricing)) {
      return 'pricing must be an object'
    }
    for (const key of [
      'inputPerMillionTokens',
      'outputPerMillionTokens',
      'cachedInputPerMillionTokens',
      'cacheWritePerMillionTokens',
      'reasoningPerMillionTokens',
    ] as const) {
      const value = pricing[key]
      if (value !== undefined && (typeof value !== 'number' || value < 0 || !Number.isFinite(value))) {
        return `pricing.${key} must be a non-negative number`
      }
    }
    if (pricing.tiers !== undefined) {
      if (!Array.isArray(pricing.tiers)) return 'pricing.tiers must be an array'
      for (const tier of pricing.tiers) {
        if (
          !tier ||
          typeof tier.minContextTokens !== 'number' ||
          !Number.isFinite(tier.minContextTokens) ||
          tier.minContextTokens < 0
        ) {
          return 'pricing.tiers entries need a non-negative minContextTokens'
        }
      }
    }
  }
  const context = upsert.context
  if (context !== undefined) {
    if (typeof context !== 'object' || Array.isArray(context)) return 'context must be an object'
    if (
      context.windowTokens !== undefined &&
      (typeof context.windowTokens !== 'number' ||
        !Number.isFinite(context.windowTokens) ||
        context.windowTokens <= 0 ||
        !Number.isInteger(context.windowTokens))
    ) {
      return 'context.windowTokens must be a positive integer'
    }
    if (
      context.outputTokens !== undefined &&
      (typeof context.outputTokens !== 'number' ||
        !Number.isFinite(context.outputTokens) ||
        context.outputTokens <= 0 ||
        !Number.isInteger(context.outputTokens))
    ) {
      return 'context.outputTokens must be a positive integer'
    }
  }
  return undefined
}

/**
 * Merge one upsert into the provider's modelCapabilities (MC-1.3): a single
 * model entry, field-by-field — never a wholesale provider overwrite. The
 * whole resulting anybuff.json must still parse (MC-0.6 gate re-runs on the
 * next run), and a save followed by a re-read keeps the declaration.
 */
export function saveModelCapability(upsert: ModelCapabilityUpsert): boolean {
  const problem = validateCapabilityUpsert(upsert)
  if (problem) throw new Error(problem)
  try {
    const s = loadSettings()
    const provider = s.providers.find((p) => p.id === upsert.providerId)
    if (!provider) return false
    provider.modelCapabilities ??= {}
    // Explicit clear (ADR-27 review round 1): the field-merge below preserves
    // every stored field an upsert omits — "absent" means "keep", never
    // "remove" — so deleting is an explicit opt-in, never an accident.
    if (upsert.clear) {
      delete provider.modelCapabilities[upsert.model]
      saveSettings(s)
      return true
    }
    const existing = provider.modelCapabilities[upsert.model]
    const reasoning = { ...existing?.reasoning }
    if (upsert.reasoning) {
      if (upsert.reasoning.supported !== undefined) reasoning.supported = upsert.reasoning.supported
      if (upsert.reasoning.efforts !== undefined) reasoning.efforts = [...upsert.reasoning.efforts]
      if (upsert.reasoning.defaultEffort !== undefined) {
        reasoning.defaultEffort = upsert.reasoning.defaultEffort
      }
      if (upsert.reasoning.params !== undefined) {
        reasoning.params = { ...upsert.reasoning.params }
      }
      // ADR-32: wire/budgetTokens merge field-by-field with the rest of the
      // entry — an upsert that omits them must never erase a stored dialect.
      if (upsert.reasoning.wire !== undefined) reasoning.wire = upsert.reasoning.wire
      if (upsert.reasoning.budgetTokens !== undefined) {
        reasoning.budgetTokens = upsert.reasoning.budgetTokens
      }
    }
    const context = { ...existing?.context }
    if (upsert.context?.windowTokens !== undefined) context.windowTokens = upsert.context.windowTokens
    if (upsert.context?.outputTokens !== undefined) context.outputTokens = upsert.context.outputTokens
    const pricing = { ...existing?.pricing }
    if (upsert.pricing) {
      Object.assign(pricing, upsert.pricing)
    }
    const hasReasoning = Object.keys(reasoning).length > 0
    const hasContext = Object.keys(context).length > 0
    const hasPricing = Object.keys(pricing).length > 0
    if (hasReasoning || hasContext || hasPricing) {
      provider.modelCapabilities[upsert.model] = {
        ...existing,
        ...(hasReasoning ? { reasoning } : {}),
        ...(hasContext ? { context } : {}),
        ...(hasPricing ? { pricing } : {}),
      }
    }
    saveSettings(s)
    return true
  } catch {
    return false
  }
}

/** Health report for the anybuff.json the host generates for the SDK. */
export interface ProviderConfigHealth {
  /** Invalid provider entries dropped from the generated file, as
   *  `id: reason` strings. Per-entry isolation (2026-09-15): one bad
   *  provider must never freeze routing for every other provider — the
   *  rest of the config still writes through. */
  dropped: string[]
  /** Set when the whole write is refused and the previous file is kept.
   *  Only structural failures OUTSIDE the providers record land here
   *  (ADR-27 MC-0.6 semantics, narrowed 2026-09-15). */
  rejection?: string
}

/** Build the anybuff.json object the SDK reads (provider config + routing). */
function buildProviderConfigObject(): Record<string, unknown> {
  const s = loadSettings()
  const providers: Record<string, unknown> = {}
  for (const p of s.providers) {
    if (!p.baseURL) continue
    if (p.type === 'anthropic-compatible') {
      // ADR-32: customBody reaches the Messages API body as a last-wins
      // escape hatch (string form is parsed, same as the OpenAI branch).
      let anthropicCustomBody: Record<string, unknown> | undefined = undefined
      if (typeof p.customBody === 'string' && p.customBody.trim()) {
        try {
          anthropicCustomBody = JSON.parse(p.customBody)
        } catch {
          // ignore invalid JSON
        }
      } else if (p.customBody && typeof p.customBody === 'object') {
        anthropicCustomBody = p.customBody as Record<string, unknown>
      }
      providers[p.id] = {
        type: 'anthropic-compatible',
        baseURL: p.baseURL,
        apiKeyEnv: sanitizeApiKeyEnv(p.apiKeyEnv),
        models: p.models,
        compatibility: {
          stripCacheControl: false,
          stringifyTextContent: false,
          supportsTools: true,
          supportsRequiredToolChoice: true,
          supportsStopSequences: true,
          stripProviderMetadata: false
        },
        ...(anthropicCustomBody ? { customBody: anthropicCustomBody } : {}),
        // ADR-31: catalog identification slots (absent = automatic match).
        ...(p.catalogProvider ? { catalogProvider: p.catalogProvider } : {}),
        ...(p.catalogKeys && Object.keys(p.catalogKeys).length > 0
          ? { catalogKeys: p.catalogKeys }
          : {})
      }
    } else {
      const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(p.baseURL)
      let customBodyObj: Record<string, unknown> | undefined = undefined
      if (typeof p.customBody === 'string' && p.customBody.trim()) {
        try {
          customBodyObj = JSON.parse(p.customBody)
        } catch {
          // ignore invalid JSON
        }
      } else if (p.customBody && typeof p.customBody === 'object') {
        customBodyObj = p.customBody as Record<string, unknown>
      }

      providers[p.id] = {
        type: 'openai-compatible',
        baseURL: p.baseURL,
        apiKeyEnv: sanitizeApiKeyEnv(p.apiKeyEnv),
        models: p.models,
        supportsStructuredOutputs: !isLocal,
        ...(p.enableThinking !== undefined ? { enableThinking: p.enableThinking } : {}),
        ...(customBodyObj ? { customBody: customBodyObj } : {}),
        // ADR-31: catalog identification slots (absent = automatic match).
        ...(p.catalogProvider ? { catalogProvider: p.catalogProvider } : {}),
        ...(p.catalogKeys && Object.keys(p.catalogKeys).length > 0
          ? { catalogKeys: p.catalogKeys }
          : {}),
        ...(isLocal
          ? {
              compatibility: {
                stripCacheControl: true,
                stringifyTextContent: true,
                supportsTools: true,
                supportsRequiredToolChoice: true,
                supportsStopSequences: false,
                stripProviderMetadata: true
              }
            }
          : {})
      }
    }
  }
  const config: Record<string, unknown> = {
    defaultModel: s.activeModel,
    providers,
    approvalMode: s.approvalMode,
    ...(s.imageModel ? { imageModel: s.imageModel } : {}),
    ...(s.imageMaxPerRun !== 4 ? { imageMaxPerRun: s.imageMaxPerRun } : {})
  }
  // ADR-31: only the non-default value is emitted (absent = online).
  if (s.modelCatalogOnline === false) {
    config.modelCatalog = { online: false }
  }
  if (s.reasoningEffort && s.reasoningEffort !== 'default') {
    config.defaultReasoningEffort = s.reasoningEffort
  }
  // P1 B1d: emit learned capability metadata so the SDK resolves hydrated
  // windows synchronously without refetching catalogs.
  for (const p of s.providers) {
    if (!p.baseURL || !p.modelCapabilities) continue
    const caps = Object.fromEntries(
      Object.entries(p.modelCapabilities).filter(([, v]) => v && typeof v === 'object')
    )
    const target = providers[p.id]
    if (Object.keys(caps).length > 0 && target && typeof target === 'object') {
      ;(target as Record<string, unknown>).modelCapabilities = caps
    }
  }
  // Per-agent model routing: agents[agentId] = model (string), agentReasoningEfforts[agentId] = effort
  const agentRouting = s.agentRouting ?? {}
  const routed = Object.fromEntries(Object.entries(agentRouting).filter(([, r]) => r && r.model.trim()))
  if (Object.keys(routed).length > 0) {
    config.agents = Object.fromEntries(Object.entries(routed).map(([id, r]) => [id, r.model.trim()]))
    const efforts = Object.fromEntries(
      Object.entries(routed).filter(([, r]) => r.reasoningEffort && r.reasoningEffort !== 'default').map(([id, r]) => [id, r.reasoningEffort])
    )
    if (Object.keys(efforts).length > 0) config.agentReasoningEfforts = efforts
  }
  return config
}

/** Run the SDK schema over a generated config; returns raw issues (with a
 *  synthetic root issue when validation itself throws). */
function validateProviderConfigIssues(
  config: Record<string, unknown>,
): { path: PropertyKey[]; message: string }[] {
  try {
    const check = providerConfigFileSchema.safeParse(config)
    if (!check.success) {
      return check.error.issues.map(
        (issue: { path: PropertyKey[]; message: string }) => ({
          path: issue.path,
          message: issue.message,
        }),
      )
    }
  } catch (error) {
    return [{ path: [], message: error instanceof Error ? error.message : String(error) }]
  }
  return []
}

function formatConfigIssues(
  issues: { path: PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ')
}

/**
 * Per-entry isolation (2026-09-15): drop provider entries that fail the SDK
 * schema instead of refusing the whole file. A drop is load-bearing — it
 * removes that provider's models from routing — so it must never happen
 * silently: the writer logs each drop and getProviderConfigHealth surfaces
 * the list to the UI. Issues rooted anywhere else (defaultModel, agents…)
 * are untouched here; the caller treats those as a whole-file rejection.
 */
function dropInvalidProviderEntries(
  config: Record<string, unknown>,
): { config: Record<string, unknown>; dropped: string[] } {
  const issues = validateProviderConfigIssues(config)
  const badIds = new Set<string>()
  for (const issue of issues) {
    if (issue.path[0] === 'providers' && typeof issue.path[1] === 'string') {
      badIds.add(issue.path[1])
    }
  }
  if (badIds.size === 0) return { config, dropped: [] }
  const providers = config.providers as Record<string, unknown>
  const dropped: string[] = []
  for (const id of [...badIds].sort()) {
    // Union schemas emit one issue per member plus entry-level ones; the
    // field paths are the actionable signal, so dedupe them and fall back to
    // '<entry>' only when nothing more specific exists.
    const fieldReasons = [
      ...new Set(
        issues
          .filter((issue) => issue.path[0] === 'providers' && issue.path[1] === id)
          .map((issue) => issue.path.slice(2).join('.'))
          .filter(Boolean),
      ),
    ]
    dropped.push(`${id}: ${fieldReasons.join('; ') || '<entry>'}`)
    delete providers[id]
  }
  return { config, dropped }
}

/** Inspect the config the writer WOULD generate, without writing. The
 *  saveSettings/getState channels surface this so an invalid provider entry
 *  is visible on the Model & Provider page instead of only in console logs
 *  (the 2026-09-15 frozen-anybuff.json incident: a rejected write kept a
 *  days-old file while the UI reported every save as successful). */
export function getProviderConfigHealth(): ProviderConfigHealth {
  const { config: writable, dropped } = dropInvalidProviderEntries(
    buildProviderConfigObject(),
  )
  const issues = validateProviderConfigIssues(writable)
  if (issues.length > 0) {
    return { dropped, rejection: formatConfigIssues(issues) }
  }
  return { dropped }
}

/** Last successful provider-config write. applySettingsToEnv runs once per
 *  run; with concurrent runs an unchanged config must not be rewritten (and
 *  fsynced) for every start. Keyed by path so tests with different data dirs
 *  cannot reuse each other's cache entry. */
let lastProviderConfigWrite: { file: string; json: string } | null = null

/** Generate the anybuff.json used by the SDK (provider config + routing); returns the file path */
export function writeProviderConfigFile(): string {
  const file = join(hostPaths().dataDir, 'anybuff.json')
  const { config: writable, dropped } = dropInvalidProviderEntries(
    buildProviderConfigObject(),
  )
  // ADR-27 (MC-0.6): validate against the SDK schema BEFORE replacing the
  // file, narrowed 2026-09-15 to per-entry isolation — a structurally-invalid
  // PROVIDER entry is dropped (loudly, below) while the rest of the config
  // still writes through; only a failure OUTSIDE the providers record
  // refuses the whole write and keeps the previous file (writeFileAtomic
  // never pre-deletes; ADR-13). The old file stays self-consistent, so runs
  // continue on the last valid settings. (With NO previous file — a first
  // run — the SDK config loader then fail-louds on the missing path:
  // preferable to a poisoned file.)
  const issues = validateProviderConfigIssues(writable)
  if (issues.length > 0) {
    console.error(
      `[anybuff-settings] rejected an invalid anybuff.json — kept the previous file (${formatConfigIssues(issues)})`,
    )
    return file
  }
  // Logged only after the whole-file gate: a rejected write drops nothing
  // (the previous file is kept verbatim), so "dropped" lines must never
  // appear for a write that did not happen.
  for (const entry of dropped) {
    console.error(
      `[anybuff-settings] dropped invalid provider entry from anybuff.json (${entry})`,
    )
  }
  const json = JSON.stringify(writable, null, 2)
  if (lastProviderConfigWrite?.file === file && lastProviderConfigWrite.json === json) {
    return file
  }
  writeFileAtomic(file, json)
  lastProviderConfigWrite = { file, json }
  return file
}

/** Apply saved settings to process.env (call before each run) */
export function applySettingsToEnv(): void {
  // ADR-12: decrypted keys are NO LONGER written into process.env — they
  // reach the SDK through the per-run apiKeyOverrides channel instead, so
  // agent-spawned child processes never inherit plaintext credentials.
  // Point the SDK at the provider config
  process.env.ANYBUFF_PROVIDER_CONFIG = writeProviderConfigFile()
}

/* ─── Project & task history ─────────────────────────── */

export function listProjects(): ProjectRecord[] {
  const s = loadSettings()
  const projects = s.projects ?? []
  // Migrate legacy inline transcripts (pre per-task-file format) into per-task files
  let migrated = false
  for (const p of projects) {
    for (const t of p.tasks) {
      const inline = (t as TaskRecord & { messages?: TaskMessage[] }).messages
      if (inline && inline.length > 0) {
        saveTaskTranscript(t.id, inline)
        delete (t as unknown as Record<string, unknown>).messages
        migrated = true
      }
    }
  }
  if (migrated) saveSettings(s)
    // Bug 3: newest-first — projects by latest task activity, tasks by recency
  const stampedProjects = projects.map((p) => ({
    ...p,
    tasks: [...p.tasks].sort(
      (a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt),
    ),
  }))
  stampedProjects.sort((a, b) => {
    const am = Math.max(
      ...a.tasks.map((t) => t.updatedAt ?? t.createdAt),
      0,
    )
    const bm = Math.max(
      ...b.tasks.map((t) => t.updatedAt ?? t.createdAt),
      0,
    )
    if (bm !== am) return bm - am
    return a.name.localeCompare(b.name)
  })
  return stampedProjects
}

function isValidTaskId(taskId: string): boolean {
  return typeof taskId === 'string' && /^[a-z0-9_-]+$/i.test(taskId)
}

function transcriptPath(taskId: string): string | null {
  if (!isValidTaskId(taskId)) return null
  return join(hostPaths().dataDir, 'tasks', `${taskId}.json`)
}

function runStatePath(taskId: string): string | null {
  if (!isValidTaskId(taskId)) return null
  return join(hostPaths().dataDir, 'tasks', `${taskId}.runstate.json`)
}

function checkpointPath(taskId: string): string | null {
  if (!isValidTaskId(taskId)) return null
  return join(hostPaths().dataDir, 'tasks', `${taskId}.checkpoint.json`)
}

/** Save a task's full conversation transcript to its own file (unbounded). */
export function saveTaskTranscript(taskId: string, messages: TaskMessage[]): boolean {
  try {
    const file = transcriptPath(taskId)
    if (!file) return false
    mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, JSON.stringify(messages))
    touchTaskUpdated(taskId)
    return true
  } catch {
    return false
  }
}

/** Persist the SDK run state so a historical conversation can be resumed with full context. */
export function saveTaskRunState(taskId: string, runState: unknown): boolean {
  try {
    const file = runStatePath(taskId)
    if (!file) return false
    mkdirSync(dirname(file), { recursive: true })
    writeFileAtomic(file, JSON.stringify(runState))
    touchTaskUpdated(taskId)
    return true
  } catch {
    return false
  }
}

/** Load a task's saved run state; returns null when unavailable. */
export function loadTaskRunState(taskId: string): unknown | null {
  try {
    const file = runStatePath(taskId)
    if (!file || !existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

/** Persist a mid-turn checkpoint (main agent state snapshot) for crash recovery. */
export function saveTaskCheckpoint(taskId: string, agentState: unknown): boolean {
  try {
    const file = checkpointPath(taskId)
    if (!file) return false
    const dir = join(hostPaths().dataDir, 'tasks')
    mkdirSync(dir, { recursive: true })
    // PLAN 9.5: unique temp + fsync + rename-replace without pre-delete;
    // on unrecoverable lock contention the previous checkpoint survives.
    writeFileAtomic(file, JSON.stringify(agentState))
    return true
  } catch {
    return false
  }
}

/** Load a task's last mid-turn checkpoint; returns null when unavailable. */
export function loadTaskCheckpoint(taskId: string): unknown | null {
  try {
    const file = checkpointPath(taskId)
    if (!file || !existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

/** Delete a task's mid-turn checkpoint file (called after a turn completes successfully). */
export function deleteTaskCheckpoint(taskId: string): void {
  if (!isValidTaskId(taskId)) return
  const file = checkpointPath(taskId)
  if (!file) return
  try {
    rmSync(file, { force: true })
  } catch {
    // best-effort cleanup
  }
}

export interface RecoveryFileInfo {
  runStateMtime: number | null
  checkpointMtime: number | null
}

/** Modification times of the persisted recovery files, for staleness comparison. */
export function getRecoveryFileInfo(taskId: string): RecoveryFileInfo {
  const info: RecoveryFileInfo = { runStateMtime: null, checkpointMtime: null }
  if (!isValidTaskId(taskId)) return info
  const rs = runStatePath(taskId)
  if (rs) {
    try {
      info.runStateMtime = statSync(rs).mtimeMs
    } catch {
      // missing file
    }
  }
  const cp = checkpointPath(taskId)
  if (cp) {
    try {
      info.checkpointMtime = statSync(cp).mtimeMs
    } catch {
      // missing file
    }
  }
  return info
}

/** Load a task's transcript; returns null when the task has no transcript. */
export function loadTaskTranscript(taskId: string): TaskMessage[] | null {
  try {
    const file = transcriptPath(taskId)
    if (!file || !existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf-8'))
    return Array.isArray(parsed) ? (parsed as TaskMessage[]) : null
  } catch {
    return null
  }
}

/** Remove a task from history along with its transcript and runState files. */
export function deleteTask(taskId: string): void {
  if (!isValidTaskId(taskId)) return
  const s = loadSettings()
  s.projects = s.projects ?? []
  for (const p of s.projects) {
    p.tasks = p.tasks.filter((t) => t.id !== taskId)
  }
  saveSettings(s)
  const tp = transcriptPath(taskId)
  if (tp) {
    try {
      rmSync(tp, { force: true })
    } catch {
      // ignore
    }
  }
  const rp = runStatePath(taskId)
  if (rp) {
    try {
      rmSync(rp, { force: true })
    } catch {
      // ignore
    }
  }
  const cp = checkpointPath(taskId)
  if (cp) {
    try {
      rmSync(cp, { force: true })
    } catch {
      // ignore
    }
  }
  // ADR-43: generated/edited/attached image assets are task-owned. Use the
  // same task-id validator as the transcript paths; never touch sibling tasks.
  try {
    rmSync(join(hostPaths().dataDir, 'images', taskId), {
      recursive: true,
      force: true,
    })
  } catch {
    // ignore
  }
}

/** Rename a task's display title. The original `prompt` is immutable. */
export function renameTask(taskId: string, newPrompt: string): boolean {
  return setTaskTitle(taskId, newPrompt)
}

/**
 * Write a task's display title. `prompt` stays the immutable original message,
 * and `updatedAt` is deliberately untouched (background title work must not
 * reshuffle the sidebar).
 */
export function setTaskTitle(taskId: string, title: string): boolean {
  if (!isValidTaskId(taskId)) return false
  const next = (typeof title === 'string' ? title : '').trim().slice(0, 120)
  if (!next) return false
  const s = loadSettings()
  s.projects = s.projects ?? []
  for (const p of s.projects) {
    const t = p.tasks.find((task) => task.id === taskId)
    if (!t) continue
    if (t.title === next) return true
    t.title = next
    saveSettings(s)
    return true
  }
  return false
}

export type MoveTaskResult =
  | { ok: true; project: ProjectRecord; task: TaskRecord }
  | { ok: false; error: string }

/**
 * Move a task record to another project (sidebar → Move).
 *
 * A conversation is stored per project only as metadata: transcript, run-state
 * and checkpoint files live in `tasks/<taskId>.json`, keyed by task id. A move
 * therefore rewrites no files — it re-homes the record and bumps it to the top
 * of the destination list. The destination project must already exist (the
 * renderer can only offer known projects), and an already-homed task is a
 * no-op success so a double click can never duplicate the record.
 */
export function moveTaskToProject(taskId: string, projectPath: string): MoveTaskResult {
  if (!isValidTaskId(taskId) || !projectPath) return { ok: false, error: 'Invalid task or project' }
  const s = loadSettings()
  s.projects = s.projects ?? []
  const destination = s.projects.find((p) => p.path === projectPath)
  if (!destination) return { ok: false, error: 'Project not found' }

  // Already there: a true no-op — a double click must never re-stamp the
  // conversation or re-order the project list.
  const homed = destination.tasks.find((t) => t.id === taskId)
  if (homed) return { ok: true, project: destination, task: homed }

  // Manual scan over the already-loaded snapshot (findTaskRecord would re-read
  // the settings file we just parsed).
  let task: TaskRecord | undefined
  for (const project of s.projects) {
    const index = project.tasks.findIndex((t) => t.id === taskId)
    if (index < 0) continue
    task = project.tasks[index]
    project.tasks.splice(index, 1)
    break
  }
  if (!task) return { ok: false, error: 'Conversation not found' }

  task.updatedAt = Date.now()
  destination.tasks.unshift(task)
  // A destination can accumulate records from many moves — keep the same cap
  // ensureProjectTask enforces (newest first).
  // Most-recently-used ordering: the project that just received the
  // conversation moves to the front (mirrors ensureProjectTask).
  if (destination.tasks.length > MAX_TASKS_PER_PROJECT) {
    destination.tasks = destination.tasks.slice(0, MAX_TASKS_PER_PROJECT)
  }
  s.projects = [destination, ...s.projects.filter((p) => p.path !== projectPath)]
  saveSettings(s)
  return { ok: true, project: destination, task }
}

/**
 * Max task records kept per project. Transcript / run-state / checkpoint files
 * are keyed by task id and stay on disk; this cap only bounds the settings
 * metadata that feeds the sidebar and the `@conv:` mention menu (ADR-41).
 * Raised from 100 so references can reach older conversations; a truly
 * unbounded listing stays a phase-2 concern (`list_conversations`).
 */
export const MAX_TASKS_PER_PROJECT = 500

/** Allocate a fresh task id (same shape ensureProjectTask mints inline). */
export function makeTaskId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** Locate the project + task record owning a task id (read-only, no migration). */
export function findTaskRecord(
  taskId: string
): { project: ProjectRecord; task: TaskRecord } | null {
  if (!isValidTaskId(taskId)) return null
  const s = loadSettings()
  for (const project of s.projects ?? []) {
    const task = project.tasks.find((item) => item.id === taskId)
    if (task) return { project, task }
  }
  return null
}

/**
 * Create a task record for a conversation, or return the existing one when
 * called with an id that already exists (one record per conversation, not per message).
 */
export function ensureProjectTask(cwd: string, title: string, taskId?: string): TaskRecord {
  const s = loadSettings()
  s.projects = s.projects ?? []
  const name = cwd.split(/[\\/]/).pop() || cwd
  let project = s.projects.find((p) => p.path === cwd)
  if (!project) {
    project = { path: cwd, name, tasks: [] }
    s.projects.unshift(project)
  } else {
    // Move to the front (most recently used)
    s.projects = s.projects.filter((p) => p.path !== cwd)
    s.projects.unshift(project)
    if (taskId) {
      const existing = project.tasks.find((t) => t.id === taskId)
      if (existing) return existing
    }
  }
  const task: TaskRecord = { id: taskId || makeTaskId(), prompt: title.slice(0, 300), createdAt: Date.now() }
  project.tasks.unshift(task)
  if (project.tasks.length > MAX_TASKS_PER_PROJECT) {
    project.tasks = project.tasks.slice(0, MAX_TASKS_PER_PROJECT)
  }
  saveSettings(s)
  return task
}

/** Read a task's durable composer selection (undefined for legacy tasks). */
export function getTaskSelection(taskId: string): TaskSelection | undefined {
  const s = loadSettings()
  for (const project of s.projects ?? []) {
    const task = project.tasks.find((item) => item.id === taskId)
    if (task) return task.selection
  }
  return undefined
}

/**
 * Merge a task's durable composer selection. Only supplied fields change, so
 * a renderer that still sends just `mode` cannot erase a stored model.
 */
export function updateTaskSelection(
  taskId: string,
  selection: TaskSelection,
): TaskRecord | undefined {
  const s = loadSettings()
  for (const project of s.projects ?? []) {
    const task = project.tasks.find((item) => item.id === taskId)
    if (!task) continue

    const current = task.selection ?? {}
    const next: TaskSelection = { ...current }
    if (selection.mode === 'default' || selection.mode === 'plan' || selection.mode === 'chat') {
      next.mode = selection.mode
    }
    if (typeof selection.model === 'string' && selection.model.trim()) {
      next.model = selection.model.trim()
    }
    if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.trim()) {
      next.reasoningEffort = selection.reasoningEffort.trim()
    }
    // runPrompt calls this before every turn; skip the fsync+rename when the
    // caller supplied only values the task already has.
    if (
      next.mode === current.mode &&
      next.model === current.model &&
      next.reasoningEffort === current.reasoningEffort
    ) {
      return task
    }

    task.selection = next
    task.updatedAt = Date.now()
    saveSettings(s)
    return task
  }
  return undefined
}

export function touchProject(cwd: string): void {
  const s = loadSettings()
  s.projects = s.projects ?? []
  const existing = s.projects.find((p) => p.path === cwd)
  if (existing) {
    s.projects = s.projects.filter((p) => p.path !== cwd)
    s.projects.unshift(existing)
  } else {
    // Upsert a picked-but-never-run folder so the persisted cwd always
    // resolves to a known project across restarts (the cwd self-heal in
    // getAppSettings would otherwise drop it on the next boot).
    const name = cwd.split(/[\\/]/).pop() || cwd
    s.projects.unshift({ path: cwd, name, tasks: [] })
  }
  saveSettings(s)
}

/** Remove a project and all its task files from history. */
export function removeProject(projectPath: string): boolean {
  if (!projectPath) return false
  const s = loadSettings()
  s.projects = s.projects ?? []
  const target = s.projects.find((p) => p.path === projectPath)
  if (!target) return false
  for (const t of target.tasks ?? []) {
    deleteTask(t.id)
  }
  const s2 = loadSettings()
  s2.projects = (s2.projects ?? []).filter((p) => p.path !== projectPath)
  // Never leave the removed project as the persisted last-used cwd — the app
  // would boot straight back into a deleted project on the next launch.
  if (s2.cwd === projectPath) {
    s2.cwd = (s2.projects ?? [])[0]?.path ?? null
  }
  saveSettings(s2)
  return true
}

export interface HistorySearchResult {
  taskId: string
  taskPrompt: string
  projectPath: string
  projectName: string
  messageIndex: number
  kind: 'user' | 'assistant'
  snippet: string
  createdAt: number
}

/** Asynchronously search across all historical task transcripts for user and assistant messages only. */
export async function searchHistory(query: string): Promise<HistorySearchResult[]> {
  if (!query || !query.trim()) return []
  const q = query.trim().toLowerCase()
  const s = loadSettings()
  const projects = s.projects ?? []
  const results: HistorySearchResult[] = []

  // Collect all task descriptors across all projects
  const tasksToSearch: { project: ProjectRecord; task: TaskRecord }[] = []
  for (const p of projects) {
    for (const t of p.tasks ?? []) {
      tasksToSearch.push({ project: p, task: t })
    }
  }

  // Read all transcripts in parallel asynchronously to avoid blocking the main event loop
  const transcripts = await Promise.all(
    tasksToSearch.map(async ({ project, task }) => {
      try {
        const file = transcriptPath(task.id)
        if (!file || !existsSync(file)) return null
        const content = await fsPromises.readFile(file, 'utf-8')
        const parsed = JSON.parse(content)
        if (!Array.isArray(parsed)) return null
        return { project, task, messages: parsed as TaskMessage[] }
      } catch {
        return null
      }
    })
  )

  for (const item of transcripts) {
    if (!item) continue
    const { project, task, messages } = item
    messages.forEach((msg, idx) => {
      if (msg.kind !== 'user' && msg.kind !== 'assistant') return
      const rawText = msg.text || ''
      const text = rawText.replace(/\s+/g, ' ')
      const matchIdx = text.toLowerCase().indexOf(q)
      if (matchIdx >= 0) {
        const start = Math.max(0, matchIdx - 20)
        const snippet =
          (start > 0 ? '...' : '') + text.slice(start, start + 100) + (start + 100 < text.length ? '...' : '')
        results.push({
          taskId: task.id,
          taskPrompt: taskDisplayTitle(task),
          projectPath: project.path,
          projectName: project.name,
          messageIndex: idx,
          kind: msg.kind,
          snippet,
          createdAt: task.createdAt
        })
      }
    })
  }

  return results
}


/** SDK schema requires /^[A-Z_][A-Z0-9_]*$/; normalize user input so a
 * lowercase or hyphenated name can never invalidate the whole config file. */
function sanitizeApiKeyEnv(value: string | undefined): string | undefined {
  if (!value) return undefined
  const upper = value.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()
  return /^[A-Z_][A-Z0-9_]*$/.test(upper) ? upper : undefined
}