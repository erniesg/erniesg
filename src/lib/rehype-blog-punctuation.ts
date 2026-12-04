import type { Root } from 'hast'
import rehypeBlockIds from './rehype-block-ids'
import { blogPunctuationLocale, containsBlogScript, localizeBlogPunctuation } from './blog-punctuation'

// MDX extends HAST with JSX nodes. Only literal text and label attributes are
// editable; never interpret expressions, URLs, or other component props.
interface Node {
  type: string
  tagName?: string
  name?: string | null
  value?: string
  properties?: Record<string, unknown>
  attributes?: Array<{ name?: unknown; value?: unknown }>
  children?: Node[]
}

const excluded = new Set(['code', 'pre', 'kbd', 'samp', 'math', 'svg', 'script', 'style'])
const labels = new Set(['alt', 'title', 'aria-label', 'ariaLabel'])

export default function rehypeBlogPunctuation() {
  return (tree: Root, file: { path?: string }) => {
    const locale = blogPunctuationLocale(file.path ?? '')
    if (!locale) return

    const language = locale
    function visit(node: Node, group: Node[] = [], quoted = false) {
      const tag = node.tagName ?? node.name ?? ''
      const declared = node.properties?.lang ?? node.attributes?.find((attr) => attr.name === 'lang')?.value
      if (excluded.has(tag) || String(node.properties?.className ?? '').includes('katex') ||
          (typeof declared === 'string' && declared.split('-')[0] !== language)) return

      if (node.type === 'text' && node.value) group.push(node)
      for (const [key, value] of Object.entries(node.properties ?? {})) {
        if (labels.has(key) && typeof value === 'string') {
          node.properties![key] = localizeBlogPunctuation(value, locale)
        }
      }
      for (const attr of node.attributes ?? []) {
        if (typeof attr.name === 'string' && labels.has(attr.name) && typeof attr.value === 'string') {
          attr.value = localizeBlogPunctuation(attr.value, locale)
        }
      }

      const children = node.children ?? []
      if (tag === 'a' && children.length === 1 && children[0].value === node.properties?.href) return
      const block = /^(p|h[1-6]|li|td|th|dt|dd|figcaption|caption|summary|div|section|blockquote)$/u.test(tag) || node.type === 'root'
      const run = block ? [] : group
      const quote = quoted || tag === 'blockquote'
      for (const child of children) visit(child, run, quote)
      if (block && run.length) {
        const text = run.map((child) => child.value).join('')
        // Japanese posts also carry original Chinese block quotes.
        const foreignQuote = quote && locale === 'ja' && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)
        if (!foreignQuote && containsBlogScript(text, language)) {
          for (const child of run) {
            const value = child.value!
            const punctuationOnly = !/[\p{L}\p{N}]/u.test(value) || /^[\s（(].*[）)]\s*$/u.test(value)
            child.value = localizeBlogPunctuation(value, locale, punctuationOnly)
          }
        }
      }
    }

    visit(tree)
    // The first pass assigned stable IDs. Refresh digests so Margin does not
    // reuse old text offsets after punctuation or spacing has changed.
    rehypeBlockIds()(tree)
  }
}
