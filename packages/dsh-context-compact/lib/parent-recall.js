/**
 * Read-only parent penetration for context_recall.
 * A child with zero compaction checkpoints can read a parent session or its
 * topic sidecar. The returned view has no append and does not share surface nodes.
 */
import { isSensitiveOrRpSession, loadSessionById } from './archive-scan.js'
import { loadTopicBackfill, resolveSidecarSessionAliases, sessionIdOf, SIDECAR_SESSION_ALIASES, topicBackfillHasEntries } from './topics.js'

function activeSidecarAliases(env = process.env) {
  return typeof env?.DSH_MAIN_SESSION_IDS === 'string' && env.DSH_MAIN_SESSION_IDS.trim()
    ? resolveSidecarSessionAliases(env)
    : SIDECAR_SESSION_ALIASES
}

export function aliasIds(sessionId, env = process.env) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!id) return []
  const aliases = activeSidecarAliases(env)
  return [id, ...(aliases[id] || [])]
}

export function parentSessionIdOf(session) {
  const header = session?.header || {}
  const origin = session?.origin || header.origin || session?.meta?.origin || {}
  const meta = session?.meta || {}
  const ids = [
    header.parentSessionId, header.parentSession,
    origin.parentSessionId, origin.parentSession,
    meta.parentSessionId, meta.parentSession,
    session?.parentSessionId, session?.parentSession,
  ]
  for (const id of ids) {
    if (typeof id === 'string' && id.trim()) return id.trim()
  }
  return ''
}

export function isParentPenetratingTarget(target) {
  const base = String(target ?? '').split('?')[0].trim()
  if (/^@topics$/i.test(base)) return true
  if (/^@topic:[a-z0-9_,-]+$/i.test(base)) return true
  if (/^(?:@span:)?S\d+\s*-\s*\d+/i.test(base)) return true
  return false
}

function isCheckpoint(ev) {
  return Boolean(ev?.type === 'user/message' && ev.surfaceOp !== 'append'
    && (ev.data?.source?.kind === 'compact-checkpoint'
      || (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'compact')))
}

export function eventsOfSession(session) {
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const ev = session.snapshotEvents()
      if (Array.isArray(ev)) return ev
    } catch { /* fall through */ }
  }
  return Array.isArray(session?.events) ? session.events : []
}

export function compactionSpanCount(session) {
  const events = eventsOfSession(session)
  let n = 0
  for (let i = 0; i < events.length; i++) if (isCheckpoint(events[i])) n++
  return n
}

function checkpointSeqs(events) {
  const seqs = []
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (!isCheckpoint(ev)) continue
    seqs.push(typeof ev.seq === 'number' ? ev.seq : i)
  }
  return seqs
}

/** Detached view. No append, and surface.nodes is a copy. */
export function asReadOnlyRecallView(session) {
  if (!session || typeof session !== 'object') return null
  if (session.__parentRecallView) return session
  const events = eventsOfSession(session).slice()
  const id = sessionIdOf(session) || session?.header?.id || ''
  const sourceNodes = [...(session.surface?.nodes ?? [])]
  const cps = checkpointSeqs(events)
  const surfaceHasCheckpoint = cps.some((seq) => sourceNodes.includes(seq))
  const nodes = surfaceHasCheckpoint || !cps.length ? sourceNodes : [...sourceNodes, ...cps]
  return {
    __parentRecallView: true,
    id,
    header: { ...(session.header || {}), id: session.header?.id || id },
    meta: session.meta && typeof session.meta === 'object' ? { ...session.meta } : {},
    events,
    surface: { nodes, replaceGeneration: session.surface?.replaceGeneration ?? 0 },
    snapshotEvents() { return events },
  }
}

function coerceSession(registry, item) {
  if (item && typeof item === 'object') return item
  if (typeof item === 'string' && registry && typeof registry.get === 'function') {
    try { return registry.get(item) || null } catch { return null }
  }
  return null
}

export function listSessions(registry) {
  if (!registry) return []
  let raw = []
  if (Array.isArray(registry)) raw = registry
  else if (registry instanceof Map) raw = [...registry.values()]
  else if (typeof registry.list === 'function') {
    try {
      const listed = registry.list()
      if (Array.isArray(listed)) raw = listed
    } catch { /* ignore */ }
  }
  if (!raw.length && typeof registry.values === 'function' && !(registry instanceof Map)) {
    try { raw = [...registry.values()] } catch { /* ignore */ }
  }
  const out = []
  for (const item of raw) {
    const session = coerceSession(registry, item)
    if (session) out.push(session)
  }
  return out
}

