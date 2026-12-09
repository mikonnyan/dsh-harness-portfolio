/**
 * v5.2 @timeline / @archive routing. executeRecall stays synchronous;
 * resolveArchiveTargetSession is the only async entry and is called from the tool.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildCheckpointIndex, dedupeTopicRecords } from './topic-index.js'
import { inferSpanTopics, expandTopicAliases, sessionIdOf, resolveDshHome, normalizeTopicName } from './topics.js'
import { isDelegatedRecallSession, defaultEstimateRecallTokens } from './recall-budget.js'
import {
  buildTurnTimeIndex, matchesDateRange, aggregateStageTime, estRawTokens,
  formatBjDateTime, formatBjNow, formatBjRange, parseDateSpec,
} from './time-index.js'
import { formatImageBlockForRecall } from './image-placeholder.js'

const CAP_MANIFESTS = Symbol.for('@dsh-external/capability-manifests')
const ARCHETYPE = Symbol.for('@dsh-external/session-archetype')

export function isSensitiveOrRpSession(session, topics = []) {
  const sid = sessionIdOf(session)
  try {
    const pin = globalThis[ARCHETYPE]?.byId?.get?.(sid)
    if (pin?.rp === true) return true
  } catch { /* registry is optional */ }
  const header = session?.header || {}
  const meta = session?.meta || {}
  if (header.rp === true || meta.rp === true || header.kind === 'rp' || meta.kind === 'rp') return true
  const cwd = String(header.cwd || meta.cwd || session?.cwd || '')
  if (/(?:^|[\\/])(?:isolated-domain|private-sync)(?:[\\/]|$)/i.test(cwd)) return true
  if ((topics || []).some((t) => t === 'creative-assets' || t === 'isolated-domain')) return true
  try {
    const file = JSON.parse(readFileSync(join(resolveDshHome(), 'isolated-sessions.json'), 'utf8'))
    const enabled = Array.isArray(file?.enabled) ? file.enabled : []
    if (sid && enabled.includes(sid)) return true
    if (file?.globalDefault === true) return true
  } catch { /* absent file is not RP */ }
  return false
}

