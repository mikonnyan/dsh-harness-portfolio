process.env.NODE_TEST_CONTEXT = '1'
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeRecall, isRealModelReaderAssistant } from '../lib/index.js'
import { evaluateRecallGate, recallChargeCount, isIndexTierRecallArgs, replayDualBucket } from '../lib/recall-budget.js'
import { parseRecallTargetUri, resolveArchiveTargetSession, executeArchiveRecall, executeTimelineRecall } from '../lib/archive-scan.js'
import { resolveDshHome, inferSpanTopics } from '../lib/topics.js'
import { parseBjBoundaryMs } from '../lib/time-index.js'

function session(events, extra = {}) {
  return {
    id: extra.id || 's',
    header: { id: extra.id || 's', ...(extra.header || {}) },
    events,
    surface: { nodes: events.map((ev, i) => ev.seq ?? i), replaceGeneration: 0 },
    snapshotEvents() { return this.events },
    ...extra,
  }
}

function line(seq, turn, text, when) {
  return {
    seq, type: 'user/message', surfaceOp: 'append', time: when,
    data: { turn, content: [{ type: 'text', text }] },
  }
}

test('T-07 invalid timeline date is a Recall-Gate, not a throw', () => {
  const s = session([])
  const res = executeRecall(s, { target: '@timeline:2026-99-99..2026-01-01' })
  assert.match(res.text, /^\[Recall-Gate DSH_E_ARCHIVE_ARGS\]/)
  assert.equal(parseBjBoundaryMs('2026-02-31', false), null)
})