function findByIds(registry, ids) {
  const wanted = ids.filter(Boolean)
  if (!wanted.length) return null
  if (registry && typeof registry.get === 'function' && !Array.isArray(registry)) {
    for (const id of wanted) {
      try {
        const hit = registry.get(id)
        if (hit && typeof hit === 'object') return hit
      } catch { /* ignore */ }
    }
  }
  const wantedSet = new Set(wanted)
  for (const session of listSessions(registry)) {
    if (wantedSet.has(sessionIdOf(session)) || wantedSet.has(session?.header?.id)) return session
  }
  return null
}

function sensitiveBlocked(caller, target) {
  try { return isSensitiveOrRpSession(target) && !isSensitiveOrRpSession(caller) } catch { return false }
}

/** Hard cap on how far up the `parentSessionId` chain a recall may climb. */
export const MAX_ANCESTOR_HOPS = 4

function findInRegistries(ids, sessions, archives) {
  const mem = findByIds(sessions, ids)
  if (mem) return { session: mem, via: 'parent-memory' }
  const arch = findByIds(archives, ids)
  if (arch) return { session: arch, via: 'parent-archive' }
  return { session: null, via: '' }
}

/**
 * Multi-hop ancestor walk (main -> child -> grandchild read backwards).
 * Cycle-safe: the `visited` set is seeded with the caller's own id, so a
 * self-parent or an A->B->A loop terminates on the first repeat. Bounded by
 * `MAX_ANCESTOR_HOPS`. Returns the nearest ancestor that owns checkpoints,
 * plus every ancestor id seen on the way (used for the sidecar fallback).
 */
export function walkAncestorChain(session, options = {}, selfId = sessionIdOf(session)) {
  const visited = new Set()
  if (selfId) visited.add(selfId)
  const chainIds = []
  let current = session
  for (let hop = 1; hop <= MAX_ANCESTOR_HOPS; hop++) {
    const parentId = parentSessionIdOf(current)
    if (!parentId || visited.has(parentId)) break
    visited.add(parentId)
    chainIds.push(parentId)
    const found = findInRegistries(aliasIds(parentId), options.sessions, options.archives)
    const hit = found.session
    if (hit && sessionIdOf(hit) !== selfId && compactionSpanCount(hit) > 0) {
      return { chosen: hit, via: found.via, hops: hop, chainIds, visited }
    }
    current = hit
    if (!current) break
  }
  return { chosen: null, via: '', hops: 0, chainIds, visited }
}

function pickRichest(registry, selfId, caller) {
  const namedRank = new Map(Object.keys(activeSidecarAliases()).map((id, i) => [id, i]))
  let best = null
  let bestCount = 0
  let bestRank = Number.POSITIVE_INFINITY
  for (const session of listSessions(registry)) {
    const id = sessionIdOf(session)
    if (!id || id === selfId) continue
    if (parentSessionIdOf(session)) continue
    const count = compactionSpanCount(session)
    if (count <= 0) continue
    if (sensitiveBlocked(caller, session) && !namedRank.has(id)) continue
    const rank = namedRank.has(id) ? namedRank.get(id) : 1000
    if (count > bestCount || (count === bestCount && rank < bestRank)) {
      best = session
      bestCount = count
      bestRank = rank
    }
  }
  return best
}

function lookupEnabled(options) {
  if (!options || options.parentRecallApplied) return false
  if (options.allowSidecarFallback === true) return true
  if (options.sessions) return true
  if (options.archives) return true
  if (options.fallbackSession) return true
  if (options.compactConfig || options.config) return true
  return false
}

function sessionFromSidecar(preferredIds, config) {
  const seed = Array.isArray(preferredIds) ? preferredIds : [preferredIds]
  const env = config?.env || process.env
  const aliases = activeSidecarAliases(env)
  const ids = []
  for (const id of [...seed.flatMap((one) => aliasIds(one, env)), ...Object.keys(aliases)]) {
    if (id && !ids.includes(id)) ids.push(id)
  }
  for (const id of ids) {
    const data = loadTopicBackfill(id, config || {})
    if (!topicBackfillHasEntries(data)) continue
    return synthesizeSidecarSession(id, data)
  }
  return null
}

