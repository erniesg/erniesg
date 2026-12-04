import crypto from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import fg from 'fast-glob'
import { parseFrontmatter } from './frontmatter.mjs'
import { canWriteExistingTarget, getManifestTarget, isProtectedPath, sha256 } from './content.mjs'
import { extractPageCatalog } from './pages.mjs'
import {
  acquirePublisherLease,
  commitPublisherTransaction,
  recoverPublisherTransaction,
} from './publisher-transaction.mjs'

export const TRUSTED_VM_ALIAS = 'erniesg-ai-vm'
const TRUSTED_VM_USER = 'erniesg-translator'
export const VM_RUNNER_VERSION = 'v1'
export const VM_RUNNER_ROOT = `/opt/erniesg-translation-publisher/${VM_RUNNER_VERSION}/tools/translation`
const INPUT_PATTERNS = [
  '.translation/*.json',
  '.translation/reports/**/*.json',
  'docs/translation/**/*.{md,txt}',
  'src/content/blog/**/*.mdx',
  'public/**/*.{avif,gif,jpeg,jpg,png,svg,webp}',
  'dist/**/*.html',
]
const LOCAL_RUNNER_DIR = path.dirname(fileURLToPath(import.meta.url))
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const sidecar = (file) =>
  /^src\/content\/blog\/.+\/(?:zh|ja|ko)\.mdx$/u.test(file)
const artifact = (file) =>
  file === '.translation/manifest.json' ||
  file === '.translation/pages.json' ||
  /^\.translation\/reports\/.+\.json$/u.test(file) ||
  sidecar(file)
const safe = (file) =>
  Boolean(file) &&
  !file.startsWith('/') &&
  !file.includes('\\') &&
  !/[\u0000-\u001f\u007f]/u.test(file) &&
  file.split('/').every((part) => part && part !== '.' && part !== '..')
const relative = (file) => file.replace(/^\.\//u, '')

export function trustedRunnerExpectedHashes(runnerDir = LOCAL_RUNNER_DIR) {
  const sourceFiles = fsSync
    .readdirSync(runnerDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.mjs') &&
        !entry.name.endsWith('.test.mjs') &&
        !entry.name.endsWith('.node-test.mjs'),
    )
    .map((entry) => entry.name)
    .sort()
  const expected = {}
  for (const file of sourceFiles)
    expected[`tools/translation/${file}`] = hash(
      fsSync.readFileSync(path.join(runnerDir, file)),
    )
  for (const [installed, local] of [
    ['tools/translation/trusted-runner.py', 'trusted-runner.py'],
    ['tools/translation/publisher-posix.py', 'publisher-posix.py'],
    ['package.json', 'runner-package.json'],
    ['package-lock.json', 'runner-package-lock.json'],
  ]) {
    const stat = fsSync.lstatSync(path.join(runnerDir, local))
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error(`Trusted runner source is unsafe: ${local}`)
    expected[installed] = hash(fsSync.readFileSync(path.join(runnerDir, local)))
  }
  return Object.fromEntries(
    Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)),
  )
}

