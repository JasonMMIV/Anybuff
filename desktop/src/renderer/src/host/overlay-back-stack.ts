/**
 * Dynamic Android back-button layers.
 *
 * App.tsx owns the static overlay stack (settings, previews, drawers) and
 * registers window.__ANYBUFF_BACK__ for the Kotlin shell. Overlays rendered
 * inside memoized subtrees — the markdown image lightbox lives under
 * ChatMessage — cannot reach that state, so they push a layer here instead.
 *
 * App's probe consults this stack FIRST: these overlays are opened from the
 * page content and always sit on top of App's own layers (the lightbox is
 * z-index 160). Removing is idempotent so an unmount after a back-consume
 * (pop already removed the layer) cannot corrupt the stack.
 */
interface DynamicBackLayer {
  close: () => void
}

const stack: DynamicBackLayer[] = []

/** Push an overlay layer; returns the unregister function (safe to double-call). */
export function pushOverlayBackLayer(close: () => void): () => void {
  const layer: DynamicBackLayer = { close }
  stack.push(layer)
  return () => {
    const index = stack.lastIndexOf(layer)
    if (index >= 0) stack.splice(index, 1)
  }
}

/** True when a dynamically registered overlay can absorb a back press. */
export function hasOverlayBackLayer(): boolean {
  return stack.length > 0
}

/** Close the topmost dynamic overlay; true when one was consumed. */
export function popOverlayBackLayer(): boolean {
  const layer = stack.pop()
  if (!layer) return false
  layer.close()
  return true
}
