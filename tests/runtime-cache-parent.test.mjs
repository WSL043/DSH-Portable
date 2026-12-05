import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { runtimeCacheParent } from '../launcher/runtime-capsule.mjs'

test('the runtime cache follows DSH_PORTABLE_DATA_ROOT unless a specific cache is configured', () => {
  const dataRoot = path.join(os.tmpdir(), 'dsh-portable-data-root')
  const specificCache = path.join(os.tmpdir(), 'dsh-portable-runtime-cache')
  assert.equal(
    runtimeCacheParent({ DSH_PORTABLE_DATA_ROOT: dataRoot }),
    path.join(path.resolve(dataRoot), 'runtime-cache'),
  )
  assert.equal(
    runtimeCacheParent({ DSH_PORTABLE_DATA_ROOT: dataRoot, DSH_PORTABLE_RUNTIME_CACHE: specificCache }),
    path.resolve(specificCache),
  )
  assert.throws(
    () => runtimeCacheParent({ DSH_PORTABLE_DATA_ROOT: 'relative/data-root' }),
    /DSH_PORTABLE_DATA_ROOT must be an absolute path/,
  )
})

test('the runtime cache stays inside the portable folder when keepCacheInPortableFolder or portable-cache.flag is enabled', async (t) => {
  const portableRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-portable-cache-flag-'))
  t.after(() => rm(portableRoot, { recursive: true, force: true }))
  await mkdir(path.join(portableRoot, 'data'), { recursive: true })
  await writeFile(path.join(portableRoot, 'data', 'launcher-settings.json'), JSON.stringify({ keepCacheInPortableFolder: true }))
  assert.equal(
    runtimeCacheParent({}, portableRoot),
    path.join(path.resolve(portableRoot), 'data', 'cache', 'runtime-cache'),
  )
  // Explicit DSH_PORTABLE_DATA_ROOT still takes precedence
  const explicit = path.join(os.tmpdir(), 'dsh-portable-explicit-root')
  assert.equal(
    runtimeCacheParent({ DSH_PORTABLE_DATA_ROOT: explicit }, portableRoot),
    path.join(path.resolve(explicit), 'runtime-cache'),
  )
})
