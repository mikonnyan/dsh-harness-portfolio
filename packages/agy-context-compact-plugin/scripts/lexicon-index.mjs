/**
 * Pure in-memory engineering keyword lexicon (`1C` soft-cap wall + cold overflow + `@kw:<term>`)
 * and background invisible exact-anchor index (`facets.m` / `facets.sym` / `facets.anc` + `mainSpans`)
 * for `context-compact` Dual-Track Stage 1.
 *
 * Hard invariants:
 * - 100% pure in-memory: ZERO disk I/O, ZERO persistent index files.
 * - 100% deterministic output: ZERO `Date.now()` or non-deterministic Map/Set iteration ordering.
 * - Strict read-only exclusion: `buildInvisibleAnchorIndex` indexes `facets.m` / `sym` / `anc` and
 *   STRICTLY excludes read-only `facets.r`.
 */

const COMPANION_MARKER_GLOBAL_RE = /【陪伴(?:\/互动|互动)?】/g
const ENG_MARKER_GLOBAL_RE = /【工程】/g
const REVISION_HEADER_SEP_GLOBAL_RE = /(?:[；;]\s*|\n\s*)\[修订\s+T[^\]]+\]/g
const COMPANION_PREFIX_STRIP_RE = /^【陪伴(?:\/互动|互动)?】[：:\s]*/
const VALID_BEFORE_MARKER_RE = /(?:^|[|｜；;。！？!?，,、：:.\n】)）]|\[[^\]]+\])\s*$/
const META_AFTER_MARKER_RE = /^\s*(?:(?:格式|正则|标签|分隔符|切分|标记|误切|段落|分段|字段|前缀|尾巴)|(?:marker|tag|regex|format|prefix|splitter|section|field)\b)/i
const PAIRED_LITERAL_WRAPPERS = new Set(['「」', '『』', '""', "''", '“”', '‘’', '//'])
const COMPANION_ENG_BADGE_RE = /\[\s*@eng\s*:\s*([^\]]{1,64})\s*\]/gi
const KEYWORD_POLARITY_PREFIX_RE = /^([✅❌📌])[\uFE0E\uFE0F]*\s*/u
const KEYWORD_CORE_NOTE_RE = /^(.+?)(?:(\s*[（(]([^()（）]{1,80})[）)]))?(?:\s*@★?T\d+(?:\.\.\d+)?)?$/u
const COMPACT_HEADER_STRIP_RE = /^(?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+/i
const RECALL_TAG_STRIP_RE = /\[recall:\s*[^\]]+\]/gi
const FACET_TAIL_STRIP_RE = /\s*\[(?:M|sym|anc):[^\]]*\]\s*$/gi
const INLINE_KW_TAG_RE = /\[kw[:：]\s*([^\]]+)\]/gi
const RELAY_PIPELINE_ID_RE = /\bp-mx[a-z0-9]+-\d+(?:-f\d+)*\b/gi
const RELAY_DISPATCH_LABEL_RE = /[（(]\s*relay-dispatch-\d+\s*[）)]/gi
const LONG_HEX_RE = /(?<![A-Za-z0-9_])[0-9a-f]{16,}(?![A-Za-z0-9_])/gi
const UUID_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const NOISY_BASENAME_BLACKLIST = new Set([
  'index.js',
  'index.mjs',
  'index.cjs',
  'index.ts',
  'index.tsx',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'test.js',
  'test.mjs',
  'test.ts',
  'spec.js',
  'spec.mjs',
  'readme.md',
  'agents.md',
  'skill.md',
  'config.json',
  'settings.json',
  'tsconfig.json',
  'common.mjs',
  'common.js',
  'utils.js',
  'utils.mjs',
  'util.js',
  'helper.js',
  'helpers.js',
  'types.ts',
  'main.js',
  'main.mjs',
  'app.js',
  'server.js',
  'client.js',
  'transcript.jsonl',
  'transcript_full.jsonl',
])

const NOISY_GENERIC_WORDS = new Set([
  '无',
  '暂无',
  '略',
  '完成',
  '已完成',
  '修复',
  '已修复',
  '更新',
  '已更新',
  '修改',
  '改造',
  '优化',
  '测试',
  '单测',
  '通过',
  '验证',
  '验证通过',
  '推进顺利',
  '稳步推进',
  '进行中',
  '问题',
  '方案',
  '代码',
  '文件',
  '模块',
  '功能',
  '工程',
  '陪伴',
  '互动',
  '阶段',
  '总结',
  '摘要',
  '记录',
  '处理',
  '支持',
  '新增',
  '清理',
  '检查',
  '确认',
  'pass',
  'fail',
  'todo',
  'done',
  'ok',
  'yes',
  'no',
  'fix',
  'fixed',
  'update',
  'updated',
  'test',
  'tests',
  'file',
  'files',
  'code',
  'true',
  'false',
  'null',
  'undefined',
])

export const DEFAULT_LEXICON_SOFT_TARGET_BYTES = 12_000
export const DEFAULT_LEXICON_WALL_MAX_BYTES = 15_000
export const DEFAULT_LEXICON_WALL_MAX_CHARS = 10_500
export const DEFAULT_LEXICON_FLOOR_BYTES = 3_000
export const DEFAULT_LEXICON_FLOOR_CHARS = 2_200
const MAX_WALL_TERMS_PER_CLUSTER = 10
const MAX_WALL_LINE_BYTES = 540
const MAX_POLARITY_HISTORY_STEPS = 3
const LEXICON_RECALL_HEAT_ALPHA = 1.5
const RELATED_CO_TURN_RADIUS = 10

function utf8Len(str) {
  return Buffer.byteLength(String(str ?? ''), 'utf8')
}

function parseTurnsIntervalsLocal(turnsStr) {
  const s = String(turnsStr ?? '').replace(/^turns?:/i, '').trim()
  if (!s) return []
  const out = []
  for (const part of s.split(',')) {
    const p = part.trim()
    if (!p) continue
    const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(p)
    if (rangeM) {
      const a = Number(rangeM[1])
      const b = Number(rangeM[2])
      if (Number.isFinite(a) && Number.isFinite(b) && a >= 1 && b >= a) {
        out.push([a, b])
      }
      continue
    }
    const singleM = /^(\d+)$/.exec(p)
    if (singleM) {
      const n = Number(singleM[1])
      if (Number.isFinite(n) && n >= 1) out.push([n, n])
    }
  }
  return out
}

function formatTurnsLabel(fromTurn, toTurn) {
  return fromTurn === toTurn ? `${fromTurn}` : `${fromTurn}..${toTurn}`
}

/**
 * Shared structured slug normalizer for Stage 2 `thread` / `cluster` / `links` / badge keys.
 * Preserves Chinese + ASCII lowercase `a-z0-9_./-`, collapses whitespace to `-`, bounds to `maxChars`.
 */
