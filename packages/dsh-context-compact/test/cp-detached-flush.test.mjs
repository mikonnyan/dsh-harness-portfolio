import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apply,
  classifySurfaceNode,
  commitSpanCompaction,
  epochRecord,
  executeRecall,
  getStagedQueueSnapshot,
  planSpanCompaction,
  resolveLeafSurfaceSeqs,
} from '../lib/index.js'

function createOfflineHarness() {
  const compactConfigDir = mkdtempSync(join(tmpdir(), 'cp-detached-flush-'))
  const registeredTools = new Map()
  const listeners = new Map()
  const tokenMeter = {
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
  const sessions = {
    create(id) {
      const events = []
      const surface = { nodes: [], replaceGeneration: 0 }
      return {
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
          const ev = {
            seq,
            type,
            time: Date.now(),
            data,
            ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
            ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
          }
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
    },
  }
  const ctx = {
    sessions,
    tokenMeter,
    on(event, fn) {
      const arr = listeners.get(event) || []
      arr.push(fn)
      listeners.set(event, arr)
      return () => {
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    async serial(event, ...args) {
      for (const fn of [...(listeners.get(event) || [])]) await fn(...args)
    },
    tools: { register(def) { registeredTools.set(def.name, def); return () => registeredTools.delete(def.name) } },
    systemPrompt: { section() { return () => {} }, context() { return () => {} } },
    effect(fn) { return fn() },
    provide() {},
  }
  apply(ctx, { compactConfigDir, takeoverNativeCompaction: false, topicIndexing: false })
  return { ctx, sessions, tokenMeter, registeredTools, compactConfigDir, cleanup: () => rmSync(compactConfigDir, { recursive: true, force: true }) }
}

function turn(session, n, tag, { bytes = 2500 } = {}) {
  session.append('turn/start', { turn: n })
  session.append('step/start', { turn: n, step: 1 })
  session.append('user/message', {
    id: `u-${n}`,
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: `${tag} ` + 'x'.repeat(bytes) }],
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: n,
    step: 1,
    message: {
      id: `a-${n}`,
      role: 'assistant',
      source: { kind: 'model' },
      content: [{ type: 'text', text: `reply-${n} ${tag}` }],
    },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: n, reason: { kind: 'completed' } })
}

function textOf(session, seq) {
  return JSON.stringify(session.eventAt(seq)?.data ?? '')
}

test('auto mergeSummaries stage+flush keeps CP_DETACHED after a DEV barrier', async (t) => {
  const { ctx, sessions, tokenMeter, registeredTools, compactConfigDir, cleanup } = createOfflineHarness()
  t.after(cleanup)
  const session = sessions.create('cp-detached-dev-barrier')
  turn(session, 1, 'PRE_BARRIER', { bytes: 2500 })
  const dev = session.append('developer/message', {
    message: {
      id: 'dev-barrier',
      role: 'developer',
      content: [{ type: 'text', text: 'DEV_BARRIER_KEEP' }],
    },
  }, { surfaceOp: 'append' })
  turn(session, 2, 'DETACHED_LEAF_NEEDLE', { bytes: 2500 })
  turn(session, 3, 'DETACHED_LEAF_THREE', { bytes: 2500 })
  const now = Date.now() + 300000
  const detached = commitSpanCompaction(session, tokenMeter, {
    ...planSpanCompaction(session, tokenMeter, {
      turns: [2, 3],
      summary: 'Detached checkpoint covering turns 2 and 3.',
      now,
    }, 1),
    now,
  }, { compactConfigDir })
  const cpSeq = detached.replaceEventSeq
  assert.equal(classifySurfaceNode(session, cpSeq).kind, 'CP_DETACHED')
  assert.equal(classifySurfaceNode(session, dev.seq).kind, 'DEV')
  const leavesBefore = resolveLeafSurfaceSeqs(session.snapshotEvents(), [cpSeq])
  assert.ok(leavesBefore.some((seq) => textOf(session, seq).includes('DETACHED_LEAF_NEEDLE')))

  for (let n = 4; n <= 7; n++) turn(session, n, `AFTER_${n}`, { bytes: 2500 })
  session.append('turn/start', { turn: 8 })
  session.append('step/start', { turn: 8, step: 1 })
  session.append('user/message', {
    id: 'u-open',
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: 'OPEN_TAIL' }],
  }, { surfaceOp: 'append' })

  epochRecord(session).pmw.open = true
  const tool = registeredTools.get('context_compact')
  const signal = new AbortController().signal
  const stagedOut = await tool.execute({
    spans: [{
      from: 'auto',
      to: 'auto',
      mergeSummaries: true,
      summary: 'Merge detached checkpoint after the dev barrier.',
    }],
  }, { callId: 'call_merge_detached', agent: { id: 'agent-merge', session }, signal })
  assert.match(stagedOut.text, /staged/)

  const staged = getStagedQueueSnapshot(session).spans[0]
  assert.ok(staged.shadowedSeqs.includes(cpSeq), 'stage plan covers CP_DETACHED')
  assert.ok(!staged.shadowedSeqs.includes(dev.seq), 'stage plan leaves the DEV barrier outside')
  assert.ok(staged.resolvedTurns.includes(2) && staged.resolvedTurns.includes(3))
  assert.equal(staged.turns, undefined)
  const devIdx = session.surface.nodes.indexOf(dev.seq)
  for (const cluster of staged.clusters) {
    assert.ok(!cluster.seqs.includes(dev.seq))
    const idxs = cluster.seqs.map((seq) => session.surface.nodes.indexOf(seq))
    assert.ok(idxs.every((i) => i < devIdx) || idxs.every((i) => i > devIdx))
  }

  const flushPlan = planSpanCompaction(session, tokenMeter, staged, 1)
  assert.ok(flushPlan.shadowedSeqs.includes(cpSeq), 'flush replan still covers CP_DETACHED')
  assert.ok(!flushPlan.shadowedSeqs.includes(dev.seq))
  assert.ok(flushPlan.resolvedTurns.includes(2) && flushPlan.resolvedTurns.includes(3))
  for (const cluster of flushPlan.clusters) {
    assert.ok(!cluster.seqs.includes(dev.seq))
    const idxs = cluster.seqs.map((seq) => session.surface.nodes.indexOf(seq))
    assert.ok(idxs.every((i) => i < devIdx) || idxs.every((i) => i > devIdx))
  }

  const beforeTokens = tokenMeter.measure(session).surfaceTokens
  await ctx.serial('agent/turn-stopping', { agent: { id: 'agent-merge', session }, turn: 8, signal })
  await new Promise((resolve) => setImmediate(resolve))
  const afterTokens = tokenMeter.measure(session).surfaceTokens

  assert.equal(getStagedQueueSnapshot(session).spans.length, 0)
  assert.ok(!session.surface.nodes.includes(cpSeq), 'CP_DETACHED left the surface')
  assert.ok(session.surface.nodes.includes(dev.seq), 'DEV barrier stayed on the surface')
  assert.match(textOf(session, dev.seq), /DEV_BARRIER_KEEP/)
  assert.ok(afterTokens < beforeTokens - 300, `surface tokens ${beforeTokens} -> ${afterTokens}`)
  const leavesAfter = resolveLeafSurfaceSeqs(session.snapshotEvents(), [cpSeq])
  assert.deepEqual(leavesAfter, leavesBefore)

  const summarySeq = session.surface.nodes.find((seq) => textOf(session, seq).includes('Merge detached checkpoint after the dev barrier'))
  assert.ok(summarySeq)
  const tag = session.eventAt(summarySeq).data.content.map((block) => block.text ?? '').join('\n').match(/@span:\S+/)[0]
  const hit = executeRecall(session, { target: tag, query: 'DETACHED_LEAF_NEEDLE', context_lines: 0 })
  assert.match(hit.text, /DETACHED_LEAF_NEEDLE/)
})
