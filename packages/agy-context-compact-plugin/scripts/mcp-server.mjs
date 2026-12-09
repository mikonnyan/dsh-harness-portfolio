#!/usr/bin/env node
/**
 * Official Antigravity Read-Only Stdio MCP Server for `context-compact` (RFC v0.3 Final §2 Issue 6).
 *
 * Key invariants:
 * - Zero heavy top-level imports (strictly `node:readline` + `node:url` for `< 5ms` handshake).
 * - Host-level fail-closed identity & workspace gate:
 *     * Strictly reads `params._meta` (`conversation_id`, `parent_conversation_id`, `root_conversation_id`).
 *     * Looks up `handoffs/conv-<effectiveRootConvId>.json` -> `dshSessionId`, `boundCwd`.
 *     * Multi-root `roots/list`: allows when `boundCwd` matches ANY workspace root (equal or nested),
 *       while checking ALL roots against `RP_CWD_RE`.
 * - Strict RP domain isolation (`classifySessionDomainStrict`):
 *     * Hard fail-closed on `rpState.unreadable === true` -> `DSH_E_ARCHIVE_SCOPE`.
 *     * Hard checks `rpState.globalDefault` & open `globalDefaultPauseWindows`.
 *     * Normalizes `parentSessionIdOf(s)` into `header.parentSession` before `core.classifyDiskDomain`.
 *     * Removes `sameCwd` cross-session guessing completely; explicit `?session=` strictly confined to 4-hop ancestor chain.
 * - 4-slot Zstd LRU cache keyed by `statRevSync(filePath)` with resilient half-line JSONL decoding.
 * - Locks `executeRecall(..., { parentRecallApplied: true, allowSidecarFallback: false })` to eliminate
 *   `SIDECAR_SESSION_ALIASES` global leaks.
 * - Grants AGY subagents `delegationDepth: 1` `callerView` (12,000-token archive quota) and rewrites
 *   main-session `Archive-Route-Guard` guidance from `subagent(...)` to native `invoke_subagent(...)`.
 */
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{4,128}$/
const ZSTD_MAGIC = 4247762216
const ZSTD_LRU_MAX = 4
const TURN_INDEX_LRU_MAX = 4
const MAX_ANCESTOR_HOPS = 4
const SELF_FILE_PATH = fileURLToPath(import.meta.url)
const DIRECT_TURN_MAX_TOKENS = 8000
const DEFAULT_MAIN_RECALL_MAX_TOKENS = 4500
const INDEX_TIER_MAIN_RECALL_MAX_TOKENS = 2000
const SUBAGENT_RECALL_MAX_TOKENS = 12000
const LEXICON_INDEX_LRU_MAX = 8
const INVISIBLE_ANCHOR_LRU_MAX = 8
const LEXICON_RECALL_STATS_MAX_ENTRIES = 512
const LEXICON_RECALL_STATS_MAX_CONVS = 64
const SEARCH_HIT_MAP_MAX_CHARS = 6400
const SEARCH_TOP_SNIPPET_MAX_CHARS = 720
const SEARCH_SNIPPET_MAX_CHARS = 380
const EVOLUTION_CHAIN_MAX_CHARS = 160
const TOPIC_FACET_LINE_MAX_CHARS = 140
const RECALL_LOOP_WINDOW_MS = 60_000
const RECALL_LOOP_THRESHOLD = 3
const SUBAGENT_BRAIN_SCAN_MAX = 64
const SUBAGENT_TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024
const DEFAULT_RECALL_LOOP_LINE = 'Duplicate context_recall loop detected (3 identical calls within 60s). Use existing recall output or refine target/query.'
const EMPTY_SEARCH_QUERY_MSG = '[Recall @search: query contains no effective search terms after stopword filtering. Please provide specific entity/file/symbol keywords or use target="@topics".]'

const TOOLS = Object.freeze([
  {
    name: 'context_recall',
    description: 'Losslessly recall original conversation turns, query the pure-memory engineering keyword & cold lexicon (@kw:<term> or @kw with query), run in-session Turn-level BM25 + technical anchor hybrid search with latest-write co-retrieval (@search with query), or inspect compacted span details, L1 main-spans summaries (mode="summaries_only"), topic catalog (@topics), timeline (@timeline), and archive (@archive) from the bound session archive. Historical memory lookups default to Archive Memory Reader subagents (or context_recall for single-point lookups); main session must NEVER call read_file / grep_search / shell on .system_generated/logs/transcript*.jsonl.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Recall target: "@kw:<term>" (or "@kw" with query for engineering keyword & cold lexicon lookup), "@search" (with query for in-session Turn-level BM25 + technical anchor hybrid search & latest-write co-retrieval), "@topics", "@topic:<slug>", "@span:S<start>-<end>", "@call:<callId>", "@turn:<range>", "@timeline", "@timeline:<date>", or "@archive:<spec>".',
        },
        mode: {
          type: 'string',
          enum: ['full', 'summaries_only'],
          description: 'Recall detail level (default "full").',
        },
        query: {
          type: 'string',
          description: 'Search query for "@search" or "@kw", or optional substring/regex to filter recalled lines.',
        },
        context_lines: {
          type: 'integer',
          minimum: 0,
          description: 'Surrounding context lines when query is used (default 3).',
        },
        line_range: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Optional 1-based inclusive [startLine, endLine] range.',
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'context_compact',
    description: 'Record main-model authored stage summaries (origin:main) into the sidecar compaction ledger covering through the active current turn (rescuing live <thought> falsified branches / root-cause anchors and upcoming core conclusions; place at the final tool step of the turn), upgrade origin:pending / origin:auto blocks in-place after waking from compaction, or optionally record async Era meta-compaction summaries (era_spans) without touching underlying spans/archives. Below 180k (mode=routine-8n), piggyback only on tool-calling turns (never standalone in pure Q&A); when [context-compact-hint mode=cut-180k ...] is present, the pure Q&A ban is explicitly exempted (call once without setting commit_now: true). At least one of spans, era_spans, or resolve_threads must be a non-empty array. Main session only; subagents are read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        spans: {
          type: 'array',
          minItems: 1,
          description: 'One or more turn spans with main-model authored summaries.',
          items: {
            type: 'object',
            properties: {
              turns: {
                type: 'string',
                default: 'auto',
                description: 'Preferred: pass "auto" (default when omitted) to automatically bind all unindexed turns up to and including the active current turn (currentTurn / openTurn). Place at the final tool step of the turn; [context-compact-hint mode=cut-180k ...] explicitly exempts the pure Q&A ban (do not pass commit_now: true). Explicit ranges like "108..110" are only for backfilling a specific origin:pending slot or revising an older chapter.',
              },
              from_turn: {
                type: 'integer',
                minimum: 1,
                description: 'Optional legacy start turn. Omit and use turns: "auto" during normal stage indexing to avoid off-by-one errors.',
              },
              to_turn: {
                type: 'integer',
                minimum: 1,
                description: 'Optional legacy end turn. Omit and use turns: "auto" during normal stage indexing to avoid off-by-one errors.',
              },
              allow_overwrite: {
                type: 'boolean',
                description: 'Optional. Set true only when intentionally overwriting the latest already-indexed origin:main frontier turn without auto-aligning to an unindexed trailing turn.',
              },
              topics: {
                type: 'array',
                items: { type: 'string' },
                maxItems: 3,
                description: 'Up to 3 lowercase kebab-case topic slugs (e.g. ["context-compact", "harness-core"]).',
              },
              summary: {
                type: 'string',
                description: 'Main-model authored stage summary covering through the active current turn (including live <thought> key falsified branches / root-cause anchors and upcoming core conclusions), key decisions, file:line anchors, and verification results.',
              },
              companion: {
                type: 'string',
                description: '1A companion note (may embed [@eng:<kw>]).',
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: 8,
                description: '1-8 1C terms (✅/❌/📌 + note).',
              },
              cluster: {
                type: 'string',
                description: '1C cluster slug (default topics[0]).',
              },
              links: {
                type: 'array',
                items: { type: 'string' },
                minItems: 1,
                maxItems: 4,
                description: '1-4 ↔ related clusters.',
              },
              thread: {
                type: 'string',
                description: 'Workstream slug for 1B/1D.',
              },
              lifecycle: {
                type: 'string',
                enum: ['active', 'done', 'parked', 'dropped'],
                description: 'active (1B->1D@60) or done/parked/dropped.',
              },
              pinned: {
                type: 'boolean',
                description: 'True locks in 1A vault; false unpins.',
              },
            },
            required: ['summary'],
            additionalProperties: false,
          },
        },
        era_spans: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          description: 'Optional async meta-compaction Era chapters merging multiple contiguous early origin:main chapters into one high-density dual-track Era chapter (Write-On-Tool-Turn, Activate-On-Next-Window). Never deletes or overwrites underlying spans or L0 archives.',
          items: {
            type: 'object',
            properties: {
              from_turn: {
                type: 'integer',
                minimum: 1,
                description: 'Inclusive start turn of the Era chapter (>= 1).',
              },
              to_turn: {
                type: 'integer',
                minimum: 1,
                description: 'Inclusive end turn of the Era chapter (must be > from_turn, cover >= 10 turns or >= 3 existing spans, and satisfy to_turn <= protectedCutoff strictly outside the dual protected main index window of <= 600 turns and <= 100KB / 75Kc).',
              },
              turns: {
                type: 'string',
                description: 'Optional explicit range shorthand such as "1..115" (alternative to from_turn/to_turn; "auto" is forbidden for era_spans).',
              },
              topics: {
                type: 'array',
                items: { type: 'string' },
                maxItems: 3,
                description: 'Up to 3 lowercase kebab-case topic slugs.',
              },
              summary: {
                type: 'string',
                description: 'Concise high-density dual-track Era summary (soft-capped at 3600 UTF-8 bytes) capturing engineering milestones, decisions, file anchors, and companion arc.',
              },
              kind: {
                type: 'string',
                enum: ['companion', 'engineering'],
                description: 'Era track ("companion" for chronicle).',
              },
            },
            required: ['summary'],
            additionalProperties: false,
          },
        },
        resolve_threads: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          description: 'Clear 1D stale-active spans without rewriting summaries.',
          items: {
            type: 'object',
            properties: {
              thread: { type: 'string', description: 'Thread slug.' },
              turns: { type: 'string', description: 'Turns range.' },
              lifecycle: { type: 'string', enum: ['done', 'parked', 'dropped'], description: 'New state.' },
              note: { type: 'string', description: 'Note (<=120B).' },
            },
            required: ['lifecycle'],
            additionalProperties: false,
          },
        },
        commit_now: {
          type: 'boolean',
          description: 'If true, arms immediate compaction swap on the next turn (use after reading massive one-off logs). Default false (Write-While-Hot, Delete-On-Window).',
        },
      },
      additionalProperties: false,
    },
  },
])

// --- JSON-RPC stdio transport state ---

let clientSupportsRoots = false
let cachedRoots = null
let rootsDirty = true
let rootsVersion = 0
let inFlightRootsPromise = null

let nextOutboundId = 200001
const pendingOutbound = new Map()

const MAX_HOT_RELOADS = 16
const isHotReloadedModule = (() => {
  try {
    return Boolean(new URL(import.meta.url).search)
  } catch {
    return false
  }
})()

const sharedState = (() => {
  const existing = globalThis.__AGY_COMPACT_SHARED_STATE__
  if (existing && typeof existing === 'object') {
    if (!(existing.zstdSessionCache instanceof Map)) existing.zstdSessionCache = new Map()
    if (!(existing.turnSearchIndexCache instanceof Map)) existing.turnSearchIndexCache = new Map()
    if (!(existing.recallLoopGuard instanceof Map)) existing.recallLoopGuard = new Map()
    if (!(existing.lexiconIndexCache instanceof Map)) existing.lexiconIndexCache = new Map()
    if (!(existing.invisibleAnchorCache instanceof Map)) existing.invisibleAnchorCache = new Map()
    if (!(existing.lexiconRecallStats instanceof Map)) existing.lexiconRecallStats = new Map()
    if (typeof existing.zstdDecompressCount !== 'number') existing.zstdDecompressCount = 0
    if (typeof existing.vtReloadCount !== 'number') existing.vtReloadCount = 0
    if (typeof existing.lastVtRevKey !== 'string') existing.lastVtRevKey = ''
    if (typeof existing.lastVtUrl !== 'string') existing.lastVtUrl = ''
    if (typeof existing.lexReloadCount !== 'number') existing.lexReloadCount = 0
    if (typeof existing.lastLexRevKey !== 'string') existing.lastLexRevKey = ''
    if (typeof existing.lastLexUrl !== 'string') existing.lastLexUrl = ''
    if (typeof existing.hbReloadCount !== 'number') existing.hbReloadCount = 0
    if (typeof existing.lastHbRevKey !== 'string') existing.lastHbRevKey = ''
    if (typeof existing.lastHbUrl !== 'string') existing.lastHbUrl = ''
    return existing
  }
  const created = {
    zstdSessionCache: new Map(),
    turnSearchIndexCache: new Map(),
    recallLoopGuard: new Map(),
    lexiconIndexCache: new Map(),
    invisibleAnchorCache: new Map(),
    lexiconRecallStats: new Map(),
    zstdDecompressCount: 0,
    vtReloadCount: 0,
    lastVtRevKey: '',
    lastVtUrl: '',
    lexReloadCount: 0,
    lastLexRevKey: '',
    lastLexUrl: '',
    hbReloadCount: 0,
    lastHbRevKey: '',
    lastHbUrl: '',
  }
  globalThis.__AGY_COMPACT_SHARED_STATE__ = created
  return created
})()

// 4-slot Zstd session LRU cache: filePath -> { rev, session }
const zstdSessionCache = sharedState.zstdSessionCache

// 4-slot CompactTurnIndex LRU cache: `${sessionId}:${events.length}:${lastSeq}` -> CompactTurnIndex
const turnSearchIndexCache = sharedState.turnSearchIndexCache

// Per-conversation duplicate context_recall loop guard: convId -> { lastKey, streak, updatedAt }
const recallLoopGuard = sharedState.recallLoopGuard

function clearHotCaches() {
  sharedState?.zstdSessionCache?.clear?.()
  sharedState?.turnSearchIndexCache?.clear?.()
  sharedState?.lexiconIndexCache?.clear?.()
  sharedState?.invisibleAnchorCache?.clear?.()
}

let runtimePromise = null
let runtimeGeneration = 0
let bootSelfMtimeMs = 0
let hotReloadCount = 0
let activeHotModule = null
let activeHotRevKey = ''

function send(msg) {
  try {
    process.stdout.write(`${JSON.stringify(msg)}\n`)
  } catch {
    // Broken pipe during host shutdown
  }
}

function sendToolResult(id, text, isError = false) {
  send({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: String(text ?? '') }],
      ...(isError ? { isError: true } : {}),
    },
  })
}

function sendCompactError(id, code, message) {
  sendToolResult(id, `[compact:error code=${code}] ${message}`, true)
}

function requestHost(method, params = {}, timeoutMs = 1500) {
  const id = nextOutboundId++
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingOutbound.delete(id)
      resolve({ ok: false, timedOut: true, result: null, error: { message: 'Host RPC timeout' } })
    }, timeoutMs)
    timer.unref?.()
    pendingOutbound.set(id, {
      resolve: (res) => {
        clearTimeout(timer)
        resolve(res)
      },
    })
    send({ jsonrpc: '2.0', id, method, params })
  })
}

function parseRootsListResult(res) {
  if (!res || !res.ok || !res.result || !Array.isArray(res.result.roots)) {
    return null
  }
  const paths = []
  for (const item of res.result.roots) {
    const uri = typeof item?.uri === 'string' ? item.uri.trim() : ''
    if (!uri || !/^file:/i.test(uri)) {
      return null // Fail-closed on non-file URI
    }
    try {
      const localPath = fileURLToPath(uri)
      if (!localPath) return null
      paths.push(localPath)
    } catch {
      return null
    }
  }
  return paths.length > 0 ? paths : null
}

async function refreshHostRoots(timeoutMs = 1500) {
  if (!clientSupportsRoots) {
    return { status: 'unsupported', roots: null }
  }
  if (inFlightRootsPromise) return inFlightRootsPromise
  const reqVersion = rootsVersion
  inFlightRootsPromise = (async () => {
    try {
      const res = await requestHost('roots/list', {}, timeoutMs)
      const parsed = parseRootsListResult(res)
      if (!parsed) {
        cachedRoots = null
        rootsDirty = true
        return { status: 'timeout_or_error', roots: null }
      }
      cachedRoots = parsed
      if (rootsVersion === reqVersion) {
        rootsDirty = false
      }
      return { status: 'ok', roots: parsed }
    } catch {
      cachedRoots = null
      rootsDirty = true
      return { status: 'timeout_or_error', roots: null }
    } finally {
      inFlightRootsPromise = null
    }
  })()
  return inFlightRootsPromise
}

export async function ensureHostRoots(timeoutMs = 1500) {
  if (!clientSupportsRoots) {
    return { status: 'unsupported', roots: null }
  }
  if (!rootsDirty && Array.isArray(cachedRoots) && cachedRoots.length > 0) {
    return { status: 'ok', roots: cachedRoots }
  }
  return refreshHostRoots(timeoutMs)
}

function updateHostBridge({ selfPath, selfMtimeMs, generation }) {
  const prev = (
    globalThis.__AGY_COMPACT_HOST_BRIDGE__
    && typeof globalThis.__AGY_COMPACT_HOST_BRIDGE__ === 'object'
  )
    ? globalThis.__AGY_COMPACT_HOST_BRIDGE__
    : {}
  globalThis.__AGY_COMPACT_HOST_BRIDGE__ = {
    ...prev,
    version: '3.3',
    selfPath,
    selfMtimeMs,
    bootSelfMtimeMs,
    generation,
    reload() {
      runtimePromise = null
      clearHotCaches()
      runtimeGeneration += 1
      return prewarmRuntime()
    },
    getStats() {
      return {
        generation: runtimeGeneration,
        selfMtimeMs,
        bootSelfMtimeMs,
        hotReloadCount,
        isHotReloadedModule,
        zstdCacheSize: sharedState?.zstdSessionCache?.size ?? 0,
        turnSearchIndexCacheSize: sharedState?.turnSearchIndexCache?.size ?? 0,
        lexiconIndexCacheSize: sharedState?.lexiconIndexCache?.size ?? 0,
        invisibleAnchorCacheSize: sharedState?.invisibleAnchorCache?.size ?? 0,
        lexReloadCount: sharedState?.lexReloadCount ?? 0,
        hbReloadCount: sharedState?.hbReloadCount ?? 0,
        zstdDecompressCount: sharedState?.zstdDecompressCount ?? 0,
        recallLoopEntries: sharedState?.recallLoopGuard?.size ?? 0,
      }
    },
  }
}

function prewarmRuntime() {
  if (!runtimePromise) {
    const gen = runtimeGeneration
    runtimePromise = (async () => {
      const [fsMod, osMod, pathMod, zlibMod, urlMod] = await Promise.all([
        import('node:fs'),
        import('node:os'),
        import('node:path'),
        import('node:zlib'),
        import('node:url'),
      ])
      const fs = fsMod.default || fsMod
      const os = osMod.default || osMod
      const path = pathMod.default || pathMod
      const { zstdDecompressSync } = zlibMod
      const { pathToFileURL } = urlMod

      let selfMtimeMs = 0
      try {
        selfMtimeMs = fs.statSync(SELF_FILE_PATH).mtimeMs
      } catch {
        selfMtimeMs = 0
      }
      if (!bootSelfMtimeMs && selfMtimeMs > 0) {
        bootSelfMtimeMs = selfMtimeMs
      }

      const selfDir = path.dirname(SELF_FILE_PATH)
      const siblingKbCommonPath = path.resolve(selfDir, '..', '..', 'local-kb', 'scripts', 'common.mjs')
      const fallbackCommonPath = path.join(selfDir, 'runtime-common.mjs')
      const localKbCommonPath = process.env.LOCAL_KB_PLUGIN_ROOT
        ? path.join(path.resolve(process.env.LOCAL_KB_PLUGIN_ROOT), 'scripts', 'common.mjs')
        : (fs.existsSync(siblingKbCommonPath) ? siblingKbCommonPath : fallbackCommonPath)
      const compactPkgRoot = (process.env.DSH_CONTEXT_COMPACT_ROOT || '').trim()
        ? path.resolve(process.env.DSH_CONTEXT_COMPACT_ROOT)
        : path.resolve(selfDir, '..', '..', 'dsh-context-compact')
      const vendorTokenizerPath = path.join(selfDir, 'vendor-tokenizer.mjs')
      const adapterPath = path.join(selfDir, 'auto-summary-adapter.mjs')
      const handoffBuilderPath = path.join(selfDir, 'handoff-builder.mjs')
      const lexiconIndexPath = path.join(selfDir, 'lexicon-index.mjs')
      let vtMtimeMs = 0
      let vtSize = 0
      try {
        const vtSt = fs.statSync(vendorTokenizerPath)
        vtMtimeMs = vtSt.mtimeMs || 0
        vtSize = vtSt.size || 0
      } catch {
        vtMtimeMs = 0
        vtSize = 0
      }
      const vtRevKey = vtMtimeMs > 0 ? `${Math.trunc(vtMtimeMs)}_${vtSize}` : ''
      let vtImportUrl = pathToFileURL(vendorTokenizerPath).href
      if (vtRevKey) {
        if (!sharedState.lastVtRevKey) {
          sharedState.lastVtRevKey = vtRevKey
          sharedState.lastVtUrl = vtImportUrl
        } else if (sharedState.lastVtRevKey === vtRevKey && sharedState.lastVtUrl) {
          vtImportUrl = sharedState.lastVtUrl
        } else if (sharedState.vtReloadCount < MAX_HOT_RELOADS) {
          sharedState.vtReloadCount += 1
          sharedState.lastVtRevKey = vtRevKey
          vtImportUrl = `${pathToFileURL(vendorTokenizerPath).href}?rev=${encodeURIComponent(vtRevKey)}`
          sharedState.lastVtUrl = vtImportUrl
        } else if (sharedState.lastVtUrl) {
          vtImportUrl = sharedState.lastVtUrl
        }
      }

      // Stage 1 (§C3.2): Always append `?rev=` from first init for both `lexicon-index.mjs` and `handoff-builder.mjs`
      // so a hot-delegated server inside an older resident process bypasses any previously cached bare ESM module URL.
      const resolveRevCacheBustedImport = (filePath, revKeyField, urlField, countField) => {
        let mtimeMs = 0
        let size = 0
        try {
          const st = fs.statSync(filePath)
          mtimeMs = st.mtimeMs || 0
          size = st.size || 0
        } catch {
          mtimeMs = 0
          size = 0
        }
        const revKey = mtimeMs > 0 ? `${Math.trunc(mtimeMs)}_${size}` : ''
        const baseHref = pathToFileURL(filePath).href
        let importUrl = revKey ? `${baseHref}?rev=${encodeURIComponent(revKey)}` : baseHref
        if (revKey && sharedState && typeof sharedState === 'object') {
          const prevKey = typeof sharedState[revKeyField] === 'string' ? sharedState[revKeyField] : ''
          const prevUrl = typeof sharedState[urlField] === 'string' ? sharedState[urlField] : ''
          const prevCount = typeof sharedState[countField] === 'number' ? sharedState[countField] : 0
          if (!prevKey) {
            sharedState[revKeyField] = revKey
            sharedState[urlField] = importUrl
          } else if (prevKey === revKey && prevUrl) {
            importUrl = prevUrl
          } else if (prevCount < MAX_HOT_RELOADS) {
            sharedState[countField] = prevCount + 1
            sharedState[revKeyField] = revKey
            sharedState[urlField] = importUrl
          } else if (prevUrl) {
            importUrl = prevUrl
          }
        }
        return { mtimeMs, size, revKey, importUrl }
      }
      const lexInfo = resolveRevCacheBustedImport(lexiconIndexPath, 'lastLexRevKey', 'lastLexUrl', 'lexReloadCount')
      const hbInfo = resolveRevCacheBustedImport(handoffBuilderPath, 'lastHbRevKey', 'lastHbUrl', 'hbReloadCount')

      const [kbCommon, compactIdx, parentRecall, archiveScan, recallBudget, recallMod, topicsMod, vendorTokenizer, adapterMod, handoffBuilderMod, lexiconIndexMod] = await Promise.all([
        import(pathToFileURL(localKbCommonPath).href),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'index.js')).href),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'parent-recall.js')).href),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'archive-scan.js')).href),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'recall-budget.js')).href),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'recall.js')).href).catch(() => null),
        import(pathToFileURL(path.join(compactPkgRoot, 'lib', 'topics.js')).href).catch(() => null),
        import(vtImportUrl).catch(() => null),
        import(pathToFileURL(adapterPath).href),
        import(hbInfo.importUrl),
        import(lexInfo.importUrl).catch(() => null),
      ])

      const core = await kbCommon.loadCore()
      const storeHome = kbCommon.resolveStoreHome()
      const paths = kbCommon.resolveStorePaths(core, storeHome)
      const caches = kbCommon.createGateCaches(core, paths)

      const normalizeRecallKeyFn = typeof recallMod?.normalizeRecallKey === 'function'
        ? recallMod.normalizeRecallKey
        : (typeof recallBudget?.normalizeRecallKey === 'function' ? recallBudget.normalizeRecallKey : normalizeRecallKey)
      const recallLoopLine = (typeof recallMod?.RECALL_LOOP_LINE === 'string' && recallMod.RECALL_LOOP_LINE.trim())
        ? recallMod.RECALL_LOOP_LINE.trim()
        : ((typeof recallBudget?.RECALL_LOOP_LINE === 'string' && recallBudget.RECALL_LOOP_LINE.trim())
            ? recallBudget.RECALL_LOOP_LINE.trim()
            : DEFAULT_RECALL_LOOP_LINE)
      const normalizeTopicNameFn = typeof topicsMod?.normalizeTopicName === 'function'
        ? topicsMod.normalizeTopicName
        : fallbackNormalizeTopicName
      const expandTopicAliasesFn = typeof topicsMod?.expandTopicAliases === 'function'
        ? topicsMod.expandTopicAliases
        : fallbackExpandTopicAliases

      updateHostBridge({ selfPath: SELF_FILE_PATH, selfMtimeMs, generation: gen })

      return {
        fs,
        os,
        path,
        zstdDecompressSync,
        selfPath: SELF_FILE_PATH,
        selfMtimeMs,
        vtPath: vendorTokenizerPath,
        vtMtimeMs,
        vtSize,
        vtRevKey,
        lexPath: lexiconIndexPath,
        lexMtimeMs: lexInfo.mtimeMs,
        lexSize: lexInfo.size,
        lexRevKey: lexInfo.revKey,
        lexImportUrl: lexInfo.importUrl,
        lexiconIndexMod,
        hbPath: handoffBuilderPath,
        hbMtimeMs: hbInfo.mtimeMs,
        hbSize: hbInfo.size,
        hbRevKey: hbInfo.revKey,
        hbImportUrl: hbInfo.importUrl,
        handoffBuilderMod,
        generation: gen,
        kbCommon,
        core,
        storeHome,
        paths,
        caches,
        vendorTokenizer,
        parseBlockOrigin: adapterMod.parseBlockOrigin,
        PROTECTED_MAIN_WINDOW_TURNS: handoffBuilderMod.PROTECTED_MAIN_WINDOW_TURNS,
        PROTECTED_MAIN_WINDOW_MAX_UTF8_BYTES: handoffBuilderMod.PROTECTED_MAIN_WINDOW_MAX_UTF8_BYTES,
        PROTECTED_MAIN_WINDOW_MAX_CHARS: handoffBuilderMod.PROTECTED_MAIN_WINDOW_MAX_CHARS,
        PROTECTED_BLOCK_OVERHEAD_BYTES: handoffBuilderMod.PROTECTED_BLOCK_OVERHEAD_BYTES,
        PROTECTED_BLOCK_OVERHEAD_CHARS: handoffBuilderMod.PROTECTED_BLOCK_OVERHEAD_CHARS,
        ANCIENT_UNMERGED_SOFT_CAP_BYTES: handoffBuilderMod.ANCIENT_UNMERGED_SOFT_CAP_BYTES,
        ANCIENT_UNMERGED_SOFT_CAP_CHARS: handoffBuilderMod.ANCIENT_UNMERGED_SOFT_CAP_CHARS,
        ERA_MIN_GRANULARITY_TURNS: handoffBuilderMod.ERA_MIN_GRANULARITY_TURNS,
        ERA_MIN_GRANULARITY_SPANS: handoffBuilderMod.ERA_MIN_GRANULARITY_SPANS,
        ERA_SUMMARY_MAX_UTF8_BYTES: handoffBuilderMod.ERA_SUMMARY_MAX_UTF8_BYTES,
        computeProtectedMainCutoffTurn: handoffBuilderMod.computeProtectedMainCutoffTurn,
        computeDualProtectedCutoffTurn: handoffBuilderMod.computeDualProtectedCutoffTurn,
        extractSummaryText: compactIdx.extractSummaryText,
        executeRecall: compactIdx.executeRecall,
        sanitizeSensitiveSummaryText: typeof handoffBuilderMod?.sanitizeSensitiveSummaryText === 'function'
          ? handoffBuilderMod.sanitizeSensitiveSummaryText
          : compactIdx.sanitizeSensitiveSummaryText,
        asReadOnlyRecallView: parentRecall.asReadOnlyRecallView,
        compactionSpanCount: parentRecall.compactionSpanCount,
        isParentPenetratingTarget: parentRecall.isParentPenetratingTarget,
        parentSessionIdOf: parentRecall.parentSessionIdOf,
        parseRecallTargetUri: archiveScan.parseRecallTargetUri,
        defaultEstimateRecallTokens: recallBudget.defaultEstimateRecallTokens,
        isIndexTierRecallArgs: recallBudget.isIndexTierRecallArgs,
        normalizeRecallKey: normalizeRecallKeyFn,
        normalizeTopicName: normalizeTopicNameFn,
        expandTopicAliases: expandTopicAliasesFn,
        recallLoopLine,
      }
    })().catch((err) => {
      runtimePromise = null
      throw err
    })
  }
  return runtimePromise
}

function isUserSteerEvent(event) {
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

function extractArchiveEventText(ev) {
  if (!ev || typeof ev !== 'object') return ''
  const d = ev.data
  if (!d || typeof d !== 'object') return ''
  const joinBlocks = (blocks) => blocks
    .filter((b) => b && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
  if (typeof d.summary === 'string') return d.summary
  if (Array.isArray(d.summary)) return joinBlocks(d.summary)
  if (typeof d.content === 'string') return d.content
  if (Array.isArray(d.content)) return joinBlocks(d.content)
  const mc = d.message?.content
  if (typeof mc === 'string') return mc
  if (Array.isArray(mc)) return joinBlocks(mc)
  return ''
}

// --- Path & Multi-root helpers ---

function normalizeFsPath(fs, path, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return ''
  let resolved = path.resolve(rawPath.trim())
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native(resolved)
    }
  } catch { /* fall back to resolved */ }
  const stripped = resolved.replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

function isInsideRealDir(fs, path, realBase, realTarget) {
  const base = normalizeFsPath(fs, path, realBase)
  const target = normalizeFsPath(fs, path, realTarget)
  if (!base || !target || base === target) return false
  const rel = path.relative(base, target)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function pathsOverlap(fs, path, pathA, pathB) {
  const a = normalizeFsPath(fs, path, pathA)
  const b = normalizeFsPath(fs, path, pathB)
  if (!a || !b) return false
  if (a === b) return true
  const relAB = path.relative(a, b)
  if (relAB === '' || (!relAB.startsWith('..') && !path.isAbsolute(relAB))) return true
  const relBA = path.relative(b, a)
  return relBA === '' || (!relBA.startsWith('..') && !path.isAbsolute(relBA))
}

function inspectWorkspaceRoot(fs, path, core, rawRoot) {
  const trimmed = String(rawRoot || '').trim()
  if (!trimmed || !path.isAbsolute(trimmed)) {
    return { ok: false, isRp: true, resolved: '', real: '' }
  }
  let resolved
  try {
    resolved = path.resolve(trimmed)
  } catch {
    return { ok: false, isRp: true, resolved: '', real: '' }
  }
  let real = resolved
  let hasEntry = false
  try {
    fs.lstatSync(resolved)
    hasEntry = true
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      return { ok: false, isRp: true, resolved, real: '' }
    }
  }
  if (hasEntry) {
    try {
      real = fs.realpathSync.native(resolved)
    } catch {
      return { ok: false, isRp: true, resolved, real: '' }
    }
  }
  const isRp = core.RP_CWD_RE.test(trimmed) || core.RP_CWD_RE.test(resolved) || core.RP_CWD_RE.test(real)
  return { ok: true, isRp, resolved, real }
}

function rootMatchesRp(fs, path, core, rawRoot) {
  const info = inspectWorkspaceRoot(fs, path, core, rawRoot)
  if (!info.ok) return true // fail-closed on empty/unresolvable root
  return info.isRp
}

// --- Resilient Zstd decoding & 4-slot LRU ---

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid zstd magic at ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved zstd frame bit at ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved zstd block at ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

function decodeSessionBytesResilient(rt, buffer, isZstd) {
  let text = ''
  if (isZstd) {
    const { frames } = scanZstdFrames(buffer)
    const parts = []
    for (const frame of frames) {
      try {
        parts.push(rt.zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
      } catch {
        // Tolerate torn final zstd frame
        break
      }
    }
    sharedState.zstdDecompressCount += 1
    text = parts.join('')
  } else {
    text = buffer.toString('utf8')
  }

  const events = []
  const headerEvents = []
  for (const line of text.split(/\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      // Tolerate truncated trailing JSONL half-line while DSH is actively flushing
      continue
    }
    if (!event || typeof event !== 'object') continue
    if (event.type === 'session' || event.header || event.data?.header) {
      headerEvents.push(event)
    }
    if (typeof event.seq === 'number' && Number.isInteger(event.seq) && event.seq >= 0) {
      events[event.seq] = event
    } else if (event.type !== 'session') {
      events[events.length] = event
    }
  }
  if (headerEvents.length > 0) {
    Object.defineProperty(events, '_headerEvents', {
      value: headerEvents,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }
  return events
}

function isCheckpointEvent(event) {
  return Boolean(
    event?.type === 'user/message'
    && event.surfaceOp !== 'append'
    && (
      event.data?.source?.kind === 'compact-checkpoint'
      || (event.data?.source?.kind === 'plugin' && event.data.source.plugin === 'compact')
    ),
  )
}

const PROTECTED_LINEAGE_HEADER_KEYS = new Set(['parentSession', 'parentSessionId', 'parentId', 'rootSessionId'])
const SESSION_TOP_LEVEL_SKIP_KEYS = new Set(['type', 'seq', 'time', 'data', 'config', 'header'])

export function foldSessionHeaders(events) {
  const header = {}
  if (!Array.isArray(events)) return header
  const seen = new WeakSet()

  const applyEntry = (key, value) => {
    if (key === 'config' || value === undefined) return
    if (PROTECTED_LINEAGE_HEADER_KEYS.has(key)) {
      const prevVal = header[key]
      const hasNonEmptyPrev = typeof prevVal === 'string' && prevVal.trim() !== ''
      const isEmptyIncoming = typeof value !== 'string' || value.trim() === ''
      if (hasNonEmptyPrev && isEmptyIncoming) return
    }
    header[key] = value
  }

  const processEvent = (event) => {
    if (!event || typeof event !== 'object' || seen.has(event)) return
    seen.add(event)
    if (event.type === 'session') {
      for (const [key, value] of Object.entries(event)) {
        if (SESSION_TOP_LEVEL_SKIP_KEYS.has(key)) continue
        applyEntry(key, value)
      }
    }
    for (const candidate of [event.header, event.data?.header]) {
      if (!candidate || typeof candidate !== 'object') continue
      for (const [key, value] of Object.entries(candidate)) {
        applyEntry(key, value)
      }
    }
  }

  if (Array.isArray(events._headerEvents)) {
    for (const event of events._headerEvents) processEvent(event)
  }
  for (const event of events) processEvent(event)
  return header
}

function sessionFromEvents(id, events) {
  const nodes = []
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev) continue
    if (isCheckpointEvent(ev)) {
      nodes.push(typeof ev.seq === 'number' ? ev.seq : i)
    } else if (ev.surfaceOp === 'append') {
      nodes.push(typeof ev.seq === 'number' ? ev.seq : i)
    }
  }
  const header = { ...foldSessionHeaders(events), id }
  return {
    id,
    header,
    meta: header,
    events,
    surface: { nodes, replaceGeneration: nodes.some((s) => isCheckpointEvent(events[s])) ? 1 : 0 },
    snapshotEvents() { return events },
  }
}

function findSessionArtifact(rt, sessionId) {
  const { fs, path, storeHome } = rt
  if (!sessionId || /[\\/]/.test(sessionId) || sessionId.includes('..')) return null

  const candidateIds = [sessionId]
  if (sessionId.startsWith('session-')) candidateIds.push(sessionId.slice('session-'.length))
  else candidateIds.push(`session-${sessionId}`)

  const root = path.join(storeHome, 'sessions')
  if (fs.existsSync(root)) {
    let projects = []
    try { projects = fs.readdirSync(root, { withFileTypes: true }) } catch { projects = [] }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      for (const cid of candidateIds) {
        const dir = path.join(root, project.name, cid)
        for (const fileName of ['session.jsonl.zstd', 'session.jsonl']) {
          const full = path.join(dir, fileName)
          if (fs.existsSync(full)) return { filePath: full, resolvedId: cid }
        }
      }
    }
  }

  // Fallback to pure-AGY isolated archive directory (`antigravity-sessions/native-archives/<cid>`)
  const nativeRoot = path.join(storeHome, 'antigravity-sessions', 'native-archives')
  if (fs.existsSync(nativeRoot)) {
    for (const cid of candidateIds) {
      const dir = path.join(nativeRoot, cid)
      for (const fileName of ['session.jsonl.zstd', 'session.jsonl']) {
        const full = path.join(dir, fileName)
        if (fs.existsSync(full)) return { filePath: full, resolvedId: cid }
      }
    }
  }
  return null
}

function loadSessionCached(rt, sessionId) {
  const located = findSessionArtifact(rt, sessionId)
  if (!located) return null
  const { filePath } = located
  const rev = rt.kbCommon.statRevSync(filePath)
  if (!rev) return null

  const cached = zstdSessionCache.get(filePath)
  if (cached && cached.rev === rev) {
    // Refresh LRU recency
    zstdSessionCache.delete(filePath)
    zstdSessionCache.set(filePath, cached)
    return cached.session
  }

  const bytes = rt.fs.readFileSync(filePath)
  const events = decodeSessionBytesResilient(rt, bytes, filePath.endsWith('.zstd'))
  const session = sessionFromEvents(sessionId, events)

  if (zstdSessionCache.has(filePath)) zstdSessionCache.delete(filePath)
  zstdSessionCache.set(filePath, { rev, session })
  while (zstdSessionCache.size > ZSTD_LRU_MAX) {
    zstdSessionCache.delete(zstdSessionCache.keys().next().value)
  }
  return session
}

function loadAncestorChainStrict(rt, startSessionId, maxHops = MAX_ANCESTOR_HOPS) {
  const sessions = new Map()
  const visited = new Set()
  const orderedIds = []

  const addVariants = (sid, sess) => {
    sessions.set(sid, sess)
    visited.add(sid)
    if (sid.startsWith('session-')) {
      const bare = sid.slice('session-'.length)
      if (bare) {
        visited.add(bare)
        if (!sessions.has(bare)) sessions.set(bare, sess)
      }
    } else {
      const prefixed = `session-${sid}`
      visited.add(prefixed)
      if (!sessions.has(prefixed)) sessions.set(prefixed, sess)
    }
  }

  const child = startSessionId ? loadSessionCached(rt, startSessionId) : null
  if (child) {
    addVariants(startSessionId, child)
    orderedIds.push(startSessionId)
  }

  let current = child
  for (let hop = 1; hop <= maxHops && current; hop++) {
    const parentId = rt.parentSessionIdOf(current)
    if (!parentId || visited.has(parentId)) break
    visited.add(parentId)
    const parent = loadSessionCached(rt, parentId)
    if (!parent) break
    addVariants(parentId, parent)
    orderedIds.push(parentId)
    current = parent
  }

  return { child, sessions, visited, orderedIds }
}

// --- Strict Fail-Closed RP Domain Classification (RFC v0.3 Final §2 Issue 6.2) ---

function hasOpenPauseWindow(ledgerState) {
  return Boolean(
    Array.isArray(ledgerState?.globalDefaultPauseWindows)
    && ledgerState.globalDefaultPauseWindows.some((w) => w && w.to == null),
  )
}

function matchesDirectRpByVariants(sidVariants, rpState, ledgerState) {
  for (const sid of sidVariants) {
    if (rpState?.enabled?.has(sid) || rpState?.disabled?.has(sid) || ledgerState?.rpSessions?.has(sid)) {
      return true
    }
  }
  return false
}

function normalizeHeaderForDiskDomain(rt, session) {
  const baseHeader = { ...(session?.header || {}) }
  const pid = rt.parentSessionIdOf(session)
  if (pid && !baseHeader.parentSession) {
    baseHeader.parentSession = pid
  }
  return baseHeader
}

function classifyDirectCallerIsRp(rt, { ownSession, convId, effectiveRootConvId, dshSessionId, callerWorkspaceIsRp, rpState, ledgerState }) {
  if (callerWorkspaceIsRp) return true
  if (rpState?.globalDefault === true || hasOpenPauseWindow(ledgerState)) return true
  const variants = rt.kbCommon.collectSessionIdVariants(convId, effectiveRootConvId, rt.storeHome, [dshSessionId])
  if (matchesDirectRpByVariants(variants, rpState, ledgerState)) return true
  const h = ownSession?.header || {}
  if (h.rp === true || h.kind === 'rp') return true
  if (h.cwd && rt.core.RP_CWD_RE.test(String(h.cwd))) return true
  return false
}

function classifySessionDomainStrict(rt, targetSession, { rpState, ledgerState, convId = '', effectiveRootConvId = '', chainSessions = null }) {
  if (!rpState || rpState.unreadable === true) {
    return { domain: 'unreadable', unreadable: true }
  }
  if (rpState.globalDefault === true || hasOpenPauseWindow(ledgerState)) {
    return { domain: 'rp', unreadable: false }
  }
  if (!targetSession || !targetSession.id) {
    return { domain: 'rp', unreadable: false }
  }

  // Check target's own variants directly against rpState + ledgerState
  const targetVariants = rt.kbCommon.collectSessionIdVariants('', '', null, [targetSession.id])
  if (matchesDirectRpByVariants(targetVariants, rpState, ledgerState)) {
    return { domain: 'rp', unreadable: false }
  }

  // Build normalized parentMap (4 hops) so `header.parentSessionId` is normalized to `header.parentSession`
  const parentMap = new Map()
  const walkVisited = new Set()
  const addAncestorsToMap = (sess, depth) => {
    if (!sess || depth > MAX_ANCESTOR_HOPS) return
    const pid = rt.parentSessionIdOf(sess)
    if (!pid || walkVisited.has(pid)) return
    walkVisited.add(pid)
    const parentSess = chainSessions?.get?.(pid) || loadSessionCached(rt, pid)
    if (parentSess) {
      const pHeader = normalizeHeaderForDiskDomain(rt, parentSess)
      const pVariants = rt.kbCommon.collectSessionIdVariants('', '', null, [pid, parentSess.id])
      const directRp = matchesDirectRpByVariants(pVariants, rpState, ledgerState)
      parentMap.set(pid, {
        header: pHeader,
        domain: directRp ? 'rp' : undefined,
      })
      addAncestorsToMap(parentSess, depth + 1)
    } else {
      const pVariants = rt.kbCommon.collectSessionIdVariants('', '', null, [pid])
      if (matchesDirectRpByVariants(pVariants, rpState, ledgerState)) {
        parentMap.set(pid, { domain: 'rp' })
      }
    }
  }
  addAncestorsToMap(targetSession, 1)

  const normHeader = normalizeHeaderForDiskDomain(rt, targetSession)
  const diskDomain = rt.core.classifyDiskDomain(targetSession.id, normHeader, rpState, ledgerState, parentMap)
  if (diskDomain === 'rp') {
    return { domain: 'rp', unreadable: false }
  }

  // If evaluating the bound caller itself, also check convId variants via handoffs/conv-<convId>.json
  if (convId || effectiveRootConvId) {
    const convVariants = rt.kbCommon.collectSessionIdVariants(convId, effectiveRootConvId, rt.storeHome, [targetSession.id])
    if (matchesDirectRpByVariants(convVariants, rpState, ledgerState)) {
      return { domain: 'rp', unreadable: false }
    }
  }

  return { domain: 'general', unreadable: false }
}

// --- Archive-Route-Guard rewrite: DSH subagent(...) -> AGY invoke_subagent(...) ---

function rewriteArchiveRouteToAgyInvokeSubagent(text) {
  if (typeof text !== 'string' || !text.includes('subagent(')) return text
  return text.replace(
    /subagent\(\{\s*run_in_background:\s*false,\s*description:\s*"([^"]*)",\s*prompt:\s*"([\s\S]*?)"\s*\}\)(?=(?:\s*$|\s*\]|\r?\n|\s*\[))/g,
    (_, _desc, promptBody) => {
      const normalized = promptBody.replace(/\\"/g, '"')
      return `invoke_subagent({ TypeName: "research", Role: "Archive Researcher", Prompt: ${JSON.stringify(normalized)} })`
    },
  )
}

function readConvBinding(rt, convId) {
  if (!SAFE_CONV_ID_RE.test(convId)) return null
  const filePath = rt.path.join(rt.storeHome, 'antigravity-sessions', 'handoffs', `conv-${convId}.json`)
  try {
    if (!rt.fs.existsSync(filePath)) return null
    const parsed = JSON.parse(rt.fs.readFileSync(filePath, 'utf8'))
    const dshSessionId = typeof parsed?.dshSessionId === 'string' ? parsed.dshSessionId.trim() : ''
    const boundCwd = typeof parsed?.cwd === 'string' ? parsed.cwd.trim() : ''
    if (!dshSessionId) return null
    return { dshSessionId, boundCwd, raw: parsed }
  } catch {
    return null
  }
}

// --- Pillar 3: 4-hop bidirectional subagent parent verification ---

function extractConversationIdMatch(val, targetId, allowTextPattern = false, depth = 0) {
  if (!val || depth > 6) return false
  if (typeof val === 'string') {
    if (!val.includes(targetId)) return false
    const trimmed = val.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        if (extractConversationIdMatch(JSON.parse(trimmed), targetId, allowTextPattern, depth + 1)) {
          return true
        }
      } catch { /* fall through */ }
    }
    if (allowTextPattern) {
      const re = /(?:"?(?:conversationId|conversation_id|subagentConversationId|subagent_conversation_id|childConversationId)"?\s*[:=]\s*["']?)([A-Za-z0-9_-]{4,128})/gi
      for (const m of val.matchAll(re)) {
        if (m[1] === targetId) return true
      }
    }
    return false
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      if (extractConversationIdMatch(item, targetId, allowTextPattern, depth + 1)) return true
    }
    return false
  }
  if (typeof val === 'object') {
    for (const k of ['conversationId', 'conversation_id', 'subagentConversationId', 'subagent_conversation_id', 'childConversationId']) {
      if (typeof val[k] === 'string' && val[k].trim() === targetId) return true
    }
    for (const v of Object.values(val)) {
      if (extractConversationIdMatch(v, targetId, allowTextPattern, depth + 1)) return true
    }
  }
  return false
}

function transcriptConfirmsSubagentChild(fs, trPath, childConvId) {
  let st
  try {
    st = fs.statSync(trPath)
  } catch {
    return false
  }
  if (!st.isFile() || st.size <= 0) return false

  const invokeCallIds = new Set()
  let lastStepWasUntaggedInvokeSubagent = false

  const inspectLine = (rawLine) => {
    const hasInvoke = rawLine.includes('invoke_subagent')
    const hasChild = rawLine.includes(childConvId)
    if (!hasInvoke && !hasChild) {
      if (lastStepWasUntaggedInvokeSubagent && rawLine.includes('"type"')) {
        lastStepWasUntaggedInvokeSubagent = false
      }
      return false
    }
    const trimmed = rawLine.trim()
    if (!trimmed) return false
    let step
    try {
      step = JSON.parse(trimmed)
    } catch {
      return false
    }
    if (!step || typeof step !== 'object') return false

    const stepType = String(step.type || '').trim().toUpperCase()
    if (stepType === 'USER_INPUT' || stepType === 'SYSTEM_MESSAGE' || stepType === 'CHECKPOINT') {
      lastStepWasUntaggedInvokeSubagent = false
      return false
    }

    if (stepType === 'PLANNER_RESPONSE') {
      lastStepWasUntaggedInvokeSubagent = false
      const calls = step.tool_calls
        || step.toolCalls
        || step.plannerResponse?.toolCalls
        || step.planner_response?.tool_calls
        || []
      if (Array.isArray(calls)) {
        for (const tc of calls) {
          if (!tc || typeof tc !== 'object') continue
          const name = String(tc.name || tc.toolName || tc.function?.name || '').trim().toLowerCase()
          if (name !== 'invoke_subagent') continue
          const callId = String(tc.id || tc.call_id || tc.callId || tc.tool_call_id || tc.toolCallId || '').trim()
          if (callId) {
            invokeCallIds.add(callId)
          } else {
            lastStepWasUntaggedInvokeSubagent = true
          }
          if (hasChild) {
            for (const resField of [tc.result, tc.output, tc.response, tc.subagent]) {
              if (resField && extractConversationIdMatch(resField, childConvId, true)) {
                return true
              }
            }
          }
        }
      }
      return false
    }

    const prevUntagged = lastStepWasUntaggedInvokeSubagent
    lastStepWasUntaggedInvokeSubagent = false
    if (!hasChild) return false

    // Direct subagent step type or explicit structured `subagent` object
    if (/SUBAGENT/i.test(stepType) || (step.subagent && typeof step.subagent === 'object')) {
      if (extractConversationIdMatch(step.subagent || step, childConvId, true)) {
        return true
      }
    }

    // Tool response / generic step from `invoke_subagent` (matched by tool name, callId, or immediate untagged follow-up)
    const stepToolName = String(
      step.tool_name
      || step.toolName
      || step.name
      || step.tool
      || step.toolResponse?.name
      || step.toolResponse?.toolName
      || step.tool_response?.name
      || step.tool_response?.tool_name
      || step.toolResult?.name
      || step.toolResult?.toolName
      || step.tool_result?.name
      || step.tool_result?.tool_name
      || step.toolCall?.name
      || step.tool_call?.name
      || step.generic?.toolName
      || step.generic?.tool_name
      || step.generic?.name
      || step.data?.name
      || '',
    ).trim().toLowerCase()

    const stepCallId = String(
      step.tool_call_id
      || step.toolCallId
      || step.call_id
      || step.callId
      || step.toolResponse?.toolCallId
      || step.toolResponse?.callId
      || step.tool_response?.tool_call_id
      || step.tool_response?.call_id
      || step.toolResult?.toolCallId
      || step.tool_result?.tool_call_id
      || step.toolCall?.id
      || step.tool_call?.id
      || step.generic?.toolCallId
      || step.generic?.tool_call_id
      || step.data?.callId
      || '',
    ).trim()

    const isInvokeSubagentStep = (
      stepToolName === 'invoke_subagent'
      || (Boolean(stepCallId) && invokeCallIds.has(stepCallId))
      || (prevUntagged && !stepToolName && (
        stepType === 'TOOL_RESPONSE'
        || stepType === 'TOOL_RESULT'
        || stepType === 'GENERIC'
        || stepType.includes('TOOL')
      ))
    )
    if (!isInvokeSubagentStep) return false

    return extractConversationIdMatch(step, childConvId, true)
  }

  const fd = fs.openSync(trPath, 'r')
  try {
    const startPos = st.size > SUBAGENT_TRANSCRIPT_MAX_BYTES ? (st.size - SUBAGENT_TRANSCRIPT_MAX_BYTES) : 0
    const chunkSize = 1024 * 1024
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, st.size - startPos)))
    let pos = startPos
    let leftover = ''
    let skippedPartial = startPos === 0
    while (pos < st.size) {
      const toRead = Math.min(buf.length, st.size - pos)
      const n = fs.readSync(fd, buf, 0, toRead, pos)
      if (n <= 0) break
      pos += n
      const chunkStr = leftover + buf.subarray(0, n).toString('utf8')
      const lines = chunkStr.split('\n')
      leftover = lines.pop() || ''
      for (const rawLine of lines) {
        if (!skippedPartial) {
          skippedPartial = true
          continue
        }
        if (inspectLine(rawLine)) return true
      }
    }
    if (leftover.trim() && inspectLine(leftover)) return true
  } catch {
    return false
  } finally {
    try { fs.closeSync(fd) } catch { /* ignore */ }
  }
  return false
}

function resolveBrainBaseDirs(fs, os, path, opts = {}) {
  const env = opts.env || process.env
  const rawDirs = []
  if (Array.isArray(opts.brainRoots)) {
    for (const d of opts.brainRoots) {
      if (typeof d === 'string' && d.trim()) rawDirs.push(path.resolve(d.trim()))
    }
  }
  if (typeof env?.AGY_BRAIN_ROOT === 'string' && env.AGY_BRAIN_ROOT.trim()) {
    rawDirs.push(path.resolve(env.AGY_BRAIN_ROOT.trim()))
  }
  try {
    const home = os.homedir()
    if (home) {
      rawDirs.push(path.join(home, '.gemini', 'antigravity', 'brain'))
      rawDirs.push(path.join(home, '.gemini', 'antigravity-cli', 'brain'))
    }
  } catch { /* ignore */ }

  const out = []
  const seen = new Set()
  for (const dir of rawDirs) {
    try {
      if (!fs.existsSync(dir)) continue
      const real = fs.realpathSync.native(dir)
      if (!fs.statSync(real).isDirectory()) continue
      const key = process.platform === 'win32' ? real.toLowerCase() : real
      if (!seen.has(key)) {
        seen.add(key)
        out.push(real)
      }
    } catch { /* skip unreadable */ }
  }
  return out
}

function resolveSubagentParentFromTranscriptCore(deps, startConvId, opts = {}) {
  const { fs, os, path } = deps
  const startId = typeof startConvId === 'string' ? startConvId.trim() : ''
  if (!startId || !SAFE_CONV_ID_RE.test(startId)) return null

  const maxHops = Number.isInteger(opts.maxHops) && opts.maxHops > 0
    ? Math.min(opts.maxHops, MAX_ANCESTOR_HOPS)
    : MAX_ANCESTOR_HOPS
  const maxScanDirs = Number.isInteger(opts.maxScanDirs) && opts.maxScanDirs > 0
    ? opts.maxScanDirs
    : SUBAGENT_BRAIN_SCAN_MAX
  const hasBinding = typeof opts.hasBinding === 'function' ? opts.hasBinding : null
  const brainDirs = resolveBrainBaseDirs(fs, os, path, opts)
  if (brainDirs.length === 0) return null

  const visited = new Set([startId])
  const chain = []
  let currentId = startId
  let matchedBrainBaseDir = ''

  for (let hop = 1; hop <= maxHops; hop++) {
    let foundParentId = ''
    for (const realBase of brainDirs) {
      // Reverse containment check: `<brainBaseDir>/<currentId>` must exist and resolve strictly inside `<brainBaseDir>`
      const childDir = path.join(realBase, currentId)
      let realChild
      try {
        if (!fs.existsSync(childDir)) continue
        realChild = fs.realpathSync.native(childDir)
        if (!fs.statSync(realChild).isDirectory()) continue
      } catch {
        continue
      }
      if (!isInsideRealDir(fs, path, realBase, realChild)) {
        continue
      }

      let entries = []
      try {
        entries = fs.readdirSync(realBase, { withFileTypes: true })
      } catch {
        continue
      }

      const candidates = []
      for (const ent of entries) {
        const candId = ent.name
        if (!candId || candId === currentId || visited.has(candId) || !SAFE_CONV_ID_RE.test(candId)) continue
        const candDir = path.join(realBase, candId)
        try {
          const realCandDir = fs.realpathSync.native(candDir)
          if (!isInsideRealDir(fs, path, realBase, realCandDir)) continue
          const logsDir = path.join(realCandDir, '.system_generated', 'logs')
          let trPath = path.join(logsDir, 'transcript.jsonl')
          if (!fs.existsSync(trPath)) {
            trPath = path.join(logsDir, 'transcript_full.jsonl')
            if (!fs.existsSync(trPath)) continue
          }
          const realTr = fs.realpathSync.native(trPath)
          if (!isInsideRealDir(fs, path, realCandDir, realTr)) continue
          const trSt = fs.statSync(realTr)
          if (!trSt.isFile() || trSt.size <= 0) continue
          candidates.push({ candId, trPath: realTr, mtimeMs: trSt.mtimeMs })
        } catch {
          continue
        }
      }

      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
      const limited = candidates.slice(0, maxScanDirs)
      for (const cand of limited) {
        if (transcriptConfirmsSubagentChild(fs, cand.trPath, currentId)) {
          foundParentId = cand.candId
          matchedBrainBaseDir = realBase
          break
        }
      }
      if (foundParentId) break
    }

    if (!foundParentId) break
    visited.add(foundParentId)
    chain.push(foundParentId)
    if (hasBinding && hasBinding(foundParentId)) {
      return {
        rootConvId: foundParentId,
        directParentConvId: chain[0],
        hops: chain.length,
        chain,
        brainBaseDir: matchedBrainBaseDir,
      }
    }
    currentId = foundParentId
  }

  if (chain.length === 0) return null
  return {
    rootConvId: chain[chain.length - 1],
    directParentConvId: chain[0],
    hops: chain.length,
    chain,
    brainBaseDir: matchedBrainBaseDir,
  }
}

export function resolveSubagentParentFromTranscript(rtOrConvId, convIdOrOpts, maybeOpts) {
  const hasRtFirst = Boolean(rtOrConvId && typeof rtOrConvId === 'object' && rtOrConvId.fs && rtOrConvId.path)
  if (hasRtFirst) {
    return resolveSubagentParentFromTranscriptCore(
      { fs: rtOrConvId.fs, os: rtOrConvId.os, path: rtOrConvId.path },
      convIdOrOpts,
      maybeOpts || {},
    )
  }
  const convId = rtOrConvId
  const opts = (convIdOrOpts && typeof convIdOrOpts === 'object') ? convIdOrOpts : {}
  if (opts.fs && opts.os && opts.path) {
    return resolveSubagentParentFromTranscriptCore(
      { fs: opts.fs, os: opts.os, path: opts.path },
      convId,
      opts,
    )
  }
  return Promise.all([import('node:fs'), import('node:os'), import('node:path')]).then(([fsMod, osMod, pathMod]) =>
    resolveSubagentParentFromTranscriptCore(
      {
        fs: opts.fs || fsMod.default || fsMod,
        os: opts.os || osMod.default || osMod,
        path: opts.path || pathMod.default || pathMod,
      },
      convId,
      opts,
    ))
}

// --- Alignment 6: Duplicate Recall Loop Key Normalization ---

export function normalizeRecallKey(args = {}) {
  const target = typeof args?.target === 'string' ? args.target.trim().replace(/\s+/g, ' ').toLowerCase() : ''
  const mode = typeof args?.mode === 'string' && args.mode.trim() ? args.mode.trim().toLowerCase() : 'full'
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  const lineRange = Array.isArray(args?.line_range)
    ? args.line_range.map((n) => Number(n)).filter((n) => Number.isFinite(n)).join(',')
    : ''
  return JSON.stringify([target, mode, query, lineRange])
}

function computeRecallLoopKey(rt, args) {
  if (typeof rt?.normalizeRecallKey === 'function') {
    try {
      const k = rt.normalizeRecallKey(args)
      if (typeof k === 'string' && k) return k
    } catch { /* fall back to local */ }
  }
  return normalizeRecallKey(args)
}

// --- Pillar 4 (v3.6): Zero-Destruction Token-Tiered Passthrough + Non-Destructive [Recall-Route-Hint] ---

export function isSmallTurnRangeTarget(rawTarget) {
  const m = /^@turn:(\d+)(?:\.\.(\d+))?(?=$|[?\s])/i.exec(String(rawTarget || '').trim())
  if (!m) return false
  const a = Number(m[1])
  const b = m[2] !== undefined ? Number(m[2]) : a
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(b - a) + 1 <= 3
}

export function applyRecallBurnGuard(
  text,
  {
    targetRaw = '',
    mode = '',
    query = '',
    isAgySubagent = false,
    hasMore = undefined,
    nextLineRange = null,
    disableBurnGuard = process.env.AGY_DISABLE_BURN_GUARD === '1',
  } = {},
) {
  const s = String(text ?? '')
  const rawTarget = String(targetRaw || '').trim()
  const isSmallDirectTurn = isSmallTurnRangeTarget(rawTarget)
  const inferredHasMore = hasMore === undefined
    ? /\[More (?:lines available|archive lines)\b/i.test(s)
    : Boolean(hasMore)

  // v3.6: NEVER destroy or discard already-recalled content!
  // Only append a compact 3-line [Recall-Route-Hint] footer when main session hits a multi-page broad span/turn/archive (`hasMore === true`).
  if (
    disableBurnGuard
    || isAgySubagent
    || mode === 'summaries_only'
    || isSmallDirectTurn
    || /^@search(?=$|[:\s?])/i.test(rawTarget)
    || !/^@(?:span|turn|archive):/i.test(rawTarget)
    || s.includes('Archive-Route-Guard')
    || !inferredHasMore
  ) {
    return { intercepted: false, routedHint: false, text: s }
  }

  const nextRangeNote = Array.isArray(nextLineRange) && nextLineRange.length >= 2
    ? ` (next line_range=[${nextLineRange[0]}, ${nextLineRange[1]}])`
    : ''
  const queryPart = query ? ` (${query})` : ''
  const subPrompt = `【1. 主会话已知背景与消歧】<消歧实体与已知进展 <=50字>\n【2. 候选检索范围】${rawTarget}${queryPart}\n【3. 转述后的调查问题与返回契约】<沙箱先 @search 再精读，仅回 <=250字结论/原话>`
  const hintBlock = [
    `[Recall-Route-Hint: 已按整行边界无损返回首屏归档原文${nextRangeNote}；仍有剩余行，请勿在主会话连续翻页，后续下钻请交由 Archive Memory Reader 子会话完成！]`,
    `优先 send_message 复用 ## 2.5 的 Archive Memory Reader（<=3次），或调用（保持默认 Model: "inherit"）：invoke_subagent({ TypeName: "research", Role: "Archive Memory Reader", Prompt: ${JSON.stringify(subPrompt)} })`,
    `🚫 严禁主会话调用 read_file / grep_search / shell 直接偷读 .system_generated/logs/transcript*.jsonl！`,
  ].join('\n')
  return { intercepted: false, routedHint: true, text: `${s}\n\n${hintBlock}` }
}

/**
 * Resolve a cross-track `@span:S<start>-<end>` (e.g. staged by `stageAgy400kLosslessCompaction`
 * on a DSH-bound passthrough session) to its recorded `turns` range (`1..N`) via:
 *   1. Inline `turns:<spec>` on the target string itself
 *   2. `<storeHome>/context-compact/topic-backfill/<sessionId>.json`
 *   3. `<storeHome>/antigravity-sessions/handoffs/handoff-<effectiveRootConvId>.json`
 */
function resolveCrossTrackSpanFallbackTurns(rt, { targetRaw, targetSession, dshSessionId, effectiveRootConvId }) {
  const base = String(targetRaw || '').split('?')[0].trim()
  const m = /^(?:@?span:)?(S\d+\s*-\s*\d+(?:\+S\d+-\d+)*)(?:\s+turns:([\d,..-]+))?$/i.exec(base)
  if (!m) return null

  const wantedSpan = `@span:${m[1].replace(/\s+/g, '')}`
  const wantedLower = wantedSpan.toLowerCase()
  const inlineTurns = m[2] ? m[2].trim() : ''
  if (inlineTurns) {
    return { spanTag: wantedSpan, turnsSpec: inlineTurns, source: 'inline' }
  }

  const normalizeEntrySpan = (raw) => {
    const hit = /@?span:(S\d+-\d+(?:\+S\d+-\d+)*)/i.exec(String(raw || ''))
    return hit ? `@span:${hit[1]}`.toLowerCase() : ''
  }
  const extractInlineTurns = (raw) => /\bturns:([\d,..-]+)/i.exec(String(raw || ''))?.[1]?.trim() || ''

  const sid = String(targetSession?.id || dshSessionId || '').trim()
  const sidCandidates = []
  if (sid) {
    sidCandidates.push(sid)
    if (sid.startsWith('session-')) sidCandidates.push(sid.slice('session-'.length))
    else sidCandidates.push(`session-${sid}`)
  }

  for (const candidateSid of sidCandidates) {
    if (!candidateSid || /[\\/]/.test(candidateSid) || candidateSid.includes('..')) continue
    const bfPath = rt.path.join(rt.storeHome, 'context-compact', 'topic-backfill', `${candidateSid}.json`)
    try {
      if (!rt.fs.existsSync(bfPath)) continue
      const parsed = JSON.parse(rt.fs.readFileSync(bfPath, 'utf8'))
      const entries = Array.isArray(parsed?.entries) ? parsed.entries : []
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]
        if (!entry || typeof entry !== 'object') continue
        if (normalizeEntrySpan(entry.span) !== wantedLower) continue
        const turnsSpec = (typeof entry.turns === 'string' && entry.turns.trim())
          ? entry.turns.trim()
          : extractInlineTurns(entry.span)
        if (turnsSpec) {
          return { spanTag: wantedSpan, turnsSpec, source: 'topic-backfill' }
        }
      }
    } catch {
      // ignore malformed backfill
    }
  }

  if (effectiveRootConvId && SAFE_CONV_ID_RE.test(effectiveRootConvId)) {
    const hoPath = rt.path.join(rt.storeHome, 'antigravity-sessions', 'handoffs', `handoff-${effectiveRootConvId}.json`)
    try {
      if (rt.fs.existsSync(hoPath)) {
        const ho = JSON.parse(rt.fs.readFileSync(hoPath, 'utf8'))
        const blocks = Array.isArray(ho?.summaryBlocks) ? ho.summaryBlocks : []
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i]
          if (!b || typeof b !== 'object') continue
          const tagSpan = normalizeEntrySpan(b.recallTag || b.text)
          if (tagSpan !== wantedLower) continue
          const turnsSpec = (typeof b.turns === 'string' && b.turns.trim())
            ? b.turns.trim()
            : extractInlineTurns(b.recallTag || b.text)
          if (turnsSpec) {
            return { spanTag: wantedSpan, turnsSpec, source: 'handoff' }
          }
        }
        const tags = Array.isArray(ho?.recallTags) ? ho.recallTags : []
        for (let i = tags.length - 1; i >= 0; i--) {
          const tagStr = String(tags[i] || '')
          if (normalizeEntrySpan(tagStr) !== wantedLower) continue
          const turnsSpec = extractInlineTurns(tagStr)
          if (turnsSpec) {
            return { spanTag: wantedSpan, turnsSpec, source: 'handoff' }
          }
        }
      }
    } catch {
      // ignore malformed handoff
    }
  }

  return null
}

// --- v2.0 Index Granularity: CompactTurnIndex LRU, `@search` Hit Map & SpanFacetCard Views ---

function nowPerfMs() {
  if (typeof globalThis.performance?.now === 'function') {
    return globalThis.performance.now()
  }
  return Date.now()
}

function safeTrimUtf16(str, maxChars, suffix = '…') {
  const s = String(str ?? '')
  if (s.length <= maxChars) return s
  const cutLen = Math.max(0, maxChars - suffix.length)
  let head = s.slice(0, cutLen)
  if (head.length > 0) {
    const lastCode = head.charCodeAt(head.length - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) head = head.slice(0, -1)
  }
  return `${head.trimEnd()}${suffix}`
}

function parseRecallTargetSafe(rt, targetRaw) {
  try {
    const parsed = rt.parseRecallTargetUri(targetRaw)
    if (parsed && typeof parsed === 'object') return parsed
  } catch { /* fall through to lightweight URI query parser */ }
  const qIdx = targetRaw.indexOf('?')
  const params = {}
  if (qIdx >= 0) {
    try {
      const sp = new URLSearchParams(targetRaw.slice(qIdx + 1))
      for (const [k, v] of sp.entries()) params[k] = v
    } catch { /* ignore malformed query string */ }
  }
  return {
    base: qIdx >= 0 ? targetRaw.slice(0, qIdx).trim() : targetRaw.trim(),
    params,
  }
}

function computeLastEventSeq(events) {
  if (!Array.isArray(events) || events.length === 0) return -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && typeof ev === 'object') {
      return typeof ev.seq === 'number' ? ev.seq : i
    }
  }
  return -1
}

function getOrBuildTurnSearchIndex(rt, session) {
  const vt = rt?.vendorTokenizer
  if (!vt || typeof vt.buildCompactTurnIndex !== 'function') return null
  const events = Array.isArray(session?.events) ? session.events : []
  const sessionId = String(session?.id || 'unknown')
  const lastSeq = computeLastEventSeq(events)
  const cacheKey = `${sessionId}:${events.length}:${lastSeq}`
  const cached = turnSearchIndexCache.get(cacheKey)
  if (cached && cached.eventsRef === events) {
    turnSearchIndexCache.delete(cacheKey)
    turnSearchIndexCache.set(cacheKey, cached)
    return { index: cached.index, cacheHit: true }
  }
  const built = vt.buildCompactTurnIndex(events)
  turnSearchIndexCache.set(cacheKey, { eventsRef: events, index: built })
  while (turnSearchIndexCache.size > TURN_INDEX_LRU_MAX) {
    turnSearchIndexCache.delete(turnSearchIndexCache.keys().next().value)
  }
  return { index: built, cacheHit: false }
}

function normalizeSpanKey(raw) {
  const s = String(raw || '')
  const m = /@?span:(S\d+\s*-\s*\d+(?:\+S\d+\s*-\s*\d+)*)/i.exec(s)
    || /\b(S\d+\s*-\s*\d+(?:\+S\d+\s*-\s*\d+)*)\b/i.exec(s)
  if (!m) return ''
  return `@span:${m[1].replace(/\s+/g, '')}`.toLowerCase()
}

function canonicalSpanTag(raw) {
  const s = String(raw || '')
  const m = /@?span:(S\d+\s*-\s*\d+(?:\+S\d+\s*-\s*\d+)*)/i.exec(s)
    || /\b(S\d+\s*-\s*\d+(?:\+S\d+\s*-\s*\d+)*)\b/i.exec(s)
  if (!m) return ''
  return `@span:${m[1].replace(/\s+/g, '').replace(/s/g, 'S')}`
}

function parseSpanSeqBounds(spanStr) {
  const matches = [...String(spanStr || '').matchAll(/S(\d+)\s*-\s*(\d+)/gi)]
  if (matches.length === 0) return null
  let minLeaf = Infinity
  let maxLeaf = -Infinity
  for (const m of matches) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (Number.isFinite(a) && a < minLeaf) minLeaf = a
    if (Number.isFinite(b) && b > maxLeaf) maxLeaf = b
  }
  return Number.isFinite(minLeaf) && Number.isFinite(maxLeaf) ? { minLeaf, maxLeaf } : null
}

function parseTurnsSpecIntervals(turnsSpec) {
  const s = String(turnsSpec || '').trim()
  if (!s) return []
  const intervals = []
  for (const part of s.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const rangeMatch = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(trimmed)
    if (rangeMatch) {
      const a = Number(rangeMatch[1])
      const b = Number(rangeMatch[2])
      if (Number.isFinite(a) && Number.isFinite(b)) {
        intervals.push([Math.min(a, b), Math.max(a, b)])
      }
      continue
    }
    const singleMatch = /^(\d+)$/.exec(trimmed)
    if (singleMatch) {
      const n = Number(singleMatch[1])
      if (Number.isFinite(n)) intervals.push([n, n])
    }
  }
  return intervals
}

function turnMatchesSpec(turn, turnsSpec) {
  if (!Number.isFinite(turn)) return false
  for (const [lo, hi] of parseTurnsSpecIntervals(turnsSpec)) {
    if (turn >= lo && turn <= hi) return true
  }
  return false
}

function turnsSpecWidth(turnsSpec) {
  let width = 0
  for (const [lo, hi] of parseTurnsSpecIntervals(turnsSpec)) {
    width += (hi - lo + 1)
  }
  return width > 0 ? width : Infinity
}

function loadSessionBackfillData(rt, sessionId) {
  const empty = { entries: [], dedupedEntries: [], bySpanKey: new Map(), schemaVersion: 1 }
  const sid = String(sessionId || '').trim()
  if (!sid) return empty
  const sidCandidates = [sid]
  if (sid.startsWith('session-')) sidCandidates.push(sid.slice('session-'.length))
  else sidCandidates.push(`session-${sid}`)

  let parsed = null
  for (const cid of sidCandidates) {
    if (!cid || /[\\/]/.test(cid) || cid.includes('..')) continue
    const bfPath = rt.path.join(rt.storeHome, 'context-compact', 'topic-backfill', `${cid}.json`)
    try {
      if (!rt.fs.existsSync(bfPath)) continue
      const obj = JSON.parse(rt.fs.readFileSync(bfPath, 'utf8'))
      if (obj && typeof obj === 'object') {
        parsed = obj
        break
      }
    } catch { /* ignore malformed backfill */ }
  }
  if (!parsed) return empty

  const rawItems = []
  let order = 0
  if (parsed.bySpan && typeof parsed.bySpan === 'object') {
    for (const [spanKeyRaw, val] of Object.entries(parsed.bySpan)) {
      const spanKey = normalizeSpanKey(spanKeyRaw)
      const spanTag = canonicalSpanTag(spanKeyRaw)
      const bounds = parseSpanSeqBounds(spanTag)
      if (!spanKey || !bounds) continue
      const topics = Array.isArray(val) ? val.map((t) => String(t || '').trim()).filter(Boolean) : []
      rawItems.push({
        order: order++,
        span: spanTag,
        spanTag,
        spanKey,
        minLeaf: bounds.minLeaf,
        maxLeaf: bounds.maxLeaf,
        turns: /\bturns:([\d,..-]+)/i.exec(spanKeyRaw)?.[1]?.trim() || '',
        topics,
        summary: '',
        facets: null,
      })
    }
  }
  if (Array.isArray(parsed.entries)) {
    for (const e of parsed.entries) {
      if (!e || typeof e !== 'object') continue
      const spanRaw = String(e.span || '').trim()
      const spanKey = normalizeSpanKey(spanRaw)
      const spanTag = canonicalSpanTag(spanRaw)
      const bounds = parseSpanSeqBounds(spanTag)
      if (!spanKey || !bounds) continue
      const topics = Array.isArray(e.topics) ? e.topics.map((t) => String(t || '').trim()).filter(Boolean) : []
      const turns = (typeof e.turns === 'string' && e.turns.trim())
        ? e.turns.trim()
        : (/\bturns:([\d,..-]+)/i.exec(spanRaw)?.[1]?.trim() || '')
      const summary = String(e.summary || e.clean_summary || e.text || '').trim()
      const facets = (e.facets && typeof e.facets === 'object') ? e.facets : null
      rawItems.push({
        order: order++,
        span: spanTag,
        spanTag,
        spanKey,
        minLeaf: bounds.minLeaf,
        maxLeaf: bounds.maxLeaf,
        turns,
        topics,
        summary,
        facets,
      })
    }
  }

  const bySpanKey = new Map()
  for (const item of rawItems) {
    const prev = bySpanKey.get(item.spanKey)
    if (!prev) {
      bySpanKey.set(item.spanKey, item)
      continue
    }
    const prevScore = (prev.facets ? 4 : 0) + (prev.summary ? 2 : 0) + (prev.turns ? 1 : 0)
    const curScore = (item.facets ? 4 : 0) + (item.summary ? 2 : 0) + (item.turns ? 1 : 0)
    if (curScore > prevScore || (curScore === prevScore && item.order >= prev.order)) {
      bySpanKey.set(item.spanKey, {
        ...prev,
        ...item,
        facets: item.facets || prev.facets,
        turns: item.turns || prev.turns,
        topics: item.topics.length > 0 ? item.topics : prev.topics,
        summary: item.summary || prev.summary,
      })
    }
  }

  const entries = [...bySpanKey.values()].sort(
    (a, b) => (a.minLeaf - b.minLeaf) || (a.maxLeaf - b.maxLeaf) || (a.order - b.order),
  )
  const dedupedEntries = entries.filter((a) => {
    for (const b of entries) {
      if (a === b) continue
      if (b.minLeaf <= a.minLeaf && b.maxLeaf >= a.maxLeaf) {
        if (b.minLeaf < a.minLeaf || b.maxLeaf > a.maxLeaf) return false
      }
    }
    return true
  })

  return {
    entries,
    dedupedEntries,
    bySpanKey,
    schemaVersion: Number(parsed.schemaVersion) || 1,
  }
}

function extractCheckpointSpans(session) {
  const events = Array.isArray(session?.events) ? session.events : []
  const out = []
  const seen = new Set()
  for (const ev of events) {
    if (!ev || !isCheckpointEvent(ev)) continue
    let text = ''
    if (Array.isArray(ev.data?.content)) {
      text = ev.data.content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
    } else if (typeof ev.data?.content === 'string') {
      text = ev.data.content
    }
    let spanTag = canonicalSpanTag(text)
    if (!spanTag && ev.surfaceOp && typeof ev.surfaceOp === 'object') {
      const s = ev.surfaceOp.startSeq ?? ev.surfaceOp.start
      const e = ev.surfaceOp.endSeq ?? ev.surfaceOp.end
      if (Number.isFinite(s) && Number.isFinite(e)) spanTag = `@span:S${s}-${e}`
    }
    if (!spanTag) continue
    const spanKey = normalizeSpanKey(spanTag)
    if (!spanKey || seen.has(spanKey)) continue
    seen.add(spanKey)
    const bounds = parseSpanSeqBounds(spanTag)
    const turns = /\bturns:([\d,..-]+)/i.exec(text)?.[1]?.trim() || ''
    const topicsMatch = /\btopics:([^\s\]]+)/i.exec(text)
    const topics = topicsMatch ? topicsMatch[1].split(',').map((t) => t.trim()).filter(Boolean) : []
    out.push({
      span: spanTag,
      spanTag,
      spanKey,
      minLeaf: bounds?.minLeaf ?? 0,
      maxLeaf: bounds?.maxLeaf ?? 0,
      turns,
      topics,
      facets: null,
    })
  }
  out.sort((a, b) => (a.minLeaf - b.minLeaf) || (a.maxLeaf - b.maxLeaf))
  return out
}

function hasAnyFacetContent(facets) {
  if (!facets || typeof facets !== 'object') return false
  if (facets.m && typeof facets.m === 'object' && Object.keys(facets.m).length > 0) return true
  if (Array.isArray(facets.r) && facets.r.length > 0) return true
  if (Array.isArray(facets.sym) && facets.sym.length > 0) return true
  if (Array.isArray(facets.anc) && facets.anc.length > 0) return true
  return false
}

function resolveFacetsForSpan(rt, targetSession, spanTag, backfillData, lazyCache) {
  const spanKey = normalizeSpanKey(spanTag)
  if (!spanKey) return null
  if (lazyCache.has(spanKey)) return lazyCache.get(spanKey)

  const entry = backfillData?.bySpanKey?.get(spanKey) || null
  if (entry?.facets && typeof entry.facets === 'object') {
    lazyCache.set(spanKey, entry.facets)
    return entry.facets
  }

  const vt = rt?.vendorTokenizer
  if (!vt || typeof vt.extractSpanFacetsFromEvents !== 'function') {
    lazyCache.set(spanKey, null)
    return null
  }

  const events = Array.isArray(targetSession?.events) ? targetSession.events : []
  if (events.length === 0) {
    lazyCache.set(spanKey, null)
    return null
  }

  let facets = null
  const bounds = parseSpanSeqBounds(spanTag)
  if (bounds) {
    try {
      facets = vt.extractSpanFacetsFromEvents(events, bounds.minLeaf, bounds.maxLeaf)
    } catch {
      facets = null
    }
  }
  // Cross-track fallback: if seq bounds didn't yield facets on this session, resolve by entry.turns
  if ((!facets || !hasAnyFacetContent(facets)) && entry?.turns) {
    const turnEvents = events.filter((ev) => ev && turnMatchesSpec(Number(ev?.data?.turn), entry.turns))
    if (turnEvents.length > 0) {
      try {
        const byTurnFacets = vt.extractSpanFacetsFromEvents(turnEvents, 0, Infinity)
        if (byTurnFacets && hasAnyFacetContent(byTurnFacets)) facets = byTurnFacets
      } catch { /* ignore */ }
    }
  }

  lazyCache.set(spanKey, facets)
  return facets
}

function fallbackFormatFacetSummaryLine(facets, maxChars = TOPIC_FACET_LINE_MAX_CHARS) {
  if (!facets || typeof facets !== 'object') return ''
  const parts = []
  if (facets.m && typeof facets.m === 'object') {
    const mItems = Object.entries(facets.m)
      .filter(([k]) => Boolean(k))
      .slice(0, 3)
      .map(([file, turns]) => {
        const t = Array.isArray(turns) && turns.length > 0 ? `@${turns.join(',')}` : ''
        return `${file}${t}`
      })
    if (mItems.length > 0) parts.push(`M: ${mItems.join(', ')}`)
  }
  if (Array.isArray(facets.sym) && facets.sym.length > 0) {
    const symItems = facets.sym.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 2)
    if (symItems.length > 0) parts.push(`sym: ${symItems.join(', ')}`)
  }
  if (Array.isArray(facets.anc) && facets.anc.length > 0) {
    const ancItems = facets.anc.map((a) => String(a || '').trim()).filter(Boolean).slice(0, 2)
    if (ancItems.length > 0) parts.push(`anc: ${ancItems.join(', ')}`)
  }
  if (parts.length === 0) return ''
  let out = `[${parts.join(' | ')}]`
  if (out.length > maxChars) {
    out = safeTrimUtf16(out, maxChars, '…]')
  }
  return out
}

function renderTopicFacetSummary(rt, facets, maxChars = TOPIC_FACET_LINE_MAX_CHARS) {
  if (!facets || typeof facets !== 'object') return ''
  // Strict storage/view decoupling: NEVER pass read-only `r` into `@topics` catalog summary!
  const writeOnlyFacets = {
    m: (facets.m && typeof facets.m === 'object') ? facets.m : {},
    sym: Array.isArray(facets.sym) ? facets.sym : [],
    anc: Array.isArray(facets.anc) ? facets.anc : [],
  }
  let line = ''
  if (typeof rt?.vendorTokenizer?.formatFacetSummaryLine === 'function') {
    try {
      line = String(rt.vendorTokenizer.formatFacetSummaryLine(writeOnlyFacets, maxChars) || '').trim()
    } catch {
      line = ''
    }
  } else {
    line = fallbackFormatFacetSummaryLine(writeOnlyFacets, maxChars)
  }
  if (!line) return ''
  line = line.replace(/\s+/g, ' ').trim()
  if (line.length > maxChars) {
    line = line.endsWith(']')
      ? safeTrimUtf16(line, maxChars, '…]')
      : safeTrimUtf16(line, maxChars, '…')
  }
  return line
}

function formatFullFacetsBlock(facets) {
  if (!facets || typeof facets !== 'object') return ''
  const lines = []
  if (facets.m && typeof facets.m === 'object') {
    const mEntries = Object.entries(facets.m)
      .filter(([k]) => Boolean(k))
      .map(([file, turns]) => {
        const tList = Array.isArray(turns) && turns.length > 0 ? `@${turns.join(',')}` : ''
        return `${file}${tList}`
      })
    if (mEntries.length > 0) lines.push(`  M: ${mEntries.join(', ')}`)
  }
  if (Array.isArray(facets.r) && facets.r.length > 0) {
    const rList = facets.r.map((x) => String(x || '').trim()).filter(Boolean)
    if (rList.length > 0) lines.push(`  R: ${rList.join(', ')}`)
  }
  if (Array.isArray(facets.sym) && facets.sym.length > 0) {
    const sList = facets.sym.map((x) => String(x || '').trim()).filter(Boolean)
    if (sList.length > 0) lines.push(`  sym: ${sList.join(', ')}`)
  }
  if (Array.isArray(facets.anc) && facets.anc.length > 0) {
    const aList = facets.anc.map((x) => String(x || '').trim()).filter(Boolean)
    if (aList.length > 0) lines.push(`  anc: ${aList.join(', ')}`)
  }
  return lines.join('\n')
}

function augmentTopicsWithFacets(rt, text, targetSession) {
  const rawText = String(text ?? '')
  if (!rawText.trim() || !targetSession) return rawText

  const backfillData = loadSessionBackfillData(rt, targetSession.id)
  const lazyCache = new Map()
  const lines = rawText.split(/\r?\n/)
  const SPAN_RE = /@span:(S\d+-\d+(?:\+S\d+-\d+)*)/gi

  const lineSpans = lines.map((line) => {
    const found = []
    const seen = new Set()
    for (const m of line.matchAll(SPAN_RE)) {
      const spanTag = `@span:${m[1]}`
      const spanKey = spanTag.toLowerCase()
      if (!seen.has(spanKey)) {
        seen.add(spanKey)
        found.push({ spanTag, spanKey })
      }
    }
    return found
  })

  const singleSpanKeys = new Set()
  let hadAnySpanTag = false
  for (const spans of lineSpans) {
    if (spans.length > 0) hadAnySpanTag = true
    if (spans.length === 1) singleSpanKeys.add(spans[0].spanKey)
  }

  const outLines = []
  const emittedMultiSub = new Set()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const spans = lineSpans[i]
    if (spans.length === 1) {
      const facets = resolveFacetsForSpan(rt, targetSession, spans[0].spanTag, backfillData, lazyCache)
      const summaryLine = renderTopicFacetSummary(rt, facets, TOPIC_FACET_LINE_MAX_CHARS)
      if (summaryLine && !line.includes(summaryLine)) {
        outLines.push(`${line} ${summaryLine}`)
      } else {
        outLines.push(line)
      }
    } else if (spans.length > 1) {
      outLines.push(line)
      for (const sp of spans) {
        if (singleSpanKeys.has(sp.spanKey) || emittedMultiSub.has(sp.spanKey)) continue
        emittedMultiSub.add(sp.spanKey)
        const facets = resolveFacetsForSpan(rt, targetSession, sp.spanTag, backfillData, lazyCache)
        const summaryLine = renderTopicFacetSummary(rt, facets, TOPIC_FACET_LINE_MAX_CHARS)
        if (summaryLine) {
          outLines.push(`  ${sp.spanTag} ${summaryLine}`)
        }
      }
    } else {
      outLines.push(line)
    }
  }

  // Fallback when `@topics` output lists topic slugs without inline `@span:...` lines
  if (!hadAnySpanTag) {
    const candidateSpans = backfillData.dedupedEntries.length > 0
      ? backfillData.dedupedEntries
      : extractCheckpointSpans(targetSession)
    const appended = []
    for (const sp of candidateSpans) {
      const facets = resolveFacetsForSpan(rt, targetSession, sp.spanTag, backfillData, lazyCache)
      const summaryLine = renderTopicFacetSummary(rt, facets, TOPIC_FACET_LINE_MAX_CHARS)
      if (!summaryLine) continue
      const turnsPart = sp.turns ? ` (turns:${sp.turns})` : ''
      appended.push(`- ${sp.spanTag}${turnsPart} ${summaryLine}`)
    }
    if (appended.length > 0) {
      outLines.push(...appended)
    }
  }

  return outLines.join('\n')
}

function augmentSingleTopicWithFacets(rt, text, targetSession, targetBase) {
  const rawText = String(text ?? '')
  if (!rawText.trim() || !targetSession) return rawText

  const slug = String(targetBase || '').slice('@topic:'.length).trim().toLowerCase()
  const backfillData = loadSessionBackfillData(rt, targetSession.id)
  const lazyCache = new Map()
  const lines = rawText.split(/\r?\n/)
  const SPAN_RE = /@span:(S\d+-\d+(?:\+S\d+-\d+)*)/gi
  const expandedSpans = new Set()
  const outLines = []

  for (const line of lines) {
    outLines.push(line)
    const found = []
    const seen = new Set()
    for (const m of line.matchAll(SPAN_RE)) {
      const spanTag = `@span:${m[1]}`
      const spanKey = spanTag.toLowerCase()
      if (!seen.has(spanKey)) {
        seen.add(spanKey)
        found.push({ spanTag, spanKey })
      }
    }
    for (const sp of found) {
      if (expandedSpans.has(sp.spanKey)) continue
      expandedSpans.add(sp.spanKey)
      const facets = resolveFacetsForSpan(rt, targetSession, sp.spanTag, backfillData, lazyCache)
      const block = formatFullFacetsBlock(facets)
      if (!block) continue
      if (found.length > 1) {
        outLines.push(`  [Facets ${sp.spanTag}]`)
      }
      outLines.push(block)
    }
  }

  if (expandedSpans.size === 0 && slug) {
    const candidates = backfillData.dedupedEntries.length > 0
      ? backfillData.dedupedEntries
      : extractCheckpointSpans(targetSession)
    for (const sp of candidates) {
      const matchesTopic = Array.isArray(sp.topics)
        && sp.topics.some((t) => String(t || '').trim().toLowerCase() === slug)
      if (!matchesTopic) continue
      const facets = resolveFacetsForSpan(rt, targetSession, sp.spanTag, backfillData, lazyCache)
      const block = formatFullFacetsBlock(facets)
      if (!block) continue
      const turnsPart = sp.turns ? ` turns:${sp.turns}` : ''
      outLines.push(`[Facets ${sp.spanTag}${turnsPart}]`)
      outLines.push(block)
    }
  }

  return outLines.join('\n')
}

function toStringArray(val) {
  if (!val) return []
  const extract = (x) => {
    if (typeof x === 'string') return x.trim()
    if (x && typeof x === 'object') return String(x.norm || x.value || x.entity || x.file || '').trim()
    return String(x ?? '').trim()
  }
  if (Array.isArray(val)) return val.map(extract).filter(Boolean)
  if (val instanceof Set) return [...val].map(extract).filter(Boolean)
  if (typeof val === 'object') return Object.keys(val).map((x) => String(x ?? '').trim()).filter(Boolean)
  if (typeof val === 'string' && val.trim()) return [val.trim()]
  return []
}

function countExtractedTerms(extracted) {
  if (!extracted) return 0
  if (Array.isArray(extracted)) return extracted.length
  if (extracted instanceof Set) return extracted.size
  if (typeof extracted === 'object') {
    if (extracted.isEmpty === true) return 0
    let total = 0
    for (const key of ['terms', 'anchors', 'textTerms', 'anchorTerms', 'T_Q', 'A_Q', 'bigrams', 'tokens']) {
      const v = extracted[key]
      if (Array.isArray(v)) total += v.length
      else if (v instanceof Set) total += v.size
    }
    return total
  }
  return 0
}

function collectNormalizedQueryNeedles(rt, rawQuery, extracted) {
  const needles = new Set()
  const add = (val) => {
    const norm = String(val || '').trim().toLowerCase()
    if (norm.length >= 2) needles.add(norm)
  }
  if (extracted && typeof extracted === 'object') {
    for (const key of ['anchors', 'anchorTerms', 'A_Q', 'terms', 'textTerms', 'T_Q', 'tokens']) {
      const list = extracted[key]
      if (Array.isArray(list) || list instanceof Set) {
        for (const item of list) {
          if (item && typeof item === 'object') {
            add(item.norm)
            add(item.value)
          } else {
            add(item)
          }
        }
      }
    }
  }
  if (needles.size === 0 && rawQuery) {
    const normalized = typeof rt?.vendorTokenizer?.normalizeText === 'function'
      ? String(rt.vendorTokenizer.normalizeText(rawQuery) || '')
      : String(rawQuery).toLowerCase()
    for (const tok of normalized.split(/\s+/)) {
      if (tok.length >= 2) add(tok)
    }
  }
  return [...needles]
}

function compactModifiedDisplayList(rawList, maxItems = 4) {
  const unique = [...new Set(toStringArray(rawList))]
  if (unique.length <= 1) return unique.slice(0, maxItems)
  // Drop bare basename when `dir/basename` is already present in the same list
  const pathSuffixes = new Set()
  for (const item of unique) {
    const slashIdx = Math.max(item.lastIndexOf('/'), item.lastIndexOf('\\'))
    if (slashIdx >= 0 && slashIdx < item.length - 1) {
      pathSuffixes.add(item.slice(slashIdx + 1).toLowerCase())
    }
  }
  const filtered = unique.filter((item) => {
    const hasSlash = item.includes('/') || item.includes('\\')
    if (hasSlash) return true
    return !pathSuffixes.has(item.toLowerCase())
  })
  return (filtered.length > 0 ? filtered : unique).slice(0, maxItems)
}

function resolveTurnDocFromIndex(turnIndex, turnNum) {
  if (!turnIndex || typeof turnIndex !== 'object') return null
  if (turnIndex.turnByNumber instanceof Map) return turnIndex.turnByNumber.get(turnNum) || null
  if (turnIndex.byTurn instanceof Map) return turnIndex.byTurn.get(turnNum) || null
  if (turnIndex.turnMap instanceof Map) return turnIndex.turnMap.get(turnNum) || null
  if (Array.isArray(turnIndex.turns)) {
    return turnIndex.turns.find((t) => t && Number(t.turn) === turnNum) || null
  }
  if (Array.isArray(turnIndex.docs)) {
    return turnIndex.docs.find((d) => d && Number(d.turn) === turnNum) || null
  }
  return null
}

function extractLaterModifiedTurns(hit) {
  const src = hit?.laterModifiedBy ?? hit?.laterModified ?? hit?.supersededBy
  if (src === undefined || src === null || src === false) return []
  const out = []
  const addVal = (v) => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      out.push(v)
    } else if (typeof v === 'string' && v.trim()) {
      const m = /(\d+)/.exec(v)
      if (m && Number(m[1]) > 0) out.push(Number(m[1]))
    } else if (v && typeof v === 'object') {
      const n = Number(v.turn ?? v.latestTurn ?? v.toTurn)
      if (Number.isFinite(n) && n > 0) {
        out.push(n)
      } else {
        for (const val of Object.values(v)) {
          if (typeof val === 'number' && Number.isFinite(val) && val > 0) out.push(val)
          else if (val && typeof val === 'object') {
            const inner = Number(val.turn ?? val.latestTurn ?? val.toTurn)
            if (Number.isFinite(inner) && inner > 0) out.push(inner)
          }
        }
      }
    }
  }
  if (Array.isArray(src) || src instanceof Set) {
    for (const item of src) addVal(item)
  } else {
    addVal(src)
  }
  return [...new Set(out)].sort((a, b) => b - a)
}

function extractLatestWriteEntities(hit) {
  const src = hit?.latestWriteOf ?? hit?.coRetrievedFor ?? hit?.latestFor
  if (!src) return []
  const out = []
  const addVal = (v) => {
    if (typeof v === 'string' && v.trim()) {
      out.push(v.trim())
    } else if (v && typeof v === 'object') {
      const label = String(v.entity || v.file || v.symbol || '').trim()
      if (label) out.push(label)
    }
  }
  if (Array.isArray(src) || src instanceof Set) {
    for (const item of src) addVal(item)
  } else {
    addVal(src)
  }
  return compactModifiedDisplayList(out, 3)
}

function extractHitSnippet(hit, turnDoc, maxChars = SEARCH_SNIPPET_MAX_CHARS) {
  const raw = hit?.snippet ?? hit?.kwic ?? hit?.kwicSnippet ?? hit?.preview
  if (typeof raw === 'string' && raw.trim()) {
    return raw.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  }
  const uCap = maxChars >= 500 ? 140 : (maxChars >= 240 ? 90 : 50)
  const aCap = Math.max(80, maxChars - uCap - 8)
  if (raw && typeof raw === 'object') {
    const u = String(raw.user || raw.u || '').replace(/\s+/g, ' ').trim()
    const a = String(raw.assistant || raw.asst || raw.a || '').replace(/\s+/g, ' ').trim()
    if (u && a) return `U: ${safeTrimUtf16(u, uCap)} | A: ${safeTrimUtf16(a, aCap)}`
    if (u || a) return safeTrimUtf16(u || a, maxChars)
  }
  const uFallback = String(hit?.userText ?? turnDoc?.userText ?? turnDoc?.u ?? '').replace(/\s+/g, ' ').trim()
  const aFallback = String(hit?.assistantText ?? turnDoc?.assistantText ?? turnDoc?.a ?? '').replace(/\s+/g, ' ').trim()
  if (uFallback && aFallback) return `U: ${safeTrimUtf16(uFallback, uCap)} | A: ${safeTrimUtf16(aFallback, aCap)}`
  return safeTrimUtf16(uFallback || aFallback, maxChars)
}

function normalizeSearchResult(searchRes) {
  const primary = []
  const companion = []
  const seenTurns = new Set()

  const pushHit = (raw, forceCompanion = false, forceMain = false) => {
    if (!raw || typeof raw !== 'object') return
    const turnNum = Number(raw.turn ?? raw.turnNumber ?? raw.id)
    if (!Number.isFinite(turnNum)) return
    if (seenTurns.has(turnNum)) return
    seenTurns.add(turnNum)
    const isCompanion = forceMain
      ? false
      : (
          forceCompanion
          || raw.isCoRetrieved === true
          || raw.coRetrieved === true
          || raw.isCompanion === true
          || raw.slot === 'companion'
          || raw.slot === 'co-retrieved'
          || (raw.slot !== 'main' && extractLatestWriteEntities(raw).length > 0)
        )
    const item = { raw, turn: turnNum, isCompanion }
    if (isCompanion) companion.push(item)
    else primary.push(item)
  }

  if (Array.isArray(searchRes)) {
    for (const h of searchRes) pushHit(h, false, false)
  } else if (searchRes && typeof searchRes === 'object') {
    if (Array.isArray(searchRes.mainHits) && Array.isArray(searchRes.companionHits)) {
      for (const h of searchRes.mainHits) pushHit(h, false, true)
      for (const h of searchRes.companionHits) pushHit(h, true, false)
    } else {
      const mainArr = Array.isArray(searchRes.hits)
        ? searchRes.hits
        : (Array.isArray(searchRes.primaryHits)
            ? searchRes.primaryHits
            : (Array.isArray(searchRes.results) ? searchRes.results : []))
      for (const h of mainArr) pushHit(h, false, false)

      const coArr = Array.isArray(searchRes.coRetrievedHits)
        ? searchRes.coRetrievedHits
        : (Array.isArray(searchRes.coRetrieved)
            ? searchRes.coRetrieved
            : (Array.isArray(searchRes.companionHits) ? searchRes.companionHits : []))
      for (const h of coArr) pushHit(h, true, false)
    }
  }

  return {
    primary,
    companion,
    all: [...primary, ...companion],
    evolutionChain: Array.isArray(searchRes?.evolutionChain) ? searchRes.evolutionChain : null,
    parentHints: Array.isArray(searchRes?.parentHints) ? searchRes.parentHints : null,
    rawMeta: (searchRes && typeof searchRes === 'object' && !Array.isArray(searchRes)) ? searchRes : {},
  }
}

function buildTurnToSpanResolver(targetSession, backfillData) {
  const spanCandidates = []
  const seen = new Set()
  const addCand = (sp) => {
    if (!sp?.spanKey || seen.has(sp.spanKey)) return
    seen.add(sp.spanKey)
    spanCandidates.push(sp)
  }
  for (const e of backfillData.entries) addCand(e)
  for (const cp of extractCheckpointSpans(targetSession)) addCand(cp)

  // Map turn -> [minSeq, maxSeq] for seq-based fallback when `turns` text is absent
  const turnSeqBounds = new Map()
  const events = Array.isArray(targetSession?.events) ? targetSession.events : []
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!ev || isCheckpointEvent(ev)) continue
    const t = Number(ev?.data?.turn)
    if (!Number.isFinite(t)) continue
    const seq = typeof ev.seq === 'number' ? ev.seq : i
    const prev = turnSeqBounds.get(t)
    if (!prev) turnSeqBounds.set(t, { minSeq: seq, maxSeq: seq })
    else {
      if (seq < prev.minSeq) prev.minSeq = seq
      if (seq > prev.maxSeq) prev.maxSeq = seq
    }
  }

  return (turnNum, explicitSpan) => {
    const direct = canonicalSpanTag(explicitSpan)
    if (direct) return direct

    let bestByTurn = null
    let bestTurnWidth = Infinity
    for (const sp of spanCandidates) {
      if (!sp.turns) continue
      if (turnMatchesSpec(turnNum, sp.turns)) {
        const w = turnsSpecWidth(sp.turns)
        if (w < bestTurnWidth) {
          bestTurnWidth = w
          bestByTurn = sp.spanTag
        }
      }
    }
    if (bestByTurn) return bestByTurn

    const seqRange = turnSeqBounds.get(turnNum)
    if (seqRange) {
      let bestBySeq = null
      let bestSeqWidth = Infinity
      for (const sp of spanCandidates) {
        if (seqRange.minSeq >= sp.minLeaf && seqRange.maxSeq <= sp.maxLeaf) {
          const w = sp.maxLeaf - sp.minLeaf
          if (w < bestSeqWidth) {
            bestSeqWidth = w
            bestBySeq = sp.spanTag
          }
        }
      }
      if (bestBySeq) return bestBySeq
    }

    return ''
  }
}

function formatCompactTurnChain(turns) {
  const clean = (Array.isArray(turns) ? turns : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0)
  if (clean.length === 0) return ''
  if (clean.length <= 4) {
    return clean.map((t) => `@turn:${t}`).join(' -> ')
  }
  const head = `@turn:${clean[0]}`
  const tail = clean.slice(-2).map((t) => `@turn:${t}`).join(' -> ')
  return `${head} -> ... -> ${tail}`
}

function compactRawChainString(rawStr) {
  const s = String(rawStr || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s
    .split(/\s*\|\s*/)
    .map((seg) => {
      const turnNums = [...seg.matchAll(/@turn:(\d+)/g)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n) && n > 0)
      if (turnNums.length <= 4) return seg.trim()
      const prefixM = /^([^:@]+:\s*)/.exec(seg.trim())
      const prefix = prefixM ? prefixM[1] : ''
      return `${prefix}${formatCompactTurnChain(turnNums)}`
    })
    .filter(Boolean)
    .slice(0, 2)
    .join(' | ')
}

function buildEvolutionChainText(renderedHits, rawEvolutionChain) {
  const parts = []
  const seen = new Set()
  const addPart = (s) => {
    const clean = String(s || '').replace(/\s+/g, ' ').trim()
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      parts.push(clean)
    }
  }

  if (Array.isArray(rawEvolutionChain) && rawEvolutionChain.length > 0) {
    for (const item of rawEvolutionChain) {
      if (typeof item === 'string') {
        for (const piece of compactRawChainString(item).split(/\s*\|\s*/)) {
          addPart(piece)
        }
      } else if (item && typeof item === 'object') {
        const entity = String(item.entity || item.file || item.symbol || '').trim()
        if (entity.toLowerCase() === 'main') continue
        if (typeof item.compactChain === 'string' && item.compactChain.trim()) {
          addPart(entity ? `${entity}: ${item.compactChain.trim()}` : item.compactChain.trim())
        } else if (Array.isArray(item.turns) && item.turns.length > 0) {
          const chainStr = formatCompactTurnChain(item.turns)
          if (chainStr) addPart(entity ? `${entity}: ${chainStr}` : chainStr)
        } else if (item.fromTurn != null && (item.toTurn != null || item.latestTurn != null)) {
          const toT = item.toTurn ?? item.latestTurn
          addPart(entity ? `${entity}: @turn:${item.fromTurn} -> @turn:${toT} (latest)` : `@turn:${item.fromTurn} -> @turn:${toT}`)
        }
      }
      if (parts.length >= 2) break
    }
  }

  if (parts.length === 0) {
    const companionByTurn = new Map()
    for (const h of renderedHits) {
      if (h.latestEntities.length > 0) companionByTurn.set(h.turn, h.latestEntities)
    }
    for (const h of renderedHits) {
      if (h.laterTurns.length === 0) continue
      const latestTurn = h.laterTurns[0]
      const compEntities = companionByTurn.get(latestTurn) || []
      const shared = h.modifiedList.find((m) => compEntities.some((c) => c.toLowerCase() === m.toLowerCase()))
        || compEntities[0]
        || h.modifiedList[0]
        || ''
      addPart(shared
        ? `${shared}: @turn:${h.turn} -> @turn:${latestTurn} (latest)`
        : `@turn:${h.turn} -> @turn:${latestTurn} (latest)`)
    }
    if (parts.length === 0) {
      for (const h of renderedHits) {
        if (h.latestEntities.length > 0) {
          addPart(`${h.latestEntities[0]}: -> @turn:${h.turn} (latest)`)
        }
      }
    }
  }

  if (parts.length === 0) return ''
  const rawLine = `[Evolution Chain] ${parts.slice(0, 2).join(' | ')}`
  return rawLine.length > EVOLUTION_CHAIN_MAX_CHARS ? safeTrimUtf16(rawLine, EVOLUTION_CHAIN_MAX_CHARS, '...') : rawLine
}

function collectAllowedAncestorBackfills(rt, { chain, targetSession, rpState, ledgerState, callerDirectIsRp }) {
  if (!chain || !Array.isArray(chain.orderedIds) || chain.orderedIds.length <= 1) return []
  const out = []
  const seenAnc = new Set([targetSession?.id])
  for (const ancId of chain.orderedIds) {
    if (!ancId || seenAnc.has(ancId)) continue
    seenAnc.add(ancId)
    const ancSess = chain.sessions.get(ancId)
    if (!ancSess || ancSess.id === targetSession?.id) continue

    // Fail-closed RP isolation check on every ancestor before reading its topic-backfill
    const ancDomain = classifySessionDomainStrict(rt, ancSess, {
      rpState,
      ledgerState,
      convId: '',
      effectiveRootConvId: '',
      chainSessions: chain.sessions,
    })
    if (ancDomain.unreadable || (ancDomain.domain === 'rp' && !callerDirectIsRp)) {
      continue
    }

    const bf = loadSessionBackfillData(rt, ancSess.id)
    if (bf.entries.length > 0) {
      out.push({ sessionId: ancSess.id, entries: bf.entries })
    }
  }
  return out
}

function buildParentSessionHints(rt, { ancestorBackfills, rawParentHints, rawQuery, extracted }) {
  if (Array.isArray(rawParentHints) && rawParentHints.length > 0) {
    const out = []
    for (const h of rawParentHints.slice(0, 3)) {
      if (!h || typeof h !== 'object') continue
      const sid = String(h.sessionId || '').trim()
      const spanTag = canonicalSpanTag(h.span) || String(h.span || '').trim()
      if (!sid || !spanTag) continue
      const turnsPart = h.turns ? ` (turns:${h.turns})` : ''
      const matched = Array.isArray(h.matched) && h.matched.length > 0 ? ` matched:${h.matched.slice(0, 4).join(',')}` : ''
      const facetPart = h.summaryLine ? ` ${h.summaryLine}` : ''
      out.push(`- ?session=${sid} ${spanTag}${turnsPart}${matched}${facetPart}`)
    }
    if (out.length > 0) return out
  }

  if (!Array.isArray(ancestorBackfills) || ancestorBackfills.length === 0) return []
  const queryNeedles = collectNormalizedQueryNeedles(rt, rawQuery, extracted)
  if (queryNeedles.length === 0) return []

  const hints = []
  for (const { sessionId, entries } of ancestorBackfills) {
    for (const entry of entries) {
      const facets = entry?.facets
      if (!facets || typeof facets !== 'object') continue
      const candidates = []
      if (facets.m && typeof facets.m === 'object') {
        for (const f of Object.keys(facets.m)) candidates.push({ label: `M:${f}`, norm: f.toLowerCase() })
      }
      if (Array.isArray(facets.sym)) {
        for (const s of facets.sym) if (s) candidates.push({ label: `sym:${s}`, norm: String(s).toLowerCase() })
      }
      if (Array.isArray(facets.anc)) {
        for (const a of facets.anc) if (a) candidates.push({ label: `anc:${a}`, norm: String(a).toLowerCase() })
      }
      if (Array.isArray(facets.r)) {
        for (const r of facets.r) if (r) candidates.push({ label: `R:${r}`, norm: String(r).toLowerCase() })
      }
      if (Array.isArray(entry.topics)) {
        for (const t of entry.topics) if (t) candidates.push({ label: `topic:${t}`, norm: String(t).toLowerCase() })
      }
      const matched = []
      for (const cand of candidates) {
        if (queryNeedles.some((q) => cand.norm.includes(q) || (cand.norm.length >= 3 && q.includes(cand.norm)))) {
          if (!matched.includes(cand.label)) matched.push(cand.label)
        }
      }
      if (matched.length > 0) {
        const turnsPart = entry.turns ? ` (turns:${entry.turns})` : ''
        hints.push(`- ?session=${sessionId} ${entry.spanTag}${turnsPart} [${matched.slice(0, 4).join(', ')}]`)
        if (hints.length >= 3) return hints
      }
    }
  }
  return hints
}

const FALLBACK_TOPIC_ALIAS_GROUPS = {
  'mobile-apk': ['mobile-web'],
  'mobile-web': ['mobile-apk', 'web-ui'],
  'web-ui': ['mobile-web'],
  'harness-core': ['context-compact', 'tool-gate', 'relay-dispatch'],
  gateway: ['llm-gateway', 'cloud-billing', 'api-bridge'],
}

function fallbackNormalizeTopicName(raw) {
  const slug = String(raw ?? '').toLowerCase().trim().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '')
  if (!slug || slug.length > 24 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return ''
  return slug
}

function fallbackExpandTopicAliases(slugs, config = {}) {
  const out = []
  const add = (name) => {
    const slug = fallbackNormalizeTopicName(name)
    if (slug && !out.includes(slug)) out.push(slug)
  }
  for (const raw of slugs || []) add(raw)
  if (config?.topicAliasExpansion === false) return out
  for (const slug of [...out]) {
    for (const extra of FALLBACK_TOPIC_ALIAS_GROUPS[slug] || []) add(extra)
  }
  return out
}

/**
 * Read-only `main-spans` ledger loader for recall paths (§C1 & §C2).
 * NEVER creates directories or writes to disk.
 * When reading a non-own ancestor session, callers MUST pass `convIdForTarget = ''`.
 */
const OPTIONAL_RECALL_SPAN_FIELDS = ['pinned', 'companion', 'keywords', 'lifecycle', 'thread', 'cluster', 'links', 'kind', 'resolvedAt', 'resolvedNote']

export function loadMainSpansForRecall(rt, convIdForTarget, targetSessionId) {
  const safeConvId = (typeof convIdForTarget === 'string' && SAFE_CONV_ID_RE.test(convIdForTarget.trim()))
    ? convIdForTarget.trim()
    : ''
  const rawSid = typeof targetSessionId === 'string' ? targetSessionId.trim() : ''
  const safeSid = (rawSid && !/[\\/]/.test(rawSid) && !rawSid.includes('..')) ? rawSid : ''
  const handoffsDir = rt.path.join(rt.storeHome, 'antigravity-sessions', 'handoffs')
  const candidateFiles = []
  if (safeConvId) {
    candidateFiles.push(rt.path.join(handoffsDir, `main-spans-${safeConvId}.json`))
  }
  if (safeSid) {
    const bareSid = safeSid.replace(/^session-/, '')
    if (bareSid && !/[\\/]/.test(bareSid) && !bareSid.includes('..')) {
      candidateFiles.push(
        rt.path.join(handoffsDir, `main-spans-session-${bareSid}.json`),
        rt.path.join(handoffsDir, `main-spans-session-session-${bareSid}.json`),
      )
    }
  }
  const stampParts = []
  for (const fp of candidateFiles) {
    try {
      const st = rt.fs.statSync(fp)
      if (st.isFile()) {
        stampParts.push(`${rt.path.basename(fp)}:${Math.trunc(st.mtimeMs)}:${st.size}`)
      }
    } catch { /* file absent or unreadable */ }
  }
  const stamp = stampParts.join('|') || 'none'

  let spans = []
  if (stampParts.length > 0) {
    if (typeof rt?.handoffBuilderMod?.loadMainSpansLedgerSync === 'function') {
      try {
        spans = rt.handoffBuilderMod.loadMainSpansLedgerSync(rt.storeHome, safeConvId, safeSid)
      } catch {
        spans = []
      }
    } else {
      const byKey = new Map()
      const ledgerTsByKey = new Map()
      const ledgers = []
      for (const fp of candidateFiles) {
        try {
          if (!rt.fs.existsSync(fp)) continue
          const obj = JSON.parse(rt.fs.readFileSync(fp, 'utf8'))
          if (obj && typeof obj === 'object') ledgers.push(obj)
        } catch { /* ignore malformed ledger */ }
      }
      ledgers.sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0))
      for (const parsed of ledgers) {
        const sourceLedgerUpdatedAt = Number(parsed.updatedAt) || 0
        const sources = [
          { list: parsed.coarseChapters, fromCoarse: true },
          { list: parsed.spans, fromCoarse: false },
        ]
        for (const { list, fromCoarse } of sources) {
          for (const sp of Array.isArray(list) ? list : []) {
            const fT = Number(sp?.fromTurn)
            const tT = Number(sp?.toTurn)
            if (!Number.isFinite(fT) || !Number.isFinite(tT) || fT < 1 || tT < fT || typeof sp?.summary !== 'string' || !sp.summary.trim()) continue
            const k = `${fT}..${tT}`
            const prev = byKey.get(k)
            const isCoarse = Boolean(prev?.isCoarseChapter || sp.isCoarseChapter || fromCoarse || (tT - fT >= 3))
            const spTs = Number(sp.updatedAt) || sourceLedgerUpdatedAt || 0
            const prevTs = Number(prev?.updatedAt) || 0
            const spResTs = Number(sp.resolvedAt) || 0
            const prevResTs = Number(prev?.resolvedAt) || 0
            const prevLedgerUpdatedAt = ledgerTsByKey.get(k) || 0
            const replace = !prev
              || spTs > prevTs
              || (spTs === prevTs && spResTs > prevResTs)
              || (spTs === prevTs && spResTs === prevResTs && (
                sourceLedgerUpdatedAt > prevLedgerUpdatedAt
                || (sourceLedgerUpdatedAt === prevLedgerUpdatedAt && (fromCoarse || !prev.isCoarseChapter))
              ))
            if (replace) {
              ledgerTsByKey.set(k, sourceLedgerUpdatedAt)
              const projected = {
                fromTurn: fT,
                toTurn: tT,
                turns: fT === tT ? `${fT}` : `${fT}..${tT}`,
                topics: Array.isArray(sp.topics) ? sp.topics : [],
                summary: sp.summary.trim(),
                approxTokensTag: typeof sp.approxTokensTag === 'string' ? sp.approxTokensTag : '',
                recallableTokens: Number(sp.recallableTokens) || 0,
                isCoarseChapter: isCoarse,
                updatedAt: spTs,
              }
              for (const field of OPTIONAL_RECALL_SPAN_FIELDS) {
                if (sp[field] !== undefined) projected[field] = sp[field]
              }
              byKey.set(k, projected)
            } else if (isCoarse && !prev.isCoarseChapter) {
              prev.isCoarseChapter = true
            }
          }
        }
      }
      spans = [...byKey.values()].sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
    }
  }

  return {
    spans: Array.isArray(spans) ? spans : [],
    stamp,
    convIdUsed: safeConvId,
    sessionId: safeSid,
  }
}

function getBackfillFilesStamp(rt, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sid) return 'none'
  const sidCandidates = [sid]
  if (sid.startsWith('session-')) sidCandidates.push(sid.slice('session-'.length))
  else sidCandidates.push(`session-${sid}`)
  const parts = []
  for (const cid of sidCandidates) {
    if (!cid || /[\\/]/.test(cid) || cid.includes('..')) continue
    const fp = rt.path.join(rt.storeHome, 'context-compact', 'topic-backfill', `${cid}.json`)
    try {
      const st = rt.fs.statSync(fp)
      if (st.isFile()) parts.push(`${cid}:${Math.trunc(st.mtimeMs)}:${st.size}`)
    } catch { /* absent */ }
  }
  return parts.join('|') || 'none'
}

function getRecallStatsFilePath(rt, convId) {
  if (!rt?.storeHome || typeof convId !== 'string') return ''
  const safeConvId = convId.trim()
  if (!SAFE_CONV_ID_RE.test(safeConvId) || safeConvId.includes('..') || /[\\/]/.test(safeConvId)) return ''
  return rt.path.join(rt.storeHome, 'context-compact', 'recall-stats', `${safeConvId}.json`)
}

function hydrateRecallStatsMapFromFile(rt, filePath, targetMap) {
  try {
    const raw = rt.fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return false
    const rawEntries = (parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries))
      ? parsed.entries
      : parsed
    const items = []
    for (const [k, v] of Object.entries(rawEntries)) {
      if (typeof k !== 'string' || !k.includes('|') || k.length > 200) continue
      const c = typeof v === 'number' ? v : (v && typeof v === 'object' ? Number(v.count) : NaN)
      if (!Number.isFinite(c) || c <= 0) continue
      const ts = v && typeof v === 'object' && Number.isFinite(Number(v.lastRecalledAt)) ? Number(v.lastRecalledAt) : 0
      items.push({ key: k, count: Math.floor(c), lastRecalledAt: ts })
    }
    items.sort((a, b) => (a.lastRecalledAt - b.lastRecalledAt) || a.key.localeCompare(b.key))
    const bounded = items.length > LEXICON_RECALL_STATS_MAX_ENTRIES
      ? items.slice(-LEXICON_RECALL_STATS_MAX_ENTRIES)
      : items
    for (const it of bounded) {
      const prev = targetMap.get(it.key)
      const mergedCount = prev ? Math.max(prev.count, it.count) : it.count
      const mergedTs = prev ? Math.max(prev.lastRecalledAt, it.lastRecalledAt) : it.lastRecalledAt
      targetMap.delete(it.key)
      targetMap.set(it.key, { count: mergedCount, lastRecalledAt: mergedTs })
    }
    while (targetMap.size > LEXICON_RECALL_STATS_MAX_ENTRIES) {
      const oldest = targetMap.keys().next().value
      if (oldest === undefined) break
      targetMap.delete(oldest)
    }
    return true
  } catch {
    return false
  }
}

function getOrHydrateConvRecallStatsEntry(rt, convId) {
  const filePath = getRecallStatsFilePath(rt, convId)
  if (!filePath) return null
  if (!(sharedState.lexiconRecallStats instanceof Map)) {
    sharedState.lexiconRecallStats = new Map()
  }
  const storeMap = sharedState.lexiconRecallStats
  const safeConvId = String(convId).trim()
  const memKey = `${rt.storeHome}|${safeConvId}`
  let curStamp = ''
  try {
    const st = rt.fs.statSync(filePath)
    if (st.isFile()) curStamp = `${Math.trunc(st.mtimeMs)}:${st.size}`
  } catch { /* absent */ }

  let entry = storeMap.get(memKey)
  if (!entry) {
    const map = new Map()
    if (curStamp) hydrateRecallStatsMapFromFile(rt, filePath, map)
    entry = { map, fileStamp: curStamp }
    storeMap.set(memKey, entry)
    while (storeMap.size > LEXICON_RECALL_STATS_MAX_CONVS) {
      const oldestConv = storeMap.keys().next().value
      if (oldestConv === undefined) break
      storeMap.delete(oldestConv)
    }
  } else {
    storeMap.delete(memKey)
    storeMap.set(memKey, entry)
    if (curStamp && curStamp !== entry.fileStamp) {
      hydrateRecallStatsMapFromFile(rt, filePath, entry.map)
      entry.fileStamp = curStamp
    }
  }
  return { entry, filePath }
}

function getRecallStatsSnapshotObject(rt, convId) {
  try {
    const res = getOrHydrateConvRecallStatsEntry(rt, convId)
    if (!res || res.entry.map.size === 0) return null
    const snap = {}
    for (const [k, v] of res.entry.map.entries()) {
      if (v && Number.isFinite(v.count) && v.count > 0) snap[k] = Math.floor(v.count)
    }
    return Object.keys(snap).length > 0 ? snap : null
  } catch {
    return null
  }
}

function recordLexiconRecallHitsBestEffort(rt, convId, termKeys) {
  try {
    const uniqueKeys = []
    const seen = new Set()
    for (const rawKey of termKeys || []) {
      const k = typeof rawKey === 'string' ? rawKey.trim() : ''
      if (!k || !k.includes('|') || k.length > 200 || seen.has(k)) continue
      seen.add(k)
      uniqueKeys.push(k)
    }
    if (uniqueKeys.length === 0) return
    const res = getOrHydrateConvRecallStatsEntry(rt, convId)
    if (!res) return
    const { entry, filePath } = res
    const now = Date.now()
    for (const k of uniqueKeys) {
      const prev = entry.map.get(k)
      const nextCount = (prev && Number.isFinite(prev.count) && prev.count > 0 ? Math.floor(prev.count) : 0) + 1
      entry.map.delete(k)
      entry.map.set(k, { count: nextCount, lastRecalledAt: now })
    }
    while (entry.map.size > LEXICON_RECALL_STATS_MAX_ENTRIES) {
      const oldest = entry.map.keys().next().value
      if (oldest === undefined) break
      entry.map.delete(oldest)
    }
    // Best-effort atomic persistence (silently ignored on disk/permission error)
    try {
      rt.fs.mkdirSync(rt.path.dirname(filePath), { recursive: true })
      const entries = {}
      for (const [k, v] of entry.map.entries()) {
        entries[k] = { count: v.count, lastRecalledAt: v.lastRecalledAt }
      }
      const payload = JSON.stringify({ version: 1, updatedAt: now, entries })
      const tmpPath = `${filePath}.${process.pid}.${now}.${++atomicWriteSeq}.${Math.random().toString(16).slice(2, 8)}.tmp`
      try {
        rt.fs.writeFileSync(tmpPath, payload, 'utf8')
        rt.fs.renameSync(tmpPath, filePath)
        try {
          const st = rt.fs.statSync(filePath)
          if (st.isFile()) entry.fileStamp = `${Math.trunc(st.mtimeMs)}:${st.size}`
        } catch { /* ignore */ }
      } catch {
        try { rt.fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      }
    } catch { /* best-effort atomic persist */ }
  } catch { /* best-effort recall stats */ }
}

function recordSpanTurnRecallHitsFromCachedIndexBestEffort(rt, convId, sessionId, intervals) {
  try {
    if (!convId || !sessionId || !Array.isArray(intervals) || intervals.length === 0) return
    const cache = sharedState?.lexiconIndexCache
    if (!(cache instanceof Map) || cache.size === 0) return
    const prefix = `${convId}:${sessionId}|`
    let lexIndex = null
    for (const [k, v] of cache.entries()) {
      if (k.startsWith(prefix)) lexIndex = v
    }
    if (!lexIndex || !Array.isArray(lexIndex.clusters)) return
    const lexMod = rt?.lexiconIndexMod
    const matchedSpans = []
    for (const cl of lexIndex.clusters) {
      for (const sp of Array.isArray(cl.spans) ? cl.spans : []) {
        if (intervals.some(([lo, hi]) => sp.fromTurn <= hi && sp.toTurn >= lo)) {
          matchedSpans.push({ cluster: cl.cluster, sp })
        }
      }
    }
    // Only credit focused recalls (<= 3 overlapping spans) to avoid bulk-range inflation
    if (matchedSpans.length === 0 || matchedSpans.length > 3) return
    const hitKeys = new Set()
    for (const { cluster, sp } of matchedSpans) {
      for (const kw of Array.isArray(sp.keywords) ? sp.keywords : []) {
        const parsed = typeof lexMod?.parseStructuredKeyword === 'function'
          ? lexMod.parseStructuredKeyword(kw)
          : null
        const cKey = parsed?.canonicalKey || String(kw || '').trim().toLowerCase()
        if (cKey) hitKeys.add(`${cluster}|${cKey}`)
      }
    }
    if (hitKeys.size > 0) {
      recordLexiconRecallHitsBestEffort(rt, convId, hitKeys)
    }
  } catch { /* best-effort */ }
}

function getOrBuildLexiconIndexCached(rt, sessionKey, ledger) {
  const lexMod = rt?.lexiconIndexMod
  if (!lexMod || typeof lexMod.buildEngineeringLexiconIndex !== 'function') return null
  const cacheKey = `${sessionKey}|${ledger.stamp}|lex:${rt.lexRevKey || ''}|hb:${rt.hbRevKey || ''}|self:${Math.trunc(rt.selfMtimeMs || 0)}|gen:${runtimeGeneration}`
  const cache = sharedState?.lexiconIndexCache
  const cached = cache?.get?.(cacheKey)
  if (cached) {
    cache?.delete?.(cacheKey)
    cache?.set?.(cacheKey, cached)
    return cached
  }
  const built = lexMod.buildEngineeringLexiconIndex({ mainSpans: ledger.spans })
  if (cache && typeof cache.set === 'function') {
    cache.set(cacheKey, built)
    while (cache.size > LEXICON_INDEX_LRU_MAX) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      cache.delete(oldestKey)
    }
  }
  return built
}

function getOrBuildInvisibleAnchorIndexCached(rt, sessionKey, ledger, backfillData, backfillStamp) {
  const lexMod = rt?.lexiconIndexMod
  if (!lexMod || typeof lexMod.buildInvisibleAnchorIndex !== 'function') return null
  const cacheKey = `${sessionKey}|${ledger.stamp}|bf:${backfillStamp}|lex:${rt.lexRevKey || ''}|hb:${rt.hbRevKey || ''}|self:${Math.trunc(rt.selfMtimeMs || 0)}|gen:${runtimeGeneration}`
  const cache = sharedState?.invisibleAnchorCache
  const cached = cache?.get?.(cacheKey)
  if (cached) {
    cache?.delete?.(cacheKey)
    cache?.set?.(cacheKey, cached)
    return cached
  }
  const built = lexMod.buildInvisibleAnchorIndex({
    mainSpans: ledger.spans,
    backfillEntries: Array.isArray(backfillData?.entries) ? backfillData.entries : [],
  })
  if (cache && typeof cache.set === 'function') {
    cache.set(cacheKey, built)
    while (cache.size > INVISIBLE_ANCHOR_LRU_MAX) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      cache.delete(oldestKey)
    }
  }
  return built
}

/**
 * Resolve authorized ledger sessions strictly obeying §C1:
 * - Global L4617-4631 is untouched;
 * - Explicit `?session=` queries ONLY `targetSession` (convId = '' if crossedAncestor);
 * - Auto-penetrated ancestor (`crossedAncestor && !requestedSessionId`) probes `ownSession`
 *   (with `effectiveRootConvId`) FIRST, then `targetSession` (with `''`);
 * - 4-hop ancestor walk calls `classifySessionDomainStrict` BEFORE loading any file:
 *   `unreadable` -> immediate `DSH_E_ARCHIVE_SCOPE`; `rp && !callerDirectIsRp` -> silently skip.
 */
function buildAuthorizedLedgerSessions(rt, {
  ownSession,
  targetSession,
  crossedAncestor,
  requestedSessionId,
  effectiveRootConvId,
  chain,
  rpState,
  ledgerState,
  callerDirectIsRp,
  includeAncestors = false,
}) {
  const candidates = []
  const seenIds = new Set()
  const pushSess = (sess, convIdForTarget, isOwn) => {
    if (!sess || !sess.id || seenIds.has(sess.id)) return
    seenIds.add(sess.id)
    candidates.push({
      session: sess,
      convIdForTarget: isOwn ? effectiveRootConvId : '',
      isOwn,
    })
  }

  if (requestedSessionId) {
    const isOwn = Boolean(targetSession && ownSession && targetSession.id === ownSession.id)
    pushSess(targetSession, isOwn ? effectiveRootConvId : '', isOwn)
    return { ok: true, candidates }
  }

  if (crossedAncestor) {
    pushSess(ownSession, effectiveRootConvId, true)
    pushSess(targetSession, '', false)
  } else {
    pushSess(ownSession || targetSession, effectiveRootConvId, true)
  }

  if (includeAncestors && chain && Array.isArray(chain.orderedIds) && chain.orderedIds.length > 1) {
    for (const ancId of chain.orderedIds) {
      if (!ancId || seenIds.has(ancId)) continue
      const ancSess = chain.sessions?.get?.(ancId)
      if (!ancSess) continue
      const ancDomain = classifySessionDomainStrict(rt, ancSess, {
        rpState,
        ledgerState,
        convId: '',
        effectiveRootConvId: '',
        chainSessions: chain.sessions,
      })
      if (ancDomain.unreadable) {
        return {
          ok: false,
          errorCode: 'DSH_E_ARCHIVE_SCOPE',
          errorMessage: '[Recall-Gate DSH_E_ARCHIVE_SCOPE] RP domain state is unreadable (fail-closed).',
        }
      }
      if (ancDomain.domain === 'rp' && !callerDirectIsRp) {
        continue
      }
      pushSess(ancSess, '', false)
    }
  }

  return { ok: true, candidates }
}

function resolveSingleDeterministicSpan(resolveSpan, fromTurn, toTurn) {
  if (typeof resolveSpan !== 'function') return ''
  const f = Number(fromTurn)
  const t = Number(toTurn)
  if (!Number.isFinite(f) || f < 1) return ''
  const sFrom = resolveSpan(f, '')
  if (!sFrom) return ''
  if (!Number.isFinite(t) || t <= f) return sFrom
  const sTo = resolveSpan(t, '')
  if (sTo && sTo === sFrom) return sFrom
  return ''
}

function estimateRecallTokensSafe(rt, text) {
  const s = String(text ?? '')
  if (!s) return 0
  if (typeof rt?.defaultEstimateRecallTokens === 'function') {
    try {
      const est = Number(rt.defaultEstimateRecallTokens(s))
      if (Number.isFinite(est) && est >= 0) return est
    } catch { /* fallback */ }
  }
  return Math.ceil(Buffer.byteLength(s, 'utf8') / 3)
}

let atomicWriteSeq = 0

/**
 * Unified 3-phase multi-file atomic commit with pre-write Buffer snapshots & reverse rollback.
 * Zero new top-level imports; handles win32 case-insensitive path dedup and cleans all `.tmp` / `rollbackTmp`.
 */
export function commitFilesAtomicallyWithRollback(fsMod, pathMod, fileWrites) {
  const deduped = []
  const idxByKey = new Map()
  for (const item of Array.isArray(fileWrites) ? fileWrites : []) {
    if (!item || typeof item.filePath !== 'string' || !item.filePath.trim()) continue
    const resolved = pathMod.resolve(item.filePath)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    const existingIdx = idxByKey.get(key)
    if (existingIdx !== undefined) {
      deduped[existingIdx] = { filePath: item.filePath, content: String(item.content ?? '') }
    } else {
      idxByKey.set(key, deduped.length)
      deduped.push({ filePath: item.filePath, content: String(item.content ?? '') })
    }
  }
  if (deduped.length === 0) return { ok: true, writtenPaths: [] }

  // Phase 1: Pre-write raw Buffer snapshots (0 disk mutations on failure)
  const plan = []
  for (const item of deduped) {
    try {
      const existed = fsMod.existsSync(item.filePath)
      const snapshot = existed ? fsMod.readFileSync(item.filePath) : null
      plan.push({ filePath: item.filePath, content: item.content, snapshot, tmpPath: '' })
    } catch (err) {
      return {
        ok: false,
        errorCode: 'COMPACT_E_WRITE_FAILED',
        errorMessage: `Pre-write snapshot failed for ${item.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  // Phase 2: Pre-write all unique `.tmp` files (0 formal targets touched on failure)
  const createdTmps = []
  for (const entry of plan) {
    const tmpPath = `${entry.filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.${Math.random().toString(16).slice(2, 8)}.tmp`
    entry.tmpPath = tmpPath
    try {
      fsMod.writeFileSync(tmpPath, entry.content, 'utf8')
      createdTmps.push(tmpPath)
    } catch (err) {
      for (const t of createdTmps) {
        try { fsMod.unlinkSync(t) } catch { /* ignore */ }
      }
      try { fsMod.unlinkSync(tmpPath) } catch { /* ignore */ }
      return {
        ok: false,
        errorCode: 'COMPACT_E_WRITE_FAILED',
        errorMessage: `Staging tmp write failed for ${entry.filePath}: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  // Phase 3: Sequential renameSync with reverse atomic rollback on failure
  const committed = []
  for (let i = 0; i < plan.length; i += 1) {
    const entry = plan[i]
    try {
      fsMod.renameSync(entry.tmpPath, entry.filePath)
      committed.push(entry)
    } catch (renameErr) {
      for (let j = i; j < plan.length; j += 1) {
        try { fsMod.unlinkSync(plan[j].tmpPath) } catch { /* ignore */ }
      }
      const rollbackFailures = []
      for (let c = committed.length - 1; c >= 0; c -= 1) {
        const done = committed[c]
        if (done.snapshot !== null) {
          const rollbackTmp = `${done.filePath}.${process.pid}.${Date.now()}.${++atomicWriteSeq}.${Math.random().toString(16).slice(2, 8)}.rb.tmp`
          try {
            fsMod.writeFileSync(rollbackTmp, done.snapshot)
            fsMod.renameSync(rollbackTmp, done.filePath)
          } catch (rbErr) {
            try { fsMod.unlinkSync(rollbackTmp) } catch { /* ignore */ }
            rollbackFailures.push({
              filePath: done.filePath,
              error: rbErr instanceof Error ? rbErr.message : String(rbErr),
            })
          }
        } else {
          try {
            fsMod.unlinkSync(done.filePath)
          } catch (rbErr) {
            if (rbErr?.code !== 'ENOENT') {
              rollbackFailures.push({
                filePath: done.filePath,
                error: rbErr instanceof Error ? rbErr.message : String(rbErr),
              })
            }
          }
        }
      }
      const primaryMsg = renameErr instanceof Error ? renameErr.message : String(renameErr)
      if (rollbackFailures.length === 0) {
        return {
          ok: false,
          errorCode: 'COMPACT_E_WRITE_FAILED',
          errorMessage: `Atomic rename failed for ${entry.filePath} (${primaryMsg}); rolled back ${committed.length} committed target(s) cleanly.`,
        }
      }
      return {
        ok: false,
        errorCode: 'COMPACT_E_WRITE_ROLLBACK_FAILED',
        errorMessage: `Atomic rename failed for ${entry.filePath} (${primaryMsg}) AND rollback failed for: ${rollbackFailures.map((f) => `${f.filePath}: ${f.error}`).join('; ')}`,
      }
    }
  }

  return { ok: true, writtenPaths: plan.map((p) => p.filePath) }
}

/**
 * Atomic entry-boundary recall pagination (covers both `@kw` and `summaries_only`):
 * - Precomputes deterministic 1-based `[startLine, endLine]` per atomic entry
 * - Snaps `start` backward to entry startLine, `maxEnd` & `nextLineRange[1]` forward to entry endLine
 * - Preserves prefix anchor lines (section header + `- @turn:...`) on oversized single entry with `lastIncluded = entry.endLine`
 */
function paginateBudgetedRecallEntries(rt, headerLine, entries, { lineRange = null, maxTokens = INDEX_TIER_MAIN_RECALL_MAX_TOKENS } = {}) {
  const indexed = []
  let lineCursor = 1
  for (const rawEntry of Array.isArray(entries) ? entries : []) {
    const lines = Array.isArray(rawEntry?.lines)
      ? rawEntry.lines.map((l) => String(l ?? ''))
      : (typeof rawEntry === 'string' ? [rawEntry] : [])
    if (lines.length === 0) continue
    const startLine = lineCursor
    const endLine = lineCursor + lines.length - 1
    indexed.push({ lines, startLine, endLine })
    lineCursor = endLine + 1
  }
  const total = lineCursor - 1
  const capTok = Math.max(100, Math.floor(Number(maxTokens) || INDEX_TIER_MAIN_RECALL_MAX_TOKENS))
  const ranged = Array.isArray(lineRange) && lineRange.length >= 1
  const rawStart = ranged ? Math.max(1, Math.floor(Number(lineRange[0]) || 1)) : 1

  const findEntryIndexContaining = (lineNo) => {
    for (let i = 0; i < indexed.length; i += 1) {
      if (lineNo >= indexed[i].startLine && lineNo <= indexed[i].endLine) return i
    }
    return -1
  }

  if (total === 0 || rawStart > total) {
    const rangeBadge = ranged ? ` | lines: 0-0 of ${total}` : ''
    const patchedHeader = headerLine.endsWith(']') && rangeBadge
      ? `${headerLine.slice(0, -1)}${rangeBadge}]`
      : `${headerLine}${rangeBadge}`
    return {
      text: patchedHeader,
      hasMore: false,
      nextLineRange: null,
      totalLines: total,
      returnedLines: 0,
    }
  }

  const startEntryIdx = findEntryIndexContaining(rawStart)
  const effectiveStart = startEntryIdx >= 0 ? indexed[startEntryIdx].startLine : rawStart
  const rawRequestedEnd = ranged
    ? (lineRange.length >= 2 && lineRange[1] !== undefined
        ? Math.max(rawStart, Math.floor(Number(lineRange[1])))
        : Math.min(total, effectiveStart + 119))
    : total
  const clampedEnd = Math.min(total, Math.max(effectiveStart, rawRequestedEnd))
  const endEntryIdx = findEntryIndexContaining(clampedEnd)
  const effectiveMaxEnd = endEntryIdx >= 0 ? indexed[endEntryIdx].endLine : total

  const headerTok = estimateRecallTokensSafe(rt, headerLine)
  const footerReserveTok = 28
  const selectedLines = []
  let usedTok = headerTok
  let lastIncluded = effectiveStart - 1

  for (let idx = startEntryIdx; idx < indexed.length; idx += 1) {
    const entry = indexed[idx]
    if (entry.startLine > effectiveMaxEnd) break
    const entryJoined = entry.lines.join('\n')
    const entryTok = estimateRecallTokensSafe(rt, `\n${entryJoined}`)
    if (selectedLines.length > 0 && (usedTok + entryTok + footerReserveTok) > capTok) {
      break
    }
    if (selectedLines.length === 0 && (usedTok + entryTok) > capTok) {
      const prefixLines = entry.lines.slice(0, -1)
      const tailLine = entry.lines[entry.lines.length - 1]
      const prefixTok = prefixLines.length > 0 ? estimateRecallTokensSafe(rt, `\n${prefixLines.join('\n')}`) : 0
      const availTok = Math.max(30, capTok - usedTok - prefixTok - footerReserveTok)
      let approxChars = Math.max(40, Math.floor(availTok * 2))
      let clippedTail = safeTrimUtf16(tailLine, approxChars)
      while (approxChars > 40 && estimateRecallTokensSafe(rt, `\n${clippedTail}`) > availTok) {
        approxChars = Math.max(40, Math.floor(approxChars * 0.7))
        clippedTail = safeTrimUtf16(tailLine, approxChars)
      }
      selectedLines.push(...prefixLines, clippedTail)
      usedTok = capTok
      lastIncluded = entry.endLine
      break
    }
    selectedLines.push(...entry.lines)
    usedTok += entryTok
    lastIncluded = entry.endLine
  }

  const hasMore = effectiveStart <= total && lastIncluded < total
  const nextStart = lastIncluded >= effectiveStart ? lastIncluded + 1 : effectiveStart
  const rawNextEnd = Math.min(total, nextStart + Math.max(selectedLines.length - 1, 39))
  const nextEndEntryIdx = hasMore ? findEntryIndexContaining(rawNextEnd) : -1
  const nextEnd = nextEndEntryIdx >= 0 ? indexed[nextEndEntryIdx].endLine : rawNextEnd
  const nextLineRange = hasMore ? [nextStart, nextEnd] : null
  const rangeBadge = (ranged || hasMore)
    ? ` | lines: ${selectedLines.length > 0 ? effectiveStart : 0}-${selectedLines.length > 0 ? lastIncluded : 0} of ${total}`
    : ''
  const patchedHeader = headerLine.endsWith(']') && rangeBadge
    ? `${headerLine.slice(0, -1)}${rangeBadge}]`
    : `${headerLine}${rangeBadge}`
  const footer = hasMore
    ? `\n[More lines available (${total} total). Continue with line_range:[${nextLineRange[0]},${nextLineRange[1]}]]`
    : ''
  const text = selectedLines.length > 0
    ? `${patchedHeader}\n${selectedLines.join('\n')}${footer}`
    : `${patchedHeader}${footer}`
  return {
    text,
    hasMore,
    nextLineRange,
    totalLines: total,
    returnedLines: selectedLines.length,
  }
}

function finalizeRecallOutput(rt, rawText, { targetRaw, mode, query, isAgySubagent, hasMore, nextLineRange }) {
  let text = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(String(rawText ?? '')))
  const burnRes = applyRecallBurnGuard(text, {
    targetRaw,
    mode,
    query: typeof query === 'string' ? query : '',
    isAgySubagent,
    hasMore: Boolean(hasMore),
    nextLineRange,
  })
  return burnRes.routedHint
    ? rt.kbCommon.sanitizePromptBraces(burnRes.text)
    : burnRes.text
}

function resolveSpanTurnIntervalsForSession(rt, querySession, queryBackfillData, targetBase, convIdForOwn = '') {
  const inlineM = /\bturns:([\d,.\-]+)/i.exec(targetBase)
  if (inlineM) {
    const ivs = parseTurnsSpecIntervals(inlineM[1])
    if (ivs.length > 0) return ivs
  }
  const spanKey = normalizeSpanKey(targetBase)
  if (!spanKey) return []
  const bfEntry = queryBackfillData?.bySpanKey?.get?.(spanKey) || null
  if (bfEntry?.turns) {
    const ivs = parseTurnsSpecIntervals(bfEntry.turns)
    if (ivs.length > 0) return ivs
  }
  const cpEntry = extractCheckpointSpans(querySession).find((cp) => cp.spanKey === spanKey) || null
  if (cpEntry?.turns) {
    const ivs = parseTurnsSpecIntervals(cpEntry.turns)
    if (ivs.length > 0) return ivs
  }
  const bounds = (bfEntry && Number.isFinite(bfEntry.minLeaf) && Number.isFinite(bfEntry.maxLeaf))
    ? { minLeaf: bfEntry.minLeaf, maxLeaf: bfEntry.maxLeaf }
    : ((cpEntry && Number.isFinite(cpEntry.minLeaf) && Number.isFinite(cpEntry.maxLeaf))
        ? { minLeaf: cpEntry.minLeaf, maxLeaf: cpEntry.maxLeaf }
        : parseSpanSeqBounds(targetBase))
  if (bounds && Array.isArray(querySession?.events) && querySession.events.length > 0) {
    const turns = new Set()
    for (let i = 0; i < querySession.events.length; i += 1) {
      const ev = querySession.events[i]
      if (!ev || isCheckpointEvent(ev)) continue
      const seq = typeof ev.seq === 'number' ? ev.seq : i
      if (seq < bounds.minLeaf || seq > bounds.maxLeaf) continue
      const t = Number(ev?.data?.turn)
      if (Number.isFinite(t) && t >= 1) turns.add(Math.floor(t))
    }
    if (turns.size > 0) {
      const sorted = [...turns].sort((a, b) => a - b)
      const ivs = []
      let s = sorted[0]
      let e = sorted[0]
      for (let i = 1; i < sorted.length; i += 1) {
        if (sorted[i] === e + 1) e = sorted[i]
        else { ivs.push([s, e]); s = e = sorted[i] }
      }
      ivs.push([s, e])
      return ivs
    }
  }
  if (convIdForOwn && SAFE_CONV_ID_RE.test(convIdForOwn)) {
    const hoPath = rt.path.join(rt.storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convIdForOwn}.json`)
    try {
      if (rt.fs.existsSync(hoPath)) {
        const ho = JSON.parse(rt.fs.readFileSync(hoPath, 'utf8'))
        for (const b of Array.isArray(ho?.summaryBlocks) ? ho.summaryBlocks : []) {
          if (!b || typeof b !== 'object') continue
          const tagKey = normalizeSpanKey(b.recallTag || b.text || '')
          if (tagKey !== spanKey) continue
          const ivs = parseTurnsSpecIntervals(b.turns || /\bturns:([\d,.\-]+)/i.exec(String(b.recallTag || b.text || ''))?.[1] || '')
          if (ivs.length > 0) return ivs
        }
      }
    } catch { /* ignore malformed handoff */ }
  }
  return []
}

const MAX_SUMMARY_SPAN_IMAGE_ENTRIES = 6

function collectSessionImagesByTurn(rt, querySession) {
  const byTurn = new Map()
  const events = Array.isArray(querySession?.events) ? querySession.events : []
  if (events.length === 0) return byTurn
  const formatPlaceholder = typeof rt?.handoffBuilderMod?.formatImageAttachmentPlaceholder === 'function'
    ? rt.handoffBuilderMod.formatImageAttachmentPlaceholder
    : null
  if (!formatPlaceholder) return byTurn
  const placeholderOpts = { dshHome: rt.storeHome }

  let currentTurn = 0
  let inOpenTurn = false
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'turn/start') {
      const t = Number(ev.data?.turn ?? ev.turn)
      if (Number.isFinite(t) && t >= 1) {
        currentTurn = Math.floor(t)
        inOpenTurn = true
      }
      continue
    }
    if (ev.type === 'turn/end') {
      inOpenTurn = false
      continue
    }
    if (isCheckpointEvent(ev)) continue
    if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') continue

    let blocks = null
    if (ev.type === 'user/message') {
      blocks = ev.data?.content
    } else if (ev.type === 'assistant/message') {
      blocks = ev.data?.message?.content
    } else if (ev.type === 'tool/result') {
      const mc = ev.data?.message?.content
      blocks = Array.isArray(mc) ? mc.flatMap((x) => (Array.isArray(x?.content) ? x.content : [x])) : mc
    }
    if (!Array.isArray(blocks) || blocks.length === 0) continue

    let hasImage = false
    for (let j = 0; j < blocks.length; j += 1) {
      if (blocks[j] && typeof blocks[j] === 'object' && blocks[j].type === 'image') {
        hasImage = true
        break
      }
    }
    if (!hasImage) continue

    const explicitT = Number(ev.data?.turn ?? ev.turn)
    let turn = (Number.isFinite(explicitT) && explicitT >= 1) ? Math.floor(explicitT) : (inOpenTurn ? currentTurn : 0)
    if (turn < 1) {
      for (let k = i + 1; k < events.length; k += 1) {
        const nextEv = events[k]
        if (!nextEv || typeof nextEv !== 'object') continue
        if (nextEv.type === 'turn/start' || nextEv.type === 'user/message') break
        const nextT = Number(nextEv.data?.turn ?? nextEv.turn)
        if (Number.isFinite(nextT) && nextT >= 1) {
          turn = Math.floor(nextT)
          break
        }
      }
    }
    if (turn < 1 && currentTurn >= 1) turn = currentTurn
    if (turn < 1) continue

    let list = byTurn.get(turn)
    if (!list) {
      list = []
      byTurn.set(turn, list)
    }
    for (const b of blocks) {
      if (!b || typeof b !== 'object' || b.type !== 'image') continue
      const formatted = formatPlaceholder(b, placeholderOpts)
      if (!formatted) continue
      let inner = formatted
      if (inner.startsWith('[图片: ') && inner.endsWith(']')) {
        inner = inner.slice('[图片: '.length, -1).trim()
      } else if (inner.startsWith('[') && inner.endsWith(']')) {
        inner = inner.slice(1, -1).trim()
      }
      if (inner) list.push(inner)
    }
  }
  return byTurn
}

function formatSpanImagePathsLine(imagesByTurn, fromTurn, toTurn) {
  if (!(imagesByTurn instanceof Map) || imagesByTurn.size === 0) return ''
  const f = Math.floor(Number(fromTurn))
  const t = Math.floor(Number(toTurn))
  if (!Number.isFinite(f) || !Number.isFinite(t) || f < 1 || t < f) return ''
  const multiTurn = t > f
  const items = []
  const seen = new Set()
  for (let turn = f; turn <= t; turn += 1) {
    const imgs = imagesByTurn.get(turn)
    if (!imgs || imgs.length === 0) continue
    for (const entry of imgs) {
      const label = multiTurn ? `T${turn} ${entry}` : entry
      if (seen.has(label)) continue
      seen.add(label)
      items.push(label)
    }
  }
  if (items.length === 0) return ''
  const shown = items.slice(0, MAX_SUMMARY_SPAN_IMAGE_ENTRIES)
  const extra = items.length > MAX_SUMMARY_SPAN_IMAGE_ENTRIES ? ` (+${items.length - MAX_SUMMARY_SPAN_IMAGE_ENTRIES})` : ''
  return `  [图片路径: ${shown.join('; ')}${extra}]`
}

/**
 * §C2: Direct L1 `main-spans` summary recall for `mode: "summaries_only"` on `@turn:` / `@span:` / `@topic:`.
 * Runs STRICTLY before `rt.executeRecall`; returns `null` on 0 hits for transparent fallback.
 */
function executeSummariesOnlyLedgerRecall(rt, {
  targetBase,
  args,
  ownSession,
  targetSession,
  crossedAncestor,
  requestedSessionId,
  effectiveRootConvId,
  chain,
  rpState,
  ledgerState,
  callerDirectIsRp,
  isAgySubagent,
}) {
  const turnM = /^@turn:([\d,.\-\s]+)$/i.exec(targetBase)
  const spanM = /^(?:@span:|@)?(S\d+-\d+(?:\+S\d+-\d+)*)(?:\s+turns:[\d,.\-]+)?$/i.exec(targetBase)
  const topicM = /^@topic:([a-z0-9_,-]+)$/i.exec(targetBase)
  if (!turnM && !spanM && !topicM) return null

  const authRes = buildAuthorizedLedgerSessions(rt, {
    ownSession,
    targetSession,
    crossedAncestor,
    requestedSessionId,
    effectiveRootConvId,
    chain,
    rpState,
    ledgerState,
    callerDirectIsRp,
    includeAncestors: false,
  })
  if (!authRes.ok) {
    return { errorCode: authRes.errorCode, errorMessage: authRes.errorMessage }
  }

  const rawQuery = typeof args.query === 'string' ? args.query.trim() : ''
  let queryMatcher = null
  if (rawQuery) {
    try {
      queryMatcher = new RegExp(rawQuery, 'i')
    } catch {
      const qLower = rawQuery.toLowerCase()
      queryMatcher = { test: (s) => String(s ?? '').toLowerCase().includes(qLower) }
    }
  }

  const normalizeTopic = typeof rt.normalizeTopicName === 'function' ? rt.normalizeTopicName : fallbackNormalizeTopicName
  const expandAliases = typeof rt.expandTopicAliases === 'function' ? rt.expandTopicAliases : fallbackExpandTopicAliases
  const expandedTopicSet = topicM
    ? new Set(expandAliases(topicM[1].toLowerCase().split(',').map(normalizeTopic).filter(Boolean), { topicAliasExpansion: true }))
    : null
  if (topicM && (!expandedTopicSet || expandedTopicSet.size === 0)) return null

  const turnRanges = turnM ? parseTurnsSpecIntervals(turnM[1]) : null
  if (turnM && (!turnRanges || turnRanges.length === 0)) return null

  for (const cand of authRes.candidates) {
    const querySession = cand.session
    const ledger = loadMainSpansForRecall(rt, cand.convIdForTarget, querySession.id)
    if (ledger.spans.length === 0) continue

    const queryBackfillData = loadSessionBackfillData(rt, querySession.id)
    let matched = []
    if (turnRanges) {
      matched = ledger.spans.filter((ms) => turnRanges.some(([lo, hi]) => ms.fromTurn <= hi && ms.toTurn >= lo))
    } else if (spanM) {
      const spanRanges = resolveSpanTurnIntervalsForSession(
        rt,
        querySession,
        queryBackfillData,
        targetBase,
        cand.isOwn ? cand.convIdForTarget : '',
      )
      if (spanRanges.length === 0) continue
      matched = ledger.spans.filter((ms) => spanRanges.some(([lo, hi]) => ms.fromTurn <= hi && ms.toTurn >= lo))
    } else if (expandedTopicSet) {
      matched = ledger.spans.filter((ms) => {
        const msTopics = Array.isArray(ms.topics) ? ms.topics.map(normalizeTopic).filter(Boolean) : []
        const msCluster = normalizeTopic(ms.cluster || '')
        return msTopics.some((t) => expandedTopicSet.has(t)) || (msCluster && expandedTopicSet.has(msCluster))
      })
    }

    if (matched.length === 0) continue

    if (queryMatcher) {
      matched = matched.filter((ms) => (
        queryMatcher.test(ms.summary || '')
        || queryMatcher.test(Array.isArray(ms.topics) ? ms.topics.join(',') : '')
        || queryMatcher.test(Array.isArray(ms.keywords) ? ms.keywords.join(',') : '')
        || queryMatcher.test(String(ms.cluster || ''))
      ))
      if (matched.length === 0) continue
    }

    const resolveSpan = buildTurnToSpanResolver(querySession, queryBackfillData)
    const imagesByTurn = collectSessionImagesByTurn(rt, querySession)
    const entries = []
    for (const ms of matched) {
      const resolvedSpan = resolveSingleDeterministicSpan(resolveSpan, ms.fromTurn, ms.toTurn)
      const spanPart = resolvedSpan ? ` (${resolvedSpan})` : ''
      const tokPart = ms.approxTokensTag ? ` tok:${ms.approxTokensTag}` : ''
      const topicsPart = Array.isArray(ms.topics) && ms.topics.length > 0 ? ` topics:${ms.topics.join(',')}` : ''
      const imgLine = formatSpanImagePathsLine(imagesByTurn, ms.fromTurn, ms.toTurn)
      const lines = [
        `- @turn:${ms.turns}${spanPart}${tokPart}${topicsPart}`,
        `  ${String(ms.summary || '').trim()}`,
      ]
      if (imgLine) lines.push(imgLine)
      entries.push({ lines })
    }

    const sessionPart = querySession.id !== ownSession.id ? ` | session:${querySession.id}` : ''
    const headerLine = `[Recall ${targetBase} | mode:summaries_only | source:main-spans${sessionPart} | matches:${matched.length}]`
    const maxTokens = isAgySubagent ? SUBAGENT_RECALL_MAX_TOKENS : INDEX_TIER_MAIN_RECALL_MAX_TOKENS
    const paged = paginateBudgetedRecallEntries(rt, headerLine, entries, {
      lineRange: args.line_range,
      maxTokens,
    })
    if ((turnRanges || spanM) && cand.isOwn && cand.convIdForTarget) {
      const hitIvs = matched.map((ms) => [ms.fromTurn, ms.toTurn])
      recordSpanTurnRecallHitsFromCachedIndexBestEffort(rt, cand.convIdForTarget, querySession.id, hitIvs)
    }
    return {
      hit: true,
      text: paged.text,
      hasMore: paged.hasMore,
      nextLineRange: paged.nextLineRange,
    }
  }

  return null
}

/**
 * §C3: Pure-memory `@kw:<term>` & `@kw` + `query` lexicon and cold-keyword retrieval.
 * 100% same-source as `1C`, zero persistent disk index files.
 */
function executeKeywordLexiconRecall(rt, {
  targetBase,
  parsedTarget,
  args,
  ownSession,
  targetSession,
  crossedAncestor,
  requestedSessionId,
  effectiveRootConvId,
  chain,
  rpState,
  ledgerState,
  callerDirectIsRp,
  isAgySubagent,
}) {
  const lexMod = rt?.lexiconIndexMod
  if (!lexMod || typeof lexMod.buildEngineeringLexiconIndex !== 'function' || typeof lexMod.queryLexiconByKeyword !== 'function') {
    return { errorCode: 'RECALL_E_UNAVAILABLE', errorMessage: 'Lexicon engine (lexicon-index.mjs) is unavailable.' }
  }

  let kwTerm = ''
  const inlineM = /^@kw(?::|\s+)([\s\S]+)$/i.exec(targetBase)
  if (inlineM) kwTerm = inlineM[1].trim()
  if (!kwTerm && typeof args.query === 'string') kwTerm = args.query.trim()
  if (!kwTerm && typeof parsedTarget?.params?.query === 'string') kwTerm = parsedTarget.params.query.trim()
  if (!kwTerm) {
    return {
      text: '[Recall @kw: query term is required. Provide target="@kw:<term>" or target="@kw" with query="<term>".]',
      hasMore: false,
      nextLineRange: null,
    }
  }

  const authRes = buildAuthorizedLedgerSessions(rt, {
    ownSession,
    targetSession,
    crossedAncestor,
    requestedSessionId,
    effectiveRootConvId,
    chain,
    rpState,
    ledgerState,
    callerDirectIsRp,
    includeAncestors: !requestedSessionId,
  })
  if (!authRes.ok) {
    return { errorCode: authRes.errorCode, errorMessage: authRes.errorMessage }
  }

  let hitPayload = null
  for (const cand of authRes.candidates) {
    const querySession = cand.session
    const ledger = loadMainSpansForRecall(rt, cand.convIdForTarget, querySession.id)
    if (ledger.spans.length === 0) continue

    const lexIndex = getOrBuildLexiconIndexCached(rt, `${cand.convIdForTarget}:${querySession.id}`, ledger)
    if (!lexIndex) continue
    const recallStatsConvId = cand.convIdForTarget || effectiveRootConvId
    const recallStatsSnap = getRecallStatsSnapshotObject(rt, recallStatsConvId)
    let wallClusterNames = null
    if (typeof lexMod.renderLexiconWall === 'function') {
      try {
        const wallRes = lexMod.renderLexiconWall(lexIndex, recallStatsSnap ? { recallStats: recallStatsSnap } : {})
        wallClusterNames = new Set((wallRes?.wallClusters || []).map((c) => c.cluster))
      } catch {
        wallClusterNames = null
      }
    }
    const kwRes = lexMod.queryLexiconByKeyword(
      lexIndex,
      kwTerm,
      recallStatsSnap ? { wallClusterNames, recallStats: recallStatsSnap } : { wallClusterNames },
    )
    if (kwRes?.matched) {
      hitPayload = { querySession, kwRes, lexIndex, convIdForStats: recallStatsConvId }
      break
    }
  }

  if (!hitPayload) {
    const displayTerm = kwTerm.length > 80 ? safeTrimUtf16(kwTerm, 80, '...') : kwTerm
    return {
      text: [
        `[Recall @kw:${displayTerm} | hits: 0]`,
        `No matching engineering lexicon cluster or cold keyword found for ${JSON.stringify(displayTerm)}. Try context_recall({ target: "@search", query: ${JSON.stringify(displayTerm)} }) or target="@topics".`,
      ].join('\n'),
      hasMore: false,
      nextLineRange: null,
    }
  }

  const { querySession, kwRes, lexIndex: hitLexIndex, convIdForStats } = hitPayload
  // Stage 2.1 Gem 1: best-effort Ebbinghaus recallCount +1 per unique matched `cluster|canonicalKey`
  try {
    const hitTermKeys = new Set()
    for (const cl of Array.isArray(kwRes.matchedClusters) ? kwRes.matchedClusters : []) {
      if (!cl?.cluster) continue
      for (const rawT of Array.isArray(cl.matchedTerms) ? cl.matchedTerms : []) {
        const parsed = typeof lexMod.parseStructuredKeyword === 'function'
          ? lexMod.parseStructuredKeyword(rawT)
          : null
        const cKey = parsed?.canonicalKey || String(rawT || '').trim().toLowerCase()
        if (cKey) hitTermKeys.add(`${cl.cluster}|${cKey}`)
      }
    }
    if (hitTermKeys.size === 0 && Array.isArray(kwRes.matchedCompanionLinks) && kwRes.matchedCompanionLinks.length > 0 && hitLexIndex) {
      const badgeCanonKeys = new Set(
        kwRes.matchedCompanionLinks
          .map((b) => (typeof lexMod.parseStructuredKeyword === 'function' ? lexMod.parseStructuredKeyword(b.badge).canonicalKey : ''))
          .filter(Boolean),
      )
      for (const cl of Array.isArray(hitLexIndex.clusters) ? hitLexIndex.clusters : []) {
        for (const t of Array.isArray(cl.allTerms) ? cl.allTerms : []) {
          if (t?.canonicalKey && badgeCanonKeys.has(t.canonicalKey)) {
            hitTermKeys.add(`${cl.cluster}|${t.canonicalKey}`)
          }
        }
      }
    }
    if (hitTermKeys.size > 0 && convIdForStats) {
      recordLexiconRecallHitsBestEffort(rt, convIdForStats, hitTermKeys)
    }
  } catch { /* best-effort recall stats */ }
  const queryBackfillData = loadSessionBackfillData(rt, querySession.id)
  const resolveSpan = buildTurnToSpanResolver(querySession, queryBackfillData)

  const maxTokens = isAgySubagent ? SUBAGENT_RECALL_MAX_TOKENS : INDEX_TIER_MAIN_RECALL_MAX_TOKENS
  const companionBudgetTok = Math.min(600, Math.floor(maxTokens * 0.3))
  const entries = []
  const pushSectionEntries = (heading, itemLineGroups) => {
    if (!Array.isArray(itemLineGroups) || itemLineGroups.length === 0) return
    entries.push({ lines: [heading, ...itemLineGroups[0]] })
    for (let i = 1; i < itemLineGroups.length; i += 1) {
      entries.push({ lines: itemLineGroups[i] })
    }
  }

  if (kwRes.matchedClusters.length > 0) {
    const clusterItems = kwRes.matchedClusters.map((cl) => {
      const coldBadge = cl.isCold ? ' [冷词]' : ''
      const relPart = cl.relatedClusters.length > 0 ? ` ↔ ${cl.relatedClusters.join(',')}` : ''
      const displayHits = (Array.isArray(cl.matchedTermDisplay) && cl.matchedTermDisplay.length > 0)
        ? cl.matchedTermDisplay
        : cl.matchedTerms
      const hitPart = displayHits.length > 0 ? ` | hit: ${displayHits.join(', ')}` : ''
      const sibPart = cl.siblingTerms.length > 0 ? ` | siblings: ${cl.siblingTerms.join(' · ')}` : ''
      return [`- **${cl.cluster}** [${cl.turnsRange} ★T${cl.latestTurn}]${coldBadge}${relPart}${hitPart}${sibPart}`]
    })
    pushSectionEntries('### Matched Clusters', clusterItems)
  }

  if (kwRes.relatedClusters.length > 0) {
    const relItems = kwRes.relatedClusters.map((rel) => {
      const rangePart = rel.turnsRange ? ` [${rel.turnsRange}]` : ''
      const termsPart = rel.terms.length > 0 ? `: ${rel.terms.join(' · ')}` : ''
      return [`- ↔ **${rel.cluster}**${rangePart}${termsPart}`]
    })
    pushSectionEntries('### Related Clusters (↔)', relItems)
  }

  const matchedCompLinks = Array.isArray(kwRes.matchedCompanionLinks) ? kwRes.matchedCompanionLinks : []
  if (matchedCompLinks.length > 0) {
    const compHeading = '### Linked Companion Moments ([@eng:])'
    let compUsedTok = estimateRecallTokensSafe(rt, compHeading)
    const compItems = []
    for (const cl of matchedCompLinks) {
      const prefix = `- [@eng:${cl.badge}] @turn:${cl.turns}`
      const fullLine = cl.excerpt ? `${prefix} — ${cl.excerpt}` : prefix
      const lineTok = estimateRecallTokensSafe(rt, `\n${fullLine}`)
      if (compUsedTok + lineTok <= companionBudgetTok) {
        compItems.push([fullLine])
        compUsedTok += lineTok
      } else if (compItems.length === 0) {
        const prefixTok = estimateRecallTokensSafe(rt, `\n${prefix} — `)
        const availTok = Math.max(16, companionBudgetTok - compUsedTok - prefixTok)
        let capChars = Math.max(24, Math.floor(availTok * 2))
        let clipped = safeTrimUtf16(cl.excerpt || '', capChars)
        while (capChars > 24 && estimateRecallTokensSafe(rt, `\n${prefix} — ${clipped}`) > (companionBudgetTok - compUsedTok)) {
          capChars = Math.max(24, Math.floor(capChars * 0.7))
          clipped = safeTrimUtf16(cl.excerpt || '', capChars)
        }
        const boundedLine = clipped ? `${prefix} — ${clipped}` : prefix
        compItems.push([boundedLine])
        break
      } else {
        break
      }
    }
    pushSectionEntries(compHeading, compItems)
  }

  if (kwRes.matchedSpans.length > 0) {
    const spanItems = kwRes.matchedSpans.map((sp) => {
      const resolvedSpan = resolveSingleDeterministicSpan(resolveSpan, sp.fromTurn, sp.toTurn)
      const spanPart = resolvedSpan ? ` (${resolvedSpan})` : ''
      const tokPart = sp.approxTokensTag ? ` tok:${sp.approxTokensTag}` : ''
      const topicsPart = Array.isArray(sp.topics) && sp.topics.length > 0 ? ` topics:${sp.topics.join(',')}` : ''
      return [
        `- @turn:${sp.turns}${spanPart}${tokPart}${topicsPart}`,
        `  ${String(sp.summary || '').trim()}`,
      ]
    })
    pushSectionEntries('### Matched L1 Summaries (main-spans)', spanItems)
  }

  const displayTerm = kwTerm.length > 80 ? safeTrimUtf16(kwTerm, 80, '...') : kwTerm
  const sessionPart = querySession.id !== ownSession.id ? ` | session:${querySession.id}` : ''
  const compCountPart = matchedCompLinks.length > 0 ? ` | companion:${matchedCompLinks.length}` : ''
  const headerLine = `[Recall @kw:${displayTerm}${sessionPart} | clusters:${kwRes.matchedClusters.length} | spans:${kwRes.matchedSpans.length}${compCountPart}]`
  const paged = paginateBudgetedRecallEntries(rt, headerLine, entries, {
    lineRange: args.line_range,
    maxTokens,
  })
  return {
    text: paged.text,
    hasMore: paged.hasMore,
    nextLineRange: paged.nextLineRange,
  }
}

function executeSearchRecall(rt, {
  targetBase,
  parsedTarget,
  args,
  targetSession,
  ownSession = null,
  crossedAncestor = false,
  effectiveRootConvId = '',
  requestedSessionId = '',
  chain,
  rpState,
  ledgerState,
  callerDirectIsRp,
}) {
  const vt = rt?.vendorTokenizer
  if (!vt || typeof vt.buildCompactTurnIndex !== 'function' || typeof vt.searchCompactTurnIndex !== 'function') {
    return { errorCode: 'RECALL_E_UNAVAILABLE', errorMessage: 'Search engine (vendor-tokenizer.mjs) is unavailable.' }
  }

  let rawQuery = typeof args.query === 'string' ? args.query.trim() : ''
  if (!rawQuery && typeof parsedTarget?.params?.query === 'string') {
    rawQuery = parsedTarget.params.query.trim()
  }
  if (!rawQuery) {
    const inlineMatch = /^@search(?::|\s+)([\s\S]+)$/i.exec(targetBase)
    if (inlineMatch) rawQuery = inlineMatch[1].trim()
  }
  if (!rawQuery) {
    return { text: EMPTY_SEARCH_QUERY_MSG }
  }

  const extracted = typeof vt.extractQueryTerms === 'function'
    ? vt.extractQueryTerms(rawQuery)
    : null
  if (extracted !== null && countExtractedTerms(extracted) === 0) {
    return { text: EMPTY_SEARCH_QUERY_MSG }
  }

  const backfillData = loadSessionBackfillData(rt, targetSession.id)
  const ancestorBackfills = collectAllowedAncestorBackfills(rt, {
    chain,
    targetSession,
    rpState,
    ledgerState,
    callerDirectIsRp,
  })
  const t0 = nowPerfMs()
  const idxWrap = getOrBuildTurnSearchIndex(rt, targetSession)
  if (!idxWrap?.index) {
    return { errorCode: 'RECALL_E_UNAVAILABLE', errorMessage: 'Failed to build CompactTurnIndex.' }
  }
  const searchRes = vt.searchCompactTurnIndex(idxWrap.index, rawQuery, {
    backfillEntries: backfillData.entries,
    parentBackfills: ancestorBackfills,
    maxSnippetChars: SEARCH_SNIPPET_MAX_CHARS,
    topSnippetChars: SEARCH_TOP_SNIPPET_MAX_CHARS,
  })
  const elapsedMs = Math.max(0, nowPerfMs() - t0)

  const normalized = normalizeSearchResult(searchRes)
  const metaEmpty = Boolean(
    normalized.rawMeta?.emptyQuery === true
    || normalized.rawMeta?.noEffectiveTerms === true
    || normalized.rawMeta?.reason === 'empty_query'
    || normalized.rawMeta?.reason === 'no_effective_terms',
  )
  const resTermsEmpty = (
    normalized.all.length === 0
    && (normalized.rawMeta?.terms !== undefined || normalized.rawMeta?.anchors !== undefined)
    && countExtractedTerms(normalized.rawMeta) === 0
  )
  if (metaEmpty || resTermsEmpty) {
    return { text: EMPTY_SEARCH_QUERY_MSG }
  }

  const displayQuery = rawQuery.length > 80 ? safeTrimUtf16(rawQuery, 80, '...') : rawQuery
  const primaryCount = normalized.primary.length
  const companionCount = normalized.companion.length
  const totalHits = normalized.all.length

  const parentHints = buildParentSessionHints(rt, {
    ancestorBackfills,
    rawParentHints: normalized.parentHints,
    rawQuery,
    extracted,
  })

  // §C4: Pre-zero-exit fusion with pure-memory background invisible exact-anchor index
  // (facets.m / sym / anc — strictly excluding facets.r — plus mainSpans full summary).
  let supplementalHits = []
  let supplementalSession = targetSession
  let supplementalBackfillData = backfillData
  if (rt?.lexiconIndexMod && typeof rt.lexiconIndexMod.queryInvisibleAnchorIndex === 'function') {
    const bm25TurnSet = new Set(normalized.all.map((e) => e.turn))
    const invAuthCandidates = []
    if (crossedAncestor && !requestedSessionId && ownSession && ownSession.id !== targetSession.id) {
      invAuthCandidates.push({
        session: ownSession,
        convIdForTarget: effectiveRootConvId,
        bfData: loadSessionBackfillData(rt, ownSession.id),
      })
      invAuthCandidates.push({
        session: targetSession,
        convIdForTarget: '',
        bfData: backfillData,
      })
    } else {
      const isOwnTarget = !crossedAncestor || (ownSession && targetSession.id === ownSession.id)
      invAuthCandidates.push({
        session: targetSession,
        convIdForTarget: isOwnTarget ? effectiveRootConvId : '',
        bfData: backfillData,
      })
    }
    for (const cand of invAuthCandidates) {
      const ledger = loadMainSpansForRecall(rt, cand.convIdForTarget, cand.session.id)
      if (ledger.spans.length === 0 && (!cand.bfData || cand.bfData.entries.length === 0)) continue
      const bfStamp = getBackfillFilesStamp(rt, cand.session.id)
      const invIndex = getOrBuildInvisibleAnchorIndexCached(
        rt,
        `${cand.convIdForTarget}:${cand.session.id}`,
        ledger,
        cand.bfData,
        bfStamp,
      )
      if (!invIndex) continue
      const rawInvHits = rt.lexiconIndexMod.queryInvisibleAnchorIndex(invIndex, rawQuery, {
        maxResults: 3,
        maxSnippetChars: SEARCH_SNIPPET_MAX_CHARS,
        excludeTurns: bm25TurnSet,
      })
      if (Array.isArray(rawInvHits) && rawInvHits.length > 0) {
        supplementalHits = rawInvHits.slice(0, 3)
        supplementalSession = cand.session
        supplementalBackfillData = cand.bfData
        break
      }
    }
  }

  const combinedTotalHits = totalHits + supplementalHits.length
  const hitsBadge = companionCount > 0
    ? `${combinedTotalHits} (${primaryCount}+${companionCount}${supplementalHits.length > 0 ? `+${supplementalHits.length}L1` : ''})`
    : (supplementalHits.length > 0 && totalHits > 0 ? `${combinedTotalHits} (${totalHits}+${supplementalHits.length}L1)` : `${combinedTotalHits}`)
  const headerLine = `[Recall @search query=${JSON.stringify(displayQuery)} | hits: ${hitsBadge} | searchMs: ${elapsedMs.toFixed(2)}ms]`

  if (combinedTotalHits === 0) {
    const out = [
      headerLine,
      'No matching turns found in this session. Try specific entity/file/symbol keywords or target="@topics".',
    ]
    if (parentHints.length > 0) {
      out.push('[Parent Session Hints]', ...parentHints)
    }
    return { text: out.join('\n') }
  }

  const resolveSpan = buildTurnToSpanResolver(targetSession, backfillData)
  const renderedHits = normalized.all.map((entry, idx) => {
    const hit = entry.raw
    const turnDoc = resolveTurnDocFromIndex(idxWrap.index, entry.turn)
    const spanTag = resolveSpan(entry.turn, hit.span)
    const modifiedRaw = hit.modifiedEntities ?? hit.modifiedFiles ?? hit.modified ?? hit.facets?.m ?? hit.m
      ?? turnDoc?.modifiedEntities ?? turnDoc?.modifiedFiles ?? turnDoc?.modified
    const modifiedList = compactModifiedDisplayList(modifiedRaw, 3)
    const laterTurns = extractLaterModifiedTurns(hit)
    const latestEntities = extractLatestWriteEntities(hit)
    const isTier1 = idx < 2 || entry.isCompanion || latestEntities.length > 0
    const snippetCap = isTier1 ? SEARCH_TOP_SNIPPET_MAX_CHARS : SEARCH_SNIPPET_MAX_CHARS
    const snippet = safeTrimUtf16(extractHitSnippet(hit, turnDoc, snippetCap), snippetCap)

    const metaParts = [`${idx + 1}. @turn:${entry.turn}`]
    if (spanTag) metaParts.push(`(${spanTag})`)
    if (modifiedList.length > 0) metaParts.push(`[M: ${modifiedList.join(', ')}]`)
    if (laterTurns.length > 0) {
      metaParts.push(laterTurns.map((t) => `**[⚠️ LATER_MODIFIED -> @turn:${t}]**`).join(' '))
    }
    if (latestEntities.length > 0) {
      metaParts.push(`**[★ LATEST_WRITE of ${latestEntities.join(', ')}]**`)
    }

    return {
      turn: entry.turn,
      isCompanion: entry.isCompanion,
      isSupplemental: false,
      isTier1,
      snippetCap,
      modifiedList,
      laterTurns,
      latestEntities,
      metaLine: metaParts.join(' '),
      snippet,
    }
  })

  if (supplementalHits.length > 0) {
    const resolveSupSpan = supplementalSession.id === targetSession.id
      ? resolveSpan
      : buildTurnToSpanResolver(supplementalSession, supplementalBackfillData)
    for (const sh of supplementalHits) {
      const hitIdx = renderedHits.length + 1
      const turnsLabel = sh.turns || (sh.turn > 0 ? `${sh.turn}` : '?')
      const spanTag = sh.recallTag
        ? canonicalSpanTag(sh.recallTag)
        : resolveSingleDeterministicSpan(resolveSupSpan, sh.fromTurn || sh.turn, sh.toTurn || sh.turn)
      const metaParts = [`${hitIdx}. @turn:${turnsLabel}`]
      if (spanTag) metaParts.push(`(${spanTag})`)
      metaParts.push(sh.sourceTag || '[L1-MainSpan]')
      if (Array.isArray(sh.matchedAnchors) && sh.matchedAnchors.length > 0) {
        metaParts.push(sh.matchedAnchors.slice(0, 3).join(' '))
      }
      renderedHits.push({
        turn: Number(sh.turn) || Number(sh.toTurn) || 0,
        isCompanion: false,
        isSupplemental: true,
        isTier1: false,
        snippetCap: SEARCH_SNIPPET_MAX_CHARS,
        modifiedList: [],
        laterTurns: [],
        latestEntities: [],
        metaLine: metaParts.join(' '),
        snippet: safeTrimUtf16(String(sh.snippet || sh.summary || '').trim(), SEARCH_SNIPPET_MAX_CHARS),
      })
    }
  }

  const evolutionLine = buildEvolutionChainText(renderedHits, normalized.evolutionChain)
  const buildOutput = (hitsList, snippets, includeParentHints = true) => {
    const lines = [headerLine]
    for (let i = 0; i < hitsList.length; i++) {
      lines.push(hitsList[i].metaLine)
      if (snippets[i]) lines.push(`   ${snippets[i]}`)
    }
    if (evolutionLine) lines.push(evolutionLine)
    if (includeParentHints && parentHints.length > 0) {
      lines.push('[Parent Session Hints]', ...parentHints)
    }
    return lines.join('\n')
  }

  let activeHits = renderedHits
  let snippets = activeHits.map((h) => h.snippet)
  let output = buildOutput(activeHits, snippets, true)

  if (output.length > SEARCH_HIT_MAP_MAX_CHARS) {
    // v3.7 Tier-1 rigid floor: [★ LATEST_WRITE] companions + non-superseded Top-1/Top-2 ALWAYS keep full <=720c snippets (0 backward reduction);
    // Tier-2 (normal hits + [⚠️ LATER_MODIFIED] superseded old turns + supplemental invisible anchor hits) share the remaining pool (<=380c each).
    const fitPool = (hitsArr) => {
      const fixedLines = [headerLine, ...hitsArr.map((h) => h.metaLine)]
      if (evolutionLine) fixedLines.push(evolutionLine)
      const includeParents = parentHints.length > 0 && (fixedLines.join('\n').length + parentHints.join('\n').length + 24) < SEARCH_HIT_MAP_MAX_CHARS - 60
      if (includeParents) fixedLines.push('[Parent Session Hints]', ...parentHints)

      const overhead = fixedLines.join('\n').length + hitsArr.length * 4
      let remainingPool = Math.max(0, SEARCH_HIT_MAP_MAX_CHARS - overhead)

      const budgets = new Array(hitsArr.length).fill(0)
      const tier1Indices = []
      const tier2Indices = []
      for (let i = 0; i < hitsArr.length; i++) {
        if (hitsArr[i].isTier1) tier1Indices.push(i)
        else tier2Indices.push(i)
      }

      // Step 1: Lock Tier-1 full snippets (<=720 chars) unconditionally — NEVER reduced by total pool or earlier superseded hits!
      for (const idx of tier1Indices) {
        const want = Math.min(hitsArr[idx].snippet.length, SEARCH_TOP_SNIPPET_MAX_CHARS)
        budgets[idx] = want
        remainingPool = Math.max(0, remainingPool - want)
      }

      // Step 2: Water-fill remaining pool across Tier-2 hits (<=380 chars each)
      if (tier2Indices.length > 0 && remainingPool > 0) {
        for (let k = 0; k < tier2Indices.length; k++) {
          const idx = tier2Indices[k]
          const remSlots = tier2Indices.length - k
          const fairShare = Math.min(SEARCH_SNIPPET_MAX_CHARS, Math.floor(remainingPool / remSlots))
          const want = Math.min(hitsArr[idx].snippet.length, fairShare)
          budgets[idx] = Math.min(want, remainingPool)
          remainingPool = Math.max(0, remainingPool - budgets[idx])
        }
      }

      const fittedSnippets = hitsArr.map((h, idx) => {
        if (!h.snippet || budgets[idx] < 12) return ''
        return safeTrimUtf16(h.snippet, budgets[idx])
      })
      return buildOutput(hitsArr, fittedSnippets, includeParents)
    }

    output = fitPool(activeHits)
    // If adding supplemental metaLines pushed the pool above SEARCH_HIT_MAP_MAX_CHARS, drop trailing supplemental entries cleanly
    while (output.length > SEARCH_HIT_MAP_MAX_CHARS && activeHits.length > 0 && activeHits[activeHits.length - 1].isSupplemental) {
      activeHits = activeHits.slice(0, -1)
      output = fitPool(activeHits)
    }
  }

  return { text: output }
}

// --- Unified `tools/call` Handler ---

export async function handleToolCall(msg, hostBridge = null) {
  const callStartMs = Date.now()
  const emit = typeof hostBridge?.send === 'function' ? hostBridge.send : send
  const resolveHostRoots = typeof hostBridge?.ensureHostRoots === 'function'
    ? hostBridge.ensureHostRoots
    : ensureHostRoots
  const emitToolResult = (reqId, text, isError = false) => {
    emit({
      jsonrpc: '2.0',
      id: reqId,
      result: {
        content: [{ type: 'text', text: String(text ?? '') }],
        ...(isError ? { isError: true } : {}),
      },
    })
  }
  const emitCompactError = (reqId, code, message) => {
    emitToolResult(reqId, `[compact:error code=${code}] ${message}`, true)
  }

  const id = msg.id
  const toolName = typeof msg.params?.name === 'string' ? msg.params.name : ''
  const args = msg.params?.arguments && typeof msg.params.arguments === 'object' && !Array.isArray(msg.params.arguments)
    ? msg.params.arguments
    : {}
  const meta = msg.params?._meta && typeof msg.params._meta === 'object' ? msg.params._meta : {}

  // 0. Hot-reload check BEFORE toolName validation so newly added tools can be delegated seamlessly
  let rt
  try {
    rt = await prewarmRuntime()
    if (!isHotReloadedModule && !hostBridge && rt && rt.selfPath && bootSelfMtimeMs > 0) {
      let st = null
      try {
        st = rt.fs.statSync(rt.selfPath)
      } catch {
        st = null
      }
      if (st && st.size > 1024 && Math.trunc(st.mtimeMs) > Math.trunc(bootSelfMtimeMs)) {
        const revKey = `${Math.trunc(st.mtimeMs)}:${st.size}`
        let delegatedMod = null
        if (activeHotModule && activeHotRevKey === revKey) {
          delegatedMod = activeHotModule
        } else if (hotReloadCount < MAX_HOT_RELOADS) {
          try {
            const hotUrl = `${pathToFileURL(rt.selfPath).href}?hot=1&rev=${encodeURIComponent(revKey)}`
            const loaded = await import(hotUrl)
            if (typeof loaded?.handleToolCall === 'function') {
              hotReloadCount += 1
              activeHotModule = loaded
              activeHotRevKey = revKey
              clearHotCaches()
              delegatedMod = loaded
            }
          } catch {
            // Safe fallback to current resident instance if hot import fails
            delegatedMod = null
          }
        } else if (activeHotModule) {
          delegatedMod = activeHotModule
        }

        if (delegatedMod) {
          let responseSent = false
          const trackedSend = (payload) => {
            responseSent = true
            send(payload)
          }
          try {
            await delegatedMod.handleToolCall(msg, {
              send: trackedSend,
              ensureHostRoots,
              requestHost,
            })
            return
          } catch {
            if (responseSent) return
            // Fall through to current resident instance since no reply was sent yet
          }
        }
      }
    }
    if (rt && rt.selfPath) {
      let curSelfMtimeMs = 0
      try {
        curSelfMtimeMs = rt.fs.statSync(rt.selfPath).mtimeMs
      } catch {
        curSelfMtimeMs = 0
      }
      const readFileRevKey = (fp) => {
        if (!fp) return ''
        try {
          const st = rt.fs.statSync(fp)
          return st.mtimeMs > 0 ? `${Math.trunc(st.mtimeMs)}_${st.size || 0}` : ''
        } catch {
          return ''
        }
      }
      const curVtRevKey = readFileRevKey(rt.vtPath)
      const curLexRevKey = readFileRevKey(rt.lexPath)
      const curHbRevKey = readFileRevKey(rt.hbPath)
      const selfUpdated = rt.selfMtimeMs > 0 && curSelfMtimeMs > rt.selfMtimeMs
      const vtUpdated = Boolean(curVtRevKey && curVtRevKey !== rt.vtRevKey)
      const lexUpdated = Boolean(curLexRevKey && curLexRevKey !== rt.lexRevKey)
      const hbUpdated = Boolean(curHbRevKey && curHbRevKey !== rt.hbRevKey)
      if (selfUpdated || vtUpdated || lexUpdated || hbUpdated) {
        runtimePromise = null
        clearHotCaches()
        runtimeGeneration += 1
        rt = await prewarmRuntime()
      }
    }
  } catch (err) {
    emitCompactError(id, 'RECALL_E_UNAVAILABLE', `Recall engine unavailable: ${err instanceof Error ? err.message : String(err)}`)
    return
  }

  if (toolName !== 'context_recall' && toolName !== 'context_compact') {
    emitCompactError(id, 'RECALL_E_UNKNOWN_TOOL', `Unknown tool: ${toolName}`)
    return
  }

  // 1. Strict host conversation metadata extraction (never read from arguments)
  const convId = typeof meta['antigravity.google/conversation_id'] === 'string'
    ? meta['antigravity.google/conversation_id'].trim()
    : ''
  const parentConvId = typeof meta['antigravity.google/parent_conversation_id'] === 'string'
    ? meta['antigravity.google/parent_conversation_id'].trim()
    : ''
  const rootConvId = typeof meta['antigravity.google/root_conversation_id'] === 'string'
    ? meta['antigravity.google/root_conversation_id'].trim()
    : ''

  if (!convId || !SAFE_CONV_ID_RE.test(convId)) {
    emitCompactError(id, 'RECALL_E_DENIED', 'Missing or invalid host conversation metadata.')
    return
  }
  let effectiveRootConvId = rootConvId || parentConvId || convId
  if (!SAFE_CONV_ID_RE.test(effectiveRootConvId)) {
    emitCompactError(id, 'RECALL_E_DENIED', 'Invalid root conversation metadata.')
    return
  }
  let isAgySubagent = Boolean(parentConvId) || (Boolean(rootConvId) && convId !== rootConvId)

  // 2. Look up bound DSH session from `handoffs/conv-<effectiveRootConvId>.json`
  //    Fallback (Pillar 3): 4-hop bidirectional subagent parent verification via brain transcripts.
  let binding = readConvBinding(rt, effectiveRootConvId)
  if (!binding) {
    const verifiedParent = resolveSubagentParentFromTranscript(rt, effectiveRootConvId, {
      hasBinding: (pid) => Boolean(readConvBinding(rt, pid)),
    })
    if (verifiedParent?.rootConvId && SAFE_CONV_ID_RE.test(verifiedParent.rootConvId)) {
      effectiveRootConvId = verifiedParent.rootConvId
      isAgySubagent = true
      const parentBinding = readConvBinding(rt, verifiedParent.rootConvId)
      if (parentBinding) {
        binding = parentBinding
      }
    }
  }

  // Handle `context_compact` (v3.8 Module 1: Main-model sidecar ledger + in-place handoff backfill)
  if (toolName === 'context_compact') {
    if (isAgySubagent) {
      emitCompactError(id, 'COMPACT_E_SUBAGENT_READONLY', 'Subagents are read-only and cannot call context_compact.')
      return
    }
    if (args.resolve_threads !== undefined && (!Array.isArray(args.resolve_threads) || args.resolve_threads.length === 0 || args.resolve_threads.length > 16)) {
      emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'resolve_threads must be a non-empty array (max 16 items) when provided.')
      return
    }
    const rawSpans = Array.isArray(args.spans) ? args.spans : []
    const rawEraSpans = Array.isArray(args.era_spans) ? args.era_spans : []
    const rawResolveThreads = Array.isArray(args.resolve_threads) ? args.resolve_threads : []
    if (rawSpans.length === 0 && rawEraSpans.length === 0 && rawResolveThreads.length === 0) {
      emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'At least one of spans, era_spans, or resolve_threads must be a non-empty array.')
      return
    }
    const rootsResForCompact = await resolveHostRoots(1500)
    if (rootsResForCompact.status === 'timeout_or_error') {
      emitCompactError(id, 'COMPACT_E_DENIED', 'Host roots/list failed or timed out (fail-closed).')
      return
    }
    const metaWsPaths = Array.isArray(meta['antigravity.google/workspace_paths'])
      ? meta['antigravity.google/workspace_paths'].filter((p) => typeof p === 'string' && p.trim() && rt.path.isAbsolute(p.trim())).map((p) => p.trim())
      : []
    const compactWsCandidates = (rootsResForCompact.status === 'ok'
      ? rootsResForCompact.roots
      : [
          ...metaWsPaths,
          ...(Array.isArray(binding?.raw?.workspacePaths) ? binding.raw.workspacePaths : []),
          ...(binding?.boundCwd && rt.path.isAbsolute(binding.boundCwd) ? [binding.boundCwd] : []),
        ]
    ).filter((c) => typeof c === 'string' && c.trim() && rt.path.isAbsolute(c.trim()))
    if (compactWsCandidates.length === 0) {
      emitCompactError(id, 'COMPACT_E_DENIED', 'No verified absolute workspace root available for context_compact (fail-closed).')
      return
    }
    if (binding?.boundCwd && rt.path.isAbsolute(binding.boundCwd)) {
      if (rootMatchesRp(rt.fs, rt.path, rt.core, binding.boundCwd.trim())) {
        emitToolResult(id, '[Compact-Gate DSH_E_ARCHIVE_SCOPE] RP domain workspace is forbidden from calling context_compact.', true)
        return
      }
      if (
        rootsResForCompact.status === 'ok'
        && !compactWsCandidates.some((c) => pathsOverlap(rt.fs, rt.path, binding.boundCwd, c))
      ) {
        emitCompactError(id, 'COMPACT_E_DENIED', 'Bound conversation workspace does not match any active host workspace root.')
        return
      }
    }
    for (const candidate of compactWsCandidates) {
      if (rootMatchesRp(rt.fs, rt.path, rt.core, candidate.trim())) {
        emitToolResult(id, '[Compact-Gate DSH_E_ARCHIVE_SCOPE] RP domain workspace is forbidden from calling context_compact.', true)
        return
      }
    }
    let rpStateCompact
    let ledgerStateCompact
    try {
      rpStateCompact = rt.caches.rpWatcher.refresh()
      ledgerStateCompact = rt.caches.ledger.sync()
    } catch {
      rpStateCompact = { unreadable: true }
      ledgerStateCompact = null
    }
    if (!rpStateCompact || rpStateCompact.unreadable === true) {
      emitToolResult(id, '[Compact-Gate DSH_E_ARCHIVE_SCOPE] RP domain state is unreadable (fail-closed).', true)
      return
    }
    const handoffsDir = rt.path.join(rt.storeHome, 'antigravity-sessions', 'handoffs')
    const handoffPath = rt.path.join(handoffsDir, `handoff-${effectiveRootConvId}.json`)
    let existingHandoff = null
    try {
      if (rt.fs.existsSync(handoffPath)) {
        existingHandoff = JSON.parse(rt.fs.readFileSync(handoffPath, 'utf8'))
      }
    } catch {
      existingHandoff = null
    }
    const resolvedDshSid = binding?.dshSessionId || existingHandoff?.dshSessionId || ''
    let ownSessionForCompact = null
    if (resolvedDshSid) {
      const chainForCompact = loadAncestorChainStrict(rt, resolvedDshSid, MAX_ANCESTOR_HOPS)
      ownSessionForCompact = chainForCompact.child
    }
    const callerIsRp = classifyDirectCallerIsRp(rt, {
      ownSession: ownSessionForCompact,
      convId,
      effectiveRootConvId,
      dshSessionId: resolvedDshSid,
      callerWorkspaceIsRp: false,
      rpState: rpStateCompact,
      ledgerState: ledgerStateCompact,
    })
    if (callerIsRp) {
      emitToolResult(id, '[Compact-Gate DSH_E_ARCHIVE_SCOPE] RP session is forbidden from calling context_compact.', true)
      return
    }

    const parseSpanTurnsPair = (item) => {
      let fromT = Number(item?.from_turn ?? item?.fromTurn)
      let toT = Number(item?.to_turn ?? item?.toTurn)
      const turnsStr = typeof item?.turns === 'string' ? item.turns.trim().replace(/^turns?:/i, '').trim() : ''
      if (turnsStr) {
        const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(turnsStr)
        if (rangeM) {
          fromT = Number(rangeM[1])
          toT = Number(rangeM[2])
        } else if (/^\d+$/.test(turnsStr)) {
          fromT = Number(turnsStr)
          toT = Number(turnsStr)
        }
      }
      if (Number.isFinite(fromT) && !Number.isFinite(toT)) toT = fromT
      if (!Number.isFinite(fromT) && Number.isFinite(toT)) fromT = toT
      if (!Number.isFinite(fromT) || !Number.isFinite(toT) || fromT < 1 || toT < 1) return null
      const lo = Math.min(Math.trunc(fromT), Math.trunc(toT))
      const hi = Math.max(Math.trunc(fromT), Math.trunc(toT))
      return { fromTurn: lo, toTurn: hi, turns: lo === hi ? `${lo}` : `${lo}..${hi}` }
    }

    const estimateTextTok = (txt) => {
      const s = String(txt ?? '')
      if (!s) return 0
      let cjk = 0
      let other = 0
      for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i)
        if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) cjk += 1
        else other += 1
      }
      return Math.max(1, Math.ceil(cjk * 0.65 + other * 0.25))
    }
    const formatTokTag = (tok) => {
      const n = Number(tok)
      if (!Number.isFinite(n) || n <= 0) return ''
      if (n < 1000) {
        const rounded = Math.max(10, Math.round(n / 10) * 10)
        if (rounded >= 1000) return '~1k'
        return `~${rounded}`
      }
      return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
    }

    // Build per-turn recallable token map from archive events if available
    const NON_HUMAN_TOK_KINDS = new Set([
      'runtime-context', 'plugin', 'agent-instructions', 'skill-catalog',
      'tool-manager-catalog', 'time-context', 'compact-checkpoint',
      'compaction', 'context-compact-elide', 'synthetic-receipt',
    ])
    const parseTokTagVal = (tag) => {
      const m = /^(?:tok:)?~?(\d+(?:\.\d+)?)(k)?$/i.exec(String(tag || '').trim())
      if (!m) return 0
      const base = Number(m[1])
      return Number.isFinite(base) && base > 0 ? Math.round(m[2] ? base * 1000 : base) : 0
    }
    const turnTokMap = new Map()
    let maxArchiveTurn = 0
    let maxClosedArchiveTurn = 0
    let lastStartedTurn = 0
    const closedTurnSet = new Set()
    const hasArchiveEvents = Boolean(ownSessionForCompact && Array.isArray(ownSessionForCompact.events) && ownSessionForCompact.events.length > 0)
    if (hasArchiveEvents) {
      let curTurn = 0
      for (const ev of ownSessionForCompact.events) {
        if (!ev || typeof ev !== 'object') continue
        const explicitT = Number(ev.data?.turn ?? ev.turn)
        if (ev.type === 'turn/start' && Number.isFinite(explicitT) && explicitT > 0) {
          curTurn = explicitT
          if (curTurn > maxArchiveTurn) maxArchiveTurn = curTurn
          if (curTurn > lastStartedTurn) lastStartedTurn = curTurn
          continue
        }
        if (ev.type === 'turn/end') {
          const closedT = (Number.isFinite(explicitT) && explicitT > 0) ? explicitT : curTurn
          if (closedT > 0) {
            closedTurnSet.add(closedT)
            if (closedT > maxArchiveTurn) maxArchiveTurn = closedT
            if (closedT > maxClosedArchiveTurn) maxClosedArchiveTurn = closedT
          }
          continue
        }
        const tNum = (Number.isFinite(explicitT) && explicitT > 0) ? explicitT : curTurn
        if (tNum <= 0) continue
        if (tNum > maxArchiveTurn) maxArchiveTurn = tNum
        let addTok = 0
        if (ev.type === 'user/message') {
          if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') continue
          const srcKind = String(ev.data?.source?.kind ?? ev.data?.message?.source?.kind ?? ev.source?.kind ?? '').trim()
          if (srcKind && NON_HUMAN_TOK_KINDS.has(srcKind)) continue
          if (ev.data?.source?.plugin === '@deepseek-ai/dsh-system-prompt') continue
          const rawContent = ev.data?.content ?? ev.data?.message?.content
          const txt = Array.isArray(rawContent)
            ? rawContent.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
            : (typeof rawContent === 'string' ? rawContent : '')
          addTok = estimateTextTok(txt)
        } else if (ev.type === 'assistant/message') {
          const rawContent = ev.data?.message?.content ?? ev.data?.content
          const blocks = Array.isArray(rawContent) ? rawContent : []
          for (const b of blocks) {
            if (b?.type === 'text') addTok += estimateTextTok(b.text)
            else if (b?.type === 'tool-call') addTok += estimateTextTok(`${b.name || 'tool'}:${String(typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments || {})).slice(0, 240)}`)
          }
        } else if (ev.type === 'tool/result') {
          const rawBlocks = ev.data?.message?.content?.[0]?.content ?? ev.data?.message?.content ?? ev.data?.content ?? []
          const txt = Array.isArray(rawBlocks) ? rawBlocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : String(rawBlocks || '')
          addTok = estimateTextTok(txt.slice(0, 240))
        }
        if (addTok > 0) turnTokMap.set(tNum, (turnTokMap.get(tNum) || 0) + addTok)
      }
    }
    let currentOpenTurn = (lastStartedTurn > 0 && !closedTurnSet.has(lastStartedTurn)) ? lastStartedTurn : 0
    let boundActiveTurn = (resolvedDshSid && binding?.dshSessionId === resolvedDshSid)
      ? (Number(binding?.raw?.activeDshTurn) || 0)
      : 0
    if (boundActiveTurn <= 0 && resolvedDshSid) {
      try {
        const rootConvIndexPath = rt.path.join(handoffsDir, `conv-${effectiveRootConvId}.json`)
        if (rt.fs.existsSync(rootConvIndexPath)) {
          const rootConvObj = JSON.parse(rt.fs.readFileSync(rootConvIndexPath, 'utf8'))
          if (rootConvObj?.dshSessionId === resolvedDshSid && Number(rootConvObj?.activeDshTurn) > 0) {
            boundActiveTurn = Number(rootConvObj.activeDshTurn)
          }
        }
      } catch { /* best-effort conv index activeDshTurn lookup */ }
    }
    if (boundActiveTurn > maxArchiveTurn) {
      currentOpenTurn = boundActiveTurn
    }

    rt.fs.mkdirSync(handoffsDir, { recursive: true })
    const ledgerPath = rt.path.join(handoffsDir, `main-spans-${effectiveRootConvId}.json`)
    let existingLedger = null
    try {
      if (rt.fs.existsSync(ledgerPath)) {
        existingLedger = JSON.parse(rt.fs.readFileSync(ledgerPath, 'utf8'))
      }
    } catch {
      existingLedger = null
    }
    const bareDshSid = resolvedDshSid ? resolvedDshSid.replace(/^session-/, '') : ''
    const canonicalSessionLedgerPath = bareDshSid
      ? rt.path.join(handoffsDir, `main-spans-session-${bareDshSid}.json`)
      : ''
    const legacySessionLedgerPath = bareDshSid
      ? rt.path.join(handoffsDir, `main-spans-session-session-${bareDshSid}.json`)
      : ''
    let existingCanonicalSessionLedger = null
    let existingLegacySessionLedger = null
    try {
      if (canonicalSessionLedgerPath && rt.fs.existsSync(canonicalSessionLedgerPath)) {
        existingCanonicalSessionLedger = JSON.parse(rt.fs.readFileSync(canonicalSessionLedgerPath, 'utf8'))
      }
    } catch {
      existingCanonicalSessionLedger = null
    }
    try {
      if (legacySessionLedgerPath && legacySessionLedgerPath !== canonicalSessionLedgerPath && rt.fs.existsSync(legacySessionLedgerPath)) {
        existingLegacySessionLedger = JSON.parse(rt.fs.readFileSync(legacySessionLedgerPath, 'utf8'))
      }
    } catch {
      existingLegacySessionLedger = null
    }
    const existingSessionLedger = (
      existingCanonicalSessionLedger
      && Number(existingCanonicalSessionLedger.updatedAt || 0) >= Number(existingLegacySessionLedger?.updatedAt || 0)
    )
      ? existingCanonicalSessionLedger
      : (existingLegacySessionLedger || existingCanonicalSessionLedger)
    // Seed prior spans & coarseChapters from BOTH convId ledger and dshSessionId ledgers so convId rotation never wipes the session ledger (v3.8.2 [P0-1] / [P2-R2-1], Stage 38.2 P1-3, Stage 2 §1.3.3 resolvedAt/ledgerUpdatedAt tie-breaker)
    const combinedPriorMap = new Map()
    const combinedLedgerTsByKey = new Map()
    const priorLedgerEntries = [existingCanonicalSessionLedger, existingLegacySessionLedger, existingLedger]
      .filter((l) => l && typeof l === 'object')
      .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0))
    const priorLedgerSources = []
    for (const ledgerObj of priorLedgerEntries) {
      const ledgerFallbackTs = Number(ledgerObj.updatedAt) || 0
      priorLedgerSources.push(
        { list: ledgerObj.coarseChapters, fromCoarse: true, ledgerUpdatedAt: ledgerFallbackTs },
        { list: ledgerObj.spans, fromCoarse: false, ledgerUpdatedAt: ledgerFallbackTs },
      )
    }
    for (const { list: srcList, fromCoarse, ledgerUpdatedAt: sourceLedgerUpdatedAt } of priorLedgerSources) {
      for (const sp of Array.isArray(srcList) ? srcList : []) {
        const fT = Number(sp?.fromTurn)
        const tT = Number(sp?.toTurn)
        if (!Number.isFinite(fT) || !Number.isFinite(tT) || fT < 1 || tT < fT || typeof sp?.summary !== 'string' || !sp.summary.trim()) continue
        const k = `${fT}..${tT}`
        const prev = combinedPriorMap.get(k)
        const isCoarse = Boolean(prev?.isCoarseChapter || sp.isCoarseChapter || fromCoarse || (tT - fT >= 3))
        const spTs = Number(sp.updatedAt) || sourceLedgerUpdatedAt || 0
        const prevTs = Number(prev?.updatedAt) || 0
        const spResTs = Number(sp.resolvedAt) || 0
        const prevResTs = Number(prev?.resolvedAt) || 0
        const prevLedgerUpdatedAt = combinedLedgerTsByKey.get(k) || 0
        const replace = !prev
          || spTs > prevTs
          || (spTs === prevTs && spResTs > prevResTs)
          || (spTs === prevTs && spResTs === prevResTs && (
            sourceLedgerUpdatedAt > prevLedgerUpdatedAt
            || (sourceLedgerUpdatedAt === prevLedgerUpdatedAt && (fromCoarse || !prev.isCoarseChapter))
          ))
        if (replace) {
          combinedLedgerTsByKey.set(k, sourceLedgerUpdatedAt)
          combinedPriorMap.set(k, {
            ...sp,
            fromTurn: fT,
            toTurn: tT,
            isCoarseChapter: isCoarse,
            ...(spTs > 0 ? { updatedAt: spTs } : {}),
          })
        } else if (isCoarse && !prev.isCoarseChapter) {
          prev.isCoarseChapter = true
        }
      }
    }
    const rawPriorSpans = [...combinedPriorMap.values()]

    // Stage 35 MCP-3: Seed prior `eraChapters` from all 3 ledger sources (sorted ascending by ledger updatedAt)
    const priorEraMap = new Map()
    const priorEraLedgers = [existingCanonicalSessionLedger, existingLegacySessionLedger, existingLedger]
      .filter((l) => l && typeof l === 'object')
      .sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0))
    for (const ledgerObj of priorEraLedgers) {
      for (const era of Array.isArray(ledgerObj?.eraChapters) ? ledgerObj.eraChapters : []) {
        const fT = Number(era?.fromTurn)
        const tT = Number(era?.toTurn)
        if (!Number.isFinite(fT) || !Number.isFinite(tT) || fT < 1 || tT <= fT || typeof era?.summary !== 'string' || !era.summary.trim()) continue
        const ek = `${fT}..${tT}`
        const eraTs = Number(era.updatedAt) || Number(ledgerObj.updatedAt) || 0
        const prev = priorEraMap.get(ek)
        const prevTs = Number(prev?.updatedAt) || 0
        if (!prev || eraTs >= prevTs) {
          priorEraMap.set(ek, {
            ...era,
            id: typeof era.id === 'string' && era.id.trim() ? era.id.trim() : `era_${fT}_${tT}`,
            fromTurn: fT,
            toTurn: tT,
            turns: `${fT}..${tT}`,
            topics: Array.isArray(era.topics) ? era.topics : [],
            summary: era.summary.trim(),
            origin: 'era',
            createdAt: Number(era.createdAt) || eraTs,
            updatedAt: eraTs,
          })
        }
      }
    }
    const priorEraChapters = [...priorEraMap.values()].sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
    const maxPriorToTurn = rawPriorSpans.reduce((mx, s) => Math.max(mx, Number(s?.toTurn) || 0), 0)

    // Stage 38 (§5.5.2 P1-A): Hoist `parseTurnsIntervals` & `isL1Block` before `maxIndexedHandoffBlockTurn` (zero TDZ)
    // and enforce single-source `isPendingHandoffBlock` / `isConfirmedIndexedHandoffBlock` predicates across all cut/skip sites.
    const parseTurnsIntervals = (turnsStr) => {
      const s = String(turnsStr ?? '').trim()
      if (!s) return []
      const out = []
      for (const piece of s.split(',')) {
        const trimmed = piece.trim().replace(/^turns?:/i, '').trim()
        if (!trimmed) continue
        const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(trimmed)
        if (rangeM) {
          const a = Number(rangeM[1])
          const b = Number(rangeM[2])
          if (Number.isFinite(a) && Number.isFinite(b) && a >= 1 && b >= 1) out.push([Math.min(a, b), Math.max(a, b)])
          continue
        }
        const singleM = /^(\d+)$/.exec(trimmed)
        if (singleM) {
          const n = Number(singleM[1])
          if (Number.isFinite(n) && n >= 1) out.push([n, n])
        }
      }
      return out
    }
    const isL1Block = (b) => {
      if (!b || typeof b !== 'object') return false
      const txt = String(b.text || '').trim()
      if (txt) return /^(?:\[Compact[^\]]*\]\s*)*\[epoch\s+L1\b/i.test(txt)
      return b.level === 'L1'
    }
    const resolveHandoffBlockOrigin = (b) => {
      if (!b || typeof b !== 'object') return ''
      const rawField = typeof b.origin === 'string' ? b.origin.trim().toLowerCase() : ''
      const parsedText = typeof rt.parseBlockOrigin === 'function' ? rt.parseBlockOrigin(b.text || '') : ''
      if (rawField === 'pending' || parsedText === 'pending') return 'pending'
      if (rawField && rawField !== 'main') return rawField
      if (parsedText) return parsedText
      return rawField || 'auto'
    }
    const isPendingHandoffBlock = (b) => resolveHandoffBlockOrigin(b) === 'pending'
    const isConfirmedIndexedHandoffBlock = (b) => {
      if (!b || typeof b !== 'object') return false
      const orig = resolveHandoffBlockOrigin(b)
      if (orig === 'main' || orig === 'era') return true
      return isL1Block(b) && !isPendingHandoffBlock(b)
    }

    const extractBlockTurnsIntervals = (b) => {
      if (!b || typeof b !== 'object') return []
      if (typeof b.turns === 'string' && b.turns.trim()) {
        const direct = parseTurnsIntervals(b.turns)
        if (direct.length > 0) return direct
      }
      const hdr = /^((?:\[(?:Compact|Epoch\s+L\d+)[^\]]*\]\s*)+)/i.exec(String(b.text || '').trim())?.[1] || ''
      const tm = /\bturns:([\d,.\-]+)/i.exec(hdr)
      return tm ? parseTurnsIntervals(tm[1]) : []
    }
    let maxAllHandoffBlockTurn = 0
    let maxIndexedHandoffBlockTurn = 0
    if (Array.isArray(existingHandoff?.summaryBlocks)) {
      for (const b of existingHandoff.summaryBlocks) {
        const ivs = extractBlockTurnsIntervals(b)
        if (ivs.length === 0) continue
        const bMax = Math.max(...ivs.map((iv) => iv[1]))
        if (bMax > maxAllHandoffBlockTurn) maxAllHandoffBlockTurn = bMax
        if (isConfirmedIndexedHandoffBlock(b) && bMax > maxIndexedHandoffBlockTurn) {
          maxIndexedHandoffBlockTurn = bMax
        }
      }
    }
    const maxHandoffRecentTurn = Array.isArray(existingHandoff?.recentTurns)
      ? existingHandoff.recentTurns.reduce((mx, t) => Math.max(mx, Number(t?.turn) || 0), 0)
      : 0
    // Strictly isolate turn sources (v3.8.3 [P1-4](3) & [R2-P2-2]):
    // ONLY pure AGY sessions read transcript.jsonl USER_INPUT steps; DSH passthrough sessions keep pureAgyTranscriptTurns = 0.
    const isPureAgySession = !resolvedDshSid || resolvedDshSid.startsWith('session-agy-')
    let pureAgyTranscriptTurns = 0
    if (isPureAgySession) {
      try {
        const extractPureAgyUserText = (step) => {
          const raw = typeof step?.content === 'string'
            ? step.content
            : (Array.isArray(step?.content)
                ? step.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
                : (typeof step?.userInput?.userResponse === 'string'
                    ? step.userInput.userResponse
                    : (typeof step?.user_input?.user_response === 'string'
                        ? step.user_input.user_response
                        : (typeof step?.text === 'string' ? step.text : ''))))
          const reqM = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw)
          const unwrapped = reqM ? reqM[1] : raw.replace(/<\/?USER_REQUEST>/gi, '')
          return unwrapped.trim()
        }
        const countPureAgyUserInputs = (trPath) => {
          const st = rt.fs.statSync(trPath)
          if (!st.isFile() || st.size <= 0) return 0
          const fd = rt.fs.openSync(trPath, 'r')
          let count = 0
          const inspectLine = (rawLine) => {
            if (!rawLine || !rawLine.includes('USER_INPUT')) return
            const trimmed = rawLine.trim()
            if (!trimmed) return
            let step
            try { step = JSON.parse(trimmed) } catch { return }
            if (!step || typeof step !== 'object') return
            const stType = String(step.type || step.step_type || '').trim().toUpperCase()
            if (stType !== 'USER_INPUT') return
            const txt = extractPureAgyUserText(step)
            if (txt && txt !== '/compact') count += 1
          }
          try {
            const chunkSize = 1024 * 1024
            const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, st.size)))
            const decoder = new TextDecoder('utf-8')
            let pos = 0
            let leftover = ''
            while (pos < st.size) {
              const toRead = Math.min(buf.length, st.size - pos)
              const n = rt.fs.readSync(fd, buf, 0, toRead, pos)
              if (n <= 0) break
              pos += n
              const chunkStr = leftover + decoder.decode(buf.subarray(0, n), { stream: true })
              const lines = chunkStr.split('\n')
              leftover = lines.pop() || ''
              for (const rawLine of lines) inspectLine(rawLine)
            }
            const tailStr = leftover + decoder.decode()
            if (tailStr.trim()) inspectLine(tailStr)
          } finally {
            try { rt.fs.closeSync(fd) } catch { /* ignore */ }
          }
          return count
        }
        const brainDirsForCount = resolveBrainBaseDirs(rt.fs, rt.os, rt.path)
        for (const bDir of brainDirsForCount) {
          const logsDir = rt.path.join(bDir, effectiveRootConvId, '.system_generated', 'logs')
          const trCompact = rt.path.join(logsDir, 'transcript.jsonl')
          const trFull = rt.path.join(logsDir, 'transcript_full.jsonl')
          const targetTr = rt.fs.existsSync(trCompact) ? trCompact : (rt.fs.existsSync(trFull) ? trFull : '')
          if (!targetTr) continue
          const counted = countPureAgyUserInputs(targetTr)
          if (counted > pureAgyTranscriptTurns) pureAgyTranscriptTurns = counted
          if (pureAgyTranscriptTurns > 0) break
        }
      } catch { /* best-effort pure-AGY transcript turn count */ }
    }
    const effectiveCurrentTurn = Math.max(
      maxArchiveTurn,
      boundActiveTurn,
      pureAgyTranscriptTurns,
      maxHandoffRecentTurn,
      maxAllHandoffBlockTurn,
      maxPriorToTurn,
    )
    // Stage 38.2 §1.2.3 & §1.4.3: Multi-convId aligned `sealedFloor` with corrupt-file resilience
    let sealedFloor = 0
    const sealedConvCandidates = [...new Set(
      [
        effectiveRootConvId,
        convId,
        existingLedger?.conversationId,
        existingSessionLedger?.conversationId,
        existingCanonicalSessionLedger?.conversationId,
        existingLegacySessionLedger?.conversationId,
      ]
        .map((c) => (typeof c === 'string' ? c.trim() : ''))
        .filter((c) => c && !c.includes('..') && /^[\w.-]{1,128}$/.test(c)),
    )]
    for (const cid of sealedConvCandidates) {
      const shieldMetaPath = rt.path.join(handoffsDir, `shield-meta-${cid}.json`)
      try {
        if (!rt.fs.existsSync(shieldMetaPath)) continue
        const shieldMeta = JSON.parse(rt.fs.readFileSync(shieldMetaPath, 'utf8'))
        const val = Math.trunc(Number(shieldMeta?.sealedOverflowMaxTurn) || 0)
        if (Number.isFinite(val) && val > sealedFloor) {
          sealedFloor = val
        }
      } catch (err) {
        try {
          process.stderr.write(`[context-compact-mcp] warn: corrupt or unreadable shield-meta-${cid}.json ignored: ${err instanceof Error ? err.message : String(err)}\n`)
        } catch {}
      }
    }

    // Stage 38.2 §1.2.3 & §1.4.3: Aligned `confirmedArchiveCompactedMaxTurn` & `steerProtectedFloor`
    let confirmedArchiveCompactedMaxTurn = 0
    if (hasArchiveEvents) {
      const extractConfirmedMaxTurnFromText = (rawText) => {
        let best = 0
        const rawStr = String(rawText || '').trim()
        if (!rawStr) return 0
        const tagM = /<compacted-summary>([\s\S]*?)<\/compacted-summary>/i.exec(rawStr)
        const openIdx = tagM ? -1 : rawStr.search(/<compacted-summary>/i)
        const cleaned = tagM
          ? tagM[1].trim()
          : (openIdx >= 0
              ? rawStr.slice(openIdx + '<compacted-summary>'.length).replace(/<\/compacted-summary>/gi, '').trim()
              : rawStr.replace(/<\/?compacted-summary>/gi, '\n').trim())
        if (!cleaned) return 0
        const lines = cleaned.split(/\r?\n/)
        const segments = []
        let curSeg = []
        for (const line of lines) {
          const trimmedLine = line.trim()
          if (!trimmedLine) continue
          const startsNewHeader = /^\[(?:Compact\b|Era\b|epoch\s+L1\b)/i.test(trimmedLine)
          const prevOnlyHeader = curSeg.length === 1 && /^\[Compact[^\]]*\]$/i.test(curSeg[0].trim())
          if (startsNewHeader && curSeg.length > 0 && !(prevOnlyHeader && /^\[epoch\s+L1\b/i.test(trimmedLine))) {
            segments.push(curSeg.join('\n'))
            curSeg = [trimmedLine]
          } else {
            curSeg.push(trimmedLine)
          }
        }
        if (curSeg.length > 0) segments.push(curSeg.join('\n'))
        for (const seg of segments) {
          const segTrim = seg.trim()
          if (!segTrim) continue
          const origin = typeof rt.parseBlockOrigin === 'function' ? rt.parseBlockOrigin(segTrim) : ''
          const segIsL1 = /^(?:\[Compact[^\]]*\]\s*)*\[epoch\s+L1\b/i.test(segTrim)
          if (origin === 'main' || origin === 'era' || (segIsL1 && origin !== 'pending')) {
            const hdrM = /^(?:\[(?:Compact|Era|epoch\s+L1)[^\]]*\]\s*)+/i.exec(segTrim)
            if (hdrM) {
              for (const tm of hdrM[0].matchAll(/\bturns:([0-9,.\-]+)(?=[\s\]·|]|$)/gi)) {
                for (const [, hi] of parseTurnsIntervals(tm[1])) {
                  if (hi > best) best = hi
                }
              }
            }
          }
        }
        return best
      }
      for (const ev of ownSessionForCompact.events) {
        if (!ev || typeof ev !== 'object' || ev.surfaceOp === 'append') continue
        const rawText = (typeof rt.extractSummaryText === 'function' ? rt.extractSummaryText(ev) : '')
          || extractArchiveEventText(ev)
        if (!rawText) continue
        const trimmedRaw = rawText.trim()
        if (
          ev.data?.source?.kind === 'context-compact-elide'
          || ev.data?.source?.plugin === 'context-compact-elide'
          || ev.data?.source?.contextCompactElide === true
          || /^\[Compact elided\b/i.test(trimmedRaw)
        ) {
          continue
        }
        const isReplaceOp = ev.surfaceOp === 'replace'
          || (ev.surfaceOp && typeof ev.surfaceOp === 'object' && ev.surfaceOp.op === 'replace')
        const isCheckpointSource = ev.data?.source?.kind === 'compact-checkpoint'
          || (ev.data?.source?.kind === 'plugin' && ev.data?.source?.plugin === 'compact')
        const isSummaryCp = isReplaceOp
          || isCheckpointSource
          || ev.type === 'compaction/summary'
          || rawText.includes('<compacted-summary>')
        if (!isSummaryCp) continue
        const evMax = extractConfirmedMaxTurnFromText(rawText)
        if (evMax > confirmedArchiveCompactedMaxTurn) {
          confirmedArchiveCompactedMaxTurn = evMax
        }
      }
    }
    const confirmedCompactedMaxTurn = Math.max(maxIndexedHandoffBlockTurn, confirmedArchiveCompactedMaxTurn)
    const steerProtectedFloor = Math.max(sealedFloor, confirmedCompactedMaxTurn)

    const latestPriorLedger = (
      existingSessionLedger
      && Number(existingSessionLedger.updatedAt || 0) >= Number(existingLedger?.updatedAt || 0)
    )
      ? existingSessionLedger
      : existingLedger
    const maxPriorTs = Math.max(
      Number(latestPriorLedger?.updatedAt) || 0,
      Number(existingLedger?.updatedAt) || 0,
      Number(existingCanonicalSessionLedger?.updatedAt) || 0,
      Number(existingLegacySessionLedger?.updatedAt) || 0,
      ...rawPriorSpans.map((s) => Math.max(Number(s?.updatedAt) || 0, Number(s?.resolvedAt) || 0)),
      ...priorEraChapters.map((e) => Number(e?.updatedAt) || 0),
    )

    // Stage 35 MCP-4 + Stage 38 (§5.4.1 P1-4) hoisted for Stage 2 structured field clipping
    const isJoiningOrVariationCp = (cp) => (
      cp === 0x200d
      || (cp >= 0xfe00 && cp <= 0xfe0f)
      || (cp >= 0xe0100 && cp <= 0xe01ef)
      || (cp >= 0x1f3fb && cp <= 0x1f3ff)
      || (cp >= 0x0300 && cp <= 0x036f)
      || cp === 0x20e3
    )
    const clipUtf8SafeLocal = (str, maxB) => {
      const s = String(str ?? '')
      if (maxB <= 0 || !s) return ''
      if (Buffer.byteLength(s, 'utf8') <= maxB) return s
      const suffix = maxB >= 3 ? '…' : ''
      const bodyB = maxB - Buffer.byteLength(suffix, 'utf8')
      let cut = 0
      let used = 0
      while (cut < s.length) {
        let clusterEnd = cut
        let clusterBytes = 0
        while (clusterEnd < s.length) {
          const cp = s.codePointAt(clusterEnd)
          const step = cp > 0xffff ? 2 : 1
          const cpB = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4))
          clusterEnd += step
          clusterBytes += cpB
          if (cp === 0x200d && clusterEnd < s.length) continue
          if (clusterEnd < s.length && isJoiningOrVariationCp(s.codePointAt(clusterEnd))) continue
          break
        }
        if (used + clusterBytes > bodyB) break
        used += clusterBytes
        cut = clusterEnd
      }
      const head = s.slice(0, cut).trimEnd()
      return head ? `${head}${suffix}` : ''
    }

    const normSlugFn = typeof rt?.lexiconIndexMod?.normalizeStructuredSlug === 'function'
      ? rt.lexiconIndexMod.normalizeStructuredSlug
      : (raw, maxChars = 48) => String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[\[\]<>'"`]/g, '').trim().replace(/\s+/g, '-').toLowerCase().replace(/[^\u4e00-\u9fff\u3400-\u4dbfa-z0-9_./-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, maxChars).replace(/-+$/g, '')
    const parseKwFn = typeof rt?.lexiconIndexMod?.parseStructuredKeyword === 'function'
      ? rt.lexiconIndexMod.parseStructuredKeyword
      : (rawKw) => {
          const raw = String(rawKw ?? '').replace(/\s+/g, ' ').trim()
          const polM = /^([✅❌📌])[\uFE0E\uFE0F]*\s*/u.exec(raw)
          const polarity = polM ? polM[1] : ''
          const body = polM ? raw.slice(polM[0].length).trim() : raw
          return { raw, polarity, coreTerm: body, note: '', canonicalKey: body.toLowerCase() || raw.toLowerCase(), displayTerm: polarity ? `${polarity} ${body}`.trim() : body }
        }
    const findRealCompSpansFn = typeof rt?.lexiconIndexMod?.findRealCompanionMarkerSpans === 'function'
      ? rt.lexiconIndexMod.findRealCompanionMarkerSpans
      : (txt) => {
          const m = /【陪伴(?:\/互动|互动)?】/.exec(String(txt ?? ''))
          return m ? [{ start: m.index, end: m.index + m[0].length, marker: m[0] }] : []
        }
    const computeThreadStatesFn = typeof rt?.lexiconIndexMod?.computeThreadLifecycleStates === 'function'
      ? rt.lexiconIndexMod.computeThreadLifecycleStates
      : (list) => {
          const bySpan = new Map()
          const byThread = new Map()
          for (const sp of Array.isArray(list) ? list : []) {
            bySpan.set(sp, { span: sp, threadKey: normSlugFn(sp?.thread, 48), isLatestInThread: false, supersededByThread: false, effectiveLifecycle: String(sp?.lifecycle || '').trim().toLowerCase() })
          }
          return { bySpan, byThread }
        }

    const VALID_SPAN_LIFECYCLES = new Set(['active', 'done', 'parked', 'dropped'])
    const VALID_RESOLVE_LIFECYCLES = new Set(['done', 'parked', 'dropped'])
    const VALID_ERA_KINDS = new Set(['companion', 'engineering'])

    // Upfront full validation for `resolve_threads` (zero partial writes on invalid input)
    const validatedResolveEntries = []
    for (let rIdx = 0; rIdx < rawResolveThreads.length; rIdx += 1) {
      const entry = rawResolveThreads[rIdx]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}] must be an object.`)
        return
      }
      if (typeof entry.lifecycle !== 'string' || !VALID_RESOLVE_LIFECYCLES.has(entry.lifecycle)) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].lifecycle must be one of "done", "parked", "dropped".`)
        return
      }
      let targetThread = ''
      if (entry.thread !== undefined) {
        if (typeof entry.thread !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].thread must be a string.`)
          return
        }
        targetThread = normSlugFn(rt.sanitizeSensitiveSummaryText(entry.thread), 48)
        if (!targetThread) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].thread normalized to empty.`)
          return
        }
      }
      let targetTurns = null
      if (entry.turns !== undefined) {
        if (typeof entry.turns !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].turns must be a string.`)
          return
        }
        targetTurns = parseSpanTurnsPair({ turns: entry.turns })
        if (!targetTurns) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].turns is invalid: ${JSON.stringify(entry.turns)}.`)
          return
        }
      }
      if (!targetThread && !targetTurns) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}] must provide at least one of thread or turns.`)
        return
      }
      let cleanNote = ''
      if (entry.note !== undefined) {
        if (typeof entry.note !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `resolve_threads[${rIdx}].note must be a string.`)
          return
        }
        const sanNote = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(entry.note))
          .replace(/\s*\r?\n\s*/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
        cleanNote = sanNote ? clipUtf8SafeLocal(sanNote, 120) : ''
      }
      validatedResolveEntries.push({
        thread: targetThread,
        turns: targetTurns,
        lifecycle: entry.lifecycle,
        note: cleanNote,
        label: targetThread
          ? (targetTurns ? `thread:${targetThread}@${targetTurns.turns}` : `thread:${targetThread}`)
          : `turns:${targetTurns.turns}`,
      })
    }

    // Stage 38.2 §1.4.2: Hoisted coarse-chapter-preserving overlap resolver & calibration block (zero TDZ)
    const scaleSliceTokens = (sl, sliceFrom, sliceTo) => {
      const origSpanLen = Math.max(1, (Number(sl.toTurn) || sliceTo) - (Number(sl.fromTurn) || sliceFrom) + 1)
      const sliceLen = Math.max(1, sliceTo - sliceFrom + 1)
      const baseTok = Number(sl.recallableTokens) || parseTokTagVal(sl.approxTokensTag) || 0
      const scaledTok = baseTok > 0 ? Math.max(10, Math.round(baseTok * (sliceLen / origSpanLen))) : 0
      return {
        ...(scaledTok > 0 ? { recallableTokens: scaledTok, approxTokensTag: formatTokTag(scaledTok) } : {}),
      }
    }
    const mergeCoarseRevisionSummary = (baseSummary, revTurns, revSummary) => {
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
    // Stage 38 (§5.5.3 P1-B): Recalibrate `chronPrior` token counts from `turnTokMap` once prior unclosed turns have closed!
    const calibratedSpanKeys = new Set()
    const chronPrior = [...rawPriorSpans]
      .filter((s) => Number.isFinite(Number(s?.fromTurn)) && Number.isFinite(Number(s?.toTurn)) && Number(s.fromTurn) >= 1 && Number(s.toTurn) >= Number(s.fromTurn))
      .map((s) => {
        const fT = Number(s.fromTurn)
        const tT = Number(s.toTurn)
        let archiveSum = 0
        for (let t = fT; t <= tT; t++) {
          archiveSum += turnTokMap.get(t) || 0
        }
        const prevTok = Math.max(Number(s.recallableTokens) || 0, parseTokTagVal(s.approxTokensTag))
        if (archiveSum > prevTok) {
          calibratedSpanKeys.add(`${fT}..${tT}`)
          return {
            ...s,
            recallableTokens: archiveSum,
            approxTokensTag: formatTokTag(archiveSum),
          }
        }
        return s
      })
      .sort((a, b) => ((Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0)) || ((Number(a.toTurn) - Number(a.fromTurn)) - (Number(b.toTurn) - Number(b.fromTurn))))

    const mergeKeywordsProtected = (olderKws, newerKws, { replaceMode = false, maxItems = 12 } = {}) => {
      const oldList = Array.isArray(olderKws) ? olderKws.filter((k) => typeof k === 'string' && k.trim()) : []
      const newList = Array.isArray(newerKws) ? newerKws.filter((k) => typeof k === 'string' && k.trim()) : []
      if (replaceMode) {
        const oldByKey = new Map()
        for (const ok of oldList) {
          const op = parseKwFn(ok)
          const ck = op.canonicalKey || ok.toLowerCase()
          if (!oldByKey.has(ck) || op.polarity) oldByKey.set(ck, { raw: ok, parsed: op })
        }
        const out = []
        const idxByKey = new Map()
        for (const nk of newList) {
          const np = parseKwFn(nk)
          const ck = np.canonicalKey || nk.toLowerCase()
          const prevOld = oldByKey.get(ck)
          const chosen = (prevOld && prevOld.parsed.polarity && !np.polarity) ? prevOld.raw : nk
          const prevIdx = idxByKey.get(ck)
          if (prevIdx === undefined) {
            idxByKey.set(ck, out.length)
            out.push(chosen)
          } else {
            const pCur = parseKwFn(out[prevIdx])
            const pCh = parseKwFn(chosen)
            if (!pCur.polarity || pCh.polarity) out[prevIdx] = chosen
          }
        }
        return out.slice(0, maxItems)
      }
      const out = []
      const idxByKey = new Map()
      for (const ok of oldList) {
        const op = parseKwFn(ok)
        const ck = op.canonicalKey || ok.toLowerCase()
        if (!idxByKey.has(ck)) {
          idxByKey.set(ck, out.length)
          out.push(ok)
        }
      }
      for (const nk of newList) {
        const np = parseKwFn(nk)
        const ck = np.canonicalKey || nk.toLowerCase()
        const prevIdx = idxByKey.get(ck)
        if (prevIdx === undefined) {
          if (out.length < maxItems) {
            idxByKey.set(ck, out.length)
            out.push(nk)
          }
        } else {
          const pPrev = parseKwFn(out[prevIdx])
          if (!pPrev.polarity || np.polarity) {
            out[prevIdx] = nk
          }
        }
      }
      return out.slice(0, maxItems)
    }

    const mergeCompanionDedup = (oldComp, newComp, maxBytes = 2400) => {
      const a = typeof oldComp === 'string' ? oldComp.replace(/\s*\r?\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim() : ''
      const b = typeof newComp === 'string' ? newComp.replace(/\s*\r?\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim() : ''
      if (!a) return b ? clipUtf8SafeLocal(b, maxBytes) : ''
      if (!b) return clipUtf8SafeLocal(a, maxBytes)
      if (a.includes(b)) return clipUtf8SafeLocal(a, maxBytes)
      if (b.includes(a)) return clipUtf8SafeLocal(b, maxBytes)
      const segs = []
      const seen = new Set()
      for (const part of [...a.split('；'), ...b.split('；')]) {
        const p = part.trim()
        if (!p || seen.has(p)) continue
        seen.add(p)
        segs.push(p)
      }
      return clipUtf8SafeLocal(segs.join('；'), maxBytes)
    }

    const deriveFallbackExplicitFields = (sp) => ({
      hasThread: typeof sp?.thread === 'string' && sp.thread.trim() !== '',
      hasCluster: typeof sp?.cluster === 'string' && sp.cluster.trim() !== '',
      hasLifecycle: typeof sp?.lifecycle === 'string' && sp.lifecycle.trim() !== '',
      hasKeywords: Array.isArray(sp?.keywords) && sp.keywords.length > 0,
      hasLinks: Array.isArray(sp?.links) && sp.links.length > 0,
      hasCompanion: typeof sp?.companion === 'string' && sp.companion.trim() !== '',
      explicitClearCompanion: sp?._explicitClearCompanion === true,
      pinned: sp?.pinned === true,
      explicitUnpin: sp?._explicitUnpin === true,
    })

    const mergeStructuredSpanFields = (olderSpan, newerSpan, { mode = 'full-cover', explicitFields } = {}) => {
      const older = olderSpan && typeof olderSpan === 'object' ? olderSpan : {}
      const ef = explicitFields || deriveFallbackExplicitFields(newerSpan)
      const out = { ...newerSpan }
      delete out.thread
      delete out.cluster
      delete out.lifecycle
      delete out.resolvedAt
      delete out.resolvedNote
      delete out.pinned
      delete out.companion
      delete out.keywords
      delete out.links
      delete out._explicitUnpin
      delete out._explicitClearCompanion

      const finalThread = ef.hasThread ? newerSpan.thread : (older.thread || '')
      if (finalThread) out.thread = finalThread

      const finalCluster = ef.hasCluster ? newerSpan.cluster : (older.cluster || '')
      if (finalCluster) out.cluster = finalCluster

      if (ef.hasLifecycle) {
        const newLc = newerSpan.lifecycle
        if (newLc) out.lifecycle = newLc
        if (newLc !== 'active') {
          const resAt = newerSpan.resolvedAt ?? (older.lifecycle === newLc ? older.resolvedAt : undefined)
          const resNote = newerSpan.resolvedNote ?? (older.lifecycle === newLc ? older.resolvedNote : undefined)
          if (resAt !== undefined) out.resolvedAt = resAt
          if (resNote !== undefined) out.resolvedNote = resNote
        }
      } else {
        if (older.lifecycle) out.lifecycle = older.lifecycle
        if (older.resolvedAt !== undefined) out.resolvedAt = older.resolvedAt
        if (older.resolvedNote !== undefined) out.resolvedNote = older.resolvedNote
      }

      if (ef.explicitUnpin) {
        out._explicitUnpin = true
      } else if (ef.pinned) {
        out.pinned = true
      } else if (older.pinned === true) {
        out.pinned = true
      }

      if (ef.explicitClearCompanion) {
        out._explicitClearCompanion = true
      } else if (mode === 'coarse-revision') {
        const mergedComp = ef.hasCompanion
          ? mergeCompanionDedup(older.companion, newerSpan.companion, 2400)
          : (older.companion || '')
        if (mergedComp) out.companion = mergedComp
      } else {
        if (ef.hasCompanion) {
          if (newerSpan.companion) out.companion = newerSpan.companion
        } else if (older.companion && findRealCompSpansFn(newerSpan.summary || '').length === 0) {
          out.companion = older.companion
        }
      }

      if (mode === 'coarse-revision') {
        const mergedKws = ef.hasKeywords
          ? mergeKeywordsProtected(older.keywords, newerSpan.keywords, { replaceMode: false, maxItems: 12 })
          : (Array.isArray(older.keywords) && older.keywords.length > 0 ? [...older.keywords] : [])
        if (mergedKws.length > 0) out.keywords = mergedKws
      } else {
        const mergedKws = ef.hasKeywords
          ? mergeKeywordsProtected(older.keywords, newerSpan.keywords, { replaceMode: true, maxItems: 8 })
          : (Array.isArray(older.keywords) && older.keywords.length > 0 ? [...older.keywords] : [])
        if (mergedKws.length > 0) out.keywords = mergedKws
      }

      const normClusterForLinks = finalCluster ? normSlugFn(finalCluster, 48) : ''
      const cleanLinksArr = (rawArr) => [
        ...new Set(
          (Array.isArray(rawArr) ? rawArr : [])
            .map((x) => normSlugFn(x, 48))
            .filter((x) => x && x !== normClusterForLinks),
        ),
      ].slice(0, 4)

      if (mode === 'coarse-revision') {
        const mergedLinks = cleanLinksArr([
          ...(Array.isArray(older.links) ? older.links : []),
          ...(ef.hasLinks && Array.isArray(newerSpan.links) ? newerSpan.links : []),
        ])
        if (mergedLinks.length > 0) out.links = mergedLinks
      } else {
        const mergedLinks = cleanLinksArr(ef.hasLinks ? newerSpan.links : older.links)
        if (mergedLinks.length > 0) out.links = mergedLinks
      }

      return out
    }

    const combineCoveredOlderSpans = (coveredSls) => {
      const sorted = [...coveredSls].sort((a, b) => (
        (a.toTurn - b.toTurn)
        || ((Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0))
        || (a.fromTurn - b.fromTurn)
      ))
      let latestThread = ''
      let latestCluster = ''
      let anyPinned = false
      let combinedKws = []
      let rawLinks = []
      let combinedComp = ''
      for (const sl of sorted) {
        if (sl.thread) latestThread = sl.thread
        if (sl.cluster) latestCluster = sl.cluster
        if (sl.pinned === true) anyPinned = true
        if (Array.isArray(sl.keywords) && sl.keywords.length > 0) {
          combinedKws = mergeKeywordsProtected(combinedKws, sl.keywords, { replaceMode: false, maxItems: 12 })
        }
        if (Array.isArray(sl.links) && sl.links.length > 0) {
          rawLinks.push(...sl.links)
        }
        if (sl.companion) {
          combinedComp = mergeCompanionDedup(combinedComp, sl.companion, 2400)
        }
      }
      const normLatestThread = latestThread ? normSlugFn(latestThread, 48) : ''
      const lifecycleCandidates = normLatestThread
        ? sorted.filter((sl) => normSlugFn(sl.thread, 48) === normLatestThread)
        : sorted
      let finalLifecycle = ''
      let finalResolvedAt
      let finalResolvedNote
      for (const sl of lifecycleCandidates) {
        if (sl.lifecycle) {
          finalLifecycle = sl.lifecycle
          finalResolvedAt = sl.resolvedAt
          finalResolvedNote = sl.resolvedNote
        }
      }
      const normCluster = latestCluster ? normSlugFn(latestCluster, 48) : ''
      const finalLinks = [...new Set(rawLinks.map((x) => normSlugFn(x, 48)).filter((x) => x && x !== normCluster))].slice(0, 4)
      return {
        ...(latestThread ? { thread: latestThread } : {}),
        ...(latestCluster ? { cluster: latestCluster } : {}),
        ...(finalLifecycle ? { lifecycle: finalLifecycle } : {}),
        ...(finalResolvedAt !== undefined ? { resolvedAt: finalResolvedAt } : {}),
        ...(finalResolvedNote !== undefined ? { resolvedNote: finalResolvedNote } : {}),
        ...(anyPinned ? { pinned: true } : {}),
        ...(combinedKws.length > 0 ? { keywords: combinedKws } : {}),
        ...(finalLinks.length > 0 ? { links: finalLinks } : {}),
        ...(combinedComp ? { companion: combinedComp } : {}),
      }
    }

    const stripSliceLifecycle = (spanObj) => {
      const copy = { ...spanObj }
      delete copy.lifecycle
      delete copy.resolvedAt
      delete copy.resolvedNote
      return copy
    }

    const foldSpanList = (spans, opts = {}) => {
      const steerOverwriteKey = typeof opts?.steerOverwriteKey === 'string' ? opts.steerOverwriteKey : ''
      let folded = []
      for (const ps of Array.isArray(spans) ? spans : []) {
        const pFrom = Number(ps.fromTurn)
        const pTo = Number(ps.toTurn)
        const explicitFields = ps._explicitFields || deriveFallbackExplicitFields(ps)
        let curNs = {
          ...ps,
          fromTurn: pFrom,
          toTurn: pTo,
          turns: pFrom === pTo ? `${pFrom}` : `${pFrom}..${pTo}`,
          isCoarseChapter: Boolean(ps.isCoarseChapter || (pTo - pFrom >= 3)),
        }
        const nextFolded = []
        const coveredSls = []
        let steerSlicedFrom = null
        for (const sl of folded) {
          if (!curNs || curNs.toTurn < sl.fromTurn || curNs.fromTurn > sl.toTurn) {
            nextFolded.push(sl)
            continue
          }
          const slIsCoarse = Boolean(sl.isCoarseChapter || (sl.toTurn - sl.fromTurn >= 3))
          const isSteerOverwriteTarget = Boolean(
            steerOverwriteKey && `${sl.fromTurn}..${sl.toTurn}` === steerOverwriteKey,
          )
          // Case 1 (L3584): full cover — collect all covered older spans without mutating curNs inside the loop!
          if (curNs.fromTurn <= sl.fromTurn && curNs.toTurn >= sl.toTurn) {
            if (slIsCoarse && !isSteerOverwriteTarget) curNs.isCoarseChapter = true
            else if (slIsCoarse && isSteerOverwriteTarget) curNs.isCoarseChapter = Boolean(curNs.isCoarseChapter || (curNs.toTurn - curNs.fromTurn >= 3))
            coveredSls.push(sl)
            continue
          }
          // Case 2 (L3588): inner containment (curNs inside sl)
          if (curNs.fromTurn >= sl.fromTurn && curNs.toTurn <= sl.toTurn) {
            if (slIsCoarse) {
              if (isSteerOverwriteTarget && curNs.fromTurn > sl.fromTurn && curNs.toTurn === sl.toTurn) {
                const leftTo = curNs.fromTurn - 1
                steerSlicedFrom = sl
                nextFolded.push({
                  ...sl,
                  toTurn: leftTo,
                  turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}`,
                  isCoarseChapter: (leftTo - sl.fromTurn) >= 3,
                  ...scaleSliceTokens(sl, sl.fromTurn, leftTo),
                })
                continue
              }
              const nsTs = Number(curNs.updatedAt) || 0
              const slTs = Number(sl.updatedAt) || 0
              if (nsTs > slTs) {
                const mergedTopics = [
                  ...new Set([
                    ...(Array.isArray(sl.topics) ? sl.topics : []),
                    ...(Array.isArray(curNs.topics) ? curNs.topics : []),
                  ]),
                ].slice(0, 3)
                const coarseDraft = {
                  ...curNs,
                  fromTurn: sl.fromTurn,
                  toTurn: sl.toTurn,
                  turns: sl.turns,
                  origin: sl.origin || curNs.origin || 'main',
                  isCoarseChapter: true,
                  recallableTokens: sl.recallableTokens,
                  approxTokensTag: sl.approxTokensTag,
                  summary: mergeCoarseRevisionSummary(sl.summary, curNs.turns, curNs.summary),
                  topics: mergedTopics,
                  updatedAt: nsTs,
                }
                nextFolded.push(mergeStructuredSpanFields(sl, coarseDraft, { mode: 'coarse-revision', explicitFields }))
              } else {
                nextFolded.push(sl)
              }
              curNs = null
              continue
            }
            if (isSteerOverwriteTarget && !steerSlicedFrom) {
              steerSlicedFrom = sl
            }
            if (curNs.fromTurn > sl.fromTurn) {
              const leftTo = curNs.fromTurn - 1
              nextFolded.push({
                ...stripSliceLifecycle(sl),
                toTurn: leftTo,
                turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}`,
                ...scaleSliceTokens(sl, sl.fromTurn, leftTo),
              })
            }
            if (curNs.toTurn < sl.toTurn) {
              const rightFrom = curNs.toTurn + 1
              nextFolded.push({
                ...stripSliceLifecycle(sl),
                fromTurn: rightFrom,
                turns: rightFrom === sl.toTurn ? `${rightFrom}` : `${rightFrom}..${sl.toTurn}`,
                ...scaleSliceTokens(sl, rightFrom, sl.toTurn),
              })
            }
            continue
          }
          // Case 3 (L3632): partial overlap with coarse chapter
          if (slIsCoarse) {
            if (isSteerOverwriteTarget && curNs.fromTurn > sl.fromTurn && curNs.toTurn > sl.toTurn) {
              const leftTo = curNs.fromTurn - 1
              steerSlicedFrom = sl
              nextFolded.push({
                ...sl,
                toTurn: leftTo,
                turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}`,
                isCoarseChapter: (leftTo - sl.fromTurn) >= 3,
                ...scaleSliceTokens(sl, sl.fromTurn, leftTo),
              })
              continue
            }
            nextFolded.push(sl)
            if (curNs.fromTurn < sl.fromTurn && curNs.toTurn <= sl.toTurn) {
              const newTo = sl.fromTurn - 1
              if (curNs.fromTurn <= newTo) {
                curNs = {
                  ...curNs,
                  toTurn: newTo,
                  turns: curNs.fromTurn === newTo ? `${curNs.fromTurn}` : `${curNs.fromTurn}..${newTo}`,
                  ...scaleSliceTokens(curNs, curNs.fromTurn, newTo),
                }
              } else {
                curNs = null
              }
            } else if (curNs.fromTurn >= sl.fromTurn && curNs.toTurn > sl.toTurn) {
              const newFrom = sl.toTurn + 1
              if (newFrom <= curNs.toTurn) {
                curNs = {
                  ...curNs,
                  fromTurn: newFrom,
                  turns: newFrom === curNs.toTurn ? `${newFrom}` : `${newFrom}..${curNs.toTurn}`,
                  ...scaleSliceTokens(curNs, newFrom, curNs.toTurn),
                }
              } else {
                curNs = null
              }
            }
            continue
          }
          if (isSteerOverwriteTarget && !steerSlicedFrom) {
            steerSlicedFrom = sl
          }
          if (curNs.fromTurn > sl.fromTurn) {
            const leftTo = curNs.fromTurn - 1
            nextFolded.push({
              ...stripSliceLifecycle(sl),
              toTurn: leftTo,
              turns: sl.fromTurn === leftTo ? `${sl.fromTurn}` : `${sl.fromTurn}..${leftTo}`,
              ...scaleSliceTokens(sl, sl.fromTurn, leftTo),
            })
          }
          if (curNs.toTurn < sl.toTurn) {
            const rightFrom = curNs.toTurn + 1
            nextFolded.push({
              ...stripSliceLifecycle(sl),
              fromTurn: rightFrom,
              turns: rightFrom === sl.toTurn ? `${rightFrom}` : `${rightFrom}..${sl.toTurn}`,
              ...scaleSliceTokens(sl, rightFrom, sl.toTurn),
            })
          }
        }
        if (curNs && curNs.fromTurn <= curNs.toTurn) {
          if (coveredSls.length > 0) {
            const combinedOlder = combineCoveredOlderSpans(coveredSls)
            curNs = mergeStructuredSpanFields(combinedOlder, curNs, { mode: 'full-cover', explicitFields })
          } else if (steerSlicedFrom) {
            if (!explicitFields.hasThread && steerSlicedFrom.thread) curNs.thread = steerSlicedFrom.thread
            if (!explicitFields.hasCluster && steerSlicedFrom.cluster) curNs.cluster = steerSlicedFrom.cluster
          }
          nextFolded.push(curNs)
        }
        folded = nextFolded.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
      }
      return folded.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
    }

    const normalizedSpans = []
    let nowTs = Math.max(callStartMs, maxPriorTs + 1)
    let runningMaxIndexedTurn = Math.max(maxPriorToTurn, maxIndexedHandoffBlockTurn, confirmedArchiveCompactedMaxTurn)
    let autoAlignedNotice = ''
    let steerRewoundNotice = ''

    // Stage 38.2 §1.4.3: Symmetric Pre-Loop Frontier Steer Detection
    const healedPriorSpans = foldSpanList(chronPrior)
    const steerMsByTurn = hasArchiveEvents ? collectEligibleTurnSteerMs(ownSessionForCompact.events) : new Map()
    let steerRewindFrom = 0
    let steerRewindMaxTs = 0
    let steerRewindTargetKey = ''
    let steerRewindSourceTurns = ''
    const steeredTurnsInFrontier = []
    const frontierSpan = healedPriorSpans.at(-1)
    if (
      frontierSpan
      && frontierSpan.toTurn === runningMaxIndexedTurn
      && frontierSpan.toTurn > steerProtectedFloor
    ) {
      const spanUpdatedAt = Number(frontierSpan.updatedAt) || 0
      if (spanUpdatedAt > 0 && steerMsByTurn.size > 0) {
        const checkFrom = Math.max(frontierSpan.fromTurn, steerProtectedFloor + 1)
        let maxSteerMs = 0
        for (let t = checkFrom; t <= frontierSpan.toTurn; t++) {
          const sMs = steerMsByTurn.get(t) || 0
          if (sMs > spanUpdatedAt) {
            steeredTurnsInFrontier.push(t)
            if (sMs > maxSteerMs) maxSteerMs = sMs
          }
        }
        if (maxSteerMs > 0) {
          steerRewindFrom = checkFrom
          steerRewindMaxTs = maxSteerMs
          steerRewindTargetKey = `${frontierSpan.fromTurn}..${frontierSpan.toTurn}`
          steerRewindSourceTurns = frontierSpan.turns
        }
      }
    }

    for (let idx = 0; idx < rawSpans.length; idx++) {
      const item = rawSpans[idx]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}] must be an object.`)
        return
      }
      const explicitFields = {
        hasThread: false,
        hasCluster: false,
        hasLifecycle: false,
        hasKeywords: false,
        hasLinks: false,
        hasCompanion: false,
        explicitClearCompanion: false,
        pinned: false,
        explicitUnpin: false,
      }
      let cleanCompanion = ''
      if (item.companion !== undefined) {
        if (typeof item.companion !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].companion must be a string.`)
          return
        }
        const sanComp = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(item.companion))
          .replace(/\s*\r?\n\s*/g, ' ')
          .replace(/^【陪伴(?:\/互动|互动)?】[：:\s]*/, '')
          .replace(/\s{2,}/g, ' ')
          .trim()
        if (!sanComp) {
          explicitFields.explicitClearCompanion = true
        } else {
          cleanCompanion = clipUtf8SafeLocal(sanComp, 1600)
          explicitFields.hasCompanion = true
        }
      }
      let cleanKeywords = []
      if (item.keywords !== undefined) {
        if (!Array.isArray(item.keywords) || item.keywords.length === 0 || item.keywords.length > 8) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].keywords must be a non-empty array of 1..8 strings.`)
          return
        }
        const kwIdxByKey = new Map()
        for (const rawKw of item.keywords) {
          if (typeof rawKw !== 'string' || !rawKw.trim()) {
            emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].keywords elements must be non-empty strings.`)
            return
          }
          const rawCleanedKw = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawKw))
            .replace(/^([✅❌📌])[\uFE0E\uFE0F]+/u, '$1')
            .replace(/\s*\r?\n\s*/g, ' ')
            .replace(/\s{2,}/g, ' ')
            .trim()
          const countChar = (str, ch) => {
            let n = 0
            for (let ci = 0; ci < str.length; ci += 1) {
              if (str[ci] === ch) n += 1
            }
            return n
          }
          let sanKw = clipUtf8SafeLocal(rawCleanedKw, 96)
          if (sanKw !== rawCleanedKw) {
            if (countChar(sanKw, '（') > countChar(sanKw, '）') && rawCleanedKw.includes('）')) {
              const reclipped = clipUtf8SafeLocal(rawCleanedKw, 93)
              sanKw = countChar(reclipped, '（') > countChar(reclipped, '）') ? `${reclipped}）` : reclipped
            } else if (countChar(sanKw, '(') > countChar(sanKw, ')') && rawCleanedKw.includes(')')) {
              const reclipped = clipUtf8SafeLocal(rawCleanedKw, 95)
              sanKw = countChar(reclipped, '(') > countChar(reclipped, ')') ? `${reclipped})` : reclipped
            }
          }
          if (!sanKw) continue
          const parsedKw = parseKwFn(sanKw)
          const ck = parsedKw.canonicalKey || sanKw.toLowerCase()
          const prevIdx = kwIdxByKey.get(ck)
          if (prevIdx === undefined) {
            kwIdxByKey.set(ck, cleanKeywords.length)
            cleanKeywords.push(sanKw)
          } else {
            const prevParsed = parseKwFn(cleanKeywords[prevIdx])
            if (!prevParsed.polarity || parsedKw.polarity) {
              cleanKeywords[prevIdx] = sanKw
            }
          }
        }
        cleanKeywords = cleanKeywords.slice(0, 8)
        if (cleanKeywords.length === 0) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].keywords normalized to empty.`)
          return
        }
        explicitFields.hasKeywords = true
      }
      let cleanCluster = ''
      if (item.cluster !== undefined) {
        if (typeof item.cluster !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].cluster must be a string.`)
          return
        }
        cleanCluster = normSlugFn(rt.sanitizeSensitiveSummaryText(item.cluster), 48)
        if (cleanCluster) explicitFields.hasCluster = true
      }
      let cleanLinks = []
      if (item.links !== undefined) {
        if (!Array.isArray(item.links) || item.links.length === 0 || item.links.length > 4) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].links must be a non-empty array of 1..4 strings.`)
          return
        }
        const seenLink = new Set()
        for (const rawLnk of item.links) {
          if (typeof rawLnk !== 'string') {
            emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].links elements must be strings.`)
            return
          }
          const normLnk = normSlugFn(rt.sanitizeSensitiveSummaryText(rawLnk), 48)
          if (!normLnk || normLnk === cleanCluster || seenLink.has(normLnk)) continue
          seenLink.add(normLnk)
          cleanLinks.push(normLnk)
        }
        cleanLinks = cleanLinks.slice(0, 4)
        if (cleanLinks.length > 0) explicitFields.hasLinks = true
      }
      let cleanThread = ''
      if (item.thread !== undefined) {
        if (typeof item.thread !== 'string') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].thread must be a string.`)
          return
        }
        cleanThread = normSlugFn(rt.sanitizeSensitiveSummaryText(item.thread), 48)
        if (cleanThread) explicitFields.hasThread = true
      }
      let cleanLifecycle = ''
      if (item.lifecycle !== undefined) {
        if (typeof item.lifecycle !== 'string' || !VALID_SPAN_LIFECYCLES.has(item.lifecycle)) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].lifecycle must be one of "active", "done", "parked", "dropped".`)
          return
        }
        cleanLifecycle = item.lifecycle
        explicitFields.hasLifecycle = true
      }
      if (item.pinned !== undefined) {
        if (typeof item.pinned !== 'boolean') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `spans[${idx}].pinned must be a boolean.`)
          return
        }
        if (item.pinned === true) explicitFields.pinned = true
        else explicitFields.explicitUnpin = true
      }
      const rawTurnsStr = typeof item.turns === 'string' ? item.turns.trim().toLowerCase() : ''
      const isAutoTurns = (rawTurnsStr === 'auto' || rawTurnsStr === 'latest' || (!rawTurnsStr && item.from_turn === undefined && item.to_turn === undefined && item.fromTurn === undefined && item.toTurn === undefined))
      let pair = isAutoTurns ? null : parseSpanTurnsPair(item)
      if (!pair && isAutoTurns && effectiveCurrentTurn >= 1) {
        if (idx === 0 && steerRewindFrom > 0 && effectiveCurrentTurn > steerProtectedFloor) {
          const autoFrom = Math.min(steerRewindFrom, effectiveCurrentTurn)
          const autoTo = Math.max(autoFrom, effectiveCurrentTurn)
          pair = { fromTurn: autoFrom, toTurn: autoTo, turns: autoFrom === autoTo ? `${autoFrom}` : `${autoFrom}..${autoTo}` }
          nowTs = Math.max(nowTs, steerRewindMaxTs)
          steerRewoundNotice = ` | [Steer-Rewind: overwrote stale turns:${steerRewindSourceTurns} -> bound turns:${pair.turns}]`
        } else {
          const effectiveFloor = Math.max(runningMaxIndexedTurn, sealedFloor)
          if (sealedFloor > 0 && effectiveCurrentTurn <= effectiveFloor) {
            emitCompactError(id, 'COMPACT_E_NO_UNSEALED_TURNS', `All turns up to ${effectiveCurrentTurn} are already sealed/indexed (sealedFloor=${sealedFloor}); no unsealed turns available for turns:"auto".`)
            return
          }
          const autoFrom = Math.min(effectiveCurrentTurn, Math.max(1, effectiveFloor + 1))
          const autoTo = Math.max(autoFrom, effectiveCurrentTurn)
          pair = { fromTurn: autoFrom, toTurn: autoTo, turns: autoFrom === autoTo ? `${autoFrom}` : `${autoFrom}..${autoTo}` }
        }
      }
      if (!pair) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'Each span must specify valid turns (e.g. "108..110" or "auto") or from_turn/to_turn >= 1.')
        return
      }
      if (!isAutoTurns && item.allow_overwrite !== true && sealedFloor > 0 && pair.toTurn <= sealedFloor) {
        emitCompactError(id, 'COMPACT_E_NO_UNSEALED_TURNS', `Requested span turns:${pair.turns} falls at or below sealedOverflowMaxTurn=${sealedFloor} (set allow_overwrite:true only when intentionally revising an older sealed chapter).`)
        return
      }
      if (!isAutoTurns && item.allow_overwrite !== true && sealedFloor > 0 && pair.fromTurn <= sealedFloor && pair.toTurn > sealedFloor) {
        const clampedFrom = sealedFloor + 1
        pair = {
          fromTurn: clampedFrom,
          toTurn: pair.toTurn,
          turns: clampedFrom === pair.toTurn ? `${clampedFrom}` : `${clampedFrom}..${pair.toTurn}`,
        }
      }
      const rawSummary = typeof item.summary === 'string' ? item.summary.trim() : ''
      if (!rawSummary) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `Span turns:${pair.turns} is missing non-empty summary.`)
        return
      }
      const cleanSummary = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawSummary))
        .replace(/^(?:\[(?:Compact|Epoch\s+L\d+)[^\]]*\]\s*)+/i, '')
        .replace(/\s*\[recall:\s*[^\]]+\]\s*$/gi, '')
        .replace(/\s*\r?\n\s*/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()

      // v3.8.3 [P1-4](1) & Stage 38 §5.5.2: C1–C5 trailing-frontier off-by-one auto-alignment using unified `isConfirmedIndexedHandoffBlock`
      const priorMainTextsAtTarget = [
        ...rawPriorSpans.filter((s) => s.fromTurn <= pair.toTurn && s.toTurn >= pair.fromTurn).map((s) => String(s.summary || '')),
        ...((Array.isArray(existingHandoff?.summaryBlocks) ? existingHandoff.summaryBlocks : [])
          .filter((b) => isConfirmedIndexedHandoffBlock(b) && parseTurnsIntervals(b?.turns).some(([lo, hi]) => lo <= pair.toTurn && hi >= pair.fromTurn))
          .map((b) => String(b?.text || ''))),
      ].join('\n')
      const isCoveredByPriorMain = (t) => rawPriorSpans.some((s) => s.fromTurn <= t && s.toTurn >= t)
        || (Array.isArray(existingHandoff?.summaryBlocks) && existingHandoff.summaryBlocks.some((b) => (
          isConfirmedIndexedHandoffBlock(b) && parseTurnsIntervals(b?.turns).some(([lo, hi]) => lo <= t && hi >= t)
        )))
      const hasPendingOrAutoTarget = Array.isArray(existingHandoff?.summaryBlocks) && existingHandoff.summaryBlocks.some((b) => (
        !isConfirmedIndexedHandoffBlock(b) && parseTurnsIntervals(b?.turns).some(([lo, hi]) => lo <= pair.toTurn && hi >= pair.fromTurn)
      ))
      let allReqTurnsAlreadyMain = true
      for (let t = pair.fromTurn; t <= pair.toTurn; t++) {
        if (!isCoveredByPriorMain(t)) { allReqTurnsAlreadyMain = false; break }
      }
      const explicitlyNamesTargetTurn = new RegExp(`(?:\\bTurn\\s*#?|\\bT|第\\s*)${pair.toTurn}(?!\\d)`, 'i').test(cleanSummary)
      const isNovelSummary = Boolean(cleanSummary) && !priorMainTextsAtTarget.includes(cleanSummary) && !explicitlyNamesTargetTurn

      if (
        rawSpans.length === 1
        && !isAutoTurns
        && item.allow_overwrite !== true
        && !explicitFields.pinned
        && !explicitFields.explicitUnpin
        && !explicitFields.explicitClearCompanion
        && !explicitFields.hasLifecycle
        && !/\[修订\s*T/i.test(rawSummary)
        && (pair.toTurn - pair.fromTurn) <= 1
        && pair.toTurn === runningMaxIndexedTurn
        && allReqTurnsAlreadyMain
        && !hasPendingOrAutoTarget
        && effectiveCurrentTurn > Math.max(runningMaxIndexedTurn, sealedFloor)
        && (effectiveCurrentTurn - Math.max(runningMaxIndexedTurn, sealedFloor)) <= 2
        && isNovelSummary
      ) {
        const origTurns = pair.turns
        const alignedFrom = Math.max(runningMaxIndexedTurn, sealedFloor) + 1
        const alignedTo = effectiveCurrentTurn
        pair = {
          fromTurn: alignedFrom,
          toTurn: alignedTo,
          turns: alignedFrom === alignedTo ? `${alignedFrom}` : `${alignedFrom}..${alignedTo}`,
        }
        autoAlignedNotice = ` | [Auto-Aligned Off-By-One: requested turns:${origTurns} was already origin:main -> bound to unindexed turns:${pair.turns}; prefer turns:"auto"]`
      }

      if (
        !isAutoTurns
        && steerRewindMaxTs > 0
        && frontierSpan
        && (item.allow_overwrite === true || (pair.fromTurn <= frontierSpan.toTurn && pair.toTurn >= frontierSpan.fromTurn))
        && steeredTurnsInFrontier.some((t) => t >= pair.fromTurn && t <= pair.toTurn)
      ) {
        nowTs = Math.max(nowTs, steerRewindMaxTs)
      }

      runningMaxIndexedTurn = Math.max(runningMaxIndexedTurn, pair.toTurn)
      const cleanTopics = (Array.isArray(item.topics) ? item.topics : [])
        .map((t) => String(t || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''))
        .filter((t) => t && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t))
        .slice(0, 3)
      // Stage 38 (§5.5.3 P1-B): Unclosed tail-turn floor (~30 tok) strictly restricted to
      // `hasArchiveEvents && !closedTurnSet.has(t) && (t === currentOpenTurn || t > maxClosedArchiveTurn)`.
      let recallableTokens = 0
      for (let t = pair.fromTurn; t <= pair.toTurn; t++) {
        const tTok = turnTokMap.get(t) || 0
        if (tTok > 0) {
          recallableTokens += tTok
        } else if (hasArchiveEvents && !closedTurnSet.has(t) && (t === currentOpenTurn || t > maxClosedArchiveTurn)) {
          recallableTokens += 30
        }
      }
      if (recallableTokens <= 0 && !hasArchiveEvents) {
        recallableTokens = Math.max(120, estimateTextTok(cleanSummary) * 4)
      } else if (recallableTokens <= 0) {
        recallableTokens = Math.max(30, estimateTextTok(cleanSummary))
      }
      const approxTokensTag = formatTokTag(recallableTokens)
      normalizedSpans.push({
        fromTurn: pair.fromTurn,
        toTurn: pair.toTurn,
        turns: pair.turns,
        topics: cleanTopics,
        summary: cleanSummary,
        origin: 'main',
        isCoarseChapter: Boolean(item.isCoarseChapter || (pair.toTurn - pair.fromTurn >= 3)),
        recallableTokens,
        approxTokensTag,
        updatedAt: nowTs + idx,
        ...(cleanCompanion ? { companion: cleanCompanion } : {}),
        ...(cleanKeywords.length > 0 ? { keywords: cleanKeywords } : {}),
        ...(cleanCluster ? { cluster: cleanCluster } : {}),
        ...(cleanLinks.length > 0 ? { links: cleanLinks } : {}),
        ...(cleanThread ? { thread: cleanThread } : {}),
        ...(cleanLifecycle ? { lifecycle: cleanLifecycle } : {}),
        ...(explicitFields.pinned ? { pinned: true } : {}),
        ...(explicitFields.explicitUnpin ? { _explicitUnpin: true } : {}),
        ...(explicitFields.explicitClearCompanion ? { _explicitClearCompanion: true } : {}),
        _explicitFields: explicitFields,
      })
    }

    const foldedSpans = foldSpanList([...healedPriorSpans, ...normalizedSpans], {
      steerOverwriteKey: steerRewindTargetKey,
    })
    const mergedSpans = foldedSpans.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))

    // Collect explicit unpin keys before stripping transient internal markers
    const explicitUnpinKeys = new Set()
    for (const sp of mergedSpans) {
      if (sp._explicitUnpin === true) explicitUnpinKeys.add(`${sp.fromTurn}..${sp.toTurn}`)
      delete sp._explicitFields
      delete sp._explicitUnpin
      delete sp._explicitClearCompanion
    }
    for (const ns of normalizedSpans) {
      if (ns._explicitUnpin === true) explicitUnpinKeys.add(`${ns.fromTurn}..${ns.toTurn}`)
      delete ns._explicitFields
      delete ns._explicitUnpin
      delete ns._explicitClearCompanion
    }

    // Stage 2 §1.3: Execute lightweight `resolve_threads` using authoritative `computeThreadLifecycleStates`
    const resolvedSpanKeys = new Set()
    const unmatchedResolveEntries = []
    if (validatedResolveEntries.length > 0) {
      const isResolvableState = (eff, targetLifecycle) => (
        eff === 'active' || (eff === 'parked' && targetLifecycle !== 'parked')
      )
      const applyResolveToSpan = (sp, targetLifecycle, note) => {
        sp.lifecycle = targetLifecycle
        sp.resolvedAt = Math.max(nowTs, (Number(sp.resolvedAt) || 0) + 1)
        if (note) sp.resolvedNote = note
        // Strictly preserve `sp.summary` and `sp.updatedAt` untouched (protects Era Guard 4)
        resolvedSpanKeys.add(`${sp.fromTurn}..${sp.toTurn}`)
      }
      for (const entry of validatedResolveEntries) {
        const states = computeThreadStatesFn(mergedSpans)
        let entryMatched = false
        if (entry.thread && !entry.turns) {
          const tEntry = states.byThread.get(entry.thread)
          if (tEntry && tEntry.latestState && isResolvableState(tEntry.latestState.effectiveLifecycle, entry.lifecycle)) {
            applyResolveToSpan(tEntry.latestSpan, entry.lifecycle, entry.note)
            for (const sibling of tEntry.spans) {
              if (sibling !== tEntry.latestSpan && String(sibling.lifecycle || '').trim().toLowerCase() === 'active') {
                applyResolveToSpan(sibling, entry.lifecycle, entry.note)
              }
            }
            entryMatched = true
          }
        } else if (entry.turns) {
          const cands = mergedSpans.filter((sp) => !entry.thread || normSlugFn(sp.thread, 48) === entry.thread)
          let hitSp = cands.find((sp) => sp.fromTurn === entry.turns.fromTurn && sp.toTurn === entry.turns.toTurn) || null
          if (!hitSp && entry.turns.fromTurn === entry.turns.toTurn) {
            const containing = cands.filter((sp) => sp.fromTurn <= entry.turns.fromTurn && sp.toTurn >= entry.turns.toTurn)
            if (containing.length === 1) hitSp = containing[0]
          }
          if (hitSp) {
            const st = states.bySpan.get(hitSp)
            if (st && !st.supersededByThread && isResolvableState(st.effectiveLifecycle, entry.lifecycle)) {
              applyResolveToSpan(hitSp, entry.lifecycle, entry.note)
              if (st.threadKey && st.isLatestInThread) {
                const tEntry = states.byThread.get(st.threadKey)
                for (const sibling of tEntry?.spans || []) {
                  if (sibling !== hitSp && String(sibling.lifecycle || '').trim().toLowerCase() === 'active') {
                    applyResolveToSpan(sibling, entry.lifecycle, entry.note)
                  }
                }
              }
              entryMatched = true
            }
          }
        }
        if (!entryMatched) {
          unmatchedResolveEntries.push(entry.label)
        }
      }
    }

    const mergedCoarseChapters = mergedSpans.filter((s) => s.isCoarseChapter || (s.toTurn - s.fromTurn >= 3))

    const formatCompactTurnNums = (nums) => {
      const sorted = [...new Set(nums.filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b)
      if (!sorted.length) return ''
      const ranges = []
      let s = sorted[0]
      let e = sorted[0]
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i] === e + 1) e = sorted[i]
        else { ranges.push(s === e ? `${s}` : `${s}..${e}`); s = e = sorted[i] }
      }
      ranges.push(s === e ? `${s}` : `${s}..${e}`)
      return ranges.join(',')
    }

    const eraSummaryMaxBytes = Number(rt.ERA_SUMMARY_MAX_UTF8_BYTES) || 3600
    const clipDualTrackEra = (prose, maxB = eraSummaryMaxBytes) => {
      const s = String(prose ?? '').trim()
      if (Buffer.byteLength(s, 'utf8') <= maxB) return s
      const hasSmartFinder = typeof rt?.lexiconIndexMod?.findRealCompanionMarkerSpans === 'function'
      const compIdx = hasSmartFinder
        ? (rt.lexiconIndexMod.findRealCompanionMarkerSpans(s)[0]?.start ?? -1)
        : s.search(/【陪伴(?:\/互动|互动)?】/)
      if (compIdx > 0 && maxB >= 84) {
        const engRaw = s.slice(0, compIdx).replace(/[；;|\s]+$/, '').trim()
        const compRaw = s.slice(compIdx).trim()
        if (engRaw && compRaw) {
          const usableB = maxB - 3
          const engB = Math.min(usableB - 30, Math.max(48, Math.floor(usableB * 0.65)))
          let engClip = clipUtf8SafeLocal(engRaw, engB)
          const compClip = clipUtf8SafeLocal(compRaw, Math.max(0, usableB - Buffer.byteLength(engClip, 'utf8')))
          if (engClip !== engRaw) {
            const remEngB = Math.max(0, usableB - Buffer.byteLength(compClip, 'utf8'))
            if (remEngB > Buffer.byteLength(engClip, 'utf8')) {
              engClip = clipUtf8SafeLocal(engRaw, remEngB)
            }
          }
          const combined = `${engClip} | ${compClip}`
          if (Buffer.byteLength(combined, 'utf8') <= maxB) return combined
        }
      }
      return clipUtf8SafeLocal(s, maxB)
    }

    const normalizedEraSpans = []
    let eraClippedAny = false
    if (rawEraSpans.length > 0) {
      if (rawEraSpans.length > 4) {
        emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'era_spans accepts at most 4 items per call.')
        return
      }
      const mergedCoveredTurnSet = new Set()
      for (const ms of mergedSpans) {
        for (let t = ms.fromTurn; t <= ms.toTurn; t++) mergedCoveredTurnSet.add(t)
      }
      const effectiveMainTurnSet = new Set(mergedCoveredTurnSet)
      const handoffBlocksList = Array.isArray(existingHandoff?.summaryBlocks) ? existingHandoff.summaryBlocks : []
      for (const b of handoffBlocksList) {
        if (!b || typeof b !== 'object') continue
        if (!isConfirmedIndexedHandoffBlock(b)) continue
        for (const [lo, hi] of parseTurnsIntervals(b.turns)) {
          for (let t = lo; t <= hi; t++) effectiveMainTurnSet.add(t)
        }
      }

      // Candidate C v1.3.1 (§1.3): Build complete snapshot `dualCutoffItems` (all `mergedSpans` + all non-L1 `handoffBlocksList` with >=1 uncovered turn, incl. all pending/auto)
      const dualCutoffItems = [...mergedSpans]
      for (const b of handoffBlocksList) {
        if (!b || typeof b !== 'object' || isL1Block(b)) continue
        const bIvs = extractBlockTurnsIntervals(b)
        if (bIvs.length === 0) continue
        let hasUncoveredTurn = false
        for (const [lo, hi] of bIvs) {
          for (let t = lo; t <= hi; t++) {
            if (!mergedCoveredTurnSet.has(t)) {
              hasUncoveredTurn = true
              break
            }
          }
          if (hasUncoveredTurn) break
        }
        if (hasUncoveredTurn) dualCutoffItems.push(b)
      }
      const protectedCutoff = rt.computeDualProtectedCutoffTurn({
        currentTurn: effectiveCurrentTurn,
        items: dualCutoffItems,
      })
      const minEraTurns = Number(rt.ERA_MIN_GRANULARITY_TURNS) || 10
      const minEraSpans = Number(rt.ERA_MIN_GRANULARITY_SPANS) || 3

      // Stage 1 (§A1.1 & §A1.2): Expand non-L1 physical blocks 1-to-N via `expandPhysicalBlocksByMainSpans`
      // AND symmetrically unpack `isL1` blocks into their underlying `mergedSpans` intervals (parity with render-side `unpackPrebakedL1ToVirtualBlocks`),
      // then validate every incoming Era through the shared `validateEraBlockAlignment`.
      const expandedForEraValidation = typeof rt.handoffBuilderMod?.expandPhysicalBlocksByMainSpans === 'function'
        ? rt.handoffBuilderMod.expandPhysicalBlocksByMainSpans(handoffBlocksList, mergedSpans, turnTokMap)
        : handoffBlocksList
      const eraAlignmentUnits = []
      const seenL1SpanKeys = new Set()
      for (const b of expandedForEraValidation) {
        if (!b || typeof b !== 'object') continue
        if (isL1Block(b)) {
          const l1Ivs = extractBlockTurnsIntervals(b)
          const l1MatchedSpans = l1Ivs.length > 0
            ? mergedSpans.filter((ms) => l1Ivs.some(([lo, hi]) => ms.fromTurn <= hi && ms.toTurn >= lo))
            : []
          if (l1MatchedSpans.length > 0) {
            for (const ms of l1MatchedSpans) {
              const sk = `${ms.fromTurn}..${ms.toTurn}`
              if (seenL1SpanKeys.has(sk)) continue
              seenL1SpanKeys.add(sk)
              eraAlignmentUnits.push({
                intervals: [[ms.fromTurn, ms.toTurn]],
                turnsLabel: ms.turns,
                isConfirmedMain: true,
                originLabel: 'main',
              })
            }
            const l1HasUncoveredTurns = l1Ivs.some(([lo, hi]) => {
              for (let t = lo; t <= hi; t += 1) {
                if (!mergedCoveredTurnSet.has(t)) return true
              }
              return false
            })
            if (l1HasUncoveredTurns) {
              eraAlignmentUnits.push({
                intervals: l1Ivs,
                turnsLabel: b.turns || '',
                isConfirmedMain: false,
                originLabel: resolveHandoffBlockOrigin(b) || 'partial-l1',
              })
            }
          } else if (l1Ivs.length > 0) {
            eraAlignmentUnits.push({
              intervals: l1Ivs,
              turnsLabel: b.turns || '',
              isConfirmedMain: isConfirmedIndexedHandoffBlock(b),
              originLabel: resolveHandoffBlockOrigin(b) || 'non-main',
            })
          }
          continue
        }
        const bIvs = extractBlockTurnsIntervals(b)
        if (bIvs.length === 0) continue
        eraAlignmentUnits.push({
          intervals: bIvs,
          turnsLabel: b.turns || '',
          isConfirmedMain: isConfirmedIndexedHandoffBlock(b),
          originLabel: resolveHandoffBlockOrigin(b) || 'non-main',
        })
      }
      const eraAlignmentIntervalsList = eraAlignmentUnits.map((u) => u.intervals)
      const sharedValidateEraAlign = typeof rt.handoffBuilderMod?.validateEraBlockAlignment === 'function'
        ? rt.handoffBuilderMod.validateEraBlockAlignment
        : null

      for (let eraIdx = 0; eraIdx < rawEraSpans.length; eraIdx++) {
        const item = rawEraSpans[eraIdx]
        if (!item || typeof item !== 'object') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'Each era_spans entry must be an object.')
          return
        }
        if (item.kind !== undefined && (typeof item.kind !== 'string' || !VALID_ERA_KINDS.has(item.kind))) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `era_spans[${eraIdx}].kind must be "companion" or "engineering".`)
          return
        }
        const rawTurnsStr = typeof item.turns === 'string' ? item.turns.trim().toLowerCase() : ''
        if (rawTurnsStr === 'auto' || rawTurnsStr === 'latest') {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'era_spans forbids turns:"auto" / "latest"; specify explicit from_turn and to_turn.')
          return
        }
        let fromT = Number(item.from_turn ?? item.fromTurn)
        let toT = Number(item.to_turn ?? item.toTurn)
        if (rawTurnsStr) {
          const cleanT = rawTurnsStr.replace(/^turns?:/i, '').trim()
          const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(cleanT)
          if (!rangeM) {
            emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `era_spans turns="${item.turns}" must be an explicit closed range like "1..115".`)
            return
          }
          fromT = Number(rangeM[1])
          toT = Number(rangeM[2])
        }
        if (!Number.isInteger(fromT) || !Number.isInteger(toT) || fromT < 1 || toT <= fromT) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', 'Each era_spans entry must specify integer from_turn >= 1 and to_turn > from_turn.')
          return
        }
        const rawSummary = typeof item.summary === 'string' ? item.summary.trim() : ''
        if (!rawSummary) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `era_spans ${fromT}..${toT} is missing non-empty summary.`)
          return
        }

        // Minimum coverage granularity guard (shared constants with handoff-builder.mjs)
        const overlappingMerged = mergedSpans.filter((ms) => ms.fromTurn <= toT && ms.toTurn >= fromT)
        const coveredSpanCount = overlappingMerged.length
        if ((toT - fromT + 1) < minEraTurns && coveredSpanCount < minEraSpans) {
          emitCompactError(id, 'COMPACT_E_INVALID_ARGS', `era_spans ${fromT}..${toT} is too narrow (requires >= ${minEraTurns} turns or >= ${minEraSpans} existing spans, got ${toT - fromT + 1} turns / ${coveredSpanCount} spans).`)
          return
        }

        // Candidate C v1.3.1 (§1.3): Unified dual protected main window guard (<= 600 turns AND <= 100KB / 75Kc)
        if (protectedCutoff <= 0 || toT > protectedCutoff) {
          emitCompactError(
            id,
            'COMPACT_E_ERA_PROTECTED_WINDOW',
            `era_spans ${fromT}..${toT} falls inside the dual protected main index window (maxTurns=${rt.PROTECTED_MAIN_WINDOW_TURNS}, maxBytes=${rt.PROTECTED_MAIN_WINDOW_MAX_UTF8_BYTES}, maxChars=${rt.PROTECTED_MAIN_WINDOW_MAX_CHARS}, effectiveCurrentTurn=${effectiveCurrentTurn}, protectedCutoff=${protectedCutoff}; to_turn must be <= ${protectedCutoff}).`,
          )
          return
        }

        // Physical block boundary alignment & pending/auto isolation checks (shared `validateEraBlockAlignment` on 1-to-N expanded + L1-unpacked units)
        if (eraAlignmentUnits.length > 0) {
          const alignRes = sharedValidateEraAlign
            ? sharedValidateEraAlign(eraAlignmentIntervalsList, fromT, toT)
            : (() => {
                const intersectingIndices = []
                const straddlingIndices = []
                for (let i = 0; i < eraAlignmentIntervalsList.length; i += 1) {
                  const ivs = eraAlignmentIntervalsList[i]
                  if (!ivs.some(([lo, hi]) => lo <= toT && hi >= fromT)) continue
                  intersectingIndices.push(i)
                  if (!ivs.every(([lo, hi]) => lo >= fromT && hi <= toT)) straddlingIndices.push(i)
                }
                return { ok: intersectingIndices.length >= 1 && straddlingIndices.length === 0, intersectingIndices, straddlingIndices }
              })()
          if (alignRes.straddlingIndices.length > 0) {
            const badUnit = eraAlignmentUnits[alignRes.straddlingIndices[0]]
            const bMin = Math.min(...badUnit.intervals.map((iv) => iv[0]))
            const bMax = Math.max(...badUnit.intervals.map((iv) => iv[1]))
            emitCompactError(id, 'COMPACT_E_ERA_BOUNDARY', `era_spans ${fromT}..${toT} straddles physical block [${bMin}..${bMax}] (turns="${badUnit.turnsLabel}"). Align era boundaries to physical blocks.`)
            return
          }
          for (const idx of alignRes.intersectingIndices) {
            const u = eraAlignmentUnits[idx]
            if (!u.isConfirmedMain) {
              const blockUncovered = []
              for (const [lo, hi] of u.intervals) {
                for (let t = Math.max(fromT, lo); t <= Math.min(toT, hi); t++) {
                  if (!mergedCoveredTurnSet.has(t)) blockUncovered.push(t)
                }
              }
              if (blockUncovered.length > 0) {
                emitCompactError(id, 'COMPACT_E_ERA_UNCOVERED', `era_spans ${fromT}..${toT} covers unindexed ${u.originLabel || 'non-main'} turns (${formatCompactTurnNums(blockUncovered)}). Backfill via spans first or in the same call.`)
                return
              }
            }
          }
          if (alignRes.intersectingIndices.length === 0 && mergedSpans.length > 0 && sharedValidateEraAlign) {
            const msAlign = sharedValidateEraAlign(mergedSpans.map((ms) => [[ms.fromTurn, ms.toTurn]]), fromT, toT)
            if (msAlign.straddlingIndices.length > 0) {
              const badMs = mergedSpans[msAlign.straddlingIndices[0]]
              emitCompactError(id, 'COMPACT_E_ERA_BOUNDARY', `era_spans ${fromT}..${toT} straddles span [${badMs.fromTurn}..${badMs.toTurn}] (turns="${badMs.turns}"). Align era boundaries to span boundaries.`)
              return
            }
          }
        } else if (mergedSpans.length > 0 && sharedValidateEraAlign) {
          const msAlign = sharedValidateEraAlign(mergedSpans.map((ms) => [[ms.fromTurn, ms.toTurn]]), fromT, toT)
          if (msAlign.straddlingIndices.length > 0) {
            const badMs = mergedSpans[msAlign.straddlingIndices[0]]
            emitCompactError(id, 'COMPACT_E_ERA_BOUNDARY', `era_spans ${fromT}..${toT} straddles span [${badMs.fromTurn}..${badMs.toTurn}] (turns="${badMs.turns}"). Align era boundaries to span boundaries.`)
            return
          }
        }

        // Full contiguous origin:main coverage check (zero holes in [fromT, toT])
        const uncoveredInEra = []
        for (let t = fromT; t <= toT; t++) {
          if (!effectiveMainTurnSet.has(t)) uncoveredInEra.push(t)
        }
        if (uncoveredInEra.length > 0) {
          emitCompactError(id, 'COMPACT_E_ERA_UNCOVERED', `era_spans ${fromT}..${toT} has uncovered turns (${formatCompactTurnNums(uncoveredInEra)}) not covered by origin:main spans.`)
          return
        }

        let cleanEraSummary = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawSummary))
          .replace(/^(?:\[(?:Compact|Epoch\s+L\d+|Era)[^\]]*\]\s*)+/i, '')
          .replace(/\s*\[recall:\s*[^\]]+\]\s*$/gi, '')
          .replace(/\s*\r?\n\s*/g, ' ')
          .replace(/\s{2,}/g, ' ')
          .trim()
        if (Buffer.byteLength(cleanEraSummary, 'utf8') > eraSummaryMaxBytes) {
          cleanEraSummary = clipDualTrackEra(cleanEraSummary, eraSummaryMaxBytes)
          eraClippedAny = true
        }
        const cleanEraTopics = (Array.isArray(item.topics) ? item.topics : [])
          .map((t) => String(t || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, ''))
          .filter((t) => t && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(t))
          .slice(0, 3)

        let eraRecallableTokens = 0
        for (let t = fromT; t <= toT; t++) eraRecallableTokens += turnTokMap.get(t) || 0
        if (eraRecallableTokens <= 0) {
          eraRecallableTokens = overlappingMerged.reduce(
            (acc, ms) => acc + (Number(ms.recallableTokens) || parseTokTagVal(ms.approxTokensTag) || 0),
            0,
          )
        }
        if (eraRecallableTokens <= 0) {
          eraRecallableTokens = Math.max(200, estimateTextTok(cleanEraSummary) * 6)
        }
        const eraKind = (item.kind === 'companion' || item.kind === 'engineering')
          ? item.kind
          : (/^【陪伴编年史】/.test(cleanEraSummary) ? 'companion' : '')
        const eraTokTag = formatTokTag(eraRecallableTokens)
        const eraUpdatedAt = nowTs + normalizedSpans.length + eraIdx
        normalizedEraSpans.push({
          id: `era_${fromT}_${toT}`,
          fromTurn: fromT,
          toTurn: toT,
          turns: `${fromT}..${toT}`,
          topics: cleanEraTopics,
          summary: cleanEraSummary,
          ...(eraKind ? { kind: eraKind } : {}),
          coveredSpanCount,
          recallableTokens: eraRecallableTokens,
          approxTokensTag: eraTokTag,
          origin: 'era',
          createdAt: eraUpdatedAt,
          updatedAt: eraUpdatedAt,
        })
      }
    }

    // Sequential conflict & merge resolution for `eraChapters` (catches both cross-call and intra-batch overlaps!)
    const mergeEraChapters = (priorList, incomingList) => {
      let working = priorList.map((e) => ({ ...e }))
      for (const ns of incomingList) {
        const overlapping = working.filter((old) => old.fromTurn <= ns.toTurn && old.toTurn >= ns.fromTurn)
        let preservedCreatedAt = ns.createdAt
        const conflicts = []
        for (const old of overlapping) {
          if (ns.fromTurn === old.fromTurn && ns.toTurn === old.toTurn) {
            preservedCreatedAt = Number(old.createdAt) || ns.createdAt
          } else if (ns.fromTurn <= old.fromTurn && ns.toTurn >= old.toTurn) {
            // Super-Era cleanly supersedes strictly encompassed old Era
          } else {
            conflicts.push(old.turns)
          }
        }
        if (conflicts.length > 0) {
          return { ok: false, error: `era_spans ${ns.turns} conflicts with existing Era chapter(s) [${conflicts.join(', ')}]. Use exact same range to update or a strictly wider range to supersede.` }
        }
        working = working.filter((old) => !(old.fromTurn <= ns.toTurn && old.toTurn >= ns.fromTurn))
        working.push({ ...ns, createdAt: preservedCreatedAt })
      }
      working.sort((a, b) => (a.fromTurn - b.fromTurn) || (a.toTurn - b.toTurn))
      return { ok: true, eraChapters: working }
    }

    const eraMergeRes = mergeEraChapters(priorEraChapters, normalizedEraSpans)
    if (!eraMergeRes.ok) {
      emitCompactError(id, 'COMPACT_E_ERA_OVERLAP', eraMergeRes.error)
      return
    }
    const mergedEraChapters = eraMergeRes.eraChapters

    // Stale-Era Notice when `rawSpans` revises an older span inside an existing unrefreshed Era
    const staleEraNotices = []
    if (normalizedSpans.length > 0 && mergedEraChapters.length > 0) {
      for (const era of mergedEraChapters) {
        const refreshedThisCall = normalizedEraSpans.some((ne) => ne.fromTurn === era.fromTurn && ne.toTurn === era.toTurn)
        if (refreshedThisCall) continue
        const superseded = normalizedSpans.some((ns) => (
          ns.fromTurn <= era.toTurn
          && ns.toTurn >= era.fromTurn
          && (Number(ns.updatedAt) || 0) > (Number(era.updatedAt) || 0)
        ))
        if (superseded) staleEraNotices.push(`era:${era.turns}`)
      }
    }

    const prevCommitNow = Boolean(latestPriorLedger?.commitNow === true)
    const nextCommitNow = typeof args.commit_now === 'boolean'
      ? args.commit_now
      : prevCommitNow
    const isPureNoopResolve = (
      normalizedSpans.length === 0
      && normalizedEraSpans.length === 0
      && resolvedSpanKeys.size === 0
      && calibratedSpanKeys.size === 0
      && explicitUnpinKeys.size === 0
      && nextCommitNow === prevCommitNow
    )
    if (isPureNoopResolve) {
      const unmStr = unmatchedResolveEntries.length > 0 ? ` | unmatched: ${unmatchedResolveEntries.join(', ')}` : ''
      emitToolResult(id, `[Compact-Ledger OK] Resolved 0 span(s) (idempotent no-op)${unmStr}.`, false)
      return
    }

    const ledgerUpdatedAt = Math.max(nowTs + normalizedSpans.length + normalizedEraSpans.length + resolvedSpanKeys.size, maxPriorTs + 1)
    const nextLedger = {
      version: 1,
      conversationId: effectiveRootConvId,
      ...(resolvedDshSid ? { dshSessionId: resolvedDshSid } : {}),
      commitNow: nextCommitNow,
      updatedAt: ledgerUpdatedAt,
      spans: mergedSpans,
      coarseChapters: mergedCoarseChapters,
      eraChapters: mergedEraChapters,
    }

    // Stage 38 (§5.3 & §5.5.3 P1-B) + Dual-Track Stage 1/2:
    // Compute in-place `nextHandoff` in memory FIRST, then commit all mirrors + handoff in ONE atomic rollback transaction (§1.4).
    const HANDOFF_OPTIONAL_FIELDS = ['pinned', 'companion', 'keywords', 'lifecycle', 'thread', 'cluster', 'links', 'kind', 'resolvedAt', 'resolvedNote']
    let inPlaceUpgraded = 0
    let handoffDirty = false
    let nextHandoff = null
    if ((normalizedSpans.length > 0 || calibratedSpanKeys.size > 0 || resolvedSpanKeys.size > 0 || explicitUnpinKeys.size > 0) && existingHandoff && Array.isArray(existingHandoff.summaryBlocks)) {
      const usedCoarseSpanKeys = new Set()
      const replacedParentTagSet = new Set()
      const recallTagReSrc = (typeof rt.handoffBuilderMod?.RECALL_TAG_RE_SOURCE === 'string' && rt.handoffBuilderMod.RECALL_TAG_RE_SOURCE)
        ? rt.handoffBuilderMod.RECALL_TAG_RE_SOURCE
        : '\\[recall:\\s*(?:@span:S\\d+-\\d+(?:\\+S\\d+-\\d+)*(?:\\s+turns:[0-9,.\\-]+)?(?:\\s+@span:S\\d+-\\d+(?:\\+S\\d+-\\d+)*)*|@turn:[0-9,.\\-]+|@call:[A-Za-z0-9_.-]+)\\]'
      const extractBlockRecallTagsFresh = (blk) => [
        ...new Set([
          ...(Array.isArray(blk?.recallTags) ? blk.recallTags : []),
          ...(typeof blk?.recallTag === 'string' && blk.recallTag.trim() ? [blk.recallTag] : []),
          ...(String(blk?.text || '').match(new RegExp(recallTagReSrc, 'gi')) || []),
        ].map((t) => String(t || '').trim()).filter(Boolean)),
      ]
      const updatedBlocks = existingHandoff.summaryBlocks.flatMap((b) => {
        if (!b || typeof b !== 'object' || isL1Block(b)) return [b]
        const bIvs = parseTurnsIntervals(b.turns)
        if (bIvs.length === 0) return [b]
        const bMin = Math.min(...bIvs.map((iv) => iv[0]))
        const bMax = Math.max(...bIvs.map((iv) => iv[1]))
        const touchedByNewCall = normalizedSpans.some(
          (ns) => bIvs.some(([lo, hi]) => ns.fromTurn <= hi && ns.toTurn >= lo),
        )
        const matchSpans = mergedSpans.filter(
          (ms) => bIvs.some(([lo, hi]) => ms.fromTurn <= hi && ms.toTurn >= lo),
        )
        const touchedByCalibration = calibratedSpanKeys.size > 0
          && matchSpans.some((ms) => calibratedSpanKeys.has(`${ms.fromTurn}..${ms.toTurn}`))
        const touchedByResolveOrUnpin = (resolvedSpanKeys.size > 0 || explicitUnpinKeys.size > 0)
          && matchSpans.some((ms) => {
            const k = `${ms.fromTurn}..${ms.toTurn}`
            return resolvedSpanKeys.has(k) || explicitUnpinKeys.has(k)
          })
        if ((!touchedByNewCall && !touchedByCalibration && !touchedByResolveOrUnpin) || matchSpans.length === 0) {
          for (const ms of matchSpans) {
            usedCoarseSpanKeys.add(`${ms.fromTurn}..${ms.toTurn}`)
          }
          return [b]
        }
        const blockTurns = []
        for (const [lo, hi] of bIvs) {
          for (let t = lo; t <= hi; t++) blockTurns.push(t)
        }
        const sortedUniqueBlockTurns = [...new Set(blockTurns)].sort((a, c) => a - c)
        const parentOrigin = resolveHandoffBlockOrigin(b)
        if (
          typeof rt.handoffBuilderMod?.canSplitPhysicalBlockByMainSpans === 'function'
          && typeof rt.handoffBuilderMod?.expandPhysicalBlocksByMainSpans === 'function'
          && rt.handoffBuilderMod.canSplitPhysicalBlockByMainSpans(
            sortedUniqueBlockTurns,
            { isL1: false, level: b.level, turns: b.turns, origin: parentOrigin },
            mergedSpans,
          )
        ) {
          const splitChildren = rt.handoffBuilderMod.expandPhysicalBlocksByMainSpans([b], mergedSpans, turnTokMap)
          if (Array.isArray(splitChildren) && splitChildren.length > 1) {
            for (const ms of matchSpans) {
              usedCoarseSpanKeys.add(`${ms.fromTurn}..${ms.toTurn}`)
            }
            for (const pt of extractBlockRecallTagsFresh(b)) {
              replacedParentTagSet.add(pt)
            }
            handoffDirty = true
            inPlaceUpgraded += 1
            return splitChildren
          }
        }
        const uncoveredTurns = blockTurns.filter(
          (t) => !matchSpans.some((ms) => ms.fromTurn <= t && ms.toTurn >= t),
        )
        const isFullCoverage = uncoveredTurns.length === 0
        // Guard 5 (No-New-Pending): NEVER downgrade an already origin:main block into origin:pending on ledger gap
        if (!isFullCoverage && parentOrigin === 'main') {
          for (const ms of matchSpans) {
            usedCoarseSpanKeys.add(`${ms.fromTurn}..${ms.toTurn}`)
          }
          return [b]
        }
        const summaryParts = matchSpans.map((ms) => {
          const msKey = `${ms.fromTurn}..${ms.toTurn}`
          const isCoarseCrossBlock = ms.fromTurn < bMin || ms.toTurn > bMax
          if (isFullCoverage && isCoarseCrossBlock && usedCoarseSpanKeys.has(msKey)) {
            return `[已并入 turns:${ms.turns} 主模型摘要]`
          }
          usedCoarseSpanKeys.add(msKey)
          return ms.summary
        })
        const uniqueSummaryParts = [...new Set(summaryParts)]
        const realOnlyParts = uniqueSummaryParts.filter((s) => !/^\[已并入\s+turns:[^\]]*主模型摘要\]$/i.test(s))
        const joinedSummary = (realOnlyParts.length > 0 ? realOnlyParts : uniqueSummaryParts).join('；')
        const effTopics = [
          ...new Set([
            ...matchSpans.flatMap((ms) => Array.isArray(ms.topics) ? ms.topics : []),
            ...(Array.isArray(b.topics) ? b.topics : []),
          ]),
        ].slice(0, 3)
        const coveredTurns = blockTurns.filter((t) => matchSpans.some((ms) => ms.fromTurn <= t && ms.toTurn >= t))

        let clippedMatchTok = 0
        for (const ms of matchSpans) {
          const mTok = Math.max(Number(ms.recallableTokens) || 0, parseTokTagVal(ms.approxTokensTag))
          if (mTok <= 0) continue
          const interTurns = blockTurns.filter((t) => t >= ms.fromTurn && t <= ms.toTurn)
          if (interTurns.length === 0) continue
          const msSpanLen = Math.max(1, ms.toTurn - ms.fromTurn + 1)
          if (interTurns.length >= msSpanLen) {
            clippedMatchTok += mTok
          } else if (interTurns.every((t) => (turnTokMap.get(t) || 0) > 0)) {
            clippedMatchTok += interTurns.reduce((s, t) => s + (turnTokMap.get(t) || 0), 0)
          } else {
            clippedMatchTok += Math.max(1, Math.round(mTok * (interTurns.length / msSpanLen)))
          }
        }
        const prevBlockTok = Math.max(Number(b.recallableTokens) || 0, parseTokTagVal(b.approxTokensTag))
        const effBlockTok = isFullCoverage ? Math.max(prevBlockTok, clippedMatchTok) : prevBlockTok
        const effTokTag = isFullCoverage
          ? (formatTokTag(effBlockTok) || b.approxTokensTag || matchSpans[0].approxTokensTag || '')
          : (b.approxTokensTag || (effBlockTok > 0 ? formatTokTag(effBlockTok) : ''))
        const tokPart = effTokTag ? ` tok:${effTokTag}` : ''
        const topicsPart = effTopics.length > 0 ? ` topics:${effTopics.join(',')}` : ''
        const facetPart = typeof b.facetLine === 'string' && b.facetLine.trim() ? ` ${b.facetLine.trim()}` : ''
        const allBlockTags = extractBlockRecallTagsFresh(b)
        const effOrigin = isFullCoverage ? 'main' : 'pending'
        const effBody = isFullCoverage
          ? joinedSummary
          : `[Main turns:${formatCompactTurnNums(coveredTurns) || matchSpans.map((ms) => ms.turns).join(',')}] ${joinedSummary} [/Main] [待主模型回填 turns:${formatCompactTurnNums(uncoveredTurns)}: 请在下次工具轮顺手传 turns: "auto" 调 context_compact 覆写为 origin:main（纯问答轮勿单调）]`
        const baseText = `[Compact turns:${b.turns || matchSpans[0].turns}${tokPart}${topicsPart} origin:${effOrigin}] ${effBody}${facetPart}`
        const missingTags = allBlockTags.filter((t) => !baseText.includes(t))
        const recallPart = missingTags.length > 0 ? ` ${missingTags.join(' ')}` : ''
        const newText = `${baseText}${recallPart}`
        const nextLevel = b.level === 'L1' ? 'L0' : (b.level || 'L0')
        const prevTopicsJson = JSON.stringify(Array.isArray(b.topics) ? b.topics : [])
        const nextTopicsJson = JSON.stringify(effTopics)
        const prevRecallTagsJson = JSON.stringify(Array.isArray(b.recallTags) ? b.recallTags : [])
        const nextRecallTagsJson = JSON.stringify(allBlockTags)
        const nextRecallTag = b.recallTag || allBlockTags[0] || ''

        const nextBlock = {
          ...b,
          level: nextLevel,
          topics: effTopics,
          origin: effOrigin,
          ...(allBlockTags.length > 0 ? { recallTag: nextRecallTag, recallTags: allBlockTags } : {}),
          ...(effTokTag ? { approxTokensTag: effTokTag } : {}),
          ...(effBlockTok > 0 ? { recallableTokens: effBlockTok } : {}),
          text: newText,
        }
        if (matchSpans.length === 1) {
          for (const field of HANDOFF_OPTIONAL_FIELDS) {
            delete nextBlock[field]
          }
          const authSpan = matchSpans[0]
          for (const field of HANDOFF_OPTIONAL_FIELDS) {
            if (field === 'pinned') {
              if (authSpan.pinned === true) nextBlock.pinned = true
            } else if (authSpan[field] !== undefined) {
              nextBlock[field] = authSpan[field]
            }
          }
        } else if (matchSpans.length > 1) {
          if (!matchSpans.some((ms) => ms.pinned === true) && nextBlock.pinned === true) {
            delete nextBlock.pinned
          }
        }
        const optionalFieldsChanged = HANDOFF_OPTIONAL_FIELDS.some((field) => {
          const hadKey = Object.prototype.hasOwnProperty.call(b, field)
          const hasKey = Object.prototype.hasOwnProperty.call(nextBlock, field)
          if (hadKey !== hasKey) return true
          return JSON.stringify(b[field]) !== JSON.stringify(nextBlock[field])
        })
        const blockChanged = (
          newText !== b.text
          || effOrigin !== b.origin
          || nextLevel !== b.level
          || effTokTag !== (b.approxTokensTag || '')
          || (effBlockTok > 0 ? effBlockTok : 0) !== (Number(b.recallableTokens) || 0)
          || nextTopicsJson !== prevTopicsJson
          || (allBlockTags.length > 0 && (nextRecallTag !== (b.recallTag || '') || nextRecallTagsJson !== prevRecallTagsJson))
          || optionalFieldsChanged
        )
        if (!blockChanged) return [b]
        handoffDirty = true
        inPlaceUpgraded += 1
        return [nextBlock]
      })
      if (handoffDirty) {
        const blockDerivedTags = []
        const rangedSpanIdsUpper = new Set()
        for (const ub of updatedBlocks) {
          for (const tag of extractBlockRecallTagsFresh(ub)) {
            blockDerivedTags.push(tag)
            for (const m of tag.matchAll(/@span:(S\d+-\d+(?:\+S\d+-\d+)*)(?:\s+turns:([0-9,.\-]+))?/gi)) {
              if (m[2]) rangedSpanIdsUpper.add(`@span:${m[1]}`.toUpperCase())
            }
          }
        }
        const preservedTopTags = []
        for (const oldTagRaw of Array.isArray(existingHandoff.recallTags) ? existingHandoff.recallTags : []) {
          const oldTag = String(oldTagRaw || '').trim()
          if (!oldTag || replacedParentTagSet.has(oldTag)) continue
          const hasTurns = /\bturns:[0-9,.\-]+/i.test(oldTag)
          if (!hasTurns) {
            const spIds = [...oldTag.matchAll(/@span:(S\d+-\d+(?:\+S\d+-\d+)*)/gi)].map((m) => `@span:${m[1]}`.toUpperCase())
            if (spIds.length > 0 && spIds.every((sid) => rangedSpanIdsUpper.has(sid))) continue
          }
          preservedTopTags.push(oldTag)
        }
        const recomputedRecallTags = [...new Set([...preservedTopTags, ...blockDerivedTags])]
        nextHandoff = {
          ...existingHandoff,
          summaryBlocks: updatedBlocks,
          recallTags: recomputedRecallTags,
          updatedAt: ledgerUpdatedAt,
        }
      }
    }

    const ledgerJson = `${JSON.stringify(nextLedger, null, 2)}\n`
    const includeLegacyMirror = Boolean(
      legacySessionLedgerPath
      && legacySessionLedgerPath !== canonicalSessionLedgerPath
      && (resolvedDshSid.startsWith('session-') || rt.fs.existsSync(legacySessionLedgerPath)),
    )
    const fileWrites = [{ filePath: ledgerPath, content: ledgerJson }]
    if (canonicalSessionLedgerPath) {
      fileWrites.push({ filePath: canonicalSessionLedgerPath, content: ledgerJson })
    }
    if (includeLegacyMirror) {
      fileWrites.push({ filePath: legacySessionLedgerPath, content: ledgerJson })
    }
    if (handoffDirty && nextHandoff) {
      fileWrites.push({ filePath: handoffPath, content: `${JSON.stringify(nextHandoff, null, 2)}\n` })
    }
    const commitRes = commitFilesAtomicallyWithRollback(rt.fs, rt.path, fileWrites)
    if (!commitRes.ok) {
      emitCompactError(id, commitRes.errorCode, commitRes.errorMessage)
      return
    }
    if (handoffDirty && nextHandoff) {
      existingHandoff = nextHandoff
    }

    // [P2-5] & Stage 38 (§5.5.2): Compute remainingUnindexedTurns using unified `isConfirmedIndexedHandoffBlock` & `parseTurnsIntervals`
    const indexedTurnSet = new Set()
    for (const ms of mergedSpans) {
      for (let t = ms.fromTurn; t <= ms.toTurn; t++) indexedTurnSet.add(t)
    }
    if (Array.isArray(existingHandoff?.summaryBlocks)) {
      for (const b of existingHandoff.summaryBlocks) {
        if (!isConfirmedIndexedHandoffBlock(b)) continue
        for (const [lo, hi] of parseTurnsIntervals(b.turns)) {
          for (let t = lo; t <= hi; t++) indexedTurnSet.add(t)
        }
      }
    }
    for (let t = 1; t <= Math.min(sealedFloor, effectiveCurrentTurn); t++) {
      indexedTurnSet.add(t)
    }
    const remainingUnindexedTurns = []
    for (let t = 1; t <= effectiveCurrentTurn; t++) {
      if (!indexedTurnSet.has(t)) remainingUnindexedTurns.push(t)
    }
    const unindexedLabel = remainingUnindexedTurns.length > 0
      ? formatCompactTurnNums(remainingUnindexedTurns)
      : 'none'

    const spanDesc = normalizedSpans
      .map((s) => `turns:${s.turns}${s.approxTokensTag ? ` tok:${s.approxTokensTag}` : ''}`)
      .join(', ')
    const eraDesc = normalizedEraSpans
      .map((e) => `era:${e.turns}${e.approxTokensTag ? ` tok:${e.approxTokensTag}` : ''}, activate on next window`)
      .join('; ')
    const summarySegments = []
    if (normalizedSpans.length > 0) {
      summarySegments.push(`Recorded ${normalizedSpans.length} origin:main span(s) (${spanDesc})`)
    }
    if (normalizedEraSpans.length > 0) {
      summarySegments.push(`Recorded ${normalizedEraSpans.length} eraChapter(s) (${eraDesc})`)
    }
    if (validatedResolveEntries.length > 0) {
      const unmSuffix = unmatchedResolveEntries.length > 0 ? `, unmatched: ${unmatchedResolveEntries.join(', ')}` : ''
      summarySegments.push(`Resolved ${resolvedSpanKeys.size} span(s)${unmSuffix}`)
    }
    const eraClippedNotice = eraClippedAny ? ` | [Era-Clipped to ${eraSummaryMaxBytes}B]` : ''
    const staleEraNoticeStr = staleEraNotices.length > 0
      ? ` | [Stale-Era Notice: ${staleEraNotices.join(', ')} superseded by newer span revision]`
      : ''
    const boundTurnsHint = normalizedSpans.length > 0
      ? ` | bound_turns: ${normalizedSpans.map((s) => s.turns).join(',')} (currentTurn=${effectiveCurrentTurn})`
      : ''
    const archiveTurnHint = effectiveCurrentTurn > 0
      ? ` | archive currentTurn=${effectiveCurrentTurn}${currentOpenTurn > 0 ? ` (openTurn=${currentOpenTurn})` : ''} | unindexedTurns=${unindexedLabel}`
      : ''
    emitToolResult(
      id,
      `[Compact-Ledger OK] ${summarySegments.join(' | ')}${inPlaceUpgraded > 0 ? ` | upgraded ${inPlaceUpgraded} handoff block(s) in-place` : ''}${args.commit_now === true ? ' | commit_now=true armed' : ''}${eraClippedNotice}${staleEraNoticeStr}${autoAlignedNotice}${steerRewoundNotice}${boundTurnsHint}${archiveTurnHint}.`,
      false,
    )
    return
  }

  if (!binding) {
    emitCompactError(id, 'RECALL_E_NO_ARCHIVE', 'No DSH session archive bound to this conversation.')
    return
  }
  const { dshSessionId, boundCwd } = binding

  // 3. Multi-root `roots/list` verification (three-state `ensureHostRoots`: ok / unsupported / timeout_or_error).
  //    Fail-closed on `timeout_or_error`; when `unsupported`, collect absolute `workspacePaths` + `boundCwd`
  //    from binding and strictly verify every candidate via `inspectWorkspaceRoot` / `rootMatchesRp`.
  if (!boundCwd) {
    emitCompactError(id, 'RECALL_E_DENIED', 'Bound workspace path missing.')
    return
  }
  const rootsRes = await resolveHostRoots(1500)
  if (rootsRes.status === 'timeout_or_error') {
    emitCompactError(id, 'RECALL_E_DENIED', 'Host roots/list failed or timed out (fail-closed).')
    return
  }
  let workspaceRoots = null
  if (rootsRes.status === 'ok') {
    workspaceRoots = rootsRes.roots
  } else {
    const rawCandidates = []
    if (Array.isArray(binding.raw?.workspacePaths)) {
      for (const p of binding.raw.workspacePaths) {
        if (typeof p === 'string') {
          const trimmed = p.trim()
          if (trimmed && rt.path.isAbsolute(trimmed)) {
            rawCandidates.push(trimmed)
          }
        }
      }
    }
    if (rt.path.isAbsolute(boundCwd)) {
      rawCandidates.push(boundCwd)
    }
    const deduped = []
    const seenNorm = new Set()
    for (const candidate of rawCandidates) {
      const info = inspectWorkspaceRoot(rt.fs, rt.path, rt.core, candidate)
      if (!info.ok) {
        emitCompactError(id, 'RECALL_E_DENIED', 'Workspace root path could not be resolved safely (fail-closed).')
        return
      }
      if (info.isRp) {
        emitCompactError(id, 'RECALL_E_DENIED', 'Workspace root violates RP domain boundary without host roots verification (fail-closed).')
        return
      }
      const normKey = normalizeFsPath(rt.fs, rt.path, info.real || candidate)
      if (normKey && !seenNorm.has(normKey)) {
        seenNorm.add(normKey)
        deduped.push(candidate)
      }
    }
    workspaceRoots = deduped
  }
  if (!workspaceRoots || workspaceRoots.length === 0) {
    emitCompactError(id, 'RECALL_E_DENIED', 'Workspace roots unavailable or empty (fail-closed).')
    return
  }
  const matchesAnyRoot = workspaceRoots.some((root) => pathsOverlap(rt.fs, rt.path, boundCwd, root))
  if (!matchesAnyRoot) {
    emitCompactError(id, 'RECALL_E_DENIED', 'Bound conversation workspace does not match any active host workspace root.')
    return
  }
  const callerWorkspaceIsRp = workspaceRoots.some((root) => rootMatchesRp(rt.fs, rt.path, rt.core, root))

  // 4. Refresh RP state & ledger state (Fail-Closed on unreadable!)
  let rpState
  let ledgerState
  try {
    rpState = rt.caches.rpWatcher.refresh()
    ledgerState = rt.caches.ledger.sync()
  } catch {
    rpState = { unreadable: true }
    ledgerState = null
  }

  const targetRaw = typeof args.target === 'string' ? args.target.trim() : ''
  if (!targetRaw) {
    emitCompactError(id, 'RECALL_E_INVALID_ARGS', 'target is required.')
    return
  }

  const parsedTarget = parseRecallTargetSafe(rt, targetRaw)
  const chain = loadAncestorChainStrict(rt, dshSessionId, MAX_ANCESTOR_HOPS)
  const ownSession = chain.child
  if (!ownSession) {
    emitCompactError(id, 'RECALL_E_NO_ARCHIVE', `Bound DSH session archive "${dshSessionId}" not found on disk.`)
    return
  }

  // 5. Resolve target session strictly within self + 4-hop ancestor chain (ZERO `sameCwd` guessing!)
  const requestedSessionId = typeof parsedTarget?.params?.session === 'string'
    ? parsedTarget.params.session.trim()
    : ''

  let targetSession = ownSession
  let crossedAncestor = false

  if (requestedSessionId) {
    if (!chain.visited.has(requestedSessionId)) {
      emitToolResult(
        id,
        `[Recall-Gate DSH_E_ARCHIVE_SCOPE] session "${requestedSessionId}" is outside the allowed 4-hop ancestor chain.`,
        true,
      )
      return
    }
    targetSession = chain.sessions.get(requestedSessionId) || ownSession
    crossedAncestor = targetSession.id !== ownSession.id
  } else if (
    rt.isParentPenetratingTarget(targetRaw)
    && rt.compactionSpanCount(ownSession) === 0
    && chain.orderedIds.length > 1
  ) {
    // Explicit 4-hop ancestor walk ONLY (never global SIDECAR_SESSION_ALIASES fallback)
    for (let i = 1; i < chain.orderedIds.length; i++) {
      const anc = chain.sessions.get(chain.orderedIds[i])
      if (anc && rt.compactionSpanCount(anc) > 0) {
        targetSession = anc
        crossedAncestor = true
        break
      }
    }
  }

  // 6. Strict Fail-Closed RP domain isolation check
  //    - If rpState is unreadable: fail-closed with DSH_E_ARCHIVE_SCOPE.
  //    - If target (or its normalized parentSessionId lineage) is RP while caller itself is NOT RP: deny with DSH_E_ARCHIVE_SCOPE!
  if (!rpState || rpState.unreadable === true) {
    emitToolResult(
      id,
      '[Recall-Gate DSH_E_ARCHIVE_SCOPE] RP domain state is unreadable (fail-closed).',
      true,
    )
    return
  }

  const callerDirectIsRp = classifyDirectCallerIsRp(rt, {
    ownSession,
    convId,
    effectiveRootConvId,
    dshSessionId,
    callerWorkspaceIsRp,
    rpState,
    ledgerState,
  })

  const targetDomainRes = classifySessionDomainStrict(rt, targetSession, {
    rpState,
    ledgerState,
    convId: crossedAncestor ? '' : convId,
    effectiveRootConvId: crossedAncestor ? '' : effectiveRootConvId,
    chainSessions: chain.sessions,
  })

  if (targetDomainRes.unreadable) {
    emitToolResult(
      id,
      '[Recall-Gate DSH_E_ARCHIVE_SCOPE] RP domain state is unreadable (fail-closed).',
      true,
    )
    return
  }

  if (targetDomainRes.domain === 'rp' && !callerDirectIsRp) {
    emitToolResult(
      id,
      '[Recall-Gate DSH_E_ARCHIVE_SCOPE] General session is forbidden from accessing RP-domain archive or ancestor.',
      true,
    )
    return
  }

  // 6.5 Duplicate context_recall loop circuit-breaker (Alignment 6: DSH_E_RECALL_LOOP on streak >= 3 within 60s)
  const targetBase = targetRaw.split('?')[0].trim()
  const nowMs = Date.now()
  if (/^@(?:topics|timeline)$/i.test(targetBase)) {
    recallLoopGuard.set(convId, { lastKey: '', streak: 0, updatedAt: nowMs })
  } else {
    const loopKey = computeRecallLoopKey(rt, args)
    const prevLoop = recallLoopGuard.get(convId)
    const streak = (prevLoop && prevLoop.lastKey === loopKey && (nowMs - prevLoop.updatedAt) < RECALL_LOOP_WINDOW_MS)
      ? prevLoop.streak + 1
      : 1
    recallLoopGuard.set(convId, { lastKey: loopKey, streak, updatedAt: nowMs })
    if (recallLoopGuard.size > 256) {
      for (const [k, v] of recallLoopGuard) {
        if (nowMs - v.updatedAt >= RECALL_LOOP_WINDOW_MS) recallLoopGuard.delete(k)
      }
    }
    if (streak >= RECALL_LOOP_THRESHOLD) {
      emitCompactError(id, 'DSH_E_RECALL_LOOP', rt.recallLoopLine || DEFAULT_RECALL_LOOP_LINE)
      return
    }
  }

  // 6.7 Pure-memory engineering keyword & cold lexicon recall (`target: "@kw:<term>"` or `target: "@kw"` + `query`, §C3)
  if (/^@kw(?=$|[:\s])/i.test(targetBase)) {
    try {
      const kwOut = executeKeywordLexiconRecall(rt, {
        targetBase,
        parsedTarget,
        args,
        ownSession,
        targetSession,
        crossedAncestor,
        requestedSessionId,
        effectiveRootConvId,
        chain,
        rpState,
        ledgerState,
        callerDirectIsRp,
        isAgySubagent,
      })
      if (kwOut.errorCode) {
        if (kwOut.errorCode === 'DSH_E_ARCHIVE_SCOPE') {
          emitToolResult(id, kwOut.errorMessage, true)
        } else {
          emitCompactError(id, kwOut.errorCode, kwOut.errorMessage)
        }
        return
      }
      const finalText = finalizeRecallOutput(rt, kwOut.text, {
        targetRaw,
        mode: args.mode,
        query: typeof args.query === 'string' ? args.query : '',
        isAgySubagent,
        hasMore: Boolean(kwOut.hasMore),
        nextLineRange: kwOut.nextLineRange,
      })
      emitToolResult(id, finalText, false)
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      emitCompactError(id, 'RECALL_E_EXEC', rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawMsg)))
    }
    return
  }

  // 6.8 In-session Turn-level hybrid search (`target: "@search"`, exempt from @archive heavy scan & Recall-Burn-Guard)
  if (/^@search(?=$|[:\s])/i.test(targetBase)) {
    try {
      const searchOut = executeSearchRecall(rt, {
        targetBase,
        parsedTarget,
        args,
        targetSession,
        ownSession,
        crossedAncestor,
        effectiveRootConvId,
        requestedSessionId,
        chain,
        rpState,
        ledgerState,
        callerDirectIsRp,
      })
      if (searchOut.errorCode) {
        if (searchOut.errorCode === 'DSH_E_ARCHIVE_SCOPE') {
          emitToolResult(id, searchOut.errorMessage, true)
        } else {
          emitCompactError(id, searchOut.errorCode, searchOut.errorMessage)
        }
        return
      }
      const cleanText = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(String(searchOut.text ?? '')))
      emitToolResult(id, cleanText, false)
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      emitCompactError(id, 'RECALL_E_EXEC', rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawMsg)))
    }
    return
  }

  // 6.9 Direct L1 `main-spans` summary recall (`mode: "summaries_only"` on `@turn:` / `@span:` / `@topic:`, §C2)
  // Strictly BEFORE `rt.executeRecall` so missing historical checkpoints never fail prior to reading `main-spans`.
  if (String(args.mode || '').trim().toLowerCase() === 'summaries_only') {
    try {
      const sumLedgerRes = executeSummariesOnlyLedgerRecall(rt, {
        targetBase,
        args,
        ownSession,
        targetSession,
        crossedAncestor,
        requestedSessionId,
        effectiveRootConvId,
        chain,
        rpState,
        ledgerState,
        callerDirectIsRp,
        isAgySubagent,
      })
      if (sumLedgerRes?.errorCode) {
        if (sumLedgerRes.errorCode === 'DSH_E_ARCHIVE_SCOPE') {
          emitToolResult(id, sumLedgerRes.errorMessage, true)
        } else {
          emitCompactError(id, sumLedgerRes.errorCode, sumLedgerRes.errorMessage)
        }
        return
      }
      if (sumLedgerRes?.hit) {
        const finalText = finalizeRecallOutput(rt, sumLedgerRes.text, {
          targetRaw,
          mode: args.mode,
          query: typeof args.query === 'string' ? args.query : '',
          isAgySubagent,
          hasMore: Boolean(sumLedgerRes.hasMore),
          nextLineRange: sumLedgerRes.nextLineRange,
        })
        emitToolResult(id, finalText, false)
        return
      }
    } catch { /* fall through transparently to rt.executeRecall */ }
  }

  // 7. Execute read-only recall with hard-locked anti-leak flags & AGY subagent delegationDepth:1
  try {
    const targetView = rt.asReadOnlyRecallView(targetSession)
    const callerView = isAgySubagent
      ? {
          ...targetView,
          id: `agy-sub:${convId}`,
          header: {
            ...(targetView.header || {}),
            id: `agy-sub:${convId}`,
            parentSession: dshSessionId,
            delegationDepth: 1,
          },
          delegationDepth: 1,
        }
      : targetView

    const isTopicCatalog = /^@topics$/i.test(targetBase)
    const isSingleTopic = /^@topic:[^?\s]+/i.test(targetBase)
    const isCallTarget = /^@call:/i.test(targetBase)
    const isArchive = /^@archive\b/i.test(targetBase)
    let capLimit = DEFAULT_MAIN_RECALL_MAX_TOKENS
    if (isAgySubagent) capLimit = 12000
    else if (isTopicCatalog) capLimit = 800
    else if (isSmallTurnRangeTarget(targetRaw) || isCallTarget) capLimit = DIRECT_TURN_MAX_TOKENS
    else if (rt.isIndexTierRecallArgs(args)) capLimit = 2000
    else if (isArchive) capLimit = DEFAULT_MAIN_RECALL_MAX_TOKENS

    const isSummariesOnlyFallback = String(args.mode || '').trim().toLowerCase() === 'summaries_only'
    let cachedRecallMainSpans = isSummariesOnlyFallback
      ? loadMainSpansForRecall(rt, crossedAncestor ? '' : effectiveRootConvId, targetSession.id).spans
      : null
    const getMainSpansLazy = () => {
      if (cachedRecallMainSpans === null) {
        try {
          cachedRecallMainSpans = loadMainSpansForRecall(rt, crossedAncestor ? '' : effectiveRootConvId, targetSession.id).spans
        } catch {
          cachedRecallMainSpans = []
        }
      }
      return cachedRecallMainSpans
    }
    const compactConfig = {
      topicIndexing: true,
      archiveRetrieval: true,
      dshHome: rt.storeHome,
      compactConfigDir: rt.path.join(rt.storeHome, 'context-compact'),
      ...(cachedRecallMainSpans && cachedRecallMainSpans.length > 0 ? { mainSpans: cachedRecallMainSpans } : {}),
      getMainSpans: getMainSpansLazy,
    }

    const recallOpts = {
      parentRecallApplied: true,
      allowSidecarFallback: false,
      callerSession: callerView,
      crossSession: crossedAncestor,
      maxTokens: capLimit,
      estimateTokens: rt.defaultEstimateRecallTokens,
      compactConfig,
    }

    let res
    try {
      res = rt.executeRecall(targetView, args, recallOpts)
    } catch (primaryErr) {
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
      if (!/no exact summary checkpoint for/i.test(primaryMsg)) {
        throw primaryErr
      }
      const fallback = resolveCrossTrackSpanFallbackTurns(rt, {
        targetRaw,
        targetSession,
        dshSessionId,
        effectiveRootConvId: crossedAncestor ? '' : effectiveRootConvId,
      })
      if (!fallback) {
        throw primaryErr
      }
      const qIdx = targetRaw.indexOf('?')
      const querySuffix = qIdx >= 0 ? targetRaw.slice(qIdx) : ''
      const fallbackTarget = `@turn:${fallback.turnsSpec}${querySuffix}`
      res = rt.executeRecall(targetView, { ...args, target: fallbackTarget }, recallOpts)
      if (res && typeof res.text === 'string') {
        res = {
          ...res,
          text: res.text.replace(
            /^\[Recall @turn:[^\s|\]]+/,
            `[Recall ${fallback.spanTag} -> @turn:${fallback.turnsSpec}`,
          ),
        }
      }
    }

    // Rewrite Archive-Route-Guard `subagent(...)` -> AGY `invoke_subagent(...)`
    // B5 isolation: NEVER apply local-kb path redaction to context_recall output!
    if (!crossedAncestor && effectiveRootConvId && /^@(?:span|turn):/i.test(targetBase)) {
      try {
        const turnOnlyM = /^@turn:([\d,.\-]+)/i.exec(targetBase)
        let ivs = turnOnlyM ? parseTurnsSpecIntervals(turnOnlyM[1]) : []
        if (ivs.length === 0 && /^@span:/i.test(targetBase)) {
          const bf = loadSessionBackfillData(rt, targetSession.id)
          ivs = resolveSpanTurnIntervalsForSession(rt, targetSession, bf, targetBase, effectiveRootConvId)
        }
        if (ivs.length > 0) {
          recordSpanTurnRecallHitsFromCachedIndexBestEffort(rt, effectiveRootConvId, targetSession.id, ivs)
        }
      } catch { /* best-effort */ }
    }
    let text = rewriteArchiveRouteToAgyInvokeSubagent(String(res?.text ?? ''))
    if (isTopicCatalog) {
      text = augmentTopicsWithFacets(rt, text, targetSession)
    } else if (isSingleTopic) {
      text = augmentSingleTopicWithFacets(rt, text, targetSession, targetBase)
    }
    text = rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(text))

    // Pillar 4 (v3.6): Zero-destruction lossless first screen + optional [Recall-Route-Hint] footer (NO outer capRecallText mid-slicing!)
    const burnRes = applyRecallBurnGuard(text, {
      targetRaw,
      mode: args.mode,
      query: typeof args.query === 'string' ? args.query : '',
      isAgySubagent,
      hasMore: Boolean(res?.hasMore),
      nextLineRange: res?.nextLineRange,
    })
    text = burnRes.routedHint
      ? rt.kbCommon.sanitizePromptBraces(burnRes.text)
      : burnRes.text

    emitToolResult(id, text, false)
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err)
    emitCompactError(id, 'RECALL_E_EXEC', rt.kbCommon.sanitizePromptBraces(rt.sanitizeSensitiveSummaryText(rawMsg)))
  }
}

export async function triggerHotReloadCheckForTest(opts = {}) {
  const rt = await prewarmRuntime()
  if (typeof opts?.fakeBootMtimeMs === 'number' && Number.isFinite(opts.fakeBootMtimeMs)) {
    bootSelfMtimeMs = opts.fakeBootMtimeMs
  }
  if (opts?.resetState === true) {
    hotReloadCount = 0
    activeHotModule = null
    activeHotRevKey = ''
  }
  const st = rt.fs.statSync(rt.selfPath)
  const shouldReload = Boolean(
    !isHotReloadedModule
    && st
    && st.size > 1024
    && (opts?.forceReload === true || (bootSelfMtimeMs > 0 && Math.trunc(st.mtimeMs) > Math.trunc(bootSelfMtimeMs))),
  )
  let loaded = null
  let error = null
  if (shouldReload) {
    const revKey = `${Math.trunc(st.mtimeMs)}:${st.size}${opts?.forceReload ? `:f${hotReloadCount + 1}` : ''}`
    if (activeHotModule && activeHotRevKey === revKey) {
      loaded = activeHotModule
    } else if (hotReloadCount < MAX_HOT_RELOADS) {
      try {
        const hotUrl = `${pathToFileURL(rt.selfPath).href}?hot=1&rev=${encodeURIComponent(revKey)}`
        const mod = await import(hotUrl)
        if (typeof mod?.handleToolCall === 'function') {
          hotReloadCount += 1
          activeHotModule = mod
          activeHotRevKey = revKey
          clearHotCaches()
          loaded = mod
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
    }
  }
  return {
    isHotReloadedModule,
    bootSelfMtimeMs,
    diskMtimeMs: st?.mtimeMs || 0,
    diskSize: st?.size || 0,
    shouldReload,
    hotReloadCount,
    activeHotRevKey,
    reloaded: Boolean(loaded),
    loadedModule: loaded,
    error,
    sharedState: globalThis.__AGY_COMPACT_SHARED_STATE__,
    stdioStarted: Boolean(globalThis.__AGY_COMPACT_STDIO_STARTED__),
  }
}

// --- JSON-RPC line loop ---

function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return

    if (msg.method === undefined && msg.id !== undefined) {
      const pending = pendingOutbound.get(msg.id)
      if (pending) {
        pendingOutbound.delete(msg.id)
        pending.resolve({
          ok: !msg.error,
          result: msg.result ?? null,
          error: msg.error ?? null,
        })
      }
      return
    }

    if (msg.method === 'initialize') {
      clientSupportsRoots = Boolean(msg.params?.capabilities?.roots)
      cachedRoots = null
      rootsDirty = true
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'context-compact', version: '1.0.0' },
        },
      })
      return
    }

    if (msg.method === 'notifications/initialized') {
      if (clientSupportsRoots) {
        refreshHostRoots(1500).catch(() => {})
      }
      return
    }

    if (msg.method === 'notifications/roots/list_changed') {
      rootsVersion++
      rootsDirty = true
      return
    }

    if (msg.method === 'ping') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (msg.method === 'tools/list') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: TOOLS },
      })
      prewarmRuntime().catch(() => {})
      return
    }

    if (msg.method === 'tools/call') {
      void handleToolCall(msg).catch((err) => {
        sendCompactError(msg.id, 'RECALL_E_IO', err instanceof Error ? err.message : String(err))
      })
      return
    }

    if (msg.id !== undefined) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      })
    }
  })

  function shutdown() {
    for (const [, pending] of pendingOutbound) {
      try { pending.resolve({ ok: false, result: null, error: { message: 'EOF' } }) } catch { /* ignore */ }
    }
    pendingOutbound.clear()
    process.exit(0)
  }

  rl.on('close', shutdown)
  process.stdin.on('end', shutdown)
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const selfNorm = norm(SELF_FILE_PATH)
    const entryNorm = norm(entry)
    if (selfNorm === entryNorm) return true
    return /(?:^|\/)mcp-server\.mjs$/i.test(entryNorm)
  } catch {
    return false
  }
})()

if (isDirectRun && !isHotReloadedModule && !globalThis.__AGY_COMPACT_STDIO_STARTED__) {
  globalThis.__AGY_COMPACT_STDIO_STARTED__ = true
  startStdioServer()
}
