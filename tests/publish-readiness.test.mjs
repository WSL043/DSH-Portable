import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { assertPublishReadiness } from '../scripts/assert-publish-readiness.mjs'
import { descriptorV2PatchIdentity, descriptorV2PatchIdentityFor } from '../scripts/patch-historical-descriptor.mjs'

const commit = 'a'.repeat(40)
const integrity = 'sha512-' + 'a'.repeat(86) + '=='
const previewLock = { dsh: { version: '0.1.7-rc.1', reviewedCommit: commit, npmIntegrity: integrity } }
const stableLock = { dsh: { version: '0.1.7-alpha.1', reviewedCommit: commit, integrity }, defaultPlugins: {
  imageViewer: { package: 'dsh-image-viewer', version: '0.1.2', releaseChannel: 'stable' },
  chatManager: { package: 'dsh-chat-manager', version: '1.5.1', releaseChannel: 'stable' },
} }
const passed = {
  schemaVersion: 1,
  dependencySecurity: { status: 'passed', evidence: 'verified unpacked frontend and package-manager fixture' },
  dshReviewedCommit: commit,
  dshNpmIntegrity: integrity,
  historicalSessionMigration: { status: 'passed', evidence: 'documented historical-data acceptance', compatibilityPatch: descriptorV2PatchIdentity },
}

test('the entire official Portable 1.x line cannot use Native publication even with passing core acceptance', () => {
  for (const productVersion of ['1.0.0-alpha.1', '1.0.0-alpha.199', '1.0.0', '1.1.0-beta.1', '1.4.2']) {
    assert.throws(() => assertPublishReadiness({ productVersion, previewLock, readiness: passed }), /separate clean-install qualification/)
  }
})

test('candidate publication requires historical-session evidence for its exact DSH commit', () => {
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5-alpha.1', previewLock, readiness: {
    ...passed,
    historicalSessionMigration: { status: 'blocked', evidence: null, reason: 'known upstream refusal' },
  } }), /historical-session migration/)
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5-alpha.1', previewLock, readiness: {
    ...passed,
    dshReviewedCommit: 'b'.repeat(40),
  } }), /exact reviewed core commit/)
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5-alpha.1', previewLock, readiness: {
    ...passed,
    dshNpmIntegrity: 'sha512-' + 'b'.repeat(86) + '==',
  } }), /exact reviewed core commit and package/)
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion: '0.7.5-alpha.1', previewLock, readiness: passed }))
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock, readiness: null }), /historical-session migration/)
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock, readiness: passed }))
})

test('stable Portable never publishes a beta default plugin', () => {
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock: {
    defaultPlugins: { ...stableLock.defaultPlugins, imageViewer: { package: 'dsh-image-viewer', version: '0.1.3-beta.3', releaseChannel: 'prerelease' } },
  } }), /reviewed stable versions/)
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock: { ...stableLock, defaultPlugins: {} }, readiness: passed }))
})

test('an empty default set must be explicit and retains migration and security gates', () => {
  for (const defaultPlugins of [undefined, null, [], ['dsh-image-viewer'], 'invalid', 42]) {
    assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock: { ...stableLock, defaultPlugins }, readiness: passed }), /explicit defaultPlugins object/)
  }
  const empty = { ...stableLock, defaultPlugins: {} }
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock: empty, readiness: null }), /historical-session migration/)
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock: empty, readiness: { ...passed, dependencySecurity: undefined } }), /bundled-dependency security/)
})

test('stable migration evidence cannot hide a missing or altered compatibility patch', () => {
  for (const compatibilityPatch of [undefined, { ...descriptorV2PatchIdentity, patchedSha256: '0'.repeat(64) }]) {
    assert.throws(() => assertPublishReadiness({ productVersion: '0.7.5', stableLock, readiness: {
      ...passed, historicalSessionMigration: { ...passed.historicalSessionMigration, compatibilityPatch },
    } }), /exact reviewed compatibility patch/)
  }
})

