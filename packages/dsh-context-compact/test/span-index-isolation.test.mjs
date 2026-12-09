import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendSpanIndexes } from '../lib/topic-index.js'
import { commitSpanCompaction, planSpanCompaction } from '../lib/index.js'

function makeTinySession(id) {
  const events = []
  const session = {
    header: { id },
    requestHeader() { return { config: { provider: 'deepseek', model: 'test-model' } } },
    eventAt(seq) { return events[seq] },
    snapshotEvents() { return events },
    events,
    surface: { nodes: [] },
    append(type, data, options = {}) {
      const seq = events.length
      const ev = { seq, type, data, ...options }
      events.push(ev)
      if (options.surfaceOp === 'append') session.surface.nodes.push(seq)
      else if (options.surfaceOp && typeof options.surfaceOp.startSeq === 'number') {
        const start = session.surface.nodes.indexOf(options.surfaceOp.startSeq)
        const end = session.surface.nodes.indexOf(options.surfaceOp.endSeq)
        session.surface.nodes.splice(start, end - start + 1, seq)
      }
      return ev
    },
  }
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: 'u1', role: 'user', source: { kind: 'human' },
    content: [{ type: 'text', text: 'payload '.repeat(400) }],
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'reply '.repeat(120) }] },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return session
}

const tinyMeter = {
  estimateMessage(msg) {
    return Math.ceil((msg?.content || []).map((b) => b.text || '').join('').length / 4)
  },
  measure(session) {
    const nodes = session.surface.nodes.map((seq) => {
      const ev = session.events[seq]
      const content = ev.data?.content ?? ev.data?.message?.content ?? []
      const tokens = Math.ceil(content.map((b) => b.text || '').join('').length / 4)
      return { seq, tokens, heuristicTokens: tokens }
    })
    const total = nodes.reduce((sum, n) => sum + n.tokens, 0)
    return { nodes, surfaceTokens: total, totalTokens: total }
  },
}

test('appendSpanIndexes skips default production directory under NODE_TEST_CONTEXT without explicit compactConfigDir', (t) => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'must run under node:test')
  const fakeHome = mkdtempSync(join(tmpdir(), 'compact-guard-dsh-home-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = fakeHome
  t.after(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(fakeHome, { recursive: true, force: true })
  })

  const wrote = appendSpanIndexes({}, {
    sessionId: 'guard-should-not-write',
    span: '@span:S1-2',
    turns: '1',
    fromTurn: 'turn:1',
    toTurn: 'turn:1',
    createdAt: '2026-11-22 17:00',
    createdAtMs: Date.now(),
    summary: 'should not hit default dir',
    topics: ['context-compact'],
    prefix: 'deadbeef',
  })
  assert.equal(wrote, false)
  assert.equal(existsSync(join(fakeHome, 'context-compact')), false)
})

test('appendSpanIndexes writes to explicit compactConfigDir and removes busy-wait loop', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-explicit-dir-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const wrote = appendSpanIndexes({ compactConfigDir: dir }, {
    sessionId: 'explicit-session',
    span: '@span:S1-2',
    turns: '1',
    fromTurn: 'turn:1',
    toTurn: 'turn:1',
    createdAt: '2026-11-22 17:00',
    createdAtMs: 123456,
    summary: 'explicit write ok',
    topics: ['context-compact'],
    prefix: '12345678',
  })
  assert.equal(wrote, true)
  const timeIdx = JSON.parse(readFileSync(join(dir, 'time-index.json'), 'utf8'))
  const topicIdx = JSON.parse(readFileSync(join(dir, 'topic-index.json'), 'utf8'))
  assert.equal(timeIdx.length, 1)
  assert.equal(topicIdx.entries.length, 1)
  assert.equal(timeIdx[0].sessionId, 'explicit-session')
  assert.equal(topicIdx.entries[0].sessionId, 'explicit-session')
})

test('commitSpanCompaction catches appendSpanIndexes failures without polluting compaction/end or busy-waiting', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-fail-dir-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Create a regular file where compactConfigDir expects a directory -> guaranteed mkdirSync failure.
  const blockingFile = join(dir, 'not-a-directory')
  writeFileSync(blockingFile, 'blocker', 'utf8')

  const session = makeTinySession('index-failure-isolated')
  const plan = planSpanCompaction(session, tinyMeter, { from: 'turn:1', to: 'turn:1', summary: 'clean commit summary' }, 1)
  const warnings = []
  const started = Date.now()
  const committed = commitSpanCompaction(session, tinyMeter, plan, {
    compactConfigDir: blockingFile,
    logger: { warn: (msg) => warnings.push(msg) },
  })
  const elapsedMs = Date.now() - started

  assert.ok(committed.compactionId)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /appendSpanIndexes failed/)
  assert.ok(elapsedMs < 150, `expected immediate failure without busy-wait, took ${elapsedMs}ms`)

  const endEvents = session.events.filter((ev) => ev.type === 'compaction/end')
  assert.equal(endEvents.length, 1, 'must emit exactly one compaction/end event')
  assert.equal(endEvents[0].data?.error, undefined, 'compaction/end must not be polluted with index error')
})
