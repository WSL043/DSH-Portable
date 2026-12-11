const REPOSITORY = 'deepseek-ai/deepseek-harness'
const RAW_BASE = `https://raw.githubusercontent.com/${REPOSITORY}`
const API_BASE = `https://api.github.com/repos/${REPOSITORY}`
const LANDLOCK_ENTRY = 'native/landlock-run/packages/entry/package.json'

const FAMILY_PATTERNS = Object.freeze({
  dsh: Object.freeze([
    'packages/!(experimental)/*/package.json',
    'apps/*/package.json',
  ]),
  vendor: Object.freeze(['vendor/*/package.json']),
})
const OPTIONAL_VENDOR_PATTERNS = Object.freeze(['vendor/im/*/package.json'])

const DSH_PACKAGE = /^packages\/([^/]+)\/([^/]+)\/package\.json$/
const APP_PACKAGE = /^apps\/[^/]+\/package\.json$/
const VENDOR_PACKAGE = /^vendor\/[^/]+\/package\.json$/
const VENDOR_IM_PACKAGE = /^vendor\/im\/[^/]+\/package\.json$/

function assertCallbacks(callbacks) {
  if (callbacks === null || typeof callbacks !== 'object') {
    throw new TypeError('readOfficialSourceMetadata requires json and text callbacks')
  }
  if (typeof callbacks.json !== 'function' || typeof callbacks.text !== 'function') {
    throw new TypeError('readOfficialSourceMetadata requires json and text callbacks')
  }
}

