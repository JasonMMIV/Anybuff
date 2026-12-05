/**
 * Best-effort file name for a markdown image download.
 *
 * The URL pathname wins (it usually carries the real extension); the markdown
 * alt text is the fallback for data URLs (which have no path) and URLs that end
 * in a bare slash. The native save paths (Electron dialog / Android
 * MediaStore) sanitize and append a content-type extension when the name has
 * none, so this helper deliberately never invents `.png` for unknown URLs —
 * the actual bytes decide.
 */

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif'
}

function sanitizeFileName(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Cap the stem while preserving the extension (`photo.jpeg` stays openable). */
function clampFileName(name: string): string {
  if (name.length <= 120) return name
  const match = /^(.*?)(\.[a-zA-Z0-9]{1,5})$/.exec(name)
  if (!match) return name.slice(0, 120)
  const stem = match[1].slice(0, Math.max(1, 120 - match[2].length))
  return `${stem}${match[2]}`
}

export function suggestedImageName(src: string, alt?: string): string {
  const altName = sanitizeFileName(alt ?? '')
  if (/^data:/i.test(src)) {
    const mime = /^data:([^;,]+)/i.exec(src)?.[1]?.toLowerCase() ?? ''
    const extension = MIME_EXTENSIONS[mime] ?? '.png'
    const base = altName || 'image'
    return clampFileName(
      base.toLowerCase().endsWith(extension) ? base : `${base}${extension}`
    )
  }
  try {
    const url = new URL(src, 'https://anybuff.invalid/')
    const last = sanitizeFileName(decodeURIComponent(url.pathname.split('/').pop() ?? ''))
    if (last) return clampFileName(last)
  } catch {
    // Malformed URL / percent encoding — fall through to the alt text.
  }
  // Unknown target: let the native side add the extension from the bytes.
  return clampFileName(altName || 'image')
}
