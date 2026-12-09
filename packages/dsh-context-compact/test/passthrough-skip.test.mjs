import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  apply,
  DEFAULT_PASSTHROUGH_PROVIDERS,
  DEFAULT_AGY_BASELINE_TOKENS,
  resolveSessionProvider,
  noteLiveSessionProvider,
  isPassthroughAutoCompactSkipped,
  isAgyAutoCompactEnabled,
  extractUpstreamPromptTokens,
  noteUsageCalibration,
  epochRecord,
  planSpanCompaction,
  commitSpanCompaction as rawCommitSpanCompaction,
  publishPrefixClass,
} from '../lib/index.js'
import { autoCompactState, autoFailures } from '../lib/auto-engine.js'

const TEST_COMPACT_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'compact-passthrough-'))
test.after(() => rmSync(TEST_COMPACT_CONFIG_DIR, { recursive: true, force: true }))
const commitSpanCompaction = (session, tokenMeter, plan, config = {}) =>
  rawCommitSpanCompaction(session, tokenMeter, plan, { compactConfigDir: TEST_COMPACT_CONFIG_DIR, ...config })

import { resolveDshRoot } from './resolve-dsh-root.mjs'

const DSH_ROOT = resolveDshRoot()
if (!DSH_ROOT) {
  test('passthrough-skip host integration (skipped: set DSH_ROOT to run)', { skip: 'DSH host runtime not installed' }, () => {})
  process.exit(0)
}
const { Context } = await import(pathToFileURL(path.join(DSH_ROOT, 'cordis', 'lib', 'index.js')).href)
const { default: SessionStore } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-session', 'lib', 'index.js')).href)
const { TokenMeter } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-token-meter', 'lib', 'index.js')).href)
const { scopeTarget } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-scope', 'lib', 'index.js')).href)

function createHarness(pluginConfig = {}) {
  const ctx = new Context()
  const contextEntries = []
  const tools = new Map()
  ctx.provide('tools', {
    register(def) {
      tools.set(def.name, def)
      return () => tools.delete(def.name)
    },
  })
  ctx.provide('systemPrompt', {
    section() { return () => {} },
    context(entry) {
      contextEntries.push(entry)
      return () => {
        const idx = contextEntries.indexOf(entry)
        if (idx >= 0) contextEntries.splice(idx, 1)
      }
    },
  })
  ctx.sessions = new SessionStore(ctx)
  ctx.tokenMeter = new TokenMeter(ctx)
  apply(ctx, {
    compactConfigDir: TEST_COMPACT_CONFIG_DIR,
    takeoverNativeCompaction: false,
    autoEngine: true,
    autoCoalesce: true,
    recallBudget: false,
    recallRollingDigest: false,
    hardWatermarkRatio: 0.5,
    ...pluginConfig,
  })
  const session = ctx.sessions.create(`passthrough-${Math.random().toString(36).slice(2, 8)}`, {
    meta: { cwd: 'C:/work/workspace' },
  })
  const dirEntry = () => contextEntries.find((e) => e.name === 'context-compact:directory')
  return { ctx, session, tools, dirEntry }
}

function appendProviderEvents(session, provider, model = 'test-model', contextWindow = 10_000) {
  session.append('request/header', {
    header: { config: { provider, model } },
    reason: 'change',
  })
  session.append('request/context', { provider, model, contextWindow })
}

function seedHeavyTurns(session, count, startTurn = 1, baseTime = Date.now() - 20 * 60_000) {
  for (let i = 0; i < count; i++) {
    const turn = startTurn + i
    const ts = baseTime + i * 1000
    session.append('turn/start', { turn, time: ts }, { time: ts })
    session.append('user/message', {
      id: `u-${turn}`,
      role: 'user',
      source: { kind: 'human' },
      content: [{ type: 'text', text: `User turn ${turn}: ${'alpha-payload '.repeat(320)}` }],
    }, { surfaceOp: 'append', time: ts + 100 })
    session.append('assistant/message', {
      turn,
      step: 1,
      time: ts + 500,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `Assistant turn ${turn}: ${'beta-response '.repeat(320)}` }],
      },
    }, { surfaceOp: 'append', time: ts + 500 })
    session.append('turn/end', { turn, time: ts + 600, reason: { kind: 'completed' } }, { time: ts + 600 })
  }
}

