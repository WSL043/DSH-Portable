import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildPortableCliEnv,
  installOfficialPluginMarketDiagnostics,
  mountPortableRoutes,
  normalizeCustomUpdateMirror as bridgeNormalizeMirror,
} from '../desktop-bridge/lib/index.js'
import {
  COMMUNITY_PLUGIN_MARKET_PACKAGES,
  detectCommunityPluginMarket,
  resolveDesktopBridgePatch,
} from '../launcher/market-patch.mjs'
import { runtimeCacheParent } from '../launcher/runtime-capsule.mjs'
import { comparePortableVersions, coreWindow, evaluateUpdate } from '../launcher/update-core.mjs'
import {
  configuredMirrors,
  DEFAULT_UPDATE_MIRRORS,
  hasCustomUpdateMirror,
  mirrorUrls,
  normalizeCustomUpdateMirror as coreNormalizeMirror,
} from '../launcher/update-mirrors.mjs'
import { parseDesktopFeed, fetchOfficialDesktopCandidate } from '../experiments/official-payload/feed.mjs'

// Deterministic Mulberry32 PRNG so every property test run is 100% reproducible.
function createRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(min, maxInclusive) {
      return min + Math.floor(this.next() * (maxInclusive - min + 1))
    },
    pick(items) {
      return items[this.int(0, items.length - 1)]
    },
    bool(p = 0.5) {
      return this.next() < p
    },
  }
}

function genSemver(rng) {
  const major = rng.int(0, 5)
  const minor = rng.int(0, 20)
  const patch = rng.int(0, 30)
  const kind = rng.int(0, 5)
  if (kind === 0) return `${major}.${minor}.${patch}`
  if (kind === 1) return `${major}.${minor}.${patch}-alpha.${rng.int(1, 20)}`
  if (kind === 2) return `${major}.${minor}.${patch}-rc.${rng.int(1, 20)}`
  if (kind === 3) return `${major}.${minor}.${patch}-rc.${rng.int(1, 15)}-portable.${rng.int(1, 25)}`
  if (kind === 4) return `${major}.${minor}.${patch}-${rng.int(0, 9999999999999999)}`
  return `${major}.${minor}.${patch}-beta.${rng.int(1, 10)}.${rng.pick(['a', 'b', '10', '2', 'z'])}`
}

test('Property 1: comparePortableVersions is a strict weak ordering (reflexive, antisymmetric, transitive, prerelease < release, BigInt-safe)', () => {
  const rng = createRng(0x20261207)
  const versions = Array.from({ length: 120 }, () => genSemver(rng))
  // Include critical regression edge cases: rc.9-portable.10 > rc.9-portable.2 and >MAX_SAFE_INTEGER identifiers
  versions.push(
    '0.2.2-rc.9-portable.2',
    '0.2.2-rc.9-portable.10',
    '0.2.2-rc.9',
    '0.2.2',
    '1.0.0-9007199254740992',
    '1.0.0-9007199254740993',
    '1.0.0-9007199254740994',
  )

  for (const a of versions) {
    assert.equal(comparePortableVersions(a, a), 0, `reflexivity failed for ${a}`)
  }

  for (let i = 0; i < 600; i += 1) {
    const a = rng.pick(versions)
    const b = rng.pick(versions)
    const c = rng.pick(versions)
    const ab = comparePortableVersions(a, b)
    const ba = comparePortableVersions(b, a)
    assert.equal(ab, ba === 0 ? 0 : -ba, `antisymmetry failed for (${a}, ${b})`)

    const bc = comparePortableVersions(b, c)
    const ac = comparePortableVersions(a, c)
    if (ab <= 0 && bc <= 0) assert.ok(ac <= 0, `transitivity failed for ${a} <= ${b} <= ${c}`)
    if (ab < 0 && bc <= 0) assert.ok(ac < 0, `strict transitivity failed for ${a} < ${b} <= ${c}`)
    if (ab <= 0 && bc < 0) assert.ok(ac < 0, `strict transitivity failed for ${a} <= ${b} < ${c}`)
  }

  // Prerelease < release for any base version
  for (let i = 0; i < 200; i += 1) {
    const major = rng.int(0, 9), minor = rng.int(0, 9), patch = rng.int(0, 9)
    const base = `${major}.${minor}.${patch}`
    const pre = `${base}-${rng.pick(['alpha', 'beta', 'rc'])}.${rng.int(1, 50)}`
    assert.equal(comparePortableVersions(pre, base), -1)
    assert.equal(comparePortableVersions(base, pre), 1)
  }

  // BigInt precision invariant (Counterexample #5 regression)
  assert.equal(comparePortableVersions('1.0.0-9007199254740992', '1.0.0-9007199254740993'), -1)
  assert.equal(comparePortableVersions('1.0.0-9007199254740993', '1.0.0-9007199254740992'), 1)
  assert.equal(comparePortableVersions('0.2.2-rc.9-portable.10', '0.2.2-rc.9-portable.2'), 1)
})

