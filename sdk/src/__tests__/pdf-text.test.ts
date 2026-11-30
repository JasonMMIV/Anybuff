import { describe, expect, it } from 'bun:test'

import {
  extractPdfText,
  hasPdfMagicBytes,
  isPdfContentType,
} from '../tools/pdf-text'

import { buildMinimalPdf } from './helpers/pdf-fixture'

describe('isPdfContentType', () => {
  it('accepts application/pdf with parameters', () => {
    expect(isPdfContentType('application/pdf')).toBe(true)
    expect(isPdfContentType('application/pdf; charset=binary')).toBe(true)
    expect(isPdfContentType('  Application/PDF  ')).toBe(true)
  })

  it('rejects everything else', () => {
    expect(isPdfContentType('text/html')).toBe(false)
    expect(isPdfContentType('application/octet-stream')).toBe(false)
    expect(isPdfContentType('application/pdfx')).toBe(false)
    expect(isPdfContentType('')).toBe(false)
  })
})

describe('hasPdfMagicBytes', () => {
  it('detects a normal header', () => {
    expect(hasPdfMagicBytes(new TextEncoder().encode('%PDF-1.7'))).toBe(true)
  })

  it('tolerates a junk prologue before the header', () => {
    expect(
      hasPdfMagicBytes(new TextEncoder().encode('\uFEFFjunk\n%PDF-1.4\n')),
    ).toBe(true)
  })

  it('rejects plain text and truncated prefixes', () => {
    expect(hasPdfMagicBytes(new TextEncoder().encode('hello world'))).toBe(
      false,
    )
    expect(hasPdfMagicBytes(new TextEncoder().encode('%PD'))).toBe(false)
  })
})

describe('extractPdfText', () => {
  it('extracts the document text', async () => {
    const result = await extractPdfText(buildMinimalPdf('AnyBuff reads PDFs'), {
      maxChars: 20_000,
    })

    expect('error' in result).toBe(false)
    if ('error' in result) return
    expect(result.text).toContain('AnyBuff reads PDFs')
    expect(result.pages).toBe(1)
    expect(result.truncated).toBe(false)
  })

  it('truncates output at maxChars', async () => {
    const result = await extractPdfText(
      buildMinimalPdf('AnyBuff reads PDFs and more text follows'),
      { maxChars: 6 },
    )

    expect('error' in result).toBe(false)
    if ('error' in result) return
    expect(result.truncated).toBe(true)
    expect(result.text).toContain('[Content truncated]')
    expect(result.text.length).toBeLessThan(40)
  })

  it('reports invalid PDF bytes instead of throwing', async () => {
    const result = await extractPdfText(
      new TextEncoder().encode('%PDF-1.4 not really a pdf'),
      { maxChars: 1_000 },
    )

    expect('error' in result).toBe(true)
    if (!('error' in result)) return
    expect(result.error.toLowerCase()).toContain('pdf')
  })
})