function compactionEvents(session) {
  return session.events.filter((ev) => ev?.type === 'compaction/end' || ev?.type === 'compaction/prune')
}

test('resolveSessionProvider handles request/header, request/context, live overrides, and mid-session switches', () => {
  assert.deepEqual([...DEFAULT_PASSTHROUGH_PROVIDERS], ['antigravity', 'cursor'])

  const fakeRc = { events: [], requestContext: () => ({ provider: 'Antigravity' }) }
  assert.equal(resolveSessionProvider(fakeRc), 'antigravity')
  assert.equal(isPassthroughAutoCompactSkipped(fakeRc), true)

  const fakeRh = { events: [], requestHeader: () => ({ config: { provider: 'Cursor' } }) }
  assert.equal(resolveSessionProvider(fakeRh), 'cursor')
  assert.equal(isPassthroughAutoCompactSkipped(fakeRh), true)

  const realEventShape = {
    events: [
      { seq: 0, type: 'request/header', data: { header: { config: { provider: 'google-vertex', model: 'gemini-4' } } } },
      { seq: 1, type: 'request/header', data: { header: { config: { provider: 'antigravity', model: 'gemini-4-neon' } } } },
    ],
  }
  assert.equal(resolveSessionProvider(realEventShape), 'antigravity')
  assert.equal(isPassthroughAutoCompactSkipped(realEventShape), true)

  // Explicit dynamic variable overrides older event log on mid-session switch
  assert.equal(resolveSessionProvider(realEventShape, { variables: { provider: 'google-vertex' } }), 'google-vertex')
  assert.equal(isPassthroughAutoCompactSkipped(realEventShape, {}, { variables: { provider: 'google-vertex' } }), false)

  // noteLiveSessionProvider takes precedence until a newer request/header or request/context is logged
  noteLiveSessionProvider(realEventShape, 'google-vertex')
  assert.equal(resolveSessionProvider(realEventShape), 'google-vertex')
  realEventShape.events.push({ seq: 2, type: 'request/context', data: { provider: 'cursor', model: 'claude-opus-5-5' } })
  assert.equal(resolveSessionProvider(realEventShape), 'cursor')
  assert.equal(isPassthroughAutoCompactSkipped(realEventShape), true)

  // Opt-out via config
  assert.equal(isPassthroughAutoCompactSkipped(realEventShape, { passthroughSkipAutoCompact: false }), false)
})