test('T-14 resolveDshHome honors DSH_HOME and ignores the real profile', () => {
  const home = resolveDshHome({ DSH_HOME: 'C:\\staging-home\\.dsh' })
  assert.equal(home.replace(/\//g, '\\'), 'C:\\staging-home\\.dsh')
})

test('@timeline prints Beijing time and keeps unknown stages', () => {
  const when = Date.UTC(2026, 2, 27, 2, 30) - 8 * 3600_000
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    line(1, 1, 'android gradle apk build', when),
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'user/message', surfaceOp: 'append', data: { turn: 2, content: [{ type: 'text', text: 'no clock' }] } },
    { seq: 5, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const res = executeTimelineRecall(session(events, { id: 'tl' }), { target: '@timeline:2026-03-27..2026-03-31' }, events, null, {})
  assert.match(res.text, /now=\d{4}-\d{2}-\d{2} \w{3} \d{2}:\d{2} \+08:00/)
  assert.match(res.text, /2026-03-27/)
  assert.match(res.text, /time:unknown/)
  assert.match(res.text, /\[Route:/)
  assert.equal(res.preCapped, true)
})

test('@archive worker returns a pre-capped dossier past 120 lines and 2000 tokens', () => {
  const when = Date.UTC(2026, 2, 27, 4, 0)
  const body = Array.from({ length: 400 }, (_, i) => `fact-${i} anchor-word ${'x'.repeat(40)}`).join('\n')
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    line(1, 1, body, when),
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const child = session(events, { id: 'worker', header: { parentSession: 'parent', delegationDepth: 1 } })
  const res = executeArchiveRecall(child, { target: '@archive:*?date=2026-03-27..2026-03-27', query: 'anchor-word' }, events, null, {}, { callerSession: child })
  assert.match(res.text, /\[Coverage-Manifest/)
  assert.match(res.text, /\[S1 T1 \d{4}-\d{2}-\d{2} \d{2}:\d{2} user\]/)
  assert.equal(res.preCapped, true)
  assert.equal(res.hasMore, false)
  assert.ok(res.text.split('\n').length > 120, `lines=${res.text.split('\n').length}`)
  assert.ok(res.text.length > 8000)
})

test('top-level @archive over 2 stages is a route guard and does not throw', () => {
  const when = Date.UTC(2026, 2, 27, 1, 0)
  const events = []
  let seq = 0
  for (const turn of [1, 3, 5, 7]) {
    events.push({ seq: seq++, type: 'turn/start', data: { turn } })
    events.push(line(seq++, turn, `stage ${turn}`, when))
    events.push({ seq: seq++, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  const top = session(events, { id: 'orch' })
  const res = executeRecall(top, { target: '@archive:*?date=2026-03-01..2026-04-01' })
  assert.match(res.text, /\[Recall-Gate Archive-Route-Guard\]/)
  assert.match(res.text, /subagent/)
  assert.equal(res.preCapped, true)
})

test('child @archive reads the parent session and does not append to it', async () => {
  const when = Date.UTC(2026, 2, 28, 3, 0)
  const parentEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    line(1, 1, 'parent-only fact', when),
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const parent = session(parentEvents, { id: 'parent-1', header: { cwd: 'C:/work' } })
  const before = parent.events.length
  const child = session([{ seq: 0, type: 'turn/start', data: { turn: 1 } }], {
    id: 'child-1',
    header: { parentSession: 'parent-1', delegationDepth: 1, cwd: 'C:/work' },
  })
  const ctx = { sessions: { get: (id) => (id === 'parent-1' ? parent : null), list: () => [parent] } }
  const parsed = parseRecallTargetUri('@archive:*?date=2026-03-28..2026-03-28')
  const resolved = await resolveArchiveTargetSession(child, parsed, ctx)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.targetSession, parent)
  const res = executeArchiveRecall(parent, { target: '@archive:*?date=2026-03-28..2026-03-28', query: 'parent-only' }, parentEvents, null, {}, { callerSession: child, crossSession: true })
  assert.match(res.text, /parent-only fact/)
  assert.equal(parent.events.length, before)
})

test('cross-workspace and RP session are refused', async () => {
  const parent = session([], { id: 'rp', header: { cwd: 'C:/isolated-domain', kind: 'rp', rp: true } })
  const child = session([], { id: 'w', header: { parentSession: 'rp', delegationDepth: 1, cwd: 'C:/work' } })
  const ctx = { sessions: { get: (id) => (id === 'rp' ? parent : null) } }
  const resolved = await resolveArchiveTargetSession(child, parseRecallTargetUri('@archive:*?session=rp'), ctx)
  assert.equal(resolved.ok, false)
  assert.match(resolved.text, /\[Recall-Gate DSH_E_ARCHIVE_SCOPE\]/)
  const top = session([], { id: 'top' })
  const denied = await resolveArchiveTargetSession(top, parseRecallTargetUri('@timeline?session=other'), ctx)
  assert.match(denied.text, /DSH_E_ARCHIVE_SCOPE/)
})

test('isRealModelReaderAssistant ignores relay-dispatch summaries and source-less fixtures still pass', () => {
  const relay = {
    type: 'assistant/message', surfaceOp: 'append',
    data: { message: { source: { kind: 'model', provider: 'relay-dispatch', model: 'dispatch-summary' }, content: [{ type: 'text', text: '📋 done' }] } },
  }
  const fixture = { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'read it' }] } } }
  const empty = { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [] } } }
  assert.equal(isRealModelReaderAssistant(relay, 1, 0), false)
  assert.equal(isRealModelReaderAssistant(fixture), true)
  assert.equal(isRealModelReaderAssistant(empty), false)
})

test('index tier recalls do not spend raw quota when archive retrieval is on', () => {
  const s = session([{ seq: 0, type: 'turn/start', data: { turn: 1 } }], { id: 'quota' })
  const opts = { recallBudget: true, archiveRetrieval: true, perTurn: 2 }
  for (const args of [
    { target: '@topics' },
    { target: '@timeline' },
    { target: '@span:S1-2', mode: 'summaries_only' },
  ]) {
    assert.equal(isIndexTierRecallArgs(args), true)
    assert.equal(evaluateRecallGate(s, args, opts).ok, true)
  }
  assert.equal(recallChargeCount(s), 0)
  assert.equal(evaluateRecallGate(s, { target: '@span:S1-2' }, opts).ok, true)
  assert.equal(evaluateRecallGate(s, { target: '@span:S3-4' }, opts).ok, true)
  assert.equal(recallChargeCount(s), 2)
  const third = evaluateRecallGate(s, { target: '@span:S5-6' }, opts)
  assert.equal(third.ok, false)
  assert.match(third.text, /\[Recall-Gate DSH_E_RECALL_BUDGET\]/)
  assert.match(third.text, /subagent/)
  assert.match(third.text, /quota/)
})

