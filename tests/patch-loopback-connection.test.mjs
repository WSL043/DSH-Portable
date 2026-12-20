import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { patchLoopbackConnection } from '../scripts/patch-loopback-connection.mjs'

// Older cores ship one client.js; newer ones split it into client.browser.js (the web UI) and client.node.js. The seam is in
// the browser build.
const libDirectory = new URL('../app/node_modules/@deepseek-ai/dsh-client-connection/lib/', import.meta.url)
const SEAM_PATTERNS = [
  'stopNetworkWatch: watchBrowserNetwork(controller)',
  'stopNetworkWatch:controller.followsBrowserNetwork?watchBrowserNetwork(controller):()=>{}',
  'stopNetworkWatch: controller.followsBrowserNetwork ? watchBrowserNetwork(controller) : () => {}',
]
async function readSeamSource() {
  for (const name of ['client.js', 'client.browser.js', 'client.node.js']) {
    const source = await readFile(new URL(name, libDirectory), 'utf8').catch(() => null)
    if (source === null) continue
    const matched = SEAM_PATTERNS.find(pattern => source.includes(pattern))
    if (matched) return { source, seam: matched }
  }
  throw new Error('no dsh-client-connection client build carries the loopback seam')
}
const original = 'stopNetworkWatch: watchBrowserNetwork(controller)'
const replacementExpression = 'handle.isLoopback ? () => {} : watchBrowserNetwork(controller)'

function count(source, value) {
  return source.split(value).length - 1
}

test('loopback patch applies to the current client seam and is idempotent', async () => {
  const { source, seam } = await readSeamSource()
  assert.equal(count(source, seam), 1)

  const patched = patchLoopbackConnection(source)
  assert.equal(count(patched, seam), 0)
  assert.match(patched, /stopNetworkWatch: handle\.isLoopback \? \(\) => \{\} : /)
  assert.match(patched, /dsh-portable-loopback-connection-v1/)
  assert.equal(patchLoopbackConnection(patched), patched)
})

test('loopback patch rejects a changed or ambiguous seam', async () => {
  const { source, seam } = await readSeamSource()
  assert.throws(
    () => patchLoopbackConnection(source.replace(seam, 'stopNetworkWatch: changed')),
    /expected 1 match, found 0/,
  )
  assert.throws(
    () => patchLoopbackConnection(`${source}\n({ ${seam} })`),
    /expected 1 match, found 2/,
  )
})

function runStopNetworkWatch(expression, isLoopback, followsBrowserNetwork = true) {
  return vm.runInNewContext(`
    const calls = []
    const controller = { followsBrowserNetwork: ${followsBrowserNetwork} }
    const handle = { isLoopback: ${String(isLoopback)} }
    const watchBrowserNetwork = () => {
      calls.push('watch')
      return () => calls.push('cleanup')
    }
    const current = { stopNetworkWatch: (${expression}) }
    current.stopNetworkWatch();
    JSON.stringify({ calls, stopType: typeof current.stopNetworkWatch })
  `)
}

test('the replacement skips network watching only for loopback and keeps cleanup otherwise', () => {
  assert.deepEqual(JSON.parse(runStopNetworkWatch('watchBrowserNetwork(controller)', true)), {
    calls: ['watch', 'cleanup'],
    stopType: 'function',
  })
  assert.deepEqual(JSON.parse(runStopNetworkWatch(replacementExpression, true)), {
    calls: [],
    stopType: 'function',
  })
  assert.deepEqual(JSON.parse(runStopNetworkWatch(replacementExpression, false)), {
    calls: ['watch', 'cleanup'],
    stopType: 'function',
  })
})

test('the official recovery option still controls browser network watching outside loopback', () => {
  const currentWatch = 'controller.followsBrowserNetwork?watchBrowserNetwork(controller):()=>{}'
  const source = `({ stopNetworkWatch:${currentWatch} })`
  const patched = patchLoopbackConnection(source)
  const expression = patched.slice(patched.indexOf(':') + 1, -2)
  assert.equal(patchLoopbackConnection(patched), patched)
  assert.deepEqual(JSON.parse(runStopNetworkWatch(expression, true)), { calls: [], stopType: 'function' })
  assert.deepEqual(JSON.parse(runStopNetworkWatch(expression, false, false)), { calls: [], stopType: 'function' })
  assert.deepEqual(JSON.parse(runStopNetworkWatch(expression, false)), { calls: ['watch', 'cleanup'], stopType: 'function' })
})

test('the command patches a core that splits the client into browser and node files', async t => {
  const { execFile } = await import('node:child_process')
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-loopback-split-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lib = path.join(root, 'node_modules', '@deepseek-ai', 'dsh-client-connection', 'lib')
  await mkdir(lib, { recursive: true })
  for (const name of ['client.browser.js', 'client.node.js']) await writeFile(path.join(lib, name), `const x = { ${original} }\n`)
  const script = fileURLToPath(new URL('../scripts/patch-loopback-connection.mjs', import.meta.url))
  await new Promise((resolve, reject) => execFile(process.execPath, [script, root], error => error ? reject(error) : resolve()))
  for (const name of ['client.browser.js', 'client.node.js']) assert.match(await readFile(path.join(lib, name), 'utf8'), /dsh-portable-loopback-connection-v1/)
  await assert.rejects(new Promise((resolve, reject) => execFile(process.execPath, [script, path.join(root, 'missing')], error => error ? reject(error) : resolve())))
})
