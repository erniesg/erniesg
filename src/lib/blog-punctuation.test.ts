import type { Root } from 'hast'
import { describe, expect, it } from 'vitest'
import { localizeBlogPunctuation as localize } from './blog-punctuation'
import rehypeBlogPunctuation from './rehype-blog-punctuation'
import rehypeBlockIds, { blockDigest } from './rehype-block-ids'

const examples = [
  ['zh', '标题: 我花了 €40 拍照, 结果被拒了. 真的?! (是的); [附注] "没通过..."', '标题：我花了 €40 拍照，结果被拒了。真的？！（是的）；［附注］“没通过……”'],
  ['ja', '理由: 使えるか!? (はい), "使えます."', '理由：使えるか！？（はい）、「使えます。」'],
  ['ko', '제목： 결과，확인（예）！ 끝났다 。', '제목: 결과, 확인(예)! 끝났다.'],
  ['zh', '注: A.I.、MCP 2.1、12:30、1,000 和 https://example.com/?x=1&y=2 都保留;', '注：A.I.、MCP 2.1、12:30、1,000 和 https://example.com/?x=1&y=2 都保留；'],
  ['ja', '引用: "Hello, world!" (GPT-4)', '引用：「Hello, world!」（GPT-4）'],
  ['zh', '微短剧 (Flash Marriage: My Old Spouse is a Tycoon) 的片名', '微短剧（Flash Marriage: My Old Spouse is a Tycoon）的片名'],
  ['zh', "这是'示例'，不是 don't。", "这是‘示例’，不是 don't。"],
  ['ja', '詳細 (https://example.com/a?x=1,2) はこちら。', '詳細（https://example.com/a?x=1,2）はこちら。'],
  ['ko', '결과: 그대로, A.I., 12:30, 1,000 (예).', '결과: 그대로, A.I., 12:30, 1,000 (예).'],
  ['en', 'Title: unchanged, even if it mentions 中文.', 'Title: unchanged, even if it mentions 中文.'],
] as const

describe('localized blog typography', () => {
  it.each(examples)('applies %s rules to %s', (locale, input, expected) => {
    expect(localize(input, locale)).toBe(expected)
    expect(localize(expected, locale)).toBe(expected)
  })

  it('localizes visible copy but leaves anchors, link targets and code alone', () => {
    const title = { type: 'text', value: '护照照片: 结果?' } as const
    const code = { type: 'text', value: '函数(foo, 1)' } as const
    const link = { type: 'text', value: '链接!' } as const
    const quote = { type: 'text', value: '中文, English!' } as const
    const caption = { type: 'text', value: '图片 (示例)' } as const
    const lang = { lang: 'en' }
    const properties = { id: '护照照片-结果', dataBlockDigest: blockDigest(title.value) }
    const linkProps = { href: 'https://example.com/?a=1,b=2' }
    const imageProps = { src: '/pic.png', alt: '护照照片: 示例' }
    const iframeProps = { name: 'alt', value: '操作: 示例' }
    const tree = {
      type: 'root',
      children: [
        { type: 'element', tagName: 'h2', properties, children: [title] },
        { type: 'element', tagName: 'p', properties: {}, children: [
          { type: 'element', tagName: 'code', properties: {}, children: [code] },
          { type: 'element', tagName: 'a', properties: linkProps, children: [link] },
          { type: 'element', tagName: 'span', properties: lang, children: [quote] },
        ] },
        { type: 'element', tagName: 'img', properties: imageProps, children: [] },
        { type: 'mdxJsxFlowElement', name: 'iframe', attributes: [iframeProps], children: [] },
        { type: 'element', tagName: 'figcaption', children: [caption] },
      ],
    } as unknown as Root
    const transform = rehypeBlogPunctuation()
    transform(tree, { path: '/example/src/content/research/post/zh.mdx' })
    expect(title.value).toBe('护照照片: 结果?')
    transform(tree, { path: '/example/src/content/blog/post/zh.mdx' })
    expect(title.value).toBe('护照照片：结果？')
    expect(properties).toMatchObject({ id: '护照照片-结果', dataBlockDigest: blockDigest('护照照片：结果？') })
    expect(link.value).toBe('链接！')
    expect(linkProps.href).toBe('https://example.com/?a=1,b=2')
    expect(code.value).toBe('函数(foo, 1)')
    expect(quote.value).toBe('中文, English!')
    expect(imageProps).toEqual({ src: '/pic.png', alt: '护照照片：示例' })
    expect(iframeProps.value).toBe('操作：示例')
    expect(caption.value).toBe('图片（示例）')
  })

  it('keeps the original block ID but invalidates old offsets for repeated quotes', () => {
    const text = { type: 'text' as const, value: '中文, 字, A A' }
    const properties = { id: '', dataBlockDigest: '' }
    const tree: Root = { type: 'root', children: [{ type: 'element', tagName: 'p', properties, children: [text] }] }
    rehypeBlockIds()(tree)
    const originalId = properties.id
    const originalDigest = properties.dataBlockDigest
    expect(originalId).not.toBe('')
    rehypeBlogPunctuation()(tree, { path: '/example/src/content/blog/post/zh.mdx' })
    expect(text.value).toBe('中文，字，A A')
    expect(properties.id).toBe(originalId)
    expect(properties.dataBlockDigest).toBe(blockDigest(text.value))
    expect(properties.dataBlockDigest).not.toBe(originalDigest)
  })
})
