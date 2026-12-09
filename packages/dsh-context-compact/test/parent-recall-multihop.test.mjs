// R4: multi-level (main -> child -> grandchild) parent penetration.
// The chain walk must be bounded (MAX_ANCESTOR_HOPS), cycle-safe (visited set),
// nearest-ancestor-first, and strictly read-only at every hop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeRecall } from '../lib/index.js'
import { clearTopicBackfillCache } from '../lib/topics.js'
import {
  walkAncestorChain, loadParentArchiveMap, compactionSpanCount, MAX_ANCESTOR_HOPS,
} from '../lib/parent-recall.js'

const A = 'main-A'
const B = 'child-B'
const C = 'grandchild-C'

/** Mirrors the real main session: N compact checkpoints, each replacing two leaves. */
function richSession(id, { cps = 3, parentSessionId = '', marker = 'root' } = {}) {
  const events = []
  const nodes = []
  for (let i = 0; i < cps; i++) {
    const a = 10 + i * 3
    const b = a + 1
    const cp = a + 2
    events[a] = { seq: a, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: `leaf-${marker}-${i}-head` }] } }
    events[b] = { seq: b, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: `leaf-${marker}-${i}-tail` }] } }
    events[cp] = {
      seq: cp, type: 'user/message', surfaceOp: { op: 'replace', start: a, end: b }, sourceEventSeqs: [a, b],
      data: {
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: `[Compact topics:${marker}-topic] stage ${i} [recall: @span:S${a}-${cp}]` }],
      },
    }
    nodes.push(cp)
  }
  let appends = 0
  return {
    id,
    header: { id, ...(parentSessionId ? { parentSessionId } : {}) },
    events,
    surface: { nodes, replaceGeneration: nodes.length ? 1 : 0 },
    append() { appends += 1; throw new Error('ancestor append') },
    appends: () => appends,
  }
}

function freshSession(id, parentSessionId) {
  return {
    id,
    header: { id, parentSessionId },
    events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
    surface: { nodes: [0], replaceGeneration: 0 },
  }
}

const snapshot = (s) => JSON.stringify({
  header: s.header, events: s.events, nodes: s.surface?.nodes, gen: s.surface?.replaceGeneration,
})

function writeBackfill(dir, sessionId, entries) {
  const folder = join(dir, 'topic-backfill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${sessionId}.json`), JSON.stringify({ version: 1, sessionId, entries }))
  clearTopicBackfillCache()
}

test('grandchild with no archive penetrates two hops to the root 77 checkpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'multihop-'))
  writeBackfill(dir, A, [{ span: '@span:S10-12', topics: ['root-topic'] }])
  const root = richSession(A, { cps: 77, marker: 'root' })
  const mid = freshSession(B, A)
  const leaf = freshSession(C, B)
  assert.equal(compactionSpanCount(root), 77)
  const before = snapshot(root)
  const sessions = new Map([[A, root], [B, mid], [C, leaf]])
  const options = { sessions, compactConfig: { topicIndexing: true, compactConfigDir: dir } }

  const topics = executeRecall(leaf, { target: '@topics' }, options)
  const topic = executeRecall(leaf, { target: '@topic:root-topic' }, options)
  const span = executeRecall(leaf, { target: '@span:S10-12' }, options)

  assert.match(topics.text, /root-topic/)
  assert.match(topics.text, /parent-recall read-only via parent-memory main-A hops=2/)
  assert.equal(topics.hops, 2)
  assert.equal(topics.sourceSessionId, A)
  assert.match(topic.text, /@span:S10-12/)
  assert.match(span.text, /leaf-root-0-head/)
  assert.equal(root.appends(), 0)
  assert.equal(snapshot(root), before)
  assert.equal(leaf.events.length, 1)
  assert.equal(leaf.surface.nodes.length, 1)
})

