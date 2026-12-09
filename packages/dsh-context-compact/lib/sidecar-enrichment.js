/** Asynchronous LLM enrichment. No function in this module mutates a Session. */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
const { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } = fs
import { dirname, join } from 'node:path'
import { normalizeTopicName, resolveCompactConfigDir, summaryPrefixHash } from './topics.js'

export const SIDECAR_LLM_FILE = 'sidecar-llm.json'
export const SIDECAR_LLM_SCHEMA = 'sidecar-llm-v1'
export const SIDECAR_LLM_VERSION = 1
export const SIDECAR_LLM_PROMPT_VERSION = 'enrich-v1'
const SENSITIVE = /domain-guard|isolated-domain|private-sync|creative-assets|canonical-lore|private-rp|\bRP\b/i
const HASH_ALG = 'sha256'
const storeCache = new Map()

export function resolveSidecarLlmConfig(raw = {}) {
  const source = raw?.sidecarLlmEnrichment || raw?.sidecarLlm || {}
  return {
    enabled: source.enabled === true,
    sensitiveMac: source.sensitiveMac === true,
    timeoutMs: Number.isFinite(source.timeoutMs) && source.timeoutMs > 0 ? source.timeoutMs : 8000,
    batchSize: Math.min(3, Math.max(1, Math.floor(source.batchSize || 3))),
    maxCandidates: Math.min(200, Math.max(1, Math.floor(source.maxCandidates || 200))),
    localEndpoint: source.localEndpoint ?? (process.env.DSH_SIDECAR_LOCAL_ENDPOINT || ''),
    localModel: source.localModel || process.env.DSH_SIDECAR_LOCAL_MODEL || 'local-fast',
    macEndpoint: source.macEndpoint ?? (process.env.DSH_SIDECAR_REMOTE_ENDPOINT || ''),
    macModel: source.macModel || process.env.DSH_SIDECAR_REMOTE_MODEL || 'remote-fast',
    compactConfigDir: source.compactConfigDir || resolveCompactConfigDir(raw),
    fetchImpl: source.fetchImpl,
    maxConcurrency: Math.min(2, Math.max(1, Math.floor(source.maxConcurrency || 1))),
  }
}

export function isSensitiveContent(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) || ''
  return SENSITIVE.test(text)
}

export function sidecarLlmPath(config = {}) {
  return join(resolveSidecarLlmConfig(config).compactConfigDir, SIDECAR_LLM_FILE)
}

function validStringList(value, cap, maxLength, slug = false) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((x) => typeof x === 'string').map((x) => slug ? normalizeTopicName(x) : x.trim()).filter(Boolean).map((x) => Array.from(x).slice(0, maxLength).join('')))].slice(0, cap)
}
function cleanSummary(value) {
  let summary = String(value ?? '').trim().slice(0, 500)
  let previous
  do {
    previous = summary
    summary = summary.replace(/^(?:fix:\s*)?\[Compact(?:\s+(?:carried|turns:[\d,.\-]+|topics:[a-z0-9,-]+|origin:(?:main|auto|mixed)|at:[^\]\r\n]+))*\]\s*/i, '')
  } while (summary !== previous)
  return summary
}
function cleanRecord(record) {
  if (!record || typeof record.sha256 !== 'string' || record.schemaVersion !== SIDECAR_LLM_SCHEMA) return null
  const out = { ...record, schemaVersion: SIDECAR_LLM_SCHEMA, clean_summary: cleanSummary(record.clean_summary), canonical_topics: validStringList(record.canonical_topics, 3, 24, true), free_tags: validStringList(record.free_tags, 5, 24), entities: validStringList(record.entities, 6, 40) }
  if (record.status === 'done' && (!out.canonical_topics.length || !out.clean_summary)) return null
  return out
}
function hash(text) { return createHash(HASH_ALG).update(text).digest('hex') }
export function enrichmentFingerprint(value) {
  const fingerprint = String(value ?? '').trim().toLowerCase()
  return /^[a-f0-9]{16,64}$/.test(fingerprint) ? fingerprint : ''
}
export function sameEnrichmentFingerprint(left, right) {
  const a = enrichmentFingerprint(left)
  const b = enrichmentFingerprint(right)
  // An unpinned lookup remains backward compatible with legacy records;
  // a pinned lookup never fuses a record whose fingerprint is absent or stale.
  return !a || (Boolean(b) && a === b)
}
export function normalizeSidecarSpan(tag) { return String(tag || '').trim().replace(/^@span:/, '').replace(/\s+turns:.*$/i, '').toUpperCase() }
export function sidecarKeys({ checkpointSeq, span, hull, sha256 } = {}) {
  const keys = []
  const add = (key) => { if (key && !keys.includes(key)) keys.push(key) }
  if (Number.isSafeInteger(checkpointSeq)) add(`checkpoint:${checkpointSeq}`)
  for (const value of [span, hull]) {
    const normalized = normalizeSidecarSpan(value)
    if (normalized) add(`span:${normalized}`)
  }
  return keys
}

