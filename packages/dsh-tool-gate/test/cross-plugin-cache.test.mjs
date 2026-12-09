import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as compact from '../../dsh-context-compact/lib/index.js'
import * as gate from '../lib/index.js'

const NOW = 1_700_000_000_000
const catalog = ['read', 'dev_reload_package', 'dev_mode_set', 'tool_unlock'].map((name) => ({ name }))

function createOfflineContext() {
  const compactConfigDir = mkdtempSync(path.join(os.tmpdir(), 'cross-plugin-cache-'))
  const listeners = new Map()
  const tools = new Map()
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
    create(id, opts = {}) {
      const events = []
      const surface = { nodes: [], replaceGeneration: 0 }
      const cwd = opts?.meta?.cwd || 'C:/work/workspace'
      return {
        id,
        header: { id, cwd },
        meta: { id, cwd },
        events,
        surface,
        get seq() { return events.length },
        snapshotEvents() { return events },
        eventAt(seq) { return events[seq] },
        append(type, data, appendOpts = {}) {
          const seq = events.length
          const ev = {
            seq,
            type,
            time: data?.time ?? NOW,
            data,
            ...(appendOpts.surfaceOp ? { surfaceOp: appendOpts.surfaceOp } : {}),
            ...(appendOpts.sourceEventSeqs ? { sourceEventSeqs: appendOpts.sourceEventSeqs } : {}),
          }
          events.push(ev)
          if (appendOpts.surfaceOp === 'append') surface.nodes.push(seq)
          else if (appendOpts.surfaceOp && appendOpts.surfaceOp.op === 'replace') {
            const startKey = appendOpts.surfaceOp.startSeq ?? appendOpts.surfaceOp.start
            const endKey = appendOpts.surfaceOp.endSeq ?? appendOpts.surfaceOp.end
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
    tools: { register(d) { tools.set(d.name, d); return () => tools.delete(d.name) } },
    commands: { register() { return () => {} } },
    systemPrompt: { section() { return () => {} }, context() { return () => {} } },
    effect(fn) { return fn() },
    provide() {},
    on(event, fn) {
      const arr = listeners.get(event) || []
      arr.push(fn)
      listeners.set(event, arr)
      return () => {
        const idx = arr.indexOf(fn)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    async serial(event, a, c, fallback) {
      const handlers = [...(listeners.get(event) || [])]
      let idx = 0
      const next = async () => {
        if (idx < handlers.length) return handlers[idx++](a, c, next)
        return fallback()
      }
      return next()
    },
  }
  return { ctx, sessions, tokenMeter, tools, compactConfigDir, cleanup: () => rmSync(compactConfigDir, { recursive: true, force: true }) }
}

function turn(s, n, tag, { bytes = 1400 } = {}) {
  s.append('turn/start', { turn: n })
  s.append('step/start', { turn: n, step: 1 })
  s.append('user/message', { id: `u-${n}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: `${tag} ` + 'x'.repeat(bytes) }] }, { surfaceOp: 'append' })
  s.append('assistant/message', { turn: n, step: 1, time: NOW, message: { id: `a-${n}`, role: 'assistant', source: { kind: 'model', provider: 'x', model: 'y' }, content: [{ type: 'text', text: `reply-${n}` }] } }, { surfaceOp: 'append' })
  s.append('step/end', { turn: n, step: 1 })
  s.append('turn/end', { turn: n, reason: { kind: 'completed' } })
}

function toolsFor(s, cfg = gate.DEFAULT_CONFIG) { return gate.filterTools(catalog, s, cfg, {}, NOW) }
function activity(s, n, time = NOW) {
  s.append('turn/start', { turn: n })
  s.append('step/start', { turn: n, step: 1 })
  s.append('assistant/message', { turn: n, step: 1, stream: [], time, message: { id: `act-${n}`, role: 'assistant', source: { kind: 'model', provider: 'x', model: 'y' }, content: [{ type: 'text', text: 'activity' }] } }, { surfaceOp: 'append' })
  s.append('step/end', { turn: n, step: 1 })
  s.append('turn/end', { turn: n, reason: { kind: 'completed' } })
}
function unlock(s, n = 1) {
  s.append('turn/start', { turn: n })
  s.append('tool/call', { turn: n, name: 'tool_unlock', arguments: JSON.stringify({ groups: ['dev'], action: 'on' }) })
  s.append('turn/end', { turn: n, reason: { kind: 'completed' } })
}

test('same-process real plugins + v4 SessionStore: append-only keeps exact tools JSON; boundaries relock', async (t) => {
  const h = createOfflineContext()
  t.after(h.cleanup)
  compact.apply(h.ctx, { compactConfigDir: h.compactConfigDir, takeoverNativeCompaction: false, topicIndexing: false })
  gate.apply(h.ctx)
  const s = h.sessions.create('cross-real-v4')
  for (let n = 1; n <= 6; n++) turn(s, n, `CACHE_${n}`, { bytes: 1400 })
  unlock(s, 7); activity(s, 8); activity(s, 9); activity(s, 10); activity(s, 11)
  const before = JSON.stringify(toolsFor(s))
  assert.ok(before.includes('dev_reload_package'))
  compact.commitSpanCompaction(s, h.tokenMeter, compact.planSpanCompaction(s, h.tokenMeter, { turns: [1, 3], summary: 'cross append' }, 1), { compactConfigDir: h.compactConfigDir })
  assert.equal(JSON.stringify(toolsFor(s)), before, 'append compaction must not relock/mutate tools schema')
  activity(s, 12)
  assert.equal(JSON.stringify(toolsFor(s)), before)
  const recentActivity = s.snapshotEvents().filter((e) => e.type === 'assistant/message').at(-1)?.time ?? NOW
  const cold = gate.filterTools(catalog, s, gate.DEFAULT_CONFIG, {}, recentActivity + 300001)
  assert.ok(!cold.some((tool) => tool.name === 'dev_reload_package'), 'cold cache closes candidate')
  unlock(s, 13); activity(s, 14); activity(s, 15); activity(s, 16); activity(s, 17)
  compact.epochRecord(s).pmw.open = true
  compact.commitSpanCompaction(s, h.tokenMeter, compact.planSpanCompaction(s, h.tokenMeter, { from: 'turn:1', to: 'turn:3', summary: 'cross L1', mergeSummaries: true }, 1), { compactConfigDir: h.compactConfigDir })
  assert.ok(!toolsFor(s).some((tool) => tool.name === 'dev_reload_package'), 'rewrite immediately closes')
  unlock(s, 18); activity(s, 19); activity(s, 20); activity(s, 21); activity(s, 22)
  const toolHeader = s.append('request/header', { header: { config: { provider: 'x', model: 'y' }, tools: [{ name: 'dev_new', description: 'test', parameters: { type: 'object' } }] }, reason: 'series', startsSeries: true })
  s.append('developer/message', { headerSeq: toolHeader.seq, message: { id: 'd', role: 'developer', source: { kind: 'tool-addition' }, content: [{ type: 'tool-addition', toolName: 'dev_new' }] } }, { surfaceOp: 'append' })
  compact.commitSpanCompaction(s, h.tokenMeter, compact.planSpanCompaction(s, h.tokenMeter, { from: 'auto', to: 'turn:6', summary: 'rebase' }, 1), { compactConfigDir: h.compactConfigDir })
  assert.ok(!toolsFor(s).some((tool) => tool.name === 'dev_reload_package'), 'v4 rebase immediately closes')
  const assembled = (await h.ctx.serial('system-prompt/assemble', {}, { agent: { session: s } }, async () => ({ tools: catalog, contexts: [] }))).tools
  assert.ok(!assembled.some((tool) => tool.name === 'dev_reload_package'), 'real assemble hook applies same tools schema')
})

test('same-process real plugins: hard cap and once have exact timing', async (t) => {
  const h = createOfflineContext()
  t.after(h.cleanup)
  compact.apply(h.ctx, { compactConfigDir: h.compactConfigDir, takeoverNativeCompaction: false, topicIndexing: false })
  gate.apply(h.ctx)
  const s = h.sessions.create('cross-real-v3', { meta: { cwd: 'C:/work/workspace' } })
  for (let n = 1; n <= 5; n++) {
    s.append('turn/start', { turn: n })
    s.append('user/message', { id: `u${n}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'cache history '.repeat(500) }] }, { surfaceOp: 'append' })
    s.append('turn/end', { turn: n, reason: { kind: 'completed' } })
  }
  unlock(s, 6)
  for (let n = 7; n <= 17; n++) activity(s, n)
  assert.ok(toolsFor(s).some((tool) => tool.name === 'dev_reload_package'))
  activity(s, 18)
  assert.ok(toolsFor(s).some((tool) => tool.name === 'dev_reload_package'), 'hot cache keeps the idle group until PMW')
  assert.ok(!gate.filterTools(catalog, s, gate.DEFAULT_CONFIG, {}, NOW + gate.DEFAULT_CONFIG.cacheExpiryMs + 1).some((tool) => tool.name === 'dev_reload_package'))
  s.append('turn/start', { turn: 19 })
  s.append('tool/call', { turn: 19, name: 'tool_unlock', arguments: JSON.stringify({ groups: ['dev'], action: 'once' }) })
  s.append('turn/end', { turn: 19, reason: { kind: 'completed' } })
  assert.ok(toolsFor(s).some((tool) => tool.name === 'dev_reload_package'))
  activity(s, 20)
  compact.commitSpanCompaction(s, h.tokenMeter, compact.planSpanCompaction(s, h.tokenMeter, { from: 'turn:1', to: 'turn:5', summary: 'v3 append' }, 1), { compactConfigDir: h.compactConfigDir })
  assert.ok(toolsFor(s).some((tool) => tool.name === 'dev_reload_package'), 'once waits for PMW while cache is hot')
  assert.ok(!gate.filterTools(catalog, s, gate.DEFAULT_CONFIG, {}, NOW + gate.DEFAULT_CONFIG.cacheExpiryMs + 1).some((tool) => tool.name === 'dev_reload_package'))
  assert.ok(h.tools.has('tool_unlock') && h.tools.has('context_compact'))
})
