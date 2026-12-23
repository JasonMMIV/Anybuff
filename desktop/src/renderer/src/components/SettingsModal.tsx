import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ColorTheme, ThemeMode } from '../App'
import type { AnyBuffNativeBridge } from '../host/host-ws'
import {
  ActivityIcon,
  AlertCircleIcon,
  AppIcon,
  BoltIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  EditIcon,
  FolderOpenIcon,
  GaugeIcon,
  GitHubIcon,
  InfoIcon,
  ClipboardIcon,
  LayersIcon,
  MonitorIcon,
  MoonIcon,
  NotePenIcon,
  PaletteIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  ShareIcon,
  SettingsIcon,
  SparklesIcon,
  SpecialistIcon,
  SunIcon,
  TrashIcon,
  XIcon
} from './Icons'
import CustomSelect from './CustomSelect'
import ModelCapabilitiesPanel from './ModelCapabilitiesPanel'
import { previewNotificationSound } from '../utils/notification-sounds'
import { chatModelOptionList } from '../utils/chat-models'
import {
  imageProfileHintForBaseURL,
  isChatModelCandidate,
  isImageModelCandidate,
  parseImageModelRoute,
} from '../utils/image-models'

type ProviderType = 'openai-compatible' | 'anthropic-compatible'
type SettingsTab = 'providers' | 'general' | 'theme' | 'routing' | 'agents' | 'search' | 'skills' | 'mcp' | 'capabilities' | 'about' | 'engine'

type WebSearchProviderId =
  | 'firecrawl'
  | 'anysearch'
  | 'exa-mcp'
  | 'brave'
  | 'tavily'
  | 'tinyfish'

const WEB_SEARCH_PROVIDER_IDS: readonly WebSearchProviderId[] = [
  'firecrawl',
  'anysearch',
  'exa-mcp',
  'brave',
  'tavily',
  'tinyfish'
]

function isWebSearchProviderId(value: string): value is WebSearchProviderId {
  return (WEB_SEARCH_PROVIDER_IDS as readonly string[]).includes(value)
}

interface WebSearchProviderMeta {
  id: WebSearchProviderId
  label: string
  description: string
  requiresKey: boolean
  keyHint: string
  docsUrl: string
}

/** Web search provider cards (ADR-17). Firecrawl is the keyless default. */
const WEB_SEARCH_PROVIDERS: WebSearchProviderMeta[] = [
  {
    id: 'firecrawl',
    label: 'Firecrawl',
    description: 'Default. Free per-IP daily credits with no key; add a key for higher limits.',
    requiresKey: false,
    keyHint: 'Optional Firecrawl API key…',
    docsUrl: 'https://www.firecrawl.dev/app/api-keys'
  },
  {
    id: 'anysearch',
    label: 'AnySearch',
    description: 'Free with optional key (1,000 free calls/day with a key). Keyless works with a lower quota.',
    requiresKey: false,
    keyHint: 'Optional AnySearch API key…',
    docsUrl: 'https://anysearch.com/console/api-keys'
  },
  {
    id: 'exa-mcp',
    label: 'Exa MCP',
    description: "Exa's hosted MCP search endpoint. Keyless works with tighter limits (direct IPv4 required).",
    requiresKey: false,
    keyHint: 'Optional Exa API key…',
    docsUrl: 'https://dashboard.exa.ai/api-keys'
  },
  {
    id: 'brave',
    label: 'Brave Search',
    description: 'Independent web index with a free plan. Requires an API key.',
    requiresKey: true,
    keyHint: 'Enter Brave Search API key…',
    docsUrl: 'https://api.search.brave.com/app/keys'
  },
  {
    id: 'tavily',
    label: 'Tavily',
    description: 'Search API built for LLM agents; free monthly credits. Requires an API key.',
    requiresKey: true,
    keyHint: 'Enter Tavily API key…',
    docsUrl: 'https://app.tavily.com/home'
  },
  {
    id: 'tinyfish',
    label: 'Tinyfish',
    description: 'Free tier: 30 req/min, 500 req/hour. Requires an API key.',
    requiresKey: true,
    keyHint: 'Enter Tinyfish API key…',
    docsUrl: 'https://agent.tinyfish.ai/api-keys'
  }
]

/* ─── Skills tab types (skills plan D5) ────────────────── */

interface GlobalSkillView {
  name: string
  description: string
  path: string
  root: '.agents' | '.claude'
  /** frontmatter metadata.source stamp (P2 provenance badge). */
  provenance?: string
  /** Files in the skill folder (SKILL.md + references/scripts/assets). */
  fileCount?: number
}

/** Candidate folder from a GitHub repo scan (skills plan P1). */
interface GithubSkillCandidate {
  name: string
  path: string
  fileCount: number
}

/** One import the host runs once the user has consented to it. */
interface ImportRequest {
  sourcePath: string
  /** Replace an existing skill with this name (already explained in the dialog). */
  confirm?: boolean
  /** Install the WHOLE folder listed in SkillOverwriteRequest.folders. */
  confirmFolder?: boolean
}

/** A folder-shaped pick, previewed before anything is written. */
interface FolderImportPreview {
  /** Frontmatter name — the skill an install would create or replace. */
  name: string
  /** Install paths, SKILL.md first — exactly what a confirmed install writes. */
  files: string[]
  fileCount: number
  /** Skips the walk already knows about (links, unreadable files). */
  warning?: string
  /** Confirming replaces an existing skill with this name. */
  exists: boolean
}

/** Pending "install needs consent" request (create/import/github paths): either
 *  an overwrite question or — for a folder-shaped import — the whole file list
 *  shown before the first byte is written. */
interface SkillOverwriteRequest {
  /** Which install path is waiting for confirmation. */
  kind: 'create' | 'import' | 'github'
  createPayload?: { name: string; description: string; body: string }
  /** Import requests to run when the user confirms (folder + overwrite mixes). */
  importRequests?: ImportRequest[]
  /** Folder-shaped picks among them — drives the preview body. */
  folders?: FolderImportPreview[]
  /** True when confirming replaces at least one existing skill. */
  willOverwrite?: boolean
  /** Pending GitHub download that hit an existing skill. */
  githubPayload?: { repo: string; path: string }
  label: string
}

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

const DEFAULT_SKILL_BODY = `## When to use this skill

## Instructions

## Notes
`

/**
 * Decode one frontmatter line's scalar value for the edit form.
 * Double-quoted YAML text is JSON-compatible; single-quoted doubles the
 * quote ('' → ') and never escapes; plain scalars stop at a ` #` comment.
 * Keeps `Say "hi"` from growing backslashes on every save round-trip.
 */
const decodeYamlScalar = (raw: string): string => {
  const line = raw.trim()
  if (line.startsWith('"')) {
    const m = line.match(/^"(?:[^"\\]|\\.)*"/)
    if (m) {
      try {
        const parsed: unknown = JSON.parse(m[0])
        if (typeof parsed === 'string') return parsed
      } catch {
        // not JSON-compatible escapes — fall back to the raw quoted text
      }
      return m[0].slice(1, -1)
    }
    return line.slice(1)
  }
  if (line.startsWith("'")) {
    const m = line.match(/^'(?:[^']|'')*'/)
    return m ? m[0].slice(1, -1).replace(/''/g, "'") : line.slice(1)
  }
  if (line.startsWith('#')) return '' // `description: # note` — value is empty
  return line.replace(/\s+#.*$/, '').trim() // plain scalar: ` #` starts a comment
}

/** True for a YAML block-scalar header (`>`, `|-`, `|2+`, `>-2`, …). */
const isYamlBlockHeader = (value: string): boolean => /^[|>][0-9+-]*[ \t]*(#.*)?$/.test(value.trim())

/**
 * The lines after `descIdx` that belong to the description's VALUE — a block
 * scalar (`>`/`|`) or a folded multi-line plain scalar — i.e. everything
 * blank or indented until the next top-level key. Returns [start, end),
 * end exclusive. The edit save must replace this whole range: leaving the
 * continuation lines behind makes YAML fold the OLD description text onto the
 * end of the new one (or fail to parse) — skills review finding 2.
 */
const descValueLineRange = (fmLines: string[], descIdx: number): [number, number] => {
  let end = descIdx + 1
  while (end < fmLines.length && (fmLines[end].trim() === '' || /^[ \t]/.test(fmLines[end]))) end++
  return [descIdx + 1, end]
}

/* ─── MCP Tools tab types ──────────────────────────────── */

/** Sentinel the main process stores for a DPAPI-encrypted value (see mcp-settings.ts). */
const MCP_SECRET_PLACEHOLDER = '__ANYBUFF_KEEP_SECRET__'

type McpServerType = 'stdio' | 'http' | 'sse'

export interface McpServerView {
  id: string
  name: string
  type: McpServerType
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  params?: Record<string, string>
  enabled: boolean
  targetAgents: string[]
  source: 'app' | 'file'
  filePath?: string
  hasSecrets: boolean
}

interface McpServerDraft {
  id?: string
  name: string
  type: McpServerType
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  headers?: Record<string, string>
  params?: Record<string, string>
  enabled: boolean
  targetAgents: string[]
}

interface McpPreset {
  label: string
  description: string
  type: McpServerType
  command?: string
  args?: string[]
  url?: string
  envHint?: { key: string; varName: string; hint: string }[]
  headerHint?: { key: string; varName: string; hint: string }[]
}

/** Quick-fill templates for the Add-MCP form. */
const MCP_PRESETS: McpPreset[] = [
  {
    label: 'Context7 (Docs)',
    description: 'Up-to-date documentation for 4M+ libraries, injected as context.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp']
  },
  {
    label: 'Playwright',
    description: 'Browser automation and end-to-end testing via Playwright.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest']
  },
  {
    label: 'Chrome DevTools',
    description: 'Drive a real Chrome instance (same MCP used by the browser-use agent).',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'chrome-devtools-mcp@latest']
  },
  {
    label: 'Filesystem',
    description: 'Read/write files outside the project (use with care).',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '~/']
  },
  {
    label: 'Fetch',
    description: 'Fetch and convert URLs to markdown for research.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch']
  },
  {
    label: 'Sequential Thinking',
    description: 'Structured multi-step problem solving.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking']
  },
  {
    label: 'GitHub (official)',
    description: 'Issue/PR/repo operations with a personal access token.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'github-mcp-server'],
    envHint: [{ key: 'GITHUB_PERSONAL_ACCESS_TOKEN', varName: '$GITHUB_PERSONAL_ACCESS_TOKEN', hint: 'GitHub PAT (repo + read:org scopes)' }]
  },
  {
    label: 'Exa Search',
    description: 'Web search API for AI agents.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'exa-mcp-server'],
    envHint: [{ key: 'EXA_API_KEY', varName: '$EXA_API_KEY', hint: 'Exa API key' }]
  },
  {
    label: 'Supabase',
    description: 'Query and manage Supabase projects.',
    type: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-server-supabase'],
    envHint: [{ key: 'SUPABASE_ACCESS_TOKEN', varName: '$SUPABASE_ACCESS_TOKEN', hint: 'Supabase access token' }]
  },
  {
    label: 'Custom HTTP (http://)',
    description: 'Remote MCP server over HTTP with optional headers.',
    type: 'http',
    url: 'https://mcp.example.com/mcp'
  }
]

/** Agents offered in the target-agents picker (bundled + local). base-chat is
 *  the Chat-mode root; it can be routed to a model or given MCP tools if the
 *  user wants, but is intentionally NOT in DEFAULT_TARGET_AGENTS below. */
const DEFAULT_AGENT_IDS = ['base2', 'base2-plan', 'base-chat', 'editor', 'researcher-web', 'code-reviewer', 'thinker', 'browser-use', 'file-picker', 'librarian', 'basher']

/** Default agents a new server is exposed to (main conversation agents). */
const DEFAULT_TARGET_AGENTS = ['base2', 'base2-plan']

/** Drop empty-key / empty-value rows before sending a draft over IPC. */
function cleanKv(obj: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!obj) return out
  for (const [k, v] of Object.entries(obj)) {
    if (k.trim() && v !== '') out[k.trim()] = v
  }
  return out
}

/**
 * Serialize a draft to the mcp.json-style server object (name is the key).
 * Used to prefill the raw-JSON editor in the add/edit modal.
 */
function draftToMcpJson(draft: McpServerDraft): Record<string, unknown> {
  const payload: Record<string, unknown> = {}
  if (draft.type === 'stdio') {
    payload.command = draft.command ?? ''
    if (draft.args && draft.args.length > 0) payload.args = draft.args
  } else {
    payload.type = draft.type
    payload.url = draft.url ?? ''
  }
  const env = cleanKv(draft.env)
  if (Object.keys(env).length > 0) payload.env = env
  const headers = cleanKv(draft.headers)
  if (Object.keys(headers).length > 0) payload.headers = headers
  const params = cleanKv(draft.params)
  if (Object.keys(params).length > 0) payload.params = params
  return { [draft.name || 'mcp-server']: payload }
}

export interface LocalAgentItem {
  id: string
  displayName: string
  spawnerPrompt: string
  source?: string
  filePath?: string
  scope?: 'project' | 'parent' | 'home'
}

/** Per-model capability overrides (ADR-27 MC-0.1) — mirrors the host's
 * ProviderConfig.modelCapabilities shape so declarations survive the
 * draft→payload round-trip (the 2026-09 bug dropped them on every save). */
interface ProviderModelCapabilities {
  input?: { image?: boolean; file?: boolean }
  image?: {
    sizes?: string[]
    aspectRatios?: string[]
    resolution?: '1k' | '2k'
    params?: Record<string, string | number | boolean>
    supportsEdit?: boolean
    editMode?: 'openai-multipart' | 'xai-json'
  }
  context?: { windowTokens?: number; outputTokens?: number }
  reasoning?: {
    supported?: boolean
    efforts?: string[]
    defaultEffort?: string
    params?: Record<string, string | number | boolean>
  }
}

interface ProviderDraft {
  id: string
  label: string
  type: ProviderType
  baseURL: string
  apiKeyEnv: string
  models: string[]
  enableThinking?: boolean
  customBody?: string
  modelCapabilities?: Record<string, ProviderModelCapabilities>
}

interface ProviderPreset {
  label: string
  baseURL: string
  type: ProviderType
  apiKeyEnv: string
  description: string
  enableThinking?: boolean
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'OPENAI_API_KEY',
    description: 'GPT-5.5, GPT-5.4, GPT-4.1'
  },
  {
    label: 'OpenCode Go',
    baseURL: 'https://opencode.ai/zen/go/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    description: 'OpenCode Go subscription (GLM, Kimi, Qwen, MiniMax, DeepSeek)'
  },
  {
    label: 'Command Code',
    baseURL: 'https://api.commandcode.ai/provider/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'COMMAND_CODE_API_KEY',
    description: 'Command Code Provider API (DeepSeek, GPT, Kimi, GLM, Qwen)'
  },
  {
    label: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    type: 'anthropic-compatible',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    description: 'Claude Opus 4.5, Sonnet 4.5'
  },
  {
    label: 'Alibaba Cloud (DashScope)',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    description: 'Qwen 2.5, DeepSeek-R1, QwQ (enable_thinking)',
    enableThinking: true
  },
  {
    label: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    description: 'Unified gateway for 100+ models'
  },
  {
    label: 'Google Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    type: 'openai-compatible',
    apiKeyEnv: 'GEMINI_API_KEY',
    description: 'Gemini 3.7 / 2.5 Flash & Pro (OpenAI compat)'
  },
  {
    label: 'Groq',
    baseURL: 'https://api.groq.com/openai/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'GROQ_API_KEY',
    description: 'Ultra-fast Llama & DeepSeek inference'
  },
  {
    label: 'Together AI',
    baseURL: 'https://api.together.xyz/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'TOGETHER_API_KEY',
    description: 'Open-source models cloud API'
  },
  {
    label: 'Mistral AI',
    baseURL: 'https://api.mistral.ai/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'MISTRAL_API_KEY',
    description: 'Mistral Large, Codestral'
  },
  {
    label: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    description: 'DeepSeek V3, DeepSeek R1'
  },
  {
    label: 'Ollama (Local)',
    baseURL: 'http://localhost:11434/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'OLLAMA_API_KEY',
    description: 'Local LLMs via Ollama'
  },
  {
    label: 'LM Studio (Local)',
    baseURL: 'http://localhost:1234/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'LMSTUDIO_API_KEY',
    description: 'Local models running in LM Studio'
  },
  {
    label: 'vLLM (Local)',
    baseURL: 'http://localhost:8000/v1',
    type: 'openai-compatible',
    apiKeyEnv: 'VLLM_API_KEY',
    description: 'High-throughput local vLLM server'
  }
]

interface Props {
  onClose: () => void
  onCreateAgent: () => void
  /** #15: open the standalone /diagnostics panel (closes Settings). */
  onOpenDiagnostics: () => void
  onSaved?: (s: { hasProvider: boolean }) => void
  theme: 'dark' | 'light'
  /** #18 OS 深淺色自動跟隨：'system' follows the OS; dark/light pin it. */
  themeMode?: ThemeMode
  onSelectThemeMode?: (mode: ThemeMode) => void
  colorTheme: ColorTheme
  onSelectColorTheme: (theme: ColorTheme) => void
  /** Gentle notification sounds on run finish / interrupt / user-input pause. */
  notificationSound?: boolean
  onSelectNotificationSound?: (on: boolean) => void
  /** Floating conversation navigation stack + mini map (OmniChat parity). */
  chatNavButtons?: boolean
  onSelectChatNavButtons?: (on: boolean) => void
  initialTab?: SettingsTab
  cwd?: string | null
  /** #17 run guardrails, edited here instead of the composer toolbar. */
  maxAgentSteps?: number
  onSelectMaxAgentSteps?: (steps: number) => void
  costMode?: 'normal' | 'max' | 'lite'
  onSelectCostMode?: (mode: 'normal' | 'max' | 'lite') => void
  /** One-shot backfill over title-less conversations (null = idle/never run). */
  titleBackfill?: {
    running: boolean
    total: number
    done: number
    generated: number
    kept: number
    failed: number
  } | null
  titleBackfillCandidates?: number
  onRunTitleBackfill?: () => void
  onCancelTitleBackfill?: () => void
}

const COLOR_THEMES: { id: ColorTheme; label: string; previewColor: string; description: string }[] = [
  { id: 'default', label: 'Pure Blue', previewColor: '#3b82f6', description: 'Vibrant pure sapphire blue with deep, crisp high-contrast surfaces' },
  { id: 'black', label: 'Obsidian Black', previewColor: '#0a0a0a', description: 'Monochrome pure black and white high-contrast theme' },
  { id: 'vermillion', label: 'Vermillion', previewColor: '#ef4444', description: 'Energetic crimson and scarlet with warm ruby-tinted undertones' },
  { id: 'amber', label: 'Amber', previewColor: '#f59e0b', description: 'Warm amber gold with rich honey and terracotta undertones' },
  { id: 'teal', label: 'Teal', previewColor: '#14b8a6', description: 'Clean modern cyan-teal with high-tech marine undertones' }
]

const GITHUB_URL = 'https://github.com/JasonMMIV/Anybuff'

interface UpdateCheckResult {
  ok: boolean
  updateAvailable?: boolean
  currentVersion?: string
  latestVersion?: string
  url?: string
  error?: string
  /** host-ws shim only: no update repo is configured (pre-first-APK-release
   *  side-load period) — NOT a failed check. Android renders a friendly
   *  "disabled" note for this instead of the failure message. */
  status?: 'disabled'
  /** host-ws shim only: the webview shell cannot download updates itself —
   *  "update available" must surface the release page, not the desktop
   *  background-download flow. Electron IPC results never set this. */
  updateDownloadSupported?: boolean
}

type UpdaterStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'error'

/** Flat shape so electron-updater events can merge functionally without losing context. */
interface UpdaterUiState {
  status: UpdaterStatus
  version: string
  percent: number
  message: string
}

import { getReasoningOptionsForModel } from '../utils/reasoning'

let draftSeq = 0
function newProviderId(): string {
  draftSeq += 1
  return `custom-${Date.now().toString(36)}-${draftSeq}`
}

function defaultCustom(): ProviderDraft {
  return {
    id: newProviderId(),
    label: 'OpenAI Compatible',
    type: 'openai-compatible',
    baseURL: 'http://localhost:11434/v1',
    apiKeyEnv: 'ANYBUFF_API_KEY',
    models: []
  }
}

function urlError(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return 'Base URL is required'
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Base URL must start with http:// or https://'
    // Mirror the SDK schema refine ("http baseURL is only allowed for local
    // providers"): a remote http entry is dropped at engine-config write
    // time, so catch it here — on the Model & Provider page — instead of
    // letting auto-save persist a provider the engine will refuse. IPv6
    // literals keep brackets in URL.hostname; strip them so '[::1]' matches
    // the loopback allowlist exactly like the SDK does.
    if (
      u.protocol === 'http:' &&
      !['localhost', '127.0.0.1', '::1'].includes(u.hostname.replace(/^\[|\]$/g, ''))
    ) {
      return 'http is only allowed for local endpoints (localhost / 127.0.0.1 / ::1)'
    }
    return null
  } catch {
    return 'Invalid URL — expected e.g. https://api.openai.com/v1'
  }
}

/**
 * The Android WebView's native bridge (injected by the Kotlin shell), or null
 * on desktop / browser preview. API keys go to the shell FIRST when present:
 * the Android Keystore is the durable store there (plan §4.0 deviation 3),
 * while the host's in-memory overlay — synced over the saveSettings channel —
 * only serves the running engine process.
 */
function getNativeBridge(): AnyBuffNativeBridge | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { __ANYBUFF_NATIVE__?: AnyBuffNativeBridge }).__ANYBUFF_NATIVE__ ?? null
}