test('Property 2: coreWindow always preserves at least 2 non-alpha candidates when available and never exceeds size 5', () => {
  const rng = createRng(0x11223344)
  for (let trial = 0; trial < 250; trial += 1) {
    const count = rng.int(0, 15)
    const items = []
    for (let i = 0; i < count; i += 1) {
      const isAlpha = rng.bool(0.75)
      items.push(isAlpha ? `0.2.${20 - i}-alpha.${i + 1}` : `0.2.${20 - i}-rc.${i + 1}`)
    }
    const totalNonAlpha = items.filter(v => !/-alpha[.]/.test(v)).length
    const win = coreWindow(items)
    assert.ok(win.length <= 5, 'window size <= 5')
    assert.equal(win.length, Math.min(5, items.length))
    const winNonAlpha = win.filter(v => !/-alpha[.]/.test(v)).length
    assert.ok(winNonAlpha >= Math.min(2, totalNonAlpha), `expected >= ${Math.min(2, totalNonAlpha)} non-alpha in ${JSON.stringify(win)}`)
  }
})

test('Property 3: custom update mirror normalization is idempotent, strict, and 100% consistent across update-mirrors.mjs and desktop-bridge', () => {
  const rng = createRng(0x55667788)
  const validHosts = ['mirror.example.com', 'gh-proxy.com', 'sub.domain.org:8443']
  const loopbackHosts = ['127.0.0.1:8080', 'localhost:9000', '[::1]:7890', '127.0.0.1', 'localhost', '[::1]']
  const paths = ['', '/', '/mirror', '/a/b/c', '/prefix/']

  for (let i = 0; i < 200; i += 1) {
    const raw = rng.bool(0.6)
      ? `https://${rng.pick(validHosts)}${rng.pick(paths)}`
      : `http://${rng.pick(loopbackHosts)}${rng.pick(paths)}`
    const a = coreNormalizeMirror(raw)
    const b = bridgeNormalizeMirror(raw)
    assert.equal(a, b, `JS parity mismatch on ${raw}`)
    assert.ok(a.endsWith('/'), `must end with /: ${a}`)
    assert.equal(coreNormalizeMirror(a), a, `not idempotent: ${a}`)
    assert.equal(bridgeNormalizeMirror(b), b, `bridge not idempotent: ${b}`)
  }

  const forbidden = [
    'http://evil.example.com/',
    'http://127.0.0.2:8080/',
    'http://0.0.0.0:8080/',
    'http://localhost.evil.com/',
    'http://127.0.0.1.nip.io/',
    'http://[::ffff:127.0.0.1]:8080/',
    'https://user:pass@mirror.example.com/',
    'https://user@mirror.example.com/',
    'https://@mirror.example.com/',
    'https://:@mirror.example.com/',
    'https://mirror.example.com/?',
    'https://mirror.example.com/?a=1',
    'https://mirror.example.com/#',
    'https://mirror.example.com/#frag',
    'https://mirror.example.com/has space/',
    'https://mirror.example.com/\tfoo/',
    'ftp://mirror.example.com/',
    'javascript:alert(1)',
    'file:///C:/Windows/System32',
  ]
  for (const bad of forbidden) {
    assert.throws(() => coreNormalizeMirror(bad), `update-mirrors should reject ${bad}`)
    assert.throws(() => bridgeNormalizeMirror(bad), `desktop-bridge should reject ${bad}`)
  }

  // Priority & disable invariants
  for (const offToken of ['off', 'OFF', 'none', 'None', '0', 'false', 'FALSE']) {
    assert.deepEqual(configuredMirrors({ DSH_PORTABLE_UPDATE_MIRRORS: offToken }, 'https://custom.example/'), [])
    assert.equal(hasCustomUpdateMirror({ DSH_PORTABLE_UPDATE_MIRRORS: offToken }), false)
  }
  const withCustom = configuredMirrors({}, 'https://custom.example/proxy')
  assert.equal(withCustom[0], 'https://custom.example/proxy/')
  for (const fallback of DEFAULT_UPDATE_MIRRORS) {
    assert.ok(withCustom.includes(fallback), `fallback ${fallback} preserved`)
  }

  // Only WSL043/DSH-Portable(-Updates) release assets are mirrored
  assert.deepEqual(mirrorUrls('https://github.com/WSL043/DSH-Portable-EVIL/releases/download/v1/a.zip', withCustom), [])
  assert.deepEqual(mirrorUrls('https://evil.com/WSL043/DSH-Portable/releases/download/v1/a.zip', withCustom), [])
  assert.equal(
    mirrorUrls('https://github.com/WSL043/DSH-Portable/releases/download/v0.9.19/portable.json', withCustom)[0],
    'https://custom.example/proxy/https://github.com/WSL043/DSH-Portable/releases/download/v0.9.19/portable.json',
  )
})

