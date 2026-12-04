const scripts = {
  zh: /\p{Script=Han}/u,
  ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
  ko: /\p{Script=Hangul}/u,
}

type BlogPunctuationLocale = keyof typeof scripts

export function blogPunctuationLocale(path: string): BlogPunctuationLocale | undefined {
  const language = /(?:^|\/)src\/content\/blog\/(?:[^/]+\/)+(zh|ja|ko)\.mdx?$/u.exec(path)?.[1]
  return language === 'zh' || language === 'ja' || language === 'ko' ? language : undefined
}

// Keep these as literal text, even inside otherwise localized prose.
const literal = /(?:https?:\/\/|www\.)(?:[^\s()\[\]"'\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。；：？！、（）「」“”]|\([^\s()]+\))+|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:[A-Za-z]\.){2,}|\b(?:vs|etc|e\.g|i\.e|Mr|Mrs|Dr)\.|\d+(?:[.,:\-–/]\d+)+|[:;=]-?[)(DPp/]|&(?:#\d+|#x[\da-fA-F]+|[A-Za-z]+);/gu

export function localizeBlogPunctuation(text: string, locale: string | undefined, inProse = false) {
  if (locale !== 'zh' && locale !== 'ja' && locale !== 'ko') return text
  if (!inProse && !scripts[locale].test(text)) return text
  const literals: string[] = []
  const protect = (value: string) => `\uE000${literals.push(value) - 1}\uE001`
  let result = text.replace(literal, protect)

  if (locale === 'ko') {
    result = result
      .replace(/[，。：；？！、（）［］]/gu, (mark) =>
        ',.:;?!,()[]'['，。：；？！、（）［］'.indexOf(mark)],
      )
      .replace(/[ \t]+(?=[,.:;!?\)\]])|(?<=[(\[])[ \t]+/gu, '')
      .replace(/([,:;])(?=[\p{Script=Hangul}A-Za-z“‘(])/gu, '$1 ')
  } else {
    const [comma, open, close, innerOpen, innerClose] = locale === 'zh'
      ? ['，', '“', '”', '‘', '’']
      : ['、', '「', '」', '『', '』']
    // Handle prose quotes without replacing apostrophes within words or punctuation
    // within the quoted English itself.
    result = result.replace(/[（(]([^()（）\n]+)[）)]/gu, (match, content: string) => {
      // Parenthetical names can contain original punctuation, e.g. an English film title.
      return scripts[locale].test(content) ? match : `（${protect(content.trim())}）`
    }).replace(/"([^"\n]+)"|“([^“”\n]+)”|「([^「」\n]+)」/gu, (match, ascii, curly, japanese) => {
      if (japanese && locale === 'zh') return protect(match)
      const quoted = (ascii ?? curly ?? japanese) as string
      return `${open}${scripts[locale].test(quoted) ? quoted : protect(quoted)}${close}`
    }).replace(/(?<![A-Za-z0-9])'([^'\n]+)'(?![A-Za-z0-9])|‘([^‘’\n]+)’|『([^『』\n]+)』/gu, (match, ascii, curly, japanese) => {
      if (japanese && locale === 'zh') return protect(match)
      const quoted = (ascii ?? curly ?? japanese) as string
      return `${innerOpen}${scripts[locale].test(quoted) ? quoted : protect(quoted)}${innerClose}`
    })
    result = result
      .replace(/\.{3,}/gu, '……')
      .replace(/(?<!…)…(?!…)/gu, locale === 'zh' ? '……' : '…')
      .replace(/[,:;!?()[\]]/gu, (mark) =>
        `${comma}：；？！（）［］`[',:;?!()[]'.indexOf(mark)],
      )
      .replace(/(?<!\.)\.(?=[ \t]*(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}“”‘’「」『』）］]|$))/gmu, '。')
      .replace(/[ \t]*(?:--+|——)[ \t]*/gu, locale === 'zh' ? '——' : '――')
      .replace(/[ \t]*([，。、：；？！…）］”’」』])[ \t]*/gu, '$1')
      .replace(/[ \t]*([（［“‘「『])[ \t]*/gu, '$1')
  }
  // Protection can be nested (e.g. a URL inside a quoted phrase).
  return result.replace(/\uE000(\d+)\uE001/gu, function restore(_, index: string): string {
    return literals[Number(index)].replace(/\uE000(\d+)\uE001/gu, restore)
  })
}

export function containsBlogScript(text: string, locale: BlogPunctuationLocale) {
  return scripts[locale].test(text)
}
