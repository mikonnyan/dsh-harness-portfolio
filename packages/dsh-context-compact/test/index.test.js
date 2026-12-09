import { resolveDshRoot } from './resolve-dsh-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  installOrphanAssistantTolerance,
  evictWorkerTailSpills,
  executeRecall,
  getEvent,
} from '../lib/index.js'

const DSH_ROOT = resolveDshRoot()
if (!DSH_ROOT) {
  test('host integration (skipped: set DSH_ROOT to run)', { skip: 'DSH host runtime not installed' }, () => {})
  process.exit(0)
}
const TEST_CWD = path.join(os.homedir(), 'workspace')

const { Context } = await import(pathToFileURL(path.join(DSH_ROOT, 'cordis', 'lib', 'index.js')).href)
const { default: SessionStore } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-session', 'lib', 'index.js')).href)
const { TokenMeter } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-token-meter', 'lib', 'index.js')).href)

function harness(id) {
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  const tokenMeter = new TokenMeter(ctx)
  const session = sessions.prepare(id, { meta: { cwd: TEST_CWD } })
  sessions.enter(session)
  return { session, tokenMeter }
}

test('seq 64635 orphan assistant/message is scrubbed and measure() does not throw', () => {
  const { session, tokenMeter } = harness('orphan-64635')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('user/message', {
    id: 'u-64635',
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: 'hi' }],
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-real',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: '正文' }],
    },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const orphan = session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    dispatchExplanation: true,
    dispatchSummarySynthetic: true,
    message: {
      id: 'synthetic-64635',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: '已派发后台流水线 seq 64635' }],
    },
  }, { surfaceOp: 'append' })

  assert.doesNotThrow(() => tokenMeter.measure(session))
  installOrphanAssistantTolerance(tokenMeter)
  assert.doesNotThrow(() => tokenMeter.measure(session))
  const visible = session.deriveMessages().map((message) => JSON.stringify(message))
  assert.equal(visible.some((text) => text.includes('正文')), true)
  assert.ok(orphan.seq > 0)
})

test('a throwing token-meter fold skips the orphan anchor and still advances', () => {
  class OldMeter {
    _foldEvent(session, state, event) {
      if (event.type === 'assistant/message' && (state.stepStart == null || state.stepStart.turn !== event.data.turn)) {
        throw new Error(`token meter: assistant/message at seq ${event.seq} has no matching step/start event`)
      }
      state.anchor = 'replaced'
      state.surfaceTokens = (state.surfaceTokens || 0) + 5
      state.surface = [...(state.surface || []), { seq: event.seq }]
    }
  }
  const meter = new OldMeter()
  assert.equal(installOrphanAssistantTolerance(meter), true)
  assert.equal(installOrphanAssistantTolerance(meter), false)
  const state = { stepStart: undefined, surface: [], surfaceTokens: 0, anchor: 'keep' }
  OldMeter.prototype._foldEvent.call(meter, {}, state, {
    type: 'assistant/message',
    seq: 64635,
    surfaceOp: 'append',
    data: { turn: 4, step: 1, message: { content: [{ type: 'text', text: 'x' }] } },
  })
  assert.equal(state.anchor, 'keep')
  assert.equal(state.surfaceTokens, 5)
  assert.equal(state.stepStart, undefined)
  assert.deepEqual(state.surface, [{ seq: 64635 }])
})

function workerHarness(id, parentSession) {
  const ctx = new Context()
  const sessions = new SessionStore(ctx)
  const tokenMeter = new TokenMeter(ctx)
  const session = sessions.prepare(id, {
    meta: { cwd: TEST_CWD, ...(parentSession ? { parentSession, delegationDepth: 1 } : {}) },
  })
  sessions.enter(session)
  session.append('turn/start', { turn: 1 })
  return { ctx, session, tokenMeter }
}

function workerTool(session, tokenMeter, step, callId, name = 'read', text = `original-${callId} ${'x'.repeat(6500)}`) {
  session.append('step/start', { turn: 1, step })
  session.append('assistant/message', {
    turn: 1, step,
    message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: callId, name, arguments: '{}' }] },
  }, { surfaceOp: 'append' })
  const call = session.append('tool/call', { turn: 1, step, callId, name, arguments: '{}' })
  const result = session.append('tool/result', {
    turn: 1, step,
    message: {
      id: `message-${callId}`, role: 'user', source: { kind: 'tool', callId },
      content: [{ type: 'tool-result', toolCallId: callId, isError: false, content: [{ type: 'text', text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  assert.ok(tokenMeter.estimateMessage(result.data.message) >= 1500)
  return result
}

function workerVisibleResult(session, callId) {
  return getEvent(session, session.surface.nodes.find((seq) => getEvent(session, seq)?.data?.message?.source?.callId === callId))
}

test('evictWorkerTailSpills never changes a main session', () => {
  const { ctx, session, tokenMeter } = workerHarness('worker-tail-main')
  workerTool(session, tokenMeter, 1, 'main-heavy')
  session.append('step/start', { turn: 1, step: 3 })
  assert.deepEqual(evictWorkerTailSpills(session, 'pre-step', { tokenMeter }, ctx), { folded: 0, reason: 'main-session' })
  assert.match(workerVisibleResult(session, 'main-heavy').data.message.content[0].content[0].text, /^original-main-heavy/)
})

test('evictWorkerTailSpills protects the latest two steps and recalls archived heavy results losslessly', () => {
  const { ctx, session, tokenMeter } = workerHarness('worker-tail-child', 'parent')
  const original = workerTool(session, tokenMeter, 1, 'worker-heavy')
  const excluded = workerTool(session, tokenMeter, 1, 'worker-subagent', 'subagent')
  workerTool(session, tokenMeter, 2, 'worker-previous')
  workerTool(session, tokenMeter, 3, 'worker-current')
  const outcome = evictWorkerTailSpills(session, 'pre-step', { tokenMeter }, ctx)
  assert.equal(outcome.folded, 1)
  assert.deepEqual(outcome.archived, ['@call:worker-heavy'])
  const compacted = workerVisibleResult(session, 'worker-heavy')
  const pointer = compacted.data.message.content[0].content[0].text
  assert.match(pointer, /^\[Compact-Auto\] \[Worker-Tail-Spill\] read \(1[5-9]\d\d est\. tok/)
  assert.match(pointer, /\[Worker-Tail-Spill-Archived\] \[recall: @call:worker-heavy\]/)
  assert.equal(pointer.includes('x'.repeat(1000)), false)
  assert.equal(pointer.includes('[Worker-Tail-Spill-Archived]'), true)
  assert.match(workerVisibleResult(session, 'worker-subagent').data.message.content[0].content[0].text, /^original-worker-subagent/)
  for (const id of ['worker-previous', 'worker-current']) {
    assert.match(workerVisibleResult(session, id).data.message.content[0].content[0].text, new RegExp(`^original-${id}`))
  }
  assert.equal(evictWorkerTailSpills(session, 'pre-step', { tokenMeter }, ctx).folded, 0)
  const recalled = executeRecall(session, { target: '@call:worker-heavy' })
  assert.ok(recalled.text.includes(original.data.message.content[0].content[0].text))
  assert.ok(excluded)
})
