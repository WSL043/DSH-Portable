import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { platformUpdateKey } from '../launcher/update-core.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFile(path.join(root, name), 'utf8')

test('Linux runtimes are pinned for both supported CPU families', async () => {
  const lock = JSON.parse(await read('upstream.lock.json'))
  assert.deepEqual(lock.node.runtimes['linux-x64'], {
    archive: 'node-v24.22.3-linux-x64.tar.xz',
    sha256: '4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb',
  })
  assert.deepEqual(lock.node.runtimes['linux-arm64'], {
    archive: 'node-v24.22.3-linux-arm64.tar.xz',
    sha256: '6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c',
  })
})

test('Linux uses architecture-specific component update channels', () => {
  assert.equal(platformUpdateKey('linux', 'x64'), 'linux-x64')
  assert.equal(platformUpdateKey('linux', 'arm64'), 'linux-arm64')
  assert.throws(() => platformUpdateKey('linux', 'ia32'), /unsupported/i)
})

test('Linux requires a compatible native shell before installing the app component', async () => {
  const source = await read('scripts/build-linux.sh')
  assert.match(source, /"shellSchema": 12/)
  assert.match(source, /"requiredShellSchema": 12/)
  assert.match(source, /"shellFingerprint": "\$SHELL_FINGERPRINT"/)
  assert.match(source, /"requiredShellFingerprint": "\$SHELL_FINGERPRINT"/)
})

