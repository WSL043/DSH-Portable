import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'

import { appendHistoryLog } from './log-history.mjs'

const STARTUP_ID = /^[0-9a-f]{32}$/i
const BLOCKED_FIELD = /token|password|secret|authorization|cookie/i

function validContext(trace) {
  return trace
    && STARTUP_ID.test(String(trace.startupId || ''))
    && Number.isFinite(Number(trace.startedAt))
    && Number(trace.startedAt) > 0
    && typeof trace.filename === 'string'
    && path.isAbsolute(trace.filename)
}

function safeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {})
    .filter(([key, value]) => !BLOCKED_FIELD.test(key) && ['string', 'number', 'boolean'].includes(typeof value))
    .map(([key, value]) => [key, typeof value === 'string'
      ? value.replace(/[\r\n]+/g, ' ').slice(0, 512)
      : value]))
}

export function traceFromEnvironment(logDirectory, env = process.env) {
  const startupId = String(env.DSH_PORTABLE_STARTUP_ID || '')
  const startedAt = Number(env.DSH_PORTABLE_STARTUP_STARTED_AT)
  if (!STARTUP_ID.test(startupId) || !Number.isFinite(startedAt) || startedAt <= 0) return null
  return { filename: path.join(logDirectory, 'startup-latest.jsonl'), startupId, startedAt }
}

export function appendStartupTrace(trace, component, phase, fields = {}) {
  if (!validContext(trace) || !component || !phase) return false
  try {
    mkdirSync(path.dirname(trace.filename), { recursive: true })
    const line = JSON.stringify({
      ...safeFields(fields),
      timestamp: new Date().toISOString(),
      pid: process.pid,
      startupId: trace.startupId,
      elapsedMs: Math.max(0, Date.now() - Number(trace.startedAt)),
      component: String(component).slice(0, 80),
      phase: String(phase).slice(0, 160),
    })
    // Keep the per-start event even when another process owns the latest log.
    const recorded = appendHistoryLog(path.dirname(trace.filename), trace.startupId, 'startup.jsonl', line)
    try {
      appendFileSync(trace.filename, `${line}\n`, 'utf8')
      return true
    } catch { return recorded }
  } catch {
    return false
  }
}

export function beginStartupTrace(logDirectory, {
  startupId,
  startedAt,
  component = 'runtime-entry',
  phase = 'process-start',
  fields = {},
} = {}) {
  const trace = {
    filename: path.join(String(logDirectory || ''), 'startup-latest.jsonl'),
    startupId,
    startedAt,
  }
  if (!validContext(trace)) return null
  try {
    mkdirSync(logDirectory, { recursive: true })
    const previous = path.join(logDirectory, 'startup-previous.jsonl')
    rmSync(previous, { force: true })
    if (existsSync(trace.filename)) renameSync(trace.filename, previous)
  } catch {
    return null
  }
  return appendStartupTrace(trace, component, phase, fields) ? trace : null
}

function nowMs() {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now()
}

export function createStartupSubphaseTracker(trace, component, options = {}) {
  const startedAt = Number.isFinite(options.startedAt) ? options.startedAt : nowMs()
  const tracePhase = typeof options.phase === 'string' && options.phase ? options.phase : 'official-dsh-subphase'
  const active = new Map()
  const completed = new Map()
  const order = []

  const begin = (subphase, fields = {}) => {
    if (!subphase || active.has(subphase) || completed.has(subphase)) return false
    const at = nowMs()
    const offsetMs = Math.max(0, Math.round(at - startedAt))
    active.set(subphase, { startedAt: at, offsetMs, fields })
    return true
  }

  const complete = (subphase, fields = {}) => {
    if (!subphase || completed.has(subphase)) return false
    const entry = active.get(subphase)
    if (!entry) return false
    active.delete(subphase)
    const at = nowMs()
    const endOffsetMs = Math.max(entry.offsetMs, Math.round(at - startedAt))
    const durationMs = Math.max(0, Math.round(at - entry.startedAt))
    const record = {
      subphase,
      offsetMs: entry.offsetMs,
      endOffsetMs,
      durationMs,
      ...entry.fields,
      ...fields,
    }
    completed.set(subphase, record)
    order.push(record)
    appendStartupTrace(trace, component, tracePhase, record)
    return record
  }

  const closeOpen = (fields = {}) => {
    for (const subphase of [...active.keys()]) complete(subphase, fields)
  }

  const summary = () => {
    const flat = { subphaseCount: order.length }
    const parts = []
    for (const item of order) {
      parts.push(`${item.subphase}:${item.durationMs}ms`)
      if (item.subphase === 'cordis-import') flat.cordisImportMs = item.durationMs
      else if (item.subphase === 'profile-resolve') flat.profileResolveMs = item.durationMs
      else if (item.subphase === 'plugins-load') flat.pluginsLoadMs = item.durationMs
      else if (item.subphase === 'server-listen') flat.serverListenMs = item.durationMs
    }
    if (parts.length > 0) flat.subphases = parts.join(',')
    return flat
  }

  const records = () => order.map(item => ({ ...item }))

  return { begin, complete, closeOpen, summary, records }
}
