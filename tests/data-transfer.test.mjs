import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rename, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { createDataArchive, inspectDataArchive, restoreDataArchive, restoreDataArchiveAllowingPluginFailure } from '../launcher/data-transfer.mjs'
import { assertImportedSessionCompatibility } from '../launcher/session-import-preflight.mjs'
import { layoutForRoot, projectKey } from '../launcher/portable-core.mjs'

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-data-transfer-'))
  const layout = layoutForRoot(root, process.platform)
  await mkdir(path.join(layout.dshHome, 'sessions', 'workspace-a', 'session-one'), { recursive: true })
  await mkdir(path.join(layout.dshHome, 'profiles', 'web', 'node_modules', 'ignored'), { recursive: true })
  await mkdir(path.join(layout.dshHome, 'profiles', 'web', '.dsh-portable-archives'), { recursive: true })
  await mkdir(path.join(layout.dataDir, 'webview2'), { recursive: true })
  await mkdir(layout.workspace, { recursive: true })
  await writeFile(path.join(layout.dataDir, 'launcher-settings.json'), '{"updateCheck":false}\n')
  await writeFile(path.join(layout.dshHome, 'settings.yaml'), 'locale: zh-CN\n')
  await writeFile(path.join(layout.dshHome, '.credentials.yaml'), 'secret: test-only\n')
  await writeFile(path.join(layout.dshHome, 'sessions', 'workspace-a', 'session-one', 'session.jsonl.zstd'), 'session-one')
  await writeFile(path.join(layout.dshHome, 'profiles', 'web', 'package.json'), '{"dependencies":{"plugin-a":"1.0.0"}}\n')
  await writeFile(path.join(layout.dshHome, 'profiles', 'web', 'cordis.patch.yml'), 'plugins: []\n')
  await writeFile(path.join(layout.dshHome, 'profiles', 'web', 'node_modules', 'ignored', 'large.js'), 'ignore')
  await writeFile(path.join(layout.dshHome, 'profiles', 'web', '.dsh-portable-archives', 'sha512-test.tgz'), 'portable plugin archive')
  await writeFile(path.join(layout.dataDir, 'webview2', 'cache.bin'), 'ignore')
  await writeFile(path.join(layout.workspace, 'project.txt'), 'workspace')
  return { root, layout }
}

test('failed rollback retains backups and cannot fall through to plugin-free import', async t => {
  const source = await fixture()
  const target = await fixture()
  t.after(() => Promise.all([source, target].map(item => rm(item.root, { recursive: true, force: true }))))
  const archive = path.join(source.root, 'backup.dshdata')
  await createDataArchive(source.layout, archive)
  const settings = path.join(target.layout.dshHome, 'settings.yaml')
  await writeFile(settings, 'locale: en-US\n')
  let validationCalls = 0
  let failure
  const phases = []
  await assert.rejects(restoreDataArchiveAllowingPluginFailure(target.layout, archive, {
    conflict: 'replace',
    trace: phase => phases.push(phase),
    validate: async () => {
      validationCalls++
      // Actual filesystem obstruction: a file target becomes a directory.
      await rm(settings)
      await mkdir(settings)
      throw Object.assign(new Error('plugin validation failed'), { code: 'DSH_DATA_IMPORT_PROFILE_FAILED' })
    },
  }), error => {
    failure = error
    return error.code === 'DSH_DATA_IMPORT_ROLLBACK_FAILED'
  })
  assert.equal(validationCalls, 1)
  assert.equal(failure.cause.code, 'DSH_DATA_IMPORT_PROFILE_FAILED')
  assert.ok(failure.rollbackError)
  assert.ok(phases.includes('rollback-failed'))
  assert.equal(phases.includes('rollback-complete'), false)
  assert.equal(await readFile(path.join(failure.rollbackDirectory, 'data/dsh-home/settings.yaml'), 'utf8'), 'locale: en-US\n')
})

test('data archive defaults to durable settings, sessions and reproducible plugin metadata', async () => {
  const { layout } = await fixture()
  const output = path.join(layout.root, 'backup.dshdata')
  const created = await createDataArchive(layout, output)
  const inspected = await inspectDataArchive(output)

  assert.deepEqual(created.categories, ['settings', 'sessions', 'plugins'])
  assert.equal(inspected.encrypted, false)
  assert.ok(inspected.files.includes('data/dsh-home/settings.yaml'))
  assert.ok(inspected.files.includes('data/dsh-home/sessions/workspace-a/session-one/session.jsonl.zstd'))
  assert.ok(inspected.files.includes('data/dsh-home/profiles/web/package.json'))
  assert.ok(inspected.files.includes('data/dsh-home/profiles/web/.dsh-portable-archives/sha512-test.tgz'))
  assert.ok(!inspected.files.some(file => file.includes('node_modules')))
  assert.ok(!inspected.files.some(file => file.includes('webview2')))
  assert.ok(!inspected.files.includes('data/dsh-home/.credentials.yaml'))
  assert.ok(!inspected.files.includes('workspace/project.txt'))
})

