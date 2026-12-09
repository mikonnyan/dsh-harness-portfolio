// R2 static red-team: boundary inputs must return graceful hints, never an uncaught
// exception, and parent penetration must stay strictly read-only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeRecall } from '../lib/index.js'
import { clearTopicBackfillCache } from '../lib/topics.js'

const PARENT = 'session-00000000-0000-4000-8000-000000000001'

function parentSession(id) {
  const events = []
  events[10] = { seq: 10, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: 'parent-leaf-alpha' }] } }
  events[12] = {
    seq: 12, type: 'user/message', surfaceOp: { op: 'replace', start: 10, end: 11 }, sourceEventSeqs: [10, 11],
    data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '[Compact topics:creative-assets] stage [recall: @span:S10-12]' }] },
  }
  let appends = 0
  return { id, header: { id }, events, surface: { nodes: [12], replaceGeneration: 1 }, append() { appends += 1; throw new Error('parent append') }, appends: () => appends }
}
function child(extra = {}) {
  return { id: 'w1', header: { id: 'w1', ...(extra.header || {}) }, origin: extra.origin,
    events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }], surface: { nodes: [0], replaceGeneration: 0 } }
}
function emptySession() {
  return { id: 'e', header: { id: 'e' }, events: [], surface: { nodes: [] } }
}

function withBackfill() {
  const dir = mkdtempSync(join(tmpdir(), 'recall-boundary-'))
  const folder = join(dir, 'topic-backfill'); mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${PARENT}.json`), JSON.stringify({ version: 1, sessionId: PARENT, entries: [{ span: '@span:S10-12', topics: ['creative-assets'] }] }))
  clearTopicBackfillCache()
  return dir
}

test('boundary targets return graceful hints, not uncaught exceptions', () => {
  const dir = withBackfill()
  const parent = parentSession(PARENT)
  const c = child({ header: { parentSessionId: PARENT }, origin: { parentSessionId: PARENT } })
  const opts = { sessions: new Map([[PARENT, parent], ['w1', c]]), compactConfig: { topicIndexing: true, compactConfigDir: dir } }

  // nonexistent topic (penetrated) -> known-topics hint
  const missingTopic = executeRecall(c, { target: '@topic:nonexistent' }, opts)
  assert.match(missingTopic.text, /no stages; known topics: creative-assets/)

  // illegal regex on @index -> substring fallback, no throw
  const badRegex = executeRecall(c, { target: '@index', query: '[unclosed' }, opts)
  assert.match(badRegex.text, /History search @index/)

  // out-of-range / reversed / non-numeric line_range -> empty page, no throw
  for (const line_range of [[99999, 100000], [10, 1], ['a', 'b']]) {
    const r = executeRecall(c, { target: '@span:S10-12', line_range }, opts)
    assert.equal(r.returnedLines, 0)
    assert.ok(!/unrecognized target/.test(r.text))
  }

  // empty session: @topics and @index both degrade gracefully
  assert.match(executeRecall(emptySession(), { target: '@topics' }, {}).text, /0 active checkpoints/)
  assert.match(executeRecall(emptySession(), { target: '@index', query: 'x' }, {}).text, /checkpoints=0/)

  // child with no parent and no sessions: @topics still returns a catalog stub
  assert.match(executeRecall(child(), { target: '@topics' }, {}).text, /0 active checkpoints/)
})

test('penetration is strictly read-only: parent surface/events untouched, no append', () => {
  const dir = withBackfill()
  const parent = parentSession(PARENT)
  const snapshot = () => JSON.stringify({ header: parent.header, events: parent.events, nodes: parent.surface.nodes, gen: parent.surface.replaceGeneration })
  const before = snapshot()
  const c = child({ header: { parentSessionId: PARENT }, origin: { parentSessionId: PARENT } })
  const opts = { sessions: new Map([[PARENT, parent], ['w1', c]]), compactConfig: { topicIndexing: true, compactConfigDir: dir } }

  for (const args of [{ target: '@topics' }, { target: '@topic:creative-assets', mode: 'summaries_only' }, { target: '@span:S10-12' }, { target: '@span:S10-12', line_range: [1, 1] }]) {
    const res = executeRecall(c, args, opts)
    assert.match(res.text, /parent-recall read-only via parent-memory/)
  }
  assert.equal(parent.appends(), 0)
  assert.equal(snapshot(), before)
  assert.equal(c.events.length, 1)
  assert.equal(c.surface.nodes.length, 1)
})
