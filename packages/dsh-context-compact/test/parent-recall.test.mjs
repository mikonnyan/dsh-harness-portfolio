import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeRecall } from '../lib/index.js'
import { clearTopicBackfillCache } from '../lib/topics.js'

const PARENT_A = 'session-00000000-0000-4000-8000-000000000001'
const PARENT_B = '00000000-0000-7000-8000-000000000002'

function writeBackfill(dir, sessionId, entries) {
  const folder = join(dir, 'topic-backfill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${sessionId}.json`), JSON.stringify({ version: 1, sessionId, entries }))
  clearTopicBackfillCache()
}

function parentSession(id, topic, leafText) {
  const events = []
  events[10] = {
    seq: 10, type: 'user/message', surfaceOp: 'append',
    data: { content: [{ type: 'text', text: leafText }] },
  }
  events[11] = {
    seq: 11, type: 'user/message', surfaceOp: 'append',
    data: { content: [{ type: 'text', text: `${leafText}-tail` }] },
  }
  events[12] = {
    seq: 12, type: 'user/message',
    surfaceOp: { op: 'replace', start: 10, end: 11 },
    sourceEventSeqs: [10, 11],
    data: {
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: `[Compact] ${topic} stage body [recall: @span:S10-12]` }],
    },
  }
  let appends = 0
  return {
    id,
    header: { id },
    events,
    surface: { nodes: [12], replaceGeneration: 1 },
    append() { appends += 1; throw new Error('parent append') },
    appends: () => appends,
  }
}

function childSession(extra = {}) {
  return {
    id: 'worker-fresh-1',
    header: { id: 'worker-fresh-1', ...(extra.header || {}) },
    origin: extra.origin,
    events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
    surface: { nodes: [0], replaceGeneration: 0 },
  }
}

test('child with 0 checkpoints reads parent @topics @topic @span without mutating it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parent-recall-'))
  writeBackfill(dir, PARENT_B, [{ span: '@span:S10-12', topics: ['context-compact'] }])
  const parent = parentSession(PARENT_A, 'gate', 'parent-leaf-alpha')
  const before = JSON.stringify({ header: parent.header, events: parent.events, nodes: parent.surface.nodes, gen: parent.surface.replaceGeneration })
  const child = childSession({ header: { parentSessionId: PARENT_A }, origin: { parentSessionId: PARENT_A } })
  const sessions = new Map([[PARENT_A, parent], [child.id, child]])
  const options = { sessions, compactConfig: { topicIndexing: true, compactConfigDir: dir } }

  const topics = executeRecall(child, { target: '@topics' }, options)
  const topic = executeRecall(child, { target: '@topic:context-compact' }, options)
  const span = executeRecall(child, { target: '@span:S10-12' }, options)

  assert.match(topics.text, /context-compact/)
  assert.match(topics.text, /parent-recall read-only via parent-memory/)
  assert.match(topic.text, /@span:S10-12/)
  assert.match(topic.text, /context-compact/)
  assert.match(span.text, /parent-leaf-alpha/)
  assert.match(span.text, /parent-recall read-only via parent-memory session-00000000/)
  assert.equal(parent.appends(), 0)
  assert.equal(JSON.stringify({ header: parent.header, events: parent.events, nodes: parent.surface.nodes, gen: parent.surface.replaceGeneration }), before)
  assert.equal(child.events.length, 1)
  assert.equal(child.surface.nodes.length, 1)
})

test('origin.parentSessionId archive is used when the parent is not in memory', () => {
  const parent = parentSession(PARENT_A, 'archive-topic', 'archive-leaf-alpha')
  const child = childSession({ origin: { parentSessionId: PARENT_A } })
  const res = executeRecall(child, { target: '@span:S10-12' }, {
    sessions: new Map(),
    archives: new Map([[PARENT_A, parent]]),
  })
  assert.match(res.text, /archive-leaf-alpha/)
  assert.match(res.text, /parent-recall read-only via parent-archive/)
  assert.equal(parent.appends(), 0)
})

