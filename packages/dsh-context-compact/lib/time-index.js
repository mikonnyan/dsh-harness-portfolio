/**
 * Beijing-time turn index. All calendar math uses a fixed UTC+8 offset.
 * Never calls getFullYear/getHours (host-local).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sessionIdOf, resolveCompactConfigDir } from './topics.js'
import { defaultEstimateRecallTokens } from './recall-budget.js'

export const BJ_OFFSET_MS = 8 * 3600_000
export const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const turnCache = new WeakMap()

function pad(n) { return String(n).padStart(2, '0') }

function bjParts(epochMs) {
  const d = new Date(epochMs + BJ_OFFSET_MS)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    wd: WEEKDAYS[d.getUTCDay()],
    hh: d.getUTCHours(),
    mm: d.getUTCMinutes(),
  }
}

export function formatBjDate(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return ''
  const p = bjParts(epochMs)
  return `${p.y}-${pad(p.m)}-${pad(p.day)}`
}

export function formatBjDateTime(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return ''
  const p = bjParts(epochMs)
  return `${p.y}-${pad(p.m)}-${pad(p.day)} ${pad(p.hh)}:${pad(p.mm)}`
}

export function formatBjNow(epochMs = Date.now()) {
  const p = bjParts(epochMs)
  return `${p.y}-${pad(p.m)}-${pad(p.day)} ${p.wd} ${pad(p.hh)}:${pad(p.mm)}`
}

export function formatBjRange(range) {
  if (!range || range.unknown || range.s == null) return 'time:unknown'
  const a = formatBjDateTime(range.s)
  const b = formatBjDateTime(range.e ?? range.s)
  const mark = range.approx ? '~' : ''
  if (range.partialUnknown) return a === b ? `${mark}${a}..time:unknown` : `${mark}${a}..${b}..time:unknown`
  if (a === b) return `${mark}${a}`
  return `${mark}${a}..${b}`
}

function validYmd(y, m, d) {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** `*`, `YYYY-MM-DD`, or `YYYY-MM-DDTHH:mm` → epoch ms. Invalid → null. */
export function parseBjBoundaryMs(token, isEnd = false) {
  const raw = String(token ?? '').trim()
  if (raw === '*' || raw === '') return isEnd ? Infinity : -Infinity
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw)
  if (m) {
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
    if (!validYmd(y, mo, d)) return null
    return Date.UTC(y, mo - 1, d, isEnd ? 23 : 0, isEnd ? 59 : 0, isEnd ? 59 : 0, isEnd ? 999 : 0) - BJ_OFFSET_MS
  }
  m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(raw)
  if (m) {
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
    const hh = Number(m[4]); const mm = Number(m[5])
    if (!validYmd(y, mo, d) || hh > 23 || mm > 59) return null
    return Date.UTC(y, mo - 1, d, hh, mm, isEnd ? 59 : 0, isEnd ? 999 : 0) - BJ_OFFSET_MS
  }
  return null
}

export function parseDateSpec(spec) {
  const raw = String(spec ?? '').trim()
  if (!raw) return { ok: true, start: -Infinity, end: Infinity, spec: '' }
  const parts = raw.split('..')
  const fromTok = parts.length === 1 ? parts[0] : parts[0]
  const toTok = parts.length === 1 ? parts[0] : parts[1]
  if (parts.length > 2) return { ok: false, error: `[Recall-Gate DSH_E_ARCHIVE_ARGS] invalid date range "${raw}"; expected YYYY-MM-DD..YYYY-MM-DD or *` }
  const start = parseBjBoundaryMs(fromTok, false)
  const end = parseBjBoundaryMs(toTok, true)
  if (start == null || end == null || !(start <= end)) {
    return { ok: false, error: `[Recall-Gate DSH_E_ARCHIVE_ARGS] invalid date range "${raw}"; expected YYYY-MM-DD..YYYY-MM-DD or *` }
  }
  return { ok: true, start, end, spec: raw }
}

function eventTime(ev) {
  if (typeof ev?.time === 'number' && Number.isFinite(ev.time) && ev.time > 0) return ev.time
  if (typeof ev?.data?.time === 'number' && Number.isFinite(ev.data.time) && ev.data.time > 0) return ev.data.time
  return null
}

