/**
 * AnyBuff host-channel registry (ADR-21 / M-A2).
 *
 * Single source of truth for the *business* channel names the renderer can
 * invoke on the host. The Electron shell (ipcMain.handle) and the WebSocket
 * host (server/ws-server.ts) both dispatch against this same registry, so the
 * desktop preload and the Phase-B Android WebView stay in lockstep.
 *
 * Shell-only channels (window controls, folder/file dialogs, theme, updater,
 * app version) are intentionally NOT listed here — they belong to the Electron
 * shell (M-A4 keeps them in desktop/src/main).
 */

export const CHANNELS = [
  // App state
  'getState',
  'saveSettings',
  'fetchModels',
  // ADR-27 model capabilities — user-maintained ladders + provenance listing
  'listModelCapabilities',
  'saveModelCapability',
  // ADR-27 MC-2.1 — interactive two-round reasoning-effort probe
  'probeReasoningEffort',
  'listProbeSamples',
  'clearProbeSamples',
  // #15 /diagnostics — process snapshot (CPU/memory/uptime/children)
  'getDiagnostics',
  // Projects & tasks
  'listProjects',
  'saveCwd',
  'touchProject',
  'getTaskView',
  'setTaskSelection',
  'deleteTask',
  'renameTask',
  'generateTaskTitle',
  'removeProject',
  'trimTaskLastTurn',
  // Conversation fork (branch): copy the transcript up to a message into a new task
  'forkTask',
  // Sidebar Move: re-home a conversation in another project
  'moveTask',
  'searchHistory',
  // Runs
  'runPrompt',
  'sendNow',
  'abort',
  'approvalResponse',
  'respondAskUser',
  // #9 Bash mode (!command)
  'runBashCommand',
  // MCP servers
  'listMcpServers',
  'saveMcpServer',
  'deleteMcpServer',
  'updateMcpServerSettings',
  'testMcpServer',
  // Custom agents & skills
  'listLocalAgents',
  'listMentionAgents',
  'createLocalAgent',
  'deleteLocalAgent',
  'readLocalAgentFile',
  'saveLocalAgentFile',
  'listSkills',
  'readSkillFile',
  // Skills page (skills plan D3) — global-skills list/install/edit/delete
  'listGlobalSkills',
  'createSkill',
  'importSkillFile',
  'saveSkillFile',
  'deleteSkill',
  // GitHub download (skills plan P1)
  'listGithubSkills',
  'downloadGithubSkill',
  // File system / git
  'listFiles',
  'listDir',
  'readFile',
  // Gap #14 floating preview: text ≤ 4MB, images ≤ 8MB (base64)
  'readFileData',
  'pathInfo',
  'gitBranch',
  'gitDiff',
  'gitAccept',
  'gitRevert',
  'projectName',
] as const

export type HostChannel = (typeof CHANNELS)[number]

export function isHostChannel(name: string): name is HostChannel {
  return (CHANNELS as readonly string[]).includes(name)
}

/**
 * Envelope for WS requests/responses. Electron IPC skips the envelope (the IPC
 * channel name carries the routing), but the WS protocol needs it.
 */
export interface WsRequest {
  /** Monotonic client-generated id echoed back in the response. */
  id: number
  channel: HostChannel
  /** Arguments array (positional, matching each handler's signature). */
  args: unknown[]
}

export interface WsResponse {
  id: number
  ok: boolean
  /** Result when ok. On failure: the full failure envelope when the handler
   *  returned extra fields (host-ws merges it; e.g. createSkill's `exists`),
   *  otherwise just `error` below. */
  result?: unknown
  error?: string
}

/** Outbound host event pushed to subscribed renderers (WS `event` frames). */
export interface WsEventFrame {
  event: 'event'
  payload: import('../contracts/types').UiEvent
}