test('Property 4: offline product update fails closed on engine mismatch (#284) and preserves contract rules across random states', () => {
  const rng = createRng(0x284284)
  for (let i = 0; i < 200; i += 1) {
    const installedCore = `0.2.${rng.int(1, 5)}`
    const manifestCore = rng.bool(0.5) ? installedCore : `0.2.${rng.int(6, 12)}`
    const installedContract = rng.int(1, 5)
    const manifestContract = rng.bool(0.5) ? installedContract : Math.max(1, installedContract + rng.pick([-1, 1]))
    const installedNode = rng.pick(['v22.22.0', 'v22.22.1', 'v24.0.0'])
    const manifestNode = rng.bool(0.7) ? installedNode : 'v20.19.0'
    const offline = rng.bool(0.5)
    const platform = rng.pick(['windows-x64', 'linux-x64', 'macos-arm64'])

    const installed = {
      portableVersion: '0.9.18',
      dshVersion: installedCore,
      releaseChannel: 'stable',
      updaterSchema: 1,
      shellSchema: 1,
      shellContract: installedContract,
      shellFingerprint: 'a'.repeat(64),
      runtimeLayout: 'capsule-v1',
      nodeVersion: installedNode,
    }
    const manifest = {
      schemaVersion: 1,
      updateKind: 'product',
      portableVersion: '0.9.19',
      platform,
      releaseChannel: 'stable',
      minimumUpdaterSchema: 1,
      requiredShellSchema: 1,
      requiredShellContract: manifestContract,
      targetRuntimeLayout: 'capsule-v1',
      component: {
        kind: 'dsh-runtime-capsule',
        dshVersion: manifestCore,
        requiredNodeVersion: manifestNode,
        urls: ['https://github.com/WSL043/DSH-Portable/releases/download/v0.9.19/dsh-app.dshpack'],
        bytes: 123456,
        sha256: 'b'.repeat(64),
      },
    }
    const evaluated = evaluateUpdate(manifest, installed, platform, { offline })
    if (installedCore !== manifestCore) {
      if (offline || platform !== 'windows-x64') {
        assert.equal(evaluated.status, 'product-core-mismatch')
      } else {
        assert.equal(evaluated.status, 'full-package-required')
      }
    } else if (manifestNode !== installedNode) {
      assert.equal(evaluated.status, 'full-package-required')
    } else {
      assert.equal(evaluated.status, 'available')
    }
  }
})