test('Linux shell is a native Tauri window over the official local DSH server', async () => {
  const [cargo, cargoLock, source, authRecovery, config, build, cli, rootCli, pnpmCli, terminal, terminalShim, attributes, workflow] = await Promise.all([
    read('launcher/linux/Cargo.toml'),
    read('launcher/linux/Cargo.lock'),
    read('launcher/linux/src/main.rs'),
    read('launcher/linux/auth-recovery.js'),
    read('launcher/linux/tauri.conf.json'),
    read('scripts/build-linux.sh'),
    read('launcher/portable-cli.mjs'),
    read('launcher/linux/dsh'),
    read('launcher/linux/pnpm'),
    read('launcher/unix/dsh-terminal'),
    read('launcher/unix/terminal-bin/dsh'),
    read('.gitattributes'),
    read('.github/workflows/ci.yml'),
  ])
  assert.match(cargo, /tauri\s*=\s*\{[^\n]+version\s*=\s*"=2\./)
  assert.match(cargo, /rust-version\s*=\s*"1\.88"/)
  assert.match(cargoLock, /^version = 4$/m)
  assert.match(workflow, /dtolnay\/rust-toolchain@1\.88\.0/)
  assert.match(source, /portable-cli\.mjs/)
  assert.match(source, /--no-browser/)
  assert.match(source, /navigate\(/)
  assert.match(source, /initialization_script/)
  assert.match(source, /include_str!\("\.\.\/auth-recovery\.js"\)/)
  assert.match(source, /__DSH_PORTABLE_NATIVE__/)
  assert.match(source, /portable_host_message/)
  assert.match(source, /dsh-portable\/reconnect-workspace/)
  assert.match(source, /dsh-portable\/auth-recovery-ready/)
  assert.match(source, /validated_reconnect_url/)
  assert.match(source, /same_origin/)
  assert.match(source, /DSH_PORTABLE_TEST_AUTH_RECOVERY/)
  assert.match(source, /DSH_AUTH_RECOVERY_TEST_PASSED/)
  assert.match(authRecovery, /body\.textContent\.trim\(\) === AUTH_REQUIRED_TEXT/)
  assert.match(authRecovery, /getElementById\('auth-card'\)/)
  assert.match(authRecovery, /重新连接工作台.*Reconnect workspace/s)
  assert.match(authRecovery, /schemaVersion: 1, type: RECONNECT_TYPE/)
  assert.match(authRecovery, /button\.disabled = true/)
  assert.doesNotMatch(authRecovery, /setInterval/)
  assert.match(source, /async fn portable_host_message\(/)
  assert.match(source, /AsyncFileDialog::new\(\)/)
  assert.doesNotMatch(source, /\bFileDialog::new\(\)/)
  assert.match(source, /dsh-portable\/pick-directory/)
  assert.match(source, /dsh-portable\/pick-data-export/)
  assert.match(source, /dsh-portable\/pick-data-import/)
  assert.match(source, /dsh-portable\/restart-host/)
  assert.match(source, /hasRunningSession/)
  assert.match(config, /http:\/\/127\.0\.0\.1:\*/)
  assert.match(source, /check-update/)
  assert.match(source, /check-product-update/)
  assert.match(source, /check-engine-update/)
  assert.match(source, /productUpdateCheckEnabled/)
  assert.match(source, /engineUpdateCheckEnabled/)
  assert.match(source, /check-update", "--scope", scope/)
  assert.match(source, /"update",\s*"--scope",\s*settings\.pending_update_scope\.as_str\(\)/s)
  assert.match(source, /dsh-terminal/)
  assert.match(source, /open_dsh_terminal/)
  assert.match(source, /xdg-terminal-exec/)
  assert.match(source, /x-terminal-emulator/)
  assert.match(source, /defer-update/)
  assert.match(source, /ignore-update/)
  assert.match(source, /YesNoCancel/)
  const liveCheck = source.slice(source.indexOf('fn check_updates('), source.indexOf('fn stop_and_exit('))
  assert.doesNotMatch(liveCheck, /run_portable_cli\(&layout,\s*&\["update"/)
  assert.match(liveCheck, /install_update_at_next_start\s*=\s*true/)
  assert.match(liveCheck, /releaseUrl/)
  assert.doesNotMatch(liveCheck, /releases\/latest/)
  const startup = source.slice(source.indexOf('fn start_dsh('), source.indexOf('fn run_dsh_passthrough('))
  assert.match(startup, /apply_pending_update/)
  assert.ok(startup.indexOf('apply_pending_update') < startup.indexOf('["start", "--no-browser", "--json"]'))
  const pendingUpdate = source.slice(source.indexOf('fn apply_pending_update('), source.indexOf('fn start_dsh('))
  const pendingRunIndex = pendingUpdate.search(/run_portable_cli\([\s\S]*?"update"/)
  const pendingClearIndex = pendingUpdate.indexOf('install_update_at_next_start = false')
  assert.ok(
    pendingRunIndex >= 0 && pendingClearIndex > pendingRunIndex,
    'a failed Linux update must remain scheduled for the following launch',
  )
  assert.match(source, /DSH_PORTABLE_STATE_ROOT/)
  assert.match(source, /direct_mode[\s\S]+env::var_os\("APPDIR"\)\.is_some\(\)[\s\S]+resolve_layout\(None\)/)
  assert.match(source, /fn copy_symlink[\s\S]+read_link[\s\S]+unix::fs::symlink/)
  assert.match(source, /file_type\.is_symlink\(\)[\s\S]+copy_symlink/)
  assert.doesNotMatch(source, /Command::new\("(?:firefox|chromium|google-chrome)"/i)
  assert.match(source, /\.on_navigation\(/)
  assert.match(source, /\.on_new_window\(/)
  assert.match(source, /fn open_external_url\(url: &Url\)[\s\S]+is_loopback_host/)
  assert.match(config, /"productName"\s*:\s*"DeepSeek-Herness"/)
  assert.match(config, /"targets"\s*:\s*\[\s*"appimage"/)
  assert.match(build, /DSH-Portable-linux-\$ARCH\.tar\.gz/)
  assert.match(build, /DeepSeek-Herness-linux-\$ARCH\.AppImage/)
  assert.match(build, /rustc --version[\s\S]+rustc 1\.88\.0/)
  assert.match(build, /cargo metadata --locked/)
  assert.match(build, /command -v patchelf/)
  assert.match(build, /NO_STRIP=true npm exec -- tauri build --verbose --bundles appimage/)
  assert.match(workflow, /libwebkit2gtk-4\.1-dev[\s\\]+patchelf/)
  assert.match(workflow, /libayatana-appindicator3-1[\s\\]+libwebkit2gtk-4\.1-0/)
  assert.match(rootCli, /ROOT=\$\(CDPATH= cd -- "\$\(dirname -- "\$0"\)" && pwd\)/)
  assert.doesNotMatch(rootCli, /dirname[^\n]+\.\.\/\.\./)
  assert.match(pnpmCli, /app\/node_modules\/pnpm\/bin\/pnpm\.mjs/)
  assert.doesNotMatch(pnpmCli, /node_modules\/\.bin/)
  assert.match(build, /launcher\/linux\/pnpm[\s\S]+STAGE\/launcher\/pnpm/)
  assert.match(build, /launcher\/unix\/dsh-terminal[\s\S]+STAGE\/launcher\/dsh-terminal/)
  assert.match(build, /launcher\/unix\/terminal-bin\/dsh[\s\S]+STAGE\/launcher\/terminal-bin\/dsh/)
  assert.match(terminal, /PATH="\$ROOT\/launcher\/terminal-bin:\$PATH"/)
  assert.match(terminalShim, /runtime\/node\/bin\/node[\s\S]+launcher\/dsh-cli\.mjs/)
  assert.doesNotMatch(`${source}\n${terminal}`, /\.profile|\.bashrc|\.zshrc|setx|EnvironmentVariableTarget/)
  assert.match(attributes, /^launcher\/linux\/dsh text eol=lf$/m)
  assert.match(attributes, /^launcher\/linux\/pnpm text eol=lf$/m)
  assert.match(attributes, /^\*\.rs text eol=lf$/m)
  assert.match(cli, /\['win32',\s*'darwin',\s*'linux'\]/)

  const importFlow = source.slice(source.indexOf('fn import_data_and_restart('), source.indexOf('fn thread_id('))
  assert.match(importFlow, /let mut backend_was_stopped = false/)
  assert.match(importFlow, /backend_was_stopped = true/)
  assert.match(importFlow, /Err\(error\)[\s\S]+if backend_was_stopped[\s\S]+schedule_linux_relaunch\(\)[\s\S]+app\.exit\(0\)/)
  assert.match(importFlow, /OpenOptions::new\(\)[\s\S]+create_new\(true\)[\s\S]+mode\(0o600\)/)
})

test('Linux packaging and real product smokes run independently on x64 and arm64', async () => {
  const [workflow, build, updateSmoke, portableSmoke, appImagePluginSmoke, desktopSmoke] = await Promise.all([
    read('.github/workflows/ci.yml'),
    read('scripts/build-linux.sh'),
    read('scripts/smoke-update-artifact.mjs'),
    read('scripts/smoke-portable.mjs'),
    read('scripts/smoke-linux-appimage-plugins.sh'),
    read('scripts/smoke-linux-desktop-host.sh'),
  ])
  for (const runner of ['ubuntu-22.04', 'ubuntu-22.04-arm']) assert.match(workflow, new RegExp(runner.replaceAll('.', '\\.')))
  assert.match(workflow, /^  linux-build:/m)
  assert.match(workflow, /^  linux-portable-smoke:/m)
  assert.match(workflow, /^  linux-plugin-smoke:/m)
  assert.match(workflow, /^  linux-desktop-host:/m)
  assert.match(workflow, /build-linux\.sh/)
  assert.match(workflow, /smoke-linux-plugins\.sh/)
  assert.match(workflow, /smoke-linux-appimage-plugins\.sh/)
  assert.match(workflow, /smoke-linux-desktop-host\.sh/)
  assert.match(workflow, /xvfb-run/)
  assert.ok(
    (workflow.match(/libayatana-appindicator3-1/g) ?? []).length >= 2,
    'every Linux job that launches the native tray host installs its runtime dependency',
  )
  assert.match(build, /zip -q -y -r "\$UPDATE_COMPONENT"/)
  assert.match(updateSmoke, /execFileAsync\('zip', \['-q', '-y', '-r', probeArchive/)
  assert.match(portableSmoke, /dsh\.stderr\.log/)
  assert.match(portableSmoke, /nativeHost\?\.output\(\)/)
  assert.match(appImagePluginSmoke, /APPIMAGE_EXTRACT_AND_RUN=1/)
  assert.match(appImagePluginSmoke, /if ! mutation="\$\(run_dsh[\s\S]+printf[^\n]+mutation/)
  assert.match(appImagePluginSmoke, /plugin --profile "\$PROFILE" add/)
  assert.match(appImagePluginSmoke, /--dump-config/)
  assert.match(appImagePluginSmoke, /DSH-Portable-data/)
  assert.match(appImagePluginSmoke, /mv "\$ROOT" "\$MOVED"/)
  assert.match(desktopSmoke, /DSH_PORTABLE_TEST_AUTH_RECOVERY=1/)
  assert.match(desktopSmoke, /DSH_AUTH_RECOVERY_TEST_PASSED/)
  assert.match(desktopSmoke, /--location/)
  assert.match(desktopSmoke, /--cookie-jar/)
  assert.match(desktopSmoke, /recovered_backend_pid[\s\S]+BACKEND_PID/)
})

test('Linux CI dependency installation is bounded, retryable, and shared by every product job', async () => {
  const [workflow, installer] = await Promise.all([
    read('.github/workflows/ci.yml'),
    read('scripts/install-linux-packages.sh'),
  ])
  assert.doesNotMatch(workflow, /sudo\s+apt-get\s+(?:update|install)/)
  assert.equal(
    (workflow.match(/bash scripts\/install-linux-packages\.sh/g) ?? []).length,
    4,
    'all four Linux jobs must use the bounded package installer',
  )
  assert.match(installer, /DEBIAN_FRONTEND=noninteractive/)
  assert.match(installer, /APT_MAX_ATTEMPTS=2/)
  assert.match(installer, /APT_TIMEOUT_SECONDS=600/)
  assert.match(installer, /timeout\s+--foreground[\s\S]+APT_TIMEOUT_SECONDS/)
  assert.match(installer, /Acquire::Retries=2/)
  assert.match(installer, /Acquire::http::Timeout=20/)
  assert.match(installer, /Acquire::https::Timeout=20/)
  assert.match(installer, /normalize_github_apt_mirror/)
  assert.match(installer, /GITHUB_ACTIONS:-/)
  assert.match(installer, /dpkg --print-architecture/)
  assert.match(installer, /https:\/\/archive\.ubuntu\.com\/ubuntu\//)
  assert.match(installer, /https:\/\/ports\.ubuntu\.com\/ubuntu-ports\//)
  assert.match(installer, /\/etc\/apt\/apt-mirrors\.txt/)
  assert.match(installer, /apt-get[\s\S]+update/)
  assert.match(installer, /apt-get[\s\S]+install[\s\S]+--no-install-recommends/)
  assert.doesNotMatch(installer, /curl[^\n]*\|\s*(?:ba)?sh/)
})

test('release staging exposes two obvious Linux choices per architecture', async () => {
  const staging = await read('scripts/stage-release-assets.mjs')
  for (const arch of ['x64', 'arm64']) {
    assert.match(staging, new RegExp(`DSH-Portable-linux-${arch}\\.tar\\.gz`))
    assert.match(staging, new RegExp(`DeepSeek-Herness-linux-${arch}\\.AppImage`))
    assert.match(staging, new RegExp(`DSH-Portable-update-linux-${arch}\\.zip`))
    assert.match(staging, new RegExp(`portable-update-linux-${arch}\\.json`))
  }
})

test('Chinese-first product docs explain Linux launch, portable data, plugins, and CPU choice', async () => {
  const [chinese, english, chineseGuide, englishGuide, bundled, notes] = await Promise.all([
    read('README.zh-CN.md'),
    read('README.md'),
    read('docs/user-guide.zh-CN.md'),
    read('docs/user-guide.en.md'),
    read('templates/USER-README.zh-CN.txt'),
    read('templates/RELEASE-NOTES.md'),
  ])
  for (const source of [chinese, english, notes]) {
    assert.match(source, /DeepSeek-Herness-linux-x64\.AppImage/)
    assert.match(source, /DeepSeek-Herness-linux-arm64\.AppImage/)
    assert.match(source, /DSH-Portable-linux-x64\.tar\.gz/)
    assert.match(source, /DSH-Portable-linux-arm64\.tar\.gz/)
  }
  assert.match(chineseGuide, /Linux[\s\S]+AppImage[\s\S]+DSH-Portable-data/)
  assert.match(englishGuide, /Linux[\s\S]+AppImage[\s\S]+DSH-Portable-data/)
  assert.match(bundled, /Linux[\s\S]+DSH 终端[\s\S]+dsh plugin/)
  assert.match(bundled, /Linux[\s\S]+\.\/dsh/)
})

test('Linux native loading surface follows Chinese or English without an external page', async () => {
  const loading = await read('launcher/linux/ui/index.html')
  assert.match(loading, /navigator\.language/)
  assert.match(loading, /正在启动 DeepSeek Harness/)
  assert.match(loading, /Starting DeepSeek Harness/)
  assert.match(loading, /prefers-color-scheme/)
  assert.match(loading, /prefers-reduced-motion/)
  assert.match(loading, />HARNESS</)
  assert.match(loading, /class="spinner"/)
  assert.doesNotMatch(loading, /class="bar"/)
  assert.doesNotMatch(loading, /https?:\/\//)
})


test('macOS and Linux reuse the same verified Node archive downloader', async () => {
  for (const filename of ['scripts/build-macos.sh', 'scripts/build-linux.sh']) {
    assert.match(await read(filename), /bash "\$PROJECT_ROOT\/scripts\/download-pinned-node\.sh" "\$ARCHIVE" "\$NODE_SHA256" "\$NODE_BASE_URL\/\$NODE_ARCHIVE"/)
  }
})

test('pinned Node downloads reuse verified caches and replace files only after verification', { skip: process.platform === 'win32' }, async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-node-download-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const bin = path.join(fixture, 'bin')
  const source = path.join(fixture, 'source')
  const log = path.join(fixture, 'curl.log')
  await mkdir(bin)
  await writeFile(source, 'verified runtime fixture')
  const expected = createHash('sha256').update(await readFile(source)).digest('hex')
  const curl = path.join(bin, 'curl')
  await writeFile(curl, [
    '#!/bin/bash', 'set -euo pipefail',
    'while [[ "$#" -gt 0 ]]; do if [[ "$1" == --output ]]; then output="$2"; shift; fi; shift; done',
    'echo called >> "$DSH_TEST_CURL_LOG"',
    'case "$DSH_TEST_CURL_MODE" in',
    '  fail) echo truncated > "$output"; exit 28 ;;',
    '  bad) echo wrong > "$output" ;;',
    '  good) cp "$DSH_TEST_CURL_SOURCE" "$output" ;;',
    'esac', '',
  ].join('\n'))
  await chmod(curl, 0o755)
  const execFileAsync = promisify(execFile)
  async function download(archive, mode) {
    await writeFile(log, '')
    return execFileAsync('/bin/bash', [path.join(root, 'scripts/download-pinned-node.sh'), archive, expected,
      'https://nodejs.org/dist/fixture.tgz'], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        DSH_TEST_CURL_MODE: mode, DSH_TEST_CURL_SOURCE: source, DSH_TEST_CURL_LOG: log },
      windowsHide: true, timeout: 10000,
    })
  }
  const archive = path.join(fixture, 'node.tgz')
  await writeFile(archive, await readFile(source))
  await download(archive, 'fail')
  assert.equal(await readFile(log, 'utf8'), '', 'a verified cache must not call curl')
  await writeFile(archive, 'old partial cache')
  await assert.rejects(download(archive, 'bad'), error => error.code === 1)
  assert.equal(await readFile(archive, 'utf8'), 'old partial cache', 'wrong SHA must preserve the old archive')
  const absent = path.join(fixture, 'absent.tgz')
  await assert.rejects(download(absent, 'fail'), error => error.code === 28)
  await assert.rejects(lstat(absent), { code: 'ENOENT' })
  await download(archive, 'good')
  assert.equal(await readFile(archive, 'utf8'), await readFile(source, 'utf8'), 'a verified download replaces the partial cache')
  assert.equal(await readFile(log, 'utf8'), 'called\n')
  for (const kind of ['symlink', 'directory', 'fifo']) {
    const target = path.join(fixture, kind)
    if (kind === 'symlink') await symlink(source, target)
    else if (kind === 'directory') await mkdir(target)
    else await execFileAsync('mkfifo', [target], { windowsHide: true, timeout: 10000 })
    await assert.rejects(download(target, 'good'), error => error.code === 1)
    assert.equal(await readFile(log, 'utf8'), '', kind + ' must be refused before curl')
    assert.equal((await lstat(target))[kind === 'symlink' ? 'isSymbolicLink' : kind === 'directory' ? 'isDirectory' : 'isFIFO'](), true)
  }
  assert.deepEqual((await readdir(fixture)).filter(name => name.includes('.part.')), [], 'private partial files must be cleaned')
})


test('pinned Node downloads resume interrupted HTTP transfers and restart when Range is unsupported', { skip: process.platform === 'win32' }, async t => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'dsh-node-resume-'))
  t.after(() => rm(fixture, { recursive: true, force: true }))
  const body = Buffer.from('bounded resumable runtime fixture\n'.repeat(2048))
  const half = body.length / 2
  const digest = createHash('sha256').update(body).digest('hex')
  const execFileAsync = promisify(execFile)
  for (const supportsRange of [true, false]) {
    await t.test(supportsRange ? 'resumes with HTTP 206' : 'restarts after curl 33', async t => {
      const requests = []
      const server = createServer((request, response) => {
        const range = request.headers.range ?? null
        requests.push(range)
        if (requests.length === 1) {
          // Advertise the complete body, then close early: real curl exits 18.
          response.writeHead(200, { 'content-length': body.length, connection: 'close' }).end(body.subarray(0, half))
        } else if (range && supportsRange) {
          const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1])
          response.writeHead(206, { 'content-length': body.length - start,
            'content-range': 'bytes ' + start + '-' + (body.length - 1) + '/' + body.length,
            connection: 'close' }).end(body.subarray(start))
        } else {
          response.writeHead(200, { 'content-length': body.length, connection: 'close' }).end(body)
        }
      })
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
      const archive = path.join(fixture, supportsRange ? 'resumed.tgz' : 'restarted.tgz')
      await writeFile(archive, 'old invalid cache must never seed a resume')
      const { stderr } = await execFileAsync('/bin/bash', [path.join(root, 'scripts/download-pinned-node.sh'),
        archive, digest, 'http://127.0.0.1:' + server.address().port + '/node.tgz'], {
        env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
        windowsHide: true, timeout: 20000,
      })
      assert.match(stderr, /curl 18/)
      if (!supportsRange) assert.match(stderr, /curl 33/)
      assert.deepEqual(requests, supportsRange ? [null, 'bytes=' + half + '-'] : [null, 'bytes=' + half + '-', null])
      assert.deepEqual(await readFile(archive), body)
      assert.deepEqual((await readdir(fixture)).filter(name => name.includes('.part.')), [])
    })
  }
})

test('Linux auth-recovery handles both legacy text 401 and modern Connect-to-Host HTML 401 without touching workspace pages', async () => {
  const vm = await import('node:vm')
  const script = await read('launcher/linux/auth-recovery.js')
  const runScenario = async ({ bodyText = '', hasRoot = false, hasAuthCard = false, hasTokenForm = false, hasPairing = false }) => {
    const invoked = []
    let domContentLoaded = null
    let replaced = null
    const makeElement = (tag) => {
      const listeners = new Map()
      return {
        tag,
        textContent: '',
        hidden: false,
        disabled: false,
        type: '',
        children: [],
        attributes: new Map(),
        append(...items) { this.children.push(...items) },
        setAttribute(k, v) { this.attributes.set(k, v) },
        addEventListener(name, fn) { listeners.set(name, fn) },
        click() { listeners.get('click')?.() },
      }
    }
    const body = {
      textContent: bodyText,
      hasAttribute: () => false,
      toggleAttribute: () => {},
      replaceChildren(...items) { replaced = items },
    }
    const context = vm.createContext({
      document: {
        body,
        createElement: makeElement,
        querySelector: (selector) => {
          if (selector === '#root') return hasRoot ? {} : null
          if (selector === 'dsh-device-pairing') return hasPairing ? {} : null
          return null
        },
        getElementById: (id) => {
          if (id === 'auth-card') return hasAuthCard ? {} : null
          if (id === 'token-form') return hasTokenForm ? {} : null
          return null
        },
        addEventListener: (event, fn) => { if (event === 'DOMContentLoaded') domContentLoaded = fn },
      },
      __TAURI__: { core: { invoke: async (cmd, payload) => { invoked.push({ cmd, payload }) } } },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      queueMicrotask,
      Promise,
    })
    context.globalThis = context
    vm.runInContext(script, context)
    domContentLoaded?.()
    const button = replaced?.[1]?.children?.find(el => el.tag === 'button') ?? null
    if (button) button.click()
    await new Promise(resolve => setImmediate(resolve))
    return { recovered: Boolean(replaced), invoked: JSON.parse(JSON.stringify(invoked)) }
  }

  const legacy = await runScenario({ bodyText: 'dsh web authentication required; reopen the URL printed by dsh web.' })
  assert.equal(legacy.recovered, true)
  assert.deepEqual(legacy.invoked, [{ cmd: 'portable_host_message', payload: { message: { schemaVersion: 1, type: 'dsh-portable/reconnect-workspace' } } }])

  const modernToken = await runScenario({ bodyText: 'Connect to this Host', hasAuthCard: true, hasTokenForm: true })
  assert.equal(modernToken.recovered, true)
  assert.deepEqual(modernToken.invoked, [{ cmd: 'portable_host_message', payload: { message: { schemaVersion: 1, type: 'dsh-portable/reconnect-workspace' } } }])

  const modernPair = await runScenario({ bodyText: '连接到此 Host', hasAuthCard: true, hasPairing: true })
  assert.equal(modernPair.recovered, true)

  const workspace = await runScenario({ bodyText: 'DeepSeek Harness', hasRoot: true, hasAuthCard: true, hasTokenForm: true })
  assert.equal(workspace.recovered, false)
  assert.deepEqual(workspace.invoked, [])
})

test('Linux first launch reconnects automatically once from the loopback origin, then leaves the choice to the user (#286)', async () => {
  const vm = await import('node:vm')
  const script = await read('launcher/linux/auth-recovery.js')
  const storage = new Map()
  const sessionStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)) },
    removeItem: (key) => { storage.delete(key) },
  }
  const load = async ({ authPage }) => {
    const invoked = []
    let domContentLoaded = null
    let replaced = null
    const makeElement = (tag) => {
      const listeners = new Map()
      return {
        tag, textContent: '', hidden: false, disabled: false, type: '', children: [], attributes: new Map(),
        append(...items) { this.children.push(...items) },
        setAttribute(k, v) { this.attributes.set(k, v) },
        addEventListener(name, fn) { listeners.set(name, fn) },
        click() { listeners.get('click')?.() },
      }
    }
    const context = vm.createContext({
      document: {
        body: {
          textContent: authPage ? 'dsh web authentication required; reopen the URL printed by dsh web.' : 'DeepSeek Harness',
          hasAttribute: () => false,
          toggleAttribute: () => {},
          replaceChildren(...items) { replaced = items },
        },
        createElement: makeElement,
        querySelector: (selector) => (selector === '#root' && !authPage ? {} : null),
        getElementById: () => null,
        addEventListener: (event, fn) => { if (event === 'DOMContentLoaded') domContentLoaded = fn },
      },
      __TAURI__: { core: { invoke: async (cmd, payload) => { invoked.push({ cmd, payload }) } } },
      sessionStorage,
      queueMicrotask,
      Promise,
      Date,
      Number,
      String,
    })
    context.globalThis = context
    vm.runInContext(script, context)
    domContentLoaded?.()
    await new Promise(resolve => setImmediate(resolve))
    const button = replaced?.[1]?.children?.find(el => el.tag === 'button') ?? null
    return { recovered: Boolean(replaced), invoked: invoked.length, buttonDisabled: button?.disabled ?? null }
  }

  const first = await load({ authPage: true })
  assert.equal(first.recovered, true)
  assert.equal(first.invoked, 1, 'first auth page reconnects without a click')
  assert.equal(first.buttonDisabled, true)

  const repeated = await load({ authPage: true })
  assert.equal(repeated.recovered, true)
  assert.equal(repeated.invoked, 0, 'a second auth page inside the guard window waits for the user')
  assert.equal(repeated.buttonDisabled, false)

  const workspace = await load({ authPage: false })
  assert.equal(workspace.recovered, false)
  assert.equal(workspace.invoked, 0)
  assert.equal(storage.size, 0, 'reaching a non-auth page re-arms automatic reconnect')

  const afterWorkspace = await load({ authPage: true })
  assert.equal(afterWorkspace.invoked, 1)
})

test('Linux host bypasses desktop proxies for the loopback workspace and smokes the click-free first launch (#286)', async () => {
  const [source, smoke] = await Promise.all([read('launcher/linux/src/main.rs'), read('scripts/smoke-linux-desktop-host.sh')])
  assert.match(source, /LOOPBACK_PROXY_BYPASS: \[&str; 3\] = \["127\.0\.0\.1", "localhost", "::1"\]/)
  assert.match(source, /fn main\(\) \{\s*\/\/[^\n]*\n\s*ensure_loopback_proxy_bypass\(\);/)
  assert.match(source, /for key in \["no_proxy", "NO_PROXY"\]/)
  assert.match(source, /DSH_PORTABLE_TEST_READY_PROBE/)
  assert.match(source, /DSH_WORKSPACE_READY_PROBE_PASSED/)
  assert.match(smoke, /DSH_PORTABLE_TEST_READY_PROBE=1/)
  assert.match(smoke, /http_proxy=http:\/\/127\.0\.0\.1:9/)
  assert.match(smoke, /no_proxy='127\.\*,localhost'/)
  assert.match(smoke, /DSH_WORKSPACE_READY_PROBE_PASSED/)
  assert.match(smoke, /env XDG_DATA_HOME="\$PROBE_WEB_DATA"/, 'first-launch probe uses a fresh WebKit profile')
  assert.match(smoke, /XDG_DATA_HOME="\$RECOVERY_WEB_DATA" DSH_PORTABLE_SKIP_UPDATE_CHECK=1 DSH_PORTABLE_TEST_AUTH_RECOVERY=1/, 'stale-token phase does not inherit the probe cookie')
  assert.ok(smoke.indexOf('DSH_WORKSPACE_READY_PROBE_PASSED') < smoke.indexOf('DSH_PORTABLE_TEST_AUTH_RECOVERY=1'), 'click-free probe runs before the stale-token phase')
})

test('Linux shell supports closeBehavior, HTML drag-drop, scoped downloads/previews, openUpdate, and import-data ack', async () => {
  const source = await read('launcher/linux/src/main.rs')
  assert.match(source, /openUpdate: true/)
  assert.match(source, /closeToTray: true, taskNotifications: false/)
  assert.match(source, /\.disable_drag_drop_handler\(\)/)
  assert.match(source, /\.on_download\(/)
  assert.match(source, /DownloadEvent::Requested/)
  assert.match(source, /is_trusted_loopback_blob_url/)
  assert.match(source, /url\.as_str\(\) == "about:srcdoc"/)
  assert.match(source, /close_behavior == "exit"/)
  assert.match(source, /stop_and_exit\(window\.app_handle\(\)\.clone\(\)\)/)
  assert.match(source, /"dsh-portable\/open-update" =>/)
  assert.match(source, /is_trusted_product_manifest_url/)
  assert.match(source, /is_trusted_engine_manifest_url/)
  assert.match(source, /pending_update_manifest_url/)
  assert.match(source, /request_id\(&message, "data-import-run-"\)/)
  assert.match(source, /bridge_result\("dsh-portable\/import-data", request_id\)/)
})