test('credential export requires authenticated encryption and rejects a wrong password', async () => {
  const { layout } = await fixture()
  const output = path.join(layout.root, 'private.dshdata')
  await assert.rejects(createDataArchive(layout, output, { categories: ['credentials'] }), /password/i)
  await createDataArchive(layout, output, { categories: ['credentials'], password: 'correct horse battery staple' })
  const inspected = await inspectDataArchive(output, { password: 'correct horse battery staple' })
  assert.equal(inspected.encrypted, true)
  assert.ok(inspected.files.includes('data/dsh-home/.credentials.yaml'))
  await assert.rejects(inspectDataArchive(output, { password: 'wrong password' }), /password|decrypt|authentic/i)
})

test('plain and encrypted migration packages can carry the same user data', async () => {
  const sample = await fixture()
  const categories = ['settings', 'sessions', 'plugins', 'credentials']
  const plain = path.join(sample.layout.root, 'plain.dshdata')
  const encrypted = path.join(sample.layout.root, 'encrypted.dshdata')
  await createDataArchive(sample.layout, plain, { categories, allowUnencryptedCredentials: true })
  await createDataArchive(sample.layout, encrypted, { categories, password: 'correct horse battery staple' })
  const plainInfo = await inspectDataArchive(plain)
  const encryptedInfo = await inspectDataArchive(encrypted, { password: 'correct horse battery staple' })
  assert.equal(plainInfo.encrypted, false)
  assert.equal(encryptedInfo.encrypted, true)
  assert.deepEqual(plainInfo.files, encryptedInfo.files)
})

test('all encrypted data packages enforce the product password floor', async () => {
  const sample = await fixture()
  await assert.rejects(
    createDataArchive(sample.layout, path.join(sample.root, 'weak.dshdata'), { password: 'short' }),
    /at least 8 characters/,
  )
})

test('restore keeps target conflicts by default and imports missing data', async () => {
  const source = await fixture()
  const output = path.join(source.layout.root, 'backup.dshdata')
  await createDataArchive(source.layout, output)

  const target = await fixture()
  await writeFile(path.join(target.layout.dshHome, 'settings.yaml'), 'locale: en-US\n')
  await mkdir(path.join(target.layout.dshHome, 'sessions', 'workspace-b', 'session-two'), { recursive: true })
  await writeFile(path.join(target.layout.dshHome, 'sessions', 'workspace-b', 'session-two', 'session.jsonl.zstd'), 'target')

  const result = await restoreDataArchive(target.layout, output)
  assert.equal(await readFile(path.join(target.layout.dshHome, 'settings.yaml'), 'utf8'), 'locale: en-US\n')
  assert.equal(await readFile(path.join(target.layout.dshHome, 'sessions', 'workspace-a', 'session-one', 'session.jsonl.zstd'), 'utf8'), 'session-one')
  assert.ok(result.conflicts.includes('data/dsh-home/settings.yaml'))
  assert.equal(await readFile(path.join(target.layout.dshHome, 'sessions', 'workspace-b', 'session-two', 'session.jsonl.zstd'), 'utf8'), 'target')
})

