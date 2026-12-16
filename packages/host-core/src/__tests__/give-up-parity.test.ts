import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { STREAM_RECOVERY_GIVE_UP_MARKERS } from '../run/start-run'

/**
 * ADR-45: host-core mirrors agent-runtime's stream-recovery give-up messages
 * as plain strings (host-core does not depend on agent-runtime, so it cannot
 * import the constants). This test reads the agent-runtime source directly
 * and fails loudly when upstream rewords the messages — the moment that
 * happens, the mirror in start-run.ts must be updated in the same sync.
 * If the source file itself moves, update the path below alongside the sync.
 */
const streamParserSource = readFileSync(
  join(import.meta.dir, '../../..', 'agent-runtime', 'src', 'tools', 'stream-parser.ts'),
  'utf-8',
)

describe('ADR-45 give-up marker parity', () => {
  test('every marker appears verbatim in the agent-runtime source', () => {
    for (const marker of STREAM_RECOVERY_GIVE_UP_MARKERS) {
      expect(streamParserSource).toContain(marker)
    }
  })

  test('the source still exports the two give-up constants this mirror covers', () => {
    expect(streamParserSource).toContain('REPEATED_STREAM_INTERRUPTIONS_MESSAGE')
    expect(streamParserSource).toContain('REPEATED_OUTPUT_LIMIT_MESSAGE')
  })
})
