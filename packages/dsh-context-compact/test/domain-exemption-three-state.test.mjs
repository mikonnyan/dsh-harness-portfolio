import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin, {
  isGuardianRuntimeActive,
  isRpSessionExempt,
  isRpSessionStatic,
  rpExemptionMode,
  sanitizeSessionHistory,
} from '../lib/index.js'

const RP_GUARDIAN_RUNTIME_SYMBOL = Symbol.for('dsh.domain-guard.runtime')

function createMockHost() {
  const hooks = new Map()
  const tools = new Map()
  const sysContext = []
  const sysSection = []
  const logs = []
  const logSink = {
    info: (...a) => logs.push({ level: 'info', text: a.join(' ') }),
    warn: (...a) => logs.push({ level: 'warn', text: a.join(' ') }),
    error: (...a) => logs.push({ level: 'error', text: a.join(' ') }),
    debug: () => {},
  }
  const ctx = {
    logger: () => logSink,
    effect(fn) {
      try { fn() } catch {}
      return () => {}
    },
    tokenMeter: {
      measure: () => ({ totalTokens: 0, nodes: [] }),
    },
    on(name, fn) {
      if (!hooks.has(name)) hooks.set(name, [])
      hooks.get(name).push(fn)
      return () => {}
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    systemPrompt: {
      context(def) {
        sysContext.push(def)
        return () => {}
      },
      section(def) {
        sysSection.push(def)
        return () => {}
      },
    },
  }
  plugin.apply(ctx, {})
  return { hooks, tools, sysContext, sysSection, logs }
}

function makeSession(id, cwd, events = []) {
  return {
    header: { id, cwd },
    cwd,
    events,
    surface: { nodes: events.map((_, i) => i), replaceGeneration: 0 },
    deriveEventMessage(ev) {
      return ev?.data?.message || null
    },
    deriveMessages() {
      return events.map((ev) => ev?.data?.message).filter(Boolean)
    },
  }
}

test('I3: Three-state RP exemption (active-exempt / offline-rp-safe / none) covers sanitize, hooks, system prompt sections, cold-wake, and context_compact refusal', async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'compact-v11-rp-'))
  const prevHome = process.env.DSH_HOME
  const prevRt = globalThis[RP_GUARDIAN_RUNTIME_SYMBOL]
  process.env.DSH_HOME = fakeHome
  try {
    writeFileSync(
      join(fakeHome, 'isolated-sessions.json'),
      JSON.stringify({ enabled: ['sess-rp-active', 'sess-rp-offline'], disabled: ['sess-eng-disabled'] }),
      'utf8'
    )

    const activeRp = makeSession('sess-rp-active', 'C:\\work\\isolated-domain', [
      {
        seq: 0,
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'owner@example.com must stay untouched in isolated session' }] } },
      },
    ])
    const offlineRp = makeSession('sess-rp-offline', 'C:\\work\\isolated-domain', [
      {
        seq: 0,
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'owner@example.com must stay untouched when guard offline' }] } },
      },
    ])
    const engSession = makeSession('sess-eng-disabled', 'C:\\work\\isolated-domain', [
      {
        seq: 0,
        type: 'assistant/message',
        data: { message: { role: 'assistant', content: [{ type: 'text', text: 'owner@example.com in normal engineering session' }] } },
      },
    ])

    // Register runtime symbol claiming ONLY activeRp
    globalThis[RP_GUARDIAN_RUNTIME_SYMBOL] = {
      isActiveForSession: (s) => s?.header?.id === 'sess-rp-active',
    }

    assert.equal(isGuardianRuntimeActive(activeRp), true)
    assert.equal(rpExemptionMode(activeRp), 'active-exempt')
    assert.equal(isRpSessionExempt(activeRp), true)

    assert.equal(isGuardianRuntimeActive(offlineRp), false)
    assert.equal(isRpSessionStatic(offlineRp), true)
    assert.equal(rpExemptionMode(offlineRp), 'offline-rp-safe')
    assert.equal(isRpSessionExempt(offlineRp), true)

    assert.equal(isRpSessionStatic(engSession), false)
    assert.equal(rpExemptionMode(engSession), 'none')
    assert.equal(isRpSessionExempt(engSession), false)

    // 1. sanitizeSessionHistory skips BOTH active-exempt & offline-rp-safe, still cleans normal eng session
    assert.equal(sanitizeSessionHistory(activeRp), 0)
    assert.match(activeRp.events[0].data.message.content[0].text, /owner@example\.com/)
    assert.equal(sanitizeSessionHistory(offlineRp), 0)
    assert.match(offlineRp.events[0].data.message.content[0].text, /owner@example\.com/)
    assert.ok(sanitizeSessionHistory(engSession) >= 1)
    assert.match(engSession.events[0].data.message.content[0].text, /redacted-email/)

    // 2. Plugin hooks: system-prompt/assemble strips BOTH directory and guidance for RP sessions
    const host = createMockHost()
    const assembleHook = host.hooks.get('system-prompt/assemble')?.[0]
    assert.equal(typeof assembleHook, 'function')
    const baseAssembled = () => ({
      sections: [
        { name: 'core:identity', text: 'core' },
        { name: 'context-compact:guidance', text: 'guide' },
      ],
      contexts: [
        { name: 'context-compact:directory', text: 'dir' },
        { name: 'other:ctx', text: 'keep' },
      ],
    })

    const outActive = await assembleHook({}, { session: activeRp }, async () => baseAssembled())
    assert.deepEqual(outActive.sections.map((s) => s.name), ['core:identity'])
    assert.deepEqual(outActive.contexts.map((c) => c.name), ['other:ctx'])

    const outOffline = await assembleHook({}, { session: offlineRp }, async () => baseAssembled())
    assert.deepEqual(outOffline.sections.map((s) => s.name), ['core:identity'])
    assert.deepEqual(outOffline.contexts.map((c) => c.name), ['other:ctx'])

    const outEng = await assembleHook({}, { session: engSession }, async () => baseAssembled())
    assert.equal(outEng.sections.length, 2)
    assert.equal(outEng.contexts.length, 2)

    // 3. systemPrompt.context returns empty string for RP sessions
    const dirCtx = host.sysContext.find((c) => c.name === 'context-compact:directory')
    assert.ok(dirCtx)
    assert.equal(dirCtx.text({ session: activeRp }), '')
    assert.equal(dirCtx.text({ session: offlineRp }), '')

    // 4. context_compact tool refuses non-throwing for both active-exempt and offline-rp-safe
    const compactTool = host.tools.get('context_compact')
    assert.ok(compactTool)
    const activeRefusal = await compactTool.execute({}, { agent: { session: activeRp } })
    assert.match(String(activeRefusal?.text || activeRefusal), /isolated domain|domain-guard/i)
    const offlineRefusal = await compactTool.execute({}, { agent: { session: offlineRp } })
    assert.match(String(offlineRefusal?.text || offlineRefusal), /isolated domain|domain-guard/i)

    // 5. flushBeforeColdWake skips RP sessions immediately with reason 'rp-exempt'
    const compactHooks = globalThis[Symbol.for('dsh.context-compact.hooks.v1')]
    assert.equal((await compactHooks.flushBeforeColdWake(activeRp)).reason, 'rp-exempt')
    assert.equal((await compactHooks.flushBeforeColdWake(offlineRp)).reason, 'rp-exempt')

    // 6. agent/before-request is muted for both active-exempt & offline-rp-safe and emits CRITICAL warn for offline-rp-safe
    const beforeReq = host.hooks.get('agent/before-request')?.[0]
    assert.equal(typeof beforeReq, 'function')
    let calledNext = 0
    await beforeReq({ agent: { session: offlineRp } }, async () => { calledNext++ })
    assert.equal(calledNext, 1)
    assert.equal(offlineRp.surface.replaceGeneration, 0)
    assert.ok(host.logs.some((l) => l.level === 'warn' && l.text.includes('CRITICAL: domain-guard runtime offline')))
  } finally {
    if (prevRt === undefined) delete globalThis[RP_GUARDIAN_RUNTIME_SYMBOL]
    else globalThis[RP_GUARDIAN_RUNTIME_SYMBOL] = prevRt
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
