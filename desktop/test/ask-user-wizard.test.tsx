/**
 * One-question-per-page contract for the ask_user dock. Server rendering
 * covers the initial page and the last page (a single-question round); the
 * interactive Back/Next transitions are plain index math in the component.
 */

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import AskUserBanner, { buildAskUserAnswers } from '../src/renderer/src/components/AskUserBanner'

const QUESTIONS = [
  {
    question: 'Which approach should the agent take?',
    header: 'Approach',
    options: [{ label: 'Option A' }, { label: 'Option B', description: 'Slower but safer' }],
  },
  {
    question: 'Which storage engine?',
    header: 'Storage',
    multiSelect: true,
    options: [{ label: 'SQLite' }, { label: 'Postgres' }],
  },
  {
    question: 'Anything else to add?',
    options: [{ label: 'No' }, { label: 'Yes' }],
  },
]

function render(questions = QUESTIONS): string {
  return renderToStaticMarkup(
    <AskUserBanner questions={questions} contextTitle="Test task" onRespond={() => {}} />,
  )
}

function buttonTexts(html: string): string[] {
  return [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)]
    .map((m) => m[1].trim())
    .filter((text) => text !== '▾' && text !== '▴')
}

describe('ask-user wizard', () => {
  test('shows only the first question of a multi-question round', () => {
    const html = render()

    expect(html).toContain('Question 1 of 3')
    expect(html).toContain('Which approach should the agent take?')
    expect(html).not.toContain('Which storage engine?')
    expect(html).not.toContain('Anything else to add?')
    expect((html.match(/class="ask-user-question"/g) ?? []).length).toBe(1)
  })

  test('first page offers skip, disabled Back, and Next instead of Submit', () => {
    const html = render()

    expect(buttonTexts(html)).toEqual(['Skip all', 'Back', 'Next'])
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Back<\/button>/)
    expect(html).not.toContain('Submit answers')
  })

  test('a single-question round lands on Submit with Back disabled', () => {
    const html = render([QUESTIONS[0]])

    expect(html).toContain('Question 1 of 1')
    expect(buttonTexts(html)).toEqual(['Skip all', 'Back', 'Submit answers'])
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Back<\/button>/)
    expect(html).not.toContain('>Next</button>')
  })

  test('the header exposes a step progress bar', () => {
    const html = render()

    expect(html).toContain('role="progressbar"')
    expect(html).toContain('aria-valuemin="1"')
    expect(html).toContain('aria-valuemax="3"')
    expect(html).toContain('aria-valuenow="1"')
    expect(html).toContain('aria-label="Question 1 of 3"')
  })

  test('multi-select questions render checkboxes, others render radios', () => {
    const single = render()
    expect(single).toContain('<input type="radio" name="ask-0" value="Option A"/>')
    expect(single).not.toContain('<input type="checkbox" name="ask-0"')

    const multi = render([QUESTIONS[1]])
    expect(multi).toContain('<input type="checkbox" name="ask-0" value="SQLite"/>')
    expect(multi).not.toContain('<input type="radio" name="ask-0"')
  })

  test('the free-text fallback only appears after Other is checked', () => {
    const html = render()
    expect(html).toContain('Other…')
    expect(html).not.toContain('Type your own answer')
  })

  test('the title stays in the header and cannot hide the step counter', () => {
    const html = render()

    expect(html).toContain('title="Test task"')
    expect(html).toContain('— Question 1 of 3 · Test task')
  })
})

describe('ask-user wizard answers', () => {
  test('collects answers from every page by global question index', () => {
    const answers = buildAskUserAnswers(
      QUESTIONS,
      { 0: ['Option A'], 1: ['SQLite', 'Postgres'] },
      { 2: '  A new idea  ' },
    )

    expect(answers).toEqual([
      { questionIndex: 0, selectedOption: 'Option A' },
      { questionIndex: 1, selectedOptions: ['SQLite', 'Postgres'] },
      { questionIndex: 2, otherText: 'A new idea' },
    ])
  })

  test('unanswered questions are omitted, not sent as empty answers', () => {
    expect(buildAskUserAnswers(QUESTIONS, {}, {})).toEqual([])
    expect(buildAskUserAnswers(QUESTIONS, { 1: [] }, {})).toEqual([])
  })

  test('a blank Other falls back to the selected option', () => {
    expect(buildAskUserAnswers([QUESTIONS[0]], { 0: ['Option B'] }, { 0: '   ' })).toEqual([
      { questionIndex: 0, selectedOption: 'Option B' },
    ])
  })
})