test('rc.2 migration evidence requires its own exact compatibility identity', () => {
  const lock = { ...stableLock, dsh: { ...stableLock.dsh, version: '0.1.7-rc.2' } }
  assert.throws(() => assertPublishReadiness({ productVersion: '0.7.7', stableLock: lock, readiness: passed }), /exact reviewed compatibility patch/)
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion: '0.7.7', stableLock: lock, readiness: {
    ...passed, historicalSessionMigration: { ...passed.historicalSessionMigration, compatibilityPatch: descriptorV2PatchIdentityFor('0.1.7-rc.2') },
  } }))
})

test('0.2.0-rc.1 rejects the previous identity and requires its own exact compatibility identity', () => {
  const version = '0.2.0-rc.1'
  const lock = { ...stableLock, dsh: { ...stableLock.dsh, version } }
  const productVersion = '0.8.0'
  const oldIdentity = descriptorV2PatchIdentityFor('0.1.7-rc.2')
  const identity = descriptorV2PatchIdentityFor(version)
  assert.throws(() => assertPublishReadiness({ productVersion, stableLock: lock, readiness: passed }), /exact reviewed compatibility patch/)
  assert.throws(() => assertPublishReadiness({ productVersion, stableLock: lock, readiness: {
    ...passed, historicalSessionMigration: { ...passed.historicalSessionMigration, compatibilityPatch: oldIdentity },
  } }), /exact reviewed compatibility patch/)
  assert.equal(identity.dshVersion, version)
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion, stableLock: lock, readiness: {
    ...passed, historicalSessionMigration: { ...passed.historicalSessionMigration, compatibilityPatch: identity },
  } }))
})

test('publish workflow checks candidate readiness before creating a release', async () => {
  const workflow = await readFile(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8')
  assert.ok(workflow.indexOf('scripts/assert-publish-readiness.mjs') > workflow.indexOf('scripts/version-policy.mjs'))
  assert.ok(workflow.indexOf('scripts/assert-publish-readiness.mjs') < workflow.indexOf('gh release create'))
})

test('publication refuses missing or blocked bundled-dependency security for stable and candidate', () => {
  for (const productVersion of ['0.7.5', '0.7.5-alpha.1']) {
    for (const dependencySecurity of [undefined, { status: 'blocked', evidence: 'known internal bundle risk' }, { status: 'passed', evidence: '' }]) {
      assert.throws(() => assertPublishReadiness({ productVersion, stableLock, previewLock, readiness: { ...passed, dependencySecurity } }), /bundled-dependency security/)
    }
  }
})

test('modern unpatched cores accept documented descriptor-v2 upstream-limitation while legacy patched cores reject it', () => {
  const modernLock = { ...stableLock, dsh: { ...stableLock.dsh, version: '0.3.0-rc.4' }, defaultPlugins: {} }
  const limitationReadiness = {
    ...passed,
    historicalSessionMigration: {
      status: 'upstream-limitation',
      fixture: 'released-descriptor-v2',
      restored: false,
      evidence: 'five-platform probe recorded upstream-limitation without core mutation',
      reason: 'Released descriptor-v2 subagents remain an upstream limitation on unpatched official 0.3.0-rc.4 cores.',
    },
  }
  assert.doesNotThrow(() => assertPublishReadiness({ productVersion: '0.9.25', stableLock: modernLock, readiness: limitationReadiness }))
  // Legacy allowlisted cores (e.g. 0.1.7-alpha.1) still require passed + compatibilityPatch
  assert.throws(() => assertPublishReadiness({ productVersion: '0.9.25', stableLock, readiness: limitationReadiness }), /historical-session migration/)
  // Missing fixture/restored/reason fails closed even on modern cores
  assert.throws(() => assertPublishReadiness({
    productVersion: '0.9.25',
    stableLock: modernLock,
    readiness: { ...limitationReadiness, historicalSessionMigration: { ...limitationReadiness.historicalSessionMigration, restored: true } },
  }), /historical-session migration/)
  assert.throws(() => assertPublishReadiness({
    productVersion: '0.9.25',
    stableLock: modernLock,
    readiness: { ...limitationReadiness, historicalSessionMigration: { ...limitationReadiness.historicalSessionMigration, reason: '' } },
  }), /historical-session migration/)
})
