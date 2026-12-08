import { access, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MARKER = 'dsh-portable-loopback-connection-v1'
const ORIGINAL = /\bstopNetworkWatch:\s*(watchBrowserNetwork\(controller\)|controller\.followsBrowserNetwork\s*\?\s*watchBrowserNetwork\(controller\)\s*:\s*\(\)\s*=>\s*\{\s*\})(?=\s*[,}])/gu

export function patchLoopbackConnection(source) {
  if (source.includes(MARKER)) return source
  const matches = [...source.matchAll(ORIGINAL)].length
  if (matches !== 1) throw new Error(`Loopback connection seam changed: expected 1 match, found ${matches}`)
  // Preserve the upstream followBrowserNetwork policy for non-local connections.
  return source.replace(ORIGINAL, (_, watch) =>
    `stopNetworkWatch: handle.isLoopback ? () => {} : ${watch} /* ${MARKER} */`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw new Error('usage: node patch-loopback-connection.mjs <app root>')
  const appRoot = path.resolve(process.argv[2])
  const lib = path.join(appRoot, 'node_modules', '@deepseek-ai', 'dsh-client-connection', 'lib')
  // Older cores ship one client.js; newer ones split it into client.browser.js (the web UI) and client.node.js.
  const present = []
  for (const name of ['client.js', 'client.browser.js', 'client.node.js']) {
    const filename = path.join(lib, name)
    if (await access(filename).then(() => true, () => false)) present.push(filename)
  }
  if (present.length === 0) throw new Error(`Loopback connection client not found under ${lib}`)
  for (const filename of present) {
    const source = await readFile(filename, 'utf8')
    const patched = patchLoopbackConnection(source)
    if (patched !== source) await writeFile(filename, patched, 'utf8')
    console.log(filename)
  }
}
