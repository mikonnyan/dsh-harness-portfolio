#!/usr/bin/env node
/**
 * Official Antigravity `PreInvocation` hook for `context-compact` (Stage 38 v1.8).
 *
 * Hot-path invariants:
 * - Zero heavy top-level imports (strictly `node:fs` + `node:path` only).
 * - Line-aligned `scannedSize` watermark (never splits partial JSONL lines).
 * - First-256-byte `"CHECKPOINT"` head scan + single-line `JSON.parse` validation (`type === 'CHECKPOINT' && status === 'DONE'`),
 *   giving 0 `JSON.parse` calls on prose discussions mentioning `"CHECKPOINT"`.
 * - `pendingVerify` crash-rollback state machine with `prevConsumedHandoffId` restoration and 2-attempt cap.
 * - Windows pipe backpressure safety via `writeStdoutFully` (awaits `'drain'` when `stream.write` returns `false`).
 * - Strictly NO `metadata` field in `injectSteps[0].systemMessage` (empirical invariant F-2).
 */
import fs from 'node:fs'
import path from 'node:path'

const CHECKPOINT_TOKEN = Buffer.from('"CHECKPOINT"')
const PLANNER_TOKEN = Buffer.from('"PLANNER_RESPONSE"')
const SYSTEM_MSG_TOKEN = Buffer.from('"SYSTEM_MESSAGE"')
const INPUT_TOKENS_TOKEN = Buffer.from('"input_tokens":')
const CREATED_AT_TOKEN = Buffer.from('"created_at"')
const INPUT_TOK_RE = /"input_tokens"\s*:\s*(\d+)/
const CACHE_READ_TOK_RE = /"cache_read_tokens"\s*:\s*(\d+)/
const CACHE_WRITE_TOK_RE = /"cache_write_tokens"\s*:\s*(\d+)/
const CREATED_AT_RE = /"created_at"\s*:\s*"([^"]+)"/
const HANDOFF_MARKER = '[AGY_COMPACT_HANDOFF_V1'
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{4,128}$/
const LINE_HEAD_SCAN_BYTES = 256
const PLANNER_TOKEN_SCAN_BYTES = 1024
const MAX_INITIAL_TAIL_BYTES = 512 * 1024
const MAX_VERIFY_SCAN_BYTES = 512 * 1024
const WATERMARK_TTL_MS = 30 * 24 * 60 * 60 * 1000

export async function writeStdoutFully(text, stream = process.stdout) {
  const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text ?? ''), 'utf8')
  if (buf.length === 0) return
  const ok = stream.write(buf)
  if (!ok) {
    const { once } = await import('node:events')
    await once(stream, 'drain')
  }
}

async function emitEmpty() {
  await writeStdoutFully('{}')
}

export function readWatermark(wmPath) {
  try {
    if (!fs.existsSync(wmPath)) return null
    return JSON.parse(fs.readFileSync(wmPath, 'utf8'))
  } catch {
    return null
  }
}

