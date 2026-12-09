/**
 * lib/topic-index.js — v5 Round 4 checkpoint index, tree walk, tier parsing,
 * @topics catalog and summary-tier recall (C-09..C-14, C-19).
 * Read-only: zero session.append, zero event mutation (I-P1 / C-12).
 */

import {
  TOPIC_SLUG_RE, SPAN_CLOSE_TAG_RE, COMPACT_HEADER_TOKEN_RE, MAX_TOPICS_PER_SPAN,
  parseHeaderTopics, normalizeTopicName, resolveCheckpointTopics, rulesHashOfConfig,
  loadTopicBackfill, lookupBackfillTopics, extractContentStages, normalizeSpanTag, sessionIdOf, resolveCanonicalTopics, summaryPrefixHash, resolveCompactConfigDir,
} from './topics.js'
import { stripTopicTimeline } from './coalesce.js'
import { formatBjDate, formatBjDateTime } from './time-index.js'
import { getSidecarLlmStore, sameEnrichmentFingerprint } from './sidecar-enrichment.js'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearTopicBackfillCache } from './topics.js'

function hasExplicitCompactConfigDir(config) {
  const dir = config?.compactConfigDir ?? config?.storageDir ?? config?.configDir
  return typeof dir === 'string' && dir.trim().length > 0
}

/** Synchronous read/merge/write keeps a committed span immediately searchable. */
export function appendSpanIndexes(config, entry) {
  if (process.env.NODE_TEST_CONTEXT && !hasExplicitCompactConfigDir(config)) return false
  const root = resolveCompactConfigDir(config)
  const sessionId = String(entry?.sessionId || '').replace(/[^A-Za-z0-9_.-]/g, '_')
  if (!sessionId || !entry?.span) throw new Error('span index requires sessionId and span')
  writeSpanIndexes(root, { ...entry, sessionId }, [{ ...entry, sessionId }])
  clearTopicBackfillCache()
  return true
}

function writeSpanIndexes(root, entry, entries) {
  const sessionId = entry.sessionId
  const topicDir = join(root, 'topic-backfill')
  mkdirSync(root, { recursive: true })
  mkdirSync(topicDir, { recursive: true })
  const read = (file) => {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch (err) {
      if (err?.code === 'ENOENT') return null
      throw new Error(`cannot update compact index ${file}: ${err.message}`)
    }
  }
  const timeFile = join(root, 'time-index.json')
  const topicFile = join(root, 'topic-index.json')
  const legacyTopicFile = join(topicDir, `${sessionId}.json`)
  const timeData = read(timeFile)
  const topicData = read(topicFile)
  const timeSpans = (Array.isArray(timeData) ? timeData : Array.isArray(timeData?.spans) ? timeData.spans : []).filter((row) => !(row?.span === entry.span && row?.sessionId === sessionId))
  for (const row of entries) timeSpans.push({
    sessionId, span: row.span, turns: row.turns, fromTurn: row.fromTurn, toTurn: row.toTurn,
    createdAt: row.createdAt, createdAtMs: row.createdAtMs, summary: row.summary, topics: row.topics,
  })
  const topicEntries = (Array.isArray(topicData?.entries) ? topicData.entries : []).filter((row) => !(row?.span === entry.span && row?.sessionId === sessionId))
  for (const row of entries) topicEntries.push({ sessionId, span: row.span, turns: row.turns, topics: row.topics, summary: row.summary, prefix: row.prefix })
  const write = (file, value) => {
    const temp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
      renameSync(temp, file)
    } catch (err) {
      try { unlinkSync(temp) } catch {}
      throw err
    }
  }
  write(timeFile, timeSpans)
  try {
    write(topicFile, { version: 1, updatedAt: entry.createdAt, entries: topicEntries })
    const legacy = read(legacyTopicFile)
    const legacyEntries = (Array.isArray(legacy?.entries) ? legacy.entries : []).filter((row) => row?.span !== entry.span)
    for (const row of entries) legacyEntries.push({ span: row.span, turns: row.turns, topics: row.topics, summary: row.summary, prefix: row.prefix })
    write(legacyTopicFile, { version: 1, sessionId, updatedAt: entry.createdAt, entries: legacyEntries })
  } catch (err) {
    try { write(timeFile, Array.isArray(timeData) ? timeData : timeData?.spans || []) } catch {}
    throw err
  }
}

const indexEventCache = new WeakMap()
function isSummaryCheckpoint(ev) {
  return Boolean(ev?.type === 'user/message' && ev.surfaceOp !== 'append'
    && (ev.data?.source?.kind === 'compact-checkpoint'
      || (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'compact')))
}

function isElided(ev) {
  return Boolean(ev?.type === 'user/message' && ev.surfaceOp !== 'append'
    && (ev.data?.source?.kind === 'context-compact-elide'
      || (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'context-compact-elide')))
}

