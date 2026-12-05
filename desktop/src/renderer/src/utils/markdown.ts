import { Marked } from 'marked'
import { markedHighlight } from 'marked-highlight'
import hljs from 'highlight.js'
import DOMPurify from 'dompurify'

const marked = new Marked(
  markedHighlight({
    langPrefix: 'hljs language-',
    highlight(code, lang) {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext'
      try {
        return hljs.highlight(code, { language }).value
      } catch {
        return code
      }
    }
  })
)

/** Attribute-safe escaping for the custom renderers below. DOMPurify sanitizes
 *  afterwards, but escaping keeps the raw HTML well-formed (quotes in alt text
 *  must never break out of the attribute). */
function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    link({ href, title, text }) {
      const titleAttr = title ? ` title="${title}"` : ''
      return `<a href="${href}" target="_blank" rel="noopener noreferrer"${titleAttr}>${text}</a>`
    },
    image({ href, title, text }) {
      const titleAttr = title ? ` title="${escapeAttribute(title)}"` : ''
      // md-image is the delegated-click hook for the full-screen preview
      // (ChatMessage's Markdown). Lazy loading keeps long transcripts cheap.
      return `<img src="${escapeAttribute(href ?? '')}" alt="${escapeAttribute(text ?? '')}"${titleAttr} class="md-image" loading="lazy" decoding="async">`
    }
  }
})

export function renderMarkdown(text: string): string {
  const raw = marked.parse(text, { async: false }) as string
  // Add a copy affordance to every code block. Uses a div (DOMPurify forbids button)
  // and is part of the HTML string so it survives React re-renders.
  const withCopy = raw.replace(/<pre>/g, '<pre><div class="code-copy" role="button" title="Copy code" aria-label="Copy code">⧉</div>')

  const options = {
    ADD_ATTR: ['target', 'rel'],
    FORBID_TAGS: ['style', 'form', 'input', 'button']
  }

  if (typeof DOMPurify.sanitize === 'function') {
    return DOMPurify.sanitize(withCopy, options)
  }
  if (typeof DOMPurify === 'function') {
    const purify = (DOMPurify as unknown as (win: unknown) => { sanitize: (s: string, o?: unknown) => string })(
      typeof window !== 'undefined' ? window : {}
    )
    if (typeof purify?.sanitize === 'function') {
      return purify.sanitize(withCopy, options)
    }
  }
  return withCopy
}
