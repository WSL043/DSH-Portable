import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

// Read only the requested tail, even after a long-running host grows its log.
export function readLogTail(filename, maxBytes = 64 * 1024, offset = 0) {
  const descriptor = openSync(filename, 'r')
  try {
    const size = fstatSync(descriptor).size
    const start = Math.max(Math.min(Math.max(0, Number(offset) || 0), size), size - maxBytes)
    const buffer = Buffer.alloc(Math.min(maxBytes, size - start))
    const count = readSync(descriptor, buffer, 0, buffer.length, start)
    return buffer.subarray(0, count).toString('utf8')
  } finally {
    closeSync(descriptor)
  }
}

const MAX_DIAGNOSTIC_BYTES = 256 * 1024
const MAX_ERROR_DETAIL_CHARS = 32 * 1024

export function redactDiagnosticText(source) {
  let value = String(source ?? '')
  value = value.replace(/(["'](?:[^"']*(?:token|password|secret|authorization|cookie|api[_-]?key)[^"']*)["']\s*:\s*)["'][^"']*["']/gi, '$1"[REDACTED]"')
  value = value.replace(/\b(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
  value = value.replace(/\b([A-Za-z0-9_.-]*(?:token|password|secret|authorization|cookie|api[_-]?key)[A-Za-z0-9_.-]*)\b\s*[:=]\s*([^\s,;}&]+)/gi, '$1=[REDACTED]')
  value = value.replace(/([?&](?:token|access_token|auth|authorization)=)[^&#\s]+/gi, '$1[REDACTED]')
  value = value.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
  const home = os.homedir()
  if (home) value = value.replaceAll(home, '<USER_HOME>')
  return value
}

export function classifyPortableError(error) {
  if (error?.code === 'UPDATE_LOCAL_PACKAGE_INVALID') return error.code
  if (error?.code === 'UPDATE_LINUX_UNZIP_MISSING') return error.code
  if (['DSH_DATA_IMPORT_RECOVERY_REQUIRED', 'DSH_DATA_IMPORT_WORKER_ACTIVE', 'DSH_DATA_IMPORT_PROFILE_BUSY',
    'DSH_DATA_IMPORT_BACKUP_MISSING', 'DSH_DATA_IMPORT_ROLLBACK_FAILED'].includes(error?.code)) return error.code
  if (error?.code === 'RECOVERY_BUNDLE_PROTECTED' || error?.code === 'RECOVERY_BUNDLE_UNAVAILABLE') return error.code
  if (error?.code === 'DSH_DATA_IMPORT_PROFILE_FAILED') return 'DATA_IMPORT_ROLLED_BACK'
  const source = String(error?.stack ?? error?.message ?? error ?? '')
  if (/restored but could not restart|previous version could not be restarted/i.test(source)) return 'UPDATE_RECOVERY_FAILED'
  if (/rolled back[\s\S]*previous version was restored and restarted/i.test(source)) return 'UPDATE_ROLLED_BACK'
  let cause = error
  for (let depth = 0; depth < 3 && cause != null; depth += 1, cause = cause?.cause) {
    if (/subagent\/descriptor\b[^\r\n]*uses unsupported descriptor version 2\b/.test(String(cause?.stack ?? cause?.message ?? cause))) {
      return 'DSH_HISTORICAL_SESSION_UNSUPPORTED'
    }
  }
  if (error?.code === 'DSH_PROFILE_PREFLIGHT_FAILED') return 'DSH_PROFILE_COMPATIBILITY_FAILED'
  if (/Another portable launcher is already starting or stopping DSH/i.test(source)) return 'LAUNCH_IN_PROGRESS'
  if (/Close the other Portable environment|The shared Portable components are being changed by another environment/i.test(source)) return 'SHARED_COMPONENTS_BUSY'
  if (/EADDRINUSE|address already in use/i.test(source)) return 'PORT_IN_USE'
  if (/DeepSeek Harness failed to start|DSH runtime did not pass|workspace did not become ready/i.test(source)) return 'DSH_START_FAILED'
  if (/\bupdate\b/i.test(source)) return 'UPDATE_FAILED'
  return 'PORTABLE_COMMAND_FAILED'
}

export function portablePublicError(error) {
  const code = classifyPortableError(error)
  const messages = {
    UPDATE_LOCAL_PACKAGE_INVALID: '离线更新文件不可用：校验失败或附件不完整。请重新下载适用于当前系统的完整更新文件，并保留随附文件。The offline update is invalid or incomplete. Download the complete update for this system and keep its companion files together.',
    UPDATE_LINUX_UNZIP_MISSING: '安装此更新需要系统的 unzip 命令，当前版本未做任何更改。请先安装（Debian/Ubuntu：sudo apt install unzip；Fedora：sudo dnf install unzip；Arch：sudo pacman -S unzip）后重试。Installing this update needs the system unzip command; the current version was not changed. Install unzip (Debian/Ubuntu: sudo apt install unzip; Fedora: sudo dnf install unzip; Arch: sudo pacman -S unzip) and retry.',
    DSH_DATA_IMPORT_RECOVERY_REQUIRED: '存在未完成的数据导入，未执行本次操作。请完全退出 Portable 后运行修复；保留原目录与恢复备份。An unfinished data import requires recovery. Quit Portable and run repair; keep the original folder and recovery backups.',
    DSH_DATA_IMPORT_WORKER_ACTIVE: '导入的后台依赖操作尚未退出，暂未回滚。请稍后重试修复。The import dependency operation is still running; rollback was deferred. Retry repair after it exits.',
    DSH_DATA_IMPORT_PROFILE_BUSY: '插件配置仍有写入锁，未执行导入或恢复。请关闭插件安装操作后重试；不要直接删除未知锁文件。A plugin profile write lock is present. Close its installer and retry; do not delete unknown lock files.',
    DSH_DATA_IMPORT_BACKUP_MISSING: '导入恢复所需备份缺失，未删除当前数据。请保留目录并导出支持报告。An import recovery backup is missing. Current data was kept; preserve the folder and export a support report.',
    DSH_DATA_IMPORT_ROLLBACK_FAILED: '导入失败且回滚未完成。请保留当前目录与恢复备份，导出支持报告后再处理。Import failed and rollback is incomplete. Keep the current folder and recovery backups and export a support report.',
    RECOVERY_BUNDLE_PROTECTED: '该基础组件受保护，未暂停。只能暂停社区插件、可选/附加官方组件或缺失的官方组件。This foundation component is protected; only community plugins, optional/extra official bundles, or unavailable official bundles can be paused.',
    RECOVERY_BUNDLE_UNAVAILABLE: '插件文件尚未恢复，已保持暂停。请先重新安装该插件，再恢复启动项。The plugin package is unavailable. Reinstall it before restoring the startup entry; it remains paused.',
    UPDATE_ROLLED_BACK: 'The update did not pass startup validation. The previous version was restored and restarted. Details were saved to the support log.',
    UPDATE_RECOVERY_FAILED: 'The update failed and the previous version could not be restarted. Reopen DSH-Portable and export a support report.',
    PORT_IN_USE: 'The local DSH service port is already in use. Close the other DSH instance and try again.',
    DSH_START_FAILED: 'DeepSeek Harness did not become ready. Reopen DSH-Portable and export a support report.',
    DSH_HISTORICAL_SESSION_UNSUPPORTED: 'This DeepSeek Harness version cannot read a historical subagent session format. Reinstalling plugins or clearing caches will not fix this format mismatch. Keep the original session files and export a support report.',
    LAUNCH_IN_PROGRESS: 'DSH-Portable is already starting or stopping. Try again in a moment.',
    SHARED_COMPONENTS_BUSY: 'Another Portable environment is using shared files. Wait for its operation to finish, then retry.',
    DSH_PROFILE_COMPATIBILITY_FAILED: 'The new DeepSeek Harness version is incompatible with an existing plugin profile. The installed version was not changed; export a support report for details.',
    DATA_IMPORT_ROLLED_BACK: 'The data package was not applied because an imported plugin profile could not start. The previous data was restored; export a support report for details.',
    UPDATE_FAILED: 'The update could not be completed. The installation was left in a recoverable state; export a support report for details.',
    PORTABLE_COMMAND_FAILED: 'DSH-Portable could not complete the requested operation. Export a support report for details.',
  }
  const localReason = code === 'UPDATE_LOCAL_PACKAGE_INVALID'
    && ['manifest-required', 'missing-manifest', 'missing-signature', 'missing-archive',
      'scope-mismatch', 'signature-mismatch', 'archive-mismatch', 'invalid-package'].includes(error?.reason)
    ? error.reason : undefined
  return { code, message: messages[code], ...(localReason ? { reason: localReason } : {}) }
}

export async function recordPortableDiagnostic(logsDir, { operation = 'unknown', error } = {}) {
  if (!logsDir) return null
  try {
    await mkdir(logsDir, { recursive: true })
    const filename = path.join(logsDir, 'portable-errors.jsonl')
    const previous = `${filename}.previous`
    let existing = Buffer.alloc(0)
    try { existing = await readFile(filename) } catch (readError) {
      if (readError?.code !== 'ENOENT') throw readError
    }
    const details = []
    let current = error
    for (let depth = 0; depth < 3 && current != null; depth += 1) {
      details.push(redactDiagnosticText(current?.stack ?? current?.message ?? current).slice(0, MAX_ERROR_DETAIL_CHARS / 3))
      current = current?.cause
    }
    const detail = details.join('\nCaused by: ').slice(0, MAX_ERROR_DETAIL_CHARS)
    const entry = Buffer.from(`${JSON.stringify({
      timestamp: new Date().toISOString(),
      operation,
      code: classifyPortableError(error),
      detail,
    })}\n`, 'utf8')
    if (existing.length + entry.length > MAX_DIAGNOSTIC_BYTES) {
      await rm(previous, { force: true })
      if (existing.length) await rename(filename, previous)
      existing = Buffer.alloc(0)
    }
    const next = existing.length ? Buffer.concat([existing, entry]) : entry
    await writeFile(filename, next, { mode: 0o600 })
    return filename
  } catch {
    return null
  }
}
