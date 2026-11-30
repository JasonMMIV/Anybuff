import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'

import type { ChatMapRow } from '../utils/chat-nav'
import {
  ChevronDownIcon,
  ChevronUpIcon,
  ChevronsDownIcon,
  ChevronsUpIcon,
  TableOfContentsIcon,
} from './Icons'

/**
 * Conversation navigation & mini map — ported from OmniChat's
 * `ScrollNavButtonsPanel` + `_MiniMapPopover`.
 *
 * A glassy five-button stack floats vertically centred on the conversation's
 * right edge while the reader scrolls:
 *
 *   scroll to top → previous question → mini map → next question → scroll to bottom
 *
 * It slides in on scroll activity and hides itself once scrolling stops, unless
 * the pointer rests on it or the mini map is open. The mini map is an anchored
 * panel listing one row per turn (question + answer preview); picking a row
 * jumps the timeline to that turn.
 */

/** Auto-hide delay after the last scroll gesture (OmniChat uses 2 s). */
const HIDE_DELAY_MS = 2600

export interface ChatNavHandle {
  /** Slide the panel in and restart the idle hide timer. */
  reveal: () => void
}

export interface ChatNavProps {
  /**
   * Imperative reveal. App owns the scroll element, so it calls `reveal()` from
   * the wheel/touch handlers — state-driven ticks would re-render the whole
   * timeline on every wheel event.
   */
  ref?: Ref<ChatNavHandle>
  /** Mini map open: keep the panel on screen regardless of the hide timer. */
  holdVisible: boolean
  miniMapOpen: boolean
  rows: ChatMapRow[]
  onOpenMiniMap: () => void
  onCloseMiniMap: () => void
  onSelectRow: (row: ChatMapRow) => void
  onScrollToTop: () => void
  onPrevious: () => void
  onNext: () => void
  onScrollToBottom: () => void
}

export default function ChatNav({
  ref,
  holdVisible,
  miniMapOpen,
  rows,
  onOpenMiniMap,
  onCloseMiniMap,
  onSelectRow,
  onScrollToTop,
  onPrevious,
  onNext,
  onScrollToBottom,
}: ChatNavProps) {
  const [visible, setVisible] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hovering = useRef(false)

  const cancelHide = useCallback(() => {
    if (hideTimer.current) {
      clearTimeout(hideTimer.current)
      hideTimer.current = null
    }
  }, [])

  /** (Re)arm the idle hide; a hovered panel stays until the pointer leaves. */
  const armHide = useCallback(() => {
    cancelHide()
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null
      if (hovering.current) return
      setVisible(false)
    }, HIDE_DELAY_MS)
  }, [cancelHide])

  const reveal = useCallback(() => {
    setVisible(true)
    armHide()
  }, [armHide])

  useImperativeHandle(ref, () => ({ reveal }), [reveal])

  useEffect(() => {
    if (holdVisible) {
      setVisible(true)
      cancelHide()
      return
    }
    armHide()
  }, [holdVisible, armHide, cancelHide])

  useEffect(() => () => cancelHide(), [cancelHide])

  // Mini map dismissal: Escape, or any click outside the panel (the
  // CustomSelect pattern — no invisible full-screen backdrop to swallow taps).
  useEffect(() => {
    if (!miniMapOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onCloseMiniMap()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) onCloseMiniMap()
    }
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown)
    }
  }, [miniMapOpen, onCloseMiniMap])

  const shown = visible || holdVisible

  return (
    <div
      ref={rootRef}
      className={`chat-nav${shown ? ' visible' : ''}`}
      aria-hidden={!shown}
      inert={!shown}
      onMouseEnter={() => {
        hovering.current = true
        cancelHide()
      }}
      onMouseLeave={() => {
        hovering.current = false
        if (!holdVisible) armHide()
      }}
    >
      {miniMapOpen && <MiniMapPopover rows={rows} onSelect={onSelectRow} />}

      <NavButton label="Scroll to top" onClick={onScrollToTop}>
        <ChevronsUpIcon size={12} />
      </NavButton>
      <NavButton label="Previous question" onClick={onPrevious}>
        <ChevronUpIcon size={12} />
      </NavButton>
      <NavButton
        label="Conversation mini map"
        onClick={() => (miniMapOpen ? onCloseMiniMap() : onOpenMiniMap())}
        active={miniMapOpen}
        popup="menu"
        expanded={miniMapOpen}
      >
        <TableOfContentsIcon size={13} />
      </NavButton>
      <NavButton label="Next question" onClick={onNext}>
        <ChevronDownIcon size={12} />
      </NavButton>
      <NavButton label="Scroll to bottom" onClick={onScrollToBottom}>
        <ChevronsDownIcon size={12} />
      </NavButton>
    </div>
  )
}

function NavButton({
  label,
  onClick,
  active = false,
  expanded,
  popup,
  children,
}: {
  label: string
  onClick: () => void
  active?: boolean
  expanded?: boolean
  popup?: 'menu'
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={`chat-nav-btn${active ? ' active' : ''}`}
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      aria-haspopup={popup}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function MiniMapPopover({
  rows,
  onSelect,
}: {
  rows: ChatMapRow[]
  onSelect: (row: ChatMapRow) => void
}) {
  const listRef = useRef<HTMLDivElement>(null)

  // Open on the newest turns: in a long conversation the reader is near the
  // tail, and every row is one click away either way.
  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [])

  return (
    <div className="mini-map" role="menu" aria-label="Conversation mini map">
      <div className="mini-map-head">
        <span className="mini-map-title">Mini map</span>
        <span className="mini-map-count">
          {rows.length} {rows.length === 1 ? 'turn' : 'turns'}
        </span>
      </div>
      <div className="mini-map-list" ref={listRef}>
        {rows.length === 0 ? (
          <div className="mini-map-empty">No messages yet.</div>
        ) : (
          rows.map((row, index) => (
            <button
              key={row.key}
              type="button"
              role="menuitem"
              className="mini-map-row"
              title={[row.userText, row.assistantText].filter(Boolean).join('\n\n')}
              onClick={() => onSelect(row)}
            >
              <span className="mini-map-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="mini-map-texts">
                {row.userText && <span className="mini-map-user">{row.userText}</span>}
                {row.assistantText && <span className="mini-map-assistant">{row.assistantText}</span>}
              </span>
            </button>
          ))
        )}
      </div>
    </div>
  )
}