test('root reached through the archive when only the middle hop is live', () => {
  const root = richSession(A, { cps: 77, marker: 'arch' })
  const mid = freshSession(B, A)
  const leaf = freshSession(C, B)
  const res = executeRecall(leaf, { target: '@topics' }, {
    sessions: new Map([[B, mid], [C, leaf]]),
    archives: new Map([[A, root]]),
  })
  assert.match(res.text, /arch-topic/)
  assert.match(res.text, /parent-recall read-only via parent-archive main-A hops=2/)
  assert.equal(res.via, 'parent-archive')
  assert.equal(res.hops, 2)
  assert.equal(root.appends(), 0)
})

test('the nearest ancestor that owns checkpoints wins over the root', () => {
  const root = richSession(A, { cps: 77, marker: 'root' })
  const mid = richSession(B, { cps: 1, parentSessionId: A, marker: 'mid' })
  const leaf = freshSession(C, B)
  const res = executeRecall(leaf, { target: '@topics' }, {
    sessions: new Map([[A, root], [B, mid], [C, leaf]]),
  })
  assert.match(res.text, /mid-topic/)
  assert.match(res.text, /parent-recall read-only via parent-memory child-B/)
  assert.equal(res.hops, 1)
  assert.equal(res.text.includes('root-topic'), false)
})

test('parent cycles terminate: B->C->B and self-parent never loop', () => {
  const b = freshSession(B, C)
  const c = freshSession(C, B)
  const sessions = new Map([[B, b], [C, c]])
  const chain = walkAncestorChain(c, { sessions })
  assert.equal(chain.chosen, null)
  assert.deepEqual(chain.chainIds, [B])
  assert.equal(chain.visited.has(C), true)
  const res = executeRecall(c, { target: '@topics' }, { sessions })
  assert.ok(!/parent-recall read-only/.test(res.text), res.text)

  const self = freshSession(C, C)
  const selfChain = walkAncestorChain(self, { sessions: new Map([[C, self]]) })
  assert.deepEqual(selfChain.chainIds, [])
  assert.equal(selfChain.hops, 0)
})

test('the walk is capped at MAX_ANCESTOR_HOPS and stops one level past it', () => {
  assert.equal(MAX_ANCESTOR_HOPS, 4)
  const ids = ['hop1', 'hop2', 'hop3', 'hop4']
  const build = (rootAt) => {
    const sessions = new Map()
    const leaf = freshSession(C, ids[0])
    sessions.set(C, leaf)
    let prev = C
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]
      const parentOf = i + 1 < ids.length ? ids[i + 1] : ''
      const node = rootAt === i + 1
        ? richSession(id, { cps: 2, parentSessionId: parentOf, marker: `m${i + 1}` })
        : freshSession(id, parentOf)
      sessions.set(id, node)
      prev = node
    }
    void prev
    return sessions
  }
  const atCap = executeRecall(freshSession(C, ids[0]), { target: '@topics' }, { sessions: build(4) })
  assert.match(atCap.text, /via parent-memory hop4 hops=4/)

  // Root one level deeper than the cap: the chain walk stops at the cap.
  const sessions = build(5)
  sessions.get('hop4').header.parentSessionId = 'hop5'
  sessions.set('hop5', richSession('hop5', { cps: 2, marker: 'm5' }))
  const chain = walkAncestorChain(freshSession(C, ids[0]), { sessions })
  assert.equal(chain.chosen, null)
  assert.equal(chain.hops, 0)
  assert.deepEqual(chain.chainIds, ids)
  const past = executeRecall(freshSession(C, ids[0]), { target: '@topics' }, { sessions })
  assert.ok(!/hops=/.test(past.text), past.text)
})