function leavesOf(events, seqs, visited = new Set()) {
  const leaves = new Set()
  const stack = [...seqs]
  while (stack.length) {
    const seq = stack.pop()
    if (typeof seq !== 'number' || visited.has(seq)) continue
    visited.add(seq)
    const ev = events[seq]
    if (!ev) continue
    if (isElided(ev)) continue
    if (ev.surfaceOp === 'append') { leaves.add(seq) ; continue }
    if (Array.isArray(ev.sourceEventSeqs) && ev.sourceEventSeqs.length) {
      for (const s of ev.sourceEventSeqs) if (!visited.has(s)) stack.push(s)
    }
  }
  return [...leaves].sort((a, b) => a - b)
}

function ownHullTag(text) {
  const matches = [...String(text ?? '').matchAll(SPAN_CLOSE_TAG_RE)]
  return matches.length ? matches[matches.length - 1].groups?.tag ?? matches.at(-1)[0] : null
}

/** Remove the `## Topic Timeline` block (C-24) — line range from heading to last `- T`/`[+` row. */
export { stripTopicTimeline }

/** Minimal Tier-3 parser (C-14): only when events are missing; ranges must lie in the hull. */
export function parseEmbeddedStagesMinimal(summaryText, enclosingHullSet, checkpointSeq = -1) {
  const text = String(summaryText ?? '')
  const hull = enclosingHullSet instanceof Set ? enclosingHullSet : new Set()
  const stages = []
  const headerMatches = [...text.matchAll(COMPACT_HEADER_TOKEN_RE)]
  const closeMatches = [...text.matchAll(SPAN_CLOSE_TAG_RE)]
  // Pair each non-carried header with the next close tag after it.
  for (let i = 0; i < headerMatches.length; i++) {
    const header = headerMatches[i]
    if (header.groups?.carried) continue
    const headerEnd = header.index + header[0].length
    const close = closeMatches.find((m) => m.index >= headerEnd)
    if (!close) continue
    const ranges = [...close.groups.ranges.matchAll(/S(\d+)-(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])])
    if (!ranges.length) continue
    const inHull = ranges.every(([a, b]) => {
      if (a > b) return false
      for (let leaf = a; leaf <= b; leaf++) if (!hull.has(leaf)) return false
      return true
    })
    if (!inHull) continue // F5 spoof guard: injected ranges outside the hull are dropped
    const stageText = text.slice(headerEnd, close.index).trim()
    stages.push({
      stageKey: ranges.map(([a, b]) => `S${a}-${b}`).join('+'),
      checkpointSeq,
      enclosingEpochTag: null,
      level: 'L0',
      provenance: 'text',
      minLeafSeq: ranges[0][0],
      maxLeafSeq: ranges.at(-1)[1],
      leafSeqs: ranges.flatMap(([a, b]) => { const out = [] ; for (let s = a ; s <= b ; s++) if (hull.has(s)) out.push(s) ; return out }),
      turns: close.groups?.turns ?? header.groups?.turns ?? '',
      topics: header.groups?.topics ? String(header.groups.topics).split(',').map(normalizeTopicName).filter(Boolean) : [],
      ownText: stageText ? `${stageText} (reconstructed)` : '(reconstructed)',
      rawRecallTag: close.groups?.tag ?? null,
    })
  }
  return stages
}