for (const provider of ['antigravity', 'cursor']) {
  test(`${provider}: skips auto compaction, hard watermark, turn-stopping auto result compaction, cold-wake, and directory/watermark hints`, async () => {
    const { ctx, session, dirEntry } = createHarness()
    appendProviderEvents(session, provider, 'passthrough-model', 6_000)
    seedHeavyTurns(session, 10)

    // Add a large tool result in open turn 11 to test turn-stopping auto result compaction
    session.append('turn/start', { turn: 11 })
    session.append('user/message', {
      id: 'u-11',
      role: 'user',
      source: { kind: 'human' },
      content: [{ type: 'text', text: 'check big tool output' }],
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 11, step: 1, callId: 'big-call-1', name: 'read_file', arguments: '{}' })
    session.append('tool/result', {
      turn: 11,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'big-call-1' },
        content: [{ type: 'text', text: 'LARGE_TOOL_OUTPUT '.repeat(1200) }],
      },
    }, { surfaceOp: 'append' })

    const beforeSurface = [...session.surface.nodes]
    const beforeGen = session.surface.replaceGeneration

    // 1. systemPrompt.context directory + watermark hint must be suppressed
    const dirText = dirEntry().text({ agent: { session } })
    assert.equal(dirText, '', `${provider} must not emit [Large context blocks] or [context-compact 水位提醒]`)

    // 2. agent/before-request (cold idle > 5 min + high tokens + open PMW) must NOT compact
    publishPrefixClass(session, session.seq, 'rewrite')
    await ctx.serial('agent/before-request', { agent: { session } }, () => {})
    assert.equal(compactionEvents(session).length, 0)
    assert.equal(session.surface.replaceGeneration, beforeGen)

    // 3. agent/pre-step (over 50% hardWatermarkRatio on 6k window) must NOT runHardCompaction
    await ctx.waterfall('agent/pre-step', { agent: { session }, turn: 11, step: 2 }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.equal(compactionEvents(session).length, 0)
    assert.equal(session.surface.replaceGeneration, beforeGen)

    // 4. agent/turn-stopping must NOT autoCompactClosingTurnResults on the large tool output
    await ctx.serial('agent/turn-stopping', { agent: { session }, turn: 11 })
    assert.equal(compactionEvents(session).length, 0)
    assert.equal(session.surface.replaceGeneration, beforeGen)

    // 5. cold-wake hook with no staged manual compactions must skip cleanly
    const coldWake = globalThis[Symbol.for('dsh.context-compact.hooks.v1')]?.flushBeforeColdWake
    const wakeRes = await coldWake(session, Date.now() + 30 * 60_000)
    assert.equal(wakeRes.flushed, false)
    assert.equal(wakeRes.reason, 'passthrough-provider')
    assert.equal(compactionEvents(session).length, 0)
    assert.deepEqual([...session.surface.nodes], beforeSurface)

    // 6. Manual compaction (planSpanCompaction + commitSpanCompaction) MUST still work
    const plan = planSpanCompaction(session, ctx.tokenMeter, { from: 'turn:1', to: 'turn:4', summary: 'manual checkpoint' }, 1)
    const committed = commitSpanCompaction(session, ctx.tokenMeter, plan)
    assert.ok(committed.compactionId)
    assert.ok(compactionEvents(session).length >= 1)
  })
}

test('mid-session switch via system-prompt/assemble immediately toggles directory hint and pre-step guard (vertex <-> antigravity)', async () => {
  const { ctx, session, dirEntry } = createHarness({ hardWatermarkRatio: 0.5 })
  appendProviderEvents(session, 'google-vertex', 'gemini-4', 6_000)
  seedHeavyTurns(session, 22)

  const agent = { id: session.id, session }
  const agentCtx = ctx.extend()
  let selectedProvider = 'antigravity'

  // Mirror DSH installModelSelection: sets variables.provider after next()
  agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    return {
      ...assembled,
      variables: { ...assembled.variables, provider: selectedProvider, model: 'switched-model' },
    }
  })

  // Turn right after switching google-vertex -> antigravity:
  // entry.text() initially saw old google-vertex and emitted hint, then waterfall strips it and records live antigravity.
  const initialDir = dirEntry().text({ agent })
  assert.match(initialDir, /context-compact 水位提醒/, 'baseline vertex session should produce watermark hint')

  const baseAssemblyToAgy = {
    sections: [],
    contexts: [{ name: 'context-compact:directory', text: initialDir }],
    variables: {},
  }
  const assembledAgy = await ctx.waterfall(
    scopeTarget(ctx, agent),
    'system-prompt/assemble',
    baseAssemblyToAgy,
    { agent },
    () => Promise.resolve(baseAssemblyToAgy),
  )
  assert.equal(assembledAgy.contexts.some((c) => c.name === 'context-compact:directory'), false, 'switching to antigravity must strip directory/watermark context on turn 1')
  assert.equal(resolveSessionProvider(session, { agent }), 'antigravity')

  // Immediately following agent/pre-step (before request/header is updated) must skip hard compaction
  const beforeGen = session.surface.replaceGeneration
  await ctx.waterfall('agent/pre-step', { agent, turn: 11, step: 1 }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  assert.equal(session.surface.replaceGeneration, beforeGen)
  assert.equal(compactionEvents(session).length, 0)

  // Persist antigravity header, then switch BACK to google-vertex
  appendProviderEvents(session, 'antigravity', 'gemini-4-neon', 6_000)
  assert.equal(dirEntry().text({ agent }), '', 'steady-state antigravity must emit empty directory context')

  selectedProvider = 'google-vertex'
  const baseAssemblyBackToVertex = {
    sections: [],
    contexts: [{ name: 'context-compact:directory', text: dirEntry().text({ agent }) }],
    variables: {},
  }
  const assembledVertex = await ctx.waterfall(
    scopeTarget(ctx, agent),
    'system-prompt/assemble',
    baseAssemblyBackToVertex,
    { agent },
    () => Promise.resolve(baseAssemblyBackToVertex),
  )
  const restoredDir = assembledVertex.contexts.find((c) => c.name === 'context-compact:directory')?.text ?? ''
  assert.match(restoredDir, /context-compact 水位提醒/, 'switching back to google-vertex must restore watermark hint on turn 1')
  assert.equal(resolveSessionProvider(session, { agent }), 'google-vertex')
})

