import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  configuredMirrors,
  DEFAULT_UPDATE_MIRRORS,
  hasCustomUpdateMirror,
  mirrorUrls,
  normalizeCustomUpdateMirror,
  readCustomUpdateMirror,
} from '../launcher/update-mirrors.mjs'
import { UPDATE_SIGNING_PUBLIC_KEYS, verifyUpdateSignature } from '../launcher/update-signature.mjs'
import { checkForUpdate, fetchJson, withMirrorRoutes } from '../launcher/update-core.mjs'

const fixture = name => readFile(new URL(`./fixtures/update-signature/${name}`, import.meta.url))
const MANIFEST = 'https://github.com/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-stable/dsh-core-index-windows-x64.json'
const response = (body, status = 200) => new Response(body, { status })

test('the built-in public key verifies a signature made by the release key and rejects any change', async () => {
  const bytes = await fixture('sample.json')
  const signature = (await fixture('sample.json.sig')).toString('utf8')
  assert.equal(verifyUpdateSignature(bytes, signature), true)
  assert.equal(verifyUpdateSignature(Buffer.concat([bytes, Buffer.from(' ')]), signature), false)
  assert.equal(verifyUpdateSignature(bytes, ''), false)
  assert.equal(verifyUpdateSignature(bytes, 'not base64 at all'), false)
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const forged = sign('sha256', bytes, { key: other.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64')
  assert.equal(verifyUpdateSignature(bytes, forged), false)
  assert.equal(verifyUpdateSignature(bytes, forged, [other.publicKey.export({ type: 'spki', format: 'pem' })]), true)
  assert.equal(UPDATE_SIGNING_PUBLIC_KEYS.length >= 1, true)
})

test('only GitHub release assets of Portable repositories get mirror routes, custom mirrors prepend defaults, and loopback HTTP is admitted', () => {
  const routes = mirrorUrls(MANIFEST, ['https://mirror.example/'])
  assert.deepEqual(routes, [`https://mirror.example/${MANIFEST}`])
  assert.deepEqual(mirrorUrls(`${MANIFEST}?_portable_check=1`, ['https://mirror.example/']), routes)
  assert.deepEqual(mirrorUrls('https://example.com/a.json'), [])
  assert.deepEqual(mirrorUrls('https://github.com/someone/else/releases/download/v1/a.json'), [])
  assert.deepEqual(mirrorUrls('http://github.com/WSL043/DSH-Portable/releases/download/v1/a.zip'), [])
  assert.deepEqual(configuredMirrors({}), DEFAULT_UPDATE_MIRRORS)
  assert.deepEqual(configuredMirrors({ DSH_PORTABLE_UPDATE_MIRRORS: 'off' }), [])
  assert.deepEqual(
    configuredMirrors({ DSH_PORTABLE_UPDATE_MIRRORS: 'https://a.example, http://insecure.example, https://b.example/' }),
    ['https://a.example/', 'https://b.example/', ...DEFAULT_UPDATE_MIRRORS],
  )
  assert.deepEqual(
    configuredMirrors({ DSH_PORTABLE_UPDATE_MIRRORS: 'http://127.0.0.1:8080, http://localhost:9000/proxy, http://[::1]:9001, http://insecure.example' }),
    ['http://127.0.0.1:8080/', 'http://localhost:9000/proxy/', 'http://[::1]:9001/', ...DEFAULT_UPDATE_MIRRORS],
  )
  assert.equal(normalizeCustomUpdateMirror('http://127.0.0.1:7890'), 'http://127.0.0.1:7890/')
  assert.equal(normalizeCustomUpdateMirror('http://localhost:7890/m'), 'http://localhost:7890/m/')
  assert.equal(normalizeCustomUpdateMirror('http://[::1]:7890'), 'http://[::1]:7890/')
  assert.throws(() => normalizeCustomUpdateMirror('http://insecure.example/'), /HTTPS/)
  assert.throws(() => normalizeCustomUpdateMirror('http://127.0.0.2:7890/'), /HTTPS/)
})

test('archives try GitHub first and then the mirrors', () => {
  const archive = 'https://github.com/WSL043/DSH-Portable-Updates/releases/download/update-channel-core-stable/core.zip'
  assert.deepEqual(withMirrorRoutes([archive], ['https://m.example/']), [archive, `https://m.example/${archive}`])
  assert.deepEqual(withMirrorRoutes(['https://cdn.example/core.zip'], ['https://m.example/']), ['https://cdn.example/core.zip'])
})

test('metadata falls back to a signed mirror after a network failure or GitHub denying access', async () => {
  const bytes = await fixture('sample.json')
  const signature = await fixture('sample.json.sig')
  const mirror = 'https://m.example/'
  const calls = []
  const serve = ({ githubDown = true, githubStatus, tamper = false, signed = true } = {}) => async input => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith('https://github.com/')) {
      if (githubStatus) return response('', githubStatus)
      if (githubDown) throw new TypeError('fetch failed')
      return response('{"from":"github"}')
    }
    if (url.endsWith('.sig')) return signed ? response(signature) : response('', 404)
    return response(tamper ? Buffer.concat([bytes, Buffer.from(' ')]) : bytes)
  }
  const options = fetchImpl => ({ allowHttp: false, fetchImpl, timeoutMs: 1000, mirrors: [mirror] })

  assert.deepEqual(await fetchJson(MANIFEST, options(serve())), { fixture: 'update-signature', schemaVersion: 1 })
  assert.equal(calls[0].startsWith('https://github.com/'), true)
  assert.equal(calls.some(url => url.startsWith(mirror)), true)

  await assert.rejects(fetchJson(MANIFEST, options(serve({ tamper: true }))), /fetch failed/)
  await assert.rejects(fetchJson(MANIFEST, options(serve({ signed: false }))), /fetch failed/)

  for (const githubStatus of [403, 429]) {
    assert.deepEqual(await fetchJson(MANIFEST, options(serve({ githubStatus }))),
      { fixture: 'update-signature', schemaVersion: 1 })
    await assert.rejects(fetchJson(MANIFEST, options(serve({ githubStatus, tamper: true }))),
      new RegExp(`HTTP ${githubStatus}`))
  }

  calls.length = 0
  assert.deepEqual(await fetchJson(MANIFEST, options(serve({ githubDown: false }))), { from: 'github' })
  assert.equal(calls.some(url => url.startsWith(mirror)), false, 'a reachable GitHub is never bypassed')

  calls.length = 0
  const notFound = async input => { calls.push(String(input)); return response('', 404) }
  await assert.rejects(fetchJson(MANIFEST, options(notFound)), /HTTP 404/)
  assert.equal(calls.length, 1, 'a 404 from GitHub is final and does not consult mirrors')
})

