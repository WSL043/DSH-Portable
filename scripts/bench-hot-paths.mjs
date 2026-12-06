import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

import { installOfficialPluginMarketDiagnostics } from '../desktop-bridge/lib/index.js'
import { comparePortableVersions } from '../launcher/update-core.mjs'
import { detectCommunityPluginMarket } from '../launcher/market-patch.mjs'
import { startSourceCache } from '../launcher/startup-source-cache.mjs'
import { createRuntimeCapsule } from './create-runtime-capsule.mjs'

function fmt(ms) {
  return ms < 1 ? `${(ms * 1000).toFixed(1)}us` : `${ms.toFixed(2)}ms`
}

async function benchMarketIndexCache() {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-bench-market-'))
  try {
    // Realistic ~9.8 MB awesome-index.json payload (matching real jsDelivr index size)
    const plugins = []
    for (let i = 0; i < 36000; i += 1) {
      plugins.push({
        name: `dsh-plugin-bench-${i}`,
        version: '1.2.3',
        description: `Benchmark plugin entry #${i} with realistic metadata payload for awesome-index sizing and JSON parse throughput testing.`,
        keywords: ['dsh', 'plugin', 'benchmark', `cat-${i % 20}`],
        author: { name: `author-${i % 100}` },
        downloads: i * 17,
      })
    }
    const payload = { format: 1, generatedAt: '2026-12-07T00:00:00Z', plugins }
    const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    const url = 'https://cdn.jsdelivr.net/gh/WSL043/DSH-Portable-Updates@market-index/awesome-index.json'
    let now = 1_700_000_000_000
    const market = {
      config: { fetchTimeoutMs: 15000, maxBytes: 128 * 1024 * 1024 },
      async fetchIndex() { return payload },
    }
    const dispose = installOfficialPluginMarketDiagnostics(market, null, {
      cacheDir,
      freshTtlMs: 30 * 60 * 1000,
      staleTtlMs: 24 * 60 * 60 * 1000,
      now: () => now,
    })
    try {
      // Populate disk cache once
      await market.fetchIndex(url)
      now += 1000
      // Measure uncached cold disk read + JSON.parse baseline via a fresh adapter instance
      const coldMarket = {
        config: { fetchTimeoutMs: 15000, maxBytes: 128 * 1024 * 1024 },
        async fetchIndex() { return payload },
      }
      const coldDispose = installOfficialPluginMarketDiagnostics(coldMarket, null, {
        cacheDir,
        freshTtlMs: 30 * 60 * 1000,
        staleTtlMs: 24 * 60 * 60 * 1000,
        now: () => now,
      })
      const coldT0 = performance.now()
      await coldMarket.fetchIndex(url)
      const coldDiskReadMs = performance.now() - coldT0
      coldDispose()

      // Warmup 1 call on hot adapter
      await market.fetchIndex(url)
      const iterations = 50
      const t0 = performance.now()
      for (let i = 0; i < iterations; i += 1) {
        now += 100
        const data = await market.fetchIndex(url)
        if (!data || data.plugins.length !== 36000) throw new Error('bad payload')
      }
      const elapsed = performance.now() - t0
      const perCallMs = elapsed / iterations
      return {
        name: '0.x market-index cache hit (~9.8MB awesome-index.json)',
        payloadMiB: Number((payloadBytes / (1024 * 1024)).toFixed(2)),
        coldDiskReadMs: Number(coldDiskReadMs.toFixed(2)),
        iterations,
        totalMs: Number(elapsed.toFixed(3)),
        perCallMs: Number(perCallMs.toFixed(4)),
        speedupVsDisk: Number((coldDiskReadMs / perCallMs).toFixed(1)),
      }
    } finally {
      dispose()
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
}

function benchSemverCompare() {
  const versions = [
    '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.9-portable.1', '0.2.2-rc.9-portable.2',
    '0.2.2-rc.9-portable.10', '0.2.2', '0.2.3-alpha.1', '0.2.3-alpha.2',
    '0.2.3-alpha.10', '0.9.16', '0.9.17', '0.9.18', '0.9.19', '1.0.0-alpha.6',
  ]
  const iterations = 20000
  // Warmup
  for (let i = 0; i < 200; i += 1) comparePortableVersions(versions[i % versions.length], versions[(i + 3) % versions.length])
  const t0 = performance.now()
  let acc = 0
  for (let i = 0; i < iterations; i += 1) {
    for (let j = 0; j < versions.length - 1; j += 1) {
      acc += comparePortableVersions(versions[j], versions[j + 1])
    }
  }
  const elapsed = performance.now() - t0
  const calls = iterations * (versions.length - 1)
  return {
    name: '0.x comparePortableVersions',
    calls,
    acc,
    totalMs: Number(elapsed.toFixed(3)),
    perCallUs: Number(((elapsed * 1000) / calls).toFixed(4)),
  }
}

function benchMarketPatchDetect() {
  const layout = { dshHome: '/virtual/dsh-home' }
  const files = new Map([
    ['/virtual/dsh-home/profiles/web/package.json', JSON.stringify({ dependencies: { 'foo-a': '1.0.0', 'foo-b': '2.0.0' } })],
    ['/virtual/dsh-home/profiles/web/cordis.yml', 'plugins:\n  - id: foo\n    name: foo-a\n  - id: bar\n    name: bar-b\n'],
    ['/virtual/dsh-home/profiles/web/cordis.patch.yml', '- id: desk\n  name: "@wsl043/dsh-portable-desktop-bridge"\n'],
  ])
  const norm = p => p.replaceAll('\\', '/')
  const exists = p => files.has(norm(p))
  const read = p => files.get(norm(p))
  const iterations = 10000
  for (let i = 0; i < 200; i += 1) detectCommunityPluginMarket(layout, { exists, read })
  const t0 = performance.now()
  let found = 0
  for (let i = 0; i < iterations; i += 1) {
    if (detectCommunityPluginMarket(layout, { exists, read })) found += 1
  }
  const elapsed = performance.now() - t0
  return {
    name: '0.x detectCommunityPluginMarket (regex)',
    iterations,
    found,
    totalMs: Number(elapsed.toFixed(3)),
    perCallUs: Number(((elapsed * 1000) / iterations).toFixed(4)),
  }
}

async function benchStartupSourceCache() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-bench-src-'))
  try {
    const app = path.join(root, 'build')
    const pkgCount = 30
    const filesPerPkg = 20 // 600 modules
    for (let p = 0; p < pkgCount; p += 1) {
      const dir = path.join(app, 'node_modules', `bench-pkg-${p}`)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: `bench-pkg-${p}`, type: 'module' }))
      for (let f = 0; f < filesPerPkg; f += 1) {
        const next = f + 1 < filesPerPkg ? `import v from './m${f + 1}.mjs'; export default v + 1;` : `export default ${p};`
        await writeFile(path.join(dir, `m${f}.mjs`), next)
      }
    }
    const manifest = await createRuntimeCapsule(app, path.join(root, 'runtime', 'DSH-App.dshpack'), path.join(root, 'runtime-capsule.json'), { level: 1 })
    const runtime = path.join(root, manifest.sha256)
    await mkdir(path.join(runtime, 'app', 'node_modules'), { recursive: true })
    // Mirror minimal files so import resolves cleanly
    for (let p = 0; p < pkgCount; p += 1) {
      const dir = path.join(runtime, 'app', 'node_modules', `bench-pkg-${p}`)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: `bench-pkg-${p}`, type: 'module' }))
      for (let f = 0; f < filesPerPkg; f += 1) {
        await writeFile(path.join(dir, `m${f}.mjs`), 'throw new Error("disk read")')
      }
    }
    const cacheDir = path.join(root, 'cache')
    // Run 1: learn pack from capsule
    const first = startSourceCache(root, runtime, {}, { cacheDir })
    for (let p = 0; p < pkgCount; p += 1) {
      await import(pathToFileURL(path.join(runtime, 'app', 'node_modules', `bench-pkg-${p}`, 'm0.mjs')).href)
    }
    const firstStats = first.finish()
    await new Promise(resolve => setTimeout(resolve, 400))

    // Run 2: measure warm pack prepare + resolve + load (with fresh query-less ESM module paths via second set? Use pack prepare timing!)
    const prepareRuns = 10
    let prepareSum = 0
    for (let r = 0; r < prepareRuns; r += 1) {
      const c = startSourceCache(root, runtime, {}, { cacheDir })
      prepareSum += c.result.prepareMs
      c.finish()
    }
    return {
      name: '0.x startup-source-cache (600 modules)',
      capsulePrepareMs: firstStats.prepareMs,
      resolveCalls: firstStats.resolveCalls,
      resolveCacheHits: firstStats.resolveCacheHits,
      resolveHookMs: firstStats.resolveHookMs,
      loadCalls: firstStats.loadCalls,
      loadHookMs: firstStats.loadHookMs,
      avgPackPrepareMs: Number((prepareSum / prepareRuns).toFixed(2)),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function bench1xFeedParse() {
  const feedModUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', 'experiments', 'official-payload', 'feed.mjs')).href
  const { parseDesktopFeed } = await import(feedModUrl)
  const sample = [
    'version: 0.2.3-nightly.20261207',
    'files:',
    '  - url: >-',
    '      https://download.deepseek.com/dsh-desk/bin/win-x64/DeepSeek-Harness-Setup-0.2.3.exe',
    '    sha512: >-',
    '      AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
    '    size: 123456789',
    'path: DeepSeek-Harness-Setup-0.2.3.exe',
    'releaseDate: "2026-12-07T00:00:00.000Z"',
  ].join('\n')
  const iterations = 50000
  for (let i = 0; i < 500; i += 1) parseDesktopFeed(sample)
  const t0 = performance.now()
  let totalSize = 0
  for (let i = 0; i < iterations; i += 1) {
    totalSize += parseDesktopFeed(sample).size
  }
  const elapsed = performance.now() - t0
  return {
    name: '1.x parseDesktopFeed',
    iterations,
    totalSize,
    totalMs: Number(elapsed.toFixed(3)),
    perCallUs: Number(((elapsed * 1000) / iterations).toFixed(4)),
  }
}

const results = []
results.push(await benchMarketIndexCache())
results.push(benchSemverCompare())
results.push(benchMarketPatchDetect())
results.push(await benchStartupSourceCache())
results.push(await bench1xFeedParse())

console.log(JSON.stringify(results, null, 2))
for (const r of results) {
  const metric = r.perCallMs != null ? `${fmt(r.perCallMs)}/call`
    : r.perCallUs != null ? `${r.perCallUs}us/call`
      : `packPrepare=${r.avgPackPrepareMs}ms, resolve=${r.resolveHookMs}ms, load=${r.loadHookMs}ms`
  console.log(`- ${r.name}: ${metric}`)
}
