import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateUpstream } from './upstream-state.mjs'
import { readOfficialSourceMetadata } from './upstream-source-metadata.mjs'
import { upstreamRequestHeaders } from './upstream-request-headers.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tag = process.argv.includes('--latest') ? 'latest' : 'next'
const inspectOnly = process.argv.includes('--inspect')

async function json(url) {
  const requestHeaders = upstreamRequestHeaders(url)
  const response = await fetch(url, { headers: requestHeaders })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  return response.json()
}

async function text(url) {
  const response = await fetch(url, { headers: upstreamRequestHeaders(url) })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  return response.text()
}

async function officialTagCommit(version) {
  const ref = await json(`https://api.github.com/repos/deepseek-ai/deepseek-harness/git/ref/tags/dsh-v${version}`)
  let object = ref?.object
  if (object?.type === 'tag') {
    const annotated = await json(`https://api.github.com/repos/deepseek-ai/deepseek-harness/git/tags/${object.sha}`)
    object = annotated?.object
  }
  if (object?.type !== 'commit' || !/^[0-9a-f]{40}$/.test(object.sha ?? '')) {
    throw new Error(`official tag dsh-v${version} does not resolve to a commit`)
  }
  return { sha: object.sha }
}

const [distTags, commit, currentLock, rejected] = await Promise.all([
  json('https://registry.npmjs.org/-/package/@deepseek-ai%2Fdsh/dist-tags'),
  json('https://api.github.com/repos/deepseek-ai/deepseek-harness/commits/master'),
  readFile(path.join(root, 'upstream.lock.json'), 'utf8').then(JSON.parse),
  readFile(path.join(root, 'rejected-official-candidates.json'), 'utf8').then(JSON.parse),
])
if (rejected.schemaVersion !== 1 || !Array.isArray(rejected.candidates)
  || rejected.candidates.some(candidate => !/^\d+\.\d+\.\d+-(?:alpha|beta|rc)\.\d+$/.test(candidate.version ?? '')
    || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(candidate.integrity ?? '')
    || typeof candidate.reason !== 'string' || !candidate.reason.trim())) {
  throw new Error('invalid rejected official candidate policy')
}
const needsRegistry = [distTags.latest, distTags.next]
  .filter(Boolean)
  .some(version => version !== currentLock.dsh.version)
const registry = needsRegistry
  ? await json('https://registry.npmjs.org/@deepseek-ai%2Fdsh')
  : {
      'dist-tags': distTags,
      versions: {
        [currentLock.dsh.version]: { dist: { integrity: currentLock.dsh.integrity } },
      },
    }
const provisional = evaluateUpstream({
  lock: currentLock,
  registry,
  commit,
  requestedTag: tag,
  rejectedCandidates: rejected.candidates,
})
const packageCommit = provisional.version === currentLock.dsh.version
  ? { sha: currentLock.dsh.reviewedCommit }
  : await officialTagCommit(provisional.version)