test('passthroughSkipAutoCompact: false explicitly re-enables directory hint and auto compaction on antigravity', async () => {
  const { ctx, session, dirEntry } = createHarness({ passthroughSkipAutoCompact: false })
  appendProviderEvents(session, 'antigravity', 'gemini-4-neon', 6_000)
  seedHeavyTurns(session, 10)

  const dirText = dirEntry().text({ agent: { session } })
  assert.match(dirText, /context-compact 水位提醒/)

  await ctx.serial('agent/before-request', { agent: { session } }, () => {})
  assert.ok(compactionEvents(session).length >= 1, 'auto compaction should run when passthroughSkipAutoCompact is explicitly false')
})

function seedShortAgyTurns(session, count, { startTurn = 1, timestamps = null, baseTime = Date.now() - 20 * 60_000 } = {}) {
  for (let i = 0; i < count; i++) {
    const turn = startTurn + i
    const ts = Array.isArray(timestamps) && typeof timestamps[i] === 'number'
      ? timestamps[i]
      : (baseTime + i * 1000)
    session.append('request/header', {
      turn,
      time: ts,
      header: { config: { provider: 'antigravity', model: 'gemini-4-neon' } },
      reason: 'turn',
    }, { time: ts })
    session.append('turn/start', { turn, time: ts }, { time: ts })
    session.append('user/message', {
      id: `short-u-${turn}`,
      role: 'user',
      source: { kind: 'human' },
      content: [{ type: 'text', text: `short instruction turn ${turn}` }],
    }, { surfaceOp: 'append', time: ts + 100 })
    session.append('assistant/message', {
      turn,
      step: 1,
      time: ts + 500,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `done turn ${turn}` }],
      },
    }, { surfaceOp: 'append', time: ts + 500 })
    session.append('turn/end', { turn, time: ts + 600, reason: { kind: 'completed' } }, { time: ts + 600 })
  }
}