for (const sessionFilename of ['session.jsonl.zstd', 'session.v2.jsonl.zstd', 'session.jsonl', 'session.v2.jsonl', 'session.v3.jsonl', 'session.v3.jsonl.zstd', 'session.v4.jsonl', 'session.v4.jsonl.zstd']) {
test(`restore relocates ${sessionFilename} without rewriting historical event text`, async () => {
  const source = await fixture()
  const sessionId = 'session-11111111-1111-4111-8111-111111111111'
  const workspaceStore = path.join(source.layout.dshHome, 'storages', 'workspace.json')
  const projectionStore = path.join(source.layout.dshHome, 'storages', 'session_projcache.json')
  const sourceSession = path.join(source.layout.dshHome, 'sessions', projectKey(source.layout.workspace), sessionId, sessionFilename)
  const externalWorkspace = path.join(source.root, 'external-project')
  await mkdir(path.dirname(sourceSession), { recursive: true })
  await mkdir(path.dirname(workspaceStore), { recursive: true })
  await writeFile(workspaceStore, `${JSON.stringify({ workspaces: {
    portable: { path: source.layout.workspace },
    external: { path: externalWorkspace },
  } })}\n`)
  await writeFile(projectionStore, `${JSON.stringify({ sessions: { [sessionId]: { cwd: source.layout.workspace } } })}\n`)
  const header = `${JSON.stringify({ type: 'session', id: sessionId, cwd: source.layout.workspace })}\n`
  const events = `${JSON.stringify({ type: 'user/message', data: { content: `historical ${source.layout.workspace}` } })}\n`
  const compressed = sessionFilename.endsWith('.zstd')
  if (!compressed) {
    const other = path.join(source.layout.dshHome, 'sessions/workspace-a/session-one/session.jsonl.zstd')
    await rename(other, other.replace(/\.zstd$/, ''))
  }
  const eventFrame = compressed ? zstdCompressSync(Buffer.from(events)) : Buffer.from(events)
  await writeFile(sourceSession, Buffer.concat([compressed ? zstdCompressSync(Buffer.from(header)) : Buffer.from(header), eventFrame]))

  const output = path.join(source.layout.root, 'portable-workspace.dshdata')
  await createDataArchive(source.layout, output, { categories: ['sessions'] })
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-data-transfer-relocated-'))
  const target = layoutForRoot(targetRoot, process.platform)
  if (sessionFilename === 'session.v4.jsonl') {
    const originalBytes = await readFile(sourceSession)
    const wrongHeader = `${JSON.stringify({ type: 'session', id: sessionId, cwd: path.join(source.layout.workspace, 'other') })}\n`
    await writeFile(sourceSession, wrongHeader + events)
    const incompatible = path.join(source.root, 'wrong-workspace.dshdata')
    await createDataArchive(source.layout, incompatible, { categories: ['sessions'] })
    await assert.rejects(restoreDataArchive(target, incompatible), /Session header does not match the source workspace metadata/)
    assert.equal(existsSync(target.dataDir), false, 'reject before creating target data or an import journal')
    await writeFile(sourceSession, originalBytes)
  }
  await restoreDataArchive(target, output)

  const targetSession = path.join(target.dshHome, 'sessions', projectKey(target.workspace), sessionId, sessionFilename)
  assert.equal(existsSync(path.join(target.dshHome, 'sessions', projectKey(source.layout.workspace))), false)
  const restoredWorkspaces = JSON.parse(await readFile(workspaceStore.replace(source.layout.dshHome, target.dshHome), 'utf8')).workspaces
  assert.equal(restoredWorkspaces.portable.path, target.workspace)
  assert.equal(restoredWorkspaces.external.path, externalWorkspace)
  assert.equal(JSON.parse(await readFile(projectionStore.replace(source.layout.dshHome, target.dshHome), 'utf8')).sessions[sessionId].cwd, target.workspace)
  const restoredBytes = await readFile(targetSession)
  const restoredHeader = JSON.parse((compressed ? zstdDecompressSync(restoredBytes) : restoredBytes).toString('utf8').split('\n')[0])
  assert.equal(restoredHeader.cwd, target.workspace)
  assert.equal(restoredBytes.subarray(-eventFrame.length).equals(eventFrame), true)
  const repeated = await restoreDataArchive(target, output)
  assert.deepEqual(repeated.conflicts, [])
  assert.equal(repeated.unchanged, 4)
})
}

test('restore can explicitly replace conflicts after creating a rollback snapshot', async () => {
  const source = await fixture()
  const output = path.join(source.layout.root, 'backup.dshdata')
  await createDataArchive(source.layout, output)
  const target = await fixture()
  await writeFile(path.join(target.layout.dshHome, 'settings.yaml'), 'locale: en-US\n')

  const result = await restoreDataArchive(target.layout, output, { conflict: 'replace' })
  assert.equal(await readFile(path.join(target.layout.dshHome, 'settings.yaml'), 'utf8'), 'locale: zh-CN\n')
  assert.ok(result.rollbackDirectory)
  assert.equal(await readFile(path.join(result.rollbackDirectory, 'data', 'dsh-home', 'settings.yaml'), 'utf8'), 'locale: en-US\n')
})

