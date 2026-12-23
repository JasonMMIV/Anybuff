import { isChatModelCandidate } from './image-models'

/**
 * Main-model (composer) option helpers.
 *
 * ADR-43: image-generation models are a separate role (Settings → Image Model)
 * and can never be the main model — a run against one would fail. The composer
 * selector, the Settings chat-model pickers and the active-model fallbacks all
 * share the same classifier used by the Settings image-model picker, so the
 * two lists stay disjoint.
 */

/** Minimal provider shape shared by App state, Settings drafts and Composer. */
export interface ChatModelProvider {
  id: string
  label?: string
  models?: string[]
  modelCapabilities?: Record<string, { image?: unknown }>
}

/**
 * `{ value, label }` options for every chat-model picker (composer main model
 * selector, per-agent routing menus). Image-generation models are filtered out
 * here once, so the selectors cannot drift apart.
 */
export function chatModelOptionList(
  providers: readonly ChatModelProvider[],
): { value: string; label: string }[] {
  return providers.flatMap((provider) =>
    (provider.models ?? [])
      .filter((model) => isChatModelCandidate(provider, model))
      .map((model) => ({
        value: `${provider.id}/${model}`,
        label: `${provider.label ?? provider.id} / ${model}`,
      }))
  )
}

/** `${providerId}/${model}` routes selectable as the main (agent/chat) model. */
export function mainModelValues(providers: readonly ChatModelProvider[]): string[] {
  return chatModelOptionList(providers).map((option) => option.value)
}

/** True when `route` names a configured provider/model pair that is an image
 *  model (name family or `modelCapabilities.image`). */
function isConfiguredImageModel(
  providers: readonly ChatModelProvider[],
  route: string,
): boolean {
  const separator = route.indexOf('/')
  if (separator <= 0) return false
  const provider = providers.find((p) => p.id === route.slice(0, separator))
  const model = route.slice(separator + 1)
  if (!provider || !(provider.models ?? []).includes(model)) return false
  return !isChatModelCandidate(provider, model)
}

/**
 * The configured active model when it is a valid main model, else the first
 * selectable chat model. A persisted image-model route resolves to '' when no
 * chat model exists; an unknown/stale route is kept when no provider models
 * are configured at all (preserves the existing empty-provider behavior).
 */
export function resolveDefaultMainModel(
  providers: readonly ChatModelProvider[],
  activeModel: string,
): string {
  const values = mainModelValues(providers)
  if (values.includes(activeModel)) return activeModel
  if (values.length > 0) return values[0]!
  return isConfiguredImageModel(providers, activeModel) ? '' : activeModel
}
