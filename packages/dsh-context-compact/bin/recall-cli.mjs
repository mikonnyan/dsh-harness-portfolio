/**
 * Read-only context_recall for hosts that cannot call the DSH tool
 * (Cursor ACP grok-go). Never writes session logs, sidecars, or checkpoints.
 *
 *   node recall-cli.mjs <target> [mode] [query] [line_range] [--session=<childSessionId>]
 *
 * Without `--session` it replays the synthetic CLI child against the main pair.
 * With `--session=<id>` it loads that real child from disk and walks its
 * `parentSessionId` chain up to 4 hops (cycle-safe) to the nearest ancestor
 * that owns checkpoints, so a grandchild of a fresh sub-session still lands on
 * the main session's archive.
 *
 * Penetrates the configured main session pair (via `DSH_MAIN_SESSION_IDS`,
 * falling back to synthetic placeholder IDs) and its topic sidecar.
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { executeRecall } from '../lib/index.js'
import { compactionSpanCount, parentSessionIdOf, aliasIds, MAX_ANCESTOR_HOPS } from '../lib/parent-recall.js'
import { resolveMainSessionIds } from '../lib/topics.js'

export const MAIN_SESSION_IDS = resolveMainSessionIds()
const ZSTD_MAGIC = 4247762216
const SESSION_FLAG = '--session='

export function resolveRecallHome(env = process.env) {
  const override = typeof env.DSH_RECALL_HOME === 'string' ? env.DSH_RECALL_HOME.trim() : ''
  if (override) return override
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return home || join(homedir(), '.dsh')
}

/** Split `--session=<childId>` out of argv so a real child session can be replayed. */
export function parseRecallFlags(argv) {
  const positional = []
  const flags = { childSessionId: '' }
  for (const token of Array.isArray(argv) ? argv : []) {
    if (typeof token === 'string' && token.startsWith(SESSION_FLAG)) {
      flags.childSessionId = token.slice(SESSION_FLAG.length).trim()
      continue
    }
    positional.push(token)
  }
  return { positional, flags }
}

export function parseRecallArgv(argv) {
  const [target, mode, query, lineRangeRaw] = parseRecallFlags(argv).positional
  if (!target || target.startsWith('-')) {
    throw new Error('usage: node recall-cli.mjs <target> [mode] [query] [line_range]')
  }
  const args = { target }
  if (mode) args.mode = mode
  if (query) args.query = query
  if (lineRangeRaw) {
    const match = /^\[?\s*(\d+)\s*[,:-]\s*(\d+)\s*\]?$/.exec(lineRangeRaw)
    if (!match) throw new Error('line_range must look like 1,20 or [1,20]')
    args.line_range = [Number(match[1]), Number(match[2])]
  }
  return args
}