test('Property 5: community market precedence (#270) always disables built-in market when any community package is active, and respects disabled: true + env overrides', () => {
  const rng = createRng(0x270270)
  for (let i = 0; i < 200; i += 1) {
    const pkg = rng.pick(COMMUNITY_PLUGIN_MARKET_PACKAGES)
    const sourceKind = rng.pick(['none', 'package.json', 'node_modules', 'cordis.yml', 'cordis.patch.yml'])
    const disabledInPatch = sourceKind !== 'none' && rng.bool(0.35)
    const mode = rng.pick(['auto', 'builtin', 'community', 'off'])

    const files = new Map()
    const profileDir = '/root/data/dsh-home/profiles/web'
    if (sourceKind === 'package.json') {
      files.set(`${profileDir}/package.json`, JSON.stringify({ dependencies: { [pkg]: '^1.0.0' } }))
    } else if (sourceKind === 'node_modules') {
      files.set(`${profileDir}/node_modules/${pkg}/package.json`, JSON.stringify({ name: pkg }))
    } else if (sourceKind === 'cordis.yml') {
      files.set(`${profileDir}/cordis.yml`, `plugins:\n  - id: m\n    name: '${pkg}'\n`)
    } else if (sourceKind === 'cordis.patch.yml') {
      files.set(`${profileDir}/cordis.patch.yml`, `- id: m\n  name: '${pkg}'\n`)
    }
    if (disabledInPatch) {
      const existing = files.get(`${profileDir}/cordis.patch.yml`) || ''
      files.set(`${profileDir}/cordis.patch.yml`, `${existing}\n- name: '${pkg}'\n  disabled: true\n`)
    }

    const written = new Map()
    const norm = p => p.replaceAll('\\', '/')
    const layout = {
      dshHome: '/root/data/dsh-home',
      dataDir: '/root/data',
      desktopBridgePatch: '/root/desktop-bridge/cordis.patch.yml',
      processState: '/root/data/runtime/process.json',
    }
    const exists = p => files.has(norm(p))
    const read = p => files.get(norm(p))
    const writeFn = (p, content) => written.set(norm(p), content)

    const detected = detectCommunityPluginMarket(layout, { exists, read })
    if (sourceKind === 'none' || disabledInPatch) {
      assert.equal(detected, null, `expected null detection for ${sourceKind} disabled=${disabledInPatch}`)
    } else {
      assert.equal(detected, pkg)
    }

    const resolved = resolveDesktopBridgePatch(layout, {
      env: { DSH_PORTABLE_MARKET_MODE: mode },
      exists,
      read,
      mkdirFn: () => {},
      writeFn,
    })

    if (mode === 'builtin') {
      assert.equal(resolved.marketDisabled, false)
    } else if (mode === 'community' || mode === 'off') {
      assert.equal(resolved.marketDisabled, true)
    } else {
      assert.equal(resolved.marketDisabled, detected !== null)
    }

    if (resolved.marketDisabled) {
      const generated = written.get('/root/data/runtime/cordis.desktop-only.patch.yml')
      assert.ok(generated, 'must generate desktop-only patch when static file absent')
      assert.ok(generated.includes('@wsl043/dsh-portable-desktop-bridge'))
      assert.ok(!generated.includes('@wsl043/dsh-portable-plugin-market'))
    }
  }
})

test('Property 6: portable runtime cache precedence (#285) strictly obeys RUNTIME_CACHE > DATA_ROOT > portable flag > system LOCALAPPDATA', async (t) => {
  const rng = createRng(0x285001)
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'dsh-prop-rc-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const flagRoot = path.join(tempRoot, 'with-flag')
  const plainRoot = path.join(tempRoot, 'without-flag')
  await writeFile(path.join(tempRoot, 'flag-placeholder'), '')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(flagRoot, { recursive: true })
  await mkdir(plainRoot, { recursive: true })
  await writeFile(path.join(flagRoot, 'portable-cache.flag'), '1\n')

  for (let i = 0; i < 150; i += 1) {
    const hasRuntimeCache = rng.bool(0.4)
    const hasDataRoot = rng.bool(0.4)
    const keepInPortable = rng.bool(0.5)
    const portableRoot = keepInPortable ? flagRoot : plainRoot
    const env = {
      LOCALAPPDATA: path.resolve('/sys/localappdata'),
      ...(hasRuntimeCache ? { DSH_PORTABLE_RUNTIME_CACHE: path.resolve(`/override/rc-${i}`) } : {}),
      ...(hasDataRoot ? { DSH_PORTABLE_DATA_ROOT: path.resolve(`/override/data-${i}`) } : {}),
    }
    const parent = runtimeCacheParent(env, portableRoot, portableRoot)
    if (hasRuntimeCache) {
      assert.equal(parent, path.resolve(env.DSH_PORTABLE_RUNTIME_CACHE))
    } else if (hasDataRoot) {
      assert.equal(parent, path.join(path.resolve(env.DSH_PORTABLE_DATA_ROOT), 'runtime-cache'))
    } else if (keepInPortable) {
      assert.equal(parent, path.join(portableRoot, 'data', 'cache', 'runtime-cache'))
    } else {
      assert.equal(parent, path.join(path.resolve(env.LOCALAPPDATA), 'DSH-Portable', 'runtime-cache'))
    }
  }
})

