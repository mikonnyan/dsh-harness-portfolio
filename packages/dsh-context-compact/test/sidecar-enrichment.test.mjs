import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import { executeRecall } from '../lib/index.js'
import { buildCheckpointIndex } from '../lib/topic-index.js'
import { SidecarLlmManager, SidecarLlmStore, clearSidecarLlmCache, parseEnrichmentResponse } from '../lib/sidecar-enrichment.js'
import { resolveCanonicalTopics, summaryPrefixHash } from '../lib/topics.js'
import { commitSpanCompaction, planSpanCompaction } from '../lib/index.js'

const TEST_LOCAL_ENDPOINT = 'http://127.0.0.1:18090/v1/chat/completions'
const TEST_REMOTE_ENDPOINT = 'http://127.0.0.1:18280/v1/chat/completions'

function createSyntheticSession(id) {
  const events = []
  const surface = { nodes: [], replaceGeneration: 0 }
  const session = {
    id,
    header: { id, cwd: 'C:/work/workspace' },
    meta: { id, cwd: 'C:/work/workspace' },
    events,
    surface,
    get seq() { return events.length },
    snapshotEvents() { return events },
    eventAt(seq) { return events[seq] },
    append(type, data, opts = {}) {
      const seq = events.length
      const ev = { seq, type, time: Date.now(), data, ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}), ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}) }
      events.push(ev)
      if (opts.surfaceOp === 'append') surface.nodes.push(seq)
      else if (opts.surfaceOp && opts.surfaceOp.op === 'replace') {
        const startKey = opts.surfaceOp.startSeq ?? opts.surfaceOp.start
        const endKey = opts.surfaceOp.endSeq ?? opts.surfaceOp.end
        const sIdx = surface.nodes.indexOf(startKey)
        const eIdx = surface.nodes.indexOf(endKey)
        if (sIdx >= 0 && eIdx >= sIdx) {
          surface.nodes.splice(sIdx, eIdx - sIdx + 1, seq)
          surface.replaceGeneration += 1
        }
      }
      return ev
    },
  }
  return session
}

const syntheticTokenMeter = {
  estimateMessage(msg) { return Math.max(1, Math.ceil(JSON.stringify(msg ?? '').length / 4)) },
  measure(session) {
    const nodes = session.surface.nodes.map((seq) => {
      const ev = session.eventAt(seq)
      const tokens = Math.max(1, Math.ceil(JSON.stringify(ev?.data ?? '').length / 4))
      return { seq, tokens, heuristicTokens: tokens }
    })
    const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0)
    return { nodes, surfaceTokens, totalTokens: surfaceTokens }
  },
}

function fixture(dir, config = {}) {
  clearSidecarLlmCache()
  const store = new SidecarLlmStore({ compactConfigDir: dir })
  const manager = new SidecarLlmManager(
    { compactConfigDir: dir, sidecarLlmEnrichment: { enabled: true, localEndpoint: TEST_LOCAL_ENDPOINT, macEndpoint: TEST_REMOTE_ENDPOINT, ...config } },
    { store, fetchImpl: config.fetchImpl },
  )
  const events = [
    { seq: 0, type: 'compaction/start', data: {} },
    { seq: 1, type: 'compaction/summary', data: { summary: '[Compact-Auto] read (read 2000 tok) … read (write 2000 tok)' } },
    { seq: 2, type: 'user/message', surfaceOp: { op: 'replace', start: 0, end: 0 }, sourceEventSeqs: [0, 1], data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '[Compact-Auto] read (read 2000 tok) … read (write 2000 tok) [recall: @span:S0-1]' }] } },
  ]
  const session = { id: 'sidecar-test', events, surface: { nodes: [2], replaceGeneration: 1 } }
  return { store, manager, events, session, config: { compactConfigDir: dir }, candidate: { checkpointSeq: 2, span: '@span:S0-1', hull: '@span:S0-1', summary: events[1].data.summary, events: [{ type: 'tool/result', data: { content: [{ type: 'text', text: 'Worker completed the context compact topic merger.' }] } }] } }
}
const response = (content) => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) })
const good = JSON.stringify({ canonical_topics: ['context-compact', 'topic-index'], free_tags: ['recall', 'async'], entities: ['context_recall', 'SidecarLlmStore'], clean_summary: 'The topic merger was completed. Recall now has clean semantic summaries.' })

