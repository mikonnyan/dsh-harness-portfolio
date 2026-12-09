/**
 * lib/topics.js — v5 topic taxonomy, deterministic inference, and sidecar backfill.
 * Backfill is a read-only lookup (mtime-cached). It never writes session.nodes (I-P1).
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isNonHumanUserEvent, stripInjectedSystemBlocks } from './salience.js'

export const TOPIC_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MAX_TOPICS_PER_SPAN = 3
export const MAX_TOPIC_SLUG_LEN = 24

/** Strict file-path anchor extractor (R3.5.1; rejects "v4.1"-style dotted identifiers). */
export const FILE_ANCHOR_RE = /(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,6}(?::\d+)?|\b[A-Za-z0-9_-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|css|scss|vue|py|rs|go|sh|ps1|toml|sql)(?::\d+)?\b/g

/** Outer `[Compact ...]` header token (D3 / v3.7 / v3.8): serves L0, L1 outer wrapper and carried wrapper. */
export const COMPACT_HEADER_TOKEN_RE = /\[Compact(?<carried>\s+carried)?(?:\s+turns:(?<turns>[\d,.\-]+))?(?:\s+tok:(?<tok>~?\d+(?:\.\d+)?k?))?(?:\s+topics:(?<topics>[a-z0-9,-]+))?(?:\s+tok:(?<tok2>~?\d+(?:\.\d+)?k?))?(?:\s+origin:(?<origin>main|auto|mixed|pending))?(?:\s+tok:(?<tok3>~?\d+(?:\.\d+)?k?))?(?:\s+at:[^\]]+)?\]/gi

/** Close-tag `[recall: @span:S12-45+S50-60 turns:3..6]`. */
export const SPAN_CLOSE_TAG_RE = /\[recall:\s*(?<tag>@span:(?<ranges>S\d+-\d+(?:\+S\d+-\d+)*)(?:\s+turns:(?<turns>[\d,.\-]+))?)\]/g

export const RECALL_FOLDED_PREFIX_RE = /^\[Compact-Recall-(?:Digest\b|Evicted\])/