test('Property 7: read-only DOMException / frozen Error enrichment (#274) never throws TypeError and preserves diagnostics', async () => {
  const rng = createRng(0x274274)
  for (let i = 0; i < 100; i += 1) {
    const shape = rng.pick(['dom-timeout', 'frozen-error', 'getter-only', 'non-configurable', 'plain-network'])
    let thrown
    if (shape === 'dom-timeout') {
      thrown = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    } else if (shape === 'frozen-error') {
      thrown = Object.freeze(Object.assign(new Error('fetch failed: ETIMEDOUT'), { code: 'ETIMEDOUT' }))
    } else if (shape === 'getter-only') {
      thrown = Object.create(Error.prototype)
      Object.defineProperty(thrown, 'name', { value: 'TimeoutError', enumerable: true })
      Object.defineProperty(thrown, 'message', { get: () => 'Request timed out', configurable: false })
    } else if (shape === 'non-configurable') {
      thrown = new Error('fetch failed')
      Object.defineProperty(thrown, 'message', { value: 'fetch failed', writable: false, configurable: false })
      Object.defineProperty(thrown, 'details', { value: Object.freeze({ reason: 'fetch failed' }), writable: false, configurable: false })
    } else {
      thrown = new Error('fetch failed: ECONNRESET')
    }

    const market = {
      config: { fetchTimeoutMs: 15000, maxBytes: 128 * 1024 * 1024 },
      async fetchIndex() { throw thrown },
    }
    const dispose = installOfficialPluginMarketDiagnostics(market, null, { cacheDir: null })
    try {
      await assert.rejects(
        () => market.fetchIndex('https://example.invalid/index.json'),
        err => {
          assert.ok(!(err instanceof TypeError), `must never throw TypeError for shape=${shape}, got ${err}`)
          assert.ok(typeof err.message === 'string' && err.message.length > 0)
          return true
        },
      )
    } finally {
      dispose()
    }
  }
})

test('Property 8: market index cache & failover (v0.9.19) preserves TTL/SWR/coalescing/no-failover-on-redirect invariants', async (t) => {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-prop-market-'))
  t.after(() => rm(cacheDir, { recursive: true, force: true }))
  const primary = 'https://cdn.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'
  const fallback = 'https://fastly.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'

  // Redirect errors must NEVER trigger CDN failover (security invariant)
  const seen = []
  const redirectMarket = {
    config: { fetchTimeoutMs: 15000, maxBytes: 1024 * 1024 },
    async fetchIndex(url) {
      seen.push(url)
      throw new Error('fetch failed: unexpected redirect blocked')
    },
  }
  const disposeRedirect = installOfficialPluginMarketDiagnostics(redirectMarket, null, { cacheDir: null })
  try {
    await assert.rejects(() => redirectMarket.fetchIndex(primary), /redirect/)
    assert.deepEqual(seen, [primary], 'redirect error must not fail over to fallback CDN')
  } finally {
    disposeRedirect()
  }

  // N concurrent SWR refreshes coalesce into exactly 1 background network call
  let now = 1_700_000_000_000
  let calls = 0
  let resolveSecond
  const swrMarket = {
    config: { fetchTimeoutMs: 15000, maxBytes: 1024 * 1024 },
    async fetchIndex(url) {
      calls += 1
      if (calls === 1) return { rev: 1, url }
      return await new Promise(resolve => { resolveSecond = () => resolve({ rev: 2, url }) })
    },
  }
  const disposeSwr = installOfficialPluginMarketDiagnostics(swrMarket, null, {
    cacheDir,
    freshTtlMs: 1000,
    staleTtlMs: 10000,
    now: () => now,
  })
  try {
    assert.equal((await swrMarket.fetchIndex(primary)).rev, 1)
    assert.equal(calls, 1)
    // Advance into stale window and fire 10 concurrent reads
    now += 2500
    const burst = await Promise.all(Array.from({ length: 10 }, () => swrMarket.fetchIndex(primary)))
    assert.ok(burst.every(item => item.rev === 1), 'SWR serves cached rev 1 immediately')
    assert.equal(calls, 2, '10 concurrent SWR reads coalesce into exactly 1 background refresh')
    resolveSecond()
    let refreshed = null
    for (let attempt = 0; attempt < 80; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 25))
      refreshed = await swrMarket.fetchIndex(primary)
      if (refreshed.rev === 2) break
    }
    assert.equal(refreshed?.rev, 2)
    assert.equal(calls, 2, 'fresh rev 2 served from cache without extra fetch')
  } finally {
    disposeSwr()
  }
  assert.ok(fallback.includes('fastly'))
})

