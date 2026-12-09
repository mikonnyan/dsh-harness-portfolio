/**
 * Pure four-zone dual-track Section 1 renderer (`1A` Companion Chronicle / `1B` Engineering Hot Zone /
 * `1C` Engineering Keyword Lexicon / `1D` Stale Unresolved Reminder) for `context-compact` Stage 1.
 *
 * Hard invariants:
 * - 100% pure & deterministic: ZERO disk I/O, ZERO `Date.now()`, ZERO circular import on `handoff-builder.mjs`.
 * - `1B` preserves native `[Compact ...]` / `[epoch L1 ...]` headers 100% verbatim for `passthrough.js` re-parsing.
 * - Surgical denoising applies STRICTLY to 100% `mainSpans`-backed blocks; `origin:pending`,
 *   `unpackedMissingLedger` L1, and unbacked/half-covered blocks render 100% verbatim in `1B`.
 * - Orphan anchors render strictly on a single top line `Earlier recall anchors: ...` right after `## 1`
 *   and BEFORE `### 1A.`.
 */
import {
  buildEngineeringLexiconIndex,
  computeThreadLifecycleStates,
  DEFAULT_LEXICON_FLOOR_BYTES,
  DEFAULT_LEXICON_FLOOR_CHARS,
  DEFAULT_LEXICON_SOFT_TARGET_BYTES,
  DEFAULT_LEXICON_WALL_MAX_BYTES,
  DEFAULT_LEXICON_WALL_MAX_CHARS,
  normalizeStructuredSlug,
  renderLexiconWall,
  splitDualTrackSummary,
} from './lexicon-index.mjs'

export { splitDualTrackSummary }

export const DUAL_TRACK_PIN_VAULT_BUDGET_BYTES = 20_000
export const DUAL_TRACK_COMPANION_MAX_BYTES = 40_000
export const DUAL_TRACK_COMPANION_MAX_CHARS = 30_000
export const DUAL_TRACK_HOT_ZONE_MAX_BYTES = 14_000
export const DUAL_TRACK_HOT_ZONE_MAX_CHARS = 10_000
export const DUAL_TRACK_HOT_ZONE_MIN_BLOCKS = 4
export const DUAL_TRACK_HOT_ZONE_MAX_BLOCKS = 10
export const DUAL_TRACK_PENDING_SOFT_CAP_BYTES = 40_000
export const DUAL_TRACK_PENDING_SOFT_CAP_CHARS = 30_000
export const DUAL_TRACK_STALE_ACTIVE_MIN_GAP_TURNS = 60
export const DUAL_TRACK_STALE_ACTIVE_MAX_LINES = 8

const COMPANION_ERA_PREFIX_RE = /^【陪伴编年史】/
const PSEUDO_COMPANION_PLACEHOLDER_RE = /^(?:无|暂无|略|推进顺利|稳步推进)$/
const RECALL_TAG_RE_SOURCE_LOCAL = '\\[recall:\\s*(?:@span:S\\d+-\\d+(?:\\+S\\d+-\\d+)*(?:\\s+turns:[0-9,.\\-]+)?(?:\\s+@span:S\\d+-\\d+(?:\\+S\\d+-\\d+)*)*|@turn:[0-9,.\\-]+|@call:[A-Za-z0-9_.-]+)\\]'
const NATIVE_SPAN_ID_GLOBAL_RE_LOCAL = /@span:S\d+-\d+(?:\+S\d+-\d+)*/gi
const NATIVE_SPAN_WITH_TURNS_RE_LOCAL = /@span:(S\d+-\d+(?:\+S\d+-\d+)*)(?:\s+turns:([0-9,.\-]+))?/gi
const RELAY_PIPELINE_ID_NOISE_RE = /\bp-mx[a-z0-9]+-\d+(?:-f\d+)*\b/gi
const RELAY_DISPATCH_PARENS_RE = /[（(]\s*relay-dispatch-\d+\s*[）)]/gi
const LONG_BARE_HEX_RE = /(?<![A-Za-z0-9_])([0-9a-f]{32,})(?![A-Za-z0-9_])/gi
const OPTIONAL_FORWARD_FIELDS = ['pinned', 'companion', 'keywords', 'lifecycle', 'thread', 'cluster', 'links', 'kind', 'resolvedAt', 'resolvedNote']

