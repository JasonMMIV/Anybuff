/**
 * Custom-agent wizard data (ADR-43 opt-in surface).
 *
 * Kept out of `AgentWizardModal.tsx` so the test can assert "image tools are
 * offered but never preselected" without loading React/JSX. The component
 * imports these; nothing here has side effects.
 */
export type TemplateId = 'blank' | 'reviewer' | 'docs' | 'tests'

export interface AgentDraft {
  id: string
  displayName: string
  spawnerPrompt: string
  systemPrompt: string
  instructionsPrompt: string
  toolNames: string[]
}

export const TOOL_OPTIONS = [
  { id: 'read_files', label: 'Read files', description: 'Inspect source and documentation' },
  { id: 'list_directory', label: 'Browse folders', description: 'Map the project structure' },
  { id: 'query_index', label: 'Search codebase', description: 'Use indexed symbols and related files' },
  { id: 'edit_transaction', label: 'Edit files', description: 'Apply focused, reviewable changes' },
  { id: 'basher', label: 'Run commands', description: 'Run bounded project checks' },
  { id: 'web_search', label: 'Search the web', description: 'Look up current external context' },
  {
    id: 'generate_image',
    label: 'Generate images',
    description: 'Opt in to image generation/editing (requires an image model in Settings)'
  },
  {
    id: 'view_image',
    label: 'View images',
    description: 'Inspect generated or project images (vision-capable chat model required)'
  }
] as const

export const TEMPLATES: { id: TemplateId; label: string; description: string; draft: AgentDraft }[] = [
  {
    id: 'blank',
    label: 'Focused specialist',
    description: 'Start with a clean, narrow brief.',
    draft: {
      id: 'project-specialist',
      displayName: 'Project Specialist',
      spawnerPrompt: 'Handles a focused task in this project and returns a concise, actionable result.',
      systemPrompt: 'You are a focused specialist for this project. Stay within the assigned scope, verify assumptions with the available project context, and be concise.',
      instructionsPrompt: '1. Understand the requested task and its constraints.\n2. Inspect only the files or context needed to make a reliable decision.\n3. Return the result with concrete evidence and clearly call out anything that remains uncertain.',
      toolNames: ['read_files', 'list_directory']
    }
  },
  {
    id: 'reviewer',
    label: 'Code reviewer',
    description: 'Find risks, regressions, and missing coverage.',
    draft: {
      id: 'code-reviewer',
      displayName: 'Code Reviewer',
      spawnerPrompt: 'Reviews modified files, edge cases, and performance regressions before shipping.',
      systemPrompt: 'You are a code reviewer specialist. Focus on regressions, missing test coverage, correctness, performance pitfalls, and clear actionable review comments.',
      instructionsPrompt: '1. Review changed files against the current codebase.\n2. Identify concrete correctness, safety, or style issues.\n3. Propose prioritized, low-noise feedback.',
      toolNames: ['read_files', 'query_index']
    }
  },
  {
    id: 'docs',
    label: 'Docs maintainer',
    description: 'Keep documentation aligned with code changes.',
    draft: {
      id: 'docs-maintainer',
      displayName: 'Docs Maintainer',
      spawnerPrompt: 'Maintains user guides, API docs, and architectural decision records.',
      systemPrompt: 'You are a technical documentation specialist. Focus on clear explanations, accurate signatures, and concise examples.',
      instructionsPrompt: '1. Inspect the relevant code and existing documentation.\n2. Draft or update Markdown documentation with consistent terminology.\n3. Verify code examples match the current implementation.',
      toolNames: ['read_files', 'list_directory', 'edit_transaction']
    }
  },
  {
    id: 'tests',
    label: 'Test engineer',
    description: 'Write regression, unit, and end-to-end tests.',
    draft: {
      id: 'test-engineer',
      displayName: 'Test Engineer',
      spawnerPrompt: 'Generates robust test suites and runs bounded verification scripts.',
      systemPrompt: 'You are a software testing specialist. Focus on edge cases, mocking boundaries, clean fixtures, and deterministic tests.',
      instructionsPrompt: '1. Inspect the code under test and existing test fixtures.\n2. Add targeted test cases covering happy path and edge cases.\n3. Run test commands if needed and summarize test coverage.',
      toolNames: ['read_files', 'query_index', 'edit_transaction', 'basher']
    }
  }
]