function assertFamilyPatterns(source) {
  const allPackages = source.includes("'packages/*/*/package.json'") || source.includes('"packages/*/*/package.json"')
  const expected = Object.values(FAMILY_PATTERNS).flat().map(pattern =>
    allPackages && pattern === 'packages/!(experimental)/*/package.json' ? 'packages/*/*/package.json' : pattern)
  const allowed = new Set([...expected, ...OPTIONAL_VENDOR_PATTERNS])
  const declarations = [...source.matchAll(/readonly\s+patterns\s*=\s*\[([\s\S]*?)\]/g)]
  if (declarations.length !== 2) throw new Error('unsupported official release family declarations')
  const declared = declarations.flatMap((match) => (
    [...match[1].matchAll(/(['"])(.*?)\1/g)].map((literal) => literal[2])
  ))

  for (const pattern of expected) {
    if (!source.includes(pattern)) {
      throw new Error(`official release family rule is missing the known glob: ${pattern}`)
    }
  }

  for (const pattern of declared) {
    if (!allowed.has(pattern)) {
      throw new Error(`unsupported official release family glob: ${pattern}`)
    }
  }
  for (const pattern of expected) {
    if (!declared.includes(pattern)) {
      throw new Error(`official release family declaration is missing the known glob: ${pattern}`)
    }
  }
  return { allPackages, includeVendorIm: declared.includes('vendor/im/*/package.json') }
}

function isVendorPackage(entryPath, includeVendorIm) {
  return VENDOR_PACKAGE.test(entryPath) || (includeVendorIm && VENDOR_IM_PACKAGE.test(entryPath))
}

function countPackedFamilies(tree, { includeVendorIm = false } = {}) {
  if (tree?.truncated !== false) {
    throw new Error('official source tree is truncated; refusing to derive package counts')
  }
  if (!Array.isArray(tree.tree)) throw new Error('official source tree has no valid entry list')

  const entries = tree.tree
  if (entries.some((entry) => (
    entry === null || typeof entry !== 'object' || typeof entry.path !== 'string' || typeof entry.type !== 'string'
  ))) {
    throw new Error('official source tree contains an invalid entry')
  }

  const paths = entries.filter((entry) => entry.type === 'blob').map((entry) => entry.path)
  const dsh = paths.filter((entry) => {
    const packageMatch = DSH_PACKAGE.exec(entry)
    return (packageMatch !== null && packageMatch[1] !== 'experimental') || APP_PACKAGE.test(entry)
  }).length
  const vendor = paths.filter((entry) => isVendorPackage(entry, includeVendorIm)).length
  if (!dsh || !vendor) throw new Error('official source tree has an empty release family')
  // Newer official releases no longer ship this standalone native package.
  // Record its actual presence; staging still validates the complete closure.
  return { dsh, vendor, landlock: paths.includes(LANDLOCK_ENTRY) ? 1 : 0 }
}

/**
 * Read the source metadata that determines the official packed package set.
 *
 * @param {string} commit - Full immutable upstream commit SHA.
 * @param {{ json: (url: string) => Promise<unknown>, text: (url: string) => Promise<string> }} callbacks - Authenticated fetch wrappers.
 * @returns {Promise<{ packageManager: string, packedFamilies: { dsh: number, vendor: number, landlock: number } }>}
 */
export async function readOfficialSourceMetadata(commit, callbacks) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) {
    throw new Error(`official source metadata requires a full commit SHA: ${commit}`)
  }
  assertCallbacks(callbacks)

  const [packageManifest, familiesSource, tree] = await Promise.all([
    callbacks.json(`${RAW_BASE}/${commit}/package.json`),
    callbacks.text(`${RAW_BASE}/${commit}/scripts/release/families.ts`),
    callbacks.json(`${API_BASE}/git/trees/${commit}?recursive=1`),
  ])

  if (familiesSource === null || typeof familiesSource !== 'string') {
    throw new Error('official release families source is not text')
  }
  const { allPackages, includeVendorIm } = assertFamilyPatterns(familiesSource)

  const packageManager = packageManifest?.packageManager
  if (typeof packageManager !== 'string' || !/^pnpm@\d+\.\d+\.\d+$/.test(packageManager)) {
    throw new Error(`official source packageManager must be pnpm@<major>.<minor>.<patch>: ${packageManager}`)
  }

  const packedFamilies = countPackedFamilies(tree, { includeVendorIm })
  if (allPackages) {
    // 0.1.6 selects every package category, then excludes private manifests.
    // Read the pinned manifests instead of assuming experimental means private.
    const selected = tree.tree.filter(entry => entry.type === 'blob' &&
      (DSH_PACKAGE.test(entry.path) || APP_PACKAGE.test(entry.path) || isVendorPackage(entry.path, includeVendorIm)))
    const counts = { dsh: 0, vendor: 0 }
    for (let offset = 0; offset < selected.length; offset += 12) {
      const batch = selected.slice(offset, offset + 12)
      const manifests = await Promise.all(batch.map(entry => callbacks.json(`${RAW_BASE}/${commit}/${entry.path}`)))
      manifests.forEach((manifest, index) => {
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid official package manifest')
        if (manifest.private !== true) counts[isVendorPackage(batch[index].path, includeVendorIm) ? 'vendor' : 'dsh']++
      })
    }
    if (!counts.dsh || !counts.vendor) throw new Error('official source tree has an empty public release family')
    Object.assign(packedFamilies, counts)
  } else if (familiesSource.includes('...PUBLIC_EXPERIMENTAL_PACKAGE_DIRECTORIES.map(')) {
    const policy = await callbacks.text(`${RAW_BASE}/${commit}/scripts/experimental-package-policy.ts`)
    const declaration = /PUBLIC_EXPERIMENTAL_PACKAGE_DIRECTORIES\s*=\s*\[([\s\S]*?)\]/.exec(policy)
    if (!declaration) throw new Error('Unsupported public experimental package policy')
    const extra = [...declaration[1].matchAll(/['"](packages\/experimental\/[^'"/]+)['"]/g)].map(match => `${match[1]}/package.json`)
    const paths = tree.tree.filter(entry => entry.type === 'blob').map(entry => entry.path)
    for (const filename of extra) if (!paths.includes(filename)) throw new Error(`Missing public experimental package: ${filename}`)
    const selected = paths.filter(filename => {
      const match = DSH_PACKAGE.exec(filename)
      return (match && match[1] !== 'experimental') || APP_PACKAGE.test(filename) || extra.includes(filename)
    })
    let count = 0
    for (let offset = 0; offset < selected.length; offset += 12) {
      const manifests = await Promise.all(selected.slice(offset, offset + 12).map(filename => callbacks.json(`${RAW_BASE}/${commit}/${filename}`)))
      count += manifests.filter(manifest => manifest.private !== true).length
    }
    packedFamilies.dsh = count
  }
  return { packageManager, packedFamilies }
}
