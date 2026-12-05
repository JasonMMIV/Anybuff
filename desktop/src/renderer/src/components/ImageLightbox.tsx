import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DownloadIcon, XIcon } from './Icons'
import { suggestedImageName } from '../utils/image-name'
import { isAndroidShell } from '../utils/trial-counter'
import { pushOverlayBackLayer } from '../host/overlay-back-stack'

interface Props {
  /** Absolute URL or data: URL of the image. */
  src: string
  /** Markdown alt text — the download name fallback and toolbar caption. */
  alt?: string
  onClose: () => void
}

interface Point {
  x: number
  y: number
}

interface PinchState {
  startDistance: number
  baseScale: number
}

const MIN_SCALE = 0.5
const MAX_SCALE = 8

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

type DownloadState = 'idle' | 'busy' | 'done' | 'error'

/**
 * Full-screen markdown image preview.
 *
 * Desktop (Electron / Windows): wheel zooms. Android WebView: two-finger
 * pinch zooms (pointer events + `touch-action: none`, so the WebView's own
 * page zoom never applies). Zoom is always centered on the image; the preview
 * deliberately has no pan/drag gesture. The toolbar download goes through
 * window.AnyBuff.downloadImage (Electron save dialog / Android MediaStore) so
 * model-provided URLs never need a CORS-readable fetch in the renderer.
 */
export default function ImageLightbox({ src, alt, onClose }: Props) {
  const stageRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const [downloadState, setDownloadState] = useState<DownloadState>('idle')
  const [downloadDetail, setDownloadDetail] = useState('')
  const pointers = useRef(new Map<number, Point>())
  const pinch = useRef<PinchState | null>(null)

  const android = isAndroidShell()

  const applyScale = useCallback((next: number): void => {
    // Commit synchronously: wheel/pinch events can be batched into one render
    // and each step must accumulate on the previous zoom level.
    scaleRef.current = next
    setScale(next)
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Android hardware back closes the preview instead of exiting the app:
  // App.tsx's __ANYBUFF_BACK__ probe consults this dynamic layer first.
  useEffect(() => {
    if (!android) return
    return pushOverlayBackLayer(onClose)
  }, [android, onClose])

  // Keep the chat behind the overlay from scrolling while the image is open.
  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
    }
  }, [])

  // Wheel must be a non-passive native listener: React's synthetic wheel is
  // passive in Chromium, so preventDefault there would not stop the page.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1
      const factor = Math.exp(-event.deltaY * unit * 0.0015)
      const next = clampScale(scaleRef.current * factor)
      if (next === scaleRef.current) return
      applyScale(next)
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [applyScale])

  // Belt-and-suspenders for WebView versions where touch-action:none still
  // lets the two-finger page-zoom gesture through.
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onTouchMove = (event: TouchEvent): void => {
      if (event.cancelable) event.preventDefault()
    }
    stage.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => stage.removeEventListener('touchmove', onTouchMove)
  }, [])

  const beginPinch = (): void => {
    const points = [...pointers.current.values()]
    if (points.length < 2) {
      pinch.current = null
      return
    }
    const [a, b] = points
    pinch.current = {
      startDistance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      baseScale: scaleRef.current
    }
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.current.size === 2) beginPinch()
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!pointers.current.has(event.pointerId)) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const active = pinch.current
    if (!active || pointers.current.size < 2) return
    const [a, b] = [...pointers.current.values()]
    const distance = Math.hypot(a.x - b.x, a.y - b.y)
    applyScale(clampScale(active.baseScale * (distance / active.startDistance)))
  }

  const endPointer = (event: React.PointerEvent<HTMLDivElement>): void => {
    pointers.current.delete(event.pointerId)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Pointer capture may already be gone after a cancel.
    }
    // Fewer than two fingers left: the next two-finger gesture re-anchors.
    if (pointers.current.size < 2) pinch.current = null
  }

  const handleDoubleClick = (): void => {
    applyScale(scaleRef.current > 1.05 ? 1 : 2.5)
  }

  const handleDownload = async (): Promise<void> => {
    if (downloadState === 'busy') return
    setDownloadState('busy')
    setDownloadDetail('')
    try {
      const api = typeof window !== 'undefined' ? window.AnyBuff : undefined
      if (typeof api?.downloadImage !== 'function') {
        throw new Error('Image download is not available in this shell.')
      }
      const result = await api.downloadImage({ url: src, defaultName: suggestedImageName(src, alt) })
      if (!result?.ok) {
        if (result?.canceled) {
          setDownloadState('idle')
          return
        }
        throw new Error(result?.error ?? 'Could not save the image.')
      }
      // Deliberately no path/file name in the overlay — the preview stays clean.
      setDownloadState('done')
      setDownloadDetail('')
    } catch (error) {
      setDownloadState('error')
      setDownloadDetail(error instanceof Error ? error.message : String(error))
    }
  }

  const status =
    downloadState === 'done'
      ? 'Saved'
      : downloadState === 'error'
        ? downloadDetail
        : downloadState === 'busy'
          ? 'Saving…'
          : ''

  if (typeof document === 'undefined') return null

  return createPortal(
    <div className="image-lightbox" role="dialog" aria-modal="true" aria-label="Image preview">
      <div className="image-lightbox-controls">
        {status && (
          <span
            className={`image-lightbox-status${downloadState === 'error' ? ' error' : ''}`}
            title={status}
          >
            {status}
          </span>
        )}
        <button
          type="button"
          className="image-lightbox-btn"
          title="Download image"
          aria-label="Download image"
          onClick={() => void handleDownload()}
          disabled={downloadState === 'busy'}
        >
          <DownloadIcon size={18} />
        </button>
        <button
          type="button"
          className="image-lightbox-btn"
          title="Close preview"
          aria-label="Close preview"
          onClick={onClose}
        >
          <XIcon size={18} />
        </button>
      </div>
      <div
        ref={stageRef}
        className="image-lightbox-stage"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
        onDoubleClick={handleDoubleClick}
      >
        <img
          className="image-lightbox-img"
          src={src}
          alt={alt ?? ''}
          draggable={false}
          style={{ transform: `scale(${scale})` }}
        />
      </div>
    </div>,
    document.body
  )
}