test('T-1a: agyAutoCompact restores warm-cache inputTokens=0, prevents double continueP discount on N_agy, propagates upstreamShadowedTokens with effectiveKeep=0, and enforces G1 freshness lock', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'compact-t1a-handoffs-'))
  try {
    const { ctx, session, dirEntry } = createHarness({ agyAutoCompact: true, autoEngine: true, autoCoalesce: true, handoffsDir })
    session.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })

    // 6 short turns (~400 DSH tokens total). Timestamps yield 3 warm gaps (<300s) and 3 cold gaps (>=300s) => continueP = 0.5 exact.
    const now = Date.now()
    const t0 = now - 35 * 60_000
    const turnTs = [
      t0 + 60_000,   // gap 1: 60s (warm)
      t0 + 460_000,  // gap 2: 400s (cold)
      t0 + 520_000,  // gap 3: 60s (warm)
      t0 + 920_000,  // gap 4: 400s (cold)
      t0 + 980_000,  // gap 5: 60s (warm)
      t0 + 1380_000, // gap 6: 400s (cold) -> 3 warm / 6 gaps = 0.5 exact
    ]
    const realDateNow = Date.now
    try {
      let fakeNow = t0
      Date.now = () => fakeNow
      session.append('request/header', {
        turn: 0,
        time: t0,
        header: { config: { provider: 'antigravity', model: 'gemini-4-neon' } },
        reason: 'init',
      }, { time: t0 })
      for (let i = 0; i < turnTs.length; i++) {
        fakeNow = turnTs[i]
        seedShortAgyTurns(session, 1, { startTurn: i + 1, timestamps: [turnTs[i]] })
      }
    } finally {
      Date.now = realDateNow
    }

    // Directory/watermark prompt injection remains suppressed on antigravity (WAF redline)
    assert.equal(isAgyAutoCompactEnabled(session, { agyAutoCompact: true }), true)
    assert.equal(dirEntry().text({ agent: { session } }), '')

    // Warm-cache multi-step turn at 185k (>= 180k autoCutTokens): inputTokens=0, cacheReadTokens=185000, steps=2, even with heuristicTokens=0!
    const warmUsage = { inputTokens: 0, cacheReadTokens: 185_000, outputTokens: 800, steps: 2 }
    assert.equal(extractUpstreamPromptTokens(warmUsage, true), 185_000)
    const calRet = noteUsageCalibration(session, warmUsage, 0)
    assert.equal(calRet, null, 'heuristicTokens=0 still returns null for ratio calibration')
    const ep = epochRecord(session)
    assert.equal(ep.upstreamUsage?.contextPromptTokens, 185_000, 'upstreamUsage must update before heuristicTokens<=0 guard')
    assert.equal(ep.upstreamStepsEwma, 2)
    assert.equal(ep.agyBaselineTokens, DEFAULT_AGY_BASELINE_TOKENS)

    // Unindexed < 360k holds without bare compaction; once origin:main covers 1..6, before-request triggers Rule W (effectiveKeep=0)
    await ctx.serial('agent/before-request', { agent: { session } }, () => {})
    assert.equal(autoCompactState(session).lastDecision.skipped, 'awaiting-main-index-180k')
    assert.equal(compactionEvents(session).length, 0)

    writeFileSync(path.join(handoffsDir, `main-spans-session-${session.id}.json`), JSON.stringify({
      version: 1,
      dshSessionId: session.id,
      commitNow: false,
      updatedAt: Date.now(),
      spans: [{ fromTurn: 1, toTurn: 6, turns: '1..6', summary: '主模型归档 T1..6', origin: 'main', updatedAt: Date.now() }],
    }, null, 2), 'utf8')

    const localBefore = ctx.tokenMeter.measure(session).totalTokens
    assert.ok(localBefore < 1000, `expected short DSH surface (<1000 tok), got ${localBefore}`)
    await ctx.serial('agent/before-request', { agent: { session } }, () => {})

    const dec = autoCompactState(session).lastDecision
    assert.equal(dec.compact, true)
    assert.equal(dec.rule, 'W')
    assert.equal(dec.N, 4, 'N_agy must be 4 (expectedWarmTurns=2 * stepsEwma=2 = 4)')
    assert.equal(dec.D, 185_000 - DEFAULT_AGY_BASELINE_TOKENS, 'D_eff must reflect effectiveKeep=0 full closed-turn drainage')
    assert.equal(autoFailures(session), 0, 'commitSpanCompaction must preserve upstreamShadowedTokens/allowZeroSavings and record 0 autoFailures')
    assert.ok(compactionEvents(session).length >= 1, 'compaction/end must be committed on short DSH turns via allowZeroSavings')

    // Gate G1: immediate next before-request without fresh upstream usage must skip cleanly
    const compactCountAfterFirst = compactionEvents(session).length
    await ctx.serial('agent/before-request', { agent: { session } }, () => {})
    assert.equal(autoCompactState(session).lastDecision.skipped, 'awaiting-fresh-upstream-usage')
    assert.equal(compactionEvents(session).length, compactCountAfterFirst)
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-1b: noteUsageCalibration updates agyBaselineTokens strictly on agyCompactedInPlace / agySessionRebuilt receipts (immune to DEFER poisoning)', () => {
  const { session } = createHarness({ agyAutoCompact: true })
  appendProviderEvents(session, 'antigravity', 'gemini-4-neon', 1_000_000)

  // Normal / DEFER turn with high contextPromptTokens must NEVER poison agyBaselineTokens
  noteUsageCalibration(session, { inputTokens: 0, cacheReadTokens: 95_000, steps: 3 }, 500)
  assert.equal(epochRecord(session).agyBaselineTokens, DEFAULT_AGY_BASELINE_TOKENS)

  // Physical in-place compaction receipt calibrates baseline with 0.6/0.4 EWMA
  noteUsageCalibration(session, { inputTokens: 20_000, cacheReadTokens: 0, agyCompactedInPlace: true }, 500)
  assert.equal(epochRecord(session).agyBaselineTokens, Math.round(0.6 * 20_000 + 0.4 * DEFAULT_AGY_BASELINE_TOKENS))

  // Physical session rebuild receipt resets baseline (clamped to [8000, 25000])
  noteUsageCalibration(session, { inputTokens: 12_500, cacheReadTokens: 0, agySessionRebuilt: true }, 500)
  assert.equal(epochRecord(session).agyBaselineTokens, 12_500)

  noteUsageCalibration(session, { inputTokens: 45_000, cacheReadTokens: 0, agySessionRebuilt: true }, 500)
  assert.equal(epochRecord(session).agyBaselineTokens, 25_000)
})

