/**
 * @dsh-external/dsh-context-compact
 * Precise context compaction (`context_compact`) and lossless recall (`context_recall`)
 * for DeepSeek Harness 0.1.0-rc.7.
 * Zero external runtime imports so host injection works without node_modules links.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { decideAutoCompact, autoCompactState, bumpAutoEngineGeneration, noteAutoFailure, autoFailures, observeRequestStats, DEFAULT_MIN_INTERVAL_REQUESTS } from './auto-engine.js'
import {
  collectSalience,
  renderSalienceSections,
  NON_HUMAN_USER_SOURCE_KINDS,
  isNonHumanUserEvent,
  stripInjectedSystemBlocks,
  stripFencedCodeBlocks,
  stripInlineAttachmentJson,
  isFilteredOpenItemLine,
  filterResolvedOpenItems,
} from './salience.js'
import { coalesceSummaryBlocks, extractRecallTags, renderL1, stripTopicTimeline as stripTopicTimelineBlock } from './coalesce.js'
import { takeRecallSlot, capRecallText, markAutoCompactSample, noteRecallRebound, closedRecallResults, recallEvictStub, evictRecallBlock, recallTurnOf, normalizeRecallKey, evaluateRecallGate, recordRecallCallMeta, getRecallCallMeta, buildRecallBreadcrumbDigest, resolveRouteCachePricing, defaultEstimateRecallTokens, recallFlightKey, markRecallPending, clearRecallPending, noteRecallRefusal, RECALL_LOOP_LINE, isIndexTierRecallArgs, isNonServedRecallText, isDelegatedRecallSession } from './recall-budget.js'
import { sanitizeExplicitTopics, inferSpanTopics, resolveCheckpointTopics, parseHeaderTopics, normalizeTopicName, RECALL_FOLDED_PREFIX_RE, COMPACT_HEADER_TOKEN_RE, rulesHashOfConfig, resolveDshHome, sessionIdOf, summaryPrefixHash, resolveCompactConfigDir } from './topics.js'
import { buildCheckpointIndex, executeTopicCatalogRecall, executeSummaryTierRecall, stripTopicTimeline, parseEmbeddedStagesMinimal, appendSpanIndexes } from './topic-index.js'
import { parseRecallTargetUri, resolveArchiveTargetSession, routeTimelineOrArchive } from './archive-scan.js'
import { pickParentRecallSync, loadParentArchiveMap } from './parent-recall.js'
import { formatBjDateTime } from './time-index.js'
import { armTokenMeterDrain, patchTokenMeterInstance } from './token-meter-guard.js'
import { SidecarLlmManager } from './sidecar-enrichment.js'
import { formatImageAttachmentPlaceholder, resolveTurnImageSummary, formatImageBlockForRecall } from './image-placeholder.js'
const sidecarSessions = new WeakMap()

export const DEFAULT_AGY_SHIELD_REBUILD_TOKENS = 6000

export { armTokenMeterDrain, patchTokenMeterInstance, NON_HUMAN_USER_SOURCE_KINDS, isNonHumanUserEvent, stripInjectedSystemBlocks, stripFencedCodeBlocks, stripInlineAttachmentJson, formatImageAttachmentPlaceholder, resolveTurnImageSummary, formatImageBlockForRecall }

/** Tier 1 idempotent credential redaction (default hot path). Keep sensitive literals as Unicode escapes in source. */
export function sanitizeSensitiveSummaryText(text) {
  if (typeof text !== 'string' || !text) return text
  return text
    .replace(/(?:\b(?:adc-[a-z0-9._-]+\.json|service-account-[a-z0-9._-]+\.json)|(?<![A-Za-z0-9_])\.credentials\.yaml)\b/gi, 'adc-credential-config')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|ghp_[A-Za-z0-9]{36})\b/g, 'redacted-secret-token')
    .replace(/\bproject-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{3,12}\b/gi, 'cloud-project-id')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, 'redacted-email')
}

/** Tier 2 cloud-safety fallback redaction (explicit opt-in only; never called on default hot path). */
export function sanitizeCloudSafetyFallbackText(text) {
  if (typeof text !== 'string' || !text) return text
  return sanitizeSensitiveSummaryText(text)
    .replace(/SDK-HMAC-SHA256|UNSIGNED-PAYLOAD/g, 'standard-auth')
    .replace(/\bmode\s*:\s*['"]?unrestricted['"]?/gi, 'specialized-preset')
}

/** Mutate only existing text fields. Never alter event identity, order, or seq. */
export function sanitizeEventSummaryText(ev, session) {
  const seen = new WeakSet()
  let changed = 0
  const visit = (value, parent, key) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Object.isFrozen(value)) {
      // A frozen event still needs the snapshot cache; frozen descendants of a
      // live event can be detached and cleaned without replacing the event.
      if (!parent) throw new Error('frozen summary requires a replacement cache')
      if (!Object.isFrozen(parent)) {
        value = Array.isArray(value) ? value.slice() : { ...value }
        try { parent[key] = value; seen.add(value) } catch { return }
      }
    }
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) visit(value[i], value, i); return }
    if ('summary' in value && typeof value.summary === 'string') {
      const clean = sanitizeSensitiveSummaryText(value.summary)
      if (clean !== value.summary) { value.summary = clean; changed++ }
    }
    if ('text' in value && typeof value.text === 'string') {
      const clean = sanitizeSensitiveSummaryText(value.text)
      if (clean !== value.text) { value.text = clean; changed++ }
    }
    if ('content' in value && typeof value.content === 'string') {
      const clean = sanitizeSensitiveSummaryText(value.content)
      if (clean !== value.content) { value.content = clean; changed++ }
    }
    // summary/content/parts are the only structural fields traversed; no scanning of secrets.
    visit(value.data, value, 'data')
    visit(value.summary, value, 'summary')
    visit(value.content, value, 'content')
    visit(value.message, value, 'message')
    visit(value.parts, value, 'parts')
  }
  visit(ev)
  if (changed && session && typeof session.deriveEventMessage === 'function') {
    try { session.deriveEventMessage(ev) } catch {}
  }
  return changed
}

const SANITIZED_FROZEN_EVENTS = new WeakMap()
const SANITIZED_EVENTS_WATERMARK = new WeakMap()
const SANITIZED_SNAPSHOT_CHECKED = new WeakMap()
const SANITIZED_ARCHIVE_STAT_CACHE = new Map()
const RP_GUARDIAN_RUNTIME_SYMBOL = Symbol.for('dsh.domain-guard.runtime')
const OFFLINE_RP_WARNED_SESSIONS = new WeakSet()
let rpSessionsFileCache = { path: '', mtimeMs: -1, enabled: new Set(), disabled: new Set() }

function readRpGuardianSessionsCached() {
  if (process.env.NODE_TEST_CONTEXT && !process.env.DSH_HOME) {
    return { enabled: new Set(), disabled: new Set() }
  }
  const home = resolveDshHome()
  if (!home) return { enabled: new Set(), disabled: new Set() }
  const filePath = join(home, 'isolated-sessions.json')
  try {
    const st = statSync(filePath)
    if (rpSessionsFileCache.path === filePath && rpSessionsFileCache.mtimeMs === st.mtimeMs) {
      return rpSessionsFileCache
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    const enabled = new Set()
    const disabled = new Set()
    if (Array.isArray(parsed?.enabled)) {
      for (const x of parsed.enabled) if (typeof x === 'string') enabled.add(x)
    } else if (parsed?.enabled && typeof parsed.enabled === 'object') {
      for (const [k, v] of Object.entries(parsed.enabled)) {
        if (v === true) enabled.add(k)
        else if (v === false) disabled.add(k)
      }
    }
    if (Array.isArray(parsed?.disabled)) {
      for (const x of parsed.disabled) if (typeof x === 'string') disabled.add(x)
    } else if (parsed?.disabled && typeof parsed.disabled === 'object') {
      for (const [k, v] of Object.entries(parsed.disabled)) {
        if (v === true) disabled.add(k)
      }
    }
    rpSessionsFileCache = {
      path: filePath,
      mtimeMs: st.mtimeMs,
      enabled,
      disabled,
    }
    return rpSessionsFileCache
  } catch {
    rpSessionsFileCache = { path: filePath, mtimeMs: -1, enabled: new Set(), disabled: new Set() }
    return rpSessionsFileCache
  }
}

export function isGuardianRuntimeActive(session) {
  if (!session || typeof session !== 'object') return false
  const rt = globalThis[RP_GUARDIAN_RUNTIME_SYMBOL]
  if (rt && typeof rt.isActiveForSession === 'function') {
    try {
      return rt.isActiveForSession(session) === true
    } catch {
      return false
    }
  }
  return false
}

export function isRpSessionStatic(session) {
  if (!session || typeof session !== 'object') return false
  if (session.__rpGuardianSession === true || session.header?.rpMode === true) return true
  const sid = sessionIdOf(session)
  const cached = readRpGuardianSessionsCached()
  if (sid && cached.disabled.has(sid)) return false
  if (sid && cached.enabled.has(sid)) return true
  const cwd = String(session.header?.cwd || session.cwd || session.workspacePath || '')
  if (cwd && /(?:^|[\\/])isolated-domain(?:[\\/]|$)/i.test(cwd)) return true
  return false
}

/**
 * Three-state RP exemption policy (V1.1):
 * - 'active-exempt': Guardian runtime is alive & owns this RP session -> skip all 12 touchpoints.
 * - 'offline-rp-safe': Statically known RP session, but Guardian runtime is offline -> keep
 *   11 touchpoints muted (never sanitize/compact 300k-600k unflattened RP surface), retain ONLY
 *   CONTEXT_WINDOW_EXCEEDED emergency rescue with a high-priority warning.
 * - 'none': Normal engineering session -> standard dsh-context-compact behavior.
 */
export function rpExemptionMode(session) {
  if (!session || typeof session !== 'object') return 'none'
  if (isGuardianRuntimeActive(session)) return 'active-exempt'
  if (isRpSessionStatic(session)) return 'offline-rp-safe'
  return 'none'
}

export function isRpSessionExempt(session) {
  return rpExemptionMode(session) !== 'none'
}

function warnOfflineRpOnce(session, hookName, logger) {
  if (!session || typeof session !== 'object' || OFFLINE_RP_WARNED_SESSIONS.has(session)) return
  OFFLINE_RP_WARNED_SESSIONS.add(session)
  const sid = sessionIdOf(session) || 'unknown'
  const msg = `[dsh-context-compact] CRITICAL: domain-guard runtime offline for isolated session ${sid} (detected in ${hookName}); keeping compact/sanitize muted and retaining only CONTEXT_WINDOW_EXCEEDED rescue`
  try {
    if (typeof logger?.warn === 'function') logger.warn(msg)
    else console.warn(msg)
  } catch {}
}

/** Frozen read-only snapshots need a per-session replacement cache, not a new log element. */
export function sanitizeSessionHistory(session) {
  if (!session || isRpSessionExempt(session)) return 0
  let changed = 0
  if (Array.isArray(session.events)) {
    const evs = session.events
    const frozenArray = Object.isFrozen(evs)
    let startIdx = frozenArray ? (SANITIZED_EVENTS_WATERMARK.get(session) ?? 0) : 0
    if (startIdx > evs.length) startIdx = 0
    for (let i = startIdx; i < evs.length; i++) {
      const ev = evs[i]
      // Top-level frozen events always throw in sanitizeEventSummaryText; skip without allocating WeakSet/Error.
      if (!ev || Object.isFrozen(ev)) continue
      try { changed += sanitizeEventSummaryText(ev, session) } catch {}
    }
    if (frozenArray) SANITIZED_EVENTS_WATERMARK.set(session, evs.length)
  }
  if (typeof session.snapshotEvents === 'function') {
    let replacements = SANITIZED_FROZEN_EVENTS.get(session)
    if (!replacements) { replacements = new Map(); SANITIZED_FROZEN_EVENTS.set(session, replacements) }
    let checked = SANITIZED_SNAPSHOT_CHECKED.get(session)
    if (!checked) { checked = new Map(); SANITIZED_SNAPSHOT_CHECKED.set(session, checked) }
    let events
    try { events = session.snapshotEvents() } catch { events = [] }
    for (const original of events || []) {
      if (!original || !Number.isSafeInteger(original.seq)) continue
      if (Object.isFrozen(original) && checked.get(original.seq) === original) continue
      let ev = replacements.get(original.seq) || original
      if (!replacements.has(original.seq) && typeof session.eventAt === 'function') {
        try {
          const liveEv = session.eventAt(original.seq)
          if (liveEv && !Object.isFrozen(liveEv)) changed += sanitizeEventSummaryText(liveEv, session)
        } catch {}
      }
      try {
        changed += sanitizeEventSummaryText(ev, session)
      } catch {
        ev = structuredClone(original)
        changed += sanitizeEventSummaryText(ev, session)
        replacements.set(original.seq, ev)
      }
      if (Object.isFrozen(original)) checked.set(original.seq, original)
    }
  }
  return changed
}

function sensitiveArchiveDir() {
  const home = resolveDshHome()
  return home ? join(home, 'context-compact') : join(homedir(), '.dsh', 'context-compact')
}

/** Synchronous JSON/JSONL archive rewrite; parse/render only summary/message text fields. */
export function sanitizeArchiveFile(file) {
  if (!/\.jsonl?$/.test(String(file || ''))) return false
  let source
  try { source = readFileSync(file, 'utf8') } catch { return false }
  const lines = /\.jsonl$/i.test(file) ? source.split(/(?<=\n)/) : [source]
  let changed = false
  const output = lines.map((line) => {
    if (!line.trim()) return line
    const newline = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : ''
    const raw = newline ? line.slice(0, -newline.length) : line
    try {
      const value = JSON.parse(raw)
      if (!sanitizeEventSummaryText(value)) return line
      changed = true
      return JSON.stringify(value) + newline
    } catch {
      // A truncated JSONL tail is not valid JSON; preserve every byte and leave it untouched.
      return line
    }
  }).join('')
  if (!changed || output === source) return false
  const temp = `${file}.sanitize-${process.pid}.tmp`
  try {
    writeFileSync(temp, output, 'utf8')
    renameSync(temp, file)
    return true
  } catch {
    return false
  }
}

export function sanitizeSummaryArchives() {
  let changed = 0
  let dir
  try { dir = sensitiveArchiveDir() } catch { return 0 }
  try {
    if (SANITIZED_ARCHIVE_STAT_CACHE.size > 4096) SANITIZED_ARCHIVE_STAT_CACHE.clear()
    const pending = [dir]
    while (pending.length) {
      const current = pending.pop()
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) pending.push(path)
        else if (entry.isFile() && /\.jsonl?$/i.test(entry.name)) {
          let st
          try { st = statSync(path) } catch { continue }
          const prev = SANITIZED_ARCHIVE_STAT_CACHE.get(path)
          if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) continue
          const didChange = sanitizeArchiveFile(path)
          if (didChange) changed++
          try {
            const after = didChange ? statSync(path) : st
            SANITIZED_ARCHIVE_STAT_CACHE.set(path, { mtimeMs: after.mtimeMs, size: after.size })
          } catch {}
        }
      }
    }
  } catch {}
  return changed
}

const WORKER_TAIL_SPILL_MIN_TOKENS = 1500
const WORKER_TAIL_KEEP_RECENT_STEPS = 2
const WORKER_TAIL_SPILL_TOOLS = new Set(['read', 'grep', 'pwsh', 'glob'])
const workerTailSpillArchive = new WeakMap()

/** Only delegated sessions use worker-tail eviction; main-session policy is untouched. */
export function isMainSession(sessionId, ctx) {
  const session = typeof sessionId === 'object' && sessionId !== null ? sessionId : ctx?.sessions?.get?.(sessionId)
  if (!session) return true
  const main = ctx?.sessions?.main ?? ctx?.sessions?.mainSession
  if (main === session || main?.id === session.id) return true
  return !isDelegatedRecallSession(session)
}

/** Unified child/worker session predicate (§4.5.1). */
export function isChildWorkerSession(session, ctx) {
  if (!session || typeof session !== 'object') return false
  const h = session.header || {}
  const m = session.meta || {}
  const origin = session.origin ?? h.origin ?? m.origin
  const originKind = typeof origin === 'string'
    ? origin.trim().toLowerCase()
    : (typeof origin?.kind === 'string' ? origin.kind.trim().toLowerCase() : '')
  if (
    h.parentSession || m.parentSession || session.parentSession
    || h.parentSessionId || m.parentSessionId || session.parentSessionId
    || h.externalCallerId || m.externalCallerId || session.externalCallerId
    || h.isChildSession === true || m.isChildSession === true || session.isChildSession === true
    || originKind === 'subagent'
    || originKind === 'subagent-free'
    || (Number(h.delegationDepth ?? m.delegationDepth ?? session.delegationDepth) || 0) > 0
  ) {
    return true
  }
  const rawId = String(h.id || session.id || '').trim()
  if (rawId) {
    const reg = globalThis[Symbol.for('@dsh-external/capability-manifests')]
    if (reg) {
      const bare = rawId.replace(/^session-/, '')
      for (const k of new Set([rawId, `session-${bare}`, bare])) {
        if (!k) continue
        try {
          const hit = typeof reg.get === 'function' ? reg.get(k) : reg[k]
          if (hit) return true
        } catch {}
      }
    }
  }
  return !isMainSession(session, ctx)
}

/** Preserve the exact original event provenance behind an @call recall target. */
export function saveArchiveEntry(session, entry, suppliedCallId) {
  const callId = String(suppliedCallId ?? entry?.callId ?? entry?.data?.message?.source?.callId ?? '').replace(/^@call:/, '')
  if (!session || !callId || entry?.type !== 'tool/result') throw new Error('saveArchiveEntry requires a tool/result with callId')
  let archive = workerTailSpillArchive.get(session)
  if (!archive) { archive = new Map(); workerTailSpillArchive.set(session, archive) }
  if (!archive.has(callId)) archive.set(callId, entry)
  return { target: `@call:${callId}`, callId }
}

function workerTailStep(session, seq, logInfo) {
  const at = stepOfSurfaceResult(session, seq, logInfo)
  return { turn: at.turn, step: at.step }
}

/** Archive completed heavy historical worker results, preserving the latest two steps. */
export function evictWorkerTailSpills(session, mode = 'pre-step', deps = {}, ctx) {
  if (mode !== 'pre-step' || !session) return { folded: 0 }
  if (isMainSession(session, ctx ?? deps.ctx ?? deps)) return { folded: 0, reason: 'main-session' }
  const tokenMeter = deps.tokenMeter ?? deps.ctx?.tokenMeter ?? ctx?.tokenMeter
  if (typeof tokenMeter?.estimateMessage !== 'function') return { folded: 0, reason: 'token-meter-unavailable' }
  const logInfo = inspectSessionLog(session)
  if (logInfo.unmatchedCompactionStart) return { folded: 0, reason: 'compaction-active' }
  const latestStepByTurn = new Map()
  for (const ev of getAllEvents(session)) {
    if (ev?.type !== 'step/start') continue
    const turn = ev.data?.turn ?? logInfo.eventTurnMap.get(ev.seq) ?? 0
    latestStepByTurn.set(turn, Math.max(latestStepByTurn.get(turn) ?? 0, ev.data?.step ?? 0))
  }
  let folded = 0
  const archived = []
  for (const seq of [...session.surface.nodes]) {
    const ev = getEvent(session, seq)
    if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
    const callId = ev.data?.message?.source?.callId ?? ''
    if (!callId || logInfo.inFlightCalls.has(callId)) continue
    const toolName = logInfo.callMap.get(callId)?.name ?? ''
    if (!WORKER_TAIL_SPILL_TOOLS.has(toolName)) continue
    const tokens = tokenMeter.estimateMessage(ev.data.message)
    if (tokens < WORKER_TAIL_SPILL_MIN_TOKENS) continue
    const at = workerTailStep(session, seq, logInfo)
    const latestStep = latestStepByTurn.get(at.turn) ?? at.step
    if (latestStep - at.step < WORKER_TAIL_KEEP_RECENT_STEPS) continue
    const archiveMarker = '[Worker-Tail-Spill-Archived]'
    const original = saveArchiveEntry(session, {
      ...ev,
      data: {
        ...ev.data,
        message: {
          ...ev.data.message,
          source: { ...ev.data.message.source, workerTailSpillArchived: true, archiveMarker },
        },
      },
    }, callId)
    const lines = plainToolResultText(ev).split(/\r?\n/)
    const clip = (line) => line.length > 100 ? `${line.slice(0, 100)}…` : line
    const head = lines.slice(0, 3).map(clip).join(' / ')
    const tail = lines.slice(-3).map(clip).join(' / ')
    const digest = `[Compact-Auto] [Worker-Tail-Spill] ${toolName} (${tokens} est. tok, ${lines.length} lines) ${head} … ${tail} [Worker-Tail-Spill-Archived] [recall: @call:${callId}]`
    const plan = planResultCompaction(session, tokenMeter, { callId, summary: digest }, undefined, 1)
    commitResultCompaction(session, tokenMeter, plan)
    folded++
    archived.push(original.target)
  }
  return { folded, archived }
}

export const name = '@dsh-external/dsh-context-compact'
// Cordis 4 resolves every inject key as required (array, or a name → config map).
// `{ required, optional }` would wait on services named "required" and "optional".
// `compaction` stays off this list and is read below without that requirement.
export const inject = ['tools', 'tokenMeter', 'sessions', 'systemPrompt']

export const DEFAULT_MIN_SAVINGS_TOKENS = 300
export const DEFAULT_LARGE_BLOCK_TOKENS = 500
export const DEFAULT_IMMEDIATE_RATIO = 0.70
export const DEFAULT_RECALL_MAX_LINES = 120
export const DEFAULT_MAX_FLUSH_RETRIES = 2
export const DEFAULT_SOFT_WATERMARK_TOKENS = 60000
export const DEFAULT_SOFT_WATERMARK_TURNS = 20
export const DEFAULT_KEEP_RECENT_TURNS = 5
export const DEFAULT_KEEP_RECENT_CLOSED = 2
export const DEFAULT_AGY_KEEP_RECENT_CLOSED = 0
export const DEFAULT_AGY_SEC3_RECENT_TURNS = 8
export const DEFAULT_AGY_IDLE_COMPACT_DELAY_MS = 600_000
export const DEFAULT_AGY_COLD_INDEXED_CUT_TOKENS = 140_000
export const DEFAULT_AGY_AUTO_CUT_TOKENS = 180_000
export const DEFAULT_AGY_RESPECT_RELAY_MAX_TOKENS = 200_000
export const AGY_CUT_REMINDER_TIERS = Object.freeze([180_000, 200_000, 230_000, 260_000, 300_000, 330_000])
export const AGY_LEDGER_STALE_GROWTH_TOKENS = 25_000
export const DEFAULT_AGY_CHILD_CLIFF_TOKENS = 340_000
export const MAX_AUTO_SPAN_TURNS = 8
export const AGY_BG_RETRY_BACKOFF_MS = Object.freeze([
  60_000, 120_000, 180_000, 300_000, 300_000, 300_000,
  300_000, 300_000, 300_000, 300_000, 300_000, 300_000,
])
export const MAX_AGY_BG_BUSY_RETRIES = 12
export const RECALL_EVICT_TOKENS = 2000
export const DEFAULT_TOP_CANDIDATES = 3
export const DEFAULT_OPEN_TURN_LARGE_RESULT_TOKENS = 1500
export const DEFAULT_AUTO_COMPACT_OPEN_TURN_THRESHOLD = 4000
export const DEFAULT_PIGGYBACK_THRESHOLD_TOKENS = 20000
export const DEFAULT_PIGGYBACK_THRESHOLD_TURNS = 8
export const DEFAULT_PIGGYBACK_IDLE_MS = 300000
export const DEFAULT_TIER_CLIFF_TOKENS = 180000
export const DEFAULT_AGY_TIER_CLIFF_TOKENS = 360_000
export const DEFAULT_AGY_MIN_NEW_COMP_TURNS = 1
export const DEFAULT_AGY_MIN_COLD_PROMPT_TOKENS = 140_000
export const DEFAULT_AGY_MIN_COLD_SAVINGS_TOKENS = 0
export const DEFAULT_AGY_MIN_WARM_PROMPT_TOKENS = 180_000
export const DEFAULT_AGY_MIN_WARM_SAVINGS_TOKENS = 0
export const DEFAULT_TIER_CLIFF_COMPACTABLE_TOKENS = 10000
export const DEFAULT_HARD_WATERMARK_RATIO = 0.75
export const DEFAULT_HARD_TARGET_RATIO = 0.55
export const DEFAULT_HARD_KEEP_RECENT_STEPS = 2
export const DEFAULT_OVERFLOW_TARGET_RATIO = 0.50
export const DEFAULT_OVERFLOW_MAX_RETRIES = 1
export const DEFAULT_CACHE_HIT_RATIO = 0.1
export const DEFAULT_CACHE_MISS_RATIO = 1
export const DEFAULT_COALESCE_BLOCKS = 6
export const DEFAULT_COALESCE_TOKENS = 5000
export const DEFAULT_AUTO_SUMMARY_TOKENS = 600
export const DEFAULT_RECALL_PER_TURN = 2
export const DEFAULT_AGY_BASELINE_TOKENS = 14000
export const MIN_AGY_BASELINE_TOKENS = 8000
export const MAX_AGY_BASELINE_TOKENS = 80000
export const MIN_PASSTHROUGH_TURN_WEIGHT_TOKENS = 250
export { DEFAULT_MIN_INTERVAL_REQUESTS }

const BACKGROUND_DISPATCH_TOOLS = new Set(['relay_dispatch', 'subagent', 'subagent_fork', 'claude_code', 'cursor_agent', 'agy_agent'])
const COMPACTION_TOOLS = new Set(['context_compact', 'context_recall'])
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

export const COMPACT_SYSTEM_RULE = [
  '### Context Compaction',
  '- 阶段收尾或本轮最后一步工具调用时顺手调用 `context_compact({ turns: "auto" })`：将截至当前本轮（含本轮活跃 `<thought>` 关键证伪分支/根因锚点与本轮即将输出的核心结论）趁热写入 `origin:main`；summary 采用「1-2 句结论 + 末尾逐行平铺枚举全部精确锚点（路径:行号 / 符号 / 错误码 / commit / 端口 / 关键值）」，勿仅在散文中一笔带过。',
  '- `< 180k` 常规 `8N` 提醒（`mode=routine-8n`）仅限本就需调工具的轮次顺手搭车，纯问答轮严禁单调；但收到 `[context-compact-hint mode=cut-180k ...]` 时显式豁免纯问答禁令，普通对话轮亦须先调 1 次 `context_compact({ turns: "auto" })` 写完截至本轮摘要，由本轮 `turn/end` 自动无损切窗（无需传 `commit_now: true`）。',
  '- `results` 可压当前或更早轮的已完成工具结果；原文始终可用 `context_recall` 按 `[recall: …]` 标签无损取回。出现 `[context-compact 水位提醒]` 时，随下一次工具调用或最终回复（`conclude_turn:true`）搭便车压缩，直接用提示里的 span 与 callId，不先 `inspect`；每条 summary ≤120 tokens。',
].join('\n')

// ---------------------------------------------------------------------------
// Zero-dep equivalents of DSH helpers (verified against DSH 0.1.0-rc.7 source)
// ---------------------------------------------------------------------------

/** Iterative deepFreeze matching `@deepseek-ai/dsh-llm` */
export function deepFreeze(value) {
  const seen = new WeakSet()
  const pending = [{ kind: 'visit', node: value }]
  while (pending.length > 0) {
    const task = pending.pop()
    if (task === undefined) continue
    if (task.kind === 'property') {
      pending.push({ kind: 'visit', node: task.source[task.key] })
      continue
    }
    const node = task.node
    if (node === null || typeof node !== 'object') continue
    if (typeof AbortSignal !== 'undefined' && node instanceof AbortSignal) continue
    if (seen.has(node)) continue
    seen.add(node)
    Object.freeze(node)
    const keys = Object.keys(node)
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]
      if (key === undefined) continue
      pending.push({ kind: 'property', source: node, key })
    }
  }
  return value
}

/** Detach and deep-freeze a message matching `@deepseek-ai/dsh-llm#freezeMessage` */
export function freezeMessage(message) {
  return deepFreeze(structuredClone(message))
}

/** Create a frozen user message matching `@deepseek-ai/dsh-llm#createUserMessage` */
export function createUserMessage(input) {
  return freezeMessage({
    ...input,
    id: randomUUID(),
    role: 'user',
  })
}

// DSH v3 exposes a mutable-looking events array; v4 exposes snapshots/accessors.
export function isV4Session(session) {
  return typeof session?.eventAt === 'function' && typeof session?.snapshotEvents === 'function'
}
export function getAllEvents(session) {
  return isV4Session(session) ? session.snapshotEvents() : (session?.events ?? [])
}
export function getEvent(session, seq) {
  return isV4Session(session) ? session.eventAt(seq) : session?.events?.[seq]
}
export function makeReplaceSurfaceOp(session, startSeq, endSeq) {
  return isV4Session(session)
    ? { op: 'replace', startSeq, endSeq }
    : { op: 'replace', start: startSeq, end: endSeq }
}
/** Create checkpoint provenance matching the active DSH session format. */
export function compactCheckpointSource(compactionId, sourceCommandId, session) {
  return Object.freeze(isV4Session(session)
    ? { kind: 'compact-checkpoint', compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }) }
    : { kind: 'plugin', plugin: 'compact', compactionId, ...(sourceCommandId === undefined ? {} : { sourceCommandId }) })
}
export function makeCheckpointSource(session, compactionId, sourceCommandId) {
  return compactCheckpointSource(compactionId, sourceCommandId, session)
}
export function makeElideSource(session, compactionId) {
  // v4 accepts producer-owned source kinds. Never impersonate a checkpoint:
  // doing so creates duplicate UI cards and breaks checkpoint/tombstone identity.
  return Object.freeze(isV4Session(session)
    ? { kind: 'context-compact-elide', compactionId }
    : { kind: 'plugin', plugin: 'context-compact-elide', compactionId })
}
export function isProtectedSystemNode(session, seq, options = {}) {
  const nodes = session?.surface?.nodes ?? []
  const ev = getEvent(session, seq)
  if (!ev) return false
  if (ev.type === 'developer/message') return options.absorbInertDev !== true
  if (ev.type !== 'system/message') return false
  const index = nodes.indexOf(seq)
  if (isV4Session(session) && index === 0) return true
  // Only the effective (latest non-empty) in-history system prompt is a barrier;
  // stale/empty system nodes are absorbable and explicitly claimed by shadowedSeqs.
  let latest = -1
  for (let i = 0; i < nodes.length; i++) {
    const candidate = getEvent(session, nodes[i])
    if (candidate?.type === 'system/message' && (candidate.data?.content ?? candidate.data?.message?.content ?? []).length > 0) latest = i
  }
  return index === latest && latest > 0
}
export const isRuntimeSnapshot = (ev) => isSystemPromptSnapshotEvent(ev)
export const nodeTokens = (node) => node?.heuristicTokens ?? node?.tokens ?? 0
export const logLength = (session) => isV4Session(session) ? session.seq : (session?.events?.length ?? 0)
export function eventMessage(session, ev) {
  if (typeof session?.deriveEventMessage === 'function') return session.deriveEventMessage(ev)
  return ev?.type === 'user/message' ? ev.data : ev?.data?.message
}
export const AGY_BG_COMPACT_SYM = Symbol.for('dsh.antigravity.bgCompact.v1')
export const COMPACT_HOOKS_SYM = Symbol.for('dsh.context-compact.hooks.v1')

export function deriveSurfaceMessagesForBgCompact(session) {
  if (typeof session?.deriveMessages === 'function') {
    try { return session.deriveMessages() } catch {}
  }
  const out = []
  for (const seq of session?.surface?.nodes ?? []) {
    const msg = eventMessage(session, getEvent(session, seq))
    if (msg) out.push(msg)
  }
  return out
}

function getActiveAgyBgBridge() {
  const b = globalThis[AGY_BG_COMPACT_SYM]
  return b && typeof b === 'object' ? b : null
}

function hasBgPreCompactBridge(b) {
  return Boolean(
    b
    && typeof b.hasEligibleLiveSession === 'function'
    && typeof b.canRunBackgroundPreCompact === 'function'
    && typeof b.scheduleBackgroundPreCompact === 'function',
  )
}

export const PREFIX_EPOCH_KEY = '@dsh-external/prefix-epoch'
export function epochRecord(session) {
  const reg = globalThis[Symbol.for(PREFIX_EPOCH_KEY)] ??= { v: 2, bySession: new WeakMap() }
  if (!reg.bySession) reg.bySession = new WeakMap()
  reg.v = 2
  let rec = reg.bySession.get(session)
  if (!rec) {
    rec = {
      classBySummarySeq: new Map(),
      requestClock: { now: 0, requestSeq: 0 },
      pmw: { open: false, reason: null, requestSeq: 0 },
      calibration: 1,
      upstreamUsage: null,
      agyBaselineTokens: DEFAULT_AGY_BASELINE_TOKENS,
      upstreamStepsEwma: 2,
      postCompactBaselineTokens: 0,
      postCompactBaselineCompSeq: -1,
      pendingDshCompactedTurn: 0,
      pendingAgyUpstreamTurn: 0,
      pendingAgyCompactedTurn: 0,
      lastDshCompactedTurn: 0,
      lastAgyCompactedTurn: 0,
      lastTurnPostCompactGrowth: null,
      _v383HydratedCompSeq: -2,
      perTurnUpstreamPromptTokens: new Map(),
    }
    reg.bySession.set(session, rec)
  } else {
    rec.classBySummarySeq ??= new Map()
    rec.requestClock ??= { now: 0, requestSeq: 0 }
    rec.pmw ??= { open: false, reason: null, requestSeq: rec.requestClock.requestSeq || 0 }
    if (typeof rec.calibration !== 'number' || !(rec.calibration > 0)) rec.calibration = 1
    if (!('upstreamUsage' in rec)) rec.upstreamUsage = null
    if (typeof rec.agyBaselineTokens !== 'number' || !(rec.agyBaselineTokens > 0)) rec.agyBaselineTokens = DEFAULT_AGY_BASELINE_TOKENS
    if (typeof rec.upstreamStepsEwma !== 'number' || !(rec.upstreamStepsEwma > 0)) rec.upstreamStepsEwma = 2
    if (typeof rec.postCompactBaselineTokens !== 'number' || !(rec.postCompactBaselineTokens >= 0)) rec.postCompactBaselineTokens = 0
    if (typeof rec.postCompactBaselineCompSeq !== 'number') rec.postCompactBaselineCompSeq = -1
    if (typeof rec.pendingDshCompactedTurn !== 'number' || !(rec.pendingDshCompactedTurn >= 0)) rec.pendingDshCompactedTurn = 0
    if (typeof rec.pendingAgyUpstreamTurn !== 'number' || !(rec.pendingAgyUpstreamTurn >= 0)) rec.pendingAgyUpstreamTurn = 0
    if (typeof rec.pendingAgyCompactedTurn !== 'number' || !(rec.pendingAgyCompactedTurn >= 0)) rec.pendingAgyCompactedTurn = 0
    if (typeof rec.lastDshCompactedTurn !== 'number' || !(rec.lastDshCompactedTurn >= 0)) rec.lastDshCompactedTurn = 0
    if (typeof rec.lastAgyCompactedTurn !== 'number' || !(rec.lastAgyCompactedTurn >= 0)) rec.lastAgyCompactedTurn = 0
    if (!('lastTurnPostCompactGrowth' in rec)) rec.lastTurnPostCompactGrowth = null
    if (typeof rec._v383HydratedCompSeq !== 'number') rec._v383HydratedCompSeq = -2
    if (!(rec.perTurnUpstreamPromptTokens instanceof Map)) rec.perTurnUpstreamPromptTokens = new Map()
  }
  return rec
}
export function publishPrefixClass(session, summarySeq, prefixClass, publishNow) {
  const rec = epochRecord(session)
  rec.classBySummarySeq.set(summarySeq, prefixClass)
  const nodes = session?.surface?.nodes
  const watermark = Array.isArray(nodes) ? nodes.reduce((min, seq) => typeof seq === 'number' && seq < min ? seq : min, Infinity) : Infinity
  if (Number.isFinite(watermark)) {
    for (const seq of [...rec.classBySummarySeq.keys()]) if (typeof seq === 'number' && seq < watermark) rec.classBySummarySeq.delete(seq)
  }
  if (prefixClass === 'rewrite') {
    // C-20: advance the request clock at publish so the PMW window is fresh at this boundary.
    // `now` is left to the owning publisher (tool-gate passes its own clock); only bump requestSeq.
    const length = logLength(session)
    if (rec.requestClock.length !== length) {
      rec.requestClock.requestSeq = (rec.requestClock.requestSeq || 0) + 1
      rec.requestClock.length = length
      if (publishNow !== undefined && !(rec.requestClock.now > 0)) rec.requestClock.now = publishNow
    }
    rec.pmw = { open: true, reason: 'rewrite', requestSeq: rec.requestClock.requestSeq || 0 }
  }
  return rec
}
/** One clock per log length, shared with tool-gate through the prefix-epoch registry (R8). */
export function stampRequestClock(session, now = Date.now()) {
  if (!session) return now
  const rec = epochRecord(session)
  const length = logLength(session)
  const explicitNow = arguments.length >= 2 && typeof now === 'number' && Number.isFinite(now) && now > 0
  if (rec.requestClock.length !== length) {
    rec.requestClock.requestSeq = (rec.requestClock.requestSeq || 0) + 1
    rec.requestClock.length = length
    rec.requestClock.now = now
  } else if (explicitNow || !(rec.requestClock.now > 0)) rec.requestClock.now = now
  return rec.requestClock.now
}

export function extractSummaryText(ev) {
  const summary = ev?.data?.summary
  if (typeof summary === 'string') return sanitizeSensitiveSummaryText(summary)
  const blocks = Array.isArray(summary) ? summary
    : Array.isArray(ev?.data?.content) ? ev.data.content
    : Array.isArray(ev?.data?.message?.content) ? ev.data.message.content
    : []
  return blocks.filter((b) => b && typeof b.text === 'string').map((b) => sanitizeSensitiveSummaryText(b.text)).join('\n')
}

export function buildCompactionProjection(surfaceTokens, calibration, atSeq) {
  const cal = typeof calibration === 'number' && calibration > 0 ? calibration : 1
  return { surfaceTokens: Math.max(0, Math.round(surfaceTokens || 0)), basis: 'heuristic', calibration: cal, atSeq: atSeq ?? 0 }
}
export function extractUpstreamPromptTokens(usage, isAgy = false) {
  if (typeof usage?.contextPromptTokens === 'number' && usage.contextPromptTokens > 0) {
    return usage.contextPromptTokens
  }
  if (isAgy) {
    return (Number(usage?.inputTokens ?? usage?.input) || 0)
      + (Number(usage?.cacheReadTokens ?? usage?.cachedReadTokens ?? usage?.cached_tokens) || 0)
      + (Number(usage?.cacheWriteTokens ?? usage?.cachedWriteTokens ?? usage?.cached_write_tokens) || 0)
  }
  return usage?.prompt_tokens ?? usage?.inputTokens ?? usage?.input ?? 0
}
export function noteUsageCalibration(session, usage, heuristicTokens, atSeqOverride = undefined, options = undefined) {
  if (!session || !usage || typeof usage !== 'object') return null
  const isAgy = options?.isAgy === true
    || resolveSessionProvider(session, options) === 'antigravity'
    || typeof usage.contextPromptTokens === 'number'
    || usage.agyCompactedInPlace === true
    || usage.agySessionRebuilt === true
  const prompt = extractUpstreamPromptTokens(usage, isAgy)
  if (typeof prompt !== 'number' || !(prompt > 0)) return null

  const rec = epochRecord(session)
  const curSeq = typeof atSeqOverride === 'number' ? atSeqOverride : logLength(session)
  const skipEwma = options?.skipEwma === true

  if (!skipEwma) {
    if (typeof usage.steps === 'number' && usage.steps > 0) {
      rec.upstreamStepsEwma = 0.3 * usage.steps + 0.7 * (rec.upstreamStepsEwma || 2)
    }

    // Strictly calibrate or reset AGY baseline only on physical execution receipts from passthrough.js
    if (usage.agySessionRebuilt === true) {
      rec.agyBaselineTokens = Math.min(25000, Math.max(MIN_AGY_BASELINE_TOKENS, prompt))
    } else if (usage.agyCompactedInPlace === true && prompt >= MIN_AGY_BASELINE_TOKENS && prompt < MAX_AGY_BASELINE_TOKENS) {
      rec.agyBaselineTokens = Math.round(0.6 * prompt + 0.4 * (rec.agyBaselineTokens || DEFAULT_AGY_BASELINE_TOKENS))
    }
  }

  const pruneTurnMapUpTo = (maxTurn) => {
    if (!(maxTurn > 0) || !(rec.perTurnUpstreamPromptTokens instanceof Map)) return
    for (const k of [...rec.perTurnUpstreamPromptTokens.keys()]) {
      if (k <= maxTurn) rec.perTurnUpstreamPromptTokens.delete(k)
    }
  }

  if (usage.agySessionRebuilt === true) {
    const rebuildBaseTok = (typeof usage.initialContextPromptTokens === 'number' && usage.initialContextPromptTokens > 0)
      ? usage.initialContextPromptTokens
      : prompt
    rec.postCompactBaselineTokens = Math.min(25_000, Math.max(MIN_AGY_BASELINE_TOKENS, rebuildBaseTok))
    rec.postCompactBaselineCompSeq = typeof options?.minCompSeq === 'number' ? options.minCompSeq : curSeq
    const pendingDsh = Number(rec.pendingDshCompactedTurn) || 0
    const pendingUp = Number(rec.pendingAgyUpstreamTurn) || 0
    const pendingLegacy = Number(rec.pendingAgyCompactedTurn) || 0
    if (pendingDsh > 0 || pendingUp > 0 || pendingLegacy > 0) {
      const rebuiltCompTurn = pendingDsh > 0
        ? pendingDsh
        : (pendingUp > 0 ? pendingUp : pendingLegacy)
      if (rebuiltCompTurn > (rec.lastAgyCompactedTurn || 0)) rec.lastAgyCompactedTurn = rebuiltCompTurn
      if (rebuiltCompTurn > (rec.lastDshCompactedTurn || 0)) rec.lastDshCompactedTurn = rebuiltCompTurn
      rec.pendingDshCompactedTurn = 0
      rec.pendingAgyUpstreamTurn = 0
      rec.pendingAgyCompactedTurn = 0
    } else if ((typeof options?.minCompSeq === 'number' ? options.minCompSeq : -1) < 0) {
      // [R2-P2-1] 会话回退 (rewind) 触发重建且无压缩历史时，清零旧高轮号残留
      rec.lastAgyCompactedTurn = 0
      rec.lastDshCompactedTurn = 0
      rec.perTurnUpstreamPromptTokens.clear()
    }
    rec.lastTurnPostCompactGrowth = null
    const stRebuild = sessionState(session, false)
    if (stRebuild) {
      stRebuild.staleLedger = null
      stRebuild.pendingDeferredAutoCompact = false
    }
    pruneTurnMapUpTo(rec.lastAgyCompactedTurn)
  } else if (usage.agyCompactedInPlace === true || options?.inferredLegacyPostCompact === true) {
    const initialPostTok = (typeof usage.initialContextPromptTokens === 'number' && usage.initialContextPromptTokens > 0)
      ? usage.initialContextPromptTokens
      : prompt
    const maxReasonablePostBase = Math.max(95_000, (rec.agyBaselineTokens || DEFAULT_AGY_BASELINE_TOKENS) + 75_000)
    rec.postCompactBaselineTokens = Math.min(maxReasonablePostBase, Math.max(MIN_AGY_BASELINE_TOKENS, initialPostTok))
    rec.postCompactBaselineCompSeq = typeof options?.minCompSeq === 'number' ? options.minCompSeq : curSeq
    // [P0-3 / P0-B] 仅在物理回执确认后才将正交水位晋升；DEFER 轮绝不误晋升！
    const effUpstream = Math.max(rec.pendingAgyUpstreamTurn || 0, rec.pendingAgyCompactedTurn || 0, rec.pendingDshCompactedTurn || 0)
    const effDsh = (rec.pendingDshCompactedTurn || 0) > 0 ? rec.pendingDshCompactedTurn : effUpstream
    if (effUpstream > (rec.lastAgyCompactedTurn || 0)) {
      rec.lastAgyCompactedTurn = effUpstream
    }
    if (effDsh > (rec.lastDshCompactedTurn || 0)) {
      rec.lastDshCompactedTurn = effDsh
    }
    rec.pendingDshCompactedTurn = 0
    rec.pendingAgyUpstreamTurn = 0
    rec.pendingAgyCompactedTurn = 0
    rec.lastTurnPostCompactGrowth = null
    const stInPlace = sessionState(session, false)
    if (stInPlace) {
      stInPlace.staleLedger = null
      stInPlace.pendingDeferredAutoCompact = false
    }
    pruneTurnMapUpTo(rec.lastAgyCompactedTurn)
  } else if (rec.postCompactBaselineTokens > 0 && prompt >= MIN_AGY_BASELINE_TOKENS && prompt < rec.postCompactBaselineTokens) {
    // 向下自愈：若护盾瘦身或后续轮观测到更低真实水位，自动下调底座
    rec.postCompactBaselineTokens = prompt
  }

  const evTurn = Number(options?.turn) || 0
  if (evTurn > (rec.lastAgyCompactedTurn || 0) && prompt > 0) {
    const prevTurnMax = rec.perTurnUpstreamPromptTokens.get(evTurn) || 0
    if (prompt > prevTurnMax) rec.perTurnUpstreamPromptTokens.set(evTurn, prompt)
  }
  if (evTurn > 0 && !usage.agyCompactedInPlace && !usage.agySessionRebuilt) {
    const hasExplicitGrowth = typeof usage.postCompactTurnGrowthTokens === 'number'
      && Number.isFinite(usage.postCompactTurnGrowthTokens)
      && usage.postCompactTurnGrowthTokens >= 0
    const prevGrowth = rec.lastTurnPostCompactGrowth
    if (hasExplicitGrowth) {
      const gTok = Math.max(0, Math.round(usage.postCompactTurnGrowthTokens))
      if (!prevGrowth || evTurn > prevGrowth.turn || gTok >= (prevGrowth.growthTokens || 0)) {
        rec.lastTurnPostCompactGrowth = {
          turn: evTurn,
          growthTokens: gTok,
          ...(typeof usage.lastCompactCallContextTokens === 'number' && usage.lastCompactCallContextTokens > 0
            ? { lastCompactCallContextTokens: Math.round(usage.lastCompactCallContextTokens) }
            : {}),
          atSeq: curSeq,
        }
      }
    } else if (prevGrowth && evTurn > prevGrowth.turn) {
      rec.lastTurnPostCompactGrowth = { turn: evTurn, growthTokens: 0, atSeq: curSeq }
    }
  }

  const shouldUpdateLatest = !skipEwma || curSeq >= (rec.upstreamUsage?.atSeq ?? -1)
  if (shouldUpdateLatest) {
    rec.upstreamUsage = {
      contextPromptTokens: prompt,
      inputTokens: Number(usage.inputTokens ?? prompt) || 0,
      cacheReadTokens: Number(usage.cacheReadTokens ?? usage.cachedReadTokens ?? usage.cached_tokens ?? 0) || 0,
      outputTokens: Number(usage.outputTokens ?? 0) || 0,
      steps: Number(usage.steps ?? 1) || 1,
      agyCompactedInPlace: Boolean(usage.agyCompactedInPlace),
      agySessionRebuilt: Boolean(usage.agySessionRebuilt),
      ...(typeof usage.postCompactTurnGrowthTokens === 'number' && Number.isFinite(usage.postCompactTurnGrowthTokens)
        ? { postCompactTurnGrowthTokens: Math.max(0, Math.round(usage.postCompactTurnGrowthTokens)) }
        : {}),
      atSeq: curSeq,
      atMs: Date.now(),
    }
  }

  if (!(heuristicTokens > 0)) return null
  if (shouldUpdateLatest) {
    rec.calibration = prompt / heuristicTokens
  }
  return rec.calibration
}
export function computeSurfaceCutSafety(session, suppliedLogInfo) {
  const logInfo = suppliedLogInfo ?? inspectSessionLog(session)
  const nodes = session.surface.nodes
  const callPos = new Map(), resultPos = new Map(), turnOf = [], lastIdxOfTurn = new Map()
  for (let i = 0; i < nodes.length; i++) {
    const ev = getEvent(session, nodes[i])
    const turn = logInfo.eventTurnMap.get(nodes[i]) ?? 0
    turnOf.push(turn)
    lastIdxOfTurn.set(turn, i)
    if (ev?.type === 'assistant/message') {
      for (const b of ev.data?.message?.content ?? []) if (b.type === 'tool-call') callPos.set(b.id, i)
    } else if (ev?.type === 'tool/result') resultPos.set(ev.data?.message?.source?.callId, i)
  }
  const unsafe = new Uint8Array(nodes.length + 1)
  const defects = []
  for (const [id, p] of callPos) {
    const r = resultPos.get(id)
    if (r !== undefined) { for (let i = p + 1; i <= r; i++) unsafe[i] = 1; continue }
    const turn = turnOf[p]
    const open = logInfo.openTurn !== null && turn === logInfo.openTurn
    const end = open ? nodes.length : (lastIdxOfTurn.get(turn) ?? p) + 1
    for (let i = p + 1; i < end; i++) unsafe[i] = 1
    if (!open) defects.push({ kind: 'dangling-call', callId: id, turn, index: p })
  }
  for (const [id, r] of resultPos) if (!callPos.has(id)) defects.push({ kind: 'orphan-result', callId: id, turn: turnOf[r], index: r })
  return { unsafe, defects, turnOf, indexBySeq: new Map(nodes.map((seq, i) => [seq, i])) }
}
export function toolResultBlocks(message) {
  return Array.isArray(message?.content?.[0]?.content) ? message.content[0].content : (message?.content ?? [])
}
/** Images are expensive even when their serialized text is small. */
export function isMultimediaToolResult(session, ev, logInfo = inspectSessionLog(session)) {
  if (ev?.type !== 'tool/result') return false
  const callId = ev.data?.message?.source?.callId ?? ''
  if (callId && logInfo.callMap.get(callId)?.name === 'read_image') return true
  const visit = (value) => {
    if (!value || typeof value !== 'object') return false
    if (value.type === 'image' || value.type === 'image_url' || value.image_url !== undefined) return true
    if (typeof value.data === 'string' && typeof value.mediaType === 'string' && value.mediaType.startsWith('image/')) return true
    if (typeof value.source?.data === 'string' && typeof value.source?.media_type === 'string' && value.source.media_type.startsWith('image/')) return true
    if (typeof value.data === 'string' && typeof value.mimeType === 'string' && value.mimeType.startsWith('image/')) return true
    return Object.values(value).some(visit)
  }
  return visit(toolResultBlocks(ev.data?.message))
}
/** A closed turn is eligible after it is at least two turns behind the active turn. */
export function isMultimediaArchiveTurn(turn, logInfo) {
  const current = logInfo?.openTurn ?? logInfo?.lastTurn ?? 0
  return turn >= 1 && current - turn >= 2
}
export function rewriteToolResultMessage(message, content) {
  return freezeMessage(message?.role === 'tool'
    ? { ...message, content }
    : { ...message, content: [{ ...message?.content?.[0], content }] })
}
/** Match the persisted notice emitted by @deepseek-ai/dsh-spill-policy. */
export function hasSpillNotice(text) {
  if (typeof text !== 'string' || !text.endsWith(')')) return false
  const start = text.lastIndexOf('\n\n(')
  const candidate = text.slice(start < 0 ? 0 : start + 2, -1)
  const marker = ' Full formatted result stored at: '
  const location = candidate.indexOf(marker)
  if (!candidate.startsWith('(') || location < 0 || !candidate.slice(location).includes('. ')) return false
  const omission = candidate.slice(1, location).replace(/ Omitted [1-9][0-9]* images\.$/, '')
  return omission === 'Omitted an unknown number of bytes.'
    || omission === 'No bytes omitted.'
    || /^Omitted exactly [0-9]+ bytes\.$/.test(omission)
}

/**
 * Pair-aware cut safety. Historical defects are quarantined to their closed
 * turn instead of leaving global openCalls/corrupt state permanently poisoned.
 */
function computeSurfaceCutBalance(session) {
  const { unsafe, indexBySeq } = computeSurfaceCutSafety(session)
  const cutBalanced = Array.from(unsafe, (value) => !value)
  cutBalanced[0] = true
  return { cutBalanced, indexBySeq }
}

export function toolPairingBalancedBefore(session, seq) {
  const { cutBalanced, indexBySeq } = computeSurfaceCutBalance(session)
  const index = indexBySeq.get(seq)
  const balanced = index === undefined ? undefined : cutBalanced[index]
  if (balanced === undefined) throw new Error(`tool-pairing balance: surface seq ${seq} not found`)
  return balanced
}

export function toolPairingBalancedAfter(session, seq) {
  const { cutBalanced, indexBySeq } = computeSurfaceCutBalance(session)
  const index = indexBySeq.get(seq)
  const balanced = index === undefined ? undefined : cutBalanced[index + 1]
  if (balanced === undefined) throw new Error(`tool-pairing balance: surface seq ${seq} not found`)
  return balanced
}

// ---------------------------------------------------------------------------
// Core session log inspection & provenance helpers
// ---------------------------------------------------------------------------

const SESSION_LOG_CACHE = new WeakMap()
const EVENT_BY_SEQ_CACHE = new WeakMap()

/**
 * Inspect session events to determine:
 * - openTurn: turn number if a turn is currently open, else null
 * - lastTurn: highest turn number started
 * - unmatchedCompactionStart: event if compaction lock is active
 * - eventTurnMap: Map<seq, turn> mapping every event seq to the turn it originally belonged to
 * - callMap: Map<callId, { callSeq, name, turn, step, arguments }>
 * - inFlightCalls: Set<callId> of started tool/call without a settled tool/result
 */
export function inspectSessionLog(session) {
  const events = getAllEvents(session)
  const canCache = Boolean(session && typeof session === 'object' && (Object.isFrozen(events) || isV4Session(session)))
  let state = canCache ? SESSION_LOG_CACHE.get(session) : null
  if (state && (state.len > events.length || (state.len > 0 && events[state.len - 1] !== state.lastEv))) {
    state = null
  }
  if (!state) {
    state = {
      len: 0,
      lastEv: null,
      currentTurn: 0,
      openTurn: null,
      lastTurn: 0,
      rawUnmatchedCompactionStart: undefined,
      latestEndSeedSeq: undefined,
      eventTurnMap: new Map(),
      callMap: new Map(),
      settledCalls: new Set(),
      inFlightCalls: new Set(),
      turnEndKinds: new Map(),
      startedTurns: new Set(),
      originalResultSeqByCallId: new Map(),
      lastCompactionEndSeq: -1,
      lastCompletedTurnEndSeq: -1,
      result: null,
    }
    if (canCache) SESSION_LOG_CACHE.set(session, state)
  }

  if (state.len === events.length && state.result) {
    return state.result
  }

  for (let i = state.len; i < events.length; i++) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'session/end-seed') {
      state.latestEndSeedSeq = ev.seq
    } else if (ev.type === 'turn/start') {
      state.currentTurn = ev.data.turn
      state.openTurn = state.currentTurn
      if (state.currentTurn > state.lastTurn) state.lastTurn = state.currentTurn
      if (typeof state.currentTurn === 'number') state.startedTurns.add(state.currentTurn)
    } else if (ev.type === 'turn/end') {
      state.eventTurnMap.set(ev.seq, state.currentTurn)
      state.openTurn = null
      const endTurn = ev.data?.turn
      const endKind = ev.data?.reason?.kind
      if (typeof endTurn === 'number') {
        state.startedTurns.add(endTurn)
        if (endKind !== undefined) state.turnEndKinds.set(endTurn, endKind)
      }
      if (endKind === 'completed' && typeof ev.seq === 'number' && ev.seq > state.lastCompletedTurnEndSeq) {
        state.lastCompletedTurnEndSeq = ev.seq
      }
      continue
    } else if (ev.type === 'compaction/start') {
      state.rawUnmatchedCompactionStart = ev
    } else if (ev.type === 'compaction/end') {
      state.rawUnmatchedCompactionStart = undefined
      if (typeof ev.seq === 'number' && ev.seq > state.lastCompactionEndSeq) {
        state.lastCompactionEndSeq = ev.seq
      }
    } else if (ev.type === 'tool/call') {
      const turn = ev.data.turn ?? state.currentTurn
      const cid = ev.data.callId
      state.callMap.set(cid, {
        callSeq: ev.seq,
        callId: cid,
        name: ev.data.name,
        turn,
        step: ev.data.step,
        arguments: ev.data.arguments,
      })
      if (!state.settledCalls.has(cid)) state.inFlightCalls.add(cid)
    } else if (ev.type === 'tool/result') {
      const cid = ev.data?.message?.source?.callId
      if (cid) {
        state.settledCalls.add(cid)
        state.inFlightCalls.delete(cid)
        if (ev.surfaceOp === 'append' && !state.originalResultSeqByCallId.has(cid)) {
          state.originalResultSeqByCallId.set(cid, ev.seq)
        }
      }
    }

    const explicitTurn = ev.data && typeof ev.data === 'object' && typeof ev.data.turn === 'number' ? ev.data.turn : undefined
    if (explicitTurn !== undefined) state.startedTurns.add(explicitTurn)
    state.eventTurnMap.set(ev.seq, explicitTurn !== undefined ? explicitTurn : state.currentTurn)
  }

  state.len = events.length
  state.lastEv = events.length > 0 ? events[events.length - 1] : null

  let unmatchedCompactionStart = state.rawUnmatchedCompactionStart
  if (unmatchedCompactionStart && state.latestEndSeedSeq !== undefined && state.latestEndSeedSeq > unmatchedCompactionStart.seq) {
    unmatchedCompactionStart = undefined
  }

  state.result = {
    openTurn: state.openTurn,
    lastTurn: state.lastTurn,
    unmatchedCompactionStart,
    eventTurnMap: state.eventTurnMap,
    callMap: state.callMap,
    inFlightCalls: state.inFlightCalls,
    _turnEndKinds: state.turnEndKinds,
    _startedTurns: state.startedTurns,
    _originalResultSeqByCallId: state.originalResultSeqByCallId,
    _lastCompactionEndSeq: state.lastCompactionEndSeq,
    _lastCompletedTurnEndSeq: state.lastCompletedTurnEndSeq,
  }
  return state.result
}

function lookupEventBySeq(events, seq, fallbackRef) {
  const direct = events[seq]
  if (direct && (direct.seq ?? seq) === seq) return direct
  let map = fallbackRef.map
  if (!map) {
    const cached = EVENT_BY_SEQ_CACHE.get(events)
    if (cached && cached.len === events.length) {
      map = cached.map
    } else {
      map = new Map()
      for (let index = 0; index < events.length; index++) {
        const event = events[index]
        if (event && !map.has(event.seq ?? index)) map.set(event.seq ?? index, event)
      }
      if (Object.isFrozen(events)) EVENT_BY_SEQ_CACHE.set(events, { len: events.length, map })
    }
    fallbackRef.map = map
  }
  return map.get(seq)
}

/**
 * Recursively expand a seq or array of seqs through `sourceEventSeqs` to collect
 * all original append-surface leaf event seqs (`surfaceOp === 'append'`), sorted ascending.
 */
export function resolveLeafSurfaceSeqs(events, rootSeqs) {
  const visited = new Set()
  const leaves = new Set()
  const stack = Array.isArray(rootSeqs) ? [...rootSeqs] : [rootSeqs]
  // Fast path uses direct events[seq] indexing (O(1) on contiguous live logs);
  // sparse/compact archive arrays lazily build and reuse a seq->event Map.
  const fallbackRef = { map: null }

  while (stack.length > 0) {
    const seq = stack.pop()
    if (typeof seq !== 'number' || visited.has(seq)) continue
    visited.add(seq)
    const ev = lookupEventBySeq(events, seq, fallbackRef)
    if (!ev) continue

    // Tombstones are provenance pointers, not owners of another summary's leaves.
    if (isElidedPlaceholderEvent(ev)) continue
    if (ev.surfaceOp === 'append') {
      leaves.add(ev.seq)
      continue
    }
    if (Array.isArray(ev.sourceEventSeqs) && ev.sourceEventSeqs.length > 0) {
      for (const srcSeq of ev.sourceEventSeqs) {
        if (!visited.has(srcSeq)) stack.push(srcSeq)
      }
    }
  }

  return [...leaves].sort((a, b) => a - b)
}

/**
 * Determine the original turn range `{ minTurn, maxTurn, turns }` of any current surface node
 * by resolving its original leaf surface events (because a replacement checkpoint event has seq
 * at the time of compaction, not the original turn).
 */
export function resolveSurfaceNodeTurns(session, seq, logInfo) {
  const events = getAllEvents(session)
  const ev = events[seq]
  if (!ev) return { minTurn: 0, maxTurn: 0, turns: new Set(), leafSeqs: [] }

  // For turn attribution only, tombstones retain their own replaced leaves;
  // resolveLeafSurfaceSeqs intentionally treats them as non-owning recall nodes.
  const leafSeqs = ev.surfaceOp === 'append' ? [seq] : resolveLeafSurfaceSeqs(events, isElidedPlaceholderEvent(ev) ? ev.sourceEventSeqs : [seq])
  const turns = new Set()
  let minTurn = Infinity
  let maxTurn = -Infinity

  const targetSeqs = leafSeqs.length > 0 ? leafSeqs : [seq]
  for (const s of targetSeqs) {
    const t = logInfo.eventTurnMap.get(s) ?? 0
    if (t > 0) {
      turns.add(t)
      if (t < minTurn) minTurn = t
      if (t > maxTurn) maxTurn = t
    }
  }

  if (minTurn === Infinity) {
    const fallback = logInfo.eventTurnMap.get(seq) ?? 0
    minTurn = fallback
    maxTurn = fallback
    if (fallback > 0) turns.add(fallback)
  }

  return { minTurn, maxTurn, turns, leafSeqs }
}

/**
 * Format text content from an event for display/recall.
 */
export function extractEventText(ev, callMap, options = {}) {
  if (!ev) return ''
  const safeOpts = options && typeof options === 'object' ? options : {}
  const explicitTurn = Number(safeOpts.turn ?? ev.data?.turn ?? ev.turn)
  const resolvedTurn = Number.isFinite(explicitTurn) && explicitTurn >= 1 ? Math.floor(explicitTurn) : 0
  let localImgIdx = 0
  const formatImage = (b) => formatImageBlockForRecall(b, {
    dshHome: safeOpts.dshHome,
    existsSync: safeOpts.existsSync,
    mainSpans: safeOpts.mainSpans,
    getMainSpans: safeOpts.getMainSpans,
    turn: resolvedTurn,
    imageIndexInTurn: typeof safeOpts.nextImageIndex === 'function' ? safeOpts.nextImageIndex() : localImgIdx++,
  })
  if (ev.type === 'tool/result') {
    const msg = ev.data?.message
    const callId = msg?.source?.callId ?? ''
    const callInfo = callMap?.get(callId)
    const toolName = callInfo?.name ?? 'tool'
    const rawMc = msg?.content
    const fallbackBlocks = toolResultBlocks(msg)
    const blocks = Array.isArray(rawMc)
      ? rawMc.flatMap((x) => (Array.isArray(x?.content) ? x.content : [x]))
      : (Array.isArray(fallbackBlocks) ? fallbackBlocks : [])
    const text = blocks.map((b) => {
      if (!b || typeof b !== 'object') return ''
      if (b?.type === 'text') return b.text?.startsWith('[recall evicted:') && typeof b.recallArchive === 'string' ? b.recallArchive : b.text
      if (b?.type === 'image') return formatImage(b)
      return `[${b?.type}]`
    }).join('\n')
    return `[seq=${ev.seq} turn=${ev.data?.turn ?? '?'} tool/result callId=${callId} tool=${toolName}]\n${text}`
  }
  if (ev.type === 'user/message') {
    const blocks = ev.data?.content ?? []
    const text = blocks.map((b) => {
      if (b?.type === 'text') return b.text
      if (b?.type === 'image') return formatImage(b)
      return `[${b?.type}]`
    }).join('\n')
    const srcKind = ev.data?.source?.kind ?? 'user'
    return `[seq=${ev.seq} user/message source=${srcKind}]\n${text}`
  }
  if (ev.type === 'assistant/message') {
    const blocks = ev.data?.message?.content ?? []
    const parts = blocks.map((b) => {
      if (b?.type === 'text') return b.text
      if (b?.type === 'reasoning') return `<thinking>${b.text}</thinking>`
      if (b?.type === 'tool-call') return `[tool-call id=${b.id} name=${b.name} args=${b.arguments}]`
      if (b?.type === 'image') return formatImage(b)
      return `[${b?.type}]`
    })
    return `[seq=${ev.seq} turn=${ev.data?.turn ?? '?'} assistant/message]\n${parts.join('\n')}`
  }
  return `[seq=${ev.seq} ${ev.type}] ${JSON.stringify(ev.data)}`
}

function queryMatchesThinking(query) {
  return typeof query === 'string' && /thinking/i.test(query)
}

/** One-line stand-in so a recalled `<thinking>` block cannot flood the page. */
function collapseThinkingBlocks(text) {
  return String(text || '').replace(/<thinking>([\s\S]*?)<\/thinking>/g, (_, body) => {
    const flat = body.replace(/\s+/g, ' ').trim()
    const chars = Array.from(flat)
    const preview = chars.slice(0, 60).join('')
    const ellipsis = chars.length > 60 ? '…' : ''
    return `<thinking>${preview}${ellipsis} (${chars.length} chars)</thinking>`
  })
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  try { return JSON.parse(raw) } catch { return null }
}

function turnEndKind(session, turn, logInfo = null) {
  const info = logInfo ?? inspectSessionLog(session)
  if (info?._turnEndKinds) return info._turnEndKinds.get(turn) ?? null
  let kind = null
  for (const ev of getAllEvents(session)) {
    if (ev?.type !== 'turn/end') continue
    if (ev.data?.turn === turn) kind = ev.data?.reason?.kind ?? kind
  }
  return kind
}

function assistantReadRecall(session, seq, turn) {
  const events = getAllEvents(session)
  const start = seq >= 0 && events[seq]?.seq === seq ? seq + 1 : 0
  for (let i = start; i < events.length; i++) {
    const ev = events[i]
    if (!ev || ev.type !== 'assistant/message' || !(ev.seq > seq)) continue
    const evTurn = ev.data?.turn
    if (typeof evTurn !== 'number' || evTurn === turn) return true
  }
  return false
}

/** Evict only after a normal close, or after the assistant has actually read the recall. */
function recallResultEvictable(session, seq, turn) {
  if (assistantReadRecall(session, seq, turn)) return true
  return turnEndKind(session, turn) === 'completed'
}

function turnWasStarted(session, turn, logInfo = null) {
  if (typeof turn !== 'number') return false
  const info = logInfo ?? inspectSessionLog(session)
  if (info?._startedTurns) return info._startedTurns.has(turn)
  for (const ev of getAllEvents(session)) {
    if (ev?.type === 'turn/start' && ev.data?.turn === turn) return true
    if (ev?.data?.turn === turn) return true
  }
  return false
}

/**
 * A turn counts as normally completed when its turn/end kind is `completed`.
 * The turn currently stopping also counts before turn/end is appended: the
 * agent loop emits turn-stopping first, and waiting for the next turn would
 * push the TTL out to T+2.
 */
function turnNormallyCompleted(session, turn, closingTurn, logInfo = null) {
  const info = logInfo ?? inspectSessionLog(session)
  const kind = turnEndKind(session, turn, info)
  if (kind === 'completed') return true
  if (turn === closingTurn && kind == null && turnWasStarted(session, turn, info)) return true
  return false
}

/** Earliest assistant/message after `seq` whose own turn completed normally. */
function recallReadAckTurn(session, seq, closingTurn) {
  const events = getAllEvents(session)
  const info = inspectSessionLog(session)
  const start = seq >= 0 && events[seq]?.seq === seq ? seq + 1 : 0
  for (let i = start; i < events.length; i++) {
    const ev = events[i]
    if (!ev || ev.type !== 'assistant/message' || !(ev.seq > seq)) continue
    const evTurn = ev.data?.turn
    if (typeof evTurn !== 'number') continue
    if (!turnNormallyCompleted(session, evTurn, closingTurn, info)) continue
    return evTurn
  }
  return null
}

/**
 * Large recall from turn T folds when a later turn closes normally and some
 * assistant/message after this result sits in a normally completed turn.
 * Tool results, the still-open turn, and aborted/error/blocked turns are not
 * a read. The closing turn itself supplies the one-turn TTL, so T+1 is enough.
 */
function recallDelayEvictable(session, seq, recallTurn, closingTurn) {
  if (typeof recallTurn !== 'number' || typeof closingTurn !== 'number') return false
  if (!(closingTurn > recallTurn)) return false
  if (!turnNormallyCompleted(session, closingTurn, closingTurn)) return false
  return recallReadAckTurn(session, seq, closingTurn) != null
}

function recallCallArgs(session, callId, callInfo) {
  const direct = parseToolArguments(callInfo?.arguments)
  if (direct && typeof direct.target === 'string' && direct.target.trim()) return direct
  const events = getAllEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type !== 'assistant/message') continue
    for (const block of ev.data?.message?.content ?? []) {
      if (block?.type === 'tool-call' && block.id === callId) {
        const parsed = parseToolArguments(block.arguments)
        if (parsed && typeof parsed.target === 'string' && parsed.target.trim()) return parsed
      }
    }
  }
  return direct && typeof direct === 'object' ? direct : {}
}

function formatRecallEvictStub(args) {
  const target = typeof args?.target === 'string' ? args.target.trim() : ''
  const fields = [`target: ${JSON.stringify(target)}`]
  if (typeof args?.query === 'string' && args.query.length > 0) fields.push(`query: ${JSON.stringify(args.query)}`)
  if (Array.isArray(args?.line_range) && args.line_range.length > 0) {
    const nums = args.line_range.slice(0, 2).map((n) => Number(n))
    if (nums.every((n) => Number.isFinite(n))) fields.push(`line_range: ${JSON.stringify(nums)}`)
  }
  return `[Compact-Recall-Evicted] context_recall({ ${fields.join(', ')} })`
}

/**
 * Build the large-block directory line for non-current-turn items > thresholdTokens.
 * Single line format for minimal token cost.
 */
export function buildLargeBlocksDirectory(session, tokenMeter, options = {}) {
  const threshold = options.thresholdTokens ?? DEFAULT_LARGE_BLOCK_TOKENS
  const logInfo = inspectSessionLog(session)
  const measurement = tokenMeter.measure(session)
  const surfaceNodes = session.surface.nodes
  const pricedBySeq = new Map()
  for (const n of measurement.nodes) pricedBySeq.set(n.seq, n.tokens)

  const events = getAllEvents(session)
  const items = []
  for (const seq of surfaceNodes) {
    const tokens = pricedBySeq.get(seq) ?? 0
    if (tokens <= threshold) continue
    const ev = events[seq]
    if (!ev) continue
    if (isProtectedSystemNode(session, seq) || isSystemPromptSnapshotEvent(ev)) continue
    const nodeTurns = resolveSurfaceNodeTurns(session, seq, logInfo)
    if (logInfo.openTurn !== null && nodeTurns.maxTurn === logInfo.openTurn) continue
    if (ev.surfaceOp !== 'append') continue

    if (ev.type === 'tool/result') {
      const callId = ev.data?.message?.source?.callId ?? ''
      const toolName = logInfo.callMap.get(callId)?.name ?? 'tool'
      items.push(`${callId}(${toolName},T${nodeTurns.minTurn},${tokens}tok)`)
    } else if (ev.type === 'assistant/message' || ev.type === 'user/message') {
      items.push(`S${seq}(${ev.type === 'assistant/message' ? 'asst' : 'user'},T${nodeTurns.minTurn},${tokens}tok)`)
    }
  }

  if (items.length === 0) return ''
  return `[Large context blocks (>500 tok, non-current turn): ${items.join(', ')}]`
}

/**
 * Detailed inspect breakdown when `inspect: true` is passed to `context_compact`.
 */
export function buildInspectReport(session, tokenMeter, threshold = DEFAULT_LARGE_BLOCK_TOKENS) {
  const logInfo = inspectSessionLog(session)
  const measurement = tokenMeter.measure(session)
  const surfaceNodes = session.surface.nodes
  const pricedBySeq = new Map()
  for (const n of measurement.nodes) pricedBySeq.set(n.seq, n.tokens)

  const events = getAllEvents(session)
  const rows = []
  for (const seq of surfaceNodes) {
    const tokens = pricedBySeq.get(seq) ?? 0
    if (tokens < threshold) continue
    const ev = events[seq]
    if (!ev || isProtectedSystemNode(session, seq)) continue
    const nodeTurns = resolveSurfaceNodeTurns(session, seq, logInfo)
    const isCurrentTurn = logInfo.openTurn !== null && nodeTurns.maxTurn === logInfo.openTurn
    const isReplaced = ev.surfaceOp !== 'append'
    if (ev.type === 'tool/result') {
      const callId = ev.data?.message?.source?.callId ?? ''
      const toolName = logInfo.callMap.get(callId)?.name ?? 'tool'
      rows.push(`- seq=${seq} turn=T${nodeTurns.minTurn}${isCurrentTurn ? '(open)' : ''} type=tool/result callId=${callId} tool=${toolName} tokens=${tokens}${isReplaced ? ' [already-compacted]' : ''}`)
    } else {
      rows.push(`- seq=${seq} turn=T${nodeTurns.minTurn}${isCurrentTurn ? '(open)' : ''} type=${ev.type} tokens=${tokens}${isReplaced ? ' [already-compacted]' : ''}`)
    }
  }

  const ctxWin = session.requestContext?.()?.contextWindow
  const headerLine = `Surface: ${surfaceNodes.length} nodes, ${measurement.surfaceTokens} surface tokens, ${measurement.totalTokens} total tokens${ctxWin ? ` / ${ctxWin} window (${((measurement.totalTokens / ctxWin) * 100).toFixed(1)}%)` : ''}`
  if (rows.length === 0) return `${headerLine}\nNo surface nodes >= ${threshold} tokens.`
  return `${headerLine}\nLarge surface nodes (>= ${threshold} tokens):\n${rows.join('\n')}`
}

/**
 * Resolve one endpoint selector (`turn:N`, `turnsBack:N`, or `callId`) into a surface index.
 */
function resolveEndpointSurfaceIndices(session, selector, isEnd, logInfo, surfaceNodes, nodeTurnsList, keepRecentClosed = DEFAULT_KEEP_RECENT_CLOSED) {
  const raw = String(selector ?? '').trim()
  if (!raw) throw new Error('empty span endpoint selector')

  let targetTurn = null
  const turnMatch = /^turn:\s*(-?\d+)$/i.exec(raw)
  const turnsBackMatch = /^turnsBack:\s*(-?\d+)$/i.exec(raw)
  const autoEnd = isEnd && /^auto$/i.test(raw)
  const latestClosed = /^(?:latest|latest-closed)$/i.test(raw) || (!isEnd && /^auto$/i.test(raw))

  if (autoEnd) {
    // `to:"auto"` keeps the last 2 closed turns (target openTurn-3). Back off
    // 2→1→0 only when the session itself has fewer closed turns; `from` backoff
    // lives in planSpanCompaction, which knows the start.
    const latest = latestClosedTurn(logInfo)
    let keep = Number.isInteger(keepRecentClosed) && keepRecentClosed >= 0 ? keepRecentClosed : DEFAULT_KEEP_RECENT_CLOSED
    while (keep > 0 && latest - keep < 1) keep -= 1
    targetTurn = latest - keep
    if (targetTurn < 1) throw new Error(`span endpoint "${raw}" has no closed turns to compact`)
  } else if (latestClosed) {
    if (!isEnd && /^(?:auto|latest-compacted)$/i.test(raw)) throw new Error('from auto/latest-compacted must be resolved by planSpanCompaction')
    targetTurn = logInfo.openTurn === null ? logInfo.lastTurn : logInfo.openTurn - 1
  } else if (turnMatch) {
    targetTurn = Number(turnMatch[1])
    if (targetTurn <= 0) throw new Error(`invalid turn selector "${raw}": turn must be >= 1`)
  } else if (turnsBackMatch) {
    const back = Number(turnsBackMatch[1])
    if (back < 1) throw new Error(`invalid turnsBack selector "${raw}": must be >= 1 (cannot cover current open turn)`)
    const baseTurn = logInfo.openTurn ?? logInfo.lastTurn
    targetTurn = baseTurn - back
    if (targetTurn < 1) throw new Error(`turnsBack selector "${raw}" resolves to turn ${targetTurn} (< 1; current turn is ${baseTurn})`)
  }

  const events = getAllEvents(session)
  if (targetTurn !== null) {
    if (targetTurn < 1) throw new Error(`span endpoint "${raw}" has no closed turns to compact`)
    const exact = []
    const replaced = []
    for (let idx = 0; idx < surfaceNodes.length; idx++) {
      const nt = nodeTurnsList[idx]
      if (!nt.turns.has(targetTurn) || (logInfo.openTurn !== null && nt.maxTurn >= logInfo.openTurn)) continue
      if (events[surfaceNodes[idx]]?.surfaceOp === 'append') exact.push(idx)
      else replaced.push(idx)
    }
    if (exact.length) return { index: isEnd ? exact.at(-1) : exact[0], resolvedTurn: targetTurn }
    if (replaced.length) {
      // A later raw turn may physically precede a detached tombstone from a
      // multi-cluster compaction. Endpoints remain physical surface indices;
      // auto's F..E slice absorbs all such tombstones in that closed interval.
      return { index: isEnd ? replaced.at(-1) : replaced[0], resolvedTurn: targetTurn }
    }
    // 只使用未压缩 append 节点；闭合检查包含 >= openTurn，防止超界回合越过防线。
    const candidates = []
    for (let idx = 0; idx < surfaceNodes.length; idx++) {
      const nt = nodeTurnsList[idx]
      if (events[surfaceNodes[idx]]?.surfaceOp !== 'append' || nt.minTurn < 1) continue
      if (logInfo.openTurn !== null && nt.maxTurn >= logInfo.openTurn) continue
      candidates.push({ idx, turn: isEnd ? nt.maxTurn : nt.minTurn })
    }
    const pool = isEnd
      ? candidates.filter((c) => c.turn <= targetTurn)
      : candidates.filter((c) => c.turn >= targetTurn)
    if (!pool.length) {
      if (replaced.length) return { index: isEnd ? replaced.at(-1) : replaced[0], resolvedTurn: targetTurn }
      const replacedInward = []
      for (let idx = 0; idx < surfaceNodes.length; idx++) {
        const ev = events[surfaceNodes[idx]]
        const nt = nodeTurnsList[idx]
        if (!ev || ev.surfaceOp === 'append') continue
        if (isEnd ? nt.maxTurn <= targetTurn : nt.minTurn >= targetTurn) replacedInward.push({ idx, turn: isEnd ? nt.maxTurn : nt.minTurn })
      }
      if (replacedInward.length) {
        const chosen = replacedInward.reduce((best, c) => isEnd ? (c.idx > best.idx ? c : best) : (c.idx < best.idx ? c : best))
        return { index: chosen.idx, resolvedTurn: chosen.turn }
      }
      throw new Error(`no compactable closed-turn events found in span direction for selector "${raw}" (turn ${targetTurn})`)
    }
    const chosen = pool.reduce((best, c) => isEnd
      ? (c.turn > best.turn ? c : best)
      : (c.turn < best.turn ? c : best))
    const sameTurn = candidates.filter((c) => c.turn === chosen.turn)
    return { index: isEnd ? sameTurn.at(-1).idx : sameTurn[0].idx, resolvedTurn: chosen.turn }
  }

  // Otherwise treat selector as callId (or @call:callId)
  const callId = raw.replace(/^@call:/, '')
  for (let idx = 0; idx < surfaceNodes.length; idx++) {
    const ev = events[surfaceNodes[idx]]
    if (!ev) continue
    if (ev.type === 'tool/result' && ev.data?.message?.source?.callId === callId) {
      if (isEnd) return idx
      // If `from` is a callId, locate the assistant/message that issued this tool-call so the pair stays balanced!
      for (let j = idx - 1; j >= 0; j--) {
        const aev = events[surfaceNodes[j]]
        if (aev?.type === 'assistant/message' && aev.data?.message?.content?.some((b) => b.type === 'tool-call' && b.id === callId)) {
          return j
        }
      }
      return idx
    }
    if (ev.type === 'assistant/message') {
      const hasCall = ev.data?.message?.content?.some((b) => b.type === 'tool-call' && b.id === callId)
      if (hasCall) {
        if (!isEnd) return idx
        for (let j = idx + 1; j < surfaceNodes.length; j++) {
          const rev = events[surfaceNodes[j]]
          if (rev?.type === 'tool/result' && rev.data?.message?.source?.callId === callId) return j
        }
        return idx
      }
    }
  }
  throw new Error(`span endpoint "${raw}" not found on current session surface`)
}

/**
 * Normalize a relative `turnsBack:N` selector to a stable `turn:M` selector at staging time
 * so cross-turn retries after abort/failure still target the originally intended turn.
 */
function normalizeEndpointSelector(selector, logInfo) {
  const raw = String(selector ?? '').trim()
  const turnsBackMatch = /^turnsBack:\s*(-?\d+)$/i.exec(raw)
  if (turnsBackMatch) {
    const back = Number(turnsBackMatch[1])
    const baseTurn = logInfo.openTurn ?? logInfo.lastTurn
    const targetTurn = baseTurn - back
    if (back >= 1 && targetTurn >= 1) {
      return `turn:${targetTurn}`
    }
  }
  const turnMatch = /^turn:\s*(-?\d+)$/i.exec(raw)
  if (turnMatch) {
    return `turn:${Number(turnMatch[1])}`
  }
  return raw.replace(/^@call:/, '')
}

/** Latest fully closed turn: openTurn-1 when a turn is open, otherwise lastTurn. */
export function latestClosedTurn(logInfo) {
  if (!logInfo) return 0
  if (logInfo.openTurn !== null && Number.isFinite(logInfo.openTurn)) {
    return logInfo.openTurn - 1
  }
  return Number.isFinite(logInfo.lastTurn) ? logInfo.lastTurn : 0
}

/**
 * Parse one `spans[].turns` token into absolute turn numbers.
 * Supports 226, "226", "turn:226", "turnsBack:3", "235..237", "turn:235..turn:237".
 * `turnsBack:N` is relative to the latest closed turn (turnsBack:1 = that turn).
 */
export function parseTurnsToken(raw, latestClosed) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const n = Math.trunc(raw)
    if (n < 1) throw new Error(`invalid turn selector "${raw}": turn must be >= 1`)
    return [n]
  }
  const s = String(raw ?? '').trim()
  if (!s) throw new Error('empty turns selector')

  const turnsBackMatch = /^turnsBack:\s*(-?\d+)$/i.exec(s)
  if (turnsBackMatch) {
    const back = Number(turnsBackMatch[1])
    if (back < 1) throw new Error(`invalid turnsBack selector "${s}": must be >= 1 (cannot cover current open turn)`)
    if (!Number.isFinite(latestClosed) || latestClosed < 1) {
      throw new Error(`turnsBack selector "${s}" has no closed turns to compact`)
    }
    const targetTurn = latestClosed - back + 1
    if (targetTurn < 1) {
      throw new Error(`turnsBack selector "${s}" resolves to turn ${targetTurn} (< 1; latest closed turn is ${latestClosed})`)
    }
    return [targetTurn]
  }

  const rangeMatch = /^(?:turn:\s*)?(\d+)\s*\.\.\s*(?:turn:\s*)?(\d+)$/i.exec(s)
  if (rangeMatch) {
    const start = Number(rangeMatch[1])
    const end = Number(rangeMatch[2])
    if (start < 1 || end < 1) throw new Error(`invalid turn range "${s}": turn must be >= 1`)
    if (start > end) throw new Error(`invalid turn range "${s}": start ${start} > end ${end}`)
    const out = []
    for (let t = start; t <= end; t++) out.push(t)
    return out
  }

  const turnMatch = /^(?:turn:\s*)?(\d+)$/i.exec(s)
  if (turnMatch) {
    const n = Number(turnMatch[1])
    if (n < 1) throw new Error(`invalid turn selector "${s}": turn must be >= 1`)
    return [n]
  }

  throw new Error(`unrecognized turns selector "${s}" (use 226, "turn:226", "turnsBack:3", "235..237", or "turn:235..turn:237")`)
}

function formatTurnsLabel(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return ''
  const sorted = [...turns].map(Number).sort((a, b) => a - b)
  const parts = []
  let runStart = sorted[0]
  let runPrev = sorted[0]
  for (let i = 1; i <= sorted.length; i++) {
    const t = sorted[i]
    if (t === runPrev + 1) {
      runPrev = t
      continue
    }
    parts.push(runStart === runPrev ? `${runStart}` : `${runStart}..${runPrev}`)
    runStart = runPrev = t
  }
  return parts.join(',')
}

function canonicalTurnList(sp) {
  if (!sp) return null
  if (Array.isArray(sp.resolvedTurns) && sp.resolvedTurns.length > 0) {
    return [...sp.resolvedTurns].map(Number).sort((a, b) => a - b)
  }
  return null
}

/**
 * Resolve `spanSpec.turns` / `resolvedTurns` to unique closed-turn numbers.
 * Open turns are dropped; if nothing remains, throws.
 */
export function resolveSpanTurns(spanSpec, logInfo) {
  const latestClosed = latestClosedTurn(logInfo)
  const openTurn = logInfo.openTurn
  const rawList = Array.isArray(spanSpec?.resolvedTurns) && spanSpec.resolvedTurns.length > 0
    ? spanSpec.resolvedTurns
    : spanSpec?.turns
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error('span turns must be a non-empty array')
  }
  const set = new Set()
  for (const token of rawList) {
    for (const t of parseTurnsToken(token, latestClosed)) set.add(t)
  }
  const requested = [...set].sort((a, b) => a - b)
  const closed = requested.filter((t) => openTurn === null || t < openTurn)
  if (closed.length === 0) {
    if (openTurn !== null && requested.some((t) => t >= openTurn)) {
      throw new Error(`span turns [${formatTurnsLabel(requested)}] cannot cover events from the current open turn (turn ${openTurn})`)
    }
    throw new Error(`span turns [${formatTurnsLabel(requested)}] has no closed turns to compact`)
  }
  return closed
}

function groupContiguousSurfaceSeqs(surfaceNodes, targetSeqs) {
  const want = new Set(targetSeqs)
  const clusters = []
  let current = null
  for (const seq of surfaceNodes) {
    if (!want.has(seq)) {
      current = null
      continue
    }
    if (current) current.seqs.push(seq)
    else {
      current = { seqs: [seq] }
      clusters.push(current)
    }
  }
  return clusters
}

function hasExplicitTurns(spanSpec) {
  // `resolvedTurns` is the planner receipt staged at commit time. Flush replans
  // with that receipt still attached; treating it as a user `turns` selector
  // sends from:"auto" through planTurnsSpanCompaction and drops CP_DETACHED
  // nodes whose turns were never in the RAW/SINGLE set.
  return Array.isArray(spanSpec?.turns) && spanSpec.turns.length > 0
}

function firstText(ev) {
  return (ev?.data?.content ?? []).find((block) => block?.type === 'text')?.text ?? ''
}
function isSummaryCheckpointEvent(ev) {
  return Boolean(ev?.type === 'user/message' && ev.surfaceOp !== 'append' &&
    (ev.data?.source?.kind === 'compact-checkpoint' ||
      (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'compact')) &&
    !isElidedPlaceholderEvent(ev))
}
function isElidedPlaceholderEvent(ev) {
  return Boolean(ev?.type === 'user/message' && ev.surfaceOp !== 'append' &&
    (ev.data?.source?.kind === 'context-compact-elide' ||
      (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'context-compact-elide') ||
      ev.data?.source?.contextCompactElide === true ||
      /^\[Compact elided (?:S\d+-S?\d+|turns:[\d,.\-]+) /.test(firstText(ev))))
}
function checkpointTurnsLabel(ev, events, logInfo) {
  const leaves = resolveLeafSurfaceSeqs(events, [ev.seq])
  const turns = [...new Set(leaves.map((seq) => logInfo.eventTurnMap.get(seq) ?? 0).filter((t) => t > 0))].sort((a, b) => a - b)
  return formatTurnsLabel(turns)
}
const LEGACY_AUTO_BODY_RE = /(?:^|\n)\[Auto\s+T[\d,.\-?]+\]\s+ask:|(?:^|\n|\]\s+)(?:ask|fix):\s[\s\S]*?\s\|\s*(?:concl|pipeline|files|ids|fails|fix|open):\s|(?:^|\n)## 决定与纠正\n[\s\S]*?(?:\n## (?:未决事项|未完成事项|锚点|经过)\n|\n\[Auto\s+T)|(?:^|\n)### (?:用户诉求|关键结论|待办与未决事项|关键文件与锚点)\n/i
const PENDING_BACKFILL_BODY_RE = /^(?:\[Main\b[\s\S]*?\[\/Main\]\s*|[^`\n]+；\s*)?\[待主模型回填(?:\s+turns:[^\]:]+)?\s*:/

function stripCodeForOriginCheck(body) {
  return String(body || '')
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ')
    .trim()
}

export function parseBlockOrigin(text) {
  const raw = String(text || '').trim()
  if (!raw) return ''
  const origins = new Set()
  const inferFromBody = (body) => {
    const unquoted = stripCodeForOriginCheck(body)
    const hasMainTag = /\[Main(?:\s+turns:[^\]]+)?\]/.test(unquoted)
    const l1 = /^\[epoch L1\b[^\]]*\borigin:(main|auto|mixed|pending)\b/im.exec(body)
    if (l1) {
      const l1Origin = l1[1].toLowerCase()
      return hasMainTag && l1Origin === 'auto' ? 'mixed' : l1Origin
    }
    if (PENDING_BACKFILL_BODY_RE.test(unquoted)) return 'pending'
    if (hasMainTag) return LEGACY_AUTO_BODY_RE.test(unquoted) ? 'mixed' : 'main'
    return LEGACY_AUTO_BODY_RE.test(unquoted) ? 'auto' : 'main'
  }
  const resolveSegmentOrigin = (headerOrigin, body) => {
    const norm = headerOrigin ? headerOrigin.toLowerCase() : ''
    if (!norm) return inferFromBody(body)
    if (norm === 'main' && body) {
      const unquoted = stripCodeForOriginCheck(body)
      if (unquoted && PENDING_BACKFILL_BODY_RE.test(unquoted)) return 'pending'
      if (unquoted && LEGACY_AUTO_BODY_RE.test(unquoted) && !/\[Main(?:\s+turns:[^\]]+)?\]/.test(unquoted)) {
        return 'auto'
      }
    }
    return norm
  }
  COMPACT_HEADER_TOKEN_RE.lastIndex = 0
  const matches = [...raw.matchAll(COMPACT_HEADER_TOKEN_RE)]
  if (matches.length) {
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      const start = m.index + m[0].length
      const end = i + 1 < matches.length ? matches[i + 1].index : raw.length
      const body = raw.slice(start, end).trim()
      if (m.groups?.carried) {
        if (!body) continue
        const l1 = /^\[epoch L1\b[^\]]*\borigin:(main|auto|mixed|pending)\b/im.exec(body)
        if (l1) origins.add(l1[1].toLowerCase())
        else origins.add(resolveSegmentOrigin(m.groups?.origin, body))
        continue
      }
      origins.add(resolveSegmentOrigin(m.groups?.origin, body))
    }
  } else {
    origins.add(inferFromBody(raw))
  }
  if (!origins.size) return ''
  if (origins.size === 1) return [...origins][0]
  return 'mixed'
}
function carriedSummaryBlock(ev, events, logInfo, config = {}, session = null) {
  const text = (ev.data?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  const inner = stripTopicTimelineBlock(text.replace(/^[\s\S]*?<compacted-summary>\s*/i, '').replace(/\s*<\/compacted-summary>[\s\S]*$/i, '').trim())
  const turnsLabel = checkpointTurnsLabel(ev, events, logInfo)
  // C-28: topics on the carried header only when topicIndexing is on (I-P3: new nodes only).
  let stamp = ''
  try {
    const leaves = resolveLeafSurfaceSeqs(events, [ev.seq])
    let when = null
    for (const seq of leaves) {
      const src = events[seq]
      const t = src?.time ?? src?.data?.time
      if (typeof t === 'number' && t > 0) when = when == null ? t : Math.min(when, t)
    }
    if (when != null) stamp = ` at:${formatBjDateTime(when)}`
  } catch { /* timestamp is decorative */ }
  const topics = config?.topicIndexing === true && session
    ? resolveCheckpointTopics(session, ev, events, logInfo, config)
    : []
  const topicsPart = topics.length ? ` topics:${topics.join(',')}` : ''
  const parsedOrigin = parseBlockOrigin(inner)
  const originPart = parsedOrigin ? ` origin:${parsedOrigin}` : ''
  return `[Compact carried turns:${turnsLabel}${topicsPart}${originPart}${stamp}] ${inner}`
}
function stripSummaryWrapper(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== SUMMARY_OPEN_TAG && line.trim() !== SUMMARY_CLOSE_TAG)
    .join('\n')
    .trim()
}

function clipTimelineLine(line) {
  const s = String(line ?? '').replace(/\s+/g, ' ').trim()
  return Array.from(s).slice(0, 90).join('')
}

/** C-13/C-23: harvest the chronological sub-span ledger for an L1 merge. */
function extractSubSpansForMerge(session, events, logInfo, shadowedSeqs, config = {}) {
  const entries = []
  const surfaceOrder = new Map((session?.surface?.nodes ?? []).map((seq, i) => [seq, i]))
  const seenLeafSets = new Set()
  for (const seq of shadowedSeqs ?? []) {
    const ev = events[seq]
    if (!ev || !isSummaryCheckpointEvent(ev)) continue
    const leaves = resolveLeafSurfaceSeqs(events, [seq])
    if (!leaves.length) continue
    const leafKey = leaves.join(',')
    if (seenLeafSets.has(leafKey)) continue
    seenLeafSets.add(leafKey)
    const summarySeq = ev.sourceEventSeqs?.[1]
    const summaryEvent = events[summarySeq]?.type === 'compaction/summary' ? events[summarySeq] : null
    const text = extractSummaryText(ev)
    const stripped = stripTopicTimeline(text)
    const ownTag = [...stripped.matchAll(/\[recall:\s*(@span:S\d+-\d+(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?)\]/g)].at(-1)?.[1] ?? null
    const turnList = [...new Set(leaves.map((s) => logInfo.eventTurnMap.get(s)).filter((t) => t > 0))].sort((a, b) => a - b)
    entries.push({
      checkpointSeq: seq,
      summaryEventSeq: summaryEvent?.seq,
      level: summaryEvent?.data?.level ?? 'L0',
      spanTag: ownTag,
      turns: formatTurnsLabel(turnList),
      turnList,
      topics: resolveCheckpointTopics(session, ev, events, logInfo, config, summaryEvent),
      summaryLine: clipTimelineLine(stripped.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''),
      anchors: [],
      _order: surfaceOrder.get(seq) ?? 0,
      _minLeaf: leaves[0],
    })
  }
  return entries.sort((a, b) => a._minLeaf - b._minLeaf)
}

/** C-23: render the `## Topic Timeline` index block (<=12 rows, <=400 tokens; overflow drops the oldest). */
function renderTopicTimelineBlock(subSpans, hullRecallTag) {
  if (!Array.isArray(subSpans) || !subSpans.length) return ''
  const MAX_ROWS = 12
  const MAX_TOKENS = 400
  const hullTag = typeof hullRecallTag === 'string' ? hullRecallTag.replace(/^\[recall:\s*/, '').replace(/\]$/, '') : ''
  const rowOf = (sp) => {
    const line = clipTimelineLine(sp.summaryLine).replace(/\[recall:/g, '(recall:')
    return `- T${sp.turns || '?'} [topics:${(sp.topics || []).join(',')}] ${line} [recall: ${sp.spanTag ?? hullTag}]`
  }
  let shown = subSpans.length > MAX_ROWS ? subSpans.slice(-MAX_ROWS) : subSpans.slice()
  let overflow = subSpans.length - shown.length
  while (shown.length > 1) {
    const body = shown.map(rowOf)
    const footer = overflow > 0 ? `\n[+${overflow} earlier stages: context_recall({ target: "@topic:<name>" })]` : ''
    if (Math.ceil(`## Topic Timeline\n${body.join('\n')}${footer}`.length / 4) <= MAX_TOKENS) break
    shown = shown.slice(1)
    overflow += 1
  }
  const rows = shown.map(rowOf)
  if (overflow > 0) rows.push(`[+${overflow} earlier stages: context_recall({ target: "@topic:<name>" })]`)
  return `## Topic Timeline\n${rows.join('\n')}`
}
function splitRangeLabel(start, end) {
  return `S${start}-${end}`
}

/** A hull is only a lookup key: recall always follows the checkpoint's exact provenance. */
export function formatSpanTag(ranges, turns) {
  const rs = Array.isArray(ranges) ? ranges : []
  let label
  if (rs.length > 3) {
    const pair = (r) => Array.isArray(r) ? r : /^S?(\d+)-(\d+)$/.exec(String(r))?.slice(1).map(Number)
    const first = pair(rs[0]); const last = pair(rs.at(-1))
    if (!first || !last) throw new Error('invalid span ranges')
    label = `S${first[0]}-${last[1]}`
  } else {
    label = rs.map((r) => Array.isArray(r) ? splitRangeLabel(r[0], r[1]) : String(r)).join('+')
  }
  const turnLabel = Array.isArray(turns) && turns.length ? ` turns:${formatTurnsLabel(turns)}` : (typeof turns === 'string' && turns ? ` turns:${turns}` : '')
  return `@span:${label}${turnLabel}`
}
function leafRanges(leaves) {
  const ranges = []
  for (let i = 0; i < leaves.length;) {
    let j = i
    while (j + 1 < leaves.length && leaves[j + 1] === leaves[j] + 1) j++
    ranges.push(splitRangeLabel(leaves[i], leaves[j]))
    i = j + 1
  }
  return ranges
}

function isSystemPromptSnapshotEvent(ev) {
  return ev?.data?.source?.plugin === '@deepseek-ai/dsh-system-prompt' || ev?.data?.source?.kind === 'runtime-context'
}

function configuredPositive(options, key, fallback, allowZero = false) {
  const value = options?.[key]
  return typeof value === 'number' && Number.isFinite(value) && (allowZero ? value >= 0 : value > 0)
    ? value
    : fallback
}

function inspectFreeRideWindow(session, logInfo, options = {}, now = Date.now()) {
  const idleMs = configuredPositive(options, 'piggybackIdleMs', DEFAULT_PIGGYBACK_IDLE_MS, true)
  let latestModelRequestTime = null
  let latestDispatchCall = null
  let previousClosedTurnEndTime = null
  let activeTurnUserTime = null
  let activeTurnHasModelActivity = false
  const events = getAllEvents(session)
  const openTurn = logInfo.openTurn
  let passedOpenTurn = openTurn === null
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev) continue
    const evTurn = logInfo.eventTurnMap.get(ev.seq)
    const inOpenTurn = openTurn !== null && evTurn === openTurn
    if (openTurn !== null && !inOpenTurn && evTurn !== undefined && evTurn < openTurn) passedOpenTurn = true
    if (inOpenTurn && ev.type === 'user/message' && activeTurnUserTime === null) {
      const t = ev.data?.time ?? ev.time
      if (t !== undefined) activeTurnUserTime = t
    }
    if (ev.type === 'request/header' || ev.type === 'assistant/message') {
      if (inOpenTurn) {
        activeTurnHasModelActivity = true
      } else if (latestModelRequestTime === null) {
        const t = ev.data?.time ?? ev.time
        if (typeof t === 'number' && Number.isFinite(t)) latestModelRequestTime = t
      }
    } else if (latestDispatchCall === null && ev.type === 'tool/call' && BACKGROUND_DISPATCH_TOOLS.has(ev.data?.name)) {
      latestDispatchCall = { callId: ev.data.callId, toolName: ev.data.name, turn: evTurn ?? 0, time: ev.time }
    }
    // A newly-opened turn's user message, turn/start, or first-step request/header is not
    // prior-turn activity. Anchor cold-start idleMs strictly on closed turns (< openTurn).
    if (!inOpenTurn && previousClosedTurnEndTime === null && (ev.type === 'turn/end' || ev.type === 'turn/start')) {
      const t = ev.data?.time ?? ev.time
      if (typeof t === 'number' && Number.isFinite(t)) previousClosedTurnEndTime = t
    }
    if (passedOpenTurn && latestModelRequestTime !== null && latestDispatchCall !== null && previousClosedTurnEndTime !== null) break
  }
  if (previousClosedTurnEndTime !== null) {
    latestModelRequestTime = latestModelRequestTime === null
      ? previousClosedTurnEndTime
      : Math.max(latestModelRequestTime, previousClosedTurnEndTime)
  } else if (activeTurnUserTime !== null && (latestModelRequestTime === null || latestModelRequestTime === activeTurnUserTime)) {
    latestModelRequestTime = null
  }
  const elapsedMs = latestModelRequestTime === null ? null : Math.max(0, now - latestModelRequestTime)
  const idleTriggered = elapsedMs !== null && elapsedMs >= idleMs
  return {
    active: Boolean(latestDispatchCall || idleTriggered),
    dispatch: latestDispatchCall,
    idleTriggered,
    elapsedMs,
    latestModelRequestTime,
  }
}

function selectorIsTurnBased(...selectors) {
  for (const sel of selectors) {
    const raw = String(sel ?? '').trim()
    if (/^turn:\s*\d+$/i.test(raw) || /^turnsBack:\s*\d+$/i.test(raw) || /^(?:latest|latest-closed|auto)$/i.test(raw)) return true
  }
  return false
}

export function parseAutoSummary(raw) {
  const match = /^@auto(?:(?:\s*\|\s*|\s+)([\s\S]*))?$/i.exec(String(raw || '').trim())
  const tail = match?.[1] ? match[1].trim().replace(/^\|\s*/, '').trim() : ''
  return { auto: Boolean(match), tail }
}
function autoTokens(text) { return Math.ceil(Array.from(String(text || '')).length / 2) }
function autoChars(text) { return Array.from(String(text || '')).length }
const AUTO_SUMMARY_FIELD = /^(ask|concl|pipeline|files|fails|ids|open|fix):/

function clipAutoField(part, room) {
  const chars = Array.from(part)
  if (chars.length <= room) return part
  const recall = part.match(/\s*\[recall:\s*@call:[^\]]+\]\s*$/)
  if (!recall) return chars.slice(0, Math.max(0, room)).join('')
  const suffix = recall[0]
  const suffixChars = Array.from(suffix)
  if (suffixChars.length >= room) return suffixChars.slice(0, Math.max(0, room)).join('')
  const head = part.slice(0, part.length - suffix.length)
  return `${Array.from(head).slice(0, room - suffixChars.length).join('')}${suffix}`
}

const AUTO_WRITE_TOOLS = new Set([
  'write', 'edit', 'write_file', 'edit_file',
  'replace_file_content', 'multi_replace_file_content',
])

function writePathOfArgs(args) {
  return args?.file_path || args?.Path || args?.TargetFile || args?.path || ''
}

function shrinkAutoListField(part, key, capChars) {
  if (autoChars(part) <= capChars) return part
  const prefix = new RegExp(`^${key}:\\s*`).exec(part)?.[0] ?? `${key}: `
  const prefixLen = autoChars(prefix)
  const entries = part.slice(prefix.length).split(/[,，]\s*/).filter(Boolean)
  if (!entries.length) return `${prefix}…`
  const avail = Math.max(0, capChars - prefixLen)
  if (avail <= 1) return `${prefix}…`
  const kept = []
  let used = 0
  for (let i = 0; i < entries.length; i++) {
    const sep = kept.length ? 2 : 0
    const entryLen = autoChars(entries[i])
    const ellipsisReserve = i < entries.length - 1 ? 3 : 0
    if (used + sep + entryLen + ellipsisReserve <= avail) {
      kept.push(entries[i])
      used += sep + entryLen
    } else {
      break
    }
  }
  if (kept.length > 0) {
    return kept.length < entries.length ? `${prefix}${kept.join(', ')}, …` : `${prefix}${kept.join(', ')}`
  }
  if (avail >= 4) {
    return `${prefix}${Array.from(entries[0]).slice(0, avail - 1).join('')}…`
  }
  return `${prefix}…`
}

function firstAutoClause(part, key) {
  const prefix = new RegExp(`^${key}:\\s*`).exec(part)?.[0] ?? `${key}: `
  const first = part.slice(prefix.length).split(/\s*;\s*/).find(Boolean) ?? ''
  return first ? `${prefix}${first}` : part
}

function waterFillCaps(lengths, contentBudget) {
  const caps = new Array(lengths.length).fill(0)
  const unfixed = new Set(lengths.map((_, i) => i))
  let remaining = Math.max(0, contentBudget)
  while (unfixed.size > 0) {
    const share = Math.floor(remaining / unfixed.size)
    let settled = false
    for (const i of [...unfixed]) {
      if (lengths[i] <= share) {
        caps[i] = lengths[i]
        remaining -= lengths[i]
        unfixed.delete(i)
        settled = true
      }
    }
    if (!settled) {
      let extra = remaining - share * unfixed.size
      for (const i of unfixed) {
        caps[i] = share + (extra > 0 ? 1 : 0)
        if (extra > 0) extra--
      }
      break
    }
  }
  return caps
}

function fitTrunkItemsToBudget(trunkItems, restBudget) {
  if (!trunkItems.length || restBudget <= 0) return []
  const active = trunkItems.filter((it) => it.part)
  const sepTotal = (n) => Math.max(0, n - 1) * 3
  while (active.length > 1 && sepTotal(active.length) + active.length * 10 > restBudget) {
    const dropIdx = active.findLastIndex((it) => /^(?:ids|fails|pipeline):\s*(?:none|…)$/i.test(it.part))
    if (dropIdx >= 0) active.splice(dropIdx, 1)
    else active.pop()
  }
  const contentBudget = Math.max(0, restBudget - sepTotal(active.length))
  const caps = waterFillCaps(active.map((it) => autoChars(it.part)), contentBudget)
  return active.map((it, i) => (it.key === 'files' || it.key === 'ids'
    ? shrinkAutoListField(it.part, it.key, caps[i])
    : clipAutoField(it.part, caps[i]))).filter(Boolean)
}

/**
 * Hard cap for `@auto` text (v3.7 proportional conservation).
 * `tail` is always protected first, `ids:`/`files:` shrink cleanly while keeping leading files,
 * and `fix:`+`open:` are capped so `ask:`/`concl:`/`files:` are never starved.
 */
export function limitAutoSummary(text, maxTokens = DEFAULT_AUTO_SUMMARY_TOKENS) {
  const source = String(text || '').replace(/\s+/g, ' ').trim()
  const budget = Math.max(1, maxTokens * 2)
  if (autoChars(source) <= budget) return source
  if (!source.includes(' | ')) return Array.from(source).slice(0, budget).join('')
  const items = source.split(' | ').map((part, index, all) => {
    const key = AUTO_SUMMARY_FIELD.exec(part)?.[1] || ''
    const tail = index === all.length - 1 && !key
    return { part, key, tail }
  })
  const join = () => items.map((item) => item.part).join(' | ')

  // 1. Protect `tail` first and cap `fix:` + `open:` at `max(80, floor((budget - tailLen) * 0.25))`.
  const tailItem = items.find((item) => item.tail) || null
  const tailText = tailItem ? tailItem.part : ''
  const tailLen = autoChars(tailText)
  if (tailLen >= budget) return Array.from(tailText).slice(0, budget).join('')

  const nonTailBudget = Math.max(0, budget - tailLen - (tailText ? 3 : 0))
  const fixOpenCap = Math.min(nonTailBudget, Math.max(80, Math.floor((budget - tailLen) * 0.25)))
  const fixItems = items.filter((item) => item.key === 'fix')
  const openItems = items.filter((item) => item.key === 'open')
  const fixOpenItems = [...openItems, ...fixItems]
  const fixOpenLen = () => autoChars(fixOpenItems.map((item) => item.part).join(' | '))

  if (fixOpenItems.length && fixOpenLen() > fixOpenCap) {
    for (const item of fixOpenItems) {
      if (fixOpenLen() <= fixOpenCap) break
      item.part = firstAutoClause(item.part, item.key)
    }
    if (fixOpenLen() > fixOpenCap) {
      const seps = Math.max(0, fixOpenItems.length - 1) * 3
      const caps = waterFillCaps(fixOpenItems.map((item) => autoChars(item.part)), Math.max(0, fixOpenCap - seps))
      for (let i = 0; i < fixOpenItems.length; i++) {
        fixOpenItems[i].part = clipAutoField(fixOpenItems[i].part, caps[i])
      }
    }
  }
  if (autoChars(join()) <= budget) return join()

  // 2. Shrink `ids:` first, then cap `files:` at `min(360, floor(budget * 0.30))`, preserving at least the 1st file.
  for (const item of items) {
    if (autoChars(join()) <= budget) break
    if (item.key !== 'ids') continue
    const overflow = autoChars(join()) - budget
    const target = Math.max(6, autoChars(item.part) - overflow)
    item.part = shrinkAutoListField(item.part, 'ids', target)
  }
  const filesCap = Math.min(360, Math.floor(budget * 0.30))
  for (const item of items) {
    if (autoChars(join()) <= budget) break
    if (item.key !== 'files') continue
    if (autoChars(item.part) > filesCap) {
      item.part = shrinkAutoListField(item.part, 'files', filesCap)
    }
    const overflow = autoChars(join()) - budget
    if (overflow > 0) {
      const prefix = /^files:\s*/.exec(item.part)?.[0] ?? 'files: '
      const firstEntry = item.part.slice(prefix.length).split(/[,，]\s*/).find(Boolean) || ''
      const firstFileFloor = firstEntry ? Math.min(filesCap, autoChars(prefix) + autoChars(firstEntry) + 3) : 12
      const target = Math.max(firstFileFloor, autoChars(item.part) - overflow)
      if (target < autoChars(item.part)) {
        item.part = shrinkAutoListField(item.part, 'files', target)
      }
    }
  }
  for (const item of items) {
    if (autoChars(join()) <= budget) break
    if (item.key === 'ids') item.part = 'ids: …'
  }
  if (autoChars(join()) <= budget) return join()

  // 4. Allocate remaining >=75% trunk budget fairly so ask/concl/pipeline/files never disappear.
  const protectedParts = items
    .filter((item) => item.key === 'fix' || item.key === 'open' || item.tail)
    .map((item) => item.part)
    .filter(Boolean)
  const protectedText = protectedParts.join(' | ')
  const glue = protectedText ? 3 : 0
  const restBudget = Math.max(0, budget - autoChars(protectedText) - glue)
  const trunkItems = items.filter((item) => item.key !== 'fix' && item.key !== 'open' && !item.tail)
  const keptTrunk = fitTrunkItemsToBudget(trunkItems, restBudget)
  const finalOut = [keptTrunk.join(' | '), protectedText].filter(Boolean).join(' | ')
  return autoChars(finalOut) <= budget ? finalOut : Array.from(finalOut).slice(0, budget).join('')
}

function extractOpenItems(text) {
  const stripped = stripFencedCodeBlocks(text, { mode: 'drop' })
  const lines = String(stripped || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const items = []
  for (const line of lines.slice(-8)) {
    const cleaned = line.replace(/^[-*•]+\s*/, '').replace(/^\d+[.)]\s*/, '').trim()
    if (isFilteredOpenItemLine(cleaned)) continue
    const isQuestion = /[?？]\s*$/.test(cleaned)
    const isProposal = /^(?:open|proposal|next|todo|ask|建议|下一步|待确认|待办)\b/i.test(cleaned) || /^(?:是否|要不要|要否)/.test(cleaned)
    if (!isQuestion && !isProposal) continue
    const clipped = Array.from(cleaned).slice(0, 120).join('')
    if (clipped && !items.includes(clipped)) items.push(clipped)
    if (items.length >= 3) break
  }
  return items
}
/** 零 LLM 的确定性摘要；保留机器头/交付块/文件/失败命令，默认上限 600 tokens。 */
/** Strip nested compact wrappers while preserving the latest body and recall anchors. */
export function stripNestedCompactPrefixes(text) {
  let out = String(text || '').trim()
  let previous = ''
  while (out && out !== previous) {
    previous = out
    out = out.replace(/^(?:[a-z][\w -]*:\s*)?\[Compact(?:\s+(?:carried|turns:[\d,.\-]+|tok:~?\d+(?:\.\d+)?k?|topics:[a-z0-9,-]+|origin:(?:main|auto|mixed|pending)|at:[^\]\r\n]+))*\]\s*/i, '').trim()
  }
  return out
}

export function estimateApproxTextTokens(text) {
  const s = String(text ?? '')
  if (!s) return 0
  let cjk = 0
  let other = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.65 + other * 0.25))
}

export function formatApproxTokensTag(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1000) {
    const rounded = Math.max(10, Math.round(n / 10) * 10)
    if (rounded >= 1000) return '~1k'
    return `~${rounded}`
  }
  return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

export function estimateRecallableSpanTokens(session, seqs, fallbackTokens = 0) {
  let total = 0
  const seenCallIds = new Set()
  for (const seq of seqs || []) {
    const ev = getEvent(session, seq)
    if (!ev) continue
    if (ev.type === 'user/message' && !isNonHumanUserEvent(ev)) {
      const rawText = (ev.data?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const clean = stripInjectedSystemBlocks(rawText)
      if (clean) total += estimateApproxTextTokens(clean)
    } else if (ev.type === 'assistant/message') {
      for (const block of ev.data?.message?.content || []) {
        if (block.type === 'text' && block.text) {
          total += estimateApproxTextTokens(stripInlineAttachmentJson(block.text))
        } else if (block.type === 'tool-call') {
          const cid = block.id ? String(block.id) : ''
          if (cid && seenCallIds.has(cid)) continue
          if (cid) seenCallIds.add(cid)
          const argStr = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments || {})
          total += estimateApproxTextTokens(`${block.name || 'tool'}:${argStr.slice(0, 240)}`)
        }
      }
    } else if (ev.type === 'tool/call') {
      const cid = ev.data?.callId ? String(ev.data.callId) : ''
      if (cid && seenCallIds.has(cid)) continue
      if (cid) seenCallIds.add(cid)
      const argStr = typeof ev.data?.arguments === 'string' ? ev.data.arguments : JSON.stringify(ev.data?.arguments ?? ev.data?.args ?? {})
      total += estimateApproxTextTokens(`${ev.data?.name || 'tool'}:${argStr.slice(0, 240)}`)
    } else if (ev.type === 'tool/result') {
      const rawText = toolResultBlocks(ev.data?.message).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const text = stripInlineAttachmentJson(rawText)
      if (text) total += estimateApproxTextTokens(text.slice(0, 240))
    }
  }
  return total > 0 ? total : Math.max(0, Math.round(Number(fallbackTokens) || 0))
}

export function buildAutoSpanDigest(session, logInfo, seqs, maxTokens = DEFAULT_AUTO_SUMMARY_TOKENS) {
  const asks = [], conclusions = [], pipelines = [], files = new Set(), ids = new Set(), fails = []
  let lastAssistant = null
  let lastAssistantSeq = -1
  const first = (text, max) => String(text || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean)?.slice(0, max) || ''
  for (const seq of seqs || []) {
    const ev = getEvent(session, seq)
    if (!ev) continue
    if (ev.type === 'user/message' && !isNonHumanUserEvent(ev)) {
      const rawText = (ev.data?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const text = stripInjectedSystemBlocks(rawText)
      if (!text) continue
      const head = text.match(/relay_dispatch_v2:\s*1[^\r\n]*/)?.[0]
      const taskNotifBody = /<task-notification>([\s\S]*?)<\/task-notification>/i.exec(text)?.[1] || ''
      const taskNotifId = taskNotifBody
        ? (
            /pipeline_id:\s*(p-[a-z0-9-]+)/i.exec(taskNotifBody)?.[1]
            || /<task-id>([^<\s\r\n]+)<\/task-id>/i.exec(taskNotifBody)?.[1]
            || /job[_\s-]*id:\s*([^\s<\r\n]+)/i.exec(taskNotifBody)?.[1]
            || 'task'
          )
        : ''
      const bgWakeM = /background job\s+([^\s(]+)(?:\s*\([^)]*?pipeline\s+(p-[a-z0-9-]+)\))?.*?finished/i.exec(text)
        || /pipeline_id:\s*(p-[a-z0-9-]+)/i.exec(text)
      const wakeId = bgWakeM
        ? (bgWakeM[2] || bgWakeM[1])
        : taskNotifId
      if (head) {
        pipelines.push(head)
        if (wakeId) asks.push(`[派发唤醒 ${wakeId}]`)
      } else if (wakeId) {
        asks.push(`[派发唤醒 ${wakeId}]`)
      } else {
        const line = first(text, 360)
        if (line) asks.push(line)
      }
      for (const match of text.matchAll(/^(?:changed_files|verification):\s*(.+)$/gim)) conclusions.push(match[0].slice(0, 360))
    } else if (ev.type === 'assistant/message') {
      if (seq >= lastAssistantSeq) { lastAssistantSeq = seq; lastAssistant = ev }
      const rawText = (ev.data?.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const text = stripInlineAttachmentJson(rawText)
      const line = first(text, 600); if (line) conclusions.push(line)
      for (const block of ev.data?.message?.content || []) if (block.type === 'tool-call') {
        if (block.id) ids.add(String(block.id))
        if (AUTO_WRITE_TOOLS.has(block.name)) {
          try {
            const args = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
            const p = writePathOfArgs(args)
            if (p) files.add(p)
          } catch {}
        }
      }
    } else if (ev.type === 'tool/call') {
      if (ev.data?.callId) ids.add(String(ev.data.callId))
      if (AUTO_WRITE_TOOLS.has(ev.data?.name)) {
        let args = ev.data?.arguments ?? ev.data?.args
        if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = null } }
        const p = writePathOfArgs(args)
        if (p) files.add(p)
      }
    } else if (ev.type === 'tool/result') {
      const callId = ev.data?.message?.source?.callId
      if (callId) ids.add(String(callId))
      const rawText = toolResultBlocks(ev.data?.message).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const text = stripInlineAttachmentJson(rawText)
      const head = text.match(/relay_dispatch_v2:\s*1[^\r\n]*/)?.[0]; if (head) pipelines.push(head)
      if (/\[exit code: [1-9]\d*\]/.test(text)) fails.push(first(text, 80))
    }
  }
  const spanEvents = (seqs || []).map((seq) => getEvent(session, seq)).filter(Boolean)
  const assistantText = (lastAssistant?.data?.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
  const lastAssistantIdx = lastAssistant ? spanEvents.lastIndexOf(lastAssistant) : -1
  const laterEvents = lastAssistantIdx >= 0 ? spanEvents.slice(lastAssistantIdx + 1) : []
  const openItems = filterResolvedOpenItems(extractOpenItems(assistantText), laterEvents)
  const turns = [...new Set((seqs || []).map((s) => logInfo?.eventTurnMap?.get(s)).filter(Boolean))]
  const salience = collectSalience(spanEvents)
  for (const item of salience.openItems) if (!openItems.includes(item)) openItems.push(item)
  const recentCorrections = salience.corrections.slice(-2)
  for (const item of recentCorrections) if (!asks.includes(item)) asks.unshift(item)
  const fix = recentCorrections.join(' ; ')
  const legacy = `[Auto T${formatTurnsLabel(turns) || '?'}] ask: ${asks.at(-1) || '(none)'} | concl: ${conclusions.at(-1) || '(none)'} | pipeline: ${pipelines.at(-1) || 'none'} | files: ${[...files].join(', ') || 'none'} | ids: ${[...ids].join(', ') || 'none'} | fails: ${fails.join('; ') || 'none'}${fix ? ` | fix: ${fix}` : ''} | open: ${openItems.join(' ; ') || 'none'}`
  const limited = limitAutoSummary(legacy, maxTokens)
  const sections = renderSalienceSections({
    corrections: recentCorrections,
    openItems,
    anchors: [...files, ...ids].slice(0, 12),
    narrative: conclusions.slice(-2),
  })
  const budget = Math.max(1, maxTokens * 2)
  const combined = `${sections}\n${limited}`
  if ([...combined].length <= budget) return combined
  if (recentCorrections.length) {
    const head = `## 决定与纠正\n${recentCorrections.join('\n')}`
    if ([...`${head}\n${limited}`].length <= budget) return `${head}\n${limited}`
  }
  return limited
}

/**
 * Return old summary checkpoints whose complete leaf set is owned by another
 * checkpoint. Equal sets keep the newest node; partial overlaps are untouched.
 * No text is generated and no session mutation happens here.
 */
export function findRedundantSummaryCheckpoints(session, excludedSeqs = []) {
  const excluded = new Set(excludedSeqs)
  const events = getAllEvents(session)
  const nodes = (session?.surface?.nodes ?? []).map((seq) => {
    const ev = getEvent(session, seq)
    if (!isSummaryCheckpointEvent(ev)) return null
    const leafSeqs = resolveLeafSurfaceSeqs(events, [seq])
    return leafSeqs.length ? { seq, leaves: new Set(leafSeqs) } : null
  }).filter(Boolean)
  const redundant = []
  for (const a of nodes) {
    if (excluded.has(a.seq)) continue
    const owner = nodes.find((b) => b.seq !== a.seq && b.leaves.size >= a.leaves.size
      && (b.leaves.size > a.leaves.size || b.seq > a.seq)
      && [...a.leaves].every((seq) => b.leaves.has(seq)))
    if (owner) redundant.push(a.seq)
  }
  return redundant.sort((a, b) => a - b)
}

function buildSpanPlan(session, tokenMeter, fields, minSavingsTokens, config = {}) {
  const {
    from,
    to,
    resolvedFrom,
    resolvedTo,
    summary,
    allowMerge,
    startSeq,
    endSeq,
    resolvedTurns,
    turns,
  } = fields
  let { shadowedSeqs, clusters } = fields

  const events = getAllEvents(session)
  const logInfo = inspectSessionLog(session)
  const topicIndexing = config?.topicIndexing === true
  const redundantSummarySeqs = findRedundantSummaryCheckpoints(session, shadowedSeqs)
  if (redundantSummarySeqs.length) {
    const baseSeqs = [...shadowedSeqs]
    shadowedSeqs = [...baseSeqs, ...redundantSummarySeqs]
    const ordered = new Map((session?.surface?.nodes ?? []).map((seq, index) => [seq, index]))
    shadowedSeqs.sort((a, b) => (ordered.get(a) ?? 0) - (ordered.get(b) ?? 0))
    // Keep the original contiguous span intact. Covered checkpoints can be
    // anywhere on the surface and must be pruned independently, never by a
    // broad replace that would also shadow unrelated nodes between them.
    clusters = [...(clusters?.length ? clusters : [{ seqs: baseSeqs }]), ...redundantSummarySeqs.map((seq) => ({ seqs: [seq] }))]
  }
  const leafSeqs = resolveLeafSurfaceSeqs(events, shadowedSeqs)
  const minLeaf = leafSeqs.length > 0 ? leafSeqs[0] : startSeq
  const maxLeaf = leafSeqs.length > 0 ? leafSeqs[leafSeqs.length - 1] : endSeq

  const measurement = tokenMeter.measure(session)
  const pricedBySeq = new Map()
  for (const n of measurement.nodes) pricedBySeq.set(n.seq, nodeTokens(n))
  const shadowedTokenCount = shadowedSeqs.reduce((acc, s) => acc + (pricedBySeq.get(s) ?? 0), 0)
  const upstreamShadowedTokens = Number(fields.upstreamShadowedTokens) > 0
    ? Math.round(Number(fields.upstreamShadowedTokens))
    : 0
  const effectiveShadowedTokenCount = Math.max(shadowedTokenCount, upstreamShadowedTokens)

  const ranges = clusters?.length > 1
    ? clusters.map((c) => {
        const leaves = resolveLeafSurfaceSeqs(events, c.seqs)
        return [leaves[0] ?? c.seqs[0], leaves.at(-1) ?? c.seqs.at(-1)]
      })
    : leafRanges(leafSeqs).map((r) => /^S(\d+)-(\d+)$/.exec(r).slice(1).map(Number))
  if (!ranges.length) ranges.push([minLeaf, maxLeaf])
  const turnLabel = Array.isArray(resolvedTurns) && resolvedTurns.length > 0 ? ` turns:${formatTurnsLabel(resolvedTurns)}` : ''
  const recallTag = `[recall: ${formatSpanTag(ranges, resolvedTurns)}]`
  const carried = (fields.carried ?? []).map((ev) => carriedSummaryBlock(ev, events, logInfo, config, session))
  const auto = parseAutoSummary(summary)

  // v5 topics (C-21): explicit topics win; otherwise deterministic inference.
  const explicit = sanitizeExplicitTopics(fields.topics)
  const inferred = inferSpanTopics({
    events, logInfo, seqs: shadowedSeqs, summaryText: typeof summary === 'string' ? summary : '', explicitTopics: fields.topics, config,
  })
  const topics = explicit.topics.length ? explicit.topics : inferred.topics
  const droppedTopics = explicit.dropped

  // v5 L1 sub-span ledger + Timeline (C-23): only on mergeSummaries && topicIndexing.
  let subSpans = []
  let timelineBlock = ''
  if (allowMerge && topicIndexing) {
    subSpans = extractSubSpansForMerge(session, events, logInfo, shadowedSeqs, config)
    timelineBlock = renderTopicTimelineBlock(subSpans, recallTag)
  }

  const explicitOrigin = typeof fields.origin === 'string' && /^(?:main|auto|mixed|pending)$/i.test(fields.origin)
    ? fields.origin.toLowerCase()
    : ''
  const origin = explicitOrigin || (!auto.auto ? (parseBlockOrigin(summary) || 'main') : (auto.tail ? 'mixed' : 'auto'))
  let resolvedSummary
  if (auto.auto) {
    const digest = buildAutoSpanDigest(session, logInfo, shadowedSeqs)
    if (allowMerge) {
      // C-27: @auto + mergeSummaries is allowed; deterministic renderL1 synthesis.
      const blocks = (fields.carried ?? []).map((ev) => ({
        text: extractSummaryText(ev),
        level: 'L0',
        recallTags: extractRecallTags(extractSummaryText(ev)),
      }))
      const mergedText = stripSummaryWrapper(renderL1(blocks, formatTurnsLabel(resolvedTurns ?? [])))
      resolvedSummary = auto.tail ? `[Main] ${auto.tail} [/Main]\n${mergedText}` : mergedText
    } else {
      const cleanDigest = stripNestedCompactPrefixes(digest)
      const limitedDigest = autoChars(cleanDigest) <= DEFAULT_AUTO_SUMMARY_TOKENS * 2
        ? cleanDigest
        : limitAutoSummary(cleanDigest)
      resolvedSummary = auto.tail ? `[Main] ${auto.tail} [/Main] ${limitedDigest}` : limitedDigest
    }
  } else {
    resolvedSummary = summary.trim()
  }
  // C-22: remove literal wrapper lines for every caller before framing.
  resolvedSummary = stripNestedCompactPrefixes(stripSummaryWrapper(resolvedSummary))
  if (timelineBlock) resolvedSummary = `${resolvedSummary}\n${timelineBlock}`
  const recallableTokenCount = estimateRecallableSpanTokens(session, leafSeqs.length ? leafSeqs : shadowedSeqs, effectiveShadowedTokenCount)
  const approxTokensTag = formatApproxTokensTag(recallableTokenCount)
  const tokToken = approxTokensTag ? ` tok:${approxTokensTag}` : ''
  const topicsToken = topicIndexing && topics.length ? ` topics:${topics.join(',')}` : ''
  const formattedText = [...carried, `[Compact${turnLabel}${tokToken}${topicsToken} origin:${origin}] ${resolvedSummary} ${recallTag}`].join('\n')
  const summaryBlocks = [{ type: 'text', text: formattedText }]
  const framedContent = [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summaryBlocks,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]

  const tempCompactionId = randomUUID()
  const previewMessage = createUserMessage({
    content: framedContent,
    source: compactCheckpointSource(tempCompactionId, fields.sourceCommandId, session),
  })
  let newTokenCount = tokenMeter.estimateMessage(previewMessage)
  if (Array.isArray(clusters) && clusters.length > 1) {
    for (let i = 1; i < clusters.length; i++) {
      const cSeqs = clusters[i].seqs
      const cLeaves = resolveLeafSurfaceSeqs(events, cSeqs)
      const cMin = cLeaves.length > 0 ? cLeaves[0] : cSeqs[0]
      const cMax = cLeaves.length > 0 ? cLeaves.at(-1) : cSeqs.at(-1)
      const elideMsg = createUserMessage({
        content: [{ type: 'text', text: `[Compact elided turns:${formatTurnsLabel([...new Set(cLeaves.map((seq) => logInfo.eventTurnMap.get(seq)).filter(Boolean))] || `${cMin}-${cMax}`)} → summarized above, ${recallTag}]` }],
        source: makeElideSource(session, tempCompactionId),
      })
      newTokenCount += tokenMeter.estimateMessage(elideMsg)
    }
  }
  const savings = effectiveShadowedTokenCount - newTokenCount
  const allowZeroSavings = fields.allowZeroSavings === true

  if (!allowZeroSavings) {
    if (newTokenCount >= effectiveShadowedTokenCount) {
      throw new Error(`span replacement (${newTokenCount} tokens) is not smaller than shadowed range (${effectiveShadowedTokenCount} tokens)`)
    }
    if (savings < minSavingsTokens) {
      throw new Error(`span token savings (${savings} tokens) is below minimum threshold (${minSavingsTokens} tokens)`)
    }
  }

  const compactedSeqs = [...shadowedSeqs]
  return {
    kind: 'span',
    from,
    to,
    resolvedFrom,
    resolvedTo,
    summary: resolvedSummary,
    origin,
    mergeSummaries: allowMerge,
    level: allowMerge ? 'L1' : 'L0',
    topicIndexing,
    topics,
    droppedTopics,
    subSpans,
    startSeq: shadowedSeqs[0] ?? startSeq,
    endSeq: shadowedSeqs.at(-1) ?? endSeq,
    shadowedSeqs,
    compactedSeqs,
    sourceEventSeqs: compactedSeqs,
    leafSeqs,
    minLeaf,
    maxLeaf,
    shadowedTokenCount,
    recallableTokenCount,
    approxTokensTag,
    ...(upstreamShadowedTokens > 0 ? { upstreamShadowedTokens: effectiveShadowedTokenCount } : {}),
    ...(allowZeroSavings ? { allowZeroSavings: true } : {}),
    ...(fields.sourceCommandId !== undefined ? { sourceCommandId: fields.sourceCommandId } : {}),
    newTokenCount,
    savings,
    recallTag,
    summaryBlocks,
    framedContent,
    ...(Array.isArray(resolvedTurns) ? { resolvedTurns: [...resolvedTurns] } : {}),
    ...(Array.isArray(turns) ? { turns: [...turns] } : {}),
    ...(Array.isArray(clusters) ? { clusters: clusters.map((c) => ({ seqs: [...c.seqs] })) } : {}),
    carriedSeqs: (fields.carried ?? []).map((ev) => ev.seq),
    redundantSummarySeqs,
    detachedCount: fields.detachedCount ?? 0,
    frontierIndex: fields.frontierIndex,
    prefixClass: fields.prefixClass ?? (allowMerge ? 'rewrite' : 'append'),
  }
}

function planTurnsSpanCompaction(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodes, nodeTurnsList, config = {}) {
  const summary = spanSpec.summary
  const allowMerge = spanSpec?.mergeSummaries === true
  const resolvedTurns = resolveSpanTurns(spanSpec, logInfo)
  const targetTurnSet = new Set(resolvedTurns)
  const label = formatTurnsLabel(resolvedTurns)

  const eventAt = (idx) => getAllEvents(session)[surfaceNodes[idx]]
  const turnIndices = []
  for (let idx = 0; idx < surfaceNodes.length; idx++) {
    const ev = eventAt(idx)
    const nt = nodeTurnsList[idx]
    if (!ev || !nt) continue
    const intersects = [...nt.turns].some((t) => targetTurnSet.has(t))
    if (!intersects) continue
    if (logInfo.openTurn !== null && (nt.turns.has(logInfo.openTurn) || nt.maxTurn >= logInfo.openTurn)) continue
    if (isSystemPromptSnapshotEvent(ev) || isProtectedSystemNode(session, surfaceNodes[idx])) continue
    // Detached checkpoints and tombstones are part of the physical turn slice.
    // Checkpoints are carried verbatim; tombstones carry no independent content.
    if ((isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev)) && allowMerge !== false) turnIndices.push(idx)
    else if (!isSummaryCheckpointEvent(ev) && !isElidedPlaceholderEvent(ev)) turnIndices.push(idx)
  }

  if (turnIndices.length === 0) {
    throw new Error(`span turns [${label}] has no uncompacted closed-turn events to compact`)
  }

  // Group contiguous surface runs per selected turn cluster so intra-turn single-result
  // replacements (tool/result with surfaceOp !== 'append') and system-prompt snapshots
  // inside a turn never split an assistant tool-call from its tool/result.
  const indexRuns = []
  let curRun = null
  for (const idx of turnIndices) {
    if (!curRun) {
      curRun = { startIdx: idx, endIdx: idx }
      indexRuns.push(curRun)
      continue
    }
    let canBridge = true
    for (let k = curRun.endIdx + 1; k < idx; k++) {
      const midEv = eventAt(k)
      const midNt = nodeTurnsList[k]
      const midInTurns = midNt && [...midNt.turns].some((t) => targetTurnSet.has(t))
      if (isProtectedSystemNode(session, surfaceNodes[k])) throw new Error(`span turns [${label}] cannot overwrite protected ${midEv?.type} at seq ${surfaceNodes[k]}`)
      if (!midInTurns && !isSystemPromptSnapshotEvent(midEv)) {
        canBridge = false
        break
      }
      if ((isSummaryCheckpointEvent(midEv) || isElidedPlaceholderEvent(midEv)) && !allowMerge) {
        canBridge = false
        break
      }
    }
    if (canBridge) curRun.endIdx = idx
    else {
      curRun = { startIdx: idx, endIdx: idx }
      indexRuns.push(curRun)
    }
  }

  const clusters = []
  const targetSeqs = []
  for (const run of indexRuns) {
    let s = run.startIdx
    let e = run.endIdx
    while (s <= e && isSystemPromptSnapshotEvent(eventAt(s))) s++
    while (e >= s && isSystemPromptSnapshotEvent(eventAt(e))) e--
    if (s > e) continue
    const seqs = surfaceNodes.slice(s, e + 1)
    const hasUncompacted = seqs.some((seq) => {
      const ev = getAllEvents(session)[seq]
      return ev && !isSystemPromptSnapshotEvent(ev) && (ev.surfaceOp === 'append' || (allowMerge && (isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev))))
    })
    if (!hasUncompacted) continue
    clusters.push({ seqs })
    for (const seq of seqs) {
      if (isProtectedSystemNode(session, seq)) {
        throw new Error(`span turns [${label}] cannot overwrite ${getEvent(session, seq)?.type} at seq ${seq}`)
      }
      targetSeqs.push(seq)
    }
  }

  if (clusters.length === 0) {
    throw new Error(`span turns [${label}] has no compactable closed-turn events`)
  }

  for (const cluster of clusters) {
    const clusterStart = cluster.seqs[0]
    const clusterEnd = cluster.seqs.at(-1)
    if (!toolPairingBalancedBefore(session, clusterStart)) {
      throw new Error(`span turns [${label}] start at seq ${clusterStart} is not tool-pairing balanced before it (would split a tool-call/result pair)`)
    }
    if (!toolPairingBalancedAfter(session, clusterEnd)) {
      throw new Error(`span turns [${label}] end at seq ${clusterEnd} is not tool-pairing balanced after it (would split a tool-call/result pair or step is still open)`)
    }
  }

  const firstCluster = clusters[0]
  const carried = clusters.flatMap((cluster) => cluster.seqs.map((seq) => getEvent(session, seq)).filter((ev) => isSummaryCheckpointEvent(ev) && !allowMerge))
  const detachedCount = carried.filter((ev) => surfaceNodes.indexOf(ev.seq) > 0 && surfaceNodes.slice(0, surfaceNodes.indexOf(ev.seq)).some((seq) => !isSummaryCheckpointEvent(getEvent(session, seq)))).length
  const from = spanSpec.from ?? `turn:${resolvedTurns[0]}`
  const to = spanSpec.to ?? `turn:${resolvedTurns.at(-1)}`
  return buildSpanPlan(session, tokenMeter, {
    from,
    to,
    resolvedFrom: `turn:${resolvedTurns[0]}`,
    resolvedTo: `turn:${resolvedTurns.at(-1)}`,
    summary,
    origin: spanSpec.origin,
    allowMerge,
    startSeq: firstCluster.seqs[0],
    endSeq: firstCluster.seqs.at(-1),
    shadowedSeqs: targetSeqs,
    resolvedTurns,
    turns: Array.isArray(spanSpec.turns) ? [...spanSpec.turns] : [...resolvedTurns],
    clusters,
    carried,
    detachedCount,
    topics: spanSpec.topics,
    upstreamShadowedTokens: spanSpec.upstreamShadowedTokens,
    allowZeroSavings: spanSpec.allowZeroSavings === true,
    sourceCommandId: spanSpec.sourceCommandId,
  }, minSavingsTokens, config)
}

export function summaryFrontierIndex(session) {
  const nodes = session?.surface?.nodes ?? []
  let index = 0
  if (isV4Session(session) && getEvent(session, nodes[0])?.type === 'system/message') index = 1
  while (index < nodes.length) {
    const ev = getEvent(session, nodes[index])
    if (isSummaryCheckpointEvent(ev) || ev?.type === 'developer/message') index++
    else break
  }
  return index
}
export function classifySurfaceNode(session, seq, logInfo = inspectSessionLog(session)) {
  const ev = getEvent(session, seq), index = session.surface.nodes.indexOf(seq)
  const turns = resolveSurfaceNodeTurns(session, seq, logInfo)
  if (isV4Session(session) && index === 0 && ev?.type === 'system/message') return { kind: 'HEAD', ev, index, turns }
  if (ev?.type === 'developer/message') return { kind: 'DEV', ev, index, turns }
  if (ev?.type === 'system/message') return { kind: isProtectedSystemNode(session, seq) ? 'SYS_LATEST' : 'SYS_STALE', ev, index, turns }
  if (isSystemPromptSnapshotEvent(ev)) return { kind: 'SNAP', ev, index, turns }
  if (isSummaryCheckpointEvent(ev)) return { kind: index < summaryFrontierIndex(session) ? 'CP_PREFIX' : 'CP_DETACHED', ev, index, turns }
  if (isElidedPlaceholderEvent(ev)) return { kind: 'TOMB', ev, index, turns }
  if (logInfo.openTurn !== null && turns.maxTurn >= logInfo.openTurn) return { kind: 'OPEN', ev, index, turns }
  if (ev?.type === 'tool/result' && ev.surfaceOp !== 'append') return { kind: 'SINGLE', ev, index, turns }
  if (ev?.surfaceOp === 'append' && ['user/message', 'assistant/message', 'tool/result'].includes(ev.type)) return { kind: 'RAW', ev, index, turns }
  return { kind: 'DEV', ev, index, turns }
}
function planContinuousSlice(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodes, nodeTurnsList, startIdx, endIdx, from, to, resolvedFrom, resolvedTo, config = {}) {
  const allowMerge = spanSpec?.mergeSummaries === true
  const policy = spanSpec?.detachedPolicy ?? 'allow'
  if (!['allow', 'snap', 'reject'].includes(policy)) throw new Error(`invalid detachedPolicy "${policy}"`)
  const classes = surfaceNodes.map((seq) => classifySurfaceNode(session, seq, logInfo))
  const frontier = summaryFrontierIndex(session)
  if (!allowMerge && startIdx < frontier) {
    startIdx = frontier
    resolvedFrom = nodeTurnsList[startIdx]?.minTurn > 0 ? `turn:${nodeTurnsList[startIdx].minTurn}` : resolvedFrom
  }
  if (startIdx > endIdx) throw new Error('nothing to compact')
  const detachedBefore = classes.slice(frontier, startIdx).filter((c) => c.kind === 'CP_DETACHED').length
  if (policy === 'reject' && detachedBefore) throw new Error(`detached checkpoint(s) before requested start: ${detachedBefore}`)
  if (policy === 'snap') { startIdx = frontier; resolvedFrom = nodeTurnsList[startIdx]?.minTurn > 0 ? `turn:${nodeTurnsList[startIdx].minTurn}` : resolvedFrom }
  const clusters = []
  let current = null
  for (let i = startIdx; i <= endIdx; i++) {
    const c = classes[i]
    const barrier = ['HEAD', 'SYS_LATEST', 'DEV', 'OPEN'].includes(c.kind) || (c.kind === 'CP_PREFIX' && !allowMerge)
    if (barrier) { current = null; continue }
    if (!current) { current = { start: i, end: i, seqs: [] }; clusters.push(current) }
    current.end = i; current.seqs.push(surfaceNodes[i])
  }
  const trimmed = []
  for (const cluster of clusters) {
    let start = cluster.start, end = cluster.end
    while (start <= end && classes[start].kind === 'SNAP') start++
    while (end >= start && classes[end].kind === 'SNAP') end--
    if (start > end) continue
    const seqs = surfaceNodes.slice(start, end + 1)
    const selectedClasses = classes.slice(start, end + 1)
    const absorbOnly = spanSpec?.from === 'auto' || spanSpec?.from === 'latest-compacted'
    if (!selectedClasses.some((c) => c.kind === 'RAW' || c.kind === 'SINGLE' || (allowMerge && c.kind === 'CP_PREFIX') || (absorbOnly && (c.kind === 'TOMB' || c.kind === 'CP_DETACHED')))) continue
    trimmed.push({ seqs })
  }
  if (!trimmed.length) throw new Error('nothing to compact: no RAW/SINGLE nodes outside barriers')
  const safety = computeSurfaceCutSafety(session, logInfo)
  for (const cluster of trimmed) {
    const start = surfaceNodes.indexOf(cluster.seqs[0]), end = surfaceNodes.indexOf(cluster.seqs.at(-1))
    if (safety.unsafe[start] || safety.unsafe[end + 1]) throw new Error(`span cluster ${cluster.seqs[0]}..${cluster.seqs.at(-1)} would split a tool-call/result pair`)
    const owned = new Set(cluster.seqs)
    for (const defect of safety.defects) {
      const defectSeq = surfaceNodes[defect.index]
      if (!owned.has(defectSeq) && safety.turnOf[defect.index] > 0) {
        const anySelectedTurn = cluster.seqs.some((seq) => nodeTurnsList[surfaceNodes.indexOf(seq)]?.turns.has(safety.turnOf[defect.index]))
        if (anySelectedTurn) throw new Error(`defective turn ${safety.turnOf[defect.index]} must be compacted or excluded as a whole`)
      }
    }
  }
  const carried = trimmed.flatMap((c) => c.seqs.map((seq) => getEvent(session, seq)).filter((ev) => isSummaryCheckpointEvent(ev) && !allowMerge))
  const rawTurns = new Set()
  for (const c of trimmed) for (const seq of c.seqs) {
    const cls = classes[surfaceNodes.indexOf(seq)]
    const mergedCheckpoint = allowMerge && (cls.kind === 'CP_DETACHED' || cls.kind === 'CP_PREFIX')
    if (cls.kind === 'RAW' || cls.kind === 'SINGLE' || mergedCheckpoint) {
      for (const turn of cls.turns.turns) if (turn > 0) rawTurns.add(turn)
    }
  }
  const skippedRawBefore = classes.slice(frontier, startIdx).filter((c) => c.kind === 'RAW' || c.kind === 'SINGLE').length
  return buildSpanPlan(session, tokenMeter, {
    from, to, resolvedFrom, resolvedTo, summary: spanSpec.summary, origin: spanSpec.origin, allowMerge,
    startSeq: trimmed[0].seqs[0], endSeq: trimmed[0].seqs.at(-1),
    shadowedSeqs: trimmed.flatMap((c) => c.seqs), clusters: trimmed, carried,
    resolvedTurns: [...rawTurns].sort((a, b) => a - b),
    topics: spanSpec.topics,
    upstreamShadowedTokens: spanSpec.upstreamShadowedTokens,
    allowZeroSavings: spanSpec.allowZeroSavings === true,
    sourceCommandId: spanSpec.sourceCommandId,
    detachedCount: carried.length, frontierIndex: frontier,
    prefixClass: allowMerge && startIdx < frontier ? 'rewrite' : 'append',
    detachedWarning: skippedRawBefore ? `前面还有未压缩内容；下次使用 from:"auto" 自动携带合拢。` : '',
  }, minSavingsTokens, config)
}

/**
 * Plan and validate a span compaction on the current surface.
 *
 * Turn-based spans keep the `<compacted-summary>` prefix byte-immutable:
 * - A start that lands on an existing summary snaps right to the next uncompacted closed append
 *   unless `spanSpec.mergeSummaries === true`.
 * - If a summary bounds the nodes immediately before `startIdx`, and those nodes are uncompacted
 *   closed appends, `startIdx` auto-bridges to the first of them. A gap that reaches the surface
 *   head without a summary is left alone, so an explicit later `from` is not rewritten into turn 1.
 * - A summary strictly inside the range truncates the span in front of it unless `mergeSummaries`.
 *
 * When `spanSpec.turns` is set, only uncompacted events on those (possibly non-contiguous) closed
 * turns are collected. Unselected intermediate turns stay on the surface; existing
 * `<compacted-summary>` nodes are skipped unless `mergeSummaries === true`.
 */
function compactableClosedFloor(session, logInfo, surfaceNodes, nodeTurnsList, fromSelector) {
  const rawFrom = String(fromSelector ?? 'auto').trim()
  if (/^(?:auto|latest-compacted)$/i.test(rawFrom)) {
    const startIdx = summaryFrontierIndex(session)
    for (let idx = startIdx; idx < surfaceNodes.length; idx++) {
      const ev = getEvent(session, surfaceNodes[idx])
      const nt = nodeTurnsList[idx]
      if (!ev || ev.surfaceOp !== 'append' || !nt || nt.minTurn < 1) continue
      if (logInfo.openTurn !== null && nt.maxTurn >= logInfo.openTurn) continue
      if (isSystemPromptSnapshotEvent(ev) || isSummaryCheckpointEvent(ev) || isProtectedSystemNode(session, surfaceNodes[idx])) continue
      return nt.minTurn
    }
    return null
  }
  const turnMatch = /^turn:\s*(\d+)$/i.exec(rawFrom)
  if (turnMatch) return Number(turnMatch[1])
  const backMatch = /^turnsBack:\s*(\d+)$/i.exec(rawFrom)
  if (backMatch) return (logInfo.openTurn ?? logInfo.lastTurn) - Number(backMatch[1])
  if (/^(?:latest|latest-closed)$/i.test(rawFrom)) return latestClosedTurn(logInfo)
  return null
}

export function planSpanCompaction(session, tokenMeter, spanSpec, minSavingsTokens = DEFAULT_MIN_SAVINGS_TOKENS, config = {}) {
  const { to, summary } = spanSpec
  // Absorb duplicate summaries only alongside an actual new compaction. A
  // dedicated zero-output operation is deliberately absent to avoid hot-cache
  // prefix shifts. Epoch merging itself is cold-start only.
  // PMW already paid for the prefix miss (cold cache or an earlier rewrite). §6.2 merges inside that window.
  if (spanSpec.mergeSummaries === true && epochRecord(session).pmw?.open !== true) {
    const now = spanSpec.now ?? Date.now()
    const freeRide = inspectFreeRideWindow(session, inspectSessionLog(session), {}, now)
    if (freeRide.elapsedMs === null || freeRide.elapsedMs < DEFAULT_PIGGYBACK_IDLE_MS) {
      throw new Error('mergeSummaries requires a cold start (idleMs >= 300000)')
    }
  }
  const from = spanSpec.from ?? 'auto'
  let effectiveFrom = spanSpec.resolvedFrom ?? from
  const effectiveTo = spanSpec.resolvedTo ?? to
  if (typeof summary !== 'string' || summary.trim().length === 0) {
    throw new Error('span summary must be a non-empty string')
  }
  // C-27: the @auto+mergeSummaries throw is lifted; buildSpanPlan synthesizes deterministic L1 text.

  const logInfo = inspectSessionLog(session)
  if (logInfo.unmatchedCompactionStart) {
    throw new Error('compaction lock is already active on this session (unmatched compaction/start)')
  }

  // C-26: internal seq-list path, honoured only with mergeSummaries. Not in the tool schema.
  if (spanSpec.mergeSummaries === true && Array.isArray(spanSpec.shadowedCheckpointSeqs) && spanSpec.shadowedCheckpointSeqs.length) {
    const surfaceNodesAll = [...session.surface.nodes]
    const seqs = [...new Set(spanSpec.shadowedCheckpointSeqs)].sort((a, b) => a - b)
    let firstIdx = -1
    let lastIdx = -1
    const idxOf = new Map(surfaceNodesAll.map((seq, i) => [seq, i]))
    for (const seq of seqs) {
      const idx = idxOf.get(seq)
      if (idx === undefined || !isSummaryCheckpointEvent(getEvent(session, seq))) {
        throw new Error(`shadowedCheckpointSeqs: seq ${seq} is not an adjacent summary checkpoint on the surface`)
      }
      if (firstIdx === -1 || idx < firstIdx) firstIdx = idx
      if (idx > lastIdx) lastIdx = idx
    }
    for (let k = firstIdx; k <= lastIdx; k++) {
      if (!seqs.includes(surfaceNodesAll[k])) throw new Error('shadowedCheckpointSeqs: seqs must be an adjacent summary-checkpoint run on the surface')
    }
    return planContinuousSlice(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodesAll,
      surfaceNodesAll.map((seq) => resolveSurfaceNodeTurns(session, seq, logInfo)),
      firstIdx, lastIdx, spanSpec.from ?? `S${seqs[0]}`, spanSpec.to ?? `S${seqs.at(-1)}`,
      `turn:${resolveSurfaceNodeTurns(session, seqs[0], logInfo).minTurn || 1}`, `turn:${resolveSurfaceNodeTurns(session, seqs.at(-1), logInfo).maxTurn || 1}`, config)
  }

  const allSurfaceNodes = [...session.surface.nodes]
  if (allSurfaceNodes.length === 0) throw new Error('session surface is empty')
  const surfaceNodes = allSurfaceNodes

  const nodeTurnsList = surfaceNodes.map((seq) => resolveSurfaceNodeTurns(session, seq, logInfo))
  if (hasExplicitTurns(spanSpec)) {
    return planTurnsSpanCompaction(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodes, nodeTurnsList, config)
  }
  if (to === undefined && spanSpec.resolvedTo === undefined) {
    throw new Error('span requires to or turns')
  }
  if (/^auto$/i.test(String(effectiveTo ?? '').trim())) {
    const latest = latestClosedTurn(logInfo)
    const floor = compactableClosedFloor(session, logInfo, surfaceNodes, nodeTurnsList, effectiveFrom)
    const maxKeep = Number.isInteger(spanSpec?.keepRecentClosed) && spanSpec.keepRecentClosed >= 0
      ? spanSpec.keepRecentClosed
      : DEFAULT_KEEP_RECENT_CLOSED
    let lastError = null
    for (let keep = maxKeep; keep >= 0; keep--) {
      const target = latest - keep
      if (target < 1) continue
      if (floor !== null && target < floor) continue
      try {
        return planSpanCompaction(session, tokenMeter, {
          ...spanSpec,
          to: `turn:${target}`,
          resolvedTo: undefined,
        }, minSavingsTokens, config)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (!/nothing to compact|is after to|no compactable closed-turn|no uncompacted closed turn/.test(message)) throw err
        lastError = err
      }
    }
    if (lastError) throw lastError
    throw new Error('span endpoint "auto" has no closed turns to compact')
  }
  const autoStart = /^(?:auto|latest-compacted)$/i.test(String(from ?? '').trim())
  const optKeepClosed = Number.isInteger(spanSpec?.keepRecentClosed) && spanSpec.keepRecentClosed >= 0
    ? spanSpec.keepRecentClosed
    : DEFAULT_KEEP_RECENT_CLOSED
  if (autoStart) {
    const end = resolveEndpointSurfaceIndices(session, effectiveTo, true, logInfo, surfaceNodes, nodeTurnsList, optKeepClosed)
    let endIdx = typeof end === 'number' ? end : end.index
    const endTurn = typeof end === 'object' ? end.resolvedTurn : null
    const startIdx = summaryFrontierIndex(session)
    while (endIdx + 1 < surfaceNodes.length && isElidedPlaceholderEvent(getEvent(session, surfaceNodes[endIdx + 1]))) endIdx++
    const startTurn = nodeTurnsList[startIdx]?.minTurn ?? endTurn
    return planContinuousSlice(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodes, nodeTurnsList,
      startIdx, endIdx, from, to, `turn:${startTurn}`, `turn:${endTurn}`, config)
  }
  const start = resolveEndpointSurfaceIndices(session, effectiveFrom, false, logInfo, surfaceNodes, nodeTurnsList, optKeepClosed)
  const end = resolveEndpointSurfaceIndices(session, effectiveTo, true, logInfo, surfaceNodes, nodeTurnsList, optKeepClosed)
  let startIdx = typeof start === 'number' ? start : start.index
  let endIdx = typeof end === 'number' ? end : end.index
  let resolvedFromTurn = typeof start === 'object' ? start.resolvedTurn : null
  let resolvedToTurn = typeof end === 'object' ? end.resolvedTurn : null
  if (spanSpec?.mergeSummaries === true) {
    const reqFromMatch = /^turn:\s*(\d+)$/i.exec(String(effectiveFrom ?? from ?? '').trim())
    const reqFromTurn = reqFromMatch ? Number(reqFromMatch[1]) : null
    if (reqFromTurn === 1 || /^(?:auto|latest-compacted|epoch|all)$/i.test(String(effectiveFrom ?? from ?? '').trim())) {
      const firstSummaryIdx = surfaceNodes.findIndex((seq) => isSummaryCheckpointEvent(getEvent(session, seq)))
      if (firstSummaryIdx >= 0 && firstSummaryIdx < startIdx) {
        startIdx = firstSummaryIdx
        resolvedFromTurn = nodeTurnsList[firstSummaryIdx]?.minTurn || 1
      }
    }
  }
  if (startIdx > endIdx && resolvedFromTurn !== null && resolvedToTurn !== null) {
    const requestedFrom = /^turn:\s*(\d+)$/i.exec(String(effectiveFrom).trim())
    const requestedTo = /^turn:\s*(\d+)$/i.exec(String(effectiveTo).trim())
    if (requestedFrom && requestedTo && requestedFrom[1] === requestedTo[1]) {
      const actualTurn = resolvedFromTurn
      if (actualTurn === resolvedToTurn && (nodeTurnsList[startIdx].turns.has(actualTurn) || nodeTurnsList[endIdx].turns.has(actualTurn))) {
        return planSpanCompaction(session, tokenMeter, {
          from: `turn:${actualTurn}`, to: `turn:${actualTurn}`, summary,
          origin: spanSpec.origin,
          topics: spanSpec.topics,
          mergeSummaries: spanSpec.mergeSummaries,
          upstreamShadowedTokens: spanSpec.upstreamShadowedTokens,
          allowZeroSavings: spanSpec.allowZeroSavings === true,
          sourceCommandId: spanSpec.sourceCommandId,
        }, minSavingsTokens, config)
      }
    }
  }
  if (startIdx > endIdx) {
    throw new Error(`span from "${from}" (surface index ${startIdx}) is after to "${to}" (surface index ${endIdx})`)
  }

  const turnBased = selectorIsTurnBased(effectiveFrom, from, spanSpec?.resolvedFrom, effectiveTo, to)
  const allowMerge = spanSpec?.mergeSummaries === true
  const originalStartIdx = startIdx
  const originalEndIdx = endIdx
  const requestedFromMatch = /^turn:\s*(\d+)$/i.exec(String(effectiveFrom ?? from ?? '').trim())
  const requestedFromTurn = requestedFromMatch ? Number(requestedFromMatch[1]) : null
  const startWasClampedForward = requestedFromTurn !== null && resolvedFromTurn !== null && resolvedFromTurn > requestedFromTurn
  const eventAt = (idx) => getAllEvents(session)[surfaceNodes[idx]]
  const isClosedUncompactedAppend = (idx) => {
    const ev = eventAt(idx)
    if (!ev || ev.surfaceOp !== 'append') return false
    if (isProtectedSystemNode(session, surfaceNodes[idx]) || isSystemPromptSnapshotEvent(ev) || isSummaryCheckpointEvent(ev)) return false
    const nt = nodeTurnsList[idx]
    if (!nt || nt.maxTurn < 1) return false
    if (logInfo.openTurn !== null && (nt.turns.has(logInfo.openTurn) || nt.maxTurn >= logInfo.openTurn)) return false
    return true
  }

  if (turnBased && !allowMerge && (isSummaryCheckpointEvent(eventAt(startIdx)) || isElidedPlaceholderEvent(eventAt(startIdx)))) {
    let next = startIdx + 1
    while (next <= endIdx && !isClosedUncompactedAppend(next)) next++
    if (next > endIdx) {
      throw new Error(
        `span [${from}..${to}] starts on an immutable <compacted-summary> checkpoint and no uncompacted closed turn remains before "${to}"; refusing to rewrite the summary prefix`
      )
    }
    startIdx = next
  }

  // Bridge only a gap that is bounded by a previous summary. Reaching the surface head
  // without a summary means the caller named a later start on purpose.
  if (turnBased && !startWasClampedForward) {
    let cursor = startIdx - 1
    let bridgeIdx = -1
    let boundedBySummary = false
    while (cursor >= 0) {
      const ev = eventAt(cursor)
      if (!ev) {
        cursor--
        continue
      }
      if (isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev)) {
        boundedBySummary = true
        break
      }
      if (isSystemPromptSnapshotEvent(ev)) {
        cursor--
        continue
      }
      if (ev.surfaceOp !== 'append') break
      if (!isClosedUncompactedAppend(cursor)) break
      bridgeIdx = cursor
      cursor--
    }
    if (boundedBySummary && bridgeIdx >= 0) startIdx = bridgeIdx
  }

  // Detached checkpoints inside the selected interval are carried verbatim by
  // planContinuousSlice; never truncate in front of them or create an island.

  if (startIdx > endIdx) {
    throw new Error(`span from "${from}" (surface index ${startIdx}) is after to "${to}" (surface index ${endIdx}) after summary-prefix protection`)
  }

  if (startIdx !== originalStartIdx) {
    const bridgedTurn = nodeTurnsList[startIdx]?.minTurn ?? 0
    if (bridgedTurn > 0) resolvedFromTurn = bridgedTurn
  }
  if (endIdx !== originalEndIdx) {
    const trimmedTurn = nodeTurnsList[endIdx]?.maxTurn ?? 0
    if (trimmedTurn > 0) resolvedToTurn = trimmedTurn
  }

  const clampedFrom = resolvedFromTurn === null ? null : `turn:${resolvedFromTurn}`
  const clampedTo = resolvedToTurn === null ? null : `turn:${resolvedToTurn}`

  for (let i = startIdx; i <= endIdx; i++) {
    const nt = nodeTurnsList[i]
    const seq = surfaceNodes[i]
    if (isProtectedSystemNode(session, seq)) {
      throw new Error(`span [${from}..${to}] cannot overwrite protected ${getEvent(session, seq)?.type} at seq ${seq}`)
    }
    if (logInfo.openTurn !== null && (nt.turns.has(logInfo.openTurn) || nt.maxTurn === logInfo.openTurn)) {
      throw new Error(`span [${from}..${to}] cannot cover events from the current open turn (turn ${logInfo.openTurn})`)
    }
  }

  const startSeq = surfaceNodes[startIdx]
  const endSeq = surfaceNodes[endIdx]

  if (!toolPairingBalancedBefore(session, startSeq)) {
    throw new Error(`span start at seq ${startSeq} ("${from}") is not tool-pairing balanced before it (would split a tool-call/result pair)`)
  }
  if (!toolPairingBalancedAfter(session, endSeq)) {
    throw new Error(`span end at seq ${endSeq} ("${to}") is not tool-pairing balanced after it (would split a tool-call/result pair or step is still open)`)
  }

  return planContinuousSlice(session, tokenMeter, spanSpec, minSavingsTokens, logInfo, surfaceNodes, nodeTurnsList,
    startIdx, endIdx, from, to, clampedFrom ?? normalizeEndpointSelector(effectiveFrom, logInfo), clampedTo ?? normalizeEndpointSelector(effectiveTo, logInfo), config)
}

/**
 * Execute one validated span compaction synchronously (4 events back-to-back, no await).
 */
export function commitSpanCompaction(session, tokenMeter, plan, config = {}) {
  const minSavingsTokens = plan.allowZeroSavings === true ? 0 : 1
  const currentPlan = planSpanCompaction(session, tokenMeter, {
    from: plan.from,
    to: plan.to,
    turns: plan.turns,
    resolvedFrom: /^(?:auto|latest-compacted)$/i.test(String(plan.from ?? '')) ? undefined : plan.resolvedFrom,
    resolvedTo: plan.resolvedTo,
    resolvedTurns: plan.turns ? plan.resolvedTurns : undefined,
    summary: plan.summary,
    origin: plan.origin,
    mergeSummaries: plan.mergeSummaries === true,
    topics: Array.isArray(plan.topics) ? plan.topics : undefined,
    now: plan.now,
    upstreamShadowedTokens: plan.upstreamShadowedTokens,
    allowZeroSavings: plan.allowZeroSavings === true,
    sourceCommandId: plan.sourceCommandId,
  }, minSavingsTokens, config)

  const logInfo = inspectSessionLog(session)
  const compactionId = randomUUID()
  const lifecycle = {
    compactionId,
    ...(currentPlan.sourceCommandId === undefined ? {} : { sourceCommandId: currentPlan.sourceCommandId }),
    turn: logInfo.openTurn ?? null,
  }

  const headerConfig = session.requestHeader?.()?.config
  const provider = headerConfig?.provider || 'context-compact'
  const model = headerConfig?.model || 'manual'

  const framedContent = (currentPlan.framedContent || []).map((part) => part && typeof part.text === 'string'
    ? { ...part, text: sanitizeSensitiveSummaryText(part.text) }
    : part)
  const checkpointMessage = createUserMessage({
    content: framedContent,
    source: compactCheckpointSource(compactionId, currentPlan.sourceCommandId, session),
  })

  const clusters = Array.isArray(currentPlan.clusters) && currentPlan.clusters.length > 0
    ? currentPlan.clusters
    : [{ seqs: [...currentPlan.shadowedSeqs] }]
  const firstCluster = clusters[0]
  const firstStart = firstCluster.seqs[0]
  const firstEnd = firstCluster.seqs.at(-1)

  const measurement = tokenMeter.measure(session)
  const pricedBySeq = new Map()
  for (const n of measurement.nodes) pricedBySeq.set(n.seq, nodeTokens(n))
  const clusterTokenCount = (seqs) => seqs.reduce((acc, s) => acc + (pricedBySeq.get(s) ?? 0), 0)

  // Summary is anchored at the earliest cluster; later clusters become non-empty
  // tombstones. Every replace is immediately preceded by its exact claim.
  const startEvent = session.append('compaction/start', lifecycle)
  let summaryEvent, replaceEvent, endEvent, projection
  try {
    const firstTokens = clusterTokenCount(firstCluster.seqs)
    const beforeSurface = measurement.surfaceTokens ?? measurement.totalTokens ?? firstTokens
    projection = buildCompactionProjection(beforeSurface - firstTokens, epochRecord(session).calibration, (startEvent?.seq ?? 0) + 1)
    summaryEvent = session.append('compaction/summary', {
      compactionId,
      ...(currentPlan.sourceCommandId === undefined ? {} : { sourceCommandId: currentPlan.sourceCommandId }),
      ...(currentPlan.topicIndexing === true ? {
        level: currentPlan.level ?? 'L0',
        topics: Array.isArray(currentPlan.topics) && currentPlan.topics.length ? [...currentPlan.topics] : ['general'],
        subSpans: Array.isArray(currentPlan.subSpans) ? currentPlan.subSpans : [],
      } : {}),
      summary: currentPlan.summaryBlocks,
      shadowedRange: { start: firstStart, end: firstEnd },
      shadowedSeqs: [...firstCluster.seqs],
      shadowedTokenCount: firstTokens,
      provider,
      model,
      projection,
    })
    replaceEvent = session.append('user/message', checkpointMessage, {
      surfaceOp: makeReplaceSurfaceOp(session, firstStart, firstEnd),
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...currentPlan.shadowedSeqs],
    })
    for (let i = 1; i < clusters.length; i++) {
      const cluster = clusters[i]
      const start = cluster.seqs[0]
      const end = cluster.seqs.at(-1)
      const clusterLeaves = resolveLeafSurfaceSeqs(getAllEvents(session), cluster.seqs)
      const cMin = clusterLeaves.length > 0 ? clusterLeaves[0] : start
      const cMax = clusterLeaves.length > 0 ? clusterLeaves.at(-1) : end
      const turns = formatTurnsLabel([...new Set(clusterLeaves.map((seq) => logInfo.eventTurnMap.get(seq)).filter(Boolean))]) || `${cMin}-${cMax}`
      session.append('compaction/prune', {
        shadowedRange: { start, end },
        shadowedSeqs: [...cluster.seqs],
        shadowedTokenCount: clusterTokenCount(cluster.seqs),
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `[Compact elided turns:${turns} → summarized above, ${currentPlan.recallTag}]` }],
        source: makeElideSource(session, compactionId),
      }), {
        surfaceOp: makeReplaceSurfaceOp(session, start, end),
        sourceEventSeqs: [...cluster.seqs],
      })
    }
    endEvent = session.append('compaction/end', lifecycle)
  } catch (err) {
    try {
      session.append('compaction/end', {
        ...lifecycle,
        error: err instanceof Error ? err.message : String(err),
      })
    } catch {}
    throw err
  }
  try {
    const createdAtMs = Date.now()
    appendSpanIndexes(config, {
      sessionId: sessionIdOf(session), span: currentPlan.recallTag.replace(/^\[recall:\s*|\]$/g, ''),
      turns: formatTurnsLabel(currentPlan.resolvedTurns || []), fromTurn: currentPlan.resolvedFrom, toTurn: currentPlan.resolvedTo,
      createdAt: formatBjDateTime(createdAtMs), createdAtMs, summary: currentPlan.summary, topics: currentPlan.topics || [],
      prefix: summaryPrefixHash(currentPlan.formattedText || currentPlan.summary),
    })
  } catch (indexErr) {
    try {
      const msg = `[dsh-context-compact] appendSpanIndexes failed: ${indexErr instanceof Error ? indexErr.message : String(indexErr)}`
      if (typeof config?.logger?.warn === 'function') config.logger.warn(msg)
      else console.warn(msg)
    } catch {}
  }
  try { publishPrefixClass(session, summaryEvent.seq, currentPlan.prefixClass) } catch {}
  // Foreground compaction only queues data; model and sidecar I/O stay off this path.
  try {
    if (!isRpSessionExempt(session)) {
      const snapshotEvents = getAllEvents(session)
      sidecarSessions.get(session)?.enqueue(sessionIdOf(session), [{ checkpointSeq: replaceEvent.seq,
        span: currentPlan.recallTag, hull: currentPlan.recallTag, summary: currentPlan.summary,
        events: currentPlan.shadowedSeqs.map((seq) => snapshotEvents[seq]).filter(Boolean) }])
    }
  } catch {}
  return {
    ...currentPlan,
    compactionId,
    projection: summaryEvent?.data?.projection || projection,
    startEventSeq: startEvent.seq,
    summaryEventSeq: summaryEvent.seq,
    replaceEventSeq: replaceEvent.seq,
    endEventSeq: endEvent.seq,
  }
}

/**
 * Plan and validate a single tool/result compaction on the current surface.
 */
export function planResultCompaction(session, tokenMeter, itemSpec, activeCallId, minSavingsTokens = DEFAULT_MIN_SAVINGS_TOKENS) {
  const rawCallId = String(itemSpec?.callId ?? '').trim().replace(/^@call:/, '')
  let summary = String(itemSpec?.summary ?? '').trim()
  if (!rawCallId) throw new Error('result compaction requires a non-empty callId')
  if (!summary) throw new Error(`result compaction for "${rawCallId}" requires a non-empty summary`)

  if (activeCallId && rawCallId === activeCallId) {
    throw new Error(`cannot compact currently executing tool call "${rawCallId}"`)
  }

  const logInfo = inspectSessionLog(session)
  if (logInfo.inFlightCalls.has(rawCallId)) {
    throw new Error(`cannot compact tool call "${rawCallId}" because it is still executing (in-flight)`)
  }

  const surfaceNodes = session.surface.nodes
  let targetSeq = -1
  let targetEvent = null
  for (const seq of surfaceNodes) {
    const ev = getAllEvents(session)[seq]
    if (ev?.type === 'tool/result' && ev.data?.message?.source?.callId === rawCallId) {
      targetSeq = seq
      targetEvent = ev
      break
    }
  }

  if (targetSeq === -1 || !targetEvent) {
    throw new Error(`tool/result for callId "${rawCallId}" not found on current session surface (may already be covered by a span compaction or does not exist)`)
  }

  const auto = parseAutoSummary(summary)
  if (auto.auto) summary = limitAutoSummary(`${buildAutoResultDigest(session, logInfo, targetSeq)}${auto.tail ? ` | ${auto.tail}` : ''}`)
  const recallEvicted = RECALL_FOLDED_PREFIX_RE.test(summary)
  const recallTag = recallEvicted ? '' : `[recall: @call:${rawCallId}]`
  const formattedText = summary.startsWith('[Compact-Auto]') || recallEvicted ? summary : `[Compact] ${summary} ${recallTag}`
  const newContent = [{ type: 'text', text: formattedText }]
  const newMessage = rewriteToolResultMessage(targetEvent.data.message, newContent)

  const shadowedTokenCount = tokenMeter.estimateMessage(targetEvent.data.message)
  const newTokenCount = tokenMeter.estimateMessage(newMessage)
  const savings = shadowedTokenCount - newTokenCount

  const archiveMultimedia = isMultimediaToolResult(session, targetEvent, logInfo) && isMultimediaArchiveTurn(logInfo.eventTurnMap.get(targetSeq), logInfo)
  if (newTokenCount >= shadowedTokenCount && !archiveMultimedia) {
    throw new Error(`result replacement for "${rawCallId}" (${newTokenCount} tokens) is not smaller than original (${shadowedTokenCount} tokens)`)
  }
  if (savings < minSavingsTokens && !archiveMultimedia) {
    throw new Error(`result token savings for "${rawCallId}" (${savings} tokens) is below minimum threshold (${minSavingsTokens} tokens)`)
  }

  return {
    kind: 'result',
    callId: rawCallId,
    summary,
    seq: targetSeq,
    targetEvent,
    newMessage,
    shadowedTokenCount,
    newTokenCount,
    savings,
    recallTag,
  }
}

export function buildAutoResultDigest(session, logInfo, seq, measuredTokens, maxTokens = 150) {
  const ev = getAllEvents(session)[seq]
  if (ev?.type !== 'tool/result') throw new Error(`auto result digest requires tool/result seq, got ${seq}`)
  const callId = ev.data?.message?.source?.callId ?? ''
  const toolName = logInfo.callMap.get(callId)?.name ?? 'tool'
  const blocks = toolResultBlocks(ev.data?.message)
  const text = blocks.map((b) => b.type === 'text' ? b.text : `[${b.type}]`).join('\n')
  const lines = text.split(/\r?\n/)
  const tokens = measuredTokens ?? Math.max(1, Math.ceil(JSON.stringify(ev.data?.message ?? ev.data ?? '').length / 4) + 4)
  const make = (headN, tailN, width) => {
    const clip = (line) => line.length > width ? `${line.slice(0, width)}…` : line
    const head = lines.slice(0, headN).map(clip).join(' / ')
    const last = lines.at(-1) || ''
    const tail = lines.slice(Math.max(headN, lines.length - tailN)).map((line, index, arr) => clip(index === arr.length - 1 ? line.slice(0, Math.min(width, 60)) : line)).join(' / ')
    const marker = lines.some((line) => line.includes('[Worker-Tail-Spill-Archived]'))
      ? `[Worker-Tail-Spill-Archived] [recall: @call:${callId}]`
      : `[recall: @call:${callId}]`
    return `[Compact-Auto] ${toolName} (${tokens} est. tok, ${lines.length} lines) ${head} … ${tail} … ${last.slice(0, 40)} ${marker}`
  }
  let digest = make(10, 6, 200)
  if (autoTokens(digest) > maxTokens) digest = make(4, 3, 100)
  if (autoTokens(digest) > maxTokens) {
    const marker = ` ${lines.at(-1)?.slice(0, 24) || ''} [recall: @call:${callId}]`
    digest = `${Array.from(digest).slice(0, Math.max(1, maxTokens * 2 - Array.from(marker).length)).join('')}${marker}`
  }
  return digest
}


/**
 * Commit one validated tool/result compaction synchronously (compaction/prune + tool/result replace).
 */
export function commitResultCompaction(session, tokenMeter, plan, activeCallId) {
  const freshPlan = planResultCompaction(session, tokenMeter, {
    callId: plan.callId,
    summary: plan.summary,
  }, activeCallId, 1)

  const { seq, targetEvent, newMessage, shadowedTokenCount } = freshPlan
  const pruneEvent = session.append('compaction/prune', {
    shadowedRange: { start: seq, end: seq },
    shadowedSeqs: [seq],
    shadowedTokenCount,
  })
  const repEvent = session.append('tool/result', {
    ...targetEvent.data,
    message: newMessage,
  }, {
    surfaceOp: makeReplaceSurfaceOp(session, seq, seq),
    sourceEventSeqs: [seq],
  })

  return {
    ...freshPlan,
    pruneEventSeq: pruneEvent.seq,
    replaceEventSeq: repEvent.seq,
  }
}

/**
 * Recall original content from `getAllEvents(session)` by recursively expanding `sourceEventSeqs`
 * to `surfaceOp === 'append'` leaves.
 */
export function executeHistorySearch(session, args = {}, options = {}) {
  const query = typeof args.query === 'string' ? args.query : ''
  if (!query) throw new Error('global history search requires a non-empty query')
  let matcher
  try { matcher = new RegExp(query, 'i') } catch {
    matcher = { test: (line) => line.toLowerCase().includes(query.toLowerCase()) }
  }
  const events = getAllEvents(session)
  const logInfo = inspectSessionLog(session)
  const compactConfig = options?.compactConfig ?? options?.config ?? {}
  let cachedMainSpans = Array.isArray(compactConfig?.mainSpans) ? compactConfig.mainSpans : null
  let loadedMainSpans = cachedMainSpans !== null
  const getMainSpans = () => {
    if (!loadedMainSpans) {
      loadedMainSpans = true
      if (typeof compactConfig?.getMainSpans === 'function') {
        try {
          const res = compactConfig.getMainSpans()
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
  const checkpoints = events.filter(isSummaryCheckpointEvent)
  const ownerByLeaf = new Map()
  for (const checkpoint of checkpoints) {
    const leaves = resolveLeafSurfaceSeqs(events, [checkpoint.seq])
    for (const seq of leaves) {
      const previous = ownerByLeaf.get(seq)
      if (!previous || leaves.length < previous.count) ownerByLeaf.set(seq, { checkpoint, count: leaves.length })
    }
  }
  const contextLines = typeof args.context_lines === 'number' && args.context_lines >= 0 ? Math.floor(args.context_lines) : 3
  const leafSeqs = [...ownerByLeaf.keys()].sort((a, b) => a - b)
  const blocks = []
  for (const seq of leafSeqs) {
    const owner = ownerByLeaf.get(seq)
    const ownerLeaves = resolveLeafSurfaceSeqs(events, [owner.checkpoint.seq])
    const ev = events[seq]
    const mappedTurn = logInfo.eventTurnMap.get(seq)
    const turn = (typeof mappedTurn === 'number' && mappedTurn >= 1) ? mappedTurn : (ev?.data?.turn ?? 0)
    const rawText = extractEventText(ev, logInfo.callMap, {
      dshHome: compactConfig?.dshHome,
      existsSync: compactConfig?.existsSync,
      mainSpans: cachedMainSpans ?? undefined,
      getMainSpans,
      turn,
      nextImageIndex: () => {
        const idx = turnImageCounts.get(turn) ?? 0
        turnImageCounts.set(turn, idx + 1)
        return idx
      },
    })
    const lines = (queryMatchesThinking(query) ? rawText : collapseThinkingBlocks(rawText)).split(/\r?\n/)
    const selected = new Set()
    for (let i = 0; i < lines.length; i++) {
      matcher.lastIndex = 0
      if (!matcher.test(lines[i])) continue
      for (let j = Math.max(0, i - contextLines); j <= Math.min(lines.length - 1, i + contextLines); j++) selected.add(j)
    }
    if (!selected.size) continue
    const callId = ev.type === 'tool/result' ? ev.data?.message?.source?.callId : ''
    const tags = [`@span:S${ownerLeaves[0]}-${ownerLeaves.at(-1)}`, ...(callId ? [`@call:${callId}`] : [])]
    blocks.push(`[turn:${logInfo.eventTurnMap.get(seq) ?? 0} seq:${seq} ${tags.join(' ')}]\n${[...selected].map((i) => `${i + 1}: ${lines[i]}`).join('\n')}`)
  }
  const allLines = blocks.join('\n\n---\n\n').split(/\r?\n/)
  const start = Array.isArray(args.line_range) ? Math.max(1, Math.floor(Number(args.line_range[0]) || 1)) : 1
  const requestedEnd = Array.isArray(args.line_range) && args.line_range[1] !== undefined ? Math.max(start, Math.floor(Number(args.line_range[1]))) : start + DEFAULT_RECALL_MAX_LINES - 1
  const end = Math.min(allLines.length, requestedEnd, start + DEFAULT_RECALL_MAX_LINES - 1)
  const page = start <= allLines.length ? allLines.slice(start - 1, end) : []
  const hasMore = end < allLines.length
  return {
    target: '@index', leafSeqs, totalLines: allLines.length, returnedLines: page.length, hasMore,
    ...(hasMore ? { nextLineRange: [end + 1, Math.min(allLines.length, end + DEFAULT_RECALL_MAX_LINES)] } : {}),
    text: `[History search @index | checkpoints=${checkpoints.length} unique_leaves=${leafSeqs.length} query=${JSON.stringify(query)} | lines ${start}-${end} of ${allLines.length}]\n${page.join('\n')}${hasMore ? `\n[Continue with target:"@index", query, line_range:[${end + 1},${Math.min(allLines.length, end + DEFAULT_RECALL_MAX_LINES)}]]` : ''}`,
  }
}

export function executeRecall(session, args = {}, options = {}) {
  try { sanitizeSessionHistory(session) } catch {}
  if (!options?.parentRecallApplied) {
    const hit = pickParentRecallSync(session, args, options)
    if (hit?.view && hit.view !== session) {
      const res = executeRecall(hit.view, args, {
        ...options,
        parentRecallApplied: true,
        callerSession: options.callerSession || session,
      })
      if (res && typeof res === 'object') {
        res.penetrated = true
        res.via = hit.via
        res.hops = Number.isInteger(hit.hops) && hit.hops > 0 ? hit.hops : 1
        res.sourceSessionId = hit.sourceId
        const hopNote = res.hops > 1 ? ` hops=${res.hops}` : ''
        if (typeof res.text === 'string' && !res.text.includes('[parent-recall read-only')) {
          res.text += `\n[parent-recall read-only via ${hit.via} ${hit.sourceId}${hopNote}]`
        }
      }
      return res
    }
  }
  // Strip the `?query` URI suffix (e.g. `@span:S1-2?session=<id>`, `@topic:foo?date=...`)
  // before routing. `@timeline`/`@archive` are routed away below via `args`, and none of the
  // index/summary/span/call/turn/seq base targets legitimately contain `?`. This keeps routing
  // consistent with isParentPenetratingTarget, the tool handler's targetBase, and routeTimelineOrArchive,
  // all of which already split on `?`; without it a cross-session `?session=` target resolves its
  // dataSession here and then throws "unrecognized target".
  const target = String(args.target ?? '').split('?')[0].trim()
  if (!target) throw new Error('target is required (e.g. "@call:<callId>", "@span:S<min>-<max>", "@turn:<N>", "@topics", "@topic:<name>", "@index", or event seq)')

  const events = getAllEvents(session)
  const eventBySeq = new Map(events.filter(Boolean).map((ev, index) => [ev.seq ?? index, ev]))
  const logInfo = inspectSessionLog(session)
  const compactConfig = options.compactConfig ?? options.config ?? {}

  // v5 mode normalization (C-05/C-19): 'raw' -> 'full', unknown -> 'full' + note.
  const modeRaw = String(args.mode ?? '')
  let mode = 'full'
  let modeNote = ''
  if (modeRaw === 'summaries_only') mode = 'summaries_only'
  else if (modeRaw && modeRaw !== 'full' && modeRaw !== 'raw') modeNote = `\n[mode note: unknown mode ${JSON.stringify(modeRaw)} treated as full]`
  else if (modeRaw === 'raw') modeNote = '\n[mode note: raw is an alias of full]'

  if (compactConfig?.archiveRetrieval !== false && /^(?:@timeline|@archive)\b/i.test(target.split('?')[0])) {
    const routed = routeTimelineOrArchive(session, args, events, logInfo, compactConfig, options)
    if (modeNote && routed?.text) routed.text += modeNote
    return routed
  }

  // C-19 routing order: @topics, then @topic:<list>, then summaries_only, then legacy.
  if (/^@topics$/i.test(target)) return executeTopicCatalogRecall(session, events, logInfo, compactConfig, null, args)
  const topicMatch = /^@topic:([a-z0-9_,-]+)$/i.exec(target)
  if (topicMatch) {
    const res = executeSummaryTierRecall(session, args, events, logInfo, compactConfig)
    if (modeNote) res.text += modeNote
    return res
  }
  if (mode === 'summaries_only') {
    // summaries_only on @index/@all/@search/@span:/@turn: routes to the summary tier.
    if (/^@(?:index|all|search)$/i.test(target) || /^@?span:/i.test(target) || /^@?turn:/i.test(target)) {
      const res = executeSummaryTierRecall(session, { ...args, target }, events, logInfo, compactConfig)
      if (modeNote) res.text += modeNote
      return res
    }
    // @call: or bare seq has no summary tier: fall back to full with a note (C-05).
    modeNote = '\n[mode note: summaries_only is not available for this target; returning full]'
  }
  if (/^@(?:index|all|search)$/i.test(target)) {
    const res = executeHistorySearch(session, args, { compactConfig })
    if (modeNote) res.text += modeNote
    return res
  }
  const rootSeqs = []
  const nestedPointers = []

  const callMatch = /^(?:@?call:)(.+)$/i.exec(target)
  const spanMatch = /^(?:@?span:)?S(\d+)\s*-\s*(\d+)(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?$/i.exec(target)
  const turnMatch = /^(?:@?turn:)(\d+(?:\s*(?:\.\.|-)\s*\d+)?(?:\s*,\s*\d+(?:\s*(?:\.\.|-)\s*\d+)?)*)$/i.exec(target)
  const seqMatch = /^S?(\d+)$/i.exec(target)

  if (callMatch) {
    const cid = callMatch[1].trim()
    for (const ev of events) {
      if (ev?.type === 'tool/result' && ev.data?.message?.source?.callId === cid) {
        rootSeqs.push(ev.seq)
      }
    }
    if (rootSeqs.length === 0) throw new Error(`no tool/result found in session log for callId "${cid}"`)
  } else if (spanMatch) {
    const minSeq = Number(spanMatch[1])
    const maxSeq = Number(spanMatch[2])
    if (minSeq > maxSeq) throw new Error(`invalid span range ${target}: start ${minSeq} > end ${maxSeq}`)
    const wantedTag = target.replace(/^@?span:/i, '@span:').replace(/\s+turns:[\d,..-]+$/i, '')
    const fullWantedTag = target.replace(/^@?span:/i, '@span:')
    const wantTurns = /\s+turns:([\d,..-]+)$/i.exec(target)?.[1] ?? null
    // C-15: tiered owner selection (fixes D4/F5). Own hull tag = last [recall: @span:...] in text.
    const tierA = []
    const tierB = []
    const tierC = []
    let leafCheckpoint = null
    for (const ev of events) {
      if (!isSummaryCheckpointEvent(ev)) continue
      const blocks = ev.data?.content ?? []
      const text = blocks.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
      const ownMatches = [...text.matchAll(/@span:S\d+-\d+(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?/g)]
      const ownTag = ownMatches.at(-1)?.[0] ?? null
      const ownRangeStr = ownTag ? ownTag.replace(/\s+turns:[\d,..-]+$/i, '') : null
      const ownTurns = ownTag ? (/\s+turns:([\d,..-]+)$/i.exec(ownTag)?.[1] ?? null) : null
      const leaves = resolveLeafSurfaceSeqs(events, [ev.seq])
      if (ownRangeStr && ownRangeStr.toLowerCase() === wantedTag.toLowerCase()) {
        if (wantTurns === null || ownTurns === wantTurns) tierA.push({ ev, leaves })
        else if (ownTurns !== null) tierC.push({ ev, leaves })
      } else if (ownTag && ownTag.toLowerCase() === fullWantedTag.toLowerCase()) {
        tierA.push({ ev, leaves })
      }
      if (leaves.length > 0 && leaves[0] === minSeq && leaves.at(-1) === maxSeq) {
        tierB.push({ ev, leaves })
        if (!leafCheckpoint) leafCheckpoint = { ev, leaves }
      }
      const escapedFull = fullWantedTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const escapedPrefix = wantedTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const unionPattern = /@span:S\d+-\d+(?:\+S\d+-\d+)*/g
      const unionMatches = text.match(unionPattern) ?? []
      if (new RegExp(`${escapedFull}(?![\\d+])`, 'i').test(text) || unionMatches.some((tag) => tag.toLowerCase() === wantedTag.toLowerCase())) tierC.push({ ev, leaves })
    }
    const pickTier = (tier) => {
      if (!tier.length) return null
      const sorted = [...tier].sort((a, b) => (a.leaves.length - b.leaves.length) || (b.ev.seq - a.ev.seq))
      return sorted[0]
    }
    const matched = pickTier(tierA) ?? pickTier(tierB) ?? pickTier(tierC)
    const matchedCheckpoint = matched?.ev ?? null
    if (matchedCheckpoint) {
      const tierANote = tierA.length > 1 && wantTurns === null
        ? `\n[note: ${tierA.length - 1} other checkpoint(s) share this range string; add turns: to disambiguate: ${tierA.slice(1).slice(0, 2).map((t) => t.ev && [...(extractSummaryText(t.ev).matchAll(/@span:S\d+-\d+(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?/g))].at(-1)?.[0]).filter(Boolean).join(', ') || '?'}]`
        : ''
      const provenance = Array.isArray(matchedCheckpoint.sourceEventSeqs) && matchedCheckpoint.sourceEventSeqs.length > 0
        ? matchedCheckpoint.sourceEventSeqs.filter((seq) => {
            const src = events[seq]
            return Boolean(src && src.surfaceOp !== undefined)
          })
        : [matchedCheckpoint.seq]
      for (const seq of provenance) {
        const src = events[seq]
        // A cold parent archive carries only summary text and source chains,
        // without data.compact. Preserve its own hull and resolve raw leaves
        // through sourceEventSeqs rather than returning only a nested pointer.
        if (isSummaryCheckpointEvent(src) && Array.isArray(src.sourceEventSeqs) && src.sourceEventSeqs.length > 0 && !src.data?.compact) {
          const rawLeaves = resolveLeafSurfaceSeqs(events, src.sourceEventSeqs)
          if (rawLeaves.length > 0) rootSeqs.push(...rawLeaves)
        } else if (isSummaryCheckpointEvent(src) || isElidedPlaceholderEvent(src)) {
          // C-16: nested pointer uses the child's own hull tag (last match), not the first.
          const nested = [...extractSummaryText(src).matchAll(/@span:S\d+-\d+(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?/g)].at(-1)?.[0]
          if (nested) nestedPointers.push(nested)
        } else rootSeqs.push(seq)
      }
      if (!rootSeqs.length && nestedPointers.length) rootSeqs.push(matchedCheckpoint.seq)
    } else {
      const candidates = events.filter(isSummaryCheckpointEvent).map((ev) => /@span:([^\]]+)/.exec(ev.data?.content?.map((b) => b.text ?? '').join('\n'))?.[1]).filter(Boolean)
      throw new Error(`no exact summary checkpoint for ${target}; nearest tags: ${candidates.slice(-3).map((tag) => `@span:${tag}`).join(', ') || 'none'}`)
    }
  } else if (turnMatch) {
    const rawTurnSpec = turnMatch[1].trim()
    const wantedTurns = new Set()
    for (const part of rawTurnSpec.split(',')) {
      const piece = part.trim()
      if (!piece) continue
      const rangeParts = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(piece)
      if (rangeParts) {
        const startTurn = Number(rangeParts[1])
        const endTurn = Number(rangeParts[2])
        if (startTurn > endTurn) throw new Error(`invalid turn range ${target}: start ${startTurn} > end ${endTurn}`)
        for (let t = startTurn; t <= endTurn; t++) wantedTurns.add(t)
      } else {
        wantedTurns.add(Number(piece))
      }
    }
    for (const ev of events) {
      if (!ev || ev.surfaceOp !== 'append') continue
      const t = logInfo.eventTurnMap.get(ev.seq)
      if (typeof t === 'number' && wantedTurns.has(t)) rootSeqs.push(ev.seq)
    }
    if (rootSeqs.length === 0) {
      throw new Error(
        wantedTurns.size === 1
          ? `no original surface events found for turn ${[...wantedTurns][0]}`
          : `no original surface events found for turns ${rawTurnSpec}`,
      )
    }
  } else if (seqMatch) {
    const seq = Number(seqMatch[1])
    if (!events[seq]) throw new Error(`event seq ${seq} out of bounds (0..${events.length - 1})`)
    rootSeqs.push(seq)
  } else {
    for (const ev of events) {
      if (ev?.type === 'tool/result' && ev.data?.message?.source?.callId === target) {
        rootSeqs.push(ev.seq)
      }
    }
    if (rootSeqs.length === 0) {
      throw new Error(`unrecognized target "${target}" (use @call:<callId>, @span:S<start>-<end>, @turn:<N>, or event seq)`)
    }
  }

  let leafSeqs = resolveLeafSurfaceSeqs(events, rootSeqs)
  // Provenance is authoritative, especially for multi-cluster unions: filtering
  // by min/max would re-include the exact unselected island turns this tag avoids.

  let cachedMainSpans = Array.isArray(compactConfig?.mainSpans) ? compactConfig.mainSpans : null
  let loadedMainSpans = cachedMainSpans !== null
  const getMainSpans = () => {
    if (!loadedMainSpans) {
      loadedMainSpans = true
      if (typeof compactConfig?.getMainSpans === 'function') {
        try {
          const res = compactConfig.getMainSpans()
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
  let fullText = [
    ...leafSeqs.map((seq) => {
      const ev = eventBySeq.get(seq)
      const mappedTurn = logInfo.eventTurnMap.get(seq)
      const turn = (typeof mappedTurn === 'number' && mappedTurn >= 1) ? mappedTurn : (ev?.data?.turn ?? 0)
      return extractEventText(ev, logInfo.callMap, {
        dshHome: compactConfig?.dshHome,
        existsSync: compactConfig?.existsSync,
        mainSpans: cachedMainSpans ?? undefined,
        getMainSpans,
        turn,
        nextImageIndex: () => {
          const idx = turnImageCounts.get(turn) ?? 0
          turnImageCounts.set(turn, idx + 1)
          return idx
        },
      })
    }),
    ...nestedPointers.map((tag) => `[嵌套摘要：context_recall({ target: "${tag}" })]`),
  ].join('\n\n---\n\n')
  const query = typeof args.query === 'string' && args.query.length > 0 ? args.query : undefined
  if (!queryMatchesThinking(query)) fullText = collapseThinkingBlocks(fullText)
  const allLines = fullText.split(/\r?\n/)
  const totalLines = allLines.length
  const contextLines = typeof args.context_lines === 'number' && args.context_lines >= 0 ? Math.floor(args.context_lines) : 3

  let selectedLines = []
  if (query !== undefined) {
    let matcher
    try {
      matcher = new RegExp(query, 'i')
    } catch {
      matcher = { test: (line) => line.toLowerCase().includes(query.toLowerCase()) }
    }
    const matchedIndices = new Set()
    for (let i = 0; i < allLines.length; i++) {
      if (matcher.test(allLines[i])) {
        const start = Math.max(0, i - contextLines)
        const end = Math.min(allLines.length - 1, i + contextLines)
        for (let k = start; k <= end; k++) matchedIndices.add(k)
      }
    }
    const sorted = [...matchedIndices].sort((a, b) => a - b)
    if (sorted.length === 0) {
      return {
        target,
        leafSeqs,
        totalLines,
        returnedLines: 0,
        hasMore: false,
        text: `[Recall ${target}: leaves S${leafSeqs[0]}..S${leafSeqs[leafSeqs.length - 1]} (${totalLines} lines total) — 0 matches for query "${query}"]`,
      }
    }
    selectedLines = sorted.map((idx) => ({ lineNumber: idx + 1, text: allLines[idx] }))
  } else {
    selectedLines = allLines.map((text, idx) => ({ lineNumber: idx + 1, text }))
  }

  let startOffset = 0
  let endOffset = selectedLines.length
  if (Array.isArray(args.line_range) && args.line_range.length >= 1) {
    const reqStart = Math.max(1, Math.floor(Number(args.line_range[0]) || 1))
    const reqEnd = args.line_range.length >= 2 && args.line_range[1] !== undefined
      ? Math.max(reqStart, Math.floor(Number(args.line_range[1])))
      : reqStart + DEFAULT_RECALL_MAX_LINES - 1

    if (query !== undefined) {
      startOffset = selectedLines.findIndex((item) => item.lineNumber >= reqStart)
      if (startOffset === -1) startOffset = selectedLines.length
      const afterEnd = selectedLines.findIndex((item) => item.lineNumber > reqEnd)
      endOffset = afterEnd === -1 ? selectedLines.length : afterEnd
    } else {
      startOffset = Math.min(selectedLines.length, reqStart - 1)
      endOffset = Math.min(selectedLines.length, reqEnd)
    }
  }

  const maxLines = DEFAULT_RECALL_MAX_LINES
  const sliceEnd = Math.min(endOffset, startOffset + maxLines)
  let page = selectedLines.slice(startOffset, sliceEnd)
  const tokenBudget = Number.isFinite(Number(options?.maxTokens)) ? Math.floor(Number(options.maxTokens)) : null
  const estimatePage = typeof options?.estimateTokens === 'function' ? options.estimateTokens : null
  if (tokenBudget != null && estimatePage && page.length) {
    const renderPage = (rows, more) => {
      const next = more ? selectedLines[startOffset + rows.length] : null
      const nextStart = next ? next.lineNumber : null
      const nextEnd = more ? Math.min(totalLines, nextStart + maxLines - 1) : null
      const bodyText = rows.map((item) => `${item.lineNumber}: ${item.text}`).join('\n')
      const cursor = more
        ? `\n\n[More lines available (${totalLines} total). Continue with: context_recall { target: "${target}"${query ? `, query: ${JSON.stringify(query)}` : ''}, line_range: [${nextStart}, ${nextEnd}] }]`
        : ''
      const first = rows[0]?.lineNumber ?? 0
      const last = rows.at(-1)?.lineNumber ?? 0
      return `[Recall ${target} | leaves: ${leafSeqs.map((s) => `S${s}`).join(',')} | lines: ${first}-${last} of ${totalLines}]\n${bodyText}${cursor}${modeNote}`
    }
    const kept = []
    for (const item of page) {
      const trial = [...kept, item]
      const more = startOffset + trial.length < selectedLines.length
      if (estimatePage(renderPage(trial, more)) <= tokenBudget) { kept.push(item); continue }
      if (kept.length === 0) {
        const original = String(item.text ?? '')
        let cut = original
        let chosen = null
        while (cut.length > 0) {
          const dropped = original.length - cut.length
          const text = dropped > 0 ? `${cut}…[line truncated, ${dropped} chars]` : cut
          const candidate = { ...item, text }
          if (estimatePage(renderPage([candidate], startOffset + 1 < selectedLines.length || dropped > 0)) <= tokenBudget || cut.length <= 1) {
            chosen = candidate
            break
          }
          const nextLen = Math.max(1, Math.floor(cut.length * 0.8))
          if (nextLen >= cut.length) break
          cut = cut.slice(0, nextLen)
        }
        kept.push(chosen ?? item)
      }
      break
    }
    if (kept.length) page = kept
  }
  const hasMore = startOffset + page.length < selectedLines.length
  const nextStartLine = hasMore ? selectedLines[startOffset + page.length].lineNumber : null
  const nextEndLine = hasMore ? Math.min(totalLines, nextStartLine + maxLines - 1) : null

  const body = page.map((item) => `${item.lineNumber}: ${item.text}`).join('\n')
  const cursorHint = hasMore
    ? `\n\n[More lines available (${totalLines} total). Continue with: context_recall { target: "${target}"${query ? `, query: ${JSON.stringify(query)}` : ''}, line_range: [${nextStartLine}, ${nextEndLine}] }]`
    : ''

  return {
    target,
    leafSeqs,
    totalLines,
    returnedLines: page.length,
    hasMore,
    ...(hasMore ? { nextLineRange: [nextStartLine, nextEndLine] } : {}),
    text: `[Recall ${target} | leaves: ${leafSeqs.map((s) => `S${s}`).join(',')} | lines: ${page[0]?.lineNumber ?? 0}-${page[page.length - 1]?.lineNumber ?? 0} of ${totalLines}]\n${body}${cursorHint}${modeNote}`,
  }
}

/**
 * Compute whether session context occupancy exceeds the immediate commit ratio (70%).
 */
export function isHighContextOccupancy(session, tokenMeter, ratioThreshold = DEFAULT_IMMEDIATE_RATIO) {
  const ctxWin = session.requestContext?.()?.contextWindow
  if (!ctxWin || ctxWin <= 0) return false
  const measurement = tokenMeter.measure(session)
  return measurement.totalTokens / ctxWin > ratioThreshold
}

/**
 * Inspect the current open step's `assistant/message` in `getAllEvents(session)` to determine
 * whether `conclude_turn: true` is safe to execute (`exec.concludeTurn()`).
 *
 * Only counts `type === 'text'` blocks (ignores `reasoning`/`thinking`/`tool-call`).
 * Falls back to `canConclude: false` when the assistant message cannot be located
 * or when the same step contains other tool calls.
 */
export function checkConcludeTurnEligibility(session, exec, selfCallId, allowedSiblingTools = []) {
  const events = getAllEvents(session)
  if (events.length === 0) {
    return { canConclude: false, reason: 'no-assistant-message', assistantText: '' }
  }
  // R7: a chunk newer than the assistant message means this step's model output has not ended.
  let outputStreaming = false
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'step/end' || ev.type === 'turn/end' || ev.type === 'step/start' || ev.type === 'turn/start' || ev.type === 'assistant/message') break
    if (ev.type === 'assistant/chunk') {
      const kind = ev.data?.chunk?.type
      if (kind && kind !== 'stop' && kind !== 'message-stop') outputStreaming = true
    }
  }
  if (outputStreaming) return { canConclude: false, reason: 'output-in-progress', assistantText: '' }

  const activeCallId = typeof selfCallId === 'string' && selfCallId.length > 0
    ? selfCallId
    : (typeof exec?.callId === 'string' && exec.callId.length > 0 ? exec.callId : undefined)
  const allowed = new Set(Array.isArray(allowedSiblingTools) ? allowedSiblingTools : [])
  const siblingCallIds = new Set()
  const successfulSiblingResults = new Set()
  for (const block of events.flatMap((ev) => ev?.type === 'assistant/message' ? (ev.data?.message?.content ?? []) : [])) {
    if (block?.type === 'tool-call' && allowed.has(block.name)) siblingCallIds.add(block.id)
  }
  const rootCallId = typeof exec?.rootCallId === 'string' && exec.rootCallId.length > 0 ? exec.rootCallId : activeCallId
  const runningPhase = exec?.agent?.phase?.kind === 'running' ? exec.agent.phase : undefined

  let asstEvent = null
  const stepToolCallIds = new Set()

  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'step/end' || ev.type === 'turn/end') {
      break
    }
    if (ev.type === 'tool/call') {
      const cid = ev.data?.callId
      if (typeof cid === 'string' && cid.length > 0) {
        stepToolCallIds.add(cid)
        if (allowed.has(ev.data?.name)) siblingCallIds.add(cid)
      }
    } else if (ev.type === 'tool/result') {
      const message = ev.data?.message
      const cid = message?.source?.callId
      const failed = ev.data?.isError === true || message?.isError === true
        || toolResultBlocks(message).some((block) => block?.isError === true || block?.type === 'error')
      if ((allowed.has(message?.toolName) || siblingCallIds.has(cid)) && !failed) successfulSiblingResults.add(cid)
    } else if (ev.type === 'assistant/message' && !asstEvent) {
      asstEvent = ev
    }
    if (ev.type === 'step/start' || ev.type === 'turn/start') {
      break
    }
  }

  if (!asstEvent) {
    return { canConclude: false, reason: 'no-assistant-message', assistantText: '' }
  }

  if (runningPhase) {
    if (typeof runningPhase.turn === 'number' && typeof asstEvent.data?.turn === 'number' && asstEvent.data.turn !== runningPhase.turn) {
      return { canConclude: false, reason: 'no-assistant-message', assistantText: '' }
    }
    if (typeof runningPhase.step === 'number' && typeof asstEvent.data?.step === 'number' && asstEvent.data.step !== runningPhase.step) {
      return { canConclude: false, reason: 'no-assistant-message', assistantText: '' }
    }
  }

  const content = asstEvent.data?.message?.content
  if (!Array.isArray(content)) {
    return { canConclude: false, reason: 'no-assistant-message', assistantText: '' }
  }

  const toolCallBlocks = content.filter((b) => b && b.type === 'tool-call')
  const isSelf = (id) => id === activeCallId || id === rootCallId
  for (const block of toolCallBlocks) {
    if (isSelf(block.id)) continue
    if (!allowed.has(block.name) || !successfulSiblingResults.has(block.id)) {
      return { canConclude: false, reason: allowed.has(block.name) ? 'sibling-tool-not-successful' : 'other-tool-calls', assistantText: '' }
    }
  }
  for (const cid of stepToolCallIds) {
    if (isSelf(cid)) continue
    if (!siblingCallIds.has(cid) || !successfulSiblingResults.has(cid)) {
      return { canConclude: false, reason: siblingCallIds.has(cid) ? 'sibling-tool-not-successful' : 'other-tool-calls', assistantText: '' }
    }
  }

  const textParts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    }
  }
  const assistantText = textParts.join('').trim()
  if (assistantText.length === 0) {
    const names = toolCallBlocks.map((b) => b.name).filter(Boolean)
    const lines = []
    const dispatches = names.filter((name) => name === 'relay_dispatch').length
    if (dispatches) lines.push(`已派发 ${dispatches} 个后台任务，完成后会通知。`)
    lines.push('已压缩上下文。')
    const receipt = lines.join('\n')
    return { canConclude: true, reason: 'ok', assistantText: receipt, receipt }
  }

  return { canConclude: true, reason: 'ok', assistantText }
}

/** Conclude only after a clean commit and a non-empty assistant reply. */
export function canConcludeAfterCompaction(outcome, eligibility) {
  if (!outcome) return false
  if (Array.isArray(outcome.errors) && outcome.errors.length > 0) return false
  return eligibility?.canConclude === true
}

function concludeBlockReason(outcome, eligibility) {
  if (!outcome || (Array.isArray(outcome.errors) && outcome.errors.length > 0)) return 'compaction-failed'
  return eligibility?.reason
}

function formatConcludeBlockReason(reason) {
  if (reason === 'other-tool-calls') return '同一步存在其他工具调用'
  if (reason === 'output-in-progress') return '模型输出尚未结束'
  if (reason === 'empty-assistant-text') return '当前助手消息不含非空回复文字'
  if (reason === 'compaction-failed') return '压缩未成功，本轮不结束'
  return '未能确认当前步助手消息包含非空回复文字'
}

/**
 * Determine whether two span specs/plans refer to the exact same target range.
 */
export function isSameSpanTarget(a, b) {
  if (!a || !b) return false
  const aTurns = canonicalTurnList(a)
  const bTurns = canonicalTurnList(b)
  if (aTurns && bTurns) {
    return aTurns.length === bTurns.length && aTurns.every((t, i) => t === bTurns[i])
  }
  if (!aTurns && !bTurns) {
    const aFrom = String(a.from ?? '').trim()
    const aTo = String(a.to ?? '').trim()
    const bFrom = String(b.from ?? '').trim()
    const bTo = String(b.to ?? '').trim()
    if (aFrom && aTo && aFrom === bFrom && aTo === bTo) return true
    if (a.resolvedFrom && a.resolvedTo && b.resolvedFrom && b.resolvedTo && a.resolvedFrom === b.resolvedFrom && a.resolvedTo === b.resolvedTo) {
      return true
    }
  } else {
    return false
  }
  if (typeof a.startSeq === 'number' && typeof a.endSeq === 'number' && typeof b.startSeq === 'number' && typeof b.endSeq === 'number') {
    if (a.startSeq === b.startSeq && a.endSeq === b.endSeq) return true
  }
  if (typeof a.minLeaf === 'number' && typeof a.maxLeaf === 'number' && typeof b.minLeaf === 'number' && typeof b.maxLeaf === 'number') {
    if (a.minLeaf === b.minLeaf && a.maxLeaf === b.maxLeaf) return true
  }
  return false
}

/**
 * Check if `candidate` span overlaps with or is contained in any span in `referenceList`.
 */
export function classifySpanOverlap(candidate, referenceList) {
  if (!candidate || !Array.isArray(referenceList) || referenceList.length === 0) return null
  const candLeaves = Array.isArray(candidate.leafSeqs) && candidate.leafSeqs.length > 0 ? candidate.leafSeqs : null
  const candShadowed = Array.isArray(candidate.shadowedSeqs) && candidate.shadowedSeqs.length > 0 ? candidate.shadowedSeqs : null

  for (const ref of referenceList) {
    if (!ref) continue
    const refLeaves = new Set(Array.isArray(ref.leafSeqs) ? ref.leafSeqs : [])
    const refShadowed = new Set(Array.isArray(ref.shadowedSeqs) ? ref.shadowedSeqs : [])

    if (candLeaves && refLeaves.size > 0) {
      let overlapCount = 0
      for (const s of candLeaves) {
        if (refLeaves.has(s)) overlapCount++
      }
      if (overlapCount === candLeaves.length) {
        return { kind: 'contained', by: ref, reason: `contained in [${ref.from}..${ref.to}]` }
      }
      if (overlapCount > 0) {
        return { kind: 'overlap', by: ref, reason: `overlaps with [${ref.from}..${ref.to}]` }
      }
    }

    if (candShadowed && refShadowed.size > 0) {
      let overlapCount = 0
      for (const s of candShadowed) {
        if (refShadowed.has(s)) overlapCount++
      }
      if (overlapCount === candShadowed.length) {
        return { kind: 'contained', by: ref, reason: `contained in [${ref.from}..${ref.to}]` }
      }
      if (overlapCount > 0) {
        return { kind: 'overlap', by: ref, reason: `overlaps with [${ref.from}..${ref.to}]` }
      }
    }
  }
  return null
}

/**
 * Check whether a staged single-result compaction target has already been compacted
 * (either covered by a span or already replaced by an earlier single-result compaction).
 */
export function isResultAlreadyCompacted(session, callId, shadowedBySpans) {
  const rawCallId = String(callId ?? '').trim().replace(/^@call:/, '')
  const surfaceNodes = session.surface.nodes
  const events = getAllEvents(session)
  let foundSeq = -1
  for (const seq of surfaceNodes) {
    const ev = events[seq]
    if (ev?.type === 'tool/result' && ev.data?.message?.source?.callId === rawCallId) {
      foundSeq = seq
      break
    }
  }

  if (foundSeq === -1) {
    // Check if this callId ever had a tool/result in events (if so, a span already shadowed it)
    const logInfo = inspectSessionLog(session)
    const origSeq = logInfo._originalResultSeqByCallId?.get(rawCallId)
    const original = origSeq !== undefined
      ? events[origSeq]
      : events.find((ev) => ev?.type === 'tool/result' && ev.data?.message?.source?.callId === rawCallId && ev.surfaceOp === 'append')
    const covered = original && surfaceNodes.some((seq) => {
      const ev = events[seq]
      return ev && ev.surfaceOp !== 'append' && (isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev)) && resolveLeafSurfaceSeqs(events, isElidedPlaceholderEvent(ev) ? ev.sourceEventSeqs : [seq]).includes(original.seq)
    })
    if (covered) return { compacted: true, reason: 'shadowed-by-span' }
    return { compacted: false, seq: -1 }
  }

  if (shadowedBySpans && shadowedBySpans.has(foundSeq)) {
    return { compacted: true, reason: 'shadowed-by-span' }
  }

  const surfaceEvent = events[foundSeq]
  if (surfaceEvent && surfaceEvent.surfaceOp !== 'append') {
    return { compacted: true, reason: 'already-replaced' }
  }

  return { compacted: false, seq: foundSeq }
}

/** Planner errors that mean the requested span is already a summary checkpoint (R2), not a hard failure. */
export function isAlreadyCompactedSpanError(err) {
  const message = err instanceof Error ? err.message : String(err || '')
  return /immutable <compacted-summary> checkpoint and no uncompacted closed turn remains/.test(message)
}

/**
 * Check whether a staged span compaction target has already been compacted on the session surface.
 */
export function isSpanAlreadyCompacted(session, sp) {
  const surfaceNodes = [...session.surface.nodes]
  if (surfaceNodes.length === 0) return false
  const surfaceSet = new Set(surfaceNodes)
  const events = getAllEvents(session)

  const compactedSurfaceSeqs = surfaceNodes.filter((seq) => {
    const ev = events[seq]
    return Boolean(ev && ev.surfaceOp !== 'append' && !isElidedPlaceholderEvent(ev))
  })
  const logInfo = inspectSessionLog(session)
  const rawFrom = /^turn:\s*(\d+)$/i.exec(String(sp.resolvedFrom ?? sp.from ?? '').trim())
  const rawTo = /^turn:\s*(\d+)$/i.exec(String(sp.resolvedTo ?? sp.to ?? '').trim())
  if (rawFrom && rawTo && rawFrom[1] === rawTo[1]) {
    const turn = Number(rawFrom[1])
    for (const seq of compactedSurfaceSeqs) {
      if (resolveSurfaceNodeTurns(session, seq, logInfo).turns.has(turn)) return true
    }
  }

  if (Array.isArray(sp.leafSeqs) && sp.leafSeqs.length > 0 && compactedSurfaceSeqs.length > 0) {
    // 1. Covered by a single compacted node on the current surface:
    for (const cSeq of compactedSurfaceSeqs) {
      const nodeLeaves = new Set(resolveLeafSurfaceSeqs(events, [cSeq]))
      if (sp.leafSeqs.every((l) => nodeLeaves.has(l))) {
        return true
      }
    }
    // 2. All target leaves are inside compacted nodes AND original surface seqs changed since staging:
    const allCompactedLeaves = new Set(resolveLeafSurfaceSeqs(events, compactedSurfaceSeqs))
    if (sp.leafSeqs.every((l) => allCompactedLeaves.has(l))) {
      if (!Array.isArray(sp.shadowedSeqs) || sp.shadowedSeqs.some((s) => !surfaceSet.has(s))) {
        return true
      }
    }
  }

  // 3. Try resolving endpoints on current surface: if they collapse to a single already-replaced checkpoint node:
  try {
    const nodeTurnsList = surfaceNodes.map((seq) => resolveSurfaceNodeTurns(session, seq, logInfo))
    const effectiveFrom = sp.resolvedFrom ?? sp.from
    const effectiveTo = sp.resolvedTo ?? sp.to
    const startIdx = resolveEndpointSurfaceIndices(session, effectiveFrom, false, logInfo, surfaceNodes, nodeTurnsList)
    const endIdx = resolveEndpointSurfaceIndices(session, effectiveTo, true, logInfo, surfaceNodes, nodeTurnsList)
    if (startIdx === endIdx) {
      const onlyEv = events[surfaceNodes[startIdx]]
      if (onlyEv && onlyEv.surfaceOp !== 'append') {
        return true
      }
    }
  } catch {
    // Endpoint resolution may fail if callId endpoint was absorbed into a span checkpoint; handled by caller
  }

  return false
}

export const GLOBAL_STATE_KEY = '@dsh-external/dsh-context-compact.state'
export const RUNTIME_STATE_SCHEMA = 2
export function getGlobalRuntimeState() {
  // HMR replaces module instances, not Session objects. Preserve pure-data
  // queues/latches under a process-global symbol; measurement caches stay local.
  const key = Symbol.for(GLOBAL_STATE_KEY)
  const previous = globalThis[key]
  if (previous?.schema === RUNTIME_STATE_SCHEMA && previous.bySession instanceof WeakMap) return previous
  if (previous?.bySession instanceof WeakMap) {
    previous.schema = RUNTIME_STATE_SCHEMA
    previous.generation ??= 0
    return previous
  }
  const bySession = new WeakMap()
  const state = { schema: RUNTIME_STATE_SCHEMA, bySession, generation: 0 }
  globalThis[key] = state
  // Lazy v1 migration: preserve every queued item without traversing WeakMap.
  const legacyAccessors = new WeakMap()
  const legacyMaps = previous?.version === 1 ? [previous.stagedBySession, previous.watermarkLatch, previous.modelCompletion, previous.abnormalFlushPending] : []
  state.legacyAccessors = legacyAccessors
  state.legacyMaps = legacyMaps
  return state
}
export function recoverStagedFromLog(session) {
  const events = getAllEvents(session)
  if (!events.length) return null
  const logInfo = inspectSessionLog(session)
  // When no turn is open (restored/idle session), ignore historical context_compact calls
  // from before the latest completed turn/end or compaction/end so ancient `from:"auto"`
  // calls are neither resurrected nor re-scanned across hundreds of thousands of events.
  const idleCutoffSeq = logInfo.openTurn === null
    ? Math.max(logInfo._lastCompactionEndSeq ?? -1, logInfo._lastCompletedTurnEndSeq ?? -1)
    : -1
  const startIndex = idleCutoffSeq >= 0 && events[idleCutoffSeq]?.seq === idleCutoffSeq ? idleCutoffSeq + 1 : 0
  const staged = { spans: [], results: new Map(), dropped: [] }
  for (let i = startIndex; i < events.length; i++) {
    const ev = events[i]
    if (ev?.type !== 'tool/call' || ev.data?.name !== 'context_compact') continue
    if (logInfo.openTurn !== null && (ev.data?.turn ?? 0) < logInfo.openTurn) continue
    if (idleCutoffSeq >= 0 && typeof ev.seq === 'number' && ev.seq <= idleCutoffSeq) continue
    let args
    try { args = JSON.parse(ev.data.arguments) } catch { continue }
    for (const span of args?.spans ?? []) {
      try {
        const normalized = { ...span,
          resolvedFrom: normalizeEndpointSelector(span.resolvedFrom ?? span.from ?? 'auto', logInfo),
          resolvedTo: normalizeEndpointSelector(span.resolvedTo ?? span.to, logInfo) }
        if (!isSpanAlreadyCompacted(session, normalized)) staged.spans.push({ ...normalized, retries: 0 })
      } catch { /* unplannable historical calls are not resurrected */ }
    }
    for (const result of args?.results ?? []) {
      if (result?.callId && !isResultAlreadyCompacted(session, result.callId).compacted) staged.results.set(result.callId, { callId: result.callId, summary: result.summary, retries: 0 })
    }
  }
  return staged.spans.length || staged.results.size ? staged : null
}
function sessionState(session, create = true) {
  const reg = getGlobalRuntimeState()
  let state = reg.bySession.get(session)
  if (!state && create) {
    const recovered = recoverStagedFromLog(session)
    const staged = recovered ?? reg.legacyMaps?.[0]?.get(session) ?? { spans: [], results: new Map(), dropped: [] }
    state = { v: RUNTIME_STATE_SCHEMA, spans: staged.spans, results: staged.results, dropped: staged.dropped,
      lastCompletionMs: reg.legacyMaps?.[2]?.get(session) ?? null, watermarkLatch: reg.legacyMaps?.[1]?.get(session) ?? null,
      closedTurn: null, abnormal: false, flushScheduled: false, flushRunning: false }
    reg.bySession.set(session, state)
    reg.legacyMaps?.[1]?.delete(session); reg.legacyMaps?.[2]?.delete(session)
  }
  return state
}
const runtimeState = getGlobalRuntimeState()
const sessionMeasurementCacheRegistry = new WeakMap()
const stagedBySessionRegistry = { get: (s) => { const st = sessionState(s); return { spans: st.spans, results: st.results, dropped: st.dropped } },
  set: (s, q) => { const st = sessionState(s); st.spans = q.spans; st.results = q.results; st.dropped = q.dropped; return st },
  delete: (s) => runtimeState.bySession.delete(s) }
const watermarkLatchBySessionRegistry = { get: (s) => sessionState(s, false)?.watermarkLatch,
  set: (s, value) => { sessionState(s).watermarkLatch = value },
  delete: (s) => { const st = sessionState(s, false); if (st) st.watermarkLatch = null } }

/** 获取当前会话最近一次 compaction/* 事件的 seq（无压缩事件时为 -1），用于标识当前压缩周期。 */
function getLatestCompactionSeq(session) {
  const events = getAllEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && typeof ev.type === 'string' && ev.type.startsWith('compaction/')) {
      return ev.seq
    }
  }
  return -1
}

/** 同一表面版本只测量一次；systemPrompt.context 的目录与水位提醒共享测量结果。 */
function measureSessionCached(session, tokenMeter) {
  const nodes = session?.surface?.nodes ?? []
  const key = `${logLength(session)}:${nodes.length}:${nodes[nodes.length - 1] ?? ''}`
  const cached = sessionMeasurementCacheRegistry.get(session)
  if (cached && cached.key === key) return cached.measurement
  const measurement = tokenMeter.measure(session)
  sessionMeasurementCacheRegistry.set(session, { key, measurement })
  return measurement
}

/**
 * Inspect a session's staged compaction queue (read-only snapshot for diagnostics and tests).
 */
export function getStagedQueueSnapshot(session) {
  const q = stagedBySessionRegistry.get(session)
  if (!q) {
    return { spans: [], results: [], dropped: [] }
  }
  return {
    spans: q.spans.map((s) => ({ ...s })),
    results: [...q.results.values()].map((r) => ({ ...r })),
    dropped: q.dropped.map((d) => ({ ...d })),
  }
}

/**
 * Compute incremental compactable pool watermark metrics (`compactableTokens`, `compactableTurns`,
 * `uncompactedClosedTurns`, `suggestedSpan`, `topCandidates`, and formatted `hint`).
 *
 * Crucial design invariant:
 * - Excludes already-compacted nodes (`@span` / `@call` where `surfaceOp !== 'append'`) AND excludes
 *   active dialogue (`user/message`, `assistant/message`) in the most recent `keepRecentTurns` (default 5) turns.
 * - Counts every uncompacted `surfaceOp === 'append'` node on a closed turn, including island turns
 *   sandwiched before a later `<compacted-summary>`. Those islands stay compactable. System-prompt
 *   snapshots and the keepRecent tail stay out of the compactable pool.
 * - Counts only uncompacted nodes inside the compactable closed turn span (`turn:A..turn:B`) plus any
 *   uncompacted large single `tool/result >= 500t` outside the span.
 * - Right after compaction, `compactableTokens` drops to 0 (or below threshold), preventing false positives
 *   even when historical checkpoints + recent 5 turns occupy 70k+ tokens.
 */
export function inspectSoftWatermark(session, tokenMeter, options = {}) {
  const enabled = options?.softWatermarkEnabled !== false && options?.enabled !== false
  const softWatermarkTokens = configuredPositive(options, 'softWatermarkTokens', DEFAULT_SOFT_WATERMARK_TOKENS)
  const softWatermarkTurns = Math.floor(configuredPositive(options, 'softWatermarkTurns', DEFAULT_SOFT_WATERMARK_TURNS))
  const keepRecentTurns =
    typeof options?.keepRecentTurns === 'number' && options.keepRecentTurns >= 0
      ? Math.floor(options.keepRecentTurns)
      : DEFAULT_KEEP_RECENT_TURNS
  const largeBlockTokens =
    typeof options?.largeBlockTokens === 'number' && options.largeBlockTokens > 0
      ? options.largeBlockTokens
      : DEFAULT_LARGE_BLOCK_TOKENS
  const topCandidatesLimit =
    typeof options?.topCandidates === 'number' && options.topCandidates > 0
      ? Math.floor(options.topCandidates)
      : DEFAULT_TOP_CANDIDATES

  const logInfo = inspectSessionLog(session)
  const measurement = tokenMeter.measure(session)
  const freeRide = inspectFreeRideWindow(session, logInfo, options, options?.now)
  const effectiveSoftWatermarkTokens = freeRide.active
    ? configuredPositive(options, 'piggybackThresholdTokens', DEFAULT_PIGGYBACK_THRESHOLD_TOKENS)
    : softWatermarkTokens
  const effectiveSoftWatermarkTurns = freeRide.active
    ? Math.floor(configuredPositive(options, 'piggybackThresholdTurns', DEFAULT_PIGGYBACK_THRESHOLD_TURNS))
    : softWatermarkTurns
  const openTurnLargeResultTokens = configuredPositive(options, 'openTurnLargeResultTokens', DEFAULT_OPEN_TURN_LARGE_RESULT_TOKENS)
  const tierCliffTokens = configuredPositive(options, 'tierCliffTokens', DEFAULT_TIER_CLIFF_TOKENS, true)
  const tierCliffCompactableTokens = configuredPositive(options, 'tierCliffCompactableTokens', DEFAULT_TIER_CLIFF_COMPACTABLE_TOKENS, true)
  const surfaceNodes = session?.surface?.nodes ?? []
  const pricedBySeq = new Map()
  for (const n of measurement.nodes) pricedBySeq.set(n.seq, n.tokens)

  const staged = stagedBySessionRegistry.get(session)
  const stagedShadowedSeqs = new Set()
  const stagedCallIds = new Set()
  if (staged) {
    for (const sp of staged.spans) {
      if (Array.isArray(sp.shadowedSeqs)) {
        for (const s of sp.shadowedSeqs) stagedShadowedSeqs.add(s)
      }
    }
    for (const cid of staged.results.keys()) {
      stagedCallIds.add(cid)
    }
  }

  let compactedBaselineTokens = 0
  const uncompactedEntries = []
  const summaryCheckpointIdxs = []
  const summaryPrefixNodes = []
  const frontier = summaryFrontierIndex(session)

  const events = getAllEvents(session)
  for (let idx = 0; idx < surfaceNodes.length; idx++) {
    const seq = surfaceNodes[idx]
    const ev = events[seq]
    if (!ev) continue
    // dsh-system-prompt 持久化的动态上下文快照不是可压缩工作证据，跳过以避免反向抬升水位。
    if (isSystemPromptSnapshotEvent(ev)) continue
    const tokens = pricedBySeq.get(seq) ?? 0
    const nt = resolveSurfaceNodeTurns(session, seq, logInfo)
    const callId = ev.type === 'tool/result' ? (ev.data?.message?.source?.callId ?? '') : ''
    if (isSummaryCheckpointEvent(ev)) {
      summaryCheckpointIdxs.push(idx)
      if (idx < frontier) {
        summaryPrefixNodes.push({ seq, tokens, minTurn: nt.minTurn, maxTurn: nt.maxTurn })
      }
    }
    const isAlreadyCompacted =
      ev.surfaceOp !== 'append' ||
      ev.data?.source?.plugin === 'compact' ||
      stagedShadowedSeqs.has(seq) ||
      (callId.length > 0 && stagedCallIds.has(callId))

    if (isAlreadyCompacted) {
      compactedBaselineTokens += tokens
      continue
    }

    uncompactedEntries.push({ idx, seq, ev, tokens, nt, callId })
  }

  const isClosedTurn = (t) => t >= 1 && (logInfo.openTurn === null || t < logInfo.openTurn)
  const closedTurnsOf = (nt) => {
    const found = []
    if (nt?.turns && nt.turns.size > 0) {
      for (const t of nt.turns) if (isClosedTurn(t)) found.push(t)
    } else if (isClosedTurn(nt?.minTurn)) {
      found.push(nt.minTurn)
    }
    return found
  }
  const hasLaterSummary = (idx) => {
    for (let i = 0; i < summaryCheckpointIdxs.length; i++) {
      if (summaryCheckpointIdxs[i] > idx) return true
    }
    return false
  }

  const islandTurnSet = new Set()
  const tailTurnSet = new Set()
  for (const item of uncompactedEntries) {
    const closed = closedTurnsOf(item.nt)
    if (closed.length === 0) continue
    const bucket = hasLaterSummary(item.idx) ? islandTurnSet : tailTurnSet
    for (const t of closed) bucket.add(t)
  }
  for (const t of islandTurnSet) tailTurnSet.delete(t)

  const islandTurns = [...islandTurnSet].sort((a, b) => a - b)
  const tailTurns = [...tailTurnSet].sort((a, b) => a - b)
  const islandSpans = []
  for (let i = 0; i < islandTurns.length;) {
    let j = i
    while (j + 1 < islandTurns.length && islandTurns[j + 1] === islandTurns[j] + 1) j++
    islandSpans.push({ from: `turn:${islandTurns[i]}`, to: `turn:${islandTurns[j]}` })
    i = j + 1
  }
  const splitIdx = Math.max(0, tailTurns.length - keepRecentTurns)
  const compactableTailTurns = tailTurns.slice(0, splitIdx)
  const recentClosedTurnNums = tailTurns.slice(splitIdx)
  const compactableSpanTurnNums = [...islandTurns, ...compactableTailTurns].sort((a, b) => a - b)
  const uncompactedClosedTurnNums = [...islandTurns, ...tailTurns].sort((a, b) => a - b)
  const uncompactedClosedTurns = uncompactedClosedTurnNums.length
  const compactableSpanTurnSet = new Set(compactableSpanTurnNums)
  const recentProtectedTurnSet = new Set(recentClosedTurnNums)
  if (logInfo.openTurn !== null) recentProtectedTurnSet.add(logInfo.openTurn)

  let spanCompactableTokens = 0
  let outsideSpanLargeResultTokens = 0
  let recentProtectedTokens = 0
  const candidateResults = []
  const openTurnLargeResults = []

  for (const item of uncompactedEntries) {
    const { seq, ev, tokens, nt, callId } = item
    const t = nt.minTurn
    const isClosed = t >= 1 && (logInfo.openTurn === null || t < logInfo.openTurn)
    const nodeIsIsland = hasLaterSummary(item.idx) && closedTurnsOf(nt).length > 0
    const isMultimedia = isMultimediaToolResult(session, ev, logInfo)
    const archiveMultimedia = isMultimedia && isMultimediaArchiveTurn(t, logInfo)

    if (nodeIsIsland || compactableSpanTurnSet.has(t)) {
      spanCompactableTokens += tokens
    } else if (ev.type === 'tool/result' && (tokens >= largeBlockTokens || archiveMultimedia) && callId && !logInfo.inFlightCalls.has(callId)) {
      outsideSpanLargeResultTokens += tokens
    } else if (recentProtectedTurnSet.has(t)) {
      recentProtectedTokens += tokens
    }

    if (ev.type === 'tool/result' && callId && !logInfo.inFlightCalls.has(callId) && tokens > 0) {
      const toolName = logInfo.callMap.get(callId)?.name ?? 'tool'
      if (logInfo.openTurn !== null && nt.turns.has(logInfo.openTurn) && tokens >= openTurnLargeResultTokens) {
        openTurnLargeResults.push({ callId, toolName, tokens, turn: logInfo.openTurn, seq })
      }
      if (!isClosed) continue
      candidateResults.push({
        callId,
        toolName,
        turn: t,
        tokens,
        seq,
        inCompactableSpan: compactableSpanTurnSet.has(t),
        isLarge: tokens >= largeBlockTokens || archiveMultimedia,
        isMultimedia,
      })
    }
  }

  const compactableTokens = spanCompactableTokens + outsideSpanLargeResultTokens
  const compactableTurns = compactableSpanTurnNums.length

  let suggestedTurns = compactableTailTurns
  if (islandTurns.length > 0) {
    const fromTurn = islandTurns[0]
    let toTurn = fromTurn
    for (let i = 1; i < islandTurns.length; i++) {
      if (islandTurns[i] !== toTurn + 1) break
      toTurn = islandTurns[i]
    }
    suggestedTurns = []
    for (let t = fromTurn; t <= toTurn; t++) suggestedTurns.push(t)
  }
  const suggestedTurnSet = new Set(suggestedTurns)
  let suggestedTokens = 0
  if (islandTurns.length > 0) {
    for (const item of uncompactedEntries) {
      if (closedTurnsOf(item.nt).some((t) => suggestedTurnSet.has(t))) suggestedTokens += item.tokens
    }
  } else {
    suggestedTokens = spanCompactableTokens
  }
  const suggestedSpan =
    suggestedTurns.length > 0
      ? {
          from: `turn:${suggestedTurns[0]}`,
          to: `turn:${suggestedTurns[suggestedTurns.length - 1]}`,
          fromTurn: suggestedTurns[0],
          toTurn: suggestedTurns[suggestedTurns.length - 1],
          turns: suggestedTurns.length,
          tokens: suggestedTokens,
        }
      : null

  const largeCandidates = candidateResults.filter((c) => c.isLarge)
  const poolForTop = largeCandidates.length > 0 ? largeCandidates : candidateResults
  poolForTop.sort((a, b) => (b.tokens !== a.tokens ? b.tokens - a.tokens : a.seq - b.seq))
  const topCandidates = [
    ...openTurnLargeResults.map((c) => ({ ...c, currentTurn: true })),
    ...poolForTop.slice(0, topCandidatesLimit).map(({ callId, toolName, turn, tokens, seq }) => ({
      callId, toolName, turn, tokens, seq, currentTurn: false,
    })),
  ].slice(0, topCandidatesLimit)

  const tokenTriggered = compactableTokens >= effectiveSoftWatermarkTokens
  const turnTriggered =
    compactableTurns >= 1 && (compactableTurns >= effectiveSoftWatermarkTurns || uncompactedClosedTurns >= effectiveSoftWatermarkTurns)
  const warmIslandSuppressed = islandTurns.length > 0 && !freeRide.active && !tokenTriggered && !turnTriggered
  const islandTriggered = islandTurns.length > 0 && !warmIslandSuppressed
  const tierCliffTriggered = measurement.surfaceTokens >= tierCliffTokens && compactableTokens >= tierCliffCompactableTokens
  const triggered = Boolean(enabled && (tokenTriggered || turnTriggered || islandTriggered || tierCliffTriggered))
  const baseReason = !enabled
    ? 'disabled'
    : tokenTriggered && turnTriggered
      ? 'both'
      : tokenTriggered
        ? 'tokens'
        : turnTriggered
          ? 'turns'
          : (warmIslandSuppressed ? 'warm-island-suppressed' : 'none')
  let reason = !islandTriggered || baseReason === 'disabled'
    ? baseReason
    : baseReason === 'none'
      ? 'islands'
      : `${baseReason}+islands`
  if (enabled && freeRide.active && baseReason !== 'none') reason += '+piggyback'
  if (enabled && tierCliffTriggered) reason += `${reason === 'none' ? '' : '+'}tier-cliff`

  const summaryNodeCount = summaryPrefixNodes.length
  const summaryTotalTokens = summaryPrefixNodes.reduce((sum, node) => sum + node.tokens, 0)
  const mergeNodes = summaryPrefixNodes.slice(0, Math.max(0, summaryNodeCount - 2)).slice(0, 8)
  const epochMergeCold = freeRide.elapsedMs !== null && freeRide.elapsedMs >= DEFAULT_PIGGYBACK_IDLE_MS
  const suggestedEpochMerge = epochMergeCold && (summaryNodeCount >= 10 || summaryTotalTokens >= 6000)
    ? mergeNodes.length > 0
      ? {
          from: `turn:${mergeNodes[0].minTurn}`,
          to: `turn:${mergeNodes[mergeNodes.length - 1].maxTurn}`,
          summaryCount: mergeNodes.length,
          mergeSummaries: true,
        }
      : null
    : null

  let hint = ''
  if (triggered) {
    const spanText = suggestedSpan ? `${suggestedSpan.from}..${suggestedSpan.to}` : '暂无'
    const topText =
      topCandidates.length > 0
        ? topCandidates.map((c) => `${c.callId}(${c.toolName},${c.tokens}t${c.currentTurn ? ',当轮' : ''})`).join(', ')
        : '无(>=500t)'
    const islandNote = islandTriggered && islandSpans.length > 0
      ? `；待补压孤岛区间: ${islandSpans.map((s) => `${s.from}..${s.to}`).join(', ')}`
      : ''
    const tierNote = tierCliffTriggered ? '[逼近200k计费阶梯] ' : ''
    const piggybackNote = freeRide.active ? '[搭便车窗口:20k/8轮] ' : ''
    const epochNote = suggestedEpochMerge ? `；建议Epoch归并: ${suggestedEpochMerge.from}..${suggestedEpochMerge.to}（${suggestedEpochMerge.summaryCount}个L0，mergeSummaries:true）` : ''
    hint = `[context-compact 水位提醒: ${tierNote}${piggybackNote}待压缩池已达软水位（共 ${uncompactedClosedTurns} 轮未压缩）。请在本步调用工具（特别是派发长后台任务前，防 5 分钟缓存过期全额重算）或回复（配 conclude_turn:true）时顺手调用 context_compact，无需先调 inspect:true；summary 请用 ≤120 tokens 电报体（简短结论 + 末尾逐行枚举路径:行号/符号/错误码）以压低输出成本。建议已完成区间: ${suggestedSpan ? 'from:"auto", to:"auto"' : spanText}${islandNote}；Top结果: ${topText}${epochNote}]`
  } else if (suggestedEpochMerge) {
    // L1 prefix pressure is an independent trigger even when there is only one
    // new closed turn and the ordinary L0 token/turn watermarks stay quiet.
    hint = `[context-compact 水位提醒: 摘要前缀已累积 ${summaryNodeCount} 段（${summaryTotalTokens} tok）；建议Epoch归并: ${suggestedEpochMerge.from}..${suggestedEpochMerge.to}（${suggestedEpochMerge.summaryCount}个L0，mergeSummaries:true），减少前缀膨胀后再继续。]`
  } else if (session && typeof session === 'object') {
    watermarkLatchBySessionRegistry.delete(session)
  }

  return {
    triggered,
    reason,
    surfaceTokens: measurement.surfaceTokens,
    totalTokens: measurement.totalTokens,
    compactableTokens,
    spanCompactableTokens,
    outsideSpanLargeResultTokens,
    compactedBaselineTokens,
    recentProtectedTokens,
    uncompactedClosedTurns,
    compactableTurns,
    softWatermarkTokens: effectiveSoftWatermarkTokens,
    softWatermarkTurns: effectiveSoftWatermarkTurns,
    defaultSoftWatermarkTokens: softWatermarkTokens,
    defaultSoftWatermarkTurns: softWatermarkTurns,
    freeRide,
    tierCliffTriggered,
    openTurnLargeResults,
    summaryNodeCount,
    summaryTotalTokens,
    suggestedEpochMerge,
    keepRecentTurns,
    suggestedSpan,
    islandTurns,
    islandSpans,
    warmIslandSuppressed,
    topCandidates,
    hint,
  }
}

/**
 * Build the single-line soft watermark auto-hint string when the incremental compactable pool
 * reaches `softWatermarkTokens` or `softWatermarkTurns`; returns `''` otherwise.
 * Latches the first triggered hint string per compaction cycle (keyed by latest `compaction/*` event seq)
 * so repeated turns before a new compaction return the exact same string.
 */
export function buildSoftWatermarkHint(session, tokenMeter, options = {}) {
  const status = inspectSoftWatermark(session, tokenMeter, options)
  if (!status.triggered || !status.hint) {
    if (session && typeof session === 'object') {
      watermarkLatchBySessionRegistry.delete(session)
    }
    return ''
  }
  if (!session || typeof session !== 'object') {
    return status.hint
  }
  const compactionSeq = getLatestCompactionSeq(session)
  const latched = watermarkLatchBySessionRegistry.get(session)
  if (latched && latched.compactionSeq === compactionSeq && typeof latched.hint === 'string' && latched.hint.length > 0) {
    return latched.hint
  }
  watermarkLatchBySessionRegistry.set(session, { compactionSeq, hint: status.hint })
  return status.hint
}

function stepOfSurfaceResult(session, seq, logInfo) {
  const turn = logInfo.eventTurnMap.get(seq) ?? 0
  let step = logInfo.callMap.get(getEvent(session, seq)?.data?.message?.source?.callId)?.step
  if (typeof step === 'number') return { turn, step }
  const events = getAllEvents(session)
  for (let i = seq; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'step/start' && (ev.data?.turn ?? turn) === turn) return { turn, step: ev.data?.step ?? 0 }
  }
  return { turn, step: 0 }
}

/** Largest-first, completed append results; open-turn work is included except its recent tail. */
export function collectHardResultCandidates(session, tokenMeter, options = {}) {
  const keepRecentSteps = Math.max(0, Math.floor(configuredPositive(options, 'hardKeepRecentSteps', DEFAULT_HARD_KEEP_RECENT_STEPS, true)))
  const logInfo = inspectSessionLog(session)
  const measurement = tokenMeter.measure(session)
  const pricedBySeq = new Map(measurement.nodes.map((n) => [n.seq, nodeTokens(n)]))
  const latestStepByTurn = new Map()
  for (const ev of getAllEvents(session)) {
    if (ev?.type !== 'step/start') continue
    const turn = ev.data?.turn ?? logInfo.eventTurnMap.get(ev.seq) ?? 0
    latestStepByTurn.set(turn, Math.max(latestStepByTurn.get(turn) ?? 0, ev.data?.step ?? 0))
  }
  const candidates = []
  for (const seq of session.surface.nodes) {
    const ev = getEvent(session, seq)
    if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
    const callId = ev.data?.message?.source?.callId ?? ''
    if (!callId || logInfo.inFlightCalls.has(callId) || COMPACTION_TOOLS.has(logInfo.callMap.get(callId)?.name)) continue
    const at = stepOfSurfaceResult(session, seq, logInfo)
    const latestStep = latestStepByTurn.get(at.turn) ?? at.step
    if (logInfo.openTurn !== null && at.turn === logInfo.openTurn && latestStep - at.step <= keepRecentSteps) continue
    candidates.push({ seq, callId, tokens: pricedBySeq.get(seq) ?? 0, ...at })
  }
  return candidates.sort((a, b) => b.tokens - a.tokens || a.seq - b.seq)
}

function plainToolResultText(ev) {
  const blocks = Array.isArray(ev?.data?.message?.content?.[0]?.content) ? ev.data.message.content[0].content : ev?.data?.message?.content
  return (Array.isArray(blocks) ? blocks : []).map((b) => (b?.type === 'text' ? b.text : '')).join('\n')
}

/**
 * A later assistant message counts as "the model read this" only when it is a real
 * model turn. relay-dispatch summary bubbles and empty shells do not. Fixtures that
 * omit source/step still count, so older unit tests keep their shape.
 */
export function isRealModelReaderAssistant(ev, resultTurn, resultStep) {
  if (ev?.type !== 'assistant/message' || ev.surfaceOp !== 'append') return false
  if (ev.data?.source?.kind === 'synthetic-receipt' || ev.data?.dispatchOrphanElide === true) return false
  const src = ev.data?.message?.source
  if (src?.provider === 'relay-dispatch' || src?.model === 'dispatch-summary') return false
  if (src?.kind != null && src.kind !== 'model') return false
  const content = ev.data?.message?.content
  if (Array.isArray(content)) {
    const hasBody = content.some((b) => (b?.type === 'text' && String(b.text || '').trim()) || b?.type === 'tool-call' || b?.type === 'toolCall' || b?.type === 'tool_use')
    if (!hasBody) return false
  }
  const evTurn = ev.data?.turn ?? ev.turn
  if (Number.isInteger(evTurn) && evTurn > 0 && Number.isInteger(resultTurn) && resultTurn > 0 && evTurn !== resultTurn) return false
  const evStep = ev.data?.step ?? ev.step
  if (typeof evStep === 'number' && typeof resultStep === 'number' && !(evStep > resultStep)) return false
  return true
}

/** C-29: a later real appended assistant message, ignoring synthetic receipts. */
function recallReadSafely(events, resultSeq) {
  const result = events[resultSeq]
  const resultTurn = result?.data?.turn ?? result?.turn
  const resultStep = result?.data?.step ?? result?.step
  for (let i = resultSeq + 1; i < events.length; i++) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/end' && ev.data?.reason?.kind !== 'completed') return false
    if (isRealModelReaderAssistant(ev, resultTurn, resultStep)) return true
  }
  return false
}

function recallArgsOf(callInfo) {
  const raw = callInfo?.arguments
  if (typeof raw === 'string') { try { return JSON.parse(raw) } catch { return {} } }
  return raw && typeof raw === 'object' ? raw : {}
}

function skipRecallSurfaceText(text) {
  return !text || RECALL_FOLDED_PREFIX_RE.test(text) || isNonServedRecallText(text) || text.startsWith('[recall evicted:')
}

/** Zero-LLM hard watermark/overflow pass. Every planning failure is isolated to its candidate. */
export function runHardCompaction(session, tokenMeter, options = {}) {
  const contextWindow = session.requestContext?.()?.contextWindow
  const beforeTokens = tokenMeter.measure(session).totalTokens
  const beforeGeneration = session.surface.replaceGeneration
  const empty = { beforeTokens, afterTokens: beforeTokens, resultCount: 0, spanCount: 0, changed: false, reason: '' }
  if ((!contextWindow || contextWindow <= 0) && options?.allowMissingContextWindow !== true) return { ...empty, reason: 'missing-context-window' }
  const logInfo = inspectSessionLog(session)
  if (logInfo.unmatchedCompactionStart) return { ...empty, reason: 'compaction-lock' }
  const targetRatio = configuredPositive(options, 'hardTargetRatio', DEFAULT_HARD_TARGET_RATIO)
  const committedResults = []
  let measurement = tokenMeter.measure(session)
  if (options?.recallRollingDigest === true && contextWindow > 0) {
    const events = getAllEvents(session)
    const latestStepByTurn = new Map()
    for (const ev of events) {
      if (ev?.type !== 'step/start') continue
      const turn = ev.data?.turn ?? logInfo.eventTurnMap.get(ev.seq) ?? 0
      latestStepByTurn.set(turn, Math.max(latestStepByTurn.get(turn) ?? 0, ev.data?.step ?? 0))
    }
    const pricedBySeq = new Map(measurement.nodes.map((n) => [n.seq, nodeTokens(n)]))
    const recalls = []
    for (const seq of session.surface.nodes) {
      const ev = getEvent(session, seq)
      if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
      const callId = ev.data?.message?.source?.callId ?? ''
      if (!callId || logInfo.callMap.get(callId)?.name !== 'context_recall') continue
      const text = plainToolResultText(ev)
      if (skipRecallSurfaceText(text)) continue
      if (isIndexTierRecallArgs(recallArgsOf(logInfo.callMap.get(callId)))) continue
      if (!recallReadSafely(events, seq)) continue
      const at = stepOfSurfaceResult(session, seq, logInfo)
      const latestStep = latestStepByTurn.get(at.turn) ?? at.step
      if (logInfo.openTurn !== null && at.turn === logInfo.openTurn && at.step === latestStep) continue
      const tokens = pricedBySeq.get(seq) ?? 0
      if (tokens < 180) continue
      recalls.push({ seq, callId, tokens, text })
    }
    recalls.sort((a, b) => b.tokens - a.tokens || a.seq - b.seq)
    for (const candidate of recalls) {
      if (measurement.totalTokens / contextWindow <= targetRatio) break
      try {
        const rawArgs = logInfo.callMap.get(candidate.callId)?.arguments
        const parsedArgs = typeof rawArgs === 'string' ? (() => { try { return JSON.parse(rawArgs) } catch { return {} } })() : (rawArgs ?? {})
        const meta = getRecallCallMeta(session, candidate.callId)
        const digest = buildRecallBreadcrumbDigest(candidate.text, parsedArgs, { ...(meta ?? {}), step: 'overflow' })
        const plan = planResultCompaction(session, tokenMeter, { callId: candidate.callId, summary: digest }, undefined, 1)
        committedResults.push(commitResultCompaction(session, tokenMeter, plan))
        measurement = tokenMeter.measure(session)
      } catch {}
    }
  }
  for (const candidate of collectHardResultCandidates(session, tokenMeter, options)) {
    if (contextWindow > 0 && measurement.totalTokens / contextWindow <= targetRatio) break
    try {
      const digest = buildAutoResultDigest(session, inspectSessionLog(session), candidate.seq, candidate.tokens)
      const plan = planResultCompaction(session, tokenMeter, { callId: candidate.callId, summary: digest }, undefined, 1)
      committedResults.push(commitResultCompaction(session, tokenMeter, plan))
      measurement = tokenMeter.measure(session)
    } catch {}
  }
  let span = null
  if ((options?.forceSpan === true || (contextWindow > 0 && measurement.totalTokens / contextWindow > configuredPositive(options, 'hardWatermarkRatio', DEFAULT_HARD_WATERMARK_RATIO)))
    && logInfo.openTurn !== null && logInfo.lastTurn > logInfo.openTurn - 1) {
    try {
      const closedTurns = [...new Set([...logInfo.eventTurnMap.values()].filter((turn) => turn > 0 && turn < logInfo.openTurn))]
      if (closedTurns.length) {
        const plan = planSpanCompaction(session, tokenMeter, { turns: closedTurns, summary: '@auto' }, 1, options)
        span = commitSpanCompaction(session, tokenMeter, plan, options)
        measurement = tokenMeter.measure(session)
      }
    } catch {}
  }
  return {
    beforeTokens,
    afterTokens: measurement.totalTokens,
    resultCount: committedResults.length,
    spanCount: span ? 1 : 0,
    changed: session.surface.replaceGeneration > beforeGeneration,
    committedResults,
    span,
    reason: '',
  }
}

/** Read-only startup audit. Missing/unreadable preset roots simply produce no warnings. */
export function auditNativeCompactionPresets(root = join(resolveDshHome(), '.agent-presets')) {
  const unsafe = []
  try {
    for (const dirent of readdirSync(root, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      try {
        const text = readFileSync(join(root, dirent.name, 'agent.cordis.yml'), 'utf8')
        if (/^\s*- id:\s*compaction-basic\s*$/m.test(text)
          && !/^\s*disabled:\s*true\s*$/m.test(text)
          && !/^\s*auto:\s*false\s*$/m.test(text)) unsafe.push(dirent.name)
      } catch {}
    }
  } catch {}
  return unsafe
}

/**
 * Read `ctx.compaction` without Cordis's inject gate.
 * A plugin fiber's context proxy throws `cannot get property "compaction" without inject`
 * for `ctx.compaction` (and optional chaining does not catch that). `ctx.get` is the
 * reflect lookup that does not require the name to be declared. Both paths are guarded
 * so a strict context returns undefined instead of aborting apply().
 */
export function readNativeCompaction(ctx) {
  if (ctx == null) return undefined
  try {
    const getter = ctx.get
    if (typeof getter === 'function') {
      const viaGet = getter.call(ctx, 'compaction')
      if (viaGet != null) return viaGet
    }
  } catch {}
  try {
    return ctx.compaction
  } catch {
    return undefined
  }
}

/**
 * Coordinate with DSH's optional native auto-compaction without editing its
 * files or configuration. Only an `auto: true` value owned by this apply call
 * is changed; dispose restores the value captured at takeover time.
 */
const VALID_MANUAL_COMPACT_CODES = new Set([
  'busy',
  'cancelled',
  'changed',
  'summary',
  'commit',
  'persistence',
])

function safeReadHostProp(obj, prop) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined
  try {
    const getter = obj.get
    if (typeof getter === 'function') {
      const viaGet = getter.call(obj, prop)
      if (viaGet != null) return viaGet
    }
  } catch {}
  try {
    return obj[prop]
  } catch {
    return undefined
  }
}

export function recoverUpstreamUsageIfNeeded(session, heuristicTokens = 0, logInfo = inspectSessionLog(session)) {
  if (!session || typeof session !== 'object') return null
  const rec = epochRecord(session)
  const allEvents = getAllEvents(session)
  const minCompSeq = logInfo?._lastCompactionEndSeq ?? -1
  const cachedSeq = typeof rec.upstreamUsage?.atSeq === 'number' ? rec.upstreamUsage.atSeq : -1
  const currentMaxSeq = allEvents.length > 0
    ? (typeof allEvents.at(-1)?.seq === 'number' ? allEvents.at(-1).seq : allEvents.length - 1)
    : -1
  const scannedSeq = (typeof rec.lastUsageScanSeq === 'number' && rec.lastUsageScanSeq <= currentMaxSeq)
    ? rec.lastUsageScanSeq
    : -1

  // [P0-5](2) HMR / 冷启动水合检测：老会话热升时即使 lastUsageScanSeq === currentMaxSeq 也强制从 minCompSeq 水合一次
  const needsV383Hydration = (minCompSeq >= 0 && rec._v383HydratedCompSeq !== minCompSeq)
    || (rec.perTurnUpstreamPromptTokens.size === 0 && currentMaxSeq > Math.max(0, minCompSeq) && rec._v383HydratedCompSeq !== minCompSeq)
  const startAfterSeq = needsV383Hydration
    ? minCompSeq
    : Math.max(minCompSeq, cachedSeq, scannedSeq)

  if (currentMaxSeq > startAfterSeq) {
    let preCompMaxClosedTurn = 0
    let preCompDshTurn = 0
    let preCompLastPrompt = 0
    let hasAnyReceiptAfterComp = false
    if (minCompSeq >= 0 && needsV383Hydration) {
      for (let i = 0; i < allEvents.length; i++) {
        const ev = allEvents[i]
        if (!ev) continue
        const evSeq = typeof ev.seq === 'number' ? ev.seq : i
        if (evSeq <= minCompSeq) {
          if (evSeq < minCompSeq && ev.type === 'turn/end') {
            const t = Number(ev.data?.turn ?? ev.turn) || logInfo?.eventTurnMap?.get(evSeq) || 0
            if (t > preCompMaxClosedTurn) preCompMaxClosedTurn = t
          }
          if (isSummaryCheckpointEvent(ev)) {
            const nt = resolveSurfaceNodeTurns(session, evSeq, logInfo)
            if (nt.maxTurn > preCompDshTurn) preCompDshTurn = nt.maxTurn
          }
          if (evSeq < minCompSeq) {
            const uPre = ev.data?.usage || ev.data?.chunk?.usage
            const pPre = uPre ? extractUpstreamPromptTokens(uPre, true) : 0
            if (pPre > 0) preCompLastPrompt = pPre
          }
        } else if (evSeq > minCompSeq) {
          const uPost = ev.data?.usage || ev.data?.chunk?.usage
          if (uPost?.agyCompactedInPlace === true || uPost?.agySessionRebuilt === true) {
            hasAnyReceiptAfterComp = true
          }
        }
      }
      if (preCompMaxClosedTurn > 0 && rec.lastAgyCompactedTurn < preCompMaxClosedTurn) {
        rec.pendingAgyUpstreamTurn = Math.max(rec.pendingAgyUpstreamTurn || 0, preCompMaxClosedTurn)
        rec.pendingAgyCompactedTurn = rec.pendingAgyUpstreamTurn
        rec.pendingDshCompactedTurn = Math.max(rec.pendingDshCompactedTurn || 0, preCompDshTurn || preCompMaxClosedTurn)
      }
    }

    let legacyShrinkConsumed = false
    for (let i = 0; i < allEvents.length; i++) {
      const ev = allEvents[i]
      if (!ev) continue
      const evSeq = typeof ev.seq === 'number' ? ev.seq : i
      if (evSeq <= startAfterSeq) continue
      const usage = ev.data?.usage || ev.data?.chunk?.usage
      if (!usage || typeof usage !== 'object') continue
      const pTok = extractUpstreamPromptTokens(usage, true)
      if (!(pTok > 0)) continue
      const evTurn = Number(ev.data?.turn ?? ev.turn) || logInfo?.eventTurnMap?.get(evSeq) || 0
      const inferredLegacyPostCompact = Boolean(
        minCompSeq >= 0
        && !hasAnyReceiptAfterComp
        && !legacyShrinkConsumed
        && rec.postCompactBaselineCompSeq !== minCompSeq
        && preCompLastPrompt > 0
        && pTok <= preCompLastPrompt * 0.75,
      )
      if (inferredLegacyPostCompact) legacyShrinkConsumed = true
      noteUsageCalibration(session, usage, heuristicTokens, evSeq, {
        isAgy: true,
        turn: evTurn,
        minCompSeq,
        inferredLegacyPostCompact,
        skipEwma: evSeq <= Math.max(cachedSeq, scannedSeq),
      })
    }
    rec.lastUsageScanSeq = currentMaxSeq
    rec._v383HydratedCompSeq = minCompSeq
  }

  if (rec.upstreamUsage && rec.upstreamUsage.atSeq > minCompSeq) {
    return rec.upstreamUsage
  }
  return null
}

function mergeCoarseRevisionSummary(baseSummary, revTurns, revSummary) {
  const base = String(baseSummary || '').trim()
  const rev = String(revSummary || '').trim()
  if (!rev) return base
  if (!base) return rev
  const escapedTurns = String(revTurns || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const revTag = `[修订 T${revTurns}]`
  const existingRevRe = new RegExp(`(?:；)?\\[修订 T${escapedTurns}\\][\\s\\S]*?(?=；\\[修订 T|$)`)
  if (existingRevRe.test(base)) {
    return base.replace(existingRevRe, (m) => `${m.startsWith('；') ? '；' : ''}${revTag} ${rev}`).trim()
  }
  if (base.includes(rev)) return base
  return `${base}；${revTag} ${rev}`
}

export function healAgyLedgerSpans(rawSpans = []) {
  const sortedRaw = (Array.isArray(rawSpans) ? rawSpans : [])
    .filter((s) => s && typeof s.summary === 'string' && s.summary.trim() && Number.isFinite(Number(s.fromTurn)) && Number.isFinite(Number(s.toTurn)) && Number(s.toTurn) >= Number(s.fromTurn))
    .sort((a, b) => ((Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0)) || ((Number(a.toTurn) - Number(a.fromTurn)) - (Number(b.toTurn) - Number(b.fromTurn))))
  let healed = []
  for (const ns of sortedRaw) {
    const nFrom = Number(ns.fromTurn)
    const nTo = Number(ns.toTurn)
    let curNs = {
      ...ns,
      fromTurn: nFrom,
      toTurn: nTo,
      turns: nFrom === nTo ? `${nFrom}` : `${nFrom}..${nTo}`,
      isCoarseChapter: Boolean(ns.isCoarseChapter || (nTo - nFrom >= 3)),
    }
    const nextHealed = []
    for (const sl of healed) {
      if (!curNs || curNs.toTurn < sl.fromTurn || curNs.fromTurn > sl.toTurn) {
        nextHealed.push(sl)
        continue
      }
      const slIsCoarse = Boolean(sl.isCoarseChapter || (sl.toTurn - sl.fromTurn >= 3))
      if (curNs.fromTurn <= sl.fromTurn && curNs.toTurn >= sl.toTurn) {
        if (slIsCoarse) curNs.isCoarseChapter = true
        continue
      }
      if (curNs.fromTurn >= sl.fromTurn && curNs.toTurn <= sl.toTurn) {
        if (slIsCoarse) {
          const nsTs = Number(curNs.updatedAt) || 0
          const slTs = Number(sl.updatedAt) || 0
          if (nsTs > slTs) {
            const mergedTopics = [
              ...new Set([
                ...(Array.isArray(sl.topics) ? sl.topics : []),
                ...(Array.isArray(curNs.topics) ? curNs.topics : []),
              ]),
            ].slice(0, 3)
            nextHealed.push({
              ...sl,
              isCoarseChapter: true,
              summary: mergeCoarseRevisionSummary(sl.summary, curNs.turns, curNs.summary),
              topics: mergedTopics,
              updatedAt: nsTs,
            })
          } else {
            nextHealed.push(sl)
          }
          curNs = null
          continue
        }
        if (curNs.fromTurn > sl.fromTurn) {
          const leftTo = curNs.fromTurn - 1
          nextHealed.push({ ...sl, toTurn: leftTo, turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}` })
        }
        if (curNs.toTurn < sl.toTurn) {
          const rightFrom = curNs.toTurn + 1
          nextHealed.push({ ...sl, fromTurn: rightFrom, turns: rightFrom === sl.toTurn ? `${rightFrom}` : `${rightFrom}..${sl.toTurn}` })
        }
        continue
      }
      if (slIsCoarse) {
        nextHealed.push(sl)
        if (curNs.fromTurn < sl.fromTurn && curNs.toTurn <= sl.toTurn) {
          const newTo = sl.fromTurn - 1
          if (curNs.fromTurn <= newTo) {
            curNs = { ...curNs, toTurn: newTo, turns: curNs.fromTurn === newTo ? `${curNs.fromTurn}` : `${curNs.fromTurn}..${newTo}` }
          } else {
            curNs = null
          }
        } else if (curNs.fromTurn >= sl.fromTurn && curNs.toTurn > sl.toTurn) {
          const newFrom = sl.toTurn + 1
          if (newFrom <= curNs.toTurn) {
            curNs = { ...curNs, fromTurn: newFrom, turns: newFrom === curNs.toTurn ? `${newFrom}` : `${newFrom}..${curNs.toTurn}` }
          } else {
            curNs = null
          }
        }
        continue
      }
      if (curNs.fromTurn > sl.fromTurn) {
        const leftTo = curNs.fromTurn - 1
        nextHealed.push({ ...sl, toTurn: leftTo, turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}` })
      }
      if (curNs.toTurn < sl.toTurn) {
        const rightFrom = curNs.toTurn + 1
        nextHealed.push({ ...sl, fromTurn: rightFrom, turns: rightFrom === sl.toTurn ? `${rightFrom}` : `${rightFrom}..${sl.toTurn}` })
      }
    }
    if (curNs && curNs.fromTurn <= curNs.toTurn) {
      nextHealed.push(curNs)
    }
    healed = nextHealed.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
  }
  return healed.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
}

export function isUserSteerEvent(event) {
  if (!event || event.type !== 'agent/inbox/spliced') return false
  const data = event.data
  if (!data || data.target !== 'next-step') return false
  if (!Array.isArray(data.inserted) || data.inserted.length === 0) return false
  return data.inserted.some((msg) => msg?.role === 'user' && msg?.source?.kind === 'user')
}

function collectEligibleTurnSteerMs(events) {
  const steerMsByTurn = new Map()
  if (!Array.isArray(events) || events.length === 0) return steerMsByTurn
  let lastCompactionEndIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'compaction/end' && !ev?.data?.error) {
      lastCompactionEndIdx = i
      break
    }
  }
  let curTurn = 0
  let inOpenTurn = false
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/start') {
      const t = Number(ev.data?.turn ?? ev.turn) || 0
      if (t > 0) {
        curTurn = t
        inOpenTurn = true
      }
      continue
    }
    if (ev.type === 'turn/end') {
      inOpenTurn = false
      continue
    }
    if (i > lastCompactionEndIdx && isUserSteerEvent(ev)) {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      const evTurn = (Number.isFinite(explicitTurn) && explicitTurn > 0)
        ? explicitTurn
        : (inOpenTurn ? curTurn : 0)
      const evMs = Number(ev.data?.time ?? ev.time) || 0
      if (evTurn > 0 && evMs > 0) {
        steerMsByTurn.set(evTurn, Math.max(steerMsByTurn.get(evTurn) || 0, evMs))
      }
    }
  }
  return steerMsByTurn
}

function latestTailSteerMsSinceSeq(session, lastCompactionEndSeq = -1) {
  const events = getAllEvents(session)
  if (!Array.isArray(events) || events.length === 0) return 0
  const cutoff = Number.isFinite(Number(lastCompactionEndSeq)) ? Number(lastCompactionEndSeq) : -1
  let maxMs = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev) continue
    const seq = Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : i
    if (seq <= cutoff) break
    if (isUserSteerEvent(ev)) {
      const evMs = Number(ev.data?.time ?? ev.time) || 0
      const wm = evMs > 0 ? evMs : (seq > 0 ? seq : 1)
      if (wm > maxMs) maxMs = wm
    }
  }
  return maxMs
}

function hasTailSteerSinceSeq(session, lastCompactionEndSeq = -1) {
  return latestTailSteerMsSinceSeq(session, lastCompactionEndSeq) > 0
}

function resolveSessionConversationId(session, extra = null) {
  const direct = extra?.conversationId
    || session?.meta?.antigravityConversationId
    || session?.header?.meta?.antigravityConversationId
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const sid = sessionIdOf(session)
  if (sid) {
    const liveCid = getActiveAgyBgBridge()?.getConversationId?.(sid)
    if (typeof liveCid === 'string' && liveCid.trim()) return liveCid.trim()
  }
  return ''
}

function parseSpanTokTagVal(tag) {
  const m = /^(?:tok:)?~?(\d+(?:\.\d+)?)(k)?$/i.exec(String(tag || '').trim())
  if (!m) return 0
  const base = Number(m[1])
  return Number.isFinite(base) && base > 0 ? Math.round(m[2] ? base * 1000 : base) : 0
}

function formatSpanTokTag(tok) {
  const n = Number(tok)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n < 1000) {
    const rounded = Math.max(10, Math.round(n / 10) * 10)
    if (rounded >= 1000) return '~1k'
    return `~${rounded}`
  }
  return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

export function stripRangeFromSpanList(list, stripFrom, stripTo, opts = {}) {
  const src = Array.isArray(list) ? list : []
  const sFrom = Math.trunc(Number(stripFrom))
  const sTo = Math.trunc(Number(stripTo))
  if (!Number.isFinite(sFrom) || !Number.isFinite(sTo) || sFrom < 1 || sTo < sFrom) {
    return { spans: src.slice(), changed: false }
  }
  const maxUpdatedAtMs = Number(opts?.maxUpdatedAtMs)
  const hasTsGuard = Number.isFinite(maxUpdatedAtMs) && maxUpdatedAtMs > 0
  const fallbackUpdatedAtMs = Number(opts?.fallbackUpdatedAtMs) || 0

  const scaleTrimmedTokens = (sp, origFrom, origTo, sliceFrom, sliceTo) => {
    const origLen = Math.max(1, origTo - origFrom + 1)
    const sliceLen = Math.max(1, sliceTo - sliceFrom + 1)
    const baseTok = Number(sp.recallableTokens) || parseSpanTokTagVal(sp.approxTokensTag) || 0
    if (baseTok <= 0) return {}
    const scaledTok = Math.max(10, Math.round(baseTok * (sliceLen / origLen)))
    return {
      recallableTokens: scaledTok,
      approxTokensTag: formatSpanTokTag(scaledTok),
    }
  }

  const out = []
  let changed = false
  for (const sp of src) {
    if (!sp || typeof sp !== 'object') {
      out.push(sp)
      continue
    }
    const fT = Number(sp.fromTurn)
    const tT = Number(sp.toTurn)
    if (!Number.isFinite(fT) || !Number.isFinite(tT) || fT < 1 || tT < fT) {
      out.push(sp)
      continue
    }
    if (tT < sFrom || fT > sTo) {
      out.push(sp)
      continue
    }
    if (hasTsGuard) {
      const spTs = Number(sp.updatedAt) || fallbackUpdatedAtMs || 0
      if (spTs >= maxUpdatedAtMs) {
        out.push(sp)
        continue
      }
    }
    if (fT >= sFrom && tT <= sTo) {
      changed = true
      continue
    }
    if (fT < sFrom && tT >= sFrom) {
      const newTo = sFrom - 1
      out.push({
        ...sp,
        fromTurn: fT,
        toTurn: newTo,
        turns: fT === newTo ? `${fT}` : `${fT}..${newTo}`,
        isCoarseChapter: (newTo - fT) >= 3,
        ...scaleTrimmedTokens(sp, fT, tT, fT, newTo),
      })
      changed = true
    }
    if (tT > sTo) {
      const newFrom = sTo + 1
      out.push({
        ...sp,
        fromTurn: newFrom,
        toTurn: tT,
        turns: newFrom === tT ? `${newFrom}` : `${newFrom}..${tT}`,
        isCoarseChapter: (tT - newFrom) >= 3,
        ...scaleTrimmedTokens(sp, fT, tT, newFrom, tT),
      })
      changed = true
    }
  }
  return { spans: out, changed }
}

function detectFrontierSteerStale(session, logInfo, resolvedBundle, candidateClosedSet, steerProtectedFloor = 0) {
  const none = { active: false, rewindFrom: 0, toTurn: 0, steerMs: 0 }
  const healed = resolvedBundle?.healedLedgerSpans || []
  const frontierSpan = healed.at(-1)
  if (!frontierSpan) return none
  const maxLedgerToTurn = Number(resolvedBundle?.maxLedgerToTurn) || 0
  if (frontierSpan.toTurn !== maxLedgerToTurn || !(frontierSpan.toTurn > steerProtectedFloor)) {
    return none
  }
  const spanUpdatedAt = Number(frontierSpan.updatedAt) || Number(resolvedBundle?.ledgerUpdatedAtMs) || 0
  if (!(spanUpdatedAt > 0)) return none
  const steerMsByTurn = collectEligibleTurnSteerMs(getAllEvents(session))
  if (steerMsByTurn.size === 0) return none
  const checkFrom = Math.max(frontierSpan.fromTurn, steerProtectedFloor + 1)
  let maxSteerMs = 0
  for (let t = checkFrom; t <= frontierSpan.toTurn; t++) {
    const inScope = candidateClosedSet.has(t)
      || (logInfo?.openTurn !== null && logInfo?.openTurn !== undefined && t === logInfo.openTurn)
    if (!inScope) continue
    const sMs = steerMsByTurn.get(t) || 0
    if (sMs > spanUpdatedAt && sMs > maxSteerMs) {
      maxSteerMs = sMs
    }
  }
  if (maxSteerMs > 0) {
    return {
      active: true,
      rewindFrom: checkFrom,
      toTurn: frontierSpan.toTurn,
      steerMs: maxSteerMs,
    }
  }
  return none
}

export function loadAgyMainSpans(session, config = {}, explicitConversationId = '') {
  let mainSpansLedger = null
  let mainSpansLedgerPath = ''
  let handoffsDir = ''
  const ledgerCandidatePaths = []
  const ledgerConvIds = new Set()
  const sid = sessionIdOf(session)
  try {
    handoffsDir = config?.handoffsDir
      || (config?.compactConfigDir
        ? join(dirname(config.compactConfigDir), 'antigravity-sessions', 'handoffs')
        : join(resolveDshHome(), 'antigravity-sessions', 'handoffs'))
    if (sid) {
      const bareSid = sid.replace(/^session-/, '')
      if (bareSid) {
        ledgerCandidatePaths.push(
          join(handoffsDir, `main-spans-session-${bareSid}.json`),
          join(handoffsDir, `main-spans-session-session-${bareSid}.json`),
        )
      }
      const liveCid = getActiveAgyBgBridge()?.getConversationId?.(sid)
      if (typeof liveCid === 'string' && /^[\w.-]+$/.test(liveCid.trim())) {
        ledgerConvIds.add(liveCid.trim())
      }
    }
    const metaCid = session?.meta?.antigravityConversationId || session?.header?.meta?.antigravityConversationId
    if (typeof metaCid === 'string' && /^[\w.-]+$/.test(metaCid.trim())) {
      ledgerConvIds.add(metaCid.trim())
    }
    if (typeof explicitConversationId === 'string' && /^[\w.-]+$/.test(explicitConversationId.trim())) {
      ledgerConvIds.add(explicitConversationId.trim())
    }
  } catch { /* best-effort handoffsDir resolution */ }

  const loadedLedgers = []
  for (const candidatePath of [...new Set(ledgerCandidatePaths)]) {
    try {
      if (existsSync(candidatePath)) {
        const parsed = JSON.parse(readFileSync(candidatePath, 'utf8'))
        if (parsed && typeof parsed === 'object') {
          loadedLedgers.push({ path: candidatePath, data: parsed, updatedAt: Number(parsed.updatedAt) || 0 })
          if (typeof parsed.conversationId === 'string' && /^[\w.-]+$/.test(parsed.conversationId.trim())) {
            ledgerConvIds.add(parsed.conversationId.trim())
          }
        }
      }
    } catch { /* ignore single corrupt candidate and fall back to sibling */ }
  }
  for (const cid of [...ledgerConvIds]) {
    if (!handoffsDir) continue
    const convPath = join(handoffsDir, `main-spans-${cid}.json`)
    if (!loadedLedgers.some((x) => x.path === convPath)) {
      try {
        if (existsSync(convPath)) {
          const parsed = JSON.parse(readFileSync(convPath, 'utf8'))
          if (parsed && typeof parsed === 'object') {
            loadedLedgers.push({ path: convPath, data: parsed, updatedAt: Number(parsed.updatedAt) || 0 })
            if (typeof parsed.conversationId === 'string' && /^[\w.-]+$/.test(parsed.conversationId.trim())) {
              ledgerConvIds.add(parsed.conversationId.trim())
            }
          }
        }
      } catch {}
    }
  }
  let sealedFloor = 0
  if (handoffsDir && ledgerConvIds.size > 0) {
    for (const cid of ledgerConvIds) {
      if (!cid || cid.includes('..')) continue
      const shieldMetaPath = join(handoffsDir, `shield-meta-${cid}.json`)
      try {
        if (!existsSync(shieldMetaPath)) continue
        const shieldMeta = JSON.parse(readFileSync(shieldMetaPath, 'utf8'))
        const val = Math.trunc(Number(shieldMeta?.sealedOverflowMaxTurn) || 0)
        if (Number.isFinite(val) && val > sealedFloor) {
          sealedFloor = val
        }
      } catch (err) {
        try {
          const msg = `[dsh-context-compact] corrupt or unreadable shield-meta-${cid}.json ignored: ${err instanceof Error ? err.message : String(err)}`
          if (typeof config?.logger?.warn === 'function') config.logger.warn(msg)
          else console.warn(msg)
        } catch {}
      }
    }
  }
  let healedLedgerSpans = []
  let maxLedgerToTurn = 0
  let ledgerUpdatedAtMs = 0
  if (loadedLedgers.length > 0) {
    loadedLedgers.sort((a, b) => b.updatedAt - a.updatedAt)
    const newest = loadedLedgers[0]
    mainSpansLedgerPath = newest.path
    ledgerUpdatedAtMs = Number(newest.updatedAt) || 0
    const combinedSpansMap = new Map()
    for (const entry of [...loadedLedgers].reverse()) {
      if ((Number(entry.updatedAt) || 0) > ledgerUpdatedAtMs) {
        ledgerUpdatedAtMs = Number(entry.updatedAt) || 0
      }
      const entrySources = [
        { list: entry.data?.coarseChapters, fromCoarse: true },
        { list: entry.data?.spans, fromCoarse: false },
      ]
      for (const { list: srcList, fromCoarse } of entrySources) {
        for (const sp of Array.isArray(srcList) ? srcList : []) {
          const fT = Number(sp?.fromTurn)
          const tT = Number(sp?.toTurn)
          if (!Number.isFinite(fT) || !Number.isFinite(tT) || fT < 1 || tT < fT || typeof sp?.summary !== 'string' || !sp.summary.trim()) continue
          const k = `${fT}..${tT}`
          const prev = combinedSpansMap.get(k)
          const isCoarse = Boolean(prev?.isCoarseChapter || sp.isCoarseChapter || fromCoarse || (tT - fT >= 3))
          const spTs = Number(sp.updatedAt) || entry.updatedAt || 0
          if (spTs > ledgerUpdatedAtMs) ledgerUpdatedAtMs = spTs
          const prevTs = Number(prev?.updatedAt) || 0
          if (!prev || spTs > prevTs || (spTs === prevTs && (fromCoarse || !prev.isCoarseChapter))) {
            combinedSpansMap.set(k, {
              ...sp,
              fromTurn: fT,
              toTurn: tT,
              turns: fT === tT ? `${fT}` : `${fT}..${tT}`,
              isCoarseChapter: isCoarse,
              updatedAt: spTs,
            })
          } else if (isCoarse && !prev.isCoarseChapter) {
            prev.isCoarseChapter = true
          }
        }
      }
    }
    const combinedSpansList = [...combinedSpansMap.values()]
    healedLedgerSpans = healAgyLedgerSpans(combinedSpansList)
    for (const sp of healedLedgerSpans) {
      if (sp.toTurn > maxLedgerToTurn) maxLedgerToTurn = sp.toTurn
    }
    mainSpansLedger = {
      ...newest.data,
      spans: combinedSpansList,
      coarseChapters: combinedSpansList.filter((s) => s.isCoarseChapter || (s.toTurn - s.fromTurn >= 3)),
    }
  }
  const anyFileHasCommitNow = loadedLedgers.some((entry) => entry.data?.commitNow === true)
  const hasCommitNowFlag = Boolean(mainSpansLedger?.commitNow === true || anyFileHasCommitNow)
  const collectLedgerTargets = () => {
    const targets = new Set(ledgerCandidatePaths)
    if (mainSpansLedgerPath) targets.add(mainSpansLedgerPath)
    for (const cid of ledgerConvIds) {
      if (handoffsDir && cid) targets.add(join(handoffsDir, `main-spans-${cid}.json`))
    }
    return targets
  }
  const disarmCommitNowSync = (forceAll = false) => {
    if (config?.autoEngine === 'shadow') return
    if (!forceAll && !hasCommitNowFlag && !anyFileHasCommitNow) return
    const nowDisarm = Date.now()
    const targets = collectLedgerTargets()
    for (const targetPath of targets) {
      try {
        if (!targetPath || !existsSync(targetPath)) continue
        const rawObj = JSON.parse(readFileSync(targetPath, 'utf8'))
        if (!forceAll && rawObj?.commitNow !== true && targetPath !== mainSpansLedgerPath) continue
        const tmpPath = `${targetPath}.${process.pid}.${nowDisarm}.tmp`
        writeFileSync(tmpPath, `${JSON.stringify({ ...rawObj, commitNow: false, commitNowDisarmedAt: nowDisarm }, null, 2)}\n`, 'utf8')
        renameSync(tmpPath, targetPath)
      } catch { /* best-effort atomic reset */ }
    }
  }
  const loadedLedgerPathSet = new Set(loadedLedgers.map((entry) => entry.path))
  const warnStripBestEffort = (msg) => {
    try {
      if (typeof config?.logger?.warn === 'function') config.logger.warn(msg)
      else console.warn(msg)
    } catch {}
  }
  const buildStrippedLedgerObj = (rawObj, sFrom, sTo, hasTsGuard, maxTsGuard) => {
    const stripOpts = {
      ...(hasTsGuard ? { maxUpdatedAtMs: maxTsGuard } : {}),
      fallbackUpdatedAtMs: Number(rawObj?.updatedAt) || 0,
    }
    const spansRes = stripRangeFromSpanList(rawObj.spans, sFrom, sTo, stripOpts)
    const coarseRes = stripRangeFromSpanList(rawObj.coarseChapters, sFrom, sTo, stripOpts)
    if (!spansRes.changed && !coarseRes.changed) {
      return { changed: false, nextObj: rawObj }
    }
    let nextSpans = Array.isArray(rawObj.spans) ? spansRes.spans.slice() : null
    let nextCoarse = Array.isArray(rawObj.coarseChapters) ? coarseRes.spans.slice() : null
    if (nextCoarse) {
      const demotedPrefixes = nextCoarse.filter((cs) => (
        cs
        && Number.isFinite(Number(cs.fromTurn))
        && Number.isFinite(Number(cs.toTurn))
        && (Number(cs.toTurn) - Number(cs.fromTurn)) < 3
      ))
      if (demotedPrefixes.length > 0) {
        if (!nextSpans) nextSpans = []
        for (const dp of demotedPrefixes) {
          const dFrom = Number(dp.fromTurn)
          const dTo = Number(dp.toTurn)
          const alreadyMirrored = nextSpans.some((sp) => (
            sp && Number(sp.fromTurn) === dFrom && Number(sp.toTurn) === dTo
          ))
          if (!alreadyMirrored) {
            nextSpans.push({ ...dp, isCoarseChapter: false })
          }
        }
        nextSpans.sort((a, b) => (Number(a?.fromTurn) - Number(b?.fromTurn)) || (Number(a?.toTurn) - Number(b?.toTurn)))
      }
      nextCoarse = nextCoarse.filter((cs) => cs && (Number(cs.toTurn) - Number(cs.fromTurn)) >= 3)
    }
    const nextObj = {
      ...rawObj,
      ...(nextSpans !== null ? { spans: nextSpans } : {}),
      ...(nextCoarse !== null ? { coarseChapters: nextCoarse } : {}),
    }
    return { changed: true, nextObj }
  }
  const stripPollutedFrontierSync = (stripFrom, stripTo, maxAffectedUpdatedAtMs = Infinity, opts = {}) => {
    const sFrom = Math.trunc(Number(stripFrom))
    const sTo = Math.trunc(Number(stripTo))
    if (config?.autoEngine === 'shadow' || !Number.isFinite(sFrom) || !Number.isFinite(sTo) || sFrom < 1 || sTo < sFrom) {
      return { ok: true, stripped: 0, failedPaths: [] }
    }
    const requiredPathSet = new Set(
      Array.isArray(opts?.requiredPaths)
        ? opts.requiredPaths.filter((p) => typeof p === 'string' && p.trim())
        : [],
    )
    const targets = collectLedgerTargets()
    for (const rp of requiredPathSet) {
      targets.add(rp)
    }
    const failedPaths = []
    const plannedWrites = []
    const maxTsGuard = Number(maxAffectedUpdatedAtMs)
    const hasTsGuard = Number.isFinite(maxTsGuard) && maxTsGuard > 0

    // Phase 1: Pre-Read & Plan (skip unrelated pre-existing corrupt sibling files not in loadedLedgers or requiredPaths)
    for (const targetPath of targets) {
      if (!targetPath || !existsSync(targetPath)) continue
      const isRequiredPath = loadedLedgerPathSet.has(targetPath) || requiredPathSet.has(targetPath)
      try {
        const rawText = readFileSync(targetPath, 'utf8')
        const rawObj = JSON.parse(rawText)
        if (!rawObj || typeof rawObj !== 'object') {
          if (!isRequiredPath) {
            warnStripBestEffort(`[dsh-context-compact] skipping unrelated non-object sibling ledger during steer strip: ${targetPath}`)
            continue
          }
          failedPaths.push(targetPath)
          continue
        }
        const built = buildStrippedLedgerObj(rawObj, sFrom, sTo, hasTsGuard, maxTsGuard)
        if (built.changed) {
          plannedWrites.push({ targetPath, phase1RawText: rawText, nextObj: built.nextObj })
        }
      } catch (err) {
        if (err instanceof SyntaxError && !isRequiredPath) {
          warnStripBestEffort(`[dsh-context-compact] skipping pre-existing corrupt unrelated sibling ledger during steer strip: ${targetPath} (${err.message})`)
          continue
        }
        failedPaths.push(targetPath)
      }
    }

    // Phase 2: Atomic Write with optimistic pre-write reread + TOCTOU timestamp guard (mitigates known concurrent overwrites, up to 2 retries; not an OS-level cross-process lock CAS)
    let stripped = 0
    for (const { targetPath, phase1RawText, nextObj } of plannedWrites) {
      let expectedRaw = phase1RawText
      let objToWrite = nextObj
      let wrote = false
      let abandonedNoChange = false
      let lastTmpPath = ''
      try {
        for (let attempt = 0; attempt <= 2; attempt++) {
          if (!existsSync(targetPath)) {
            abandonedNoChange = true
            break
          }
          const curRaw = readFileSync(targetPath, 'utf8')
          if (curRaw !== expectedRaw) {
            const curObj = JSON.parse(curRaw)
            if (!curObj || typeof curObj !== 'object') {
              throw new Error('concurrent ledger became non-object')
            }
            const rebuilt = buildStrippedLedgerObj(curObj, sFrom, sTo, hasTsGuard, maxTsGuard)
            if (!rebuilt.changed) {
              abandonedNoChange = true
              break
            }
            expectedRaw = curRaw
            objToWrite = rebuilt.nextObj
            if (attempt < 2) continue
          }
          const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${attempt}.strip.tmp`
          lastTmpPath = tmpPath
          writeFileSync(tmpPath, `${JSON.stringify(objToWrite, null, 2)}\n`, 'utf8')
          renameSync(tmpPath, targetPath)
          lastTmpPath = ''
          wrote = true
          break
        }
        if (wrote) stripped += 1
        else if (!abandonedNoChange) failedPaths.push(targetPath)
      } catch {
        try { if (lastTmpPath && existsSync(lastTmpPath)) unlinkSync(lastTmpPath) } catch {}
        failedPaths.push(targetPath)
      }
    }

    // Post-Strip Verification
    let verified = true
    try {
      const reloaded = loadAgyMainSpans(session, config, explicitConversationId)
      const surviving = (reloaded.healedLedgerSpans || []).some((sp) => {
        if (sp.toTurn < sFrom || sp.fromTurn > sTo) return false
        if (hasTsGuard) {
          const spTs = Number(sp.updatedAt) || Number(reloaded.ledgerUpdatedAtMs) || 0
          if (spTs >= maxTsGuard) return false
        }
        return true
      })
      if (surviving) verified = false
    } catch {
      verified = false
    }

    return {
      ok: failedPaths.length === 0 && verified,
      stripped,
      failedPaths,
    }
  }
  return {
    mainSpansLedger,
    mainSpansLedgerPath,
    healedLedgerSpans,
    maxLedgerToTurn,
    ledgerUpdatedAtMs,
    hasCommitNowFlag,
    disarmCommitNowSync,
    stripPollutedFrontierSync,
    sealedFloor,
    ledgerConvIds,
    _isShadow: config?.autoEngine === 'shadow',
    _reloadSync: () => loadAgyMainSpans(session, config, explicitConversationId),
  }
}

function retryPendingSteerStrip(session, ledgerBundle, logger = null, config = null) {
  const st = sessionState(session, false)
  const pending = st?.steerStripPending
  if (!pending || !ledgerBundle || typeof ledgerBundle.stripPollutedFrontierSync !== 'function') {
    return { ledgerBundle, retried: false, cleared: false, pending: pending || null }
  }
  if (config?.autoEngine === 'shadow' || ledgerBundle._isShadow === true) {
    return { ledgerBundle, retried: false, cleared: false, pending }
  }
  const res = ledgerBundle.stripPollutedFrontierSync(pending.from, pending.to, pending.steerMs, {
    requiredPaths: pending.failedPaths,
  })
  if (res.ok === true) {
    st.steerStripPending = null
    if (pending.clearStaleLedgerOnSuccess === true) {
      st.staleLedger = null
    }
    if (
      pending.needsCommitNowDisarm === true
      && ledgerBundle.hasCommitNowFlag
      && !(Number(ledgerBundle.ledgerUpdatedAtMs || 0) > Number(pending.latchedLedgerUpdatedAtMs || 0))
    ) {
      ledgerBundle.disarmCommitNowSync?.()
    }
    const refreshed = typeof ledgerBundle._reloadSync === 'function'
      ? ledgerBundle._reloadSync()
      : loadAgyMainSpans(session, config || {}, resolveSessionConversationId(session))
    return { ledgerBundle: refreshed, retried: true, cleared: true, pending: null }
  }
  const nextFailedPaths = (Array.isArray(res.failedPaths) && res.failedPaths.length > 0)
    ? [...new Set(res.failedPaths)]
    : [...(pending.failedPaths || [])]
  st.steerStripPending = {
    ...pending,
    failedPaths: nextFailedPaths,
  }
  try {
    const msg = `[stage38.2] pending steer strip retry still failing (fail-closed): ${(res.failedPaths || []).join(', ')}`
    if (typeof logger?.warn === 'function') logger.warn(msg)
    else if (typeof config?.logger?.warn === 'function') config.logger.warn(msg)
  } catch {}
  return { ledgerBundle, retried: true, cleared: false, pending: st.steerStripPending }
}

export function splitCompactionTurnChunks(compClosed = [], ledgerSpans = [], options = {}) {
  const sortedTurns = [...new Set((Array.isArray(compClosed) ? compClosed : []).map(Number).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b)
  if (sortedTurns.length === 0) return []
  const healed = healAgyLedgerSpans(ledgerSpans)
  const maxChunkTurns = Number.isInteger(options?.maxChunkTurns) && options.maxChunkTurns >= 1
    ? options.maxChunkTurns
    : MAX_AUTO_SPAN_TURNS
  const autoDigestMode = options?.autoDigestMode || 'sealed'
  const rawTurnTokens = options?.turnTokens
  const lookupTurnTokens = (t) => {
    if (typeof rawTurnTokens === 'function') return Number(rawTurnTokens(t)) || 0
    if (rawTurnTokens instanceof Map) return Number(rawTurnTokens.get(t)) || 0
    if (rawTurnTokens && typeof rawTurnTokens === 'object') return Number(rawTurnTokens[t]) || 0
    return 250
  }
  const makePendingSummary = (turnsArr) => (
    autoDigestMode === 'sealed'
      ? `[待主模型回填 turns:${formatTurnsLabel(turnsArr)}: 请在下次本就要调用工具的轮次顺手传 turns:"auto" 调 context_compact 覆写为 origin:main（纯问答轮勿单调）]`
      : '@auto'
  )
  const pendingOrigin = autoDigestMode === 'sealed' ? 'pending' : 'auto'

  const rawChunks = []
  for (let i = 0; i < sortedTurns.length;) {
    const t = sortedTurns[i]
    const ms = healed.find((s) => s.fromTurn <= t && t <= s.toTurn)
    if (ms) {
      let j = i + 1
      while (j < sortedTurns.length && ms.fromTurn <= sortedTurns[j] && sortedTurns[j] <= ms.toTurn) {
        j++
      }
      const groupTurns = sortedTurns.slice(i, j)
      const approxTokens = groupTurns.reduce((acc, turnNum) => acc + lookupTurnTokens(turnNum), 0)
      rawChunks.push({
        turns: groupTurns,
        fromTurn: groupTurns[0],
        toTurn: groupTurns.at(-1),
        origin: 'main',
        summary: ms.summary.trim(),
        ...(Array.isArray(ms.topics) && ms.topics.length ? { topics: [...ms.topics].slice(0, 3) } : {}),
        approxTokens,
      })
      i = j
      continue
    }

    let j = i + 1
    while (
      j < sortedTurns.length
      && sortedTurns[j] === sortedTurns[j - 1] + 1
      && !healed.some((s) => s.fromTurn <= sortedTurns[j] && sortedTurns[j] <= s.toTurn)
    ) {
      j++
    }
    const uncoveredRun = sortedTurns.slice(i, j)
    for (let k = 0; k < uncoveredRun.length; k += maxChunkTurns) {
      const sub = uncoveredRun.slice(k, k + maxChunkTurns)
      const approxTokens = sub.reduce((acc, turnNum) => acc + lookupTurnTokens(turnNum), 0)
      rawChunks.push({
        turns: sub,
        fromTurn: sub[0],
        toTurn: sub.at(-1),
        origin: pendingOrigin,
        summary: makePendingSummary(sub),
        approxTokens,
      })
    }
    i = j
  }

  const mergedChunks = []
  for (const cur of rawChunks) {
    const prev = mergedChunks.at(-1)
    if (
      prev
      && prev.origin === 'pending'
      && cur.origin === 'pending'
      && cur.turns.length === 1
      && cur.approxTokens < 200
      && cur.fromTurn === prev.toTurn + 1
    ) {
      const combinedTurns = [...prev.turns, ...cur.turns]
      prev.turns = combinedTurns
      prev.toTurn = combinedTurns.at(-1)
      prev.approxTokens = (prev.approxTokens || 0) + (cur.approxTokens || 0)
      prev.summary = makePendingSummary(combinedTurns)
      continue
    }
    mergedChunks.push(cur)
  }
  return mergedChunks
}

export function collectUncompactedClosedTurnTokens(session, logInfo = inspectSessionLog(session), priced = null) {
  const uncompactedTurnTokens = new Map()
  for (const seq of session?.surface?.nodes || []) {
    const ev = getEvent(session, seq)
    if (!ev || isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev) || isSystemPromptSnapshotEvent(ev) || isProtectedSystemNode(session, seq)) continue
    if (ev.surfaceOp !== 'append' && ev.type !== 'tool/result') continue
    const turn = logInfo.eventTurnMap.get(seq) ?? 0
    if (turn > 0 && (logInfo.openTurn == null || turn < logInfo.openTurn)) {
      const tok = priced ? (priced.get(seq) ?? 0) : 0
      uncompactedTurnTokens.set(turn, (uncompactedTurnTokens.get(turn) ?? 0) + tok)
    }
  }
  return uncompactedTurnTokens
}

export function commitSegmentedAgySpans(session, tokenMeter, options = {}) {
  const {
    compClosed = [],
    healedLedgerSpans = [],
    uncompactedTurnTokens = new Map(),
    upstreamShadowedTokens = 0,
    autoDigestMode = 'sealed',
    sourceCommandId = undefined,
    config = {},
  } = options
  if (!Array.isArray(compClosed) || compClosed.length === 0) {
    return {
      chunks: [],
      committedList: [],
      allShadowedSeqs: [],
      totalShadowedTokens: 0,
      lastCommitted: null,
      lastSummaryEventSeq: undefined,
      lastEndEventSeq: undefined,
      lastCommittedToTurn: 0,
    }
  }
  const logInfo = inspectSessionLog(session)
  const seqsByTurn = new Map()
  for (const seq of session?.surface?.nodes || []) {
    const ev = getEvent(session, seq)
    if (!ev || isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev) || isSystemPromptSnapshotEvent(ev) || isProtectedSystemNode(session, seq)) continue
    const t = logInfo.eventTurnMap.get(seq) ?? 0
    if (t > 0) {
      let arr = seqsByTurn.get(t)
      if (!arr) { arr = []; seqsByTurn.set(t, arr) }
      arr.push(seq)
    }
  }
  const turnTokMap = new Map()
  for (const t of compClosed) {
    const surfTok = uncompactedTurnTokens.get(t) ?? 0
    const recallTok = estimateRecallableSpanTokens(session, seqsByTurn.get(t) || [], surfTok)
    turnTokMap.set(t, Math.max(surfTok, recallTok))
  }
  const chunks = splitCompactionTurnChunks(compClosed, healedLedgerSpans, {
    turnTokens: turnTokMap,
    autoDigestMode,
  })
  const totalWeight = chunks.reduce((acc, c) => acc + Math.max(1, c.approxTokens || c.turns.length * 250), 0)
  const SPAN_TOO_SMALL_CHUNK_ERR_RE = /span-too-small|not smaller than shadowed range|below minimum threshold|nothing to compact|no compactable|no uncompacted closed turn|has no closed turns to compact|is after to/i
  const committedList = []
  const allShadowedSeqs = []
  let totalShadowedTokens = 0
  let lastCommitted = null
  let lastCommittedChunk = null
  for (const chunk of chunks) {
    const weight = Math.max(1, chunk.approxTokens || chunk.turns.length * 250)
    const chunkUpstreamTokens = upstreamShadowedTokens > 0
      ? Math.max(1, Math.round(upstreamShadowedTokens * (weight / Math.max(1, totalWeight))))
      : 0
    let committed
    try {
      const plan = planSpanCompaction(session, tokenMeter, {
        from: `turn:${chunk.fromTurn}`,
        to: `turn:${chunk.toTurn}`,
        summary: chunk.summary,
        origin: chunk.origin,
        ...(Array.isArray(chunk.topics) && chunk.topics.length ? { topics: chunk.topics } : {}),
        ...(chunkUpstreamTokens > 0 ? { upstreamShadowedTokens: chunkUpstreamTokens } : {}),
        allowZeroSavings: true,
        ...(sourceCommandId !== undefined ? { sourceCommandId } : {}),
      }, 0, config)
      committed = commitSpanCompaction(session, tokenMeter, plan, config)
    } catch (chunkErr) {
      const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr)
      if (SPAN_TOO_SMALL_CHUNK_ERR_RE.test(msg)) {
        try {
          const warnMsg = `[dsh-context-compact] commitSegmentedAgySpans skipped chunk ${chunk.fromTurn}..${chunk.toTurn}: ${msg}`
          if (typeof config?.logger?.warn === 'function') config.logger.warn(warnMsg)
          else console.warn(warnMsg)
        } catch {}
        continue
      }
      throw chunkErr
    }
    committedList.push(committed)
    lastCommitted = committed
    lastCommittedChunk = chunk
    for (const s of committed.shadowedSeqs || []) {
      if (!allShadowedSeqs.includes(s)) allShadowedSeqs.push(s)
    }
    totalShadowedTokens += Math.max(committed.shadowedTokenCount || 0, committed.upstreamShadowedTokens || 0)
  }
  return {
    chunks,
    committedList,
    allShadowedSeqs,
    totalShadowedTokens,
    lastCommitted,
    lastSummaryEventSeq: lastCommitted?.summaryEventSeq,
    lastEndEventSeq: lastCommitted?.endEventSeq,
    lastCommittedToTurn: lastCommittedChunk?.toTurn || 0,
  }
}

export function isLedgerStaleInTurn(session, epoch, lastClosedTurn, ledgerUpdatedAtMs = 0, maxLedgerToTurn = 0, isAgy = true) {
  if (!session || typeof session !== 'object') return false
  const st = sessionState(session)
  if (st.staleLedger) {
    if (
      (maxLedgerToTurn > 0 && maxLedgerToTurn > st.staleLedger.turn)
      || (ledgerUpdatedAtMs > 0 && st.staleLedger.ledgerUpdatedAtMs > 0 && ledgerUpdatedAtMs > st.staleLedger.ledgerUpdatedAtMs)
    ) {
      st.staleLedger = null
    }
  }
  if (lastClosedTurn > 0) {
    const recGrowth = epoch?.lastTurnPostCompactGrowth
    if (
      recGrowth
      && recGrowth.turn === lastClosedTurn
      && recGrowth.growthTokens >= AGY_LEDGER_STALE_GROWTH_TOKENS
    ) {
      const alreadyResolvedAfterLatch = recGrowth.latchedForTurn === lastClosedTurn
        && (
          (maxLedgerToTurn > lastClosedTurn)
          || (ledgerUpdatedAtMs > 0 && recGrowth.latchedLedgerMs > 0 && ledgerUpdatedAtMs > recGrowth.latchedLedgerMs)
        )
      if (!alreadyResolvedAfterLatch && !st.staleLedger) {
        const latchMs = Number(ledgerUpdatedAtMs) || 0
        st.staleLedger = { turn: lastClosedTurn, ledgerUpdatedAtMs: latchMs }
        recGrowth.latchedForTurn = lastClosedTurn
        recGrowth.latchedLedgerMs = latchMs
      }
    } else if (!isAgy && ledgerUpdatedAtMs > 0 && !st.staleLedger) {
      const logInfo = inspectSessionLog(session)
      let postLedgerToolTokens = 0
      for (const ev of getAllEvents(session)) {
        if (!ev || ev.type !== 'tool/result') continue
        const evTurn = Number(ev.data?.turn ?? ev.turn) || logInfo.eventTurnMap.get(ev.seq) || 0
        if (evTurn !== lastClosedTurn) continue
        const ts = Number(ev.data?.time ?? ev.time) || 0
        if (ts > ledgerUpdatedAtMs) {
          postLedgerToolTokens += estimateApproxTextTokens(plainToolResultText(ev))
        }
      }
      if (postLedgerToolTokens >= AGY_LEDGER_STALE_GROWTH_TOKENS) {
        st.staleLedger = { turn: lastClosedTurn, ledgerUpdatedAtMs: Number(ledgerUpdatedAtMs) || 0 }
      }
    }
  }
  return Boolean(st.staleLedger)
}

export function inspectAgyUnindexedTurns(session, logInfo = inspectSessionLog(session), ledgerBundle = null, epoch = epochRecord(session), opts = {}) {
  let resolvedBundle = ledgerBundle ?? loadAgyMainSpans(session)
  if (opts?.retryPending !== false && sessionState(session, false)?.steerStripPending) {
    const retryRes = retryPendingSteerStrip(session, resolvedBundle)
    resolvedBundle = retryRes.ledgerBundle
  }
  const healed = resolvedBundle.healedLedgerSpans || []
  const isCoveredByMain = (turn) => healed.some((s) => turn >= s.fromTurn && turn <= s.toTurn)

  const uncompactedTurnTokens = collectUncompactedClosedTurnTokens(session, logInfo)
  const candidateClosedSet = new Set(uncompactedTurnTokens.keys())
  const events = getAllEvents(session)
  let confirmedCompactedMaxTurn = 0
  for (const seq of session?.surface?.nodes || []) {
    const ev = events[seq]
    if (!ev || !isSummaryCheckpointEvent(ev)) continue
    const rawTxt = extractSummaryText(ev)
    const rawStr = String(rawTxt || '').trim()
    const tagM = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/i.exec(rawStr)
    const openIdx = tagM ? -1 : rawStr.search(/<compacted-summary>/i)
    const trimmedTxt = tagM
      ? tagM[1].trim()
      : (openIdx >= 0 ? rawStr.slice(openIdx + '<compacted-summary>'.length).replace(/<\/compacted-summary>/gi, '').trim() : rawStr)
    const origin = parseBlockOrigin(rawTxt)
    const isL1 = /^(?:\[Compact[^\]]*\]\s*)*\[epoch\s+L1\b/i.test(trimmedTxt)
    const nt = resolveSurfaceNodeTurns(session, seq, logInfo)
    if (origin === 'main' || origin === 'era' || (isL1 && origin !== 'pending')) {
      if (nt.turns.size > 0) {
        for (const t of nt.turns) {
          if (t > confirmedCompactedMaxTurn) confirmedCompactedMaxTurn = t
        }
      } else {
        const hdrM = /^(?:\[(?:Compact|Era|epoch\s+L1)[^\]]*\]\s*)+/i.exec(trimmedTxt)
        if (hdrM) {
          for (const tm of hdrM[0].matchAll(/\bturns:([0-9,.\-]+)(?=[\s\]·|]|$)/gi)) {
            for (const piece of tm[1].split(',')) {
              const p = piece.trim()
              const rM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(p)
              if (rM) {
                const hi = Math.max(Number(rM[1]), Number(rM[2]))
                if (hi > confirmedCompactedMaxTurn) confirmedCompactedMaxTurn = hi
              } else if (/^\d+$/.test(p)) {
                const n = Number(p)
                if (n > confirmedCompactedMaxTurn) confirmedCompactedMaxTurn = n
              }
            }
          }
        }
      }
    }
    if (origin !== 'pending') continue
    for (const t of nt.turns) {
      if (t >= 1 && (logInfo.openTurn == null || t < logInfo.openTurn)) {
        candidateClosedSet.add(t)
      }
    }
  }

  const unindexedClosedSet = new Set()
  for (const t of candidateClosedSet) {
    if (!isCoveredByMain(t)) unindexedClosedSet.add(t)
  }

  const lastClosed = latestClosedTurn(logInfo)
  const isAgy = resolveSessionProvider(session) === 'antigravity'
  const growthStale = isLedgerStaleInTurn(
    session,
    epoch,
    lastClosed,
    resolvedBundle.ledgerUpdatedAtMs,
    resolvedBundle.maxLedgerToTurn,
    isAgy,
  )
  const steerProtectedFloor = Math.max(Number(resolvedBundle.sealedFloor) || 0, confirmedCompactedMaxTurn)
  let steerInfo = detectFrontierSteerStale(session, logInfo, resolvedBundle, candidateClosedSet, steerProtectedFloor)
  const pendingStrip = sessionState(session, false)?.steerStripPending || null
  if (!steerInfo.active && pendingStrip) {
    steerInfo = {
      active: true,
      rewindFrom: Math.max(Number(pendingStrip.from) || 1, steerProtectedFloor + 1),
      toTurn: Number(pendingStrip.to) || Number(pendingStrip.from) || 1,
      steerMs: Number(pendingStrip.steerMs) || 0,
    }
  }
  const ledgerStale = growthStale || steerInfo.active
  const ledgerStaleReason = steerInfo.active && growthStale
    ? 'steer+growth'
    : (steerInfo.active ? 'steer' : (growthStale ? 'growth' : null))

  const unindexedClosedCountWithoutStaleDup = unindexedClosedSet.size
  const unindexedClosedList = [...unindexedClosedSet].sort((a, b) => a - b)

  if (growthStale) {
    const staleTurn = sessionState(session)?.staleLedger?.turn || lastClosed
    if (staleTurn >= 1 && (logInfo.openTurn == null || staleTurn < logInfo.openTurn)) {
      unindexedClosedSet.add(staleTurn)
    }
  }
  if (steerInfo.active) {
    for (let t = steerInfo.rewindFrom; t <= steerInfo.toTurn; t++) {
      if (t > steerProtectedFloor && (logInfo.openTurn == null || t < logInfo.openTurn)) {
        unindexedClosedSet.add(t)
      }
    }
  }

  return {
    uncompactedClosed: [...uncompactedTurnTokens.keys()].sort((a, b) => a - b),
    uncompactedTurnTokens,
    unindexedClosedTurns: unindexedClosedSet.size,
    unindexedClosedCountWithoutStaleDup,
    unindexedClosedList,
    confirmedCompactedMaxTurn,
    ledgerStale,
    ledgerStaleReason,
    steerStale: steerInfo.active,
    steerRewindFrom: steerInfo.rewindFrom,
    steerSpanTo: steerInfo.toTurn,
    steerMs: steerInfo.steerMs,
    steerProtectedFloor,
    isCoveredByMain,
  }
}

function ensureSteerFrontierCleanBeforeCommit(session, logInfo, ledgerBundle, epoch, config, logger, label) {
  let activeBundle = ledgerBundle
  if (sessionState(session, false)?.steerStripPending) {
    const retryRes = retryPendingSteerStrip(session, activeBundle, logger, config)
    activeBundle = retryRes.ledgerBundle
    if (retryRes.cleared !== true || sessionState(session, false)?.steerStripPending) {
      return { ok: false, reason: 'steer-strip-pending-fail-closed', ledgerBundle: activeBundle }
    }
  }
  const info = inspectAgyUnindexedTurns(session, logInfo, activeBundle, epoch, { retryPending: false })
  if (info.steerStale === true) {
    if (!activeBundle || typeof activeBundle.stripPollutedFrontierSync !== 'function') {
      return { ok: false, reason: 'steer-strip-failed-fail-closed', stripFailed: true, ledgerBundle: activeBundle }
    }
    const stripRes = activeBundle.stripPollutedFrontierSync(
      info.steerRewindFrom,
      info.steerSpanTo,
      info.steerMs,
    )
    if (stripRes.ok !== true) {
      sessionState(session).steerStripPending = {
        from: info.steerRewindFrom,
        to: info.steerSpanTo,
        steerMs: info.steerMs,
        failedPaths: [...(stripRes.failedPaths || [])],
        clearStaleLedgerOnSuccess: false,
        needsCommitNowDisarm: false,
        latchedLedgerUpdatedAtMs: Number(activeBundle.ledgerUpdatedAtMs) || 0,
      }
      try {
        logger?.warn?.(
          `[stage38.2] ${label} pre-commit steer strip failed (fail-closed): ${(stripRes.failedPaths || []).join(', ')}`,
        )
      } catch {}
      return { ok: false, reason: 'steer-strip-failed-fail-closed', stripFailed: true, ledgerBundle: activeBundle }
    }
    const isShadow = config?.autoEngine === 'shadow' || activeBundle?._isShadow === true
    sessionState(session).steerStripPending = null
    if (isShadow) {
      const shadowHealedSpans = stripRangeFromSpanList(
        activeBundle.healedLedgerSpans || [],
        info.steerRewindFrom,
        info.steerSpanTo,
        {
          maxUpdatedAtMs: info.steerMs,
          fallbackUpdatedAtMs: Number(activeBundle.ledgerUpdatedAtMs) || 0,
        },
      ).spans
      const shadowMaxLedgerToTurn = shadowHealedSpans.reduce((mx, sp) => Math.max(mx, Number(sp?.toTurn) || 0), 0)
      const shadowRefreshedBundle = {
        ...activeBundle,
        healedLedgerSpans: shadowHealedSpans,
        maxLedgerToTurn: shadowMaxLedgerToTurn,
      }
      const refreshedInfo = inspectAgyUnindexedTurns(session, logInfo, shadowRefreshedBundle, epoch, { retryPending: false })
      if (refreshedInfo.steerStale === true) {
        const nextFrom = refreshedInfo.steerRewindFrom ?? info.steerRewindFrom
        const nextTo = refreshedInfo.steerSpanTo ?? info.steerSpanTo
        try {
          logger?.warn?.(
            `[stage38.2] ${label} shadow post-strip memory view still steerStale (fail-closed; no steerStripPending latch): ${nextFrom}..${nextTo}`,
          )
        } catch {}
        return {
          ok: false,
          reason: 'steer-strip-failed-fail-closed',
          stripFailed: true,
          ledgerBundle: shadowRefreshedBundle,
          unindexedInfo: refreshedInfo,
        }
      }
      return {
        ok: true,
        stripped: true,
        ledgerBundle: activeBundle,
        unindexedInfo: refreshedInfo,
        strippedRange: { from: info.steerRewindFrom, to: info.steerSpanTo, steerMs: info.steerMs },
      }
    }
    const refreshedBundle = typeof activeBundle._reloadSync === 'function'
      ? activeBundle._reloadSync()
      : loadAgyMainSpans(session, config || {}, resolveSessionConversationId(session))
    const refreshedInfo = inspectAgyUnindexedTurns(session, logInfo, refreshedBundle, epoch, { retryPending: false })
    if (refreshedInfo.steerStale === true) {
      const nextFrom = refreshedInfo.steerRewindFrom ?? info.steerRewindFrom
      const nextTo = refreshedInfo.steerSpanTo ?? info.steerSpanTo
      const nextSteerMs = refreshedInfo.steerMs ?? info.steerMs
      sessionState(session).steerStripPending = {
        from: nextFrom,
        to: nextTo,
        steerMs: nextSteerMs,
        failedPaths: [],
        clearStaleLedgerOnSuccess: false,
        needsCommitNowDisarm: false,
        latchedLedgerUpdatedAtMs: Number(refreshedBundle?.ledgerUpdatedAtMs) || 0,
      }
      try {
        logger?.warn?.(
          `[stage38.2] ${label} post-strip reload still steerStale (fail-closed): ${nextFrom}..${nextTo}`,
        )
      } catch {}
      return {
        ok: false,
        reason: 'steer-strip-failed-fail-closed',
        stripFailed: true,
        ledgerBundle: refreshedBundle,
        unindexedInfo: refreshedInfo,
      }
    }
    return {
      ok: true,
      stripped: true,
      ledgerBundle: refreshedBundle,
      unindexedInfo: refreshedInfo,
      strippedRange: { from: info.steerRewindFrom, to: info.steerSpanTo, steerMs: info.steerMs },
    }
  }
  return { ok: true, stripped: false, ledgerBundle: activeBundle, unindexedInfo: info }
}

export function isLiteralSlashCompactOpenTurn(session, logInfo = inspectSessionLog(session)) {
  if (!session || !logInfo || logInfo.openTurn === null || logInfo.unmatchedCompactionStart || logInfo.inFlightCalls.size > 0) {
    return false
  }
  const events = getAllEvents(session)
  const humanTexts = []
  for (const ev of events) {
    if (!ev) continue
    const evTurn = Number(ev.data?.turn ?? ev.turn) || logInfo.eventTurnMap.get(ev.seq) || 0
    if (evTurn !== logInfo.openTurn) continue
    if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'tool/result') {
      return false
    }
    if (ev.type === 'user/message' && !isNonHumanUserEvent(ev)) {
      const rawText = (ev.data?.content || ev.data?.message?.content || [])
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
      humanTexts.push({
        raw: rawText.trim(),
        clean: stripInjectedSystemBlocks(rawText).trim(),
      })
    }
  }
  if (humanTexts.length !== 1) return false
  return humanTexts[0].raw === '/compact' || humanTexts[0].clean === '/compact'
}

function formatHintContextTokensTag(tokens) {
  const n = Number(tokens)
  if (!Number.isFinite(n) || n <= 0) return '~?k'
  if (n < 1000) return `~${Math.max(0.1, Number((n / 1000).toFixed(1)))}k`
  return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
}

export function decideAgyCompactTailNote(params = {}, config = {}, ctx = undefined) {
  const {
    sessionObj,
    conversationId,
    upstreamTokens,
    justCompacted = false,
    compactedThisTurn = false,
    awaitingPostCompactUsage = false,
    isChildSession = false,
  } = params || {}
  if (!sessionObj || typeof sessionObj !== 'object') return { inject: false }
  if (isChildSession === true || isChildWorkerSession(sessionObj, ctx) || isRpSessionExempt(sessionObj)) {
    return { inject: false }
  }
  const logInfo = inspectSessionLog(sessionObj)
  if (isLiteralSlashCompactOpenTurn(sessionObj, logInfo)) {
    return { inject: false }
  }

  const st = sessionState(sessionObj)
  st.agyTailNoteState ??= {
    lastReminded8NBucket: 0,
    lastRemindedWatermarkTier: 0,
    lastCutHintTurn: 0,
    lastDeferredBreakTurn: 0,
    lastRemindedSteerMs: 0,
    lastCompactionEndSeq: -2,
  }
  const tnState = st.agyTailNoteState
  const epoch = epochRecord(sessionObj)
  const u = epoch.upstreamUsage ?? recoverUpstreamUsageIfNeeded(sessionObj, 0, logInfo)
  const compEndSeq = logInfo._lastCompactionEndSeq ?? -1

  if (compEndSeq >= 0 && tnState.lastCompactionEndSeq !== compEndSeq) {
    tnState.lastRemindedWatermarkTier = 0
    tnState.lastCutHintTurn = 0
    tnState.lastDeferredBreakTurn = 0
    tnState.lastRemindedSteerMs = 0
    tnState.lastCompactionEndSeq = compEndSeq
    st.pendingDeferredAutoCompact = false
  }

  const isPostCompactFresh = Boolean(
    justCompacted === true
    || compactedThisTurn === true
    || awaitingPostCompactUsage === true
    || (compEndSeq >= 0 && (!u || u.atSeq <= compEndSeq)),
  )
  if (isPostCompactFresh) {
    tnState.lastRemindedWatermarkTier = 0
    tnState.lastCutHintTurn = 0
    tnState.lastDeferredBreakTurn = 0
    tnState.lastRemindedSteerMs = 0
    st.pendingDeferredAutoCompact = false
  }

  const resolvedConvId = conversationId || resolveSessionConversationId(sessionObj)
  let ledgerBundle = loadAgyMainSpans(sessionObj, config, resolvedConvId)
  if (st.steerStripPending) {
    const retryRes = retryPendingSteerStrip(sessionObj, ledgerBundle, ctx?.logger?.('context-compact'), config)
    ledgerBundle = retryRes.ledgerBundle
  }
  const unindexedInfo = inspectAgyUnindexedTurns(sessionObj, logInfo, ledgerBundle, epoch, { retryPending: false })
  const currentTurn = (logInfo.openTurn !== null && logInfo.openTurn > 0)
    ? logInfo.openTurn
    : ((logInfo.lastTurn || 0) + 1)
  const unindexedThroughOpenTurn = unindexedInfo.unindexedClosedCountWithoutStaleDup
    + (currentTurn > 0 && !unindexedInfo.isCoveredByMain(currentTurn) ? 1 : 0)

  const dshEffectiveFloor = Math.max(
    Number(ledgerBundle.maxLedgerToTurn) || 0,
    Number(unindexedInfo.confirmedCompactedMaxTurn) || 0,
    Number(ledgerBundle.sealedFloor) || 0,
  )
  const autoFrom = (unindexedInfo.steerStale && unindexedInfo.steerRewindFrom > 0)
    ? Math.min(unindexedInfo.steerRewindFrom, currentTurn)
    : Math.min(currentTurn, Math.max(1, dshEffectiveFloor + 1))
  const autoTo = Math.max(autoFrom, currentTurn)
  const autoSpanCount = autoTo - autoFrom + 1
  const autoRangeLabel = autoFrom === autoTo ? `T${autoFrom}` : `T${autoFrom}..${autoTo}`
  const rangeHint = autoSpanCount >= 2
    ? `本次 turns:"auto" 将覆盖 ${autoRangeLabel} 共 ${autoSpanCount} 轮（含前序未索引纯对话轮，请逐段概括勿只写末轮）；`
    : `本次 turns:"auto" 将覆盖 ${autoRangeLabel}；`

  const autoCutTokens = configuredPositive(config, 'agyAutoCutTokens', DEFAULT_AGY_AUTO_CUT_TOKENS, true)
  const tierCliffTokens = configuredPositive(config, 'agyTierCliffTokens', DEFAULT_AGY_TIER_CLIFF_TOKENS, true)
  const rawTok = (typeof upstreamTokens === 'number' && Number.isFinite(upstreamTokens))
    ? upstreamTokens
    : (Number(u?.contextPromptTokens) || 0)
  const effTokens = isPostCompactFresh
    ? (rawTok > 0 && rawTok < autoCutTokens ? rawTok : 0)
    : Math.max(0, rawTok)
  const tokDisplay = formatHintContextTokensTag(effTokens)

  if (!isPostCompactFresh && tnState.lastRemindedWatermarkTier > 0 && effTokens > 0) {
    if (effTokens < 155_000 || effTokens < tnState.lastRemindedWatermarkTier - 25_000) {
      tnState.lastRemindedWatermarkTier = 0
      tnState.lastCutHintTurn = 0
      tnState.lastDeferredBreakTurn = 0
      st.pendingDeferredAutoCompact = false
    }
  }

  const curBucket = Math.floor(unindexedThroughOpenTurn / 8)
  tnState.lastReminded8NBucket = Math.min(tnState.lastReminded8NBucket, curBucket)

  if (!isPostCompactFresh && effTokens >= tierCliffTokens) {
    return { inject: false }
  }

  if (!isPostCompactFresh && effTokens >= autoCutTokens && effTokens < tierCliffTokens) {
    if (unindexedThroughOpenTurn >= 1 || unindexedInfo.ledgerStale) {
      let matchedTier = autoCutTokens
      for (const tier of AGY_CUT_REMINDER_TIERS) {
        if (effTokens >= tier) matchedTier = tier
      }
      const hasDeferredCut = Boolean(st.pendingDeferredAutoCompact)
        && unindexedInfo.unindexedClosedCountWithoutStaleDup === 0
        && currentTurn > tnState.lastCutHintTurn
        && (tnState.lastDeferredBreakTurn || 0) !== currentTurn - 1
      const baseTriggerCut = matchedTier > tnState.lastRemindedWatermarkTier
        || (tnState.lastCutHintTurn > 0 && currentTurn - tnState.lastCutHintTurn >= 2)
        || unindexedInfo.ledgerStale
      const shouldTriggerCut = baseTriggerCut || hasDeferredCut
      const usedDeferredBreak = !baseTriggerCut && hasDeferredCut
      if (shouldTriggerCut) {
        const cliffWarn = effTokens >= 200_000 ? '（已进入 2x 计费与 MRCR 断崖区）' : ''
        let staleHint = ''
        if (unindexedInfo.ledgerStaleReason === 'steer') {
          staleHint = `（写摘要后中途被用户 Steer 打断，turns:"auto" 将自动回卷覆写 ${autoRangeLabel}，请按最终走向完整重写）`
        } else if (unindexedInfo.ledgerStaleReason === 'steer+growth') {
          staleHint = `（上轮写摘要后仍有新增读取且中途被用户 Steer 打断，请顺带将上轮后半步关键结论并入本轮摘要并按最终走向覆写 ${autoRangeLabel}）`
        } else if (unindexedInfo.ledgerStaleReason === 'growth' || unindexedInfo.ledgerStale) {
          staleHint = '（上轮写摘要后仍有新增读取，请顺带将上轮后半步关键结论并入本轮摘要）'
        }
        const deferredNote = (usedDeferredBreak && !(tnState.lastDeferredBreakTurn > 0)) ? '（上轮切窗因后台派发延后，请补写本轮索引）' : ''
        const dispTurns = Math.max(1, unindexedThroughOpenTurn)
        const note = `[context-compact-hint mode=cut-180k unindexedTurns=${dispTurns} contextTokens=${tokDisplay}: ${rangeHint}已达 180k 切窗线${cliffWarn}${staleHint}${deferredNote}，请在本轮（若有多步工具则放最后一步；本模式显式豁免纯问答禁令，普通对话轮亦须调 1 次）调用 context_compact({ turns: "auto" }) 将截至当前本轮的 <thought> 推理与本轮即将输出的核心结论写入 origin:main，本轮结束后系统将自动无损切窗并保留最近 1 轮对话原文（近章工程上下文由 \`1B\` 热区完整保留，\`legacy\` 模式保留 8 轮），无需传 commit_now: true]`
        return {
          inject: true,
          mode: 'cut-180k',
          note,
          commit: () => {
            tnState.lastRemindedWatermarkTier = Math.max(tnState.lastRemindedWatermarkTier, matchedTier)
            tnState.lastCutHintTurn = currentTurn
            if (usedDeferredBreak) {
              tnState.lastDeferredBreakTurn = currentTurn
            } else if (baseTriggerCut) {
              tnState.lastDeferredBreakTurn = 0
            }
            if (curBucket > tnState.lastReminded8NBucket) {
              tnState.lastReminded8NBucket = curBucket
            }
          },
        }
      }
    }
    return { inject: false }
  }

  const steerNeedsRoutineReminder = Boolean(
    unindexedInfo.steerStale && unindexedInfo.steerMs > (tnState.lastRemindedSteerMs || 0),
  )
  if ((curBucket >= 1 && curBucket > tnState.lastReminded8NBucket) || steerNeedsRoutineReminder) {
    const dispRoutineTurns = Math.max(1, unindexedThroughOpenTurn)
    const steerClause = unindexedInfo.steerStale
      ? `（写摘要后中途被用户 Steer 打断，turns:"auto" 将自动回卷覆写 ${autoRangeLabel}，请按最终走向完整重写）`
      : ''
    const note = `[context-compact-hint mode=routine-8n unindexedTurns=${dispRoutineTurns} contextTokens=${tokDisplay}: ${rangeHint}${steerClause}请在本轮本就需调工具的最后一步顺手调用 context_compact({ turns: "auto" })，将截至当前本轮（含本轮活跃 thoughtSignature 原版 <thought> 关键证伪分支/根因锚点与本轮即将输出的核心结论）趁热写入 origin:main；仅限工具轮顺手搭车，纯问答轮请忽略严禁单调]`
    return {
      inject: true,
      mode: 'routine-8n',
      note,
      commit: () => {
        tnState.lastReminded8NBucket = Math.max(tnState.lastReminded8NBucket, curBucket)
        if (unindexedInfo.steerStale && unindexedInfo.steerMs > 0) {
          tnState.lastRemindedSteerMs = Math.max(tnState.lastRemindedSteerMs || 0, unindexedInfo.steerMs)
        }
      },
    }
  }

  return { inject: false }
}

async function runManualLosslessCompact(resolvedHost, native, origCompactNow, getManualErrCtor, agent, signal, sourceCommandId) {
  let committedOutcome = null
  const throwManual = (code, message, cause) => {
    const safeCode = VALID_MANUAL_COMPACT_CODES.has(code) ? code : 'commit'
    const ManualErr = getManualErrCtor()
    if (typeof ManualErr === 'function') {
      throw new ManualErr(safeCode, message, cause !== undefined ? { cause } : undefined)
    }
    if (safeCode === 'busy' && typeof origCompactNow === 'function') {
      return origCompactNow.call(
        native,
        { runMaintenance() { throw new Error(message) } },
        signal ?? new AbortController().signal,
      )
    }
    try {
      resolvedHost.logger?.warn?.(`manual /compact fallback (${safeCode}): ${message}`)
    } catch {}
    return committedOutcome
  }

  if (signal?.aborted) {
    return throwManual('cancelled', 'manual compaction was cancelled', signal.reason)
  }
  const session = agent?.session
  if (!session || isRpSessionExempt(session)) return null

  const sid = sessionIdOf(session)
  const isAgyPassthroughSession = resolveSessionProvider(session, { agent }) === 'antigravity'
    && resolvedHost.config?.passthroughSkipAutoCompact !== false
  const bridge = isAgyPassthroughSession ? getActiveAgyBgBridge() : null
  if (bridge?.getManualCompactBlockReason?.(sid) === 'busy') {
    return throwManual('busy', 'antigravity session has active turn or background work')
  }
  if (typeof agent?.runMaintenance !== 'function') {
    return throwManual('busy', 'manual compaction requires an agent with runMaintenance')
  }

  let enteredMaintenance = false
  let maintPromise
  try {
    maintPromise = agent.runMaintenance(async (agentSignal) => {
      enteredMaintenance = true
      const activeSignals = [agentSignal, signal, AbortSignal.timeout(120_000)]
        .filter((s) => s && typeof s === 'object' && 'aborted' in s)
      const opSignal = activeSignals.length > 0 ? AbortSignal.any(activeSignals) : AbortSignal.timeout(120_000)
      if (opSignal.aborted) {
        return throwManual('cancelled', 'manual compaction was cancelled', opSignal.reason)
      }

      const logInfo = inspectSessionLog(session)
      if (logInfo.openTurn !== null || logInfo.unmatchedCompactionStart || logInfo.inFlightCalls.size > 0) {
        return throwManual('busy', 'manual compaction requires an idle session with no open turn')
      }

      const tokenMeter = resolvedHost.tokenMeter
      if (!tokenMeter || typeof tokenMeter.measure !== 'function') {
        return throwManual('commit', 'tokenMeter is unavailable for manual compaction')
      }
      const measurement = tokenMeter.measure(session)
      const priced = new Map((measurement.nodes || []).map((n) => [n.seq, nodeTokens(n)]))
      const uncompactedTurnTokens = collectUncompactedClosedTurnTokens(session, logInfo, priced)
      const uncompactedClosed = [...uncompactedTurnTokens.keys()].sort((a, b) => a - b)
      const hasPendingAgySync = Boolean(
        isAgyPassthroughSession
        && bridge?.hasPendingDeferredCompaction?.(sid, deriveSurfaceMessagesForBgCompact(session)),
      )
      if (uncompactedClosed.length === 0 && !hasPendingAgySync) {
        return null
      }

      let allShadowedSeqs = []
      let totalShadowedTokens = 0
      let lastSummaryEventSeq
      let lastEndEventSeq
      let ledgerBundle = isAgyPassthroughSession
        ? loadAgyMainSpans(session, resolvedHost.config, resolveSessionConversationId(session, { agent }))
        : null

      let manualCleanRes = null
      if (isAgyPassthroughSession && !isChildWorkerSession(session, resolvedHost.ctx ?? resolvedHost) && ledgerBundle) {
        manualCleanRes = ensureSteerFrontierCleanBeforeCommit(
          session,
          logInfo,
          ledgerBundle,
          epochRecord(session),
          resolvedHost.config,
          resolvedHost.logger,
          'manual /compact',
        )
        ledgerBundle = manualCleanRes.ledgerBundle
        if (!manualCleanRes.ok) {
          return throwManual('commit', 'compaction blocked because polluted steer frontier strip failed (fail-closed)')
        }
      }

      if (uncompactedClosed.length > 0) {
        const lastClosedTurnBeforeCompact = uncompactedClosed.at(-1) || latestClosedTurn(logInfo)
        const epoch = epochRecord(session)
        const u = isAgyPassthroughSession
          ? (epoch.upstreamUsage ?? recoverUpstreamUsageIfNeeded(session, measurement.totalTokens, logInfo))
          : null
        const upstreamShadowed = isAgyPassthroughSession && u?.contextPromptTokens > 0
          ? Math.max(1, Math.round(u.contextPromptTokens - (epoch.agyBaselineTokens || DEFAULT_AGY_BASELINE_TOKENS)))
          : 0
        const effectiveManualSpans = (
          resolvedHost.config?.autoEngine === 'shadow'
          && manualCleanRes?.stripped
          && manualCleanRes?.strippedRange
        )
          ? stripRangeFromSpanList(
              ledgerBundle?.healedLedgerSpans || [],
              manualCleanRes.strippedRange.from,
              manualCleanRes.strippedRange.to,
              {
                maxUpdatedAtMs: manualCleanRes.strippedRange.steerMs,
                fallbackUpdatedAtMs: Number(ledgerBundle?.ledgerUpdatedAtMs) || 0,
              },
            ).spans
          : (ledgerBundle?.healedLedgerSpans || [])
        const segRes = commitSegmentedAgySpans(session, tokenMeter, {
          compClosed: uncompactedClosed,
          healedLedgerSpans: effectiveManualSpans,
          uncompactedTurnTokens,
          upstreamShadowedTokens: upstreamShadowed,
          autoDigestMode: resolvedHost.config?.autoDigestMode || (isAgyPassthroughSession ? 'sealed' : 'auto'),
          sourceCommandId,
          config: resolvedHost.config,
        })
        allShadowedSeqs = segRes.allShadowedSeqs
        totalShadowedTokens = segRes.totalShadowedTokens
        lastSummaryEventSeq = segRes.lastSummaryEventSeq
        lastEndEventSeq = segRes.lastEndEventSeq
        committedOutcome = {
          shadowedSeqs: allShadowedSeqs,
          shadowedTokenCount: totalShadowedTokens,
          ...(Number.isSafeInteger(lastSummaryEventSeq) && lastSummaryEventSeq >= 0
            ? { summarySeq: lastSummaryEventSeq }
            : {}),
        }

        if (typeof resolvedHost.sessions?.flush === 'function') {
          try {
            await resolvedHost.sessions.flush(session)
          } catch (flushErr) {
            return throwManual('persistence', 'compacted session could not be flushed to disk', flushErr)
          }
        }

        if (isAgyPassthroughSession) {
          epoch.pendingDshCompactedTurn = Math.max(epoch.pendingDshCompactedTurn || 0, segRes.lastCommittedToTurn)
          epoch.pendingAgyUpstreamTurn = Math.max(epoch.pendingAgyUpstreamTurn || 0, lastClosedTurnBeforeCompact)
          epoch.pendingAgyCompactedTurn = epoch.pendingAgyUpstreamTurn
          epoch.lastTurnPostCompactGrowth = null
          const st = sessionState(session, false)
          if (st) st.staleLedger = null
        }
        if (typeof lastEndEventSeq === 'number' && lastEndEventSeq >= 0) {
          epoch._v383HydratedCompSeq = lastEndEventSeq
        }
        ledgerBundle?.disarmCommitNowSync?.()
        resolvedHost.clearSessionBgCompactTimers?.(session)
      } else {
        const events = getAllEvents(session)
        for (let i = events.length - 1; i >= 0; i--) {
          const ev = events[i]
          if (ev?.type === 'compaction/summary') {
            lastSummaryEventSeq = ev.seq
            allShadowedSeqs = Array.isArray(ev.data?.shadowedSeqs) ? [...ev.data.shadowedSeqs] : []
            totalShadowedTokens = Number(ev.data?.shadowedTokenCount) || 0
            break
          }
        }
        committedOutcome = {
          shadowedSeqs: allShadowedSeqs,
          shadowedTokenCount: totalShadowedTokens,
          ...(Number.isSafeInteger(lastSummaryEventSeq) && lastSummaryEventSeq >= 0
            ? { summarySeq: lastSummaryEventSeq }
            : {}),
        }
      }

      if (!isAgyPassthroughSession) {
        if (uncompactedClosed.length > 0) {
          const stNonAgy = sessionState(session, false)
          if (stNonAgy) stNonAgy.pendingDeferredAutoCompact = false
        }
        return committedOutcome
      }

      if (typeof bridge?.runManualSlashPreCompact === 'function') {
        try {
          const preRes = await bridge.runManualSlashPreCompact({
            sessionId: sid,
            sessionObj: session,
            messages: deriveSurfaceMessagesForBgCompact(session),
            signal: opSignal,
          })
          if (signal?.aborted || agentSignal?.aborted || preRes?.status === 'ABORTED') {
            return throwManual('cancelled', 'manual compaction was cancelled', opSignal.reason)
          }
          if (preRes?.status === 'BUSY' && uncompactedClosed.length === 0) {
            return throwManual('busy', 'antigravity session is busy')
          }
          if (preRes?.status === 'COMPACTED') {
            const stDone = sessionState(session, false)
            if (stDone) stDone.pendingDeferredAutoCompact = false
          }
        } catch (bridgeErr) {
          if (signal?.aborted || agentSignal?.aborted) {
            return throwManual('cancelled', 'manual compaction was cancelled', bridgeErr)
          }
          try {
            resolvedHost.logger?.warn?.(`manual /compact upstream sync deferred to next turn: ${bridgeErr?.message || bridgeErr}`)
          } catch {}
        }
      } else if (uncompactedClosed.length > 0) {
        const stNoBridge = sessionState(session, false)
        if (stNoBridge) stNoBridge.pendingDeferredAutoCompact = false
      }

      return committedOutcome
    })
  } catch (syncBusyErr) {
    return throwManual('busy', 'manual compaction requires an idle agent with no waking queued work', syncBusyErr)
  }

  try {
    return await maintPromise
  } catch (err) {
    if (!enteredMaintenance && err?.name !== 'ManualCompactionError') {
      return throwManual('busy', 'manual compaction requires an idle agent with no waking queued work', err)
    }
    throw err
  }
}

const CORDIS_ORIGINAL_SYM = Symbol.for('cordis.original')

function unwrapCordisTarget(obj) {
  let cur = obj
  const seen = new Set()
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur)
    let next
    try {
      next = cur[CORDIS_ORIGINAL_SYM]
    } catch {
      break
    }
    if (!next || typeof next !== 'object' || next === cur) break
    cur = next
  }
  return cur
}

function isDirectCompactionCandidate(obj) {
  if (!obj || typeof obj !== 'object') return false
  try {
    return typeof obj.compactNow === 'function' || typeof obj.compactIfNeeded === 'function'
  } catch {
    return false
  }
}

function resolveTakeoverHostDeps(ctx, hostDeps) {
  return {
    ctx: hostDeps?.ctx ?? ctx,
    sessions: hostDeps ? hostDeps.sessions : safeReadHostProp(ctx, 'sessions'),
    tokenMeter: hostDeps ? hostDeps.tokenMeter : safeReadHostProp(ctx, 'tokenMeter'),
    config: hostDeps?.config ?? resolveCompactRuntimeConfig({}),
    logger: hostDeps?.logger ?? (() => { try { return safeReadHostProp(ctx, 'logger')?.('context-compact') } catch { return null } })(),
    clearSessionBgCompactTimers: hostDeps?.clearSessionBgCompactTimers ?? (() => {}),
  }
}

/**
 * Take over one concrete compaction service instance (host-plane or preset-isolated).
 * Unwraps Cordis traceable proxies so own-property mutations, deduplication keys,
 * and prototype-safe dispose() all target the real underlying instance.
 */
function takeoverCompactionInstance(rawNative, resolvedHost) {
  const native = unwrapCordisTarget(rawNative)
  if (!native || typeof native !== 'object') return null

  const hadOwnAuto = Object.prototype.hasOwnProperty.call(native, 'auto')
  const ownAutoDesc = hadOwnAuto ? Object.getOwnPropertyDescriptor(native, 'auto') : undefined
  const hadOwnIfNeeded = Object.prototype.hasOwnProperty.call(native, 'compactIfNeeded')
  const ownIfNeededDesc = hadOwnIfNeeded ? Object.getOwnPropertyDescriptor(native, 'compactIfNeeded') : undefined
  const hadOwnCompactNow = Object.prototype.hasOwnProperty.call(native, 'compactNow')
  const ownCompactNowDesc = hadOwnCompactNow ? Object.getOwnPropertyDescriptor(native, 'compactNow') : undefined

  const origCompactIfNeeded = typeof native.compactIfNeeded === 'function' ? native.compactIfNeeded : null
  const origCompactNow = typeof native.compactNow === 'function' ? native.compactNow : null

  let HostManualCompactionError = null
  const captureErr = (e) => {
    if (e?.name === 'ManualCompactionError' && typeof e.constructor === 'function') {
      HostManualCompactionError = e.constructor
    }
  }
  if (origCompactNow) {
    try {
      const probeRet = origCompactNow.call(
        native,
        { runMaintenance() { throw new Error('ctor-probe') } },
        new AbortController().signal,
      )
      if (probeRet && typeof probeRet.then === 'function') {
        void probeRet.then(() => {}, captureErr)
      }
    } catch (probeErr) {
      captureErr(probeErr)
    }
  }

  let mutatedAny = false
  if (native.auto === true) {
    try {
      native.auto = false
      mutatedAny = true
    } catch {}
  }
  if (origCompactIfNeeded || native.config?.auto === true) {
    try {
      native.compactIfNeeded = async () => null
      mutatedAny = true
    } catch {}
  }
  if (origCompactNow || resolvedHost?.tokenMeter) {
    try {
      native.compactNow = (agent, signal, sourceCommandId) =>
        runManualLosslessCompact(resolvedHost, native, origCompactNow, () => HostManualCompactionError, agent, signal, sourceCommandId)
      mutatedAny = true
    } catch {}
  }
  if (!mutatedAny) return null

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const restoreKey = (key, hadOwn, desc) => {
      try {
        if (hadOwn && desc) {
          Object.defineProperty(native, key, desc)
        } else {
          delete native[key]
        }
      } catch {}
    }
    restoreKey('auto', hadOwnAuto, ownAutoDesc)
    restoreKey('compactIfNeeded', hadOwnIfNeeded, ownIfNeededDesc)
    restoreKey('compactNow', hadOwnCompactNow, ownCompactNowDesc)
  }
}

/**
 * Coordinate with DSH's native compaction (`auto`, `compactIfNeeded`, and `/compact` `compactNow`)
 * using outer `hostDeps` closure so `scoped` never crosses Cordis fiber boundaries (§2.2).
 */
export function takeoverNativeCompaction(ctx, enabled = true, hostDeps = undefined) {
  if (enabled === false) return () => {}
  let native
  try {
    native = readNativeCompaction(ctx)
  } catch {
    native = undefined
  }
  if ((!native || typeof native !== 'object') && isDirectCompactionCandidate(ctx)) {
    native = ctx
  }
  if (!native || typeof native !== 'object') return () => {}
  const resolvedHost = resolveTakeoverHostDeps(ctx, hostDeps)
  return takeoverCompactionInstance(native, resolvedHost) ?? (() => {})
}

export const DEFAULT_PASSTHROUGH_PROVIDERS = Object.freeze(['antigravity', 'cursor'])

const LIVE_PROVIDER_KEY = Symbol.for('@dsh-external/dsh-context-compact.live-provider')
const liveProviderBySession = (globalThis[LIVE_PROVIDER_KEY] instanceof WeakMap)
  ? globalThis[LIVE_PROVIDER_KEY]
  : (globalThis[LIVE_PROVIDER_KEY] = new WeakMap())

function normalizeProviderName(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function extractEventProvider(ev) {
  if (!ev || typeof ev !== 'object') return ''
  if (ev.type === 'request/context') {
    return normalizeProviderName(ev.data?.provider)
  }
  if (ev.type === 'request/header') {
    return normalizeProviderName(
      ev.data?.header?.config?.provider
      ?? ev.data?.config?.provider
      ?? ev.data?.provider
    )
  }
  return ''
}

function latestLoggedProvider(session) {
  const events = getAllEvents(session)
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    const provider = extractEventProvider(ev)
    if (provider) {
      const seq = Number.isSafeInteger(ev.seq) ? ev.seq : i
      return { provider, seq, index: i, type: ev.type }
    }
  }
  return null
}

/** Record the live selected provider from prompt assembly or request routing before request/header is logged. */
export function noteLiveSessionProvider(session, provider) {
  if (!session || typeof session !== 'object') return ''
  const norm = normalizeProviderName(provider)
  if (!norm) return ''
  const events = getAllEvents(session)
  const lastEv = events.at(-1)
  const maxSeq = Number.isSafeInteger(lastEv?.seq) ? lastEv.seq : events.length - 1
  liveProviderBySession.set(session, { provider: norm, maxSeq, len: events.length })
  return norm
}

/**
 * Resolve the active provider id for a session.
 * Dynamic per-turn inputs (explicit extra, prompt assembly variables, live model selection)
 * take precedence over historical request/context and request/header events so mid-session
 * provider switches take effect on the very first turn.
 */
export function resolveSessionProvider(session, extra = {}) {
  const direct = normalizeProviderName(
    extra?.provider
    ?? extra?.variables?.provider
    ?? extra?.modelSelection?.provider
    ?? extra?.request?.provider
    ?? extra?.agent?.model?.current?.()?.provider
  )
  if (direct) return direct

  if (session && typeof session === 'object') {
    const live = liveProviderBySession.get(session)
    const logged = latestLoggedProvider(session)
    if (live?.provider && (!logged || (logged.seq <= live.maxSeq && logged.index < live.len))) {
      return live.provider
    }
    if (logged?.provider) return logged.provider

    try {
      const rc = typeof session.requestContext === 'function' ? session.requestContext() : null
      const fromRc = normalizeProviderName(rc?.provider)
      if (fromRc) return fromRc
    } catch {}
    try {
      const rh = typeof session.requestHeader === 'function' ? session.requestHeader() : null
      const fromRh = normalizeProviderName(rh?.config?.provider ?? rh?.header?.config?.provider ?? rh?.provider)
      if (fromRh) return fromRh
    } catch {}
    const fromHeader = normalizeProviderName(
      session.header?.config?.provider
      ?? session.header?.provider
      ?? session.meta?.provider
    )
    if (fromHeader) return fromHeader
  }

  return normalizeProviderName(extra?.agent?.options?.provider)
}

/**
 * Stateful CLI passthrough providers (antigravity, cursor) maintain their own upstream session
 * and do not mount DSH's context_compact tool; automatic compaction and watermark hints must
 * skip them unless explicitly disabled via `passthroughSkipAutoCompact: false`.
 */
export function isPassthroughAutoCompactSkipped(session, config = {}, extra = {}) {
  if (config?.passthroughSkipAutoCompact === false) return false
  const provider = resolveSessionProvider(session, extra)
  if (!provider) return false
  const list = Array.isArray(config?.passthroughProviders)
    ? config.passthroughProviders
    : DEFAULT_PASSTHROUGH_PROVIDERS
  for (const item of list) {
    if (normalizeProviderName(item) === provider) return true
  }
  return false
}

export function isAgyAutoCompactEnabled(session, config = {}, extra = {}) {
  return config?.agyAutoCompact === true
    && config?.passthroughSkipAutoCompact !== true
    && resolveSessionProvider(session, extra) === 'antigravity'
}

function readCompactFileConfig() {
  try {
    const raw = JSON.parse(readFileSync(join(resolveDshHome(), 'context-compact', 'config.json'), 'utf8'))
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  } catch { return {} }
}

/** Explicit false/true wins. Outside node:test, missing flags default on so the live session runs v5. */
export function resolveCompactRuntimeConfig(raw = {}) {
  const explicit = raw && typeof raw === 'object' ? raw : {}
  const underTest = Boolean(process.env.NODE_TEST_CONTEXT)
  const file = underTest ? {} : readCompactFileConfig()
  const pick = (key) => {
    if (Object.prototype.hasOwnProperty.call(explicit, key)) return explicit[key]
    if (Object.prototype.hasOwnProperty.call(file, key)) return file[key]
    return underTest ? undefined : true
  }
  return { ...file, ...explicit, autoEngine: pick('autoEngine'), autoCoalesce: pick('autoCoalesce'), recallBudget: pick('recallBudget'), topicIndexing: pick('topicIndexing'), recallRollingDigest: pick('recallRollingDigest'), archiveRetrieval: pick('archiveRetrieval'), agyAutoCompact: pick('agyAutoCompact') }
}

const ORPHAN_METER_PATCH = Symbol.for('dsh.token-meter.orphan-assistant-tolerance')
const ORIG_FOLD = Symbol.for('dsh.tokenMeter.origFoldEvent')

/** Live process keeps the token-meter class it already loaded. Patch that prototype so an orphan assistant/message (seq 64635) no longer wedges measure(). */
export function installOrphanAssistantTolerance(tokenMeter) {
  const proto = tokenMeter ? Object.getPrototypeOf(tokenMeter) : null
  if (!proto || proto === Object.prototype || typeof proto._foldEvent !== 'function' || proto[ORIG_FOLD] || proto._foldEvent[ORPHAN_METER_PATCH]) return false
  const fold = proto._foldEvent
  proto[ORIG_FOLD] = fold
  function tolerantFold(session, state, event) {
    if (event?.type !== 'assistant/message') return fold.call(this, session, state, event)
    const stepStart = state.stepStart
    const turn = event.data?.turn
    const step = event.data?.step
    const matched = stepStart != null && stepStart.turn === turn && stepStart.step === step
    if (matched) return fold.call(this, session, state, event)
    try {
      return fold.call(this, session, state, event)
    } catch (err) {
      if (!/assistant\/message at seq \d+ has no matching step\/start event/.test(String(err?.message || err))) throw err
      const anchor = state.anchor
      const prevStep = state.stepStart
      state.stepStart = { turn, step, surfaceTokens: state.surfaceTokens }
      try {
        return fold.call(this, session, state, event)
      } finally {
        state.stepStart = prevStep
        state.anchor = anchor
      }
    }
  }
  tolerantFold[ORPHAN_METER_PATCH] = true
  proto._foldEvent = tolerantFold
  return true
}

/**
 * Repair queues left by legacy log.push without touching live events.
 * JSONL requires a contiguous prefix beginning at the durable cursor.
 */
export async function healLiveSessionPersistenceQueues(ctx) {
  let coordinator
  try {
    coordinator = ctx?.sessionPersistence?.coordinator
  } catch {
    return []
  }
  if (!coordinator || typeof ctx?.sessions?.flush !== 'function') return []
  const sessions = new Map()
  for (const session of ctx.sessions?.list?.() || []) {
    const id = session?.id ?? session?.header?.id
    if (id != null) sessions.set(String(id), session)
  }
  const reports = []
  for (const [id, state] of coordinator.states || []) {
    const session = sessions.get(String(id)) ?? ctx.sessions?.get?.(id)
    const live = coordinator.live?.get?.(session)
    const cursor = state?.cursor
    const pending = live?.writes?.pending
    if (!session || !cursor || !Array.isArray(session.log) || !Array.isArray(pending)) continue
    const report = { sessionId: String(id), repaired: 0, flushed: false, error: null }
    reports.push(report)
    try {
      const queued = new Set(pending.map((event) => event?.seq).filter(Number.isSafeInteger))
      const missing = []
      for (let seq = cursor.lastDurableSeq; seq <= cursor.lastSeq; seq++) {
        const event = session.log[seq]
        if (!event || event.seq !== seq) throw new Error(`missing live event seq=${seq}`)
        if (!queued.has(seq)) missing.push({ ...structuredClone(event), ignorable: true })
      }
      if (missing.length) {
        pending.push(...missing)
        pending.sort((a, b) => a.seq - b.seq)
        report.repaired = missing.length
      }
      if (report.repaired > 0) {
        await ctx.sessions.flush(session)
        report.flushed = true
      }
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err)
      try { ctx.logger?.('context-compact')?.warn?.(`persistence queue heal failed ${id}: ${report.error}`) } catch {}
    }
  }
  return reports
}

export function apply(ctx, rawConfig = {}) {
  try { installOrphanAssistantTolerance(ctx?.tokenMeter) } catch {}
  void healLiveSessionPersistenceQueues(ctx).catch(() => {})
  try { armTokenMeterDrain(ctx) } catch {}
  const config = resolveCompactRuntimeConfig(rawConfig)
  const stagedBySession = stagedBySessionRegistry
  const sidecarManager = new SidecarLlmManager({ ...config, compactConfigDir: resolveCompactConfigDir(config) })
  const registerSidecarSession = (session) => {
    if (!session || sidecarSessions.has(session) || isRpSessionExempt(session)) return
    const pending = []
    sidecarSessions.set(session, { enqueue: (sessionId, candidates) => {
      if (isRpSessionExempt(session)) return
      pending.push(...candidates)
      queueMicrotask(() => {
        if (isRpSessionExempt(session)) { pending.length = 0; return }
        sidecarManager.enqueue(sessionId, pending.splice(0))
        setImmediate(() => sidecarManager.pump())?.unref?.()
      })
    } })
  }
  for (const session of ctx.sessions?.list?.() || []) registerSidecarSession(session)
  if (typeof ctx.sessions?.prepare === 'function' && !ctx.sessions.prepare.__compactSidecarWrapped) {
    const prepare = ctx.sessions.prepare.bind(ctx.sessions)
    const wrapped = (...args) => { const session = prepare(...args); registerSidecarSession(session); return session }
    wrapped.__compactSidecarWrapped = true
    ctx.sessions.prepare = wrapped
  }
  ctx.on('session/create', registerSidecarSession)
  ctx.on('session/ready', registerSidecarSession)
  ctx.on('session/destroy', (session) => sidecarSessions.delete(session))
  ctx.on('agent/turn-stopping', (payload) => { if (!isRpSessionExempt(payload?.agent?.session)) sidecarManager.pump() })
  ctx.on('agent/pre-step', (payload, next) => { if (!isRpSessionExempt(payload?.agent?.session)) sidecarManager.pump(); return next?.() })
  ctx.on('dispose', () => { sidecarManager.pending.length = 0 })

  let pluginDisposed = false
  const activeBgTimers = new Set()
  const postTurnTimersBySession = new WeakMap()
  const idleTimersBySession = new WeakMap()
  const drainTimersBySession = new WeakMap()
  const knownSessionsBySid = new Map()
  let subscribedBgBridge = null
  let unsubBgDrain = null

  function rememberKnownSession(session) {
    if (!session || typeof session !== 'object') return
    const sid = sessionIdOf(session)
    if (!sid) return
    knownSessionsBySid.set(sid, session)
    const bare = sid.replace(/^session-/, '')
    if (bare) knownSessionsBySid.set(bare, session)
  }

  function forgetKnownSession(session) {
    if (!session || typeof session !== 'object') return
    const sid = sessionIdOf(session)
    if (sid) {
      if (knownSessionsBySid.get(sid) === session) knownSessionsBySid.delete(sid)
      const bare = sid.replace(/^session-/, '')
      if (bare && knownSessionsBySid.get(bare) === session) knownSessionsBySid.delete(bare)
    }
  }

  function resolveSessionBySid(rawSid) {
    const sid = String(rawSid ?? '').trim()
    if (!sid) return null
    const direct = ctx.sessions?.get?.(sid)
    if (direct) return direct
    const bare = sid.replace(/^session-/, '')
    if (bare) {
      const withPrefix = ctx.sessions?.get?.(`session-${bare}`) ?? ctx.sessions?.get?.(bare)
      if (withPrefix) return withPrefix
    }
    for (const s of ctx.sessions?.list?.() || []) {
      const sId = sessionIdOf(s)
      if (sId === sid || (bare && sId.replace(/^session-/, '') === bare)) return s
    }
    return knownSessionsBySid.get(sid) || (bare ? knownSessionsBySid.get(bare) : null) || null
  }

  function clearSessionBgCompactTimers(session) {
    if (!session || typeof session !== 'object') return
    const t0 = postTurnTimersBySession.get(session)
    if (t0 !== undefined) {
      clearTimeout(t0)
      activeBgTimers.delete(t0)
      postTurnTimersBySession.delete(session)
    }
    const tIdle = idleTimersBySession.get(session)
    if (tIdle !== undefined) {
      clearTimeout(tIdle)
      activeBgTimers.delete(tIdle)
      idleTimersBySession.delete(session)
    }
    const tDrain = drainTimersBySession.get(session)
    if (tDrain !== undefined) {
      clearTimeout(tDrain)
      activeBgTimers.delete(tDrain)
      drainTimersBySession.delete(session)
    }
  }

  const disposeBgTimers = () => {
    pluginDisposed = true
    for (const t of activeBgTimers) clearTimeout(t)
    activeBgTimers.clear()
    if (typeof unsubBgDrain === 'function') {
      try { unsubBgDrain() } catch {}
    }
    unsubBgDrain = null
    subscribedBgBridge = null
    knownSessionsBySid.clear()
  }
  const clearBgTimersForDisposed = (arg) => {
    const sess = (arg && typeof arg === 'object' && 'surface' in arg)
      ? arg
      : (arg?.session || (typeof arg === 'string' ? resolveSessionBySid(arg) : null))
    if (sess) {
      clearSessionBgCompactTimers(sess)
      forgetKnownSession(sess)
    }
  }
  ctx.on('dispose', disposeBgTimers)
  ctx.effect(() => disposeBgTimers, '@dsh-external/dsh-context-compact: bg-compact-timers')
  ctx.on('session/destroy', clearBgTimersForDisposed)
  ctx.on('session/disposed', clearBgTimersForDisposed)

  const resolveEffectiveEmergencyOnly = () => (
    typeof config?.agyBeforeRequestEmergencyOnly === 'boolean'
      ? config.agyBeforeRequestEmergencyOnly
      : Boolean(getActiveAgyBgBridge())
  )
  const overflowRetries = new WeakMap()
  const overflowStepKeys = new WeakMap()
  const overflowSessionAgents = new WeakMap()
  const recallInFlight = new WeakMap()
  const pinnedRecallGroups = new WeakMap()
  function recallInFlightForRegistry(session) {
    let set = recallInFlight.get(session)
    if (!set) { set = new Set() ; recallInFlight.set(session, set) }
    return set
  }
  const recallInFlightFor = recallInFlightForRegistry
  const hostDeps = {
    ctx,
    sessions: ctx?.sessions,
    tokenMeter: ctx?.tokenMeter,
    config,
    logger: ctx?.logger?.('context-compact'),
    clearSessionBgCompactTimers,
  }
  const takeoverEnabled = config.takeoverNativeCompaction !== false
  const presetCompactionRestorers = new Map() // unwrapped native instance -> restoreFn

  const takeoverIsolatedCompaction = (rawNative) => {
    if (pluginDisposed || !takeoverEnabled) return null
    const native = unwrapCordisTarget(rawNative)
    if (!native || typeof native !== 'object') return null
    if (presetCompactionRestorers.has(native)) return null
    const restore = takeoverCompactionInstance(native, hostDeps)
    if (!restore) return null
    const wrappedRestore = () => {
      if (presetCompactionRestorers.get(native) === wrappedRestore) {
        presetCompactionRestorers.delete(native)
      }
      restore()
    }
    presetCompactionRestorers.set(native, wrappedRestore)
    return wrappedRestore
  }

  const resolveAgentById = (sidOrPayload) => {
    if (!sidOrPayload) return null
    if (typeof sidOrPayload === 'object') {
      if (sidOrPayload.agent && typeof sidOrPayload.agent === 'object') return sidOrPayload.agent
      if (sidOrPayload.session && typeof sidOrPayload.runMaintenance === 'function') return sidOrPayload
      const nestedId = sidOrPayload.agentId ?? sidOrPayload.sessionId ?? sidOrPayload.id
      if (nestedId) return resolveAgentById(nestedId)
      return null
    }
    const sid = String(sidOrPayload).trim()
    if (!sid) return null
    const agentsSvc = safeReadHostProp(ctx, 'agents')
    if (agentsSvc && typeof agentsSvc.get === 'function') {
      try {
        const direct = agentsSvc.get(sid)
        if (direct) return direct
      } catch {}
    }
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      try {
        for (const a of agentsSvc.list() || []) {
          if (a && (a.id === sid || sessionIdOf(a.session) === sid)) return a
        }
      } catch {}
    }
    return null
  }

  const syncPresetCompactionTakeover = (agent = null) => {
    if (pluginDisposed || !takeoverEnabled) return 0
    let taken = 0
    if (agent && typeof agent === 'object') {
      try {
        const agentPresetsSvc = safeReadHostProp(ctx, 'agentPresets')
        if (typeof agentPresetsSvc?.serviceFor === 'function') {
          const isolated = agentPresetsSvc.serviceFor(agent, 'compaction')
          if (isolated && takeoverIsolatedCompaction(isolated)) taken += 1
        }
      } catch {}
    }
    try {
      const store = ctx?.reflect?.store ?? ctx?.root?.reflect?.store
      if (store && typeof store === 'object') {
        for (const sym of Object.getOwnPropertySymbols(store)) {
          let impl
          try { impl = store[sym] } catch { continue }
          if (impl && impl.name === 'compaction' && impl.value && typeof impl.value === 'object') {
            if (takeoverIsolatedCompaction(impl.value)) taken += 1
          }
        }
      }
    } catch {}
    return taken
  }

  const restoreNativeCompaction = () => {
    for (const restore of [...presetCompactionRestorers.values()]) {
      try { restore() } catch {}
    }
    presetCompactionRestorers.clear()
  }

  if (takeoverEnabled) {
    try {
      takeoverIsolatedCompaction(readNativeCompaction(ctx))
    } catch {}
    try {
      const existingAgents = safeReadHostProp(ctx, 'agents')?.list?.() || []
      for (const existingAgent of existingAgents) {
        syncPresetCompactionTakeover(existingAgent)
      }
      syncPresetCompactionTakeover(null)
    } catch {}
  }
  // Cordis optional dependency: this child stays pending until `compaction` exists,
  // and only then is `ctx.compaction` legal. Skip it when this context already
  // resolved the service, so dispose restores `auto` exactly once.
  try {
    if (takeoverEnabled && readNativeCompaction(ctx) == null && typeof ctx.inject === 'function') {
      ctx.inject(['compaction'], (scoped) => {
        let restore = null
        try { restore = takeoverIsolatedCompaction(readNativeCompaction(scoped)) } catch { restore = null }
        if (typeof restore === 'function') {
          try { scoped.on('dispose', restore) } catch {}
        }
      })
    }
  } catch {}
  if (takeoverEnabled) {
    try {
      ctx.on('agent/created', (payload) => {
        try { syncPresetCompactionTakeover(payload?.agent ?? payload) } catch {}
      })
    } catch {}
    try {
      ctx.on('agent-preset/selected', (sidOrPayload) => {
        try { syncPresetCompactionTakeover(resolveAgentById(sidOrPayload)) } catch {}
      })
    } catch {}
  }
  ctx.on('dispose', restoreNativeCompaction)
  try {
    const unsafe = auditNativeCompactionPresets()
    if (unsafe.length) ctx.logger?.('context-compact')?.warn?.(`native compaction still enabled in user preset(s): ${unsafe.join(', ')}`)
  } catch {}

  function getStagedQueue(session) {
    let q = stagedBySession.get(session)
    if (!q) {
      q = { spans: [], results: new Map(), dropped: [] }
      stagedBySession.set(session, q)
    }
    return q
  }

  function recordDroppedItem(q, entry) {
    q.dropped.push(entry)
    if (q.dropped.length > 50) q.dropped.shift()
    try {
      ctx.logger?.('context-compact')?.warn?.(
        `dropped staged ${entry.kind} ${entry.target} after ${entry.retries} retries: ${entry.error}`
      )
    } catch {}
  }

  function flushStagedCompactions(
    session,
    activeCallId,
    minSavingsTokens = DEFAULT_MIN_SAVINGS_TOKENS,
    maxRetries = DEFAULT_MAX_FLUSH_RETRIES,
    boundary = false
  ) {
    const st = sessionState(session)
    if (st.flushRunning) return { deferred: true, committedSpans: [], committedResults: [], skippedSpans: [], alreadyCompactedSpans: [], skippedResults: [], retried: [], dropped: [], errors: [] }
    // A new turn can start synchronously before the previous turn's microtask.
    // Isolate its staged work from the old closing boundary instead of flushing it early.
    const closingTurn = st.closingTurn
    if (boundary && closingTurn !== undefined && inspectSessionLog(session).openTurn !== null && inspectSessionLog(session).openTurn !== closingTurn) {
      const current = sessionState(session)
      const hasNewerWork = current.spans.some((sp) => (sp.stagedLogSeq ?? 0) > st.stagedLogSeq) || [...current.results.values()].some((res) => (res.stagedLogSeq ?? 0) > st.stagedLogSeq)
      if (!hasNewerWork) return { deferred: true, committedSpans: [], committedResults: [], skippedSpans: [], alreadyCompactedSpans: [], skippedResults: [], retried: [], dropped: [], errors: [] }
    }
    if (boundary) {
      const info = inspectSessionLog(session)
      // Historical dangling calls belong to closed turns and must not poison
      // every later boundary. Only calls from the newly opened turn are live.
      const liveCalls = [...info.inFlightCalls].filter((callId) => info.callMap.get(callId)?.turn === info.openTurn)
      if (info.unmatchedCompactionStart || (info.openTurn !== null && liveCalls.length)) {
        return { deferred: true, committedSpans: [], committedResults: [], skippedSpans: [], alreadyCompactedSpans: [], skippedResults: [], retried: [], dropped: [], errors: [] }
      }
    }
    st.flushRunning = true
    const q = stagedBySession.get(session)
    const stagedLogSeq = boundary && st.stagedLogSeq !== undefined ? st.stagedLogSeq : Infinity
    if (!q || (q.spans.length === 0 && q.results.size === 0)) {
      st.flushRunning = false
      return {
        committedSpans: [],
        committedResults: [],
        skippedSpans: [],
        alreadyCompactedSpans: [],
        skippedResults: [],
        retried: [],
        dropped: [],
        errors: [],
      }
    }

    try {
    const spansToRun = q.spans.filter((sp) => (sp.stagedLogSeq ?? 0) <= stagedLogSeq)
    const resultsToRun = [...q.results.values()].filter((res) => (res.stagedLogSeq ?? 0) <= stagedLogSeq)
    for (let i = q.spans.length - 1; i >= 0; i--) if ((q.spans[i].stagedLogSeq ?? 0) <= stagedLogSeq) q.spans.splice(i, 1)
    for (const res of resultsToRun) q.results.delete(res.callId)

    const tokenMeter = ctx.tokenMeter
    const committedSpans = []
    const committedResults = []
    const skippedSpans = []
    const alreadyCompactedSpans = []
    const skippedResults = []
    const retried = []
    const dropped = []
    const errors = []
    const shadowedBySpans = new Set()
    const committedReplacementSeqs = new Set()

    for (const sp of spansToRun) {
      // 1. Check overlap/containment against spans already committed in this flush:
      const overlap = classifySpanOverlap(sp, committedSpans)
      if (overlap) {
        skippedSpans.push({
          from: sp.from,
          to: sp.to,
          reason: overlap.reason,
        })
        continue
      }

      // 2. Silently skip if target span was already compacted prior to this flush:
      if (isSpanAlreadyCompacted(session, sp)) {
        alreadyCompactedSpans.push({ from: sp.from, to: sp.to })
        continue
      }

      // 3. Re-plan against current surface and commit:
      try {
        const effMinSavings = sp.allowZeroSavings === true ? 0 : minSavingsTokens
        const plan = planSpanCompaction(session, tokenMeter, sp, effMinSavings, config)
        const postPlanOverlap = classifySpanOverlap(plan, committedSpans)
        if (postPlanOverlap || plan.shadowedSeqs.some((s) => committedReplacementSeqs.has(s))) {
          const reason = postPlanOverlap
            ? postPlanOverlap.reason
            : 'overlaps with span committed in current flush'
          skippedSpans.push({ from: sp.from, to: sp.to, reason })
          continue
        }
        const touchIdx = (plan.shadowedSeqs || []).map((s) => session.surface.nodes.indexOf(s)).filter((i) => i >= 0)
        const committed = commitSpanCompaction(session, tokenMeter, plan, config)
        if (touchIdx.length) {
          const touch = Math.min(...touchIdx)
          st.lastFlushMinIndex = Math.min(st.lastFlushMinIndex ?? touch, touch)
        }
        for (const s of committed.shadowedSeqs) shadowedBySpans.add(s)
        if (Array.isArray(sp.shadowedSeqs)) {
          for (const s of sp.shadowedSeqs) shadowedBySpans.add(s)
        }
        committedReplacementSeqs.add(committed.replaceEventSeq)
        committedSpans.push(committed)
      } catch (err) {
        // Check if failure happened because part of the span was already compacted by an earlier span checkpoint on surface:
        if (Array.isArray(sp.leafSeqs) && sp.leafSeqs.length > 0) {
          const allEvs = getAllEvents(session)
          const compactedSeqs = session.surface.nodes.filter((seq) => {
            const ev = allEvs[seq]
            return Boolean(ev && ev.type === 'user/message' && ev.surfaceOp !== 'append')
          })
          const compactedLeaves = new Set(resolveLeafSurfaceSeqs(allEvs, compactedSeqs))
          const coveredCount = sp.leafSeqs.filter((l) => compactedLeaves.has(l)).length
          if (coveredCount === sp.leafSeqs.length) {
            alreadyCompactedSpans.push({ from: sp.from, to: sp.to })
            continue
          }
          if (coveredCount > 0) {
            skippedSpans.push({
              from: sp.from,
              to: sp.to,
              reason: 'overlaps with already-compacted span on surface',
            })
            continue
          }
        }

        const errMsg = err instanceof Error ? err.message : String(err)
        const prevRetries = sp.retries ?? 0
        if (prevRetries < maxRetries) {
          const nextRetries = prevRetries + 1
          q.spans.push({ ...sp, retries: nextRetries })
          retried.push(`span [${sp.from}..${sp.to}] (retry ${nextRetries}/${maxRetries})`)
          errors.push(`span [${sp.from}..${sp.to}] (retry ${nextRetries}/${maxRetries} queued): ${errMsg}`)
        } else {
          const dropRecord = {
            kind: 'span',
            target: `[${sp.from}..${sp.to}]`,
            from: sp.from,
            to: sp.to,
            retries: prevRetries,
            error: errMsg,
          }
          dropped.push(dropRecord)
          recordDroppedItem(q, dropRecord)
          errors.push(`span [${sp.from}..${sp.to}] (dropped after ${prevRetries} retries): ${errMsg}`)
        }
      }
    }

    for (const res of resultsToRun) {
      // Silently skip if result was already compacted (by a span or an earlier result compaction):
      const status = isResultAlreadyCompacted(session, res.callId, shadowedBySpans)
      if (status.compacted) {
        skippedResults.push(res.callId)
        continue
      }

      try {
        const plan = planResultCompaction(session, tokenMeter, res, activeCallId, minSavingsTokens)
        const touch = session.surface.nodes.indexOf(plan.seq)
        const committed = commitResultCompaction(session, tokenMeter, plan, activeCallId)
        if (touch >= 0) st.lastFlushMinIndex = Math.min(st.lastFlushMinIndex ?? touch, touch)
        committedResults.push(committed)
      } catch (err) {
        const afterStatus = isResultAlreadyCompacted(session, res.callId, shadowedBySpans)
        if (afterStatus.compacted) {
          skippedResults.push(res.callId)
          continue
        }

        const errMsg = err instanceof Error ? err.message : String(err)
        const prevRetries = res.retries ?? 0
        if (prevRetries < maxRetries) {
          const nextRetries = prevRetries + 1
          q.results.set(res.callId, { ...res, retries: nextRetries })
          retried.push(`result ${res.callId} (retry ${nextRetries}/${maxRetries})`)
          errors.push(`result ${res.callId} (retry ${nextRetries}/${maxRetries} queued): ${errMsg}`)
        } else {
          const dropRecord = {
            kind: 'result',
            target: res.callId,
            callId: res.callId,
            retries: prevRetries,
            error: errMsg,
          }
          dropped.push(dropRecord)
          recordDroppedItem(q, dropRecord)
          errors.push(`result ${res.callId} (dropped after ${prevRetries} retries): ${errMsg}`)
        }
      }
    }

    return {
      deferred: !boundary && (committedSpans.length > 0 || committedResults.length > 0),
      committedSpans,
      committedResults,
      skippedSpans,
      alreadyCompactedSpans,
      skippedResults,
      retried,
      dropped,
      errors,
    }
    } finally { st.flushRunning = false }
  }

  function boundaryFlush(session, reason, closingTurn) {
    const outcome = flushStagedCompactions(session, undefined, DEFAULT_MIN_SAVINGS_TOKENS, DEFAULT_MAX_FLUSH_RETRIES, true)
    if (outcome.deferred) return outcome
    if (!outcome.errors.length && (outcome.committedSpans.length || outcome.committedResults.length || !sessionState(session).spans.length && !sessionState(session).results.size)) {
      autoCompactClosingTurnResults(session, closingTurn ?? inspectSessionLog(session).lastTurn)
    }
    sessionMeasurementCacheRegistry.delete(session)
    return outcome
  }
  function scheduleBoundaryFlush(session, closingTurn) {
    const st = sessionState(session)
    st.ownerGeneration ??= ownerGeneration
    if (st.flushScheduled) return
    st.flushScheduled = true
    // Latch the closing turn and queue/log fence synchronously in turn/end.
    st.closingTurn = closingTurn
    st.stagedLogSeq = logLength(session)
    const generation = st.ownerGeneration
    queueMicrotask(() => {
      st.flushScheduled = false
      if (generation !== st.ownerGeneration) return
      try {
        const outcome = boundaryFlush(session, 'turn-end', closingTurn)
        st.lastBoundaryOutcome = outcome ? { deferred: outcome.deferred === true, errors: [...(outcome.errors ?? [])], committedSpans: outcome.committedSpans?.length ?? 0, committedResults: outcome.committedResults?.length ?? 0 } : null
      } catch (err) { st.lastBoundaryOutcome = { error: String(err?.message ?? err) } /* queue retained for next prompt boundary */ }
    })
  }
  const ownerGeneration = ++getGlobalRuntimeState().generation

  async function flushBeforeColdWake(sessionId, nowMs = Date.now()) {
    const session = typeof sessionId === 'object' ? sessionId : ctx.sessions?.get?.(sessionId)
    if (!session) return { flushed: false, reason: 'session-not-found' }
    const rpMode = rpExemptionMode(session)
    if (rpMode !== 'none') {
      if (rpMode === 'offline-rp-safe') warnOfflineRpOnce(session, 'flushBeforeColdWake', ctx.logger?.('context-compact'))
      return { flushed: false, reason: 'rp-exempt', mode: rpMode }
    }
    const st = sessionState(session)
    const q = stagedBySession.get(session)
    const staged = Boolean(q && (q.spans.length || q.results.size))
    if (!staged && isPassthroughAutoCompactSkipped(session, config)) {
      return { flushed: false, reason: 'passthrough-provider', provider: resolveSessionProvider(session) }
    }
    const lastActivity = st.lastCompletionMs ?? inspectFreeRideWindow(session, inspectSessionLog(session), {}, nowMs).latestModelRequestTime
    const cold = lastActivity != null && nowMs - lastActivity >= DEFAULT_PIGGYBACK_IDLE_MS
    if (!cold && !staged) return { flushed: false, reason: 'warm-no-staged' }
    const outcome = boundaryFlush(session, 'cold-wake', inspectSessionLog(session).lastTurn)
    st.abnormal = false
    return { flushed: true, cold, staged, outcome }
  }

  const hooks = globalThis[COMPACT_HOOKS_SYM] ??= {}
  const boundDecideTailNote = (params) => decideAgyCompactTailNote(params, config, ctx)
  const boundHasSteerStripPending = (sessionOrId) => {
    if (pluginDisposed || !sessionOrId) return false
    const sess = typeof sessionOrId === 'object' ? sessionOrId : resolveSessionBySid(sessionOrId)
    return Boolean(sess && sessionState(sess, false)?.steerStripPending)
  }
  hooks.flushBeforeColdWake = flushBeforeColdWake
  hooks.collectSalience = collectSalience
  hooks.sanitizeSensitiveSummaryText = sanitizeSensitiveSummaryText
  hooks.sanitizeCloudSafetyFallbackText = sanitizeCloudSafetyFallbackText
  hooks.decideAgyCompactTailNote = boundDecideTailNote
  hooks.hasSteerStripPending = boundHasSteerStripPending
  ctx.effect(() => () => {
    if (hooks.flushBeforeColdWake === flushBeforeColdWake) delete hooks.flushBeforeColdWake
    if (hooks.collectSalience === collectSalience) delete hooks.collectSalience
    if (hooks.sanitizeSensitiveSummaryText === sanitizeSensitiveSummaryText) delete hooks.sanitizeSensitiveSummaryText
    if (hooks.sanitizeCloudSafetyFallbackText === sanitizeCloudSafetyFallbackText) delete hooks.sanitizeCloudSafetyFallbackText
    if (hooks.decideAgyCompactTailNote === boundDecideTailNote) delete hooks.decideAgyCompactTailNote
    if (hooks.hasSteerStripPending === boundHasSteerStripPending) delete hooks.hasSteerStripPending
  }, '@dsh-external/dsh-context-compact: cold-wake-hook')

  ctx.effect(() => () => { /* no flush/drop on dispose: next instance inherits pure data */ },
    '@dsh-external/dsh-context-compact: state')

  // ---- v5 recall folding engine (C-29..C-41) ----

  /** C-29: read-safety test — a real appended assistant/message after the result, no abnormal turn/end between. */
  function isRecallReadSafely(events, resultSeq) {
    return recallReadSafely(events, resultSeq)
  }

  function recallResultText(ev) {
    return plainToolResultText(ev)
  }

  function collectSurfaceRecallEntries(session, events, logInfo) {
    const entries = []
    const priced = new Map((ctx.tokenMeter.measure(session).nodes || []).map((n) => [n.seq, nodeTokens(n)]))
    for (const seq of session.surface.nodes) {
      const ev = events[seq]
      if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
      const callId = ev.data?.message?.source?.callId ?? ''
      const callInfo = logInfo.callMap.get(callId)
      if (callInfo?.name !== 'context_recall') continue
      const text = recallResultText(ev)
      if (skipRecallSurfaceText(text)) continue
      if (isIndexTierRecallArgs(recallArgsOf(callInfo))) continue
      entries.push({ seq, callId, ev, text, tokens: priced.get(seq) ?? 0, turn: logInfo.eventTurnMap.get(seq) ?? 0 })
    }
    return entries
  }

  /**
   * v5 `evictConsumedRecallResults` (C-30/C-31/C-38/C-39).
   * Modes: 'pre-step' (D=0 tail-only fold), 'turn-end', 'pmw-open'.
   */
  function evictConsumedRecallResults(session, mode = 'pre-step', options = {}) {
    if (config?.recallRollingDigest !== true || !session) return { folded: 0 }
    const events = getAllEvents(session)
    const logInfo = inspectSessionLog(session)
    if (logInfo.unmatchedCompactionStart) return { folded: 0 }
    if (mode === 'pre-step' || mode === 'pmw-open') {
      const openTurn = logInfo.openTurn
      let hasRaw = false
      if (openTurn !== null) {
        for (const seq of session.surface.nodes) {
          const ev = events[seq]
          if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
          if ((logInfo.eventTurnMap.get(seq) ?? 0) !== openTurn) continue
          const callId = ev.data?.message?.source?.callId ?? ''
          if (logInfo.callMap.get(callId)?.name !== 'context_recall') continue
          const text = plainToolResultText(ev)
          if (skipRecallSurfaceText(text)) continue
          if (isIndexTierRecallArgs(recallArgsOf(logInfo.callMap.get(callId)))) continue
          hasRaw = true
          break
        }
      }
      if (!hasRaw) return { folded: 0 }
    }
    const entries = collectSurfaceRecallEntries(session, events, logInfo)
    if (!entries.length) return { folded: 0 }
    const st = stagedBySession.get(session)
    const stagedCallIds = new Set([...(st?.results?.keys() ?? [])])

    const foldOne = (entry, step) => {
      const meta = getRecallCallMeta(session, entry.callId)
      const args = logInfo.callMap.get(entry.callId)?.arguments
      const parsedArgs = typeof args === 'string' ? (() => { try { return JSON.parse(args) } catch { return {} } })() : (args ?? {})
      const digest = buildRecallBreadcrumbDigest(entry.text, parsedArgs, { ...(meta ?? {}), step })
      const plan = planResultCompaction(session, ctx.tokenMeter, { callId: entry.callId, summary: digest }, undefined, 1)
      commitResultCompaction(session, ctx.tokenMeter, plan)
      return true
    }

    if (mode === 'pmw-open') {
      if (!pmwOpenNow(session)) return { folded: 0 }
      let folded = 0
      for (const entry of entries.filter((e) => e.turn > 0 && (logInfo.openTurn === null || e.turn < logInfo.openTurn) && e.tokens >= 180).sort((a, b) => a.seq - b.seq)) {
        if (stagedCallIds.has(entry.callId)) continue
        try { if (foldOne(entry, 'pmw')) folded++ } catch {}
      }
      return { folded }
    }

    if (mode === 'turn-end') {
      const closingTurn = options.closingTurn ?? logInfo.openTurn ?? logInfo.lastTurn
      const nodes = session.surface.nodes
      const indexOf = new Map(nodes.map((seq, i) => [seq, i]))
      const pStar = Number.isInteger(options.pStar) ? options.pStar : nodes.length
      const candidates = entries
        .filter((e) => e.turn === closingTurn && e.tokens >= 180 && recallResultEvictable(session, e.seq, closingTurn))
        .map((e) => ({ ...e, idx: indexOf.get(e.seq) ?? -1 }))
        .filter((e) => e.idx >= 0)
      const atOrAfter = candidates.filter((c) => c.idx >= pStar).sort((a, b) => a.idx - b.idx)
      let folded = 0
      for (const c of atOrAfter) {
        if (stagedCallIds.has(c.callId)) continue
        try { if (foldOne(c, 'turn-end')) folded++ } catch {}
      }
      const before = candidates.filter((c) => c.idx < pStar).sort((a, b) => a.idx - b.idx)
      if (before.length) {
        const { r, w } = resolveRouteCachePricing(session, config)
        const ewma = autoCompactState(session)?.reqPerTurnEwma
        const N = typeof config?.recallFoldExpectedRequests === 'number'
          ? config.recallFoldExpectedRequests
          : (ewma ? Math.max(6, Math.round(ewma * 3)) : 8)
        const dOf = (c) => Math.min(160, Math.max(10, Math.ceil(c.tokens / 16)))
        const priced = new Map((ctx.tokenMeter.measure(session).nodes || []).map((n) => [n.seq, n.tokens ?? 0]))
        let bestI = -1
        for (let i = 0; i < before.length; i++) {
          let S = 0
          for (let j = i; j < before.length; j++) S += Math.max(0, before[j].tokens - dOf(before[j]))
          let T = 0
          for (let k = before[i].idx; k < pStar && k < nodes.length; k++) T += priced.get(nodes[k]) ?? 0
          if (N * r * S > (w - r) * (T - S)) { bestI = i ; break }
        }
        if (bestI >= 0) {
          for (let j = bestI; j < before.length; j++) {
            if (stagedCallIds.has(before[j].callId)) continue
            try { if (foldOne(before[j], 'turn-end')) folded++ } catch {}
          }
        }
      }
      return { folded }
    }

    // mode === 'pre-step' (C-30/C-31): D=0 tail group. G is recall results only.
    const nodes = session.surface.nodes
    let a = -1
    for (let i = nodes.length - 1; i >= 0; i--) {
      const ev = events[nodes[i]]
      if (isRealModelReaderAssistant(ev)) { a = i ; break }
    }
    if (a <= 0) return { folded: 0 }
    const latestAsst = events[nodes[a]]
    let issuerIdx = -1
    for (let i = a - 1; i >= 0; i--) {
      const ev = events[nodes[i]]
      if (isRealModelReaderAssistant(ev)) { issuerIdx = i ; break }
    }
    if (issuerIdx < 0) return { folded: 0 }
    const issuer = events[nodes[issuerIdx]]
    let decided = pinnedRecallGroups.get(session)
    if (!decided) { decided = new Set() ; pinnedRecallGroups.set(session, decided) }
    if (decided.has(issuer.seq)) return { folded: 0, alreadyDecided: true }
    const entryBySeq = new Map(entries.map((e) => [e.seq, e]))
    const group = []
    for (let i = issuerIdx + 1; i < a; i++) {
      const seq = nodes[i]
      const ev = events[seq]
      if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
      const callId = ev.data?.message?.source?.callId ?? ''
      if (logInfo.callMap.get(callId)?.name !== 'context_recall') continue
      if (findIssuerAssistant(events, callId)?.seq !== issuer.seq) continue
      const entry = entryBySeq.get(seq)
      if (entry) group.push({ ...entry, idx: i })
    }
    if (!group.length) return { folded: 0 }
    const lo = a - group.length
    const eligible = group.every((g, n) => g.idx === lo + n)
    if (!eligible) {
      decided.add(issuer.seq)
      return { folded: 0, pinned: group.length }
    }
    if (!group.every((g) => isRecallReadSafely(events, g.seq))) return { folded: 0 }
    if (group.some((g) => g.turn === logInfo.openTurn) && !events.slice(nodes[a] + 1).some((ev) => ev?.type === 'assistant/message' && ev?.data?.turn === logInfo.openTurn)) return { folded: 0, pinnedCurrentTurn: true }
    if (group.some((g) => stagedCallIds.has(g.callId))) return { folded: 0 }
    const totalActiveRecallTokens = entries.reduce((sum, e) => sum + e.tokens, 0)
    const latestIssuedRecall = (latestAsst.data?.message?.content ?? []).some((b) => {
      if (b?.type !== 'tool-call' || b.name !== 'context_recall') return false
      const parsed = typeof b.arguments === 'string' ? (() => { try { return JSON.parse(b.arguments) } catch { return {} } })() : (b.arguments ?? {})
      return !isIndexTierRecallArgs(parsed)
    })
    const shouldFold = latestIssuedRecall || totalActiveRecallTokens > 2500
    decided.add(issuer.seq)
    if (!shouldFold) return { folded: 0, pinned: group.length }
    let folded = 0
    for (const g of group) {
      if (g.tokens < 180) continue
      try { if (foldOne(g, 'pre-step')) folded++ } catch { /* C-33: group already recorded */ }
    }
    return { folded }
  }

  function findIssuerAssistant(events, callId) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev?.type !== 'assistant/message') continue
      for (const block of ev.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && block.id === callId) return ev
      }
    }
    return null
  }

  /** C-20: one fresh PMW predicate. */
  function pmwOpenNow(session) {
    const rec = epochRecord(session)
    stampRequestClock(session)
    const lag = configuredPositive(config, 'pmwFreshnessLag', 0, true)
    if (rec.pmw?.open !== true) return false
    const fresh = rec.requestClock.requestSeq - rec.pmw.requestSeq <= lag
    if (!fresh) {
      try { autoCompactState(session).pmwStaleSkips = (autoCompactState(session).pmwStaleSkips ?? 0) + 1 } catch {}
    }
    return fresh
  }

  function autoCompactClosingTurnResults(session, closingTurn, extra = {}) {
    if (isPassthroughAutoCompactSkipped(session, config, extra)) return []
    const threshold = configuredPositive(config, 'autoCompactOpenTurnThreshold', DEFAULT_AUTO_COMPACT_OPEN_TURN_THRESHOLD, true)
    if (threshold === 0) return []
    const logInfo = inspectSessionLog(session)
    const measurement = ctx.tokenMeter.measure(session)
    const pricedBySeq = new Map(measurement.nodes.map((n) => [n.seq, n.tokens]))
    const events = getAllEvents(session)
    const candidates = []
    for (const seq of session.surface.nodes) {
      const ev = events[seq]
      if (ev?.type !== 'tool/result' || ev.surfaceOp !== 'append') continue
      const turn = logInfo.eventTurnMap.get(seq)
      const callId = ev.data?.message?.source?.callId ?? ''
      if (!callId) continue
      const callInfo = logInfo.callMap.get(callId)
      const toolName = callInfo?.name ?? ''
      if (turn !== closingTurn && !isMultimediaArchiveTurn(turn, logInfo) && toolName !== 'context_recall') continue
      const tokens = pricedBySeq.get(seq) ?? 0
      if (toolName === 'context_recall') {
        if (config?.recallRollingDigest !== true && tokens >= RECALL_EVICT_TOKENS && recallDelayEvictable(session, seq, turn, closingTurn)) {
          candidates.push({ seq, callId, tokens, recall: true, recallStub: formatRecallEvictStub(recallCallArgs(session, callId, callInfo)) })
        }
        continue
      }
      if (COMPACTION_TOOLS.has(toolName)) continue
      const archiveMultimedia = isMultimediaToolResult(session, ev, logInfo) && isMultimediaArchiveTurn(turn, logInfo)
      if (tokens >= threshold || archiveMultimedia) candidates.push({ seq, callId, tokens })
    }
    const committed = []
    // v5 turn-end rolling digest (C-39): fold before legacy eviction candidates run.
    if (config?.recallRollingDigest === true) {
      try {
        const nodes = session.surface.nodes
        let pStar = nodes.length
        if (epochRecord(session).pmw?.open === true) pStar = 0
        else {
          const idxs = []
          for (const c of candidates) {
            const idx = nodes.indexOf(c.seq)
            if (idx >= 0) idxs.push(idx)
          }
          const flushed = sessionState(session).lastFlushMinIndex
          if (typeof flushed === 'number' && flushed >= 0) idxs.push(flushed)
          if (idxs.length) pStar = Math.min(...idxs)
        }
        evictConsumedRecallResults(session, 'turn-end', { closingTurn, pStar })
      } catch {}
    }
    for (const candidate of candidates) {
      try {
        const summary = candidate.recall
          ? candidate.recallStub
          : isMultimediaToolResult(session, getEvent(session, candidate.seq), logInfo)
          ? `[Compact-Auto] read_image/image result archived to reduce multimodal tokens and request size. [recall: @call:${candidate.callId}]`
          : buildAutoResultDigest(session, logInfo, candidate.seq, candidate.tokens)
        const plan = planResultCompaction(session, ctx.tokenMeter, { callId: candidate.callId, summary }, undefined, 1)
        committed.push(commitResultCompaction(session, ctx.tokenMeter, plan))
      } catch (err) {
        try {
          ctx.logger?.('context-compact')?.warn?.(`auto result compaction skipped ${candidate.callId}: ${err instanceof Error ? err.message : String(err)}`)
        } catch {}
      }
    }
    return committed
  }

  function autoEngineOn(value) {
    return value === true || value === 'shadow'
  }
  function applyRecallPmwEvict(session) {
    if (config?.recallRollingDigest === true || !session) return
    if (config?.recallBudget !== true) return
    if (!pmwOpenNow(session)) return
    // Legacy in-place path (pre-v5), kept byte-identical when the flag is off.
    const rec = epochRecord(session)
    if (!rec.pmw?.open) return
    for (const item of closedRecallResults(getAllEvents(session))) {
      const message = item.event?.data?.message
      const blocks = toolResultBlocks(message)
      const surface = blocks.length ? blocks : (Array.isArray(item.event?.data?.content) ? item.event.data.content : [])
      const stub = item.stub || recallEvictStub()
      for (const block of surface) evictRecallBlock(block, stub)
    }
  }
  bumpAutoEngineGeneration()
  function considerAutoCompact(session, extra = {}) {
    if (!session || !autoEngineOn(config?.autoEngine)) return { skipped: 'disabled' }
    const agyAuto = isAgyAutoCompactEnabled(session, config, extra)
    if (!agyAuto && isPassthroughAutoCompactSkipped(session, config, extra)) {
      return { skipped: 'passthrough-provider', provider: resolveSessionProvider(session, extra) }
    }
    const state = autoCompactState(session)
    if (state.compacting) return { skipped: 'locked' }
    state.compacting = true
    state.requests += 1
    let epoch
    let disarmCommitNowSync = () => {}
    try {
      epoch = epochRecord(session)
      epoch.compacting = true
      const logInfo = inspectSessionLog(session)
      if (logInfo.unmatchedCompactionStart || logInfo.inFlightCalls.size > 0) {
        state.lastDecision = { rule: null, skipped: 'busy' }
        return state.lastDecision
      }
      if (autoFailures(session) >= DEFAULT_MAX_FLUSH_RETRIES) {
        state.lastDecision = { rule: null, skipped: 'failures' }
        return state.lastDecision
      }
      const measurement = ctx.tokenMeter.measure(session)
      const priced = new Map((measurement.nodes || []).map((n) => [n.seq, nodeTokens(n)]))
      const cacheExpiryMs = configuredPositive(config, 'piggybackIdleMs', DEFAULT_PIGGYBACK_IDLE_MS, true)
      const tierCliffTokens = agyAuto
        ? configuredPositive(config, 'agyTierCliffTokens', configuredPositive(config, 'tierCliffTokens', DEFAULT_AGY_TIER_CLIFF_TOKENS, true), true)
        : configuredPositive(config, 'tierCliffTokens', DEFAULT_TIER_CLIFF_TOKENS, true)
      const stats = observeRequestStats(getAllEvents(session), cacheExpiryMs)
      state.reqPerTurnEwma = stats.reqPerTurnEwma
      state.gapsMs = stats.gapsMs
      const trigger = typeof extra?.trigger === 'string' ? extra.trigger : ''
      const isBgTrigger = trigger === 'turn-end' || trigger === 'idle-timer' || trigger === 'relay-drained'
      const hasExplicitNow = typeof extra?.now === 'number' && Number.isFinite(extra.now) && extra.now > 0
      const effectiveNow = hasExplicitNow
        ? extra.now
        : (isBgTrigger ? Date.now() : stampRequestClock(session))
      if (isBgTrigger || hasExplicitNow) {
        stampRequestClock(session, effectiveNow)
      }
      const freeRide = inspectFreeRideWindow(session, logInfo, config, effectiveNow)
      const idleMs = freeRide.elapsedMs ?? 0
      const surfaceTokens = measurement.surfaceTokens ?? measurement.totalTokens ?? 0

      if (agyAuto) {
        const childWorker = isChildWorkerSession(session, ctx)
        if (childWorker && trigger !== 'before-request') {
          state.lastDecision = { compact: false, rule: null, skipped: 'child-worker-zero-compact' }
          return state.lastDecision
        }

        const resolvedConversationId = resolveSessionConversationId(session, extra)
        let ledgerBundle = childWorker ? null : loadAgyMainSpans(session, config, resolvedConversationId)
        let pendingRetryAlreadyFailed = false
        if (!childWorker && ledgerBundle && sessionState(session, false)?.steerStripPending) {
          const retryRes = retryPendingSteerStrip(session, ledgerBundle, ctx.logger?.('context-compact'), config)
          ledgerBundle = retryRes.ledgerBundle
          if (retryRes.cleared !== true) pendingRetryAlreadyFailed = true
        }
        if (ledgerBundle) disarmCommitNowSync = ledgerBundle.disarmCommitNowSync
        const hasCommitNowFlag = Boolean(ledgerBundle?.hasCommitNowFlag)

        const u = recoverUpstreamUsageIfNeeded(session, measurement.totalTokens, logInfo)
        // Gate G1: sample freshness lock (manual /compact & explicit Rule M exempt per §4.2.4)
        if (!hasCommitNowFlag && (!u || !(u.contextPromptTokens > 0) || u.atSeq <= logInfo._lastCompactionEndSeq)) {
          state.lastDecision = { compact: false, rule: null, skipped: 'awaiting-fresh-upstream-usage' }
          return state.lastDecision
        }

        const uncompactedTurnTokens = collectUncompactedClosedTurnTokens(session, logInfo, priced)
        const uncompactedClosed = [...uncompactedTurnTokens.keys()].sort((a, b) => a - b)
        // AGY unified effectiveKeep = 0 across all window-cutting rules (§1.2, §4.2.4)
        const compClosed = [...uncompactedClosed]
        if (compClosed.length < 1) {
          // Stage 38.2 §1.3.5: Empty-compClosed same-turn emergency path -> pure atomic disk strip
          // without committing an empty compaction or disarming commitNow (§3.1)
          const uTokEarly = Number(u?.contextPromptTokens) || 0
          const isEmergencyEmpty = hasCommitNowFlag
            || extra?.forceCliff === true
            || (tierCliffTokens > 0 && uTokEarly >= tierCliffTokens)
          if (!childWorker && ledgerBundle && config?.autoEngine !== 'shadow' && isEmergencyEmpty) {
            const earlyInfo = inspectAgyUnindexedTurns(session, logInfo, ledgerBundle, epoch, { retryPending: false })
            if (earlyInfo.steerStale && !sessionState(session, false)?.steerStripPending) {
              const earlyStripRes = ledgerBundle.stripPollutedFrontierSync(
                earlyInfo.steerRewindFrom,
                earlyInfo.steerSpanTo,
                earlyInfo.steerMs,
              )
              if (earlyStripRes.ok) {
                sessionState(session).steerStripPending = null
              } else {
                sessionState(session).steerStripPending = {
                  from: earlyInfo.steerRewindFrom,
                  to: earlyInfo.steerSpanTo,
                  steerMs: earlyInfo.steerMs,
                  failedPaths: [...(earlyStripRes.failedPaths || [])],
                  clearStaleLedgerOnSuccess: false,
                  needsCommitNowDisarm: false,
                  latchedLedgerUpdatedAtMs: Number(ledgerBundle.ledgerUpdatedAtMs) || 0,
                }
                try {
                  ctx.logger?.('context-compact')?.warn?.(
                    `[stage38.2] empty-compClosed emergency steer strip failed (fail-closed): ${earlyStripRes.failedPaths.join(', ')}`,
                  )
                } catch {}
              }
            }
          }
          // §3.1: NEVER disarm commitNow when openTurn !== null or insufficient-closed-turns!
          state.lastDecision = { compact: false, rule: null, skipped: 'insufficient-closed-turns' }
          return state.lastDecision
        }

        let D = 0
        let R = 0
        const retainedSet = new Set()
        if (logInfo.openTurn != null) retainedSet.add(logInfo.openTurn)
        for (const seq of session.surface?.nodes || []) {
          const tokens = priced.get(seq) ?? 0
          const ev = getEvent(session, seq)
          const turn = logInfo.eventTurnMap.get(seq) ?? 0
          if (turn === 0 || retainedSet.has(turn) || isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev)) R += tokens
          else D += tokens
        }

        const uTok = Number(u?.contextPromptTokens) || 0
        const B_agy = Math.min(
          MAX_AGY_BASELINE_TOKENS,
          Math.max(MIN_AGY_BASELINE_TOKENS, Number(epoch.agyBaselineTokens) || DEFAULT_AGY_BASELINE_TOKENS),
        )
        const hasConfirmedAgyCompaction = (logInfo._lastCompactionEndSeq ?? -1) >= 0 && (epoch.postCompactBaselineTokens > 0 || epoch.lastAgyCompactedTurn > 0)
        const u_base = hasConfirmedAgyCompaction && epoch.postCompactBaselineTokens > 0
          ? Math.max(B_agy, epoch.postCompactBaselineTokens)
          : B_agy
        const deltaU = Math.max(0, uTok - u_base)
        const lastAgyTurn = hasConfirmedAgyCompaction ? (Number(epoch.lastAgyCompactedTurn) || 0) : 0
        let D_new = 0
        for (const seq of session.surface?.nodes || []) {
          const turn = logInfo.eventTurnMap.get(seq) ?? 0
          if (turn > lastAgyTurn && !retainedSet.has(turn)) {
            const ev = getEvent(session, seq)
            if (!isSummaryCheckpointEvent(ev) && !isElidedPlaceholderEvent(ev)) D_new += (priced.get(seq) ?? 0)
          }
        }
        const fComp = compClosed.some((t) => t > lastAgyTurn) ? 1 : 0
        const D_eff = Math.max(D_new, Math.round(deltaU * fComp))
        const shieldRebuildTokens = configuredPositive(config, 'agyShieldRebuildTokens', DEFAULT_AGY_SHIELD_REBUILD_TOKENS)
        const effectiveRebuildOverhead = hasConfirmedAgyCompaction
          ? Math.max(shieldRebuildTokens, u_base - B_agy)
          : shieldRebuildTokens
        const R_eff = Math.max(R, effectiveRebuildOverhead)
        const expectedWarmTurns = Math.max(1, 1 / (1 - Math.min(0.85, stats.continueP)))
        const N_agy = Math.min(30, Math.max(4, Math.round((epoch.upstreamStepsEwma || 2) * expectedWarmTurns)))
        const upstreamShadowedTokens = Math.max(1, D, D_eff)

        let decision
        let unindexedInfo = null
        if (childWorker) {
          const childCliffTokens = configuredPositive(config, 'agyChildCliffTokens', DEFAULT_AGY_CHILD_CLIFF_TOKENS, true)
          if (uTok < childCliffTokens) {
            state.lastDecision = { compact: false, rule: null, skipped: 'child-below-340k-cliff', D: D_eff, R: R_eff, N: N_agy, idleMs }
            return state.lastDecision
          }
          decision = { compact: true, rule: 'C-Child', reason: 'child-340k-lifeboat', D: D_eff, R: R_eff, N: N_agy, idleMs }
        } else {
          unindexedInfo = inspectAgyUnindexedTurns(session, logInfo, ledgerBundle, epoch, { retryPending: false })
          const isCliff = extra?.forceCliff === true || (tierCliffTokens > 0 && uTok >= tierCliffTokens)
          const autoCutTokens = configuredPositive(config, 'agyAutoCutTokens', DEFAULT_AGY_AUTO_CUT_TOKENS, true)
          const coldIndexedCutTokens = configuredPositive(config, 'agyColdIndexedCutTokens', DEFAULT_AGY_COLD_INDEXED_CUT_TOKENS, true)
          const idleDelayMs = configuredPositive(config, 'agyIdleCompactDelayMs', DEFAULT_AGY_IDLE_COMPACT_DELAY_MS, true)

          if (isCliff) {
            decision = { compact: true, rule: 'C', reason: 'tier-cliff-360k', D: D_eff, R: R_eff, N: N_agy, idleMs }
          } else if (hasCommitNowFlag) {
            decision = { compact: true, rule: 'M', reason: 'main-commit-now', D: Math.max(D, D_eff), R: R_eff, N: N_agy, idleMs }
          } else if (trigger === 'pre-step') {
            state.lastDecision = { compact: false, rule: null, skipped: 'pre-step-below-360k-cliff', D: D_eff, R: R_eff, N: N_agy, idleMs }
            return state.lastDecision
          } else if (uTok >= autoCutTokens) {
            if (unindexedInfo.ledgerStale || unindexedInfo.unindexedClosedTurns >= 1) {
              const stHold = sessionState(session, false)
              if (stHold) stHold.pendingDeferredAutoCompact = false
              state.lastDecision = {
                compact: false,
                rule: null,
                skipped: unindexedInfo.ledgerStale ? 'ledger-stale-in-turn' : 'awaiting-main-index-180k',
                eligibleForColdIdle: false,
                unindexedClosedTurns: unindexedInfo.unindexedClosedTurns,
                D: D_eff,
                R: R_eff,
                N: N_agy,
                idleMs,
              }
              return state.lastDecision
            }
            if (isBgTrigger || trigger === 'before-request' || trigger === '') {
              decision = {
                compact: true,
                rule: 'W',
                reason: trigger === 'before-request' ? 'auto-180k-indexed-fg' : 'auto-180k-indexed',
                D: D_eff,
                R: R_eff,
                N: N_agy,
                idleMs,
              }
            } else {
              state.lastDecision = { compact: false, rule: null, skipped: 'unsupported-trigger', D: D_eff, R: R_eff, N: N_agy, idleMs }
              return state.lastDecision
            }
          } else if (uTok >= coldIndexedCutTokens) {
            if (unindexedInfo.ledgerStale || unindexedInfo.unindexedClosedTurns >= 1) {
              state.lastDecision = {
                compact: false,
                rule: null,
                skipped: unindexedInfo.ledgerStale ? 'ledger-stale-in-turn' : 'unindexed-below-360k-hold',
                eligibleForColdIdle: false,
                unindexedClosedTurns: unindexedInfo.unindexedClosedTurns,
                D: D_eff,
                R: R_eff,
                N: N_agy,
                idleMs,
              }
              return state.lastDecision
            }
            if (trigger === 'idle-timer' && logInfo.openTurn === null && idleMs >= idleDelayMs) {
              decision = {
                compact: true,
                rule: 'A-indexed-cold',
                reason: 'cold-140k-indexed-600s',
                D: D_eff,
                R: R_eff,
                N: N_agy,
                idleMs,
              }
            } else {
              state.lastDecision = {
                compact: false,
                rule: null,
                skipped: trigger === 'before-request' ? 'cold-idle-only' : 'awaiting-cold-idle-600s',
                eligibleForColdIdle: true,
                D: D_eff,
                R: R_eff,
                N: N_agy,
                idleMs,
              }
              return state.lastDecision
            }
          } else {
            const stLow = sessionState(session, false)
            if (stLow) stLow.pendingDeferredAutoCompact = false
            state.lastDecision = {
              compact: false,
              rule: null,
              skipped: 'below-140k-floor',
              eligibleForColdIdle: false,
              D: D_eff,
              R: R_eff,
              N: N_agy,
              idleMs,
            }
            return state.lastDecision
          }
        }

        state.lastDecision = decision
        if (!decision.compact || config?.autoEngine === 'shadow') return decision

        // Stage 38.3 §C.2.1: Pre-commit Fail-Closed steer frontier guard BEFORE bridge pre-check or compaction/end write
        if (!childWorker && ledgerBundle) {
          if (pendingRetryAlreadyFailed && sessionState(session, false)?.steerStripPending) {
            state.lastDecision = {
              ...decision,
              compact: false,
              skipped: 'steer-strip-pending-fail-closed',
              handoffReady: false,
            }
            return state.lastDecision
          }
          const cleanRes = ensureSteerFrontierCleanBeforeCommit(
            session,
            logInfo,
            ledgerBundle,
            epoch,
            config,
            ctx.logger?.('context-compact'),
            `considerAutoCompact(${decision.rule || trigger || 'agy'})`,
          )
          ledgerBundle = cleanRes.ledgerBundle
          if (ledgerBundle) disarmCommitNowSync = ledgerBundle.disarmCommitNowSync
          if (!cleanRes.ok) {
            state.lastDecision = {
              ...decision,
              compact: false,
              skipped: cleanRes.reason,
              ...(cleanRes.stripFailed ? { stripFailed: true } : {}),
              handoffReady: false,
            }
            return state.lastDecision
          }
          if (cleanRes.unindexedInfo) unindexedInfo = cleanRes.unindexedInfo
        }

        // §3.1 Two-phase atomic pre-check before writing any compaction/end or disarming commitNow
        const bridge = getActiveAgyBgBridge()
        const sid = sessionIdOf(session)
        const supportsDeferredUrgentArm = Boolean(bridge && typeof bridge.armUrgentForegroundCompact === 'function')
        if (bridge && sid) {
          if (isBgTrigger) {
            if (typeof bridge.canRunBackgroundPreCompact === 'function' && bridge.canRunBackgroundPreCompact(sid) !== true) {
              sessionState(session).pendingDeferredAutoCompact = true
              state.lastDecision = { ...decision, compact: false, skipped: 'agy-passthrough-deferred' }
              return state.lastDecision
            }
          } else if (typeof bridge.canSyncCompactionOnNextTurn === 'function') {
            const isRuleWBeforeRequest = decision.rule === 'W' && trigger === 'before-request'
            const respectRelayCutoff = configuredPositive(config, 'agyRespectRelayMaxTokens', DEFAULT_AGY_RESPECT_RELAY_MAX_TOKENS, true)
            const allowed = bridge.canSyncCompactionOnNextTurn(sid, {
              urgent: true,
              respectRelay: isRuleWBeforeRequest && uTok < respectRelayCutoff,
              ...(supportsDeferredUrgentArm ? { deferArmUrgent: true } : {}),
            })
            if (allowed === false) {
              sessionState(session).pendingDeferredAutoCompact = true
              state.lastDecision = { ...decision, compact: false, skipped: 'agy-passthrough-deferred' }
              return state.lastDecision
            }
          }
        }

        const effectiveHealedSpans = ledgerBundle?.healedLedgerSpans || []
        const effectiveAutoDigestMode = config?.autoDigestMode || 'sealed'
        let segRes
        try {
          segRes = commitSegmentedAgySpans(session, ctx.tokenMeter, {
            compClosed,
            healedLedgerSpans: effectiveHealedSpans,
            uncompactedTurnTokens,
            upstreamShadowedTokens,
            autoDigestMode: effectiveAutoDigestMode,
            config,
          })
        } catch (planErr) {
          const msg = planErr instanceof Error ? planErr.message : String(planErr)
          if (/not smaller than shadowed range|below minimum threshold|nothing to compact|no compactable/i.test(msg)) {
            const stSmall = sessionState(session, false)
            if (stSmall) stSmall.pendingDeferredAutoCompact = false
            state.lastDecision = { ...decision, compact: false, skipped: 'span-too-small' }
            return state.lastDecision
          }
          throw planErr
        }

        if (segRes.committedList.length === 0) {
          const stSmall = sessionState(session, false)
          if (stSmall) stSmall.pendingDeferredAutoCompact = false
          state.lastDecision = { ...decision, compact: false, skipped: 'span-too-small' }
          return state.lastDecision
        }

        // Stage 38.3 §A.3 Guard ④: Synchronously bind urgent foreground compact key AFTER commitSegmentedAgySpans
        // and strictly BEFORE any ctx.sessions.flush(session), ONLY for foreground (!isBgTrigger) paths.
        if (!isBgTrigger && supportsDeferredUrgentArm && sid) {
          try {
            bridge.armUrgentForegroundCompact(sid, { session })
          } catch {}
        }

        const latestClosedInEpoch = uncompactedClosed.at(-1) || segRes.lastCommittedToTurn || 0
        epoch.pendingDshCompactedTurn = Math.max(epoch.pendingDshCompactedTurn || 0, segRes.lastCommittedToTurn)
        epoch.pendingAgyUpstreamTurn = Math.max(epoch.pendingAgyUpstreamTurn || 0, latestClosedInEpoch)
        epoch.pendingAgyCompactedTurn = epoch.pendingAgyUpstreamTurn
        epoch._v383HydratedCompSeq = typeof segRes.lastEndEventSeq === 'number'
          ? segRes.lastEndEventSeq
          : inspectSessionLog(session)._lastCompactionEndSeq
        epoch.lastTurnPostCompactGrowth = null
        const stPost = sessionState(session)
        stPost.staleLedger = null
        stPost.steerStripPending = null
        stPost.pendingDeferredAutoCompact = false

        disarmCommitNowSync()
        state.failures?.delete?.('auto')
        state.lastAutoAtRequest = state.requests
        markAutoCompactSample(session, logInfo.openTurn ?? logInfo.lastTurn)
        maybeCoalesceSummaries(session, extra)
        if (typeof ctx?.sessions?.flush === 'function') {
          try { Promise.resolve(ctx.sessions.flush(session)).catch(() => {}) } catch {}
        }
        return {
          ...decision,
          committed: true,
          compactionId: segRes.lastCommitted?.compactionId,
          chunksCommitted: segRes.committedList.length,
          handoffReady: true,
        }
      }

      // Generic non-AGY path: preserves DEFAULT_KEEP_RECENT_CLOSED = 2 unchanged
      const ledgerBundle = loadAgyMainSpans(session, config)
      disarmCommitNowSync = ledgerBundle.disarmCommitNowSync
      const hasCommitNowFlag = ledgerBundle.hasCommitNowFlag
      let D = 0
      let R = 0
      const uncompactedTurnSet = new Set()
      const frontierIdx = summaryFrontierIndex(session)
      const surfNodes = session.surface?.nodes || []
      for (let idx = frontierIdx; idx < surfNodes.length; idx++) {
        const seq = surfNodes[idx]
        const ev = getEvent(session, seq)
        if (!ev || isSummaryCheckpointEvent(ev) || isElidedPlaceholderEvent(ev) || isSystemPromptSnapshotEvent(ev) || isProtectedSystemNode(session, seq)) continue
        if (ev.surfaceOp !== 'append' && ev.type !== 'tool/result') continue
        const turn = logInfo.eventTurnMap.get(seq) ?? 0
        if (turn > 0 && (logInfo.openTurn == null || turn < logInfo.openTurn)) uncompactedTurnSet.add(turn)
      }
      const uncompactedClosed = [...uncompactedTurnSet].sort((a, b) => a - b)
      const nonAgyKeep = Math.min(DEFAULT_KEEP_RECENT_CLOSED, Math.max(0, uncompactedClosed.length - 1))
      const compClosed = nonAgyKeep > 0 ? uncompactedClosed.slice(0, -nonAgyKeep) : [...uncompactedClosed]
      const closed = [...new Set([...logInfo.eventTurnMap.values()].filter((turn) => turn > 0 && (logInfo.openTurn == null || turn < logInfo.openTurn)))].sort((a, b) => a - b)
      const retained = new Set(closed.slice(-DEFAULT_KEEP_RECENT_CLOSED))
      if (logInfo.openTurn != null) retained.add(logInfo.openTurn)
      for (const seq of session.surface?.nodes || []) {
        const tokens = priced.get(seq) ?? 0
        const turn = logInfo.eventTurnMap.get(seq) ?? 0
        if (turn === 0 || retained.has(turn)) R += tokens
        else D += tokens
      }
      let decision = decideAutoCompact({
        D, R, idleMs, surfaceTokens,
        cold: freeRide.idleTriggered === true,
        lastModelActivityMs: freeRide.latestModelRequestTime,
        rho: state.rhoEwma,
        reqPerTurnEwma: state.reqPerTurnEwma,
        continueP: stats.continueP,
        cacheExpiryMs,
        minSavings: DEFAULT_MIN_SAVINGS_TOKENS,
        tierCliffTokens,
        c: config?.cacheHitRatio ?? DEFAULT_CACHE_HIT_RATIO,
      })

      state.lastDecision = decision
      const since = state.requests - state.lastAutoAtRequest

      const commitNowArmed = Boolean(hasCommitNowFlag && compClosed.length > 0 && D > 0)
      if (commitNowArmed && !decision.compact) {
        decision = {
          compact: true,
          rule: 'M',
          reason: 'main-commit-now',
          D,
          R,
        }
        state.lastDecision = decision
      }

      if (!decision.compact || config?.autoEngine === 'shadow') return decision
      if (decision.rule !== 'C' && decision.rule !== 'M' && !commitNowArmed && since < (config?.minIntervalRequests ?? DEFAULT_MIN_INTERVAL_REQUESTS)) return { ...decision, compact: false, skipped: 'interval' }

      const effectiveAutoDigestMode = config?.autoDigestMode || 'auto'
      let autoSummarySpec = '@auto'
      let autoOriginSpec = undefined
      let autoTopicsSpec = undefined
      if (compClosed.length > 0 && ledgerBundle.healedLedgerSpans.length > 0) {
        const matchedSpans = ledgerBundle.healedLedgerSpans.filter(
          (s) => compClosed.some((t) => t >= Number(s.fromTurn) && t <= Number(s.toTurn)),
        )
        if (matchedSpans.length > 0) {
          const coveredSet = new Set()
          for (const t of compClosed) {
            if (matchedSpans.some((s) => Number(s.fromTurn) <= t && Number(s.toTurn) >= t)) coveredSet.add(t)
          }
          const uncoveredTurns = compClosed.filter((t) => !coveredSet.has(t))
          const joinedMain = [...new Set(matchedSpans.map((s) => s.summary.trim()).filter(Boolean))].join('；')
          const mergedTopics = [...new Set(matchedSpans.flatMap((s) => Array.isArray(s.topics) ? s.topics : []))].slice(0, 3)
          if (mergedTopics.length > 0) autoTopicsSpec = mergedTopics
          if (uncoveredTurns.length === 0) {
            autoSummarySpec = joinedMain
            autoOriginSpec = 'main'
          } else if (effectiveAutoDigestMode === 'sealed') {
            autoSummarySpec = `${joinedMain}；[待主模型回填 turns:${formatTurnsLabel(uncoveredTurns)}: 请在下次本就要调用工具的轮次顺手传 turns:"auto" 调 context_compact 覆写为 origin:main（纯问答轮勿单调）]`
            autoOriginSpec = 'pending'
          } else {
            autoSummarySpec = `@auto: ${joinedMain}`
            autoOriginSpec = 'mixed'
          }
        } else if (effectiveAutoDigestMode === 'sealed') {
          autoSummarySpec = '[待主模型回填: 请在下次本就要调用工具的轮次顺手传 turns:"auto" 调 context_compact 覆写为 origin:main（纯问答轮勿单调）]'
          autoOriginSpec = 'pending'
        }
      } else if (effectiveAutoDigestMode === 'sealed') {
        autoSummarySpec = '[待主模型回填: 请在下次本就要调用工具的轮次顺手传 turns:"auto" 调 context_compact 覆写为 origin:main（纯问答轮勿单调）]'
        autoOriginSpec = 'pending'
      }

      let plan
      try {
        plan = planSpanCompaction(session, ctx.tokenMeter, {
          from: 'auto',
          to: 'auto',
          summary: autoSummarySpec,
          ...(autoOriginSpec ? { origin: autoOriginSpec } : {}),
          ...(autoTopicsSpec ? { topics: autoTopicsSpec } : {}),
        }, 1, config)
      } catch (planErr) {
        const msg = planErr instanceof Error ? planErr.message : String(planErr)
        if (/not smaller than shadowed range|below minimum threshold|nothing to compact|no compactable/i.test(msg)) {
          state.lastDecision = { ...decision, compact: false, skipped: 'span-too-small' }
          return state.lastDecision
        }
        throw planErr
      }
      const committed = commitSpanCompaction(session, ctx.tokenMeter, plan, config)
      disarmCommitNowSync()
      state.failures?.delete?.('auto')
      state.lastAutoAtRequest = state.requests
      markAutoCompactSample(session, logInfo.openTurn ?? logInfo.lastTurn)
      if (D > 0) {
        const after = ctx.tokenMeter.measure(session).surfaceTokens ?? 0
        const rho = Math.min(1, Math.max(0.01, (D - Math.max(0, D - (surfaceTokens - after))) / D))
        state.rhoEwma = 0.3 * rho + 0.7 * state.rhoEwma
      }
      maybeCoalesceSummaries(session, extra)
      return { ...decision, committed: true, compactionId: committed?.compactionId }
    } catch (err) {
      const fails = noteAutoFailure(session)
      if (fails >= DEFAULT_MAX_FLUSH_RETRIES) {
        disarmCommitNowSync(true)
      }
      try { ctx.logger?.('context-compact')?.warn?.(`auto engine skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
      return { skipped: 'error' }
    } finally {
      state.compacting = false
      if (epoch) epoch.compacting = false
    }
  }
  function maybeCoalesceSummaries(session, extra = {}) {
    if (config?.autoCoalesce !== true || !session?.surface?.nodes) return { skipped: 'disabled' }
    if (!isAgyAutoCompactEnabled(session, config, extra) && isPassthroughAutoCompactSkipped(session, config, extra)) {
      return { skipped: 'passthrough-provider', provider: resolveSessionProvider(session, extra) }
    }
    if (!pmwOpenNow(session)) return { skipped: 'pmw-closed' }
    const events = getAllEvents(session)
    const logInfo = inspectSessionLog(session)
    const frontier = summaryFrontierIndex(session)
    const blocks = []
    for (let i = 0; i < frontier; i++) {
      const seq = session.surface.nodes[i]
      const ev = events[seq]
      if (!isSummaryCheckpointEvent(ev)) continue
      const text = extractSummaryText(ev)
      // C-24: strip Timeline rows; recallTags come from the unstripped text.
      const summarySeq = ev.sourceEventSeqs?.[1]
      const summaryEvent = events[summarySeq]?.type === 'compaction/summary' ? events[summarySeq] : null
      const nt = resolveSurfaceNodeTurns(session, seq, logInfo)
      const leafMin = nt.leafSeqs[0] ?? seq
      const leafMax = nt.leafSeqs.at(-1) ?? seq
      const sortedTurns = [...nt.turns].sort((a, b) => a - b)
      // C-11: level from metadata first; text fallback anchored, never includes().
      const afterHeader = text.replace(COMPACT_HEADER_TOKEN_RE, '').trim()
      const level = summaryEvent?.data?.level
        ?? ((afterHeader.startsWith('[epoch L1 ·') || (afterHeader.startsWith('<compacted-summary>') && afterHeader.replace(/^<compacted-summary>\s*/, '').startsWith('[epoch L1 ·'))) ? 'L1' : 'L0')
      blocks.push({
        seq,
        text,
        tokens: Math.ceil(text.length / 4),
        level,
        recallTags: extractRecallTags(text),
        spanStart: leafMin,
        spanEnd: leafMax,
        turns: formatTurnsLabel(sortedTurns),
        topics: resolveCheckpointTopics(session, ev, events, logInfo, config, summaryEvent),
      })
    }
    const tokens = blocks.reduce((sum, block) => sum + block.tokens, 0)
    if (blocks.length <= DEFAULT_COALESCE_BLOCKS && tokens <= DEFAULT_COALESCE_TOKENS) return { skipped: 'under-threshold' }
    const l1FramingReserve = DEFAULT_COALESCE_BLOCKS * 95
    const coalesceMaxTokens = Math.max(1000, DEFAULT_COALESCE_TOKENS - l1FramingReserve)
    const coalesced = coalesceSummaryBlocks(blocks, { maxBlocks: DEFAULT_COALESCE_BLOCKS, maxTokens: coalesceMaxTokens })
    if (!coalesced.changed) return { skipped: 'idempotent' }
    try {
      // C-25: commit one checkpoint per coalesced L1 group; keepL0 tail untouched.
      const l1Blocks = coalesced.blocks.filter((b) => b.level === 'L1')
      if (!l1Blocks.length) return { skipped: 'no-groups' }
      let committedGroups = 0
      for (const group of l1Blocks) {
        const memberSeqs = Array.isArray(group.memberSeqs) ? group.memberSeqs : []
        const headSeqs = memberSeqs.length ? memberSeqs : [group.seq].filter(Boolean)
        if (!headSeqs.length) continue
        // A group must be a run of adjacent surface indices that are all summary checkpoints.
        const surfaceNodes = session.surface.nodes
        const firstIdx = surfaceNodes.indexOf(headSeqs[0])
        const lastIdx = surfaceNodes.indexOf(headSeqs.at(-1))
        if (firstIdx < 0 || lastIdx < firstIdx) continue
        let contiguous = true
        for (let k = firstIdx; k <= lastIdx; k++) {
          if (!isSummaryCheckpointEvent(events[surfaceNodes[k]]) || !headSeqs.includes(surfaceNodes[k])) { contiguous = false ; break }
        }
        if (!contiguous) continue
        const turns = group.turns || blocks.filter((b) => headSeqs.includes(b.seq)).flatMap((b) => (b.turns || '').split(',')).filter(Boolean).join(',')
        const summaryText = stripSummaryWrapper(String(group.text ?? ''))
        if (!summaryText) continue
        const plan = planSpanCompaction(session, ctx.tokenMeter, {
          from: headSeqs.length ? `turn:${Math.min(...headSeqs.map((s) => logInfo.eventTurnMap.get(s) ?? 1))}` : 'auto',
          to: headSeqs.length ? `turn:${Math.max(...headSeqs.map((s) => logInfo.eventTurnMap.get(s) ?? 1))}` : 'auto',
          shadowedCheckpointSeqs: headSeqs,
          summary: summaryText,
          mergeSummaries: true,
          topics: Array.isArray(group.topics) ? group.topics : undefined,
        }, 1, config)
        commitSpanCompaction(session, ctx.tokenMeter, plan, config)
        committedGroups++
        // C-25: stop after the first failed commit (planSpanCompaction throws above).
      }
      if (!committedGroups) return { skipped: 'no-committed-groups' }
      return { coalesced: true, tags: coalesced.tags, committedGroups }
    } catch (err) {
      try { ctx.logger?.('context-compact')?.warn?.(`coalesce skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
      return { skipped: 'error' }
    }
  }
  function getBgRetryDelayMs(retryCount = 1) {
    const idx = Math.max(0, Math.min(AGY_BG_RETRY_BACKOFF_MS.length - 1, (Number(retryCount) || 1) - 1))
    const baseFirst = configuredPositive(config, 'agyBgBusyRetryMs', 60_000)
    const scale = baseFirst / 60_000
    return Math.max(10, Math.round(AGY_BG_RETRY_BACKOFF_MS[idx] * scale))
  }

  function hasActionableAgyBgWork(session) {
    if (!session || typeof session !== 'object' || isChildWorkerSession(session, ctx) || isRpSessionExempt(session)) {
      return false
    }
    const logInfo = inspectSessionLog(session)
    const uncompactedMap = collectUncompactedClosedTurnTokens(session, logInfo)
    if (uncompactedMap.size === 0) return false
    const ledgerBundle = loadAgyMainSpans(session, config, resolveSessionConversationId(session))
    if (ledgerBundle.hasCommitNowFlag) return true
    const u = recoverUpstreamUsageIfNeeded(session, 0, logInfo)
    const uTok = Number(u?.contextPromptTokens) || 0
    if (!(uTok > 0) || u.atSeq <= logInfo._lastCompactionEndSeq) return false
    const tierCliffTokens = configuredPositive(config, 'agyTierCliffTokens', configuredPositive(config, 'tierCliffTokens', DEFAULT_AGY_TIER_CLIFF_TOKENS, true), true)
    if (tierCliffTokens > 0 && uTok >= tierCliffTokens) return true
    const coldFloor = configuredPositive(config, 'agyColdIndexedCutTokens', DEFAULT_AGY_COLD_INDEXED_CUT_TOKENS, true)
    if (uTok < coldFloor) return false
    const unindexedInfo = inspectAgyUnindexedTurns(session, logInfo, ledgerBundle, epochRecord(session))
    return !unindexedInfo.ledgerStale && unindexedInfo.unindexedClosedTurns === 0
  }

  function ensureBgDrainSubscription() {
    if (pluginDisposed) return
    const bridge = getActiveAgyBgBridge()
    if (!bridge || typeof bridge.subscribeBackgroundWorkDrained !== 'function') return
    if (subscribedBgBridge === bridge && typeof unsubBgDrain === 'function') return
    if (typeof unsubBgDrain === 'function') {
      try { unsubBgDrain() } catch {}
      unsubBgDrain = null
    }
    try {
      const unsub = bridge.subscribeBackgroundWorkDrained((drainedSid, reason) => {
        if (reason === 'agy-bg-compact-done') return
        if (pluginDisposed) return
        const session = resolveSessionBySid(drainedSid)
        if (!session || isRpSessionExempt(session) || isChildWorkerSession(session, ctx)) return
        if (!autoEngineOn(config?.autoEngine) || !isAgyAutoCompactEnabled(session, config)) return
        const sid = sessionIdOf(session) || String(drainedSid || '').trim()
        if (!sid) return
        const existingDrain = drainTimersBySession.get(session)
        if (existingDrain !== undefined) {
          clearTimeout(existingDrain)
          activeBgTimers.delete(existingDrain)
          drainTimersBySession.delete(session)
        }
        const debounceMs = configuredPositive(config, 'agyDrainDebounceMs', 1_500, true)
        const tDrain = setTimeout(() => {
          activeBgTimers.delete(tDrain)
          if (drainTimersBySession.get(session) === tDrain) {
            drainTimersBySession.delete(session)
          }
          if (pluginDisposed || inspectSessionLog(session).openTurn !== null || isChildWorkerSession(session, ctx)) return
          const curBridge = getActiveAgyBgBridge()
          if (!curBridge) return
          if (curBridge.getManualCompactBlockReason?.(sid) === 'busy') return
          if (hasBgPreCompactBridge(curBridge)) {
            if (curBridge.hasEligibleLiveSession(sid) !== true) return
            if (curBridge.canRunBackgroundPreCompact(sid) !== true) {
              if (hasActionableAgyBgWork(session)) {
                armAgyIdleCompactTimer(session, sid, getBgRetryDelayMs(1), 1)
              }
              return
            }
          }
          const res = considerAutoCompact(session, { trigger: 'relay-drained', now: Date.now() })
          if (
            res?.committed === true
            && res.handoffReady !== false
            && !sessionState(session, false)?.steerStripPending
            && hasBgPreCompactBridge(curBridge)
          ) {
            const oldIdle = idleTimersBySession.get(session)
            if (oldIdle !== undefined) {
              clearTimeout(oldIdle)
              activeBgTimers.delete(oldIdle)
              idleTimersBySession.delete(session)
            }
            void Promise.resolve(curBridge.scheduleBackgroundPreCompact({
              sessionId: sid,
              sessionObj: session,
              messages: deriveSurfaceMessagesForBgCompact(session),
              trigger: 'relay-drained',
              rule: res.rule,
              compactionId: res.compactionId,
            })).catch(() => {})
            return
          }
          if (res?.eligibleForColdIdle === true && hasBgPreCompactBridge(curBridge)) {
            const idleDelayMs = configuredPositive(config, 'agyIdleCompactDelayMs', DEFAULT_AGY_IDLE_COMPACT_DELAY_MS)
            armAgyIdleCompactTimer(session, sid, idleDelayMs, 0)
          }
        }, debounceMs)
        tDrain.unref?.()
        activeBgTimers.add(tDrain)
        drainTimersBySession.set(session, tDrain)
      })
      subscribedBgBridge = bridge
      unsubBgDrain = typeof unsub === 'function' ? unsub : (() => {})
    } catch {}
  }
  ensureBgDrainSubscription()

  ctx.on('agent/before-request', async function (payload, next) {
    try {
      ensureBgDrainSubscription()
      const agent = payload?.agent ?? this?.agent
      try { syncPresetCompactionTakeover(agent) } catch {}
      const session = agent?.session
      const rpMode = session ? rpExemptionMode(session) : 'none'
      if (rpMode !== 'none') {
        if (rpMode === 'offline-rp-safe') warnOfflineRpOnce(session, 'agent/before-request', ctx.logger?.('context-compact'))
        return next()
      }
      if (session) {
        rememberKnownSession(session)
        clearSessionBgCompactTimers(session)
        stampRequestClock(session)
      }
      const extra = { agent, provider: payload?.provider, request: payload?.request }
      const isAgyProvider = Boolean(session && resolveSessionProvider(session, extra) === 'antigravity')
      if (session && isAgyProvider) {
        const logInfoReq = inspectSessionLog(session)
        const uNow = epochRecord(session)?.upstreamUsage?.contextPromptTokens
          || recoverUpstreamUsageIfNeeded(session, 0, logInfoReq)?.contextPromptTokens
          || 0
        const stReq = sessionState(session)
        const compEndSeqReq = logInfoReq._lastCompactionEndSeq ?? -1
        if (stReq.lastFlushedTailSteerCompSeq !== compEndSeqReq) {
          stReq.lastFlushedTailSteerMs = 0
          stReq.lastFlushedTailSteerCompSeq = compEndSeqReq
        }
        const latestTailSteerMs = latestTailSteerMsSinceSeq(session, compEndSeqReq)
        const needsTailSteerFlush = latestTailSteerMs > 0 && latestTailSteerMs > (stReq.lastFlushedTailSteerMs || 0)
        if (
          (uNow >= DEFAULT_AGY_COLD_INDEXED_CUT_TOKENS || needsTailSteerFlush)
          && typeof ctx?.sessions?.flush === 'function'
        ) {
          try {
            await ctx.sessions.flush(session)
            if (needsTailSteerFlush) {
              stReq.lastFlushedTailSteerMs = latestTailSteerMs
            }
          } catch {}
        }
        const isLiteralSlashTurn = Boolean(
          config?.passthroughSkipAutoCompact !== true
          && !isChildWorkerSession(session, ctx)
          && isLiteralSlashCompactOpenTurn(session, logInfoReq),
        )
        if (!isLiteralSlashTurn && !isChildWorkerSession(session, ctx) && stReq.steerStripPending) {
          const reqConvId = resolveSessionConversationId(session, extra)
          const reqBundle = loadAgyMainSpans(session, config, reqConvId)
          retryPendingSteerStrip(session, reqBundle, ctx.logger?.('context-compact'), config)
        }
        // §2.4.1 Step 1 + Stage 38.3 §C.2.2: Literal "/compact" zero-threshold pre-archive before _runTurnInner
        if (isLiteralSlashTurn) {
          const resolvedConversationId = resolveSessionConversationId(session, extra)
          const measurement = ctx.tokenMeter.measure(session)
          const priced = new Map((measurement.nodes || []).map((n) => [n.seq, nodeTokens(n)]))
          const uncompactedTurnTokens = collectUncompactedClosedTurnTokens(session, logInfoReq, priced)
          const uncompactedClosed = [...uncompactedTurnTokens.keys()].sort((a, b) => a - b)
          let ledgerBundle = loadAgyMainSpans(session, config, resolvedConversationId)
          const epoch = epochRecord(session)
          let slashCleanRes = { ok: true, stripped: false, ledgerBundle, unindexedInfo: null }
          if (
            ledgerBundle
            && (uncompactedClosed.length > 0 || config?.autoEngine !== 'shadow' || Boolean(sessionState(session, false)?.steerStripPending))
          ) {
            slashCleanRes = ensureSteerFrontierCleanBeforeCommit(
              session,
              logInfoReq,
              ledgerBundle,
              epoch,
              config,
              ctx.logger?.('context-compact'),
              'literal /compact',
            )
            ledgerBundle = slashCleanRes.ledgerBundle
          }
          if (!slashCleanRes.ok) {
            try {
              ctx.logger?.('context-compact')?.warn?.(
                `[stage38.3] literal /compact pre-archive blocked (${slashCleanRes.reason}; fail-closed)`,
              )
            } catch {}
            return next()
          }
          const bridge = getActiveAgyBgBridge()
          const sid = sessionIdOf(session)
          const supportsDeferredUrgentArm = Boolean(bridge && typeof bridge.armUrgentForegroundCompact === 'function')
          const canSync = bridge?.canSyncCompactionOnNextTurn
            ? bridge.canSyncCompactionOnNextTurn(sid, {
                urgent: true,
                respectRelay: false,
                ...(supportsDeferredUrgentArm ? { deferArmUrgent: true } : {}),
              }) !== false
            : true
          if (canSync) {
            if (uncompactedClosed.length === 0) {
              if (supportsDeferredUrgentArm && sid) {
                try {
                  bridge.armUrgentForegroundCompact(sid, { session })
                } catch {}
              }
            } else {
              const effectiveHealedSpans = (config?.autoEngine === 'shadow' && slashCleanRes.stripped && slashCleanRes.strippedRange)
                ? stripRangeFromSpanList(
                    ledgerBundle?.healedLedgerSpans || [],
                    slashCleanRes.strippedRange.from,
                    slashCleanRes.strippedRange.to,
                    {
                      maxUpdatedAtMs: slashCleanRes.strippedRange.steerMs,
                      fallbackUpdatedAtMs: Number(ledgerBundle?.ledgerUpdatedAtMs) || 0,
                    },
                  ).spans
                : (ledgerBundle?.healedLedgerSpans || [])
              const upstreamShadowed = uNow > 0
                ? Math.max(1, Math.round(uNow - (epoch.agyBaselineTokens || DEFAULT_AGY_BASELINE_TOKENS)))
                : 0
              const segRes = commitSegmentedAgySpans(session, ctx.tokenMeter, {
                compClosed: uncompactedClosed,
                healedLedgerSpans: effectiveHealedSpans,
                uncompactedTurnTokens,
                upstreamShadowedTokens: upstreamShadowed,
                autoDigestMode: config?.autoDigestMode || 'sealed',
                config,
              })
              if (segRes.committedList.length > 0) {
                if (supportsDeferredUrgentArm && sid) {
                  try {
                    bridge.armUrgentForegroundCompact(sid, { session })
                  } catch {}
                }
                const lastClosedBeforeSlash = uncompactedClosed.at(-1) || segRes.lastCommittedToTurn || 0
                epoch.pendingDshCompactedTurn = Math.max(epoch.pendingDshCompactedTurn || 0, segRes.lastCommittedToTurn)
                epoch.pendingAgyUpstreamTurn = Math.max(epoch.pendingAgyUpstreamTurn || 0, lastClosedBeforeSlash)
                epoch.pendingAgyCompactedTurn = epoch.pendingAgyUpstreamTurn
                if (typeof segRes.lastEndEventSeq === 'number' && segRes.lastEndEventSeq >= 0) {
                  epoch._v383HydratedCompSeq = segRes.lastEndEventSeq
                }
                epoch.lastTurnPostCompactGrowth = null
                const stSlash = sessionState(session)
                stSlash.staleLedger = null
                stSlash.steerStripPending = null
                stSlash.pendingDeferredAutoCompact = false
                ledgerBundle?.disarmCommitNowSync?.()
                clearSessionBgCompactTimers(session)
                if (typeof ctx?.sessions?.flush === 'function') {
                  try { await ctx.sessions.flush(session) } catch {}
                }
              }
            }
          }
          return next()
        }
      }
      if (session && isAgyAutoCompactEnabled(session, config, extra)) {
        considerAutoCompact(session, {
          ...extra,
          trigger: 'before-request',
          emergencyOnly: resolveEffectiveEmergencyOnly(),
        })
        return next()
      }
      if (session && isPassthroughAutoCompactSkipped(session, config, extra)) return next()
      considerAutoCompact(session, { ...extra, trigger: 'before-request' })
      maybeCoalesceSummaries(session, extra)
      applyRecallPmwEvict(session)
      // v5 C-38: PMW-open rolling digest fold (commitResultCompaction, never in-place).
      if (session && config?.recallRollingDigest === true && pmwOpenNow(session)) {
        try { evictConsumedRecallResults(session, 'pmw-open') } catch {}
      }
    } catch {}
    return next()
  }, { prepend: true })

  ctx.on('agent/request', async function (payload, next) {
    const resolved = await next()
    try {
      const session = (payload?.agent ?? this?.agent)?.session
      if (session && resolved?.provider) noteLiveSessionProvider(session, resolved.provider)
    } catch {}
    return resolved
  }, { prepend: true })

  ctx.on('agent/turn-stopping', function (payload) {
    const signal = payload?.signal
    if (signal?.aborted) return
    const agent = payload?.agent ?? this?.agent
    const session = agent?.session
    if (!session) return
    const rpMode = rpExemptionMode(session)
    if (rpMode !== 'none') {
      if (rpMode === 'offline-rp-safe') warnOfflineRpOnce(session, 'agent/turn-stopping', ctx.logger?.('context-compact'))
      return
    }
    const q = stagedBySession.get(session)
    sessionState(session).lastFlushMinIndex = undefined
    if (q && (q.spans.length > 0 || q.results.size > 0)) {
      // The kernel emits turn-stopping after tool/result and step/end; this is
      // the earliest safe checkpoint boundary for conclude_turn.
      scheduleBoundaryFlush(session, payload?.turn ?? inspectSessionLog(session).openTurn)
    }
    if (!signal?.aborted && !isPassthroughAutoCompactSkipped(session, config, { agent })) {
      autoCompactClosingTurnResults(session, payload?.turn ?? inspectSessionLog(session).openTurn, { agent })
    }
  })

  ctx.on('agent/pre-step', async function (payload, next) {
    try {
      const agent = payload?.agent ?? this?.agent
      try { syncPresetCompactionTakeover(agent) } catch {}
      const session = agent?.session
      if (!session || payload?.signal?.aborted) return next()
      const rpMode = rpExemptionMode(session)
      if (rpMode !== 'none') {
        if (rpMode === 'offline-rp-safe') warnOfflineRpOnce(session, 'agent/pre-step', ctx.logger?.('context-compact'))
        return next()
      }
      if (isAgyAutoCompactEnabled(session, config, { agent })) {
        clearSessionBgCompactTimers(session)
        stampRequestClock(session)
        // §4.5.2: Child worker sessions maintain 0 compaction in agent/pre-step
        if (isChildWorkerSession(session, ctx)) {
          return next()
        }
        const contextWindow = session.requestContext?.()?.contextWindow
        const ratio = configuredPositive(config, 'hardWatermarkRatio', DEFAULT_HARD_WATERMARK_RATIO)
        const logInfo = inspectSessionLog(session)
        let forceCliff = false
        if (!logInfo.unmatchedCompactionStart && contextWindow && contextWindow > 0 && ratio > 0) {
          try {
            const localTokens = ctx.tokenMeter.measure(session).totalTokens
            const u = recoverUpstreamUsageIfNeeded(session, localTokens, logInfo)
            const effectiveTokens = Math.max(localTokens, Number(u?.contextPromptTokens) || 0)
            if (effectiveTokens / contextWindow >= ratio) {
              forceCliff = true
            }
          } catch {}
        }
        considerAutoCompact(session, {
          agent,
          trigger: 'pre-step',
          emergencyOnly: resolveEffectiveEmergencyOnly(),
          ...(forceCliff ? { forceCliff: true } : {}),
        })
        return next()
      }
      if (isPassthroughAutoCompactSkipped(session, config, { agent })) return next()
      if (isMainSession(session, ctx)) {
        try { sanitizeSessionHistory(session) } catch {}
        try { sanitizeSummaryArchives() } catch {}
      }
      try { scrubOrphanAssistantMessages(session) } catch {}
      // C-41: recall fold first, in its own try/catch; an error must not skip the watermark check.
      if (config?.recallRollingDigest === true) {
        try {
          const openTurn = inspectSessionLog(session).openTurn
          if (openTurn !== null) evictConsumedRecallResults(session, 'pre-step')
        } catch {}
      }
      if (!isMainSession(session, ctx)) {
        try { evictWorkerTailSpills(session, 'pre-step', { tokenMeter: ctx.tokenMeter }, ctx) } catch (err) {
          try { ctx.logger?.('context-compact')?.warn?.(`worker tail spill skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
        }
      }
      const contextWindow = session.requestContext?.()?.contextWindow
      const ratio = configuredPositive(config, 'hardWatermarkRatio', DEFAULT_HARD_WATERMARK_RATIO)
      if (!contextWindow || contextWindow <= 0 || ratio <= 0 || ctx.tokenMeter.measure(session).totalTokens / contextWindow < ratio) return next()
      if (inspectSessionLog(session).unmatchedCompactionStart) return next()
      const result = runHardCompaction(session, ctx.tokenMeter, config)
      try {
        ctx.logger?.('context-compact')?.info?.(`hard watermark: ${result.beforeTokens} -> ${result.afterTokens} tokens; archived ${result.resultCount} result(s), ${result.spanCount} closed-turn span(s)`)
      } catch {}
    } catch (err) {
      console.warn(`[dsh-context-compact] hard watermark: ${err?.stack || err}`)
      try { ctx.logger?.('context-compact')?.warn?.(`hard watermark skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
    }
    return next()
  }, { prepend: true })

  ctx.on('agent/request-error', async function (payload, next) {
    try {
      if (payload?.failure?.code !== 'CONTEXT_WINDOW_EXCEEDED' || payload?.signal?.aborted || config?.overflowRescue === false) return next()
      const agent = payload?.agent ?? this?.agent
      const session = agent?.session
      if (!session) return next()
      const rpMode = rpExemptionMode(session)
      if (rpMode === 'active-exempt') return next()
      if (rpMode === 'offline-rp-safe') {
        warnOfflineRpOnce(session, 'agent/request-error(CONTEXT_WINDOW_EXCEEDED)', ctx.logger?.('context-compact'))
      }
      if (resolveSessionProvider(session, { agent }) === 'antigravity') return next()
      const key = `${payload?.turn ?? ''}:${payload?.step ?? ''}`
      let agents = overflowSessionAgents.get(session)
      if (!agents) overflowSessionAgents.set(session, agents = new Set())
      agents.add(agent)
      const retries = overflowStepKeys.get(agent) === key ? (overflowRetries.get(agent) ?? 0) : 0
      const maxRetries = Math.max(0, Math.floor(configuredPositive(config, 'overflowMaxRetries', DEFAULT_OVERFLOW_MAX_RETRIES, true)))
      if (retries >= maxRetries) return next()
      const beforeGeneration = session.surface.replaceGeneration
      const beforeTokens = ctx.tokenMeter.measure(session).totalTokens
      const result = runHardCompaction(session, ctx.tokenMeter, {
        ...config,
        hardKeepRecentSteps: 1,
        hardTargetRatio: DEFAULT_OVERFLOW_TARGET_RATIO,
        forceSpan: true,
        allowMissingContextWindow: true,
      })
      const afterTokens = ctx.tokenMeter.measure(session).totalTokens
      overflowStepKeys.set(agent, key)
      overflowRetries.set(agent, retries + 1)
      try { ctx.logger?.('context-compact')?.info?.(`overflow rescue: ${beforeTokens} -> ${afterTokens} tokens; archived ${result.resultCount} result(s), ${result.spanCount} span(s)`) } catch {}
      if (session.surface.replaceGeneration > beforeGeneration && afterTokens < beforeTokens) return { kind: 'retry' }
    } catch (err) {
      try { ctx.logger?.('context-compact')?.warn?.(`overflow rescue skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
    }
    return next()
  })

  function armAgyIdleCompactTimer(session, sid, delayMs, retryCount = 0) {
    if (pluginDisposed || !session || !sid || isChildWorkerSession(session, ctx)) return
    const existing = idleTimersBySession.get(session)
    if (existing !== undefined) {
      clearTimeout(existing)
      activeBgTimers.delete(existing)
      idleTimersBySession.delete(session)
    }
    const safeDelayMs = Math.max(0, Number(delayMs) || 0)
    const timer = setTimeout(() => {
      activeBgTimers.delete(timer)
      if (idleTimersBySession.get(session) === timer) {
        idleTimersBySession.delete(session)
      }
      if (pluginDisposed || inspectSessionLog(session).openTurn !== null || isChildWorkerSession(session, ctx)) return
      const bridge = getActiveAgyBgBridge()
      if (!hasBgPreCompactBridge(bridge) || bridge.hasEligibleLiveSession(sid) !== true) return

      // §3.2.4: Exponential backoff [60s, 120s, 180s, 300s...] up to 12 retries (~45min)
      if (bridge.canRunBackgroundPreCompact(sid) !== true) {
        if (retryCount < MAX_AGY_BG_BUSY_RETRIES && hasActionableAgyBgWork(session)) {
          armAgyIdleCompactTimer(session, sid, getBgRetryDelayMs(retryCount + 1), retryCount + 1)
        }
        return
      }

      const idleRes = considerAutoCompact(session, { trigger: 'idle-timer', now: Date.now() })
      if (
        idleRes?.committed === true
        && idleRes.handoffReady !== false
        && !sessionState(session, false)?.steerStripPending
      ) {
        void Promise.resolve(bridge.scheduleBackgroundPreCompact({
          sessionId: sid,
          sessionObj: session,
          messages: deriveSurfaceMessagesForBgCompact(session),
          trigger: 'idle-timer',
          rule: idleRes.rule,
          compactionId: idleRes.compactionId,
        })).catch(() => {})
        return
      }
      // §4.2.3: Only re-arm remaining 600s cold idle window when eligibleForColdIdle === true (140k..179k indexed)
      if (idleRes?.eligibleForColdIdle === true) {
        const idleTargetMs = configuredPositive(config, 'agyIdleCompactDelayMs', DEFAULT_AGY_IDLE_COMPACT_DELAY_MS)
        const nowIdleMs = Date.now()
        const rawEndMs = Number(sessionState(session).lastTurnEndMs ?? sessionState(session).lastCompletionMs)
        const lastEndMs = Number.isFinite(rawEndMs) && rawEndMs > 0 ? Math.min(rawEndMs, nowIdleMs) : 0
        const elapsedMs = Math.max(safeDelayMs, lastEndMs > 0 ? Math.max(0, nowIdleMs - lastEndMs) : 0)
        const marginMs = Math.min(2_000, Math.floor(idleTargetMs / 4))
        const minRemainingMs = Math.min(5_000, Math.max(10, Math.floor(idleTargetMs * 0.05)))
        if (elapsedMs < idleTargetMs - marginMs) {
          armAgyIdleCompactTimer(session, sid, Math.max(minRemainingMs, idleTargetMs - elapsedMs), 0)
        }
      }
    }, safeDelayMs)
    timer.unref?.()
    activeBgTimers.add(timer)
    idleTimersBySession.set(session, timer)
  }

  ctx.on('session/event', (session, event) => {
    if (session) rememberKnownSession(session)
    if (event?.type === 'turn/start') {
      clearSessionBgCompactTimers(session)
    }
    if (event?.type === 'request/context' || event?.type === 'request/header') {
      liveProviderBySession.delete(session)
    }
    try {
      const usage = event?.data?.usage || event?.data?.chunk?.usage
      if (usage) {
        const logInfoForUsage = inspectSessionLog(session)
        const evTurn = Number(event?.data?.turn ?? event?.turn) || logInfoForUsage.openTurn || 0
        noteUsageCalibration(session, usage, ctx.tokenMeter.measure(session).totalTokens, typeof event?.seq === 'number' ? event.seq : undefined, {
          turn: evTurn,
          minCompSeq: logInfoForUsage._lastCompactionEndSeq,
        })
      }
    } catch {}
    const st = sessionState(session)
    if (event.type === 'assistant/message') {
      st.lastCompletionMs = event.data?.time ?? event.time ?? Date.now()
      for (const agent of overflowSessionAgents.get(session) ?? []) {
        overflowRetries.delete(agent)
        overflowStepKeys.delete(agent)
      }
    }
    if (event.type !== 'turn/end') return
    ensureBgDrainSubscription()
    st.closedTurn = event.data?.turn ?? inspectSessionLog(session).lastTurn
    st.abnormal = event.data?.reason?.kind !== 'completed'
    const rawTurnEndTime = Number(event.data?.time ?? event.time)
    st.lastTurnEndMs = Number.isFinite(rawTurnEndTime) && rawTurnEndTime > 0 ? rawTurnEndTime : Date.now()
    if (isRpSessionExempt(session)) return
    // session.append is notifying observers with entry.appending=true. Zero
    // writes here; a microtask runs after commit and before the next turn.
    if (st.abnormal) {
      const q = stagedBySession.get(session)
      const hasStaged = Boolean(q && (q.spans.length > 0 || q.results.size > 0))
      if (hasStaged || !isPassthroughAutoCompactSkipped(session, config)) {
        scheduleBoundaryFlush(session, st.closedTurn)
      }
      return
    }
    // Stage 38 §4.2 & §4.5: Fail-Closed post-turn Rule W / Rule M / Rule C & gated 600s Rule A-indexed-cold
    if (pluginDisposed || !autoEngineOn(config?.autoEngine) || !isAgyAutoCompactEnabled(session, config)) return
    if (isChildWorkerSession(session, ctx)) return
    const bgBridge = getActiveAgyBgBridge()
    const sid = sessionIdOf(session)
    if (!hasBgPreCompactBridge(bgBridge) || !sid || bgBridge.hasEligibleLiveSession(sid) !== true) return

    clearSessionBgCompactTimers(session)
    const t0 = setTimeout(() => {
      activeBgTimers.delete(t0)
      if (postTurnTimersBySession.get(session) === t0) {
        postTurnTimersBySession.delete(session)
      }
      if (pluginDisposed || inspectSessionLog(session).openTurn !== null || isChildWorkerSession(session, ctx)) return
      const bridge = getActiveAgyBgBridge()
      if (!hasBgPreCompactBridge(bridge) || bridge.hasEligibleLiveSession(sid) !== true) return

      if (bridge.canRunBackgroundPreCompact(sid) !== true) {
        if (hasActionableAgyBgWork(session)) {
          armAgyIdleCompactTimer(session, sid, getBgRetryDelayMs(1), 1)
        }
        return
      }

      const res = considerAutoCompact(session, { trigger: 'turn-end', now: Date.now() })
      if (
        res?.committed === true
        && res.handoffReady !== false
        && !sessionState(session, false)?.steerStripPending
      ) {
        void Promise.resolve(bridge.scheduleBackgroundPreCompact({
          sessionId: sid,
          sessionObj: session,
          messages: deriveSurfaceMessagesForBgCompact(session),
          trigger: 'turn-end',
          rule: res.rule,
          compactionId: res.compactionId,
        })).catch(() => {})
        return
      }
      // §4.2.3: Only arm 600s idle timer when eligibleForColdIdle === true (140k..179k indexed & !ledgerStale)
      if (res?.eligibleForColdIdle === true) {
        const idleDelayMs = configuredPositive(config, 'agyIdleCompactDelayMs', DEFAULT_AGY_IDLE_COMPACT_DELAY_MS)
        armAgyIdleCompactTimer(session, sid, idleDelayMs, 0)
      }
    }, 0)
    t0.unref?.()
    activeBgTimers.add(t0)
    postTurnTimersBySession.set(session, t0)
  })

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'context-compact:guidance',
    order: 85,
    text: COMPACT_SYSTEM_RULE,
  }), '@dsh-external/dsh-context-compact: systemPrompt.section')

  function renderDirectoryContext(session) {
    // 同一请求的大块目录与水位提醒共享一次 surface 测量，避免重复扫描整段会话。
    const sharedMeter = { measure: (s) => measureSessionCached(s, ctx.tokenMeter) }
    const q = stagedBySession.get(session)
    const st = sessionState(session)
    const lastCompletion = st.lastCompletionMs ?? inspectFreeRideWindow(session, inspectSessionLog(session)).latestModelRequestTime
    const idleMs = Date.now() - (lastCompletion ?? Date.now())
    if (q && (q.spans.length || q.results.size) && (st.abnormal || idleMs >= DEFAULT_PIGGYBACK_IDLE_MS)) {
      boundaryFlush(session, 'next-prompt', st.closedTurn)
      st.abnormal = false
    }
    // 未达水位不输出目录/占用快照；达水位后整段文本按 compaction 周期锁存。
    const hint = buildSoftWatermarkHint(session, sharedMeter, config)
    if (!hint) return ''
    const dir = buildLargeBlocksDirectory(session, sharedMeter, config)
    return [dir, hint].filter(Boolean).join('\n')
  }

  ctx.on('system-prompt/assemble', async function (_assembly, context, next) {
    const session = context?.agent?.session ?? context?.session
    const rpExempt = session ? isRpSessionExempt(session) : false
    const wasSkipped = session ? (rpExempt || isPassthroughAutoCompactSkipped(session, config, { agent: context?.agent, variables: context?.variables })) : false
    const assembled = await next()
    if (!session || !assembled || typeof assembled !== 'object') return assembled
    try {
      const agentModelProvider = normalizeProviderName(context?.agent?.model?.current?.()?.provider)
      const assembledVarProvider = normalizeProviderName(assembled?.variables?.provider)
      const liveProvider = agentModelProvider || assembledVarProvider
      if (liveProvider) noteLiveSessionProvider(session, liveProvider)
      const nowRpExempt = isRpSessionExempt(session)
      if (nowRpExempt) {
        let changed = false
        let nextContexts = assembled.contexts
        let nextSections = assembled.sections
        if (Array.isArray(assembled.contexts)) {
          const filteredCtx = assembled.contexts.filter((entry) => entry?.name !== 'context-compact:directory')
          if (filteredCtx.length !== assembled.contexts.length) {
            nextContexts = filteredCtx
            changed = true
          }
        }
        if (Array.isArray(assembled.sections)) {
          const filteredSec = assembled.sections.filter((entry) => entry?.name !== 'context-compact:guidance')
          if (filteredSec.length !== assembled.sections.length) {
            nextSections = filteredSec
            changed = true
          }
        }
        if (changed) {
          return { ...assembled, contexts: nextContexts, sections: nextSections }
        }
        return assembled
      }
      const effectiveVariables = liveProvider
        ? { ...(assembled?.variables && typeof assembled.variables === 'object' ? assembled.variables : {}), provider: liveProvider }
        : assembled?.variables
      const nowSkipped = isPassthroughAutoCompactSkipped(session, config, { agent: context?.agent, variables: effectiveVariables })
      if (!Array.isArray(assembled.contexts)) return assembled
      if (nowSkipped) {
        const filtered = assembled.contexts.filter((entry) => entry?.name !== 'context-compact:directory')
        if (filtered.length !== assembled.contexts.length) {
          return { ...assembled, contexts: filtered }
        }
      } else if (wasSkipped) {
        const idx = assembled.contexts.findIndex((entry) => entry?.name === 'context-compact:directory')
        if (idx >= 0 && !assembled.contexts[idx]?.text) {
          const rendered = renderDirectoryContext(session)
          if (rendered) {
            const contexts = assembled.contexts.slice()
            contexts[idx] = { ...contexts[idx], text: rendered }
            return { ...assembled, contexts }
          }
        }
      }
    } catch {}
    return assembled
  }, { prepend: true })

  ctx.effect(() => ctx.systemPrompt.context({
    name: 'context-compact:directory',
    order: 85,
    text: (context) => {
      const session = context?.agent?.session ?? context?.session
      if (!session) return ''
      try {
        if (isRpSessionExempt(session)) return ''
        const liveProv = normalizeProviderName(context?.agent?.model?.current?.()?.provider)
        const effVars = liveProv
          ? { ...(context?.variables && typeof context.variables === 'object' ? context.variables : {}), provider: liveProv }
          : context?.variables
        if (isPassthroughAutoCompactSkipped(session, config, { agent: context?.agent, variables: effVars })) return ''
        return renderDirectoryContext(session)
      } catch {
        return ''
      }
    },
  }), '@dsh-external/dsh-context-compact: systemPrompt.context')

  ctx.effect(() => ctx.tools.register({
    name: 'context_compact',
    description: 'Compact completed tool results (`results`: current or earlier turns) or closed multi-turn spans (`spans`: never the current open turn) into a summary with a lossless recall tag. Staged until turn end; committed immediately when occupancy > 70% or `conclude_turn: true`.',
    parameters: {
      type: 'object',
      properties: {
        results: {
          type: 'array',
          description: '[{callId, summary}]',
          items: {
            type: 'object',
            properties: {
              callId: { type: 'string', description: 'Completed tool callId.' },
              summary: { type: 'string', description: 'Conclusion with key paths/anchors.' },
            },
            required: ['callId', 'summary'],
            additionalProperties: false,
          },
        },
        spans: {
          type: 'array',
          description: 'Closed multi-turn spans: [{from,to,summary}] for a range or [{turns,summary}] for selected turns. `turns` accepts 226, "turn:226", "turnsBack:N", or "235..237"; `to` then defaults to the maximum. Endpoints: "turn:N", "turnsBack:N", "<callId>", "latest", "latest-closed", or "auto"; omitted `from` means auto/latest-compacted. `to:"auto"` keeps the last 2 closed turns on the surface (target openTurn-3) and backs off 2→1→0 so a non-empty closed span is kept. Open turns are never compacted.',
          items: {
            type: 'object',
            properties: {
              from: { type: 'string', description: 'Range start.' },
              to: { type: 'string', description: 'Range end.' },
              turns: {
                type: 'array',
                description: 'Closed turns to compact.',
                items: {
                  anyOf: [
                    { type: 'integer' },
                    { type: 'string' },
                  ],
                },
              },
              summary: { type: 'string', description: 'Checkpoint summary.' },
              mergeSummaries: { type: 'boolean', description: 'Merge selected summaries into one L1 epoch summary.' },
              topics: { type: 'array', description: 'Optional topic tags for this span, at most 3, lowercase kebab-case (e.g. gateway). Omit to infer.', items: { type: 'string' } },
            },
            required: ['summary'],
            additionalProperties: false,
          },
        },
        conclude_turn: {
          type: 'boolean',
          description: '立即提交并结束本轮；仅当本条消息已写完最终回复且无其他工具调用时生效，否则只提交。',
        },
        inspect: {
          type: 'boolean',
          description: 'List surface blocks >= 500 tokens.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (exec?.signal?.aborted) throw new Error('tool call aborted')
      const session = exec?.agent?.session
      if (!session) throw new Error('context_compact requires an active agent session')
      if (isRpSessionExempt(session)) {
        return { text: '[context_compact disabled for isolated domain sessions — managed by external domain-guard plugin]' }
      }
      try { installOrphanAssistantTolerance(ctx?.tokenMeter) } catch {}
      try { scrubOrphanAssistantMessages(session) } catch {}

      const tokenMeter = ctx.tokenMeter
      const parts = []

      if (args?.inspect === true) {
        parts.push(buildInspectReport(session, tokenMeter))
      }

      const rawSpans = Array.isArray(args?.spans) ? args.spans : []
      const rawResults = Array.isArray(args?.results) ? args.results : []
      const concludeTurn = args?.conclude_turn === true

      if (rawSpans.length === 0 && rawResults.length === 0) {
        if (concludeTurn) {
          if (exec?.signal?.aborted) throw new Error('aborted before commit')
          const outcome = flushStagedCompactions(session, exec?.callId, DEFAULT_MIN_SAVINGS_TOKENS, DEFAULT_MAX_FLUSH_RETRIES, false)
          if (
            outcome.committedSpans.length > 0 ||
            outcome.committedResults.length > 0 ||
            outcome.skippedSpans.length > 0 ||
            outcome.errors.length > 0
          ) {
            const savedTokens =
              outcome.committedSpans.reduce((s, x) => s + x.savings, 0) +
              outcome.committedResults.reduce((s, x) => s + x.savings, 0)
            const tags = [
              ...outcome.committedSpans.map((x) => x.recallTag),
              ...outcome.committedResults.map((x) => x.recallTag),
            ]
            const skipSpanNote = outcome.skippedSpans.length > 0
              ? ` (skipped overlapping spans: ${outcome.skippedSpans.map((s) => `[${s.from}..${s.to}: ${s.reason}]`).join(', ')})`
              : ''
            const errNote = outcome.errors.length > 0 ? ` [errors: ${outcome.errors.join('; ')}]` : ''
            parts.push(
              `[Compact deferred until after turn/end: ${outcome.committedSpans.length} span(s), ${outcome.committedResults.length} result(s), saved ~${savedTokens} tok. ${tags.join(' ')}${skipSpanNote}${errNote}]`
            )
          }
          if (outcome.deferred) parts.push('[Compact queued for agent/turn-stopping; commit follows tool/result and step/end.]')
          const eligibility = checkConcludeTurnEligibility(session, exec)
          if (canConcludeAfterCompaction(outcome, eligibility) && typeof exec?.concludeTurn === 'function') {
            exec.concludeTurn()
            parts.push('[Compact] Turn concluded.')
          } else {
            parts.push(`[Compact] 未结束本轮，请继续写最终回复（${formatConcludeBlockReason(concludeBlockReason(outcome, eligibility))}）。`)
          }
        } else if (parts.length === 0) {
          parts.push(buildInspectReport(session, tokenMeter))
        }
        return { text: parts.join('\n\n') }
      }

      const q = getStagedQueue(session)
      const plannedSpans = []
      const dedupedSpanLabels = []
      const overlapStageNotes = []

      const noopSpans = []
      for (const sp of rawSpans) {
        let plan
        try {
          if (session?.surface?.nodes && isSpanAlreadyCompacted(session, sp)) {
            noopSpans.push({ from: sp.from, to: sp.to })
            continue
          }
        } catch { /* planner reports the real error */ }
        try {
          plan = planSpanCompaction(session, tokenMeter, sp, DEFAULT_MIN_SAVINGS_TOKENS)
        } catch (err) {
          if (isAlreadyCompactedSpanError(err)) {
            noopSpans.push({ from: sp.from, to: sp.to })
            continue
          }
          throw err
        }
        const existingPlannedIdx = plannedSpans.findIndex((existing) => isSameSpanTarget(existing, plan))
        if (existingPlannedIdx !== -1) {
          plannedSpans[existingPlannedIdx] = plan
          dedupedSpanLabels.push(`[${plan.from}..${plan.to}]`)
        } else {
          plannedSpans.push(plan)
        }
      }

      // Compute non-overlapping shadowed seqs for filtering covered results in this call:
      const acceptedForCoverage = [...q.spans]
      const plannedShadowedSeqs = new Set()
      for (const existing of q.spans) {
        if (Array.isArray(existing.shadowedSeqs)) {
          for (const s of existing.shadowedSeqs) plannedShadowedSeqs.add(s)
        }
      }
      for (const plan of plannedSpans) {
        const sameInQueue = q.spans.some((existing) => isSameSpanTarget(existing, plan))
        const overlap = sameInQueue ? null : classifySpanOverlap(plan, acceptedForCoverage)
        if (!overlap) {
          acceptedForCoverage.push(plan)
          for (const s of plan.shadowedSeqs) plannedShadowedSeqs.add(s)
        }
      }

      const plannedResults = []
      const skippedCallIds = []
      for (const r of rawResults) {
        const cid = String(r.callId ?? '').trim().replace(/^@call:/, '')
        let covered = false
        for (const seq of plannedShadowedSeqs) {
          const ev = getAllEvents(session)[seq]
          if (ev?.type === 'tool/result' && ev.data?.message?.source?.callId === cid) {
            covered = true
            break
          }
        }
        if (covered) {
          skippedCallIds.push(cid)
          continue
        }
        const plan = planResultCompaction(session, tokenMeter, r, exec.callId, DEFAULT_MIN_SAVINGS_TOKENS)
        const existingResIdx = plannedResults.findIndex((existing) => existing.callId === plan.callId)
        if (existingResIdx !== -1) {
          plannedResults[existingResIdx] = plan
        } else {
          plannedResults.push(plan)
        }
      }

      const noopNote = noopSpans.length ? ` (already compacted no-op: ${noopSpans.length})` : ''
      if (!concludeTurn && plannedSpans.length === 0 && plannedResults.length === 0 && noopSpans.length > 0 && rawResults.length === 0) {
        parts.push(`[Compact] already compacted; no-op (${noopSpans.length} span(s)).`)
        return { text: parts.join('\n\n') }
      }

      for (const sp of plannedSpans) {
        const stagedEntry = {
          from: sp.from,
          to: sp.to,
          turns: Array.isArray(sp.turns) ? [...sp.turns] : undefined,
          resolvedFrom: sp.resolvedFrom,
          resolvedTo: sp.resolvedTo,
          resolvedTurns: Array.isArray(sp.resolvedTurns) ? [...sp.resolvedTurns] : undefined,
          summary: sp.summary,
          origin: sp.origin,
          topics: Array.isArray(sp.topics) ? [...sp.topics] : undefined,
          mergeSummaries: sp.mergeSummaries === true,
          ...(sp.upstreamShadowedTokens > 0 ? { upstreamShadowedTokens: sp.upstreamShadowedTokens } : {}),
          ...(sp.allowZeroSavings === true ? { allowZeroSavings: true } : {}),
          ...(sp.sourceCommandId !== undefined ? { sourceCommandId: sp.sourceCommandId } : {}),
          startSeq: sp.startSeq,
          endSeq: sp.endSeq,
          shadowedSeqs: sp.shadowedSeqs,
          compactedSeqs: Array.isArray(sp.compactedSeqs) ? [...sp.compactedSeqs] : sp.shadowedSeqs,
          clusters: Array.isArray(sp.clusters) ? sp.clusters.map((c) => ({ seqs: [...c.seqs] })) : undefined,
          leafSeqs: sp.leafSeqs,
          minLeaf: sp.minLeaf,
          maxLeaf: sp.maxLeaf,
          retries: 0,
          stagedLogSeq: logLength(session),
        }
        const existingQueueIdx = q.spans.findIndex((existing) => isSameSpanTarget(existing, stagedEntry))
        if (existingQueueIdx !== -1) {
          q.spans[existingQueueIdx] = stagedEntry
          dedupedSpanLabels.push(`[${sp.from}..${sp.to}]`)
        } else {
          const overlap = classifySpanOverlap(stagedEntry, q.spans)
          if (overlap) {
            overlapStageNotes.push(`[${sp.from}..${sp.to}: ${overlap.reason}]`)
          }
          q.spans.push(stagedEntry)
        }
      }
      for (const r of plannedResults) {
        q.results.set(r.callId, { callId: r.callId, summary: r.summary, retries: 0, stagedLogSeq: logLength(session) })
      }

      const beforeMeasurement = tokenMeter.measure(session)
      const contextWindow = session.requestContext?.()?.contextWindow ?? 0
      const beforeRatio = contextWindow > 0 ? beforeMeasurement.totalTokens / contextWindow : 0
      const tierCliffTokens = configuredPositive(config, 'tierCliffTokens', DEFAULT_TIER_CLIFF_TOKENS, true)
      const tierCliffReached = tierCliffTokens > 0 && (beforeMeasurement.totalTokens >= tierCliffTokens || beforeMeasurement.surfaceTokens >= tierCliffTokens)
      const droppedTopics = [...new Set(plannedSpans.flatMap((x) => Array.isArray(x.droppedTopics) ? x.droppedTopics : []))]
      const droppedTopicNote = droppedTopics.length ? ` (dropped topics: ${droppedTopics.join(', ')})` : ''
      // A checkpoint truncates events; committing it before tool/result and
      // step/end would make their append(seq=log.length) skip the truncated seqs.
      const commitNow = !concludeTurn && (beforeRatio > DEFAULT_IMMEDIATE_RATIO || tierCliffReached)
      if (concludeTurn) {
        const deferredTags = plannedSpans.map((x) => x.recallTag).concat(plannedResults.map((x) => x.recallTag))
        parts.push(`[Compact deferred until after turn/end: ${plannedSpans.length} span(s), ${plannedResults.length} result(s). ${deferredTags.join(' ')}]`)
        const eligibility = checkConcludeTurnEligibility(session, exec)
        const outcome = { deferred: true, committedSpans: [], committedResults: [], errors: [] }
        if (canConcludeAfterCompaction(outcome, eligibility) && typeof exec?.concludeTurn === 'function') {
          exec.concludeTurn()
          parts.push('[Compact queued after turn/end; turn concluded.]')
        } else {
          parts.push(`[Compact] 未结束本轮，请继续写最终回复（${formatConcludeBlockReason(concludeBlockReason(outcome, eligibility))}）。`)
        }
      } else if (commitNow) {
        if (exec?.signal?.aborted) throw new Error('aborted before commit')
        const outcome = flushStagedCompactions(session, exec.callId, DEFAULT_MIN_SAVINGS_TOKENS, DEFAULT_MAX_FLUSH_RETRIES, !concludeTurn)
        if (
          outcome.errors.length > 0 &&
          outcome.committedSpans.length === 0 &&
          outcome.committedResults.length === 0 &&
          outcome.skippedSpans.length === 0 &&
          outcome.alreadyCompactedSpans.length === 0
        ) {
          throw new Error(`compaction failed: ${outcome.errors.join('; ')}`)
        }
        let turnConcluded = false
        let concludeBlockedNote = ''
        if (concludeTurn) {
          const eligibility = checkConcludeTurnEligibility(session, exec)
          if (canConcludeAfterCompaction(outcome, eligibility) && typeof exec?.concludeTurn === 'function') {
            exec.concludeTurn()
            turnConcluded = true
          } else {
            concludeBlockedNote = ` | 未结束本轮，请继续写最终回复（${formatConcludeBlockReason(concludeBlockReason(outcome, eligibility))}）`
          }
        }
        const savedTokens =
          outcome.committedSpans.reduce((s, x) => s + x.savings, 0) +
          outcome.committedResults.reduce((s, x) => s + x.savings, 0)
        const tags = [
          ...outcome.committedSpans.map((x) => x.recallTag),
          ...outcome.committedResults.map((x) => x.recallTag),
        ]
        const skippedAll = [...new Set([...skippedCallIds, ...outcome.skippedResults])]
        const skipNote = skippedAll.length > 0 ? ` (skipped covered results: ${skippedAll.join(', ')})` : ''
        const skipSpanNote = outcome.skippedSpans.length > 0
          ? ` (skipped overlapping spans: ${outcome.skippedSpans.map((s) => `[${s.from}..${s.to}: ${s.reason}]`).join(', ')})`
          : ''
        const dedupNote = dedupedSpanLabels.length > 0
          ? ` (deduplicated spans: ${[...new Set(dedupedSpanLabels)].join(', ')})`
          : ''
        const errNote = outcome.errors.length > 0 ? ` [errors: ${outcome.errors.join('; ')}]` : ''
        const concludeNote = turnConcluded ? ' | turn concluded' : concludeBlockedNote
        parts.push(
          `[Compact committed immediately: ${outcome.committedSpans.length} span(s), ${outcome.committedResults.length} result(s), saved ~${savedTokens} tok. ${tags.join(' ')}${skipNote}${skipSpanNote}${dedupNote}${noopNote}${concludeNote}${errNote}${droppedTopicNote}]`
        )
      } else if (!concludeTurn || overlapStageNotes.length) {
        const savedTokens =
          plannedSpans.reduce((s, x) => s + x.savings, 0) +
          plannedResults.reduce((s, x) => s + x.savings, 0)
        const tags = [
          ...plannedSpans.map((x) => x.recallTag),
          ...plannedResults.map((x) => x.recallTag),
        ]
        const skipNote = skippedCallIds.length > 0 ? ` (dropped covered results: ${skippedCallIds.join(', ')})` : ''
        const dedupNote = dedupedSpanLabels.length > 0
          ? ` (deduplicated spans: ${[...new Set(dedupedSpanLabels)].join(', ')})`
          : ''
        const overlapNote = overlapStageNotes.length > 0
          ? ` (overlapping spans will be skipped at commit: ${overlapStageNotes.join(', ')})`
          : ''
        parts.push(
          `[Compact staged for turn-stopping: ${plannedSpans.length} span(s), ${plannedResults.length} result(s), est. save ~${savedTokens} tok. Original content remains visible for the rest of this turn. ${tags.join(' ')}${skipNote}${dedupNote}${overlapNote}${noopNote}${droppedTopicNote}]`
        )
      }

      return { text: parts.join('\n\n') }
    },
  }), '@dsh-external/dsh-context-compact: context_compact')

  ctx.effect(() => ctx.tools.register({
    name: 'context_recall',
    description: 'Read-only lossless recall of original uncompacted content, including nested compactions. Returns up to 120 lines per call with a continuation cursor.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Recall target: "@call:<callId>", "@span:S<start>-<end>", "@turn:<N>", "@topics" for the topic catalog, "@topic:<a,b>" for topic stage summaries, "@index"/"@all"/"@search" for global query search, or event seq.',
        },
        mode: {
          type: 'string',
          enum: ['full', 'summaries_only'],
          description: 'full (default): original lines. summaries_only: stage summaries without expanding raw content.',
        },
        query: {
          type: 'string',
          description: 'Optional substring or regex to filter lines within the recalled content.',
        },
        context_lines: {
          type: 'integer',
          description: 'Surrounding context lines when `query` is used (default 3)',
        },
        line_range: {
          type: 'array',
          description: 'Optional 1-based inclusive [startLine, endLine] range (capped at 120 lines per call)',
          items: { type: 'integer' },
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          target: { type: 'string' },
          leafSeqs: { type: 'array', items: { type: 'integer' } },
          totalLines: { type: 'integer' },
          returnedLines: { type: 'integer' },
          hasMore: { type: 'boolean' },
        },
        required: ['text', 'target', 'leafSeqs', 'totalLines', 'returnedLines', 'hasMore'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      if (exec?.signal?.aborted) throw new Error('tool call aborted')
      const session = exec?.agent?.session
      if (!session) throw new Error('context_recall requires an active agent session')
      const gateOn = config?.recallRollingDigest === true
      const budgetOn = config?.recallBudget === true
      const inFlight = recallInFlightFor(session)
      const targetBase = String(args?.target ?? '').split('?')[0]
      const isTopicCatalog = /^@topics$/i.test(targetBase)
      const isSummaryTier = String(args?.mode ?? '') === 'summaries_only' || /^@topic:/i.test(targetBase)
      const v52 = config?.archiveRetrieval === true
      const delegated = isDelegatedRecallSession(session)
      let capLimit = isTopicCatalog ? 380 : isSummaryTier ? 1200 : RECALL_EVICT_TOKENS
      if (v52) {
        if (/^@archive\b/i.test(targetBase) && delegated) capLimit = 12000
        else if (/^@archive\b/i.test(targetBase)) capLimit = 3000
        else if (isTopicCatalog) capLimit = 500
        else if (isIndexTierRecallArgs(args)) capLimit = 1600
        else if (delegated) capLimit = 12000
        else capLimit = Math.min(3000, RECALL_EVICT_TOKENS)
      }
      const estimateFn = (s) => ctx.tokenMeter.estimateMessage({ role: 'tool', content: [{ type: 'text', text: s }] })
      const recallOptions = { maxTokens: capLimit, estimateTokens: estimateFn, compactConfig: config, callerSession: session, sessions: ctx?.sessions, allowSidecarFallback: true }
      const refused = (text) => ({ text, target: String(args?.target || ''), leafSeqs: [], totalLines: 0, returnedLines: 0, hasMore: false })
      let dataSession = session
      if (config?.archiveRetrieval !== false) {
        const parsed = parseRecallTargetUri(args?.target)
        const wantsCross = parsed.kind === 'timeline' || parsed.kind === 'archive' || parsed.params?.session
        if (wantsCross) {
          const resolved = await resolveArchiveTargetSession(session, parsed, ctx, exec?.signal)
          if (!resolved.ok) return refused(resolved.text || '[Recall-Gate DSH_E_ARCHIVE_SCOPE] denied')
          dataSession = resolved.targetSession || session
          recallOptions.crossSession = resolved.crossSession === true
          recallOptions.callerSession = session
        }
      }
      try {
        if (!recallOptions.archives) recallOptions.archives = await loadParentArchiveMap(session, ctx, exec?.signal, args)
      } catch { recallOptions.archives = recallOptions.archives || new Map() }
      const finish = (res) => {
        const capped = res?.preCapped === true ? { text: String(res.text || ''), truncated: false } : capRecallText(res.text, capLimit, estimateFn)
        if (exec?.callId) {
          recordRecallCallMeta(session, exec.callId, {
            target: String(args?.target ?? ''), query: typeof args?.query === 'string' ? args.query : undefined,
            mode: String(args?.mode ?? 'full'), totalLines: res.totalLines, returnedLines: res.returnedLines,
            nextLineRange: res.nextLineRange, leafSeqs: res.leafSeqs, turnsLabel: '',
            firstLine: Number(/lines: (\d+)-/.exec(res.text)?.[1] ?? 0) || undefined,
            lastLine: Number(/lines: \d+-(\d+)/.exec(res.text)?.[1] ?? 0) || undefined,
          })
        }
        return {
          text: capped.text,
          target: res.target,
          leafSeqs: res.leafSeqs,
          totalLines: res.totalLines,
          returnedLines: res.returnedLines,
          hasMore: res.hasMore,
        }
      }
      if (gateOn) {
        const flightKey = recallFlightKey(session, args)
        const gate = evaluateRecallGate(session, args, { inFlight, recallBudget: budgetOn, perTurn: DEFAULT_RECALL_PER_TURN, archiveRetrieval: config?.archiveRetrieval === true })
        if (!gate.ok) {
          const n = noteRecallRefusal(session)
          return refused(n > 3 ? RECALL_LOOP_LINE : (gate.text || '[Recall-Gate refused]'))
        }
        inFlight.add(flightKey)
        try {
          if (budgetOn) noteRecallRebound(session, recallTurnOf(session), args?.target)
          const res = executeRecall(dataSession, args, recallOptions)
          markRecallPending(session, flightKey)
          if (gate.pin && exec?.callId) {
            const issuer = findIssuerAssistant(getAllEvents(session), exec.callId)
            if (issuer) {
              let decided = pinnedRecallGroups.get(session)
              if (!decided) { decided = new Set(); pinnedRecallGroups.set(session, decided) }
              decided.add(issuer.seq)
            }
          }
          return finish(res)
        } finally {
          inFlight.delete(flightKey)
          clearRecallPending(session, flightKey)
        }
      }
      if (budgetOn) {
        const slot = takeRecallSlot(session, args, { perTurn: DEFAULT_RECALL_PER_TURN })
        if (!slot.ok) return refused(slot.text)
        noteRecallRebound(session, recallTurnOf(session), args?.target)
      }
      return finish(executeRecall(dataSession, args, recallOptions))
    },
  }), '@dsh-external/dsh-context-compact: context_recall')

  return restoreNativeCompaction
}

export default { name, inject, apply }
