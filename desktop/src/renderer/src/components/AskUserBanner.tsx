import { useRef, useState, type KeyboardEvent } from 'react'

type AskUserAnswer = {
  questionIndex: number
  selectedOption?: string
  selectedOptions?: string[]
  otherText?: string
}

/**
 * Collect answers across every wizard page. `questionIndex` is the global
 * index in the ask_user payload, so answers from earlier pages survive Back /
 * Next and `Other…` text always wins over a radio selection.
 */
export function buildAskUserAnswers(
  questions: Array<Record<string, any>>,
  selections: Record<number, string[]>,
  other: Record<number, string>,
): AskUserAnswer[] {
  const answers: AskUserAnswer[] = []
  questions.forEach((question, qi) => {
    const o = other[qi]
    if (typeof o === 'string' && o.trim()) {
      answers.push({ questionIndex: qi, otherText: o.trim() })
      return
    }
    const picked = selections[qi] ?? []
    if (question.multiSelect === true) {
      if (picked.length > 0) answers.push({ questionIndex: qi, selectedOptions: picked })
      return
    }
    if (picked[0] !== undefined) answers.push({ questionIndex: qi, selectedOption: picked[0] })
  })
  return answers
}

/**
 * One-question-per-page wizard shown while an ask_user tool override waits for
 * the user's answers. Each page renders a radio (single) / checkbox (multi)
 * group with an optional "Other…" free-text fallback. Answers from earlier
 * pages stay in component state so Back never loses work; only the final page
 * submits, and Skip all resolves the whole round as unanswered.
 */
export default function AskUserBanner({
  questions,
  contextTitle,
  onRespond,
}: {
  questions: Array<Record<string, any>>
  /** Conversation title when the prompt comes from a background tab. */
  contextTitle?: string
  onRespond: (payload: { answers?: AskUserAnswer[]; skipped?: boolean }) => void
}) {
  const [selections, setSelections] = useState<Record<number, string[]>>({})
  const [other, setOther] = useState<Record<number, string>>({})
  const [collapsed, setCollapsed] = useState(false)
  const [step, setStep] = useState(0)
  const questionsRef = useRef<HTMLDivElement | null>(null)

  if (questions.length === 0) return null

  // A new round remounts via key, but a shrinking/growing questions array must
  // never strand the wizard past its last page.
  const total = questions.length
  const page = Math.min(step, total - 1)
  const isLast = page === total - 1
  const q = questions[page] ?? {}
  const opts = Array.isArray(q.options) ? q.options : []
  const sel = selections[page] ?? []
  const multi = q.multiSelect === true

  const goTo = (next: number) => {
    setStep(Math.min(Math.max(next, 0), total - 1))
    // A long previous page may have left the list scrolled down; every page
    // should start at its own top.
    if (questionsRef.current) questionsRef.current.scrollTop = 0
  }

  const submit = () => {
    const answers = buildAskUserAnswers(questions, selections, other)
    onRespond(answers.length > 0 ? { answers } : { skipped: true })
  }

  const advance = () => {
    if (isLast) submit()
    else goTo(page + 1)
  }

  // Enter in the free-text field advances the wizard. `isComposing` (plus the
  // legacy 229 keyCode) keeps IME input such as Chinese from submitting in the
  // middle of a composition.
  const onQuestionKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return
    const target = e.target
    if (target instanceof HTMLInputElement && target.type === 'text') {
      e.preventDefault()
      advance()
    }
  }

  return (
    <div className={`resume-banner ask-user-banner${collapsed ? ' collapsed' : ''}`}>
      <div className="ask-user-header">
        <span className="resume-text">
          <strong>The agent has questions</strong>
          <span style={{ color: 'var(--text-2)', fontWeight: 400 }} title={contextTitle}>
            {' '}— Question {page + 1} of {total}
            {contextTitle ? ` · ${contextTitle}` : ''}
          </span>
        </span>
        <button
          className="mini-btn"
          type="button"
          title={collapsed ? 'Expand' : 'Collapse'}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand questions' : 'Collapse questions'}
          onClick={() => setCollapsed((v) => !v)}
          style={{ flexShrink: 0 }}
        >
          {collapsed ? '▴' : '▾'}
        </button>
      </div>
      {!collapsed && (
        <>
          <div
            className="ask-user-progress"
            role="progressbar"
            aria-valuemin={1}
            aria-valuemax={total}
            aria-valuenow={page + 1}
            aria-label={`Question ${page + 1} of ${total}`}
          >
            <div
              className="ask-user-progress-fill"
              style={{ width: `${((page + 1) / total) * 100}%` }}
            />
          </div>
          <div
            className="ask-user-questions"
            ref={questionsRef}
            aria-live="polite"
            onKeyDown={onQuestionKeyDown}
          >
            <fieldset className="ask-user-question">
              <legend className="ask-user-question-legend">
                {q.header || `Question ${page + 1}`}
              </legend>
              <div className="ask-user-question-text">{q.question}</div>
              {opts.map((o, oi) => (
                <label key={oi} className="ask-user-option">
                  <input
                    type={multi ? 'checkbox' : 'radio'}
                    name={`ask-${page}`}
                    value={o.label}
                    checked={sel.includes(o.label)}
                    onChange={() =>
                      setSelections((prev) => {
                        if (!multi) return { ...prev, [page]: [o.label] }
                        const cur = prev[page] ?? []
                        return {
                          ...prev,
                          [page]: cur.includes(o.label)
                            ? cur.filter((x) => x !== o.label)
                            : [...cur, o.label],
                        }
                      })
                    }
                  />
                  <span>
                    <span>{o.label}</span>
                    {o.description && <span className="ask-user-option-desc">{o.description}</span>}
                  </span>
                </label>
              ))}
              <label className="ask-user-other-toggle">
                <input
                  type="checkbox"
                  checked={other[page] !== undefined}
                  onChange={(e) =>
                    setOther((prev) => ({ ...prev, [page]: e.target.checked ? '' : (undefined as any) }))
                  }
                />
                <span className="ask-user-other-label">Other…</span>
              </label>
              {other[page] !== undefined && (
                <input
                  className="task-rename-input ask-user-other-input"
                  value={other[page] ?? ''}
                  placeholder="Type your own answer"
                  autoFocus
                  onChange={(e) => setOther((prev) => ({ ...prev, [page]: e.target.value }))}
                />
              )}
            </fieldset>
          </div>
          <div className="ask-user-actions">
            <button
              className="btn ghost small ask-user-skip"
              type="button"
              title="Skip every question in this round"
              onClick={() => onRespond({ skipped: true })}
            >
              Skip all
            </button>
            <button
              className="btn ghost small"
              type="button"
              onClick={() => goTo(page - 1)}
              disabled={page === 0}
            >
              Back
            </button>
            {isLast ? (
              <button className="btn primary small" type="button" onClick={submit}>
                Submit answers
              </button>
            ) : (
              <button className="btn primary small" type="button" onClick={advance}>
                Next
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
