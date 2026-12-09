import { describe, expect, it } from 'bun:test'

import { endsAgentStepParam } from '@codebuff/common/tools/constants'

import { parseRawCustomToolCall } from '../tools/tool-executor'

import type { CustomToolDefinitions } from '@codebuff/common/util/file'

function defsFor(schema: Record<string, unknown>): CustomToolDefinitions {
  return {
    'chrome-devtools__tool': {
      inputSchema: schema,
      endsAgentStep: false,
      description: 'test tool',
    },
  }
}

function parse(
  schema: Record<string, unknown>,
  input: Record<string, unknown>,
) {
  return parseRawCustomToolCall({
    customToolDefs: defsFor(schema),
    rawToolCall: {
      toolName: 'chrome-devtools__tool',
      toolCallId: 'repair-tool-call-id',
      input,
    },
  })
}

describe('repairCustomToolInput via parseRawCustomToolCall', () => {
  it('coerces a numeric string for a number field', () => {
    const result = parse(
      {
        type: 'object',
        properties: { pageId: { type: 'number' } },
        required: ['pageId'],
      },
      { pageId: '1' },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.pageId).toBe(1)
    }
  })

  it('coerces a numeric string for a nullable number field', () => {
    for (const schema of [
      {
        type: 'object',
        properties: { pageId: { type: ['number', 'null'] } },
        required: ['pageId'],
      },
      {
        type: 'object',
        properties: {
          pageId: { anyOf: [{ type: 'number' }, { type: 'null' }] },
        },
        required: ['pageId'],
      },
    ]) {
      const result = parse(schema, { pageId: '2' })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.pageId).toBe(2)
      }
    }
  })

  it('coerces integers and clamps values above schema.maximum', () => {
    const schema = {
      type: 'object',
      properties: { timeout: { type: 'integer', maximum: 30000 } },
      required: ['timeout'],
    }

    const coerced = parse(schema, { timeout: '5000' })
    expect('error' in coerced).toBe(false)
    if (!('error' in coerced)) {
      expect(coerced.input.timeout).toBe(5000)
    }

    const clamped = parse(schema, { timeout: 999999 })
    expect('error' in clamped).toBe(false)
    if (!('error' in clamped)) {
      expect(clamped.input.timeout).toBe(30000)
    }
  })

  it('coerces case-insensitive boolean strings', () => {
    const schema = {
      type: 'object',
      properties: { includeSnapshot: { type: 'boolean' } },
      required: ['includeSnapshot'],
    }

    const truthy = parse(schema, { includeSnapshot: 'True' })
    expect('error' in truthy).toBe(false)
    if (!('error' in truthy)) {
      expect(truthy.input.includeSnapshot).toBe(true)
    }

    const falsy = parse(schema, { includeSnapshot: 'false' })
    expect('error' in falsy).toBe(false)
    if (!('error' in falsy)) {
      expect(falsy.input.includeSnapshot).toBe(false)
    }
  })

  it('decodes a JSON-stringified array for an array field', () => {
    const result = parse(
      {
        type: 'object',
        properties: { args: { type: 'array', items: { type: 'string' } } },
        required: ['args'],
      },
      { args: '["1_11"]' },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.args).toEqual(['1_11'])
    }
  })

  it('repairs nested object fields inside arrays (depth <= 3)', () => {
    const result = parse(
      {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { count: { type: 'integer' } },
              required: ['count'],
            },
          },
        },
        required: ['items'],
      },
      { items: [{ count: '3' }] },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.items).toEqual([{ count: 3 }])
    }
  })

  it('never coerces or clamps a field declared as a string', () => {
    const result = parse(
      {
        type: 'object',
        properties: { uid: { type: 'string', maximum: 5 } },
        required: ['uid'],
      },
      { uid: '1' },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.uid).toBe('1')
    }
  })

  it('leaves values with unclear intent for Zod to reject', () => {
    const result = parse(
      {
        type: 'object',
        properties: { pageId: { type: 'number' } },
        required: ['pageId'],
      },
      { pageId: 'not-a-number' },
    )

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Invalid parameters for')
    }
  })

  it('never mutates the caller input, even when nested values are frozen', () => {
    const nested: Record<string, unknown> = { count: '3' }
    Object.freeze(nested)
    const items = Object.freeze([nested])
    const input = Object.freeze({ pageId: '1', items })

    const result = parse(
      {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { count: { type: 'integer' } },
              required: ['count'],
            },
          },
        },
        required: ['pageId', 'items'],
      },
      input,
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ pageId: 1, items: [{ count: 3 }] })
    }
    // The original tool-call payload is untouched, so an error path echoes the
    // real model output rather than a half-repaired object.
    expect(input).toEqual({ pageId: '1', items: [{ count: '3' }] })
  })

  it('does not decode a JSON string when the schema also accepts a string', () => {
    const result = parse(
      {
        type: 'object',
        properties: {
          payload: { anyOf: [{ type: 'string' }, { type: 'object' }] },
        },
        required: ['payload'],
      },
      { payload: '{"a":1}' },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.payload).toBe('{"a":1}')
    }
  })

  it('repairs nested items inside a nullable array (anyOf wrapper)', () => {
    const result = parse(
      {
        type: 'object',
        properties: {
          items: {
            anyOf: [
              {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { count: { type: 'integer' } },
                  required: ['count'],
                },
              },
              { type: 'null' },
            ],
          },
        },
        required: ['items'],
      },
      { items: [{ count: '4' }] },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.items).toEqual([{ count: 4 }])
    }
  })

  it('lets the payload through when validation itself throws', () => {
    const warnings: Array<{ toolName?: string; error?: string }> = []
    const logger = {
      warn: (context: { toolName?: string; error?: string }) => {
        warnings.push(context)
      },
    } as never

    const result = parseRawCustomToolCall({
      customToolDefs: {
        'chrome-devtools__tool': {
          inputSchema: {
            safeParse() {
              throw new Error('boom')
            },
          } as never,
          endsAgentStep: false,
          description: 'test tool',
        },
      },
      rawToolCall: {
        toolName: 'chrome-devtools__tool',
        toolCallId: 'throwing-schema-id',
        input: { pageId: 1 },
      },
      logger,
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ pageId: 1 })
    }
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.toolName).toBe('chrome-devtools__tool')
  })

  it('forwards undeclared parameters unchanged and drops the harness end-step field', () => {
    const result = parse(
      {
        type: 'object',
        properties: {
          pageId: { type: 'number' },
          function: { type: 'string' },
        },
        required: ['pageId'],
        additionalProperties: false,
      },
      { pageId: 1, expression: '() => 1', [endsAgentStepParam]: true },
    )

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      // The server must be able to reject the offending key by name; dropping
      // it locally is exactly what caused the v3.42 incident.
      expect(result.input).toEqual({ pageId: 1, expression: '() => 1' })
      expect(endsAgentStepParam in result.input).toBe(false)
    }
  })
})
