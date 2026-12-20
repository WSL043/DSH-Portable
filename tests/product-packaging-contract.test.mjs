import { readBootstrapSource } from './helpers/bootstrap-source.mjs'
import { readLauncherSource } from './helpers/launcher-source.mjs'
import { readNativeWorkflow } from './helpers/read-native-workflow.mjs'
import assert from 'node:assert/strict'
import { access, readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inflateSync } from 'node:zlib'

import { classifyProductVersion } from '../scripts/version-policy.mjs'
import { renderReleaseNotes, upstreamLockNameForTag } from '../scripts/render-release-notes.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFile(path.join(root, name), 'utf8')
const exists = async (name) => access(path.join(root, name)).then(() => true, () => false)
const regexEscape = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function decodeIconPng(png) {
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idat = []
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    }
    offset += 12 + length
  }
  assert.equal(bitDepth, 8, 'icon PNGs must use 8-bit channels')
  assert.equal(colorType, 6, 'icon PNGs must retain an RGBA alpha channel')
  const bytesPerPixel = 4
  const stride = width * bytesPerPixel
  const compressed = inflateSync(Buffer.concat(idat))
  const rows = Buffer.alloc(height * stride)
  for (let y = 0, inputOffset = 0; y < height; y += 1) {
    const filter = compressed[inputOffset]
    inputOffset += 1
    for (let x = 0; x < stride; x += 1) {
      const raw = compressed[inputOffset + x]
      const left = x >= bytesPerPixel ? rows[y * stride + x - bytesPerPixel] : 0
      const up = y > 0 ? rows[(y - 1) * stride + x] : 0
      const upperLeft = y > 0 && x >= bytesPerPixel ? rows[(y - 1) * stride + x - bytesPerPixel] : 0
      let value = raw
      if (filter === 1) value = raw + left
      else if (filter === 2) value = raw + up
      else if (filter === 3) value = raw + Math.floor((left + up) / 2)
      else if (filter === 4) {
        const p = left + up - upperLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upperLeft)
        value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upperLeft)
      } else assert.equal(filter, 0, `unsupported PNG filter ${filter}`)
      rows[y * stride + x] = value & 0xff
    }
    inputOffset += stride
  }
  const alphaAt = (x, y) => rows[y * stride + x * bytesPerPixel + 3]
  return { width, rows, cornerAlphas: [alphaAt(0, 0), alphaAt(width - 1, 0), alphaAt(0, height - 1), alphaAt(width - 1, height - 1)] }
}

function icoPngFrames(ico) {
  assert.equal(ico.readUInt16LE(2), 1)
  const count = ico.readUInt16LE(4)
  return Array.from({ length: count }, (_, index) => {
    const entry = 6 + index * 16
    const length = ico.readUInt32LE(entry + 8)
    const offset = ico.readUInt32LE(entry + 12)
    return ico.subarray(offset, offset + length)
  })
}

test('the public product identity is DSH-Portable everywhere users see it', async () => {
  const manifest = JSON.parse(await read('package.json'))
  assert.equal(manifest.name, 'dsh-portable')
  assert.ok(['stable', 'candidate'].includes(classifyProductVersion(manifest.version).channel))

  const chineseReadme = await read('README.zh-CN.md')
  const englishReadme = await read('README.md')
  const userReadme = await read('templates/USER-README.zh-CN.txt')
  const userReadmeEnglish = await read('templates/USER-README.en.txt')
  const combined = `${chineseReadme}\n${englishReadme}\n${userReadme}\n${userReadmeEnglish}`
  assert.match(chineseReadme, /<h1 align="center">DSH-Portable<\/h1>/)
  assert.match(englishReadme, /<h1 align="center">DSH-Portable<\/h1>/)
  assert.match(userReadme, /^DSH-Portable$/m)
  assert.doesNotMatch(combined, /DeepSeek Harness Windows Portable|community\.1|Unofficial community packaging/i)
  assert.doesNotMatch(userReadme, /reviewed commit|build script|npm lock|promotion|development history/i)
})

