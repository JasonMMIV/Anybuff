# AnyBuff — agent guide

AnyBuff = upstream Freebuff architecture + a minimal local-first BYOK layer +
an Electron desktop shell. Read "AnyBuff 專案全貌與維護者指南.md" (§2 non-negotiables,
§4 ADRs, §5 maintenance ledger, §8 appendices) before making architectural changes.

## Non-negotiables

- **Upstream mergeability**: internal packages keep `@codebuff/*` names. Never
  bulk-rename symbols/paths; PowerShell `-replace` is case-insensitive and has
  already caused three regressions (see git log "Review round 1").
- **只清除、不抑制** (ADR-10): provider compat layers may strip parameters an
  endpoint rejects; they must never actively suppress native reasoning
  (no `thinking:{type:'disabled'}` injection).
- **Keys never enter process.env** (ADR-12): Desktop decrypts →
  `apiKeyOverrides` → SDK injection channel. Child processes get scrubbed env
  (`impl/env-sanitize.ts`). Don't add new spawns that bypass it.
- **Atomic writes** (ADR-13): unique same-dir temp + fsync +
  rename-replace; never pre-delete targets; preserve old file on failure.
  SDK side: `provider-config.ts`. Host side (shared desktop+Android):
  `packages/host-core/src/files/atomic-write.ts`.