function normalizeCwd(cwd) {
  return String(cwd || '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
}

function eventsOf(session) {
  if (typeof session?.snapshotEvents === 'function') {
    try { const ev = session.snapshotEvents(); if (Array.isArray(ev)) return ev } catch { /* fall through */ }
  }
  return Array.isArray(session?.events) ? session.events : []
}

function parentIdOf(session) {
  return session?.header?.parentSession || session?.meta?.parentSession || session?.parentSession || ''
}

export async function loadSessionById(ctx, id, signal) {
  return loadSession(ctx, id, signal)
}

async function loadSession(ctx, id, signal) {
  if (!id) return null
  try {
    const live = ctx?.sessions?.get?.(id)
    if (live) return live
  } catch { /* ignore */ }
  try {
    const inspected = await ctx?.get?.('sessionPersistence')?.inspect?.(id, signal)
    if (!inspected) return null
    const events = Array.isArray(inspected.events) ? inspected.events : []
    const header = { ...(inspected.meta || inspected.header || {}), id: inspected.meta?.id || inspected.header?.id || id }
    return {
      id: header.id,
      header,
      meta: inspected.meta || {},
      events,
      snapshotEvents() { return this.events },
      surface: { nodes: events.map((ev, i) => (ev?.surfaceOp === 'append' ? (ev.seq ?? i) : null)).filter((n) => n != null), replaceGeneration: 0 },
      __coldView: true,
    }
  } catch { return null }
}

function sensitiveBlocked(caller, target) {
  return isSensitiveOrRpSession(target) && !isSensitiveOrRpSession(caller)
}

async function onAncestorChain(caller, cand, ctx, signal) {
  const want = sessionIdOf(cand)
  let cur = caller
  const seen = new Set()
  for (let depth = 0; depth < 8 && cur; depth++) {
    const pid = parentIdOf(cur)
    if (!pid || seen.has(pid)) break
    seen.add(pid)
    if (pid === want) return true
    cur = await loadSession(ctx, pid, signal)
  }
  return false
}

export async function resolveArchiveTargetSession(callerSession, parsed, ctx, signal) {
  const callerId = sessionIdOf(callerSession)
  const delegated = isDelegatedRecallSession(callerSession)
  const requestedId = String(parsed?.params?.session || '').trim()
  if (!delegated) {
    if (requestedId && requestedId !== callerId) {
      return { ok: false, code: 'DSH_E_ARCHIVE_SCOPE', text: '[Recall-Gate DSH_E_ARCHIVE_SCOPE] top-level session cannot read another session archive' }
    }
    return { ok: true, targetSession: callerSession, crossSession: false }
  }
  if (requestedId === callerId) return { ok: true, targetSession: callerSession, crossSession: false }
  if (requestedId) {
    const cand = await loadSession(ctx, requestedId, signal)
    if (!cand) return { ok: false, code: 'DSH_E_ARCHIVE_NOT_FOUND', text: `[Recall-Gate DSH_E_ARCHIVE_NOT_FOUND] session "${requestedId}" not found` }
    const chained = await onAncestorChain(callerSession, cand, ctx, signal)
    const sameCwd = !parentIdOf(callerSession) && normalizeCwd(cand.header?.cwd) && normalizeCwd(cand.header?.cwd) === normalizeCwd(callerSession.header?.cwd)
    if (!(chained || sameCwd) || sensitiveBlocked(callerSession, cand)) {
      return { ok: false, code: 'DSH_E_ARCHIVE_SCOPE', text: '[Recall-Gate DSH_E_ARCHIVE_SCOPE] cross-workspace or unauthorized session access denied' }
    }
    return { ok: true, targetSession: cand, crossSession: true }
  }
  if (parsed?.kind !== 'archive' && callerOwnsTarget(callerSession, parsed)) {
    return { ok: true, targetSession: callerSession, crossSession: false }
  }
  let cur = callerSession
  const seen = new Set()
  let root = null
  for (let depth = 0; depth < 8 && cur; depth++) {
    const pid = parentIdOf(cur)
    if (!pid || seen.has(pid)) break
    seen.add(pid)
    const parent = await loadSession(ctx, pid, signal)
    if (!parent) break
    root = parent
    cur = parent
  }
  if (!root) {
    const cwd = normalizeCwd(callerSession?.header?.cwd)
    let only = null
    let ambig = false
    try {
      const list = ctx?.sessions?.list?.() || []
      for (const s of list) {
        if (isDelegatedRecallSession(s)) continue
        if (!cwd || normalizeCwd(s?.header?.cwd) !== cwd) continue
        if (only) { ambig = true; break }
        only = s
      }
    } catch { ambig = true }
    if (!only || ambig || sensitiveBlocked(callerSession, only)) {
      return { ok: false, code: 'DSH_E_ARCHIVE_NO_PARENT', text: '[Recall-Gate DSH_E_ARCHIVE_NO_PARENT] parentSession missing or ambiguous; retry with ?session=<parentSessionId>' }
    }
    root = only
  }
  if (sensitiveBlocked(callerSession, root)) {
    return { ok: false, code: 'DSH_E_ARCHIVE_SCOPE', text: '[Recall-Gate DSH_E_ARCHIVE_SCOPE] cross-workspace or unauthorized session access denied' }
  }
  return { ok: true, targetSession: root, crossSession: root !== callerSession }
}

function callerOwnsTarget(session, parsed) {
  const events = eventsOf(session)
  if (!events.length) return false
  if ((session?.header?.checkpoints ?? 0) === 0 && !events.some((ev) => ev?.type === 'turn/end' || ev?.data?.source?.kind === 'compact-checkpoint')) return false
  const kind = parsed?.kind
  if (kind === 'timeline' || kind === 'topics' || kind === 'topic') return events.some((ev) => ev?.type === 'turn/end' || ev?.data?.source?.kind === 'compact-checkpoint')
  return events.length > 1
}

export function parseRecallTargetUri(raw) {
  const text = String(raw ?? '').trim()
  const q = text.indexOf('?')
  const base = (q >= 0 ? text.slice(0, q) : text).trim()
  const params = {}
  if (q >= 0) {
    for (const [k, v] of new URLSearchParams(text.slice(q + 1))) params[k] = v
  }
  let kind = 'legacy'
  let body = base
  if (/^@timeline\b/i.test(base)) { kind = 'timeline'; body = base.replace(/^@timeline:?/i, '') }
  else if (/^@archive\b/i.test(base)) { kind = 'archive'; body = base.replace(/^@archive:?/i, '') }
  else if (/^@topics$/i.test(base)) kind = 'topics'
  else if (/^@topic:/i.test(base)) kind = 'topic'
  const dateSpec = kind === 'timeline' ? (body || params.date || '') : (params.date || '')
  const date = dateSpec ? parseDateSpec(dateSpec) : { ok: true, start: -Infinity, end: Infinity, spec: '' }
  if (!date.ok) return { ok: false, kind, base, body, params, error: date.error }
  return { ok: true, kind, base, body, params, date }
}

function ensureLog(events, logInfo) {
  if (logInfo?.eventTurnMap?.get) return logInfo
  const eventTurnMap = new Map()
  let openTurn = null
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev) continue
    const seq = ev.seq ?? i
    if (ev.type === 'turn/start' && typeof ev.data?.turn === 'number') openTurn = ev.data.turn
    if (ev.type === 'turn/end') openTurn = null
    const t = ev.data?.turn ?? ev.turn ?? openTurn
    if (typeof t === 'number') eventTurnMap.set(seq, t)
  }
  return { ...(logInfo || {}), eventTurnMap, openTurn }
}

