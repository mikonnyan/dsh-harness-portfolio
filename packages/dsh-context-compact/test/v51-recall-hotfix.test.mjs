import test from 'node:test'
import assert from 'node:assert/strict'
import { executeRecall } from '../lib/index.js'
import { buildRecallBreadcrumbDigest, evaluateRecallGate, recallChargeCount, recallFlightKey } from '../lib/recall-budget.js'

function gateSession(events, nodes = []) {
  return {
    surface: { nodes: [...nodes] },
    events,
    snapshotEvents() { return this.events },
  }
}

function topicFixture(stageCount) {
  const stages = []
  for (let i = 1; i <= stageCount; i++) {
    stages.push(`[Compact turns:${i} topics:context-compact] STAGE_${String(i).padStart(2, '0')} [recall: @span:S${i}-${i}]`)
  }
  const text = `<compacted-summary>\n${stages.join('\n')}\n</compacted-summary>`
  const events = [
    { seq: 0, type: 'compaction/start', data: {} },
    { seq: 1, type: 'compaction/summary', data: {} },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: { op: 'replace' },
      sourceEventSeqs: [0, 1],
      data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text }] },
    },
  ]
  return { id: 'v51-topic-page', events, surface: { nodes: [2], replaceGeneration: 1 } }
}

const compactConfig = { topicIndexing: true }

test('H-07 T-04 @topic line_range returns only the requested window and the digest uses that window', () => {
  let session = null
  let full = null
  let body = []
  for (let n = 20; n <= 80; n++) {
    session = topicFixture(n)
    full = executeRecall(session, { target: '@topic:context-compact' }, { compactConfig })
    body = full.text.split('\n').slice(1)
    if (body.length === 67) break
  }
  assert.equal(body.length, 67, `could not build a 67-line topic render (last=${body.length})`)
  const paged = executeRecall(session, { target: '@topic:context-compact', line_range: [45, 67] }, { compactConfig })
  const pagedLines = paged.text.split('\n')
  assert.match(pagedLines[0], /lines: 45-67 of 67/)
  assert.deepEqual(pagedLines.slice(1), body.slice(44, 67))
  assert.equal(paged.returnedLines, 23)
  assert.equal(paged.totalLines, 67)
  assert.equal(paged.hasMore, false)
  assert.equal(paged.text.includes(body[0]), false)
  assert.equal(paged.text.includes(body[43]), false)
  const digest = buildRecallBreadcrumbDigest(paged.text, { target: '@topic:context-compact', line_range: [45, 67] }, {})
  assert.match(digest, /lines=45-67\/67/)
  assert.equal(digest.includes('lines=1-67/67'), false)

  const catalog = executeRecall(session, { target: '@topics' }, { compactConfig })
  const rows = catalog.text.split('\n')
  const catalogPage = executeRecall(session, { target: '@topics', line_range: [2, 2] }, { compactConfig })
  assert.match(catalogPage.text, /lines: 2-2 of \d+/)
  assert.equal(catalogPage.text.split('\n')[1], rows[1])
  assert.equal(catalogPage.returnedLines, 1)
  assert.equal(catalogPage.text.includes(rows[0]), false)
})

test('H-11 T-05 @topics is free and line_range pages do not consume another family slot', () => {
  const session = gateSession([{ seq: 0, type: 'turn/start', data: { turn: 1 } }])
  const opts = { recallBudget: true, perTurn: 2 }
  const allow = (args) => evaluateRecallGate(session, args, opts)
  assert.equal(allow({ target: '@topics' }).ok, true)
  assert.equal(allow({ target: '@topic:creative-assets', mode: 'summaries_only' }).ok, true)
  assert.equal(allow({ target: '@span:S1-2' }).ok, true)
  assert.equal(recallChargeCount(session), 2)
  const page = allow({ target: '@topic:creative-assets', mode: 'summaries_only', line_range: [45, 67] })
  assert.equal(page.ok, true)
  assert.equal(page.state, 'fresh')
  assert.equal(recallChargeCount(session), 2)
  const extra = allow({ target: '@span:S9-9' })
  assert.equal(extra.ok, false)
  assert.equal(extra.state, 'budget')
  assert.match(extra.text, /DSH_E_RECALL_BUDGET/)
  assert.equal(recallChargeCount(session), 2)
})

test('H-08/H-09/H-10 T-06/T-07 summaries and closed-turn @topic raw do not block; open-turn raw does not charge', () => {
  const summary = gateSession([
    { seq: 0, type: 'turn/start', data: { turn: 4 } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '<compacted-summary>\n[Compact topics:creative-assets] stage\n</compacted-summary>' }] } },
  ], [1])
  for (const target of ['@topics', '@topic:creative-assets']) {
    const gate = evaluateRecallGate(summary, { target })
    assert.equal(gate.state, 'fresh')
    assert.equal(String(gate.text || '').startsWith('[Recall-Gate raw]'), false)
  }

  const args = { target: '@topics' }
  const closed = gateSession([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { name: 'context_recall', callId: 'c1', turn: 1, arguments: args } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'CATALOG STILL RAW' }] } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
  ], [2])
  const again = evaluateRecallGate(closed, args, { recallBudget: true, perTurn: 2 })
  assert.equal(again.state, 'fresh')
  assert.equal(again.ok, true)
  assert.equal(recallChargeCount(closed), 0)
  closed.events.push(
    { seq: 5, type: 'tool/call', data: { name: 'context_recall', callId: 'c2', turn: 2, arguments: args } },
    { seq: 6, type: 'tool/result', data: { turn: 2, message: { source: { callId: 'c2' }, content: [{ type: 'text', text: 'OPEN RAW' }] } } },
  )
  closed.surface.nodes.push(6)
  const blocked = evaluateRecallGate(closed, args, { recallBudget: true, perTurn: 2 })
  assert.equal(blocked.state, 'raw')
  assert.match(blocked.text, /^\[Recall-Gate raw\] 已在本轮工具结果中：@topics（未折叠，无需重复取回）/)
  assert.equal(recallChargeCount(closed), 0)

  const topicArgs = { target: '@topic:creative-assets' }
  const closedTopic = gateSession([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { name: 'context_recall', callId: 't1', turn: 1, arguments: topicArgs } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { source: { callId: 't1' }, content: [{ type: 'text', text: 'TOPIC STILL RAW' }] } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
  ], [2])
  assert.equal(evaluateRecallGate(closedTopic, topicArgs).state, 'fresh')
  const spanArgs = { target: '@span:S1-2' }
  const closedSpan = gateSession([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'tool/call', data: { name: 'context_recall', callId: 's1', turn: 1, arguments: spanArgs } },
    { seq: 2, type: 'tool/result', data: { turn: 1, message: { source: { callId: 's1' }, content: [{ type: 'text', text: 'SPAN STILL RAW' }] } } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
  ], [2])
  assert.equal(evaluateRecallGate(closedSpan, spanArgs).state, 'raw')
  const flight = new Set([recallFlightKey(closedTopic, topicArgs)])
  assert.equal(evaluateRecallGate(closedTopic, topicArgs, { inFlight: flight }).state, 'raw')
})