function utf8ByteLenLocal(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

function fitsDualBudgetLocal(text, maxBytes, maxChars = Infinity) {
  const s = String(text ?? '')
  const limB = Number.isFinite(Number(maxBytes)) ? Math.floor(Number(maxBytes)) : Infinity
  const limC = Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : Infinity
  return utf8ByteLenLocal(s) <= limB && s.length <= limC
}

function parseTurnsIntervalsLocal(turnsStr) {
  const s = String(turnsStr ?? '').replace(/^turns?:/i, '').trim()
  if (!s) return []
  const out = []
  for (const part of s.split(',')) {
    const p = part.trim()
    if (!p) continue
    const m = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(p)
    if (m) {
      const a = Number(m[1])
      const b = Number(m[2])
      if (Number.isFinite(a) && Number.isFinite(b) && a >= 1 && b >= a) out.push([a, b])
      continue
    }
    const single = /^(\d+)$/.exec(p)
    if (single) {
      const n = Number(single[1])
      if (Number.isFinite(n) && n >= 1) out.push([n, n])
    }
  }
  return out
}

function formatCompactTurnNumsLocal(nums) {
  const sorted = [...new Set((Array.isArray(nums) ? nums : []).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  const ranges = []
  let s = sorted[0]
  let e = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === e + 1) e = sorted[i]
    else {
      ranges.push(s === e ? `${s}` : `${s}..${e}`)
      s = e = sorted[i]
    }
  }
  ranges.push(s === e ? `${s}` : `${s}..${e}`)
  return ranges.join(',')
}

function formatApproxTokTagLocal(tokens) {
  const n = Math.round(Number(tokens) || 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1000) return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `~${n}`
}

function parseApproxTokValLocal(tag) {
  const m = /~?(\d+(?:\.\d+)?)(k)?/i.exec(String(tag || '').trim())
  if (!m) return 0
  const val = Number(m[1])
  if (!Number.isFinite(val) || val <= 0) return 0
  return m[2] ? Math.round(val * 1000) : Math.round(val)
}

function extractBlockTurnIntervalsLocal(rb) {
  const explicit = parseTurnsIntervalsLocal(rb?.block?.turns)
  if (explicit.length > 0) return explicit
  const f = Number(rb?.block?.fromTurn ?? rb?.fromTurn)
  const t = Number(rb?.block?.toTurn ?? rb?.toTurn)
  if (Number.isFinite(f) && Number.isFinite(t) && f >= 1 && t >= f) return [[Math.floor(f), Math.floor(t)]]
  const hdrM = /^((?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+)/i.exec(String(rb?.line || '').trim())
  if (hdrM) {
    const turnsM = /\bturns:([\d,.\-]+)/i.exec(hdrM[1])
    if (turnsM) return parseTurnsIntervalsLocal(turnsM[1])
  }
  return []
}

function extractAllSpanIdsLocal(tagsOrText) {
  const out = []
  const seen = new Set()
  const items = Array.isArray(tagsOrText) ? tagsOrText : [tagsOrText]
  for (const item of items) {
    const s = String(item ?? '')
    for (const m of s.matchAll(new RegExp(NATIVE_SPAN_ID_GLOBAL_RE_LOCAL.source, 'gi'))) {
      const id = m[0]
      if (id && !seen.has(id.toUpperCase())) {
        seen.add(id.toUpperCase())
        out.push(id)
      }
    }
  }
  return out
}

function formatCompactRecallTagsLocal(tags, opts = {}) {
  const collisionSpanIds = opts?.collisionSpanIds instanceof Set ? opts.collisionSpanIds : new Set()
  const rangedSpanIdsUpper = new Set()
  for (const rawTag of Array.isArray(tags) ? tags : []) {
    const s = String(rawTag ?? '').trim()
    if (!s) continue
    for (const m of s.matchAll(new RegExp(NATIVE_SPAN_WITH_TURNS_RE_LOCAL.source, 'gi'))) {
      const spanIdUpper = `@span:${m[1]}`.toUpperCase()
      const turns = String(m[2] || '').trim()
      if (turns) rangedSpanIdsUpper.add(spanIdUpper)
    }
  }
  const compactSpans = []
  const seenCompact = new Set()
  const standaloneTags = []
  const seenStandalone = new Set()

  for (const rawTag of Array.isArray(tags) ? tags : []) {
    const s = String(rawTag ?? '').trim()
    if (!s) continue
    let matchedAny = false
    for (const m of s.matchAll(new RegExp(NATIVE_SPAN_WITH_TURNS_RE_LOCAL.source, 'gi'))) {
      matchedAny = true
      const spanId = `@span:${m[1]}`
      const spanIdUpper = spanId.toUpperCase()
      const turns = String(m[2] || '').trim()
      if (turns) {
        const fullTag = `[recall: ${spanId} turns:${turns}]`
        const key = `${spanIdUpper}|${turns}`
        if (!seenStandalone.has(key)) {
          seenStandalone.add(key)
          standaloneTags.push(fullTag)
        }
      } else if (!rangedSpanIdsUpper.has(spanIdUpper) && !collisionSpanIds.has(spanId)) {
        if (!seenCompact.has(spanIdUpper)) {
          seenCompact.add(spanIdUpper)
          compactSpans.push(spanId)
        }
      }
    }
    if (!matchedAny && new RegExp(`^${RECALL_TAG_RE_SOURCE_LOCAL}$`, 'i').test(s) && !seenStandalone.has(s)) {
      seenStandalone.add(s)
      standaloneTags.push(s)
    }
  }

  const parts = [...standaloneTags]
  if (compactSpans.length > 0) parts.push(`[recall: ${compactSpans.join(' ')}]`)
  return parts.join(' ')
}

function detectCollisionSpanIdsLocal(allTags) {
  const turnsBySpan = new Map()
  for (const tag of Array.isArray(allTags) ? allTags : []) {
    const s = String(tag ?? '')
    for (const m of s.matchAll(new RegExp(NATIVE_SPAN_WITH_TURNS_RE_LOCAL.source, 'gi'))) {
      const spanId = `@span:${m[1]}`
      const turns = String(m[2] || '').trim()
      let set = turnsBySpan.get(spanId)
      if (!set) {
        set = new Set()
        turnsBySpan.set(spanId, set)
      }
      if (turns) set.add(turns)
    }
  }
  const collisions = new Set()
  for (const [spanId, turnsSet] of turnsBySpan.entries()) {
    if (turnsSet.size > 1) collisions.add(spanId)
  }
  return collisions
}

function parseBlockOriginLocal(rb) {
  if (rb?.block?.origin) return String(rb.block.origin).trim().toLowerCase()
  const hdrM = /^((?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+)/i.exec(String(rb?.line || rb?.block?.text || '').trim())
  if (hdrM) {
    const om = /\borigin:([a-z]+)/i.exec(hdrM[1])
    if (om) return om[1].toLowerCase()
  }
  return ''
}

function stripBlockShellToProse(lineOrText) {
  return String(lineOrText ?? '')
    .replace(/^(?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+/i, '')
    .replace(new RegExp(RECALL_TAG_RE_SOURCE_LOCAL, 'gi'), '')
    .replace(/\s*\[(?:M|sym|anc):[^\]]*\]\s*$/gi, '')
    .replace(/\s*\r?\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function isTombstoneProse(prose) {
  return /^\[已并入\s+turns:[\d..,-]+\s+主模型摘要\]$/i.test(String(prose ?? '').trim())
}

function computeExactTurnIntersectionLocal(rbIntervals, existingTagIntervals, targetFrom, targetTo) {
  const tFrom = Math.floor(Number(targetFrom))
  const tTo = Math.floor(Number(targetTo))
  if (!Number.isFinite(tFrom) || !Number.isFinite(tTo) || tFrom < 1 || tTo < tFrom) return []
  const rbIvs = Array.isArray(rbIntervals) && rbIntervals.length > 0 ? rbIntervals : [[tFrom, tTo]]
  const tagIvs = Array.isArray(existingTagIntervals) && existingTagIntervals.length > 0 ? existingTagIntervals : rbIvs
  const inIntervals = (t, ivs) => ivs.some(([lo, hi]) => t >= lo && t <= hi)
  const nums = []
  for (let t = tFrom; t <= tTo; t += 1) {
    if (inIntervals(t, rbIvs) && inIntervals(t, tagIvs)) nums.push(t)
  }
  return nums
}

function buildSlicedTagsForRange(parentTags, fromTurn, toTurn, rbIntervals = null) {
  const tags = Array.isArray(parentTags) ? parentTags : []
  if (tags.length === 0) return []
  const ordered = [
    ...tags.filter((t) => /\bturns:[0-9,.\-]+/i.test(String(t ?? ''))),
    ...tags.filter((t) => !/\bturns:[0-9,.\-]+/i.test(String(t ?? ''))),
  ]
  const out = []
  const seenTagKey = new Set()
  const seenBoundedSpanUpper = new Set()
  for (const rawTag of ordered) {
    const str = String(rawTag ?? '').trim()
    if (!str) continue
    const tagTurnsM = /\bturns:([0-9,.\-]+)/i.exec(str)
    for (const m of str.matchAll(new RegExp(NATIVE_SPAN_WITH_TURNS_RE_LOCAL.source, 'gi'))) {
      const spanId = m[1]
      if (!spanId) continue
      const spanUpper = spanId.toUpperCase()
      const explicitSpec = String(m[2] || tagTurnsM?.[1] || '').trim()
      const hasExplicitTurns = Boolean(explicitSpec)
      if (!hasExplicitTurns && seenBoundedSpanUpper.has(spanUpper)) continue
      const existingTagIvs = hasExplicitTurns ? parseTurnsIntervalsLocal(explicitSpec) : []
      const effectiveNums = computeExactTurnIntersectionLocal(rbIntervals, existingTagIvs, fromTurn, toTurn)
      if (effectiveNums.length === 0) continue
      const effTurnsLabel = formatCompactTurnNumsLocal(effectiveNums)
      if (!effTurnsLabel) continue
      const dedupKey = `${spanUpper}|${effTurnsLabel}`
      if (seenTagKey.has(dedupKey)) continue
      seenTagKey.add(dedupKey)
      if (hasExplicitTurns) seenBoundedSpanUpper.add(spanUpper)
      out.push(`[recall: @span:${spanId} turns:${effTurnsLabel}]`)
    }
  }
  return out
}

function normalizePinnedTurnRanges(rawRanges) {
  const out = []
  for (const r of Array.isArray(rawRanges) ? rawRanges : []) {
    if (!r) continue
    let lo = NaN
    let hi = NaN
    if (Array.isArray(r) && r.length >= 2) {
      lo = Math.floor(Number(r[0]))
      hi = Math.floor(Number(r[1]))
    } else if (typeof r === 'object') {
      lo = Math.floor(Number(r.from ?? r.fromTurn))
      hi = Math.floor(Number(r.to ?? r.toTurn))
    }
    if (Number.isFinite(lo) && Number.isFinite(hi) && lo >= 1 && hi >= lo) {
      out.push([lo, hi])
    }
  }
  return out
}

function rangeIntersectsIntervals(fromT, toT, intervals) {
  for (const [lo, hi] of intervals) {
    if (lo <= toT && hi >= fromT) return true
  }
  return false
}

/**
 * Identify companion chronicle Eras without requiring a new disk schema.
 */
export function isCompanionEraChapter(era) {
  if (!era || typeof era !== 'object') return false
  const k = String(era.kind || '').trim().toLowerCase()
  if (k === 'companion') return true
  if (k === 'engineering') return false
  return COMPANION_ERA_PREFIX_RE.test(String(era.summary || '').trim())
}

/**
 * Conservative pseudo-companion filter:
 * Filters ONLY empty, pure punctuation, or <=4-char placeholder (`无`/`暂无`/`略`/`推进顺利`/`稳步推进`).
 * Always keeps anything containing `[@eng:...]` or real life/emotion/interaction details.
 */
export function isPseudoCompanionText(text) {
  const s = String(text ?? '').trim()
  if (!s) return true
  if (s.includes('[@eng:')) return false
  const stripped = s.replace(/[\s，。、！？!?,.;；:：—…\-~～·()（）\[\]【】"'`]+/g, '')
  if (!stripped) return true
  if (stripped.length <= 4 && PSEUDO_COMPANION_PLACEHOLDER_RE.test(stripped)) return true
  return false
}

/**
 * Surgical engineering denoising strictly for 100% `mainSpans`-backed blocks in `1B`.
 * Only strips 3 provably non-semantic mechanical noises:
 * 1) Dead `p-mx...` pipeline IDs and `（relay-dispatch-N）`
 * 2) Bare hex hashes >= 32 chars -> first 8 chars + `…`
 * 3) Real companion tail ONLY when `stripCompanionTail === true` (via shared `splitDualTrackSummary`)
 */
export function denoiseMainBackedEngineeringProse(rawProse, { stripCompanionTail = false } = {}) {
  let s = String(rawProse ?? '').trim()
  if (!s) return ''

  if (stripCompanionTail) {
    const split = splitDualTrackSummary(s, '')
    if (split.hasCompanionMarker) {
      s = split.engPart || '（纯陪伴轮，详见 1A 陪伴长卷）'
    }
  }

  // 1. Strip dead relay dispatch pipeline IDs & `(relay-dispatch-N)`
  s = s
    .replace(RELAY_DISPATCH_PARENS_RE, '')
    .replace(RELAY_PIPELINE_ID_NOISE_RE, '')
    // Clean up empty brackets or dangling punctuation left solely by stripped IDs
    .replace(/[（(]\s*[,，;；/｜|·\s]*[）)]/g, '')
    .replace(/([（(])\s*[,，;；/｜|·]+\s*/g, '$1')
    .replace(/\s*[,，;；/｜|·]+\s*([）)])/g, '$1')

  // 2. Shorten bare >=32 hex strings to 8 chars + `…` (preserves `SHA-256` labels)
  s = s.replace(LONG_BARE_HEX_RE, (hex) => `${hex.slice(0, 8)}…`)

  return s.replace(/\s{2,}/g, ' ').trim()
}

function defaultComputeDualProtectedCutoffTurn({ currentTurn = 0, items = [] } = {}) {
  const turnCutoff = Math.max(0, Math.floor(Number(currentTurn) || 0) - 600)
  if (!Array.isArray(items) || items.length === 0) return turnCutoff
  const dedupMap = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.isL1 === true || item.level === 'L1' || item.block?.level === 'L1') continue
    const f = Number(item.fromTurn ?? item.block?.fromTurn)
    const t = Number(item.toTurn ?? item.block?.toTurn)
    const ivs = (Number.isFinite(f) && Number.isFinite(t) && f >= 1 && t >= f)
      ? [[Math.floor(f), Math.floor(t)]]
      : extractBlockTurnIntervalsLocal(item)
    if (ivs.length === 0) continue
    const minT = Math.min(...ivs.map((iv) => iv[0]))
    const maxT = Math.max(...ivs.map((iv) => iv[1]))
    const prose = typeof item.summary === 'string' && item.summary.trim()
      ? item.summary.replace(/\s+/g, ' ').trim()
      : stripBlockShellToProse(item.rawLineWithoutFacet || item.line || item.text || '')
    if (isTombstoneProse(prose)) continue
    const proseB = utf8ByteLenLocal(prose)
    const proseC = prose.length
    const key = `${minT}..${maxT}`
    const prev = dedupMap.get(key)
    if (!prev || proseB > prev.proseB) {
      dedupMap.set(key, { minT, maxT, proseB, proseC })
    }
  }
  const eligible = [...dedupMap.values()]
    .filter((e) => e.maxT > turnCutoff)
    .sort((a, b) => (b.maxT - a.maxT) || (b.minT - a.minT))
  if (eligible.length === 0) return turnCutoff
  let cumB = 0
  let cumC = 0
  let count = 0
  let oldestMinT = Infinity
  let hitCap = false
  for (const e of eligible) {
    const iB = e.proseB + 140
    const iC = e.proseC + 120
    if (count === 0) {
      cumB = iB
      cumC = iC
      count = 1
      oldestMinT = e.minT
      continue
    }
    if (cumB + iB <= 100_000 && cumC + iC <= 75_000) {
      cumB += iB
      cumC += iC
      count += 1
      oldestMinT = Math.min(oldestMinT, e.minT)
    } else {
      hitCap = true
      break
    }
  }
  if (hitCap && Number.isFinite(oldestMinT)) {
    return Math.max(turnCutoff, Math.max(0, oldestMinT - 1))
  }
  return turnCutoff
}

function defaultUnpackPrebakedL1(prebakedL1List, mainSpansList) {
  const virtualBlocks = []
  const orphanedRecallTags = []
  const mainList = Array.isArray(mainSpansList) ? mainSpansList : []
  for (const rb of Array.isArray(prebakedL1List) ? prebakedL1List : []) {
    const ivs = extractBlockTurnIntervalsLocal(rb)
    const minT = ivs.length > 0 ? Math.min(...ivs.map((iv) => iv[0])) : 0
    const maxT = ivs.length > 0 ? Math.max(...ivs.map((iv) => iv[1])) : 0
    const matchingMain = (minT > 0 && maxT >= minT)
      ? mainList.filter((ms) => Number(ms?.fromTurn) <= maxT && Number(ms?.toTurn) >= minT && String(ms?.summary || '').trim())
      : []
    const rbTags = [
      ...new Set([
        ...(Array.isArray(rb?.blockTags) ? rb.blockTags : []),
        ...(Array.isArray(rb?.block?.recallTags) ? rb.block.recallTags : []),
        ...(rb?.block?.recallTag ? [rb.block.recallTag] : []),
        ...(String(rb?.line || '').match(new RegExp(RECALL_TAG_RE_SOURCE_LOCAL, 'gi')) || []),
      ].map((t) => String(t || '').trim()).filter(Boolean)),
    ]
    const coveredByMain = new Set()
    for (const ms of matchingMain) {
      const f = Math.floor(Number(ms.fromTurn))
      const t = Math.floor(Number(ms.toTurn))
      for (let x = f; x <= t; x++) coveredByMain.add(x)
    }
    const allCovered = ivs.length > 0 && ivs.every(([lo, hi]) => {
      for (let x = lo; x <= hi; x++) {
        if (!coveredByMain.has(x)) return false
      }
      return true
    })
    if (matchingMain.length === 0 || !allCovered) {
      virtualBlocks.push({
        ...rb,
        blockTags: rbTags,
        unpackedMissingLedger: true,
        block: {
          ...(rb?.block && typeof rb.block === 'object' ? rb.block : {}),
          ...(rbTags.length > 0 ? { recallTags: rbTags, recallTag: rb?.block?.recallTag || rbTags[0] } : {}),
          unpackedMissingLedger: true,
        },
      })
    } else {
      for (const tag of rbTags) orphanedRecallTags.push(tag)
    }
  }
  return { virtualBlocks, orphanedRecallTags }
}

/**
 * Render Section 1 in four-zone dual-track architecture (`1A`/`1B`/`1C`/`1D`).
 * Returns an object isomorphic to `renderSection1Hierarchical` plus `coldLexiconCount` & `dualTrackStats`.
 */
export function renderSection1DualTrack({
  renderedBlocks = [],
  eraChaptersList = [],
  mainSpansList = [],
  backfillEntries = [],
  budgetBytes = 180_000,
  budgetChars = 150_000,
  allRecallTags = [],
  forceCompactTags = false,
  currentTurn = 0,
  protectedCutoffTurn = undefined,
  pinnedTurnRanges = [],
  recallStats = null,
  helpers = {},
} = {}) {
  const blocks = Array.isArray(renderedBlocks) ? renderedBlocks.filter(Boolean) : []
  const eras = Array.isArray(eraChaptersList) ? eraChaptersList.filter(Boolean) : []
  const mainSpans = Array.isArray(mainSpansList) ? mainSpansList.filter(Boolean) : []
  const bfEntries = Array.isArray(backfillEntries) ? backfillEntries.filter(Boolean) : []
  const limB = Math.max(0, Math.floor(Number(budgetBytes) || 0))
  const limC = Number.isFinite(Number(budgetChars)) ? Math.max(0, Math.floor(Number(budgetChars))) : Infinity

  const cleanFn = typeof helpers.cleanShieldBody === 'function'
    ? (s) => helpers.cleanShieldBody(s)
    : (s) => String(s ?? '')
  const unpackL1Fn = typeof helpers.unpackPrebakedL1ToVirtualBlocks === 'function'
    ? helpers.unpackPrebakedL1ToVirtualBlocks
    : defaultUnpackPrebakedL1
  const formatCompactTagsFn = typeof helpers.formatCompactNativeRecallTags === 'function'
    ? helpers.formatCompactNativeRecallTags
    : formatCompactRecallTagsLocal
  const detectCollisionFn = typeof helpers.detectCollisionSpanIds === 'function'
    ? helpers.detectCollisionSpanIds
    : detectCollisionSpanIdsLocal
  const extractSpanIdsFn = typeof helpers.extractAllNativeSpanIds === 'function'
    ? helpers.extractAllNativeSpanIds
    : extractAllSpanIdsLocal
  const computeCutoffFn = typeof helpers.computeDualProtectedCutoffTurn === 'function'
    ? helpers.computeDualProtectedCutoffTurn
    : defaultComputeDualProtectedCutoffTurn

  if (blocks.length === 0 && mainSpans.length === 0 && eras.length === 0) {
    return {
      text: '',
      eraMergeHint: '',
      usedTier2: false,
      tagMode: forceCompactTags ? 'compact' : 'full',
      hasActivatedEra: false,
      hasAncientUnmerged: false,
      anyRecentStarved: false,
      recentK: 0,
      protectedCutoffTurn: 0,
      recentTags: [],
      pendingTags: [],
      eraTags: [],
      recallTags: [],
      recallSpanIds: [],
      collisionSpanIds: new Set(),
      coldLexiconCount: 0,
      dualTrackStats: {
        nonYieldOverflow: false,
        nonYieldOverflowBytes: 0,
        e4e5Degraded: false,
        pendingCondensedCount: 0,
        zone1ABytes: 0,
        zone1BBytes: 0,
        zone1CBytes: 0,
        zone1DBytes: 0,
        coldLexiconCount: 0,
        resurrectedEraCount: 0,
        suppressedOrphanTagCount: 0,
        pinnedCount: 0,
        activeCompanionEraCount: 0,
        supersededByThreadCount: 0,
        staleActiveMovedTo1DCount: 0,
        yieldStepsApplied: [],
      },
    }
  }

  // Step B1.1: Pre-unpack ALL `isL1` blocks unconditionally
  const rawPrebakedL1 = blocks.filter((rb) => rb.isL1)
  const l0Blocks = blocks.filter((rb) => !rb.isL1)
  let unpackedVirtualBlocks = []
  let unpackedOrphanTags = []
  if (rawPrebakedL1.length > 0) {
    const unpackRes = unpackL1Fn(rawPrebakedL1, mainSpans, l0Blocks, [])
    unpackedVirtualBlocks = Array.isArray(unpackRes?.virtualBlocks) ? unpackRes.virtualBlocks : []
    unpackedOrphanTags = Array.isArray(unpackRes?.orphanedRecallTags) ? unpackRes.orphanedRecallTags : []
  }

  const allBaseBlocks = [...unpackedVirtualBlocks, ...l0Blocks]
  const allTagsPool = [
    ...new Set([
      ...(Array.isArray(allRecallTags) ? allRecallTags : []),
      ...unpackedOrphanTags,
      ...blocks.flatMap((rb) => (Array.isArray(rb?.blockTags) ? rb.blockTags : [])),
      ...allBaseBlocks.flatMap((rb) => (Array.isArray(rb?.blockTags) ? rb.blockTags : [])),
    ].map((t) => String(t || '').trim()).filter(Boolean)),
  ]
  const collisionSpanIds = detectCollisionFn(allTagsPool)

  // Compute effectiveCurrentTurn & dual protectedCutoffTurn
  let inferredMaxTurn = 0
  for (const rb of allBaseBlocks) {
    for (const [, hi] of extractBlockTurnIntervalsLocal(rb)) {
      if (hi > inferredMaxTurn) inferredMaxTurn = hi
    }
  }
  for (const ms of mainSpans) {
    const hi = Number(ms?.toTurn) || 0
    if (hi > inferredMaxTurn) inferredMaxTurn = hi
  }
  for (const era of eras) {
    const hi = Number(era?.toTurn) || 0
    if (hi > inferredMaxTurn) inferredMaxTurn = hi
  }
  const effectiveCurrentTurn = Number(currentTurn) > 0
    ? Math.floor(Number(currentTurn))
    : inferredMaxTurn

  const hasExplicitCutoff = (
    protectedCutoffTurn !== undefined
    && protectedCutoffTurn !== null
    && Number.isFinite(Number(protectedCutoffTurn))
  )
  const protectedCutoff = hasExplicitCutoff
    ? Math.max(0, Math.floor(Number(protectedCutoffTurn)))
    : computeCutoffFn({
        currentTurn: effectiveCurrentTurn,
        items: mainSpans.length > 0 ? [...mainSpans, ...allBaseBlocks] : allBaseBlocks,
      })

  // Step B1.2-B1.3: Separate Companion Eras vs legacy Engineering Eras, build canonical timeline
  const companionErasRaw = []
  const engineeringErasRaw = []
  for (const era of eras) {
    const f = Math.floor(Number(era?.fromTurn))
    const t = Math.floor(Number(era?.toTurn))
    if (!Number.isFinite(f) || !Number.isFinite(t) || f < 1 || t <= f || !String(era?.summary || '').trim()) continue
    if (isCompanionEraChapter(era)) {
      companionErasRaw.push({ ...era, fromTurn: f, toTurn: t })
    } else {
      engineeringErasRaw.push({ ...era, fromTurn: f, toTurn: t })
    }
  }

  // Normalized authoritative `mainItems`
  const mainBackedTurnSet = new Set()
  let nextItemId = 1
  const mainItems = mainSpans
    .filter((ms) => {
      const f = Number(ms?.fromTurn)
      const t = Number(ms?.toTurn)
      return Number.isFinite(f) && Number.isFinite(t) && f >= 1 && t >= f && String(ms?.summary || '').trim() !== ''
    })
    .map((ms) => {
      const fromTurn = Math.floor(Number(ms.fromTurn))
      const toTurn = Math.floor(Number(ms.toTurn))
      for (let t = fromTurn; t <= toTurn; t++) mainBackedTurnSet.add(t)
      const cleanSummary = cleanFn(ms.summary).trim()
      const item = {
        id: `main:${nextItemId++}`,
        kind: 'main',
        isFullyMainBacked: true,
        fromTurn,
        toTurn,
        turns: fromTurn === toTurn ? `${fromTurn}` : `${fromTurn}..${toTurn}`,
        topics: Array.isArray(ms.topics) ? ms.topics.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 3) : [],
        summary: cleanSummary,
        cleanSummary,
        recallableTokens: Number(ms.recallableTokens) || parseApproxTokValLocal(ms.approxTokensTag) || 0,
        approxTokensTag: typeof ms.approxTokensTag === 'string' ? ms.approxTokensTag.trim() : '',
        updatedAt: Number(ms.updatedAt) || 0,
        resolvedAt: Number(ms.resolvedAt) || 0,
        resolvedNote: typeof ms.resolvedNote === 'string' ? cleanFn(ms.resolvedNote).trim() : '',
        blockTags: [],
        facetLine: '',
        pinned: ms.pinned === true,
        hasExplicitPinned: typeof ms.pinned === 'boolean',
        companion: typeof ms.companion === 'string' ? cleanFn(ms.companion).trim() : '',
        keywords: Array.isArray(ms.keywords) ? ms.keywords : undefined,
        lifecycle: typeof ms.lifecycle === 'string' ? ms.lifecycle.trim() : '',
        thread: typeof ms.thread === 'string' ? ms.thread.trim() : '',
        cluster: typeof ms.cluster === 'string' ? ms.cluster.trim() : '',
        links: Array.isArray(ms.links) ? ms.links : undefined,
      }
      return item
    })
    .sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))

  const threadLifecycleStates = computeThreadLifecycleStates(mainItems)
  for (const mi of mainItems) {
    const st = threadLifecycleStates.bySpan.get(mi) || {
      threadKey: '',
      isLatestInThread: false,
      supersededByThread: false,
      effectiveLifecycle: '',
    }
    mi.threadKey = st.threadKey
    mi.isLatestInThread = st.isLatestInThread
    mi.supersededByThread = st.supersededByThread
    mi.effectiveLifecycle = st.effectiveLifecycle
    mi.idleGapTurns = Math.max(0, effectiveCurrentTurn - mi.toTurn)
    mi.isStaleActiveFor1D = !mi.supersededByThread && mi.effectiveLifecycle === 'active' && mi.idleGapTurns >= DUAL_TRACK_STALE_ACTIVE_MIN_GAP_TURNS
    mi.isHotActiveFor1B = !mi.supersededByThread && mi.effectiveLifecycle === 'active' && mi.idleGapTurns < DUAL_TRACK_STALE_ACTIVE_MIN_GAP_TURNS
  }

  const pendingItems = []
  const missingLedgerItems = []
  const unbackedItems = []
  const coveredByNonMainTurnSet = new Set()

  const attachTagsAndMetaToMainItems = (rb, ivs, tags) => {
    const matching = mainItems.filter((mi) => ivs.some(([lo, hi]) => lo <= mi.toTurn && hi >= mi.fromTurn))
    if (matching.length === 0) return
    const rbTok = Number(rb?.block?.recallableTokens) || parseApproxTokValLocal(rb?.block?.approxTokensTag) || 0
    for (const mi of matching) {
      const exactMatch = matching.length === 1 && ivs.length === 1 && ivs[0][0] === mi.fromTurn && ivs[0][1] === mi.toTurn
      const hasOutOfBoundsTag = exactMatch && tags.some((rawTg) => {
        const tm = /\bturns:([0-9,.\-]+)/i.exec(String(rawTg ?? ''))
        if (!tm) return false
        const tIvs = parseTurnsIntervalsLocal(tm[1])
        return tIvs.some(([lo, hi]) => lo < mi.fromTurn || hi > mi.toTurn)
      })
      const tagsToAdd = (exactMatch && !hasOutOfBoundsTag)
        ? tags
        : buildSlicedTagsForRange(tags, mi.fromTurn, mi.toTurn, ivs)
      for (const tg of tagsToAdd) {
        if (tg && !mi.blockTags.includes(tg)) mi.blockTags.push(tg)
      }
      if (exactMatch) {
        if (rbTok > mi.recallableTokens) {
          mi.recallableTokens = rbTok
          mi.approxTokensTag = formatApproxTokTagLocal(rbTok) || mi.approxTokensTag
        }
        if (typeof rb?.facetLine === 'string' && rb.facetLine.trim() && !mi.facetLine) {
          mi.facetLine = rb.facetLine.trim()
        }
        if (rb?.block?.pinned === true && !mi.hasExplicitPinned) mi.pinned = true
      }
    }
  }

  for (const rb of allBaseBlocks) {
    const rawLine = String(rb?.line || '').trim()
    if (!rawLine) continue
    const ivs = extractBlockTurnIntervalsLocal(rb)
    const minT = ivs.length > 0 ? Math.min(...ivs.map((iv) => iv[0])) : 0
    const maxT = ivs.length > 0 ? Math.max(...ivs.map((iv) => iv[1])) : 0
    const turnsLabel = String(rb?.block?.turns || '').trim() || (minT > 0 ? (minT === maxT ? `${minT}` : `${minT}..${maxT}`) : '')
    const origin = parseBlockOriginLocal(rb)
    const rbTags = [
      ...new Set([
        ...(Array.isArray(rb?.blockTags) ? rb.blockTags : []),
        ...(Array.isArray(rb?.block?.recallTags) ? rb.block.recallTags : []),
        ...(rb?.block?.recallTag ? [rb.block.recallTag] : []),
        ...(rawLine.match(new RegExp(RECALL_TAG_RE_SOURCE_LOCAL, 'gi')) || []),
      ].map((t) => String(t || '').trim()).filter(Boolean)),
    ]
    const prose = stripBlockShellToProse(rb?.rawLineWithoutFacet || rawLine)

    if (isTombstoneProse(prose)) {
      if (ivs.length > 0 && rbTags.length > 0) attachTagsAndMetaToMainItems(rb, ivs, rbTags)
      continue
    }

    const isMissingLedger = rb?.unpackedMissingLedger === true || rb?.block?.unpackedMissingLedger === true
    if (isMissingLedger) {
      for (const [lo, hi] of ivs) {
        for (let t = lo; t <= hi; t++) coveredByNonMainTurnSet.add(t)
      }
      missingLedgerItems.push({
        id: `missingL1:${nextItemId++}`,
        kind: 'missingLedgerL1',
        isFullyMainBacked: false,
        fromTurn: minT,
        toTurn: maxT,
        turns: turnsLabel,
        line: rawLine,
        cleanSummary: prose,
        blockTags: rbTags,
        pinned: rb?.block?.pinned === true,
        companion: typeof rb?.block?.companion === 'string' ? cleanFn(rb.block.companion).trim() : '',
        rb,
      })
      continue
    }

    if (origin === 'pending') {
      for (const [lo, hi] of ivs) {
        for (let t = lo; t <= hi; t++) coveredByNonMainTurnSet.add(t)
      }
      pendingItems.push({
        id: `pending:${nextItemId++}`,
        kind: 'pending',
        isFullyMainBacked: false,
        fromTurn: minT,
        toTurn: maxT,
        turns: turnsLabel,
        line: rawLine,
        cleanSummary: prose,
        blockTags: rbTags,
        pinned: rb?.block?.pinned === true,
        companion: typeof rb?.block?.companion === 'string' ? cleanFn(rb.block.companion).trim() : '',
        rb,
      })
      continue
    }

    // Check whether 100% of turns in this block are covered by authoritative `mainSpans`
    let allTurnsCoveredByMain = ivs.length > 0
    if (allTurnsCoveredByMain) {
      outer: for (const [lo, hi] of ivs) {
        for (let t = lo; t <= hi; t++) {
          if (!mainBackedTurnSet.has(t)) {
            allTurnsCoveredByMain = false
            break outer
          }
        }
      }
    }

    if (allTurnsCoveredByMain) {
      attachTagsAndMetaToMainItems(rb, ivs, rbTags)
    } else {
      for (const [lo, hi] of ivs) {
        for (let t = lo; t <= hi; t++) coveredByNonMainTurnSet.add(t)
      }
      unbackedItems.push({
        id: `unbacked:${nextItemId++}`,
        kind: 'unbacked',
        isFullyMainBacked: false,
        fromTurn: minT,
        toTurn: maxT,
        turns: turnsLabel,
        line: rawLine,
        cleanSummary: prose,
        blockTags: rbTags,
        pinned: rb?.block?.pinned === true,
        companion: typeof rb?.block?.companion === 'string' ? cleanFn(rb.block.companion).trim() : '',
        rb,
      })
    }
  }

  // Count penetrated engineering Eras & fallback ONLY for ancient Era ranges with ZERO underlying detail
  let resurrectedEraCount = 0
  for (const era of engineeringErasRaw) {
    let anyCoveredByMain = false
    let anyUncovered = false
    for (let t = era.fromTurn; t <= era.toTurn; t++) {
      if (mainBackedTurnSet.has(t)) {
        anyCoveredByMain = true
      } else if (!coveredByNonMainTurnSet.has(t)) {
        anyUncovered = true
      }
    }
    if (anyCoveredByMain) resurrectedEraCount += 1
    if (!anyCoveredByMain && anyUncovered) {
      const tokTag = era.approxTokensTag || formatApproxTokTagLocal(era.recallableTokens)
      const tokPart = tokTag ? ` tok:${tokTag}` : ''
      const topicsPart = Array.isArray(era.topics) && era.topics.length > 0 ? ` topics:${era.topics.join(',')}` : ''
      const cleanEraSum = cleanFn(era.summary).trim()
      const line = `[Era turns:${era.fromTurn}..${era.toTurn}${tokPart}${topicsPart} origin:era] ${cleanEraSum}`
      unbackedItems.push({
        id: `fallbackEra:${nextItemId++}`,
        kind: 'fallbackEra',
        isFullyMainBacked: false,
        fromTurn: era.fromTurn,
        toTurn: era.toTurn,
        turns: `${era.fromTurn}..${era.toTurn}`,
        line,
        cleanSummary: cleanEraSum,
        blockTags: [],
        pinned: false,
        companion: '',
      })
    }
  }

  // Step B2: Zone `1A` Companion Chronicle (Pin Vault + Active Companion Eras + Non-Pin Pool)
  const explicitPinnedRanges = normalizePinnedTurnRanges(pinnedTurnRanges)
  const allTimelineItems = [...mainItems, ...pendingItems, ...missingLedgerItems, ...unbackedItems].sort(
    (a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn) || a.id.localeCompare(b.id),
  )

  const pinnedIntervals = [...explicitPinnedRanges]
  const pinnedItems = []
  const pinnedItemIdSet = new Set()

  for (const it of allTimelineItems) {
    const hitExplicit = it.fromTurn > 0 && it.toTurn >= it.fromTurn && rangeIntersectsIntervals(it.fromTurn, it.toTurn, explicitPinnedRanges)
    if (it.pinned === true || hitExplicit) {
      it.isPinned = true
      pinnedItems.push(it)
      pinnedItemIdSet.add(it.id)
      if (it.fromTurn > 0 && it.toTurn >= it.fromTurn) {
        pinnedIntervals.push([it.fromTurn, it.toTurn])
      }
    } else {
      it.isPinned = false
    }
  }

  // Validate Companion Eras (fresh vs mainSpans + zero intersection with ANY Pin interval)
  const validCompanionErasSorted = companionErasRaw
    .filter((era) => {
      if (rangeIntersectsIntervals(era.fromTurn, era.toTurn, pinnedIntervals)) return false
      const eraTs = Number(era.updatedAt) || 0
      const hasNewerSpan = mainItems.some(
        (mi) => mi.fromTurn <= era.toTurn && mi.toTurn >= era.fromTurn && mi.updatedAt > eraTs,
      )
      return !hasNewerSpan
    })
    .sort((a, b) => ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)) || ((b.toTurn - b.fromTurn) - (a.toTurn - a.fromTurn)))

  const activeCompanionEras = []
  for (const era of validCompanionErasSorted) {
    const overlapsExisting = activeCompanionEras.some(
      (ex) => era.fromTurn <= ex.toTurn && era.toTurn >= ex.fromTurn,
    )
    if (!overlapsExisting) activeCompanionEras.push(era)
  }
  activeCompanionEras.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))

  const pinVaultLines = pinnedItems.map((it) => {
    const tLbl = it.turns || '?'
    const basePin = String(it.cleanSummary || '').replace(/\r?\n+/g, ' ').trim()
    const flatComp = typeof it.companion === 'string'
      ? it.companion.replace(/\r?\n+/g, ' ').replace(/^【陪伴(?:\/互动|互动)?】[：:\s]*/, '').trim()
      : ''
    const pinBody = (flatComp && !basePin.includes(flatComp))
      ? `${basePin} | 【陪伴】${flatComp}`
      : basePin
    return `- [PIN T${tLbl}] ${pinBody}`
  })

  const companionEraPoolItems = activeCompanionEras.map((era, idx) => {
    const cleanSum = cleanFn(era.summary).trim()
    return {
      id: `compEra:${idx}`,
      kind: 'companionEra',
      fromTurn: era.fromTurn,
      toTurn: era.toTurn,
      turns: `${era.fromTurn}..${era.toTurn}`,
      text: `- [T${era.fromTurn}..${era.toTurn}] ${cleanSum}`,
      coveredItemIds: [],
    }
  })

  const nonPinCompanionLines = []
  for (const it of allTimelineItems) {
    if (it.isPinned) continue
    const split = splitDualTrackSummary(it.cleanSummary, it.companion)
    if (!split.companionPart || isPseudoCompanionText(split.companionPart)) continue
    // Check if replaced by an active valid Companion Era
    const coveringEra = it.fromTurn > 0 && it.toTurn >= it.fromTurn
      ? companionEraPoolItems.find((ce) => it.fromTurn >= ce.fromTurn && it.toTurn <= ce.toTurn)
      : null
    if (coveringEra) {
      coveringEra.coveredItemIds.push(it.id)
      continue
    }
    const tLbl = it.turns || '?'
    nonPinCompanionLines.push({
      id: `compLine:${it.id}`,
      kind: 'companionLine',
      fromTurn: it.fromTurn,
      toTurn: it.toTurn,
      turns: tLbl,
      text: `- [T${tLbl}] ${split.companionPart}`,
      sourceItemId: it.id,
    })
  }

  // Render helper for Zone 1A with arbitrary non-Pin cap `(nonPinCapB, nonPinCapC)`
  const renderZone1A = (nonPinCapB = DUAL_TRACK_COMPANION_MAX_BYTES, nonPinCapC = DUAL_TRACK_COMPANION_MAX_CHARS) => {
    const capB = Math.max(0, Math.floor(Number(nonPinCapB) || 0))
    const capC = Number.isFinite(Number(nonPinCapC)) ? Math.max(0, Math.floor(Number(nonPinCapC))) : Infinity
    const keptItemIds = new Set(pinnedItemIdSet)
    const pinBlock = pinVaultLines.join('\n')

    const allNonPin = [...companionEraPoolItems, ...nonPinCompanionLines]
    if (allNonPin.length === 0) {
      return {
        body: pinBlock,
        keptItemIds,
        droppedCount: 0,
        hasChronicleHint: false,
        keptNonPinBytes: 0,
        keptNonPinChars: 0,
        reserveB: 0,
        reserveC: 0,
      }
    }

    const fullNonPinText = allNonPin.map((x) => x.text).join('\n')
    if (fitsDualBudgetLocal(fullNonPinText, capB, capC)) {
      for (const ce of companionEraPoolItems) {
        for (const cid of ce.coveredItemIds) keptItemIds.add(cid)
      }
      for (const cl of nonPinCompanionLines) keptItemIds.add(cl.sourceItemId)
      const body = [pinBlock, fullNonPinText].filter(Boolean).join('\n')
      return {
        body,
        keptItemIds,
        droppedCount: 0,
        hasChronicleHint: false,
        keptNonPinBytes: utf8ByteLenLocal(fullNonPinText),
        keptNonPinChars: fullNonPinText.length,
        reserveB: 0,
        reserveC: 0,
      }
    }

    // Overflow: drop oldest non-Pin lines first (keeping newest lines; companion Eras stay at top if room permits)
    const computeChronicleHint = () => {
      if (nonPinCompanionLines.length === 0 || protectedCutoff <= 0) return ''
      const tenPctCount = Math.max(1, Math.ceil(nonPinCompanionLines.length * 0.1))
      const eligiblePrefix = nonPinCompanionLines.filter((cl) => cl.toTurn > 0 && cl.toTurn <= protectedCutoff)
      if (eligiblePrefix.length === 0) return ''
      let candCount = Math.min(tenPctCount, eligiblePrefix.length)
      let candSlice = eligiblePrefix.slice(0, candCount)
      let cFrom = candSlice[0].fromTurn
      let cTo = candSlice[candSlice.length - 1].toTurn
      while (candCount < eligiblePrefix.length && (cTo - cFrom + 1) < 10 && candCount < 3) {
        candCount += 1
        candSlice = eligiblePrefix.slice(0, candCount)
        cTo = candSlice[candSlice.length - 1].toTurn
      }
      if (cFrom < 1 || cTo < cFrom || cTo > protectedCutoff) return ''
      if ((cTo - cFrom + 1) < 10 && candSlice.length < 3) return ''
      if (rangeIntersectsIntervals(cFrom, cTo, pinnedIntervals)) return ''
      return `> 💡 [陪伴编年史提示] 非 Pin 陪伴池超 40KB，建议下次工具轮将最老陪伴段 turns:${cFrom}..${cTo} 仿 Era 以「【陪伴编年史】」前缀写入 era_spans 归并。`
    }

    const rawHintLine = computeChronicleHint()
    const MAX_POINTER_RESERVE_B = 120
    const MAX_POINTER_RESERVE_C = 88
    const rawHintB = rawHintLine ? utf8ByteLenLocal(rawHintLine) + 1 : 0
    const rawHintC = rawHintLine ? rawHintLine.length + 1 : 0
    let effectiveHintLine = (
      rawHintLine
      && capB >= (MAX_POINTER_RESERVE_B + rawHintB)
      && (!Number.isFinite(capC) || capC >= (MAX_POINTER_RESERVE_C + rawHintC))
    )
      ? rawHintLine
      : ''
    const hintB = effectiveHintLine ? utf8ByteLenLocal(effectiveHintLine) + 1 : 0
    const hintC = effectiveHintLine ? effectiveHintLine.length + 1 : 0
    const availLinesB = Math.max(0, capB - MAX_POINTER_RESERVE_B - hintB)
    const availLinesC = Number.isFinite(capC) ? Math.max(0, capC - MAX_POINTER_RESERVE_C - hintC) : Infinity

    // Eviction order: ALWAYS retain newest raw non-Pin companion lines FIRST;
    // only retain active Companion Eras (newest -> oldest) when room remains after keeping raw companion lines.
    // Final assembly still places retained Companion Eras at the top of the non-Pin section.
    const keptRawLines = []
    let usedB = 0
    let usedC = 0
    for (let idx = nonPinCompanionLines.length - 1; idx >= 0; idx--) {
      const entry = nonPinCompanionLines[idx]
      const addB = (keptRawLines.length > 0 ? 1 : 0) + utf8ByteLenLocal(entry.text)
      const addC = (keptRawLines.length > 0 ? 1 : 0) + entry.text.length
      if (usedB + addB <= availLinesB && usedC + addC <= availLinesC) {
        keptRawLines.unshift(entry)
        usedB += addB
        usedC += addC
      } else {
        break
      }
    }

    const keptEras = []
    if (keptRawLines.length === nonPinCompanionLines.length) {
      for (let idx = companionEraPoolItems.length - 1; idx >= 0; idx--) {
        const entry = companionEraPoolItems[idx]
        const addB = ((keptRawLines.length > 0 || keptEras.length > 0) ? 1 : 0) + utf8ByteLenLocal(entry.text)
        const addC = ((keptRawLines.length > 0 || keptEras.length > 0) ? 1 : 0) + entry.text.length
        if (usedB + addB <= availLinesB && usedC + addC <= availLinesC) {
          keptEras.unshift(entry)
          usedB += addB
          usedC += addC
        } else {
          break
        }
      }
    }

    const buildPointerLineForKept = (keptList) => {
      const keptSet = new Set(keptList)
      const droppedList = allNonPin.filter((x) => !keptSet.has(x))
      const visTurns = new Set()
      for (const pi of pinnedItems) {
        for (let t = pi.fromTurn; t <= pi.toTurn; t++) visTurns.add(t)
      }
      let firstKeptTurn = Infinity
      for (const entry of keptList) {
        if (entry.fromTurn > 0 && entry.toTurn >= entry.fromTurn) {
          if (entry.fromTurn < firstKeptTurn) firstKeptTurn = entry.fromTurn
          for (let t = entry.fromTurn; t <= entry.toTurn; t++) visTurns.add(t)
        }
      }
      const droppedNumsSet = new Set()
      for (const entry of droppedList) {
        if (entry.fromTurn > 0 && entry.toTurn >= entry.fromTurn) {
          for (let t = entry.fromTurn; t <= entry.toTurn; t++) {
            if (!visTurns.has(t)) droppedNumsSet.add(t)
          }
        }
      }
      const droppedTurnNums = [...droppedNumsSet].sort((a, b) => a - b)
      let droppedRangeStr = formatCompactTurnNumsLocal(droppedTurnNums)
      const segCount = droppedRangeStr ? droppedRangeStr.split(',').length : 0
      // O(1) bounded `@turn` pointer: fold fragmented ranges (>36 chars or >4 segments) to `min..max` strictly `< firstKeptTurn`
      if (droppedTurnNums.length > 0 && (droppedRangeStr.length > 36 || segCount > 4)) {
        const preKept = Number.isFinite(firstKeptTurn)
          ? droppedTurnNums.filter((t) => t < firstKeptTurn)
          : droppedTurnNums
        const effNums = preKept.length > 0 ? preKept : droppedTurnNums
        const minDropped = effNums[0]
        const maxDropped = effNums[effNums.length - 1]
        droppedRangeStr = minDropped === maxDropped ? `${minDropped}` : `${minDropped}..${maxDropped}`
      }
      const line = droppedRangeStr
        ? `> 远古陪伴原文指针: @turn:${droppedRangeStr}（可用 context_recall 无损查阅）`
        : ''
      return { line, droppedCount: droppedList.length }
    }

    let keptNonPin = [...keptEras, ...keptRawLines]
    let ptrInfo = buildPointerLineForKept(keptNonPin)
    let pointerLine = ptrInfo.line
    const buildNonPinJoined = () => [...keptNonPin.map((x) => x.text), pointerLine, effectiveHintLine].filter(Boolean).join('\n')
    let nonPinText = buildNonPinJoined()

    // Exact measured-byte budget enforcement: trim oldest kept items if needed, then omit hintLine, then pointerLine when capB/capC <= 0
    while (keptNonPin.length > 0 && !fitsDualBudgetLocal(nonPinText, capB, capC)) {
      if (keptEras.length > 0) keptEras.shift()
      else keptRawLines.shift()
      keptNonPin = [...keptEras, ...keptRawLines]
      ptrInfo = buildPointerLineForKept(keptNonPin)
      pointerLine = ptrInfo.line
      nonPinText = buildNonPinJoined()
    }
    if (!fitsDualBudgetLocal(nonPinText, capB, capC) && effectiveHintLine) {
      effectiveHintLine = ''
      nonPinText = buildNonPinJoined()
    }
    if (!fitsDualBudgetLocal(nonPinText, capB, capC) && pointerLine) {
      pointerLine = ''
      nonPinText = buildNonPinJoined()
    }

    for (const entry of keptNonPin) {
      if (entry.kind === 'companionEra') {
        for (const cid of entry.coveredItemIds) keptItemIds.add(cid)
      } else if (entry.sourceItemId) {
        keptItemIds.add(entry.sourceItemId)
      }
    }

    const keptText = keptNonPin.map((x) => x.text).join('\n')
    const actualUsedB = keptText ? utf8ByteLenLocal(keptText) : 0
    const actualUsedC = keptText.length
    const actualReserveB = (pointerLine ? utf8ByteLenLocal(pointerLine) + 1 : 0)
      + (effectiveHintLine ? utf8ByteLenLocal(effectiveHintLine) + 1 : 0)
    const actualReserveC = (pointerLine ? pointerLine.length + 1 : 0)
      + (effectiveHintLine ? effectiveHintLine.length + 1 : 0)
    const parts = [pinBlock, nonPinText].filter(Boolean)
    return {
      body: parts.join('\n'),
      keptItemIds,
      droppedCount: ptrInfo.droppedCount,
      hasChronicleHint: Boolean(effectiveHintLine),
      keptNonPinBytes: actualUsedB,
      keptNonPinChars: actualUsedC,
      reserveB: actualReserveB,
      reserveC: actualReserveC,
    }
  }

  let zone1ARes = renderZone1A(DUAL_TRACK_COMPANION_MAX_BYTES, DUAL_TRACK_COMPANION_MAX_CHARS)

  // Step B3 & B6.3: Mandatory Tier-1 `1B` blocks (`pending` w/ 40KB/30Kc soft cap + `missingLedgerL1` + `unbacked`)
  const sortedPendingDesc = [...pendingItems].sort((a, b) => (b.toTurn - a.toTurn) || (b.fromTurn - a.fromTurn))
  const pendingRenderedMap = new Map()
  let pendingUsedB = 0
  let pendingUsedC = 0
  let pendingCondensedCount = 0

  for (const pItem of sortedPendingDesc) {
    const lB = utf8ByteLenLocal(pItem.line) + 1
    const lC = pItem.line.length + 1
    if (pendingUsedB + lB <= DUAL_TRACK_PENDING_SOFT_CAP_BYTES && pendingUsedC + lC <= DUAL_TRACK_PENDING_SOFT_CAP_CHARS) {
      pendingRenderedMap.set(pItem.id, pItem.line)
      pendingUsedB += lB
      pendingUsedC += lC
    } else {
      const tLbl = pItem.turns || '?'
      const tagsStr = pItem.blockTags.length > 0
        ? ` ${formatCompactTagsFn(pItem.blockTags, { collisionSpanIds })}`
        : ''
      const condensed = `[Compact turns:${tLbl} origin:pending] [待主模型回填 turns:${tLbl}: 请在下次工具轮顺手传 turns: "auto" 调 context_compact 覆写为 origin:main]${tagsStr}`
      pendingRenderedMap.set(pItem.id, condensed)
      pendingCondensedCount += 1
    }
  }

  const mandatory1BEntries = [
    ...pendingItems.map((it) => ({
      fromTurn: it.fromTurn,
      toTurn: it.toTurn,
      id: it.id,
      kind: 'pending',
      line: pendingRenderedMap.get(it.id) || it.line,
      blockTags: it.blockTags,
    })),
    ...missingLedgerItems.map((it) => ({
      fromTurn: it.fromTurn,
      toTurn: it.toTurn,
      id: it.id,
      kind: 'missingLedgerL1',
      line: it.line,
      blockTags: it.blockTags,
    })),
    ...unbackedItems.map((it) => ({
      fromTurn: it.fromTurn,
      toTurn: it.toTurn,
      id: it.id,
      kind: it.kind,
      line: it.line,
      blockTags: it.blockTags,
    })),
  ]

  const formatMainHotBlockLine = (item, kept1AIds, useCompactTags) => {
    const stripTail = kept1AIds.has(item.id)
    const denoised = denoiseMainBackedEngineeringProse(item.cleanSummary, { stripCompanionTail: stripTail })
    const tokTag = item.approxTokensTag || formatApproxTokTagLocal(item.recallableTokens)
    const tokPart = tokTag ? ` tok:${tokTag}` : ''
    const topicsPart = item.topics.length > 0 ? ` topics:${item.topics.join(',')}` : ''
    const facetPart = item.facetLine && !denoised.includes(item.facetLine) ? ` ${item.facetLine}` : ''
    const tagsStr = item.blockTags.length > 0
      ? (useCompactTags ? formatCompactTagsFn(item.blockTags, { collisionSpanIds }) : item.blockTags.join(' '))
      : ''
    const tagsPart = tagsStr ? ` ${tagsStr}` : ''
    return `[Compact turns:${item.turns}${tokPart}${topicsPart} origin:main] ${denoised}${facetPart}${tagsPart}`
  }

  // Stage 2: Decouple 1B candidate pool into eligible (`!supersededByThread && !isStaleActiveFor1D`) vs superseded fallback.
  // Contiguous-recent gate: once a non-active block misses budget/cap, close `contiguousRecentOpen` so ancient tiny blocks are NEVER cherry-picked.
  const eligible1BDesc = [...mainItems]
    .filter((mi) => !mi.supersededByThread && !mi.isStaleActiveFor1D)
    .sort((a, b) => (b.toTurn - a.toTurn) || (b.fromTurn - a.fromTurn))
  const supersededFallbackDesc = [...mainItems]
    .filter((mi) => mi.supersededByThread)
    .sort((a, b) => (b.toTurn - a.toTurn) || (b.fromTurn - a.fromTurn))
  const hotMainSelected = []
  let hotMainUsedB = 0
  let hotMainUsedC = 0
  let contiguousRecentOpen = true
  let remainingActiveCount = eligible1BDesc.reduce((acc, mi) => acc + (mi.isHotActiveFor1B ? 1 : 0), 0)

  for (const mi of eligible1BDesc) {
    const isActive = mi.isHotActiveFor1B
    if (!contiguousRecentOpen && !isActive) {
      if (remainingActiveCount <= 0) break
      continue
    }
    if (isActive) remainingActiveCount -= 1

    const line = formatMainHotBlockLine(mi, zone1ARes.keptItemIds, forceCompactTags)
    const addB = (hotMainSelected.length > 0 ? 1 : 0) + utf8ByteLenLocal(line)
    const addC = (hotMainSelected.length > 0 ? 1 : 0) + line.length
    const mustKeepFloor = hotMainSelected.length < DUAL_TRACK_HOT_ZONE_MIN_BLOCKS
    const fitsBudget = hotMainUsedB + addB <= DUAL_TRACK_HOT_ZONE_MAX_BYTES && hotMainUsedC + addC <= DUAL_TRACK_HOT_ZONE_MAX_CHARS

    if (contiguousRecentOpen) {
      const underCountCap = hotMainSelected.length < DUAL_TRACK_HOT_ZONE_MAX_BLOCKS || isActive
      if (mustKeepFloor || (underCountCap && fitsBudget)) {
        hotMainSelected.push(mi)
        hotMainUsedB += addB
        hotMainUsedC += addC
      } else {
        if (!isActive) contiguousRecentOpen = false
        if (!contiguousRecentOpen && remainingActiveCount <= 0) break
      }
    } else if (isActive && fitsBudget) {
      hotMainSelected.push(mi)
      hotMainUsedB += addB
      hotMainUsedC += addC
    }
    if (!contiguousRecentOpen && remainingActiveCount <= 0) break
  }

  // Single-thread session minFewShot=4 refill strictly from supersededFallbackDesc within budget (NEVER refill isStaleActiveFor1D)
  if (hotMainSelected.length < DUAL_TRACK_HOT_ZONE_MIN_BLOCKS && supersededFallbackDesc.length > 0) {
    for (const mi of supersededFallbackDesc) {
      if (hotMainSelected.length >= DUAL_TRACK_HOT_ZONE_MIN_BLOCKS) break
      const line = formatMainHotBlockLine(mi, zone1ARes.keptItemIds, forceCompactTags)
      const addB = (hotMainSelected.length > 0 ? 1 : 0) + utf8ByteLenLocal(line)
      const addC = (hotMainSelected.length > 0 ? 1 : 0) + line.length
      const fitsBudget = hotMainUsedB + addB <= DUAL_TRACK_HOT_ZONE_MAX_BYTES && hotMainUsedC + addC <= DUAL_TRACK_HOT_ZONE_MAX_CHARS
      if (fitsBudget || hotMainSelected.length === 0) {
        hotMainSelected.push(mi)
        hotMainUsedB += addB
        hotMainUsedC += addC
      }
    }
  }

  // Keep `hotMainItems` sorted chronologically asc (`[0]` is oldest movable hot block!)
  let hotMainItems = [...hotMainSelected].sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
  const hotIdSetInit = new Set(hotMainItems.map((x) => x.id))
  let coldMainItems = mainItems.filter((x) => !hotIdSetInit.has(x.id))

  // Step B4: Zone `1C` Engineering Keyword Lexicon (only `coldMainItems`, same-cluster polarity synced from `mainItems`)
  let lexWallOpts = {
    softTargetBytes: DEFAULT_LEXICON_SOFT_TARGET_BYTES,
    maxBytes: DEFAULT_LEXICON_WALL_MAX_BYTES,
    maxChars: DEFAULT_LEXICON_WALL_MAX_CHARS,
    pointerOnly: false,
  }
  const buildZone1C = (spansForLex, wallOpts) => {
    if (!Array.isArray(spansForLex) || spansForLex.length === 0) {
      return { text: '', coldTermCount: 0, totalTermCount: 0, pointerOnly: false }
    }
    const idx = buildEngineeringLexiconIndex({ mainSpans: spansForLex, polarityAuthoritySpans: mainItems })
    return renderLexiconWall(idx, recallStats ? { ...wallOpts, recallStats } : wallOpts)
  }
  let zone1CRes = buildZone1C(coldMainItems, lexWallOpts)

  // Step B5: Zone `1D` Stale Unresolved Reminder (`!supersededByThread && effectiveLifecycle === 'active' && gap >= 60`)
  const stripLeadingPolarityAndTags = (raw) => String(raw ?? '')
    .replace(/^(?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+/i, '')
    .replace(/^(?:【(?:工程|陪伴(?:\/互动|互动)?)】\s*)+/, '')
    .replace(/^(?:[✅❌📌][\uFE0E\uFE0F]*\s*)+/u, '')
    .replace(/\s+/g, ' ')
    .trim()

  const allStaleActive = mainItems
    .filter((mi) => mi.isStaleActiveFor1D)
    .sort((a, b) => (a.toTurn - b.toTurn) || (a.fromTurn - b.fromTurn))
    .map((mi) => {
      const label = mi.threadKey
        || normalizeStructuredSlug(mi.cluster, 48)
        || mi.topics[0]
        || Array.from(stripLeadingPolarityAndTags(mi.cleanSummary)).slice(0, 28).join('')
      const clearHint = mi.threadKey ? `thread:"${mi.threadKey}"` : `turns:"${mi.turns}"`
      const detailLine = `- [T${mi.toTurn}] ${label}（已沉寂 ${mi.idleGapTurns} 轮；核销 ${clearHint}，建议向用户确认：转入总待办 / 结案归档 / 拾起）`
      return { mi, label, clearHint, detailLine }
    })

  const buildZone1DOverflowEntry = (hiddenItems, maxBytes = 160) => {
    const list = Array.isArray(hiddenItems) ? hiddenItems : []
    const n = list.length
    if (n <= 0) return ''
    const maxKeys = Math.min(3, n)
    for (let k = maxKeys; k >= 1; k -= 1) {
      const keys = list.slice(0, k).map((x) => x.clearHint).join(', ')
      const more = n > k ? '…' : ''
      const cand = `- [另有 ${n} 条陈旧未决: ${keys}${more} | resolve_threads]`
      if (utf8ByteLenLocal(cand) <= maxBytes) return cand
    }
    return `- [另有 ${n} 条陈旧未决 | resolve_threads]`
  }

  const buildZone1DLines = (detailCount) => {
    if (allStaleActive.length === 0) return []
    const dc = Math.max(0, Math.min(detailCount, Math.min(DUAL_TRACK_STALE_ACTIVE_MAX_LINES, allStaleActive.length)))
    const lines = allStaleActive.slice(0, dc).map((x) => x.detailLine)
    if (allStaleActive.length > dc) {
      lines.push(buildZone1DOverflowEntry(allStaleActive.slice(dc), 160))
    }
    return lines
  }

  let zone1DDetailCount = Math.min(DUAL_TRACK_STALE_ACTIVE_MAX_LINES, allStaleActive.length)
  let zone1DLines = buildZone1DLines(zone1DDetailCount)

  // Step B7: Build backfill `span -> turnIntervals` map for anchor reachability suppression
  const backfillSpanTurnsMap = new Map()
  for (const e of bfEntries) {
    const ivs = parseTurnsIntervalsLocal(e?.turns)
    if (ivs.length === 0) continue
    const ids = extractSpanIdsFn([e?.span ? `@span:${String(e.span).replace(/^@span:/i, '')}` : '', e?.recallTag || ''])
    for (const id of ids) {
      const key = id.toUpperCase()
      const prev = backfillSpanTurnsMap.get(key) || []
      backfillSpanTurnsMap.set(key, [...prev, ...ivs])
    }
  }

  const missingLedgerRequiredTags = new Set(missingLedgerItems.flatMap((it) => it.blockTags))

  const buildZone1BBody = (useCompactTags) => {
    const hotEntries = hotMainItems.map((mi) => ({
      fromTurn: mi.fromTurn,
      toTurn: mi.toTurn,
      id: mi.id,
      kind: 'main',
      line: formatMainHotBlockLine(mi, zone1ARes.keptItemIds, useCompactTags),
      blockTags: mi.blockTags,
    }))
    const combined = [...mandatory1BEntries, ...hotEntries].sort(
      (a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn) || a.id.localeCompare(b.id),
    )
    return combined.map((x) => x.line).filter(Boolean).join('\n')
  }

  const computeOrphanLine = (bodyWithoutOrphan, useCompactTags) => {
    const presentSpanIdsUpper = new Set(extractSpanIdsFn(bodyWithoutOrphan).map((id) => id.toUpperCase()))
    const presentTagStrings = new Set(
      (bodyWithoutOrphan.match(new RegExp(RECALL_TAG_RE_SOURCE_LOCAL, 'gi')) || []).map((t) => t.trim()),
    )
    // Track per-spanId turn coverage already emitted in `bodyWithoutOrphan` so 1-to-N split parent tags
    // (e.g. `@span:S1-8 turns:1..4` replaced by `turns:1..2` + `turns:3..4`) never leak as ghost orphans.
    const presentSpanTurnsMap = new Map()
    for (const tagStr of presentTagStrings) {
      for (const m of tagStr.matchAll(new RegExp(NATIVE_SPAN_WITH_TURNS_RE_LOCAL.source, 'gi'))) {
        const sidUpper = `@span:${m[1]}`.toUpperCase()
        const turnsPart = String(m[2] || '').trim()
        if (!turnsPart) {
          presentSpanTurnsMap.set(sidUpper, 'ALL')
        } else if (presentSpanTurnsMap.get(sidUpper) !== 'ALL') {
          let tSet = presentSpanTurnsMap.get(sidUpper)
          if (!tSet) {
            tSet = new Set()
            presentSpanTurnsMap.set(sidUpper, tSet)
          }
          for (const [lo, hi] of parseTurnsIntervalsLocal(turnsPart)) {
            for (let t = lo; t <= hi; t++) tSet.add(t)
          }
        }
      }
    }
    const keptOrphans = []
    let suppressedCount = 0

    for (const rawTag of allTagsPool) {
      const tag = String(rawTag || '').trim()
      if (!tag) continue

      const isMissingLedgerProtected = missingLedgerRequiredTags.has(tag)
      const isRangedTag = /\bturns:[0-9,.\-]+/i.test(tag)
      const tagSpanIds = extractSpanIdsFn(tag)

      // Check if tag is already emitted verbatim or subsumed by emitted slices in rendered body
      if (isRangedTag) {
        if (presentTagStrings.has(tag)) continue
        const turnsMCheck = /\bturns:([0-9,.\-]+)/i.exec(tag)
        if (turnsMCheck && tagSpanIds.length === 1) {
          const emittedForSpan = presentSpanTurnsMap.get(tagSpanIds[0].toUpperCase())
          if (emittedForSpan === 'ALL') continue
          if (emittedForSpan instanceof Set) {
            const ivsCheck = parseTurnsIntervalsLocal(turnsMCheck[1])
            if (ivsCheck.length > 0) {
              let allInEmitted = true
              outerEmit: for (const [lo, hi] of ivsCheck) {
                for (let t = lo; t <= hi; t++) {
                  if (!emittedForSpan.has(t)) {
                    allInEmitted = false
                    break outerEmit
                  }
                }
              }
              if (allInEmitted) continue
            }
          }
        }
      } else if (tagSpanIds.length > 0) {
        if (tagSpanIds.every((id) => presentSpanIdsUpper.has(id.toUpperCase()))) continue
      } else if (presentTagStrings.has(tag) || bodyWithoutOrphan.includes(tag)) {
        continue
      }

      // Missing-ledger L1 tags whose body wasn't preserved MUST NEVER be suppressed
      if (isMissingLedgerProtected) {
        keptOrphans.push(tag)
        continue
      }

      // Suppress ONLY if exact turn intervals resolve AND 100% of turns are covered by `mainSpans` (or emitted same-span slices)
      let resolvedIvs = []
      let resolvable = false
      const turnsM = /\bturns:([0-9,.\-]+)/i.exec(tag)
      if (turnsM) {
        resolvedIvs = parseTurnsIntervalsLocal(turnsM[1])
        resolvable = resolvedIvs.length > 0
      } else if (tagSpanIds.length > 0) {
        resolvable = true
        for (const sid of tagSpanIds) {
          const ivs = backfillSpanTurnsMap.get(sid.toUpperCase())
          if (!ivs || ivs.length === 0) {
            resolvable = false
            break
          }
          resolvedIvs.push(...ivs)
        }
      }

      if (resolvable && resolvedIvs.length > 0) {
        const emittedForSingleSpan = tagSpanIds.length === 1 ? presentSpanTurnsMap.get(tagSpanIds[0].toUpperCase()) : null
        let allBacked = true
        outer: for (const [lo, hi] of resolvedIvs) {
          for (let t = lo; t <= hi; t++) {
            const inEmitted = emittedForSingleSpan === 'ALL' || (emittedForSingleSpan instanceof Set && emittedForSingleSpan.has(t))
            if (!mainBackedTurnSet.has(t) && !inEmitted) {
              allBacked = false
              break outer
            }
          }
        }
        if (allBacked) {
          suppressedCount += 1
          continue
        }
      }

      keptOrphans.push(tag)
    }

    if (keptOrphans.length === 0) {
      return { orphanLine: '', suppressedCount }
    }
    const anchorStr = useCompactTags
      ? formatCompactTagsFn(keptOrphans, { collisionSpanIds })
      : [...new Set(keptOrphans)].join(' ')
    return {
      orphanLine: anchorStr ? `Earlier recall anchors: ${anchorStr}` : '',
      suppressedCount,
    }
  }

  let useCompactTagsNow = forceCompactTags === true

  const assembleFull = () => {
    const sec1A = zone1ARes.body ? `### 1A. 陪伴专属长卷\n${zone1ARes.body}` : ''
    const sec1BBody = buildZone1BBody(useCompactTagsNow)
    const sec1B = sec1BBody ? `### 1B. 工程热区\n${sec1BBody}` : ''
    const sec1C = zone1CRes.text ? `### 1C. 工程关键词库\n${zone1CRes.text}` : ''
    const sec1D = zone1DLines.length > 0 ? `### 1D. 陈旧未决提醒条\n${zone1DLines.join('\n')}` : ''

    const zonesText = [sec1A, sec1B, sec1C, sec1D].filter(Boolean).join('\n\n')
    const { orphanLine, suppressedCount } = computeOrphanLine(zonesText, useCompactTagsNow)
    // Fixed position: single top line `Earlier recall anchors:` right after `## 1` and BEFORE `### 1A.`
    const fullText = [orphanLine, sec1A, sec1B, sec1C, sec1D].filter(Boolean).join('\n\n')
    return {
      fullText,
      orphanLine,
      suppressedCount,
      sec1A,
      sec1B,
      sec1C,
      sec1D,
    }
  }

  let assembled = assembleFull()
  const yieldStepsApplied = []

  // Step B6: Deterministic 4-level cross-zone budget arbitration
  if (!fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
    useCompactTagsNow = true
    assembled = assembleFull()
  }

  if (!fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
    // Compute fixed non-yielding base cost (Pin + mandatory 1B + min1DSec + orphanLine + section headers)
    const pinOnlySec = pinVaultLines.length > 0 ? `### 1A. 陪伴专属长卷\n${pinVaultLines.join('\n')}` : ''
    const mand1BText = mandatory1BEntries.map((x) => x.line).filter(Boolean).join('\n')
    const mand1BSec = mand1BText ? `### 1B. 工程热区\n${mand1BText}` : ''
    const min1DSec = allStaleActive.length > 0
      ? `### 1D. 陈旧未决提醒条\n${buildZone1DOverflowEntry(allStaleActive, 160)}`
      : ''
    const fixedShell = [assembled.orphanLine, pinOnlySec, mand1BSec, min1DSec].filter(Boolean).join('\n\n')
    const fixedB = utf8ByteLenLocal(fixedShell) + 64
    const fixedC = fixedShell.length + 48
    const dynB = limB - fixedB
    const dynC = Number.isFinite(limC) ? (limC - fixedC) : Infinity

    // Yield Level 1: Shrink `1C` wall to floor `3KB / 2.2Kc` (hold floor when `dynB > 0 && dynC > 0`;
    // only switch to `pointerOnly: true` immediately when `dynB <= 0 || dynC <= 0`, or as L4+ fallback).
    if (dynB <= 0 || dynC <= 0) {
      lexWallOpts = { ...lexWallOpts, pointerOnly: true }
      if (zone1CRes.text && !fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
        zone1CRes = buildZone1C(coldMainItems, lexWallOpts)
        assembled = assembleFull()
        yieldStepsApplied.push('L1:1C-pointer')
      }
    } else if (zone1CRes.text && !fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
      const overB = Math.max(0, utf8ByteLenLocal(assembled.fullText) - limB)
      const overC = Number.isFinite(limC) ? Math.max(0, assembled.fullText.length - limC) : 0
      const cur1CB = utf8ByteLenLocal(zone1CRes.text)
      const cur1CC = zone1CRes.text.length
      const target1CB = Math.max(DEFAULT_LEXICON_FLOOR_BYTES, cur1CB - overB - 64)
      const target1CC = Number.isFinite(limC)
        ? Math.max(DEFAULT_LEXICON_FLOOR_CHARS, cur1CC - overC - 48)
        : DEFAULT_LEXICON_WALL_MAX_CHARS
      lexWallOpts = {
        softTargetBytes: target1CB,
        maxBytes: target1CB,
        maxChars: target1CC,
        pointerOnly: false,
      }
      zone1CRes = buildZone1C(coldMainItems, lexWallOpts)
      assembled = assembleFull()
      yieldStepsApplied.push('L1:1C-floor')
    }

    // Yield Level 2: Progressively tighten `1A` non-Pin oldest segment until budget fits or 1A non-Pin is truly exhausted (never touch Pin Vault!)
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
      const nonPinCount = companionEraPoolItems.length + nonPinCompanionLines.length
      if (nonPinCount > 0) {
        const pinBlockText = pinVaultLines.join('\n')
        const pinRawB = pinBlockText ? utf8ByteLenLocal(pinBlockText) : 0
        const pinRawC = pinBlockText ? pinBlockText.length : 0
        const measureCurNonPin = (bodyStr) => {
          if (!bodyStr || bodyStr.length <= pinRawC) return { b: 0, c: 0 }
          return {
            b: Math.max(0, utf8ByteLenLocal(bodyStr) - (pinRawB > 0 ? pinRawB + 1 : 0)),
            c: Math.max(0, bodyStr.length - (pinRawC > 0 ? pinRawC + 1 : 0)),
          }
        }
        const initNP = measureCurNonPin(zone1ARes.body)
        let curCapB = initNP.b
        let curCapC = Number.isFinite(limC) ? initNP.c : Infinity
        let l2Steps = 0
        const MAX_L2_ITERS = Math.max(16, nonPinCount + 4)
        while (
          l2Steps < MAX_L2_ITERS
          && !fitsDualBudgetLocal(assembled.fullText, limB, limC)
          && (curCapB > 0 || (Number.isFinite(curCapC) && curCapC > 0))
        ) {
          const curNP = measureCurNonPin(zone1ARes.body)
          if (zone1ARes.droppedCount >= nonPinCount && curNP.b === 0 && curNP.c === 0) break

          const overB = Math.max(0, utf8ByteLenLocal(assembled.fullText) - limB)
          const overC = Number.isFinite(limC) ? Math.max(0, assembled.fullText.length - limC) : 0

          let nextCapB = curCapB
          if (overB > 0 && curCapB > 0) {
            const rawNextB = zone1ARes.droppedCount === 0
              ? (curNP.b - overB - 32)
              : (zone1ARes.keptNonPinBytes > 0
                  ? (() => {
                      const desiredAvailB = Math.max(0, zone1ARes.keptNonPinBytes - overB - 32)
                      return desiredAvailB > 0 ? (desiredAvailB + zone1ARes.reserveB) : Math.max(0, curNP.b - overB - 32)
                    })()
                  : Math.max(0, curNP.b - overB - 32))
            nextCapB = Math.max(0, Math.min(curCapB - 1, rawNextB))
          }

          let nextCapC = curCapC
          if (Number.isFinite(limC) && overC > 0 && curCapC > 0) {
            const rawNextC = zone1ARes.droppedCount === 0
              ? (curNP.c - overC - 24)
              : (zone1ARes.keptNonPinChars > 0
                  ? (() => {
                      const desiredAvailC = Math.max(0, zone1ARes.keptNonPinChars - overC - 24)
                      return desiredAvailC > 0 ? (desiredAvailC + zone1ARes.reserveC) : Math.max(0, curNP.c - overC - 24)
                    })()
                  : Math.max(0, curNP.c - overC - 24))
            nextCapC = Math.max(0, Math.min(curCapC - 1, rawNextC))
          }

          if (nextCapB === curCapB && nextCapC === curCapC) break
          const prevBody = zone1ARes.body
          const prevDropped = zone1ARes.droppedCount
          zone1ARes = renderZone1A(nextCapB, nextCapC)
          assembled = assembleFull()
          curCapB = nextCapB
          curCapC = nextCapC
          l2Steps += 1
          if (
            zone1ARes.body === prevBody
            && zone1ARes.droppedCount === prevDropped
            && curCapB === 0
            && (!Number.isFinite(curCapC) || curCapC === 0)
          ) {
            break
          }
        }
        if (l2Steps > 0) {
          yieldStepsApplied.push(l2Steps > 1 ? `L2:1A-nonPin(${l2Steps})` : 'L2:1A-nonPin')
        }
      }
    }

    // Yield Level 3: Migrate oldest non-pending `1B` hot blocks whole into `1C` (floor 4, or 0 when `dynB <= 0 || dynC <= 0`)
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC) && hotMainItems.length > 0) {
      if (!lexWallOpts.pointerOnly && (lexWallOpts.maxBytes > DEFAULT_LEXICON_FLOOR_BYTES || lexWallOpts.maxChars > DEFAULT_LEXICON_FLOOR_CHARS)) {
        lexWallOpts = {
          softTargetBytes: DEFAULT_LEXICON_FLOOR_BYTES,
          maxBytes: DEFAULT_LEXICON_FLOOR_BYTES,
          maxChars: DEFAULT_LEXICON_FLOOR_CHARS,
          pointerOnly: false,
        }
      }
      const minFloor = (dynB <= 0 || dynC <= 0) ? 0 : DUAL_TRACK_HOT_ZONE_MIN_BLOCKS
      let migrated = 0
      while (hotMainItems.length > minFloor && !fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
        const oldestHot = hotMainItems.shift()
        if (!oldestHot) break
        coldMainItems = [...coldMainItems, oldestHot].sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
        zone1CRes = buildZone1C(coldMainItems, lexWallOpts)
        assembled = assembleFull()
        migrated += 1
      }
      if (migrated > 0) yieldStepsApplied.push(`L3:1B-to-1C(${migrated})`)
    }

    // Yield Level 4: Dynamically rebuild `1D` down to detailCount=0 (always retaining <=160B bounded overflow entry!)
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC) && zone1DDetailCount > 0) {
      let dropped1D = 0
      while (zone1DDetailCount > 0 && !fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
        zone1DDetailCount -= 1
        zone1DLines = buildZone1DLines(zone1DDetailCount)
        assembled = assembleFull()
        dropped1D += 1
      }
      if (dropped1D > 0) yieldStepsApplied.push(`L4:1D(${dropped1D})`)
    }

    // Final Fallback after L1 -> L2 -> L3 -> L4: if still over budget and 1C is not yet pointerOnly, collapse 1C to 1-line pointer
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC) && zone1CRes.text && !lexWallOpts.pointerOnly) {
      lexWallOpts = { ...lexWallOpts, pointerOnly: true }
      zone1CRes = buildZone1C(coldMainItems, lexWallOpts)
      assembled = assembleFull()
      yieldStepsApplied.push('L4+:1C-pointer')
    }

    // Yield Level 5: Migrate remaining `hotMainItems` (from 4 -> 0) into `coldMainItems` keeping `lexWallOpts.pointerOnly = true`
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC) && hotMainItems.length > 0) {
      if (!lexWallOpts.pointerOnly) {
        lexWallOpts = { ...lexWallOpts, pointerOnly: true }
      }
      let migratedL5 = 0
      while (hotMainItems.length > 0 && !fitsDualBudgetLocal(assembled.fullText, limB, limC)) {
        const oldestHot = hotMainItems.shift()
        if (!oldestHot) break
        coldMainItems = [...coldMainItems, oldestHot].sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
        zone1CRes = buildZone1C(coldMainItems, lexWallOpts)
        assembled = assembleFull()
        migratedL5 += 1
      }
      if (migratedL5 > 0) yieldStepsApplied.push(`L5:1B-to-1C(${migratedL5})`)
    }

    // Extreme L5+: omit 1C pointer line when remaining micro-margin still exceeds budget so nonYieldOverflow strictly means fixedShell > budget
    if (!fitsDualBudgetLocal(assembled.fullText, limB, limC) && zone1CRes.text) {
      zone1CRes = { ...zone1CRes, text: '', pointerOnly: true }
      assembled = assembleFull()
      yieldStepsApplied.push('L5+:1C-omit')
    }
  }

  const finalText = assembled.fullText
  const finalBytes = utf8ByteLenLocal(finalText)
  const finalChars = finalText.length
  const nonYieldOverflow = finalBytes > limB || finalChars > limC
  const nonYieldOverflowBytes = nonYieldOverflow ? Math.max(0, finalBytes - limB) : 0

  const emittedTags = [
    ...new Set((finalText.match(new RegExp(RECALL_TAG_RE_SOURCE_LOCAL, 'gi')) || []).map((t) => t.trim()).filter(Boolean)),
  ]
  const emittedSpanIds = extractSpanIdsFn(finalText)

  return {
    text: finalText,
    eraMergeHint: '',
    usedTier2: false,
    tagMode: useCompactTagsNow ? 'compact' : 'full',
    hasActivatedEra: activeCompanionEras.length > 0,
    hasAncientUnmerged: false,
    anyRecentStarved: false,
    recentK: hotMainItems.length,
    protectedCutoffTurn: protectedCutoff,
    recentTags: hotMainItems.flatMap((x) => x.blockTags || []),
    pendingTags: pendingItems.flatMap((x) => x.blockTags || []),
    eraTags: [],
    recallTags: emittedTags,
    recallSpanIds: emittedSpanIds,
    collisionSpanIds,
    coldLexiconCount: zone1CRes.coldTermCount || 0,
    dualTrackStats: {
      nonYieldOverflow,
      nonYieldOverflowBytes,
      e4e5Degraded: false,
      pendingCondensedCount,
      zone1ABytes: utf8ByteLenLocal(assembled.sec1A),
      zone1BBytes: utf8ByteLenLocal(assembled.sec1B),
      zone1CBytes: utf8ByteLenLocal(assembled.sec1C),
      zone1DBytes: utf8ByteLenLocal(assembled.sec1D),
      coldLexiconCount: zone1CRes.coldTermCount || 0,
      resurrectedEraCount,
      suppressedOrphanTagCount: assembled.suppressedCount,
      pinnedCount: pinnedItems.length,
      activeCompanionEraCount: activeCompanionEras.length,
      supersededByThreadCount: mainItems.filter((mi) => mi.supersededByThread).length,
      staleActiveMovedTo1DCount: allStaleActive.length,
      yieldStepsApplied,
    },
  }
}