function isSnapshot(ev) {
  return ev?.data?.source?.plugin === '@deepseek-ai/dsh-system-prompt' || ev?.data?.source?.kind === 'runtime-context'
}

function isProtected(ev) {
  return ev?.type === 'system/message' || ev?.type === 'developer/message'
}

export function resolveAsOfSeq(events, explicit, crossSession, logInfo) {
  const last = Math.max(0, events.length - 1)
  if (explicit != null && String(explicit).trim() !== '') {
    const n = Number(String(explicit).replace(/^S/i, ''))
    if (Number.isInteger(n) && n >= 0) return Math.min(n, last)
  }
  let endSeq = -1
  for (let i = 0; i <= last; i++) {
    const ev = events[i]
    if (ev?.type === 'turn/end') endSeq = ev.seq ?? i
  }
  if (endSeq >= 0) return endSeq
  const open = logInfo?.openTurn
  if (open != null) {
    for (let i = last; i >= 0; i--) {
      const t = logInfo.eventTurnMap?.get?.(events[i]?.seq ?? i)
      if (t != null && t < open) return events[i]?.seq ?? i
    }
  }
  return last
}

function previewText(events, seqs) {
  const bits = []
  for (const seq of seqs) {
    const ev = events[seq]
    if (!ev || (ev.type !== 'user/message' && ev.type !== 'assistant/message')) continue
    const content = ev.data?.message?.content || ev.data?.content || []
    const text = (Array.isArray(content) ? content : []).map((b) => b?.text || '').join(' ')
    if (text.trim()) bits.push(text.replace(/\s+/g, ' ').trim())
    if (bits.length >= 2) break
  }
  return bits.join(' | ').slice(0, 180)
}

export function buildUnifiedStageCatalog(session, events, logInfo, asOfSeq, config = {}) {
  const info = ensureLog(events, logInfo)
  const sliced = asOfSeq < events.length - 1 ? events.slice(0, asOfSeq + 1) : events
  let index = { records: [] }
  try { index = buildCheckpointIndex(session, sliced, info, config) } catch { /* empty catalog still lists uncompacted turns */ }
  const timeIndex = buildTurnTimeIndex(session, sliced, info, asOfSeq, config)
  const stages = []
  const records = dedupeTopicRecords(index.records || []).filter((r) => (r.minLeafSeq ?? 0) <= asOfSeq)
  for (const rec of records) {
    let leaves = Array.isArray(rec.leafSeqs) ? [...rec.leafSeqs] : []
    if (!leaves.length && rec.minLeafSeq != null && rec.maxLeafSeq != null) {
      for (let s = rec.minLeafSeq; s <= rec.maxLeafSeq && s <= asOfSeq; s++) {
        const ev = sliced[s]
        if (ev?.surfaceOp === 'append') leaves.push(ev.seq ?? s)
      }
    }
    const turns = [...new Set(leaves.map((s) => info.eventTurnMap.get(s) ?? 0).filter((t) => t >= 1))]
    const timeRange = aggregateStageTime(turns, timeIndex)
    stages.push({
      kind: 'compacted',
      tag: rec.rawRecallTag || `@span:S${leaves[0] ?? rec.minLeafSeq}-${leaves.at(-1) ?? rec.maxLeafSeq}`,
      topics: rec.topics || [],
      turns,
      leafSeqs: leaves,
      minLeafSeq: leaves[0] ?? rec.minLeafSeq ?? 0,
      ownText: rec.ownText || '',
      timeRange,
      estRawTokens: estRawTokens(sliced, leaves),
    })
  }
  const covered = new Set()
  for (const rec of (index.records || [])) {
    if (rec.active === false) continue
    for (const s of rec.leafSeqs || []) covered.add(s)
  }
  let lastClosed = 0
  for (const t of info.eventTurnMap.values()) if (t >= 1 && (info.openTurn == null || t < info.openTurn)) lastClosed = Math.max(lastClosed, t)
  const groups = []
  for (let seq = 0; seq <= asOfSeq; seq++) {
    const ev = sliced[seq]
    if (!ev || ev.surfaceOp !== 'append' || covered.has(seq) || isSnapshot(ev) || isProtected(ev)) continue
    const turn = info.eventTurnMap.get(ev.seq ?? seq) ?? 0
    if (!(turn >= 1 && turn <= lastClosed)) continue
    const prev = groups.at(-1)
    if (prev && turn === prev.lastTurn) prev.leaves.push(ev.seq ?? seq)
    else if (prev && turn === prev.lastTurn + 1) { prev.leaves.push(ev.seq ?? seq); prev.lastTurn = turn }
    else groups.push({ firstTurn: turn, lastTurn: turn, leaves: [ev.seq ?? seq] })
  }
  for (const g of groups) {
    const turns = []
    for (let t = g.firstTurn; t <= g.lastTurn; t++) turns.push(t)
    const inferred = inferSpanTopics({ events: sliced, logInfo: info, seqs: g.leaves, config })
    const timeRange = aggregateStageTime(turns, timeIndex)
    const tag = g.firstTurn === g.lastTurn ? `@turn:${g.firstTurn}` : `@turn:${g.firstTurn}..${g.lastTurn}`
    stages.push({
      kind: 'uncompacted',
      tag,
      topics: inferred.topics || [],
      turns,
      leafSeqs: g.leaves,
      minLeafSeq: g.leaves[0] ?? 0,
      ownText: previewText(sliced, g.leaves),
      timeRange,
      estRawTokens: estRawTokens(sliced, g.leaves),
    })
  }
  stages.sort((a, b) => (a.timeRange.unknown ? -Infinity : a.timeRange.s) - (b.timeRange.unknown ? -Infinity : b.timeRange.s) || a.minLeafSeq - b.minLeafSeq)
  return { stages, timeIndex, asOfSeq, info }
}

