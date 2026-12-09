#!/usr/bin/env node
/**
 * Detached background sidecar LLM enrichment worker for `context-compact` v3.1.
 *
 * Spawned by `handoff-builder.mjs` with `{ detached: true, stdio: 'ignore' }.unref()`.
 * Runs with a hard 25s self-termination timeout and exits silently with code 0 on any error.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HARD_TIMEOUT_MS = 25_000
setTimeout(() => process.exit(0), HARD_TIMEOUT_MS).unref()

function parseCheckpointSeq(spanId, explicit) {
  if (Number.isSafeInteger(explicit) && explicit >= 0) return explicit
  const m = /S\d+-(\d+)/i.exec(String(spanId || ''))
  if (m) {
    const n = Number(m[1])
    if (Number.isSafeInteger(n) && n >= 0) return n
  }
  return 0
}

async function main() {
  let payload
  try {
    payload = JSON.parse(process.argv[2] || '{}')
  } catch {
    return
  }
  if (!payload || typeof payload !== 'object') return

  const sessionDir = typeof payload.sessionDir === 'string' ? payload.sessionDir.trim() : ''
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
  const spanId = typeof payload.spanId === 'string' ? payload.spanId.trim() : ''
  const spanText = typeof payload.spanText === 'string' ? payload.spanText.trim() : ''
  const compactPkgRoot = typeof payload.compactPkgRoot === 'string' && payload.compactPkgRoot.trim()
    ? payload.compactPkgRoot.trim()
    : ((process.env.DSH_CONTEXT_COMPACT_ROOT || '').trim()
      ? path.resolve(process.env.DSH_CONTEXT_COMPACT_ROOT)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dsh-context-compact'))
  const configPath = typeof payload.configPath === 'string' && payload.configPath.trim()
    ? payload.configPath.trim()
    : path.join(os.homedir(), '.dsh', 'context-compact', 'config.json')

  if (!configPath || !fs.existsSync(configPath)) return

  let rawConfig
  try {
    rawConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    return
  }
  if (rawConfig?.sidecarLlmEnrichment?.enabled !== true) return

  const hasCandidates = Array.isArray(payload.candidates) && payload.candidates.length > 0
  if (!sessionId || (!spanText && !hasCandidates)) return

  const moduleCandidates = [
    path.join(compactPkgRoot, 'lib', 'sidecar-llm.js'),
    path.join(compactPkgRoot, 'lib', 'sidecar-enrichment.js'),
  ]
  const modPath = moduleCandidates.find((p) => fs.existsSync(p))
  if (!modPath) return

  const mod = await import(pathToFileURL(modPath).href)
  const SidecarLlmManager = mod?.SidecarLlmManager
  if (typeof SidecarLlmManager !== 'function') return

  const targetDir = (typeof rawConfig.sidecarLlmEnrichment?.compactConfigDir === 'string' && rawConfig.sidecarLlmEnrichment.compactConfigDir.trim())
    || path.dirname(configPath)
    || sessionDir

  const mergedConfig = {
    ...rawConfig,
    compactConfigDir: targetDir,
    sidecarLlmEnrichment: {
      ...rawConfig.sidecarLlmEnrichment,
      compactConfigDir: targetDir,
    },
  }

  const candidates = hasCandidates
    ? payload.candidates
        .filter((c) => c && typeof c.summary === 'string' && c.summary.trim())
        .map((c, i) => {
          const span = String(c.span || c.spanId || spanId || '').trim()
          return {
            checkpointSeq: parseCheckpointSeq(span, c.checkpointSeq ?? i),
            span: span || `@span:S1-${i + 1}`,
            hull: String(c.hull || span || `@span:S1-${i + 1}`).trim(),
            summary: c.summary.trim(),
            events: Array.isArray(c.events) ? c.events : [],
          }
        })
    : [
        {
          checkpointSeq: parseCheckpointSeq(spanId, payload.checkpointSeq),
          span: spanId || '@span:S1-1',
          hull: spanId || '@span:S1-1',
          summary: spanText,
          events: Array.isArray(payload.events) ? payload.events : [],
        },
      ]

  if (candidates.length === 0) return

  const manager = new SidecarLlmManager(mergedConfig)
  if (typeof manager.enqueue === 'function' && typeof manager.drain === 'function') {
    manager.enqueue(sessionId, candidates)
    await manager.drain()
  } else if (typeof manager.enrich === 'function') {
    await manager.enrich({
      sessionDir: targetDir,
      sessionId,
      spanId,
      spanText,
      candidates,
    })
  }
}

main()
  .catch(() => {})
  .finally(() => {
    process.exit(0)
  })