test('loadParentArchiveMap walks every hop so the sync picker can reach the root', async () => {
  const rootEvents = []
  for (let i = 0; i < 77; i++) {
    const a = 10 + i * 3
    rootEvents.push({ seq: a, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: `cold-root-leaf-${i}` }] } })
    rootEvents.push({
      seq: a + 2, type: 'user/message', surfaceOp: { op: 'replace', start: a, end: a + 1 }, sourceEventSeqs: [a, a + 1],
      data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: `[Compact topics:cold-root] stage ${i} [recall: @span:S${a}-${a + 2}]` }] },
    })
  }
  const parents = { [B]: A, [A]: '' }
  const store = { [B]: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }], [A]: rootEvents }
  const ctx = {
    sessions: new Map(),
    get: (name) => (name === 'sessionPersistence'
      ? { inspect: async (id) => (store[id] ? { meta: { id, parentSessionId: parents[id] || '' }, events: store[id] } : null) }
      : null),
  }
  const leaf = freshSession(C, B)
  const map = await loadParentArchiveMap(leaf, ctx, undefined, { target: '@topics' })
  assert.equal(map.has(B), true)
  assert.equal(map.has(A), true)
  assert.equal(compactionSpanCount(map.get(A)), 77)

  const res = executeRecall(leaf, { target: '@span:S10-12' }, {
    sessions: new Map([[C, leaf]]),
    archives: map,
  })
  assert.match(res.text, /cold-root-leaf-0/)
  assert.match(res.text, /via parent-archive main-A hops=2/)
})

test('loadParentArchiveMap survives a parent cycle', async () => {
  const parents = { [B]: C, [C]: B }
  const store = {
    [B]: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
    [C]: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
  }
  const ctx = {
    sessions: new Map(),
    get: (name) => (name === 'sessionPersistence'
      ? { inspect: async (id) => (store[id] ? { meta: { id, parentSessionId: parents[id] || '' }, events: store[id] } : null) }
      : null),
  }
  const map = await loadParentArchiveMap(freshSession(C, B), ctx, undefined, { target: '@topics' })
  // B is loaded once; the walk then sees C again (the caller itself) and stops.
  assert.equal(map.size, 1)
  assert.equal(map.has(B), true)
  assert.equal(map.has(C), false)
})

test('sidecar fallback also walks the chain when only the root has a backfill', () => {
  const dir = mkdtempSync(join(tmpdir(), 'multihop-side-'))
  const folder = join(dir, 'topic-backfill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${A}.json`), JSON.stringify({
    version: 1, sessionId: A, entries: [{ span: '@span:S4-5', topics: ['maas-bridge'] }],
  }))
  clearTopicBackfillCache()
  const leaf = freshSession(C, B)
  const options = {
    sessions: new Map([[B, freshSession(B, A)], [C, leaf]]),
    compactConfig: { topicIndexing: true, compactConfigDir: dir },
  }
  const topics = executeRecall(leaf, { target: '@topics' }, options)
  assert.match(topics.text, /maas-bridge/)
  assert.match(topics.text, /parent-recall read-only via sidecar/)
  assert.equal(topics.hops, 2)
  const span = executeRecall(leaf, { target: '@span:S4-5' }, options)
  assert.match(span.text, /sidecar-span @span:S4-5/)
})

test('two-hop penetration is idempotent and leaves no trace on either ancestor', () => {
  const root = richSession(A, { cps: 77, marker: 'iso' })
  const mid = freshSession(B, A)
  const leaf = freshSession(C, B)
  const midBefore = snapshot(mid)
  const rootBefore = snapshot(root)
  const sessions = new Map([[A, root], [B, mid], [C, leaf]])
  const first = executeRecall(leaf, { target: '@topics' }, { sessions })
  assert.match(first.text, /iso-topic/)
  const second = executeRecall(leaf, { target: '@span:S10-12' }, { sessions })
  assert.match(second.text, /leaf-iso-0-head/)
  const third = executeRecall(leaf, { target: '@span:S10-12' }, { sessions })
  assert.equal(third.text, second.text)
  assert.equal(snapshot(root), rootBefore)
  assert.equal(snapshot(mid), midBefore)
  assert.equal(root.appends(), 0)
})
