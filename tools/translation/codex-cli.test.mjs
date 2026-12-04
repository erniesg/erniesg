import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildCodexExecArgs,
  isCodexUsageLimitError,
  parseCodexJsonOutput,
} from './codex-cli.mjs'
import { translationSourceForProvider } from './providers.mjs'

describe('local Codex translation provider', () => {
  it('builds high-effort tool-free Codex args with a fixed permission profile', () => {
    const args = buildCodexExecArgs({
      cwd: '/repo',
      schemaPath: '/tmp/schema.json',
      outputPath: '/tmp/output.json',
      reasoningEffort: 'high',
      sandbox: 'danger-full-access',
      search: true,
      model: 'gpt-5.5',
    })

    expect(args).not.toContain('--search')
    expect(args).toContain('exec')
    expect(args).toContain('--skip-git-repo-check')
    expect(args).toContain('--cd')
    expect(args).toContain('/repo')
    expect(args).not.toContain('--sandbox')
    expect(args).not.toContain('danger-full-access')
    expect(args).toContain('default_permissions="erniesg-translation"')
    expect(args).toContain(
      'permissions.erniesg-translation.network.enabled=false',
    )
    expect(args).toContain('web_search="disabled"')
    expect(args).toContain('approval_policy="never"')
    expect(args).toContain('mcp_servers.openaiDeveloperDocs.enabled=false')
    for (const feature of [
      'shell_tool',
      'unified_exec',
      'apps',
      'plugins',
      'code_mode_host',
      'browser_use',
      'computer_use',
      'multi_agent',
      'hooks',
      'skill_search',
      'view_image',
      'image_generation',
      'workspace_dependencies',
      'memories',
      'multi_agent_v2',
      'browser_use_external',
      'in_app_browser',
    ]) {
      const index = args.indexOf(feature)
      expect(index).toBeGreaterThan(0)
      expect(args[index - 1]).toBe('--disable')
    }
    const policy = args.find((arg) =>
      arg.startsWith('permissions.erniesg-translation.filesystem='),
    )
    for (const denied of [
      ':workspace_roots',
      '/home/ubuntu',
      '/root',
      '/tmp',
      '/opt',
      '/var',
      '/proc',
      '/etc/pdf2epub',
    ]) {
      expect(policy).toContain(`"${denied}" = "deny"`)
    }
    expect(policy).toContain('":minimal" = "read"')
    expect(args).toContain('--output-schema')
    expect(args).toContain('/tmp/schema.json')
    expect(args).toContain('--output-last-message')
    expect(args).toContain('/tmp/output.json')
    expect(args).toContain('--model')
    expect(args).toContain('gpt-5.5')
    expect(args).toContain('model_reasoning_effort="high"')
    expect(args.at(-1)).toBe('-')
  })

  it('parses plain and fenced structured JSON from codex output', () => {
    expect(parseCodexJsonOutput('{"passed":true}')).toEqual({ passed: true })
    expect(
      parseCodexJsonOutput(
        '```json\n{"translations":{"s0001":"你好"},"unresolvedResearch":[]}\n```',
      ),
    ).toEqual({
      translations: { s0001: '你好' },
      unresolvedResearch: [],
    })
  })

  it('does not inherit the user-level Codex model setting', () => {
    const previousModel = process.env.CODEX_MODEL
    const previousTranslationModel = process.env.CODEX_TRANSLATION_MODEL
    process.env.CODEX_MODEL = 'unsupported-user-default'
    delete process.env.CODEX_TRANSLATION_MODEL
    try {
      const args = buildCodexExecArgs({
        cwd: '/repo',
        schemaPath: '/tmp/schema.json',
        outputPath: '/tmp/output.json',
        search: false,
      })
      expect(args).not.toContain('unsupported-user-default')
      expect(args).not.toContain('--model')
    } finally {
      if (previousModel === undefined) delete process.env.CODEX_MODEL
      else process.env.CODEX_MODEL = previousModel
      if (previousTranslationModel === undefined)
        delete process.env.CODEX_TRANSLATION_MODEL
      else process.env.CODEX_TRANSLATION_MODEL = previousTranslationModel
    }
  })

  it('recognizes Codex usage-cap failures for fail-fast queues', () => {
    expect(
      isCodexUsageLimitError(
        new Error("You've hit your usage limit. Try again later."),
      ),
    ).toBe(true)
    expect(isCodexUsageLimitError(new Error('invalid JSON'))).toBe(false)
  })
})

describe('publish scripts', () => {
  it('uses local Codex for mutating publish while keeping content checks non-mutating', () => {
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'))

    expect(pkg.scripts['translate:codex-sync']).toContain(
      'TRANSLATION_PROVIDER=codex-cli',
    )
    expect(pkg.scripts['translate:codex-sync']).toContain(
      'CODEX_TRANSLATION_REASONING_EFFORT=high',
    )
    expect(pkg.scripts['translate:codex-sync']).toContain(
      'CODEX_TRANSLATION_MODEL=gpt-5.5',
    )
    expect(pkg.scripts['translate:codex-review']).toContain(
      'TRANSLATION_PROVIDER=codex-cli',
    )
    expect(pkg.scripts['translate:codex-review']).toContain('--refresh-review')
    expect(pkg.scripts['translate:codex-review']).toContain(
      'CODEX_TRANSLATION_MODEL=gpt-5.5',
    )
    expect(pkg.scripts['translate:codex-review']).toContain(
      'CODEX_TRANSLATION_REVIEW_CONCURRENCY=2',
    )
    expect(pkg.scripts['translate:codex-revise']).toContain(
      'TRANSLATION_PROVIDER=codex-cli',
    )
    expect(pkg.scripts['translate:codex-revise']).toContain(
      'CODEX_TRANSLATION_MODEL=gpt-5.5',
    )
    expect(pkg.scripts['content:publish']).toContain('build:source-production')
    expect(pkg.scripts['content:publish']).toContain(
      'tools/translation/run-publish.mjs',
    )
    expect(pkg.scripts['content:publish']).toContain('build:production')
    expect(pkg.scripts['content:publish']).toContain('translate:check -- --strict-publish')
    const deploy = pkg.scripts['worker:deploy:production'].split(' && ')
    expect(deploy.slice(0, -1)).toEqual([
      'npm run translate:audit',
      'npm run translate:check',
      'npm run i18n:check',
      'npm run build:production',
    ])
    expect(deploy.at(-1)).toMatch(/^wrangler deploy --config wrangler\.production\.jsonc\b/u)
    expect(pkg.scripts['build:production']).toContain(
      'tools/translation/pages.mjs apply',
    )
    expect(pkg.scripts['content:check']).not.toContain('translate:codex-sync')
    expect(pkg.scripts['content:check']).not.toContain(
      'translate:sync -- --write',
    )
  })
})

describe('translation provenance', () => {
  it('records Codex and direct OpenAI providers accurately', () => {
    expect(translationSourceForProvider({ provider: 'codex-cli' })).toBe(
      'codex',
    )
    expect(translationSourceForProvider({ provider: 'openai' })).toBe('openai')
  })
})