test('the GitHub landing page gives beginners one obvious download path', async () => {
  const chineseReadme = await read('README.zh-CN.md')
  const englishReadme = await read('README.md')
  const recommendedUrl = 'https://github.com/WSL043/DSH-Portable/releases/latest/download/DSH-Portable-windows-x64.exe'

  assert.match(chineseReadme, /<img[^>]+assets\/DSH-Portable\.svg[^>]+alt="DeepSeek Harness"/i)
  assert.match(englishReadme, /Start in 3 steps/i)
  assert.match(chineseReadme, /三步启动/)
  assert.match(englishReadme, new RegExp(recommendedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(chineseReadme, new RegExp(recommendedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.ok(chineseReadme.indexOf(recommendedUrl) < chineseReadme.indexOf('<details>'), 'the recommended download must appear before advanced choices')
  assert.doesNotMatch(englishReadme.slice(0, englishReadme.indexOf('<details>')), /\|\s*Download\s*\|\s*Use case\s*\|/i)
  assert.doesNotMatch(englishReadme, /Each release includes a `\.sha256` file/i)
  assert.doesNotMatch(chineseReadme, /不用配置 Node\.js|不需要安装 Node\.js/)
  assert.match(chineseReadme, /会话、设置、插件和工作区/)
  assert.match(chineseReadme, /U 盘|移动硬盘/)
  assert.doesNotMatch(chineseReadme.slice(0, chineseReadme.indexOf('## 插件')), /codex|chatgpt|dsh-codex-subscription/i)
})

test('redistribution metadata keeps the canonical project discoverable without a custom license', async () => {
  const [license, notice, chinese, english, citation, contributing, windowsBuild, macBuild, linuxBuild] = await Promise.all([
    read('LICENSE'),
    read('NOTICE.md'),
    read('README.zh-CN.md'),
    read('README.md'),
    read('CITATION.cff'),
    read('CONTRIBUTING.md'),
    read('scripts/build-windows.ps1'),
    read('scripts/build-macos.sh'),
    read('scripts/build-linux.sh'),
  ])
  const canonical = 'https://github.com/WSL043/DSH-Portable'

  assert.match(license, /Apache License[\s\S]+Version 2\.0/)
  assert.doesNotMatch(license, new RegExp(regexEscape(canonical)))
  assert.match(notice, new RegExp(regexEscape(canonical)))
  assert.match(chinese, /github\/downloads\/WSL043\/DSH-Portable\/total/)
  assert.match(english, /github\/downloads\/WSL043\/DSH-Portable\/total/)
  assert.match(chinese, /NOTICE\.md/)
  assert.match(english, /NOTICE\.md/)
  assert.match(citation, new RegExp(regexEscape(canonical)))
  assert.match(contributing, /npm test/)
  for (const build of [windowsBuild, macBuild, linuxBuild]) assert.match(build, /DSH-Portable-NOTICE\.md/)
  assert.doesNotMatch(license, /Non-Commercial|Commons Clause|no commercial/i)
})

test('English is the default GitHub landing page and Chinese remains a complete peer', async () => {
  const [chinese, english, chineseGuide, englishGuide] = await Promise.all([
    read('README.zh-CN.md'),
    read('README.md'),
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
  ])
  assert.equal(await exists('README.zh-CN.md'), true)
  assert.match(chinese.slice(0, 1400), /README\.md.+<strong>简体中文<\/strong>/s)
  assert.match(english.slice(0, 1400), /<strong>English<\/strong>.+README\.zh-CN\.md/s)
  assert.equal((englishGuide.match(/assets\/dsh-workspace-0\.6\.4\.png/g) || []).length, 1)
  assert.equal((chineseGuide.match(/assets\/dsh-workspace-0\.6\.4\.png/g) || []).length, 1)
  assert.equal((englishGuide.match(/assets\/dsh-portable-extensions-en\.png/g) || []).length, 0)
  assert.equal((chineseGuide.match(/assets\/dsh-portable-extensions-en\.png/g) || []).length, 0)
  assert.doesNotMatch(chinese + '\n' + english, /assets\/(?:dsh-interface|dsh-portable-folder)\.png/)
  for (const screenshot of ['assets/dsh-workspace-0.6.4.png', 'assets/portable-updates.png', 'assets/windows-navigation-dark.png']) {
    assert.match(chineseGuide, new RegExp(screenshot.replaceAll('.', '\\.')))
    assert.match(englishGuide, new RegExp(screenshot.replaceAll('.', '\\.')))
  }
  for (const asset of ['assets/dsh-workspace-0.6.4.png', 'assets/windows-navigation-dark.png']) {
    assert.equal(await exists(asset), true, `${asset} must be shipped with the repository`)
  }
  assert.equal(await exists('assets/dsh-portable-extensions-en.png'), false)
  assert.equal(await exists('assets/dsh-portable-folder.png'), false, 'the README must not ship a decorative folder screenshot')
  for (const heading of ['Start in 3 steps', 'How portability works', 'Security']) assert.match(english, new RegExp('## ' + heading, 'i'))
  for (const heading of ['三步启动', '它怎么做便携', '安全']) assert.match(chinese, new RegExp('## ' + heading))
  assert.doesNotMatch(english, /三步启动|下载 Windows|便携数据与安全/)
})

test('README status badges stay compact, useful, and visually consistent', async () => {
  const chinese = await read('README.zh-CN.md')
  const english = await read('README.md')

  for (const document of [chinese, english]) {
    const badgeBlock = document.match(/<p align="center">\s*(?:<a[^>]+><img[^>]+><\/a>\s*){5}<\/p>/)?.[0] ?? ''
    assert.notEqual(badgeBlock, '', 'README must expose one compact five-badge status row')
    assert.match(badgeBlock, /github\/v\/release\/WSL043\/DSH-Portable\?display_name=tag/)
    assert.match(badgeBlock, /github\/downloads\/WSL043\/DSH-Portable\/total/)
    assert.match(badgeBlock, /github\/actions\/workflow\/status\/WSL043\/DSH-Portable\/ci\.yml\?branch=main/)
    assert.match(badgeBlock, /github\/license\/WSL043\/DSH-Portable/)
    assert.doesNotMatch(badgeBlock, /Windows%20%7C|display_name=release/)
    assert.equal((badgeBlock.match(/style=flat-square/g) ?? []).length, 5)
    assert.equal((badgeBlock.match(/color=171717/g) ?? []).length, 5)
  }
})

test('update guidance describes the component update path without exposing internals', async () => {
  const [chinese, english, landingChinese, landingEnglish, userReadme, userReadmeEnglish, releaseTemplate] = await Promise.all([
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
    read('README.zh-CN.md'),
    read('README.md'),
    read('templates/USER-README.zh-CN.txt'),
    read('templates/USER-README.en.txt'),
    read('templates/RELEASE-NOTES.md'),
  ])
  const releaseNotes = renderReleaseNotes(releaseTemplate, 'v0.4.0-rc.2', '0.1.1-rc.1')
  const docs = [landingChinese, landingEnglish, chinese, english, userReadme, userReadmeEnglish, releaseNotes].join('\n')

  assert.match(chinese, /启动时检查更新/)
  assert.match(chinese, /产品更新.+DeepSeek Harness 内核更新.+独立.+默认关闭/s)
  assert.match(chinese, /正在更新 DSH-Portable 还是 DeepSeek Harness/)
  assert.match(chinese, /当前版本和目标版本/)
  assert.match(chinese, /真实下载百分比/)
  assert.match(chinese, /只下载.+DSH.+组件/s)
  assert.match(chinese, /会话、设置、凭据和工作区.+保留/s)
  assert.match(chinese, /兼容性变化.+直接下载.+完整版本.+原地/s)
  assert.match(chinese, /跳过此版本/)
  assert.match(chinese, /替换内核前会先用新内核检查现有 Profile 和插件能否组合启动/)
  assert.match(english, /opens the local workspace first.+checks in the background/is)
  assert.match(english, /Product updates and official DeepSeek Harness core updates are independent.+Check for updates at startup.+off by default/is)
  assert.match(english, /Every prompt names the target.+DSH-Portable or DeepSeek Harness.+current and next version/is)
  assert.match(english, /real download percentage/i)
  assert.match(english, /downloads only the changed DSH application component/i)
  assert.match(english, /sessions, settings, credentials, and workspace remain in place/i)
  assert.match(english, /compatibility boundary changes.+downloads the verified complete package.+in place/is)
  assert.match(english, /Skip this version/)
  assert.match(english, /Before replacing the core, the new core composes every existing profile and its plugins/)

  assert.match(userReadme, /^DSH-Portable\r?\n=+/m)
  assert.match(userReadme, /只下载.+DSH.+组件/s)
  assert.match(userReadme, /替换内核前会先检查现有 Profile 与插件兼容性/)
  assert.match(userReadmeEnglish, /downloads only\s+the changed DSH application component/i)
  assert.match(userReadmeEnglish, /Before replacing the core, it composes existing profiles\s+and plugins/i)
  assert.match(releaseNotes, /Linux x64 与 ARM64/)
  assert.match(releaseNotes, /保留会话、设置、凭据、插件和工作区/)
  assert.match(landingChinese, /用户指南/)
  assert.match(landingEnglish, /User guide/)
  assert.doesNotMatch(docs, /update-core|updaterSchema|shellSchema|journal/i)
})

test('GitHub gives Chinese and English users direct, privacy-safe feedback forms', async () => {
  const [chinese, english, bug, feature, config] = await Promise.all([
    read('README.zh-CN.md'),
    read('README.md'),
    read('.github/ISSUE_TEMPLATE/bug-report.yml'),
    read('.github/ISSUE_TEMPLATE/feature-request.yml'),
    read('.github/ISSUE_TEMPLATE/config.yml'),
  ])
  assert.match(chinese, /反馈问题|获取帮助/)
  assert.match(english, /Report a problem|Get help/i)
  assert.match(chinese, /issues\/new\?template=bug-report\.yml/)
  assert.match(english, /issues\/new\?template=bug-report\.yml/)
  assert.match(bug, /Bug 报告 \/ Bug report/)
  assert.match(bug, /Windows 便携版 \/ Windows portable/)
  assert.match(bug, /没有粘贴 API Key、登录凭据或私人会话/)
  assert.match(feature, /功能建议 \/ Feature request/)
  assert.match(config, /blank_issues_enabled:\s*false/)
})

test('release notes prioritize downloads and keep verification optional', async () => {
  const notes = renderReleaseNotes(await read('templates/RELEASE-NOTES.md'), 'v0.4.0', '0.1.1-rc.1')
  assert.match(notes, /^>\s+DSH-Portable 是独立社区发行版，内置官方 DeepSeek Harness/m)
  assert.doesNotMatch(notes, /0\.4\.0 是正式版|0\.4\.0 is a stable release/i)
  assert.doesNotMatch(notes, /^#\s+DSH-Portable/m)
  assert.match(notes, /DSH-Portable-windows-x64\.exe/)
  assert.ok(notes.indexOf('DSH-Portable-windows-x64.exe') < notes.indexOf('<details>'))
  assert.doesNotMatch(notes, /DSH-Portable-windows-x64-offline\.exe/, 'release notes must not link to an unpublished asset')
  assert.doesNotMatch(notes, /\b[a-f0-9]{64}\b/i)
  assert.equal((notes.match(/SHA256SUMS|\b[a-f0-9]{64}\b/gi) || []).length, 0)
})

test('public downloads expose a truthful security and code-signing policy', async () => {
  const [chinese, english, releaseNotes, signing, security] = await Promise.all([
    read('README.zh-CN.md'),
    read('README.md'),
    read('templates/RELEASE-NOTES.md'),
    read('CODE_SIGNING.md'),
    read('SECURITY.md'),
  ])

  assert.match(chinese, /代码签名策略.*CODE_SIGNING\.md/)
  assert.match(english, /code-signing policy.*CODE_SIGNING\.md/i)
  assert.match(releaseNotes, /代码签名策略.*CODE_SIGNING\.md/)
  assert.match(releaseNotes, /code-signing policy.*CODE_SIGNING\.md/i)
  assert.match(signing, /GitHub Actions/)
  assert.match(signing, /Get-AuthenticodeSignature/)
  assert.match(signing, /current release files are unsigned/i)
  assert.match(signing, /Authors and reviewers.+WSL043/is)
  assert.match(signing, /Approver.+WSL043/is)
  assert.match(signing, /PRIVACY\.md/)
  assert.match(security, /private vulnerability reporting/i)
  assert.match(security, /API key|credentials/i)
  assert.match(chinese, /gh attestation verify.+WSL043\/DSH-Portable/)
  assert.match(english, /gh attestation verify.+WSL043\/DSH-Portable/i)
})

test('release notes are version-specific instead of replaying one fixed feature list', async () => {
  const manifest = JSON.parse(await read('package.json'))
  const tag = `v${manifest.version}`
  const [template, current, files] = await Promise.all([
    read('templates/RELEASE-NOTES.md'),
    read(`release-notes/${tag}.json`).then(JSON.parse),
    readdir(path.join(root, 'release-notes')),
  ])
  const notes = renderReleaseNotes(template, tag, '0.1.1-rc.2', current)
  const currentFingerprint = JSON.stringify({ zh: current.zh, en: current.en })

  assert.equal(current.version, manifest.version)
  for (const filename of files.filter(name => name !== `${tag}.json` && /^v.+\.json$/.test(name))) {
    const other = JSON.parse(await read(`release-notes/${filename}`))
    assert.notEqual(currentFingerprint, JSON.stringify({ zh: other.zh, en: other.en }), `${tag} repeats ${filename}`)
  }
  assert.match(notes, new RegExp(regexEscape(current.zh.summary)))
  assert.match(notes, new RegExp(regexEscape(current.en.summary)))
  assert.doesNotMatch(template, /设置中新增实时插件市场|DSH Settings now includes a live Plugin Market/)
  assert.doesNotMatch(template, /rc\.8|SQLite backend/)
})

test('release notes resolve the official DSH version from the matching product channel', () => {
  assert.equal(upstreamLockNameForTag('v0.6.0-rc.1'), 'upstream.preview.lock.json')
  assert.equal(upstreamLockNameForTag('v0.6.0'), 'upstream.lock.json')
  const notes = renderReleaseNotes('Official DSH {{DSH_VERSION}}', 'v0.6.0-rc.1', '0.1.2-alpha.1')
  assert.equal(notes, 'Official DSH 0.1.2-alpha.1')
})

test('0.4.1 notes describe its actual plugin-update and session-manager changes', async () => {
  const [template, descriptor] = await Promise.all([
    read('templates/RELEASE-NOTES.md'),
    read('release-notes/v0.4.1.json').then(JSON.parse),
  ])
  const notes = renderReleaseNotes(template, 'v0.4.1', '0.1.1-rc.2', descriptor)
  assert.match(notes, /插件更新现在会在打开市场时重新检查/)
  assert.match(notes, /fresh plugin releases are rechecked when the market opens/i)
  assert.match(notes, /DSH Native Session Manager 1\.1\.0/)
})

test('0.4.2 notes describe targeted compatibility guidance and website discovery', async () => {
  const [template, descriptor] = await Promise.all([
    read('templates/RELEASE-NOTES.md'),
    read('release-notes/v0.4.2.json').then(JSON.parse),
  ])
  const notes = renderReleaseNotes(template, 'v0.4.2', '0.1.1-rc.2', descriptor)
  assert.match(notes, /明确显示插件名和目标版本/)
  assert.match(notes, /host-version range mismatch/i)
  assert.match(notes, /站点地图/)
})

test('prepare-only signs acceptance metadata without enabling publication', async () => {
  const workflow = await read('.github/workflows/publish.yml')
  const steps = workflow.split(/(?=^      - name:)/m)
  const publication = steps.filter(step => /gh release (?:create|edit)|scripts\/upload-release-assets\.mjs/.test(step))
  assert.equal(publication.length, 2, 'both existing Release and feed publication blocks are covered')
  for (const step of publication) {
    assert.match(step, /^        if: \$\{\{ !inputs\.prepare_only(?: && inputs\.publish_feed)? \}\}$/m,
      'prepare-only must block external writes even when publish_feed retains its true default')
  }
  for (const step of steps.filter(step => /uses: actions\/attest@/.test(step))) {
    assert.match(step, /^        if: \$\{\{ !inputs\.prepare_only \}\}$/m)
  }
  for (const step of steps.filter(step => /name: (?:Sign the update metadata|Verify signed metadata)/.test(step))) {
    assert.doesNotMatch(step, /^        if:/m, 'signatures must also ship when the update feed is held')
  }
  const curated = steps.find(step => step.includes('name: Publish curated user downloads'))
  assert.ok(curated.includes('upload-release-assets.mjs "$RELEASE_TAG" --mutable release-staging/update-assets/portable-manifest.json.sig'))
  assert.match(curated, /if \[ "\$\{#VERIFY_FLAGS\[@\]\}" -eq 0 \]; then\s+gh release edit "\$RELEASE_TAG" --draft=false --prerelease=false --latest=false/)
  const feed = steps.find(step => step.includes('name: Publish the stable update feed and legacy candidate mirror'))
  assert.match(feed, /product-catalog\/candidate\/\*\s+fi[\s\S]*gh release edit "\$RELEASE_TAG" --latest\s*$/)
  const metadata = steps.find(step => step.includes('name: Retain signed metadata for final acceptance without publication'))
  assert.ok(metadata)
  assert.match(metadata, /^        if: \$\{\{ inputs\.prepare_only \}\}$/m)
  assert.match(metadata, /\.json\.sig/)
  assert.doesNotMatch(metadata, /\.zip|^\s+(?:product-catalog|release-staging\/(?:user-assets|update-assets))\/\s*$/m,
    'the acceptance artifact contains selected small metadata, never whole package directories')
  assert.ok(workflow.indexOf('sign-update-metadata.mjs') < workflow.indexOf('Verify signed metadata with the product trust key'))
  assert.ok(workflow.indexOf('verifyUpdateSignature(await readFile') < workflow.indexOf('Publish curated user downloads'))
  assert.match(workflow, /prepare_only:\s*\n\s*description:[^\n]+\n\s*required: false\n\s*default: false\n\s*type: boolean/)
  assert.ok(workflow.includes('update-channel-candidate --mutable product-catalog/latest/* release-staging/update-assets/portable-manifest.json release-staging/update-assets/portable-manifest.json.sig'),
    'the legacy full-package mirror publishes its original detached signature too')
})

test('publishing separates beginner downloads from machine update assets', async () => {
  const [workflow, staging, windowsBuild, macBuild, updateCore, bootstrap] = await Promise.all([
    read('.github/workflows/publish.yml'),
    read('scripts/stage-release-assets.mjs'),
    read('scripts/build-windows.ps1'),
    read('scripts/build-macos.sh'),
    read('launcher/update-core.mjs'),
    readBootstrapSource(),
  ])

  assert.match(workflow, /workflow_dispatch:/)
  assert.doesNotMatch(workflow, /^\s{6}prerelease:/m)
  assert.match(workflow, /scripts\/version-policy\.mjs/)
  assert.match(workflow, /actions\/download-artifact@v8/)
  assert.match(workflow, /--public-release/)
  assert.match(workflow, /UPDATE_CHANNEL_TAG:\s*update-channel-stable/)
  assert.match(workflow, /update-channel-candidate/)
  assert.match(workflow, /stage-release-assets\.mjs/)
  assert.ok(
    workflow.indexOf('Publish curated user downloads') < workflow.indexOf('Publish the stable update feed and legacy candidate mirror'),
    'the immutable version release must be public before its update channel advertises the new version',
  )
  assert.match(workflow, /stage-release-assets\.mjs artifacts release-staging "\$\{\{ steps\.version\.outputs\.channel \}\}"/)
  assert.match(workflow, /id-token:\s*write/)
  assert.match(workflow, /attestations:\s*write/)
  assert.match(workflow, /create-release-evidence\.mjs/)
  assert.match(workflow, /actions\/attest@v4/)
  assert.match(workflow, /subject-checksums:\s*release-staging\/user-assets\/checksums\.txt/)
  assert.match(workflow, /predicate-type:\s*https:\/\/in-toto\.io\/attestation\/test-result\/v0\.1/)
  assert.match(workflow, /predicate-path:\s*release-qualification\.json/)
  assert.ok(
    workflow.indexOf('create-release-evidence.mjs') < workflow.indexOf('actions/attest@v4')
      && workflow.indexOf('actions/attest@v4') < workflow.indexOf('Publish curated user downloads'),
    'the exact qualified user assets must be recorded and attested before publication',
  )
  assert.doesNotMatch(workflow, /update-channel-core-/)
  assert.doesNotMatch(workflow, /engine-update-assets/)
  assert.match(staging, /channel === 'candidate'/)
  assert.match(staging, /user-assets/)
  assert.match(staging, /update-assets/)
  assert.doesNotMatch(staging, /compat-assets|compatibilityAssets/)
  assert.doesNotMatch(workflow, /compat-assets/)
  assert.match(staging, /checksums\.txt/)
  assert.doesNotMatch(staging, /\.sha256['"`]/)
  assert.match(updateCore, /update-channel-\$\{channel\}/)
  assert.match(bootstrap, /releases\/download\/update-channel-stable\/portable-manifest\.json/)
  assert.match(windowsBuild, /releaseChannel\s*=\s*\$ReleaseChannel/)
  assert.match(windowsBuild, /\$ManifestBody\s*=\s*\[ordered\]@\{[\s\S]+releaseChannel\s*=\s*\$ReleaseChannel/)
  assert.match(windowsBuild, /releases\/download\/\$UpdateChannelTag\/DSH-Portable-update-windows-x64\.zip/)
  assert.match(macBuild, /"releaseChannel": "\$RELEASE_CHANNEL"/)
  assert.match(macBuild, /releases\/download\/\$UPDATE_CHANNEL_TAG\/DSH-Portable-update-macos-\$ARCH\.zip/)
})

test('every desktop platform verifies the live visual plugin marketplace', async () => {
  const workflow = await readNativeWorkflow()
  const smoke = await read('scripts/smoke-plugin-marketplace.mjs')

  assert.match(smoke, /\/dsh-market\/registry/)
  assert.match(smoke, /\/dsh-market\/installed/)
  assert.match(smoke, /\/dsh-market\/status/)
  assert.match(smoke, /plugin\.screenshots/)
  assert.doesNotMatch(smoke, /dsh-codex-subscription|ChatGPT\s*\/\s*Codex/i)
  assert.equal((workflow.match(/smoke-plugin-marketplace\.mjs/g) || []).length, 3)
})

test('installable official updates use a short-lived PR, full product gates, and an independent core channel', async () => {
  const [workflow, acceptanceSummary, updateCore, updater, upstreamState] = await Promise.all([
    read('.github/workflows/upstream-watch.yml'),
    read('.github/workflows/merge-verified-dependencies.yml'),
    read('launcher/update-core.mjs'),
    read('scripts/update-upstream.mjs'),
    read('scripts/upstream-state.mjs'),
  ])

  assert.match(workflow, /pull-requests:\s*write/)
  assert.match(workflow, /name:\s*Dependency intake/)
  assert.match(workflow, /repository_dispatch:/)
  assert.match(workflow, /dependency-released/)
  assert.match(workflow, /cron:\s*['"]23 \*\/6 \* \* \*['"]/, 'official installable releases must be discovered without a weekly blind spot')
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /node scripts\/update-upstream\.mjs --latest --inspect/)
  assert.match(workflow, /Skip an identical dependency proposal awaiting review\s+if: steps\.plugins\.outputs\.changed == 'true'/)
  assert.match(updater, /if \(changed && !inspectOnly\)/)
  assert.match(workflow, /npm ci --prefix app --ignore-scripts[\s\S]*npm test/)
  assert.match(workflow, /npm test/)
  assert.match(workflow, /automation\/verified-dependencies/)
  assert.match(workflow, /gh pr (?:create|edit)/)
  assert.match(acceptanceSummary, /workflow_run:/)
  assert.match(acceptanceSummary, /conclusion == 'success'/)
  assert.match(acceptanceSummary, /read-only acceptance summary/i)
  assert.match(acceptanceSummary, /actions:\s*read/)
  assert.match(acceptanceSummary, /contents:\s*read/)
  assert.match(acceptanceSummary, /pull-requests:\s*read/)
  assert.match(acceptanceSummary, /manual review and merge are required/i)
  assert.doesNotMatch(acceptanceSummary, /gh pr merge|gh workflow run|git push|actions:\s*write|contents:\s*write|pull-requests:\s*write/)
  const { defaultEngineUpdateManifestUrl } = await import('../launcher/update-core.mjs')
  assert.match(defaultEngineUpdateManifestUrl('candidate', 'win32', 'x64', '0.6.5-rc.2'), /WSL043\/DSH-Portable-Updates\/releases\/download\/update-channel-core-stable-0\.6\.5-rc\.2\//)
  assert.doesNotMatch(updateCore, /WSL043\/DSH-Portable\/releases\/download\/update-channel-core-/)
  assert.doesNotMatch(workflow, /continue-on-error:\s*true/)
  assert.match(workflow, /git push --force origin/)
  assert.match(updater, /registry\.npmjs\.org/)
  assert.match(updater, /\/-\/package\/@deepseek-ai%2Fdsh\/dist-tags/)
  assert.match(updater, /const needsRegistry/)
  assert.match(upstreamState, /dist-tags/)
  assert.match(upstreamState, /integrity/)
  assert.match(upstreamState, /changed:\s*packageChanged/)
  assert.match(workflow, /No candidate issue was created because there is no new installable package/)
  assert.match(updater, /package-lock-only/)
  assert.match(updater, /upstream\.lock\.json/)
  assert.match(updater, /process\.execPath/)
  assert.match(updater, /npm-cli\.js/)
  assert.match(updater, /timeout:\s*\d+/)
  assert.match(updater, /install\.signal/)
  assert.match(workflow, /timeout-minutes:\s*\d+/)
  assert.match(updater, /THIRD_PARTY_NOTICES\.md/)
  assert.match(updater, /createHash\(['"]sha256['"]\)/)
  assert.match(updater, /noticesSha256/)
  assert.doesNotMatch(updater, /process\.platform\s*===\s*['"]win32['"]\s*\?\s*['"]npm\.cmd['"]/)
})

test('community plugins remain optional and market-discovered', async () => {
  const [workflow, ci, publish, chinese, english, landingChinese, landingEnglish] = await Promise.all([
    read('.github/workflows/upstream-watch.yml'),
    readNativeWorkflow(),
    read('.github/workflows/publish.yml'),
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
    read('README.zh-CN.md'),
    read('README.md'),
  ])

  assert.match(workflow, /schedule:/)
  assert.match(workflow, /repository_dispatch:/)
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /npm test/)
  assert.match(workflow, /automation\/verified-dependencies/)
  assert.match(workflow, /gh pr (?:create|edit)/)
  assert.match(workflow, /timeout-minutes:\s*\d+/)
  for (const source of [workflow, ci, publish]) {
    assert.doesNotMatch(source, /update-default-plugin\.mjs|source:\s*default-plugin/)
  }
  assert.equal(await exists('scripts/update-default-plugin.mjs'), false)
  assert.match(chinese, /新版本不再默认安装社区插件/)
  assert.ok(chinese.includes('插件 → 已安装 / 发现'))
  assert.match(english, /New packages do not install community plugins by default/i)
  assert.ok(english.includes('Plugins → Installed / Discover'))
  assert.match(landingChinese, /不再默认安装社区插件/)
  assert.match(landingEnglish, /no longer install community plugins by default/i)
})

test('desktop icons are derived from the pinned official DSH mark', async () => {
  const provenance = JSON.parse(await read('assets/BRAND-ASSETS.json'))
  assert.deepEqual(provenance.source, {
    repository: 'https://github.com/deepseek-ai/deepseek-harness',
    commit: '47f943859bef60e4160492346772ded9b24f765a',
    path: 'apps/web/public/favicon.svg',
    gitBlob: 'c92f15d43b4e12aafac4e09728db9696384b6b99',
  })
  assert.deepEqual(provenance.appIconTheme, { light: '#000000', dark: '#FFFFFF' })
  assert.match(provenance.derivation, /official application favicon geometry and adaptive theme/i)

  const svg = await read('assets/DSH-Portable.svg')
  const renderer = await read('scripts/render-icons.mjs')
  const windowsSvg = await read('assets/DSH-Portable-white.svg')
  assert.equal(windowsSvg.match(/ d="([^"]+)"/)[1], svg.match(/ d="([^"]+)"/)[1], 'the whale geometry stays unchanged')
  assert.doesNotMatch(windowsSvg, /<(?:rect|circle|ellipse|polygon)\b/i, 'the Windows whale has no pedestal')
  assert.match(svg, /viewBox="0 0 50 50"/)
  assert.match(svg, /path\s*\{\s*fill:\s*#fff;/)
  assert.match(svg, /fill="#000"/)
  assert.doesNotMatch(svg, /#4D6BFE/i)
  assert.doesNotMatch(renderer, /\.flatten\(/, 'icon rendering must not replace transparency with a white square')
  assert.equal(await exists('assets/DSH-Portable.ico'), true)
  assert.equal(await exists('assets/DSH-Portable.icns'), true)

  for (const [theme, fill] of [['light', 0], ['dark', 255]]) {
    const runtimeIcon = await readFile(path.join(root, `assets/DSH-Portable-${theme}.ico`))
    const runtimeFrames = icoPngFrames(runtimeIcon).map(decodeIconPng)
    assert.deepEqual(runtimeFrames.map(({ width }) => width), [16, 20, 24, 32, 40, 48, 64, 128, 256])
    for (const { rows, cornerAlphas } of runtimeFrames) {
      assert.deepEqual(cornerAlphas, [0, 0, 0, 0], 'runtime whales remain transparent and pedestal-free')
      let ink = 0
      for (let p = 0; p < rows.length; p += 4) {
        if (rows[p + 3] === 0) continue
        assert.deepEqual([...rows.subarray(p, p + 3)], [fill, fill, fill], 'runtime icon has a solid monochrome fill')
        ink++
      }
      assert.ok(ink > 8)
    }
  }

  const png = await readFile(path.join(root, 'assets/DSH-Portable-512.png'))
  assert.deepEqual(decodeIconPng(png).cornerAlphas, [0, 0, 0, 0], 'the user-visible PNG must have transparent corners')
  const ico = await readFile(path.join(root, 'assets/DSH-Portable.ico'))
  const frames = icoPngFrames(ico).map(decodeIconPng)
  assert.deepEqual(frames.map(({ width }) => width), [16, 20, 24, 32, 40, 48, 64, 128, 256])
  assert.deepEqual(ico, await readFile(path.join(root, 'assets/DSH-Portable-light.ico')), 'the static EXE uses the solid black official mark')
  assert.doesNotMatch(windowsSvg, /\bstroke(?:=|-)/, 'the white mark has no black outline')
})

test('Windows package exposes real GUI executables with matching icon and an isolated portable launch', async () => {
  const source = await readLauncherSource()
  const bootstrap = await readBootstrapSource()
  const manifest = await read('launcher/windows/DSH-Portable.manifest')
  const build = await read('scripts/build-windows.ps1')
  const policy = classifyProductVersion(JSON.parse(await read('package.json')).version)

  assert.match(source, /Application\.ExecutablePath/)
  assert.match(source, /portable-cli\.mjs/)
  assert.match(source, /new DesktopSystemIcons\(Assembly\.GetExecutingAssembly\(\)\)/)
  assert.match(source, /nonInteractive/)
  assert.match(source, /Environment\.ExitCode/)
  assert.match(source, /DSH_PORTABLE_LAUNCHER_DIAGNOSTIC/)
  assert.match(source, /StandardOutputEncoding\s*=\s*Encoding\.UTF8/)
  assert.match(source, /StandardErrorEncoding\s*=\s*Encoding\.UTF8/)
  assert.match(source, /new TextBox/)
  assert.match(source, /new WebView2/)
  assert.match(source, /SetCurrentProcessExplicitAppUserModelID/)
  assert.match(source, /ScrollBars\.Vertical/)
  assert.match(source, /try\s*\{\s*Clipboard\.SetText/s)
  assert.match(source, /IsStopCommand\(launcherArgs\)[\s\S]+停止失败[\s\S]+启动失败/)
  assert.match(source, /using System\.Globalization;/)
  assert.match(source, /CultureInfo\.InstalledUICulture/)
  assert.match(source, /private static string L\(string chinese, string english\)/)
  assert.match(source, /CoreWebView2EnvironmentOptions/)
  assert.match(source, /Language\s*=\s*UiLanguageTag/)
  assert.match(source, /移至托盘/)
  assert.match(source, /To tray/)
  assert.match(source, /正在启动 DeepSeek Harness/)
  assert.match(source, /Starting DeepSeek Harness/)
  assert.match(source, /CancelButton\s*=\s*closeButton/)
  assert.match(source, /check-update/)
  assert.match(source, /defer-update/)
  assert.match(source, /ignore-update/)
  assert.match(source, /现在更新/)
  assert.match(source, /稍后/)
  assert.match(source, /跳过此版本/)
  assert.match(source, /仅下载已变更的 DSH 应用组件/)
  assert.match(source, /full-package-required/)
  assert.match(source, /--progress-json/)
  assert.match(source, /HandleUpdateProgress/)
  assert.match(source, /FriendlyPortableUpdateError/)
  assert.match(source, /DSH_PROFILE_COMPATIBILITY_FAILED/)
  assert.match(source, /RedactSensitiveText/)
  assert.match(source, /process\.ExitCode\s*==\s*0\s*\?\s*rawMessage\s*:\s*RedactSensitiveText\(rawMessage\)/)
  assert.match(source, /portable-cli-error/)
  assert.doesNotMatch(source, /throw new InvalidOperationException\(updated\.Item2\)/)
  assert.match(source, /phase == "validating"/)
  assert.match(source, /phase == "preflighting"/)
  assert.match(source, /phase == "rolling-back"/)
  assert.match(source, /phase == "restarting-previous"/)
  assert.match(source, /HandleStartupProgress/)
  const startupProgress = source.slice(
    source.indexOf('private void HandleStartupProgress'),
    source.indexOf('private static string FormatBytes'),
  )
  assert.match(startupProgress, /IsHandleCreated/)
  assert.match(startupProgress, /IsDisposed/)
  assert.match(startupProgress, /catch \(InvalidOperationException\)/)
  assert.match(source, /progressType\s*==\s*"startup-progress"/)
  assert.match(source, /Preparing the portable runtime/)
  assert.match(source, /Loading plugins and sessions/)
  assert.match(source, /activityRing\.Value\s*=\s*percent/)
  assert.match(source, /activityRing\.Indeterminate\s*=\s*false/)
  assert.match(source, /progressDetail/)
  assert.ok(source.indexOf('check-update') < source.indexOf('new[] { "update"'), 'the launcher must check before it can request an update')
  assert.doesNotMatch(source, /Program Files|USERPROFILE/i)
  assert.match(manifest, /requestedExecutionLevel level="asInvoker"/)
  assert.match(manifest, /longPathAware[^>]*>true</)
  assert.match(build, /target:winexe/i)
  assert.match(build, /win32icon/i)
  assert.match(build, /DeepSeek-Herness\.exe/)
  assert.doesNotMatch(build, /Stop DeepSeek-Herness\.exe/)
  assert.match(build, /DSH-Portable-windows-x64-offline\.zip/)
  assert.match(build, /PreviewAppSource[\s\S]+stage-local-integrations\.mjs/)
  assert.match(build, /PortableSettingsStore\.cs/)
  assert.match(build, /DSH-Bootstrap\.cs/)
  assert.match(build, /DSH-Bootstrap\.Mirrors\.cs/)
  assert.match(build, /DSH-Bootstrap\.Offline\.cs/)
  assert.match(build, /DSH-Bootstrap\.WebView\.cs/)
  assert.match(build, /DSH-FullUpdater\.exe/)
  assert.match(build, /portable-manifest\.json/)
  assert.match(build, /releases\/download\/v\$PortableVersion\/DSH-Portable-windows-x64-offline\.zip/)
  assert.doesNotMatch(build, /releases\/download\/\$UpdateChannelTag\/DSH-Portable-windows-x64-offline\.zip/)
  assert.match(build, /DSH-UpdateExtractor\.cs/)
  assert.match(build, /DSH-Portable-update-windows-x64\.zip/)
  assert.match(build, /portable-update-windows-x64\.json/)
  assert.match(build, /dsh-core-update-windows-x64\.json/)
  assert.match(build, /updaterSchema/)
  assert.match(build, /shellSchema/)
  assert.match(build, /shellSchema\s*=\s*25/)
  assert.match(build, /requiredShellSchema\s*=\s*25/)
  assert.match(build, /shell-fingerprint\.mjs/)
  assert.match(build, /shellFingerprint\s*=\s*\$ShellFingerprint/)
  assert.match(build, /requiredShellFingerprint\s*=\s*\$ShellFingerprint/)
  assert.match(source, new RegExp(`AssemblyFileVersion\\("${regexEscape(policy.windowsVersion)}"\\)`))
  assert.match(bootstrap, /ZipArchive/)
  assert.match(bootstrap, /internal sealed class BootstrapActivityRing : Control/)
  assert.doesNotMatch(bootstrap, /private readonly ProgressBar progress;/)
  assert.match(bootstrap, /progressPercentLabel/)
  assert.match(bootstrap, /FormatBytes/)
  assert.match(bootstrap, /value\s*\+\s*"%"/)
  assert.doesNotMatch(bootstrap, /tar\.exe/i)
  assert.doesNotMatch(build, /community\.1|DeepSeek Harness\.cmd/)

  const cli = await read('launcher/portable-cli.mjs')
  assert.match(cli, /rollbackPendingAppUpdate\(layout,\s*\{[\s\S]+beforeRestore:[\s\S]+ownedState\(current\)[\s\S]+await stop\(\)/)
  assert.match(cli, /catch \(error\) \{[\s\S]+await deferUpdate\(layout, \{ scope: options\.updateScope \}\)\.catch/)
  assert.match(cli, /BROWSER_FORCE_SHUTDOWN_MS\s*=\s*15000/)
  assert.match(cli, /terminateBrowserProcess\(item, true\)[\s\S]+process\.kill\(Number\(item\.pid\)/)
})

test('plugin management is a generic finished-product capability and release gate', async () => {
  const [chinese, english, landingChinese, landingEnglish, userReadme, releaseNotes, workflow, smoke] = await Promise.all([
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
    read('README.zh-CN.md'),
    read('README.md'),
    read('templates/USER-README.zh-CN.txt'),
    read('templates/RELEASE-NOTES.md'),
    readNativeWorkflow(),
    read('scripts/smoke-windows-plugins.ps1'),
  ])
  const docs = [landingChinese, landingEnglish, chinese, english, userReadme, releaseNotes].join('\n')
  const genericProductDocs = `${userReadme}\n${releaseNotes}`
  assert.match(chinese, /dsh plugin --profile web add <插件>/)
  assert.match(chinese, /dsh plugin --profile web (?:list|remove|update)/)
  assert.match(chinese, /dsh --profile web --dump-config/)
  assert.match(chinese, /DSH 终端[\s\S]+不会修改系统.{0,4}PATH/)
  assert.match(english, /dsh plugin --profile web add <plugin>/i)
  assert.match(english, /DSH Terminal[\s\S]+never changes the system\s+\x60PATH\x60/i)
  assert.match(docs, /不会自动重启|never restarts/i)
  assert.doesNotMatch(genericProductDocs, /codex|chatgpt|openai-codex|zen\s*free/i)

  assert.match(workflow, /^  windows-plugin-smoke:/m)
  assert.match(workflow, /smoke-windows-plugins\.ps1/)
  assert.match(workflow, /tests\\fixtures\\dsh-portable-smoke-plugin|tests\/fixtures\/dsh-portable-smoke-plugin/)
  assert.match(smoke, /plugin.+add/s)
  assert.match(smoke, /plugin.+list/s)
  assert.match(smoke, /plugin.+update/s)
  assert.match(smoke, /plugin.+remove/s)
  assert.match(smoke, /--dump-config/)
  assert.match(smoke, /isolated PATH/i)
  assert.match(smoke, /Get-Command -Name 'dsh'/)
  assert.match(smoke, /& dsh --version/)
  assert.match(smoke, /DSH Terminal resolved the wrong dsh executable/)
  assert.match(smoke, /Get-Command.+-CommandType\s+Application/s)
  assert.match(smoke, /PreviousErrorActionPreference/)
  assert.match(smoke, /\$ErrorActionPreference\s*=\s*'Continue'/)
  assert.match(smoke, /\$ExitCode\s*=\s*\$LASTEXITCODE/)
  assert.match(smoke, /\$null\s+-ne\s+\$ProcessExitCode/)
  assert.match(smoke, /Product-Status/)
  assert.doesNotMatch(smoke, /dsh-chat-manager|dsh-image-viewer|DeclaredDefaults/)
  assert.match(smoke, /RegistryArguments/)
  assert.match(smoke, /\[System\.IO\.Directory\]::Move\(\$Root,\s*\$MovedRoot\)/)
  assert.doesNotMatch(smoke, /Move-Item\s+-LiteralPath\s+\$Root/)
  assert.doesNotMatch(smoke, /where\.exe/i)
  assert.doesNotMatch(smoke, /codex|openai-codex|zen/i)
})

test('macOS and Linux finished products verify official bare dsh syntax in an isolated terminal', async () => {
  const [smoke, workflow, macSmoke, linuxSmoke, chinese, english] = await Promise.all([
    read('scripts/smoke-unix-dsh-terminal.sh'),
    readNativeWorkflow(),
    read('scripts/smoke-macos-desktop-host.sh'),
    read('scripts/smoke-linux-plugins.sh'),
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
  ])
  assert.match(smoke, /command -v dsh/)
  assert.match(smoke, /dsh --version/)
  assert.match(smoke, /USER_PATH_UNCHANGED|shell configuration/i)
  assert.match(workflow, /smoke-macos-desktop-host\.sh/)
  assert.match(workflow, /smoke-linux-plugins\.sh/)
  assert.match(macSmoke, /smoke-unix-dsh-terminal\.sh/)
  assert.match(linuxSmoke, /smoke-unix-dsh-terminal\.sh/)
  assert.match(chinese, /macOS[\s\S]+Linux[\s\S]+DSH 终端[\s\S]+dsh plugin/)
  assert.match(english, /macOS[\s\S]+Linux[\s\S]+DSH Terminal[\s\S]+dsh plugin/i)
})

test('fresh products declare no community defaults and upgrades preserve user profiles', async () => {
  const [lock, previewLock, windows, macos, linux, cli, core] = await Promise.all([
    read('upstream.lock.json').then(JSON.parse),
    read('upstream.preview.lock.json').then(JSON.parse),
    read('scripts/build-windows.ps1'),
    read('scripts/build-macos.sh'),
    read('scripts/build-linux.sh'),
    read('launcher/portable-cli.mjs'),
    read('launcher/default-plugins.mjs'),
  ])
  assert.deepEqual(lock.defaultPlugins, {})
  assert.deepEqual(Object.keys(previewLock.defaultPlugins).sort(), Object.keys(lock.defaultPlugins).sort())
  assert.deepEqual(previewLock.defaultPlugins, {})
  assert.equal(new Set(Object.values(lock.defaultPlugins).map(plugin => plugin.filename)).size, 0)
  for (const plugin of [...Object.values(lock.defaultPlugins), ...Object.values(previewLock.defaultPlugins)]) {
    assert.match(plugin.sha256, /^[0-9a-f]{64}$/)
    assert.match(plugin.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/)
    assert.match(plugin.reviewedCommit, /^[0-9a-f]{40}$/)
    assert.ok(plugin.spec)
  }
  for (const build of [windows, macos, linux]) {
    assert.match(build, /default-plugins/)
    assert.match(build, /DefaultPlugins|list-default-plugins/)
    assert.match(build, /sha256|Sha256/i)
    assert.match(build, /LICENSE/)
    assert.match(build, /THIRD-PARTY-NOTICES|THIRD_PARTY_NOTICES/)
  }
  for (const build of [macos, linux]) {
    assert.doesNotMatch(build, /\$DEFAULT_PLUGIN_SHA256/)
    assert.match(build, /list-default-plugins\.mjs" "\$COMPONENT_LOCK_FILE"/)
    assert.match(build, /"defaultPlugins": \$DEFAULT_PLUGINS_JSON/)
  }
  assert.match(cli, /seedDefaultPlugins/)
  assert.match(core, /name:\s*'dsh-image-viewer'/)
  assert.match(core, /name:\s*'dsh-chat-manager'/)
  assert.match(core, /profile-exists/)
  assert.match(core, /no-compatible-defaults/)
  assert.match(core, /\.dsh-portable-archives/)
  for (const build of [windows, macos, linux]) {
    const updateSection = build.slice(build.indexOf('UPDATE_COMPONENT_ROOT'))
    assert.doesNotMatch(updateSection, /(?:cp|Copy-Item)[^\n]+default-plugins/)
  }
})

test('the marketplace candidate packages no hand-maintained portable extension catalog', async () => {
  const [chinese, english, releaseNotes] = await Promise.all([
    read('README.zh-CN.md'),
    read('README.md'),
    read('templates/RELEASE-NOTES.md'),
  ])
  assert.equal(await exists('desktop-bridge/extensions/catalog.json'), false)
  assert.equal(await exists('desktop-bridge/lib/extensions.js'), false)
  assert.equal(await exists('scripts/smoke-portable-catalog-extension.mjs'), false)
  assert.doesNotMatch(releaseNotes, /codex|chatgpt|dsh-codex-subscription/i)
})

test('Windows portable self-extractor stays offline, movable, and registration-free', async () => {
  const extractor = await read('installer/windows/DSH-Portable.iss')
  const innoBuild = await read('scripts/build-windows-inno.ps1')
  const smoke = await read('scripts/smoke-windows-portable-extractor.ps1')
  const workflow = await readNativeWorkflow()

  assert.match(extractor, /AppName=DSH-Portable/)
  assert.match(extractor, /OutputBaseFilename=DSH-Portable-windows-x64-offline/)
  assert.match(extractor, /DefaultDirName=\{src\}\\DSH-Portable/)
  assert.match(extractor, /UsePreviousAppDir=no/)
  assert.match(extractor, /Uninstallable=no/)
  assert.match(extractor, /CreateUninstallRegKey=no/)
  assert.match(extractor, /PrivilegesRequired=lowest/)
  assert.match(extractor, /Compression=lzma2\/ultra64/)
  assert.match(extractor, /\[Languages\]/)
  assert.match(extractor, /compiler:Default\.isl/)
  assert.match(extractor, /compiler:Languages\\ChineseSimplified\.isl/)
  assert.match(extractor, /LanguageDetectionMethod=uilanguage/)
  assert.match(extractor, /ShowLanguageDialog=auto/)
  assert.match(extractor, /english\.StartApp=/)
  assert.match(extractor, /chinesesimplified\.StartApp=/)
  assert.match(extractor, /Source:\s*"\{#Stage\}\\\*";\s*DestDir:\s*"\{app\}"/)
  assert.doesNotMatch(extractor, /Excludes:/)
  assert.doesNotMatch(extractor, /\[Icons\]|\[Registry\]|installed-mode\.json/i)

  assert.match(innoBuild, /DSH-Portable-windows-x64-offline\.exe/)
  assert.match(innoBuild, /installer\\windows\\DSH-Portable\.iss/)
  for (const compilerConsumer of [innoBuild]) {
    assert.doesNotMatch(compilerConsumer, /--version/)
    assert.match(compilerConsumer, /VersionInfo/)
    assert.match(compilerConsumer, /ProductVersion/)
    assert.match(compilerConsumer, /FileVersion/)
    assert.match(compilerConsumer, /ProcessStartInfo/)
    assert.match(compilerConsumer, /RedirectStandardOutput\s*=\s*\$true/)
    assert.match(compilerConsumer, /RedirectStandardError\s*=\s*\$true/)
    assert.match(compilerConsumer, /Inno Setup\\s\+/)
    assert.match(compilerConsumer, /--quiet/)
  }
  assert.match(innoBuild, /Inno Setup 7 or newer/)
  assert.match(innoBuild, /LocalApplicationData[\s\S]+Inno Setup 7[\\/]ISCC\.exe/)
  assert.doesNotMatch(innoBuild, /Inno Setup 6/)
  assert.match(smoke, /DSH-Portable-windows-x64-offline\.exe/)
  assert.match(smoke, /\/DIR=/)
  assert.match(smoke, /\/DIR="\{0\}"/)
  assert.match(smoke, /\/LOG="\{1\}"/)
  assert.match(smoke, /Start-Process[\s\S]+-ArgumentList \$ExtractorArguments/)
  assert.match(smoke, /\[char\]0x00FC/)
  assert.match(smoke, /installed-mode\.json/)
  assert.match(smoke, /unins\*\.exe/)
  assert.match(smoke, /runtime\\DSH-App\.dshpack/)
  assert.match(smoke, /runtime-capsule\.json/)
  assert.match(smoke, /runtime\\node\\node\.exe/)
  assert.doesNotMatch(smoke, /&\s+node\s+/)
  assert.match(smoke, /smoke-portable\.mjs/)
  assert.match(workflow, /smoke-windows-portable-extractor\.ps1/)
  assert.match(workflow, /artifacts\/DSH-Portable-windows-x64\.exe/)
  assert.match(workflow, /artifacts\/DSH-Portable-windows-x64\.exe\.sha256/)
  assert.match(workflow, /filename:\s*DSH-Portable-windows-x64-offline\.exe/)
  assert.match(workflow, /artifacts\/portable-manifest\.json/)
  assert.match(workflow, /artifacts\/DSH-Portable-update-windows-x64\.zip/)
  assert.match(workflow, /artifacts\/portable-update-windows-x64\.json/)
})

test('macOS package is a movable signed app shell for both supported architectures', async () => {
  const plist = await read('launcher/macos/Info.plist')
  const app = await read('launcher/macos/DeepSeek-Herness.swift')
  const stop = await read('launcher/macos/Stop DSH-Portable.command')
  const build = await read('scripts/build-macos.sh')
  const policy = classifyProductVersion(JSON.parse(await read('package.json')).version)

  assert.match(plist, /<string>DSH-Portable<\/string>/)
  assert.match(plist, /<string>io\.github\.wsl043\.dsh-portable<\/string>/)
  assert.match(plist, /<string>DSH-Portable<\/string>\s*<key>CFBundleIconFile<\/key>/s)
  assert.match(app, /import AppKit/)
  assert.match(app, /import WebKit/)
  assert.match(app, /runtime\/node\/bin\/node/)
  assert.match(app, /start", "--no-browser", "--json/)
  assert.match(stop, /portable-cli\.mjs" stop/)
  assert.match(build, /darwin-\$ARCH/)
  assert.match(build, /cd "\$STAGE\/app"/)
  assert.doesNotMatch(build, /npm[^\n]+ci --prefix/)
  assert.match(build, /codesign --force --deep --sign -/)
  assert.match(build, /DSH-Portable-macos-\$ARCH\.zip/)
  assert.match(build, /DSH-Portable-update-macos-\$ARCH\.zip/)
  assert.match(build, /portable-update-macos-\$ARCH\.json/)
  assert.match(build, /dsh-core-update-macos-\$ARCH\.json/)
  assert.match(build, /"shellSchema": 20/)
  assert.match(build, /"requiredShellSchema": 20/)
  assert.match(plist, new RegExp(`<key>CFBundleVersion<\\/key>\\s*<string>${regexEscape(policy.macBuildVersion)}<\\/string>`, 's'))
  assert.match(app, /check-update/)
  assert.match(app, /Check for Updates|检查更新/)
  assert.match(app, /Check for updates at startup|启动时检查更新/)
  assert.match(app, /updateCheckEnabled/)
  assert.match(app, /issues\/new\?template=bug-report\.yml/)
  assert.match(app, /check-update", "--scope", scope, "--json", "--force/)
  assert.match(app, /check-update", "--scope", scope, "--json"/)
  assert.match(app, /update", "--scope", pendingUpdateScope/)
  assert.match(app, /productUpdateCheckEnabled/)
  assert.match(app, /engineUpdateCheckEnabled/)
  assert.match(app, /defer-update/)
  assert.match(app, /ignore-update/)
  assert.match(app, /Skip This Version|跳过此版本/)
  assert.match(app, /DSH-Portable update|DSH-Portable 更新/)
  assert.match(app, /Keep current DSH|保留当前 DSH/)
  assert.match(app, /Delivery: component update|交付方式：轻量更新/)
  assert.match(app, /--progress-json/)
  assert.match(app, /presentUpdateProgress/)
  assert.match(app, /receivedBytes/)
  assert.match(app, /totalBytes/)
  assert.match(app, /FileHandle\.standardError\.write/)
  assert.doesNotMatch(app, /--app=/)

  const launchDesktop = app.slice(
    app.indexOf('private func launchDesktop()'),
    app.indexOf('private func presentUpdateProgress'),
  )
  const startIndex = launchDesktop.indexOf('runCLI(["start", "--no-browser", "--json"])')
  const showIndex = launchDesktop.indexOf('showWebView(url)')
  const backgroundCheckIndex = launchDesktop.indexOf('checkForUpdateAfterStartup()')
  assert.ok(startIndex >= 0 && showIndex > startIndex && backgroundCheckIndex > showIndex)
  assert.doesNotMatch(launchDesktop.slice(0, startIndex), /checkAndApplyUpdate/)
  assert.match(app, /installUpdateAtNextLaunch/)
  assert.match(app, /applyPendingUpdateBeforeStartup/)
  const pendingUpdate = app.slice(
    app.indexOf('private func applyPendingUpdateBeforeStartup()'),
    app.indexOf('private func checkForUpdateAfterStartup()'),
  )
  const pendingRunIndex = pendingUpdate.indexOf('runCLI(["update"')
  const pendingClearIndex = pendingUpdate.indexOf('installUpdateAtNextLaunch = false')
  assert.ok(
    pendingRunIndex >= 0 && pendingClearIndex > pendingRunIndex,
    'a failed macOS update must remain scheduled for the following launch',
  )
  assert.match(app, /DSH_PORTABLE_UPDATE_MIRRORS/)
  assert.match(app, /DSH_PORTABLE_DATA_ROOT/)
  const linux = await read('launcher/linux/src/main.rs')
  assert.match(linux, /DSH_PORTABLE_UPDATE_MIRRORS/)
  assert.match(linux, /DSH_PORTABLE_DATA_ROOT/)
})

test('scheduled core publication can stop after producing the engine component', async () => {
  const [windows, macos, linux] = await Promise.all([
    read('scripts/build-windows.ps1'),
    read('scripts/build-macos.sh'),
    read('scripts/build-linux.sh'),
  ])
  assert.match(windows, /\[switch\]\$CoreOnly/)
  assert.match(windows, /if \(\$CoreOnly\)[\s\S]+EngineUpdateManifest/)
  for (const source of [macos, linux]) {
    assert.match(source, /DSH_PORTABLE_CORE_ONLY/)
    assert.match(source, /DSH_PORTABLE_CORE_ONLY[^\n]+1[\s\S]+exit 0/)
  }
})

test('the bundled plugin market declares every runtime import at the app root', async () => {
  const app = JSON.parse(await read('app/package.json'))
  const lock = JSON.parse(await read('upstream.lock.json'))
  assert.equal(app.dependencies['@deepseek-ai/dsh-settings'], lock.dsh.version)
})

test('CI executes contracts and real package smoke tests on Windows and both Mac architectures', async () => {
  const workflow = await readNativeWorkflow()
  const upstreamWorkflow = await read('.github/workflows/upstream-watch.yml')
  const desktopHostSmoke = await read('scripts/smoke-windows-desktop-host.ps1')
  const desktopMoveSmoke = await read('scripts/smoke-windows-desktop-move.ps1')
  const macDesktopHostSmoke = await read('scripts/smoke-macos-desktop-host.sh')
  const bootstrapSmoke = await read('scripts/smoke-windows-bootstrap.mjs')
  const updateSmoke = await read('scripts/smoke-update-artifact.mjs')
  for (const runner of ['windows-latest', 'macos-15', 'macos-15-intel']) assert.match(workflow, new RegExp(runner))
  assert.match(workflow, /build-windows\.ps1/)
  assert.match(workflow, /build-macos\.sh/)
  assert.match(workflow, /smoke-portable\.mjs/)
  assert.match(workflow, /smoke-windows-bootstrap\.mjs/)
  assert.match(workflow, /tar\.exe -x -f artifacts\/DSH-Portable-windows-x64-offline\.zip/)
  assert.doesNotMatch(workflow, /Expand-Archive/)
  assert.match(workflow, /actions\/checkout@v7/)
  assert.match(workflow, /actions\/setup-node@v7/)
  assert.match(workflow, /actions\/upload-artifact@v7/)
  assert.match(workflow, /actions\/download-artifact@v8/)
  assert.match(upstreamWorkflow, /actions\/checkout@v7/)
  assert.match(upstreamWorkflow, /actions\/setup-node@v7/)
  assert.match(upstreamWorkflow, /node scripts\/update-upstream\.mjs/)
  assert.doesNotMatch(`${workflow}\n${upstreamWorkflow}`, /actions\/(?:checkout|setup-node|upload-artifact|download-artifact|github-script)@v[1-6]\b/)
  assert.match(workflow, /innosetup-7\.1\.0-x64\.exe/)
  assert.match(workflow, /0362a383ed217d4c4239b5933866dd96d3eb2102737da92f80f6057a4b40df2f/)
  assert.match(workflow, /Get-FileHash[\s\S]+SHA256/)
  assert.match(workflow, /\/PORTABLE=1/)
  assert.match(workflow, /-IsccPath \$env:ISCC_PATH/)
  assert.doesNotMatch(workflow, /choco install innosetup/)
  assert.match(workflow, /compression-level:\s*0/)
  assert.match(bootstrapSmoke, /DSH-Portable-windows-x64\.exe/)
  assert.match(bootstrapSmoke, /中文 空格/)
  assert.match(bootstrapSmoke, /\.dsh-portable-install-/)
  assert.match(bootstrapSmoke, /maxRetries:\s*40/)
  assert.match(bootstrapSmoke, /process\.env\.CI/)
  assert.match(bootstrapSmoke, /the packaged full updater failed:[\s\S]+resultFile/)
  assert.match(workflow, /DSH-Portable-update-macos-\$\{\{ matrix\.arch \}\}\.zip/)
  assert.match(workflow, /portable-update-macos-\$\{\{ matrix\.arch \}\}\.json/)
  assert.match(workflow, /verify-update-artifact\.mjs/)
  assert.match(workflow, /smoke-update-artifact\.mjs/)
  assert.match(updateSmoke, /rollbackVerified/)
  assert.match(updateSmoke, /UPDATE_ROLLED_BACK/)
  assert.match(updateSmoke, /portable-error/)
  assert.match(updateSmoke, /authorization\|cookie/)
  assert.ok(
    workflow.indexOf('node scripts/smoke-update-artifact.mjs') < workflow.indexOf('node scripts/smoke-portable.mjs'),
    'the update smoke must run before the movable-root smoke renames the package',
  )
  for (const job of [
    'workflow-lint:',
    'contracts:',
    'windows-build:',
    'windows-inno-build:',
    'windows-portable-smoke:',
    'windows-plugin-smoke:',
    'windows-desktop-host:',
    'windows-native-ui:',
    'windows-extractor-smoke:',
    'macos-build:',
  ]) assert.match(workflow, new RegExp(`^  ${job.replace(':', '\\:')}`, 'm'))
  assert.match(workflow, /actionlint_1\.7\.12_linux_amd64\.tar\.gz/)
  assert.match(workflow, /8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8/)
  assert.match(workflow, /\.\/actionlint/)
  assert.match(workflow, /windows-desktop-host:[\s\S]+needs:\s*windows-build/)
  assert.match(workflow, /smoke-windows-desktop-move\.ps1/)
  assert.match(workflow, /windows-2022[\s\S]+firstColdStartSeconds:\s*75/)
  assert.match(workflow, /windows-2025[\s\S]+firstColdStartSeconds:\s*75/)
  const windowsUiJob = workflow.match(/\n  windows-native-ui:[\s\S]+?(?=\n  [a-z][\w-]+:)/)?.[0] || ''
  const qualificationJob = workflow.match(/\n  product-qualification:[\s\S]+/)?.[0] || ''
  assert.match(windowsUiJob, /needs:\s*windows-build/)
  assert.match(windowsUiJob, /runner:\s*windows-2022[\s\S]+runner:\s*windows-2025/)
  assert.match(windowsUiJob, /smoke-windows-startup-theme\.mjs[\s\S]+smoke-windows-market-categories\.mjs[\s\S]+verify-default-plugin-ui\.mjs/)
  assert.match(windowsUiJob, /\$DshVersion = node -e "[^\n]+v\.includes\('-'\)\?'\.\/upstream\.preview\.lock\.json':'\.\/upstream\.lock\.json'/)
  const versionCheck = windowsUiJob.match(/node -e "(const fs = require\('node:fs'\);[^\n]+)" \(Join-Path \$PluginRoot 'DSH-Portable\/acceptance\/default-plugin-ui\/result\.json'\) \$DshVersion\n\s+if \(\$LASTEXITCODE -ne 0\) \{ throw 'Default plugin native DSH version did not match the selected upstream lock\.'/)?.[1]
  assert.ok(versionCheck, 'native UI evidence must be compared with the selected lock and fail the CI step on mismatch')
  assert.equal(versionCheck, "const fs = require('node:fs'); const assert = require('node:assert/strict'); const result = JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); assert.equal(result.dshVersion, process.argv[2], 'Packaged native DSH version must match the selected upstream lock')")
  assert.match(qualificationJob, /- windows-native-ui/)
  const windowsBaseJob = workflow.match(/\n  windows-build:[\s\S]+?(?=\n  [a-z][\w-]+:)/)?.[0] || ''
  const windowsInnoJob = workflow.match(/\n  windows-inno-build:[\s\S]+?(?=\n  [a-z][\w-]+:)/)?.[0] || ''
  assert.doesNotMatch(windowsBaseJob, /BuildInstaller|ISCC|Inno Setup/)
  assert.match(windowsInnoJob, /needs:\s*windows-build/)
  assert.match(windowsInnoJob, /strategy:[\s\S]+matrix:[\s\S]+kind:\s*portable/)
  assert.doesNotMatch(windowsInnoJob, /kind:\s*installer/)
  assert.match(windowsInnoJob, /build-windows-inno\.ps1/)
  assert.match(workflow, /windows-extractor-smoke:[\s\S]+needs:\s*windows-inno-build[\s\S]+name:\s*windows-x64-extractor/)
  assert.match(desktopHostSmoke, /DeepSeek-Herness\.exe/)
  assert.match(desktopHostSmoke, /AppUserModelID/)
  assert.match(desktopHostSmoke, /MainWindowHandle/)
  assert.match(desktopHostSmoke, /CloseMainWindow/)
  assert.match(desktopHostSmoke, /WebView2/)
  assert.match(desktopHostSmoke, /browser\.json/)
  assert.match(desktopHostSmoke, /--app=/)
  assert.match(desktopHostSmoke, /--no-browser/)
  assert.match(desktopHostSmoke, /ColdStartSeconds/)
  assert.match(workflow, /smoke-windows-desktop-move\.ps1/)
  assert.match(desktopMoveSmoke, /Move-Item/)
  assert.match(desktopMoveSmoke, /smoke-windows-desktop-host\.ps1/g)
  assert.doesNotMatch(desktopMoveSmoke, /Wait-ForPortableWebViewExit|msedgewebview2\.exe/)
  assert.match(workflow, /macos-build:[\s\S]+smoke-macos-desktop-host\.sh/)
  assert.match(workflow, /smoke-macos-desktop-host\.sh/)
  assert.match(macDesktopHostSmoke, /DSH-Portable\.app/)
  assert.match(macDesktopHostSmoke, /WebKit|WKWebView/)
  assert.match(macDesktopHostSmoke, /osascript/)
  assert.match(macDesktopHostSmoke, /browser\.json/)
  assert.match(macDesktopHostSmoke, /--app=/)
  assert.match(macDesktopHostSmoke, /--no-browser/)
})

test('CI upgrades the immediate prior Windows release through the declared component or full-package path', async () => {
  const [workflow, smoke] = await Promise.all([
    readNativeWorkflow(),
    read('scripts/smoke-windows-version-upgrade.mjs'),
  ])
  assert.match(workflow, /^  windows-version-upgrade-smoke:/m)
  assert.match(workflow, /gh release list --repo "\$env:GITHUB_REPOSITORY"[\s\S]+isPrerelease/)
  assert.match(workflow, /-not \$_\.isPrerelease[\s\S]+\$_\.tagName -match '\^v0\\\.[\s\S]+\$_\.tagName -ne "v\$CandidateVersion"/)
  // The 1.0 pure-portable alpha is a side-by-side package, never the prior release of the 0.x line.
  assert.match(workflow, /\$_\.isPrerelease -and \$_\.tagName -match '\^v0\\\./)
  assert.match(workflow, /alpha\|beta\|rc/)
  assert.match(workflow, /Read-PackageComponents 'artifacts\/DSH-Portable-windows-x64-offline\.zip'/)
  assert.match(workflow, /TargetComponents\.portableVersion -notmatch '\^0\\\.'/)
  assert.match(workflow, /TargetChannel -notin @\('stable', 'candidate'\)/)
  assert.match(workflow, /\$Eligible = if \(\$TargetChannel -eq 'stable'\)[\s\S]*?-not \$_\.isPrerelease[\s\S]*?if \(-not \$Eligible\)[\s\S]*?\$_\.isPrerelease -and/)
  assert.match(workflow, /TargetChannel -eq 'candidate' -and \[string\]\$Components\.releaseChannel -cne 'candidate'/)
  assert.match(workflow, /Upgrade a running published 0.x installation/)
  assert.match(workflow, /Components\.releaseChannel -notin @\('stable', 'candidate'\)/)
  assert.doesNotMatch(workflow, /--allow-channel-migration/)
  assert.match(smoke, /oldComponents\.releaseChannel === 'candidate'[\s\S]+fullManifestSource\.releaseChannel === 'stable'/)
  assert.doesNotMatch(smoke, /allow-channel-migration/)
  assert.doesNotMatch(workflow, /gh release view --repo "\$env:GITHUB_REPOSITORY" --json tagName/)
  assert.match(workflow, /\$Prior\s*=\s*\$Eligible \| Select-Object -First 1/)
  assert.match(workflow, /gh release download \$PriorTag/)
  assert.match(workflow, /COMPONENTS\.json/)
  assert.match(workflow, /smoke-windows-version-upgrade\.mjs[\s\S]+--running-host[\s\S]+--simulate-webview-busy/)
  assert.match(smoke, /\['stable', 'candidate'\]\.includes\(fullManifestSource\.releaseChannel\)/)
  assert.match(smoke, /componentManifestSource\.releaseChannel, fullManifestSource\.releaseChannel/)
  assert.match(smoke, /oldComponents\.portableVersion, fullManifestSource\.version/)
  assert.match(smoke, /\['available', 'full-package-required'\]\.includes\(decision\.status\)/)
  assert.match(smoke, /decision\.delivery === 'full-package'/)
  assert.match(smoke, /decision\.status === 'available' \? 'component' : 'full-package'/)
  assert.match(smoke, /component\.zip/)
  assert.match(smoke, /phase === 'validating'/)
})

test('Node runtime lock covers Windows, macOS, and both Linux CPU families', async () => {
  const lock = JSON.parse(await read('upstream.lock.json'))
  assert.equal(lock.node.version, '24.22.3')
  assert.match(lock.node.runtimes['win-x64'].archive, /win-x64\.zip$/)
  assert.match(lock.node.runtimes['darwin-arm64'].archive, /darwin-arm64\.tar\.gz$/)
  assert.match(lock.node.runtimes['darwin-x64'].archive, /darwin-x64\.tar\.gz$/)
  assert.match(lock.node.runtimes['linux-arm64'].archive, /linux-arm64\.tar\.xz$/)
  assert.match(lock.node.runtimes['linux-x64'].archive, /linux-x64\.tar\.xz$/)
  for (const runtime of Object.values(lock.node.runtimes)) assert.match(runtime.sha256, /^[0-9a-f]{64}$/)
})

test('Windows packages pin the native notification runtime and its notices', async () => {
  const [lock, build] = await Promise.all([
    read('upstream.lock.json').then(JSON.parse),
    read('scripts/build-windows.ps1'),
  ])
  assert.equal(lock.windowsNotifications?.package, 'Microsoft.Toolkit.Uwp.Notifications')
  assert.match(lock.windowsNotifications?.sha256 ?? '', /^[0-9a-f]{64}$/)
  assert.match(build, /Microsoft\.Toolkit\.Uwp\.Notifications\.dll/)
  assert.match(build, /System\.ValueTuple\.dll/)
  assert.match(build, /Windows-Notifications-LICENSE\.txt/)
})


test('macOS qualification reuses one runner per architecture without omitting product gates', async () => {
  const workflow = await read('.github/workflows/ci.yml')
  const mac = workflow.match(/\n  macos-build:[\s\S]+?(?=\n  linux-build:)/)?.[0] || ''
  const qualification = workflow.match(/\n  product-qualification:[\s\S]+/)?.[0] || ''
  assert.match(mac, /name: Build and qualify macOS/)
  assert.match(mac, /fail-fast: false/)
  assert.match(mac, /runner: macos-15\n\s+arch: arm64/)
  assert.match(mac, /runner: macos-15-intel\n\s+arch: x64/)
  assert.doesNotMatch(workflow, /^  macos-(?:portable-smoke|desktop-host|plugin-smoke):/m)
  assert.match(qualification, /- macos-build\n/)
  assert.doesNotMatch(qualification, /- macos-(?:portable-smoke|desktop-host|plugin-smoke)/)
  // Every smoke still extracts a fresh copy of the exact built ZIP. No previous
  // gate's mutable data or moved root becomes the next gate's test input.
  for (const directory of ['dsh-macos-extensions', 'dsh-desktop-host', 'dsh-portable-smoke']) {
    assert.ok(mac.includes('ROOT="$RUNNER_TEMP/' + directory + '"'))
  }
  assert.equal((mac.match(/ditto -x -k "artifacts\/DSH-Portable-macos-/g) || []).length, 3)
  assert.equal((mac.match(/actions\/checkout@/g) || []).length, 1)
  assert.doesNotMatch(mac, /name: macos-\$\{\{ matrix\.arch \}\}-build\n\s+path: artifacts/)
  for (const command of [
    'bash scripts/build-macos.sh',
    'scripts/smoke-portable-extensions.mjs',
    'scripts/smoke-plugin-marketplace.mjs',
    'scripts/smoke-macos-desktop-host.sh',
    'node scripts/verify-update-artifact.mjs',
    'node scripts/smoke-update-artifact.mjs',
    'node scripts/smoke-portable.mjs',
  ]) assert.equal(mac.split(command).length - 1, 1, command)
  assert.ok(mac.indexOf('scripts/smoke-plugin-marketplace.mjs') < mac.indexOf('scripts/smoke-macos-desktop-host.sh'))
  assert.ok(mac.indexOf('scripts/smoke-macos-desktop-host.sh') < mac.indexOf('node scripts/smoke-portable.mjs'))
  assert.ok(mac.indexOf('node scripts/smoke-update-artifact.mjs') < mac.indexOf('node scripts/smoke-portable.mjs'))
  assert.match(mac, /Verify the real WKWebView app and graceful close\n\s+timeout-minutes: 15/)
  // Native app-ID cleanup can be best effort after an error. A failed smoke
  // must fail the job and prevent the next smoke from using a contaminated host.
  for (const step of mac.split(/\n      - /).filter(step => /run: \|/.test(step) && /smoke-/.test(step))) {
    assert.doesNotMatch(step, /continue-on-error:|if:/)
  }
  assert.match(mac, /Upload macOS native diagnostics[\s\S]+if: always\(\)/)
  assert.match(mac, /Upload macOS portable update diagnostics\n\s+if: always\(\)/)

  // Keep the success-only final gate explicit without executing workflow text.
  assert.match(qualification, /NEEDS: \$\{\{ toJSON\(needs\) \}\}/)
  assert.match(qualification, /const requiredNames = eventName === 'pull_request'\n\s+\? \['workflow-lint', 'contracts'\]\n\s+: Object\.keys\(needs\)/)
  assert.match(qualification, /const requiredResults = requiredNames\.map\(name => needs\[name\]\?\.result\)/)
  assert.match(qualification, /const passed = requiredResults\.every\(result => result === 'success'\)\n\s+&& \(eventName !== 'pull_request' \|\| nonRequiredResults\.every\(result => result === 'skipped'\)\)/)
  assert.match(qualification, /if \(!passed\) \{\n\s+console\.error\(needs\)\n\s+process\.exit\(1\)\n\s+\}/)
})


test('main CI pins reviewed stable and preview source independently of mutable lock data', async () => {
  const workflow = await read('.github/workflows/ci.yml')
  const stable = '22a53e17f6b4c38096bfa655da76c46f2f9887b3'
  const preview = 'f3803c96974ad4a94195fb97e5c637e9c2a3afe3'
  const pnpm = '8e1e4c0aaece387dfda16377b2ba31f7a1a2602c'
  assert.equal(workflow.split(stable).length - 1, 2, 'both immutable guard and default-branch checkout pin 0.3.0-rc.4')
  assert.equal(workflow.split(preview).length - 1, 2, 'preview pin remains independent')
  assert.doesNotMatch(workflow, /1f81c047fc48fa190a683e469daa699857e9afe8/)
  assert.ok(workflow.includes("github.ref == 'refs/heads/main' && (steps.preview.outputs.lockFile == 'upstream.preview.lock.json' && '" + preview + "' || '" + stable + "') || steps.preview.outputs.commit"))
  const guard = workflow.match(/node -e "(if\(process\.env\.GITHUB_REF==='refs\/heads\/main'\)[^\n]+)"/)?.[1]
  assert.ok(guard, 'main must retain its immutable source admission guard')
  const expectedGuard = `if(process.env.GITHUB_REF==='refs/heads/main'){const fs=require('fs');const preview=require('./package.json').version.includes('-');const lock=require(preview?'./upstream.preview.lock.json':'./upstream.lock.json');const expected=preview?'${preview}':'${stable}';if(lock.dsh.reviewedCommit!==expected||require('./upstream.lock.json').pnpm.sourceBuild.reviewedCommit!=='${pnpm}')throw Error('Default-branch source changed and requires explicit review')}`
  assert.equal(guard, expectedGuard)
})

test('Windows Mark-of-the-Web launch delay guidance stays in guides and release notes (#284)', async () => {
  const [chinese, english, releaseTemplate] = await Promise.all([
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
    read('templates/RELEASE-NOTES.md'),
  ])
  for (const guide of [chinese, english]) {
    assert.match(guide, /SmartScreen/)
    assert.match(guide, /Unblock-File -LiteralPath \.\\DSH-Portable-windows-x64\.exe/)
    assert.match(guide, /Unblock-File -LiteralPath \.\\DSH-Portable-windows-x64-offline\.zip/)
    assert.match(guide, /issues\/284/)
  }
  assert.match(chinese, /### 双击后长时间转圈，程序才出现/)
  assert.match(english, /### Double-clicking spins for a long time before the program appears/)
  const releaseNotes = renderReleaseNotes(releaseTemplate, 'v0.9.23', '0.3.0-rc.2')
  assert.match(releaseNotes, /user-guide\.zh-CN\.md#双击后长时间转圈程序才出现/)
  assert.match(releaseNotes, /user-guide\.en\.md#double-clicking-spins-for-a-long-time-before-the-program-appears/)
})