export function normalizeStructuredSlug(raw, maxChars = 48) {
  const lim = Number.isFinite(Number(maxChars)) ? Math.max(1, Math.floor(Number(maxChars))) : 48
  let s = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[\[\]<>'"`]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase())
    .replace(/[^\u4e00-\u9fff\u3400-\u4dbfa-z0-9_./-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s.length > lim) {
    s = s.slice(0, lim).replace(/-+$/g, '')
  }
  return s
}

/**
 * Parse a structured Zone 1C keyword / polarity micro-assertion:
 * strips Emoji variation selectors `[\uFE0E\uFE0F]*` and guarantees non-empty `coreTerm` & `canonicalKey`.
 */
export function parseStructuredKeyword(rawKw) {
  const raw = String(rawKw ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) {
    return { raw: '', polarity: '', coreTerm: '', note: '', canonicalKey: '', displayTerm: '' }
  }
  let polarity = ''
  let body = raw
  const polM = KEYWORD_POLARITY_PREFIX_RE.exec(raw)
  if (polM) {
    polarity = polM[1]
    body = raw.slice(polM[0].length).trim()
  }
  if (!body) {
    return { raw, polarity, coreTerm: '', note: '', canonicalKey: raw.toLowerCase(), displayTerm: polarity }
  }
  let coreTerm = body
  let note = ''
  let rawNotePart = ''
  const m = KEYWORD_CORE_NOTE_RE.exec(body)
  if (m) {
    const candCore = String(m[1] || '').trim()
    if (candCore) {
      coreTerm = candCore
      note = String(m[3] || '').trim()
      rawNotePart = String(m[2] || '')
    }
  }
  const strippedCore = coreTerm
    .replace(/^[\s`'"【\[（(《「『,.;；:：!！?？\-—–]+|[\s`'"】\]）)》」』,.;；:：!！?？\-—–]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const canonicalKey = (strippedCore || coreTerm || body).toLowerCase()
  const noteDisplay = note ? (rawNotePart || ` (${note})`) : ''
  const displayTerm = `${polarity ? `${polarity} ` : ''}${coreTerm}${noteDisplay}`.trim()
  return {
    raw,
    polarity,
    coreTerm,
    note,
    canonicalKey,
    displayTerm,
  }
}

/**
 * Shared authoritative thread lifecycle state machine (100% same-source for renderer 1B/1D & MCP resolve_threads).
 */
export function computeThreadLifecycleStates(spans) {
  const list = Array.isArray(spans) ? spans : []
  const indexed = list.map((sp, idx) => ({ sp, idx }))
  indexed.sort((a, b) => (
    ((Number(a.sp?.toTurn) || 0) - (Number(b.sp?.toTurn) || 0))
    || ((Number(a.sp?.updatedAt) || 0) - (Number(b.sp?.updatedAt) || 0))
    || ((Number(a.sp?.fromTurn) || 0) - (Number(b.sp?.fromTurn) || 0))
    || (a.idx - b.idx)
  ))

  const VALID_LIFECYCLES = new Set(['active', 'done', 'parked', 'dropped'])
  const byThread = new Map()
  for (const { sp } of indexed) {
    if (!sp || typeof sp !== 'object') continue
    const threadKey = normalizeStructuredSlug(sp.thread, 48)
    const lifecycleRaw = String(sp.lifecycle || '').trim().toLowerCase()
    const validLifecycle = VALID_LIFECYCLES.has(lifecycleRaw) ? lifecycleRaw : ''
    if (!threadKey) continue
    let entry = byThread.get(threadKey)
    if (!entry) {
      entry = {
        threadKey,
        latestSpan: sp,
        lastExplicitLifecycle: '',
        spans: [],
        latestState: null,
      }
      byThread.set(threadKey, entry)
    }
    entry.latestSpan = sp
    entry.spans.push(sp)
    if (validLifecycle) {
      entry.lastExplicitLifecycle = validLifecycle
    }
  }

  const bySpan = new Map()
  for (const { sp } of indexed) {
    if (!sp || typeof sp !== 'object') continue
    const threadKey = normalizeStructuredSlug(sp.thread, 48)
    const lifecycleRaw = String(sp.lifecycle || '').trim().toLowerCase()
    const validLifecycle = VALID_LIFECYCLES.has(lifecycleRaw) ? lifecycleRaw : ''
    if (!threadKey) {
      bySpan.set(sp, {
        span: sp,
        threadKey: '',
        isLatestInThread: false,
        supersededByThread: false,
        effectiveLifecycle: validLifecycle,
      })
      continue
    }
    const entry = byThread.get(threadKey)
    if (sp !== entry.latestSpan) {
      bySpan.set(sp, {
        span: sp,
        threadKey,
        isLatestInThread: false,
        supersededByThread: true,
        effectiveLifecycle: '',
      })
    } else {
      const effectiveLifecycle = validLifecycle
        ? validLifecycle
        : (entry.lastExplicitLifecycle === 'active' ? 'active' : '')
      const st = {
        span: sp,
        threadKey,
        isLatestInThread: true,
        supersededByThread: false,
        effectiveLifecycle,
      }
      entry.latestState = st
      bySpan.set(sp, st)
    }
  }

  return { bySpan, byThread }
}

function countSingleBackticksFrom(s, fromIdx) {
  let count = 0
  let p = fromIdx
  while (p < s.length) {
    if (s[p] !== '`') {
      p += 1
      continue
    }
    let end = p
    while (end < s.length && s[end] === '`') end += 1
    if ((end - p) === 1) count += 1
    p = end
  }
  return count
}

function containsRealTrackBoundary(inner) {
  if (!inner) return false
  if (inner.includes('【陪伴')) {
    COMPANION_MARKER_GLOBAL_RE.lastIndex = 0
    let m
    while ((m = COMPANION_MARKER_GLOBAL_RE.exec(inner)) !== null) {
      const start = m.index
      const end = start + m[0].length
      const before = inner.slice(0, start)
      // Require preceding non-whitespace prose inside the candidate span so tight paired literals like `` `【陪伴】` `` stay masked
      if (!before.trim()) continue
      if (start > 0 && end < inner.length) {
        const pair = `${inner[start - 1]}${inner[end]}`
        if (PAIRED_LITERAL_WRAPPERS.has(pair)) continue
      }
      const after = inner.slice(end)
      if (!VALID_BEFORE_MARKER_RE.test(before) && META_AFTER_MARKER_RE.test(after)) {
        continue
      }
      return true
    }
  }
  if (inner.includes('【工程】')) {
    ENG_MARKER_GLOBAL_RE.lastIndex = 0
    let em
    while ((em = ENG_MARKER_GLOBAL_RE.exec(inner)) !== null) {
      const before = inner.slice(0, em.index)
      if (before.trim() && VALID_BEFORE_MARKER_RE.test(before)) return true
    }
  }
  if (inner.includes('[修订')) {
    REVISION_HEADER_SEP_GLOBAL_RE.lastIndex = 0
    if (REVISION_HEADER_SEP_GLOBAL_RE.test(inner)) return true
  }
  return false
}

function computeBacktickCodeSpanRanges(text) {
  const s = String(text ?? '')
  const ranges = []
  let i = 0
  while (i < s.length) {
    if (s[i] !== '`') {
      i += 1
      continue
    }
    let runEnd = i
    while (runEnd < s.length && s[runEnd] === '`') runEnd += 1
    const tickLen = runEnd - i
    let scan = runEnd
    let closeEnd = -1
    while (scan < s.length) {
      if (s[scan] !== '`') {
        scan += 1
        continue
      }
      let cEnd = scan
      while (cEnd < s.length && s[cEnd] === '`') cEnd += 1
      if ((cEnd - scan) === tickLen) {
        if (tickLen === 1) {
          const inner = s.slice(runEnd, scan)
          const crossesNewlineTrack = /\r?\n\s*【(?:陪伴(?:\/互动|互动)?|工程)】/.test(inner)
          // Odd unpaired single backtick crossing a real track boundary into paired backticks (1 + even = odd total)
          const crossesOddTrack = containsRealTrackBoundary(inner) && (countSingleBackticksFrom(s, scan) % 2 === 0)
          if (crossesNewlineTrack || crossesOddTrack) {
            break
          }
        }
        closeEnd = cEnd
        break
      }
      scan = cEnd
    }
    if (closeEnd > 0) {
      ranges.push([i, closeEnd])
      i = closeEnd
    } else {
      i = runEnd
    }
  }
  return ranges
}

function isIndexInRanges(idx, ranges) {
  for (const [lo, hi] of ranges) {
    if (idx >= lo && idx < hi) return true
  }
  return false
}

/**
 * Deterministic 2-pass real companion marker finder:
 * - Pass 1: CommonMark §6.1 equal-length backtick code-span masking
 * - Pass 2: Filters backticked mentions, tightly paired quote/slash literals, and strong meta-discussion contexts
 */
export function findRealCompanionMarkerSpans(text) {
  const s = String(text ?? '')
  if (!s || !s.includes('【陪伴')) return []
  const codeRanges = computeBacktickCodeSpanRanges(s)
  const hits = []
  COMPANION_MARKER_GLOBAL_RE.lastIndex = 0
  let m
  while ((m = COMPANION_MARKER_GLOBAL_RE.exec(s)) !== null) {
    const start = m.index
    const end = start + m[0].length
    if (isIndexInRanges(start, codeRanges)) continue
    if (start > 0 && end < s.length) {
      const pair = `${s[start - 1]}${s[end]}`
      if (PAIRED_LITERAL_WRAPPERS.has(pair)) continue
    }
    if (start > 0) {
      const before = s.slice(0, start)
      const after = s.slice(end)
      if (!VALID_BEFORE_MARKER_RE.test(before) && META_AFTER_MARKER_RE.test(after)) {
        continue
      }
    }
    hits.push({ start, end, marker: m[0] })
  }
  return hits
}

/**
 * Stage 2 dual-track summary splitter:
 * - Always runs real marker detection (`findRealCompanionMarkerSpans`) so engineering track cleanly drops real companion slices
 * - Supports multi-segment `[修订 T...]` extraction while preserving non-empty revision engineering headers
 * - Flattens newlines and deduplicates explicit `span.companion` with extracted companion text
 */
export function splitDualTrackSummary(rawSummary, explicitCompanion = '') {
  const s = String(rawSummary ?? '').trim()
  const exp = typeof explicitCompanion === 'string'
    ? explicitCompanion
        .replace(/\s*\r?\n\s*/g, ' ')
        .replace(COMPANION_PREFIX_STRIP_RE, '')
        .replace(/\s{2,}/g, ' ')
        .trim()
    : ''

  const markers = findRealCompanionMarkerSpans(s)
  if (markers.length === 0) {
    return {
      engPart: s,
      companionPart: exp,
      hasCompanionMarker: false,
    }
  }

  const codeRanges = computeBacktickCodeSpanRanges(s)
  const engBoundaryStarts = []
  ENG_MARKER_GLOBAL_RE.lastIndex = 0
  let em
  while ((em = ENG_MARKER_GLOBAL_RE.exec(s)) !== null) {
    if (!isIndexInRanges(em.index, codeRanges)) engBoundaryStarts.push(em.index)
  }
  const revBoundaryStarts = []
  REVISION_HEADER_SEP_GLOBAL_RE.lastIndex = 0
  let rm
  while ((rm = REVISION_HEADER_SEP_GLOBAL_RE.exec(s)) !== null) {
    if (!isIndexInRanges(rm.index, codeRanges)) revBoundaryStarts.push(rm.index)
  }

  const slices = []
  const uniqueExtractedSegs = []
  const seenSeg = new Set()

  for (let k = 0; k < markers.length; k += 1) {
    const mk = markers[k]
    let segEnd = (k + 1 < markers.length) ? markers[k + 1].start : s.length
    for (const pos of engBoundaryStarts) {
      if (pos >= mk.end && pos < segEnd) {
        segEnd = pos
        break
      }
    }
    for (const pos of revBoundaryStarts) {
      if (pos >= mk.end && pos < segEnd) {
        segEnd = pos
        break
      }
    }
    const segText = s
      .slice(mk.end, segEnd)
      .replace(/^[：:\s]+/, '')
      .replace(/[|｜；;\s]+$/, '')
      .replace(/\s*\r?\n\s*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim()
    slices.push({ cutStart: mk.start, cutEnd: segEnd, segText })
    if (segText && !seenSeg.has(segText)) {
      seenSeg.add(segText)
      uniqueExtractedSegs.push(segText)
    }
  }

  const engChunks = []
  let cursor = 0
  for (const sl of slices) {
    const chunk = s.slice(cursor, sl.cutStart).replace(/[|｜；;，,、\s]+$/, '')
    if (chunk) engChunks.push(chunk)
    cursor = sl.cutEnd
  }
  if (cursor < s.length) {
    const tail = s.slice(cursor)
    if (tail.trim()) engChunks.push(tail)
  }

  let engPart = ''
  for (const rawChunk of engChunks) {
    const c = rawChunk.replace(/^\s+/, '')
    if (!c) continue
    if (!engPart) {
      engPart = c.replace(/^[|｜；;\s]+/, '')
    } else if (/^[；;｜|，,。！？!?]/.test(c)) {
      engPart += c
    } else {
      engPart += ` ${c}`
    }
  }
  // Remove empty-shell `[修订 T...]` headers that have zero engineering prose remaining after companion removal
  engPart = engPart
    .replace(/(?:[；;｜|\s]*\[修订\s+T[^\]]+\]\s*)+(?=$|[；;｜|\s]*\[修订\s+T)/g, '')
    .replace(/^[|｜；;\s]+/, '')
    .replace(/[|｜；;\s]+$/, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()

  const extractedCompanion = uniqueExtractedSegs.join('；')
  let companionPart = extractedCompanion
  if (exp) {
    if (!extractedCompanion) {
      companionPart = exp
    } else if (exp.includes(extractedCompanion)) {
      companionPart = exp
    } else if (extractedCompanion.includes(exp)) {
      companionPart = extractedCompanion
    } else {
      const extraSegs = uniqueExtractedSegs.filter((seg) => !exp.includes(seg))
      companionPart = extraSegs.length > 0 ? `${exp}；${extraSegs.join('；')}` : exp
    }
  }

  return {
    engPart,
    companionPart,
    hasCompanionMarker: true,
  }
}

/**
 * Extract all `[@eng:<kw>]` cross-track badges from companion text (display remains untouched).
 */
export function extractCompanionEngBadges(text) {
  const s = String(text ?? '')
  if (!s || !/@eng/i.test(s)) return []
  const out = []
  const seen = new Set()
  COMPANION_ENG_BADGE_RE.lastIndex = 0
  let m
  while ((m = COMPANION_ENG_BADGE_RE.exec(s)) !== null) {
    const badge = String(m[1] || '').replace(/\s+/g, ' ').trim()
    if (!badge) continue
    const key = badge.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(badge)
  }
  return out
}

function stripEngineeringNoiseForExtraction(rawSummary) {
  const s = splitDualTrackSummary(String(rawSummary ?? ''), '').engPart
  return s
    .replace(COMPACT_HEADER_STRIP_RE, '')
    .replace(RECALL_TAG_STRIP_RE, ' ')
    .replace(FACET_TAIL_STRIP_RE, '')
    .replace(RELAY_PIPELINE_ID_RE, ' ')
    .replace(RELAY_DISPATCH_LABEL_RE, ' ')
    .replace(LONG_HEX_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function isNoisyLexiconToken(rawToken) {
  const t = String(rawToken ?? '').trim()
  if (!t || t.length < 2) return true
  const stripped = t.replace(/^[`'"【\[（(]+|[`'"】\]）),.;；:：!！?？]+$/g, '').trim()
  if (!stripped || stripped.length < 2) return true
  const lower = stripped.toLowerCase()
  if (NOISY_GENERIC_WORDS.has(lower)) return true
  if (/^\d+(?:\.\d+)?$/.test(stripped)) return true
  if (/^[0-9a-f]{8,}$/i.test(stripped)) return true
  if (UUID_TOKEN_RE.test(stripped)) return true
  if (/^p-mx[a-z0-9-]+$/i.test(stripped)) return true
  if (/^relay-dispatch-\d+$/i.test(stripped)) return true
  if (/^(?:conv|session|handoff|span)-[a-z0-9_-]{6,}$/i.test(stripped)) return true
  if (/^https?:\/\//i.test(stripped)) return true
  if (/^@[a-z]+:S\d+-\d+/i.test(stripped)) return true
  // Check bare basename against noisy filename blacklist
  const slashNorm = lower.replace(/\\/g, '/')
  const base = slashNorm.includes('/') ? slashNorm.slice(slashNorm.lastIndexOf('/') + 1) : slashNorm
  const baseNoLine = base.replace(/:\d+(?:-\d+)?$/, '')
  if (NOISY_BASENAME_BLACKLIST.has(baseNoLine)) return true
  if (/^[a-z]:\//i.test(slashNorm)) return true
  // Pure punctuation or symbols
  if (/^[\s\p{P}\p{S}]+$/u.test(stripped)) return true
  return false
}

function cleanCandidatePhrase(raw) {
  return String(raw ?? '')
    .replace(/^[`'"\s\-•*·—–:;；，,。]+/, '')
    .replace(/[`'"\s\-•*·—–:;；，,。]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Extract 2~3 high-semantics engineering phrases from a Stage 1 legacy span (or pass through
 * structured Stage 2 `span.keywords` verbatim).
 */
export function extractEngineeringKeywords(span) {
  if (!span || typeof span !== 'object') return { keywords: [], fromStructured: false }

  // Stage 2 forward pass-through: render model-authored structured keywords with polarity & canonicalKey dedup
  if (Array.isArray(span.keywords) && span.keywords.length > 0) {
    const out = []
    const idxByKey = new Map()
    for (const raw of span.keywords) {
      const parsed = parseStructuredKeyword(raw)
      if (!parsed.displayTerm) continue
      const key = parsed.canonicalKey || parsed.displayTerm.toLowerCase()
      const prevIdx = idxByKey.get(key)
      if (prevIdx === undefined) {
        idxByKey.set(key, out.length)
        out.push(parsed.displayTerm)
      } else {
        const prevParsed = parseStructuredKeyword(out[prevIdx])
        // Protect polarized term from being downgraded by a bare duplicate in same span
        if (!prevParsed.polarity || parsed.polarity) {
          out[prevIdx] = parsed.displayTerm
        }
      }
    }
    if (out.length > 0) return { keywords: out, fromStructured: true }
  }

  const rawSummary = String(span.summary ?? '')
  const engText = stripEngineeringNoiseForExtraction(rawSummary)
  const out = []
  const seen = new Set()

  const tryPush = (cand, maxCount = 3) => {
    if (out.length >= maxCount) return false
    const cleaned = cleanCandidatePhrase(cand)
    if (!cleaned || cleaned.length > 36) return false
    if (isNoisyLexiconToken(cleaned)) return false
    const norm = cleaned.toLowerCase()
    if (seen.has(norm)) return false
    seen.add(norm)
    out.push(cleaned)
    return true
  }

  // Priority 1: Inline `[kw: ...]` tags already embedded in summary
  INLINE_KW_TAG_RE.lastIndex = 0
  let kwM
  while ((kwM = INLINE_KW_TAG_RE.exec(engText)) !== null) {
    const parts = kwM[1].split(/[,，;；|｜/]+/)
    for (const p of parts) {
      tryPush(p, 5)
    }
  }
  if (out.length > 0) {
    return { keywords: out.slice(0, 4), fromStructured: false }
  }

  // Priority 2: Extract at most 3 high-semantics phrases from legacy prose
  if (engText) {
    // 2a. Bracketed domain/milestone titles `【...】` (excluding generic `【工程】`)
    for (const m of engText.matchAll(/【([^】]{2,22})】/g)) {
      const inner = cleanCandidatePhrase(m[1])
      if (!inner || /^(?:工程|陪伴|陪伴\/互动|陪伴互动|背景|结论|状态)$/.test(inner)) continue
      tryPush(inner, 3)
    }

    // 2b. High-semantics structured identifiers: Stage/SPEC/T-DT/vX.Y/CamelCase/kebab-case modules
    const semanticPattern = /\b(?:Stage\s*\d+(?:\.\d+)?|SPEC-[A-Z0-9-]+|T-[A-Z0-9-]+|DSH_[A-Z0-9_]+|COMPACT_[A-Z0-9_]+|Water-Filling|1-to-N|Dual-Track|parserCaps|shield-mode|context-compact|handoff-builder|dual-track-renderer|lexicon-index|relay-dispatch|local-kb|domain-guard|telemetry-bridge|dsh-[a-z0-9-]+|[a-z]{3,}-[a-z0-9-]{2,})\b/gi
    for (const m of engText.matchAll(semanticPattern)) {
      const tok = cleanCandidatePhrase(m[0])
      if (tok && !/\.(?:js|mjs|cjs|ts|json|md)$/i.test(tok)) {
        tryPush(tok, 3)
      }
    }

    // 2c. Meaningful Chinese core topic phrases from leading clause heads / colon subjects
    if (out.length < 3) {
      const cleanedNoTags = engText
        .replace(/【(?:工程|陪伴(?:\/互动|互动)?)】\s*/g, '')
        .replace(/[「『《]([^」』》]{2,18})[」』》]/g, (_, inner) => {
          tryPush(inner, 3)
          return inner
        })
      const clauses = cleanedNoTags.split(/[；;。！!\n|｜]+/)
      for (const clause of clauses) {
        if (out.length >= 3) break
        const c = clause.trim()
        if (!c) continue
        // Extract subject before colon / em-dash if short and semantic
        const headM = /^([^：:—–]{2,18})(?:[：:]|—|–)/.exec(c)
        if (headM) {
          const head = cleanCandidatePhrase(headM[1])
            .replace(/^(?:完成|已?修复|已?实现|已?改造|已?新增|已?验证|关于|针对|推进|排查)\s*/, '')
            .trim()
          if (head.length >= 2 && head.length <= 18 && /[\u4e00-\u9fa5A-Za-z]{2}/.test(head)) {
            tryPush(head, 3)
            continue
          }
        }
        // Extract concise Chinese+English semantic noun phrase (4..16 chars)
        const phraseM = /([\u4e00-\u9fa5A-Za-z0-9_-]{3,16})/.exec(
          c.replace(/^(?:已|已完成|完成|修复了?|新增了?|改造了?|更新了?|验证了?|排查了?|将|把|对|在)\s*/, ''),
        )
        if (phraseM) {
          tryPush(phraseM[1], 3)
        }
      }
    }
  }

  // Fallback: secondary topics if extraction yielded nothing
  if (out.length === 0 && Array.isArray(span.topics)) {
    for (const tp of span.topics) {
      tryPush(tp, 3)
    }
  }

  return { keywords: out.slice(0, 3), fromStructured: false }
}

function normalizeClusterName(span) {
  const c = typeof span?.cluster === 'string' ? normalizeStructuredSlug(span.cluster, 48) : ''
  if (c) return c
  if (Array.isArray(span?.topics)) {
    for (const tp of span.topics) {
      const t = normalizeStructuredSlug(tp, 48)
      if (t) return t
    }
  }
  const th = typeof span?.thread === 'string' ? normalizeStructuredSlug(span.thread, 48) : ''
  if (th) return th
  return 'general'
}

function normalizeSpansForLexicon(rawSpans) {
  return (Array.isArray(rawSpans) ? rawSpans : [])
    .filter((ms) => {
      if (!ms || typeof ms !== 'object') return false
      const f = Number(ms.fromTurn)
      const t = Number(ms.toTurn)
      return Number.isFinite(f) && Number.isFinite(t) && f >= 1 && t >= f && String(ms.summary || '').trim() !== ''
    })
    .map((ms) => {
      const fromTurn = Math.floor(Number(ms.fromTurn))
      const toTurn = Math.floor(Number(ms.toTurn))
      const topics = Array.isArray(ms.topics)
        ? [...new Set(ms.topics.map((x) => String(x ?? '').trim()).filter(Boolean))]
        : []
      const cluster = normalizeClusterName(ms)
      const extracted = extractEngineeringKeywords(ms)
      const links = Array.isArray(ms.links)
        ? [...new Set(ms.links.map((x) => normalizeStructuredSlug(x, 48)).filter((x) => x && x !== cluster))]
        : []
      return {
        fromTurn,
        toTurn,
        turns: formatTurnsLabel(fromTurn, toTurn),
        topics,
        cluster,
        links,
        keywords: extracted.keywords,
        fromStructured: extracted.fromStructured,
        summary: String(ms.summary).trim(),
        companion: typeof ms.companion === 'string' ? ms.companion.trim() : '',
        updatedAt: Number(ms.updatedAt) || 0,
        recallableTokens: Number(ms.recallableTokens) || 0,
        approxTokensTag: typeof ms.approxTokensTag === 'string' ? ms.approxTokensTag : '',
        lifecycle: typeof ms.lifecycle === 'string' ? ms.lifecycle : '',
        thread: typeof ms.thread === 'string' ? ms.thread : '',
      }
    })
    .sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn) || (a.updatedAt - b.updatedAt) || a.cluster.localeCompare(b.cluster))
}

function recordPolarityEvolution(termObj, nextPol, nextNote, nextTurn, nextTurns) {
  const prevPol = termObj.polarity || ''
  const normPrevNote = String(termObj.note || '').replace(/\s+/g, ' ').trim()
  const normNextNote = String(nextNote || '').replace(/\s+/g, ' ').trim()
  const prevNoteKey = normPrevNote.toLowerCase()
  const nextNoteKey = normNextNote.toLowerCase()

  const polarityChanged = Boolean(prevPol && nextPol && prevPol !== nextPol)
  const noteEvolved = !polarityChanged
    && prevPol === nextPol
    && Boolean(normNextNote)
    && prevNoteKey !== nextNoteKey
    && Boolean(prevPol || normPrevNote)

  if (!polarityChanged && !noteEvolved) return

  if (!Array.isArray(termObj.polarityHistory)) termObj.polarityHistory = []
  const entry = {
    from: prevPol,
    to: nextPol,
    ...(normPrevNote ? { fromNote: normPrevNote } : {}),
    ...(normNextNote ? { toNote: normNextNote } : {}),
    turn: nextTurn,
    turns: nextTurns,
  }
  const last = termObj.polarityHistory[termObj.polarityHistory.length - 1]
  const isDupLast = Boolean(
    last
    && (last.from || '') === entry.from
    && (last.to || '') === entry.to
    && String(last.fromNote || '').toLowerCase() === prevNoteKey
    && String(last.toNote || '').toLowerCase() === nextNoteKey,
  )
  if (isDupLast) {
    last.turn = nextTurn
    last.turns = nextTurns
  } else {
    termObj.polarityHistory.push(entry)
    if (termObj.polarityHistory.length > MAX_POLARITY_HISTORY_STEPS) {
      termObj.polarityHistory = termObj.polarityHistory.slice(-MAX_POLARITY_HISTORY_STEPS)
    }
  }
}

function formatPolarityHistoryChain(hist) {
  if (!Array.isArray(hist) || hist.length === 0) return ''
  const hasNoteEvo = hist.some((h) => h && (h.from || '') === (h.to || '') && (h.fromNote || h.toNote))
  if (!hasNoteEvo) {
    return [hist[0].from, ...hist.map((h) => h.to)].filter(Boolean).join('→')
  }
  const fmtNode = (pol, note, showNote) => {
    const p = String(pol || '').trim()
    const n = showNote && note ? String(note).trim() : ''
    if (p && n) return `${p}(${n})`
    if (p) return p
    return n
  }
  const nodes = []
  const first = hist[0]
  const firstNode = fmtNode(first.from, first.fromNote, (first.from || '') === (first.to || ''))
  if (firstNode) nodes.push(firstNode)
  for (let i = 0; i < hist.length; i += 1) {
    const step = hist[i]
    const nextStep = hist[i + 1]
    const showNote = ((step.from || '') === (step.to || ''))
      || Boolean(nextStep && (nextStep.from || '') === (nextStep.to || ''))
    const node = fmtNode(step.to, step.toNote, showNote)
    if (node) nodes.push(node)
  }
  return nodes.join('→')
}

function extractRecallStatsSource(recallStats) {
  if (!recallStats || typeof recallStats !== 'object') return null
  if (recallStats instanceof Map) return recallStats.size > 0 ? recallStats : null
  if (recallStats.entries instanceof Map) return recallStats.entries.size > 0 ? recallStats.entries : null
  if (recallStats.entries && typeof recallStats.entries === 'object' && !Array.isArray(recallStats.entries)) {
    return Object.keys(recallStats.entries).length > 0 ? recallStats.entries : null
  }
  return Object.keys(recallStats).length > 0 ? recallStats : null
}

function getTermRecallCount(statsSrc, clusterName, canonicalKey) {
  if (!statsSrc || !clusterName || !canonicalKey) return 0
  const key = `${clusterName}|${canonicalKey}`
  const raw = statsSrc instanceof Map
    ? statsSrc.get(key)
    : (Object.prototype.hasOwnProperty.call(statsSrc, key) ? statsSrc[key] : undefined)
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  if (raw && typeof raw === 'object') {
    const c = Number(raw.count)
    return Number.isFinite(c) && c > 0 ? Math.floor(c) : 0
  }
  return 0
}

function compareBaseClusterTerms(a, b) {
  return (
    (Number(Boolean(b.polarity)) - Number(Boolean(a.polarity)))
    || (b.latestTurn - a.latestTurn)
    || (b.count - a.count)
    || String(a.canonicalKey || a.term).localeCompare(String(b.canonicalKey || b.term))
    || a.term.localeCompare(b.term)
  )
}

function sortClusterTermsWithRecallStats(clusterName, terms, statsSrc) {
  if (!Array.isArray(terms) || terms.length <= 1) return Array.isArray(terms) ? [...terms] : []
  let minTurn = Infinity
  let maxTurn = -Infinity
  for (const item of terms) {
    const t = Number(item?.latestTurn) || 0
    if (t < minTurn) minTurn = t
    if (t > maxTurn) maxTurn = t
  }
  const turnSpan = Math.max(1, maxTurn - minTurn)
  const hasRange = maxTurn > minTurn
  return terms
    .map((item) => {
      const cKey = item.canonicalKey || parseStructuredKeyword(item.term).canonicalKey
      const rc = getTermRecallCount(statsSrc, clusterName, cKey)
      const tTurn = Number(item?.latestTurn) || 0
      const recencyNorm = hasRange ? ((tTurn - minTurn) / turnSpan) : 0
      const heat = recencyNorm + (rc > 0 ? LEXICON_RECALL_HEAT_ALPHA * Math.log(1 + rc) : 0)
      return { item, hasPol: Number(Boolean(item.polarity)), rc, heat }
    })
    .sort((a, b) => {
      if (b.hasPol !== a.hasPol) return b.hasPol - a.hasPol
      if (a.rc === 0 && b.rc === 0) return compareBaseClusterTerms(a.item, b.item)
      if (Math.abs(b.heat - a.heat) > 1e-12) return b.heat - a.heat
      return compareBaseClusterTerms(a.item, b.item)
    })
    .map((x) => x.item)
}

function buildClusterWallLine(prefix, orderedTerms) {
  const wallTerms = []
  let lineSoFar = prefix
  for (const item of orderedTerms) {
    if (wallTerms.length >= MAX_WALL_TERMS_PER_CLUSTER) break
    const sep = wallTerms.length === 0 ? ': ' : ' · '
    const cand = `${lineSoFar}${sep}${item.term}`
    if (wallTerms.length > 0 && utf8Len(cand) > MAX_WALL_LINE_BYTES) break
    wallTerms.push(item.term)
    lineSoFar = cand
  }
  const hiddenInCluster = Math.max(0, orderedTerms.length - wallTerms.length)
  const wallLine = hiddenInCluster > 0 ? `${lineSoFar} (+${hiddenInCluster}词)` : lineSoFar
  return {
    wallTerms,
    wallLine,
    wallLineBytes: utf8Len(wallLine),
    wallLineChars: wallLine.length,
  }
}

/**
 * Build deterministic pure-memory engineering lexicon index from authoritative `mainSpans`.
 * Shared 100% same-source by both `1C` wall renderer and `@kw:<term>` recall.
 * Optional `polarityAuthoritySpans` refreshes same-cluster polarity/micro-assertions only (zero cross-cluster bleed).
 */
export function buildEngineeringLexiconIndex({ mainSpans = [], polarityAuthoritySpans = null } = {}) {
  const validSpans = normalizeSpansForLexicon(mainSpans)

  const clusterMap = new Map()
  // Track secondary topic -> Set of clusters for deterministic co-occurrence `↔` links
  const topicToClusters = new Map()
  const companionBadges = []

  for (const sp of validSpans) {
    let cl = clusterMap.get(sp.cluster)
    if (!cl) {
      cl = {
        cluster: sp.cluster,
        minTurn: sp.fromTurn,
        maxTurn: sp.toTurn,
        latestTurn: sp.toTurn,
        spans: [],
        termMap: new Map(),
        explicitLinks: new Map(),
        cooccurLinks: new Map(),
      }
      clusterMap.set(sp.cluster, cl)
    }
    if (sp.fromTurn < cl.minTurn) cl.minTurn = sp.fromTurn
    if (sp.toTurn > cl.maxTurn) {
      cl.maxTurn = sp.toTurn
      cl.latestTurn = sp.toTurn
    }
    cl.spans.push(sp)

    for (const kw of sp.keywords) {
      const parsed = parseStructuredKeyword(kw)
      if (!parsed.displayTerm) continue
      const key = parsed.canonicalKey || parsed.displayTerm.toLowerCase()
      const existing = cl.termMap.get(key)
      if (!existing) {
        cl.termMap.set(key, {
          term: parsed.displayTerm,
          canonicalKey: key,
          coreTerm: parsed.coreTerm || parsed.displayTerm,
          polarity: parsed.polarity,
          note: parsed.note,
          polarityHistory: [],
          latestTurn: sp.toTurn,
          minTurn: sp.fromTurn,
          updatedAt: sp.updatedAt,
          count: 1,
          fromStructured: sp.fromStructured,
          turns: sp.turns,
        })
      } else {
        existing.count += 1
        if (sp.fromTurn < existing.minTurn) existing.minTurn = sp.fromTurn
        const isNewer = sp.toTurn > existing.latestTurn || (sp.toTurn === existing.latestTurn && sp.updatedAt >= existing.updatedAt)
        if (isNewer) {
          existing.latestTurn = sp.toTurn
          existing.turns = sp.turns
          existing.updatedAt = sp.updatedAt
          const canOverwrite = (sp.fromStructured === true || Boolean(parsed.polarity) || !existing.fromStructured)
            && (!existing.polarity || Boolean(parsed.polarity))
          if (canOverwrite) {
            recordPolarityEvolution(existing, parsed.polarity, parsed.note, sp.toTurn, sp.turns)
            existing.term = parsed.displayTerm
            existing.coreTerm = parsed.coreTerm || parsed.displayTerm
            existing.polarity = parsed.polarity
            existing.note = parsed.note
            if (sp.fromStructured) existing.fromStructured = true
          }
        }
      }
    }

    for (const lnk of sp.links) {
      cl.explicitLinks.set(lnk, (cl.explicitLinks.get(lnk) || 0) + 1)
    }

    for (const tp of sp.topics) {
      const normTp = normalizeStructuredSlug(tp, 48)
      if (!normTp) continue
      let set = topicToClusters.get(normTp)
      if (!set) {
        set = new Set()
        topicToClusters.set(normTp, set)
      }
      set.add(sp.cluster)
      if (normTp !== sp.cluster) {
        cl.cooccurLinks.set(normTp, (cl.cooccurLinks.get(normTp) || 0) + 1)
      }
    }

    // Pure-memory `[@eng:<kw>]` companion badge inverted index (0 shield bytes, 0 disk files)
    const split = splitDualTrackSummary(sp.summary, sp.companion || '')
    if (split.companionPart) {
      const badges = extractCompanionEngBadges(split.companionPart)
      if (badges.length > 0) {
        const excerpt = split.companionPart.length > 160
          ? `${split.companionPart.slice(0, 159).trimEnd()}…`
          : split.companionPart
        for (const badge of badges) {
          const badgeKey = normalizeStructuredSlug(badge, 64)
          const parsedBadge = parseStructuredKeyword(badge)
          companionBadges.push({
            badge,
            badgeKey,
            canonicalKey: parsedBadge.canonicalKey || badgeKey || badge.toLowerCase(),
            turns: sp.turns,
            fromTurn: sp.fromTurn,
            toTurn: sp.toTurn,
            excerpt,
            span: sp,
          })
        }
      }
    }
  }

  // Strictly same-cluster polarity authority sync (e.g. 1B newer spans updating 1C polarity without cross-cluster merge)
  if (Array.isArray(polarityAuthoritySpans) && polarityAuthoritySpans.length > 0) {
    const authSpans = normalizeSpansForLexicon(polarityAuthoritySpans)
    const authorityByClusterKey = new Map()
    for (const sp of authSpans) {
      for (const kw of sp.keywords) {
        const parsed = parseStructuredKeyword(kw)
        if (!parsed.displayTerm) continue
        if (sp.fromStructured !== true && !parsed.polarity) continue
        const cKey = parsed.canonicalKey || parsed.displayTerm.toLowerCase()
        const mapKey = `${sp.cluster}|${cKey}`
        const prev = authorityByClusterKey.get(mapKey)
        if (!prev) {
          authorityByClusterKey.set(mapKey, {
            term: parsed.displayTerm,
            coreTerm: parsed.coreTerm || parsed.displayTerm,
            polarity: parsed.polarity,
            note: parsed.note,
            latestTurn: sp.toTurn,
            updatedAt: sp.updatedAt,
            turns: sp.turns,
          })
        } else if (sp.toTurn > prev.latestTurn || (sp.toTurn === prev.latestTurn && sp.updatedAt >= prev.updatedAt)) {
          if (!prev.polarity || Boolean(parsed.polarity)) {
            authorityByClusterKey.set(mapKey, {
              term: parsed.displayTerm,
              coreTerm: parsed.coreTerm || parsed.displayTerm,
              polarity: parsed.polarity,
              note: parsed.note,
              latestTurn: sp.toTurn,
              updatedAt: sp.updatedAt,
              turns: sp.turns,
            })
          }
        }
      }
    }

    for (const cl of clusterMap.values()) {
      for (const [cKey, termObj] of cl.termMap.entries()) {
        const auth = authorityByClusterKey.get(`${cl.cluster}|${cKey}`)
        if (!auth) continue
        const isNewer = auth.latestTurn > termObj.latestTurn || (auth.latestTurn === termObj.latestTurn && auth.updatedAt >= termObj.updatedAt)
        if (isNewer && (!termObj.polarity || Boolean(auth.polarity))) {
          recordPolarityEvolution(termObj, auth.polarity, auth.note, auth.latestTurn, auth.turns)
          termObj.term = auth.term
          termObj.coreTerm = auth.coreTerm
          termObj.polarity = auth.polarity
          termObj.note = auth.note
          termObj.fromStructured = true
        }
      }
    }
  }

  // Enrich co-occurrence links across clusters sharing secondary topics
  for (const [tp, clSet] of topicToClusters.entries()) {
    if (clSet.size < 2) continue
    const arr = [...clSet].sort()
    for (const a of arr) {
      const clA = clusterMap.get(a)
      if (!clA) continue
      for (const b of arr) {
        if (a === b) continue
        clA.cooccurLinks.set(b, (clA.cooccurLinks.get(b) || 0) + 2)
      }
    }
    void tp
  }

  const clusters = []
  for (const cl of clusterMap.values()) {
    // Polarity micro-assertions (✅/❌/📌) ALWAYS precede bare terms within a cluster
    const allTerms = [...cl.termMap.values()].sort(compareBaseClusterTerms)

    // Pick at most 2 related clusters (explicit links prioritized, then co-occurrence, prefer existing clusters)
    const candidateRelated = new Set([...cl.explicitLinks.keys(), ...cl.cooccurLinks.keys()])
    candidateRelated.delete(cl.cluster)
    const relatedClusters = [...candidateRelated]
      .map((name) => ({
        name,
        explicit: cl.explicitLinks.get(name) || 0,
        cooccur: cl.cooccurLinks.get(name) || 0,
        existsAsCluster: clusterMap.has(name) ? 1 : 0,
      }))
      .sort((a, b) => (
        (b.explicit - a.explicit)
        || (b.existsAsCluster - a.existsAsCluster)
        || (b.cooccur - a.cooccur)
        || a.name.localeCompare(b.name)
      ))
      .slice(0, 2)
      .map((x) => x.name)

    const turnsRange = cl.minTurn === cl.maxTurn ? `T${cl.minTurn}` : `T${cl.minTurn}..T${cl.maxTurn}`
    const relatedPart = relatedClusters.length > 0 ? ` ↔ ${relatedClusters.join(',')}` : ''
    const prefix = `- **${cl.cluster}** [${turnsRange} ★T${cl.latestTurn}]${relatedPart}`

    // Build bounded deterministic wall line while keeping 100% of terms in `allTerms`
    const builtWall = buildClusterWallLine(prefix, allTerms)

    clusters.push({
      cluster: cl.cluster,
      minTurn: cl.minTurn,
      maxTurn: cl.maxTurn,
      latestTurn: cl.latestTurn,
      turnsRange,
      spanCount: cl.spans.length,
      spans: cl.spans,
      allTerms,
      wallTerms: builtWall.wallTerms,
      relatedClusters,
      wallLine: builtWall.wallLine,
      wallLineBytes: builtWall.wallLineBytes,
      wallLineChars: builtWall.wallLineChars,
    })
  }

  // Deterministic recency-first order: newest `latestTurn` first, then cluster name asc
  clusters.sort((a, b) => (b.latestTurn - a.latestTurn) || (b.minTurn - a.minTurn) || a.cluster.localeCompare(b.cluster))

  const totalTermCount = clusters.reduce((acc, c) => acc + Math.max(1, c.allTerms.length), 0)
  return {
    clusters,
    spans: validSpans,
    companionBadges,
    totalTermCount,
    clusterByName: new Map(clusters.map((c) => [c.cluster, c])),
  }
}

/**
 * Render `1C` engineering keyword lexicon wall with soft-cap overflow to pure-memory cold lexicon.
 * Newest clusters (`latestTurn` desc) always stay on the wall; only oldest cold clusters overflow.
 */
export function renderLexiconWall(indexOrSpans, opts = {}) {
  const index = (indexOrSpans && typeof indexOrSpans === 'object' && Array.isArray(indexOrSpans.clusters))
    ? indexOrSpans
    : buildEngineeringLexiconIndex({ mainSpans: Array.isArray(indexOrSpans) ? indexOrSpans : [] })

  const rawClusters = index.clusters || []
  if (rawClusters.length === 0) {
    return {
      text: '',
      wallClusters: [],
      coldClusters: [],
      coldTermCount: 0,
      totalTermCount: 0,
      bytes: 0,
      chars: 0,
      pointerOnly: false,
    }
  }

  // Pure optional Ebbinghaus recallStats re-ranking on shallow cluster copies (NEVER mutates cached index!)
  const statsSrc = extractRecallStatsSource(opts.recallStats)
  const clusters = !statsSrc
    ? rawClusters
    : rawClusters.map((cl) => {
        if (!Array.isArray(cl.allTerms) || cl.allTerms.length <= 1) return cl
        let anyRecalled = false
        for (const t of cl.allTerms) {
          const cKey = t.canonicalKey || parseStructuredKeyword(t.term).canonicalKey
          if (getTermRecallCount(statsSrc, cl.cluster, cKey) > 0) {
            anyRecalled = true
            break
          }
        }
        if (!anyRecalled) return cl
        const sortedTerms = sortClusterTermsWithRecallStats(cl.cluster, cl.allTerms, statsSrc)
        const relatedPart = Array.isArray(cl.relatedClusters) && cl.relatedClusters.length > 0
          ? ` ↔ ${cl.relatedClusters.join(',')}`
          : ''
        const prefix = `- **${cl.cluster}** [${cl.turnsRange} ★T${cl.latestTurn}]${relatedPart}`
        const rebuilt = buildClusterWallLine(prefix, sortedTerms)
        return {
          ...cl,
          allTerms: sortedTerms,
          wallTerms: rebuilt.wallTerms,
          wallLine: rebuilt.wallLine,
          wallLineBytes: rebuilt.wallLineBytes,
          wallLineChars: rebuilt.wallLineChars,
        }
      })

  const maxBytes = Number.isFinite(Number(opts.maxBytes)) ? Math.max(0, Math.floor(Number(opts.maxBytes))) : DEFAULT_LEXICON_WALL_MAX_BYTES
  const maxChars = Number.isFinite(Number(opts.maxChars)) ? Math.max(0, Math.floor(Number(opts.maxChars))) : DEFAULT_LEXICON_WALL_MAX_CHARS
  const softTargetBytes = Number.isFinite(Number(opts.softTargetBytes))
    ? Math.max(0, Math.min(maxBytes, Math.floor(Number(opts.softTargetBytes))))
    : Math.min(maxBytes, DEFAULT_LEXICON_SOFT_TARGET_BYTES)
  const pointerOnly = opts.pointerOnly === true

  const makeColdHintLine = (coldCount) => (
    `[冷词库另涵 ${coldCount} 条远古词条，可用 context_recall({ target: "@kw:<词>" }) 或 "@search" 无损检索]`
  )

  const totalTermCount = index.totalTermCount || clusters.reduce((s, c) => s + Math.max(1, c.allTerms.length), 0)

  if (pointerOnly || maxBytes <= 0 || maxChars <= 0) {
    const hint = makeColdHintLine(totalTermCount)
    return {
      text: hint,
      wallClusters: [],
      coldClusters: [...clusters],
      coldTermCount: totalTermCount,
      totalTermCount,
      bytes: utf8Len(hint),
      chars: hint.length,
      pointerOnly: true,
    }
  }

  // Fast check: if all clusters fit within `(maxBytes, maxChars)`, emit ALL without overflowing
  const fullText = clusters.map((c) => c.wallLine).join('\n')
  const fullB = utf8Len(fullText)
  const fullC = fullText.length
  if (fullB <= maxBytes && fullC <= maxChars) {
    return {
      text: fullText,
      wallClusters: [...clusters],
      coldClusters: [],
      coldTermCount: 0,
      totalTermCount,
      bytes: fullB,
      chars: fullC,
      pointerOnly: false,
    }
  }

  // Overflow path: keep newest clusters (`clusters` is already sorted by `latestTurn` desc)
  // targeting `softTargetBytes` (while strictly <= `maxBytes` & `maxChars`) plus 1-line cold hint.
  const targetB = Math.min(softTargetBytes > 0 ? softTargetBytes : maxBytes, maxBytes)
  const sampleHint = makeColdHintLine(totalTermCount)
  const hintReserveB = utf8Len(sampleHint) + 1
  const hintReserveC = sampleHint.length + 1
  const wallAvailB = Math.max(0, targetB - hintReserveB)
  const wallAvailC = Math.max(0, maxChars - hintReserveC)

  const wallClusters = []
  const coldClusters = []
  let usedB = 0
  let usedC = 0

  for (const cl of clusters) {
    const addB = (wallClusters.length > 0 ? 1 : 0) + cl.wallLineBytes
    const addC = (wallClusters.length > 0 ? 1 : 0) + cl.wallLineChars
    if (usedB + addB <= wallAvailB && usedC + addC <= wallAvailC) {
      wallClusters.push(cl)
      usedB += addB
      usedC += addC
    } else {
      coldClusters.push(cl)
    }
  }

  // If softTarget left 0 clusters on wall but maxBytes can still hold the newest cluster, try maxBytes once
  if (wallClusters.length === 0 && maxBytes > targetB) {
    const first = clusters[0]
    const hardHint = makeColdHintLine(Math.max(1, totalTermCount - Math.max(1, first.allTerms.length)))
    const cand = `${first.wallLine}\n${hardHint}`
    if (utf8Len(cand) <= maxBytes && cand.length <= maxChars) {
      wallClusters.push(first)
      coldClusters.length = 0
      for (let i = 1; i < clusters.length; i++) coldClusters.push(clusters[i])
    }
  }

  if (wallClusters.length === 0) {
    const hint = makeColdHintLine(totalTermCount)
    return {
      text: hint,
      wallClusters: [],
      coldClusters: [...clusters],
      coldTermCount: totalTermCount,
      totalTermCount,
      bytes: utf8Len(hint),
      chars: hint.length,
      pointerOnly: true,
    }
  }

  const coldTermCount = coldClusters.reduce((s, c) => s + Math.max(1, c.allTerms.length), 0)
  const hintLine = coldTermCount > 0 ? makeColdHintLine(coldTermCount) : ''
  const lines = wallClusters.map((c) => c.wallLine)
  if (hintLine) lines.push(hintLine)
  const text = lines.join('\n')

  return {
    text,
    wallClusters,
    coldClusters,
    coldTermCount,
    totalTermCount,
    bytes: utf8Len(text),
    chars: text.length,
    pointerOnly: false,
  }
}

function splitQueryTerms(rawQuery) {
  const q = String(rawQuery ?? '').trim()
  if (!q) return { fullLower: '', tokens: [] }
  const fullLower = q.toLowerCase()
  const parts = q
    .split(/[\s,，;；|｜+]+/)
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0)
  const tokens = [...new Set(parts.length > 0 ? parts : [fullLower])]
  return { fullLower, tokens }
}

/**
 * Pure-memory `@kw:<term>` retrieval against full lexicon index (wall + cold, 100% same-source as `1C`).
 */
export function queryLexiconByKeyword(indexOrSpans, rawQuery, opts = {}) {
  const index = (indexOrSpans && typeof indexOrSpans === 'object' && Array.isArray(indexOrSpans.clusters))
    ? indexOrSpans
    : buildEngineeringLexiconIndex({ mainSpans: Array.isArray(indexOrSpans) ? indexOrSpans : [] })

  const query = String(rawQuery ?? '').trim()
  const unwrappedQuery = query
    .replace(/^\[\s*@eng\s*:\s*([^\]]+)\s*\]$/i, '$1')
    .replace(KEYWORD_POLARITY_PREFIX_RE, '')
    .trim()
  const queryCanonicalKey = parseStructuredKeyword(unwrappedQuery).canonicalKey
  const querySlug = normalizeStructuredSlug(unwrappedQuery, 64)
  const { fullLower, tokens } = splitQueryTerms(unwrappedQuery)
  const maxClusters = Number.isFinite(Number(opts.maxClusters)) ? Math.max(1, Math.floor(Number(opts.maxClusters))) : 8
  const maxSpans = Number.isFinite(Number(opts.maxSpans)) ? Math.max(1, Math.floor(Number(opts.maxSpans))) : 12
  const wallClusterNames = opts.wallClusterNames instanceof Set ? opts.wallClusterNames : null

  if (!fullLower || (index.clusters.length === 0 && (!Array.isArray(index.companionBadges) || index.companionBadges.length === 0))) {
    return {
      query,
      matched: false,
      matchedClusters: [],
      relatedClusters: [],
      matchedCompanionLinks: [],
      matchedSpans: [],
      totalClustersScanned: index.clusters.length,
      totalSpansScanned: index.spans.length,
    }
  }

  const scoredClusters = []
  const spanScoreMap = new Map()

  const addSpanScore = (sp, delta) => {
    const key = `${sp.fromTurn}..${sp.toTurn}`
    const prev = spanScoreMap.get(key)
    if (!prev) {
      spanScoreMap.set(key, { sp, score: delta })
    } else {
      prev.score += delta
    }
  }

  for (const cl of index.clusters) {
    let clusterScore = 0
    const matchedTerms = []
    const matchedTermDisplay = []
    const seenMatchedTerm = new Set()
    const clusterLower = cl.cluster.toLowerCase()

    if (clusterLower === fullLower || (querySlug && clusterLower === querySlug)) {
      clusterScore += 100
    } else if (clusterLower.includes(fullLower) || (fullLower.length >= 2 && fullLower.includes(clusterLower))) {
      clusterScore += 60
    } else {
      let tokHits = 0
      for (const tok of tokens) {
        if (clusterLower.includes(tok)) tokHits += 1
      }
      if (tokHits > 0) clusterScore += tokHits * 25
    }

    for (const termObj of cl.allTerms) {
      const tLower = termObj.term.toLowerCase()
      const tCanon = termObj.canonicalKey || parseStructuredKeyword(termObj.term).canonicalKey
      const noteLower = String(termObj.note || '').toLowerCase()
      let tScore = 0
      if ((queryCanonicalKey && tCanon === queryCanonicalKey) || tLower === fullLower) {
        tScore = 90
      } else if (tLower.includes(fullLower) || (tCanon && tCanon.includes(fullLower)) || (noteLower && noteLower.includes(fullLower))) {
        tScore = 55
      } else {
        let hits = 0
        for (const tok of tokens) {
          if (tLower.includes(tok) || (tCanon && tCanon.includes(tok)) || (noteLower && noteLower.includes(tok))) hits += 1
        }
        if (hits === tokens.length && tokens.length > 0) tScore = 45
        else if (hits > 0) tScore = hits * 18
      }
      if (tScore > 0) {
        clusterScore += tScore
        if (!seenMatchedTerm.has(termObj.term)) {
          seenMatchedTerm.add(termObj.term)
          matchedTerms.push(termObj.term)
          const hist = Array.isArray(termObj.polarityHistory) ? termObj.polarityHistory : []
          if (hist.length > 0) {
            const chain = formatPolarityHistoryChain(hist)
            matchedTermDisplay.push(chain ? `${termObj.term} [${chain}]` : termObj.term)
          } else {
            matchedTermDisplay.push(termObj.term)
          }
        }
      }
    }

    // Score spans within this cluster
    let bestSpanInCluster = 0
    for (const sp of cl.spans) {
      let sScore = 0
      const kwParsedList = sp.keywords.map((k) => parseStructuredKeyword(k))
      const kwLowerList = sp.keywords.map((k) => k.toLowerCase())
      const tpLowerList = sp.topics.map((t) => t.toLowerCase())
      const sumLower = sp.summary.toLowerCase()

      if (
        (queryCanonicalKey && kwParsedList.some((p) => p.canonicalKey === queryCanonicalKey))
        || kwLowerList.some((k) => k === fullLower)
      ) {
        sScore += 90
      } else if (kwLowerList.some((k) => k.includes(fullLower)) || kwParsedList.some((p) => p.note && p.note.toLowerCase().includes(fullLower))) {
        sScore += 55
      } else if (tpLowerList.some((t) => t === fullLower || t.includes(fullLower))) {
        sScore += 45
      }

      if (sumLower.includes(fullLower)) {
        sScore += 35
      } else {
        let tokHits = 0
        for (const tok of tokens) {
          if (
            kwLowerList.some((k) => k.includes(tok))
            || tpLowerList.some((t) => t.includes(tok))
            || sumLower.includes(tok)
          ) {
            tokHits += 1
          }
        }
        if (tokHits === tokens.length && tokens.length > 0) sScore += 30
        else if (tokHits > 0) sScore += tokHits * 10
      }

      if (sScore > 0) {
        if (sScore > bestSpanInCluster) bestSpanInCluster = sScore
        addSpanScore(sp, sScore)
      } else if (clusterScore >= 60) {
        // Cluster name matched directly -> include its spans with base relevance
        addSpanScore(sp, 20)
      }
    }

    if (clusterScore === 0 && bestSpanInCluster > 0) {
      clusterScore = Math.floor(bestSpanInCluster * 0.6)
    }

    if (clusterScore > 0) {
      scoredClusters.push({
        cl,
        score: clusterScore,
        matchedTerms,
        matchedTermDisplay,
      })
    }
  }

  // Search pure-memory companion `[@eng:<kw>]` badges & boost linked spans
  const companionLinkByKey = new Map()
  for (const b of Array.isArray(index.companionBadges) ? index.companionBadges : []) {
    const bLower = b.badge.toLowerCase()
    let bScore = 0
    if (
      (queryCanonicalKey && b.canonicalKey === queryCanonicalKey)
      || (querySlug && b.badgeKey === querySlug)
      || bLower === fullLower
    ) {
      bScore = 95
    } else if (bLower.includes(fullLower) || (b.badgeKey && b.badgeKey.includes(fullLower))) {
      bScore = 60
    } else {
      let hits = 0
      for (const tok of tokens) {
        if (bLower.includes(tok) || (b.badgeKey && b.badgeKey.includes(tok))) hits += 1
      }
      if (hits === tokens.length && tokens.length > 0) bScore = 50
      else if (hits > 0) bScore = hits * 20
    }
    if (bScore <= 0) continue
    const dedupKey = `${b.fromTurn}..${b.toTurn}|${b.badgeKey || bLower}`
    const prev = companionLinkByKey.get(dedupKey)
    if (!prev || bScore > prev.score) {
      companionLinkByKey.set(dedupKey, {
        badge: b.badge,
        badgeKey: b.badgeKey,
        turns: b.turns,
        fromTurn: b.fromTurn,
        toTurn: b.toTurn,
        excerpt: b.excerpt,
        score: bScore,
      })
    }
    if (b.span) {
      addSpanScore(b.span, Math.min(80, bScore))
    }
  }
  const matchedCompanionLinks = [...companionLinkByKey.values()]
    .sort((a, b) => (b.score - a.score) || (b.toTurn - a.toTurn) || (a.fromTurn - b.fromTurn) || a.badge.localeCompare(b.badge))
    .slice(0, 6)

  scoredClusters.sort(
    (a, b) => (b.score - a.score) || (b.cl.latestTurn - a.cl.latestTurn) || a.cl.cluster.localeCompare(b.cl.cluster),
  )

  const topClusters = scoredClusters.slice(0, maxClusters)
  const matchedClusterNames = new Set(topClusters.map((x) => x.cl.cluster))
  const relatedClusterNames = []
  const seenRelated = new Set()

  const matchedClusters = topClusters.map(({ cl, score, matchedTerms, matchedTermDisplay }) => {
    for (const rel of cl.relatedClusters) {
      if (!matchedClusterNames.has(rel) && !seenRelated.has(rel)) {
        seenRelated.add(rel)
        relatedClusterNames.push(rel)
      }
    }
    const matchedSet = new Set(matchedTerms.map((x) => x.toLowerCase()))
    const siblingTerms = cl.allTerms
      .map((t) => t.term)
      .filter((t) => !matchedSet.has(t.toLowerCase()))
      .slice(0, 12)
    return {
      cluster: cl.cluster,
      turnsRange: cl.turnsRange,
      minTurn: cl.minTurn,
      maxTurn: cl.maxTurn,
      latestTurn: cl.latestTurn,
      spanCount: cl.spanCount,
      score,
      isCold: wallClusterNames ? !wallClusterNames.has(cl.cluster) : false,
      matchedTerms,
      matchedTermDisplay: Array.isArray(matchedTermDisplay) ? matchedTermDisplay : matchedTerms,
      siblingTerms,
      relatedClusters: [...cl.relatedClusters],
    }
  })

  const rankedSpanEntries = [...spanScoreMap.values()]
    .sort((a, b) => (b.score - a.score) || (b.sp.toTurn - a.sp.toTurn) || (a.sp.fromTurn - b.sp.fromTurn))
  const primaryHitSpan = rankedSpanEntries.length > 0 ? rankedSpanEntries[0].sp : null
  const coTurnLo = primaryHitSpan ? Math.max(1, primaryHitSpan.fromTurn - RELATED_CO_TURN_RADIUS) : 0
  const coTurnHi = primaryHitSpan ? (primaryHitSpan.toTurn + RELATED_CO_TURN_RADIUS) : 0
  const statsSrcForQuery = extractRecallStatsSource(opts.recallStats)

  const relatedClusters = relatedClusterNames.slice(0, 6).map((name) => {
    const relCl = index.clusterByName.get(name)
    if (!relCl) {
      return { cluster: name, turnsRange: '', latestTurn: 0, terms: [] }
    }
    const coTurnKeys = new Set()
    if (primaryHitSpan && Array.isArray(relCl.spans)) {
      for (const sp of relCl.spans) {
        if (!sp) continue
        if (sp.fromTurn <= coTurnHi && sp.toTurn >= coTurnLo) {
          for (const kw of Array.isArray(sp.keywords) ? sp.keywords : []) {
            const parsed = parseStructuredKeyword(kw)
            const cKey = parsed.canonicalKey || parsed.displayTerm.toLowerCase()
            if (cKey) coTurnKeys.add(cKey)
          }
        }
      }
    }
    // Shallow-copy & re-rank relCl.allTerms (NEVER mutate cached relCl.allTerms):
    // 1. ±10 Co-Turn overlap/adjacency -> 2. Polarity priority -> 3. Optional recallCount heat / latestTurn / count / canonicalKey
    let minTurn = Infinity
    let maxTurn = -Infinity
    for (const item of relCl.allTerms) {
      const t = Number(item?.latestTurn) || 0
      if (t < minTurn) minTurn = t
      if (t > maxTurn) maxTurn = t
    }
    const turnSpan = Math.max(1, maxTurn - minTurn)
    const hasRange = maxTurn > minTurn
    const rankedPreviewTerms = relCl.allTerms
      .map((item) => {
        const cKey = item.canonicalKey || parseStructuredKeyword(item.term).canonicalKey
        const isCoTurn = coTurnKeys.has(cKey) ? 1 : 0
        const hasPol = Number(Boolean(item.polarity))
        const rc = statsSrcForQuery ? getTermRecallCount(statsSrcForQuery, relCl.cluster, cKey) : 0
        const tTurn = Number(item?.latestTurn) || 0
        const recencyNorm = hasRange ? ((tTurn - minTurn) / turnSpan) : 0
        const heat = recencyNorm + (rc > 0 ? LEXICON_RECALL_HEAT_ALPHA * Math.log(1 + rc) : 0)
        return { item, isCoTurn, hasPol, rc, heat }
      })
      .sort((a, b) => {
        if (b.isCoTurn !== a.isCoTurn) return b.isCoTurn - a.isCoTurn
        if (b.hasPol !== a.hasPol) return b.hasPol - a.hasPol
        if (a.rc !== 0 || b.rc !== 0) {
          if (Math.abs(b.heat - a.heat) > 1e-12) return b.heat - a.heat
        }
        return compareBaseClusterTerms(a.item, b.item)
      })
      .slice(0, 8)
      .map((x) => x.item.term)

    return {
      cluster: relCl.cluster,
      turnsRange: relCl.turnsRange,
      latestTurn: relCl.latestTurn,
      terms: rankedPreviewTerms,
    }
  })

  const matchedSpans = rankedSpanEntries
    .slice(0, maxSpans)
    .map(({ sp, score }) => ({
      fromTurn: sp.fromTurn,
      toTurn: sp.toTurn,
      turns: sp.turns,
      topics: [...sp.topics],
      cluster: sp.cluster,
      summary: sp.summary,
      keywords: [...sp.keywords],
      score,
      recallableTokens: sp.recallableTokens,
      approxTokensTag: sp.approxTokensTag,
    }))

  return {
    query,
    matched: matchedClusters.length > 0 || matchedSpans.length > 0 || matchedCompanionLinks.length > 0,
    matchedClusters,
    relatedClusters,
    matchedCompanionLinks,
    matchedSpans,
    totalClustersScanned: index.clusters.length,
    totalSpansScanned: index.spans.length,
  }
}

function buildKwicSnippet(text, tokens, maxChars = 360) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  if (s.length <= maxChars) return s
  const lower = s.toLowerCase()
  let hitIdx = -1
  for (const tok of tokens) {
    if (!tok) continue
    const idx = lower.indexOf(tok)
    if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) {
      hitIdx = idx
    }
  }
  if (hitIdx < 0 || hitIdx < Math.floor(maxChars * 0.45)) {
    return `${s.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
  }
  const lead = Math.floor(maxChars * 0.35)
  const start = Math.max(0, hitIdx - lead)
  const end = Math.min(s.length, start + maxChars - 2)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < s.length ? '…' : ''
  return `${prefix}${s.slice(start, end).trim()}${suffix}`
}

/**
 * Build pure-memory background invisible exact-anchor index (`0` shield bytes, `0` disk writes).
 *
 * Strictly indexes:
 * - `backfillEntries[].facets.m` (write/modify paths ONLY — strictly EXCLUDES read-only `facets.r`!)
 * - `backfillEntries[].facets.sym` (code symbols)
 * - `backfillEntries[].facets.anc` (error codes / ports / anchors)
 * - `mainSpans[]` full `summary` / `topics` / `keywords`
 */
export function buildInvisibleAnchorIndex({ mainSpans = [], backfillEntries = [] } = {}) {
  const exactRecords = []
  const mainSpanRecords = []

  // 1. Index backfillEntries facets (m / sym / anc ONLY; NEVER facets.r)
  const entries = Array.isArray(backfillEntries) ? backfillEntries : []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const facets = entry.facets && typeof entry.facets === 'object' ? entry.facets : null
    if (!facets) continue

    const ivs = parseTurnsIntervalsLocal(entry.turns)
    const entryFrom = ivs.length > 0 ? Math.min(...ivs.map((iv) => iv[0])) : 0
    const entryTo = ivs.length > 0 ? Math.max(...ivs.map((iv) => iv[1])) : 0
    const entryTurns = entryFrom > 0 && entryTo >= entryFrom
      ? formatTurnsLabel(entryFrom, entryTo)
      : String(entry.turns || '').trim()
    const recallTag = String(entry.recallTag || entry.spanTag || entry.span || '').trim()

    // 1a. `facets.m`: { "<shortPath>": [turnNums...] }
    if (facets.m && typeof facets.m === 'object' && !Array.isArray(facets.m)) {
      const mKeys = Object.keys(facets.m).sort()
      for (const rawPath of mKeys) {
        const cleanPath = String(rawPath || '').replace(/\\/g, '/').trim()
        if (!cleanPath) continue
        const rawTurns = Array.isArray(facets.m[rawPath]) ? facets.m[rawPath] : []
        const validTurns = [...new Set(rawTurns.map(Number).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b)
        const base = cleanPath.includes('/') ? cleanPath.slice(cleanPath.lastIndexOf('/') + 1) : cleanPath
        const fromT = validTurns.length > 0 ? validTurns[0] : entryFrom
        const toT = validTurns.length > 0 ? validTurns[validTurns.length - 1] : entryTo
        const repTurn = toT || fromT || 0
        exactRecords.push({
          kind: 'm',
          value: cleanPath,
          valueLower: cleanPath.toLowerCase(),
          basenameLower: base.toLowerCase(),
          turnsArr: validTurns,
          fromTurn: fromT,
          toTurn: toT,
          turn: repTurn,
          turns: fromT > 0 && toT >= fromT ? formatTurnsLabel(fromT, toT) : entryTurns,
          recallTag,
          entrySummary: typeof entry.summary === 'string' ? entry.summary.trim() : '',
        })
      }
    }

    // 1b. `facets.sym`: string[]
    if (Array.isArray(facets.sym)) {
      const sortedSyms = [...new Set(facets.sym.map((s) => String(s ?? '').trim()).filter(Boolean))].sort()
      for (const sym of sortedSyms) {
        exactRecords.push({
          kind: 'sym',
          value: sym,
          valueLower: sym.toLowerCase(),
          basenameLower: sym.toLowerCase(),
          turnsArr: entryFrom > 0 && entryTo >= entryFrom ? [entryTo] : [],
          fromTurn: entryFrom,
          toTurn: entryTo,
          turn: entryTo || entryFrom || 0,
          turns: entryTurns,
          recallTag,
          entrySummary: typeof entry.summary === 'string' ? entry.summary.trim() : '',
        })
      }
    }

    // 1c. `facets.anc`: string[]
    if (Array.isArray(facets.anc)) {
      const sortedAncs = [...new Set(facets.anc.map((s) => String(s ?? '').trim()).filter(Boolean))].sort()
      for (const anc of sortedAncs) {
        exactRecords.push({
          kind: 'anc',
          value: anc,
          valueLower: anc.toLowerCase(),
          basenameLower: anc.toLowerCase(),
          turnsArr: entryFrom > 0 && entryTo >= entryFrom ? [entryTo] : [],
          fromTurn: entryFrom,
          toTurn: entryTo,
          turn: entryTo || entryFrom || 0,
          turns: entryTurns,
          recallTag,
          entrySummary: typeof entry.summary === 'string' ? entry.summary.trim() : '',
        })
      }
    }
  }

  // 2. Index ALL mainSpans full summary / topics / keywords
  const spans = Array.isArray(mainSpans) ? mainSpans : []
  for (const ms of spans) {
    if (!ms || typeof ms !== 'object') continue
    const fromTurn = Math.floor(Number(ms.fromTurn))
    const toTurn = Math.floor(Number(ms.toTurn))
    const summary = String(ms.summary ?? '').trim()
    if (!Number.isFinite(fromTurn) || !Number.isFinite(toTurn) || fromTurn < 1 || toTurn < fromTurn || !summary) continue
    const topics = Array.isArray(ms.topics) ? ms.topics.map((t) => String(t ?? '').trim()).filter(Boolean) : []
    const keywords = Array.isArray(ms.keywords) ? ms.keywords.map((k) => String(k ?? '').trim()).filter(Boolean) : []
    const searchable = [summary, ...topics, ...keywords, String(ms.cluster || ''), String(ms.thread || '')]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    mainSpanRecords.push({
      fromTurn,
      toTurn,
      turn: toTurn,
      turns: formatTurnsLabel(fromTurn, toTurn),
      topics,
      keywords,
      summary,
      searchable,
      recallableTokens: Number(ms.recallableTokens) || 0,
      approxTokensTag: typeof ms.approxTokensTag === 'string' ? ms.approxTokensTag : '',
    })
  }

  mainSpanRecords.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))

  return {
    exactRecords,
    mainSpanRecords,
    exactCount: exactRecords.length,
    mainSpanCount: mainSpanRecords.length,
  }
}

/**
 * Query pure-memory background invisible exact-anchor index for `@search` layer-2 fusion.
 * All returned hits carry `isTier1: false` and `snippet.length <= 380` to fit Tier-2 pool safely.
 */
export function queryInvisibleAnchorIndex(index, rawQuery, opts = {}) {
  if (!index || typeof index !== 'object') return []
  const query = String(rawQuery ?? '').trim()
  const { fullLower, tokens } = splitQueryTerms(query)
  if (!fullLower) return []

  const maxResults = Number.isFinite(Number(opts.maxResults)) ? Math.max(1, Math.floor(Number(opts.maxResults))) : 3
  const maxSnippetChars = Number.isFinite(Number(opts.maxSnippetChars)) ? Math.min(380, Math.max(80, Math.floor(Number(opts.maxSnippetChars)))) : 380
  const excludeTurns = opts.excludeTurns instanceof Set ? opts.excludeTurns : new Set()

  const hitByTurnKey = new Map()

  const upsertHit = (key, candidate) => {
    const prev = hitByTurnKey.get(key)
    if (!prev) {
      hitByTurnKey.set(key, candidate)
      return
    }
    if (candidate.score > prev.score) {
      const mergedAnchors = [...new Set([...prev.matchedAnchors, ...candidate.matchedAnchors])]
      hitByTurnKey.set(key, { ...candidate, matchedAnchors: mergedAnchors })
    } else {
      prev.matchedAnchors = [...new Set([...prev.matchedAnchors, ...candidate.matchedAnchors])]
    }
  }

  // 1. Query exact facet anchors (m / sym / anc — strictly NO facets.r)
  const exactRecords = Array.isArray(index.exactRecords) ? index.exactRecords : []
  for (const rec of exactRecords) {
    let score = 0
    if (rec.valueLower === fullLower || rec.basenameLower === fullLower) {
      score = rec.kind === 'm' ? 120 : 110
    } else if (rec.valueLower.includes(fullLower) || (fullLower.length >= 3 && fullLower.includes(rec.basenameLower))) {
      score = rec.kind === 'm' ? 85 : 80
    } else {
      let tokHits = 0
      for (const tok of tokens) {
        if (tok.length >= 2 && (rec.valueLower.includes(tok) || rec.basenameLower.includes(tok))) {
          tokHits += 1
        }
      }
      if (tokHits === tokens.length && tokens.length > 0) score = 70
      else if (tokHits > 0) score = tokHits * 25
    }
    if (score <= 0) continue

    // Determine unexcluded representative turn
    let repTurn = rec.turn
    if (rec.turnsArr.length > 0) {
      const unexcluded = rec.turnsArr.filter((t) => !excludeTurns.has(t))
      if (unexcluded.length === 0) continue
      repTurn = unexcluded[unexcluded.length - 1]
    } else if (repTurn > 0 && excludeTurns.has(repTurn)) {
      continue
    }

    const kindLabel = rec.kind === 'm' ? 'M' : rec.kind
    const anchorDisplay = `[${kindLabel}:${rec.value}]`
    const turnsDisplay = rec.turns || (repTurn > 0 ? `${repTurn}` : '')
    const baseText = rec.entrySummary
      ? `${anchorDisplay} ${rec.entrySummary}`
      : `${anchorDisplay}${turnsDisplay ? ` (turns:${turnsDisplay})` : ''}`
    const snippet = buildKwicSnippet(baseText, tokens, maxSnippetChars)
    const key = repTurn > 0 ? `turn:${repTurn}` : `exact:${rec.kind}:${rec.valueLower}:${turnsDisplay}`

    upsertHit(key, {
      sourceTag: '[Exact-Anchor]',
      turn: repTurn,
      fromTurn: rec.fromTurn || repTurn,
      toTurn: rec.toTurn || repTurn,
      turns: turnsDisplay,
      score,
      matchedAnchors: [anchorDisplay],
      snippet,
      summary: rec.entrySummary || anchorDisplay,
      recallTag: rec.recallTag || '',
      isTier1: false,
    })
  }

  // 2. Query mainSpans full summary / topics / keywords
  const mainSpanRecords = Array.isArray(index.mainSpanRecords) ? index.mainSpanRecords : []
  for (const ms of mainSpanRecords) {
    let score = 0
    if (ms.searchable.includes(fullLower)) {
      score = 65
    } else {
      let tokHits = 0
      for (const tok of tokens) {
        if (tok.length >= 2 && ms.searchable.includes(tok)) tokHits += 1
      }
      if (tokHits === tokens.length && tokens.length > 0) score = 55
      else if (tokHits > 0) score = tokHits * 15
    }
    if (score <= 0) continue

    // Skip if all turns of this span are already in BM25 excludeTurns
    let anyUnexcluded = false
    let repTurn = ms.toTurn
    for (let t = ms.toTurn; t >= ms.fromTurn; t--) {
      if (!excludeTurns.has(t)) {
        anyUnexcluded = true
        repTurn = t
        break
      }
    }
    if (!anyUnexcluded) continue

    const snippet = buildKwicSnippet(ms.summary, tokens, maxSnippetChars)
    const key = `span:${ms.fromTurn}..${ms.toTurn}`
    // If an exact anchor already hit the same turn, keep exact anchor if higher score, otherwise also consider span
    upsertHit(key, {
      sourceTag: '[L1-MainSpan]',
      turn: repTurn,
      fromTurn: ms.fromTurn,
      toTurn: ms.toTurn,
      turns: ms.turns,
      score,
      matchedAnchors: ms.topics.slice(0, 3),
      snippet,
      summary: ms.summary,
      recallTag: '',
      isTier1: false,
    })
  }

  // Deduplicate overlapping turn representatives deterministically (higher score first, newer turn first)
  const ranked = [...hitByTurnKey.values()].sort(
    (a, b) => (b.score - a.score) || (b.toTurn - a.toTurn) || (a.fromTurn - b.fromTurn) || a.sourceTag.localeCompare(b.sourceTag),
  )

  const picked = []
  const seenRepTurns = new Set()
  for (const hit of ranked) {
    if (picked.length >= maxResults) break
    if (hit.turn > 0 && seenRepTurns.has(hit.turn)) continue
    if (hit.turn > 0) seenRepTurns.add(hit.turn)
    picked.push(hit)
  }

  return picked
}