test('capability manifest marks a worker without parentSession', () => {
  const sym = Symbol.for('@dsh-external/capability-manifests')
  const prev = globalThis[sym]
  globalThis[sym] = new Map([['manifest-worker', { archetype: 'WORKER' }]])
  try {
    const s = session([], { id: 'manifest-worker' })
    const opts = { recallBudget: true, archiveRetrieval: true, perTurn: 2 }
    assert.equal(evaluateRecallGate(s, { target: '@span:S1-2' }, opts).ok, true)
    assert.equal(evaluateRecallGate(s, { target: '@span:S9-9' }, opts).ok, true)
    assert.equal(evaluateRecallGate(s, { target: '@span:S8-8' }, opts).ok, true)
    assert.equal(recallChargeCount(s), 0)
  } finally {
    if (prev === undefined) delete globalThis[sym]
    else globalThis[sym] = prev
  }
})

test('gradle path infers mobile-apk without dropping harness-core on compact paths', () => {
  const apk = inferSpanTopics({ summaryText: 'android/app/gradlew assembleRelease signed apk', seqs: [], events: [] })
  assert.ok(apk.topics.includes('mobile-apk'))
  const compact = inferSpanTopics({ summaryText: 'dsh-context-compact/lib/index.js checkpoint recall', seqs: [], events: [] })
  assert.ok(compact.topics.includes('context-compact'))
})

test('executeRecall stays synchronous for @timeline', () => {
  const res = executeRecall(session([]), { target: '@timeline' })
  assert.equal(typeof res.then, 'undefined')
  assert.match(res.text, /\[Timeline/)
})

test('dual-bucket replay survives a cold WeakMap and does not charge refused results', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { turn: 1, name: 'context_recall', callId: 'a', arguments: { target: '@span:S1-2' } } },
    { seq: 2, type: 'tool/result', data: { turn: 1, name: 'context_recall', message: { source: { callId: 'a' }, content: [{ content: [{ type: 'text', text: 'evidence' }] }] } } },
    { seq: 3, type: 'tool/call', data: { turn: 1, name: 'context_recall', callId: 'b', arguments: { target: '@span:S3-4' } } },
    { seq: 4, type: 'tool/result', data: { turn: 1, name: 'context_recall', message: { source: { callId: 'b' }, content: [{ content: [{ type: 'text', text: 'second evidence' }] }] } } },
  ]
  const s = session(events, { id: 'replay', header: {} })
  const opts = { recallBudget: true, archiveRetrieval: true, perTurn: 2 }
  assert.equal(replayDualBucket(s, 1).calls, 2)
  const third = evaluateRecallGate(s, { target: '@span:S7-8' }, opts)
  assert.equal(third.ok, false)
  assert.match(third.text, /raw recall families 2\/2/)
})

test('archive honors line_range end, rejects empty filters, and groups only contiguous turns', () => {
  const events = []
  for (const turn of [1, 3, 4]) {
    events.push({ seq: events.length, type: 'turn/start', data: { turn } })
    events.push(line(events.length, turn, `turn ${turn} evidence`, Date.UTC(2026, 2, 27)))
    events.push({ seq: events.length, type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  const child = session(events, { id: 'paged', header: { parentSession: 'p' } })
  const args = { target: '@archive:T1..T4', line_range: [2, 3] }
  const page = executeArchiveRecall(child, args, events, null, {}, { callerSession: child })
  assert.equal(page.returnedLines, 2)
  assert.equal(page.hasMore, true)
  assert.deepEqual(page.nextLineRange, [4, Math.min(page.totalLines, 3 + 600)])
  const next = executeArchiveRecall(child, { ...args, line_range: page.nextLineRange }, events, null, {}, { callerSession: child })
  assert.equal(next.text.includes('L1: turn 1 evidence\nL2:'), false)
  assert.match(executeArchiveRecall(child, { target: '@archive:*' }, events, null, {}, { callerSession: child }).text, /^\[Recall-Gate DSH_E_ARCHIVE_ARGS\]/)
  const timeline = executeTimelineRecall(child, { target: '@timeline' }, events, null, {})
  assert.match(timeline.text, /@turn:3\.\.4 \(uncompacted\)/)
})
