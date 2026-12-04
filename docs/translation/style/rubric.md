# Translation Quality Rubric

Reject a translation when it:

- reads like sentence-by-sentence translation from the source
- preserves English word order in Chinese, Korean, or Japanese
- repeatedly uses punctuation or spacing inappropriate for the target locale in reader-facing prose; check titles, descriptions, captions and alt text as well as the body, without flagging punctuation inside code, URLs, numbers, names or original-language excerpts
- leaves ordinary prose as half-translated technical residue, such as `数据set`, `数据源s`, `データset`, `データソースs`, `데이터 소스s`, or English verbs like `ingest`, `chunk`, `query`, `validate` used as untranslated verbs
- leaves human-facing quotations, blockquotes, captions, attributions, or accessibility text untranslated without a clear editorial reason
- over-translates code, product names, URLs, paths, identifiers, fixed HTML values, math, or original-language artifacts deliberately shown for analysis
- removes Ernie's bluntness, humor, uncertainty, or code-switching
- adds claims not present in the source
- weakens titles or descriptions into generic SEO text
- uses culturally wrong terminology for names, places, publications, idioms, or technical concepts

The site normalizes common punctuation and spacing when it renders Chinese, Japanese, and Korean blog posts. This is not a substitute for using native punctuation in the translation itself. It does not rewrite translation files or update their review status.

For Chinese, compare against the protected legacy Chinese posts before approving. For Korean and Japanese, require native technical essay register and reviewer notes explaining why the prose passes. Any reviewer pass must include one short explanation of why the output is not a direct translation.
