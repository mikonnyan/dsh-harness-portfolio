/**
 * Zero-dependency image attachment placeholder resolver and main-spans summary binder
 * for `context_recall` (`@turn:`, `@span:`, `@archive:`, `@index`) and handoff parity.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const SAFE_ATTACHMENT_ID_RE = /^[A-Za-z0-9._-]{4,128}$/
const SHA256_OBJECT_ID_RE = /^(?:sha256:)?([a-f0-9]{64})$/i
const SAFE_SHARD_PREFIX_RE = /^[A-Za-z0-9_-]{2}$/
const IMAGE_EXISTS_CACHE_MAX = 256
const imageAttachmentExistsCache = new Map()

const DEFAULT_SUMMARY_MAX_CHARS = 960
const TURN_RANGE_RE = /(?<![A-Za-z0-9_])(?:T\s*(\d+)\s*(?:\.\.|-|~|～)\s*(?:T\s*)?(\d+)|第\s*(\d+)\s*(?:\.\.|-|~|～|到|至)\s*(\d+)\s*轮)(?![A-Za-z0-9_])/gi
const TURN_SINGLE_RE = /(?<![A-Za-z0-9_])(?:T\s*(\d+)|第\s*(\d+)\s*轮)(?![A-Za-z0-9_])/gi
const IMAGE_CLUE_RE = /(?:截图|截屏|屏幕截图|图片|配图|贴图|插图|插画|附图|照片|相片|拍照|实拍|晒照|发照|传照|贴照|原图|生图|出图|绘图|画图|草图|线框图|原型图|立绘|头像|表情包|封面|海报|看图|发图|传图|(?:发来|贴出|上传|附上|发了|贴了|晒了|拍了)[^\s，。；,;.]{0,8}图|图\s*[1-9一二三四五六七八九]|第[一二三四五六七八九\d]+张|画面|白屏|报错图|示意图|架构图|流程图|如图所示|uploaded_media|gallery-|screenshot|screen\s*shot|screencap|image|photo|picture|illustration|diagram|attachment|\.(?:png|jpe?g|webp|gif|bmp|avif|svg)\b)/i
const BARE_TURN_LABEL_RE = /^(?:【[^】]{1,12}】\s*)?(?:T\s*\d+(?:\s*(?:\.\.|-|~|～)\s*\d+)?|第\s*\d+\s*轮)\s*[:：]?$/i
const TRACK_PREFIX_RE = /^【(?:陪伴(?:\/互动)?|工程)】\s*/
const BARE_TRACK_PREFIX_RE = /^【(?:陪伴(?:\/互动)?|工程)】\s*[:：]?$/
const WIN_ABS_PATH_RE = /(?<![A-Za-z0-9_])(?:file:\/\/\/)?[A-Za-z]:(?:[\\/][^\\/\s"'`()（）\[\]<>|:，。；：,;！？!?]+)+/g
const POSIX_ABS_PATH_RE = /(?<![A-Za-z0-9_:/\\.\-\u4e00-\u9fff])(?:file:\/\/)?\/[A-Za-z0-9._-]+(?:\/[^\\/\s"'`()（）\[\]<>|:，。；：,;！？!?]+)+/g
const LEADING_BARE_TURN_RE = /^(?:-\s+)?(?:[`'("（]?\s*T\s*\d+(?:\s*(?:\.\.|-|~|～)\s*(?:T\s*)?\d+)?\s*[`')"）]?|第\s*\d+\s*轮)\s*[:：]?\s*/i
const IMAGE_FILE_TOKEN_SRC = '(?:[A-Za-z0-9._-]+\\.(?:png|jpe?g|webp|gif|bmp|avif|svg)|(?:uploaded_media|gallery-)[A-Za-z0-9._-]*|[a-f0-9]{64})'
const PAREN_IMAGE_PLACEHOLDER_RE = /^(?:图片(?:附件|路径)?(?:\s*[:：(]|$)|(?:image|attachment)\b)/i
const FILE_COLON_BODY_RE = new RegExp(`^(?:(?:图片|附图|配图|原图)\\s*[:：]?\\s*)?${IMAGE_FILE_TOKEN_SRC}(?:\\s*\\([^()（）]{1,32}\\))?\\s*[:：]\\s*(.+)$`, 'i')

function resolveDefaultDshHome(env = process.env) {
  const override = (env?.LOCAL_KB_HOME || env?.DSH_HOME || '').trim()
  if (override) return override
  return join(homedir(), '.dsh')
}

function checkImageAttachmentExistsCached(candidatePath, customExistsSync) {
  if (typeof customExistsSync === 'function') {
    try { return Boolean(customExistsSync(candidatePath)) } catch { return false }
  }
  if (imageAttachmentExistsCache.has(candidatePath)) {
    const val = imageAttachmentExistsCache.get(candidatePath)
    imageAttachmentExistsCache.delete(candidatePath)
    imageAttachmentExistsCache.set(candidatePath, val)
    return val
  }
  let exists = false
  try { exists = existsSync(candidatePath) === true } catch { exists = false }
  if (exists) {
    if (imageAttachmentExistsCache.size >= IMAGE_EXISTS_CACHE_MAX) {
      const oldestKey = imageAttachmentExistsCache.keys().next().value
      if (oldestKey !== undefined) imageAttachmentExistsCache.delete(oldestKey)
    }
    imageAttachmentExistsCache.set(candidatePath, true)
  }
  return exists
}

/**
 * Symmetric image attachment placeholder resolver (`image-placeholder.js` <-> `handoff-builder.mjs`).
 * Supports explicit local paths, `sha256:<64hex>` 2-char sharded object store with flat fallback,
 * and safe non-sha256 flat object IDs with sharded fallback. Never fabricates non-existent paths.
 */
export function formatImageAttachmentPlaceholder(blockOrAttachment, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {}
  const block = blockOrAttachment && typeof blockOrAttachment === 'object' ? blockOrAttachment : null
  if (!block) return '[图片附件]'
  const att = block.attachment && typeof block.attachment === 'object' ? block.attachment : block
  const ref = att?.ref && typeof att.ref === 'object' ? att.ref : null

  const rawMedia = ref?.mediaType ?? ref?.mimeType ?? att?.mediaType ?? att?.mimeType ?? block?.mediaType ?? block?.mimeType
  const mediaType = typeof rawMedia === 'string' ? rawMedia.trim() : ''
  const mediaSuffix = mediaType ? ` (${mediaType})` : ''

  const pathCandidates = [
    block.path, block.localPath, block.filePath,
    att?.path, att?.localPath, att?.filePath,
    ref?.path, ref?.localPath, ref?.filePath,
  ]
  for (const p of pathCandidates) {
    if (typeof p === 'string' && p.trim() !== '') {
      const normalizedPath = p.trim().replace(/\\/g, '/')
      return `[图片: ${normalizedPath}]`
    }
  }

  const rawHome = typeof safeOpts.dshHome === 'string' && safeOpts.dshHome.trim() !== ''
    ? safeOpts.dshHome.trim()
    : resolveDefaultDshHome()
  const resolvedDshHome = String(rawHome || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/')
  const customExistsSync = typeof safeOpts.existsSync === 'function' ? safeOpts.existsSync : null

  if (resolvedDshHome) {
    const idCandidates = [
      att?.attachmentId, att?.id, att?.objectId, att?.sha256, att?.key,
      ref?.attachmentId, ref?.id, ref?.objectId, ref?.sha256, ref?.key,
      block?.attachmentId, block?.id, block?.objectId, block?.sha256, block?.key,
    ]
    const seenIds = new Set()
    for (const rawId of idCandidates) {
      if (typeof rawId !== 'string') continue
      const id = rawId.trim()
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)

      const probePaths = []
      const shaMatch = SHA256_OBJECT_ID_RE.exec(id)
      if (shaMatch) {
        const hex = shaMatch[1].toLowerCase()
        probePaths.push(
          `${resolvedDshHome}/attachments/v1/objects/${hex.slice(0, 2)}/${hex}`,
          `${resolvedDshHome}/attachments/v1/objects/${hex}`,
        )
      } else if (SAFE_ATTACHMENT_ID_RE.test(id) && !id.includes('..')) {
        probePaths.push(`${resolvedDshHome}/attachments/v1/objects/${id}`)
        const shard = id.slice(0, 2)
        if (SAFE_SHARD_PREFIX_RE.test(shard)) {
          probePaths.push(`${resolvedDshHome}/attachments/v1/objects/${shard}/${id}`)
        }
      } else {
        continue
      }

      for (const candidate of probePaths) {
        if (checkImageAttachmentExistsCached(candidate, customExistsSync)) {
          return `[图片: ${candidate}${mediaSuffix}]`
        }
      }
    }
  }

  return `[图片附件${mediaSuffix}]`
}

function parseSpanBounds(span) {
  if (!span || typeof span !== 'object') return null
  let from = Number(span.fromTurn ?? span.from_turn)
  let to = Number(span.toTurn ?? span.to_turn)
  if ((!Number.isFinite(from) || !Number.isFinite(to)) && typeof span.turns === 'string') {
    const m = /^\s*(\d+)(?:\s*(?:\.\.|-)\s*(\d+))?\s*$/.exec(span.turns)
    if (m) {
      from = Number(m[1])
      to = m[2] !== undefined ? Number(m[2]) : from
    }
  }
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) return null
  return { from: Math.floor(from), to: Math.floor(to) }
}

function extractFilenameHints(imageBlock) {
  const block = imageBlock && typeof imageBlock === 'object' ? imageBlock : null
  if (!block) return []
  const att = block.attachment && typeof block.attachment === 'object' ? block.attachment : block
  const ref = att?.ref && typeof att.ref === 'object' ? att.ref : null
  const rawNames = [
    block.filename, block.fileName, block.name, block.path, block.localPath, block.filePath,
    att?.filename, att?.fileName, att?.name, att?.path, att?.localPath, att?.filePath,
    ref?.filename, ref?.fileName, ref?.name, ref?.path, ref?.localPath, ref?.filePath,
  ]
  const out = []
  const seen = new Set()
  for (const raw of rawNames) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const base = trimmed.split(/[\\/]/).pop()?.trim() || ''
    if (base.length < 3) continue
    const lower = base.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(lower)
  }
  return out
}

function hasFilenameMatch(clauseLower, hints) {
  if (!hints.length || !clauseLower) return false
  for (const hint of hints) {
    let start = 0
    while (start < clauseLower.length) {
      const idx = clauseLower.indexOf(hint, start)
      if (idx === -1) break
      const before = idx > 0 ? clauseLower[idx - 1] : ''
      const after = idx + hint.length < clauseLower.length ? clauseLower[idx + hint.length] : ''
      const okBefore = !before || !/[a-z0-9_-]/.test(before)
      const okAfter = !after || !/[a-z0-9_-]/.test(after)
      if (okBefore && okAfter) return true
      start = idx + 1
    }
  }
  return false
}

function analyzeTurnRefs(text, targetTurn) {
  const refs = []
  const str = String(text ?? '')
  TURN_RANGE_RE.lastIndex = 0
  const masked = str.replace(TURN_RANGE_RE, (full, a1, b1, a2, b2) => {
    const n1 = Number(a1 ?? a2)
    const n2 = Number(b1 ?? b2)
    if (Number.isFinite(n1) && Number.isFinite(n2)) {
      refs.push({ lo: Math.min(n1, n2), hi: Math.max(n1, n2) })
    }
    return ' '.repeat(full.length)
  })
  TURN_SINGLE_RE.lastIndex = 0
  let m
  while ((m = TURN_SINGLE_RE.exec(masked)) !== null) {
    const n = Number(m[1] ?? m[2])
    if (Number.isFinite(n)) refs.push({ lo: n, hi: n })
  }
  if (refs.length === 0) {
    return { hasExactTurnHit: false, hasNarrowTurnHit: false, explicitlyOtherTurn: false }
  }
  const hasExactTurnHit = refs.some((r) => r.lo === targetTurn && r.hi === targetTurn)
  const hasNarrowTurnHit = !hasExactTurnHit && refs.some((r) => r.lo <= targetTurn && targetTurn <= r.hi && (r.hi - r.lo + 1) <= 3)
  const coversTarget = refs.some((r) => r.lo <= targetTurn && targetTurn <= r.hi)
  return {
    hasExactTurnHit,
    hasNarrowTurnHit,
    explicitlyOtherTurn: !coversTarget,
  }
}

function splitIntoClauses(rawText, defaultFromCompanion) {
  const text = String(rawText ?? '').trim()
  if (!text) return []
  const result = []
  const lines = text.split(/\r?\n+/)
  for (const line of lines) {
    const pipeParts = line.split(/\s+\|\s+/)
    for (const pipePart of pipeParts) {
      const seg = pipePart.trim()
      if (!seg) continue
      let fromCompanion = Boolean(defaultFromCompanion)
      if (/^【陪伴(?:\/互动)?】/.test(seg)) fromCompanion = true
      else if (/^【工程】/.test(seg)) fromCompanion = false

      const sentences = seg.split(/[；;。]+/)
      for (const sent of sentences) {
        const trimmedSent = sent.trim()
        if (!trimmedSent) continue
        const numbered = trimmedSent.split(/(?:^|[\s，,：:])(?=(?:\(\d+\)|（\d+）|[①②③④⑤⑥⑦⑧⑨⑩]|\d+\)\s*|\d+、|\d+\.\s+(?=\[?T\d)))|(?<!(?<![A-Za-z0-9_])T\s*\d+)\s+-\s+(?=[`'\[]?(?:T\s*\d+|第\s*\d+))|\s+-\s+(?=[`'\[]+(?:T\s*\d+|第\s*\d+))/i)
        for (const numPart of numbered) {
          const turnParts = numPart.split(/[，,]\s*(?=(?:T\s*\d+|第\s*\d+|图\s*[1-9一二三四五六七八九]|第[一二三四五六七八九\d]+张))/i)
          for (const piece of turnParts) {
            const clean = piece.trim()
            if (!clean || clean.length < 2 || BARE_TURN_LABEL_RE.test(clean) || BARE_TRACK_PREFIX_RE.test(clean)) continue
            result.push({ text: clean, fromCompanion })
          }
        }
      }
    }
  }
  return result
}

function foldEmbeddedPathsToBasename(text) {
  const foldOne = (full) => {
    const cleaned = full.replace(/^file:\/\/\/?/i, '')
    const parts = cleaned.split(/[\\/]/).filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1] : full
  }
  return String(text ?? '')
    .replace(WIN_ABS_PATH_RE, foldOne)
    .replace(POSIX_ABS_PATH_RE, foldOne)
}

function findMatchingParenEnd(str, openIdx) {
  const openCh = str[openIdx]
  const closeCh = openCh === '(' ? ')' : (openCh === '（' ? '）' : '')
  if (!closeCh) return -1
  let depth = 1
  for (let i = openIdx + 1; i < str.length; i += 1) {
    if (str[i] === openCh) depth += 1
    else if (str[i] === closeCh) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function stripOneLeadingImageIntro(input) {
  const s = input.trim()
  if (!s) return null
  const turnMatch = LEADING_BARE_TURN_RE.exec(s)
  const candidates = turnMatch && turnMatch[0] ? [s, s.slice(turnMatch[0].length)] : [s]

  for (const cand of candidates) {
    if (!cand) continue
    if (cand[0] === '(' || cand[0] === '（') {
      const closeIdx = findMatchingParenEnd(cand, 0)
      if (closeIdx > 1) {
        const inside = cand.slice(1, closeIdx).trim()
        const rawTail = cand.slice(closeIdx + 1).trim()
        const cleanTail = rawTail.replace(/^[:：,，-]\s*/, '').trim()
        if (PAREN_IMAGE_PLACEHOLDER_RE.test(inside)) {
          if (Array.from(cleanTail).length >= 4) return cleanTail
          const innerColon = FILE_COLON_BODY_RE.exec(inside)
          if (innerColon) {
            const innerBody = innerColon[1].trim()
            if (Array.from(innerBody).length >= 4) {
              return rawTail ? `${innerBody} ${rawTail}` : innerBody
            }
          }
        }
        const fileMatch = FILE_COLON_BODY_RE.exec(inside)
        if (fileMatch) {
          const innerBody = fileMatch[1].trim()
          if (Array.from(innerBody).length >= 4) {
            return rawTail ? `${innerBody} ${rawTail}` : innerBody
          }
        }
      }
    }
    const bareFileMatch = FILE_COLON_BODY_RE.exec(cand)
    if (bareFileMatch) {
      const body = bareFileMatch[1].trim()
      if (Array.from(body).length >= 4) return body
    }
  }
  return null
}

function sanitizeSummarySnippet(raw, maxChars = DEFAULT_SUMMARY_MAX_CHARS) {
  let collapsed = String(raw ?? '')
    .trim()
    .replace(TRACK_PREFIX_RE, '')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/\s+/g, ' ')
    .trim()
  if (!collapsed) return ''
  collapsed = foldEmbeddedPathsToBasename(collapsed)
  for (let pass = 0; pass < 2; pass += 1) {
    const next = stripOneLeadingImageIntro(collapsed)
    if (!next || next === collapsed) break
    collapsed = next
  }
  collapsed = collapsed.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const chars = Array.from(collapsed)
  if (chars.length <= maxChars) return collapsed
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`
}

/**
 * Resolve the best matching main-spans summary clause for an image at `turn`.
 * Supports multi-image disambiguation via `imageIndexInTurn`, cross-turn anti-misbinding,
 * narrow-span fallback (`<= 2` turns), and wide-span silence (`> 2` turns without clues/anchors).
 */
export function resolveTurnImageSummary(mainSpans, turn, imageBlock = null, imageIndexInTurn = 0) {
  if (!Array.isArray(mainSpans) || mainSpans.length === 0) return ''
  const numTurn = Number(turn)
  if (!Number.isFinite(numTurn) || numTurn < 1) return ''
  const targetTurn = Math.floor(numTurn)
  const imgIdx = Number.isInteger(imageIndexInTurn) && imageIndexInTurn >= 0 ? imageIndexInTurn : 0

  const covering = []
  for (let i = 0; i < mainSpans.length; i += 1) {
    const sp = mainSpans[i]
    const bounds = parseSpanBounds(sp)
    if (!bounds) continue
    if (bounds.from > targetTurn || bounds.to < targetTurn) continue
    const summaryText = typeof sp.summary === 'string' ? sp.summary.trim() : ''
    const companionText = typeof sp.companion === 'string' ? sp.companion.trim() : ''
    if (!summaryText && !companionText) continue
    covering.push({
      span: sp,
      from: bounds.from,
      to: bounds.to,
      width: bounds.to - bounds.from + 1,
      updatedAt: Number(sp.updatedAt) || 0,
      index: i,
      summaryText,
      companionText,
    })
  }
  if (covering.length === 0) return ''

  covering.sort((a, b) => (a.width - b.width) || (b.updatedAt - a.updatedAt) || (b.index - a.index))
  const best = covering[0]
  const hints = extractFilenameHints(imageBlock)

  const rawClauses = [
    ...splitIntoClauses(best.companionText, true),
    ...splitIntoClauses(best.summaryText, false),
  ]

  const deduped = []
  const seenMap = new Map()
  for (const item of rawClauses) {
    const key = item.text.replace(TRACK_PREFIX_RE, '').replace(/\s+/g, ' ').trim().toLowerCase()
    const existing = seenMap.get(key)
    if (existing) {
      if (item.fromCompanion) existing.fromCompanion = true
    } else {
      const entry = { text: item.text, fromCompanion: item.fromCompanion, order: deduped.length }
      seenMap.set(key, entry)
      deduped.push(entry)
    }
  }

  const scored = []
  for (const c of deduped) {
    const lower = c.text.toLowerCase()
    const hasFileHit = hasFilenameMatch(lower, hints)
    const turnInfo = analyzeTurnRefs(c.text, targetTurn)
    const hasImageClue = IMAGE_CLUE_RE.test(c.text)
    if (turnInfo.explicitlyOtherTurn) {
      scored.push({ ...c, score: -60, excluded: true, hasFileHit, hasImageClue, hasStrongSignal: false })
      continue
    }
    let score = 0
    if (hasFileHit) score += 100
    if (turnInfo.hasExactTurnHit) score += 40
    else if (turnInfo.hasNarrowTurnHit) score += 25
    if (hasImageClue) score += 55
    if (c.fromCompanion) score += 10
    const hasStrongSignal = hasFileHit || hasImageClue || turnInfo.hasExactTurnHit || turnInfo.hasNarrowTurnHit
    scored.push({
      ...c,
      score,
      excluded: false,
      hasFileHit,
      hasImageClue,
      hasStrongSignal,
      ...turnInfo,
    })
  }

  const eligible = scored
    .filter((c) => !c.excluded && c.hasStrongSignal)
    .sort((a, b) =>
      (Number(b.hasFileHit) - Number(a.hasFileHit))
      || (Number(b.hasImageClue) - Number(a.hasImageClue))
      || (b.score - a.score)
      || (a.order - b.order))

  if (eligible.length > 0) {
    if (eligible[0].hasFileHit) {
      return sanitizeSummarySnippet(eligible[0].text)
    }
    if (imgIdx >= eligible.length) return ''
    return sanitizeSummarySnippet(eligible[imgIdx].text)
  }

  // Wide span (> 2 turns) with neither image clues nor turn anchors: stay silent
  if (best.width > 2) return ''

  // Narrow span (<= 2 turns) fallback: companion -> single-turn summary
  const companionFallback = scored.filter((c) => !c.excluded && c.fromCompanion)
  if (companionFallback.length > 0) {
    if (imgIdx === 0 && best.companionText && !analyzeTurnRefs(best.companionText, targetTurn).explicitlyOtherTurn) {
      return sanitizeSummarySnippet(best.companionText)
    }
    if (imgIdx >= companionFallback.length) return ''
    return sanitizeSummarySnippet(companionFallback[imgIdx].text)
  }

  if (best.width === 1 && best.summaryText) {
    const nonExcludedSummary = scored.filter((c) => !c.excluded && !c.fromCompanion)
    if (imgIdx > 0) {
      if (imgIdx >= nonExcludedSummary.length) return ''
      return sanitizeSummarySnippet(nonExcludedSummary[imgIdx].text)
    }
    if (!analyzeTurnRefs(best.summaryText, targetTurn).explicitlyOtherTurn) {
      return sanitizeSummarySnippet(best.summaryText)
    }
    if (nonExcludedSummary.length > 0) {
      return sanitizeSummarySnippet(nonExcludedSummary[0].text)
    }
  }

  return ''
}

/**
 * Format an image content block for recall output: resolves disk path / attachment placeholder
 * and optionally prepends inline main-spans turn summary (`[图片摘要: ... | 原图: ...]`).
 */
export function formatImageBlockForRecall(block, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {}
  const base = formatImageAttachmentPlaceholder(block, safeOpts)

  const numTurn = Number(safeOpts.turn)
  let summary = ''
  if (Number.isFinite(numTurn) && numTurn >= 1) {
    let spans = Array.isArray(safeOpts.mainSpans) ? safeOpts.mainSpans : null
    if (!spans && typeof safeOpts.getMainSpans === 'function') {
      try {
        const loaded = safeOpts.getMainSpans()
        spans = Array.isArray(loaded) ? loaded : []
      } catch {
        spans = []
      }
    }
    if (Array.isArray(spans) && spans.length > 0) {
      summary = resolveTurnImageSummary(spans, numTurn, block, safeOpts.imageIndexInTurn ?? 0)
    }
  }

  if (!summary) return base
  const pathMatch = /^\[图片:\s*(.+)\]$/.exec(base)
  if (pathMatch) {
    return `[图片摘要: ${summary} | 原图: ${pathMatch[1]}]`
  }
  const attMatch = /^\[图片附件(?:\s*\(([^)]+)\))?\]$/.exec(base)
  if (attMatch) {
    return `[图片摘要: ${summary} | 图片附件${attMatch[1] ? ` (${attMatch[1]})` : ''}]`
  }
  return `[图片摘要: ${summary} | ${base}]`
}