function synthesizeSidecarSession(id, data) {
  const events = []
  const nodes = []
  let seq = 0
  const pushPair = (text, spanLabel) => {
    const leafSeq = seq++
    const cpSeq = seq++
    events[leafSeq] = {
      seq: leafSeq, type: 'user/message', surfaceOp: 'append',
      data: { content: [{ type: 'text', text: `sidecar-span ${spanLabel}` }] },
    }
    events[cpSeq] = {
      seq: cpSeq, type: 'user/message', surfaceOp: { op: 'replace', start: leafSeq, end: leafSeq },
      sourceEventSeqs: [leafSeq],
      data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text }] },
    }
    nodes.push(cpSeq)
  }
  let spans = 0
  for (const [span, topics] of data.bySpan || []) {
    if (spans >= 24) break
    const topicsLabel = (topics || []).join(',') || 'general'
    pushPair(`[Compact topics:${topicsLabel}] sidecar stage [recall: ${span}]`, span)
    spans++
  }
  let turns = 0
  for (const [turnKey, topics] of data.byTurns || []) {
    if (turns >= 8) break
    if (spans + turns >= 24) break
    const topicsLabel = (topics || []).join(',') || 'general'
    pushPair(`[Compact topics:${topicsLabel}] sidecar turns ${turnKey}`, `turns:${turnKey}`)
    turns++
  }
  return {
    id, header: { id }, events, surface: { nodes, replaceGeneration: 0 },
    snapshotEvents() { return events },
  }
}

export function pickParentRecallSync(session, args = {}, options = {}) {
  if (!lookupEnabled(options)) return null
  if (!isParentPenetratingTarget(args?.target)) return null
  if (compactionSpanCount(session) > 0) return null
  const selfId = sessionIdOf(session)
  const chain = walkAncestorChain(session, options, selfId)
  const parentId = chain.chainIds[0] || parentSessionIdOf(session)
  const config = options.compactConfig || options.config || {}
  let chosen = chain.chosen
  let via = chain.via
  let hops = chain.hops
  if (!chosen && options.fallbackSession && compactionSpanCount(options.fallbackSession) > 0) {
    chosen = options.fallbackSession
    via = options.fallbackVia || 'fallback'
  }
  if (!chosen) {
    const rich = pickRichest(options.sessions, selfId, session)
    if (rich) { chosen = rich; via = 'richest-memory' }
  }
  if (!chosen && (options.allowSidecarFallback === true || options.compactConfig || options.config)) {
    const side = sessionFromSidecar(chain.chainIds.length ? chain.chainIds : [parentId], config)
    if (side && compactionSpanCount(side) > 0) {
      const sideId = sessionIdOf(side) || parentId
      const hopIdx = chain.chainIds.findIndex((cid) => aliasIds(cid).includes(sideId))
      return {
        view: asReadOnlyRecallView(side),
        via: 'sidecar',
        hops: hopIdx >= 0 ? hopIdx + 1 : 0,
        sourceId: sideId,
      }
    }
  }
  if (!chosen) return null
  const view = asReadOnlyRecallView(chosen)
  if (!view || view === session) return null
  return { view, via, hops, sourceId: sessionIdOf(chosen) || sessionIdOf(view) }
}

/**
 * Pre-load every ancestor archive the synchronous picker may need, walking the
 * `parentSessionId` chain up to `MAX_ANCESTOR_HOPS` hops with the same cycle
 * guard as `walkAncestorChain`. A direct parent that has no checkpoints of its
 * own (a fresh sub-session) must not stop a grandchild from reaching the root.
 */
export async function loadParentArchiveMap(child, ctx, signal, args) {
  const map = new Map()
  if (!isParentPenetratingTarget(args?.target) || compactionSpanCount(child) > 0) return map
  const visited = new Set()
  const selfId = sessionIdOf(child)
  if (selfId) visited.add(selfId)
  let current = child
  for (let hop = 1; hop <= MAX_ANCESTOR_HOPS; hop++) {
    if (signal?.aborted) break
    const parentId = parentSessionIdOf(current)
    if (!parentId || visited.has(parentId)) break
    visited.add(parentId)
    let loaded = null
    for (const id of aliasIds(parentId)) {
      try {
        const hit = await loadSessionById(ctx, id, signal)
        if (hit) {
          map.set(id, hit)
          if (!loaded) loaded = hit
        }
      } catch { /* archive miss is not a recall failure */ }
    }
    current = loaded
    if (!current) break
  }
  return map
}
