# Upstream turn-progress / max-steps design (ported 2026-12-01)

Source: freebuff `upstream/main` as fetched 2026-12-01 (`c21711ade`); core design introduced in `5ea2df6b7` (2026-11-01).

## Semantics now in AnyBuff

- Root turn default `MAX_AGENT_STEPS_DEFAULT = 600`, a backstop for a turn that never stops — not a work limit.
- Spawned agents get `MAX_SUBAGENT_STEPS_DEFAULT = 200`, independent from the root/caller `maxAgentSteps`.
- `MAX_AGENT_STEP_ROWS = 1_000` remains the transport/ledger ceiling. AnyBuff UI/settings clamp custom `maxAgentSteps` to 1,000 (0 = SDK default 600).
- Root, non-programmatic turns stop early after `NO_PROGRESS_STOP_THRESHOLD = 40` consecutive steps with no file change and no new tool output. The stop is a finished turn: the engine streams/appends `NO_PROGRESS_STOP_MESSAGE` and ends the turn cleanly.
- Progress is counted by `createTurnProgress()` in `packages/agent-runtime/src/util/turn-progress.ts`:
  - file-mutating tool result without `errorMessage` = progress (the `propose_*` pair is listed for upstream parity: a proposal's diff is new information each time);
  - tool result with unseen `(toolName, tool input, content)` fingerprint = progress;
  - bookkeeping tools (`TOOLS_WHICH_WONT_FORCE_NEXT_STEP` + `write_todos`) ignored;
  - steering/user messages reset the counter.

## Tests / validation

- `packages/agent-runtime/src/__tests__/turn-step-budget.test.ts` locks default ceilings, productive >200 turn, repeated-output early stop, steering/new-prompt reset, subagent/programmatic exemptions, and 600-step ceiling; a nested `what counts as progress` block covers rejected edits, repeated facts, bookkeeping tools and empty steps directly against `createTurnProgress()`.
- Verified locally on 2026-12-01: `bun test` in `packages/agent-runtime` and `bun run ci` at the repo root (SDK build, host-core build/typecheck/tests, desktop typecheck) both pass.