import { createHash } from 'node:crypto'

/** Deterministic summary-prefix dedup (v5 §6). Pure. */

const TAG_RE = /\[recall:\s*@[^\]]+\]/g
const SECTION_RE = /^###?\s*(决定与纠正|未完成事项|待办与未决事项|未决事项|关键文件与锚点|锚点|经过)\s*$/
const TIMELINE_HEADING_RE = /^##\s*Topic Timeline\s*$/
const TIMELINE_ROW_RE = /^(?:-\s+T|\[\+)/
const LEADING_COMPACT_HDR_RE = /^\[Compact(?:\s+(?:carried|turns:[\d,.\-]+|tok:~?\d+(?:\.\d+)?k?|topics:[a-z0-9,-]+|origin:(?:main|auto|mixed|pending)|at:[^\]\r\n]+))*\]\s*/i
const EPOCH_L1_HDR_RE = /^\[epoch L1\b[^\]]*\]$/i
const LEGACY_AUTO_BODY_RE = /(?:^|\n)\[Auto\s+T[\d,.\-?]+\]\s+ask:|(?:^|\n|\]\s+)(?:ask|fix):\s[\s\S]*?\s\|\s*(?:concl|pipeline|files|ids|fails|fix|open):\s|(?:^|\n)## 决定与纠正\n[\s\S]*?(?:\n## (?:未决事项|未完成事项|锚点|经过)\n|\n\[Auto\s+T)|(?:^|\n)### (?:用户诉求|关键结论|待办与未决事项|关键文件与锚点)\n/i
const PENDING_BACKFILL_BODY_RE = /^(?:\[Main\b[\s\S]*?\[\/Main\]\s*|[^`\n]+；\s*)?\[待主模型回填(?:\s+turns:[^\]:]+)?\s*:/
const AUTO_LINE_RE = /^(?:\[Auto\s+T[\d,.\-?]+\]\s+ask:|(?:ask|fix):\s[\s\S]*?\s\|\s*(?:concl|pipeline|files|ids|fails|fix|open):\s)/i
const PREAMBLE_RE = /^This is an automatically generated checkpoint condensing an earlier span/i
const DEFAULT_NARRATIVE_BUDGET = 3600
const DEFAULT_GROUP_BUDGET = 2500

/** Remove the `## Topic Timeline` block (C-24). */
export function stripTopicTimeline(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = []
  let inBlock = false
  for (const line of lines) {
    if (TIMELINE_HEADING_RE.test(line.trim())) { inBlock = true ; continue }
    if (inBlock) {
      if (TIMELINE_ROW_RE.test(line.trim())) continue
      inBlock = false
    }
    out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function extractRecallTags(text) {
  return [...String(text || '').matchAll(TAG_RE)].map((m) => m[0])
}

export function normalizeSummaryText(text) {
  return String(text || '').replace(TAG_RE, '').replace(/\s+/g, ' ').trim()
}

export function summaryHash(text) {
  return createHash('sha256').update(normalizeSummaryText(text)).digest('hex')
}

export function lineShingles(text) {
  return String(text || '').replace(/\[recall:\s*@[^\]]+\]/g, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

export function jaccard(a, b) {
  const A = new Set(a)
  const B = new Set(b)
  let inter = 0
  for (const item of A) if (B.has(item)) inter++
  const union = A.size + B.size - inter
  return union === 0 ? 0 : inter / union
}

function spanOfTag(tag) {
  const m = /S(\d+)/.exec(tag || '')
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER
}

export function unionTags(tags) {
  const seen = new Set()
  const out = []
  for (const tag of tags || []) {
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
  }
  return out.sort((a, b) => spanOfTag(a) - spanOfTag(b) || String(a).localeCompare(String(b)))
}

function spansOverlap(a, b) {
  if (a.spanStart == null || b.spanStart == null || a.spanEnd == null || b.spanEnd == null) return false
  return a.spanStart <= b.spanEnd && b.spanStart <= a.spanEnd
}

function spanCovered(inner, outer) {
  if (inner.spanStart == null || outer.spanStart == null) return false
  return outer.spanStart <= inner.spanStart && outer.spanEnd >= inner.spanEnd
}

function parseLeadingCompactHeaders(line) {
  let rest = String(line || '').trim()
  let sawHeader = false
  let lastExplicitOrigin = null
  let m
  while ((m = LEADING_COMPACT_HDR_RE.exec(rest)) !== null) {
    sawHeader = true
    const om = /\borigin:(main|auto|mixed|pending)\b/i.exec(m[0])
    if (!/^\[Compact\s+carried\b/i.test(m[0])) {
      lastExplicitOrigin = om ? om[1].toLowerCase() : null
    } else if (om) {
      lastExplicitOrigin = om[1].toLowerCase()
    }
    rest = rest.slice(m[0].length)
  }
  return { sawHeader, origin: lastExplicitOrigin, rest: rest.trim() }
}

function collectSegmentBody(lines, startIndex, firstLineRest) {
  const seg = []
  if (firstLineRest) seg.push(firstLineRest)
  for (let j = startIndex + 1; j < lines.length; j++) {
    const nextTrimmed = String(lines[j] || '').trim()
    if (!nextTrimmed) continue
    if (LEADING_COMPACT_HDR_RE.test(nextTrimmed)) break
    seg.push(nextTrimmed)
  }
  return seg.join('\n')
}

function stripCodeForOriginCheck(body) {
  return String(body || '')
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ')
    .trim()
}

function inferLegacySegmentOrigin(lines, startIndex, firstLineRest) {
  const body = collectSegmentBody(lines, startIndex, firstLineRest)
  const unquoted = stripCodeForOriginCheck(body)
  if (PENDING_BACKFILL_BODY_RE.test(unquoted)) return 'pending'
  if (/\[Main(?:\s+turns:[^\]]+)?\]/.test(unquoted)) return LEGACY_AUTO_BODY_RE.test(unquoted) ? 'mixed' : 'main'
  return LEGACY_AUTO_BODY_RE.test(unquoted) ? 'auto' : 'main'
}

function resolveHeaderSegmentOrigin(explicitOrigin, lines, startIndex, firstLineRest) {
  if (!explicitOrigin) return inferLegacySegmentOrigin(lines, startIndex, firstLineRest)
  if (explicitOrigin === 'main') {
    const body = collectSegmentBody(lines, startIndex, firstLineRest)
    const unquoted = stripCodeForOriginCheck(body)
    if (unquoted && PENDING_BACKFILL_BODY_RE.test(unquoted)) return 'pending'
    if (unquoted && LEGACY_AUTO_BODY_RE.test(unquoted) && !/\[Main(?:\s+turns:[^\]]+)?\]/.test(unquoted)) return 'auto'
  }
  return explicitOrigin
}

function parseSections(text) {
  // C-24: Timeline blocks are structural, never narrative; strip them before sectioning.
  const stripped = stripTopicTimeline(text)
  const buckets = { '决定与纠正': [], '未完成事项': [], '锚点': [], mainLines: [], autoLines: [], origins: new Set() }
  const lines = String(stripped || '').split(/\r?\n/)
  let current = '经过'
  let currentSegmentOrigin = null
  let inMainTag = false

  const pushNarrative = (rawLine) => {
    const clean = String(rawLine || '').replace(TAG_RE, '').trim()
    if (!clean || clean === '（无）') return
    const segOrigin = currentSegmentOrigin || 'main'
    buckets.origins.add(segOrigin)
    if (segOrigin === 'auto' || segOrigin === 'pending') {
      buckets.autoLines.push(clean)
      return
    }
    if (segOrigin === 'main') {
      buckets.mainLines.push(clean)
      return
    }
    // segOrigin === 'mixed'
    let rem = clean
    if (inMainTag) {
      const closeIdx = rem.indexOf('[/Main]')
      if (closeIdx >= 0) {
        const before = rem.slice(0, closeIdx).trim()
        if (before) buckets.mainLines.push(before)
        inMainTag = false
        rem = rem.slice(closeIdx + 7).trim()
        if (!rem) return
      } else {
        buckets.mainLines.push(rem)
        return
      }
    }
    while (rem) {
      const openM = /\[Main(?:\s+turns:[^\]]+)?\]/.exec(rem)
      if (!openM) break
      const openIdx = openM.index
      const before = rem.slice(0, openIdx).trim()
      if (before) buckets.autoLines.push(before)
      const afterOpen = rem.slice(openIdx + openM[0].length)
      const closeIdx = afterOpen.indexOf('[/Main]')
      if (closeIdx >= 0) {
        const mainBody = afterOpen.slice(0, closeIdx).trim()
        if (mainBody) buckets.mainLines.push(mainBody)
        rem = afterOpen.slice(closeIdx + 7).trim()
      } else {
        const mainBody = afterOpen.trim()
        if (mainBody) buckets.mainLines.push(mainBody)
        inMainTag = true
        return
      }
    }
    if (!rem) return
    const headingAfterMain = SECTION_RE.exec(rem)
    if (headingAfterMain) {
      const hName = headingAfterMain[1]
      current = (hName === '未决事项' || hName === '待办与未决事项') ? '未完成事项' : (hName === '关键文件与锚点' ? '锚点' : hName)
      return
    }
    if (AUTO_LINE_RE.test(rem)) buckets.autoLines.push(rem)
    else buckets.mainLines.push(rem)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line === '<compacted-summary>' || line === '</compacted-summary>') continue
    if (PREAMBLE_RE.test(line)) continue
    if (/^\[recall:\s*@/.test(line) && normalizeSummaryText(line) === '') continue

    // Track per-segment origin across `[Compact ...]` headers (including multi-header carried lines).
    const hdr = parseLeadingCompactHeaders(line)
    let work = line
    if (hdr.sawHeader) {
      current = '经过'
      inMainTag = false
      if (!hdr.rest) {
        currentSegmentOrigin = hdr.origin ? resolveHeaderSegmentOrigin(hdr.origin, lines, i, '') : null
        if (currentSegmentOrigin) buckets.origins.add(currentSegmentOrigin)
        continue
      }
      currentSegmentOrigin = resolveHeaderSegmentOrigin(hdr.origin, lines, i, hdr.rest)
      buckets.origins.add(currentSegmentOrigin)
      work = hdr.rest
    }

    if (EPOCH_L1_HDR_RE.test(work)) {
      const om = /\borigin:(main|auto|mixed|pending)\b/i.exec(work)
      if (om) {
        currentSegmentOrigin = resolveHeaderSegmentOrigin(om[1].toLowerCase(), lines, i, '')
        buckets.origins.add(currentSegmentOrigin)
      } else if (!currentSegmentOrigin) {
        currentSegmentOrigin = inferLegacySegmentOrigin(lines, i, '')
        buckets.origins.add(currentSegmentOrigin)
      }
      continue
    }

    if (!currentSegmentOrigin) {
      currentSegmentOrigin = inferLegacySegmentOrigin(lines, i, work)
      buckets.origins.add(currentSegmentOrigin)
    }

    const heading = SECTION_RE.exec(work)
    if (heading) {
      const hName = heading[1]
      current = (hName === '未决事项' || hName === '待办与未决事项') ? '未完成事项' : (hName === '关键文件与锚点' ? '锚点' : hName)
      inMainTag = false
      continue
    }

    if (current === '经过') {
      pushNarrative(work)
    } else {
      const cleanItem = work.replace(TAG_RE, '').trim()
      if (cleanItem && cleanItem !== '（无）') buckets[current].push(cleanItem)
    }
  }
  return buckets
}

function dedupeLines(rows) {
  const seen = new Set()
  const out = []
  for (const row of rows) {
    const key = row.replace(/\s+/g, ' ').trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

function clipAtSentenceBoundary(text, maxChars) {
  const s = String(text || '')
  if (maxChars <= 0) return ''
  if (s.length <= maxChars) return s
  if (maxChars <= 2) return s.slice(0, maxChars)
  const slice = s.slice(0, maxChars - 1)
  let bestCut = -1
  for (const m of slice.matchAll(/[。！？.!?;；]/g)) {
    const end = m.index + m[0].length
    if (end >= Math.floor(maxChars * 0.4)) bestCut = end
  }
  if (bestCut > 0) return slice.slice(0, bestCut)
  const spaceCut = slice.lastIndexOf(' ')
  if (spaceCut >= Math.floor(maxChars * 0.6)) return `${slice.slice(0, spaceCut)}…`
  return `${slice}…`
}

function trimAutoLines(lines, budget) {
  if (!Number.isFinite(budget)) return lines
  if (budget <= 0 || !lines.length) return []
  const copy = [...lines]
  while (copy.length && copy.join('\n').length > budget) copy.shift()
  return copy
}

function trimMainLines(lines, budget) {
  if (!Number.isFinite(budget)) return lines
  if (budget <= 0 || !lines.length) return []
  if (lines.join('\n').length <= budget) return lines
  const kept = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    const sep = kept.length ? 1 : 0
    if (used + sep + line.length <= budget) {
      kept.push(line)
      used += sep + line.length
    } else {
      const rem = budget - used - sep
      if (rem >= 20) {
        const clipped = clipAtSentenceBoundary(line, rem)
        if (clipped) kept.push(clipped)
      }
      break
    }
  }
  return kept.reverse()
}

function mergeOrigins(originSet) {
  if (originSet.has('mixed') || (originSet.has('main') && (originSet.has('auto') || originSet.has('pending')))) return 'mixed'
  if (originSet.has('pending')) return 'pending'
  if (originSet.has('auto')) return 'auto'
  return 'main'
}

function parseTokTagToCount(rawTag) {
  const m = /^(?:tok:)?~?(\d+(?:\.\d+)?)(k)?$/i.exec(String(rawTag || '').trim())
  if (!m) return 0
  const base = Number(m[1])
  if (!Number.isFinite(base) || base <= 0) return 0
  return Math.round(m[2] ? base * 1000 : base)
}

function formatSummedTokTag(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1000) {
    const rounded = Math.max(10, Math.round(n / 10) * 10)
    if (rounded >= 1000) return '~1k'
    return `~${rounded}`
  }
  return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

function sumBlocksApproxTokensTag(blocks) {
  let total = 0
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue
    if (Number(b.recallableTokens) > 0) {
      total += Number(b.recallableTokens)
      continue
    }
    if (typeof b.approxTokensTag === 'string' && b.approxTokensTag.trim()) {
      total += parseTokTagToCount(b.approxTokensTag)
      continue
    }
    const text = String(b.text || '')
    for (const line of text.split(/\r?\n/)) {
      const leadingCluster = /^(?:\[(?:Compact|epoch\s+L1)\b[^\]]*\]\s*)+/i.exec(line.trim())?.[0]
      if (!leadingCluster) continue
      const tokM = /\btok:(~?\d+(?:\.\d+)?k?)\b/i.exec(leadingCluster)
      if (tokM) total += parseTokTagToCount(tokM[1])
    }
  }
  return formatSummedTokTag(total)
}

function collectGroupBuckets(blocks) {
  const safeBlocks = (Array.isArray(blocks) ? blocks : []).map((b) => (b && typeof b === 'object' ? { ...b, text: stripTopicTimeline(b.text) } : b))
  const buckets = { '决定与纠正': [], '未完成事项': [], '锚点': [], mainLines: [], autoLines: [] }
  const allOrigins = new Set()
  for (const block of safeBlocks) {
    if (!block || typeof block !== 'object') continue
    const parsed = parseSections(block.text)
    for (const key of ['决定与纠正', '未完成事项', '锚点', 'mainLines', 'autoLines']) buckets[key].push(...parsed[key])
    for (const origin of parsed.origins) allOrigins.add(origin)
  }
  return { safeBlocks, buckets, mergedOrigin: mergeOrigins(allOrigins) }
}

export function renderL1(blocks, turns, autoBudget = DEFAULT_NARRATIVE_BUDGET, mainBudget = Infinity) {
  // C-24: never re-ingest Timeline rows from a constituent block.
  const { safeBlocks, buckets, mergedOrigin } = collectGroupBuckets(blocks)
  const tags = unionTags(safeBlocks.flatMap((b) => archivalTags(b)))
  const effAutoBudget = Number.isFinite(autoBudget) && autoBudget >= 0 ? autoBudget : (autoBudget === Infinity ? Infinity : DEFAULT_NARRATIVE_BUDGET)
  const effMainBudget = mainBudget === Infinity ? Infinity : (Number.isFinite(mainBudget) && mainBudget >= 0 ? mainBudget : Infinity)
  const mainNarrative = trimMainLines(dedupeLines(buckets.mainLines), effMainBudget)
  const autoNarrative = trimAutoLines(dedupeLines(buckets.autoLines), effAutoBudget)
  const narrativeText = [...mainNarrative, ...autoNarrative].join('\n')
  const body = [
    '## 决定与纠正',
    dedupeLines(buckets['决定与纠正']).join('\n') || '（无）',
    '## 未完成事项',
    dedupeLines(buckets['未完成事项']).join('\n') || '（无）',
    '## 锚点',
    dedupeLines(buckets['锚点']).join('\n') || '（无）',
    '## 经过',
    narrativeText || '（无）',
    tags.join(' '),
  ].join('\n')
  const label = turns ? `turns ${turns}` : `${safeBlocks.length} blocks`
  const summedTok = sumBlocksApproxTokensTag(safeBlocks)
  const tokSegment = summedTok ? ` · tok:${summedTok}` : ''
  return `<compacted-summary>\n[epoch L1 · ${label}${tokSegment} · ${safeBlocks.length} blocks · origin:${mergedOrigin}]\n${body}\n</compacted-summary>`
}

function decorate(block, index) {
  const recallTags = unionTags([...(block.recallTags || []), ...extractRecallTags(block.text)])
  return {
    ...block,
    index,
    level: block.level || 'L0',
    recallTags,
    hash: summaryHash(block.text),
    shingles: lineShingles(block.text),
    tokens: block.tokens ?? Math.ceil(String(block.text || '').length / 4),
  }
}

/** Exact hash, Jaccard>=0.8 with overlapping spans, then containment. Tags move onto the keeper. */
export function dedupeBlocks(blocks, jaccardThreshold = 0.8) {
  const items = (Array.isArray(blocks) ? blocks : []).filter((block) => block && typeof block === 'object').map(decorate)
  const kept = []
  for (const block of items) {
    const same = kept.find((other) => other.hash === block.hash)
    if (same) { same.recallTags = unionTags([...same.recallTags, ...block.recallTags]); continue }
    const near = kept.find((other) => spansOverlap(block, other) && jaccard(block.shingles, other.shingles) >= jaccardThreshold)
    if (near) {
      const blockSpan = (block.spanEnd ?? 0) - (block.spanStart ?? 0)
      const nearSpan = (near.spanEnd ?? 0) - (near.spanStart ?? 0)
      const winner = blockSpan > nearSpan ? block : near
      const loser = winner === block ? near : block
      winner.recallTags = unionTags([...winner.recallTags, ...loser.recallTags])
      const extra = loser.shingles.filter((line) => !winner.shingles.includes(line))
      if (extra.length) winner.text = `${winner.text}\n${extra.join('\n')}`
      winner.shingles = lineShingles(winner.text)
      winner.hash = summaryHash(winner.text)
      if (winner === block) {
        const at = kept.indexOf(near)
        kept.splice(at, 1, winner)
      }
      continue
    }
    kept.push(block)
  }
  return kept.filter((block) => !kept.some((other) => other !== block && spanCovered(block, other) && block.shingles.every((line) => other.shingles.includes(line))))
}

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

/** Archival recall tags. An L1's own span tag is excluded so parity stays idempotent (I-S1 / I-S3). */
export function archivalTags(block) {
  if (!block || typeof block !== 'object') return []
  const self = typeof block.recallTag === 'string' ? block.recallTag : ''
  const field = Array.isArray(block.recallTags) ? block.recallTags : []
  const fromText = extractRecallTags(block.text).filter((tag) => tag !== self)
  return unionTags([...field, ...fromText])
}

function measuredTokens(block) {
  return Math.ceil(String(block?.text || '').length / 4)
}

function joinedTokens(blocks) {
  if (!blocks.length) return 0
  return Math.ceil(blocks.map((block) => String(block.text || '')).join('\n\n').length / 4)
}

function effectiveTokens(blocks) {
  return Math.max(joinedTokens(blocks), blocks.reduce((sum, block) => sum + measuredTokens(block), 0))
}

function packGroups(head, groupBudget, slots) {
  if (!head.length) return []
  const groups = []
  let current = []
  let used = 0
  for (const block of head) {
    const size = Math.max(1, measuredTokens(block))
    if (current.length && used + size > groupBudget) {
      groups.push(current)
      current = []
      used = 0
    }
    current.push(block)
    used += size
  }
  if (current.length) groups.push(current)
  const limit = Math.max(1, slots)
  while (groups.length > limit) {
    let best = 0
    let bestCost = Infinity
    for (let i = 0; i < groups.length - 1; i++) {
      const cost = groups[i].reduce((sum, block) => sum + measuredTokens(block), 0) + groups[i + 1].reduce((sum, block) => sum + measuredTokens(block), 0)
      if (cost < bestCost) { bestCost = cost; best = i }
    }
    groups.splice(best, 2, groups[best].concat(groups[best + 1]))
  }
  return groups
}

function makeL1(group, autoBudget, mainBudget = Infinity) {
  const spanStart = group.map((b) => b.spanStart).filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b)[0]
  const spanEnd = group.map((b) => b.spanEnd).filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => b - a)[0]
  const turns = group.map((b) => b.turns).filter(Boolean).join(',')
  const recallTag = `[recall: @span:S${Number.isFinite(spanStart) ? spanStart : 0}-${Number.isFinite(spanEnd) ? spanEnd : 0}]`
  const rendered = renderL1(group, turns, autoBudget, mainBudget)
  const text = rendered.includes(recallTag) ? rendered : rendered.replace('</compacted-summary>', `${recallTag}\n</compacted-summary>`)
  const memberSeqs = group.map((b) => b.seq).filter((n) => typeof n === 'number')
  const topics = []
  for (const block of group) {
    for (const topic of Array.isArray(block.topics) ? block.topics : []) {
      if (typeof topic !== 'string' || !topic || topics.includes(topic)) continue
      if (topics.length >= 3) break
      topics.push(topic)
    }
    if (topics.length >= 3) break
  }
  return {
    level: 'L1',
    text,
    recallTag,
    recallTags: unionTags(group.flatMap((block) => archivalTags(block))),
    spanStart,
    spanEnd,
    turns,
    topics,
    memberSeqs,
    tokens: Math.ceil(text.length / 4),
  }
}

/**
 * Keep the latest `keepL0` blocks. Roll older ones into L1 groups.
 * `maxBlocks` / `maxTokens` are hard caps on the rendered output (v5 §6 / §10 / v3.7).
 * Two-phase binary search protects `origin:main` lines before trimming them under extreme pressure.
 */
export function coalesceSummaryBlocks(blocks, options = {}) {
  const maxBlocks = positiveInt(options.maxBlocks, 6)
  const maxTokens = positiveInt(options.maxTokens, 5000)
  const keepRaw = Number(options.keepL0)
  const keepL0 = Number.isFinite(keepRaw) ? Math.max(0, Math.floor(keepRaw)) : 2
  const groupBudget = positiveInt(options.groupBudget, DEFAULT_GROUP_BUDGET)
  const input = (Array.isArray(blocks) ? blocks : []).filter((block) => block && typeof block === 'object')
  const beforeTags = unionTags(input.flatMap((block) => archivalTags(block)))
  const tokens = input.reduce((sum, block) => sum + measuredTokens(block), 0)
  if (input.length <= maxBlocks && tokens <= maxTokens) {
    return { blocks: input, changed: false, tags: beforeTags, tagParity: true }
  }
  const deduped = dedupeBlocks(input)
  let tailCount = Math.min(keepL0, deduped.length)
  while (tailCount > 0) {
    const tailSlice = deduped.slice(deduped.length - tailCount)
    const tailTok = tailSlice.reduce((sum, block) => sum + measuredTokens(block), 0)
    const headLeft = deduped.length - tailCount
    if (tailCount <= maxBlocks && tailTok <= maxTokens && (headLeft === 0 || tailCount < maxBlocks)) break
    tailCount--
  }
  const head = deduped.slice(0, deduped.length - tailCount)
  const tail = deduped.slice(deduped.length - tailCount)
  const slots = Math.max(1, maxBlocks - tail.length)
  const groups = packGroups(head, groupBudget, slots)
  const renderAt = (autoBudget, mainBudget) => groups.map((group) => makeL1(group, autoBudget, mainBudget))
  let chosen = []
  if (groups.length) {
    const groupStats = groups.map((group) => {
      const { buckets } = collectGroupBuckets(group)
      return {
        autoChars: dedupeLines(buckets.autoLines).join('\n').length,
        mainChars: dedupeLines(buckets.mainLines).join('\n').length,
      }
    })
    const hi = Math.max(1, groupBudget) * 4
    const phase1Base = renderAt(0, Infinity)
    if (effectiveTokens([...phase1Base, ...tail]) <= maxTokens) {
      // Phase 1: preserve 100% of mainLines; binary search autoBudget in [0, maxAutoChars].
      chosen = phase1Base
      const maxAutoChars = Math.min(hi, Math.max(0, ...groupStats.map((s) => s.autoChars)))
      if (maxAutoChars > 0) {
        let lo = 0
        let high = maxAutoChars
        while (lo <= high) {
          const mid = Math.floor((lo + high) / 2)
          const trial = renderAt(mid, Infinity)
          if (effectiveTokens([...trial, ...tail]) <= maxTokens) { chosen = trial; lo = mid + 1 }
          else high = mid - 1
        }
      }
    } else {
      // Phase 2: pure mainLines exceed maxTokens; lock autoBudget = 0 and binary search mainBudget.
      chosen = renderAt(0, 0)
      const maxMainChars = Math.max(0, ...groupStats.map((s) => s.mainChars))
      if (maxMainChars > 0 && effectiveTokens([...chosen, ...tail]) <= maxTokens) {
        let lo = 0
        let high = maxMainChars
        while (lo <= high) {
          const mid = Math.floor((lo + high) / 2)
          const trial = renderAt(0, mid)
          if (effectiveTokens([...trial, ...tail]) <= maxTokens) { chosen = trial; lo = mid + 1 }
          else high = mid - 1
        }
      }
    }
  }
  const next = [...chosen, ...tail]
  const afterTags = unionTags(next.flatMap((block) => archivalTags(block)))
  const changed = next.length !== input.length || next.some((block, index) => block.text !== input[index]?.text)
  return { blocks: next, changed, tags: afterTags, tagParity: beforeTags.join('|') === afterTags.join('|') }
}
