import { describe, expect, test } from 'bun:test'

import {
  serializeConversationToMarkdown,
  suggestExportFileName,
  type ExportMessage,
  type ExportToolMessage
} from '../src/renderer/src/utils/export-conversation'

const toolMsg = (tool: ExportToolMessage): ExportMessage => ({ kind: 'tool', tool })

describe('serializeConversationToMarkdown', () => {
  test('renders role headings, reasoning, and tool input + output (upstream /copy format)', () => {
    const messages: ExportMessage[] = [
      { kind: 'user', text: 'Read the config file' },
      {
        kind: 'assistant',
        text: 'Sure — reading it now.',
        reasoning: 'Need to find config.ts first.\nIt might be in src/.'
      },
      toolMsg({
        toolName: 'read_files',
        status: 'done',
        toolInput: { paths: ['src/config.ts'] },
        detail: '[{"type":"json","value":{"content":"export const x = 1","ok":true}}]'
      })
    ]

    const { text, messageCount } = serializeConversationToMarkdown(messages)

    expect(messageCount).toBe(2) // user + assistant only — tool rows are not "messages"
    expect(text).toContain('# AnyBuff conversation')
    expect(text).toContain('## User')
    expect(text).toContain('Read the config file')
    expect(text).toContain('## Assistant')
    expect(text).toContain('Sure — reading it now.')
    // Reasoning renders as a blockquote under its own label.
    expect(text).toContain('> _Reasoning_')
    expect(text).toContain('> Need to find config.ts first.\n> It might be in src/.')
    // Tool call: display name, input, and pretty-printed output all present.
    expect(text).toContain('**🛠 Read Files**')
    expect(text).toContain('src/config.ts')
    expect(text).toContain('"content": "export const x = 1"')
    // JSON envelope pretty-printed (multi-line), not a dense one-liner.
    expect(text).not.toContain('{"type":"json","value"')
  })

  test('exports image ids, paths and edit lineage without pixels', () => {
    const messages = [
      toolMsg({
        toolName: 'generate_image',
        status: 'done',
        toolInput: { prompt: 'a cabin', aspect_ratio: '16:9' },
        detail: '[{"type":"json","value":{"image_id":"img_abc","width":1024,"height":576}}]',
        image: {
          image_id: 'img_abc',
          path: '/data/images/task/img_abc.png',
          mimeType: 'image/png',
          width: 1024,
          height: 576,
          model: 'openai/gpt-image-2.6',
          editedFrom: ['img_source'],
          sourcePath: 'assets/logo.png',
        },
      }),
    ]

    const { text } = serializeConversationToMarkdown(messages)
    expect(text).toContain('**Image metadata**')
    expect(text).toContain('"image_id": "img_abc"')
    expect(text).toContain('"editedFrom"')
    expect(text).toContain('"sourcePath": "assets/logo.png"')
    expect(text).toContain('openai/gpt-image-2.6')
    expect(text).not.toContain('base64')
  })

  test('keeps tool output byte-for-byte (no newline normalization inside fences)', () => {
    // Consecutive blank lines are content — the exporter must not collapse them.
    const detail = 'line one\n\n\n\nline five\n'
    const messages = [
      toolMsg({
        toolName: 'run_terminal_command',
        status: 'done',
        toolInput: { command: 'x' },
        detail
      })
    ]
    const { text } = serializeConversationToMarkdown(messages)
    expect(text).toContain('line one\n\n\n\nline five')
    expect(text).toContain(detail)
  })

  test('renders sub-agent cards, subagent-scoped tools, and todo checklists', () => {
    const messages: ExportMessage[] = [
      toolMsg({
        toolName: 'agent:researcher-web',
        status: 'done',
        agentType: 'researcher-web',
        agentName: 'Web Researcher',
        detail: 'I investigated the issue.'
      }),
      toolMsg({
        toolName: 'code_search',
        status: 'done',
        agentType: 'researcher-web',
        toolInput: { query: 'bug' },
        detail: 'match in foo.ts'
      }),
      toolMsg({
        toolName: 'write_todos',
        status: 'done',
        todos: [
          { task: 'Add tests', completed: false },
          { task: 'Run typecheck', completed: true }
        ],
        detail: 'created 2 todos'
      })
    ]

    const { text } = serializeConversationToMarkdown(messages)

    expect(text).toContain('### ⤷ Subagent: Web Researcher (researcher-web)')
    expect(text).toContain('I investigated the issue.')
    expect(text).toContain('### ⤶ End subagent')
    expect(text).toContain('> _subagent: researcher-web_')
    expect(text).toContain('**🛠 Code Search**')
    expect(text).toContain('match in foo.ts')
    // Todo checklist + its tool result are both kept.
    expect(text).toContain('**Todo list**')
    expect(text).toContain('- [ ] Add tests')
    expect(text).toContain('- [x] Run typecheck')
    expect(text).toContain('created 2 todos')
  })

  test('notes sensitive-file blocks and renders file-change summaries', () => {
    const messages: ExportMessage[] = [
      toolMsg({
        toolName: 'read_files',
        status: 'done',
        toolInput: { paths: ['src/a.ts', '.env'] },
        blockedPaths: ['.env'],
        detail: 'ok'
      }),
      { kind: 'file-changes', files: [{ path: 'src/a.ts', action: 'modify' }] }
    ]
    const { text } = serializeConversationToMarkdown(messages)
    expect(text).toContain('> _Blocked by the sensitive-file filter: .env_')
    expect(text).toContain('**Changed files:**')
    expect(text).toContain('- src/a.ts (modify)')
  })

  test('renders compaction notes as quotes and system notices under ## Error', () => {
    const messages: ExportMessage[] = [
      { kind: 'compaction', text: 'Earlier messages were summarized to fit the context window.' },
      { kind: 'system', text: 'Rate limit exceeded' }
    ]
    const { text, messageCount } = serializeConversationToMarkdown(messages)
    expect(text).toContain('> _Earlier messages were summarized to fit the context window._')
    expect(text).toContain('## Error')
    expect(text).toContain('Rate limit exceeded')
    expect(messageCount).toBe(1) // only the system (error) notice is a role message
  })

  test('skips empty placeholders and unknown entries keep their text', () => {
    const messages: ExportMessage[] = [
      { kind: 'assistant', text: '', reasoning: '' },
      { kind: 'user', text: '' },
      { kind: 'weird-legacy', text: 'legacy payload' }
    ]
    const { text, messageCount } = serializeConversationToMarkdown(messages)
    expect(text).toContain('legacy payload')
    expect(text).not.toContain('## Assistant')
    expect(text).not.toContain('## User')
    expect(messageCount).toBe(0)
  })

  test('tool call with no input or output renders a compact one-liner', () => {
    const { text } = serializeConversationToMarkdown([toolMsg({ toolName: 'end_turn', status: 'running' })])
    expect(text).toContain('_(no input or output)_')
  })

  test('empty conversation still produces a header', () => {
    const { text, messageCount } = serializeConversationToMarkdown([])
    expect(text).toMatch(/# AnyBuff conversation/)
    expect(messageCount).toBe(0)
  })

  test('summary mode keeps tool, key parameters, status, and condensed diff', () => {
    const messages: ExportMessage[] = [
      toolMsg({
        toolName: 'read_files',
        status: 'done',
        toolInput: { paths: ['src/a.ts', 'src/b.ts'] },
        detail: '2 files inspected'
      }),
      toolMsg({
        toolName: 'code_search',
        status: 'done',
        toolInput: { pattern: 'zero division', flags: '-n' },
        detail: '12 matches in 4 files'
      }),
      toolMsg({
        toolName: 'run_terminal_command',
        status: 'done',
        toolInput: { command: 'pytest -q' },
        detail: '[{"type":"json","value":{"stdout":"ok","exitCode":0}}]'
      }),
      toolMsg({
        toolName: 'edit_transaction',
        status: 'done',
        toolInput: { editPaths: ['src/auth.ts'] },
        detail: 'applied 1 edit: src/auth.ts\n+const a = 1\n+const b = 2\n-const old = 0'
      })
    ]

    const { text } = serializeConversationToMarkdown(messages, {
      toolResults: 'summary',
      includeReasoning: false
    })

    expect(text).toContain('**🛠 Read Files** `src/a.ts`, `src/b.ts` → 2 files')
    expect(text).toContain('**🛠 Code Search** `zero division` `-n` → 12 matches')
    expect(text).toContain('**🛠 Run Terminal Command** `pytest -q` → exit 0')
    expect(text).toContain('**🛠 Edit Transaction** `src/auth.ts` → +2, -1')
    expect(text).not.toContain('const a = 1')
    expect(text).toContain('tool results: summary')
  })

  test('summary mode reports failures and non-zero exit codes', () => {
    const messages: ExportMessage[] = [
      toolMsg({
        toolName: 'read_files',
        status: 'error',
        toolInput: { paths: ['src/a.ts'] },
        detail: 'permission denied'
      }),
      toolMsg({
        toolName: 'run_terminal_command',
        status: 'done',
        toolInput: { command: 'npm test' },
        detail: '[{"type":"json","value":{"stderr":"1 failing test","exitCode":1}}]'
      })
    ]

    const { text } = serializeConversationToMarkdown(messages, { toolResults: 'summary' })

    expect(text).toContain('**🛠 Read Files** `src/a.ts` → failed: permission denied')
    expect(text).toContain('**🛠 Run Terminal Command** `npm test` → exit 1: 1 failing test')
  })

  test('summary mode collapses subagent detail to its status', () => {
    const { text } = serializeConversationToMarkdown(
      [
        toolMsg({
          toolName: 'agent:researcher-web',
          status: 'done',
          agentType: 'researcher-web',
          agentName: 'Web Researcher',
          detail: 'long investigation'
        })
      ],
      { toolResults: 'summary' }
    )

    expect(text).toContain('### ⤷ Subagent: Web Researcher (researcher-web) — completed')
    expect(text).not.toContain('long investigation')
  })

  test('none mode omits entire tool cards but keeps file-change summaries', () => {
    const { text } = serializeConversationToMarkdown(
      [
        { kind: 'user', text: 'hi' },
        toolMsg({
          toolName: 'read_files',
          status: 'done',
          toolInput: { paths: ['src/a.ts'] },
          detail: 'secret output'
        }),
        toolMsg({
          toolName: 'agent:researcher-web',
          status: 'done',
          agentType: 'researcher-web',
          agentName: 'Web Researcher',
          detail: 'subagent report'
        }),
        { kind: 'file-changes', files: [{ path: 'src/a.ts', action: 'modify' }] }
      ],
      { toolResults: 'none' }
    )

    expect(text).toContain('## User')
    expect(text).not.toContain('Read Files')
    expect(text).not.toContain('secret output')
    expect(text).not.toContain('Subagent')
    expect(text).not.toContain('subagent report')
    expect(text).toContain('**Changed files:**')
    expect(text).toContain('tool results: omitted')
  })

  test('reasoning is omitted when includeReasoning is false', () => {
    const { text, messageCount } = serializeConversationToMarkdown(
      [{ kind: 'assistant', text: 'answer', reasoning: 'hidden chain' }],
      { includeReasoning: false }
    )

    expect(text).not.toContain('hidden chain')
    expect(text).toContain('reasoning: excluded')
    expect(messageCount).toBe(1)
  })

  test('explicit full mode is byte-identical to the legacy default', () => {
    const messages: ExportMessage[] = [
      { kind: 'user', text: 'hi' },
      { kind: 'assistant', text: 'answer', reasoning: 'because' },
      toolMsg({
        toolName: 'read_files',
        status: 'done',
        toolInput: { paths: ['src/a.ts'] },
        detail: '[{"type":"text","text":"contents"}]'
      })
    ]

    expect(
      serializeConversationToMarkdown(messages, { toolResults: 'full', includeReasoning: true }).text
    ).toBe(serializeConversationToMarkdown(messages).text)
  })

  test('summary mode renders todo progress and web result counts', () => {
    const { text } = serializeConversationToMarkdown(
      [
        toolMsg({
          toolName: 'write_todos',
          status: 'done',
          todos: [
            { task: 'Inspect', completed: true },
            { task: 'Patch', completed: false }
          ],
          detail: 'created 2 todos'
        }),
        toolMsg({
          toolName: 'web_search',
          status: 'done',
          toolInput: { query: 'yaml anchors' },
          detail: '[{"type":"json","value":{"results":[{"url":"a"},{"url":"b"}]}}]'
        })
      ],
      { toolResults: 'summary' }
    )

    expect(text).toContain('**🛠 Write Todos** → 1/2 completed')
    expect(text).toContain('**Todo list**')
    expect(text).toContain('- [x] Inspect')
    expect(text).toContain('**🛠 Web Search** `yaml anchors` → 2 results')
  })

  test('summary mode does not invent diff stats from embedded file content', () => {
    const { text } = serializeConversationToMarkdown(
      [
        toolMsg({
          toolName: 'write_file',
          status: 'done',
          toolInput: { path: 'docs/notes.md' },
          detail: '# Notes\n- one\n- two\n+not a diff\n-not a deletion'
        })
      ],
      { toolResults: 'summary' }
    )

    expect(text).toContain('**🛠 Write File** `docs/notes.md` → written')
    expect(text).not.toContain('+1, -2')
  })

  test('summary mode ignores an "exit 1" mentioned in stdout', () => {
    const { text } = serializeConversationToMarkdown(
      [
        toolMsg({
          toolName: 'run_terminal_command',
          status: 'done',
          toolInput: { command: 'npm test' },
          detail: 'All good. The runner will exit 1 only on failure.'
        })
      ],
      { toolResults: 'summary' }
    )

    expect(text).toContain('**🛠 Run Terminal Command** `npm test` → completed')
    expect(text).not.toContain('exit 1')
  })

  test('summary mode labels MCP tools and keeps only safe scalar params', () => {
    const { text } = serializeConversationToMarkdown(
      [
        toolMsg({
          toolName: 'context7__fetch_docs',
          status: 'done',
          toolInput: { libraryTitle: 'React', token: 'do-not-export' },
          detail: 'ok'
        })
      ],
      { toolResults: 'summary' }
    )

    expect(text).toContain('**🛠 context7 · fetch docs** libraryTitle: `React` → completed')
    expect(text).not.toContain('do-not-export')
  })

  test('think_deeply params follow the reasoning opt-in', () => {
    const message = toolMsg({
      toolName: 'think_deeply',
      status: 'done',
      toolInput: { thought: 'private chain' },
      detail: 'done'
    })

    const without = serializeConversationToMarkdown([message], {
      toolResults: 'summary',
      includeReasoning: false
    })
    const withReasoning = serializeConversationToMarkdown([message], {
      toolResults: 'summary',
      includeReasoning: true
    })

    expect(without.text).not.toContain('private chain')
    expect(withReasoning.text).toContain('private chain')

    const fullWithout = serializeConversationToMarkdown([message], {
      toolResults: 'full',
      includeReasoning: false
    })
    const fullWith = serializeConversationToMarkdown([message], {
      toolResults: 'full',
      includeReasoning: true
    })
    expect(fullWithout.text).not.toContain('private chain')
    expect(fullWith.text).toContain('private chain')
  })

  test('hasContent tracks whether anything was rendered', () => {
    const tool = toolMsg({
      toolName: 'read_files',
      status: 'done',
      toolInput: { paths: ['src/a.ts'] },
      detail: 'contents'
    })

    expect(serializeConversationToMarkdown([tool], { toolResults: 'none' }).hasContent).toBe(false)
    expect(serializeConversationToMarkdown([tool], { toolResults: 'summary' }).hasContent).toBe(true)
  })
})

describe('suggestExportFileName', () => {
  test('date-prefixes the slugged prompt and strips Windows-invalid characters', () => {
    const fn = suggestExportFileName('fix: zero/division "handling"?', 'demo')
    expect(fn).toMatch(/^\d{4}-\d{2}-\d{2}-fix-zero-division-handling\.md$/)
  })

  test('falls back to project name then a generic name', () => {
    expect(suggestExportFileName('', 'my-project')).toMatch(/^\d{4}-\d{2}-\d{2}-my-project\.md$/)
    expect(suggestExportFileName('', '')).toMatch(/^\d{4}-\d{2}-\d{2}-conversation\.md$/)
  })
})
