import { describe, expect, test } from 'bun:test'
import {
  hasOverlayBackLayer,
  popOverlayBackLayer,
  pushOverlayBackLayer
} from '../src/renderer/src/host/overlay-back-stack'

describe('dynamic Android back layers', () => {
  test('pops exactly one layer per press and unregisters idempotently', () => {
    const closed: string[] = []
    const removeLightbox = pushOverlayBackLayer(() => closed.push('lightbox'))
    const removeMenu = pushOverlayBackLayer(() => closed.push('menu'))

    expect(hasOverlayBackLayer()).toBe(true)
    // Topmost layer first (the last push).
    expect(popOverlayBackLayer()).toBe(true)
    expect(closed).toEqual(['menu'])
    expect(hasOverlayBackLayer()).toBe(true)

    // Unmounting after a back-consume must not remove anything else.
    removeMenu()
    removeMenu()
    expect(popOverlayBackLayer()).toBe(true)
    expect(closed).toEqual(['menu', 'lightbox'])
    expect(hasOverlayBackLayer()).toBe(false)
    expect(popOverlayBackLayer()).toBe(false)

    removeLightbox()
    expect(hasOverlayBackLayer()).toBe(false)
  })
})