export function scanZstdFrames(buffer) {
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

export function decodeSessionBytes(buffer, zstd) {
  const text = zstd ? decodeZstdJsonl(buffer) : buffer.toString('utf8')
  const events = []
  const headerEvents = []
  for (const line of text.split(/\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const event = JSON.parse(trimmed)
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

function decodeZstdJsonl(buffer) {
  const { frames } = scanZstdFrames(buffer)
  const parts = []
  for (const frame of frames) parts.push(zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8'))
  return parts.join('')
}

export function findSessionArtifact(home, id) {
  const root = join(home, 'sessions')
  if (!existsSync(root)) return null
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const dir = join(root, project.name, id)
    for (const name of ['session.jsonl.zstd', 'session.jsonl']) {
      const file = join(dir, name)
      if (existsSync(file)) return file
    }
  }
  return null
}

function isCheckpoint(event) {
  return Boolean(event?.type === 'user/message' && event.surfaceOp !== 'append'
    && (event.data?.source?.kind === 'compact-checkpoint'
      || (event.data?.source?.kind === 'plugin' && event.data.source.plugin === 'compact')))
}

const PROTECTED_LINEAGE_HEADER_KEYS = new Set(['parentSession', 'parentSessionId', 'parentId', 'rootSessionId'])
const SESSION_TOP_LEVEL_SKIP_KEYS = new Set(['type', 'seq', 'time', 'data', 'config', 'header'])

/** Fold every header payload on the log (session/request headers) into one header. */
export function foldHeaders(events) {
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

export function sessionFromEvents(id, events) {
  const nodes = []
  for (let i = 0; i < events.length; i++) if (isCheckpoint(events[i])) nodes.push(events[i].seq ?? i)
  return {
    id,
    header: { ...foldHeaders(events), id },
    events,
    surface: { nodes, replaceGeneration: nodes.length ? 1 : 0 },
    snapshotEvents() { return events },
  }
}

export function loadSessionById(home, id) {
  const file = findSessionArtifact(home, id)
  if (!file) return null
  const bytes = readFileSync(file)
  const events = decodeSessionBytes(bytes, file.endsWith('.zstd'))
  return sessionFromEvents(id, events)
}

/**
 * Load a child session and walk its `parentSessionId` chain from disk, at most
 * `maxHops` levels up, cycle-safe via a visited set (a self-parent or an
 * A->B->A loop stops on the first repeat instead of looping forever).
 */
export function loadAncestorChain(home, childId, maxHops = MAX_ANCESTOR_HOPS) {
  const sessions = new Map()
  const visited = new Set()
  const chain = []
  const child = childId ? loadSessionById(home, childId) : null
  if (child) {
    sessions.set(childId, child)
    visited.add(childId)
  }
  let current = child
  for (let hop = 1; hop <= maxHops && current; hop++) {
    const parentId = parentSessionIdOf(current)
    if (!parentId || visited.has(parentId)) break
    visited.add(parentId)
    let parent = loadSessionById(home, parentId)
    if (!parent) {
      for (const alt of aliasIds(parentId)) {
        if (alt === parentId) continue
        parent = loadSessionById(home, alt)
        if (parent) break
      }
    }
    chain.push({ id: parentId, hop, loaded: Boolean(parent) })
    if (!parent) break
    sessions.set(parentId, parent)
    current = parent
  }
  return { child, sessions, chain, visited }
}

export function foldedModel(events) {
  let config = null
  let seq = null
  for (const event of events) {
    if (event?.type !== 'request/header') continue
    const next = event.data?.header?.config
    if (next && typeof next === 'object') {
      config = next
      seq = event.seq
    }
  }
  if (!config) return null
  return { provider: config.provider ?? null, model: config.model ?? null, seq }
}

export function readFoldedModel(file) {
  const bytes = readFileSync(file)
  return foldedModel(decodeSessionBytes(bytes, file.endsWith('.zstd')))
}

export function recallMain(argv, env = process.env) {
  const args = parseRecallArgv(argv)
  const home = resolveRecallHome(env)
  const mainIds = resolveMainSessionIds(env)
  const sessions = new Map()
  for (const id of mainIds) {
    const session = loadSessionById(home, id)
    if (session) sessions.set(id, session)
  }
  const envChild = typeof env.DSH_RECALL_CHILD_SESSION === 'string' ? env.DSH_RECALL_CHILD_SESSION.trim() : ''
  const childId = parseRecallFlags(argv).flags.childSessionId || envChild
  let child = null
  if (childId) {
    const chain = loadAncestorChain(home, childId)
    if (chain.child) {
      for (const [id, session] of chain.sessions) if (!sessions.has(id)) sessions.set(id, session)
      child = chain.child
    }
  }
  if (!child) {
    let parentId = mainIds[0] || ''
    let best = -1
    for (const [id, session] of sessions) {
      const count = compactionSpanCount(session)
      if (count > best) { best = count; parentId = id }
    }
    child = {
      id: 'recall-cli',
      header: { id: 'recall-cli', parentSessionId: parentId },
      events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
      surface: { nodes: [0], replaceGeneration: 0 },
      snapshotEvents() { return this.events },
    }
  }
  return executeRecall(child, args, {
    sessions,
    allowSidecarFallback: true,
    compactConfig: { topicIndexing: true, dshHome: home, compactConfigDir: join(home, 'context-compact'), env },
  })
}

function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  return import.meta.url === pathToFileURL(entry).href
}

if (isDirectRun()) {
  try {
    const result = recallMain(process.argv.slice(2))
    const text = typeof result?.text === 'string' ? result.text : JSON.stringify(result ?? null)
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  } catch (error) {
    process.stderr.write(`${error?.message || error}\n`)
    process.exitCode = 1
  }
}

export const RECALL_CLI_PATH = fileURLToPath(import.meta.url)