/** Built-in canonical rules (Round 1 §1.1). Weights: path 3.0 / pipeline 2.5 / tool 2.0 / keyword 1.0. */
export const DEFAULT_TOPIC_RULES = [
  {
    topic: 'harness-core',
    priority: 10,
    paths: ['dsh-context-compact', 'dsh-tool-gate', 'dsh-relay-dispatch', 'dsh-session', 'dsh-token-meter', 'dsh-system-prompt', 'cordis', 'plugins/', 'compaction', 'salience.js', 'coalesce.js', 'auto-engine.js', 'recall-budget.js', 'topics.js', 'topic-index.js'],
    tools: ['context_compact', 'context_recall', 'dev_inject_plugin', 'dev_reload_package', 'tool_unlock', 'dev_plugin_status'],
    pipelines: ['relay_dispatch', 'subagent'],
    keywords: ['compaction', 'checkpoint', 'watermark', 'surfaceop', 'tokenmeter', 'prefix-epoch', 'pmw', 'subagent', 'harness', 'plugin', 'topic', 'recall'],
  },
  {
    topic: 'gateway',
    priority: 8,
    paths: ['gateway', 'bridge', 'proxy', 'router', 'upstream', 'auth', 'oauth', 'provider', 'llm-adapter', 'rate-limit', 'middleware'],
    tools: ['curl', 'invoke-restmethod'],
    pipelines: ['/v1/chat/completions', '/v1/messages'],
    keywords: ['gateway', 'proxy', 'bridge', 'upstream', 'sse', 'streaming', 'rate-limit', 'ratelimit', 'failover', 'ttft', 'bearer', 'endpoint', 'model-routing', 'modelrouting'],
  },
  {
    topic: 'mobile-web',
    priority: 6,
    paths: ['apps/web', 'client-ui', 'mobile', 'pwa', 'components/', 'styles/', '.tsx', '.jsx', '.vue', '.css', '.scss', 'vite.config', 'tailwind'],
    tools: ['vision_read_image', 'read_image'],
    pipelines: ['dev:web', 'vite build', 'pnpm run dev'],
    keywords: ['ui', 'ux', 'dom', 'css', 'layout', 'viewport', 'mobile', 'responsive', 'hmr', 'component', 'frontend', 'web-gui', 'webgui', 'drawer', 'modal'],
  },
  {
    topic: 'media-compiler',
    priority: 4,
    paths: ['media', 'compiler', 'transcode', 'codec', 'audio', 'video', 'image', 'render', 'canvas', 'shader', 'wasm', 'asset-pipeline', 'ffmpeg'],
    tools: ['ffmpeg', 'ffprobe', 'sharp', 'imagemagick'],
    pipelines: [],
    keywords: ['media', 'codec', 'transcode', 'mux', 'demux', 'frame', 'bitrate', 'waveform', 'sprite', 'atlas', 'render-pipeline', 'renderpipeline', 'audio', 'video'],
  },
  {
    topic: 'remote-desktop',
    priority: 5,
    paths: ['remote', 'rdp', 'vnc', 'ssh', 'tunnel', 'tailscale', 'wireguard', 'webrtc', 'hid', 'screen-capture', 'daemon', 'launchd', 'systemd'],
    tools: ['ssh', 'scp', 'rsync', 'systemctl', 'launchctl', 'new-service'],
    pipelines: [],
    keywords: ['ssh', 'remote-desktop', 'remotedesktop', 'vnc', 'rdp', 'tunnel', 'tailscale', 'cross-machine', 'crossmachine', 'sync-target', 'synctarget', 'headless', 'display'],
  },
  {
    topic: 'context-compact',
    priority: 11,
    paths: ['dsh-context-compact', 'recall-budget.js', 'topic-index.js', 'coalesce.js', 'auto-engine.js'],
    tools: ['context_compact', 'context_recall'],
    pipelines: [],
    keywords: ['compaction', 'recall', 'checkpoint', 'watermark', '折叠'],
  },
  {
    topic: 'tool-gate',
    priority: 11,
    paths: ['dsh-tool-gate', 'compact-schema.js', 'orchestrator-guard.js', 'permission-guard.js', 'pin-store.js'],
    tools: ['tool_unlock'],
    pipelines: [],
    keywords: ['tool-gate', 'archetype', 'map-v3', 'pin'],
  },
  {
    topic: 'relay-dispatch',
    priority: 11,
    paths: ['dsh-relay-dispatch', 'relay-pipelines', 'dispatch-modes'],
    tools: ['relay_dispatch'],
    pipelines: [],
    keywords: ['relay_dispatch', 'pipeline', 'subagent', '派发'],
  },
  {
    topic: 'mobile-apk',
    priority: 9,
    paths: ['android/', 'capacitor', '.apk', 'gradlew', 'apktool', 'smali', 'apps/mobile'],
    tools: [],
    pipelines: [],
    keywords: ['apk', 'android', 'capacitor', 'webview', '签名', '真机', '安装包'],
  },
  {
    topic: 'web-ui',
    priority: 7,
    paths: ['apps/web', 'client-ui', '.tsx', '.vue', '.css', 'sidebar', 'drawer'],
    tools: [],
    pipelines: [],
    keywords: ['ui', '侧栏', '折叠', '顶栏', '组件', '样式', 'hmr'],
  },
  {
    topic: 'llm-gateway',
    priority: 9,
    paths: ['llm-gateway', 'api-bridge'],
    tools: [],
    pipelines: [],
    keywords: ['llm-gateway', 'api-bridge', 'proxy-pool', 'fallback'],
  },
  {
    topic: 'cloud-billing',
    priority: 9,
    paths: ['cloud-billing', 'billing', 'quota'],
    tools: [],
    pipelines: [],
    keywords: ['cloud-billing', 'quota', '账单', '额度'],
  },
  {
    topic: 'creative-assets',
    priority: 9,
    paths: ['domain-guard', 'isolated-domain', 'private-sync'],
    tools: ['domain_recall'],
    pipelines: [],
    keywords: ['domain-guard', 'creative-assets', 'media-gen'],
  },
]

/** LLM topics supplement rule topics; user-authored topics always win. */
export function resolveCanonicalTopics(ruleTopics = [], explicit = [], canonical = []) {
  const output = [...(Array.isArray(explicit) ? explicit : [])]
  for (const topic of [...(Array.isArray(canonical) ? canonical : []), ...(Array.isArray(ruleTopics) ? ruleTopics : [])]) {
    const slug = normalizeTopicName(topic)
    if (slug && !output.includes(slug)) output.push(slug)
  }
  return output.slice(0, 3)
}