- **Compat rules have expiry dates** (§2 non-negotiable #5): verify against live vendor
  behavior before touching the deepseek/glm tool_choice list, the stop-strip
  defaults, the DeepSeek reasoning_content backfill (ADR-26 — empty-string
  acceptance verified 2026-09-12 against vendor docs + LiteLLM PR #26660), or
  the verified reasoning-effort ladders in
  `sdk/src/impl/reasoning-effort.ts` (ADR-25 — every row carries `verifiedAt`; keep
  `requestMap` aligned with the vendor's documented requested→actual table);
  observability logs use the `[anybuff-compat]` prefix.
- **Catalog is read-only** (ADR-31): models.dev facts are a default data layer,
  never written back to settings/`anybuff.json`. `modelCapabilities` stays the
  only user declaration surface; A2 overflow learning is the only durable
  capability write. Logs use `[anybuff-catalog]`.
- **Reasoning wire dialects never inhibit** (ADR-32): `*.none` writes no key —
  never `thinking:{type:'disabled'}`, never `enable_thinking:false`. OpenAI
  `auto` must stay byte-identical (body-composition test). Anthropic `auto` is
  the deliberate exception: it now sends `output_config.effort` instead of
  being silently stripped by the SDK schema.
- **Plan documents are local-only**: developer plan/working documents (e.g.
  `*計畫*.md`, `*計劃*.md`, `PLAN.md`, `*-plan.md`, `plans/`) must never be
  committed or pushed. They are gitignored; never `git add -f` them. A tracked
  pre-commit hook (enable once with `git config core.hooksPath .githooks`)
  blocks staged plan docs, and `bun run check:plan-docs` audits tracked files.
  If one slips in, untrack it with `git rm --cached` instead of committing it.

## Build & verify loop

```powershell
bun install                 # after workspace/package.json changes
bun run build:sdk           # REQUIRED after sdk|packages|common edits (desktop consumes dist/)
bun run build:host-core     # REQUIRED after packages/host-core OR packages/agent-runtime edits (desktop imports the host-core dist, which bundles the SDK)
bun run typecheck:host-core
bun --cwd desktop run typecheck
bun run test:host-core      # host-core channel/WS contract tests
cd sdk && bun test src/impl/__tests__ src/__tests__/followups-policy.test.ts
cd packages/agent-runtime && bun test src/__tests__/web-search-local.test.ts

# models.dev catalog snapshot (ADR-31) — quarterly / on a new-model report:
bun run sync:model-catalog            # fetch → project → write (size-capped)
bun run sync:model-catalog --check    # preset + reasoning-seed drift report
```

Desktop dev: root `bun run dev` → routes through
`desktop/scripts/dev-launcher.mjs`, which MUST seed the NEXT_PUBLIC_* env
defaults before electron-vite boots (ESM evaluates external deps before any
module body; an in-bundle shim cannot satisfy common/env validation).

## Architecture map

- `sdk/src/provider-config.ts` — anybuff.json schema/loader/router/writer
  (modes→agents→defaultModel routing, capabilities, presets, atomic writers).
- `sdk/src/impl/model-provider.ts` — BYOK resolution + keyMap injection
  (`setProviderApiKeyOverrides`) + compat rules v1.3 (§9.2.1 verification table).
- `sdk/src/impl/llm.ts` — two-tier retry/failover (§9.1), zero-output gate via
  StreamAttemptFlags {content, toolCall, reasoning}, pricing cost fallback,
  reasoningEffort namespace injection.
- `sdk/src/impl/local-database.ts` — hosted-backend stubs; run.ts imports from
  here, never from impl/database.ts.
- `sdk/src/tools/read-url.ts` — `read_url` execution: HTTP fetch + HTML/JSON/
  Markdown extraction, PDF text extraction (`pdf-text.ts`, unpdf/pdf.js, magic
  byte beats content-type), local headless Chrome/Edge DOM rendering for SPA
  shells (`headless-browser.ts`), and keyed provider extract escalation
  (`web-fetch-providers.ts`). Local rendering wins; providers are the
  Android/offline fallback (ADR-39).
- `sdk/src/impl/model-catalog.ts` — PURE models.dev projection/index/lookup
  (compact tuple codec, provider host matching, provider-name/`-free`/vendor
  fallback ladder, gateway-limit overlay; ambiguity stays fail-loud). Never
  imports fs/network.
- `sdk/src/impl/model-catalog-hydration.ts` — the runtime: memory → disk cache →
  build-time snapshot, ETag/single-flight refresh, `configureModelCatalogCache`
  seam (host-core injects `dataDir` + `writeFileAtomic`). Also owns the
  provider-scoped in-memory facts registry fed by `fetchModels` (`GET /models`
  context/output); never persisted to settings.
- `sdk/src/impl/model-catalog-snapshot.ts` — GENERATED build artefact; run
  `bun run sync:model-catalog` (never hand-edit, ~1 MB budget).
- `sdk/src/impl/reasoning-wire.ts` — ADR-32 named dialects: ownership-based
  OpenAI body writer + Anthropic provider-option builder; `auto` identity.
- `packages/host-core/` — headless host business logic shared by the Electron
  desktop shell and (Phase B) the Android proot-Node shell (ADR-21). Never
  imports Electron; shells inject HostPaths/SecretStore/EventSink via
  `installHostEnv()` (`src/env.ts`, `src/events.ts`). Key modules (moved from
  desktop/src/main):
  - `src/run/start-run.ts` — run lifecycle, approval gate wiring,
    SILENT_AGENT_TYPES (context-pruner hidden), followups policy via SDK.
  - `src/settings/settings.ts` — DPAPI-mandatory key storage behind the
    SecretStore seam (ADR-11), getProviderApiKeyOverrides, self-healing
    model-id normalization.
  - `src/channels/` — channel registry + dispatcher (single source of truth
    for the AnyBuff:* business channels), `src/server/ws-server.ts` WS host.
- `desktop/src/main/host-bridge.ts` — Electron shell adapter: installs the
  host env (app.getPath + safeStorage), attaches the window EventSink, and
  registers ipcMain.handle over host-core CHANNELS (M-A4). `index.ts` keeps
  only window/dialog/updater/theme shell handlers.
- `scripts/generate-desktop-agents.ts` — regenerates the bundled agents into
  `packages/host-core/src/agents/bundled-agents.ts` (ADR-21: single artifact
  consumed by desktop + Android); bakes tool-surface patches
  (run_terminal_command/web_search/code_search on base family), prompt
  discipline, and the AnyBuff prompt scrub (gravity_index
  copy + Codebuff/Freebuff meta removed, ADR-19). base-chat is re-bundled as
  the AnyBuff Chat root — UI mode 'chat' → AGENT_ID_FOR_MODE['chat'] =
  'base-chat' (see host-core/src/run/start-run.ts) — with a lightweight
  no-filesystem tool surface (web_search/read_url/render_ui/spawn_agents) and
  rewritten Buffy prompts (patch #7). Re-run it after every upstream agents/
  sync.
  **Never graft think_deeply / update_subgoal onto any agent.** They are in
  `TOOLS_WHICH_WONT_FORCE_NEXT_STEP`, so a lone call ends the turn (upstream
  commit 97178a8d6) — that rule is upstream-intentional but the base family was
  never given either tool, so grafting one strands the user mid-task. Upstream's
  own agent definitions never grant them.

## Known debts (do not silently re-add)

- `cli/` source is on disk but out of the build graph (not maintained).
- Hosted-semantics tests are skipped or rewritten-as-local
  (`it.skip` blocks in sdk tests carry context).
- Fork's ChatGPT/Codex OAuth, harness services, PTD tiers were intentionally
  not ported — do not reintroduce without an ADR.

## Registered divergence: tagged run params (ADR-24)

`buildUserMessageContent` (packages/agent-runtime/src/util/messages.ts) — the
first agent-runtime edit after ADR-22's context-pruner divergence.
Host run params (e.g. P1 B3 `maxContextLength`) were being serialized verbatim
into the USER_PROMPT message, where models/subagents read them as user speech.
AnyBuff now serializes them inside a `<system>Structured run parameters…</system>`
block so they read as metadata, and both copies of `buildKnowledgeBlock`
(agents/context-pruner.ts + packages/agent-runtime/src/compact-history.ts, kept
in lockstep by the parity test) strip exactly that anchored block before picking
the Goal. Full write-up: maintenance guide ADR-24.

- Upstream sync (snapshot overlay — the repos share no git history) touching `util/messages.ts` or either `buildKnowledgeBlock`
  must re-apply these patches by hand (ADR-22/24 merge discipline); if upstream
  moves params out of the user message, drop the tag + strip.
- Re-run `bun scripts/generate-desktop-agents.ts` after touching
  agents/context-pruner.ts (the bundle bakes a copy of it).

## Registered divergence: no Codebuff commit footer (ADR-36)

`common/src/tools/params/tool/run-terminal-command.ts` — `gitCommitGuidePrompt`
no longer asks the model to append `Generated with Codebuff` /
`Co-Authored-By: Codebuff` to commits, and the tool example no longer shows that
footer. AnyBuff commits belong to the user, not the upstream brand.
`common/src/tools/params/tool/__tests__/run-terminal-command-commit-guide.test.ts`
locks this; upstream syncs touching the file must re-apply the removal.

## Registered divergence: resume-time user-prompt suppression (ADR-45)

`packages/agent-runtime/src/run-agent-step.ts` — `hasUserMessage` honors a new
`suppressRootUserPrompt` run option (threaded through `sdk/src/run.ts`):
a host resume whose restored history already carries the turn's USER_PROMPT
appends nothing, instead of duplicating the prompt (plus a params-only ghost
message) on every auto-retry. The flag must never reach subagent spawns —
params-only runs (basher, context-pruner) receive their input through that
params-only user message, and `agents/context-pruner.ts` handleSteps deletes
the last USER_PROMPT when params are present, so a suppressed pruner run
would delete the parent's real prompt. Upstream syncs touching
`hasUserMessage` / the `loopAgentSteps` signature must re-apply the flag;
see the maintainer guide §4 ADR-45 for the full contract.
