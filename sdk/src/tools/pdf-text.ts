/**
 * PDF text extraction for `read_url` (ADR-39).
 *
 * Uses `unpdf` (a serverless build of Mozilla's pdf.js) and imports it
 * lazily so the SDK's cold path and non-PDF runs never pay for the 4 MB
 * dependency. Every failure is reported as a structured `{ error }` value:
 * the tool layer turns it into a model-readable message instead of throwing.
 */

/** Hard page ceiling: a 900-page report must not stall the turn. */
const MAX_PDF_PAGES = 120

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46] // "%PDF"

/** How far into the file the `%PDF-` header may sit (BOM / junk prologue). */
const PDF_MAGIC_SCAN_BYTES = 1_024

export type PdfExtractResult =
  | { text: string; pages: number; truncated: boolean; notice?: string }
  | { error: string }

/** Structural subset of pdf.js that text extraction actually touches. */
type PdfTextItem = { str?: string; hasEOL?: boolean }
type PdfPage = {
  getTextContent: () => Promise<{ items?: PdfTextItem[] }>
  cleanup?: () => void
}
type PdfDocument = {
  numPages: number
  getPage: (pageNumber: number) => Promise<PdfPage>
  /**
   * unpdf's proxy exposes `cleanup` but not pdf.js's `destroy`; treat both as
   * optional so a runtime that provides only one still tears down cleanly.
   */
  cleanup?: () => void | Promise<void>
  destroy?: () => Promise<void>
}
type PdfJsModule = {
  getDocumentProxy: (data: Uint8Array) => Promise<PdfDocument>
}

let pdfJsPromise: Promise<PdfJsModule> | null = null

/**
 * Load (and cache) the pdf.js surface. A failed load clears the cache so a
 * later call can retry instead of replaying the same rejection forever.
 */
function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = import('unpdf')
      .then((module) => {
        const getDocumentProxy = (module as { getDocumentProxy?: unknown })
          .getDocumentProxy
        if (typeof getDocumentProxy !== 'function') {
          throw new Error('unpdf did not expose getDocumentProxy')
        }
        return { getDocumentProxy } as unknown as PdfJsModule
      })
      .catch((error: unknown) => {
        pdfJsPromise = null
        throw error
      })
  }
  return pdfJsPromise
}

/** True for `application/pdf` (parameters ignored). */
export function isPdfContentType(contentType: string): boolean {
  return /^application\/pdf\b/i.test(contentType.trim())
}

/**
 * Detect a PDF by magic bytes. Servers routinely mislabel PDFs as
 * `application/octet-stream` (or omit the content type entirely), so the
 * header is checked in addition to — and ahead of — the content type.
 */
export function hasPdfMagicBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, PDF_MAGIC_SCAN_BYTES)
  for (let index = 0; index + PDF_MAGIC.length <= limit; index++) {
    if (PDF_MAGIC.some((byte, offset) => bytes[index + offset] !== byte)) {
      continue
    }
    // Real headers are always `%PDF-<version>`; allow a 4-byte prefix too.
    const next = bytes[index + PDF_MAGIC.length]
    return next === undefined || next === 0x2d
  }
  return false
}

function joinPdfTextItems(items: readonly PdfTextItem[]): string {
  let text = ''
  for (const item of items) {
    const value = typeof item.str === 'string' ? item.str : ''
    text += value
    if (item.hasEOL) {
      text += '\n'
    } else if (value && !value.endsWith(' ')) {
      text += ' '
    }
  }
  return text
}

function normalizePdfText(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim()
}

function describePdfError(error: unknown): string {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  if (name === 'PasswordException' || /password/i.test(message)) {
    return 'The PDF is password-protected; its text cannot be extracted.'
  }
  if (name === 'InvalidPDFException' || /invalid ?pdf/i.test(message)) {
    return 'The response is not a valid PDF file.'
  }
  return `The PDF could not be parsed: ${message}`
}

/**
 * Extract readable text from PDF bytes.
 *
 * Stops early once `maxChars` is reached so a huge document never costs more
 * than the caller asked for. Page markers are omitted on purpose: the model
 * reads the text as one continuous document.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  {
    maxChars,
    maxPages = MAX_PDF_PAGES,
  }: { maxChars: number; maxPages?: number },
): Promise<PdfExtractResult> {
  let getDocumentProxy: PdfJsModule['getDocumentProxy']
  try {
    ;({ getDocumentProxy } = await loadPdfJs())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      error: `PDF text extraction is unavailable in this runtime: ${message}`,
    }
  }

  let pdf: PdfDocument
  try {
    pdf = await getDocumentProxy(bytes)
  } catch (error) {
    return { error: describePdfError(error) }
  }

  try {
    const totalPages = Number.isFinite(pdf.numPages) ? pdf.numPages : 0
    if (totalPages < 1) {
      return { error: 'The PDF has no pages.' }
    }

    const pageLimit = Math.min(totalPages, Math.max(1, maxPages))
    const parts: string[] = []
    let length = 0
    let stoppedEarly = false

    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber++) {
      const page = await pdf.getPage(pageNumber)
      const content = await page.getTextContent()
      page.cleanup?.()

      const pageText = joinPdfTextItems(content.items ?? [])
      if (pageText.trim()) {
        parts.push(pageText)
        length += pageText.length
      }
      if (length >= maxChars) {
        stoppedEarly = pageNumber < pageLimit
        break
      }
    }

    const text = normalizePdfText(parts.join('\n\n'))
    if (!text) {
      return {
        error:
          'The PDF contains no extractable text (it may be a scanned image).',
      }
    }

    const clipped = text.length > maxChars
    return {
      text: clipped
        ? `${text.slice(0, maxChars).trimEnd()}\n\n[Content truncated]`
        : text,
      pages: pageLimit,
      truncated: stoppedEarly || clipped || pageLimit < totalPages,
      ...(pageLimit < totalPages
        ? {
            notice: `Only the first ${pageLimit} of ${totalPages} PDF pages were read.`,
          }
        : {}),
    }
  } catch (error) {
    return { error: describePdfError(error) }
  } finally {
    // Best-effort teardown: the extracted text (or error) is already decided.
    try {
      pdf.cleanup?.()
      await pdf.destroy?.()
    } catch {
      // ignore teardown failures
    }
  }
}