export const TOPIC_ALIAS_GROUPS = {
  'mobile-apk': ['mobile-web'],
  'mobile-web': ['mobile-apk', 'web-ui'],
  'web-ui': ['mobile-web'],
  'harness-core': ['context-compact', 'tool-gate', 'relay-dispatch'],
  gateway: ['llm-gateway', 'cloud-billing', 'api-bridge'],
}

export function expandTopicAliases(slugs, config = {}) {
  const out = []
  const add = (name) => { const slug = normalizeTopicName(name); if (slug && !out.includes(slug)) out.push(slug) }
  for (const raw of slugs || []) add(raw)
  if (config?.topicAliasExpansion === false) return out
  for (const slug of [...out]) for (const extra of TOPIC_ALIAS_GROUPS[slug] || []) add(extra)
  return out
}

export function resolveDshHome(env = process.env) {
  const override = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return override || join(homedir(), '.dsh')
}

const rulesCache = new Map()
const defaultCompiledRules = DEFAULT_TOPIC_RULES.map(ruleToRegexes)
const warnedTopicRules = new Set()

function warnSkippedTopicRule(rule, reason) {
  const key = `${reason}:${String(rule?.topic ?? '')}`
  if (warnedTopicRules.has(key)) return
  warnedTopicRules.add(key)
  try { console.warn(`[dsh-context-compact] topic rule skipped (${reason}): ${String(rule?.topic ?? '')}`) } catch {}
}