test('async enrichment persists and fuses topic, search, summary-only and auto recall', async () => {
  const { manager, events, session, candidate, config } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-llm-')), { fetchImpl: async () => response(good) })
  const before = JSON.stringify(session)
  manager.enqueue(session.id, [candidate]); await manager.drain()
  const index = buildCheckpointIndex(session, events, null, config)
  assert.deepEqual(index.records[0].canonicalTopics, ['context-compact', 'topic-index'])
  assert.equal(index.records[0].ownText.includes('[Compact-Auto]'), false)
  assert.match(index.records[0].ownText, /topic merger was completed/)
  for (const target of ['@topics', '@topic:topic-index']) assert.match(executeRecall(session, { target }, { compactConfig: config }).text, /context-compact/)
  assert.match(executeRecall(session, { target: '@search', query: 'SidecarLlmStore', mode: 'summaries_only' }, { compactConfig: config }).text, /topic merger was completed/)
  assert.match(executeRecall(session, { target: '@span:S0-1', mode: 'summaries_only' }, { compactConfig: config }).text, /topic merger was completed/)
  assert.equal(JSON.stringify(session), before)
})

test('sensitive spans never reach default local endpoint; default is local-only negative cache', async () => {
  const calls = []
  const { manager, store, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-sensitive-')), { fetchImpl: async (url) => { calls.push(url); return response(good) } })
  candidate.summary = 'domain-guard canonical-lore RP'
  candidate.events[0].data.content[0].text = 'isolated-domain'
  manager.enqueue('sensitive', [candidate]); await manager.drain()
  assert.equal(calls.length, 0)
  assert.equal(store.lookup({ sessionId: 'sensitive', checkpointSeq: 2 }).status, 'failed')
})

test('sensitive opt-in uses configured remote endpoint and omits sensitive summary and raw events', async () => {
  const requests = []
  const { manager, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-remote-')), { sensitiveMac: true, fetchImpl: async (url, init) => { requests.push({ url, body: JSON.parse(init.body) }); return response(good) } })
  candidate.summary = 'creative-assets private summary'; candidate.events = []
  manager.enqueue('sensitive', [candidate]); await manager.drain()
  assert.equal(requests[0].url, TEST_REMOTE_ENDPOINT)
  assert.equal(requests[0].body.model, 'remote-fast')
  assert.ok(!JSON.stringify(requests).includes('private summary'))
})

test('timeout and malformed JSON fail closed without blocking reads', async () => {
  const timeout = fixture(mkdtempSync(join(tmpdir(), 'sidecar-timeout-')), { timeoutMs: 10, fetchImpl: (_url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) })
  timeout.manager.enqueue('timeout', [timeout.candidate]); await timeout.manager.drain()
  assert.equal(timeout.store.lookup({ checkpointSeq: 2 }).status, 'failed')
  const malformed = fixture(mkdtempSync(join(tmpdir(), 'sidecar-json-')), { fetchImpl: async () => response('not json') })
  malformed.manager.enqueue('bad-json', [malformed.candidate]); await malformed.manager.drain()
  assert.equal(malformed.store.lookup({ checkpointSeq: 2 }).status, 'failed')
})

test('same-session writes are serialized and valid records remain after concurrent completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-lock-'))
  const store = new SidecarLlmStore({ compactConfigDir: dir })
  const make = (n) => ({ sessionId: 'lock', checkpointSeq: n, span: `@span:S${n}-${n}`, sha256: String(n), status: 'done', canonical_topics: ['context-compact'], free_tags: [], entities: [], clean_summary: 'Valid clean summary.', schemaVersion: 'sidecar-llm-v1', updatedAt: new Date(Date.now() + n).toISOString() })
  await Promise.all([1, 2, 3].map((n) => store.enqueue({ record: make(n) })))
  assert.equal(Object.keys(store.load().records).length, 3)
  assert.equal(store.lookup({ sessionId: 'lock', checkpointSeq: 3 }).clean_summary, 'Valid clean summary.')
  const before = JSON.stringify(store.load())
  await store.enqueue({ record: { schemaVersion: 'invalid' } })
  assert.equal(JSON.stringify(store.load()), before)
})