/** Synchronous read-only lookup, backed by a single mtime-validated in-memory copy. */
export class SidecarLlmStore {
  constructor(config = {}) {
    this.config = resolveSidecarLlmConfig(config)
    this.file = sidecarLlmPath(config)
    this.cache = null
    this.writeTail = Promise.resolve()
    this.writeSeq = 0
  }
  load() {
    try {
      const stat = requireStat(this.file)
      if (this.cache?.mtimeMs === stat.mtimeMs && this.cache?.size === stat.size) return this.cache.doc
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'))
      if (parsed?.version !== SIDECAR_LLM_VERSION || !parsed.records || typeof parsed.records !== 'object') throw new Error('invalid sidecar store')
      const doc = { version: SIDECAR_LLM_VERSION, updatedAt: parsed.updatedAt || null, records: parsed.records, index: parsed.index || {}, entries: parsed.entries || {} }
      this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, doc }
      return doc
    } catch {
      const doc = { version: SIDECAR_LLM_VERSION, updatedAt: null, records: {}, index: {}, entries: {} }
      this.cache = { mtimeMs: null, size: null, doc }
      return doc
    }
  }
  stamp() { const doc = this.load(); return `${doc.updatedAt || ''}:${Object.keys(doc.records).length}` }
  lookup(target = {}) {
    const doc = this.load()
    for (const key of sidecarKeys(target)) {
      const id = doc.index[key]
      const record = cleanRecord(doc.records[id])
      if (record && (record.sessionId == null || !target.sessionId || record.sessionId === target.sessionId) && sameEnrichmentFingerprint(target.fingerprint || target.sha256, record.fingerprint)) return record
    }
    return null
  }
  // Compatibility with existing sidecar loader tests and read-only callers.
  entry() { return this.load().entries || {} }
  enqueue(update) {
    const job = this.writeTail.then(() => this.persist(update))
    // Keep the queue alive after an I/O failure while preserving rejection for the caller.
    this.writeTail = job.catch(() => {})
    return job
  }
  async persist(update) {
    const previous = this.load()
    const records = { ...previous.records }
    const index = { ...previous.index }
    const record = cleanRecord(update.record)
    if (!record) return false
    const id = record.id || hash(`${record.sessionId}:${record.checkpointSeq}:${record.sha256}`)
    records[id] = { ...record, id }
    for (const key of sidecarKeys(record)) {
      const old = index[key]
      const previousRecord = cleanRecord(records[old])
      if (previousRecord?.status !== 'done' || !previousRecord || (record.sha256 === previousRecord.sha256 && record.status === 'done')) index[key] = id
    }
    const doc = { version: SIDECAR_LLM_VERSION, updatedAt: new Date().toISOString(), records, index, entries: previous.entries }
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const temp = `${this.file}.${process.pid}.${++this.writeSeq}.tmp`
      const handle = openSync(temp, 'wx', 0o600)
      try {
        writeFileSync(handle, JSON.stringify(doc), 'utf8')
        fsyncSync(handle)
      } finally { closeSync(handle) }
      let renamed = false
      for (let attempt = 0; attempt < 20 && !renamed; attempt += 1) {
        try {
          fs.renameSync(temp, this.file)
          renamed = true
        } catch (error) {
          if ((error?.code !== 'EPERM' && error?.code !== 'EACCES') || attempt === 19) {
            if (error?.code !== 'EPERM' && error?.code !== 'EACCES') {
              try { rmSync(temp, { force: true }) } catch {}
            }
            throw error
          }
          // Windows can transiently deny replacement while another process opens the file.
          await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)))
        }
      }
      this.cache = null
      return true
    } catch (error) {
      // Callers can retry a failed commit; the pending temp remains for EPERM/EACCES.
      throw error
    }
  }
}