function compileMatcher(list) {
  const items = (Array.isArray(list) ? list : []).map((x) => String(x ?? '').toLowerCase().trim()).filter(Boolean)
  if (!items.length) return null
  return new RegExp(`(?:${items.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i')
}

function ruleToRegexes(rule) {
  return {
    topic: normalizeTopicName(rule?.topic ?? ''),
    priority: typeof rule?.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0,
    pathRe: compileMatcher(rule?.paths),
    toolRe: compileMatcher(rule?.tools),
    pipelineRe: compileMatcher(rule?.pipelines),
    keywordRe: compileMatcher(rule?.keywords),
  }
}

function rulesHash(rules) {
  return JSON.stringify(rules.map((r) => [r.topic, r.priority, r.paths, r.tools, r.pipelines, r.keywords]))
}

/** Compile default + custom rules once per identical rules array (C-08). A bad rule is skipped, never throws. */
export function compileTopicRules(config = {}) {
  const customRaw = Array.isArray(config?.topicRules) ? config.topicRules : []
  const custom = []
  for (const rule of customRaw) {
    if (!rule || typeof rule !== 'object') { warnSkippedTopicRule(rule, 'not-an-object'); continue }
    const slug = normalizeTopicName(rule.topic ?? '')
    if (!slug) { warnSkippedTopicRule(rule, 'invalid-slug'); continue }
    try { custom.push(ruleToRegexes(rule)) } catch { warnSkippedTopicRule(rule, 'compile-failed') }
  }
  return [...DEFAULT_TOPIC_RULES.map(ruleToRegexes), ...custom]
}

function compiledRulesFor(config = {}) {
  const customRaw = Array.isArray(config?.topicRules) ? config.topicRules : null
  if (!customRaw) return defaultCompiledRules
  const hash = rulesHashOfConfig(config)
  let rules = rulesCache.get(hash)
  if (!rules) {
    rules = compileTopicRules(config)
    rulesCache.set(hash, rules)
  }
  return rules
}

export function rulesHashOfConfig(config = {}) {
  const customRaw = Array.isArray(config?.topicRules) ? config.topicRules : null
  if (!customRaw) return 'default'
  return rulesHash(customRaw)
}

/** Lowercase ASCII kebab-case slug, 1..24 chars (C-06). */
export function normalizeTopicName(raw) {
  const slug = String(raw ?? '').toLowerCase().trim().replace(/[\s_]+/g, '-').replace(/[^a-z0-9-]/g, '')
  if (!slug || slug.length > MAX_TOPIC_SLUG_LEN || !TOPIC_SLUG_RE.test(slug)) return ''
  return slug
}

/** Normalize & validate caller-supplied topics without throwing (R2.4.1 / C-05). */
export function sanitizeExplicitTopics(rawTopics) {
  const dropped = []
  const topics = []
  if (rawTopics == null) return { topics, dropped }
  const list = Array.isArray(rawTopics) ? rawTopics : [rawTopics]
  for (const raw of list) {
    const slug = normalizeTopicName(raw)
    if (!slug || topics.includes(slug)) { if (raw != null && String(raw).trim()) dropped.push(String(raw)) ; continue }
    if (topics.length >= MAX_TOPICS_PER_SPAN) { dropped.push(String(raw)) ; continue }
    topics.push(slug)
  }
  return { topics, dropped }
}

function capAdd(scores, topic, add, cap) {
  const prev = scores.get(topic) ?? 0
  scores.set(topic, Math.min(cap, prev + add))
}

function first4k(text) {
  const s = String(text ?? '')
  return s.length > 4096 ? s.slice(0, 4096) : s
}

/** Deterministic 1..3 topic inference (C-06/C-07). Bounded: 200 events, 4KB per event. */
export function inferSpanTopics(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const logInfo = input.logInfo ?? null
  const seqs = Array.isArray(input.seqs) ? input.seqs.slice(0, 200) : []
  const summaryText = first4k(input.summaryText)
  const config = input.config ?? {}
  const explicit = sanitizeExplicitTopics(input.explicitTopics)
  if (explicit.topics.length > 0) return { topics: explicit.topics, droppedExplicit: explicit.dropped, source: 'explicit' }

  const rules = compiledRulesFor(config)
  const scores = new Map()
  const pathScores = new Map()
  const priority = new Map()
  const paths = new Set()
  const tools = new Set()
  const pipelines = new Set()
  const keywordTexts = []

  const harvest = (text) => {
    for (const m of first4k(text).matchAll(FILE_ANCHOR_RE)) paths.add(m[0])
  }

  for (const seq of seqs) {
    const ev = events[seq]
    if (!ev) continue
    const callMap = logInfo?.callMap
    if (ev.type === 'tool/call') {
      tools.add(String(ev.data?.name ?? ''))
      const args = ev.data?.arguments
      const argText = typeof args === 'string' ? args : (args && typeof args === 'object' ? JSON.stringify(args).slice(0, 4096) : '')
      if (argText) {
        try {
          const parsed = typeof args === 'string' ? JSON.parse(args) : args
          for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'workdir', 'specFile']) {
            if (typeof parsed?.[key] === 'string') harvest(parsed[key])
          }
          if (Array.isArray(parsed?.writeScope) || Array.isArray(parsed?.reviewTargets)) {
            for (const v of [...(parsed.writeScope ?? []), ...(parsed.reviewTargets ?? [])]) if (typeof v === 'string') harvest(v)
          }
          if (typeof parsed?.mode === 'string') pipelines.add(parsed.mode)
          if (typeof parsed?.prompt === 'string') keywordTexts.push(parsed.prompt.slice(0, 2048))
        } catch { /* ignore malformed args */ }
      }
    } else if (ev.type === 'tool/result') {
      const cid = ev.data?.message?.source?.callId
      const name = callMap?.get?.(cid)?.name ?? ev.data?.name ?? ev.data?.message?.toolName
      if (name) tools.add(String(name))
      const blocks = Array.isArray(ev.data?.message?.content?.[0]?.content) ? ev.data.message.content[0].content : ev.data?.message?.content
      for (const b of Array.isArray(blocks) ? blocks : []) if (b?.type === 'text' && typeof b.text === 'string') harvest(b.text)
    } else if (ev.type === 'assistant/message') {
      if (ev.ignorable === true || ev?.data?.ignorable === true) continue
      for (const block of ev.data?.message?.content ?? ev.data?.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          const cleaned = stripInjectedSystemBlocks(block.text)
          if (cleaned) { keywordTexts.push(cleaned.slice(0, 2048)) ; harvest(cleaned) }
        }
        if (block?.type === 'tool-call') {
          tools.add(String(block.name ?? ''))
          const args = typeof block.arguments === 'string' ? (() => { try { return JSON.parse(block.arguments) } catch { return null } })() : block.arguments
          for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'workdir', 'specFile']) if (typeof args?.[key] === 'string') harvest(args[key])
        }
      }
    } else if (ev.type === 'user/message') {
      if (isNonHumanUserEvent(ev)) continue
      for (const b of ev.data?.content ?? ev.data?.message?.content ?? []) {
        if (b?.type === 'text' && typeof b.text === 'string') {
          const cleaned = stripInjectedSystemBlocks(b.text)
          if (cleaned) { keywordTexts.push(cleaned.slice(0, 2048)) ; harvest(cleaned) }
        }
      }
    }
  }
  const cleanSummaryText = stripInjectedSystemBlocks(summaryText)
  if (cleanSummaryText) { keywordTexts.push(cleanSummaryText) ; harvest(cleanSummaryText) }

  const keywordBlob = keywordTexts.join('\n').toLowerCase()
  for (const rule of rules) {
    let pathScore = 0
    if (rule.pathRe) {
      let pathHits = 0
      for (const p of paths) if (rule.pathRe.test(p)) pathHits++
      for (const p of paths) {
        // Also count substring hits of the raw path list against known identifiers
      }
      if (pathHits) { capAdd(scores, rule.topic, 3.0 * Math.min(3, pathHits), 9.0) ; pathScore = 3.0 * Math.min(3, pathHits) }
    }
    if (rule.pipelineRe) {
      let pipeHits = 0
      for (const p of pipelines) if (rule.pipelineRe.test(p)) pipeHits++
      if (!pipeHits && rule.pipelineRe.test(keywordBlob)) pipeHits = 1
      if (pipeHits) capAdd(scores, rule.topic, 2.5 * Math.min(2, pipeHits), 5.0)
    }
    if (rule.toolRe) {
      let toolHits = 0
      for (const t of tools) if (rule.toolRe.test(t)) toolHits++
      if (toolHits) capAdd(scores, rule.topic, 2.0 * Math.min(2, toolHits), 4.0)
    }
    if (rule.keywordRe) {
      const matches = keywordBlob.match(rule.keywordRe instanceof RegExp ? new RegExp(rule.keywordRe.source, 'g') : /.^/g)
      const distinct = new Set(matches ?? [])
      if (distinct.size) capAdd(scores, rule.topic, 1.0 * Math.min(3, distinct.size), 3.0)
    }
    if (scores.has(rule.topic)) {
      pathScores.set(rule.topic, Math.min(9, pathScore))
      priority.set(rule.topic, rule.priority)
    }
  }

  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]
    || (pathScores.get(b[0]) ?? 0) - (pathScores.get(a[0]) ?? 0)
    || (priority.get(b[0]) ?? 0) - (priority.get(a[0]) ?? 0)
    || a[0].localeCompare(b[0]))
  if (!sorted.length) return { topics: ['general'], droppedExplicit: explicit.dropped, source: 'fallback' }
  const top = sorted[0][1]
  const kept = sorted.filter(([topic, score]) => score >= 2.0 && score >= 0.35 * top).map(([topic]) => topic)
  if (!kept.length) return { topics: ['general'], droppedExplicit: explicit.dropped, source: 'fallback' }
  return { topics: kept.slice(0, MAX_TOPICS_PER_SPAN), droppedExplicit: explicit.dropped, source: 'inferred' }
}

/** Topics on the last non-carried `[Compact ...]` header only. An outer header without `topics:` does not inherit an inner one (D3). */
export function parseHeaderTopics(text) {
  COMPACT_HEADER_TOKEN_RE.lastIndex = 0
  let saw = false
  let last = ''
  for (const m of String(text ?? '').matchAll(COMPACT_HEADER_TOKEN_RE)) {
    if (m.groups?.carried) continue
    saw = true
    last = m.groups?.topics ?? ''
  }
  if (!saw || !last) return []
  const slugs = String(last).split(',').map(normalizeTopicName).filter(Boolean)
  return [...new Set(slugs)].slice(0, MAX_TOPICS_PER_SPAN)
}

export function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id ?? session?.meta?.id ?? ''
  return typeof id === 'string' ? id : ''
}

export function resolveCompactConfigDir(config = {}) {
  const dir = config?.compactConfigDir ?? config?.storageDir ?? config?.configDir
  if (typeof dir === 'string' && dir.trim()) return dir
  return join(resolveDshHome(), 'context-compact')
}

/** `@span:S1-2+S3-4` with an optional `turns:` suffix removed. */
export function normalizeSpanTag(raw) {
  let s = String(raw ?? '').trim()
  if (!s) return ''
  s = s.replace(/^\[recall:\s*/i, '').replace(/\]$/, '').trim()
  s = s.replace(/\s+turns:[\d,.\-]+$/i, '').trim()
  const m = /@span:(S\d+-\d+(?:\+S\d+-\d+)*)/i.exec(s)
  return m ? `@span:${m[1]}` : ''
}

/** `turns:385..387` / `385..387` / `257,259..260`. */
export function normalizeTurnsKey(raw) {
  let s = String(raw ?? '').trim().replace(/^turns:/i, '').trim()
  if (!s || !/^[\d]+(?:\.\.[\d]+)?(?:,[\d]+(?:\.\.[\d]+)?)*$/.test(s)) return ''
  return s
}

/** Stable prefix of a summary body. Headers and recall tags do not affect the hash. */
export function summaryPrefixHash(text) {
  const headerRe = /\[Compact(?:\s+(?:carried|turns:[\d,.\-]+|tok:~?\d+(?:\.\d+)?k?|topics:[a-z0-9,-]+|origin:(?:main|auto|mixed|pending)|at:[^\]]+))*\]/gi
  const closeRe = /\[recall:\s*@span:S\d+-\d+(?:\+S\d+-\d+)*(?:\s+turns:[\d,.\-]+)?\]/gi
  const prefix = String(text ?? '')
    .replace(headerRe, ' ')
    .replace(closeRe, ' ')
    .replace(/<\/?compacted-summary>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
  if (!prefix) return ''
  return createHash('sha256').update(prefix).digest('hex').slice(0, 16)
}

/**
 * Split a `<compacted-summary>` body into content stages.
 * An empty `[Compact carried turns:X]` wrapper donates X to the following stage
 * so multi-carried blocks are not dropped (D3).
 */
export function extractContentStages(text) {
  const raw = String(text ?? '')
  COMPACT_HEADER_TOKEN_RE.lastIndex = 0
  const matches = [...raw.matchAll(COMPACT_HEADER_TOKEN_RE)]
  const stages = []
  let donatedTurns = ''
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]
    const start = m.index + m[0].length
    const end = i + 1 < matches.length ? matches[i + 1].index : raw.length
    const body = raw.slice(start, end).trim()
    const ownTurns = normalizeTurnsKey(m.groups?.turns ?? '')
    if (m.groups?.carried && !body) {
      donatedTurns = ownTurns || donatedTurns
      continue
    }
    const turns = ownTurns || donatedTurns
    const carried = Boolean(m.groups?.carried) || Boolean(donatedTurns)
    donatedTurns = ''
    SPAN_CLOSE_TAG_RE.lastIndex = 0
    const spans = [...body.matchAll(SPAN_CLOSE_TAG_RE)]
    const span = normalizeSpanTag(spans.at(-1)?.groups?.tag ?? '')
    const inline = m.groups?.topics
      ? [...new Set(String(m.groups.topics).split(',').map(normalizeTopicName).filter(Boolean))].slice(0, MAX_TOPICS_PER_SPAN)
      : []
    if (!body && !span) continue
    const rangePairs = span ? [...span.matchAll(/S(\d+)-(\d+)/g)].map((x) => [Number(x[1]), Number(x[2])]) : []
    stages.push({
      carried,
      turns,
      inline,
      span,
      body,
      minLeaf: rangePairs[0]?.[0] ?? null,
      maxLeaf: rangePairs.at(-1)?.[1] ?? null,
    })
  }
  return stages
}

const EMPTY_BACKFILL = Object.freeze({
  bySpan: new Map(), byTurns: new Map(), byNode: new Map(), byPrefix: new Map(), stamp: '0', path: '',
})
const backfillCache = new Map()

export const DEFAULT_MAIN_SESSION_IDS = Object.freeze([
  'session-00000000-0000-4000-8000-000000000001',
  '00000000-0000-7000-8000-000000000002',
])

export function resolveMainSessionIds(env = process.env) {
  const raw = typeof env?.DSH_MAIN_SESSION_IDS === 'string' ? env.DSH_MAIN_SESSION_IDS : ''
  const parsed = [...new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))]
  return parsed.length ? Object.freeze(parsed) : DEFAULT_MAIN_SESSION_IDS
}

export function buildSidecarSessionAliases(ids) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).map((s) => String(s || '').trim()).filter(Boolean))]
  const map = {}
  for (const id of unique) {
    map[id] = Object.freeze(unique.filter((other) => other !== id))
  }
  return Object.freeze(map)
}

export function resolveSidecarSessionAliases(env = process.env) {
  return buildSidecarSessionAliases(resolveMainSessionIds(env))
}

/** Sidecar files for the main controller pair can be stored under either configured id. */
export const SIDECAR_SESSION_ALIASES = buildSidecarSessionAliases(resolveMainSessionIds())

export function topicBackfillHasEntries(data) {
  if (!data) return false
  return (data.bySpan?.size || 0) + (data.byTurns?.size || 0) + (data.byNode?.size || 0) + (data.byPrefix?.size || 0) > 0
}

export function clearTopicBackfillCache() {
  backfillCache.clear()
}

function indexBackfill(parsed) {
  const bySpan = new Map()
  const byTurns = new Map()
  const byNode = new Map()
  const byPrefix = new Map()
  const put = (map, key, topics) => {
    const slugs = sanitizeExplicitTopics(topics).topics
    if (!key || !slugs.length) return
    if (!map.has(key)) map.set(key, slugs)
  }
  const take = (entry) => {
    const topics = entry?.topics
    if (entry?.span) put(bySpan, normalizeSpanTag(entry.span), topics)
    for (const turns of [entry?.turns, ...(Array.isArray(entry?.turnKeys) ? entry.turnKeys : [])]) {
      put(byTurns, normalizeTurnsKey(turns), topics)
    }
    const nodes = entry?.node != null ? [entry.node] : []
    if (Array.isArray(entry?.nodes)) nodes.push(...entry.nodes)
    for (const node of nodes) put(byNode, String(node), topics)
    if (entry?.prefix) put(byPrefix, String(entry.prefix), topics)
  }
  if (Array.isArray(parsed?.entries)) for (const entry of parsed.entries) take(entry)
  for (const [key, topics] of Object.entries(parsed?.bySpan ?? {})) put(bySpan, normalizeSpanTag(key), topics)
  for (const [key, topics] of Object.entries(parsed?.byTurns ?? {})) put(byTurns, normalizeTurnsKey(key), topics)
  for (const [key, topics] of Object.entries(parsed?.byNode ?? {})) put(byNode, String(key), topics)
  for (const [key, topics] of Object.entries(parsed?.byPrefix ?? {})) put(byPrefix, String(key), topics)
  return { bySpan, byTurns, byNode, byPrefix }
}

/** Read one `<configDir>/topic-backfill/<sessionId>.json`. Cached by mtime+size. Missing file is empty. */
function loadTopicBackfillFile(sessionId, config = {}) {
  if (!sessionId || typeof sessionId !== 'string') return EMPTY_BACKFILL
  const file = join(resolveCompactConfigDir(config), 'topic-backfill', `${sessionId}.json`)
  let st
  try { st = statSync(file) } catch { return EMPTY_BACKFILL }
  const stamp = `${st.mtimeMs}:${st.size}`
  const cached = backfillCache.get(file)
  if (cached && cached.stamp === stamp) return cached.data
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return EMPTY_BACKFILL }
  const indexed = indexBackfill(parsed)
  const data = { ...indexed, stamp, path: file }
  backfillCache.set(file, { stamp, data })
  return data
}

/** Read the session file. If it has no entries, try the known id alias. Primary file wins when it has topics. */
export function loadTopicBackfill(sessionId, config = {}) {
  const direct = loadTopicBackfillFile(sessionId, config)
  if (topicBackfillHasEntries(direct)) return direct
  const aliases = config?.sessionAliases || resolveSidecarSessionAliases(config?.env || process.env)
  for (const alt of aliases[sessionId] || SIDECAR_SESSION_ALIASES[sessionId] || []) {
    const aliased = loadTopicBackfillFile(alt, config)
    if (topicBackfillHasEntries(aliased)) return aliased
  }
  return direct
}

/** Span, then turns, then node id, then summary prefix hash. */
export function lookupBackfillTopics(backfill, hint = {}) {
  if (!backfill) return []
  const span = normalizeSpanTag(hint.span ?? hint.spanTag ?? '')
  if (span && backfill.bySpan.has(span)) return backfill.bySpan.get(span)
  const turns = normalizeTurnsKey(hint.turns ?? '')
  if (turns && backfill.byTurns.has(turns)) return backfill.byTurns.get(turns)
  if (hint.node != null && hint.node !== '' && backfill.byNode.has(String(hint.node))) return backfill.byNode.get(String(hint.node))
  const prefix = hint.prefix || (hint.text ? summaryPrefixHash(hint.text) : '')
  if (prefix && backfill.byPrefix.has(prefix)) return backfill.byPrefix.get(prefix)
  return []
}

/**
 * Read-only 3-tier topic resolver for any checkpoint event (I-P1, C-10).
 * Memoized per (session, checkpointSeq, rulesHash). Tier 3 header parse applies only to
 * records whose events are missing; metadata always wins over text.
 */
const checkpointTopicCache = new WeakMap()

function checkpointText(checkpointEv) {
  if (!checkpointEv) return ''
  if (typeof checkpointEv.data?.summary === 'string') return checkpointEv.data.summary
  return (checkpointEv.data?.content ?? []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n')
}

export function resolveCheckpointTopics(session, checkpointEv, events, logInfo, config = {}, summaryEvent = null) {
  if (!checkpointEv) return ['general']
  const cacheSession = session && typeof session === 'object' ? session : null
  const hash = rulesHashOfConfig(config)
  const backfill = config?.topicIndexing === false
    ? EMPTY_BACKFILL
    : loadTopicBackfill(sessionIdOf(session), config)
  let perSession = cacheSession ? checkpointTopicCache.get(cacheSession) : null
  if (cacheSession && !perSession) { perSession = new Map() ; checkpointTopicCache.set(cacheSession, perSession) }
  const cacheKey = `${checkpointEv.seq}:${hash}:${backfill.stamp}`
  const cached = perSession?.get(cacheKey)
  if (cached) return cached

  const text = checkpointText(checkpointEv)
  let topics = null
  // 1. Inline header on the outer non-carried token always wins.
  const headerTopics = parseHeaderTopics(text)
  if (headerTopics.length) topics = headerTopics
  if (!topics) {
    // 2. Sidecar, only when that header has no topics:.
    SPAN_CLOSE_TAG_RE.lastIndex = 0
    const span = [...text.matchAll(SPAN_CLOSE_TAG_RE)].at(-1)?.groups?.tag ?? ''
    COMPACT_HEADER_TOKEN_RE.lastIndex = 0
    let turns = ''
    for (const m of text.matchAll(COMPACT_HEADER_TOKEN_RE)) {
      if (m.groups?.carried) continue
      if (m.groups?.turns) turns = m.groups.turns
    }
    const fb = lookupBackfillTopics(backfill, { span, turns, node: checkpointEv.seq, text })
    if (fb.length) topics = fb
  }
  if (!topics) {
    // 3. Structured metadata, then 4. inference.
    const metaData = summaryEvent?.data?.topics ?? (events?.[checkpointEv.sourceEventSeqs?.[1] ?? -1]?.type === 'compaction/summary' ? events[checkpointEv.sourceEventSeqs[1]].data?.topics : null)
    if (Array.isArray(metaData)) topics = metaData.length ? metaData.map(normalizeTopicName).filter(Boolean) : ['general']
    if (!topics || !topics.length) {
      const ownLeaves = resolveOwnLeaves(events, checkpointEv)
      topics = inferSpanTopics({ events, logInfo, seqs: ownLeaves, summaryText: text, config }).topics
    }
  }
  const out = [...new Set(topics)].slice(0, MAX_TOPICS_PER_SPAN)
  if (!out.length) out.push('general')
  perSession?.set(cacheKey, out)
  return out
}

/** Leaves owned by this checkpoint (first-level expansion, cheap). */
function resolveOwnLeaves(events, checkpointEv) {
  if (!events || !checkpointEv) return []
  const seqs = Array.isArray(checkpointEv.sourceEventSeqs) ? checkpointEv.sourceEventSeqs : [checkpointEv.seq]
  const out = []
  for (const seq of seqs) {
    const ev = events[seq]
    if (ev && ev.surfaceOp === 'append') out.push(seq)
  }
  return out
}
