#!/usr/bin/env bun
/**
 * Reject local-only developer plan documents (see AGENTS.md).
 *
 * Usage:
 *   bun scripts/check-plan-docs.ts --staged   # pre-commit hook
 *   bun scripts/check-plan-docs.ts            # audit tracked files
 */
import { execFileSync } from 'node:child_process'

const PLAN_DOC_EXTENSION =
  /\.(?:md|mdx|markdown|txt|rst|adoc|doc|docx|pdf|rtf|odt|html?)$/i
const PLAN_DOC_NAME = /plans?(?![A-Za-z])/i
const PLAN_DOC_ZH = /計[畫劃]|计[划画]/u

export function isPlanDoc(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/')
  const basename = normalized.split('/').pop() ?? normalized
  if (!PLAN_DOC_EXTENSION.test(basename)) return false
  if (PLAN_DOC_ZH.test(normalized)) return true
  if (/(^|\/)plans?(\/|$)/i.test(normalized)) return true
  return PLAN_DOC_NAME.test(basename)
}

const staged = process.argv.includes('--staged')
const args = staged
  ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']
  : ['ls-files', '-z']
const raw = execFileSync('git', args, { encoding: 'utf8' })
const files = raw.split('\0').filter(Boolean)
const offending = files.filter(isPlanDoc)

if (offending.length > 0) {
  const action = staged ? 'commit' : 'track'
  console.error(
    `Refusing to ${action} local-only developer plan document(s) (see AGENTS.md):`,
  )
  for (const file of offending) console.error(`  ${file}`)
  console.error(
    'Plan docs stay local only. Untrack one with: git rm --cached "<file>"',
  )
  process.exit(1)
}