function requireStat(file) { return statSync(file) }

export function getSidecarLlmStore(config = {}) {
  const file = sidecarLlmPath(config)
  if (!storeCache.has(file)) storeCache.set(file, new SidecarLlmStore(config))
  return storeCache.get(file)
}
export function clearSidecarLlmCache() { storeCache.clear() }

export function extractRawEventsSample(events = [], maxChars = 16000) {
  const output = []
  let count = 0
  const append = (value) => {
    if (typeof value !== 'string' || !value || count >= maxChars) return
    const slice = value.slice(0, Math.min(4000, maxChars - count))
    if (slice) { output.push(slice); count += slice.length }
  }
  for (const ev of events) {
    if (!ev || !['user/message', 'tool/call', 'tool/result'].includes(ev.type)) continue
    if (isSensitiveContent(ev)) return { sensitive: true, raw_events_sample: [] }
    if (ev.type === 'user/message') for (const block of ev.data?.content || []) if (block?.type === 'text') append(block.text)
    if (ev.type === 'tool/call') {
      let args = ev.data?.arguments
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = null } }
      for (const key of ['file_path', 'path', 'workdir']) append(args?.[key])
    }
    if (ev.type === 'tool/result') {
      const content = ev.data?.message?.content || ev.data?.content || []
      for (const block of Array.isArray(content) ? content : []) if (block?.type === 'text') append(block.text)
    }
  }
  return { sensitive: false, raw_events_sample: output }
}

export function buildEnrichmentPrompt(input) {
  return `Return only a JSON object with keys canonical_topics (1-3 kebab-case slugs), free_tags (0-5 strings <=24 chars), entities (0-6 strings <=40 chars), clean_summary (2-4 sentences <=300 chars). Classify the work; do not invent facts. Tags and summary must never contain paths, credentials, .env, or credential values.\nSummary:\n${input.summary}\nMetadata:\n${JSON.stringify(input.raw_events_sample)}`
}

export function parseEnrichmentResponse(text) {
  const value = JSON.parse(String(text).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim())
  const result = { canonical_topics: validStringList(value.canonical_topics, 3, 24, true), free_tags: validStringList(value.free_tags, 5, 24), entities: validStringList(value.entities, 6, 40), clean_summary: typeof value.clean_summary === 'string' ? cleanSummary(value.clean_summary) : '' }
  if (!result.canonical_topics.length || !result.clean_summary || Array.from(result.clean_summary).length > 300) throw new Error('invalid enrichment')
  return result
}

