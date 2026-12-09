import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawn, spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'hook-pre-invocation.mjs')
const BUILDER_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'handoff-builder.mjs')
const MCP_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs')
const DSH_COMPACT_ROOT = path.resolve(PLUGIN_ROOT, '..', 'dsh-context-compact')
const LOCAL_KB_COMMON = path.join(PLUGIN_ROOT, 'scripts', 'runtime-common.mjs')
const DSH_ANTIGRAVITY_PASSTHROUGH = (process.env.DSH_ANTIGRAVITY_ROOT || '').trim()
  ? path.join(path.resolve(process.env.DSH_ANTIGRAVITY_ROOT), 'lib', 'passthrough.js')
  : ''
async function loadOptionalPassthrough() {
  if (!DSH_ANTIGRAVITY_PASSTHROUGH || !fs.existsSync(DSH_ANTIGRAVITY_PASSTHROUGH)) return null
  return import(pathToFileURL(DSH_ANTIGRAVITY_PASSTHROUGH).href)
}

const hookMod = await import(pathToFileURL(HOOK_SCRIPT).href)
const builderMod = await import(pathToFileURL(BUILDER_SCRIPT).href)
const kbCommon = await import(pathToFileURL(LOCAL_KB_COMMON).href)
const core = await kbCommon.loadCore()

// Isolate unit tests from ambient relay-dispatch child worker environment (`LOCAL_DISPATCH_DISABLED=1`)
delete process.env.LOCAL_DISPATCH_DISABLED

// Snapshot production ~/.dsh before tests to prove 0 pollution
const PROD_DSH_DIR = path.join(os.homedir(), '.dsh')
function snapshotProdDshState() {
  const targets = [
    path.join(PROD_DSH_DIR, 'memory', 'index.sqlite'),
    path.join(PROD_DSH_DIR, 'memory', 'index-render.json'),
    path.join(PROD_DSH_DIR, 'memory', 'forget.jsonl'),
    path.join(PROD_DSH_DIR, 'isolated-sessions.json'),
  ]
  const out = {}
  for (const t of targets) {
    try {
      const st = fs.statSync(t)
      out[t] = `${st.size}:${Math.trunc(st.mtimeMs)}`
    } catch {
      out[t] = 'missing'
    }
  }
  const snapDir = path.join(PROD_DSH_DIR, 'memory', 'index-snapshots')
  try {
    out[snapDir] = fs.readdirSync(snapDir).sort().join(',')
  } catch {
    out[snapDir] = 'missing'
  }
  const handoffDir = path.join(PROD_DSH_DIR, 'antigravity-sessions', 'handoffs')
  try {
    out[handoffDir] = fs.readdirSync(handoffDir).sort().join(',')
  } catch {
    out[handoffDir] = 'missing'
  }
  return out
}
const prodBefore = snapshotProdDshState()

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'context-compact-plugin-test-'))
test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  const prodAfter = snapshotProdDshState()
  assert.deepEqual(prodAfter, prodBefore, 'Tests MUST NOT touch production ~/.dsh!')
})

// --- Test Helpers ---

function runPreInvocation(payload, { storeHome, pluginData }) {
  const t0 = performance.now()
  const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      LOCAL_KB_HOME: storeHome,
      DSH_HOME: storeHome,
      DSH_CONTEXT_COMPACT_ROOT: DSH_COMPACT_ROOT,
      PLUGIN_DATA: pluginData,
    },
    timeout: 15000,
  })
  const elapsedMs = performance.now() - t0
  assert.equal(res.status, 0, `PreInvocation hook failed: stderr=${res.stderr}`)
  const stdout = (res.stdout || '').trim()
  return {
    stdout,
    json: stdout ? JSON.parse(stdout) : null,
    stderr: res.stderr || '',
    elapsedMs,
  }
}

function writeConvBinding(storeHome, convId, dshSessionId, cwd) {
  const dir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, `conv-${convId}.json`)
  fs.writeFileSync(
    filePath,
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId, cwd, updatedAt: Date.now() }),
    'utf8',
  )
  return filePath
}

function writeStagedHandoff(storeHome, convId, handoff) {
  const dir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, `handoff-${convId}.json`)
  fs.writeFileSync(filePath, JSON.stringify(handoff, null, 2), 'utf8')
  return filePath
}

function writeSessionArtifact(storeHome, projectSlug, sessionId, events, { compress = true, appendTruncatedTail = false } = {}) {
  const dir = path.join(storeHome, 'sessions', projectSlug, sessionId)
  fs.mkdirSync(dir, { recursive: true })
  const jsonl = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n'
  const rawContent = appendTruncatedTail
    ? `${jsonl}{"seq":9999,"type":"user/message","surfaceOp":"append","data":{"truncated":`
    : jsonl
  if (compress) {
    const filePath = path.join(dir, 'session.jsonl.zstd')
    const compressed = zlib.zstdCompressSync(Buffer.from(rawContent, 'utf8'))
    fs.writeFileSync(filePath, compressed)
    return filePath
  }
  const filePath = path.join(dir, 'session.jsonl')
  fs.writeFileSync(filePath, rawContent, 'utf8')
  return filePath
}

function buildMultiStageSessionEvents(sessionId, cwd, { parentSessionId = '', stageCount = 3 } = {}) {
  const baseTime = Date.parse('2026-11-20T02:00:00.000Z')
  const events = []
  let seq = 0

  const header = { id: sessionId, cwd, ...(parentSessionId ? { parentSessionId } : {}) }
  events.push({
    seq: seq++,
    type: 'session/created',
    time: baseTime,
    header,
    data: { header },
  })

  const filler = '架构核查明细与关键路径审计结论：'.repeat(30)
  for (let s = 1; s <= stageCount; s++) {
    const uSeq = seq++
    const aSeq = seq++
    const realFilePath = `C:\\work\\workspace\\dsh-antigravity\\lib\\stage-${s}-impl.js`
    events.push({
      seq: uSeq,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + s * 60000,
      data: {
        turn: s,
        content: [{ type: 'text', text: `请核对阶段 ${s} 的关键文件 ${realFilePath} 与 arch 设计细节。` }],
      },
    })
    events.push({
      seq: aSeq,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + s * 60000 + 5000,
      data: {
        turn: s,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `阶段 ${s} 已完成核查：${realFilePath}（anchor_stage_${s}）\n${filler}` }],
        },
      },
    })
    const cpSeq = seq++
    events.push({
      seq: cpSeq,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: uSeq, end: aSeq },
      sourceEventSeqs: [uSeq, aSeq],
      time: baseTime + s * 60000 + 10000,
      data: {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{
          type: 'text',
          text: `[Compact turns:${s} topics:arch,stage${s}] 阶段 ${s} 摘要：修改了 ${realFilePath} 并确认 anchor_stage_${s} [recall: @span:S${uSeq}-${aSeq} turns:${s}]`,
        }],
      },
    })
  }
  return events
}

function createLocalKbStore(storeHome, workspacePath) {
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.indexDir, { recursive: true })
  fs.mkdirSync(paths.notesGlobalDir, { recursive: true })
  fs.mkdirSync(paths.notesProjectsDir, { recursive: true })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })

  const dbFile = 'memory.1.db'
  const dbPath = path.join(paths.indexDir, dbFile)
  const db = core.createEpochDb(dbPath, 1)
  core.writeFileAtomicSync(
    paths.currentPointerPath,
    JSON.stringify({ epoch: 1, dbFile, switchedAt: new Date().toISOString() }) + '\n',
  )
  const pk = kbCommon.deriveWorkspaceProjectKeySync(core, workspacePath)
  const now = 5000
  db.prepare(`
    INSERT INTO sessions_manifest(
      session_id, tier, path, shadow_paths, cwd, project_key, created_at,
      parent_session, seed_length, is_subagent, domain, file_rev,
      anchor_offset, indexed_seq, status, updated_at
    ) VALUES (?, 'active', ?, '[]', ?, ?, ?, NULL, 0, 0, 'general', '1:1', 0, 1, 'ready', ?)
  `).run('sess-kb-seed-1', `${workspacePath}/sess-kb-seed-1.jsonl.zstd`, workspacePath, pk, now, now)
  return { paths, db, pk }
}

class CompactMcpTestClient {
  constructor(storeHome, { supportsRoots = true, roots = [] } = {}) {
    this.storeHome = storeHome
    this.supportsRoots = supportsRoots
    this.roots = roots
    this.nextId = 1
    this.pending = new Map()
    this.stderrChunks = []
    this.exitPromise = null
    this.child = spawn(process.execPath, [MCP_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LOCAL_KB_HOME: storeHome,
        DSH_HOME: storeHome,
        DSH_CONTEXT_COMPACT_ROOT: DSH_COMPACT_ROOT,
      },
    })
    this.exitPromise = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => resolve({ code, signal }))
    })
    this.child.stderr.on('data', (chunk) => this.stderrChunks.push(String(chunk)))
    let buf = ''
    this.child.stdout.on('data', (chunk) => {
      buf += String(chunk)
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        this._onMessage(msg)
      }
    })
  }

  _send(msg) {
    this.child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  _onMessage(msg) {
    if (msg.method === 'roots/list' && msg.id !== undefined) {
      this._send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          roots: this.roots.map((uri) => ({ uri })),
        },
      })
      return
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const { resolve } = this.pending.get(msg.id)
      this.pending.delete(msg.id)
      resolve(msg)
    }
  }

  request(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request timeout: ${method}`))
      }, 15000)
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      })
      this._send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params = {}) {
    this._send({ jsonrpc: '2.0', method, params })
  }

  async handshake() {
    // Boot ping ensures Node process is awake before timing steady-state handshake
    await this.request('ping', {})
    const t0 = performance.now()
    const initRes = await this.request('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: this.supportsRoots ? { roots: { listChanged: true } } : {},
      clientInfo: { name: 'context-compact-test', version: '1.0.0' },
    })
    this.notify('notifications/initialized', {})
    const listRes = await this.request('tools/list', {})
    const handshakeMs = performance.now() - t0
    return { initRes, listRes, handshakeMs }
  }

  async callTool(name, args, meta) {
    const res = await this.request('tools/call', {
      name,
      arguments: args,
      _meta: meta,
    })
    const text = res.result?.content?.[0]?.text ?? ''
    const isError = Boolean(res.result?.isError)
    return { res, text, isError }
  }

  async close() {
    try { this.child.stdin.end() } catch { /* ignore */ }
    return this.exitPromise
  }
}

// ============================================================================
// 1. Static Manifest, Hook Root Placement (F-3), Rules & Zero Heavy Top-Level Imports
// ============================================================================

test('1. Plugin manifest, root hooks.json (F-3), mcp_config.json, rules & minimal top-level imports', () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'))
  const hooksJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8'))
  const mcpJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'))
  const rulesText = fs.readFileSync(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8')

  assert.equal(pluginJson.name, 'context-compact')
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'hooks', 'hooks.json')), false, 'F-3: hooks.json MUST live at plugin root, NOT hooks/hooks.json')
  assert.ok(Array.isArray(hooksJson['context-compact-handoff']?.PreInvocation) && hooksJson['context-compact-handoff'].PreInvocation.length === 1)
  assert.equal(hooksJson['context-compact-handoff'].PreInvocation[0].command, 'node ./scripts/hook-pre-invocation.mjs')
  assert.ok(mcpJson.mcpServers?.compact, 'mcp_config.json MUST register server key "compact" -> context-compact_compact')
  assert.equal(mcpJson.mcpServers.compact.command, 'node')

  assert.equal(rulesText.startsWith('---'), false, 'rules/AGENTS.md must NOT contain YAML frontmatter')
  assert.ok(rulesText.includes('context-compact_compact'))
  assert.ok(rulesText.includes('context_recall'))
  assert.ok(rulesText.includes('@kw:<term>'), 'rules/AGENTS.md must document @kw:<term> lookup')
  assert.ok(rulesText.includes('invoke_subagent'))
  assert.ok(rulesText.includes('transcript*.jsonl'), 'rules/AGENTS.md must enforce anti-transcript-snooping iron rule')
  assert.equal(rulesText.includes('[AGY_400K_WATERMARK_ALERT]'), false, 'rules/AGENTS.md must NOT instruct emitting obsolete 400k watermark alerts')

  // Guard against ghost backup folders inside ~/.gemini/config/plugins/ (AGY scans all sibling directories for hooks.json / rules)
  const pluginsParentDir = path.resolve(PLUGIN_ROOT, '..')
  if (path.basename(pluginsParentDir).toLowerCase() === 'plugins' && fs.existsSync(pluginsParentDir)) {
    const selfDirName = path.basename(PLUGIN_ROOT)
    for (const ent of fs.readdirSync(pluginsParentDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name === selfDirName) continue
      if (ent.name.startsWith('.') || /backup|bak|staging/i.test(ent.name)) {
        const sibDir = path.join(pluginsParentDir, ent.name)
        const hasGhostFiles = ['hooks.json', 'plugin.json', 'mcp_config.json', 'rules'].some((f) => fs.existsSync(path.join(sibDir, f)))
        assert.equal(hasGhostFiles, false, `Ghost backup directory "${sibDir}" inside plugins/ contains active hooks/rules and will be double-loaded by AGY!`)
      }
    }
  }

  // Verify minimal top-level static imports (hot-path & <5ms handshake invariant)
  const hookSrc = fs.readFileSync(HOOK_SCRIPT, 'utf8')
  const hookImports = [...hookSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(hookImports.sort(), ['node:fs', 'node:path'], 'hook-pre-invocation.mjs top-level imports must be strictly node:fs + node:path')

  const mcpSrc = fs.readFileSync(MCP_SCRIPT, 'utf8')
  const mcpImports = [...mcpSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(mcpImports.sort(), ['node:readline', 'node:url'], 'mcp-server.mjs top-level imports must be strictly node:readline + node:url')

  const handoffBuilderSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'handoff-builder.mjs'), 'utf8')
  assert.equal(hookSrc.includes('[AGY_400K_WATERMARK_ALERT'), false, 'hook-pre-invocation.mjs must NOT contain [AGY_400K_WATERMARK_ALERT')
  assert.equal(handoffBuilderSrc.includes('[AGY_400K_WATERMARK_ALERT'), false, 'handoff-builder.mjs must NOT contain dead [AGY_400K_WATERMARK_ALERT code')
  assert.equal(handoffBuilderSrc.includes('AGY_SEAL_ZSTD_ONLY'), false, 'handoff-builder.mjs must seal .zstd by default without AGY_SEAL_ZSTD_ONLY opt-in gate')
  assert.equal(hookSrc.includes('AGY_SILENT_400K'), false, 'hook-pre-invocation.mjs must be silent by default without AGY_SILENT_400K opt-in gate')
  assert.equal(hookSrc.includes('user_markdown'), false, 'F-2: hook-pre-invocation.mjs must NEVER emit metadata.user_markdown (triggers Go proto_utils.go scrubMessage panic!)')
  assert.equal(mcpSrc.includes('function capRecallText'), false, 'v3.6: mcp-server.mjs must NOT perform outer capRecallText mid-slicing')
  assert.equal(handoffBuilderSrc.includes('待主模型回填\\b'), false, 'handoff-builder.mjs must NOT use ASCII \\b after CJK 待主模型回填')

  // Plugin directory hygiene audit: verify strictly the 11 expected plugin files (zero stray probe/temp scripts),
  // and under staging runs also enforce cold-backup existence + 0-byte untouched live plugin invariant.
  const collectFiles = (root) => {
    const out = {}
    const walk = (dir, rel = '') => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const p = path.join(dir, ent.name)
        const r = rel ? `${rel}/${ent.name}` : ent.name
        if (ent.isDirectory()) walk(p, r)
        else out[r] = fs.readFileSync(p)
      }
    }
    walk(root)
    return out
  }
  const EXPECTED_PLUGIN_FILES = [
    'hooks.json',
    'mcp_config.json',
    'plugin.json',
    'rules/AGENTS.md',
    'scripts/auto-summary-adapter.mjs',
    'scripts/dual-track-renderer.mjs',
    'scripts/handoff-builder.mjs',
    'scripts/hook-pre-invocation.mjs',
    'scripts/lexicon-index.mjs',
    'scripts/mcp-server.mjs',
    'scripts/sidecar-enrich-worker.mjs',
    'scripts/vendor-tokenizer.mjs',
    'README.md',
    'package.json',
    'scripts/runtime-common.mjs',
    'test/context-compact-plugin.test.mjs',
  ].sort((a, b) => a.localeCompare(b))
  const currentFiles = collectFiles(PLUGIN_ROOT)
  assert.deepEqual(
    Object.keys(currentFiles),
    EXPECTED_PLUGIN_FILES,
    'Plugin directory must contain strictly the expected plugin files with zero stray probe/temp scripts',
  )
})

// ============================================================================
// 2. T-2a + T-2b: 20MB Transcript Delta Probe (<1ms, 0 JSON.parse), Half-Line Flush & Real Process Latency
// ============================================================================

test('2. T-2a/T-2b: 20MB line-aligned delta probe (<1ms, 0 JSON.parse on prose CHECKPOINT), half-line flush & Windows process latency', () => {
  const dir = path.join(tmpRoot, 't2-bench')
  fs.mkdirSync(dir, { recursive: true })
  const trPath = path.join(dir, 'transcript_full.jsonl')

  // Build a ~20MB transcript containing 500 prose mentions of "CHECKPOINT" (not real CHECKPOINT steps)
  const fd = fs.openSync(trPath, 'w')
  const padChunk = 'x'.repeat(41000)
  let totalBytes = 0
  for (let i = 0; i < 520; i++) {
    const prose = i < 500
      ? `Discussion ${i}: we analyzed the "CHECKPOINT" protocol and "PLANNER_RESPONSE" framing ${padChunk}`
      : `Normal step ${i} ${padChunk}`
    const line = JSON.stringify({ step_index: i, type: 'USER_INPUT', content: prose }) + '\n'
    fs.writeSync(fd, line)
    totalBytes += Buffer.byteLength(line, 'utf8')
  }
  fs.closeSync(fd)
  assert.ok(totalBytes >= 20 * 1024 * 1024, `Expected >=20MB fixture, got ${totalBytes} bytes`)

  // Advance watermark to current EOF
  let scannedSize = totalBytes
  const incrementalDeltas = []
  for (let i = 0; i < 100; i++) {
    // Append a non-checkpoint prose line mentioning "CHECKPOINT" past byte 256 (after long preamble)
    const preamble = 'P'.repeat(260)
    const line = JSON.stringify({
      step_index: 600 + i,
      type: 'PLANNER_RESPONSE',
      content: `${preamble} discussing "CHECKPOINT" behavior in step ${i}`,
    }) + '\n'
    incrementalDeltas.push(line)
  }

  let totalJsonParses = 0
  const t0 = performance.now()
  for (let i = 0; i < 100; i++) {
    fs.appendFileSync(trPath, incrementalDeltas[i], 'utf8')
    const fileSize = fs.statSync(trPath).size
    const scan = hookMod.scanTranscriptDeltaForCheckpoint(trPath, scannedSize, fileSize)
    assert.equal(scan.foundCheckpoint, null)
    totalJsonParses += scan.stats.jsonParseCalls
    scannedSize = scan.nextScannedSize
  }
  const avgMs = (performance.now() - t0) / 100
  assert.equal(totalJsonParses, 0, 'Prose mentions of "CHECKPOINT" must trigger 0 JSON.parse calls')
  assert.ok(avgMs < 1.0, `Expected incremental scan avg < 1.0ms, got ${avgMs.toFixed(3)}ms`)

  // Half-line flush test: write CHECKPOINT in 2 chunks (first without \n, second completing \n)
  const cpFullLine = JSON.stringify({ step_index: 901, type: 'CHECKPOINT', status: 'DONE', summary: 'compacted' }) + '\n'
  const splitAt = Math.floor(cpFullLine.length / 2)
  const half1 = cpFullLine.slice(0, splitAt)
  const half2 = cpFullLine.slice(splitAt)

  fs.appendFileSync(trPath, half1, 'utf8')
  const midSize = fs.statSync(trPath).size
  const scanHalf1 = hookMod.scanTranscriptDeltaForCheckpoint(trPath, scannedSize, midSize)
  assert.equal(scanHalf1.foundCheckpoint, null, 'Incomplete half-line CHECKPOINT without \\n MUST NOT trigger')
  assert.equal(scanHalf1.nextScannedSize, scannedSize, 'scannedSize MUST stay line-aligned and NOT advance into half-line')

  fs.appendFileSync(trPath, half2, 'utf8')
  const fullSize = fs.statSync(trPath).size
  const scanHalf2 = hookMod.scanTranscriptDeltaForCheckpoint(trPath, scanHalf1.nextScannedSize, fullSize)
  assert.ok(scanHalf2.foundCheckpoint, 'Completed CHECKPOINT line after second write MUST be detected (0 miss)')
  assert.equal(scanHalf2.foundCheckpoint.idx, 901)
  assert.equal(scanHalf2.nextScannedSize, fullSize)

  // T-2b: Real Windows process cold-start latency on incremental non-checkpoint turns
  const storeHome = path.join(tmpRoot, 't2b-store')
  const pluginData = path.join(tmpRoot, 't2b-data')
  const trSmall = path.join(dir, 't2b-transcript.jsonl')
  fs.writeFileSync(trSmall, JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'hello' }) + '\n', 'utf8')
  // Seed watermark
  const initRun = runPreInvocation({
    conversationId: 'conv-t2b-bench',
    transcriptPath: trSmall,
    lastUserInput: 'hello',
    workspacePaths: [dir],
  }, { storeHome, pluginData })
  assert.deepEqual(initRun.json, {})

  const samples = []
  for (let i = 0; i < 7; i++) {
    fs.appendFileSync(trSmall, JSON.stringify({ step_index: i + 2, type: 'USER_INPUT', content: `turn ${i}` }) + '\n', 'utf8')
    const r = runPreInvocation({
      conversationId: 'conv-t2b-bench',
      transcriptPath: trSmall,
      lastUserInput: `turn ${i}`,
      workspacePaths: [dir],
    }, { storeHome, pluginData })
    assert.deepEqual(r.json, {})
    samples.push(r.elapsedMs)
  }
  samples.sort((a, b) => a - b)
  const p50 = samples[Math.floor(samples.length * 0.5)]
  const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]
  assert.ok(p50 < 2000, `Unexpectedly slow hook P50: ${p50.toFixed(1)}ms (P95=${p95.toFixed(1)}ms)`)
})

// ============================================================================
// 3. T-3 + T-5 ④: F-2 No `metadata`, `pendingVerify` Rollback + `prevConsumedHandoffId` & 2-Attempt Cap
// ============================================================================

test('3. T-3 & T-5(4): F-2 strictly no metadata, pendingVerify crash-rollback preserves handoffId (2-attempt cap) & B5 isolation', async () => {
  const storeHome = path.join(tmpRoot, 't3-store')
  const pluginData = path.join(tmpRoot, 't3-data')
  const ws = path.join(tmpRoot, 't3-ws')
  fs.mkdirSync(ws, { recursive: true })

  // Seed a local-kb verified note mentioning a home path so we verify Section 4 L2 gets B5 redaction while Sections 1-3 do NOT
  const { paths, db, pk } = createLocalKbStore(storeHome, ws)
  await core.saveNote(db, paths, {
    title: '跨会话规范 T3Note',
    body: `部署目录位于 ${storeHome}\\secret-internal.txt 请勿外泄。`,
    kind: 'rule',
    scope: 'project',
    projectKey: pk,
    sources: ['sess:sess-kb-seed-1@0'],
    status: 'verified',
    origin: 'human',
    verifiedBy: 'slash_command',
  })
  core.rebuildIndexRender(db, paths)
  db.close()

  const convId = 'conv-t3-rollback'
  const dshSid = 'session-t3-dsh'
  writeConvBinding(storeHome, convId, dshSid, ws)

  const realSessionFile = path.join(storeHome, 'sessions', 'work', 'real-target-file.js')
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'h-t3-001',
    dshSessionId: dshSid,
    conversationId: convId,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        turns: '1-6',
        topics: ['arch'],
        text: `已核对 ${realSessionFile} 并完成主干重构 [recall: @span:S1-12 turns:1-6]`,
        recallTag: '[recall: @span:S1-12 turns:1-6]',
      },
    ],
    salience: {
      corrections: ['禁止修改 AGY 底层 transcript.jsonl'],
      openItems: ['跑通 Stage 1.5 全量回归'],
    },
    recallTags: ['[recall: @span:S1-12 turns:1-6]'],
    recentTurns: [
      { turn: 6, ts: '2026-11-24 01:10', user: '检查 passthrough.js 路径', assistant: `确认路径为 ${realSessionFile}` },
    ],
  })

  const trPath = path.join(tmpRoot, 't3-transcript.jsonl')
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({
        step_index: 40,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', arguments: { Path: realSessionFile } }],
        response: 'done editing',
      }),
      JSON.stringify({ step_index: 42, type: 'CHECKPOINT', status: 'DONE' }),
    ].join('\n') + '\n',
    'utf8',
  )

  // Attempt 1: normal trigger -> emits injectSteps with NO metadata key!
  const run1 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    lastUserInput: '继续下一步',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.ok(Array.isArray(run1.json?.injectSteps) && run1.json.injectSteps.length === 1)
  const smObj1 = run1.json.injectSteps[0].systemMessage
  assert.deepEqual(Object.keys(smObj1), ['systemMessage'], 'F-2: systemMessage object MUST NOT include metadata or any extra keys!')
  const msg1 = smObj1.systemMessage
  assert.ok(msg1.includes('[AGY_COMPACT_HANDOFF_V1 handoff=h-t3-001 checkpoint=42]'))
  assert.ok(msg1.includes('## 1. 结构化阶段摘要与无损召回锚点'))
  assert.ok(msg1.includes('## 2. 本会话近期读写关键文件'))
  assert.ok(msg1.includes('## 3. 最近 1 轮一字不差原生对话滑窗'))
  assert.ok(msg1.includes('## 4. 跨会话长期记忆地图'))
  assert.ok(msg1.includes('T3Note'), 'Section 4 L2 should include verified local-kb note')
  assert.ok(msg1.includes(realSessionFile), 'T-5(4): Sections 1-3 MUST preserve exact real session file paths without B5 redaction!')

  const wmPath = path.join(pluginData, 'watermarks', `${convId}.json`)
  const wm1 = JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  assert.equal(wm1.lastConsumedHandoffId, 'h-t3-001')
  assert.equal(wm1.pendingVerify?.attempts, 1)
  assert.equal(wm1.pendingVerify?.prevConsumedHandoffId, null)

  // Attempt 2 (Simulate host crash — NO PLANNER_RESPONSE / SYSTEM_MESSAGE appended):
  // MUST roll back lastInjectedCheckpointIdx AND lastConsumedHandoffId and re-inject SAME handoff=h-t3-001 (NOT fallback!)
  const run2 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    lastUserInput: '重试刚才的指令',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.ok(Array.isArray(run2.json?.injectSteps) && run2.json.injectSteps.length === 1)
  const msg2 = run2.json.injectSteps[0].systemMessage.systemMessage
  assert.ok(msg2.includes('[AGY_COMPACT_HANDOFF_V1 handoff=h-t3-001 checkpoint=42]'), 'Rollback MUST re-read exact same handoffId, NOT degrade to fallback!')
  const wm2 = JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  assert.equal(wm2.pendingVerify?.attempts, 2)

  // Attempt 3 (Host drops a 2nd time): attempts >= 2 stop-loss -> clears pendingVerify & emits `{}` (no infinite loop)
  const run3 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    lastUserInput: '第三次指令',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(run3.json, {}, 'After 2 attempts, pendingVerify stop-loss MUST emit {}')
  const wm3 = JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  assert.equal(wm3.pendingVerify, null)

  // Verify `/compact` input is strictly ignored
  const runCompactCmd = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    lastUserInput: '/compact',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(runCompactCmd.json, {})
})

// ============================================================================
// 4. T-4: 500k Fallback Track (`topic-backfill` L0/L1 Dedup + 6,000-char Cap + 2MB Tail) & `sanitizeAutoregressiveTail`
// ============================================================================

test('4. T-4: 500k fallback topic-backfill L0/L1 dedup + 6000-char cap + non-DSH guard + bracket-balanced sanitizeAutoregressiveTail', async () => {
  // 4a. sanitizeAutoregressiveTail positive & negative precision matrix
  const dirtySeries = [
    '第一轮结论完毕]([)',
    '第二轮结论完毕]([)',
    '第三轮结论完毕]([)',
  ]
  assert.deepEqual(builderMod.sanitizeAutoregressiveTail(dirtySeries), [
    '第一轮结论完毕',
    '第二轮结论完毕',
    '第三轮结论完毕',
  ])

  const dynamicDirty = [
    '回合一输出){[',
    '回合二输出){[',
    '回合三输出){[',
  ]
  assert.deepEqual(builderMod.sanitizeAutoregressiveTail(dynamicDirty), [
    '回合一输出',
    '回合二输出',
    '回合三输出',
  ])

  // Legitimate endings repeated 4 consecutive times MUST remain 100% untouched!
  const legitCases = [
    '(see [RFC](file:///a.md))',
    'const x = fn({ a: 1 });',
    '是否确认继续??',
    '模板变量保持 {{value}}',
    '重点结论 **加粗**',
    '分隔线如下\n---',
    '代码块结束\n```',
    '| col1 | col2 |',
    '任务完成 ✅',
  ]
  for (const ending of legitCases) {
    const fourTurns = [
      `Turn 1 ${ending}`,
      `Turn 2 ${ending}`,
      `Turn 3 ${ending}`,
      `Turn 4 ${ending}`,
    ]
    assert.deepEqual(
      builderMod.sanitizeAutoregressiveTail(fourTurns),
      fourTurns,
      `Legitimate ending MUST NOT be stripped: ${ending}`,
    )
  }

  // 4b. loadAndDedupeTopicBackfill L0/L1 containment dedup + 6000-char cap
  const storeHome = path.join(tmpRoot, 't4-store')
  const backfillDir = path.join(storeHome, 'context-compact', 'topic-backfill')
  fs.mkdirSync(backfillDir, { recursive: true })
  const dshSid = 'session-t4-fallback'
  const bigPad = '阶段演进记录详情，包含架构约束与模块验收结果。'.repeat(120)
  fs.writeFileSync(
    path.join(backfillDir, `${dshSid}.json`),
    JSON.stringify({
      entries: [
        { span: '@span:S1-10', turns: '1-2', topics: ['init'], summary: 'L0 旧摘要 A（应被 L1 S1-20 去重覆盖）' },
        { span: '@span:S11-20', turns: '3-4', topics: ['init'], summary: 'L0 旧摘要 B（应被 L1 S1-20 去重覆盖）' },
        { span: '@span:S1-20', turns: '1-4', topics: ['init', 'merged'], summary: `L1 合并摘要覆盖 1-20。${bigPad}` },
        { span: '@span:S21-35', turns: '5-8', topics: ['impl'], summary: `阶段二实现。${bigPad}` },
        { span: '@span:S36-50', turns: '9-12', topics: ['verify'], summary: `最新阶段三验收完成！${bigPad}` },
      ],
    }),
    'utf8',
  )

  const deduped = builderMod.loadAndDedupeTopicBackfill(storeHome, dshSid, 6000)
  assert.deepEqual(
    deduped.entries.map((e) => e.span),
    ['@span:S1-20', '@span:S21-35', '@span:S36-50'],
    'L0 spans S1-10 and S11-20 covered by L1 S1-20 MUST be 100% deduplicated',
  )
  assert.equal(deduped.sectionText.includes('L0 旧摘要'), false)
  assert.ok(deduped.sectionText.length <= 6000, `Section 1 MUST stay <= 6000 chars, got ${deduped.sectionText.length}`)
  assert.ok(deduped.sectionText.includes('@span:S36-50'), 'Newest stage anchor MUST be preserved under 6000-char cap')
  assert.ok(deduped.sectionText.includes('@span:S1-20'), 'Earlier recall anchor MUST be preserved in anchor line')

  // 4c. End-to-end 500k fallback PreInvocation (no handoff-<convId>.json) + 2MB tail touchedFiles
  const pluginData = path.join(tmpRoot, 't4-data')
  const ws = path.join(tmpRoot, 't4-ws')
  fs.mkdirSync(ws, { recursive: true })
  const convId = 'conv-t4-500k'
  writeConvBinding(storeHome, convId, dshSid, ws)

  const trPath = path.join(tmpRoot, 't4-transcript.jsonl')
  const editedFile = 'C:\\work\\workspace\\dsh-context-compact\\lib\\index.js'
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-23T17:04:54Z', content: '<USER_REQUEST>\n修改 index.js 的采样逻辑\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: JSON.stringify(editedFile) } }],
        content: '已完成第一处修改]([)',
      }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '补充单测' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', response: '已补充单测]([)' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: '再跑一遍' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', response: '全部通过]([)' }),
      JSON.stringify({ step_index: 7, type: 'CHECKPOINT', status: 'DONE' }),
    ].join('\n') + '\n',
    'utf8',
  )

  const runFallback = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    lastUserInput: '继续验收',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  const msg = runFallback.json.injectSteps[0].systemMessage.systemMessage
  assert.ok(msg.includes('[AGY_COMPACT_HANDOFF_V1 handoff=fallback checkpoint=7]'))
  assert.ok(msg.includes(editedFile), 'Fallback MUST extract touchedFiles from transcript tail (including JSON-quoted args.Path)')
  assert.ok(msg.includes('2026-11-23T17:04:54Z'), 'Fallback MUST extract created_at timestamp from real transcript step')
  assert.equal(msg.includes('<USER_REQUEST>'), false, 'Fallback MUST unwrap <USER_REQUEST> envelope from USER_INPUT.content')
  assert.ok(msg.includes('context-compact_compact'), 'DSH-bound fallback with recall tags MUST include context_recall guidance')
  assert.equal(msg.includes(']([)'), false, 'Fallback dialogue tail MUST strip autoregressive dirty suffix ]()')

  // 4d. Pure non-DSH session (NO conv-<convId>.json) MUST omit context_recall guidance
  const pureConv = 'conv-t4-pure-agy'
  const runPure = runPreInvocation({
    conversationId: pureConv,
    transcriptPath: trPath,
    lastUserInput: '继续',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  const pureMsg = runPure.json.injectSteps[0].systemMessage.systemMessage
  assert.equal(pureMsg.includes('context_recall'), false, 'Pure non-DSH AGY session MUST NOT output context_recall guidance')
})

// ============================================================================
// 5. T-6: Full RP Anti-Breach Suite (① Non-isolated-domain RP Hook, ② SIDECAR Zero-Leak, ③ Corrupt rpState & parentSessionId & sameCwd)
// ============================================================================

test('5. T-6: RP domain fail-closed anti-breach (non-isolated-domain L2=0, SIDECAR zero-leak, corrupt rpState, parentSessionId & no sameCwd)', async () => {
  const storeHome = path.join(tmpRoot, 't6-store')
  const pluginData = path.join(tmpRoot, 't6-data')
  const safeWs = path.join(tmpRoot, 't6-normal-proj') // Deliberately NOT named isolated-domain!
  fs.mkdirSync(safeWs, { recursive: true })

  // Seed a verified local-kb note in safeWs
  const { paths, db, pk } = createLocalKbStore(storeHome, safeWs)
  await core.saveNote(db, paths, {
    title: '绝密跨会话规则 T6SecretL2',
    body: '不应注入 RP 会话的 L2 知识。',
    kind: 'rule',
    scope: 'project',
    projectKey: pk,
    sources: ['sess:sess-kb-seed-1@0'],
    status: 'verified',
    origin: 'human',
    verifiedBy: 'slash_command',
  })
  core.rebuildIndexRender(db, paths)
  db.close()

  // Register RP session in isolated-sessions.json
  const rpSid = 'session-rp-uncompacted-001'
  const rpConvId = 'conv-t6-rp-normal-cwd'
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({
    globalDefault: false,
    enabled: { [rpSid]: true },
    disabled: {},
  }))
  writeConvBinding(storeHome, rpConvId, rpSid, safeWs)

  // ① Non-isolated-domain RP session PreInvocation: MUST inject 0 L2 & write 0 snapshot!
  const trPath = path.join(tmpRoot, 't6-tr.jsonl')
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '继续剧情' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', response: '收到继续' }),
      JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
    ].join('\n') + '\n',
    'utf8',
  )
  const rpHook = runPreInvocation({
    conversationId: rpConvId,
    transcriptPath: trPath,
    lastUserInput: '下一幕',
    workspacePaths: [safeWs],
  }, { storeHome, pluginData })
  const rpMsg = rpHook.json.injectSteps[0].systemMessage.systemMessage
  assert.equal(rpMsg.includes('T6SecretL2'), false, 'T-6(1): Non-isolated-domain RP session MUST NOT inject local-kb L2!')
  assert.equal(rpMsg.includes('## 4. 跨会话长期记忆地图'), false)
  assert.equal(
    fs.existsSync(kbCommon.getAgySnapshotPath(core, paths, rpConvId)),
    false,
    'T-6(1): Non-isolated-domain RP session MUST write 0 snapshots in index-snapshots/',
  )

  // ② Uncompacted RP session calling context_recall("@topics") with global SIDECAR_SESSION_ALIASES file present -> 0 leak!
  const uncompactedRpEvents = [
    { seq: 0, type: 'session/created', time: Date.now() - 5000, header: { id: rpSid, cwd: safeWs }, data: { header: { id: rpSid, cwd: safeWs } } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', time: Date.now() - 4000, data: { turn: 1, content: [{ type: 'text', text: 'RP 开场白' }] } },
  ]
  writeSessionArtifact(storeHome, 't6-proj', rpSid, uncompactedRpEvents, { compress: true })

  // Plant a sidecar file matching a known SIDECAR_SESSION_ALIASES controller entry
  const sidecarDir = path.join(storeHome, 'context-compact', 'topic-backfill')
  fs.mkdirSync(sidecarDir, { recursive: true })
  fs.writeFileSync(
    path.join(sidecarDir, 'session-main-controller.json'),
    JSON.stringify({
      bySpan: { '@span:S1-99': ['leaked_sidecar_topic_xyz'] },
      entries: [{ span: '@span:S1-99', topics: ['leaked_sidecar_topic_xyz'], summary: 'LEAKED_SIDECAR_PAYLOAD' }],
    }),
    'utf8',
  )

  // Prepare ③ fixtures:
  //   - Ordinary child session with `header.parentSessionId = rpSid` (NOTE: parentSessionId, NOT parentSession!)
  //   - Unrelated general session in the SAME cwd `safeWs` (for sameCwd removal check)
  const childOfRpSid = 'session-general-child-of-rp'
  const childOfRpConv = 'conv-t6-child-of-rp'
  writeSessionArtifact(
    storeHome,
    't6-proj',
    childOfRpSid,
    buildMultiStageSessionEvents(childOfRpSid, safeWs, { parentSessionId: rpSid, stageCount: 1 }),
    { compress: true },
  )
  writeConvBinding(storeHome, childOfRpConv, childOfRpSid, safeWs)

  const peerGeneralSid = 'session-general-peer-samecwd'
  const peerGeneralConv = 'conv-t6-peer-general'
  const otherGeneralSid = 'session-general-other-samecwd'
  writeSessionArtifact(
    storeHome,
    't6-proj',
    peerGeneralSid,
    buildMultiStageSessionEvents(peerGeneralSid, safeWs, { stageCount: 1 }),
    { compress: true },
  )
  writeSessionArtifact(
    storeHome,
    't6-proj',
    otherGeneralSid,
    buildMultiStageSessionEvents(otherGeneralSid, safeWs, { stageCount: 1 }),
    { compress: true },
  )
  writeConvBinding(storeHome, peerGeneralConv, peerGeneralSid, safeWs)

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(safeWs).href],
  })
  try {
    await client.handshake()

    // ② Uncompacted RP session recalls @topics -> ZERO leak of SIDECAR_SESSION_ALIASES!
    const rpTopics = await client.callTool(
      'context_recall',
      { target: '@topics' },
      { 'antigravity.google/conversation_id': rpConvId, 'antigravity.google/root_conversation_id': rpConvId },
    )
    assert.equal(rpTopics.isError, false)
    assert.equal(rpTopics.text.includes('leaked_sidecar_topic_xyz'), false, 'T-6(2): MUST NOT leak SIDECAR_SESSION_ALIASES')
    assert.equal(rpTopics.text.includes('LEAKED_SIDECAR_PAYLOAD'), false)

    // ③-a Ordinary child linked via `header.parentSessionId` to an RP parent -> FAIL CLOSED with DSH_E_ARCHIVE_SCOPE!
    const childBlocked = await client.callTool(
      'context_recall',
      { target: '@topics' },
      { 'antigravity.google/conversation_id': childOfRpConv, 'antigravity.google/root_conversation_id': childOfRpConv },
    )
    assert.equal(childBlocked.isError, true)
    assert.ok(childBlocked.text.includes('DSH_E_ARCHIVE_SCOPE'), `Expected DSH_E_ARCHIVE_SCOPE for child of RP via parentSessionId, got: ${childBlocked.text}`)

    // ③-b Unrelated same-cwd session requested via ?session=<other> -> DENIED with DSH_E_ARCHIVE_SCOPE (zero sameCwd guessing!)
    const sameCwdDenied = await client.callTool(
      'context_recall',
      { target: `@topics?session=${otherGeneralSid}` },
      { 'antigravity.google/conversation_id': peerGeneralConv, 'antigravity.google/root_conversation_id': peerGeneralConv },
    )
    assert.equal(sameCwdDenied.isError, true)
    assert.ok(sameCwdDenied.text.includes('DSH_E_ARCHIVE_SCOPE'), `Expected DSH_E_ARCHIVE_SCOPE for unrelated sameCwd session, got: ${sameCwdDenied.text}`)

    // ③-c Corrupt isolated-sessions.json (`unreadable: true` on fresh watcher) -> fail closed with DSH_E_ARCHIVE_SCOPE!
    fs.writeFileSync(paths.rpStatePath, '{corrupted-json-not-valid', 'utf8')
    const corruptClient = new CompactMcpTestClient(storeHome, {
      supportsRoots: true,
      roots: [pathToFileURL(safeWs).href],
    })
    try {
      await corruptClient.handshake()
      const corruptBlocked = await corruptClient.callTool(
        'context_recall',
        { target: '@topics' },
        { 'antigravity.google/conversation_id': peerGeneralConv, 'antigravity.google/root_conversation_id': peerGeneralConv },
      )
      assert.equal(corruptBlocked.isError, true)
      assert.ok(corruptBlocked.text.includes('DSH_E_ARCHIVE_SCOPE'), `Expected DSH_E_ARCHIVE_SCOPE on corrupt rpState, got: ${corruptBlocked.text}`)
    } finally {
      const cExit = await corruptClient.close()
      assert.equal(cExit.code, 0)
    }
  } finally {
    const exit = await client.close()
    assert.equal(exit.code, 0, 'MCP server must exit cleanly with code 0 on stdin EOF')
  }
})

// ============================================================================
// 6. T-7: Read-Only `context_recall` MCP — Handshake, Multi-Root `roots/list`, Zstd Half-Line Tolerance,
//         No B5 Redaction, `Archive-Route-Guard` -> `invoke_subagent` & AGY Subagent 12,000-tok `@archive`
// ============================================================================

test('6. T-7: MCP handshake, multi-root roots/list, Zstd LRU + half-line tolerance, Archive-Route-Guard rewrite & subagent @archive', async () => {
  const storeHome = path.join(tmpRoot, 't7-store')
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.indexDir, { recursive: true })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })

  const root1 = path.join(tmpRoot, 't7-root-1')
  const root2 = path.join(tmpRoot, 't7-root-2')
  const root3 = path.join(tmpRoot, 't7-root-3-bound')
  const unrelatedRoot = path.join(tmpRoot, 't7-root-unrelated')
  for (const d of [root1, root2, root3, unrelatedRoot]) fs.mkdirSync(d, { recursive: true })

  const convMain = 'conv-t7-main'
  const convSub = 'conv-t7-subagent'
  const convUnbound = 'conv-t7-unbound'
  const convWrongRoot = 'conv-t7-wrong-root'
  const dshSid = 'session-t7-zstd-3stages'
  const wrongRootSid = 'session-t7-wrong-root'

  // Write real zstd-compressed 3-stage session WITH a truncated trailing half-line inside the stream!
  const events3 = buildMultiStageSessionEvents(dshSid, root3, { stageCount: 3 })
  writeSessionArtifact(storeHome, 't7-proj', dshSid, events3, { compress: true, appendTruncatedTail: true })
  writeSessionArtifact(storeHome, 't7-proj', wrongRootSid, buildMultiStageSessionEvents(wrongRootSid, unrelatedRoot, { stageCount: 1 }), { compress: true })

  writeConvBinding(storeHome, convMain, dshSid, root3)
  writeConvBinding(storeHome, convWrongRoot, wrongRootSid, unrelatedRoot)

  // Start MCP client advertising 3 Active Workspaces where boundCwd matches the 3rd root
  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(root1).href, pathToFileURL(root2).href, pathToFileURL(root3).href],
  })

  try {
    const { initRes, listRes, handshakeMs } = await client.handshake()
    assert.equal(initRes.result?.serverInfo?.name, 'context-compact')
    assert.deepEqual(listRes.result?.tools?.map((t) => t.name), ['context_recall', 'context_compact'])
    assert.ok(handshakeMs < 150, `Expected fast handshake, got ${handshakeMs.toFixed(2)}ms`)

    const mainMeta = {
      'antigravity.google/conversation_id': convMain,
      'antigravity.google/root_conversation_id': convMain,
    }
    const subMeta = {
      'antigravity.google/conversation_id': convSub,
      'antigravity.google/parent_conversation_id': convMain,
      'antigravity.google/root_conversation_id': convMain,
    }

    // 6a. Unbound session returns RECALL_E_NO_ARCHIVE
    const unbound = await client.callTool(
      'context_recall',
      { target: '@topics' },
      { 'antigravity.google/conversation_id': convUnbound, 'antigravity.google/root_conversation_id': convUnbound },
    )
    assert.equal(unbound.isError, true)
    assert.ok(unbound.text.includes('RECALL_E_NO_ARCHIVE'))

    // 6b. Mismatched workspace root returns RECALL_E_DENIED
    const wrongRoot = await client.callTool(
      'context_recall',
      { target: '@topics' },
      { 'antigravity.google/conversation_id': convWrongRoot, 'antigravity.google/root_conversation_id': convWrongRoot },
    )
    assert.equal(wrongRoot.isError, true)
    assert.ok(wrongRoot.text.includes('RECALL_E_DENIED'))

    // 6c. Multi-root match on 3rd root + Zstd with truncated half-line decodes cleanly!
    const topicsRes = await client.callTool('context_recall', { target: '@topics' }, mainMeta)
    assert.equal(topicsRes.isError, false, `Expected @topics success on 3rd root, got: ${topicsRes.text}`)
    assert.ok(topicsRes.text.includes('arch'), `Expected topic "arch" in catalog: ${topicsRes.text}`)

    // 6d. Span recall hits 4-slot Zstd LRU cache & preserves exact real Windows file paths (NO B5 redaction!)
    const tCache0 = performance.now()
    const spanRes = await client.callTool('context_recall', { target: '@span:S1-2' }, mainMeta)
    const cacheHitMs = performance.now() - tCache0
    assert.equal(spanRes.isError, false, `Expected @span:S1-2 success, got: ${spanRes.text}`)
    assert.ok(
      spanRes.text.includes('C:\\work\\workspace\\dsh-antigravity\\lib\\stage-1-impl.js'),
      `context_recall MUST preserve real file paths with ZERO B5 redaction! got: ${spanRes.text}`,
    )
    assert.ok(cacheHitMs < 500, `Cached Zstd span recall unexpectedly slow: ${cacheHitMs.toFixed(1)}ms`)

    // 6e. Main session calling broad `@archive:*?topic=arch` (3 stages > 2 threshold)
    //     MUST hit Archive-Route-Guard rewritten to native `invoke_subagent({ TypeName: "research", ... })` (0 `subagent({`!)
    const mainArchive = await client.callTool('context_recall', { target: '@archive:*?topic=arch', query: 'anchor_stage' }, mainMeta)
    assert.equal(mainArchive.isError, false)
    assert.ok(mainArchive.text.includes('Archive-Route-Guard'), `Expected Archive-Route-Guard, got: ${mainArchive.text}`)
    assert.ok(
      mainArchive.text.includes('invoke_subagent({ TypeName: "research", Role: "Archive Researcher", Prompt:'),
      `Expected rewritten invoke_subagent guidance, got: ${mainArchive.text}`,
    )
    assert.equal(/\bsubagent\(\{/.test(mainArchive.text), false, `Legacy DSH subagent({ MUST be completely rewritten: ${mainArchive.text}`)

    // 6f. AGY Subagent (`parent_conversation_id` + `root_conversation_id`) calling the EXACT same `@archive:*?topic=arch`
    //     MUST unlock `delegationDepth: 1` (12,000-tok quota) and return `[Coverage-Manifest` + all 3 stages!
    const subArchive = await client.callTool('context_recall', { target: '@archive:*?topic=arch', query: 'anchor_stage' }, subMeta)
    assert.equal(subArchive.isError, false, `Subagent @archive failed: ${subArchive.text}`)
    assert.equal(subArchive.text.includes('Archive-Route-Guard'), false, 'Subagent MUST bypass Archive-Route-Guard')
    assert.ok(subArchive.text.includes('[Coverage-Manifest'), `Subagent @archive MUST return Coverage-Manifest, got: ${subArchive.text}`)
    assert.ok(subArchive.text.includes('anchor_stage_1'))
    assert.ok(subArchive.text.includes('anchor_stage_2'))
    assert.ok(subArchive.text.includes('anchor_stage_3'))
  } finally {
    const exit = await client.close()
    assert.equal(exit.code, 0, 'MCP server must exit cleanly with code 0 on stdin EOF')
  }
})

// ============================================================================
// 7. T-7b: 400k Watermark Proactive Lossless Compaction (`dsh-context-compact` v5) + PostInvocation In-Turn CHECKPOINT + MCP Recall
// ============================================================================

test('7. T-7b: 400k watermark auto-invokes dsh-context-compact v5, writes lossless archive + handoff files, and enables MCP context_recall on pure AGY sessions', async () => {
  const storeHome = path.join(tmpRoot, 't7b-store')
  const pluginData = path.join(tmpRoot, 't7b-data')
  const ws = path.join(tmpRoot, 't7b-ws')
  const artifactDir = path.join(tmpRoot, 't7b-artifacts')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(artifactDir, { recursive: true })

  const convId = 'conv-t7b-400k-pure-agy'
  const trPath = path.join(tmpRoot, 't7b-transcript.jsonl')
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-24T01:00:00Z', content: '<USER_REQUEST>\n记住 400k 测试密文：AGY400K_SECRET_9527\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 120000, content: '已记住 AGY400K_SECRET_9527' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-24T01:05:00Z', content: '<USER_REQUEST>\n第二轮读取大文件推进到 415k 水位\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 402000, content: '第二轮完成，当前上下文已超过 400k' }),
    ].join('\n') + '\n',
    'utf8',
  )

  // Step 1: Stage 38 (§5.3) retired 400k proactive pre-staging & auto_compact_400k_handoff.md:
  // Pre-CHECKPOINT PreInvocation returns strictly {} without creating handoff or markdown snapshot files!
  const run400k = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '继续第三轮',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.deepEqual(run400k.json, {}, 'Pre-checkpoint PreInvocation must return strictly {}')

  const convMapPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `conv-${convId}.json`)
  const handoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convId}.json`)
  const rawSessionFilePath = path.join(storeHome, 'antigravity-sessions', 'native-archives', `session-agy-${convId}`, 'session.jsonl')
  const zstdSessionFilePath = path.join(storeHome, 'antigravity-sessions', 'native-archives', `session-agy-${convId}`, 'session.jsonl.zstd')
  const artifactNotePath = path.join(artifactDir, 'auto_compact_400k_handoff.md')
  assert.equal(fs.existsSync(handoffPath), false, 'Retired 400k pre-staging must NOT write handoff before CHECKPOINT')
  assert.equal(fs.existsSync(artifactNotePath), false, 'auto_compact_400k_handoff.md is retired in Stage 38')

  // Step 2: Immediate next turn at 425k before CHECKPOINT still returns {}
  fs.appendFileSync(
    trPath,
    JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 8000, cache_read_tokens: 417000, content: '第三轮完成' }) + '\n',
    'utf8',
  )
  const runQuiet = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '第四轮',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(runQuiet.json, {})

  // Step 3: Simulate in-turn CHECKPOINT followed by an in-turn PLANNER_RESPONSE -> archiveStandaloneAgyCheckpoint archives & injects shield!
  fs.appendFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 6, type: 'CHECKPOINT', status: 'DONE', input_tokens: 5000, cache_read_tokens: 501000 }),
      JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', input_tokens: 18000, cache_read_tokens: 0, content: 'in-turn post-checkpoint planner step' }),
    ].join('\n') + '\n',
    'utf8',
  )
  const runPostCheckpoint = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '压缩后核验',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.ok(Array.isArray(runPostCheckpoint.json?.injectSteps) && runPostCheckpoint.json.injectSteps.length === 1, 'In-turn CHECKPOINT followed by PLANNER_RESPONSE must still inject handoff shield!')
  const shieldMsg = runPostCheckpoint.json.injectSteps[0].systemMessage.systemMessage
  assert.ok(shieldMsg.includes('[AGY_COMPACT_HANDOFF_V1 handoff=ho_agy_'), `Expected ho_agy_ handoffId, got:\n${shieldMsg.slice(0, 300)}`)
  assert.equal(fs.existsSync(convMapPath), true)
  assert.equal(fs.existsSync(handoffPath), true)
  assert.equal(fs.existsSync(zstdSessionFilePath), true, 'Must seal archive as session.jsonl.zstd by default')
  assert.equal(fs.existsSync(rawSessionFilePath), false, 'Plaintext session.jsonl must NOT remain on disk by default')
  assert.equal(fs.existsSync(artifactNotePath), false, 'Retired auto_compact_400k_handoff.md must never be created')

  // Step 4: Call MCP context_recall on this pure AGY session to losslessly recover AGY400K_SECRET_9527!
  const handoffObj = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  const spanTarget = /@span:[^\s\]]+/.exec(handoffObj.recallTags[0])[0]
  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const recallRes = await client.callTool(
      'context_recall',
      { target: spanTarget },
      { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId },
    )
    assert.equal(recallRes.isError, false, `MCP context_recall failed on 400k archive: ${recallRes.text}`)
    assert.ok(recallRes.text.includes('AGY400K_SECRET_9527'), `MCP context_recall must losslessly recover AGY400K_SECRET_9527 from 400k archive! got: ${recallRes.text}`)
  } finally {
    await client.close()
  }
})

test('8. T-7c: Cross-track 400k @span on DSH-bound passthrough session transparently falls back to @turn:A..B via topic-backfill without clobbering existing entries', async () => {
  const storeHome = path.join(tmpRoot, 't7c-store')
  const pluginData = path.join(tmpRoot, 't7c-data')
  const ws = path.join(tmpRoot, 't7c-ws')
  const artifactDir = path.join(tmpRoot, 't7c-artifacts')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(artifactDir, { recursive: true })

  const convId = 'conv-t7c-dsh-passthrough'
  const dshSid = 'session-dsh-passthrough-live'

  // Pre-bind conv-<convId>.json to an external DSH zstd session whose seq numbers (with streaming deltas) differ from synthetic 400k seqs
  writeConvBinding(storeHome, convId, dshSid, ws)

  const baseTime = Date.parse('2026-11-24T07:30:00.000Z')
  const dshEvents = [
    { seq: 0, type: 'session/created', time: baseTime, header: { id: dshSid, cwd: ws }, data: { header: { id: dshSid, cwd: ws } } },
  ]
  const addDshTurn = (turn, userText, assistantText) => {
    dshEvents.push({ seq: dshEvents.length, type: 'turn/start', time: baseTime + turn * 10000, data: { turn } })
    // Simulate fine-grained streaming chunks so DSH event seqs diverge from synthetic AGY transcript seqs
    for (let c = 0; c < 10; c++) {
      dshEvents.push({ seq: dshEvents.length, type: 'assistant/delta', time: baseTime + turn * 10000 + c * 10, data: { turn, delta: '.' } })
    }
    dshEvents.push({
      seq: dshEvents.length,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + turn * 10000 + 200,
      data: { turn, content: [{ type: 'text', text: userText }] },
    })
    dshEvents.push({
      seq: dshEvents.length,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + turn * 10000 + 500,
      data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: assistantText }] } },
    })
    dshEvents.push({ seq: dshEvents.length, type: 'turn/end', time: baseTime + turn * 10000 + 900, data: { turn, reason: { kind: 'completed' } } })
  }
  addDshTurn(1, '第一轮讨论无人区造轮子', '第一轮回复：高山流水 CROSS_TRACK_ANCHOR_T1')
  addDshTurn(2, '第二轮核对记忆索引开销', '第二轮回复：静态常驻 1.51k CROSS_TRACK_ANCHOR_T2')
  addDshTurn(3, '第三轮触发 400k 预压缩', '第三轮回复：准备测试跨轨召回 CROSS_TRACK_ANCHOR_T3')
  writeSessionArtifact(storeHome, 't7c-proj', dshSid, dshEvents, { compress: true })

  // Pre-seed an existing entry in topic-backfill/<dshSid>.json to verify stageAgy400kLosslessCompaction merges rather than clobbers
  const bfDir = path.join(storeHome, 'context-compact', 'topic-backfill')
  fs.mkdirSync(bfDir, { recursive: true })
  const bfPath = path.join(bfDir, `${dshSid}.json`)
  fs.writeFileSync(
    bfPath,
    JSON.stringify({
      version: 1,
      sessionId: dshSid,
      bySpan: { '@span:S900-950': ['prior-dsh-topic'] },
      entries: [{ span: '@span:S900-950', turns: '1', topics: ['prior-dsh-topic'], summary: 'prior DSH entry' }],
    }, null, 2),
    'utf8',
  )

  const trPath = path.join(tmpRoot, 't7c-transcript.jsonl')
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-24T07:30:10Z', content: '<USER_REQUEST>\n第一轮讨论无人区造轮子\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 100000, content: '第一轮回复：高山流水 CROSS_TRACK_ANCHOR_T1' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-24T07:30:20Z', content: '<USER_REQUEST>\n第二轮核对记忆索引开销\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 200000, content: '第二轮回复：静态常驻 1.51k CROSS_TRACK_ANCHOR_T2' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-11-24T07:30:30Z', content: '<USER_REQUEST>\n第三轮触发 400k 预压缩\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 405000, content: '第三轮回复：准备测试跨轨召回 CROSS_TRACK_ANCHOR_T3' }),
    ].join('\n') + '\n',
    'utf8',
  )

  await builderMod.archiveStandaloneAgyCheckpoint({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    workspacePaths: [ws],
    cwd: ws,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const handoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convId}.json`)
  const handoffObj = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  const spanTarget = /@span:[^\s\]]+/.exec(handoffObj.recallTags[0])[0]

  // Verify topic-backfill preserved prior-dsh-topic AND added the new standalone span (effectiveKeep = 0 -> turns:1..3)
  const mergedBf = JSON.parse(fs.readFileSync(bfPath, 'utf8'))
  assert.ok(mergedBf.entries.some((e) => e.span === '@span:S900-950'), 'Must preserve prior DSH topic-backfill entries')
  assert.ok(mergedBf.entries.some((e) => e.span === spanTarget && e.turns === '1..3'), 'Must record standalone span -> turns:1..3 mapping')

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    // Calling the synthetic @span:S... on the DSH zstd session transparently falls back to @turn:1..3!
    const recallSpan = await client.callTool('context_recall', { target: spanTarget }, meta)
    assert.equal(recallSpan.isError, false, `Cross-track @span recall failed: ${recallSpan.text}`)
    assert.ok(recallSpan.text.includes(`${spanTarget} -> @turn:1..3`), `Expected transparent fallback header, got: ${recallSpan.text}`)
    assert.ok(recallSpan.text.includes('CROSS_TRACK_ANCHOR_T1'))
    assert.ok(recallSpan.text.includes('CROSS_TRACK_ANCHOR_T2'))
    assert.ok(recallSpan.text.includes('CROSS_TRACK_ANCHOR_T3'))

    // Calling @turn:1..2 directly also works natively
    const recallTurnRange = await client.callTool('context_recall', { target: '@turn:1..2', query: 'CROSS_TRACK_ANCHOR' }, meta)
    assert.equal(recallTurnRange.isError, false, `Multi-turn @turn:1..2 recall failed: ${recallTurnRange.text}`)
    assert.ok(recallTurnRange.text.includes('CROSS_TRACK_ANCHOR_T1'))
    assert.ok(recallTurnRange.text.includes('CROSS_TRACK_ANCHOR_T2'))
  } finally {
    await client.close()
  }
})

// ============================================================================
// 9. T-9: Seamless CHECKPOINT-Boundary Delta Catch-Up, Zero-Gap Stitching (1..(N-4) + (N-3)..N),
//    Multi-Cycle Cumulative Archival & In-Flight Tool Turn Synthesis
// ============================================================================

test('9. T-9: Seamless CHECKPOINT delta catch-up eliminates post-400k snapshot gap, stitches 1..(N-4) + (N-3)..N with zero missing turns, preserves multi-cycle archives, and synthesizes in-flight tool turns', async () => {
  const storeHome = path.join(tmpRoot, 't9-store')
  const pluginData = path.join(tmpRoot, 't9-data')
  const ws = path.join(tmpRoot, 't9-ws')
  const artifactDir = path.join(tmpRoot, 't9-artifacts')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(artifactDir, { recursive: true })

  const convId = 'conv-t9-seamless-multi-cycle'
  const trPath = path.join(tmpRoot, 't9-transcript.jsonl')

  // Phase 1: Turns 1..3 cross 400k -> triggers initial 400k pre-stage snapshot at Turn 3
  const phase1Lines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-24T10:00:00Z', content: '<USER_REQUEST>\n第1轮：初始化架构锚点 CYCLE1_EARLY_SECRET_T1\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 150000, content: '第1轮完成 CYCLE1_EARLY_SECRET_T1' }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-24T10:05:00Z', content: '<USER_REQUEST>\n第2轮：核对并发槽锁\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 12000, cache_read_tokens: 280000, content: '第2轮完成并发槽锁核对' }),
    JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-11-24T10:10:00Z', content: '<USER_REQUEST>\n第3轮：上下文突破 400k 水位\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 395000, content: '第3轮完成，已达 410k' }),
  ]
  fs.writeFileSync(trPath, phase1Lines.join('\n') + '\n', 'utf8')

  const run400k = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '继续第4轮',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(run400k.json, {}, '400k pre-compaction must stage silently in background without 400k alert')

  // Phase 2: User continues chatting for Turns 4..8 AFTER 400k before CHECKPOINT #1 fires!
  // - Turn 4: rolls into Section 1 summary (`turns:1..4`) when CHECKPOINT #1 happens at Turn 8!
  // - Turn 5: multi-step PLANNER_RESPONSE turn (intermediate status + final conclusion) -> first turn of Section 3 (`Turn #5..#8`)
  // - Turn 6 & 7: normal post-400k turns
  // - Turn 8: IN-FLIGHT tool-calling turn interrupted mid-turn by CHECKPOINT #1 before final prose!
  const phase2Lines = [
    JSON.stringify({ step_index: 7, type: 'USER_INPUT', created_at: '2026-11-24T10:15:00Z', content: '<USER_REQUEST>\n第4轮：400k 之后的增量对话 POST400K_SUMMARY_SECRET_T4\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 420000, content: '第4轮完成 POST400K_SUMMARY_SECRET_T4' }),
    JSON.stringify({ step_index: 9, type: 'USER_INPUT', created_at: '2026-11-24T10:20:00Z', content: '<USER_REQUEST>\n第5轮：多步工具执行与结论 POST400K_WINDOW_SECRET_T5\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 435000, content: '第5轮步骤A：先读取配置' }),
    JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 440000, content: '第5轮步骤B：最终确认 POST400K_WINDOW_SECRET_T5' }),
    JSON.stringify({ step_index: 12, type: 'USER_INPUT', created_at: '2026-11-24T10:25:00Z', content: '<USER_REQUEST>\n第6轮：打包监控插件\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 13, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 455000, content: '第6轮完成 context-monitor.zip' }),
    JSON.stringify({ step_index: 14, type: 'USER_INPUT', created_at: '2026-11-24T10:30:00Z', content: '<USER_REQUEST>\n第7轮：准备实测派发\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 15, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 470000, content: '第7轮完成派发预备' }),
    JSON.stringify({ step_index: 16, type: 'USER_INPUT', created_at: '2026-11-24T10:35:00Z', content: '<USER_REQUEST>\n第8轮：启动真机 18080 E2E 压测\n</USER_REQUEST>' }),
    JSON.stringify({
      step_index: 17,
      type: 'PLANNER_RESPONSE',
      input_tokens: 10000,
      cache_read_tokens: 485000,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'node verify_live_18080_relay_e2e.mjs' } },
      ],
    }),
    JSON.stringify({ step_index: 18, type: 'CHECKPOINT', status: 'DONE', input_tokens: 5000, cache_read_tokens: 495000 }),
  ]
  fs.appendFileSync(trPath, phase2Lines.join('\n') + '\n', 'utf8')

  const runCp1 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '查看第8轮压测结果',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.ok(Array.isArray(runCp1.json?.injectSteps) && runCp1.json.injectSteps.length === 1)
  const shield1 = runCp1.json.injectSteps[0].systemMessage.systemMessage

  // 1) Stage 38 (§4.2.4, §5.1, §5.2): Unified `effectiveKeep = 0` + elastic Section 3 at CHECKPOINT #1:
  //    Section 1 covers `turns:1..8` while unified Section 3 holds verbatim `Turn #1` .. `Turn #8`!
  assert.ok(shield1.includes('turns:1..8'), `Expected Section 1 to cover turns:1..8 under effectiveKeep=0, got:\n${shield1}`)
  assert.ok(shield1.includes('### Turn #1') && shield1.includes('### Turn #5'), `Expected unified Section 3 to include Turn #1..#5, got:\n${shield1}`)
  assert.ok(shield1.includes('第5轮步骤A：先读取配置') && shield1.includes('POST400K_WINDOW_SECRET_T5'), 'Multi-step PLANNER_RESPONSE in Turn #5 must preserve both step A and step B!')
  assert.ok(shield1.includes('### Turn #8'), `Expected Section 3 to include in-flight Turn #8, got:\n${shield1}`)
  assert.ok(
    shield1.includes('run_command(node verify_live_18080_relay_e2e.mjs)'),
    `In-flight Turn #8 interrupted by CHECKPOINT must synthesize executed tool call summary! got:\n${shield1}`,
  )

  // Phase 3: Cycle 2 (Turns 9..15) followed by CHECKPOINT #2
  // Under Stage 38 (`effectiveKeep = 0`), Cycle 1 (`1..8`) and Cycle 2 (`9..15`) are both archived in Section 1,
  // while unified Section 3 holds all unindexed dialogue turns (`Turn #1..#15`) verbatim within 150KB!
  const phase3Lines = []
  for (let t = 9; t <= 15; t++) {
    const secret = t === 10 ? ' CYCLE2_MID_SECRET_T10' : ''
    phase3Lines.push(
      JSON.stringify({ step_index: 20 + (t - 9) * 2, type: 'USER_INPUT', created_at: `2026-11-24T11:${String(t).padStart(2, '0')}:00Z`, content: `<USER_REQUEST>\n第${t}轮请求${secret}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: 21 + (t - 9) * 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 150000 + (t - 9) * 15000, content: `第${t}轮回复完毕${secret}` }),
    )
  }
  phase3Lines.push(JSON.stringify({ step_index: 40, type: 'CHECKPOINT', status: 'DONE', input_tokens: 5000, cache_read_tokens: 260000 }))
  fs.appendFileSync(trPath, phase3Lines.join('\n') + '\n', 'utf8')

  const runCp2 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '第二次压缩后继续',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.ok(Array.isArray(runCp2.json?.injectSteps) && runCp2.json.injectSteps.length === 1)
  const shield2 = runCp2.json.injectSteps[0].systemMessage.systemMessage

  assert.ok(shield2.includes('turns:1..8'), `Cycle 1 must be compacted in full (turns:1..8)! got:\n${shield2}`)
  assert.ok(shield2.includes('turns:9..15'), `Cycle 2 must be compacted in full (turns:9..15) under effectiveKeep=0! got:\n${shield2}`)
  assert.ok(shield2.includes('### Turn #8') && shield2.includes('### Turn #15'), `Unified Section 3 must hold verbatim dialogue through Turn #15! got:\n${shield2}`)

  // Verify MCP context_recall can losslessly recall BOTH Cycle 1 (Turn 1 & Turn 5) AND Cycle 2 (Turn 10) from native-archives!
  const handoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convId}.json`)
  const handoffObj = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  assert.equal(handoffObj.summaryBlocks.length, 2, 'Handoff must contain 2 cycle summaryBlocks (1..8 and 9..15)')
  const spanCycle1 = /@span:[^\s\]]+/.exec(handoffObj.summaryBlocks[0].recallTag)[0]
  const spanCycle2 = /@span:[^\s\]]+/.exec(handoffObj.summaryBlocks[1].recallTag)[0]

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
    const subMeta = {
      'antigravity.google/conversation_id': `${convId}-reader`,
      'antigravity.google/parent_conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // Cycle 1 spans 8 turns + Turn 8 tool/call & tool/result (>1600 chars), so v3.1 Recall-Burn-Guard
    // routes full raw-span reading through a subagent while short spans (Cycle 2) stay direct on main.
    const recall1 = await client.callTool('context_recall', { target: spanCycle1 }, subMeta)
    assert.equal(recall1.isError, false, `Cycle 1 recall failed: ${recall1.text}`)
    assert.ok(recall1.text.includes('CYCLE1_EARLY_SECRET_T1'), 'Cycle 1 archive must preserve Turn 1 (never wiped by CHECKPOINT #2!)')
    assert.ok(recall1.text.includes('POST400K_SUMMARY_SECRET_T4'), 'Cycle 1 archive must preserve Turn 4 (post-400k delta!)')
    assert.ok(recall1.text.includes('POST400K_WINDOW_SECRET_T5'), 'Cycle 1 archive must absorb Turn 5 (former Checkpoint #1 sliding window!)')

    const recall2 = await client.callTool('context_recall', { target: spanCycle2 }, meta)
    assert.equal(recall2.isError, false, `Cycle 2 recall failed: ${recall2.text}`)
    assert.ok(recall2.text.includes('CYCLE2_MID_SECRET_T10'), 'Cycle 2 archive must preserve Turn 10!')
  } finally {
    await client.close()
  }

  // Phase 4: Cross-reviewer adversarial edge cases:
  // 4a) Cross-file coordinate mapping (`transcript.jsonl` vs larger `transcript_full.jsonl`)
  const crossDir = path.join(tmpRoot, 't9-cross-file')
  fs.mkdirSync(crossDir, { recursive: true })
  const compactTr = path.join(crossDir, 'transcript.jsonl')
  const fullTr = path.join(crossDir, 'transcript_full.jsonl')
  const compactRows = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'Compact Q1' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 200000, content: 'Compact A1' }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'Compact Q2' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 210000, content: 'Compact A2' }),
  ]
  const compactPrefix = compactRows.join('\n') + '\n'
  const compactCpOffset = Buffer.byteLength(compactPrefix, 'utf8')
  const compactCpLine = JSON.stringify({ step_index: 5, type: 'CHECKPOINT', status: 'DONE' }) + '\n'
  fs.writeFileSync(compactTr, compactPrefix + compactCpLine, 'utf8')

  const bigToolPadding = 'T'.repeat(50000)
  const fullRows = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'Full Q1 CROSS_FILE_FULL_ONLY_T1' }),
    JSON.stringify({ step_index: 11, type: 'TOOL_RESPONSE', content: bigToolPadding }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 200000, content: 'Full A1 CROSS_FILE_FULL_ONLY_T1' }),
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'Full Q2 CROSS_FILE_FULL_ONLY_T2' }),
    JSON.stringify({ step_index: 12, type: 'TOOL_RESPONSE', content: bigToolPadding }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 210000, content: 'Full A2 CROSS_FILE_FULL_ONLY_T2' }),
  ]
  const fullPrefix = fullRows.join('\n') + '\n'
  const expectedFullCpOffset = Buffer.byteLength(fullPrefix, 'utf8')
  fs.writeFileSync(fullTr, fullPrefix + compactCpLine, 'utf8')

  const resolvedCross = builderMod.resolveTranscriptSourceAndOffset(compactTr, compactCpOffset, 5)
  assert.equal(path.resolve(resolvedCross.sourceTrPath), path.resolve(fullTr), 'Must resolve sourceTrPath to transcript_full.jsonl')
  assert.equal(resolvedCross.resolvedOffset, expectedFullCpOffset, 'Must map compact checkpoint offset to exact CHECKPOINT offset in transcript_full.jsonl!')

  // 4b) `loadAndDedupeTopicBackfill` must NEVER let `bySpan` shadow rich `entries` summary text
  const bfCheck = builderMod.loadAndDedupeTopicBackfill(storeHome, `session-agy-${convId}`, 6000)
  assert.ok(
    bfCheck.entries.every((e) => Boolean(e.summary && e.summary.length > 0)),
    'bySpan keys with identical @span bounds MUST NOT erase rich summary text in entries!',
  )
})

// ============================================================================
// 10. T-10: v3.1 End-to-End Integration Matrix — tool/call+tool/result & @call recall,
//     Section 3 [本轮工具轨迹], >15-turn L0 stride split, Section 2 JSON schema fingerprint
//     (zero value leaks) + Section 2.5 topology (invoke_subagent UUID), MCP Recall-Burn-Guard
//     (main blocked w/ inherit template, subagent allowed), DSH_E_RECALL_LOOP, & PostInvocation --post
// ============================================================================

test('10. T-10: v3.1 comprehensive integration (tool archival/@call, Section 3 trace, 15-turn L0 split, schema fingerprint & topology, Recall-Burn-Guard, DSH_E_RECALL_LOOP & PostInvocation --post)', async () => {
  const storeHome = path.join(tmpRoot, 't10-store')
  const pluginData = path.join(tmpRoot, 't10-data')
  const ws = path.join(tmpRoot, 't10-ws')
  const artifactDir = path.join(tmpRoot, 't10-artifacts')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(artifactDir, { recursive: true })

  const runPostInvocation = (payload, { storeHome: sh, pluginData: pd }) => {
    const res = spawnSync(process.execPath, [HOOK_SCRIPT, '--post'], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: {
        ...process.env,
        LOCAL_KB_HOME: sh,
        DSH_HOME: sh,
        DSH_CONTEXT_COMPACT_ROOT: DSH_COMPACT_ROOT,
        PLUGIN_DATA: pd,
      },
      timeout: 15000,
    })
    assert.equal(res.status, 0, `PostInvocation --post hook failed: stderr=${res.stderr}`)
    const stdout = (res.stdout || '').trim()
    return {
      stdout,
      json: stdout ? JSON.parse(stdout) : null,
      stderr: res.stderr || '',
    }
  }

  // --- (4a) Direct check on extractFileSchemaFingerprint: JSON keys only, zero sensitive values leaked ---
  const schemaJsonPath = path.join(ws, 'app-config.json')
  fs.writeFileSync(
    schemaJsonPath,
    JSON.stringify({
      serviceName: 'ULTRA_SENSITIVE_VALUE_DO_NOT_LEAK_9981',
      apiToken: 'sk-demo-SYNTHETIC_TOKEN_XYZ777',
      retryLimit: 5,
      endpoints: ['https://internal.example/v1'],
    }, null, 2),
    'utf8',
  )
  const secretJsonPath = path.join(ws, 'db-secret.json')
  fs.writeFileSync(secretJsonPath, JSON.stringify({ password: 'RAW_SECRET_PASSWORD_000' }), 'utf8')

  const directFp = builderMod.extractFileSchemaFingerprint(schemaJsonPath)
  assert.equal(directFp, 'json: object{serviceName, apiToken, retryLimit, endpoints}')
  assert.equal(directFp.includes('ULTRA_SENSITIVE_VALUE_DO_NOT_LEAK_9981'), false)
  assert.equal(directFp.includes('sk-demo-SYNTHETIC_TOKEN_XYZ777'), false)
  assert.equal(builderMod.extractFileSchemaFingerprint(secretJsonPath), '', 'Sensitive file paths must be skipped by extractFileSchemaFingerprint')

  // --- Build 24-turn transcript + CHECKPOINT (compacts turns 1..20 -> [1..15, 16..20], keeps 21..24 in Section 3) ---
  const convId = 'conv-t10-v31-full-matrix'
  const trPath = path.join(tmpRoot, 't10-transcript.jsonl')
  const subUuidActive = '11111111-2222-3333-4444-555555555555'
  const subUuidKilled = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const lines = []
  let stepIdx = 1

  for (let t = 1; t <= 24; t++) {
    const ts = `2026-11-25T00:${String(t).padStart(2, '0')}:00Z`
    if (t === 2) {
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第2轮：读取 app-config.json 并核验工具结果归档\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 110000,
          tool_calls: [{ id: 'call_t10_verify_01', name: 'read_file', args: { Path: schemaJsonPath } }],
          content: '第2轮完成配置读取',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t10_verify_01',
          tool_name: 'read_file',
          output: 'TOOL_ARCHIVE_PAYLOAD_T10_UNIQUE_7741: schema loaded ok',
        }),
      )
    } else if (t === 3) {
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第3轮：派发协作子智能体并清理临时子智能体\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 120000,
          tool_calls: [
            { id: 'call_t10_sub_1', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Schema Auditor', Prompt: 'audit schema' } },
            { id: 'call_t10_sub_2', name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Temp Worker', Prompt: 'temp work' } },
          ],
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t10_sub_1',
          tool_name: 'invoke_subagent',
          output: JSON.stringify({ conversationId: subUuidActive, status: 'started' }),
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t10_sub_2',
          tool_name: 'invoke_subagent',
          output: JSON.stringify({ conversationId: subUuidKilled, status: 'started' }),
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 125000,
          tool_calls: [
            { id: 'call_t10_kill_2', name: 'manage_subagents', args: { Action: 'kill', ConversationIds: [subUuidKilled] } },
          ],
          content: '已保留 Schema Auditor 并终止 Temp Worker',
        }),
      )
    } else if (t === 5) {
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第5轮：埋点长归档中间段落 LONG_SPAN_MIDDLE_MARKER_T5_XYZ\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 140000,
          content: '第5轮已记录中间段落标记 LONG_SPAN_MIDDLE_MARKER_T5_XYZ，用于核验 Burn-Guard 拦截主会话与放行子智能体。',
        }),
      )
    } else if (t === 24) {
      const longBodyLines = Array.from({ length: 900 }, (_, idx) => `细节行 ${idx + 1}：检查核心状态机与工具调用链路一致性及边界回归说明。`).join('\n')
      const longProse24 = `第24轮完整回归报告开头：\n${longBodyLines}\n最终验收结论：全部核心模块无回归，等待确认部署 FINAL_CONCLUSION_TAIL_T24_VERIFIED`
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第24轮：运行验证命令并输出长报告\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 15000,
          cache_read_tokens: 410000,
          tool_calls: [{ id: 'call_t10_trace_24', name: 'run_command', args: { CommandLine: 'node --test verify-t10.mjs' } }],
          content: longProse24,
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t10_trace_24',
          tool_name: 'run_command',
          output: 'PASS 10/10 tests in 120ms',
        }),
      )
    } else {
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: `<USER_REQUEST>\n第${t}轮：推进 v3.1 切片联调与架构验证\n</USER_REQUEST>` }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 100000 + t * 12000,
          content: `第${t}轮已完成模块核验与状态落盘。`,
        }),
      )
    }
  }
  lines.push(JSON.stringify({ step_index: stepIdx++, type: 'CHECKPOINT', status: 'DONE', input_tokens: 5000, cache_read_tokens: 495000 }))
  fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8')

  const runCp = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '压缩后继续检查',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  assert.ok(Array.isArray(runCp.json?.injectSteps) && runCp.json.injectSteps.length >= 2, `Oversized T-10 shield must emit >=2 multi-step injectSteps, got ${runCp.json?.injectSteps?.length}`)
  for (let si = 0; si < runCp.json.injectSteps.length; si++) {
    const stepObj = runCp.json.injectSteps[si]
    assert.deepEqual(Object.keys(stepObj.systemMessage), ['systemMessage'], `Step ${si} must strictly omit metadata`)
    const stepBytes = Buffer.byteLength(stepObj.systemMessage.systemMessage, 'utf8')
    assert.ok(stepBytes <= 40_000, `Step ${si} UTF-8 bytes (${stepBytes}) must be <= 40,000`)
  }
  const step0 = runCp.json.injectSteps[0].systemMessage.systemMessage
  assert.ok(
    step0.includes('[AGY_COMPACT_HANDOFF_V1')
      && step0.includes('## 1.')
      && step0.includes('## 2.')
      && step0.includes('## 2.5'),
    'Step 0 must carry complete static skeleton header / ## 1 / ## 2 / ## 2.5',
  )
  const shield = runCp.json.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n\n')
  assert.ok(shield.includes('严禁偷读原始日志红线') && shield.includes('transcript*.jsonl'), 'Shield top header (Layer 1) must enforce anti-transcript-snooping red line')
  assert.ok(shield.split('## 1.')[1]?.includes('transcript*.jsonl'), 'Shield Section 1 guidance (Layer 2) must enforce anti-transcript-snooping ban')

  // --- (3) Stage 38 (§4.4 & §5.2): MAX_AUTO_SPAN_TURNS = 8 + effectiveKeep = 0 splits 24 turns into [1..8] + [9..16] + [17..24] ---
  const handoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convId}.json`)
  const handoffObj = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  assert.equal(handoffObj.summaryBlocks.length, 3, `Expected 3 L0 summaryBlocks (1..8, 9..16, 17..24), got ${handoffObj.summaryBlocks.length}`)
  assert.equal(handoffObj.summaryBlocks[0].level, 'L0')
  assert.equal(handoffObj.summaryBlocks[0].turns, '1..8')
  assert.equal(handoffObj.summaryBlocks[1].level, 'L0')
  assert.equal(handoffObj.summaryBlocks[1].turns, '9..16')
  assert.equal(handoffObj.summaryBlocks[2].level, 'L0')
  assert.equal(handoffObj.summaryBlocks[2].turns, '17..24')
  assert.ok(shield.includes('turns:1..8'), `Shield must include 8-turn first L0 span, got:\n${shield}`)
  assert.ok(shield.includes('turns:9..16'), `Shield must include second L0 span 9..16, got:\n${shield}`)
  assert.ok(shield.includes('turns:17..24'), `Shield must include third L0 span 17..24, got:\n${shield}`)

  // --- (2) Section 3 preserves tail conclusion, @turn:24 anchor & [本轮工具轨迹] via line-aligned Head 35% + Tail 65% trimming (>24,000c) ---
  assert.ok(shield.includes('### Turn #21') && shield.includes('### Turn #24'))
  assert.ok(shield.includes('...[已省略中段') && shield.includes('@turn:24'), 'Oversized Turn 24 prose (>24,000 chars) must use middle omission with @turn:24 anchor')
  assert.ok(shield.includes('FINAL_CONCLUSION_TAIL_T24_VERIFIED'), 'Section 3 Head 35% + Tail 65% trimming MUST preserve trailing conclusion verbatim!')
  assert.ok(
    shield.includes('[本轮工具轨迹]: run_command(node --test verify-t10.mjs) -> PASS 10/10 tests in 120ms'),
    `Section 3 must preserve [本轮工具轨迹] after prose trimming! got:\n${shield}`,
  )

  // --- (4b) Section 2 JSON schema fingerprint (no sensitive values) & Section 2.5 collaboration topology ---
  assert.ok(shield.includes('写前必读铁律'))
  assert.ok(shield.includes('json: object{serviceName, apiToken, retryLimit, endpoints}'))
  assert.equal(shield.includes('ULTRA_SENSITIVE_VALUE_DO_NOT_LEAK_9981'), false)
  assert.equal(shield.includes('sk-demo-SYNTHETIC_TOKEN_XYZ777'), false)
  assert.ok(shield.includes('## 2.5 会话级协作拓扑与工具肌肉记忆'))
  const sec25Body = (shield.split('## 2.5 会话级协作拓扑与工具肌肉记忆')[1] || '').split('\n\n## ')[0] || ''
  assert.ok(sec25Body.includes(subUuidActive) && sec25Body.includes('Schema Auditor'), 'Section 2.5 must extract active invoke_subagent UUID & Role')
  assert.equal(sec25Body.includes(subUuidKilled), false, 'Section 2.5 must exclude subagent terminated via manage_subagents kill')
  assert.ok(shield.includes('send_message'))

  // --- (1a) tool/call & tool/result restored in native archive (sealed session.jsonl.zstd only, zero plaintext session.jsonl) ---
  const archiveDir = path.join(storeHome, 'antigravity-sessions', 'native-archives', `session-agy-${convId}`)
  const archiveJsonlPath = path.join(archiveDir, 'session.jsonl')
  const archiveZstdPath = path.join(archiveDir, 'session.jsonl.zstd')
  assert.equal(fs.existsSync(archiveJsonlPath), false, 'Plaintext session.jsonl must be absent by default')
  assert.equal(fs.existsSync(archiveZstdPath), true, 'Sealed session.jsonl.zstd must exist')
  const archiveEvents = zlib.zstdDecompressSync(fs.readFileSync(archiveZstdPath)).toString('utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
  assert.ok(
    archiveEvents.some((ev) => ev.type === 'tool/call' && ev.data?.callId === 'call_t10_verify_01' && ev.data?.name === 'read_file'),
    'Archive must contain restored tool/call event for call_t10_verify_01',
  )
  assert.ok(
    archiveEvents.some((ev) => ev.type === 'tool/result' && ev.data?.callId === 'call_t10_verify_01' && String(ev.data?.result || '').includes('TOOL_ARCHIVE_PAYLOAD_T10_UNIQUE_7741')),
    'Archive must contain restored tool/result event with payload for call_t10_verify_01',
  )

  // --- (1b), (5), (6) MCP context_recall checks: @call recall, Recall-Burn-Guard, and DSH_E_RECALL_LOOP ---
  const span1 = /@span:[^\s\]]+/.exec(handoffObj.summaryBlocks[0].recallTag)[0]
  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const mainMeta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }
    const subMeta = {
      'antigravity.google/conversation_id': `${convId}-sub`,
      'antigravity.google/parent_conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (1b) @call:<id> lossless recall
    const callRecall = await client.callTool('context_recall', { target: '@call:call_t10_verify_01' }, mainMeta)
    assert.equal(callRecall.isError, false, `@call recall failed: ${callRecall.text}`)
    assert.ok(callRecall.text.includes('TOOL_ARCHIVE_PAYLOAD_T10_UNIQUE_7741'))

    // (5) v3.6 Zero-Destruction Recall: main session @span returns lossless line-aligned first screen (3,000 tokens, ZERO [Recall-Burn-Guard: error destruction); subagent gets 12,000-token full recall
    const burnMain = await client.callTool('context_recall', { target: span1 }, mainMeta)
    assert.equal(burnMain.isError, false)
    assert.equal(burnMain.text.includes('[Recall-Burn-Guard:'), false, `v3.6 MUST NOT destroy recalled span with [Recall-Burn-Guard: error, got: ${burnMain.text}`)
    assert.equal(burnMain.text.includes('...[已截断]...'), false, 'v3.6 MUST NOT mid-slice recall output with outer capRecallText')
    assert.ok(burnMain.text.includes('LONG_SPAN_MIDDLE_MARKER_T5_XYZ'), `Main session 3,000-token lossless first screen must include Turn 5 content without destructive interception, got: ${burnMain.text}`)

    const burnSub = await client.callTool('context_recall', { target: span1 }, subMeta)
    assert.equal(burnSub.isError, false, `Subagent recall failed: ${burnSub.text}`)
    assert.equal(burnSub.text.includes('[Recall-Route-Hint:'), false, 'Subagent must bypass [Recall-Route-Hint]')
    assert.ok(burnSub.text.includes('LONG_SPAN_MIDDLE_MARKER_T5_XYZ'), `Subagent must receive full raw span text, got: ${burnSub.text}`)

    // (6) 3 consecutive identical context_recall calls trigger DSH_E_RECALL_LOOP (1st & 2nd allowed, 3rd blocked; @topics resets streak)
    const loopArgs = { target: '@call:call_t10_verify_01', query: 'TOOL_ARCHIVE_PAYLOAD' }
    const loop1 = await client.callTool('context_recall', loopArgs, mainMeta)
    assert.equal(loop1.isError, false, `1st recall must pass: ${loop1.text}`)
    const loop2 = await client.callTool('context_recall', loopArgs, mainMeta)
    assert.equal(loop2.isError, false, `2nd identical recall must pass: ${loop2.text}`)
    const loop3 = await client.callTool('context_recall', loopArgs, mainMeta)
    assert.equal(loop3.isError, true, `3rd identical recall must trip DSH_E_RECALL_LOOP, got: ${loop3.text}`)
    assert.ok(loop3.text.includes('DSH_E_RECALL_LOOP'), `Expected DSH_E_RECALL_LOOP, got: ${loop3.text}`)

    const resetCatalog = await client.callTool('context_recall', { target: '@topics' }, mainMeta)
    assert.equal(resetCatalog.isError, false)
    const afterReset = await client.callTool('context_recall', loopArgs, mainMeta)
    assert.equal(afterReset.isError, false, '@topics must reset recall loop streak')
  } finally {
    const exit = await client.close()
    assert.equal(exit.code, 0, 'MCP server must exit cleanly with code 0 on stdin EOF')
  }

  // --- (7) Stage 38 (§5.3): PostInvocation retired from hooks.json; >32KB TOOL_RESPONSE compactly truncated in archiveStandaloneAgyCheckpoint ---
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8'))
  assert.equal(hooksCfg['context-compact-handoff']?.PostInvocation, undefined, 'Stage 38 §5.3 must remove PostInvocation from hooks.json')

  const convPostId = 'conv-t10-post-silent'
  const trPathPost = path.join(tmpRoot, 't10-post-transcript.jsonl')
  fs.writeFileSync(
    trPathPost,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-25T00:01:00Z', content: '<USER_REQUEST>\n第1轮：记录初始密文 POST_SILENT_ARCHIVE_T1_8812\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 200000, content: '已记录 POST_SILENT_ARCHIVE_T1_8812' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-25T00:05:00Z', content: '<USER_REQUEST>\n第2轮：读取大块日志验证 32KB 截断\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        input_tokens: 15000,
        cache_read_tokens: 425000,
        tool_calls: [{ id: 'call_post_big_1', name: 'run_command', args: { CommandLine: 'cat big.log' } }],
        content: '已执行日志读取 POST_SILENT_REFRESH_DELTA_9923',
      }),
      JSON.stringify({
        step_index: 5,
        type: 'TOOL_RESPONSE',
        tool_call_id: 'call_post_big_1',
        tool_name: 'run_command',
        output: `BIG_LOG_HEAD_${'Z'.repeat(70000)}_BIG_LOG_TAIL`,
      }),
    ].join('\n') + '\n',
    'utf8',
  )

  const post1 = runPostInvocation({
    conversationId: convPostId,
    transcriptPath: trPathPost,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '继续',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(post1.json, {}, 'Legacy --post invocation must cleanly no-op with {}')
  const postHandoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convPostId}.json`)
  assert.equal(fs.existsSync(postHandoffPath), false, 'Retired --post must NOT stage 400k handoff')

  await builderMod.archiveStandaloneAgyCheckpoint({
    conversationId: convPostId,
    transcriptPath: trPathPost,
    artifactDirectoryPath: artifactDir,
    workspacePaths: [ws],
    cwd: ws,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const postArchiveDir = path.join(storeHome, 'antigravity-sessions', 'native-archives', `session-agy-${convPostId}`)
  const postJsonlPath = path.join(postArchiveDir, 'session.jsonl')
  const postZstdPath = path.join(postArchiveDir, 'session.jsonl.zstd')
  assert.equal(fs.existsSync(postJsonlPath), false, 'Plaintext session.jsonl must not exist by default')
  assert.equal(fs.existsSync(postZstdPath), true)
  const postArchiveText2 = zlib.zstdDecompressSync(fs.readFileSync(postZstdPath)).toString('utf8')
  assert.ok(postArchiveText2.includes('POST_SILENT_ARCHIVE_T1_8812') && postArchiveText2.includes('POST_SILENT_REFRESH_DELTA_9923'))
  assert.ok(postArchiveText2.includes('...[tool output truncated]...'), '>32KB TOOL_RESPONSE should be compactly truncated without full JSON.parse')
})

// ============================================================================
// 11. T-11: v2.0 Index Granularity (SpanFacetCard M/R polarity & <=140-char @topics view)
//     + @search Zoned BM25/Anchor hybrid retrieval + D1/D2 noise immunity
//     + 6+2 Temporal Superseding Co-Retrieval ([⚠️ LATER_MODIFIED] & [★ LATEST_WRITE])
// ============================================================================

test('11. T-11: v2.0 Index Granularity (SpanFacetCard M/R polarity & <=140-char @topics view) + @search Zoned BM25/Anchor hybrid retrieval + D1/D2 noise immunity + 6+2 Temporal Superseding Co-Retrieval', async () => {
  const storeHome = path.join(tmpRoot, 't11-store')
  const pluginData = path.join(tmpRoot, 't11-data')
  const ws = path.join(tmpRoot, 't11-ws')
  const artifactDir = path.join(tmpRoot, 't11-artifacts')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(artifactDir, { recursive: true })

  const convId = 'conv-t11-v20-index-granularity'
  const trPath = path.join(tmpRoot, 't11-transcript.jsonl')
  const billingFile = path.join(ws, 'context-monitor', 'billing.js')
  const panelFile = path.join(ws, 'context-monitor', 'extension.js')
  const readOnlyFile = path.join(ws, 'readonly-probe.json')

  const lines = []
  let stepIdx = 1

  for (let t = 1; t <= 24; t++) {
    const ts = `2026-11-25T01:${String(t).padStart(2, '0')}:00Z`
    if (t === 4) {
      // Turn 4: Early write to billing.js with rich query keywords ("上下文监控插件初版周额度方案 OLD_QUOTA_V1")
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第4轮：为上下文监控插件实现初版周额度折算与 :18080 接口\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 120000,
          tool_calls: [
            { id: 'call_t11_write_billing_v1', name: 'write_file', args: { Path: billingFile, Content: 'export function computeWeeklyQuota() { return "OLD_QUOTA_V1"; }' } },
            { id: 'call_t11_read_probe', name: 'read_file', args: { Path: readOnlyFile } },
          ],
          content: '已完成上下文监控插件初版周额度方案 OLD_QUOTA_V1（监听 :18080 端口并导出 computeWeeklyQuota）。',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_write_billing_v1',
          tool_name: 'write_file',
          output: 'Created file billing.js',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_read_probe',
          tool_name: 'read_file',
          output: '{"probe": true}',
        }),
      )
    } else if (t === 7) {
      // Turn 7: Write to extension.js for right-sidebar panel features
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第7轮：给上下文监控插件加上右侧栏 Token 占用与缓存命中率趋势图\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 150000,
          tool_calls: [
            { id: 'call_t11_edit_panel', name: 'edit_file', args: { Path: panelFile, Target: 'old', Replacement: 'export function renderContextPanel() {}' } },
          ],
          content: '已在上下文监控插件右侧栏面板实现 Token 占用、缓存命中率与每步消耗趋势图 PANEL_FEATURE_V1。',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_edit_panel',
          tool_name: 'edit_file',
          output: 'Made 1 replacement in extension.js',
        }),
      )
    } else if (t === 10) {
      // Turn 10: D1 & D2 Noise Trap!
      // A turn whose only mention of "上下文监控插件 周额度" is inside a huge read_file tool/result dump (D1)
      // and a context_recall echo output (D2), while the actual user/assistant dialogue is unrelated!
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第10轮：检查无关的临时日志与历史召回回声\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 190000,
          tool_calls: [
            { id: 'call_t11_noise_d1', name: 'read_file', args: { Path: path.join(ws, 'unrelated-huge.log') } },
            { id: 'call_t11_noise_d2', name: 'call_mcp_tool', args: { ServerName: 'context-compact_compact', ToolName: 'context_recall', Arguments: { target: '@span:S1-10' } } },
          ],
          content: '已完成无关日志巡检。',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_noise_d1',
          tool_name: 'read_file',
          output: `${'无关填充日志行 '.repeat(300)} ${'上下文监控插件 周额度 假阳性噪音 D1_NOISE_TRAP '.repeat(40)}`,
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_noise_d2',
          tool_name: 'call_mcp_tool',
          output: '[Recall @span:S1-10 | lines: 1-20]\n上下文监控插件 周额度 历史召回回声 D2_ECHO_TRAP '.repeat(20),
        }),
      )
    } else if (t === 17) {
      // Turn 17 (in 2nd L0 span 16..18): Later mutation to billing.js using ONLY pronouns ("不对，把这个改成零依赖实时单价 FINAL_REALTIME_V2"),
      // with ZERO mentions of "上下文监控插件" or "周额度" in user/assistant text!
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: '<USER_REQUEST>\n第17轮：不对，把这个改成零依赖实时单价 FINAL_REALTIME_V2\n</USER_REQUEST>' }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 310000,
          tool_calls: [
            { id: 'call_t11_edit_billing_v2', name: 'edit_file', args: { Path: billingFile, Target: 'OLD_QUOTA_V1', Replacement: 'FINAL_REALTIME_V2' } },
          ],
          content: '已按要求把这个模块重构为零依赖实时单价计算 FINAL_REALTIME_V2。',
        }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'TOOL_RESPONSE',
          tool_call_id: 'call_t11_edit_billing_v2',
          tool_name: 'edit_file',
          output: 'Made 1 replacement in billing.js',
        }),
      )
    } else {
      lines.push(
        JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: `<USER_REQUEST>\n第${t}轮：常规工程推进步骤\n</USER_REQUEST>` }),
        JSON.stringify({
          step_index: stepIdx++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 10000,
          cache_read_tokens: 100000 + t * 14000,
          content: `第${t}轮常规步骤执行完毕。`,
        }),
      )
    }
  }
  lines.push(JSON.stringify({ step_index: stepIdx++, type: 'CHECKPOINT', status: 'DONE', input_tokens: 5000, cache_read_tokens: 492000 }))
  fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8')

  const runCp = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: artifactDir,
    lastUserInput: '压缩后启动 v2.0 索引颗粒度与 @search 验证',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.ok(Array.isArray(runCp.json?.injectSteps) && runCp.json.injectSteps.length === 1)

  // --- (a) Verify SpanFacetCard (schemaVersion: 2, M/R polarity, <= 1.0 KB/span) in topic-backfill.json ---
  const dshSid = `session-agy-${convId}`
  const bfPath = path.join(storeHome, 'context-compact', 'topic-backfill', `${dshSid}.json`)
  assert.equal(fs.existsSync(bfPath), true)
  const bfObj = JSON.parse(fs.readFileSync(bfPath, 'utf8'))
  assert.equal(bfObj.schemaVersion, 2, 'topic-backfill.json must be upgraded to schemaVersion: 2')
  assert.ok(Array.isArray(bfObj.entries) && bfObj.entries.length >= 2)
  const span1Entry = bfObj.entries[0]
  assert.ok(span1Entry.facets && typeof span1Entry.facets === 'object', 'L0 span entry must carry SpanFacetCard facets')
  assert.ok(JSON.stringify(span1Entry.facets).length <= 1024, 'SpanFacetCard must respect <= 1.0 KB storage budget')

  const mKeys1 = Object.keys(span1Entry.facets.m || {})
  assert.ok(mKeys1.some((k) => k.includes('billing.js') && span1Entry.facets.m[k].includes(4)), `Expected billing.js@4 in facets.m, got: ${JSON.stringify(span1Entry.facets.m)}`)
  assert.ok(Array.isArray(span1Entry.facets.r) && span1Entry.facets.r.some((k) => k.includes('readonly-probe.json')), `Expected readonly-probe.json in facets.r, got: ${JSON.stringify(span1Entry.facets.r)}`)
  assert.equal(mKeys1.some((k) => k.includes('readonly-probe.json')), false, 'Read-only file must NOT appear in facets.m')

  // --- (b) & (c) Verify @topics compact facet view and @search Zoned BM25 + 6+2 Co-Retrieval via MCP ---
  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const mainMeta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (a2) @topics renders compact M/sym/anc facet summary (<=140 chars) and excludes read-only files r
    const topicsRes = await client.callTool('context_recall', { target: '@topics' }, mainMeta)
    assert.equal(topicsRes.isError, false, `@topics failed: ${topicsRes.text}`)
    assert.ok(topicsRes.text.includes('M:') && topicsRes.text.includes('billing.js'), `Expected [M: ...billing.js...] in @topics view, got:\n${topicsRes.text}`)
    assert.equal(topicsRes.text.includes('readonly-probe.json'), false, '@topics view must NOT render read-only files from facets.r!')

    // (b) @search with natural-language Chinese question + D1/D2 noise immunity + KWIC snippet + <15ms warm search
    const search1 = await client.callTool(
      'context_recall',
      { target: '@search', query: '之前我们的上下文监控插件都实现了哪些功能？' },
      mainMeta,
    )
    assert.equal(search1.isError, false, `@search failed: ${search1.text}`)
    assert.ok(search1.text.includes('[Recall @search'), `Expected @search Hit Map header, got:\n${search1.text}`)
    assert.equal(search1.text.includes('Recall-Burn-Guard'), false, '@search Hit Map must bypass Recall-Burn-Guard')
    assert.ok(search1.text.includes('@turn:4') && search1.text.includes('@turn:7'), `Expected @search to hit Turn 4 and Turn 7, got:\n${search1.text}`)
    assert.equal(search1.text.includes('D1_NOISE_TRAP'), false, 'D1 large tool/result dump must NOT pollute @search hits')
    assert.equal(search1.text.includes('D2_ECHO_TRAP'), false, 'D2 historical context_recall echo must NOT pollute @search hits')

    // Second warm @search call verify <15ms cached index lookup
    const searchWarm = await client.callTool(
      'context_recall',
      { target: '@search', query: '上下文监控插件 周额度' },
      mainMeta,
    )
    assert.equal(searchWarm.isError, false)
    const msMatch = /searchMs:\s*([\d.]+)/.exec(searchWarm.text)
    if (msMatch) {
      assert.ok(Number(msMatch[1]) < 15, `Expected warm @search latency < 15ms, got ${msMatch[1]}ms`)
    }

    // (c) 6+2 Temporal Superseding Co-Retrieval:
    // Turn 4 (early write to billing.js) MUST be stamped with [⚠️ LATER_MODIFIED -> @turn:17]
    // Turn 17 (later pronoun-only edit to billing.js) MUST be automatically co-retrieved with [★ LATEST_WRITE ...] and FINAL_REALTIME_V2!
    assert.ok(
      searchWarm.text.includes('LATER_MODIFIED -> @turn:17'),
      `Turn 4 must be stamped with [⚠️ LATER_MODIFIED -> @turn:17], got:\n${searchWarm.text}`,
    )
    assert.ok(
      searchWarm.text.includes('@turn:17') && searchWarm.text.includes('LATEST_WRITE') && searchWarm.text.includes('FINAL_REALTIME_V2'),
      `Turn 17 (pronoun-only edit to billing.js) must be co-retrieved into companion slot with ★ LATEST_WRITE and FINAL_REALTIME_V2! got:\n${searchWarm.text}`,
    )
  } finally {
    await client.close()
  }
})

// ============================================================================
// 12. T-12: v3.2 State-Machine Shield ("Surpassing the Ancient-Method Handover File")
// ============================================================================
test('12. T-12: v3.2 State-Machine Shield ([Epoch L1] top-pin & zero-loss @span diff, L0 facetLine, ## 1.5 breaker/handover/steps/git, salience purification & Section 2 [M @turn:N] provenance)', async () => {
  const tmpDir = path.join(tmpRoot, 't12')
  const storeHome = path.join(tmpDir, 'dsh')
  const convId = '00000000-0000-4000-8000-000000000012'
  const brainDir = path.join(tmpDir, 'brain', convId)
  const logsDir = path.join(brainDir, '.system_generated', 'logs')
  const wsDir = path.join(tmpDir, 'workspace')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true })

  // 1. Setup real workspace files, a fake .git/HEAD, and a deleted staging path
  const gitRefsDir = path.join(wsDir, '.git', 'refs', 'heads')
  fs.mkdirSync(gitRefsDir, { recursive: true })
  fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  fs.writeFileSync(path.join(gitRefsDir, 'main'), '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b\n', 'utf8')

  const liveEngineFile = path.join(wsDir, 'src', 'shield-engine.mjs')
  const liveReadonlyFile = path.join(wsDir, 'src', 'readonly-config.json')
  const deletedStagingFile = path.join(tmpDir, '.agy-v32-staging', 'context-compact', 'dead-staging.mjs')
  fs.writeFileSync(liveEngineFile, 'export function buildShieldV32() { return true }\n', 'utf8')
  fs.writeFileSync(liveReadonlyFile, JSON.stringify({ maxTokens: 1200, version: '3.2' }, null, 2), 'utf8')

  // 2. Setup a >1200-char session_handover_note.md with Head rules, Middle checkboxes, and Tail progress
  const handoverLines = [
    '# 📜 古法跨压缩实时交接信 (v3.2 基准)',
    '- **核心铁律 1**：严禁修改 dsh-context-compact 母本半个字节（HEAD_RULE_ANCHOR_V32）。',
    '- **核心铁律 2**：所有改动必须通过双模型交叉验收。',
    '',
    '## 📊 阶段背景说明',
    '早期背景长段落：'.repeat(35),
    '',
    '## 📋 阶段进度看板',
    '- [x] **Stage 1**：完成 DSH vs AGY 底层断层取证',
    '- [x] **Stage 2**：完成 Round 1 三模型盲审',
    '- [x] **Stage 3**：完成 Round 2 交叉收敛',
    '- [x] **Stage 4**：完成 v3.1 生产部署 (STAGE4_DONE_ANCHOR)',
    '- [x] **Stage 5**：完成 v2.0 索引颗粒度下沉 (STAGE5_DONE_ANCHOR)',
    '- [ ] **Stage 6**：正在推进 v3.2 自动状态机护盾落地 (STAGE6_PENDING_ANCHOR)',
    '',
    '## 📌 中段补充说明',
    '中段过渡说明：'.repeat(35),
    '',
    '## 🚀 最新进展尾段',
    '当前最新状态：已完成 Pillar 1~4 核心改造，等待最终单测闭环（TAIL_PROGRESS_ANCHOR_V32）。',
  ]
  const handoverNotePath = path.join(brainDir, 'session_handover_note.md')
  fs.writeFileSync(handoverNotePath, handoverLines.join('\n'), 'utf8')
  const activeSpecPath = path.join(brainDir, 'agy_compact_v3_2_spec.md')
  fs.writeFileSync(activeSpecPath, '# 🛡️ v3.2 设计稿\n## 1. 状态机看板\n## 2. 轮次溯源\n', 'utf8')

  // Verify 3-part non-overlapping extraction & strict <= maxChars cap
  const extractedSnippet = builderMod.extractSessionHandoverNoteSnippet(brainDir, 900)
  assert.ok(extractedSnippet.length <= 900, `Expected snippet <= 900 chars, got ${extractedSnippet.length}`)
  assert.ok(extractedSnippet.includes('HEAD_RULE_ANCHOR_V32'), 'Must include Head core rules')
  assert.ok(extractedSnippet.includes('STAGE6_PENDING_ANCHOR'), 'Must prioritize unchecked [ ] stage checkbox')
  assert.ok(extractedSnippet.includes('STAGE5_DONE_ANCHOR'), 'Must include recent completed [x] stage checkbox')
  assert.ok(extractedSnippet.includes('TAIL_PROGRESS_ANCHOR_V32'), 'Must include Tail latest progress')

  // 3. Build a 115-turn transcript (> 6 L0 spans of 15 turns so coalesce.js synthesizes [Epoch L1] + 3 newest L0s!)
  const trFullPath = path.join(logsDir, 'transcript_full.jsonl')
  const trCompactPath = path.join(logsDir, 'transcript.jsonl')
  const steps = []
  let stepIdx = 1
  const totalTurns = 115

  for (let turn = 1; turn <= totalTurns; turn++) {
    let userMsg = `第 ${turn} 轮常规架构推进讨论与细节核对`
    if (turn === 5) userMsg = '严禁修改 dsh-context-compact 母本半个字节，必须保持 0 修改！'
    else if (turn === 12) userMsg = '是的'
    else if (turn === 25) userMsg = '好的好的'
    else if (turn === 110) userMsg = '把 shield-engine.mjs 加上状态机熔断器并跑一下测试'

    steps.push({
      step_index: stepIdx++,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(1795500000000 + turn * 10000).toISOString(),
      content: `<USER_REQUEST>${userMsg}</USER_REQUEST>`,
    })

    const toolCalls = []
    const toolResps = []

    if (turn === 20) {
      // Touch deleted staging file early on (should be stripped from Section 2!)
      const cid = `call_stg_${turn}`
      toolCalls.push({ id: cid, name: 'edit_file', arguments: JSON.stringify({ Path: deletedStagingFile, Target: 'a', Replacement: 'b' }) })
      toolResps.push({ id: cid, name: 'edit_file', output: 'Edited dead staging file.' })
    }
    if (turn === 95) {
      // Read-only file access -> should get [R] in Section 2
      const cid = `call_ro_${turn}`
      toolCalls.push({ id: cid, name: 'read_file', arguments: JSON.stringify({ Path: liveReadonlyFile }) })
      toolResps.push({ id: cid, name: 'read_file', output: '{"maxTokens":1200}' })
    }
    if (turn === 108) {
      // Write to liveEngineFile + update_steps checklist
      const cidW = `call_w_${turn}`
      toolCalls.push({
        id: cidW,
        name: 'edit_file',
        arguments: JSON.stringify({
          Path: liveEngineFile,
          Target: 'buildShieldV32()',
          Replacement: 'buildShieldV32() /* ANCHOR_V32_ENGINE */',
        }),
      })
      toolResps.push({ id: cidW, name: 'edit_file', output: 'Updated shield-engine.mjs' })

      const cidS = `call_steps_${turn}`
      toolCalls.push({
        id: cidS,
        name: 'update_steps',
        arguments: JSON.stringify({
          steps: [
            { title: 'Implement Epoch L1 top-pin', status: 'done' },
            { title: 'Wire Section 1.5 State-Machine Breaker', status: 'in_progress' },
            { title: 'Deploy v3.2 to production', status: 'pending' },
          ],
        }),
      })
      toolResps.push({ id: cidS, name: 'update_steps', output: 'OK' })
    }
    if (turn === 109) {
      // Passing test command after turn 108 write (resolves any turn <= 108 open question)
      const cidT = `call_test_${turn}`
      toolCalls.push({
        id: cidT,
        name: 'run_command',
        arguments: JSON.stringify({ CommandLine: 'node --test test/shield.test.mjs' }),
      })
      toolResps.push({
        id: cidT,
        name: 'run_command',
        output: 'Command exited with code 0.\nℹ tests 12\nℹ pass 12\nℹ fail 0\n',
      })
    }
    if (turn === 110) {
      // Failed test command at turn 110
      const cidF = `call_fail_${turn}`
      toolCalls.push({
        id: cidF,
        name: 'run_command',
        arguments: JSON.stringify({ CommandLine: 'node --test test/breaker.test.mjs' }),
      })
      toolResps.push({
        id: cidF,
        name: 'run_command',
        output: 'Command exited with code 1.\nERR_ASSERTION: expected breaker banner to render\nℹ pass 11\nℹ fail 1\n',
      })
    }
    if (turn === 111) {
      // Modify liveEngineFile at turn 111 WITHOUT running passing test afterwards -> triggers both 🚨 [未闭环报错 @turn:110] and ⚠️ [改后未验 @turn:111], plus [M @turn:111] in Section 2!
      const cidW2 = `call_w2_${turn}`
      toolCalls.push({
        id: cidW2,
        name: 'edit_file',
        arguments: JSON.stringify({
          Path: liveEngineFile,
          Target: 'return true',
          Replacement: 'return "STATE_MACHINE_V32_READY"',
        }),
      })
      toolResps.push({ id: cidW2, name: 'edit_file', output: 'Updated shield-engine.mjs at turn 111.' })
    }

    let asstReply = `已完成第 ${turn} 轮处理与架构对齐。`
    if (turn === 40) {
      asstReply += '\n要不要我现在把早期实验性的旧版方案落下去？'
    } else if (turn === 107) {
      // Within last 8 turns, but followed by turn 108 write & turn 109 passing test -> MUST be auto-resolved!
      asstReply += '\n要不要我现在开始动手写状态机护盾的第一版代码？'
    } else if (turn === 115) {
      // Final turn genuine unresolved question -> MUST be kept in openItems!
      asstReply += '\n状态机护盾已经就绪，要不要我现在直接执行生产热部署？'
    }

    steps.push({
      step_index: stepIdx++,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(1795500000000 + turn * 10000 + 2000).toISOString(),
      input_tokens: 410000,
      content: asstReply,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    })

    for (const tr of toolResps) {
      steps.push({
        step_index: stepIdx++,
        type: 'TOOL_RESPONSE',
        status: 'DONE',
        created_at: new Date(1795500000000 + turn * 10000 + 4000).toISOString(),
        tool_call_id: tr.id,
        name: tr.name,
        content: tr.output,
      })
    }
  }

  // Append a CHECKPOINT at the end
  const cpStepIdx = stepIdx++
  steps.push({
    step_index: cpStepIdx,
    type: 'CHECKPOINT',
    status: 'DONE',
    created_at: new Date(1795500000000 + 120 * 10000).toISOString(),
  })

  const jsonlContent = steps.map((s) => JSON.stringify(s)).join('\n') + '\n'
  fs.writeFileSync(trFullPath, jsonlContent, 'utf8')
  fs.writeFileSync(trCompactPath, jsonlContent, 'utf8')

  const env = { ...process.env, DSH_HOME: storeHome }
  const inj = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trCompactPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [wsDir],
    cwd: wsDir,
    checkpointIdx: cpStepIdx,
    checkpointLineStartOffset: Buffer.byteLength(jsonlContent, 'utf8'),
    lastConsumedHandoffId: null,
    env,
  })

  const msg = inj.systemMessage
  assert.ok(msg.includes('[AGY_COMPACT_HANDOFF_V1'), 'Must emit handoff v1 shield')

  // Assert Pillar 1: persisted handoff has [Epoch L1 turns:1..96], and under Candidate C (600-turn protected window, 115 <= 600)
  // rendered shield unpacks prebaked L1 into verbatim L0 chapters 1..96 while keeping L0 facetLine & 100% @span tags (0 lost)
  const rawHandoff = JSON.parse(fs.readFileSync(path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${convId}.json`), 'utf8'))
  assert.ok(rawHandoff.summaryBlocks.some((b) => String(b?.text || '').includes('[Epoch L1 turns:1..96')), 'Persisted handoff should still carry prebaked [Epoch L1 turns:1..96]')
  assert.ok(msg.includes('[Compact turns:1..8') && msg.includes('[Compact turns:89..96'), `Expected unpacked protected L0 chapters 1..96 in Section 1, got:\n${msg.slice(0, 1800)}`)
  assert.ok(msg.includes('[M: shield-engine.mjs@108,111'), `Expected L0 SpanFacetCard [M: shield-engine.mjs@108,111...] in Section 1, got:\n${msg.slice(0, 2500)}`)
  for (const tag of rawHandoff.recallTags) {
    assert.ok(msg.includes(tag), `Every compiled @span recallTag (${tag}) MUST be preserved in Section 1 (either inline or in Earlier recall anchors)!`)
  }

  // Assert Pillar 2: ## 1.5 State-Machine & Handover Ledger (breaker + update_steps + gitHead + 3-part handover note)
  assert.ok(msg.includes('## 1.5 会话状态机与阶段进度看板'), 'Must render Section 1.5 State-Machine Ledger')
  assert.ok(msg.includes('🚨 [未闭环报错 @turn:110]:') && msg.includes('ERR_ASSERTION'), `Expected unresolved error breaker at turn 110, got:\n${msg}`)
  assert.ok(msg.includes('⚠️ [改后未验 @turn:111]:') && msg.includes('shield-engine.mjs'), `Expected dirty-write breaker at turn 111 even after turn 110 failed command! got:\n${msg}`)
  assert.ok(msg.includes('🌿 [Git 基线]: main (9a8b7c6)'), `Expected zero-process .git/HEAD snapshot, got:\n${msg}`)
  assert.ok(msg.includes('- [x] Implement Epoch L1 top-pin') && msg.includes('- [▶] Wire Section 1.5 State-Machine Breaker'), 'Must render latest update_steps checklist')
  assert.ok(msg.includes('HEAD_RULE_ANCHOR_V32') && msg.includes('STAGE6_PENDING_ANCHOR') && msg.includes('TAIL_PROGRESS_ANCHOR_V32'), 'Section 1.5 must include Head + Middle checkboxes + Tail from >1200-char session_handover_note.md')

  // Verify breaker transitions to ✅ [最新验证] when a passing test runs at turn 112
  const cleanSm = builderMod.extractStateMachineFromTurns([
    ...rawHandoff.recentTurns,
    {
      turn: 116,
      user: '重跑测试',
      assistant: '测试全部通过',
      toolRecords: [
        {
          rawName: 'run_command',
          rawArgs: { CommandLine: 'node --test test/breaker.test.mjs' },
          hasResult: true,
          isError: false,
          resultDigest: 'Command exited with code 0.\nℹ pass 12\nℹ fail 0\n',
        },
      ],
    },
  ])
  assert.ok(
    cleanSm.breaker.some((b) => b.includes('✅ [最新验证 @turn:116]') && b.includes('pass 12 / fail 0')),
    `Expected breaker to transition to ✅ [最新验证 @turn:116], got: ${JSON.stringify(cleanSm.breaker)}`,
  )

  // Assert Pillar 3: salience purification (filler stripped, old/resolved questions dropped from openItems, final open question kept)
  const corrSection = (msg.split('### 关键纠正与约束')[1] || '').split('### 待办与未决事项')[0] || ''
  const openSection = (msg.split('### 待办与未决事项')[1] || '').split(/\n(?:### \[待回填原话槽|\[Compact-Recall-Digest|## 1\.5)/)[0] || ''
  assert.ok(corrSection.includes('严禁修改 dsh-context-compact 母本半个字节'), 'High-signal architectural constraint must be preserved in corrections')
  assert.equal(corrSection.includes('- 是的\n'), false, 'Pure filler "是的" must be stripped from corrections')
  assert.equal(corrSection.includes('- 好的好的\n'), false, 'Pure filler "好的好的" must be stripped from corrections')
  assert.equal(openSection.includes('早期实验性的旧版方案'), false, '40-turn-old assistant question must be dropped from openItems')
  assert.equal(openSection.includes('开始动手写状态机护盾的第一版代码'), false, 'Turn 107 question resolved by turn 108 write & turn 109 test must be auto-resolved')
  assert.ok(openSection.includes('状态机护盾已经就绪，要不要我现在直接执行生产热部署？'), 'Unresolved final-turn question must be kept in openItems')

  // Assert Pillar 4: Section 2 dead staging path stripped, brain active docs top-pinned, and [M @turn:111] / [R] tagged
  const sec2BodyT12 = (msg.split('## 2. ')[1] || '').split('\n\n## ')[0] || ''
  assert.equal(sec2BodyT12.includes('dead-staging.mjs'), false, 'Deleted .agy-v32-staging path must be stripped from Section 2')
  assert.ok(msg.includes(`\`${liveEngineFile}\` [M @turn:111]`), `Expected [M @turn:111] provenance on shield-engine.mjs in Section 2, got:\n${msg}`)
  assert.ok(msg.includes(`\`${liveReadonlyFile}\` [R]`), `Expected [R] provenance on readonly-config.json in Section 2, got:\n${msg}`)
  assert.ok(msg.includes(`\`${handoverNotePath}\``) && msg.includes(`\`${activeSpecPath}\``), 'Brain active handover note and spec doc must be top-pinned in Section 2')

  // Verify truncatedWindow: true omits local @turn: from breaker
  const truncSm = builderMod.extractStateMachineFromTurns(rawHandoff.recentTurns, { truncatedWindow: true })
  assert.equal(truncSm.breaker.some((b) => b.includes('@turn:')), false, 'truncatedWindow: true must omit local @turn: numbers from breaker')
})

// ============================================================================
// 13. T-13: v3.3 Shield Purifier Adapter & MCP In-Process Hot-Reload Guard
// ============================================================================
test('13. T-13: v3.3 Shield Purifier Adapter (L0 req/done synthesis & zero stale open, L1 non-empty buckets, standing corrections question/joke filter, 2200-char Iron Rules extraction & MCP hot-reload delegation)', async () => {
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)
  const { adaptL0SpanSummary, adaptL1EpochBlock, purifyStandingCorrections } = adapterMod

  // --- (1) adaptL0SpanSummary: req/done synthesis, 0 stale `open:`, 0 `dead-staging.mjs` leak & custom summary passthrough ---
  const rawAutoL0 = '[Compact turns:1..15 topics:shield-v3] fix: 补齐护盾净化逻辑 | open: 要不要我现在就帮你同步到生产目录？ [recall: @span:S1-45 turns:1..15]'
  const l0Turns = [
    { turn: 1, user: '是的', assistant: '收到，继续推进。' },
    {
      turn: 2,
      user: '「串门闲聊便签：哈哈 2333 随便聊聊」',
      assistant: '哈哈收到。',
    },
    {
      turn: 3,
      user: '请为 context-compact 补齐 L0/L1 护盾净化适配器并过滤临时文件',
      assistant: '开始编写适配器并清理 staging 路径引用。',
      toolRecords: [
        {
          rawName: 'edit_file',
          rawArgs: { Path: 'C:/work/workspace/.agy-v33-staging/context-compact/dead-staging.mjs' },
          isError: false,
        },
        {
          rawName: 'edit_file',
          rawArgs: { Path: 'C:/work/workspace/context-compact/scripts/auto-summary-adapter.mjs' },
          isError: false,
        },
      ],
    },
    {
      turn: 4,
      user: '跑一下全量单测确认无回归',
      assistant: '✅ 已完成护盾净化适配器落地，全部单测 12/12 PASS！\n要不要我现在立刻执行生产热部署？',
      toolRecords: [
        {
          rawName: 'run_command',
          rawArgs: { CommandLine: 'node --test test/context-compact-plugin.test.mjs' },
          isError: false,
          resultDigest: 'Command exited with code 0.\nℹ tests 12\nℹ pass 12\nℹ fail 0\n',
        },
      ],
    },
  ]
  const adaptedL0 = adaptL0SpanSummary({
    rawSummary: rawAutoL0,
    spanTurns: l0Turns,
    isCustomSummary: false,
    deadFileBasenames: new Set(['dead-staging.mjs']),
  })
  assert.ok(adaptedL0.startsWith('[Compact turns:1..15 topics:shield-v3]'), `Expected preserved [Compact ...] prefix, got: ${adaptedL0}`)
  assert.ok(adaptedL0.endsWith('[recall: @span:S1-45 turns:1..15]'), `Expected preserved [recall: ...] suffix, got: ${adaptedL0}`)
  assert.ok(adaptedL0.includes('req:') && adaptedL0.includes('done:'), `Expected synthesized req:/done: fields, got: ${adaptedL0}`)
  assert.ok(adaptedL0.includes('12/12 PASS'), `Expected 12/12 PASS completion signal in done:, got: ${adaptedL0}`)
  assert.ok(adaptedL0.includes('auto-summary-adapter.mjs'), `Expected live modified file in done:, got: ${adaptedL0}`)
  assert.equal(/\bopen\s*:/i.test(adaptedL0), false, `L0 summary must have 0 stale open: tails, got: ${adaptedL0}`)
  assert.equal(adaptedL0.includes('要不要我现在'), false, `L0 summary must strip assistant rhetorical question, got: ${adaptedL0}`)
  assert.equal(adaptedL0.includes('dead-staging.mjs'), false, `L0 summary must never leak dead-staging.mjs, got: ${adaptedL0}`)
  assert.equal(adaptedL0.includes('闲聊便签'), false, `L0 summary must filter banter text, got: ${adaptedL0}`)

  // Substring boundary protection: dead basename `staging.mjs` must NOT clobber `live-staging.mjs`
  const subBoundaryOut = adaptL0SpanSummary({
    rawSummary: '[Compact turns:1..2 topics:test] fix: 实现功能 | open: 要不要继续？',
    spanTurns: [{
      turn: 1,
      user: '实现功能',
      assistant: '✅ 已完成 live-staging.mjs 与 staging.mjs 改造！',
      toolRecords: [{ rawName: 'edit_file', rawArgs: { Path: '/ws/live-staging.mjs' }, hasResult: true, isError: false }],
    }],
    isCustomSummary: false,
    deadFileBasenames: new Set(['staging.mjs']),
  })
  assert.ok(subBoundaryOut.includes('live-staging.mjs') && !/(?<![A-Za-z0-9._-])staging\.mjs/.test(subBoundaryOut), `Expected live-staging.mjs preserved when deadFileBasenames has staging.mjs:\n${subBoundaryOut}`)

  // Custom summary passthrough (both explicit isCustomSummary=true and non-@auto custom text)
  const customWithColon = '[Compact turns:1..5] fix: custom preserved | open: keep verbatim for custom'
  assert.equal(
    adaptL0SpanSummary({ rawSummary: customWithColon, spanTurns: l0Turns, isCustomSummary: true }),
    customWithColon,
    'isCustomSummary=true must pass through rawSummary verbatim',
  )
  const customPlain = '自定义阶段摘要：围绕 realSessionFile.mjs 完成架构基线对齐 [recall: @span:S1-12]'
  assert.equal(
    adaptL0SpanSummary({ rawSummary: customPlain, spanTurns: l0Turns, isCustomSummary: false }),
    customPlain,
    'Non-@auto custom summary must pass through verbatim',
  )

  // --- (2) adaptL1EpochBlock: non-empty buckets with zero `（无）`, zero dead-staging leak & 100% recallTags preserved ---
  const l1AnchorTags = [
    '[recall: @span:S1-45 turns:1..15]',
    '[recall: @span:S46-90 turns:16..30]',
  ]
  const l1OldBlocks = [
    {
      fromTurn: 1,
      toTurn: 15,
      turns: '1..15',
      topics: ['shield-v3'],
      recallTag: l1AnchorTags[0],
      text: rawAutoL0,
      facets: {
        m: { 'dead-staging.mjs': [2], 'handoff-builder.mjs': [5, 11] },
        sym: ['adaptL0SpanSummary', 'extractSessionHandoverNoteSnippet'],
        anc: ['v3.3', 'dead-staging.mjs'],
      },
    },
    {
      fromTurn: 16,
      toTurn: 30,
      turns: '16..30',
      topics: ['mcp-hot'],
      recallTag: l1AnchorTags[1],
      text: '[Compact turns:16..30 topics:mcp-hot] fix: 实现热重载转发 | open: 要不要我现在重启进程？ [recall: @span:S46-90 turns:16..30]',
      facets: {
        m: { 'mcp-server.mjs': [20, 26] },
        sym: ['handleToolCall'],
        anc: ['?hot=1&rev='],
      },
    },
  ]
  const l1AllTurns = [
    { turn: 5, user: '严禁修改 dsh-context-compact 母本半个字节，必须保持零侵入！', assistant: '✅ 已严格遵循零母本修改红线。' },
    { turn: 11, user: '这测试没测出来？', assistant: '已复核测试覆盖率。' },
    { turn: 20, user: '实现 mcp-server.mjs 动态热重载且严禁二次监听 stdin', assistant: '✅ 已完成 mcp-server.mjs 热重载转发并验证 12/12 PASS！\n要不要我现在切生产？' },
  ]
  const adaptedL1 = adaptL1EpochBlock({
    oldHeadBlocks: l1OldBlocks,
    allTurns: l1AllTurns,
    mergedTurnsRange: '1..30',
    mergedTopics: ['shield-v3', 'mcp-hot'],
    mergedAnchorTags: l1AnchorTags,
    deadFileBasenames: new Set(['dead-staging.mjs']),
    maxChars: 1800,
  })
  assert.ok(adaptedL1.startsWith('[Epoch L1 turns:1..30 topics:shield-v3,mcp-hot]\n'), `Expected exact [Epoch L1] header, got:\n${adaptedL1}`)
  assert.ok(adaptedL1.includes('## 决定与纠正') && adaptedL1.includes('严禁修改 dsh-context-compact 母本半个字节'), `Expected populated ## 决定与纠正 bucket, got:\n${adaptedL1}`)
  assert.ok(adaptedL1.includes('## 锚点') && adaptedL1.includes('handoff-builder.mjs') && adaptedL1.includes('mcp-server.mjs'), `Expected populated ## 锚点 bucket, got:\n${adaptedL1}`)
  assert.ok(adaptedL1.includes('## 经过') && adaptedL1.includes('[T1..15]') && adaptedL1.includes('[T16..30]'), `Expected populated ## 经过 bucket, got:\n${adaptedL1}`)
  assert.equal(adaptedL1.includes('（无）'), false, `Epoch L1 must NEVER output （无） placeholder, got:\n${adaptedL1}`)
  assert.equal(adaptedL1.includes('## 未完成事项'), false, 'Empty bucket ## 未完成事项 must be omitted')
  assert.equal(adaptedL1.includes('dead-staging.mjs'), false, `Epoch L1 must NEVER leak dead-staging.mjs, got:\n${adaptedL1}`)
  assert.equal(/\bopen\s*:/i.test(adaptedL1), false, `Epoch L1 must have 0 stale open: tails, got:\n${adaptedL1}`)
  for (const tag of l1AnchorTags) {
    assert.ok(adaptedL1.includes(tag), `Epoch L1 must preserve every mergedAnchorTag (${tag}), got:\n${adaptedL1}`)
  }

  // Verify empty buckets are omitted cleanly without （无） when turns & facets are empty
  const sparseL1 = adaptL1EpochBlock({
    oldHeadBlocks: [{ turns: '1..5', text: '[Compact turns:1..5] fix: 初始化护盾骨架 | open: 继续吗？', recallTag: l1AnchorTags[0] }],
    allTurns: [],
    mergedTurnsRange: '1..5',
    mergedTopics: ['init'],
    mergedAnchorTags: [l1AnchorTags[0]],
  })
  assert.equal(sparseL1.includes('（无）'), false, 'Sparse L1 must never print （无）')
  assert.equal(sparseL1.includes('## 决定与纠正'), false, 'Empty ## 决定与纠正 bucket must be omitted')
  assert.equal(sparseL1.includes('## 锚点'), false, 'Empty ## 锚点 bucket must be omitted')
  assert.ok(sparseL1.includes('## 经过') && sparseL1.includes(l1AnchorTags[0]), 'Sparse L1 must retain non-empty ## 经过 and anchor tag')

  // --- (3) purifyStandingCorrections: drop pure questions & banter quotes, keep polite imperatives & short-session floor ---
  const purified = purifyStandingCorrections([
    '400k水位提醒怎么还在',
    '这测试没测出来？',
    '如果自动交接摘要不如手工文档，是不是也说明原压缩插件存在同样的问题？',
    '所以，现在明白为什么第二项校验结果和预期不符了么',
    '说起来，为什么这个模块的边界判断没有按预期触发？按设计文档说明，前置校验应该先拦截吗？边界兜底应该也是才对。',
    '「串门闲聊便签：哈哈 2333 随便聊聊」',
    '是的',
    '好的好的',
    '读400k上下文的文件，触发自动上下文压缩',
    '严禁修改 dsh-context-compact 母本半个字节',
    '把「A」默认改为「B」好不好？',
    '把输出目录改用绝对路径行不行？',
  ])
  assert.equal(purified.some((x) => x.includes('400k水位提醒怎么还在')), false, 'Pure question without rule must be dropped')
  assert.equal(purified.some((x) => x.includes('这测试没测出来')), false, 'Pure question ending with ？ must be dropped')
  assert.equal(purified.some((x) => x.includes('是不是也说明')), false, 'Rhetorical question must be dropped')
  assert.equal(purified.some((x) => x.includes('第二项校验结果和预期不符了么')), false, 'Colloquial rhetorical question ending with 么 must be dropped')
  assert.equal(purified.some((x) => x.includes('边界判断') || x.includes('应该先拦截吗')), false, 'Multi-sentence rhetorical reflection containing 应该先拦截吗 must be dropped')
  assert.equal(purified.some((x) => x.includes('闲聊便签') || x.includes('随便聊聊')), false, 'Cross-session banter quote must be dropped')
  assert.equal(purified.some((x) => x === '是的' || x === '好的好的' || x.includes('触发自动上下文压缩')), false, 'Pure filler & one-off trigger must be dropped')
  assert.ok(purified.includes('严禁修改 dsh-context-compact 母本半个字节'), 'Hard architectural constraint must be kept')
  assert.ok(purified.includes('把「A」默认改为「B」好不好？'), 'Polite imperative with quotes and ？ must be kept')
  assert.ok(purified.includes('把输出目录改用绝对路径行不行？'), 'Polite imperative without core-ban word must be kept')

  // Verify `.system_generated/steps` & `.system_generated/tasks` temp output paths are excluded by selectLivePrioritizedFiles
  const filteredFiles = builderMod.selectLivePrioritizedFiles([
    'C:\\work\\.agent\\antigravity\\brain\\conv-1\\.system_generated\\steps\\3257\\output.txt',
    'C:\\work\\.agent\\antigravity\\brain\\conv-1\\.system_generated\\tasks\\task-3184.log',
    'C:\\work\\.agent\\config\\plugins\\context-compact\\scripts\\auto-summary-adapter.mjs',
  ])
  assert.equal(filteredFiles.some((f) => f.includes('.system_generated')), false, '.system_generated temp output files must be excluded from Section 2')
  assert.equal(filteredFiles.some((f) => f.includes('auto-summary-adapter.mjs')), true, 'Production script must be retained in Section 2')

  // Short-session minKeep safeguard: even when all clean items appear in visibleL0Text, never screen empty
  const shortSessionItems = [
    '把输出格式统一改为 JSON 方便下游模块解析',
    '优先使用绝对路径加载本地测试夹具配置',
  ]
  const shortKept = purifyStandingCorrections(shortSessionItems, [], {
    visibleL0Text: `req: ${shortSessionItems.join(' ; ')} | done: 已落实`,
    minKeep: 3,
    maxKeep: 10,
  })
  assert.equal(shortKept.length, 2, `Short-session minKeep safeguard must keep both items rather than returning empty, got: ${JSON.stringify(shortKept)}`)
  assert.ok(shortKept.includes(shortSessionItems[0]) && shortKept.includes(shortSessionItems[1]))

  // --- (4) extractSessionHandoverNoteSnippet: v3.6 3200-char Iron-First (ZERO 150-char single-line clipping!) + 900-char compat ---
  const t13Dir = path.join(tmpRoot, 't13')
  const handoverDir = path.join(t13Dir, 'handover-heading')
  fs.mkdirSync(handoverDir, { recursive: true })
  const statusBanner350 = `- **当前水位与终态**: ${'当前会话已完成多轮跨模型压测与缓存水位对齐，正在推进最终交付阶段验收闭环；'.repeat(10)}`
  assert.ok(statusBanner350.length >= 350, `Fixture line 4 must be >= 350 chars, got ${statusBanner350.length}`)
  const handoverDoc = [
    '# 📜 跨压缩实时交接信 (v3.6 实测模型)',
    '- **会话**: conv-t13-v36',
    '- **分支**: main',
    statusBanner350,
    '## 🔒 用户核心铁律约定',
    '1. 铁律一：严禁修改母本半个字节（IRON_RULE_1_ANCHOR）。',
    '2. 铁律二：所有改造仅限独立 AGY 插件目录且插件备份统一存放在外部 plugin-backups 目录，绝不放在 config/plugins 下以免被 AGY 双重加载引发冲突，同时主力模型派发默认最高思考强度（IRON_RULE_2_ANCHOR · IRON_RULE_2_END_BAN）。',
    '3. 铁律三：100% 官方公开合规零封号风险，严禁使用未公开二进制字段与隐式拉起无头 agy.exe 刷请求，热重载绝不二次监听 stdin 且严禁在 injectSteps 中传入 metadata 字段（IRON_RULE_3_ANCHOR · IRON_RULE_3_END_BAN）。',
    '4. 铁律四：多模型打磨必问第一性原理防局部字数内卷，彻底避免强行截断导致二次读取与硬拦截报错重来（IRON_RULE_4_ANCHOR · IRON_RULE_4_END_BAN）。',
    '',
    '## 📊 历史背景归档',
    '早期背景长段落用于撑开总文档超过三千五百字预算：'.repeat(65),
    '',
    '## 📋 阶段进度看板',
    '- [x] Stage 1: 完成架构基线盘点',
    '- [x] Stage 2: 完成 L0 净化策略收敛',
    '- [x] Stage 3: 完成 L1 聚合去空桶设计',
    '- [x] Stage 4: 完成纠正列表问句剔除',
    '- [x] Stage 5: 完成戏谑句白名单保护',
    '- [x] Stage 6: 完成交接信铁律锚定提取',
    '- [x] Stage 7: 完成状态机 4200 字扩容',
    '- [x] Stage 8: 完成 MCP 热重载动态转发',
    '- [x] Stage 9: 完成多根 roots 桥接透传',
    '- [x] Stage 10: 完成 recallLoopGuard 跨版共享',
    '- [x] Stage 11: 完成切片 1 代码落地 (STAGE11_DONE_V33)',
    '- [ ] Stage 12: 正在执行 T-13 综合验收并全绿闭环 (STAGE12_PENDING_V33)',
    '',
    '## 📌 中段过渡说明',
    '中段补充长说明用于验证三段提取边界：'.repeat(45),
    '',
    '## 🚀 最新进展尾段',
    '当前最新进展：切片 1~2 均已就绪，等待 T-13 全绿交付（TAIL_PROGRESS_ANCHOR_V33）。',
  ].join('\n')
  assert.ok(handoverDoc.length > 3500 && handoverDoc.length <= 12000, `Fixture handover doc must sit in (3500, 12000], got ${handoverDoc.length}`)
  fs.writeFileSync(path.join(handoverDir, 'session_handover_note.md'), handoverDoc, 'utf8')

  const snipDefault12k = builderMod.extractSessionHandoverNoteSnippet(handoverDir)
  const snip900 = builderMod.extractSessionHandoverNoteSnippet(handoverDir, 900)
  // v3.7: <= 12,000 chars handover note passes through 100% verbatim without any trimming!
  assert.ok(snipDefault12k.length <= 12000 && snipDefault12k.length >= handoverDoc.length - 50, `Expected <=12000c verbatim passthrough, got ${snipDefault12k.length} vs doc ${handoverDoc.length}`)
  assert.ok(snip900.length <= 900, `Expected 900-char snippet <= 900, got ${snip900.length}`)
  // Under default 12,000-char budget, ALL 4 Iron Rules (>150 chars each!) + checkboxes + tail MUST pass through 100% verbatim!
  for (const anchor of [
    'IRON_RULE_1_ANCHOR',
    'IRON_RULE_2_ANCHOR',
    'IRON_RULE_2_END_BAN',
    'IRON_RULE_3_ANCHOR',
    'IRON_RULE_3_END_BAN',
    'IRON_RULE_4_ANCHOR',
    'IRON_RULE_4_END_BAN',
    'STAGE12_PENDING_V33',
    'STAGE11_DONE_V33',
    'TAIL_PROGRESS_ANCHOR_V33',
  ]) {
    assert.ok(snipDefault12k.includes(anchor), `[default-12000] Missing full verbatim anchor "${anchor}":\n${snipDefault12k}`)
  }
  assert.ok(snip900.includes('IRON_RULE_1_ANCHOR') && snip900.includes('STAGE12_PENDING_V33') && snip900.includes('TAIL_PROGRESS_ANCHOR_V33'), `[budget-900] Missing core anchors:\n${snip900}`)

  // v3.8.2: Default 20,000-char budget passes ~13,700-char handover doc verbatim; explicit 12,000-char budget triggers 3-part trimming
  const oversizedDir = path.join(t13Dir, 'handover-oversized-13k')
  fs.mkdirSync(oversizedDir, { recursive: true })
  const oversizedDoc = handoverDoc.replace(
    '早期背景长段落用于撑开总文档超过三千五百字预算：'.repeat(65),
    '早期超长背景归档段落用于撑开总文档超过一万三千字触发三段保底裁剪：'.repeat(350),
  )
  assert.ok(oversizedDoc.length > 13000 && oversizedDoc.length <= 20000, `Oversized fixture must sit in (13000, 20000], got ${oversizedDoc.length}`)
  fs.writeFileSync(path.join(oversizedDir, 'session_handover_note.md'), oversizedDoc, 'utf8')
  const snipOversizedDefault20k = builderMod.extractSessionHandoverNoteSnippet(oversizedDir)
  assert.ok(
    snipOversizedDefault20k.length <= 20000 && snipOversizedDefault20k.length >= oversizedDoc.length - 50,
    `Expected default 20,000-char budget to pass ~13.7k handover doc verbatim, got ${snipOversizedDefault20k.length} vs ${oversizedDoc.length}`,
  )
  const snipOversized12k = builderMod.extractSessionHandoverNoteSnippet(oversizedDir, 12000)
  assert.ok(snipOversized12k.length <= 12000 && snipOversized12k.length > 3000, `Expected oversized 3-part snippet in (3000, 12000], got ${snipOversized12k.length}`)
  for (const anchor of [
    'IRON_RULE_1_ANCHOR',
    'IRON_RULE_2_END_BAN',
    'IRON_RULE_3_END_BAN',
    'IRON_RULE_4_END_BAN',
    'STAGE11_DONE_V33',
    'STAGE12_PENDING_V33',
    'TAIL_PROGRESS_ANCHOR_V33',
  ]) {
    assert.ok(snipOversized12k.includes(anchor), `[oversized-12000] Missing preserved anchor "${anchor}" after 3-part trim!`)
  }

  // Also verify bullet-style `- **用户核心铁律约定**：` header works identically
  const bulletHandoverDir = path.join(t13Dir, 'handover-bullet')
  fs.mkdirSync(bulletHandoverDir, { recursive: true })
  fs.writeFileSync(
    path.join(bulletHandoverDir, 'session_handover_note.md'),
    handoverDoc.replace('## 🔒 用户核心铁律约定', '- **用户核心铁律约定**：'),
    'utf8',
  )
  const bulletSnipDefault = builderMod.extractSessionHandoverNoteSnippet(bulletHandoverDir)
  assert.ok(
    bulletSnipDefault.length <= 12000
      && bulletSnipDefault.includes('IRON_RULE_1_ANCHOR')
      && bulletSnipDefault.includes('IRON_RULE_2_END_BAN')
      && bulletSnipDefault.includes('IRON_RULE_3_END_BAN')
      && bulletSnipDefault.includes('IRON_RULE_4_END_BAN')
      && bulletSnipDefault.includes('TAIL_PROGRESS_ANCHOR_V33'),
    `Bullet-style 用户核心铁律约定 must also extract all 4 Iron Rules verbatim + tail under 12000 budget:\n${bulletSnipDefault}`,
  )

  // --- (5) mcp-server.mjs hot-reload guard: strict top-level imports, 0 duplicate stdio start, hostBridge ensureHostRoots & shared recallLoopGuard ---
  const mcpSrc = fs.readFileSync(MCP_SCRIPT, 'utf8')
  const mcpTopImports = [...mcpSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(mcpTopImports.sort(), ['node:readline', 'node:url'], 'mcp-server.mjs top-level static imports MUST remain strictly node:readline + node:url')

  const mcpStoreHome = path.join(t13Dir, 'dsh')
  const mcpWs = path.join(t13Dir, 'ws')
  fs.mkdirSync(mcpWs, { recursive: true })
  const hotConvId = 'conv-t13-hot-reload-guard'
  const hotDshSid = 'session-t13-hot-reload-guard'
  writeConvBinding(mcpStoreHome, hotConvId, hotDshSid, mcpWs)
  writeSessionArtifact(
    mcpStoreHome,
    'proj-t13-hot',
    hotDshSid,
    buildMultiStageSessionEvents(hotDshSid, mcpWs, { stageCount: 2 }),
    { compress: true },
  )

  const prevDshHome = process.env.DSH_HOME
  const prevLocalKbHome = process.env.LOCAL_KB_HOME
  const prevCompactRoot = process.env.DSH_CONTEXT_COMPACT_ROOT
  const stdinEndBefore = process.stdin.listenerCount('end')
  const stdioFlagBefore = Boolean(globalThis.__AGY_COMPACT_STDIO_STARTED__)

  try {
    process.env.DSH_HOME = mcpStoreHome
    process.env.LOCAL_KB_HOME = mcpStoreHome
    process.env.DSH_CONTEXT_COMPACT_ROOT = DSH_COMPACT_ROOT

    const mcpMain = await import(pathToFileURL(MCP_SCRIPT).href)
    const hotModA = await import(`${pathToFileURL(MCP_SCRIPT).href}?hot=1&rev=t13_unit_a`)
    const hotModB = await import(`${pathToFileURL(MCP_SCRIPT).href}?hot=1&rev=t13_unit_b`)
    const reloadCheck = await mcpMain.triggerHotReloadCheckForTest({ fakeBootMtimeMs: 1, resetState: true })

    assert.equal(reloadCheck.shouldReload, true, 'Older bootSelfMtimeMs must trigger hot reload detection')
    assert.equal(reloadCheck.reloaded, true, `Hot reload must succeed cleanly, error=${reloadCheck.error}`)
    assert.equal(reloadCheck.hotReloadCount, 1)
    assert.equal(typeof reloadCheck.loadedModule?.handleToolCall, 'function')
    assert.equal(reloadCheck.stdioStarted, false, 'Hot reload check must not start stdio server')
    assert.equal(Boolean(globalThis.__AGY_COMPACT_STDIO_STARTED__), stdioFlagBefore, 'Dynamic ?hot=1&rev=... import must NOT trigger startStdioServer()')
    assert.equal(process.stdin.listenerCount('end'), stdinEndBefore, 'Dynamic ?hot=1&rev=... import must NOT attach duplicate stdin listeners')

    const captured = []
    let ensureHostRootsCalls = 0
    const hostBridge = {
      send: (payload) => captured.push(payload),
      ensureHostRoots: async () => {
        ensureHostRootsCalls += 1
        return { status: 'ok', roots: [mcpWs] }
      },
      requestHost: async () => ({ ok: false, result: null, error: { message: 'unused' } }),
    }
    const callMsg = (reqId) => ({
      jsonrpc: '2.0',
      id: reqId,
      method: 'tools/call',
      params: {
        name: 'context_recall',
        arguments: { target: '@turn:1', query: 'anchor_stage_1' },
        _meta: {
          'antigravity.google/conversation_id': hotConvId,
          'antigravity.google/root_conversation_id': hotConvId,
        },
      },
    })

    // Call 1 via hotModA -> streak 1, inherits ensureHostRoots via hostBridge
    await hotModA.handleToolCall(callMsg(101), hostBridge)
    assert.equal(captured.length, 1, 'hotModA.handleToolCall must emit exactly 1 response (0 duplicates)')
    assert.equal(ensureHostRootsCalls, 1, 'hotModA must invoke hostBridge.ensureHostRoots')
    assert.notEqual(captured[0]?.result?.isError, true, `hotModA recall failed: ${JSON.stringify(captured[0])}`)
    assert.ok(String(captured[0]?.result?.content?.[0]?.text || '').includes('anchor_stage_1'), 'hotModA recall must return bound session content')

    // Call 2 via hotModB -> streak 2 in shared globalThis.__AGY_COMPACT_SHARED_STATE__.recallLoopGuard
    await hotModB.handleToolCall(callMsg(102), hostBridge)
    assert.equal(captured.length, 2)
    assert.equal(ensureHostRootsCalls, 2)
    assert.notEqual(captured[1]?.result?.isError, true, `hotModB 2nd call should pass: ${JSON.stringify(captured[1])}`)

    // Call 3 via triggerHotReloadCheckForTest's loadedModule -> streak 3 trips shared DSH_E_RECALL_LOOP!
    await reloadCheck.loadedModule.handleToolCall(callMsg(103), hostBridge)
    assert.equal(captured.length, 3)
    assert.equal(ensureHostRootsCalls, 3)
    assert.equal(captured[2]?.result?.isError, true, `3rd identical call across hot-reloaded modules must trip shared recallLoopGuard, got: ${JSON.stringify(captured[2])}`)
    assert.ok(
      String(captured[2]?.result?.content?.[0]?.text || '').includes('DSH_E_RECALL_LOOP'),
      `Expected shared DSH_E_RECALL_LOOP across hot-reloaded modules, got: ${JSON.stringify(captured[2])}`,
    )
  } finally {
    globalThis.__AGY_COMPACT_SHARED_STATE__?.recallLoopGuard?.delete?.(hotConvId)
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    if (prevLocalKbHome === undefined) delete process.env.LOCAL_KB_HOME
    else process.env.LOCAL_KB_HOME = prevLocalKbHome
    if (prevCompactRoot === undefined) delete process.env.DSH_CONTEXT_COMPACT_ROOT
    else process.env.DSH_CONTEXT_COMPACT_ROOT = prevCompactRoot
  }
})

// ============================================================================
// 14. T-14: v3.4/v3.6 Recall Routing (dual-layer Evolution Chain <=160c, non-destructive [Recall-Route-Hint] & >6000c direct @turn passthrough)
// ============================================================================

test('14. T-14: v3.4/v3.6 Recall Routing (dual-layer Evolution Chain <=160c & pure number[] turns, non-destructive [Recall-Route-Hint] & Tier-1 320c top snippet)', async () => {
  const vtMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'vendor-tokenizer.mjs')).href)
  const mcpMod = await import(pathToFileURL(MCP_SCRIPT).href)

  // (1) vendor-tokenizer.mjs evolutionChain: pure number[] turns + compactChain folding (>4 turns) + main filtered
  const events = [{ seq: 0, type: 'session/created', data: { header: { id: 'sess-t14', cwd: 'C:/ws' } } }]
  for (let t = 1; t <= 12; t++) {
    events.push({ seq: events.length, type: 'turn/start', data: { turn: t } })
    events.push({
      seq: events.length,
      type: 'user/message',
      data: { turn: t, content: [{ type: 'text', text: `第${t}轮更新 session_handover_note.md 与 main 入口` }] },
    })
    events.push({
      seq: events.length,
      type: 'assistant/message',
      data: {
        turn: t,
        message: {
          content: [
            { type: 'text', text: `第${t}轮已完成 async function main() { return ${t} } 更新` },
            { type: 'tool-call', id: `c_${t}`, name: 'edit_file', arguments: { Path: 'C:/ws/session_handover_note.md' } },
          ],
        },
      },
    })
    events.push({
      seq: events.length,
      type: 'tool/call',
      data: { turn: t, callId: `c_${t}`, name: 'edit_file', args: { Path: 'C:/ws/session_handover_note.md' } },
    })
    events.push({
      seq: events.length,
      type: 'tool/result',
      data: { turn: t, callId: `c_${t}`, name: 'edit_file', result: 'OK' },
    })
    events.push({ seq: events.length, type: 'turn/end', data: { turn: t } })
  }

  const idx = vtMod.buildCompactTurnIndex(events)
  const res = vtMod.searchCompactTurnIndex(idx, 'session_handover_note.md 更新', { maxSnippetChars: 130 })
  assert.ok(Array.isArray(res.evolutionChain) && res.evolutionChain.length >= 1, 'Expected evolutionChain entries')
  assert.equal(res.evolutionChain.some((e) => e.entity === 'main'), false, 'Generic symbol "main" must be excluded from evolutionChain')
  const handoverEvo = res.evolutionChain.find((e) => e.entity.includes('session_handover_note.md'))
  assert.ok(handoverEvo, 'Expected session_handover_note.md in evolutionChain')
  assert.ok(Array.isArray(handoverEvo.turns) && handoverEvo.turns.every((n) => typeof n === 'number' && Number.isFinite(n)), 'item.turns MUST remain pure number[] without "..." strings')
  assert.equal(handoverEvo.totalTurns, 12)
  assert.equal(handoverEvo.compactChain, '@turn:1 -> ... -> @turn:11 -> @turn:12')

  // (2) v3.6 applyRecallBurnGuard: ZERO destruction! 1~3 turn @turn passes cleanly even past 6500c; broad @span with hasMore=true preserves 100% of first screen + 3-line [Recall-Route-Hint]
  const largeTurnText = Array.from({ length: 80 }, (_, i) => `Turn #56 line ${i + 1}: 单点两轮完整原话直通免二次读取 ${'B'.repeat(60)}`).join('\n')
  assert.ok(largeTurnText.length > 6000, `Expected largeTurnText > 6000c, got ${largeTurnText.length}`)
  const directTurnPass = mcpMod.applyRecallBurnGuard(largeTurnText, {
    targetRaw: '@turn:55..56',
    isAgySubagent: false,
    hasMore: false,
    disableBurnGuard: false,
  })
  assert.equal(directTurnPass.intercepted, false, '1~3 turn @turn:55..56 MUST pass through directly without Burn-Guard interception')
  assert.equal(directTurnPass.routedHint, false, '1~3 turn @turn:55..56 MUST NOT append route hint')
  assert.equal(directTurnPass.text, largeTurnText, 'Direct small turn recall must NOT be truncated')

  const longArchiveText = Array.from({ length: 45 }, (_, i) => `Turn #${i + 1}: 历史长归档原文首屏内容 ${'A'.repeat(60)}`).join('\n')
  const hinted = mcpMod.applyRecallBurnGuard(longArchiveText, {
    targetRaw: '@span:S3-226',
    query: '插话消息',
    isAgySubagent: false,
    hasMore: true,
    nextLineRange: [46, 120],
    disableBurnGuard: false,
  })
  assert.equal(hinted.intercepted, false, 'v3.6 MUST NEVER destructively intercept/discard recalled content')
  assert.equal(hinted.routedHint, true, 'Broad @span with hasMore=true must append [Recall-Route-Hint]')
  assert.ok(hinted.text.startsWith(longArchiveText), 'Lossless first screen content MUST be 100% preserved verbatim before [Recall-Route-Hint]')
  assert.ok(hinted.text.includes('[Recall-Route-Hint:'), 'Must include [Recall-Route-Hint: footer')
  assert.ok(hinted.text.includes('invoke_subagent') && hinted.text.includes('Archive Memory Reader'), 'Must include invoke_subagent and Archive Memory Reader anchors')
  assert.ok(hinted.text.includes('【1. 主会话已知背景与消歧】') && hinted.text.includes('【3. 转述后的调查问题与返回契约】'), 'Must include compact Telegram-3 template')
  assert.ok(hinted.text.includes('transcript*.jsonl'), 'Must explicitly ban main-session read_file on transcript*.jsonl')
  assert.equal(hinted.text.includes('[Recall-Burn-Guard:'), false, 'Legacy destructive [Recall-Burn-Guard: must be removed')

  // (3) Live stdio MCP E2E verification:
  //     - @search Top-1/Top-2 hit preserves up to 280c full snippet (not clipped at 130c) and [Evolution Chain] <= 160c
  //     - Main session direct `@turn:1..2` (2600..4600 chars) passes through with ZERO Burn-Guard and ZERO 2000c cap truncation
  //     - Main session full 15-turn `@span` (>2400 chars) still trips Burn-Guard fuse
  const t14StoreHome = path.join(tmpRoot, 't14-dsh')
  const t14Ws = path.join(tmpRoot, 't14-ws')
  fs.mkdirSync(t14Ws, { recursive: true })
  const t14ConvId = 'conv-t14-e2e-smart-routing'
  const t14DshSid = `session-agy-${t14ConvId}`
  writeConvBinding(t14StoreHome, t14ConvId, t14DshSid, t14Ws)

  const longVerdictSentence = `【📢 来自相邻会话的跨会话状态巡检播报】收到进度同步通知：当前工作区已完成 479 次工具调用与 1222 步状态迁移，离线队列里的 18 项批处理任务正在平稳收敛，附带完整尾注校验锚点 FULL_TOP_HIT_TAIL_ANCHOR_280C`
  const e2eEvents = [{ seq: 0, type: 'session/created', data: { header: { id: t14DshSid, cwd: t14Ws } } }]
  for (let t = 1; t <= 10; t++) {
    e2eEvents.push({ seq: e2eEvents.length, type: 'turn/start', data: { turn: t } })
    e2eEvents.push({
      seq: e2eEvents.length,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        turn: t,
        content: [{ type: 'text', text: t === 1 ? '第一条跨会话插话消息是给谁发的什么？' : `第${t}轮常规推进与长文本填充 ${'X'.repeat(110)}` }],
      },
    })
    e2eEvents.push({
      seq: e2eEvents.length,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: t,
        message: {
          content: [
            {
              type: 'text',
              text: t === 1
                ? `${longVerdictSentence}\n${'补充单轮完整上下文细节防二次读取_'.repeat(65)}DIRECT_TURN_FULL_TAIL_MARKER_T1`
                : `第${t}轮完成 session_handover_note.md 归档更新 ${'Y'.repeat(160)}`,
            },
            { type: 'tool-call', id: `e2e_c_${t}`, name: 'edit_file', arguments: { Path: path.join(t14Ws, 'session_handover_note.md') } },
          ],
        },
      },
    })
    e2eEvents.push({
      seq: e2eEvents.length,
      type: 'tool/call',
      data: { turn: t, callId: `e2e_c_${t}`, name: 'edit_file', args: { Path: path.join(t14Ws, 'session_handover_note.md') } },
    })
    e2eEvents.push({
      seq: e2eEvents.length,
      type: 'tool/result',
      data: { turn: t, callId: `e2e_c_${t}`, name: 'edit_file', result: 'OK' },
    })
    e2eEvents.push({ seq: e2eEvents.length, type: 'turn/end', data: { turn: t } })
  }
  writeSessionArtifact(t14StoreHome, 'proj-t14', t14DshSid, e2eEvents, { compress: true })

  const client = new CompactMcpTestClient(t14StoreHome, {
    supportsRoots: true,
    roots: [pathToFileURL(t14Ws).href],
  })
  try {
    await client.handshake()
    const mainMeta = {
      'antigravity.google/conversation_id': t14ConvId,
      'antigravity.google/root_conversation_id': t14ConvId,
    }

    // (3a) @search Top-1 hit preserves FULL_TOP_HIT_TAIL_ANCHOR_280C (>150 chars into assistant message) & Evolution Chain <= 160c
    const searchRes = await client.callTool('context_recall', { target: '@search', query: '第一条跨会话插话消息 巡检播报' }, mainMeta)
    assert.equal(searchRes.isError, false, `@search failed: ${searchRes.text}`)
    assert.ok(
      searchRes.text.includes('FULL_TOP_HIT_TAIL_ANCHOR_280C'),
      `Top-1 @search hit must preserve up to 280c full snippet so single-point queries close in 1 call without re-read, got:\n${searchRes.text}`,
    )
    const evoLine = searchRes.text.split(/\r?\n/).find((l) => l.startsWith('[Evolution Chain]')) || ''
    assert.ok(evoLine.length > 0 && evoLine.length <= 160, `Expected [Evolution Chain] line <= 160 chars, got (${evoLine.length}): ${evoLine}`)

    // (3b) Direct 1~2 turn `@turn:1..2` (>2200 chars, <=4800 chars) on main session passes through with ZERO interception and ZERO truncation
    const turn12Res = await client.callTool('context_recall', { target: '@turn:1..2' }, mainMeta)
    assert.equal(turn12Res.isError, false, `@turn:1..2 failed: ${turn12Res.text}`)
    assert.equal(turn12Res.text.includes('[Recall-Burn-Guard:'), false, 'Direct @turn:1..2 <= 4800c must NOT be blocked by Burn-Guard')
    assert.equal(turn12Res.text.includes('...[已截断]...'), false, 'Direct @turn:1..2 <= 4800c must NOT be truncated at 2000c')
    assert.ok(turn12Res.text.includes('DIRECT_TURN_FULL_TAIL_MARKER_T1'), `Direct @turn:1..2 must preserve tail content past 2000 chars, got len=${turn12Res.text.length}`)
  } finally {
    await client.close()
  }
})

// ============================================================================
// 15. T-15: v3.6 Anti-Truncation, Zero-Retry, Tier-1 Rigid 320c Floor, L0/L1 Anchors, 4-Layer Anti-Snooping & Rule A Panic Fix
// ============================================================================

test('15. T-15: v3.6 Tier-1 320c rigid floor (6+2 stress), >6500c direct @turn passthrough, L0/L1 anchors, 4-layer anti-snooping & Rule A F-2 panic fix', async () => {
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)

  // (1) L0 Anchor-First: 260-char prose MUST NOT push off `修改 target-engine.mjs` or `验证 pass 14 / fail 0`
  const longL0 = adapterMod.adaptL0SpanSummary({
    rawSummary: '[Compact turns:1..5 topics:v36] fix: 升级护盾 | open: 要不要继续？ [recall: @span:S1-20 turns:1..5]',
    spanTurns: [{
      turn: 1,
      user: '请彻底移除不合理的截断逻辑并锁定锚点',
      assistant: `✅ 已完成核心改造：${'详细排查并修复了多处历史截断和量纲错配问题，确保长回复尾部结论与关键修改文件完整无损保留。'.repeat(5)}`,
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: 'C:/ws/context-compact/scripts/target-engine.mjs' }, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'node --test' }, isError: false, resultDigest: 'Command exited with code 0.\nℹ pass 14\nℹ fail 0\n' },
      ],
    }],
    isCustomSummary: false,
  })
  assert.ok(longL0.includes('target-engine.mjs'), `L0 Anchor-First must lock modified file, got: ${longL0}`)
  assert.ok(longL0.includes('14/14 PASS'), `L0 Anchor-First must lock test pass digest, got: ${longL0}`)

  // (2) L1 `## 经过` unclipped `(module)` label prefix on `[T...]` lines
  const l1WithModules = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: [
      {
        fromTurn: 1,
        toTurn: 15,
        turns: '1..15',
        topics: ['agy-400k'],
        recallTag: '[recall: @span:S1-30 turns:1..15]',
        text: '[Compact turns:1..15] fix: 冲线完赛',
        facets: { m: { 'context-monitor/billing.js': [4, 8] } },
      },
      {
        fromTurn: 16,
        toTurn: 30,
        turns: '16..30',
        topics: ['agy-400k'],
        recallTag: '[recall: @span:S31-60 turns:16..30]',
        text: '[Compact turns:16..30] fix: 跑通全绿',
        facets: { m: { 'relay-dispatch/scripts/mcp-server.mjs': [20, 25] } },
      },
    ],
    allTurns: [
      { turn: 4, user: '升级计费面板', assistant: '一把极限冲线完赛！' },
      { turn: 20, user: '升级派发桥', assistant: '全绿收官！' },
    ],
    mergedTurnsRange: '1..30',
    mergedTopics: ['v36'],
    mergedAnchorTags: ['[recall: @span:S1-30 turns:1..15]', '[recall: @span:S31-60 turns:16..30]'],
  })
  assert.ok(l1WithModules.includes('[T1..15] (context-monitor)'), `L1 must attach (context-monitor) module tag, got:\n${l1WithModules}`)
  assert.ok(l1WithModules.includes('[T16..30] (relay-dispatch)'), `L1 must attach (relay-dispatch) module tag, got:\n${l1WithModules}`)

  // (3) Live stdio MCP E2E: 6+2 full 8-slot @search Tier-1 320c rigid floor + >6500c @turn:1..3 zero-truncation + tools/list anti-snooping
  const storeHome = path.join(tmpRoot, 't15-dsh')
  const ws = path.join(tmpRoot, 't15-ws')
  fs.mkdirSync(ws, { recursive: true })
  const convId = 'conv-t15-v36-e2e'
  const dshSid = `session-agy-${convId}`
  writeConvBinding(storeHome, convId, dshSid, ws)

  const fileA = path.join(ws, 'alpha-core.mjs')
  const fileB = path.join(ws, 'beta-router.mjs')
  const events = [{ seq: 0, type: 'session/created', data: { header: { id: dshSid, cwd: ws } } }]
  const addTurn = (t, uText, aText, editPath = '') => {
    events.push({ seq: events.length, type: 'turn/start', data: { turn: t } })
    events.push({ seq: events.length, type: 'user/message', surfaceOp: 'append', data: { turn: t, content: [{ type: 'text', text: uText }] } })
    events.push({
      seq: events.length,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: t,
        message: {
          content: [
            { type: 'text', text: aText },
            ...(editPath ? [{ type: 'tool-call', id: `c15_${t}`, name: 'edit_file', arguments: { Path: editPath } }] : []),
          ],
        },
      },
    })
    if (editPath) {
      events.push({ seq: events.length, type: 'tool/call', data: { turn: t, callId: `c15_${t}`, name: 'edit_file', args: { Path: editPath } } })
      events.push({ seq: events.length, type: 'tool/result', data: { turn: t, callId: `c15_${t}`, name: 'edit_file', result: 'OK' } })
    }
    events.push({ seq: events.length, type: 'turn/end', data: { turn: t } })
  }

  // Turns 1..3: rich long turns (>6500 chars total) + early superseded writes to alpha-core.mjs & beta-router.mjs
  for (let t = 1; t <= 6; t++) {
    const targetFile = t % 2 === 1 ? fileA : fileB
    const longPad = t <= 3 ? `\n${`第${t}轮超长无损直通验证段落_`.repeat(150)}DIRECT_T${t}_PAST_6500C_MARKER` : ''
    addTurn(
      t,
      `第${t}轮：重构量子缓存网关 v36_stress_token 旧方案 ${t}`,
      `第${t}轮量子缓存网关 v36_stress_token 旧版实现完成 ${'旧版冗余细节说明'.repeat(28)}${longPad}`,
      targetFile,
    )
  }
  // Turn 7: Non-superseded Top hit with 285-char snippet tail marker
  addTurn(
    7,
    '核对量子缓存网关 v36_stress_token 最终架构总览',
    `量子缓存网关 v36_stress_token 终极架构总览：零报错重来、零语义腰斩、四层防偷读、Tier-1 刚性保底 320 字符摘要完整呈现绝不被过时旧账反向饿死，端到端一枪闭环确认 TOP_TIER1_320C_TAIL_OK`,
  )
  // Turns 8 & 9: Pronoun-only latest writes to fileA & fileB -> promoted into companion slots (idx 6 & 7)!
  addTurn(
    8,
    '不对，把这个文件改成最终版 A',
    `已将该核心文件彻底重构为终态无锁实现，所有边界和零截断校验全部通过，确认尾部锚点必须完整保留绝不被前排旧账饿成零字 COMPANION_LATEST_A_320C_OK`,
    fileA,
  )
  addTurn(
    9,
    '顺手把另一个路由也改成最终版 B',
    `已同步将该路由模块升级为终态分级直通实现，确认最新伴随槽的完整尾部结论绝不被前排过时旧账挤空 COMPANION_LATEST_B_320C_OK`,
    fileB,
  )
  writeSessionArtifact(storeHome, 'proj-t15', dshSid, events, { compress: true })

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    const { listRes } = await client.handshake()
    const toolDesc = String(listRes.result?.tools?.[0]?.description || '')
    assert.ok(toolDesc.includes('transcript*.jsonl'), `Layer 4 MCP tool description must ban transcript*.jsonl, got: ${toolDesc}`)

    const mainMeta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (3a) 6+2 full 8-slot @search: Tier-1 Top hit + BOTH [★ LATEST_WRITE] companions keep full <=320c snippets (0 starvation!)
    const searchRes = await client.callTool('context_recall', { target: '@search', query: '量子缓存网关 v36_stress_token' }, mainMeta)
    assert.equal(searchRes.isError, false, `@search failed: ${searchRes.text}`)
    assert.ok(searchRes.text.includes('TOP_TIER1_320C_TAIL_OK'), `Tier-1 Top hit must keep full <=320c tail:\n${searchRes.text}`)
    assert.ok(searchRes.text.includes('COMPANION_LATEST_A_320C_OK'), `Companion [★ LATEST_WRITE] A must NOT be starved by old [⚠️ LATER_MODIFIED] hits:\n${searchRes.text}`)
    assert.ok(searchRes.text.includes('COMPANION_LATEST_B_320C_OK'), `Companion [★ LATEST_WRITE] B must NOT be starved by old [⚠️ LATER_MODIFIED] hits:\n${searchRes.text}`)

    // (3b) Direct `@turn:1..3` (>6500 chars) passes through 100% verbatim with 0 interception & 0 capRecallText mid-slicing!
    const turn13 = await client.callTool('context_recall', { target: '@turn:1..3' }, mainMeta)
    assert.equal(turn13.isError, false, `@turn:1..3 failed: ${turn13.text}`)
    assert.ok(turn13.text.length > 6500, `Expected @turn:1..3 lossless output > 6500 chars, got ${turn13.text.length}`)
    assert.equal(turn13.text.includes('[Recall-Burn-Guard:'), false)
    assert.equal(turn13.text.includes('...[已截断]...'), false)
    assert.ok(turn13.text.includes('DIRECT_T1_PAST_6500C_MARKER') && turn13.text.includes('DIRECT_T3_PAST_6500C_MARKER'))

    // (3c) Broad >3-turn `@turn:1..6` exceeding 3,000 tokens (hasMore=true) returns lossless line-aligned first screen + [Recall-Route-Hint] footer (0 destruction!)
    const turn16 = await client.callTool('context_recall', { target: '@turn:1..6' }, mainMeta)
    assert.equal(turn16.isError, false, `@turn:1..6 failed: ${turn16.text}`)
    assert.equal(turn16.text.includes('[Recall-Burn-Guard:'), false, 'Broad recall must NEVER return destructive [Recall-Burn-Guard:')
    assert.equal(turn16.text.includes('...[已截断]...'), false, 'Broad recall must NEVER mid-slice with capRecallText')
    assert.ok(turn16.text.includes('DIRECT_T1_PAST_6500C_MARKER'), 'Broad recall must preserve lossless first screen intact')
    assert.ok(turn16.text.includes('[Recall-Route-Hint:') && turn16.text.includes('transcript*.jsonl'), `Multi-page broad recall (hasMore=true) must append [Recall-Route-Hint] + transcript*.jsonl ban, got tail:\n${turn16.text.slice(-500)}`)
  } finally {
    await client.close()
  }

  // (4) Rule A Cold-Start (>=300s idle & >=40k tokens) F-2 Panic-Free Regression: silently pre-archives & returns strictly {} (0 metadata!)
  const coldStore = path.join(tmpRoot, 't15-cold-store')
  const coldPluginData = path.join(tmpRoot, 't15-cold-data')
  const coldArtifacts = path.join(tmpRoot, 't15-cold-art')
  fs.mkdirSync(coldArtifacts, { recursive: true })
  const coldConv = 'conv-t15-cold-start-f2'
  const coldTr = path.join(tmpRoot, 't15-cold-tr.jsonl')
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  fs.writeFileSync(
    coldTr,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: tenMinAgo, content: '<USER_REQUEST>\n冷启动测试密文 COLD_START_F2_SAFE\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: tenMinAgo, input_tokens: 15000, cache_read_tokens: 80000, content: '已记录 COLD_START_F2_SAFE' }),
    ].join('\n') + '\n',
    'utf8',
  )
  // First call records lastPlannerTimeMs (10 min ago) + 95k tokens
  const cold1 = runPreInvocation({
    conversationId: coldConv,
    transcriptPath: coldTr,
    artifactDirectoryPath: coldArtifacts,
    lastUserInput: 'hello',
    workspacePaths: [ws],
  }, { storeHome: coldStore, pluginData: coldPluginData })
  assert.deepEqual(cold1.json, {})

  // Second call on idle pre-CHECKPOINT transcript MUST return strictly {} (zero metadata.user_markdown) and NOT pre-archive in hook-pre-invocation (retired in Stage 38 §5.3)
  const cold2 = runPreInvocation({
    conversationId: coldConv,
    transcriptPath: coldTr,
    artifactDirectoryPath: coldArtifacts,
    lastUserInput: 'idle return',
    workspacePaths: [ws],
  }, { storeHome: coldStore, pluginData: coldPluginData })
  assert.deepEqual(cold2.json, {}, `Idle PreInvocation MUST return strictly {} (ZERO metadata.user_markdown to prevent Go scrubMessage panic!), got: ${cold2.stdout}`)
  assert.equal(
    fs.existsSync(path.join(coldStore, 'antigravity-sessions', 'handoffs', `handoff-${coldConv}.json`)),
    false,
    'Stage 38 §5.3 retired 300s Rule A pre-archival from hook-pre-invocation.mjs (cold archival moved to dsh-context-compact 600s Rule A-indexed-cold)',
  )
})

// ============================================================================
// 16. T-16: v3.7 Main-Model Origin Protection, Capture Point ②, Issues 5/6/7/8 & 36k Structured Slot Degradation
// ============================================================================

test('16. T-16: v3.7 main-model origin protection, Capture Point ②, Issue 5/6/7/8 & 36k structured slot degradation', async () => {
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)
  const t16Dir = path.join(tmpRoot, 't16-v37')
  const storeHome = path.join(t16Dir, 'dsh')
  const ws = path.join(t16Dir, 'ws')
  const brainParent = path.join(t16Dir, 'brain')
  const oldConvId = 'conv-t16-old-sibling'
  const newConvId = 'conv-t16-new-active'
  const dshSid = 'session-t16-real-dsh'
  const oldBrainDir = path.join(brainParent, oldConvId)
  const newBrainDir = path.join(brainParent, newConvId)
  const logsDir = path.join(newBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(oldBrainDir, { recursive: true })
  fs.mkdirSync(logsDir, { recursive: true })

  // (1) auto-summary-adapter: origin:main / origin:mixed protection + noise stripping + L1 720c main prose top-pin
  const mainL0 = '[Compact turns:1..5 topics:v37 origin:main] 主模型原创总结：req: 保持原文不被切分；done: 保留完整多行架构决策 MAIN_PROSE_INTACT_V37 [recall: @span:S1-10 turns:1..5]'
  assert.equal(
    adapterMod.adaptL0SpanSummary({ rawSummary: mainL0, spanTurns: [{ turn: 1, user: 'x', assistant: 'y' }], isCustomSummary: false }),
    mainL0,
    'origin:main L0 summary must pass through verbatim without rewriting',
  )
  // v3.8.2: Oversized > 1200c origin:main with dead staging file:
  // - Default (no maxChars): zero-truncation passthrough (> 1200c) while scrubbing dead-staging.mjs and keeping header + [recall: ...]
  // - Explicit maxChars: 1200: still clips to <= 1200c preserving [Compact ...] header + [recall: ...] tail
  const oversizedMainL0 = `[Compact turns:1..5 topics:v37 origin:main] 主模型超长总结涉及 dead-staging.mjs：${'完整架构讨论细节与关键决策_'.repeat(100)}MAIN_L0_FULL_TAIL_V382 [recall: @span:S1-10 turns:1..5]`
  const unclippedMainL0 = adapterMod.adaptL0SpanSummary({
    rawSummary: oversizedMainL0,
    spanTurns: [],
    isCustomSummary: false,
    deadFileBasenames: new Set(['dead-staging.mjs']),
  })
  assert.ok(unclippedMainL0.length > 1200, `Default origin:main without maxChars must pass through zero-truncation (> 1200c), got ${unclippedMainL0.length}`)
  assert.ok(unclippedMainL0.includes('MAIN_L0_FULL_TAIL_V382'), 'Default origin:main must preserve full prose tail')
  assert.ok(unclippedMainL0.startsWith('[Compact turns:1..5 topics:v37 origin:main]'), 'Default origin:main must preserve leading [Compact ...] header')
  assert.ok(unclippedMainL0.endsWith('[recall: @span:S1-10 turns:1..5]'), 'Default origin:main must preserve trailing [recall: ...] tag')
  assert.equal(unclippedMainL0.includes('dead-staging.mjs'), false, 'Default origin:main must NEVER leak dead-staging.mjs')

  const clippedMainL0 = adapterMod.adaptL0SpanSummary({
    rawSummary: oversizedMainL0,
    spanTurns: [],
    isCustomSummary: false,
    deadFileBasenames: new Set(['dead-staging.mjs']),
    maxChars: 1200,
  })
  assert.ok(clippedMainL0.length <= 1200, `Explicit maxChars: 1200 origin:main must be clipped to <= 1200c, got ${clippedMainL0.length}`)
  assert.ok(clippedMainL0.startsWith('[Compact turns:1..5 topics:v37 origin:main]'), 'Clipped origin:main must preserve leading [Compact ...] header')
  assert.ok(clippedMainL0.endsWith('[recall: @span:S1-10 turns:1..5]'), 'Clipped origin:main must preserve trailing [recall: ...] tag')
  assert.equal(clippedMainL0.includes('dead-staging.mjs'), false, 'Clipped origin:main must NEVER leak dead-staging.mjs by falling back to rawSummary')
  const noiseClean = adapterMod.purifyStandingCorrections([
    'The following workspace instructions may be relevant to your task',
    'Current DSH file policy: danger-full-access',
    'Approval prompts are disabled in this session',
    '改文件/验证→relay_dispatch',
    'Delegated task metadata:\nwriteScope: ["a"]\nDo not write outside writeScope.',
    '<system-reminder>injected noise</system-reminder>',
    '```js\nconst code = "should not leak";\n```',
    '你觉得怎么样？想歇会儿吗？',
    '严禁压缩摘要绕过主模型并丢失原生语义锚点',
  ])
  assert.deepEqual(noiseClean, ['严禁压缩摘要绕过主模型并丢失原生语义锚点'])

  const l1Main = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: [
      { turns: '1..5', origin: 'auto', text: '[Compact turns:1..5 origin:auto] [Auto T1..5] ask: 机械任务 | concl: 机械完成 [recall: @span:S1-10]', recallTag: '[recall: @span:S1-10]' },
      { turns: '6..10', origin: 'main', text: `[Compact turns:6..10 origin:main] 主模型关键总结：保留 req: 与 done: 原文语义且长度突破 250 字上限：${'核心决策细节与架构依据_'.repeat(24)}MAIN_L1_TAIL_OK [recall: @span:S11-20]`, recallTag: '[recall: @span:S11-20]' },
    ],
    allTurns: [],
    mergedTurnsRange: '1..10',
    mergedTopics: ['v37'],
    mergedAnchorTags: ['[recall: @span:S1-10]', '[recall: @span:S11-20]'],
  })
  assert.ok(l1Main.includes('MAIN_L1_TAIL_OK'), `L1 origin:main prose up to 720c must stay intact without 180c hard cap:\n${l1Main}`)
  assert.ok(l1Main.indexOf('[T1..5]') < l1Main.indexOf('[T6..10]'), 'L1 narrative must preserve chronological turn order while reserving budget for origin:main first')

  // (2) Issue 7: extractTaskNotificationsFromStep + .md skip before lastWriteOpSeq + async test completion resolution
  const notifStep = {
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\n继续推进\n</USER_REQUEST>\n<task-notification><task-id>bg-test-1</task-id><status>completed</status><output>ℹ pass 25\nℹ fail 0</output></task-notification>',
  }
  const parsedNotifs = builderMod.extractTaskNotificationsFromStep(notifStep)
  assert.equal(parsedNotifs.length, 1)
  assert.equal(parsedNotifs[0].taskId, 'bg-test-1')
  assert.equal(parsedNotifs[0].status, 'completed')

  const smAfterBgAndMd = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '修改代码',
      assistant: '已修改',
      toolRecords: [{ rawName: 'edit', rawArgs: { Path: path.join(ws, 'core.mjs') }, hasResult: true, isError: false }],
    },
    {
      turn: 2,
      user: '更新交接文档',
      assistant: '后台测试通过并更新了交接文档',
      taskNotifications: [{ taskId: 'bg-test-1', status: 'completed', output: 'Command exited with code 0.\nℹ pass 25\nℹ fail 0' }],
      toolRecords: [{ rawName: 'write', rawArgs: { Path: path.join(newBrainDir, 'session_handover_note.md') }, hasResult: true, isError: false }],
    },
  ])
  assert.equal(smAfterBgAndMd.breaker.some((b) => b.includes('改后未验')), false, 'Async completed pass + .md doc edit must NOT trigger false 改后未验!')
  assert.ok(smAfterBgAndMd.breaker.some((b) => b.includes('✅ [最新验证 @turn:2]') && b.includes('pass 25 / fail 0')), `Expected verified banner from async task-notification, got: ${JSON.stringify(smAfterBgAndMd.breaker)}`)

  // (3) Issue 8: Cross-conversationId sibling handover note sync + Capture Point ② + Issue 5/6 auto-L1 + Issue 8 recentTurns merge
  writeConvBinding(storeHome, oldConvId, dshSid, ws)
  writeConvBinding(storeHome, newConvId, dshSid, ws)
  fs.writeFileSync(path.join(oldBrainDir, 'session_handover_note.md'), '# 📜 跨会话同步交接信\n- SIBLING_HANDOVER_SYNC_V37_OK\n', 'utf8')

  const trPath = path.join(logsDir, 'transcript_full.jsonl')
  const preStageLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-26T12:00:00Z', content: '<USER_REQUEST>\n第7轮：锚点对话\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '第7轮回复' }),
  ].join('\n') + '\n'
  const stagedOffset = Buffer.byteLength(preStageLines, 'utf8')
  const postStageLines = [
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-26T12:01:00Z', content: '<USER_REQUEST>\n第8轮：压缩前增量提问 DELTA_TURN_V37\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '第8轮增量回复 DELTA_REPLY_V37' }),
  ].join('\n') + '\n'
  const cpOffset = Buffer.byteLength(preStageLines + postStageLines, 'utf8')
  const cpLine = JSON.stringify({
    step_index: 10,
    type: 'CHECKPOINT',
    status: 'DONE',
    summary: '<CONTEXT_SUMMARY>\n1. Task Overview: CAPTURE_POINT_2_MAIN_SUMMARY_V37\n</CONTEXT_SUMMARY>',
  }) + '\n'
  fs.writeFileSync(trPath, preStageLines + postStageLines + cpLine, 'utf8')

  // Seed 7 L0 summaryBlocks (> 6 triggers auto [Epoch L1] folding in hasFreshHandoff!) including an origin:main block
  const summaryBlocks = Array.from({ length: 7 }, (_, i) => ({
    level: 'L0',
    turns: `${i + 1}`,
    topics: ['v37'],
    origin: i === 6 ? 'main' : 'auto',
    recallTag: `[recall: @span:S${i * 2 + 1}-${i * 2 + 2} turns:${i + 1}]`,
    text: i === 6
      ? `[Compact turns:7 topics:v37 origin:main] 主模型最新阶段总结：PROTECTED_MAIN_BLOCK_V37 [recall: @span:S13-14 turns:7]`
      : `[Compact turns:${i + 1} topics:v37 origin:auto] [Auto T${i + 1}] ask: 阶段 ${i + 1} | concl: 阶段 ${i + 1} 完成 [recall: @span:S${i * 2 + 1}-${i * 2 + 2} turns:${i + 1}]`,
  }))
  writeStagedHandoff(storeHome, newConvId, {
    version: 1,
    handoffId: 'h-t16-v37',
    conversationId: newConvId,
    dshSessionId: dshSid,
    stagedAtTranscriptOffset: stagedOffset,
    createdAt: Date.now(),
    summaryBlocks,
    recallTags: summaryBlocks.map((b) => b.recallTag),
    salience: {
      corrections: ['The following workspace instructions may be relevant', '严禁丢弃主模型摘要'],
      openItems: ['你觉得怎么样？想歇会儿吗？', '完成最终上线前检查'],
    },
    recentTurns: [{ turn: 7, ts: '2026-11-26T12:00:00Z', user: '第7轮：锚点对话', assistant: '第7轮回复' }],
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: newConvId,
    transcriptPath: trPath,
    artifactDirectoryPath: newBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 10,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.ok(shield.includes('双轨协同事实基准') && shield.includes('1. 当前磁盘代码现状 > 2. ## 3 最新原生对话'), 'Shield header must establish v3.7 dual-track truth hierarchy')
  assert.ok(shield.includes('PROTECTED_MAIN_BLOCK_V37'), 'hasFreshHandoff must protect origin:main block from auto rewriting')
  assert.ok(shield.includes('[Compact turns:1') && shield.includes('[Compact turns:7'), 'Under 600-turn protected window, all 7 L0 blocks render verbatim without K=4 Epoch L1 folding')
  assert.ok(shield.includes('SIBLING_HANDOVER_SYNC_V37_OK'), 'Cross-conversationId sibling session_handover_note.md must be synced and rendered in ## 1.5')
  assert.equal(fs.existsSync(path.join(newBrainDir, 'session_handover_note.md')), true, 'Synced handover note must be atomically copied into current brain dir')
  assert.ok(shield.includes('### Turn #8') && shield.includes('DELTA_TURN_V37'), 'Issue 8 must append post-staging delta turn with monotonic turn #8')
  assert.equal(shield.includes('想歇会儿'), false, 'Polite rhetorical banter question must be stripped from openItems')
  assert.ok(shield.includes('完成最终上线前检查'), 'Genuine openItem must be preserved')

  // Verify Capture Point ② wrote both main-summary-conv-<convId>.json and main-summary-<dshSid>.json with monotonic lock
  const mainConvPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-summary-conv-${newConvId}.json`)
  const mainSessPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-summary-${dshSid}.json`)
  assert.equal(fs.existsSync(mainConvPath), true, 'Capture Point ② must write main-summary-conv-<convId>.json')
  assert.equal(fs.existsSync(mainSessPath), true, 'Capture Point ② must sync main-summary-<dshSid>.json for real non-child DSH session')
  const mainConvObj = JSON.parse(fs.readFileSync(mainConvPath, 'utf8'))
  assert.ok(mainConvObj.summary.includes('CAPTURE_POINT_2_MAIN_SUMMARY_V37') && mainConvObj.checkpointStepIndex === 10)

  // (4) v3.6 legacy block verbatim protection (with archive spanTurns > 0) + pinned checkpointIdx + consecutive "继续" pair-fingerprint merge
  const legacyConvId = 'conv-t16-v36-legacy'
  const legacySid = 'session-t16-v36-legacy'
  const legacyBrainDir = path.join(brainParent, legacyConvId)
  const legacyLogsDir = path.join(legacyBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(legacyLogsDir, { recursive: true })
  writeConvBinding(storeHome, legacyConvId, legacySid, ws)

  const legacyBaseTime = Date.parse('2026-11-26T12:05:00.000Z')
  writeSessionArtifact(storeHome, 'proj-t16', legacySid, [
    { seq: 0, type: 'session/created', time: legacyBaseTime, header: { id: legacySid, cwd: ws }, data: { header: { id: legacySid, cwd: ws } } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', time: legacyBaseTime + 1000, data: { turn: 1, content: [{ type: 'text', text: '今天先梳理一下旧版上下文衔接记录的段落内容' }] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', time: legacyBaseTime + 2000, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '旧版上下文衔接记录的第一段内容已经整理完毕' }] } } },
    { seq: 3, type: 'user/message', surfaceOp: 'append', time: legacyBaseTime + 3000, data: { turn: 2, content: [{ type: 'text', text: '再补充查看一下旧版第二段对话的衔接细节' }] } },
    { seq: 4, type: 'assistant/message', surfaceOp: 'append', time: legacyBaseTime + 4000, data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '旧版第二段对话的衔接细节已经全部记录下来' }] } } },
  ], { compress: false })

  const legacyTrPath = path.join(legacyLogsDir, 'transcript_full.jsonl')
  const legacyPreLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-11-26T12:10:00Z', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '已执行第一步 REPEAT_CONTINUE_STEP_1' }),
  ].join('\n') + '\n'
  const legacyStagedOffset = Buffer.byteLength(legacyPreLines, 'utf8')
  const legacyPostLines = [
    JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-11-26T12:11:00Z', content: '<USER_REQUEST>\n继续\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '已执行第二步 REPEAT_CONTINUE_STEP_2' }),
  ].join('\n') + '\n'
  const legacyCpOffset = Buffer.byteLength(legacyPreLines + legacyPostLines, 'utf8')
  const legacyCpLines = [
    JSON.stringify({ step_index: 20, type: 'CHECKPOINT', status: 'DONE', summary: '<CONTEXT_SUMMARY>\nPINNED_CHECKPOINT_20_SUMMARY\n</CONTEXT_SUMMARY>' }),
    JSON.stringify({ step_index: 30, type: 'CHECKPOINT', status: 'DONE', summary: '<CONTEXT_SUMMARY>\nLATER_CHECKPOINT_30_SUMMARY\n</CONTEXT_SUMMARY>' }),
  ].join('\n') + '\n'
  fs.writeFileSync(legacyTrPath, legacyPreLines + legacyPostLines + legacyCpLines, 'utf8')

  const legacyV36Body = '历史 v3.6 主模型手写摘要：保留核心调度器状态机边界说明与回退约定 V36_LEGACY_VERBATIM_INTACT'
  const legacyV36Line = `[Compact turns:1..2 topics:harness-core] ${legacyV36Body} [recall: @span:S1-4 turns:1..2]`
  writeStagedHandoff(storeHome, legacyConvId, {
    version: 1,
    handoffId: 'h-t16-v36-legacy',
    conversationId: legacyConvId,
    dshSessionId: legacySid,
    stagedAtTranscriptOffset: legacyStagedOffset,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..2',
        topics: ['harness-core'],
        recallTag: '[recall: @span:S1-4 turns:1..2]',
        text: legacyV36Line,
      },
    ],
    recallTags: ['[recall: @span:S1-4 turns:1..2]'],
    recentTurns: [{ turn: 1, ts: '2026-11-26T12:10:00Z', user: '继续', assistant: '已执行第一步 REPEAT_CONTINUE_STEP_1' }],
  })

  const legacyBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: legacyConvId,
    transcriptPath: legacyTrPath,
    artifactDirectoryPath: legacyBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 20,
    checkpointLineStartOffset: legacyCpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const legacyShield = legacyBuilt.systemMessage
  assert.ok(
    legacyShield.includes(legacyV36Body)
      && /\[Compact turns:1\.\.2(?:\s+tok:~?\d+(?:\.\d+)?k?)? topics:harness-core\]/.test(legacyShield),
    `v3.6 legacy block without origin: or [Auto T...] ask: must remain verbatim even when archive spanTurns > 0:\n${legacyShield}`,
  )
  assert.equal(
    legacyShield.includes('今天先梳理一下旧版上下文衔接记录的段落内容'),
    false,
    'v3.6 legacy block must NOT be rewritten by adaptL0SpanSummary from archive spanTurns',
  )
  assert.ok(
    legacyShield.includes('### Turn #2') && legacyShield.includes('REPEAT_CONTINUE_STEP_2'),
    'Pair-fingerprint recentTurns merge must retain consecutive identical short instruction "继续" with distinct assistant reply',
  )
  const legacyMainConvObj = JSON.parse(
    fs.readFileSync(path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-summary-conv-${legacyConvId}.json`), 'utf8'),
  )
  assert.equal(legacyMainConvObj.checkpointStepIndex, 20, 'Pinned checkpointIdx=20 must NOT be overwritten by later step_index=30')
  assert.equal(legacyMainConvObj.summary, 'PINNED_CHECKPOINT_20_SUMMARY')

  // (5) Multi-frame Zstd archive + turn/start preceding minLeaf + historical mis-tagged origin:main [Auto T...] recovery
  const mfConvId = 'conv-t16-multiframe-zstd'
  const mfSid = 'session-t16-multiframe-zstd'
  const mfBrainDir = path.join(brainParent, mfConvId)
  const mfLogsDir = path.join(mfBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(mfLogsDir, { recursive: true })
  writeConvBinding(storeHome, mfConvId, mfSid, ws)

  const mfArchiveDir = path.join(storeHome, 'sessions', 'proj-t16-zstd', mfSid)
  fs.mkdirSync(mfArchiveDir, { recursive: true })
  const mfBaseTime = Date.parse('2026-11-26T12:20:00.000Z')
  const frame1Events = [
    { seq: 0, type: 'session/created', time: mfBaseTime, header: { id: mfSid, cwd: ws }, data: { header: { id: mfSid, cwd: ws } } },
    { seq: 1, type: 'turn/start', time: mfBaseTime + 500, data: { turn: 5 } },
  ]
  const frame2Events = [
    // Real DSH shape: user/message at minLeaf (seq 2) omits data.turn while preceding turn/start (seq 1) and assistant/message (seq 3) carry turn: 5
    { seq: 2, type: 'user/message', surfaceOp: 'append', time: mfBaseTime + 1000, data: { source: { kind: 'human' }, content: [{ type: 'text', text: '重构多帧 Zstd 归档读取并恢复历史误标 auto 摘要' }] } },
    { seq: 3, type: 'assistant/message', surfaceOp: 'append', time: mfBaseTime + 2000, data: { turn: 5, message: { role: 'assistant', content: [{ type: 'text', text: '✅ 已完成多帧 Zstd 解压与 minLeaf 轮次对齐 MULTI_FRAME_ZSTD_OK！' }] } } },
    { seq: 4, type: 'turn/end', time: mfBaseTime + 3000, data: { turn: 5 } },
  ]
  const frame1Buf = zlib.zstdCompressSync(Buffer.from(frame1Events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'))
  const frame2Buf = zlib.zstdCompressSync(Buffer.from(frame2Events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'))
  fs.writeFileSync(path.join(mfArchiveDir, 'session.jsonl.zstd'), Buffer.concat([frame1Buf, frame2Buf]))

  const mfReadAll = builderMod.readArchiveEventsSync(storeHome, mfSid)
  assert.equal(mfReadAll.length, 5, `Multi-frame Zstd readArchiveEventsSync must decode ALL frames (5 events), got ${mfReadAll.length}`)
  const mfFullTurns = builderMod.extractTurnsFromArchiveEvents(mfReadAll)
  assert.equal(mfFullTurns.length, 1, 'Full archive extractTurnsFromArchiveEvents must pair user+assistant into turn 5')
  assert.equal(mfFullTurns[0].turn, 5)
  assert.equal(mfReadAll[2]._resolvedTurn, 5, 'user/message must be stamped with _resolvedTurn=5')

  // Unstamped slice [minLeaf=2..maxLeaf=3] missing preceding turn/start must look ahead and pair turn 5 (NOT split into turn 1 & turn 5)
  const mfUnstampedSlice = mfReadAll.filter((e) => e.seq >= 2 && e.seq <= 3).map(({ _resolvedTurn, ...rest }) => ({ ...rest }))
  const mfSliceTurns = builderMod.extractTurnsFromArchiveEvents(mfUnstampedSlice)
  assert.equal(mfSliceTurns.length, 1, `Slice missing preceding turn/start must pair into 1 turn, got ${JSON.stringify(mfSliceTurns)}`)
  assert.equal(mfSliceTurns[0].turn, 5)
  assert.ok(mfSliceTurns[0].user.includes('重构多帧 Zstd 归档读取') && mfSliceTurns[0].assistant.includes('MULTI_FRAME_ZSTD_OK'))

  // End-to-end: mis-tagged origin:main [Auto T5] & truncated fix:/open: blocks recover as origin:auto and rewrite from multi-frame Zstd archive
  const mfTrPath = path.join(mfLogsDir, 'transcript_full.jsonl')
  fs.writeFileSync(mfTrPath, JSON.stringify({ step_index: 1, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')
  writeStagedHandoff(storeHome, mfConvId, {
    version: 1,
    handoffId: 'h-t16-mf-zstd',
    conversationId: mfConvId,
    dshSessionId: mfSid,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '5',
        topics: ['zstd'],
        origin: 'main',
        recallTag: '[recall: @span:S2-3 turns:5]',
        text: '[Compact turns:5 topics:zstd origin:main] ## 决定与纠正\n不要丢帧\n[Auto T5] ask: 旧机械摘要 | concl: 旧结论 [recall: @span:S2-3 turns:5]',
      },
      {
        level: 'L0',
        turns: '6',
        topics: ['legacy'],
        origin: 'main',
        recallTag: '[recall: @span:S10-11 turns:6]',
        text: '[Compact turns:6 topics:legacy origin:main] fix: 历史截断无Auto头 | open: 要不要继续？ [recall: @span:S10-11 turns:6]',
      },
    ],
    recallTags: ['[recall: @span:S2-3 turns:5]', '[recall: @span:S10-11 turns:6]'],
    recentTurns: [],
  })
  const mfBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: mfConvId,
    transcriptPath: mfTrPath,
    artifactDirectoryPath: mfBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 1,
    checkpointLineStartOffset: 0,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(mfBuilt.systemMessage.includes('MULTI_FRAME_ZSTD_OK'), `Mis-tagged origin:main [Auto T5] must recover via multi-frame Zstd archive:\n${mfBuilt.systemMessage}`)
  assert.ok(mfBuilt.systemMessage.includes('origin:auto] req:'), `Recovered mis-tagged block must normalize header to origin:auto + req:/done::\n${mfBuilt.systemMessage}`)
  assert.equal(mfBuilt.systemMessage.includes('[Auto T5] ask:'), false, 'Recovered [Auto T5] block must not leak raw legacy digest')
  assert.equal(mfBuilt.systemMessage.includes('open: 要不要继续'), false, 'Recovered truncated fix:/open: block must strip stale open: tail')

  // Guard: origin:main containing [Main] must NEVER be misclassified as pure auto
  const protectedMixedMain = '[Compact turns:5 origin:main] [Main] 人工保留结论 [/Main] [Auto T5] ask: x | concl: y [recall: @span:S2-3]'
  assert.equal(
    adapterMod.adaptL0SpanSummary({ rawSummary: protectedMixedMain, spanTurns: mfFullTurns, isCustomSummary: false }),
    protectedMixedMain,
    'Block containing [Main] must stay protected verbatim even if body has [Auto T...]',
  )
})

test('17. T-17 (v3.8): MCP context_compact sidecar ledger + in-place backfill, tok:~Xk recallable tokens, ^\\[epoch L1 start-anchor & buildSec1BodyCompact isL1 preservation, image JSON & relay-dispatch wakeup & sidecar-enrich-worker path', async () => {
  const t17Dir = path.join(tmpRoot, 't17-v38')
  const storeHome = path.join(t17Dir, 'dsh-home')
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.indexDir, { recursive: true })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })
  const brainParent = path.join(t17Dir, 'brain')
  const convId = 'conv-t17-v38-main'
  const subConvId = 'conv-t17-v38-sub'
  const dshSid = 'session-t17-v38'
  const brainDir = path.join(brainParent, convId)
  const logsDir = path.join(brainDir, '.system_generated', 'logs')
  const ws = path.join(t17Dir, 'ws-t17')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(ws, { recursive: true })
  writeConvBinding(storeHome, convId, dshSid, ws)

  const builderMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'handoff-builder.mjs')).href)
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)

  // (1) Verify mcp_config.json registers both context_recall and context_compact as eager: true, background: "off"
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'))
  assert.deepEqual(mcpCfg.mcpServers?.compact?.tools?.context_recall, { eager: true, background: 'off' })
  assert.deepEqual(mcpCfg.mcpServers?.compact?.tools?.context_compact, { eager: true, background: 'off' })

  // (2) Verify MCP context_compact: rejects subagents, writes main-spans-<convId>.json + main-spans-session-<dshSid>.json, and upgrades handoff-<convId>.json in-place
  const trPath = path.join(logsDir, 'transcript_full.jsonl')
  fs.writeFileSync(trPath, JSON.stringify({ step_index: 10, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

  // Seed 8 summaryBlocks where block #7 mentions `[Epoch L1]` inside its prose body (reproducing checkpoint=1774/1844/1891/2001 bug!)
  // and block #8 is an `origin:pending` block waiting for main-model backfill.
  const initialBlocks = [
    { level: 'L0', turns: '1..2', topics: ['harness-core'], origin: 'main', recallTag: '[recall: @span:S1-4 turns:1..2]', text: '[Compact turns:1..2 topics:harness-core origin:main] 完成初始化架构基线 STAGE_1_INIT_OK [recall: @span:S1-4 turns:1..2]' },
    { level: 'L0', turns: '3..4', topics: ['context-compact'], origin: 'main', recallTag: '[recall: @span:S5-8 turns:3..4]', text: '[Compact turns:3..4 topics:context-compact origin:main] 完成 Zstd 增量归档 STAGE_2_ZSTD_OK [recall: @span:S5-8 turns:3..4]' },
    { level: 'L0', turns: '5..6', topics: ['relay-dispatch'], origin: 'main', recallTag: '[recall: @span:S9-12 turns:5..6]', text: '[Compact turns:5..6 topics:relay-dispatch origin:main] 完成三槽位并发护栏 STAGE_3_GUARD_OK [recall: @span:S9-12 turns:5..6]' },
    { level: 'L0', turns: '7..8', topics: ['context-compact'], origin: 'main', recallTag: '[recall: @span:S13-16 turns:7..8]', text: '[Compact turns:7..8 topics:context-compact origin:main] 完成 BM25 检索与伴随召回 STAGE_4_BM25_OK [recall: @span:S13-16 turns:7..8]' },
    { level: 'L0', turns: '9..10', topics: ['harness-core'], origin: 'main', recallTag: '[recall: @span:S17-20 turns:9..10]', text: '[Compact turns:9..10 topics:harness-core origin:main] 完成状态机护盾看板 STAGE_5_SM_OK [recall: @span:S17-20 turns:9..10]' },
    { level: 'L0', turns: '11..12', topics: ['context-compact'], origin: 'main', recallTag: '[recall: @span:S21-24 turns:11..12]', text: '[Compact turns:11..12 topics:context-compact origin:main] 完成主模型摘要主权保护 STAGE_6_V37_OK [recall: @span:S21-24 turns:11..12]' },
    // Block #7: polluted with `level: 'L1'` by pre-fix passthrough.js because body mentions `[Epoch L1]`!
    { level: 'L1', turns: '13..14', topics: ['context-compact'], origin: 'auto', recallTag: '[recall: @span:S25-28 turns:13..14]', text: '[Compact turns:13..14 topics:context-compact origin:auto] req: 检查压缩问题 | done: 修复 `[Epoch L1]` 句子腰斩和 salience 闲聊误抓 STAGE_7_MENTIONS_EPOCH_L1 [recall: @span:S25-28 turns:13..14]' },
    // Block #8: `origin:pending` block waiting for backfill
    { level: 'L0', turns: '15..16', topics: ['context-compact'], origin: 'pending', recallTag: '[recall: @span:S29-32 turns:15..16]', text: '[Compact turns:15..16 topics:context-compact origin:pending] [待主模型回填] [recall: @span:S29-32 turns:15..16]' },
  ]
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'h-t17-v38',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: initialBlocks,
    recallTags: initialBlocks.map((b) => b.recallTag),
    recentTurns: [],
  })

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const mainMeta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }
    const subMeta = {
      'antigravity.google/conversation_id': subConvId,
      'antigravity.google/parent_conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // Subagent call to context_compact MUST be rejected with COMPACT_E_SUBAGENT_READONLY
    const subCompactRes = await client.callTool(
      'context_compact',
      { spans: [{ turns: '15..16', summary: 'subagent attempt' }] },
      subMeta,
    )
    assert.equal(subCompactRes.isError, true)
    assert.match(subCompactRes.text, /COMPACT_E_SUBAGENT_READONLY/)

    // Main session call to context_compact records origin:main ledger & upgrades turns:15..16 in-place in handoff-<convId>.json!
    const mainCompactRes = await client.callTool(
      'context_compact',
      {
        spans: [
          {
            turns: '15..16',
            topics: ['context-compact', 'harness-core'],
            summary: '主模型亲笔回填 T15..16：完成 v3.8 Eager MCP 与 tok:~Xk 可召回 Token 粗估路标 STAGE_8_BACKFILLED_MAIN_OK',
          },
        ],
        commit_now: true,
      },
      mainMeta,
    )
    assert.equal(mainCompactRes.isError, false)
    assert.match(mainCompactRes.text, /\[Compact-Ledger OK\].*turns:15\.\.16.*tok:~.*upgraded 1 handoff block\(s\) in-place.*commit_now=true/)

    const ledgerFile = path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-spans-${convId}.json`)
    const sessionLedgerFile = path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-spans-session-${dshSid}.json`)
    assert.equal(fs.existsSync(ledgerFile), true)
    assert.equal(fs.existsSync(sessionLedgerFile), true)
    const savedLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
    assert.equal(savedLedger.commitNow, true)
    assert.equal(savedLedger.spans.length, 1)
    assert.equal(savedLedger.spans[0].turns, '15..16')
    assert.equal(savedLedger.spans[0].origin, 'main')
    assert.match(savedLedger.spans[0].approxTokensTag, /^~\d+/)
  } finally {
    await client.close()
  }

  // (3) Build shield and verify:
  // - Block #7 mentioning `[Epoch L1]` in prose is NOT misclassified as isL1, so blocks 1..4 auto-fold into top-pinned `[Epoch L1 turns:1..8 tok:~...]`!
  // - Every `[Epoch L1 ...]` and `[Compact ...]` header carries `tok:~...`!
  // - Block #8 (`turns:15..16`) is rendered as `origin:main` with `STAGE_8_BACKFILLED_MAIN_OK`!
  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 10,
    checkpointLineStartOffset: 0,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.match(shield, /\[Compact turns:1\.\.2 tok:~\d+(?:\.\d+)?k? topics:harness-core origin:main\] 完成初始化架构基线 STAGE_1_INIT_OK/, `Expected verbatim protected block T1..2 with tok:~Xk:\n${shield}`)
  assert.match(shield, /\[Compact turns:15\.\.16 tok:~\d+(?:\.\d+)?k? topics:context-compact,harness-core origin:main\] 主模型亲笔回填 T15\.\.16.*STAGE_8_BACKFILLED_MAIN_OK/, `Expected backfilled T15..16 origin:main with tok:~Xk:\n${shield}`)
  assert.ok(shield.includes('STAGE_7_MENTIONS_EPOCH_L1'), 'Block #7 prose mentioning [Epoch L1] must remain intact')
  assert.equal(shield.includes('[Era-Idx'), false, 'Wide shield must never emit [Era-Idx')

  // (4) Verify Bug 2 (image attachment JSON stripped) & Bug 3 (relay-dispatch wakeup extracted)
  const imgAndWakeAdapted = adapterMod.adaptL0SpanSummary({
    rawSummary: '[Auto T20..21] ask: (none) | concl: ok',
    spanTurns: [
      {
        turn: 20,
        user: '看看这张截图 {"type":"image","attachment":{"attachmentId":"sha256:999","mediaType":"image/png"}}',
        assistant: '已完成截图核对与配置修复 IMAGE_JSON_STRIPPED_OK。',
        toolRecords: [],
      },
      {
        turn: 21,
        user: 'background job relay-dispatch-6 (relay-dispatch: pipeline p-demo0001-136) finished [status: completed]',
        assistant: '已完成流水线 p-demo0001-136 验收报告汇总。',
        toolRecords: [],
      },
    ],
    isCustomSummary: false,
  })
  assert.equal(imgAndWakeAdapted.includes('"attachmentId"'), false, `Image attachment JSON must be stripped:\n${imgAndWakeAdapted}`)
  assert.ok(imgAndWakeAdapted.includes('[图片附件]'), `Image attachment placeholder must appear:\n${imgAndWakeAdapted}`)
  assert.ok(imgAndWakeAdapted.includes('[派发唤醒 p-demo0001-136]'), `Relay-dispatch wakeup must be extracted:\n${imgAndWakeAdapted}`)
})

test('18. T-18 (v3.8): autoDigestMode:"sealed" + origin:pending, partial vs multi-span main-spans overlay without losing uncovered turns, pre-400k context_compact RP/subagent fail-closed gates, and [Compact carried] tok:~Xk normalization', async () => {
  const t18Dir = path.join(tmpRoot, 't18-v38')
  const storeHome = path.join(t18Dir, 'dsh-home')
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.indexDir, { recursive: true })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })
  const compactCfgDir = path.join(storeHome, 'context-compact')
  fs.mkdirSync(compactCfgDir, { recursive: true })
  // Deliberately omit config.json here to verify Spec §5.2 default autoDigestMode === 'sealed' out of the box!

  const brainParent = path.join(t18Dir, 'brain')
  const convId = 'conv-t18-v38-sealed'
  const brainDir = path.join(brainParent, convId)
  const logsDir = path.join(brainDir, '.system_generated', 'logs')
  const ws = path.join(t18Dir, 'ws-t18')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.mkdirSync(ws, { recursive: true })

  const builderMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'handoff-builder.mjs')).href)

  // (1) Verify formatApproxTokensTag(996) === '~1k' and normalizeApproxTokensTag('tok:~1.8k') === '~1.8k'
  assert.equal(builderMod.formatApproxTokensTag(996), '~1k')
  assert.equal(builderMod.normalizeApproxTokensTag('tok:~1.8k'), '~1.8k')
  assert.equal(builderMod.parseApproxTokensTagValue('tok:~1.8k'), 1800)

  // (2) Pre-400k pure AGY session (no conv-<id>.json binding on disk yet):
  // - Must reject when no roots/list and no workspace_paths are provided (Fail-Closed)
  // - Must succeed when valid workspace_paths is provided, and multi-span (1..2 + 3..4) must in-place upgrade a 1..4 handoff block!
  const noRootsClient = new CompactMcpTestClient(storeHome, {
    supportsRoots: false,
    roots: [],
  })
  try {
    await noRootsClient.handshake()
    const deniedNoWs = await noRootsClient.callTool(
      'context_compact',
      { spans: [{ turns: '1..2', summary: 'no workspace candidate test' }] },
      { 'antigravity.google/conversation_id': convId },
    )
    assert.equal(deniedNoWs.isError, true)
    assert.match(deniedNoWs.text, /COMPACT_E_DENIED/)

    // Now provide valid non-RP workspace_paths in _meta -> pre-400k context_compact succeeds!
    const okPre400k = await noRootsClient.callTool(
      'context_compact',
      {
        spans: [
          { turns: '1..2', topics: ['context-compact'], summary: '主模型总结第一段 T1..2 核心逻辑。' },
        ],
      },
      {
        'antigravity.google/conversation_id': convId,
        'antigravity.google/workspace_paths': [ws],
      },
    )
    assert.equal(okPre400k.isError, false)
    assert.match(okPre400k.text, /\[Compact-Ledger OK\]/)
  } finally {
    await noRootsClient.close()
  }

  // (3) Partial coverage of a 1..4 handoff block (only 1..2 is in main-spans, 3..4 is uncovered):
  // buildPreInvocationInjection MUST NOT silently drop turns 3..4 or mark the whole 1..4 block origin:main,
  // AND must emit `### [待回填原话槽 turns:3..4]` with the uncovered dialogue turns!
  const trPath = path.join(logsDir, 'transcript_full.jsonl')
  const trLines = []
  let trStep = 1
  for (let t = 1; t <= 8; t++) {
    trLines.push(JSON.stringify({ step_index: trStep++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮原话提问：核对分段 ${t}\n</USER_REQUEST>` }))
    trLines.push(JSON.stringify({ step_index: trStep++, type: 'PLANNER_RESPONSE', content: `第${t}轮原话回答：分段 ${t} 已核对完毕。` }))
  }
  const cpStepIdx = trStep++
  trLines.push(JSON.stringify({ step_index: cpStepIdx, type: 'CHECKPOINT', status: 'DONE' }))
  const trContent = trLines.join('\n') + '\n'
  fs.writeFileSync(trPath, trContent, 'utf8')
  const cpLineOffset = Buffer.byteLength(trLines.slice(0, -1).join('\n') + '\n', 'utf8')
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'h-t18-partial',
    conversationId: convId,
    dshSessionId: 'session-t18',
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..4',
        topics: ['context-compact'],
        origin: 'pending',
        recallTag: '[recall: @span:S1-8 turns:1..4]',
        text: '[Compact turns:1..4 topics:context-compact origin:pending] [待主模型回填] [recall: @span:S1-8 turns:1..4]',
      },
    ],
    recallTags: ['[recall: @span:S1-8 turns:1..4]'],
    recentTurns: [],
  })

  const partialBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpStepIdx,
    checkpointLineStartOffset: Math.max(0, cpLineOffset),
    lastConsumedHandoffId: null,
    shieldMode: 'legacy',
    sec3RecentTurns: 8,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const partialShield = partialBuilt.systemMessage
  // Stage 1 (§A1.1): 1..4 pending physical block with main-spans 1..2 splits symmetrically 1-to-N into 1..2 (origin:main) + 3..4 (origin:pending)
  assert.match(partialShield, /\[Compact turns:1\.\.2[^\]]*origin:main\] 主模型总结第一段 T1\.\.2 核心逻辑。[^\n]*\[recall: @span:S1-8 turns:1\.\.2\]/)
  assert.match(partialShield, /\[Compact turns:3\.\.4[^\]]*origin:pending\] \[待主模型回填 turns:3\.\.4[^\n]*\[recall: @span:S1-8 turns:3\.\.4\]/)
  assert.equal(partialShield.includes('### [待回填原话槽'), false, 'Stage 38 §5.1.2 retired buildPendingBackfillSlot in favor of unified elastic ## 3')
  assert.match(partialShield, /### Turn #3[\s\S]*第3轮原话提问：核对分段 3/)
  assert.match(partialShield, /### Turn #4[\s\S]*第4轮原话提问：核对分段 4/)

  // (4) Now backfill the remaining sub-span 3..4 via context_compact -> multi-span (1..2 + 3..4) must upgrade 1..4 in-place to origin:main!
  // Also verify dual-ledger commitNow sync: if main-spans-session-session-t18.json was disarmed by DSH (`commitNow: false` with newer updatedAt),
  // calling context_compact without `commit_now` must NOT resurrect `commitNow: true` from main-spans-<convId>.json!
  const handoffsDirT18 = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  const convLedgerT18 = path.join(handoffsDirT18, `main-spans-${convId}.json`)
  const canonicalSessLedgerT18 = path.join(handoffsDirT18, 'main-spans-session-t18.json')
  const sessLedgerT18 = path.join(handoffsDirT18, 'main-spans-session-session-t18.json')
  const convLedgerData = JSON.parse(fs.readFileSync(convLedgerT18, 'utf8'))
  fs.writeFileSync(convLedgerT18, JSON.stringify({ ...convLedgerData, dshSessionId: 'session-t18', commitNow: true, updatedAt: 1000 }, null, 2), 'utf8')
  fs.writeFileSync(canonicalSessLedgerT18, JSON.stringify({ ...convLedgerData, dshSessionId: 'session-t18', commitNow: false, updatedAt: 2000 }, null, 2), 'utf8')
  fs.writeFileSync(sessLedgerT18, JSON.stringify({ ...convLedgerData, dshSessionId: 'session-t18', commitNow: false, updatedAt: 2000 }, null, 2), 'utf8')

  const client2 = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client2.handshake()
    const fillRest = await client2.callTool(
      'context_compact',
      {
        spans: [
          { turns: '3..4', topics: ['harness-core'], summary: '主模型补齐第二段 T3..4 核心逻辑。' },
        ],
      },
      { 'antigravity.google/conversation_id': convId },
    )
    assert.equal(fillRest.isError, false)
    assert.match(fillRest.text, /upgraded 1 handoff block\(s\) in-place/)
    assert.doesNotMatch(fillRest.text, /commit_now=true/)
    assert.equal(JSON.parse(fs.readFileSync(convLedgerT18, 'utf8')).commitNow, false)
    assert.equal(JSON.parse(fs.readFileSync(canonicalSessLedgerT18, 'utf8')).commitNow, false)
    assert.equal(JSON.parse(fs.readFileSync(sessLedgerT18, 'utf8')).commitNow, false)
  } finally {
    await client2.close()
  }

  const fullShield = (await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpStepIdx,
    checkpointLineStartOffset: Math.max(0, cpLineOffset),
    lastConsumedHandoffId: null,
    shieldMode: 'legacy',
    sec3RecentTurns: 8,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })).systemMessage
  assert.match(fullShield, /\[Compact turns:1\.\.2 tok:~\d+(?:\.\d+)?k? topics:context-compact origin:main\] 主模型总结第一段 T1\.\.2 核心逻辑。/)
  assert.match(fullShield, /\[Compact turns:3\.\.4 tok:~\d+(?:\.\d+)?k? topics:harness-core origin:main\] 主模型补齐第二段 T3\.\.4 核心逻辑。/)

  // (5) Verify 400k pre-compaction with autoDigestMode:"sealed" partitions covered 1..4 (origin:main) and uncovered 5..6 (origin:pending)
  const stageConvId = 'conv-t18-stage-sealed'
  const stageBrainDir = path.join(brainParent, stageConvId)
  fs.mkdirSync(stageBrainDir, { recursive: true })
  const stageTrPath = path.join(t18Dir, 't18-stage-transcript.jsonl')
  const stageLedgerPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `main-spans-${stageConvId}.json`)
  fs.writeFileSync(stageLedgerPath, JSON.stringify({
    version: 1,
    conversationId: stageConvId,
    commitNow: false,
    updatedAt: Date.now(),
    spans: [
      { fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['context-compact'], summary: '主模型总结第一段 T1..2 核心逻辑。', origin: 'main' },
      { fromTurn: 3, toTurn: 4, turns: '3..4', topics: ['harness-core'], summary: '主模型补齐第二段 T3..4 核心逻辑。', origin: 'main' },
    ],
  }, null, 2), 'utf8')
  const stageSteps = []
  let stepSeq = 1
  for (let t = 1; t <= 10; t++) {
    stageSteps.push(JSON.stringify({
      step_index: stepSeq++,
      type: 'USER_INPUT',
      created_at: `2026-11-27T01:${String(t).padStart(2, '0')}:00Z`,
      content: `<USER_REQUEST>\n第${t}轮用户指令：检查模块 ${t}\n</USER_REQUEST>`,
    }))
    stageSteps.push(JSON.stringify({
      step_index: stepSeq++,
      type: 'PLANNER_RESPONSE',
      input_tokens: 15000,
      cache_read_tokens: t === 10 ? 405000 : 120000,
      content: `第${t}轮助手回复：已完成模块 ${t} 的详细验证与代码落盘。`,
    }))
  }
  fs.writeFileSync(stageTrPath, stageSteps.join('\n') + '\n', 'utf8')
  const runSealedPre = runPreInvocation({
    conversationId: stageConvId,
    transcriptPath: stageTrPath,
    artifactDirectoryPath: stageBrainDir,
    lastUserInput: '继续第9轮',
    workspacePaths: [ws],
  }, { storeHome, pluginData: path.join(t18Dir, 'plugin-data') })
  assert.deepEqual(runSealedPre.json, {})
  const stagedHandoffPath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `handoff-${stageConvId}.json`)
  assert.equal(fs.existsSync(stagedHandoffPath), false, 'Pre-checkpoint must not pre-stage 400k handoff under Stage 38 §5.3')
  fs.appendFileSync(stageTrPath, JSON.stringify({ step_index: stepSeq++, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')
  const runSealedCp = runPreInvocation({
    conversationId: stageConvId,
    transcriptPath: stageTrPath,
    artifactDirectoryPath: stageBrainDir,
    lastUserInput: '压缩后继续',
    workspacePaths: [ws],
  }, { storeHome, pluginData: path.join(t18Dir, 'plugin-data') })
  assert.ok(Array.isArray(runSealedCp.json?.injectSteps) && runSealedCp.json.injectSteps.length === 1)
  assert.equal(fs.existsSync(stagedHandoffPath), true)
  const stagedHandoffObj = JSON.parse(fs.readFileSync(stagedHandoffPath, 'utf8'))
  assert.ok(Array.isArray(stagedHandoffObj.summaryBlocks) && stagedHandoffObj.summaryBlocks.length >= 2)
  const mainBlk = stagedHandoffObj.summaryBlocks.find((b) => b.origin === 'main')
  const pendingBlk = stagedHandoffObj.summaryBlocks.find((b) => b.origin === 'pending')
  assert.ok(mainBlk, `Expected an origin:main block for covered turns 1..4, got ${JSON.stringify(stagedHandoffObj.summaryBlocks)}`)
  assert.ok(pendingBlk, `Expected an origin:pending block for uncovered turns under autoDigestMode:sealed, got ${JSON.stringify(stagedHandoffObj.summaryBlocks)}`)
  assert.match(pendingBlk.text, /待主模型回填/)
})

// ============================================================================
// 19. T-19 (v3.8.2): Zero-Truncation Dual-Track Epoch L1, Coarse Chapter Coalescing & Ledger Integrity,
//     155KB UTF-8 + 10k Pending Pool Soft Degradation, Answered Open-Item Auto-Close & Script Self-Execution Verification
// ============================================================================
test('19. T-19 (v3.8.2): zero-truncation dual-track Epoch L1, coarse chapter coalescing, 155KB UTF-8 guard, openItems auto-close & script verification', async () => {
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)
  const t19Dir = path.join(tmpRoot, 't19-v382')
  const storeHome = path.join(t19Dir, 'dsh-home')
  const ws = path.join(t19Dir, 'ws-t19')
  const brainParent = path.join(t19Dir, 'brain')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainParent, { recursive: true })

  // --- (1) Module 1: [Epoch L1] zero-truncation dual-track (【工程】+【陪伴/互动】), tok:~Xk injection, [M: ...] stripping & narrow dual-track clip ---
  const dualTrackBlocks = Array.from({ length: 19 }, (_, idx) => {
    const f = idx * 8 + 1
    const t = f + 7
    const tokNum = 2400 + idx * 300
    return {
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['context-compact'],
      origin: 'main',
      approxTokensTag: `~${(tokNum / 1000).toFixed(1)}k`,
      recallableTokens: tokNum,
      recallTag: `[recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`,
      text: `[Compact turns:${f}..${t} tok:~${(tokNum / 1000).toFixed(1)}k topics:context-compact origin:main] 【工程】第${idx + 1}章完成核心状态机、缓存感知压缩与边界护栏重构，彻底消除局部截断负优化；【陪伴/互动】用户深夜并肩打磨方案并约定双轨记忆完整留痕 COMPANION_CH_${idx + 1}_INTACT [M: handoff-builder.mjs@${f},${t} | sym: adaptL1EpochBlock] [recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`,
      facets: { m: { 'context-compact/handoff-builder.mjs': [f, t] } },
    }
  })
  const l1Full = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: dualTrackBlocks,
    allTurns: [],
    mergedTurnsRange: '1..152',
    mergedApproxTokensTag: '~96k',
    mergedTopics: ['context-compact'],
    mergedAnchorTags: dualTrackBlocks.map((b) => b.recallTag),
  })
  for (let i = 1; i <= 19; i++) {
    assert.ok(l1Full.includes(`COMPANION_CH_${i}_INTACT`), `Chapter ${i} 【陪伴/互动】 track MUST survive zero-truncation in [Epoch L1]`)
  }
  assert.ok(l1Full.includes('[T1..8 tok:~2.4k] (context-compact)'), `Expected chapter-level tok:~Xk tag in [Epoch L1], got:\n${l1Full.slice(0, 600)}`)
  const journeySection = (l1Full.split('## 经过')[1] || '').split('[recall:')[0] || ''
  assert.equal(/\[(?:M|sym|anc):/i.test(journeySection), false, `[M:/sym:/anc:] facet tails MUST be stripped from ## 经过:\n${journeySection.slice(0, 400)}`)

  // Explicit small maxChars triggers 55%/45% dual-track clip on the clipped oldest chapter (preserving both 【工程】 and 【陪伴】)
  const tightTwoBlocks = [
    {
      fromTurn: 1,
      toTurn: 8,
      turns: '1..8',
      topics: ['context-compact'],
      origin: 'main',
      approxTokensTag: '~2.4k',
      recallableTokens: 2400,
      recallTag: '[recall: @span:S2-16 turns:1..8]',
      text: '[Compact turns:1..8 tok:~2.4k topics:context-compact origin:main] 【工程】第一章完成上下文零截断架构重构、双维度预算护栏与物理块聚拢全量改造，彻底消除局部短截断引发的二次召回负优化与关键信息丢失问题；【陪伴/互动】user 深夜与团队并肩打磨方案，约定每一章都完整留存工程结论与互动温度，绝不丢失陪伴记忆细节 CH1_TAIL_MARKER [recall: @span:S2-16 turns:1..8]',
      facets: { m: { 'context-compact/handoff-builder.mjs': [1, 8] } },
    },
    {
      fromTurn: 9,
      toTurn: 16,
      turns: '9..16',
      topics: ['context-compact'],
      origin: 'main',
      approxTokensTag: '~2.8k',
      recallableTokens: 2800,
      recallTag: '[recall: @span:S18-32 turns:9..16]',
      text: '[Compact turns:9..16 tok:~2.8k topics:context-compact origin:main] 【工程】第二章完成跨模型单测闭环与护盾双维度压测验证；【陪伴/互动】两轮对抗评审圆满收官 CH2_INTACT [recall: @span:S18-32 turns:9..16]',
      facets: { m: { 'context-compact/handoff-builder.mjs': [9, 16] } },
    },
  ]
  const l1TwoFull = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: tightTwoBlocks,
    allTurns: [],
    mergedTurnsRange: '1..16',
    mergedTopics: ['context-compact'],
    mergedAnchorTags: tightTwoBlocks.map((b) => b.recallTag),
  })
  const tightCapDual = l1TwoFull.length - 55
  const l1TightDual = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: tightTwoBlocks,
    allTurns: [],
    mergedTurnsRange: '1..16',
    mergedTopics: ['context-compact'],
    mergedAnchorTags: tightTwoBlocks.map((b) => b.recallTag),
    maxChars: tightCapDual,
  })
  const ch1Line = l1TightDual.split('\n').find((l) => l.includes('[T1..8')) || ''
  assert.ok(l1TightDual.length <= tightCapDual, `l1TightDual must fit within explicit maxChars=${tightCapDual}, got ${l1TightDual.length}`)
  assert.equal(ch1Line.includes('CH1_TAIL_MARKER'), false, `ch1Line must actually be clipped under maxChars=${tightCapDual}:\n${ch1Line}`)
  assert.ok(ch1Line.includes('【工程】') && ch1Line.includes('【陪伴'), `Dual-track narrow clip (bodyAvail >= 64) must preserve both 【工程】 and 【陪伴】:\n${l1TightDual}`)

  // Ultra-narrow fallback (20 <= bodyAvail < 64) falls back cleanly to single-segment safeClip within maxChars
  const tightCapNarrow = l1TwoFull.length - 105
  const l1VeryTight = adapterMod.adaptL1EpochBlock({
    oldHeadBlocks: tightTwoBlocks,
    allTurns: [],
    mergedTurnsRange: '1..16',
    mergedTopics: ['context-compact'],
    mergedAnchorTags: tightTwoBlocks.map((b) => b.recallTag),
    maxChars: tightCapNarrow,
  })
  assert.ok(l1VeryTight.length <= tightCapNarrow, `l1VeryTight must fit within explicit maxChars=${tightCapNarrow}, got ${l1VeryTight.length}`)
  assert.ok(l1VeryTight.includes('CH2_INTACT'), 'Newest chapter must remain intact under tight fallback')

  // Markdown link break guard in extractSessionHandoverNoteSnippet (10k+ keeps full link; tight clip backs off before `[`)
  const linkHandoverDir = path.join(t19Dir, 'handover-mdlink')
  fs.mkdirSync(linkHandoverDir, { recursive: true })
  const mdLink = '[compaction_v3_8_2_zero_truncation_epoch_spec.md](file:///C:/work/workspace/.dsh-maintenance/compaction_v3_8_2_zero_truncation_epoch_spec.md)'
  const linkDoc = [
    '# 📜 链接防断测试交接信',
    `- **核心规范链接**: 请严格参照 ${mdLink} 执行全部改造与验收闭环。`,
    '## 🔒 用户核心铁律约定',
    '1. 铁律一：严禁截断 Markdown 链接。',
    '## 📊 历史说明',
    '填充段落用于触发裁剪校验：'.repeat(900),
    '## 📋 阶段进度看板',
    `- [ ] Stage 26: 落地 ${mdLink} 并通过双模型盲审`,
    '## 🚀 最新进展尾段',
    '尾段锚点 LINK_GUARD_TAIL_OK',
  ].join('\n')
  fs.writeFileSync(path.join(linkHandoverDir, 'session_handover_note.md'), linkDoc, 'utf8')
  const snip12kLink = builderMod.extractSessionHandoverNoteSnippet(linkHandoverDir, 12000)
  assert.ok(snip12kLink.includes(mdLink), 'maxChars >= 10000 must preserve full Markdown link without 160/180-char hard cut')
  const snip600Link = builderMod.extractSessionHandoverNoteSnippet(linkHandoverDir, 600)
  assert.equal(/\[[^\]\r\n]+\]\([^)\r\n]*…/.test(snip600Link), false, `clipLine must never emit broken dangling Markdown link:\n${snip600Link}`)

  // --- (2) Module 2: Coarse chapter ledger merge (same-ts tie-breaker, sub-interval revision without split/clone, boundary straddle, MCP coarseChapters persistence) & physical block coalescing ---
  const convCoarse = 'conv-t19-coarse-coalesce'
  const dshSidCoarse = 'session-t19-coarse'
  const coarseBrainDir = path.join(brainParent, convCoarse)
  const coarseLogsDir = path.join(coarseBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(coarseLogsDir, { recursive: true })
  writeConvBinding(storeHome, convCoarse, dshSidCoarse, ws)

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  const coarseLedgerPath = path.join(handoffsDir, `main-spans-${convCoarse}.json`)
  fs.writeFileSync(coarseLedgerPath, JSON.stringify({
    version: 1,
    conversationId: convCoarse,
    dshSessionId: dshSidCoarse,
    updatedAt: 1000,
    coarseChapters: [
      {
        fromTurn: 1,
        toTurn: 10,
        turns: '1..10',
        topics: ['context-compact'],
        summary: '【工程】第一章 T1..10 全量基线落地；【陪伴/互动】深夜并肩定版 CH1_COARSE_OK',
        isCoarseChapter: true,
        recallableTokens: 5600,
        approxTokensTag: '~5.6k',
        updatedAt: 0,
      },
      {
        fromTurn: 11,
        toTurn: 16,
        turns: '11..16',
        topics: ['relay-dispatch'],
        summary: '【工程】第二章 T11..16 派发护栏；【陪伴/互动】双模型复核 CH2_STRADDLE_OK',
        isCoarseChapter: true,
        recallableTokens: 3200,
        approxTokensTag: '~3.2k',
        updatedAt: 1000,
      },
    ],
    spans: [
      // Same updatedAt=0 fine sub-blocks MUST be swallowed by wider coarse chapter 1..10
      { fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['old'], summary: '细碎旧块1..2不应反切粗章', updatedAt: 0 },
      { fromTurn: 3, toTurn: 6, turns: '3..6', topics: ['old'], summary: '细碎旧块3..6不应反切粗章', updatedAt: 0 },
      // Newer strict sub-interval 12..13 on coarse 11..16 -> must merge as idempotent [修订 T12..13] without splitting 11..16!
      { fromTurn: 12, toTurn: 13, turns: '12..13', topics: ['audit'], summary: '子区间补充修订内容 REV_12_13_OK', updatedAt: 2000 },
      // Partial right-boundary straddle 15..18 on coarse 11..16 -> must keep 11..16 intact and trim incoming to 17..18!
      { fromTurn: 15, toTurn: 18, turns: '15..18', topics: ['tail'], summary: '跨右界尾段 TAIL_17_18_OK', updatedAt: 3000 },
    ],
  }, null, 2), 'utf8')

  const healedSpans = builderMod.loadMainSpansLedgerSync(storeHome, convCoarse, dshSidCoarse)
  assert.equal(healedSpans.length, 3, `Expected exactly 3 healed spans [1..10, 11..16, 17..18], got ${JSON.stringify(healedSpans.map((s) => s.turns))}`)
  assert.equal(healedSpans[0].turns, '1..10')
  assert.ok(healedSpans[0].summary.includes('CH1_COARSE_OK') && !healedSpans[0].summary.includes('细碎旧块'))
  assert.equal(healedSpans[1].turns, '11..16')
  assert.ok(healedSpans[1].summary.includes('CH2_STRADDLE_OK') && healedSpans[1].summary.includes('[修订 T12..13] 子区间补充修订内容 REV_12_13_OK'))
  assert.equal(healedSpans[2].turns, '17..18')
  assert.ok(healedSpans[2].summary.includes('TAIL_17_18_OK'))

  // Verify MCP context_compact preserves `coarseChapters` on disk AND applies idempotent sub-interval revision
  const mcpCoarseClient = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await mcpCoarseClient.handshake()
    const revRes = await mcpCoarseClient.callTool(
      'context_compact',
      {
        spans: [
          { turns: '12..13', topics: ['audit'], summary: '幂等覆写修订 REV_12_13_V2' },
        ],
      },
      {
        'antigravity.google/conversation_id': convCoarse,
        'antigravity.google/root_conversation_id': convCoarse,
      },
    )
    assert.equal(revRes.isError, false, `MCP context_compact revision failed: ${revRes.text}`)
    const persistedAfterMcp = JSON.parse(fs.readFileSync(coarseLedgerPath, 'utf8'))
    assert.ok(Array.isArray(persistedAfterMcp.coarseChapters) && persistedAfterMcp.coarseChapters.length >= 2, `coarseChapters MUST be persisted after MCP write, got ${JSON.stringify(persistedAfterMcp)}`)
    const ch2After = persistedAfterMcp.spans.find((s) => s.turns === '11..16')
    assert.ok(ch2After, 'Coarse chapter 11..16 must NOT be split into fragments')
    assert.ok(ch2After.summary.includes('[修订 T12..13] 幂等覆写修订 REV_12_13_V2'), 'Idempotent revision must replace prior [修订 T12..13]')
    assert.equal(ch2After.summary.includes('REV_12_13_OK'), false, 'Prior [修订 T12..13] text must be replaced cleanly without duplicate accumulation')
  } finally {
    await mcpCoarseClient.close()
  }

  // E2E physical block coalescing + straddlesOutsideRun zero-tombstone guard in buildPreInvocationInjection
  // Use isolated convId/dshSessionId so prior MCP test ledgers cannot pollute this E2E fixture
  const convCoarseE2e = 'conv-t19-coalesce-e2e'
  const dshSidCoarseE2e = 'session-t19-coalesce-e2e'
  const coarseE2eBrainDir = path.join(brainParent, convCoarseE2e)
  const coarseE2eLogsDir = path.join(coarseE2eBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(coarseE2eLogsDir, { recursive: true })
  writeConvBinding(storeHome, convCoarseE2e, dshSidCoarseE2e, ws)

  const coarseE2eLedgerPath = path.join(handoffsDir, `main-spans-${convCoarseE2e}.json`)
  fs.writeFileSync(coarseE2eLedgerPath, JSON.stringify({
    version: 1,
    conversationId: convCoarseE2e,
    dshSessionId: dshSidCoarseE2e,
    updatedAt: 5000,
    coarseChapters: [
      {
        fromTurn: 1,
        toTurn: 10,
        turns: '1..10',
        topics: ['context-compact'],
        summary: '【工程】第一章 T1..10 合并物理块；【陪伴/互动】三块合一零墓碑 COALESCE_CH1_OK',
        isCoarseChapter: true,
        recallableTokens: 5600,
        approxTokensTag: '~5.6k',
        updatedAt: 5000,
      },
      {
        fromTurn: 11,
        toTurn: 16,
        turns: '11..16',
        topics: ['relay-dispatch'],
        summary: '【工程】第二章 T11..16 跨界防丢；【陪伴/互动】半覆盖直出真实摘要 STRADDLE_CH2_OK',
        isCoarseChapter: true,
        recallableTokens: 3200,
        approxTokensTag: '~3.2k',
        updatedAt: 5000,
      },
    ],
    spans: [],
  }, null, 2), 'utf8')

  const trCoarsePath = path.join(coarseE2eLogsDir, 'transcript_full.jsonl')
  const trCoarseLines = []
  let cStep = 1
  for (let t = 1; t <= 20; t++) {
    trCoarseLines.push(JSON.stringify({ step_index: cStep++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮原话需求\n</USER_REQUEST>` }))
    trCoarseLines.push(JSON.stringify({ step_index: cStep++, type: 'PLANNER_RESPONSE', content: `第${t}轮原话结论` }))
  }
  const cCpIdx = cStep++
  trCoarseLines.push(JSON.stringify({ step_index: cCpIdx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.writeFileSync(trCoarsePath, trCoarseLines.join('\n') + '\n', 'utf8')
  const cCpOffset = Buffer.byteLength(trCoarseLines.slice(0, -1).join('\n') + '\n', 'utf8')

  writeStagedHandoff(storeHome, convCoarseE2e, {
    version: 1,
    handoffId: 'h-t19-coalesce',
    conversationId: convCoarseE2e,
    dshSessionId: dshSidCoarseE2e,
    createdAt: Date.now(),
    summaryBlocks: [
      { level: 'L0', turns: '1..2', topics: ['a'], origin: 'auto', recallTag: '[recall: @span:S1-4 turns:1..2]', text: '[Compact turns:1..2 origin:auto] old1 [recall: @span:S1-4 turns:1..2]', facets: { m: { 'alpha.mjs': [1, 2] }, sym: ['fnA'] } },
      { level: 'L0', turns: '3..6', topics: ['b'], origin: 'auto', recallTag: '[recall: @span:S5-10 turns:3..6]', text: '[Compact turns:3..6 origin:auto] old2 [recall: @span:S5-10 turns:3..6]', facets: { m: { 'alpha.mjs': [5], 'beta.mjs': [6] }, sym: ['fnB'] } },
      { level: 'L0', turns: '7..10', topics: ['c'], origin: 'auto', recallTag: '[recall: @span:S11-16 turns:7..10]', text: '[Compact turns:7..10 origin:auto] old3 [recall: @span:S11-16 turns:7..10]', facets: { m: { 'gamma.mjs': [9] }, sym: ['fnC'] } },
      // Straddling physical blocks: B4=11..14 + B5=15..20 against coarse ms=11..16 (B5 has covered 15..16 + uncovered 17..20)
      { level: 'L0', turns: '11..14', topics: ['d'], origin: 'pending', recallTag: '[recall: @span:S17-22 turns:11..14]', text: '[Compact turns:11..14 origin:pending] [待主模型回填] [recall: @span:S17-22 turns:11..14]' },
      { level: 'L0', turns: '15..20', topics: ['e'], origin: 'pending', recallTag: '[recall: @span:S23-30 turns:15..20]', text: '[Compact turns:15..20 origin:pending] [待主模型回填] [recall: @span:S23-30 turns:15..20]' },
    ],
    recallTags: [
      '[recall: @span:S1-4 turns:1..2]',
      '[recall: @span:S5-10 turns:3..6]',
      '[recall: @span:S11-16 turns:7..10]',
      '[recall: @span:S17-22 turns:11..14]',
      '[recall: @span:S23-30 turns:15..20]',
    ],
    recentTurns: [],
  })

  const coalesceBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convCoarseE2e,
    transcriptPath: trCoarsePath,
    artifactDirectoryPath: coarseE2eBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cCpIdx,
    checkpointLineStartOffset: cCpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const cShield = coalesceBuilt.systemMessage
  assert.match(cShield, /\[Compact turns:1\.\.10 tok:~[^\]]+ origin:main\] 【工程】第一章 T1\.\.10 合并物理块；【陪伴\/互动】三块合一零墓碑 COALESCE_CH1_OK/, `Expected 3 physical blocks coalesced into 1 coarse chapter 1..10:\n${cShield}`)
  for (const tag of ['[recall: @span:S1-4 turns:1..2]', '[recall: @span:S5-10 turns:3..6]', '[recall: @span:S11-16 turns:7..10]', '[recall: @span:S17-22 turns:11..14]', '[recall: @span:S23-30 turns:15..20]']) {
    assert.ok(cShield.includes(tag), `Coalesced shield must preserve 100% of @span tags (${tag})`)
  }
  assert.ok(cShield.includes('alpha.mjs') && cShield.includes('beta.mjs') && cShield.includes('gamma.mjs'), 'Coalesced chapter must merge facets from all K physical blocks')
  assert.match(cShield, /\[Compact turns:11\.\.14[^\]]*origin:main\].*STRADDLE_CH2_OK/, 'Straddled B4 (11..14) must keep its own physical turns 11..14')
  assert.match(cShield, /\[Compact turns:15\.\.20[^\]]*origin:pending\] \[Main turns:15\.\.16\] .*STRADDLE_CH2_OK.*\[\/Main\] \[待主模型回填 turns:17\.\.20/, `Half-covered B5 (15..20) must output real [Main turns:15..16] summary with ZERO [已并入] tombstone:\n${cShield}`)
  assert.equal(cShield.includes('[已并入 turns:'), false, `Coalesced + half-covered shield must have ZERO [已并入] tombstones:\n${cShield}`)

  // --- (3) Module 1.2: 155KB UTF-8 byte ceiling + PENDING_BACKFILL_MAX_CHARS=10000 + Step 5 [P1-R2-1] @span parity & handover tail preservation ---
  const convStress = 'conv-t19-utf8-155kb'
  const dshSidStress = 'session-t19-utf8-stress'
  const stressBrainDir = path.join(brainParent, convStress)
  const stressLogsDir = path.join(stressBrainDir, '.system_generated', 'logs')
  fs.mkdirSync(stressLogsDir, { recursive: true })
  writeConvBinding(storeHome, convStress, dshSidStress, ws)

  const stressHandoverDoc = [
    '# 📜 超大中文交接信压测',
    '## 🔒 用户核心铁律约定',
    '1. 铁律一：压测下必须保住 100% 尾段锚点与 @span 锚点对偶性。',
    '## 📊 中段超大中文历史背景',
    '这是一段用于把总字节推过一百五十五千字节红线的纯中文超长历史背景说明文字。'.repeat(550),
    '## 📋 阶段进度看板',
    '- [ ] Stage 26: 压测总护盾 UTF-8 红线守护 (STRESS_STAGE26_CHECKBOX)',
    '## 🚀 最新进展尾段',
    '最新尾段关键进度锚点：STRESS_HANDOVER_TAIL_PRESERVED_V382',
  ].join('\n')
  fs.writeFileSync(path.join(stressBrainDir, 'session_handover_note.md'), stressHandoverDoc, 'utf8')

  const stressTrPath = path.join(stressLogsDir, 'transcript_full.jsonl')
  const stressTrLines = []
  let sStep = 1
  for (let t = 1; t <= 16; t++) {
    stressTrLines.push(JSON.stringify({ step_index: sStep++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮超长中文提问：${'深度技术上下文讨论原话细节记录。'.repeat(100)}\n</USER_REQUEST>` }))
    stressTrLines.push(JSON.stringify({ step_index: sStep++, type: 'PLANNER_RESPONSE', content: `第${t}轮超长中文回答：${'完整架构结论与代码细节验证过程。'.repeat(160)}` }))
  }
  const sCpIdx = sStep++
  stressTrLines.push(JSON.stringify({ step_index: sCpIdx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.writeFileSync(stressTrPath, stressTrLines.join('\n') + '\n', 'utf8')
  const sCpOffset = Buffer.byteLength(stressTrLines.slice(0, -1).join('\n') + '\n', 'utf8')

  const stressBlocks = Array.from({ length: 12 }, (_, idx) => {
    const t = idx + 1
    const tag = `[recall: @span:S${t * 2 - 1}-${t * 2} turns:${t}]`
    if (idx < 8) {
      return {
        level: 'L0',
        turns: `${t}`,
        topics: ['stress'],
        origin: 'main',
        recallTag: tag,
        text: `[Compact turns:${t} topics:stress origin:main] ${'中文重型主模型摘要正文用于推高总护盾字节体积。'.repeat(120)} ${tag}`,
      }
    }
    return {
      level: 'L0',
      turns: `${t}`,
      topics: ['stress'],
      origin: 'pending',
      recallTag: tag,
      text: `[Compact turns:${t} topics:stress origin:pending] [待主模型回填 turns:${t}] ${tag}`,
    }
  })
  writeStagedHandoff(storeHome, convStress, {
    version: 1,
    handoffId: 'h-t19-utf8-stress',
    conversationId: convStress,
    dshSessionId: dshSidStress,
    createdAt: Date.now(),
    summaryBlocks: stressBlocks,
    recallTags: stressBlocks.map((b) => b.recallTag),
    recentTurns: [
      { turn: 15, ts: '2026-11-28T09:00:00Z', user: '重型中文用户输入。'.repeat(300), assistant: '重型中文助手超长输出。'.repeat(650) },
      { turn: 16, ts: '2026-11-28T09:01:00Z', user: '最新一轮重型中文输入。'.repeat(300), assistant: '最新一轮重型中文超长输出。'.repeat(650) },
    ],
  })

  const stressBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convStress,
    transcriptPath: stressTrPath,
    artifactDirectoryPath: stressBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: sCpIdx,
    checkpointLineStartOffset: sCpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const stressShield = stressBuilt.systemMessage
  assert.ok(stressBuilt.staticShieldBytes <= 185_000 && stressBuilt.staticShieldChars <= 155_000, `Wide static skeleton must fit <=185,000B/155,000c, got ${stressBuilt.staticShieldBytes}B / ${stressBuilt.staticShieldChars}c`)
  assert.ok(stressBuilt.systemMessages.length >= 1 && stressBuilt.systemMessages.every((s) => Buffer.byteLength(s, 'utf8') <= 40_000), 'Every safe injectStep must be <= 40,000B')
  assert.ok(stressBuilt.elasticSec3Bytes <= 153_600 && stressBuilt.elasticSec3Chars <= 200_000, `Elastic ## 3 must fit <=153,600B/200,000c, got ${stressBuilt.elasticSec3Bytes}B`)
  for (const tag of stressBuilt.recallTags) {
    assert.ok(stressShield.includes(tag), `[P1-R2-1] Step 5 hard floor MUST preserve 100% @span anchor parity (${tag})`)
  }
  assert.ok(stressShield.includes('STRESS_HANDOVER_TAIL_PRESERVED_V382'), '[P1-R2-1] Step 5 MUST preserve handover tail via re-extraction, never prefix-slicing')

  // Verify 12-turn pending turns render 100% verbatim in unified elastic ## 3 (buildPendingBackfillSlot retired in Stage 38 §5.1.2)
  const convPending12 = 'conv-t19-pending-12'
  const pending12BrainDir = path.join(brainParent, convPending12)
  const pending12LogsDir = path.join(pending12BrainDir, '.system_generated', 'logs')
  fs.mkdirSync(pending12LogsDir, { recursive: true })
  const pending12TrPath = path.join(pending12LogsDir, 'transcript_full.jsonl')
  const p12Lines = []
  let p12Step = 1
  for (let t = 1; t <= 14; t++) {
    p12Lines.push(JSON.stringify({ step_index: p12Step++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮待回填用户原话：${'甲'.repeat(800)}\n</USER_REQUEST>` }))
    p12Lines.push(JSON.stringify({ step_index: p12Step++, type: 'PLANNER_RESPONSE', content: `第${t}轮待回填助手原话：${'乙'.repeat(1200)}` }))
  }
  const p12CpIdx = p12Step++
  p12Lines.push(JSON.stringify({ step_index: p12CpIdx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.writeFileSync(pending12TrPath, p12Lines.join('\n') + '\n', 'utf8')
  const p12CpOffset = Buffer.byteLength(p12Lines.slice(0, -1).join('\n') + '\n', 'utf8')
  writeStagedHandoff(storeHome, convPending12, {
    version: 1,
    handoffId: 'h-t19-p12',
    conversationId: convPending12,
    dshSessionId: 'session-t19-p12',
    createdAt: Date.now(),
    summaryBlocks: [
      { level: 'L0', turns: '1..12', topics: ['p12'], origin: 'pending', recallTag: '[recall: @span:S1-24 turns:1..12]', text: '[Compact turns:1..12 origin:pending] [待主模型回填 turns:1..12] [recall: @span:S1-24 turns:1..12]' },
    ],
    recallTags: ['[recall: @span:S1-24 turns:1..12]'],
    recentTurns: [{ turn: 14, ts: '2026-11-28T09:05:00Z', user: '最新一轮', assistant: '最新回复' }],
  })
  const p12Built = await builderMod.buildPreInvocationInjection({
    conversationId: convPending12,
    transcriptPath: pending12TrPath,
    artifactDirectoryPath: pending12BrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: p12CpIdx,
    checkpointLineStartOffset: p12CpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const p12Shield = p12Built.systemMessage
  assert.equal(p12Shield.includes('### [待回填原话槽'), false, 'buildPendingBackfillSlot must be absent')
  assert.ok(p12Built.staticShieldBytes <= 185_000 && p12Built.elasticSec3Bytes <= 153_600)
  assert.ok(p12Built.systemMessages.length >= 1 && p12Built.systemMessages.every((s) => Buffer.byteLength(s, 'utf8') <= 40_000))
  for (let t = 1; t <= 14; t++) {
    assert.ok(p12Shield.includes(`### Turn #${t}`), `Expected pending/recent Turn #${t} verbatim in unified ## 3`)
  }

  // --- (4) Module 3: openItems answered question auto-close, trailing background wakeup protection, explicit deferred TODO & meta-discussion filter ---
  const openTurns = [
    {
      turn: 1,
      user: '我们讨论一下 v3.8.2 方案',
      assistant: [
        '方案 A 和方案 B 要不要合并？',
        'TODO: 清理 legacy-runner.mjs 旧代码。',
        '这次 v3.8 400k 架构我讲明白了吗？现在可以安心休息了吧？',
        '下一步：排查 `TODO` 语法和 salience.openItems 在 ### 待办与未决事项 里的过滤规则。',
      ].join('\n'),
    },
    {
      turn: 2,
      user: '明白了，选方案 A',
      assistant: '好的，方案 A 已确认。',
      toolRecords: [{ rawName: 'run_command', rawArgs: { CommandLine: 'git status' }, hasResult: true, isError: false, resultDigest: 'clean' }],
    },
    {
      turn: 3,
      user: '检查一下部署前确认',
      assistant: '生产部署配置已就绪，要不要我现在直接执行发布？',
    },
    {
      turn: 4,
      user: 'background job relay-dispatch-9 (relay-dispatch: pipeline p-abc) finished [status: completed]',
      assistant: '[后台唤醒已收到，无新问题]',
    },
  ]
  const activeOpen = builderMod.extractActiveOpenItemsFromTurns(openTurns)
  assert.equal(activeOpen.some((x) => x.includes('方案 A 和方案 B 要不要合并')), false, 'Answered Turn 1 question MUST auto-close after Turn 2 human reply')
  assert.equal(activeOpen.some((x) => x.includes('我讲明白了吗') || x.includes('安心休息')), false, 'Unconditional social sign-off with tech entities (v3.8 400k) MUST be filtered')
  assert.equal(activeOpen.some((x) => x.includes('salience.openItems')), false, 'Meta-discussion of salience.openItems / ### 待办与未决事项 MUST be filtered')
  assert.ok(activeOpen.some((x) => x.includes('TODO: 清理 legacy-runner.mjs')), `Explicit deferred TODO MUST survive unrelated git status and Q&A, got: ${JSON.stringify(activeOpen)}`)
  assert.ok(activeOpen.some((x) => x.includes('要不要我现在直接执行发布')), `Unanswered Turn 3 question MUST survive trailing Turn 4 machine wakeup, got: ${JSON.stringify(activeOpen)}`)

  // --- (5) Module 4: Script self-execution clears ⚠️ [改后未验] while rejecting git diff / cat / data.json / || fallback / error output ---
  const smScriptOk = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '写个回灌脚本并跑通',
      assistant: '已修改并执行完毕',
      toolRecords: [
        { rawName: 'write_file', rawArgs: { Path: path.join(ws, 'scripts', 'backfill.mjs') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'cd C:/ws && node scripts/backfill.mjs --apply' }, hasResult: true, isError: false, resultDigest: 'Done: 19 chapters updated.' },
      ],
    },
  ])
  assert.equal(smScriptOk.breaker.some((b) => b.includes('改后未验')), false, `Clean node script execution must clear 改后未验, got: ${JSON.stringify(smScriptOk.breaker)}`)
  assert.ok(smScriptOk.breaker.some((b) => b.includes('✅ [最新验证')), `Clean node script execution must emit ✅ [最新验证], got: ${JSON.stringify(smScriptOk.breaker)}`)

  const smPs1Ok = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '执行 PowerShell 脚本',
      assistant: '完成',
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: path.join(ws, 'deploy.ps1') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: '& pwsh ./deploy.ps1' }, hasResult: true, isError: false, resultDigest: 'Deployed OK' },
      ],
    },
  ])
  assert.equal(smPs1Ok.breaker.some((b) => b.includes('改后未验')), false, 'PowerShell `& pwsh ./deploy.ps1` must clear 改后未验')

  // Guard 1: `a.js` must NOT falsely match `node data.json`
  const smSubstringGuard = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '修改 a.js',
      assistant: '已修改',
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: path.join(ws, 'a.js') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'node data.json' }, hasResult: true, isError: false, resultDigest: 'ok' },
      ],
    },
  ])
  assert.ok(smSubstringGuard.breaker.some((b) => b.includes('改后未验')), 'a.js must NOT be falsely verified by `node data.json`')

  // Guard 2: `git diff` / `Get-Content` must NOT falsely clear 改后未验
  const smReadonlyGuard = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '查看 diff',
      assistant: '已查看',
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: path.join(ws, 'backfill.mjs') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'git diff backfill.mjs; Get-Content backfill.mjs' }, hasResult: true, isError: false, resultDigest: 'diff ok' },
      ],
    },
  ])
  assert.ok(smReadonlyGuard.breaker.some((b) => b.includes('改后未验')), 'Read-only/VCS commands (git diff, Get-Content) must NOT clear 改后未验')

  // Guard 3: `||` error fallback chain must NOT falsely credit failing left branch
  const smOrFallbackGuard = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '跑脚本带兜底',
      assistant: '完成',
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: path.join(ws, 'backfill.mjs') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'node backfill.mjs || echo fallback' }, hasResult: true, isError: false, resultDigest: 'fallback' },
      ],
    },
  ])
  assert.ok(smOrFallbackGuard.breaker.some((b) => b.includes('改后未验')), '`cmd || fallback` must NOT clear 改后未验')

  // Guard 4: Error output (`Error:` / `ENOENT` / `exit code 1`) must trigger 🚨 and NOT clear 改后未验
  const smErrGuard = builderMod.extractStateMachineFromTurns([
    {
      turn: 1,
      user: '跑脚本但报错',
      assistant: '报错了',
      toolRecords: [
        { rawName: 'edit_file', rawArgs: { Path: path.join(ws, 'backfill.mjs') }, hasResult: true, isError: false },
        { rawName: 'run_command', rawArgs: { CommandLine: 'node backfill.mjs' }, hasResult: true, isError: false, resultDigest: 'Error: ENOENT no such file or directory\nexit code 1' },
      ],
    },
  ])
  assert.ok(smErrGuard.breaker.some((b) => b.includes('改后未验')), 'Script run with Error:/ENOENT must NOT clear 改后未验')
  assert.ok(smErrGuard.breaker.some((b) => b.includes('🚨 [未闭环报错')), 'Script run with Error:/ENOENT must raise 🚨 [未闭环报错]')
})

// ============================================================================
// Stage 35 (`context-compact v3.9.0`): T-CC35-01 .. T-CC35-08
// ============================================================================

function seedStage35L2Store(storeHome, workspacePath, l2Lines) {
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  fs.mkdirSync(paths.snapshotsDir, { recursive: true })
  core.writeFileAtomicSync(
    paths.rpStatePath,
    JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }),
  )
  const pk = kbCommon.deriveWorkspaceProjectKeySync(core, workspacePath)
  const rendered = l2Lines.join('\n')
  const noteHashes = {}
  for (const line of l2Lines) {
    const m = /note:(n_[a-z0-9_]+)/i.exec(line)
    if (m) noteHashes[m[1]] = `hash_${m[1]}`
  }
  const indexData = {
    version: 1,
    updatedAt: new Date().toISOString(),
    scopes: {
      global: { rendered, noteHashes },
      [pk]: { rendered, noteHashes },
    },
    tentativeNotes: [],
  }
  core.writeFileAtomicSync(paths.indexRenderPath, JSON.stringify(indexData, null, 2))
  return { paths, pk, rendered }
}

const CROWN_L2_LINE = '- [PIN preference] 【PIN 核心偏好】长期协作沟通风格与默认输出规范 (note:n_20260101_demo01)'

function buildStage35SmallL2Lines() {
  return [
    CROWN_L2_LINE,
    '- [rule] 多级摘要回退链（云端主路径→词面过滤→本地模型兜底） (note:n_20260101_demo02)',
    '- [rule] relay-dispatch v2.0 主子会话 1+1 按需对齐、100步只读熔断与前端防卡顿基线 (note:n_20260101_demo03)',
    '- [fact] context-compact v3.9.0 双维护盾天花板与方向 A/B 协同基线 (note:n_20260101_demo04)',
    '- [fact] telemetry-bridge v1.7.0 外部健康遥测尾注基线 (note:n_20260101_demo05)',
    '- [fact] AGY 右侧栏上下文与 API 计费监控插件基线 (note:n_20260101_demo06)',
  ]
}

function buildStage35Full5500L2Lines() {
  const lines = [
    CROWN_L2_LINE,
    '- [rule] 多级摘要回退链与离线过滤基线规则 (note:n_20260101_demo02)',
    '- [rule] relay-dispatch v2.0 主子会话按需对齐与只读步数熔断规则 (note:n_20260101_demo03)',
  ]
  for (let i = 1; i <= 35; i++) {
    const id = `n_20260101_demo1${String(i).padStart(3, '0')}`
    lines.push(`- [fact] 跨会话验证工程事实记录第 ${String(i).padStart(2, '0')} 条：核心架构组件边界检查与回归基线确认 FACT_ITEM_${i}_OK (note:${id})`)
  }
  return lines
}

function writeMinimalCheckpointTranscript(trPath, cpIdx = 389) {
  fs.mkdirSync(path.dirname(trPath), { recursive: true })
  const line = JSON.stringify({ step_index: cpIdx, type: 'CHECKPOINT', status: 'DONE' }) + '\n'
  fs.writeFileSync(trPath, line, 'utf8')
  return 0
}

// T-CC35-01: 400+ turn incident reproduction under Candidate C wide shield (45 protected blocks, 66 @span, 10.8KB jumbo — 100% verbatim, multi-step <=40KB/frame)
test('20. T-CC35-01: 400+ turn incident reproduction (45 blocks, 66 @span, 10.8KB jumbo) 100% verbatim in 600-turn protected window & <=40KB/step', async () => {
  const dir = path.join(tmpRoot, 'cc35-01')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain', 'conv-cc35-01')
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })

  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  const convId = 'conv-cc35-01'
  const dshSid = 'session-cc35-01'
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 389)

  fs.writeFileSync(
    path.join(brainDir, 'session_handover_note.md'),
    [
      '# 📜 Stage 35 生产复现交接信',
      '## 🔒 用户核心铁律约定',
      '1. 严禁修改底层无损账本与 L0 归档。',
      '2. 护盾总长硬锁 <= 21,500 UTF-8 bytes 且 <= 13,000 chars。',
      '## 📊 历史进度',
      '背景填充段落：'.repeat(300),
      '## 🚀 最新进展尾段',
      '尾段关键验收锚点：HANDOVER_TAIL_CC35_01',
    ].join('\n'),
    'utf8',
  )

  // Build 45 origin:main L0 blocks covering T1..405 (66 total @span tags, with block #42 = T337..360 ~10.8KB jumbo)
  const blocks = []
  const allExpectedSpans = []
  const allTags = []
  let seqCursor = 7
  for (let i = 0; i < 45; i++) {
    const f = i * 9 + 1
    const t = f + 8
    const spanCountThisBlock = i < 21 ? 2 : 1 // 21*2 + 24*1 = 66 spans!
    const blockTags = []
    for (let s = 0; s < spanCountThisBlock; s++) {
      const sStart = seqCursor
      const sEnd = seqCursor + 80
      seqCursor += 90
      const spanId = `@span:S${sStart}-${sEnd}`
      allExpectedSpans.push(spanId)
      const tag = `[recall: ${spanId} turns:${f}..${t}]`
      blockTags.push(tag)
      allTags.push(tag)
    }
    const isJumbo = i === 41 // 4th from end -> enters recentK=4 as jumbo block (~10.8KB)!
    const bodyProse = isJumbo
      ? `【工程】第${i + 1}章巨无霸多阶段合并记录：${'完成复杂状态机、多模型对抗审查、跨包契约同步与全量回归核验细节记录。'.repeat(115)}；【陪伴/互动】用户深夜并肩打磨并确认双轨保真原则。`
      : `【工程】第${i + 1}章完成模块 stage-${i + 1}.mjs 核心重构与回归验证 PASS；【陪伴/互动】用户并肩推进第${i + 1}章目标。`
    blocks.push({
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~4.8k',
      topics: ['context-compact', `mod-${(i % 5) + 1}`],
      origin: 'main',
      recallTag: blockTags[0],
      recallTags: blockTags,
      text: `[Compact turns:${f}..${t} tok:~4.8k topics:context-compact,mod-${(i % 5) + 1} origin:main] ${bodyProse} ${blockTags.join(' ')}`,
    })
  }
  assert.equal(allExpectedSpans.length, 66)
  assert.ok(Buffer.byteLength(blocks[41].text, 'utf8') >= 9500, 'Block #42 must be a real ~10KB jumbo block')

  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_01_prod_repro',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks,
    recallTags: allTags,
    recentTurns: [
      { turn: 402, ts: '2026-11-30 20:01', user: '检查护盾截断根因', assistant: '已定位 58k/155KB 天花板撞上宿主 24KB 截断墙。' },
      { turn: 403, ts: '2026-11-30 20:05', user: '确认倒置配额方案', assistant: '采用 P0->P1(L2)->P2(Sec3)->P3(Sec1.5)->P4(Sec1) 倒置锁仓。' },
      { turn: 404, ts: '2026-11-30 20:10', user: '补充方向 A Era 机制', assistant: '已纳入 eraChapters 非破坏性异步元压缩。' },
      { turn: 405, ts: '2026-11-30 20:15', user: '执行生产复现验证', assistant: '正在验证 45 块 66 @span 零截断交付。' },
    ],
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 389,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.ok(built.staticShieldBytes <= 185_000, `Wide shield bytes violated: ${built.staticShieldBytes} > 185000`)
  assert.ok(built.staticShieldChars <= 155_000, `Wide shield chars violated: ${built.staticShieldChars} > 155000`)
  assert.ok(built.systemMessages.length >= 1 && built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000), 'Every injectStep must be <= 40,000 UTF-8 bytes')

  const idx1 = shield.indexOf('\n## 1. ')
  const idx15 = shield.indexOf('\n## 1.5 ')
  const idx3 = shield.indexOf('\n## 3. ')
  const idx4 = shield.indexOf('\n## 4. ')
  assert.ok(idx1 >= 0 && idx15 > idx1 && idx4 > idx15 && idx3 > idx4, `All 4 main sections must exist in strict order with ## 4 L2 before ## 3 (idx1=${idx1}, idx15=${idx15}, idx4=${idx4}, idx3=${idx3})`)
  assert.ok(shield.includes('note:n_20260101_demo01'), 'Pinned crown note MUST survive')
  assert.ok(shield.includes('HANDOVER_TAIL_CC35_01'), 'Handover tail marker MUST survive')

  // All 45 chapters (T1..405 <= 600 protected window), INCLUDING 10.8KB jumbo block #42, MUST render 100% verbatim!
  for (let i = 0; i < 45; i++) {
    const f = i * 9 + 1
    const t = f + 8
    assert.ok(shield.includes(`[Compact turns:${f}..${t}`), `Protected chapter #${i + 1} [Compact turns:${f}..${t}] MUST render verbatim!`)
  }
  assert.ok(shield.includes(blocks[41].text), '10.8KB jumbo block #42 MUST render 100% verbatim with zero truncation in protected zone!')
  assert.equal(shield.includes('[Era-Idx'), false, 'Wide shield must NEVER emit [Era-Idx')
  // All 66 @span anchors MUST exist 100%
  for (const spanId of allExpectedSpans) {
    assert.ok(shield.includes(spanId), `All 66 @span anchors must survive (${spanId} missing)`)
  }
  assert.equal(shield.includes('[Era归并提示]'), false, 'currentTurn=405 <= 600 protected window MUST NOT emit [Era归并提示]')
})

// T-CC35-02: Dual-dimension inverted floor quota (full 5.5KB L2 vs 850B surplus recycling vs heavy smBase vs pure ASCII <1.65 B/c)
test('21. T-CC35-02: dual-dimension inverted floor quota, full 5.5KB L2, surplus recycling >=3000B, heavy smBase cap & pure-ASCII Step E2b L2 protection', async () => {
  const dir = path.join(tmpRoot, 'cc35-02')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  const runGroup = async (groupName, { l2Lines, blocks, handoverText, inFlightAction, todoSteps, recentTurns }) => {
    const gDir = path.join(dir, groupName)
    const storeHome = path.join(gDir, 'dsh')
    const brainDir = path.join(gDir, 'brain', `conv-${groupName}`)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(brainDir, { recursive: true })
    const { paths } = seedStage35L2Store(storeHome, ws, l2Lines)
    const convId = `conv-${groupName}`
    const dshSid = `session-${groupName}`
    writeConvBinding(storeHome, convId, dshSid, ws)
    const cpOffset = writeMinimalCheckpointTranscript(trPath, 200)
    if (handoverText) {
      fs.writeFileSync(path.join(brainDir, 'session_handover_note.md'), handoverText, 'utf8')
    }
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: `ho_${groupName}`,
      conversationId: convId,
      dshSessionId: dshSid,
      createdAt: Date.now(),
      summaryBlocks: blocks,
      recallTags: blocks.map((b) => b.recallTag),
      stateMachine: {
        breaker: ['✅ [最新验证 @turn:42]: node --test (pass 27 / fail 0)'],
        inFlightAction,
        todoSteps,
        gitHead: '🌿 [Git 基线]: main (abc1234)',
      },
      recentTurns,
    })
    const built = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 200,
      checkpointLineStartOffset: cpOffset,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    const snapFiles = fs.existsSync(paths.snapshotsDir) ? fs.readdirSync(paths.snapshotsDir) : []
    return { built, snapFiles }
  }

  const heavyBlocks42 = Array.from({ length: 45 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~4.5k',
      topics: ['context-compact', 'stage35'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~4.5k topics:context-compact,stage35 origin:main] 【工程】第${i + 1}章完成核心引擎状态机、缓存感知调度与双维配额校验细节记录，${'深入验证多阶段无损压缩边界防御与全链路状态收敛不变量，'.repeat(4)}确保零回归；【陪伴/互动】user 与助手共同复核第${i + 1}章进展并确认零截断原则 ${tag}`,
    }
  })
  const heavyHandover20k = [
    '# 📜 超大纯中文交接笔记',
    '## 🔒 用户核心铁律约定',
    '1. 铁律一：绝不前缀腰斩最新进展尾段。',
    '## 📊 历史长文',
    '这是纯中文历史背景填充用于把交接笔记推至二十千字节以上的测试文本段落。'.repeat(240),
    '## 🚀 最新进展尾段',
    '关键尾段存活锚点：TAIL_SURVIVED_UNDER_HEAVY_SM',
  ].join('\n')
  const heavyInFlight = `⚡ [压缩前在途动作 @turn:280]: ${'正在执行长链路多文件跨仓库分析与字节对齐校验操作详情。'.repeat(35)}`
  const heavyTodos = Array.from({ length: 8 }, (_, idx) => `- ${idx === 0 ? '[▶]' : (idx < 4 ? '[ ]' : '[x]')} 第${idx + 1}项超长任务描述：${'核心模块验证与跨端镜像字节级同步细节检查。'.repeat(4)}`)
  const longRecent4 = Array.from({ length: 4 }, (_, idx) => ({
    turn: 281 + idx,
    ts: `2026-11-30 21:0${idx}`,
    user: `第 ${281 + idx} 轮长用户输入：${'详细核对双维配额与回流逻辑。'.repeat(25)}`,
    assistant: `第 ${281 + idx} 轮长助手输出：${'已完成全链路推导、边界验算与回归结论。'.repeat(45)} TURN_TAIL_${281 + idx}`,
  }))

  // Group 1: Full ~5.5KB L2 + heavy smBase + 20KB pure-Chinese handover (Candidate C wide static skeleton <=260KB/180Kc, <=40KB/step)
  const fullL2Lines = buildStage35Full5500L2Lines()
  assert.ok(Buffer.byteLength(fullL2Lines.join('\n'), 'utf8') >= 5000, 'Full L2 fixture must be ~5.5KB')
  const g1 = await runGroup('g1-full-l2', {
    l2Lines: fullL2Lines,
    blocks: heavyBlocks42,
    handoverText: heavyHandover20k,
    inFlightAction: heavyInFlight,
    todoSteps: heavyTodos,
    recentTurns: longRecent4,
  })
  const s1 = g1.built.systemMessage
  assert.ok(g1.built.staticShieldBytes <= 185_000, `G1 staticShieldBytes=${g1.built.staticShieldBytes} > 185000`)
  assert.ok(g1.built.staticShieldChars <= 155_000, `G1 staticShieldChars=${g1.built.staticShieldChars} > 155000`)
  assert.ok(g1.built.systemMessages.length >= 1 && g1.built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.ok(g1.built.elasticSec3Bytes <= 153_600 && g1.built.elasticSec3Chars <= 200_000)
  const sec15G1 = (s1.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''
  const sec15G1Full = `## 1.5 ${sec15G1}`
  assert.ok(Buffer.byteLength(sec15G1Full, 'utf8') <= 12_000, `G1 ## 1.5 must be <= 12000B, got ${Buffer.byteLength(sec15G1Full, 'utf8')}`)
  assert.ok(sec15G1Full.length <= 7_000, `G1 ## 1.5 must be <= 7000c, got ${sec15G1Full.length}`)
  assert.ok(sec15G1Full.includes('TAIL_SURVIVED_UNDER_HEAVY_SM'), 'G1 ## 1.5 MUST preserve handover tail under heavy smBase!')
  assert.ok(s1.includes('note:n_20260101_demo01'), 'G1 MUST keep pinned crown')
  for (let i = 1; i <= 35; i++) {
    assert.ok(s1.includes(`FACT_ITEM_${i}_OK`), `G1 full 5.5KB L2 MUST preserve all 35 [fact] items (missing #${i})`)
  }
  for (const blk of heavyBlocks42) {
    assert.ok(s1.includes(blk.text), `G1 protected block ${blk.turns} MUST render 100% verbatim`)
  }
  assert.ok(s1.includes('### Turn #281') && s1.includes('### Turn #284'), 'G1 ## 3 MUST preserve all 4 turns verbatim')
  assert.ok(g1.snapFiles.length > 0, 'G1 MUST commit L2 snapshot on disk')

  // Group 2: Same fixture with small ~850B L2 -> both groups preserve 100% of all 45 protected chapters verbatim!
  const g2 = await runGroup('g2-small-l2', {
    l2Lines: buildStage35SmallL2Lines(),
    blocks: heavyBlocks42,
    handoverText: heavyHandover20k,
    inFlightAction: heavyInFlight,
    todoSteps: heavyTodos,
    recentTurns: longRecent4,
  })
  const s2 = g2.built.systemMessage
  assert.ok(g2.built.staticShieldBytes <= 185_000 && g2.built.staticShieldChars <= 155_000)
  assert.ok(g2.built.systemMessages.length >= 1 && g2.built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  for (const blk of heavyBlocks42) {
    assert.ok(s2.includes(blk.text), `G2 protected block ${blk.turns} MUST render 100% verbatim`)
  }

  // Group 3: Pure English/ASCII path-dense session + healthy 2,400B L2 (15 [fact]) -> 100% verbatim protected blocks + 100% healthy L2!
  const asciiBlocks = Array.from({ length: 40 }, (_, i) => {
    const f = i * 4 + 1
    const t = f + 3
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~2.2k',
      topics: ['ascii-paths', 'engine'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~2.2k topics:ascii-paths,engine origin:main] Refactored packages/core/module_${i + 1}/src/handlers/pipeline_stage_${i + 1}_controller.mjs and verified unit tests in test/integration/stage_${i + 1}_verification.test.mjs with deterministic fixtures and clean exports. ${tag}`,
    }
  })
  const healthyL2Lines = [
    CROWN_L2_LINE,
    ...Array.from({ length: 15 }, (_, i) => `- [fact] Verified ASCII architecture invariant #${i + 1} across workspace services HEALTHY_ASCII_FACT_${i + 1}_OK (note:n_20260101_demo2${String(i + 1).padStart(3, '0')})`),
  ]
  const g3 = await runGroup('g3-pure-ascii', {
    l2Lines: healthyL2Lines,
    blocks: asciiBlocks,
    handoverText: '# ASCII Handover\n- [ ] Complete ASCII dual-budget validation\nASCII_HANDOVER_TAIL_OK',
    inFlightAction: '',
    todoSteps: [],
    recentTurns: [
      { turn: 159, ts: '2026-11-30 21:20', user: 'Audit all 40 English path modules and check char budget.', assistant: 'Verified module paths across packages/core/module_1..40: '.repeat(35) },
      { turn: 160, ts: '2026-11-30 21:21', user: 'Confirm healthy L2 facts stay intact.', assistant: 'Wide shield keeps all 40 protected blocks and healthy L2 intact: '.repeat(35) },
    ],
  })
  const s3 = g3.built.systemMessage
  assert.ok(g3.built.staticShieldChars <= 155_000, `G3 pure-ASCII staticShieldChars=${g3.built.staticShieldChars} > 155000`)
  assert.ok(g3.built.staticShieldBytes <= 185_000, `G3 pure-ASCII staticShieldBytes=${g3.built.staticShieldBytes} > 185000`)
  assert.ok(g3.built.systemMessages.length >= 1 && g3.built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.ok(s3.includes('note:n_20260101_demo01'), 'G3 MUST preserve pinned crown')
  for (let i = 1; i <= 15; i++) {
    assert.ok(s3.includes(`HEALTHY_ASCII_FACT_${i}_OK`), `G3 MUST protect all 15 healthy [fact] items (missing #${i})`)
  }
  for (const blk of asciiBlocks) {
    assert.ok(s3.includes(blk.text), `G3 protected block ${blk.turns} MUST render 100% verbatim`)
  }
  assert.ok(g3.snapFiles.length > 0, 'G3 MUST commit L2 snapshot on disk')
})

// T-CC35-03: Direction B primitives exact boundaries (84B/36c, maxBytes<3, linkStart===0) + Tier-2 compact native @span zero loss
test('22. T-CC35-03: clipUtf8Safe tiny/linkStart=0 guards, clipDualTrackUtf8 exact 84B/36c conservation & Tier-2 65+1 tombstone 100% legal @span zero loss', async () => {
  // 1) clipUtf8Safe extreme edges
  assert.equal(builderMod.clipUtf8Safe('中文测试', 0), '')
  const tiny2 = builderMod.clipUtf8Safe('中文测试', 2)
  assert.ok(Buffer.byteLength(tiny2, 'utf8') <= 2 && tiny2.length <= 2, `maxBytes=2 must never overflow, got "${tiny2}" (${Buffer.byteLength(tiny2, 'utf8')}B)`)
  const tinyAscii2 = builderMod.clipUtf8Safe('abcdef', 2)
  assert.equal(tinyAscii2, 'ab')

  const linkAtZero = '[超长链接标题甲乙丙丁戊己庚辛](https://example.com/very/long/path/spec.md)'
  const clippedLink0 = builderMod.clipUtf8Safe(linkAtZero, 18)
  assert.ok(Buffer.byteLength(clippedLink0, 'utf8') <= 18, `linkStart=0 clip must be <= 18B, got ${Buffer.byteLength(clippedLink0, 'utf8')}B`)
  assert.equal(/\[[^\]]+\]\([^)]*…/.test(clippedLink0), false, `Must never emit broken dangling Markdown link: ${clippedLink0}`)
  assert.ok(clippedLink0.includes('超长'), `linkStart=0 should extract plain label text: ${clippedLink0}`)

  // 2) clipDualTrackUtf8 exact boundaries (84B, 36c) and (96B, 42c)
  const dualProse = `【工程】完成 [规范](https://example.com/a) 的双维字节与字符守恒裁剪算法及全链路验证测试，确保零溢出与零截断残留：${'架构细节记录。'.repeat(25)}；【陪伴/互动】user 与助手共同确认在极端高压下也要同时保住工程结论与陪伴温度细节。`
  const clip84 = builderMod.clipDualTrackUtf8(dualProse, 84, { maxChars: 36 })
  assert.ok(Buffer.byteLength(clip84, 'utf8') <= 84, `clipDualTrackUtf8(84B, 36c) overflowed bytes: ${Buffer.byteLength(clip84, 'utf8')}B -> ${clip84}`)
  assert.ok(clip84.length <= 36, `clipDualTrackUtf8(84B, 36c) overflowed chars: ${clip84.length}c -> ${clip84}`)
  assert.ok(clip84.includes('【工程】') && clip84.includes('【陪伴'), `clipDualTrackUtf8(84B, 36c) must keep BOTH tracks: ${clip84}`)
  assert.equal(/\[[^\]]+\]\([^)]*…/.test(clip84), false, `clipDualTrackUtf8 must not emit broken MD link: ${clip84}`)

  const clip96 = builderMod.clipDualTrackUtf8(dualProse, 96, { maxChars: 42 })
  assert.ok(Buffer.byteLength(clip96, 'utf8') <= 96 && clip96.length <= 42)
  assert.ok(clip96.includes('【工程】') && clip96.includes('【陪伴'))

  // 3) E2E 65 pure-Chinese blocks + 1 early orphaned pure tombstone block + 5.5KB L2 -> Tier-2 [Era-Idx ...] with 100% legal @span zero loss
  const dir = path.join(tmpRoot, 'cc35-03')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain', 'conv-cc35-03')
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
  const convId = 'conv-cc35-03'
  const dshSid = 'session-cc35-03'
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 400)

  const blocks66 = []
  const expectedSpans = []
  // Block 0: early orphaned pure tombstone (no matching host in early or recent!)
  const orphanSpan = '@span:S1-8'
  expectedSpans.push(orphanSpan)
  blocks66.push({
    level: 'L0',
    turns: '1..2',
    approxTokensTag: '~1.2k',
    topics: ['orphan-tomb'],
    origin: 'main',
    recallTag: `[recall: ${orphanSpan} turns:1..2]`,
    text: `[Compact turns:1..2 tok:~1.2k topics:orphan-tomb origin:main] [已并入 turns:999..1005 主模型摘要] [recall: ${orphanSpan} turns:1..2]`,
  })
  for (let i = 1; i <= 85; i++) {
    const f = i * 5 + 1
    const t = f + 4
    const spanId = `@span:S${f * 10}-${t * 10}`
    expectedSpans.push(spanId)
    const tag = `[recall: ${spanId} turns:${f}..${t}]`
    blocks66.push({
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3.6k',
      topics: ['context-compact', `tier2-${(i % 4) + 1}`],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~3.6k topics:context-compact,tier2-${(i % 4) + 1} origin:main] 【工程】第${i}章纯中文高压重型摘要内容测试段落，包含架构边界与验证记录：${'状态机与双维预算压测详情记录。'.repeat(10)}；【陪伴/互动】第${i}章双轨记忆完整留存测试。 ${tag}`,
    })
  }
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_03_tier2',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks66,
    recallTags: blocks66.map((b) => b.recallTag),
    recentTurns: [{ turn: 435, ts: '2026-11-30 21:30', user: '检查 Tier-2 折叠', assistant: '确认全部 @span 零丢弃。' }],
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 400,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.ok(built.staticShieldBytes <= 185_000, `T-CC35-03 staticShieldBytes=${built.staticShieldBytes}`)
  assert.ok(built.staticShieldChars <= 155_000, `T-CC35-03 staticShieldChars=${built.staticShieldChars}`)
  assert.ok(built.systemMessages.length >= 2 && built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000), 'Multi-step frames must each stay <= 40,000B')
  assert.equal(shield.includes('[Era-Idx'), false, `Candidate C must NEVER emit [Era-Idx ...]:\n${shield.slice(0, 2000)}`)
  for (let i = 1; i <= 85; i++) {
    assert.ok(shield.includes(`第${i}章双轨记忆完整留存测试。`), `Protected chapter #${i} prose must survive 100% verbatim`)
  }
  const nativeLegalRe = /^(?:@?span:)?S(\d+)\s*-\s*(\d+)(?:\+S\d+-\d+)*(?:\s+turns:[\d,..-]+)?$/i
  assert.equal(/@span:S\d+-\d+\.\./.test(shield), false, 'Must NEVER emit illegal @span:S... .. pseudo-range syntax')
  for (const sp of expectedSpans) {
    assert.ok(shield.includes(sp), `All 86 @span (including orphan tombstone ${orphanSpan}) must survive 100% (missing ${sp})`)
    assert.ok(nativeLegalRe.test(sp), `Extracted span must match index.js:3381 legal syntax: ${sp}`)
  }
})

// T-CC35-04: Direction A MCP context_compact era_spans full validation, 600-turn protected window, intra-batch overlap, fromTurn order, 3600B soft-clip & non-destructive 3-way write
test('23. T-CC35-04: Direction A MCP era_spans gates, 600-turn protected guard, intra-batch overlap, fromTurn sort preservation, 3600B soft-clip & Super-Era upgrade', async () => {
  const dir = path.join(tmpRoot, 'cc35-04')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const rpWs = path.join(dir, 'isolated-domain')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(rpWs, { recursive: true })

  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))

  const convId = 'conv-cc35-04-main'
  const subConvId = 'conv-cc35-04-sub'
  const dshSid = 'session-cc35-04'
  writeConvBinding(storeHome, convId, dshSid, ws)

  // Seed intentionally reverse-updatedAt spans (covering 1..180) plus a physical handoff with:
  // - 1..180 main blocks (18 blocks of 10 turns each)
  // - 181..190 pending block
  // - 191..195,198..200 comma block (gap at 196..197)
  // - 201..210 main block (currentTurn = 210)
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  const reverseSpans = []
  for (let i = 0; i < 18; i++) {
    const f = i * 10 + 1
    const t = f + 9
    reverseSpans.push({
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['stage35'],
      summary: `旧章 ${i + 1} 原文摘要 T${f}..${t}`,
      origin: 'main',
      isCoarseChapter: true,
      recallableTokens: 3000,
      approxTokensTag: '~3k',
      updatedAt: 50_000 - i * 100, // Deliberately reverse updatedAt order!
    })
  }
  const ledgerPath = path.join(handoffsDir, `main-spans-${convId}.json`)
  const canonSessLedgerPath = path.join(handoffsDir, `main-spans-session-cc35-04.json`)
  const legacySessLedgerPath = path.join(handoffsDir, `main-spans-session-session-cc35-04.json`)
  const initialLedgerObj = {
    version: 1,
    conversationId: convId,
    dshSessionId: dshSid,
    commitNow: false,
    updatedAt: 60_000,
    spans: reverseSpans,
    coarseChapters: reverseSpans,
  }
  fs.writeFileSync(ledgerPath, JSON.stringify(initialLedgerObj, null, 2), 'utf8')
  fs.writeFileSync(canonSessLedgerPath, JSON.stringify(initialLedgerObj, null, 2), 'utf8')

  const handoffBlocks = [
    ...Array.from({ length: 18 }, (_, i) => {
      const f = i * 10 + 1
      const t = f + 9
      return {
        level: 'L0',
        turns: `${f}..${t}`,
        topics: ['stage35'],
        origin: 'main',
        recallTag: `[recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`,
        text: `[Compact turns:${f}..${t} origin:main] 章 ${i + 1} [recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`,
      }
    }),
    { level: 'L0', turns: '181..190', topics: ['stage35'], origin: 'pending', recallTag: '[recall: @span:S362-380 turns:181..190]', text: '[Compact turns:181..190 origin:pending] [待主模型回填 turns:181..190] [recall: @span:S362-380 turns:181..190]' },
    { level: 'L0', turns: '191..195,198..200', topics: ['stage35'], origin: 'main', recallTag: '[recall: @span:S382-400 turns:191..195,198..200]', text: '[Compact turns:191..195,198..200 origin:main] 逗号块 [recall: @span:S382-400 turns:191..195,198..200]' },
    { level: 'L0', turns: '201..210', topics: ['stage35'], origin: 'main', recallTag: '[recall: @span:S402-420 turns:201..210]', text: '[Compact turns:201..210 origin:main] 最新 [recall: @span:S402-420 turns:201..210]' },
  ]
  const handoffPath = writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_04',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: handoffBlocks,
    recallTags: handoffBlocks.map((b) => b.recallTag),
    recentTurns: [{ turn: 810, ts: '2026-11-30 21:40', user: 'u', assistant: 'a' }],
  })
  const handoffBeforeRaw = fs.readFileSync(handoffPath, 'utf8')

  const mainMeta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
  const subMeta = { 'antigravity.google/conversation_id': subConvId, 'antigravity.google/parent_conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()

    // (1a) Subagent reject
    const subRes = await client.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 110, summary: 'sub era' }] }, subMeta)
    assert.equal(subRes.isError, true)
    assert.match(subRes.text, /COMPACT_E_SUBAGENT_READONLY/)

    // (2) turns:"auto", too narrow 1..2, empty {} -> COMPACT_E_INVALID_ARGS; protected window to_turn > 210 (810-600) -> COMPACT_E_ERA_PROTECTED_WINDOW
    for (const badArg of [
      { era_spans: [{ turns: 'auto', summary: 'bad auto' }] },
      { era_spans: [{ from_turn: 1, to_turn: 2, summary: 'too short' }] },
      {},
    ]) {
      const r = await client.callTool('context_compact', badArg, mainMeta)
      assert.equal(r.isError, true, `Expected error for ${JSON.stringify(badArg)}`)
      assert.match(r.text, /COMPACT_E_INVALID_ARGS/)
    }
    const protWinRes = await client.callTool('context_compact', { era_spans: [{ from_turn: 180, to_turn: 211, summary: 'crosses 600-turn protected cutoff 210' }] }, mainMeta)
    assert.equal(protWinRes.isError, true)
    assert.match(protWinRes.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)

    // (3) Covering pending (171..190) or comma-block gap (191..200 has gap 196..197) -> COMPACT_E_ERA_UNCOVERED
    const pendingRes = await client.callTool('context_compact', { era_spans: [{ from_turn: 171, to_turn: 190, summary: 'crosses pending' }] }, mainMeta)
    assert.equal(pendingRes.isError, true)
    assert.match(pendingRes.text, /COMPACT_E_ERA_UNCOVERED/)

    const gapRes = await client.callTool('context_compact', { era_spans: [{ from_turn: 191, to_turn: 200, summary: 'has comma gap' }] }, mainMeta)
    assert.equal(gapRes.isError, true)
    assert.match(gapRes.text, /COMPACT_E_ERA_UNCOVERED/)

    // (4) Straddling physical block boundary (1..115 cuts block 111..120!) -> COMPACT_E_ERA_BOUNDARY
    const bndRes = await client.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 115, summary: 'cuts 111..120' }] }, mainMeta)
    assert.equal(bndRes.isError, true)
    assert.match(bndRes.text, /COMPACT_E_ERA_BOUNDARY/)

    // (5) Intra-batch overlap [{1..80}, {61..120}] -> COMPACT_E_ERA_OVERLAP
    const batchOverlapRes = await client.callTool('context_compact', {
      era_spans: [
        { from_turn: 1, to_turn: 80, summary: 'era 1' },
        { from_turn: 61, to_turn: 120, summary: 'era 2 overlaps era 1' },
      ],
    }, mainMeta)
    assert.equal(batchOverlapRes.isError, true)
    assert.match(batchOverlapRes.text, /COMPACT_E_ERA_OVERLAP/)

    // (6) Pure era_spans (rawSpans=[]) with >3600B dual-track summary -> 3-way write, spans strictly fromTurn sorted, commitNow=false, handoff untouched, soft-clipped <=3600B
    const oversizedEraSummary = `【工程】第一纪元超级总结：${'完成多层上下文架构演进与跨模型验证细节全记录。'.repeat(65)}；【陪伴/互动】用户深夜并肩突破关键里程碑细节记录：${'温情陪伴互动片段。'.repeat(40)}`
    assert.ok(Buffer.byteLength(oversizedEraSummary, 'utf8') > 3600)
    const okEraRes = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 120, topics: ['context-compact', 'stage35'], summary: oversizedEraSummary }],
    }, mainMeta)
    assert.equal(okEraRes.isError, false, `Pure era_spans failed: ${okEraRes.text}`)
    assert.match(okEraRes.text, /\[Compact-Ledger OK\]/)
    assert.match(okEraRes.text, /Recorded 1 eraChapter\(s\) \(era:1\.\.120/)
    assert.match(okEraRes.text, /activate on next window/)
    assert.match(okEraRes.text, /\[Era-Clipped to 3600B\]/)

    // Verify 3-way ledgers on disk
    for (const lp of [ledgerPath, canonSessLedgerPath, legacySessLedgerPath]) {
      assert.equal(fs.existsSync(lp), true, `Expected ledger written: ${lp}`)
      const saved = JSON.parse(fs.readFileSync(lp, 'utf8'))
      assert.equal(saved.commitNow, false, 'Pure era_spans MUST keep commitNow === false')
      assert.equal(saved.spans.length, 18, 'Underlying spans MUST NOT be deleted or mutated')
      assert.equal(saved.coarseChapters.length, 18, 'Underlying coarseChapters MUST remain intact')
      // Verify strict fromTurn ascending order (NOT regressed to updatedAt reverse order!)
      for (let k = 1; k < saved.spans.length; k++) {
        assert.ok(saved.spans[k].fromTurn > saved.spans[k - 1].fromTurn, `spans must stay strictly fromTurn ascending at idx ${k}`)
      }
      assert.equal(saved.eraChapters.length, 1)
      assert.equal(saved.eraChapters[0].turns, '1..120')
      assert.ok(Buffer.byteLength(saved.eraChapters[0].summary, 'utf8') <= 3600, 'Persisted Era summary must be soft-clipped <= 3600B')
      assert.ok(Buffer.byteLength(saved.eraChapters[0].summary, 'utf8') > 1200, '3600B Era cap must preserve far more than old 1200B cap')
      assert.ok(saved.eraChapters[0].summary.includes('【工程】') && saved.eraChapters[0].summary.includes('【陪伴'), 'Clipped Era summary must retain both tracks')
    }
    assert.equal(fs.readFileSync(handoffPath, 'utf8'), handoffBeforeRaw, 'handoff-*.json MUST remain 100% untouched by pure era_spans')

    // (7a) Cross-call partial overlap 81..180 -> COMPACT_E_ERA_OVERLAP
    const partialOverlapRes = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 81, to_turn: 180, summary: 'partial overlap with 1..120' }],
    }, mainMeta)
    assert.equal(partialOverlapRes.isError, true)
    assert.match(partialOverlapRes.text, /COMPACT_E_ERA_OVERLAP/)

    // (7b) Strict sub-interval contained inside 1..120 -> COMPACT_E_ERA_OVERLAP
    const subOverlapRes = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 11, to_turn: 60, summary: 'contained in 1..120' }],
    }, mainMeta)
    assert.equal(subOverlapRes.isError, true)
    assert.match(subOverlapRes.text, /COMPACT_E_ERA_OVERLAP/)

    // (7c) Super-Era 1..180 cleanly supersedes 1..120 -> eraChapters.length === 1
    const superEraRes = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 180, topics: ['super-era'], summary: '【工程】合并 1..180 大纪元 | 【陪伴】全程同行' }],
    }, mainMeta)
    assert.equal(superEraRes.isError, false, `Super-Era failed: ${superEraRes.text}`)
    const afterSuper = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    assert.equal(afterSuper.eraChapters.length, 1)
    assert.equal(afterSuper.eraChapters[0].turns, '1..180')
    assert.equal(afterSuper.spans.length, 18, 'Underlying 18 spans still 100% untouched')
  } finally {
    await client.close()
  }

  // (1b) RP workspace reject -> DSH_E_ARCHIVE_SCOPE
  const rpClient = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(rpWs).href] })
  try {
    await rpClient.handshake()
    const rpRes = await rpClient.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 120, summary: 'rp era' }] }, { 'antigravity.google/conversation_id': 'conv-cc35-04-rp' })
    assert.equal(rpRes.isError, true)
    assert.match(rpRes.text, /DSH_E_ARCHIVE_SCOPE/)
  } finally {
    await rpClient.close()
  }
})

// T-CC35-05: Direction A + B full loop (same-turn backfill pending + era_spans -> Window 2 Era activation, child @span aggregation, hint vanishes & expansion)
test('24. T-CC35-05: combined spans(backfill pending)+era_spans zero self-invalidation, Window 2 Era activation, 12 child @span aggregation & hint vanish', async () => {
  const dir = path.join(tmpRoot, 'cc35-05')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain', 'conv-cc35-05')
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })

  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  const convId = 'conv-cc35-05'
  const dshSid = 'session-cc35-05'
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 500)

  fs.writeFileSync(path.join(brainDir, 'session_handover_note.md'), '# 📜 Stage 35 T05 交接信\n- [x] Stage 1..12\n尾段：T05_TAIL_OK', 'utf8')

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  const blocks18 = []
  const initialMainSpans = []
  const expectedFirst12Spans = []
  for (let i = 0; i < 18; i++) {
    const f = i * 10 + 1
    const t = f + 9
    const spanId = `@span:S${f * 4}-${t * 4}`
    if (i < 12) expectedFirst12Spans.push(spanId)
    const tag = `[recall: ${spanId} turns:${f}..${t}]`
    const isPending = i === 11 // T111..120 is pending!
    if (!isPending) {
      initialMainSpans.push({
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: ['stage35'],
        summary: `【工程】第${i + 1}章完成模块 ${i + 1} 实现；【陪伴/互动】第${i + 1}章协作推进`,
        origin: 'main',
        isCoarseChapter: true,
        recallableTokens: 3200,
        approxTokensTag: '~3.2k',
        updatedAt: 100_000 + i,
      })
    }
    blocks18.push({
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3.2k',
      topics: ['stage35'],
      origin: isPending ? 'pending' : 'main',
      recallTag: tag,
      text: isPending
        ? `[Compact turns:${f}..${t} tok:~3.2k topics:stage35 origin:pending] [待主模型回填 turns:${f}..${t}] ${tag}`
        : `[Compact turns:${f}..${t} tok:~3.2k topics:stage35 origin:main] 【工程】第${i + 1}章完成模块 ${i + 1} 实现；【陪伴/互动】第${i + 1}章协作推进 ${tag}`,
    })
  }
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: 100_050, spans: initialMainSpans, coarseChapters: initialMainSpans }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_05_win1',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks18,
    recallTags: blocks18.map((b) => b.recallTag),
    recentTurns: [
      { turn: 783, ts: '2026-11-30 21:41', user: '继续推进', assistant: '准备回填 111..120 并归并远古 Era 1..120。' },
      { turn: 784, ts: '2026-11-30 21:42', user: '检查新进展', assistant: '已完成 T181..785。' },
      { turn: 785, ts: '2026-11-30 21:43', user: '同轮记账并归并', assistant: '正在调用 context_compact。' },
    ],
  })

  // Combined call: backfill pending 111..120 + auto 181..185 + era_spans 1..120 in ONE tool turn!
  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const comboRes = await client.callTool(
      'context_compact',
      {
        spans: [
          { turns: '111..120', topics: ['stage35'], summary: '【工程】补齐待回填 T111..120 完整结论 | 【陪伴】无缝衔接' },
          { turns: 'auto', topics: ['stage35'], summary: '【工程】T181..185 新进展完成 | 【陪伴】一气呵成' },
        ],
        era_spans: [
          { from_turn: 1, to_turn: 120, topics: ['stage35'], summary: '【工程】一阶段里程碑全量闭环 | 【陪伴】并肩突破' },
        ],
      },
      { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId },
    )
    assert.equal(comboRes.isError, false, `Combined backfill + era_spans MUST succeed: ${comboRes.text}`)
    assert.match(comboRes.text, /unindexedTurns=none/)
    const savedLedger = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8'))
    const maxSpanTs = Math.max(...savedLedger.spans.map((s) => Number(s.updatedAt) || 0))
    const eraTs = Number(savedLedger.eraChapters[0].updatedAt) || 0
    assert.ok(eraTs >= maxSpanTs, `era.updatedAt (${eraTs}) MUST be >= max(span.updatedAt) (${maxSpanTs}) to prevent same-turn self-invalidation!`)
  } finally {
    await client.close()
  }

  // Trigger Window 2 buildPreInvocationInjection -> Era 1..120 MUST activate!
  const win2 = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 500,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield2 = win2.systemMessage
  assert.ok(win2.staticShieldBytes <= 185_000 && win2.staticShieldChars <= 155_000)
  assert.ok(win2.systemMessages.length >= 1 && win2.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.match(shield2, /\[Era T1\.\.120 \(12章\) tok:~[^\]]+ topics:stage35 origin:era\] 【工程】一阶段里程碑全量闭环 \| 【陪伴】并肩突破/, `Window 2 MUST render activated Era chapter:\n${shield2.slice(0, 2200)}`)
  for (const sp of expectedFirst12Spans) {
    assert.ok(shield2.includes(sp), `Activated Era MUST aggregate 100% of 12 child @spans (missing ${sp})`)
  }
  assert.equal(shield2.includes('[Era归并提示]'), false, 'With <10 unmerged early chapters left, [Era归并提示] MUST vanish!')
  assert.ok(shield2.includes('## 3. ') && shield2.includes('## 1.5 ') && shield2.includes('T05_TAIL_OK'))
})

// T-CC35-06: Direction A all 4 safety guards (pending island anti-loop, physical straddle, recent overlap, stale Era invalidation with monotonic clock)
test('25. T-CC35-06: Direction A 4 safety guards (pending island no-loop, straddle zero-ghosting, recent isolation & same-ms stale Era invalidation)', async () => {
  // Guard Scenario 1: Pending island (5 main + 1 pending + 6 main -> total main = 11, max contiguous = 6 < 10)
  const islandUnits = [
    ...Array.from({ length: 5 }, (_, i) => ({ kind: 'capsule', intervals: [[i * 10 + 1, i * 10 + 10]], isMain: true, isPending: false, tombstone: null, topics: ['cc'] })),
    { kind: 'capsule', intervals: [[51, 60]], isMain: false, isPending: true, tombstone: null, topics: ['cc'] },
    ...Array.from({ length: 6 }, (_, i) => ({ kind: 'capsule', intervals: [[(i + 6) * 10 + 1, (i + 6) * 10 + 10]], isMain: true, isPending: false, tombstone: null, topics: ['cc'] })),
  ]
  assert.equal(builderMod.buildEraMergeHint(islandUnits, { protectedCutoffTurn: 200 }), '', 'Pending island splitting 11 main chapters into 5 + 6 MUST emit empty hint (0 infinite loop!)')

  // Guard Scenario 2: Physical straddle (era=1..100 vs straddling T91..105 pending AND comma block "95..98,101..104")
  const straddleEarly = [
    { block: { turns: '1..90', origin: 'main', topics: ['cc'], approxTokensTag: '~4k' }, line: '[Compact turns:1..90 origin:main] ok [recall: @span:S1-10]', rawLineWithoutFacet: '[Compact turns:1..90 origin:main] ok [recall: @span:S1-10]', blockTags: ['[recall: @span:S1-10]'] },
    { block: { turns: '91..105', origin: 'pending', topics: ['cc'], approxTokensTag: '~2k' }, line: '[Compact turns:91..105 origin:pending] [待主模型回填 turns:91..105] [recall: @span:S11-20]', rawLineWithoutFacet: '[Compact turns:91..105 origin:pending] [待主模型回填 turns:91..105] [recall: @span:S11-20]', blockTags: ['[recall: @span:S11-20]'] },
  ]
  const resStraddle1 = builderMod.applyEraChaptersToEarlyBlocks(straddleEarly, [{ fromTurn: 1, toTurn: 100, summary: 'bad straddle era', updatedAt: 999_999 }], [], [], { protectedCutoffTurn: 200 })
  assert.equal(resStraddle1.some((u) => u.kind === 'era'), false, 'Era 1..100 straddling pending 91..105 MUST NOT activate!')
  assert.equal(resStraddle1.length, 2, 'Both early blocks must render cleanly once (zero double-render)')

  const straddleComma = [
    { block: { turns: '1..94', origin: 'main', topics: ['cc'] }, line: '[Compact turns:1..94 origin:main] ok [recall: @span:S1-10]', rawLineWithoutFacet: '[Compact turns:1..94 origin:main] ok [recall: @span:S1-10]', blockTags: ['[recall: @span:S1-10]'] },
    { block: { turns: '95..98,101..104', origin: 'main', topics: ['cc'] }, line: '[Compact turns:95..98,101..104 origin:main] comma [recall: @span:S11-20]', rawLineWithoutFacet: '[Compact turns:95..98,101..104 origin:main] comma [recall: @span:S11-20]', blockTags: ['[recall: @span:S11-20]'] },
  ]
  const resStraddle2 = builderMod.applyEraChaptersToEarlyBlocks(straddleComma, [{ fromTurn: 1, toTurn: 100, summary: 'bad comma straddle', updatedAt: 999_999 }], [], [], { protectedCutoffTurn: 200 })
  assert.equal(resStraddle2.some((u) => u.kind === 'era'), false, 'Era 1..100 straddling comma block 95..98,101..104 MUST NOT activate!')

  // Guard Scenario 3: Recent/protected window isolation (era=101..160 touches protected block 151..160)
  const earlyForRecent = [
    { block: { turns: '101..150', origin: 'main', topics: ['cc'] }, line: '[Compact turns:101..150 origin:main] early [recall: @span:S30-40]', rawLineWithoutFacet: '[Compact turns:101..150 origin:main] early [recall: @span:S30-40]', blockTags: ['[recall: @span:S30-40]'] },
  ]
  const recentOverlap = [
    { block: { turns: '151..160', origin: 'main', topics: ['cc'] }, line: '[Compact turns:151..160 origin:main] recent [recall: @span:S41-50]', rawLineWithoutFacet: '[Compact turns:151..160 origin:main] recent [recall: @span:S41-50]', blockTags: ['[recall: @span:S41-50]'] },
  ]
  const resRecent = builderMod.applyEraChaptersToEarlyBlocks(earlyForRecent, [{ fromTurn: 101, toTurn: 160, summary: 'overlaps recent', updatedAt: 999_999 }], recentOverlap, [], { protectedCutoffTurn: 200 })
  assert.equal(resRecent.some((u) => u.kind === 'era'), false, 'Era overlapping recent window MUST NOT activate!')

  // Guard Scenario 4: Stale Era auto-invalidation via same-millisecond monotonic MCP writes
  const dir = path.join(tmpRoot, 'cc35-06')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain', 'conv-cc35-06')
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))

  const convId = 'conv-cc35-06'
  const dshSid = 'session-cc35-06'
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 600)

  const blocks16 = Array.from({ length: 16 }, (_, i) => {
    const f = i * 10 + 1
    const t = f + 9
    const tag = `[recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3k',
      topics: ['stage35'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~3k topics:stage35 origin:main] 旧版本章节 ${i + 1} ${tag}`,
    }
  })
  const initialSpans16 = blocks16.map((b, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    turns: b.turns,
    topics: ['stage35'],
    summary: `旧版本章节 ${i + 1}`,
    origin: 'main',
    isCoarseChapter: true,
    recallableTokens: 3000,
    approxTokensTag: '~3k',
    updatedAt: 1000 + i,
  }))
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({ version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: 2000, spans: initialSpans16, coarseChapters: initialSpans16 }, null, 2), 'utf8')
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_06',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks16,
    recallTags: blocks16.map((b) => b.recallTag),
    recentTurns: [{ turn: 760, ts: '2026-11-30 21:50', user: 'u', assistant: 'a' }],
  })

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
    // Sequential calls (fast, potentially same millisecond -> monotonic clock protects order!)
    const r1 = await client.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 100, topics: ['stage35'], summary: 'OLD_ERA_BEFORE_REVISION' }] }, meta)
    assert.equal(r1.isError, false, r1.text)
    const r2 = await client.callTool('context_compact', { spans: [{ turns: '41..50', topics: ['stage35'], summary: '【工程】修订第5章核心结论 REVISED_CH_V2 | 【陪伴】确认修订' }] }, meta)
    assert.equal(r2.isError, false, r2.text)
    assert.match(r2.text, /\[Stale-Era Notice: era:1\.\.100/, 'Revising a span inside an existing Era must emit [Stale-Era Notice]')
    const saved = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8'))
    const revSpan = saved.spans.find((s) => s.turns === '41..50')
    const oldEra = saved.eraChapters.find((e) => e.turns === '1..100')
    assert.ok(revSpan.updatedAt > oldEra.updatedAt, `Monotonic clock must guarantee revisedSpan.updatedAt (${revSpan.updatedAt}) > era.updatedAt (${oldEra.updatedAt})`)
  } finally {
    await client.close()
  }

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 600,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(built.systemMessage.includes('REVISED_CH_V2'), `Stale Era MUST auto-invalidate so REVISED_CH_V2 is exposed:\n${built.systemMessage.slice(0, 2000)}`)
  assert.equal(built.systemMessage.includes('OLD_ERA_BEFORE_REVISION'), false, 'Stale Era summary MUST NOT mask newer revision')
})

// T-CC35-07: Backward compatibility + convId rotation + disarmCommitNow preservation + 500k topic-backfill fallback unified pipeline
test('26. T-CC35-07: legacy ledger compat, convId rotation Era inheritance, disarmCommitNow preservation & 500k topic-backfill 45-entry fallback', async () => {
  const dir = path.join(tmpRoot, 'cc35-07')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // (1) Legacy ledger without eraChapters -> loadEraChaptersLedgerSync returns [], loadMainSpansLedgerSync returns Array
  const legacyConv = 'conv-cc35-07-legacy'
  fs.writeFileSync(path.join(handoffsDir, `main-spans-${legacyConv}.json`), JSON.stringify({
    version: 1,
    conversationId: legacyConv,
    commitNow: false,
    updatedAt: 1000,
    spans: [{ fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['legacy'], summary: '旧账本摘要', updatedAt: 1000 }],
  }), 'utf8')
  const loadedMain = builderMod.loadMainSpansLedgerSync(storeHome, legacyConv, '')
  assert.ok(Array.isArray(loadedMain) && loadedMain.length === 1)
  assert.deepEqual(builderMod.loadEraChaptersLedgerSync(storeHome, legacyConv, ''), [])

  // (2) & (3) convId2 rotation inheriting Era from main-spans-session-<sid>.json + simulated disarmCommitNow ({ ...rawObj, commitNow: false })
  const dshSidRot = 'session-cc35-07-rot'
  const convId2 = 'conv-cc35-07-rot2'
  const sessLedgerPath = path.join(handoffsDir, 'main-spans-session-cc35-07-rot.json')
  const rawWithEra = {
    version: 1,
    conversationId: 'conv-cc35-07-rot1',
    dshSessionId: dshSidRot,
    commitNow: true,
    updatedAt: 5000,
    spans: Array.from({ length: 12 }, (_, i) => ({
      fromTurn: i * 10 + 1,
      toTurn: i * 10 + 10,
      turns: `${i * 10 + 1}..${i * 10 + 10}`,
      topics: ['rot'],
      summary: `轮换章 ${i + 1}`,
      origin: 'main',
      updatedAt: 4000,
    })),
    eraChapters: [
      { id: 'era_1_80', fromTurn: 1, toTurn: 80, turns: '1..80', topics: ['rot'], summary: '【工程】跨 convId 继承 Era ROT_ERA_OK | 【陪伴】无缝续接', coveredSpanCount: 8, recallableTokens: 24000, approxTokensTag: '~24k', origin: 'era', createdAt: 5000, updatedAt: 5000 },
    ],
  }
  // Simulate dsh-context-compact disarmCommitNowSync shallow copy
  const disarmed = { ...rawWithEra, commitNow: false, updatedAt: 5001 }
  fs.writeFileSync(sessLedgerPath, JSON.stringify(disarmed, null, 2), 'utf8')
  const inheritedEras = builderMod.loadEraChaptersLedgerSync(storeHome, convId2, dshSidRot)
  assert.equal(inheritedEras.length, 1)
  assert.equal(inheritedEras[0].turns, '1..80')
  assert.ok(inheritedEras[0].summary.includes('ROT_ERA_OK'))

  // (4) 500k fallback (no fresh handoff): 45 heavy topic-backfill entries (including legacy bySpan without turns, ~60KB) + 5.5KB L2
  const fbConv = 'conv-cc35-07-fb500k'
  const fbSid = 'session-cc35-07-fb500k'
  const fbBrainDir = path.join(dir, 'brain', fbConv)
  const fbTrPath = path.join(fbBrainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(fbBrainDir, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
  writeConvBinding(storeHome, fbConv, fbSid, ws)
  const fbCpOffset = writeMinimalCheckpointTranscript(fbTrPath, 500)

  const backfillDir = path.join(storeHome, 'context-compact', 'topic-backfill')
  fs.mkdirSync(backfillDir, { recursive: true })
  const fbBySpan = {}
  const fbEntries = []
  const fbExpectedSpans = []
  for (let i = 0; i < 45; i++) {
    const sStart = i * 20 + 1
    const sEnd = sStart + 18
    const spanKey = `@span:S${sStart}-${sEnd}`
    fbExpectedSpans.push(spanKey)
    if (i < 5) {
      // Legacy bySpan entries WITHOUT turns!
      fbBySpan[spanKey] = ['legacy-byspan']
    } else {
      const f = (i - 5) * 5 + 1
      const t = f + 4
      fbEntries.push({
        span: spanKey,
        turns: `${f}..${t}`,
        topics: ['fb500k'],
        summary: `500k 回退重型历史条目 #${i + 1}：${'详尽回退上下文与状态机记录细节。'.repeat(28)}`,
      })
    }
  }
  fs.writeFileSync(path.join(backfillDir, `${fbSid}.json`), JSON.stringify({ version: 1, bySpan: fbBySpan, entries: fbEntries }, null, 2), 'utf8')

  const fbBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: fbConv,
    transcriptPath: fbTrPath,
    artifactDirectoryPath: fbBrainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 500,
    checkpointLineStartOffset: fbCpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const fbShield = fbBuilt.systemMessage
  assert.equal(fbBuilt.mode, 'fallback')
  assert.ok(fbBuilt.staticShieldBytes <= 185_000, `500k fallback staticShieldBytes=${fbBuilt.staticShieldBytes} > 185000`)
  assert.ok(fbBuilt.staticShieldChars <= 155_000, `500k fallback staticShieldChars=${fbBuilt.staticShieldChars} > 155000`)
  assert.ok(fbBuilt.systemMessages.length >= 2 && fbBuilt.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000), '500k fallback multi-step frames must each stay <= 40,000B')
  assert.ok(fbShield.includes('note:n_20260101_demo01'), '500k fallback MUST preserve pinned crown')
  for (let i = 1; i <= 35; i++) {
    assert.ok(fbShield.includes(`FACT_ITEM_${i}_OK`), `500k fallback MUST preserve full 5.5KB L2 (missing fact #${i})`)
  }
  for (const sp of fbExpectedSpans) {
    assert.ok(fbShield.includes(sp), `500k fallback MUST preserve 100% of all 45 @spans (missing ${sp})`)
  }
})

// T-CC35-08: 800-turn disaster stress test (160 pure-Chinese blocks, 160 @spans, 8.2KB bloated L2 w/ 30 long [rule], 12 pending turns, 100KB handover, 6 heavy Eras)
test('27. T-CC35-08: 800-turn disaster stress (160 blocks/160 @span, 8.2KB bloated L2, 12 pending, 100KB handover, 6 heavy Eras) strict INV-1 & 100% legal @span zero loss', async () => {
  const dir = path.join(tmpRoot, 'cc35-08')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain', 'conv-cc35-08')
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })

  // Bloated ~8.2KB L2: Crown + 30 long [rule] + 60 long [fact]
  const bloatedL2Lines = [
    CROWN_L2_LINE,
    ...Array.from({ length: 30 }, (_, i) => `- [rule] 超长全局硬规则第 ${String(i + 1).padStart(2, '0')} 条：必须严格执行多层双维预算与跨模块不变量检查且严禁突破边界线 RULE_STRESS_${i + 1} (note:n_20260101_demo3${String(i + 1).padStart(3, '0')})`),
    ...Array.from({ length: 60 }, (_, i) => `- [fact] 超长普通事实第 ${String(i + 1).padStart(2, '0')} 条：历史上下文压缩压测背景信息填充记录 FACT_STRESS_${i + 1} (note:n_20260101_demo4${String(i + 1).padStart(3, '0')})`),
  ]
  assert.ok(Buffer.byteLength(bloatedL2Lines.join('\n'), 'utf8') >= 8000, 'Bloated L2 fixture must exceed 8KB')
  seedStage35L2Store(storeHome, ws, bloatedL2Lines)

  const convId = 'conv-cc35-08-disaster'
  const dshSid = 'session-cc35-08-disaster'
  writeConvBinding(storeHome, convId, dshSid, ws)

  // 100KB pure-Chinese handover note with EXTREME_TAIL_SURVIVED
  const extremeHandover100k = [
    '# 📜 百千字节纯中文灾难压测交接信',
    '## 🔒 用户核心铁律约定',
    '1. 铁律一：极端灾难下也绝不能丢尾段与置顶皇冠。',
    '## 📊 历史长卷',
    '纯中文超长历史记录用于构造超过一百千字节的极限交接文档测试样本段落内容。'.repeat(950),
    '## 🚀 最新进展尾段',
    '极限尾段存活验证锚点：EXTREME_TAIL_SURVIVED',
  ].join('\n')
  assert.ok(Buffer.byteLength(extremeHandover100k, 'utf8') >= 100_000)
  fs.writeFileSync(path.join(brainDir, 'session_handover_note.md'), extremeHandover100k, 'utf8')

  // Transcript with 12 x 2000c pending turns at turns 785..796 + checkpoint
  const trLines = []
  let stIdx = 1
  for (let t = 785; t <= 796; t++) {
    trLines.push(JSON.stringify({ step_index: stIdx++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮灾难待回填提问：${'甲'.repeat(800)}\n</USER_REQUEST>` }))
    trLines.push(JSON.stringify({ step_index: stIdx++, type: 'PLANNER_RESPONSE', content: `第${t}轮灾难待回填回答：${'乙'.repeat(1200)}` }))
  }
  const cpIdx = stIdx++
  trLines.push(JSON.stringify({ step_index: cpIdx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.mkdirSync(path.dirname(trPath), { recursive: true })
  fs.writeFileSync(trPath, trLines.join('\n') + '\n', 'utf8')
  const cpOffset = Buffer.byteLength(trLines.slice(0, -1).join('\n') + '\n', 'utf8')

  // 160 pure-Chinese blocks x 5 turns = T1..800, 160 @span:S<start>-<end>
  const blocks160 = []
  const expectedAll160Spans = []
  for (let i = 0; i < 160; i++) {
    const f = i * 5 + 1
    const t = f + 4
    const spanId = `@span:S${f * 10}-${t * 10}`
    expectedAll160Spans.push(spanId)
    const tag = `[recall: ${spanId} turns:${f}..${t}]`
    const isPending = f >= 785 && t <= 796
    blocks160.push({
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3.5k',
      topics: ['disaster-800', `grp-${(i % 6) + 1}`],
      origin: isPending ? 'pending' : 'main',
      recallTag: tag,
      text: isPending
        ? `[Compact turns:${f}..${t} tok:~3.5k topics:disaster-800 origin:pending] [待主模型回填 turns:${f}..${t}] ${tag}`
        : `[Compact turns:${f}..${t} tok:~3.5k topics:disaster-800,grp-${(i % 6) + 1} origin:main] 【工程】第${i + 1}章八百轮极限压测纯中文摘要内容：${'双维预算校验与多阶段无损压缩记录。'.repeat(6)}；【陪伴/互动】第${i + 1}章陪伴记录。 ${tag}`,
    })
  }

  // Seed 6 heavy Era chapters (each ~1,150B, covering T1..300 in 6 x 50-turn Eras = ~6.9KB raw!) to also stress multi-Era 70% cap
  const heavyEras6 = Array.from({ length: 6 }, (_, idx) => {
    const f = idx * 50 + 1
    const t = f + 49
    return {
      id: `era_${f}_${t}`,
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['disaster-800', `era-${idx + 1}`],
      summary: `【工程】第${idx + 1}重型纪元大章覆盖 T${f}..${t}：${'完成海量历史跨阶段架构里程碑归纳与契约沉淀记录详情。'.repeat(10)}；【陪伴/互动】第${idx + 1}纪元双轨情感脉络完整浓缩：${'并肩同行点滴。'.repeat(5)}`,
      coveredSpanCount: 10,
      recallableTokens: 35_000,
      approxTokensTag: '~35k',
      origin: 'era',
      createdAt: 900_000,
      updatedAt: 900_000,
    }
  })
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
    version: 1,
    conversationId: convId,
    dshSessionId: dshSid,
    commitNow: false,
    updatedAt: 900_000,
    spans: [],
    coarseChapters: [],
    eraChapters: heavyEras6,
  }, null, 2), 'utf8')

  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_cc35_08_disaster',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks160,
    recallTags: blocks160.map((b) => b.recallTag),
    stateMachine: {
      breaker: ['✅ [最新验证 @turn:800]: node --test (pass 27 / fail 0)'],
      inFlightAction: `⚡ [压缩前在途动作 @turn:800]: ${'正在执行极限八百轮灾难压测与多模块同步任务详情。'.repeat(35)}`,
      gitHead: '🌿 [Git 基线]: main (800cafe)',
    },
    recentTurns: [
      { turn: 799, ts: '2026-11-30 22:00', user: '执行 800 轮极限压测前置检查', assistant: '前置压测数据构造完毕。'.repeat(60) },
      { turn: 800, ts: '2026-11-30 22:01', user: '触发 800 轮灾难级 CHECKPOINT', assistant: '验收全部 160 个 @span 与皇冠卡存活！'.repeat(60) },
    ],
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.ok(built.staticShieldBytes <= 185_000, `T-CC35-08 wide staticShieldBytes=${built.staticShieldBytes} > 185000`)
  assert.ok(built.staticShieldChars <= 155_000, `T-CC35-08 wide staticShieldChars=${built.staticShieldChars} > 155000`)
  assert.ok(built.systemMessages.length >= 2 && built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000), 'Every 800-turn disaster frame must stay <= 40,000B')
  assert.equal(shield.includes('[Era-Idx'), false, '800-turn disaster must NEVER emit [Era-Idx')
  // At currentTurn=800 -> cutoff=200: Eras 1..200 activate verbatim; Eras 201..300 are skipped by Guard 0 so T201..800 stay verbatim!
  assert.ok(shield.includes('[Era T1..50 ') && shield.includes('[Era T151..200 '), 'Ancient Eras <= 200 MUST activate')
  assert.equal(shield.includes('[Era T201..250 ') || shield.includes('[Era T251..300 '), false, 'Protected-zone Eras > 200 MUST be skipped by Guard 0')
  assert.ok(shield.includes('[Compact turns:201..205') && shield.includes('[Compact turns:296..300'), 'Underlying protected chapters 201..300 MUST render verbatim')
  assert.ok(built.elasticSec3Bytes <= 153_600 && built.elasticSec3Chars <= 200_000)
  assert.ok(shield.includes('note:n_20260101_demo01'), 'Crown note MUST survive 800-turn disaster!')
  assert.ok(shield.includes('EXTREME_TAIL_SURVIVED'), 'Handover tail EXTREME_TAIL_SURVIVED MUST survive via extractHandoverTailAndIronDualBudget!')
  assert.ok(shield.includes('### Turn #800'), 'Newest turn #800 MUST survive in ## 3!')

  // Verify ALL 160 @span:S<start>-<end> survive 100% with ZERO loss and legal syntax!
  assert.ok(Array.isArray(built.recallSpanIds), 'built.recallSpanIds must be exported array')
  const spanSet = new Set(built.recallSpanIds)
  for (const sp of expectedAll160Spans) {
    assert.ok(spanSet.has(sp), `All 160 @span must survive 100% in built.recallSpanIds (missing ${sp}, got ${spanSet.size}/160)`)
    assert.ok(shield.includes(sp), `All 160 @span must appear in final shield (missing ${sp})`)
    assert.match(sp, /^@span:S\d+-\d+$/)
  }
  // Verify sec1Guide sampleSpan matches legal native @span:S<start>-<end> and ZERO illegal `..` range syntax!
  const sampleM = /context_recall\(\{\s*target:\s*"@turn:N"\|"([^"]+)"\|"@search"/.exec(shield)
    || /context_recall\(\{\s*target:\s*"(@span:[^"]+)"/.exec(shield)
  assert.ok(sampleM, 'Expected sampleSpan in sec1Guide')
  assert.match(sampleM[1], /^@span:S\d+-\d+$/, `sec1Guide sampleSpan must be strictly legal native @span: ${sampleM[1]}`)
  assert.equal(/@span:S\d+-\d+\.\./.test(shield), false, 'Shield MUST have zero illegal @span.. pseudo-range syntax')

  // Verify zero lone UTF-16 surrogates in final shield
  for (let i = 0; i < shield.length; i++) {
    const c = shield.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < shield.length ? shield.charCodeAt(i + 1) : 0
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `Unpaired high surrogate at index ${i}`)
      i += 1
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      assert.fail(`Unpaired low surrogate at index ${i}`)
    }
  }
})



// ============================================================================
// Stage 38 (`SPEC-STAGE38-V1.md v1.8`): T38-11 .. T38-17
// ============================================================================

test('28. T38-11: Unified elastic ## 3 (18 turns 65KB 100% verbatim across hasFreshHandoff=true/false), static skeleton <=21.5KB + Phase 5 commitL2Snapshot, shield-meta GC & writeStdoutFully drain', async () => {
  const dir = path.join(tmpRoot, 't38-11')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const { paths } = seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())

  // Build 18 turns totaling ~65KB UTF-8 pure dialogue (~3.6KB per turn)
  const dialogue18 = Array.from({ length: 18 }, (_, i) => {
    const t = i + 1
    return {
      turn: t,
      ts: `2026-12-01T10:${String(t).padStart(2, '0')}:00Z`,
      user: `第${t}轮深度技术讨论用户原话 T38_11_U_${t}：${'核对统一弹性滑窗与静态骨架解耦细节。'.repeat(28)}`,
      assistant: `第${t}轮完整架构回答助手原话 T38_11_A_${t}：${'确认不再硬砍 4/8 轮上限并完整保留 L2 快照提交。'.repeat(36)}`,
    }
  })

  // (a) Branch 1: hasFreshHandoff === true
  const convFresh = 'conv-t38-11-fresh'
  const sidFresh = 'session-t38-11-fresh'
  const brainFresh = path.join(dir, 'brain', convFresh)
  const trFresh = path.join(brainFresh, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convFresh, sidFresh, ws)
  const cpOffFresh = writeMinimalCheckpointTranscript(trFresh, 101)
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  // Seed a >30-day stale shield-meta file to verify gcStaleShieldMetaFiles
  const staleMetaPath = path.join(handoffsDir, 'shield-meta-stale-old-conv.json')
  fs.writeFileSync(staleMetaPath, '{"version":1}', 'utf8')
  const fortyDaysAgoSec = Math.floor((Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000)
  fs.utimesSync(staleMetaPath, fortyDaysAgoSec, fortyDaysAgoSec)

  writeStagedHandoff(storeHome, convFresh, {
    version: 1,
    handoffId: 'ho_t38_11_fresh',
    conversationId: convFresh,
    dshSessionId: sidFresh,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..18',
        topics: ['stage38'],
        origin: 'pending',
        recallTag: '[recall: @span:S1-36 turns:1..18]',
        text: '[Compact turns:1..18 origin:pending] [待主模型回填 turns:1..18] [recall: @span:S1-36 turns:1..18]',
      },
    ],
    recallTags: ['[recall: @span:S1-36 turns:1..18]'],
    recentTurns: dialogue18,
  })

  const builtFresh = await builderMod.buildPreInvocationInjection({
    conversationId: convFresh,
    transcriptPath: trFresh,
    artifactDirectoryPath: brainFresh,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 101,
    checkpointLineStartOffset: cpOffFresh,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(builtFresh.staticShieldBytes <= 185_000 && builtFresh.staticShieldChars <= 155_000)
  assert.ok(builtFresh.systemMessages.length >= 1 && builtFresh.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.ok(builtFresh.elasticSec3Bytes >= 60_000 && builtFresh.elasticSec3Bytes <= 153_600, `Expected ~65KB elasticSec3Bytes, got ${builtFresh.elasticSec3Bytes}`)
  for (let t = 1; t <= 18; t++) {
    assert.ok(builtFresh.systemMessage.includes(`T38_11_U_${t}`) && builtFresh.systemMessage.includes(`T38_11_A_${t}`), `hasFreshHandoff=true missing Turn #${t} in unified ## 3`)
  }
  const snapFilesAfterFresh = fs.existsSync(paths.snapshotsDir) ? fs.readdirSync(paths.snapshotsDir) : []
  assert.ok(snapFilesAfterFresh.length > 0, 'Phase 5 commitL2Snapshot MUST succeed when elastic ## 3 is 65KB!')

  const freshMetaPath = path.join(handoffsDir, `shield-meta-${convFresh}.json`)
  assert.equal(fs.existsSync(freshMetaPath), true, 'shield-meta-<convId>.json must be written atomically')
  assert.equal(fs.existsSync(staleMetaPath), false, 'gcStaleShieldMetaFiles must sweep >30d stale shield-meta files')
  const freshMeta = JSON.parse(fs.readFileSync(freshMetaPath, 'utf8'))
  assert.equal(freshMeta.sealedOverflowMaxTurn, 0)
  assert.ok(freshMeta.elasticSec3Tokens > 0 && freshMeta.elasticSec3Bytes === builtFresh.elasticSec3Bytes)

  // (b) Branch 2: hasFreshHandoff === false (fallback transcript/archive path)
  const convFb = 'conv-t38-11-fallback'
  const sidFb = 'session-t38-11-fallback'
  const brainFb = path.join(dir, 'brain', convFb)
  const trFb = path.join(brainFb, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(path.dirname(trFb), { recursive: true })
  writeConvBinding(storeHome, convFb, sidFb, ws)
  const trFbLines = []
  let fbStep = 1
  for (const d of dialogue18) {
    trFbLines.push(JSON.stringify({ step_index: fbStep++, type: 'USER_INPUT', created_at: d.ts, content: `<USER_REQUEST>\n${d.user}\n</USER_REQUEST>` }))
    trFbLines.push(JSON.stringify({ step_index: fbStep++, type: 'PLANNER_RESPONSE', content: d.assistant }))
  }
  const fbCpOffset = Buffer.byteLength(trFbLines.join('\n') + '\n', 'utf8')
  const fbCpIdx = fbStep++
  trFbLines.push(JSON.stringify({ step_index: fbCpIdx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.writeFileSync(trFb, trFbLines.join('\n') + '\n', 'utf8')
  // Seed already-consumed handoff so hasFreshHandoff === false
  writeStagedHandoff(storeHome, convFb, {
    version: 1,
    handoffId: 'ho_already_consumed',
    conversationId: convFb,
    dshSessionId: sidFb,
    createdAt: Date.now() - 5000,
    summaryBlocks: [],
    recallTags: [],
    recentTurns: [],
  })

  const builtFb = await builderMod.buildPreInvocationInjection({
    conversationId: convFb,
    transcriptPath: trFb,
    artifactDirectoryPath: brainFb,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: fbCpIdx,
    checkpointLineStartOffset: fbCpOffset,
    lastConsumedHandoffId: 'ho_already_consumed',
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(builtFb.mode, 'fallback')
  assert.ok(builtFb.staticShieldBytes <= 185_000 && builtFb.elasticSec3Bytes >= 60_000 && builtFb.elasticSec3Bytes <= 153_600)
  assert.ok(builtFb.systemMessages.length >= 1 && builtFb.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  for (let t = 1; t <= 18; t++) {
    assert.ok(builtFb.systemMessage.includes(`T38_11_U_${t}`) && builtFb.systemMessage.includes(`T38_11_A_${t}`), `hasFreshHandoff=false missing Turn #${t} in unified ## 3`)
  }

  // (c) Overflow >150KB preserves newest 8 turns and records sealedOverflowMaxTurn > 0
  const overflow22 = Array.from({ length: 22 }, (_, i) => ({
    turn: i + 1,
    user: `第${i + 1}轮超大输入：${'甲'.repeat(1600)}`,
    assistant: `第${i + 1}轮超大输出：${'乙'.repeat(1600)}`,
  }))
  const overRes = builderMod.buildUnifiedElasticSection3(overflow22)
  assert.ok(overRes.bytes <= 153_600)
  assert.ok(overRes.sealedOverflowMaxTurn > 0 && overRes.sealedOverflowMaxTurn < 15, `Expected early overflow sealedOverflowMaxTurn in 1..14, got ${overRes.sealedOverflowMaxTurn}`)
  for (let t = 15; t <= 22; t++) {
    assert.ok(overRes.text.includes(`### Turn #${t}`), `Newest 8 turns (Turn #${t}) MUST survive >150KB overflow`)
  }

  // (d) writeStdoutFully awaits asynchronous 'drain' when stream.write returns false
  const { EventEmitter } = await import('node:events')
  class MockBackpressureStream extends EventEmitter {
    constructor() {
      super()
      this.chunks = []
      this.drained = false
    }
    write(chunk) {
      this.chunks.push(String(chunk))
      setTimeout(() => {
        this.drained = true
        this.emit('drain')
      }, 15)
      return false
    }
  }
  const mockOut = new MockBackpressureStream()
  const bigPayload = '管道背压测试'.repeat(8000)
  await hookMod.writeStdoutFully(bigPayload, mockOut)
  assert.equal(mockOut.drained, true, 'writeStdoutFully MUST await stream drain event when write() returns false')
  assert.equal(mockOut.chunks.join(''), bigPayload)
})

test('29. T38-12: ## 1 5-source lossless stitching [1..max(maxCompactedTurn, firstUnifiedSec3Turn-1)], effectiveKeep=0 (1..10 + 3..10 verbatim) & 2 consecutive 451k checkpoints zero loss', async () => {
  const dir = path.join(tmpRoot, 't38-12')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  // (a) effectiveKeep = 0 compacts 1..10 (`origin:main`) while unified ## 3 holds newest 8 turns (3..10) verbatim
  const convKeep0 = 'conv-t38-12-keep0'
  const sidKeep0 = 'session-t38-12-keep0'
  const brainKeep0 = path.join(dir, 'brain', convKeep0)
  const trKeep0 = path.join(brainKeep0, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convKeep0, sidKeep0, ws)
  const cpOff0 = writeMinimalCheckpointTranscript(trKeep0, 50)
  writeStagedHandoff(storeHome, convKeep0, {
    version: 1,
    handoffId: 'ho_t38_12_keep0',
    conversationId: convKeep0,
    dshSessionId: sidKeep0,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..10',
        approxTokensTag: '~4.2k',
        topics: ['stage38'],
        origin: 'main',
        recallTag: '[recall: @span:S1-20 turns:1..10]',
        text: '[Compact turns:1..10 tok:~4.2k topics:stage38 origin:main] 【工程】完成 T1..10 全量无损归档 KEEP0_SUMMARY_1_10_OK [recall: @span:S1-20 turns:1..10]',
      },
    ],
    recallTags: ['[recall: @span:S1-20 turns:1..10]'],
    recentTurns: Array.from({ length: 8 }, (_, idx) => ({
      turn: idx + 3,
      ts: `2026-12-01T11:0${idx}:00Z`,
      user: `第${idx + 3}轮用户提问 KEEP0_VERBATIM_U_${idx + 3}`,
      assistant: `第${idx + 3}轮助手回答 KEEP0_VERBATIM_A_${idx + 3}`,
    })),
  })
  const builtKeep0 = await builderMod.buildPreInvocationInjection({
    conversationId: convKeep0,
    transcriptPath: trKeep0,
    artifactDirectoryPath: brainKeep0,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 50,
    checkpointLineStartOffset: cpOff0,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(builtKeep0.systemMessage.includes('KEEP0_SUMMARY_1_10_OK') && builtKeep0.systemMessage.includes('turns:1..10'), '## 1 must retain full 1..10 summary even when ## 3 starts at Turn #3')
  for (let t = 3; t <= 10; t++) {
    assert.ok(builtKeep0.systemMessage.includes(`KEEP0_VERBATIM_U_${t}`) && builtKeep0.systemMessage.includes(`KEEP0_VERBATIM_A_${t}`), `## 3 must retain verbatim Turn #${t}`)
  }

  // (b) 5-source stitching: Epoch L1 (1..16) + staleHandoffBlocks (17..24) + topic-backfill (25..28) + main-spans (29..32) + gap seal (33..34) up to firstUnifiedSec3Turn-1 = 34
  const stitched5 = builderMod.stitchLosslessSection1Blocks({
    baseRenderedBlocks: [
      {
        block: { level: 'L1', turns: '1..16', origin: 'main', recallTag: '[recall: @span:S1-32]', recallTags: ['[recall: @span:S1-32]'], text: '[Epoch L1 turns:1..16 tok:~8k origin:main]\n## 经过\n- SRC1_EPOCH_L1 [recall: @span:S1-32]' },
        isL1: true,
        line: '[Epoch L1 turns:1..16 tok:~8k origin:main]\n## 经过\n- SRC1_EPOCH_L1 [recall: @span:S1-32]',
        rawLineWithoutFacet: '[Epoch L1 turns:1..16 tok:~8k origin:main]\n## 经过\n- SRC1_EPOCH_L1 [recall: @span:S1-32]',
        recallTag: '[recall: @span:S1-32]',
        blockTags: ['[recall: @span:S1-32]'],
      },
    ],
    staleHandoffBlocks: [
      { level: 'L0', turns: '17..24', origin: 'main', recallTag: '[recall: @span:S33-48 turns:17..24]', recallTags: ['[recall: @span:S33-48 turns:17..24]'], text: '[Compact turns:17..24 tok:~3k origin:main] SRC2_SUMMARY_BLOCK [recall: @span:S33-48 turns:17..24]' },
    ],
    backfillEntries: [
      { span: '@span:S49-56', recallTag: '[recall: @span:S49-56 turns:25..28]', turns: '25..28', topics: ['bf'], summary: 'SRC3_TOPIC_BACKFILL' },
    ],
    mainSpansList: [
      { fromTurn: 29, toTurn: 32, turns: '29..32', topics: ['ms'], summary: 'SRC4_MAIN_SPANS', approxTokensTag: '~1.8k', recallableTokens: 1800 },
    ],
    targetMaxTurn: Math.max(32, 35 - 1),
  })
  const stitchedLines = stitched5.map((x) => x.line).join('\n')
  assert.ok(stitchedLines.includes('SRC1_EPOCH_L1'))
  assert.ok(stitchedLines.includes('SRC2_SUMMARY_BLOCK'))
  assert.ok(stitchedLines.includes('SRC3_TOPIC_BACKFILL'))
  assert.ok(stitchedLines.includes('SRC4_MAIN_SPANS'))
  assert.ok(stitchedLines.includes('[待主模型回填 turns:33..34'), `Expected 5th-source gap seal for turns:33..34, got:\n${stitchedLines}`)

  // (c) Two consecutive 451k checkpoints on pure-AGY session: consumed handoffId must NOT block 2nd cycle archival (zero dropped chapters!)
  const conv2Cp = 'conv-t38-12-two-451k'
  const brain2Cp = path.join(dir, 'brain', conv2Cp)
  const tr2Cp = path.join(brain2Cp, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(path.dirname(tr2Cp), { recursive: true })
  const cp1Lines = []
  let sIdx = 1
  for (let t = 1; t <= 6; t++) {
    cp1Lines.push(JSON.stringify({ step_index: sIdx++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮请求 CP1_CH_${t}\n</USER_REQUEST>` }))
    cp1Lines.push(JSON.stringify({ step_index: sIdx++, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 440000, content: `第${t}轮回答 CP1_CH_${t}` }))
  }
  const cp1Offset = Buffer.byteLength(cp1Lines.join('\n') + '\n', 'utf8')
  const cp1Idx = sIdx++
  cp1Lines.push(JSON.stringify({ step_index: cp1Idx, type: 'CHECKPOINT', status: 'DONE' }))
  fs.writeFileSync(tr2Cp, cp1Lines.join('\n') + '\n', 'utf8')

  const firstCp = await builderMod.buildPreInvocationInjection({
    conversationId: conv2Cp,
    transcriptPath: tr2Cp,
    artifactDirectoryPath: brain2Cp,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cp1Idx,
    checkpointLineStartOffset: cp1Offset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(firstCp.handoffId && firstCp.systemMessage.includes('turns:1..6'))

  const cp2More = []
  for (let t = 7; t <= 12; t++) {
    cp2More.push(JSON.stringify({ step_index: sIdx++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮请求 CP2_CH_${t}\n</USER_REQUEST>` }))
    cp2More.push(JSON.stringify({ step_index: sIdx++, type: 'PLANNER_RESPONSE', input_tokens: 15000, cache_read_tokens: 440000, content: `第${t}轮回答 CP2_CH_${t}` }))
  }
  const preCp2Content = fs.readFileSync(tr2Cp, 'utf8') + cp2More.join('\n') + '\n'
  const cp2Offset = Buffer.byteLength(preCp2Content, 'utf8')
  const cp2Idx = sIdx++
  fs.writeFileSync(tr2Cp, preCp2Content + JSON.stringify({ step_index: cp2Idx, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

  const secondCp = await builderMod.buildPreInvocationInjection({
    conversationId: conv2Cp,
    transcriptPath: tr2Cp,
    artifactDirectoryPath: brain2Cp,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cp2Idx,
    checkpointLineStartOffset: cp2Offset,
    lastConsumedHandoffId: firstCp.handoffId,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.notEqual(secondCp.handoffId, firstCp.handoffId, 'hasFreshHandoff fix must trigger fresh archival when prior handoffId was already consumed')
  assert.ok(secondCp.systemMessage.includes('turns:1..6') && secondCp.systemMessage.includes('turns:7..12'), `Both Cycle 1 (1..6) and Cycle 2 (7..12) chapters MUST survive:\n${secondCp.systemMessage}`)
})

test('30. T38-13: P1-4 same-turn edit_file -> <task-notification> PASS eventSeq ordering clears 改后未验 + ZWJ/variation UTF-8 safe clipping', async () => {
  const ws = path.join(tmpRoot, 't38-13-ws')
  fs.mkdirSync(ws, { recursive: true })
  const targetJs = path.join(ws, 'engine.mjs')

  // Case 1: edit_file (seq 10..11) BEFORE plugin wakeup <task-notification> PASS (seq 15) in SAME Turn 5 -> clears ⚠️ [改后未验]!
  const eventsWriteThenPass = [
    { seq: 1, type: 'turn/start', data: { turn: 5 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { turn: 5, source: { kind: 'user' }, content: [{ type: 'text', text: '修复 engine.mjs 并跑异步测试' }] } },
    {
      seq: 10,
      type: 'tool/call',
      data: { turn: 5, callId: 'c_edit_1', name: 'edit_file', args: { Path: targetJs } },
    },
    {
      seq: 11,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { turn: 5, callId: 'c_edit_1', name: 'edit_file', isError: false, result: 'Updated engine.mjs' },
    },
    {
      seq: 15,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        turn: 5,
        source: { kind: 'plugin' },
        content: [{ type: 'text', text: '<task-notification>\n<task-id>bg-test-5</task-id>\n<status>completed</status>\n<output>ℹ pass 18 ℹ fail 0</output>\n</task-notification>' }],
      },
    },
    { seq: 16, type: 'assistant/message', surfaceOp: 'append', data: { turn: 5, message: { role: 'assistant', content: [{ type: 'text', text: '测试已全绿通过！' }] } } },
    { seq: 17, type: 'turn/end', data: { turn: 5 } },
  ]
  const parsedTurns1 = builderMod.extractTurnsFromArchiveEvents(eventsWriteThenPass)
  assert.equal(parsedTurns1.length, 1)
  assert.equal(parsedTurns1[0].taskNotifications.length, 1, 'Wakeup <task-notification> must be extracted BEFORE NON_HUMAN_ARCHIVE_USER_KINDS skip')
  assert.equal(parsedTurns1[0].taskNotifications[0].eventSeq, 15)
  const sm1 = builderMod.extractStateMachineFromTurns(parsedTurns1, { workspaceRoots: [ws] })
  assert.equal(sm1.breaker.some((b) => b.includes('改后未验')), false, `Same-turn write (seq 11) -> notif PASS (seq 15) MUST clear 改后未验, got: ${JSON.stringify(sm1.breaker)}`)
  assert.ok(sm1.breaker.some((b) => b.includes('✅ [最新验证 @turn:5]')), `Expected ✅ [最新验证 @turn:5], got: ${JSON.stringify(sm1.breaker)}`)

  // Case 2: Reverse order in SAME Turn 5 (<task-notification> PASS at seq 8 BEFORE edit_file at seq 12) -> MUST keep ⚠️ [改后未验]!
  const eventsPassThenWrite = [
    { seq: 1, type: 'turn/start', data: { turn: 5 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { turn: 5, source: { kind: 'user' }, content: [{ type: 'text', text: '先收通知再改文件' }] } },
    {
      seq: 8,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        turn: 5,
        source: { kind: 'plugin' },
        content: [{ type: 'text', text: '<task-notification>\n<task-id>bg-test-early</task-id>\n<status>completed</status>\n<output>ℹ pass 18 ℹ fail 0</output>\n</task-notification>' }],
      },
    },
    { seq: 12, type: 'tool/call', data: { turn: 5, callId: 'c_edit_2', name: 'edit_file', args: { Path: targetJs } } },
    { seq: 13, type: 'tool/result', surfaceOp: 'append', data: { turn: 5, callId: 'c_edit_2', name: 'edit_file', isError: false, result: 'Updated engine.mjs again' } },
    { seq: 14, type: 'assistant/message', surfaceOp: 'append', data: { turn: 5, message: { role: 'assistant', content: [{ type: 'text', text: '已二次修改' }] } } },
    { seq: 15, type: 'turn/end', data: { turn: 5 } },
  ]
  const sm2 = builderMod.extractStateMachineFromTurns(builderMod.extractTurnsFromArchiveEvents(eventsPassThenWrite), { workspaceRoots: [ws] })
  assert.ok(sm2.breaker.some((b) => b.includes('⚠️ [改后未验 @turn:5]')), `Notif PASS (seq 8) before write (seq 13) MUST retain ⚠️ [改后未验], got: ${JSON.stringify(sm2.breaker)}`)

  // Case 3: ZWJ / U+FE0F / surrogate-pair grapheme safety across all byte budgets
  const emojiRich = '前缀🛠️👨‍👩‍👧‍👦🏳️‍🌈👩🏽‍💻后缀文字测试'
  const assertCleanGraphemeUtf8 = (out, lim) => {
    assert.ok(Buffer.byteLength(out, 'utf8') <= lim, `Exceeded ${lim}B: ${Buffer.byteLength(out, 'utf8')}B`)
    assert.equal(out.includes('\ufffd'), false, `Replacement char found in: ${out}`)
    const stripped = out.replace(/^…|…$/g, '')
    assert.equal(stripped.endsWith('\u200d'), false, `Dangling U+200D ZWJ at end of: ${JSON.stringify(out)}`)
    assert.equal(stripped.startsWith('\u200d') || stripped.startsWith('\ufe0f'), false, `Orphaned joiner/VS16 at start of: ${JSON.stringify(out)}`)
    for (let i = 0; i < out.length; i++) {
      const c = out.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) {
        const nxt = out.charCodeAt(i + 1)
        assert.ok(nxt >= 0xdc00 && nxt <= 0xdfff, `Unpaired high surrogate in ${JSON.stringify(out)}`)
        i += 1
      } else if (c >= 0xdc00 && c <= 0xdfff) {
        assert.fail(`Unpaired low surrogate in ${JSON.stringify(out)}`)
      }
    }
  }
  for (let b = 1; b <= 64; b++) {
    assertCleanGraphemeUtf8(builderMod.clipUtf8Safe(emojiRich, b), b)
    assertCleanGraphemeUtf8(builderMod.clipUtf8SuffixSafe(emojiRich, b), b)
  }
})

test('31. T38-14: P1-5 synchronized 4th-copy parseBlockOrigin + complete stripping of [context-compact-hint], [⌚ ...] & inline approval policy noise', async () => {
  const adapterMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'auto-summary-adapter.mjs')).href)

  // (a) parseBlockOrigin parity across carried, reordered attrs, mistagged origin:main, mixed, pending & Epoch L1
  assert.equal(adapterMod.parseBlockOrigin('[Compact turns:1..8 origin:main topics:stage38] 【工程】主模型总结'), 'main')
  assert.equal(adapterMod.parseBlockOrigin('[Compact origin:pending turns:9..16] [待主模型回填 turns:9..16]'), 'pending')
  assert.equal(adapterMod.parseBlockOrigin('[Compact carried turns:1..4 origin:auto]\nreq: 排查 | done: 修复'), 'auto')
  assert.equal(adapterMod.parseBlockOrigin('[Compact turns:5..8 origin:main] req: 误标为main的机械摘要 | done: 自动降级为auto'), 'auto')
  assert.equal(adapterMod.parseBlockOrigin('[Compact turns:5..8 origin:main] [Main] 半覆盖 [/Main] [待主模型回填 turns:7..8]'), 'pending')
  assert.equal(adapterMod.parseBlockOrigin('[Compact turns:1..4 origin:main] [Main] 主模型段 [/Main] [Auto T3..4] ask: x | concl: y'), 'mixed')
  assert.equal(adapterMod.parseBlockOrigin('[Epoch L1 turns:1..40 origin:main]\n## 经过\n- 全主模型章'), 'main')

  // (b) Strip [context-compact-hint mode=cut-180k / routine-8n], [⌚ ...], <USER_SETTINGS_CHANGE>, and inline approval policy while preserving trailing user text!
  const dirtyUserMsg = [
    '<USER_SETTINGS_CHANGE>Approval mode updated</USER_SETTINGS_CHANGE>',
    'The approval policy changed to never. Approval prompts are disabled in this session. 请立即开始重构模块 D 并补齐单测！',
    '[⌚ 09:30 | HR 74 bpm | Sleep 7.5h | Bat 88%]',
    '[context-compact-hint mode=cut-180k unindexedTurns=5 contextTokens=~192k: 已达 180k 切窗线，请在本轮调用 context_compact({ turns: "auto" })]',
    '[context-compact-hint mode=routine-8n unindexedTurns=8 contextTokens=~110k: 请在本轮最后一步顺手调用 context_compact({ turns: "auto" })]',
  ].join('\n')

  const cleaned = adapterMod.stripInjectedSystemBlocks(dirtyUserMsg)
  assert.equal(cleaned, '请立即开始重构模块 D 并补齐单测！', `Expected pure user instruction with zero injected noise, got: ${JSON.stringify(cleaned)}`)
  assert.equal(cleaned.includes('context-compact-hint'), false)
  assert.equal(cleaned.includes('⌚'), false)
  assert.equal(cleaned.includes('approval policy changed'), false)

  // Verify AGY transcript USER_INPUT extraction also strips all injected tail-notes end-to-end
  const trDir = path.join(tmpRoot, 't38-14-tr')
  fs.mkdirSync(trDir, { recursive: true })
  const trFile = path.join(trDir, 'transcript_full.jsonl')
  fs.writeFileSync(trFile, [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: `<USER_REQUEST>\n${dirtyUserMsg}\n</USER_REQUEST>` }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '收到，立刻重构模块 D！' }),
  ].join('\n') + '\n', 'utf8')
  const tail = builderMod.extractTranscriptTailContext(trFile)
  assert.equal(tail.recentTurns.length, 1)
  assert.equal(tail.recentTurns[0].user, '请立即开始重构模块 D 并补齐单测！')
})

test('32. T38-15: PreInvocation child-process pipe backpressure & 64KB / 128KB / 160KB / 192KB UTF-8 payload stress probe', async () => {
  const probeDir = path.join(tmpRoot, 't38-15-pipe-probe')
  fs.mkdirSync(probeDir, { recursive: true })

  try {
    for (const targetKb of [64, 128, 160, 192]) {
      const caseDir = path.join(probeDir, `case-${targetKb}kb`)
      const storeHome = path.join(caseDir, 'dsh')
      const pluginData = path.join(caseDir, 'pdata')
      const ws = path.join(caseDir, 'ws')
      const convId = `conv-t38-15-${targetKb}kb`
      const sid = `session-t38-15-${targetKb}kb`
      const brainDir = path.join(caseDir, 'brain', convId)
      const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
      fs.mkdirSync(ws, { recursive: true })
      seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
      writeConvBinding(storeHome, convId, sid, ws)
      writeMinimalCheckpointTranscript(trPath, 77)

      const turnCount = 16
      const targetTurnBytes = Math.floor((targetKb * 1024) / turnCount)
      const unit = '压测中文多字节管道🛠️👨‍👩‍👧‍👦'
      const unitBytes = Buffer.byteLength(unit, 'utf8')
      const reps = Math.max(4, Math.floor(targetTurnBytes / (2 * unitBytes)))
      const recentTurns = Array.from({ length: turnCount }, (_, i) => ({
        turn: i + 1,
        ts: `2026-12-01T12:${String(i).padStart(2, '0')}:00Z`,
        user: `T${i + 1}_U_${targetKb}KB ${unit.repeat(reps)}`,
        assistant: `T${i + 1}_A_${targetKb}KB ${unit.repeat(reps)} END_T${i + 1}`,
      }))
      writeStagedHandoff(storeHome, convId, {
        version: 1,
        handoffId: `ho_t38_15_${targetKb}kb`,
        conversationId: convId,
        dshSessionId: sid,
        createdAt: Date.now(),
        summaryBlocks: [
          {
            level: 'L0',
            turns: `1..${turnCount}`,
            topics: ['pipe-stress'],
            origin: 'pending',
            recallTag: `[recall: @span:S1-32 turns:1..${turnCount}]`,
            text: `[Compact turns:1..${turnCount} origin:pending] [待主模型回填 turns:1..${turnCount}] [recall: @span:S1-32 turns:1..${turnCount}]`,
          },
        ],
        recallTags: [`[recall: @span:S1-32 turns:1..${turnCount}]`],
        recentTurns,
      })

      // Spawn real child process with deliberately delayed stdout consumption to exercise OS pipe >64KB buffer backpressure + writeStdoutFully('drain')
      const rawOut = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK_SCRIPT], {
          env: {
            ...process.env,
            LOCAL_KB_HOME: storeHome,
            DSH_HOME: storeHome,
            DSH_CONTEXT_COMPACT_ROOT: DSH_COMPACT_ROOT,
            PLUGIN_DATA: pluginData,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child.stdout.pause()
        const bufs = []
        let stderr = ''
        child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
        child.stdout.on('data', (chunk) => {
          bufs.push(Buffer.from(chunk))
          child.stdout.pause()
          setTimeout(() => child.stdout.resume(), 1)
        })
        setTimeout(() => child.stdout.resume(), 5)
        child.on('error', reject)
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(`Hook exited with ${code}: ${stderr}`))
          else resolve(Buffer.concat(bufs).toString('utf8'))
        })
        child.stdin.end(JSON.stringify({
          conversationId: convId,
          transcriptPath: trPath,
          artifactDirectoryPath: brainDir,
          lastUserInput: `验收 ${targetKb}KB 管道`,
          workspacePaths: [ws],
        }))
      })

      const parsed = JSON.parse(rawOut.trim())
      assert.ok(Array.isArray(parsed?.injectSteps) && parsed.injectSteps.length >= 2, `${targetKb}KB must emit >=2 multi-step injectSteps, got ${parsed?.injectSteps?.length}`)
      for (let si = 0; si < parsed.injectSteps.length; si++) {
        const stepObj = parsed.injectSteps[si]
        assert.deepEqual(Object.keys(stepObj.systemMessage), ['systemMessage'], `${targetKb}KB Step ${si} must have strictly zero metadata fields`)
        const stepMsg = stepObj.systemMessage.systemMessage
        const stepBytes = Buffer.byteLength(stepMsg, 'utf8')
        assert.ok(stepBytes <= 40_000, `${targetKb}KB Step ${si} UTF-8 bytes (${stepBytes}) must be <= 40,000`)
        assert.equal(stepMsg.includes('\ufffd'), false, `${targetKb}KB Step ${si} must have zero UTF-8 replacement chars`)
      }
      const step0Msg = parsed.injectSteps[0].systemMessage.systemMessage
      assert.ok(
        step0Msg.includes('[AGY_COMPACT_HANDOFF_V1') && step0Msg.includes('## 4. '),
        `${targetKb}KB Step 0 must contain header [AGY_COMPACT_HANDOFF_V1 and ## 4 L2`,
      )
      const joinedMsg = parsed.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n\n')
      assert.ok(joinedMsg.includes(`END_T${turnCount}`), `${targetKb}KB reassembled payload must preserve final turn tail END_T${turnCount} without pipe truncation!`)
      const rawOutBytes = Buffer.byteLength(rawOut, 'utf8')
      const minExpectedRawBytes = targetKb <= 128 ? targetKb * 1024 : 140 * 1024
      assert.ok(rawOutBytes >= minExpectedRawBytes, `${targetKb}KB raw stdout (${rawOutBytes}B) must be >= ${minExpectedRawBytes}B`)
      const shieldMeta = JSON.parse(fs.readFileSync(path.join(storeHome, 'antigravity-sessions', 'handoffs', `shield-meta-${convId}.json`), 'utf8'))
      assert.ok(shieldMeta.elasticSec3Bytes <= 153_600, `${targetKb}KB elasticSec3Bytes=${shieldMeta.elasticSec3Bytes} must respect 153,600B cap`)
      if (targetKb === 192) {
        assert.ok(shieldMeta.sealedOverflowMaxTurn > 0, '192KB raw input must gracefully cap at 150KB and record sealedOverflowMaxTurn > 0')
      }
    }
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true })
  }
})

test('33. T38-16: Gemini <thought> contract, adjacent identical origin:main L0 merge, exact-endpoint & skewed intersection tok clip, sealedFloor & P1-B 4-surface ~30->~1.3k idempotent upgrade', async () => {
  const dir = path.join(tmpRoot, 't38-16')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())

  // --- (a) Adjacent identical origin:main L0 blocks merge cleanly while skipping comma-discrete & pending/auto blocks ---
  const mergedAdj = builderMod.mergeAdjacentIdenticalMainRenderedBlocks([
    {
      block: { level: 'L0', turns: '1..4', origin: 'main', approxTokensTag: '~1.2k', recallableTokens: 1200, topics: ['cc'], recallTag: '[recall: @span:S1-8 turns:1..4]', recallTags: ['[recall: @span:S1-8 turns:1..4]'], text: '[Compact turns:1..4 tok:~1.2k topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S1-8 turns:1..4]' },
      isL1: false,
      line: '[Compact turns:1..4 tok:~1.2k topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [M: a.mjs@2] [recall: @span:S1-8 turns:1..4]',
      rawLineWithoutFacet: '[Compact turns:1..4 tok:~1.2k topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S1-8 turns:1..4]',
      facetLine: '[M: a.mjs@2]',
      recallTag: '[recall: @span:S1-8 turns:1..4]',
      blockTags: ['[recall: @span:S1-8 turns:1..4]'],
    },
    {
      block: { level: 'L0', turns: '5..8', origin: 'main', approxTokensTag: '~1.3k', recallableTokens: 1300, topics: ['stage38'], recallTag: '[recall: @span:S9-16 turns:5..8]', recallTags: ['[recall: @span:S9-16 turns:5..8]'], text: '[Compact turns:5..8 tok:~1.3k topics:stage38 origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S9-16 turns:5..8]' },
      isL1: false,
      line: '[Compact turns:5..8 tok:~1.3k topics:stage38 origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [M: b.mjs@6] [recall: @span:S9-16 turns:5..8]',
      rawLineWithoutFacet: '[Compact turns:5..8 tok:~1.3k topics:stage38 origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S9-16 turns:5..8]',
      facetLine: '[M: b.mjs@6]',
      recallTag: '[recall: @span:S9-16 turns:5..8]',
      blockTags: ['[recall: @span:S9-16 turns:5..8]'],
    },
    // Comma-discrete block MUST NOT merge even with identical prose
    {
      block: { level: 'L0', turns: '9..10,12', origin: 'main', approxTokensTag: '~500', recallableTokens: 500, topics: ['cc'], recallTag: '[recall: @span:S17-20]', recallTags: ['[recall: @span:S17-20]'], text: '[Compact turns:9..10,12 tok:~500 topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S17-20]' },
      isL1: false,
      line: '[Compact turns:9..10,12 tok:~500 topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S17-20]',
      rawLineWithoutFacet: '[Compact turns:9..10,12 tok:~500 topics:cc origin:main] 同一章主模型摘要 SAME_PROSE_CH1 [recall: @span:S17-20]',
      recallTag: '[recall: @span:S17-20]',
      blockTags: ['[recall: @span:S17-20]'],
    },
    // Adjacent pending blocks MUST NOT merge or duplicate
    {
      block: { level: 'L0', turns: '13..14', origin: 'pending', recallTag: '[recall: @span:S21-24]', recallTags: ['[recall: @span:S21-24]'], text: '[Compact turns:13..14 origin:pending] [待主模型回填] [recall: @span:S21-24]' },
      isL1: false,
      line: '[Compact turns:13..14 origin:pending] [待主模型回填] [recall: @span:S21-24]',
      rawLineWithoutFacet: '[Compact turns:13..14 origin:pending] [待主模型回填] [recall: @span:S21-24]',
      recallTag: '[recall: @span:S21-24]',
      blockTags: ['[recall: @span:S21-24]'],
    },
    {
      block: { level: 'L0', turns: '15..16', origin: 'pending', recallTag: '[recall: @span:S25-28]', recallTags: ['[recall: @span:S25-28]'], text: '[Compact turns:15..16 origin:pending] [待主模型回填] [recall: @span:S25-28]' },
      isL1: false,
      line: '[Compact turns:15..16 origin:pending] [待主模型回填] [recall: @span:S25-28]',
      rawLineWithoutFacet: '[Compact turns:15..16 origin:pending] [待主模型回填] [recall: @span:S25-28]',
      recallTag: '[recall: @span:S25-28]',
      blockTags: ['[recall: @span:S25-28]'],
    },
  ])
  assert.equal(mergedAdj.length, 4, 'Expected 1..4+5..8 merged into 1..8, while comma 9..10,12 and pending 13..14 / 15..16 stay separate')
  assert.equal(mergedAdj[0].block.turns, '1..8')
  assert.match(mergedAdj[0].line, /^\[Compact turns:1\.\.8 tok:~2\.5k topics:cc,stage38 origin:main\]/)
  assert.match(mergedAdj[0].rawLineWithoutFacet, /^\[Compact turns:1\.\.8 tok:~2\.5k topics:cc,stage38 origin:main\]/)
  assert.equal(mergedAdj[0].block.text, mergedAdj[0].line)
  assert.ok(mergedAdj[0].line.includes('@span:S1-8') && mergedAdj[0].line.includes('@span:S9-16'))

  // --- (b) 9..12 [~2k] vs mainSpan 9..16 [~16k] exact endpoint guard + skewed turnTokLookup intersection clip (~2k) + mTok > 0 guard ---
  const convSkew = 'conv-t38-16-skew'
  const sidSkew = 'session-t38-16-skew'
  const brainSkew = path.join(dir, 'brain', convSkew)
  const trSkew = path.join(brainSkew, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convSkew, sidSkew, ws)
  const cpSkew = writeMinimalCheckpointTranscript(trSkew, 20)

  const skewEvents = [{ seq: 0, type: 'session/created', time: 1000, header: { id: sidSkew, cwd: ws }, data: { header: { id: sidSkew, cwd: ws } } }]
  for (let t = 9; t <= 16; t++) {
    const cjkCount = t <= 12 ? 770 : 5400 // ~500 tok/turn for 9..12 (= ~2k total), ~3500 tok/turn for 13..16 (= ~14k total)
    skewEvents.push({ seq: skewEvents.length, type: 'turn/start', time: t * 1000, data: { turn: t } })
    skewEvents.push({ seq: skewEvents.length, type: 'user/message', surfaceOp: 'append', time: t * 1000 + 10, data: { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: '测'.repeat(cjkCount) }] } })
    skewEvents.push({ seq: skewEvents.length, type: 'assistant/message', surfaceOp: 'append', time: t * 1000 + 20, data: { turn: t, message: { role: 'assistant', content: [{ type: 'text', text: '答' }] } } })
    skewEvents.push({ seq: skewEvents.length, type: 'turn/end', time: t * 1000 + 30, data: { turn: t } })
  }
  writeSessionArtifact(storeHome, 'proj-skew', sidSkew, skewEvents, { compress: true })

  // Direct unit check on mTok=0 guard + skewed lookup
  const skewLookup = builderMod.buildTurnTokLookupMap(skewEvents)
  const clipped912 = builderMod.computeClippedMainSpansTokens([
    { fromTurn: 9, toTurn: 16, recallableTokens: 16000, approxTokensTag: '~16k' },
    { fromTurn: 9, toTurn: 12, recallableTokens: 0, approxTokensTag: '' },
  ], 9, 12, skewLookup)
  assert.ok(clipped912 >= 1800 && clipped912 <= 2300, `Expected skewed intersection clip ~2000 tok for 9..12 (NOT 16000 or linear 8000), got ${clipped912}`)

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.writeFileSync(path.join(handoffsDir, `main-spans-${convSkew}.json`), JSON.stringify({
    version: 1,
    conversationId: convSkew,
    dshSessionId: sidSkew,
    updatedAt: 5000,
    spans: [{ fromTurn: 9, toTurn: 16, turns: '9..16', topics: ['skew'], summary: '跨界大章 T9..16 SKEW_CH_OK', origin: 'main', isCoarseChapter: true, recallableTokens: 16000, approxTokensTag: '~16k', updatedAt: 5000 }],
    coarseChapters: [{ fromTurn: 9, toTurn: 16, turns: '9..16', topics: ['skew'], summary: '跨界大章 T9..16 SKEW_CH_OK', origin: 'main', isCoarseChapter: true, recallableTokens: 16000, approxTokensTag: '~16k', updatedAt: 5000 }],
  }, null, 2), 'utf8')
  writeStagedHandoff(storeHome, convSkew, {
    version: 1,
    handoffId: 'ho_t38_16_skew',
    conversationId: convSkew,
    dshSessionId: sidSkew,
    createdAt: Date.now(),
    summaryBlocks: [
      { level: 'L0', turns: '9..12', approxTokensTag: '~2k', recallableTokens: 2000, topics: ['skew'], origin: 'auto', recallTag: '[recall: @span:S2-10 turns:9..12]', text: '[Compact turns:9..12 tok:~2k topics:skew origin:auto] req: 旧 | done: 旧 [recall: @span:S2-10 turns:9..12]' },
    ],
    recallTags: ['[recall: @span:S2-10 turns:9..12]'],
    recentTurns: [
      { turn: 13, user: 'T13', assistant: 'A13' },
      { turn: 14, user: 'T14', assistant: 'A14' },
      { turn: 15, user: 'T15', assistant: 'A15' },
      { turn: 16, user: 'T16', assistant: 'A16' },
    ],
  })
  const builtSkew = await builderMod.buildPreInvocationInjection({
    conversationId: convSkew,
    transcriptPath: trSkew,
    artifactDirectoryPath: brainSkew,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 20,
    checkpointLineStartOffset: cpSkew,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.match(builtSkew.systemMessage, /\[Compact turns:9\.\.12 tok:~2(?:\.\d)?k topics:skew origin:main\] 跨界大章 T9\.\.16 SKEW_CH_OK/, `Physical block 9..12 must NOT relabel to 9..16 or bloat tok to ~16k:\n${builtSkew.systemMessage}`)

  // --- (c), (d), (e) MCP sealedFloor, P1-B ~30 -> ~1.3k 4-surface calibration + handoffDirty===false idempotency, and TOOLS/AGENTS contract ---
  const convP1b = 'conv-t38-16-p1b'
  const sidP1b = 'session-t38-16-p1b'
  const brainP1b = path.join(dir, 'brain', convP1b)
  const trP1b = path.join(brainP1b, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convP1b, sidP1b, ws)
  const cpP1b = writeMinimalCheckpointTranscript(trP1b, 60)

  // Seed archive with closed Turn 45 (~400 tok) + UNCLOSED Turn 46 (`turn/start 46` only, 0 message tokens flushed yet!)
  const p1bEvents = [
    { seq: 0, type: 'session/created', time: 1000, header: { id: sidP1b, cwd: ws }, data: { header: { id: sidP1b, cwd: ws } } },
    { seq: 1, type: 'turn/start', time: 2000, data: { turn: 45 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', time: 2010, data: { turn: 45, source: { kind: 'user' }, content: [{ type: 'text', text: '前序闭合轮'.repeat(120) }] } },
    { seq: 3, type: 'assistant/message', surfaceOp: 'append', time: 2020, data: { turn: 45, message: { role: 'assistant', content: [{ type: 'text', text: '闭合回复' }] } } },
    { seq: 4, type: 'turn/end', time: 2030, data: { turn: 45 } },
    { seq: 5, type: 'turn/start', time: 3000, data: { turn: 46 } },
  ]
  writeSessionArtifact(storeHome, 'proj-p1b', sidP1b, p1bEvents, { compress: true })

  // Seed shield-meta with sealedOverflowMaxTurn: 44 to test sealedFloor guard first
  const p1bMetaPath = path.join(handoffsDir, `shield-meta-${convP1b}.json`)
  fs.writeFileSync(p1bMetaPath, JSON.stringify({ version: 1, conversationId: convP1b, sealedOverflowMaxTurn: 44, updatedAt: Date.now() }), 'utf8')

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    const { listRes } = await client.handshake()
    const mainMeta = { 'antigravity.google/conversation_id': convP1b, 'antigravity.google/root_conversation_id': convP1b }

    // (e) Verify TOOLS schema + AGENTS.md + shield banner contract
    const ccTool = listRes.result.tools.find((t) => t.name === 'context_compact')
    const rulesTxt = fs.readFileSync(path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8')
    assert.ok(ccTool.description.includes('<thought>') && ccTool.description.includes('mode=cut-180k'))
    assert.ok(ccTool.inputSchema.properties.spans.items.properties.turns.description.includes('mode=cut-180k'))
    assert.ok(rulesTxt.includes('<thought>') && rulesTxt.includes('mode=cut-180k'))
    assert.ok(builtSkew.systemMessage.includes('<thought>') && builtSkew.systemMessage.includes('mode=cut-180k'))

    // (c) Requesting turns <= sealedFloor (44) without allow_overwrite MUST fail with COMPACT_E_NO_UNSEALED_TURNS
    const sealedErr = await client.callTool('context_compact', { spans: [{ turns: '1..44', summary: '试图倒灌已封存轮次' }] }, mainMeta)
    assert.equal(sealedErr.isError, true)
    assert.match(sealedErr.text, /COMPACT_E_NO_UNSEALED_TURNS/)

    // Index Turn 45 first
    const res45 = await client.callTool('context_compact', { spans: [{ turns: '45', topics: ['p1b'], summary: '完成第 45 轮闭合记录' }] }, mainMeta)
    assert.equal(res45.isError, false)

    // (d) Step 1: Mid-turn at unclosed Turn 46 -> gets lightweight ~30 unclosed tail floor!
    const res46Mid = await client.callTool('context_compact', { spans: [{ turns: 'auto', topics: ['p1b'], summary: '第 46 轮工具中段趁热归档结论 T46_MAIN_SUMMARY' }] }, mainMeta)
    assert.equal(res46Mid.isError, false, res46Mid.text)
    assert.match(res46Mid.text, /turns:46 tok:~30/)

    // Simulate compaction creating handoff block 46 with initial ~30 tag while Turn 46 finishes with ~1,300 tokens in archive, and Turn 47 opens
    const p1bHandoffPath = path.join(handoffsDir, `handoff-${convP1b}.json`)
    writeStagedHandoff(storeHome, convP1b, {
      version: 1,
      handoffId: 'ho_t38_16_p1b',
      conversationId: convP1b,
      dshSessionId: sidP1b,
      createdAt: 10000,
      updatedAt: 10000,
      summaryBlocks: [
        { level: 'L0', turns: '46', approxTokensTag: '~30', recallableTokens: 30, topics: ['p1b'], origin: 'main', recallTag: '[recall: @span:S5-8 turns:46]', text: '[Compact turns:46 tok:~30 topics:p1b origin:main] 第 46 轮工具中段趁热归档结论 T46_MAIN_SUMMARY [recall: @span:S5-8 turns:46]' },
      ],
      recallTags: ['[recall: @span:S5-8 turns:46]'],
      recentTurns: [{ turn: 47, user: '进入第47轮', assistant: '第47轮回复' }],
    })
    const closed46Events = [
      ...p1bEvents,
      { seq: 6, type: 'user/message', surfaceOp: 'append', time: 3010, data: { turn: 46, source: { kind: 'user' }, content: [{ type: 'text', text: '重'.repeat(1000) }] } },
      { seq: 7, type: 'assistant/message', surfaceOp: 'append', time: 3020, data: { turn: 46, message: { role: 'assistant', content: [{ type: 'text', text: '答'.repeat(1000) }] } } },
      { seq: 8, type: 'turn/end', time: 3030, data: { turn: 46 } },
      { seq: 9, type: 'turn/start', time: 4000, data: { turn: 47 } },
    ]
    const archive46Path = path.join(storeHome, 'sessions', 'proj-p1b', sidP1b, 'session.jsonl.zstd')
    fs.writeFileSync(archive46Path, zlib.zstdCompressSync(Buffer.from(closed46Events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')))
    const bumpSec = Math.floor(Date.now() / 1000) + 5
    fs.utimesSync(archive46Path, bumpSec, bumpSec)

    // Step 2: At Turn 47, calling context_compact({ turns: "auto" }) binds 47 AND chronPrior upgrades Turn 46 from ~30 -> ~1.3k across ledger + handoff!
    const res47 = await client.callTool('context_compact', { spans: [{ turns: 'auto', topics: ['p1b'], summary: '第 47 轮收尾摘要 T47_MAIN_SUMMARY' }] }, mainMeta)
    assert.equal(res47.isError, false, res47.text)
    const ledgerAfter47 = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convP1b}.json`), 'utf8'))
    const span46InLedger = ledgerAfter47.spans.find((s) => s.turns === '46')
    assert.equal(span46InLedger.approxTokensTag, '~1.3k', `Expected main-spans Turn 46 upgraded to ~1.3k, got ${JSON.stringify(span46InLedger)}`)

    const handoffAfter47 = JSON.parse(fs.readFileSync(p1bHandoffPath, 'utf8'))
    const blk46 = handoffAfter47.summaryBlocks.find((b) => b.turns === '46')
    assert.equal(blk46.approxTokensTag, '~1.3k', `Expected handoff summaryBlock 46 upgraded to ~1.3k, got ${JSON.stringify(blk46)}`)
    assert.ok(blk46.recallableTokens >= 1250 && blk46.text.includes('tok:~1.3k'))

    // Step 3: Second identical call MUST leave handoffDirty === false (updatedAt untouched!)
    const prevHandoffUpdatedAt = handoffAfter47.updatedAt
    const res47Again = await client.callTool('context_compact', { spans: [{ turns: '47', allow_overwrite: true, topics: ['p1b'], summary: '第 47 轮收尾摘要 T47_MAIN_SUMMARY' }] }, mainMeta)
    assert.equal(res47Again.isError, false)
    assert.doesNotMatch(res47Again.text, /upgraded \d+ handoff block/)
    const handoffAfterRepeat = JSON.parse(fs.readFileSync(p1bHandoffPath, 'utf8'))
    assert.equal(handoffAfterRepeat.updatedAt, prevHandoffUpdatedAt, 'Idempotent repeat call MUST keep handoffDirty === false without rewriting handoff file!')
  } finally {
    await client.close()
  }

  // Step 4: Shield build also renders upgraded tok:~1.3k via unlocked injectApproxTokensIntoHeader
  const builtP1b = await builderMod.buildPreInvocationInjection({
    conversationId: convP1b,
    transcriptPath: trP1b,
    artifactDirectoryPath: brainP1b,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 60,
    checkpointLineStartOffset: cpP1b,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.match(builtP1b.systemMessage, /\[Compact turns:46 tok:~1\.3k topics:p1b origin:main\]/)
})

test('34. T38-17(a): Hot DSH session Turn 5 activeDshTurn zero-latency sync in conv-<cid>.json lets mcp-server (let currentOpenTurn) bind turns:..5 (currentTurn=5)', async () => {
  const dir = path.join(tmpRoot, 't38-17')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))

  const convId = 'conv-t38-17-hot-turn5'
  const dshSid = 'session-t38-17-hot'
  // Archive on disk only flushed closed Turns 1..4 (SessionWriteBehind has NOT flushed turn/start 5 yet!)
  const archiveEvents = [{ seq: 0, type: 'session/created', time: 1000, header: { id: dshSid, cwd: ws }, data: { header: { id: dshSid, cwd: ws } } }]
  for (let t = 1; t <= 4; t++) {
    archiveEvents.push({ seq: archiveEvents.length, type: 'turn/start', time: t * 1000, data: { turn: t } })
    archiveEvents.push({ seq: archiveEvents.length, type: 'user/message', surfaceOp: 'append', time: t * 1000 + 10, data: { turn: t, source: { kind: 'user' }, content: [{ type: 'text', text: `第${t}轮请求` }] } })
    archiveEvents.push({ seq: archiveEvents.length, type: 'assistant/message', surfaceOp: 'append', time: t * 1000 + 20, data: { turn: t, message: { role: 'assistant', content: [{ type: 'text', text: `第${t}轮完成` }] } } })
    archiveEvents.push({ seq: archiveEvents.length, type: 'turn/end', time: t * 1000 + 30, data: { turn: t } })
  }
  writeSessionArtifact(storeHome, 'proj-t38-17', dshSid, archiveEvents, { compress: true })

  // Simulate `_runTurnInner:4397` `_syncConvIndex(5)` writing `activeDshTurn: 5` + full lineage metadata to `conv-<cid>.json`
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(path.join(handoffsDir, `conv-${convId}.json`), JSON.stringify({
    version: 1,
    conversationId: convId,
    dshSessionId: dshSid,
    cwd: ws,
    isChildSession: false,
    parentSessionId: null,
    externalCallerId: null,
    delegationDepth: 0,
    activeDshTurn: 5,
    updatedAt: Date.now(),
  }, null, 2), 'utf8')

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const res = await client.callTool(
      'context_compact',
      {
        spans: [
          {
            turns: 'auto',
            topics: ['stage38', 'hot-sync'],
            summary: '第 1..5 轮含当前第 5 轮活跃 <thought> 根因锚点与核心结论零延迟归档 HOT_TURN_5_OK',
          },
        ],
      },
      {
        'antigravity.google/conversation_id': convId,
        'antigravity.google/root_conversation_id': convId,
      },
    )
    assert.equal(res.isError, false, `Expected zero error (no const currentOpenTurn TypeError!), got: ${res.text}`)
    assert.match(res.text, /bound_turns:\s*1\.\.5\s*\(currentTurn=5\)/, `Expected bound_turns: 1..5 (currentTurn=5), got: ${res.text}`)
    assert.match(res.text, /openTurn=5.*unindexedTurns=none/, `Expected openTurn=5 and unindexedTurns=none, got: ${res.text}`)

    const convLedger = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8'))
    const sessLedger = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${dshSid}.json`), 'utf8'))
    assert.equal(convLedger.spans[0].turns, '1..5')
    assert.equal(sessLedger.spans[0].turns, '1..5')
  } finally {
    await client.close()
  }
})

test('35. T38-17(b): Pitfall 1B postCompactTurnGrowthTokens (+40k >= 25k) holds turn/end cut, injects stale hint on next turn, unblocks via turns:"auto" (maxLedgerToTurn > staleLedger.turn), and exempts compliant tail-step (growth=0)', async () => {
  const dir = path.join(tmpRoot, 't38-17b')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))

  const dshCompactRoot = (typeof builderMod.resolveCompactPkgRoot === 'function' ? builderMod.resolveCompactPkgRoot() : '')
    || DSH_COMPACT_ROOT
  const compactEngine = await import(pathToFileURL(path.join(dshCompactRoot, 'lib', 'index.js')).href)

  const convId = 'conv-t38-17b-pitfall-1b'
  const dshSid = 'session-t38-17b-pitfall-1b'
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Build in-memory DSH v4 session + matching disk archive so mcp-server.mjs and dsh-context-compact share exact turn/ledger state
  const events = []
  const surfaceNodes = []
  const session = {
    id: dshSid,
    header: { id: dshSid, cwd: ws, provider: 'antigravity' },
    meta: { id: dshSid, cwd: ws, provider: 'antigravity' },
    get seq() { return events.length },
    surface: { nodes: surfaceNodes, replaceGeneration: 0 },
    snapshotEvents: () => events,
    eventAt: (seq) => events[seq],
    requestContext: () => ({ provider: 'antigravity', contextWindow: 1_000_000 }),
    append(type, data, opts = {}) {
      const seq = events.length
      const ev = {
        seq,
        type,
        time: data?.time || Date.now(),
        ...(type === 'session/created' ? { header: data?.header } : {}),
        data,
        ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
      }
      events.push(ev)
      if (opts.surfaceOp === 'append') surfaceNodes.push(seq)
      return ev
    },
  }
  session.append('session/created', { time: 1000, header: { id: dshSid, cwd: ws, provider: 'antigravity' } })
  const appendClosedTurn = (t, text) => {
    session.append('turn/start', { turn: t, time: t * 1000 })
    session.append('user/message', { turn: t, time: t * 1000 + 10, source: { kind: 'user' }, content: [{ type: 'text', text: `U${t}: ${text}` }] }, { surfaceOp: 'append' })
    session.append('assistant/message', { turn: t, time: t * 1000 + 20, message: { role: 'assistant', content: [{ type: 'text', text: `A${t}: ${text}` }] } }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: t, time: t * 1000 + 30 })
  }
  for (let t = 1; t <= 4; t++) appendClosedTurn(t, '阶段基线工作')
  writeSessionArtifact(storeHome, 'proj-t38-17b', dshSid, events, { compress: true })

  const syncConvActiveTurn = (activeDshTurn) => {
    fs.writeFileSync(path.join(handoffsDir, `conv-${convId}.json`), JSON.stringify({
      version: 1,
      conversationId: convId,
      dshSessionId: dshSid,
      cwd: ws,
      isChildSession: false,
      parentSessionId: null,
      externalCallerId: null,
      delegationDepth: 0,
      activeDshTurn,
      updatedAt: Date.now(),
    }, null, 2), 'utf8')
  }

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    // 1) Compliant final-step call at Turn 4 (`postCompactTurnGrowthTokens === 0`, even with huge 210k final turn): MUST NOT mark ledgerStale!
    syncConvActiveTurn(4)
    const ok4 = await client.callTool('context_compact', {
      spans: [{ turns: 'auto', topics: ['stage38'], summary: '第 1..4 轮尾步合规归档 COMPLIANT_TAIL_STEP_OK' }],
    }, meta)
    assert.equal(ok4.isError, false, ok4.text)
    assert.match(ok4.text, /bound_turns:\s*1\.\.4\s*\(currentTurn=4\)/)

    compactEngine.noteUsageCalibration(
      session,
      { contextPromptTokens: 210_000, lastCompactCallContextTokens: 210_000, postCompactTurnGrowthTokens: 0 },
      0,
      undefined,
      { turn: 4, isAgy: true },
    )
    const bundle4 = compactEngine.loadAgyMainSpans(session, { handoffsDir }, convId)
    const check4 = compactEngine.inspectAgyUnindexedTurns(session, undefined, bundle4)
    assert.equal(check4.ledgerStale, false, 'Compliant tail-step context_compact (growth=0) MUST NEVER be misclassified as stale!')
    assert.equal(check4.unindexedClosedTurns, 0, 'All 1..4 turns indexed with growth=0 must leave unindexedClosedTurns === 0')

    // 2) Premature mid-turn call at Turn 5 followed by +40k tool reads (`postCompactTurnGrowthTokens = 40_000 >= 25_000`)
    syncConvActiveTurn(5)
    const early5 = await client.callTool('context_compact', {
      spans: [{ turns: 'auto', topics: ['stage38'], summary: '第 5 轮前半步过早归档摘要 EARLY_T5' }],
    }, meta)
    assert.equal(early5.isError, false, early5.text)
    assert.match(early5.text, /bound_turns:\s*5\s*\(currentTurn=5\)/)

    appendClosedTurn(5, '后半步继续读取 40k 大文件并得出新结论')
    writeSessionArtifact(storeHome, 'proj-t38-17b', dshSid, events, { compress: true })
    compactEngine.noteUsageCalibration(
      session,
      { contextPromptTokens: 225_000, lastCompactCallContextTokens: 185_000, postCompactTurnGrowthTokens: 40_000 },
      0,
      undefined,
      { turn: 5, isAgy: true },
    )
    const bundle5 = compactEngine.loadAgyMainSpans(session, { handoffsDir }, convId)
    const check5 = compactEngine.inspectAgyUnindexedTurns(session, undefined, bundle5)
    assert.equal(check5.ledgerStale, true, '+40k post-compact growth in Turn 5 MUST latch ledgerStale === true to hold turn/end cut!')
    assert.ok(check5.unindexedClosedTurns >= 1, 'Stale Turn 5 must count toward unindexedClosedTurns so Rule W holds at turn/end')

    // 3) Next turn (Turn 6 open): decideAgyCompactTailNote injects mode=cut-180k WITH explicit stale recovery hint!
    session.append('turn/start', { turn: 6, time: 6000 })
    session.append('user/message', { turn: 6, time: 6010, source: { kind: 'user' }, content: [{ type: 'text', text: '继续第 6 轮收尾' }] }, { surfaceOp: 'append' })
    syncConvActiveTurn(6)
    const tailDecision6 = compactEngine.decideAgyCompactTailNote(
      { sessionObj: session, conversationId: convId, upstreamTokens: 225_000 },
      { handoffsDir },
    )
    assert.equal(tailDecision6.inject, true, 'Turn 6 must receive mode=cut-180k tail note when Turn 5 ledger is stale')
    assert.equal(tailDecision6.mode, 'cut-180k')
    assert.ok(
      tailDecision6.note.includes('上轮写摘要后仍有新增读取，请顺带将上轮后半步关键结论并入本轮摘要'),
      `Expected stale recovery hint in tail note, got:\n${tailDecision6.note}`,
    )
    tailDecision6.commit?.()

    // 4) Calling context_compact({ turns: "auto" }) at Turn 6 advances maxLedgerToTurn = 6 > staleLedger.turn (5) and naturally unblocks!
    const resolve6 = await client.callTool('context_compact', {
      spans: [{ turns: 'auto', topics: ['stage38'], summary: '补齐第 5 轮后半步结论与第 6 轮收尾 RESOLVED_T6_OK' }],
    }, meta)
    assert.equal(resolve6.isError, false, resolve6.text)
    assert.match(resolve6.text, /bound_turns:\s*6\s*\(currentTurn=6\)/)

    session.append('assistant/message', { turn: 6, time: 6020, message: { role: 'assistant', content: [{ type: 'text', text: '第 6 轮已完成' }] } }, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 6, time: 6030 })
    compactEngine.noteUsageCalibration(
      session,
      { contextPromptTokens: 228_000, lastCompactCallContextTokens: 228_000, postCompactTurnGrowthTokens: 0 },
      0,
      undefined,
      { turn: 6, isAgy: true },
    )
    const bundle6 = compactEngine.loadAgyMainSpans(session, { handoffsDir }, convId)
    const check6 = compactEngine.inspectAgyUnindexedTurns(session, undefined, bundle6)
    assert.equal(check6.ledgerStale, false, 'Advancing maxLedgerToTurn (6 > 5) via turns:"auto" MUST naturally clear staleLedger!')
    assert.equal(check6.unindexedClosedTurns, 0, 'Turn 6 turn/end must now have unindexedClosedTurns === 0 and unblock auto-cut!')
  } finally {
    await client.close()
  }
})

// ============================================================================
// SPEC-SHIELD-P0-HOTFIX (v3.1) Regression Suite: T-SHIELD-01 .. T-SHIELD-06
// ============================================================================

test('36. T-SHIELD-01: >2.2MB truncated window + cross-source fingerprint mismatch zero flood & zero fabricated 609..613 origin:pending', async () => {
  const dir = path.join(tmpRoot, 't-shield-01')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-shield-01'
  const dshSid = 'session-t-shield-01'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(path.dirname(trPath), { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  writeConvBinding(storeHome, convId, dshSid, ws)

  // Build >2.2MB transcript_full.jsonl with 56 old turns so 2MB tail window is truncated
  const oldLines = []
  let stepIdx = 1
  const heavyFiller = '旧历史大段对话日志用于撑爆两兆尾窗检验倒灌拦截_'.repeat(350) // ~22KB UTF-8 each
  for (let i = 1; i <= 56; i++) {
    const ts = `2026-12-01T08:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`
    oldLines.push(
      JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: ts, content: `<USER_REQUEST>\nOLD_FLOOD_TURN_${i} ${heavyFiller}\n</USER_REQUEST>` }),
      JSON.stringify({ step_index: stepIdx++, type: 'PLANNER_RESPONSE', content: `OLD_FLOOD_REPLY_${i} ${heavyFiller}` }),
    )
  }
  const preStageText = oldLines.join('\n') + '\n'
  const stagedOffset = Buffer.byteLength(preStageText, 'utf8')
  assert.ok(stagedOffset > 2_200_000, `Fixture transcript must exceed 2.2MB, got ${stagedOffset}`)

  const postCompactLines = [
    JSON.stringify({ step_index: stepIdx++, type: 'USER_INPUT', created_at: '2026-12-02T15:02:10Z', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
  ].join('\n') + '\n'
  const cpOffset = stagedOffset + Buffer.byteLength(postCompactLines, 'utf8')
  const cpLine = JSON.stringify({ step_index: stepIdx++, type: 'CHECKPOINT', status: 'DONE' }) + '\n'
  fs.writeFileSync(trPath, preStageText + postCompactLines + cpLine, 'utf8')

  const recent8 = Array.from({ length: 8 }, (_, idx) => ({
    turn: 601 + idx,
    ts: `2026-12-02T15:00:0${idx}Z`,
    user: `DSH_RECENT_USER_${601 + idx}`,
    assistant: `DSH_RECENT_REPLY_${601 + idx}`,
  }))

  // Case A: Explicit stagedOffset before /compact + CHECKPOINT (exact 2026-12-02 15:02:16 incident)
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_shield_01_explicit',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    stagedAtTranscriptOffset: stagedOffset,
    stagedTranscriptPath: trPath,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..600',
        topics: ['shield-hotfix'],
        origin: 'main',
        recallTag: '[recall: @span:S1-1200 turns:1..600]',
        text: '[Compact turns:1..600 tok:~120k topics:shield-hotfix origin:main] 历史 1..600 轮已归档 [recall: @span:S1-1200 turns:1..600]',
      },
    ],
    recallTags: ['[recall: @span:S1-1200 turns:1..600]'],
    recentTurns: recent8,
  })

  const builtA = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: stepIdx - 1,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const sec3TurnsA = builtA.systemMessage.match(/### Turn #\d+/g) || []
  assert.deepEqual(
    sec3TurnsA,
    recent8.map((t) => `### Turn #${t.turn}`),
    `Expected strictly 8 turns 601..608 with zero flood, got: ${sec3TurnsA.join(', ')}`,
  )
  assert.equal(builtA.systemMessage.includes('OLD_FLOOD_TURN_'), false, 'Zero old transcript turns may flood ## 3')
  assert.equal(builtA.systemMessage.includes('609..613'), false, 'Zero fabricated 609..613 gap may appear in ## 1')
  assert.equal(/\[Compact[^\]]*\borigin:pending\b/i.test(builtA.systemMessage), false, 'Zero fabricated [Compact ... origin:pending] block may appear')
  assert.equal(builtA.sealedOverflowMaxTurn, 0, 'sealedOverflowMaxTurn must be 0 without flood')

  // Case B: Legacy stagedOff <= 0 on the same >2.2MB truncated window with mismatched fingerprints (old L7809-7812 eradicated)
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_shield_01_legacy_no_off',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    stagedTranscriptPath: trPath,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L0',
        turns: '1..600',
        topics: ['shield-hotfix'],
        origin: 'main',
        recallTag: '[recall: @span:S1-1200 turns:1..600]',
        text: '[Compact turns:1..600 tok:~120k topics:shield-hotfix origin:main] 历史 1..600 轮已归档 [recall: @span:S1-1200 turns:1..600]',
      },
    ],
    recallTags: ['[recall: @span:S1-1200 turns:1..600]'],
    recentTurns: recent8,
  })
  const builtB = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: stepIdx - 1,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: 'ho_shield_01_explicit',
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const sec3TurnsB = builtB.systemMessage.match(/### Turn #\d+/g) || []
  assert.deepEqual(sec3TurnsB, recent8.map((t) => `### Turn #${t.turn}`), 'Legacy stagedOff<=0 truncated window must also emit 0 flood')
  assert.equal(builtB.systemMessage.includes('OLD_FLOOD_TURN_'), false)
  assert.equal(builtB.sealedOverflowMaxTurn, 0)
})

test('37. T-SHIELD-02: stagedOff exact delta (LF & CRLF), mid-turn notif/tool/reply suppression, Chinese continuation-byte alignment & ts guard inertia', async () => {
  const dir = path.join(tmpRoot, 't-shield-02')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  // --- (a) Clean line-end stagedOff for both LF and CRLF: never swallows first post-stage line, zero old turns ---
  for (const eolKind of ['lf', 'crlf']) {
    const eol = eolKind === 'crlf' ? '\r\n' : '\n'
    const cDir = path.join(dir, `part-a-${eolKind}`)
    const storeHome = path.join(cDir, 'dsh')
    const convId = `conv-sh02-a-${eolKind}`
    const dshSid = `session-sh02-a-${eolKind}`
    const brainDir = path.join(cDir, 'brain', convId)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)

    const pre = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-02T09:00:00Z', content: '<USER_REQUEST>\nPRE_STAGE_OLD_TURN_A\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'PRE_STAGE_OLD_REPLY_A' }),
    ].join(eol) + eol
    const stagedOff = Buffer.byteLength(pre, 'utf8')
    const post = [
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-02T10:01:00Z', content: '<USER_REQUEST>\nDELTA_EXACT_609\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: 'DELTA_EXACT_REPLY_609' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-12-02T10:02:00Z', content: '<USER_REQUEST>\nDELTA_EXACT_610\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', content: 'DELTA_EXACT_REPLY_610' }),
    ].join(eol) + eol
    const cpOff = stagedOff + Buffer.byteLength(post, 'utf8')
    const cp = JSON.stringify({ step_index: 7, type: 'CHECKPOINT', status: 'DONE' }) + eol
    fs.writeFileSync(trPath, pre + post + cp, 'utf8')

    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: `ho_sh02_a_${eolKind}`,
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: stagedOff,
      stagedTranscriptPath: trPath,
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..607', origin: 'main', text: '[Compact turns:1..607 origin:main] 已归档' }],
      recentTurns: [{ turn: 608, ts: '2026-12-02T10:00:00Z', user: 'DSH_T608_ANCHOR', assistant: 'DSH_T608_REPLY' }],
    })
    const built = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 7,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    assert.ok(built.systemMessage.includes('### Turn #609') && built.systemMessage.includes('DELTA_EXACT_609'), `${eolKind}: must capture first post-stage turn #609`)
    assert.ok(built.systemMessage.includes('### Turn #610') && built.systemMessage.includes('DELTA_EXACT_610'), `${eolKind}: must capture second post-stage turn #610`)
    assert.equal(built.systemMessage.includes('PRE_STAGE_OLD_TURN_A'), false, `${eolKind}: must NOT include pre-stage turns`)
  }

  // --- (b) Mid-turn stagedOff followed by <task-notification>, prior PLANNER_RESPONSE + TOOL_RESPONSE, /compact, then real USER_INPUT ---
  {
    const bDir = path.join(dir, 'part-b')
    const trPath = path.join(bDir, 'transcript_full.jsonl')
    fs.mkdirSync(bDir, { recursive: true })
    const preLine = JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-02T10:00:00Z', content: '<USER_REQUEST>\n前轮提问\n</USER_REQUEST>' }) + '\n'
    const stagedOff = Buffer.byteLength(preLine, 'utf8')
    const postLines = [
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        content: '<task-notification><task-id>bg-leak-01</task-id><status>completed</status><summary>PRIOR_TURN_NOTIF_LEAK</summary></task-notification>',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'call_prior_leak_1', name: 'edit_file', args: { Path: '/ws/leaked-prior.mjs' } }],
        content: 'PRIOR_TURN_REPLY_LEAK',
      }),
      JSON.stringify({
        step_index: 4,
        type: 'TOOL_RESPONSE',
        tool_call_id: 'call_prior_leak_1',
        tool_name: 'edit_file',
        output: 'PRIOR_TURN_TOOL_LEAK',
      }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-12-02T10:00:30Z', content: '<USER_REQUEST>\n/compact\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 6,
        type: 'USER_INPUT',
        created_at: '2026-12-02T10:00:40Z',
        content: '<task-notification><task-id>bg-leak-02</task-id><status>completed</status><summary>PURE_NOTIF_USER_LEAK</summary></task-notification>',
      }),
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', created_at: '2026-12-02T10:01:00Z', content: '<USER_REQUEST>\nCLEAN_T609_USER\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', content: 'CLEAN_T609_REPLY' }),
    ].join('\n') + '\n'
    const cpOff = stagedOff + Buffer.byteLength(postLines, 'utf8')
    fs.writeFileSync(trPath, preLine + postLines + JSON.stringify({ step_index: 9, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

    const ctx = builderMod.extractTranscriptTailContext(trPath, cpOff, {
      minStartOffset: stagedOff,
      suppressLeadingContinuedTurn: true,
    })
    assert.equal(ctx.allTurns.length, 1, `Expected strictly 1 clean post-stage turn, got ${ctx.allTurns.length}`)
    assert.equal(ctx.allTurns[0].user, 'CLEAN_T609_USER')
    assert.equal(ctx.allTurns[0].assistant, 'CLEAN_T609_REPLY')
    assert.equal(ctx.allTurns[0].taskNotifications, undefined, 'Zero prior taskNotifications may leak into clean turn')
    assert.equal(ctx.allTurns[0].toolRecords, undefined, 'Zero prior toolRecords may leak into clean turn')
    const serialized = JSON.stringify(ctx)
    assert.equal(serialized.includes('PRIOR_TURN_NOTIF_LEAK'), false)
    assert.equal(serialized.includes('PRIOR_TURN_REPLY_LEAK'), false)
    assert.equal(serialized.includes('PRIOR_TURN_TOOL_LEAK'), false)
    assert.equal(serialized.includes('PURE_NOTIF_USER_LEAK'), false)
    assert.equal(serialized.includes('(continued turn)'), false)
    assert.equal(serialized.includes('leaked-prior.mjs'), false)
  }

  // --- (c) stagedOff lands on Chinese UTF-8 continuation byte (0x80..0xbf) followed by \n and Chinese-first USER_INPUT ---
  {
    const cDir = path.join(dir, 'part-c')
    const trPath = path.join(cDir, 'transcript_full.jsonl')
    fs.mkdirSync(cDir, { recursive: true })
    const line1 = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: '前轮中文残行测试内容' }) + '\n'
    const line2 = JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2026-12-02T10:05:00Z', content: '<USER_REQUEST>\n中文首字增量问题_CONT_OK\n</USER_REQUEST>' }) + '\n'
    const line3 = JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: '中文增量回复_CONT_OK' }) + '\n'
    const rawBuf = Buffer.from(line1 + line2 + line3, 'utf8')
    fs.writeFileSync(trPath, rawBuf)
    // Locate a UTF-8 continuation byte inside line1's Chinese bytes
    const line1Buf = Buffer.from(line1, 'utf8')
    let contOff = -1
    for (let i = 0; i < line1Buf.length; i++) {
      if ((line1Buf[i] & 0xc0) === 0x80) {
        contOff = i
        break
      }
    }
    assert.ok(contOff > 0 && (rawBuf[contOff] & 0xc0) === 0x80, 'Must target a genuine UTF-8 continuation byte')
    const ctx = builderMod.extractTranscriptTailContext(trPath, rawBuf.length, {
      minStartOffset: contOff,
      suppressLeadingContinuedTurn: true,
    })
    assert.equal(ctx.allTurns.length, 1, 'Must cleanly skip partial UTF-8 line and parse subsequent Chinese USER_INPUT')
    assert.equal(ctx.allTurns[0].user, '中文首字增量问题_CONT_OK')
    assert.equal(ctx.allTurns[0].assistant, '中文增量回复_CONT_OK')
    assert.equal(JSON.stringify(ctx).includes('\ufffd'), false, 'Zero UTF-8 replacement chars allowed')
  }

  // --- (d) Mid-line with no \n in window + timestamp double-guard (epoch ms string, ISO string, missing ts inertia) ---
  {
    const dDir = path.join(dir, 'part-d')
    const trNoNl = path.join(dDir, 'no-nl.jsonl')
    fs.mkdirSync(dDir, { recursive: true })
    fs.writeFileSync(trNoNl, '{"step_index":1,"type":"PLANNER_RESPONSE","content":"NO_NEWLINE_TAIL"}', 'utf8')
    const ctxNoNl = builderMod.extractTranscriptTailContext(trNoNl, null, {
      minStartOffset: 10,
      suppressLeadingContinuedTurn: true,
    })
    assert.deepEqual(ctxNoNl.allTurns, [], 'Mid-line window without \\n must return empty delta without throwing')
    assert.equal(ctxNoNl.offsetOutOfRange, false)

    // Timestamp double-guard: numeric epoch ms string + ISO string + missing dt.ts inertia
    const storeHome = path.join(dDir, 'dsh')
    const convId = 'conv-sh02-d-ts'
    const dshSid = 'session-sh02-d-ts'
    const brainDir = path.join(dDir, 'brain', convId)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)

    const pre = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'pre' }) + '\n'
    const stagedOff = Buffer.byteLength(pre, 'utf8')
    // lastHandoffTurn.ts = 1764669600000 (2025-12-02T10:00:00.000Z)
    const post = [
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2025-12-02T09:50:00Z', content: '<USER_REQUEST>\nSTALE_TS_TURN_MUST_SKIP\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'STALE_TS_REPLY' }),
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', created_at: '2025-12-02T10:05:00Z', content: '<USER_REQUEST>\nFRESH_ISO_TS_KEEP\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', content: 'FRESH_ISO_TS_REPLY' }),
      JSON.stringify({ step_index: 6, type: 'USER_INPUT', content: '<USER_REQUEST>\nMISSING_CAND_TS_INERT_KEEP\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', content: 'MISSING_CAND_TS_REPLY' }),
    ].join('\n') + '\n'
    const cpOff = stagedOff + Buffer.byteLength(post, 'utf8')
    fs.writeFileSync(trPath, pre + post + JSON.stringify({ step_index: 8, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_sh02_d_epoch',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: stagedOff,
      stagedTranscriptPath: trPath,
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..10', origin: 'main', text: '[Compact turns:1..10 origin:main] ok' }],
      recentTurns: [{ turn: 11, ts: '1764669600000', user: 'EPOCH_ANCHOR_11', assistant: 'EPOCH_REPLY_11' }],
    })
    const builtTs = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 8,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    assert.equal(builtTs.systemMessage.includes('STALE_TS_TURN_MUST_SKIP'), false, 'Timestamp < lastTsMs - 1000 must be filtered out')
    assert.ok(builtTs.systemMessage.includes('FRESH_ISO_TS_KEEP'), 'Fresh ISO timestamp >= lastTsMs must be kept')
    assert.ok(builtTs.systemMessage.includes('MISSING_CAND_TS_INERT_KEEP'), 'Missing candidate ts must be safely inert (kept)')

    // Missing lastHandoffTurn.ts must also be safely inert (keep all post-stage turns without throwing)
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_sh02_d_no_last_ts',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: stagedOff,
      stagedTranscriptPath: trPath,
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..10', origin: 'main', text: '[Compact turns:1..10 origin:main] ok' }],
      recentTurns: [{ turn: 11, user: 'NO_TS_ANCHOR_11', assistant: 'NO_TS_REPLY_11' }],
    })
    const builtNoLastTs = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 8,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: 'ho_sh02_d_epoch',
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    assert.ok(builtNoLastTs.systemMessage.includes('STALE_TS_TURN_MUST_SKIP'), 'When lastHandoffTurn.ts is missing, ts guard must be safely inert')
    assert.ok(builtNoLastTs.systemMessage.includes('FRESH_ISO_TS_KEEP'))
  }
})

test('38. T-SHIELD-03: cross-file mismatch strict fail-closed (<2MB anchor hit & offsetOutOfRange), win32 case path norm & full turnCoord=dsh isolation via public API', async () => {
  const dir = path.join(tmpRoot, 't-shield-03')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })

  // --- (a1) <2MB un-truncated compact transcript.jsonl with matching anchor + sibling transcript_full.jsonl => strict fail-closed ---
  {
    const aDir = path.join(dir, 'part-a1')
    const storeHome = path.join(aDir, 'dsh')
    const convId = 'conv-sh03-a1'
    const dshSid = 'session-sh03-a1'
    const brainDir = path.join(aDir, 'brain', convId)
    const logsDir = path.join(brainDir, '.system_generated', 'logs')
    const compactTr = path.join(logsDir, 'transcript.jsonl')
    const fullTr = path.join(logsDir, 'transcript_full.jsonl')
    fs.mkdirSync(logsDir, { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)

    const anchorLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-02T11:00:00Z', content: '<USER_REQUEST>\nANCHOR_MATCH_USER_1\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'ANCHOR_MATCH_REPLY_1' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', created_at: '2026-12-02T11:01:00Z', content: '<USER_REQUEST>\nSHOULD_NOT_APPEND_CROSS_FILE\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: 'SHOULD_NOT_APPEND_REPLY' }),
    ].join('\n') + '\n'
    const cpOff = Buffer.byteLength(anchorLines, 'utf8')
    const cpLine = JSON.stringify({ step_index: 50, type: 'CHECKPOINT', status: 'DONE' }) + '\n'
    const compactRaw = anchorLines + cpLine
    const compactBytes = Buffer.byteLength(compactRaw, 'utf8')
    fs.writeFileSync(compactTr, compactRaw, 'utf8')
    // Test sibling transcript_full.jsonl with smaller, equal, and larger sizes (without cp50 so sourceTrPath falls back to compactTr)
    const siblingBase = JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'full' }) + '\n'
    const siblingBaseBytes = Buffer.byteLength(siblingBase, 'utf8')
    const equalPadLen = Math.max(0, compactBytes - siblingBaseBytes)
    const siblingVariants = [
      { label: 'smaller', stagedOff: 10, content: siblingBase },
      { label: 'equal', stagedOff: 0, content: JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'full' + 'x'.repeat(equalPadLen) }) + '\n' },
      { label: 'larger', stagedOff: 999_999, content: siblingBase + 'x'.repeat(compactBytes + 512) + '\n' },
    ]
    assert.equal(Buffer.byteLength(siblingVariants[1].content, 'utf8'), compactBytes, 'equal-size sibling fixture must match compact transcript byte size')

    for (const { label, stagedOff, content: sibContent } of siblingVariants) {
      fs.writeFileSync(fullTr, sibContent, 'utf8')
      const hid = `ho_sh03_a1_${label}_off_${stagedOff}`
      writeStagedHandoff(storeHome, convId, {
        version: 1,
        handoffId: hid,
        conversationId: convId,
        dshSessionId: dshSid,
        turnCoord: 'dsh',
        ...(stagedOff > 0 ? { stagedAtTranscriptOffset: stagedOff } : {}),
        createdAt: Date.now(),
        summaryBlocks: [{ level: 'L0', turns: '1..10', origin: 'main', text: '[Compact turns:1..10 origin:main] ok' }],
        recentTurns: [{ turn: 11, ts: '2026-12-02T11:00:00Z', user: 'ANCHOR_MATCH_USER_1', assistant: 'ANCHOR_MATCH_REPLY_1' }],
      })
      const built = await builderMod.buildPreInvocationInjection({
        conversationId: convId,
        transcriptPath: compactTr,
        artifactDirectoryPath: brainDir,
        workspacePaths: [ws],
        cwd: ws,
        checkpointIdx: 50,
        checkpointLineStartOffset: cpOff,
        lastConsumedHandoffId: null,
        env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
      })
      assert.equal(
        built.systemMessage.includes('SHOULD_NOT_APPEND_CROSS_FILE'),
        false,
        `sibling=${label} stagedOff=${stagedOff}: cross-file mismatch must strictly fail-closed even when <2MB & anchor matches`,
      )
    }

    // Also verify stagedOff > endOffset on same file returns offsetOutOfRange=true & zero fallback to anchor scan
    const outRangeCtx = builderMod.extractTranscriptTailContext(compactTr, cpOff, {
      minStartOffset: cpOff + 500,
      suppressLeadingContinuedTurn: true,
    })
    assert.equal(outRangeCtx.offsetOutOfRange, true)
    assert.deepEqual(outRangeCtx.allTurns, [])

    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_sh03_a1_same_oob',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: cpOff + 500,
      stagedTranscriptPath: compactTr,
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..10', origin: 'main', text: '[Compact turns:1..10 origin:main] ok' }],
      recentTurns: [{ turn: 11, ts: '2026-12-02T11:00:00Z', user: 'ANCHOR_MATCH_USER_1', assistant: 'ANCHOR_MATCH_REPLY_1' }],
    })
    const builtOob = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: compactTr,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 50,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    assert.equal(builtOob.systemMessage.includes('SHOULD_NOT_APPEND_CROSS_FILE'), false, 'stagedOff > endOffset must fail-closed with 0 anchor fallback')
  }

  // --- (a2) Win32 case-insensitive path normalization on stagedTranscriptPath ---
  {
    const a2Dir = path.join(dir, 'part-a2')
    const storeHome = path.join(a2Dir, 'dsh')
    const convId = 'conv-sh03-a2'
    const dshSid = 'session-sh03-a2'
    const brainDir = path.join(a2Dir, 'brain', convId)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)

    const pre = JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'pre' }) + '\n'
    const stagedOff = Buffer.byteLength(pre, 'utf8')
    const post = [
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2026-12-02T12:05:00Z', content: '<USER_REQUEST>\nWIN32_CASE_DELTA_OK\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'WIN32_CASE_REPLY_OK' }),
    ].join('\n') + '\n'
    const cpOff = stagedOff + Buffer.byteLength(post, 'utf8')
    fs.writeFileSync(trPath, pre + post + JSON.stringify({ step_index: 4, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

    const casedStagedPath = process.platform === 'win32' ? trPath.toUpperCase() : trPath
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_sh03_a2_case',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: stagedOff,
      stagedTranscriptPath: casedStagedPath,
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..5', origin: 'main', text: '[Compact turns:1..5 origin:main] ok' }],
      recentTurns: [{ turn: 6, ts: '2026-12-02T12:00:00Z', user: 'BASE_T6', assistant: 'BASE_R6' }],
    })
    const builtCase = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 4,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    assert.ok(builtCase.systemMessage.includes('WIN32_CASE_DELTA_OK'), 'Case-differing path on win32 must still match as sameTranscriptFile')
  }

  // --- (b) Young DSH session (<2MB, turnCoord='dsh', empty archive, non-empty tail, origin:pending overlapping AGY turns) ---
  // Strictly asserted via public API observable output (## 1 / ## 3 zero AGY turns, tok:~Xk unpolluted), ZERO internal exports!
  {
    const bDir = path.join(dir, 'part-b')
    const storeHome = path.join(bDir, 'dsh')
    const convId = 'conv-sh03-b'
    const dshSid = 'session-sh03-b'
    const brainDir = path.join(bDir, 'brain', convId)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(path.dirname(trPath), { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)

    // 5 heavy AGY local turns (~15KB each -> ~6,000 tokens each!) overlapping turns 1..5 in <2MB un-truncated transcript
    const agyHeavy = '本地轮号污染探针长文本_'.repeat(500)
    const trLines = []
    let sIdx = 1
    for (let t = 1; t <= 5; t++) {
      trLines.push(
        JSON.stringify({ step_index: sIdx++, type: 'USER_INPUT', created_at: `2026-12-02T13:0${t}:00Z`, content: `<USER_REQUEST>\nAGY_LOCAL_LEAK_U_${t} ${agyHeavy}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: sIdx++, type: 'PLANNER_RESPONSE', content: `AGY_LOCAL_LEAK_A_${t} ${agyHeavy}` }),
      )
    }
    const bodyText = trLines.join('\n') + '\n'
    const cpOff = Buffer.byteLength(bodyText, 'utf8')
    assert.ok(cpOff < 2_000_000, 'Young session transcript must be < 2MB (un-truncated window)')
    fs.writeFileSync(trPath, bodyText + JSON.stringify({ step_index: sIdx++, type: 'CHECKPOINT', status: 'DONE' }) + '\n', 'utf8')

    // DSH handoff: archive is empty, origin:pending covers 1..2 (overlapping AGY #1..#2), gap 3..5 (overlapping AGY #3..#5), recentTurns #6..#7
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_sh03_b_young_dsh',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      stagedAtTranscriptOffset: cpOff,
      stagedTranscriptPath: trPath,
      createdAt: Date.now(),
      summaryBlocks: [
        {
          level: 'L0',
          turns: '1..2',
          topics: ['dsh-young'],
          origin: 'pending',
          recallTag: '[recall: @span:S1-4 turns:1..2]',
          text: '[Compact turns:1..2 topics:dsh-young origin:pending] [待主模型回填 turns:1..2] [recall: @span:S1-4 turns:1..2]',
        },
      ],
      recallTags: ['[recall: @span:S1-4 turns:1..2]'],
      recentTurns: [
        { turn: 6, ts: '2026-12-02T13:10:00Z', user: 'DSH_REAL_U6', assistant: 'DSH_REAL_A6' },
        { turn: 7, ts: '2026-12-02T13:11:00Z', user: 'DSH_REAL_U7', assistant: 'DSH_REAL_A7' },
      ],
    })

    const built = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: sIdx - 1,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })

    // Observable assertions strictly on public output:
    assert.equal(built.systemMessage.includes('AGY_LOCAL_LEAK_'), false, '## 1 and ## 3 must contain ZERO AGY local turn content')
    assert.equal(built.systemMessage.includes('本地轮号污染探针长文本'), false)
    const sec3Turns = built.systemMessage.match(/### Turn #\d+/g) || []
    assert.deepEqual(sec3Turns, ['### Turn #6', '### Turn #7'], `## 3 must contain ONLY DSH turns #6..#7 (0 AGY backfill/extra leak), got ${sec3Turns.join(', ')}`)
    // Verify tok:~Xk tags in ## 1 are NOT inflated by the ~50k-token AGY local turns (gates L7418 + L8008)
    const sec1Slice = (built.systemMessage.split('## 1. ')[1] || '').split('\n\n## ')[0] || ''
    const tokMatches = [...sec1Slice.matchAll(/\btok:~?(\d+(?:\.\d+)?)(k)?\b/gi)]
    for (const m of tokMatches) {
      const val = Number(m[1]) * (m[2] ? 1000 : 1)
      assert.ok(val < 1_000, `## 1 tok tag (${m[0]} -> ${val}) must NOT be polluted by heavy AGY local turns!`)
    }
  }
})

test('39. T-SHIELD-04: ## 4 L2 placed before ## 3 & <=40KB single-step fast path invariant', async () => {
  const dir = path.join(tmpRoot, 't-shield-04')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-shield-04'
  const dshSid = 'session-t-shield-04'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOff = writeMinimalCheckpointTranscript(trPath, 21)

  const recent8 = Array.from({ length: 8 }, (_, i) => ({
    turn: 101 + i,
    ts: `2026-12-02T14:0${i}:00Z`,
    user: `常规第 ${101 + i} 轮问题`,
    assistant: `常规第 ${101 + i} 轮答复内容 OK_${101 + i}`,
  }))
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_shield_04_single',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..100', origin: 'main', text: '[Compact turns:1..100 origin:main] 前 100 轮总结' }],
    recentTurns: recent8,
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 21,
    checkpointLineStartOffset: cpOff,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(Array.isArray(built.systemMessages) && built.systemMessages.length === 1, 'Small shield <=40KB must stay single-step')
  assert.equal(built.systemMessages[0], built.systemMessage, 'Single-step systemMessages[0] must equal systemMessage')
  assert.equal(built.sec3StepOffset, null, 'Single-step sec3StepOffset must be null')
  assert.ok(Buffer.byteLength(built.systemMessages[0], 'utf8') <= builderMod.AGY_SINGLE_STEP_TARGET_UTF8_BYTES)
  const idx4 = built.systemMessage.indexOf('\n## 4. ')
  const idx3 = built.systemMessage.indexOf('\n## 3. ')
  assert.ok(idx4 >= 0 && idx3 > idx4, `## 4 L2 must precede ## 3 (idx4=${idx4}, idx3=${idx3})`)

  const shieldMeta = JSON.parse(fs.readFileSync(path.join(storeHome, 'antigravity-sessions', 'handoffs', `shield-meta-${convId}.json`), 'utf8'))
  assert.equal(shieldMeta.shieldStepCount, 1)
  assert.equal(shieldMeta.maxStepUtf8Bytes, Buffer.byteLength(built.systemMessage, 'utf8'))
})

test('40. T-SHIELD-05: 3-path renderedBlocks equality, lossless Wire/Decode + SHA-256, oversized block independent sealing, multi-step skeleton filter, empty blocks & ZWJ/CRLF boundaries', async () => {
  const sep = '\n\n---\n\n'
  const makeHdr = (n) => `## 3. 最近 ${n} 轮一字不差原生对话滑窗（已剥离工具噪音）`
  const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')

  // --- (a) buildUnifiedElasticSection3: empty + all 3 non-empty paths satisfy exact renderedBlocks invariant ---
  {
    const emptyRes = builderMod.buildUnifiedElasticSection3([])
    assert.deepEqual(emptyRes.renderedBlocks, [])

    // Path 1: direct pass
    const smallTurns = Array.from({ length: 4 }, (_, i) => ({
      turn: i + 1,
      ts: `2026-12-02T10:0${i}:00Z`,
      user: `U_${i + 1}`,
      assistant: `A_${i + 1}`,
    }))
    const p1 = builderMod.buildUnifiedElasticSection3(smallTurns, { maxBytes: 50_000 })
    assert.equal(p1.text, `${makeHdr(p1.turns.length)}\n${p1.renderedBlocks.join(sep)}`)
    assert.equal(p1.sealedOverflowMaxTurn, 0)

    // Path 2: prefix drop (keep >= minRecentKeep)
    const medTurns = Array.from({ length: 12 }, (_, i) => ({
      turn: i + 1,
      ts: `2026-12-02T10:${String(i).padStart(2, '0')}:00Z`,
      user: `MED_U_${i + 1} ${'测试填充'.repeat(80)}`,
      assistant: `MED_A_${i + 1} ${'测试填充'.repeat(80)}`,
    }))
    const p2 = builderMod.buildUnifiedElasticSection3(medTurns, { maxBytes: 12_000, minRecentKeep: 4 })
    assert.ok(p2.turns.length >= 4 && p2.turns.length < 12 && p2.sealedOverflowMaxTurn > 0, 'Must hit Path 2 prefix drop')
    assert.equal(p2.text, `${makeHdr(p2.turns.length)}\n${p2.renderedBlocks.join(sep)}`)

    // Path 3: extreme proportional trim fallback (even newest minKeep turns exceed maxBytes)
    const hugeTurns = Array.from({ length: 4 }, (_, i) => ({
      turn: i + 1,
      ts: `2026-12-02T11:0${i}:00Z`,
      user: `HUGE_U_${i + 1} ${'超长正文段落内容'.repeat(200)}`,
      assistant: `HUGE_A_${i + 1} ${'超长回复段落内容'.repeat(200)}`,
    }))
    const p3 = builderMod.buildUnifiedElasticSection3(hugeTurns, { maxBytes: 2_500, minRecentKeep: 4 })
    assert.equal(p3.turns.length, 4, 'Must hit Path 3 proportional trim keeping minRecentKeep=4')
    assert.equal(p3.text, `${makeHdr(p3.turns.length)}\n${p3.renderedBlocks.join(sep)}`)
  }

  // --- (b) 8 turns ~140KB Chinese ## 3 + full ## 4 L2: >=4 steps, Step 0 <=21.5KB, lossless decode + SHA-256 ---
  {
    const dir = path.join(tmpRoot, 't-shield-05-b')
    const storeHome = path.join(dir, 'dsh')
    const ws = path.join(dir, 'ws')
    const convId = 'conv-t-shield-05b'
    const dshSid = 'session-t-shield-05b'
    const brainDir = path.join(dir, 'brain', convId)
    const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
    fs.mkdirSync(ws, { recursive: true })
    seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
    writeConvBinding(storeHome, convId, dshSid, ws)
    const cpOff = writeMinimalCheckpointTranscript(trPath, 88)

    const unit = '多步无损分帧中文压测正文内容校验块_'
    const recent8 = Array.from({ length: 8 }, (_, i) => ({
      turn: 701 + i,
      ts: `2026-12-02T16:0${i}:00Z`,
      user: `U_${701 + i} ${unit.repeat(160)}`,
      assistant: `A_${701 + i} ${unit.repeat(160)} TAIL_MARKER_${701 + i}`,
    }))
    const expectedSec3 = builderMod.buildUnifiedElasticSection3(recent8)
    assert.ok(expectedSec3.bytes >= 120_000 && expectedSec3.bytes <= 153_600, `Fixture ## 3 bytes=${expectedSec3.bytes} should be ~140KB`)

    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_shield_05b',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      createdAt: Date.now(),
      summaryBlocks: [{ level: 'L0', turns: '1..700', origin: 'main', text: '[Compact turns:1..700 origin:main] 阶段归档' }],
      recentTurns: recent8,
    })

    const built = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 88,
      checkpointLineStartOffset: cpOff,
      lastConsumedHandoffId: null,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })

    assert.ok(built.systemMessages.length >= 4, `140KB ## 3 must produce >=4 steps, got ${built.systemMessages.length}`)
    assert.equal(built.sec3StepOffset, 1, 'Normal single-step skeleton must yield sec3StepOffset === 1')
    assert.ok(built.systemMessages[0].includes('## 1.') && built.systemMessages[0].includes('## 4. '), 'Step 0 must hold ## 1 and ## 4 L2')
    assert.ok(Buffer.byteLength(built.systemMessages[0], 'utf8') <= 40_000, 'Step 0 static skeleton must stay <= 40,000B')
    assert.ok(built.staticShieldBytes <= 185_000, 'Wide static skeleton must stay <= 185,000B')
    for (let i = 0; i < built.systemMessages.length; i++) {
      assert.ok(Buffer.byteLength(built.systemMessages[i], 'utf8') <= 40_000, `Step ${i} must be <= 40,000B`)
    }
    const expectedJoined = expectedSec3.renderedBlocks.join(sep)
    const decodedAll = builderMod.decodeSection3MultiSteps(built.systemMessages)
    const decodedSec3Only = builderMod.decodeSection3MultiSteps(built.systemMessages.slice(built.sec3StepOffset))
    assert.equal(decodedAll, expectedJoined, 'decodeSection3MultiSteps(allSteps) must match renderedBlocks.join(sep) byte-for-byte')
    assert.equal(decodedSec3Only, expectedJoined, 'decodeSection3MultiSteps(sec3Steps) must match renderedBlocks.join(sep) byte-for-byte')
    assert.equal(sha256(decodedAll), sha256(expectedJoined), 'SHA-256 must match 100%')
  }

  // --- (c) Oversized block independent sealing (Reviewer-C Round 3 P0) + multi-step skeleton filter + empty block [A, '', B] ---
  {
    const targetBytes = 500
    const blockA = 'A'.repeat(420) // > bodyLimitB (~388), tail ~32B so A_tail + SEP + B (52B) << bodyLimitB
    const blockB = 'SHORT_BLOCK_B'
    const blockC = 'SHORT_BLOCK_C'
    const oversizedSkeleton = Array.from({ length: 45 }, (_, i) => `SKELETON_LINE_${String(i).padStart(2, '0')}_PAYLOAD`).join('\n')
    assert.ok(Buffer.byteLength(oversizedSkeleton, 'utf8') > targetBytes, 'Oversized skeleton must split into >=2 steps')

    const syntheticSec3 = {
      text: `${makeHdr(3)}\n${[blockA, blockB, blockC].join(sep)}`,
      turns: [{ turn: 1 }, { turn: 2 }, { turn: 3 }],
      renderedBlocks: [blockA, blockB, blockC],
    }
    const steps = builderMod.buildSafeInjectSteps(
      `${oversizedSkeleton}\n\n${syntheticSec3.text}`,
      oversizedSkeleton,
      syntheticSec3,
      { targetBytes },
    )
    assert.ok(steps.length >= 5, `Expected >=2 skeleton steps + >=3 sec3 steps, got ${steps.length}`)
    for (let i = 0; i < steps.length; i++) {
      assert.ok(Buffer.byteLength(steps[i], 'utf8') <= targetBytes, `Step ${i} must be <= ${targetBytes}B`)
    }
    const contStep = steps.find((s) => s.split('\n', 1)[0].includes('·续上轮'))
    assert.ok(contStep, 'Oversized block A must emit a continuation step')
    assert.equal(contStep.includes('SHORT_BLOCK_B'), false, 'Continuation step of A MUST NOT absorb subsequent block B!')
    const stepWithB = steps.find((s) => s.includes('SHORT_BLOCK_B'))
    assert.ok(stepWithB && !stepWithB.split('\n', 1)[0].includes('·续上轮'), 'Block B must start a fresh non-continuation frame')
    assert.equal(
      builderMod.decodeSection3MultiSteps(steps),
      [blockA, blockB, blockC].join(sep),
      'Independent sealing + multi-step skeleton filter must decode losslessly to [A, B, C].join(sep)',
    )

    // Empty string blocks [A, '', B] and ['', A, ''] must preserve SEP byte-for-byte via hasCur/hasAcc
    for (const emptyBlocks of [[blockA, '', blockB], ['', blockA, '']]) {
      const sec3Empty = {
        text: `${makeHdr(emptyBlocks.length)}\n${emptyBlocks.join(sep)}`,
        turns: emptyBlocks.map((_, idx) => ({ turn: idx + 1 })),
        renderedBlocks: emptyBlocks,
      }
      const emptySteps = builderMod.buildSafeInjectSteps(
        `SKEL\n\n${sec3Empty.text}`,
        'SKEL',
        sec3Empty,
        { targetBytes },
      )
      assert.ok(emptySteps.every((s) => Buffer.byteLength(s, 'utf8') <= targetBytes))
      assert.equal(
        builderMod.decodeSection3MultiSteps(emptySteps),
        emptyBlocks.join(sep),
        `Empty block pattern [${emptyBlocks.map((x) => x.length).join(',')}] must round-trip losslessly`,
      )
    }

    // Impossible targetBytes smaller than heading fails closed (returns [], every step <= targetBytes)
    const impossibleSteps = builderMod.buildSafeInjectSteps('SKEL\n\n' + syntheticSec3.text, 'SKEL', syntheticSec3, { targetBytes: 80 })
    assert.deepEqual(impossibleSteps, [], 'Unachievable targetBytes < heading bytes must fail closed with []')
  }

  // --- (d) 24,000 Chinese chars (~72KB UTF-8) + newline-free giant JSON + ZWJ emoji + Windows CRLF ---
  {
    const hasLoneSurrogate = (str) => {
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true
          i += 1
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true
        }
      }
      return false
    }

    const emojiCluster = '🛠️👨‍👩‍👧‍👦🏳️‍🌈👩🏽‍💻'
    const giantNoNlJson = JSON.stringify({ payload: emojiCluster.repeat(120), cn: '无换行超长JSON校验'.repeat(200) })
    const cn24k = '汉'.repeat(24_000) // 72,000 UTF-8 bytes
    const crlfStress = Array.from({ length: 120 }, (_, i) => `LINE_${i}_${emojiCluster}_中文内容`).join('\r\n') + '\r\n'
    const rawCombined = `${cn24k}\r\n${giantNoNlJson}\r\n${crlfStress}`

    for (const lim of [127, 40_000]) {
      const chunks = builderMod.splitOversizedTextByUtf8Bytes(rawCombined, lim)
      assert.equal(chunks.join(''), rawCombined, `lim=${lim}: chunks.join('') must equal rawCombined byte-for-byte`)
      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i]
        assert.ok(Buffer.byteLength(ch, 'utf8') <= lim, `lim=${lim} chunk[${i}] must be <= ${lim}B`)
        assert.equal(ch.includes('\ufffd'), false, `lim=${lim} chunk[${i}] zero U+FFFD`)
        assert.equal(hasLoneSurrogate(ch), false, `lim=${lim} chunk[${i}] zero lone UTF-16 surrogates`)
        if (ch.length > 0) {
          assert.notEqual(ch.charCodeAt(ch.length - 1), 0x200d, `lim=${lim} chunk[${i}] zero trailing ZWJ`)
          assert.notEqual(ch.charCodeAt(0), 0x200d, `lim=${lim} chunk[${i}] zero leading ZWJ`)
          assert.notEqual(ch.charCodeAt(0), 0xfe0f, `lim=${lim} chunk[${i}] zero leading U+FE0F`)
          if (i + 1 < chunks.length && chunks[i + 1].length > 0) {
            assert.equal(
              ch.endsWith('\r') && chunks[i + 1].startsWith('\n'),
              false,
              `lim=${lim} chunk[${i}] must NEVER split \\r\\n pair`,
            )
          }
        }
      }
    }

    const sec3Stress = {
      text: `${makeHdr(1)}\n${rawCombined}`,
      turns: [{ turn: 1 }],
      renderedBlocks: [rawCombined],
    }
    const wireSteps = builderMod.buildSafeInjectSteps(`SKEL\n\n${sec3Stress.text}`, 'SKEL', sec3Stress)
    assert.ok(wireSteps.length >= 3, '72KB+ single block must split across multiple <=40KB frames')
    assert.ok(wireSteps.every((s) => Buffer.byteLength(s, 'utf8') <= 40_000))
    assert.equal(builderMod.decodeSection3MultiSteps(wireSteps), rawCombined, 'Full Wire/Decode on 72KB+ ZWJ/CRLF/JSON must be 100% lossless')
  }
})

test('41. T-SHIELD-06: hook-pre-invocation child-process multi-step E2E, zero metadata, fail-closed, pendingVerify disk clear & >32KB SYSTEM_MESSAGE safety', async () => {
  const dir = path.join(tmpRoot, 't-shield-06')
  const storeHome = path.join(dir, 'dsh')
  const pluginData = path.join(dir, 'pdata')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-shield-06'
  const dshSid = 'session-t-shield-06'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
  writeConvBinding(storeHome, convId, dshSid, ws)
  writeMinimalCheckpointTranscript(trPath, 99)

  const unit = '端到端多步护盾子进程验证长段正文_'
  const recent8 = Array.from({ length: 8 }, (_, i) => ({
    turn: 801 + i,
    ts: `2026-12-02T17:0${i}:00Z`,
    user: `T${i + 1}_U ${unit.repeat(170)}`,
    assistant: `T${i + 1}_A ${unit.repeat(170)} ${i === 7 ? 'T8_TAIL_ANCHOR_SHIELD06' : ''}`,
  }))
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_shield_06_e2e',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..800', origin: 'main', text: '[Compact turns:1..800 origin:main] 800 轮归档完成' }],
    recentTurns: recent8,
  })

  // 1) Child-process PreInvocation trigger emits >=4 steps, zero metadata, each <= 40,000B, Step 0 has L2, decode restores T8 tail anchor
  const run1 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    lastUserInput: '继续验收多步护盾',
    workspacePaths: [ws],
  }, { storeHome, pluginData })

  const injectSteps = run1.json?.injectSteps
  assert.ok(Array.isArray(injectSteps) && injectSteps.length >= 4, `Expected >=4 injectSteps, got ${injectSteps?.length}`)
  const stepMsgs = injectSteps.map((st, idx) => {
    assert.deepEqual(Object.keys(st.systemMessage), ['systemMessage'], `Step ${idx} must strictly have zero metadata fields`)
    const msg = st.systemMessage.systemMessage
    assert.ok(Buffer.byteLength(msg, 'utf8') <= 40_000, `Step ${idx} must be <= 40,000B`)
    return msg
  })
  assert.ok(stepMsgs[0].includes('[AGY_COMPACT_HANDOFF_V1') && stepMsgs[0].includes('## 4. '), 'Step 0 must carry header and ## 4 L2')
  const decodedSec3 = builderMod.decodeSection3MultiSteps(stepMsgs)
  assert.ok(decodedSec3.includes('T8_TAIL_ANCHOR_SHIELD06'), 'decodeSection3MultiSteps must recover final turn tail anchor T8_TAIL_ANCHOR_SHIELD06')

  const wmPath = path.join(pluginData, 'watermarks', `${convId}.json`)
  const wmAfter1 = JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  assert.ok(wmAfter1.pendingVerify && wmAfter1.pendingVerify.checkpointIdx === 99, 'pendingVerify must be armed after 1st injection')

  // 2) Append Step 0 (handoff marker) + >32KB Step 1 containing literal "TOOL_RESPONSE" into transcript, then trigger hook again
  const bigSysStep1 = `${stepMsgs[1]}\nLITERAL_TOOL_MARKER: "TOOL_RESPONSE" ${'填充'.repeat(4000)}`
  assert.ok(Buffer.byteLength(bigSysStep1, 'utf8') > 35_000, 'Step 1 SYSTEM_MESSAGE fixture must exceed 32KB')
  fs.appendFileSync(
    trPath,
    [
      JSON.stringify({ step_index: 100, type: 'SYSTEM_MESSAGE', content: stepMsgs[0] }),
      JSON.stringify({ step_index: 101, type: 'SYSTEM_MESSAGE', content: bigSysStep1 }),
    ].join('\n') + '\n',
    'utf8',
  )

  const run2 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    lastUserInput: '二次触发核销 pendingVerify',
    workspacePaths: [ws],
  }, { storeHome, pluginData })
  assert.deepEqual(run2.json, {}, 'Second hook invocation after landing must emit empty {}')
  const wmAfter2 = JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  assert.equal(wmAfter2.pendingVerify, null, 'wm.pendingVerify MUST be cleared on disk once Step 0 lands in transcript')

  // 3) Verify >32KB SYSTEM_MESSAGE with literal "TOOL_RESPONSE" does NOT trigger large-tool-response heuristic in extractTranscriptTailContext
  const toolProbeTr = path.join(dir, 'large-sysmsg-probe.jsonl')
  fs.writeFileSync(
    toolProbeTr,
    [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-02T17:10:00Z', content: '<USER_REQUEST>\n执行工具\n</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ id: 'call_unpaired_sh06', name: 'run_command', args: { CommandLine: 'node --test' } }],
        content: '正在运行测试',
      }),
      // >32KB SYSTEM_MESSAGE mentioning "TOOL_RESPONSE" literally — must NOT pair with `call_unpaired_sh06`!
      JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', content: bigSysStep1 }),
    ].join('\n') + '\n',
    'utf8',
  )
  const tailProbe = builderMod.extractTranscriptTailContext(toolProbeTr)
  assert.equal(tailProbe.allTurns.length, 1)
  assert.equal(tailProbe.allTurns[0].toolRecords?.length, 1)
  assert.equal(
    tailProbe.allTurns[0].toolRecords[0].hasResult,
    false,
    '>32KB SYSTEM_MESSAGE containing literal "TOOL_RESPONSE" must NOT be misclassified as TOOL_RESPONSE!',
  )

  // 4) Entry fail-closed contract: mode:'invalid' & child-process mode:'empty' (no systemMessages) both fail closed and clear pendingVerify
  const invalidBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: '../bad',
    transcriptPath: trPath,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(invalidBuilt.mode, 'invalid')
  assert.equal(Array.isArray(invalidBuilt.systemMessages), false, 'mode:invalid early return must omit systemMessages for fail-closed hook guard')

  const emptyDir = path.join(dir, 'empty-fail-closed')
  const emptyStore = path.join(emptyDir, 'dsh')
  const emptyPdata = path.join(emptyDir, 'pdata')
  const emptyConvId = 'conv-t-shield-06-empty'
  const emptyBrain = path.join(emptyDir, 'brain', emptyConvId)
  const emptyTr = path.join(emptyBrain, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeMinimalCheckpointTranscript(emptyTr, 5)
  const runEmpty = runPreInvocation({
    conversationId: emptyConvId,
    transcriptPath: emptyTr,
    artifactDirectoryPath: emptyBrain,
    lastUserInput: '空会话触发 fail-closed',
    workspacePaths: [],
  }, { storeHome: emptyStore, pluginData: emptyPdata })
  assert.deepEqual(runEmpty.json, {}, 'Empty/missing systemMessages must fail closed with {}')
  const emptyWm = JSON.parse(fs.readFileSync(path.join(emptyPdata, 'watermarks', `${emptyConvId}.json`), 'utf8'))
  assert.equal(emptyWm.pendingVerify, null, 'Fail-closed hook path must persist pendingVerify: null')
})

// ============================================================================
// SPEC-STAGE38.2 (v1.3) End-to-End Regression Suite: T38.2-03 (a..g)
// ============================================================================

test('42. T38.2-03: End-to-end Steer ghost draft overwrite, REAL emergency-cut + stageAgyConversationHandoff chain (b1..b4), callStartMs in-flight race, partial protected prefixes & L1/shield-meta symmetry', async () => {
  const dir = path.join(tmpRoot, 't382-03')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))

  const dshCompactRoot = (typeof builderMod.resolveCompactPkgRoot === 'function' ? builderMod.resolveCompactPkgRoot() : '')
    || path.resolve(PLUGIN_ROOT, '..', 'dsh-context-compact')
  const compactEngine = await import(pathToFileURL(path.join(dshCompactRoot, 'lib', 'index.js')).href)
  const passthroughMod = await loadOptionalPassthrough()
  if (!passthroughMod) return

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Lightweight v4-compatible in-memory DSH session helper with working replace surfaceOp + tokenMeter
  const makeSession = (dshSid, convId, opts = {}) => {
    const events = []
    const surfaceNodes = []
    const session = {
      id: dshSid,
      header: { id: dshSid, cwd: ws, provider: 'antigravity' },
      meta: { id: dshSid, cwd: ws, provider: 'antigravity', antigravityConversationId: convId },
      get seq() { return events.length },
      surface: { nodes: surfaceNodes, replaceGeneration: 0 },
      snapshotEvents: () => events,
      eventAt: (seq) => events[seq],
      requestContext: () => ({ provider: 'antigravity', model: 'gemini-4-neon', contextWindow: 1_000_000 }),
      append(type, data, appendOpts = {}) {
        const seq = events.length
        const ev = {
          seq,
          type,
          time: data?.time || Date.now(),
          ...(type === 'session/created' ? { header: data?.header } : {}),
          data,
          ...(appendOpts.surfaceOp ? { surfaceOp: appendOpts.surfaceOp } : {}),
          ...(appendOpts.sourceEventSeqs ? { sourceEventSeqs: appendOpts.sourceEventSeqs } : {}),
        }
        events.push(ev)
        if (appendOpts.surfaceOp === 'append') {
          surfaceNodes.push(seq)
        } else if (appendOpts.surfaceOp && typeof appendOpts.surfaceOp === 'object' && appendOpts.surfaceOp.op === 'replace') {
          const startSeq = appendOpts.surfaceOp.startSeq ?? appendOpts.surfaceOp.start
          const endSeq = appendOpts.surfaceOp.endSeq ?? appendOpts.surfaceOp.end
          const startIdx = surfaceNodes.indexOf(startSeq)
          const endIdx = surfaceNodes.indexOf(endSeq)
          if (startIdx >= 0 && endIdx >= startIdx) {
            surfaceNodes.splice(startIdx, endIdx - startIdx + 1, seq)
          } else {
            surfaceNodes.push(seq)
          }
          session.surface.replaceGeneration += 1
        }
        return ev
      },
    }
    session.append('session/created', { time: 1000, header: { id: dshSid, cwd: ws, provider: 'antigravity' } })
    const appendTurn = (t, { text = `阶段 ${t} 正文`, tok = 195_000, time = 10_000 + t * 100, close = true } = {}) => {
      session.append('turn/start', { turn: t, time })
      session.append('user/message', { turn: t, time: time + 5, source: { kind: 'user' }, content: [{ type: 'text', text: `U${t}: ${text} ${'x'.repeat(240)}` }] }, { surfaceOp: 'append' })
      session.append('assistant/chunk', { turn: t, step: 1, chunk: { type: 'usage', usage: { inputTokens: 1000, cacheReadTokens: tok - 1000, contextPromptTokens: tok, steps: 2 } } })
      session.append('assistant/message', { turn: t, step: 1, time: time + 10, message: { role: 'assistant', content: [{ type: 'text', text: `A${t}: ${text} ${'y'.repeat(240)}` }] } }, { surfaceOp: 'append' })
      if (close) session.append('turn/end', { turn: t, time: time + 20 })
    }
    const syncDisk = (activeDshTurn = 0, proj = `proj-${dshSid}`) => {
      writeSessionArtifact(storeHome, proj, dshSid, events, { compress: true })
      fs.writeFileSync(path.join(handoffsDir, `conv-${convId}.json`), JSON.stringify({
        version: 1,
        conversationId: convId,
        dshSessionId: dshSid,
        cwd: ws,
        isChildSession: false,
        activeDshTurn,
        updatedAt: Date.now(),
      }, null, 2), 'utf8')
    }
    const deriveMessages = () => surfaceNodes.map((seq) => {
      const ev = events[seq]
      if (!ev) return null
      if (ev.type === 'user/message') {
        return {
          id: `ev-${seq}`,
          role: 'user',
          source: ev.data?.source,
          content: Array.isArray(ev.data?.content) ? ev.data.content : [{ type: 'text', text: String(ev.data?.content || '') }],
        }
      }
      if (ev.type === 'assistant/message') {
        return {
          id: `ev-${seq}`,
          role: 'assistant',
          content: ev.data?.message?.content || [{ type: 'text', text: '' }],
        }
      }
      return null
    }).filter(Boolean)
    return { session, events, surfaceNodes, appendTurn, syncDisk, deriveMessages }
  }

  const fakeTokenMeter = {
    estimateMessage(msg) {
      return Math.max(10, Math.ceil(JSON.stringify(msg || '').length / 4))
    },
    measure(session) {
      const nodes = (session.surface?.nodes || []).map((seq) => {
        const ev = session.eventAt(seq)
        const str = JSON.stringify(ev?.data || '')
        return { seq, tokens: Math.max(10, Math.ceil(str.length / 4)) }
      })
      const surfaceTokens = nodes.reduce((a, b) => a + b.tokens, 0)
      return { nodes, surfaceTokens, totalTokens: surfaceTokens }
    },
  }

  const mountBeforeRequest = (sessionList, autoDigestMode = 'sealed') => {
    const handlers = []
    const sessionMap = new Map(sessionList.map((s) => [s.id, s]))
    const ctx = {
      sessions: { get: (id) => sessionMap.get(id), flush: async () => {} },
      tokenMeter: fakeTokenMeter,
      tools: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
      logger: () => ({ info() {}, warn() {}, error() {} }),
      on(ev, fn) { if (ev === 'agent/before-request') handlers.push(fn); return () => {} },
      effect() {},
    }
    compactEngine.apply(ctx, {
      takeoverNativeCompaction: false,
      autoEngine: true,
      agyAutoCompact: true,
      handoffsDir,
      autoDigestMode,
      topicIndexing: false,
    })
    return async (session) => {
      for (const fn of handlers) {
        await fn.call({ agent: { session } }, { agent: { session } }, async () => {})
      }
    }
  }

  const client = new CompactMcpTestClient(storeHome, {
    supportsRoots: true,
    roots: [pathToFileURL(ws).href],
  })
  try {
    await client.handshake()

    // --- (a) Chained Steer -> Rule W hold -> next turn MCP auto -> Rule W cut -> T166 advances cleanly ---
    {
      const convId = 'conv-t382-03a'
      const dshSid = 'session-t382-03a'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const fireBeforeReq = mountBeforeRequest([h.session])
      for (let t = 159; t <= 163; t++) h.appendTurn(t, { tok: 170_000 })
      h.appendTurn(164, { tok: 195_000, close: false })
      h.syncDisk(164)

      // Seed prior 1..158 so mid-turn Call #1 natively writes ghost draft 159..164 across all ledger files
      const convLP = path.join(handoffsDir, `main-spans-${convId}.json`)
      const sessLP = path.join(handoffsDir, `main-spans-${dshSid}.json`)
      const priorTsA = Date.now() - 10_000
      const priorSeedA = {
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: priorTsA,
        spans: [{ fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'PRIOR_1_158', origin: 'main', isCoarseChapter: true, updatedAt: priorTsA }],
        coarseChapters: [{ fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'PRIOR_1_158', origin: 'main', isCoarseChapter: true, updatedAt: priorTsA }],
        eraChapters: [],
      }
      fs.writeFileSync(convLP, JSON.stringify(priorSeedA, null, 2), 'utf8')
      fs.writeFileSync(sessLP, JSON.stringify(priorSeedA, null, 2), 'utf8')

      // Mid-turn Call #1 writes ghost draft 159..164
      const res1 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'GHOST_DRAFT_A_159_164' }],
      }, meta)
      assert.equal(res1.isError, false, res1.text)
      assert.match(res1.text, /bound_turns:\s*159\.\.164\s*\(currentTurn=164\)/)
      const baseTsA = JSON.parse(fs.readFileSync(convLP, 'utf8')).spans.find((s) => s.turns === '159..164').updatedAt

      // User Steer arrives in Turn 164 AFTER baseTsA, then Turn 164 closes
      const steerTsA = baseTsA + 250
      h.session.append('agent/inbox/spliced', { target: 'next-step', time: steerTsA, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'pivot direction A' }] }] })
      h.session.append('turn/end', { turn: 164, time: steerTsA + 20 })
      h.syncDisk(164)

      // Rule W holds (ledger-stale-in-turn)
      const checkHold = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
      assert.equal(checkHold.steerStale, true)
      assert.equal(checkHold.steerRewindFrom, 159)
      await fireBeforeReq(h.session)
      assert.equal(h.events.filter((e) => e.type === 'compaction/end').length, 0, 'Rule W must hold on steerStale')

      // Turn 165 opens -> MCP turns:"auto" rewinds to 159..165, completely replaces ghost draft (zero ghost / zero [修订])
      h.appendTurn(165, { tok: 198_000, time: steerTsA + 100, close: false })
      h.syncDisk(165)
      const res2 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'FINAL_CLEAN_A_159_165' }],
      }, meta)
      assert.equal(res2.isError, false, res2.text)
      assert.match(res2.text, /Steer-Rewind: overwrote stale turns:159\.\.164 -> bound turns:159\.\.165/)
      assert.match(res2.text, /bound_turns:\s*159\.\.165\s*\(currentTurn=165\)/)
      const ledgerAfter2 = JSON.parse(fs.readFileSync(convLP, 'utf8'))
      const span159 = ledgerAfter2.spans.find((s) => s.turns === '159..165')
      assert.ok(span159, '159..165 must exist')
      assert.equal(span159.summary.includes('GHOST_DRAFT_A_159_164'), false, 'zero ghost text allowed')
      assert.equal(span159.summary.includes('[修订'), false, 'zero [修订] remnant allowed')

      // Turn 165 closes -> DSH ledgerStale cleared -> Rule W cuts cleanly
      h.session.append('turn/end', { turn: 165, time: steerTsA + 200 })
      const checkClear = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
      assert.equal(checkClear.ledgerStale, false)
      assert.equal(checkClear.unindexedClosedTurns, 0)
      await fireBeforeReq(h.session)
      assert.equal(h.events.filter((e) => e.type === 'compaction/end').length, 1, 'Rule W must cut cleanly once steerStale cleared')

      // Turn 166 -> turns:"auto" advances cleanly to 166 (zero infinite loop!)
      h.appendTurn(166, { tok: 40_000, time: steerTsA + 500, close: false })
      h.syncDisk(166)
      const res3 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'TURN_166_CLEAN' }],
      }, meta)
      assert.equal(res3.isError, false, res3.text)
      assert.match(res3.text, /bound_turns:\s*166\s*\(currentTurn=166\)/)
      assert.equal(res3.text.includes('Steer-Rewind'), false, 'T166 must NOT loop Steer-Rewind')
    }

    // --- (b1) REAL end-to-end: openTurn=164 + Steer -> DSH Rule C strip -> REAL stageAgyConversationHandoff -> MCP auto (same-turn 164 AND next-turn 165) ---
    for (const nextMode of ['same-turn-164', 'next-turn-165']) {
      const convId = `conv-t382-03b1-${nextMode}`
      const dshSid = `session-t382-03b1-${nextMode}`
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const fireBeforeReq = mountBeforeRequest([h.session], 'sealed')
      for (let t = 159; t <= 163; t++) h.appendTurn(t, { tok: 370_000 })
      h.appendTurn(164, { tok: 370_000, close: false })
      h.syncDisk(164)

      const baseTs = Date.now() - 2000
      const seedB1 = {
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [
          { fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'BASE_1_158', origin: 'main', isCoarseChapter: true, updatedAt: baseTs - 5000 },
          { fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_B1_159_164', origin: 'main', isCoarseChapter: true, updatedAt: baseTs },
        ],
        coarseChapters: [
          { fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'BASE_1_158', origin: 'main', isCoarseChapter: true, updatedAt: baseTs - 5000 },
          { fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_B1_159_164', origin: 'main', isCoarseChapter: true, updatedAt: baseTs },
        ],
        eraChapters: [],
      }
      const convLP = path.join(handoffsDir, `main-spans-${convId}.json`)
      const sessLP = path.join(handoffsDir, `main-spans-${dshSid}.json`)
      fs.writeFileSync(convLP, JSON.stringify(seedB1, null, 2), 'utf8')
      fs.writeFileSync(sessLP, JSON.stringify(seedB1, null, 2), 'utf8')

      // Steer inside open Turn 164 -> Rule C emergency cut strips 159..164 on disk & commits 159..163 as origin:pending
      const steerTs = baseTs + 500
      h.session.append('agent/inbox/spliced', { target: 'next-step', time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer b1' }] }] })
      await fireBeforeReq(h.session)
      assert.equal(h.events.filter((e) => e.type === 'compaction/end').length, 1, 'Rule C must commit 159..163')
      assert.equal(JSON.parse(fs.readFileSync(convLP, 'utf8')).spans.some((s) => s.toTurn >= 159), false, 'conv ledger stripped of 159..164')
      assert.equal(JSON.parse(fs.readFileSync(sessLP, 'utf8')).spans.some((s) => s.toTurn >= 159), false, 'session ledger stripped of 159..164')

      // REAL stageAgyConversationHandoff (from staging dsh-antigravity/lib/passthrough.js) MUST keep 159..163 as origin:pending!
      const staged = passthroughMod.stageAgyConversationHandoff({
        conversationId: convId,
        dshSessionId: dshSid,
        sessionObj: h.session,
        messages: h.deriveMessages(),
        stateDir: path.join(storeHome, 'antigravity-sessions'),
        env: { ...process.env, DSH_HOME: storeHome },
      })
      assert.ok(staged && Array.isArray(staged.summaryBlocks))
      const blk159 = staged.summaryBlocks.find((b) => b.turns === '159..163')
      assert.ok(blk159, `159..163 summaryBlock expected in real handoff (${nextMode})`)
      assert.equal(blk159.origin, 'pending', 'real stageAgyConversationHandoff MUST NEVER upgrade stripped ghost back to origin:main!')
      assert.equal(blk159.text.includes('GHOST_B1_159_164'), false)

      if (nextMode === 'next-turn-165') {
        h.session.append('turn/end', { turn: 164, time: steerTs + 50 })
        h.appendTurn(165, { tok: 45_000, time: steerTs + 100, close: false })
        h.syncDisk(165)
      } else {
        h.syncDisk(164)
      }

      const expectedTo = nextMode === 'next-turn-165' ? 165 : 164
      const resAuto = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: `CLEAN_REBUILT_B1_159_${expectedTo}` }],
      }, meta)
      assert.equal(resAuto.isError, false, resAuto.text)
      assert.match(resAuto.text, new RegExp(`bound_turns:\\s*159\\.\\.${expectedTo}\\s*\\(currentTurn=${expectedTo}\\)`))
      assert.match(resAuto.text, /upgraded 1 handoff block\(s\) in-place/)
      const upgradedHandoff = JSON.parse(fs.readFileSync(path.join(handoffsDir, `handoff-${convId}.json`), 'utf8'))
      const upgradedBlk = upgradedHandoff.summaryBlocks.find((b) => b.turns === '159..163')
      assert.equal(upgradedBlk.origin, 'main', 'pending 159..163 block must upgrade in-place to origin:main')
      assert.ok(upgradedBlk.text.includes(`CLEAN_REBUILT_B1_159_${expectedTo}`))
      assert.equal(upgradedBlk.text.includes('GHOST_B1_159_164'), false)
    }

    // --- (b2) Closed frontier 159..164 BEFORE and AFTER real stageAgyConversationHandoff + autoDigestMode:'auto' ---
    for (const variant of ['before-handoff-sealed', 'after-handoff-auto']) {
      const convId = `conv-t382-03b2-${variant}`
      const dshSid = `session-t382-03b2-${variant}`
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const digestMode = variant === 'after-handoff-auto' ? 'auto' : 'sealed'
      const fireBeforeReq = mountBeforeRequest([h.session], digestMode)
      for (let t = 159; t <= 164; t++) h.appendTurn(t, { tok: 370_000 })
      const baseTs = Date.now() - 2000
      const seedB2 = {
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [
          { fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'BASE_B2_1_158', origin: 'main', isCoarseChapter: true, updatedAt: baseTs - 5000 },
          { fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_B2_159_164', origin: 'main', isCoarseChapter: true, updatedAt: baseTs },
        ],
        coarseChapters: [
          { fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'BASE_B2_1_158', origin: 'main', isCoarseChapter: true, updatedAt: baseTs - 5000 },
          { fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_B2_159_164', origin: 'main', isCoarseChapter: true, updatedAt: baseTs },
        ],
        eraChapters: [],
      }
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify(seedB2, null, 2), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${dshSid}.json`), JSON.stringify(seedB2, null, 2), 'utf8')

      const steerTs = baseTs + 400
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer b2' }] }] })
      await fireBeforeReq(h.session)
      assert.equal(h.events.filter((e) => e.type === 'compaction/end').length, 1)

      if (variant === 'after-handoff-auto') {
        const stagedB2 = passthroughMod.stageAgyConversationHandoff({
          conversationId: convId,
          dshSessionId: dshSid,
          sessionObj: h.session,
          messages: h.deriveMessages(),
          stateDir: path.join(storeHome, 'antigravity-sessions'),
          env: { ...process.env, DSH_HOME: storeHome },
        })
        const blk164 = stagedB2.summaryBlocks.find((b) => b.turns === '159..164')
        assert.ok(blk164)
        assert.equal(blk164.origin, 'auto', 'autoDigestMode:auto must stay origin:auto in real handoff, never ghost main')
        assert.equal(blk164.text.includes('GHOST_B2_159_164'), false)
      }

      h.appendTurn(165, { tok: 40_000, time: steerTs + 200, close: false })
      h.syncDisk(165)
      const resB2 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: `CLEAN_B2_${variant}` }],
      }, meta)
      assert.equal(resB2.isError, false, resB2.text)
      assert.match(resB2.text, /bound_turns:\s*159\.\.165\s*\(currentTurn=165\)/)
      if (variant === 'after-handoff-auto') {
        const handoffAfter = JSON.parse(fs.readFileSync(path.join(handoffsDir, `handoff-${convId}.json`), 'utf8'))
        const blkAfter = handoffAfter.summaryBlocks.find((b) => b.turns === '159..164')
        assert.equal(blkAfter.origin, 'main')
        assert.ok(blkAfter.text.includes(`CLEAN_B2_${variant}`))
      }
    }

    // --- (b3) Empty compClosed (compClosed.length === 0) + same-turn Steer + emergency cut (Rule M & literal /compact) ---
    for (const trig of ['rule-m', 'literal-slash']) {
      const convId = `conv-t382-03b3-${trig}`
      const dshSid = `session-t382-03b3-${trig}`
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const fireBeforeReq = mountBeforeRequest([h.session], 'sealed')
      const baseTs = Date.now() - 2000
      if (trig === 'rule-m') {
        h.appendTurn(1, { tok: 120_000, time: baseTs - 200, close: false })
        h.session.append('agent/inbox/spliced', { target: 'next-step', time: baseTs + 300, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer empty compClosed' }] }] })
      } else {
        // Turn 1 open with /compact + explicit Steer targeting open Turn 1 -> compClosed.length === 0
        h.session.append('turn/start', { turn: 1, time: baseTs - 200 })
        h.session.append('user/message', { turn: 1, time: baseTs - 150, source: { kind: 'user' }, content: [{ type: 'text', text: '/compact' }] }, { surfaceOp: 'append' })
        h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 1, time: baseTs + 300, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer before slash' }] }] })
      }
      const convLP = path.join(handoffsDir, `main-spans-${convId}.json`)
      const sessLP = path.join(handoffsDir, `main-spans-${dshSid}.json`)
      const seedB3 = {
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: true, updatedAt: baseTs,
        spans: [{ fromTurn: 1, toTurn: 1, turns: '1', summary: 'GHOST_B3_T1', origin: 'main', updatedAt: baseTs }],
      }
      fs.writeFileSync(convLP, JSON.stringify(seedB3, null, 2), 'utf8')
      fs.writeFileSync(sessLP, JSON.stringify(seedB3, null, 2), 'utf8')
      h.syncDisk(1)

      await fireBeforeReq(h.session)
      assert.equal(h.events.filter((e) => e.type === 'compaction/end').length, 0, `${trig}: must NOT commit empty compaction`)
      const afterB3 = JSON.parse(fs.readFileSync(convLP, 'utf8'))
      assert.equal(afterB3.spans.length, 0, `${trig}: polluted frontier MUST be stripped atomically`)
      assert.equal(afterB3.commitNow, true, `${trig}: MUST NOT disarm commitNow when compClosed is empty`)

      const resB3 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: `CLEAN_B3_${trig}` }],
      }, meta)
      assert.equal(resB3.isError, false, resB3.text)
      assert.match(resB3.text, /bound_turns:\s*1\s*\(currentTurn=1\)/)
      assert.equal(JSON.parse(fs.readFileSync(convLP, 'utf8')).spans[0].summary.includes('GHOST_B3_T1'), false)
    }

    // --- (b4) TOCTOU concurrent-write guard: newer MCP span (updatedAt >= steerMs) preserved while older polluted span stripped ---
    {
      const convId = 'conv-t382-03b4'
      const dshSid = 'session-t382-03b4'
      const h = makeSession(dshSid, convId)
      const oldTs = 5_000_000
      const steerTs = 5_000_500
      const newerTs = 5_001_000
      const convLP = path.join(handoffsDir, `main-spans-${convId}.json`)
      const sessLP = path.join(handoffsDir, `main-spans-${dshSid}.json`)
      fs.writeFileSync(convLP, JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: newerTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'CONCURRENT_NEWER_KEEP', origin: 'main', isCoarseChapter: true, updatedAt: newerTs }],
      }, null, 2), 'utf8')
      fs.writeFileSync(sessLP, JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: oldTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'OLD_POLLUTED_DROP', origin: 'main', isCoarseChapter: true, updatedAt: oldTs }],
      }, null, 2), 'utf8')
      const bundleB4 = compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId)
      const stripRes = bundleB4.stripPollutedFrontierSync(159, 164, steerTs)
      assert.equal(stripRes.ok, true)
      assert.equal(stripRes.stripped, 1, 'only older polluted file should be rewritten')
      assert.equal(JSON.parse(fs.readFileSync(convLP, 'utf8')).spans[0].summary, 'CONCURRENT_NEWER_KEEP')
      assert.equal(JSON.parse(fs.readFileSync(sessLP, 'utf8')).spans.length, 0)
    }

    // --- (c) Same-turn Steer rewrite with sealedFloor = 100 > 0 (no false COMPACT_E_NO_UNSEALED_TURNS) ---
    {
      const convId = 'conv-t382-03c'
      const dshSid = 'session-t382-03c'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 3000
      for (let t = 159; t <= 163; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      h.appendTurn(164, { time: baseTs - 100, close: false })
      h.session.append('agent/inbox/spliced', { target: 'next-step', time: baseTs + 400, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'same-turn steer c' }] }] })
      h.syncDisk(164)
      fs.writeFileSync(path.join(handoffsDir, `shield-meta-${convId}.json`), JSON.stringify({ sealedOverflowMaxTurn: 100 }), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_C', origin: 'main', isCoarseChapter: true, updatedAt: baseTs }],
      }, null, 2), 'utf8')
      const resC = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'REWRITTEN_C_159_164' }],
      }, meta)
      assert.equal(resC.isError, false, `must NOT throw COMPACT_E_NO_UNSEALED_TURNS: ${resC.text}`)
      assert.match(resC.text, /bound_turns:\s*159\.\.164\s*\(currentTurn=164\)/)
      assert.equal(JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans[0].summary, 'REWRITTEN_C_159_164')
    }

    // --- (c') Strict inner containment partial protected prefix: coarse sl=159..164, floor=159, same-turn curNs=160..164 ---
    {
      const convId = 'conv-t382-03c-prime'
      const dshSid = 'session-t382-03c-prime'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 3000
      for (let t = 159; t <= 163; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      h.appendTurn(164, { time: baseTs - 100, close: false })
      h.session.append('agent/inbox/spliced', { target: 'next-step', time: baseTs + 400, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inner suffix steer' }] }] })
      h.syncDisk(164)
      fs.writeFileSync(path.join(handoffsDir, `shield-meta-${convId}.json`), JSON.stringify({ sealedOverflowMaxTurn: 159 }), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_C_PRIME', origin: 'main', isCoarseChapter: true, recallableTokens: 600, approxTokensTag: '~600', updatedAt: baseTs }],
      }, null, 2), 'utf8')
      const resCP = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'CLEAN_C_PRIME_160_164' }],
      }, meta)
      assert.equal(resCP.isError, false, resCP.text)
      assert.match(resCP.text, /bound_turns:\s*160\.\.164\s*\(currentTurn=164\)/)
      const spansCP = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans
      assert.deepEqual(spansCP.map((s) => s.turns), ['159', '160..164'])
      assert.equal(spansCP[1].summary, 'CLEAN_C_PRIME_160_164')
      assert.equal(spansCP[1].summary.includes('GHOST_C_PRIME'), false)
      assert.equal(spansCP[1].summary.includes('[修订'), false)
    }

    // --- (c'') Right overhang partial protected prefix: coarse sl=155..164, floor=158, next-turn curNs=159..165 ---
    {
      const convId = 'conv-t382-03c-double'
      const dshSid = 'session-t382-03c-double'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 3000
      for (let t = 155; t <= 164; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: baseTs + 400, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'overhang steer' }] }] })
      h.appendTurn(165, { time: baseTs + 600, close: false })
      h.syncDisk(165)
      fs.writeFileSync(path.join(handoffsDir, `shield-meta-${convId}.json`), JSON.stringify({ sealedOverflowMaxTurn: 158 }), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'GHOST_C_DOUBLE', origin: 'main', isCoarseChapter: true, recallableTokens: 1000, approxTokensTag: '~1k', updatedAt: baseTs }],
      }, null, 2), 'utf8')
      const resCPP = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'CLEAN_C_DOUBLE_159_165' }],
      }, meta)
      assert.equal(resCPP.isError, false, resCPP.text)
      assert.match(resCPP.text, /bound_turns:\s*159\.\.165\s*\(currentTurn=165\)/)
      const spansCPP = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans
      assert.deepEqual(spansCPP.map((s) => s.turns), ['155..158', '159..165'])
      assert.equal(spansCPP[1].summary, 'CLEAN_C_DOUBLE_159_165')
      // Turn 166 advances cleanly with zero infinite loop
      h.session.append('turn/end', { turn: 165, time: baseTs + 700 })
      h.appendTurn(166, { time: baseTs + 800, close: false })
      h.syncDisk(166)
      const res166 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['stage38-2'], summary: 'CLEAN_166_NO_LOOP' }],
      }, meta)
      assert.equal(res166.isError, false, res166.text)
      assert.match(res166.text, /bound_turns:\s*166\s*\(currentTurn=166\)/)
    }

    // --- (d) In-flight Steer during prior write I/O (callStartMs persistence) + NTP rollback (synthetic future steerMs) ---
    {
      const convId = 'conv-t382-03d'
      const dshSid = 'session-t382-03d'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      h.appendTurn(1, { close: false })
      h.syncDisk(1)

      // Fresh MCP client that delays roots/list reply during Call #1, simulating in-flight I/O after callStartMs capture
      let inFlightSteerTs = 0
      let delayRootsForCall1 = false
      const raceClient = new CompactMcpTestClient(storeHome, {
        supportsRoots: true,
        roots: [pathToFileURL(ws).href],
      })
      const origOnMsg = raceClient._onMessage.bind(raceClient)
      raceClient._onMessage = (msg) => {
        if (delayRootsForCall1 && msg.method === 'roots/list' && msg.id !== undefined) {
          delayRootsForCall1 = false
          setTimeout(() => { inFlightSteerTs = Date.now() }, 25)
          setTimeout(() => origOnMsg(msg), 65)
          return
        }
        origOnMsg(msg)
      }
      try {
        await raceClient.handshake()
        // Invalidate cached roots right before Call #1 so Call #1's resolveHostRoots() triggers a delayed roots/list AFTER callStartMs!
        delayRootsForCall1 = true
        raceClient.notify('notifications/roots/list_changed', {})
        const call1Res = await raceClient.callTool('context_compact', {
          spans: [{ turns: 'auto', topics: ['race'], summary: 'INFLIGHT_GHOST_D' }],
        }, meta)
        assert.equal(call1Res.isError, false, call1Res.text)
        const writeFinishedTs = Date.now()
        const writtenSpan1 = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans[0]
        assert.ok(inFlightSteerTs > 0, 'in-flight steer timestamp must have been captured during roots/list delay')
        assert.ok(writtenSpan1.updatedAt < inFlightSteerTs, `callStartMs persistence must keep span.updatedAt (${writtenSpan1.updatedAt}) < inFlightSteerTs (${inFlightSteerTs}) < writeFinishedTs (${writeFinishedTs})`)

        // Record the in-flight Steer event in archive & verify BOTH DSH and Call #2 detect steerStale and rewind!
        h.session.append('agent/inbox/spliced', { target: 'next-step', time: inFlightSteerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'in-flight steer' }] }] })
        h.syncDisk(1)
        const dshCheckD = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
        assert.equal(dshCheckD.steerStale, true, 'DSH must detect in-flight steer via callStartMs updatedAt')
        const call2Res = await raceClient.callTool('context_compact', {
          spans: [{ turns: 'auto', topics: ['race'], summary: 'REWOUND_AFTER_INFLIGHT_D' }],
        }, meta)
        assert.equal(call2Res.isError, false, call2Res.text)
        assert.match(call2Res.text, /Steer-Rewind: overwrote stale turns:1 -> bound turns:1/)

        // NTP rollback / synthetic future steerMs > Date.now() -> single call clears stale with newSpan.updatedAt >= futureSteerMs
        const futureSteerMs = Date.now() + 120_000
        h.session.append('agent/inbox/spliced', { target: 'next-step', time: futureSteerMs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'future clock steer' }] }] })
        h.syncDisk(1)
        const call3Res = await raceClient.callTool('context_compact', {
          spans: [{ turns: 'auto', topics: ['race'], summary: 'CLEARED_FUTURE_CLOCK_D' }],
        }, meta)
        assert.equal(call3Res.isError, false, call3Res.text)
        assert.match(call3Res.text, /Steer-Rewind:/)
        const writtenSpan3 = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans[0]
        assert.ok(writtenSpan3.updatedAt >= futureSteerMs, 'updatedAt must bump to >= futureSteerMs so stale clears in 1 call')
        const dshCheckCleared = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
        assert.equal(dshCheckCleared.steerStale, false)
      } finally {
        await raceClient.close()
      }
    }

    // --- (e) [epoch L1] symmetry (real DSH surfaceOp:'replace' + data.content[] AND data.summary) + multi-convId / corrupt shield-meta ---
    for (const shape of ['content-blocks', 'data-summary']) {
      const convId = `conv-t382-03e-${shape}`
      const dshSid = `session-t382-03e-${shape}`
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 3000
      for (let t = 155; t <= 164; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      if (shape === 'content-blocks') {
        h.session.append('user/message', {
          source: { kind: 'compact-checkpoint', plugin: 'compact' },
          content: [{ type: 'text', text: '[Compact turns:155..164] [epoch L1 · turns:155..164 · origin:auto] folded epoch L1' }],
        }, { surfaceOp: 'replace' })
        // Put the checkpoint on surfaceNodes explicitly for DSH inspection parity
        h.surfaceNodes.push(h.events.length - 1)
      } else {
        h.session.append('user/message', {
          source: { kind: 'compact-checkpoint', plugin: 'compact' },
          summary: '[epoch L1 turns:155..164] folded summary shape',
        }, { surfaceOp: 'replace' })
        h.surfaceNodes.push(h.events.length - 1)
      }
      const steerTs = baseTs + 500
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer on L1' }] }] })
      h.appendTurn(165, { time: steerTs + 100, close: false })
      h.syncDisk(165)

      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'L1_COVERED_SPAN', origin: 'main', isCoarseChapter: true, updatedAt: baseTs }],
      }, null, 2), 'utf8')

      const dshL1 = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
      assert.equal(dshL1.steerProtectedFloor >= 164, true, `DSH steerProtectedFloor must be >= 164 for ${shape}`)
      assert.equal(dshL1.steerStale, false, `DSH must be inert on L1-covered frontier (${shape})`)

      const mcpL1 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['l1-sym'], summary: 'TURN_165_ONLY_NO_REWIND' }],
      }, meta)
      assert.equal(mcpL1.isError, false, mcpL1.text)
      assert.match(mcpL1.text, /bound_turns:\s*165\s*\(currentTurn=165\)/, `MCP must symmetrically stay inert on L1 (${shape})`)
      assert.equal(mcpL1.text.includes('Steer-Rewind'), false)
    }

    // Multi-convId + corrupt shield-meta alignment across DSH & MCP
    {
      const convId = 'conv-t382-03e-root'
      const altConvId = 'conv-t382-03e-alt'
      const dshSid = 'session-t382-03e-meta'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 3000
      for (let t = 155; t <= 164; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: baseTs + 400, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer alt shield-meta' }] }] })
      h.appendTurn(165, { time: baseTs + 500, close: false })
      h.syncDisk(165)

      // Corrupt shield-meta on root convId, valid sealedOverflowMaxTurn: 160 on alternate convId referenced in session ledger
      fs.writeFileSync(path.join(handoffsDir, `shield-meta-${convId}.json`), '{bad json', 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `shield-meta-${altConvId}.json`), JSON.stringify({ sealedOverflowMaxTurn: 160 }), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${dshSid}.json`), JSON.stringify({
        version: 1, conversationId: altConvId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 155, toTurn: 164, turns: '155..164', summary: 'ALT_CONV_LEDGER', origin: 'main', isCoarseChapter: true, updatedAt: baseTs }],
      }, null, 2), 'utf8')

      const dshAltBundle = compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId)
      assert.equal(dshAltBundle.sealedFloor, 160)
      const dshAltInfo = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, dshAltBundle)
      assert.equal(dshAltInfo.steerRewindFrom, 161)

      const mcpAlt = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['meta'], summary: 'ALT_CONV_REWOUND_161_165' }],
      }, meta)
      assert.equal(mcpAlt.isError, false, mcpAlt.text)
      assert.match(mcpAlt.text, /bound_turns:\s*161\.\.165\s*\(currentTurn=165\)/, 'MCP must align sealedFloor=160 from alternate convId & ignore corrupt root shield-meta')
    }

    // --- (f) Zero-prior normal turns:"auto" (zero TDZ) & non-steer coarse revision fold equivalence ---
    {
      const convId = 'conv-t382-03f'
      const dshSid = 'session-t382-03f'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      for (let t = 1; t <= 4; t++) h.appendTurn(t)
      h.syncDisk(4)
      const resF1 = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['eq'], summary: 'COARSE_BASE_1_4' }],
      }, meta)
      assert.equal(resF1.isError, false, resF1.text)
      assert.match(resF1.text, /bound_turns:\s*1\.\.4\s*\(currentTurn=4\)/)
      // Non-steer inner revision on Turn 3 merges via [修订 T3] identically to Stage 38
      const resF2 = await client.callTool('context_compact', {
        spans: [{ turns: '3', allow_overwrite: true, topics: ['eq'], summary: 'REVISED_T3_DETAIL' }],
      }, meta)
      assert.equal(resF2.isError, false, resF2.text)
      const spansF = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans
      assert.equal(spansF.length, 1)
      assert.equal(spansF[0].turns, '1..4')
      assert.match(spansF[0].summary, /COARSE_BASE_1_4；\[修订 T3\] REVISED_T3_DETAIL/)
    }

    // --- (g) Explicit turns:"159..164" + allow_overwrite:true under steerStale (with future steerMs) ---
    {
      const convId = 'conv-t382-03g'
      const dshSid = 'session-t382-03g'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 2000
      const futureSteerMs = Date.now() + 90_000
      for (let t = 159; t <= 164; t++) h.appendTurn(t, { time: baseTs - 1000 + t })
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: futureSteerMs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'explicit overwrite steer' }] }] })
      h.syncDisk(164)
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'GHOST_G', origin: 'main', isCoarseChapter: true, updatedAt: baseTs }],
      }, null, 2), 'utf8')
      const resG = await client.callTool('context_compact', {
        spans: [{ turns: '159..164', allow_overwrite: true, topics: ['explicit'], summary: 'EXPLICIT_OVERWRITE_G_OK' }],
      }, meta)
      assert.equal(resG.isError, false, resG.text)
      const spanG = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans[0]
      assert.equal(spanG.summary, 'EXPLICIT_OVERWRITE_G_OK')
      assert.ok(spanG.updatedAt >= futureSteerMs, 'explicit allow_overwrite under steerStale must bump updatedAt >= steerMs')
      const dshCheckG = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
      assert.equal(dshCheckG.steerStale, false)
    }

    // --- (h) P1-2: Archive confirmed origin:main checkpoint > disk ledger frontier, NO handoff-*.json -> DSH & MCP autoFrom 100% isomorphic ---
    {
      const convId = 'conv-t382-03h-p12'
      const dshSid = 'session-t382-03h-p12'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const baseTs = Date.now() - 4000
      for (let t = 1; t <= 10; t++) h.appendTurn(t, { tok: 190_000, time: baseTs - 2000 + t * 50 })
      // Add a confirmed origin:main checkpoint covering 1..10 directly in archive (and on surfaceNodes), with NO handoff-<cid>.json!
      h.session.append('user/message', {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{ type: 'text', text: '[Compact turns:1..10 tok:~4k origin:main] 已确认归档 1..10' }],
      }, { surfaceOp: 'replace' })
      h.surfaceNodes.length = 0
      h.surfaceNodes.push(h.events.length - 1)
      h.appendTurn(11, { tok: 192_000, time: baseTs + 500, close: false })
      h.syncDisk(11)
      // Disk ledger only reaches Turn 5 (< confirmed checkpoint Turn 10)
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: baseTs,
        spans: [{ fromTurn: 1, toTurn: 5, turns: '1..5', summary: 'OLDER_DISK_1_5', origin: 'main', isCoarseChapter: true, updatedAt: baseTs }],
      }, null, 2), 'utf8')
      assert.equal(fs.existsSync(path.join(handoffsDir, `handoff-${convId}.json`)), false)

      const dshNoteH = compactEngine.decideAgyCompactTailNote(
        { sessionObj: h.session, conversationId: convId, upstreamTokens: 192_000 },
        { handoffsDir },
      )
      assert.equal(dshNoteH.inject, true)
      assert.ok(dshNoteH.note.includes('本次 turns:"auto" 将覆盖 T11；'), `DSH autoFrom must start at 11, got: ${dshNoteH.note}`)

      const resH = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['p1-2'], summary: 'TURN_11_ISOMORPHIC_P12' }],
      }, meta)
      assert.equal(resH.isError, false, resH.text)
      assert.match(resH.text, /bound_turns:\s*11\s*\(currentTurn=11\)/, `MCP autoFrom must match DSH at 11 (NOT 6..11), got: ${resH.text}`)
    }

    // --- (i) P1-3: Interleaved multi-ledger timestamps + legacy frontier span missing sp.updatedAt -> per-file fallback aligns DSH & MCP Steer rewind ---
    {
      const convId = 'conv-t382-03i-p13'
      const dshSid = 'session-t382-03i-p13'
      const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
      const h = makeSession(dshSid, convId)
      const oldSessLedgerTs = 2_000_000
      const steerMidTs = 3_000_000
      const newerConvLedgerTs = 5_000_000
      for (let t = 159; t <= 164; t++) h.appendTurn(t, { time: oldSessLedgerTs - 1000 + t })
      h.session.append('agent/inbox/spliced', { target: 'next-step', turn: 164, time: steerMidTs, inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer between 2M and 5M' }] }] })
      h.appendTurn(165, { time: newerConvLedgerTs + 100, close: false })
      h.syncDisk(165)

      // Conv ledger has newer file updatedAt (5M) with 1..158; session ledger has older file updatedAt (2M) with legacy 159..164 MISSING sp.updatedAt!
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: newerConvLedgerTs,
        spans: [{ fromTurn: 1, toTurn: 158, turns: '1..158', summary: 'BASE_NEWER_FILE_1_158', origin: 'main', isCoarseChapter: true, updatedAt: newerConvLedgerTs }],
      }, null, 2), 'utf8')
      fs.writeFileSync(path.join(handoffsDir, `main-spans-${dshSid}.json`), JSON.stringify({
        version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: oldSessLedgerTs,
        spans: [{ fromTurn: 159, toTurn: 164, turns: '159..164', summary: 'LEGACY_NO_SP_UPDATED_AT', origin: 'main', isCoarseChapter: true }],
      }, null, 2), 'utf8')

      const dshCheckI = compactEngine.inspectAgyUnindexedTurns(h.session, undefined, compactEngine.loadAgyMainSpans(h.session, { handoffsDir }, convId))
      assert.equal(dshCheckI.steerStale, true, 'DSH must bind per-file updatedAt=2M for legacy frontier span -> 3M > 2M')
      assert.equal(dshCheckI.steerRewindFrom, 159)

      const resI = await client.callTool('context_compact', {
        spans: [{ turns: 'auto', topics: ['p1-3'], summary: 'REWOUND_LEGACY_PER_FILE_TS_159_165' }],
      }, meta)
      assert.equal(resI.isError, false, resI.text)
      assert.match(resI.text, /Steer-Rewind: overwrote stale turns:159\.\.164 -> bound turns:159\.\.165/, `MCP must use per-file fallback 2M (not global 5M), got: ${resI.text}`)
      assert.match(resI.text, /bound_turns:\s*159\.\.165\s*\(currentTurn=165\)/)
      const mergedI = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8')).spans
      const spanI = mergedI.find((s) => s.turns === '159..165')
      assert.ok(spanI)
      assert.equal(spanI.summary, 'REWOUND_LEGACY_PER_FILE_TS_159_165')
    }
  } finally {
    await client.close()
  }
})

// ============================================================================
// SPEC-CANDIDATE-C-WIDE-SHIELD v1.2: 600-Turn Protected Window & Wide Multi-Step Shield (T-WIDE-01 .. T-WIDE-07)
// ============================================================================

test('43. T-WIDE-01: 600-turn protected main window cutoff (530/600/601/750/1000), exact boundary & straddling block/Era Guard 0', async () => {
  assert.equal(builderMod.PROTECTED_MAIN_WINDOW_TURNS, 600)
  assert.equal(builderMod.computeProtectedMainCutoffTurn(530), 0)
  assert.equal(builderMod.computeProtectedMainCutoffTurn(600), 0)
  assert.equal(builderMod.computeProtectedMainCutoffTurn(601), 1)
  assert.equal(builderMod.computeProtectedMainCutoffTurn(750), 150)
  assert.equal(builderMod.computeProtectedMainCutoffTurn(1000), 400)

  const mkBlock = (fromT, toT, prose, idx) => {
    const turns = fromT === toT ? `${fromT}` : `${fromT}..${toT}`
    const tag = `[recall: @span:S${idx * 10 + 1}-${idx * 10 + 9} turns:${turns}]`
    const line = `[Compact turns:${turns} tok:~2k topics:wide origin:main] ${prose} ${tag}`
    return {
      block: { level: 'L0', fromTurn: fromT, toTurn: toT, turns, origin: 'main', topics: ['wide'], approxTokensTag: '~2k', recallableTokens: 2000, recallTag: tag, recallTags: [tag], text: line },
      isL1: false,
      line,
      rawLineWithoutFacet: line,
      facetLine: '',
      recallTag: tag,
      blockTags: [tag],
    }
  }

  // (a) currentTurn = 530 & 600 -> cutoff = 0: ALL blocks protected (including unique >=1,650 real CJK char / ~5,000B chapters!), historical Era 1..100 skipped by Guard 0
  const makeUniqueOversizedCjkProse = (chTag) => {
    const seg = `第${chTag}章宽幅保护区无损直出核心决策记录与状态机校验基线细节` // 26+ real CJK chars
    const body = Array.from({ length: 65 }, (_, k) => `${seg}序号${k + 1}`).join('，')
    const prose = `【工程】${chTag}_START：${body}；【陪伴/互动】并肩复核无损交付_${chTag}_END`
    const cjkCount = (prose.match(/[\u4e00-\u9fff]/g) || []).length
    assert.ok(cjkCount >= 1650 && prose.length > 1600 && Buffer.byteLength(prose, 'utf8') >= 5000, `${chTag} must have >=1650 CJK chars & >=5000B, got cjk=${cjkCount}, len=${prose.length}, bytes=${Buffer.byteLength(prose, 'utf8')}`)
    assert.equal(prose.includes('…'), false, `${chTag} fixture must contain zero ellipses`)
    return prose
  }
  const bigProse1 = makeUniqueOversizedCjkProse('CH_1_50')
  const bigProse2 = makeUniqueOversizedCjkProse('CH_51_100')
  const bigProse3 = makeUniqueOversizedCjkProse('CH_101_530')
  const blocks600 = [mkBlock(1, 50, bigProse1, 1), mkBlock(51, 100, bigProse2, 2), mkBlock(101, 530, bigProse3, 3)]
  const era1_100 = [{ id: 'era_1_100', fromTurn: 1, toTurn: 100, turns: '1..100', topics: ['wide'], summary: 'ERA_SHOULD_SKIP_UNDER_600', updatedAt: 999_999 }]
  for (const curT of [530, 600]) {
    const res = builderMod.renderSection1Hierarchical({ renderedBlocks: blocks600, eraChaptersList: era1_100, budgetBytes: 240_000, budgetChars: 170_000, currentTurn: curT })
    assert.equal(res.protectedCutoffTurn, 0)
    assert.equal(res.hasActivatedEra, false)
    assert.equal(res.text.includes('ERA_SHOULD_SKIP_UNDER_600'), false)
    assert.ok(res.text.includes(bigProse1) && res.text.includes(bigProse2) && res.text.includes(bigProse3), 'Every >=1650 CJK char (~5000B) unique protected chapter MUST render 100% verbatim')
    assert.equal(res.text.includes('…'), false, 'Protected chapters must produce zero truncation ellipses')
  }

  // (b) currentTurn = 601 -> cutoff = 1: toT = cutoff+1 (1..2) straddling Era skipped; straddling block 1..2 protected
  const blocks601 = [mkBlock(1, 1, 'T1_ANCIENT', 1), mkBlock(1, 2, 'T1_2_STRADDLE_PROT', 2), mkBlock(3, 601, 'T3_601_PROT', 3)]
  const res601 = builderMod.renderSection1Hierarchical({
    renderedBlocks: blocks601,
    eraChaptersList: [{ id: 'era_1_2', fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['wide'], summary: 'ERA_1_2_FORBIDDEN', updatedAt: 999_999 }],
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 601,
  })
  assert.equal(res601.protectedCutoffTurn, 1)
  assert.equal(res601.hasActivatedEra, false)
  assert.equal(res601.text.includes('ERA_1_2_FORBIDDEN'), false)
  assert.ok(res601.text.includes('T1_2_STRADDLE_PROT'))

  // (c) currentTurn = 750 -> cutoff = 150:
  // - Exact boundary Era toT = cutoff (1..150) activates cleanly when blocks end at 150
  const exact150Blocks = [mkBlock(1, 100, 'EXACT_1_100', 1), mkBlock(101, 150, 'EXACT_101_150', 2), mkBlock(151, 750, 'PROT_151_750', 3)]
  const resExact150 = builderMod.renderSection1Hierarchical({
    renderedBlocks: exact150Blocks,
    eraChaptersList: [{ id: 'era_1_150', fromTurn: 1, toTurn: 150, turns: '1..150', topics: ['wide'], summary: 'ERA_EXACT_1_150_OK', updatedAt: 999_999 }],
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 750,
  })
  assert.equal(resExact150.protectedCutoffTurn, 150)
  assert.equal(resExact150.hasActivatedEra, true)
  assert.ok(resExact150.text.includes('[Era T1..150 ') && resExact150.text.includes('ERA_EXACT_1_150_OK'))
  assert.ok(resExact150.text.includes('PROT_151_750'))

  // - Straddling main block T145..155 & historical straddling Era 101..160 (fromT <= 150 < toT) + Era 1..150 touching T145..155:
  //   ALL straddling Eras skipped by Guard 0 / Guard 2a, underlying blocks 101..144, 145..155, 156..160 restored 100% verbatim!
  const straddle750Blocks = [
    mkBlock(1, 100, 'ANC_1_100_OK', 1),
    mkBlock(101, 144, 'ANC_101_144_RESTORED', 2),
    mkBlock(145, 155, 'STRADDLE_MAIN_145_155_MUST_SURVIVE', 3),
    mkBlock(156, 160, 'PROT_156_160_RESTORED', 4),
    mkBlock(161, 750, 'PROT_161_750_OK', 5),
  ]
  const resStraddle750 = builderMod.renderSection1Hierarchical({
    renderedBlocks: straddle750Blocks,
    eraChaptersList: [
      { id: 'era_1_100', fromTurn: 1, toTurn: 100, turns: '1..100', topics: ['wide'], summary: 'VALID_ANCIENT_ERA_1_100', updatedAt: 999_999 },
      { id: 'era_101_160', fromTurn: 101, toTurn: 160, turns: '101..160', topics: ['wide'], summary: 'STRADDLE_ERA_101_160_FORBIDDEN', updatedAt: 999_999 },
      { id: 'era_101_150', fromTurn: 101, toTurn: 150, turns: '101..150', topics: ['wide'], summary: 'TOUCH_PROTECTED_145_155_FORBIDDEN', updatedAt: 999_999 },
    ],
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 750,
  })
  assert.ok(resStraddle750.text.includes('VALID_ANCIENT_ERA_1_100'), 'Pure ancient Era 1..100 must activate')
  assert.equal(resStraddle750.text.includes('STRADDLE_ERA_101_160_FORBIDDEN'), false, 'Straddling historical Era 101..160 must be skipped by Guard 0')
  assert.equal(resStraddle750.text.includes('TOUCH_PROTECTED_145_155_FORBIDDEN'), false, 'Era 101..150 intersecting protected straddling block 145..155 must be skipped by Guard 2a')
  assert.ok(resStraddle750.text.includes('ANC_101_144_RESTORED') && resStraddle750.text.includes('STRADDLE_MAIN_145_155_MUST_SURVIVE') && resStraddle750.text.includes('PROT_156_160_RESTORED'))

  // (d) currentTurn = 1000 -> cutoff = 400: Era 1..400 activates, Era 351..401 (fromT <= cutoff, toT = cutoff+1) skipped
  const blocks1000 = [mkBlock(1, 350, 'ANC_1_350', 1), mkBlock(351, 400, 'ANC_351_400', 2), mkBlock(401, 1000, 'PROT_401_1000', 3)]
  const res1000 = builderMod.renderSection1Hierarchical({
    renderedBlocks: blocks1000,
    eraChaptersList: [
      { id: 'era_351_401', fromTurn: 351, toTurn: 401, turns: '351..401', topics: ['wide'], summary: 'ERA_401_SKIP', updatedAt: 999_999 },
      { id: 'era_1_400', fromTurn: 1, toTurn: 400, turns: '1..400', topics: ['wide'], summary: 'ERA_1_400_ACTIVE', updatedAt: 999_999 },
    ],
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 1000,
  })
  assert.equal(res1000.protectedCutoffTurn, 400)
  assert.equal(res1000.text.includes('ERA_401_SKIP'), false)
  assert.ok(res1000.text.includes('ERA_1_400_ACTIVE') && res1000.text.includes('PROT_401_1000'))
})

test('44. T-WIDE-02: Zero-exception verbatim protected chapters (>20 blocks, >1600c/>3600B oversized chapter, legitimate …/... preserved, zero Era-Idx/drops)', async () => {
  const dir = path.join(tmpRoot, 't-wide-02')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-wide-02'
  const dshSid = 'session-t-wide-02'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 50)

  const blocks25 = []
  const expectedProseList = []
  let expectedUnicodeEllipsisCount = 0
  for (let i = 0; i < 25; i++) {
    const f = i * 10 + 1
    const t = f + 9
    const tag = `[recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`
    let prose
    if (i === 12) {
      // >1,600 chars && >3,600 UTF-8 bytes oversized protected chapter with legitimate `…` and `...`!
      prose = `【工程】超长保护区第13章起锚：保留合法省略号甲…乙与英文省略号alpha...beta，${'完整记录架构决策、根因路径、文件行号与验证结论，严禁任何字符或字节截断。'.repeat(55)}；【陪伴/互动】user 深夜确认超长章节全量逐字直出尾锚 OVER_1600C_3600B_END_OK`
      assert.ok(prose.length > 1600 && Buffer.byteLength(prose, 'utf8') > 3600, `Jumbo chapter must be >1600c && >3600B, got ${prose.length}c / ${Buffer.byteLength(prose, 'utf8')}B`)
    } else if (i === 5) {
      prose = `【工程】第6章自带合法省略号前…后及三点...标记 LEGIT_ELLIPSIS_CH6_OK；【陪伴/互动】原文无损`
    } else {
      prose = `【工程】保护区第${i + 1}章全量直出正文 CH_${i + 1}_VERBATIM_OK；【陪伴/互动】第${i + 1}章陪伴脉络完整保留`
    }
    expectedUnicodeEllipsisCount += (prose.match(/…/g) || []).length
    expectedProseList.push(prose)
    blocks25.push({
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3.5k',
      topics: ['wide-verbatim'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~3.5k topics:wide-verbatim origin:main] ${prose} ${tag}`,
    })
  }

  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_t_wide_02',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks25,
    recallTags: blocks25.map((b) => b.recallTag),
    recentTurns: [{ turn: 251, ts: '2026-12-06T12:00:00Z', user: '检查 25 章保护区', assistant: '全部逐字直出' }],
  })

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 50,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const shield = built.systemMessage
  assert.ok(built.systemMessages.length >= 1 && built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.equal(shield.includes('[Era-Idx'), false, 'Zero [Era-Idx allowed')
  for (let i = 0; i < expectedProseList.length; i++) {
    assert.ok(shield.includes(expectedProseList[i]), `Protected chapter #${i + 1} MUST be 100% verbatim included!`)
  }
  assert.ok(shield.includes('合法省略号甲…乙') && shield.includes('alpha...beta') && shield.includes('前…后及三点...标记'))
  // Extract Section 1 body lines and verify ZERO newly generated `…` truncation markers!
  const sec1Slice = (shield.split('## 1. ')[1] || '').split('[Compact-Recall-Digest')[0] || ''
  const actualEllipsisCount = (sec1Slice.match(/…/g) || []).length
  assert.equal(actualEllipsisCount, expectedUnicodeEllipsisCount, `Section 1 must generate ZERO new truncation ellipses (expected ${expectedUnicodeEllipsisCount}, got ${actualEllipsisCount})`)
})

test('45. T-WIDE-03: Ancient Era dual-dimension zero-clipping (>=1200 chars && >=2400B Chinese dual-track summary survives MCP write + multi-Era render 100% verbatim)', async () => {
  const dir = path.join(tmpRoot, 't-wide-03')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-wide-03'
  const dshSid = 'session-t-wide-03'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 60)

  // Seed 30 ancient blocks (T1..300) + recentTurn at 900 -> protectedCutoff = 300!
  const blocks30 = Array.from({ length: 30 }, (_, i) => {
    const f = i * 10 + 1
    const t = f + 9
    const tag = `[recall: @span:S${f * 2}-${t * 2} turns:${f}..${t}]`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3k',
      topics: ['wide-era'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~3k topics:wide-era origin:main] 远古章 ${i + 1} ${tag}`,
    }
  })
  const initialSpans30 = blocks30.map((b, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    turns: b.turns,
    topics: ['wide-era'],
    summary: `远古章 ${i + 1}`,
    origin: 'main',
    isCoarseChapter: true,
    recallableTokens: 3000,
    approxTokensTag: '~3k',
    updatedAt: 1000 + i,
  }))
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: 2000, spans: initialSpans30, coarseChapters: initialSpans30 }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_t_wide_03',
    conversationId: convId,
    dshSessionId: dshSid,
    createdAt: Date.now(),
    summaryBlocks: blocks30,
    recallTags: blocks30.map((b) => b.recallTag),
    recentTurns: [{ turn: 900, ts: '2026-12-06T12:10:00Z', user: '归并远古纪元', assistant: '确认 3600B 宽幅无裁切' }],
  })

  // Construct >= 1,200 chars && >= 2,400 B (<= 3,600 B) Chinese dual-track Era summary (using mixed CJK + ASCII anchors so chars >= 1200 && bytes <= 3600!)
  const longDualEra1 = `【工程】WIDE_ERA_START_01：` + 'v1.2_arch_milestone_核心架构里程碑与多模块契约沉淀记录_'.repeat(21) + `WIDE_ERA_MID_01；【陪伴/互动】` + 'owner_深夜并肩打磨与双轨记忆保真共识_'.repeat(16) + 'WIDE_ERA_END_01'
  const era1Chars = longDualEra1.length
  const era1Bytes = Buffer.byteLength(longDualEra1, 'utf8')
  assert.ok(era1Chars >= 1200 && era1Bytes >= 2400 && era1Bytes <= 3600, `Fixture Era must satisfy >=1200c && >=2400B && <=3600B, got ${era1Chars}c / ${era1Bytes}B`)

  const longDualEra2 = `【工程】WIDE_ERA_START_02：` + 'stage38_wide_shield_第二纪元完整无损保留验证记录_'.repeat(20) + `；【陪伴/互动】` + '第二纪元陪伴同行脉络记录_'.repeat(14) + 'WIDE_ERA_END_02'
  const longDualEra3 = `【工程】WIDE_ERA_START_03：` + 'stage39_wide_shield_第三纪元完整无损保留验证记录_'.repeat(20) + `；【陪伴/互动】` + '第三纪元陪伴同行脉络记录_'.repeat(14) + 'WIDE_ERA_END_03'

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
    const res = await client.callTool('context_compact', {
      era_spans: [
        { from_turn: 1, to_turn: 100, topics: ['wide-era'], summary: longDualEra1 },
        { from_turn: 101, to_turn: 200, topics: ['wide-era'], summary: longDualEra2 },
        { from_turn: 201, to_turn: 300, topics: ['wide-era'], summary: longDualEra3 },
      ],
    }, meta)
    assert.equal(res.isError, false, `MCP era_spans write failed: ${res.text}`)
    assert.equal(res.text.includes('Era-Clipped'), false, `<=3600B Era summary must NOT be clipped: ${res.text}`)
    const saved = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convId}.json`), 'utf8'))
    assert.equal(saved.eraChapters.length, 3)
    assert.equal(saved.eraChapters[0].summary, longDualEra1, 'Persisted Era #1 must equal original >=1200c/>=2400B summary byte-for-byte')
  } finally {
    await client.close()
  }

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 60,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: null,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(built.systemMessages.length >= 1 && built.systemMessages.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.ok(built.systemMessage.includes(longDualEra1), 'Rendered shield MUST include Era #1 >=1200c/>=2400B 100% verbatim!')
  assert.ok(built.systemMessage.includes(longDualEra2), 'Rendered shield MUST include Era #2 100% verbatim (zero 70% multi-Era cap)!')
  assert.ok(built.systemMessage.includes(longDualEra3), 'Rendered shield MUST include Era #3 100% verbatim (zero 70% multi-Era cap)!')

  // Mixed keptPrebakedL1 (ancient T1..30 w/ @span:S1-30) + cross-cutoff toUnpackL1 (T20..65 w/ @span:S1-30 & @span:S31-65) + overlapping mainSpans + interleaved L0
  const keptAncientL1 = {
    block: {
      level: 'L1',
      turns: '1..30',
      topics: ['kept-l1'],
      recallTags: ['[recall: @span:S1-30 turns:1..30]'],
    },
    isL1: true,
    line: '[Epoch L1 turns:1..30 tok:~8k topics:kept-l1] 远古保留L1完整正文_KEPT_L1_1_30_INTACT [recall: @span:S1-30 turns:1..30]',
    rawLineWithoutFacet: '[Epoch L1 turns:1..30 tok:~8k topics:kept-l1] 远古保留L1完整正文_KEPT_L1_1_30_INTACT [recall: @span:S1-30 turns:1..30]',
    blockTags: ['[recall: @span:S1-30 turns:1..30]'],
  }
  const crossCutoffL1 = {
    block: {
      level: 'L1',
      turns: '20..65',
      topics: ['cross-l1'],
      origin: 'main',
      recallTags: ['[recall: @span:S1-30 turns:1..30]', '[recall: @span:S31-65 turns:31..65]'],
    },
    isL1: true,
    line: '[Epoch L1 turns:20..65 tok:~12k topics:cross-l1]\n## 经过\n- [T20..30] bullet_dup_should_drop\n- [T31..65] bullet_new',
    rawLineWithoutFacet: '[Epoch L1 turns:20..65 tok:~12k topics:cross-l1]\n## 经过\n- [T20..30] bullet_dup_should_drop\n- [T31..65] bullet_new',
    blockTags: ['[recall: @span:S1-30 turns:1..30]', '[recall: @span:S31-65 turns:31..65]'],
  }
  const interleavedL0 = {
    block: {
      level: 'L0',
      turns: '66..70',
      origin: 'main',
      topics: ['tail-l0'],
      recallTag: '[recall: @span:S66-70 turns:66..70]',
      recallTags: ['[recall: @span:S66-70 turns:66..70]'],
    },
    isL1: false,
    line: '[Compact turns:66..70 tok:~2k topics:tail-l0 origin:main] INTERLEAVED_L0_66_70_OK [recall: @span:S66-70 turns:66..70]',
    rawLineWithoutFacet: '[Compact turns:66..70 tok:~2k topics:tail-l0 origin:main] INTERLEAVED_L0_66_70_OK [recall: @span:S66-70 turns:66..70]',
    blockTags: ['[recall: @span:S66-70 turns:66..70]'],
  }
  const mixedMainSpans = [
    { fromTurn: 1, toTurn: 30, turns: '1..30', topics: ['kept-l1'], summary: 'DUP_OVERLAP_1_30_FORBIDDEN', updatedAt: 1000 },
    { fromTurn: 20, toTurn: 40, turns: '20..40', topics: ['cross-l1'], summary: 'UNPACKED_31_40_CLIPPED_OK', updatedAt: 2000 },
    { fromTurn: 41, toTurn: 65, turns: '41..65', topics: ['cross-l1'], summary: 'UNPACKED_41_65_PROT_OK', updatedAt: 2000 },
  ]
  const mixedRes = builderMod.renderSection1Hierarchical({
    renderedBlocks: [keptAncientL1, crossCutoffL1, interleavedL0],
    mainSpansList: mixedMainSpans,
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 640, // cutoff = 40: keptAncientL1 (maxT=30<=40) stays kept; crossCutoffL1 (maxT=65>40) unpacks!
  })
  const mixedTxt = mixedRes.text
  assert.ok(mixedTxt.includes('KEPT_L1_1_30_INTACT'), 'keptPrebakedL1 (T1..30) must stay intact')
  assert.equal(mixedTxt.includes('DUP_OVERLAP_1_30_FORBIDDEN'), false, 'T1..30 covered by keptPrebakedL1 must produce zero duplicate virtual blocks')
  assert.equal(mixedTxt.includes('bullet_dup_should_drop'), false, 'T20..30 bullets covered by keptPrebakedL1 must be skipped')
  assert.equal(/\[Compact\s+turns:20\.\./.test(mixedTxt), false, 'Overlap turns 20..30 must NOT produce duplicate virtual block')
  assert.ok(mixedTxt.includes('[Compact turns:31..40') && mixedTxt.includes('UNPACKED_31_40_CLIPPED_OK'), 'Non-overlapping T31..40 must unpack cleanly')
  assert.ok(mixedTxt.includes('[Compact turns:41..65') && mixedTxt.includes('UNPACKED_41_65_PROT_OK'), 'Protected T41..65 must unpack cleanly')
  assert.ok(mixedTxt.includes('[Compact turns:66..70') && mixedTxt.includes('INTERLEAVED_L0_66_70_OK'))
  assert.equal((mixedTxt.match(/@span:S1-30\b/g) || []).length, 1, `@span:S1-30 must appear EXACTLY once:\n${mixedTxt}`)
  assert.equal((mixedTxt.match(/@span:S31-65\b/g) || []).length, 1, `@span:S31-65 must appear EXACTLY once:\n${mixedTxt}`)
  assert.equal((mixedTxt.match(/@span:S66-70\b/g) || []).length, 1, `@span:S66-70 must appear EXACTLY once:\n${mixedTxt}`)
})

test('46. T-WIDE-04: MCP + [Era归并提示] linkage (<=600 / <10 chapters zero hint; >600 non-contiguous/comma/straddle blocks -> emitted hint passes real MCP; >cutoff returns COMPACT_E_ERA_PROTECTED_WINDOW)', async () => {
  const dir = path.join(tmpRoot, 't-wide-04')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // (1) currentTurn = 600 (20 chapters) -> zero hint & MCP rejects with COMPACT_E_ERA_PROTECTED_WINDOW
  const conv600 = 'conv-t-wide-04-600'
  const sid600 = 'session-t-wide-04-600'
  const brain600 = path.join(dir, 'brain', conv600)
  const tr600 = path.join(brain600, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, conv600, sid600, ws)
  const cp600 = writeMinimalCheckpointTranscript(tr600, 30)
  const blocks20 = Array.from({ length: 20 }, (_, i) => {
    const f = i * 30 + 1
    const t = f + 29
    const tag = `[recall: @span:S${f}-${t} turns:${f}..${t}]`
    return { level: 'L0', turns: `${f}..${t}`, topics: ['link'], origin: 'main', recallTag: tag, text: `[Compact turns:${f}..${t} origin:main] 章 ${i + 1} ${tag}` }
  })
  const spans20 = blocks20.map((b, i) => ({ fromTurn: i * 30 + 1, toTurn: i * 30 + 30, turns: b.turns, topics: ['link'], summary: `章 ${i + 1}`, origin: 'main', isCoarseChapter: true, updatedAt: 1000 + i }))
  fs.writeFileSync(path.join(handoffsDir, `main-spans-${conv600}.json`), JSON.stringify({ version: 1, conversationId: conv600, dshSessionId: sid600, commitNow: false, updatedAt: 2000, spans: spans20, coarseChapters: spans20 }, null, 2), 'utf8')
  writeStagedHandoff(storeHome, conv600, { version: 1, handoffId: 'ho_w04_600', conversationId: conv600, dshSessionId: sid600, createdAt: Date.now(), summaryBlocks: blocks20, recallTags: blocks20.map((b) => b.recallTag), recentTurns: [{ turn: 600, ts: '2026-12-06T12:20:00Z', user: 'u', assistant: 'a' }] })

  const built600 = await builderMod.buildPreInvocationInjection({ conversationId: conv600, transcriptPath: tr600, artifactDirectoryPath: brain600, workspacePaths: [ws], cwd: ws, checkpointIdx: 30, checkpointLineStartOffset: cp600, env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome } })
  assert.equal(built600.systemMessage.includes('[Era归并提示]'), false, 'currentTurn=600 must emit zero [Era归并提示]')

  // (2) currentTurn = 750 (cutoff = 150) with only 9 ancient chapters (T1..90) -> zero hint
  const nineUnits = Array.from({ length: 9 }, (_, i) => ({ kind: 'capsule', intervals: [[i * 10 + 1, i * 10 + 10]], isMain: true, isPending: false, tombstone: null, topics: ['link'] }))
  assert.equal(builderMod.buildEraMergeHint(nineUnits, { protectedCutoffTurn: 150 }), '', '<10 ancient chapters must emit zero hint')

  // (3) currentTurn = 800 (cutoff = 200) with non-contiguous boundaries:
  //     5 blocks (1..25) + gap (26..30) + 10 contiguous blocks (31..80) + comma-gap block (81..85,88..90) + 3 blocks (91..105) + straddling protected block (195..205)
  const conv800 = 'conv-t-wide-04-800'
  const sid800 = 'session-t-wide-04-800'
  const brain800 = path.join(dir, 'brain', conv800)
  const tr800 = path.join(brain800, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, conv800, sid800, ws)
  const cp800 = writeMinimalCheckpointTranscript(tr800, 40)

  const ncBlocks = []
  const ncSpans = []
  let sSeq = 1
  const pushBlk = (turnsStr, f, t, addSpan = true) => {
    const tag = `[recall: @span:S${sSeq}-${sSeq + 4} turns:${turnsStr}]`
    sSeq += 6
    ncBlocks.push({ level: 'L0', turns: turnsStr, topics: ['nc-link'], origin: 'main', recallTag: tag, text: `[Compact turns:${turnsStr} origin:main] 块 ${turnsStr} ${tag}` })
    if (addSpan) {
      ncSpans.push({ fromTurn: f, toTurn: t, turns: turnsStr, topics: ['nc-link'], summary: `块 ${turnsStr}`, origin: 'main', isCoarseChapter: true, updatedAt: 3000 + sSeq })
    }
  }
  for (let i = 0; i < 5; i++) pushBlk(`${i * 5 + 1}..${i * 5 + 5}`, i * 5 + 1, i * 5 + 5)
  // Gap 26..30!
  for (let i = 0; i < 10; i++) pushBlk(`${31 + i * 5}..${35 + i * 5}`, 31 + i * 5, 35 + i * 5)
  // Comma-gap block 81..85,88..90!
  pushBlk('81..85,88..90', 81, 85, false)
  ncSpans.push({ fromTurn: 81, toTurn: 85, turns: '81..85', topics: ['nc-link'], summary: '块 81..85', origin: 'main', isCoarseChapter: true, updatedAt: 3500 })
  ncSpans.push({ fromTurn: 88, toTurn: 90, turns: '88..90', topics: ['nc-link'], summary: '块 88..90', origin: 'main', isCoarseChapter: true, updatedAt: 3501 })
  for (let i = 0; i < 3; i++) pushBlk(`${91 + i * 5}..${95 + i * 5}`, 91 + i * 5, 95 + i * 5)
  // Straddling protected block 195..205!
  pushBlk('195..205', 195, 205)

  fs.writeFileSync(path.join(handoffsDir, `main-spans-${conv800}.json`), JSON.stringify({ version: 1, conversationId: conv800, dshSessionId: sid800, commitNow: false, updatedAt: 4000, spans: ncSpans, coarseChapters: ncSpans }, null, 2), 'utf8')
  writeStagedHandoff(storeHome, conv800, { version: 1, handoffId: 'ho_w04_800', conversationId: conv800, dshSessionId: sid800, createdAt: Date.now(), summaryBlocks: ncBlocks, recallTags: ncBlocks.map((b) => b.recallTag), recentTurns: [{ turn: 800, ts: '2026-12-06T12:25:00Z', user: 'u', assistant: 'a' }] })

  const built800 = await builderMod.buildPreInvocationInjection({ conversationId: conv800, transcriptPath: tr800, artifactDirectoryPath: brain800, workspacePaths: [ws], cwd: ws, checkpointIdx: 40, checkpointLineStartOffset: cp800, env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome } })
  const hintM = /\[Era归并提示\][^\n]*from_turn:\s*(\d+),\s*to_turn:\s*(\d+)/.exec(built800.systemMessage)
  assert.ok(hintM, `Expected [Era归并提示] for 10 contiguous ancient blocks 31..80:\n${built800.systemMessage.slice(0, 2000)}`)
  const hintFrom = Number(hintM[1])
  const hintTo = Number(hintM[2])
  assert.equal(hintFrom, 31)
  assert.equal(hintTo, 80)

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    // At currentTurn=600 -> COMPACT_E_ERA_PROTECTED_WINDOW
    const rej600 = await client.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 300, summary: 'blocked <=600' }] }, { 'antigravity.google/conversation_id': conv600, 'antigravity.google/root_conversation_id': conv600 })
    assert.equal(rej600.isError, true)
    assert.match(rej600.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)

    // Executing emitted hint range (31..80) against real MCP MUST PASS!
    const okHintCall = await client.callTool('context_compact', { era_spans: [{ from_turn: hintFrom, to_turn: hintTo, topics: ['nc-link'], summary: '【工程】按提示范围归并 T31..80 | 【陪伴】一次过审' }] }, { 'antigravity.google/conversation_id': conv800, 'antigravity.google/root_conversation_id': conv800 })
    assert.equal(okHintCall.isError, false, `Emitted hint range ${hintFrom}..${hintTo} MUST pass MCP validation: ${okHintCall.text}`)

    // Writing to_turn > currentTurn - 600 (201 > 200) -> COMPACT_E_ERA_PROTECTED_WINDOW
    const rejOver = await client.callTool('context_compact', { era_spans: [{ from_turn: 195, to_turn: 205, summary: 'exceeds cutoff 200' }] }, { 'antigravity.google/conversation_id': conv800, 'antigravity.google/root_conversation_id': conv800 })
    assert.equal(rejOver.isError, true)
    assert.match(rejOver.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)

    // (4a) Positive dual-lock: 10 contiguous main (1..20) + adjacent pending (21) + main (22..25) at cutoff>=25 -> emits T1..20 hint & real MCP write SUCCEEDS!
    const convAdj = 'conv-t-wide-04-adj-pending'
    const sidAdj = 'session-t-wide-04-adj-pending'
    const brainAdj = path.join(dir, 'brain', convAdj)
    const trAdj = path.join(brainAdj, '.system_generated', 'logs', 'transcript_full.jsonl')
    writeConvBinding(storeHome, convAdj, sidAdj, ws)
    const cpAdj = writeMinimalCheckpointTranscript(trAdj, 45)
    const adjBlocks = []
    const adjSpans = []
    for (let i = 0; i < 10; i++) {
      const f = i * 2 + 1
      const t = f + 1
      const tag = `[recall: @span:S${f * 5}-${t * 5} turns:${f}..${t}]`
      adjBlocks.push({ level: 'L0', turns: `${f}..${t}`, topics: ['adj-ok'], origin: 'main', recallTag: tag, text: `[Compact turns:${f}..${t} origin:main] 连续主章 ${i + 1} ${tag}` })
      adjSpans.push({ fromTurn: f, toTurn: t, turns: `${f}..${t}`, topics: ['adj-ok'], summary: `连续主章 ${i + 1}`, origin: 'main', isCoarseChapter: true, updatedAt: 5000 + i })
    }
    adjBlocks.push({ level: 'L0', turns: '21', topics: ['adj-ok'], origin: 'pending', recallTag: '[recall: @span:S210-215 turns:21]', text: '[Compact turns:21 origin:pending] [待主模型回填 turns:21] [recall: @span:S210-215 turns:21]' })
    adjBlocks.push({ level: 'L0', turns: '22..25', topics: ['adj-ok'], origin: 'main', recallTag: '[recall: @span:S220-250 turns:22..25]', text: '[Compact turns:22..25 origin:main] 后续主章 22..25 [recall: @span:S220-250 turns:22..25]' })
    adjSpans.push({ fromTurn: 22, toTurn: 25, turns: '22..25', topics: ['adj-ok'], summary: '后续主章 22..25', origin: 'main', isCoarseChapter: true, updatedAt: 5020 })
    fs.writeFileSync(path.join(handoffsDir, `main-spans-${convAdj}.json`), JSON.stringify({ version: 1, conversationId: convAdj, dshSessionId: sidAdj, commitNow: false, updatedAt: 5100, spans: adjSpans, coarseChapters: adjSpans }, null, 2), 'utf8')
    writeStagedHandoff(storeHome, convAdj, { version: 1, handoffId: 'ho_w04_adj', conversationId: convAdj, dshSessionId: sidAdj, createdAt: Date.now(), summaryBlocks: adjBlocks, recallTags: adjBlocks.map((b) => b.recallTag), recentTurns: [{ turn: 700, ts: '2026-12-06T12:28:00Z', user: 'u', assistant: 'a' }] })

    const builtAdj = await builderMod.buildPreInvocationInjection({ conversationId: convAdj, transcriptPath: trAdj, artifactDirectoryPath: brainAdj, workspacePaths: [ws], cwd: ws, checkpointIdx: 45, checkpointLineStartOffset: cpAdj, env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome } })
    const adjHintM = /\[Era归并提示\][^\n]*from_turn:\s*(\d+),\s*to_turn:\s*(\d+)/.exec(builtAdj.systemMessage)
    assert.ok(adjHintM, `Adjacent pending at 21 MUST NOT suppress valid 10-chapter main run 1..20:\n${builtAdj.systemMessage.slice(0, 2000)}`)
    assert.equal(Number(adjHintM[1]), 1)
    assert.equal(Number(adjHintM[2]), 20)
    const okAdjMcp = await client.callTool('context_compact', { era_spans: [{ from_turn: 1, to_turn: 20, topics: ['adj-ok'], summary: '【工程】相邻 pending 不阻塞 1..20 合法归并 | 【陪伴】一次通过' }] }, { 'antigravity.google/conversation_id': convAdj, 'antigravity.google/root_conversation_id': convAdj })
    assert.equal(okAdjMcp.isError, false, `Real MCP write for hinted 1..20 with adjacent pending 21 MUST succeed: ${okAdjMcp.text}`)

    // (4b) Negative dual-lock: 10 main chapters covering 1..20 with overlapping internal pending 10..10 -> MUST suppress 1..20 hint (aligned with Guard 3 & MCP)
    const overlapPendingUnits = [
      ...Array.from({ length: 10 }, (_, i) => ({ kind: 'capsule', intervals: [[i * 2 + 1, i * 2 + 2]], isMain: true, isPending: false, tombstone: null, topics: ['ov-pend'] })),
      { kind: 'capsule', intervals: [[10, 10]], isMain: false, isPending: true, tombstone: null, topics: ['ov-pend'] },
    ]
    assert.equal(
      builderMod.buildEraMergeHint(overlapPendingUnits, { protectedCutoffTurn: 100 }),
      '',
      'Overlapping internal pending 10..10 inside 1..20 MUST suppress illegal 1..20 hint (Guard 3 & MCP parity)',
    )
  } finally {
    await client.close()
  }
})

test('47. T-WIDE-05: Global two-level prebakedL1 deduplication (2 overlapping L1s + 2 same-interval mainSpans -> 0 duplicate turns/@spans/prose) & missing-ledger verbatim fidelity', () => {
  const l1A = {
    block: {
      level: 'L1',
      turns: '1..20',
      topics: ['l1-dedup'],
      origin: 'main',
      recallTags: ['[recall: @span:S1-10 turns:1..10]', '[recall: @span:S11-20 turns:11..20]'],
    },
    isL1: true,
    line: '[Epoch L1 turns:1..20 tok:~6k topics:l1-dedup]\n## 经过\n- [T1..10] bullet1\n- [T11..20] bullet2',
    rawLineWithoutFacet: '[Epoch L1 turns:1..20 tok:~6k topics:l1-dedup]\n## 经过\n- [T1..10] bullet1\n- [T11..20] bullet2',
    blockTags: ['[recall: @span:S1-10 turns:1..10]', '[recall: @span:S11-20 turns:11..20]'],
  }
  const l1B = {
    block: {
      level: 'L1',
      turns: '11..30',
      topics: ['l1-dedup'],
      origin: 'main',
      recallTags: ['[recall: @span:S11-20]', '[recall: @span:S11-20 turns:11..20]', '[recall: @span:S21-30 turns:21..30]', '[recall: @span:S99-100]'],
    },
    isL1: true,
    line: '[Epoch L1 turns:11..30 tok:~6k topics:l1-dedup]\n## 经过\n- [T11..20] bullet2_dup\n- [T21..30] bullet3',
    rawLineWithoutFacet: '[Epoch L1 turns:11..30 tok:~6k topics:l1-dedup]\n## 经过\n- [T11..20] bullet2_dup\n- [T21..30] bullet3',
    blockTags: ['[recall: @span:S11-20]', '[recall: @span:S11-20 turns:11..20]', '[recall: @span:S21-30 turns:21..30]', '[recall: @span:S99-100]'],
  }
  const l1MissingLedger = {
    block: {
      level: 'L1',
      turns: '41..50',
      topics: ['missing-ledger'],
      recallTags: ['[recall: @span:S41-50 turns:41..50]'],
    },
    isL1: true,
    line: '[Epoch L1 turns:41..50 tok:~3k topics:missing-ledger] 缺账本原始正文保真_MISSING_LEDGER_VERBATIM_OK [recall: @span:S41-50 turns:41..50]',
    rawLineWithoutFacet: '[Epoch L1 turns:41..50 tok:~3k topics:missing-ledger] 缺账本原始正文保真_MISSING_LEDGER_VERBATIM_OK [recall: @span:S41-50 turns:41..50]',
    blockTags: ['[recall: @span:S41-50 turns:41..50]'],
  }

  // Two same-interval mainSpans for 11..20 (older updatedAt=1000 vs newer updatedAt=2000) + 1..10 + 21..30
  const mainSpans = [
    { fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['l1-dedup'], summary: 'CANONICAL_PROSE_1_10', updatedAt: 1000 },
    { fromTurn: 11, toTurn: 20, turns: '11..20', topics: ['l1-dedup'], summary: 'STALE_OLD_PROSE_11_20', updatedAt: 1000 },
    { fromTurn: 11, toTurn: 20, turns: '11..20', topics: ['l1-dedup'], summary: 'FRESH_NEW_PROSE_11_20', updatedAt: 2000 },
    { fromTurn: 21, toTurn: 30, turns: '21..30', topics: ['l1-dedup'], summary: 'CANONICAL_PROSE_21_30', updatedAt: 1000 },
  ]

  // Direct unpack check
  const unpacked = builderMod.unpackPrebakedL1ToVirtualBlocks([l1A, l1B, l1MissingLedger], mainSpans)
  assert.equal(unpacked.virtualBlocks.length, 4, 'Expected exactly 3 canonical virtual blocks (1..10, 11..20, 21..30) + 1 missing-ledger block (41..50)')
  const missingEntry = unpacked.virtualBlocks.find((b) => b.block?.turns === '41..50')
  assert.equal(missingEntry?.unpackedMissingLedger, true, 'Missing-ledger L1 MUST be tagged unpackedMissingLedger: true')
  assert.ok(missingEntry.line.includes('MISSING_LEDGER_VERBATIM_OK') && missingEntry.line.includes('@span:S41-50'))
  assert.deepEqual(unpacked.orphanedRecallTags, ['[recall: @span:S99-100]'], 'Only unturned @span:S99-100 should enter orphanedRecallTags once')

  // Full renderSection1Hierarchical check for multiset zero-duplication
  const rendered = builderMod.renderSection1Hierarchical({
    renderedBlocks: [l1A, l1B, l1MissingLedger],
    mainSpansList: mainSpans,
    budgetBytes: 240_000,
    budgetChars: 170_000,
    currentTurn: 100,
  })
  const txt = rendered.text
  const countMatches = (re) => (txt.match(re) || []).length

  // 1) Turn multiset zero-duplicate (block header turns)
  const headerTurns = [...txt.matchAll(/^\[(?:Compact|Epoch L1)\s+turns:(\d+\.\.\d+)/gm)].map((m) => m[1])
  assert.deepEqual(headerTurns, ['1..10', '11..20', '21..30', '41..50'], `Turn multiset must have zero duplicates, got: ${JSON.stringify(headerTurns)}`)
  // 2) @span multiset zero-duplicate (each span appears EXACTLY once)
  for (const sp of ['@span:S1-10', '@span:S11-20', '@span:S21-30', '@span:S41-50', '@span:S99-100']) {
    assert.equal(countMatches(new RegExp(sp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')), 1, `${sp} must appear EXACTLY once in rendered Section 1:\n${txt}`)
  }
  // 3) Prose multiset zero-duplicate (newer updatedAt wins; stale duplicate absent)
  assert.equal(countMatches(/CANONICAL_PROSE_1_10/g), 1)
  assert.equal(countMatches(/FRESH_NEW_PROSE_11_20/g), 1)
  assert.equal(countMatches(/CANONICAL_PROSE_21_30/g), 1)
  assert.equal(countMatches(/STALE_OLD_PROSE_11_20/g), 0)
  assert.equal(countMatches(/MISSING_LEDGER_VERBATIM_OK/g), 1)
})

test('48. T-WIDE-06: ## 1.5 wide handover board survival (12,000B/7,000c budget, up to 16 todo items >=600B/320c each, multi-paragraph header + checkboxes + tail)', async () => {
  const dir = path.join(tmpRoot, 't-wide-06')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())

  // (a) 16 long todo items in stateMachine (testing 16-item cap & >=600B / 320c per-item survival!)
  const convA = 'conv-t-wide-06a'
  const sidA = 'session-t-wide-06a'
  const brainA = path.join(dir, 'brain', convA)
  const trA = path.join(brainA, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(brainA, { recursive: true })
  writeConvBinding(storeHome, convA, sidA, ws)
  const cpA = writeMinimalCheckpointTranscript(trA, 20)

  const longTodo16 = Array.from({ length: 16 }, (_, idx) => {
    const n = String(idx + 1).padStart(2, '0')
    const mark = idx === 0 ? '[▶]' : (idx < 8 ? '[ ]' : '[x]')
    return `- ${mark} TODO_WIDE_${n}: ${'宽'.repeat(140)}${'a'.repeat(165)}_END_${n}`
  })
  assert.ok(longTodo16[0].length >= 320 && Buffer.byteLength(longTodo16[0], 'utf8') >= 600, `Each todo item must test >=320c && >=600B cap, got ${longTodo16[0].length}c / ${Buffer.byteLength(longTodo16[0], 'utf8')}B`)
  writeStagedHandoff(storeHome, convA, {
    version: 1,
    handoffId: 'ho_w06a',
    conversationId: convA,
    dshSessionId: sidA,
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..10', origin: 'main', text: '[Compact turns:1..10 origin:main] stage 1' }],
    stateMachine: {
      breaker: ['✅ [最新验证 @turn:10]: node --test (pass 48 / fail 0)'],
      todoSteps: longTodo16,
      gitHead: '🌿 [Git 基线]: main (wide06a)',
    },
    recentTurns: [{ turn: 11, ts: '2026-12-06T12:30:00Z', user: 'u', assistant: 'a' }],
  })
  const builtA = await builderMod.buildPreInvocationInjection({
    conversationId: convA,
    transcriptPath: trA,
    artifactDirectoryPath: brainA,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 20,
    checkpointLineStartOffset: cpA,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const sec15A = (builtA.systemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''
  assert.ok(Buffer.byteLength(`## 1.5 ${sec15A}`, 'utf8') <= 12_000 && `## 1.5 ${sec15A}`.length <= 7_000)
  for (let i = 1; i <= 16; i++) {
    const n = String(i).padStart(2, '0')
    assert.ok(sec15A.includes(`TODO_WIDE_${n}:`) && sec15A.includes(`_END_${n}`), `Wide ## 1.5 MUST preserve all 16 todo items (>320c each without 80c clip), missing #${n}`)
  }

  // (b) Long handover note (~8.5KB) with multi-paragraph header + Iron Rules + 14 checkboxes + detailed tail
  const convB = 'conv-t-wide-06b'
  const sidB = 'session-t-wide-06b'
  const brainB = path.join(dir, 'brain', convB)
  const trB = path.join(brainB, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(brainB, { recursive: true })
  writeConvBinding(storeHome, convB, sidB, ws)
  const cpB = writeMinimalCheckpointTranscript(trB, 25)
  const longHandover = [
    '# 📜 宽幅交接看板验收文档',
    '多段头部说明段落一：WIDE_HEADER_PARA_1_' + '说明上下文结构与核心架构边界。'.repeat(12),
    '多段头部说明段落二：WIDE_HEADER_PARA_2_' + '记录跨端同步基线与验收口径。'.repeat(12),
    '## 🔒 用户核心铁律约定',
    '1. WIDE_IRON_1：600 轮保护圈内零截断、零丢章、零 Era-Idx。',
    '2. WIDE_IRON_2：宽幅骨架绝不挤占 ## 3 原生滑窗独立预算。',
    '## 📋 阶段勾选清单',
    ...Array.from({ length: 14 }, (_, i) => `- [${i < 10 ? 'x' : ' '}] WIDE_CHK_${String(i + 1).padStart(2, '0')}：完成子模块 #${i + 1} 架构验证与边界回归测试详情_CHK_END_${String(i + 1).padStart(2, '0')}`),
    '## 🚀 最新进展尾段',
    '尾段核心进展记录：' + '已完成全部七大类新单测搭建与验证。'.repeat(18) + ' WIDE_HANDOVER_TAIL_OK',
  ].join('\n')
  fs.writeFileSync(path.join(brainB, 'session_handover_note.md'), longHandover, 'utf8')
  writeStagedHandoff(storeHome, convB, {
    version: 1,
    handoffId: 'ho_w06b',
    conversationId: convB,
    dshSessionId: sidB,
    createdAt: Date.now(),
    summaryBlocks: Array.from({ length: 12 }, (_, i) => ({
      level: 'L0',
      turns: `${i * 5 + 1}..${i * 5 + 5}`,
      origin: 'main',
      recallTag: `[recall: @span:S${i * 10 + 1}-${i * 10 + 9} turns:${i * 5 + 1}..${i * 5 + 5}]`,
      text: `[Compact turns:${i * 5 + 1}..${i * 5 + 5} origin:main] 章 ${i + 1} [recall: @span:S${i * 10 + 1}-${i * 10 + 9} turns:${i * 5 + 1}..${i * 5 + 5}]`,
    })),
    recentTurns: [{ turn: 61, ts: '2026-12-06T12:35:00Z', user: 'u', assistant: 'a' }],
  })
  const builtB = await builderMod.buildPreInvocationInjection({
    conversationId: convB,
    transcriptPath: trB,
    artifactDirectoryPath: brainB,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 25,
    checkpointLineStartOffset: cpB,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const sec15B = (builtB.systemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''
  assert.ok(Buffer.byteLength(`## 1.5 ${sec15B}`, 'utf8') <= 12_000 && `## 1.5 ${sec15B}`.length <= 7_000)
  for (const anchor of ['WIDE_HEADER_PARA_1_', 'WIDE_HEADER_PARA_2_', 'WIDE_IRON_1', 'WIDE_IRON_2', 'WIDE_CHK_01', 'WIDE_CHK_14', 'CHK_END_14', 'WIDE_HANDOVER_TAIL_OK']) {
    assert.ok(sec15B.includes(anchor), `Wide ## 1.5 handover MUST preserve "${anchor}"`)
  }
})

test('49. T-WIDE-07: 150KB multi-step framing + ## 3 raw user/assistant verbatim zero-crowding + 24k/153.6KB fuse regression + buildSafeInjectSteps edge fixes & {} fail-closed', async () => {
  const sep = '\n\n---\n\n'
  const dir = path.join(tmpRoot, 't-wide-07')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const convId = 'conv-t-wide-07'
  const dshSid = 'session-t-wide-07'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 77)

  // (1) Construct ~150KB wide ## 1 (60 protected blocks x ~2.5KB = ~150KB) + 8 normal raw turns (~40KB, strictly under 24k/153.6KB fuses)
  const blocks60 = Array.from({ length: 60 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const body = `【工程】150KB宽幅保护区第${i + 1}章全量无损记录：${'跨帧分片与宽幅骨架零挤占验证正文段落细节。'.repeat(40)}；【陪伴/互动】第${i + 1}章尾锚 WIDE150K_CH_${i + 1}_OK`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~4k',
      topics: ['wide-150k'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~4k topics:wide-150k origin:main] ${body} ${tag}`,
    }
  })
  const rawRecent8 = Array.from({ length: 8 }, (_, i) => {
    const turnNum = 301 + i
    return {
      turn: turnNum,
      ts: `2026-12-06T14:0${i}:00Z`,
      user: `原始用户第${turnNum}轮输入 RAW_U_${turnNum}：${'确认宽幅护盾绝不挤占第三节原生对话。'.repeat(45)}`,
      assistant: `原始助手第${turnNum}轮回复 RAW_A_${turnNum}：${'逐字对比原始输入输出与解码结果完全一致。'.repeat(65)} RAW_END_${turnNum}`,
    }
  })

  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_t_wide_07_150k',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: blocks60,
    recallTags: blocks60.map((b) => b.recallTag),
    recentTurns: rawRecent8,
  })

  // Full directory-tree zero-side-effect audit for skipDiskSideEffects: true
  // Includes: sibling brain dir (conv-<sib>.json + session_handover_note.md, target has NO note), stale shield-meta, L2 notes (no snapshot yet), & CHECKPOINT <CONTEXT_SUMMARY>
  const snapshotTree = (rootDir) => {
    const entries = []
    const walk = (cur, rel = '') => {
      for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(cur, ent.name)
        const relPath = rel ? `${rel}/${ent.name}` : ent.name
        const st = fs.statSync(full)
        if (ent.isDirectory()) {
          entries.push({ path: relPath, kind: 'dir', mtimeMs: st.mtimeMs })
          walk(full, relPath)
        } else {
          const buf = fs.readFileSync(full)
          const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
          entries.push({ path: relPath, kind: 'file', size: st.size, sha256, mtimeMs: st.mtimeMs })
        }
      }
    }
    walk(rootDir)
    return entries
  }

  const dryDir = path.join(dir, 'dry-run-tree')
  const dryStore = path.join(dryDir, 'dsh')
  const dryWs = path.join(dryDir, 'ws')
  const dryConvId = 'conv-t-wide-07-dry'
  const drySibConvId = 'conv-t-wide-07-sib'
  const drySid = 'session-t-wide-07-dry'
  const dryBrainDir = path.join(dryDir, 'brain', dryConvId)
  const drySibBrainDir = path.join(dryDir, 'brain', drySibConvId)
  const dryTrPath = path.join(dryBrainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(dryWs, { recursive: true })
  fs.mkdirSync(dryBrainDir, { recursive: true })
  fs.mkdirSync(drySibBrainDir, { recursive: true })
  seedStage35L2Store(dryStore, dryWs, buildStage35Full5500L2Lines())
  writeConvBinding(dryStore, dryConvId, drySid, dryWs)
  writeConvBinding(dryStore, drySibConvId, drySid, dryWs)
  fs.writeFileSync(
    path.join(drySibBrainDir, 'session_handover_note.md'),
    '# 兄弟脑目录交接信\n## 🚀 最新进展尾段\n兄弟交接内存读取验证：SIBLING_DRYRUN_MEMORY_ONLY_OK\n',
    'utf8',
  )
  const dryHandoffsDir = path.join(dryStore, 'antigravity-sessions', 'handoffs')
  const staleDryMetaPath = path.join(dryHandoffsDir, 'shield-meta-stale-dryrun.json')
  fs.writeFileSync(staleDryMetaPath, '{"version":1,"stale":true}\n', 'utf8')
  const fortyDaysAgoDry = Math.floor((Date.now() - 40 * 24 * 60 * 60 * 1000) / 1000)
  fs.utimesSync(staleDryMetaPath, fortyDaysAgoDry, fortyDaysAgoDry)
  fs.mkdirSync(path.dirname(dryTrPath), { recursive: true })
  const dryPreLine = JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n检查零副作用\n</USER_REQUEST>' }) + '\n'
  const dryCpLine = JSON.stringify({ step_index: 77, type: 'CHECKPOINT', status: 'DONE', summary: '<CONTEXT_SUMMARY>DRYRUN_CP_SUMMARY_NO_WRITE</CONTEXT_SUMMARY>' }) + '\n'
  fs.writeFileSync(dryTrPath, dryPreLine + dryCpLine, 'utf8')
  const dryCpOff = Buffer.byteLength(dryPreLine, 'utf8')
  writeStagedHandoff(dryStore, dryConvId, {
    version: 1,
    handoffId: 'ho_t_wide_07_dry',
    conversationId: dryConvId,
    dshSessionId: drySid,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: blocks60.slice(0, 6),
    recallTags: blocks60.slice(0, 6).map((b) => b.recallTag),
    recentTurns: rawRecent8.slice(0, 2),
  })

  const beforeDryTree = snapshotTree(dryDir)
  const dryBuiltSib = await builderMod.buildPreInvocationInjection({
    conversationId: dryConvId,
    transcriptPath: dryTrPath,
    artifactDirectoryPath: dryBrainDir,
    workspacePaths: [dryWs],
    cwd: dryWs,
    checkpointIdx: 77,
    checkpointLineStartOffset: dryCpOff,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: dryStore, LOCAL_KB_HOME: dryStore },
  })
  const afterDryTree = snapshotTree(dryDir)
  assert.deepEqual(afterDryTree, beforeDryTree, 'skipDiskSideEffects: true MUST leave the ENTIRE directory tree 100% untouched (0 adds/edits/deletes/mtime changes)!')
  assert.ok(dryBuiltSib.systemMessage.includes('SIBLING_DRYRUN_MEMORY_ONLY_OK'), 'skipDiskSideEffects: true MUST still read sibling handover note into memory for rendering fidelity!')

  // Also verify dryRun vs normal render parity on the 150KB fixture
  const dryBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 77,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const metaPath07 = path.join(storeHome, 'antigravity-sessions', 'handoffs', `shield-meta-${convId}.json`)
  assert.equal(fs.existsSync(metaPath07), false, 'skipDiskSideEffects: true must write ZERO shield-meta files to disk')

  const built = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 77,
    checkpointLineStartOffset: cpOffset,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(dryBuilt.systemMessage, built.systemMessage, 'dryRun render must equal normal render byte-for-byte')
  assert.ok(built.staticShieldBytes >= 135_000 && built.staticShieldBytes <= 185_000, `Expected ~145-155KB wide staticShieldBytes under v1.3.1 dual cap, got ${built.staticShieldBytes}`)
  assert.ok(built.staticShieldChars <= 155_000, `Wide staticShieldChars must stay <= 155,000, got ${built.staticShieldChars}`)
  assert.ok(built.protectedCutoffTurn > 0 && built.protectedCutoffTurn < 300, `150KB fixture must trigger dual byte cap (cutoff in 1..299), got ${built.protectedCutoffTurn}`)
  assert.ok(built.skeletonStepCount >= 4, `150KB skeleton must span >=4 frames, got ${built.skeletonStepCount}`)
  assert.equal(built.sec3StepOffset, built.skeletonStepCount, 'Structured sec3StepOffset must equal skeletonStepCount')
  assert.ok(built.systemMessages.length >= built.skeletonStepCount + 1)
  for (let i = 0; i < built.systemMessages.length; i++) {
    assert.ok(Buffer.byteLength(built.systemMessages[i], 'utf8') <= 40_000, `Frame #${i} exceeded 40,000B: ${Buffer.byteLength(built.systemMessages[i], 'utf8')}`)
  }
  // Exact skeleton reassembly check + verbatim protected zone + zero-drop ancient zone
  assert.equal(built.systemMessages.slice(0, built.skeletonStepCount).join(''), built.staticSystemMessage, 'Joining skeleton steps must equal staticSystemMessage byte-for-byte')
  assert.equal(built.staticSystemMessage.includes('[Era-Idx'), false, 'Wide shield must NEVER emit [Era-Idx')
  for (let i = 0; i < 60; i++) {
    const f = i * 5 + 1
    const t = f + 4
    assert.ok(built.staticSystemMessage.includes(`WIDE150K_CH_${i + 1}_OK`), `All 60 blocks must preserve companion tail anchor (missing #${i + 1})`)
    assert.ok(built.staticSystemMessage.includes(`@span:S${f * 10}-${t * 10}`), `All 60 @span anchors must survive (missing #${i + 1})`)
    if (t > built.protectedCutoffTurn) {
      assert.ok(built.staticSystemMessage.includes(blocks60[i].text), `Protected block #${i + 1} (${f}..${t} > cutoff ${built.protectedCutoffTurn}) must survive 100% verbatim!`)
    } else {
      assert.ok(built.staticSystemMessage.includes(`[Compact turns:${f}..${t}`), `Ancient block #${i + 1} (${f}..${t}) must never be dropped!`)
    }
  }
  // Direct raw user/assistant comparison against decoded ## 3 steps (NOT just renderedBlocks!)
  const expectedRawSec3Joined = rawRecent8
    .map((t) => `### Turn #${t.turn} (${t.ts})\n**User**:\n${t.user}\n\n**Assistant**:\n${t.assistant}`)
    .join(sep)
  const decodedSec3 = builderMod.decodeSection3MultiSteps(built.systemMessages.slice(built.sec3StepOffset))
  assert.equal(decodedSec3, expectedRawSec3Joined, 'Decoded ## 3 steps MUST equal raw original user/assistant turns byte-for-byte with zero crowding!')

  // (2) Fuse boundary regression: >24,000c single message fuse AND >153,600B elastic ## 3 sealedOverflowMaxTurn
  const giantMsgTurn = [{
    turn: 501,
    ts: '2026-12-06T14:30:00Z',
    user: `FUSE_U_HEAD_${'甲'.repeat(25_500)}_FUSE_U_TAIL`,
    assistant: `FUSE_A_HEAD_${'乙'.repeat(25_500)}_FUSE_A_TAIL`,
  }]
  const fusedSingle = builderMod.buildUnifiedElasticSection3(giantMsgTurn)
  assert.ok(fusedSingle.turns[0].user.length <= 24_000, `Single user msg fuse must cap <= 24,000c, got ${fusedSingle.turns[0].user.length}`)
  assert.ok(fusedSingle.turns[0].assistant.length <= 24_000, `Single assistant msg fuse must cap <= 24,000c, got ${fusedSingle.turns[0].assistant.length}`)
  assert.ok(fusedSingle.turns[0].user.includes('FUSE_U_HEAD_') && fusedSingle.turns[0].user.includes('_FUSE_U_TAIL'), '24k fuse must preserve head+tail via trimLineAlignedHeadTail')
  assert.ok(fusedSingle.turns[0].assistant.includes('FUSE_A_HEAD_') && fusedSingle.turns[0].assistant.includes('_FUSE_A_TAIL'))

  const overflow24 = Array.from({ length: 24 }, (_, i) => ({
    turn: i + 1,
    user: `OV_U_${i + 1}_${'丙'.repeat(1600)}`,
    assistant: `OV_A_${i + 1}_${'丁'.repeat(1600)}`,
  }))
  const overSec3 = builderMod.buildUnifiedElasticSection3(overflow24)
  assert.ok(overSec3.bytes <= 153_600 && overSec3.sealedOverflowMaxTurn > 0 && overSec3.turns.length >= 8)
  for (let t = 17; t <= 24; t++) {
    assert.ok(overSec3.text.includes(`### Turn #${t}`), `Newest 8 turns (Turn #${t}) must survive 153.6KB overflow`)
  }

  // (3) buildSafeInjectSteps / buildSafeInjectStepsWithMeta edge fixes:
  // (3a) !elasticSec3Res?.text && finalMsg > 40KB splits finalMsg (NOT skeletonMsg!)
  const bigFinalOnly = `HEAD_LINE\n${'FINAL_ONLY_PAYLOAD_LINE_'.repeat(2200)}\nTAIL_FINAL_ONLY_OK`
  assert.ok(Buffer.byteLength(bigFinalOnly, 'utf8') > 40_000)
  const noSec3Meta = builderMod.buildSafeInjectStepsWithMeta(bigFinalOnly, 'STALE_SHORT_SKELETON', { text: '' })
  assert.ok(noSec3Meta.steps.length >= 2 && noSec3Meta.skeletonStepCount === noSec3Meta.steps.length && noSec3Meta.sec3StepOffset === null)
  assert.ok(noSec3Meta.steps.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.equal(noSec3Meta.steps.join(''), bigFinalOnly, 'No-sec3 oversized finalMsg MUST split finalMsg verbatim, NOT skeletonMsg!')
  assert.ok(noSec3Meta.steps.join('').includes('TAIL_FINAL_ONLY_OK') && !noSec3Meta.steps.join('').includes('STALE_SHORT_SKELETON'))

  // (3b) Multi-step skeleton (4 steps) + single-step small sec3 (1 step) -> exact structural skeletonStepCount & sec3StepOffset
  const skel140k = Array.from({ length: 1400 }, (_, i) => `SKEL_WIDE_ROW_${String(i).padStart(4, '0')}_${'填充正文块'.repeat(5)}`).join('\n')
  assert.ok(Buffer.byteLength(skel140k, 'utf8') > 125_000)
  const smallSec3 = builderMod.buildUnifiedElasticSection3([{ turn: 901, ts: '2026-12-06T14:40:00Z', user: 'SMALL_SEC3_U', assistant: 'SMALL_SEC3_A' }])
  const multiSkelSingleSec3 = builderMod.buildSafeInjectStepsWithMeta(`${skel140k}\n\n${smallSec3.text}`, skel140k, smallSec3)
  assert.ok(multiSkelSingleSec3.skeletonStepCount >= 4)
  assert.equal(multiSkelSingleSec3.sec3StepOffset, multiSkelSingleSec3.skeletonStepCount)
  assert.equal(multiSkelSingleSec3.steps.length, multiSkelSingleSec3.skeletonStepCount + 1)
  assert.ok(multiSkelSingleSec3.steps.every((st) => Buffer.byteLength(st, 'utf8') <= 40_000))
  assert.equal(
    builderMod.decodeSection3MultiSteps(multiSkelSingleSec3.steps.slice(multiSkelSingleSec3.sec3StepOffset)),
    smallSec3.renderedBlocks.join(sep),
  )

  // (3c) Exceeding single-frame hard cap -> buildSafeInjectSteps returns [] fail-closed
  const failClosedMeta = builderMod.buildSafeInjectStepsWithMeta(`S\n\n${smallSec3.text}`, 'S', smallSec3, { targetBytes: 80 })
  assert.deepEqual(failClosedMeta, { steps: [], skeletonStepCount: 0, sec3StepOffset: null })
  assert.deepEqual(builderMod.buildSafeInjectSteps(`S\n\n${smallSec3.text}`, 'S', smallSec3, { targetBytes: 80 }), [])

  // (3d) Child-process hook-pre-invocation E2E on 150KB wide shield -> emits multi-step injectSteps with 0 metadata & every step <= 40,000B!
  const pluginData07 = path.join(dir, 'pdata07')
  const runHook07 = runPreInvocation({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    lastUserInput: '验收 150KB 宽幅多段护盾子进程输出',
    workspacePaths: [ws],
  }, { storeHome, pluginData: pluginData07 })
  assert.ok(Array.isArray(runHook07.json?.injectSteps) && runHook07.json.injectSteps.length >= 5, `Expected >=5 injectSteps for 150KB shield, got ${runHook07.json?.injectSteps?.length}`)
  for (let i = 0; i < runHook07.json.injectSteps.length; i++) {
    const st = runHook07.json.injectSteps[i]
    assert.deepEqual(Object.keys(st.systemMessage), ['systemMessage'])
    assert.ok(Buffer.byteLength(st.systemMessage.systemMessage, 'utf8') <= 40_000)
  }
})

// ============================================================================
// SPEC-CANDIDATE-C-WIDE-SHIELD v1.3.1: Dual Dynamic Protected Window,
// Decoupled Ancient Soft Cap & 185KB/155Kc Ceiling (T-WIDE-08 .. T-WIDE-10)
// ============================================================================

test('50. T-WIDE-08: Dual dynamic protected window (empty/sparse 750t/high-density ZH >100KB/pure-ASCII >75Kc&&<100KB/jumbo >100KB >=1 chapter/prebakedL1 kept+unpacked dedup) & real MCP linkage', async () => {
  const dir = path.join(tmpRoot, 't-wide-08')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Shared exported constants sanity
  assert.equal(builderMod.PROTECTED_MAIN_WINDOW_TURNS, 600)
  assert.equal(builderMod.PROTECTED_MAIN_WINDOW_MAX_UTF8_BYTES, 100_000)
  assert.equal(builderMod.PROTECTED_MAIN_WINDOW_MAX_CHARS, 75_000)
  assert.equal(builderMod.PROTECTED_BLOCK_OVERHEAD_BYTES, 140)
  assert.equal(builderMod.PROTECTED_BLOCK_OVERHEAD_CHARS, 120)
  assert.equal(builderMod.ANCIENT_UNMERGED_SOFT_CAP_BYTES, 40_000)
  assert.equal(builderMod.ANCIENT_UNMERGED_SOFT_CAP_CHARS, 30_000)
  assert.equal(builderMod.ERA_MIN_GRANULARITY_TURNS, 10)
  assert.equal(builderMod.ERA_MIN_GRANULARITY_SPANS, 3)

  // (1) Empty input -> 0; empty renderSection1Hierarchical -> protectedCutoffTurn: 0
  assert.equal(builderMod.computeDualProtectedCutoffTurn({ currentTurn: 0, items: [] }), 0)
  assert.equal(builderMod.computeDualProtectedCutoffTurn(), 0)
  assert.equal(
    builderMod.renderSection1Hierarchical({ renderedBlocks: [], budgetBytes: 185_000, budgetChars: 155_000 }).protectedCutoffTurn,
    0,
  )

  // (2) Sparse 750 turns (<100KB / <75Kc) -> 600-turn cap dominates (cutoff === 150)
  const sparse75 = Array.from({ length: 75 }, (_, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    summary: `稀疏摘要第${i + 1}章：短文本记录。`,
  }))
  assert.equal(
    builderMod.computeDualProtectedCutoffTurn({ currentTurn: 750, items: sparse75 }),
    150,
    'Sparse 750-turn session (<100KB & <75Kc) MUST be governed by 600-turn cap (cutoff=150)',
  )

  // (3) High-density Chinese 500 turns (>100KB && <75Kc) -> byte cap triggers cutoff > 0 + Hint + real MCP PASS/FAIL
  const convZh = 'conv-t-wide-08-zh'
  const sidZh = 'session-t-wide-08-zh'
  const brainZh = path.join(dir, 'brain', convZh)
  const trZh = path.join(brainZh, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convZh, sidZh, ws)
  const cpZh = writeMinimalCheckpointTranscript(trZh, 50)
  const zhBlocks50 = Array.from({ length: 50 }, (_, i) => {
    const f = i * 10 + 1
    const t = f + 9
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const summary = `【工程】中文高密双维压测第${i + 1}章（T${f}..${t}）：${'高密工程决策记录、状态机不变量核验与多端字节对齐。'.repeat(42)}；【陪伴/互动】ZH_DUAL_CH_${i + 1}_OK`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~4k',
      topics: ['dual-zh'],
      origin: 'main',
      recallTag: tag,
      summary,
      text: `[Compact turns:${f}..${t} tok:~4k topics:dual-zh origin:main] ${summary} ${tag}`,
    }
  })
  const zhTotalBytes = zhBlocks50.reduce((s, b) => s + Buffer.byteLength(b.summary, 'utf8') + 140, 0)
  const zhTotalChars = zhBlocks50.reduce((s, b) => s + b.summary.length + 120, 0)
  assert.ok(zhTotalBytes > 150_000 && zhTotalChars < 72_000, `ZH fixture must exceed 100KB bytes while staying <75Kc chars (got ${zhTotalBytes}B / ${zhTotalChars}c)`)

  const zhSpans50 = zhBlocks50.map((b, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    turns: b.turns,
    topics: ['dual-zh'],
    summary: b.summary,
    origin: 'main',
    isCoarseChapter: true,
    updatedAt: 2000 + i,
  }))
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convZh}.json`),
    JSON.stringify({ version: 1, conversationId: convZh, dshSessionId: sidZh, commitNow: false, updatedAt: 3000, spans: zhSpans50, coarseChapters: zhSpans50 }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convZh, {
    version: 1,
    handoffId: 'ho_w08_zh',
    conversationId: convZh,
    dshSessionId: sidZh,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: zhBlocks50.map(({ summary: _s, ...rest }) => rest),
    recallTags: zhBlocks50.map((b) => b.recallTag),
    recentTurns: [{ turn: 500, ts: '2026-12-06T16:00:00Z', user: 'u500', assistant: 'a500' }],
  })

  const builtZh = await builderMod.buildPreInvocationInjection({
    conversationId: convZh,
    transcriptPath: trZh,
    artifactDirectoryPath: brainZh,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 50,
    checkpointLineStartOffset: cpZh,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(builtZh.protectedCutoffTurn > 100 && builtZh.protectedCutoffTurn < 500, `High-density ZH 500t must trigger byte cutoff > 100, got ${builtZh.protectedCutoffTurn}`)
  assert.ok(builtZh.staticShieldBytes <= 185_000 && builtZh.staticShieldChars <= 155_000)
  for (let i = 0; i < 50; i++) {
    const t = i * 10 + 10
    if (t > builtZh.protectedCutoffTurn) {
      assert.ok(builtZh.staticSystemMessage.includes(zhBlocks50[i].summary), `Protected ZH chapter #${i + 1} (to=${t} > ${builtZh.protectedCutoffTurn}) must render 100% verbatim!`)
    }
  }
  const zhHintM = /\[Era归并提示\]\s*保护圈（<=600 轮且 <=100KB）[^\n]*from_turn:\s*(\d+),\s*to_turn:\s*(\d+)/.exec(builtZh.staticSystemMessage)
  assert.ok(zhHintM, `Expected dual-window [Era归并提示] in high-density ZH 500t shield:\n${builtZh.staticSystemMessage.slice(0, 2000)}`)
  assert.ok(Number(zhHintM[2]) <= builtZh.protectedCutoffTurn)

  // (4) Pure ASCII high-density 500 turns (>75Kc && <100KB) -> char cap triggers cutoff > 0 + Hint + real MCP PASS/FAIL
  const convAscii = 'conv-t-wide-08-ascii'
  const sidAscii = 'session-t-wide-08-ascii'
  const brainAscii = path.join(dir, 'brain', convAscii)
  const trAscii = path.join(brainAscii, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convAscii, sidAscii, ws)
  const cpAscii = writeMinimalCheckpointTranscript(trAscii, 55)
  const asciiBlocks50 = Array.from({ length: 50 }, (_, i) => {
    const f = i * 10 + 1
    const t = f + 9
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const prefix = `ASCII_CH_${String(i + 1).padStart(2, '0')}_T${f}_${t}: `
    const suffix = ` ASCII_END_${i + 1}_OK`
    const fillLen = 1800 - prefix.length - suffix.length
    const summary = `${prefix}${'pkg/core/stage_verify_dual_char_budget_node_path_'.repeat(Math.ceil(fillLen / 49)).slice(0, fillLen)}${suffix}`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3k',
      topics: ['dual-ascii'],
      origin: 'main',
      recallTag: tag,
      summary,
      text: `[Compact turns:${f}..${t} tok:~3k topics:dual-ascii origin:main] ${summary} ${tag}`,
    }
  })
  const asciiTotalBytes = asciiBlocks50.reduce((s, b) => s + Buffer.byteLength(b.summary, 'utf8') + 140, 0)
  const asciiTotalChars = asciiBlocks50.reduce((s, b) => s + b.summary.length + 120, 0)
  assert.ok(asciiTotalBytes < 100_000 && asciiTotalChars > 75_000, `ASCII fixture MUST stay <100KB bytes while exceeding >75Kc chars (got ${asciiTotalBytes}B / ${asciiTotalChars}c)`)

  const asciiSpans50 = asciiBlocks50.map((b, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    turns: b.turns,
    topics: ['dual-ascii'],
    summary: b.summary,
    origin: 'main',
    isCoarseChapter: true,
    updatedAt: 4000 + i,
  }))
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convAscii}.json`),
    JSON.stringify({ version: 1, conversationId: convAscii, dshSessionId: sidAscii, commitNow: false, updatedAt: 5000, spans: asciiSpans50, coarseChapters: asciiSpans50 }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convAscii, {
    version: 1,
    handoffId: 'ho_w08_ascii',
    conversationId: convAscii,
    dshSessionId: sidAscii,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: asciiBlocks50.map(({ summary: _s, ...rest }) => rest),
    recallTags: asciiBlocks50.map((b) => b.recallTag),
    recentTurns: [{ turn: 500, ts: '2026-12-06T16:05:00Z', user: 'u500', assistant: 'a500' }],
  })

  const builtAscii = await builderMod.buildPreInvocationInjection({
    conversationId: convAscii,
    transcriptPath: trAscii,
    artifactDirectoryPath: brainAscii,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 55,
    checkpointLineStartOffset: cpAscii,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(builtAscii.protectedCutoffTurn, 110, `Pure-ASCII 50x1800c fixture must trigger 75Kc char cap at cutoff=110 (39 protected / 11 ancient), got ${builtAscii.protectedCutoffTurn}`)
  for (let i = 0; i < 50; i++) {
    const t = i * 10 + 10
    if (t > builtAscii.protectedCutoffTurn) {
      assert.ok(builtAscii.staticSystemMessage.includes(asciiBlocks50[i].summary), `Protected ASCII chapter #${i + 1} must render 100% verbatim!`)
    }
  }
  const asciiHintM = /\[Era归并提示\][^\n]*from_turn:\s*(\d+),\s*to_turn:\s*(\d+)/.exec(builtAscii.staticSystemMessage)
  assert.ok(asciiHintM, `Pure-ASCII 11 ancient chapters must emit [Era归并提示]:\n${builtAscii.staticSystemMessage.slice(0, 2000)}`)
  assert.equal(Number(asciiHintM[1]), 1)
  assert.equal(Number(asciiHintM[2]), 110)

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    // Real MCP accepts hinted ZH range and rejects cutoff + 1 with COMPACT_E_ERA_PROTECTED_WINDOW
    const zhOk = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: Number(zhHintM[1]), to_turn: Number(zhHintM[2]), topics: ['dual-zh'], summary: '【工程】中文高密双维提示范围真写入通过 | 【陪伴】顺滑闭环' }] },
      { 'antigravity.google/conversation_id': convZh, 'antigravity.google/root_conversation_id': convZh },
    )
    assert.equal(zhOk.isError, false, `Hinted ZH range ${zhHintM[1]}..${zhHintM[2]} MUST pass MCP: ${zhOk.text}`)

    const zhRej = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: 1, to_turn: builtZh.protectedCutoffTurn + 1, summary: 'exceeds dual byte cutoff by 1' }] },
      { 'antigravity.google/conversation_id': convZh, 'antigravity.google/root_conversation_id': convZh },
    )
    assert.equal(zhRej.isError, true)
    assert.match(zhRej.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)
    assert.ok(
      zhRej.text.includes('maxTurns=600') && zhRej.text.includes('maxBytes=100000') && zhRej.text.includes('maxChars=75000') && zhRej.text.includes(`protectedCutoff=${builtZh.protectedCutoffTurn}`),
      `COMPACT_E_ERA_PROTECTED_WINDOW must include dual params & exact cutoff=${builtZh.protectedCutoffTurn}: ${zhRej.text}`,
    )

    // Real MCP accepts hinted ASCII range (1..110) and rejects 1..111 (cutoff + 1)
    const asciiOk = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: Number(asciiHintM[1]), to_turn: Number(asciiHintM[2]), topics: ['dual-ascii'], summary: 'ASCII dual char cap Era merge verified end-to-end.' }] },
      { 'antigravity.google/conversation_id': convAscii, 'antigravity.google/root_conversation_id': convAscii },
    )
    assert.equal(asciiOk.isError, false, `Hinted ASCII range 1..110 MUST pass MCP: ${asciiOk.text}`)

    const asciiRej = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: 1, to_turn: builtAscii.protectedCutoffTurn + 1, summary: 'exceeds dual char cutoff by 1' }] },
      { 'antigravity.google/conversation_id': convAscii, 'antigravity.google/root_conversation_id': convAscii },
    )
    assert.equal(asciiRej.isError, true)
    assert.match(asciiRej.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)
    assert.ok(asciiRej.text.includes(`protectedCutoff=${builtAscii.protectedCutoffTurn}`), `Expected protectedCutoff=110 in MCP error: ${asciiRej.text}`)
  } finally {
    await client.close()
  }

  // (5) Single jumbo chapter > 100KB unconditionally protected (newest >= 1 chapter, zero deadlock, zero truncation)
  const jumboBody = `JUMBO_108KB_HEAD_${'超长巨无霸保护章逐字无损保底验证正文。'.repeat(1900)}_JUMBO_108KB_TAIL`
  assert.ok(Buffer.byteLength(jumboBody, 'utf8') > 105_000)
  const jumboWithEarlier = [
    ...Array.from({ length: 11 }, (_, i) => {
      const f = i * 10 + 1
      const t = f + 9
      const tag = `[recall: @span:S${f}-${t} turns:${f}..${t}]`
      const line = `[Compact turns:${f}..${t} origin:main] 早期普通章 ${i + 1} ${tag}`
      return { block: { level: 'L0', turns: `${f}..${t}`, origin: 'main', recallTag: tag }, isL1: false, line, rawLineWithoutFacet: line, blockTags: [tag] }
    }),
    (() => {
      const tag = '[recall: @span:S111-120 turns:111..120]'
      const line = `[Compact turns:111..120 origin:main] ${jumboBody} ${tag}`
      return { block: { level: 'L0', turns: '111..120', origin: 'main', recallTag: tag }, isL1: false, line, rawLineWithoutFacet: line, blockTags: [tag] }
    })(),
  ]
  assert.equal(
    builderMod.computeDualProtectedCutoffTurn({ currentTurn: 120, items: jumboWithEarlier }),
    110,
    'When newest chapter alone > 100KB, cutoff must be oldestProtectedMinT - 1 = 110 (protecting newest chapter unconditionally)',
  )
  assert.equal(
    builderMod.computeDualProtectedCutoffTurn({ currentTurn: 120, items: [jumboWithEarlier[11]] }),
    0,
    'Single jumbo chapter alone must return 0 without deadlock',
  )
  const jumboRes = builderMod.renderSection1Hierarchical({
    renderedBlocks: jumboWithEarlier,
    budgetBytes: 185_000,
    budgetChars: 155_000,
    currentTurn: 120,
  })
  assert.equal(jumboRes.protectedCutoffTurn, 110)
  assert.ok(jumboRes.text.includes(jumboBody), 'Newest >100KB jumbo chapter MUST render 100% verbatim with zero truncation!')

  // (6) prebakedL1 (kept maxT<=turnCutoff + unpacked turnCutoff<maxT<=effectiveCutoff) global 2-level dedup with zero duplicate turns/@spans/prose
  // currentTurn = 700 -> prelimTurnCutoff = 100; heavy L0 blocks T261..700 (>100KB) push effectiveCutoff > 260!
  const keptL1Line = '[Compact turns:1..80 origin:main] [Epoch L1 1..80] 远古保留L1精华 [recall: @span:S1-80 turns:1..80]'
  const keptL1 = {
    block: { level: 'L1', turns: '1..80', origin: 'main', recallTags: ['[recall: @span:S1-80 turns:1..80]'] },
    isL1: true,
    line: keptL1Line,
    rawLineWithoutFacet: keptL1Line,
    blockTags: ['[recall: @span:S1-80 turns:1..80]'],
  }
  const unpackL1Line = '[Compact turns:70..260 origin:main] [Epoch L1 70..260] 跨下界待解包L1 [recall: @span:S1-80 turns:1..80] [recall: @span:S81-260 turns:81..260]'
  const unpackL1 = {
    block: { level: 'L1', turns: '70..260', origin: 'main', recallTags: ['[recall: @span:S1-80 turns:1..80]', '[recall: @span:S81-260 turns:81..260]'] },
    isL1: true,
    line: unpackL1Line,
    rawLineWithoutFacet: unpackL1Line,
    blockTags: ['[recall: @span:S1-80 turns:1..80]', '[recall: @span:S81-260 turns:81..260]'],
  }
  const heavyRecentL0 = Array.from({ length: 44 }, (_, i) => {
    const f = 261 + i * 10
    const t = f + 9
    const tag = `[recall: @span:S${f}-${t} turns:${f}..${t}]`
    const body = `高密L0第${i + 1}章（T${f}..${t}）：${'推高双维保护圈截断线超过二百六十轮。'.repeat(58)} RECENT_L0_${i + 1}_OK`
    const line = `[Compact turns:${f}..${t} origin:main] ${body} ${tag}`
    return { block: { level: 'L0', turns: `${f}..${t}`, origin: 'main', recallTag: tag }, isL1: false, line, rawLineWithoutFacet: line, blockTags: [tag] }
  })
  const overlapMainSpans = [
    { fromTurn: 70, toTurn: 80, turns: '70..80', topics: ['dup'], summary: 'MUST_NOT_DUPLICATE_KEPT_L1_70_80', origin: 'main', updatedAt: 9001 },
    { fromTurn: 81, toTurn: 170, turns: '81..170', topics: ['unp'], summary: 'UNPACKED_ANCIENT_SPAN_81_170_OK', origin: 'main', updatedAt: 9002 },
    { fromTurn: 171, toTurn: 260, turns: '171..260', topics: ['unp'], summary: 'UNPACKED_ANCIENT_SPAN_171_260_OK', origin: 'main', updatedAt: 9003 },
  ]
  const l1DualRes = builderMod.renderSection1Hierarchical({
    renderedBlocks: [keptL1, unpackL1, ...heavyRecentL0],
    mainSpansList: overlapMainSpans,
    budgetBytes: 185_000,
    budgetChars: 155_000,
    currentTurn: 700,
  })
  assert.ok(l1DualRes.protectedCutoffTurn > 260, `Expected dual effectiveCutoff > 260 (so turnCutoff 100 < unpackL1 260 <= effectiveCutoff), got ${l1DualRes.protectedCutoffTurn}`)
  assert.ok(l1DualRes.text.includes('远古保留L1精华'), 'keptPrebakedL1 (maxT=80 <= turnCutoff=100) must survive intact')
  assert.equal(l1DualRes.text.includes('MUST_NOT_DUPLICATE_KEPT_L1_70_80'), false, 'Overlap mainSpan 70..80 already covered by keptL1 MUST NOT be emitted')
  assert.ok(l1DualRes.text.includes('UNPACKED_ANCIENT_SPAN_81_170_OK') && l1DualRes.text.includes('UNPACKED_ANCIENT_SPAN_171_260_OK'), 'Unpacked non-overlapping spans 81..260 must appear')
  const countMatches = (str, re) => (str.match(re) || []).length
  assert.equal(countMatches(l1DualRes.text, /@span:S1-80\b/g), 1, '@span:S1-80 must appear EXACTLY once across keptL1 + unpacked blocks')
  assert.equal(countMatches(l1DualRes.text, /@span:S81-260\b/g), 1, '@span:S81-260 must appear EXACTLY once')
})

test('51. T-WIDE-09: 930-turn ~320KB unmerged stress + 15x3600B Era stress (zero Phase 4 E4/E5 degradation) & exact 185,000 vs 185,001 boundary', async () => {
  const dir = path.join(tmpRoot, 't-wide-09')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  seedStage35L2Store(storeHome, ws, buildStage35Full5500L2Lines())
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Shared ~11.2KB handover note (pure Chinese ~3.8Kc so it stays well under 7,000c while expanding >=10,000B in Phase 3!)
  const build10KBHandover = (tailMarker) => [
    '# 主工程室主线交接文档（11KB 压测）',
    '## 🔒 核心铁律',
    '1. 铁律一：绝不擅自重启生产服务，写测异模，全量冷备可回退。',
    '2. 铁律二：双维保护圈内逐字无损直出，远古精装卷零渲染端截断。',
    '## 📋 进行中待办清单',
    ...Array.from({ length: 16 }, (_, idx) => `- [ ] 第${idx + 1}项关键推进任务：${'保持架构契约守恒与三端同源快照对齐，确保零退化与零静默降级，覆盖边界回归测试。'.repeat(6)} TODO_ITEM_${idx + 1}_OK`),
    '## 🚀 最新进展尾段',
    `关键尾段存活锚点：${tailMarker}`,
  ].join('\n')
  const handover10kA = build10KBHandover('T930_UNMERGED_TAIL_OK')
  assert.ok(Buffer.byteLength(handover10kA, 'utf8') >= 10_000, `Expected >=10KB handover note, got ${Buffer.byteLength(handover10kA, 'utf8')}B`)

  // --- Scenario A: ~320KB unmerged 930-turn fixture + 10.5KB handover + full 5.5KB L2 ---
  const convA = 'conv-t-wide-09-a'
  const sidA = 'session-t-wide-09-a'
  const brainA = path.join(dir, 'brain', convA)
  const trA = path.join(brainA, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(brainA, { recursive: true })
  writeConvBinding(storeHome, convA, sidA, ws)
  const cpA = writeMinimalCheckpointTranscript(trA, 930)
  fs.writeFileSync(path.join(brainA, 'session_handover_note.md'), handover10kA, 'utf8')

  const blocks186 = Array.from({ length: 186 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const body = `【工程】930轮主工程室第${i + 1}章（T${f}..${t}）：${'记录架构决策、代码路径锚点、回归测试结果与并发状态收敛细节。'.repeat(18)}；【陪伴/互动】S930_CH_${i + 1}_OK`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~3.5k',
      topics: ['room-a'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~3.5k topics:room-a origin:main] ${body} ${tag}`,
    }
  })
  const rawBytesA = blocks186.reduce((s, b) => s + Buffer.byteLength(b.text, 'utf8'), 0)
  assert.ok(rawBytesA >= 310_000, `Scenario A fixture must be ~320KB raw, got ${rawBytesA}B`)

  writeStagedHandoff(storeHome, convA, {
    version: 1,
    handoffId: 'ho_w09_a',
    conversationId: convA,
    dshSessionId: sidA,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: blocks186,
    recallTags: blocks186.map((b) => b.recallTag),
    recentTurns: [{ turn: 930, ts: '2026-12-06T16:20:00Z', user: 'u930', assistant: 'a930' }],
  })

  const builtA = await builderMod.buildPreInvocationInjection({
    conversationId: convA,
    transcriptPath: trA,
    artifactDirectoryPath: brainA,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 930,
    checkpointLineStartOffset: cpA,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(builtA.staticShieldBytes <= 185_000, `Scenario A staticShieldBytes=${builtA.staticShieldBytes} > 185,000`)
  assert.ok(builtA.staticShieldChars <= 155_000, `Scenario A staticShieldChars=${builtA.staticShieldChars} > 155,000`)
  assert.equal(builtA.phase4Triggered, false, `Scenario A (~320KB unmerged 930t) MUST NOT trigger Phase 4 E4/E5 degradation (got ${builtA.staticShieldBytes}B)!`)
  assert.ok(builtA.protectedCutoffTurn > 330, `Expected dual cutoff > 330 (930-600), got ${builtA.protectedCutoffTurn}`)
  assert.equal(builtA.staticSystemMessage.includes('[Era-Idx'), false, 'Scenario A must NEVER emit [Era-Idx')
  for (let i = 0; i < builtA.systemMessages.length; i++) {
    assert.ok(Buffer.byteLength(builtA.systemMessages[i], 'utf8') <= 40_000, `Scenario A frame #${i} exceeded 40,000B`)
  }
  const sec15RawA = (builtA.staticSystemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''
  const sec15FullA = `## 1.5 ${sec15RawA}`
  assert.ok(Buffer.byteLength(sec15FullA, 'utf8') >= 10_000, `Scenario A ## 1.5 MUST expand >= 10,000B (got ${Buffer.byteLength(sec15FullA, 'utf8')}B, NOT emergency 3,200B!)`)
  assert.ok(sec15FullA.includes('T930_UNMERGED_TAIL_OK'))
  assert.ok(builtA.staticSystemMessage.includes('note:n_20260101_demo01'), 'Scenario A must keep [PIN] crown note')
  for (let i = 1; i <= 35; i++) {
    assert.ok(builtA.staticSystemMessage.includes(`FACT_ITEM_${i}_OK`), `Scenario A MUST preserve all 35 L2 [fact] cards with zero E5 degradation (missing #${i})`)
  }
  for (let i = 0; i < 186; i++) {
    const f = i * 5 + 1
    const t = f + 4
    assert.ok(builtA.staticSystemMessage.includes(`@span:S${f * 10}-${t * 10}`), `Scenario A must preserve 100% @span anchors (missing #${i + 1})`)
    if (t > builtA.protectedCutoffTurn) {
      assert.ok(builtA.staticSystemMessage.includes(blocks186[i].text), `Scenario A protected block #${i + 1} (${f}..${t}) must render 100% verbatim!`)
    }
  }

  // --- Scenario B: ~95KB protected zone (T301..900) + 15 x 3,600B ancient Eras (T1..300) + 10.5KB handover + full L2 ---
  const convB = 'conv-t-wide-09-b'
  const sidB = 'session-t-wide-09-b'
  const brainB = path.join(dir, 'brain', convB)
  const trB = path.join(brainB, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(brainB, { recursive: true })
  writeConvBinding(storeHome, convB, sidB, ws)
  const cpB = writeMinimalCheckpointTranscript(trB, 900)
  fs.writeFileSync(path.join(brainB, 'session_handover_note.md'), build10KBHandover('T900_ERA15_TAIL_OK'), 'utf8')

  const ancientL0ForEras = Array.from({ length: 60 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~2k',
      topics: ['era15'],
      origin: 'main',
      recallTag: tag,
      text: `[Compact turns:${f}..${t} tok:~2k topics:era15 origin:main] 远古原章 ${i + 1} ${tag}`,
    }
  })
  const protected40 = Array.from({ length: 40 }, (_, i) => {
    const f = 301 + i * 15
    const t = f + 14
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const body = `【工程】保护区精装第${i + 1}章（T${f}..${t}）：${'验证九十五千字节保护区与十五卷远古精装共存零降级。'.repeat(30)}；【陪伴/互动】PROT95K_CH_${i + 1}_OK`
    return {
      level: 'L0',
      turns: `${f}..${t}`,
      approxTokensTag: '~4k',
      topics: ['prot95k'],
      origin: 'main',
      recallTag: tag,
      summary: body,
      text: `[Compact turns:${f}..${t} tok:~4k topics:prot95k origin:main] ${body} ${tag}`,
    }
  })
  const protBytesB = protected40.reduce((s, b) => s + Buffer.byteLength(b.summary, 'utf8') + 140, 0)
  assert.ok(protBytesB >= 88_000 && protBytesB <= 99_500, `Scenario B protected zone should be ~95KB (<=100KB), got ${protBytesB}B`)

  const eras15 = Array.from({ length: 15 }, (_, i) => {
    const f = i * 20 + 1
    const t = f + 19
    const summary = `【工程】精装远古卷#${i + 1}（T${f}..${t}）：${'完整承载高密工程里程碑、文件行号锚点、失败排障路径与契约决议。'.repeat(37)} | 【陪伴/互动】并肩复盘第${i + 1}卷全量记忆 ERA15_VOL_${i + 1}_VERBATIM_OK`
    assert.ok(Buffer.byteLength(summary, 'utf8') >= 3_400 && Buffer.byteLength(summary, 'utf8') <= 3_600, `Era #${i + 1} size should be ~3550B, got ${Buffer.byteLength(summary, 'utf8')}B`)
    return {
      id: `era_${f}_${t}`,
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['era15'],
      summary,
      approxTokensTag: '~18k',
      updatedAt: 9000 + i,
    }
  })
  const spansB = [
    ...ancientL0ForEras.map((b, i) => ({ fromTurn: i * 5 + 1, toTurn: i * 5 + 5, turns: b.turns, topics: ['era15'], summary: `远古原章 ${i + 1}`, origin: 'main', isCoarseChapter: true, updatedAt: 5000 + i })),
    ...protected40.map((b, i) => ({ fromTurn: 301 + i * 15, toTurn: 301 + i * 15 + 14, turns: b.turns, topics: ['prot95k'], summary: b.summary, origin: 'main', isCoarseChapter: true, updatedAt: 6000 + i })),
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convB}.json`),
    JSON.stringify({ version: 1, conversationId: convB, dshSessionId: sidB, commitNow: false, updatedAt: 9500, spans: spansB, coarseChapters: spansB, eraChapters: eras15 }, null, 2),
    'utf8',
  )
  const allBlocksB = [...ancientL0ForEras, ...protected40.map(({ summary: _s, ...rest }) => rest)]
  writeStagedHandoff(storeHome, convB, {
    version: 1,
    handoffId: 'ho_w09_b',
    conversationId: convB,
    dshSessionId: sidB,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: allBlocksB,
    recallTags: allBlocksB.map((b) => b.recallTag),
    recentTurns: [{ turn: 900, ts: '2026-12-06T16:25:00Z', user: 'u900', assistant: 'a900' }],
  })

  const builtB = await builderMod.buildPreInvocationInjection({
    conversationId: convB,
    transcriptPath: trB,
    artifactDirectoryPath: brainB,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 900,
    checkpointLineStartOffset: cpB,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(builtB.protectedCutoffTurn, 300, `Scenario B cutoff must stay 300 (900-600), got ${builtB.protectedCutoffTurn}`)
  assert.ok(builtB.staticShieldBytes <= 185_000 && builtB.staticShieldChars <= 155_000, `Scenario B exceeded ceiling: ${builtB.staticShieldBytes}B / ${builtB.staticShieldChars}c`)
  assert.equal(builtB.phase4Triggered, false, `Scenario B (95KB protected + 15x3600B Eras) MUST NOT trigger Phase 4 E4/E5 degradation (got ${builtB.staticShieldBytes}B)!`)
  for (let i = 0; i < 15; i++) {
    assert.ok(builtB.staticSystemMessage.includes(eras15[i].summary), `Era #${i + 1} MUST render 100% verbatim!`)
  }
  for (let i = 0; i < 40; i++) {
    assert.ok(builtB.staticSystemMessage.includes(protected40[i].summary), `Protected chapter #${i + 1} MUST render 100% verbatim!`)
  }
  const sec15FullB = `## 1.5 ${(builtB.staticSystemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''}`
  assert.ok(Buffer.byteLength(sec15FullB, 'utf8') >= 8_000, `Scenario B ## 1.5 must stay >= 8,000B floor, got ${Buffer.byteLength(sec15FullB, 'utf8')}B`)
  for (let i = 1; i <= 35; i++) {
    assert.ok(builtB.staticSystemMessage.includes(`FACT_ITEM_${i}_OK`), `Scenario B MUST keep all 35 L2 [fact] cards (missing #${i})`)
  }

  // --- Scenario C: Exact 185,000 vs 185,001 boundary test (Phase 4 cliff + zero truncation of protected/Era) ---
  const convC = 'conv-t-wide-09-c'
  const sidC = 'session-t-wide-09-c'
  const brainC = path.join(dir, 'brain', convC)
  const trC = path.join(brainC, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(brainC, { recursive: true })
  writeConvBinding(storeHome, convC, sidC, ws)
  const cpC = writeMinimalCheckpointTranscript(trC, 630)
  fs.writeFileSync(path.join(brainC, 'session_handover_note.md'), build10KBHandover('BOUNDARY_HANDOVER_TAIL_OK'), 'utf8')

  const eraSummaryC = '【工程】边界压测远古精装卷（T1..20）：完整锚定边界验收不变量 | 【陪伴/互动】BOUNDARY_ERA_VERBATIM_OK'
  const ancBlocksC = [
    { level: 'L0', turns: '1..10', approxTokensTag: '~1k', topics: ['bnd'], origin: 'main', recallTag: '[recall: @span:S1-10 turns:1..10]', text: '[Compact turns:1..10 tok:~1k topics:bnd origin:main] 原章1..10 [recall: @span:S1-10 turns:1..10]' },
    { level: 'L0', turns: '11..20', approxTokensTag: '~1k', topics: ['bnd'], origin: 'main', recallTag: '[recall: @span:S11-20 turns:11..20]', text: '[Compact turns:11..20 tok:~1k topics:bnd origin:main] 原章11..20 [recall: @span:S11-20 turns:11..20]' },
  ]
  const eraChapterC = [{ id: 'era_1_20', fromTurn: 1, toTurn: 20, turns: '1..20', topics: ['bnd'], summary: eraSummaryC, approxTokensTag: '~2k', updatedAt: 9900 }]

  // Helper builds exact UTF-8 byte pad using 3-byte CJK + 0..2 ASCII bytes (stays well below 155,000 chars!)
  const makeExactUtf8Pad = (n) => '稳'.repeat(Math.floor(n / 3)) + 'x'.repeat(n % 3)
  const evalBoundary = async (padBytes) => {
    const protBody = `BOUNDARY_PROT_HEAD_${makeExactUtf8Pad(padBytes)}_BOUNDARY_PROT_TAIL_OK`
    const protBlock = {
      level: 'L0',
      turns: '621..630',
      approxTokensTag: '~5k',
      topics: ['bnd'],
      origin: 'main',
      recallTag: '[recall: @span:S621-630 turns:621..630]',
      text: `[Compact turns:621..630 tok:~5k topics:bnd origin:main] ${protBody} [recall: @span:S621-630 turns:621..630]`,
    }
    const spansC = [
      { fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['bnd'], summary: '原章1..10', origin: 'main', isCoarseChapter: true, updatedAt: 9801 },
      { fromTurn: 11, toTurn: 20, turns: '11..20', topics: ['bnd'], summary: '原章11..20', origin: 'main', isCoarseChapter: true, updatedAt: 9802 },
      { fromTurn: 621, toTurn: 630, turns: '621..630', topics: ['bnd'], summary: protBody, origin: 'main', isCoarseChapter: true, updatedAt: 9803 },
    ]
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-${convC}.json`),
      JSON.stringify({ version: 1, conversationId: convC, dshSessionId: sidC, commitNow: false, updatedAt: 9950, spans: spansC, coarseChapters: spansC, eraChapters: eraChapterC }, null, 2),
      'utf8',
    )
    writeStagedHandoff(storeHome, convC, {
      version: 1,
      handoffId: `ho_w09_c_${padBytes}`,
      conversationId: convC,
      dshSessionId: sidC,
      turnCoord: 'dsh',
      createdAt: Date.now(),
      summaryBlocks: [...ancBlocksC, protBlock],
      recallTags: [...ancBlocksC.map((b) => b.recallTag), protBlock.recallTag],
      recentTurns: [{ turn: 630, ts: '2026-12-06T16:30:00Z', user: 'u630', assistant: 'a630' }],
    })
    const res = await builderMod.buildPreInvocationInjection({
      conversationId: convC,
      transcriptPath: trC,
      artifactDirectoryPath: brainC,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 630,
      checkpointLineStartOffset: cpC,
      skipDiskSideEffects: true,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    return { res, protBody }
  }

  // Binary search exact smallest padBytes where phase4Triggered flips from false to true
  let lo = 150_000
  let hi = 185_000
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    const { res } = await evalBoundary(mid)
    if (res.phase4Triggered) hi = mid
    else lo = mid + 1
  }
  const { res: at185000, protBody: bodyAtCap } = await evalBoundary(lo - 1)
  const { res: at185001, protBody: bodyOver1 } = await evalBoundary(lo)

  assert.equal(at185000.staticShieldBytes, 185_000, `Exact boundary pad=${lo - 1} must land on staticShieldBytes === 185,000, got ${at185000.staticShieldBytes}`)
  assert.equal(at185000.phase4Triggered, false, 'staticShieldBytes === 185,000 MUST NOT trigger Phase 4')
  const sec15At185k = `## 1.5 ${(at185000.staticSystemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''}`
  assert.ok(Buffer.byteLength(sec15At185k, 'utf8') > 6_000 && Buffer.byteLength(sec15At185k, 'utf8') <= 8_000, `At 185,000B, ## 1.5 stays at normal Phase 2 floor (>6KB, <=8KB, not emergency 3.2KB), got ${Buffer.byteLength(sec15At185k, 'utf8')}B`)
  assert.ok(at185000.staticSystemMessage.includes('FACT_ITEM_35_OK'), 'At 185,000B, full L2 [fact] stays intact')

  assert.equal(at185001.phase4Triggered, true, 'Crossing 185,001B (+1B) MUST enter Phase 4')
  const sec15Over1 = `## 1.5 ${(at185001.staticSystemMessage.split('\n## 1.5 ')[1] || '').split(/\n\n## (?:2\.|3\.|4\.)/)[0] || ''}`
  assert.ok(Buffer.byteLength(sec15Over1, 'utf8') <= 3_200, `At 185,001B, Phase 4 E4 trims ## 1.5 to <= 3,200B emergency cap, got ${Buffer.byteLength(sec15Over1, 'utf8')}B`)
  assert.ok(at185001.staticSystemMessage.includes(bodyOver1), 'Phase 4 MUST NEVER truncate protected block body!')
  assert.ok(at185001.staticSystemMessage.includes(eraSummaryC), 'Phase 4 MUST NEVER truncate ancient Era summary!')
  assert.ok(at185000.staticSystemMessage.includes(bodyAtCap) && at185000.staticSystemMessage.includes(eraSummaryC))
})

test('52. T-WIDE-10: Three-end 1:1 snapshot convergence (headers + [M/sym/anc] facet tails + [recall] tags + comma multi-interval + tombstones + trailing origin:pending handoffBlocks)', async () => {
  const dir = path.join(tmpRoot, 't-wide-10')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const paths = core.resolvePaths({ dshHome: storeHome })
  fs.mkdirSync(paths.memoryDir, { recursive: true })
  core.writeFileAtomicSync(paths.rpStatePath, JSON.stringify({ globalDefault: false, enabled: {}, disabled: {} }))
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Pure-function prose normalization parity check (headers + facet tails + recall tags + tombstones + comma multi-interval)
  const rawProse = '核心多区间正文核验：三端计重完全一致。'
  const noisyRendered = [
    {
      block: { level: 'L0', turns: '1-5,10-15', origin: 'main' },
      isL1: false,
      line: `[Compact turns:1-5,10-15 tok:~3k topics:sync origin:main] ${rawProse} [M: core.mjs@1,5 | sym: runSync | anc: A1] [recall: @span:S1-15 turns:1-5,10-15]`,
      rawLineWithoutFacet: `[Compact turns:1-5,10-15 tok:~3k topics:sync origin:main] ${rawProse} [recall: @span:S1-15 turns:1-5,10-15]`,
      blockTags: ['[recall: @span:S1-15 turns:1-5,10-15]'],
    },
    {
      block: { level: 'L0', turns: '16..20', origin: 'main' },
      isL1: false,
      line: '[Compact turns:16..20 tok:~1k origin:main] [已并入 turns:16..25 主模型摘要] [recall: @span:S16-20 turns:16..20]',
      rawLineWithoutFacet: '[Compact turns:16..20 tok:~1k origin:main] [已并入 turns:16..25 主模型摘要] [recall: @span:S16-20 turns:16..20]',
      blockTags: ['[recall: @span:S16-20 turns:16..20]'],
    },
  ]
  const cleanMcpItems = [
    { turns: '1-5,10-15', summary: rawProse },
    { fromTurn: 16, toTurn: 20, summary: '[已并入 turns:16..25 主模型摘要]' },
  ]
  assert.equal(
    builderMod.computeDualProtectedCutoffTurn({ currentTurn: 30, items: noisyRendered, maxBytes: 120 }),
    builderMod.computeDualProtectedCutoffTurn({ currentTurn: 30, items: cleanMcpItems, maxBytes: 120 }),
  )

  // Full end-to-end fixture: currentTurn = 510 (<=600 turns so ONLY dual byte cap determines cutoff!)
  // Includes: comma multi-interval 1-5,10-15 + tombstone 16..20 + 46 mainSpans (16..475, ~140KB) + trailing origin:pending (476..495 & 496..510)
  const convId = 'conv-t-wide-10'
  const dshSid = 'session-t-wide-10'
  const brainDir = path.join(dir, 'brain', convId)
  const trPath = path.join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl')
  writeConvBinding(storeHome, convId, dshSid, ws)
  const cpOffset = writeMinimalCheckpointTranscript(trPath, 510)

  const summaryBlocks = [
    {
      level: 'L0',
      turns: '1-5,10-15',
      approxTokensTag: '~3k',
      topics: ['multi'],
      origin: 'main',
      facetLine: '[M: alpha.mjs@1,5 | sym: runMulti | anc: ANC_MULTI]',
      recallTag: '[recall: @span:S1-15 turns:1-5,10-15]',
      text: `[Compact turns:1-5,10-15 tok:~3k topics:multi origin:main] 多区间主块正文：${'跨段合并与包络计算校验。'.repeat(20)} [M: alpha.mjs@1,5 | sym: runMulti | anc: ANC_MULTI] [recall: @span:S1-15 turns:1-5,10-15]`,
    },
    {
      level: 'L0',
      turns: '16..20',
      approxTokensTag: '~1k',
      topics: ['tomb'],
      origin: 'main',
      recallTag: '[recall: @span:S16-20 turns:16..20]',
      text: '[Compact turns:16..20 tok:~1k topics:tomb origin:main] [已并入 turns:16..25 主模型摘要] [recall: @span:S16-20 turns:16..20]',
    },
  ]
  const mainSpans = []
  for (let i = 0; i < 46; i++) {
    const f = 16 + i * 10
    const t = f + 9
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    const facet = `[M: mod_${i + 1}.mjs@${f},${t} | sym: fn_${i + 1} | anc: A_${i + 1}]`
    const prose = `【工程】三端收敛压测第${i + 1}章（T${f}..${t}）：${'逐字节对齐渲染侧、提示侧与服务端双维截断线。'.repeat(42)}；【陪伴/互动】SYNC10_CH_${i + 1}_OK`
    mainSpans.push({
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['sync10'],
      summary: prose,
      origin: 'main',
      isCoarseChapter: true,
      updatedAt: 7000 + i,
    })
    if (i === 0) {
      // Paired with tombstone 16..20 above -> physical block 21..25 completes 16..25
      summaryBlocks.push({
        level: 'L0',
        turns: '21..25',
        approxTokensTag: '~3k',
        topics: ['sync10'],
        origin: 'main',
        facetLine: facet,
        recallTag: tag,
        text: `[Compact turns:21..25 tok:~3k topics:sync10 origin:main] ${prose} ${facet} ${tag}`,
      })
    } else {
      summaryBlocks.push({
        level: 'L0',
        turns: `${f}..${t}`,
        approxTokensTag: '~3k',
        topics: ['sync10'],
        origin: 'main',
        facetLine: facet,
        recallTag: tag,
        text: `[Compact turns:${f}..${t} tok:~3k topics:sync10 origin:main] ${prose} ${facet} ${tag}`,
      })
    }
  }
  const pendingBlocks = [
    {
      level: 'L0',
      turns: '476..495',
      approxTokensTag: '~4k',
      topics: ['pend'],
      origin: 'pending',
      recallTag: '[recall: @span:S4760-4950 turns:476..495]',
      text: `[Compact turns:476..495 tok:~4k topics:pend origin:pending] [待主模型回填 turns:476..495] ${'尾部待回填快照对齐占位内容。'.repeat(25)} [recall: @span:S4760-4950 turns:476..495]`,
    },
    {
      level: 'L0',
      turns: '496..510',
      approxTokensTag: '~4k',
      topics: ['pend'],
      origin: 'pending',
      recallTag: '[recall: @span:S4960-5100 turns:496..510]',
      text: `[Compact turns:496..510 tok:~4k topics:pend origin:pending] [待主模型回填 turns:496..510] ${'最新尾部未索引快照计重对齐。'.repeat(25)} [recall: @span:S4960-5100 turns:496..510]`,
    },
  ]

  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: 8000, spans: mainSpans, coarseChapters: mainSpans }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho_w10_base',
    conversationId: convId,
    dshSessionId: dshSid,
    turnCoord: 'dsh',
    createdAt: Date.now(),
    summaryBlocks: [...summaryBlocks, ...pendingBlocks],
    recallTags: [...summaryBlocks, ...pendingBlocks].map((b) => b.recallTag),
    recentTurns: [{ turn: 510, ts: '2026-12-06T16:40:00Z', user: 'u510', assistant: 'a510' }],
  })

  const builtBase = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 510,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const builderCutoffBase = builtBase.protectedCutoffTurn
  assert.ok(builderCutoffBase >= 115 && builderCutoffBase < 475, `Expected dual cutoff in [115, 474], got ${builderCutoffBase}`)
  const hint10M = /\[Era归并提示\][^\n]*from_turn:\s*(\d+),\s*to_turn:\s*(\d+)/.exec(builtBase.staticSystemMessage)
  assert.ok(hint10M, 'Expected [Era归并提示] on 1:1 convergence fixture')
  assert.ok(Number(hint10M[2]) <= builderCutoffBase)

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    // Probe MCP with to_turn = builderCutoffBase + 1 -> must fail with COMPACT_E_ERA_PROTECTED_WINDOW and exact protectedCutoff === builderCutoffBase!
    const probeBase = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: 16, to_turn: builderCutoffBase + 1, summary: 'probe exact cutoff' }] },
      { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId },
    )
    assert.equal(probeBase.isError, true)
    assert.match(probeBase.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)
    const mcpCutoffM = /protectedCutoff=(\d+)/.exec(probeBase.text)
    assert.ok(mcpCutoffM, `Expected protectedCutoff=N in MCP error: ${probeBase.text}`)
    assert.equal(
      Number(mcpCutoffM[1]),
      builderCutoffBase,
      `handoff-builder (${builderCutoffBase}) and mcp-server (${mcpCutoffM[1]}) MUST converge 1:1 to exact same effectiveCutoff!`,
    )
    assert.ok(probeBase.text.includes('effectiveCurrentTurn=510'), `Expected effectiveCurrentTurn=510 in MCP error: ${probeBase.text}`)

    // Exact boundary write `to_turn === builderCutoffBase` MUST PASS!
    const exactPass = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: 16, to_turn: builderCutoffBase, topics: ['sync10'], summary: '【工程】三端 1:1 收敛精确边界真写入通过 | 【陪伴】零偏差' }] },
      { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId },
    )
    assert.equal(exactPass.isError, false, `Exact boundary era_spans 16..${builderCutoffBase} MUST pass MCP: ${exactPass.text}`)

    // Shift test: append a heavy ~30KB trailing origin:pending handoffBlock (511..520) -> BOTH builderCutoff & mcpCutoff must shift upward identically!
    const heavyPending = {
      level: 'L0',
      turns: '511..520',
      approxTokensTag: '~8k',
      topics: ['pend-heavy'],
      origin: 'pending',
      recallTag: '[recall: @span:S5110-5200 turns:511..520]',
      text: `[Compact turns:511..520 tok:~8k topics:pend-heavy origin:pending] [待主模型回填 turns:511..520] ${'重型尾部待回填区块推动双端截断线同步上移。'.repeat(500)} [recall: @span:S5110-5200 turns:511..520]`,
    }
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho_w10_shifted',
      conversationId: convId,
      dshSessionId: dshSid,
      turnCoord: 'dsh',
      createdAt: Date.now(),
      summaryBlocks: [...summaryBlocks, ...pendingBlocks, heavyPending],
      recallTags: [...summaryBlocks, ...pendingBlocks, heavyPending].map((b) => b.recallTag),
      recentTurns: [{ turn: 520, ts: '2026-12-06T16:45:00Z', user: 'u520', assistant: 'a520' }],
    })
    const builtShifted = await builderMod.buildPreInvocationInjection({
      conversationId: convId,
      transcriptPath: trPath,
      artifactDirectoryPath: brainDir,
      workspacePaths: [ws],
      cwd: ws,
      checkpointIdx: 520,
      checkpointLineStartOffset: cpOffset,
      skipDiskSideEffects: true,
      env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
    })
    const builderCutoffShifted = builtShifted.protectedCutoffTurn
    assert.ok(builderCutoffShifted > builderCutoffBase, `Adding 30KB trailing pending block MUST push builderCutoff higher (${builderCutoffShifted} > ${builderCutoffBase})`)

    const probeShifted = await client.callTool(
      'context_compact',
      { era_spans: [{ from_turn: 16, to_turn: builderCutoffShifted + 1, summary: 'probe shifted cutoff' }] },
      { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId },
    )
    assert.equal(probeShifted.isError, true)
    assert.match(probeShifted.text, /COMPACT_E_ERA_PROTECTED_WINDOW/)
    const mcpShiftedM = /protectedCutoff=(\d+)/.exec(probeShifted.text)
    assert.ok(mcpShiftedM, `Expected protectedCutoff=N in shifted MCP error: ${probeShifted.text}`)
    assert.equal(
      Number(mcpShiftedM[1]),
      builderCutoffShifted,
      `After adding 30KB trailing pending block, builder (${builderCutoffShifted}) and MCP (${mcpShiftedM[1]}) MUST still converge 1:1!`,
    )
    assert.ok(probeShifted.text.includes('effectiveCurrentTurn=520'))
  } finally {
    await client.close()
  }
})


// ============================================================================
// 53. T-DT-01: Three-End Symmetric 1-to-N Virtual Split, Guard 5, Sliced Anchor Fidelity,
//     Water-Filling Protection & MCP Era Boundary + In-Place Handoff Closure
// ============================================================================
test('53. T-DT-01: symmetric 1-to-N split across passthrough/handoff-builder/mcp-server, Guard 5, sliced anchors, Water-Filling & Era alignment', async () => {
  const passthroughMod = await loadOptionalPassthrough()
  const dir = path.join(tmpRoot, 't-dt-01')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  // (1) Guard 1..5 parity across handoff-builder & passthrough
  const mainSpansTwo = [
    { fromTurn: 80, toTurn: 96, turns: '80..96', topics: ['context-compact'], summary: '【工程】完成 Stage 38 底座重构 | 【陪伴】深夜顺手收尾', recallableTokens: 3400, approxTokensTag: '~3.4k' },
    { fromTurn: 97, toTurn: 99, turns: '97..99', topics: ['companion'], summary: '【陪伴】创世卷一核心约定 GENESIS_VOL1_INTACT', pinned: true, recallableTokens: 600, approxTokensTag: '~600' },
  ]
  const turns80to99 = Array.from({ length: 20 }, (_, i) => 80 + i)
  assert.equal(builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'pending' }, mainSpansTwo), true)
  if (passthroughMod) assert.equal(passthroughMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'pending' }, mainSpansTwo), true)
  // Guard 1: L1 & comma turns forbidden
  assert.equal(builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: true, turns: '80..99', origin: 'pending' }, mainSpansTwo), false)
  assert.equal(builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..90,91..99', origin: 'pending' }, mainSpansTwo), false)
  // Guard 2: straddling mainSpan outside parent block forbidden
  assert.equal(
    builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'pending' }, [
      { fromTurn: 75, toTurn: 96, turns: '75..96', summary: 'straddle' },
      { fromTurn: 97, toTurn: 99, turns: '97..99', summary: 'inner' },
    ]),
    false,
  )
  // Guard 3: overlapping mainSpans forbidden
  assert.equal(
    builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'pending' }, [
      { fromTurn: 80, toTurn: 97, turns: '80..97', summary: 'overlap a' },
      { fromTurn: 96, toTurn: 99, turns: '96..99', summary: 'overlap b' },
    ]),
    false,
  )
  // Guard 5 (No-New-Pending): origin:main parent with uncovered tail MUST NOT split into pending!
  const partialMainOnly = [mainSpansTwo[0]]
  assert.equal(builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'main' }, partialMainOnly), false)
  if (passthroughMod) assert.equal(passthroughMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'main' }, partialMainOnly), false)
  // Whereas origin:pending parent with uncovered tail 97..99 DOES split cleanly
  assert.equal(builderMod.canSplitPhysicalBlockByMainSpans(turns80to99, { isL1: false, turns: '80..99', origin: 'pending' }, partialMainOnly), true)

  // (2) handoff-builder expandPhysicalBlocksByMainSpans: sliced tags + idempotency + pending child header
  const rawBlock80to99 = {
    level: 'L0',
    turns: '80..99',
    origin: 'pending',
    topics: ['context-compact'],
    recallableTokens: 4000,
    approxTokensTag: '~4k',
    recallTag: '[recall: @span:S3878-4970 turns:80..99]',
    recallTags: ['[recall: @span:S3878-4970 turns:80..99]'],
    text: '[Compact turns:80..99 tok:~4k origin:pending] [待主模型回填] [recall: @span:S3878-4970 turns:80..99]',
  }
  const expanded = builderMod.expandPhysicalBlocksByMainSpans([rawBlock80to99], mainSpansTwo)
  assert.equal(expanded.length, 2)
  assert.equal(expanded[0].turns, '80..96')
  assert.equal(expanded[0].origin, 'main')
  assert.equal(expanded[0].recallTag, '[recall: @span:S3878-4970 turns:80..96]')
  assert.equal(expanded[1].turns, '97..99')
  assert.equal(expanded[1].origin, 'main')
  assert.equal(expanded[1].pinned, true, 'Optional forward field `pinned` must be preserved on split child')
  assert.equal(expanded[1].recallTag, '[recall: @span:S3878-4970 turns:97..99]')
  // 2nd run is 100% idempotent
  const expandedAgain = builderMod.expandPhysicalBlocksByMainSpans(expanded, mainSpansTwo)
  assert.equal(expandedAgain.length, 2)
  assert.deepEqual(expandedAgain.map((b) => b.turns), ['80..96', '97..99'])
  assert.deepEqual(expandedAgain.map((b) => b.recallableTokens), expanded.map((b) => b.recallableTokens))

  // Partial split on pending parent yields explicit origin:pending child with uncoveredTurnNums
  const expandedPartial = builderMod.expandPhysicalBlocksByMainSpans([rawBlock80to99], partialMainOnly)
  assert.equal(expandedPartial.length, 2)
  assert.equal(expandedPartial[1].origin, 'pending')
  assert.match(expandedPartial[1].text, /^\[Compact turns:97\.\.99[^\]]*origin:pending\]/)
  assert.deepEqual(expandedPartial[1].uncoveredTurnNums, [97, 98, 99])

  // (3) formatCompactNativeRecallTags preserves single sliced turns: & suppresses unbounded same spanId
  const formattedSingleSlice = builderMod.formatCompactNativeRecallTags([
    '[recall: @span:S3878-4970]',
    '[recall: @span:S3878-4970 turns:80..96]',
  ])
  assert.equal(formattedSingleSlice, '[recall: @span:S3878-4970 turns:80..96]')
  const formattedDualSlice = builderMod.formatCompactNativeRecallTags([
    '[recall: @span:S3878-4970]',
    '[recall: @span:S3878-4970 turns:80..96]',
    '[recall: @span:S3878-4970 turns:97..99]',
  ])
  assert.ok(formattedDualSlice.includes('[recall: @span:S3878-4970 turns:80..96]'))
  assert.ok(formattedDualSlice.includes('[recall: @span:S3878-4970 turns:97..99]'))
  assert.equal(/\[recall:\s*@span:S3878-4970\]/.test(formattedDualSlice), false, 'Unbounded parent spanId MUST be suppressed when sliced tags exist')

  // (4) unpackPrebakedL1ToVirtualBlocks binds sibling slices without swallowing each other
  const unpackRes = builderMod.unpackPrebakedL1ToVirtualBlocks(
    [{
      isL1: true,
      line: '[Compact turns:80..99 origin:main] [epoch L1 · turns:80..99] [recall: @span:S3878-4970 turns:80..96] [recall: @span:S3878-4970 turns:97..99]',
      blockTags: ['[recall: @span:S3878-4970 turns:80..96]', '[recall: @span:S3878-4970 turns:97..99]'],
      block: { level: 'L1', turns: '80..99', recallTags: ['[recall: @span:S3878-4970 turns:80..96]', '[recall: @span:S3878-4970 turns:97..99]'] },
    }],
    mainSpansTwo,
    [],
    [],
  )
  assert.equal(unpackRes.virtualBlocks.length, 2)
  assert.ok(unpackRes.virtualBlocks[0].blockTags.includes('[recall: @span:S3878-4970 turns:80..96]'))
  assert.ok(unpackRes.virtualBlocks[1].blockTags.includes('[recall: @span:S3878-4970 turns:97..99]'))
  assert.equal(unpackRes.virtualBlocks[1].block.pinned, true)

  // (5) passthrough.js stageAgyConversationHandoff splits 80..99 symmetrically, emits parserCaps, drops unsplit parent recallTag
  const ptConvId = 'conv-dt01-pt'
  const ptSid = 'sess-dt01-pt'
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${ptConvId}.json`),
    JSON.stringify({ version: 1, conversationId: ptConvId, dshSessionId: ptSid, commitNow: false, updatedAt: 5000, spans: mainSpansTwo, coarseChapters: mainSpansTwo }, null, 2),
    'utf8',
  )
  if (passthroughMod) {
    const ptRes = passthroughMod.stageAgyConversationHandoff({
      conversationId: ptConvId,
      dshSessionId: ptSid,
      cwd: ws,
      stateDir: path.join(storeHome, 'antigravity-sessions'),
      messages: [
        {
          role: 'user',
          source: { kind: 'compact-checkpoint', plugin: 'compact' },
          content: [{ type: 'text', text: '<compacted-summary>\n[Compact turns:80..99 tok:~4k origin:pending] [待主模型回填] [recall: @span:S3878-4970]\n</compacted-summary>' }],
        },
        { role: 'user', content: [{ type: 'text', text: '第100轮新问题' }] },
        { role: 'assistant', content: [{ type: 'text', text: '第100轮新回答' }] },
      ],
    })
    assert.ok(ptRes && Array.isArray(ptRes.summaryBlocks))
    const ptPayload = JSON.parse(fs.readFileSync(path.join(handoffsDir, `handoff-${ptConvId}.json`), 'utf8'))
    assert.deepEqual(ptPayload.parserCaps, ['dual-track-v1'])
    assert.equal(ptPayload.summaryBlocks.length, 2)
    assert.deepEqual(ptPayload.summaryBlocks.map((b) => b.turns), ['80..96', '97..99'])
    assert.ok(ptPayload.recallTags.includes('[recall: @span:S3878-4970 turns:80..96]'))
    assert.ok(ptPayload.recallTags.includes('[recall: @span:S3878-4970 turns:97..99]'))
    assert.equal(ptPayload.recallTags.includes('[recall: @span:S3878-4970]'), false, 'passthrough payload.recallTags must NOT retain unsplit parent tag')
  }

  // (6) Water-Filling in legacy renderSection1Hierarchical protects short Genesis block from jumbo neighbor truncation
  const jumboAncient = {
    isL1: false,
    line: `[Compact turns:1..60 tok:~18k origin:main] ${'超长历史工程明细段落'.repeat(320)} [recall: @span:S1-600 turns:1..60]`,
    rawLineWithoutFacet: `[Compact turns:1..60 tok:~18k origin:main] ${'超长历史工程明细段落'.repeat(320)} [recall: @span:S1-600 turns:1..60]`,
    blockTags: ['[recall: @span:S1-600 turns:1..60]'],
    block: { level: 'L0', turns: '1..60', origin: 'main', recallTag: '[recall: @span:S1-600 turns:1..60]' },
  }
  const shortGenesis = {
    isL1: false,
    line: '[Compact turns:97..99 tok:~600 origin:main] 创世卷一核心短段 GENESIS_SHORT_WATERFILL_INTACT [recall: @span:S3878-4970 turns:97..99]',
    rawLineWithoutFacet: '[Compact turns:97..99 tok:~600 origin:main] 创世卷一核心短段 GENESIS_SHORT_WATERFILL_INTACT [recall: @span:S3878-4970 turns:97..99]',
    blockTags: ['[recall: @span:S3878-4970 turns:97..99]'],
    block: { level: 'L0', turns: '97..99', origin: 'main', recallTag: '[recall: @span:S3878-4970 turns:97..99]' },
  }
  const wfRes = builderMod.renderSection1Hierarchical({
    renderedBlocks: [jumboAncient, shortGenesis],
    eraChaptersList: [],
    mainSpansList: [],
    budgetBytes: 1800,
    budgetChars: 1400,
    allRecallTags: ['[recall: @span:S1-600 turns:1..60]', '[recall: @span:S3878-4970 turns:97..99]'],
    currentTurn: 900,
    protectedCutoffTurn: 300,
  })
  assert.ok(wfRes.text.includes('GENESIS_SHORT_WATERFILL_INTACT'), `Water-Filling MUST preserve short block 100% verbatim:\n${wfRes.text}`)

  // (7) MCP server: era_spans 1..96 passes (80..99 split + L1 1..79 unpacked), straddling L1 fails COMPACT_E_ERA_BOUNDARY,
  //     and spans write splits 80..99 in-place via flatMap + cleans recallTags + idempotent 2nd write!
  const mcpConvId = 'conv-dt01-mcp'
  const mcpSid = 'sess-dt01-mcp'
  writeConvBinding(storeHome, mcpConvId, mcpSid, ws)
  const mcpEvents = buildMultiStageSessionEvents(mcpSid, ws, { stageCount: 2 })
  writeSessionArtifact(storeHome, 'dt01', mcpSid, mcpEvents)

  const mcpSpans = [
    { fromTurn: 1, toTurn: 40, turns: '1..40', topics: ['arch'], summary: '第一段 1..40 摘要', origin: 'main', updatedAt: 1000 },
    { fromTurn: 41, toTurn: 79, turns: '41..79', topics: ['arch'], summary: '第二段 41..79 摘要', origin: 'main', updatedAt: 1001 },
    { fromTurn: 80, toTurn: 96, turns: '80..96', topics: ['context-compact'], summary: '第三段 80..96 摘要', origin: 'main', updatedAt: 1002 },
    { fromTurn: 97, toTurn: 99, turns: '97..99', topics: ['companion'], summary: '创世卷一 97..99 摘要', origin: 'main', updatedAt: 1003 },
    { fromTurn: 100, toTurn: 760, turns: '100..760', topics: ['harness-core'], summary: '近窗 100..760 摘要', origin: 'main', updatedAt: 1004 },
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${mcpConvId}.json`),
    JSON.stringify({ version: 1, conversationId: mcpConvId, dshSessionId: mcpSid, commitNow: false, updatedAt: 1010, spans: mcpSpans, coarseChapters: mcpSpans }, null, 2),
    'utf8',
  )
  const hoPath = writeStagedHandoff(storeHome, mcpConvId, {
    version: 1,
    handoffId: 'ho-dt01-mcp',
    conversationId: mcpConvId,
    dshSessionId: mcpSid,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L1',
        turns: '1..79',
        origin: 'main',
        recallTag: '[recall: @span:S1-790 turns:1..79]',
        text: '[Compact turns:1..79 origin:main] [epoch L1 · turns:1..79] 远古 L1 块 [recall: @span:S1-790 turns:1..79]',
      },
      rawBlock80to99,
      {
        level: 'L0',
        turns: '100..760',
        origin: 'main',
        recallTag: '[recall: @span:S5000-9000 turns:100..760]',
        text: '[Compact turns:100..760 origin:main] 近窗 100..760 摘要 [recall: @span:S5000-9000 turns:100..760]',
      },
    ],
    recallTags: [
      '[recall: @span:S1-790 turns:1..79]',
      '[recall: @span:S3878-4970 turns:80..99]',
      '[recall: @span:S5000-9000 turns:100..760]',
    ],
    recentTurns: [{ turn: 760, user: 'u760', assistant: 'a760' }],
  })

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': mcpConvId, 'antigravity.google/root_conversation_id': mcpConvId }
    // (7a) Straddling inside L1 (1..50 cuts 41..79) MUST fail COMPACT_E_ERA_BOUNDARY!
    const badL1Era = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 50, topics: ['arch'], summary: 'straddles L1 span 41..79' }],
    }, meta)
    assert.equal(badL1Era.isError, true)
    assert.match(badL1Era.text, /COMPACT_E_ERA_BOUNDARY/)

    // (7b) Writing era_1_96 succeeds cleanly because 80..99 expands 1-to-N -> 80..96 + 97..99 AND L1 1..79 expands to 1..40 + 41..79!
    const okEra96 = await client.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 96, topics: ['arch'], summary: '【工程】1..96 合并归档成功 | 【陪伴】无缝边界' }],
    }, meta)
    assert.equal(okEra96.isError, false, `era_spans 1..96 MUST succeed after 1-to-N expansion: ${okEra96.text}`)

    // (7c) Writing spans touching 97..99 upgrades handoff-<convId>.json via flatMap 1-to-N split & cleans recallTags
    const splitWrite = await client.callTool('context_compact', {
      spans: [{ turns: '97..99', topics: ['companion'], summary: '【陪伴】创世卷一 97..99 完整写盘升级', allow_overwrite: true }],
    }, meta)
    assert.equal(splitWrite.isError, false, `spans 97..99 split write failed: ${splitWrite.text}`)
    assert.match(splitWrite.text, /upgraded 1 handoff block\(s\) in-place/)

    const updatedHo = JSON.parse(fs.readFileSync(hoPath, 'utf8'))
    assert.deepEqual(updatedHo.summaryBlocks.map((b) => b.turns), ['1..79', '80..96', '97..99', '100..760'])
    assert.ok(updatedHo.recallTags.includes('[recall: @span:S3878-4970 turns:80..96]'))
    assert.ok(updatedHo.recallTags.includes('[recall: @span:S3878-4970 turns:97..99]'))
    assert.equal(updatedHo.recallTags.includes('[recall: @span:S3878-4970 turns:80..99]'), false, 'Stale unsplit parent tag must be removed from handoff.recallTags')

    // (7d) Re-calling with identical span is 100% idempotent (0 handoff upgrades)
    const idemWrite = await client.callTool('context_compact', {
      spans: [{ turns: '97..99', topics: ['companion'], summary: '【陪伴】创世卷一 97..99 完整写盘升级', allow_overwrite: true }],
    }, meta)
    assert.equal(idemWrite.isError, false)
    assert.doesNotMatch(idemWrite.text, /upgraded \d+ handoff block/)
  } finally {
    await client.close()
  }
})

// ============================================================================
// 54. T-DT-02: Two-Tier Redaction Split, Poison Regex Removal & Cross-Repo RECALL_TAG_RE_SOURCE Parity
// ============================================================================
test('54. T-DT-02: Tier-1/Tier-2 redaction separation, poison regex removal, RECALL_TAG_RE_SOURCE cross-repo parity & mcp-server:4401', async () => {
  const compactIdxPath = path.join(DSH_COMPACT_ROOT, 'lib', 'index.js')
  const [passthroughMod, compactIdxMod] = await Promise.all([
    loadOptionalPassthrough(),
    import(pathToFileURL(compactIdxPath).href),
  ])

  const sampleText = [
    '业务词：SDK-HMAC-SHA256 / UNSIGNED-PAYLOAD / Round-Robin / gateway-router / mode: \'unrestricted\'',
    '防吞句：删除了旧的测试记录后立刻补跑回归，保留后续核心结论。',
    '真凭证：adc-demo-00000001.json / service-account-demo.json / project-00000000-0000-0000-000 / alice@example.com',
  ].join('\n')

  const tier1Fns = [
    ['handoff-builder.sanitizeSensitiveSummaryText', builderMod.sanitizeSensitiveSummaryText],
    ['dsh-context-compact.sanitizeSensitiveSummaryText', compactIdxMod.sanitizeSensitiveSummaryText],
  ]
  if (passthroughMod?.sanitizeReplayText) tier1Fns.push(['passthrough.sanitizeReplayText', passthroughMod.sanitizeReplayText])
  for (const [label, fn] of tier1Fns) {
    const out = fn(sampleText)
    for (const keepWord of ['SDK-HMAC-SHA256', 'UNSIGNED-PAYLOAD', 'Round-Robin', 'gateway-router', '删除了旧的测试记录后立刻补跑回归']) {
      assert.ok(out.includes(keepWord), `${label} MUST NOT alter business/prose phrase "${keepWord}", got:\n${out}`)
    }
    for (const secret of ['adc-demo-00000001.json', 'service-account-demo.json', 'project-00000000-0000-0000-000', 'alice@example.com']) {
      assert.equal(out.includes(secret), false, `${label} MUST redact secret "${secret}"`)
    }
    assert.ok(out.includes('adc-credential-config'))
    assert.ok(out.includes('cloud-project-id'))
    assert.ok(out.includes('redacted-email'))
  }

  for (const [label, fn] of [
    ['handoff-builder.sanitizeCloudSafetyFallbackText', builderMod.sanitizeCloudSafetyFallbackText],
    ['dsh-context-compact.sanitizeCloudSafetyFallbackText', compactIdxMod.sanitizeCloudSafetyFallbackText],
  ]) {
    const t2 = fn(sampleText)
    assert.equal(t2.includes('SDK-HMAC-SHA256'), false, `${label} should soften auth header term`)
    assert.ok(t2.includes('standard-auth'))
    assert.ok(t2.includes('specialized-preset'))
    assert.ok(t2.includes('删除了旧的测试记录后立刻补跑回归，保留后续核心结论。'), `${label} MUST NOT truncate across sentences with poison .*? regex`)
  }

  // Exact character-for-character RECALL_TAG_RE_SOURCE parity across handoff-builder & optional passthrough
  if (passthroughMod?.RECALL_TAG_RE_SOURCE) {
    assert.equal(builderMod.RECALL_TAG_RE_SOURCE, passthroughMod.RECALL_TAG_RE_SOURCE, 'RECALL_TAG_RE_SOURCE must be byte-identical across handoff-builder and passthrough')
  }
  const reA = new RegExp(builderMod.RECALL_TAG_RE_SOURCE, 'gi')
  const reB = new RegExp(passthroughMod?.RECALL_TAG_RE_SOURCE || builderMod.RECALL_TAG_RE_SOURCE, 'gi')
  const tagProbe = [
    '[recall: @span:S10-20+S30-40 turns:1..2,5]',
    '[recall: @span:S1-10 @span:S11-20]',
    '[recall: @turn:12..15]',
    '[recall: @call:tc_abc-1.2]',
    '[recall: @span:...]',
    '[recall: @span:Sabc-def]',
  ].join(' ')
  const matchesA = tagProbe.match(reA) || []
  const matchesB = tagProbe.match(reB) || []
  assert.deepEqual(matchesA, [
    '[recall: @span:S10-20+S30-40 turns:1..2,5]',
    '[recall: @span:S1-10 @span:S11-20]',
    '[recall: @turn:12..15]',
    '[recall: @call:tc_abc-1.2]',
  ])
  assert.deepEqual(matchesB, matchesA, 'Independent RegExp instances must have zero lastIndex cross-talk')

  // Verify mcp-server.mjs in-place upgrade preserves multi-segment +S... & comma turns: recall tag!
  const dir = path.join(tmpRoot, 't-dt-02')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  fs.mkdirSync(ws, { recursive: true })
  const convId = 'conv-dt02-tag'
  const sid = 'sess-dt02-tag'
  writeConvBinding(storeHome, convId, sid, ws)
  writeSessionArtifact(storeHome, 'dt02', sid, buildMultiStageSessionEvents(sid, ws, { stageCount: 1 }))
  const hoPath = writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-dt02',
    conversationId: convId,
    dshSessionId: sid,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    summaryBlocks: [{
      level: 'L0',
      turns: '1..2,5',
      origin: 'pending',
      text: '[Compact turns:1..2,5 origin:pending] [待主模型回填] [recall: @span:S10-20+S30-40 turns:1..2,5]',
    }],
    recallTags: ['[recall: @span:S10-20+S30-40 turns:1..2,5]'],
    recentTurns: [],
  })
  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const res = await client.callTool('context_compact', {
      spans: [{ turns: '1..5', topics: ['context-compact'], summary: '网关路由测试记录删除了旧的测试记录后保留正文 adc-demo-00000001.json' }],
    }, { 'antigravity.google/conversation_id': convId })
    assert.equal(res.isError, false)
    const hoAfter = JSON.parse(fs.readFileSync(hoPath, 'utf8'))
    assert.ok(hoAfter.summaryBlocks[0].text.includes('[recall: @span:S10-20+S30-40 turns:1..2,5]'), 'mcp-server:4401 must preserve +S... and comma turns: tags')
    assert.ok(hoAfter.summaryBlocks[0].text.includes('网关路由测试记录删除了旧的测试记录后保留正文'))
    assert.ok(hoAfter.summaryBlocks[0].text.includes('adc-credential-config'))
    assert.equal(hoAfter.summaryBlocks[0].text.includes('adc-demo-00000001.json'), false)
  } finally {
    await client.close()
  }
})

// ============================================================================
// 55. T-DT-03: Section 3 Dedicated 1-Turn Constant, Post-L8825 Filtering, Legacy 8-Turn Regression,
//     Out-Of-Order Gap Stitching & Zero Fabricated Pending Tail
// ============================================================================
test('55. T-DT-03: DEFAULT_AGY_SEC3_DISPLAY_RECENT_TURNS=1, post-merge filtering, legacy 8-turn parity, out-of-order stitching & zero fake tail', async () => {
  assert.equal(builderMod.DEFAULT_AGY_SEC3_RECENT_TURNS, 8, 'Upstream collection constant MUST remain 8')
  assert.equal(builderMod.DEFAULT_AGY_SEC3_DISPLAY_RECENT_TURNS, 1, 'Dual-track display constant MUST be 1')

  const dir = path.join(tmpRoot, 't-dt-03')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const makeTranscript = (trPath, maxTurn) => {
    const lines = []
    let step = 1
    for (let t = 1; t <= maxTurn; t += 1) {
      lines.push(JSON.stringify({ step_index: step++, type: 'USER_INPUT', content: `<USER_REQUEST>\n第${t}轮用户原话\n</USER_REQUEST>` }))
      lines.push(JSON.stringify({ step_index: step++, type: 'PLANNER_RESPONSE', content: `第${t}轮助手答复` }))
    }
    const cpIdx = step
    lines.push(JSON.stringify({ step_index: cpIdx, type: 'CHECKPOINT', status: 'DONE' }))
    const content = lines.join('\n') + '\n'
    fs.writeFileSync(trPath, content, 'utf8')
    const cpOffset = Buffer.byteLength(lines.slice(0, -1).join('\n') + '\n', 'utf8')
    return { cpIdx, cpOffset }
  }

  const trPath = path.join(dir, 'transcript_full.jsonl')
  const { cpIdx, cpOffset } = makeTranscript(trPath, 100)
  const brainDir = path.join(dir, 'brain')
  fs.mkdirSync(brainDir, { recursive: true })

  const writeSpansFile = (convId, dshSid, spans) => {
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-${convId}.json`),
      JSON.stringify({ version: 1, conversationId: convId, dshSessionId: dshSid, commitNow: false, updatedAt: Date.now(), spans, coarseChapters: spans }, null, 2),
      'utf8',
    )
  }

  // Case A: legacy 8-turn regression (T1..97 covered, T98..100 uncovered -> exactly T93..100 = 8 turns)
  const convLegacy = 'conv-dt03-legacy'
  const sidLegacy = 'sess-dt03-legacy'
  writeConvBinding(storeHome, convLegacy, sidLegacy, ws)
  writeSpansFile(convLegacy, sidLegacy, [
    { fromTurn: 1, toTurn: 97, turns: '1..97', topics: ['arch'], summary: '【工程】1..97 完成 | 【陪伴】进展顺利', origin: 'main' },
  ])
  const legacyRes = await builderMod.buildPreInvocationInjection({
    conversationId: convLegacy,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    shieldMode: 'legacy',
    sec3RecentTurns: 8,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(legacyRes.shieldMode, 'legacy')
  const legacySec3Turns = [...legacyRes.systemMessage.matchAll(/### Turn #(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(legacySec3Turns, [93, 94, 95, 96, 97, 98, 99, 100], 'Legacy mode must keep exact T93..T100 (8 turns)')

  // Case B: dual-track hasFreshHandoff=true with 8 covered turns in rawHandoff.recentTurns (T1..T100 all covered)
  // -> post-L8825 filtering MUST trim ## 3 to strictly 1 turn (T100), while 1B keeps T100 summary intact!
  const convFresh = 'conv-dt03-fresh'
  const sidFresh = 'sess-dt03-fresh'
  writeConvBinding(storeHome, convFresh, sidFresh, ws)
  writeSpansFile(convFresh, sidFresh, [
    { fromTurn: 1, toTurn: 95, turns: '1..95', topics: ['arch'], summary: '【工程】1..95 底座改造完成', origin: 'main' },
    { fromTurn: 96, toTurn: 100, turns: '96..100', topics: ['context-compact'], summary: '【工程】96..100 最终收口 TURN100_SUMMARY_INTACT', origin: 'main' },
  ])
  writeStagedHandoff(storeHome, convFresh, {
    version: 1,
    handoffId: 'ho-dt03-fresh',
    conversationId: convFresh,
    dshSessionId: sidFresh,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    summaryBlocks: [
      { level: 'L0', turns: '1..95', origin: 'main', text: '[Compact turns:1..95 origin:main] 1..95 底座改造完成' },
      { level: 'L0', turns: '96..100', origin: 'main', text: '[Compact turns:96..100 origin:main] 96..100 最终收口 TURN100_SUMMARY_INTACT' },
    ],
    recallTags: [],
    recentTurns: Array.from({ length: 8 }, (_, i) => ({ turn: 93 + i, user: `u${93 + i}`, assistant: `a${93 + i}` })),
  })
  const freshRes = await builderMod.buildPreInvocationInjection({
    conversationId: convFresh,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(freshRes.shieldMode, 'dual-track')
  const freshSec3Turns = [...freshRes.systemMessage.matchAll(/### Turn #(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(freshSec3Turns, [100], 'Dual-track with fresh handoff (8 covered recentTurns) MUST trim ## 3 to strictly [100]')
  assert.ok(freshRes.systemMessage.includes('TURN100_SUMMARY_INTACT'), '## 1 summary covering latest turn 100 MUST stay intact')

  // Case C: dual-track hasFreshHandoff=false (all T1..T100 covered) -> strictly [100]
  const noFreshRes = await builderMod.buildPreInvocationInjection({
    conversationId: convFresh,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    lastConsumedHandoffId: 'ho-dt03-fresh',
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(noFreshRes.shieldMode, 'dual-track')
  const noFreshSec3Turns = [...noFreshRes.systemMessage.matchAll(/### Turn #(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(noFreshSec3Turns, [100], 'Dual-track without fresh handoff MUST keep strictly [100]')

  // Case D: dual-track regular unindexed tail (T1..97 covered, T98..100 uncovered)
  // -> T98..100 verbatim in ## 3, ZERO fabricated T98..99 origin:pending in 1B!
  const convTail = 'conv-dt03-tail'
  const sidTail = 'sess-dt03-tail'
  writeConvBinding(storeHome, convTail, sidTail, ws)
  writeSpansFile(convTail, sidTail, [
    { fromTurn: 1, toTurn: 97, turns: '1..97', topics: ['arch'], summary: '【工程】1..97 已完成索引', origin: 'main' },
  ])
  writeStagedHandoff(storeHome, convTail, {
    version: 1,
    handoffId: 'ho-dt03-tail',
    conversationId: convTail,
    dshSessionId: sidTail,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..97', origin: 'main', text: '[Compact turns:1..97 origin:main] 1..97 已完成索引' }],
    recallTags: [],
    recentTurns: Array.from({ length: 8 }, (_, i) => ({ turn: 93 + i, user: `u${93 + i}`, assistant: `a${93 + i}` })),
  })
  const tailRes = await builderMod.buildPreInvocationInjection({
    conversationId: convTail,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const tailSec3Turns = [...tailRes.systemMessage.matchAll(/### Turn #(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(tailSec3Turns, [97, 98, 99, 100], 'Unindexed tail 98..100 + newest 1 covered 97 stay verbatim in ## 3')
  assert.equal(/turns:98\.\.99[^\]]*origin:pending/i.test(tailRes.staticSystemMessage), false, 'MUST NOT fabricate origin:pending 98..99 in 1B for active tail in ## 3')

  // Case E: out-of-order unindexed gap (T1..90 covered, T91 uncovered, T92..100 covered)
  // -> ## 3 keeps T91 & T100, and ## 1 stitches T92..99 completely (zero missing turns)!
  const convOao = 'conv-dt03-ooo'
  const sidOao = 'sess-dt03-ooo'
  writeConvBinding(storeHome, convOao, sidOao, ws)
  writeSpansFile(convOao, sidOao, [
    { fromTurn: 1, toTurn: 90, turns: '1..90', topics: ['arch'], summary: '【工程】1..90 完成', origin: 'main' },
    { fromTurn: 92, toTurn: 100, turns: '92..100', topics: ['arch'], summary: '【工程】92..100 乱序已索引 STITCHED_92_100', origin: 'main' },
  ])
  const oooRes = await builderMod.buildPreInvocationInjection({
    conversationId: convOao,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: cpIdx,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  const oooSec3Turns = [...oooRes.systemMessage.matchAll(/### Turn #(\d+)/g)].map((m) => Number(m[1]))
  assert.deepEqual(oooSec3Turns, [91, 100], 'Out-of-order unindexed T91 + newest covered T100 both preserved in ## 3')
  assert.ok(oooRes.staticSystemMessage.includes('STITCHED_92_100'), 'T92..T100 main-span MUST be stitched with zero missing turns')
})

// ============================================================================
// 56. T-DT-04: Image Placeholder Full Branch Matrix (existsSync Cache, Nested Ref, .map Safety & Pure-Image Pairing)
// ============================================================================
test('56. T-DT-04: image attachment placeholder branches, existsSync cache guard, nested ref, .map safety & pure-image fallback', async () => {
  const passthroughMod = await loadOptionalPassthrough()

  const dir = path.join(tmpRoot, 't-dt-04')
  const storeHome = path.join(dir, 'dsh')
  const objDir = path.join(storeHome, 'attachments', 'v1', 'objects')
  fs.mkdirSync(objDir, { recursive: true })
  const realObjId = 'img_dt04_real_obj_01'
  fs.writeFileSync(path.join(objDir, realObjId), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

  const imgFns = [['handoff-builder', builderMod.formatImageAttachmentPlaceholder]]
  if (passthroughMod?.formatImageAttachmentPlaceholder) imgFns.push(['passthrough', passthroughMod.formatImageAttachmentPlaceholder])
  for (const [name, fn] of imgFns) {
    // 1. Explicit path
    assert.equal(fn({ type: 'image', localPath: 'C:\\tmp\\pic\\demo.png' }), '[图片: C:/tmp/pic/demo.png]', `${name}: explicit localPath`)
    // 2. Nested attachment.ref.id existing on disk
    const hitReal = fn({ type: 'image', attachment: { ref: { id: realObjId, mediaType: 'image/png' } } }, { dshHome: storeHome })
    assert.equal(hitReal, `[图片: ${storeHome.replace(/\\/g, '/')}/attachments/v1/objects/${realObjId} (image/png)]`, `${name}: nested ref existing file`)
    // 3. Non-existent ID & path-traversal ID -> MUST fall back to [图片附件], NEVER fabricate paths!
    const missId = fn({ type: 'image', attachment: { ref: { id: 'nonexistent_9999', mediaType: 'image/jpeg' } } }, { dshHome: storeHome })
    assert.equal(missId, '[图片附件 (image/jpeg)]', `${name}: missing file must not fabricate path`)
    const travId = fn({ type: 'image', attachment: { ref: { id: '../../etc/passwd' } } }, { dshHome: storeHome })
    assert.equal(travId, '[图片附件]', `${name}: path traversal id must be rejected`)
    // 4. Pure base64 without path/id
    assert.equal(fn({ type: 'image', data: 'iVBORw0KGgoAAAANS', mediaType: 'image/webp' }, { dshHome: storeHome }), '[图片附件 (image/webp)]')
  }

  // 5. cleanShieldBody double-brace nested JSON + non-corrupted path
  const rawInline = `用户上传图 {"type":"image","attachment":{"ref":{"id":"${realObjId}","mediaType":"image/png"}}} 且含密钥 adc-demo-00000001.json`
  const cleaned = builderMod.cleanShieldBody(rawInline, { dshHome: storeHome })
  assert.ok(cleaned.includes(`[图片: ${storeHome.replace(/\\/g, '/')}/attachments/v1/objects/${realObjId} (image/png)]`), `cleanShieldBody failed nested ref: ${cleaned}`)
  assert.ok(cleaned.includes('adc-credential-config'))
  assert.equal(cleaned.includes('adc-demo-00000001.json'), false)

  // 6-7. Optional passthrough checks when external adapter is configured
  if (passthroughMod) {
    const promptOut = passthroughMod.buildTurnPrompt(
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '请看下面两张截图' },
              { type: 'image', localPath: 'C:/tmp/shot-a.png' },
              { type: 'image', attachment: { ref: { id: 'missing_b', mediaType: 'image/png' } } },
            ],
          },
        ],
      },
      {},
      {},
    )
    assert.ok(promptOut.text.includes('[图片: C:/tmp/shot-a.png]'))
    assert.ok(promptOut.text.includes('[图片附件 (image/png)]'))

    const stageOut = passthroughMod.stageAgyConversationHandoff({
      conversationId: 'conv-dt04-img',
      dshSessionId: 'sess-dt04-img',
      cwd: dir,
      stateDir: path.join(storeHome, 'antigravity-sessions'),
      messages: [
        { role: 'user', content: [{ type: 'image', localPath: 'C:/tmp/only-img.png' }] },
        { role: 'assistant', content: [{ type: 'text', text: '已看到你发的截图。' }] },
      ],
    })
    assert.ok(stageOut && Array.isArray(stageOut.recentTurns))
    const stageJson = JSON.parse(fs.readFileSync(path.join(storeHome, 'antigravity-sessions', 'handoffs', 'handoff-conv-dt04-img.json'), 'utf8'))
    assert.equal(stageJson.summaryBlocks.length, 0, 'Image placeholder must NEVER be misclassified as compaction summary')
    assert.equal(stageJson.recentTurns.length, 1, 'Pure-image fallback user turn must be preserved in recentTurns')
    assert.ok(stageJson.recentTurns[0].user.includes('[图片: C:/tmp/only-img.png]'))
  }
})

// ============================================================================
// 57. T-DT-05: Cross-Process Handshake / File Switch / No-Ledger Downgrade, Unbacked 1B Verbatim,
//     Four-Zone 3 Paths, Secondary Re-Parsing Isolation & nonYieldOverflow Boundary
// ============================================================================
test('57. T-DT-05: parserCaps/shield-mode.json/no-ledger downgrade, unbacked 1B verbatim, 3 paths, secondary re-parsing & nonYieldOverflow', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)
  const passthroughMod = await loadOptionalPassthrough()

  const dir = path.join(tmpRoot, 't-dt-05')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const trPath = path.join(dir, 'transcript_full.jsonl')
  const trLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n第1轮提问\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '第1轮回答' }),
    JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
  ]
  fs.writeFileSync(trPath, trLines.join('\n') + '\n', 'utf8')
  const cpOffset = Buffer.byteLength(trLines.slice(0, 2).join('\n') + '\n', 'utf8')

  const convId = 'conv-dt05-cap'
  const sid = 'sess-dt05-cap'
  writeConvBinding(storeHome, convId, sid, ws)
  const sampleMainSpans = [
    { fromTurn: 1, toTurn: 5, turns: '1..5', topics: ['context-compact'], summary: '【工程】完成双轨四区底座 p-mxabc12-1 (relay-dispatch-3) 校验和 abcdef0123456789abcdef0123456789abcdef01 52/52 PASS | 【陪伴】深夜一起过方案', origin: 'main' },
    { fromTurn: 6, toTurn: 10, turns: '6..10', topics: ['relay-dispatch'], summary: '【工程】完成两级漏斗 Gate 接入 scripts/mcp-server.mjs:4707 | 【陪伴】收工休息', origin: 'main' },
    { fromTurn: 11, toTurn: 15, turns: '11..15', topics: ['gateway'], summary: '【工程】打通网关超时重试 | 【陪伴】早起一杯咖啡', origin: 'main' },
    { fromTurn: 16, toTurn: 20, turns: '16..20', topics: ['local-kb'], summary: '【工程】补齐知识库检索索引 | 【陪伴】顺手留痕', origin: 'main' },
    { fromTurn: 21, toTurn: 25, turns: '21..25', topics: ['tool-gate'], summary: '【工程】收紧沙箱写边界 | 【陪伴】全部绿灯', origin: 'main' },
    ...Array.from({ length: 8 }, (_, k) => {
      const f = 26 + k * 5
      const t = f + 4
      return { fromTurn: f, toTurn: t, turns: `${f}..${t}`, topics: [`mod-${k + 1}`], summary: `【工程】完成模块 mod-${k + 1} 热区升级 | 【陪伴】顺滑推进第${k + 1}步`, origin: 'main' }
    }),
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convId,
      dshSessionId: sid,
      commitNow: false,
      updatedAt: 5000,
      spans: sampleMainSpans,
      coarseChapters: sampleMainSpans,
      eraChapters: [{ id: 'era_1_15', fromTurn: 1, toTurn: 15, turns: '1..15', topics: ['arch'], summary: '旧粗工程 Era 1..15', origin: 'era', updatedAt: 4000 }],
    }, null, 2),
    'utf8',
  )

  // (1) Missing parserCaps on fresh DSH handoff -> auto-downgrade 'legacy' (`missing-parser-cap`)
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-dt05-nocap',
    conversationId: convId,
    dshSessionId: sid,
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..25', origin: 'main', text: '[Compact turns:1..25 origin:main] summary' }],
    recallTags: [],
    recentTurns: [{ turn: 25, user: 'u25', assistant: 'a25' }],
  })
  const noCapRes = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(noCapRes.shieldMode, 'legacy')
  assert.equal(noCapRes.dualTrackDowngradeReason, 'missing-parser-cap')
  const metaNoCap = JSON.parse(fs.readFileSync(path.join(handoffsDir, `shield-meta-${convId}.json`), 'utf8'))
  assert.equal(metaNoCap.shieldMode, 'legacy')
  assert.equal(metaNoCap.dualTrackDowngradeReason, 'missing-parser-cap')

  // (2) File switch `shield-mode.json` (`force: true`) overrides missing-parser-cap without restart; `mode: 'legacy'` hot-rolls back
  const switchDir = path.join(storeHome, 'context-compact')
  fs.mkdirSync(switchDir, { recursive: true })
  const switchPath = path.join(switchDir, 'shield-mode.json')
  fs.writeFileSync(switchPath, JSON.stringify({ mode: 'dual-track', force: true }), 'utf8')
  const forcedRes = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(forcedRes.shieldMode, 'dual-track')
  assert.ok(forcedRes.staticSystemMessage.includes('### 1A. 陪伴专属长卷'))
  assert.ok(forcedRes.staticSystemMessage.includes('### 1B. 工程热区'))
  assert.ok(forcedRes.staticSystemMessage.includes('### 1C. 工程关键词库'))
  assert.equal(forcedRes.staticSystemMessage.includes('### 1D. 陈旧未决提醒条'), false, 'Legacy spans without lifecycle must render 0 bytes for 1D')
  assert.ok(forcedRes.dualTrackStats.resurrectedEraCount >= 1, 'Old coarse engineering Era must be penetrated and resurrected')
  assert.ok(forcedRes.staticSystemMessage.includes('@kw:<词>'), 'Bottom Compact-Recall-Digest must include @kw:<词> even with empty currentTags')

  // Priority: explicit option > shield-mode.json > env > default
  fs.writeFileSync(switchPath, JSON.stringify({ mode: 'legacy', sec3RecentTurns: 8 }), 'utf8')
  const fileLegacyRes = await builderMod.buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome, AGY_COMPACT_SHIELD_MODE: 'dual-track' },
  })
  assert.equal(fileLegacyRes.shieldMode, 'legacy', 'shield-mode.json must override env')
  fs.rmSync(switchPath, { force: true })

  // (3) Empty main-spans -> auto-downgrade 'legacy' (`no-main-spans`)
  const convNoLedger = 'conv-dt05-noledger'
  const sidNoLedger = 'sess-dt05-noledger'
  writeConvBinding(storeHome, convNoLedger, sidNoLedger, ws)
  writeStagedHandoff(storeHome, convNoLedger, {
    version: 1,
    handoffId: 'ho-dt05-noledger',
    conversationId: convNoLedger,
    dshSessionId: sidNoLedger,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    summaryBlocks: [{ level: 'L0', turns: '1..5', origin: 'auto', text: '[Compact turns:1..5 origin:auto] auto summary only' }],
    recallTags: [],
    recentTurns: [{ turn: 5, user: 'u5', assistant: 'a5' }],
  })
  const noLedgerRes = await builderMod.buildPreInvocationInjection({
    conversationId: convNoLedger,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(noLedgerRes.shieldMode, 'legacy')
  assert.equal(noLedgerRes.dualTrackDowngradeReason, 'no-main-spans')

  // (4) Unbacked / pending / missing-ledger L1 verbatim in 1B (ZERO irreversible denoising!) vs surgical denoising on main-backed
  const longHash = 'fedcba9876543210fedcba9876543210fedcba98'
  const unbackedHash = '0123456789abcdef0123456789abcdef01234567'
  const dtRender = dualTrackMod.renderSection1DualTrack({
    mainSpansList: [
      {
        fromTurn: 1,
        toTurn: 5,
        turns: '1..5',
        topics: ['context-compact'],
        summary: `【工程】有账本可逆块 p-mx999-1 (relay-dispatch-7) SHA-256 ${longHash} 52/52 PASS scripts/mcp-server.mjs:4707 | 【陪伴】有账本陪伴搬进1A`,
      },
      {
        fromTurn: 16,
        toTurn: 18,
        turns: '16..18',
        topics: ['stale-test'],
        summary: '【工程】沉寂未决主线验证',
        lifecycle: 'active',
        thread: '陈旧主线测试',
      },
    ],
    renderedBlocks: [
      {
        isL1: false,
        line: `[Compact turns:6..8 origin:pending] [待主模型回填] 保留原始 p-mxpend-2 SHA ${unbackedHash} | 【陪伴】pending陪伴仅视图复制进1A [recall: @span:S60-80 turns:6..8]`,
        rawLineWithoutFacet: `[Compact turns:6..8 origin:pending] [待主模型回填] 保留原始 p-mxpend-2 SHA ${unbackedHash} | 【陪伴】pending陪伴仅视图复制进1A [recall: @span:S60-80 turns:6..8]`,
        blockTags: ['[recall: @span:S60-80 turns:6..8]'],
        block: { level: 'L0', turns: '6..8', origin: 'pending' },
      },
      {
        isL1: true,
        line: `[Compact turns:9..12 origin:main] [epoch L1 · turns:9..12] 无账本L1原样保留 p-mxl1-3 ${unbackedHash} [recall: @span:S90-120 turns:9..12]`,
        rawLineWithoutFacet: `[Compact turns:9..12 origin:main] [epoch L1 · turns:9..12] 无账本L1原样保留 p-mxl1-3 ${unbackedHash} [recall: @span:S90-120 turns:9..12]`,
        blockTags: ['[recall: @span:S90-120 turns:9..12]'],
        block: { level: 'L1', turns: '9..12', origin: 'main' },
      },
      {
        isL1: false,
        line: `[Compact turns:13..15 origin:auto] 无账本普通块原样保留 p-mxunb-4 ${unbackedHash} ### 块内普通小标题 | 【陪伴】无账本陪伴仅视图复制 [recall: @span:S130-150 turns:13..15]`,
        rawLineWithoutFacet: `[Compact turns:13..15 origin:auto] 无账本普通块原样保留 p-mxunb-4 ${unbackedHash} ### 块内普通小标题 | 【陪伴】无账本陪伴仅视图复制 [recall: @span:S130-150 turns:13..15]`,
        blockTags: ['[recall: @span:S130-150 turns:13..15]'],
        block: { level: 'L0', turns: '13..15', origin: 'auto' },
      },
    ],
    allRecallTags: ['[recall: @span:S999-1000]'],
    currentTurn: 100,
    budgetBytes: 120_000,
    budgetChars: 100_000,
  })
  const sec1BText = dtRender.text.split('### 1B. 工程热区\n')[1].split(/\n\n### 1[CD]\./)[0]
  // Main-backed block IS surgically denoised
  assert.equal(sec1BText.includes('p-mx999-1'), false, 'Main-backed block should strip dead p-mx ID')
  assert.equal(sec1BText.includes('relay-dispatch-7'), false, 'Main-backed block should strip (relay-dispatch-N)')
  assert.equal(sec1BText.includes(longHash), false, 'Main-backed block should shorten >=32 hex')
  assert.ok(sec1BText.includes('fedcba98…'))
  assert.ok(sec1BText.includes('52/52 PASS'))
  assert.ok(sec1BText.includes('scripts/mcp-server.mjs:4707'))
  assert.equal(sec1BText.includes('有账本陪伴搬进1A'), false, 'Main-backed companion tail moved to 1A should be stripped from 1B')
  // Unbacked / pending / missing-ledger L1 stay 100% VERBATIM in 1B!
  assert.ok(sec1BText.includes('p-mxpend-2') && sec1BText.includes(unbackedHash) && sec1BText.includes('pending陪伴仅视图复制进1A'))
  assert.ok(sec1BText.includes('p-mxl1-3') && sec1BText.includes('[epoch L1 · turns:9..12]'))
  assert.ok(sec1BText.includes('p-mxunb-4') && sec1BText.includes('无账本陪伴仅视图复制'))
  // Companion lines copied into 1A as view-only
  assert.ok(dtRender.text.includes('有账本陪伴搬进1A'))
  assert.ok(dtRender.text.includes('pending陪伴仅视图复制进1A'))
  // 1D explicit lifecycle==='active' && gap >= 60 rendered
  assert.ok(dtRender.text.includes('### 1D. 陈旧未决提醒条'))
  assert.ok(dtRender.text.includes('陈旧主线测试'))
  // Top orphan line fixed BEFORE ### 1A.
  assert.ok(dtRender.text.startsWith('Earlier recall anchors: [recall: @span:S999-1000]\n\n### 1A. 陪伴专属长卷'))

  // (5) Secondary re-parsing round-trip via optional passthrough.js (`splitSummaryBlockSegments` & `degradeCheckpointToHeaderAndAnchors`)
  if (passthroughMod) {
    const reparsedSegs = passthroughMod.splitSummaryBlockSegments(dtRender.text)
    assert.equal(reparsedSegs.length, 4, `Expected strictly 4 1B blocks from four-zone shield, got ${reparsedSegs.length}`)
    assert.equal(reparsedSegs.some((s) => s.includes('### 1A.') || s.includes('### 1C.') || s.includes('### 1D.') || s.includes('陈旧主线测试')), false)
    assert.ok(reparsedSegs.some((s) => s.includes('### 块内普通小标题')), 'Normal ### heading inside 1B body must NOT be truncated')
    const degraded = passthroughMod.degradeCheckpointToHeaderAndAnchors(dtRender.text)
    assert.ok(degraded.includes('[recall: @span:S999-1000]'), 'Top orphan anchor must survive degradeCheckpointToHeaderAndAnchors')
    assert.equal(degraded.includes('陈旧主线测试'), false, '1D/1A/1C must not leak into degraded blocks')
    const legacyHeadless = passthroughMod.splitSummaryBlockSegments('[Compact turns:1..4 origin:main] 旧无头摘要 A\n[Compact turns:5..8 origin:main] 旧无头摘要 B')
    assert.equal(legacyHeadless.length, 2)
  }

  // (6) Phase 4 regular overflow (E2 yields -> e4e5Degraded=false) vs extreme fixedNonYieldCost > budget (pending 40KB soft cap + nonYieldOverflow=true + Pin/missingL1 full verbatim!)
  const heavyPendingBlocks = Array.from({ length: 18 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const body = `超重待回填区块_${i}_` + '未索引详细上下文记录内容。'.repeat(120)
    const line = `[Compact turns:${f}..${t} origin:pending] ${body} [recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    return {
      isL1: false,
      line,
      rawLineWithoutFacet: line,
      blockTags: [`[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`],
      block: { level: 'L0', turns: `${f}..${t}`, origin: 'pending' },
    }
  })
  const pinExtremeFullProse = '【陪伴】创世卷永久Pin豁免 PIN_EXTREME_SURVIVED ' + '逐字原样保留不可截断不可降噪的重要陪伴约定正文。'.repeat(6)
  const missingL1ExtremeBody = '[epoch L1 · turns:110..120] MISSING_L1_EXTREME_SURVIVED '
    + '遗失账本L1完整原文逐字保真不得截断不得降噪_p-mxkeep-99_0123456789abcdef0123456789abcdef01234567。'.repeat(4)
    + ' [recall: @span:S1100-1200 turns:110..120]'
  const missingL1ExtremeFullLine = `[Compact turns:110..120 origin:main] ${missingL1ExtremeBody}`
  const extremeRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: [
      { fromTurn: 97, toTurn: 106, turns: '97..106', topics: ['companion'], summary: pinExtremeFullProse, pinned: true },
    ],
    renderedBlocks: [
      ...heavyPendingBlocks,
      {
        isL1: true,
        line: missingL1ExtremeFullLine,
        rawLineWithoutFacet: missingL1ExtremeFullLine,
        blockTags: ['[recall: @span:S1100-1200 turns:110..120]'],
        block: { level: 'L1', turns: '110..120', origin: 'main' },
      },
    ],
    budgetBytes: 12_000,
    budgetChars: 10_000,
    currentTurn: 200,
  })
  assert.ok(extremeRes.dualTrackStats.pendingCondensedCount > 0, 'Pending blocks >40KB must trigger soft-cap condensing')
  assert.equal(extremeRes.dualTrackStats.nonYieldOverflow, true, 'Fixed non-yielding base > budget must flag nonYieldOverflow=true')
  assert.ok(extremeRes.dualTrackStats.nonYieldOverflowBytes > 0)
  assert.ok(extremeRes.text.includes(pinExtremeFullProse), 'Pinned block full verbatim prose MUST survive extreme nonYieldOverflow')
  assert.ok(extremeRes.text.includes(missingL1ExtremeFullLine), 'Missing-ledger L1 full verbatim prose MUST survive extreme nonYieldOverflow')

  // End-to-end buildPreInvocationInjection: Regular overflow (4-level yielding fits <= 185KB -> e4e5Degraded === false)
  seedStage35L2Store(storeHome, ws, buildStage35SmallL2Lines())
  const convRegOv = 'conv-dt05-reg-ov'
  const sidRegOv = 'sess-dt05-reg-ov'
  writeConvBinding(storeHome, convRegOv, sidRegOv, ws)
  const regMainSpans = [
    { fromTurn: 1, toTurn: 5, turns: '1..5', topics: ['companion'], summary: pinExtremeFullProse, pinned: true, updatedAt: 5000 },
    ...Array.from({ length: 65 }, (_, i) => {
      const f = (i + 1) * 5 + 1
      const t = f + 4
      return {
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: [`reg-cluster-${i % 35}`, `reg-link-${(i + 1) % 35}`],
        keywords: [`reg-kw-${i}-alpha`, `reg-kw-${i}-beta`, `reg-kw-${i}-gamma`],
        summary: `【工程】第${i + 1}章模块改造 ${'工程架构记录细节。'.repeat(14)} | 【陪伴】第${i + 1}章陪伴记录 ${'温情陪伴对话内容细节。'.repeat(22)}`,
        updatedAt: 5001 + i,
      }
    }),
  ]
  const regMissingL1Blocks = Array.from({ length: 16 }, (_, i) => {
    const f = 400 + i * 5
    const t = f + 4
    const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
    return {
      level: 'L1',
      turns: `${f}..${t}`,
      origin: 'main',
      recallTags: [tag],
      text: `[Epoch L1 turns:${f}..${t} origin:main] 常规溢出固定底座_${i}_${'历史未入账L1固定基座正文。'.repeat(210)} ${tag}`,
    }
  })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convRegOv}.json`),
    JSON.stringify({ version: 1, conversationId: convRegOv, dshSessionId: sidRegOv, commitNow: false, updatedAt: 6000, spans: regMainSpans, coarseChapters: regMainSpans }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convRegOv, {
    version: 1,
    handoffId: 'ho-dt05-reg-ov',
    conversationId: convRegOv,
    dshSessionId: sidRegOv,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    stateMachine: {
      breaker: ['✅ [最新验证 @turn:490]: reg-ov baseline pass'],
      handoverNoteSnippet: '## 常规溢出交接笔记\n' + '关键进度记录行。\n'.repeat(120),
    },
    summaryBlocks: regMissingL1Blocks,
    recallTags: regMissingL1Blocks.flatMap((b) => b.recallTags),
    recentTurns: [{ turn: 490, user: 'u490', assistant: 'a490' }],
  })
  const regBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convRegOv,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(regBuilt.shieldMode, 'dual-track')
  assert.ok(regBuilt.dualTrackStats.yieldStepsApplied.length > 0, 'Regular overflow must actively invoke 4-level yielding')
  assert.equal(regBuilt.dualTrackStats.nonYieldOverflow, false, 'Regular overflow must converge within 185KB via 4-level yielding')
  assert.equal(regBuilt.dualTrackStats.e4e5Degraded, false, 'Regular overflow via buildPreInvocationInjection MUST NOT trigger E4/E5 degradation')
  assert.ok(regBuilt.staticShieldBytes <= 185_000 && regBuilt.staticShieldChars <= 155_000)
  assert.ok(regBuilt.staticSystemMessage.includes(pinExtremeFullProse), 'Pin full verbatim prose must survive regular overflow')

  // End-to-end buildPreInvocationInjection: Extreme overflow (fixedNonYieldCost > 185KB -> e4e5Degraded === true, Pin & missingL1 FULL verbatim!)
  const convExtOv = 'conv-dt05-ext-ov'
  const sidExtOv = 'sess-dt05-ext-ov'
  writeConvBinding(storeHome, convExtOv, sidExtOv, ws)
  const extMissingL1Blocks = [
    {
      level: 'L1',
      turns: '110..120',
      origin: 'main',
      recallTags: ['[recall: @span:S1100-1200 turns:110..120]'],
      text: missingL1ExtremeFullLine,
    },
    ...Array.from({ length: 26 }, (_, i) => {
      const f = 130 + i * 5
      const t = f + 4
      const tag = `[recall: @span:S${f * 10}-${t * 10} turns:${f}..${t}]`
      return {
        level: 'L1',
        turns: `${f}..${t}`,
        origin: 'main',
        recallTags: [tag],
        text: `[Epoch L1 turns:${f}..${t} origin:main] 极端溢出不可让位L1_${i}_${'不可截断遗失账本核心历史正文。'.repeat(210)} ${tag}`,
      }
    }),
  ]
  const extMainSpans = [
    { fromTurn: 97, toTurn: 106, turns: '97..106', topics: ['companion'], summary: pinExtremeFullProse, pinned: true, updatedAt: 7000 },
    ...Array.from({ length: 12 }, (_, i) => {
      const f = i * 5 + 1
      const t = f + 4
      return {
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: [`ext-mod-${i}`],
        summary: `【工程】极端溢出背景章_${i} | 【陪伴】背景陪伴_${i}`,
        updatedAt: 7001 + i,
      }
    }),
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convExtOv}.json`),
    JSON.stringify({ version: 1, conversationId: convExtOv, dshSessionId: sidExtOv, commitNow: false, updatedAt: 7100, spans: extMainSpans, coarseChapters: extMainSpans }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convExtOv, {
    version: 1,
    handoffId: 'ho-dt05-ext-ov',
    conversationId: convExtOv,
    dshSessionId: sidExtOv,
    parserCaps: ['dual-track-v1'],
    createdAt: Date.now(),
    stateMachine: {
      breaker: ['✅ [最新验证 @turn:300]: ext-ov baseline'],
      handoverNoteSnippet: '## 极端溢出交接笔记\n' + '核心状态记录行。\n'.repeat(160),
    },
    summaryBlocks: extMissingL1Blocks,
    recallTags: extMissingL1Blocks.flatMap((b) => b.recallTags),
    recentTurns: [{ turn: 300, user: 'u300', assistant: 'a300' }],
  })
  const extBuilt = await builderMod.buildPreInvocationInjection({
    conversationId: convExtOv,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(extBuilt.shieldMode, 'dual-track')
  assert.equal(extBuilt.phase4Triggered, true, 'Extreme overflow (>185KB fixed non-yielding base) MUST trigger Phase 4')
  assert.equal(extBuilt.dualTrackStats.nonYieldOverflow, true, 'Extreme overflow MUST flag nonYieldOverflow=true')
  assert.ok(extBuilt.dualTrackStats.nonYieldOverflowBytes > 0)
  assert.equal(extBuilt.dualTrackStats.e4e5Degraded, true, 'Extreme overflow via buildPreInvocationInjection MUST set e4e5Degraded=true')
  assert.ok(extBuilt.staticSystemMessage.includes(pinExtremeFullProse), 'Pin full verbatim prose MUST survive buildPreInvocationInjection extreme overflow')
  assert.ok(extBuilt.staticSystemMessage.includes(missingL1ExtremeBody), 'Missing-ledger L1 full verbatim prose MUST survive buildPreInvocationInjection extreme overflow')
})

// ============================================================================
// 58. T-DT-06: 500 / 1,000 / 3,000 Turn Stress, 1C Soft-Cap Cold Overflow,
//     Companion Era Replacement + Legacy Skip & Determinism / Zero Disk Writes
// ============================================================================
test('58. T-DT-06: 500/1000/3000-turn O(1) stress, 1C cold overflow + @kw parity, companion Era replacement/legacy skip & determinism', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  const makeLargeSpans = (totalTurns, { heavyCompanion = false } = {}) => {
    const spans = []
    for (let f = 1; f <= totalTurns; f += 5) {
      const t = Math.min(totalTurns, f + 4)
      const ch = Math.floor((f - 1) / 5) + 1
      const compBody = heavyCompanion
        ? `第${ch}章陪伴日记_${'温暖对话细节记录。'.repeat(25)}`
        : `第${ch}章互动`
      spans.push({
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: [`mod-${ch % 45}`, `rel-${(ch + 1) % 45}`],
        keywords: [`kw-item-${ch}-alpha`, `kw-item-${ch}-beta`],
        summary: `【工程】第${ch}章完成子系统 mod-${ch % 45} 改造与单测回归 | 【陪伴】${compBody}`,
        updatedAt: 1000 + ch,
      })
    }
    return spans
  }

  // (1) 500 / 1,000 / 3,000 turns all stay O(1) bounded within budget
  for (const scale of [500, 1000, 3000]) {
    const spans = makeLargeSpans(scale)
    const res = dualTrackMod.renderSection1DualTrack({
      mainSpansList: spans,
      renderedBlocks: [],
      budgetBytes: 80_000,
      budgetChars: 60_000,
      currentTurn: scale,
    })
    assert.ok(Buffer.byteLength(res.text, 'utf8') <= 80_000, `Scale ${scale} exceeded byte budget`)
    assert.ok(res.text.length <= 60_000, `Scale ${scale} exceeded char budget`)
    // Byte-for-byte determinism
    const res2 = dualTrackMod.renderSection1DualTrack({
      mainSpansList: spans,
      renderedBlocks: [],
      budgetBytes: 80_000,
      budgetChars: 60_000,
      currentTurn: scale,
    })
    assert.equal(res2.text, res.text, `Scale ${scale} rendering MUST be byte-for-byte deterministic`)
  }

  // (2) 1,000-turn companion <= 40KB is 100% verbatim in 1A
  const spans1000 = makeLargeSpans(1000, { heavyCompanion: false })
  const res1000 = dualTrackMod.renderSection1DualTrack({
    mainSpansList: spans1000,
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 1000,
  })
  assert.ok(res1000.text.includes('第1章互动') && res1000.text.includes('第200章互动'), '1,000-turn <=40KB companion MUST be 100% kept')

  // (3) Companion > 40KB inside protectedCutoff MUST NOT emit invalid era_spans hint; outside protectedCutoff DOES emit hint
  const heavyCompWithinWindow = makeLargeSpans(500, { heavyCompanion: true })
  const insideProtRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: heavyCompWithinWindow,
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 500,
    protectedCutoffTurn: 0,
  })
  assert.equal(insideProtRes.text.includes('[陪伴编年史提示]'), false, 'Companion overflow inside protectedCutoff MUST NOT emit invalid era_spans hint')

  const heavyCompOutsideWindow = makeLargeSpans(1000, { heavyCompanion: true })
  const outsideProtRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: heavyCompOutsideWindow,
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 1000,
    protectedCutoffTurn: 350,
  })
  assert.ok(outsideProtRes.text.includes('[陪伴编年史提示]'), 'Companion overflow with prefix <= protectedCutoff should emit chronicle hint')

  // (4) Valid Companion Era replaces covered non-Pin lines in 1A (reducing zone1ABytes!) AND is skipped by legacy applyEraChaptersToEarlyBlocks
  const compEra = {
    id: 'era_1_200',
    fromTurn: 1,
    toTurn: 200,
    turns: '1..200',
    kind: 'companion',
    summary: '【陪伴编年史】前200轮深夜并肩共创回顾。',
    updatedAt: 999_999,
  }
  const withoutCompEra = dualTrackMod.renderSection1DualTrack({
    mainSpansList: heavyCompOutsideWindow.slice(0, 50),
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 1000,
  })
  const withCompEra = dualTrackMod.renderSection1DualTrack({
    mainSpansList: heavyCompOutsideWindow.slice(0, 50),
    eraChaptersList: [compEra],
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 1000,
  })
  assert.ok(withCompEra.text.includes('【陪伴编年史】前200轮深夜并肩共创回顾。'))
  assert.equal(withCompEra.text.includes('第1章陪伴日记_'), false, 'Active Companion Era must replace covered non-Pin companion lines')
  assert.ok(withCompEra.dualTrackStats.zone1ABytes < withoutCompEra.dualTrackStats.zone1ABytes, 'Companion Era replacement MUST actually shrink zone1ABytes')

  // Legacy isolation: applyEraChaptersToEarlyBlocks MUST skip Companion Era (never swallow engineering blocks!)
  const engAncientBlocks = [
    { isL1: false, line: '[Compact turns:1..100 origin:main] 工程块A', rawLineWithoutFacet: '[Compact turns:1..100 origin:main] 工程块A', blockTags: [], block: { turns: '1..100', origin: 'main' } },
    { isL1: false, line: '[Compact turns:101..200 origin:main] 工程块B', rawLineWithoutFacet: '[Compact turns:101..200 origin:main] 工程块B', blockTags: [], block: { turns: '101..200', origin: 'main' } },
  ]
  const legacyEraRes = builderMod.applyEraChaptersToEarlyBlocks(engAncientBlocks, [compEra], [], [], { protectedCutoffTurn: 300 })
  assert.equal(legacyEraRes.filter((u) => u.kind === 'era').length, 0, 'Legacy applyEraChaptersToEarlyBlocks MUST skip Companion Era')
  assert.equal(legacyEraRes.length, 2)

  // (5) 1C soft-cap > 15KB keeps newest clusters on wall, overflows oldest cold terms, and @kw retrieves cold term losslessly!
  const manyClusters = Array.from({ length: 120 }, (_, i) => ({
    fromTurn: i * 10 + 1,
    toTurn: i * 10 + 10,
    turns: `${i * 10 + 1}..${i * 10 + 10}`,
    cluster: `cluster-area-${String(i + 1).padStart(3, '0')}`,
    topics: [`cluster-area-${String(i + 1).padStart(3, '0')}`, `shared-link-${i % 5}`],
    keywords: [
      `term-${i + 1}-primary-feature-alpha`,
      `term-${i + 1}-secondary-module-beta`,
      `term-${i + 1}-tertiary-pipeline-gamma`,
      `term-${i + 1}-detail-contract-delta`,
    ],
    summary: `【工程】第${i + 1}专题完成核心设计验证 UNIQUE_COLD_DETAIL_${i + 1}`,
  }))
  const lexIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: manyClusters })
  const wallRes = lexiconMod.renderLexiconWall(lexIdx)
  assert.ok(wallRes.bytes <= lexiconMod.DEFAULT_LEXICON_WALL_MAX_BYTES, `1C wall (${wallRes.bytes}B) must respect 15KB soft cap`)
  assert.ok(wallRes.coldTermCount > 0, 'Oldest clusters must overflow to pure-memory cold lexicon')
  assert.ok(wallRes.text.includes('cluster-area-120'), 'Newest cluster/terms MUST never be rejected from 1C wall')
  assert.equal(wallRes.wallClusters.some((c) => c.cluster === 'cluster-area-001'), false, 'Oldest cluster should overflow off wall')
  assert.equal(wallRes.coldClusters.some((c) => c.cluster === 'cluster-area-001'), true, 'Oldest cluster must land in coldClusters')
  assert.equal(wallRes.text.includes('term-1-primary-feature-alpha'), false, 'Oldest cluster term should not appear on 1C wall')
  const coldHit = lexiconMod.queryLexiconByKeyword(lexIdx, 'term-1-primary-feature-alpha', {
    wallClusterNames: new Set(wallRes.wallClusters.map((c) => c.cluster)),
  })
  assert.equal(coldHit.matched, true, '@kw MUST losslessly recall cold overflow term')
  assert.equal(coldHit.matchedClusters[0].isCold, true)
  assert.ok(coldHit.matchedSpans.some((s) => s.summary.includes('UNIQUE_COLD_DETAIL_1')))
})

// ============================================================================
// 59. T-DT-07: L1 summaries_only Direct Recall, @kw Cold Lookup, Invisible Exact-Anchor Fusion,
//     Old sharedState Lazy-Backfill Hot Reload & Cross-Ancestor / RP Fail-Closed
// ============================================================================
test('59. T-DT-07: summaries_only direct recall, @kw, invisible anchor fusion (no facets.r), sharedState hot-reload & C1 ancestor/RP fail-closed', async () => {
  const dir = path.join(tmpRoot, 't-dt-07')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  const backfillDir = path.join(storeHome, 'context-compact', 'topic-backfill')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.mkdirSync(backfillDir, { recursive: true })

  // Setup TWO isolated lineages:
  // Chain A (general): parentGenSid (with compaction spans) <- childGenSid (forked general child with 0 spans + hot main-spans)
  // Chain B (RP ancestor): rpAncSid (RP!) <- childOfRpSid (general child linked to RP ancestor)
  const rpAncSid = 'sess-dt07-rp-anc'
  const childOfRpSid = 'sess-dt07-child-of-rp'
  const childOfRpConvId = 'conv-dt07-child-rp'
  const parentGenSid = 'sess-dt07-gen-parent'
  const childGenSid = 'sess-dt07-gen-child'
  const childConvId = 'conv-dt07-child'
  const mainConvId = 'conv-dt07-main'
  const mainSid = 'sess-dt07-main'

  writeSessionArtifact(storeHome, 'dt07', rpAncSid, buildMultiStageSessionEvents(rpAncSid, ws, { stageCount: 1 }))
  writeSessionArtifact(storeHome, 'dt07', childOfRpSid, [
    { seq: 0, type: 'session/created', time: Date.now() - 5000, header: { id: childOfRpSid, cwd: ws, parentSessionId: rpAncSid }, data: { header: { id: childOfRpSid, cwd: ws, parentSessionId: rpAncSid } } },
  ])
  writeConvBinding(storeHome, childOfRpConvId, childOfRpSid, ws)

  writeSessionArtifact(storeHome, 'dt07', parentGenSid, buildMultiStageSessionEvents(parentGenSid, ws, { stageCount: 2 }))
  // Child has 0 compaction spans (just session/created + turn 3 user/assistant) so global L4617 penetrates to parentGenSid!
  const childEvents = [
    { seq: 0, type: 'session/created', time: Date.now() - 5000, header: { id: childGenSid, cwd: ws, parentSessionId: parentGenSid }, data: { header: { id: childGenSid, cwd: ws, parentSessionId: parentGenSid } } },
    { seq: 1, type: 'user/message', surfaceOp: 'append', time: Date.now() - 4000, data: { turn: 3, content: [{ type: 'text', text: '子会话第3轮新提问' }] } },
    { seq: 2, type: 'assistant/message', surfaceOp: 'append', time: Date.now() - 3000, data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: '子会话第3轮新答复' }] } } },
  ]
  writeSessionArtifact(storeHome, 'dt07', childGenSid, childEvents)
  writeConvBinding(storeHome, childConvId, childGenSid, ws)

  // Mark rpAncSid as RP in isolated-sessions.json (object map schema: `{ enabled: { [sid]: true }, disabled: {} }`)
  const rpStateFile = path.join(storeHome, 'isolated-sessions.json')
  fs.writeFileSync(rpStateFile, JSON.stringify({ globalDefault: false, enabled: { [rpAncSid]: true }, disabled: {} }), 'utf8')

  // Write ledgers for rpAncSid (RP secret!), parentGen (ancestor), and childGen (hot own ledger)
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-session-${rpAncSid}.json`),
    JSON.stringify({
      version: 1,
      dshSessionId: rpAncSid,
      updatedAt: 5000,
      spans: [{ fromTurn: 1, toTurn: 1, turns: '1', topics: ['rp-secret'], keywords: ['RP_SECRET_KW_TOKEN'], summary: 'RP_SECRET_BODY_DO_NOT_LEAK' }],
    }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-session-${parentGenSid}.json`),
    JSON.stringify({
      version: 1,
      dshSessionId: parentGenSid,
      updatedAt: 5000,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', topics: ['context-compact'], keywords: ['PARENT_ONLY_KW'], summary: '父会话 T1 权威摘要 PARENT_TURN1_SUMMARY' },
        { fromTurn: 2, toTurn: 2, turns: '2', topics: ['gateway'], keywords: ['PARENT_GW_KW'], summary: '父会话 T2 网关摘要 PARENT_TURN2_SUMMARY' },
      ],
    }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${childConvId}.json`),
    JSON.stringify({
      version: 1,
      conversationId: childConvId,
      dshSessionId: childGenSid,
      updatedAt: 6000,
      spans: [
        { fromTurn: 1, toTurn: 1, turns: '1', topics: ['context-compact'], keywords: ['CHILD_HOT_KW'], summary: '子会话热写覆盖 T1 摘要 CHILD_HOT_SUMMARY_ONLY' },
      ],
    }, null, 2),
    'utf8',
  )

  // Standalone main session for rich summaries_only / @kw / invisible anchor / pagination / redaction testing
  const mainEvents = buildMultiStageSessionEvents(mainSid, ws, { stageCount: 2 })
  writeSessionArtifact(storeHome, 'dt07', mainSid, mainEvents)
  writeConvBinding(storeHome, mainConvId, mainSid, ws)
  const mainManySpans = [
    {
      fromTurn: 1,
      toTurn: 1,
      turns: '1',
      topics: ['context-compact'],
      cluster: 'context-compact',
      links: ['relay-dispatch'],
      keywords: ['dual-track-v1', 'water-filling'],
      summary: '【工程】完成网关与路由测试，删除了旧的测试记录后保留正文，剔除凭证 adc-demo-00000001.json 与 {{double_brace}} | 【陪伴】收尾',
      approxTokensTag: '~1.2k',
    },
    {
      fromTurn: 2,
      toTurn: 2,
      turns: '2',
      topics: ['llm-gateway'],
      cluster: 'llm-gateway',
      keywords: ['bridge-18090'],
      summary: '【工程】网关桥接端口 18090 排查完成 GATEWAY_ALIAS_HIT',
      approxTokensTag: '~800',
    },
    // Unmapped high turn (no @span in archive) -> must explicitly degrade to @turn: without fabricating @span!
    {
      fromTurn: 50,
      toTurn: 55,
      turns: '50..55',
      topics: ['mobile-web'],
      cluster: 'mobile-web',
      keywords: ['pwa-drawer'],
      summary: '【工程】无归档Span的纯账本摘要 UNMAPPED_SPAN_DEGRADE_CHECK',
      approxTokensTag: '~600',
    },
    // Many clusters to force cold lexicon overflow (>15KB)
    ...Array.from({ length: 110 }, (_, idx) => ({
      fromTurn: 100 + idx * 3,
      toTurn: 102 + idx * 3,
      turns: `${100 + idx * 3}..${102 + idx * 3}`,
      topics: [`cold-topic-${String(idx + 1).padStart(3, '0')}`],
      cluster: `cold-topic-${String(idx + 1).padStart(3, '0')}`,
      keywords: [`cold-kw-${idx + 1}-alpha`, `cold-kw-${idx + 1}-beta`, `cold-kw-${idx + 1}-gamma`],
      summary: `【工程】远古冷词测试章节 ${idx + 1} COLD_SPAN_BODY_${idx + 1} ${'长摘要填充用于测试分页与预算约束。'.repeat(5)}`,
    })),
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${mainConvId}.json`),
    JSON.stringify({ version: 1, conversationId: mainConvId, dshSessionId: mainSid, commitNow: false, updatedAt: 7000, spans: mainManySpans }, null, 2),
    'utf8',
  )
  // Topic backfill with facets.m / sym / anc AND facets.r (facets.r MUST be excluded from invisible anchor index!)
  fs.writeFileSync(
    path.join(backfillDir, `${mainSid}.json`),
    JSON.stringify({
      version: 1,
      schemaVersion: 2,
      sessionId: mainSid,
      entries: [
        {
          span: '@span:S1-2',
          turns: '1',
          topics: ['context-compact'],
          summary: '阶段1 facet 锚点',
          facets: {
            m: { 'scripts/invisible-write-target.mjs': [1] },
            r: ['readonly-excluded-file-xyz.mjs'],
            sym: ['UniqueSymbolAlpha99'],
            anc: ['ERR_INVISIBLE_ANC_777'],
          },
        },
      ],
    }, null, 2),
    'utf8',
  )

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    const hs = await client.handshake()
    const recallTool = hs.listRes.result.tools.find((t) => t.name === 'context_recall')
    assert.ok(recallTool.description.includes('@kw:<term>'), 'context_recall tool description must advertise @kw:<term>')

    const mainMeta = { 'antigravity.google/conversation_id': mainConvId, 'antigravity.google/root_conversation_id': mainConvId }
    const childMeta = { 'antigravity.google/conversation_id': childConvId, 'antigravity.google/root_conversation_id': childConvId }

    // (1) summaries_only direct main-spans recall: @turn, @span, @topic alias expansion, args.query, line_range, Tier-1 redaction & unmapped downgrade
    const sumTurn = await client.callTool('context_recall', { target: '@turn:1', mode: 'summaries_only' }, mainMeta)
    assert.equal(sumTurn.isError, false)
    assert.ok(sumTurn.text.includes('source:main-spans'))
    assert.ok(sumTurn.text.includes('网关与路由测试，删除了旧的测试记录后保留正文'), 'Tier-1 redaction must preserve business words & prose')
    assert.ok(sumTurn.text.includes('adc-credential-config'))
    assert.equal(sumTurn.text.includes('adc-demo-00000001.json'), false)
    assert.equal(sumTurn.text.includes('{{double_brace}}'), false, 'Prompt braces must be flattened')

    const sumSpan = await client.callTool('context_recall', { target: '@span:S1-2', mode: 'summaries_only' }, mainMeta)
    assert.equal(sumSpan.isError, false)
    assert.ok(sumSpan.text.includes('source:main-spans'))
    assert.ok(sumSpan.text.includes('@span:S1-2'))

    // Alias expansion: @topic:harness-core expands to context-compact; @topic:mobile-apk,gateway expands to mobile-web + llm-gateway!
    const sumAlias = await client.callTool('context_recall', { target: '@topic:mobile-apk,gateway', mode: 'summaries_only' }, mainMeta)
    assert.equal(sumAlias.isError, false)
    assert.ok(sumAlias.text.includes('GATEWAY_ALIAS_HIT'), 'gateway alias must match llm-gateway span')
    assert.ok(sumAlias.text.includes('UNMAPPED_SPAN_DEGRADE_CHECK'), 'mobile-apk alias must match mobile-web span')
    assert.match(sumAlias.text, /- @turn:50\.\.55 tok:~600 topics:mobile-web/, 'Unmapped span MUST degrade cleanly to @turn: without fabricated @span')

    // Secondary args.query filter & args.line_range paging + 2000 tok cap
    const sumQuery = await client.callTool('context_recall', { target: '@topic:mobile-apk,gateway', mode: 'summaries_only', query: 'GATEWAY_ALIAS' }, mainMeta)
    assert.equal(sumQuery.isError, false)
    assert.ok(sumQuery.text.includes('GATEWAY_ALIAS_HIT'))
    assert.equal(sumQuery.text.includes('UNMAPPED_SPAN_DEGRADE_CHECK'), false)

    const sumPaged = await client.callTool('context_recall', { target: '@turn:100..430', mode: 'summaries_only', line_range: [1, 4] }, mainMeta)
    assert.equal(sumPaged.isError, false)
    assert.ok(sumPaged.text.includes('More lines available'))
    assert.ok(sumPaged.text.includes('line_range:[5,'))

    // (2) @kw:<term> & @kw + query: clusters + siblings + ↔ related + cold [冷词] + 0-hit guidance
    const kwWarm = await client.callTool('context_recall', { target: '@kw:dual-track-v1' }, mainMeta)
    assert.equal(kwWarm.isError, false)
    assert.ok(kwWarm.text.includes('context-compact'))
    assert.ok(kwWarm.text.includes('water-filling'), 'Matched cluster must return sibling terms')
    assert.ok(kwWarm.text.includes('↔ relay-dispatch'), 'Matched cluster must return ↔ related clusters')
    assert.equal(kwWarm.text.includes('adc-demo-00000001.json'), false)

    const kwCold = await client.callTool('context_recall', { target: '@kw', query: 'cold-kw-1-alpha' }, mainMeta)
    assert.equal(kwCold.isError, false)
    assert.ok(kwCold.text.includes('[冷词]'), 'Overflowed cold keyword must be tagged [冷词]')
    assert.ok(kwCold.text.includes('COLD_SPAN_BODY_1'))

    const kwMiss = await client.callTool('context_recall', { target: '@kw:totally_nonexistent_xyz_999' }, mainMeta)
    assert.equal(kwMiss.isError, false)
    assert.ok(kwMiss.text.includes('hits: 0') && kwMiss.text.includes('@search'))

    // (3) @search invisible exact-anchor pre-empty fusion (facets.m / sym / anc hit; facets.r STRICTLY 0 hits; <= 6400 chars)
    const searchM = await client.callTool('context_recall', { target: '@search', query: 'invisible-write-target.mjs' }, mainMeta)
    assert.equal(searchM.isError, false)
    assert.ok(searchM.text.includes('[Exact-Anchor]') && searchM.text.includes('invisible-write-target.mjs'))
    assert.ok(searchM.text.length <= 6400)

    const searchAnc = await client.callTool('context_recall', { target: '@search', query: 'ERR_INVISIBLE_ANC_777' }, mainMeta)
    assert.equal(searchAnc.isError, false)
    assert.ok(searchAnc.text.includes('[Exact-Anchor]') && searchAnc.text.includes('ERR_INVISIBLE_ANC_777'))

    const searchReadOnlyExcluded = await client.callTool('context_recall', { target: '@search', query: 'readonly-excluded-file-xyz.mjs' }, mainMeta)
    assert.equal(searchReadOnlyExcluded.isError, false)
    assert.ok(searchReadOnlyExcluded.text.includes('No matching turns found'), `facets.r MUST be excluded from invisible anchor index, got:\n${searchReadOnlyExcluded.text}`)

    // (4) §C1 Cross-ancestor & RP Fail-Closed
    // (4a) Global L4617 full-mode @span:S1-2 on fork child with 0 spans STILL penetrates to parent seamlessly!
    const forkFullPenetrate = await client.callTool('context_recall', { target: '@span:S1-2', mode: 'full' }, childMeta)
    assert.equal(forkFullPenetrate.isError, false, `Expected global L4617 @span penetration to succeed, got: ${forkFullPenetrate.text}`)
    assert.ok(forkFullPenetrate.text.includes('anchor_stage_1'), 'Global L4617 parent penetration in full mode must have zero regression')

    // (4b) New ledger branches prioritize ownSession hot ledger first even when global L4617 set crossedAncestor=true (@topic:context-compact)!
    const childOwnHit = await client.callTool('context_recall', { target: '@topic:context-compact', mode: 'summaries_only' }, childMeta)
    assert.equal(childOwnHit.isError, false)
    assert.ok(childOwnHit.text.includes('CHILD_HOT_SUMMARY_ONLY'), 'summaries_only must hit ownSession hot ledger before auto-penetrated ancestor')

    // (4c) Explicit ?session=<parentGenSid> MUST pass convId='' so parent NEVER reads child's hot ledger!
    const parentExplicit = await client.callTool('context_recall', { target: `@topic:context-compact?session=${parentGenSid}`, mode: 'summaries_only' }, childMeta)
    assert.equal(parentExplicit.isError, false)
    assert.ok(parentExplicit.text.includes('PARENT_TURN1_SUMMARY'))
    assert.equal(parentExplicit.text.includes('CHILD_HOT_SUMMARY_ONLY'), false, 'Cross-ancestor lookup MUST NOT cross-read child effectiveRootConvId ledger!')

    // (4d) Auto-walk in @kw penetrates general parentGenSid cleanly!
    const kwParentWalk = await client.callTool('context_recall', { target: '@kw:PARENT_ONLY_KW' }, childMeta)
    assert.equal(kwParentWalk.isError, false)
    assert.ok(kwParentWalk.text.includes('PARENT_TURN1_SUMMARY'))

    // (4e) RP ancestor lineage & explicit ?session=<rpAncSid> hard-reject with DSH_E_ARCHIVE_SCOPE (zero RP secret leak!)
    const childOfRpMeta = { 'antigravity.google/conversation_id': childOfRpConvId, 'antigravity.google/root_conversation_id': childOfRpConvId }
    const kwRpLineageBlocked = await client.callTool('context_recall', { target: '@kw:RP_SECRET_KW_TOKEN' }, childOfRpMeta)
    assert.equal(kwRpLineageBlocked.isError, true)
    assert.match(kwRpLineageBlocked.text, /DSH_E_ARCHIVE_SCOPE/)
    assert.equal(kwRpLineageBlocked.text.includes('RP_SECRET_BODY_DO_NOT_LEAK'), false)

    const kwRpExplicit = await client.callTool('context_recall', { target: `@kw:RP_SECRET_KW_TOKEN?session=${rpAncSid}` }, childOfRpMeta)
    assert.equal(kwRpExplicit.isError, true)
    assert.match(kwRpExplicit.text, /DSH_E_ARCHIVE_SCOPE/)

    // (4e-ii) Real 4-hop chain tail hitting RP lineage AFTER passing Gate 6:
    // hop0 -> hop1 (general, HOP1_LEGAL_KW) -> hop2 -> hop3 -> hop4 (4-hop tail, HOP4_TAIL_RP_SECRET_KW) -> hop5 -> hop6 (RP via cwd .../isolated-domain)
    // Gate 6 inspects hop0 (walks 4 hops hop1..hop4 -> all general -> PASS);
    // buildAuthorizedLedgerSessions walks hop1 (general -> returned!) and skips hop2..hop4 (see hop6 RP within 4 hops -> silent skip, zero leak!).
    const rpDeepWs = path.join(dir, 'isolated-domain', 'novel-secret')
    fs.mkdirSync(rpDeepWs, { recursive: true })
    const hop6RpSid = 'sess-dt07-hop6-rp'
    const hop5Sid = 'sess-dt07-hop5'
    const hop4Sid = 'sess-dt07-hop4-tail'
    const hop3Sid = 'sess-dt07-hop3'
    const hop2Sid = 'sess-dt07-hop2'
    const hop1Sid = 'sess-dt07-hop1-legal'
    const hop0Sid = 'sess-dt07-hop0-caller'
    const hop0ConvId = 'conv-dt07-hop0-caller'
    writeSessionArtifact(storeHome, 'dt07', hop6RpSid, [
      { seq: 0, type: 'session/created', time: Date.now() - 9000, header: { id: hop6RpSid, cwd: rpDeepWs }, data: { header: { id: hop6RpSid, cwd: rpDeepWs } } },
    ])
    const mkLinkSess = (sidHere, parentHere) => writeSessionArtifact(storeHome, 'dt07', sidHere, [
      { seq: 0, type: 'session/created', time: Date.now() - 8000, header: { id: sidHere, cwd: ws, parentSessionId: parentHere }, data: { header: { id: sidHere, cwd: ws, parentSessionId: parentHere } } },
    ])
    mkLinkSess(hop5Sid, hop6RpSid)
    mkLinkSess(hop4Sid, hop5Sid)
    mkLinkSess(hop3Sid, hop4Sid)
    mkLinkSess(hop2Sid, hop3Sid)
    mkLinkSess(hop1Sid, hop2Sid)
    mkLinkSess(hop0Sid, hop1Sid)
    writeConvBinding(storeHome, hop0ConvId, hop0Sid, ws)
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-session-${hop1Sid}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: hop1Sid,
        updatedAt: 5000,
        spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['chain-legal'], keywords: ['HOP1_LEGAL_KW'], summary: '合法1跳前序祖先摘要 HOP1_LEGAL_SUMMARY' }],
      }, null, 2),
      'utf8',
    )
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-session-${hop4Sid}.json`),
      JSON.stringify({
        version: 1,
        dshSessionId: hop4Sid,
        updatedAt: 5000,
        spans: [{ fromTurn: 1, toTurn: 2, turns: '1..2', topics: ['chain-tail'], keywords: ['HOP4_TAIL_RP_SECRET_KW'], summary: '链尾RP血统机密 HOP4_TAIL_RP_SECRET_BODY' }],
      }, null, 2),
      'utf8',
    )
    const hop0Meta = { 'antigravity.google/conversation_id': hop0ConvId, 'antigravity.google/root_conversation_id': hop0ConvId }
    const hop1LegalRes = await client.callTool('context_recall', { target: '@kw:HOP1_LEGAL_KW' }, hop0Meta)
    assert.equal(hop1LegalRes.isError, false, `4-hop chain with RP tail must pass Gate 6 & return legal hop1 prefix, got: ${hop1LegalRes.text}`)
    assert.ok(hop1LegalRes.text.includes('HOP1_LEGAL_SUMMARY'))
    assert.equal(hop1LegalRes.text.includes('HOP4_TAIL_RP_SECRET_BODY'), false)
    const hop4SkippedRes = await client.callTool('context_recall', { target: '@kw:HOP4_TAIL_RP_SECRET_KW' }, hop0Meta)
    assert.equal(hop4SkippedRes.isError, false, '4-hop tail RP ancestor must be silently skipped during auto-walk')
    assert.equal(hop4SkippedRes.text.includes('HOP4_TAIL_RP_SECRET_BODY'), false, '4-hop tail RP ancestor ledger MUST NOT leak')

    // (4f) Corrupt/unreadable isolated-sessions.json (`unreadable: true` on fresh watcher) -> fail-closed DSH_E_ARCHIVE_SCOPE!
    fs.writeFileSync(rpStateFile, '{ corrupt json!!!', 'utf8')
    const corruptClient = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
    try {
      await corruptClient.handshake()
      const kwCorruptRp = await corruptClient.callTool('context_recall', { target: '@kw:CHILD_HOT_KW' }, childMeta)
      assert.equal(kwCorruptRp.isError, true)
      assert.match(kwCorruptRp.text, /DSH_E_ARCHIVE_SCOPE/)
      assert.equal(kwCorruptRp.text.includes('[compact:error'), false, '@kw DSH_E_ARCHIVE_SCOPE must use emitToolResult directly')
      const searchCorruptRp = await corruptClient.callTool('context_recall', { target: '@search', query: 'CHILD_HOT_KW' }, childMeta)
      assert.equal(searchCorruptRp.isError, true)
      assert.match(searchCorruptRp.text, /DSH_E_ARCHIVE_SCOPE/)
      assert.equal(searchCorruptRp.text.includes('[compact:error'), false, '@search DSH_E_ARCHIVE_SCOPE must align with @kw and use emitToolResult directly')
    } finally {
      await corruptClient.close()
    }
  } finally {
    await client.close()
  }

  // (5) Simulate old resident `globalThis.__AGY_COMPACT_SHARED_STATE__` missing all new fields -> hot-import mcp-server.mjs!
  const prevGlobalShared = globalThis.__AGY_COMPACT_SHARED_STATE__
  const prevHostBridge = globalThis.__AGY_COMPACT_HOST_BRIDGE__
  try {
    // Old v3.8 sharedState: deliberately missing lexiconIndexCache, invisibleAnchorCache, lexReloadCount, hbReloadCount, lastLex*, lastHb*!
    globalThis.__AGY_COMPACT_SHARED_STATE__ = {
      zstdSessionCache: new Map(),
      turnSearchIndexCache: new Map(),
      recallLoopGuard: new Map(),
      zstdDecompressCount: 0,
      vtReloadCount: 0,
      lastVtRevKey: '',
      lastVtUrl: '',
    }
    const hotMod = await import(`${pathToFileURL(MCP_SCRIPT).href}?hot=1&rev=dt07_old_shared_${Date.now()}`)
    const sh = globalThis.__AGY_COMPACT_SHARED_STATE__
    assert.ok(sh.lexiconIndexCache instanceof Map, 'Old sharedState MUST lazily backfill lexiconIndexCache')
    assert.ok(sh.invisibleAnchorCache instanceof Map, 'Old sharedState MUST lazily backfill invisibleAnchorCache')
    assert.equal(typeof sh.lexReloadCount, 'number')
    assert.equal(typeof sh.hbReloadCount, 'number')
    assert.equal(typeof sh.lastLexRevKey, 'string')
    assert.equal(typeof sh.lastHbRevKey, 'string')

    // Trigger prewarmRuntime via triggerHotReloadCheckForTest -> first init MUST append `?rev=` on BOTH lastLexUrl & lastHbUrl!
    const prevEnvDsh = process.env.DSH_HOME
    const prevEnvKb = process.env.LOCAL_KB_HOME
    process.env.DSH_HOME = storeHome
    process.env.LOCAL_KB_HOME = storeHome
    try {
      await hotMod.triggerHotReloadCheckForTest({ forceReload: false })
      assert.match(sh.lastLexUrl, /\?rev=/, 'First init of lexicon-index.mjs MUST include ?rev= URL cache-buster')
      assert.match(sh.lastHbUrl, /\?rev=/, 'First init of handoff-builder.mjs MUST include ?rev= URL cache-buster (never bare URL!)')

      // Populate both caches and verify hostBridge.reload() clears ALL 4 caches safely!
      sh.lexiconIndexCache.set('k1', { dummy: true })
      sh.invisibleAnchorCache.set('k2', { dummy: true })
      assert.equal(sh.lexiconIndexCache.size, 1)
      assert.equal(sh.invisibleAnchorCache.size, 1)
      await globalThis.__AGY_COMPACT_HOST_BRIDGE__.reload()
      assert.equal(sh.lexiconIndexCache.size, 0, 'hostBridge.reload() MUST clear lexiconIndexCache')
      assert.equal(sh.invisibleAnchorCache.size, 0, 'hostBridge.reload() MUST clear invisibleAnchorCache')
    } finally {
      if (prevEnvDsh === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevEnvDsh
      if (prevEnvKb === undefined) delete process.env.LOCAL_KB_HOME
      else process.env.LOCAL_KB_HOME = prevEnvKb
    }
  } finally {
    if (prevGlobalShared === undefined) delete globalThis.__AGY_COMPACT_SHARED_STATE__
    else globalThis.__AGY_COMPACT_SHARED_STATE__ = prevGlobalShared
    if (prevHostBridge === undefined) delete globalThis.__AGY_COMPACT_HOST_BRIDGE__
    else globalThis.__AGY_COMPACT_HOST_BRIDGE__ = prevHostBridge
  }
})

// ============================================================================
// 60. T-DT-08: Three Hygiene Fixes (P2-6, P2-7, Zero Real Handoffs Pollution) & Freeze Locks
// ============================================================================
test('60. T-DT-08: P2-6 lastCommittedToTurn, P2-7 disarmCommitNowSync updatedAt preservation & 13-file/import freeze locks', async () => {
  const compactIdxPath = path.join(DSH_COMPACT_ROOT, 'lib', 'index.js')
  const compactIdxMod = await import(pathToFileURL(compactIdxPath).href)

  // (1) Verify 13-file hygiene & top-level import freeze locks
  const mcpSrc = fs.readFileSync(MCP_SCRIPT, 'utf8')
  const mcpImports = [...mcpSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1])
  assert.deepEqual(mcpImports.sort(), ['node:readline', 'node:url'])
  const allPluginPaths = []
  const walkPlugin = (d, rel = '') => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name)
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walkPlugin(full, r)
      else allPluginPaths.push(r)
    }
  }
  walkPlugin(PLUGIN_ROOT)
  assert.equal(allPluginPaths.length, 16, `Plugin root must contain strictly 16 files, got ${allPluginPaths.length}`)
  assert.equal(allPluginPaths.some((p) => /\.bak|staging/i.test(p)), false, 'Zero .bak or staging files allowed in plugin root')

  // (2) P2-7: disarmCommitNowSync preserves rawObj.updatedAt & writes commitNowDisarmedAt (protects Era Guard 4 freshness)
  const dir = path.join(tmpRoot, 't-dt-08')
  const handoffsDir = path.join(dir, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  const sid = 'sess-dt08-p27'
  const ledgerPath = path.join(handoffsDir, `main-spans-session-${sid}.json`)
  const origUpdatedAt = 1_700_000_000_000
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({
      version: 1,
      dshSessionId: sid,
      commitNow: true,
      updatedAt: origUpdatedAt,
      spans: [{ fromTurn: 1, toTurn: 20, turns: '1..20', summary: 'old span without own updatedAt' }],
    }, null, 2),
    'utf8',
  )
  const bundle = compactIdxMod.loadAgyMainSpans({ id: sid, header: { id: sid } }, { handoffsDir })
  bundle.disarmCommitNowSync()
  const afterDisarm = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  assert.equal(afterDisarm.commitNow, false)
  assert.equal(afterDisarm.updatedAt, origUpdatedAt, 'P2-7: disarmCommitNowSync MUST preserve original updatedAt')
  assert.ok(Number(afterDisarm.commitNowDisarmedAt) > origUpdatedAt, 'P2-7: commitNowDisarmedAt must be recorded separately')

  // Verify Era written at origUpdatedAt + 1000 stays FRESH (Guard 4 passes because span did NOT inherit inflated disarm timestamp!)
  const reloadedSpans = builderMod.loadMainSpansLedgerSync(dir, '', sid)
  const eraCheck = builderMod.applyEraChaptersToEarlyBlocks(
    [{ isL1: false, line: '[Compact turns:1..20 origin:main] old span', rawLineWithoutFacet: '[Compact turns:1..20 origin:main] old span', blockTags: [], block: { turns: '1..20', origin: 'main' } }],
    [{ id: 'era_1_20', fromTurn: 1, toTurn: 20, turns: '1..20', summary: 'Era 1..20', updatedAt: origUpdatedAt + 1000 }],
    [],
    reloadedSpans,
    { protectedCutoffTurn: 100 },
  )
  assert.equal(eraCheck.filter((u) => u.kind === 'era').length, 1, 'P2-7: Era Guard 4 must remain fresh after disarmCommitNowSync')

  // (3) P2-6: commitSegmentedAgySpans skips span-too-small / no-closed-turn chunks cleanly and returns lastCommittedToTurn=0 when all skipped
  const openTurnOnlyEvents = [
    { seq: 0, type: 'user/message', surfaceOp: 'append', time: Date.now(), data: { turn: 4, content: [{ type: 'text', text: 'only open turn 4' }] } },
  ]
  const emptySess = {
    id: 'sess-dt08-p26',
    header: { id: 'sess-dt08-p26' },
    events: openTurnOnlyEvents,
    snapshotEvents: () => openTurnOnlyEvents,
    surface: { nodes: [0] },
    append() {},
  }
  const segRes = compactIdxMod.commitSegmentedAgySpans(emptySess, null, {
    compClosed: [1, 2, 3],
    config: {
      compactConfigDir: path.join(dir, 'context-compact'),
      logger: { warn() {} },
    },
  })
  assert.ok(segRes.chunks.length > 0, 'P2-6: compClosed:[1,2,3] must actually generate candidate chunks before skipping')
  assert.equal(segRes.committedList.length, 0)
  assert.equal(segRes.lastCommittedToTurn, 0, 'P2-6: all-skipped commitSegmentedAgySpans MUST return lastCommittedToTurn=0')
})

// ============================================================================
// 61. T-DT-09: Partial-Ledger Free-Text L1 Tail Fidelity & Progressive 4-Level Yielding
// ============================================================================
test('61. T-DT-09: Partial-ledger free-text L1 (1..20 with 1..10 in ledger) zero tail loss & progressive 4-level yielding (L1 3KB floor, L2 step-trim, L4+ fallback)', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  // (1) Free-text L1 (no bullet lines) covering turns 1..20 where mainSpans ONLY covers 1..10:
  //     turns 11..20 prose + anchors MUST be preserved verbatim via unpackedMissingLedger: true in 1B!
  const partialFreeTextL1Line = '[Epoch L1 turns:1..20 tok:~5k topics:arch] 前10轮底座重构；后10轮11..20排障关键结论 FREE_TEXT_TAIL_11_20_VERBATIM p-mxpart-7 0123456789abcdef0123456789abcdef01234567 [recall: @span:S1-100 turns:1..10] [recall: @span:S101-200 turns:11..20]'
  const partialFreeTextL1 = {
    isL1: true,
    line: partialFreeTextL1Line,
    rawLineWithoutFacet: partialFreeTextL1Line,
    blockTags: ['[recall: @span:S1-100 turns:1..10]', '[recall: @span:S101-200 turns:11..20]'],
    block: {
      level: 'L1',
      turns: '1..20',
      topics: ['arch'],
      origin: 'main',
      recallTags: ['[recall: @span:S1-100 turns:1..10]', '[recall: @span:S101-200 turns:11..20]'],
      text: partialFreeTextL1Line,
    },
  }
  const partialMainSpans = [
    { fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['arch'], summary: '【工程】账本1..10主摘要 | 【陪伴】1..10陪伴', updatedAt: 1000 },
  ]

  // 1a. Direct unpackPrebakedL1ToVirtualBlocks check
  const unpackedPartial = builderMod.unpackPrebakedL1ToVirtualBlocks([partialFreeTextL1], partialMainSpans)
  const missingEntry = unpackedPartial.virtualBlocks.find((vb) => vb?.unpackedMissingLedger === true)
  assert.ok(missingEntry, 'Free-text L1 partially covered by mainSpans (1..10 of 1..20) MUST emit unpackedMissingLedger: true entry')
  assert.equal(missingEntry.block?.unpackedMissingLedger, true)
  assert.ok(missingEntry.line.includes('FREE_TEXT_TAIL_11_20_VERBATIM'), 'Uncovered 11..20 free-text prose must survive verbatim')
  assert.ok(missingEntry.blockTags.includes('[recall: @span:S101-200 turns:11..20]'), 'Complete rbAllTags must be preserved on unpackedMissingLedger entry')
  assert.ok(missingEntry.blockTags.includes('[recall: @span:S1-100 turns:1..10]'))

  // 1b. Dual-track renderer WITH handoff-builder unpackPrebakedL1ToVirtualBlocks helper
  const dtPartialWithHelper = dualTrackMod.renderSection1DualTrack({
    renderedBlocks: [partialFreeTextL1],
    mainSpansList: partialMainSpans,
    budgetBytes: 80_000,
    budgetChars: 60_000,
    currentTurn: 30,
    helpers: {
      unpackPrebakedL1ToVirtualBlocks: builderMod.unpackPrebakedL1ToVirtualBlocks,
    },
  })
  const sec1BWithHelper = dtPartialWithHelper.text.split('### 1B. 工程热区\n')[1] || ''
  assert.ok(sec1BWithHelper.includes(partialFreeTextL1Line), '1B MUST preserve partial-ledger free-text L1 verbatim (zero tail loss & zero irreversible denoising)')
  assert.ok(sec1BWithHelper.includes('FREE_TEXT_TAIL_11_20_VERBATIM'))
  assert.ok(sec1BWithHelper.includes('@span:S101-200 turns:11..20'))

  // 1c. Dual-track renderer standalone fallback (`defaultUnpackPrebakedL1` without helpers)
  const dtPartialFallback = dualTrackMod.renderSection1DualTrack({
    renderedBlocks: [partialFreeTextL1],
    mainSpansList: partialMainSpans,
    budgetBytes: 80_000,
    budgetChars: 60_000,
    currentTurn: 30,
  })
  const sec1BFallback = dtPartialFallback.text.split('### 1B. 工程热区\n')[1] || ''
  assert.ok(sec1BFallback.includes('FREE_TEXT_TAIL_11_20_VERBATIM') && sec1BFallback.includes('@span:S101-200 turns:11..20'))

  // (2) Progressive 4-level yielding (`dynB > 0`):
  //     L1 shrinks 1C to 3KB floor and STOPS (never prematurely flips pointerOnly ahead of L2/L3);
  //     L2 progressively trims oldest 1A non-Pin while PRESERVING recent non-Pin companion prose!
  const progSpans = [
    {
      fromTurn: 1,
      toTurn: 5,
      turns: '1..5',
      topics: ['companion'],
      summary: '【陪伴】永久Pin豁免_PROGRESSIVE_PIN_KEPT',
      pinned: true,
      updatedAt: 1000,
    },
    ...Array.from({ length: 55 }, (_, i) => {
      const f = (i + 1) * 5 + 1
      const t = f + 4
      const ch = i + 1
      return {
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: [`cluster-p-${ch}`, `cluster-p-${(ch % 55) + 1}`],
        keywords: [`kw-alpha-${ch}`, `kw-beta-${ch}`, `kw-gamma-${ch}`, `kw-delta-${ch}`],
        summary: `【工程】第${ch}章系统架构演进与边界单测回归 ${'关键工程技术说明。'.repeat(6)} | 【陪伴】第${ch}章陪伴互动故事_${'深夜并肩打磨代码的温情细节。'.repeat(7)}`,
        updatedAt: 1001 + i,
      }
    }),
  ]

  // 2a. Moderate budget with `dynB > 0`: full output is ~28KB, shrinking 1C to 3KB still leaves ~4KB over -> L2 must trim 1A incrementally, NOT zero-wipe 1A & NOT pointerOnly 1C!
  const progRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: progSpans,
    renderedBlocks: [],
    budgetBytes: 18_000,
    budgetChars: 14_000,
    currentTurn: 320,
  })
  assert.equal(progRes.dualTrackStats.nonYieldOverflow, false, 'Progressive 4-level yielding must fit budget cleanly')
  assert.ok(Buffer.byteLength(progRes.text, 'utf8') <= 18_000)
  assert.ok(progRes.text.length <= 14_000)
  assert.ok(progRes.dualTrackStats.yieldStepsApplied.includes('L1:1C-floor'), `Expected L1:1C-floor in ${JSON.stringify(progRes.dualTrackStats.yieldStepsApplied)}`)
  assert.equal(progRes.dualTrackStats.yieldStepsApplied.includes('L1:1C-pointer'), false, 'L1 MUST NOT prematurely switch 1C to pointerOnly when dynB > 0')
  assert.equal(progRes.dualTrackStats.yieldStepsApplied.includes('L4+:1C-pointer'), false, 'L4+ pointer fallback must NOT run when L1+L2 already fit budget')
  assert.equal(progRes.dualTrackStats.yieldStepsApplied.includes('L2:1A-nonPin-zero'), false, 'L2 MUST NOT jump-zero 1A non-Pin')
  assert.ok(progRes.dualTrackStats.yieldStepsApplied.some((s) => s.startsWith('L2:1A-nonPin')), `Expected progressive L2 step in ${JSON.stringify(progRes.dualTrackStats.yieldStepsApplied)}`)
  // 1C still has real cluster lines (holding 3KB floor, NOT collapsed to 1-line pointer!)
  const progSec1C = progRes.text.split('### 1C. 工程关键词库\n')[1] || ''
  assert.ok(progSec1C.includes('- **cluster-p-'), `1C must hold 3KB lexicon floor with real cluster lines:\n${progSec1C}`)
  assert.ok(progRes.dualTrackStats.zone1CBytes <= 3_200, `1C must shrink to <= 3KB floor (+heading), got ${progRes.dualTrackStats.zone1CBytes}`)
  // 1A preserves Pin AND recent non-Pin companion prose (e.g. newest chapter 55) while dropping oldest chapter 1
  const progSec1A = progRes.text.split('### 1A. 陪伴专属长卷\n')[1]?.split('\n\n### 1B.')[0] || ''
  assert.ok(progSec1A.includes('PROGRESSIVE_PIN_KEPT'), 'Pin must remain intact in 1A')
  assert.ok(progSec1A.includes('第55章陪伴互动故事_'), 'L2 progressive trimming MUST preserve recent non-Pin companion prose instead of zeroing 1A')
  assert.equal(progSec1A.includes('第1章陪伴互动故事_'), false, 'L2 progressive trimming should drop oldest non-Pin companion lines first')
  assert.ok(progSec1A.includes('远古陪伴原文指针: @turn:'), 'Dropped oldest 1A lines must leave @turn pointer')

  // 2b. Multi-step L2 progressive tightening (hot-zone companion tail re-inclusion causes slight remaining overflow after iter 1 -> converges in >=2 steps while STILL keeping recent non-Pin!)
  const hotHeavyCompSpans = Array.from({ length: 10 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const ch = i + 1
    return {
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: [`hot-c-${ch}`],
      summary: `【工程】热区工程第${ch}章 | 【陪伴】热区陪伴第${ch}章_${'精细温情互动对话正文。'.repeat(28)}`,
      updatedAt: 2000 + i,
    }
  })
  const baselineHotRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: hotHeavyCompSpans,
    renderedBlocks: [],
    budgetBytes: 80_000,
    budgetChars: 60_000,
    currentTurn: 60,
  })
  const baseBytes = Buffer.byteLength(baselineHotRes.text, 'utf8')
  // Set budget slightly tight (~900B below baseline) so dropping 1A lines belonging to hot 1B blocks re-adds their companion tail into 1B on iter 1, requiring multi-step progressive tightening (or clean L2+L3) without jumping to zero!
  const multiStepRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: hotHeavyCompSpans,
    renderedBlocks: [],
    budgetBytes: baseBytes - 900,
    budgetChars: baselineHotRes.text.length,
    currentTurn: 60,
  })
  assert.equal(multiStepRes.dualTrackStats.nonYieldOverflow, false)
  assert.ok(Buffer.byteLength(multiStepRes.text, 'utf8') <= baseBytes - 900)
  assert.equal(multiStepRes.dualTrackStats.yieldStepsApplied.includes('L2:1A-nonPin-zero'), false)
  assert.ok(multiStepRes.text.includes('热区陪伴第10章_'), 'Newest hot companion line must survive progressive tightening')

  // 2c. Final fallback L4+:1C-pointer triggers ONLY AFTER L1 -> L2 -> L3 -> L4 when dynB > 0 yet fixed + 4 hot blocks + 3KB 1C still overflows!
  const tightL4PlusSpans = Array.from({ length: 35 }, (_, i) => {
    const f = i * 5 + 1
    const t = f + 4
    const ch = i + 1
    return {
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: [`l4p-cluster-${ch}`],
      keywords: [`l4p-kw-${ch}-a`, `l4p-kw-${ch}-b`, `l4p-kw-${ch}-c`],
      summary: `【工程】第${ch}章模块 ${'工程长正文说明。'.repeat(16)} | 【陪伴】第${ch}章互动`,
      lifecycle: ch === 1 ? 'active' : undefined,
      thread: ch === 1 ? '陈旧L4测试线' : undefined,
      updatedAt: 3000 + i,
    }
  })
  const l4PlusRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: tightL4PlusSpans,
    renderedBlocks: [],
    budgetBytes: 3_600,
    budgetChars: 3_000,
    currentTurn: 400,
  })
  const stepsL4P = l4PlusRes.dualTrackStats.yieldStepsApplied
  const idxL1Floor = stepsL4P.indexOf('L1:1C-floor')
  const idxL4Pointer = stepsL4P.indexOf('L4+:1C-pointer')
  const idxL3 = stepsL4P.findIndex((s) => s.startsWith('L3:1B-to-1C'))
  const idxL4 = stepsL4P.findIndex((s) => s.startsWith('L4:1D'))
  assert.ok(idxL1Floor >= 0, `Expected L1:1C-floor first in ${JSON.stringify(stepsL4P)}`)
  assert.ok(idxL3 > idxL1Floor, `Expected L3 after L1:1C-floor in ${JSON.stringify(stepsL4P)}`)
  assert.ok(idxL4 > idxL3, `Expected L4 after L3 in ${JSON.stringify(stepsL4P)}`)
  assert.ok(idxL4Pointer > idxL4, `Expected L4+:1C-pointer strictly AFTER L1..L4 in ${JSON.stringify(stepsL4P)}`)
  assert.equal(stepsL4P.includes('L1:1C-pointer'), false)

  // 2d. When dynB <= 0, L1 switches directly to L1:1C-pointer
  const dynZeroRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: progSpans,
    renderedBlocks: [
      {
        isL1: true,
        line: `[Epoch L1 turns:400..410 origin:main] ${'不可让位底座文本。'.repeat(260)} [recall: @span:S4000-4100 turns:400..410]`,
        rawLineWithoutFacet: `[Epoch L1 turns:400..410 origin:main] ${'不可让位底座文本。'.repeat(260)} [recall: @span:S4000-4100 turns:400..410]`,
        blockTags: ['[recall: @span:S4000-4100 turns:400..410]'],
        block: { level: 'L1', turns: '400..410', origin: 'main' },
      },
    ],
    budgetBytes: 5_000,
    budgetChars: 4_000,
    currentTurn: 420,
  })
  assert.ok(dynZeroRes.dualTrackStats.yieldStepsApplied.includes('L1:1C-pointer'), `Expected direct L1:1C-pointer when dynB <= 0, got ${JSON.stringify(dynZeroRes.dualTrackStats.yieldStepsApplied)}`)
})

// ============================================================================
// 62. T-DT-10: Reviewer-B Part 1/2 & Reviewer-C R2 Final Closure Regression Suite
// ============================================================================
test('62. T-DT-10: Exact-intersection sliced tags, 1A eviction/O(1) pointer/L2 exhaustion, 1B contiguous window, half-covered L1 Era guard, spanTag/bare S1-2 & standalone parserCaps', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  // (1) Reviewer-B Part 1 P0-1: Exact turn intersection (`rbIntervals ∩ existingTagIntervals ∩ [targetFrom, targetTo]`)
  // 1a. Cross-block merge in dual-track-renderer (`1..5` + `6..12` across `mainSpans` `1..10` + `11..12`) MUST NOT over-expand to `turns:1..10`!
  const crossRender = dualTrackMod.renderSection1DualTrack({
    mainSpansList: [
      { fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['arch'], summary: '【工程】跨物理块主章 1..10' },
      { fromTurn: 11, toTurn: 12, turns: '11..12', topics: ['arch'], summary: '【工程】尾部主章 11..12' },
    ],
    renderedBlocks: [
      {
        isL1: false,
        line: '[Compact turns:1..5 origin:auto] 物理块A [recall: @span:S1-50]',
        rawLineWithoutFacet: '[Compact turns:1..5 origin:auto] 物理块A [recall: @span:S1-50]',
        blockTags: ['[recall: @span:S1-50]'],
        block: { level: 'L0', turns: '1..5', origin: 'auto', recallTags: ['[recall: @span:S1-50]'] },
      },
      {
        isL1: false,
        line: '[Compact turns:6..12 origin:auto] 物理块B [recall: @span:S51-120]',
        rawLineWithoutFacet: '[Compact turns:6..12 origin:auto] 物理块B [recall: @span:S51-120]',
        blockTags: ['[recall: @span:S51-120]'],
        block: { level: 'L0', turns: '6..12', origin: 'auto', recallTags: ['[recall: @span:S51-120]'] },
      },
    ],
    budgetBytes: 80_000,
    budgetChars: 60_000,
    currentTurn: 20,
  })
  const line1To10 = crossRender.text.split('\n').find((l) => l.includes('跨物理块主章 1..10')) || ''
  const line11To12 = crossRender.text.split('\n').find((l) => l.includes('尾部主章 11..12')) || ''
  assert.ok(line1To10.includes('[recall: @span:S1-50 turns:1..5]'), `Expected exact intersection turns:1..5 on 1..10 line:\n${line1To10}`)
  assert.ok(line1To10.includes('[recall: @span:S51-120 turns:6..10]'), `Expected exact intersection turns:6..10 on 1..10 line:\n${line1To10}`)
  assert.equal(line1To10.includes('@span:S1-50 turns:1..10'), false, 'MUST NOT forge over-expanded S1-50 turns:1..10')
  assert.equal(line1To10.includes('@span:S51-120 turns:1..10'), false, 'MUST NOT forge over-expanded S51-120 turns:1..10')
  assert.ok(line11To12.includes('[recall: @span:S51-120 turns:11..12]'), `Expected exact intersection turns:11..12:\n${line11To12}`)
  assert.equal(line11To12.includes('S1-50'), false, 'Disjoint S1-50 MUST NOT attach to 11..12')

  // 1b. Narrow pre-sliced tags in handoff-builder `expandPhysicalBlocksByMainSpans` (`buildSlicedSpanTagsForSplitChild`)
  const expandedNarrow = builderMod.expandPhysicalBlocksByMainSpans(
    [
      {
        level: 'L0',
        turns: '1..10',
        origin: 'pending',
        recallTags: ['[recall: @span:S1-30 turns:1..3]', '[recall: @span:S31-100 turns:4..10]'],
        text: '[Compact turns:1..10 origin:pending] [待主模型回填] [recall: @span:S1-30 turns:1..3] [recall: @span:S31-100 turns:4..10]',
      },
    ],
    [
      { fromTurn: 1, toTurn: 6, turns: '1..6', topics: ['arch'], summary: '子切片 1..6' },
      { fromTurn: 7, toTurn: 10, turns: '7..10', topics: ['arch'], summary: '子切片 7..10' },
    ],
  )
  assert.equal(expandedNarrow.length, 2)
  assert.deepEqual(
    expandedNarrow[0].recallTags,
    ['[recall: @span:S1-30 turns:1..3]', '[recall: @span:S31-100 turns:4..6]'],
    `Narrow slice 1..3 + 4..10 intersected with 1..6 must NOT expand to 1..6, got ${JSON.stringify(expandedNarrow[0].recallTags)}`,
  )
  assert.deepEqual(
    expandedNarrow[1].recallTags,
    ['[recall: @span:S31-100 turns:7..10]'],
    `Narrow slice intersected with 7..10 must skip disjoint S1-30, got ${JSON.stringify(expandedNarrow[1].recallTags)}`,
  )

  // (2) Reviewer-B Part 1 P0-2 + Reviewer-C R2 P1: Zone 1A newest-first eviction, O(1) bounded `@turn` pointer <= 40KB, and >8-step L2 full exhaustion
  // 2a. Ancient huge Companion Era MUST be evicted BEFORE newest raw companion lines!
  const hugeAncientCompEra = {
    id: 'era_1_200',
    fromTurn: 1,
    toTurn: 200,
    turns: '1..200',
    kind: 'companion',
    summary: '【陪伴编年史】远古巨型陪伴编年史_' + '远古回顾段正文内容。'.repeat(1100), // ~33KB
    updatedAt: 999_999,
  }
  const newerRawCompSpans = Array.from({ length: 30 }, (_, i) => {
    const f = 201 + i * 2
    const t = f + 1
    return {
      fromTurn: f,
      toTurn: t,
      turns: `${f}..${t}`,
      topics: ['comp'],
      summary: `【工程】工程${i + 1} | 【陪伴】最新原生陪伴_${i + 1}_` + '珍贵近期对话细节。'.repeat(18),
      updatedAt: 1000 + i,
    }
  })
  const eraEvictRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: newerRawCompSpans,
    eraChaptersList: [hugeAncientCompEra],
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 300,
  })
  const sec1AEraEvict = eraEvictRes.text.split('### 1A. 陪伴专属长卷\n')[1]?.split('\n\n### 1B.')[0] || ''
  assert.ok(sec1AEraEvict.includes('最新原生陪伴_30_'), 'Newest raw companion prose MUST survive over huge ancient Companion Era')
  assert.equal(sec1AEraEvict.includes('远古巨型陪伴编年史_'), false, 'Ancient Companion Era must yield before evicting newest raw companion prose')
  assert.ok(Buffer.byteLength(sec1AEraEvict, 'utf8') <= 40_960, `Zone 1A non-Pin must stay <= 40KB, got ${Buffer.byteLength(sec1AEraEvict, 'utf8')}`)

  // 2b. Alternating eng/companion turns (100+ fragmented segments) -> O(1) folded `@turn:min..max` strictly < firstKeptRawTurn & <= 40KB!
  const alternatingSpans = Array.from({ length: 260 }, (_, i) => {
    const t = i + 1
    const hasComp = t % 2 === 0
    return {
      fromTurn: t,
      toTurn: t,
      turns: `${t}`,
      topics: [`alt-${i % 20}`],
      summary: hasComp
        ? `【工程】工程轮${t} | 【陪伴】交替陪伴第${t}轮_` + '温暖对话记录正文细节内容。'.repeat(16)
        : `【工程】纯工程轮${t}无陪伴正文`,
      updatedAt: 2000 + i,
    }
  })
  const altRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: alternatingSpans,
    renderedBlocks: [],
    budgetBytes: 160_000,
    budgetChars: 120_000,
    currentTurn: 900,
    protectedCutoffTurn: 200,
  })
  const altSec1A = altRes.text.split('### 1A. 陪伴专属长卷\n')[1]?.split('\n\n### 1B.')[0] || ''
  assert.ok(Buffer.byteLength(altSec1A, 'utf8') <= 40_960, `Alternating fragmented 1A MUST stay <= 40KB, got ${Buffer.byteLength(altSec1A, 'utf8')}`)
  const ptrM = /> 远古陪伴原文指针: @turn:([^\s（]+)/.exec(altSec1A)
  assert.ok(ptrM, `Expected O(1) folded @turn pointer in alternating 1A:\n${altSec1A.slice(-400)}`)
  assert.equal(ptrM[1].includes(','), false, `Fragmented >4-segment pointer MUST fold to single O(1) min..max range, got: ${ptrM[1]}`)
  const rangeParts = /^(\d+)\.\.(\d+)$/.exec(ptrM[1])
  assert.ok(rangeParts, `Expected min..max format, got: ${ptrM[1]}`)
  const maxDroppedT = Number(rangeParts[2])
  const firstKeptM = /- \[T(\d+)\] 交替陪伴第/.exec(altSec1A)
  assert.ok(firstKeptM, 'Expected kept recent raw companion lines')
  assert.ok(maxDroppedT < Number(firstKeptM[1]), `Folded pointer maxDropped (${maxDroppedT}) MUST be strictly < firstKeptRawTurn (${firstKeptM[1]})`)

  // 2c. L2 full exhaustion (>8 steps via Math.max(16, nonPinCount + 4)): hot-zone companion tail re-inclusion forces >8 steps,
  //     yet L2 runs all steps to 100% exhaust 1A non-Pin (`zone1ABytes === 0`) BEFORE escalating to L3!
  const l2ExhaustSpans = Array.from({ length: 10 }, (_, i) => ({
    fromTurn: i + 1,
    toTurn: i + 1,
    turns: String(i + 1),
    topics: [`l2ex-${i + 1}`],
    summary: `【工程】段${i + 1} | 【陪伴】L2耗尽测试陪伴_${i + 1}_${'温情细节记录。'.repeat(28)}`,
    updatedAt: 3000 + i,
  }))
  const l2Base = dualTrackMod.renderSection1DualTrack({
    mainSpansList: l2ExhaustSpans,
    renderedBlocks: [],
    budgetBytes: 80_000,
    budgetChars: 60_000,
    currentTurn: 20,
  })
  const l2BaseB = Buffer.byteLength(l2Base.text, 'utf8')
  const l2ExhaustRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: l2ExhaustSpans,
    renderedBlocks: [],
    budgetBytes: l2BaseB - 220,
    budgetChars: l2Base.text.length,
    currentTurn: 20,
  })
  const l2StepTag = l2ExhaustRes.dualTrackStats.yieldStepsApplied.find((s) => s.startsWith('L2:1A-nonPin(')) || ''
  const l2StepNum = Number(/^L2:1A-nonPin\((\d+)\)$/.exec(l2StepTag)?.[1] || 0)
  assert.ok(l2StepNum > 8, `Expected >8 progressive L2 steps (beyond old MAX_L2_ITERS=8), got ${JSON.stringify(l2ExhaustRes.dualTrackStats.yieldStepsApplied)}`)
  assert.equal(l2ExhaustRes.dualTrackStats.zone1ABytes, 0, 'Before escalating to L3, 1A non-Pin MUST be 100% exhausted (zone1ABytes === 0)')
  assert.equal(l2ExhaustRes.text.includes('### 1A. 陪伴专属长卷'), false, 'Fully exhausted non-Pin 1A must leave zero residual 1A lines before L3')
  assert.ok(l2ExhaustRes.dualTrackStats.yieldStepsApplied.some((s) => s.startsWith('L3:1B-to-1C')), `Expected L3 after 1A exhaustion, got ${JSON.stringify(l2ExhaustRes.dualTrackStats.yieldStepsApplied)}`)
  assert.equal(l2ExhaustRes.dualTrackStats.nonYieldOverflow, false)

  // (3) Reviewer-B Part 1 P1-1: Zone 1B contiguous recent window (`contiguousRecentOpen=false` prevents century-spanning tiny-block cherry-picking!)
  const contigSpans = [
    { fromTurn: 95, toTurn: 99, turns: '95..99', topics: ['legacy'], summary: '【工程】显式活跃主线 EXPLICIT_ACTIVE_KEPT', lifecycle: 'active', thread: '活跃主线', updatedAt: 100 },
    { fromTurn: 6, toTurn: 10, turns: '6..10', topics: ['ancient'], summary: '【工程】微小远古块 TINY_ANCIENT_CHERRY_PICK_GUARD', updatedAt: 101 },
    ...Array.from({ length: 8 }, (_, i) => {
      const f = 100 + i * 5
      const t = f + 4
      const ch = i + 1
      return {
        fromTurn: f,
        toTurn: t,
        turns: `${f}..${t}`,
        topics: [`rec-${ch}`],
        summary: `【工程】近期重型章_${ch}_${'详尽近期架构上下文正文内容。'.repeat(65)}`, // ~2.7KB each -> 5 blocks fit (~13.5KB), 6th overflows 14KB & closes contiguousRecentOpen!
        updatedAt: 200 + i,
      }
    }),
  ]
  const contigRes = dualTrackMod.renderSection1DualTrack({
    mainSpansList: contigSpans,
    renderedBlocks: [],
    budgetBytes: 120_000,
    budgetChars: 90_000,
    currentTurn: 150,
  })
  const contigSec1B = contigRes.text.split('### 1B. 工程热区\n')[1]?.split(/\n\n### 1[CD]\./)[0] || ''
  assert.ok(contigSec1B.includes('近期重型章_8_'), 'Newest recent block must be in 1B')
  assert.ok(contigSec1B.includes('EXPLICIT_ACTIVE_KEPT'), 'Explicit lifecycle==="active" block fitting budget must still enter 1B')
  assert.equal(contigSec1B.includes('TINY_ANCIENT_CHERRY_PICK_GUARD'), false, 'Tiny ancient non-active block MUST NOT be cherry-picked into 1B after contiguous window closes')

  // (4) Reviewer-B Part 2 P1-2 + P2-1 + P2-3 + Hunch 2:
  // 4a. `lexicon-index.mjs` spanTag / span fallback compatibility
  const invIdx = lexiconMod.buildInvisibleAnchorIndex({
    mainSpans: [],
    backfillEntries: [
      { turns: '1..5', spanTag: '[recall: @span:S10-20]', facets: { m: {}, r: [], sym: ['symSpanTagOnly'], anc: [] } },
      { turns: '6..10', span: '@span:S21-30', facets: { m: {}, r: [], sym: ['symBareSpanOnly'], anc: [] } },
    ],
  })
  const hitSpanTag = lexiconMod.queryInvisibleAnchorIndex(invIdx, 'symSpanTagOnly')
  const hitBareSpan = lexiconMod.queryInvisibleAnchorIndex(invIdx, 'symBareSpanOnly')
  assert.equal(hitSpanTag[0]?.recallTag, '[recall: @span:S10-20]', 'lexicon-index must honor entry.spanTag fallback')
  assert.equal(hitBareSpan[0]?.recallTag, '@span:S21-30', 'lexicon-index must honor entry.span fallback')

  // 4b. MCP write-side half-covered `isL1` symmetric validation + bare `S1-2` recall + `summaries_only` fallback mainSpans injection
  const dir = path.join(tmpRoot, 't-dt-10')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const convHalfL1 = 'conv-dt10-half-l1'
  const sidHalfL1 = 'sess-dt10-half-l1'
  const mainEvents10 = buildMultiStageSessionEvents(sidHalfL1, ws, { stageCount: 2 })
  writeSessionArtifact(storeHome, 'dt10', sidHalfL1, mainEvents10)
  writeConvBinding(storeHome, convHalfL1, sidHalfL1, ws)
  const firstCpEv = mainEvents10.find((ev) => ev?.type === 'context/compacted' || ev?.data?.compacted || /@span:S\d+-\d+/.test(JSON.stringify(ev)))
  const bareSpanMatch = /S\d+-\d+/.exec(JSON.stringify(firstCpEv || mainEvents10))
  const bareSpanId = bareSpanMatch ? bareSpanMatch[0] : 'S1-2'

  // Seed handoff with half-covered L1 (turns:1..20) while main-spans ONLY covers 1..10, at currentTurn=900 (cutoff=300)
  writeStagedHandoff(storeHome, convHalfL1, {
    version: 1,
    handoffId: 'ho-dt10-half-l1',
    conversationId: convHalfL1,
    dshSessionId: sidHalfL1,
    parserCaps: ['dual-track-v1'],
    currentTurn: 900,
    createdAt: Date.now(),
    summaryBlocks: [
      {
        level: 'L1',
        turns: '1..20',
        origin: 'main',
        recallTags: ['[recall: @span:S1-200 turns:1..20]'],
        text: '[Epoch L1 turns:1..20] 半覆盖L1正文_11_20未入账 [recall: @span:S1-200 turns:1..20]',
      },
    ],
    recallTags: ['[recall: @span:S1-200 turns:1..20]'],
    recentTurns: [{ turn: 900, user: 'u900', assistant: 'a900' }],
  })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convHalfL1}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convHalfL1,
      dshSessionId: sidHalfL1,
      updatedAt: 5000,
      spans: [
        { fromTurn: 1, toTurn: 10, turns: '1..10', topics: ['arch'], summary: 'BARE_SPAN_LEDGER_SUMMARY_1_10', updatedAt: 5000 },
      ],
    }, null, 2),
    'utf8',
  )

  const client10 = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client10.handshake()
    const meta10 = { 'antigravity.google/conversation_id': convHalfL1, 'antigravity.google/root_conversation_id': convHalfL1 }
    // Half-covered L1 (1..20, ledger only 1..10): era_1_10 and era_1_15 MUST be rejected with COMPACT_E_ERA_BOUNDARY!
    const rej1To10 = await client10.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 10, topics: ['arch'], summary: '非法切割半覆盖L1 1..10' }],
    }, meta10)
    assert.equal(rej1To10.isError, true)
    assert.match(rej1To10.text, /COMPACT_E_ERA_BOUNDARY/, `Expected COMPACT_E_ERA_BOUNDARY for era 1..10 on half-covered L1 1..20, got: ${rej1To10.text}`)

    const rej1To15 = await client10.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 15, topics: ['arch'], summary: '非法切割半覆盖L1 1..15' }],
    }, meta10)
    assert.equal(rej1To15.isError, true)
    assert.match(rej1To15.text, /COMPACT_E_ERA_BOUNDARY/, `Expected COMPACT_E_ERA_BOUNDARY for era 1..15 on half-covered L1 1..20, got: ${rej1To15.text}`)

    const rej1To20 = await client10.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 20, topics: ['arch'], summary: '非法覆盖未入账11..20' }],
    }, meta10)
    assert.equal(rej1To20.isError, true)
    assert.match(rej1To20.text, /COMPACT_E_ERA_UNCOVERED/, `Expected COMPACT_E_ERA_UNCOVERED for era 1..20 on half-covered L1, got: ${rej1To20.text}`)

    // Bare `S<start>-<end>` (without `@span:` prefix!) with mode: 'summaries_only' hits direct main-spans recall!
    const bareSpanRes = await client10.callTool('context_recall', { target: bareSpanId, mode: 'summaries_only' }, meta10)
    assert.equal(bareSpanRes.isError, false, `Bare span target "${bareSpanId}" with summaries_only must succeed, got: ${bareSpanRes.text}`)
    assert.ok(bareSpanRes.text.includes('BARE_SPAN_LEDGER_SUMMARY_1_10'), `Bare span target "${bareSpanId}" must hit direct main-spans summary:\n${bareSpanRes.text}`)

    // `summaries_only` fallback to rt.executeRecall (`target: "@index"`) receives injected `compactConfig.mainSpans`
    const fallbackIdxRes = await client10.callTool('context_recall', { target: '@index', mode: 'summaries_only' }, meta10)
    assert.equal(fallbackIdxRes.isError, false, `summaries_only fallback @index must succeed, got: ${fallbackIdxRes.text}`)
    assert.ok(fallbackIdxRes.text.includes('BARE_SPAN_LEDGER_SUMMARY_1_10'), `summaries_only fallback @index must receive injected mainSpans:\n${fallbackIdxRes.text}`)
  } finally {
    await client10.close()
  }

  // 4c. Hunch 2: archiveStandaloneAgyCheckpoint writes `parserCaps: ['dual-track-v1']` into handoff-<convId>.json
  const convPure = 'conv-dt10-pure-agy'
  const brainPure = path.join(dir, 'brain', convPure)
  const trPure = path.join(brainPure, '.system_generated', 'logs', 'transcript_full.jsonl')
  fs.mkdirSync(path.dirname(trPure), { recursive: true })
  const pureLines = [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-06T10:00:00Z', user_input: { items: [{ text: '纯AGY测试第1轮提问' }] } }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-06T10:00:05Z', planner_response: { response: '纯AGY测试第1轮回复结论' } }),
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-06T10:01:00Z', user_input: { items: [{ text: '纯AGY测试第2轮提问' }] } }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-06T10:01:05Z', planner_response: { response: '纯AGY测试第2轮回复结论' } }),
  ]
  fs.writeFileSync(trPure, `${pureLines.join('\n')}\n`, 'utf8')
  const pureArch = await builderMod.archiveStandaloneAgyCheckpoint({
    conversationId: convPure,
    transcriptPath: trPure,
    artifactDirectoryPath: brainPure,
    workspacePaths: [ws],
    cwd: ws,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.ok(pureArch.handoffPath && fs.existsSync(pureArch.handoffPath))
  const pureHandoffJson = JSON.parse(fs.readFileSync(pureArch.handoffPath, 'utf8'))
  assert.deepEqual(pureHandoffJson.parserCaps, ['dual-track-v1'], 'archiveStandaloneAgyCheckpoint MUST write parserCaps: ["dual-track-v1"]')
})

// ============================================================================
// 63. T-S2-01: Stage 2 Schema Validation, Structured Persistence & Size Hard-Caps
// ============================================================================
test('63. T-S2-01: Stage 2 inputSchema delta <=1.4KB, AGENTS.md <=4.5KB, 7 span fields + era kind persistence, redaction/clipping & invalid-args rejection', async () => {
  const dir = path.join(tmpRoot, 't-s2-01')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const convId = 'conv-s201-main'
  const sid = 'sess-s201-main'
  writeConvBinding(storeHome, convId, sid, ws)
  writeSessionArtifact(storeHome, 's201', sid, buildMultiStageSessionEvents(sid, ws, { stageCount: 2 }))
  // Seed turns 1..20 so era_spans 1..20 is valid at currentTurn=700 (cutoff=100)
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-s201',
    conversationId: convId,
    dshSessionId: sid,
    parserCaps: ['dual-track-v1'],
    currentTurn: 700,
    createdAt: Date.now(),
    summaryBlocks: [],
    recallTags: [],
    recentTurns: [{ turn: 700, user: 'u700', assistant: 'a700' }],
  })

  // Size hard-cap checks: AGENTS.md <= 4.5 KB (4608B)
  const rulesPath = path.join(PLUGIN_ROOT, 'rules', 'AGENTS.md')
  const rulesBytes = fs.statSync(rulesPath).size
  const rulesTxt = fs.readFileSync(rulesPath, 'utf8')
  assert.ok(rulesBytes <= 4608, `rules/AGENTS.md (${rulesBytes}B) MUST be <= 4608B (4.5 KB)`)
  assert.ok(rulesTxt.includes('resolve_threads') && rulesTxt.includes('kind: "companion"') && rulesTxt.includes('[@eng:<kw>]'))

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    const hs = await client.handshake()
    const ccTool = hs.listRes.result.tools.find((t) => t.name === 'context_compact')
    assert.ok(ccTool)
    const schemaBytes = Buffer.byteLength(JSON.stringify(ccTool.inputSchema), 'utf8')
    const schemaDelta = schemaBytes - 3266
    assert.ok(schemaDelta <= 1433, `inputSchema delta (${schemaDelta}B; total ${schemaBytes}B) MUST be <= 1433B (1.4 KB)`)
    const spanProps = ccTool.inputSchema.properties.spans.items.properties
    for (const k of ['companion', 'keywords', 'cluster', 'links', 'thread', 'lifecycle', 'pinned']) {
      assert.ok(spanProps[k], `Missing Stage 2 span schema property: ${k}`)
    }
    assert.ok(ccTool.inputSchema.properties.era_spans.items.properties.kind, 'Missing era_spans.kind')
    assert.ok(ccTool.inputSchema.properties.resolve_threads, 'Missing top-level resolve_threads')

    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    // Reject invalid structured arguments immediately with COMPACT_E_INVALID_ARGS (0 disk write!)
    const badPayloads = [
      { spans: [{ turns: '1..5', summary: 'x', lifecycle: 'invalid' }] },
      { spans: [{ turns: '1..5', summary: 'x', pinned: 'yes' }] },
      { spans: [{ turns: '1..5', summary: 'x', keywords: [] }] },
      { spans: [{ turns: '1..5', summary: 'x', links: [] }] },
      { spans: [{ turns: '1..5', summary: 'x', keywords: [''] }] },
      { resolve_threads: [] },
      { resolve_threads: [{ thread: 'auth', lifecycle: 'active' }] },
      { resolve_threads: [{ lifecycle: 'done' }] },
      { era_spans: [{ from_turn: 1, to_turn: 15, summary: 'bad kind', kind: 'unknown' }] },
    ]
    for (const bad of badPayloads) {
      const r = await client.callTool('context_compact', bad, meta)
      assert.equal(r.isError, true, `Expected COMPACT_E_INVALID_ARGS for ${JSON.stringify(bad)}`)
      assert.match(r.text, /COMPACT_E_INVALID_ARGS/)
    }
    const ledgerFile = path.join(handoffsDir, `main-spans-${convId}.json`)
    assert.equal(fs.existsSync(ledgerFile), false, 'Invalid payloads MUST NOT write partial ledger files')

    // Valid Stage 2 structured write (all 7 fields + redaction + newline flatten + clipping + dedup) + legacy span + companion era
    const longComp = `【陪伴】第一行含秘密 adc-demo-00000001.json 与 {{brace}}\n第二行 [@eng:stage2-schema] ${'陪伴长文细节。'.repeat(120)}`
    const longKw = `✅\uFE0F stage2-schema（${'超长括注描述内容'.repeat(12)}）`
    const okWrite = await client.callTool('context_compact', {
      spans: [
        {
          turns: '1..10',
          topics: ['context-compact'],
          summary: '【工程】完成 Stage 2 结构化写入闭环',
          companion: longComp,
          keywords: [longKw, 'stage2-schema', '📌 dual-track', '❌ legacy-hack'],
          cluster: 'Context-Compact',
          links: ['Context-Compact', 'Relay Dispatch', 'local-kb'],
          thread: 'Auth/Stage2 Core',
          lifecycle: 'active',
          pinned: true,
        },
        {
          turns: '11..20',
          topics: ['legacy-compat'],
          summary: '【工程】旧式无新字段调用 100% 兼容',
        },
      ],
      era_spans: [
        {
          from_turn: 1,
          to_turn: 20,
          topics: ['companion'],
          summary: '【陪伴编年史】前20轮陪伴高光汇总。',
        },
      ],
    }, meta)
    assert.equal(okWrite.isError, false, `Valid Stage 2 write failed: ${okWrite.text}`)

    // Read back via disk AND loadMainSpansLedgerSync
    const diskLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
    const sp1 = diskLedger.spans.find((s) => s.turns === '1..10')
    assert.ok(sp1)
    assert.equal(sp1.cluster, 'context-compact')
    assert.deepEqual(sp1.links, ['relay-dispatch', 'local-kb'], 'links must normalize slugs & exclude self-cluster')
    assert.equal(sp1.thread, 'auth/stage2-core')
    assert.equal(sp1.lifecycle, 'active')
    assert.equal(sp1.pinned, true)
    assert.equal(sp1.companion.includes('\n'), false, 'companion must flatten newlines')
    assert.equal(sp1.companion.startsWith('【陪伴】'), false, 'companion must strip leading 【陪伴】 prefix')
    assert.equal(sp1.companion.includes('adc-demo-00000001.json'), false, 'companion must redact secrets')
    assert.equal(sp1.companion.includes('{{brace}}'), false, 'companion must flatten braces')
    assert.ok(Buffer.byteLength(sp1.companion, 'utf8') <= 1600, `companion (${Buffer.byteLength(sp1.companion, 'utf8')}B) must be <= 1600B`)
    assert.equal(sp1.keywords.length, 3, 'Duplicate bare stage2-schema must be deduped while preserving polarized entry')
    assert.ok(sp1.keywords[0].startsWith('✅') && Buffer.byteLength(sp1.keywords[0], 'utf8') <= 96)
    assert.equal(diskLedger.eraChapters[0]?.kind, 'companion', '【陪伴编年史】 prefix must auto-fill era kind="companion"')

    const reloaded = builderMod.loadMainSpansLedgerSync(storeHome, convId, sid)
    const rSp1 = reloaded.find((s) => s.turns === '1..10')
    assert.equal(rSp1?.thread, 'auth/stage2-core')
    assert.equal(rSp1?.pinned, true)
    assert.equal(rSp1?.lifecycle, 'active')
  } finally {
    await client.close()
  }
})

// ============================================================================
// 64. T-S2-02: foldSpanList Multi-Span Pre-Fold, Steer-Rewind Companion & Slice Inheritance,
//     Anti-Downgrade, Explicit Unpin + Era Guard 4 + Physical Handoff Pin Deletion
// ============================================================================
test('64. T-S2-02: foldSpanList multi-span pre-fold, Steer-Rewind companion & slice inheritance, Case 1/2 anti-downgrade, unpin Era Guard 4 & handoff delete', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  const dir = path.join(tmpRoot, 't-s2-02')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const convId = 'conv-s202-fold'
  const sid = 'sess-s202-fold'
  writeConvBinding(storeHome, convId, sid, ws)

  // Archive with steer on Turn 12 (timestamp 90_000 > span updatedAt 50_000) and open Turn 13
  const events = [
    { seq: 0, type: 'session/created', time: 1000, header: { id: sid, cwd: ws }, data: { header: { id: sid, cwd: ws } } },
    { seq: 1, type: 'turn/start', time: 2000, data: { turn: 10 } },
    { seq: 2, type: 'turn/end', time: 2500, data: { turn: 10 } },
    { seq: 3, type: 'turn/start', time: 3000, data: { turn: 11 } },
    { seq: 4, type: 'turn/end', time: 3500, data: { turn: 11 } },
    { seq: 5, type: 'turn/start', time: 4000, data: { turn: 12 } },
    { seq: 6, type: 'user/message', surfaceOp: 'append', time: 4100, data: { turn: 12, content: [{ type: 'text', text: 'turn 12' }] } },
    { seq: 7, type: 'assistant/message', surfaceOp: 'append', time: 4200, data: { turn: 12, message: { role: 'assistant', content: [{ type: 'text', text: 'reply 12' }] } } },
    { seq: 8, type: 'agent/inbox/spliced', time: 90_000, data: { turn: 12, target: 'next-step', inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '补充修改 T12' }] }] } },
    { seq: 9, type: 'turn/end', time: 91_000, data: { turn: 12 } },
    { seq: 10, type: 'turn/start', time: 92_000, data: { turn: 13 } },
    { seq: 11, type: 'user/message', surfaceOp: 'append', time: 92_100, data: { turn: 13, content: [{ type: 'text', text: 'turn 13' }] } },
  ]
  writeSessionArtifact(storeHome, 's202', sid, events)

  // Seed prior ledger with:
  // - 1..3 (auth, active) + 4..6 (auth, done, resolvedAt: 12000) -> Case 1 wide cover 1..7 MUST keep 'done'+resolvedAt!
  // - 30..35 (coarse chapter for Case 2 inner revision union)
  // - 40..42 (pinned) & 43..45 (unpinned) for 1-to-N split & unsplittable multi-span handoff unpin tests
  const ledgerPath = path.join(handoffsDir, `main-spans-${convId}.json`)
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({
      version: 1,
      conversationId: convId,
      dshSessionId: sid,
      updatedAt: 50_000,
      spans: [
        { fromTurn: 1, toTurn: 3, turns: '1..3', topics: ['auth'], thread: 'auth-flow', cluster: 'auth', lifecycle: 'active', keywords: ['✅ keep-pol', 'old-only'], summary: '【工程】auth 初版 active', updatedAt: 10_000 },
        { fromTurn: 4, toTurn: 6, turns: '4..6', topics: ['auth'], thread: 'auth-flow', cluster: 'auth', lifecycle: 'done', resolvedAt: 12_000, resolvedNote: '已结案', summary: '【工程】auth 终版 done', updatedAt: 11_000 },
        { fromTurn: 30, toTurn: 35, turns: '30..35', topics: ['coarse'], cluster: 'coarse-mod', isCoarseChapter: true, companion: '粗章原伴', keywords: ['✅ coarse-pol'], links: ['alpha-link'], summary: '【工程】粗章 30..35', updatedAt: 20_000 },
        { fromTurn: 40, toTurn: 42, turns: '40..42', topics: ['pin'], pinned: true, summary: '【陪伴】创世重要约定 PIN_TO_UNPIN', updatedAt: 25_000 },
        { fromTurn: 43, toTurn: 46, turns: '43..46', topics: ['pin'], summary: '【工程】跨边界相邻块 43..46', updatedAt: 25_000 },
      ],
      eraChapters: [
        { id: 'era_40_45', fromTurn: 40, toTurn: 45, turns: '40..45', kind: 'companion', summary: '【陪伴编年史】旧陪伴Era 40..45', updatedAt: 30_000 },
      ],
    }, null, 2),
    'utf8',
  )

  const hoPath = writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-s202',
    conversationId: convId,
    dshSessionId: sid,
    parserCaps: ['dual-track-v1'],
    createdAt: 40_000,
    summaryBlocks: [
      // Unsplittable multi-span block (turns 40..45 straddled by 43..46 -> matchSpans.length === 2, cannot split!)
      {
        level: 'L0',
        turns: '40..45',
        origin: 'main',
        pinned: true,
        recallTag: '[recall: @span:S400-450 turns:40..45]',
        text: '[Compact turns:40..45 origin:main] 不可拆多跨度旧块 40..45 [recall: @span:S400-450 turns:40..45]',
      },
      // 1-to-N splittable block (turns 40..46 covered cleanly by 40..42 + 43..46)
      {
        level: 'L0',
        turns: '40..46',
        origin: 'pending',
        pinned: true,
        recallTag: '[recall: @span:S400-460 turns:40..46]',
        text: '[Compact turns:40..46 origin:pending] [待主模型回填] [recall: @span:S400-460 turns:40..46]',
      },
    ],
    recallTags: ['[recall: @span:S400-450 turns:40..45]', '[recall: @span:S400-460 turns:40..46]'],
    recentTurns: [],
  })

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    // (1) Case 1 multi-span pre-fold (1..7 covers active 1..3 + done 4..6) + Case 1 replace anti-downgrade
    const wideRes = await client.callTool('context_compact', {
      spans: [{ turns: '1..7', allow_overwrite: true, keywords: ['keep-pol', 'new-kw'], summary: '【工程】合并覆盖 1..7' }],
    }, meta)
    assert.equal(wideRes.isError, false, wideRes.text)
    let led = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    const spWide = led.spans.find((s) => s.turns === '1..7')
    assert.equal(spWide?.lifecycle, 'done', 'Newer done span MUST beat older active span during Case 1 multi-span pre-fold!')
    assert.equal(spWide?.resolvedAt, 12_000)
    assert.equal(spWide?.resolvedNote, '已结案')
    assert.deepEqual(spWide?.keywords, ['✅ keep-pol', 'new-kw'], 'Case 1 replace must protect polarized term from bare downgrade & replace old-only')

    // (2) Case 2 coarse inner revision (turn 31 inside 30..35): union keywords with anti-downgrade + union links + concat companion
    const revRes = await client.callTool('context_compact', {
      spans: [{ turns: '31', allow_overwrite: true, keywords: ['coarse-pol', 'rev-added'], links: ['beta-link'], companion: '修订追加陪伴', summary: '补充 T31 工程修订' }],
    }, meta)
    assert.equal(revRes.isError, false, revRes.text)
    led = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    const spCoarse = led.spans.find((s) => s.turns === '30..35')
    assert.deepEqual(spCoarse?.keywords, ['✅ coarse-pol', 'rev-added'])
    assert.deepEqual(spCoarse?.links, ['alpha-link', 'beta-link'])
    assert.equal(spCoarse?.companion, '粗章原伴；修订追加陪伴')

    // (3) Explicit unpin (`pinned: false`) refreshes updatedAt -> invalidates stale Companion Era (Guard 4) AND physically deletes `pinned` in handoff (BOTH unsplittable multi-span & 1-to-N split blocks)!
    const unpinRes = await client.callTool('context_compact', {
      spans: [{ turns: '40..42', allow_overwrite: true, pinned: false, summary: '【陪伴】解除 Pin 40..42' }],
    }, meta)
    assert.equal(unpinRes.isError, false, unpinRes.text)
    led = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    const spUnpinned = led.spans.find((s) => s.turns === '40..42')
    assert.equal('pinned' in spUnpinned, false, 'Unpinned span must omit pinned key')
    assert.equal('_explicitUnpin' in spUnpinned, false, 'Transient _explicitUnpin must NEVER serialize to disk')
    assert.ok(spUnpinned.updatedAt > 30_000, 'Explicit unpin MUST assign fresh updatedAt > stale Era updatedAt (Guard 4)')
    const hoAfter = JSON.parse(fs.readFileSync(hoPath, 'utf8'))
    assert.ok(hoAfter.summaryBlocks.some((b) => b.turns === '40..45'), 'Unsplittable multi-span block 40..45 must remain unsplittable')
    assert.ok(hoAfter.summaryBlocks.some((b) => b.turns === '40..42') && hoAfter.summaryBlocks.some((b) => b.turns === '43..46'), '1-to-N block 40..46 must split into 40..42 + 43..46')
    for (const blk of hoAfter.summaryBlocks) {
      assert.equal('pinned' in blk, false, `Handoff block turns:${blk.turns} must physically delete pinned after unpin!`)
    }
    const renderAfterUnpin = dualTrackMod.renderSection1DualTrack({
      mainSpansList: led.spans,
      eraChaptersList: led.eraChapters,
      renderedBlocks: hoAfter.summaryBlocks.map((b) => ({ isL1: false, line: b.text, blockTags: [b.recallTag], block: b })),
      currentTurn: 100,
    })
    assert.equal(renderAfterUnpin.text.includes('[PIN T40..42]'), false, 'Unpinned span must exit Pin Vault')
    assert.equal(renderAfterUnpin.text.includes('旧陪伴Era 40..45'), false, 'Stale Companion Era MUST be invalidated by Guard 4 after unpin!')

    // (4) Isolated Steer-Rewind widening 10..12 -> 10..13 preserves companion, thread, cluster; then explicit companion:"" clears it!
    const convSteer = 'conv-s202-steer'
    const sidSteer = 'sess-s202-steer'
    writeConvBinding(storeHome, convSteer, sidSteer, ws)
    writeSessionArtifact(storeHome, 's202', sidSteer, events.map((ev) => (
      ev.type === 'session/created'
        ? { ...ev, header: { id: sidSteer, cwd: ws }, data: { header: { id: sidSteer, cwd: ws } } }
        : ev
    )))
    const steerLedgerPath = path.join(handoffsDir, `main-spans-${convSteer}.json`)
    fs.writeFileSync(
      steerLedgerPath,
      JSON.stringify({
        version: 1,
        conversationId: convSteer,
        dshSessionId: sidSteer,
        updatedAt: 50_000,
        spans: [
          { fromTurn: 10, toTurn: 12, turns: '10..12', topics: ['steer'], thread: 'steer-line', cluster: 'steer-mod', companion: '深夜并肩调试', keywords: ['✅ steer-kw'], summary: '【工程】旧前沿 10..12', updatedAt: 50_000 },
        ],
      }, null, 2),
      'utf8',
    )
    const metaSteer = { 'antigravity.google/conversation_id': convSteer, 'antigravity.google/root_conversation_id': convSteer }
    const steerRes = await client.callTool('context_compact', {
      spans: [{ turns: 'auto', summary: '【工程】Steer 扩窗续写纯工程 10..13' }],
    }, metaSteer)
    assert.equal(steerRes.isError, false, steerRes.text)
    assert.match(steerRes.text, /Steer-Rewind/)
    let steerLed = JSON.parse(fs.readFileSync(steerLedgerPath, 'utf8'))
    const spSteer = steerLed.spans.find((s) => s.turns === '10..13')
    assert.equal(spSteer?.companion, '深夜并肩调试', 'Steer-Rewind pure-eng widening MUST preserve prior span.companion!')
    assert.equal(spSteer?.thread, 'steer-line')
    assert.equal(spSteer?.cluster, 'steer-mod')

    const clearCompRes = await client.callTool('context_compact', {
      spans: [{ turns: '10..13', allow_overwrite: true, companion: '', summary: '【工程】显式清空 companion 10..13' }],
    }, metaSteer)
    assert.equal(clearCompRes.isError, false, clearCompRes.text)
    steerLed = JSON.parse(fs.readFileSync(steerLedgerPath, 'utf8'))
    const spCleared = steerLed.spans.find((s) => s.turns === '10..13')
    assert.equal('companion' in spCleared, false, 'Explicit companion:"" must clear companion field')
    assert.equal('_explicitClearCompanion' in spCleared, false, 'Transient _explicitClearCompanion must NEVER serialize to disk')
  } finally {
    await client.close()
  }

  // (5) Steer-Rewind slicing right frontier of coarse chapter (`20..25` with steer on T24 -> left `20..23`, right `24..26` inherits thread/cluster only!)
  const convSlice = 'conv-s202-slice'
  const sidSlice = 'sess-s202-slice'
  writeConvBinding(storeHome, convSlice, sidSlice, ws)
  writeSessionArtifact(storeHome, 's202', sidSlice, [
    { seq: 0, type: 'session/created', time: 1000, header: { id: sidSlice, cwd: ws }, data: { header: { id: sidSlice, cwd: ws } } },
    { seq: 1, type: 'turn/start', time: 2000, data: { turn: 24 } },
    { seq: 2, type: 'agent/inbox/spliced', time: 95_000, data: { turn: 24, target: 'next-step', inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer T24' }] }] } },
    { seq: 3, type: 'turn/end', time: 96_000, data: { turn: 24 } },
    { seq: 4, type: 'turn/start', time: 97_000, data: { turn: 26 } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', time: 97_100, data: { turn: 26, content: [{ type: 'text', text: 't26' }] } },
  ])
  const sliceLedgerPath = path.join(handoffsDir, `main-spans-${convSlice}.json`)
  fs.writeFileSync(
    sliceLedgerPath,
    JSON.stringify({
      version: 1,
      conversationId: convSlice,
      dshSessionId: sidSlice,
      updatedAt: 50_000,
      spans: [
        { fromTurn: 20, toTurn: 25, turns: '20..25', isCoarseChapter: true, topics: ['slice'], thread: 'slice-thread', cluster: 'slice-cluster', pinned: true, companion: '左半陪伴', summary: '【工程】粗章 20..25', updatedAt: 50_000 },
      ],
    }, null, 2),
    'utf8',
  )
  // Confirmed compacted up to turn 23 -> steerProtectedFloor = 23 -> steer rewind starts at 24..26 slicing coarse 20..25 into 20..23 + 24..26!
  writeStagedHandoff(storeHome, convSlice, {
    version: 1,
    handoffId: 'ho-s202-slice',
    conversationId: convSlice,
    dshSessionId: sidSlice,
    parserCaps: ['dual-track-v1'],
    createdAt: 40_000,
    summaryBlocks: [{ level: 'L0', turns: '20..23', origin: 'main', text: '[Compact turns:20..23 origin:main] sealed 20..23' }],
    recallTags: [],
    recentTurns: [],
  })
  const clientSlice = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await clientSlice.handshake()
    const sliceRes = await clientSlice.callTool('context_compact', {
      spans: [{ turns: 'auto', summary: '【工程】Steer 切片右前沿 24..26' }],
    }, { 'antigravity.google/conversation_id': convSlice, 'antigravity.google/root_conversation_id': convSlice })
    assert.equal(sliceRes.isError, false, sliceRes.text)
    const sliceLed = JSON.parse(fs.readFileSync(sliceLedgerPath, 'utf8'))
    const leftHalf = sliceLed.spans.find((s) => s.turns === '20..23')
    const rightHalf = sliceLed.spans.find((s) => s.turns === '24..26')
    assert.ok(leftHalf && rightHalf, `Expected split 20..23 + 24..26, got ${JSON.stringify(sliceLed.spans.map((s) => s.turns))}`)
    assert.equal(rightHalf.thread, 'slice-thread', 'Steer-sliced right half MUST inherit thread')
    assert.equal(rightHalf.cluster, 'slice-cluster', 'Steer-sliced right half MUST inherit cluster')
    assert.equal('pinned' in rightHalf, false, 'Steer-sliced right half MUST NOT copy left pinned')
    assert.equal('companion' in rightHalf, false, 'Steer-sliced right half MUST NOT copy left companion')
  } finally {
    await clientSlice.close()
  }
})

// ============================================================================
// 65. T-S2-03: resolve_threads Inherited-Active Clearing, Handoff Inner Gate Sync,
//     All-3-Site resolvedAt Tie-Breaker & 3-Phase Atomic Rollback
// ============================================================================
test('65. T-S2-03: resolve_threads inherited-active clearing, handoff sync, all 3 resolvedAt tie-breakers & atomic rollback', async () => {
  const mcpMod = await import(`${pathToFileURL(MCP_SCRIPT).href}?s203=${Date.now()}`)
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  const dir = path.join(tmpRoot, 't-s2-03')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  // Bare dshSessionId (NOT starting with `session-`) -> must NOT create a 3rd `session-session-` mirror!
  const convId = 'conv-s203-res'
  const bareSid = 'bare-s203-sid'
  writeConvBinding(storeHome, convId, bareSid, ws)
  writeSessionArtifact(storeHome, 's203', bareSid, buildMultiStageSessionEvents(bareSid, ws, { stageCount: 1 }))

  const ledgerPath = path.join(handoffsDir, `main-spans-${convId}.json`)
  const canonicalMirrorPath = path.join(handoffsDir, `main-spans-session-${bareSid}.json`)
  const legacyMirrorPath = path.join(handoffsDir, `main-spans-session-session-${bareSid}.json`)

  const seedSpans = [
    // Thread A: cleared via `{ turns: "15" }`
    { fromTurn: 10, toTurn: 10, turns: '10', topics: ['auth'], thread: 'auth-a', lifecycle: 'active', summary: 'A 初版 active', updatedAt: 5000 },
    { fromTurn: 15, toTurn: 15, turns: '15', topics: ['auth'], thread: 'auth-a', summary: 'A 续写无 lifecycle（继承 active）', updatedAt: 5100 },
    // Thread B: cleared via `{ thread: "auth-b", turns: "25" }`
    { fromTurn: 20, toTurn: 20, turns: '20', topics: ['auth'], thread: 'auth-b', lifecycle: 'active', summary: 'B 初版 active', updatedAt: 5000 },
    { fromTurn: 25, toTurn: 25, turns: '25', topics: ['auth'], thread: 'auth-b', summary: 'B 续写无 lifecycle（继承 active）', updatedAt: 5100 },
    // Thread C: cleared via `{ thread: "auth-c" }`
    { fromTurn: 30, toTurn: 30, turns: '30', topics: ['auth'], thread: 'auth-c', lifecycle: 'active', summary: 'C 初版 active', updatedAt: 5000 },
    { fromTurn: 35, toTurn: 35, turns: '35', topics: ['auth'], thread: 'auth-c', summary: 'C 续写无 lifecycle（继承 active）', updatedAt: 5100 },
    // Thread P: parked -> dropped legal transition
    { fromTurn: 40, toTurn: 40, turns: '40', topics: ['park'], thread: 'park-line', lifecycle: 'parked', summary: 'P 挂起主线', updatedAt: 5000 },
  ]
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: bareSid, updatedAt: 6000, spans: seedSpans, eraChapters: [{ id: 'era_10_35', fromTurn: 10, toTurn: 35, turns: '10..35', summary: 'Era 10..35', updatedAt: 5500 }] }, null, 2),
    'utf8',
  )
  const hoPath = writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-s203',
    conversationId: convId,
    dshSessionId: bareSid,
    parserCaps: ['dual-track-v1'],
    createdAt: 6000,
    summaryBlocks: [
      { level: 'L0', turns: '15', origin: 'main', thread: 'auth-a', text: '[Compact turns:15 topics:auth origin:main] A 续写无 lifecycle（继承 active）' },
      { level: 'L0', turns: '25', origin: 'main', thread: 'auth-b', text: '[Compact turns:25 topics:auth origin:main] B 续写无 lifecycle（继承 active）' },
      { level: 'L0', turns: '35', origin: 'main', thread: 'auth-c', text: '[Compact turns:35 topics:auth origin:main] C 续写无 lifecycle（继承 active）' },
    ],
    recallTags: [],
    recentTurns: [],
  })

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    const resClear = await client.callTool('context_compact', {
      resolve_threads: [
        { turns: '15', lifecycle: 'done', note: '按turns核销A' },
        { thread: 'auth-b', turns: '25', lifecycle: 'done', note: '按thread+turns核销B' },
        { thread: 'auth-c', lifecycle: 'done', note: '按thread核销C' },
        { thread: 'park-line', lifecycle: 'dropped', note: 'parked转dropped' },
      ],
    }, meta)
    assert.equal(resClear.isError, false, resClear.text)

    // Verify bare dshSessionId wrote strictly 2 mirrors (0 legacy session-session- file created!)
    assert.equal(fs.existsSync(canonicalMirrorPath), true)
    assert.equal(fs.existsSync(legacyMirrorPath), false, 'Bare dshSessionId MUST NOT create 3rd session-session- mirror!')

    const ledAfter = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
    for (const t of ['10', '15', '20', '25', '30', '35']) {
      const sp = ledAfter.spans.find((s) => s.turns === t)
      assert.equal(sp?.lifecycle, 'done', `Span T${t} must be cleared to done`)
      assert.ok(Number(sp?.resolvedAt) > 6000, `Span T${t} must carry monotonic resolvedAt`)
      assert.ok(sp?.resolvedNote, `Span T${t} must carry resolvedNote`)
    }
    // Verify original `updatedAt` preserved (Era Guard 4 stays FRESH!)
    assert.equal(ledAfter.spans.find((s) => s.turns === '15')?.updatedAt, 5100, 'resolve_threads MUST preserve sp.updatedAt')
    assert.equal(ledAfter.spans.find((s) => s.turns === '40')?.lifecycle, 'dropped', 'parked -> dropped must succeed')

    // Verify existingHandoff inner gate (`touchedByResolveOrUnpin`) updated summaryBlocks with resolvedNote!
    const hoAfter = JSON.parse(fs.readFileSync(hoPath, 'utf8'))
    assert.equal(hoAfter.summaryBlocks.find((b) => b.turns === '15')?.lifecycle, 'done')
    assert.equal(hoAfter.summaryBlocks.find((b) => b.turns === '15')?.resolvedNote, '按turns核销A')
    assert.equal(hoAfter.summaryBlocks.find((b) => b.turns === '25')?.resolvedNote, '按thread+turns核销B')
    assert.equal(hoAfter.summaryBlocks.find((b) => b.turns === '35')?.resolvedNote, '按thread核销C')

    // Verify next-turn check: cleared T35 is NOT resurrected as active!
    const statesPost = lexiconMod.computeThreadLifecycleStates(ledAfter.spans)
    assert.equal(statesPost.byThread.get('auth-c')?.latestState?.effectiveLifecycle, 'done')

    // Verify idempotent repeat call on already-done thread returns 0 hits and skips disk write!
    const rawBeforeIdem = fs.readFileSync(ledgerPath, 'utf8')
    const idemRes = await client.callTool('context_compact', {
      resolve_threads: [{ thread: 'auth-c', lifecycle: 'done' }, { thread: 'park-line', lifecycle: 'done' }],
    }, meta)
    assert.equal(idemRes.isError, false, idemRes.text)
    assert.match(idemRes.text, /Resolved 0 span/)
    assert.equal(fs.readFileSync(ledgerPath, 'utf8'), rawBeforeIdem, 'Idempotent 0-hit resolve_threads MUST skip disk write')

    // Verify ALL 3 read-side tie-breakers (`handoff-builder.mjs:1170`, `mcp-server.mjs:4168`, `mcp-server.mjs:2815`)!
    // Create diverged mirrors with IDENTICAL sp.updatedAt (5100) where conv mirror has stale active and session mirror has resolved done (resolvedAt: 99999)
    const convTie = 'conv-s203-tie'
    const sidTie = 'sess-s203-tie'
    writeConvBinding(storeHome, convTie, sidTie, ws)
    writeSessionArtifact(storeHome, 's203', sidTie, buildMultiStageSessionEvents(sidTie, ws, { stageCount: 1 }))
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-${convTie}.json`),
      JSON.stringify({ version: 1, conversationId: convTie, dshSessionId: sidTie, updatedAt: 8000, spans: [{ fromTurn: 5, toTurn: 5, turns: '5', thread: 'tie-th', lifecycle: 'active', summary: 'tie span', updatedAt: 5100 }] }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-session-${sidTie}.json`),
      JSON.stringify({ version: 1, conversationId: convTie, dshSessionId: sidTie, updatedAt: 7000, spans: [{ fromTurn: 5, toTurn: 5, turns: '5', thread: 'tie-th', lifecycle: 'done', resolvedAt: 99999, resolvedNote: 'win-tie', _explicitClearCompanion: true, summary: 'tie span', updatedAt: 5100 }] }),
      'utf8',
    )
    // Site 1: handoff-builder.mjs loadMainSpansLedgerSync
    const hbLoaded = builderMod.loadMainSpansLedgerSync(storeHome, convTie, sidTie)
    assert.equal(hbLoaded[0]?.lifecycle, 'done', 'handoff-builder loadMainSpansLedgerSync must prefer higher resolvedAt on equal sp.updatedAt')
    assert.equal(hbLoaded[0]?.resolvedNote, 'win-tie')
    // Site 3: mcp-server.mjs loadMainSpansForRecall fallback (handoffBuilderMod=null) -> resolvedAt tie-breaker + strips `_` transient keys!
    const fallbackRt = { fs, path, storeHome, handoffBuilderMod: null }
    const fallbackLoaded = mcpMod.loadMainSpansForRecall(fallbackRt, convTie, sidTie)
    const fbSp5 = fallbackLoaded.spans.find((s) => s.turns === '5')
    assert.equal(fbSp5?.lifecycle, 'done', 'mcp-server loadMainSpansForRecall fallback must prefer higher resolvedAt on equal sp.updatedAt')
    assert.equal(fbSp5?.resolvedNote, 'win-tie')
    assert.equal('_explicitClearCompanion' in fbSp5, false, 'Recall fallback whitelist projection MUST strip _explicitClearCompanion transient key')
    // Site 2: mcp-server.mjs combinedPriorMap (writing an unrelated span T6 must keep T5 as 'done', NOT resurrect 'active'!)
    const tieWrite = await client.callTool('context_compact', {
      spans: [{ turns: '6', summary: 'unrelated T6' }],
    }, { 'antigravity.google/conversation_id': convTie, 'antigravity.google/root_conversation_id': convTie })
    assert.equal(tieWrite.isError, false, tieWrite.text)
    const tieMerged = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convTie}.json`), 'utf8'))
    assert.equal(tieMerged.spans.find((s) => s.turns === '5')?.lifecycle, 'done', 'mcp-server combinedPriorMap must prefer higher resolvedAt on equal sp.updatedAt')
    assert.equal(tieMerged.spans.find((s) => s.turns === '5')?.resolvedNote, 'win-tie')

    // Case 1 multi-span companion:"" clear + read-back verification
    const convClearMulti = 'conv-s203-clear-multi'
    const sidClearMulti = 'sess-s203-clear-multi'
    writeConvBinding(storeHome, convClearMulti, sidClearMulti, ws)
    writeSessionArtifact(storeHome, 's203', sidClearMulti, buildMultiStageSessionEvents(sidClearMulti, ws, { stageCount: 1 }))
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-${convClearMulti}.json`),
      JSON.stringify({
        version: 1,
        conversationId: convClearMulti,
        dshSessionId: sidClearMulti,
        updatedAt: 5000,
        spans: [
          { fromTurn: 1, toTurn: 2, turns: '1..2', companion: '旧伴A', summary: '旧段A', updatedAt: 4000 },
          { fromTurn: 3, toTurn: 4, turns: '3..4', companion: '旧伴B', summary: '旧段B', updatedAt: 4500 },
        ],
      }),
      'utf8',
    )
    const clearMultiRes = await client.callTool('context_compact', {
      spans: [{ turns: '1..4', allow_overwrite: true, companion: '', summary: '覆盖1..4并清空companion' }],
    }, { 'antigravity.google/conversation_id': convClearMulti, 'antigravity.google/root_conversation_id': convClearMulti })
    assert.equal(clearMultiRes.isError, false, clearMultiRes.text)
    const cmDisk = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convClearMulti}.json`), 'utf8'))
    const cmSp = cmDisk.spans.find((s) => s.turns === '1..4')
    assert.equal('companion' in cmSp, false, 'Case 1 multi-span cover with companion:"" MUST clear combinedOlder.companion')
    assert.equal('_explicitClearCompanion' in cmSp, false)
    const cmFb = mcpMod.loadMainSpansForRecall(fallbackRt, convClearMulti, sidClearMulti)
    assert.equal('companion' in cmFb.spans[0], false)
    assert.equal('_explicitClearCompanion' in cmFb.spans[0], false)
  } finally {
    await client.close()
  }

  // Verify 3-phase atomic rollback (`commitFilesAtomicallyWithRollback`) on target #2/#3/handoff failure + secondary rollback failure + 0 `.tmp`
  const rbDir = path.join(dir, 'atomic-rb')
  fs.mkdirSync(rbDir, { recursive: true })
  const f1 = path.join(rbDir, 'm1.json')
  const f2 = path.join(rbDir, 'm2.json')
  const f3 = path.join(rbDir, 'handoff.json')
  fs.writeFileSync(f1, '{"orig":1}\n', 'utf8')
  fs.writeFileSync(f2, '{"orig":2}\n', 'utf8')
  // f3 does NOT exist beforehand (rollback must unlink it if committed or leave absent)

  let renameCalls = 0
  const failingFs = {
    existsSync: (p) => fs.existsSync(p),
    readFileSync: (p, enc) => fs.readFileSync(p, enc),
    writeFileSync: (p, d, enc) => fs.writeFileSync(p, d, enc),
    unlinkSync: (p) => fs.unlinkSync(p),
    renameSync: (src, dst) => {
      renameCalls += 1
      if (renameCalls === 3) {
        throw new Error('INJECTED_RENAME_FAIL_ON_HANDOFF')
      }
      return fs.renameSync(src, dst)
    },
  }
  const rbRes = mcpMod.commitFilesAtomicallyWithRollback(failingFs, path, [
    { filePath: f1, content: '{"new":1}\n' },
    { filePath: f2, content: '{"new":2}\n' },
    { filePath: f3, content: '{"new":3}\n' },
  ])
  assert.equal(rbRes.ok, false)
  assert.equal(rbRes.errorCode, 'COMPACT_E_WRITE_FAILED')
  assert.equal(fs.readFileSync(f1, 'utf8'), '{"orig":1}\n', 'f1 MUST roll back byte-for-byte')
  assert.equal(fs.readFileSync(f2, 'utf8'), '{"orig":2}\n', 'f2 MUST roll back byte-for-byte')
  assert.equal(fs.existsSync(f3), false, 'f3 MUST remain absent')
  assert.equal(fs.readdirSync(rbDir).some((n) => n.endsWith('.tmp')), false, 'Zero .tmp leftovers allowed after rollback')

  // Secondary rollback failure -> COMPACT_E_WRITE_ROLLBACK_FAILED + zero `.rb.tmp` leftover!
  let renameStep2 = 0
  const doubleFailFs = {
    existsSync: (p) => fs.existsSync(p),
    readFileSync: (p, enc) => fs.readFileSync(p, enc),
    writeFileSync: (p, d, enc) => fs.writeFileSync(p, d, enc),
    unlinkSync: (p) => fs.unlinkSync(p),
    renameSync: (src, dst) => {
      renameStep2 += 1
      if (renameStep2 === 2) throw new Error('INJECTED_PRIMARY_FAIL')
      if (renameStep2 === 3) throw new Error('INJECTED_ROLLBACK_RENAME_FAIL')
      return fs.renameSync(src, dst)
    },
  }
  const rbFailRes = mcpMod.commitFilesAtomicallyWithRollback(doubleFailFs, path, [
    { filePath: f1, content: '{"mut":1}\n' },
    { filePath: f2, content: '{"mut":2}\n' },
  ])
  assert.equal(rbFailRes.ok, false)
  assert.equal(rbFailRes.errorCode, 'COMPACT_E_WRITE_ROLLBACK_FAILED')
  assert.equal(fs.readdirSync(rbDir).some((n) => n.endsWith('.tmp')), false, 'rollbackTmp MUST be unlinked in catch branch even on double failure!')
})

// ============================================================================
// 66. T-S2-04: 1A Backtick/Chinese-Meta/Quote Exemptions, Multi-Segment [修订] Preservation,
//     Newline Flattening in 1A & Pin Vault, Pure-Companion 1B Fallback & clipDualTrackEra
// ============================================================================
test('66. T-S2-04: 1A backtick/meta/quote exemptions, [修订] retention & empty-shell strip, companion newline flatten & clipDualTrackEra', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  // (1) Room-A & Room-B backticked mentions, Chinese meta-discussion & paired literal quotes/slashes -> 0 false splits!
  const falsePositiveCases = [
    '【工程】T960 排查 `【陪伴】` 反引号代码段误切',
    '【工程】T969..977 升级 ``a ` 【陪伴/互动】`` 双反引号扫描器',
    '【工程】T716..721 修复了【陪伴】标签误切问题',
    '【工程】T563..565 调整【陪伴】字段与优化【陪伴】regex切分',
    '【工程】处理「【陪伴】」直角引号与 /【陪伴】/ 正则字面量及 "【陪伴/互动】"',
  ]
  for (const sample of falsePositiveCases) {
    assert.equal(lexiconMod.findRealCompanionMarkerSpans(sample).length, 0, `Expected 0 real markers for: ${sample}`)
    const sp = lexiconMod.splitDualTrackSummary(sample, '')
    assert.equal(sp.hasCompanionMarker, false)
    assert.equal(sp.companionPart, '')
    assert.equal(sp.engPart, sample)
  }

  // (2) True positives MUST remain 100% recognized
  const adj = lexiconMod.splitDualTrackSummary('【工程】A【陪伴】B', '')
  assert.equal(adj.hasCompanionMarker, true)
  assert.equal(adj.engPart, '【工程】A')
  assert.equal(adj.companionPart, 'B')

  const joke = lexiconMod.splitDualTrackSummary('【工程】修完 bug | 【陪伴】段子真好笑', '')
  assert.equal(joke.hasCompanionMarker, true)
  assert.equal(joke.engPart, '【工程】修完 bug')
  assert.equal(joke.companionPart, '段子真好笑')

  const quotedWithBody = lexiconMod.splitDualTrackSummary('【工程】日志；「【陪伴】小猫今天真开心」', '')
  assert.equal(quotedWithBody.hasCompanionMarker, true)
  assert.ok(quotedWithBody.companionPart.includes('小猫今天真开心'))

  // (3) Multi-segment [修订 T...] preserves engineering revision headers & strips empty-shell headers
  const revEng = lexiconMod.splitDualTrackSummary('【工程】初版方案 | 【陪伴】初版陪伴；[修订 T10] 补充工程修复；【陪伴】修订陪伴', '')
  assert.equal(revEng.engPart, '【工程】初版方案；[修订 T10] 补充工程修复')
  assert.equal(revEng.companionPart, '初版陪伴；修订陪伴')

  const revEmptyShell = lexiconMod.splitDualTrackSummary('【工程】初版方案 | 【陪伴】初版陪伴；[修订 T10] 【陪伴】仅补充陪伴细节', '')
  assert.equal(revEmptyShell.engPart, '【工程】初版方案', 'Empty-shell [修订 T10] after companion removal must be stripped')
  assert.equal(revEmptyShell.companionPart, '初版陪伴；仅补充陪伴细节')

  // (4) Pure companion turn fallback in denoiseMainBackedEngineeringProse
  assert.equal(
    dualTrackMod.denoiseMainBackedEngineeringProse('【陪伴】晚安早点睡', { stripCompanionTail: true }),
    '（纯陪伴轮，详见 1A 陪伴长卷）',
  )

  // (5) Independent `companion` with `\n` flattens cleanly in BOTH 1A and Pin Vault
  const multiLineRender = dualTrackMod.renderSection1DualTrack({
    mainSpansList: [
      { fromTurn: 1, toTurn: 1, turns: '1', topics: ['pin'], summary: '【工程】重要里程碑', companion: '第一行Pin陪伴\n第二行Pin陪伴', pinned: true },
      { fromTurn: 2, toTurn: 2, turns: '2', topics: ['daily'], summary: '【工程】日常修复', companion: '第一行非Pin\n第二行非Pin' },
    ],
    renderedBlocks: [],
    currentTurn: 10,
  })
  const sec1A = multiLineRender.text.split('### 1A. 陪伴专属长卷\n')[1]?.split('\n\n### 1B.')[0] || ''
  const sec1ALines = sec1A.split('\n')
  assert.equal(sec1ALines.length, 2, `1A must keep strictly 1 line per item (no newline fracture), got:\n${sec1A}`)
  assert.ok(sec1ALines[0].includes('[PIN T1]') && sec1ALines[0].includes('第一行Pin陪伴 第二行Pin陪伴'))
  assert.ok(sec1ALines[1].includes('[T2]') && sec1ALines[1].includes('第一行非Pin 第二行非Pin'))

  // (6) clipDualTrackEra uses findRealCompanionMarkerSpans (does NOT split at backticked `【陪伴】`!)
  const dir = path.join(tmpRoot, 't-s2-04')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })
  const convEra = 'conv-s204-era'
  const sidEra = 'sess-s204-era'
  writeConvBinding(storeHome, convEra, sidEra, ws)
  writeSessionArtifact(storeHome, 's204', sidEra, buildMultiStageSessionEvents(sidEra, ws, { stageCount: 1 }))
  writeStagedHandoff(storeHome, convEra, {
    version: 1, handoffId: 'ho-s204', conversationId: convEra, dshSessionId: sidEra, parserCaps: ['dual-track-v1'],
    currentTurn: 700, createdAt: Date.now(), summaryBlocks: [], recallTags: [], recentTurns: [{ turn: 700, user: 'u', assistant: 'a' }],
  })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convEra}.json`),
    JSON.stringify({ version: 1, conversationId: convEra, dshSessionId: sidEra, updatedAt: 1000, spans: [{ fromTurn: 1, toTurn: 20, turns: '1..20', topics: ['arch'], summary: 'base 1..20', updatedAt: 1000 }] }),
    'utf8',
  )
  const clientEra = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await clientEra.handshake()
    const oversizedEngEra = `【工程】核心重构记录，顺便修复了 \`【陪伴】\` 反引号误切问题；${'详尽工程实现锚点记录内容。'.repeat(160)}`
    const eraRes = await clientEra.callTool('context_compact', {
      era_spans: [{ from_turn: 1, to_turn: 20, topics: ['arch'], summary: oversizedEngEra }],
    }, { 'antigravity.google/conversation_id': convEra, 'antigravity.google/root_conversation_id': convEra })
    assert.equal(eraRes.isError, false, eraRes.text)
    const ledEra = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convEra}.json`), 'utf8'))
    const clippedEraSum = ledEra.eraChapters[0]?.summary || ''
    assert.ok(Buffer.byteLength(clippedEraSum, 'utf8') <= 3600)
    // Must NOT insert fake ` | ` dual-track split before backticked `【陪伴】`!
    assert.equal(clippedEraSum.includes(' | 【陪伴】'), false, `clipDualTrackEra must NOT split at backticked 【陪伴】: ${clippedEraSum.slice(0, 200)}`)
  } finally {
    await clientEra.close()
  }
})

// ============================================================================
// 67. T-S2-05: 1B Same-Thread Superseding, 1D Anti-Leak, active-Only Inheritance,
//     Phase 4 L4/L5/L5+ Complete Yielding & minFewShot=4 Zombie Exclusion
// ============================================================================
test('67. T-S2-05: 1B thread superseding, 1D single-line per thread, active-only inheritance, L4/L5/L5+ complete yielding & minFewShot guard', async () => {
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  // (1) T10(auth, active) -> T85(auth, active):
  //     At T90: T10 is superseded (0 lines in 1D), T85 hot in 1B;
  //     At T150: ONLY T85 appears in 1D (exits 1B into 1C+1D), NEVER T10!
  const threadSpans = [
    { fromTurn: 10, toTurn: 10, turns: '10', topics: ['auth'], thread: 'auth-main', lifecycle: 'active', summary: '【工程】auth 初版 T10_OLD' },
    { fromTurn: 85, toTurn: 85, turns: '85', topics: ['auth'], thread: 'auth-main', lifecycle: 'active', summary: '【工程】auth 续进 T85_NEW' },
    { fromTurn: 86, toTurn: 89, turns: '86..89', topics: ['other'], summary: '【工程】其他工程章 86..89' },
  ]
  const resT90 = dualTrackMod.renderSection1DualTrack({ mainSpansList: threadSpans, currentTurn: 90 })
  assert.equal(resT90.text.includes('### 1D. 陈旧未决提醒条'), false, 'Superseded T10 MUST NOT leak into 1D at T90')
  assert.equal(resT90.dualTrackStats.supersededByThreadCount, 1)
  assert.equal(resT90.dualTrackStats.staleActiveMovedTo1DCount, 0)
  assert.ok(resT90.text.includes('T85_NEW'))

  const resT150 = dualTrackMod.renderSection1DualTrack({ mainSpansList: threadSpans, currentTurn: 150 })
  const sec1DT150 = resT150.text.split('### 1D. 陈旧未决提醒条\n')[1] || ''
  const sec1BT150 = resT150.text.split('### 1B. 工程热区\n')[1]?.split(/\n\n### 1[CD]\./)[0] || ''
  assert.equal(sec1DT150.split('\n').filter(Boolean).length, 1, `1D must emit strictly 1 line for auth-main:\n${sec1DT150}`)
  assert.ok(sec1DT150.includes('[T85]') && !sec1DT150.includes('[T10]'))
  assert.equal(sec1BT150.includes('T85_NEW'), false, 'Stale active T85 (>=60 gap) MUST exit 1B (never refilled by minFewShot=4!)')
  assert.equal(resT150.dualTrackStats.staleActiveMovedTo1DCount, 1)

  // (2) active-only inheritance: T100(active) -> T200(parked) -> T300(omitted) at T400 -> T300 resumes visibly in 1B, 0 lines in 1D!
  const resumeSpans = [
    { fromTurn: 100, toTurn: 100, turns: '100', thread: 'resume-line', lifecycle: 'active', summary: '【工程】初开 T100' },
    { fromTurn: 200, toTurn: 200, turns: '200', thread: 'resume-line', lifecycle: 'parked', summary: '【工程】挂起 T200' },
    { fromTurn: 300, toTurn: 300, turns: '300', thread: 'resume-line', summary: '【工程】复工主线 RESUME_T300_VISIBLE' },
  ]
  const resResume = dualTrackMod.renderSection1DualTrack({ mainSpansList: resumeSpans, currentTurn: 400 })
  assert.equal(resResume.text.includes('### 1D. 陈旧未决提醒条'), false, 'Resumed thread after parked MUST NOT inherit active or enter 1D')
  const sec1BResume = resResume.text.split('### 1B. 工程热区\n')[1]?.split(/\n\n### 1[CD]\./)[0] || ''
  assert.ok(sec1BResume.includes('RESUME_T300_VISIBLE'), 'Resumed T300 must be visible in 1B')

  // (3) 1D > 8 stale active threads + tight budget (`dynB > 0`, 4 hot blocks > budget) -> L4 + L4+ + L5 -> nonYieldOverflowBytes === 0 & <=160B 1D overflow entry preserved!
  const manyStaleSpans = [
    ...Array.from({ length: 12 }, (_, i) => ({
      fromTurn: i + 1,
      toTurn: i + 1,
      turns: String(i + 1),
      thread: `stale-thread-${String(i + 1).padStart(2, '0')}`,
      lifecycle: 'active',
      summary: `【工程】陈旧未决线程 ${i + 1}`,
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      fromTurn: 200 + i * 2,
      toTurn: 201 + i * 2,
      turns: `${200 + i * 2}..${201 + i * 2}`,
      topics: [`hot-mod-${i}`],
      summary: `【工程】近期热块 ${i} ${'详尽近期工程实现上下文内容记录。'.repeat(28)}`,
    })),
  ]
  const wide1D = dualTrackMod.renderSection1DualTrack({ mainSpansList: manyStaleSpans, currentTurn: 250, budgetBytes: 80_000, budgetChars: 60_000 })
  const wide1DLines = (wide1D.text.split('### 1D. 陈旧未决提醒条\n')[1] || '').split('\n').filter(Boolean)
  assert.equal(wide1DLines.length, 9, `12 stale threads must render 8 detail lines + 1 overflow entry, got ${wide1DLines.length}`)
  assert.ok(Buffer.byteLength(wide1DLines[8], 'utf8') <= 160, `1D overflow entry (${Buffer.byteLength(wide1DLines[8], 'utf8')}B) must be <= 160B`)
  assert.ok(wide1DLines[8].includes('thread:"stale-thread-09"'), `1D overflow entry should carry copyable clearHint: ${wide1DLines[8]}`)

  // Tight budget: 4 hot blocks (~5KB) > 1800B while fixedShell (min1DSec ~160B) << 1800B -> L5 migrates hot blocks to fit with nonYieldOverflowBytes === 0!
  const tightL5 = dualTrackMod.renderSection1DualTrack({ mainSpansList: manyStaleSpans, currentTurn: 250, budgetBytes: 1_800, budgetChars: 1_500 })
  assert.equal(tightL5.dualTrackStats.nonYieldOverflow, false, `L5 must converge cleanly; steps=${JSON.stringify(tightL5.dualTrackStats.yieldStepsApplied)}`)
  assert.equal(tightL5.dualTrackStats.nonYieldOverflowBytes, 0)
  assert.ok(tightL5.dualTrackStats.yieldStepsApplied.some((s) => s.startsWith('L4:1D(')))
  assert.ok(tightL5.dualTrackStats.yieldStepsApplied.some((s) => s.startsWith('L5:1B-to-1C(')))
  const tight1DLines = (tightL5.text.split('### 1D. 陈旧未决提醒条\n')[1] || '').split('\n').filter(Boolean)
  assert.equal(tight1DLines.length, 1, 'L4 yielding to 0 detail lines MUST retain 1 bounded <=160B overflow entry (never empty!)')
  assert.ok(Buffer.byteLength(tight1DLines[0], 'utf8') <= 160)

  // Micro-margin budget: fixedShell (~160B) < 260B < fixedShell + 1C pointer -> L5+:1C-omit converges cleanly!
  const microL5Plus = dualTrackMod.renderSection1DualTrack({ mainSpansList: manyStaleSpans, currentTurn: 250, budgetBytes: 260, budgetChars: 240 })
  assert.equal(microL5Plus.dualTrackStats.nonYieldOverflow, false, `L5+:1C-omit must converge; bytes=${Buffer.byteLength(microL5Plus.text, 'utf8')}`)
  assert.ok(microL5Plus.dualTrackStats.yieldStepsApplied.includes('L5+:1C-omit'))
  assert.ok(microL5Plus.text.includes('### 1D. 陈旧未决提醒条'))

  // True fixedShell > budget -> nonYieldOverflow === true
  const trueFixedOver = dualTrackMod.renderSection1DualTrack({ mainSpansList: manyStaleSpans, currentTurn: 250, budgetBytes: 80, budgetChars: 80 })
  assert.equal(trueFixedOver.dualTrackStats.nonYieldOverflow, true)
  assert.ok(trueFixedOver.dualTrackStats.nonYieldOverflowBytes > 0)
})

// ============================================================================
// 68. T-S2-06: 1C Polarity Micro-Assertions (\uFE0F & Pure-Paren Protection),
//     Cross-Turn Overwrite, Anti-Downgrade & Strict Same-Cluster polarityAuthoritySpans
// ============================================================================
test('68. T-S2-06: 1C polarity parsing (\\uFE0F & pure-paren), 📌->✅->❌ overwrite, anti-downgrade & strict same-cluster 1B->1C sync', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  // (1) Variation selector strip & pure-paren non-empty coreTerm
  const pVs = lexiconMod.parseStructuredKeyword('❌\uFE0F foo')
  assert.equal(pVs.polarity, '❌')
  assert.equal(pVs.coreTerm, 'foo')
  assert.equal(pVs.canonicalKey, 'foo')
  assert.equal(pVs.displayTerm.includes('\uFE0F'), false)

  const pParen = lexiconMod.parseStructuredKeyword('✅ (待定)')
  assert.equal(pParen.polarity, '✅')
  assert.equal(pParen.coreTerm, '(待定)')
  assert.equal(pParen.canonicalKey, '待定')

  // (2) 📌 -> ✅ -> ❌ overwrite + heuristic non-downgrade
  const evoSpans = [
    { fromTurn: 1, toTurn: 2, turns: '1..2', cluster: 'auth', keywords: ['📌 jwt-cookie'], summary: '【工程】初探 jwt-cookie', updatedAt: 100 },
    { fromTurn: 3, toTurn: 4, turns: '3..4', cluster: 'auth', keywords: ['✅ jwt-cookie (稳了)'], summary: '【工程】验证 jwt-cookie', updatedAt: 200 },
    { fromTurn: 5, toTurn: 6, turns: '5..6', cluster: 'auth', keywords: ['❌\uFE0F jwt-cookie (改回 header)'], summary: '【工程】废弃 jwt-cookie', updatedAt: 300 },
    { fromTurn: 7, toTurn: 8, turns: '7..8', cluster: 'auth', summary: '【工程】后续提到 jwt-cookie 启发式无极性词', updatedAt: 400 },
  ]
  const evoIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: evoSpans })
  const authCl = evoIdx.clusterByName.get('auth')
  const jwtTerm = authCl.allTerms.find((t) => t.canonicalKey === 'jwt-cookie')
  assert.equal(jwtTerm?.polarity, '❌')
  assert.ok(jwtTerm?.term.includes('改回 header') && !jwtTerm.term.includes('\uFE0F'))
  assert.deepEqual(jwtTerm?.polarityHistory.map((h) => `${h.from}->${h.to}`), ['📌->✅', '✅->❌'])

  // (3) 1B newer span refreshes same-cluster 1C polarity, STRICTLY ZERO cross-cluster bleed!
  const crossClusterSpans = [
    { fromTurn: 1, toTurn: 2, turns: '1..2', cluster: 'auth', keywords: ['✅ session-token'], summary: '【工程】auth 冷章' },
    { fromTurn: 3, toTurn: 4, turns: '3..4', cluster: 'proxy', keywords: ['✅ session-token'], summary: '【工程】proxy 冷章' },
    // 10 recent spans push 1..4 into 1C while T100..101 stays in 1B and flips auth's session-token to ❌!
    ...Array.from({ length: 10 }, (_, i) => ({
      fromTurn: 50 + i * 5,
      toTurn: 54 + i * 5,
      turns: `${50 + i * 5}..${54 + i * 5}`,
      cluster: i === 9 ? 'auth' : `rec-${i}`,
      keywords: i === 9 ? ['❌ session-token (已改签名)'] : [`rec-kw-${i}`],
      summary: `【工程】热区章 ${i}`,
    })),
  ]
  const syncedRender = dualTrackMod.renderSection1DualTrack({ mainSpansList: crossClusterSpans, currentTurn: 120 })
  const sec1CSynced = syncedRender.text.split('### 1C. 工程关键词库\n')[1] || ''
  const authLine = sec1CSynced.split('\n').find((l) => l.includes('**auth**')) || ''
  const proxyLine = sec1CSynced.split('\n').find((l) => l.includes('**proxy**')) || ''
  assert.ok(authLine.includes('❌ session-token (已改签名)'), `1B auth span MUST refresh 1C auth polarity:\n${authLine}`)
  assert.ok(proxyLine.includes('✅ session-token') && !proxyLine.includes('❌'), `Cross-cluster proxy MUST NOT be overwritten by auth:\n${proxyLine}`)
})

// ============================================================================
// 69. T-S2-07: [@eng:<kw>] Cross-Track Linkage, <=600 tok Companion Sub-Cap,
//     Strict Atomic Entry Pagination (@kw & summaries_only), RP Fail-Closed & lexRevKey
// ============================================================================
test('69. T-S2-07: [@eng:<kw>] cold badge match, <=600 tok companion cap, atomic entry pagination, RP fail-closed & lexRevKey reload', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  const dir = path.join(tmpRoot, 't-s2-07')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const convId = 'conv-s207-kw'
  const sid = 'sess-s207-kw'
  writeConvBinding(storeHome, convId, sid, ws)
  writeSessionArtifact(storeHome, 's207', sid, buildMultiStageSessionEvents(sid, ws, { stageCount: 1 }))

  // Create spans with:
  // - Pure companion-badge cold keyword `only-in-badge-99` (never appears in engineering keywords or summary)
  // - 8 heavy companion moments (> 600 tok total) + 12 matching L1 spans for `page-target-kw` (forcing multi-page pagination!)
  // - 1 oversized single L1 span (> 2000 tok) for `oversized-entry-kw`
  const spans207 = [
    {
      fromTurn: 1,
      toTurn: 1,
      turns: '1',
      cluster: 'life',
      topics: ['life'],
      summary: '【工程】常规收尾记录',
      companion: '那晚聊到 [@eng:only-in-badge-99] 时笑得停不下来',
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      fromTurn: 10 + i * 2,
      toTurn: 11 + i * 2,
      turns: `${10 + i * 2}..${11 + i * 2}`,
      cluster: 'page-cluster',
      topics: ['page-cluster'],
      keywords: ['✅ page-target-kw'],
      summary: `【工程】第${i + 1}条分页命中摘要 PAGE_ITEM_${i + 1}_${'架构演进验证详情与关键锚点说明。'.repeat(18)}`,
      companion: i < 8 ? `第${i + 1}段陪伴回忆 [@eng:page-target-kw] ${'温暖有趣的深夜对话细节记忆。'.repeat(12)}` : '',
    })),
    {
      fromTurn: 84,
      toTurn: 85,
      turns: '84..85',
      cluster: 'huge-cluster',
      topics: ['huge-cluster'],
      keywords: ['oversized-entry-kw'],
      summary: `【工程】超大单条摘要 HEAD_ANCHOR_KEEP ${'超长单条L1摘要文本用于触发单条超预算裁剪。'.repeat(320)}`,
    },
    {
      fromTurn: 80,
      toTurn: 81,
      turns: '80..81',
      cluster: 'huge-cluster',
      topics: ['huge-cluster'],
      keywords: ['oversized-entry-kw'],
      summary: '【工程】紧随超大条之后的第二条 SECOND_AFTER_HUGE',
    },
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: sid, updatedAt: 9000, spans: spans207 }, null, 2),
    'utf8',
  )

  // Direct lexicon-index check for badge-only cold keyword & polarity/[@eng:] query stripping
  const idx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: spans207 })
  for (const q of ['only-in-badge-99', '[@eng:only-in-badge-99]', '❌\uFE0F only-in-badge-99']) {
    const r = lexiconMod.queryLexiconByKeyword(idx, q)
    assert.equal(r.matched, true, `Query ${q} MUST match companion-only badge`)
    assert.equal(r.matchedCompanionLinks.length, 1)
    assert.equal(r.matchedSpans.length, 1)
  }

  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }

    // (1) Badge-only cold keyword via MCP `@kw`
    const badgeMcp = await client.callTool('context_recall', { target: '@kw:[@eng:only-in-badge-99]' }, meta)
    assert.equal(badgeMcp.isError, false, badgeMcp.text)
    assert.ok(badgeMcp.text.includes('### Linked Companion Moments ([@eng:])'))
    assert.ok(badgeMcp.text.includes('常规收尾记录'))

    // (2) Multi-page `@kw:page-target-kw`: Page 1 has <=600 tok companion section (via same tokenizer), no dangling headings, Page 2 never repeats companion section & every L1 has `- @turn:`
    const recallBudgetMod = await import(pathToFileURL(path.join(DSH_COMPACT_ROOT, 'lib', 'recall-budget.js')).href)
    const page1 = await client.callTool('context_recall', { target: '@kw:page-target-kw' }, meta)
    assert.equal(page1.isError, false, page1.text)
    assert.ok(page1.text.includes('### Linked Companion Moments ([@eng:])'))
    const compSec = page1.text.split('### Linked Companion Moments ([@eng:])\n')[1]?.split('\n### ')[0] || ''
    const actualCompTok = recallBudgetMod.defaultEstimateRecallTokens(`### Linked Companion Moments ([@eng:])\n${compSec}`)
    assert.ok(actualCompTok <= 600, `Companion section must respect <=600 tok sub-cap, got ${actualCompTok} tok`)
    assert.equal(page1.text.trimEnd().endsWith('### Matched L1 Summaries (main-spans)'), false, 'No dangling section heading at end of Page 1')

    const nextM = /line_range:\[(\d+),(\d+)\]/.exec(page1.text)
    assert.ok(nextM, `Expected pagination footer on Page 1:\n${page1.text}`)
    const page2 = await client.callTool('context_recall', { target: '@kw:page-target-kw', line_range: [Number(nextM[1]), Number(nextM[2])] }, meta)
    assert.equal(page2.isError, false, page2.text)
    assert.equal(page2.text.includes('### Linked Companion Moments'), false, 'Companion section MUST appear ONLY on Page 1, NEVER on Page 2+')
    const p2BodyLines = page2.text.split('\n').slice(1).filter((l) => l && !l.startsWith('[More lines'))
    assert.ok(p2BodyLines[0].startsWith('- @turn:') || p2BodyLines[0].startsWith('### '), `Page 2 MUST start on atomic anchor/heading line, got: ${p2BodyLines[0]}`)

    // (3) Manual mid-entry `line_range: [2, 3]` on `summaries_only` snaps backward to line 1 (`- @turn:`) & forward to line 4!
    const snapSum = await client.callTool('context_recall', { target: '@turn:10..33', mode: 'summaries_only', line_range: [2, 3] }, meta)
    assert.equal(snapSum.isError, false, snapSum.text)
    assert.ok(snapSum.text.includes('lines: 1-4 of'), `Mid-entry [2,3] MUST snap to atomic [1,4], got:\n${snapSum.text.split('\n')[0]}`)
    const snapLines = snapSum.text.split('\n').slice(1).filter((l) => l && !l.startsWith('[More lines'))
    assert.ok(snapLines[0].startsWith('- @turn:'), 'Snapped summaries_only MUST start with - @turn: anchor')

    // (4) Oversized single L1 entry (84..85 sorted first) preserves prefix anchor & advances nextLineRange cleanly to second entry (80..81)!
    const hugeP1 = await client.callTool('context_recall', { target: '@kw:oversized-entry-kw' }, meta)
    assert.equal(hugeP1.isError, false, hugeP1.text)
    const hugeNextM = /line_range:\[(\d+),(\d+)\]/.exec(hugeP1.text)
    assert.ok(hugeNextM, 'Oversized entry page 1 should paginate cleanly to entry 2')
    const hugeP2 = await client.callTool('context_recall', { target: '@kw:oversized-entry-kw', line_range: [Number(hugeNextM[1]), Number(hugeNextM[2])] }, meta)
    assert.equal(hugeP2.isError, false, hugeP2.text)
    assert.ok(hugeP2.text.includes('HEAD_ANCHOR_KEEP') && hugeP2.text.includes('- @turn:84..85'), `Oversized L1 entry MUST keep prefix anchor - @turn:84..85:\n${hugeP2.text.slice(0, 300)}`)
    const hNext2 = /line_range:\[(\d+),(\d+)\]/.exec(hugeP2.text)
    assert.ok(hNext2, 'Oversized L1 entry must set lastIncluded=entry.endLine and return nextLineRange for entry 80..81')
    const hugeP3 = await client.callTool('context_recall', { target: '@kw:oversized-entry-kw', line_range: [Number(hNext2[1]), Number(hNext2[2])] }, meta)
    assert.equal(hugeP3.isError, false, hugeP3.text)
    assert.ok(hugeP3.text.includes('SECOND_AFTER_HUGE') && hugeP3.text.includes('- @turn:80..81'), 'Page after oversized entry MUST advance directly to 80..81 without re-emitting truncated tail')
    assert.equal(hugeP3.text.includes('HEAD_ANCHOR_KEEP'), false)

    // (5) RP ancestor lineage fail-closed on `@kw` (general child with RP ancestor -> DSH_E_ARCHIVE_SCOPE, zero leak!)
    const rpAncSid = 'sess-s207-rp-anc'
    const childOfRpConv = 'conv-s207-child-of-rp'
    const childOfRpSid = 'sess-s207-child-of-rp'
    fs.writeFileSync(
      path.join(storeHome, 'isolated-sessions.json'),
      JSON.stringify({ globalDefault: false, enabled: { [rpAncSid]: true }, disabled: {} }),
      'utf8',
    )
    writeSessionArtifact(storeHome, 's207', rpAncSid, [
      { seq: 0, type: 'session/created', time: Date.now() - 2000, header: { id: rpAncSid, cwd: ws }, data: { header: { id: rpAncSid, cwd: ws } } },
    ])
    writeSessionArtifact(storeHome, 's207', childOfRpSid, [
      { seq: 0, type: 'session/created', time: Date.now() - 1000, header: { id: childOfRpSid, cwd: ws, parentSessionId: rpAncSid }, data: { header: { id: childOfRpSid, cwd: ws, parentSessionId: rpAncSid } } },
    ])
    writeConvBinding(storeHome, childOfRpConv, childOfRpSid, ws)
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-session-${rpAncSid}.json`),
      JSON.stringify({ version: 1, dshSessionId: rpAncSid, updatedAt: 5000, spans: [{ fromTurn: 1, toTurn: 1, turns: '1', summary: 'RP_SECRET_S207', companion: '秘密 [@eng:rp-secret-badge]' }] }),
      'utf8',
    )
    const rpClient = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
    try {
      await rpClient.handshake()
      const rpKwRes = await rpClient.callTool('context_recall', { target: '@kw:rp-secret-badge' }, { 'antigravity.google/conversation_id': childOfRpConv, 'antigravity.google/root_conversation_id': childOfRpConv })
      assert.equal(rpKwRes.isError, true)
      assert.match(rpKwRes.text, /DSH_E_ARCHIVE_SCOPE/)
      assert.equal(rpKwRes.text.includes('RP_SECRET_S207'), false)
    } finally {
      await rpClient.close()
    }
  } finally {
    await client.close()
  }

  // (6) Verify lexicon-index.mjs hot-reload (`lexRevKey`) exposes all Stage 2 exports on reload
  const prevGlobalShared = globalThis.__AGY_COMPACT_SHARED_STATE__
  const prevHostBridge = globalThis.__AGY_COMPACT_HOST_BRIDGE__
  try {
    const hotMod = await import(`${pathToFileURL(MCP_SCRIPT).href}?hot=1&rev=s207_${Date.now()}`)
    const prevEnvDsh = process.env.DSH_HOME
    const prevEnvKb = process.env.LOCAL_KB_HOME
    process.env.DSH_HOME = storeHome
    process.env.LOCAL_KB_HOME = storeHome
    try {
      await hotMod.triggerHotReloadCheckForTest({ forceReload: true })
      const sh = globalThis.__AGY_COMPACT_SHARED_STATE__
      assert.ok(sh.lastLexRevKey && sh.lastLexUrl.includes('?rev='), 'lexRevKey hot-reload must track lexicon-index.mjs revision')
    } finally {
      if (prevEnvDsh === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevEnvDsh
      if (prevEnvKb === undefined) delete process.env.LOCAL_KB_HOME
      else process.env.LOCAL_KB_HOME = prevEnvKb
    }
  } finally {
    if (prevGlobalShared === undefined) delete globalThis.__AGY_COMPACT_SHARED_STATE__
    else globalThis.__AGY_COMPACT_SHARED_STATE__ = prevGlobalShared
    if (prevHostBridge === undefined) delete globalThis.__AGY_COMPACT_HOST_BRIDGE__
    else globalThis.__AGY_COMPACT_HOST_BRIDGE__ = prevHostBridge
  }
})

// ============================================================================
// 70. T-S2-08: Stage 2 Static Freeze Locks (13 Files, Top-Level Import Whitelists,
//     "13 files" Message Fix, Schema/AGENTS Caps & Zero-Side-Effect Offline Render)
// ============================================================================
test('70. T-S2-08: 13-file freeze lock, top-level import whitelists, 13-files test copy & zero-side-effect offline render', async () => {
  // (1) Strict 13-file freeze lock (zero extra scripts/tests/bak/tmp)
  const files = []
  const walk = (d, rel = '') => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name)
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(p, r)
      else files.push(r)
    }
  }
  walk(PLUGIN_ROOT)
  files.sort((a, b) => a.localeCompare(b))
  assert.equal(files.length, 16, `Plugin root MUST contain strictly 16 files, got ${files.length}: ${JSON.stringify(files)}`)
  assert.equal(files.some((f) => /\.bak|\.tmp|staging/i.test(f)), false, 'Zero .bak/.tmp/staging files permitted')

  // (2) Top-level static import locks
  const hookSrc = fs.readFileSync(HOOK_SCRIPT, 'utf8')
  const hookImports = [...hookSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]).sort()
  assert.deepEqual(hookImports, ['node:fs', 'node:path'], 'hook-pre-invocation.mjs top-level imports MUST be strictly node:fs + node:path')

  const mcpSrc = fs.readFileSync(MCP_SCRIPT, 'utf8')
  const mcpImports = [...mcpSrc.matchAll(/^import\s+.+?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]).sort()
  assert.deepEqual(mcpImports, ['node:readline', 'node:url'], 'mcp-server.mjs top-level imports MUST be strictly node:readline + node:url')

  // (3) Verify Test 1 expected-files check is present and free of legacy typos
  const testSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'test', 'context-compact-plugin.test.mjs'), 'utf8')
  const legacyCheckSlice = testSrc.split('\n').slice(415, 445).join('\n')
  assert.equal(legacyCheckSlice.includes('11' + ' files'), false, 'Legacy file-count message must not mention 11 files')
  assert.ok(legacyCheckSlice.includes('the expected plugin files'))

  // (4) Offline `skipDiskSideEffects: true` render on room-a/room-b backtick fixtures -> 0 1A false cuts & 0 disk writes to handoffs/
  const dir = path.join(tmpRoot, 't-s2-08')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const brainDir = path.join(dir, 'brain')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(brainDir, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const trPath = path.join(dir, 'transcript_full.jsonl')
  const trLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n测试离线渲染\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '离线渲染完成' }),
    JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
  ]
  fs.writeFileSync(trPath, `${trLines.join('\n')}\n`, 'utf8')
  const cpOffset = Buffer.byteLength(`${trLines.slice(0, 2).join('\n')}\n`, 'utf8')

  const convOff = 'conv-s208-off'
  const sidOff = 'sess-s208-off'
  writeConvBinding(storeHome, convOff, sidOff, ws)
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convOff}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convOff,
      dshSessionId: sidOff,
      updatedAt: 5000,
      spans: [
        { fromTurn: 960, toTurn: 960, turns: '960', topics: ['cc'], summary: '【工程】T960 排查 `【陪伴】` 反引号误切 FALSE_LEAK_960' },
        { fromTurn: 969, toTurn: 977, turns: '969..977', topics: ['cc'], summary: '【工程】T969..977 升级了【陪伴】标签误切检测 FALSE_LEAK_969' },
        { fromTurn: 563, toTurn: 565, turns: '563..565', topics: ['room-b'], summary: '【工程】T563..565 讨论「【陪伴】」与 `【陪伴/互动】` 格式 FALSE_LEAK_563 | 【陪伴】真正陪伴内容 REAL_COMP_565' },
      ],
    }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convOff, {
    version: 1, handoffId: 'ho-s208', conversationId: convOff, dshSessionId: sidOff,
    parserCaps: ['dual-track-v1'], createdAt: Date.now(), summaryBlocks: [], recallTags: [],
    recentTurns: [{ turn: 977, user: 'u', assistant: 'a' }],
  })
  const beforeFiles = fs.readdirSync(handoffsDir).sort()
  const offRes = await builderMod.buildPreInvocationInjection({
    conversationId: convOff,
    transcriptPath: trPath,
    artifactDirectoryPath: brainDir,
    workspacePaths: [ws],
    cwd: ws,
    checkpointIdx: 3,
    checkpointLineStartOffset: cpOffset,
    skipDiskSideEffects: true,
    env: { ...process.env, DSH_HOME: storeHome, LOCAL_KB_HOME: storeHome },
  })
  assert.equal(offRes.shieldMode, 'dual-track')
  const sec1AOff = offRes.staticSystemMessage.split('### 1A. 陪伴专属长卷\n')[1]?.split('\n\n### 1B.')[0] || ''
  assert.equal(sec1AOff.includes('FALSE_LEAK_960'), false, 'T960 backticked 【陪伴】 must NOT leak into 1A')
  assert.equal(sec1AOff.includes('FALSE_LEAK_969'), false, 'T969..977 Chinese meta 【陪伴】标签 must NOT leak into 1A')
  assert.equal(sec1AOff.includes('FALSE_LEAK_563'), false, 'T563..565 quoted/backticked 【陪伴】 must NOT leak into 1A')
  assert.ok(sec1AOff.includes('REAL_COMP_565'), 'Real companion tail MUST survive in 1A')
  assert.deepEqual(fs.readdirSync(handoffsDir).sort(), beforeFiles, 'skipDiskSideEffects: true MUST write 0 files to handoffs/')
})

// ============================================================================
// 71. T-S2-09: Stage 2 Gate Closure Suite (Reviewer-A P1 + 11 P2s)
// ============================================================================
test('71. T-S2-09: Gate P1+P2 closure — off-by-one guard, non-coarse steer slice, comma 【陪伴】段子, slug redaction, 96B paren bounds, @kw polarityHistory, engineering Era & 1D emoji label', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)
  const dualTrackMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'dual-track-renderer.mjs')).href)

  const dir = path.join(tmpRoot, 't-s2-09')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  // (1) Reviewer-A P2-1: `，【陪伴】段子笑翻` enters 1A while meta-discussion exemptions hold!
  const commaJoke = lexiconMod.splitDualTrackSummary('【工程】完成重构，【陪伴】段子笑翻', '')
  assert.equal(commaJoke.hasCompanionMarker, true, 'Comma before 【陪伴】段子笑翻 must be recognized as real companion')
  assert.equal(commaJoke.engPart, '【工程】完成重构')
  assert.equal(commaJoke.companionPart, '段子笑翻')
  for (const metaCase of [
    '【工程】修复了【陪伴】标签误切',
    '【工程】调整【陪伴】字段',
    '【工程】优化【陪伴】段落切分逻辑',
    '【工程】排查【陪伴】分段规则',
  ]) {
    assert.equal(lexiconMod.findRealCompanionMarkerSpans(metaCase).length, 0, `Meta-discussion must stay exempted: ${metaCase}`)
  }

  // (2) Reviewer-B P2-3: isCompanionEraChapter explicitly short-circuits `kind: "engineering"` to false
  assert.equal(dualTrackMod.isCompanionEraChapter({ kind: 'engineering', summary: '【陪伴编年史】伪装工程Era' }), false)
  assert.equal(dualTrackMod.isCompanionEraChapter({ kind: 'companion', summary: '任意标题' }), true)
  assert.equal(dualTrackMod.isCompanionEraChapter({ summary: '【陪伴编年史】旧无kind前缀兼容' }), true)

  // (3) Reviewer-A P2-5: 1D fallback label with emoji straddling UTF-16 index 28 produces ZERO lone surrogates!
  const emojiSummary = `${'a'.repeat(27)}🚀🔥✨超长标题截断检查`
  const emojiRender = dualTrackMod.renderSection1DualTrack({
    mainSpansList: [{ fromTurn: 1, toTurn: 1, turns: '1', lifecycle: 'active', summary: emojiSummary }],
    currentTurn: 80,
  })
  const sec1DEmoji = emojiRender.text.split('### 1D. 陈旧未决提醒条\n')[1] || ''
  assert.ok(sec1DEmoji.includes(`${'a'.repeat(27)}🚀`), `1D emoji label must keep complete codepoint 🚀:\n${sec1DEmoji}`)
  assert.equal(Buffer.from(sec1DEmoji, 'utf8').toString('utf8'), sec1DEmoji, '1D emoji label MUST NOT contain lone UTF-16 surrogate halves')

  // (4) Reviewer-A P2-4 & P2-2 read-side: handoff-builder loadMainSpansLedgerSync coarse merge & non-coarse slice lifecycle strip
  const convRead = 'conv-s209-read'
  const sidRead = 'sess-s209-read'
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convRead}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convRead,
      dshSessionId: sidRead,
      updatedAt: 5000,
      spans: [
        { fromTurn: 1, toTurn: 10, turns: '1..10', isCoarseChapter: true, cluster: 'core', keywords: ['✅ kw-old'], links: ['lnk-a'], companion: '原粗章陪伴', summary: '粗章 1..10', updatedAt: 1000 },
        { fromTurn: 20, toTurn: 22, turns: '20..22', thread: 'short-r', lifecycle: 'active', resolvedAt: 1500, resolvedNote: 'rnote', summary: '非粗章 20..22', updatedAt: 1000 },
      ],
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-session-${sidRead}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convRead,
      dshSessionId: sidRead,
      updatedAt: 6000,
      spans: [
        { fromTurn: 5, toTurn: 5, turns: '5', keywords: ['kw-new'], links: ['lnk-b'], companion: '修订追加陪伴', summary: '修订 T5', updatedAt: 2000 },
        { fromTurn: 22, toTurn: 22, turns: '22', summary: '覆盖 T22', updatedAt: 2000 },
      ],
    }),
    'utf8',
  )
  const readMerged = builderMod.loadMainSpansLedgerSync(storeHome, convRead, sidRead)
  const rmCoarse = readMerged.find((s) => s.turns === '1..10')
  assert.deepEqual(rmCoarse?.keywords, ['✅ kw-old', 'kw-new'], 'Read-side coarse merge must union keywords')
  assert.deepEqual(rmCoarse?.links, ['lnk-a', 'lnk-b'], 'Read-side coarse merge must union links')
  assert.equal(rmCoarse?.companion, '原粗章陪伴；修订追加陪伴', 'Read-side coarse merge must dedup-concat companion')
  const rmLeftSlice = readMerged.find((s) => s.turns === '20..21')
  assert.ok(rmLeftSlice, 'Non-coarse 20..22 sliced by 22 should leave left remnant 20..21')
  assert.equal('lifecycle' in rmLeftSlice, false, 'Non-coarse left remnant must strip lifecycle')
  assert.equal('resolvedAt' in rmLeftSlice, false, 'Non-coarse left remnant must strip resolvedAt')
  assert.equal('resolvedNote' in rmLeftSlice, false, 'Non-coarse left remnant must strip resolvedNote')

  // (5) MCP live tests: Reviewer-A P1 (off-by-one guard), Reviewer-A P2-2 (non-coarse Steer slice), Reviewer-A P2-3 (slug redaction), Reviewer-B P2-1 (96B paren bounds), Reviewer-B P2-2 (desc & @kw polarityHistory)
  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    const hs = await client.handshake()
    const ccTool = hs.listRes.result.tools.find((t) => t.name === 'context_compact')
    assert.ok(
      ccTool.description.includes('At least one of spans, era_spans, or resolve_threads must be a non-empty array.'),
      `TOOLS[1].description must list resolve_threads: ${ccTool.description}`,
    )

    // (5a) Reviewer-A P1: frontier single-turn T50 at currentTurn=51 WITHOUT allow_overwrite: pinned:false / companion:"" / lifecycle:'done' MUST modify T50 in-place & NEVER create T51!
    const convP1 = 'conv-s209-p1'
    const sidP1 = 'sess-s209-p1'
    writeConvBinding(storeHome, convP1, sidP1, ws)
    writeSessionArtifact(storeHome, 's209', sidP1, [
      { seq: 0, type: 'session/created', time: 1000, header: { id: sidP1, cwd: ws }, data: { header: { id: sidP1, cwd: ws } } },
      { seq: 1, type: 'turn/start', time: 2000, data: { turn: 50 } },
      { seq: 2, type: 'turn/end', time: 2500, data: { turn: 50 } },
      { seq: 3, type: 'turn/start', time: 3000, data: { turn: 51 } },
      { seq: 4, type: 'user/message', surfaceOp: 'append', time: 3100, data: { turn: 51, content: [{ type: 'text', text: 't51' }] } },
    ])
    const p1LedgerPath = path.join(handoffsDir, `main-spans-${convP1}.json`)
    fs.writeFileSync(
      p1LedgerPath,
      JSON.stringify({
        version: 1,
        conversationId: convP1,
        dshSessionId: sidP1,
        updatedAt: 4000,
        spans: [
          { fromTurn: 50, toTurn: 50, turns: '50', pinned: true, companion: '前沿原陪伴', lifecycle: 'active', thread: 'p1-th', summary: '前沿原文', updatedAt: 4000 },
        ],
      }),
      'utf8',
    )
    const metaP1 = { 'antigravity.google/conversation_id': convP1, 'antigravity.google/root_conversation_id': convP1 }
    const unpinP1 = await client.callTool('context_compact', {
      spans: [{ turns: '50', pinned: false, summary: '原地解除前沿置顶' }],
    }, metaP1)
    assert.equal(unpinP1.isError, false, unpinP1.text)
    let p1Led = JSON.parse(fs.readFileSync(p1LedgerPath, 'utf8'))
    assert.deepEqual(p1Led.spans.map((s) => s.turns), ['50'], 'pinned:false without allow_overwrite MUST update T50 in-place, NOT auto-align to T51!')
    assert.equal('pinned' in p1Led.spans[0], false)

    const clearCompP1 = await client.callTool('context_compact', {
      spans: [{ turns: '50', companion: '', summary: '原地清空前沿陪伴' }],
    }, metaP1)
    assert.equal(clearCompP1.isError, false, clearCompP1.text)
    p1Led = JSON.parse(fs.readFileSync(p1LedgerPath, 'utf8'))
    assert.deepEqual(p1Led.spans.map((s) => s.turns), ['50'], 'companion:"" without allow_overwrite MUST update T50 in-place, NOT create T51!')
    assert.equal('companion' in p1Led.spans[0], false)

    const lcP1 = await client.callTool('context_compact', {
      spans: [{ turns: '50', lifecycle: 'done', summary: '原地结案前沿主线' }],
    }, metaP1)
    assert.equal(lcP1.isError, false, lcP1.text)
    p1Led = JSON.parse(fs.readFileSync(p1LedgerPath, 'utf8'))
    assert.deepEqual(p1Led.spans.map((s) => s.turns), ['50'], 'lifecycle:"done" without allow_overwrite MUST update T50 in-place, NOT create T51!')
    assert.equal(p1Led.spans[0].lifecycle, 'done')

    // (5b) Reviewer-A P2-2 write-side: non-coarse span (20..22, 3 turns) sliced by Steer-Rewind -> right half 22..23 inherits thread/cluster, left remnant 20..21 strips lifecycle!
    const convNc = 'conv-s209-nc'
    const sidNc = 'sess-s209-nc'
    writeConvBinding(storeHome, convNc, sidNc, ws)
    writeSessionArtifact(storeHome, 's209', sidNc, [
      { seq: 0, type: 'session/created', time: 1000, header: { id: sidNc, cwd: ws }, data: { header: { id: sidNc, cwd: ws } } },
      { seq: 1, type: 'turn/start', time: 2000, data: { turn: 22 } },
      { seq: 2, type: 'agent/inbox/spliced', time: 95_000, data: { turn: 22, target: 'next-step', inserted: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'steer T22' }] }] } },
      { seq: 3, type: 'turn/end', time: 96_000, data: { turn: 22 } },
      { seq: 4, type: 'turn/start', time: 97_000, data: { turn: 23 } },
      { seq: 5, type: 'user/message', surfaceOp: 'append', time: 97_100, data: { turn: 23, content: [{ type: 'text', text: 't23' }] } },
    ])
    const ncLedgerPath = path.join(handoffsDir, `main-spans-${convNc}.json`)
    fs.writeFileSync(
      ncLedgerPath,
      JSON.stringify({
        version: 1,
        conversationId: convNc,
        dshSessionId: sidNc,
        updatedAt: 50_000,
        spans: [
          { fromTurn: 20, toTurn: 22, turns: '20..22', isCoarseChapter: false, thread: 'nc-thread', cluster: 'nc-cluster', lifecycle: 'active', resolvedAt: 40_000, resolvedNote: 'old', summary: '非粗章 20..22', updatedAt: 50_000 },
        ],
      }),
      'utf8',
    )
    writeStagedHandoff(storeHome, convNc, {
      version: 1, handoffId: 'ho-s209-nc', conversationId: convNc, dshSessionId: sidNc, parserCaps: ['dual-track-v1'],
      createdAt: 40_000, summaryBlocks: [{ level: 'L0', turns: '20..21', origin: 'main', text: '[Compact turns:20..21 origin:main] sealed 20..21' }],
      recallTags: [], recentTurns: [],
    })
    const ncRes = await client.callTool('context_compact', {
      spans: [{ turns: 'auto', summary: '非粗章 Steer 切片右前沿 22..23' }],
    }, { 'antigravity.google/conversation_id': convNc, 'antigravity.google/root_conversation_id': convNc })
    assert.equal(ncRes.isError, false, ncRes.text)
    const ncLed = JSON.parse(fs.readFileSync(ncLedgerPath, 'utf8'))
    const ncLeft = ncLed.spans.find((s) => s.turns === '20..21')
    const ncRight = ncLed.spans.find((s) => s.turns === '22..23')
    assert.ok(ncLeft && ncRight, `Expected non-coarse split 20..21 + 22..23, got ${JSON.stringify(ncLed.spans.map((s) => s.turns))}`)
    assert.equal('lifecycle' in ncLeft, false, 'Non-coarse left slice MUST strip lifecycle')
    assert.equal('resolvedAt' in ncLeft, false, 'Non-coarse left slice MUST strip resolvedAt')
    assert.equal('resolvedNote' in ncLeft, false, 'Non-coarse left slice MUST strip resolvedNote')
    assert.equal(ncRight.thread, 'nc-thread', 'Non-coarse Steer right frontier MUST inherit thread')
    assert.equal(ncRight.cluster, 'nc-cluster', 'Non-coarse Steer right frontier MUST inherit cluster')

    // (5c) Reviewer-A P2-3 (slug redaction) + Reviewer-B P2-1 (96B paren bounds: nested foo() & 90..92B boundary) + Reviewer-B P2-2 (@kw polarityHistory)
    const convMisc = 'conv-s209-misc'
    const sidMisc = 'sess-s209-misc'
    writeConvBinding(storeHome, convMisc, sidMisc, ws)
    writeSessionArtifact(storeHome, 's209', sidMisc, buildMultiStageSessionEvents(sidMisc, ws, { stageCount: 1 }))
    const metaMisc = { 'antigravity.google/conversation_id': convMisc, 'antigravity.google/root_conversation_id': convMisc }
    const nestedParenKw = `nested-fn (calls foo() and ${'very long ascii explanation detail '.repeat(4)})`
    const boundary91Kw = `${'a'.repeat(90)}（超长中文括注在边界处被截断）`
    const miscWrite = await client.callTool('context_compact', {
      spans: [
        {
          turns: '1',
          cluster: 'adc-demo-00000001.json',
          thread: 'fix-adc-demo-00000001.json',
          links: ['alice@example.com'],
          lifecycle: 'active',
          keywords: [nestedParenKw, boundary91Kw, '📌 pol-hist-kw'],
          summary: 'T1 脱敏与括号边界测试',
        },
        {
          turns: '2',
          cluster: 'adc-demo-00000001.json',
          keywords: ['✅ pol-hist-kw'],
          summary: 'T2 极性演进到勾',
        },
        {
          turns: '3',
          cluster: 'adc-demo-00000001.json',
          keywords: ['❌ pol-hist-kw (终版废弃)', 'sibling-untouched'],
          summary: 'T3 极性演进到叉',
        },
      ],
    }, metaMisc)
    assert.equal(miscWrite.isError, false, miscWrite.text)
    const miscLed = JSON.parse(fs.readFileSync(path.join(handoffsDir, `main-spans-${convMisc}.json`), 'utf8'))
    const spMisc1 = miscLed.spans.find((s) => s.turns === '1')
    assert.equal(spMisc1.cluster.includes('adc-demo-00000001'), false, 'cluster MUST redact sensitive filename')
    assert.equal(spMisc1.thread.includes('adc-demo-00000001'), false, 'thread MUST redact sensitive filename')
    assert.equal(spMisc1.links[0].includes('alice'), false, 'links[] MUST redact sensitive email')
    // Verify Reviewer-B P2-1: nested foo() closes cleanly; 90..92B boundary has NO orphan `）`!
    const kwNestedOut = spMisc1.keywords.find((k) => k.startsWith('nested-fn')) || ''
    assert.ok(Buffer.byteLength(kwNestedOut, 'utf8') <= 96 && kwNestedOut.endsWith(')'), `Nested foo() keyword must re-close cleanly <=96B: ${kwNestedOut}`)
    const kwBoundOut = spMisc1.keywords.find((k) => k.startsWith('aaaaaaaaaa')) || ''
    assert.ok(Buffer.byteLength(kwBoundOut, 'utf8') <= 96)
    assert.equal(kwBoundOut.includes('）') && !kwBoundOut.includes('（'), false, `90..92B boundary MUST NOT emit orphan closing ）: ${kwBoundOut}`)

    // resolve_threads[].thread redaction matches redacted span thread!
    const resRedacted = await client.callTool('context_compact', {
      resolve_threads: [{ thread: 'fix-adc-demo-00000001.json', lifecycle: 'done' }],
    }, metaMisc)
    assert.equal(resRedacted.isError, false, resRedacted.text)
    assert.match(resRedacted.text, /Resolved 1 span/)

    // Reviewer-B P2-2: @kw renders polarityHistory `[📌→✅→❌]` without duplicating into siblingTerms!
    const kwHistRes = await client.callTool('context_recall', { target: '@kw:pol-hist-kw' }, metaMisc)
    assert.equal(kwHistRes.isError, false, kwHistRes.text)
    assert.ok(kwHistRes.text.includes('[📌→✅→❌]'), `Expected polarityHistory [📌→✅→❌] in @kw output:\n${kwHistRes.text}`)
    const matchedClusterLine = kwHistRes.text.split('\n').find((l) => l.includes('siblings:')) || ''
    assert.ok(matchedClusterLine.includes('sibling-untouched'))
    assert.equal(matchedClusterLine.split('siblings:')[1].includes('pol-hist-kw'), false, 'Matched term with polarityHistory must NOT leak into siblingTerms')
  } finally {
    await client.close()
  }
})

// ============================================================================
// 72. T-S21-01: Stage 2.1 Gem 1 — 1C Term Polarity Priority, Pure recallStats Ebbinghaus Weighting,
//     Cross-Process MCP -> recall-stats/<convId>.json -> Hook E2E, 512-LRU & Degradation Safety
// ============================================================================
test('72. T-S21-01: 1C polarity priority, pure Ebbinghaus recallStats (0 cache mutation), cross-process MCP->Hook E2E, 512-LRU & resilience', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  // (1) Polarity absolute priority: old polarized term strictly precedes 12 newer bare terms on 1C wall
  const polVsBareSpans = [
    { fromTurn: 1, toTurn: 1, turns: '1', cluster: 'core', keywords: ['✅ old-pol-anchor'], summary: '【工程】早期极性锚点' },
    ...Array.from({ length: 12 }, (_, i) => ({
      fromTurn: 10 + i,
      toTurn: 10 + i,
      turns: String(10 + i),
      cluster: 'core',
      keywords: [`bare-newer-${String(i + 1).padStart(2, '0')}`],
      summary: `【工程】较新裸词 ${i + 1}`,
    })),
  ]
  const polIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: polVsBareSpans })
  const polWall = lexiconMod.renderLexiconWall(polIdx)
  assert.equal(polWall.wallClusters[0].wallTerms[0], '✅ old-pol-anchor', 'Polarity micro-assertion MUST rank strictly before newer bare terms')
  // Even with huge recallCount on a bare term, polarity absolute priority STILL holds!
  const polWallWithBareRecall = lexiconMod.renderLexiconWall(polIdx, {
    recallStats: { 'core|bare-newer-12': 999 },
  })
  assert.equal(polWallWithBareRecall.wallClusters[0].wallTerms[0], '✅ old-pol-anchor', 'Bare term recallCount MUST NOT overtake polarized term')
  assert.equal(polWallWithBareRecall.wallClusters[0].wallTerms[1], 'bare-newer-12', 'Within bare tier, high recallCount ranks first')

  // (2) Pure Ebbinghaus recallStats re-ranking on 12 polarized terms: lifts recalled old term onto wall with ZERO mutation of cached index!
  const twelvePolSpans = Array.from({ length: 12 }, (_, i) => ({
    fromTurn: i + 1,
    toTurn: i + 1,
    turns: String(i + 1),
    cluster: 'core',
    keywords: [`✅ pol-item-${String(i + 1).padStart(2, '0')}`],
    summary: `【工程】核心极性词 ${i + 1}`,
  }))
  const twelveIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: twelvePolSpans })
  const origTermsSnapshot = twelveIdx.clusters[0].allTerms.map((t) => t.term)
  const origWallSnapshot = [...twelveIdx.clusters[0].wallTerms]
  const wallBase = lexiconMod.renderLexiconWall(twelveIdx)
  assert.equal(wallBase.text.includes('pol-item-01'), false, 'Oldest polarized item-01 starts hidden in (+2词)')
  assert.ok(wallBase.text.includes('(+2词)'))

  const wallBoosted = lexiconMod.renderLexiconWall(twelveIdx, { recallStats: { 'core|pol-item-01': 3 } })
  assert.equal(wallBoosted.wallClusters[0].wallTerms[0], '✅ pol-item-01', 'Recalled old polarized item-01 must climb to #1 on 1C wall')
  assert.ok(wallBoosted.text.includes('✅ pol-item-01'))
  assert.equal(wallBoosted.bytes, Buffer.byteLength(wallBoosted.text, 'utf8'))
  assert.equal(wallBoosted.wallClusters[0].wallLineBytes, Buffer.byteLength(wallBoosted.wallClusters[0].wallLine, 'utf8'))
  // Strict zero mutation of cached index
  assert.deepEqual(twelveIdx.clusters[0].allTerms.map((t) => t.term), origTermsSnapshot, 'renderLexiconWall MUST NOT mutate cached allTerms')
  assert.deepEqual(twelveIdx.clusters[0].wallTerms, origWallSnapshot, 'renderLexiconWall MUST NOT mutate cached wallTerms')
  // Determinism when recallStats omitted
  assert.equal(lexiconMod.renderLexiconWall(twelveIdx).text, wallBase.text, 'Omitting recallStats must stay byte-identical')

  // (3) Full cross-process E2E: MCP @kw -> <storeHome>/context-compact/recall-stats/<convId>.json -> hook-pre-invocation child process!
  const dir = path.join(tmpRoot, 't-s21-01')
  const storeHome = path.join(dir, 'dsh')
  const pluginData = path.join(dir, 'plugin-data')
  const ws = path.join(dir, 'ws')
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(pluginData, { recursive: true })
  fs.mkdirSync(handoffsDir, { recursive: true })

  const convId = 'conv-s21-01-e2e'
  const sid = 'sess-s21-01-e2e'
  writeConvBinding(storeHome, convId, sid, ws)
  writeSessionArtifact(storeHome, 's2101', sid, buildMultiStageSessionEvents(sid, ws, { stageCount: 1 }))

  // 12 cold polarized terms in `core` (T1..T12) + 10 recent 1B spans (T50..T68) pushing `core` cleanly into 1C
  const e2eSpans = [
    ...twelvePolSpans.map((sp) => ({ ...sp, updatedAt: 1000 + sp.toTurn })),
    ...Array.from({ length: 10 }, (_, i) => ({
      fromTurn: 50 + i * 2,
      toTurn: 51 + i * 2,
      turns: `${50 + i * 2}..${51 + i * 2}`,
      cluster: `recent-${i}`,
      topics: [`recent-${i}`],
      keywords: [`✅ rec-kw-${i}`],
      summary: `【工程】热区工程章 ${i}`,
      updatedAt: 2000 + i,
    })),
  ]
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({ version: 1, conversationId: convId, dshSessionId: sid, updatedAt: 5000, spans: e2eSpans }, null, 2),
    'utf8',
  )
  writeStagedHandoff(storeHome, convId, {
    version: 1,
    handoffId: 'ho-s21-01-a',
    conversationId: convId,
    dshSessionId: sid,
    parserCaps: ['dual-track-v1'],
    currentTurn: 70,
    createdAt: Date.now(),
    summaryBlocks: [],
    recallTags: [],
    recentTurns: [{ turn: 70, user: 'u', assistant: 'a' }],
  })
  const trPath = path.join(dir, 'transcript_full.jsonl')
  const trLines = [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\n测试跨进程温习\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '收到' }),
    JSON.stringify({ step_index: 3, type: 'CHECKPOINT', status: 'DONE' }),
  ]
  fs.writeFileSync(trPath, `${trLines.join('\n')}\n`, 'utf8')
  const hookPayload = {
    conversationId: convId,
    transcriptPath: trPath,
    workspacePaths: [ws],
    artifactDirectoryPath: dir,
    lastUserInput: '继续检查跨进程温习',
  }

  // Before @kw recall: hook child process renders 1C WITHOUT pol-item-01
  const beforeHook = runPreInvocation(hookPayload, { storeHome, pluginData })
  const beforeMsg = (beforeHook.json?.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n')
  const beforeSec1C = beforeMsg.split('### 1C. 工程关键词库\n')[1] || ''
  assert.ok(beforeSec1C.includes('**core**'), `Expected **core** in 1C:\n${beforeSec1C}`)
  assert.equal(beforeSec1C.includes('pol-item-01'), false, `pol-item-01 should be hidden before recall:\n${beforeSec1C}`)

  // MCP process invokes @kw:pol-item-01 twice (deduped +1 per call -> count === 2)
  const client = new CompactMcpTestClient(storeHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  const meta = { 'antigravity.google/conversation_id': convId, 'antigravity.google/root_conversation_id': convId }
  try {
    await client.handshake()
    const r1 = await client.callTool('context_recall', { target: '@kw:pol-item-01' }, meta)
    assert.equal(r1.isError, false, r1.text)
    assert.ok(r1.text.includes('pol-item-01'))
    const r2 = await client.callTool('context_recall', { target: '@kw', query: 'pol-item-01' }, meta)
    assert.equal(r2.isError, false, r2.text)

    const statsDir = path.join(storeHome, 'context-compact', 'recall-stats')
    const statsFile = path.join(statsDir, `${convId}.json`)
    assert.equal(fs.existsSync(statsFile), true, 'MCP @kw hit MUST persist recall-stats/<convId>.json')
    assert.equal(fs.readdirSync(statsDir).some((n) => n.endsWith('.tmp')), false, 'Zero .tmp leftovers in recall-stats/')
    const statsJson = JSON.parse(fs.readFileSync(statsFile, 'utf8'))
    assert.equal(statsJson.entries?.['core|pol-item-01']?.count, 2, `Expected count=2, got ${JSON.stringify(statsJson)}`)

    // Trigger fresh hook child process (new checkpoint step) -> reads recall-stats/<convId>.json across OS process boundary!
    writeStagedHandoff(storeHome, convId, {
      version: 1,
      handoffId: 'ho-s21-01-b',
      conversationId: convId,
      dshSessionId: sid,
      parserCaps: ['dual-track-v1'],
      currentTurn: 71,
      createdAt: Date.now(),
      summaryBlocks: [],
      recallTags: [],
      recentTurns: [{ turn: 71, user: 'u2', assistant: 'a2' }],
    })
    const trLines2 = [
      ...trLines,
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', content: '[AGY_COMPACT_HANDOFF_V1 handoff=ho-s21-01-a checkpoint=3]' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>\n第二轮\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', content: '好' }),
      JSON.stringify({ step_index: 7, type: 'CHECKPOINT', status: 'DONE' }),
    ]
    fs.writeFileSync(trPath, `${trLines2.join('\n')}\n`, 'utf8')
    const afterHook = runPreInvocation({ ...hookPayload, lastUserInput: '第二次切窗核验' }, { storeHome, pluginData })
    const afterMsg = (afterHook.json?.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n')
    const afterSec1C = afterMsg.split('### 1C. 工程关键词库\n')[1] || ''
    assert.ok(afterSec1C.includes('✅ pol-item-01'), `Cross-process recall-stats MUST lift ✅ pol-item-01 onto 1C wall:\n${afterSec1C}`)

    // (4a) 512-entry LRU cap verification
    const convLru = 'conv-s21-01-lru'
    const sidLru = 'sess-s21-01-lru'
    writeConvBinding(storeHome, convLru, sidLru, ws)
    writeSessionArtifact(storeHome, 's2101', sidLru, buildMultiStageSessionEvents(sidLru, ws, { stageCount: 1 }))
    fs.writeFileSync(
      path.join(handoffsDir, `main-spans-${convLru}.json`),
      JSON.stringify({
        version: 1,
        conversationId: convLru,
        dshSessionId: sidLru,
        updatedAt: 5000,
        spans: [{ fromTurn: 1, toTurn: 1, turns: '1', cluster: 'lru', keywords: ['✅ lru-trigger-kw'], summary: '【工程】LRU测试' }],
      }),
      'utf8',
    )
    const seededEntries = {}
    for (let i = 0; i < 512; i += 1) {
      seededEntries[`seed|k-${String(i).padStart(4, '0')}`] = { count: 1, lastRecalledAt: 1000 + i }
    }
    const lruFile = path.join(statsDir, `${convLru}.json`)
    fs.writeFileSync(lruFile, JSON.stringify({ version: 1, updatedAt: 2000, entries: seededEntries }), 'utf8')
    const lruRes = await client.callTool('context_recall', { target: '@kw:lru-trigger-kw' }, {
      'antigravity.google/conversation_id': convLru,
      'antigravity.google/root_conversation_id': convLru,
    })
    assert.equal(lruRes.isError, false, lruRes.text)
    const lruAfter = JSON.parse(fs.readFileSync(lruFile, 'utf8'))
    assert.equal(Object.keys(lruAfter.entries).length, 512, 'recall-stats file MUST enforce strict 512-entry LRU cap')
    assert.equal('seed|k-0000' in lruAfter.entries, false, 'Oldest LRU entry seed|k-0000 must be evicted')
    assert.equal(lruAfter.entries['lru|lru-trigger-kw']?.count, 1, 'Newly hit key must be retained')

    // (4b) Corrupt JSON degrades safely in BOTH handoff-builder and MCP!
    fs.writeFileSync(statsFile, '{corrupt-json-payload', 'utf8')
    assert.equal(builderMod.loadLexiconRecallStatsSync(storeHome, convId), null, 'Corrupt recall-stats JSON must safely degrade to null')
    const corruptRecall = await client.callTool('context_recall', { target: '@kw:pol-item-02' }, meta)
    assert.equal(corruptRecall.isError, false, 'Corrupt recall-stats file MUST NOT crash MCP @kw recall')
  } finally {
    await client.close()
  }

  // (4c) Unwritable recall-stats path (blocked by regular file) silently ignored without failing MCP @kw!
  const unwritableHome = path.join(dir, 'dsh-unwritable')
  const uwHandoffs = path.join(unwritableHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(uwHandoffs, { recursive: true })
  fs.mkdirSync(path.join(unwritableHome, 'context-compact'), { recursive: true })
  fs.writeFileSync(path.join(unwritableHome, 'context-compact', 'recall-stats'), 'blocker-file', 'utf8')
  const convUw = 'conv-s21-01-uw'
  const sidUw = 'sess-s21-01-uw'
  writeConvBinding(unwritableHome, convUw, sidUw, ws)
  writeSessionArtifact(unwritableHome, 's2101', sidUw, buildMultiStageSessionEvents(sidUw, ws, { stageCount: 1 }))
  fs.writeFileSync(
    path.join(uwHandoffs, `main-spans-${convUw}.json`),
    JSON.stringify({
      version: 1,
      conversationId: convUw,
      dshSessionId: sidUw,
      updatedAt: 5000,
      spans: [{ fromTurn: 1, toTurn: 1, turns: '1', cluster: 'uw', keywords: ['✅ unwritable-ok'], summary: '【工程】只读测试' }],
    }),
    'utf8',
  )
  const uwClient = new CompactMcpTestClient(unwritableHome, { supportsRoots: true, roots: [pathToFileURL(ws).href] })
  try {
    await uwClient.handshake()
    const uwRes = await uwClient.callTool('context_recall', { target: '@kw:unwritable-ok' }, {
      'antigravity.google/conversation_id': convUw,
      'antigravity.google/root_conversation_id': convUw,
    })
    assert.equal(uwRes.isError, false, `Write failure in recall-stats MUST be silently ignored: ${uwRes.text}`)
    assert.ok(uwRes.text.includes('unwritable-ok'))
  } finally {
    await uwClient.close()
  }
})

// ============================================================================
// 73. T-S21-02: Stage 2.1 Gem 2 — polarityHistory End-Item Dedup, 3-Step Cap (slice(-3)),
//     Substantive Note Evolution & 1C Wall Single-Latest Invariant
// ============================================================================
test('73. T-S21-02: polarityHistory end-item dedup, strict 3-step cap, same-polarity substantive note evolution & 1C single-latest wall', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  // (1) 5-step polarity oscillation caps strictly to latest 3 transitions (slice(-3))
  const oscSpans = [
    { fromTurn: 1, toTurn: 1, turns: '1', cluster: 'eng', keywords: ['📌 osc-kw'], summary: '【工程】T1', updatedAt: 10 },
    { fromTurn: 2, toTurn: 2, turns: '2', cluster: 'eng', keywords: ['✅ osc-kw'], summary: '【工程】T2', updatedAt: 20 },
    { fromTurn: 3, toTurn: 3, turns: '3', cluster: 'eng', keywords: ['❌ osc-kw'], summary: '【工程】T3', updatedAt: 30 },
    { fromTurn: 4, toTurn: 4, turns: '4', cluster: 'eng', keywords: ['📌 osc-kw'], summary: '【工程】T4', updatedAt: 40 },
    { fromTurn: 5, toTurn: 5, turns: '5', cluster: 'eng', keywords: ['✅ osc-kw'], summary: '【工程】T5', updatedAt: 50 },
    { fromTurn: 6, toTurn: 6, turns: '6', cluster: 'eng', keywords: ['❌ osc-kw (终版)'], summary: '【工程】T6', updatedAt: 60 },
  ]
  const oscIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: oscSpans })
  const oscTerm = oscIdx.clusterByName.get('eng').allTerms.find((t) => t.canonicalKey === 'osc-kw')
  assert.equal(oscTerm.polarityHistory.length, 3, 'polarityHistory MUST cap strictly to 3 steps')
  assert.deepEqual(oscTerm.polarityHistory.map((h) => `${h.from}->${h.to}`), ['❌->📌', '📌->✅', '✅->❌'])
  const oscKw = lexiconMod.queryLexiconByKeyword(oscIdx, 'osc-kw')
  assert.ok(oscKw.matchedClusters[0].matchedTermDisplay[0].includes('[❌→📌→✅→❌]'))
  // 1C wall shows ONLY latest single term (no evolution chain bracket)
  const oscWall = lexiconMod.renderLexiconWall(oscIdx)
  assert.ok(oscWall.text.includes('❌ osc-kw (终版)'))
  assert.equal(oscWall.text.includes('[❌→📌'), false, '1C wall MUST NOT render evolution chain')

  // (2) Same-polarity substantive note evolution + duplicate-note dedup + 3-step cap + Push Point 2 authority sync
  const noteSpans = [
    { fromTurn: 1, toTurn: 1, turns: '1', cluster: 'cache', keywords: ['✅ recall-store (内存Map)'], summary: '【工程】N1', updatedAt: 10 },
    { fromTurn: 2, toTurn: 2, turns: '2', cluster: 'cache', keywords: ['✅ recall-store (内存Map)'], summary: '【工程】N2 重复不变', updatedAt: 20 },
    { fromTurn: 3, toTurn: 3, turns: '3', cluster: 'cache', keywords: ['✅ recall-store (跨进程JSON)'], summary: '【工程】N3 实质演进', updatedAt: 30 },
    { fromTurn: 4, toTurn: 4, turns: '4', cluster: 'cache', keywords: ['✅ recall-store (512-LRU原子写)'], summary: '【工程】N4 再演进', updatedAt: 40 },
    { fromTurn: 5, toTurn: 5, turns: '5', cluster: 'cache', keywords: ['bare-note-kw (初版说明)'], summary: '【工程】B1', updatedAt: 50 },
    { fromTurn: 6, toTurn: 6, turns: '6', cluster: 'cache', keywords: ['bare-note-kw (修订说明)'], summary: '【工程】B2', updatedAt: 60 },
    { fromTurn: 7, toTurn: 7, turns: '7', cluster: 'cache', keywords: ['bare-no-old'], summary: '【工程】C1', updatedAt: 70 },
    { fromTurn: 8, toTurn: 8, turns: '8', cluster: 'cache', keywords: ['bare-no-old (补注)'], summary: '【工程】C2', updatedAt: 80 },
  ]
  const authoritySpans = [
    { fromTurn: 20, toTurn: 20, turns: '20', cluster: 'cache', keywords: ['✅ recall-store (热区权威终版)'], summary: '【工程】1B权威更新', updatedAt: 200 },
  ]
  const noteIdx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: noteSpans, polarityAuthoritySpans: authoritySpans })
  const storeTerm = noteIdx.clusterByName.get('cache').allTerms.find((t) => t.canonicalKey === 'recall-store')
  assert.equal(storeTerm.polarityHistory.length, 3, 'Total note evolutions (2 in main + 1 in authority) must keep strictly 3 steps without dup')
  assert.equal(storeTerm.note, '热区权威终版')

  const kwStore = lexiconMod.queryLexiconByKeyword(noteIdx, 'recall-store')
  const storeDisp = kwStore.matchedClusters[0].matchedTermDisplay[0]
  assert.ok(
    storeDisp.includes('[✅(内存Map)→✅(跨进程JSON)→✅(512-LRU原子写)→✅(热区权威终版)]'),
    `Expected clear note evolution chain in @kw matchedTermDisplay, got: ${storeDisp}`,
  )
  const noteWall = lexiconMod.renderLexiconWall(noteIdx)
  assert.ok(noteWall.text.includes('✅ recall-store (热区权威终版)'))
  assert.equal(noteWall.text.includes('内存Map'), false, '1C wall MUST only show latest single entry for evolved term')

  // Bare term with old note -> `[初版说明→修订说明]`; bare term without old note -> no broken `[→补注]`
  const kwBare = lexiconMod.queryLexiconByKeyword(noteIdx, 'bare-note-kw')
  assert.ok(kwBare.matchedClusters[0].matchedTermDisplay[0].includes('[初版说明→修订说明]'))
  const kwNoOld = lexiconMod.queryLexiconByKeyword(noteIdx, 'bare-no-old')
  assert.equal(kwNoOld.matchedClusters[0].matchedTermDisplay[0], 'bare-no-old (补注)', 'Bare term without old polarity/note must not emit broken [→...]')
})

// ============================================================================
// 74. T-S21-03: Stage 2.1 Gem 3 — @kw Related Clusters 8-Preview-Term ±10 Co-Turn +
//     Polarity Priority + Optional recallStats Re-Ranking (Zero Cache Mutation)
// ============================================================================
test('74. T-S21-03: @kw Related Clusters ±10 Co-Turn + polarity priority + optional recallStats preview ranking (0 cache mutation)', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  const spans = [
    // Primary cluster with main hit at T50..T52 -> Co-Turn window is [40, 62]
    { fromTurn: 50, toTurn: 52, turns: '50..52', cluster: 'alpha', links: ['beta'], keywords: ['✅ alpha-target-kw'], summary: '【工程】命中主区间 50..52' },
    // Related cluster `beta`:
    // - Exact -10 boundary (T40): bare term
    { fromTurn: 38, toTurn: 40, turns: '38..40', cluster: 'beta', keywords: ['coturn-bare-minus10'], summary: '【工程】-10 边界共现裸词' },
    // - Exact +10 boundary (T62): polarized term
    { fromTurn: 62, toTurn: 64, turns: '62..64', cluster: 'beta', keywords: ['✅ coturn-pol-plus10'], summary: '【工程】+10 边界共现极性词' },
    // - Just outside -10 (T39) and +10 (T63): NOT Co-Turn!
    { fromTurn: 35, toTurn: 39, turns: '35..39', cluster: 'beta', keywords: ['outside-minus11'], summary: '【工程】-11 越界词' },
    { fromTurn: 63, toTurn: 65, turns: '63..65', cluster: 'beta', keywords: ['outside-plus11'], summary: '【工程】+11 越界词' },
    // - Distant newer turns T200..T209 (2 polarized + 8 bare)
    { fromTurn: 208, toTurn: 208, turns: '208', cluster: 'beta', keywords: ['✅ dist-pol-208'], summary: '【工程】远期极性 208' },
    { fromTurn: 209, toTurn: 209, turns: '209', cluster: 'beta', keywords: ['❌ dist-pol-209'], summary: '【工程】远期极性 209' },
    ...Array.from({ length: 8 }, (_, i) => ({
      fromTurn: 200 + i,
      toTurn: 200 + i,
      turns: String(200 + i),
      cluster: 'beta',
      keywords: [`dist-bare-${200 + i}`],
      summary: `【工程】远期裸词 ${200 + i}`,
    })),
  ]

  const idx = lexiconMod.buildEngineeringLexiconIndex({ mainSpans: spans })
  const betaOrigAllTerms = idx.clusterByName.get('beta').allTerms.map((t) => t.term)

  const res = lexiconMod.queryLexiconByKeyword(idx, 'alpha-target-kw')
  assert.equal(res.matched, true)
  assert.equal(res.relatedClusters.length, 1)
  assert.equal(res.relatedClusters[0].cluster, 'beta')
  const preview = res.relatedClusters[0].terms
  assert.equal(preview.length, 8, 'Related cluster preview must keep at most 8 terms')
  assert.equal(preview[0], '✅ coturn-pol-plus10', 'Co-Turn + Polarity MUST rank #1')
  assert.equal(preview[1], 'coturn-bare-minus10', 'Co-Turn bare term MUST rank #2 ahead of distant polarized & newer terms')
  assert.equal(preview[2], '❌ dist-pol-209', 'Distant polarized terms must rank ahead of distant bare terms')
  assert.equal(preview[3], '✅ dist-pol-208', 'Distant polarized terms must rank ahead of distant bare terms')
  assert.equal(preview.includes('outside-minus11'), false, 'T39 (-11) MUST NOT be treated as Co-Turn')
  assert.equal(preview.includes('outside-plus11'), false, 'T63 (+11) MUST NOT be treated as Co-Turn')

  // With optional recallStats: boosts recalled distant bare term inside non-CoTurn bare tier without overriding Co-Turn or Polarity!
  const resWithStats = lexiconMod.queryLexiconByKeyword(idx, 'alpha-target-kw', {
    recallStats: { 'beta|outside-plus11': 5 },
  })
  const previewWithStats = resWithStats.relatedClusters[0].terms
  assert.equal(previewWithStats[0], '✅ coturn-pol-plus10')
  assert.equal(previewWithStats[1], 'coturn-bare-minus10')
  assert.equal(previewWithStats[4], 'outside-plus11', 'Recalled distant bare term should lead the non-CoTurn bare tier')

  // Verify ZERO in-place mutation of cached `beta.allTerms`
  assert.deepEqual(
    idx.clusterByName.get('beta').allTerms.map((t) => t.term),
    betaOrigAllTerms,
    'queryLexiconByKeyword MUST NOT mutate cached relCl.allTerms',
  )
})

// ============================================================================
// 75. T-S21-04: Stage 2.1 Minor Fix a — Odd Unpaired Single Backtick Cross-Track Anti-Swallow
//     (Dual-Track T351..358 Pattern) & Paired-Backtick T:13333 Preservation
// ============================================================================
test('75. T-S21-04: odd unpaired single-backtick cross-track anti-swallow (Dual-Track T351..358) while preserving paired backtick masking', async () => {
  const lexiconMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lexicon-index.mjs')).href)

  // (1) Odd unpaired single backtick in engineering + paired code span(s) in companion MUST NOT swallow real 【陪伴】!
  const dualTrackPipe = lexiconMod.splitDualTrackSummary(
    '【工程】T351..358 排查 `unclosed 路径导致错位 | 【陪伴】休息区聊 `relay-dispatch` 笑翻',
    '',
  )
  assert.equal(dualTrackPipe.hasCompanionMarker, true, 'Odd unpaired single backtick MUST NOT swallow | 【陪伴】')
  assert.equal(dualTrackPipe.engPart, '【工程】T351..358 排查 `unclosed 路径导致错位')
  assert.equal(dualTrackPipe.companionPart, '休息区聊 `relay-dispatch` 笑翻')

  const dualTrackCommaAndNested = lexiconMod.splitDualTrackSummary(
    '【工程】修改 `a` 和未闭合 `b，【陪伴】吐槽 `【陪伴】` 反引号和 `foo` 很开心',
    '',
  )
  assert.equal(dualTrackCommaAndNested.hasCompanionMarker, true)
  assert.equal(dualTrackCommaAndNested.engPart, '【工程】修改 `a` 和未闭合 `b')
  assert.equal(dualTrackCommaAndNested.companionPart, '吐槽 `【陪伴】` 反引号和 `foo` 很开心', 'Paired `【陪伴】` inside companion must stay masked, not double-split')

  const dualTrackRevision = lexiconMod.splitDualTrackSummary(
    '【工程】初版 `unclosed | 【陪伴】初版聊 `x`；[修订 T358] 补充工程 `y`；【陪伴】修订聊 `z`',
    '',
  )
  assert.equal(dualTrackRevision.hasCompanionMarker, true)
  assert.equal(dualTrackRevision.engPart, '【工程】初版 `unclosed；[修订 T358] 补充工程 `y`')
  assert.equal(dualTrackRevision.companionPart, '初版聊 `x`；修订聊 `z`')

  const dualTrackNewline = lexiconMod.splitDualTrackSummary(
    '【工程】单反引号未闭合 `oops\n【陪伴】换行的真实陪伴尾巴 `ok',
    '',
  )
  assert.equal(dualTrackNewline.hasCompanionMarker, true, 'Newline track boundary must never be swallowed by single backtick')
  assert.ok(dualTrackNewline.companionPart.includes('换行的真实陪伴尾巴'))

  // (2) Paired backtick & multi-backtick masking contracts (including T:13333/T:13334) MUST stay 100% intact!
  const preservedMasked = [
    '【工程】T960 排查 `【陪伴】` 反引号代码段误切',
    '【工程】T969..977 升级 ``a ` 【陪伴/互动】`` 双反引号扫描器',
    '【工程】示例 `【工程】A | 【陪伴】B` 与 `foo` 配对代码样例',
  ]
  for (const sample of preservedMasked) {
    assert.equal(lexiconMod.findRealCompanionMarkerSpans(sample).length, 0, `Paired code span MUST stay masked: ${sample}`)
    const sp = lexiconMod.splitDualTrackSummary(sample, '')
    assert.equal(sp.hasCompanionMarker, false)
    assert.equal(sp.companionPart, '')
  }
})

// ============================================================================
// 76. T-TODO14: context_recall Image Path + main-spans Summary Binding,
//     summaries_only [图片路径: ...] & Multi-Frame Zstd parentSession Preservation
// ============================================================================
test('76. T-TODO14: sha256 sharded image placeholders, MCP recall summary binding, summaries_only image paths & multi-frame Zstd Route B ancestor penetration', async () => {
  const mcpMod = await import(pathToFileURL(MCP_SCRIPT).href)
  const dir = path.join(tmpRoot, 't-todo14')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  createLocalKbStore(storeHome, ws)

  const hexA = 'da5e13eca1daf3bd877be594cc5a932e2d332cf4c624b7ea0daefc915435a604'
  const hexB = 'b41f90c2e8a745619d0f3e2c1a8b7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c'
  const hexFlat = '11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff'
  const writeObj = (relPath) => {
    const full = path.join(storeHome, 'attachments', 'v1', 'objects', ...relPath.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    return full.replace(/\\/g, '/')
  }
  const shardPathA = writeObj(`${hexA.slice(0, 2)}/${hexA}`)
  const shardPathB = writeObj(`${hexB.slice(0, 2)}/${hexB}`)
  const flatPath = writeObj(hexFlat)

  // (1) handoff-builder.mjs#formatImageAttachmentPlaceholder & cleanShieldBody parity
  assert.equal(
    builderMod.formatImageAttachmentPlaceholder(
      { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
      { dshHome: storeHome },
    ),
    `[图片: ${shardPathA} (image/png)]`,
  )
  assert.equal(
    builderMod.formatImageAttachmentPlaceholder(
      { type: 'image', attachment: { attachmentId: `SHA256:${hexFlat.toUpperCase()}`, mediaType: 'image/jpeg' } },
      { dshHome: storeHome },
    ),
    `[图片: ${flatPath} (image/jpeg)]`,
  )
  assert.equal(
    builderMod.formatImageAttachmentPlaceholder(
      { type: 'image', attachment: { attachmentId: 'sha256:../../etc/passwd', mediaType: 'image/png' } },
      { dshHome: storeHome },
    ),
    '[图片附件 (image/png)]',
  )
  assert.equal(
    builderMod.formatImageAttachmentPlaceholder(
      { type: 'image', attachment: { attachmentId: 'md5:da5e13ec', mediaType: 'image/png' } },
      { dshHome: storeHome },
    ),
    '[图片附件 (image/png)]',
  )
  assert.equal(
    builderMod.formatImageAttachmentPlaceholder(
      { type: 'image', attachment: { attachmentId: 'sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff', mediaType: 'image/png' } },
      { dshHome: storeHome },
    ),
    '[图片附件 (image/png)]',
  )
  const cleanInline = builderMod.cleanShieldBody(
    `上传图 {"type":"image","attachment":{"attachmentId":"sha256:${hexA}","mediaType":"image/png"}} 完成`,
    { dshHome: storeHome },
  )
  assert.ok(cleanInline.includes(`[图片: ${shardPathA} (image/png)]`), cleanInline)

  // (2) mcp-server.mjs#foldSessionHeaders unit protection for all 4 lineage keys
  const foldedHeader = mcpMod.foldSessionHeaders([
    {
      seq: 0,
      type: 'session/created',
      header: {
        id: 'sess-mf-child',
        parentSession: 'sess-mf-parent',
        parentSessionId: 'sess-mf-parent',
        parentId: 'sess-mf-parent',
        rootSessionId: 'sess-mf-root',
      },
    },
    {
      seq: 1,
      type: 'request/header',
      data: {
        header: {
          id: 'sess-mf-child',
          parentSession: null,
          parentSessionId: '',
          parentId: '   ',
          rootSessionId: null,
        },
      },
    },
  ])
  assert.equal(foldedHeader.parentSession, 'sess-mf-parent')
  assert.equal(foldedHeader.parentSessionId, 'sess-mf-parent')
  assert.equal(foldedHeader.parentId, 'sess-mf-parent')
  assert.equal(foldedHeader.rootSessionId, 'sess-mf-root')

  const foldedUpdate = mcpMod.foldSessionHeaders([
    { seq: 0, header: { parentSession: '', parentSessionId: null, rootSessionId: 'root-old' } },
    { seq: 1, data: { header: { parentSession: 'parent-new', parentSessionId: 'parent-new', rootSessionId: 'root-new' } } },
  ])
  assert.equal(foldedUpdate.parentSession, 'parent-new')
  assert.equal(foldedUpdate.parentSessionId, 'parent-new')
  assert.equal(foldedUpdate.rootSessionId, 'root-new')

  // (3) Prepare parent + multi-frame Zstd child archives + main-spans ledger for MCP stdio E2E
  const baseTime = Date.parse('2026-12-08T02:00:00.000Z')
  const parentSid = 'sess-todo14-parent'
  const childSid = 'sess-todo14-child'
  const convId = 'conv-todo14-child'
  writeConvBinding(storeHome, convId, childSid, ws)

  // Parent archive has Turn 1 with image A + checkpoint S2-3, Turn 2 pure text
  const parentEvents = [
    { seq: 0, type: 'session/created', time: baseTime, header: { id: parentSid, cwd: ws }, data: { header: { id: parentSid, cwd: ws } } },
    { seq: 1, type: 'turn/start', time: baseTime + 500, data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 1000,
      data: {
        source: { kind: 'human' },
        content: [
          { type: 'text', text: '父会话发来两张排障截图' },
          { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
          { type: 'image', attachment: { attachmentId: `sha256:${hexB}`, mediaType: 'image/webp' } },
        ],
      },
    },
    {
      seq: 3,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 2000,
      data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'PARENT_ROUTE_B_IMAGE_OK' }] } },
    },
    { seq: 4, type: 'turn/end', time: baseTime + 3000, data: { turn: 1 } },
    {
      seq: 5,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: 2, end: 3 },
      sourceEventSeqs: [2, 3],
      time: baseTime + 4000,
      data: {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{ type: 'text', text: '[Compact turns:1 topics:ui] 父会话截图排查 [recall: @span:S2-3 turns:1]' }],
      },
    },
  ]
  writeSessionArtifact(storeHome, 'proj-todo14', parentSid, parentEvents, { compress: true })

  // Child archive: 2-frame Zstd where Frame 1 sets parentSession/parentSessionId and Frame 2 tries to wipe them with null/""
  const childDir = path.join(storeHome, 'sessions', 'proj-todo14', childSid)
  fs.mkdirSync(childDir, { recursive: true })
  const childFrame1 = [
    {
      seq: 0,
      type: 'session/created',
      time: baseTime + 10000,
      header: { id: childSid, cwd: ws, parentSession: parentSid, parentSessionId: parentSid, rootSessionId: parentSid },
      data: { header: { id: childSid, cwd: ws, parentSession: parentSid, parentSessionId: parentSid, rootSessionId: parentSid } },
    },
    { seq: 1, type: 'turn/start', time: baseTime + 11000, data: { turn: 1 } },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 12000,
      data: {
        source: { kind: 'human' },
        content: [
          { type: 'text', text: '子会话截图排查' },
          { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
          { type: 'image', attachment: { attachmentId: `sha256:${hexB}`, mediaType: 'image/webp' } },
        ],
      },
    },
    {
      seq: 3,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 13000,
      data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已确认两张子会话截图。' }] } },
    },
    { seq: 4, type: 'turn/end', time: baseTime + 14000, data: { turn: 1 } },
  ]
  const childFrame2 = [
    {
      seq: 5,
      type: 'request/header',
      time: baseTime + 15000,
      data: { header: { id: childSid, cwd: ws, parentSession: null, parentSessionId: '', parentId: '   ', rootSessionId: null } },
    },
    { seq: 6, type: 'turn/start', time: baseTime + 16000, data: { turn: 2 } },
    {
      seq: 7,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 17000,
      data: { source: { kind: 'human' }, content: [{ type: 'text', text: '第2轮纯文本讨论，不含任何图片。' }] },
    },
    {
      seq: 8,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 18000,
      data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '第2轮纯文本回复完成。' }] } },
    },
    { seq: 9, type: 'turn/end', time: baseTime + 19000, data: { turn: 2 } },
    {
      seq: 10,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: 2, end: 3 },
      sourceEventSeqs: [2, 3],
      time: baseTime + 20000,
      data: {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{ type: 'text', text: '[Compact turns:1 topics:ui] 子会话第1轮截图摘要 [recall: @span:S2-3 turns:1]' }],
      },
    },
  ]
  fs.writeFileSync(
    path.join(childDir, 'session.jsonl.zstd'),
    Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(childFrame1.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')),
      zlib.zstdCompressSync(Buffer.from(childFrame2.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')),
    ]),
  )

  // Write main-spans ledgers for child & parent
  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      spans: [
        {
          fromTurn: 1,
          toTurn: 1,
          turns: '1',
          topics: ['ui'],
          summary: 'T1 图1显示顶部栏错位；T1 图2显示弹窗 502 报错',
        },
        {
          fromTurn: 2,
          toTurn: 2,
          turns: '2',
          topics: ['arch'],
          summary: 'T2 纯文本讨论模块边界',
        },
      ],
    }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-session-${parentSid}.json`),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      spans: [
        {
          fromTurn: 1,
          toTurn: 1,
          turns: '1',
          topics: ['ui'],
          summary: 'T1 父会话截图1显示登录白屏；T1 父会话截图2显示接口超时',
        },
      ],
    }, null, 2),
    'utf8',
  )

  const client = new CompactMcpTestClient(storeHome, { roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (a) Full @turn:1 resolves both sharded paths + distinct main-spans summaries (summary first, path second)
    const turnFull = await client.callTool('context_recall', { target: '@turn:1' }, meta)
    assert.equal(turnFull.isError, false, turnFull.text)
    assert.equal(turnFull.text.includes('[image]'), false, 'MCP @turn must not emit bare [image]')
    assert.ok(turnFull.text.includes(`[图片摘要: T1 图1显示顶部栏错位 | 原图: ${shardPathA} (image/png)]`), turnFull.text)
    assert.ok(turnFull.text.includes(`[图片摘要: T1 图2显示弹窗 502 报错 | 原图: ${shardPathB} (image/webp)]`), turnFull.text)

    // (b) Full @span:S2-3 & @archive:S2-3 restore paths + inline summaries
    const spanFull = await client.callTool('context_recall', { target: '@span:S2-3' }, meta)
    assert.equal(spanFull.isError, false, spanFull.text)
    assert.ok(spanFull.text.includes(`[图片摘要: T1 图1显示顶部栏错位 | 原图: ${shardPathA} (image/png)]`), spanFull.text)

    const archiveFull = await client.callTool('context_recall', { target: '@archive:S2-3' }, meta)
    assert.equal(archiveFull.isError, false, archiveFull.text)
    assert.ok(archiveFull.text.includes(`[图片摘要: T1 图1显示顶部栏错位 | 原图: ${shardPathA} (image/png)]`), archiveFull.text)
    assert.ok(archiveFull.text.includes(`[图片摘要: T1 图2显示弹窗 502 报错 | 原图: ${shardPathB} (image/webp)]`), archiveFull.text)

    // (c) summaries_only appends compact [图片路径: ...] for image spans and ZERO extra lines for text-only spans
    const sumImg = await client.callTool('context_recall', { target: '@turn:1', mode: 'summaries_only' }, meta)
    assert.equal(sumImg.isError, false, sumImg.text)
    assert.ok(sumImg.text.includes(`  [图片路径: ${shardPathA} (image/png); ${shardPathB} (image/webp)]`), sumImg.text)

    const sumNoImg = await client.callTool('context_recall', { target: '@turn:2', mode: 'summaries_only' }, meta)
    assert.equal(sumNoImg.isError, false, sumNoImg.text)
    assert.equal(sumNoImg.text.includes('[图片路径:'), false, `Text-only span must not emit [图片路径:]: ${sumNoImg.text}`)

    // (d) Multi-frame Zstd Route B ancestor penetration (?session=<parentSid>) MUST NOT fail with DSH_E_ARCHIVE_SCOPE
    const parentTurn = await client.callTool('context_recall', { target: `@turn:1?session=${parentSid}` }, meta)
    assert.equal(parentTurn.isError, false, `Multi-frame Zstd Route B penetration failed: ${parentTurn.text}`)
    assert.equal(parentTurn.text.includes('DSH_E_ARCHIVE_SCOPE'), false, parentTurn.text)
    assert.ok(parentTurn.text.includes('PARENT_ROUTE_B_IMAGE_OK'), parentTurn.text)
    assert.ok(parentTurn.text.includes(`[图片摘要: T1 父会话截图1显示登录白屏 | 原图: ${shardPathA} (image/png)]`), parentTurn.text)
    assert.ok(parentTurn.text.includes(`[图片摘要: T1 父会话截图2显示接口超时 | 原图: ${shardPathB} (image/webp)]`), parentTurn.text)
  } finally {
    await client.close()
  }
})

// ============================================================================
// 77. T-TODO14-R2: Dual-Track T943 Scoring, Numbered Multi-Turn Split,
//     Non-String Lineage Guard (false/0/{}) & Multi-Element tool/result Image Extraction
// ============================================================================
test('77. T-TODO14-R2: dual-track T943 scoring, numbered multi-turn split, non-string lineage protection & multi-element tool/result', async () => {
  const mcpMod = await import(pathToFileURL(MCP_SCRIPT).href)
  const dir = path.join(tmpRoot, 't-todo14-r2')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  createLocalKbStore(storeHome, ws)

  const hexA = 'da5e13eca1daf3bd877be594cc5a932e2d332cf4c624b7ea0daefc915435a604'
  const hexB = 'b41f90c2e8a745619d0f3e2c1a8b7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c'
  const writeObj = (relPath) => {
    const full = path.join(storeHome, 'attachments', 'v1', 'objects', ...relPath.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    return full.replace(/\\/g, '/')
  }
  const shardPathA = writeObj(`${hexA.slice(0, 2)}/${hexA}`)
  const shardPathB = writeObj(`${hexB.slice(0, 2)}/${hexB}`)

  // (1) foldSessionHeaders protects non-empty lineage keys from non-string dirty values (false/0/{}/[])
  const dirtyFolded = mcpMod.foldSessionHeaders([
    {
      seq: 0,
      type: 'session/created',
      header: {
        id: 'sess-r2-child',
        parentSession: 'sess-r2-parent',
        parentSessionId: 'sess-r2-parent',
        parentId: 'sess-r2-parent',
        rootSessionId: 'sess-r2-root',
      },
    },
    {
      seq: 1,
      type: 'request/header',
      data: {
        header: {
          parentSession: false,
          parentSessionId: 0,
          parentId: {},
          rootSessionId: [],
        },
      },
    },
  ])
  assert.equal(dirtyFolded.parentSession, 'sess-r2-parent')
  assert.equal(dirtyFolded.parentSessionId, 'sess-r2-parent')
  assert.equal(dirtyFolded.parentId, 'sess-r2-parent')
  assert.equal(dirtyFolded.rootSessionId, 'sess-r2-root')

  // (2) MCP stdio E2E: T943 dual-track scoring + T1137 numbered multi-turn + multi-element tool/result mc[1+]
  const baseTime = Date.parse('2026-12-08T04:00:00.000Z')
  const sid = 'sess-todo14-r2'
  const convId = 'conv-todo14-r2'
  writeConvBinding(storeHome, convId, sid, ws)

  const events = [
    { seq: 0, type: 'session/created', time: baseTime, header: { id: sid, cwd: ws }, data: { header: { id: sid, cwd: ws } } },
    // Turn 943: user photo with dual-track summary
    { seq: 1, type: 'turn/start', time: baseTime + 1000, data: { turn: 943 } },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 2000,
      data: {
        source: { kind: 'human' },
        content: [
          { type: 'text', text: '晚上吃宵夜顺便晒张照' },
          { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
        ],
      },
    },
    {
      seq: 3,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 3000,
      data: { turn: 943, message: { role: 'assistant', content: [{ type: 'text', text: '收到T943晒照。' }] } },
    },
    { seq: 4, type: 'turn/end', time: baseTime + 4000, data: { turn: 943 } },
    {
      seq: 5,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: 2, end: 3 },
      sourceEventSeqs: [2, 3],
      time: baseTime + 5000,
      data: {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{ type: 'text', text: '[Compact turns:943 topics:companion] 双轨晒照 [recall: @span:S2-3 turns:943]' }],
      },
    },
    // Turn 1137: multi-element tool/result where image is in mc[1] (NOT mc[0])
    { seq: 6, type: 'turn/start', time: baseTime + 6000, data: { turn: 1137 } },
    {
      seq: 7,
      type: 'tool/result',
      surfaceOp: 'append',
      time: baseTime + 7000,
      data: {
        turn: 1137,
        message: {
          role: 'tool',
          source: { callId: 'call-r2-multi' },
          content: [
            { type: 'tool-result', content: [{ type: 'text', text: 'mc0-summary-text' }] },
            { type: 'tool-result', content: [{ type: 'image', attachment: { attachmentId: `sha256:${hexB}`, mediaType: 'image/webp' } }] },
          ],
        },
      },
    },
    {
      seq: 8,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 8000,
      data: { turn: 1137, message: { role: 'assistant', content: [{ type: 'text', text: '已分析多元素工具截图。' }] } },
    },
    { seq: 9, type: 'turn/end', time: baseTime + 9000, data: { turn: 1137 } },
    {
      seq: 10,
      type: 'user/message',
      surfaceOp: { op: 'replace', start: 7, end: 8 },
      sourceEventSeqs: [7, 8],
      time: baseTime + 10000,
      data: {
        source: { kind: 'compact-checkpoint', plugin: 'compact' },
        content: [{ type: 'text', text: '[Compact turns:1137 topics:ui] 多元素工具提图 [recall: @span:S7-8 turns:1137]' }],
      },
    },
  ]
  writeSessionArtifact(storeHome, 'proj-todo14-r2', sid, events, { compress: true })

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      spans: [
        {
          fromTurn: 943,
          toTurn: 943,
          turns: '943',
          topics: ['companion'],
          summary: '【工程】1. [T943] 排查压缩状态机与日志清理 | 【陪伴/互动】用户分享调试桌面的实拍打卡',
        },
        {
          fromTurn: 1133,
          toTurn: 1137,
          turns: '1133..1137',
          topics: ['ui'],
          summary: '【工程】1. [T1133..1135 排查路由与缓存] 2. [T1136 优化提示词模板] 3. [T1137 真机排障] 上传手机截图显示白屏 4. [T1137 完成回归单测]',
        },
      ],
    }, null, 2),
    'utf8',
  )

  const client = new CompactMcpTestClient(storeHome, { roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (a) Dual-track T943 picks companion 晒照 clause without 【陪伴/互动】 prefix (summary first, path second)
    const t943 = await client.callTool('context_recall', { target: '@turn:943' }, meta)
    assert.equal(t943.isError, false, t943.text)
    assert.ok(t943.text.includes(`[图片摘要: 用户分享调试桌面的实拍打卡 | 原图: ${shardPathA} (image/png)]`), t943.text)
    assert.equal(t943.text.includes('图片摘要: 【陪伴'), false, t943.text)
    assert.equal(t943.text.includes('排查压缩状态机'), false, t943.text)

    // (b) Multi-element tool/result mc[1] image is extracted in summaries_only ([图片路径: ...])
    const sum1137 = await client.callTool('context_recall', { target: '@turn:1137', mode: 'summaries_only' }, meta)
    assert.equal(sum1137.isError, false, sum1137.text)
    assert.ok(sum1137.text.includes(`  [图片路径: T1137 ${shardPathB} (image/webp)]`), sum1137.text)

    // (c) Multi-element tool/result mc[0] text + mc[1] image in @turn:, @span: & @archive:
    const turn1137 = await client.callTool('context_recall', { target: '@turn:1137' }, meta)
    assert.equal(turn1137.isError, false, turn1137.text)
    assert.ok(turn1137.text.includes('mc0-summary-text'), turn1137.text)
    assert.ok(
      turn1137.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图显示白屏 | 原图: ${shardPathB} (image/webp)]`),
      turn1137.text,
    )

    const span1137 = await client.callTool('context_recall', { target: '@span:S7-8' }, meta)
    assert.equal(span1137.isError, false, span1137.text)
    assert.ok(span1137.text.includes('mc0-summary-text'), span1137.text)
    assert.ok(
      span1137.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图显示白屏 | 原图: ${shardPathB} (image/webp)]`),
      span1137.text,
    )

    const arch1137 = await client.callTool('context_recall', { target: '@archive:S7-8' }, meta)
    assert.equal(arch1137.isError, false, arch1137.text)
    assert.ok(arch1137.text.includes('mc0-summary-text'), arch1137.text)
    assert.ok(
      arch1137.text.includes(`[图片摘要: 3. (T1137 真机排障) 上传手机截图显示白屏 | 原图: ${shardPathB} (image/webp)]`),
      arch1137.text,
    )
    assert.equal(arch1137.text.includes('T1133..1135'), false, arch1137.text)
  } finally {
    await client.close()
  }
})

// ============================================================================
// 78. T-TODO14-R3: Real DSH Top-Level type:"session" (No seq) Multi-Frame Zstd,
//     Inline Bullet T748 Path Strip & Same-Turn Multi-Image Non-Duplicate Guard
// ============================================================================
test('78. T-TODO14-R3: real DSH type:"session" multi-frame Zstd Route B penetration, inline bullet T748 strip & non-duplicate multi-image', async () => {
  const mcpMod = await import(pathToFileURL(MCP_SCRIPT).href)
  const dir = path.join(tmpRoot, 't-todo14-r3')
  const storeHome = path.join(dir, 'dsh')
  const ws = path.join(dir, 'workspace')
  fs.mkdirSync(ws, { recursive: true })
  createLocalKbStore(storeHome, ws)

  const hexA = 'da5e13eca1daf3bd877be594cc5a932e2d332cf4c624b7ea0daefc915435a604'
  const hexB = 'b41f90c2e8a745619d0f3e2c1a8b7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c'
  const writeObj = (relPath) => {
    const full = path.join(storeHome, 'attachments', 'v1', 'objects', ...relPath.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    return full.replace(/\\/g, '/')
  }
  const shardPathA = writeObj(`${hexA.slice(0, 2)}/${hexA}`)
  const shardPathB = writeObj(`${hexB.slice(0, 2)}/${hexB}`)

  // (1) foldSessionHeaders directly handles top-level type:"session" + skips type/seq/time/data/config/header
  const directFolded = mcpMod.foldSessionHeaders([
    { type: 'session', id: 'sess-top-child', parentSession: 'sess-top-ancestor', rootSessionId: 'sess-top-root', cwd: ws, config: { k: 'secret' } },
    { seq: 0, type: 'request/header', data: { header: { parentSession: '', rootSessionId: null, title: 'ok' } } },
  ])
  assert.equal(directFolded.parentSession, 'sess-top-ancestor')
  assert.equal(directFolded.rootSessionId, 'sess-top-root')
  assert.equal(directFolded.cwd, ws)
  assert.equal(directFolded.title, 'ok')
  assert.equal(directFolded.type, undefined)
  assert.equal(directFolded.config, undefined)

  // (2) Real DSH multi-frame Zstd: line 1 is top-level type:"session" (NO seq) with parentSession,
  //     line 2 has seq:0 (previously overwrote events[0]!), frame 2 has empty parentSession.
  const baseTime = Date.parse('2026-12-08T05:00:00.000Z')
  const ancestorSid = 'sess-real-zstd-ancestor'
  const childSid = 'sess-real-zstd-child'
  const convId = 'conv-real-zstd-child'
  writeConvBinding(storeHome, convId, childSid, ws)

  const ancestorDir = path.join(storeHome, 'sessions', 'proj-real-r3', ancestorSid)
  const childDir = path.join(storeHome, 'sessions', 'proj-real-r3', childSid)
  fs.mkdirSync(ancestorDir, { recursive: true })
  fs.mkdirSync(childDir, { recursive: true })

  const ancestorLines = [
    JSON.stringify({ type: 'session', id: ancestorSid, cwd: ws }),
    JSON.stringify({ seq: 0, type: 'turn/start', time: baseTime, data: { turn: 1 } }),
    JSON.stringify({
      seq: 1,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 1000,
      data: {
        source: { kind: 'human' },
        content: [
          { type: 'text', text: '祖先会话实拍两张照片' },
          { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
          { type: 'image', attachment: { attachmentId: `sha256:${hexB}`, mediaType: 'image/webp' } },
        ],
      },
    }),
    JSON.stringify({
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 2000,
      data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'REAL_ZSTD_ANCESTOR_REACHED_OK' }] } },
    }),
    JSON.stringify({ seq: 3, type: 'turn/end', time: baseTime + 3000, data: { turn: 1 } }),
  ].join('\n') + '\n'
  fs.writeFileSync(path.join(ancestorDir, 'session.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(ancestorLines, 'utf8')))

  const childFrame1Lines = [
    JSON.stringify({ type: 'session', id: childSid, parentSession: ancestorSid, rootSessionId: ancestorSid, cwd: ws }),
    JSON.stringify({ seq: 0, type: 'turn/start', time: baseTime + 10000, data: { turn: 748 } }),
    JSON.stringify({
      seq: 1,
      type: 'user/message',
      surfaceOp: 'append',
      time: baseTime + 11000,
      data: {
        source: { kind: 'human' },
        content: [
          { type: 'text', text: '休息区发两张图但摘要只写了1句' },
          { type: 'image', attachment: { attachmentId: `sha256:${hexA}`, mediaType: 'image/png' } },
          { type: 'image', attachment: { attachmentId: `sha256:${hexB}`, mediaType: 'image/webp' } },
        ],
      },
    }),
    JSON.stringify({
      seq: 2,
      type: 'assistant/message',
      surfaceOp: 'append',
      time: baseTime + 12000,
      data: { turn: 748, message: { role: 'assistant', content: [{ type: 'text', text: '已收到T748两张图。' }] } },
    }),
    JSON.stringify({ seq: 3, type: 'turn/end', time: baseTime + 13000, data: { turn: 748 } }),
  ].join('\n') + '\n'
  const childFrame2Lines = [
    JSON.stringify({ type: 'session', id: childSid, parentSession: null, rootSessionId: '' }),
    JSON.stringify({ seq: 4, type: 'request/header', time: baseTime + 14000, data: { header: { parentSession: '', cwd: ws } } }),
  ].join('\n') + '\n'
  fs.writeFileSync(
    path.join(childDir, 'session.jsonl.zstd'),
    Buffer.concat([
      zlib.zstdCompressSync(Buffer.from(childFrame1Lines, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(childFrame2Lines, 'utf8')),
    ]),
  )

  const handoffsDir = path.join(storeHome, 'antigravity-sessions', 'handoffs')
  fs.mkdirSync(handoffsDir, { recursive: true })
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-${convId}.json`),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      spans: [
        {
          fromTurn: 747,
          toTurn: 749,
          turns: '747..749',
          topics: ['companion'],
          summary: '【陪伴/互动】- `T747` 闲聊咖啡 - `T748` [图片: C:/work/.agent/antigravity-cli/brain/demo-748/sample_img_748.jpg]（sample_img_748.jpg：一只橘猫窝在机械键盘旁打盹） - `T749` 结束晚安',
        },
      ],
    }, null, 2),
    'utf8',
  )
  fs.writeFileSync(
    path.join(handoffsDir, `main-spans-session-${ancestorSid}.json`),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      spans: [
        {
          fromTurn: 1,
          toTurn: 1,
          turns: '1',
          topics: ['companion'],
          summary: 'T1 实拍1：窗边冰美式特写；T1 实拍2：桌角笔记本与耳机',
        },
      ],
    }, null, 2),
    'utf8',
  )

  const client = new CompactMcpTestClient(storeHome, { roots: [pathToFileURL(ws).href] })
  try {
    await client.handshake()
    const meta = {
      'antigravity.google/conversation_id': convId,
      'antigravity.google/root_conversation_id': convId,
    }

    // (a) T748 inline bullet + long path stripped to description-first on img 0, img 1 left clean without duplicate summary
    const t748 = await client.callTool('context_recall', { target: '@turn:748' }, meta)
    assert.equal(t748.isError, false, t748.text)
    assert.ok(t748.text.includes(`[图片摘要: 一只橘猫窝在机械键盘旁打盹 | 原图: ${shardPathA} (image/png)]`), t748.text)
    assert.ok(t748.text.includes(`[图片: ${shardPathB} (image/webp)]`), `2nd image with 1 summary must not duplicate summary: ${t748.text}`)
    assert.equal(t748.text.includes('sample_img_748'), false, t748.text)

    // (b) Route B ?session=<ancestorSid> succeeds with 0 DSH_E_ARCHIVE_SCOPE across real top-level type:"session" multi-frame Zstd
    const ancTurn = await client.callTool('context_recall', { target: `@turn:1?session=${ancestorSid}` }, meta)
    assert.equal(ancTurn.isError, false, `Real DSH type:"session" Route B penetration failed: ${ancTurn.text}`)
    assert.equal(ancTurn.text.includes('DSH_E_ARCHIVE_SCOPE'), false, ancTurn.text)
    assert.ok(ancTurn.text.includes('REAL_ZSTD_ANCESTOR_REACHED_OK'), ancTurn.text)
    assert.ok(ancTurn.text.includes(`[图片摘要: T1 实拍1：窗边冰美式特写 | 原图: ${shardPathA} (image/png)]`), ancTurn.text)
    assert.ok(ancTurn.text.includes(`[图片摘要: T1 实拍2：桌角笔记本与耳机 | 原图: ${shardPathB} (image/webp)]`), ancTurn.text)
  } finally {
    await client.close()
  }
})