async function files(root, patterns = ['**/*']) {
  const candidates = await fg(patterns, {
    cwd: root,
    onlyFiles: false,
    onlyDirectories: false,
    dot: true,
    followSymbolicLinks: false,
    unique: true,
  })
  const result = []
  for (const candidate of candidates) {
    const file = candidate.split(path.sep).join('/')
    if (!safe(file)) throw new Error(`Unsafe path: ${file}`)
    const stat = await fs.lstat(path.join(root, file))
    if (stat.isSymbolicLink())
      throw new Error(`Symbolic links are not allowed: ${file}`)
    if (stat.isFile()) result.push(file)
  }
  return result.sort()
}
async function regularFile(root, file) {
  if (!safe(file)) throw new Error(`Unsafe path: ${file}`)
  let current = root
  for (const part of file.split('/')) {
    current = path.join(current, part)
    const stat = await fs.lstat(current)
    if (stat.isSymbolicLink())
      throw new Error(`Symbolic links are not allowed: ${file}`)
  }
  if (!(await fs.lstat(current)).isFile())
    throw new Error(`Regular files only: ${file}`)
  return fs.readFile(current)
}
async function hashes(root, list) {
  return Object.fromEntries(
    await Promise.all(
      list.map(async (file) => [file, hash(await regularFile(root, file))]),
    ),
  )
}
async function json(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}
async function noLinks(root) {
  const stat = await fs.lstat(root)
  if (stat.isSymbolicLink()) throw new Error(`Unsafe archive entry: ${root}`)
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const child = path.join(root, entry.name)
    if (entry.isSymbolicLink())
      throw new Error(`Unsafe archive entry: ${entry.name}`)
    if (entry.isDirectory()) await noLinks(child)
    else if (!entry.isFile())
      throw new Error(`Unsafe archive entry: ${entry.name}`)
  }
}
async function assertTree(root, expected, label) {
  const actual = await files(root)
  if (
    actual.length !== Object.keys(expected).length ||
    actual.some((file) => expected[file] === undefined)
  )
    throw new Error(`${label} inventory changed`)
  for (const file of actual)
    if (hash(await regularFile(root, file)) !== expected[file])
      throw new Error(`${label} changed: ${file}`)
}
async function assertKnown(root, expected, label, expectedFiles) {
  const actualFiles = await files(root, INPUT_PATTERNS)
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, index) => file !== expectedFiles[index])
  )
    throw new Error(`${label} changed: inventory`)
  for (const [file, expectedHash] of Object.entries(expected)) {
    const actual = await regularFile(root, file)
      .then(hash)
      .catch((error) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
    if (actual !== expectedHash) throw new Error(label + ' changed: ' + file)
  }
}
function field(value, parts) {
  return parts.reduce((result, part) => result?.[part], value)
}
function protectedRecords(value, parts = []) {
  if (Array.isArray(value)) return [[parts, value]]
  if (!value || typeof value !== 'object') return [[parts, value]]
  if (Object.hasOwn(value, 'status'))
    return value.status === 'machine' ? [] : [[parts, value]]
  return Object.entries(value).flatMap(([key, child]) =>
    protectedRecords(child, [...parts, key]),
  )
}
function assertProtected(input, output) {
  for (const [parts, value] of protectedRecords(input))
    if (JSON.stringify(field(output, parts)) !== JSON.stringify(value))
      throw new Error(
        `protected translation entry changed: ${parts.join('.') || '<root>'}`,
      )
}
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const manifestIdentity = (target) =>
  target &&
  Object.fromEntries(
    [
      'status',
      'provider',
      'path',
      'sourcePath',
      'sourceLocale',
      'targetLocale',
      'sourceSha256',
      'targetSha256',
    ].map((key) => [key, target[key]]),
  )
const pageLocaleIdentity = (entry) =>
  entry &&
  Object.fromEntries(
    ['status', 'sourceHash', 'translationKeys'].map((key) => [key, entry[key]]),
  )
const memoryIdentity = (entry) =>
  entry &&
  {
    status: entry.status,
    text: entry.text,
    sourceHash: entry.sourceHash,
    provider: entry.provenance?.provider,
  }

function assertManifestMachineMetadata(input, output, validatedSidecars) {
  for (const [family, inputFamily] of Object.entries(input.families ?? {})) {
    for (const [locale, inputTarget] of Object.entries(inputFamily.targets ?? {})) {
      if (inputTarget?.status !== 'machine') continue
      const outputTarget = output.families?.[family]?.targets?.[locale]
      if (same(manifestIdentity(inputTarget), manifestIdentity(outputTarget)))
        continue
      if (!validatedSidecars.has(`${family}\u0000${locale}`))
        throw new Error(`machine manifest metadata changed without sidecar: ${family}/${locale}`)
    }
  }
  for (const [family, outputFamily] of Object.entries(output.families ?? {})) {
    for (const [locale, outputTarget] of Object.entries(outputFamily.targets ?? {})) {
      if (input.families?.[family]?.targets?.[locale]) continue
      if (!validatedSidecars.has(`${family}\u0000${locale}`))
        throw new Error(`new manifest target has no validated sidecar: ${family}/${locale}`)
    }
  }
}

function assertUniqueManifestTargets(manifest) {
  const paths = new Set()
  for (const family of Object.values(manifest.families ?? {}))
    for (const target of Object.values(family?.targets ?? {})) {
      if (!target?.path) continue
      if (paths.has(target.path))
        throw new Error(`duplicate manifest target path: ${target.path}`)
      paths.add(target.path)
    }
}