function sidecarPath(session, config) {
  const sid = sessionIdOf(session)
  if (!sid) return ''
  if (process.env.NODE_TEST_CONTEXT && !config?.compactConfigDir && !config?.storageDir && !config?.configDir) return ''
  try { return join(resolveCompactConfigDir(config), 'time-index', `${encodeURIComponent(sid)}.json`) } catch { return '' }
}

export function buildTurnTimeIndex(session, events, logInfo, asOfSeq = (events?.length ?? 1) - 1, config = {}) {
  const list = Array.isArray(events) ? events : []
  const maxSeq = Math.max(0, Math.min(list.length - 1, asOfSeq))
  let cached = session ? turnCache.get(session) : null
  const turns = new Map()
  let startSeq = 0
  if (cached && cached.builtAtSeq <= maxSeq) {
    for (const [k, v] of cached.turns) turns.set(k, { ...v })
    startSeq = cached.builtAtSeq + 1
  } else {
    const file = sidecarPath(session, config)
    if (file) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'))
        if (saved && typeof saved.builtAtSeq === 'number' && saved.builtAtSeq <= maxSeq && saved.turns) {
          for (const [k, v] of Object.entries(saved.turns)) turns.set(Number(k), { ...v })
          startSeq = saved.builtAtSeq + 1
        }
      } catch { /* sidecar is optional */ }
    }
  }
  for (let seq = startSeq; seq <= maxSeq; seq++) {
    const ev = list[seq]
    if (!ev) continue
    const turn = logInfo?.eventTurnMap?.get?.(seq) ?? ev.data?.turn ?? ev.turn ?? 0
    if (!(turn >= 1)) continue
    const t = eventTime(ev)
    let row = turns.get(turn)
    if (!row) { row = { s: null, e: null, approx: false, unknown: true }; turns.set(turn, row) }
    if (t != null) {
      row.s = row.s == null ? t : Math.min(row.s, t)
      row.e = row.e == null ? t : Math.max(row.e, t)
      row.unknown = false
    }
  }
  if (session) turnCache.set(session, { builtAtSeq: maxSeq, turns })
  const added = maxSeq - startSeq + 1
  if (added >= 5 && session) {
    const file = sidecarPath(session, config)
    if (file) {
      try {
        mkdirSync(join(file, '..'), { recursive: true })
        const body = JSON.stringify({ builtAtSeq: maxSeq, turns: Object.fromEntries(turns) })
        const tmp = `${file}.tmp`
        writeFileSync(tmp, body)
        renameSync(tmp, file)
      } catch { /* never fail a recall on sidecar io */ }
    }
  }
  return { builtAtSeq: maxSeq, turns }
}

export function matchesDateRange(timeRange, queryStartMs, queryEndMs) {
  if (!timeRange || timeRange.unknown === true || timeRange.s == null) return true
  return timeRange.s <= queryEndMs && timeRange.e >= queryStartMs
}

export function aggregateStageTime(turnNums, timeIndex) {
  const nums = [...turnNums].filter((n) => n >= 1)
  if (!nums.length) return { s: null, e: null, approx: false, unknown: true }
  let s = null; let e = null; let approx = false; let any = false; let missing = false
  for (const n of nums) {
    const row = timeIndex?.turns?.get?.(n)
    if (!row || row.s == null || row.unknown) { missing = true; continue }
    any = true
    s = s == null ? row.s : Math.min(s, row.s)
    e = e == null ? row.e : Math.max(e, row.e)
    if (row.approx) approx = true
  }
  if (!any) return { s: null, e: null, approx: false, unknown: true }
  return { s, e, approx, unknown: false, partialUnknown: missing }
}

export function estRawTokens(events, leafSeqs) {
  let total = 0
  for (const seq of leafSeqs || []) {
    const ev = events?.[seq]
    if (!ev) continue
    let raw = ''
    try { raw = JSON.stringify(ev.data ?? ev) } catch { raw = '' }
    const sample = raw.length > 16384 ? raw.slice(0, 16384) : raw
    const extra = raw.length > 16384 ? Math.ceil((raw.length - 16384) * 0.28) : 0
    total += defaultEstimateRecallTokens(sample) + extra
  }
  return total
}
