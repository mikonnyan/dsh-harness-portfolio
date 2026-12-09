import { resolveDshRoot } from './resolve-dsh-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  apply,
  AGY_BG_COMPACT_SYM,
  COMPACT_HOOKS_SYM,
  inspectAgyUnindexedTurns,
  loadAgyMainSpans,
  takeoverNativeCompaction,
  sanitizeSensitiveSummaryText,
  sanitizeCloudSafetyFallbackText,
  extractSummaryText,
  parseBlockOrigin,
} from '../lib/index.js'
import { autoCompactState } from '../lib/auto-engine.js'

const TEST_COMPACT_CONFIG_DIR = mkdtempSync(path.join(os.tmpdir(), 'compact-s383-cfg-'))
test.after(() => rmSync(TEST_COMPACT_CONFIG_DIR, { recursive: true, force: true }))

const DSH_ROOT = resolveDshRoot()
if (!DSH_ROOT) {
  test('host integration (skipped: set DSH_ROOT to run)', { skip: 'DSH host runtime not installed' }, () => {})
  process.exit(0)
}
const TEST_CWD = path.join(os.homedir(), 'workspace')

const { Context } = await import(pathToFileURL(path.join(DSH_ROOT, 'cordis', 'lib', 'index.js')).href)
const { default: SessionStore } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-session', 'lib', 'index.js')).href)
const { TokenMeter } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-token-meter', 'lib', 'index.js')).href)
const { BasicCompactionEngine } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction-basic', 'lib', 'index.js')).href)
const { ManualCompactionError } = await import(pathToFileURL(path.join(DSH_ROOT, 'dsh-compaction', 'lib', 'index.js')).href)

function appendTurn(s, t, { tok = 190_000, time = t * 10_000, close = true, steerAfterMs = 0 } = {}) {
  s.append('turn/start', { turn: t, time })
  if (t === 1) {
    s.append('request/context', { provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
  }
  s.append(
    'user/message',
    {
      id: `u-${s.id}-${t}`,
      role: 'user',
      turn: t,
      time: time + 10,
      source: { kind: 'user' },
      content: [{ type: 'text', text: `User turn ${t} payload ${'x'.repeat(400)}` }],
    },
    { surfaceOp: 'append' },
  )
  s.append('assistant/chunk', {
    turn: t,
    step: 1,
    chunk: {
      type: 'usage',
      usage: { inputTokens: 2000, cacheReadTokens: tok - 2000, contextPromptTokens: tok, steps: 2 },
    },
  })
  s.append(
    'assistant/message',
    {
      turn: t,
      step: 1,
      time: time + 20,
      message: {
        id: `a-${s.id}-${t}`,
        role: 'assistant',
        content: [{ type: 'text', text: `Assistant turn ${t} reply ${'y'.repeat(400)}` }],
      },
    },
    { surfaceOp: 'append' },
  )
  if (steerAfterMs > 0) {
    s.append('agent/inbox/spliced', {
      target: 'next-step',
      turn: t,
      time: steerAfterMs,
      inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'mid-turn steer' }] }],
    })
  }
  if (close) s.append('turn/end', { turn: t, time: time + 50, reason: { kind: 'completed' } })
}

function makeHarness(handoffsDir, extraCfg = {}, hooksOut = {}) {
  const ctx = new Context()
  const warns = []
  ctx.provide('tools', { register() { return () => {} } })
  ctx.provide('systemPrompt', { section() { return () => {} }, context() { return () => {} } })
  ctx.logger = () => ({ info() {}, warn: (m) => warns.push(String(m)), error() {} })
  const sessions = new SessionStore(ctx)
  const origPrep = sessions.prepare.bind(sessions)
  sessions.prepare = (id, opts) => {
    const s = origPrep(id, opts)
    if (s.header?.id) sessions.enter(s)
    return s
  }
  sessions.flush = async (s) => {
    hooksOut.onFlush?.(s)
  }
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
  return { ctx, sessions, warns }
}

