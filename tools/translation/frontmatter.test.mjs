import { describe, expect, it } from 'vitest'
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.mjs'

const bareYaml = '---\r\ntitle: 日本語\r\ntags: [blog]\r\n---\r\n\r\n本文。\r\n'

describe('translation frontmatter', () => {
  it('preserves YAML metadata and the body with or without a BOM', () => {
    for (const document of [bareYaml, `\uFEFF${bareYaml}`]) {
      const { data, content } = parseFrontmatter(document)
      expect(data).toEqual({ title: '日本語', tags: ['blog'] })
      expect(content).toBe('\r\n本文。\r\n')
    }
    expect(parseFrontmatter('本文。\n')).toMatchObject({ data: {}, content: '本文。\n' })
  })

  it.each(['json', 'JavaScript', 'custom'])('rejects the %s parser selector', (selector) => {
    expect(() => parseFrontmatter(`\uFEFF--- ${selector}\r\n{}\r\n---\r\nBody\r\n`))
      .toThrow('bare YAML delimiter')
  })

  it('writes metadata without parsing the body a second time', () => {
    const content = '--- json\n{}\n---\nBody\n'
    const document = stringifyFrontmatter(content, { title: '日本語' })
    const parsed = parseFrontmatter(document)
    expect(parsed.data).toEqual({ title: '日本語' })
    expect(parsed.content).toBe(content)
  })
})
