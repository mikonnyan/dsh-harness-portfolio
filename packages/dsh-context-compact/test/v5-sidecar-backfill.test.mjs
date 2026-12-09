import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeRecall } from '../lib/index.js'
import { buildCheckpointIndex } from '../lib/topic-index.js'
import { clearTopicBackfillCache, extractContentStages, lookupBackfillTopics, loadTopicBackfill, normalizeSpanTag } from '../lib/topics.js'

function writeBackfill(dir, sessionId, entries) {
  const folder = join(dir, 'topic-backfill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${sessionId}.json`), JSON.stringify({ version: 1, sessionId, entries }))
  clearTopicBackfillCache()
}

function checkpoint(seq, text, sourceSeqs = [0, 1]) {
  return {
    seq,
    type: 'user/message',
    surfaceOp: { op: 'replace', start: 0, end: 0 },
    sourceEventSeqs: sourceSeqs,
    data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text }] },
  }
}

test('inline topics beat the sidecar; missing inline topics use span then turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'topic-backfill-'))
  const sessionId = 'session-sidecar-unit'
  writeBackfill(dir, sessionId, [
    { span: '@span:S10-12', turns: '258', topics: ['creative-assets'] },
    { span: '@span:S20-22', turns: '261..274', topics: ['llm-gateway'] },
    { span: '@span:S10-22', topics: ['should-not-win'] },
    { turns: '385..387', topics: ['vertex-billing'] },
  ])
  const text = [
    '<compacted-summary>',
    '[Compact carried turns:258]',
    '[Compact] alpha body [recall: @span:S10-12]',
    '[Compact carried turns:261..274]',
    '[Compact turns:261..274] beta body [recall: @span:S20-22 turns:261..274]',
    '[Compact carried turns:385..387] gamma body',
    '[Compact turns:300..301 topics:web-ui] outer [recall: @span:S10-22 turns:300..301]',
    '</compacted-summary>',
  ].join('\n')
  const stages = extractContentStages(text)
  assert.deepEqual(stages.map((s) => [s.carried, s.turns, s.span, s.inline.join(',')]), [
    [true, '258', '@span:S10-12', ''],
    [true, '261..274', '@span:S20-22', ''],
    [true, '385..387', '', ''],
    [false, '300..301', '@span:S10-22', 'web-ui'],
  ])
  const config = { topicIndexing: true, compactConfigDir: dir }
  const events = [
    { seq: 0, type: 'compaction/start', data: {} },
    { seq: 1, type: 'compaction/summary', data: {} },
    checkpoint(2, text),
  ]
  const session = { id: sessionId, events, surface: { nodes: [2], replaceGeneration: 1 } }
  const before = JSON.stringify(session)
  const index = buildCheckpointIndex(session, events, null, config)
  const tagged = index.records.filter((r) => r.level !== 'raw-rem')
  const bySpan = new Map(tagged.map((r) => [normalizeSpanTag(r.rawRecallTag), r.topics]))
  assert.deepEqual(bySpan.get('@span:S10-12'), ['creative-assets'])
  assert.deepEqual(bySpan.get('@span:S20-22'), ['llm-gateway'])
  assert.deepEqual(bySpan.get('@span:S10-22'), ['web-ui'])
  assert.ok(tagged.some((r) => r.turns === '385..387' && r.topics.join() === 'vertex-billing'))
  const recalled = executeRecall(session, { target: '@topic:llm-gateway' }, { compactConfig: config })
  assert.match(recalled.text, /@span:S20-22/)
  assert.match(recalled.text, /llm-gateway/)
  assert.equal(recalled.text.includes('should-not-win'), false)
  const catalog = executeRecall(session, { target: '@topics' }, { compactConfig: config })
  assert.match(catalog.text, /llm-gateway/)
  assert.match(catalog.text, /web-ui/)
  assert.equal(JSON.stringify(session), before, 'recall and indexing must not mutate session.nodes')
  const loaded = loadTopicBackfill(sessionId, config)
  assert.deepEqual(lookupBackfillTopics(loaded, { span: '@span:S20-22 turns:261..274' }), ['llm-gateway'])
})