test('T-S383-C1: Rule C (360k), Rule M (commitNow), Rule W Fail-Closed on steerStripPending / strip failure + inspectAgyUnindexedTurns retryPending toggle', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c1-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const readonlyPaths = []
  const contextsToDispose = []

  try {
    const syncCalls = []
    const urgentArmCalls = []
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncCalls.push({ sid, opts })
        return true
      },
      armUrgentForegroundCompact: (sid, opts) => {
        urgentArmCalls.push({ sid, opts })
        return true
      },
      getManualCompactBlockReason: () => null,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
      scheduleBackgroundPreCompact: () => Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' }),
    }

    const { ctx, sessions, warns } = makeHarness(handoffsDir)
    contextsToDispose.push(ctx)
    const spanTs = 8_000_000
    const steerTs = spanTs + 500

    // 1) Rule C (360k): fresh steerStale + read-only ledger -> Fail-Closed (0 compaction/end, 0 bridge sync, 0 urgent arm)
    const sRuleC = sessions.prepare('s383-c1-rulec', { meta: { cwd: TEST_CWD } })
    sRuleC.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sRuleC, 1, { tok: 180_000, time: spanTs - 400 })
    appendTurn(sRuleC, 2, { tok: 370_000, time: spanTs - 100, steerAfterMs: steerTs })
    const ledgerC = path.join(handoffsDir, `main-spans-session-${sRuleC.id}.json`)
    const payloadC = JSON.stringify({
      version: 1, conversationId: `conv-${sRuleC.id}`, dshSessionId: sRuleC.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'POLLUTED_RULE_C', origin: 'main', updatedAt: spanTs }],
    }, null, 2)
    writeFileSync(ledgerC, payloadC, 'utf8')
    chmodSync(ledgerC, 0o444)
    readonlyPaths.push(ledgerC)

    await ctx.waterfall('agent/before-request', { agent: { session: sRuleC } }, async () => {})
    assert.equal(sRuleC.events.filter((e) => e.type === 'compaction/end').length, 0, 'Rule C must write 0 compaction/end when pre-commit strip fails')
    assert.equal(syncCalls.length, 0, 'Rule C Fail-Closed must NOT call canSyncCompactionOnNextTurn')
    assert.equal(urgentArmCalls.length, 0, 'Rule C Fail-Closed must NOT call armUrgentForegroundCompact')
    assert.equal(autoCompactState(sRuleC).lastDecision?.skipped, 'steer-strip-failed-fail-closed')
    assert.equal(autoCompactState(sRuleC).lastDecision?.handoffReady, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleC), true)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleC.id), true)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(`session-${sRuleC.id}`), true)
    assert.ok(warns.some((w) => w.includes('pre-commit steer strip failed (fail-closed)')))

    // Repeat Rule C while steerStripPending is already latched & still read-only -> steer-strip-pending-fail-closed
    await ctx.waterfall('agent/before-request', { agent: { session: sRuleC } }, async () => {})
    assert.equal(sRuleC.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(syncCalls.length, 0)
    assert.equal(urgentArmCalls.length, 0)
    assert.equal(autoCompactState(sRuleC).lastDecision?.skipped, 'steer-strip-pending-fail-closed')

    // 2) inspectAgyUnindexedTurns(..., { retryPending: false }) MUST NOT retry or clear latch even after disk recovers
    chmodSync(ledgerC, 0o666)
    const noRetryInfo = inspectAgyUnindexedTurns(sRuleC, undefined, loadAgyMainSpans(sRuleC, { handoffsDir }), undefined, { retryPending: false })
    assert.equal(noRetryInfo.steerStale, true, 'retryPending:false must keep steerStripPending untouched')
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleC), true)
    assert.equal(JSON.parse(readFileSync(ledgerC, 'utf8')).spans.length, 1, 'retryPending:false must not modify disk')

    // Default inspectAgyUnindexedTurns (retryPending: true) recovers, strips disk & clears latch
    const retryInfo = inspectAgyUnindexedTurns(sRuleC, undefined, loadAgyMainSpans(sRuleC, { handoffsDir }))
    assert.equal(retryInfo.steerStale, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleC), false)
    assert.equal(JSON.parse(readFileSync(ledgerC, 'utf8')).spans.length, 0)

    // 3) Rule M (commitNow: true): strip fails -> Fail-Closed, 0 compaction/end, 0 bridge calls, preserves commitNow:true
    const sRuleM = sessions.prepare('s383-c1-rulem', { meta: { cwd: TEST_CWD } })
    sRuleM.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sRuleM, 1, { tok: 120_000, time: spanTs - 400 })
    appendTurn(sRuleM, 2, { tok: 150_000, time: spanTs - 100, steerAfterMs: steerTs })
    const ledgerM = path.join(handoffsDir, `main-spans-session-${sRuleM.id}.json`)
    writeFileSync(ledgerM, JSON.stringify({
      version: 1, conversationId: `conv-${sRuleM.id}`, dshSessionId: sRuleM.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'POLLUTED_RULE_M', origin: 'main', updatedAt: spanTs }],
    }, null, 2), 'utf8')
    chmodSync(ledgerM, 0o444)
    readonlyPaths.push(ledgerM)

    await ctx.waterfall('agent/before-request', { agent: { session: sRuleM } }, async () => {})
    assert.equal(sRuleM.events.filter((e) => e.type === 'compaction/end').length, 0, 'Rule M must write 0 compaction/end on Fail-Closed')
    assert.equal(syncCalls.length, 0, 'Rule M Fail-Closed must NOT call canSyncCompactionOnNextTurn')
    assert.equal(urgentArmCalls.length, 0, 'Rule M Fail-Closed must NOT call armUrgentForegroundCompact')
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).commitNow, true, 'Rule M Fail-Closed must preserve commitNow')

    // Repair Rule M ledger -> next before-request strips, commits Rule M, arms urgent & disarms commitNow
    chmodSync(ledgerM, 0o666)
    await ctx.waterfall('agent/before-request', { agent: { session: sRuleM } }, async () => {})
    assert.equal(sRuleM.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).spans.length, 0)
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).commitNow, false)
    assert.equal(syncCalls.length, 1)
    assert.equal(syncCalls[0].opts.deferArmUrgent, true)
    assert.equal(urgentArmCalls.length, 1)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleM), false)

    // 4) Rule W (195k) while steerStripPending is active -> holds without writing or calling bridge
    const sRuleW = sessions.prepare('s383-c1-rulew', { meta: { cwd: TEST_CWD } })
    sRuleW.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sRuleW, 1, { tok: 120_000, time: spanTs - 400 })
    appendTurn(sRuleW, 2, { tok: 195_000, time: spanTs - 100, steerAfterMs: steerTs })
    const ledgerW = path.join(handoffsDir, `main-spans-session-${sRuleW.id}.json`)
    writeFileSync(ledgerW, JSON.stringify({
      version: 1, conversationId: `conv-${sRuleW.id}`, dshSessionId: sRuleW.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'POLLUTED_RULE_W', origin: 'main', updatedAt: spanTs }],
    }, null, 2), 'utf8')
    const syncBeforeW = syncCalls.length
    const urgentBeforeW = urgentArmCalls.length
    await ctx.waterfall('agent/before-request', { agent: { session: sRuleW } }, async () => {})
    assert.equal(sRuleW.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(autoCompactState(sRuleW).lastDecision?.skipped, 'ledger-stale-in-turn')
    assert.equal(syncCalls.length, syncBeforeW)
    assert.equal(urgentArmCalls.length, urgentBeforeW)
  } finally {
    for (const p of readonlyPaths) {
      try { chmodSync(p, 0o666) } catch {}
    }
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-C2: Literal /compact Fail-Closed + COMPACT_HOOKS_SYM property-level mount/cleanup preserving all 5 production hooks + sync armUrgentForegroundCompact before flush', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c2-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const prevHooksObj = globalThis[COMPACT_HOOKS_SYM]
  const readonlyPaths = []
  const contextsToDispose = []

  try {
    // Pre-seed COMPACT_HOOKS_SYM object with an external sentinel property to prove zero whole-object overwrite!
    const hostHooksObj = globalThis[COMPACT_HOOKS_SYM] ??= {}
    const externalSentinel = () => 'keep-me'
    hostHooksObj.__externalSentinel = externalSentinel

    const orderTrace = []
    const syncCalls = []
    const urgentArmCalls = []
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncCalls.push({ sid, opts })
        return true
      },
      armUrgentForegroundCompact: (sid, opts) => {
        orderTrace.push('armUrgent')
        urgentArmCalls.push({ sid, opts })
        return true
      },
      getManualCompactBlockReason: () => null,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
    }

    const { ctx, sessions } = makeHarness(handoffsDir, {}, {
      onFlush: () => orderTrace.push('flush'),
    })
    contextsToDispose.push(ctx)

    // 1) Verify COMPACT_HOOKS_SYM kept exact object identity, ALL 5 existing hooks intact, and hasSteerStripPending appended
    assert.equal(globalThis[COMPACT_HOOKS_SYM], hostHooksObj, 'must NEVER overwrite COMPACT_HOOKS_SYM object')
    assert.equal(hostHooksObj.__externalSentinel, externalSentinel)
    assert.equal(typeof hostHooksObj.flushBeforeColdWake, 'function')
    assert.equal(typeof hostHooksObj.collectSalience, 'function')
    assert.equal(hostHooksObj.sanitizeSensitiveSummaryText, sanitizeSensitiveSummaryText)
    assert.equal(hostHooksObj.sanitizeCloudSafetyFallbackText, sanitizeCloudSafetyFallbackText)
    assert.equal(typeof hostHooksObj.decideAgyCompactTailNote, 'function')
    const mountedHasPending = hostHooksObj.hasSteerStripPending
    assert.equal(typeof mountedHasPending, 'function')
    assert.equal(mountedHasPending(null), false)
    assert.equal(mountedHasPending('non-existent-sid'), false)

    // 2) Literal "/compact" with steerStale + read-only ledger -> Fail-Closed (0 compaction/end, 0 canSync, 0 armUrgent, hasSteerStripPending === true)
    const spanTs = 9_000_000
    const steerTs = spanTs + 500
    const sSlash = sessions.prepare('s383-c2-slash', { meta: { cwd: TEST_CWD } })
    sSlash.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sSlash, 1, { tok: 90_000, time: spanTs - 500 })
    appendTurn(sSlash, 2, { tok: 120_000, time: spanTs - 200, steerAfterMs: steerTs })
    sSlash.append('turn/start', { turn: 3, time: steerTs + 100 })
    sSlash.append('user/message', {
      id: 'u-s383-c2-3',
      role: 'user',
      turn: 3,
      source: { kind: 'user' },
      content: [{ type: 'text', text: '/compact' }],
    }, { surfaceOp: 'append' })

    const slashLedger = path.join(handoffsDir, `main-spans-session-${sSlash.id}.json`)
    writeFileSync(slashLedger, JSON.stringify({
      version: 1, conversationId: `conv-${sSlash.id}`, dshSessionId: sSlash.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'POLLUTED_SLASH', origin: 'main', updatedAt: spanTs }],
    }, null, 2), 'utf8')
    chmodSync(slashLedger, 0o444)
    readonlyPaths.push(slashLedger)

    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    assert.equal(sSlash.events.filter((e) => e.type === 'compaction/end').length, 0, 'literal /compact Fail-Closed must write 0 compaction/end')
    assert.equal(syncCalls.length, 0, 'literal /compact Fail-Closed must NOT call canSyncCompactionOnNextTurn')
    assert.equal(urgentArmCalls.length, 0, 'literal /compact Fail-Closed must NOT arm urgent')
    assert.equal(mountedHasPending(sSlash), true, 'hasSteerStripPending(session) must be true for downstream passthrough.js')
    assert.equal(mountedHasPending(sSlash.id), true, 'hasSteerStripPending(sid) must resolve session by string ID')
    assert.equal(mountedHasPending(`session-${sSlash.id}`), true, 'hasSteerStripPending("session-"+sid) must resolve')

    // Second literal /compact while still read-only -> still Fail-Closed
    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    assert.equal(sSlash.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(syncCalls.length, 0)
    assert.equal(urgentArmCalls.length, 0)

    // 3) Repair ledger -> literal /compact strips cleanly, passes deferArmUrgent:true, commits compaction/end,
    //    and synchronously calls armUrgentForegroundCompact STRICTLY BEFORE await ctx.sessions.flush(session)!
    chmodSync(slashLedger, 0o666)
    orderTrace.length = 0
    const origAppend = sSlash.append.bind(sSlash)
    sSlash.append = (type, data, opts) => {
      const ev = origAppend(type, data, opts)
      if (type === 'compaction/end') orderTrace.push('compaction/end')
      return ev
    }
    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    sSlash.append = origAppend

    assert.equal(sSlash.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(syncCalls.length, 1)
    assert.deepEqual(syncCalls[0].opts, { urgent: true, respectRelay: false, deferArmUrgent: true })
    assert.equal(urgentArmCalls.length, 1)
    assert.equal(urgentArmCalls[0].opts.session, sSlash)
    assert.equal(mountedHasPending(sSlash), false, 'latch cleared after successful recovery')
    const idxCompEnd = orderTrace.indexOf('compaction/end')
    const idxArm = orderTrace.indexOf('armUrgent')
    const idxFlushAfterComp = orderTrace.indexOf('flush', idxCompEnd)
    assert.ok(idxCompEnd >= 0 && idxArm > idxCompEnd, `armUrgent must run after compaction/end, got ${JSON.stringify(orderTrace)}`)
    assert.ok(idxFlushAfterComp > idxArm, `armUrgent must run synchronously BEFORE post-commit flush, got ${JSON.stringify(orderTrace)}`)

    // 4) Literal "/compact" with uncompactedClosed.length === 0 and clean ledger -> still arms urgent foreground compact
    const urgentBeforeEmpty = urgentArmCalls.length
    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    assert.equal(urgentArmCalls.length, urgentBeforeEmpty + 1, 'clean empty-uncompactedClosed literal /compact must arm urgent')

    // 5) Dispose plugin via Cordis scope -> property-level delete removes only its own hooks, preserving COMPACT_HOOKS_SYM object & sentinel
    //    Also verify identity guard: a second plugin instance's hook is NOT deleted when an older instance disposes.
    const { ctx: ctx2 } = makeHarness(handoffsDir)
    contextsToDispose.push(ctx2)
    const mountedHasPending2 = hostHooksObj.hasSteerStripPending
    assert.notEqual(mountedHasPending2, mountedHasPending, 'second instance mounts its own bound handler')
    await ctx.fiber.dispose()
    assert.equal(hostHooksObj.hasSteerStripPending, mountedHasPending2, 'old instance dispose must NOT delete newer instance hasSteerStripPending')
    assert.equal(mountedHasPending(sSlash), false, 'disposed instance ref returns false after pluginDisposed')
    await ctx2.fiber.dispose()
    assert.equal(globalThis[COMPACT_HOOKS_SYM], hostHooksObj, 'dispose must NOT delete COMPACT_HOOKS_SYM object itself')
    assert.equal(hostHooksObj.__externalSentinel, externalSentinel, 'dispose must preserve unrelated hooks properties')
    assert.equal('hasSteerStripPending' in hostHooksObj, false, 'dispose must delete hasSteerStripPending by property')
    assert.equal('flushBeforeColdWake' in hostHooksObj, false, 'dispose must clean up its own hooks by property')
    assert.equal('decideAgyCompactTailNote' in hostHooksObj, false, 'dispose must clean up decideAgyCompactTailNote by property')
    delete hostHooksObj.__externalSentinel
  } finally {
    for (const p of readonlyPaths) {
      try { chmodSync(p, 0o666) } catch {}
    }
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    if (prevHooksObj === undefined) delete globalThis[COMPACT_HOOKS_SYM]
    else globalThis[COMPACT_HOOKS_SYM] = prevHooksObj
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-C3: Manual runManualLosslessCompact Fail-Closed throws ManualCompactionError("commit") & recovers cleanly on retry', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c3-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const readonlyPaths = []
  const contextsToDispose = []

  try {
    const hostCtx = new Context()
    contextsToDispose.push(hostCtx)
    hostCtx.provide('llm', {})
    const sessions = new SessionStore(hostCtx)
    const origPrep = sessions.prepare.bind(sessions)
    sessions.prepare = (id, opts) => {
      const s = origPrep(id, opts)
      if (s.header?.id) sessions.enter(s)
      return s
    }
    sessions.flush = async () => {}
    const tokenMeter = new TokenMeter(hostCtx)
    hostCtx.sessions = sessions
    hostCtx.tokenMeter = tokenMeter

    const native = new BasicCompactionEngine(hostCtx, { auto: true })
    const disposeTakeover = takeoverNativeCompaction({ compaction: native }, true, {
      ctx: hostCtx,
      sessions,
      tokenMeter,
      config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, handoffsDir, autoDigestMode: 'sealed' },
      logger: { info() {}, warn() {} },
    })
    // Allow async HostManualCompactionError constructor probe microtask to settle
    await new Promise((r) => setTimeout(r, 10))

    let manualBridgeCalls = 0
    let pendingAgySync = false
    globalThis[AGY_BG_COMPACT_SYM] = {
      getManualCompactBlockReason: () => null,
      hasPendingDeferredCompaction: () => pendingAgySync,
      getConversationId: (sid) => `conv-${sid}`,
      runManualSlashPreCompact: async () => {
        manualBridgeCalls += 1
        return { status: 'COMPACTED' }
      },
    }

    const makeAgent = (session) => ({
      session,
      async runMaintenance(fn) {
        return await fn(new AbortController().signal)
      },
    })

    const spanTs = 10_000_000
    const steerTs = spanTs + 500
    const sManual = sessions.prepare('s383-c3-manual', { meta: { cwd: TEST_CWD } })
    sManual.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sManual, 1, { tok: 100_000, time: spanTs - 500 })
    appendTurn(sManual, 2, { tok: 140_000, time: spanTs - 200, steerAfterMs: steerTs })
    const manualLedger = path.join(handoffsDir, `main-spans-session-${sManual.id}.json`)
    writeFileSync(manualLedger, JSON.stringify({
      version: 1, conversationId: `conv-${sManual.id}`, dshSessionId: sManual.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'GHOST_MANUAL_POLLUTED', origin: 'main', updatedAt: spanTs }],
    }, null, 2), 'utf8')
    chmodSync(manualLedger, 0o444)
    readonlyPaths.push(manualLedger)

    // 1) Initial manual /compact with steerStale strip failing -> throws ManualCompactionError('commit', ...)
    await assert.rejects(
      () => native.compactNow(makeAgent(sManual), new AbortController().signal, 91),
      (err) => (
        err instanceof ManualCompactionError
        && err.code === 'commit'
        && /steer frontier strip failed|fail-closed/i.test(err.message)
      ),
    )
    assert.equal(sManual.events.filter((e) => e.type === 'compaction/end').length, 0, 'Fail-Closed manual /compact must write 0 compaction/end')
    assert.equal(manualBridgeCalls, 0, 'Fail-Closed manual /compact must NOT call runManualSlashPreCompact')
    assert.equal(JSON.parse(readFileSync(manualLedger, 'utf8')).commitNow, true, 'commitNow preserved on Fail-Closed')

    // 2) Second manual /compact while steerStripPending is still latched -> still rejects with 'commit'
    await assert.rejects(
      () => native.compactNow(makeAgent(sManual), new AbortController().signal, 92),
      (err) => err instanceof ManualCompactionError && err.code === 'commit',
    )
    assert.equal(manualBridgeCalls, 0)

    // 3) Repair ledger -> retry succeeds: strips polluted frontier, emits origin:pending (not ghost main), disarms commitNow, calls runManualSlashPreCompact
    chmodSync(manualLedger, 0o666)
    const okRes = await native.compactNow(makeAgent(sManual), new AbortController().signal, 93)
    assert.ok(okRes && okRes.shadowedSeqs.length > 0)
    assert.equal(sManual.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(manualBridgeCalls, 1)
    const cpEv = sManual.events.find((e) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.data?.source?.plugin === 'compact'))
    assert.ok(cpEv)
    assert.equal(parseBlockOrigin(extractSummaryText(cpEv)), 'pending', 'stripped frontier must commit origin:pending, never ghost main')
    assert.equal(extractSummaryText(cpEv).includes('GHOST_MANUAL_POLLUTED'), false)
    const afterLedger = JSON.parse(readFileSync(manualLedger, 'utf8'))
    assert.equal(afterLedger.spans.length, 0)
    assert.equal(afterLedger.commitNow, false)

    // 4) True pending-only upstream sync (uncompactedClosed.length === 0 && hasPendingAgySync === true) with steerStale strip failure -> also Fail-Closed!
    pendingAgySync = true
    const sPendingOnly = sessions.prepare('s383-c3-pending-only', { meta: { cwd: TEST_CWD } })
    sPendingOnly.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    // Compact Turn 1 as origin:pending (no ledger file yet), so uncompactedClosed becomes empty while confirmedCompactedMaxTurn stays 0
    appendTurn(sPendingOnly, 1, { tok: 110_000, time: spanTs - 500 })
    const okFirst = await native.compactNow(makeAgent(sPendingOnly), new AbortController().signal, 94)
    assert.ok(okFirst)
    assert.equal(manualBridgeCalls, 2)
    // Post-compaction steer event arrives while uncompactedClosed is still 0 & hasPendingAgySync is true
    sPendingOnly.append('agent/inbox/spliced', {
      target: 'next-step',
      turn: 1,
      time: steerTs,
      inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'post-compact steer on pending turn 1' }] }],
    })
    assert.equal(inspectAgyUnindexedTurns(sPendingOnly, undefined, loadAgyMainSpans(sPendingOnly, { handoffsDir })).uncompactedClosed.length, 0)
    // Now plant a read-only polluted ledger for Turn 1 (uncompactedClosed is still 0, hasPendingAgySync is true!)
    const pOnlyLedger = path.join(handoffsDir, `main-spans-session-${sPendingOnly.id}.json`)
    writeFileSync(pOnlyLedger, JSON.stringify({
      version: 1, conversationId: `conv-${sPendingOnly.id}`, dshSessionId: sPendingOnly.id, commitNow: false, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 1, turns: '1', summary: 'POLLUTED_PENDING_ONLY_T1', origin: 'main', updatedAt: spanTs }],
    }, null, 2), 'utf8')
    chmodSync(pOnlyLedger, 0o444)
    readonlyPaths.push(pOnlyLedger)
    await assert.rejects(
      () => native.compactNow(makeAgent(sPendingOnly), new AbortController().signal, 95),
      (err) => err instanceof ManualCompactionError && err.code === 'commit',
    )
    assert.equal(manualBridgeCalls, 2, 'pending-only manual /compact MUST NOT call runManualSlashPreCompact when Fail-Closed rejects')

    disposeTakeover()
  } finally {
    for (const p of readonlyPaths) {
      try { chmodSync(p, 0o666) } catch {}
    }
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-A-COOP: armUrgentForegroundCompact foreground-only sync ordering (no bg / no span-too-small) + L8372 ignores agy-bg-compact-done', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-acoop-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []

  try {
    const drainListeners = new Set()
    const syncCalls = []
    const urgentArmCalls = []
    const bgScheduleCalls = []
    const orderTrace = []

    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncCalls.push({ sid, opts })
        return true
      },
      armUrgentForegroundCompact: (sid, opts) => {
        orderTrace.push(`armUrgent:${sid}`)
        urgentArmCalls.push({ sid, opts })
        return true
      },
      getManualCompactBlockReason: () => null,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: (fn) => {
        drainListeners.add(fn)
        return () => drainListeners.delete(fn)
      },
      scheduleBackgroundPreCompact: (p) => {
        bgScheduleCalls.push(p)
        return Promise.resolve({ status: 'COMPACTED_IN_BACKGROUND' })
      },
    }

    const { ctx, sessions } = makeHarness(handoffsDir, { agyDrainDebounceMs: 20 }, {
      onFlush: (s) => orderTrace.push(`flush:${s.id}`),
    })
    contextsToDispose.push(ctx)
    const nowTs = Date.now()

    // 1) Foreground Rule W (before-request): deferArmUrgent:true + sync armUrgentForegroundCompact BEFORE flush
    const sFg = sessions.prepare('s383-acoop-fg', { meta: { cwd: TEST_CWD } })
    sFg.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sFg.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sFg.id, commitNow: false, updatedAt: nowTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Clean fg 1..2', origin: 'main', updatedAt: nowTs }],
    }), 'utf8')
    appendTurn(sFg, 1, { tok: 120_000, time: nowTs - 1000 })
    appendTurn(sFg, 2, { tok: 190_000, time: nowTs - 500 })
    // Open Turn 3 so turn/end bg timer does not fire; test pure before-request foreground path
    sFg.append('turn/start', { turn: 3, time: nowTs - 100 })
    const origFgAppend = sFg.append.bind(sFg)
    sFg.append = (type, data, opts) => {
      const ev = origFgAppend(type, data, opts)
      if (type === 'compaction/end') orderTrace.push(`compEnd:${sFg.id}`)
      return ev
    }
    orderTrace.length = 0
    await ctx.waterfall('agent/before-request', { agent: { session: sFg } }, async () => {})
    sFg.append = origFgAppend

    assert.equal(sFg.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.deepEqual(syncCalls.at(-1)?.opts, { urgent: true, respectRelay: true, deferArmUrgent: true })
    assert.equal(urgentArmCalls.filter((c) => c.sid === sFg.id).length, 1)
    const fgCompIdx = orderTrace.indexOf(`compEnd:${sFg.id}`)
    const fgArmIdx = orderTrace.indexOf(`armUrgent:${sFg.id}`)
    const fgFlushAfterComp = orderTrace.indexOf(`flush:${sFg.id}`, fgCompIdx)
    assert.ok(fgCompIdx >= 0 && fgArmIdx > fgCompIdx, `armUrgent must follow compaction/end: ${JSON.stringify(orderTrace)}`)
    assert.ok(fgFlushAfterComp > fgArmIdx, `armUrgent must precede flush: ${JSON.stringify(orderTrace)}`)

    // 2) span-too-small on foreground -> MUST NOT arm urgent foreground compact
    const sSmall = sessions.prepare('s383-acoop-small', { meta: { cwd: TEST_CWD } })
    sSmall.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sSmall, 1, { tok: 370_000, time: nowTs - 500 })
    sSmall.append('turn/start', { turn: 2, time: nowTs - 100 })
    const origSmallAppend = sSmall.append.bind(sSmall)
    sSmall.append = (type, data, opts) => {
      if (type === 'compaction/start') throw new Error('not smaller than shadowed range')
      return origSmallAppend(type, data, opts)
    }
    await ctx.waterfall('agent/before-request', { agent: { session: sSmall } }, async () => {})
    sSmall.append = origSmallAppend
    assert.equal(autoCompactState(sSmall).lastDecision?.skipped, 'span-too-small')
    assert.equal(urgentArmCalls.filter((c) => c.sid === sSmall.id).length, 0, 'span-too-small must NEVER arm urgent')

    // 3) Background turn-end trigger (isBgTrigger === true) -> commits & schedules bg compact, NEVER calls armUrgentForegroundCompact!
    const sBg = sessions.prepare('s383-acoop-bg', { meta: { cwd: TEST_CWD } })
    sBg.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sBg.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sBg.id, commitNow: false, updatedAt: nowTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Clean bg 1..2', origin: 'main', updatedAt: nowTs }],
    }), 'utf8')
    appendTurn(sBg, 1, { tok: 120_000, time: nowTs - 1000 })
    appendTurn(sBg, 2, { tok: 190_000, time: nowTs - 500 })
    await new Promise((r) => setTimeout(r, 35))
    assert.equal(sBg.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(bgScheduleCalls.filter((c) => c.sessionId === sBg.id).length, 1)
    assert.equal(urgentArmCalls.filter((c) => c.sid === sBg.id).length, 0, 'bg trigger must NEVER call armUrgentForegroundCompact')

    // 4) subscribeBackgroundWorkDrained MUST ignore reason === 'agy-bg-compact-done' (0 timer, 0 bgSchedule)
    const sDrain = sessions.prepare('s383-acoop-drain', { meta: { cwd: TEST_CWD } })
    sDrain.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    writeFileSync(path.join(handoffsDir, `main-spans-session-${sDrain.id}.json`), JSON.stringify({
      version: 1, dshSessionId: sDrain.id, commitNow: false, updatedAt: nowTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'Drain test 1..2', origin: 'main', updatedAt: nowTs }],
    }), 'utf8')
    // Seed turns while canRunBackgroundPreCompact temporarily returns false so turn-end doesn't cut immediately
    globalThis[AGY_BG_COMPACT_SYM].canRunBackgroundPreCompact = () => false
    appendTurn(sDrain, 1, { tok: 120_000, time: nowTs - 1000 })
    appendTurn(sDrain, 2, { tok: 190_000, time: nowTs - 500 })
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(sDrain.events.filter((e) => e.type === 'compaction/end').length, 0)

    // Now allow bg compact and broadcast 'agy-bg-compact-done' -> MUST be ignored!
    globalThis[AGY_BG_COMPACT_SYM].canRunBackgroundPreCompact = () => true
    for (const fn of [...drainListeners]) fn(sDrain.id, 'agy-bg-compact-done')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(sDrain.events.filter((e) => e.type === 'compaction/end').length, 0, 'agy-bg-compact-done must be ignored by drain subscriber')
    assert.equal(bgScheduleCalls.filter((c) => c.sessionId === sDrain.id).length, 0)

    // Broadcast real 'relay-drained' -> MUST trigger background pre-compact normally (and still 0 armUrgentForegroundCompact)
    for (const fn of [...drainListeners]) fn(sDrain.id, 'relay-drained')
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(sDrain.events.filter((e) => e.type === 'compaction/end').length, 1, 'relay-drained must still trigger background pre-compact')
    assert.equal(bgScheduleCalls.filter((c) => c.sessionId === sDrain.id).length, 1)
    assert.equal(urgentArmCalls.filter((c) => c.sid === sDrain.id).length, 0, 'relay-drained bg trigger must NEVER arm urgent')
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-C4 (Reviewer-C R2 P1): stripPollutedFrontierSync returns ok:true but post-strip reload still steerStale -> Rule C/M/W, literal /compact & runManualLosslessCompact all Fail-Closed and re-latch steerStripPending', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c4-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const readonlyPaths = []
  const contextsToDispose = []

  try {
    const syncCalls = []
    const urgentArmCalls = []
    let manualBridgeCalls = 0
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncCalls.push({ sid, opts })
        return true
      },
      armUrgentForegroundCompact: (sid, opts) => {
        urgentArmCalls.push({ sid, opts })
        return true
      },
      getManualCompactBlockReason: () => null,
      hasPendingDeferredCompaction: () => false,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
      runManualSlashPreCompact: async () => {
        manualBridgeCalls += 1
        return { status: 'COMPACTED' }
      },
    }

    const { ctx, sessions, warns } = makeHarness(handoffsDir)
    contextsToDispose.push(ctx)
    ctx.provide('llm', {})
    const native = new BasicCompactionEngine(ctx, { auto: true })
    const disposeTakeover = takeoverNativeCompaction({ compaction: native }, true, {
      ctx,
      sessions,
      tokenMeter: ctx.tokenMeter,
      config: { compactConfigDir: TEST_COMPACT_CONFIG_DIR, handoffsDir, autoDigestMode: 'sealed' },
      logger: { info() {}, warn: (m) => warns.push(String(m)) },
    })
    await new Promise((r) => setTimeout(r, 10))

    const spanTs = 11_000_000
    const steerTs1 = spanTs + 300
    const steerTs2 = spanTs + 600
    // Helper: create two consecutive steer-polluted spans [1..1] and [2..2].
    // stripPollutedFrontierSync strips frontier [2..2] and returns { ok: true },
    // then _reloadSync() promotes [1..1] to frontier -> refreshedInfo.steerStale === true!
    const writeStackedPollutedLedger = (s, { commitNow = true } = {}) => {
      const p = path.join(handoffsDir, `main-spans-session-${s.id}.json`)
      writeFileSync(p, JSON.stringify({
        version: 1,
        conversationId: `conv-${s.id}`,
        dshSessionId: s.id,
        commitNow,
        updatedAt: spanTs,
        spans: [
          { fromTurn: 1, toTurn: 1, turns: '1', summary: 'POLLUTED_INNER_T1', origin: 'main', updatedAt: spanTs },
          { fromTurn: 2, toTurn: 2, turns: '2', summary: 'POLLUTED_FRONTIER_T2', origin: 'main', updatedAt: spanTs },
        ],
      }, null, 2), 'utf8')
      return p
    }

    // 1) Rule C (360k): strip(2..2) succeeds { ok: true }, reload reveals 1..1 still steerStale -> Fail-Closed + re-latches steerStripPending
    const sRuleC = sessions.prepare('s383-c4-rulec', { meta: { cwd: TEST_CWD } })
    sRuleC.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sRuleC, 1, { tok: 180_000, time: spanTs - 500, steerAfterMs: steerTs1 })
    appendTurn(sRuleC, 2, { tok: 370_000, time: spanTs - 200, steerAfterMs: steerTs2 })
    const ledgerC = writeStackedPollutedLedger(sRuleC, { commitNow: false })

    await ctx.waterfall('agent/before-request', { agent: { session: sRuleC } }, async () => {})
    assert.equal(sRuleC.events.filter((e) => e.type === 'compaction/end').length, 0, 'Rule C post-reload steerStale MUST write 0 compaction/end')
    assert.equal(syncCalls.length, 0)
    assert.equal(urgentArmCalls.length, 0)
    assert.equal(autoCompactState(sRuleC).lastDecision?.skipped, 'steer-strip-failed-fail-closed')
    assert.equal(autoCompactState(sRuleC).lastDecision?.stripFailed, true)
    assert.equal(autoCompactState(sRuleC).lastDecision?.handoffReady, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleC), true, 'must re-latch steerStripPending for remaining polluted 1..1')
    assert.equal(JSON.parse(readFileSync(ledgerC, 'utf8')).spans.length, 1, 'confirms frontier 2..2 really stripped ok:true while 1..1 remained')
    assert.ok(warns.some((w) => w.includes('post-strip reload still steerStale (fail-closed)')))

    // 2) Rule M (commitNow: true): strip(2..2) ok:true, reload reveals 1..1 steerStale -> Fail-Closed, preserves commitNow:true, then retry recovers cleanly
    const sRuleM = sessions.prepare('s383-c4-rulem', { meta: { cwd: TEST_CWD } })
    sRuleM.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sRuleM, 1, { tok: 120_000, time: spanTs - 500, steerAfterMs: steerTs1 })
    appendTurn(sRuleM, 2, { tok: 150_000, time: spanTs - 200, steerAfterMs: steerTs2 })
    const ledgerM = writeStackedPollutedLedger(sRuleM, { commitNow: true })

    await ctx.waterfall('agent/before-request', { agent: { session: sRuleM } }, async () => {})
    assert.equal(sRuleM.events.filter((e) => e.type === 'compaction/end').length, 0, 'Rule M post-reload steerStale MUST write 0 compaction/end')
    assert.equal(syncCalls.length, 0)
    assert.equal(urgentArmCalls.length, 0)
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).commitNow, true, 'Rule M Fail-Closed MUST NOT disarm commitNow')
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).spans.length, 1)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleM), true)

    // 3) Rule W (195k) on a session holding re-latched steerStripPending (with remaining 1..1 locked read-only) -> holds Fail-Closed
    chmodSync(ledgerC, 0o444)
    readonlyPaths.push(ledgerC)
    appendTurn(sRuleC, 3, { tok: 195_000, time: steerTs2 + 200 })
    await ctx.waterfall('agent/before-request', { agent: { session: sRuleC } }, async () => {})
    assert.equal(sRuleC.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(autoCompactState(sRuleC).lastDecision?.skipped, 'ledger-stale-in-turn')
    assert.equal(syncCalls.length, 0)
    assert.equal(urgentArmCalls.length, 0)

    // Next Rule M attempt automatically strips the re-latched 1..1, commits clean origin:pending & disarms commitNow!
    await ctx.waterfall('agent/before-request', { agent: { session: sRuleM } }, async () => {})
    assert.equal(sRuleM.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).spans.length, 0)
    assert.equal(JSON.parse(readFileSync(ledgerM, 'utf8')).commitNow, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sRuleM), false)
    const cpM = sRuleM.events.find((e) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.data?.source?.plugin === 'compact'))
    assert.ok(cpM)
    assert.equal(parseBlockOrigin(extractSummaryText(cpM)), 'pending')
    assert.equal(extractSummaryText(cpM).includes('POLLUTED_INNER_T1'), false)

    // 4) Literal /compact (before-request): strip(2..2) ok:true, reload reveals 1..1 steerStale -> Fail-Closed, 0 compaction/end, 0 bridge calls, re-latches hasSteerStripPending
    const syncBeforeSlash = syncCalls.length
    const urgentBeforeSlash = urgentArmCalls.length
    const sSlash = sessions.prepare('s383-c4-slash', { meta: { cwd: TEST_CWD } })
    sSlash.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sSlash, 1, { tok: 90_000, time: spanTs - 500, steerAfterMs: steerTs1 })
    appendTurn(sSlash, 2, { tok: 120_000, time: spanTs - 200, steerAfterMs: steerTs2 })
    sSlash.append('turn/start', { turn: 3, time: steerTs2 + 100 })
    sSlash.append('user/message', {
      id: 'u-s383-c4-slash-3',
      role: 'user',
      turn: 3,
      source: { kind: 'user' },
      content: [{ type: 'text', text: '/compact' }],
    }, { surfaceOp: 'append' })
    const ledgerSlash = writeStackedPollutedLedger(sSlash, { commitNow: true })

    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    assert.equal(sSlash.events.filter((e) => e.type === 'compaction/end').length, 0, 'literal /compact post-reload steerStale MUST write 0 compaction/end')
    assert.equal(syncCalls.length, syncBeforeSlash)
    assert.equal(urgentArmCalls.length, urgentBeforeSlash)
    assert.equal(JSON.parse(readFileSync(ledgerSlash, 'utf8')).commitNow, true)
    assert.equal(JSON.parse(readFileSync(ledgerSlash, 'utf8')).spans.length, 1)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sSlash), true)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sSlash.id), true)

    // 5) Manual runManualLosslessCompact: strip(2..2) ok:true, reload reveals 1..1 steerStale -> throws ManualCompactionError('commit'), 0 compaction/end, 0 bridge call, preserves commitNow:true, then retry succeeds!
    const makeAgent = (session) => ({
      session,
      async runMaintenance(fn) {
        return await fn(new AbortController().signal)
      },
    })
    const sManual = sessions.prepare('s383-c4-manual', { meta: { cwd: TEST_CWD } })
    sManual.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sManual, 1, { tok: 100_000, time: spanTs - 500, steerAfterMs: steerTs1 })
    appendTurn(sManual, 2, { tok: 140_000, time: spanTs - 200, steerAfterMs: steerTs2 })
    const ledgerManual = writeStackedPollutedLedger(sManual, { commitNow: true })

    await assert.rejects(
      () => native.compactNow(makeAgent(sManual), new AbortController().signal, 101),
      (err) => (
        err instanceof ManualCompactionError
        && err.code === 'commit'
        && /steer frontier strip failed|fail-closed/i.test(err.message)
      ),
    )
    assert.equal(sManual.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(manualBridgeCalls, 0)
    assert.equal(JSON.parse(readFileSync(ledgerManual, 'utf8')).commitNow, true)
    assert.equal(JSON.parse(readFileSync(ledgerManual, 'utf8')).spans.length, 1)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sManual), true)

    // Retry manual /compact -> strips re-latched 1..1 cleanly, commits origin:pending, disarms commitNow & calls bridge
    const retryRes = await native.compactNow(makeAgent(sManual), new AbortController().signal, 102)
    assert.ok(retryRes && retryRes.shadowedSeqs.length > 0)
    assert.equal(sManual.events.filter((e) => e.type === 'compaction/end').length, 1)
    assert.equal(manualBridgeCalls, 1)
    assert.equal(JSON.parse(readFileSync(ledgerManual, 'utf8')).spans.length, 0)
    assert.equal(JSON.parse(readFileSync(ledgerManual, 'utf8')).commitNow, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sManual), false)

    disposeTakeover()
  } finally {
    for (const p of readonlyPaths) {
      try { chmodSync(p, 0o666) } catch {}
    }
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-C5 (Reviewer-C R2 P2): direct inspectAgyUnindexedTurns(..., { retryPending: false }) NEVER invokes retryPendingSteerStrip when steerStripPending is active', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c5-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const readonlyPaths = []
  const contextsToDispose = []

  try {
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: () => true,
      getManualCompactBlockReason: () => null,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
    }

    const { ctx, sessions } = makeHarness(handoffsDir)
    contextsToDispose.push(ctx)
    const spanTs = 12_000_000
    const steerTs = spanTs + 500

    const sess = sessions.prepare('s383-c5-noretry', { meta: { cwd: TEST_CWD } })
    sess.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sess, 1, { tok: 120_000, time: spanTs - 400 })
    appendTurn(sess, 2, { tok: 370_000, time: spanTs - 100, steerAfterMs: steerTs })
    const ledgerPath = path.join(handoffsDir, `main-spans-session-${sess.id}.json`)
    const initialJson = JSON.stringify({
      version: 1, conversationId: `conv-${sess.id}`, dshSessionId: sess.id, commitNow: true, updatedAt: spanTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'PENDING_NO_RETRY', origin: 'main', updatedAt: spanTs }],
    }, null, 2)
    writeFileSync(ledgerPath, initialJson, 'utf8')
    chmodSync(ledgerPath, 0o444)
    readonlyPaths.push(ledgerPath)

    // Trigger Fail-Closed once to latch steerStripPending
    await ctx.waterfall('agent/before-request', { agent: { session: sess } }, async () => {})
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sess), true)

    // Repair disk permissions so any accidental retry WOULD immediately strip disk & clear state
    chmodSync(ledgerPath, 0o666)
    const rawBundle = loadAgyMainSpans(sess, { handoffsDir })
    let stripInvokeCount = 0
    const spyBundle = {
      ...rawBundle,
      stripPollutedFrontierSync: (...args) => {
        stripInvokeCount += 1
        return rawBundle.stripPollutedFrontierSync(...args)
      },
    }

    // Call inspectAgyUnindexedTurns 3 times with { retryPending: false } -> strictly 0 strip invocations & 0 state/disk mutation!
    for (let i = 0; i < 3; i++) {
      const infoNoRetry = inspectAgyUnindexedTurns(sess, undefined, spyBundle, undefined, { retryPending: false })
      assert.equal(infoNoRetry.steerStale, true)
      assert.equal(infoNoRetry.ledgerStale, true)
    }
    assert.equal(stripInvokeCount, 0, 'retryPending:false MUST NOT invoke stripPollutedFrontierSync / retryPendingSteerStrip')
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sess), true, 'steerStripPending latch MUST remain untouched')
    assert.equal(readFileSync(ledgerPath, 'utf8'), initialJson, 'disk ledger MUST remain byte-identical')

    // Calling with default opts (retryPending: true) invokes retryPendingSteerStrip exactly once and clears latch
    const infoWithRetry = inspectAgyUnindexedTurns(sess, undefined, spyBundle)
    assert.equal(stripInvokeCount, 1, 'default retryPending:true invokes stripPollutedFrontierSync once')
    assert.equal(infoWithRetry.steerStale, false)
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sess), false)
    assert.equal(JSON.parse(readFileSync(ledgerPath, 'utf8')).spans.length, 0)
  } finally {
    for (const p of readonlyPaths) {
      try { chmodSync(p, 0o666) } catch {}
    }
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})