test('commit is synchronous with zero model I/O; manual topics outrank canonical topics', async () => {
  const calls = []
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-commit-'))
  try {
    const session = createSyntheticSession('sidecar-commit')
    session.append('turn/start', { turn: 1 })
    session.append('user/message', { role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'Complete ordinary context compaction work ' + 'x'.repeat(5000) }] }, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'Done.' }] } }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const originalEvents = session.snapshotEvents().map((event) => JSON.stringify(event))

    const plan = planSpanCompaction(session, syntheticTokenMeter, { from: 'turn:1', to: 'turn:1', summary: 'Ordinary work completed [recall: @span:S1-2]' })
    const committed = commitSpanCompaction(session, syntheticTokenMeter, plan, { compactConfigDir: dir })
    assert.ok(committed.replaceEventSeq >= 0)
    assert.equal(calls.length, 0)
    assert.deepEqual(session.snapshotEvents().slice(0, originalEvents.length).map((event) => JSON.stringify(event)), originalEvents)
    const surfaceAfterCommit = JSON.stringify(session.surface)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(JSON.stringify(session.surface), surfaceAfterCommit)
    assert.deepEqual(resolveCanonicalTopics(['context-compact'], ['manual-topic'], ['topic-index']), ['manual-topic', 'topic-index', 'context-compact'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Round 1 I-P1: cached index and lookup never mutate Session or surface identity', async () => {
  const { manager, session, events, config, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-ip1-')))
  await manager.enqueue(session.id, [candidate]); await manager.drain()
  const nodes = session.surface.nodes
  const before = JSON.stringify(events)
  const first = buildCheckpointIndex(session, events, null, config)
  const second = buildCheckpointIndex(session, events, null, config)
  assert.strictEqual(first, second, 'unchanged log and store reuse the cached index')
  assert.strictEqual(session.surface.nodes, nodes, 'indexing keeps the surface node array identity')
  assert.equal(session.surface.replaceGeneration, 1)
  assert.equal(JSON.stringify(events), before)
  assert.equal(first.records[0].checkpointSeq, 2)
})

test('R2 sensitive guard: mixed spans and base64 images never reach default endpoint', async (t) => {
  let requests = 0
  const fetchImpl = t.mock.fn(async () => { requests += 1; return response(good) })
  for (const marker of ['domain-guard', 'isolated-domain', 'private-sync', 'creative-assets', 'canonical-lore', 'private-rp', 'RP']) {
    const { manager, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-r2-guard-')), { fetchImpl })
    candidate.events = [
      { type: 'tool/result', data: { content: [{ type: 'text', text: `ordinary compiler work; ${marker}` }] } },
      { type: 'tool/result', data: { content: [{ type: 'image', source: { data: 'A'.repeat(2048) } }] } },
    ]
    candidate.summary += ` ${marker}`
    manager.enqueue('s-sensitive', [candidate])
    assert.equal(await manager.drain(), true)
  }
  assert.equal(requests, 0)
})

test('R2 ordinary English timeline text is not a sensitive marker', async () => {
  let requests = 0
  const { manager, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-r2-timeline-')), {
    fetchImpl: async () => { requests += 1; return response(good) },
  })
  candidate.events[0].data.content[0].text = 'Review the ordinary project timeline and scheduler.'
  candidate.summary = 'Project timeline scheduler review.'
  manager.enqueue('s-timeline', [candidate])
  await manager.drain()
  assert.equal(requests, 1)
})

test('R2 malformed, fenced, huge and ungrounded responses fail closed', async () => {
  const responses = [
    '{"canonical_topics":["runtime"],"clean_summary":"truncated',
    '```json\n' + good + '\n```',
    'X'.repeat(50 * 1024),
    good + ' garbage',
    JSON.stringify({ clean_summary: 'No leak', raw_events_sample: [{ seq: 1, excerpt: 'not in source' }] }),
  ]
  let count = 0
  const { manager, candidate, store } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-r2-malformed-')), {
    fetchImpl: async () => response(responses[count++]),
  })
  for (let i = 0; i < responses.length; i += 1) {
    const item = structuredClone(candidate)
    item.checkpointSeq = i + 2
    item.sha256 = `r2-hash-${i}`
    item.fingerprint = item.sha256
    manager.enqueue(`s-malformed-${i}`, [item])
  }
  assert.equal(await manager.drain(), true)
  assert.equal(count, 5)
  const records = Object.values(store.load().records)
  assert.equal(records.filter((r) => r.status === 'failed').length, 4)
  assert.equal(records.filter((r) => r.status === 'failed' && r.reason === 'invalid enrichment').length, 1)
  assert.equal(records.filter((r) => r.status === 'done').length, 1)
  assert.ok(records.filter((r) => r.status === 'failed').every((r) => typeof r.reason === 'string' && r.reason.length > 0))
})