function topicHit(stage, wanted, config) {
  if (!wanted.length) return false
  const expanded = new Set(expandTopicAliases(wanted, config))
  if (stage.topics.some((t) => expanded.has(t))) return true
  if (wanted.includes('mobile-apk') && stage.topics.includes('mobile-web') && /apk|android|capacitor|手机|移动端|app/i.test(`${stage.ownText} ${stage.turns}`)) return true
  return false
}

function explicitHit(stage, body) {
  const tokens = String(body || '').split(',').map((s) => s.trim()).filter((s) => s && s !== '*')
  if (!tokens.length) return false
  for (const tok of tokens) {
    const span = /^S(\d+)-(\d+)$/i.exec(tok) || /^@span:S(\d+)-(\d+)$/i.exec(tok)
    if (span) {
      const a = Number(span[1]); const b = Number(span[2])
      if (stage.leafSeqs.some((s) => s >= a && s <= b) || (stage.minLeafSeq <= b && (stage.leafSeqs.at(-1) ?? stage.minLeafSeq) >= a)) return true
    }
    const turn = /^@?turn:(\d+)$/i.exec(tok) || /^T(\d+)$/i.exec(tok)
    if (turn && stage.turns.includes(Number(turn[1]))) return true
    const range = /^T(\d+)\.\.T?(\d+)$/i.exec(tok)
    if (range && stage.turns.some((t) => t >= Number(range[1]) && t <= Number(range[2]))) return true
    if (stage.tag && stage.tag.toLowerCase() === tok.toLowerCase()) return true
  }
  return false
}

function turnsHit(stage, spec) {
  if (!spec) return false
  const parts = String(spec).split(',')
  for (const part of parts) {
    const m = /^(\d+)\.\.(\d+)$/.exec(part.trim())
    if (m) {
      if (stage.turns.some((t) => t >= Number(m[1]) && t <= Number(m[2]))) return true
    } else if (/^\d+$/.test(part.trim()) && stage.turns.includes(Number(part))) return true
  }
  return false
}