function validMachineMemory(key, entry, strings) {
  return Boolean(
    entry &&
      entry.status === 'machine' &&
      entry.provenance?.provider === 'codex-cli' &&
      entry.sourceHash === key &&
      strings?.[key]?.sourceHash === key &&
      typeof strings[key]?.sourceText === 'string' &&
      sha256(strings[key].sourceText) === key &&
      typeof entry.text === 'string',
  )
}

function assertPageCatalogProtected(input, output) {
  const metadata = (catalog) => {
    const { pages, strings, translations, ...rest } = catalog
    return rest
  }
  for (const [key, value] of Object.entries(metadata(input)))
    if (!same(value, metadata(output)[key]))
      throw new Error('protected page catalog metadata changed')
  for (const [route, inputPage] of Object.entries(input.pages ?? {})) {
    const outputPage = output.pages?.[route]
    if (!outputPage) {
      if (
        Object.values(inputPage.locales ?? {}).some(
          (entry) => entry?.status !== 'machine',
        )
      )
        throw new Error(`protected page catalog route removed: ${route}`)
      continue
    }
    const { sourcePath, sourceHash, segments, locales, ...inputOpaque } = inputPage
    const {
      sourcePath: outputPath,
      sourceHash: outputHash,
      segments: outputSegments,
      locales: outputLocales,
      ...outputOpaque
    } = outputPage
    if (!same(inputOpaque, outputOpaque))
      throw new Error(`protected page catalog record changed: ${route}`)
    for (const [locale, entry] of Object.entries(locales ?? {}))
      if (entry?.status !== 'machine' && !same(entry, outputLocales?.[locale]))
        throw new Error(`protected page locale changed: ${route}/${locale}`)
  }
  for (const [locale, entries] of Object.entries(input.translations ?? {}))
    for (const [key, entry] of Object.entries(entries))
      if (
        entry?.status !== 'machine' &&
        !same(entry, output.translations?.[locale]?.[key])
      )
        throw new Error(`protected translation entry changed: translations.${locale}.${key}`)
}

function assertPageCatalogMachineMetadata(input, output, current) {
  assertPageCatalogProtected(input, output)
  for (const [route, currentPage] of Object.entries(current.pages ?? {})) {
    const outputPage = output.pages?.[route]
    if (
      !outputPage ||
      outputPage.sourcePath !== currentPage.sourcePath ||
      outputPage.sourceHash !== currentPage.sourceHash ||
      !same(outputPage.segments, currentPage.segments)
    )
      throw new Error(`page catalog source changed: ${route}`)
    const inputPage = input.pages?.[route]
    for (const [locale, inputLocale] of Object.entries(inputPage?.locales ?? {})) {
      if (
        inputLocale?.status !== 'machine' ||
        same(
          pageLocaleIdentity(inputLocale),
          pageLocaleIdentity(outputPage.locales?.[locale]),
        )
      )
        continue
      const outputLocale = outputPage.locales?.[locale]
      if (
        outputLocale?.status !== 'machine' ||
        outputLocale.sourceHash !== outputPage.sourceHash ||
        !same(outputLocale.translationKeys, inputLocale.translationKeys)
      )
        throw new Error(`machine page locale metadata changed: ${route}/${locale}`)
    }
    for (const [locale, outputLocale] of Object.entries(outputPage.locales ?? {})) {
      if (inputPage?.locales?.[locale]) continue
      if (
        outputLocale?.status !== 'machine' ||
        outputLocale.sourceHash !== outputPage.sourceHash ||
        !same(
          outputLocale.translationKeys,
          Object.fromEntries(
            Object.entries(outputPage.segments ?? {}).map(([id, segment]) => [
              id,
              segment.translationKey,
            ]),
          ),
        )
      )
        throw new Error(`new page locale is not canonical machine output: ${route}/${locale}`)
    }
  }
  for (const route of Object.keys(output.pages ?? {}))
    if (!current.pages?.[route])
      throw new Error(`new page catalog source is not staged: ${route}`)
  for (const [key, entry] of Object.entries(output.strings ?? {}))
    if (!same(entry, input.strings?.[key] ?? current.strings?.[key]))
      throw new Error(`new page catalog string is not staged: ${key}`)
  for (const [locale, inputMemory] of Object.entries(input.translations ?? {})) {
    const outputMemory = output.translations?.[locale] ?? {}
    for (const [key, inputEntry] of Object.entries(inputMemory)) {
      const outputEntry = outputMemory[key]
      if (
        inputEntry?.status !== 'machine' ||
        same(memoryIdentity(inputEntry), memoryIdentity(outputEntry))
      )
        continue
      if (!validMachineMemory(key, outputEntry, output.strings))
        throw new Error(`machine translation memory metadata changed: ${locale}/${key}`)
    }
  }
  for (const [locale, outputMemory] of Object.entries(output.translations ?? {})) {
    const inputMemory = input.translations?.[locale] ?? {}
    for (const [key, outputEntry] of Object.entries(outputMemory)) {
      if (inputMemory[key]) continue
      if (!validMachineMemory(key, outputEntry, output.strings))
        throw new Error(`new translation memory is not canonical machine output: ${locale}/${key}`)
    }
  }
}