test('richest in-memory controller wins when the child has no parent id', () => {
  const thin = parentSession('controller-thin', 'thin-topic', 'thin-leaf')
  const rich = parentSession(PARENT_A, 'rich-topic', 'rich-leaf')
  rich.events[13] = {
    seq: 13, type: 'user/message',
    surfaceOp: { op: 'replace', start: 10, end: 11 },
    sourceEventSeqs: [10, 11],
    data: {
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '[Compact topics:rich-marker] second [recall: @span:S10-11]' }],
    },
  }
  rich.surface.nodes = [12, 13]
  const child = childSession()
  const sessions = new Map([['controller-thin', thin], [PARENT_A, rich], [child.id, child]])
  const res = executeRecall(child, { target: '@topics' }, { sessions })
  assert.match(res.text, /rich-marker/)
  assert.match(res.text, /parent-recall read-only via richest-memory/)
  assert.equal(res.text.includes('thin-topic'), false)
})

test('sidecar alias is read when neither memory nor archive has checkpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parent-recall-side-'))
  writeBackfill(dir, PARENT_B, [{ span: '@span:S4-5', topics: ['tool-gate'] }])
  const child = childSession({ header: { parentSessionId: PARENT_A } })
  const options = { sessions: new Map(), compactConfig: { topicIndexing: true, compactConfigDir: dir } }
  const topics = executeRecall(child, { target: '@topics' }, options)
  const topic = executeRecall(child, { target: '@topic:tool-gate' }, options)
  const span = executeRecall(child, { target: '@span:S4-5' }, options)
  assert.match(topics.text, /tool-gate/)
  assert.match(topics.text, /parent-recall read-only via sidecar/)
  assert.match(topic.text, /tool-gate/)
  assert.match(span.text, /sidecar-span @span:S4-5/)
})

test('a child that already has a checkpoint does not read the parent', () => {
  const parent = parentSession(PARENT_A, 'parent-only', 'parent-only-leaf')
  const child = childSession({ header: { parentSessionId: PARENT_A } })
  child.events[1] = {
    seq: 1, type: 'user/message',
    surfaceOp: { op: 'replace', start: 0, end: 0 },
    sourceEventSeqs: [0],
    data: {
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '[Compact topics:child-only] child [recall: @span:S0-0]' }],
    },
  }
  child.surface.nodes = [1]
  const res = executeRecall(child, { target: '@topics' }, { sessions: new Map([[PARENT_A, parent]]) })
  assert.match(res.text, /child-only/)
  assert.equal(res.text.includes('parent-only'), false)
  assert.equal(res.text.includes('[parent-recall'), false)
  assert.equal(parent.appends(), 0)
})

test('cross-session ?session= / ?query suffixes route instead of throwing "unrecognized target"', () => {
  // The penetration gate (isParentPenetratingTarget), the tool handler targetBase and
  // routeTimelineOrArchive all strip `?`; executeRecall's router must too, or a resolved
  // cross-session target like @span:S10-12?session=<id> throws after resolving dataSession.
  const dir = mkdtempSync(join(tmpdir(), 'parent-recall-q-'))
  writeBackfill(dir, PARENT_B, [{ span: '@span:S10-12', topics: ['creative-assets'] }])
  const parent = parentSession(PARENT_A, 'creative-assets', 'parent-leaf-q')
  const snapshot = () => JSON.stringify({ header: parent.header, events: parent.events, nodes: parent.surface.nodes, gen: parent.surface.replaceGeneration })
  const before = snapshot()
  const child = childSession({ header: { parentSessionId: PARENT_A }, origin: { parentSessionId: PARENT_A } })
  const sessions = new Map([[PARENT_A, parent], [child.id, child]])
  const options = { sessions, compactConfig: { topicIndexing: true, compactConfigDir: dir } }

  const topics = executeRecall(child, { target: '@topics?session=other' }, options)
  const topic = executeRecall(child, { target: '@topic:creative-assets?x' }, options)
  const span = executeRecall(child, { target: '@span:S10-12?session=other' }, options)

  for (const res of [topics, topic, span]) {
    assert.ok(!/unrecognized target/.test(res.text), res.text)
    assert.match(res.text, /parent-recall read-only via parent-memory/)
  }
  assert.match(topics.text, /creative-assets/)
  assert.match(topic.text, /@span:S10-12/)
  assert.match(span.text, /parent-leaf-q/)

  // Read-only isolation holds under the `?`-suffixed penetration, and a repeat is stable
  // (the detached view's fresh events array must not poison the parent's index cache).
  assert.equal(parent.appends(), 0)
  assert.equal(snapshot(), before)
  const again = executeRecall(child, { target: '@span:S10-12?session=other' }, options)
  assert.match(again.text, /parent-leaf-q/)
  assert.equal(snapshot(), before)
})