export class SidecarLlmManager {
  constructor(config = {}, options = {}) {
    this.config = resolveSidecarLlmConfig(config)
    this.fetchImpl = options.fetchImpl || this.config.fetchImpl || globalThis.fetch
    this.store = options.store || getSidecarLlmStore(config)
    this.pending = []
    this.active = new Map()
    this.activeSessions = new Set()
    this.queued = new Set()
    this.tail = Promise.resolve()
  }
  enqueue(sessionId, candidates = []) {
    if (!this.config.enabled) return 0
    for (const item of candidates) {
      if (this.queued.size + this.active.size >= this.config.maxCandidates) break
      const key = `${sessionId}:${item?.checkpointSeq}`
      const prior = this.store.lookup({ sessionId: String(sessionId), checkpointSeq: item?.checkpointSeq, span: item?.span, hull: item?.hull, fingerprint: summaryPrefixHash(item?.summary) })
      if (!item?.summary || !Number.isSafeInteger(item.checkpointSeq) || this.active.has(key) || this.queued.has(key)) continue
      if (prior?.sha256 === hash(item.summary) || (prior?.status === 'done' && prior?.span === item?.span)) continue
      this.queued.add(key)
      this.pending.push({ ...item, sessionId: String(sessionId), sha256: hash(item.summary), queueKey: key })
    }
    return this.pending.length
  }
  pump() {
    if (!this.config.enabled) return this.tail
    while (this.active.size < this.config.maxConcurrency && this.pending.length) {
      const next = this.pending.findIndex((candidate) => !this.activeSessions.has(candidate.sessionId))
      if (next < 0) break
      const [item] = this.pending.splice(next, 1)
      this.queued.delete(item.queueKey)
      this.activeSessions.add(item.sessionId)
      const job = this.process(item).catch((error) => this.failure(item, String(error?.message || error))).then((result) => this.store.enqueue(result ? { record: result } : {})).finally(() => {
        this.active.delete(item.queueKey); this.activeSessions.delete(item.sessionId)
      })
      this.active.set(item.queueKey, job)
      this.tail = Promise.all([this.tail, job]).then(() => undefined)
    }
    return this.tail
  }
  async drain() {
    while (this.pending.length || this.active.size) { this.pump(); await this.tail }
    return this.store.writeTail
  }
  async process(item) {
    const sample = extractRawEventsSample(item.events)
    const sensitive = isSensitiveContent(item.summary) || sample.sensitive
    if (sensitive && !this.config.sensitiveMac) return this.failure(item, 'sensitive-local-rules')
    const endpoint = sensitive ? this.config.macEndpoint : this.config.localEndpoint
    const model = sensitive ? this.config.macModel : this.config.localModel
    if (!endpoint) return this.failure(item, 'endpoint-unconfigured')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs)
    timer.unref?.()
    try {
      const response = await this.fetchImpl(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal, body: JSON.stringify({ model, messages: [{ role: 'user', content: buildEnrichmentPrompt({ ...item, ...sample, summary: sensitive ? '[Sensitive span: metadata omitted]' : item.summary }) }], temperature: 0 }) })
      if (!response?.ok) throw new Error(`sidecar-http-${response?.status || 'unknown'}`)
      const payload = await response.json()
      const text = payload?.choices?.[0]?.message?.content
      const content = typeof text === 'string' ? text : (Array.isArray(text) ? text.map((part) => part?.text || '').join('') : '')
      const parsed = parseEnrichmentResponse(content)
      return { ...parsed, ...item, fingerprint: summaryPrefixHash(item.summary), events: undefined, status: 'done', reason: null, model, schemaVersion: SIDECAR_LLM_SCHEMA, promptVersion: SIDECAR_LLM_PROMPT_VERSION, updatedAt: new Date().toISOString() }
    } finally { clearTimeout(timer) }
  }
  failure(item, reason) {
    return { ...item, events: undefined, canonical_topics: [], free_tags: [], entities: [], clean_summary: '', status: 'failed', reason: String(reason).slice(0, 200), model: null, schemaVersion: SIDECAR_LLM_SCHEMA, promptVersion: SIDECAR_LLM_PROMPT_VERSION, updatedAt: new Date().toISOString() }
  }
}