function selectStages(catalog, parsed, args, config) {
  const dateOn = parsed.date && parsed.date.spec
  const topics = String(parsed.params.topic || '').split(',').map(normalizeTopicName).filter(Boolean)
  const turns = parsed.params.turns || ''
  const explicit = parsed.kind === 'archive' && parsed.body && parsed.body !== '*'
  const query = typeof args?.query === 'string' ? args.query : ''
  const starred = !explicit
  const pool = catalog.stages.filter((stage) => {
    if (dateOn && !matchesDateRange(stage.timeRange, parsed.date.start, parsed.date.end)) return false
    return true
  })
  if (parsed.kind === 'timeline') {
    const filtered = pool.filter((stage) => !topics.length || topicHit(stage, topics, config))
    return { U: filtered, explicitSet: [], dateSet: dateOn ? filtered : [], topicSet: topics.length ? filtered : [] }
  }
  const explicitSet = explicit ? catalog.stages.filter((s) => explicitHit(s, parsed.body)) : []
  const dateSet = dateOn ? pool : []
  const topicSet = topics.length ? catalog.stages.filter((s) => topicHit(s, topics, config) && (!dateOn || matchesDateRange(s.timeRange, parsed.date.start, parsed.date.end))) : []
  const turnsSet = turns ? catalog.stages.filter((s) => turnsHit(s, turns)) : []
  let U
  if (starred) {
    if (!dateOn && !topics.length && !turns && !query) U = []
    else if (!dateOn && !topics.length && !turns && query) U = catalog.stages
    else {
      const sets = [dateOn ? dateSet : null, topics.length ? topicSet : null, turns ? turnsSet : null].filter(Boolean)
      U = sets.length ? sets.reduce((acc, set) => acc.filter((s) => set.includes(s))) : catalog.stages
    }
  } else {
    const bag = new Map()
    for (const s of [...explicitSet, ...dateSet, ...topicSet, ...turnsSet]) bag.set(s, s)
    U = [...bag.values()]
  }
  return { U, explicitSet, dateSet, topicSet, turnsSet, starred, topics, query }
}

function cleanText(text, query) {
  let s = String(text || '')
  if (!query || !/thinking/i.test(query)) s = s.replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '').replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
  return s
}

function eventBody(ev, options = {}) {
  const rawContent = ev?.data?.message?.content ?? ev?.data?.content ?? []
  if (typeof rawContent === 'string') return rawContent
  const content = (ev?.type === 'tool/result' && Array.isArray(rawContent))
    ? rawContent.flatMap((x) => (Array.isArray(x?.content) ? x.content : [x]))
    : rawContent
  if (!Array.isArray(content)) return ''
  const safeOpts = options && typeof options === 'object' ? options : {}
  let localImgIdx = 0
  const nextIdx = () => (typeof safeOpts.nextImageIndex === 'function' ? safeOpts.nextImageIndex() : localImgIdx++)
  return content.map((b) => {
    if (typeof b?.text === 'string') return b.text
    if (b?.type === 'image') {
      return formatImageBlockForRecall(b, {
        dshHome: safeOpts.dshHome,
        existsSync: safeOpts.existsSync,
        mainSpans: safeOpts.mainSpans,
        getMainSpans: safeOpts.getMainSpans,
        turn: safeOpts.turn,
        imageIndexInTurn: nextIdx(),
      })
    }
    return ''
  }).join('\n')
}

function roleOf(ev) {
  if (ev?.type === 'tool/call') return `tool:${ev.data?.name || 'call'}`
  if (ev?.type === 'tool/result') return `tool:${ev.data?.name || ev.data?.message?.toolName || 'result'}`
  if (ev?.type === 'assistant/message') return 'assistant'
  if (ev?.type === 'user/message') return 'user'
  return ev?.type || 'event'
}

function sensitiveRoute(session, topics) {
  if (!isSensitiveOrRpSession(session, topics)) return ''
  return '\n[SENSITIVE/RP: use free local subagent grok-4.7-fast or relay_dispatch(mode:"uncensored") ONLY; NEVER kimi/* or claude-fable-5-2]'
}

function pageLines(lines, args, budget, hardLines) {
  const total = lines.length
  const reqStart = Array.isArray(args?.line_range) ? Math.max(1, Math.floor(Number(args.line_range[0]) || 1)) : 1
  const reqEnd = Array.isArray(args?.line_range) && Number.isFinite(Number(args.line_range[1]))
    ? Math.max(reqStart, Math.floor(Number(args.line_range[1]))) : total
  const end = Math.min(total, reqEnd)
  const start = Math.min(end + 1, reqStart)
  const kept = []
  let tokens = 0
  for (let i = start - 1; i < end; i++) {
    const line = lines[i]
    const cost = defaultEstimateRecallTokens(line + '\n')
    if (kept.length >= hardLines) break
    if (kept.length && tokens + cost > budget) break
    kept.push(line)
    tokens += cost
  }
  const first = kept.length ? start : 0
  const last = kept.length ? start + kept.length - 1 : 0
  const hasMore = last > 0 && last < total
  return { kept, first, last, total, hasMore: last > 0 && last < total, tokens }
}