export default function SettingsModal({
  onClose,
  onCreateAgent,
  onOpenDiagnostics,
  onSaved,
  theme,
  themeMode = 'system',
  onSelectThemeMode,
  colorTheme,
  onSelectColorTheme,
  notificationSound = true,
  onSelectNotificationSound,
  chatNavButtons = true,
  onSelectChatNavButtons,
  initialTab,
  cwd: propCwd,
  maxAgentSteps = 0,
  onSelectMaxAgentSteps,
  costMode = 'normal',
  onSelectCostMode,
  titleBackfill = null,
  titleBackfillCandidates = 0,
  onRunTitleBackfill,
  onCancelTitleBackfill
}: Props) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? 'general')
  const [categoryDropdownOpen, setCategoryDropdownOpen] = useState(false)
  const categoryDropdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab)
    }
  }, [initialTab])

  useEffect(() => {
    if (!categoryDropdownOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (categoryDropdownRef.current && !categoryDropdownRef.current.contains(e.target as Node)) {
        setCategoryDropdownOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCategoryDropdownOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [categoryDropdownOpen])
  const [providers, setProviders] = useState<ProviderDraft[]>([])
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null)
  const [fetchedModelsMap, setFetchedModelsMap] = useState<Record<string, string[]>>({})
  const [manualModelInput, setManualModelInput] = useState('')
  const [modelSearchFilter, setModelSearchFilter] = useState('')
  const [showPresetPicker, setShowPresetPicker] = useState(false)
  const [providerHasKey, setProviderHasKey] = useState<Record<string, boolean>>({})
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({})
  const [deleteKeys, setDeleteKeys] = useState<string[]>([])
  const [activeModel, setActiveModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('default'); const [reasoningLadders, setReasoningLadders] = useState<Record<string, string[]>>({})
  const [approvalMode, setApprovalMode] = useState<'balanced' | 'strict' | 'allow-all'>('balanced')
  const [titleGenerationEnabled, setTitleGenerationEnabled] = useState(true)
  /** Empty = same as the conversation's own model. */
  const [titleModel, setTitleModel] = useState('')
  const [imageModel, setImageModel] = useState('')
  const [imageMaxPerRun, setImageMaxPerRun] = useState(4)
  const [imageDirty, setImageDirty] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const imageModelOptions = useMemo(() => {
    // Verified OpenAI/xAI (or user-declared) profiles first; other gateways are
    // valid but listed after them and tagged unverified.
    const verified: { value: string; label: string }[] = []
    const unverified: { value: string; label: string }[] = []
    for (const provider of providers) {
      for (const model of provider.models ?? []) {
        // This picker is for image GENERATION, not vision input. Never list
        // chat/embedding models just because they accept image input; a
        // custom image model opts in via modelCapabilities.image.
        if (!isImageModelCandidate(provider, model)) continue
        const declared = Boolean(provider.modelCapabilities?.[model]?.image)
        const verifiedProfile =
          imageProfileHintForBaseURL(provider.baseURL) !== 'other' || declared
        const entry = {
          value: `${provider.id}/${model}`,
          label: `${provider.label} — ${model}${verifiedProfile ? '' : ' (unverified)'}`,
        }
        if (verifiedProfile) verified.push(entry)
        else unverified.push(entry)
      }
    }
    const options = [{ value: '', label: 'None' }, ...verified, ...unverified]
    // Preserve a persisted route that no longer matches the filtered list so
    // the user can see what is saved and deliberately choose None or another
    // image model. Saving an unrelated setting never clears it.
    if (imageModel && !options.some((option) => option.value === imageModel)) {
      options.push({ value: imageModel, label: `${imageModel} (unavailable)` })
    }
    return options
  }, [providers, imageModel])
  // Model ids can contain `/` (OpenRouter: `google/gemini-...-image`), so
  // split only on the first separator after the provider id.
  const { providerId: imageModelProviderId, modelId: imageModelId } =
    parseImageModelRoute(imageModel)
  const imageModelProvider = providers.find((p) => p.id === imageModelProviderId)
  const imageModelAvailable = Boolean(
    imageModelProvider &&
      imageModelId &&
      (imageModelProvider.models ?? []).includes(imageModelId) &&
      isImageModelCandidate(imageModelProvider, imageModelId),
  )
  const titleModelOptions = useMemo(() => {
    const options = [{ value: '', label: 'Same as conversation' }]
    for (const provider of providers) {
      for (const model of provider.models ?? []) {
        // ADR-43: titles are generated by a chat model; image-generation
        // models are a separate role and never listed here.
        if (!isChatModelCandidate(provider, model)) continue
        options.push({ value: `${provider.id}/${model}`, label: `${provider.label} — ${model}` })
      }
    }
    // Preserve a persisted route whose model was removed from the provider
    // list; saving it again would silently reset the choice.
    if (titleModel && !options.some((option) => option.value === titleModel)) {
      options.push({ value: titleModel, label: titleModel })
    }
    return options
  }, [providers, titleModel])
  /** ADR-43: agent routes are main/chat models too — image-generation models
   *  belong to the Image Model picker, never to the routing menus. */
  const chatModelOptions = useMemo(() => chatModelOptionList(providers), [providers])
  const [agentRouting, setAgentRouting] = useState<Record<string, { model: string; reasoningEffort: string }>>({})
  const [allAgentIds, setAllAgentIds] = useState<string[]>([])
  const [routeDraftAgent, setRouteDraftAgent] = useState('')
  const [routeDraftModel, setRouteDraftModel] = useState('')
  const [cwd, setCwd] = useState('')
  const activeCwd = propCwd !== undefined ? (propCwd || '') : cwd
  const [localAgents, setLocalAgents] = useState<LocalAgentItem[]>([])
  const [localAgentErrors, setLocalAgentErrors] = useState<{ agentId: string; message: string }[]>([])
  const [loadingAgents, setLoadingAgents] = useState(false)
  const [editingAgent, setEditingAgent] = useState<{ id: string; displayName: string; filePath: string; content: string } | null>(null)
  const [savingAgentCode, setSavingAgentCode] = useState(false)
  const [agentEditError, setAgentEditError] = useState<string | null>(null)
  const [deletingAgent, setDeletingAgent] = useState<{ id: string; displayName: string; filePath: string } | null>(null)
  const [deletingInProgress, setDeletingInProgress] = useState(false)
  const [agentActionNotice, setAgentActionNotice] = useState<string | null>(null)

  const handleCreateAgentClick = () => {
    if (!activeCwd) {
      setAgentEditError('Please open a project folder before creating a custom agent.')
      return
    }
    setAgentEditError(null)
    onCreateAgent()
  }
  // Web Search settings tab
  const [webSearchProvider, setWebSearchProvider] = useState<WebSearchProviderId>('firecrawl')
  const activeSearchProvider =
    WEB_SEARCH_PROVIDERS.find((p) => p.id === webSearchProvider) ?? WEB_SEARCH_PROVIDERS[0]!
  const [webSearchHasKey, setWebSearchHasKey] = useState<Record<string, boolean>>({})
  const [searchApiKeys, setSearchApiKeys] = useState<Record<string, string>>({})
  const [deleteSearchKeys, setDeleteSearchKeys] = useState<WebSearchProviderId[]>([])
  // Skills settings tab (skills plan D5)
  /** Home-dir global-skills scan toggle (default ON — D2). Echoed in saveState. */
  const [globalSkillsEnabled, setGlobalSkillsEnabled] = useState(true)
  /** DERIVED host scope (D6): false on Desktop (shared dir → read-only list,
   *  "Show in file explorer" only), true on Android (managed dir → Edit/Delete). */
  const [globalSkillsEditable, setGlobalSkillsEditable] = useState(false)
  const [globalSkills, setGlobalSkills] = useState<GlobalSkillView[]>([])
  const [loadingSkills, setLoadingSkills] = useState(false)
  /** Non-null when the last list load FAILED — shown instead of the "no
   *  skills" empty state (a transport error is not an empty folder). */
  const [skillsError, setSkillsError] = useState<string | null>(null)
  const [skillNotice, setSkillNotice] = useState<{ text: string; ok: boolean } | null>(null)
  // New-skill form
  const [showSkillForm, setShowSkillForm] = useState(false)
  const [skillDraft, setSkillDraft] = useState({ name: '', description: '', body: DEFAULT_SKILL_BODY })
  const [skillFormError, setSkillFormError] = useState<string | null>(null)
  const [skillSaving, setSkillSaving] = useState(false)
  // Exists-confirm flow (installSkill returns { exists: true })
  const [skillOverwrite, setSkillOverwrite] = useState<SkillOverwriteRequest | null>(null)
  const [skillOverwriteBusy, setSkillOverwriteBusy] = useState(false)
  // Edit modal (managed scope only)
  const [editingSkill, setEditingSkill] = useState<GlobalSkillView | null>(null)
  const [editDescription, setEditDescription] = useState('')
  const [editBody, setEditBody] = useState('')
  const [editError, setEditError] = useState<string | null>(null)
  const [editSaving, setEditSaving] = useState(false)
  // Delete confirm (managed scope only)
  const [deletingSkill, setDeletingSkill] = useState<GlobalSkillView | null>(null)
  const [skillDeleting, setSkillDeleting] = useState(false)
  const [importingSkills, setImportingSkills] = useState(false)
  // GitHub download (skills plan P1)
  const [githubRepoInput, setGithubRepoInput] = useState('')
  const [githubSkills, setGithubSkills] = useState<GithubSkillCandidate[]>([])
  /** A scan has completed at least once (distinguishes "no candidates" from "not scanned"). */
  const [githubScanned, setGithubScanned] = useState(false)
  const [githubScanLoading, setGithubScanLoading] = useState(false)
  const [githubScanError, setGithubScanError] = useState<string | null>(null)
  /** Quota/truncation warnings from the last scan or download (P1 D3). */
  const [githubWarning, setGithubWarning] = useState<string | null>(null)
  /** Folder path currently downloading (disables the other Download buttons). */
  const [githubDownloading, setGithubDownloading] = useState<string | null>(null)
  /** Repo string the candidate list came from — downloads always pair with it,
   *  so editing the input after a scan can't mismatch paths and repo. */
  const [githubScannedRepo, setGithubScannedRepo] = useState('')
  // MCP Tools settings tab
  const [mcpServers, setMcpServers] = useState<McpServerView[]>([])
  const [loadingMcp, setLoadingMcp] = useState(false)
  const [mcpNotice, setMcpNotice] = useState<{ id: string; text: string; ok: boolean } | null>(null)
  const [editingMcp, setEditingMcp] = useState<McpServerView | null>(null)
  const [showMcpForm, setShowMcpForm] = useState(false)
  const [showMcpPresetPicker, setShowMcpPresetPicker] = useState(false)
  // Paste/edit raw JSON (mcp.json format) to add a server
  const [showMcpJsonModal, setShowMcpJsonModal] = useState(false)
  const [mcpJsonText, setMcpJsonText] = useState('')
  // Edit mode for the add/edit modal: 'form' (fields) or 'json' (raw textarea)
  const [mcpEditMode, setMcpEditMode] = useState<'form' | 'json'>('form')
  const [mcpJsonDraftText, setMcpJsonDraftText] = useState('')
  const [mcpDraft, setMcpDraft] = useState<McpServerDraft | null>(null)
  const [mcpFormError, setMcpFormError] = useState<string | null>(null)
  const [mcpSaving, setMcpSaving] = useState(false)
  const [mcpTesting, setMcpTesting] = useState(false)
  const [mcpTestResult, setMcpTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [deleteMcpConfirm, setDeleteMcpConfirm] = useState<McpServerView | null>(null)
  const [mcpDeleteInProgress, setMcpDeleteInProgress] = useState(false)
  // Agent options for the target-agents picker (bundled + custom)
  const [mcpAgentOptions, setMcpAgentOptions] = useState<string[]>(DEFAULT_AGENT_IDS)
  const [error, setError] = useState<string | null>(null)
  const [fetchingId, setFetchingId] = useState<string | null>(null)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testMsg, setTestMsg] = useState<{ id: string; text: string; ok: boolean } | null>(null)
  const [isLoaded, setIsLoaded] = useState(false)
  /** Engine-config health from the host (dropped provider entries / whole-file
   *  rejection) — surfaced on the Providers tab so a degraded write is never
   *  console-only (2026-09-15 frozen-anybuff.json incident). */
  const [configHealth, setConfigHealth] = useState<{ dropped?: string[]; rejection?: string } | null>(null)
  const [appVersion, setAppVersion] = useState('')
  // electron-updater lifecycle (#3 自動更新)；dev/unpackaged 走舊的 GitHub API 比對。
  const [updater, setUpdater] = useState<UpdaterUiState>({ status: 'idle', version: '', percent: 0, message: '' })
  const [updateCheckDisabled, setUpdateCheckDisabled] = useState(false)
  const [pendingUpdate, setPendingUpdate] = useState<{ latestVersion: string; url: string } | null>(null)

  // App version for the About tab
  useEffect(() => {
    if (typeof window.AnyBuff === 'undefined') return
    void (async () => {
      try {
        const res = (await window.AnyBuff.getAppVersion()) as { version?: string }
        if (res?.version) setAppVersion(res.version)
      } catch {
        // non-critical — leave the version blank rather than blocking Settings
      }
    })()
  }, [])

  // Live updater events (packaged builds): availability, download progress,
  // ready-to-install and errors arrive asynchronously from the main process.
  useEffect(() => {
    if (typeof window.AnyBuff === 'undefined' || !window.AnyBuff.onUpdateEvent) return
    return window.AnyBuff.onUpdateEvent((event) => {
      switch (event.type) {
        case 'checking-for-update':
          setUpdater((prev) => ({ ...prev, status: 'checking', message: '' }))
          break
        case 'update-available':
          setUpdater((prev) => ({ ...prev, status: 'available', version: event.version || prev.version }))
          break
        case 'update-not-available':
          setUpdater((prev) => ({ ...prev, status: 'up-to-date' }))
          break
        case 'download-progress':
          setUpdater((prev) => ({ ...prev, status: 'downloading', percent: typeof event.percent === 'number' ? event.percent : prev.percent }))
          break
        case 'update-downloaded':
          setUpdater((prev) => ({ ...prev, status: 'downloaded', percent: 100 }))
          break
        case 'update-error':
          setUpdater((prev) => ({ ...prev, status: 'error', message: event.message ?? 'Update failed.' }))
          break
      }
    })
  }, [])

  // Load initial settings
  useEffect(() => {
    if (typeof window.AnyBuff === 'undefined') {
      // Browser preview mode
      const previewProvider = { ...defaultCustom(), label: 'OpenAI API', baseURL: 'https://api.openai.com/v1', models: ['gpt-5.5', 'gpt-5.4-mini'] }
      setProviders([previewProvider])
      setActiveModel(`${previewProvider.id}/gpt-5.5`)
      setAgentRouting({
        editor: { model: `${previewProvider.id}/gpt-5.5`, reasoningEffort: 'default' },
        'file-picker': { model: `${previewProvider.id}/gpt-5.4-mini`, reasoningEffort: 'low' }
      })
      setAllAgentIds(['base2', 'code-reviewer', 'editor', 'file-picker', 'planner', 'researcher-web', 'thinker'])
      setLocalAgents([
        { id: 'doc-writer', displayName: 'Doc Writer', spawnerPrompt: 'Writes documentation', scope: 'project', filePath: 'C:/project/.agents/doc-writer.ts' },
        { id: 'qa-agent', displayName: 'QA Agent', spawnerPrompt: 'Runs acceptance checks', scope: 'home', filePath: '~/.agents/qa-agent.ts' }
      ])
      setWebSearchProvider('firecrawl')
      setMcpServers([
        {
          id: 'mcp-demo-context7',
          name: 'context7',
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          enabled: true,
          targetAgents: ['base2', 'base2-plan'],
          source: 'app',
          hasSecrets: false
        },
        {
          id: 'file:demo',
          name: 'github',
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'github-mcp-server'],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: '$GITHUB_PERSONAL_ACCESS_TOKEN' },
          enabled: true,
          targetAgents: ['base2'],
          source: 'file',
          filePath: 'C:/project/.agents/mcp.json',
          hasSecrets: false
        }
      ])
      setMcpAgentOptions((prev) => [...new Set([...prev, ...['base2', 'code-reviewer', 'editor', 'file-picker', 'planner', 'researcher-web', 'thinker']])])
      setIsLoaded(true)
      return
    }
    void (async () => {
      const state = (await window.AnyBuff.getState()) as {
        settings?: {
          providers?: ProviderDraft[]
          activeModel?: string
          reasoningEffort?: string; reasoningLadders?: Record<string, string[]>
          approvalMode?: 'balanced' | 'strict' | 'allow-all'
          providerHasKey?: Record<string, boolean>
          agentRouting?: Record<string, { model: string; reasoningEffort?: string; reasoningLadders?: Record<string, string[]> }>
          webSearchProvider?: WebSearchProviderId
          webSearchHasKey?: Record<string, boolean>
          globalSkillsEnabled?: boolean
          globalSkillsEditable?: boolean
          titleGenerationEnabled?: boolean
          titleModel?: string
          imageModel?: string
          imageMaxPerRun?: number
        }
        agentIds?: string[]
      }
      const s = state.settings
      if (s?.providers && s.providers.length > 0) {
        const loaded = s.providers.map((p) => ({ ...p, models: [...(p.models ?? [])] }))
        setProviders(loaded)
      }
      setActiveModel(s?.activeModel ?? '')
      if (s?.reasoningEffort) setReasoningEffort(s.reasoningEffort); if (s?.reasoningLadders) setReasoningLadders(s.reasoningLadders)
      if (s?.approvalMode) setApprovalMode(s.approvalMode)
      setProviderHasKey(s?.providerHasKey ?? {})
      setConfigHealth((state as { configHealth?: { dropped?: string[]; rejection?: string } }).configHealth ?? null)
      setAgentRouting(
        Object.fromEntries(
          Object.entries(s?.agentRouting ?? {}).map(([id, r]) => [id, { model: r.model, reasoningEffort: r.reasoningEffort ?? 'default' }])
        )
      )
      setWebSearchProvider(s?.webSearchProvider ?? 'firecrawl')
      setWebSearchHasKey(s?.webSearchHasKey ?? {})
      setGlobalSkillsEnabled(s?.globalSkillsEnabled ?? true)
      setGlobalSkillsEditable(s?.globalSkillsEditable ?? false)
      setTitleGenerationEnabled(s?.titleGenerationEnabled ?? true)
      setTitleModel(s?.titleModel ?? '')
      setImageModel(s?.imageModel ?? '')
      setImageMaxPerRun(s?.imageMaxPerRun ?? 4)
      setImageDirty(false)
      setImageError(null)
      setAllAgentIds(state.agentIds ?? [])
      setCwd((state as { cwd?: string }).cwd ?? '')
      if ((state as { cwd?: string }).cwd) {
        void refreshMcpServers((state as { cwd?: string }).cwd ?? null)
        const res = (await window.AnyBuff.listLocalAgents((state as { cwd?: string }).cwd as string)) as {
          agents: LocalAgentItem[]
          validationErrors: { agentId: string; message: string }[]
        }
        setLocalAgents(res.agents ?? [])
        setLocalAgentErrors((res.validationErrors ?? []).map((e) => ({ agentId: e.agentId, message: e.message })))
        const localIds = (res.agents ?? []).map((a) => a.id)
        setAllAgentIds((prev) => [...new Set([...prev, ...localIds])])
        setMcpAgentOptions((prev) => [...new Set([...prev, ...localIds])])
      }
      setIsLoaded(true)
    })()
  }, [])

  // Auto-save logic
  const saveState = useCallback(async () => {
    if (!isLoaded || providers.length === 0) return

    for (const p of providers) {
      const ue = urlError(p.baseURL)
      if (ue) {
        // A blocked save must be visible. One offending provider pauses the
        // whole auto-save (the payload is all-or-nothing), so name it here —
        // the provider's own detail view shows the field error, but the list
        // view would otherwise see the pause with no reason (the same
        // silent-no-op class as the 2026-09-15 frozen-anybuff.json incident).
        setError(`Settings not saved — "${p.label || p.id}" has an invalid Base URL: ${ue}`)
        return
      }
    }

    let finalModel = activeModel
    const modelValid = providers.some(
      (p) =>
        finalModel.startsWith(`${p.id}/`) &&
        p.models.some((m) => `${p.id}/${m}` === finalModel && isChatModelCandidate(p, m))
    )
    if (!modelValid) {
      // ADR-43: image-generation models can never be the main model — repair
      // a stale pick to the first configured chat model instead.
      for (const provider of providers) {
        const first = provider.models.find((m) => isChatModelCandidate(provider, m))
        if (first) {
          finalModel = `${provider.id}/${first}`
          break
        }
      }
    }

    if (typeof window.AnyBuff === 'undefined') {
      onSaved?.({ hasProvider: true })
      return
    }

    try {
      const usedEnv = new Set<string>()
      const normalizedProviders = providers.map((p) => {
        let env = p.apiKeyEnv || 'ANYBUFF_API_KEY'
        let i = 1
        while (usedEnv.has(env)) env = `ANYBUFF_API_KEY_${++i}`
        usedEnv.add(env)
        return { ...p, apiKeyEnv: env }
      })

      // ── Keys: durable store first, then the host channel ──────────────
      // Android (native bridge present): the Android Keystore is the only
      // durable store — hand each freshly-typed key to the shell FIRST
      // (native.saveKey), then relay it over the channel so the host's
      // in-memory keyPersistence overlay picks it up for the running engine
      // process. Desktop has no native bridge: keys travel the channel once
      // and are DPAPI-encrypted by the host (ADR-11). A refused Keystore
      // write is reported, never silently dropped (2026-09-08 device round
      // 10: keys vanished without a trace before this).
      const native = getNativeBridge()
      const nativeSaveKey = native?.saveKey
      const nativeDeleteKey = native?.deleteKey
      const channelApiKeys: Record<string, string> = {}
      const keyErrors: string[] = []
      for (const [id, key] of Object.entries(apiKeys)) {
        if (!key.trim()) continue
        if (nativeSaveKey) {
          const ok = await nativeSaveKey(id, key.trim())
          if (!ok) {
            keyErrors.push('Could not store the API key in the device keychain (Keystore write failed).')
            continue
          }
        }
        channelApiKeys[id] = key.trim()
      }
      for (const id of deleteKeys) {
        if (nativeDeleteKey && !(await nativeDeleteKey(id))) {
          keyErrors.push(`Could not remove the stored key for "${id}" from the device keychain.`)
        }
      }
      // Web-search keys share the same keychain under the host's vault-key
      // convention (search-<providerId>, ADR-17).
      const channelSearchKeys: Partial<Record<WebSearchProviderId, string>> = {}
      for (const [provider, v] of Object.entries(searchApiKeys)) {
        if (!v.trim() || !isWebSearchProviderId(provider)) continue
        if (nativeSaveKey) {
          const ok = await nativeSaveKey(`search-${provider}`, v.trim())
          if (!ok) {
            keyErrors.push(`Could not store the ${provider} key in the device keychain.`)
            continue
          }
        }
        channelSearchKeys[provider as WebSearchProviderId] = v.trim()
      }
      for (const provider of deleteSearchKeys) {
        if (!isWebSearchProviderId(provider)) continue
        if (nativeDeleteKey && !(await nativeDeleteKey(`search-${provider}`))) {
          keyErrors.push(`Could not remove the ${provider} key from the device keychain.`)
        }
      }

      const result = (await window.AnyBuff.saveSettings({
        providers: normalizedProviders.map((p) => ({
          id: p.id,
          label: p.label,
          type: p.type,
          baseURL: p.baseURL.trim(),
          apiKeyEnv: p.apiKeyEnv || 'ANYBUFF_API_KEY',
          models: p.models,
          enableThinking: p.enableThinking,
          customBody: p.customBody,
          // ADR-27 MC-0.1: carry declarations through — dropping this field
          // here erased every hand-written capability on each Settings save.
          modelCapabilities: p.modelCapabilities
        })),
        activeModel: finalModel,
        reasoningEffort,
        approvalMode,
        apiKeys: channelApiKeys,
        deleteKeys,
        agentRouting: Object.fromEntries(Object.entries(agentRouting).filter(([, r]) => r.model.trim())),
        webSearchProvider,
        // Skills plan R3: must be echoed on EVERY save or the toggle silently
        // resets to the default (MC-0 save-payload race lesson).
        globalSkillsEnabled,
        titleGenerationEnabled,
        titleModel: titleModel.trim() ? titleModel : null,
        ...(imageDirty
          ? {
              imageModel: imageModel.trim() ? imageModel : null,
              imageMaxPerRun,
            }
          : {}),
        searchApiKeys: channelSearchKeys,
        deleteSearchKeys
      })) as {
        ok?: boolean
        keyErrors?: string[]
        imageError?: string
        configHealth?: { dropped?: string[]; rejection?: string }
        settings?: {
          hasProvider?: boolean
          providerHasKey?: Record<string, boolean>
          webSearchHasKey?: Record<string, boolean>
        }
        error?: string
      }

      if (!result.ok) {
        // A failed save must never be silent — round 10's "keys don't save"
        // bug was invisible because only the happy path was handled.
        setError(`Save failed: ${result.error ?? 'unknown error'}`)
        return
      }
      const allKeyErrors = [...(result.keyErrors ?? []), ...keyErrors]
      setError(allKeyErrors.length > 0 ? `Saved, but some keys failed: ${allKeyErrors.join(' ')}` : null)
      setImageError(result.imageError ?? null)
      if (!result.imageError) setImageDirty(false)
      // Refresh the engine-config health banner from the save round-trip so a
      // dropped provider entry or a rejected write shows up immediately.
      setConfigHealth(result.configHealth ?? null)
      // Reflect key presence immediately from the host round-trip — covers
      // both the native Keystore path and the desktop DPAPI path, saves and
      // deletes alike (drives the "Key Set" badges and placeholders).
      if (result.settings?.providerHasKey) setProviderHasKey(result.settings.providerHasKey)
      if (result.settings?.webSearchHasKey) setWebSearchHasKey(result.settings.webSearchHasKey)
      onSaved?.({ hasProvider: Boolean(result.settings?.hasProvider) })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('Settings auto-save failed:', err)
      setError(`Save failed: ${message}`)
    }
  }, [isLoaded, providers, activeModel, reasoningEffort, approvalMode, apiKeys, deleteKeys, agentRouting, webSearchProvider, globalSkillsEnabled, titleGenerationEnabled, titleModel, imageModel, imageMaxPerRun, imageDirty, searchApiKeys, deleteSearchKeys, onSaved])

  const isInitialMount = useRef(true)
  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false
      return
    }
    if (!isLoaded) return

    const timer = setTimeout(() => {
      void saveState()
    }, 400)
    return () => clearTimeout(timer)
  }, [saveState, isLoaded])

  const refreshLocalAgents = async () => {
    if (typeof window.AnyBuff === 'undefined') {
      setLocalAgents([
        { id: 'doc-writer', displayName: 'Doc Writer', spawnerPrompt: 'Writes documentation', scope: 'project', filePath: 'C:/project/.agents/doc-writer.ts' },
        { id: 'qa-agent', displayName: 'QA Agent', spawnerPrompt: 'Runs acceptance checks', scope: 'home', filePath: '~/.agents/qa-agent.ts' }
      ])
      return
    }
    if (!cwd) return
    setLoadingAgents(true)
    try {
      const res = (await window.AnyBuff.listLocalAgents(cwd)) as {
        agents: LocalAgentItem[]
        validationErrors: { agentId: string; message: string }[]
      }
      setLocalAgents(res.agents ?? [])
      setLocalAgentErrors((res.validationErrors ?? []).map((e) => ({ agentId: e.agentId, message: e.message })))
    } finally {
      setLoadingAgents(false)
    }
  }

  /* ─── Skills tab handlers (skills plan D5) ─────────────────────────── */

  const refreshGlobalSkills = async () => {
    if (typeof window.AnyBuff === 'undefined') {
      setGlobalSkills([])
      return
    }
    setLoadingSkills(true)
    setSkillsError(null)
    try {
      const res = (await window.AnyBuff.listGlobalSkills()) as
        | GlobalSkillView[]
        | { ok?: boolean; error?: string }
      if (Array.isArray(res)) {
        setGlobalSkills(res)
      } else {
        // Transport/handler failure — report it rather than claiming the
        // folder is empty (skills review: minor finding 4).
        setGlobalSkills([])
        setSkillsError(
          res && typeof res === 'object' && typeof res.error === 'string' && res.error
            ? res.error
            : 'Could not load global skills.',
        )
      }
    } catch (err) {
      setGlobalSkills([])
      setSkillsError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingSkills(false)
    }
  }

  // Load the list when the tab first opens (works with no project open).
  const skillsLoadedOnce = useRef(false)
  useEffect(() => {
    if (activeTab !== 'skills') return
    if (skillsLoadedOnce.current) return
    skillsLoadedOnce.current = true
    void refreshGlobalSkills()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab])

  const openSkillForm = () => {
    setSkillDraft({ name: '', description: '', body: DEFAULT_SKILL_BODY })
    setSkillFormError(null)
    setShowSkillForm(true)
  }

  /** createSkill → { ok } | { exists: true } → confirm-overwrite flow. */
  const submitNewSkill = async (confirm?: boolean) => {
    if (typeof window.AnyBuff === 'undefined') {
      setSkillFormError('Skill installation is unavailable in browser preview.')
      return
    }
    const name = skillDraft.name.trim()
    if (!SKILL_NAME_RE.test(name)) {
      setSkillFormError('Use 1-64 lowercase letters, digits, and single hyphens (no leading/trailing hyphen).')
      return
    }
    if (!skillDraft.description.trim()) {
      setSkillFormError('A short description is required — the model picks skills by it.')
      return
    }
    setSkillFormError(null)
    setSkillSaving(true)
    try {
      const res = (await window.AnyBuff.createSkill({
        name,
        description: skillDraft.description,
        body: skillDraft.body,
        confirm
      })) as { ok?: boolean; exists?: boolean; error?: string; path?: string }
      if (res.ok) {
        setShowSkillForm(false)
        setSkillNotice({ text: `Installed "${name}" → ${res.path ?? ''}`, ok: true })
        await refreshGlobalSkills()
        return
      }
      if (res.exists && !confirm) {
        setSkillOverwrite({
          kind: 'create',
          createPayload: { name, description: skillDraft.description, body: skillDraft.body },
          label: name
        })
        return
      }
      setSkillFormError(res.error ?? 'Could not install the skill.')
    } catch (err) {
      setSkillFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setSkillSaving(false)
    }
  }

  /**
   * Import picked markdown files — bad files report individually, never block
   * good ones. Called with no args to run the picker; called with requests to
   * run the ones the user just consented to (folder preview / overwrite).
   */
  const importSkillFiles = async (requests?: ImportRequest[]) => {
    if (typeof window.AnyBuff === 'undefined') return
    setImportingSkills(true)
    setSkillNotice(null)
    try {
      let reqs = requests
      if (!reqs) {
        const picked = (await window.AnyBuff.selectFiles()) as string[]
        const paths = Array.isArray(picked) ? picked : []
        if (paths.length === 0) return
        reqs = paths.map((sourcePath) => ({ sourcePath }))
      }
      const installed: string[] = []
      const failed: { file: string; error: string }[] = []
      // Skipped attachments (links) are reported, never hidden: a
      // partially-installed skill must not read as a clean install.
      const skipped: string[] = []
      const consent: ImportRequest[] = []
      const folders: FolderImportPreview[] = []
      const singleFileExists: { path: string; name?: string }[] = []
      let willOverwrite = false
      for (const req of reqs) {
        const res = (await window.AnyBuff.importSkillFile({
          sourcePath: req.sourcePath,
          confirm: Boolean(req.confirm),
          confirmFolder: Boolean(req.confirmFolder),
        })) as {
          ok?: boolean
          folderConfirm?: boolean
          exists?: boolean
          name?: string
          error?: string
          files?: string[]
          fileCount?: number
          warning?: string
        }
        if (res.ok && res.name) {
          // "name (12 files)" — folder-aware imports bring references/scripts
          // along, and the count is how the user confirms that happened.
          installed.push(
            typeof res.fileCount === 'number' && res.fileCount > 1
              ? `${res.name} (${res.fileCount} files)`
              : res.name,
          )
          if (res.warning) skipped.push(`${res.name}: ${res.warning}`)
        } else if (res.folderConfirm && res.name && res.files) {
          // Folder-shaped pick: the host returned its install plan and wrote
          // NOTHING. Ask first — a SKILL.md sitting in an ordinary folder would
          // otherwise sweep that whole folder into a skill unasked.
          folders.push({
            name: res.name,
            files: res.files,
            fileCount: res.fileCount ?? res.files.length,
            ...(res.warning ? { warning: res.warning } : {}),
            exists: Boolean(res.exists),
          })
          // One dialog covers both consent questions: install the folder, and
          // (when it says so) replace the skill of the same name.
          consent.push({
            sourcePath: req.sourcePath,
            confirm: Boolean(res.exists),
            confirmFolder: true,
          })
          if (res.exists) willOverwrite = true
        } else if (res.exists && !req.confirm && !req.confirmFolder) {
          singleFileExists.push({ path: req.sourcePath, name: res.name })
          consent.push({ sourcePath: req.sourcePath, confirm: true })
          willOverwrite = true
        } else {
          failed.push({
            file: req.sourcePath.split(/[\\/]/).pop() ?? req.sourcePath,
            error: res.error ?? 'unknown error',
          })
        }
      }
      if (consent.length > 0) {
        setSkillOverwrite({
          kind: 'import',
          importRequests: consent,
          ...(folders.length > 0 ? { folders } : {}),
          willOverwrite,
          // Prefer the frontmatter name the host echoes back — it names the
          // skill that will actually be replaced.
          label:
            folders.length === 1
              ? `"${folders[0].name}"`
              : folders.length > 1
                ? `${folders.length} skill folders`
                : singleFileExists.length === 1 && singleFileExists[0].name
                  ? `"${singleFileExists[0].name}"`
                  : `${singleFileExists.length} existing skill(s)`,
        })
      }
      if (installed.length > 0) await refreshGlobalSkills()
      if (installed.length > 0 || failed.length > 0 || skipped.length > 0) {
        const parts: string[] = []
        if (installed.length > 0) parts.push(`Installed: ${installed.join(', ')}.`)
        for (const f of failed) parts.push(`${f.file}: ${f.error}`)
        for (const s of skipped) parts.push(`${s}.`)
        setSkillNotice({ text: parts.join(' '), ok: failed.length === 0 })
      }
    } catch (err) {
      setSkillNotice({ text: err instanceof Error ? err.message : String(err), ok: false })
    } finally {
      setImportingSkills(false)
    }
  }

  /** Edit modal save — host re-validates frontmatter; name stays locked. */
  const saveSkillEdit = async () => {
    if (!editingSkill) return
    setEditError(null)
    setEditSaving(true)
    try {
      // Rebuild the document: keep the original frontmatter block, swap only
      // the description line and the body (name is locked to the folder name).
      const content = (await window.AnyBuff.readSkillFile(editingSkill.path)) as {
        ok?: boolean
        content?: string
      }
      if (!content.ok || typeof content.content !== 'string') {
        setEditError('Could not read the skill file.')
        return
      }
      const fm = content.content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
      if (!fm) {
        setEditError('The file has no frontmatter block — edit it in a text editor instead.')
        return
      }
      const desc = editDescription.trim()
      if (!desc) {
        setEditError('A short description is required — the model picks skills by it.')
        return
      }
      // Re-emit description safely: JSON string is valid YAML when the text
      // carries colons/#; plain otherwise (mirrors host buildSkillDocument).
      const plainSafe = /^[A-Za-z0-9][\w\s.,()'"!/?-]*$/.test(desc) && !desc.includes(': ')
      const fmLines = fm[1].split(/\r?\n/)
      const descIdx = fmLines.findIndex((l) => /^description:/.test(l))
      const descLine = `description: ${plainSafe ? desc : JSON.stringify(desc)}`
      if (descIdx >= 0) {
        // Replace the description line AND its value continuation (block
        // scalar `>-`/`|` or folded plain lines) in one splice: leaving the
        // continuation lines behind makes YAML fold the OLD text onto the end
        // of the new description — or fail to parse — on the host's re-read.
        const [, cEnd] = descValueLineRange(fmLines, descIdx)
        fmLines.splice(descIdx, cEnd - descIdx, descLine)
      } else {
        fmLines.push(descLine)
      }
      const rebuilt = `---\n${fmLines.join('\n')}\n---\n\n${editBody.trim()}\n`
      const res = (await window.AnyBuff.saveSkillFile({ path: editingSkill.path, content: rebuilt })) as {
        ok?: boolean
        error?: string
      }
      if (!res.ok) {
        setEditError(res.error ?? 'Could not save the skill.')
        return
      }
      setEditingSkill(null)
      setSkillNotice({ text: `Saved "${editingSkill.name}".`, ok: true })
      await refreshGlobalSkills()
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err))
    } finally {
      setEditSaving(false)
    }
  }

  const startEditSkill = async (skill: GlobalSkillView) => {
    setEditError(null)
    // Clear BEFORE the read: a failed read must never leave the PREVIOUS
    // skill's description/body in the modal — a later Save would write those
    // stale values over THIS file (skills review: low finding 3).
    setEditDescription('')
    setEditBody('')
    setEditingSkill(skill)
    try {
      const res = (await window.AnyBuff.readSkillFile(skill.path)) as { ok?: boolean; content?: string }
      if (!res.ok || typeof res.content !== 'string') {
        setEditError('Could not read the skill file.')
        return
      }
      const fm = res.content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
      if (fm) {
        const fmLines = fm[1].split(/\r?\n/)
        const descIdx = fmLines.findIndex((l) => /^description:/.test(l))
        if (descIdx >= 0) {
          const rawValue = fmLines[descIdx].replace(/^description:[ \t]?/, '')
          const [, cEnd] = descValueLineRange(fmLines, descIdx)
          const continuation = fmLines.slice(descIdx + 1, cEnd).filter((l) => l.trim() !== '')
          if (isYamlBlockHeader(rawValue)) {
            // Block scalar (`>-`, `|`): show its folded text — the <input> is
            // single-line, and the save writes it back as a plain scalar with
            // the continuation lines removed (see saveSkillEdit).
            setEditDescription(continuation.map((l) => l.trim()).join(' '))
          } else if (continuation.length > 0) {
            // Multi-line plain scalar — YAML folds the lines with spaces.
            setEditDescription(`${decodeYamlScalar(rawValue)} ${continuation.map((l) => l.trim()).join(' ')}`.trim())
          } else {
            setEditDescription(decodeYamlScalar(rawValue))
          }
        } else {
          setEditDescription(skill.description)
        }
        setEditBody(fm[2].trim())
      } else {
        setEditDescription(skill.description)
        setEditBody(res.content)
      }
    } catch {
      setEditError('Could not read the skill file.')
    }
  }

  const confirmDeleteSkill = async () => {
    if (!deletingSkill) return
    setSkillDeleting(true)
    try {
      const res = (await window.AnyBuff.deleteSkill({ path: deletingSkill.path })) as {
        ok?: boolean
        error?: string
      }
      if (!res.ok) {
        setSkillNotice({ text: res.error ?? 'Could not delete the skill.', ok: false })
        return
      }
      setSkillNotice({ text: `Deleted "${deletingSkill.name}".`, ok: true })
      setDeletingSkill(null)
      await refreshGlobalSkills()
    } catch (err) {
      setSkillNotice({ text: err instanceof Error ? err.message : String(err), ok: false })
    } finally {
      setSkillDeleting(false)
    }
  }

  /* ─── GitHub download handlers (skills plan P1) ───────────────────── */

  /** Scan a repository for skill folders (folders holding SKILL.md). */
  const scanGithubSkills = async () => {
    if (typeof window.AnyBuff === 'undefined') {
      setGithubScanError('GitHub downloads are unavailable in browser preview.')
      return
    }
    const repo = githubRepoInput.trim()
    if (!repo) {
      setGithubScanError('Enter a repository as owner/repo (for example anthropics/skills).')
      return
    }
    setGithubScanLoading(true)
    setGithubScanError(null)
    setGithubWarning(null)
    setGithubSkills([])
    setGithubScanned(false)
    try {
      const res = (await window.AnyBuff.listGithubSkills({ repo })) as {
        ok?: boolean
        skills?: GithubSkillCandidate[]
        warning?: string
        error?: string
      }
      if (!res.ok) {
        setGithubScanError(res.error ?? 'Could not scan the repository.')
        return
      }
      setGithubSkills(res.skills ?? [])
      setGithubScannedRepo(repo)
      setGithubScanned(true)
      if (res.warning) setGithubWarning(res.warning)
    } catch (err) {
      setGithubScanError(err instanceof Error ? err.message : String(err))
    } finally {
      setGithubScanLoading(false)
    }
  }

  /** downloadGithubSkill → { ok } | { exists: true } → confirm-overwrite flow. */
  const downloadGithubSkillFromRepo = async (repo: string, folderPath: string, confirm?: boolean) => {
    if (typeof window.AnyBuff === 'undefined') {
      setGithubScanError('GitHub downloads are unavailable in browser preview.')
      return
    }
    setGithubScanError(null)
    setGithubWarning(null)
    setGithubDownloading(folderPath)
    try {
      const res = (await window.AnyBuff.downloadGithubSkill({ repo, path: folderPath, confirm })) as {
        ok?: boolean
        exists?: boolean
        name?: string
        path?: string
        warning?: string
        error?: string
      }
      if (res.ok) {
        setGithubWarning(res.warning ?? null)
        setSkillNotice({ text: `Installed "${res.name}" → ${res.path ?? ''}`, ok: true })
        await refreshGlobalSkills()
        return
      }
      if (res.exists && !confirm) {
        setSkillOverwrite({
          kind: 'github',
          githubPayload: { repo, path: folderPath },
          // Prefer the FRONTMATTER name the host echoes back — the folder tail
          // / repo string can be a bare `skills/…` dir or the whole repo name
          // and mislabels the overwrite dialog (skills review #2).
          label: res.name ?? (folderPath ? folderPath.split('/').pop()! : repo),
        })
        return
      }
      setGithubScanError(res.error ?? 'Download failed.')
    } catch (err) {
      setGithubScanError(err instanceof Error ? err.message : String(err))
    } finally {
      setGithubDownloading(null)
    }
  }

  /** Consent modal (overwrite and/or folder preview) → run the pending imports
   *  with the flags each one was queued with. */
  const confirmSkillOverwrite = async () => {
    if (!skillOverwrite) return
    setSkillOverwriteBusy(true)
    try {
      if (skillOverwrite.kind === 'create' && skillOverwrite.createPayload) {
        const p = skillOverwrite.createPayload
        const res = (await window.AnyBuff.createSkill({ ...p, confirm: true })) as {
          ok?: boolean
          error?: string
          path?: string
        }
        if (res.ok) {
          setSkillOverwrite(null)
          setShowSkillForm(false)
          setSkillNotice({ text: `Installed "${p.name}" → ${res.path ?? ''}`, ok: true })
          await refreshGlobalSkills()
        } else {
          setSkillFormError(res.error ?? 'Could not install the skill.')
          setSkillOverwrite(null)
        }
      } else if (skillOverwrite.kind === 'import' && skillOverwrite.importRequests) {
        // The consent dialog's answer: folder previews run with
        // confirmFolder, plain hits with confirm — each request carries its
        // own flags, so one dialog can cover a mixed selection.
        const reqs = skillOverwrite.importRequests
        setSkillOverwrite(null)
        await importSkillFiles(reqs)
      } else if (skillOverwrite.kind === 'github' && skillOverwrite.githubPayload) {
        const p = skillOverwrite.githubPayload
        setSkillOverwrite(null)
        await downloadGithubSkillFromRepo(p.repo, p.path, true)
      }
    } catch (err) {
      setSkillNotice({ text: err instanceof Error ? err.message : String(err), ok: false })
      setSkillOverwrite(null)
    } finally {
      setSkillOverwriteBusy(false)
    }
  }

  const refreshMcpServers = async (dir: string | null = cwd) => {
    if (typeof window.AnyBuff === 'undefined') return
    setLoadingMcp(true)
    try {
      const res = (await window.AnyBuff.listMcpServers(dir)) as McpServerView[]
      setMcpServers(res ?? [])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingMcp(false)
    }
  }

  const openMcpForm = (existing: McpServerView | null = null, preset?: McpPreset) => {
    setMcpFormError(null)
    setMcpTestResult(null)
    setMcpNotice(null)
    setMcpEditMode('form')
    if (existing) {
      setEditingMcp(existing)
      const draft: McpServerDraft = {
        id: existing.id,
        name: existing.name,
        type: existing.type,
        command: existing.command,
        args: existing.args ? [...existing.args] : [],
        url: existing.url,
        env: existing.env ? { ...existing.env } : {},
        headers: existing.headers ? { ...existing.headers } : {},
        params: existing.params ? { ...existing.params } : {},
        enabled: existing.enabled,
        targetAgents: [...existing.targetAgents]
      }
      setMcpDraft(draft)
      setMcpJsonDraftText(JSON.stringify(draftToMcpJson(draft), null, 2))
    } else {
      setEditingMcp(null)
      const draft: McpServerDraft = {
        name: preset?.label ?? '',
        type: preset?.type ?? 'stdio',
        command: preset?.command ?? 'npx',
        args: preset?.args ? [...preset.args] : [],
        url: preset?.url ?? '',
        env: preset?.envHint ? Object.fromEntries(preset.envHint.map((e) => [e.key, e.varName])) : {},
        headers: preset?.headerHint ? Object.fromEntries(preset.headerHint.map((e) => [e.key, e.varName])) : {},
        params: {},
        enabled: true,
        targetAgents: [...DEFAULT_TARGET_AGENTS]
      }
      setMcpDraft(draft)
      setMcpJsonDraftText(JSON.stringify(draftToMcpJson(draft), null, 2))
    }
    setShowMcpForm(true)
    setShowMcpPresetPicker(false)
  }

  /**
   * Parse raw mcp.json-style JSON pasted by the user and open the edit form
   * prefilled. Accepts:
   *  1. A single server object:       { "command": "npx", "args": [...] }
   *  2. A named server object:        { "context7": { "command": ... } }
   *  3. A full mcp.json:              { "mcpServers": { "context7": {...} } }
   * Throws a descriptive Error on invalid JSON / schema.
   */
  const parseMcpJsonToDraft = (raw: string, serverName: string): McpServerDraft => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
    }

    let servers: Record<string, unknown>
    // Format 3: full mcp.json with a mcpServers map
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (rec.mcpServers && typeof rec.mcpServers === 'object' && !Array.isArray(rec.mcpServers)) {
        servers = rec.mcpServers as Record<string, unknown>
        // Format 2: a map of name → server object
      } else if (Object.keys(rec).some((k) => rec[k] && typeof rec[k] === 'object' && !Array.isArray(rec[k]))) {
        servers = rec
      } else {
        servers = { [serverName || 'mcp-server']: rec }
      }
    } else {
      throw new Error('Expected a JSON object describing an MCP server or a mcpServers map.')
    }

    const names = Object.keys(servers).filter((k) => k && k !== 'mcpServers')
    if (names.length === 0) {
      throw new Error('No MCP servers found in the JSON. Expected entries under "mcpServers".')
    }
    const name = names[0]
    const cfg = (servers[name] ?? {}) as Record<string, unknown>
    const type = (cfg.type as McpServerType) ?? (cfg.command ? 'stdio' : (cfg.url ? 'http' : undefined))
    if (type !== 'stdio' && type !== 'http' && type !== 'sse') {
      throw new Error('Server config must include "command" (stdio) or "url" + "type" (http/sse).')
    }
    return {
      name,
      type,
      command: cfg.command as string | undefined,
      args: Array.isArray(cfg.args) ? (cfg.args as string[]) : [],
      url: cfg.url as string | undefined,
      env: (cfg.env as Record<string, string> | undefined) ?? {},
      headers: (cfg.headers as Record<string, string> | undefined) ?? {},
      params: (cfg.params as Record<string, string> | undefined) ?? {},
      enabled: true,
      targetAgents: [...DEFAULT_TARGET_AGENTS]
    }
  }

  /** Open the JSON import modal (or prefill from an existing server's config). */
  const openMcpJsonModal = (existing: McpServerView | null = null) => {
    setMcpFormError(null)
    setMcpTestResult(null)
    setMcpNotice(null)
    if (existing) {
      const payload: Record<string, unknown> = {}
      if (existing.type === 'stdio') {
        payload.command = existing.command
        if (existing.args?.length) payload.args = existing.args
      } else {
        payload.type = existing.type
        payload.url = existing.url
      }
      if (existing.env && Object.keys(existing.env).length) payload.env = existing.env
      if (existing.headers && Object.keys(existing.headers).length) payload.headers = existing.headers
      if (existing.params && Object.keys(existing.params).length) payload.params = existing.params
      setMcpJsonText(JSON.stringify({ [existing.name]: payload }, null, 2))
    } else {
      setMcpJsonText('')
    }
    setShowMcpJsonModal(true)
  }

  const handleImportMcpJson = () => {
    try {
      const draft = parseMcpJsonToDraft(mcpJsonText, '')
      setMcpDraft(draft)
      setEditingMcp(null)
      setShowMcpJsonModal(false)
      setMcpJsonText('')
      setShowMcpForm(true)
    } catch (err) {
      setMcpFormError(err instanceof Error ? err.message : String(err))
    }
  }

  const updateMcpDraft = (patch: Partial<McpServerDraft>) => {
    setMcpDraft((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  const addMcpEnvRow = () => {
    updateMcpDraft({ env: { ...(mcpDraft?.env ?? {}), '': '' } })
  }
  const addMcpHeaderRow = () => {
    updateMcpDraft({ headers: { ...(mcpDraft?.headers ?? {}), '': '' } })
  }
  const addMcpParamRow = () => {
    updateMcpDraft({ params: { ...(mcpDraft?.params ?? {}), '': '' } })
  }
  const removeMcpRow = (kind: 'env' | 'headers' | 'params', key: string) => {
    const obj = mcpDraft?.[kind]
    if (!obj) return
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (k !== key) next[k] = v
    }
    updateMcpDraft({ [kind]: next } as Partial<McpServerDraft>)
  }
  const renameMcpRow = (kind: 'env' | 'headers' | 'params', oldKey: string, newKey: string) => {
    const obj = mcpDraft?.[kind]
    if (!obj) return
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj)) {
      next[k === oldKey ? newKey : k] = v
    }
    updateMcpDraft({ [kind]: next } as Partial<McpServerDraft>)
  }

  /** Shared validation + persist for a draft (used by form and JSON modes). */
  const persistMcpDraft = async (draft: McpServerDraft): Promise<void> => {
    const name = draft.name.trim()
    if (!name) {
      setMcpFormError('Server name is required.')
      return
    }
    if (draft.type === 'stdio' && !draft.command?.trim()) {
      setMcpFormError('Command is required for stdio servers.')
      return
    }
    if (draft.type !== 'stdio') {
      const url = draft.url?.trim() ?? ''
      if (!url) {
        setMcpFormError('URL is required for remote servers.')
        return
      }
      try {
        const u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          setMcpFormError('URL must start with http:// or https://')
          return
        }
      } catch {
        setMcpFormError('Invalid URL — expected e.g. https://mcp.example.com/mcp')
        return
      }
    }
    // Empty env/header keys would save as a `'' → value` entry; drop them.
    const cleanedDraft: McpServerDraft = {
      ...draft,
      name,
      env: cleanKv(draft.env),
      headers: cleanKv(draft.headers),
      params: cleanKv(draft.params)
    }
    if (cleanedDraft.targetAgents.length === 0) {
      setMcpFormError('Pick at least one agent to expose this server to.')
      return
    }
    if (typeof window.AnyBuff === 'undefined') {
      setMcpNotice({ id: 'save', text: `Saved ${name} (preview mode)`, ok: true })
      setShowMcpForm(false)
      return
    }
    setMcpSaving(true)
    try {
      const res = (await window.AnyBuff.saveMcpServer(cleanedDraft)) as { ok: boolean; server?: McpServerView; error?: string }
      if (!res.ok || !res.server) {
        setMcpFormError(res.error ?? 'Failed to save MCP server.')
        return
      }
      setMcpNotice({ id: res.server.id, text: `Saved ${res.server.name}`, ok: true })
      setShowMcpForm(false)
      await refreshMcpServers()
    } catch (err) {
      setMcpFormError(err instanceof Error ? err.message : String(err))
    } finally {
      setMcpSaving(false)
    }
  }

  const handleSaveMcp = async () => {
    if (!mcpDraft) return
    setMcpFormError(null)
    // In JSON mode the user edited raw mcp.json syntax — parse it back into
    // the draft (preserving id/enabled/targetAgents from the current draft)
    // before validating, then persist.
    if (mcpEditMode === 'json') {
      try {
        const parsed = parseMcpJsonToDraft(mcpJsonDraftText, mcpDraft.name)
        setMcpDraft({
          ...parsed,
          id: mcpDraft.id,
          enabled: mcpDraft.enabled,
          targetAgents: mcpDraft.targetAgents
        })
        await persistMcpDraft({
          ...parsed,
          id: mcpDraft.id,
          enabled: mcpDraft.enabled,
          targetAgents: mcpDraft.targetAgents
        })
      } catch (err) {
        setMcpFormError(err instanceof Error ? err.message : String(err))
      }
      return
    }
    await persistMcpDraft(mcpDraft)
  }

  const handleToggleMcpEnabled = async (server: McpServerView, enabled: boolean) => {
    setMcpServers((prev) => prev.map((s) => (s.id === server.id ? { ...s, enabled } : s)))
    if (typeof window.AnyBuff === 'undefined') return
    try {
      await window.AnyBuff.updateMcpServerSettings({ cwd, id: server.id, enabled })
      setMcpNotice({ id: server.id, text: `${server.name} ${enabled ? 'enabled' : 'disabled'}`, ok: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setMcpServers((prev) => prev.map((s) => (s.id === server.id ? { ...s, enabled: !enabled } : s)))
    }
  }

  const handleToggleMcpAgent = async (server: McpServerView, agentId: string) => {
    const next = server.targetAgents.includes(agentId)
      ? server.targetAgents.filter((a) => a !== agentId)
      : [...server.targetAgents, agentId]
    setMcpServers((prev) => prev.map((s) => (s.id === server.id ? { ...s, targetAgents: next } : s)))
    if (typeof window.AnyBuff === 'undefined') return
    try {
      await window.AnyBuff.updateMcpServerSettings({ cwd, id: server.id, targetAgents: next })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleTestMcp = async () => {
    if (!mcpDraft) return
    setMcpTestResult(null)
    if (typeof window.AnyBuff === 'undefined') {
      setMcpTestResult({ ok: true, text: 'Connection OK (preview mode)' })
      return
    }
    setMcpTesting(true)
    try {
      const res = (await window.AnyBuff.testMcpServer({ record: mcpDraft })) as {
        ok: boolean
        tools?: { name: string }[]
        error?: string
      }
      if (!res.ok) {
        setMcpTestResult({ ok: false, text: res.error ?? 'Connection failed.' })
        return
      }
      const tools = res.tools ?? []
      setMcpTestResult({
        ok: true,
        text:
          tools.length > 0
            ? `Connected — ${tools.length} tool${tools.length === 1 ? '' : 's'}: ${tools.map((t) => t.name).slice(0, 8).join(', ')}${tools.length > 8 ? '…' : ''}`
            : 'Connected — server exposes no tools'
      })
    } catch (err) {
      setMcpTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setMcpTesting(false)
    }
  }

  const handleDeleteMcp = async () => {
    if (!deleteMcpConfirm) return
    setMcpDeleteInProgress(true)
    try {
      if (typeof window.AnyBuff === 'undefined') {
        setMcpServers((prev) => prev.filter((s) => s.id !== deleteMcpConfirm.id))
        setMcpNotice({ id: deleteMcpConfirm.id, text: `Deleted ${deleteMcpConfirm.name}`, ok: true })
        setDeleteMcpConfirm(null)
        return
      }
      const res = (await window.AnyBuff.deleteMcpServer({ id: deleteMcpConfirm.id })) as { ok: boolean; error?: string }
      if (!res.ok) {
        setError(res.error ?? 'Failed to delete MCP server.')
        return
      }
      setMcpNotice({ id: deleteMcpConfirm.id, text: `Deleted ${deleteMcpConfirm.name}`, ok: true })
      setDeleteMcpConfirm(null)
      await refreshMcpServers()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMcpDeleteInProgress(false)
    }
  }

  const handleStartEditAgent = async (agent: LocalAgentItem) => {
    setAgentEditError(null)
    const filePath = agent.filePath || agent.source || ''
    if (!filePath) {
      setAgentEditError('No file path found for this agent.')
      return
    }
    if (typeof window.AnyBuff === 'undefined') {
      setEditingAgent({
        id: agent.id,
        displayName: agent.displayName,
        filePath,
        content: `const definition = {\n  id: ${JSON.stringify(agent.id)},\n  displayName: ${JSON.stringify(agent.displayName)},\n  spawnerPrompt: ${JSON.stringify(agent.spawnerPrompt)},\n  toolNames: ['read_files', 'list_directory'],\n  systemPrompt: 'You are a helpful agent specialist.',\n  instructionsPrompt: '1. Handle the task efficiently.'\n}\n\nexport default definition\n`
      })
      return
    }
    try {
      const res = (await window.AnyBuff.readLocalAgentFile({ filePath })) as { ok: boolean; content?: string; error?: string }
      if (!res.ok || typeof res.content === 'undefined') {
        setAgentEditError(res.error ?? 'Failed to read agent source file.')
        return
      }
      setEditingAgent({
        id: agent.id,
        displayName: agent.displayName,
        filePath,
        content: res.content
      })
    } catch (err) {
      setAgentEditError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveAgentCode = async () => {
    if (!editingAgent) return
    setSavingAgentCode(true)
    setAgentEditError(null)
    try {
      if (typeof window.AnyBuff === 'undefined') {
        setAgentActionNotice(`Updated ${editingAgent.displayName}`)
        setEditingAgent(null)
        return
      }
      const res = (await window.AnyBuff.saveLocalAgentFile({ filePath: editingAgent.filePath, content: editingAgent.content })) as { ok: boolean; error?: string }
      if (!res.ok) {
        setAgentEditError(res.error ?? 'Failed to save agent file.')
        return
      }
      setAgentActionNotice(`Successfully updated ${editingAgent.displayName}`)
      setEditingAgent(null)
      await refreshLocalAgents()
    } catch (err) {
      setAgentEditError(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingAgentCode(false)
    }
  }

  const handleConfirmDeleteAgent = async () => {
    if (!deletingAgent) return
    setDeletingInProgress(true)
    try {
      if (typeof window.AnyBuff === 'undefined') {
        setLocalAgents((prev) => prev.filter((a) => a.id !== deletingAgent.id))
        setAgentActionNotice(`Deleted ${deletingAgent.displayName}`)
        setDeletingAgent(null)
        return
      }
      const res = (await window.AnyBuff.deleteLocalAgent({ cwd, filePath: deletingAgent.filePath, id: deletingAgent.id })) as { ok: boolean; error?: string }
      if (!res.ok) {
        setError(res.error ?? 'Failed to delete agent.')
        return
      }
      setAgentActionNotice(`Successfully deleted ${deletingAgent.displayName}`)
      setDeletingAgent(null)
      await refreshLocalAgents()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingInProgress(false)
    }
  }

  const handleCheckForUpdates = async () => {
    if (typeof window.AnyBuff === 'undefined') {
      setUpdater({ status: 'error', version: '', percent: 0, message: 'Update check is unavailable in browser preview mode.' })
      return
    }
    setUpdater((prev) => ({ ...prev, status: 'checking', message: '' }))
    try {
      // Packaged installs go through electron-updater (auto-download kicks in
      // main-side); dev runs fall back to the plain GitHub API check.
      if (typeof window.AnyBuff.updateCheck === 'function') {
        const res = (await window.AnyBuff.updateCheck()) as UpdateCheckResult
        // M-C2 gap #2 (plan §4.2): the WS shim answers {status:'disabled'}
        // when no update repo is injected — that is a legitimate OFF state
        // (Android side-load before the first APK-bearing release), not a
        // failed check. Render a friendly disabled note instead of the
        // "Failed to check for updates." error.
        if ((res as { status?: string }).status === 'disabled') {
          setUpdater({ status: 'idle', version: '', percent: 0, message: '' })
          setUpdateCheckDisabled(true)
          return
        }
        setUpdateCheckDisabled(false)
        if (!res.ok) {
          setUpdater({ status: 'error', version: '', percent: 0, message: res.error ?? 'Failed to check for updates.' })
          return
        }
        if (res.updateAvailable) {
          // WS shim (Android): updateDownload is a permanent no-op there, so the
          // 'available' state ("downloading in background…") would stick forever —
          // route to the release-page modal instead. Electron IPC results never
          // set updateDownloadSupported, so the packaged flow is unchanged.
          if (res.updateDownloadSupported === false) {
            if (res.latestVersion && res.url) {
              setPendingUpdate({ latestVersion: res.latestVersion, url: res.url })
              setUpdater({ status: 'idle', version: '', percent: 0, message: '' })
            } else {
              // No routable URL: stay neutral rather than claiming a download
              // that can never progress.
              setUpdater({ status: 'up-to-date', version: res.currentVersion ?? '', percent: 0, message: '' })
            }
          } else {
            setUpdater({ status: 'available', version: res.latestVersion ?? '', percent: 0, message: '' })
            void window.AnyBuff.updateDownload?.()
          }
        } else {
          setUpdater({ status: 'up-to-date', version: res.currentVersion ?? '', percent: 0, message: '' })
        }
        return
      }
      const res = (await window.AnyBuff.checkForUpdates()) as UpdateCheckResult
      if ((res as { status?: string }).status === 'disabled') {
        setUpdater({ status: 'idle', version: '', percent: 0, message: '' })
        setUpdateCheckDisabled(true)
        return
      }
      setUpdateCheckDisabled(false)
      if (!res.ok) {
        setUpdater({ status: 'error', version: '', percent: 0, message: res.error ?? 'Failed to check for updates.' })
        return
      }
      if (res.updateAvailable && res.latestVersion && res.url) {
        setPendingUpdate({ latestVersion: res.latestVersion, url: res.url })
        setUpdater({ status: 'idle', version: '', percent: 0, message: '' })
      } else {
        setUpdater({ status: 'up-to-date', version: res.currentVersion ?? '', percent: 0, message: '' })
      }
    } catch (err) {
      setUpdater({ status: 'error', version: '', percent: 0, message: err instanceof Error ? err.message : String(err) })
    }
  }

  /** Quit and apply a downloaded update (NSIS silent install handoff). */
  const handleInstallUpdate = async () => {
    try {
      await window.AnyBuff.updateInstall()
    } catch (err) {
      setUpdater({ status: 'error', version: '', percent: 0, message: err instanceof Error ? err.message : String(err) })
    }
  }

  const updateProvider = (id: string, patch: Partial<ProviderDraft>) => {
    setProviders((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  const addProvider = () => {
    const newP = defaultCustom()
    setProviders((prev) => [...prev, newP])
    setEditingProviderId(newP.id)
  }

  const applyPreset = (preset: ProviderPreset) => {
    const newId = `preset-${preset.label.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${Date.now().toString(36)}`
    const newP: ProviderDraft = {
      id: newId,
      label: preset.label,
      type: preset.type,
      baseURL: preset.baseURL,
      apiKeyEnv: preset.apiKeyEnv || 'ANYBUFF_API_KEY',
      models: [],
      enableThinking: preset.enableThinking
    }
    setProviders((prev) => [...prev, newP])
    setEditingProviderId(newId)
    setShowPresetPicker(false)
  }

  const removeProvider = (id: string) => {
    setProviders((prev) => {
      const next = prev.filter((p) => p.id !== id)
      if (editingProviderId === id) {
        setEditingProviderId(null)
      }
      return next
    })
    setDeleteKeys((prev) => [...prev, id])
    const modelPrefix = `${id}/`
    if (activeModel.startsWith(modelPrefix)) {
      setActiveModel('')
    }
  }

  const toggleModel = (providerId: string, modelName: string) => {
    setProviders((prev) =>
      prev.map((p) => {
        if (p.id !== providerId) return p
        const exists = p.models.includes(modelName)
        const nextModels = exists ? p.models.filter((m) => m !== modelName) : [...p.models, modelName]
        return { ...p, models: nextModels }
      })
    )
    if (activeModel === `${providerId}/${modelName}`) {
      setActiveModel('')
    }
  }

  const selectAllModels = (providerId: string) => {
    const p = providers.find((pr) => pr.id === providerId)
    if (!p) return
    const candidates = Array.from(new Set([...(fetchedModelsMap[providerId] || []), ...p.models]))
    updateProvider(providerId, { models: candidates })
  }

  const deselectAllModels = (providerId: string) => {
    updateProvider(providerId, { models: [] })
    if (activeModel.startsWith(`${providerId}/`)) {
      setActiveModel('')
    }
  }

  const deleteModelFromCandidate = (providerId: string, modelName: string) => {
    setProviders((prev) =>
      prev.map((p) => (p.id === providerId ? { ...p, models: p.models.filter((m) => m !== modelName) } : p))
    )
    setFetchedModelsMap((prev) => ({
      ...prev,
      [providerId]: (prev[providerId] || []).filter((m) => m !== modelName)
    }))
    if (activeModel === `${providerId}/${modelName}`) {
      setActiveModel('')
    }
  }

  const handleManualAddModel = (providerId: string) => {
    const m = manualModelInput.trim()
    if (!m) return
    setProviders((prev) =>
      prev.map((p) => (p.id === providerId && !p.models.includes(m) ? { ...p, models: [...p.models, m] } : p))
    )
    setFetchedModelsMap((prev) => ({
      ...prev,
      [providerId]: Array.from(new Set([...(prev[providerId] || []), m]))
    }))
    setManualModelInput('')
  }

  const testConnection = async (p: ProviderDraft) => {
    setError(null)
    setTestMsg(null)
    const ue = urlError(p.baseURL)
    if (ue) {
      setError(`Connection test: ${ue}`)
      return
    }
    if (typeof window.AnyBuff === 'undefined') {
      setTestMsg({ id: p.id, text: 'Connection OK (preview mode)', ok: true })
      return
    }
    setTestingId(p.id)
    try {
      const result = (await window.AnyBuff.fetchModels({
        baseURL: p.baseURL.trim(),
        apiKey: (apiKeys[p.id] ?? '').trim(),
        providerId: p.id,
        providerType: p.type
      })) as { ok: boolean; models?: string[]; error?: string }
      if (!result.ok) {
        setTestMsg({ id: p.id, text: `Connection failed: ${result.error ?? 'Unknown error'}`, ok: false })
        return
      }
      setTestMsg({ id: p.id, text: `Connection OK — ${result.models?.length ?? 0} models found`, ok: true })
    } catch (err) {
      setTestMsg({ id: p.id, text: `Connection failed: ${String(err)}`, ok: false })
    } finally {
      setTestingId(null)
    }
  }

  const fetchModels = async (p: ProviderDraft) => {
    setError(null)
    setTestMsg(null)
    const ue = urlError(p.baseURL)
    if (ue) {
      setError(`Fetch models: ${ue}`)
      return
    }
    if (typeof window.AnyBuff === 'undefined') {
      const previewList = ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.2', 'gpt-4.1', 'gpt-4o', 'o3-mini']
      setFetchedModelsMap((prev) => ({ ...prev, [p.id]: previewList }))
      return
    }
    setFetchingId(p.id)
    try {
      const result = (await window.AnyBuff.fetchModels({
        baseURL: p.baseURL.trim(),
        apiKey: (apiKeys[p.id] ?? '').trim(),
        providerId: p.id,
        providerType: p.type
      })) as { ok: boolean; models?: string[]; error?: string }
      if (!result.ok) {
        setError(`Failed to fetch models: ${result.error ?? 'Unknown error'}`)
        return
      }
      const fetched = result.models ?? []
      setFetchedModelsMap((prev) => ({ ...prev, [p.id]: fetched }))
    } catch (err) {
      setError(`Failed to fetch models: ${String(err)}`)
    } finally {
      setFetchingId(null)
    }
  }

  const selectedProvider = providers.find((p) => p.id === editingProviderId) ?? null

  const candidateModels = useMemo(() => {
    if (!selectedProvider) return []
    const fetched = fetchedModelsMap[selectedProvider.id] || []
    return Array.from(new Set([...fetched, ...selectedProvider.models]))
  }, [selectedProvider, fetchedModelsMap])

  const filteredCandidates = useMemo(() => {
    if (!modelSearchFilter.trim()) return candidateModels
    const q = modelSearchFilter.trim().toLowerCase()
    return candidateModels.filter((m) => m.toLowerCase().includes(q))
  }, [candidateModels, modelSearchFilter])

  // The 'engine' tab (on-device engine diagnostics) is Android-only: its log
  // is written by the Kotlin shell and read over the __ANYBUFF_NATIVE__ bridge
  // (window.AnyBuff.readEngineLog returns null on desktop). Keep it out of the
  // Windows build entirely — the detection mirrors main.tsx's is-webview flag
  // (added exactly when the WS/native shell mounts, never in Electron).
  const isEngineTabAvailable =
    typeof document !== 'undefined' && document.documentElement.classList.contains('is-webview')
  const NAV_ITEMS: { id: SettingsTab; label: string; icon: React.ReactNode; badge?: number | string }[] = useMemo(() => {
    const items: { id: SettingsTab; label: string; icon: React.ReactNode; badge?: number | string }[] = [
      {
        id: 'general',
        label: 'General',
        icon: <SettingsIcon size={16} />
      },
      {
        id: 'theme',
        label: 'Theme',
        icon: <PaletteIcon size={16} />
      },
      {
        id: 'providers',
        label: 'Providers & Models',
        icon: <SparklesIcon size={16} />
      },
      {
        id: 'capabilities',
        label: 'Capabilities',
        icon: <GaugeIcon size={16} />
      },
      {
        id: 'search',
        label: 'Web Search',
        icon: <SearchIcon size={16} />
      },
      {
        id: 'skills',
        label: 'Skills',
        icon: <NotePenIcon size={16} />
      },
      {
        id: 'mcp',
        label: 'MCP Tools',
        icon: <PlugIcon size={16} />
      },
      {
        id: 'routing',
        label: 'Agent Routing',
        icon: <ActivityIcon size={16} />
      },
      {
        id: 'agents',
        label: 'Custom Agents',
        icon: <SpecialistIcon size={16} />
      },
      ...(isEngineTabAvailable
        ? [{ id: 'engine' as const, label: 'Engine', icon: <ServerIcon size={16} /> }]
        : []),
      {
        id: 'about',
        label: 'About',
        icon: <InfoIcon size={16} />
      }
    ]
    return items
  }, [isEngineTabAvailable])

  return (
    <div className="settings-page">
      {/* Mobile Topbar with Category Dropdown */}
      <header className="settings-mobile-topbar">
        <button
          type="button"
          className="settings-back-btn"
          onClick={() => {
            if (editingProviderId) {
              setEditingProviderId(null)
              setError(null)
              setTestMsg(null)
            } else {
              onClose()
            }
          }}
          title={editingProviderId ? 'Back to providers' : 'Back to workspace'}
        >
          <ChevronLeftIcon size={16} />
        </button>

        <div className="settings-category-selector" ref={categoryDropdownRef}>
          <button
            type="button"
            className="settings-category-btn"
            onClick={() => setCategoryDropdownOpen((v) => !v)}
            aria-haspopup="listbox"
            aria-expanded={categoryDropdownOpen}
          >
            <span className="settings-category-icon">
              {NAV_ITEMS.find((n) => n.id === activeTab)?.icon}
            </span>
            <span className="settings-category-name">
              {editingProviderId
                ? 'Provider Configuration'
                : (NAV_ITEMS.find((n) => n.id === activeTab)?.label ?? 'Settings')}
            </span>
            <ChevronDownIcon size={12} className={`settings-category-chevron ${categoryDropdownOpen ? 'open' : ''}`} />
          </button>

          {categoryDropdownOpen && (
            <div className="settings-category-dropdown" role="listbox">
              {NAV_ITEMS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={activeTab === item.id && !editingProviderId}
                  className={`settings-category-dropdown-item ${activeTab === item.id && !editingProviderId ? 'active' : ''}`}
                  onClick={() => {
                    setError(null)
                    setActiveTab(item.id)
                    setEditingProviderId(null)
                    if (item.id === 'mcp') setMcpNotice(null)
                    setCategoryDropdownOpen(false)
                  }}
                >
                  <span className="sc-item-icon">{item.icon}</span>
                  <span className="sc-item-label">{item.label}</span>
                  {activeTab === item.id && !editingProviderId && (
                    <span className="sc-item-check">✓</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="icon-btn settings-close-btn"
          onClick={onClose}
          title="Close Settings"
        >
          <XIcon size={16} />
        </button>
      </header>

      {/* Left Category Sidebar (desktop) */}
      <aside className="settings-page-sidebar">
        <div className="settings-page-sidebar-header">
          <button type="button" className="settings-back-btn" onClick={onClose} title="Back to workspace">
            <ChevronLeftIcon size={15} />
            <span>Back</span>
          </button>
        </div>

        <div className="settings-page-sidebar-title" style={{ marginTop: '16px', marginBottom: '-4px' }}>
          <span>Settings</span>
        </div>

        <nav className="settings-modal-nav">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-modal-nav-item ${activeTab === item.id ? 'active' : ''}`}
              onClick={() => {
                setError(null)
                setActiveTab(item.id)
                if (item.id === 'mcp') setMcpNotice(null)
                if (item.id !== 'providers') {
                  setEditingProviderId(null)
                }
              }}
            >
              <span className="settings-modal-nav-icon">{item.icon}</span>
              <span className="settings-modal-nav-label">{item.label}</span>
              {item.badge !== undefined && <span className="settings-modal-nav-badge">{item.badge}</span>}
            </button>
          ))}
        </nav>
      </aside>

      {/* Right Main Content Panel */}
      <section className="settings-page-main">
        {/* Header */}
        <header className="settings-page-header">
          <div>
            <h2>
              {activeTab === 'providers' && (editingProviderId ? 'Provider Configuration' : 'Providers & Models')}
              {activeTab === 'general' && 'General'}
              {activeTab === 'theme' && 'Theme & Appearance'}
              {activeTab === 'routing' && 'Agent Routing'}
              {activeTab === 'capabilities' && 'Model Capabilities'}
              {activeTab === 'agents' && 'Custom Agents'}
              {activeTab === 'search' && 'Web Search'}
              {activeTab === 'skills' && 'Skills'}
              {activeTab === 'mcp' && 'MCP Tools'}
              {activeTab === 'about' && 'About'}
            </h2>
            <p className="hint">
              {activeTab === 'providers' &&
                (editingProviderId
                  ? 'Configure API endpoint parameters, encryption keys, and active models for this provider.'
                  : 'Manage AI model providers and endpoints. Changes are saved automatically.')}
              {activeTab === 'general' &&
                'Set tool approval mode and per-run limits. The active model and reasoning level are picked beside the chat input.'}
              {activeTab === 'theme' &&
                'Customize the appearance mode and color scheme palette of AnyBuff.'}
              {activeTab === 'routing' &&
                'Route specific agent roles to different models and customize reasoning effort per agent.'}
              {activeTab === 'capabilities' &&
                'Maintain per-model reasoning ladders and context windows. Values are sent verbatim — every row shows who says so: a verified seed, your declaration, or an unrecognized fallback.'}
              {activeTab === 'agents' &&
                'Manage local agents loaded from .agents/ directories in your project or home.'}
              {activeTab === 'search' &&
                'Choose which provider the web_search tool uses. Firecrawl (default), AnySearch and Exa MCP work keyless; Brave, Tavily and Tinyfish require an API key.'}
              {activeTab === 'skills' &&
                'Install reusable instruction files the agent can load on demand. Global skills live in your home folder and work across every project.'}
              {activeTab === 'mcp' &&
                'Connect Model Context Protocol servers and choose which agents can use their tools. Inline secrets are stored encrypted (DPAPI); $VAR references resolve at runtime.'}
            </p>
          </div>
        </header>

        {/* Body */}
        <div className="settings-page-body">
          {error && <div className="error settings-page-error">{error}</div>}

          {/* 1. Providers Tab */}
          {activeTab === 'providers' && (
            <div className="settings-tab-content">
              {configHealth && (
                <div className="settings-config-health-banner" role="alert">
                  {configHealth.rejection ? (
                    <>
                      <strong>Engine config rejected — the previous file is still in effect.</strong>{' '}
                      <span>{configHealth.rejection}</span>
                    </>
                  ) : (
                    <>
                      <strong>Some provider entries were dropped from the engine config</strong>{' '}
                      <span>(other providers still work): {configHealth.dropped?.join(' · ')}</span>
                    </>
                  )}
                </div>
              )}
              {!editingProviderId || !selectedProvider ? (
                /* View 1: Provider Cards / List */
                <div className="provider-list-view">
                  <div className="provider-list-view-header">
                    <div>
                      <h3>Providers</h3>
                      <p className="hint">Click a provider to configure its endpoint and models.</p>
                    </div>
                    <div className="provider-list-view-actions">
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => setShowPresetPicker(true)}
                        title="Add from preset templates"
                      >
                        <LayersIcon size={13} /> Add from Preset
                      </button>
                      <button
                        type="button"
                        className="btn accent small"
                        onClick={addProvider}
                        title="Add a custom OpenAI/Anthropic compatible provider"
                      >
                        <PlusIcon size={13} /> Add Custom Provider
                      </button>
                    </div>
                  </div>

                  {providers.length === 0 ? (
                    <div className="settings-empty-card">
                      <p>No providers configured yet.</p>
                      <div className="settings-empty-actions">
                        <button type="button" className="btn accent small" onClick={() => setShowPresetPicker(true)}>
                          <LayersIcon size={13} /> Add from Preset
                        </button>
                        <button type="button" className="btn ghost small" onClick={addProvider}>
                          <PlusIcon size={13} /> Add Custom Provider
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="provider-cards-grid">
                      {providers.map((p) => {
                        const hasKey = Boolean(providerHasKey[p.id] || apiKeys[p.id])
                        const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(p.baseURL)
                        return (
                          <div
                            key={p.id}
                            className="provider-summary-card"
                            onClick={() => {
                              setEditingProviderId(p.id)
                              setError(null)
                              setTestMsg(null)
                              setModelSearchFilter('')
                            }}
                          >
                            <div className="provider-summary-head">
                              <div className="provider-summary-title-wrap">
                                <span className="provider-summary-name">{p.label || 'Unnamed Provider'}</span>
                                <span className="provider-summary-type">
                                  {p.type === 'anthropic-compatible' ? 'Anthropic' : 'OpenAI'}
                                </span>
                              </div>
                              <button
                                type="button"
                                className="mini-btn danger"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  removeProvider(p.id)
                                }}
                                title="Remove provider"
                              >
                                <TrashIcon size={13} />
                              </button>
                            </div>
                            <div className="provider-summary-url" title={p.baseURL}>
                              {p.baseURL}
                            </div>
                            <div className="provider-summary-footer">
                              <span className="provider-summary-badge">
                                {p.models.length} {p.models.length === 1 ? 'model' : 'models'}
                              </span>
                              <span
                                className={`provider-list-key-tag ${
                                  isLocal ? 'local' : hasKey ? 'saved' : 'missing'
                                }`}
                              >
                                {isLocal ? 'Local' : hasKey ? 'Key Set' : 'No Key'}
                              </span>
                              <span className="provider-summary-arrow">Configure →</span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              ) : (
                /* View 2: Provider Detail & Models Configuration */
                <div className="provider-detail-view">
                  <div className="provider-detail-top-nav">
                    <button
                      type="button"
                      className="btn ghost small back-to-list-btn"
                      onClick={() => {
                        setEditingProviderId(null)
                        setError(null)
                        setTestMsg(null)
                      }}
                    >
                      <ChevronLeftIcon size={14} /> Back to Providers
                    </button>
                    <span className="provider-detail-heading">{selectedProvider.label || 'Provider'} Settings</span>
                  </div>

                  {/* Section 1: Provider Config */}
                  <div className="provider-detail-section">
                    <div className="provider-detail-section-head">
                      <span className="provider-detail-section-title">Endpoint & Credentials</span>
                    </div>

                    <div className="provider-fields-grid">
                      <div className="settings-field-group">
                        <label className="settings-field-label">Provider Name</label>
                        <input
                          value={selectedProvider.label}
                          onChange={(e) => updateProvider(selectedProvider.id, { label: e.target.value })}
                          placeholder="e.g. OpenAI API, DeepSeek"
                        />
                      </div>

                      <div className="settings-field-group">
                        <label className="settings-field-label">API Type</label>
                        <CustomSelect
                          value={selectedProvider.type}
                          onChange={(val) =>
                            updateProvider(selectedProvider.id, { type: val as ProviderType })
                          }
                          size="medium"
                          options={[
                            { value: 'openai-compatible', label: 'OpenAI Compatible' },
                            { value: 'anthropic-compatible', label: 'Anthropic Compatible' }
                          ]}
                        />
                      </div>
                    </div>

                    <div className="settings-field-group">
                      <label className="settings-field-label">Base URL</label>
                      <div className="url-row">
                        <input
                          value={selectedProvider.baseURL}
                          onChange={(e) => updateProvider(selectedProvider.id, { baseURL: e.target.value })}
                          placeholder="https://api.openai.com/v1"
                          spellCheck={false}
                        />
                        <button
                          type="button"
                          className="btn ghost small"
                          onClick={() => void testConnection(selectedProvider)}
                          disabled={testingId === selectedProvider.id}
                          title="Test connection to provider endpoint"
                        >
                          {testingId === selectedProvider.id ? 'Testing…' : 'Test Connection'}
                        </button>
                      </div>
                      {urlError(selectedProvider.baseURL) && (
                        <div className="test-msg fail">{urlError(selectedProvider.baseURL)}</div>
                      )}
                      {testMsg?.id === selectedProvider.id && (
                        <div className={`test-msg ${testMsg.ok ? 'ok' : 'fail'}`}>{testMsg.text}</div>
                      )}
                    </div>

                    <div className="settings-field-group">
                      <label className="settings-field-label">
                        API Key{' '}
                        {providerHasKey[selectedProvider.id] && (
                          <span className="hint-inline">(saved securely in OS keychain, leave empty to keep)</span>
                        )}
                      </label>
                      <input
                        type="password"
                        value={apiKeys[selectedProvider.id] ?? ''}
                        onChange={(e) =>
                          setApiKeys((prev) => ({ ...prev, [selectedProvider.id]: e.target.value }))
                        }
                        placeholder={
                          providerHasKey[selectedProvider.id]
                            ? '••••••••••••••••'
                            : 'sk-… (optional for local endpoints)'
                        }
                        spellCheck={false}
                      />
                    </div>
                  </div>

                  {/* Section 2: Models Selection */}
                  <div className="provider-detail-section provider-models-section">
                    <div className="provider-detail-section-head">
                      <div className="provider-models-title-wrap">
                        <span className="provider-detail-section-title">Model List</span>
                        <span className="provider-models-count-badge">
                          {selectedProvider.models.length} active
                        </span>
                      </div>
                      <div className="provider-models-toolbar">
                        <button
                          type="button"
                          className="btn ghost small fetch-models-btn"
                          onClick={() => void fetchModels(selectedProvider)}
                          disabled={fetchingId === selectedProvider.id}
                          title="Discover models from the provider endpoint"
                        >
                          <RefreshIcon
                            size={12}
                            className={fetchingId === selectedProvider.id ? 'spin-icon' : ''}
                          />
                          {fetchingId === selectedProvider.id ? 'Fetching…' : 'Fetch Models'}
                        </button>
                        <button
                          type="button"
                          className="btn ghost small"
                          onClick={() => selectAllModels(selectedProvider.id)}
                          disabled={candidateModels.length === 0}
                          title="Select all candidate models"
                        >
                          Select All
                        </button>
                        <button
                          type="button"
                          className="btn ghost small"
                          onClick={() => deselectAllModels(selectedProvider.id)}
                          disabled={selectedProvider.models.length === 0}
                          title="Deselect all models"
                        >
                          Deselect All
                        </button>
                      </div>
                    </div>

                    {/* Search filter if model candidates > 6 */}
                    {candidateModels.length > 6 && (
                      <div className="model-search-box">
                        <SearchIcon size={13} className="model-search-icon" />
                        <input
                          type="text"
                          placeholder="Filter models..."
                          value={modelSearchFilter}
                          onChange={(e) => setModelSearchFilter(e.target.value)}
                          className="model-search-input"
                        />
                        {modelSearchFilter && (
                          <button
                            type="button"
                            className="mini-btn model-search-clear"
                            onClick={() => setModelSearchFilter('')}
                            title="Clear filter"
                          >
                            <XIcon size={11} />
                          </button>
                        )}
                      </div>
                    )}

                    {/* Checkbox Candidate List */}
                    <div className="model-checkbox-container">
                      {filteredCandidates.length === 0 ? (
                        <div className="model-checkbox-empty">
                          {candidateModels.length === 0 ? (
                            <p>
                              No models loaded yet. Click <strong>Fetch Models</strong> above or add a model
                              manually below.
                            </p>
                          ) : (
                            <p>No models match &ldquo;{modelSearchFilter}&rdquo;</p>
                          )}
                        </div>
                      ) : (
                        filteredCandidates.map((m) => {
                          const isChecked = selectedProvider.models.includes(m)
                          const isDefault = activeModel === `${selectedProvider.id}/${m}`
                          return (
                            <label key={m} className={`model-checkbox-row ${isChecked ? 'is-checked' : ''}`}>
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => toggleModel(selectedProvider.id, m)}
                              />
                              <span className="model-checkbox-label" title={m}>
                                {m}
                              </span>
                              {isDefault && <span className="model-active-badge">Default</span>}
                              <button
                                type="button"
                                className="mini-btn model-remove-btn"
                                onClick={(e) => {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  deleteModelFromCandidate(selectedProvider.id, m)
                                }}
                                title="Remove model from candidates"
                              >
                                <XIcon size={10} />
                              </button>
                            </label>
                          )
                        })
                      )}
                    </div>

                    {/* Manual Add Model */}
                    <div className="model-manual-row">
                      <input
                        value={manualModelInput}
                        onChange={(e) => setManualModelInput(e.target.value)}
                        placeholder="Add model manually (e.g. gpt-4o, claude-3-7-sonnet)..."
                        spellCheck={false}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleManualAddModel(selectedProvider.id)
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn ghost small"
                        onClick={() => handleManualAddModel(selectedProvider.id)}
                        disabled={!manualModelInput.trim()}
                      >
                        <PlusIcon size={12} /> Add Model
                      </button>
                    </div>
                  </div>

                  {/* Section 3: Advanced Parameters */}
                  {selectedProvider.type === 'openai-compatible' && (
                    <div className="provider-detail-section">
                      <div className="provider-detail-section-head">
                        <span className="provider-detail-section-title">Advanced Parameters</span>
                      </div>

                      <div className="settings-field-group">
                        <label className="checkbox-label" style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none' }}>
                          <input
                            type="checkbox"
                            checked={selectedProvider.enableThinking ?? false}
                            onChange={(e) => updateProvider(selectedProvider.id, { enableThinking: e.target.checked ? true : undefined })}
                          />
                          <span style={{ fontSize: '13px', fontWeight: 500 }}>
                            Enable Extended Thinking (<code>enable_thinking: true</code>)
                          </span>
                        </label>
                        <p className="hint">
                          Required by Alibaba Cloud DashScope (Qwen 2.5, DeepSeek-R1, QwQ) to stream reasoning / thought tokens over OpenAI-compatible endpoints.
                        </p>
                      </div>

                      <div className="settings-field-group" style={{ marginTop: '14px' }}>
                        <label className="settings-field-label">Custom Request Body (JSON)</label>
                        <textarea
                          rows={3}
                          value={selectedProvider.customBody ?? ''}
                          onChange={(e) => updateProvider(selectedProvider.id, { customBody: e.target.value })}
                          placeholder='e.g. {"chat_template_args": {"enable_thinking": true}}'
                          spellCheck={false}
                          style={{
                            fontFamily: 'var(--font-mono)',
                            fontSize: '12.5px',
                            resize: 'vertical'
                          }}
                        />
                        <p className="hint">
                          Optional JSON object merged directly into the request body for all requests to this provider.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 2. General Tab */}
          {activeTab === 'general' && (
            <div className="settings-tab-content">
              <div className="settings-section-card">
                <div className="settings-field-group">
                  <label className="settings-field-label">Approval Mode</label>
                  <CustomSelect
                    value={approvalMode}
                    onChange={(val) => setApprovalMode(val as typeof approvalMode)}
                    fullWidth
                    options={[
                      { value: 'balanced', label: 'Balanced — high-impact actions require approval' },
                      { value: 'strict', label: 'Strict — approve all changes' },
                      { value: 'allow-all', label: 'Allow all — auto-approve everything' }
                    ]}
                  />
                  <p className="hint">Determines when AnyBuff requires confirmation before modifying files or running commands.</p>
                </div>

                <div className="settings-field-group">
                  <label className="settings-field-label">Max Agent Steps</label>
                  <CustomSelect
                    value={String(maxAgentSteps)}
                    onChange={(v) => onSelectMaxAgentSteps?.(Number(v))}
                    fullWidth
                    options={[0, 20, 40, 60, 100, 200, 400, 600, 800, 1000].map((n) => ({
                      value: String(n),
                      label: n === 0 ? 'Default (600 steps)' : `Limit to ${n} steps`
                    }))}
                  />
                  <p className="hint">Caps the root agent steps a single run may take (0 = SDK default of 600; max 1000 = the run ledger ceiling). Turns that make no progress stop earlier automatically.</p>
                </div>

                <div className="settings-field-group">
                  <label className="settings-field-label">Cost Mode</label>
                  <CustomSelect
                    value={costMode}
                    onChange={(v) => onSelectCostMode?.(v as 'normal' | 'max' | 'lite')}
                    fullWidth
                    options={[
                      { value: 'normal', label: 'Normal — default balance' },
                      { value: 'lite', label: 'Lite — leanest, cheapest run' },
                      { value: 'max', label: 'Max — most thorough, most tokens' }
                    ]}
                  />
                  <p className="hint">Trade-off between thoroughness and token spend. Applies when no explicit @agent is picked; picked agents keep their own shape.</p>
                </div>

                <div className="settings-field-group">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <label className="settings-field-label" style={{ margin: 0 }}>AI Conversation Titles</label>
                    <label
                      className="mcp-server-toggle"
                      title={titleGenerationEnabled ? 'Disable generated titles' : 'Generate titles for new conversations'}
                    >
                      <input
                        type="checkbox"
                        checked={titleGenerationEnabled}
                        onChange={(e) => setTitleGenerationEnabled(e.target.checked)}
                      />
                      <span className="mcp-toggle-track" />
                    </label>
                  </div>
                  <p className="hint">
                    Generate a short title after each new conversation's first successful reply.
                  </p>
                  {titleGenerationEnabled && (
                    <div style={{ marginTop: 10 }}>
                      <label className="settings-field-label">Title Model</label>
                      <CustomSelect
                        value={titleModel}
                        onChange={(value) => setTitleModel(value)}
                        fullWidth
                        options={titleModelOptions}
                      />
                      <p className="hint">
                        Defaults to the conversation's own model, so its first message stays with the provider you chose. Picking another provider sends that message and the reply there.
                      </p>
                    </div>
                  )}
                </div>

                {(titleBackfill?.running || (titleGenerationEnabled && titleBackfillCandidates > 0)) && (
                  <div className="settings-field-group">
                    <label className="settings-field-label">Generate Missing Titles</label>
                    {titleBackfill?.running ? (
                      <>
                        <p className="hint">
                          Generating {titleBackfill.done} of {titleBackfill.total}…
                        </p>
                        <button type="button" className="btn" onClick={onCancelTitleBackfill}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="hint">
                          {titleBackfillCandidates} {titleBackfillCandidates === 1 ? 'conversation does' : 'conversations do'} not have a generated title yet. Includes conversations from before this feature, interrupted runs, and failed generations. Manually renamed conversations are kept as-is.
                        </p>
                        <button type="button" className="btn" onClick={onRunTitleBackfill}>
                          Generate titles
                        </button>
                        {titleBackfill &&
                          titleBackfill.generated + titleBackfill.kept + titleBackfill.failed > 0 && (
                            <p className="hint">
                              Last run: Generated {titleBackfill.generated} · Kept{' '}
                              {titleBackfill.kept} · Failed {titleBackfill.failed}
                            </p>
                          )}
                      </>
                    )}
                  </div>
                )}

                <div className="settings-field-group">
                  <label className="settings-field-label">Image Generation</label>
                  <p className="hint">
                    Choose an image model to let agents generate, edit and view images. Image generation is billed by your provider.
                  </p>
                  <label className="settings-field-label">Image Model</label>
                  <CustomSelect
                    value={imageModel}
                    onChange={(value) => {
                      setImageModel(value)
                      setImageDirty(true)
                    }}
                    fullWidth
                    options={imageModelOptions}
                  />
                  {imageModel && providerHasKey[imageModelProviderId] === false && (
                    <p className="hint">No API key is stored for this provider yet.</p>
                  )}
                  {imageModel && !imageModelAvailable && (
                    <p className="hint" style={{ color: 'var(--warning, #b8860b)' }}>
                      The saved image model is not in the image-model list. Pick a listed
                      image model or None; the current saved route is shown so it is not
                      silently lost.
                    </p>
                  )}
                  <label className="settings-field-label" style={{ marginTop: 10 }}>
                    Max images per run
                  </label>
                  <CustomSelect
                    value={String(imageMaxPerRun)}
                    onChange={(value) => {
                      setImageMaxPerRun(Number(value) || 4)
                      setImageDirty(true)
                    }}
                    fullWidth
                    options={Array.from({ length: 10 }, (_, index) => ({
                      value: String(index + 1),
                      label: String(index + 1),
                    }))}
                  />
                  {imageError && (
                    <p className="hint" style={{ color: 'var(--danger, #d9534f)' }}>
                      {imageError}
                    </p>
                  )}
                  {!imageModel && imageModelOptions.length > 1 && (
                    <p className="hint">Choose an image model to let agents generate and edit images.</p>
                  )}
                  {!imageModel && providers.length === 0 && (
                    <p className="hint">Add a provider and an image model first.</p>
                  )}
                  {!imageModel && providers.length > 0 && imageModelOptions.length === 1 && (
                    <p className="hint">
                      No image-generation models are configured. Add an image model to a
                      provider's model list (for example gpt-image-2.6), or declare
                      modelCapabilities.image for any model this list misses.
                    </p>
                  )}
                </div>

                <div className="settings-field-group">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <label className="settings-field-label" style={{ margin: 0 }}>Notification Sound</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <label
                        className="mcp-server-toggle"
                        title={notificationSound ? 'Mute notification sounds' : 'Enable notification sounds'}
                      >
                        <input
                          type="checkbox"
                          checked={notificationSound}
                          onChange={(e) => onSelectNotificationSound?.(e.target.checked)}
                        />
                        <span className="mcp-toggle-track" />
                      </label>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => previewNotificationSound()}
                        title="Hear the finish chime"
                      >
                        Preview
                      </button>
                    </div>
                  </div>
                  <p className="hint">Play a gentle chime when a conversation finishes, is interrupted, or pauses to ask you a question or request command approval.</p>
                </div>

                <div className="settings-field-group">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <label className="settings-field-label" style={{ margin: 0 }}>Conversation Navigation</label>
                    <label
                      className="mcp-server-toggle"
                      title={chatNavButtons ? 'Hide the navigation buttons' : 'Show the navigation buttons'}
                    >
                      <input
                        type="checkbox"
                        checked={chatNavButtons}
                        onChange={(e) => onSelectChatNavButtons?.(e.target.checked)}
                      />
                      <span className="mcp-toggle-track" />
                    </label>
                  </div>
                  <p className="hint">Floating buttons that appear while you scroll: jump to the top or bottom, step between your questions, or open the conversation mini map to jump to any turn.</p>
                </div>
              </div>
            </div>
          )}

          {/* 3. Theme Tab */}
          {activeTab === 'theme' && (
            <div className="settings-tab-content">
              <div className="settings-field-group settings-theme-group">
              <div className="settings-theme-info">
                <label className="settings-field-label">Appearance Mode</label>
                <p className="hint">
                  Follow the operating system, or pin Dark / Light. In "Follow System" the app switches live when Windows changes its color mode.
                </p>
              </div>
              <div className="theme-mode-row">
                {([
                  { id: 'system' as ThemeMode, label: 'Follow System', icon: <MonitorIcon size={14} /> },
                  { id: 'light' as ThemeMode, label: 'Light', icon: <SunIcon size={14} /> },
                  { id: 'dark' as ThemeMode, label: 'Dark', icon: <MoonIcon size={14} /> }
                ]).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`theme-mode-btn ${(themeMode ?? 'system') === opt.id ? 'active' : ''}`}
                    onClick={() => onSelectThemeMode?.(opt.id)}
                    title={opt.id === 'system' ? 'Match the Windows personalization setting' : `Always use ${opt.label} mode`}
                  >
                    {opt.icon}
                    <span>{opt.label}</span>
                  </button>
                ))}
              </div>
              </div>

              <div className="settings-field-group">
                <label className="settings-field-label">Color Scheme</label>
                <p className="hint">
                  Choose a color palette. Backgrounds and interface accents will adapt dynamically.
                </p>
                <div className="color-theme-grid">
                  {COLOR_THEMES.map((ct) => (
                    <button
                      key={ct.id}
                      type="button"
                      className={`color-theme-card ${colorTheme === ct.id ? 'active' : ''}`}
                      onClick={() => onSelectColorTheme(ct.id)}
                    >
                      <div className="color-theme-header">
                        <span
                          className="color-theme-swatch"
                          style={{ backgroundColor: ct.previewColor }}
                        />
                        <span className="color-theme-name">{ct.label}</span>
                      </div>
                      <span className="color-theme-desc">{ct.description}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 4. Agent Routing Tab */}
          {activeTab === 'routing' && (
            <div className="settings-tab-content">
              <div className="settings-section-head">
                <span>Configured Agent Routes</span>
              </div>
              <p className="hint">
                Route specific agents to different models (e.g. a cheap/fast model for <code>file-picker</code>, a powerful one for <code>editor</code>). Agents without a route use the model selected in the composer.
              </p>

              {Object.keys(agentRouting).length === 0 ? (
                <div className="settings-empty-card">
                  <p>No per-agent routes configured. All agents use the model selected in the composer.</p>
                </div>
              ) : (
                <div className="route-list">
                  {Object.entries(agentRouting).map(([agentId, route]) => (
                    <div key={agentId} className="route-row">
                      <span className="route-agent" title={agentId}>
                        {agentId}
                      </span>
                      <CustomSelect
                        value={route.model}
                        onChange={(val) =>
                          setAgentRouting((prev) => ({
                            ...prev,
                            [agentId]: { ...prev[agentId], model: val }
                          }))
                        }
                        size="small"
                        placeholder={chatModelOptions.length === 0 ? 'Add models to a provider first' : 'Select model'}
                        options={chatModelOptions}
                        title="Model for this agent"
                        className="flex-1"
                      />
                      <CustomSelect
                        value={route.reasoningEffort}
                        onChange={(val) =>
                          setAgentRouting((prev) => ({
                            ...prev,
                            [agentId]: { ...prev[agentId], reasoningEffort: val }
                          }))
                        }
                        size="small"
                        options={getReasoningOptionsForModel(route.model, reasoningLadders).map((r) => ({
                          value: r,
                          label: r === 'default' ? 'Default' : r.charAt(0).toUpperCase() + r.slice(1).replace('-', ' ')
                        }))}
                        title="Reasoning effort for this agent"
                        className="flex-1"
                      />
                      <button
                        className="mini-btn danger"
                        onClick={() => {
                          setAgentRouting((prev) => {
                            const next = { ...prev }
                            delete next[agentId]
                            return next
                          })
                        }}
                        title="Remove routing"
                      >
                        <XIcon size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="settings-section-head" style={{ marginTop: '16px' }}>
                <span>Add Route Rule</span>
              </div>
              <div className="route-add-row">
                <CustomSelect
                  value={routeDraftAgent}
                  onChange={setRouteDraftAgent}
                  size="small"
                  placeholder={allAgentIds.length === 0 ? 'No agents available' : 'Select agent…'}
                  options={allAgentIds
                    .filter((id) => !(id in agentRouting))
                    .map((id) => ({
                      value: id,
                      label: id
                    }))}
                  title="Agent to route"
                  className="flex-1"
                />
                <CustomSelect
                  value={routeDraftModel}
                  onChange={setRouteDraftModel}
                  disabled={!routeDraftAgent}
                  size="small"
                  placeholder="Model…"
                  options={chatModelOptions}
                  title="Model for this agent"
                  className="flex-1"
                />
                <button
                  className="btn ghost small"
                  disabled={!routeDraftAgent || !routeDraftModel}
                  onClick={() => {
                    setAgentRouting((prev) => ({
                      ...prev,
                      [routeDraftAgent]: { model: routeDraftModel, reasoningEffort: 'default' }
                    }))
                    setRouteDraftAgent('')
                    setRouteDraftModel('')
                  }}
                >
                  <PlusIcon size={12} /> Add Route
                </button>
              </div>
            </div>
          )}

          {/* 5. Custom Agents Tab */}
          {activeTab === 'agents' && (
            <div className="settings-tab-content">
              <div className="settings-section-head">
                <span>Project & Home Agents</span>
                <div className="settings-section-actions">
                  <button
                    className="btn ghost small"
                    onClick={handleCreateAgentClick}
                    title={activeCwd ? 'Create a custom agent' : 'Requires an open project folder'}
                  >
                    <PlusIcon size={12} /> Create Agent
                  </button>
                  <button
                    className="btn ghost small"
                    onClick={() => void refreshLocalAgents()}
                    disabled={loadingAgents || !activeCwd}
                    title="Reload agents from .agents directories"
                  >
                    <RefreshIcon size={12} className={loadingAgents ? 'spin-icon' : ''} />
                    {loadingAgents ? 'Loading…' : 'Reload'}
                  </button>
                </div>
              </div>
              <p className="hint">
                Custom agents are loaded from <code>.agents/</code> in your project or home directory. Files can be <code>.ts</code>, <code>.js</code>, <code>.mjs</code> or <code>.cjs</code> and are merged over the bundled agents.
              </p>

              {!activeCwd && (
                <div className="test-msg fail" style={{ marginBottom: '8px' }}>
                  No project folder opened. Open a project folder first to create custom agents.
                </div>
              )}

              {agentActionNotice && (
                <div className="test-msg success" style={{ marginBottom: '8px' }}>
                  {agentActionNotice}
                </div>
              )}

              {agentEditError && !editingAgent && (
                <div className="test-msg fail" style={{ marginBottom: '8px' }}>
                  {agentEditError}
                </div>
              )}

              {localAgents.length === 0 && !loadingAgents ? (
                <div className="settings-empty-card">
                  <p>
                    {activeCwd
                      ? 'No custom agents found in .agents/.'
                      : 'No project folder opened. Open a project folder to create or manage custom agents.'}
                  </p>
                  <button className="btn accent small" onClick={handleCreateAgentClick}>
                    <PlusIcon size={12} /> Create Custom Agent
                  </button>
                </div>
              ) : (
                <div className="local-agent-list">
                  {localAgents.map((a) => (
                    <div key={a.id} className="local-agent-card">
                      <div className="local-agent-card-header">
                        <div className="local-agent-title-box">
                          <div className="local-agent-icon-mark">
                            <SpecialistIcon size={16} />
                          </div>
                          <div>
                            <div className="local-agent-name-row">
                              <strong className="local-agent-name">{a.displayName}</strong>
                              <span className="route-agent">{a.id}</span>
                              <span className={`local-agent-scope-badge ${a.scope === 'home' ? 'global' : a.scope === 'parent' ? 'parent' : 'project'}`}>
                                {a.scope === 'home' ? 'Global' : a.scope === 'parent' ? 'Parent' : 'Project'}
                              </span>
                            </div>
                            {a.spawnerPrompt && <p className="local-agent-desc">{a.spawnerPrompt}</p>}
                          </div>
                        </div>
                        <div className="local-agent-card-actions">
                          <button
                            type="button"
                            className="btn ghost small"
                            onClick={() => void handleStartEditAgent(a)}
                            title="Edit agent code definition"
                          >
                            <EditIcon size={12} />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            className="btn ghost danger-hover small"
                            onClick={() => setDeletingAgent({ id: a.id, displayName: a.displayName, filePath: a.filePath || a.source || '' })}
                            title="Delete agent file"
                          >
                            <TrashIcon size={12} />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                      {a.filePath && (
                        <div className="local-agent-card-footer">
                          <span className="local-agent-path-label">File:</span>
                          <code className="local-agent-filepath">{a.filePath}</code>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {localAgentErrors.length > 0 && (
                <div className="local-agent-errors">
                  {localAgentErrors.map((e, i) => (
                    <div key={i} className="test-msg fail">
                      <strong>{e.agentId || 'Agent'}:</strong> {e.message}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 6. Web Search Tab */}
          {activeTab === 'search' && (
            <div className="settings-tab-content">
              <div className="settings-section-card">
                <div className="settings-section-head">
                  <span>Search Provider</span>
                </div>
                <p className="hint">
                  Pick which backend the <code>web_search</code> tool uses for the agent. Firecrawl is the
                  keyless default; when the active provider is rate-limited the tool falls back through the
                  other configured providers automatically.
                </p>

                <div className="websearch-provider-list">
                  {WEB_SEARCH_PROVIDERS.map((p) => {
                    const isActive = webSearchProvider === p.id
                    const hasKey = Boolean(webSearchHasKey[p.id] || searchApiKeys[p.id])
                    return (
                      <div
                        key={p.id}
                        className={`websearch-provider-card ${isActive ? 'active' : ''}`}
                        onClick={() => setWebSearchProvider(p.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setWebSearchProvider(p.id)
                          }
                        }}
                      >
                        <div className="websearch-provider-head">
                          <span className="websearch-provider-name">{p.label}</span>
                          {p.requiresKey ? (
                            <span className={`provider-list-key-tag ${hasKey ? 'saved' : 'missing'}`}>
                              {hasKey ? 'Key Set' : 'Key Required'}
                            </span>
                          ) : (
                            <span className="provider-list-key-tag local">No Key Needed</span>
                          )}
                        </div>
                        <div className="websearch-provider-desc">{p.description}</div>
                        {isActive && (
                          <div className="websearch-provider-active">
                            <CheckCircleIcon size={12} /> Active provider
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="settings-section-card" style={{ marginTop: '14px' }}>
                <div className="settings-section-head">
                  <span>
                    {activeSearchProvider.requiresKey
                      ? `${activeSearchProvider.label} API Key`
                      : `${activeSearchProvider.label} API Key (Optional)`}
                  </span>
                </div>
                <p className="hint">
                  {activeSearchProvider.requiresKey
                    ? 'Required for this provider. '
                    : 'Optional — keyless requests share the provider’s free anonymous quota. '}
                  Get a key at{' '}
                  <a
                    href={activeSearchProvider.docsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="about-link"
                  >
                    {activeSearchProvider.docsUrl.replace(/^https?:\/\//, '')}
                  </a>
                  . Stored encrypted in your OS keychain (DPAPI).
                </p>
                  <div className="settings-field-group">
                    <div className="url-row">
                      <input
                        type="password"
                        value={searchApiKeys[webSearchProvider] ?? ''}
                        onChange={(e) =>
                          setSearchApiKeys((prev) => ({ ...prev, [webSearchProvider]: e.target.value }))
                        }
                        placeholder={
                          webSearchHasKey[webSearchProvider]
                            ? '•••••••••••••••• (leave empty to keep)'
                            : activeSearchProvider.keyHint
                        }
                        spellCheck={false}
                      />
                      {webSearchHasKey[webSearchProvider] && (
                        <button
                          type="button"
                          className="btn ghost danger-hover small"
                          onClick={() => {
                            setDeleteSearchKeys((prev) =>
                              prev.includes(webSearchProvider)
                                ? prev
                                : [...prev, webSearchProvider]
                            )
                            setSearchApiKeys((prev) => ({ ...prev, [webSearchProvider]: '' }))
                          }}
                          title="Remove the stored key"
                        >
                          <TrashIcon size={12} />
                          <span>Remove</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
            </div>
          )}

          {/* 6b. Skills Tab (skills plan D5) */}
          {activeTab === 'skills' && (
            <div className="settings-tab-content">
              {/* Global skills scan toggle (D2) */}
              <div className="settings-section-card">
                <div className="settings-section-head">
                  <span>Global Skills</span>
                </div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12
                  }}
                >
                  <label className="settings-field-label" style={{ margin: 0 }}>
                    Scan home directory skills
                  </label>
                  <label
                    className="mcp-server-toggle"
                    title={
                      globalSkillsEnabled
                        ? 'Home directory skills are loaded'
                        : 'Only the current project’s skills are loaded'
                    }
                  >
                    <input
                      type="checkbox"
                      checked={globalSkillsEnabled}
                      onChange={(e) => setGlobalSkillsEnabled(e.target.checked)}
                    />
                    <span className="mcp-toggle-track" />
                  </label>
                </div>
                <p className="hint">
                  Also scan your home directory’s global skills folder (<code>~/.agents/skills</code>,
                  plus the Claude Code compatible <code>~/.claude/skills</code>), shared across all
                  projects. When off, only the current project’s skills are loaded. Applies from your
                  next message; typing <code>/skill:name</code> always works.
                </p>
              </div>

              {/* Installed global skills list */}
              <div className="settings-section-card" style={{ marginTop: '14px' }}>
                <div className="settings-section-head">
                  <span>Installed Global Skills</span>
                  <div className="settings-section-actions">
                    <button
                      type="button"
                      className="btn accent small"
                      onClick={openSkillForm}
                      title="Write a new SKILL.md into your global skills folder"
                    >
                      <PlusIcon size={12} /> New Skill
                    </button>
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void importSkillFiles()}
                      disabled={importingSkills}
                      title="Install a SKILL.md from a local file — picking a skill’s own SKILL.md lists its whole folder (references and scripts included) for you to confirm"
                    >
                      <ClipboardIcon size={12} />
                      {importingSkills ? 'Importing…' : 'Import from File'}
                    </button>
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void refreshGlobalSkills()}
                      disabled={loadingSkills}
                      title="Reload the global skills list"
                    >
                      <RefreshIcon size={12} className={loadingSkills ? 'spin-icon' : ''} />
                      {loadingSkills ? 'Loading…' : 'Reload'}
                    </button>
                  </div>
                </div>
                <p className="hint">
                  {globalSkillsEditable
                    ? 'These skills are stored in your app’s private folder and work across every project.'
                    : 'These skills are shared with other tools on this machine (for example Claude Code), so AnyBuff keeps the list read-only — change them in your file manager. Each skill is a folder containing a SKILL.md file.'}
                </p>

                {skillNotice && (
                  <div
                    className={`test-msg ${skillNotice.ok ? 'success' : 'fail'}`}
                    style={{ marginBottom: '8px' }}
                  >
                    {skillNotice.text}
                  </div>
                )}

                {/* New skill form (inline) */}
                {showSkillForm && (
                  <div className="settings-field-group" style={{ marginBottom: '12px' }}>
                    <div
                      style={{
                        border: '1px solid var(--border, rgba(128,128,128,0.35))',
                        borderRadius: 8,
                        padding: '12px'
                      }}
                    >
                      {skillFormError && <div className="test-msg fail">{skillFormError}</div>}
                      <div className="settings-field-group">
                        <label className="settings-field-label">Name</label>
                        <input
                          value={skillDraft.name}
                          onChange={(e) =>
                            setSkillDraft((d) => ({ ...d, name: e.target.value.trim() }))
                          }
                          placeholder="e.g. pdf-forms"
                          spellCheck={false}
                        />
                        <p className="hint">
                          Lowercase letters, digits, single hyphens — becomes the folder name
                          (<code>{skillDraft.name.trim() || 'your-skill'}/SKILL.md</code>).
                        </p>
                      </div>
                      <div className="settings-field-group">
                        <label className="settings-field-label">Description</label>
                        <input
                          value={skillDraft.description}
                          onChange={(e) =>
                            setSkillDraft((d) => ({ ...d, description: e.target.value }))
                          }
                          placeholder="One line: when should the agent use this skill?"
                        />
                      </div>
                      <div className="settings-field-group">
                        <label className="settings-field-label">Instructions (Markdown)</label>
                        <textarea
                          className="mcp-json-textarea"
                          value={skillDraft.body}
                          onChange={(e) => setSkillDraft((d) => ({ ...d, body: e.target.value }))}
                          rows={8}
                          spellCheck={false}
                        />
                      </div>
                      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                        <button
                          type="button"
                          className="btn ghost small"
                          onClick={() => setShowSkillForm(false)}
                          disabled={skillSaving}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn accent small"
                          onClick={() => void submitNewSkill()}
                          disabled={skillSaving}
                        >
                          {skillSaving ? 'Installing…' : 'Install Skill'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {globalSkills.length === 0 && !loadingSkills ? (
                  <div className="settings-empty-card">
                    <p>
                      {skillsError
                        ? `Could not load global skills: ${skillsError}`
                        : globalSkillsEditable
                          ? 'No global skills installed yet. Use New Skill, or Import from File — picking a skill’s own SKILL.md installs its whole folder, references and scripts included.'
                          : `No global skills found. Drop a <name>/SKILL.md folder into ~/.agents/skills, or use New Skill / Import from File — picking a skill’s own SKILL.md installs its whole folder, references and scripts included.`}
                    </p>
                  </div>
                ) : (
                  <div className="local-agent-list">
                    {globalSkills.map((s) => (
                      <div key={s.path} className="local-agent-card">
                        <div className="local-agent-card-header">
                          <div className="local-agent-title-box">
                            <div className="local-agent-icon-mark">
                              <NotePenIcon size={16} />
                            </div>
                            <div>
                              <div className="local-agent-name-row">
                                <strong className="local-agent-name">{s.name}</strong>
                                <span className="local-agent-scope-badge global">{s.root}</span>
                                {/* Provenance badge — ONLY for values this app
                                    writes (manual/file/github). Foreign SKILL.md
                                    `metadata.source` values (upstream URLs, repo
                                    names, arbitrary strings) must not be claimed
                                    as "created in AnyBuff" (skills review #7). */}
                                {s.provenance === 'github' || s.provenance === 'file' || s.provenance === 'manual' ? (
                                  <span
                                    className="local-agent-scope-badge global"
                                    title={
                                      s.provenance === 'github'
                                        ? 'Installed from GitHub'
                                        : s.provenance === 'file'
                                          ? 'Imported from a file'
                                          : 'Created in AnyBuff'
                                    }
                                  >
                                    {s.provenance === 'github'
                                      ? 'github'
                                      : s.provenance === 'file'
                                        ? 'imported'
                                        : 'created'}
                                  </span>
                                ) : null}
                              </div>
                              {s.description && <p className="local-agent-desc">{s.description}</p>}
                            </div>
                          </div>
                          <div className="local-agent-card-actions">
                            {globalSkillsEditable ? (
                              <>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => void startEditSkill(s)}
                                  title="Edit this skill"
                                >
                                  <EditIcon size={12} />
                                  <span>Edit</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost danger-hover small"
                                  onClick={() => setDeletingSkill(s)}
                                  title="Delete this skill"
                                >
                                  <TrashIcon size={12} />
                                  <span>Delete</span>
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn ghost small"
                                onClick={() => {
                                  // Browser preview has no bridge — no-op.
                                  if (typeof window.AnyBuff === 'undefined') return
                                  void window.AnyBuff.revealFile(s.path)
                                }}
                                title="Reveal SKILL.md in your file manager"
                              >
                                <FolderOpenIcon size={12} />
                                <span>Show in File Explorer</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="local-agent-card-footer">
                          <span className="local-agent-path-label">File:</span>
                          <code className="local-agent-filepath">{s.path}</code>
                          {/* Attachment count — only when there IS something
                              beyond SKILL.md, which is exactly the case an
                              import can silently get wrong. */}
                          {typeof s.fileCount === 'number' && s.fileCount > 1 ? (
                            <span
                              className="local-agent-files-badge"
                              title="SKILL.md plus references, scripts or assets in this skill folder"
                            >
                              {s.fileCount} files
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* From GitHub (skills plan P1/P2) — repo scan, whole-folder
                  install, and the optional rate-limit token field. */}
              <div className="settings-section-card" style={{ marginTop: '14px' }}>
                <div className="settings-section-head">
                  <span>From GitHub</span>
                </div>
                <p className="hint">
                  Install a whole skill folder — SKILL.md plus its references and assets — from a
                  public repository. The whole folder is installed — every file it contains, at
                  any size.
                </p>

                <div className="settings-field-group">
                  <label className="settings-field-label">Repository</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      value={githubRepoInput}
                      onChange={(e) => setGithubRepoInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !githubScanLoading) void scanGithubSkills()
                      }}
                      placeholder="owner/repo or github.com/owner/repo"
                      spellCheck={false}
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn accent small"
                      onClick={() => void scanGithubSkills()}
                      disabled={githubScanLoading}
                    >
                      {githubScanLoading ? 'Scanning…' : 'Scan'}
                    </button>
                  </div>
                </div>

                {githubScanError && <div className="test-msg fail">{githubScanError}</div>}
                {githubWarning && <div className="test-msg warn">{githubWarning}</div>}

                {githubScanned && !githubScanError && githubSkills.length === 0 && !githubWarning && (
                  <div className="settings-empty-card">
                    <p>No skill folders found (folders containing a SKILL.md file).</p>
                  </div>
                )}

                {githubSkills.length > 0 && (
                  <div className="local-agent-list">
                    {githubSkills.map((s) => (
                      <div key={s.path || '(repo-root)'} className="local-agent-card">
                        <div className="local-agent-card-header">
                          <div className="local-agent-title-box">
                            <div className="local-agent-icon-mark">
                              <NotePenIcon size={16} />
                            </div>
                            <div>
                              <div className="local-agent-name-row">
                                <strong className="local-agent-name">{s.name}</strong>
                                <span className="local-agent-scope-badge global">github</span>
                              </div>
                              <p className="local-agent-desc">
                                {s.path || 'repository root'} · {s.fileCount} file
                                {s.fileCount === 1 ? '' : 's'}
                              </p>
                            </div>
                          </div>
                          <div className="local-agent-card-actions">
                            <button
                              type="button"
                              className="btn accent small"
                              onClick={() => void downloadGithubSkillFromRepo(githubScannedRepo, s.path)}
                              disabled={githubDownloading !== null}
                              title="Download and install this skill folder"
                            >
                              {githubDownloading === s.path ? 'Downloading…' : 'Download'}
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 7. MCP Tools Tab */}
          {activeTab === 'mcp' && (
            <div className="settings-tab-content">
              <div className="settings-section-head">
                <span>Installed MCP Servers</span>
                <div className="settings-section-actions">
                  <button
                    className="btn ghost small"
                    onClick={() => void refreshMcpServers()}
                    disabled={loadingMcp}
                    title="Reload servers from app settings and .agents/mcp.json"
                  >
                    <RefreshIcon size={12} className={loadingMcp ? 'spin-icon' : ''} />
                    {loadingMcp ? 'Loading…' : 'Reload'}
                  </button>
                  <button
                    className="btn ghost small"
                    onClick={() => setShowMcpPresetPicker(true)}
                    title="Add a server from a template"
                  >
                    <LayersIcon size={12} /> Add from Preset
                  </button>
                  <button
                    className="btn ghost small"
                    onClick={() => openMcpJsonModal()}
                    title="Paste or edit raw mcp.json JSON"
                  >
                    <BoltIcon size={12} /> Import JSON
                  </button>
                  <button
                    className="btn accent small"
                    onClick={() => openMcpForm()}
                    title="Add a custom MCP server"
                  >
                    <PlusIcon size={12} /> Add Server
                  </button>
                </div>
              </div>
              <p className="hint">
                Servers here are connected automatically when a run starts. Servers discovered in{' '}
                <code>.agents/mcp.json</code> (project or home) appear read-only — toggle their enabled
                state and target agents from here.
              </p>

              {mcpNotice && (
                <div className={`test-msg ${mcpNotice.ok ? 'success' : 'fail'}`} style={{ marginBottom: '8px' }}>
                  {mcpNotice.text}
                </div>
              )}

              {loadingMcp && mcpServers.length === 0 ? (
                <div className="settings-empty-card">
                  <p>Loading MCP servers…</p>
                </div>
              ) : mcpServers.length === 0 ? (
                <div className="settings-empty-card">
                  <p>No MCP servers installed yet.</p>
                  <div className="settings-empty-actions">
                    <button type="button" className="btn ghost small" onClick={() => setShowMcpPresetPicker(true)}>
                      <LayersIcon size={12} /> Add from Preset
                    </button>
                    <button type="button" className="btn ghost small" onClick={() => openMcpJsonModal()}>
                      <BoltIcon size={12} /> Import JSON
                    </button>
                    <button type="button" className="btn accent small" onClick={() => openMcpForm()}>
                      <PlusIcon size={12} /> Add Server
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mcp-server-list">
                  {mcpServers.map((server) => {
                    const isApp = server.source === 'app'
                    const typeLabel = server.type.toUpperCase()
                    return (
                      <div key={server.id} className={`mcp-server-card ${server.enabled ? '' : 'disabled'}`}>
                        <div className="mcp-server-card-main">
                          <label className="mcp-server-toggle">
                            <input
                              type="checkbox"
                              checked={server.enabled}
                              onChange={(e) => void handleToggleMcpEnabled(server, e.target.checked)}
                              title={server.enabled ? 'Disable this server' : 'Enable this server'}
                            />
                            <span className="mcp-toggle-track" />
                          </label>
                          <div className="mcp-server-icon">
                            <ServerIcon size={17} />
                          </div>
                          <div className="mcp-server-info">
                            <div className="mcp-server-name-row">
                              <strong className="mcp-server-name">{server.name}</strong>
                              <span className={`mcp-type-badge ${server.type}`}>{typeLabel}</span>
                              {!isApp && <span className="mcp-source-badge">mcp.json</span>}
                              {server.hasSecrets && <span className="mcp-secrets-badge">🔒 keys stored</span>}
                            </div>
                            <div className="mcp-server-detail" title={server.type === 'stdio' ? server.command : server.url}>
                              {server.type === 'stdio'
                                ? `${server.command}${server.args && server.args.length > 0 ? ' ' + server.args.join(' ') : ''}`
                                : server.url}
                            </div>
                            {!isApp && server.filePath && (
                              <div className="mcp-server-filepath">
                                <code>{server.filePath}</code>
                              </div>
                            )}
                            <div className="mcp-agent-row">
                              <span className="mcp-agent-label">Agents:</span>
                              {mcpAgentOptions
                                .filter((id) => server.targetAgents.includes(id))
                                .map((id) => (
                                  <span key={id} className="mcp-agent-chip">{id}</span>
                                ))}
                              {server.targetAgents.filter((a) => !mcpAgentOptions.includes(a)).map((id) => (
                                <span key={id} className="mcp-agent-chip custom">{id}</span>
                              ))}
                            </div>
                          </div>
                          <div className="mcp-server-card-actions">
                            {isApp ? (
                              <>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => openMcpForm(server)}
                                  title="Edit this server"
                                >
                                  <EditIcon size={12} /> Edit
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost danger-hover small"
                                  onClick={() => setDeleteMcpConfirm(server)}
                                  title="Delete this server"
                                >
                                  <TrashIcon size={12} /> Delete
                                </button>
                              </>
                            ) : (
                              <span className="mcp-readonly-note" title="Defined in .agents/mcp.json — edit the file to change it">
                                Read-only
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* 7b. Model Capabilities Tab (ADR-27) */}
          {activeTab === 'capabilities' && <ModelCapabilitiesPanel />}

          {/* 8. Engine Diagnostics Tab (Android: on-device ring-buffer log) */}
          {activeTab === 'engine' && <EngineDiagnostics />}

          {/* 8b. Storage section (Android §4.6 direct-bind trial): AFA gate
              mirror + system-settings hop. Desktop never sees it (gated by
              the native bridge, same pattern as the Engine tab). */}
          {activeTab === 'engine' && <StorageAccessPanel />}

          {/* 9. About Tab */}
          {activeTab === 'about' && (
            <div className="settings-tab-content">
              <div className="settings-section-card about-card">
                <div className="about-hero">
                  <AppIcon size={64} className="about-logo" />
                  <div className="about-name">AnyBuff</div>
                  {appVersion && <span className="about-version-badge">v{appVersion}</span>}
                  <p className="hint">Build with any model, powered by a team of specialized agents.</p>
                </div>

                <div className="about-row">
                  <span className="settings-field-label">GitHub</span>
                  <a
                    className="about-link"
                    href={GITHUB_URL}
                    target="_blank"
                    rel="noreferrer"
                    title="Open the AnyBuff repository on GitHub"
                  >
                    <GitHubIcon size={13} />
                    <span>JasonMMIV/Anybuff</span>
                  </a>
                </div>

                <div className="about-row about-update-row">
                  <div className="about-update-info">
                    <span className="settings-field-label">Updates</span>
                    {updater.status === 'up-to-date' && (
                      <span className="about-status up-to-date">
                        <CheckCircleIcon size={13} /> You&rsquo;re up to date
                      </span>
                    )}
                    {updater.status === 'error' && <span className="about-status fail">{updater.message}</span>}
                    {updateCheckDisabled && updater.status === 'idle' && (
                      <span className="hint-inline">Update check is not enabled for this build.</span>
                    )}
                    {!updateCheckDisabled && (updater.status === 'idle' || updater.status === 'checking') && (
                      <span className="hint-inline">
                        {updater.status === 'checking' ? 'Checking…' : 'Background checks run every 4 hours.'}
                      </span>
                    )}
                    {updater.status === 'available' && (
                      <span className="hint-inline">
                        v{updater.version} available — downloading in background…
                      </span>
                    )}
                    {updater.status === 'downloading' && (
                      <span className="hint-inline">
                        Downloading v{updater.version}… {Math.round(updater.percent)}%
                      </span>
                    )}
                    {updater.status === 'downloaded' && (
                      <span className="about-status up-to-date">
                        <CheckCircleIcon size={13} /> v{updater.version || 'New version'} ready to install
                      </span>
                    )}
                  </div>
                  {updater.status === 'downloaded' ? (
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => void handleInstallUpdate()}
                      title="Quit AnyBuff and install the downloaded update"
                    >
                      Restart &amp; Install
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void handleCheckForUpdates()}
                      disabled={updater.status === 'checking'}
                      title="Check GitHub for a newer release"
                    >
                      <RefreshIcon size={12} className={updater.status === 'checking' ? 'spin-icon' : ''} />
                      {updater.status === 'checking' ? 'Checking…' : 'Check Update'}
                    </button>
                  )}
                </div>

                <div className="about-row">
                  <div className="about-update-info">
                    <span className="settings-field-label">System diagnostics</span>
                    <span className="hint-inline">CPU, memory, uptime &amp; tool subprocesses</span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={onOpenDiagnostics}
                    title="Open the standalone diagnostics panel"
                  >
                    Diagnostics
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Edit Custom Agent Modal */}
      {editingAgent && (
        <div className="modal-backdrop agent-editor-backdrop" onClick={() => !savingAgentCode && setEditingAgent(null)}>
          <div className="modal agent-editor-modal" onClick={(e) => e.stopPropagation()}>
            <div className="agent-editor-header">
              <div className="agent-editor-header-info">
                <div className="agent-editor-header-title">
                  <SpecialistIcon size={18} />
                  <span>Edit Custom Agent</span>
                  <span className="route-agent">{editingAgent.id}</span>
                </div>
                <code className="agent-editor-filepath">{editingAgent.filePath}</code>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => !savingAgentCode && setEditingAgent(null)}
                title="Close"
              >
                <XIcon size={15} />
              </button>
            </div>

            <div className="agent-editor-body">
              {agentEditError && <div className="test-msg fail">{agentEditError}</div>}
              <div className="agent-editor-code-container">
                <textarea
                  className="agent-editor-textarea"
                  value={editingAgent.content}
                  onChange={(e) => setEditingAgent({ ...editingAgent, content: e.target.value })}
                  placeholder="// TypeScript Agent Definition"
                  spellCheck={false}
                  autoFocus
                />
              </div>
            </div>

            <div className="agent-editor-footer">
              <span className="hint">Changes take effect immediately upon saving and reloading.</span>
              <div className="agent-editor-footer-actions">
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => setEditingAgent(null)}
                  disabled={savingAgentCode}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void handleSaveAgentCode()}
                  disabled={savingAgentCode}
                >
                  {savingAgentCode ? 'Saving…' : 'Save Agent'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Agent Confirmation Modal */}
      {deletingAgent && (
        <div className="modal-backdrop" onClick={() => !deletingInProgress && setDeletingAgent(null)}>
          <div className="modal agent-delete-modal" onClick={(e) => e.stopPropagation()}>
            <div className="agent-delete-header">
              <div className="agent-delete-title">
                <TrashIcon size={18} />
                <span>Delete Custom Agent</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => !deletingInProgress && setDeletingAgent(null)}
                title="Cancel"
              >
                <XIcon size={14} />
              </button>
            </div>
            <div className="agent-delete-body">
              <p>Are you sure you want to delete <strong>{deletingAgent.displayName}</strong> (<code>{deletingAgent.id}</code>)?</p>
              <p className="hint">This will permanently delete the agent definition file from your disk:</p>
              <code className="agent-delete-path">{deletingAgent.filePath}</code>
            </div>
            <div className="agent-delete-footer">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setDeletingAgent(null)}
                disabled={deletingInProgress}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => void handleConfirmDeleteAgent()}
                disabled={deletingInProgress}
              >
                {deletingInProgress ? 'Deleting…' : 'Delete Agent'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Preset Picker Modal */}
      {showPresetPicker && (
        <div className="modal-backdrop preset-modal-backdrop" onClick={() => setShowPresetPicker(false)}>
          <div className="preset-modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="preset-modal-header">
              <div className="preset-modal-title">
                <LayersIcon size={16} />
                <span>Choose Provider Preset</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setShowPresetPicker(false)}
                title="Close"
              >
                <XIcon size={14} />
              </button>
            </div>
            <p className="preset-modal-hint">
              Select a provider template to instantly preconfigure the Base URL, API type, and environment settings.
            </p>
            <div className="preset-grid">
              {PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="preset-card"
                  onClick={() => applyPreset(preset)}
                >
                  <div className="preset-card-head">
                    <span className="preset-card-label">{preset.label}</span>
                    <span className="preset-card-type">
                      {preset.type === 'anthropic-compatible' ? 'Anthropic' : 'OpenAI'}
                    </span>
                  </div>
                  <div className="preset-card-url" title={preset.baseURL}>
                    {preset.baseURL}
                  </div>
                  {preset.description && <div className="preset-card-desc">{preset.description}</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* MCP Server Add/Edit Modal */}
      {showMcpForm && mcpDraft && (
        <div className="modal-backdrop mcp-modal-backdrop" onClick={() => !mcpSaving && setShowMcpForm(false)}>
          <div className="modal mcp-form-modal" onClick={(e) => e.stopPropagation()}>
            <div className="mcp-form-header">
              <div className="mcp-form-title">
                <PlugIcon size={17} />
                <span>{editingMcp ? 'Edit MCP Server' : 'Add MCP Server'}</span>
                {editingMcp && <span className="route-agent">{editingMcp.name}</span>}
              </div>
              <div className="mcp-form-mode-toggle">
                <button
                  type="button"
                  className={`mcp-mode-btn ${mcpEditMode === 'form' ? 'active' : ''}`}
                  onClick={() => {
                    setMcpFormError(null)
                    // If the user edited JSON, re-parse it back into the form fields
                    if (mcpEditMode === 'json') {
                      try {
                        const parsed = parseMcpJsonToDraft(mcpJsonDraftText, mcpDraft.name)
                        setMcpDraft({
                          ...parsed,
                          id: mcpDraft.id,
                          enabled: mcpDraft.enabled,
                          targetAgents: mcpDraft.targetAgents
                        })
                      } catch (err) {
                        setMcpFormError(err instanceof Error ? err.message : String(err))
                        return // stay in JSON mode so the user can fix it
                      }
                    }
                    setMcpEditMode('form')
                  }}
                  title="Edit with fields"
                >
                  Form
                </button>
                <button
                  type="button"
                  className={`mcp-mode-btn ${mcpEditMode === 'json' ? 'active' : ''}`}
                  onClick={() => {
                    setMcpFormError(null)
                    // Keep the raw JSON editor in sync with the form fields
                    setMcpJsonDraftText(JSON.stringify(draftToMcpJson(mcpDraft), null, 2))
                    setMcpEditMode('json')
                  }}
                  title="Edit as raw mcp.json JSON"
                >
                  JSON
                </button>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setShowMcpForm(false)}
                title="Close"
              >
                <XIcon size={15} />
              </button>
            </div>

            <div className="mcp-form-body">
              {mcpFormError && <div className="test-msg fail">{mcpFormError}</div>}

              {mcpEditMode === 'json' ? (
                <div className="settings-field-group">
                  <label className="settings-field-label">Raw mcp.json (JSON)</label>
                  <p className="hint">
                    Paste or edit the server definition in mcp.json syntax — the same format Claude
                    Code / Cursor use. The first server in the object is used.
                  </p>
                  <textarea
                    className="mcp-json-textarea"
                    value={mcpJsonDraftText}
                    onChange={(e) => setMcpJsonDraftText(e.target.value)}
                    spellCheck={false}
                    placeholder={'{\n  "my-server": {\n    "command": "npx",\n    "args": ["-y", "@upstash/context7-mcp"]\n  }\n}'}
                  />
                </div>
              ) : (
                <>

              <div className="settings-field-group">
                <label className="settings-field-label">Server Name</label>
                <input
                  value={mcpDraft.name}
                  onChange={(e) => updateMcpDraft({ name: e.target.value })}
                  placeholder="e.g. context7, github"
                  spellCheck={false}
                />
              </div>

              <div className="settings-field-group">
                <label className="settings-field-label">Transport</label>
                <CustomSelect
                  value={mcpDraft.type}
                  onChange={(val) => updateMcpDraft({ type: val as McpServerType })}
                  fullWidth
                  options={[
                    { value: 'stdio', label: 'stdio — local command (npx / uvx / node)' },
                    { value: 'http', label: 'HTTP — remote URL' },
                    { value: 'sse', label: 'SSE — remote URL' }
                  ]}
                />
              </div>

              {mcpDraft.type === 'stdio' ? (
                <>
                  <div className="settings-field-group">
                    <label className="settings-field-label">Command</label>
                    <input
                      value={mcpDraft.command ?? ''}
                      onChange={(e) => updateMcpDraft({ command: e.target.value })}
                      placeholder="npx / uvx / node"
                      spellCheck={false}
                    />
                  </div>
                  <div className="settings-field-group">
                    <label className="settings-field-label">Arguments</label>
                    <input
                      value={(mcpDraft.args ?? []).join(' ')}
                      onChange={(e) =>
                        updateMcpDraft({
                          args: e.target.value.split(/\s+/).filter(Boolean)
                        })
                      }
                      placeholder="-y @upstash/context7-mcp"
                      spellCheck={false}
                    />
                  </div>
                </>
              ) : (
                <div className="settings-field-group">
                  <label className="settings-field-label">URL</label>
                  <input
                    value={mcpDraft.url ?? ''}
                    onChange={(e) => updateMcpDraft({ url: e.target.value })}
                    placeholder="https://mcp.example.com/mcp"
                    spellCheck={false}
                  />
                </div>
              )}

              {/* env / headers / params rows */}
              {mcpDraft.type === 'stdio' && (
                <McpKvEditor
                  label="Environment Variables"
                  hint="Use $VAR_NAME to reference an environment variable; any other value is stored encrypted (DPAPI)."
                  values={mcpDraft.env ?? {}}
                  onAdd={addMcpEnvRow}
                  onRename={(oldK, newK) => renameMcpRow('env', oldK, newK)}
                  onValue={(k, v) => updateMcpDraft({ env: { ...(mcpDraft.env ?? {}), [k]: v } })}
                  onRemove={(k) => removeMcpRow('env', k)}
                />
              )}
              {mcpDraft.type !== 'stdio' && (
                <McpKvEditor
                  label="Headers"
                  hint="HTTP headers, e.g. Authorization. Use $VAR_NAME for env refs; other values are stored encrypted."
                  values={mcpDraft.headers ?? {}}
                  onAdd={addMcpHeaderRow}
                  onRename={(oldK, newK) => renameMcpRow('headers', oldK, newK)}
                  onValue={(k, v) => updateMcpDraft({ headers: { ...(mcpDraft.headers ?? {}), [k]: v } })}
                  onRemove={(k) => removeMcpRow('headers', k)}
                />
              )}
              {mcpDraft.type !== 'stdio' && (
                <McpKvEditor
                  label="Query Params"
                  hint="Optional URL query parameters."
                  values={mcpDraft.params ?? {}}
                  onAdd={addMcpParamRow}
                  onRename={(oldK, newK) => renameMcpRow('params', oldK, newK)}
                  onValue={(k, v) => updateMcpDraft({ params: { ...(mcpDraft.params ?? {}), [k]: v } })}
                  onRemove={(k) => removeMcpRow('params', k)}
                />
              )}
                </>
              )}

              <div className="settings-field-group">
                <label className="settings-field-label">Expose to Agents</label>
                <p className="hint">
                  The server's tools become available to the selected agents (as{' '}
                  <code>{'<server>__<tool>'}</code>).
                </p>
                <div className="mcp-agent-picker">
                  {mcpAgentOptions.map((id) => (
                    <label
                      key={id}
                      className={`mcp-agent-option ${mcpDraft.targetAgents.includes(id) ? 'selected' : ''}`}
                    >
                      <input
                        type="checkbox"
                        checked={mcpDraft.targetAgents.includes(id)}
                        onChange={() =>
                          updateMcpDraft({
                            targetAgents: mcpDraft.targetAgents.includes(id)
                              ? mcpDraft.targetAgents.filter((a) => a !== id)
                              : [...mcpDraft.targetAgents, id]
                          })
                        }
                      />
                      <span>{id}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>

            <div className="mcp-form-footer">
              {mcpTestResult && (
                <span className={`mcp-test-result ${mcpTestResult.ok ? 'ok' : 'fail'}`}>
                  {mcpTestResult.text}
                </span>
              )}
              <button
                type="button"
                className="btn ghost"
                onClick={() => void handleTestMcp()}
                disabled={mcpTesting}
                title="Try connecting to this server and list its tools"
              >
                <BoltIcon size={13} />
                {mcpTesting ? 'Testing…' : 'Test'}
              </button>
              <button type="button" className="btn ghost" onClick={() => setShowMcpForm(false)} disabled={mcpSaving}>
                Cancel
              </button>
              <button type="button" className="btn primary" onClick={() => void handleSaveMcp()} disabled={mcpSaving}>
                {mcpSaving ? 'Saving…' : editingMcp ? 'Save Changes' : 'Add Server'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MCP Preset Picker Modal */}
      {showMcpPresetPicker && (
        <div className="modal-backdrop preset-modal-backdrop" onClick={() => setShowMcpPresetPicker(false)}>
          <div className="preset-modal-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="preset-modal-header">
              <div className="preset-modal-title">
                <LayersIcon size={16} />
                <span>Add MCP Server from Template</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setShowMcpPresetPicker(false)}
                title="Close"
              >
                <XIcon size={14} />
              </button>
            </div>
            <p className="preset-modal-hint">
              Pick a template to prefill the server config, then adjust before saving.
            </p>
            <div className="preset-grid">
              {MCP_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="preset-card"
                  onClick={() => openMcpForm(null, preset)}
                >
                  <div className="preset-card-head">
                    <span className="preset-card-label">{preset.label}</span>
                    <span className="preset-card-type">{preset.type.toUpperCase()}</span>
                  </div>
                  {preset.type === 'stdio' ? (
                    <div className="preset-card-url" title={`${preset.command} ${(preset.args ?? []).join(' ')}`}>
                      {preset.command} {(preset.args ?? []).join(' ')}
                    </div>
                  ) : (
                    <div className="preset-card-url" title={preset.url}>
                      {preset.url}
                    </div>
                  )}
                  {preset.description && <div className="preset-card-desc">{preset.description}</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* MCP JSON Import Modal */}
      {showMcpJsonModal && (
        <div className="modal-backdrop mcp-modal-backdrop" onClick={() => setShowMcpJsonModal(false)}>
          <div className="modal mcp-json-import-modal" onClick={(e) => e.stopPropagation()}>
            <div className="mcp-form-header">
              <div className="mcp-form-title">
                <BoltIcon size={17} />
                <span>Import MCP Server from JSON</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setShowMcpJsonModal(false)}
                title="Close"
              >
                <XIcon size={15} />
              </button>
            </div>
            <div className="mcp-form-body">
              {mcpFormError && <div className="test-msg fail">{mcpFormError}</div>}
              <p className="hint">
                Paste mcp.json syntax — a single server, a named server object, or a full{' '}
                <code>mcpServers</code> map. The first server found opens the edit form.
              </p>
              <textarea
                className="mcp-json-textarea"
                value={mcpJsonText}
                onChange={(e) => setMcpJsonText(e.target.value)}
                spellCheck={false}
                placeholder={'{\n  "context7": {\n    "command": "npx",\n    "args": ["-y", "@upstash/context7-mcp"]\n  }\n}'}
                autoFocus
              />
            </div>
            <div className="mcp-form-footer">
              <button type="button" className="btn ghost" onClick={() => setShowMcpJsonModal(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => void handleImportMcpJson()}
                disabled={!mcpJsonText.trim()}
              >
                <BoltIcon size={13} /> Import
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete MCP Server Confirmation Modal */}
      {deleteMcpConfirm && (
        <div className="modal-backdrop" onClick={() => !mcpDeleteInProgress && setDeleteMcpConfirm(null)}>
          <div className="modal agent-delete-modal" onClick={(e) => e.stopPropagation()}>
            <div className="agent-delete-header">
              <div className="agent-delete-title">
                <TrashIcon size={18} />
                <span>Delete MCP Server</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => !mcpDeleteInProgress && setDeleteMcpConfirm(null)}
                title="Cancel"
              >
                <XIcon size={14} />
              </button>
            </div>
            <div className="agent-delete-body">
              <p>
                Are you sure you want to remove <strong>{deleteMcpConfirm.name}</strong>?
              </p>
              {deleteMcpConfirm.hasSecrets && (
                <p className="hint">Stored API keys for this server will also be deleted.</p>
              )}
            </div>
            <div className="agent-delete-footer">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setDeleteMcpConfirm(null)}
                disabled={mcpDeleteInProgress}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => void handleDeleteMcp()}
                disabled={mcpDeleteInProgress}
              >
                {mcpDeleteInProgress ? 'Deleting…' : 'Delete Server'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Skill Modal (managed scope — Android; skills plan D6) */}
      {editingSkill && (
        <div
          className="modal-backdrop mcp-modal-backdrop"
          onClick={() => !editSaving && setEditingSkill(null)}
        >
          <div className="modal mcp-form-modal" onClick={(e) => e.stopPropagation()}>
            <div className="mcp-form-header">
              <div className="mcp-form-title">
                <NotePenIcon size={17} />
                <span>Edit Skill</span>
                <span className="route-agent">{editingSkill.name}</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setEditingSkill(null)}
                disabled={editSaving}
                title="Close"
              >
                <XIcon size={15} />
              </button>
            </div>
            <div className="mcp-form-body">
              {editError && <div className="test-msg fail">{editError}</div>}
              <div className="settings-field-group">
                <label className="settings-field-label">Name</label>
                <input value={editingSkill.name} disabled spellCheck={false} />
                <p className="hint">
                  The name is the folder name and cannot change here — deleting and reinstalling is
                  how you rename a skill.
                </p>
              </div>
              <div className="settings-field-group">
                <label className="settings-field-label">Description</label>
                <input
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  placeholder="One line: when should the agent use this skill?"
                />
              </div>
              <div className="settings-field-group">
                <label className="settings-field-label">Instructions (Markdown)</label>
                <textarea
                  className="mcp-json-textarea"
                  value={editBody}
                  onChange={(e) => setEditBody(e.target.value)}
                  rows={12}
                  spellCheck={false}
                />
              </div>
            </div>
            <div className="mcp-form-footer">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setEditingSkill(null)}
                disabled={editSaving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn accent"
                onClick={() => void saveSkillEdit()}
                disabled={editSaving}
              >
                {editSaving ? 'Saving…' : 'Save Skill'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Skill Confirmation Modal (managed scope — Android) */}
      {deletingSkill && (
        <div
          className="modal-backdrop"
          onClick={() => !skillDeleting && setDeletingSkill(null)}
        >
          <div className="modal agent-delete-modal" onClick={(e) => e.stopPropagation()}>
            <div className="agent-delete-header">
              <div className="agent-delete-title">
                <TrashIcon size={18} />
                <span>Delete Skill</span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setDeletingSkill(null)}
                disabled={skillDeleting}
                title="Cancel"
              >
                <XIcon size={14} />
              </button>
            </div>
            <div className="agent-delete-body">
              <p>
                Delete <strong>{deletingSkill.name}</strong> and all of its files? Conversations
                will no longer be able to load this skill.
              </p>
              <p className="hint">
                <code>{deletingSkill.path}</code>
              </p>
            </div>
            <div className="agent-delete-footer">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setDeletingSkill(null)}
                disabled={skillDeleting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn danger"
                onClick={() => void confirmDeleteSkill()}
                disabled={skillDeleting}
              >
                {skillDeleting ? 'Deleting…' : 'Delete Skill'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Import Consent — folder preview and/or overwrite confirmation
          (create/import/github paths). Nothing is written before this. */}
      {skillOverwrite && (
        <div
          className="modal-backdrop"
          onClick={() => !skillOverwriteBusy && setSkillOverwrite(null)}
        >
          <div className="modal agent-delete-modal" onClick={(e) => e.stopPropagation()}>
            <div className="agent-delete-header">
              <div className="agent-delete-title">
                <AlertCircleIcon size={18} />
                <span>
                  {skillOverwrite.folders?.length
                    ? 'Install Whole Skill Folder?'
                    : 'Skill Already Exists'}
                </span>
              </div>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setSkillOverwrite(null)}
                disabled={skillOverwriteBusy}
                title="Cancel"
              >
                <XIcon size={14} />
              </button>
            </div>
            <div className="agent-delete-body">
              {skillOverwrite.folders?.length ? (
                <>
                  {/* Folder preview — the host wrote nothing until this is
                      answered, so the list IS what an install would create. */}
                  <p>
                    {skillOverwrite.folders.length === 1
                      ? `"${skillOverwrite.folders[0].name}" is a folder, not just a file. Installing brings all ${skillOverwrite.folders[0].fileCount} of its files:`
                      : `${skillOverwrite.folders.length} picks are folders. Installing brings every file in each of them:`}
                  </p>
                  {skillOverwrite.folders.map((f) => (
                    <div className="skill-folder-preview" key={f.name}>
                      <div className="skill-folder-preview-title">
                        <strong>{f.name}</strong>
                        <span className="local-agent-files-badge">{f.fileCount} files</span>
                      </div>
                      {/* Display cap only: the plan and the install stay whole,
                          a long list just scrolls instead of growing the modal. */}
                      <ul className="skill-folder-file-list">
                        {f.files.slice(0, 100).map((p) => (
                          <li key={p}>
                            <code>{p}</code>
                          </li>
                        ))}
                      </ul>
                      {f.files.length > 100 ? (
                        <p className="hint">…and {f.files.length - 100} more files.</p>
                      ) : null}
                      {f.warning ? <p className="hint">Skipped: {f.warning}</p> : null}
                    </div>
                  ))}
                  <p className="hint">
                    Links and .git / node_modules are never installed.
                    {skillOverwrite.willOverwrite
                      ? ' An existing skill with this name will be replaced.'
                      : ''}
                  </p>
                </>
              ) : (
                <>
                  <p>
                    {skillOverwrite.kind === 'import'
                      ? `${skillOverwrite.label} already exists in your global skills folder.`
                      : (
                        <>
                          A skill named <strong>{skillOverwrite.label}</strong> already exists.
                        </>
                      )}
                  </p>
                  <p className="hint">
                    {skillOverwrite.kind === 'github'
                      ? 'Overwriting replaces the existing skill folder with the downloaded one.'
                      : 'Overwriting replaces the existing SKILL.md file(s).'}
                  </p>
                </>
              )}
            </div>
            <div className="agent-delete-footer">
              <button
                type="button"
                className="btn ghost"
                onClick={() => setSkillOverwrite(null)}
                disabled={skillOverwriteBusy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn accent"
                onClick={() => void confirmSkillOverwrite()}
                disabled={skillOverwriteBusy}
              >
                {skillOverwriteBusy
                  ? 'Installing…'
                  : skillOverwrite.folders?.length
                    ? skillOverwrite.willOverwrite
                      ? 'Overwrite'
                      : 'Install'
                    : 'Overwrite'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Update Available Modal */}
      {pendingUpdate && (
        <div className="modal-backdrop" onClick={() => setPendingUpdate(null)}>
          <div className="modal update-modal" onClick={(e) => e.stopPropagation()}>
            <div className="update-modal-header">
              <SparklesIcon size={18} />
              <span>Update Available</span>
            </div>
            <div className="update-modal-body">
              <p>
                A new version <strong>v{pendingUpdate.latestVersion}</strong> is available
                {appVersion && (
                  <>
                    {' '}(current: <code>v{appVersion}</code>)
                  </>
                )}
                .
              </p>
              <p className="hint">
                Update now opens the GitHub release page in your browser, where you can download the
                latest release for your platform.
              </p>
            </div>
            <div className="update-modal-footer">
              <button type="button" className="btn ghost" onClick={() => setPendingUpdate(null)}>
                Later
              </button>
              <a
                className="btn primary"
                href={pendingUpdate.url}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  // Android WebView has no window.open / multiple-windows
                  // support: a target="_blank" anchor is a dead tap there.
                  // The native bridge's openExternal (http/https-validated
                  // NativeBridge.openExternal) is the shell's way out.
                  const native = (
                    window as unknown as { __ANYBUFF_NATIVE__?: { openExternal?: (url: string) => void } }
                  ).__ANYBUFF_NATIVE__
                  if (native?.openExternal) {
                    e.preventDefault()
                    native.openExternal(pendingUpdate.url)
                  }
                  setPendingUpdate(null)
                }}
              >
                <GitHubIcon size={13} /> Update now
              </a>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/** Key/value row editor for MCP env/headers/params (add, rename, remove). */
function McpKvEditor({
  label,
  hint,
  values,
  onAdd,
  onRename,
  onValue,
  onRemove
}: {
  label: string
  hint: string
  values: Record<string, string>
  onAdd: () => void
  onRename: (oldKey: string, newKey: string) => void
  onValue: (key: string, value: string) => void
  onRemove: (key: string) => void
}) {
  const entries = Object.entries(values)
  return (
    <div className="settings-field-group mcp-kv-editor">
      <div className="mcp-kv-head">
        <label className="settings-field-label">{label}</label>
        <button type="button" className="mini-btn" onClick={onAdd} title={`Add ${label.toLowerCase()} row`}>
          <PlusIcon size={11} />
        </button>
      </div>
      <p className="hint">{hint}</p>
      {entries.length === 0 && <p className="hint">No entries.</p>}
      {entries.map(([k, v]) => (
        <div key={k} className="mcp-kv-row">
          <div className="mcp-kv-inputs">
            <input
              className="mcp-kv-key"
              value={k}
              onChange={(e) => onRename(k, e.target.value)}
              placeholder="Key"
              spellCheck={false}
            />
            <input
              className="mcp-kv-value"
              type={v === MCP_SECRET_PLACEHOLDER ? 'password' : 'text'}
              // The stored secret never reaches the renderer: the sentinel value
              // stays in the draft (so save keeps it) while the field shows an
              // empty password input with an explanatory placeholder. Typing a
              // replacement value swaps in the new plaintext to be re-encrypted.
              value={v === MCP_SECRET_PLACEHOLDER ? '' : v}
              onChange={(e) => onValue(k, e.target.value)}
              placeholder={v === MCP_SECRET_PLACEHOLDER ? '•••••••• (stored — type to replace)' : 'value or $ENV_VAR'}
              spellCheck={false}
            />
          </div>
          <button type="button" className="mini-btn danger mcp-kv-del-btn" onClick={() => onRemove(k)} title="Remove row">
            <XIcon size={12} />
          </button>
        </div>
      ))}
    </div>
  )
}

/* ─── Engine diagnostics tab ────────────────────────────── */

/**
 * On-device engine diagnostics (Android): shows the Kotlin-side ring-buffer
 * log — boot stages, host stdout incl. crash lines, unexpected process exits,
 * auto-reboots and renderer WS lifecycle events. Written on-device so engine
 * drops can be diagnosed without adb.
 */
function EngineDiagnostics() {
  const [log, setLog] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState(false)
  const [shareError, setShareError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const tail = await window.AnyBuff.readEngineLog()
      setLog(
        tail && tail.trim().length > 0
          ? tail
          : 'No engine log yet — it fills as the engine boots, exits or reconnects.'
      )
    } catch (err) {
      setLog(`(failed to read engine log: ${err instanceof Error ? err.message : String(err)})`)
    } finally {
      setLoading(false)
    }
  }, [])

  /** Copy the loaded log tail to the clipboard (bug-report export). */
  const copyLog = useCallback(async () => {
    if (!log) return
    try {
      await navigator.clipboard.writeText(log)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard can be unavailable in WebView contexts — the Share button
      // (native share sheet) is the dependable path; surface that hint.
      setShareError('Copy failed — use Share Log instead.')
      setTimeout(() => setShareError(null), 4000)
    }
  }, [log])

  /** Hand the FULL log (not just the loaded tail) to the Android share
   *  sheet as a .txt file — the reliable export path (M-B4 diagnostics). */
  const shareLog = useCallback(async () => {
    setShareError(null)
    try {
      const res = await window.AnyBuff.shareEngineLog?.()
      if (!res?.ok) {
        setShareError(res?.error ?? 'Sharing is not supported in this shell.')
      }
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <div className="settings-tab-content">
      <div className="settings-section-head">
        <span>Engine Log</span>
        <div className="settings-section-actions">
          <button
            className="btn ghost small"
            onClick={() => void copyLog()}
            disabled={!log || loading}
            title="Copy the displayed log to the clipboard"
          >
            <ClipboardIcon size={12} />
            {copied ? 'Copied!' : 'Copy Log'}
          </button>
          <button
            className="btn ghost small"
            onClick={() => void shareLog()}
            disabled={loading}
            title="Share the full engine log as a .txt file (most reliable for bug reports)"
          >
            <ShareIcon size={12} />
            Share Log
          </button>
          <button
            className="btn ghost small"
            onClick={() => void refresh()}
            disabled={loading}
            title="Read the newest entries from the on-device log"
          >
            <RefreshIcon size={12} className={loading ? 'spin-icon' : ''} />
            {loading ? 'Reading…' : 'Refresh'}
          </button>
        </div>
      </div>
      <p className="hint">
        Ring buffer of engine boot stages, host output (incl. crash lines), unexpected process exits, auto-reboots and
        WebSocket reconnects. If the connection keeps dropping, this is the first place to look — use Share Log or
        Copy Log when reporting an issue.
      </p>
      {shareError && <p className="hint" style={{ color: 'var(--error, #ef4444)' }}>{shareError}</p>}
      <pre className="engine-log-box">{log || '…'}</pre>
    </div>
  )
}

/* ─── Storage access panel (§4.6 direct-bind trial) ────────── */

/**
 * Android-only mirror of the All-Files-Access gate. Shows the live state
 * (pushed by the shell on every activity resume via 'anybuff:storage-gate'),
 * a button that hops to the system AFA screen, and the trial's semantic
 * caveats (plan item 5: 語意差異明示). When AFA is off the folder picker
 * still works — it falls back to the copy flow, so this panel is guidance,
 * not a blocker.
 */
/** The Android shell's injected bridge, or null on desktop/preview (no
 *  storageStatus method) where the whole storage card is hidden. */
function storageBridge(): AnyBuffNativeBridge | null {
  if (typeof window === 'undefined') return null
  const native = (window as unknown as { __ANYBUFF_NATIVE__?: AnyBuffNativeBridge }).__ANYBUFF_NATIVE__
  return native?.storageStatus ? native : null
}

function StorageAccessPanel() {
  const [afaGranted, setAfaGranted] = useState<boolean | null>(null)
  const [paused, setPaused] = useState(false)
  const [binds, setBinds] = useState<Array<{ name: string; rawPath: string; exists: boolean }>>([])
  const [busy, setBusy] = useState(false)

  // Read the gate, the pause preference and the registry in one shot; the
  // shell re-pushes the gate on every activity resume (return from the
  // system settings screen re-verifies) and every mutation reloads.
  const loadStorageState = useCallback(async (): Promise<void> => {
    const native = storageBridge()
    if (!native) return
    const [status, list] = await Promise.all([native.storageStatus?.(), native.listDirectBinds?.()])
    setAfaGranted(!!status?.afaGranted)
    setPaused(!!status?.directPaused)
    setBinds(list?.binds ?? [])
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement.classList.contains('is-webview')) return
    if (!storageBridge()) return
    void loadStorageState()
    const onGate = (ev: Event): void => {
      const d = (ev as CustomEvent<{ granted?: boolean }>).detail
      if (d && typeof d === 'object') setAfaGranted(!!d.granted)
      void loadStorageState()
    }
    window.addEventListener('anybuff:storage-gate', onGate)
    return () => window.removeEventListener('anybuff:storage-gate', onGate)
  }, [loadStorageState])

  const openSettings = useCallback(async (): Promise<void> => {
    await storageBridge()?.openStorageSettings?.()
  }, [])

  // Mutations apply immediately: the shell restarts a live engine so the
  // mount-set changes take effect (the page then reloads with fresh state).
  const mutate = useCallback(
    async (run: () => Promise<unknown>): Promise<void> => {
      if (busy) return
      setBusy(true)
      try {
        await run()
        await loadStorageState()
      } finally {
        setBusy(false)
      }
    },
    [busy, loadStorageState],
  )

  // Desktop/preview have no storage bridge — hide the card entirely (it used
  // to sit at "Checking storage access…" forever there).
  if (!storageBridge()) return null

  return (
    <div className="settings-tab-content">
      <div className="settings-section-card about-card">
        <div className="settings-section-head">
          <span>Direct Folder Access</span>
          {afaGranted === true && <span className="about-version-badge">{paused ? 'paused' : 'on'}</span>}
          {afaGranted === false && <span className="about-version-badge">off</span>}
        </div>
        <p className="hint">
          With All-Files-Access granted, a picked project folder is opened in place (no copy) — including SD cards.
          Without it, folders are copied into the app's sandbox instead. Both paths work; the copy fallback never
          blocks you.
        </p>
        <p className="hint">
          In-place projects keep live files at their original location, but on-device limits apply: some builds
          (npm native modules) cannot execute from app storage, and node_modules symlinks may fail. These failures
          are counted in the engine log for the direct-access trial.
        </p>
        {afaGranted === true && (
          <button type="button" className="btn ghost small" onClick={() => void openSettings()}>
            Manage in system settings
          </button>
        )}
        {(afaGranted === true || paused) && (
          <>
            <label className="model-checkbox-row" style={{ marginTop: '10px' }}>
              <input
                type="checkbox"
                checked={paused}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.checked
                  void mutate(async () => {
                    await storageBridge()?.setDirectPaused?.(next)
                  })
                }}
              />
              <span className="model-checkbox-label">Pause in-place access</span>
            </label>
            <p className="hint">
              When paused, picks are copied into the sandbox instead and in-place projects go dormant. Nothing is
              deleted — resuming brings them back. To revoke the permission itself, turn it off in Android system
              settings.
            </p>
          </>
        )}
        {afaGranted === false && (
          <button type="button" className="btn ghost small" onClick={() => void openSettings()}>
            Grant All-Files-Access
          </button>
        )}
        {afaGranted === null && <p className="hint">Checking storage access…</p>}
        {binds.length > 0 ? (
          <div>
            <div className="settings-section-head" style={{ marginTop: '14px' }}>
              <span>In-place projects</span>
              {binds.length > 1 && (
                <button
                  type="button"
                  className="btn ghost small"
                  disabled={busy}
                  onClick={() =>
                    void mutate(async () => {
                      await storageBridge()?.clearDirectBinds?.()
                    })
                  }
                >
                  Remove all
                </button>
              )}
            </div>
            {afaGranted === false && (
              <p className="hint">Inactive while All-Files-Access is off — you can still clean entries up here.</p>
            )}
            {binds.map((b) => (
              <div
                key={b.name}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  marginTop: '10px',
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>{b.name}</div>
                  <div className="hint" style={{ margin: 0, wordBreak: 'break-all' }} title={b.rawPath}>
                    {b.rawPath}
                  </div>
                  {!b.exists && <span className="about-version-badge">missing</span>}
                </div>
                <button
                  type="button"
                  className="btn ghost small"
                  disabled={busy}
                  onClick={() =>
                    void mutate(async () => {
                      await storageBridge()?.removeDirectBind?.(b.name)
                    })
                  }
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        ) : (
          afaGranted !== null && <p className="hint">No in-place projects.</p>
        )}
      </div>
    </div>
  )
}