test('T-1c: forceCliff via agent/pre-step applies unified effectiveKeep=0 with 2 closed turns, and agent/request-error delegates overflow to passthrough.js', async () => {
  const { ctx, session } = createHarness({ agyAutoCompact: true, autoEngine: true, hardWatermarkRatio: 0.75 })
  session.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 150_000 })
  seedShortAgyTurns(session, 2, { startTurn: 1, baseTime: Date.now() - 10_000 })

  // Upstream occupancy 120k / 150k = 0.80 >= 0.75 hard watermark -> forceCliff Rule C with unified effectiveKeep = 0
  noteUsageCalibration(session, { inputTokens: 0, cacheReadTokens: 120_000, steps: 2 }, 200)

  await ctx.waterfall('agent/pre-step', { agent: { session }, turn: 3, step: 1 }, () => Promise.resolve({ kind: 'enter', messages: [] }))
  const dec = autoCompactState(session).lastDecision
  assert.equal(dec.compact, true)
  assert.equal(dec.rule, 'C')
  assert.equal(dec.D, 120_000 - DEFAULT_AGY_BASELINE_TOKENS, 'Stage 38 unified effectiveKeep=0 compacts all closed turns')
  assert.equal(autoFailures(session), 0)
  assert.equal(compactionEvents(session).length, 1)

  // agent/request-error on antigravity must delegate directly to next() (no ineffective runHardCompaction)
  let nextCalled = false
  const res = await ctx.waterfall(
    'agent/request-error',
    { agent: { session }, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, turn: 3, step: 2 },
    () => { nextCalled = true; return Promise.resolve({ kind: 'passthrough-delegated' }) },
  )
  assert.equal(nextCalled, true)
  assert.deepEqual(res, { kind: 'passthrough-delegated' })
  assert.equal(compactionEvents(session).length, 1)
})

