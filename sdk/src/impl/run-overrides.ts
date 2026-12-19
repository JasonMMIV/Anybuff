import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Task-scoped provider routing defaults for ONE run.
 *
 * The desktop host can run several conversations concurrently. Model and
 * reasoning-effort selection is per task/tab, so it cannot live in the global
 * provider config for the duration of a run. AsyncLocalStorage keeps the
 * override attached to the async call tree that started in `run()`, including
 * subagents and retries, without leaking into another run.
 *
 * These are DEFAULTS only: explicit mode/agent routes still win, matching the
 * existing `defaultModel` / `defaultReasoningEffort` precedence.
 */
export type RunOverrides = {
  defaultModel?: string
  defaultReasoningEffort?: string
  /**
   * Utility calls (conversation titles) must not let the opt-in
   * `adaptiveReasoning` pick an effort: they send no reasoning key by design.
   * This suppresses only the adaptive PICK, never native model reasoning.
   */
  disableAdaptiveReasoning?: boolean
  /**
   * Stable conversation identity used for provider session-attribution
   * headers. Generated once per run (and persisted across follow-up turns by
   * the host), never random per request.
   */
  conversationId?: string
}

const storage = new AsyncLocalStorage<RunOverrides>()

/** Run `fn` with task-scoped defaults visible to every nested LLM request. */
export function withRunOverrides<T>(overrides: RunOverrides | undefined, fn: () => T): T {
  if (
    !overrides?.defaultModel &&
    !overrides?.defaultReasoningEffort &&
    !overrides?.disableAdaptiveReasoning &&
    !overrides?.conversationId
  ) {
    return fn()
  }
  return storage.run(overrides, fn)
}

/** The overrides for the current async run, if any. */
export function getRunOverrides(): RunOverrides | undefined {
  return storage.getStore()
}