const state = evaluateUpstream({
  lock: currentLock,
  registry,
  commit,
  packageCommit,
  requestedTag: tag,
  rejectedCandidates: rejected.candidates,
})
const { changed, version } = state
if (changed && !inspectOnly) {
  const sourceMetadata = await readOfficialSourceMetadata(state.commit, { json, text })
  const noticesResponse = await fetch(
    `https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/${state.commit}/THIRD_PARTY_NOTICES.md`,
    {
      headers: upstreamRequestHeaders('https://raw.githubusercontent.com/'),
    },
  )
  if (!noticesResponse.ok) {
    throw new Error(`official notices returned HTTP ${noticesResponse.status}`)
  }
  const noticesSha256 = createHash('sha256')
    .update(Buffer.from(await noticesResponse.arrayBuffer()))
    .digest('hex')
  const marketManifestPath = path.join(root, 'app', 'vendor', 'dsh-portable-plugin-market', 'package.json')
  const marketManifest = JSON.parse(await readFile(marketManifestPath, 'utf8'))
  const settingsPeer = String(marketManifest.peerDependencies?.['@deepseek-ai/dsh-settings'] ?? '').trim()
  const verifiedTrain = `^${version}`
  const verifiedRanges = settingsPeer.split(/\s*\|\|\s*/).filter(Boolean)
  if (!verifiedRanges.includes(verifiedTrain)) {
    marketManifest.peerDependencies ??= {}
    marketManifest.peerDependencies['@deepseek-ai/dsh-settings'] = [...verifiedRanges, verifiedTrain].join(' || ')
  }
  const marketLockPath = path.join(path.dirname(marketManifestPath), 'pnpm-lock.yaml')
  const marketLock = await readFile(marketLockPath, 'utf8')
  const settingsEntry = /^(      '@deepseek-ai\/dsh-settings':\r?\n        specifier: )[^\r\n]+$/gm
  if ([...marketLock.matchAll(settingsEntry)].length !== 1) {
    throw new Error('Expected one vendored market settings peer in the lockfile root importer')
  }
  const updatedMarketLock = marketLock.replace(settingsEntry,
    (_, prefix) => prefix + marketManifest.peerDependencies['@deepseek-ai/dsh-settings'])

  const runtimeManifestPath = path.join(root, 'app', 'package.json')
  const packageLockPath = path.join(root, 'app', 'package-lock.json')
  const runtimeManifest = JSON.parse(await readFile(runtimeManifestPath, 'utf8'))
  // Official runtime packages share a release train. Resolve the new train
  // together without constraints from the previous train's transitive lock.
  for (const name of Object.keys(runtimeManifest.dependencies)) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) runtimeManifest.dependencies[name] = version
  }
  runtimeManifest.version = version
  runtimeManifest.dependencies.pnpm = currentLock.pnpm.version
  const installArgs = ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']

  const npmCliCandidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(path.dirname(process.execPath)), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(Boolean)
  const npmCli = npmCliCandidates.find((candidate) => existsSync(candidate))
  if (process.platform === 'win32' && !npmCli) {
    throw new Error(`npm CLI was not found beside the active Node runtime. Checked:\n${npmCliCandidates.join('\n')}`)
  }
  const command = process.platform === 'win32' ? process.execPath : 'npm'
  const args = process.platform === 'win32' ? [npmCli, ...installArgs] : installArgs
  const stagingRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-upstream-lock-'))
  let packageLock
  try {
    const manifests = [
      ['app/package.json', runtimeManifest],
      ['app/vendor/dsh-portable-plugin-market/package.json', marketManifest],
      ['desktop-bridge/package.json', JSON.parse(await readFile(path.join(root, 'desktop-bridge/package.json'), 'utf8'))],
    ]
    for (const [relative, manifest] of manifests) {
      const file = path.join(stagingRoot, relative)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(manifest), 'utf8')
    }
    const install = spawnSync(command, args, {
      cwd: path.join(stagingRoot, 'app'),
      encoding: 'utf8',
      timeout: 30 * 60 * 1000,
      windowsHide: true,
    })
    if (install.error || install.status !== 0) {
      const signal = install.signal ? ` signal=${install.signal}` : ''
      throw new Error(`npm lock refresh failed${signal}:\n${install.error?.message || install.stderr || install.stdout}`)
    }
    packageLock = JSON.parse(await readFile(path.join(stagingRoot, 'app/package-lock.json'), 'utf8'))
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
  const lockedDsh = packageLock.packages?.['node_modules/@deepseek-ai/dsh']
  if (lockedDsh?.version !== version || lockedDsh?.integrity !== state.integrity) {
    throw new Error('refreshed package lock does not match the official npm version and integrity')
  }
  const scriptPackages = ['@deepseek-ai/dsh-subprocess-local', '@google/genai', 'koffi', 'node-pty', 'protobufjs']
  const lockedScriptVersions = Object.fromEntries(scriptPackages.map((name) => [
    name,
    packageLock.packages?.[`node_modules/${name}`]?.version,
  ]))
  const missingScriptPackages = scriptPackages.filter((name) => !lockedScriptVersions[name])
  if (missingScriptPackages.length > 0) {
    throw new Error(`refreshed package lock is missing required runtime dependencies: ${missingScriptPackages.join(', ')}`)
  }
  runtimeManifest.allowScripts = Object.fromEntries(scriptPackages.map((name) => [
    `${name}@${lockedScriptVersions[name]}`,
    true,
  ]))
  await writeFile(runtimeManifestPath, `${JSON.stringify(runtimeManifest, null, 2)}\n`, 'utf8')
  await writeFile(packageLockPath, `${JSON.stringify(packageLock, null, 2)}\n`, 'utf8')
  await writeFile(marketManifestPath, `${JSON.stringify(marketManifest, null, 2)}\n`, 'utf8')
  await writeFile(marketLockPath, updatedMarketLock, 'utf8')
  currentLock.dsh.version = version
  currentLock.dsh.tag = `dsh-v${version}`
  currentLock.dsh.integrity = state.integrity
  currentLock.dsh.reviewedCommit = state.commit
  currentLock.dsh.noticesSha256 = noticesSha256
  currentLock.dsh.packageManager = sourceMetadata.packageManager
  currentLock.dsh.packedFamilies = sourceMetadata.packedFamilies
  const target = path.join(root, 'upstream.lock.json')
  const temporary = `${target}.tmp`
  await writeFile(temporary, `${JSON.stringify(currentLock, null, 2)}\n`, 'utf8')
  await rename(temporary, target)
}

const result = {
  changed,
  packageChanged: state.packageChanged,
  sourceChanged: state.sourceChanged,
  blocked: state.blocked ?? false,
  rejectedVersion: state.rejectedVersion,
  reason: state.reason,
  tag: state.selectedTag,
  version,
  commit: state.commit,
  sourceCommit: state.sourceCommit,
}
console.log(JSON.stringify(result, null, 2))
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, [
    `changed=${changed}`,
    `blocked=${state.blocked ?? false}`,
    `rejected_version=${state.rejectedVersion ?? ''}`,
    `version=${version}`,
    `commit=${state.commit}`,
    `source_commit=${state.sourceCommit}`,
    `source_changed=${state.sourceChanged}`,
    '',
  ].join('\n'))
}