test('restore rolls back every imported file and validator-generated path when operability validation fails', async () => {
  const source = await fixture()
  const output = path.join(source.layout.root, 'backup.dshdata')
  await createDataArchive(source.layout, output)

  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-data-transfer-target-'))
  const layout = layoutForRoot(root, process.platform)
  await mkdir(layout.dshHome, { recursive: true })
  await writeFile(path.join(layout.dshHome, 'settings.yaml'), 'locale: en-US\n')
  const generated = path.join(layout.dshHome, 'profiles', 'web', 'node_modules')

  await assert.rejects(
    restoreDataArchive(layout, output, {
      conflict: 'replace',
      validate: async ({ transaction }) => {
        await transaction.prepareGeneratedPath(generated)
        await mkdir(generated, { recursive: true })
        await writeFile(path.join(generated, 'installed.txt'), 'generated')
        throw new Error('profile does not compose')
      },
    }),
    /profile does not compose/,
  )

  assert.equal(await readFile(path.join(layout.dshHome, 'settings.yaml'), 'utf8'), 'locale: en-US\n')
  await assert.rejects(readFile(path.join(layout.dshHome, 'profiles', 'web', 'package.json')), error => error.code === 'ENOENT')
  await assert.rejects(readFile(path.join(generated, 'installed.txt')), error => error.code === 'ENOENT')
  await assert.rejects(
    readFile(path.join(layout.dshHome, 'sessions', 'workspace-a', 'session-one', 'session.jsonl.zstd')),
    error => error.code === 'ENOENT',
  )
})

test('unrestorable plugin dependencies do not block importing sessions and settings', async () => {
  const source = await fixture()
  const archive = path.join(source.root, 'backup.dshdata')
  await createDataArchive(source.layout, archive)
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-data-transfer-fallback-'))
  const target = layoutForRoot(targetRoot)
  const result = await restoreDataArchiveAllowingPluginFailure(target, archive, {
    validate: async () => {
      const operationLogs = path.join(target.dshHome, 'profiles', 'web', '.plugin-manager', 'logs')
      await mkdir(operationLogs, { recursive: true })
      await writeFile(path.join(operationLogs, 'failed.log'), 'offline dependency unavailable')
      const failure = new Error('profile dependency restoration failed')
      failure.code = 'DSH_DATA_IMPORT_PROFILE_FAILED'
      throw failure
    },
  })
  assert.equal(result.status, 'restored-without-plugins')
  assert.deepEqual(result.categories, ['settings', 'sessions'])
  assert.deepEqual(result.deferredCategories, ['plugins'])
  assert.equal(await readFile(path.join(target.dshHome, 'settings.yaml'), 'utf8'), 'locale: zh-CN\n')
  assert.equal(await readFile(path.join(target.dshHome, 'sessions', 'workspace-a', 'session-one', 'session.jsonl.zstd'), 'utf8'), 'session-one')
  await assert.rejects(readFile(path.join(target.dshHome, 'profiles', 'web', 'package.json')), { code: 'ENOENT' })
  assert.equal(existsSync(path.join(target.dshHome, 'profiles', 'web')), false)
})

test('plugin import fallback keeps profile credentials in the encrypted archive while restoring core credentials', async () => {
  const source = await fixture()
  await writeFile(path.join(source.layout.dshHome, 'profiles', 'web', 'config.toml'), 'plugin_secret = "fixture"\n')
  const archive = path.join(source.root, 'private.dshdata')
  const password = 'correct horse battery staple'
  await createDataArchive(source.layout, archive, { categories: ['settings', 'sessions', 'plugins', 'credentials'], password })
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-data-transfer-private-fallback-'))
  const target = layoutForRoot(targetRoot)
  const result = await restoreDataArchiveAllowingPluginFailure(target, archive, {
    password,
    validate: async () => { throw Object.assign(new Error('offline plugin'), { code: 'DSH_DATA_IMPORT_PROFILE_FAILED' }) },
  })
  assert.deepEqual(result.deferredCategories, ['plugins', 'plugin-credentials'])
  assert.equal(await readFile(path.join(target.dshHome, '.credentials.yaml'), 'utf8'), 'secret: test-only\n')
  assert.equal(existsSync(path.join(target.dshHome, 'profiles', 'web')), false)
})

test('successful restore can replace generated plugin state while retaining its rollback snapshot', async () => {
  const source = await fixture()
  await writeFile(path.join(source.layout.dshHome, 'profiles', 'web', 'package.json'), '{"dependencies":{"plugin-a":"2.0.0"}}\n')
  const output = path.join(source.layout.root, 'backup.dshdata')
  await createDataArchive(source.layout, output)
  const target = await fixture()
  const generated = path.join(target.layout.dshHome, 'profiles', 'web', 'node_modules')

  const result = await restoreDataArchive(target.layout, output, {
    conflict: 'replace',
    validate: async ({ transaction }) => {
      await transaction.prepareGeneratedPath(generated)
      await mkdir(generated, { recursive: true })
      await writeFile(path.join(generated, 'installed.txt'), 'new generated state')
    },
  })

  assert.ok(result.rollbackDirectory)
  assert.equal(await readFile(path.join(generated, 'installed.txt'), 'utf8'), 'new generated state')
  assert.equal(
    await readFile(path.join(result.rollbackDirectory, 'generated', 'data', 'dsh-home', 'profiles', 'web', 'node_modules', 'ignored', 'large.js'), 'utf8'),
    'ignore',
  )
})