test('T-1d: cold-restarted AGY session lazily recovers upstreamUsage from session.events and exposes collectSalience hook', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'compact-t1d-handoffs-'))
  try {
    const { ctx, session } = createHarness({ agyAutoCompact: true, autoEngine: true, handoffsDir })
    session.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    seedShortAgyTurns(session, 6, { startTurn: 1, baseTime: Date.now() - 20 * 60_000 })

    writeFileSync(path.join(handoffsDir, `main-spans-session-${session.id}.json`), JSON.stringify({
      version: 1,
      dshSessionId: session.id,
      commitNow: false,
      updatedAt: Date.now(),
      spans: [{ fromTurn: 1, toTurn: 6, turns: '1..6', summary: '冷启恢复索引 T1..6', origin: 'main', updatedAt: Date.now() }],
    }, null, 2), 'utf8')

    // Append a durable event carrying usage, then wipe in-memory epoch.upstreamUsage to simulate DSH cold restart
    session.append('assistant/chunk', {
      chunk: { type: 'usage', usage: { inputTokens: 0, cacheReadTokens: 185_000, outputTokens: 500, steps: 3 } },
    })
    const ep = epochRecord(session)
    ep.upstreamUsage = null

    await ctx.serial('agent/before-request', { agent: { session } }, () => {})

    assert.equal(ep.upstreamUsage?.contextPromptTokens, 185_000, 'upstreamUsage must be lazily recovered from session.events')
    assert.equal(autoCompactState(session).lastDecision.rule, 'W')
    assert.equal(autoFailures(session), 0)
    assert.ok(compactionEvents(session).length >= 1)

    // Verify decoupled collectSalience & decideAgyCompactTailNote hook registration
    const hooks = globalThis[Symbol.for('dsh.context-compact.hooks.v1')]
    assert.equal(typeof hooks?.collectSalience, 'function')
    assert.equal(typeof hooks?.decideAgyCompactTailNote, 'function')

    // Reviewer-B C-1 regression: lightweight session stub without .requestContext() method must not throw in agent/pre-step
    const bareSession = {
      header: { id: 'bare-v4-stub', config: { provider: 'antigravity', model: 'gemini-4-carbon' } },
      events: [],
      surface: { nodes: [], replaceGeneration: 0 },
    }
    const bareRes = await ctx.waterfall(
      'agent/pre-step',
      { agent: { session: bareSession }, turn: 1, step: 1 },
      () => Promise.resolve({ kind: 'continue-clean' }),
    )
    assert.deepEqual(bareRes, { kind: 'continue-clean' })
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-1e: real DSH agent/pre-step holds below 360k cliff (never firing Rule W) and triggers Rule C at >= 360k even below 75% hardWatermarkRatio', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'compact-t1e-handoffs-'))
  try {
    const { ctx, session } = createHarness({ agyAutoCompact: true, autoEngine: true, hardWatermarkRatio: 0.75, handoffsDir })
    session.append('request/context', { provider: 'antigravity', model: 'gemini-3.8-flash', contextWindow: 1_000_000 })
    seedShortAgyTurns(session, 5, { startTurn: 1, baseTime: Date.now() - 8_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${session.id}.json`), JSON.stringify({
      version: 1,
      dshSessionId: session.id,
      commitNow: false,
      updatedAt: Date.now(),
      spans: [{ fromTurn: 1, toTurn: 5, turns: '1..5', summary: '已归档 T1..5', origin: 'main', updatedAt: Date.now() }],
    }, null, 2), 'utf8')

    // At 190k (< 360k cliff), even when indexed, agent/pre-step (trigger: 'pre-step') must NOT trigger Rule W
    noteUsageCalibration(session, { inputTokens: 0, cacheReadTokens: 190_000, steps: 2 }, 400)
    session.append('turn/start', { turn: 6, time: Date.now() })

    await ctx.waterfall('agent/pre-step', { agent: { session }, turn: 6, step: 1 }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    assert.equal(autoCompactState(session).lastDecision.compact, false, 'agent/pre-step must never trigger Rule W below 360k')
    assert.equal(autoCompactState(session).lastDecision.skipped, 'pre-step-below-360k-cliff')
    assert.equal(compactionEvents(session).length, 0)

    // At 365k (>= 360k cliff, still 36.5% < 75% hardWatermarkRatio), agent/pre-step triggers Rule C cliff rescue
    noteUsageCalibration(session, { inputTokens: 0, cacheReadTokens: 365_000, steps: 2 }, 400)
    await ctx.waterfall('agent/pre-step', { agent: { session }, turn: 6, step: 2 }, () => Promise.resolve({ kind: 'enter', messages: [] }))
    const dec = autoCompactState(session).lastDecision
    assert.equal(dec.compact, true, 'agent/pre-step must trigger Rule C at >= 360k cliff')
    assert.equal(dec.rule, 'C')
    assert.equal(compactionEvents(session).length, 1, 'compaction/end must be committed during agent/pre-step Rule C')
  } finally {
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})
