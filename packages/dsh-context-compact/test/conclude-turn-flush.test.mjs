import { resolveDshRoot } from './resolve-dsh-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { apply } from '../lib/index.js'

const DSH_ROOT = resolveDshRoot()
if (!DSH_ROOT) {
  test('host integration (skipped: set DSH_ROOT to run)', { skip: 'DSH host runtime not installed' }, () => {})
  process.exit(0)
}
const importAt = (name) => import(pathToFileURL(path.join(DSH_ROOT, name, 'lib', 'index.js')).href)
const { Context } = await importAt('cordis')
const { default: SessionStore } = await importAt('dsh-session')
const { TokenMeter } = await importAt('dsh-token-meter')
const persistencePath = pathToFileURL(path.join(DSH_ROOT, 'dsh-session-persistence', 'lib', 'index.js')).href
const persistence = await import(persistencePath).catch(() => ({}))
const assertContiguous = typeof persistence.assertContiguous === 'function' ? persistence.assertContiguous : (id, events, cursor) => {
  for (const [index, event] of events.entries()) if (event.seq !== cursor + index) throw new Error(`append seq mismatch for "${id}": expected ${cursor + index} at index ${index}, got ${event.seq}`)
}

function user(text) {
  return { id: `u-${text}`, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] }
}
function toolAssistant(step) {
  return { turn: 2, step, message: { id: `a-${step}`, role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '先压缩再结束本轮。' }, { type: 'tool-call', id: `compact-${step}`, name: 'context_compact', arguments: '{}' }] } }
}
function result(callId, text = 'done') {
  return { turn: 2, step: 2, message: { id: `r-${callId}`, role: 'user', source: { kind: 'tool', callId }, content: [{ type: 'tool-result', toolCallId: callId, isError: false, content: [{ type: 'text', text }] }] } }
}
function assertAligned(session, persisted, label) {
  const log = session.log
  for (let i = 0; i < log.length; i++) assert.equal(log[i].seq, i, `${label}: log seq ${i}`)
  for (let i = 0; i < session.events.length; i++) assert.equal(session.events[i].seq, i, `${label}: events seq ${i}`)
  assert.equal(session.events.length, log.length - (session.checkpoint?.length ?? 0), `${label}: cursor aligned`)
  assertContiguous(session.id, persisted, 0)
  assert.equal(persisted.at(-1)?.seq, log.at(-1).seq, `${label}: durable tail`)
}

test('Round 1 A/B: inspect -> conclude stages, real turn-stopping commits, concurrent flush stays contiguous', async (t) => {
  const compactConfigDir = mkdtempSync(path.join(os.tmpdir(), 'compact-conclude-turn-'))
  t.after(() => rmSync(compactConfigDir, { recursive: true, force: true }))
  const ctx = new Context()
  let tool
  ctx.provide('tools', { register(def) { if (def.name === 'context_compact') tool = def; return () => {} } })
  ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
  const sessions = new SessionStore(ctx)
  const meter = new TokenMeter(ctx)
  ctx.sessions = sessions
  ctx.tokenMeter = meter
  const persisted = []
  const barriers = []
  ctx.on('session/flush', async (session) => {
    const pending = session.checkpoint ?? session.log
    await Promise.all(barriers.splice(0))
    for (const ev of pending) persisted[ev.seq] = structuredClone(ev)
    assertContiguous(session.id, persisted, 0)
  })
  apply(ctx, { compactConfigDir })
  const session = sessions.prepare('round1-conclude-seq-77345', { meta: { cwd: os.tmpdir() } })
  sessions.enter(session)
  session.append('request/header', { header: { config: { provider: 'test', model: 'test' } }, reason: 'initial' })
  session.append('request/context', { provider: 'test', model: 'test', contextWindow: 1_000_000 })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', user('保留真实历史 '.repeat(1800)), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 2 })
  session.append('assistant/message', toolAssistant(2), { surfaceOp: 'append' })
  session.append('tool/call', { turn: 2, step: 2, callId: 'compact-2', name: 'context_compact', arguments: '{}' })
  const exec = { agent: { session }, callId: 'compact-2', signal: new AbortController().signal, concludeTurn() {} }
  await tool.execute({ inspect: true }, exec)
  const out = await tool.execute({ conclude_turn: true, spans: [{ from: 'auto', to: 'auto', summary: '真实历史已压缩，保留此摘要。' }] }, exec)
  assert.match(out.text, /deferred until after turn\/end|queued after turn\/end/)
  assert.equal(session.events.length, session.log.length, 'A: no event truncation during tools/execute')
  const before = session.log.length
  session.append('tool/result', result('compact-2', out.text), { surfaceOp: 'append' })
  session.append('step/end', { turn: 2, step: 2 })
  assert.equal(session.log.at(-1).seq, before + 1, 'A: no seq hole before turn-stopping')
  await ctx.serial('agent/turn-stopping', { agent: { session }, turn: 2, signal: exec.signal })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(session.events.length, session.log.length, 'A: append-only checkpoint keeps cursors aligned')
  assert.equal(session.log.filter((ev) => ev.type === 'compaction/summary').length, 1, 'A: real span committed')
  await sessions.flush(session)
  assertAligned(session, persisted, 'A')

  // B: a background flush is already in flight when the next user event lands.
  let release
  barriers.push(new Promise((resolve) => { release = resolve }))
  const concurrent = sessions.flush(session)
  session.append('user/message', user('下一轮并发落盘'), { surfaceOp: 'append' })
  release()
  await Promise.all([concurrent, sessions.flush(session), sessions.flush(session)])
  assertAligned(session, persisted, 'B')
  assert.equal(new Set(persisted.map((ev) => ev.seq)).size, persisted.length, 'B: no duplicate durable seq')
})