test('T-S383-C6 (Reviewer-B R2 P1-2): autoEngine:"shadow" uses in-memory stripped view (zero disk write, zero steerStripPending deadlock, clean stripped spans on manual & literal /compact)', async () => {
  const handoffsDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-s383-c6-'))
  const prevBridge = globalThis[AGY_BG_COMPACT_SYM]
  const contextsToDispose = []

  try {
    const syncCalls = []
    const urgentArmCalls = []
    let manualBridgeCalls = 0
    globalThis[AGY_BG_COMPACT_SYM] = {
      hasEligibleLiveSession: () => true,
      canRunBackgroundPreCompact: () => true,
      canSyncCompactionOnNextTurn: (sid, opts) => {
        syncCalls.push({ sid, opts })
        return true
      },
      armUrgentForegroundCompact: (sid, opts) => {
        urgentArmCalls.push({ sid, opts })
        return true
      },
      getManualCompactBlockReason: () => null,
      hasPendingDeferredCompaction: () => false,
      getConversationId: (sid) => `conv-${sid}`,
      subscribeBackgroundWorkDrained: () => () => {},
      runManualSlashPreCompact: async () => {
        manualBridgeCalls += 1
        return { status: 'COMPACTED' }
      },
    }

    const { ctx, sessions, warns } = makeHarness(handoffsDir, { autoEngine: 'shadow' })
    contextsToDispose.push(ctx)
    ctx.provide('llm', {})
    const native = new BasicCompactionEngine(ctx, { auto: true })
    const disposeTakeover = takeoverNativeCompaction({ compaction: native }, true, {
      ctx,
      sessions,
      tokenMeter: ctx.tokenMeter,
      config: {
        compactConfigDir: TEST_COMPACT_CONFIG_DIR,
        handoffsDir,
        autoEngine: 'shadow',
        autoDigestMode: 'sealed',
      },
      logger: { info() {}, warn: (m) => warns.push(String(m)) },
    })
    await new Promise((r) => setTimeout(r, 10))

    const spanTs = 13_000_000
    const steerTs = spanTs + 500
    const isCpEv = (e) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.data?.source?.plugin === 'compact')
    const makeAgent = (session) => ({
      session,
      async runMaintenance(fn) {
        return await fn(new AbortController().signal)
      },
    })

    // 1) Manual runManualLosslessCompact in autoEngine:'shadow' with clean Turn 1 span + steer-polluted Turn 2 frontier span:
    //    MUST NOT fail closed, MUST NOT write disk, MUST NOT latch steerStripPending, and MUST strip Turn 2 in-memory!
    const sManual = sessions.prepare('s383-c6-shadow-manual', { meta: { cwd: TEST_CWD } })
    sManual.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sManual, 1, { tok: 100_000, time: spanTs - 500 })
    appendTurn(sManual, 2, { tok: 140_000, time: spanTs - 200, steerAfterMs: steerTs })
    const manualLedgerPath = path.join(handoffsDir, `main-spans-session-${sManual.id}.json`)
    const manualLedgerRaw = JSON.stringify({
      version: 1,
      conversationId: `conv-${sManual.id}`,
      dshSessionId: sManual.id,
      commitNow: true,
      updatedAt: spanTs,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', summary: 'CLEAN_SHADOW_PREFIX_T1', origin: 'main', updatedAt: spanTs },
        { fromTurn: 2, toTurn: 2, turns: '2', summary: 'GHOST_SHADOW_MANUAL_T2', origin: 'main', updatedAt: spanTs },
      ],
    }, null, 2)
    writeFileSync(manualLedgerPath, manualLedgerRaw, 'utf8')

    const manualRes = await native.compactNow(makeAgent(sManual), new AbortController().signal, 111)
    assert.ok(manualRes && manualRes.shadowedSeqs.length > 0, 'shadow manual /compact must succeed without false Fail-Closed')
    assert.equal(manualBridgeCalls, 1)
    assert.equal(readFileSync(manualLedgerPath, 'utf8'), manualLedgerRaw, 'shadow mode MUST NOT rewrite disk ledger')
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sManual), false, 'shadow mode MUST NOT latch steerStripPending')
    const manualCps = sManual.events.filter(isCpEv).map((e) => extractSummaryText(e))
    assert.ok(manualCps.some((txt) => txt.includes('CLEAN_SHADOW_PREFIX_T1') && parseBlockOrigin(txt) === 'main'), 'clean Turn 1 span preserved as origin:main')
    assert.equal(manualCps.some((txt) => txt.includes('GHOST_SHADOW_MANUAL_T2')), false, 'polluted Turn 2 frontier must be stripped in-memory')
    assert.ok(manualCps.some((txt) => parseBlockOrigin(txt) === 'pending'), 'polluted Turn 2 emitted as origin:pending')

    // 2) Literal /compact (agent/before-request) in autoEngine:'shadow' with clean Turn 1 + steer-polluted Turn 2:
    //    MUST NOT fail closed, MUST NOT write disk, MUST NOT latch steerStripPending, strips Turn 2 in-memory & arms urgent!
    const sSlash = sessions.prepare('s383-c6-shadow-slash', { meta: { cwd: TEST_CWD } })
    sSlash.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sSlash, 1, { tok: 90_000, time: spanTs - 500 })
    appendTurn(sSlash, 2, { tok: 120_000, time: spanTs - 200, steerAfterMs: steerTs })
    sSlash.append('turn/start', { turn: 3, time: steerTs + 100 })
    sSlash.append('user/message', {
      id: 'u-s383-c6-slash-3',
      role: 'user',
      turn: 3,
      source: { kind: 'user' },
      content: [{ type: 'text', text: '/compact' }],
    }, { surfaceOp: 'append' })
    const slashLedgerPath = path.join(handoffsDir, `main-spans-session-${sSlash.id}.json`)
    const slashLedgerRaw = JSON.stringify({
      version: 1,
      conversationId: `conv-${sSlash.id}`,
      dshSessionId: sSlash.id,
      commitNow: true,
      updatedAt: spanTs,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', summary: 'CLEAN_SHADOW_SLASH_T1', origin: 'main', updatedAt: spanTs },
        { fromTurn: 2, toTurn: 2, turns: '2', summary: 'GHOST_SHADOW_SLASH_T2', origin: 'main', updatedAt: spanTs },
      ],
    }, null, 2)
    writeFileSync(slashLedgerPath, slashLedgerRaw, 'utf8')

    await ctx.waterfall('agent/before-request', { agent: { session: sSlash } }, async () => {})
    assert.ok(sSlash.events.filter((e) => e.type === 'compaction/end').length >= 1, 'shadow literal /compact must commit without false Fail-Closed')
    assert.equal(readFileSync(slashLedgerPath, 'utf8'), slashLedgerRaw, 'shadow literal /compact MUST NOT rewrite disk ledger')
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sSlash), false, 'shadow literal /compact MUST NOT latch steerStripPending')
    assert.equal(urgentArmCalls.filter((c) => c.sid === sSlash.id).length, 1, 'shadow literal /compact must arm urgent foreground compact')
    const slashCps = sSlash.events.filter(isCpEv).map((e) => extractSummaryText(e))
    assert.ok(slashCps.some((txt) => txt.includes('CLEAN_SHADOW_SLASH_T1') && parseBlockOrigin(txt) === 'main'))
    assert.equal(slashCps.some((txt) => txt.includes('GHOST_SHADOW_SLASH_T2')), false, 'polluted Turn 2 frontier must be stripped in-memory')
    assert.ok(slashCps.some((txt) => parseBlockOrigin(txt) === 'pending'))

    // 3) Shadow stacked double-polluted spans [1..1] + [2..2]: in-memory view still detects Turn 1 steerStale ->
    //    fails closed ONLY for this turn WITHOUT latching steerStripPending (zero permanent deadlock in shadow mode)!
    const sStacked = sessions.prepare('s383-c6-shadow-stacked', { meta: { cwd: TEST_CWD } })
    sStacked.requestContext = () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 })
    appendTurn(sStacked, 1, { tok: 100_000, time: spanTs - 500, steerAfterMs: spanTs + 300 })
    appendTurn(sStacked, 2, { tok: 140_000, time: spanTs - 200, steerAfterMs: spanTs + 600 })
    const stackedLedgerPath = path.join(handoffsDir, `main-spans-session-${sStacked.id}.json`)
    const stackedRaw = JSON.stringify({
      version: 1,
      conversationId: `conv-${sStacked.id}`,
      dshSessionId: sStacked.id,
      commitNow: true,
      updatedAt: spanTs,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', summary: 'STACKED_POLLUTED_T1', origin: 'main', updatedAt: spanTs },
        { fromTurn: 2, toTurn: 2, turns: '2', summary: 'STACKED_POLLUTED_T2', origin: 'main', updatedAt: spanTs },
      ],
    }, null, 2)
    writeFileSync(stackedLedgerPath, stackedRaw, 'utf8')

    await assert.rejects(
      () => native.compactNow(makeAgent(sStacked), new AbortController().signal, 112),
      (err) => err instanceof ManualCompactionError && err.code === 'commit',
    )
    assert.equal(sStacked.events.filter((e) => e.type === 'compaction/end').length, 0)
    assert.equal(readFileSync(stackedLedgerPath, 'utf8'), stackedRaw, 'shadow stacked Fail-Closed MUST NOT rewrite disk')
    assert.equal(globalThis[COMPACT_HOOKS_SYM]?.hasSteerStripPending?.(sStacked), false, 'shadow stacked Fail-Closed MUST NOT latch steerStripPending (prevents permanent deadlock)')

    // Once ledger is refreshed externally with newer updatedAt, shadow mode succeeds immediately (proving zero permanent deadlock!)
    const freshTs = spanTs + 2000
    writeFileSync(stackedLedgerPath, JSON.stringify({
      version: 1,
      conversationId: `conv-${sStacked.id}`,
      dshSessionId: sStacked.id,
      commitNow: false,
      updatedAt: freshTs,
      spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', summary: 'REINDEXED_CLEAN_1_2', origin: 'main', updatedAt: freshTs }],
    }, null, 2), 'utf8')
    const recoveredRes = await native.compactNow(makeAgent(sStacked), new AbortController().signal, 113)
    assert.ok(recoveredRes && recoveredRes.shadowedSeqs.length > 0, 'shadow session recovers without deadlock after fresh ledger')

    disposeTakeover()
  } finally {
    if (prevBridge === undefined) delete globalThis[AGY_BG_COMPACT_SYM]
    else globalThis[AGY_BG_COMPACT_SYM] = prevBridge
    for (const c of contextsToDispose) {
      try { await c.fiber?.dispose?.() } catch {}
      try { await c.stop?.() } catch {}
      try { c.emit?.('dispose') } catch {}
    }
    rmSync(handoffsDir, { recursive: true, force: true })
  }
})