test('custom loopback HTTP mirror runs before github.com when preferMirrors is active and falls back on 502', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-custom-mirror-priority-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const baseStateRoot = path.join(root, 'state')
  const envStateRoot = path.join(baseStateRoot, 'environments', 'research')
  await mkdir(path.join(root, 'licenses'), { recursive: true })
  await mkdir(path.join(baseStateRoot, 'data'), { recursive: true })
  await mkdir(path.join(envStateRoot, 'data', 'runtime'), { recursive: true })
  await writeFile(path.join(root, 'licenses', 'COMPONENTS.json'), JSON.stringify({
    portableVersion: '0.9.17',
    releaseChannel: 'stable',
    dshVersion: '0.2.2-rc.5',
    updaterSchema: 1,
    shellSchema: 25,
    shellContract: 4,
    nodeVersion: process.versions.node,
  }))
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    customUpdateMirror: 'http://127.0.0.1:19876',
  }))

  assert.equal(readCustomUpdateMirror(envStateRoot), 'http://127.0.0.1:19876/')
  assert.equal(hasCustomUpdateMirror({}, envStateRoot), true)
  assert.equal(hasCustomUpdateMirror({ DSH_PORTABLE_UPDATE_MIRRORS: 'off' }, envStateRoot), false)

  const bytes = await fixture('sample.json')
  const signature = await fixture('sample.json.sig')
  const calls = []
  const customFirst = await fetchJson(MANIFEST, {
    allowHttp: false,
    timeoutMs: 1000,
    mirrors: configuredMirrors({}, readCustomUpdateMirror(envStateRoot)),
    preferMirrors: true,
    fetchImpl: async input => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('http://127.0.0.1:19876/')) {
        return url.endsWith('.sig') ? response(signature) : response(bytes)
      }
      throw new Error('origin or fallback should not be reached when custom mirror succeeds')
    },
  })
  assert.deepEqual(customFirst, { fixture: 'update-signature', schemaVersion: 1 })
  assert.equal(calls[0].startsWith('http://127.0.0.1:19876/'), true)

  // If the custom mirror returns 502, fall back to DEFAULT_UPDATE_MIRRORS and then GitHub.
  const fallbackCalls = []
  const fallbackResult = await fetchJson(MANIFEST, {
    allowHttp: false,
    timeoutMs: 1000,
    mirrors: configuredMirrors({}, readCustomUpdateMirror(envStateRoot)),
    preferMirrors: true,
    fetchImpl: async input => {
      const url = String(input)
      fallbackCalls.push(url)
      if (url.startsWith('http://127.0.0.1:19876/')) return response('', 502)
      if (url.startsWith(DEFAULT_UPDATE_MIRRORS[0])) {
        return url.endsWith('.sig') ? response(signature) : response(bytes)
      }
      throw new Error('should succeed on first default fallback mirror')
    },
  })
  assert.deepEqual(fallbackResult, { fixture: 'update-signature', schemaVersion: 1 })
  assert.equal(fallbackCalls[0].startsWith('http://127.0.0.1:19876/'), true)
  assert.equal(fallbackCalls.some(url => url.startsWith(DEFAULT_UPDATE_MIRRORS[0])), true)

  // End-to-end checkForUpdate reading customUpdateMirror from baseStateRoot (named env) with allowHttp: false.
  const checkCalls = []
  const layout = {
    root,
    baseStateRoot,
    stateRoot: envStateRoot,
    platform: process.platform,
    productUpdateCheckCache: path.join(baseStateRoot, 'data', 'runtime', 'update-check.json'),
    engineUpdateCheckCache: path.join(baseStateRoot, 'data', 'runtime', 'engine-update-check.json'),
    launchLock: path.join(envStateRoot, 'data', 'runtime', 'launcher.lock'),
  }
  const checked = await checkForUpdate({
    layout,
    scope: 'product',
    allowHttp: false,
    force: true,
    fetchImpl: async input => {
      const url = String(input)
      checkCalls.push(url)
      if (url.startsWith('http://127.0.0.1:19876/')) {
        return url.endsWith('.sig') ? response(signature) : response(bytes)
      }
      return response('', 502)
    },
  })
  assert.equal(checkCalls[0].startsWith('http://127.0.0.1:19876/'), true)
  assert.equal(checked.status, 'unavailable') // sample.json lacks portableVersion, proving custom mirror bytes were fetched & verified

  // Clearing customUpdateMirror mid-session takes effect immediately on the next read/check.
  await writeFile(path.join(baseStateRoot, 'data', 'launcher-settings.json'), JSON.stringify({
    customUpdateMirror: '',
  }))
  assert.equal(readCustomUpdateMirror(envStateRoot), '')
  assert.equal(hasCustomUpdateMirror({}, envStateRoot), false)
  assert.deepEqual(configuredMirrors({ DSH_PORTABLE_BASE_STATE_ROOT: baseStateRoot }), DEFAULT_UPDATE_MIRRORS)
  const clearedCalls = []
  await checkForUpdate({
    layout,
    scope: 'product',
    allowHttp: false,
    force: true,
    fetchImpl: async input => {
      clearedCalls.push(String(input))
      return response('', 404)
    },
  })
  assert.equal(clearedCalls.length, 1)
  assert.equal(clearedCalls[0].startsWith('https://github.com/'), true)
})
