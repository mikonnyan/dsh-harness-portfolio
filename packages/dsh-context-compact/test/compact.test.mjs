import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  apply,
  buildLargeBlocksDirectory,
  buildInspectReport,
  buildSoftWatermarkHint,
  checkConcludeTurnEligibility,
  classifySpanOverlap,
  getStagedQueueSnapshot,
  inspectSoftWatermark,
  isResultAlreadyCompacted,
  isSameSpanTarget,
  isSpanAlreadyCompacted,
  limitAutoSummary,
  buildAutoSpanDigest,
  planResultCompaction,
  commitResultCompaction,
  planSpanCompaction,
  commitSpanCompaction as rawCommitSpanCompaction,
  createUserMessage,
  compactCheckpointSource,
  inspectSessionLog,
  latestClosedTurn,
  parseTurnsToken,
  resolveSpanTurns,
  resolveSurfaceNodeTurns,
  executeRecall,
  isHighContextOccupancy,
  resolveLeafSurfaceSeqs,
  toolPairingBalancedBefore,
  toolPairingBalancedAfter,
  getGlobalRuntimeState,
  collectHardResultCandidates,
  runHardCompaction as rawRunHardCompaction,
  auditNativeCompactionPresets,
} from '../lib/index.js'

const TEST_COMPACT_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'compact-main-test-'))
test.after(() => rmSync(TEST_COMPACT_CONFIG_DIR, { recursive: true, force: true }))
const commitSpanCompaction = (session, tokenMeter, plan, config = {}) =>
  rawCommitSpanCompaction(session, tokenMeter, plan, { compactConfigDir: TEST_COMPACT_CONFIG_DIR, ...config })
const runHardCompaction = (session, tokenMeter, options = {}) =>
  rawRunHardCompaction(session, tokenMeter, { compactConfigDir: TEST_COMPACT_CONFIG_DIR, ...options })

import { resolveDshRoot } from './resolve-dsh-root.mjs'
const DSH_ROOT = resolveDshRoot()
const TEST_CWD = path.join(os.tmpdir(), 'compact-test-workspace')

if (!DSH_ROOT) {
  test('dsh-context-compact host integration (skipped: set DSH_ROOT to run)', { skip: 'DSH host runtime not installed' }, () => {})
  process.exit(0)
}

const { Context } = await import(pathToFileURL(path.join(DSH_ROOT, 'cordis', 'lib', 'index.js')).href)
const { default: SessionStore } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-session', 'lib', 'index.js')).href)
const { TokenMeter } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-token-meter', 'lib', 'index.js')).href)

/** Create a lightweight test harness using real Cordis Context, DSH SessionStore, and TokenMeter */
async function createTestHarness() {
  const ctx = new Context()
  const registeredTools = new Map()
  const promptSections = new Map()
  const promptContexts = new Map()

  ctx.provide('tools', {
    register(def) {
      registeredTools.set(def.name, def)
      return () => registeredTools.delete(def.name)
    },
  })
  ctx.provide('systemPrompt', {
    section(sec) {
      promptSections.set(sec.name, sec)
      return () => promptSections.delete(sec.name)
    },
  context(ctxDef) {
      promptContexts.set(ctxDef.name, ctxDef)
      return () => promptContexts.delete(ctxDef.name)
    },
  })

  const sessions = new SessionStore(ctx)
  const originalPrepare = sessions.prepare.bind(sessions)
  sessions.prepare = (id, options) => {
    if (options?.seedSource === 'persistence') {
      const live = sessions.store.get(id)
      if (live) live.detach()
    }
    const session = originalPrepare(id, options)
    if (session.header?.id && options?.seedSource !== 'persistence') sessions.enter(session)
    return session
  }
  const tokenMeter = new TokenMeter(ctx)
  ctx.sessions = sessions
  ctx.tokenMeter = tokenMeter

  apply(ctx, { compactConfigDir: TEST_COMPACT_CONFIG_DIR })

  async function emitTurnStopping(agent, turn, signal) {
    await ctx.serial('agent/turn-stopping', { agent, turn, signal })
  }

  return {
    ctx,
    ctx,
    sessions: ctx.sessions,
    tokenMeter: ctx.tokenMeter,
    registeredTools,
    promptSections,
    promptContexts,
    emitTurnStopping,
  }
}

function addCompleteTurnWithTool(session, turn, callId, toolName, resultText, userText = `User prompt for turn ${turn}`) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) {
    session.append('request/header', {
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
      reason: 'initial',
    })
    session.append('request/context', {
      provider: 'deepseek',
      model: 'deepseek-chat',
      contextWindow: 100000,
    })
  }
  session.append('user/message', {
    id: `u-${turn}`,
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: userText }],
  }, { surfaceOp: 'append' })

  const c1 = session.append('assistant/chunk', {
    turn,
    step: 1,
    chunk: { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: '{}' },
  })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: {
      id: `a-${turn}-1`,
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c1.seq] })

  const tc = session.append('tool/call', {
    turn,
    step: 1,
    callId,
    name: toolName,
    arguments: '{}',
  })
  const tr = session.append('tool/result', {
    turn,
    step: 1,
    message: {
      id: `tr-${turn}`,
      role: 'user',
      source: { kind: 'tool', callId },
      content: [{
        type: 'tool-result',
        toolCallId: callId,
        isError: false,
        content: [{ type: 'text', text: resultText }],
      }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc.seq] })
  session.append('step/end', { turn, step: 1 })

  session.append('step/start', { turn, step: 2 })
  const c2 = session.append('assistant/chunk', {
    turn,
    step: 2,
    chunk: { type: 'text-delta', index: 0, text: `Turn ${turn} response.` },
  })
  session.append('assistant/message', {
    turn,
    step: 2,
    message: {
      id: `a-${turn}-2`,
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'text', text: `Turn ${turn} response.` }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c2.seq] })
  session.append('step/end', { turn, step: 2 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return tr.seq
}

function addOpenTurnToolStep(session, turn, step, callId, resultText, toolName = 'read', settle = true) {
  session.append('step/start', { turn, step })
  const chunk = session.append('assistant/chunk', { turn, step, chunk: { type: 'tool-call-delta', index: 0, id: callId, name: toolName, argumentsDelta: '{}' } })
  session.append('assistant/message', { turn, step, message: { id: `a-${turn}-${step}`, role: 'assistant', content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }] } }, { surfaceOp: 'append', sourceEventSeqs: [chunk.seq] })
  const call = session.append('tool/call', { turn, step, callId, name: toolName, arguments: '{}' })
  if (settle) session.append('tool/result', { turn, step, message: { id: `r-${callId}`, role: 'user', source: { kind: 'tool', callId }, content: [{ type: 'tool-result', toolCallId: callId, isError: false, content: [{ type: 'text', text: resultText }] }] } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  session.append('step/end', { turn, step })
}

function makeHardSession(session, tokenMeter) {
  addCompleteTurnWithTool(session, 1, 'hard_old_1', 'read', 'old\n'.repeat(9000))
  addCompleteTurnWithTool(session, 2, 'hard_old_2', 'read', 'older\n'.repeat(7000))
  session.append('turn/start', { turn: 3 })
  addOpenTurnToolStep(session, 3, 1, 'hard_open_1', 'open\n'.repeat(9000))
  addOpenTurnToolStep(session, 3, 2, 'hard_open_2', 'recent\n'.repeat(500))
  addOpenTurnToolStep(session, 3, 3, 'hard_open_3', 'latest\n'.repeat(500))
  session.append('step/start', { turn: 3, step: 4 })
  const measurement = tokenMeter.measure(session)
  return { contextWindow: Math.ceil(measurement.totalTokens / 0.76), measurement }
}

test('hard pre-step is quiet at 74% and archives to <=55% at 76%', async () => {
  const { sessions, tokenMeter, ctx } = await createTestHarness()
  const session = sessions.prepare('test-hard-ratio', { meta: { cwd: TEST_CWD } })
  Object.defineProperty(sessions, 'main', { value: session, configurable: true })
  const { contextWindow, measurement } = makeHardSession(session, tokenMeter)
  const agent = { session }
  const agentCtx = ctx
  session.append('request/context', { provider: 'deepseek', model: 'deepseek-chat', contextWindow: Math.ceil(measurement.totalTokens / 0.74) })
  const before = session.surface.replaceGeneration
  await agentCtx.waterfall('agent/pre-step', { agent, turn: 3, step: 4, messages: [], signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.equal(session.surface.replaceGeneration, before)
  session.append('request/context', { provider: 'deepseek', model: 'deepseek-chat', contextWindow })
  assert.ok(tokenMeter.measure(session).totalTokens / contextWindow >= 0.75)
  await agentCtx.waterfall('agent/pre-step', { agent, turn: 3, step: 4, messages: [], signal: new AbortController().signal }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.ok(session.surface.replaceGeneration > before)
  assert.ok(tokenMeter.measure(session).totalTokens / contextWindow <= 0.55, `ratio=${tokenMeter.measure(session).totalTokens / contextWindow}`)
})

test('hard candidates include completed open-turn results but exclude in-flight and recent two steps', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-hard-open', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'closed_result', 'read', 'closed\n'.repeat(100))
  session.append('turn/start', { turn: 2 })
  addOpenTurnToolStep(session, 2, 1, 'open_old', 'old\n'.repeat(1000))
  addOpenTurnToolStep(session, 2, 2, 'open_recent', 'recent')
  addOpenTurnToolStep(session, 2, 3, 'open_latest', 'latest')
  addOpenTurnToolStep(session, 2, 4, 'open_running', '', 'read', false)
  const ids = collectHardResultCandidates(session, tokenMeter).map((c) => c.callId)
  assert.ok(ids.includes('open_old'))
  assert.ok(ids.includes('closed_result'))
  assert.ok(!ids.includes('open_recent'))
  assert.ok(!ids.includes('open_latest'))
  assert.ok(!ids.includes('open_running'))
})

test('hard result archive retains exact recall and never calls ctx.llm', async () => {
  const { sessions, tokenMeter, ctx } = await createTestHarness()
  let llmCalls = 0
  ctx.llm = { stream() { llmCalls++; throw new Error('LLM forbidden') } }
  const session = sessions.prepare('test-hard-recall', { meta: { cwd: TEST_CWD } })
  makeHardSession(session, tokenMeter)
  session.append('request/context', { contextWindow: 10000 })
  const result = runHardCompaction(session, tokenMeter, { hardTargetRatio: 0.55 })
  assert.ok(result.resultCount > 0)
  const recalled = executeRecall(session, { target: '@call:hard_open_1', query: 'open', context_lines: 0 })
  assert.ok(recalled.text.includes('open'))
  assert.equal(llmCalls, 0)
})

test('hard pre-step passes through with compaction lock or missing contextWindow', async () => {
  const { sessions, tokenMeter, ctx } = await createTestHarness()
  const session = sessions.prepare('test-hard-guards', { meta: { cwd: TEST_CWD } })
  const { contextWindow } = makeHardSession(session, tokenMeter)
  const agentCtx = ctx
  const enter = () => Promise.resolve({ kind: 'enter', messages: [] })
  let before = session.surface.replaceGeneration
  session.append('compaction/start', { turn: 3 })
  session.append('request/context', { contextWindow })
  await agentCtx.waterfall('agent/pre-step', { agent: { session }, turn: 3, step: 4, signal: new AbortController().signal }, enter)
  assert.equal(session.surface.replaceGeneration, before)
  session.append('compaction/end', { turn: 3 })
  session.append('request/context', {})
  await agentCtx.waterfall('agent/pre-step', { agent: { session }, turn: 3, step: 4, signal: new AbortController().signal }, enter)
  assert.equal(session.surface.replaceGeneration, before)
})

test('overflow retry shrinks once, preserves unshrinkable errors, and resets on assistant/message', async () => {
  const { sessions, tokenMeter, ctx } = await createTestHarness()
  const session = sessions.prepare('test-overflow', { meta: { cwd: TEST_CWD } })
  makeHardSession(session, tokenMeter)
  const agent = { session }
  const agentCtx = ctx
  const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too large' }
  const terminal = () => Promise.resolve(undefined)
  const payload = { agent, turn: 3, step: 4, failure, signal: new AbortController().signal }
  assert.deepEqual(await agentCtx.waterfall('agent/request-error', payload, terminal), { kind: 'retry' })
  const generation = session.surface.replaceGeneration
  assert.equal(await agentCtx.waterfall('agent/request-error', payload, terminal), undefined)
  assert.equal(session.surface.replaceGeneration, generation)
  session.append('assistant/message', { turn: 3, step: 4, message: { role: 'assistant', content: [{ type: 'text', text: 'progress' }] } }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 3, step: 4 })
  addCompleteTurnWithTool(session, 4, 'overflow_new', 'read', 'new\n'.repeat(50000))
  session.append('request/context', { contextWindow: 1000 })
  session.append('turn/start', { turn: 5 })
  addOpenTurnToolStep(session, 5, 1, 'overflow_latest', 'latest\n'.repeat(100))
  const retry = await agentCtx.waterfall('agent/request-error', { ...payload, turn: 5, step: 1 }, terminal)
  assert.deepEqual(retry, { kind: 'retry' })
  const tiny = sessions.prepare('test-overflow-unshrinkable', { meta: { cwd: TEST_CWD } })
  tiny.append('turn/start', { turn: 1 })
  tiny.append('user/message', { role: 'user', content: [{ type: 'text', text: 'single unshrinkable message' }] }, { surfaceOp: 'append' })
  const tinyCtx = ctx
  assert.equal(await tinyCtx.waterfall('agent/request-error', { agent: { session: tiny }, turn: 1, step: 1, failure, signal: new AbortController().signal }, terminal), undefined)
})

test('non-overflow failures always delegate unchanged', async () => {
  const { sessions, ctx } = await createTestHarness()
  const session = sessions.prepare('test-non-overflow', { meta: { cwd: TEST_CWD } })
  const agentCtx = ctx
  let delegated = 0
  const result = await agentCtx.waterfall('agent/request-error', { agent: { session }, turn: 1, step: 1, failure: { code: 'RATE_LIMIT' }, signal: new AbortController().signal }, () => { delegated++; return Promise.resolve({ kind: 'terminal' }) })
  assert.deepEqual(result, { kind: 'terminal' })
  assert.equal(delegated, 1)
})

test('mergeSummaries cold start anchors at previous closed turn, not new user message', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-cold-anchor', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'cold_anchor_1', 'read', 'one\n'.repeat(300))
  addCompleteTurnWithTool(session, 2, 'cold_anchor_2', 'read', 'two\n'.repeat(300))
  const turnEnd = getAllEventsForTest(session).findLast((ev) => ev.type === 'turn/end')
  const coldNow = (turnEnd.data?.time ?? turnEnd.time) + 300001
  session.append('turn/start', { turn: 3 })
  session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'fresh user message' }] }, { surfaceOp: 'append' })
  const plan = planSpanCompaction(session, tokenMeter, { turns: [1, 2], summary: 'cold closed turns', mergeSummaries: true, now: coldNow }, 1)
  assert.ok(plan.shadowedSeqs.length > 0)
})

function getAllEventsForTest(session) { return session.events }

test('startup native-compaction audit is read-only and reports unsafe user presets', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-preset-audit-'))
  try {
    fs.mkdirSync(path.join(root, 'unsafe'))
    fs.writeFileSync(path.join(root, 'unsafe', 'agent.cordis.yml'), "- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n")
    fs.mkdirSync(path.join(root, 'safe'))
    fs.writeFileSync(path.join(root, 'safe', 'agent.cordis.yml'), "- id: compaction-basic\n  disabled: true\n")
    assert.deepEqual(auditNativeCompactionPresets(root), ['unsafe'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('single tool/result compaction + shadow pricing + reload consistency', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-res-1', { meta: { cwd: TEST_CWD } })

  const bigOutput = Array.from({ length: 140 }, (_, i) => `Line ${i + 1}: important value_${i + 1} ${'X'.repeat(30)}`).join('\n')
  addCompleteTurnWithTool(session, 1, 'call_1', 'read', bigOutput)

  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })

  const beforeTokens = tokenMeter.measure(session).surfaceTokens
  const plan = planResultCompaction(session, tokenMeter, {
    callId: 'call_1',
    summary: 'Read 140 lines of config; key anchor value_42.',
  })
  assert.ok(plan.savings >= 300)
  const committed = commitResultCompaction(session, tokenMeter, plan)
  const afterTokens = tokenMeter.measure(session).surfaceTokens

  assert.equal(beforeTokens - afterTokens, committed.savings)
  assert.ok(session.deriveMessages().some((m) =>
    m.source?.kind === 'tool' &&
    m.content[0].content[0].text.includes('[Compact] Read 140 lines of config; key anchor value_42. [recall: @call:call_1]')
  ))

  const page1 = executeRecall(session, { target: '@call:call_1' })
  assert.equal(page1.returnedLines, 120)
  assert.equal(page1.hasMore, true)
  assert.ok(page1.text.includes('value_1 '))

  const page2 = executeRecall(session, { target: '@call:call_1', line_range: [121, 200] })
  assert.equal(page2.hasMore, false)
  assert.ok(page2.text.includes('value_140 '))
})

test('spans compaction + nested compaction + recall + persistence restore', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-span-1', { meta: { cwd: TEST_CWD } })

  const out1 = Array.from({ length: 80 }, (_, i) => `T1_L${i + 1}: alpha_anchor_${i + 1} ${'A'.repeat(30)}`).join('\n')
  const out2 = Array.from({ length: 80 }, (_, i) => `T2_L${i + 1}: beta_anchor_${i + 1} ${'B'.repeat(30)}`).join('\n')
  const out3 = Array.from({ length: 80 }, (_, i) => `T3_L${i + 1}: gamma_anchor_${i + 1} ${'C'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(session, 1, 'call_t1', 'read', out1)
  addCompleteTurnWithTool(session, 2, 'call_t2', 'grep', out2)
  addCompleteTurnWithTool(session, 3, 'call_t3', 'read', out3)

  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })

  const dirLine = buildLargeBlocksDirectory(session, tokenMeter)
  assert.ok(dirLine.includes('call_t1(read,T1,'))
  assert.ok(dirLine.includes('call_t2(grep,T2,'))
  assert.ok(dirLine.includes('call_t3(read,T3,'))

  const compactTool = registeredTools.get('context_compact')
  const ctrl = new AbortController()
  const fakeAgent = { id: 'agent-1', session }

  const tokensBefore = tokenMeter.measure(session).surfaceTokens
  const stagedOut = await compactTool.execute({
    spans: [{ from: 'turn:1', to: 'turn:1', summary: 'T1 summary: alpha_anchor_10 verified.' }],
    results: [
      { callId: 'call_t1', summary: 'Should be skipped as covered by turn:1 span' },
      { callId: 'call_t3', summary: 'T3 result summary: gamma_anchor_20.' },
    ],
  }, {
    callId: 'call_compact_4',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {},
  })

  assert.ok(stagedOut.text.includes('staged for turn-stopping'))
  assert.ok(stagedOut.text.includes('dropped covered results: call_t1'))
  assert.equal(tokenMeter.measure(session).surfaceTokens, tokensBefore)

  session.append('step/end', { turn: 4, step: 1 })
  await emitTurnStopping(fakeAgent, 4, ctrl.signal)
  await Promise.resolve()
  const tokensAfterTurn4 = tokenMeter.measure(session).surfaceTokens
  assert.ok(tokensAfterTurn4 < tokensBefore)
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 5 })
  session.append('step/start', { turn: 5, step: 1 })
  const c5 = session.append('assistant/chunk', {
    turn: 5,
    step: 1,
    chunk: { type: 'text-delta', index: 0, text: 'Final report ready.' },
  })
  session.append('assistant/message', {
    turn: 5,
    step: 1,
    message: {
      id: 'a-5-1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [
        { type: 'text', text: 'Final report ready.' },
        { type: 'tool-call', id: 'call_compact_5', name: 'context_compact', arguments: '{}' },
      ],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c5.seq] })
  const tc5 = session.append('tool/call', {
    turn: 5,
    step: 1,
    callId: 'call_compact_5',
    name: 'context_compact',
    arguments: '{}',
  })
  let turnConcluded = false
  const nestedOut = await compactTool.execute({
    spans: [{ from: 'turn:1', to: 'turnsBack:2', summary: 'Combined T1-T3 checkpoint.' }],
    conclude_turn: true,
  }, {
    callId: 'call_compact_5',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {
      turnConcluded = true
    },
  })

  assert.equal(turnConcluded, true)
  assert.ok(nestedOut.text.includes('deferred until after turn/end'))
  assert.ok(nestedOut.text.includes('turn concluded'))
  session.append('tool/result', {
    turn: 5,
    step: 1,
    message: {
      id: 'tr-5-1',
      role: 'user',
      source: { kind: 'tool', callId: 'call_compact_5' },
      content: [{
        type: 'tool-result',
        toolCallId: 'call_compact_5',
        isError: false,
        content: [{ type: 'text', text: nestedOut.text }],
      }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc5.seq] })
  session.append('step/end', { turn: 5, step: 1 })
  await emitTurnStopping(fakeAgent, 5, ctrl.signal)
  session.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
  await Promise.resolve()

  const r1 = executeRecall(session, { target: '@call:call_t1', query: 'alpha_anchor_10', context_lines: 0 })
  assert.ok(r1.text.includes('alpha_anchor_10'))

  const r2 = executeRecall(session, { target: '@turn:2', query: 'beta_anchor_55', context_lines: 1 })
  assert.ok(r2.text.includes('beta_anchor_55'))

  const spanTagMatch = /\[recall:\s*(@span:S\d+-\d+(?:\+S\d+-\d+)*(?: turns:[\d,..-]+)?)[\]\s]/.exec(nestedOut.text)
  assert.ok(spanTagMatch)
  const rSpan = executeRecall(session, { target: spanTagMatch[1], query: 'gamma_anchor_70', context_lines: 0 })
  assert.ok(rSpan.text.includes('gamma_anchor_70'))

  const restored = sessions.prepare(session.id, {
    seed: structuredClone(session.events),
    meta: structuredClone(session.header),
    seedSource: 'persistence',
  })
  assert.deepEqual(restored.surface.nodes, session.surface.nodes)
  assert.equal(tokenMeter.measure(restored).surfaceTokens, tokenMeter.measure(session).surfaceTokens)
  assert.deepEqual(restored.deriveMessages(), session.deriveMessages())
})

test('conclude_turn guard: with text -> concludes; without text -> commits without concluding; with other tools in same step -> commits without concluding', async () => {
  const { sessions, tokenMeter, registeredTools } = await createTestHarness()
  const session = sessions.prepare('test-conclude-guard', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')
  const ctrl = new AbortController()
  const fakeAgent = { id: 'agent-guard', session }

  const out1 = Array.from({ length: 90 }, (_, i) => `G1_L${i + 1}: anchor_one_${i + 1} ${'X'.repeat(30)}`).join('\n')
  const out2 = Array.from({ length: 90 }, (_, i) => `G2_L${i + 1}: anchor_two_${i + 1} ${'Y'.repeat(30)}`).join('\n')
  const out3 = Array.from({ length: 90 }, (_, i) => `G3_L${i + 1}: anchor_three_${i + 1} ${'Z'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(session, 1, 'call_g1', 'read', out1)
  addCompleteTurnWithTool(session, 2, 'call_g2', 'read', out2)
  addCompleteTurnWithTool(session, 3, 'call_g3', 'read', out3)

  // Turn 4, Step 1: NO text block -> commit immediately and conclude with a synthetic receipt (v5 C2)
  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })
  const c4_1 = session.append('assistant/chunk', {
    turn: 4,
    step: 1,
    chunk: { type: 'reasoning-delta', index: 0, text: 'Thinking only, no user-visible reply text yet.' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 1,
    message: {
      id: 'a-4-1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [
        { type: 'reasoning', text: 'Thinking only, no user-visible reply text yet.' },
        { type: 'tool-call', id: 'call_compact_no_text', name: 'context_compact', arguments: '{}' },
      ],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4_1.seq] })
  const tc4_1 = session.append('tool/call', {
    turn: 4,
    step: 1,
    callId: 'call_compact_no_text',
    name: 'context_compact',
    arguments: '{}',
  })

  const tokensBeforeNoText = tokenMeter.measure(session).surfaceTokens
  let concludedNoText = false
  const resNoText = await compactTool.execute({
    results: [{ callId: 'call_g1', summary: 'Compacted G1 result.' }],
    conclude_turn: true,
  }, {
    callId: 'call_compact_no_text',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {
      concludedNoText = true
    },
  })

  assert.equal(concludedNoText, true, 'empty assistant text concludes with a synthetic receipt')
  assert.equal(tokenMeter.measure(session).surfaceTokens, tokensBeforeNoText, 'must not checkpoint before tool/result and turn/end')
  assert.ok(resNoText.text.includes('deferred until after turn/end'))
  assert.match(resNoText.text, /turn concluded/i)

  session.append('tool/result', {
    turn: 4,
    step: 1,
    message: {
      id: 'tr-4-1',
      role: 'user',
      source: { kind: 'tool', callId: 'call_compact_no_text' },
      content: [{ type: 'tool-result', toolCallId: 'call_compact_no_text', isError: false, content: [{ type: 'text', text: resNoText.text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_1.seq] })
  session.append('step/end', { turn: 4, step: 1 })

  // Turn 4, Step 2: Has text block, BUT same step also has another tool call -> must commit immediately, NOT conclude turn
  session.append('step/start', { turn: 4, step: 2 })
  const c4_2 = session.append('assistant/chunk', {
    turn: 4,
    step: 2,
    chunk: { type: 'text-delta', index: 0, text: 'Partial reply while calling two tools.' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 2,
    message: {
      id: 'a-4-2',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [
        { type: 'text', text: 'Partial reply while calling two tools.' },
        { type: 'tool-call', id: 'call_other_tool', name: 'todo_write', arguments: '{}' },
        { type: 'tool-call', id: 'call_compact_multi_tool', name: 'context_compact', arguments: '{}' },
      ],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4_2.seq] })
  const tc4_2a = session.append('tool/call', {
    turn: 4,
    step: 2,
    callId: 'call_other_tool',
    name: 'todo_write',
    arguments: '{}',
  })
  session.append('tool/result', {
    turn: 4,
    step: 2,
    message: {
      id: 'tr-4-2a',
      role: 'user',
      source: { kind: 'tool', callId: 'call_other_tool' },
      content: [{ type: 'tool-result', toolCallId: 'call_other_tool', isError: false, content: [{ type: 'text', text: 'ok' }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_2a.seq] })
  const tc4_2b = session.append('tool/call', {
    turn: 4,
    step: 2,
    callId: 'call_compact_multi_tool',
    name: 'context_compact',
    arguments: '{}',
  })

  const tokensBeforeMultiTool = tokenMeter.measure(session).surfaceTokens
  let concludedMultiTool = false
  const resMultiTool = await compactTool.execute({
    results: [{ callId: 'call_g2', summary: 'Compacted G2 result.' }],
    conclude_turn: true,
  }, {
    callId: 'call_compact_multi_tool',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {
      concludedMultiTool = true
    },
  })

  assert.equal(concludedMultiTool, false, 'should NOT conclude turn when same step has other tool calls')
  assert.equal(tokenMeter.measure(session).surfaceTokens, tokensBeforeMultiTool, 'multi-tool conclude must also defer checkpoint')
  assert.ok(resMultiTool.text.includes('deferred until after turn/end'))
  assert.ok(resMultiTool.text.includes('未结束本轮，请继续写最终回复'))
  assert.ok(resMultiTool.text.includes('同一步存在其他工具调用'))

  session.append('tool/result', {
    turn: 4,
    step: 2,
    message: {
      id: 'tr-4-2b',
      role: 'user',
      source: { kind: 'tool', callId: 'call_compact_multi_tool' },
      content: [{ type: 'tool-result', toolCallId: 'call_compact_multi_tool', isError: false, content: [{ type: 'text', text: resMultiTool.text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_2b.seq] })
  session.append('step/end', { turn: 4, step: 2 })

  // Turn 4, Step 3: Stage a compaction first, then in Step 4 call { conclude_turn: true } alone without text -> flushes staged, does NOT conclude
  session.append('step/start', { turn: 4, step: 3 })
  const c4_3 = session.append('assistant/chunk', {
    turn: 4,
    step: 3,
    chunk: { type: 'tool-call-delta', index: 0, id: 'call_stage_g3', name: 'context_compact', argumentsDelta: '{}' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 3,
    message: {
      id: 'a-4-3',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'tool-call', id: 'call_stage_g3', name: 'context_compact', arguments: '{}' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4_3.seq] })
  const tc4_3 = session.append('tool/call', {
    turn: 4,
    step: 3,
    callId: 'call_stage_g3',
    name: 'context_compact',
    arguments: '{}',
  })
  const resStageG3 = await compactTool.execute({
    results: [{ callId: 'call_g3', summary: 'Compacted G3 result.' }],
  }, {
    callId: 'call_stage_g3',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {},
  })
  assert.ok(resStageG3.text.includes('staged for turn-stopping'))
  session.append('tool/result', {
    turn: 4,
    step: 3,
    message: {
      id: 'tr-4-3',
      role: 'user',
      source: { kind: 'tool', callId: 'call_stage_g3' },
      content: [{ type: 'tool-result', toolCallId: 'call_stage_g3', isError: false, content: [{ type: 'text', text: resStageG3.text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_3.seq] })
  session.append('step/end', { turn: 4, step: 3 })

  // Step 4: Bare { conclude_turn: true } without text -> flushes G3 and concludes with a receipt
  session.append('step/start', { turn: 4, step: 4 })
  const c4_4 = session.append('assistant/chunk', {
    turn: 4,
    step: 4,
    chunk: { type: 'tool-call-delta', index: 0, id: 'call_bare_conclude_no_text', name: 'context_compact', argumentsDelta: '{}' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 4,
    message: {
      id: 'a-4-4',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'tool-call', id: 'call_bare_conclude_no_text', name: 'context_compact', arguments: '{}' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4_4.seq] })
  const tc4_4 = session.append('tool/call', {
    turn: 4,
    step: 4,
    callId: 'call_bare_conclude_no_text',
    name: 'context_compact',
    arguments: '{}',
  })
  const tokensBeforeBareFlush = tokenMeter.measure(session).surfaceTokens
  let concludedBareNoText = false
  const resBareNoText = await compactTool.execute({
    conclude_turn: true,
    results: [{ callId: 'call_g3', summary: 'Compacted G3 result at safe turn boundary.' }],
  }, {
    callId: 'call_bare_conclude_no_text',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {
      concludedBareNoText = true
    },
  })
  assert.equal(concludedBareNoText, true)
  assert.equal(tokenMeter.measure(session).surfaceTokens, tokensBeforeBareFlush, 'must defer checkpoint until after turn/end')
  assert.match(resBareNoText.text, /turn concluded/i)
  session.append('tool/result', {
    turn: 4,
    step: 4,
    message: {
      id: 'tr-4-4',
      role: 'user',
      source: { kind: 'tool', callId: 'call_bare_conclude_no_text' },
      content: [{ type: 'tool-result', toolCallId: 'call_bare_conclude_no_text', isError: false, content: [{ type: 'text', text: resBareNoText.text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_4.seq] })
  session.append('step/end', { turn: 4, step: 4 })

  // Step 5: Assistant writes final reply text + calls context_compact { conclude_turn: true } alone -> concludes turn!
  session.append('step/start', { turn: 4, step: 5 })
  const c4_5 = session.append('assistant/chunk', {
    turn: 4,
    step: 5,
    chunk: { type: 'text-delta', index: 0, text: 'Here is the complete final response.' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 5,
    message: {
      id: 'a-4-5',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [
        { type: 'text', text: 'Here is the complete final response.' },
        { type: 'tool-call', id: 'call_conclude_with_text', name: 'context_compact', arguments: '{}' },
      ],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4_5.seq] })
  const tc4_5 = session.append('tool/call', {
    turn: 4,
    step: 5,
    callId: 'call_conclude_with_text',
    name: 'context_compact',
    arguments: '{}',
  })
  let concludedWithText = false
  const resWithText = await compactTool.execute({
    conclude_turn: true,
  }, {
    callId: 'call_conclude_with_text',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {
      concludedWithText = true
    },
  })
  assert.equal(concludedWithText, true, 'should conclude turn when assistant message has non-empty text and no other tool calls')
  assert.ok(resWithText.text.includes('Turn concluded'))
  session.append('tool/result', {
    turn: 4,
    step: 5,
    message: {
      id: 'tr-4-5',
      role: 'user',
      source: { kind: 'tool', callId: 'call_conclude_with_text' },
      content: [{ type: 'tool-result', toolCallId: 'call_conclude_with_text', isError: false, content: [{ type: 'text', text: resWithText.text }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc4_5.seq] })
  session.append('step/end', { turn: 4, step: 5 })
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
})

test('positive multi-turn span compaction of earlier turns + current-turn completed result compaction + turn-stopping auto-commit', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-pos-span-and-cur-res', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')
  const ctrl = new AbortController()
  const fakeAgent = { id: 'agent-pos', session }

  const out1 = Array.from({ length: 90 }, (_, i) => `P1_L${i + 1}: past_one_${i + 1} ${'A'.repeat(30)}`).join('\n')
  const out2 = Array.from({ length: 90 }, (_, i) => `P2_L${i + 1}: past_two_${i + 1} ${'B'.repeat(30)}`).join('\n')
  const out3 = Array.from({ length: 90 }, (_, i) => `P3_L${i + 1}: cur_turn_done_${i + 1} ${'C'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(session, 1, 'call_p1', 'read', out1)
  addCompleteTurnWithTool(session, 2, 'call_p2', 'grep', out2)

  // Turn 3 is currently open; Step 1 has a completed tool result `call_p3_done` in the current open turn
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  const c3_1 = session.append('assistant/chunk', {
    turn: 3,
    step: 1,
    chunk: { type: 'tool-call-delta', index: 0, id: 'call_p3_done', name: 'read', argumentsDelta: '{}' },
  })
  session.append('assistant/message', {
    turn: 3,
    step: 1,
    message: {
      id: 'a-3-1',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [{ type: 'tool-call', id: 'call_p3_done', name: 'read', arguments: '{}' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c3_1.seq] })
  const tc3_1 = session.append('tool/call', { turn: 3, step: 1, callId: 'call_p3_done', name: 'read', arguments: '{}' })
  session.append('tool/result', {
    turn: 3,
    step: 1,
    message: {
      id: 'tr-3-1',
      role: 'user',
      source: { kind: 'tool', callId: 'call_p3_done' },
      content: [{ type: 'tool-result', toolCallId: 'call_p3_done', isError: false, content: [{ type: 'text', text: out3 }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [tc3_1.seq] })
  session.append('step/end', { turn: 3, step: 1 })

  // Step 2 in Turn 3: stage positive multi-turn span (turn:1..turn:2) AND current-turn completed result (call_p3_done)
  session.append('step/start', { turn: 3, step: 2 })
  // Span ending at the open turn clamps back to the latest closed turn.
  const clampedOpenTurn = planSpanCompaction(session, tokenMeter, {
    from: 'turn:2', to: 'turn:3', summary: 'Open turn clamps back to closed turn 2.',
  })
  assert.equal(clampedOpenTurn.resolvedTo, 'turn:2')

  const tokensBeforeStage = tokenMeter.measure(session).surfaceTokens
  const stagedRes = await compactTool.execute({
    spans: [{ from: 'turn:1', to: 'turn:2', summary: 'Turns 1-2 summary: past_one_15 and past_two_30.' }],
    results: [{ callId: 'call_p3_done', summary: 'Current turn 3 completed read: cur_turn_done_45.' }],
  }, {
    callId: 'call_stage_t3',
    agent: fakeAgent,
    signal: ctrl.signal,
  })

  assert.ok(stagedRes.text.includes('Compact staged for turn-stopping: 1 span(s), 1 result(s)'))
  assert.equal(tokenMeter.measure(session).surfaceTokens, tokensBeforeStage, 'staged items remain uncompacted during the turn')

  session.append('step/end', { turn: 3, step: 2 })
  await emitTurnStopping(fakeAgent, 3, ctrl.signal)
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  await Promise.resolve()
  const tokensAfterAutoCommit = tokenMeter.measure(session).surfaceTokens
  assert.ok(tokensAfterAutoCommit < tokensBeforeStage, 'post-turn/end microtask committed both past span and current-turn result')

  assert.equal(getStagedQueueSnapshot(session).spans.length, 0)
  assert.equal(getStagedQueueSnapshot(session).results.length, 0)

  const msgs = session.deriveMessages()
  assert.ok(msgs.some((m) => m.source?.plugin === 'compact' && m.content.some((b) => b.text?.includes('Turns 1-2 summary: past_one_15 and past_two_30.'))))
  assert.ok(msgs.some((m) => m.source?.kind === 'tool' && m.content[0].content[0].text.includes('Current turn 3 completed read: cur_turn_done_45.')))

  const recallP2 = executeRecall(session, { target: '@turn:2', query: 'past_two_30', context_lines: 0 })
  assert.ok(recallP2.text.includes('past_two_30'))
  const recallP3 = executeRecall(session, { target: '@call:call_p3_done', query: 'cur_turn_done_45', context_lines: 0 })
  assert.ok(recallP3.text.includes('cur_turn_done_45'))
})

test('abort retention across turns + next-turn turn-stopping commit + per-session queue isolation', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const sessionA = sessions.prepare('test-abort-session-a', { meta: { cwd: TEST_CWD } })
  const sessionB = sessions.prepare('test-abort-session-b', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')

  const outA1 = Array.from({ length: 85 }, (_, i) => `A1_L${i + 1}: alpha_${i + 1} ${'A'.repeat(30)}`).join('\n')
  const outA2 = Array.from({ length: 85 }, (_, i) => `A2_L${i + 1}: beta_${i + 1} ${'B'.repeat(30)}`).join('\n')
  const outB1 = Array.from({ length: 85 }, (_, i) => `B1_L${i + 1}: other_sess_${i + 1} ${'Z'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(sessionA, 1, 'call_a1', 'read', outA1)
  addCompleteTurnWithTool(sessionA, 2, 'call_a2', 'read', outA2)
  addCompleteTurnWithTool(sessionB, 1, 'call_b1', 'read', outB1)

  // Open Turn 3 on sessionA, and Turn 2 on sessionB
  sessionA.append('turn/start', { turn: 3 })
  sessionA.append('step/start', { turn: 3, step: 1 })
  sessionB.append('turn/start', { turn: 2 })
  sessionB.append('step/start', { turn: 2, step: 1 })

  const ctrlA3 = new AbortController()
  const ctrlB2 = new AbortController()
  const agentA = { id: 'agent-a', session: sessionA }
  const agentB = { id: 'agent-b', session: sessionB }

  // Stage relative span `turnsBack:2..turnsBack:2` (targeting Turn 1) + result `call_a2` on sessionA
  await compactTool.execute({
    spans: [{ from: 'turnsBack:2', to: 'turnsBack:2', summary: 'SessionA Turn 1 summary: alpha_12.' }],
    results: [{ callId: 'call_a2', summary: 'SessionA Turn 2 result: beta_34.' }],
  }, { callId: 'call_stage_a3', agent: agentA, signal: ctrlA3.signal })

  // Stage result `call_b1` on sessionB
  await compactTool.execute({
    results: [{ callId: 'call_b1', summary: 'SessionB Turn 1 result: other_sess_56.' }],
  }, { callId: 'call_stage_b2', agent: agentB, signal: ctrlB2.signal })

  // Verify queues are isolated per session
  const snapA = getStagedQueueSnapshot(sessionA)
  const snapB = getStagedQueueSnapshot(sessionB)
  assert.equal(snapA.spans.length, 1)
  assert.equal(snapA.spans[0].resolvedFrom, 'turn:1')
  assert.equal(snapA.spans[0].resolvedTo, 'turn:1')
  assert.equal(snapA.results.length, 1)
  assert.equal(snapB.spans.length, 0)
  assert.equal(snapB.results.length, 1)

  const tokensABeforeAbort = tokenMeter.measure(sessionA).surfaceTokens
  const tokensBBeforeCommit = tokenMeter.measure(sessionB).surfaceTokens

  // Abort sessionA Turn 3!
  ctrlA3.abort(new Error('user interrupted turn 3'))
  sessionA.append('step/end', { turn: 3, step: 1 })
  await emitTurnStopping(agentA, 3, ctrlA3.signal)
  sessionA.append('turn/end', { turn: 3, reason: { kind: 'aborted', reason: 'user interrupted turn 3' } })

  // The observer itself performs zero appends. The microtask commits safely
  // after turn/end and leaves retries untouched; before it runs queue survives.
  assert.equal(tokenMeter.measure(sessionA).surfaceTokens, tokensABeforeAbort, 'turn/end observer must not synchronously reenter append')
  assert.equal(getStagedQueueSnapshot(sessionA).spans.length, 1, 'queue survives inside the event observer')
  await Promise.resolve()
  const snapAAfterAbort = getStagedQueueSnapshot(sessionA)
  assert.equal(snapAAfterAbort.spans.length, 0, `aborted boundary microtask commits staged span: ${JSON.stringify(getGlobalRuntimeState().bySession.get(sessionA)?.lastBoundaryOutcome)}`)
  assert.equal(snapAAfterAbort.results.length, 0, 'aborted boundary microtask commits staged result')
  assert.equal(snapAAfterAbort.dropped.length, 0, 'aborted flush does not consume retries/drop items')
  assert.ok(tokenMeter.measure(sessionA).surfaceTokens < tokensABeforeAbort, 'microtask flush is observable after one microtask checkpoint')

  // Complete sessionB Turn 2 normally -> only sessionB flushes
  sessionB.append('step/end', { turn: 2, step: 1 })
  await emitTurnStopping(agentB, 2, ctrlB2.signal)
  sessionB.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
  assert.ok(tokenMeter.measure(sessionB).surfaceTokens < tokensBBeforeCommit, 'sessionB flushed independently')
  assert.equal(getStagedQueueSnapshot(sessionB).results.length, 0)
  assert.equal(getStagedQueueSnapshot(sessionA).spans.length, 0, 'sessionA queue was already flushed by its own microtask; sessionB must not duplicate it')

  // Now run Turn 4 on sessionA and finish normally -> staged items from aborted Turn 3 commit at Turn 4 turn-stopping!
  const ctrlA4 = new AbortController()
  sessionA.append('turn/start', { turn: 4 })
  sessionA.append('step/start', { turn: 4, step: 1 })
  sessionA.append('step/end', { turn: 4, step: 1 })
  await emitTurnStopping(agentA, 4, ctrlA4.signal)
  sessionA.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

  assert.ok(tokenMeter.measure(sessionA).surfaceTokens < tokensABeforeAbort, 'retained items committed on next turn-stopping')
  assert.equal(getStagedQueueSnapshot(sessionA).spans.length, 0)
  assert.equal(getStagedQueueSnapshot(sessionA).results.length, 0)

  // Verify `turnsBack:2` staged in Turn 3 still compacted Turn 1 (not Turn 2!) when committed in Turn 4
  const msgsA = sessionA.deriveMessages()
  assert.ok(msgsA.some((m) => m.source?.plugin === 'compact' && m.content.some((b) => b.text?.includes('SessionA Turn 1 summary: alpha_12.'))))
  assert.ok(msgsA.some((m) => m.source?.kind === 'tool' && m.content[0].content[0].text.includes('SessionA Turn 2 result: beta_34.')))
})

test('HMR re-import preserves staged queue and restart recovers uncommitted context_compact call from log', async () => {
  const { sessions, registeredTools } = await createTestHarness()
  const session = sessions.prepare('test-hmr-recovery', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'hmr_result', 'read', `HMR ${'x'.repeat(2500)}`)
  session.append('turn/start', { turn: 2 })
  const agent = { session }
  await registeredTools.get('context_compact').execute({ results: [{ callId: 'hmr_result', summary: 'preserved across reload' }] }, { callId: 'hmr_stage', agent, signal: new AbortController().signal })
  const before = getStagedQueueSnapshot(session)
  assert.equal(before.results.length, 1)
  const reloaded = await import(`../lib/index.js?hmr=${Date.now()}`)
  assert.equal(reloaded.getStagedQueueSnapshot(session).results[0].summary, 'preserved across reload')
  getGlobalRuntimeState().bySession.delete(session) // simulate process memory loss
  const recovered = reloaded.getStagedQueueSnapshot(session)
  assert.equal(recovered.results.length, 0, 'only logged tool/call records can recover after process loss')
  session.append('tool/call', { turn: 2, step: 1, callId: 'hmr_stage', name: 'context_compact', arguments: JSON.stringify({ results: [{ callId: 'hmr_result', summary: 'preserved across reload' }] }) })
  getGlobalRuntimeState().bySession.delete(session)
  const directRecovery = reloaded.recoverStagedFromLog(session)
  assert.equal(directRecovery?.results?.size, 1)
  assert.equal(reloaded.getStagedQueueSnapshot(session).results[0]?.summary, 'preserved across reload')
})

test('flush failure retry retention (max 2 retries, drop & record after exceeding) + re-plan + silent skip when already compacted', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-retry-and-skip', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')
  const fakeAgent = { id: 'agent-retry', session }

  const out1 = Array.from({ length: 85 }, (_, i) => `R1_L${i + 1}: r_one_${i + 1} ${'A'.repeat(30)}`).join('\n')
  const out2 = Array.from({ length: 85 }, (_, i) => `R2_L${i + 1}: r_two_${i + 1} ${'B'.repeat(30)}`).join('\n')
  const out3 = Array.from({ length: 85 }, (_, i) => `R3_L${i + 1}: r_three_${i + 1} ${'C'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(session, 1, 'call_r1', 'read', out1)
  addCompleteTurnWithTool(session, 2, 'call_r2', 'read', out2)
  addCompleteTurnWithTool(session, 3, 'call_r3', 'read', out3)

  // Turn 4: stage span `turn:1..turn:1` and result `call_r2`
  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })
  await compactTool.execute({
    spans: [{ from: 'turn:1', to: 'turn:1', summary: 'Retryable T1 span summary.' }],
    results: [{ callId: 'call_r2', summary: 'Retryable R2 result summary.' }],
  }, { callId: 'call_stage_t4', agent: fakeAgent, signal: new AbortController().signal })
  session.append('step/end', { turn: 4, step: 1 })

  // Inject transient failure during Turn 4 turn-stopping flush
  const origAppend = session.append.bind(session)
  let failCompactionWrites = true
  session.append = function (type, data, opts) {
    if (failCompactionWrites && (type === 'compaction/start' || type === 'compaction/prune')) {
      throw new Error('simulated transient storage lock')
    }
    return origAppend(type, data, opts)
  }

  await emitTurnStopping(fakeAgent, 4, new AbortController().signal)
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })

  // Both items failed once -> must remain in queue with retries === 1
  const snapAfterT4 = getStagedQueueSnapshot(session)
  assert.equal(snapAfterT4.spans.length, 1)
  assert.equal(snapAfterT4.spans[0].retries, 1)
  assert.equal(snapAfterT4.results.length, 1)
  assert.equal(snapAfterT4.results[0].retries, 1)
  assert.equal(snapAfterT4.dropped.length, 0)

  // Turn 5: clear transient failure, AND manually compact `call_r2` before Turn 5 turn-stopping
  // so `call_r2` is already compacted when Retry #1 runs (must be silently skipped!), while `turn:1..turn:1` re-plans and commits!
  failCompactionWrites = false
  session.append('turn/start', { turn: 5 })
  session.append('step/start', { turn: 5, step: 1 })
  const manualPlanR2 = planResultCompaction(session, tokenMeter, {
    callId: 'call_r2',
    summary: 'Manually compacted R2 ahead of retry.',
  })
  commitResultCompaction(session, tokenMeter, manualPlanR2)
  assert.equal(isResultAlreadyCompacted(session, 'call_r2').compacted, true)
  session.append('step/end', { turn: 5, step: 1 })

  const tokensBeforeT5Stop = tokenMeter.measure(session).surfaceTokens
  await emitTurnStopping(fakeAgent, 5, new AbortController().signal)
  session.append('turn/end', { turn: 5, reason: { kind: 'completed' } })

  // `turn:1..turn:1` committed on Retry #1, `call_r2` was silently skipped because already compacted, queue is now empty!
  assert.ok(tokenMeter.measure(session).surfaceTokens < tokensBeforeT5Stop, 'span committed on Retry #1')
  const snapAfterT5 = getStagedQueueSnapshot(session)
  assert.equal(snapAfterT5.spans.length, 0)
  assert.equal(snapAfterT5.results.length, 0)
  assert.equal(snapAfterT5.dropped.length, 0)
  assert.equal(isSpanAlreadyCompacted(session, { from: 'turn:1', to: 'turn:1' }), true)

  // Now test exceeding maxRetries (2): stage `call_r3` in Turn 6 and fail persistently across Turn 6 (initial), Turn 7 (retry 1), Turn 8 (retry 2 -> drop!)
  session.append('turn/start', { turn: 6 })
  session.append('step/start', { turn: 6, step: 1 })
  await compactTool.execute({
    results: [{ callId: 'call_r3', summary: 'Persistent fail R3.' }],
  }, { callId: 'call_stage_t6', agent: fakeAgent, signal: new AbortController().signal })
  session.append('step/end', { turn: 6, step: 1 })

  failCompactionWrites = true

  // Attempt 1 (Turn 6 end, initial flush): fails -> retries becomes 1
  await emitTurnStopping(fakeAgent, 6, new AbortController().signal)
  session.append('turn/end', { turn: 6, reason: { kind: 'completed' } })
  assert.equal(getStagedQueueSnapshot(session).results.length, 1)
  assert.equal(getStagedQueueSnapshot(session).results[0].retries, 1)
  assert.equal(getStagedQueueSnapshot(session).dropped.length, 0)

  // Attempt 2 (Turn 7 end, retry #1): fails -> retries becomes 2
  session.append('turn/start', { turn: 7 })
  session.append('step/start', { turn: 7, step: 1 })
  session.append('step/end', { turn: 7, step: 1 })
  await emitTurnStopping(fakeAgent, 7, new AbortController().signal)
  session.append('turn/end', { turn: 7, reason: { kind: 'completed' } })
  assert.equal(getStagedQueueSnapshot(session).results.length, 1)
  assert.equal(getStagedQueueSnapshot(session).results[0].retries, 2)
  assert.equal(getStagedQueueSnapshot(session).dropped.length, 0)

  // Attempt 3 (Turn 8 end, retry #2): fails -> exceeds maxRetries (2), dropped and recorded!
  session.append('turn/start', { turn: 8 })
  session.append('step/start', { turn: 8, step: 1 })
  session.append('step/end', { turn: 8, step: 1 })
  await emitTurnStopping(fakeAgent, 8, new AbortController().signal)
  session.append('turn/end', { turn: 8, reason: { kind: 'completed' } })

  const snapAfterDrop = getStagedQueueSnapshot(session)
  assert.equal(snapAfterDrop.results.length, 0, 'dropped item must be removed from active queue after 2 retries')
  assert.equal(snapAfterDrop.dropped.length, 1, 'dropped item must be recorded')
  assert.equal(snapAfterDrop.dropped[0].target, 'call_r3')
  assert.equal(snapAfterDrop.dropped[0].retries, 2)
  assert.ok(snapAfterDrop.dropped[0].error.includes('simulated transient storage lock'))

  session.append = origAppend
})

test('same-turn duplicate span deduplication in staging + overlapping/contained spans skipped with explanation at commit', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-span-dedup-overlap', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')
  const ctrl = new AbortController()
  const fakeAgent = { id: 'agent-dedup', session }

  const out1 = Array.from({ length: 85 }, (_, i) => `D1_L${i + 1}: d_one_${i + 1} ${'A'.repeat(30)}`).join('\n')
  const out2 = Array.from({ length: 85 }, (_, i) => `D2_L${i + 1}: d_two_${i + 1} ${'B'.repeat(30)}`).join('\n')
  const out3 = Array.from({ length: 85 }, (_, i) => `D3_L${i + 1}: d_three_${i + 1} ${'C'.repeat(30)}`).join('\n')

  addCompleteTurnWithTool(session, 1, 'call_d1', 'read', out1)
  addCompleteTurnWithTool(session, 2, 'call_d2', 'read', out2)
  addCompleteTurnWithTool(session, 3, 'call_d3', 'read', out3)

  session.append('turn/start', { turn: 4 })
  session.append('step/start', { turn: 4, step: 1 })

  // 1. Same call duplicate spans (`turn:1..turn:2` twice) -> deduplicated at staging
  const stage1 = await compactTool.execute({
    spans: [
      { from: 'turn:1', to: 'turn:2', summary: 'Summary v1' },
      { from: 'turn:1', to: 'turn:2', summary: 'Summary v2' },
    ],
  }, { callId: 'call_dedup_1', agent: fakeAgent, signal: ctrl.signal })

  assert.ok(stage1.text.includes('deduplicated spans: [turn:1..turn:2]'))
  let snap = getStagedQueueSnapshot(session)
  assert.equal(snap.spans.length, 1, 'identical spans in single call must be deduplicated')
  assert.equal(snap.spans[0].summary, 'Summary v2')

  // 2. Second call in same turn with equivalent span via `turnsBack:3..turnsBack:2` -> deduplicated in-place in queue
  const stage2 = await compactTool.execute({
    spans: [
      { from: 'turnsBack:3', to: 'turnsBack:2', summary: 'Summary v3 canonical' },
    ],
  }, { callId: 'call_dedup_2', agent: fakeAgent, signal: ctrl.signal })

  assert.ok(stage2.text.includes('deduplicated spans'))
  snap = getStagedQueueSnapshot(session)
  assert.equal(snap.spans.length, 1, 'equivalent span in second call must update existing staged span')
  assert.equal(snap.spans[0].summary, 'Summary v3 canonical')

  // 3. Stage an overlapping span (`turn:2..turn:3`) and a contained span (`turn:1..turn:1`) in the same turn
  const stage3 = await compactTool.execute({
    spans: [
      { from: 'turn:2', to: 'turn:3', summary: 'Overlapping T2-T3 summary' },
      { from: 'turn:1', to: 'turn:1', summary: 'Contained T1 summary' },
    ],
  }, { callId: 'call_overlap_3', agent: fakeAgent, signal: ctrl.signal })

  assert.ok(stage3.text.includes('overlapping spans will be skipped at commit'))
  snap = getStagedQueueSnapshot(session)
  assert.equal(snap.spans.length, 3)

  // 4. Commit via bare { conclude_turn: true } (immediate flush) -> must NOT throw; commits T1-T2 and skips overlapping/contained with explanation!
  const c4 = session.append('assistant/chunk', {
    turn: 4,
    step: 1,
    chunk: { type: 'text-delta', index: 0, text: 'Done testing overlap.' },
  })
  session.append('assistant/message', {
    turn: 4,
    step: 1,
    message: {
      id: 'a-4-dedup',
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
      content: [
        { type: 'text', text: 'Done testing overlap.' },
        { type: 'tool-call', id: 'call_flush_overlap', name: 'context_compact', arguments: '{}' },
      ],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [c4.seq] })
  session.append('tool/call', {
    turn: 4,
    step: 1,
    callId: 'call_flush_overlap',
    name: 'context_compact',
    arguments: '{}',
  })

  const flushRes = await compactTool.execute({
    conclude_turn: true,
  }, {
    callId: 'call_flush_overlap',
    agent: fakeAgent,
    signal: ctrl.signal,
    concludeTurn() {},
  })

  assert.ok(flushRes.text.includes('deferred until after turn/end'))
  assert.ok(flushRes.text.includes('skipped overlapping spans:'))
  assert.ok(flushRes.text.includes('[turn:2..turn:3: overlaps with [turnsBack:3..turnsBack:2]]'))
  assert.ok(flushRes.text.includes('[turn:1..turn:1: contained in [turnsBack:3..turnsBack:2]]'))
  assert.ok(!flushRes.text.includes('[errors:'), 'overlapping spans must be skipped cleanly without errors')

  snap = getStagedQueueSnapshot(session)
  assert.equal(snap.spans.length, 0)
  session.append('step/end', { turn: 4, step: 1 })
  await emitTurnStopping(fakeAgent, 4, ctrl.signal)
  session.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
  await Promise.resolve()
  assert.equal(getStagedQueueSnapshot(session).spans.length, 0)
})

test('soft watermark auto-hint: (1) silent below watermark; (2) triggers at >=20 closed turns or >=60k compactable tokens with exact turn:A..turn:B and Top 3 callId, latches identical string per compaction cycle without floating-point k numbers; (3) disappears after compaction', async () => {
  const { sessions, tokenMeter, registeredTools, promptContexts, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-soft-watermark-turns', { meta: { cwd: TEST_CWD } })
  const compactTool = registeredTools.get('context_compact')
  const directoryCtx = promptContexts.get('context-compact:directory')
  const ctrl = new AbortController()
  const fakeAgent = { id: 'agent-watermark-1', session }

  // (1) Add 10 closed turns (< 20 turns, < 60k compactable tokens) -> NO watermark hint
  for (let t = 1; t <= 10; t++) {
    const lines = t === 2 ? 95 : t === 5 ? 80 : t === 8 ? 65 : 20
    const out = Array.from({ length: lines }, (_, i) => `T${t}_L${i + 1}: payload_${t}_${i + 1} ${'X'.repeat(32)}`).join('\n')
    const toolName = t === 5 ? 'grep' : 'read'
    addCompleteTurnWithTool(session, t, `call_wm_${t}`, toolName, out)
  }

  const eventsBeforeCheck1 = session.events.length
  const wmBelow = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmBelow.triggered, false, 'should not trigger when turns < 20 and compactableTokens < 60k')
  assert.equal(wmBelow.hint, '')
  assert.equal(buildSoftWatermarkHint(session, tokenMeter), '')
  assert.equal(directoryCtx.text({ agent: fakeAgent }), '', 'below watermark must not emit a changing runtime-context directory')
  assert.equal(session.events.length, eventsBeforeCheck1, 'must not pollute session.events')

  // (2a) Continue to 24 closed turns -> triggers turn-based soft watermark (>= 20 turns), keeps recent 5 (20..24), suggests turn:1..turn:19 + Top 3 callIds
  for (let t = 11; t <= 24; t++) {
    const out = Array.from({ length: 18 }, (_, i) => `T${t}_L${i + 1}: small_${t}_${i + 1} ${'Y'.repeat(24)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_wm_${t}`, 'read', out)
  }

  session.append('turn/start', { turn: 25 })
  session.append('step/start', { turn: 25, step: 1 })
  const eventsSnapshotBeforeReq = session.events.length
  const surfaceSnapshotBeforeReq = [...session.surface.nodes]

  const wmTriggered = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmTriggered.triggered, true)
  assert.equal(wmTriggered.uncompactedClosedTurns, 24)
  assert.equal(wmTriggered.compactableTurns, 19)
  assert.deepEqual(wmTriggered.suggestedSpan && { from: wmTriggered.suggestedSpan.from, to: wmTriggered.suggestedSpan.to }, {
    from: 'turn:1',
    to: 'turn:19',
  })
  assert.equal(wmTriggered.topCandidates.length, 3)
  assert.deepEqual(
    wmTriggered.topCandidates.map((c) => `${c.callId}:${c.toolName}`),
    ['call_wm_2:read', 'call_wm_5:grep', 'call_wm_8:read']
  )
  assert.ok(wmTriggered.hint.includes('[context-compact 水位提醒: 待压缩池已达软水位（共 24 轮未压缩）'))
  assert.ok(!/~\d+\.\d+k/.test(wmTriggered.hint), 'hint must not contain real-time changing floating-point k numbers')
  assert.ok(wmTriggered.hint.includes('建议已完成区间: from:"auto", to:"auto"'))
  assert.ok(wmTriggered.hint.includes('call_wm_2(read,'))
  assert.ok(wmTriggered.hint.includes('call_wm_5(grep,'))
  assert.ok(wmTriggered.hint.includes('call_wm_8(read,'))

  const firstContextText = directoryCtx.text({ agent: fakeAgent })
  const firstLatchedHint = buildSoftWatermarkHint(session, tokenMeter)
  assert.ok(firstContextText.includes('建议已完成区间: from:"auto", to:"auto"'))
  assert.equal(session.events.length, eventsSnapshotBeforeReq, 'session.events must remain completely untouched')
  assert.deepEqual(session.surface.nodes, surfaceSnapshotBeforeReq, 'session.surface.nodes must remain untouched')

  // (2b) Finish turn 25 without compacting and advance to turn 26 -> systemPrompt.context MUST stay byte-for-byte identical
  // within the same compaction cycle (no new compaction/* event), preventing host from appending new user/message snapshots every turn!
  session.append('step/end', { turn: 25, step: 1 })
  session.append('turn/end', { turn: 25, reason: { kind: 'completed' } })
  const out26 = Array.from({ length: 18 }, (_, i) => `T26_L${i + 1}: small_26_${i + 1} ${'Y'.repeat(24)}`).join('\n')
  addCompleteTurnWithTool(session, 26, 'call_wm_26', 'read', out26)
  session.append('turn/start', { turn: 27 })
  session.append('step/start', { turn: 27, step: 1 })

  const wmTurn27Live = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmTurn27Live.uncompactedClosedTurns, 25)
  assert.equal(wmTurn27Live.suggestedSpan.to, 'turn:20')
  assert.equal(buildSoftWatermarkHint(session, tokenMeter), firstLatchedHint, 'latched watermark hint must stay identical before any new compaction')
  assert.equal(directoryCtx.text({ agent: fakeAgent }), firstContextText, 'systemPrompt.context output must remain identical across turns in same compaction cycle')

  // (3) Compact turn:1..turn:20 -> watermark drops to 5 uncompacted turns (0 compactable turns/tokens) and latched hint disappears!
  await compactTool.execute({
    spans: [{ from: 'turn:1', to: 'turn:20', summary: 'Turns 1-20 telegraphic checkpoint: anchors verified.' }],
  }, { callId: 'call_compact_wm', agent: fakeAgent, signal: ctrl.signal })

  // Even while staged in the current turn, watermark immediately recognizes the staged span and stops nagging
  assert.equal(inspectSoftWatermark(session, tokenMeter).triggered, false, 'staged span immediately clears watermark in same turn')
  assert.equal(buildSoftWatermarkHint(session, tokenMeter), '', 'staged compaction immediately clears latched hint')

  session.append('step/end', { turn: 27, step: 1 })
  await emitTurnStopping(fakeAgent, 27, ctrl.signal)
  session.append('turn/end', { turn: 27, reason: { kind: 'completed' } })

  const wmAfterCompact = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmAfterCompact.triggered, false, 'watermark must disappear after compacting turn:1..turn:20')
  assert.equal(wmAfterCompact.compactableTurns, 0)
  assert.equal(wmAfterCompact.compactableTokens, 0, 'compactableTokens must reset to 0 right after compaction')
  assert.equal(wmAfterCompact.uncompactedClosedTurns, 5)
  assert.equal(wmAfterCompact.hint, '')
  assert.equal(buildSoftWatermarkHint(session, tokenMeter), '')
})

test('incremental compactableTokens watermark: high baseline (compacted summaries + recent 5 turns occupying >70k tokens) NEVER false-triggers until new compactableTokens >= 60k', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-soft-watermark-delta-pool', { meta: { cwd: TEST_CWD } })

  // Step 1: Create 6 early turns (~36k tokens) and compact turns 1..6 into a historical checkpoint (~20k tokens)
  for (let t = 1; t <= 6; t++) {
    const out = Array.from({ length: 220 }, (_, i) => `HIST_${t}_${i}: ${'H'.repeat(100)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_hist_${t}`, 'read', out)
  }
  const hugeHistoricalSummary = Array.from({ length: 240 }, (_, i) => `checkpoint_anchor_${i}:${'S'.repeat(300)}`).join('\n')
  const histPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1',
    to: 'turn:6',
    summary: hugeHistoricalSummary,
  }, 1)
  commitSpanCompaction(session, tokenMeter, histPlan)

  // Step 2: Add recent 5 turns (turns 7..11, protected by keepRecentTurns = 5) whose active dialogue occupies >55k tokens
  // Total surface tokens (historical summary + recent 5 turns) > 75,000 tokens (> 60k!), while compactableTokens === 0!
  for (let t = 7; t <= 11; t++) {
    const bigUserDialogue = Array.from({ length: 140 }, (_, i) => `Active dialogue turn ${t} line ${i}: ${'D'.repeat(320)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_recent_${t}`, 'read', 'short tool output < 500t', bigUserDialogue)
  }

  const wmHighBaseline = inspectSoftWatermark(session, tokenMeter)
  assert.ok(
    wmHighBaseline.surfaceTokens >= 70000,
    `Expected total surfaceTokens >= 70000 to test high-baseline immunity, got ${wmHighBaseline.surfaceTokens}`
  )
  assert.equal(wmHighBaseline.compactableTokens, 0, 'compactableTokens must be 0 when only historical summaries + recent 5 turns exist')
  assert.equal(wmHighBaseline.compactableTurns, 0)
  assert.equal(wmHighBaseline.triggered, false, 'MUST NOT false-trigger when baseline is >70k but compactableTokens is 0')
  assert.equal(wmHighBaseline.hint, '')

  // Step 3: Accumulate 3 new turns (turns 12..14, pushing turns 7..9 into the compactable span turn:7..turn:9)
  // Because turns 7..9 had >30k tokens + we add another ~35k in turn 12 so turn:7..turn:10 exceeds 60k compactableTokens:
  const hugeToolOut7 = Array.from({ length: 280 }, (_, i) => `DELTA_BIG_${i}: ${'M'.repeat(320)}`).join('\n')
  addCompleteTurnWithTool(session, 12, 'call_delta_12', 'read', hugeToolOut7)
  for (let t = 13; t <= 17; t++) {
    addCompleteTurnWithTool(session, t, `call_delta_${t}`, 'grep', 'small recent output')
  }

  // Now uncompacted closed turns are 7..17 (11 turns < 20), recent 5 turns are 13..17,
  // and the compactable span is turn:7..turn:12 whose compactableTokens >= 60,000!
  const wmDeltaTriggered = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmDeltaTriggered.uncompactedClosedTurns, 11, 'only 11 uncompacted closed turns (< 20 turn threshold)')
  assert.ok(
    wmDeltaTriggered.compactableTokens >= 60000,
    `Expected compactableTokens >= 60000, got ${wmDeltaTriggered.compactableTokens}`
  )
  assert.equal(wmDeltaTriggered.triggered, true, 'must trigger once compactableTokens >= 60000 even with < 20 turns')
  assert.equal(wmDeltaTriggered.reason, 'tokens')
  assert.deepEqual(
    { from: wmDeltaTriggered.suggestedSpan.from, to: wmDeltaTriggered.suggestedSpan.to },
    { from: 'turn:7', to: 'turn:12' }
  )
  assert.ok(wmDeltaTriggered.hint.includes('建议已完成区间: from:"auto", to:"auto"'))
  assert.ok(wmDeltaTriggered.hint.includes('call_delta_12(read,'))

  // Step 4: Compact turn:7..turn:12 -> compactableTokens drops back to 0 even though surfaceTokens is still >25k!
  const deltaPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:7',
    to: 'turn:12',
    summary: 'Turns 7-12 telegraphic summary.',
  }, 1)
  commitSpanCompaction(session, tokenMeter, deltaPlan)

  const wmAfterDeltaCompact = inspectSoftWatermark(session, tokenMeter)
  assert.equal(wmAfterDeltaCompact.compactableTokens, 0, 'compactableTokens must return to 0 after compacting turn:7..turn:12')
  assert.equal(wmAfterDeltaCompact.triggered, false, 'watermark must clear immediately after compacting the delta pool')
})

test('system-prompt snapshots do not inflate watermark and prompt context reuses measurement per surface version', async () => {
  const { sessions, tokenMeter, promptContexts } = await createTestHarness()
  const session = sessions.prepare('test-watermark-system-prompt-snapshot', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 6; t++) {
    addCompleteTurnWithTool(session, t, `call_snapshot_${t}`, 'read', `small tool output ${t}`)
  }
  const before = inspectSoftWatermark(session, tokenMeter)

  session.append('user/message', {
    id: 'persisted-system-prompt-snapshot',
    role: 'user',
    source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' },
    content: [{ type: 'text', text: `persisted dynamic context ${'P'.repeat(120000)}` }],
  }, { surfaceOp: 'append' })

  const after = inspectSoftWatermark(session, tokenMeter)
  assert.ok(after.surfaceTokens > before.surfaceTokens, 'the persisted snapshot must really be on the surface')
  assert.equal(after.compactableTokens, before.compactableTokens, 'persisted system-prompt snapshots must not raise the compactable pool')
  assert.equal(after.triggered, before.triggered)

  const directoryCtx = promptContexts.get('context-compact:directory')
  const agent = { id: 'agent-watermark-cache', session }
  const originalMeasure = tokenMeter.measure.bind(tokenMeter)
  let measureCalls = 0
  tokenMeter.measure = (s) => {
    measureCalls += 1
    return originalMeasure(s)
  }
  try {
    const first = directoryCtx.text({ agent })
    const second = directoryCtx.text({ agent })
    assert.equal(second, first)
    assert.equal(measureCalls, 1, 'directory and watermark share one measurement until the surface changes')
    session.append('user/message', {
      id: 'surface-cache-buster',
      role: 'user',
      source: { kind: 'human' },
      content: [{ type: 'text', text: 'new surface version' }],
    }, { surfaceOp: 'append' })
    directoryCtx.text({ agent })
    assert.equal(measureCalls, 2, 'a new surface version must invalidate the measurement cache')
  } finally {
    tokenMeter.measure = originalMeasure
  }
})

function surfaceSeqsForTurns(session, minTurn, maxTurn) {
  const logInfo = inspectSessionLog(session)
  const seqs = []
  for (const seq of session.surface.nodes) {
    const nt = resolveSurfaceNodeTurns(session, seq, logInfo)
    if (nt.minTurn >= minTurn && nt.maxTurn <= maxTurn && nt.minTurn > 0) seqs.push(seq)
  }
  return seqs
}

function plantSummaryCheckpoint(session, fromTurn, toTurn, text) {
  const seqs = surfaceSeqsForTurns(session, fromTurn, toTurn)
  assert.ok(seqs.length > 0, `expected surface nodes for T${fromTurn}..T${toTurn}`)
  const nodes = [...session.surface.nodes]
  const startPos = nodes.indexOf(seqs[0])
  const endPos = nodes.indexOf(seqs[seqs.length - 1])
  assert.deepEqual(nodes.slice(startPos, endPos + 1), seqs, 'planted range must be one contiguous surface run')
  const msg = createUserMessage({
    content: [{ type: 'text', text }],
    source: compactCheckpointSource(`plant-${fromTurn}-${toTurn}`),
  })
  session.append('user/message', msg, {
    surfaceOp: { op: 'replace', start: seqs[0], end: seqs[seqs.length - 1] },
    sourceEventSeqs: seqs,
  })
}

test('summary @auto is deterministic, bounded, supports a judgement tail and rejects epoch merge', async () => {
  const { buildAutoSpanDigest, parseAutoSummary, planSpanCompaction } = await import('../lib/index.js')
  assert.deepEqual(parseAutoSummary('@auto root cause'), { auto: true, tail: 'root cause' })
  const session = { events: [], surface: { nodes: [] }, requestHeader: () => ({}) }
  session.events.push({ seq: 0, type: 'turn/start', time: 1, data: { turn: 1, time: 1 } })
  session.events.push({ seq: 1, type: 'user/message', time: 1, surfaceOp: 'append', data: { source: { kind: 'user' }, time: 1, content: [{ type: 'text', text: 'implement protocol' }] } })
  session.events.push({ seq: 2, type: 'turn/end', time: 2, data: { turn: 1, time: 2, reason: { kind: 'completed' } } })
  session.events.push({ seq: 3, type: 'turn/start', time: 3, data: { turn: 2, time: 3 } })
  session.surface.nodes = [1]
  const digest = buildAutoSpanDigest(session, { eventTurnMap: new Map([[1, 1]]) }, [1])
  assert(digest.includes('implement protocol') && digest.length <= 300)
  // v5 C-27: the @auto + mergeSummaries throw is lifted; planning succeeds inside the cold-start window.
  assert.doesNotThrow(() => planSpanCompaction(session, { measure: () => ({ nodes: [{ seq: 1, tokens: 500 }], surfaceTokens: 500, totalTokens: 500 }), estimateMessage: () => 1 }, { to: 'turn:1', summary: '@auto', mergeSummaries: true, now: Date.now() + 300000 }, 1, { topicIndexing: true }))
})

test('Pillar 2: closing-turn heavy output auto-compacts and recalls losslessly', async () => {
  const { sessions, tokenMeter, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-pillar2-auto-result', { meta: { cwd: TEST_CWD } })
  const text = Array.from({ length: 900 }, (_, i) => `AUTO_${i + 1}: unique_anchor_${i + 1} ${'Z'.repeat(40)}`).join('\n')
  addCompleteTurnWithTool(session, 1, 'call_auto_heavy', 'read', text)
  assert.ok(tokenMeter.measure(session).nodes.find((n) => n.seq === session.events.findLast((e) => e?.type === 'tool/result')?.seq).tokens >= 4000)
  const before = tokenMeter.measure(session).surfaceTokens
  await emitTurnStopping({ id: 'agent-auto', session }, 1, new AbortController().signal)
  const compacted = session.deriveMessages().find((m) => m.source?.kind === 'tool' && m.source.callId === 'call_auto_heavy')
  const digest = compacted.content[0].content[0].text
  assert.ok(digest.startsWith('[Compact-Auto] read ('))
  assert.ok(digest.includes('AUTO_1:'))
  assert.ok(digest.includes('AUTO_900:'))
  assert.ok(digest.includes('[recall: @call:call_auto_heavy]'))
  assert.ok(tokenMeter.measure(session).surfaceTokens < before)
  const recall = executeRecall(session, { target: '@call:call_auto_heavy', query: 'unique_anchor_777', context_lines: 0 })
  assert.ok(recall.text.includes('unique_anchor_777'))
  assert.ok(session.events.some((e) => e?.type === 'compaction/prune'))
  await emitTurnStopping({ id: 'agent-auto', session }, 1, new AbortController().signal)
  assert.equal(session.events.filter((e) => e?.type === 'compaction/prune').length, 1, 'auto archive must be idempotent')
})

test('Pillar 3: tier cliff guard triggers independently of the normal soft watermark', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-pillar3-tier-cliff', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 22; t++) {
    const output = Array.from({ length: 110 }, (_, i) => `TIER_${t}_${i}: ${'T'.repeat(300)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_tier_${t}`, 'read', output)
  }
  const status = inspectSoftWatermark(session, tokenMeter, { keepRecentTurns: 0 })
  assert.ok(status.surfaceTokens >= 180000, `surface=${status.surfaceTokens}`)
  assert.ok(status.compactableTokens >= 10000, `compactable=${status.compactableTokens}`)
  assert.equal(status.tierCliffTriggered, true)
  assert.equal(status.triggered, true)
  assert.ok(status.hint.includes('[逼近200k计费阶梯]'))
})

test('180K tier cliff commits immediately in a 1M window without conclude_turn', async () => {
  const { sessions, tokenMeter, registeredTools } = await createTestHarness()
  const session = sessions.prepare('test-tier-cliff-immediate', { meta: { cwd: TEST_CWD } })
  for (let turn = 1; turn <= 22; turn++) {
    const output = Array.from({ length: 80 }, (_, i) => `CLIFF_${turn}_${i}: ${'C'.repeat(400)}`).join('\n')
    addCompleteTurnWithTool(session, turn, `call_cliff_${turn}`, 'read', output)
  }
  session.append('request/context', { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 1048576 })
  const before = tokenMeter.measure(session)
  assert.ok(before.totalTokens >= 180000, `total=${before.totalTokens}`)
  assert.ok(before.totalTokens / 1048576 < 0.70)
  assert.ok(getStagedQueueSnapshot(session).results.length === 0)
  session.append('turn/start', { turn: 19 })
  session.append('step/start', { turn: 19, step: 1 })
  const out = await registeredTools.get('context_compact').execute({
    results: [{ callId: 'call_cliff_1', summary: 'Tier cliff result committed immediately.' }],
  }, { callId: 'call_cliff_compact', agent: { id: 'agent-cliff', session }, signal: new AbortController().signal })
  assert.ok(out.text.includes('[Compact committed immediately:'), out.text)
  assert.ok(!out.text.includes('staged for turn-stopping'), out.text)
  assert.equal(getStagedQueueSnapshot(session).results.length, 0)
  assert.ok(tokenMeter.measure(session).surfaceTokens < before.surfaceTokens)
})

test('Pillar 3: relay_dispatch free-ride lowers watermark and current-turn result is prioritized', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-pillar3-piggyback', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 8; t++) {
    const output = Array.from({ length: 65 }, (_, i) => `PIG_${t}_${i}: ${'P'.repeat(30)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_pig_${t}`, 'read', output)
  }
  session.append('turn/start', { turn: 9 })
  session.append('step/start', { turn: 9, step: 1 })
  const baseline = inspectSoftWatermark(session, tokenMeter)
  assert.equal(baseline.triggered, false)
  const c = session.append('assistant/chunk', { turn: 9, step: 1, chunk: { type: 'tool-call-delta', index: 0, id: 'call_relay', name: 'relay_dispatch', argumentsDelta: '{}' } })
  session.append('assistant/message', { turn: 9, step: 1, message: { id: 'a-pig-9', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'tool-call', id: 'call_relay', name: 'relay_dispatch', arguments: '{}' }] } }, { surfaceOp: 'append', sourceEventSeqs: [c.seq] })
  const call = session.append('tool/call', { turn: 9, step: 1, callId: 'call_relay', name: 'relay_dispatch', arguments: '{}' })
  session.append('tool/result', { turn: 9, step: 1, message: { id: 'r-relay', role: 'user', source: { kind: 'tool', callId: 'call_relay' }, content: [{ type: 'tool-result', toolCallId: 'call_relay', content: [{ type: 'text', text: `job accepted ${'R'.repeat(7000)}` }] }] } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  const status = inspectSoftWatermark(session, tokenMeter)
  assert.equal(status.freeRide.active, true)
  assert.equal(status.softWatermarkTokens, 20000)
  assert.equal(status.softWatermarkTurns, 8)
  assert.equal(status.triggered, true)
  assert.equal(status.topCandidates[0].callId, 'call_relay')
  assert.equal(status.topCandidates[0].currentTurn, true)
  assert.ok(status.openTurnLargeResults[0].tokens >= 1500)
  assert.ok(status.hint.includes('Top结果:'))
  assert.ok(status.hint.includes('当轮'))
  assert.ok(status.hint.includes('搭便车窗口'))
})

test('Pillar 3: mergeSummaries creates an L1 epoch with recursive lossless recall', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-pillar3-epoch', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 10; t++) {
    const out = Array.from({ length: 60 }, (_, i) => `EPOCH_${t}_${i}: ${'E'.repeat(25)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_epoch_${t}`, 'read', out)
    commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, {
      from: `turn:${t}`, to: `turn:${t}`, summary: `L0 summary turn ${t}; anchor EPOCH_${t}_59.`,
    }, 1))
  }
  const leavesBeforeMerge = new Set(session.events.filter((ev) => ev?.type === 'user/message' && ev.surfaceOp !== 'append').flatMap((ev) => resolveLeafSurfaceSeqs(session.events, [ev.seq])))
  session.append('turn/start', { turn: 11 })
  session.append('step/start', { turn: 11, step: 1 })
  const watermark = inspectSoftWatermark(session, tokenMeter)
  assert.equal(watermark.summaryNodeCount, 10)
  assert.equal(watermark.suggestedEpochMerge, null, 'hot cache never suggests an epoch merge')
  const coldNow = Date.now() + 300000
  const coldWatermark = inspectSoftWatermark(session, tokenMeter, { now: coldNow })
  assert.equal(coldWatermark.suggestedEpochMerge.summaryCount, 8)
  assert.deepEqual({ from: coldWatermark.suggestedEpochMerge.from, to: coldWatermark.suggestedEpochMerge.to }, { from: 'turn:1', to: 'turn:8' })
  assert.throws(() => planSpanCompaction(session, tokenMeter, { ...watermark, ...coldWatermark.suggestedEpochMerge, summary: 'hot merge rejected' }, 1), /cold start/)
  const compactTool = registeredTools.get('context_compact')
  const agent = { id: 'agent-epoch', session }
  const clock = Date.now
  Date.now = () => coldNow
  let staged
  try {
    staged = await compactTool.execute({ spans: [{ ...coldWatermark.suggestedEpochMerge, summary: 'L1 epoch turns 1-8.' }] }, { callId: 'call_epoch_merge', agent, signal: new AbortController().signal })
    assert.ok(staged.text.includes('staged'))
    session.append('step/end', { turn: 11, step: 1 })
    await emitTurnStopping(agent, 11, new AbortController().signal)
  } finally { Date.now = clock }

  const summaryEvents = session.events.filter((e) => e?.type === 'user/message' && e.surfaceOp !== 'append')
  const l1 = summaryEvents.at(-1)
  assert.ok(l1.sourceEventSeqs.length > 0)
  const leavesAfterMerge = new Set(session.events.filter((ev) => ev?.type === 'user/message' && ev.surfaceOp !== 'append' && session.surface.nodes.includes(ev.seq)).flatMap((ev) => resolveLeafSurfaceSeqs(session.events, [ev.seq])))
  assert.deepEqual(leavesAfterMerge, leavesBeforeMerge, 'dedup preserves every original leaf')
  assert.equal(session.surface.nodes.filter((seq) => summaryEvents.some((ev) => ev.seq === seq)).length, 3, `eight old L0 nodes leave the surface; new epoch and recent two remain; staged=${staged.text}`)
  const recalled = executeRecall(session, { target: '@turn:8', query: 'EPOCH_8_59', context_lines: 0 })
  assert.ok(recalled.text.includes('EPOCH_8_59'))
  const spanTag = /(@span:S\d+-\d+(?:\+S\d+-\d+)*(?: turns:[\d,..-]+)?)/.exec(session.events[l1.seq].data.content.map((b) => b.text).join('\n'))?.[1]
  assert.ok(spanTag)
  assert.ok(executeRecall(session, { target: spanTag, query: 'EPOCH_1_59', context_lines: 0 }).text.includes('EPOCH_1_59'))
})


test('ordinary span compaction absorbs fully covered old summaries without extra model output', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-ordinary-dedup', { meta: { cwd: TEST_CWD } })
  for (let turn = 1; turn <= 3; turn++) addCompleteTurnWithTool(session, turn, `ordinary_${turn}`, 'read', `ORDINARY_${turn} ${'x'.repeat(1800)}`)
  commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, { from: 'turn:1', to: 'turn:1', summary: 'ordinary L0 one' }, 1))
  const firstSeq = session.surface.nodes.find((seq) => session.events[seq]?.type === 'user/message' && session.events[seq]?.surfaceOp !== 'append')
  const epoch = planSpanCompaction(session, tokenMeter, { from: 'turn:1', to: 'turn:2', summary: 'owner covers old summary', mergeSummaries: true, now: Date.now() + 300000 }, 1)
  commitSpanCompaction(session, tokenMeter, { ...epoch, now: Date.now() + 300000 })
  session.surface.nodes.unshift(firstSeq)
  const retainedBefore = session.surface.nodes.filter((seq) => seq !== firstSeq)
  assert(session.surface.nodes.includes(firstSeq), 'fixture retains a non-adjacent covered duplicate')
  const redundant = planSpanCompaction(session, tokenMeter, { from: 'turn:3', to: 'turn:3', summary: 'ordinary new span absorbs duplicate' }, 1)
  assert(redundant.redundantSummarySeqs.includes(firstSeq))
  assert(redundant.clusters.some((cluster) => cluster.seqs.length === 1 && cluster.seqs[0] === firstSeq))
  commitSpanCompaction(session, tokenMeter, redundant)
  assert(!session.surface.nodes.includes(firstSeq))
  for (const seq of retainedBefore.filter((seq) => !redundant.shadowedSeqs.includes(seq))) assert(session.surface.nodes.includes(seq), `unrelated surface seq ${seq} survives independent prune`)
  assert(session.events[firstSeq], 'append-only original checkpoint remains recallable')
  assert(executeRecall(session, { target: '@turn:1', query: 'ORDINARY_1', context_lines: 0 }).returnedLines > 0)
})

test('conclude eligibility admits only a successfully persisted context_compact sibling', () => {
  const session = { events: [], seq: 4 }
  session.events[1] = { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [
    { type: 'text', text: 'Dispatched; compression committed.' },
    { type: 'tool-call', id: 'compact-sibling', name: 'context_compact', arguments: '{}' },
    { type: 'tool-call', id: 'dispatch-self', name: 'relay_dispatch', arguments: '{}' },
  ] } } }
  session.events[2] = { seq: 2, type: 'tool/call', data: { callId: 'compact-sibling', name: 'context_compact' } }
  const exec = { agent: { phase: { kind: 'running', turn: 1, step: 1 } } }
  assert.equal(checkConcludeTurnEligibility(session, exec, 'dispatch-self', ['context_compact']).canConclude, false)
  session.events[3] = { seq: 3, type: 'tool/result', data: { message: { isError: true, source: { callId: 'compact-sibling' }, content: [{ type: 'tool-result', isError: true, content: [{ type: 'text', text: 'failed' }] }] } } }
  assert.equal(checkConcludeTurnEligibility(session, exec, 'dispatch-self', ['context_compact']).reason, 'sibling-tool-not-successful')
  session.events[3].data.message.isError = false
  session.events[3].data.message.content[0].isError = false
  const allowed = checkConcludeTurnEligibility(session, exec, 'dispatch-self', ['context_compact'])
  assert.equal(allowed.canConclude, true, JSON.stringify(allowed))
  session.events[3] = undefined
  assert.equal(checkConcludeTurnEligibility(session, exec, 'dispatch-self').reason, 'other-tool-calls')
})

test('small read_image results auto-archive after two turns and stay recallable', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-image-auto-archive', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'image_call', 'read_image', 'tiny')
  addCompleteTurnWithTool(session, 2, 'recent_text', 'read', 'keep this recent result')
  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  const watermark = inspectSoftWatermark(session, tokenMeter, { keepRecentTurns: 5 })
  assert.ok(watermark.topCandidates.some((candidate) => candidate.callId === 'image_call'))
  assert.ok(watermark.outsideSpanLargeResultTokens > 0)
  const ctrl = new AbortController()
  session.append('step/end', { turn: 3, step: 1 })
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
  await emitTurnStopping({ id: 'agent-image', session }, 3, ctrl.signal)
  const derived = session.deriveMessages().find((m) => m.source?.callId === 'image_call')
  assert.match(derived.content[0].content[0].text, /\[Compact-Auto\].*read_image.*\[recall: @call:image_call\]/)
  assert.ok(!JSON.stringify(derived).includes('tiny'))
  assert.ok(executeRecall(session, { target: '@call:image_call', query: 'tiny', context_lines: 0 }).text.includes('tiny'))
  assert.ok(session.surface.nodes.some((seq) => session.events[seq]?.data?.message?.source?.callId === 'recent_text'))
})

test('deterministic summary dedup handles subsets, equal sets and partial overlap', async () => {
  const { findRedundantSummaryCheckpoints } = await import('../lib/index.js')
  const events = [
    { seq: 0, type: 'user/message', surfaceOp: 'append' },
    { seq: 1, type: 'user/message', surfaceOp: 'append' },
    { seq: 2, type: 'user/message', surfaceOp: 'append' },
    { seq: 3, type: 'user/message', surfaceOp: { op: 'replace' }, sourceEventSeqs: [0], data: { source: { kind: 'plugin', plugin: 'compact' } } },
    { seq: 4, type: 'user/message', surfaceOp: { op: 'replace' }, sourceEventSeqs: [0, 1], data: { source: { kind: 'plugin', plugin: 'compact' } } },
    { seq: 5, type: 'user/message', surfaceOp: { op: 'replace' }, sourceEventSeqs: [0], data: { source: { kind: 'plugin', plugin: 'compact' } } },
    { seq: 6, type: 'user/message', surfaceOp: { op: 'replace' }, sourceEventSeqs: [1, 2], data: { source: { kind: 'plugin', plugin: 'compact' } } },
  ]
  const session = { events, surface: { nodes: [3, 4, 5, 6] } }
  assert.deepEqual(findRedundantSummaryCheckpoints(session), [3, 5])
  assert.deepEqual(findRedundantSummaryCheckpoints(session, [4]), [3, 5])
})

test('sandwiched island turns stay in the compactable watermark pool', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-island-watermark', { meta: { cwd: TEST_CWD } })

  for (let t = 1; t <= 5; t++) {
    const out = Array.from({ length: 30 }, (_, i) => `ISL_EARLY_${t}_${i}: ${'E'.repeat(24)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_isl_early_${t}`, 'read', out)
  }
  commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, {
    from: 'turn:1',
    to: 'turn:5',
    summary: 'Turns 1-5 checkpoint.',
  }, 1))

  for (const t of [6, 7]) {
    const out = Array.from({ length: 80 }, (_, i) => `ISL_T${t}_${i}: ${'I'.repeat(48)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_isl_${t}`, 'read', out)
  }
  for (let t = 8; t <= 10; t++) {
    addCompleteTurnWithTool(session, t, `call_isl_mid_${t}`, 'read', `mid ${t} ${'M'.repeat(60)}`)
  }
  plantSummaryCheckpoint(session, 8, 10, 'Turns 8-10 checkpoint planted after the T6-T7 island.')
  for (let t = 11; t <= 15; t++) {
    addCompleteTurnWithTool(session, t, `call_isl_tail_${t}`, 'read', 'short tool output < 500t')
  }

  const wm = inspectSoftWatermark(session, tokenMeter)
  assert.deepEqual(wm.islandTurns, [6, 7])
  assert.deepEqual(wm.islandSpans, [{ from: 'turn:6', to: 'turn:7' }])
  assert.equal(wm.uncompactedClosedTurns, 7, 'island T6-T7 plus protected tail T11-T15')
  assert.equal(wm.compactableTurns, 2, 'keepRecent tail must not hide the sandwiched island')
  assert.equal(wm.triggered, false)
  assert.equal(wm.reason, 'warm-island-suppressed')
  assert.equal(wm.warmIslandSuppressed, true)
  assert.equal(wm.suggestedSpan.from, 'turn:6')
  assert.equal(wm.suggestedSpan.to, 'turn:7')
  assert.equal(wm.hint, '')
  const coldIsland = inspectSoftWatermark(session, tokenMeter, { now: Date.now() + 300001 })
  assert.equal(coldIsland.triggered, true)
  assert.equal(coldIsland.reason, 'islands')
  assert.ok(coldIsland.hint.includes('待补压孤岛区间: turn:6..turn:7'))

  const logInfo = inspectSessionLog(session)
  const priced = new Map(tokenMeter.measure(session).nodes.map((n) => [n.seq, n.tokens]))
  let islandTokens = 0
  for (const seq of session.surface.nodes) {
    const ev = session.events[seq]
    const nt = resolveSurfaceNodeTurns(session, seq, logInfo)
    if (ev?.surfaceOp === 'append' && (nt.minTurn === 6 || nt.minTurn === 7)) {
      islandTokens += priced.get(seq) ?? 0
    }
  }
  assert.ok(islandTokens > 0)
  assert.equal(wm.spanCompactableTokens, islandTokens)
  assert.equal(wm.compactableTokens, islandTokens)
})

test('planSpanCompaction auto-bridges the preceding island and keeps the summary prefix immutable', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-island-bridge', { meta: { cwd: TEST_CWD } })

  for (let t = 1; t <= 10; t++) {
    const out = Array.from({ length: 70 }, (_, i) => `BR_${t}_${i}: ${'B'.repeat(36)}`).join('\n')
    addCompleteTurnWithTool(session, t, `call_br_${t}`, 'read', out)
  }
  const committedPrefix = commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, {
    from: 'turn:1',
    to: 'turn:5',
    summary: 'Turns 1-5 immutable prefix.',
  }, 1))
  const prefixSeq = committedPrefix.replaceEventSeq
  const prefixBefore = structuredClone(session.events[prefixSeq])
  const t6Seqs = surfaceSeqsForTurns(session, 6, 6)
  assert.ok(t6Seqs.length > 0)

  const plan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:7',
    to: 'turn:10',
    summary: 'Bridge T6 into the T7-T10 span.',
  }, 1)
  assert.equal(plan.resolvedFrom, 'turn:6')
  assert.equal(plan.resolvedTo, 'turn:10')
  for (const seq of t6Seqs) {
    assert.ok(plan.shadowedSeqs.includes(seq), `T6 seq ${seq} must be bridged into T7..T10`)
  }
  assert.ok(!plan.shadowedSeqs.includes(prefixSeq))

  const snapped = planSpanCompaction(session, tokenMeter, {
    from: 'turn:3',
    to: 'turn:10',
    summary: 'Start landed inside the existing summary.',
  }, 1)
  assert.equal(snapped.resolvedFrom, 'turn:6')
  assert.equal(snapped.resolvedTo, 'turn:10')
  assert.ok(!snapped.shadowedSeqs.includes(prefixSeq))

  const committed = commitSpanCompaction(session, tokenMeter, plan)
  assert.deepEqual(session.events[prefixSeq], prefixBefore, 'historical summary bytes must stay immutable')
  assert.ok(session.surface.nodes.includes(prefixSeq))
  assert.equal(session.surface.nodes[0], prefixSeq, 'summary prefix stays at the surface head')
  for (const seq of t6Seqs) {
    assert.ok(!session.surface.nodes.includes(seq))
  }
  assert.ok(session.surface.nodes.includes(committed.replaceEventSeq))
  assert.ok(committed.shadowedSeqs.includes(t6Seqs[0]))
  assert.ok(!committed.shadowedSeqs.includes(prefixSeq))
})

test('v3 from auto starts at turn 1, then the physical turn after latest checkpoint', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-v3-auto', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 5; t++) addCompleteTurnWithTool(session, t, `v3_auto_${t}`, 'read', `AUTO_${t} ${'x'.repeat(1200)}`)
  const initial = planSpanCompaction(session, tokenMeter, { from: 'auto', to: 'turn:2', summary: 'Initial auto range.' }, 1)
  assert.equal(initial.resolvedFrom, 'turn:1')
  commitSpanCompaction(session, tokenMeter, initial)
  const next = planSpanCompaction(session, tokenMeter, { from: 'latest-compacted', to: 'turn:4', summary: 'Next physical uncompacted turns.' }, 1)
  assert.equal(next.resolvedFrom, 'turn:3')
  assert.ok(!next.shadowedSeqs.includes(session.surface.nodes[0]))
  assert.equal(planSpanCompaction(session, tokenMeter, { to: 'turn:4', summary: 'Omitted from means auto.' }, 1).resolvedFrom, 'turn:3')
})

test('v3 global history search traverses nested checkpoints and deduplicates leaves', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-v3-index', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 4; t++) addCompleteTurnWithTool(session, t, `v3_idx_${t}`, 'read', `GLOBAL_NEEDLE_${t} ${'x'.repeat(1200)}`)
  commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, { from: 'turn:1', to: 'turn:2', summary: 'L0 global search.', }, 1))
  commitSpanCompaction(session, tokenMeter, { ...planSpanCompaction(session, tokenMeter, { from: 'turn:1', to: 'turn:3', summary: 'L1 global search.', mergeSummaries: true, now: Date.now() + 300000 }, 1), now: Date.now() + 300000 })
  for (const target of ['@index', '@all', '@search']) {
    const hit = executeRecall(session, { target, query: 'GLOBAL_NEEDLE_1', context_lines: 0 })
    assert.equal(hit.returnedLines > 0, true)
    assert.equal((hit.text.match(/\d+: GLOBAL_NEEDLE_1/g) || []).length, 1)
    assert.ok(hit.text.includes('@call:v3_idx_1') && hit.text.includes('@span:S') && hit.text.includes('turn:1'))
  }
  const page = executeRecall(session, { target: '@index', query: 'GLOBAL_NEEDLE', context_lines: 0, line_range: [1, 2] })
  assert.equal(page.hasMore, true)
  assert.deepEqual(page.nextLineRange, [3, page.totalLines])
})

test('v3 idle system-prompt observation commits staged work after five minutes', async () => {
  const { sessions, tokenMeter, registeredTools, promptContexts } = await createTestHarness()
  const session = sessions.prepare('test-v3-idle', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'v3_idle_1', 'read', `IDLE_OLD ${'x'.repeat(1500)}`)
  session.append('turn/start', { turn: 2 })
  const agent = { session }
  const tool = registeredTools.get('context_compact')
  const staged = await tool.execute({ results: [{ callId: 'v3_idle_1', summary: 'idle flush' }] }, { callId: 'v3_idle_stage', agent, signal: new AbortController().signal })
  assert.ok(staged.text.includes('staged'))
  session.append('assistant/message', { turn: 2, step: 1, time: Date.now() - 301000, message: { role: 'assistant', content: [{ type: 'text', text: 'idle boundary' }] } }, { surfaceOp: 'append' })
  const context = promptContexts.get('context-compact:directory')
  context.text({ agent })
  assert.equal(getStagedQueueSnapshot(session).results.length, 0)
  assert.equal(session.surface.nodes.some((seq) => session.events[seq].surfaceOp !== 'append'), true)
})

function bulkyNeedleOutput(turn, needle, lines = 80) {
  return Array.from({ length: lines }, (_, i) => `T${turn}_L${i + 1}: ${needle}_${i + 1} ${'X'.repeat(30)}`).join('\n')
}

function surfaceTextBlob(session) {
  return session.deriveMessages().map((m) => JSON.stringify(m)).join('\n')
}

function surfaceSeqsForTurn(session, turn) {
  const logInfo = inspectSessionLog(session)
  return session.surface.nodes.filter((seq) => resolveSurfaceNodeTurns(session, seq, logInfo).turns.has(turn))
}

function checkpointMessages(session) {
  return session.deriveMessages().filter((m) => m.source?.plugin === 'compact')
}

test('cold-wake hook flushes staged work and archives the latest closed heavy result', async () => {
  const { sessions, tokenMeter, registeredTools } = await createTestHarness()
  const session = sessions.prepare('test-cold-wake', { meta: { cwd: TEST_CWD } })
  const big = Array.from({ length: 900 }, (_, i) => `COLD_${i}: ${'C'.repeat(40)}`).join('\n')
  addCompleteTurnWithTool(session, 1, 'cold_wake_big', 'read', big)
  session.append('turn/start', { turn: 2 })
  const agent = { session }
  const tool = registeredTools.get('context_compact')
  await tool.execute({ results: [{ callId: 'cold_wake_big', summary: 'staged cold-wake digest' }] }, { callId: 'cold_stage', agent, signal: new AbortController().signal })
  assert.equal(getStagedQueueSnapshot(session).results.length, 1)
  const hook = globalThis[Symbol.for('dsh.context-compact.hooks.v1')]?.flushBeforeColdWake
  assert.equal(typeof hook, 'function')
  const result = await hook(session.id, Date.now())
  assert.equal(result.flushed, true)
  assert.equal(getStagedQueueSnapshot(session).results.length, 0)
  assert.equal(isResultAlreadyCompacted(session, 'cold_wake_big').compacted, true)
  assert.equal(executeRecall(session, { target: '@call:cold_wake_big', query: 'COLD_899', context_lines: 0 }).returnedLines, 1)
})

test('spans[].turns parsers: number, turn:, range, turnsBack vs latest closed, duplicates, open-turn drop', async () => {
  const { sessions } = await createTestHarness()
  const session = sessions.prepare('test-turns-parse', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 5; t++) addCompleteTurnWithTool(session, t, `parse_${t}`, 'read', bulkyNeedleOutput(t, `PARSE_${t}`))

  const closedLog = inspectSessionLog(session)
  assert.equal(closedLog.openTurn, null)
  assert.equal(latestClosedTurn(closedLog), 5)
  assert.deepEqual(parseTurnsToken('turnsBack:1', latestClosedTurn(closedLog)), [5])
  assert.deepEqual(parseTurnsToken('turnsBack:3', latestClosedTurn(closedLog)), [3])
  assert.deepEqual(resolveSpanTurns({ turns: ['turnsBack:1'] }, closedLog), [5])

  session.append('turn/start', { turn: 6 })
  session.append('step/start', { turn: 6, step: 1 })
  const openLog = inspectSessionLog(session)
  assert.equal(openLog.openTurn, 6)
  assert.equal(latestClosedTurn(openLog), 5)
  assert.deepEqual(parseTurnsToken(226, 5), [226])
  assert.deepEqual(parseTurnsToken('226', 5), [226])
  assert.deepEqual(parseTurnsToken('turn:226', 5), [226])
  assert.deepEqual(parseTurnsToken('235..237', 5), [235, 236, 237])
  assert.deepEqual(parseTurnsToken('turn:235..turn:237', 5), [235, 236, 237])
  assert.deepEqual(parseTurnsToken('turnsBack:1', 5), [5])
  assert.deepEqual(parseTurnsToken('turnsBack:3', 5), [3])
  assert.deepEqual(
    resolveSpanTurns({ turns: [2, 2, '2..3', 'turn:2', 'turnsBack:3', 6] }, openLog),
    [2, 3],
  )
  assert.throws(() => resolveSpanTurns({ turns: [6] }, openLog), /open turn/)
  assert.throws(() => parseTurnsToken('turnsBack:0', 5), /must be >= 1/)
  assert.throws(() => parseTurnsToken('237..235', 5), /start 237 > end 235/)
  assert.throws(() => parseTurnsToken('nope', 5), /unrecognized turns selector/)
  assert.throws(() => parseTurnsToken('turnsBack:99', 5), /resolves to turn/)
})

test('non-contiguous spans[].turns keeps unselected turns; span/index recall is exact', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-turns-noncontiguous', { meta: { cwd: TEST_CWD } })

  const needles = {
    1: 'KEEP_T1',
    2: 'COMPACT_T2',
    3: 'KEEP_T3',
    4: 'COMPACT_T4',
    5: 'COMPACT_T5',
    6: 'KEEP_T6',
    7: 'COMPACT_T7',
    8: 'KEEP_T8',
  }
  for (let t = 1; t <= 8; t++) {
    addCompleteTurnWithTool(session, t, `nc_${t}`, 'read', bulkyNeedleOutput(t, needles[t]))
  }

  const t3Before = surfaceSeqsForTurn(session, 3)
  const t6Before = surfaceSeqsForTurn(session, 6)
  assert.ok(t3Before.length > 0 && t6Before.length > 0)

  session.append('turn/start', { turn: 9 })
  session.append('step/start', { turn: 9, step: 1 })

  const plan = planSpanCompaction(session, tokenMeter, {
    turns: [2, '4..5', 'turn:7'],
    summary: 'Non-contiguous T2+T4-5+T7 checkpoint.',
  }, 1)

  assert.deepEqual(plan.resolvedTurns, [2, 4, 5, 7])
  assert.equal(plan.resolvedFrom, 'turn:2')
  assert.equal(plan.resolvedTo, 'turn:7')
  assert.equal(plan.to, 'turn:7')
  assert.ok(plan.clusters.length >= 3, 'selected turns are non-contiguous clusters')
  assert.ok(plan.recallTag.includes('+'), 'three or fewer physical ranges retain legacy format')
  const targetSet = new Set(plan.compactedSeqs)
  assert.equal(plan.sourceEventSeqs.length, plan.compactedSeqs.length)

  const logInfo = inspectSessionLog(session)
  for (const seq of plan.compactedSeqs) {
    const turns = resolveSurfaceNodeTurns(session, seq, logInfo).turns
    assert.equal([...turns].every((t) => [2, 4, 5, 7].includes(t)), true, `seq ${seq} must belong to selected turns`)
    assert.equal(session.events[seq].surfaceOp, 'append')
  }
  for (const keepTurn of [3, 6]) {
    for (const seq of surfaceSeqsForTurn(session, keepTurn)) {
      assert.equal(targetSet.has(seq), false, `unselected turn ${keepTurn} seq ${seq} must not be compacted`)
    }
  }

  const tokensBefore = tokenMeter.measure(session).surfaceTokens
  const committed = commitSpanCompaction(session, tokenMeter, plan)
  const tokensAfter = tokenMeter.measure(session).surfaceTokens
  assert.ok(tokensAfter < tokensBefore)
  assert.ok(committed.savings > 0)
  const blob = surfaceTextBlob(session)
  assert.ok(blob.includes('KEEP_T3'), 'Turn 3 must remain on the surface')
  assert.ok(blob.includes('KEEP_T6'), 'Turn 6 must remain on the surface')
  assert.ok(blob.includes('KEEP_T1') && blob.includes('KEEP_T8'))
  assert.ok(!blob.includes('COMPACT_T2_1'), 'Turn 2 original body must leave the surface')
  assert.ok(!blob.includes('COMPACT_T4_1'))
  assert.ok(!blob.includes('COMPACT_T5_1'))
  assert.ok(!blob.includes('COMPACT_T7_1'))
  assert.ok(blob.includes('KEEP_T3_1') && blob.includes('KEEP_T6_1'))

  const t3After = surfaceSeqsForTurn(session, 3)
  const t6After = surfaceSeqsForTurn(session, 6)
  assert.deepEqual(t3After, t3Before)
  assert.deepEqual(t6After, t6Before)

  const checkpoints = checkpointMessages(session)
  assert.equal(checkpoints.length, 1)
  for (const msg of session.deriveMessages()) {
    assert.ok(Array.isArray(msg.content) && msg.content.length > 0, `derived message ${msg.id} must have non-empty content (no content: [] tombstones)`)
    for (const block of msg.content) {
      if (block.type === 'text') assert.ok(typeof block.text === 'string' && block.text.trim().length > 0)
    }
  }
  const summaryText = checkpoints[0].content.map((b) => b.text ?? '').join('\n')
  assert.ok(summaryText.includes('<compacted-summary>'))
  const cpIndex = session.surface.nodes.indexOf(committed.replaceEventSeq)
  assert.ok(session.surface.nodes.slice(cpIndex + 1).includes(t3Before[0]), 'summary must precede retained island')
  const tombstones = session.surface.nodes.map((seq) => session.events[seq]).filter((ev) => ev.data?.source?.plugin === 'context-compact-elide')
  assert.equal(tombstones.length, plan.clusters.length - 1)
  assert.ok(tombstones.every((ev) => ev.data.content.length > 0 && ev.data.content[0].text.includes('summarized above')))
  const claims = session.events.filter((ev) => ev?.type === 'compaction/summary' || ev?.type === 'compaction/prune')
  for (const claim of claims.filter((ev) => ev.data?.compactionId === committed.compactionId || ev.seq > committed.startEventSeq && ev.seq < committed.endEventSeq)) {
    assert.equal(session.events[claim.seq + 1].surfaceOp.start, claim.data.shadowedRange.start)
    assert.equal(session.events[claim.seq + 1].surfaceOp.end, claim.data.shadowedRange.end)
  }
  assert.ok(summaryText.includes('Non-contiguous T2+T4-5+T7 checkpoint.'))
  const spanTag = /@span:S\d+-\d+(?:\+S\d+-\d+)*(?: turns:[\d,..-]+)?/.exec(summaryText)?.[0]
  assert.ok(spanTag)
  assert.ok(committed.recallTag.includes('+'))

  const spanRecall = executeRecall(session, { target: spanTag, query: 'COMPACT_T', context_lines: 0 })
  assert.ok(executeRecall(session, { target: spanTag, query: 'COMPACT_T2_1', context_lines: 0 }).text.includes('COMPACT_T2_1'))
  assert.ok(executeRecall(session, { target: spanTag, query: 'COMPACT_T4_1', context_lines: 0 }).text.includes('COMPACT_T4_1'))
  assert.ok(executeRecall(session, { target: spanTag, query: 'COMPACT_T5_1', context_lines: 0 }).text.includes('COMPACT_T5_1'))
  assert.ok(executeRecall(session, { target: spanTag, query: 'COMPACT_T7_1', context_lines: 0 }).text.includes('COMPACT_T7_1'))
  assert.equal(executeRecall(session, { target: spanTag, query: 'KEEP_T3_', context_lines: 0 }).returnedLines, 0)
  assert.equal(executeRecall(session, { target: spanTag, query: 'KEEP_T6_', context_lines: 0 }).returnedLines, 0)
  assert.equal(executeRecall(session, { target: spanTag, query: 'KEEP_T1_', context_lines: 0 }).returnedLines, 0)
  assert.equal(executeRecall(session, { target: spanTag, query: 'KEEP_T8_', context_lines: 0 }).returnedLines, 0)
  assert.ok(spanRecall.returnedLines > 0)
  const recalledTurns = new Set()
  for (const seq of spanRecall.leafSeqs) {
    const t = inspectSessionLog(session).eventTurnMap.get(seq)
    if (t) recalledTurns.add(t)
  }
  assert.deepEqual([...recalledTurns].sort((a, b) => a - b), [2, 4, 5, 7])

  const indexAll = executeRecall(session, { target: '@index', query: 'COMPACT_T2_', context_lines: 0 })
  const indexTurns = new Set()
  for (const seq of indexAll.leafSeqs) {
    const t = inspectSessionLog(session).eventTurnMap.get(seq)
    if (t) indexTurns.add(t)
  }
  assert.deepEqual([...indexTurns].sort((a, b) => a - b), [2, 4, 5, 7])
  for (const [needle, expectHit] of [
    ['COMPACT_T2_', true],
    ['COMPACT_T4_', true],
    ['COMPACT_T5_', true],
    ['COMPACT_T7_', true],
    ['KEEP_T3_', false],
    ['KEEP_T6_', false],
    ['KEEP_T1_', false],
    ['KEEP_T8_', false],
  ]) {
    const hit = executeRecall(session, { target: '@index', query: needle, context_lines: 0 })
    assert.equal(new RegExp(`\\d+: .*${needle}`).test(hit.text), expectHit, `@index ${needle}`)
  }

  const restored = sessions.prepare(session.id, {
    seed: structuredClone(session.events),
    meta: structuredClone(session.header),
    seedSource: 'persistence',
  })
  assert.deepEqual(restored.surface.nodes, session.surface.nodes)
  assert.deepEqual(restored.deriveMessages(), session.deriveMessages())
  assert.equal(tokenMeter.measure(restored).surfaceTokens, tokenMeter.measure(session).surfaceTokens)
  const restoredRecall = executeRecall(restored, { target: spanTag, query: 'COMPACT_T5_10', context_lines: 0 })
  assert.ok(restoredRecall.text.includes('COMPACT_T5_10'))
  assert.equal(executeRecall(restored, { target: spanTag, query: 'KEEP_T3_', context_lines: 0 }).returnedLines, 0)
})

test('spans[].turns skips open turn, existing summaries unless mergeSummaries, and equivalent selectors', async () => {
  const { sessions, tokenMeter, registeredTools, emitTurnStopping } = await createTestHarness()
  const session = sessions.prepare('test-turns-boundaries', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 5; t++) {
    addCompleteTurnWithTool(session, t, `bd_${t}`, 'read', bulkyNeedleOutput(t, `BOUND_${t}`))
  }

  commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, {
    from: 'turn:3', to: 'turn:3', summary: 'Pre-existing T3 checkpoint.',
  }, 1))

  session.append('turn/start', { turn: 6 })
  session.append('step/start', { turn: 6, step: 1 })

  assert.throws(
    () => planSpanCompaction(session, tokenMeter, { turns: [6], summary: 'Open only.' }, 1),
    /open turn/,
  )
  assert.throws(
    () => planSpanCompaction(session, tokenMeter, { summary: 'Neither to nor turns.' }, 1),
    /requires to or turns/,
  )
  assert.throws(
    () => planSpanCompaction(session, tokenMeter, { turns: [2], summary: '   ' }, 1),
    /non-empty string/,
  )

  const skipped = planSpanCompaction(session, tokenMeter, {
    turns: [2, 3, 4, 6],
    summary: 'Skip T3 summary and open T6.',
  }, 1)
  assert.deepEqual(skipped.resolvedTurns, [2, 3, 4])
  const skipLog = inspectSessionLog(session)
  for (const seq of skipped.compactedSeqs) {
    const ev = session.events[seq]
    assert.equal(ev.surfaceOp, 'append')
    assert.equal(ev.data?.source?.plugin === 'compact', false)
    const turns = [...resolveSurfaceNodeTurns(session, seq, skipLog).turns]
    assert.equal(turns.some((t) => t === 3 && ev.type === 'user/message' && ev.surfaceOp !== 'append'), false)
    assert.ok(turns.every((t) => t !== 6))
  }
  assert.equal(skipped.compactedSeqs.some((seq) => session.events[seq].data?.source?.plugin === 'compact'), false)

  const viaRange = planSpanCompaction(session, tokenMeter, {
    turns: ['turn:2..turn:2', '4..4'],
    to: 'turn:4',
    summary: 'Equivalent range tokens.',
  }, 1)
  const viaMixed = planSpanCompaction(session, tokenMeter, {
    turns: [2, 'turn:4'],
    summary: 'Equivalent mixed tokens.',
  }, 1)
  assert.deepEqual(viaRange.resolvedTurns, [2, 4])
  assert.deepEqual(viaMixed.resolvedTurns, [2, 4])
  assert.equal(isSameSpanTarget(viaRange, viaMixed), true)

  const dupPlan = planSpanCompaction(session, tokenMeter, {
    turns: [2, 2, '2..2', 'turn:2'],
    summary: 'Duplicate targets collapse.',
  }, 1)
  assert.deepEqual(dupPlan.resolvedTurns, [2])

  commitSpanCompaction(session, tokenMeter, skipped)
  const blob = surfaceTextBlob(session)
  assert.ok(blob.includes('Pre-existing T3 checkpoint'), 'existing T3 summary stays when mergeSummaries is not set')
  assert.ok(blob.includes('BOUND_3_') === false || blob.includes('Pre-existing T3 checkpoint'))
  const t3StillSummary = session.surface.nodes.some((seq) => {
    const ev = session.events[seq]
    return ev?.data?.source?.plugin === 'compact' && JSON.stringify(ev.data).includes('Pre-existing T3 checkpoint')
  })
  assert.equal(t3StillSummary, true)

  const merged = planSpanCompaction(session, tokenMeter, {
    turns: [2, 3, 4],
    mergeSummaries: true, now: Date.now() + 300000,
    summary: 'L1 merge including T3 checkpoint.',
  }, 1)
  assert.ok(merged.compactedSeqs.some((seq) => session.events[seq]?.data?.source?.plugin === 'compact'))

  const compactTool = registeredTools.get('context_compact')
  const ctrl = new AbortController()
  const stageSession = sessions.prepare('test-turns-stage', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 4; t++) addCompleteTurnWithTool(stageSession, t, `st_${t}`, 'read', bulkyNeedleOutput(t, `STAGE_${t}`))
  stageSession.append('turn/start', { turn: 5 })
  stageSession.append('step/start', { turn: 5, step: 1 })
  const staged = await compactTool.execute({
    spans: [{ turns: [1, '3..3'], summary: 'Staged non-contiguous 1+3.' }],
  }, { callId: 'call_turns_stage', agent: { id: 'agent-stage', session: stageSession }, signal: ctrl.signal })
  assert.ok(staged.text.includes('staged'))
  const snap = getStagedQueueSnapshot(stageSession)
  assert.equal(snap.spans.length, 1)
  assert.deepEqual(snap.spans[0].resolvedTurns, [1, 3])
  stageSession.append('step/end', { turn: 5, step: 1 })
  await emitTurnStopping({ id: 'agent-stage', session: stageSession }, 5, ctrl.signal)
  const stagedBlob = surfaceTextBlob(stageSession)
  assert.ok(stagedBlob.includes('STAGE_2_1'), 'unselected Turn 2 remains after flush')
  assert.ok(stagedBlob.includes('STAGE_4_1'), 'unselected Turn 4 remains after flush')
  assert.ok(!stagedBlob.includes('STAGE_1_1'))
  assert.ok(!stagedBlob.includes('STAGE_3_1'))
})

function surfaceToolText(session, callId) {
  const msg = session.deriveMessages().find((m) => m.source?.kind === 'tool' && m.source.callId === callId)
  return msg?.content?.[0]?.content?.[0]?.text ?? ''
}

function addPlainTurn(session, turn, { assistant = 'read the recall', endKind = 'completed', writeEnd = true } = {}) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', {
    id: `u-plain-${turn}`,
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: `plain turn ${turn}` }],
  }, { surfaceOp: 'append' })
  if (assistant != null) {
    session.append('assistant/message', {
      turn,
      step: 1,
      message: { id: `a-plain-${turn}`, role: 'assistant', content: [{ type: 'text', text: assistant }] },
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
  if (writeEnd && endKind) session.append('turn/end', { turn, reason: { kind: endKind } })
}

function addRecallTurn(session, turn, callId, target, resultText, { afterAssistant = true, endKind = 'completed', query, lineRange } = {}) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) {
    session.append('request/header', {
      header: { config: { provider: 'deepseek', model: 'deepseek-chat' } },
      reason: 'initial',
    })
    session.append('request/context', { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 100000 })
  }
  session.append('user/message', {
    id: `u-recall-${turn}`,
    role: 'user',
    source: { kind: 'human' },
    content: [{ type: 'text', text: `recall turn ${turn}` }],
  }, { surfaceOp: 'append' })
  const payload = { target }
  if (typeof query === 'string') payload.query = query
  if (Array.isArray(lineRange)) payload.line_range = lineRange
  const args = JSON.stringify(payload)
  const chunk = session.append('assistant/chunk', {
    turn, step: 1, chunk: { type: 'tool-call-delta', index: 0, id: callId, name: 'context_recall', argumentsDelta: args },
  })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: { id: `a-recall-${turn}`, role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'context_recall', arguments: args }] },
  }, { surfaceOp: 'append', sourceEventSeqs: [chunk.seq] })
  const call = session.append('tool/call', { turn, step: 1, callId, name: 'context_recall', arguments: args })
  session.append('tool/result', {
    turn,
    step: 1,
    message: {
      id: `tr-recall-${turn}`,
      role: 'user',
      source: { kind: 'tool', callId },
      content: [{ type: 'tool-result', toolCallId: callId, isError: false, content: [{ type: 'text', text: resultText }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  session.append('step/end', { turn, step: 1 })
  if (afterAssistant) {
    session.append('step/start', { turn, step: 2 })
    const reply = session.append('assistant/chunk', {
      turn, step: 2, chunk: { type: 'text-delta', index: 0, text: 'read the recall' },
    })
    session.append('assistant/message', {
      turn,
      step: 2,
      message: { id: `a-recall-${turn}-2`, role: 'assistant', content: [{ type: 'text', text: 'read the recall' }] },
    }, { surfaceOp: 'append', sourceEventSeqs: [reply.seq] })
    session.append('step/end', { turn, step: 2 })
  }
  if (endKind) session.append('turn/end', { turn, reason: { kind: endKind } })
}

function appendRecallCall(session, turn, callId, target, resultText, step = 3) {
  session.append('step/start', { turn, step })
  const args = JSON.stringify({ target })
  const chunk = session.append('assistant/chunk', {
    turn, step, chunk: { type: 'tool-call-delta', index: 0, id: callId, name: 'context_recall', argumentsDelta: args },
  })
  session.append('assistant/message', {
    turn,
    step,
    message: { id: `a-recall-${callId}`, role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'context_recall', arguments: args }] },
  }, { surfaceOp: 'append', sourceEventSeqs: [chunk.seq] })
  const call = session.append('tool/call', { turn, step, callId, name: 'context_recall', arguments: args })
  session.append('tool/result', {
    turn,
    step,
    message: {
      id: `tr-${callId}`,
      role: 'user',
      source: { kind: 'tool', callId },
      content: [{ type: 'tool-result', toolCallId: callId, isError: false, content: [{ type: 'text', text: resultText }] }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
  session.append('step/end', { turn, step })
}

test('v4.1 to:auto keeps the last 2 closed turns and backs off to a non-empty span', async () => {
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-v41-auto-keep2', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 5; t++) addCompleteTurnWithTool(session, t, `keep_${t}`, 'read', `KEEP_${t} ${'x'.repeat(1500)}`)
  session.append('turn/start', { turn: 6 })
  const plan = planSpanCompaction(session, tokenMeter, { from: 'auto', to: 'auto', summary: 'keep two closed turns.' }, 1)
  assert.equal(plan.resolvedFrom, 'turn:1')
  assert.equal(plan.resolvedTo, 'turn:3')
  assert.ok(plan.resolvedTurns.includes(1) && plan.resolvedTurns.includes(3))
  assert.ok(!plan.resolvedTurns.includes(4) && !plan.resolvedTurns.includes(5))
  const latest = planSpanCompaction(session, tokenMeter, { from: 'auto', to: 'latest', summary: 'latest still reaches the last closed turn.' }, 1)
  assert.equal(latest.resolvedTo, 'turn:5')
  const late = planSpanCompaction(session, tokenMeter, { from: 'turn:5', to: 'auto', summary: 'explicit late from still compacts.' }, 1)
  assert.equal(late.resolvedTo, 'turn:5')

  const one = sessions.prepare('test-v41-auto-one', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(one, 1, 'only_1', 'read', `ONLY ${'y'.repeat(1500)}`)
  one.append('turn/start', { turn: 2 })
  const single = planSpanCompaction(one, tokenMeter, { from: 'auto', to: 'auto', summary: 'single closed turn still compacts.' }, 1)
  assert.equal(single.resolvedFrom, 'turn:1')
  assert.equal(single.resolvedTo, 'turn:1')

  const two = sessions.prepare('test-v41-auto-two', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(two, 1, 'two_1', 'read', `A ${'y'.repeat(1500)}`)
  addCompleteTurnWithTool(two, 2, 'two_2', 'read', `B ${'y'.repeat(1500)}`)
  two.append('turn/start', { turn: 3 })
  const backed = planSpanCompaction(two, tokenMeter, { from: 'auto', to: 'auto', summary: 'backoff keep 1.' }, 1)
  assert.equal(backed.resolvedTo, 'turn:1')
  assert.ok(!backed.resolvedTurns.includes(2))
})

test('v4.1 open: and @auto tail survive a long files/ids list', () => {
  const events = []
  const push = (type, data) => {
    const ev = { seq: events.length, type, data }
    events.push(ev)
    return ev
  }
  push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'ship v4.1' }] })
  const calls = []
  for (let i = 0; i < 30; i++) {
    calls.push({
      type: 'tool-call',
      id: `id_${i}_${'abc'.repeat(8)}`,
      name: 'write',
      arguments: JSON.stringify({ file_path: `C:/proj/pkg/module_${i}_${'x'.repeat(40)}.js` }),
    })
  }
  push('assistant/message', {
    message: {
      content: [
        ...calls,
        { type: 'text', text: '改完了。\n下一步：要不要保留最近两轮？' },
      ],
    },
  })
  const session = { events, surface: { nodes: events.map((ev) => ev.seq) } }
  const digest = buildAutoSpanDigest(session, { eventTurnMap: new Map(events.map((ev) => [ev.seq, 1])) }, events.map((ev) => ev.seq))
  assert.ok(digest.includes('open:'))
  assert.ok(digest.includes('要不要保留最近两轮'))
  const withTail = limitAutoSummary(`${digest} | TAIL_KEEP_ME`, 150)
  assert.ok(withTail.includes('要不要保留最近两轮'))
  assert.ok(withTail.includes('TAIL_KEEP_ME'))
  assert.ok(Array.from(withTail).length <= 300)
  assert.ok(!withTail.includes('module_29_'), 'long files list is the part that shrinks')
})

test('v4.1 evicts read context_recall results without a nested @call and collapses thinking', async () => {
  const { sessions, tokenMeter, emitTurnStopping } = await createTestHarness()
  const big = Array.from({ length: 700 }, (_, i) => `RECALL_LINE_${i}: KEEP_ME_NOT ${'Q'.repeat(48)}`).join('\n')
  const session = sessions.prepare('test-v41-recall-evict', { meta: { cwd: TEST_CWD } })
  addRecallTurn(session, 1, 'call_recall_big', '@span:S1-9', big)
  const resultSeq = session.events.findLast((ev) => ev?.type === 'tool/result')?.seq
  assert.ok(tokenMeter.measure(session).nodes.find((n) => n.seq === resultSeq).tokens >= 2000)
  await emitTurnStopping({ id: 'agent-recall', session }, 1, new AbortController().signal)
  assert.ok(surfaceToolText(session, 'call_recall_big').includes('KEEP_ME_NOT'), 'turn T completion is not the TTL')
  addPlainTurn(session, 2, { writeEnd: false })
  await emitTurnStopping({ id: 'agent-recall', session }, 2, new AbortController().signal)
  const evicted = surfaceToolText(session, 'call_recall_big')
  assert.equal(evicted, '[Compact-Recall-Evicted] context_recall({ target: "@span:S1-9" })')
  assert.ok(!evicted.includes('[recall:'))
  assert.ok(!evicted.includes('@call:'))
  assert.ok(!evicted.includes('KEEP_ME_NOT'))
  const original = session.events.find((ev) => ev?.type === 'tool/result' && ev.surfaceOp === 'append' && ev.data?.message?.source?.callId === 'call_recall_big')
  assert.ok(JSON.stringify(original?.data ?? '').includes('KEEP_ME_NOT'))
  assert.ok(executeRecall(session, { target: '@call:call_recall_big', query: 'KEEP_ME_NOT', context_lines: 0 }).text.includes('KEEP_ME_NOT'))

  const direct = sessions.prepare('test-v41-recall-direct-call', { meta: { cwd: TEST_CWD } })
  addRecallTurn(direct, 1, 'call_recall_direct', '@call:original_tool', big)
  addPlainTurn(direct, 2, { writeEnd: false })
  await emitTurnStopping({ id: 'agent-recall-direct', session: direct }, 2, new AbortController().signal)
  const pointed = surfaceToolText(direct, 'call_recall_direct')
  assert.equal(pointed, '[Compact-Recall-Evicted] context_recall({ target: "@call:original_tool" })')
  assert.ok(!pointed.includes('@call:call_recall_direct'))
  assert.ok(!pointed.includes('[recall:'))

  for (const kind of ['aborted', 'error', 'blocked']) {
    const held = sessions.prepare(`test-v41-recall-${kind}`, { meta: { cwd: TEST_CWD } })
    addRecallTurn(held, 1, `call_recall_${kind}`, '@span:S4-5', `${kind}_MARKER\n${big}`, { afterAssistant: false, endKind: kind })
    await emitTurnStopping({ id: `agent-${kind}`, session: held }, 1, new AbortController().signal)
    await new Promise((resolve) => queueMicrotask(resolve))
    const text = surfaceToolText(held, `call_recall_${kind}`)
    assert.ok(text.includes(`${kind}_MARKER`), `${kind} before assistant read must stay`)
    assert.ok(!text.includes('[Compact-Recall-Evicted]'))
  }

  const readThenAbort = sessions.prepare('test-v41-recall-read-abort', { meta: { cwd: TEST_CWD } })
  addRecallTurn(readThenAbort, 1, 'call_recall_read_abort', '@span:S8-8', big, { afterAssistant: true, endKind: 'aborted' })
  await emitTurnStopping({ id: 'agent-read-abort', session: readThenAbort }, 1, new AbortController().signal)
  assert.ok(surfaceToolText(readThenAbort, 'call_recall_read_abort').includes('RECALL_LINE_0'))
  assert.ok(!surfaceToolText(readThenAbort, 'call_recall_read_abort').includes('[Compact-Recall-Evicted]'))

  const completedUnread = sessions.prepare('test-v41-recall-completed', { meta: { cwd: TEST_CWD } })
  addRecallTurn(completedUnread, 1, 'call_recall_completed', '@span:S2-2', big, { afterAssistant: false, endKind: 'completed' })
  await emitTurnStopping({ id: 'agent-completed', session: completedUnread }, 1, new AbortController().signal)
  assert.ok(surfaceToolText(completedUnread, 'call_recall_completed').includes('RECALL_LINE_0'))
  assert.ok(!surfaceToolText(completedUnread, 'call_recall_completed').includes('[Compact-Recall-Evicted]'))

  const small = sessions.prepare('test-v41-recall-small', { meta: { cwd: TEST_CWD } })
  addRecallTurn(small, 1, 'call_recall_small', '@span:S1-1', 'tiny recall body')
  await emitTurnStopping({ id: 'agent-small', session: small }, 1, new AbortController().signal)
  assert.equal(surfaceToolText(small, 'call_recall_small'), 'tiny recall body')

  const thinking = sessions.prepare('test-v41-thinking', { meta: { cwd: TEST_CWD } })
  thinking.append('turn/start', { turn: 1 })
  thinking.append('user/message', {
    id: 'u-think', role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'hi' }],
  }, { surfaceOp: 'append' })
  const body = `${'think '.repeat(40)}\nsecret_thought_zzz buried`
  thinking.append('assistant/message', {
    turn: 1,
    message: {
      id: 'a-think',
      role: 'assistant',
      content: [{ type: 'reasoning', text: body }, { type: 'text', text: 'visible answer' }],
    },
  }, { surfaceOp: 'append' })
  thinking.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const collapsed = executeRecall(thinking, { target: '@turn:1' })
  const block = collapsed.text.match(/<thinking>[\s\S]*?<\/thinking>/)?.[0]
  assert.ok(block && !block.includes('\n'))
  assert.ok(collapsed.text.includes('visible answer'))
  assert.ok(!collapsed.text.includes('secret_thought_zzz'))
  const full = executeRecall(thinking, { target: '@turn:1', query: 'thinking', context_lines: 1 })
  assert.ok(full.text.includes('secret_thought_zzz'))

  // mergeSummaries with from:"turn:1" anchors to first summary checkpoint even when raw turn 1 is gone
  const epochMix = sessions.prepare('test-v41-epoch-mix', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 4; t++) {
    addCompleteTurnWithTool(epochMix, t, `call_em_${t}`, 'read', `EM_${t} ${'Z'.repeat(1600)}`)
  }
  commitSpanCompaction(epochMix, tokenMeter, planSpanCompaction(epochMix, tokenMeter, {
    from: 'turn:1', to: 'turn:2', summary: 'Summary 1..2',
  }, 1))
  const mergePlan = planSpanCompaction(epochMix, tokenMeter, {
    from: 'turn:1', to: 'turn:4', mergeSummaries: true, summary: 'Unified L1 Epoch 1..4', now: Date.now() + 300000,
  }, 1)
  commitSpanCompaction(epochMix, tokenMeter, { ...mergePlan, now: Date.now() + 300000 })
  const surfaceSummaries = epochMix.surface.nodes.map((seq) => epochMix.events[seq]).filter((ev) => ev?.type === 'user/message' && ev.surfaceOp !== 'append')
  assert.equal(surfaceSummaries.length, 1, 'from:turn:1 with mergeSummaries must swallow prior summary prefix into a single L1 node')
  assert.ok(!surfaceSummaries[0].data.content.map((b) => b.text).join('\n').includes('Summary 1..2'), 'merged L1 must not duplicate old summary text in carried')
})

test('read-ack TTL folds each old large recall on the next normal turn', async () => {
  const { sessions, emitTurnStopping } = await createTestHarness()
  const big = Array.from({ length: 700 }, (_, i) => `RECALL_LINE_${i}: KEEP_ME_NOT ${'Q'.repeat(48)}`).join('\n')
  const stop = async (session, turn) => {
    await emitTurnStopping({ id: 'agent-ack', session }, turn, new AbortController().signal)
  }

  for (const kind of ['aborted', 'error', 'blocked']) {
    const held = sessions.prepare(`ack-${kind}`, { meta: { cwd: TEST_CWD } })
    addRecallTurn(held, 1, `call_${kind}`, '@span:S4-5', `${kind}_MARKER\n${big}`, { afterAssistant: true, endKind: kind })
    await stop(held, 1)
    assert.ok(surfaceToolText(held, `call_${kind}`).includes(`${kind}_MARKER`), `${kind} assistant is not a read`)
    addPlainTurn(held, 2, { assistant: null, writeEnd: false })
    await stop(held, 2)
    assert.ok(!surfaceToolText(held, `call_${kind}`).includes('[Compact-Recall-Evicted]'), `${kind} plus a turn with no assistant stays`)
    addPlainTurn(held, 3, { writeEnd: false })
    await stop(held, 3)
    assert.equal(surfaceToolText(held, `call_${kind}`), `[Compact-Recall-Evicted] context_recall({ target: "@span:S4-5" })`)
  }

  const paired = sessions.prepare('ack-multi', { meta: { cwd: TEST_CWD } })
  addRecallTurn(paired, 1, 'call_a', '@span:S1-1', `A_MARKER\n${big}`, { afterAssistant: true, endKind: null })
  appendRecallCall(paired, 1, 'call_b', '@span:S2-2', `B_MARKER\n${big}`)
  paired.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  addPlainTurn(paired, 2, { assistant: null, writeEnd: false })
  assert.equal(paired.events.some((ev) => ev?.type === 'turn/end' && ev.data?.turn === 2), false)
  await stop(paired, 2)
  assert.equal(surfaceToolText(paired, 'call_a'), '[Compact-Recall-Evicted] context_recall({ target: "@span:S1-1" })', 'zero-second T+1 stop folds the read recall before turn/end')
  assert.ok(surfaceToolText(paired, 'call_b').includes('B_MARKER'), 'the ack between the two recalls does not fold the later one')
  addPlainTurn(paired, 3, { writeEnd: false })
  await stop(paired, 3)
  assert.equal(surfaceToolText(paired, 'call_b'), '[Compact-Recall-Evicted] context_recall({ target: "@span:S2-2" })')

  const newer = sessions.prepare('ack-newer', { meta: { cwd: TEST_CWD } })
  addRecallTurn(newer, 1, 'call_old', '@span:S1-1', `OLD_MARKER\n${big}`)
  addRecallTurn(newer, 2, 'call_new', '@span:S2-2', `NEW_MARKER\n${big}`, { endKind: null })
  await stop(newer, 2)
  assert.equal(surfaceToolText(newer, 'call_old'), '[Compact-Recall-Evicted] context_recall({ target: "@span:S1-1" })')
  assert.ok(surfaceToolText(newer, 'call_new').includes('NEW_MARKER'), 'a recall in the closing turn waits for its own next turn')
  addPlainTurn(newer, 3, { writeEnd: false })
  await stop(newer, 3)
  assert.equal(surfaceToolText(newer, 'call_new'), '[Compact-Recall-Evicted] context_recall({ target: "@span:S2-2" })')

  const located = sessions.prepare('ack-query', { meta: { cwd: TEST_CWD } })
  addRecallTurn(located, 1, 'call_q', '@span:S9-9', big, { query: 'pin', lineRange: [2, 4] })
  addPlainTurn(located, 2, { writeEnd: false })
  await stop(located, 2)
  const stub = surfaceToolText(located, 'call_q')
  assert.equal(stub, '[Compact-Recall-Evicted] context_recall({ target: "@span:S9-9", query: "pin", line_range: [2,4] })')
  assert.ok(!stub.includes('@call:call_q'))
  assert.ok(!stub.includes('[recall:'))
  const small = sessions.prepare('ack-short-query', { meta: { cwd: TEST_CWD } })
  addRecallTurn(small, 1, 'call_short', '@span:S1-1', 'tiny precise row', { query: 'pin', lineRange: [1, 1] })
  addPlainTurn(small, 2, { writeEnd: false })
  await stop(small, 2)
  assert.equal(surfaceToolText(small, 'call_short'), 'tiny precise row')

  const thinking = sessions.prepare('ack-thinking', { meta: { cwd: TEST_CWD } })
  thinking.append('turn/start', { turn: 1 })
  thinking.append('user/message', {
    id: 'u-ack-think', role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'hi' }],
  }, { surfaceOp: 'append' })
  const body = `${'think '.repeat(40)}\nsecret_thought_zzz buried`
  thinking.append('assistant/message', {
    turn: 1,
    message: { id: 'a-ack-think', role: 'assistant', content: [{ type: 'reasoning', text: body }, { type: 'text', text: 'visible answer' }] },
  }, { surfaceOp: 'append' })
  thinking.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const collapsed = executeRecall(thinking, { target: '@turn:1' })
  assert.ok(!collapsed.text.includes('secret_thought_zzz'))
  assert.ok(executeRecall(thinking, { target: '@turn:1', query: 'thinking', context_lines: 1 }).text.includes('secret_thought_zzz'))
})

test('R2: manual context_compact of an already compacted span returns success no-op', async () => {
  const { sessions, tokenMeter, registeredTools } = await createTestHarness()
  const session = sessions.prepare('test-r2-noop', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(session, 1, 'call_r2', 'read', `R2 ${'Q'.repeat(2000)}`)
  session.append('turn/start', { turn: 2 })
  commitSpanCompaction(session, tokenMeter, planSpanCompaction(session, tokenMeter, { from: 'turn:1', to: 'turn:1', summary: 'R2 summary kept.' }, 1))
  const out = await registeredTools.get('context_compact').execute({
    spans: [{ from: 'turn:1', to: 'turn:1', summary: 'R2 summary again.' }],
  }, { callId: 'call_r2_again', agent: { id: 'agent-r2', session }, signal: new AbortController().signal, concludeTurn() {} })
  assert.match(out.text, /already compacted/)
  assert.doesNotMatch(out.text, /Error|failed/i)
})

test('v3.7 buildSpanPlan origin headers, parseAutoSummary pipe syntax, carriedSummaryBlock inheritance and plan.summary parity', async () => {
  const { parseAutoSummary } = await import('../lib/index.js')
  assert.deepEqual(parseAutoSummary('@auto | 主模型判断 | 含竖线'), { auto: true, tail: '主模型判断 | 含竖线' })
  assert.deepEqual(parseAutoSummary('@auto|紧凑写法'), { auto: true, tail: '紧凑写法' })
  assert.deepEqual(parseAutoSummary('@auto |  '), { auto: true, tail: '' })
  assert.deepEqual(parseAutoSummary('@auto root cause'), { auto: true, tail: 'root cause' })
  assert.deepEqual(parseAutoSummary('普通主模型摘要'), { auto: false, tail: '' })

  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-v37-origins', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 4; t++) {
    addCompleteTurnWithTool(session, t, `v37_${t}`, 'read', `V37_${t} ${'payload '.repeat(350)}`)
  }
  session.append('turn/start', { turn: 5 })

  const mainPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:1', summary: '主模型手写摘要结论。', topics: ['gateway'],
  }, 1, { topicIndexing: true })
  assert.match(mainPlan.summaryBlocks[0].text, /^\[Compact turns:1(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:gateway origin:main\] 主模型手写摘要结论。 \[recall: @span:/)
  assert.equal(mainPlan.summary, '主模型手写摘要结论。')

  const autoPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:1', summary: '@auto', topics: ['gateway'],
  }, 1, { topicIndexing: true })
  assert.match(autoPlan.summaryBlocks[0].text, /^\[Compact turns:1(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:gateway origin:auto\] /)

  const longMainJudge = `保留结论 A | 保留分支 B | ${'架构约束'.repeat(90)}`
  const mixedPipePlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:1', summary: `@auto | ${longMainJudge}`, topics: ['gateway'],
  }, 1, { topicIndexing: true })
  assert.match(mixedPipePlan.summaryBlocks[0].text, /^\[Compact turns:1(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:gateway origin:mixed\] \[Main\] 保留结论 A \| 保留分支 B \| /)
  assert.ok(!mixedPipePlan.summaryBlocks[0].text.includes('[Main] | '), 'leading pipe must be stripped from auto.tail')
  assert.ok(mixedPipePlan.summary.includes(`[Main] ${longMainJudge} [/Main]`), 'plan.summary must not undergo secondary truncation')
  assert.ok(mixedPipePlan.summaryBlocks[0].text.includes(`[Main] ${longMainJudge} [/Main]`))

  const compactPipePlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:1', summary: '@auto|紧凑写法判断', topics: ['gateway'],
  }, 1, { topicIndexing: true })
  assert.match(compactPipePlan.summaryBlocks[0].text, /^\[Compact turns:1(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:gateway origin:mixed\] \[Main\] 紧凑写法判断 \[\/Main\] /)

  const mergeMixedPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:2', summary: '@auto | 归并主判断 | 细节', mergeSummaries: true, now: Date.now() + 300001, topics: ['gateway'],
  }, 1, { topicIndexing: true })
  assert.match(mergeMixedPlan.summaryBlocks[0].text, /^\[Compact turns:1\.\.2(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:gateway origin:mixed\] \[Main\] 归并主判断 \| 细节 \[\/Main\]\n\[epoch L1 · /)
  assert.ok(mergeMixedPlan.summary.startsWith('[Main] 归并主判断 | 细节 [/Main]\n'))

  plantSummaryCheckpoint(
    session,
    2,
    2,
    '<compacted-summary>\n[Compact turns:2] Legacy v3.6 main summary [recall: @span:S1-2 turns:2]\n[Compact turns:2 origin:auto] [Auto T2] ask: auto part | concl: ok [recall: @span:S3-4 turns:2]\n</compacted-summary>',
  )
  const carryPlan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:3', summary: 'Outer T1-T3 summary.', topics: ['context-compact'],
  }, 1, { topicIndexing: true })
  const carriedLine = carryPlan.summaryBlocks[0].text.split('\n')[0]
  assert.match(carriedLine, /^\[Compact carried turns:2 topics:[a-z0-9,-]+ origin:mixed(?: at:\d{4}-\d{2}-\d{2} \d{2}:\d{2})?\] /, carriedLine)

  // Two-pass planSpanCompaction -> commitSpanCompaction must preserve origin:auto and origin:mixed on committed surface checkpoints
  const autoCommitSess = sessions.prepare('test-v37-commit-origin-auto', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(autoCommitSess, 1, 'v37_ca_1', 'read', `CA1 ${'payload '.repeat(350)}`)
  autoCommitSess.append('turn/start', { turn: 2 })
  const plannedAuto = planSpanCompaction(autoCommitSess, tokenMeter, { turns: [1], summary: '@auto' }, 1, { topicIndexing: true })
  assert.equal(plannedAuto.origin, 'auto')
  const committedAuto = commitSpanCompaction(autoCommitSess, tokenMeter, plannedAuto, { topicIndexing: true })
  const autoCpText = autoCommitSess.events[committedAuto.replaceEventSeq].data.content.map((b) => b.text).join('\n')
  assert.match(autoCpText, /\[Compact turns:1\b[^\]]*\borigin:auto\]/, autoCpText)

  const mixedCommitSess = sessions.prepare('test-v37-commit-origin-mixed', { meta: { cwd: TEST_CWD } })
  addCompleteTurnWithTool(mixedCommitSess, 1, 'v37_cm_1', 'read', `CM1 ${'payload '.repeat(350)}`)
  mixedCommitSess.append('turn/start', { turn: 2 })
  const plannedMixed = planSpanCompaction(mixedCommitSess, tokenMeter, { turns: [1], summary: '@auto | 主模型关键结论' }, 1, { topicIndexing: true })
  assert.equal(plannedMixed.origin, 'mixed')
  const committedMixed = commitSpanCompaction(mixedCommitSess, tokenMeter, plannedMixed, { topicIndexing: true })
  const mixedCpText = mixedCommitSess.events[committedMixed.replaceEventSeq].data.content.map((b) => b.text).join('\n')
  assert.match(mixedCpText, /\[Compact turns:1\b[^\]]*\borigin:mixed\]/, mixedCpText)
  assert.ok(mixedCpText.includes('[Main] 主模型关键结论 [/Main]'), mixedCpText)
})

test('v3.7 limitAutoSummary proportional conservation prevents fix/open from starving ask/concl/files', () => {
  const manyFiles = Array.from({ length: 15 }, (_, i) => `src/module_${i}.js`).join(', ')
  const hugeFix = `不要用旧配置 ${'甲'.repeat(240)} ; 第二条纠正 ${'乙'.repeat(240)}`
  const hugeOpen = `下一步：验证 router.js ${'丙'.repeat(240)} ; 第二个待办 ${'丁'.repeat(240)}`
  const raw = `[Auto T1..3] ask: 重构压缩管线并保留主干 | concl: 已完成模块A改造 | pipeline: none | files: ${manyFiles} | ids: c1, c2, c3 | fails: none | fix: ${hugeFix} | open: ${hugeOpen} | KEEP_TAIL_100`
  const out = limitAutoSummary(raw, 200)
  assert.ok(Array.from(out).length <= 400, `len=${Array.from(out).length}`)
  assert.ok(out.includes('KEEP_TAIL_100'), 'tail must be 100% preserved')
  assert.ok(out.includes('ask: 重构压缩管线并保留主干'), `ask must survive: ${out}`)
  assert.ok(out.includes('concl: 已完成模块A改造'), `concl must survive: ${out}`)
  assert.ok(out.includes('files: src/module_0.js'), `leading file must survive: ${out}`)
  assert.ok(!out.includes('src/module_14.js'), 'trailing files must shrink')
  assert.ok(out.includes('fix: 不要用旧配置'), `fix first clause must survive: ${out}`)
  assert.ok(out.includes('open: 下一步：验证 router.js'), `open first clause must survive: ${out}`)
  const fixOpenJoined = out.split(' | ').filter((p) => /^(?:fix|open):/.test(p)).join(' | ')
  assert.ok(Array.from(fixOpenJoined).length <= 96, `fix+open exceeded 25% cap: ${Array.from(fixOpenJoined).length}`)
})

test('v3.7 coalesce.js multi-segment carried bucketing, multi-line mainLines preservation and Phase 1 main protection', async () => {
  const { renderL1, coalesceSummaryBlocks } = await import('../lib/coalesce.js')
  const multiSegBlock = {
    text: [
      '<compacted-summary>',
      '[Compact carried turns:1 origin:auto] [Compact turns:1] 历史旧主模型结论，不能被外层auto污染 [recall: @span:S1-2 turns:1]',
      '[Compact turns:2 origin:auto] [Auto T2] ask: 机械任务 | concl: 机械结论 [recall: @span:S3-4 turns:2]',
      '[Compact turns:3 origin:main] 主模型第一段详细架构。',
      '主模型第二段独立段落。 [recall: @span:S5-6 turns:3]',
      '[Compact turns:4 origin:mixed] [Main] 混合主判断 [/Main] [Auto T4] ask: 混合机械行 | concl: ok [recall: @span:S7-8 turns:4]',
      '</compacted-summary>',
    ].join('\n'),
    spanStart: 1,
    spanEnd: 8,
    turns: '1..4',
    recallTags: ['[recall: @span:S1-2 turns:1]', '[recall: @span:S3-4 turns:2]', '[recall: @span:S5-6 turns:3]', '[recall: @span:S7-8 turns:4]'],
  }

  const mainOnlyL1 = renderL1([multiSegBlock], '1..4', 0, Infinity)
  assert.match(mainOnlyL1, /\[epoch L1 · turns 1\.\.4 · 1 blocks · origin:mixed\]/)
  assert.ok(mainOnlyL1.includes('历史旧主模型结论，不能被外层auto污染'), 'legacy non-carried main block must not inherit outer carried origin:auto')
  assert.ok(mainOnlyL1.includes('主模型第一段详细架构。\n主模型第二段独立段落。'), 'multi-line main prose must not be flattened into one line')
  assert.ok(mainOnlyL1.includes('混合主判断'), '[Main]...[/Main] must land in mainLines')
  assert.ok(!mainOnlyL1.includes('[Auto T2] ask:'), 'origin:auto line must be trimmed when autoBudget=0')
  assert.ok(!mainOnlyL1.includes('[Auto T4] ask:'), 'mixed auto remainder must be trimmed when autoBudget=0')

  const standaloneAutoL1 = renderL1([{
    text: '<compacted-summary>\n[Compact turns:5 origin:auto]\n## 决定与纠正\n不要重启服务\n## 经过\n（无）\n[recall: @span:S9-10 turns:5]\n</compacted-summary>',
    spanStart: 9,
    spanEnd: 10,
    turns: '5',
    recallTags: ['[recall: @span:S9-10 turns:5]'],
  }], '5')
  assert.match(standaloneAutoL1, /\[epoch L1 · turns 5 · 1 blocks · origin:auto\]/)
  assert.ok(standaloneAutoL1.includes('不要重启服务'))

  const mixedBlocks = [
    { text: '<compacted-summary>\n[Compact turns:1 origin:main] 核心主模型架构设计A。\n保留第二行细节A。 [recall: @span:S1-2]\n</compacted-summary>', spanStart: 1, spanEnd: 2, turns: '1' },
    { text: `<compacted-summary>\n[Compact turns:2 origin:auto] [Auto T2] ask: big2 | concl: ${'a'.repeat(3000)} [recall: @span:S3-4]\n</compacted-summary>`, spanStart: 3, spanEnd: 4, turns: '2' },
    { text: `<compacted-summary>\n[Compact turns:3 origin:auto] [Auto T3] ask: big3 | concl: ${'b'.repeat(3000)} [recall: @span:S5-6]\n</compacted-summary>`, spanStart: 5, spanEnd: 6, turns: '3' },
    { text: '<compacted-summary>\n[Compact turns:4 origin:main] 核心主模型架构设计B。 [recall: @span:S7-8]\n</compacted-summary>', spanStart: 7, spanEnd: 8, turns: '4' },
    { text: `<compacted-summary>\n[Compact turns:5 origin:auto] [Auto T5] ask: big5 | concl: ${'c'.repeat(3000)} [recall: @span:S9-10]\n</compacted-summary>`, spanStart: 9, spanEnd: 10, turns: '5' },
    { text: '<compacted-summary>\n[Compact turns:6 origin:main] tail6 [recall: @span:S11-12]\n</compacted-summary>', spanStart: 11, spanEnd: 12, turns: '6' },
    { text: '<compacted-summary>\n[Compact turns:7 origin:main] tail7 [recall: @span:S13-14]\n</compacted-summary>', spanStart: 13, spanEnd: 14, turns: '7' },
  ]
  const coalesced = coalesceSummaryBlocks(mixedBlocks, { maxBlocks: 4, maxTokens: 900, keepL0: 2 })
  const mergedText = coalesced.blocks.map((b) => b.text).join('\n\n')
  assert.equal(coalesced.tagParity, true)
  assert.ok(Math.ceil(mergedText.length / 4) <= 900)
  assert.ok(mergedText.includes('核心主模型架构设计A。\n保留第二行细节A。'), 'Phase 1 must preserve mainLines 100% verbatim')
  assert.ok(mergedText.includes('核心主模型架构设计B。'), 'Phase 1 must preserve all mainLines before trimming')
  assert.ok(!mergedText.includes('a'.repeat(500)), 'huge autoLines must yield budget to mainLines')

  // Historical mis-tagged origin:main with [Auto T...] ask: or truncated fix:/open: recovers as origin:auto
  const mistaggedL1 = renderL1([
    { text: '<compacted-summary>\n[Compact turns:1..2 origin:main] [Auto T1..2] ask: 历史误标 | concl: ok [recall: @span:S1-4]\n</compacted-summary>', spanStart: 1, spanEnd: 4, turns: '1..2' },
    { text: '<compacted-summary>\n[Compact turns:3..4 origin:main] fix: 历史截断 | open: 继续？ [recall: @span:S5-8]\n</compacted-summary>', spanStart: 5, spanEnd: 8, turns: '3..4' },
  ], '1..4', 0, Infinity)
  assert.match(mistaggedL1, /\[epoch L1 · turns 1\.\.4 · 2 blocks · origin:auto\]/, mistaggedL1)
  assert.ok(!mistaggedL1.includes('历史误标') && !mistaggedL1.includes('历史截断'), 'recovered mistagged auto lines must obey autoBudget=0')
})

test('v3.7 salience.js & buildAutoSpanDigest anti-pollution, fence stripping, chitchat filter, causal resolution and AGY write tools', async () => {
  const {
    collectSalience,
    isNonHumanUserEvent,
    stripInjectedSystemBlocks,
    stripFencedCodeBlocks,
    isPureQuestionWithoutRule,
  } = await import('../lib/salience.js')

  assert.equal(isNonHumanUserEvent({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' } } }), false)
  assert.equal(isNonHumanUserEvent({ type: 'user/message', data: { source: { kind: 'user' } } }), false)
  assert.equal(isNonHumanUserEvent({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'plugin' } } }), true)
  assert.equal(isNonHumanUserEvent({ type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'runtime-context' } } }), true)
  assert.equal(isNonHumanUserEvent({ type: 'user/message', surfaceOp: { op: 'replace', start: 0, end: 1 }, data: {} }), true)

  const injectedRaw = [
    '<RULE[user_global]>\n内部规则\n</RULE[user_global]>',
    '<SYSTEM_MESSAGE>\nhook info\n</SYSTEM_MESSAGE>',
    'Delegated task metadata:\nwriteScope: ["dsh-context-compact"]\nDo not write outside writeScope.',
    'Current runtime context.',
    '真正的用户需求：优化 parser.js',
  ].join('\n')
  assert.equal(stripInjectedSystemBlocks(injectedRaw), '真正的用户需求：优化 parser.js')

  const fenced = '前文说明\n```js\n// TODO: 代码块内部不应提取\nconst x = 1\n```\n下一步：检查 `parser.js`？'
  const dropped = stripFencedCodeBlocks(fenced, { mode: 'drop' })
  assert.ok(!dropped.includes('代码块内部不应提取'))
  assert.ok(dropped.includes('下一步：检查 `parser.js`？'))

  assert.equal(isPureQuestionWithoutRule('这样可以修正一下吗？'), true)
  assert.equal(isPureQuestionWithoutRule('不要重启服务？'), false)
  const sal1 = collectSalience([
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '改好了。' }] } } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '好，继续' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '这个区别和级别特别容易识别' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '是不是可以修正一下？' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '别改旧接口，改用新参数' }] } },
  ])
  assert.deepEqual(sal1.corrections, ['别改旧接口，改用新参数'])

  const sal2 = collectSalience([
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [{
            type: 'text',
            text: [
              '```md\nTODO: 围栏内假待办\n```',
              '### 待确认：',
              '接下来要不要先歇会儿，或者聊点别的？',
              '下一步：修改 salience.js',
              '下一步：跑一下单测 --test',
              '下一步：调整 config.json 配置',
            ].join('\n'),
          }],
        },
      },
    },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '好的，开始改吧' }] } },
    { type: 'tool/call', data: { callId: 'c_err', name: 'write_file', arguments: JSON.stringify({ Path: 'C:/repo/config.json' }) } },
    { type: 'tool/result', data: { isError: true, message: { source: { callId: 'c_err' }, content: [{ type: 'text', text: '[exit code: 1] permission denied' }] } } },
    { type: 'tool/call', data: { callId: 'c_ok', name: 'edit_file', arguments: JSON.stringify({ Path: 'C:/repo/lib/salience.js' }) } },
    { type: 'tool/result', data: { message: { source: { callId: 'c_ok' }, content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'tool/call', data: { callId: 'c_tfail', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'node --test' }) } },
    { type: 'tool/result', data: { message: { source: { callId: 'c_tfail' }, content: [{ type: 'text', text: '[exit code: 1] fail 2' }] } } },
    { type: 'tool/call', data: { callId: 'c_tok', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'node --test' }) } },
    { type: 'tool/result', data: { message: { source: { callId: 'c_tok' }, content: [{ type: 'text', text: 'pass 10, fail 0, exit code: 0' }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '要不要额外加一个调试开关？' }] } } },
    { type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '<SYSTEM_MESSAGE>\nhook\n</SYSTEM_MESSAGE>\nCurrent runtime context.' }] } },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '先不用' }] } },
  ])
  assert.deepEqual(sal2.openItems, ['下一步：调整 config.json 配置'])

  const agyEvents = [
    { seq: 0, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: '插件噪声不应进入ask' }] } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '<RULE[r1]>\n规则\n</RULE[r1]>\n请升级压缩引擎\n不要用正则硬切\n改用状态机解析\n不要丢失主模型摘要' }] } },
    {
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: {
          content: [
            { type: 'tool-call', id: 'w1', name: 'write_file', arguments: JSON.stringify({ Path: 'C:/repo/a.js' }) },
            { type: 'tool-call', id: 'w2', name: 'edit_file', arguments: JSON.stringify({ Path: 'C:/repo/b.js' }) },
            { type: 'tool-call', id: 'w3', name: 'replace_file_content', arguments: JSON.stringify({ TargetFile: 'C:/repo/c.js' }) },
            { type: 'tool-call', id: 'w4', name: 'multi_replace_file_content', arguments: JSON.stringify({ TargetFile: 'C:/repo/d.js' }) },
            { type: 'text', text: '四个文件已更新完成。' },
          ],
        },
      },
    },
  ]
  const agySession = { events: agyEvents, surface: { nodes: [0, 1, 2] } }
  const agyDigest = buildAutoSpanDigest(agySession, { eventTurnMap: new Map([[0, 1], [1, 1], [2, 1]]) }, [0, 1, 2])
  assert.ok(!agyDigest.includes('插件噪声不应进入ask'))
  assert.ok(!agyDigest.includes('RULE[r1]'))
  for (const f of ['C:/repo/a.js', 'C:/repo/b.js', 'C:/repo/c.js', 'C:/repo/d.js']) {
    assert.ok(agyDigest.includes(f), `AGY write file missing: ${f}`)
  }
  assert.ok(agyDigest.includes('请升级压缩引擎'))
  assert.ok(agyDigest.includes('改用状态机解析'))
  assert.ok(agyDigest.includes('不要丢失主模型摘要'))
  assert.ok(!agyDigest.includes('不要用正则硬切'), 'buildAutoSpanDigest fix: should keep only slice(-2) corrections')
})

test('v3.7 P2 regressions: mixed pass/fail --test causal resolution, same-line dual-header origin, and coalesce Phase 2', async () => {
  const { collectSalience } = await import('../lib/salience.js')
  const { coalesceSummaryBlocks } = await import('../lib/coalesce.js')

  // 1. salience.js: `node --experimental-vm-modules --test` mixed pass/fail without `[exit code]` must not resolve; fail 0 resolves
  const mixedFailEvents = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '下一步：跑一下单测 --test' }] } } },
    { type: 'tool/call', data: { callId: 'c_vm_fail', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'node --experimental-vm-modules --test' }) } },
    { type: 'tool/result', data: { message: { source: { callId: 'c_vm_fail' }, content: [{ type: 'text', text: 'ℹ pass 8\nℹ fail 2' }] } } },
  ]
  assert.deepEqual(collectSalience(mixedFailEvents).openItems, ['下一步：跑一下单测 --test'])
  const mixedPassEvents = [
    ...mixedFailEvents,
    { type: 'tool/call', data: { callId: 'c_vm_ok', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'node --experimental-vm-modules --test' }) } },
    { type: 'tool/result', data: { message: { source: { callId: 'c_vm_ok' }, content: [{ type: 'text', text: 'ℹ pass 10\nℹ fail 0' }] } } },
  ]
  assert.deepEqual(collectSalience(mixedPassEvents).openItems, [])

  // 2. coalesce.js: same-line dual header `[Compact carried ... origin:auto] [Compact ... origin:main]` adopts inner origin:main
  const dualHeadBlock = {
    text: '<compacted-summary>\n[Compact carried turns:1..4 origin:auto] [Compact turns:1..2 origin:main] 同行双头主模型结论 [recall: @span:S1-10 turns:1..2]\n</compacted-summary>',
    spanStart: 1,
    spanEnd: 10,
    turns: '1..2',
    recallTags: ['[recall: @span:S1-10 turns:1..2]'],
  }
  const dualHeadPureMain = coalesceSummaryBlocks([
    dualHeadBlock,
    { text: '<compacted-summary>\n[Compact turns:5 origin:main] 后续主模型结论 [recall: @span:S11-12 turns:5]\n</compacted-summary>', spanStart: 11, spanEnd: 12, turns: '5', recallTags: ['[recall: @span:S11-12 turns:5]'] },
  ], { maxBlocks: 1, maxTokens: 160, keepL0: 0 })
  assert.equal(dualHeadPureMain.changed, true)
  assert.match(dualHeadPureMain.blocks[0].text, /\[epoch L1 · turns 1\.\.2,5 · 2 blocks · origin:main\]/)
  assert.ok(dualHeadPureMain.blocks[0].text.includes('同行双头主模型结论'))

  const dualHeadUnderPressure = coalesceSummaryBlocks([
    dualHeadBlock,
    { text: `<compacted-summary>\n[Compact turns:5 origin:auto] [Auto T5] ask: auto5 | concl: ${'z'.repeat(1600)} [recall: @span:S11-12 turns:5]\n</compacted-summary>`, spanStart: 11, spanEnd: 12, turns: '5', recallTags: ['[recall: @span:S11-12 turns:5]'] },
  ], { maxBlocks: 1, maxTokens: 100, keepL0: 0 })
  assert.equal(dualHeadUnderPressure.changed, true)
  assert.match(dualHeadUnderPressure.blocks[0].text, /\[epoch L1 · turns 1\.\.2,5 · 2 blocks · origin:mixed\]/)
  assert.ok(dualHeadUnderPressure.blocks[0].text.includes('同行双头主模型结论'))
  assert.ok(!dualHeadUnderPressure.blocks[0].text.includes('z'.repeat(400)))

  // 3. coalesce.js: Phase 2 pure mainLines exceeding maxTokens trims oldest first while preserving newest prose and 100% @span anchors
  const heavyMainBlocks = [
    { text: `<compacted-summary>\n[Compact turns:1 origin:main] 旧主模型段落一：${'甲'.repeat(260)}。 [recall: @span:S1-2]\n</compacted-summary>`, spanStart: 1, spanEnd: 2, turns: '1' },
    { text: `<compacted-summary>\n[Compact turns:2 origin:main] 旧主模型段落二：${'乙'.repeat(260)}。 [recall: @span:S3-4]\n</compacted-summary>`, spanStart: 3, spanEnd: 4, turns: '2' },
    { text: `<compacted-summary>\n[Compact turns:3 origin:main] 旧主模型段落三：${'丙'.repeat(260)}。 [recall: @span:S5-6]\n</compacted-summary>`, spanStart: 5, spanEnd: 6, turns: '3' },
    { text: '<compacted-summary>\n[Compact turns:4 origin:main] 最新主模型最终结论：保留完整核心架构与状态机。 [recall: @span:S7-8]\n</compacted-summary>', spanStart: 7, spanEnd: 8, turns: '4' },
  ]
  const phase2Res = coalesceSummaryBlocks(heavyMainBlocks, { maxBlocks: 2, maxTokens: 160, keepL0: 0 })
  const phase2Text = phase2Res.blocks.map((b) => b.text).join('\n\n')
  const phase2Tokens = phase2Res.blocks.reduce((sum, b) => sum + Math.ceil(b.text.length / 4), 0)
  assert.equal(phase2Res.changed, true)
  assert.equal(phase2Res.tagParity, true)
  assert.ok(phase2Tokens <= 160, `afterTokens=${phase2Tokens} > 160`)
  assert.ok(Math.ceil(phase2Text.length / 4) <= 160)
  assert.ok(phase2Text.includes('最新主模型最终结论：保留完整核心架构与状态机。'), 'Phase 2 must prioritize newest mainLines verbatim')
  assert.ok(!phase2Text.includes('甲'.repeat(100)), 'Phase 2 must trim oldest mainLines under budget pressure')
  for (const anchor of ['@span:S1-2', '@span:S3-4', '@span:S5-6', '@span:S7-8']) {
    assert.ok(phase2Text.includes(anchor), `Phase 2 must preserve recall anchor ${anchor}`)
  }
})

test('v3.8 tok:~Xk recallable tokens, image JSON stripping, relay-dispatch wakeup extraction, casual question filtering & openItem dedup', async () => {
  const {
    formatApproxTokensTag,
    estimateRecallableSpanTokens,
    stripNestedCompactPrefixes,
  } = await import('../lib/index.js')
  const { stripInlineAttachmentJson, isPureQuestionWithoutRule, collectSalience } = await import('../lib/salience.js')

  assert.equal(formatApproxTokensTag(0), '')
  assert.equal(formatApproxTokensTag(642), '~640')
  assert.equal(formatApproxTokensTag(1840), '~1.8k')
  assert.equal(formatApproxTokensTag(15000), '~15k')

  // stripNestedCompactPrefixes must cleanly strip headers containing tok:~Xk and origin:pending
  assert.equal(
    stripNestedCompactPrefixes('[Compact turns:11..12 tok:~1.8k topics:context-compact origin:pending] [待主模型回填]'),
    '[待主模型回填]',
  )

  // stripInlineAttachmentJson & casual question filter
  const rawImg = '看截图 {"type":"image","attachment":{"attachmentId":"sha256:123","mediaType":"image/png"}}'
  assert.equal(stripInlineAttachmentJson(rawImg), '看截图 [图片附件]')
  assert.equal(isPureQuestionWithoutRule('Devpost 黑客松怎么报名呀？'), true)
  assert.equal(isPureQuestionWithoutRule('不要用旧的阈值怎么行？'), false)

  // Open-item normalized deduplication + relay-dispatch wakeup extraction in buildAutoSpanDigest
  const { sessions, tokenMeter } = await createTestHarness()
  const session = sessions.prepare('test-v38-digest', { meta: { cwd: TEST_CWD } })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    turn: 1,
    source: { kind: 'human' },
    content: [{
      type: 'text',
      text: 'background job relay-dispatch-6 (relay-dispatch: pipeline p-demo0001-136) finished [status: completed]\n{"type":"image","attachment":{"attachmentId":"sha256:abc"}}',
    }],
  }, { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn: 1,
    message: {
      role: 'assistant',
      content: [{
        type: 'text',
        text: `已完成验收。${'详情补充 '.repeat(350)}\n下一步：更新古法交接文档？\n- 下一步：更新古法交接文档`,
      }],
    },
  }, { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })

  const plan = planSpanCompaction(session, tokenMeter, {
    from: 'turn:1', to: 'turn:1', summary: '@auto', topics: ['relay-dispatch'],
  }, 1, { topicIndexing: true })
  assert.match(plan.approxTokensTag, /^~\d+/)
  assert.match(plan.summaryBlocks[0].text, /^\[Compact turns:1 tok:~\d+(?:\.\d+)?k? topics:relay-dispatch origin:auto\]/)
  assert.ok(plan.summary.includes('[派发唤醒 p-demo0001-136]'), `Expected wakeup tag in: ${plan.summary}`)
  assert.equal(plan.summary.includes('"attachmentId"'), false, 'Image JSON must be stripped from digest')

  const sal = collectSalience(session.events)
  assert.equal(sal.openItems.length, 1, `Duplicate openItems differing only by bullet/punctuation must dedupe to 1, got ${JSON.stringify(sal.openItems)}`)

  // P1-5 / P1-6 / P1-7 / P0-1..3 regressions:
  const { renderL1 } = await import('../lib/coalesce.js')
  const { summaryPrefixHash } = await import('../lib/topics.js')
  assert.equal(isPureQuestionWithoutRule('别用正则硬抠呀！'), false)
  assert.equal(isPureQuestionWithoutRule('把这个 bug 修正一下呀？'), false)
  assert.equal(isPureQuestionWithoutRule('Do not touch passthrough.js, okay?'), false)
  assert.equal(formatApproxTokensTag(996), '~1k')

  // summaryPrefixHash must strip tok:~Xk and origin:pending identically to plain [Compact] headers
  const h1 = summaryPrefixHash('[Compact turns:11..12 origin:main] 核心架构结论一致 [recall: @span:S1-4 turns:11..12]')
  const h2 = summaryPrefixHash('[Compact turns:11..12 tok:~1.8k topics:context-compact origin:pending] 核心架构结论一致 [recall: @span:S1-4 turns:11..12]')
  assert.equal(h1, h2)

  // renderL1 must sum constituent blocks' tok:~Xk and preserve pending origin over auto
  const l1Rendered = renderL1([
    { text: '[Compact turns:1..2 tok:~1.2k origin:auto] 第一阶段自动摘要 [recall: @span:S1-4]' },
    { text: '[Compact turns:3..4 tok:~800 origin:pending] [待主模型回填] [recall: @span:S5-8]' },
  ], '1..4')
  assert.match(l1Rendered, /\[epoch L1 · turns 1\.\.4 · tok:~2k · 2 blocks · origin:pending\]/)

  // considerAutoCompact P0-1..3 verification: main-spans consumption + uncompacted turn scoping + commitNow disarm
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-v38-mainspans-'))
  try {
    const autoSess = sessions.prepare('test-v38-mainspans-auto', { meta: { cwd: TEST_CWD } })
    const appendBigTurn = (t, label) => {
      autoSess.append('turn/start', { turn: t })
      autoSess.append('step/start', { turn: t, step: 1 })
      autoSess.append('user/message', {
        id: `u-${t}`,
        role: 'user',
        turn: t,
        source: { kind: 'human' },
        content: [{ type: 'text', text: `${label} 用户输入 `.repeat(80) }],
      }, { surfaceOp: 'append' })
      autoSess.append('assistant/message', {
        turn: t,
        step: 1,
        message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `${label} 助手详细回复 `.repeat(120) }] },
      }, { surfaceOp: 'append' })
      autoSess.append('step/end', { turn: t, step: 1 })
      autoSess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    appendBigTurn(1, 'T1')
    appendBigTurn(2, 'T2')
    appendBigTurn(3, 'T3')
    appendBigTurn(4, 'T4')
    autoSess.append('turn/start', { turn: 5 })

    const convIdForDisarm = 'conv-v38-dual-disarm'
    const ledgerFile = path.join(handoffsDir, `main-spans-session-${autoSess.id}.json`)
    const convLedgerFile = path.join(handoffsDir, `main-spans-${convIdForDisarm}.json`)
    const initialLedgerPayload = {
      version: 1,
      conversationId: convIdForDisarm,
      dshSessionId: autoSess.id,
      commitNow: true,
      spans: [
        { fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['context-compact'], summary: '主模型精炼总结第一与第二轮的核心改造结论。', origin: 'main' },
      ],
    }
    writeFileSync(ledgerFile, JSON.stringify(initialLedgerPayload, null, 2), 'utf8')
    writeFileSync(convLedgerFile, JSON.stringify(initialLedgerPayload, null, 2), 'utf8')

    let considerFn = null
    const mockHost = {
      tokenMeter,
      sessions: { get: (id) => (id === autoSess.id ? autoSess : null), list: () => [autoSess] },
      tools: { register() {} },
      settings: { register: (_ns, _s, opts) => ({ get: () => ({ ...(opts?.base || {}), autoEngine: true, handoffsDir, autoDigestMode: 'sealed', topicIndexing: true }), watch: () => () => {} }) },
      on(hook, fn) { if (hook === 'agent/before-request') considerFn = fn },
      effect() {},
      logger: () => ({ info() {}, warn() {} }),
    }
    apply(mockHost, { autoEngine: true, handoffsDir, autoDigestMode: 'sealed', topicIndexing: true })
    assert.equal(typeof considerFn, 'function')

    await considerFn({ agent: { session: autoSess } }, async () => {})
    const disarmedLedger = JSON.parse(readFileSync(ledgerFile, 'utf8'))
    const disarmedConvLedger = JSON.parse(readFileSync(convLedgerFile, 'utf8'))
    assert.equal(disarmedLedger.commitNow, false, 'commitNow must be disarmed atomically in session ledger after Rule M compaction')
    assert.equal(disarmedConvLedger.commitNow, false, 'commitNow must also be disarmed atomically in conversationId ledger to prevent zombie resurrection')
    const isCpEv = (e) => e?.data?.source?.kind === 'compact-checkpoint' || (e?.data?.source?.kind === 'plugin' && e?.data?.source?.plugin === 'compact')
    const allEvs1 = autoSess.log?.events || autoSess.events || []
    const cpNode = autoSess.surface.nodes.map((s) => allEvs1[s]).find(isCpEv)
    assert.ok(cpNode, 'Rule M commitNow must commit a compaction checkpoint')
    const cpText = cpNode.data.content.map((b) => b.text).join('\n')
    assert.match(cpText, /origin:main\] 主模型精炼总结第一与第二轮的核心改造结论。/)

    // Now finish Turn 5 and append Turn 6 WITHOUT adding new main-spans; next compaction of Turns 3..4 must NOT reuse stale Turn 1..2 summary!
    autoSess.append('step/start', { turn: 5, step: 1 })
    autoSess.append('user/message', { id: 'u-5', role: 'user', turn: 5, source: { kind: 'human' }, content: [{ type: 'text', text: 'T5 '.repeat(100) }] }, { surfaceOp: 'append' })
    autoSess.append('assistant/message', { turn: 5, step: 1, message: { id: 'a-5', role: 'assistant', content: [{ type: 'text', text: 'A5 '.repeat(120) }] } }, { surfaceOp: 'append' })
    autoSess.append('step/end', { turn: 5, step: 1 })
    autoSess.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
    appendBigTurn(6, 'T6')
    autoSess.append('turn/start', { turn: 7 })
    writeFileSync(ledgerFile, JSON.stringify({ ...disarmedLedger, commitNow: true }, null, 2), 'utf8')

    await considerFn({ agent: { session: autoSess } }, async () => {})
    const allEvs2 = autoSess.log?.events || autoSess.events || []
    const cpNodesAfter = autoSess.surface.nodes.map((s) => allEvs2[s]).filter(isCpEv)
    const newestCpText = cpNodesAfter.at(-1).data.content.map((b) => b.text).join('\n')
    assert.match(newestCpText, /turns:3\.\.4[^\]]*origin:pending\] \[待主模型回填/)

    // v3.8.1: 2nd+ AGY compaction refreshes post-compaction upstreamUsage (skipping 0-prompt tail chunks),
    // normalizes bare & prefixed session- ledgers by updatedAt, backs off Gate G2 for commitNow, clears HMR failures,
    // and prepends waterfall hooks on a real Cordis Context
    const bareSid = 'v381-agy-second-compact'
    const prefixedSid = `session-${bareSid}`
    const agySess = sessions.prepare(bareSid, { meta: { cwd: TEST_CWD } })
    agySess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })

    const appendAgyTurn = (turn, label, promptTok, { trailingZeroPromptUsage = false } = {}) => {
      agySess.append('turn/start', { turn })
      agySess.append('step/start', { turn, step: 1 })
      agySess.append('user/message', {
        id: `u-${turn}`,
        role: 'user',
        turn,
        source: { kind: 'human' },
        content: [{ type: 'text', text: `${label} user `.repeat(80) }],
      }, { surfaceOp: 'append' })
      agySess.append('assistant/chunk', {
        turn,
        step: 1,
        chunk: {
          type: 'usage',
          usage: { inputTokens: 2000, cacheReadTokens: promptTok - 2000, outputTokens: 500, contextPromptTokens: promptTok, steps: 1 },
        },
      })
      if (trailingZeroPromptUsage) {
        // [P1-3]: trailing output-only delta usage chunk with 0 prompt tokens must not shadow earlier prompt usage
        agySess.append('assistant/chunk', {
          turn,
          step: 1,
          chunk: {
            type: 'usage',
            usage: { outputTokens: 120 },
          },
        })
      }
      agySess.append('assistant/message', {
        turn,
        step: 1,
        message: { id: `a-${turn}`, role: 'assistant', content: [{ type: 'text', text: `${label} assistant `.repeat(90) }] },
      }, { surfaceOp: 'append' })
      agySess.append('step/end', { turn, step: 1 })
      agySess.append('turn/end', { turn, reason: { kind: 'completed' } })
    }

    // [P1-2]: With only 2 closed turns (< 4), commitNow: true must back off effectiveKeep to 1 (compacting T1) instead of skipping & leaving a zombie commitNow!
    appendAgyTurn(1, 'T1', 82_000)
    appendAgyTurn(2, 'T2', 86_000, { trailingZeroPromptUsage: true })
    agySess.append('turn/start', { turn: 3 })

    const canonicalLedger = path.join(handoffsDir, `main-spans-session-${bareSid}.json`)
    const legacyDoublePrefixLedger = path.join(handoffsDir, `main-spans-session-session-${bareSid}.json`)
    const convLedger = path.join(handoffsDir, 'main-spans-conv-v381-2nd.json')
    // [P1-1]: bareSid session (sessionIdOf === bareSid) must still read & disarm legacyDoublePrefixLedger when it has newer updatedAt!
    const staleCanonical = {
      version: 1,
      conversationId: 'conv-v381-2nd',
      dshSessionId: bareSid,
      commitNow: false,
      updatedAt: 1000,
      spans: [],
    }
    const newerLegacy = {
      version: 1,
      conversationId: 'conv-v381-2nd',
      dshSessionId: prefixedSid,
      commitNow: true,
      updatedAt: 2000,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', topics: ['context-compact'], summary: '第一次压缩：裸SID跨双前缀读取T1。', origin: 'main', updatedAt: 2000 },
      ],
    }
    writeFileSync(canonicalLedger, JSON.stringify(staleCanonical, null, 2), 'utf8')
    writeFileSync(legacyDoublePrefixLedger, JSON.stringify(newerLegacy, null, 2), 'utf8')
    writeFileSync(convLedger, JSON.stringify(newerLegacy, null, 2), 'utf8')

    // [P1-4] & [P1-5]: Real Cordis Context where simulated installModelSelection is registered BEFORE hot-reloaded apply()
    const { autoCompactState, noteAutoFailure } = await import('../lib/auto-engine.js')
    const { resolveSessionProvider } = await import('../lib/index.js')
    noteAutoFailure(agySess)
    noteAutoFailure(agySess)
    assert.equal(autoCompactState(agySess).failures.get('auto'), 2)
    // Simulate legacy v3.8.0 state without _applyGen on a Fresh ESM re-import of auto-engine.js (R5-P1-1 regression test)
    const hmrAutoEngine = await import(`../lib/auto-engine.js?hmr=${Date.now()}`)
    delete autoCompactState(agySess)._applyGen
    hmrAutoEngine.bumpAutoEngineGeneration()
    assert.equal(hmrAutoEngine.autoCompactState(agySess).failures.size, 0, 'Cross-ESM HMR reload must clear legacy failures without _applyGen')
    hmrAutoEngine.noteAutoFailure(agySess)
    hmrAutoEngine.noteAutoFailure(agySess)
    assert.equal(hmrAutoEngine.autoCompactState(agySess).failures.get('auto'), 2)

    const hmrCtx = new Context()
    hmrCtx.tokenMeter = tokenMeter
    hmrCtx.sessions = { get: (id) => (id === agySess.id ? agySess : null), list: () => [agySess] }
    hmrCtx.provide('tools', { register() { return () => {} } })
    hmrCtx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })

    // Simulate dsh-agent's installModelSelection registered BEFORE dsh-context-compact hot-reload
    hmrCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
      const res = await next()
      return {
        ...res,
        variables: { ...(res?.variables || {}), provider: 'antigravity', model: 'gemini-4-argon' },
      }
    })
    hmrCtx.on('agent/request', async (_payload, next) => {
      const res = await next()
      return { ...(res || {}), provider: 'antigravity', model: 'gemini-4-argon' }
    })

    // Hot-reload apply(hmrCtx, ...): { prepend: true } must place dsh-context-compact at the outer waterfall layer,
    // and global generation bump must clear the 2 prior failures across ESM instances so compaction proceeds!
    apply(hmrCtx, { autoEngine: true, agyAutoCompact: true, handoffsDir, autoDigestMode: 'sealed', topicIndexing: false })

    // Verify { prepend: true } waterfall ordering independently even when agent.model.current() is absent (R5-P2-3)
    const agentWithoutCurrent = { session: agySess }
    const assembledOut = await hmrCtx.waterfall(
      'system-prompt/assemble',
      {},
      { agent: agentWithoutCurrent, session: agySess, variables: { provider: 'deepseek-official' } },
      async () => ({
        variables: { provider: 'deepseek-official' },
        sections: [{ name: 'context-compact:guidance', text: 'rule' }],
        contexts: [{ name: 'context-compact:directory', text: '[Large context blocks]' }],
      }),
    )
    assert.equal(
      assembledOut.contexts.some((c) => c.name === 'context-compact:directory'),
      false,
      'Real Cordis waterfall after HMR must strip context-compact:directory via { prepend: true } even without agent.model.current()',
    )
    assert.equal(resolveSessionProvider(agySess), 'antigravity', 'liveProviderBySession must record antigravity, never base deepseek-official')

    const fakeAgent = {
      session: agySess,
      model: { current: () => ({ provider: 'antigravity', model: 'gemini-4-argon' }) },
    }

    await hmrCtx.waterfall('agent/pre-step', { agent: fakeAgent, turn: 3, step: 1 }, async () => {})
    const evsAfter1 = agySess.log?.events || agySess.events || []
    const cpNodes1 = agySess.surface.nodes.map((s) => evsAfter1[s]).filter(isCpEv)
    assert.equal(cpNodes1.length, 2, '1st AGY compaction (effectiveKeep=0) commits isolated origin:main T1 + origin:pending T2')
    assert.match(cpNodes1[0].data.content.map((b) => b.text).join('\n'), /第一次压缩：裸SID跨双前缀读取T1。/)
    assert.equal(JSON.parse(readFileSync(canonicalLedger, 'utf8')).commitNow, false)
    assert.equal(JSON.parse(readFileSync(legacyDoublePrefixLedger, 'utf8')).commitNow, false)
    assert.equal(JSON.parse(readFileSync(convLedger, 'utf8')).commitNow, false)

    // Complete Turn 3 & Turn 4 (with trailing 0-prompt usage chunk on Turn 4) and start Turn 5
    agySess.append('step/start', { turn: 3, step: 1 })
    agySess.append('user/message', { id: 'u-3', role: 'user', turn: 3, source: { kind: 'human' }, content: [{ type: 'text', text: 'T3 '.repeat(80) }] }, { surfaceOp: 'append' })
    agySess.append('assistant/chunk', { turn: 3, step: 1, chunk: { type: 'usage', usage: { inputTokens: 2000, cacheReadTokens: 60000, outputTokens: 400, contextPromptTokens: 62000, steps: 1 } } })
    agySess.append('assistant/message', { turn: 3, step: 1, message: { id: 'a-3', role: 'assistant', content: [{ type: 'text', text: 'A3 '.repeat(90) }] } }, { surfaceOp: 'append' })
    agySess.append('step/end', { turn: 3, step: 1 })
    agySess.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    appendAgyTurn(4, 'T4', 75_000, { trailingZeroPromptUsage: true })
    agySess.append('turn/start', { turn: 5 })

    const ts2 = Date.now() + 1000
    const ledger2 = {
      ...newerLegacy,
      commitNow: true,
      updatedAt: ts2,
      spans: [
        ...newerLegacy.spans,
        { fromTurn: 2, toTurn: 3, turns: '2..3', topics: ['relay-dispatch'], summary: '第二次压缩：主模型总结 T2..3。', origin: 'main', updatedAt: ts2 },
      ],
    }
    writeFileSync(canonicalLedger, JSON.stringify(ledger2, null, 2), 'utf8')

    await hmrCtx.waterfall('agent/pre-step', { agent: fakeAgent, turn: 5, step: 1 }, async () => {})
    const evsAfter2 = agySess.log?.events || agySess.events || []
    const cpNodes2 = agySess.surface.nodes.map((s) => evsAfter2[s]).filter(isCpEv)
    assert.equal(cpNodes2.length, 4, '2nd AGY compaction must not get stuck on awaiting-fresh-upstream-usage even with trailing 0-prompt usage chunk')
    const cp2AllText = cpNodes2.map((n) => n.data.content.map((b) => b.text).join('\n')).join('\n')
    assert.match(cp2AllText, /第二次压缩：主模型总结 T2\.\.3。/)
    assert.equal(JSON.parse(readFileSync(canonicalLedger, 'utf8')).commitNow, false)
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('v3.8.2 salience answered-question auto-close, machine-wakeup guard, 1500c clipVerbatim & coarseChapters ledger merge', async () => {
  const { collectSalience, clipVerbatim } = await import('../lib/salience.js')

  // 1. clipVerbatim default raised from 300 to 1500 chars
  const verbatim600 = `核心架构决策记录_${'甲'.repeat(600)}_TAIL_OK`
  assert.equal(clipVerbatim(verbatim600), verbatim600, 'clipVerbatim default 1500c must not truncate 600c verbatim text')

  // 2. Answered historical assistant conversational question auto-closes; tail unanswered question survives trailing machine wakeup;
  //    unconditional social sign-off with tech entities & meta-discussion of openItems are filtered, while `下一步：修改 salience.js` is preserved
  const salV382 = collectSalience([
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [{
            type: 'text',
            text: [
              '方案 A 和方案 B 要不要合并？',
              '这个 v3.8 400k 架构我讲明白了吗？现在可以安心休息了吧？',
              '下一步：排查 `TODO` 和 salience.openItems 在 ### 待办与未决事项 中的过滤规则。',
              '下一步：修改 salience.js',
            ].join('\n'),
          }],
        },
      },
    },
    { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '明白了，选方案 A' }] } },
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [{ type: 'text', text: '方案 A 已确认，要不要我现在立即部署？' }],
        },
      },
    },
    {
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        source: { kind: 'human' },
        content: [{ type: 'text', text: 'background job relay-dispatch-9 finished [status: completed]\npipeline_id: p-xyz' }],
      },
    },
  ])
  assert.equal(salV382.openItems.some((x) => x.includes('方案 A 和方案 B 要不要合并')), false, 'Answered historical assistant question must auto-close')
  assert.equal(salV382.openItems.some((x) => x.includes('我讲明白了吗') || x.includes('安心休息')), false, 'Unconditional social sign-off with tech entities must be filtered')
  assert.equal(salV382.openItems.some((x) => x.includes('salience.openItems')), false, 'Meta-discussion of salience.openItems must be filtered')
  assert.ok(salV382.openItems.some((x) => x.includes('下一步：修改 salience.js')), 'Explicit deferred TODO mentioning salience.js must be preserved')
  assert.ok(salV382.openItems.some((x) => x.includes('要不要我现在立即部署')), 'Unanswered tail assistant question must survive trailing machine wakeup')

  // 3. index.js considerAutoCompact: loads coarseChapters, wide swallows same-ts narrow, newer strict sub-interval merges as [修订 T...] without splitting coarse chapter
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-v382-coarse-'))
  try {
    const { sessions, tokenMeter } = await createTestHarness()
    const sess = sessions.prepare('test-v382-coarse-auto', { meta: { cwd: TEST_CWD } })
    for (let t = 1; t <= 6; t++) {
      sess.append('turn/start', { turn: t })
      sess.append('step/start', { turn: t, step: 1 })
      sess.append('user/message', { id: `u-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Turn ${t} prompt `.repeat(60) }] }, { surfaceOp: 'append' })
      sess.append('assistant/message', { turn: t, step: 1, message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `Turn ${t} answer `.repeat(80) }] } }, { surfaceOp: 'append' })
      sess.append('step/end', { turn: t, step: 1 })
      sess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    sess.append('turn/start', { turn: 7 })

    const ledgerPath = path.join(handoffsDir, `main-spans-session-${sess.id}.json`)
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      dshSessionId: sess.id,
      commitNow: true,
      updatedAt: 3000,
      coarseChapters: [
        {
          fromTurn: 1,
          toTurn: 4,
          turns: '1..4',
          topics: ['context-compact'],
          summary: '粗章节 T1..4 全量双轨总结 COARSE_CHAPTER_INTACT',
          isCoarseChapter: true,
          updatedAt: 1000,
        },
      ],
      spans: [
        // Older/same-ts fine block must be swallowed by 1..4
        { fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['old'], summary: '细碎旧块不应反切', updatedAt: 1000 },
        // Newer strict sub-interval 2..3 must merge as [修订 T2..3] instead of splitting 1..4 into 1 + 4
        { fromTurn: 2, toTurn: 3, turns: '2..3', topics: ['audit'], summary: '局部微调修订 SUB_REV_2_3', updatedAt: 2000 },
      ],
    }, null, 2), 'utf8')

    let considerFn = null
    const mockHost = {
      tokenMeter,
      sessions: { get: (id) => (id === sess.id ? sess : null), list: () => [sess] },
      tools: { register() {} },
      settings: { register: (_ns, _s, opts) => ({ get: () => ({ ...(opts?.base || {}), autoEngine: true, handoffsDir, autoDigestMode: 'sealed', topicIndexing: false }), watch: () => () => {} }) },
      on(hook, fn) { if (hook === 'agent/before-request') considerFn = fn },
      effect() {},
      logger: () => ({ info() {}, warn() {} }),
    }
    apply(mockHost, { autoEngine: true, handoffsDir, autoDigestMode: 'sealed', topicIndexing: false })
    await considerFn({ agent: { session: sess } }, async () => {})

    const isCpEv = (e) => e?.data?.source?.kind === 'compact-checkpoint' || (e?.data?.source?.kind === 'plugin' && e?.data?.source?.plugin === 'compact')
    const allEvs = sess.log?.events || sess.events || []
    const cpNode = sess.surface.nodes.map((s) => allEvs[s]).find(isCpEv)
    assert.ok(cpNode, 'Expected Rule M commitNow compaction checkpoint')
    const cpText = cpNode.data.content.map((b) => b.text).join('\n')
    assert.ok(cpText.includes('COARSE_CHAPTER_INTACT'), `Coarse chapter summary must survive:\n${cpText}`)
    assert.ok(cpText.includes('[修订 T2..3] 局部微调修订 SUB_REV_2_3'), `Newer sub-interval must merge as [修订 T2..3]:\n${cpText}`)
    assert.equal(cpText.includes('细碎旧块不应反切'), false, `Same-timestamp narrow block must not overwrite wider coarse chapter:\n${cpText}`)
    // Ensure coarse chapter summary was NOT duplicated twice by old left/right split logic
    assert.equal(cpText.split('COARSE_CHAPTER_INTACT').length - 1, 1, `Coarse chapter summary must appear exactly ONCE (no left/right split clone):\n${cpText}`)
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('v3.8.3-A1: bgCompact.v1 fail-closed bridge, turn/end warm Rule B (>=260k/D>=100k) & Rule C/M, 220k warm preserve + 60s busy retry re-arming remaining 305s Rule A, turn/start cancel, 165k cold low-watermark & openTurn=null idle anchor', async () => {
  const {
    epochRecord,
    stampRequestClock,
    AGY_BG_COMPACT_SYM,
  } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')

  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-v383-a1-'))
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  const contextsToDispose = []

  let nowMs = 1_700_000_000_000
  let nextTimerId = 1
  const scheduledTimers = new Map()
  const fakeSetTimeout = (fn, delay = 0, ...args) => {
    const id = nextTimerId++
    const ms = Math.max(0, Number(delay) || 0)
    const handle = { id, fn, args, delay: ms, runAt: nowMs + ms, cleared: false, unref() { return this } }
    scheduledTimers.set(id, handle)
    return handle
  }
  const fakeClearTimeout = (handle) => {
    if (handle && typeof handle === 'object' && handle.id) {
      handle.cleared = true
      scheduledTimers.delete(handle.id)
    } else {
      scheduledTimers.delete(handle)
    }
  }
  const advanceVirtual = (deltaMs) => {
    const target = nowMs + deltaMs
    while (true) {
      let next = null
      for (const entry of scheduledTimers.values()) {
        if (entry.cleared) continue
        if (entry.runAt <= target && (!next || entry.runAt < next.runAt || (entry.runAt === next.runAt && entry.id < next.id))) {
          next = entry
        }
      }
      if (!next) break
      scheduledTimers.delete(next.id)
      nowMs = Math.max(nowMs, next.runAt)
      next.fn(...next.args)
    }
    nowMs = Math.max(nowMs, target)
  }

  const makeAgyHarness = (extraCfg = {}) => {
    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrepare = sessions.prepare.bind(sessions)
    sessions.prepare = (id, options) => {
      if (options?.seedSource === 'persistence') {
        const live = sessions.store.get(id)
        if (live) live.detach()
      }
      const session = origPrepare(id, options)
      if (session.header?.id && options?.seedSource !== 'persistence') sessions.enter(session)
      return session
    }
    const tokenMeter = new TokenMeter(ctx)
    ctx.sessions = sessions
    ctx.tokenMeter = tokenMeter
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
      ...extraCfg,
    })
    return { ctx, sessions, tokenMeter }
  }

  const appendAgyClosedTurn = (session, turn, promptTok, { steps = 2 } = {}) => {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/context', { provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    }
    session.append('user/message', {
      id: `u-${session.id}-${turn}`,
      role: 'user',
      turn,
      source: { kind: 'human' },
      content: [{ type: 'text', text: `Turn ${turn} prompt `.repeat(50) }],
    }, { surfaceOp: 'append' })
    session.append('assistant/chunk', {
      turn,
      step: 1,
      chunk: {
        type: 'usage',
        usage: {
          inputTokens: 2000,
          cacheReadTokens: Math.max(0, promptTok - 2000),
          outputTokens: 400,
          contextPromptTokens: promptTok,
          steps,
        },
      },
    })
    session.append('assistant/message', {
      turn,
      step: 1,
      message: {
        id: `a-${session.id}-${turn}`,
        role: 'assistant',
        content: [{ type: 'text', text: `Turn ${turn} reply `.repeat(60) }],
      },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }

  const countCompactions = (session) => (session.events || []).filter((ev) => ev?.type === 'compaction/end').length
  const writeMainIndexed = (session, toTurn, extra = {}) => {
    writeFileSync(
      path.join(handoffsDir, `main-spans-session-${session.id}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: session.id,
        commitNow: false,
        updatedAt: nowMs,
        spans: [{ fromTurn: 1, toTurn, turns: `1..${toTurn}`, summary: `主模型归档 T1..${toTurn}。`, origin: 'main', updatedAt: nowMs }],
        ...extra,
      }, null, 2),
      'utf8',
    )
  }

  try {
    globalThis.setTimeout = fakeSetTimeout
    globalThis.clearTimeout = fakeClearTimeout
    Date.now = () => nowMs
    delete globalThis[AGY_BG_COMPACT_SYM]

    // 1. No bgCompact.v1 bridge: turn/end creates 0 timers, and before-request runs foreground Rule W at >=180k when indexed
    const hNoBridge = makeAgyHarness()
    const sessNoBridge = hNoBridge.sessions.prepare('v383-a1-no-bridge', { meta: { cwd: TEST_CWD } })
    sessNoBridge.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    writeMainIndexed(sessNoBridge, 6)
    for (const [t, tok] of [[1, 60_000], [2, 110_000], [3, 160_000], [4, 210_000], [5, 245_000], [6, 280_000]]) {
      appendAgyClosedTurn(sessNoBridge, t, tok)
    }
    assert.equal(scheduledTimers.size, 0, 'turn/end without bgCompact.v1 bridge must create 0 timers')
    sessNoBridge.append('turn/start', { turn: 7 })
    await hNoBridge.ctx.waterfall('agent/before-request', { agent: { session: sessNoBridge } }, async () => {})
    assert.equal(countCompactions(sessNoBridge), 1, 'without bridge, before-request must run foreground Rule W when indexed')
    assert.equal(autoCompactState(sessNoBridge).lastDecision?.rule, 'W')

    // 2. Mount bgCompact.v1 bridge
    const eligibleSids = new Set()
    let canRunBg = true
    let activeRelayOnSync = false
    const scheduledBgPayloads = []
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: (sid) => eligibleSids.has(sid),
      canRunBackgroundPreCompact: (sid) => eligibleSids.has(sid) && canRunBg,
      canSyncCompactionOnNextTurn: (_sid, opts) => {
        if (opts?.respectRelay === true && activeRelayOnSync) return false
        return true
      },
      scheduleBackgroundPreCompact: (payload) => {
        scheduledBgPayloads.push(payload)
        return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' })
      },
    }

    const hBg = makeAgyHarness()

    // 2a. With bridge mounted & unindexed closed turns (<360k), before-request holds (never bare-compacts); when indexed & activeRelayOnSync=true, Rule W defers in [180k, 200k) via respectRelay:true and releases at >=200k via respectRelay:false
    const sessDeferReq = hBg.sessions.prepare('v383-a1-defer-before-req', { meta: { cwd: TEST_CWD } })
    sessDeferReq.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    for (const [t, tok] of [[1, 50_000], [2, 90_000], [3, 125_000], [4, 155_000], [5, 175_000], [6, 190_000]]) {
      appendAgyClosedTurn(sessDeferReq, t, tok)
    }
    sessDeferReq.append('turn/start', { turn: 7 })
    await hBg.ctx.waterfall('agent/before-request', { agent: { session: sessDeferReq } }, async () => {})
    assert.equal(countCompactions(sessDeferReq), 0, 'unindexed <360k must never bare-compact in before-request')
    assert.equal(autoCompactState(sessDeferReq).lastDecision?.skipped, 'awaiting-main-index-180k')

    writeMainIndexed(sessDeferReq, 6)
    activeRelayOnSync = true
    await hBg.ctx.waterfall('agent/before-request', { agent: { session: sessDeferReq } }, async () => {})
    assert.equal(countCompactions(sessDeferReq), 0, 'Rule W before-request in [180k, 200k) with active relay must defer via respectRelay:true')
    assert.equal(autoCompactState(sessDeferReq).lastDecision?.skipped, 'agy-passthrough-deferred')

    // Advancing to >=200k (205k, indexed) releases Rule W foreground compaction via respectRelay:false even with activeRelayOnSync=true
    sessDeferReq.append('assistant/message', { turn: 7, step: 1, message: { id: 'a-v383-a1-7', role: 'assistant', content: [{ type: 'text', text: 'turn 7 done' }] } }, { surfaceOp: 'append' })
    sessDeferReq.append('assistant/chunk', { turn: 7, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 204_000, contextPromptTokens: 205_000, steps: 2 } } })
    sessDeferReq.append('turn/end', { turn: 7, reason: { kind: 'completed' } })
    writeMainIndexed(sessDeferReq, 7)
    sessDeferReq.append('turn/start', { turn: 8 })
    await hBg.ctx.waterfall('agent/before-request', { agent: { session: sessDeferReq } }, async () => {})
    assert.equal(countCompactions(sessDeferReq), 1, 'Rule W before-request at >=200k (indexed) must pass respectRelay:false and commit even when activeRelayOnSync=true')
    assert.equal(autoCompactState(sessDeferReq).lastDecision?.rule, 'W')
    activeRelayOnSync = false

    // 2b. turn/end Rule W (>=180k indexed): 0ms macrotask commits & passes session.deriveMessages() [P0-2]
    const sessWarmB = hBg.sessions.prepare('v383-a1-warm-b', { meta: { cwd: TEST_CWD } })
    sessWarmB.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessWarmB.id)
    writeMainIndexed(sessWarmB, 6)
    for (const [t, tok] of [[1, 60_000], [2, 110_000], [3, 160_000], [4, 210_000], [5, 245_000], [6, 280_000]]) {
      appendAgyClosedTurn(sessWarmB, t, tok)
    }
    assert.equal(countCompactions(sessWarmB), 0, 'turn/end must not write synchronously during session.append')
    assert.equal(scheduledTimers.size, 1)
    assert.equal([...scheduledTimers.values()][0].delay, 0)
    advanceVirtual(0)
    assert.equal(countCompactions(sessWarmB), 1, 'turn/end 0ms macrotask must commit Rule W at 280k indexed')
    assert.equal(scheduledBgPayloads.length, 1)
    assert.equal(scheduledBgPayloads[0].trigger, 'turn-end')
    assert.equal(scheduledBgPayloads[0].rule, 'W')
    assert.ok(scheduledBgPayloads[0].compactionId)
    assert.deepEqual(scheduledBgPayloads[0].messages, sessWarmB.deriveMessages(), 'bg pre-compact must pass exact session.deriveMessages() snapshot')

    // 2c. Rule C (365k cliff >= 360k) fires both at before-request (even unindexed & activeRelayOnSync=true) and at turn/end
    const sessCliffReq = hBg.sessions.prepare('v383-a1-cliff-req', { meta: { cwd: TEST_CWD } })
    sessCliffReq.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    for (const [t, tok] of [[1, 100_000], [2, 200_000], [3, 290_000], [4, 365_000]]) {
      appendAgyClosedTurn(sessCliffReq, t, tok)
    }
    sessCliffReq.append('turn/start', { turn: 5 })
    activeRelayOnSync = true
    await hBg.ctx.waterfall('agent/before-request', { agent: { session: sessCliffReq } }, async () => {})
    activeRelayOnSync = false
    assert.equal(countCompactions(sessCliffReq), 1, '365k Rule C cliff must bypass unindexed hold and respectRelay=false in before-request')
    assert.equal(autoCompactState(sessCliffReq).lastDecision?.rule, 'C')

    const sessCliffEnd = hBg.sessions.prepare('v383-a1-cliff-end', { meta: { cwd: TEST_CWD } })
    sessCliffEnd.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessCliffEnd.id)
    for (const [t, tok] of [[1, 100_000], [2, 200_000], [3, 290_000], [4, 365_000]]) {
      appendAgyClosedTurn(sessCliffEnd, t, tok)
    }
    advanceVirtual(0)
    assert.equal(countCompactions(sessCliffEnd), 1)
    assert.equal(scheduledBgPayloads.at(-1).rule, 'C')
    assert.equal(scheduledBgPayloads.at(-1).trigger, 'turn-end')

    // 2d. Rule M (commitNow: true) fires at turn/end via bg bridge
    const sessRuleM = hBg.sessions.prepare('v383-a1-rule-m', { meta: { cwd: TEST_CWD } })
    sessRuleM.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessRuleM.id)
    writeFileSync(
      path.join(handoffsDir, `main-spans-session-${sessRuleM.id}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: sessRuleM.id,
        commitNow: true,
        updatedAt: nowMs,
        spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: '显式立压 Rule M 摘要。', origin: 'main', updatedAt: nowMs }],
      }, null, 2),
      'utf8',
    )
    for (const [t, tok] of [[1, 40_000], [2, 60_000], [3, 80_000], [4, 100_000]]) {
      appendAgyClosedTurn(sessRuleM, t, tok)
    }
    advanceVirtual(0)
    assert.equal(countCompactions(sessRuleM), 2, 'Rule M with effectiveKeep=0 commits origin:main 1..2 + origin:pending 3..4')
    assert.equal(scheduledBgPayloads.at(-1).rule, 'M')
    assert.equal(scheduledBgPayloads.at(-1).trigger, 'turn-end')

    // 3. 155k indexed (140k..179k) + canRunBackgroundPreCompact===false fail-closed + 60s busy retry re-arming remaining 540s -> 600s Rule A-indexed-cold
    const sessWarm220 = hBg.sessions.prepare('v383-a1-warm-220-r2p13', { meta: { cwd: TEST_CWD } })
    sessWarm220.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessWarm220.id)
    writeMainIndexed(sessWarm220, 6)
    canRunBg = false
    for (const [t, tok] of [[1, 35_000], [2, 65_000], [3, 95_000], [4, 118_000], [5, 138_000], [6, 155_000]]) {
      appendAgyClosedTurn(sessWarm220, t, tok)
    }
    const tTurnEnd220 = nowMs
    const payloadsBefore220 = scheduledBgPayloads.length
    advanceVirtual(0)
    assert.equal(countCompactions(sessWarm220), 0, 'canRunBackgroundPreCompact===false must fail-closed with 0 compaction/end writes')
    assert.equal(scheduledBgPayloads.length, payloadsBefore220)
    assert.equal(scheduledTimers.size, 1, 'busy precheck on actionable 155k indexed session must arm 60s retry timer')
    assert.equal([...scheduledTimers.values()][0].delay, 60_000)

    // Free slots before 60s retry fires: at t=60s (<600s) -> awaiting-cold-idle-600s -> re-arms remaining 540s!
    canRunBg = true
    advanceVirtual(60_000)
    assert.equal(countCompactions(sessWarm220), 0, '155k indexed at t=60s (<600s) must preserve hot cache')
    assert.equal(autoCompactState(sessWarm220).lastDecision?.skipped, 'awaiting-cold-idle-600s')
    const clockAfter60s = epochRecord(sessWarm220).requestClock.now
    assert.equal(clockAfter60s, tTurnEnd220 + 60_000, 'dual-arg stampRequestClock must record t=60s')
    assert.equal(scheduledTimers.size, 1, 'must automatically re-arm remaining 600s idle countdown after warm 60s retry')
    assert.equal([...scheduledTimers.values()][0].delay, 540_000, 'remaining countdown must be 600_000 - 60_000 = 540_000ms (never 245_000ms/305s)')

    // Advance remaining 540s (total +600s): dual-arg stampRequestClock advances despite unchanged logLength -> Rule A-indexed-cold commits!
    advanceVirtual(540_000)
    assert.equal(epochRecord(sessWarm220).requestClock.now, tTurnEnd220 + 600_000, 'dual-arg stampRequestClock must advance on idle-timer even when logLength is unchanged')
    assert.equal(countCompactions(sessWarm220), 1, 'at t=+600s cold window, 155k indexed must trigger Rule A-indexed-cold pre-compaction')
    assert.equal(scheduledBgPayloads.length, payloadsBefore220 + 1)
    assert.equal(scheduledBgPayloads.at(-1).trigger, 'idle-timer')
    assert.equal(scheduledBgPayloads.at(-1).rule, 'A-indexed-cold')

    // 4. turn/start cancels armed 600s idle timer immediately
    const sessCancel = hBg.sessions.prepare('v383-a1-turn-start-cancel', { meta: { cwd: TEST_CWD } })
    sessCancel.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessCancel.id)
    writeMainIndexed(sessCancel, 6)
    for (const [t, tok] of [[1, 35_000], [2, 65_000], [3, 95_000], [4, 118_000], [5, 138_000], [6, 155_000]]) {
      appendAgyClosedTurn(sessCancel, t, tok)
    }
    advanceVirtual(0)
    assert.equal(scheduledTimers.size, 1)
    assert.equal([...scheduledTimers.values()][0].delay, 600_000)
    const payloadsBeforeCancel = scheduledBgPayloads.length
    sessCancel.append('turn/start', { turn: 7 })
    assert.equal(scheduledTimers.size, 0, 'turn/start must immediately cancel armed 600s idle timer')
    advanceVirtual(610_000)
    assert.equal(countCompactions(sessCancel), 0)
    assert.equal(scheduledBgPayloads.length, payloadsBeforeCancel)

    // 5. <140k (135k indexed) & unindexed 165k (<360k) both arm 0 timers and never cold-compact
    const sessColdLow = hBg.sessions.prepare('v383-a1-cold-low-165k', { meta: { cwd: TEST_CWD } })
    sessColdLow.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    eligibleSids.add(sessColdLow.id)
    for (const [t, tok] of [[1, 30_000], [2, 45_000], [3, 60_000], [4, 84_000], [5, 125_000], [6, 165_000]]) {
      appendAgyClosedTurn(sessColdLow, t, tok, { steps: 4 })
    }
    advanceVirtual(0)
    assert.equal(autoCompactState(sessColdLow).lastDecision?.skipped, 'unindexed-below-360k-hold')
    assert.equal(scheduledTimers.size, 0, 'unindexed <360k must NOT arm 600s idle timer')
    advanceVirtual(610_000)
    assert.equal(countCompactions(sessColdLow), 0, '165k unindexed must never bare-compact even after >=600s')

    // 6. [P1-2] inspectFreeRideWindow with openTurn===null and assistant/message missing .time still anchors on turn/end.time
    const p12Events = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: 'hi' }] } },
      { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } },
      { seq: 3, type: 'turn/end', time: nowMs, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const p12Sess = { events: p12Events, surface: { nodes: [1, 2] }, requestHeader: () => ({}) }
    const p12Meter = { measure: () => ({ nodes: [{ seq: 1, tokens: 10 }, { seq: 2, tokens: 10 }], surfaceTokens: 20, totalTokens: 20 }) }
    const p12Status = inspectSoftWatermark(p12Sess, p12Meter, { now: nowMs + 306_000 })
    assert.equal(p12Status.freeRide.latestModelRequestTime, nowMs)
    assert.equal(p12Status.freeRide.elapsedMs, 306_000)
    assert.equal(p12Status.freeRide.idleTriggered, true)

    // Verify dual-arg stampRequestClock directly updates cached clock on unchanged logLength
    const clockT1 = stampRequestClock(sessColdLow, nowMs + 1000)
    assert.equal(clockT1, nowMs + 1000)
    const clockT2 = stampRequestClock(sessColdLow, nowMs + 307_000)
    assert.equal(clockT2, nowMs + 307_000)
  } finally {
    scheduledTimers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('v3.8.3-A2: Stage 27 Turns 172..176 real-baseline accounting, two-stage pendingAgyCompactedTurn anti-DEFER poisoning, HMR hydration without double-EWMA [R2-P1-2], single-sample uniform fallback [P1-3], rewind reset & salience excludeCorrectionTurnIntervals', async () => {
  const {
    epochRecord,
    noteUsageCalibration,
    stampRequestClock,
    AGY_BG_COMPACT_SYM,
    DEFAULT_AGY_BASELINE_TOKENS,
  } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const { collectSalience } = await import('../lib/salience.js')

  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-v383-a2-'))
  const origDateNow = Date.now
  const contextsToDispose = []

  const makeAgyHarness = (extraCfg = {}) => {
    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrepare = sessions.prepare.bind(sessions)
    sessions.prepare = (id, options) => {
      if (options?.seedSource === 'persistence') {
        const live = sessions.store.get(id)
        if (live) live.detach()
      }
      const session = origPrepare(id, options)
      if (session.header?.id && options?.seedSource !== 'persistence') sessions.enter(session)
      return session
    }
    const tokenMeter = new TokenMeter(ctx)
    ctx.sessions = sessions
    ctx.tokenMeter = tokenMeter
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
      ...extraCfg,
    })
    return { ctx, sessions, tokenMeter }
  }

  const appendTurn = (session, turn, usageObj, { userRepeats = 40, asstRepeats = 50, isFirst = false } = {}) => {
    session.append('turn/start', { turn })
    session.append('step/start', { turn, step: 1 })
    if (isFirst) {
      session.append('request/context', { provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    }
    session.append('user/message', {
      id: `u-${session.id}-${turn}`,
      role: 'user',
      turn,
      source: { kind: 'human' },
      content: [{ type: 'text', text: `Turn ${turn} prompt `.repeat(userRepeats) }],
    }, { surfaceOp: 'append' })
    if (usageObj) {
      session.append('assistant/chunk', {
        turn,
        step: 1,
        chunk: { type: 'usage', usage: usageObj },
      })
    }
    session.append('assistant/message', {
      turn,
      step: 1,
      message: {
        id: `a-${session.id}-${turn}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
        content: [{ type: 'text', text: `Turn ${turn} reply `.repeat(asstRepeats) }],
      },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }

  const countCompactions = (session) => (session.events || []).filter((ev) => ev?.type === 'compaction/end').length

  try {
    delete globalThis[AGY_BG_COMPACT_SYM]
    let nowMs = 1_700_100_000_000
    Date.now = () => nowMs

    // 1. Stage 27 Turns 170..176 reproduction + [R2-P1-2] single EWMA guarantee + Stage 38 orthogonal watermarks (effectiveKeep=0)
    const h1 = makeAgyHarness()
    const sess176 = h1.sessions.prepare('v383-a2-turns-172-176', { meta: { cwd: TEST_CWD } })
    sess176.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    appendTurn(sess176, 170, { inputTokens: 2000, cacheReadTokens: 98_000, contextPromptTokens: 100_000, steps: 2 }, { isFirst: true })
    appendTurn(sess176, 171, { inputTokens: 2000, cacheReadTokens: 248_000, contextPromptTokens: 250_000, steps: 2 })
    appendTurn(sess176, 172, { inputTokens: 2000, cacheReadTokens: 298_000, contextPromptTokens: 300_000, steps: 2 })
    appendTurn(sess176, 173, { inputTokens: 2000, cacheReadTokens: 362_115, contextPromptTokens: 364_115, steps: 2 })

    // Trigger 1st compaction at >=360k Rule C (effectiveKeep=0 compacts 170..173 on both DSH and AGY)
    sess176.append('turn/start', { turn: 174 })
    await h1.ctx.waterfall('agent/before-request', { agent: { session: sess176 } }, async () => {})
    assert.equal(countCompactions(sess176), 1, 'initial 364k Rule C compaction must succeed')
    const rec176 = epochRecord(sess176)
    const comp1EndSeq = inspectSessionLog(sess176)._lastCompactionEndSeq
    assert.equal(rec176.pendingDshCompactedTurn, 173, 'effectiveKeep=0 must stage pendingDshCompactedTurn=173')
    assert.equal(rec176.pendingAgyUpstreamTurn, 173, 'effectiveKeep=0 must stage pendingAgyUpstreamTurn=173')
    assert.equal(rec176.pendingAgyCompactedTurn, 173, 'commitSpanCompaction must stage pendingAgyCompactedTurn=173')
    assert.equal(rec176.lastAgyCompactedTurn, 0, 'lastAgyCompactedTurn must NOT promote before physical agyCompactedInPlace receipt')
    assert.equal(rec176._v383HydratedCompSeq, comp1EndSeq, '[R2-P1-2] online commit must lock _v383HydratedCompSeq to prevent rescanning post-compact turn 1')

    // Complete Turn 174 with physical agyCompactedInPlace receipt (63,807)
    sess176.append('step/start', { turn: 174, step: 1 })
    sess176.append('user/message', { id: 'u-174', role: 'user', turn: 174, source: { kind: 'human' }, content: [{ type: 'text', text: 'Turn 174 short check '.repeat(15) }] }, { surfaceOp: 'append' })
    sess176.append('assistant/chunk', {
      turn: 174,
      step: 1,
      chunk: {
        type: 'usage',
        usage: {
          inputTokens: 2000,
          cacheReadTokens: 61_807,
          outputTokens: 300,
          contextPromptTokens: 63_807,
          initialContextPromptTokens: 63_807,
          steps: 3,
          agyCompactedInPlace: true,
        },
      },
    })
    sess176.append('assistant/message', { turn: 174, step: 1, message: { id: 'a-174', role: 'assistant', source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' }, content: [{ type: 'text', text: 'Turn 174 short reply '.repeat(15) }] } }, { surfaceOp: 'append' })
    sess176.append('step/end', { turn: 174, step: 1 })
    sess176.append('turn/end', { turn: 174, reason: { kind: 'completed' } })

    const expectedBaselineAfter174 = Math.round(0.6 * 63_807 + 0.4 * DEFAULT_AGY_BASELINE_TOKENS)
    assert.equal(rec176.postCompactBaselineTokens, 63_807, 'postCompactBaselineTokens must capture 63,807')
    assert.equal(rec176.lastDshCompactedTurn, 173)
    assert.equal(rec176.lastAgyCompactedTurn, 173, 'physical receipt must promote pendingAgyUpstreamTurn -> lastAgyCompactedTurn=173')
    assert.equal(rec176.pendingDshCompactedTurn, 0)
    assert.equal(rec176.pendingAgyUpstreamTurn, 0)
    assert.equal(rec176.pendingAgyCompactedTurn, 0)
    assert.equal(rec176.agyBaselineTokens, expectedBaselineAfter174)

    // Turn 175 (+85k tool output) & Turn 176 (+15.5k) -> total 164,723 (unindexed < 360k)
    appendTurn(sess176, 175, { inputTokens: 2000, cacheReadTokens: 147_179, contextPromptTokens: 149_179, steps: 3 }, { userRepeats: 15, asstRepeats: 15 })
    appendTurn(sess176, 176, { inputTokens: 2000, cacheReadTokens: 162_723, contextPromptTokens: 164_723, steps: 2 }, { userRepeats: 15, asstRepeats: 15 })
    const stepsEwmaAfter176 = rec176.upstreamStepsEwma

    // Unindexed < 360k holds cleanly AND zero double-EWMA
    sess176.append('turn/start', { turn: 177 })
    await h1.ctx.waterfall('agent/before-request', { agent: { session: sess176 } }, async () => {})
    assert.equal(countCompactions(sess176), 1, 'Turn 176 unindexed 164.7k must NOT bare-compact')
    assert.equal(autoCompactState(sess176).lastDecision?.skipped, 'unindexed-below-360k-hold')
    assert.equal(rec176.agyBaselineTokens, expectedBaselineAfter174, '[R2-P1-2] normal hot path must NOT double-apply agyBaselineTokens EWMA')
    assert.equal(rec176.upstreamStepsEwma, stepsEwmaAfter176, '[R2-P1-2] normal hot path must NOT double-apply upstreamStepsEwma')

    nowMs += 610_000
    stampRequestClock(sess176, nowMs)
    await h1.ctx.waterfall('agent/before-request', { agent: { session: sess176 } }, async () => {})
    assert.equal(countCompactions(sess176), 1, 'cold >=600s unindexed Turn 176 (<360k) must still never bare-compact')
    assert.equal(autoCompactState(sess176).lastDecision?.skipped, 'unindexed-below-360k-hold')

    // 2. DEFER non-poisoning [P0-5]: post-compaction DEFER (82k -> 92k, no receipt) must NOT poison baseline or promote lastAgyCompactedTurn
    nowMs = 1_700_200_000_000
    const hDefer = makeAgyHarness()
    const sessDefer = hDefer.sessions.prepare('v383-a2-defer', { meta: { cwd: TEST_CWD } })
    sessDefer.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    appendTurn(sessDefer, 1, { inputTokens: 2000, cacheReadTokens: 60_000, contextPromptTokens: 62_000, steps: 1 }, { isFirst: true })
    appendTurn(sessDefer, 2, { inputTokens: 2000, cacheReadTokens: 70_000, contextPromptTokens: 72_000, steps: 1 })
    appendTurn(sessDefer, 3, { inputTokens: 2000, cacheReadTokens: 76_000, contextPromptTokens: 78_000, steps: 1 })
    appendTurn(sessDefer, 4, { inputTokens: 2000, cacheReadTokens: 80_000, contextPromptTokens: 82_000, steps: 1 })
    writeFileSync(
      path.join(handoffsDir, `main-spans-session-${sessDefer.id}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: sessDefer.id,
        commitNow: true,
        updatedAt: nowMs,
        spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'DEFER 前第一次压缩。', origin: 'main', updatedAt: nowMs }],
      }, null, 2),
      'utf8',
    )
    sessDefer.append('turn/start', { turn: 5 })
    await hDefer.ctx.waterfall('agent/before-request', { agent: { session: sessDefer } }, async () => {})
    assert.equal(countCompactions(sessDefer), 2, 'effectiveKeep=0 commits origin:main 1..2 + origin:pending 3..4')
    assert.equal(epochRecord(sessDefer).pendingAgyCompactedTurn, 4)

    // Turn 5 executes under DEFER (no agyCompactedInPlace, prompt grows 82k -> 92k)
    sessDefer.append('step/start', { turn: 5, step: 1 })
    sessDefer.append('user/message', { id: 'u-def-5', role: 'user', turn: 5, source: { kind: 'human' }, content: [{ type: 'text', text: 'DEFER turn 5' }] }, { surfaceOp: 'append' })
    sessDefer.append('assistant/chunk', {
      turn: 5,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 2000, cacheReadTokens: 90_000, contextPromptTokens: 92_000, steps: 1 } },
    })
    sessDefer.append('assistant/message', { turn: 5, step: 1, message: { id: 'a-def-5', role: 'assistant', source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' }, content: [{ type: 'text', text: 'DEFER reply 5' }] } }, { surfaceOp: 'append' })
    sessDefer.append('step/end', { turn: 5, step: 1 })
    sessDefer.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
    assert.equal(epochRecord(sessDefer).postCompactBaselineTokens, 0, 'online DEFER must NOT set postCompactBaselineTokens')
    assert.equal(epochRecord(sessDefer).lastAgyCompactedTurn, 0, 'online DEFER must NOT promote lastAgyCompactedTurn')

    // Cold persistence restore after DEFER must STILL refuse to poison baseline or promote turn
    const restoredDefer = hDefer.sessions.prepare(sessDefer.id, {
      seed: structuredClone(sessDefer.events),
      meta: structuredClone(sessDefer.header),
      seedSource: 'persistence',
    })
    restoredDefer.append('turn/start', { turn: 6 })
    await hDefer.ctx.waterfall('agent/before-request', { agent: { session: restoredDefer } }, async () => {})
    assert.equal(epochRecord(restoredDefer).postCompactBaselineTokens, 0, 'cold-restarted DEFER (82k->92k) must NOT poison postCompactBaselineTokens')
    assert.equal(epochRecord(restoredDefer).lastAgyCompactedTurn, 0, 'cold-restarted DEFER must NOT promote lastAgyCompactedTurn')
    assert.equal(epochRecord(restoredDefer).pendingAgyCompactedTurn, 4, 'cold-restarted DEFER must retain pendingAgyCompactedTurn anchored at preCompMaxClosedTurn=4')

    // Turn 6 finally runs /compact and delivers agyCompactedInPlace receipt with initialContextPromptTokens=64_000 (turn peak 72_000)
    restoredDefer.append('step/start', { turn: 6, step: 1 })
    restoredDefer.append('user/message', { id: 'u-def-6', role: 'user', turn: 6, source: { kind: 'human' }, content: [{ type: 'text', text: 'Real post-DEFER compact' }] }, { surfaceOp: 'append' })
    restoredDefer.append('assistant/chunk', {
      turn: 6,
      step: 1,
      chunk: {
        type: 'usage',
        usage: {
          inputTokens: 2000,
          cacheReadTokens: 70_000,
          contextPromptTokens: 72_000,
          initialContextPromptTokens: 64_000,
          steps: 2,
          agyCompactedInPlace: true,
        },
      },
    })
    restoredDefer.append('assistant/message', { turn: 6, step: 1, message: { id: 'a-def-6', role: 'assistant', source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' }, content: [{ type: 'text', text: 'Compacted reply 6' }] } }, { surfaceOp: 'append' })
    restoredDefer.append('step/end', { turn: 6, step: 1 })
    restoredDefer.append('turn/end', { turn: 6, reason: { kind: 'completed' } })
    restoredDefer.append('turn/start', { turn: 7 })
    await hDefer.ctx.waterfall('agent/before-request', { agent: { session: restoredDefer } }, async () => {})
    assert.equal(epochRecord(restoredDefer).postCompactBaselineTokens, 64_000, 'receipt must prefer initialContextPromptTokens (64k) over multi-step peak (72k)')
    assert.equal(epochRecord(restoredDefer).lastAgyCompactedTurn, 4)
    assert.equal(epochRecord(restoredDefer).pendingAgyCompactedTurn, 0)

    // 3. HMR hot-upgrade hydration (lastUsageScanSeq===currentMaxSeq, v3.8.3 fields empty) [P0-5](2) & [R2-P1-2]
    const hmrSess = h1.sessions.prepare('v383-a2-hmr-hydrate', {
      seed: structuredClone(sess176.events),
      meta: { ...structuredClone(sess176.header), id: 'v383-a2-hmr-hydrate' },
      seedSource: 'persistence',
    })
    const hmrRec = epochRecord(hmrSess)
    const hmrMaxSeq = hmrSess.events.at(-1).seq
    const hmrMinCompSeq = inspectSessionLog(hmrSess)._lastCompactionEndSeq
    hmrRec.lastUsageScanSeq = hmrMaxSeq
    hmrRec.upstreamUsage = { contextPromptTokens: 164_723, atSeq: hmrMaxSeq, atMs: nowMs }
    hmrRec.agyBaselineTokens = 44_000
    hmrRec.upstreamStepsEwma = 3.5
    hmrRec.postCompactBaselineTokens = 0
    hmrRec.postCompactBaselineCompSeq = -1
    hmrRec.pendingAgyCompactedTurn = 0
    hmrRec.lastAgyCompactedTurn = 0
    hmrRec._v383HydratedCompSeq = -2
    hmrRec.perTurnUpstreamPromptTokens.clear()

    await h1.ctx.waterfall('agent/before-request', { agent: { session: hmrSess } }, async () => {})
    assert.equal(hmrRec.postCompactBaselineTokens, 63_807, 'HMR hydration must reconstruct postCompactBaselineTokens even when lastUsageScanSeq===currentMaxSeq')
    assert.equal(hmrRec.lastAgyCompactedTurn, 173, 'HMR hydration must reconstruct lastAgyCompactedTurn from seq < minCompSeq')
    assert.equal(hmrRec.perTurnUpstreamPromptTokens.get(174), 63_807)
    assert.equal(hmrRec.perTurnUpstreamPromptTokens.get(175), 149_179)
    assert.equal(hmrRec.perTurnUpstreamPromptTokens.get(176), 164_723)
    assert.equal(hmrRec._v383HydratedCompSeq, hmrMinCompSeq)
    assert.equal(hmrRec.agyBaselineTokens, 44_000, '[R2-P1-2] HMR hydration must skip EWMA for already-scanned events')
    assert.equal(hmrRec.upstreamStepsEwma, 3.5, '[R2-P1-2] HMR hydration must not double-update upstreamStepsEwma')

    // 4. Single-sample restart fallback to full drainage (effectiveKeep=0) under Rule W when indexed
    nowMs = 1_700_300_000_000
    const hSingle = makeAgyHarness()
    const sessSingle = hSingle.sessions.prepare('v383-a2-single-sample', { meta: { cwd: TEST_CWD } })
    sessSingle.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-argon', contextWindow: 1_000_000 })
    writeFileSync(
      path.join(handoffsDir, `main-spans-session-${sessSingle.id}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: sessSingle.id,
        commitNow: false,
        updatedAt: nowMs,
        spans: [{ fromTurn: 1, toTurn: 6, turns: '1..6', summary: '单样本重启归档 T1..6。', origin: 'main', updatedAt: nowMs }],
      }, null, 2),
      'utf8',
    )
    for (let t = 1; t <= 5; t++) {
      appendTurn(sessSingle, t, null, { isFirst: t === 1, userRepeats: 40, asstRepeats: 40 })
    }
    appendTurn(sessSingle, 6, { inputTokens: 2000, cacheReadTokens: 198_000, contextPromptTokens: 200_000, steps: 2 }, { userRepeats: 40, asstRepeats: 40 })
    sessSingle.append('turn/start', { turn: 7 })
    nowMs += 610_000
    await hSingle.ctx.waterfall('agent/before-request', { agent: { session: sessSingle } }, async () => {})
    assert.equal(countCompactions(sessSingle), 1, '[P1-3] single-sample restart must drain closed turns cleanly when indexed')
    assert.equal(autoCompactState(sessSingle).lastDecision?.rule, 'W')
    assert.ok(autoCompactState(sessSingle).lastDecision?.D >= 100_000, `expected D_eff >= 100k, got ${autoCompactState(sessSingle).lastDecision?.D}`)

    // 5. [R2-P2-1] Rewind agySessionRebuilt with minCompSeq < 0 clears stale high turn numbers
    const rewindSess = { id: 'v383-a2-rewind', header: { id: 'v383-a2-rewind' }, events: [], surface: { nodes: [] } }
    const rewindRec = epochRecord(rewindSess)
    rewindRec.lastAgyCompactedTurn = 99
    rewindRec.perTurnUpstreamPromptTokens.set(100, 120_000)
    noteUsageCalibration(rewindSess, { inputTokens: 15_000, cacheReadTokens: 0, agySessionRebuilt: true }, 400, 10, { minCompSeq: -1 })
    assert.equal(rewindRec.lastAgyCompactedTurn, 0, '[R2-P2-1] rewind rebuild with no compaction history must clear stale lastAgyCompactedTurn')
    assert.equal(rewindRec.perTurnUpstreamPromptTokens.size, 0)
    assert.equal(rewindRec.postCompactBaselineTokens, 15_000)

    // 6. salience.js excludeCorrectionTurnIntervals filtering (§4.1(2) & [P2-3])
    const salEvents = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '不要用旧正则，改用状态机' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '要不要加个缓存？' }] } } },
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'human' }, content: [{ type: 'text', text: '先不用\n别改 index.js，下一步要不要先写单测？\n下一步：补全 salience.js 过滤单测' }] } },
    ]
    const salTailExcluded = collectSalience(salEvents, { excludeCorrectionTurnIntervals: [[1, 2]] })
    assert.deepEqual(salTailExcluded.corrections, [], 'excluded turn intervals must suppress corrections')
    assert.equal(salTailExcluded.openItems.some((x) => x.includes('要不要加个缓存')), false, 'user rejection in excluded turn must still close historical assistant proposal')
    assert.equal(salTailExcluded.openItems.some((x) => x.includes('别改 index.js')), false, '[P2-3] excluded correction line must NOT fall through into else-if openItems')
    assert.ok(salTailExcluded.openItems.some((x) => x.includes('补全 salience.js 过滤单测')), 'non-correction tail open item must remain intact')

    const salWithUncoveredTurn3 = collectSalience([
      ...salEvents,
      { type: 'user/message', surfaceOp: 'append', data: { turn: 3, source: { kind: 'human' }, content: [{ type: 'text', text: '必须保留回退开关，不要删备份' }] } },
    ], { excludeCorrectionTurnIntervals: [[1, 2]] })
    assert.deepEqual(salWithUncoveredTurn3.corrections, ['必须保留回退开关，不要删备份'], 'uncovered turn (even without turn/start, using data.turn) must keep corrections')
  } finally {
    Date.now = origDateNow
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})



// =============================================================================
// Stage 38 (v1.8) Regression Suite: T38-01, 02, 03(compact), 04, 06(a), 07, 08, 09, 10, 14, 16(e), 17, 18, 19
// =============================================================================

test('T38-01 & T38-02 & T38-03(compact): /compact host zero-crash contract, P1-1 frozen auto:true compactIfNeeded neutralization, dual-mode probe zero unhandledRejection, scoped fiber isolation, dispose() prototype restore & literal "/compact" pre-archive', async () => {
  const {
    takeoverNativeCompaction,
    epochRecord,
    AGY_BG_COMPACT_SYM,
  } = await import('../lib/index.js')
  const { BasicCompactionEngine } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction-basic', 'lib', 'index.js')).href)
  const { ManualCompactionError } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction', 'lib', 'index.js')).href)

  const VALID_CODES = new Set(['busy', 'cancelled', 'changed', 'summary', 'commit', 'persistence'])
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t38-01-'))
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const contextsToDispose = []

  try {
    delete globalThis[AGY_BG_COMPACT_SYM]

    // 1. T38-02: Real BasicCompactionEngine has Object.isFrozen(native.config) && native.config.auto === true (no own .auto)
    const hostCtx = new Context()
    contextsToDispose.push(hostCtx)
    hostCtx.provide('llm', {})
    const sessions = new SessionStore(hostCtx)
    const origHostPrepare = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => {
      const s = origHostPrepare(id, opts)
      if (s.header?.id) sessions.enter(s)
      return s
    }
    const tokenMeter = new TokenMeter(hostCtx)
    hostCtx.sessions = sessions
    hostCtx.tokenMeter = tokenMeter
    const native = new BasicCompactionEngine(hostCtx, { auto: true })
    assert.equal(Object.isFrozen(native.config), true)
    assert.equal(native.config.auto, true)
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactIfNeeded'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactNow'), false)

    let flushCalls = 0
    let failNextFlush = false
    const origFlush = typeof sessions.flush === 'function' ? sessions.flush.bind(sessions) : async () => {}
    sessions.flush = async (sess) => {
      flushCalls += 1
      if (failNextFlush) {
        failNextFlush = false
        throw new Error('simulated disk flush failure')
      }
      return origFlush(sess)
    }

    // Scoped proxy simulating expired Cordis plugin fiber: throws if .sessions or .tokenMeter is read after apply()
    let fiberExpired = false
    const scopedProxy = new Proxy(
      { compaction: native },
      {
        get(target, prop) {
          if (fiberExpired && (prop === 'sessions' || prop === 'tokenMeter')) {
            throw new Error(`CordisServiceAccessError: inactive fiber access to ${String(prop)}`)
          }
          return target[prop]
        },
      },
    )

    const disposeTakeover = takeoverNativeCompaction(scopedProxy, true, {
      ctx: hostCtx,
      sessions,
      tokenMeter,
      config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, handoffsDir, autoDigestMode: 'sealed' },
      logger: { info() {}, warn() {} },
    })
    fiberExpired = true

    // P1-1: compactIfNeeded returns null instead of running native pressure/overflow summarizer
    assert.equal(await native.compactIfNeeded({ session: {} }, 'pressure', new AbortController().signal), null)
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactIfNeeded'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactNow'), true)

    // Dual-mode async-rejecting probe test: zero unhandledRejection!
    const asyncRejectNative = {
      config: Object.freeze({ auto: true }),
      async compactNow() {
        throw new ManualCompactionError('busy', 'async rejected probe')
      },
    }
    const disposeAsyncProbe = takeoverNativeCompaction(
      { compaction: asyncRejectNative },
      true,
      { sessions, tokenMeter, config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR } },
    )
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(unhandled.length, 0, 'dual-mode sync/async probe must produce 0 unhandledRejection')
    disposeAsyncProbe()

    const makeAgent = (session, { busySync = false } = {}) => ({
      session,
      runMaintenance(fn) {
        if (busySync) throw new Error('agent is currently running a turn')
        return Promise.resolve().then(() => fn(new AbortController().signal))
      },
    })

    // Isolated domain session (with compactable closed turn) & empty session -> null ("No compactable history yet.")
    const rpSess = sessions.prepare('t38-01-rp', { meta: { cwd: path.join(TEST_CWD, 'isolated-domain') } })
    rpSess.__rpGuardianSession = true
    rpSess.append('turn/start', { turn: 1 })
    rpSess.append('user/message', { id: 'urp-1', role: 'user', turn: 1, source: { kind: 'human' }, content: [{ type: 'text', text: 'rp turn 1' }] }, { surfaceOp: 'append' })
    rpSess.append('assistant/message', { turn: 1, step: 1, message: { id: 'arp-1', role: 'assistant', content: [{ type: 'text', text: 'rp reply 1' }] } }, { surfaceOp: 'append' })
    rpSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(await native.compactNow(makeAgent(rpSess), new AbortController().signal, 1), null, 'RP session with closed turns must return null via isRpSessionExempt')

    const emptySess = sessions.prepare('t38-01-empty', { meta: { cwd: TEST_CWD } })
    assert.equal(await native.compactNow(makeAgent(emptySess), new AbortController().signal, 2), null)

    // Busy session (sync throw from runMaintenance & openTurn !== null) -> real ManualCompactionError with valid 6-enum code
    await assert.rejects(
      () => native.compactNow(makeAgent(emptySess, { busySync: true }), new AbortController().signal, 3),
      (err) => err instanceof ManualCompactionError && VALID_CODES.has(err.code) && err.code === 'busy',
    )

    const openTurnSess = sessions.prepare('t38-01-open', { meta: { cwd: TEST_CWD } })
    openTurnSess.append('turn/start', { turn: 1 })
    await assert.rejects(
      () => native.compactNow(makeAgent(openTurnSess), new AbortController().signal, 4),
      (err) => err instanceof ManualCompactionError && err.code === 'busy',
    )

    // Normal AGY manual /compact: uses hostDeps closure (0 scoped.sessions error), sets summarySeq & _v383HydratedCompSeq, calls bridge.runManualSlashPreCompact
    let manualBridgeCalls = 0
    let pendingOnlyMode = false
    globalThis[AGY_BG_COMPACT_SYM] = {
      getManualCompactBlockReason: () => null,
      hasPendingDeferredCompaction: () => pendingOnlyMode,
      runManualSlashPreCompact: async (payload) => {
        manualBridgeCalls += 1
        assert.ok(Array.isArray(payload.messages))
        return { status: 'COMPACTED_IN_PLACE', usage: { contextTokens: 58_000 } }
      },
      canSyncCompactionOnNextTurn: () => true,
    }

    const agyManualSess = sessions.prepare('t38-01-agy-ok', { meta: { cwd: TEST_CWD } })
    agyManualSess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (const t of [1, 2, 3]) {
      agyManualSess.append('turn/start', { turn: t })
      agyManualSess.append('user/message', { id: `um-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Manual prompt ${t}` }] }, { surfaceOp: 'append' })
      agyManualSess.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 90_000, contextPromptTokens: 91_000, steps: 1 } } })
      agyManualSess.append('assistant/message', { turn: t, step: 1, message: { id: `am-${t}`, role: 'assistant', content: [{ type: 'text', text: `Manual reply ${t}` }] } }, { surfaceOp: 'append' })
      agyManualSess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    writeFileSync(path.join(handoffsDir, `main-spans-session-${agyManualSess.id}.json`), JSON.stringify({
      version: 1,
      dshSessionId: agyManualSess.id,
      commitNow: false,
      updatedAt: Date.now(),
      spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: '手动 /compact 归档 T1..3。', origin: 'main', updatedAt: Date.now() }],
    }, null, 2), 'utf8')

    const manualRes = await native.compactNow(makeAgent(agyManualSess), new AbortController().signal, 77)
    assert.ok(manualRes && Array.isArray(manualRes.shadowedSeqs) && manualRes.shadowedSeqs.length > 0)
    assert.equal(Number.isSafeInteger(manualRes.summarySeq) && manualRes.summarySeq >= 0, true, 'summarySeq must be non-negative safe integer, never null')
    const lastSummaryEv = [...agyManualSess.events].reverse().find((e) => e.type === 'compaction/summary')
    const lastEndEv = [...agyManualSess.events].reverse().find((e) => e.type === 'compaction/end')
    const lastCpMsgEv = [...agyManualSess.events].reverse().find((e) => e.type === 'user/message' && e.data?.source?.plugin === 'compact')
    assert.equal(manualRes.summarySeq, lastSummaryEv.seq)
    assert.equal(lastCpMsgEv?.data?.source?.sourceCommandId, 77)
    assert.equal(epochRecord(agyManualSess)._v383HydratedCompSeq, lastEndEv.seq)
    assert.equal(epochRecord(agyManualSess).pendingDshCompactedTurn, 3)
    assert.equal(epochRecord(agyManualSess).pendingAgyUpstreamTurn, 3)
    assert.equal(manualBridgeCalls, 1)
    assert.ok(flushCalls >= 1)

    // Pending upstream sync only (0 new DSH closed turns):
    // - with prior compaction/summary -> reuses valid integer summarySeq;
    // - with 0 compaction/summary events (emptySess) -> omits summarySeq key (never summarySeq: null!)
    pendingOnlyMode = true
    const syncWithPriorRes = await native.compactNow(makeAgent(agyManualSess), new AbortController().signal, 78)
    assert.equal(Number.isSafeInteger(syncWithPriorRes.summarySeq) && syncWithPriorRes.summarySeq >= 0, true)
    const emptyAgySess = sessions.prepare('t38-01-agy-sync-empty', { meta: { cwd: TEST_CWD } })
    emptyAgySess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const syncOnlyRes = await native.compactNow(makeAgent(emptyAgySess), new AbortController().signal, 79)
    assert.deepEqual(syncOnlyRes.shadowedSeqs, [])
    assert.equal('summarySeq' in syncOnlyRes, false, '0-summary-event upstream sync must omit summarySeq, never return null')
    pendingOnlyMode = false

    // Persistence flush failure -> ManualCompactionError('persistence')
    const flushFailSess = sessions.prepare('t38-01-flush-fail', { meta: { cwd: TEST_CWD } })
    flushFailSess.append('turn/start', { turn: 1 })
    flushFailSess.append('user/message', { id: 'uf-1', role: 'user', turn: 1, source: { kind: 'human' }, content: [{ type: 'text', text: 'hi' }] }, { surfaceOp: 'append' })
    flushFailSess.append('assistant/message', { turn: 1, step: 1, message: { id: 'af-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' })
    flushFailSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    failNextFlush = true
    await assert.rejects(
      () => native.compactNow(makeAgent(flushFailSess), new AbortController().signal, 79),
      (err) => err instanceof ManualCompactionError && err.code === 'persistence',
    )

    // dispose() uses delete to restore prototype chain cleanly
    disposeTakeover()
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactIfNeeded'), false, 'dispose() must delete own compactIfNeeded')
    assert.equal(Object.prototype.hasOwnProperty.call(native, 'compactNow'), false, 'dispose() must delete own compactNow')
    assert.equal(native.compactIfNeeded, BasicCompactionEngine.prototype.compactIfNeeded)
    assert.equal(native.compactNow, BasicCompactionEngine.prototype.compactNow)

    // 2. T38-03 (dsh-context-compact half) & §3.4: Literal "/compact" before-request pre-archive + >=140k best-effort flush
    const pluginCtx = new Context()
    contextsToDispose.push(pluginCtx)
    pluginCtx.provide('tools', { register() { return () => {} } })
    pluginCtx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    pluginCtx.sessions = sessions
    pluginCtx.tokenMeter = tokenMeter
    apply(pluginCtx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    let syncGateCalls = []
    let allowLiteralSync = false
    globalThis[AGY_BG_COMPACT_SYM] = {
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncGateCalls.push({ sid, opts })
        return allowLiteralSync
      },
    }

    const litSess = sessions.prepare('t38-03-literal-slash', { meta: { cwd: TEST_CWD } })
    litSess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (const [t, tok] of [[1, 80_000], [2, 150_000]]) {
      litSess.append('turn/start', { turn: t })
      litSess.append('user/message', { id: `ul-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Turn ${t} body` }] }, { surfaceOp: 'append' })
      litSess.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 1 } } })
      litSess.append('assistant/message', { turn: t, step: 1, message: { id: `al-${t}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${t}` }] } }, { surfaceOp: 'append' })
      litSess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    // Open Turn 3 with literal "/compact" + injected watch tail-note
    litSess.append('turn/start', { turn: 3 })
    litSess.append('user/message', {
      id: 'ul-3',
      role: 'user',
      turn: 3,
      source: { kind: 'human' },
      content: [{ type: 'text', text: '/compact\n[⌚ 23:10 HR 68]' }],
    }, { surfaceOp: 'append' })

    // When canSyncCompactionOnNextTurn === false -> 0 compaction/end writes, still best-effort flushes at >=140k
    const flushBefore = flushCalls
    await pluginCtx.waterfall('agent/before-request', { agent: { session: litSess } }, async () => {})
    assert.equal(litSess.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.ok(flushCalls > flushBefore, 'u=150k (>=140k) before-request must trigger best-effort sessions.flush')
    assert.deepEqual(syncGateCalls.at(-1)?.opts, { urgent: true, respectRelay: false })

    // When canSyncCompactionOnNextTurn === true -> pre-archives Turns 1..2 (< openTurn 3)
    allowLiteralSync = true
    await pluginCtx.waterfall('agent/before-request', { agent: { session: litSess } }, async () => {})
    assert.ok(litSess.events.filter((e) => e.type === 'compaction/end').length >= 1, 'literal "/compact" open turn must pre-archive closed turns 1..2')
    assert.equal(epochRecord(litSess).pendingDshCompactedTurn, 2)
    assert.equal(epochRecord(litSess).pendingAgyUpstreamTurn, 2)
    assert.equal(epochRecord(litSess)._v383HydratedCompSeq, inspectSessionLog(litSess)._lastCompactionEndSeq)
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38-04: Phenomenon A atomic pre-check, commitNow non-disarming under active relay/openTurn, cold-start urgent pass-through, subscribeBackgroundWorkDrained 1.5s debounce & 12-step backoff', async () => {
  const { AGY_BG_COMPACT_SYM, AGY_BG_RETRY_BACKOFF_MS } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')

  assert.equal(AGY_BG_RETRY_BACKOFF_MS.length, 12)
  assert.deepEqual(AGY_BG_RETRY_BACKOFF_MS.slice(0, 4), [60_000, 120_000, 180_000, 300_000])

  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t38-04-'))
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  const contextsToDispose = []

  let nowMs = 1_710_000_000_000
  let nextId = 1
  const timers = new Map()
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++
    const ms = Math.max(0, Number(delay) || 0)
    const h = { id, fn, args, delay: ms, runAt: nowMs + ms, cleared: false, unref() { return this } }
    timers.set(id, h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    if (h && typeof h === 'object' && h.id) { h.cleared = true; timers.delete(h.id) }
    else timers.delete(h)
  }
  Date.now = () => nowMs
  const advance = (delta) => {
    const target = nowMs + delta
    while (true) {
      let next = null
      for (const e of timers.values()) {
        if (!e.cleared && e.runAt <= target && (!next || e.runAt < next.runAt || (e.runAt === next.runAt && e.id < next.id))) next = e
      }
      if (!next) break
      timers.delete(next.id)
      nowMs = Math.max(nowMs, next.runAt)
      next.fn(...next.args)
    }
    nowMs = Math.max(nowMs, target)
  }

  try {
    let drainListener = null
    let canRunBg = false
    let hasRelayChild = true
    let liveSessionExists = true
    const bgPayloads = []

    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => liveSessionExists,
      canRunBackgroundPreCompact: () => canRunBg && !hasRelayChild,
      canSyncCompactionOnNextTurn: (_sid, opts = {}) => {
        if (!liveSessionExists) return Boolean(opts.urgent)
        if (opts.respectRelay && hasRelayChild) return false
        return !hasRelayChild
      },
      scheduleBackgroundPreCompact: (p) => {
        bgPayloads.push(p)
        return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' })
      },
      subscribeBackgroundWorkDrained: (cb) => {
        drainListener = cb
        return () => { if (drainListener === cb) drainListener = null }
      },
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => {
      const s = origPrep(id, opts)
      if (s.header?.id) sessions.enter(s)
      return s
    }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    // 1. Turn 1 open with 0 closed turns + commitNow:true -> insufficient-closed-turns MUST NOT disarm commitNow!
    const sess = sessions.prepare('t38-04-main', { meta: { cwd: TEST_CWD } })
    sess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const ledgerPath = path.join(handoffsDir, `main-spans-session-${sess.id}.json`)
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      dshSessionId: sess.id,
      commitNow: true,
      updatedAt: nowMs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: '现象A测试 T1..2', origin: 'main', updatedAt: nowMs }],
    }, null, 2), 'utf8')

    sess.append('turn/start', { turn: 1 })
    await ctx.waterfall('agent/before-request', { agent: { session: sess } }, async () => {})
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).commitNow, true, '0 closed turns must NEVER disarm commitNow')

    // Complete Turns 1 & 2 to 190k while relay child is active -> turn/end & backoff retries fail-closed without writing compaction/end or disarming commitNow!
    sess.append('user/message', { id: 'u1', role: 'user', turn: 1, source: { kind: 'human' }, content: [{ type: 'text', text: 'T1' }] }, { surfaceOp: 'append' })
    sess.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 90_000, contextPromptTokens: 91_000, steps: 1 } } })
    sess.append('assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'A1' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    sess.append('turn/start', { turn: 2 })
    sess.append('user/message', { id: 'u2', role: 'user', turn: 2, source: { kind: 'human' }, content: [{ type: 'text', text: 'T2' }] }, { surfaceOp: 'append' })
    sess.append('assistant/chunk', { turn: 2, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 189_000, contextPromptTokens: 190_000, steps: 1 } } })
    sess.append('assistant/message', { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'A2' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    advance(0)
    assert.equal(sess.events.filter((e) => e.type === 'compaction/end').length, 0, 'busy relay must block DSH commit')
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).commitNow, true, 'deferred bg precheck must NOT disarm commitNow')

    // Verify exponential backoff sequence [60s, 120s, 180s, 300s]
    const observedDelays = []
    for (const expectedDelay of [60_000, 120_000, 180_000, 300_000]) {
      const armed = [...timers.values()]
      assert.equal(armed.length, 1)
      observedDelays.push(armed[0].delay)
      assert.equal(armed[0].delay, expectedDelay)
      advance(expectedDelay)
    }
    assert.deepEqual(observedDelays, [60_000, 120_000, 180_000, 300_000])
    assert.equal(sess.events.filter((e) => e.type === 'compaction/end').length, 0)

    // Rule W foreground before-request with commitNow=false & hasRelayChild=true -> deferred via respectRelay:true
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      dshSessionId: sess.id,
      commitNow: false,
      updatedAt: nowMs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: '现象A测试 T1..2', origin: 'main', updatedAt: nowMs }],
    }, null, 2), 'utf8')
    sess.append('turn/start', { turn: 3 })
    await ctx.waterfall('agent/before-request', { agent: { session: sess } }, async () => {})
    assert.equal(autoCompactState(sess).lastDecision?.skipped, 'agy-passthrough-deferred')
    assert.equal(sess.events.filter((e) => e.type === 'compaction/end').length, 0)
    sess.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    advance(0) // flush turn/end 0ms post-turn timer while relay child is still active
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      dshSessionId: sess.id,
      commitNow: true,
      updatedAt: nowMs,
      spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: '现象A测试 T1..3', origin: 'main', updatedAt: nowMs }],
    }, null, 2), 'utf8')

    // 2. Relay finishes -> subscribeBackgroundWorkDrained fires -> 1.5s debounce -> relay-drained commits & schedules bg pre-compact!
    assert.equal(typeof drainListener, 'function', 'plugin must subscribe to subscribeBackgroundWorkDrained')
    hasRelayChild = false
    canRunBg = true
    drainListener(sess.id, 'relay-drained')
    advance(1_000)
    assert.equal(bgPayloads.length, 0, '1.5s debounce must wait before firing')
    advance(500)
    assert.equal(sess.events.filter((e) => e.type === 'compaction/end').length, 1, 'relay-drained must commit DSH compaction after 1.5s debounce')
    assert.equal(bgPayloads.length, 1)
    assert.equal(bgPayloads[0].trigger, 'relay-drained')
    assert.equal(bgPayloads[0].rule, 'M')
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).commitNow, false, 'commitNow disarmed only after real commit')

    // 3. Cold-start urgent pass-through (liveSessionExists = false, urgent: true returns true)
    liveSessionExists = false
    const coldSess = sessions.prepare('t38-04-cold-urgent', { meta: { cwd: TEST_CWD } })
    coldSess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    coldSess.append('turn/start', { turn: 1 })
    coldSess.append('user/message', { id: 'uc1', role: 'user', turn: 1, source: { kind: 'human' }, content: [{ type: 'text', text: 'cold' }] }, { surfaceOp: 'append' })
    coldSess.append('assistant/chunk', { turn: 1, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 365_000, contextPromptTokens: 366_000, steps: 1 } } })
    coldSess.append('assistant/message', { turn: 1, step: 1, message: { id: 'ac1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' })
    coldSess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    coldSess.append('turn/start', { turn: 2 })
    await ctx.waterfall('agent/before-request', { agent: { session: coldSess } }, async () => {})
    assert.equal(coldSess.events.filter((e) => e.type === 'compaction/end').length, 1, 'cold-start urgent Rule C must pass through when no live session exists')
  } finally {
    timers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38-06(a) & T38-07: orthogonal pendingDshCompactedTurn / pendingAgyUpstreamTurn pruning (IN_PLACE vs REBUILD) & allowZeroSavings 6-point pass-through without to:"auto"', async () => {
  const {
    epochRecord,
    noteUsageCalibration,
    commitSegmentedAgySpans,
    collectUncompactedClosedTurnTokens,
  } = await import('../lib/index.js')

  // 1. T38-06(a): IN_PLACE vs REBUILD orthogonal pruning on misaligned legacy state (pendingDsh=8, pendingAgy=10)
  const makeStubSess = (id) => ({ id, header: { id }, events: [], surface: { nodes: [] } })

  const inPlaceSess = makeStubSess('t38-06-inplace')
  const recIn = epochRecord(inPlaceSess)
  recIn.pendingDshCompactedTurn = 8
  recIn.pendingAgyUpstreamTurn = 10
  for (const t of [7, 8, 9, 10, 11]) recIn.perTurnUpstreamPromptTokens.set(t, t * 10_000)
  noteUsageCalibration(inPlaceSess, { inputTokens: 50_000, cacheReadTokens: 0, agyCompactedInPlace: true }, 300, 11, { minCompSeq: 5 })
  assert.equal(recIn.lastDshCompactedTurn, 8)
  assert.equal(recIn.lastAgyCompactedTurn, 10)
  assert.deepEqual([...recIn.perTurnUpstreamPromptTokens.keys()], [11], 'IN_PLACE must prune up to pendingAgyUpstreamTurn=10')

  const rebuildSess = makeStubSess('t38-06-rebuild')
  const recRb = epochRecord(rebuildSess)
  recRb.pendingDshCompactedTurn = 8
  recRb.pendingAgyUpstreamTurn = 10
  for (const t of [7, 8, 9, 10, 11]) recRb.perTurnUpstreamPromptTokens.set(t, t * 10_000)
  noteUsageCalibration(rebuildSess, { inputTokens: 20_000, cacheReadTokens: 0, agySessionRebuilt: true }, 300, 11, { minCompSeq: 5 })
  assert.equal(recRb.lastDshCompactedTurn, 8)
  assert.equal(recRb.lastAgyCompactedTurn, 8, 'REBUILD must align lastAgyCompactedTurn to DSH compacted turn 8')
  assert.deepEqual([...recRb.perTurnUpstreamPromptTokens.keys()].sort((a, b) => a - b), [9, 10, 11], 'REBUILD must preserve uncompacted turns 9..10 on rebuilt session')

  // 2. T38-07: 2 tiny DSH turns (~12 local tokens) vs longer summary + 105k upstream usage -> allowZeroSavings passes all 6 layers without to:'auto'
  const { sessions, tokenMeter } = await createTestHarness()
  const tinySess = sessions.prepare('t38-07-tiny-2turns', { meta: { cwd: TEST_CWD } })
  for (const t of [1, 2]) {
    tinySess.append('turn/start', { turn: t })
    tinySess.append('user/message', { id: `ut-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: 'hi' }] }, { surfaceOp: 'append' })
    tinySess.append('assistant/message', { turn: t, step: 1, message: { id: `at-${t}`, role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' })
    tinySess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
  }
  const longSummary = '长摘要超过本地两轮极短消息体积但上游工具占了 105k tokens，验证 allowZeroSavings 六处透传零报错。'.repeat(6)

  // Direct planSpanCompaction (planTurnsSpanCompaction & planContinuousSlice) with allowZeroSavings: true & sourceCommandId
  const turnsPlan = planSpanCompaction(tinySess, tokenMeter, {
    turns: ['1..2'],
    summary: longSummary,
    origin: 'main',
    allowZeroSavings: true,
    sourceCommandId: 901,
  }, 0)
  assert.equal(turnsPlan.allowZeroSavings, true)
  assert.equal(turnsPlan.sourceCommandId, 901)

  const slicePlan = planSpanCompaction(tinySess, tokenMeter, {
    from: 'turn:1',
    to: 'turn:2',
    summary: longSummary,
    origin: 'main',
    allowZeroSavings: true,
    sourceCommandId: 902,
  }, 0)
  assert.equal(slicePlan.allowZeroSavings, true)
  assert.equal(slicePlan.sourceCommandId, 902)

  // commitSegmentedAgySpans uses explicit turn:1..turn:2 (never to:'auto') and commits 2-turn 105k cleanly
  const uncompMap = collectUncompactedClosedTurnTokens(tinySess, inspectSessionLog(tinySess))
  const seg = commitSegmentedAgySpans(tinySess, tokenMeter, {
    compClosed: [1, 2],
    healedLedgerSpans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: longSummary, origin: 'main' }],
    uncompactedTurnTokens: uncompMap,
    upstreamShadowedTokens: 105_000,
    sourceCommandId: 903,
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR },
  })
  assert.equal(seg.committedList.length, 1)
  assert.equal(seg.lastCommittedToTurn, 2)
  const cpMsgEv = [...tinySess.events].reverse().find((e) => e.type === 'user/message' && e.data?.source?.plugin === 'compact')
  assert.equal(cpMsgEv?.data?.source?.sourceCommandId, 903)
})

test('T38-08 & T38-09: main-session full watermark matrix (600s gating, legacy origin:auto non-blocking, <360k unindexed zero bare cut, 360k Rule C) & MAX_AUTO_SPAN_TURNS=8 chunking', async () => {
  const {
    AGY_BG_COMPACT_SYM,
    splitCompactionTurnChunks,
    MAX_AUTO_SPAN_TURNS,
  } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')

  assert.equal(MAX_AUTO_SPAN_TURNS, 8)

  // 1. T38-09: splitCompactionTurnChunks 30 turns -> 4 chunks; origin:main 1..8 + 9..9 (<200 tok) never merges; pending + pending (<200 tok) merges
  const turns30 = Array.from({ length: 30 }, (_, i) => i + 1)
  const tokMap30 = new Map(turns30.map((t) => [t, 500]))
  const chunks30 = splitCompactionTurnChunks(turns30, [], { turnTokens: tokMap30 })
  assert.equal(chunks30.length, 4)
  assert.deepEqual(chunks30.map((c) => [c.fromTurn, c.toTurn]), [[1, 8], [9, 16], [17, 24], [25, 30]])

  const tokTiny9 = new Map(Array.from({ length: 9 }, (_, i) => [i + 1, i + 1 === 9 ? 80 : 500]))
  const crossOrigin = splitCompactionTurnChunks(
    Array.from({ length: 9 }, (_, i) => i + 1),
    [{ fromTurn: 1, toTurn: 8, turns: '1..8', summary: '主模型总结 1..8', origin: 'main' }],
    { turnTokens: tokTiny9 },
  )
  assert.equal(crossOrigin.length, 2, 'origin:main (1..8) + pending (9..9 <200 tok) must NEVER cross-origin merge')
  assert.equal(crossOrigin[0].origin, 'main')
  assert.equal(crossOrigin[1].origin, 'pending')

  const samePending = splitCompactionTurnChunks(
    Array.from({ length: 9 }, (_, i) => i + 1),
    [],
    { turnTokens: tokTiny9 },
  )
  assert.equal(samePending.length, 1, 'two pending chunks with trailing 1-turn <200 tok must merge')
  assert.deepEqual([samePending[0].fromTurn, samePending[0].toTurn], [1, 9])

  // 2. T38-08: Main-session watermark matrix & legacy origin:auto non-blocking
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t38-08-'))
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  const contextsToDispose = []
  let nowMs = 1_720_000_000_000
  let nextId = 1
  const timers = new Map()
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++
    const ms = Math.max(0, Number(delay) || 0)
    const h = { id, fn, args, delay: ms, runAt: nowMs + ms, cleared: false, unref() { return this } }
    timers.set(id, h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    if (h && typeof h === 'object' && h.id) { h.cleared = true; timers.delete(h.id) }
    else timers.delete(h)
  }
  Date.now = () => nowMs
  const advance = (delta) => {
    const target = nowMs + delta
    while (true) {
      let next = null
      for (const e of timers.values()) {
        if (!e.cleared && e.runAt <= target && (!next || e.runAt < next.runAt || (e.runAt === next.runAt && e.id < next.id))) next = e
      }
      if (!next) break
      timers.delete(next.id)
      nowMs = Math.max(nowMs, next.runAt)
      next.fn(...next.args)
    }
    nowMs = Math.max(nowMs, target)
  }

  try {
    const bgPayloads = []
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: () => true,
      scheduleBackgroundPreCompact: (p) => { bgPayloads.push(p); return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' }) },
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const addClosed = (s, t, tok) => {
      s.append('turn/start', { turn: t })
      if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Prompt ${t}` }] }, { surfaceOp: 'append' })
      s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 1 } } })
      s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${t}` }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    // (a) < 140k (135k indexed): 0 timers & 0 compactions even after 610s
    const sLow = sessions.prepare('t38-08-low-135k', { meta: { cwd: TEST_CWD } })
    sLow.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sLow.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sLow.id, commitNow: false, updatedAt: nowMs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: '归档 1..2', origin: 'main', updatedAt: nowMs }],
    }), 'utf8')
    addClosed(sLow, 1, 90_000)
    addClosed(sLow, 2, 135_000)
    advance(0)
    assert.equal(timers.size, 0, '<140k must arm 0 idle timers')
    advance(610_000)
    assert.equal(sLow.events.filter((e) => e.type === 'compaction/end').length, 0)

    // (b) 140k..179k (158k) with legacy origin:auto checkpoint on Turns 1..2 + origin:main on Turns 3..4 -> NOT blocked by origin:auto, arms 600s, fires at 610s
    const sLegacyAuto = sessions.prepare('t38-08-legacy-auto-158k', { meta: { cwd: TEST_CWD } })
    sLegacyAuto.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    addClosed(sLegacyAuto, 1, 50_000)
    addClosed(sLegacyAuto, 2, 80_000)
    timers.clear()
    const legacyPlan = planSpanCompaction(sLegacyAuto, ctx.tokenMeter, {
      from: 'turn:1',
      to: 'turn:2',
      summary: '@auto',
      origin: 'auto',
      allowZeroSavings: true,
    }, 0)
    commitSpanCompaction(sLegacyAuto, ctx.tokenMeter, legacyPlan)
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sLegacyAuto.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sLegacyAuto.id, commitNow: false, updatedAt: nowMs,
      spans: [{ fromTurn: 3, toTurn: 4, turns: '3..4', summary: '新章节 3..4', origin: 'main', updatedAt: nowMs }],
    }), 'utf8')
    addClosed(sLegacyAuto, 3, 120_000)
    addClosed(sLegacyAuto, 4, 158_000)
    advance(0)
    assert.equal(timers.size, 1, 'legacy origin:auto checkpoint must NOT block 600s timer when remaining turns are origin:main')
    assert.equal([...timers.values()][0].delay, 600_000, 'timer must be 600s, never 305s')
    advance(305_000)
    assert.equal(bgPayloads.length, 0, 'must NOT fire at 305s')
    advance(305_000)
    assert.equal(bgPayloads.length, 1, 'must fire Rule A-indexed-cold at >=600s')
    assert.equal(bgPayloads[0].rule, 'A-indexed-cold')

    // (c) 240k unindexed (<360k): 0 timers & 0 compactions even after 610s cold idle
    const sUnidx240 = sessions.prepare('t38-08-unidx-240k', { meta: { cwd: TEST_CWD } })
    sUnidx240.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    addClosed(sUnidx240, 1, 120_000)
    addClosed(sUnidx240, 2, 240_000)
    advance(0)
    assert.equal(autoCompactState(sUnidx240).lastDecision?.skipped, 'awaiting-main-index-180k')
    assert.equal(timers.size, 0, '240k unindexed must NOT arm 600s timer')
    advance(610_000)
    assert.equal(sUnidx240.events.filter((e) => e.type === 'compaction/end').length, 0)
  } finally {
    timers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38-10 & T38-18(c): COMPACT_HOOKS_SYM.decideAgyCompactTailNote dual-coordinate unindexedThroughOpenTurn, freshness gate, steer non-consumption, 8N reset & [180k..330k] + 2-turn ladder', async () => {
  const { COMPACT_HOOKS_SYM, decideAgyCompactTailNote } = await import('../lib/index.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t38-10-'))
  try {
    const { ctx, sessions, tokenMeter } = await createTestHarness()
    ctx.sessions = sessions
    ctx.tokenMeter = tokenMeter
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      topicIndexing: false,
    })
    const hookFn = globalThis[COMPACT_HOOKS_SYM]?.decideAgyCompactTailNote
    assert.equal(typeof hookFn, 'function')

    // Isolated domain & child sessions muted
    const rpSess = sessions.prepare('t38-10-rp', { meta: { cwd: path.join(TEST_CWD, 'isolated-domain') } })
    assert.equal(hookFn({ sessionObj: rpSess, upstreamTokens: 210_000 }).inject, false)
    const childSess = sessions.prepare('t38-10-child', { meta: { cwd: TEST_CWD, delegationDepth: 1 } })
    childSess.externalCallerId = 'relay-worker-1'
    assert.equal(hookFn({ sessionObj: childSess, upstreamTokens: 210_000 }).inject, false)

    const sess = sessions.prepare('t38-10-main', { meta: { cwd: TEST_CWD } })
    sess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const closeTurn = (t) => {
      sess.append('turn/start', { turn: t })
      sess.append('user/message', { id: `u-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `P${t}` }] }, { surfaceOp: 'append' })
      sess.append('assistant/message', { turn: t, step: 1, message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `A${t}` }] } }, { surfaceOp: 'append' })
      sess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    // 7 closed turns + open Turn 8 -> unindexedThroughOpenTurn = 8 -> routine-8n!
    for (let t = 1; t <= 7; t++) closeTurn(t)
    sess.append('turn/start', { turn: 8 })
    sess.append('user/message', { id: 'u-8', role: 'user', turn: 8, source: { kind: 'human' }, content: [{ type: 'text', text: 'P8' }] }, { surfaceOp: 'append' })

    // Post-compact freshness with stale 295k + awaitingPostCompactUsage:true -> MUST NOT emit cut-180k; emits routine-8n with ~?k!
    const freshCheck = decideAgyCompactTailNote({
      sessionObj: sess,
      upstreamTokens: 295_000,
      awaitingPostCompactUsage: true,
    }, { handoffsDir })
    assert.equal(freshCheck.inject, true)
    assert.equal(freshCheck.mode, 'routine-8n', 'awaitingPostCompactUsage must suppress stale 295k cut-180k')
    assert.match(freshCheck.note, /contextTokens=~\?k:/)
    assert.equal(freshCheck.note.slice(1, -1).includes(']'), false, 'zero inner ] allowed inside [context-compact-hint ...]')
    // Steer occurred -> do NOT call commit() -> next call on Turn 8 still triggers!
    const retryAfterSteer = decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 95_000 }, { handoffsDir })
    assert.equal(retryAfterSteer.inject, true)
    assert.equal(retryAfterSteer.mode, 'routine-8n')
    retryAfterSteer.commit()
    // Same bucket after commit -> silent
    assert.equal(decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 98_000 }, { handoffsDir }).inject, false)

    // Index Turns 1..8 -> 8N bucket resets to 0 -> wave 2 (Turns 9..16) triggers routine-8n again!
    sess.append('assistant/message', { turn: 8, step: 1, message: { id: 'a-8', role: 'assistant', content: [{ type: 'text', text: 'A8' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 8, reason: { kind: 'completed' } })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sess.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sess.id, commitNow: false, updatedAt: Date.now(),
      spans: [{ fromTurn: 1, toTurn: 8, turns: '1..8', summary: '归档 1..8', origin: 'main', updatedAt: Date.now() }],
    }), 'utf8')
    // Dual-coordinate check: Turns 1..8 indexed, open Turn 9 enters at 190k -> unindexedThroughOpenTurn = 1 -> MUST emit mode=cut-180k!
    sess.append('turn/start', { turn: 9 })
    sess.append('user/message', { id: 'u-9', role: 'user', turn: 9, source: { kind: 'human' }, content: [{ type: 'text', text: 'P9' }] }, { surfaceOp: 'append' })
    const cutAtT9 = decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 190_000 }, { handoffsDir })
    assert.equal(cutAtT9.inject, true)
    assert.equal(cutAtT9.mode, 'cut-180k', 'Turns 1..8 indexed + open Turn 9 at 190k must trigger mode=cut-180k via unindexedThroughOpenTurn=1')
    assert.match(cutAtT9.note, /unindexedTurns=1 contextTokens=~190k:/)
    assert.equal(cutAtT9.note.includes('2x 计费'), false)
    assert.equal(cutAtT9.note.slice(1, -1).includes(']'), false)
    cutAtT9.commit()

    // T38-18(c) ladder: Turn 10 (+1 turn, 192k same 180k tier) -> silent; Turn 11 (+2 turns, 195k same 180k tier) -> gentle repeat; Turn 12 (205k >=200k tier) -> immediate + 2x/MRCR warning!
    sess.append('assistant/message', { turn: 9, step: 1, message: { id: 'a-9', role: 'assistant', content: [{ type: 'text', text: 'A9' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 9, reason: { kind: 'completed' } })
    sess.append('turn/start', { turn: 10 })
    sess.append('user/message', { id: 'u-10', role: 'user', turn: 10, source: { kind: 'human' }, content: [{ type: 'text', text: 'P10' }] }, { surfaceOp: 'append' })
    assert.equal(decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 192_000 }, { handoffsDir }).inject, false, '+1 turn in same 180k tier must stay quiet')

    sess.append('assistant/message', { turn: 10, step: 1, message: { id: 'a-10', role: 'assistant', content: [{ type: 'text', text: 'A10' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 10, reason: { kind: 'completed' } })
    sess.append('turn/start', { turn: 11 })
    sess.append('user/message', { id: 'u-11', role: 'user', turn: 11, source: { kind: 'human' }, content: [{ type: 'text', text: 'P11' }] }, { surfaceOp: 'append' })
    const repeatT11 = decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 195_000 }, { handoffsDir })
    assert.equal(repeatT11.inject, true, '+2 turns in same tier must gently re-prompt')
    repeatT11.commit()

    sess.append('assistant/message', { turn: 11, step: 1, message: { id: 'a-11', role: 'assistant', content: [{ type: 'text', text: 'A11' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 11, reason: { kind: 'completed' } })
    sess.append('turn/start', { turn: 12 })
    sess.append('user/message', { id: 'u-12', role: 'user', turn: 12, source: { kind: 'human' }, content: [{ type: 'text', text: 'P12' }] }, { surfaceOp: 'append' })
    const tier200 = decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 205_000 }, { handoffsDir })
    assert.equal(tier200.inject, true, 'crossing 200k tier must fire immediately even after +1 turn')
    assert.match(tier200.note, /2x 计费与 MRCR 断崖区/)
    assert.equal(tier200.note.slice(1, -1).includes(']'), false)
    tier200.commit()

    // Literal "/compact" open turn muted
    sess.append('assistant/message', { turn: 12, step: 1, message: { id: 'a-12', role: 'assistant', content: [{ type: 'text', text: 'A12' }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: 12, reason: { kind: 'completed' } })
    sess.append('turn/start', { turn: 13 })
    sess.append('user/message', { id: 'u-13', role: 'user', turn: 13, source: { kind: 'human' }, content: [{ type: 'text', text: '/compact' }] }, { surfaceOp: 'append' })
    assert.equal(decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 240_000 }, { handoffsDir }).inject, false)
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38-14 & T38-16(e): P1-5 parseBlockOrigin sync, code-quote protection, salience/topics stripping of [context-compact-hint]/[⌚]/inline approval policy, source.plugin kind==="user" & COMPACT_SYSTEM_RULE', async () => {
  const { parseBlockOrigin, COMPACT_SYSTEM_RULE } = await import('../lib/index.js')
  const { coalesceSummaryBlocks } = await import('../lib/coalesce.js')
  const { stripInjectedSystemBlocks, isNonHumanUserEvent, collectSalience } = await import('../lib/salience.js')
  const { inferSpanTopics, compileTopicRules } = await import('../lib/topics.js')

  // T38-16(e): COMPACT_SYSTEM_RULE guidance checks
  assert.match(COMPACT_SYSTEM_RULE, /mode=cut-180k/)
  assert.match(COMPACT_SYSTEM_RULE, /<thought>/)

  // P1-5: parseBlockOrigin protects inline/fenced code quotes in origin:main from mistagging as pending/auto
  const mainQuotingPending = '[Compact turns:1..4 origin:main] 修复了 `[待主模型回填 turns:5..6]` 与 `### 用户诉求` 的误判问题。 [recall: @span:S1-8]'
  assert.equal(parseBlockOrigin(mainQuotingPending), 'main')
  assert.equal(parseBlockOrigin('[Compact turns:1..2] [待主模型回填 turns:1..2: 请回填] [recall: @span:S1-4]'), 'pending')
  assert.equal(parseBlockOrigin('[Compact turns:1..2]\n### 用户诉求\n- 检查日志\n[recall: @span:S1-4]'), 'auto')

  // coalesce.js maps 未决事项 -> 未完成事项 bucket without duplicating headers
  const coalesced = coalesceSummaryBlocks(
    Array.from({ length: 8 }, (_, i) => ({
      seq: i + 1,
      text: `[Compact turns:${i + 1}..${i + 1} origin:auto]\n### 待办与未决事项\n- 待办项 ${i + 1}\n[recall: @span:S${i * 2 + 1}-${i * 2 + 2}]`,
      tokens: 900,
      recallTags: [`[recall: @span:S${i * 2 + 1}-${i * 2 + 2}]`],
      spanStart: i * 2 + 1,
      spanEnd: i * 2 + 2,
    })),
  )
  assert.equal(coalesced.tagParity, true)
  assert.match(coalesced.blocks[0].text, /## 未完成事项\n- 待办项 1/)

  // stripInjectedSystemBlocks cleans [context-compact-hint ...], [⌚ ...], and inline approval policy while preserving user instruction on same line!
  const dirtyUserLine = 'The approval policy changed from "on-request" to "never" (sandbox: danger-full-access). 不要修改其他目录，必须只改 dsh-context-compact/lib/salience.js 并保留回退开关\n[context-compact-hint mode=cut-180k unindexedTurns=3 contextTokens=~210k: 已达 180k 切窗线（已进入 2x 计费与 MRCR 断崖区），请在本轮调用 context_compact({ turns: "auto" })]\n[⌚ 01:15 HR 72 Steps 4200]'
  const cleaned = stripInjectedSystemBlocks(dirtyUserLine)
  assert.equal(cleaned.includes('approval policy changed'), false)
  assert.equal(cleaned.includes('context-compact-hint'), false)
  assert.equal(cleaned.includes('⌚'), false)
  assert.match(cleaned, /不要修改其他目录，必须只改 dsh-context-compact\/lib\/salience\.js 并保留回退开关/)

  // source.plugin with kind === 'user' is preserved as human user event; non-user plugin or ignorable===true is filtered
  const webUserEv = {
    seq: 1,
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      source: { kind: 'user', plugin: 'dsh-web-gateway' },
      content: [{ type: 'text', text: dirtyUserLine }],
    },
  }
  const pluginNoiseEv = {
    seq: 2,
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      source: { kind: 'plugin', plugin: 'telemetry-vitals' },
      content: [{ type: 'text', text: '不要乱抓插件注入' }],
    },
  }
  assert.equal(isNonHumanUserEvent(webUserEv), false)
  assert.equal(isNonHumanUserEvent(pluginNoiseEv), true)
  assert.equal(isNonHumanUserEvent({ ...webUserEv, data: { ...webUserEv.data, ignorable: true } }), true)

  const sal = collectSalience([webUserEv, pluginNoiseEv])
  assert.equal(sal.corrections.some((c) => c.includes('dsh-context-compact/lib/salience.js')), true)
  assert.equal(sal.corrections.some((c) => c.includes('approval policy') || c.includes('context-compact-hint')), false)
  assert.equal(sal.corrections.some((c) => c.includes('不要乱抓插件注入')), false)
  const digest = buildAutoSpanDigest({ events: [null, webUserEv, pluginNoiseEv] }, { eventTurnMap: new Map([[1, 1], [2, 1]]) }, [1, 2])
  assert.match(digest, /不要修改其他目录，必须只改 dsh-context-compact\/lib\/salience\.js/)
  assert.equal(digest.includes('approval policy'), false)
  assert.equal(digest.includes('context-compact-hint'), false)

  const toolEv = {
    seq: 3,
    type: 'tool/call',
    data: { name: 'edit_file', arguments: JSON.stringify({ TargetFile: 'C:/work/workspace/apps/web/components/App.tsx' }) },
  }
  const inferred = inferSpanTopics({
    events: [null, webUserEv, pluginNoiseEv, toolEv],
    seqs: [1, 2, 3],
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR },
  })
  assert.ok(inferred.topics.includes('harness-core') || inferred.topics.includes('context-compact'), `expected harness-core/context-compact from cleaned user path, got ${inferred.topics}`)
  assert.ok(inferred.topics.includes('web-ui') || inferred.topics.includes('mobile-web'), `expected web-ui/mobile-web from TargetFile arg, got ${inferred.topics}`)
})

test('T38-17, T38-18(a,b) & T38-19: liveCid bridge lookup, Pitfall 1B postCompactTurnGrowthTokens>=25k hold & natural auto-clear, 4~6 large-file turns 180k Rule W & Child Worker 0-compact + 340k Rule C-Child lifeboat', async () => {
  const {
    AGY_BG_COMPACT_SYM,
    decideAgyCompactTailNote,
    isChildWorkerSession,
  } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')

  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t38-17-19-'))
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const contextsToDispose = []
  let nextId = 1
  const timers = new Map()
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++
    const h = { id, fn, args, delay: Math.max(0, Number(delay) || 0), cleared: false, unref() { return this } }
    timers.set(id, h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    if (h && typeof h === 'object' && h.id) { h.cleared = true; timers.delete(h.id) }
    else timers.delete(h)
  }
  const flushZeroTimers = () => {
    for (const [id, h] of [...timers.entries()]) {
      if (!h.cleared && h.delay === 0) {
        timers.delete(id)
        h.fn(...h.args)
      }
    }
  }

  try {
    const liveCidMap = new Map()
    const bgPayloads = []
    const syncCalls = []
    let hasActiveRelay = false

    globalThis[AGY_BG_COMPACT_SYM] = {
      getConversationId: (sid) => liveCidMap.get(sid) || liveCidMap.get(`session-${sid}`) || '',
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => !hasActiveRelay,
      canSyncCompactionOnNextTurn: (sid, opts = {}) => {
        syncCalls.push({ sid, opts })
        if (opts.respectRelay && hasActiveRelay) return false
        return true
      },
      scheduleBackgroundPreCompact: (p) => { bgPayloads.push(p); return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' }) },
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const addTurnWithGrowth = (s, t, tok, postCompactTurnGrowthTokens = undefined) => {
      s.append('turn/start', { turn: t })
      if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Turn ${t}` }] }, { surfaceOp: 'append' })
      s.append('assistant/chunk', {
        turn: t,
        step: 1,
        chunk: {
          type: 'usage',
          usage: {
            inputTokens: 1000,
            cacheReadTokens: tok - 1000,
            contextPromptTokens: tok,
            steps: 2,
            ...(postCompactTurnGrowthTokens !== undefined ? { postCompactTurnGrowthTokens } : {}),
          },
        },
      })
      s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${t}` }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    // 1. T38-17(a,b) & T38-18(a): 5 turns reading large files to 190k; ledger written ONLY under liveCid (no conv-*.json binding yet)
    const s17 = sessions.prepare('t38-17-pitfall1b', { meta: { cwd: TEST_CWD } })
    s17.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    liveCidMap.set(s17.id, 'conv-live-only-17')
    const liveCidLedger = path.join(handoffsDir, 'main-spans-conv-live-only-17.json')
    writeFileSync(liveCidLedger, JSON.stringify({
      version: 1,
      conversationId: 'conv-live-only-17',
      commitNow: false,
      updatedAt: 10_000,
      spans: [{ fromTurn: 1, toTurn: 5, turns: '1..5', summary: '早写 T1..5', origin: 'main', updatedAt: 10_000 }],
    }, null, 2), 'utf8')

    for (const [t, tok] of [[1, 50_000], [2, 90_000], [3, 125_000], [4, 150_000]]) {
      addTurnWithGrowth(s17, t, tok)
      flushZeroTimers()
    }
    // Turn 5 early context_compact followed by +40k postCompactTurnGrowthTokens (>=25k) -> Pitfall 1B holds turn/end!
    addTurnWithGrowth(s17, 5, 190_000, 40_000)
    flushZeroTimers()
    assert.equal(autoCompactState(s17).lastDecision?.skipped, 'ledger-stale-in-turn')
    assert.equal(s17.events.filter((e) => e.type === 'compaction/end').length, 0)

    // Turn 6 tail-note includes <STALE_HINT>; Turn 6 compliant tail-step context_compact (postCompactTurnGrowthTokens = 0) advances maxLedgerToTurn = 6 > 5 -> natural auto-clear & Rule W cut!
    s17.append('turn/start', { turn: 6 })
    s17.append('user/message', { id: 'u-s17-6', role: 'user', turn: 6, source: { kind: 'human' }, content: [{ type: 'text', text: 'Turn 6' }] }, { surfaceOp: 'append' })
    const staleNote = decideAgyCompactTailNote({ sessionObj: s17, conversationId: 'conv-live-only-17', upstreamTokens: 190_000 }, { handoffsDir })
    assert.equal(staleNote.inject, true)
    assert.match(staleNote.note, /上轮写摘要后仍有新增读取/)

    writeFileSync(liveCidLedger, JSON.stringify({
      version: 1,
      conversationId: 'conv-live-only-17',
      commitNow: false,
      updatedAt: 10_000, // even if timestamp did not change, maxLedgerToTurn 6 > 5 must auto-clear!
      spans: [{ fromTurn: 1, toTurn: 6, turns: '1..6', summary: '补齐 T1..6 终局摘要', origin: 'main', updatedAt: 10_000 }],
    }, null, 2), 'utf8')
    s17.append('assistant/chunk', {
      turn: 6,
      step: 1,
      chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 204_000, contextPromptTokens: 205_000, steps: 3, postCompactTurnGrowthTokens: 0 } },
    })
    s17.append('assistant/message', { turn: 6, step: 1, message: { id: 'a-s17-6', role: 'assistant', content: [{ type: 'text', text: 'Reply 6' }] } }, { surfaceOp: 'append' })
    s17.append('turn/end', { turn: 6, reason: { kind: 'completed' } })
    flushZeroTimers()
    assert.equal(s17.events.filter((e) => e.type === 'compaction/end').length, 1, 'compliant tail-step growth=0 + maxLedgerToTurn=6 must auto-clear Pitfall 1B and cut all 6 turns at turn/end')
    assert.equal(bgPayloads.at(-1)?.rule, 'W')

    // 2. T38-18(b): Turn/end blocked by active relay -> Turn 5 before-request respects hasActiveRelay (defers when true, cuts foreground Rule W when false) & pre-step never triggers Rule W
    const s18 = sessions.prepare('t38-18-fg-catchup', { meta: { cwd: TEST_CWD } })
    s18.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${s18.id}.json`), JSON.stringify({
      version: 1, dshSessionId: s18.id, commitNow: false, updatedAt: 20_000,
      spans: [{ fromTurn: 1, toTurn: 4, turns: '1..4', summary: '4轮大文件归档 T1..4', origin: 'main', updatedAt: 20_000 }],
    }), 'utf8')
    hasActiveRelay = true
    for (const [t, tok] of [[1, 60_000], [2, 110_000], [3, 155_000], [4, 192_000]]) {
      addTurnWithGrowth(s18, t, tok)
      flushZeroTimers()
    }
    assert.equal(s18.events.filter((e) => e.type === 'compaction/end').length, 0, 'blocked at turn/end by active relay')
    s18.append('turn/start', { turn: 5 })
    await ctx.waterfall('agent/before-request', { agent: { session: s18 } }, async () => {})
    assert.equal(s18.events.filter((e) => e.type === 'compaction/end').length, 0, 'before-request Rule W must defer when hasActiveRelay===true')
    await ctx.waterfall('agent/pre-step', { agent: { session: s18 }, turn: 5, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(autoCompactState(s18).lastDecision?.skipped, 'pre-step-below-360k-cliff', 'pre-step must never trigger Rule W')

    hasActiveRelay = false
    await ctx.waterfall('agent/before-request', { agent: { session: s18 } }, async () => {})
    assert.equal(s18.events.filter((e) => e.type === 'compaction/end').length, 1, 'before-request Rule W must catch up foreground compaction once relay is clear')
    assert.equal(autoCompactState(s18).lastDecision?.rule, 'W')

    // 3. T38-19: isChildWorkerSession detection, 0-compaction in pre-step / turn/end / idle-timer, and 340k Rule C-Child lifeboat on before-request
    assert.equal(isChildWorkerSession({ header: { parentSessionId: 'p-1' } }, ctx), true)
    assert.equal(isChildWorkerSession({ header: { externalCallerId: 'relay-1' } }, ctx), true)
    assert.equal(isChildWorkerSession({ header: { origin: 'subagent-free' } }, ctx), true)
    assert.equal(isChildWorkerSession({ header: { origin: 'subagent' } }, ctx), true)
    assert.equal(isChildWorkerSession({ header: { delegationDepth: 1 } }, ctx), true)
    assert.equal(isChildWorkerSession(s18, ctx), false)

    timers.clear()
    const childWorker = sessions.prepare('t38-19-worker', {
      meta: { cwd: TEST_CWD, delegationDepth: 1 },
    })
    childWorker.externalCallerId = 'relay-pipeline-worker'
    childWorker.isChildSession = true
    childWorker.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-carbon', contextWindow: 1_000_000 })
    addTurnWithGrowth(childWorker, 1, 220_000)
    flushZeroTimers()
    assert.equal(timers.size, 0, 'child worker must arm 0 timers on turn/end')
    assert.equal(childWorker.events.filter((e) => e.type === 'compaction/end').length, 0)

    childWorker.append('turn/start', { turn: 2 })
    // Below 340k on before-request -> 0 compaction
    await ctx.waterfall('agent/before-request', { agent: { session: childWorker } }, async () => {})
    assert.equal(autoCompactState(childWorker).lastDecision?.skipped, 'child-below-340k-cliff')
    // Even at 370k in pre-step -> 0 compaction mid-turn!
    childWorker.append('user/message', { id: 'ucw-2', role: 'user', turn: 2, source: { kind: 'human' }, content: [{ type: 'text', text: 'work' }] }, { surfaceOp: 'append' })
    childWorker.append('assistant/chunk', { turn: 2, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 344_000, contextPromptTokens: 345_000, steps: 4 } } })
    await ctx.waterfall('agent/pre-step', { agent: { session: childWorker }, turn: 2, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(childWorker.events.filter((e) => e.type === 'compaction/end').length, 0, 'child worker must NEVER compact in agent/pre-step')

    childWorker.append('assistant/message', { turn: 2, step: 2, message: { id: 'acw-2', role: 'assistant', content: [{ type: 'text', text: 'done turn 2' }] } }, { surfaceOp: 'append' })
    childWorker.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    flushZeroTimers()
    assert.equal(childWorker.events.filter((e) => e.type === 'compaction/end').length, 0, 'child worker must NEVER compact in turn/end even at 345k')

    // relay_followup(continue) Turn 3 inbound (before-request) at 345k (>=340k) -> triggers Rule C-Child lifeboat with urgent:true, respectRelay:false!
    hasActiveRelay = true
    syncCalls.length = 0
    childWorker.append('turn/start', { turn: 3 })
    await ctx.waterfall('agent/before-request', { agent: { session: childWorker } }, async () => {})
    assert.equal(childWorker.events.filter((e) => e.type === 'compaction/end').length, 1, '345k relay_followup(continue) inbound before-request must trigger Rule C-Child lifeboat')
    assert.equal(autoCompactState(childWorker).lastDecision?.rule, 'C-Child')
    assert.deepEqual(syncCalls.at(-1)?.opts, { urgent: true, respectRelay: false })
  } finally {
    timers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    delete globalThis[AGY_BG_COMPACT_SYM]
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38-20: Web Preset isolate compaction takeover (agentPresets.serviceFor + ctx.reflect.store), multi-agent zero double-wrap, standard->code preset switch, real lossless /compact invariants & clean prototype dispose()', async () => {
  const { BasicCompactionEngine } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction-basic', 'lib', 'index.js')).href)
  const { ManualCompactionError } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction', 'lib', 'index.js')).href)

  const contextsToDispose = []
  const hostCtx = new Context()
  contextsToDispose.push(hostCtx)
  try {
    hostCtx.provide('llm', {})
    hostCtx.provide('tools', { register() { return () => {} } })
    hostCtx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(hostCtx)
    const origPrepare = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => {
      const s = origPrepare(id, opts)
      if (s.header?.id) sessions.enter(s)
      return s
    }
    sessions.flush = async () => {}
    const tokenMeter = new TokenMeter(hostCtx)
    hostCtx.sessions = sessions
    hostCtx.tokenMeter = tokenMeter

    // Simulated live agents registry + agentPresets.serviceFor returning fresh Cordis traceable proxies
    const liveAgents = new Map()
    const presetByAgent = new WeakMap()
    const presetEngines = new Map()
    const CORDIS_ORIG = Symbol.for('cordis.original')
    const wrapTraceableProxy = (target) => new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === CORDIS_ORIG) return t
        return Reflect.get(t, prop, receiver)
      },
    })

    const mountIsolatedPresetEngine = (presetId) => {
      const isoCtx = hostCtx.isolate('compaction')
      const engine = new BasicCompactionEngine(isoCtx, { auto: true })
      presetEngines.set(presetId, engine)
      return { isoCtx, engine }
    }

    hostCtx.provide('agents', {
      get: (id) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    })
    hostCtx.provide('agentPresets', {
      serviceFor: (agent, name) => {
        if (name !== 'compaction') return undefined
        const pid = presetByAgent.get(agent)
        const engine = pid ? presetEngines.get(pid) : undefined
        return engine ? wrapTraceableProxy(engine) : undefined
      },
    })

    // Host plane has NO `compaction` service (matches real DSH Web cordis.patch.yml)
    assert.equal(hostCtx.get('compaction'), undefined)

    // Pre-existing standing preset mounted before plugin apply() must be picked up at startup via ctx.reflect.store
    const { engine: engineStandard } = mountIsolatedPresetEngine('standard')
    assert.equal(Object.prototype.hasOwnProperty.call(engineStandard, 'compactNow'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(engineStandard, 'compactIfNeeded'), false)

    const disposePlugin = apply(hostCtx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: true,
      autoEngine: true,
      topicIndexing: false,
    })

    // 1. Startup scan immediately takes over isolated `standard` engine
    assert.equal(Object.prototype.hasOwnProperty.call(engineStandard, 'compactNow'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(engineStandard, 'compactIfNeeded'), true)
    assert.equal(await engineStandard.compactIfNeeded({ session: {} }, 'pressure', new AbortController().signal), null)
    const firstWrappedCompactNow = engineStandard.compactNow
    const firstWrappedCompactIfNeeded = engineStandard.compactIfNeeded

    // 2. Two agents sharing the same `standard` preset must NEVER double-wrap or overwrite origCompactNow
    const makeWebAgent = (sid, presetId) => {
      const session = sessions.prepare(sid, { meta: { cwd: TEST_CWD } })
      const agent = {
        id: sid,
        session,
        runMaintenance(fn) {
          return Promise.resolve().then(() => fn(new AbortController().signal))
        },
      }
      liveAgents.set(sid, agent)
      presetByAgent.set(agent, presetId)
      return agent
    }

    const agent1 = makeWebAgent('t38-20-a1', 'standard')
    hostCtx.emit('agent/created', { agent: agent1 })
    const agent2 = makeWebAgent('t38-20-a2', 'standard')
    hostCtx.emit('agent/created', { agent: agent2 })
    await hostCtx.waterfall('agent/before-request', { agent: agent1 }, async () => {})
    await hostCtx.waterfall('agent/before-request', { agent: agent2 }, async () => {})

    assert.equal(engineStandard.compactNow, firstWrappedCompactNow, 'same preset shared by 2 agents must deduplicate and never re-wrap compactNow')
    assert.equal(engineStandard.compactIfNeeded, firstWrappedCompactIfNeeded, 'same preset shared by 2 agents must deduplicate and never re-wrap compactIfNeeded')

    // 3. Preset switch (`standard -> code`) via `agent-preset/selected` automatically takes over new isolated `code` engine
    const { engine: engineCode } = mountIsolatedPresetEngine('code')
    assert.equal(Object.prototype.hasOwnProperty.call(engineCode, 'compactNow'), false)
    presetByAgent.set(agent2, 'code')
    hostCtx.emit('agent-preset/selected', agent2.id, 'code')

    assert.equal(Object.prototype.hasOwnProperty.call(engineCode, 'compactNow'), true, 'switching to code preset must take over code compactNow')
    assert.equal(Object.prototype.hasOwnProperty.call(engineCode, 'compactIfNeeded'), true, 'switching to code preset must take over code compactIfNeeded')
    assert.equal(await engineCode.compactIfNeeded(agent2, 'pressure', new AbortController().signal), null)

    // 4. Write >=3 closed turns to agent2 and invoke isolated `code` compactNow (simulating /compact command)
    for (const t of [1, 2, 3]) {
      agent2.session.append('turn/start', { turn: t })
      agent2.session.append('user/message', {
        id: `u-iso-${t}`,
        role: 'user',
        turn: t,
        source: { kind: 'human' },
        content: [{ type: 'text', text: `Isolated web preset user turn ${t} with enough context content to archive.` }],
      }, { surfaceOp: 'append' })
      agent2.session.append('assistant/message', {
        turn: t,
        step: 1,
        message: {
          id: `a-iso-${t}`,
          role: 'assistant',
          content: [{ type: 'text', text: `Isolated web preset assistant reply ${t} confirming details.` }],
        },
      }, { surfaceOp: 'append' })
      agent2.session.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    const cmdId = 'cmd-web-iso-1'
    const compactRes = await engineCode.compactNow(agent2, new AbortController().signal, cmdId)
    assert.ok(compactRes && Array.isArray(compactRes.shadowedSeqs) && compactRes.shadowedSeqs.length >= 6)
    assert.equal(Number.isSafeInteger(compactRes.summarySeq) && compactRes.summarySeq >= 0, true)

    // Verify DSH compaction transaction invariants across all 4 events (start, summary, checkpoint, end)
    const startEv = [...agent2.session.events].reverse().find((e) => e.type === 'compaction/start')
    const summaryEv = [...agent2.session.events].reverse().find((e) => e.type === 'compaction/summary')
    const cpEv = [...agent2.session.events].reverse().find((e) => e.type === 'user/message' && e.data?.source?.plugin === 'compact')
    const endEv = [...agent2.session.events].reverse().find((e) => e.type === 'compaction/end')
    assert.equal(startEv?.data?.sourceCommandId, cmdId)
    assert.equal(summaryEv?.data?.sourceCommandId, cmdId)
    assert.equal(cpEv?.data?.source?.sourceCommandId, cmdId)
    assert.equal(endEv?.data?.sourceCommandId, cmdId)
    assert.equal(startEv?.data?.turn, null, 'standalone /compact must record turn: null')
    assert.equal(endEv?.data?.turn, null, 'standalone /compact end must record turn: null')
    assert.equal(compactRes.summarySeq, summaryEv.seq)

    // Busy check still throws real host ManualCompactionError (proving origCompactNow was preserved)
    await assert.rejects(
      () => engineCode.compactNow({ session: agent2.session, runMaintenance() { throw new Error('busy') } }, new AbortController().signal, 'cmd-busy'),
      (err) => err instanceof ManualCompactionError && err.code === 'busy',
    )

    // 5. Hot-reloaded standing preset generation mounted in ctx.reflect.store picked up via agent/before-request
    const { engine: engineHotReload } = mountIsolatedPresetEngine('custom-hot')
    assert.equal(Object.prototype.hasOwnProperty.call(engineHotReload, 'compactNow'), false)
    await hostCtx.waterfall('agent/before-request', { agent: agent1 }, async () => {})
    assert.equal(Object.prototype.hasOwnProperty.call(engineHotReload, 'compactNow'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(engineHotReload, 'compactIfNeeded'), true)

    // 6. dispose() cleanly restores prototype methods on ALL taken-over isolated preset engines
    disposePlugin()
    for (const [label, eng] of [['standard', engineStandard], ['code', engineCode], ['custom-hot', engineHotReload]]) {
      assert.equal(Object.prototype.hasOwnProperty.call(eng, 'compactNow'), false, `${label}: dispose() must delete own compactNow`)
      assert.equal(Object.prototype.hasOwnProperty.call(eng, 'compactIfNeeded'), false, `${label}: dispose() must delete own compactIfNeeded`)
      assert.equal(eng.compactNow, BasicCompactionEngine.prototype.compactNow, `${label}: compactNow must restore prototype`)
      assert.equal(eng.compactIfNeeded, BasicCompactionEngine.prototype.compactIfNeeded, `${label}: compactIfNeeded must restore prototype`)
    }
  } finally {
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
  }
})

test('T38.1-01: pendingDeferredAutoCompact same-tier 1-turn deferred break (steer non-consumption, T+2 silent, T+3 +2-turn no duplicate note) & cross-tier baseTriggerCut preservation', async () => {
  const { AGY_BG_COMPACT_SYM, decideAgyCompactTailNote } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t381-01-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []
  try {
    let activeRelay = true
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => false,
      canRunBackgroundPreCompact: () => false,
      canSyncCompactionOnNextTurn: (_sid, opts = {}) => !(opts.respectRelay && activeRelay),
      scheduleBackgroundPreCompact: () => Promise.resolve({ status: 'NO_OP' }),
    }

    const makeHarness = (extraCfg = {}) => {
      const ctx = new Context()
      contextsToDispose.push(ctx)
      ctx.provide('tools', { register() { return () => {} } })
      ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
      const sessions = new SessionStore(ctx)
      const origPrep = sessions.prepare.bind(sessions)
      sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
      ctx.sessions = sessions
      ctx.tokenMeter = new TokenMeter(ctx)
      apply(ctx, {
        compactConfigDir: TEST_COMPACT_CONFIG_DIR,
        takeoverNativeCompaction: false,
        autoEngine: true,
        agyAutoCompact: true,
        handoffsDir,
        autoDigestMode: 'sealed',
        topicIndexing: false,
        ...extraCfg,
      })
      return { ctx, sessions }
    }

    const writeIdx = (s, toTurn) => {
      writeFileSync(path.join(handoffsDir, `main-spans-session-${s.id}.json`), JSON.stringify({
        version: 1, dshSessionId: s.id, commitNow: false, updatedAt: Date.now(),
        spans: [{ fromTurn: 1, toTurn, turns: `1..${toTurn}`, summary: `主模型归档 1..${toTurn}`, origin: 'main', updatedAt: Date.now() }],
      }), 'utf8')
    }
    const closeTurn = (s, t, tok) => {
      s.append('turn/start', { turn: t })
      if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Turn ${t}` }] }, { surfaceOp: 'append' })
      s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
      s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${t}` }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    const openTurn = (s, t) => {
      s.append('turn/start', { turn: t })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Turn ${t}` }] }, { surfaceOp: 'append' })
    }
    const finishOpenTurn = (s, t, tok) => {
      s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
      s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Reply ${t}` }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }

    // 1. Same-tier (185k) deferred break + steer non-consumption + T+2 silent + T+3 +2-turn gentle repeat (no duplicate note)
    const h1 = makeHarness()
    const s1 = h1.sessions.prepare('t381-01-same', { meta: { cwd: TEST_CWD } })
    s1.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (const [t, tok] of [[1, 60_000], [2, 110_000], [3, 150_000], [4, 185_000]]) closeTurn(s1, t, tok)
    writeIdx(s1, 3)

    // Turn 5 (185k): initial cut-180k (baseTriggerCut)
    openTurn(s1, 5)
    const cutT5 = decideAgyCompactTailNote({ sessionObj: s1, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(cutT5.inject, true)
    assert.equal(cutT5.mode, 'cut-180k')
    assert.equal(cutT5.note.includes('上轮切窗因后台派发延后'), false)
    cutT5.commit()
    writeIdx(s1, 5)
    finishOpenTurn(s1, 5, 185_000)

    // Turn 6 (T+1, 185k): real agent/before-request defers via respectRelay:true -> arms pendingDeferredAutoCompact
    openTurn(s1, 6)
    await h1.ctx.waterfall('agent/before-request', { agent: { session: s1 } }, async () => {})
    assert.equal(autoCompactState(s1).lastDecision?.skipped, 'agy-passthrough-deferred')
    assert.equal(getGlobalRuntimeState().bySession.get(s1)?.pendingDeferredAutoCompact, true)

    // Steer before commit -> does NOT consume deferred break!
    const breakSteered = decideAgyCompactTailNote({ sessionObj: s1, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(breakSteered.inject, true)
    assert.equal(breakSteered.mode, 'cut-180k')
    assert.match(breakSteered.note, /上轮切窗因后台派发延后，请补写本轮索引/)
    assert.equal(breakSteered.note.slice(1, -1).includes(']'), false, 'zero inner ] allowed in cut-180k note')

    const breakCommit = decideAgyCompactTailNote({ sessionObj: s1, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(breakCommit.inject, true)
    assert.match(breakCommit.note, /上轮切窗因后台派发延后，请补写本轮索引/)
    breakCommit.commit()
    writeIdx(s1, 6)
    finishOpenTurn(s1, 6, 185_000)

    // Turn 7 (T+2, 185k): relay still active -> silent (anti-spam)
    openTurn(s1, 7)
    await h1.ctx.waterfall('agent/before-request', { agent: { session: s1 } }, async () => {})
    assert.equal(autoCompactState(s1).lastDecision?.skipped, 'agy-passthrough-deferred')
    const silentT7 = decideAgyCompactTailNote({ sessionObj: s1, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(silentT7.inject, false, 'T+2 in same 180k tier must stay silent after T+1 deferred break')
    writeIdx(s1, 7)
    finishOpenTurn(s1, 7, 185_000)

    // Turn 8 (T+3, 185k): +2 turns restores gentle rhythm WITHOUT duplicating first-break note
    openTurn(s1, 8)
    await h1.ctx.waterfall('agent/before-request', { agent: { session: s1 } }, async () => {})
    const gentleT8 = decideAgyCompactTailNote({ sessionObj: s1, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(gentleT8.inject, true, 'T+3 must restore standard +2 turns gentle cadence')
    assert.equal(gentleT8.note.includes('上轮切窗因后台派发延后'), false, 'T+3 baseTriggerCut must not repeat first-break deferred note')
    assert.equal(gentleT8.note.slice(1, -1).includes(']'), false)
    gentleT8.commit()

    // 2. Cross-tier (185k -> 205k): baseTriggerCut fires without prematurely consuming lastDeferredBreakTurn
    const h2 = makeHarness({ agyRespectRelayMaxTokens: 250_000 })
    const s2 = h2.sessions.prepare('t381-01-cross', { meta: { cwd: TEST_CWD } })
    s2.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (const [t, tok] of [[1, 60_000], [2, 110_000], [3, 150_000], [4, 185_000]]) closeTurn(s2, t, tok)
    writeIdx(s2, 3)

    openTurn(s2, 5)
    const t5Cross = decideAgyCompactTailNote({ sessionObj: s2, upstreamTokens: 185_000 }, { handoffsDir })
    assert.equal(t5Cross.inject, true)
    t5Cross.commit()
    writeIdx(s2, 5)
    finishOpenTurn(s2, 5, 185_000)

    openTurn(s2, 6)
    await h2.ctx.waterfall('agent/before-request', { agent: { session: s2 } }, async () => {})
    assert.equal(getGlobalRuntimeState().bySession.get(s2)?.pendingDeferredAutoCompact, true)
    const cross205 = decideAgyCompactTailNote({ sessionObj: s2, upstreamTokens: 205_000 }, { handoffsDir })
    assert.equal(cross205.inject, true)
    assert.match(cross205.note, /2x 计费与 MRCR 断崖区/)
    assert.equal(cross205.note.includes('上轮切窗因后台派发延后'), false, 'cross-tier 185k->205k uses baseTriggerCut, not usedDeferredBreak')
    cross205.commit()
    assert.equal(getGlobalRuntimeState().bySession.get(s2)?.agyTailNoteState?.lastDeferredBreakTurn, 0, 'cross-tier baseTriggerCut must not consume lastDeferredBreakTurn')

    // Next turn (Turn 7, same 200k tier at 205k) deferred again -> first deferred break STILL fires with note!
    writeIdx(s2, 6)
    finishOpenTurn(s2, 6, 205_000)
    openTurn(s2, 7)
    await h2.ctx.waterfall('agent/before-request', { agent: { session: s2 } }, async () => {})
    const firstBreakAfterCross = decideAgyCompactTailNote({ sessionObj: s2, upstreamTokens: 205_000 }, { handoffsDir })
    assert.equal(firstBreakAfterCross.inject, true)
    assert.match(firstBreakAfterCross.note, /上轮切窗因后台派发延后，请补写本轮索引/)
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.1-02: pure-Q&A ignore & abort turn-close anti-loop, awaiting-fresh preservation, below-140k clear, and hasActionableAgyBgWork gating', async () => {
  const { AGY_BG_COMPACT_SYM, decideAgyCompactTailNote, epochRecord, noteUsageCalibration } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t381-02-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const contextsToDispose = []
  let nextId = 1
  const timers = new Map()
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextId++
    const h = { id, fn, args, delay: Math.max(0, Number(delay) || 0), cleared: false, unref() { return this } }
    timers.set(id, h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    if (h && typeof h === 'object' && h.id) { h.cleared = true; timers.delete(h.id) }
    else timers.delete(h)
  }
  const flushZero = () => {
    for (const [id, h] of [...timers.entries()]) {
      if (!h.cleared && h.delay === 0) { timers.delete(id); h.fn(...h.args) }
    }
  }

  try {
    const eligible = new Set()
    let activeRelay = true
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: (sid) => eligible.has(sid),
      canRunBackgroundPreCompact: () => false,
      canSyncCompactionOnNextTurn: (_sid, opts = {}) => !(opts.respectRelay && activeRelay),
      scheduleBackgroundPreCompact: () => Promise.resolve({ status: 'NO_OP' }),
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const writeIdx = (s, toTurn) => {
      writeFileSync(path.join(handoffsDir, `main-spans-session-${s.id}.json`), JSON.stringify({
        version: 1, dshSessionId: s.id, commitNow: false, updatedAt: Date.now(),
        spans: [{ fromTurn: 1, toTurn, turns: `1..${toTurn}`, summary: `归档 1..${toTurn}`, origin: 'main', updatedAt: Date.now() }],
      }), 'utf8')
    }
    const addClosed = (s, t, tok, reasonKind = 'completed', withChunkUsage = true) => {
      s.append('turn/start', { turn: t })
      if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `P${t}` }] }, { surfaceOp: 'append' })
      if (withChunkUsage) {
        s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
      }
      s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `A${t}` }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: t, reason: { kind: reasonKind } })
    }

    // 1. Pure Q&A ignore + abort turn-close both prevent infinite loop & clear pendingDeferredAutoCompact on awaiting-main-index-180k
    for (const [label, reasonKind] of [['qa-ignore', 'completed'], ['abort-close', 'aborted']]) {
      const s = sessions.prepare(`t381-02-${label}`, { meta: { cwd: TEST_CWD } })
      s.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      for (const [t, tok] of [[1, 80_000], [2, 130_000], [3, 185_000]]) addClosed(s, t, tok)
      writeIdx(s, 3)
      s.append('turn/start', { turn: 4 })
      s.append('user/message', { id: `u-${s.id}-4`, role: 'user', turn: 4, source: { kind: 'human' }, content: [{ type: 'text', text: 'P4' }] }, { surfaceOp: 'append' })
      const cut4 = decideAgyCompactTailNote({ sessionObj: s, upstreamTokens: 185_000 }, { handoffsDir })
      assert.equal(cut4.inject, true)
      cut4.commit()
      await ctx.waterfall('agent/before-request', { agent: { session: s } }, async () => {})
      assert.equal(getGlobalRuntimeState().bySession.get(s)?.pendingDeferredAutoCompact, true)
      // Close Turn 4 WITHOUT indexing Turn 4 (pure Q&A ignore or abort)
      s.append('assistant/chunk', { turn: 4, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: 184_000, contextPromptTokens: 185_000, steps: 1 } } })
      s.append('assistant/message', { turn: 4, step: 1, message: { id: `a-${s.id}-4`, role: 'assistant', content: [{ type: 'text', text: 'plain' }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: 4, reason: { kind: reasonKind } })

      s.append('turn/start', { turn: 5 })
      s.append('user/message', { id: `u-${s.id}-5`, role: 'user', turn: 5, source: { kind: 'human' }, content: [{ type: 'text', text: 'P5' }] }, { surfaceOp: 'append' })
      // Even before before-request clears flag, unindexedClosedCountWithoutStaleDup === 1 blocks hasDeferredCut!
      assert.equal(decideAgyCompactTailNote({ sessionObj: s, upstreamTokens: 185_000 }, { handoffsDir }).inject, false, `${label}: unindexed closed turn must stop deferred break loop`)
      await ctx.waterfall('agent/before-request', { agent: { session: s } }, async () => {})
      assert.equal(autoCompactState(s).lastDecision?.skipped, 'awaiting-main-index-180k')
      assert.equal(getGlobalRuntimeState().bySession.get(s)?.pendingDeferredAutoCompact, false, `${label}: awaiting-main-index-180k must clear pendingDeferredAutoCompact`)
    }

    // 2. awaiting-fresh-upstream-usage MUST NOT clear pendingDeferredAutoCompact
    const sFresh = sessions.prepare('t381-02-fresh', { meta: { cwd: TEST_CWD } })
    sFresh.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (const t of [1, 2, 3]) addClosed(sFresh, t, 185_000, 'completed', false)
    noteUsageCalibration(sFresh, { inputTokens: 1000, cacheReadTokens: 184_000, contextPromptTokens: 185_000 }, 1000, 50)
    writeIdx(sFresh, 3)
    sFresh.append('turn/start', { turn: 4 })
    sFresh.append('user/message', { id: 'u-fresh-4', role: 'user', turn: 4, source: { kind: 'human' }, content: [{ type: 'text', text: 'P4' }] }, { surfaceOp: 'append' })
    const c4 = decideAgyCompactTailNote({ sessionObj: sFresh, upstreamTokens: 185_000 }, { handoffsDir })
    c4.commit()
    await ctx.waterfall('agent/before-request', { agent: { session: sFresh } }, async () => {})
    assert.equal(getGlobalRuntimeState().bySession.get(sFresh)?.pendingDeferredAutoCompact, true)
    // Simulate missing/stale upstream usage -> awaiting-fresh-upstream-usage
    epochRecord(sFresh).upstreamUsage = null
    await ctx.waterfall('agent/before-request', { agent: { session: sFresh } }, async () => {})
    assert.equal(autoCompactState(sFresh).lastDecision?.skipped, 'awaiting-fresh-upstream-usage')
    assert.equal(getGlobalRuntimeState().bySession.get(sFresh)?.pendingDeferredAutoCompact, true, 'awaiting-fresh-upstream-usage must NOT clear pendingDeferredAutoCompact')

    // below-140k-floor clears pendingDeferredAutoCompact
    noteUsageCalibration(sFresh, { inputTokens: 1000, cacheReadTokens: 109_000, contextPromptTokens: 110_000 }, 1000, 60)
    await ctx.waterfall('agent/before-request', { agent: { session: sFresh } }, async () => {})
    assert.equal(autoCompactState(sFresh).lastDecision?.skipped, 'below-140k-floor')
    assert.equal(getGlobalRuntimeState().bySession.get(sFresh)?.pendingDeferredAutoCompact, false, 'below-140k-floor must clear pendingDeferredAutoCompact')

    // 3. hasActionableAgyBgWork gating (removed L7589 premature shortcut):
    //    185k indexed -> arms 60s busy retry; 185k unindexed (even with stale pendingDeferredAutoCompact=true) -> 0 retry; 110k low watermark (even with pendingDeferredAutoCompact=true) -> 0 retry
    const sBgIdx = sessions.prepare('t381-02-bg-idx', { meta: { cwd: TEST_CWD } })
    sBgIdx.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    eligible.add(sBgIdx.id)
    writeIdx(sBgIdx, 2)
    addClosed(sBgIdx, 1, 100_000)
    flushZero()
    timers.clear()
    addClosed(sBgIdx, 2, 185_000)
    flushZero()
    assert.equal([...timers.values()].some((t) => t.delay === 60_000), true, '185k indexed with busy bg must arm 60s retry via hasActionableAgyBgWork===true')
    timers.clear()

    const sBgUnidx = sessions.prepare('t381-02-bg-unidx', { meta: { cwd: TEST_CWD } })
    sBgUnidx.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    eligible.add(sBgUnidx.id)
    addClosed(sBgUnidx, 1, 100_000)
    flushZero()
    timers.clear()
    getGlobalRuntimeState().bySession.get(sBgUnidx).pendingDeferredAutoCompact = true
    addClosed(sBgUnidx, 2, 185_000) // Turn 2 unindexed!
    flushZero()
    assert.equal(timers.size, 0, '185k unindexed must NOT spin 60s retry even if pendingDeferredAutoCompact was true')

    const sBgLow = sessions.prepare('t381-02-bg-low', { meta: { cwd: TEST_CWD } })
    sBgLow.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    eligible.add(sBgLow.id)
    writeIdx(sBgLow, 2)
    addClosed(sBgLow, 1, 80_000)
    flushZero()
    timers.clear()
    getGlobalRuntimeState().bySession.get(sBgLow).pendingDeferredAutoCompact = true
    addClosed(sBgLow, 2, 110_000) // <140k floor!
    flushZero()
    assert.equal(timers.size, 0, 'below-140k must NOT spin 60s retry even if pendingDeferredAutoCompact was true')
  } finally {
    timers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.1-03: manual /compact clears pendingDeferredAutoCompact ONLY on COMPACTED (preserving on BUSY/ABORTED/DEFERRED/NO_ELIGIBLE_SESSION/throw), noteUsageCalibration REBUILD/IN_PLACE clears, and span-too-small vs unexpected throw', async () => {
  const { AGY_BG_COMPACT_SYM, decideAgyCompactTailNote, noteUsageCalibration } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const { BasicCompactionEngine } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction-basic', 'lib', 'index.js')).href)
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t381-03-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []

  try {
    let manualBridgeImpl = async () => ({ status: 'COMPACTED' })
    let activeRelay = false
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => false,
      canRunBackgroundPreCompact: () => false,
      canSyncCompactionOnNextTurn: (_sid, opts = {}) => !(opts.respectRelay && activeRelay),
      getManualCompactBlockReason: () => null,
      hasPendingDeferredCompaction: () => false,
      runManualSlashPreCompact: (...args) => manualBridgeImpl(...args),
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('llm', {})
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    sessions.flush = async () => {}
    const tokenMeter = new TokenMeter(ctx)
    ctx.sessions = sessions
    ctx.tokenMeter = tokenMeter
    const isoCtx = ctx.isolate('compaction')
    const engine = new BasicCompactionEngine(isoCtx, { auto: true })
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: true,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const seedDeferredSession = async (id) => {
      const s = sessions.prepare(id, { meta: { cwd: TEST_CWD } })
      s.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      for (const [t, tok] of [[1, 90_000], [2, 145_000], [3, 185_000]]) {
        s.append('turn/start', { turn: t })
        if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
        s.append('user/message', { id: `u-${id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Long prompt turn ${t} `.repeat(12) }] }, { surfaceOp: 'append' })
        s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
        s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Long reply turn ${t} `.repeat(12) }] } }, { surfaceOp: 'append' })
        s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
      }
      writeFileSync(path.join(handoffsDir, `main-spans-session-${s.id}.json`), JSON.stringify({
        version: 1, dshSessionId: s.id, commitNow: false, updatedAt: Date.now(),
        spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: '归档 1..3', origin: 'main', updatedAt: Date.now() }],
      }), 'utf8')
      // Arm pendingDeferredAutoCompact via real before-request defer
      activeRelay = true
      s.append('turn/start', { turn: 4 })
      s.append('user/message', { id: `u-${id}-4`, role: 'user', turn: 4, source: { kind: 'human' }, content: [{ type: 'text', text: 'P4' }] }, { surfaceOp: 'append' })
      await ctx.waterfall('agent/before-request', { agent: { session: s } }, async () => {})
      activeRelay = false
      assert.equal(getGlobalRuntimeState().bySession.get(s)?.pendingDeferredAutoCompact, true)
      return s
    }

    const closeTurn4 = (s) => {
      s.append('assistant/message', { turn: 4, step: 1, message: { id: `a-${s.id}-4`, role: 'assistant', content: [{ type: 'text', text: 'A4' }] } }, { surfaceOp: 'append' })
      s.append('turn/end', { turn: 4, reason: { kind: 'completed' } })
    }
    const makeAgent = (session) => ({
      id: session.id,
      session,
      runMaintenance(fn) { return Promise.resolve().then(() => fn(new AbortController().signal)) },
    })

    // 1. Manual /compact non-COMPACTED statuses & bridge throw MUST preserve pendingDeferredAutoCompact
    const nonClearCases = [
      ['BUSY', async () => ({ status: 'BUSY' }), false],
      ['ABORTED', async () => ({ status: 'ABORTED' }), false],
      ['DEFERRED', async () => ({ status: 'DEFERRED' }), false],
      ['NO_ELIGIBLE_SESSION', async () => ({ status: 'NO_ELIGIBLE_SESSION' }), false],
      ['THROW', async () => { throw new Error('upstream bridge timeout') }, false],
    ]
    for (const [label, impl, expectsReject] of nonClearCases) {
      const s = await seedDeferredSession(`t381-03-manual-${label.toLowerCase()}`)
      closeTurn4(s)
      manualBridgeImpl = impl
      if (expectsReject) {
        await assert.rejects(() => engine.compactNow(makeAgent(s), new AbortController().signal, `cmd-${label}`))
      } else {
        await engine.compactNow(makeAgent(s), new AbortController().signal, `cmd-${label}`)
      }
      assert.equal(
        getGlobalRuntimeState().bySession.get(s)?.pendingDeferredAutoCompact,
        true,
        `manual /compact status=${label} MUST NOT clear pendingDeferredAutoCompact`,
      )
    }

    // Also verify signal-aborted manual /compact rejects and preserves pendingDeferredAutoCompact
    {
      const sAbort = await seedDeferredSession('t381-03-manual-sig-abort')
      closeTurn4(sAbort)
      const ac = new AbortController()
      manualBridgeImpl = async () => { ac.abort(new Error('user cancel')); return { status: 'ABORTED' } }
      await assert.rejects(() => engine.compactNow(makeAgent(sAbort), ac.signal, 'cmd-sig-abort'))
      assert.equal(getGlobalRuntimeState().bySession.get(sAbort)?.pendingDeferredAutoCompact, true)
    }

    // Manual /compact COMPACTED -> clears pendingDeferredAutoCompact!
    const sOk = await seedDeferredSession('t381-03-manual-compacted')
    closeTurn4(sOk)
    manualBridgeImpl = async () => ({ status: 'COMPACTED' })
    await engine.compactNow(makeAgent(sOk), new AbortController().signal, 'cmd-ok')
    assert.equal(getGlobalRuntimeState().bySession.get(sOk)?.pendingDeferredAutoCompact, false, 'manual /compact COMPACTED must clear pendingDeferredAutoCompact')

    // Manual /compact without bridge.runManualSlashPreCompact & uncompactedClosed.length > 0 -> clears pendingDeferredAutoCompact!
    {
      const sNoBridge = await seedDeferredSession('t381-03-manual-nobridge')
      closeTurn4(sNoBridge)
      const savedBridge = globalThis[AGY_BG_COMPACT_SYM]
      globalThis[AGY_BG_COMPACT_SYM] = { ...savedBridge, runManualSlashPreCompact: undefined }
      try {
        await engine.compactNow(makeAgent(sNoBridge), new AbortController().signal, 'cmd-nobridge')
      } finally {
        globalThis[AGY_BG_COMPACT_SYM] = savedBridge
      }
      assert.equal(getGlobalRuntimeState().bySession.get(sNoBridge)?.pendingDeferredAutoCompact, false, 'manual /compact without upstream bridge must clear pendingDeferredAutoCompact on commit')
    }

    // 2. noteUsageCalibration physical REBUILD & IN_PLACE receipts clear pendingDeferredAutoCompact
    for (const [kind, flag] of [['rebuild', { agySessionRebuilt: true }], ['inplace', { agyCompactedInPlace: true }]]) {
      const sCal = await seedDeferredSession(`t381-03-cal-${kind}`)
      // Prime lastCutHintTurn = 3 on Turn 4? First verify tailNote before receipt sees pendingDeferredAutoCompact=true
      const stCal = getGlobalRuntimeState().bySession.get(sCal)
      stCal.agyTailNoteState = { lastReminded8NBucket: 0, lastRemindedWatermarkTier: 180_000, lastCutHintTurn: 3, lastDeferredBreakTurn: 0, lastCompactionEndSeq: -1 }
      assert.equal(decideAgyCompactTailNote({ sessionObj: sCal, upstreamTokens: 185_000 }, { handoffsDir }).inject, true)
      noteUsageCalibration(sCal, { inputTokens: 1000, cacheReadTokens: 19_000, contextPromptTokens: 20_000, ...flag }, 1000, 999)
      assert.equal(stCal.pendingDeferredAutoCompact, false, `noteUsageCalibration ${kind} receipt must clear pendingDeferredAutoCompact`)
      assert.equal(decideAgyCompactTailNote({ sessionObj: sCal, upstreamTokens: 185_000 }, { handoffsDir }).inject, false)
    }

    // 3. considerAutoCompact L7320 span-too-small clears vs L7323 unexpected throw preserves
    const origEstimateMessage = tokenMeter.estimateMessage.bind(tokenMeter)
    const sSmall = await seedDeferredSession('t381-03-span-small')
    try {
      tokenMeter.estimateMessage = () => { throw new Error('nothing to compact in range') }
      await ctx.waterfall('agent/before-request', { agent: { session: sSmall } }, async () => {})
      assert.equal(autoCompactState(sSmall).lastDecision?.skipped, 'span-too-small')
      assert.equal(getGlobalRuntimeState().bySession.get(sSmall)?.pendingDeferredAutoCompact, false, 'L7320 span-too-small must clear pendingDeferredAutoCompact')
    } finally {
      tokenMeter.estimateMessage = origEstimateMessage
    }

    const sThrow = await seedDeferredSession('t381-03-plan-throw')
    try {
      tokenMeter.estimateMessage = () => { throw new Error('EIO unexpected commit failure') }
      await ctx.waterfall('agent/before-request', { agent: { session: sThrow } }, async () => {})
      assert.equal(getGlobalRuntimeState().bySession.get(sThrow)?.pendingDeferredAutoCompact, true, 'L7323 unexpected throw must preserve pendingDeferredAutoCompact')
    } finally {
      tokenMeter.estimateMessage = origEstimateMessage
    }
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.1-04: Rule W respectRelay boundary (199k yields, 200k releases, 205k unindexed strictly holds without bare-compact)', async () => {
  const { AGY_BG_COMPACT_SYM, DEFAULT_AGY_RESPECT_RELAY_MAX_TOKENS } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  assert.equal(DEFAULT_AGY_RESPECT_RELAY_MAX_TOKENS, 200_000)
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t381-04-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []

  try {
    const syncCalls = []
    let activeRelay = true
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => false,
      canRunBackgroundPreCompact: () => false,
      canSyncCompactionOnNextTurn: (sid, opts = {}) => {
        syncCalls.push({ sid, opts })
        return !(opts.respectRelay && activeRelay)
      },
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const buildSess = (id, finalTok, indexed) => {
      const s = sessions.prepare(id, { meta: { cwd: TEST_CWD } })
      s.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      for (const [t, tok] of [[1, 70_000], [2, 130_000], [3, finalTok]]) {
        s.append('turn/start', { turn: t })
        if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
        s.append('user/message', { id: `u-${id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `P${t}` }] }, { surfaceOp: 'append' })
        s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
        s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `A${t}` }] } }, { surfaceOp: 'append' })
        s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
      }
      if (indexed) {
        writeFileSync(path.join(handoffsDir, `main-spans-session-${s.id}.json`), JSON.stringify({
          version: 1, dshSessionId: s.id, commitNow: false, updatedAt: Date.now(),
          spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: '归档 1..3', origin: 'main', updatedAt: Date.now() }],
        }), 'utf8')
      }
      s.append('turn/start', { turn: 4 })
      return s
    }

    // 199k indexed + activeRelay -> yields via respectRelay: true
    const s199 = buildSess('t381-04-199k', 199_000, true)
    await ctx.waterfall('agent/before-request', { agent: { session: s199 } }, async () => {})
    assert.equal(s199.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(autoCompactState(s199).lastDecision?.skipped, 'agy-passthrough-deferred')
    assert.deepEqual(syncCalls.at(-1)?.opts, { urgent: true, respectRelay: true })

    // 200k indexed + activeRelay -> releases via respectRelay: false
    const s200 = buildSess('t381-04-200k', 200_000, true)
    await ctx.waterfall('agent/before-request', { agent: { session: s200 } }, async () => {})
    assert.equal(s200.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(autoCompactState(s200).lastDecision?.rule, 'W')
    assert.deepEqual(syncCalls.at(-1)?.opts, { urgent: true, respectRelay: false })

    // 205k UNINDEXED (even with activeRelay=false) -> strictly holds without bare-compact!
    activeRelay = false
    const callsBefore205 = syncCalls.length
    const s205 = buildSess('t381-04-205k-unidx', 205_000, false)
    await ctx.waterfall('agent/before-request', { agent: { session: s205 } }, async () => {})
    assert.equal(s205.events.filter((e) => e.type === 'compaction/end').length, 0, '205k unindexed must never bare-compact')
    assert.equal(autoCompactState(s205).lastDecision?.skipped, 'awaiting-main-index-180k')
    assert.equal(syncCalls.length, callsBefore205, 'unindexed hold must return before calling bridge')
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.1-05: relay-drained 1500ms dual-track boundary (200ms parent wakeup cancels tDrain + fg catchup vs idle 1500ms bg commit)', async () => {
  const { AGY_BG_COMPACT_SYM } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t381-05-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origDateNow = Date.now
  const contextsToDispose = []

  let nowMs = 1_700_000_000_000
  let nextTimerId = 1
  const timers = new Map()
  Date.now = () => nowMs
  globalThis.setTimeout = (fn, delay = 0, ...args) => {
    const id = nextTimerId++
    const d = Math.max(0, Number(delay) || 0)
    const h = { id, fn, args, delay: d, fireAt: nowMs + d, cleared: false, unref() { return this } }
    timers.set(id, h)
    return h
  }
  globalThis.clearTimeout = (h) => {
    if (h && typeof h === 'object' && h.id) { h.cleared = true; timers.delete(h.id) }
    else timers.delete(h)
  }
  const advanceMs = (delta) => {
    const target = nowMs + delta
    while (true) {
      const due = [...timers.values()].filter((t) => !t.cleared && t.fireAt <= target).sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)
      if (!due.length) break
      const next = due[0]
      nowMs = next.fireAt
      timers.delete(next.id)
      next.fn(...next.args)
    }
    nowMs = target
  }

  try {
    const drainListeners = new Set()
    const bgPayloads = []
    let relayBusy = true
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => !relayBusy,
      canSyncCompactionOnNextTurn: (_sid, opts = {}) => !(opts.respectRelay && relayBusy),
      getManualCompactBlockReason: () => null,
      subscribeBackgroundWorkDrained: (fn) => {
        drainListeners.add(fn)
        return () => drainListeners.delete(fn)
      },
      scheduleBackgroundPreCompact: (p) => {
        bgPayloads.push(p)
        return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' })
      },
    }
    const emitDrain = (sid, reason = 'relay-drained') => {
      for (const fn of [...drainListeners]) fn(sid, reason)
    }

    const ctx = new Context()
    contextsToDispose.push(ctx)
    ctx.provide('tools', { register() { return () => {} } })
    ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
    const sessions = new SessionStore(ctx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
    ctx.sessions = sessions
    ctx.tokenMeter = new TokenMeter(ctx)
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode: 'sealed',
      topicIndexing: false,
    })

    const seed190 = (id) => {
      const s = sessions.prepare(id, { meta: { cwd: TEST_CWD } })
      s.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      writeFileSync(path.join(handoffsDir, `main-spans-session-${s.id}.json`), JSON.stringify({
        version: 1, dshSessionId: s.id, commitNow: false, updatedAt: nowMs,
        spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: '归档 1..3', origin: 'main', updatedAt: nowMs }],
      }), 'utf8')
      for (const [t, tok] of [[1, 80_000], [2, 140_000], [3, 190_000]]) {
        s.append('turn/start', { turn: t })
        if (t === 1) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
        s.append('user/message', { id: `u-${id}-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `P${t}` }] }, { surfaceOp: 'append' })
        s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
        s.append('assistant/message', { turn: t, step: 1, message: { id: `a-${id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `A${t}` }] } }, { surfaceOp: 'append' })
        s.append('turn/end', { turn: t, reason: { kind: 'completed' } })
        advanceMs(0)
      }
      return s
    }

    // Track 1: 200ms parent wakeup cancels 1500ms tDrain, then foreground before-request catches up Rule W
    relayBusy = true
    const sWake = seed190('t381-05-wakeup')
    assert.equal(sWake.events.filter((e) => e.type === 'compaction/end').length, 0)
    relayBusy = false
    emitDrain(sWake.id, 'relay-drained')
    const drainTimerWake = [...timers.values()].find((t) => t.delay === 1_500)
    assert.ok(drainTimerWake, 'relay-drained must arm default 1500ms debounce timer')
    advanceMs(200)
    sWake.append('turn/start', { turn: 4 })
    assert.equal(drainTimerWake.cleared, true, '200ms parent wakeup turn/start must cancel 1500ms tDrain')
    advanceMs(2_000)
    assert.equal(bgPayloads.length, 0, 'cancelled tDrain must not trigger background pre-compact')
    assert.equal(sWake.events.filter((e) => e.type === 'compaction/end').length, 0)
    await ctx.waterfall('agent/before-request', { agent: { session: sWake } }, async () => {})
    assert.equal(sWake.events.filter((e) => e.type === 'compaction/end').length, 1, 'foreground before-request catches up Rule W after wakeup cancels tDrain')
    assert.equal(autoCompactState(sWake).lastDecision?.rule, 'W')

    // Track 2: No parent wakeup -> 1500ms debounce commits background pre-compact with trigger='relay-drained'
    timers.clear()
    bgPayloads.length = 0
    relayBusy = true
    const sIdle = seed190('t381-05-idle')
    assert.equal(sIdle.events.filter((e) => e.type === 'compaction/end').length, 0)
    relayBusy = false
    emitDrain(sIdle.id, 'relay-drained')
    advanceMs(1_499)
    assert.equal(sIdle.events.filter((e) => e.type === 'compaction/end').length, 0, 'must not fire before 1500ms debounce elapses')
    assert.equal(bgPayloads.length, 0)
    advanceMs(1)
    assert.equal(sIdle.events.filter((e) => e.type === 'compaction/end').length, 1, 'must commit at exact 1500ms debounce')
    assert.equal(bgPayloads.length, 1)
    assert.equal(bgPayloads[0].trigger, 'relay-drained')
    assert.equal(bgPayloads[0].rule, 'W')
  } finally {
    timers.clear()
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
    Date.now = origDateNow
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.2-01: Steer stale detection, emergency-cut atomic disk strip (Rule C/Rule M/literal /compact/fail-closed/TOCTOU/child), steerProtectedFloor parity & before-request tail flush', async () => {
  const {
    isUserSteerEvent,
    stripRangeFromSpanList,
    loadAgyMainSpans,
    inspectAgyUnindexedTurns,
    parseBlockOrigin,
    extractSummaryText,
    AGY_BG_COMPACT_SYM,
  } = await import('../lib/index.js')
  const { autoCompactState } = await import('../lib/auto-engine.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t382-01-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []
  try {
    // 1) isUserSteerEvent strict predicate
    assert.equal(
      isUserSteerEvent({
        type: 'agent/inbox/spliced',
        data: { target: 'next-step', inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer now' }] }] },
      }),
      true,
    )
    assert.equal(
      isUserSteerEvent({
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', inserted: [{ role: 'user', source: { kind: 'user' } }] },
      }),
      false,
      'next-turn queued message must NOT match steer',
    )
    assert.equal(
      isUserSteerEvent({ type: 'agent/inbox/spliced', data: { target: 'next-step', inserted: [] } }),
      false,
      'claim removal inserted:[] must NOT match steer',
    )
    assert.equal(
      isUserSteerEvent({
        type: 'agent/inbox/spliced',
        data: { target: 'next-step', inserted: [{ role: 'user', source: { kind: 'plugin', plugin: 'wakeup' } }] },
      }),
      false,
      'plugin/wakeup injection must NOT match steer',
    )
    assert.equal(
      isUserSteerEvent({
        type: 'agent/inbox/spliced',
        data: { target: 'next-step', inserted: [{ role: 'assistant', source: { kind: 'user' } }] },
      }),
      false,
    )

    // 2) Pure stripRangeFromSpanList: disjoint, full drop, left trim + proportional tokens + preserved updatedAt, right slice, TOCTOU guard, immutability
    const origSpan = Object.freeze({
      fromTurn: 155,
      toTurn: 164,
      turns: '155..164',
      summary: 'coarse draft',
      isCoarseChapter: true,
      recallableTokens: 2000,
      approxTokensTag: '~2k',
      updatedAt: 1000,
    })
    const newerSpan = Object.freeze({
      fromTurn: 159,
      toTurn: 164,
      turns: '159..164',
      summary: 'newer concurrent write',
      recallableTokens: 1200,
      approxTokensTag: '~1.2k',
      updatedAt: 2000,
    })
    const trimRes = stripRangeFromSpanList([origSpan], 159, 164, { maxUpdatedAtMs: 1500 })
    assert.equal(trimRes.changed, true)
    assert.equal(trimRes.spans.length, 1)
    assert.equal(trimRes.spans[0].fromTurn, 155)
    assert.equal(trimRes.spans[0].toTurn, 158)
    assert.equal(trimRes.spans[0].turns, '155..158')
    assert.equal(trimRes.spans[0].isCoarseChapter, true)
    assert.equal(trimRes.spans[0].updatedAt, 1000, 'left-trimmed prefix must preserve original updatedAt')
    assert.equal(trimRes.spans[0].recallableTokens, 800)
    assert.equal(trimRes.spans[0].approxTokensTag, '~800')
    const toctouRes = stripRangeFromSpanList([origSpan, newerSpan], 159, 164, { maxUpdatedAtMs: 1500 })
    assert.equal(toctouRes.changed, true)
    assert.equal(toctouRes.spans.length, 2)
    assert.equal(toctouRes.spans[1].summary, 'newer concurrent write', 'newer span with updatedAt >= maxUpdatedAtMs must be kept untouched')
    const midCut = stripRangeFromSpanList([origSpan], 158, 160, { maxUpdatedAtMs: 1500 })
    assert.equal(midCut.spans.length, 2)
    assert.equal(midCut.spans[0].turns, '155..157')
    assert.equal(midCut.spans[0].isCoarseChapter, false)
    assert.equal(midCut.spans[1].turns, '161..164')
    assert.equal(midCut.spans[1].isCoarseChapter, true)

    // Harness setup
    const warns = []
    const flushedSids = []
    const bgScheduleCalls = []
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: () => true,
      getManualCompactBlockReason: () => null,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
      scheduleBackgroundPreCompact: (p) => {
        bgScheduleCalls.push(p)
        return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' })
      },
    }
    const makeCtx = (extraCfg = {}) => {
      const ctx = new Context()
      contextsToDispose.push(ctx)
      ctx.provide('tools', { register() { return () => {} } })
      ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
      ctx.logger = () => ({ info() {}, warn: (m) => warns.push(String(m)), error() {} })
      const sessions = new SessionStore(ctx)
      const origPrep = sessions.prepare.bind(sessions)
      sessions.prepare = (id, opts) => { const s = origPrep(id, opts); if (s.header?.id) sessions.enter(s); return s }
      sessions.flush = async (s) => { flushedSids.push(s.id) }
      ctx.sessions = sessions
      ctx.tokenMeter = new TokenMeter(ctx)
      apply(ctx, {
        compactConfigDir: TEST_COMPACT_CONFIG_DIR,
        takeoverNativeCompaction: false,
        autoEngine: true,
        agyAutoCompact: true,
        handoffsDir,
        autoDigestMode: 'sealed',
        topicIndexing: false,
        logger: { warn: (m) => warns.push(String(m)) },
        ...extraCfg,
      })
      return { ctx, sessions }
    }
    const { ctx, sessions } = makeCtx()
    const appendTurn = (s, t, { tok = 190_000, time = t * 10_000, close = true, steerAfterMs = 0, steerBeforeMs = 0 } = {}) => {
      s.append('turn/start', { turn: t, time })
      if (t === 1 || t === 159) s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
      s.append('user/message', { id: `u-${s.id}-${t}`, role: 'user', turn: t, time: time + 10, source: { kind: 'user' }, content: [{ type: 'text', text: `User turn ${t} payload ${'x'.repeat(400)}` }] }, { surfaceOp: 'append' })
      if (steerBeforeMs > 0) {
        s.append('agent/inbox/spliced', { target: 'next-step', time: steerBeforeMs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'pre-write steer' }] }] })
      }
      s.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 2000, cacheReadTokens: tok - 2000, contextPromptTokens: tok, steps: 2 } } })
      s.append('assistant/message', { turn: t, step: 1, time: time + 20, message: { id: `a-${s.id}-${t}`, role: 'assistant', content: [{ type: 'text', text: `Assistant turn ${t} reply ${'y'.repeat(400)}` }] } }, { surfaceOp: 'append' })
      if (steerAfterMs > 0) {
        s.append('agent/inbox/spliced', { target: 'next-step', time: steerAfterMs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mid-turn steer redirect' }] }] })
      }
      if (close) s.append('turn/end', { turn: t, time: time + 50, reason: { kind: 'completed' } })
    }

    // 3) Pre-write Steer (evMs <= updatedAt) -> false; Post-write Steer (evMs > updatedAt) -> true & holds Rule W
    const sHold = sessions.prepare('t382-hold', { meta: { cwd: TEST_CWD } })
    sHold.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const spanTs = 5_000_000
    for (let t = 159; t <= 163; t++) appendTurn(sHold, t, { tok: 160_000, time: spanTs - (165 - t) * 1000 })
    appendTurn(sHold, 164, { tok: 195_000, time: spanTs - 500, steerBeforeMs: spanTs })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sHold.id}.json`), JSON.stringify({
      version: 1, conversationId: `conv-${sHold.id}`, dshSessionId: sHold.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_DRAFT_159_164', origin: 'main', isCoarseChapter: true, updatedAt: spanTs }],
      coarseChapters: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_DRAFT_159_164', origin: 'main', isCoarseChapter: true, updatedAt: spanTs }],
    }), 'utf8')
    const preInfo = inspectAgyUnindexedTurns(sHold, undefined, loadAgyMainSpans(sHold, { handoffsDir }))
    assert.equal(preInfo.ledgerStale, false, 'pre-write steer (evMs <= span.updatedAt) must NOT trigger steerStale')
    assert.equal(preInfo.steerStale, false)

    // Append post-write steer inside Turn 164 (with explicit turn: 164 and evMs > spanTs)
    const steerTs = spanTs + 500
    sHold.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'actually pivot!' }] }] })
    const postInfo = inspectAgyUnindexedTurns(sHold, undefined, loadAgyMainSpans(sHold, { handoffsDir }))
    assert.equal(postInfo.ledgerStale, true)
    assert.equal(postInfo.ledgerStaleReason, 'steer')
    assert.equal(postInfo.steerStale, true)
    assert.equal(postInfo.steerRewindFrom, 159)
    assert.equal(postInfo.steerSpanTo, 164)
    assert.equal(postInfo.steerMs, steerTs)
    await ctx.waterfall('agent/before-request', { agent: { session: sHold } }, async () => {})
    assert.equal(autoCompactState(sHold).lastDecision?.skipped, 'ledger-stale-in-turn', 'Rule W must hold when steerStale=true')
    assert.equal(sHold.events.filter((e) => e.type === 'compaction/end').length, 0)

    // 4) Emergency Rule C (360k) while steerStale=true -> pending (never ghost main) + strips ALL main-spans-*.json (preserving eraChapters & protected prefix)
    const sRuleC = sessions.prepare('t382-rulec', { meta: { cwd: TEST_CWD } })
    sRuleC.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const cidC = `conv-${sRuleC.id}`
    for (let t = 155; t <= 163; t++) appendTurn(sRuleC, t, { tok: 200_000, time: spanTs - (165 - t) * 1000 })
    appendTurn(sRuleC, 164, { tok: 370_000, time: spanTs - 100, steerAfterMs: steerTs })
    writeFileSync(path.join(handoffsDir, `shield-meta-${cidC}.json`), JSON.stringify({ sealedOverflowMaxTurn: 158 }), 'utf8')
    const ledgerObjC = {
      version: 1,
      conversationId: cidC,
      dshSessionId: sRuleC.id,
      commitNow: false,
      updatedAt: spanTs,
      spans: [
        { fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'GHOST_COARSE_155_164', origin: 'main', isCoarseChapter: true, recallableTokens: 5000, approxTokensTag: '~5k', updatedAt: spanTs },
      ],
      coarseChapters: [
        { fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'GHOST_COARSE_155_164', origin: 'main', isCoarseChapter: true, recallableTokens: 5000, approxTokensTag: '~5k', updatedAt: spanTs },
      ],
      eraChapters: [
        { id: 'era_1_150', fromTurn: 1, toTurn: 150, turns: '1..150', summary: 'KEEP_ERA_INTACT', origin: 'era', updatedAt: spanTs - 50_000 },
      ],
    }
    const convLedgerC = path.join(handoffsDir, `main-spans-${cidC}.json`)
    const sessLedgerC = path.join(handoffsDir, `main-spans-session-${sRuleC.id}.json`)
    const legLedgerC = path.join(handoffsDir, `main-spans-session-session-${sRuleC.id}.json`)
    for (const p of [convLedgerC, sessLedgerC, legLedgerC]) writeFileSync(p, JSON.stringify(ledgerObjC), 'utf8')

    // Verify sealedFloor parity: steerRewindFrom === 159, zero turns <= 158 in unindexedClosedSet
    const infoC = inspectAgyUnindexedTurns(sRuleC, undefined, loadAgyMainSpans(sRuleC, { handoffsDir }, cidC))
    assert.equal(infoC.steerProtectedFloor, 158)
    assert.equal(infoC.steerRewindFrom, 159)
    assert.equal(infoC.unindexedClosedTurns, 6, 'only unsealed closed turns 159..164 counted (zero <= 158)')

    await ctx.waterfall('agent/before-request', { agent: { session: sRuleC } }, async () => {})
    assert.equal(autoCompactState(sRuleC).lastDecision?.rule, 'C')
    const isCpEv = (e) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.data?.source?.plugin === 'compact')
    const cpEventsC = sRuleC.events.filter(isCpEv)
    assert.ok(cpEventsC.length >= 2, '155..158 main + 159..164 pending chunks expected')
    const cp159 = cpEventsC.find((e) => extractSummaryText(e).includes('159..164'))
    assert.ok(cp159, '159..164 checkpoint must exist')
    assert.equal(parseBlockOrigin(extractSummaryText(cp159)), 'pending', 'polluted range MUST be pending, NEVER ghost origin:main')
    assert.equal(extractSummaryText(cp159).includes('GHOST_COARSE_155_164'), false)
    for (const p of [convLedgerC, sessLedgerC, legLedgerC]) {
      const after = JSON.parse(readFileSync(p, 'utf8'))
      assert.equal(after.spans.length, 1, `all matching ledger files must trim polluted suffix: ${p}`)
      assert.equal(after.spans[0].turns, '155..158')
      assert.equal(after.spans[0].updatedAt, spanTs, 'trimmed prefix must keep original updatedAt')
      assert.equal(after.eraChapters.length, 1)
      assert.equal(after.eraChapters[0].summary, 'KEEP_ERA_INTACT')
    }

    // 5) autoDigestMode: 'auto' emits origin: 'auto' (never ghost origin:main) on Rule M emergency cut
    const { ctx: ctxAuto, sessions: sessAuto } = makeCtx({ autoDigestMode: 'auto' })
    const sAuto = sessAuto.prepare('t382-auto-mode', { meta: { cwd: TEST_CWD } })
    sAuto.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sAuto, 1, { tok: 120_000, time: spanTs - 500 })
    appendTurn(sAuto, 2, { tok: 150_000, time: spanTs - 200, steerAfterMs: steerTs })
    const autoLedgerPath = path.join(handoffsDir, `main-spans-session-${sAuto.id}.json`)
    writeFileSync(autoLedgerPath, JSON.stringify({
      version: 1, conversationId: `conv-${sAuto.id}`, dshSessionId: sAuto.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'GHOST_RULE_M', origin: 'main', updatedAt: spanTs }],
    }), 'utf8')
    await ctxAuto.waterfall('agent/before-request', { agent: { session: sAuto } }, async () => {})
    assert.equal(autoCompactState(sAuto).lastDecision?.rule, 'M')
    const autoCp = sAuto.events.find(isCpEv)
    assert.ok(autoCp)
    assert.equal(parseBlockOrigin(extractSummaryText(autoCp)), 'auto', 'autoDigestMode:auto must emit origin:auto, never ghost origin:main')
    assert.equal(extractSummaryText(autoCp).includes('GHOST_RULE_M'), false)
    const afterAutoLedger = JSON.parse(readFileSync(autoLedgerPath, 'utf8'))
    assert.equal(afterAutoLedger.spans.length, 0)
    assert.equal(afterAutoLedger.commitNow, false, 'commitNow disarmed after successful strip')

    // 6) Literal /compact while steerStale=true -> pending + disk stripped
    const sSlash = sessions.prepare('t382-slash', { meta: { cwd: TEST_CWD } })
    sSlash.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sSlash, 1, { tok: 90_000, time: spanTs - 500 })
    appendTurn(sSlash, 2, { tok: 110_000, time: spanTs - 200, steerAfterMs: steerTs })
    sSlash.append('turn/start', { turn: 3, time: steerTs + 100 })
    sSlash.append('user/message', { id: 'u-slash-3', role: 'user', turn: 3, source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] }, { surfaceOp: 'append' })
    const slashLedgerPath = path.join(handoffsDir, `main-spans-session-${sSlash.id}.json`)
    writeFileSync(slashLedgerPath, JSON.stringify({
      version: 1, conversationId: `conv-${sSlash.id}`, dshSessionId: sSlash.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'GHOST_SLASH', origin: 'main', updatedAt: spanTs }],
    }), 'utf8')
    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    const slashCp = sSlash.events.find(isCpEv)
    assert.ok(slashCp)
    assert.equal(parseBlockOrigin(extractSummaryText(slashCp)), 'pending')
    assert.equal(extractSummaryText(slashCp).includes('GHOST_SLASH'), false)
    assert.equal(JSON.parse(readFileSync(slashLedgerPath, 'utf8')).spans.length, 0)

    // 7) Fail-closed strip (P1-1 cross-turn retry latch `st.steerStripPending` + P1-4b coarse-only <3 prefix mirror + P1-4c unrelated corrupt sibling skip)
    // 7a) P1-4c: pre-existing corrupt unrelated sibling file (not in loadedLedgers) warns & skips without blocking valid loaded ledger strip
    const sCorruptSib = sessions.prepare('t382-corrupt-sib', { meta: { cwd: TEST_CWD } })
    sCorruptSib.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const sibGoodPath = path.join(handoffsDir, `main-spans-session-${sCorruptSib.id}.json`)
    const sibBadPath = path.join(handoffsDir, `main-spans-session-session-${sCorruptSib.id}.json`)
    writeFileSync(sibGoodPath, JSON.stringify({
      version: 1, conversationId: `conv-${sCorruptSib.id}`, dshSessionId: sCorruptSib.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'VALID_TO_STRIP', origin: 'main', updatedAt: spanTs }],
    }), 'utf8')
    writeFileSync(sibBadPath, '{pre-existing-corrupt-json', 'utf8')
    const warnsBeforeSib = warns.length
    const sibBundle = loadAgyMainSpans(sCorruptSib, { handoffsDir, logger: { warn: (m) => warns.push(String(m)) } })
    const sibStripRes = sibBundle.stripPollutedFrontierSync(1, 2, steerTs)
    assert.equal(sibStripRes.ok, true, 'pre-existing corrupt unrelated sibling must NOT permanently wedge strip')
    assert.equal(sibStripRes.stripped, 1)
    assert.equal(JSON.parse(readFileSync(sibGoodPath, 'utf8')).spans.length, 0)
    assert.ok(warns.length > warnsBeforeSib, 'unrelated corrupt sibling must still emit warning')

    // 7b) P1-4b: coarseChapters-only trimmed <3-turn protected prefix is mirrored into spans before filtering coarseChapters
    const sCoarseOnly = sessions.prepare('t382-coarse-only', { meta: { cwd: TEST_CWD } })
    sCoarseOnly.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const coarseOnlyPath = path.join(handoffsDir, `main-spans-session-${sCoarseOnly.id}.json`)
    writeFileSync(coarseOnlyPath, JSON.stringify({
      version: 1, conversationId: `conv-${sCoarseOnly.id}`, dshSessionId: sCoarseOnly.id, commitNow: false, updatedAt: spanTs,
      spans: [],
      coarseChapters: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'COARSE_ONLY_PREFIX', origin: 'main', isCoarseChapter: true, recallableTokens: 1000, approxTokensTag: '~1k', updatedAt: spanTs }],
    }), 'utf8')
    const coarseOnlyBundle = loadAgyMainSpans(sCoarseOnly, { handoffsDir })
    const coarseOnlyRes = coarseOnlyBundle.stripPollutedFrontierSync(157, 164, steerTs)
    assert.equal(coarseOnlyRes.ok, true)
    const afterCoarseOnly = JSON.parse(readFileSync(coarseOnlyPath, 'utf8'))
    assert.equal(afterCoarseOnly.coarseChapters.length, 0, 'trimmed 155..156 (<4 turns) removed from coarseChapters')
    assert.equal(afterCoarseOnly.spans.length, 1, 'protected prefix 155..156 must be mirrored into spans without data loss')
    assert.equal(afterCoarseOnly.spans[0].turns, '155..156')
    assert.equal(afterCoarseOnly.spans[0].isCoarseChapter, false)
    assert.equal(afterCoarseOnly.spans[0].updatedAt, spanTs)

    // 7c) Stage 38.3 §C.2.1 (migrated from Stage 38.2 P1-1): Turn N valid loaded ledger fails pre-commit strip -> Fail-Closed (0 compaction/end, latches st.steerStripPending, preserves commitNow:true) -> Turn N+1 while still broken stays Fail-Closed & tail-note prompts -> 7d SyntaxError keeps latch -> repair clears polluted spans while preserving commitNow:true until actual commit disarms it!
    const { decideAgyCompactTailNote } = await import('../lib/index.js')
    const sFail = sessions.prepare('t382-failclosed', { meta: { cwd: TEST_CWD } })
    sFail.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sFail, 1, { tok: 120_000, time: spanTs - 400 })
    appendTurn(sFail, 2, { tok: 140_000, time: spanTs - 100, steerAfterMs: steerTs })
    const goodPath = path.join(handoffsDir, `main-spans-session-${sFail.id}.json`)
    const goodLedgerPayload = JSON.stringify({
      version: 1, conversationId: `conv-${sFail.id}`, dshSessionId: sFail.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'GHOST_FAILCLOSED', origin: 'main', updatedAt: spanTs }],
    }, null, 2)
    writeFileSync(goodPath, goodLedgerPayload, 'utf8')
    // Inject deterministic pre-commit write failure (read-only file: readable by loadAgyMainSpans, EPERM on atomic renameSync)
    chmodSync(goodPath, 0o444)
    await ctx.waterfall('agent/before-request', { agent: { session: sFail } }, async () => {})
    assert.equal(sFail.events.filter((e) => e.type === 'compaction/end').length, 0, 'Stage 38.3 Fail-Closed: pre-commit strip failure MUST write 0 compaction/end')
    assert.equal(autoCompactState(sFail).lastDecision?.skipped, 'steer-strip-failed-fail-closed')
    assert.equal(warns.some((w) => w.includes('fail-closed')), true)
    assert.equal(JSON.parse(readFileSync(goodPath, 'utf8')).commitNow, true, 'Fail-Closed must preserve commitNow armed')

    // Turn N+1 while disk is STILL broken: inspectAgyUnindexedTurns retries (still fails) -> keeps steerStale=true & ledgerStale=true; tail note emits Steer hint; Rule M/W stays Fail-Closed!
    appendTurn(sFail, 3, { tok: 195_000, time: steerTs + 500, close: false })
    const stillBrokenInfo = inspectAgyUnindexedTurns(sFail, undefined, loadAgyMainSpans(sFail, { handoffsDir }))
    assert.equal(stillBrokenInfo.steerStale, true, 'while retry fails, st.steerStripPending must keep steerStale=true!')
    assert.equal(stillBrokenInfo.ledgerStale, true)
    const stillBrokenNote = decideAgyCompactTailNote({ sessionObj: sFail, upstreamTokens: 195_000 }, { handoffsDir })
    assert.equal(stillBrokenNote.inject, true, 'tail note must keep prompting while steerStripPending fails')
    assert.equal(stillBrokenNote.mode, 'cut-180k')
    assert.ok(stillBrokenNote.note.includes('Steer'))

    // Close Turn 3 (still broken) -> Rule M MUST stay Fail-Closed with 0 compaction/end!
    sFail.append('turn/end', { turn: 3, time: steerTs + 600, reason: { kind: 'completed' } })
    await ctx.waterfall('agent/before-request', { agent: { session: sFail } }, async () => {})
    assert.equal(autoCompactState(sFail).lastDecision?.skipped, 'steer-strip-pending-fail-closed', 'Rule M must fail closed while steerStripPending still failing')
    assert.equal(sFail.events.filter((e) => e.type === 'compaction/end').length, 0)

    // 7d) Reviewer-C P1-1: before retry, known failed path `goodPath` turns into invalid JSON (SyntaxError, no longer in loadedLedgerPathSet) -> MUST NOT skip as unrelated corrupt sibling; must stay ok:false and preserve latch until repaired!
    chmodSync(goodPath, 0o666)
    rmSync(goodPath, { recursive: true, force: true })
    writeFileSync(goodPath, '{corrupted-known-failed-target-json', 'utf8')
    const corruptRetryBundle = loadAgyMainSpans(sFail, { handoffsDir })
    const directReqFail = corruptRetryBundle.stripPollutedFrontierSync(1, 2, steerTs, { requiredPaths: [goodPath] })
    assert.equal(directReqFail.ok, false, 'known failed path becoming SyntaxError must still fail closed (ok:false)')
    assert.ok(directReqFail.failedPaths.includes(goodPath))
    const stillLatchedOnSyntaxErr = inspectAgyUnindexedTurns(sFail, undefined, loadAgyMainSpans(sFail, { handoffsDir }))
    assert.equal(stillLatchedOnSyntaxErr.steerStale, true, 'st.steerStripPending must stay latched when requiredPath triggers SyntaxError')
    assert.equal(stillLatchedOnSyntaxErr.ledgerStale, true)

    // Now repair goodPath back to valid JSON -> next retry succeeds, strips polluted 1..2, clears latch & preserves commitNow:true (since 0 commit happened yet), then next before-request commits Rule M & disarms commitNow!
    writeFileSync(goodPath, goodLedgerPayload, 'utf8')
    const recoveredInfo = inspectAgyUnindexedTurns(sFail, undefined, loadAgyMainSpans(sFail, { handoffsDir }))
    assert.equal(recoveredInfo.steerStale, false, 'after repairing JSON, automatic retry must clear st.steerStripPending and steerStale!')
    assert.equal(recoveredInfo.ledgerStale, false)
    const recoveredLedger = JSON.parse(readFileSync(goodPath, 'utf8'))
    assert.equal(recoveredLedger.spans.length, 0, 'recovered retry must strip polluted 1..2 spans from disk')
    assert.equal(recoveredLedger.commitNow, true, 'Stage 38.3: commitNow stays armed until actual commit succeeds')
    await ctx.waterfall('agent/before-request', { agent: { session: sFail } }, async () => {})
    assert.equal(sFail.events.filter((e) => e.type === 'compaction/end').length, 1, 'after recovery, next before-request commits Rule M cleanly')
    assert.equal(JSON.parse(readFileSync(goodPath, 'utf8')).commitNow, false, 'commitNow disarmed after actual Rule M commit succeeds')

    // 7e) Stage 38.3 §C.2.1 (migrated from Stage 38.2 Reviewer-C P1-2): when pre-commit strip fails during turn-end cut, 0 compaction/end written & bridge.scheduleBackgroundPreCompact MUST be called 0 times; after recovery, next cut resumes background handoff scheduling!
    bgScheduleCalls.length = 0
    const sBgGuard = sessions.prepare('t382-bg-guard', { meta: { cwd: TEST_CWD } })
    sBgGuard.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const bgLedgerPath = path.join(handoffsDir, `main-spans-session-${sBgGuard.id}.json`)
    const bgLedgerPayload = JSON.stringify({
      version: 1, conversationId: `conv-${sBgGuard.id}`, dshSessionId: sBgGuard.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'GHOST_BG_GUARD', origin: 'main', updatedAt: spanTs }],
    }, null, 2)
    appendTurn(sBgGuard, 1, { tok: 120_000, time: spanTs - 400 })
    writeFileSync(bgLedgerPath, bgLedgerPayload, 'utf8')
    chmodSync(bgLedgerPath, 0o444)
    appendTurn(sBgGuard, 2, { tok: 195_000, time: spanTs - 100, steerAfterMs: steerTs })
    // Allow turn-end setTimeout(0) background cut to fire
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(sBgGuard.events.filter((e) => e.type === 'compaction/end').length, 0, 'Stage 38.3 Fail-Closed: turn-end strip failure MUST write 0 compaction/end')
    assert.equal(bgScheduleCalls.filter((c) => c.sessionId === sBgGuard.id).length, 0, 'strip failure turn MUST emit 0 calls to scheduleBackgroundPreCompact!')
    assert.equal(inspectAgyUnindexedTurns(sBgGuard, undefined, loadAgyMainSpans(sBgGuard, { handoffsDir })).steerStale, true, 'latch remains active while read-only ledger blocks strip')

    // Restore permissions/file -> retry clears latch & commits Rule M on before-request, then Turn 3 indexed at 195k cuts & resumes scheduleBackgroundPreCompact normally!
    chmodSync(bgLedgerPath, 0o666)
    writeFileSync(bgLedgerPath, bgLedgerPayload, 'utf8')
    await ctx.waterfall('agent/before-request', { agent: { session: sBgGuard } }, async () => {})
    assert.equal(JSON.parse(readFileSync(bgLedgerPath, 'utf8')).spans.length, 0, 'next turn before-request recovered and stripped polluted spans')
    assert.equal(JSON.parse(readFileSync(bgLedgerPath, 'utf8')).commitNow, false, 'commitNow disarmed after recovered Rule M commits')
    const t3Ts = steerTs + 5000
    writeFileSync(bgLedgerPath, JSON.stringify({
      version: 1, conversationId: `conv-${sBgGuard.id}`, dshSessionId: sBgGuard.id, commitNow: false, updatedAt: t3Ts,
      spans: [{ fromTurn: 1, toTurn: 3, turns: '1..3', summary: 'CLEAN_RECOVERED_1_3', origin: 'main', updatedAt: t3Ts }],
    }, null, 2), 'utf8')
    appendTurn(sBgGuard, 3, { tok: 195_000, time: t3Ts - 500 })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(bgScheduleCalls.filter((c) => c.sessionId === sBgGuard.id).length, 1, 'after latch clears, background handoff scheduling resumes cleanly')

    // 8) Stage 38.3 §C.2.1 (migrated): Commit throws before committing any chunk (span-too-small) -> polluted steer frontier was cleaned pre-commit while commitNow remains armed & 0 compaction/end written
    const sThrow = sessions.prepare('t382-throw', { meta: { cwd: TEST_CWD } })
    sThrow.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sThrow, 1, { tok: 370_000, time: spanTs - 200, steerAfterMs: steerTs })
    const throwLedgerPath = path.join(handoffsDir, `main-spans-session-${sThrow.id}.json`)
    const throwRaw = JSON.stringify({
      version: 1, conversationId: `conv-${sThrow.id}`, dshSessionId: sThrow.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 1, turns: '1', summary: 'KEEP_ON_PRECOMMIT_THROW', origin: 'main', updatedAt: spanTs }],
    })
    writeFileSync(throwLedgerPath, throwRaw, 'utf8')
    const origAppend = sThrow.append.bind(sThrow)
    sThrow.append = (type, data, opts) => {
      if (type === 'compaction/start') throw new Error('no compactable range in synthetic pre-commit throw')
      return origAppend(type, data, opts)
    }
    await ctx.waterfall('agent/before-request', { agent: { session: sThrow } }, async () => {})
    assert.equal(autoCompactState(sThrow).lastDecision?.skipped, 'span-too-small')
    assert.equal(sThrow.events.filter((e) => e.type === 'compaction/end').length, 0)
    const afterThrowLedger = JSON.parse(readFileSync(throwLedgerPath, 'utf8'))
    assert.equal(afterThrowLedger.spans.length, 0, 'Stage 38.3 pre-commit guard strips polluted steer span before commit attempt')
    assert.equal(afterThrowLedger.commitNow, true, 'span-too-small throw MUST preserve commitNow armed')
    sThrow.append = origAppend

    // 9) Child-worker (C-Child) path runs cleanly with ledgerBundle = null and unindexedInfo = null (zero ReferenceError/TypeError)
    const sChild = sessions.prepare('t382-child', { meta: { cwd: TEST_CWD, delegationDepth: 1 } })
    sChild.externalCallerId = 'relay-worker-t382'
    sChild.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sChild, 1, { tok: 350_000, time: spanTs - 200 })
    await ctx.waterfall('agent/before-request', { agent: { session: sChild } }, async () => {})
    assert.equal(autoCompactState(sChild).lastDecision?.rule, 'C-Child')
    assert.equal(sChild.events.filter((e) => e.type === 'compaction/end').length, 1)

    // 10) steerProtectedFloor resilience: corrupt shield-meta logs warn & falls back to 0 without blocking valid sibling; sealedFloor >= 164 & confirmed main/L1 -> inert; partial L1 155..160 -> rewindFrom 161
    const sFloor = sessions.prepare('t382-floor', { meta: { cwd: TEST_CWD } })
    sFloor.meta = { cwd: TEST_CWD, antigravityConversationId: 'cid-corrupt-a' }
    sFloor.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (let t = 155; t <= 164; t++) appendTurn(sFloor, t, { tok: 160_000, time: spanTs - (166 - t) * 1000, steerAfterMs: t === 164 ? steerTs : 0 })
    writeFileSync(path.join(handoffsDir, 'shield-meta-cid-corrupt-a.json'), '{broken json', 'utf8')
    writeFileSync(path.join(handoffsDir, `shield-meta-conv-${sFloor.id}.json`), JSON.stringify({ sealedOverflowMaxTurn: 164 }), 'utf8')
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sFloor.id}.json`), JSON.stringify({
      version: 1, conversationId: `conv-${sFloor.id}`, dshSessionId: sFloor.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'SEALED_FRONTIER', origin: 'main', isCoarseChapter: true, updatedAt: spanTs }],
    }), 'utf8')
    const warnsBeforeCorrupt = warns.length
    const floorBundle = loadAgyMainSpans(sFloor, { handoffsDir, logger: { warn: (m) => warns.push(String(m)) } })
    assert.ok(warns.length > warnsBeforeCorrupt, 'corrupt shield-meta must emit warning')
    assert.equal(floorBundle.sealedFloor, 164, 'corrupt shield-meta must not block sibling valid shield-meta')
    const floorInfo = inspectAgyUnindexedTurns(sFloor, undefined, floorBundle)
    assert.equal(floorInfo.steerStale, false, 'sealedFloor >= 164 must make frontier 155..164 inert')

    // Partial [epoch L1] 155..160 with frontier 155..164 -> rewindFrom === 161; full confirmed 155..164 -> inert
    const sL1 = sessions.prepare('t382-l1', { meta: { cwd: TEST_CWD } })
    sL1.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    for (let t = 155; t <= 164; t++) appendTurn(sL1, t, { tok: 150_000, time: spanTs - (166 - t) * 1000, steerAfterMs: t === 164 ? steerTs : 0 })
    const pPartial = planSpanCompaction(sL1, ctx.tokenMeter, {
      from: 'turn:155', to: 'turn:160', summary: '[epoch L1 · turns:155..160 · origin:auto] folded epoch', allowZeroSavings: true,
    }, 0)
    commitSpanCompaction(sL1, ctx.tokenMeter, pPartial)
    sL1.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer after L1' }] }] })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sL1.id}.json`), JSON.stringify({
      version: 1, conversationId: `conv-${sL1.id}`, dshSessionId: sL1.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'STRADDLING_L1', origin: 'main', isCoarseChapter: true, updatedAt: spanTs }],
    }), 'utf8')
    const l1PartialInfo = inspectAgyUnindexedTurns(sL1, undefined, loadAgyMainSpans(sL1, { handoffsDir }))
    assert.equal(l1PartialInfo.confirmedCompactedMaxTurn, 160)
    assert.equal(l1PartialInfo.steerStale, true)
    assert.equal(l1PartialInfo.steerRewindFrom, 161, 'partial L1 155..160 must clamp rewindFrom to 161')

    const pFull = planSpanCompaction(sL1, ctx.tokenMeter, {
      from: 'turn:161', to: 'turn:164', summary: 'confirmed main 161..164', origin: 'main', allowZeroSavings: true,
    }, 0)
    commitSpanCompaction(sL1, ctx.tokenMeter, pFull)
    sL1.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerTs + 200, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'late steer on confirmed main' }] }] })
    const l1FullInfo = inspectAgyUnindexedTurns(sL1, undefined, loadAgyMainSpans(sL1, { handoffsDir }))
    assert.equal(l1FullInfo.confirmedCompactedMaxTurn, 164)
    assert.equal(l1FullInfo.steerStale, false, 'confirmed origin:main / L1 covering 155..164 must be inert')

    // 11) before-request tail-only flush below 140k when tail Steer exists + P1-4d deduplication via lastFlushedTailSteerMs
    flushedSids.length = 0
    const sFlush = sessions.prepare('t382-flush', { meta: { cwd: TEST_CWD } })
    sFlush.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sFlush, 1, { tok: 60_000, time: spanTs - 500 })
    await ctx.waterfall('agent/before-request', { agent: { session: sFlush } }, async () => {})
    assert.equal(flushedSids.filter((id) => id === sFlush.id).length, 0, '<140k without tail Steer must NOT flush')
    sFlush.append('agent/inbox/spliced', { target: 'next-step', turn: 1, time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'low-tok steer 1' }] }] })
    await ctx.waterfall('agent/before-request', { agent: { session: sFlush } }, async () => {})
    assert.equal(flushedSids.filter((id) => id === sFlush.id).length, 1, '<140k WITH tail Steer after _lastCompactionEndSeq MUST flush once')
    await ctx.waterfall('agent/before-request', { agent: { session: sFlush } }, async () => {})
    assert.equal(flushedSids.filter((id) => id === sFlush.id).length, 1, 'repeated before-request without newer Steer MUST deduplicate flush')
    sFlush.append('agent/inbox/spliced', { target: 'next-step', turn: 1, time: steerTs + 500, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'low-tok steer 2' }] }] })
    await ctx.waterfall('agent/before-request', { agent: { session: sFlush } }, async () => {})
    assert.equal(flushedSids.filter((id) => id === sFlush.id).length, 2, 'newer tail Steer MUST trigger fresh flush once')
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    for (const f of ['t382-failclosed', 't382-bg-guard']) {
      try { chmodSync(path.join(handoffsDir, `main-spans-session-${f}.json`), 0o666) } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T38.2-02: Multi-turn autoTurns range hint (cut-180k & routine-8n), single-turn brevity, steer/steer+growth wording & routine-8n Steer deduplication', async () => {
  const { decideAgyCompactTailNote, noteUsageCalibration } = await import('../lib/index.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-t382-02-'))
  try {
    const { ctx, sessions, tokenMeter } = await createTestHarness()
    ctx.sessions = sessions
    ctx.tokenMeter = tokenMeter
    apply(ctx, {
      compactConfigDir: TEST_COMPACT_CONFIG_DIR,
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      topicIndexing: false,
    })

    const sess = sessions.prepare('t382-02-main', { meta: { cwd: TEST_CWD } })
    sess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const closeTurn = (t, time = t * 1000) => {
      sess.append('turn/start', { turn: t, time })
      sess.append('user/message', { id: `u-${t}`, role: 'user', turn: t, time: time + 10, source: { kind: 'user' }, content: [{ type: 'text', text: `P${t}` }] }, { surfaceOp: 'append' })
      sess.append('assistant/message', { turn: t, step: 1, time: time + 20, message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `A${t}` }] } }, { surfaceOp: 'append' })
      sess.append('turn/end', { turn: t, time: time + 30, reason: { kind: 'completed' } })
    }

    // Seed indexed 1..158, then unindexed 159..163 closed + 164 open -> T159..164 (6 turns)
    const baseTs = 6_000_000
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sess.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sess.id, commitNow: false, updatedAt: baseTs,
      spans: [{ fromTurn: 1, toTurn: 158, turns: '1..158', summary: '前序 1..158', origin: 'main', updatedAt: baseTs }],
    }), 'utf8')
    for (let t = 159; t <= 163; t++) closeTurn(t, baseTs + (t - 158) * 1000)
    sess.append('turn/start', { turn: 164, time: baseTs + 6000 })
    sess.append('user/message', { id: 'u-164', role: 'user', turn: 164, time: baseTs + 6010, source: { kind: 'user' }, content: [{ type: 'text', text: 'P164' }] }, { surfaceOp: 'append' })

    const cutMulti = decideAgyCompactTailNote({ sessionObj: sess, upstreamTokens: 192_000 }, { handoffsDir })
    assert.equal(cutMulti.inject, true)
    assert.equal(cutMulti.mode, 'cut-180k')
    assert.ok(cutMulti.note.includes('本次 turns:"auto" 将覆盖 T159..164 共 6 轮（含前序未索引纯对话轮，请逐段概括勿只写末轮）；'))
    assert.ok(cutMulti.note.includes('保留最近 1 轮对话原文（近章工程上下文由 `1B` 热区完整保留，`legacy` 模式保留 8 轮）'))
    assert.equal(cutMulti.note.includes('保留最近 8 轮对话原文'), false)
    assert.equal(cutMulti.note.slice(1, -1).includes(']'), false)

    // routine-8n multi-turn wording (8 unindexed turns T159..166)
    const sessRoutine = sessions.prepare('t382-02-routine', { meta: { cwd: TEST_CWD } })
    sessRoutine.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sessRoutine.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sessRoutine.id, commitNow: false, updatedAt: baseTs,
      spans: [{ fromTurn: 1, toTurn: 158, turns: '1..158', summary: '前序 1..158', origin: 'main', updatedAt: baseTs }],
    }), 'utf8')
    for (let t = 159; t <= 165; t++) {
      sessRoutine.append('turn/start', { turn: t, time: baseTs + t })
      sessRoutine.append('user/message', { id: `ur-${t}`, role: 'user', turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `PR${t}` }] }, { surfaceOp: 'append' })
      sessRoutine.append('assistant/message', { turn: t, step: 1, message: { id: `ar-${t}`, role: 'assistant', content: [{ type: 'text', text: `AR${t}` }] } }, { surfaceOp: 'append' })
      sessRoutine.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    sessRoutine.append('turn/start', { turn: 166, time: baseTs + 999 })
    sessRoutine.append('user/message', { id: 'ur-166', role: 'user', turn: 166, source: { kind: 'user' }, content: [{ type: 'text', text: 'PR166' }] }, { surfaceOp: 'append' })
    const rMulti = decideAgyCompactTailNote({ sessionObj: sessRoutine, upstreamTokens: 95_000 }, { handoffsDir })
    assert.equal(rMulti.inject, true)
    assert.equal(rMulti.mode, 'routine-8n')
    assert.ok(rMulti.note.includes('本次 turns:"auto" 将覆盖 T159..166 共 8 轮（含前序未索引纯对话轮，请逐段概括勿只写末轮）；'))
    assert.ok(rMulti.note.endsWith('仅限工具轮顺手搭车，纯问答轮请忽略严禁单调]'))
    assert.equal(rMulti.note.slice(1, -1).includes(']'), false)

    // Single-turn T9 omits multi-turn phrase and keeps exact prefix /unindexedTurns=1 contextTokens=~190k:/
    const sessSingle = sessions.prepare('t382-02-single', { meta: { cwd: TEST_CWD } })
    sessSingle.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sessSingle.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sessSingle.id, commitNow: false, updatedAt: baseTs,
      spans: [{ fromTurn: 1, toTurn: 8, turns: '1..8', summary: '归档 1..8', origin: 'main', updatedAt: baseTs }],
    }), 'utf8')
    sessSingle.append('turn/start', { turn: 9, time: baseTs + 500 })
    sessSingle.append('user/message', { id: 'us-9', role: 'user', turn: 9, source: { kind: 'user' }, content: [{ type: 'text', text: 'P9' }] }, { surfaceOp: 'append' })
    const cutSingle = decideAgyCompactTailNote({ sessionObj: sessSingle, upstreamTokens: 190_000 }, { handoffsDir })
    assert.equal(cutSingle.inject, true)
    assert.equal(cutSingle.mode, 'cut-180k')
    assert.match(cutSingle.note, /unindexedTurns=1 contextTokens=~190k: 本次 turns:"auto" 将覆盖 T9；/)
    assert.equal(cutSingle.note.includes('含前序未索引纯对话轮'), false)
    assert.equal(cutSingle.note.slice(1, -1).includes(']'), false)

    // <180k Steer triggers routine-8n once & deduplicates via lastRemindedSteerMs after commit(); >=180k Steer & steer+growth wording
    const sessSteer = sessions.prepare('t382-02-steer', { meta: { cwd: TEST_CWD } })
    sessSteer.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    const writeTs = baseTs + 10_000
    for (let t = 159; t <= 163; t++) {
      sessSteer.append('turn/start', { turn: t, time: writeTs - 5000 + t })
      sessSteer.append('user/message', { id: `ust-${t}`, role: 'user', turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `PS${t}` }] }, { surfaceOp: 'append' })
      sessSteer.append('assistant/message', { turn: t, step: 1, message: { id: `ast-${t}`, role: 'assistant', content: [{ type: 'text', text: `AS${t}` }] } }, { surfaceOp: 'append' })
      sessSteer.append('turn/end', { turn: t, reason: { kind: 'completed' } })
    }
    sessSteer.append('turn/start', { turn: 164, time: writeTs - 100 })
    sessSteer.append('user/message', { id: 'ust-164', role: 'user', turn: 164, source: { kind: 'user' }, content: [{ type: 'text', text: 'PS164' }] }, { surfaceOp: 'append' })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sessSteer.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sessSteer.id, commitNow: false, updatedAt: writeTs,
      spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST', origin: 'main', isCoarseChapter: true, updatedAt: writeTs }],
    }), 'utf8')
    const steerTs1 = writeTs + 200
    sessSteer.append('agent/inbox/spliced', { target: 'next-step', time: steerTs1, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mid-turn steer' }] }] })

    const rSteer1 = decideAgyCompactTailNote({ sessionObj: sessSteer, upstreamTokens: 85_000 }, { handoffsDir })
    assert.equal(rSteer1.inject, true, '<180k Steer must trigger routine-8n even at curBucket=0')
    assert.equal(rSteer1.mode, 'routine-8n')
    assert.ok(rSteer1.note.includes('本次 turns:"auto" 将覆盖 T159..164 共 6 轮（含前序未索引纯对话轮，请逐段概括勿只写末轮）；'))
    assert.ok(rSteer1.note.includes('写摘要后中途被用户 Steer 打断，turns:"auto" 将自动回卷覆写 T159..164，请按最终走向完整重写'))
    assert.ok(rSteer1.note.endsWith('仅限工具轮顺手搭车，纯问答轮请忽略严禁单调]'))
    assert.equal(rSteer1.note.slice(1, -1).includes(']'), false)
    rSteer1.commit()
    const rSteerDup = decideAgyCompactTailNote({ sessionObj: sessSteer, upstreamTokens: 88_000 }, { handoffsDir })
    assert.equal(rSteerDup.inject, false, 'same steerMs must deduplicate via lastRemindedSteerMs after commit()')

    // >=180k pure steer hint
    const cutSteer = decideAgyCompactTailNote({ sessionObj: sessSteer, upstreamTokens: 192_000 }, { handoffsDir })
    assert.equal(cutSteer.inject, true)
    assert.equal(cutSteer.mode, 'cut-180k')
    assert.ok(cutSteer.note.includes('写摘要后中途被用户 Steer 打断，turns:"auto" 将自动回卷覆写 T159..164，请按最终走向完整重写'))
    assert.equal(cutSteer.note.slice(1, -1).includes(']'), false)

    // >=180k steer+growth hint
    sessSteer.append('assistant/message', { turn: 164, step: 1, message: { id: 'ast-164', role: 'assistant', content: [{ type: 'text', text: 'AS164' }] } }, { surfaceOp: 'append' })
    sessSteer.append('turn/end', { turn: 164, reason: { kind: 'completed' } })
    noteUsageCalibration(sessSteer, { contextPromptTokens: 210_000, lastCompactCallContextTokens: 170_000, postCompactTurnGrowthTokens: 40_000 }, 0, undefined, { turn: 164, isAgy: true })
    sessSteer.append('turn/start', { turn: 165, time: writeTs + 1000 })
    sessSteer.append('user/message', { id: 'ust-165', role: 'user', turn: 165, source: { kind: 'user' }, content: [{ type: 'text', text: 'PS165' }] }, { surfaceOp: 'append' })
    const cutBoth = decideAgyCompactTailNote({ sessionObj: sessSteer, upstreamTokens: 210_000 }, { handoffsDir })
    assert.equal(cutBoth.inject, true)
    assert.equal(cutBoth.mode, 'cut-180k')
    assert.ok(cutBoth.note.includes('上轮写摘要后仍有新增读取且中途被用户 Steer 打断，请顺带将上轮后半步关键结论并入本轮摘要并按最终走向覆写 T159..165'))
    assert.equal(cutBoth.note.slice(1, -1).includes(']'), false)
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('Stage1-Wave1A (§A2): Tier-1/Tier-2 redaction split, zero business-word damage, toxic regex removal & COMPACT_HOOKS_SYM hook', async () => {
  const {
    COMPACT_HOOKS_SYM,
    sanitizeSensitiveSummaryText,
    sanitizeCloudSafetyFallbackText,
    sanitizeEventSummaryText,
  } = await import('../lib/index.js')

  const credJson = 'adc-demo-00000001.json'
  const saJson = 'service-account-demo.json'
  const projId = 'project-00000000-0000-0000-000'
  const email = 'alice@example.com'
  const secretTok = 'sk-demo1234567890abcdef123456'

  // 1. Tier 1 redacts ONLY real credentials, project ID, and email (case-insensitive & idempotent)
  const tier1Input = `cfg=${credJson} sa=${saJson} tok=${secretTok} proj=${projId.toUpperCase()} mail=${email}`
  const tier1Out = sanitizeSensitiveSummaryText(tier1Input)
  assert.equal(
    tier1Out,
    'cfg=adc-credential-config sa=adc-credential-config tok=redacted-secret-token proj=cloud-project-id mail=redacted-email',
  )
  assert.equal(sanitizeSensitiveSummaryText(tier1Out), tier1Out, 'Tier 1 must be idempotent')
  assert.equal(sanitizeSensitiveSummaryText(null), null)
  assert.equal(sanitizeSensitiveSummaryText(''), '')

  // 2. Tier 1 causes ZERO damage to normal engineering/business terms and NEVER swallows cross-sentence prose
  const businessSample = 'SDK-HMAC-SHA256 Round-Robin gateway-router 删除了旧的测试记录；保留关键架构设计记录'
  assert.equal(sanitizeSensitiveSummaryText(businessSample), businessSample)

  // Hot-path event sanitizer uses Tier 1 only (never invokes Tier 2 business-term softening)
  const ev = { seq: 1, data: { summary: `gateway quota ${credJson} ${projId} ${email} 删除了旧的测试记录` } }
  assert.equal(sanitizeEventSummaryText(ev), 1)
  assert.equal(ev.data.summary, 'gateway quota adc-credential-config cloud-project-id redacted-email 删除了旧的测试记录')

  // 3. Tier 2 softens auth headers/presets + applies Tier 1 redaction, while NEVER swallowing prose via unbounded .*?
  const tier2Input = `SDK-HMAC-SHA256 UNSIGNED-PAYLOAD mode: 'unrestricted' ${projId} ${email} 删除了旧的临时分支，保留完整架构设计记录`
  const tier2Out = sanitizeCloudSafetyFallbackText(tier2Input)
  assert.ok(tier2Out.includes('standard-auth'))
  assert.ok(tier2Out.includes('specialized-preset'))
  assert.ok(tier2Out.includes('cloud-project-id'))
  assert.ok(tier2Out.includes('redacted-email'))
  assert.ok(tier2Out.includes('删除了旧的临时分支，保留完整架构设计记录'), 'Tier 2 must permanently ban cross-sentence .*? swallowing')
  assert.equal(sanitizeCloudSafetyFallbackText(tier2Out), tier2Out, 'Tier 2 must be idempotent')

  // 4. COMPACT_HOOKS_SYM exposes sanitizeCloudSafetyFallbackText during plugin lifecycle and cleans up on dispose
  const { ctx, sessions, tokenMeter } = await createTestHarness()
  ctx.sessions = sessions
  ctx.tokenMeter = tokenMeter
  const prevTier2Hook = globalThis[COMPACT_HOOKS_SYM]?.sanitizeCloudSafetyFallbackText
  const restore = apply(ctx, {
    compactConfigDir: TEST_COMPACT_CONFIG_DIR,
    takeoverNativeCompaction: false,
    topicIndexing: false,
  })
  try {
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.sanitizeSensitiveSummaryText, sanitizeSensitiveSummaryText)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.sanitizeCloudSafetyFallbackText, sanitizeCloudSafetyFallbackText)
  } finally {
    restore?.()
    try { await ctx.stop?.() } catch {}
    try { ctx.emit?.('dispose') } catch {}
  }
  assert.equal(globalThis[COMPACT_HOOKS_SYM]?.sanitizeCloudSafetyFallbackText, prevTier2Hook)
})

test('Stage1-Wave1A (P2-6): commitSegmentedAgySpans skips span-too-small chunks, tracks lastCommittedChunk watermark, returns 0 when all skipped & rethrows unexpected errors', async () => {
  const { commitSegmentedAgySpans, collectUncompactedClosedTurnTokens } = await import('../lib/index.js')
  const { sessions, tokenMeter } = await createTestHarness()

  const appendTurn = (sess, t) => {
    sess.append('turn/start', { turn: t, time: t * 1000 })
    sess.append('user/message', { id: `u-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `User turn ${t} detailed payload `.repeat(12) }] }, { surfaceOp: 'append' })
    sess.append('assistant/message', { turn: t, step: 1, message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `Assistant turn ${t} response `.repeat(12) }] } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: t, time: t * 1000 + 50, reason: { kind: 'completed' } })
  }

  // 1. Tail chunk (turns 3..4) has no compactable surface events -> skipped with warn, lastCommittedToTurn stays 2 (NOT 4)
  const sessTailSkip = sessions.prepare('p2-6-tail-skip', { meta: { cwd: TEST_CWD } })
  appendTurn(sessTailSkip, 1)
  appendTurn(sessTailSkip, 2)
  // Turns 3..4 have only turn/start + turn/end (zero RAW surface nodes -> planSpanCompaction throws empty/no compactable)
  for (const t of [3, 4]) {
    sessTailSkip.append('turn/start', { turn: t, time: t * 1000 })
    sessTailSkip.append('turn/end', { turn: t, time: t * 1000 + 10, reason: { kind: 'completed' } })
  }
  const warnsTail = []
  const segTail = commitSegmentedAgySpans(sessTailSkip, tokenMeter, {
    compClosed: [1, 2, 3, 4],
    healedLedgerSpans: [
      { fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Chunk 1..2 main summary', origin: 'main' },
      { fromTurn: 3, toTurn: 4, turns: '3..4', summary: 'Chunk 3..4 empty tail', origin: 'main' },
    ],
    uncompactedTurnTokens: collectUncompactedClosedTurnTokens(sessTailSkip, inspectSessionLog(sessTailSkip)),
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, logger: { warn: (m) => warnsTail.push(String(m)) } },
  })
  assert.equal(segTail.chunks.length, 2)
  assert.equal(segTail.committedList.length, 1, 'chunk 1..2 commits while tail chunk 3..4 is skipped')
  assert.equal(segTail.lastCommittedToTurn, 2, 'lastCommittedToTurn must reflect last committed chunk (2), not skipped tail chunk (4)')
  assert.ok(segTail.lastCommitted && segTail.lastEndEventSeq >= 0)
  assert.equal(warnsTail.length, 1)
  assert.match(warnsTail[0], /skipped chunk 3\.\.4/)

  // 2. All chunks skipped (already compacted -> no uncompacted closed turn / empty compactable range) -> returns 0 cleanly
  const sessAllSkip = sessions.prepare('p2-6-all-skip', { meta: { cwd: TEST_CWD } })
  appendTurn(sessAllSkip, 1)
  appendTurn(sessAllSkip, 2)
  // First commit turns 1..2 so the surface holds only an immutable <compacted-summary> checkpoint
  const initialCommit = commitSegmentedAgySpans(sessAllSkip, tokenMeter, {
    compClosed: [1, 2],
    healedLedgerSpans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Initial 1..2', origin: 'main' }],
    uncompactedTurnTokens: collectUncompactedClosedTurnTokens(sessAllSkip, inspectSessionLog(sessAllSkip)),
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR },
  })
  assert.equal(initialCommit.committedList.length, 1)
  const warnsAll = []
  const segAll = commitSegmentedAgySpans(sessAllSkip, tokenMeter, {
    compClosed: [1, 2],
    healedLedgerSpans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Re-run already compacted 1..2', origin: 'main' }],
    uncompactedTurnTokens: new Map(),
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, logger: { warn: (m) => warnsAll.push(String(m)) } },
  })
  assert.equal(segAll.committedList.length, 0)
  assert.equal(segAll.lastCommitted, null)
  assert.equal(segAll.lastSummaryEventSeq, undefined)
  assert.equal(segAll.lastEndEventSeq, undefined)
  assert.equal(segAll.lastCommittedToTurn, 0, 'all-skipped chunks must return lastCommittedToTurn = 0')
  assert.equal(warnsAll.length, 1)
  assert.match(warnsAll[0], /skipped chunk 1\.\.2/)

  // 3. Unexpected non-span-too-small error MUST propagate instead of being swallowed
  const sessErr = sessions.prepare('p2-6-unexpected-err', { meta: { cwd: TEST_CWD } })
  appendTurn(sessErr, 1)
  const brokenMeter = Object.assign(Object.create(tokenMeter), {
    estimateMessage: () => { throw new Error('EIO unexpected storage failure') },
  })
  assert.throws(() => commitSegmentedAgySpans(sessErr, brokenMeter, {
    compClosed: [1],
    healedLedgerSpans: [{ fromTurn: 1, toTurn: 1, turns: '1', summary: 'Boom', origin: 'main' }],
    uncompactedTurnTokens: new Map([[1, 500]]),
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR },
  }), /EIO unexpected storage failure/)
})

test('Stage1-Wave1A (P2-7): disarmCommitNowSync preserves rawObj.updatedAt, records commitNowDisarmedAt, protects loadAgyMainSpans sorting & Era Guard 4 freshness', async () => {
  const { loadAgyMainSpans } = await import('../lib/index.js')
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-p2-7-'))
  try {
    const { sessions } = await createTestHarness()
    const sess = sessions.prepare('p2-7-disarm', { meta: { cwd: TEST_CWD, antigravityConversationId: 'conv-p2-7-new' } })

    const olderPath = path.join(handoffsDir, `main-spans-session-${sess.id}.json`)
    const newerPath = path.join(handoffsDir, 'main-spans-conv-p2-7-new.json')

    // Older sibling has commitNow: true and updatedAt: 2000 (and a span WITHOUT per-span updatedAt)
    writeFileSync(olderPath, JSON.stringify({
      version: 1,
      conversationId: 'conv-p2-7-new',
      dshSessionId: sess.id,
      commitNow: true,
      updatedAt: 2000,
      spans: [{ fromTurn: 1, toTurn: 8, turns: '1..8', summary: 'OLDER_STALE_SUMMARY', origin: 'main' }],
    }, null, 2), 'utf8')

    // Newer canonical ledger has commitNow: false and updatedAt: 5000
    writeFileSync(newerPath, JSON.stringify({
      version: 1,
      conversationId: 'conv-p2-7-new',
      dshSessionId: sess.id,
      commitNow: false,
      updatedAt: 5000,
      spans: [{ fromTurn: 1, toTurn: 8, turns: '1..8', summary: 'NEWER_CANONICAL_SUMMARY', origin: 'main', updatedAt: 5000 }],
    }, null, 2), 'utf8')

    const bundleBefore = loadAgyMainSpans(sess, { handoffsDir })
    assert.equal(bundleBefore.mainSpansLedgerPath, newerPath)
    assert.equal(bundleBefore.healedLedgerSpans[0].summary, 'NEWER_CANONICAL_SUMMARY')
    assert.equal(bundleBefore.hasCommitNowFlag, true)

    // Disarm commitNow -> must keep olderPath.updatedAt === 2000 & newerPath.updatedAt === 5000 intact
    bundleBefore.disarmCommitNowSync()
    const olderAfter = JSON.parse(readFileSync(olderPath, 'utf8'))
    const newerAfter = JSON.parse(readFileSync(newerPath, 'utf8'))
    assert.equal(olderAfter.commitNow, false)
    assert.equal(olderAfter.updatedAt, 2000, 'disarmCommitNowSync MUST preserve original rawObj.updatedAt')
    assert.ok(typeof olderAfter.commitNowDisarmedAt === 'number' && olderAfter.commitNowDisarmedAt > 5000)
    assert.equal(newerAfter.commitNow, false)
    assert.equal(newerAfter.updatedAt, 5000, 'newer canonical ledger updatedAt MUST stay unchanged')

    // Re-load via loadAgyMainSpans -> newerPath (5000) MUST still sort first and win over disarmed olderPath (2000)
    const bundleAfter = loadAgyMainSpans(sess, { handoffsDir })
    assert.equal(bundleAfter.mainSpansLedgerPath, newerPath, 'disarmed older ledger must NOT hijack loadAgyMainSpans ordering')
    assert.equal(bundleAfter.healedLedgerSpans[0].summary, 'NEWER_CANONICAL_SUMMARY')
    assert.equal(bundleAfter.hasCommitNowFlag, false)

    // Era Guard 4 check: single disarmed ledger with span missing per-span updatedAt inherits original 2000 (<= eraUpdatedAt 3000)
    const sessEra = sessions.prepare('p2-7-era-guard4', { meta: { cwd: TEST_CWD } })
    const eraLedgerPath = path.join(handoffsDir, `main-spans-session-${sessEra.id}.json`)
    writeFileSync(eraLedgerPath, JSON.stringify({
      version: 1,
      dshSessionId: sessEra.id,
      commitNow: true,
      updatedAt: 2000,
      spans: [{ fromTurn: 1, toTurn: 10, turns: '1..10', summary: 'SPAN_NO_OWN_TS', origin: 'main' }],
      eraChapters: [{ fromTurn: 1, toTurn: 10, turns: '1..10', summary: 'ERA_1_10', updatedAt: 3000 }],
    }, null, 2), 'utf8')
    loadAgyMainSpans(sessEra, { handoffsDir }).disarmCommitNowSync()
    const eraReloaded = loadAgyMainSpans(sessEra, { handoffsDir })
    assert.equal(eraReloaded.ledgerUpdatedAtMs, 2000)
    assert.equal(eraReloaded.healedLedgerSpans[0].updatedAt, 2000, 'span without own updatedAt must inherit preserved 2000, not disarm timestamp')
    assert.ok(eraReloaded.healedLedgerSpans[0].updatedAt <= 3000, 'Era Guard 4 freshness (spanUpdatedAt <= eraUpdatedAt) remains valid')
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('Stage1-Wave1A (§C2.3): executeSummaryTierRecall supports optional config.mainSpans and preserves 400-char clip fallback', async () => {
  const { executeSummaryTierRecall } = await import('../lib/topic-index.js')
  const { sessions } = await createTestHarness()
  const emptySess = sessions.prepare('c2-3-main-spans', { meta: { cwd: TEST_CWD } })

  const longSummary = '长摘要内容验证四百字裁剪兜底口径'.repeat(40) // > 600 chars
  const mainSpans = [
    {
      fromTurn: 1,
      toTurn: 8,
      turns: '1..8',
      topics: ['context-compact', 'harness-core'],
      summary: longSummary,
      rawRecallTag: '@span:S1-40',
      updatedAt: 1_765_000_000_000,
    },
    {
      fromTurn: 9,
      toTurn: 16,
      turns: '9..16',
      topics: ['gateway'],
      summary: '网关熔断与路由切分阶段总结，含特定锚点 GATEWAY_CANARY_9_16。',
      rawRecallTag: '@span:S41-80',
      updatedAt: 1_765_000_060_000,
    },
    {
      fromTurn: 20,
      toTurn: 25,
      turns: '20..25',
      topics: ['relay-dispatch'],
      summary: '派发并发编排阶段总结。',
      rawRecallTag: '@span:S81-120',
    },
  ]

  // 1. @topic:<slug> reads from config.mainSpans even with zero session checkpoints and preserves 400-char clip
  const topicRes = executeSummaryTierRecall(emptySess, { target: '@topic:context-compact' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(topicRes.text.includes('stages: 1'))
  assert.ok(topicRes.text.includes('[Stage T1..8'))
  assert.ok(topicRes.text.includes('src:main-spans'))
  assert.ok(topicRes.text.includes('@span:S1-40'))
  const summaryLine = topicRes.text.split('\n').at(-1)
  assert.equal(Array.from(summaryLine).length, 400, 'executeSummaryTierRecall must preserve its 400-char clip fallback')

  // Unknown topic lists known topics including those contributed by config.mainSpans
  const missTopicRes = executeSummaryTierRecall(emptySess, { target: '@topic:nonexistent' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(missTopicRes.text.includes('context-compact'))
  assert.ok(missTopicRes.text.includes('gateway'))

  // 2. @turn:<range> with mode: summaries_only filters strictly to intersecting mainSpans
  const turnRes = executeSummaryTierRecall(emptySess, { target: '@turn:10..14', mode: 'summaries_only' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(turnRes.text.includes('stages: 1'))
  assert.ok(turnRes.text.includes('GATEWAY_CANARY_9_16'))
  assert.equal(turnRes.text.includes('[Stage T1..8'), false)
  assert.equal(turnRes.text.includes('[Stage T20..25'), false)

  // Non-intersecting @turn range returns 0 stages
  const emptyTurnRes = executeSummaryTierRecall(emptySess, { target: '@turn:50..60', mode: 'summaries_only' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(emptyTurnRes.text.includes('stages: 0'))

  // 3. @span:... with matching rawRecallTag and with turns: slice
  const spanTagRes = executeSummaryTierRecall(emptySess, { target: '@span:S41-80', mode: 'summaries_only' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(spanTagRes.text.includes('stages: 1'))
  assert.ok(spanTagRes.text.includes('GATEWAY_CANARY_9_16'))

  const spanSliceRes = executeSummaryTierRecall(emptySess, { target: '@span:S1-120 turns:20..22', mode: 'summaries_only' }, [], null, { mainSpans, topicIndexing: false })
  assert.ok(spanSliceRes.text.includes('stages: 1'))
  assert.ok(spanSliceRes.text.includes('派发并发编排阶段总结'))

  // 4. query filtering + executeRecall passthrough via options.compactConfig.mainSpans
  const queryRes = executeRecall(emptySess, { target: '@all', mode: 'summaries_only', query: 'GATEWAY_CANARY_9_16' }, {
    compactConfig: { mainSpans, topicIndexing: false },
  })
  assert.ok(queryRes.text.includes('stages: 1'))
  assert.ok(queryRes.text.includes('GATEWAY_CANARY_9_16'))

  // 5. Reviewer-B P1-1 regression A: zero checkpoints + real disk-shape mainSpans (no rawRecallTag) + unknown @span:S999-999 -> strictly 0 hits
  const diskShapeMainSpans = [
    { fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['context-compact'], summary: 'DISK_CHAPTER_ONE_ALPHA', origin: 'main' },
    { fromTurn: 3, toTurn: 4, turns: '3..4', topics: ['gateway'], summary: 'DISK_CHAPTER_TWO_BETA', origin: 'main' },
  ]
  const unknownSpanZeroCkpt = executeSummaryTierRecall(
    emptySess,
    { target: '@span:S999-999', mode: 'summaries_only' },
    [],
    null,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(unknownSpanZeroCkpt.text.includes('stages: 0'), 'unknown @span on zero-checkpoint + tagless mainSpans must return 0 stages')
  assert.equal(unknownSpanZeroCkpt.text.includes('DISK_CHAPTER_ONE_ALPHA'), false)
  assert.equal(unknownSpanZeroCkpt.text.includes('DISK_CHAPTER_TWO_BETA'), false)

  // Inverted turn range (@turn:10..5) and invalid turns slice (@span:S1-40 turns:10..5) return 0 stages
  const invertedTurnEmpty = executeSummaryTierRecall(
    emptySess,
    { target: '@turn:10..5', mode: 'summaries_only' },
    [],
    null,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(invertedTurnEmpty.text.includes('stages: 0'))

  // 6. Reviewer-B P1-1 regression B: multi-checkpoint session querying single @span: or @turn: does NOT mix unrelated chapters
  const { commitSegmentedAgySpans, collectUncompactedClosedTurnTokens } = await import('../lib/index.js')
  const { sessions: ckptSessions, tokenMeter: ckptMeter } = await createTestHarness()
  const multiSess = ckptSessions.prepare('c2-3-multi-ckpt', { meta: { cwd: TEST_CWD } })
  for (let t = 1; t <= 4; t++) {
    multiSess.append('turn/start', { turn: t, time: t * 1000 })
    multiSess.append('user/message', { id: `mu-${t}`, role: 'user', turn: t, source: { kind: 'human' }, content: [{ type: 'text', text: `Multi turn ${t} input `.repeat(12) }] }, { surfaceOp: 'append' })
    multiSess.append('assistant/message', { turn: t, step: 1, message: { id: `ma-${t}`, role: 'assistant', content: [{ type: 'text', text: `Multi turn ${t} reply `.repeat(12) }] } }, { surfaceOp: 'append' })
    multiSess.append('turn/end', { turn: t, time: t * 1000 + 50, reason: { kind: 'completed' } })
  }
  const segMulti = commitSegmentedAgySpans(multiSess, ckptMeter, {
    compClosed: [1, 2, 3, 4],
    healedLedgerSpans: diskShapeMainSpans,
    uncompactedTurnTokens: collectUncompactedClosedTurnTokens(multiSess, inspectSessionLog(multiSess)),
    config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, topicIndexing: false },
  })
  assert.equal(segMulti.committedList.length, 2)
  const ckpt1Tag = segMulti.committedList[0].recallTag.replace(/^\[recall:\s*|\]$/g, '').replace(/\s+turns:[^\s]+$/i, '').trim()
  const ckpt2Tag = segMulti.committedList[1].recallTag.replace(/^\[recall:\s*|\]$/g, '').replace(/\s+turns:[^\s]+$/i, '').trim()
  assert.match(ckpt1Tag, /^@span:S\d+-\d+(?:\+S\d+-\d+)*$/)
  assert.match(ckpt2Tag, /^@span:S\d+-\d+(?:\+S\d+-\d+)*$/)
  assert.notEqual(ckpt1Tag, ckpt2Tag)
  const multiEvents = multiSess.events
  const multiLogInfo = inspectSessionLog(multiSess)

  // Query bare ckpt1Tag (no turns: slice) with tagless mainSpans -> returns strictly chapter 1, zero chapter 2 leakage
  const singleSpanWithLedger = executeSummaryTierRecall(
    multiSess,
    { target: ckpt1Tag, mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(singleSpanWithLedger.text.includes('stages: 1'))
  assert.ok(singleSpanWithLedger.text.includes('DISK_CHAPTER_ONE_ALPHA'))
  assert.equal(singleSpanWithLedger.text.includes('DISK_CHAPTER_TWO_BETA'), false)
  assert.equal(singleSpanWithLedger.text.includes(ckpt2Tag), false)

  // Query bare ckpt2Tag without mainSpans -> returns strictly chapter 2, zero chapter 1 leakage
  const singleSpanNoLedger = executeSummaryTierRecall(
    multiSess,
    { target: ckpt2Tag, mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { topicIndexing: false },
  )
  assert.ok(singleSpanNoLedger.text.includes('stages: 1'))
  assert.ok(singleSpanNoLedger.text.includes('DISK_CHAPTER_TWO_BETA'))
  assert.equal(singleSpanNoLedger.text.includes('DISK_CHAPTER_ONE_ALPHA'), false)

  // Query with turns: slice on multi-checkpoint session -> strictly intersecting chapter only
  const slicedOnMulti = executeSummaryTierRecall(
    multiSess,
    { target: `${ckpt1Tag} turns:3..4`, mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(slicedOnMulti.text.includes('stages: 1'))
  assert.ok(slicedOnMulti.text.includes('DISK_CHAPTER_TWO_BETA'))
  assert.equal(slicedOnMulti.text.includes('DISK_CHAPTER_ONE_ALPHA'), false)

  // Query unknown @span:S999-999 & inverted @turn:10..5 on multi-checkpoint session -> strictly 0 stages
  const unknownOnMulti = executeSummaryTierRecall(
    multiSess,
    { target: '@span:S999-999', mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(unknownOnMulti.text.includes('stages: 0'))
  assert.equal(unknownOnMulti.text.includes('DISK_CHAPTER_ONE_ALPHA'), false)
  assert.equal(unknownOnMulti.text.includes('DISK_CHAPTER_TWO_BETA'), false)

  const invertedTurnOnMulti = executeSummaryTierRecall(
    multiSess,
    { target: '@turn:10..5', mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(invertedTurnOnMulti.text.includes('stages: 0'))
  assert.equal(invertedTurnOnMulti.text.includes('DISK_CHAPTER_ONE_ALPHA'), false)

  const invertedSliceOnMulti = executeSummaryTierRecall(
    multiSess,
    { target: `${ckpt1Tag} turns:10..5`, mode: 'summaries_only' },
    multiEvents,
    multiLogInfo,
    { mainSpans: diskShapeMainSpans, topicIndexing: false },
  )
  assert.ok(invertedSliceOnMulti.text.includes('stages: 0'))
})