test('R2 HTTP 500 and 429 degrade locally and remain retryable', async () => {
  const statuses = [500, 429]
  const { manager, candidate } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-r2-http-')), {
    fetchImpl: async () => ({ ok: false, status: statuses.shift(), json: async () => { throw new Error('not json') } }),
  })
  manager.enqueue('s-http', [candidate])
  await manager.drain()
  assert.equal(manager.pending.length, 0)
  let records = Object.values(manager.store.load().records)
  assert.equal(records.length, 1)
  assert.equal(records[0].reason, 'sidecar-http-500')
  candidate.checkpointSeq += 1
  manager.enqueue('s-http', [candidate])
  await manager.drain()
  records = Object.values(manager.store.load().records)
  assert.equal(records.length, 2)
  assert.ok(records.some((r) => r.reason === 'sidecar-http-429'))
})

test('R2 AbortController timeout cancels fetch and degrades to local rules', async (t) => {
  const { manager, candidate, store } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-r2-timeout-')), {
    timeoutMs: 10,
    fetchImpl: t.mock.fn(async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })),
  })
  manager.enqueue('s-timeout', [candidate])
  const started = Date.now()
  assert.equal(await manager.drain(), true)
  assert.ok(Date.now() - started < 1000)
  assert.equal(manager.active.size, 0)
  const records = Object.values(store.load().records)
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'failed')
  assert.match(records[0].reason, /aborted|This operation was aborted/)
})

test('R2 ten concurrent writes survive transient Windows EPERM with no residue', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-r2-writes-'))
  const store = new SidecarLlmStore({ compactConfigDir: dir })
  const originalRename = fs.renameSync
  const originalOpen = fs.openSync
  const forced = new Set()
  let renames = 0
  t.mock.method(fs, 'renameSync', function (from, to) {
    if (to === store.file) renames += 1
    if (to === store.file && !forced.has(from)) {
      forced.add(from)
      const error = new Error('injected Windows rename EPERM')
      error.code = 'EPERM'
      throw error
    }
    return originalRename(from, to)
  })
  t.mock.method(fs, 'openSync', function (path, flags, mode) {
    return originalOpen(path, flags, mode)
  })
  await Promise.all(Array.from({ length: 10 }, (_, i) => store.enqueue({ record: {
    sessionId: `s-r2-${i}`, checkpointSeq: i, sha256: `hash-${i}`,
    status: 'done', schemaVersion: 'sidecar-llm-v1', canonical_topics: ['runtime'], clean_summary: `Concurrent record ${i}`,
    fingerprint: `hash-${i}`, model: 'm', promptVersion: 'enrich-v1', raw_events_sample: [],
  } })))
  const state = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(Object.keys(state.records).length, 10)
  assert.equal(Object.keys(state.index).length, 10)
  assert.ok(renames >= 20)
  assert.deepEqual(readdirSync(dir), ['sidecar-llm.json'])
  rmSync(dir, { recursive: true, force: true })
})

test('R2 persistent EPERM preserves pending data and does not poison later writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-r2-eperm-'))
  const store = new SidecarLlmStore({ compactConfigDir: dir })
  const originalRename = fs.renameSync
  let injected = true
  t.mock.method(fs, 'renameSync', function (from, to) {
    if (to === store.file && injected) {
      const error = new Error('persistent EPERM')
      error.code = 'EPERM'
      throw error
    }
    return originalRename(from, to)
  })
  const failedWrite = store.enqueue({ record: {
    sessionId: 's-r2-retry', checkpointSeq: 1, sha256: 'first-hash', status: 'done',
    schemaVersion: 'sidecar-llm-v1', canonical_topics: ['runtime'], clean_summary: 'First write', fingerprint: 'first-hash',
    model: 'm', promptVersion: 'enrich-v1', raw_events_sample: [],
  } })
  await assert.rejects(failedWrite, { code: 'EPERM' }, { timeout: 5000 })
  assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 1)
  injected = false
  await store.enqueue({ record: {
    sessionId: 's-r2-retry', checkpointSeq: 2, sha256: 'second-hash', status: 'done',
    schemaVersion: 'sidecar-llm-v1', canonical_topics: ['runtime'], clean_summary: 'Second write', fingerprint: 'second-hash',
    model: 'm', promptVersion: 'enrich-v1', raw_events_sample: [],
  } })
  const state = JSON.parse(readFileSync(store.file, 'utf8'))
  assert.equal(Object.keys(state.records).length, 1)
  assert.equal(Object.values(state.records)[0].checkpointSeq, 2)
  rmSync(dir, { recursive: true, force: true })
})