test('restore rejects archive entries outside their durable data category', async () => {
  const { layout } = await fixture()
  const output = path.join(layout.root, 'backup.dshdata')
  await createDataArchive(layout, output)
  const bytes = await readFile(output)
  const { gunzipSync, gzipSync } = await import('node:zlib')
  const document = JSON.parse(gunzipSync(bytes.subarray(8)).toString('utf8'))
  document.files[0].path = 'launcher/portable-cli.mjs'
  const tampered = Buffer.concat([bytes.subarray(0, 8), gzipSync(Buffer.from(JSON.stringify(document)))])
  await writeFile(output, tampered)
  await assert.rejects(inspectDataArchive(output), /does not belong/i)
})

test('incompatible physical session modes fail before writes and cannot use plugin fallback', async t => {
  const snapshot = async (root, prefix = '') => {
    const entries = []
    for (const item of await readdir(path.join(root, prefix), { withFileTypes: true })) {
      const relative = path.join(prefix, item.name)
      if (item.isDirectory()) entries.push(...await snapshot(root, relative))
      else entries.push([relative, (await readFile(path.join(root, relative))).toString('hex')])
    }
    return entries.sort(([a], [b]) => a.localeCompare(b))
  }
  for (const targetMode of ['none', 'zstd']) for (const differentId of [false, true]) {
    const source = await fixture(), target = await fixture()
    t.after(() => Promise.all([source, target].map(item => rm(item.root, { recursive: true, force: true }))))
    const filename = item => path.join(item.layout.dshHome, 'sessions/workspace-a/session-one/session.jsonl.zstd')
    if (targetMode === 'none') await rename(filename(target), filename(target).replace(/\.zstd$/, ''))
    else await rename(filename(source), filename(source).replace(/\.zstd$/, ''))
    if (differentId) await rename(path.dirname(filename(source)), path.join(path.dirname(path.dirname(filename(source))), 'other-session'))
    const archive = path.join(source.root, 'sessions.dshdata')
    await createDataArchive(source.layout, archive, { categories: ['sessions'] })
    const before = await snapshot(target.layout.dataDir)
    let validations = 0
    await assert.rejects(restoreDataArchiveAllowingPluginFailure(target.layout, archive, {
      conflict: 'replace',
      validate: () => { validations++; throw Object.assign(new Error('defer plugins'), { code: 'DSH_DATA_IMPORT_PROFILE_FAILED' }) },
    }), { code: 'DSH_DATA_IMPORT_SESSION_INCOMPATIBLE' })
    assert.equal(validations, 0)
    assert.deepEqual(await snapshot(target.layout.dataDir), before)
  }
})

test('session import preflight parses real installed runtime Cordis patches (parseEntryYaml / entryListSchema)', async t => {
  const projectRoot = path.resolve(import.meta.dirname, '..')
  const appDir = path.join(projectRoot, 'app')
  const dshBin = path.join(appDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  if (!existsSync(dshBin)) return t.skip('installed app runtime not present')
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-session-preflight-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const layout = {
    ...layoutForRoot(tempRoot),
    appDir,
    dshBin,
    desktopBridgePatch: null,
  }
  await mkdir(path.join(layout.dshHome, 'sessions'), { recursive: true })
  await mkdir(path.join(layout.dshHome, 'profiles', 'web'), { recursive: true })
  const matching = await assertImportedSessionCompatibility(layout, [
    { path: 'data/dsh-home/sessions/ws-a/session-1/session.jsonl.zstd', bytes: Buffer.from('zstd-frame') },
  ])
  assert.equal(matching.scope, 'runtime')
  assert.equal(matching.compression, 'zstd')
  assert.equal(matching.sessions, 1)
  await assert.rejects(
    assertImportedSessionCompatibility(layout, [
      { path: 'data/dsh-home/sessions/ws-a/session-1/session.jsonl', bytes: Buffer.from('plain-line\n') },
    ]),
    { code: 'DSH_DATA_IMPORT_SESSION_INCOMPATIBLE' },
  )
})