export async function createPublishStage({
  repoRoot = process.cwd(),
  runId = crypto.randomUUID(),
  stageRoot = path.join(repoRoot, 'generated', 'tmp'),
} = {}) {
  if (!/^[a-zA-Z0-9-]+$/u.test(runId))
    throw new Error(
      'Publish run id must contain only letters, numbers, and hyphens.',
    )
  const stagePath = path.join(stageRoot, `erniesg-localization-${runId}`)
  await fs.access(stagePath).then(
    () => {
      throw new Error(`Publish stage already exists: ${stagePath}`)
    },
    (error) => {
      if (error.code !== 'ENOENT') throw error
    },
  )
  const list = await files(repoRoot, INPUT_PATTERNS)
  const sourceHashes = await hashes(repoRoot, list)
  await fs.mkdir(stagePath, { recursive: true })
  for (const file of list) {
    const target = path.join(stagePath, file)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(path.join(repoRoot, file), target)
  }
  const stage = {
    path: stagePath,
    files: list,
    hashes: await hashes(stagePath, list),
  }
  if (JSON.stringify(sourceHashes) !== JSON.stringify(stage.hashes))
    throw new Error('Publish stage copy changed')
  return stage
}
async function checkSidecar(
  stage,
  outputRoot,
  file,
  config,
  inputManifest,
  outputManifest,
) {
  const raw = (await regularFile(outputRoot, file)).toString('utf8')
  const data = parseFrontmatter(raw).data ?? {}
  const family = path.relative('src/content/blog', path.dirname(file)).split(path.sep).join('/')
  const locale = path.basename(file, '.mdx')
  const target = outputManifest.families?.[family]?.targets?.[locale]
  const source = `${path.dirname(file)}/index.mdx`
  const sourceRaw = await fs
    .readFile(path.join(stage.path, source), 'utf8')
    .catch(() => null)
  const sourceLocale = sourceRaw ? (parseFrontmatter(sourceRaw).data?.lang ?? 'en') : null
  if (
    data.lang !== locale ||
    data.translationStatus !== 'machine' ||
    data.translationSource !== 'codex' ||
    target?.status !== 'machine' ||
    target.path !== file ||
    target.targetSha256 !== sha256(raw) ||
    target.sourcePath !== source ||
    !sourceRaw ||
    target.sourceSha256 !== sha256(sourceRaw) ||
    target.provider !== 'codex-cli' ||
    target.targetLocale !== locale ||
    target.sourceLocale !== sourceLocale
  )
    throw new Error(`Invalid returned machine sidecar: ${file}`)
  const old = await fs
    .readFile(path.join(stage.path, file), 'utf8')
    .catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)))
  if (old === null) {
    if (isProtectedPath(file, config))
      throw new Error(`Refusing protected new target: ${file}`)
    return { family, locale }
  }
  if (sha256(old) === sha256(raw))
    throw new Error(`Returned sidecar is unchanged: ${file}`)
  const oldTarget = getManifestTarget(inputManifest, file)
  if (
    !canWriteExistingTarget({
      filePath: file,
      config,
      frontmatter: parseFrontmatter(old).data ?? {},
      manifestTarget: oldTarget,
      currentText: old,
    })
  )
    throw new Error(`Refusing unsafe existing target: ${file}`)
  return { family, locale }
}
export async function validateReturnedPublishArtifacts({ stage, outputRoot }) {
  await noLinks(outputRoot)
  const list = await files(outputRoot)
  for (const file of list) {
    if (!safe(file) || !artifact(file)) {
      const before = stage.hashes[file]
      if (before && before !== hash(await regularFile(outputRoot, file)))
        throw new Error('protected input changed: ' + file)
      throw new Error(`Unexpected publish artifact: ${file}`)
    }
  }
  const config = await json(
    path.join(stage.path, '.translation/config.json'),
    {},
  )
  const inputManifest = await json(
    path.join(stage.path, '.translation/manifest.json'),
    { families: {} },
  )
  const inputPages = await json(
    path.join(stage.path, '.translation/pages.json'),
    { pages: {} },
  )
  const manifest = await json(
    path.join(outputRoot, '.translation/manifest.json'),
  )
  const pages = await json(path.join(outputRoot, '.translation/pages.json'))
  assertProtected(inputManifest, manifest ?? {})
  assertPageCatalogProtected(inputPages, pages ?? {})
  if (!manifest || !pages)
    throw new Error('Returned translation metadata is incomplete')
  assertUniqueManifestTargets(manifest)
  const currentPages = await extractPageCatalog({
    distDir: path.join(stage.path, 'dist'),
  })
  const validatedSidecars = new Set()
  for (const file of list.filter(sidecar)) {
    const record = await checkSidecar(
      stage,
      outputRoot,
      file,
      config,
      inputManifest,
      manifest,
    )
    validatedSidecars.add(`${record.family}\u0000${record.locale}`)
  }
  assertManifestMachineMetadata(inputManifest, manifest, validatedSidecars)
  assertPageCatalogMachineMetadata(inputPages, pages, currentPages)
  return { files: list, hashes: await hashes(outputRoot, list) }
}
export function reviewedRunnerHashes(reviewedCommit) {
  if (!/^[0-9a-f]{40}$/u.test(reviewedCommit ?? ''))
    throw new Error('Set TRANSLATION_PUBLISHER_REVIEWED_COMMIT to the approved runner revision')
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args])
  const directory = 'tools/translation'
  const files = git('ls-tree', '-z', '--name-only', `${reviewedCommit}:${directory}`).toString().split('\0')
  const inventory = Object.fromEntries(files.filter((name) =>
    name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.endsWith('.node-test.mjs'),
  ).map((name) => [`${directory}/${name}`, `${directory}/${name}`]))
  for (const name of ['trusted-runner.py', 'publisher-posix.py']) {
    inventory[`${directory}/${name}`] = `${directory}/${name}`
  }
  for (const name of ['package.json', 'package-lock.json']) {
    inventory[name] = `${directory}/runner-${name}`
  }
  return Object.fromEntries(Object.entries(inventory).map(([installed, source]) =>
    [installed, hash(git('show', `${reviewedCommit}:${source}`))],
  ))
}