/** Build the read-only checkpoint index (C-09). Cached per (session, logLength, replaceGeneration, rulesHash). */
export function buildCheckpointIndex(session, eventsArg = null, logInfoArg = null, config = {}) {
  const events = eventsArg ?? (typeof session?.snapshotEvents === 'function' ? safeSnapshot(session) : (session?.events ?? []))
  const logInfo = logInfoArg
  const logLen = typeof session?.seq === 'number' ? session.seq : (events?.length ?? 0)
  const replaceGen = session?.surface?.replaceGeneration ?? 0
  const hash = rulesHashOfConfig(config)
  const lastEventSeq = events?.at(-1)?.seq ?? -1
  const backfillStamp = config?.topicIndexing === false ? 'off' : loadTopicBackfill(sessionIdOf(session), config).stamp
  const llmStore = config?.sidecarLlmEnrichment === false || config?.sidecarLlm === false ? null : getSidecarLlmStore({ ...config, compactConfigDir: resolveCompactConfigDir(config) })
  const llmStamp = llmStore?.stamp() || 'off'
  const perEvents = indexEventCache.get(events) ?? new Map()
  indexEventCache.set(events, perEvents)
  let perSession = perEvents.get(session) ?? new Map()
  perEvents.set(session, perSession)
  const key = `${logLen}:${lastEventSeq}:${replaceGen}:${hash}:${sessionIdOf(session)}:${backfillStamp}:${llmStamp}`
  const cached = perSession.get(key)
  if (cached) return cached

  const surfaceNodes = session?.surface?.nodes ?? []
  const surfaceSet = new Set(surfaceNodes)
  const records = []
  const seenLeafSets = new Map()

  const walk = (checkpointEv, enclosingEpochTag) => {
    if (!checkpointEv) return
    const childSeqs = (checkpointEv.sourceEventSeqs ?? []).filter((s) => {
      const ev = events[s]
      return Boolean(ev && ev.surfaceOp !== undefined && isSummaryCheckpoint(ev))
    })
    const ownLeavesAll = leavesOf(events, [checkpointEv.seq])
    const childLeaves = new Set()
    const childEvents = []
    for (const s of childSeqs) {
      const ev = events[s]
      childEvents.push(ev)
      for (const leaf of leavesOf(events, [s])) childLeaves.add(leaf)
    }
    // Dedup by sorted leaf set, highest seq wins (C-09 rule 5).
    const ownLeaves = ownLeavesAll.filter((s) => !childLeaves.has(s))
    const leafSetKey = ownLeavesAll.join(',')
    const prior = seenLeafSets.get(leafSetKey)
    if (prior !== undefined && prior >= checkpointEv.seq) return
    seenLeafSets.set(leafSetKey, checkpointEv.seq)

    const text = typeof checkpointEv.data?.summary === 'string'
      ? checkpointEv.data.summary
      : (checkpointEv.data?.content ?? []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
    const stripped = stripTopicTimeline(text)
    const summarySeq = checkpointEv.sourceEventSeqs?.[1]
    const summaryEvent = events[summarySeq]?.type === 'compaction/summary' ? events[summarySeq] : null
    const levelMeta = summaryEvent?.data?.level
    const hullTag = ownHullTag(stripped)
    const enclosingHull = enclosingEpochTag

    const record = {
      stageKey: leafSetKey || hullTag || '',
      checkpointSeq: checkpointEv.seq,
      enclosingEpochTag,
      level: levelMeta ?? (levelFromText(stripped) ?? (childSeqs.length ? 'L1' : 'L0')),
      provenance: 'event',
      minLeafSeq: ownLeavesAll[0] ?? checkpointEv.seq,
      maxLeafSeq: ownLeavesAll.at(-1) ?? checkpointEv.seq,
      leafSeqs: ownLeavesAll,
      turns: labelOfTurns(events, logInfo, ownLeavesAll),
      topics: resolveCheckpointTopics(session, checkpointEv, events, logInfo, config, summaryEvent),
      explicitTopics: parseHeaderTopics(stripped),
      ownText: stripped,
      rawRecallTag: hullTag,
      active: surfaceSet.has(checkpointEv.seq),
    }
    records.push(record)
    for (const child of childEvents) walk(child, hullTag ?? enclosingEpochTag)
    if (ownLeaves.length) {
      records.push({
        stageKey: ownLeaves.join(','),
        checkpointSeq: checkpointEv.seq,
        enclosingEpochTag: hullTag ?? enclosingEpochTag,
        level: 'raw-rem',
        provenance: 'event',
        minLeafSeq: ownLeaves[0],
        maxLeafSeq: ownLeaves.at(-1),
        leafSeqs: ownLeaves,
        turns: labelOfTurns(events, logInfo, ownLeaves),
        topics: record.topics,
        ownText: '',
        rawRecallTag: hullTag ?? enclosingEpochTag, // C-13: raw remainder uses the enclosing L1's hull tag
        active: surfaceSet.has(checkpointEv.seq),
      })
    }
  }

  const referencedCheckpoints = new Set()
  for (let seq = 0; seq < (events?.length ?? 0); seq++) {
    const ev = events[seq]
    if (!ev || !isSummaryCheckpoint(ev)) continue
    for (const sourceSeq of ev.sourceEventSeqs ?? []) if (isSummaryCheckpoint(events[sourceSeq])) referencedCheckpoints.add(sourceSeq)
  }
  const roots = []
  for (let seq = 0; seq < (events?.length ?? 0); seq++) {
    const ev = events[seq] ?? null
    if (ev && isSummaryCheckpoint(ev) && !referencedCheckpoints.has(seq)) roots.push(ev)
  }
  for (let i = roots.length - 1; i >= 0; i--) walk(roots[i], null)

  applySidecarTopics(records, events, session, config)
  records.sort((a, b) => a.minLeafSeq - b.minLeafSeq || a.maxLeafSeq - b.maxLeafSeq)
  const byTopic = new Map()
  if (llmStore) for (let i = 0; i < records.length; i++) {
    const record = records[i]
    const summary = events[record.checkpointSeq]?.sourceEventSeqs?.map((seq) => events[seq]).find((ev) => ev?.type === 'compaction/summary')?.data?.summary || ''
    const recordSha = summaryPrefixHash(summary)
    const enriched = llmStore.lookup({ sessionId: sessionIdOf(session), checkpointSeq: record.checkpointSeq, span: record.rawRecallTag, hull: record.enclosingEpochTag, sha256: recordSha, fingerprint: recordSha })
    if (!enriched || enriched.status !== 'done' || !sameEnrichmentFingerprint(recordSha, enriched.fingerprint)) continue
    const explicit = record.explicitTopics || []
    let ownText = record.ownText ? record.ownText.replace(/\[Compact-Auto\][^\r\n]*/g, enriched.clean_summary) : ''
    if (record.level === 'raw-rem') ownText = enriched.clean_summary
    records[i] = { ...record, enrichment: { ...enriched, events: undefined }, contentSha256: recordSha,
      canonicalTopics: enriched.canonical_topics, topics: resolveCanonicalTopics(record.topics, explicit, enriched.canonical_topics), ownText }
  }
  for (const record of records) {
    for (const topic of record.topics.length ? record.topics : ['general']) {
      if (!byTopic.has(topic)) byTopic.set(topic, [])
      byTopic.get(topic).push(record)
    }
  }
  const index = { records, byTopic, logLen, replaceGen, hash, key }
  perSession.set(key, index)
  return index
}

function eventTextOf(ev) {
  if (!ev) return ''
  if (typeof ev.data?.summary === 'string') return ev.data.summary
  return (ev.data?.content ?? []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
}

/** Inline header wins. Otherwise fill from the sidecar. Carried sub-spans missing as events are added, not dropped. */
function applySidecarTopics(records, events, session, config) {
  if (config?.topicIndexing === false) return
  const backfill = loadTopicBackfill(sessionIdOf(session), config)
  const bySpan = new Map()
  for (const rec of records) {
    const span = normalizeSpanTag(rec.rawRecallTag)
    if (span && !bySpan.has(span)) bySpan.set(span, rec)
    if (rec.level === 'raw-rem') continue
    const inline = parseHeaderTopics(rec.ownText)
    if (inline.length) { rec.topics = inline ; rec.topicSource = 'inline' ; continue }
    const fb = lookupBackfillTopics(backfill, { span: rec.rawRecallTag, turns: rec.turns, node: rec.checkpointSeq, text: rec.ownText })
    if (fb.length) { rec.topics = fb ; rec.topicSource = 'backfill' }
  }
  const seen = new Set()
  for (const rec of [...records]) {
    if (!rec.active || rec.level === 'raw-rem' || seen.has(rec.checkpointSeq)) continue
    seen.add(rec.checkpointSeq)
    const text = eventTextOf(events?.[rec.checkpointSeq]) || rec.ownText
    for (const stage of extractContentStages(text)) {
      const span = stage.span
      if (span && bySpan.has(span)) {
        if (stage.inline.length) { bySpan.get(span).topics = stage.inline ; bySpan.get(span).topicSource = 'inline' }
        continue
      }
      const topics = stage.inline.length
        ? stage.inline
        : lookupBackfillTopics(backfill, { span, turns: stage.turns, node: rec.checkpointSeq, text: stage.body })
      if (!topics.length) continue
      const row = {
        stageKey: span || `turns:${stage.turns}`,
        checkpointSeq: rec.checkpointSeq,
        enclosingEpochTag: normalizeSpanTag(rec.rawRecallTag) || rec.rawRecallTag,
        level: 'L0',
        provenance: 'carried-text',
        minLeafSeq: stage.minLeaf ?? rec.minLeafSeq,
        maxLeafSeq: stage.maxLeaf ?? rec.maxLeafSeq,
        leafSeqs: [],
        turns: stage.turns || '',
        topics,
        topicSource: stage.inline.length ? 'inline' : 'backfill',
        ownText: stage.body,
        rawRecallTag: span || null,
        active: true,
      }
      records.push(row)
      if (span) bySpan.set(span, row)
    }
  }
}

/** Drop raw remainders and duplicate span tags. Active copy wins; L0 and L1 keep distinct spans (D4). */
export function dedupeTopicRecords(records) {
  const rank = (r) => (r.active ? 4 : 0) + (r.level === 'L0' ? 2 : r.level === 'L1' ? 1 : 0) + (r.ownText ? 1 : 0)
  const best = new Map()
  for (const r of records ?? []) {
    if (!r || r.level === 'raw-rem') continue
    const key = normalizeSpanTag(r.rawRecallTag) || `seq:${r.checkpointSeq}|${r.turns}|${r.level}|${r.provenance}`
    const prev = best.get(key)
    if (!prev || rank(r) > rank(prev) || (rank(r) === rank(prev) && r.checkpointSeq >= prev.checkpointSeq)) best.set(key, r)
  }
  return [...best.values()].sort((a, b) => (a.minLeafSeq ?? 0) - (b.minLeafSeq ?? 0) || a.checkpointSeq - b.checkpointSeq)
}

function safeSnapshot(session) {
  try { const events = session.snapshotEvents() ; if (Array.isArray(events)) return events } catch {}
  return session?.events ?? []
}

function labelOfTurns(events, logInfo, leafSeqs) {
  const turns = [...new Set((leafSeqs ?? []).map((s) => logInfo?.eventTurnMap?.get(s)).filter((t) => typeof t === 'number' && t > 0))].sort((a, b) => a - b)
  if (!turns.length) return ''
  const parts = []
  let start = turns[0], prev = turns[0]
  for (let i = 1; i <= turns.length; i++) {
    if (turns[i] === prev + 1) { prev = turns[i] ; continue }
    parts.push(start === prev ? `${start}` : `${start}..${prev}`)
    start = prev = turns[i]
  }
  return parts.join(',')
}

function levelFromText(stripped) {
  COMPACT_HEADER_TOKEN_RE.lastIndex = 0
  const after = stripped.replace(COMPACT_HEADER_TOKEN_RE, '').trim()
  if (after.startsWith('[epoch L1 ·') || /【L1\s*(?:全量)?纪元/.test(after)) return 'L1'
  if (after.startsWith('<compacted-summary>')) {
    const next = after.replace(/^<compacted-summary>\s*/, '')
    if (next.startsWith('[epoch L1 ·')) return 'L1'
  }
  return null
}

const TOPIC_RECALL_MAX_LINES = 120

/** 1-based inclusive window, capped at 120 lines, matching `executeRecall` (H-07 / C-17). */
function pageRecallLines(lines, args) {
  const total = lines.length
  const ranged = Array.isArray(args?.line_range) && args.line_range.length >= 1
  const start = ranged ? Math.max(1, Math.floor(Number(args.line_range[0]) || 1)) : 1
  const requestedEnd = ranged
    ? (args.line_range.length >= 2 && args.line_range[1] !== undefined
      ? Math.max(start, Math.floor(Number(args.line_range[1])))
      : start + TOPIC_RECALL_MAX_LINES - 1)
    : total
  const end = Math.min(total, requestedEnd, start + TOPIC_RECALL_MAX_LINES - 1)
  const slice = start <= total ? lines.slice(start - 1, Math.max(start - 1, end)) : []
  const first = slice.length ? start : 0
  const last = slice.length ? start + slice.length - 1 : 0
  const hasMore = start <= total && end < total
  const nextStart = last > 0 ? last + 1 : start
  const nextEnd = Math.min(total, nextStart + TOPIC_RECALL_MAX_LINES - 1)
  return {
    slice,
    total,
    first,
    last,
    hasMore,
    returnedLines: slice.length,
    ...(hasMore ? { nextLineRange: [nextStart, nextEnd] } : {}),
  }
}

function renderPagedLines(headerPrefix, lines, args) {
  const page = pageRecallLines(lines, args)
  const cursor = page.hasMore
    ? `\n[More lines available (${page.total} total). Continue with line_range:[${page.nextLineRange[0]},${page.nextLineRange[1]}]]`
    : ''
  return {
    totalLines: page.total,
    returnedLines: page.returnedLines,
    hasMore: page.hasMore,
    ...(page.nextLineRange ? { nextLineRange: page.nextLineRange } : {}),
    text: `${headerPrefix} | lines: ${page.first}-${page.last} of ${page.total}]\n${page.slice.join('\n')}${cursor}`,
  }
}

/** @topics catalog recall (C-19 route; <=380 tokens by construction of each row). */
export function executeTopicCatalogRecall(session, events, logInfo, config = {}, estimateTokens = null, args = null) {
  const index = buildCheckpointIndex(session, events, logInfo, config)
  const active = index.records.filter((r) => r.active && r.level !== 'raw-rem')
  const l1 = active.filter((r) => r.level === 'L1')
  const l0 = active.filter((r) => r.level !== 'L1')
  const stages = dedupeTopicRecords(index.records)
  const topicRows = []
  const byTopic = new Map()
  for (const rec of stages) {
    for (const topic of rec.topics.length ? rec.topics : ['general']) {
      if (!byTopic.has(topic)) byTopic.set(topic, [])
      byTopic.get(topic).push(rec)
    }
  }
  const ordered = [...byTopic.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  for (const [topic, recs] of ordered) {
    if (topic === 'general' && recs.every((r) => r.topics.length > 1)) continue
    const latest = recs.at(-1)
    const span = shortSpan(latest.rawRecallTag) || 'n/a'
    const when = (latest.leafSeqs || []).map((seq) => events[seq]?.time ?? events[seq]?.data?.time).find((t) => typeof t === 'number' && t > 0)
    const date = when ? ` ${formatBjDate(when)}` : ''
    topicRows.push(`- ${topic} (${recs.length}) latest T${latest.turns || latest.minLeafSeq} ${span}${date}`)
    if (topicRows.length >= 16) break
  }
  const header = `[Topic Index @topics | ${active.length} active checkpoints (${l1.length} L1 epoch(s), ${l0.length} L0), ${stages.length} indexed stages]`
  const lines = [header, ...topicRows, '[Drill down: context_recall({ target: "@topic:<name>", query: "..." }) for stage summaries, or target: "@span:..." for raw lines]']
  const ranged = Array.isArray(args?.line_range) && args.line_range.length >= 1
  const page = pageRecallLines(lines, args)
  if (!ranged && !page.hasMore) {
    return { target: '@topics', leafSeqs: [], totalLines: lines.length, returnedLines: lines.length, hasMore: false, text: lines.join('\n') }
  }
  const cursor = page.hasMore
    ? `\n[More lines available (${page.total} total). Continue with line_range:[${page.nextLineRange[0]},${page.nextLineRange[1]}]]`
    : ''
  return {
    target: '@topics',
    leafSeqs: [],
    totalLines: page.total,
    returnedLines: page.returnedLines,
    hasMore: page.hasMore,
    ...(page.nextLineRange ? { nextLineRange: page.nextLineRange } : {}),
    text: `[Topic Index @topics | lines: ${page.first}-${page.last} of ${page.total}]\n${page.slice.join('\n')}${cursor}`,
  }
}

function shortSpan(tag) {
  const n = normalizeSpanTag(tag)
  if (!n) return ''
  if (n.length <= 80) return n
  const pairs = [...n.matchAll(/S(\d+)-(\d+)/g)]
  if (pairs.length < 2) return n.slice(0, 80)
  return `@span:S${pairs[0][1]}-${pairs.at(-1)[2]}`
}

function clip(text, n) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return Array.from(s).slice(0, n).join('')
}

function parseTurnRangeSpec(spec) {
  const s = String(spec ?? '').trim()
  if (!s) return []
  const ranges = []
  for (const part of s.split(',')) {
    const p = part.trim()
    if (!p) continue
    const m = /^(\d+)(?:\s*(?:\.\.|-)\s*(\d+))?$/.exec(p)
    if (!m) continue
    const a = Number(m[1])
    const b = m[2] !== undefined ? Number(m[2]) : a
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 1 && b >= a) {
      ranges.push([a, b])
    }
  }
  return ranges
}

function rangesIntersect(fromA, toA, ranges) {
  return ranges.some(([f, t]) => fromA <= t && toA >= f)
}

function normalizeMainSpanRecords(mainSpansInput) {
  const list = Array.isArray(mainSpansInput)
    ? mainSpansInput
    : (Array.isArray(mainSpansInput?.spans) ? mainSpansInput.spans : [])
  if (!list.length) return []
  const out = []
  const seen = new Set()
  for (let i = 0; i < list.length; i++) {
    const sp = list[i]
    if (!sp || typeof sp !== 'object') continue
    const summary = typeof sp.summary === 'string' ? sp.summary.trim() : ''
    if (!summary) continue
    const parsedFromTurns = parseTurnRangeSpec(sp.turns)
    const rawFrom = Number(sp.fromTurn)
    const fromTurn = Number.isFinite(rawFrom) && rawFrom >= 1
      ? Math.trunc(rawFrom)
      : (parsedFromTurns[0]?.[0] ?? 0)
    const rawTo = Number(sp.toTurn)
    const toTurn = Number.isFinite(rawTo) && rawTo >= fromTurn && rawTo >= 1
      ? Math.trunc(rawTo)
      : (parsedFromTurns.at(-1)?.[1] ?? fromTurn)
    const turns = (typeof sp.turns === 'string' && sp.turns.trim())
      ? sp.turns.trim()
      : (fromTurn > 0 ? (fromTurn === toTurn ? `${fromTurn}` : `${fromTurn}..${toTurn}`) : '')
    const topics = Array.isArray(sp.topics)
      ? [...new Set(sp.topics.map(normalizeTopicName).filter(Boolean))]
      : []
    const rawRecallTag = normalizeSpanTag(sp.rawRecallTag ?? sp.recallTag ?? sp.span ?? '') || null
    const dedupeKey = `${fromTurn}..${toTurn}|${rawRecallTag || ''}|${summary.slice(0, 64)}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const updatedAt = Number(sp.updatedAt)
    out.push({
      stageKey: `main-span:${turns || i}`,
      checkpointSeq: -1,
      enclosingEpochTag: null,
      level: sp.isCoarseChapter ? 'L1' : 'L0',
      provenance: 'main-spans',
      topicSource: 'main-spans',
      minLeafSeq: fromTurn > 0 ? fromTurn : i + 1,
      maxLeafSeq: toTurn > 0 ? toTurn : i + 1,
      fromTurn,
      toTurn,
      leafSeqs: [],
      turns,
      topics: topics.length ? topics : ['general'],
      ownText: summary,
      rawRecallTag,
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
      active: true,
    })
  }
  out.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
  return out
}

function mergeWithMainSpanRecords(ckptRecords, mainSpanRecords) {
  if (!mainSpanRecords.length) return ckptRecords
  if (!ckptRecords.length) return mainSpanRecords
  const merged = ckptRecords.slice()
  const ckptByTurns = new Map()
  for (let i = 0; i < merged.length; i++) {
    const r = merged[i]
    if (r?.turns) {
      if (!ckptByTurns.has(r.turns)) ckptByTurns.set(r.turns, [])
      ckptByTurns.get(r.turns).push(i)
    }
  }
  for (const ms of mainSpanRecords) {
    const matchingIdxs = ms.turns ? (ckptByTurns.get(ms.turns) || []) : []
    const exactMatchIdx = matchingIdxs.find((idx) => {
      const c = merged[idx]
      return c && c.level !== 'L1' && c.ownText && c.ownText.includes(ms.ownText)
    })
    if (exactMatchIdx !== undefined) continue
    const autoReplaceIdx = matchingIdxs.find((idx) => {
      const c = merged[idx]
      return c && c.level !== 'L1' && (!c.ownText || /\[Compact-Auto\]/i.test(c.ownText))
    })
    if (autoReplaceIdx !== undefined) {
      const prev = merged[autoReplaceIdx]
      merged[autoReplaceIdx] = { ...ms, rawRecallTag: ms.rawRecallTag || prev.rawRecallTag || null }
      continue
    }
    merged.push(ms)
  }
  const sortStartTurn = (r) => (r.fromTurn > 0 ? r.fromTurn : (parseTurnRangeSpec(r.turns)[0]?.[0] ?? r.minLeafSeq ?? 0))
  merged.sort((a, b) => sortStartTurn(a) - sortStartTurn(b) || (a.minLeafSeq ?? 0) - (b.minLeafSeq ?? 0))
  return merged
}

/** `@topic:<a,b>` / `mode: summaries_only` renderer (C-19; <=1200 tokens by row budgeting). */
export function executeSummaryTierRecall(session, args, events, logInfo, config = {}) {
  const target = String(args?.target ?? '').trim()
  const query = typeof args?.query === 'string' ? args.query : ''
  const topicMatch = /^@topic:([a-z0-9_,-]+)$/i.exec(target)
  const index = buildCheckpointIndex(session, events, logInfo, config)
  const mainSpanRecords = normalizeMainSpanRecords(config?.mainSpans)

  let selected = []
  let topicNames = []
  if (topicMatch) {
    topicNames = topicMatch[1].toLowerCase().split(',').map(normalizeTopicName).filter(Boolean).sort()
    const set = new Set(topicNames)
    const knownSet = new Set(index.byTopic.keys())
    for (const ms of mainSpanRecords) for (const t of ms.topics) knownSet.add(t)
    const known = [...knownSet]
    if (!topicNames.length) {
      return { target, leafSeqs: [], totalLines: 0, returnedLines: 0, hasMore: false, text: `[Recall @topic: no topic name given; known topics: ${known.join(', ')}]` }
    }
    for (const name of topicNames) {
      if (!index.byTopic.has(name) || !index.byTopic.get(name).length) continue
      for (const rec of index.byTopic.get(name)) if (rec.topics.some((t) => set.has(t))) selected.push(rec)
    }
    selected = dedupeTopicRecords(selected)
    if (mainSpanRecords.length) {
      const msMatched = mainSpanRecords.filter((ms) => ms.topics.some((t) => set.has(t)))
      selected = mergeWithMainSpanRecords(selected, msMatched)
    }
    if (!selected.length) {
      return { target, leafSeqs: [], totalLines: 0, returnedLines: 0, hasMore: false, text: `[Recall ${target}: no stages; known topics: ${known.join(', ')}]` }
    }
  } else {
    selected = dedupeTopicRecords(index.records.filter((r) => r.active !== false))
    const turnMatch = /^@?turn:([\d,.\-\s]+)$/i.exec(target)
    const spanMatch = /^@?span:/i.exec(target)
    let msSelected = mainSpanRecords
    if (turnMatch) {
      const wantRanges = parseTurnRangeSpec(turnMatch[1])
      if (wantRanges.length) {
        msSelected = mainSpanRecords.filter((ms) => ms.fromTurn > 0 && rangesIntersect(ms.fromTurn, ms.toTurn, wantRanges))
        selected = selected.filter((r) => {
          const rRanges = parseTurnRangeSpec(r.turns)
          if (!rRanges.length) return false
          return rRanges.some(([a, b]) => rangesIntersect(a, b, wantRanges))
        })
      } else {
        msSelected = []
        selected = []
      }
    } else if (spanMatch) {
      const turnsClauseMatch = /\s+turns:([^\s]+)/i.exec(target)
      const wantSpanTag = normalizeSpanTag(target.replace(/^@?span:/i, '@span:').replace(/\s+turns:[^\s]+$/i, ''))
      if (turnsClauseMatch) {
        const wantRanges = parseTurnRangeSpec(turnsClauseMatch[1])
        if (wantRanges.length) {
          msSelected = mainSpanRecords.filter((ms) => ms.fromTurn > 0 && rangesIntersect(ms.fromTurn, ms.toTurn, wantRanges))
          selected = selected.filter((r) => {
            const rRanges = parseTurnRangeSpec(r.turns)
            if (rRanges.length) return rRanges.some(([a, b]) => rangesIntersect(a, b, wantRanges))
            return Boolean(wantSpanTag && r.rawRecallTag && normalizeSpanTag(r.rawRecallTag) === wantSpanTag)
          })
        } else {
          msSelected = []
          selected = []
        }
      } else {
        const matchedCkpts = wantSpanTag
          ? selected.filter((r) => (
            (r.rawRecallTag && normalizeSpanTag(r.rawRecallTag) === wantSpanTag)
            || (r.enclosingEpochTag && normalizeSpanTag(r.enclosingEpochTag) === wantSpanTag)
          ))
          : []
        const byTag = wantSpanTag
          ? mainSpanRecords.filter((ms) => ms.rawRecallTag && normalizeSpanTag(ms.rawRecallTag) === wantSpanTag)
          : []
        if (byTag.length) {
          msSelected = byTag
        } else {
          const ckptRanges = matchedCkpts.flatMap((r) => parseTurnRangeSpec(r.turns))
          if (ckptRanges.length) {
            msSelected = mainSpanRecords.filter((ms) => ms.fromTurn > 0 && rangesIntersect(ms.fromTurn, ms.toTurn, ckptRanges))
          } else {
            msSelected = []
          }
        }
        selected = matchedCkpts
      }
    }
    if (msSelected.length) {
      selected = mergeWithMainSpanRecords(selected, msSelected)
    }
  }

  if (query) {
    let matcher
    try { matcher = new RegExp(query, 'i') } catch { matcher = { test: (l) => String(l).toLowerCase().includes(query.toLowerCase()) } }
    const filtered = selected.filter((r) => matcher.test(r.ownText) || matcher.test([...r.topics, ...(r.enrichment?.free_tags || []), ...(r.enrichment?.entities || [])].join(',')) || r.leafSeqs.some(() => false))
    if (filtered.length) selected = filtered
    else {
      const hintLeaves = selected.flatMap((r) => r.leafSeqs).slice(0, 2000)
      const leafHits = hintLeaves.filter((seq) => events?.[seq] && matcher.test(JSON.stringify(events[seq].data ?? '').slice(0, 512))).length
      const note = `[0 summary matches for ${JSON.stringify(query)} in ${target}; ${leafHits} raw leaf matches exist — call target:"@span:..." with the same query to inspect raw lines]`
      return { target, leafSeqs: [], totalLines: 1, returnedLines: 1, hasMore: false, text: note }
    }
  }

  const lines = []
  const anchors = [...new Set(selected.map((r) => shortSpan(r.rawRecallTag)).filter(Boolean))]
  if (anchors.length) lines.push(`spans: ${anchors.slice(0, 12).join(', ')}${anchors.length > 12 ? ` +${anchors.length - 12}` : ''}`)
  for (const rec of selected) {
    const when = (rec.leafSeqs || []).map((seq) => events?.[seq]?.time ?? events?.[seq]?.data?.time).find((t) => typeof t === 'number' && t > 0)
      || (rec.updatedAt > 0 ? rec.updatedAt : undefined)
    const at = when ? ` at:${formatBjDateTime(when)}` : ''
    const head = `[Stage T${rec.turns || rec.minLeafSeq}${at} | topics:${rec.topics.join(',')} | level:${rec.level}${rec.enclosingEpochTag ? ` (in ${shortSpan(rec.enclosingEpochTag)})` : ''} | raw_recall: ${shortSpan(rec.rawRecallTag) || 'n/a'} | src:${rec.topicSource ?? rec.provenance}]`
    lines.push(head)
    lines.push(clip(stripTopicTimeline(rec.ownText), 400))
  }
  const paged = renderPagedLines(`[Recall ${target} | summary tier | stages: ${selected.length}`, lines, args)
  return { target, leafSeqs: [], ...paged }
}
