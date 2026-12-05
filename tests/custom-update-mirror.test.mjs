import assert from 'node:assert/strict'
import test from 'node:test'
import { configuredMirrors, DEFAULT_UPDATE_MIRRORS, normalizeCustomUpdateMirror } from '../launcher/update-mirrors.mjs'
import { withMirrorRoutes } from '../launcher/update-core.mjs'

test('normalizeCustomUpdateMirror accepts HTTPS prefixes and rejects insecure or malformed values', () => {
  assert.equal(normalizeCustomUpdateMirror(''), '')
  assert.equal(normalizeCustomUpdateMirror('  https://mirror.example.com  '), 'https://mirror.example.com/')
  assert.equal(normalizeCustomUpdateMirror('https://mirror.example.com/proxy/'), 'https://mirror.example.com/proxy/')
  assert.throws(() => normalizeCustomUpdateMirror('http://mirror.example.com/'), /HTTPS/)
  assert.throws(() => normalizeCustomUpdateMirror('https://user:pass@mirror.example.com/'), /without credentials/)
  assert.throws(() => normalizeCustomUpdateMirror('https://mirror.example.com/?a=1'), /without credentials or query/)
  assert.throws(() => normalizeCustomUpdateMirror('not a url'), /valid HTTPS URL/)
})

test('configuredMirrors puts custom mirror ahead of defaults and withMirrorRoutes supports mirror-first ordering', () => {
  const mirrors = configuredMirrors({}, 'https://fast.example.com')
  assert.equal(mirrors[0], 'https://fast.example.com/')
  assert.deepEqual(mirrors.slice(1), DEFAULT_UPDATE_MIRRORS)

  const url = 'https://github.com/WSL043/DSH-Portable/releases/download/v0.9.16/DSH-Portable-windows-x64-offline.zip'
  const defaultOrder = withMirrorRoutes([url], mirrors)
  assert.equal(defaultOrder[0], url)
  assert.equal(defaultOrder[1], `https://fast.example.com/${url}`)

  const preferMirrorOrder = withMirrorRoutes([url], mirrors, { preferMirrors: true })
  assert.equal(preferMirrorOrder[0], `https://fast.example.com/${url}`)
  assert.ok(preferMirrorOrder.includes(url))
})