export function executeTimelineRecall(session, args, events, logInfo, config = {}, options = {}) {
  const parsed = parseRecallTargetUri(args?.target)
  if (!parsed.ok) {
    return { target: String(args?.target || ''), leafSeqs: [], totalLines: 1, returnedLines: 1, hasMore: false, text: parsed.error }
  }
  const asOf = resolveAsOfSeq(events, parsed.params.asOf, options.crossSession, ensureLog(events, logInfo))
  const catalog = buildUnifiedStageCatalog(session, events, logInfo, asOf, config)
  const { U } = selectStages(catalog, parsed, args, config)
  const query = typeof args?.query === 'string' && args.query ? args.query : ''
  let matched = U
  if (query) {
    let re
    try { re = new RegExp(query, 'i') } catch { re = null }
    matched = U.filter((s) => (re ? re.test(s.ownText) || re.test(s.topics.join(',')) : `${s.ownText} ${s.topics.join(',')}`.toLowerCase().includes(query.toLowerCase())))
  }
  const sumTok = matched.reduce((n, s) => n + (s.estRawTokens || 0), 0)
  const sid = sessionIdOf(session) || 'session'
  const lines = []
  lines.push(`[Timeline ${args.target} | session=${sid} asOf=S${asOf} now=${formatBjNow()} +08:00 | stages=${matched.length}/${catalog.stages.length} | est_raw=~${sumTok}tok | lines: 1-${matched.length + 2} of ${matched.length + 2}]`)
  for (const stage of matched) {
    const dateStr = formatBjRange(stage.timeRange)
    const turns = stage.turns.length ? `${stage.turns[0]}${stage.turns.length > 1 ? `..${stage.turns.at(-1)}` : ''}` : '?'
    const summary = (stage.ownText || stage.tag).replace(/\s+/g, ' ').trim().slice(0, 56)
    lines.push(`- ${dateStr} | T${turns} | [${stage.topics.join(',')}] | ${stage.tag}${stage.kind === 'uncompacted' ? ' (uncompacted)' : ''} | ~${stage.estRawTokens}tok | ${summary}`)
  }
  const first = matched[0]
  if (matched.length <= 2 && sumTok <= 4000 && first) {
    lines.push(`[Route: small scope (<=2 stages, ~${sumTok}tok) -> call context_recall({ target: "${first.tag}", query: "..." }) directly]`)
  } else {
    const dateSpec = parsed.date?.spec || '*'
    lines.push(`[Route: multi-stage/large (~${sumTok}tok across ${matched.length} stages) -> delegate to free subagent({ run_in_background: false, description: "深挖归档事实", prompt: "调用 context_recall({ target: \\"@archive:${(matched.map((s) => s.tag).slice(0, 6).join(',')) || '*'}?date=${dateSpec}&session=${sid}&asOf=${asOf}\\", query: \\"${query}\\" }) 一次性扫描全部阶段并返回带 [S<seq> YYYY-MM-DD HH:mm] 锚点的事实表（≤1500 tok）。" })]${sensitiveRoute(session, matched.flatMap((s) => s.topics))}`)
  }
  const page = pageLines(lines, args, 1600, 120)
  const hasMore = page.hasMore
  return {
    target: String(args.target),
    leafSeqs: [],
    totalLines: page.total,
    returnedLines: page.kept.length,
    hasMore,
    ...(hasMore ? { nextLineRange: [page.last + 1, Math.min(page.total, page.last + 120)] } : {}),
    preCapped: true,
    text: page.kept.join('\n'),
  }
}

