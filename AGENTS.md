# AnyBuff — agent guide

Freebuff engine + minimal local-first BYOK layer + shared `packages/host-core`
+ thin Electron (Windows) & Kotlin/proot-Node (Android) shells.
See `AnyBuff 專案全貌與維護者指南.md` for detailed architecture, ADRs, and
upstream sync notes.

## Rules

- **Upstream syncability**: keep `@codebuff/*` names/paths and
  `common/src/constants/freebuff-*.ts`; never bulk-rename (especially
  case-insensitive PowerShell `-replace`). Upstream sync is a snapshot overlay,
  not `git merge`.
- **Strip, don't suppress**: provider compat layers may strip rejected
  parameters, never suppress native reasoning (no `thinking:{type:'disabled'}`
  or `enable_thinking:false`).
- **Keys stay out of `process.env`**: shells decrypt via `SecretStore` →
  `apiKeyOverrides`; any spawned child process must scrub env via
  `sdk/src/impl/env-sanitize.ts`.
- **Atomic writes**: persist app config/state via
  `packages/host-core/src/files/atomic-write.ts` (host) or
  `sdk/src/provider-config.ts` (SDK); never pre-delete targets.
- **Shared host boundary**: `packages/host-core/` must never import Electron.
  Add business channels in `packages/host-core/src/channels/` so Desktop and
  Android both get them.
- **Ignore `cli/`**: reference only, excluded from the build.
- **Plan docs stay local-only**: never commit or `git add -f` local plan docs
  (`*計畫*`, `*計劃*`, `PLAN.md`, `*-plan.md`, `plans/`).
- **Docs stay evergreen, not changelogs**: keep `AnyBuff 專案全貌與維護者指南.md`
  limited to current architecture, invariants, and upstream divergences — no
  version diaries or per-PR changelogs (use git log); edit existing sections in
  place and remove obsolete claims.

## Build & verify

```powershell
# Editing sdk/, packages/*, or common/ requires BOTH in order
# (host-core/dist bundles @codebuff/sdk & common for Desktop and Android):
bun run build:sdk
bun run build:host-core          # alone suffices for host-core / bundled-agents edits
bun run ci                       # check:plan-docs + builds + typechecks + test:host-core
bun --cwd desktop run test       # desktop tests
bun test --cwd <pkg> <path>      # targeted tests (sdk, packages/agent-runtime, common)
bun run scripts/generate-desktop-agents.ts   # after agents/ edits or upstream sync
```

Launch Desktop dev via root `bun run dev` (seeds `NEXT_PUBLIC_*` from
`desktop/env-defaults.json` before ESM load; update that file when adding
`NEXT_PUBLIC_*` vars).
