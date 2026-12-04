import matter from 'gray-matter'

// Translation archives carry data, not parser configuration. Do not dispatch
// to an engine named by an MDX file, even in a preflight or export check.
export function parseFrontmatter(raw) {
  const firstLine = raw.replace(/^\uFEFF/u, '').split(/\r?\n/u, 1)[0]
  if (firstLine.startsWith('---') && !/^---[ \t]*$/u.test(firstLine)) {
    throw new Error('Translation frontmatter must use a bare YAML delimiter')
  }
  return matter(raw, { language: 'yaml' })
}

export function stringifyFrontmatter(body, data) {
  return matter.stringify({ content: body, data: {} }, data, { language: 'yaml' })
}