export function createTrustedVmPublishScript(reviewedCommit) {
  const runner = VM_RUNNER_ROOT
  const hashes = reviewedRunnerHashes(reviewedCommit)
  const expectedHashes = Buffer.from(JSON.stringify(hashes)).toString('base64')
  const verifierHash = hashes['tools/translation/trusted-runner.py']
  return `set -euo pipefail
PATH=/usr/bin:/bin
export PATH
unset NODE_OPTIONS NODE_PATH PYTHONPATH PYTHONHOME BASH_ENV ENV
runner="${runner}"
expected_hashes="${expectedHashes}"
[ "$(/usr/bin/id -u)" != 0 ] && [ "$(/usr/bin/id -un)" = '${TRUSTED_VM_USER}' ] || {
  echo 'Translation publishing must run as the dedicated publisher account' >&2; exit 1;
}
check_runner_path() {
  local component="$1" expected_kind="$2" mode
  [ ! -L "$component" ] || { echo "Untrusted runner link: $component" >&2; exit 1; }
  [ "$(/usr/bin/stat -c '%u' "$component")" = 0 ] || { echo "Untrusted runner owner: $component" >&2; exit 1; }
  mode="$(/usr/bin/stat -c '%a' "$component")"; (( (8#$mode & 18) == 0 )) || { echo "Writable runner component: $component" >&2; exit 1; }
  [ "$(/usr/bin/stat -c '%F' "$component")" = "$expected_kind" ] || exit 1
}
for directory in / /opt /opt/erniesg-translation-publisher /opt/erniesg-translation-publisher/${VM_RUNNER_VERSION} "/opt/erniesg-translation-publisher/${VM_RUNNER_VERSION}/tools" "$runner"; do
  check_runner_path "$directory" directory
done
check_runner_path "$runner/trusted-runner.py" 'regular file'
printf '%s  %s\\n' '${verifierHash}' "$runner/trusted-runner.py" | /usr/bin/sha256sum --check --status -
/usr/bin/python3 -I "$runner/trusted-runner.py" verify --expected-hashes "$expected_hashes" --commit '${reviewedCommit}' >&2
workdir="$(mktemp -d /tmp/erniesg-localization-XXXXXX)"; trap 'rm -rf "$workdir"' EXIT
mkdir -p "$workdir/input" "$workdir/output"; tar -xzf - -C "$workdir/input"; cd "$workdir/input"
node "$runner/publish-output.mjs" snapshot --root "$workdir/input" --snapshot "$workdir/snapshot.json" >&2
export TRANSLATION_PROVIDER=codex-cli TRANSLATION_TRANSLATE_PROVIDER=codex-cli TRANSLATION_REVIEW_PROVIDER=codex-cli CODEX_TRANSLATION_SEARCH=0 CODEX_TRANSLATION_REVIEW_CONCURRENCY=1 CODEX_TRANSLATION_REVISION_CONCURRENCY=1
node "$runner/sync.mjs" --write >&2
node "$runner/check-quality.mjs" --refresh-review >&2
node "$runner/revise.mjs" --write >&2
node "$runner/check-quality.mjs" --refresh-review >&2
node "$runner/revise.mjs" --write >&2
node "$runner/check-quality.mjs" --strict-publish >&2
node "$runner/pages.mjs" extract --dist dist --catalog .translation/pages.json >&2
pids=(); for locale in zh ja ko; do cp .translation/pages.json ".translation/pages.$locale.json"; (node "$runner/pages.mjs" generate --dist dist --catalog ".translation/pages.$locale.json" --locale "$locale" --batch-limit 100000 >&2) & pids+=("$!"); done
for pid in "\${pids[@]}"; do wait "$pid"; done
node "$runner/publish-merge-pages.mjs" --base .translation/pages.json --locale-catalogs .translation/pages.zh.json,.translation/pages.ja.json,.translation/pages.ko.json >&2
node "$runner/pages.mjs" check --dist dist --catalog .translation/pages.json >&2
node "$runner/publish-output.mjs" export --root "$workdir/input" --snapshot "$workdir/snapshot.json" --output "$workdir/output" >&2
tar -czf - -C "$workdir/output" .`
}
export function trustedVmSshInvocation(reviewedCommit) {
  const code = Buffer.from(createTrustedVmPublishScript(reviewedCommit)).toString('base64')
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'PreferredAuthentications=publickey',
    '-l', TRUSTED_VM_USER, TRUSTED_VM_ALIAS,
    `bash -c "$(printf %s ${code} | base64 --decode)"`]
}
function run(command, args, options) {
  const process = spawn(command, args, options)
  const done = new Promise((resolve, reject) => {
    process.on('error', reject)
    process.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with code ${code}`)),
    )
  })
  return { process, done }
}
export async function runTrustedVmPublish({
  stage,
  vmAlias = TRUSTED_VM_ALIAS,
  archivePath,
}) {
  if (vmAlias !== TRUSTED_VM_ALIAS)
    throw new Error(
      `Translation publishing requires trusted VM alias ${TRUSTED_VM_ALIAS}.`,
    )
  await assertTree(stage.path, stage.hashes, 'Publish stage')
  const sshArgs = trustedVmSshInvocation(process.env.TRANSLATION_PUBLISHER_REVIEWED_COMMIT)
  const list = `${archivePath}.files`
  await fs.writeFile(list, `${stage.files.join('\0')}\0`, {
    flag: 'wx',
    mode: 0o600,
  })
  const tar = run(
    'tar',
    ['-czf', '-', '-C', stage.path, '--null', '--files-from', list],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  const ssh = run('ssh', sshArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const output = createWriteStream(archivePath, { flags: 'wx', mode: 0o600 })
  try {
    await Promise.all([
      pipeline(tar.process.stdout, ssh.process.stdin),
      pipeline(ssh.process.stdout, output),
      tar.done,
      ssh.done,
    ])
  } finally {
    await fs.rm(list, { force: true })
  }
}
export async function applyValidatedPublishArtifacts({
  stage,
  outputRoot,
  repoRoot = process.cwd(),
  validatedResult,
} = {}) {
  const result =
    validatedResult ??
    (await validateReturnedPublishArtifacts({ stage, outputRoot }))
  const expected = { ...stage.hashes }
  for (const file of result.files)
    if (!(file in expected)) expected[file] = null
  const output = new Map()
  for (const file of result.files) {
    const bytes = await regularFile(outputRoot, file)
    if (hash(bytes) !== result.hashes[file])
      throw new Error(`Returned artifact changed while preparing: ${file}`)
    output.set(file, bytes)
  }
  await assertKnown(repoRoot, expected, 'Checkout inputs', stage.files)
  const entries = []
  for (const [relative, bytes] of output) {
    const beforeBytes = await fs
      .readFile(path.join(repoRoot, relative))
      .catch((error) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
    if (beforeBytes && hash(beforeBytes) === hash(bytes)) continue
    entries.push({ relative, bytes, beforeBytes })
  }
  if (!entries.length) return []
  return commitPublisherTransaction({
    repoRoot,
    entries,
    beforeCommit: () =>
      assertKnown(repoRoot, expected, 'Checkout inputs', stage.files),
  })
}
export async function acquirePublishLock({ repoRoot = process.cwd() } = {}) {
  return acquirePublisherLease({ repoRoot })
}
async function archiveNames(archivePath, verbose = false) {
  return new Promise((resolve, reject) => {
    const task = spawn('tar', [verbose ? '-tvzf' : '-tzf', archivePath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let text = ''
    task.stdout.on('data', (chunk) => {
      text += chunk
    })
    task.on('close', (code) =>
      code === 0
        ? resolve(text.split('\n').filter(Boolean))
        : reject(new Error('Returned archive is invalid')),
    )
  })
}
export async function runPublish({
  repoRoot = process.cwd(),
  runId,
  vmAlias = TRUSTED_VM_ALIAS,
} = {}) {
  const release = await acquirePublishLock({ repoRoot })
  try {
    await recoverPublisherTransaction({ repoRoot })
    const stage = await createPublishStage({ repoRoot, runId })
    const archivePath = `${stage.path}.returned.tar.gz`
    await runTrustedVmPublish({ stage, vmAlias, archivePath })
    const outputRoot = `${stage.path}.returned`
    await fs.mkdir(outputRoot)
    const rawNames = await archiveNames(archivePath)
    const rawTypes = await archiveNames(archivePath, true)
    if (rawNames.length !== rawTypes.length)
      throw new Error('Returned archive contains an unsafe entry')
    const entries = rawNames
      .map((name, index) => ({
        name: relative(name),
        type: rawTypes[index]?.[0],
      }))
      .filter(({ name }) => name !== '.')
    const names = entries.map(({ name }) => name)
    const types = entries.map(({ type }) => type)
    if (
      names.some((file) => !safe(file)) ||
      types.some((type) => type !== '-' && type !== 'd')
    )
      throw new Error('Returned archive contains an unsafe entry')
    await run('tar', ['-xzf', archivePath, '-C', outputRoot], {
      stdio: 'inherit',
    }).done
    const validatedResult = await validateReturnedPublishArtifacts({
      stage,
      outputRoot,
    })
    return {
      stage,
      outputRoot,
      artifacts: validatedResult.files,
      validatedResult,
      release,
    }
  } catch (error) {
    await release()
    throw error
  }
}