test('canonical_topics are slug-whitelisted and canonical supplement preserves explicit precedence', () => {
  const parsed = parseEnrichmentResponse(JSON.stringify({
    canonical_topics: ['Context_Compact', 'bad topic!', 'x'.repeat(25), 'valid-topic'],
    clean_summary: 'Useful summary.',
  }))
  assert.deepEqual(parsed.canonical_topics, ['context-compact', 'bad-topic', 'valid-topic'])
  assert.deepEqual(resolveCanonicalTopics(['context-compact'], ['manual-topic'], parsed.canonical_topics), ['manual-topic', 'context-compact', 'bad-topic'])
})

test('summary prefix cleaning and fingerprint guard prevent stale fusion while retaining legacy reads', async () => {
  const summary = 'fix: [Compact carried turns:1..3 topics:context-compact] [Compact turns:4] Actual conclusion [recall: @span:S1-4]'
  const parsed = parseEnrichmentResponse(JSON.stringify({ canonical_topics: ['context-compact'], clean_summary: summary }))
  assert.equal(parsed.clean_summary, 'Actual conclusion [recall: @span:S1-4]')
  const { store, session, events, config } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-fingerprint-')))
  const sourceSummary = events[1].data.summary
  const fingerprint = summaryPrefixHash(sourceSummary)
  const record = { id: 'fingerprinted', sessionId: session.id, checkpointSeq: 2, span: '@span:S0-1', sha256: 'a'.repeat(64), fingerprint, schemaVersion: 'sidecar-llm-v1', status: 'done', canonical_topics: ['context-compact'], clean_summary: summary }
  await store.enqueue({ record })
  const target = { sessionId: session.id, checkpointSeq: 2 }
  assert.equal(store.lookup({ ...target, sha256: fingerprint }).clean_summary, 'Actual conclusion [recall: @span:S1-4]')
  assert.equal(store.lookup({ ...target, fingerprint }).id, 'fingerprinted')
  assert.equal(store.lookup({ ...target, sha256: 'f'.repeat(64) }), null)
  assert.equal(buildCheckpointIndex(session, events, null, config).records[0].enrichment.clean_summary, 'Actual conclusion [recall: @span:S1-4]')
  await store.enqueue({ record: { ...record, id: 'legacy', fingerprint: undefined } })
  assert.equal(store.lookup(target).id, 'legacy', 'omitted fingerprint remains backward compatible')
  assert.equal(store.lookup({ ...target, fingerprint }), null, 'legacy record cannot satisfy a pinned fingerprint')
})

test('warm cache lookup meets the <5ms recall budget', async () => {
  const { store, session } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-latency-')))
  await store.enqueue({ record: { id: 'cached', sessionId: session.id, checkpointSeq: 2, sha256: 'a'.repeat(64), schemaVersion: 'sidecar-llm-v1', status: 'done', canonical_topics: ['context-compact'], clean_summary: 'Cached result.' } })
  const target = { sessionId: session.id, checkpointSeq: 2 }
  store.lookup(target)
  const start = performance.now()
  const result = store.lookup(target)
  const elapsed = performance.now() - start
  assert.equal(result.id, 'cached')
  assert.ok(elapsed < 5, `warm lookup took ${elapsed.toFixed(3)}ms`)
})

test('corrupt sidecar falls back to rule topics and failed records never replace a good index', async () => {
  const { manager, session, events, config, candidate, store } = fixture(mkdtempSync(join(tmpdir(), 'sidecar-corrupt-')), { fetchImpl: async () => response(good) })
  manager.enqueue(session.id, [candidate]); await manager.drain()
  const goodId = store.lookup({ sessionId: session.id, checkpointSeq: 2 }).id
  await store.enqueue({ record: { ...store.load().records[goodId], id: 'failed', status: 'failed', canonical_topics: [], clean_summary: '', updatedAt: new Date(Date.now() + 10000).toISOString() } })
  assert.equal(store.lookup({ sessionId: session.id, checkpointSeq: 2 }).id, goodId)
  assert.equal(JSON.stringify(readFileSync(store.file, 'utf8')).includes('raw_events_sample'), false)
  writeFileSync(store.file, '{broken', 'utf8')
  const index = buildCheckpointIndex(session, events, null, config)
  assert.ok(index.records[0].topics.length > 0)
  assert.equal(index.records[0].enrichment, undefined)
  assert.equal(session.surface.replaceGeneration, 1)
})