export function executeArchiveRecall(session, args, events, logInfo, config = {}, options = {}) {
  const parsed = parseRecallTargetUri(args?.target)
  const target = String(args?.target || '')
  const empty = (text) => ({ target, leafSeqs: [], totalLines: 1, returnedLines: 1, hasMore: false, preCapped: true, text })
  if (!parsed.ok) return empty(parsed.error)
  const query = typeof args?.query === 'string' ? args.query : ''
  const explicit = parsed.body && parsed.body !== '*'
  if (!explicit && !parsed.date?.spec && !parsed.params.topic && !parsed.params.turns && !query) {
    return empty('[Recall-Gate DSH_E_ARCHIVE_ARGS] @archive:* requires at least one filter (date=, topic=, turns=, explicit spans, or top-level query)')
  }
  const caller = options.callerSession || session
  const asOf = resolveAsOfSeq(events, parsed.params.asOf, options.crossSession, ensureLog(events, logInfo))
  const catalog = buildUnifiedStageCatalog(session, events, logInfo, asOf, config)
  const selected = selectStages(catalog, parsed, args, config)
  const U = selected.U
  const sumTok = U.reduce((n, s) => n + (s.estRawTokens || 0), 0)
  const summariesOnly = String(args?.mode || '') === 'summaries_only'
  if (!isDelegatedRecallSession(caller) && !summariesOnly && (U.length > 2 || sumTok > 4000)) {
    const tags = U.map((s) => s.tag).join(', ')
    const sid = sessionIdOf(session) || sessionIdOf(caller)
    return empty(`[Recall-Gate Archive-Route-Guard] 候选归档跨 ${U.length} 个阶段（预估 ~${sumTok} tok，超主会话直读阈值 2 stages / 4000 tok），本轮未扣配额。\nexpanded_targets: ${tags}\n请立即委派免费子代理单步穷举：\nsubagent({ run_in_background: false, description: "深挖历史归档", prompt: "请调用一次 context_recall({ target: \\"@archive:${target.includes('session=') ? parsed.body || '*' : `${parsed.body || '*'}?session=${sid}&asOf=${asOf}`}\\", query: ${JSON.stringify(query)} })，阅读返回的 [Coverage-Manifest] 与全部阶段原文，整理带 [S<seq> YYYY-MM-DD HH:mm] 锚点的精确事实表（≤1500 tok）返回。" })${sensitiveRoute(caller, U.flatMap((s) => s.topics))}`)
  }
  if (summariesOnly) {
    const lines = U.map((s) => `=== ${s.tag} | ${formatBjRange(s.timeRange)} | topics:${s.topics.join(',')} ===\n[Summary] ${(s.ownText || s.tag).replace(/\s+/g, ' ').slice(0, 160)}`)
    return { target, leafSeqs: U.flatMap((s) => s.leafSeqs).slice(0, 32), totalLines: lines.length, returnedLines: lines.length, hasMore: false, preCapped: true, text: lines.join('\n') }
  }
  const delegated = isDelegatedRecallSession(caller)
  const budget = delegated ? 12000 : 3000
  const hardLines = delegated ? 1200 : 240
  const owner = new Map()
  const ranked = [...U].sort((a, b) => a.leafSeqs.length - b.leafSeqs.length || a.minLeafSeq - b.minLeafSeq)
  for (const stage of ranked) for (const seq of stage.leafSeqs) if (!owner.has(seq)) owner.set(seq, stage)
  const anyStage = new Map()
  for (const stage of catalog.stages) for (const seq of stage.leafSeqs) if (!anyStage.has(seq)) anyStage.set(seq, stage)
  const hits = new Map(U.map((s) => [s, []]))
  let outside = 0
  const outsideStages = []
  let matcher = null
  if (query) { try { matcher = new RegExp(query, 'i') } catch { matcher = { test: (line) => line.toLowerCase().includes(query.toLowerCase()) } } }
  const contextLines = Number.isInteger(args?.context_lines) ? Math.max(0, args.context_lines) : 2
  const turnBySeq = ensureLog(events, logInfo).eventTurnMap
  let cachedMainSpans = Array.isArray(config?.mainSpans) ? config.mainSpans : null
  let loadedMainSpans = cachedMainSpans !== null
  const getMainSpans = () => {
    if (!loadedMainSpans) {
      loadedMainSpans = true
      if (typeof config?.getMainSpans === 'function') {
        try {
          const res = config.getMainSpans()
          cachedMainSpans = Array.isArray(res) ? res : []
        } catch {
          cachedMainSpans = []
        }
      } else {
        cachedMainSpans = []
      }
    }
    return cachedMainSpans
  }
  const turnImageCounts = new Map()
  for (let seq = 0; seq <= asOf; seq++) {
    const ev = events[seq]
    if (!ev || ev.surfaceOp !== 'append' || isSnapshot(ev)) continue
    const inOwner = owner.has(seq)
    if (!inOwner && !matcher) continue
    const mappedTurn = turnBySeq.get(seq)
    const turn = (typeof mappedTurn === 'number' && mappedTurn >= 1) ? mappedTurn : (ev.data?.turn ?? 0)
    const text = cleanText(eventBody(ev, {
      dshHome: config?.dshHome,
      existsSync: config?.existsSync,
      mainSpans: cachedMainSpans ?? undefined,
      getMainSpans,
      turn,
      nextImageIndex: () => {
        const idx = turnImageCounts.get(turn) ?? 0
        turnImageCounts.set(turn, idx + 1)
        return idx
      },
    }), query)
    if (inOwner) {
      const stage = owner.get(seq)
      let rows = text.split(/\r?\n/)
      if (!query && ev.type === 'tool/result' && rows.length > 120) {
        const omitted = rows.length - 60
        rows = [...rows.slice(0, 30), `[... omitted ${omitted} lines; @call:${ev.data?.message?.source?.callId || ''} ...]`, ...rows.slice(-30)]
      }
      if (matcher) {
        const idx = []
        for (let i = 0; i < rows.length; i++) { matcher.lastIndex = 0; if (matcher.test(rows[i])) idx.push(i) }
        const keep = new Set()
        for (const i of idx) for (let k = Math.max(0, i - contextLines); k <= Math.min(rows.length - 1, i + contextLines); k++) keep.add(k)
        rows = [...keep].sort((a, b) => a - b).map((i) => ({ n: i + 1, text: rows[i] }))
      } else rows = rows.map((line, i) => ({ n: i + 1, text: line }))
      const when = formatBjDateTime(ev.time || ev.data?.time) || 'time:unknown'
      hits.get(stage).push({ seq, turn, when, role: roleOf(ev), rows })
    } else if (matcher) {
      matcher.lastIndex = 0
      if (matcher.test(text)) {
        outside += 1
        const stage = anyStage.get(seq)
        if (stage && outsideStages.length < 3 && !outsideStages.includes(stage)) outsideStages.push(stage)
      }
    }
  }
  const doc = []
  let shown = 0
  const zero = []
  for (const stage of U) {
    const bucket = hits.get(stage) || []
    const dateRange = formatBjRange(stage.timeRange)
    const turns = stage.turns.length ? `${stage.turns[0]}${stage.turns.length > 1 ? `..${stage.turns.at(-1)}` : ''}` : '?'
    doc.push(`=== Stage ${shown + 1}/${U.length}: ${stage.tag} | T${turns} | ${dateRange} | topics:${stage.topics.join(',')} ===`)
    doc.push(`[Summary] ${(stage.ownText || stage.tag).replace(/\s+/g, ' ').slice(0, 160)}`)
    if (!bucket.length) zero.push(stage.tag)
    for (const hit of bucket) {
      doc.push(`[S${hit.seq} T${hit.turn} ${hit.when} ${hit.role}]`)
      for (const row of hit.rows) doc.push(`  L${row.n}: ${row.text}`)
    }
    shown += 1
  }
  const page = pageLines(doc, args, Math.max(200, budget - 220), hardLines)
  const sid = sessionIdOf(session) || 'session'
  const zeroShow = zero.slice(0, 6).join(', ') + (zero.length > 6 ? ` +${zero.length - 6}` : '')
  const outsideHint = outsideStages.map((s) => `${s.tag} ${formatBjRange(s.timeRange)}`).join('; ')
  const manifest = [
    `[Coverage-Manifest session=${sid} asOf=S${asOf} tz=+08:00 | lines: ${page.first}-${page.last} of ${page.total}]`,
    `expanded_stages: ${U.length} (explicit=${selected.explicitSet.length}, by_date=${selected.dateSet.length}, by_topic=${selected.topicSet.length}, uncompacted=${U.filter((s) => s.kind === 'uncompacted').length}) | leaves_scanned: ${owner.size}/${owner.size} (100%)`,
    `matched_stages: ${U.length - zero.length} | zero_hit_stages: ${zero.length}${zeroShow ? ` (${zeroShow})` : ''}`,
    `outside_hits: ${outside} events in ${outsideStages.length} stages${outsideHint ? ` (${outsideHint})` : ''} | page_tokens: ~${page.tokens}/${budget} | has_more: ${page.hasMore}`,
  ].join('\n')
  const more = page.hasMore
    ? `\n[More archive lines (${page.total} total). Continue with: context_recall({ target: "${target.includes('asOf=') ? target : `${target}${target.includes('?') ? '&' : '?'}asOf=${asOf}`}", query: ${JSON.stringify(query)}, line_range: [${page.last + 1}, ${Math.min(page.total, page.last + 600)}] })]`
    : ''
  return {
    target,
    leafSeqs: [...owner.keys()].slice(0, 64),
    totalLines: page.total,
    returnedLines: page.kept.length,
    hasMore: page.hasMore,
    ...(page.hasMore ? { nextLineRange: [page.last + 1, Math.min(page.total, page.last + 600)] } : {}),
    preCapped: true,
    text: `${manifest}\n${page.kept.join('\n')}${more}`,
  }
}

export function routeTimelineOrArchive(session, args, events, logInfo, config = {}, options = {}) {
  const head = String(args?.target || '').split('?')[0]
  if (/^@timeline\b/i.test(head)) return executeTimelineRecall(session, args, events, logInfo, config, options)
  return executeArchiveRecall(session, args, events, logInfo, config, options)
}