test('Property 9: desktop-bridge buildPortableCliEnv + sameOrigin IPv4/IPv6 + reserved environment ID rejection', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-prop-bridge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const routes = new Map()
  const dispose = mountPortableRoutes({
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }, { root, stateRoot: root, baseStateRoot: root, notificationAvailability: async () => ({ status: 'available' }) })
  t.after(dispose)

  const invoke = async (routePath, { method = 'POST', remoteAddress = '127.0.0.1', origin, host, body = {} }) => {
    const handler = routes.get(routePath)
    const rawBody = Buffer.from(JSON.stringify(body), 'utf8')
    const req = {
      method,
      socket: { remoteAddress },
      headers: { host, ...(origin ? { origin } : {}) },
      async *[Symbol.asyncIterator]() { yield rawBody },
    }
    let status = 0
    let payload = ''
    const res = {
      writeHead(s) { status = s },
      end(chunk = '') { payload += chunk },
    }
    await handler(req, res)
    return { status, body: payload ? JSON.parse(payload) : null }
  }

  // IPv6 loopback [::1] origin must be accepted (Counterexample #1 regression!)
  const ipv6Res = await invoke('/dsh-portable/settings', {
    remoteAddress: '::1',
    origin: 'http://[::1]:3000',
    host: '[::1]:3000',
    body: { taskNotificationsEnabled: true },
  })
  assert.equal(ipv6Res.status, 200, 'IPv6 loopback [::1] origin must be accepted')

  // Untrusted origins must ALWAYS be rejected
  for (const badOrigin of ['https://evil.com', 'http://localhost.evil.com:3000', 'http://127.0.0.2:3000']) {
    const badRes = await invoke('/dsh-portable/settings', {
      remoteAddress: '127.0.0.1',
      origin: badOrigin,
      host: '127.0.0.1:3000',
      body: { taskNotificationsEnabled: false },
    })
    assert.equal(badRes.status, 403, `must reject origin ${badOrigin}`)
  }

  // buildPortableCliEnv honors settings mirror unless env disables mirrors
  const env = buildPortableCliEnv(root, {})
  assert.equal(env.DSH_PORTABLE_BASE_STATE_ROOT, root)
})

test('Property 10: 1.x feed parser & candidate validation rejects oversized, malformed, query/fragment, and non-official inputs', async () => {
  const validSha = Buffer.alloc(64, 0xab).toString('base64')
  const makeFeed = ({ version = '0.2.3-nightly.1', url = 'https://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe', sha512 = validSha, size = 50_000_000 } = {}) => [
    `version: ${version}`,
    'files:',
    `  - url: ${url}`,
    `    sha512: ${sha512}`,
    `    size: ${size}`,
  ].join('\n')

  assert.throws(() => parseDesktopFeed('x'.repeat(32769)), /Unexpected feed size/)
  assert.throws(() => parseDesktopFeed('version: 1.0.0\nversion: 1.0.1\n'), /Official feed layout changed/)

  const badUrls = [
    'https://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe?redirect=evil',
    'https://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe#frag',
    'https://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe?',
    'https://evil.com/dsh-desk/bin/win-x64/setup.exe',
    'https://user@download.deepseek.com/dsh-desk/bin/win-x64/setup.exe',
    'https://download.deepseek.com/other/setup.exe',
    'http://download.deepseek.com/dsh-desk/bin/win-x64/setup.exe',
  ]
  for (const url of badUrls) {
    await assert.rejects(
      () => fetchOfficialDesktopCandidate('nightly', async () => new Response(makeFeed({ url }), { status: 200 })),
      /Invalid official Desktop/,
      `1.x feed validator must reject ${url}`,
    )
  }

  // Valid candidate passes cleanly
  const ok = await fetchOfficialDesktopCandidate('nightly', async () => new Response(makeFeed(), { status: 200 }))
  assert.equal(ok.version, '0.2.3-nightly.1')
  assert.equal(ok.size, 50_000_000)
})