export function writeWatermarkAtomic(wmPath, data) {
  try {
    fs.mkdirSync(path.dirname(wmPath), { recursive: true })
    const tmp = `${wmPath}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
    fs.renameSync(tmp, wmPath)
  } catch { /* best-effort */ }
}

export function gcOldWatermarksBestEffort(wmDir, keepFileName = '', now = Date.now()) {
  try {
    if (!wmDir || !fs.existsSync(wmDir)) return 0
    const cutoff = now - WATERMARK_TTL_MS
    let removed = 0
    for (const ent of fs.readdirSync(wmDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.json') || ent.name === keepFileName) continue
      const full = path.join(wmDir, ent.name)
      try {
        const st = fs.statSync(full)
        if (st.mtimeMs < cutoff) {
          fs.rmSync(full, { force: true })
          removed++
        }
      } catch { /* ignore */ }
    }
    return removed
  } catch {
    return 0
  }
}

export function verifyInjectionLandedInTranscript(trPath, verifyFromOffset, fileSize) {
  const start = Math.max(0, Math.min(verifyFromOffset, fileSize))
  const readLen = Math.min(fileSize - start, MAX_VERIFY_SCAN_BYTES)
  if (readLen <= 0) return false
  let buf
  const fd = fs.openSync(trPath, 'r')
  try {
    const raw = Buffer.allocUnsafe(readLen)
    const n = fs.readSync(fd, raw, 0, readLen, start)
    buf = raw.subarray(0, n)
  } finally {
    try { fs.closeSync(fd) } catch {}
  }
  const lastNl = buf.lastIndexOf(0x0a)
  if (lastNl < 0) return false
  let pos = 0
  while (pos <= lastNl) {
    const nl = buf.indexOf(0x0a, pos)
    const lineEnd = nl !== -1 && nl <= lastNl ? nl : lastNl
    const headEnd = pos + Math.min(lineEnd - pos, LINE_HEAD_SCAN_BYTES)
    const head = buf.subarray(pos, headEnd)
    if (head.indexOf(PLANNER_TOKEN) !== -1 || head.indexOf(SYSTEM_MSG_TOKEN) !== -1) {
      try {
        const step = JSON.parse(buf.subarray(pos, lineEnd).toString('utf8'))
        if (step?.type === 'PLANNER_RESPONSE') return true
        if (step?.type === 'SYSTEM_MESSAGE' && String(step.content || step.systemMessage?.systemMessage || '').includes(HANDOFF_MARKER)) {
          return true
        }
      } catch {}
    }
    pos = lineEnd + 1
  }
  return false
}

/**
 * Pure line-aligned delta scanner (exported for T-2a microbenchmarking and direct verification).
 */
export function scanTranscriptDeltaForCheckpoint(trPath, scannedSize, fileSize) {
  const stats = { jsonParseCalls: 0, bytesRead: 0 }
  if (fileSize <= scannedSize) {
    return { nextScannedSize: scannedSize, foundCheckpoint: null, alreadyHandled: false, latestContextTokens: 0, latestPlannerTimeMs: 0, stats }
  }

  const startOffset = scannedSize > 0
    ? scannedSize
    : Math.max(0, fileSize - MAX_INITIAL_TAIL_BYTES)
  const readLen = fileSize - startOffset
  if (readLen <= 0) {
    return { nextScannedSize: scannedSize, foundCheckpoint: null, alreadyHandled: false, latestContextTokens: 0, latestPlannerTimeMs: 0, stats }
  }

  let buf
  const fd = fs.openSync(trPath, 'r')
  try {
    const raw = Buffer.allocUnsafe(readLen)
    const n = fs.readSync(fd, raw, 0, readLen, startOffset)
    buf = raw.subarray(0, n)
    stats.bytesRead = n
  } finally {
    try { fs.closeSync(fd) } catch {}
  }

  let firstLineStart = 0
  if (startOffset > 0 && scannedSize === 0) {
    const firstNl = buf.indexOf(0x0a)
    if (firstNl === -1) {
      return { nextScannedSize: scannedSize, foundCheckpoint: null, alreadyHandled: false, latestContextTokens: 0, latestPlannerTimeMs: 0, stats }
    }
    firstLineStart = firstNl + 1
  }

  const lastNl = buf.lastIndexOf(0x0a)
  if (lastNl < firstLineStart) {
    return { nextScannedSize: scannedSize, foundCheckpoint: null, alreadyHandled: false, latestContextTokens: 0, latestPlannerTimeMs: 0, stats }
  }

  const nextScannedSize = startOffset + lastNl + 1
  let foundCheckpoint = null
  let alreadyHandled = false
  let latestContextTokens = 0
  let latestPlannerTimeMs = 0
  let pos = firstLineStart

  while (pos <= lastNl) {
    const nl = buf.indexOf(0x0a, pos)
    const lineEnd = nl !== -1 && nl <= lastNl ? nl : lastNl
    const lineLen = lineEnd - pos
    if (lineLen > 2) {
      const headEnd = pos + Math.min(lineLen, LINE_HEAD_SCAN_BYTES)
      const headSlice = buf.subarray(pos, headEnd)

      if (headSlice.indexOf(PLANNER_TOKEN) !== -1) {
        const tokEnd = pos + Math.min(lineLen, PLANNER_TOKEN_SCAN_BYTES)
        const tokSlice = buf.subarray(pos, tokEnd)
        const hasInputTok = tokSlice.indexOf(INPUT_TOKENS_TOKEN) !== -1
        const hasCreatedAt = tokSlice.indexOf(CREATED_AT_TOKEN) !== -1
        if (hasInputTok || hasCreatedAt) {
          const tokStr = tokSlice.toString('utf8')
          if (hasInputTok) {
            const inM = INPUT_TOK_RE.exec(tokStr)
            const crM = CACHE_READ_TOK_RE.exec(tokStr)
            const cwM = CACHE_WRITE_TOK_RE.exec(tokStr)
            const tok = (Number(inM?.[1]) || 0) + (Number(crM?.[1]) || 0) + (Number(cwM?.[1]) || 0)
            if (tok > 0) latestContextTokens = tok
          }
          if (hasCreatedAt) {
            const tsM = CREATED_AT_RE.exec(tokStr)
            if (tsM?.[1]) {
              const parsedMs = Date.parse(tsM[1])
              if (Number.isFinite(parsedMs) && parsedMs > 0) {
                latestPlannerTimeMs = Math.trunc(parsedMs)
              }
            }
          }
        }
      }

      if (headSlice.indexOf(CHECKPOINT_TOKEN) !== -1) {
        try {
          stats.jsonParseCalls += 1
          const step = JSON.parse(buf.subarray(pos, lineEnd).toString('utf8'))
          if (step && step.type === 'CHECKPOINT' && step.status === 'DONE') {
            const idx = typeof step.step_index === 'number' ? step.step_index : (step.stepIndex ?? 0)
            foundCheckpoint = {
              idx,
              lineStartOffset: startOffset + pos,
            }
            alreadyHandled = false
            latestContextTokens = 0
          } else if (foundCheckpoint && step) {
            if (step.type === 'SYSTEM_MESSAGE' && String(step.content || step.systemMessage?.systemMessage || '').includes(HANDOFF_MARKER)) {
              alreadyHandled = true
            }
          }
        } catch {}
      } else if (foundCheckpoint && !alreadyHandled) {
        if (headSlice.indexOf(SYSTEM_MSG_TOKEN) !== -1) {
          try {
            stats.jsonParseCalls += 1
            const step = JSON.parse(buf.subarray(pos, lineEnd).toString('utf8'))
            if (
              step
              && step.type === 'SYSTEM_MESSAGE'
              && String(step.content || step.systemMessage?.systemMessage || '').includes(HANDOFF_MARKER)
            ) {
              alreadyHandled = true
            }
          } catch {}
        }
      }
    }
    pos = lineEnd + 1
  }

  return { nextScannedSize, foundCheckpoint, alreadyHandled, latestContextTokens, latestPlannerTimeMs, stats }
}

async function main() {
  if (process.argv.includes('--post')) {
    await emitEmpty()
    return
  }
  let payload
  try {
    payload = JSON.parse(fs.readFileSync(0, 'utf8'))
  } catch {
    await emitEmpty(); return
  }
  const convId = typeof payload?.conversationId === 'string' ? payload.conversationId.trim() : ''
  const trPath = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath.trim() : ''
  const lastInput = typeof payload?.lastUserInput === 'string' ? payload.lastUserInput : null

  if (!convId || !SAFE_CONV_ID_RE.test(convId) || !trPath || lastInput === '' || (lastInput && lastInput.trim() === '/compact')) {
    await emitEmpty(); return
  }

  let st
  try {
    st = fs.statSync(trPath)
  } catch {
    await emitEmpty(); return
  }

  const selfDir = import.meta.dirname
    || path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const pluginData = process.env.PLUGIN_DATA || path.join(selfDir, '..', '.data')
  const wmDir = path.join(pluginData, 'watermarks')
  const wmPath = path.join(wmDir, `${convId}.json`)
  let wm = readWatermark(wmPath) || {
    scannedSize: 0,
    lastInjectedCheckpointIdx: -1,
    lastConsumedHandoffId: null,
    pendingVerify: null,
  }

  if (st.size < wm.scannedSize) {
    wm.scannedSize = 0
    wm.pendingVerify = null
  }

  // R2-4: reachable crash-rollback with prevConsumedHandoffId restoration & 2-attempt cap
  let rolledBackAttempts = 0
  if (wm.pendingVerify && typeof wm.pendingVerify.verifyFromOffset === 'number') {
    const landed = verifyInjectionLandedInTranscript(trPath, wm.pendingVerify.verifyFromOffset, st.size)
    if (landed || (wm.pendingVerify.attempts ?? 1) >= 2) {
      wm.pendingVerify = null
      writeWatermarkAtomic(wmPath, wm)
    } else {
      rolledBackAttempts = wm.pendingVerify.attempts ?? 1
      wm.lastInjectedCheckpointIdx = wm.pendingVerify.checkpointIdx - 1
      wm.lastConsumedHandoffId = wm.pendingVerify.prevConsumedHandoffId ?? null
      wm.scannedSize = Math.max(0, wm.pendingVerify.checkpointLineStartOffset ?? 0)
      wm.pendingVerify = null
    }
  }

  if (st.size === wm.scannedSize) {
    await emitEmpty(); return
  }

  const scan = scanTranscriptDeltaForCheckpoint(trPath, wm.scannedSize, st.size)
  const { nextScannedSize, foundCheckpoint, alreadyHandled } = scan

  if (!foundCheckpoint || foundCheckpoint.idx <= wm.lastInjectedCheckpointIdx) {
    if (nextScannedSize !== wm.scannedSize) {
      wm.scannedSize = nextScannedSize
      writeWatermarkAtomic(wmPath, wm)
    }
    await emitEmpty(); return
  }

  if (alreadyHandled) {
    wm.scannedSize = nextScannedSize
    wm.lastInjectedCheckpointIdx = foundCheckpoint.idx
    wm.pendingVerify = null
    writeWatermarkAtomic(wmPath, wm)
    await emitEmpty(); return
  }

  const prevConsumedHandoffId = wm.lastConsumedHandoffId
  const { buildPreInvocationInjection, AGY_SINGLE_STEP_TARGET_UTF8_BYTES } = await import('./handoff-builder.mjs')
  const built = await buildPreInvocationInjection({
    conversationId: convId,
    transcriptPath: trPath,
    artifactDirectoryPath: payload.artifactDirectoryPath,
    workspacePaths: payload.workspacePaths,
    cwd: payload.cwd,
    checkpointIdx: foundCheckpoint.idx,
    checkpointLineStartOffset: foundCheckpoint.lineStartOffset,
    lastConsumedHandoffId: prevConsumedHandoffId,
  })

  wm.scannedSize = nextScannedSize
  wm.lastInjectedCheckpointIdx = foundCheckpoint.idx

  const rawSteps = Array.isArray(built?.systemMessages) ? built.systemMessages : []
  const stepsValid = rawSteps.length > 0
    && rawSteps.every((msg) => typeof msg === 'string' && msg.length > 0 && Buffer.byteLength(msg, 'utf8') <= AGY_SINGLE_STEP_TARGET_UTF8_BYTES)
  if (!stepsValid) {
    wm.pendingVerify = null
    writeWatermarkAtomic(wmPath, wm)
    await emitEmpty(); return
  }
  const steps = rawSteps

  if (built.handoffId) wm.lastConsumedHandoffId = built.handoffId
  wm.pendingVerify = {
    checkpointIdx: foundCheckpoint.idx,
    checkpointLineStartOffset: foundCheckpoint.lineStartOffset,
    verifyFromOffset: nextScannedSize,
    prevConsumedHandoffId,
    attempts: rolledBackAttempts + 1,
  }
  writeWatermarkAtomic(wmPath, wm)
  gcOldWatermarksBestEffort(wmDir, `${convId}.json`)

  // Empirical F-2 iron rule: strictly NO `metadata` field inside `systemMessage`!
  await writeStdoutFully(JSON.stringify({
    injectSteps: steps.map((msg) => ({
      systemMessage: {
        systemMessage: msg,
      },
    })),
  }))
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    const selfFile = import.meta.filename
      || new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
    return path.resolve(entry) === path.resolve(selfFile)
  } catch {
    return false
  }
})()

if (isDirectRun) {
  main().catch(() => {
    try { process.stdout.write('{}') } catch {}
  })
}
