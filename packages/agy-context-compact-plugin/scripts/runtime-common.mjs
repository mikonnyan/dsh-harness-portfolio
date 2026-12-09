/**
 * Self-contained fallback runtime bridge for `@dsh-external/agy-context-compact-plugin`.
 * Used automatically when an external `local-kb` plugin is not installed, providing
 * fail-closed domain isolation, session ID variant expansion, JSON-backed L2 snapshot
 * rendering, and file stat helpers with zero external dependencies.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{4,128}$/
export const RP_CWD_RE = /(?:^|[\\/])(?:isolated-domain|private-sync)(?:[\\/]|$)/i

export function resolveStoreHome() {
  const override = (process.env.LOCAL_KB_HOME || process.env.DSH_HOME || '').trim()
  if (override) return path.resolve(override)
  return path.join(os.homedir(), '.dsh')
}

export function resolveEngineRoot() {
  return ''
}

export function writeFileAtomicSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, filePath)
}

export function sanitizePromptBraces(text) {
  let out = String(text ?? '')
  while (/\{\{|\}\}/.test(out)) {
    out = out.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }')
  }
  return out
}

export function statRevSync(filePath) {
  if (!filePath || typeof filePath !== 'string') return ''
  try {
    const st = fs.statSync(filePath)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch {
    return ''
  }
}

export function deriveWorkspaceProjectKeySync(_core, cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return 'unknown'
  const norm = path.resolve(cwd.trim()).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase()
  const base = path.basename(norm).replace(/[^a-z0-9_-]/g, '-') || 'workspace'
  const digest = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 8)
  return `${base}-${digest}`
}

export function getAgySnapshotPath(_core, paths, convId) {
  const safe = String(convId || 'unknown').replace(/[^A-Za-z0-9_-]/g, '_')
  return path.join(paths.snapshotsDir, `${safe}.txt`)
}

export function lookupMappedDshSessionIdSync(storeHome, rawConvId) {
  if (!storeHome || typeof rawConvId !== 'string') return null
  let bareId = rawConvId.trim()
  if (bareId.startsWith('agy:') || bareId.startsWith('agy-')) bareId = bareId.slice(4)
  if (!SAFE_CONV_ID_RE.test(bareId)) return null
  const filePath = path.join(storeHome, 'antigravity-sessions', 'handoffs', `conv-${bareId}.json`)
  try {
    if (!fs.existsSync(filePath)) return null
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const dshSid = typeof parsed?.dshSessionId === 'string' ? parsed.dshSessionId.trim() : ''
    return dshSid || null
  } catch {
    return null
  }
}

export function collectSessionIdVariants(conversationId, rootConversationId = null, storeHome = null, extraIds = []) {
  const out = new Set()
  const addAgyId = (raw) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed) return
    out.add(trimmed)
    if (trimmed.startsWith('agy:') || trimmed.startsWith('agy-')) {
      const bare = trimmed.slice(4)
      if (bare) {
        out.add(bare)
        out.add(`agy:${bare}`)
        out.add(`agy-${bare}`)
      }
    } else {
      out.add(`agy:${trimmed}`)
      out.add(`agy-${trimmed}`)
    }
  }
  const addDshId = (raw) => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (!trimmed) return
    out.add(trimmed)
    if (trimmed.startsWith('session-')) {
      const bare = trimmed.slice('session-'.length)
      if (bare) out.add(bare)
    } else {
      out.add(`session-${trimmed}`)
    }
  }
  addAgyId(conversationId)
  addAgyId(rootConversationId)
  for (const extra of Array.isArray(extraIds) ? extraIds : []) addDshId(extra)
  if (storeHome) {
    for (const cid of [conversationId, rootConversationId]) {
      const mapped = lookupMappedDshSessionIdSync(storeHome, cid)
      if (mapped) addDshId(mapped)
    }
  }
  return out
}

export function classifyDiskDomain(sessionId, header = {}, rpState = null, ledgerState = null, parentMap = null) {
  if (!rpState || rpState.unreadable === true) return 'rp'
  if (rpState.globalDefault === true) return 'rp'
  if (Array.isArray(ledgerState?.globalDefaultPauseWindows) && ledgerState.globalDefaultPauseWindows.some((w) => w && w.to == null)) {
    return 'rp'
  }
  const sid = String(sessionId || header?.id || '').trim()
  if (sid && (rpState.enabled?.has(sid) || rpState.disabled?.has(sid) || ledgerState?.rpSessions?.has(sid))) return 'rp'
  if (header?.rp === true || header?.kind === 'rp') return 'rp'
  if (header?.cwd && RP_CWD_RE.test(String(header.cwd))) return 'rp'
  let curParent = header?.parentSession || header?.parentSessionId || header?.parentId || ''
  const seen = new Set([sid])
  for (let hop = 0; hop < 4 && curParent && !seen.has(curParent); hop += 1) {
    seen.add(curParent)
    const pInfo = parentMap?.get?.(curParent)
    if (!pInfo) break
    if (pInfo.domain === 'rp') return 'rp'
    const ph = pInfo.header || {}
    if (ph.rp === true || ph.kind === 'rp' || (ph.cwd && RP_CWD_RE.test(String(ph.cwd)))) return 'rp'
    curParent = ph.parentSession || ph.parentSessionId || ph.parentId || ''
  }
  return 'general'
}

function readIsolatedStateSync(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { enabled: new Set(), disabled: new Set(), globalDefault: false, unreadable: false }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { enabled: new Set(), disabled: new Set(), globalDefault: false, unreadable: true }
    }
    const enabled = new Set()
    const disabled = new Set()
    if (Array.isArray(parsed.enabled)) {
      for (const id of parsed.enabled) if (typeof id === 'string' && id.trim()) enabled.add(id.trim())
    } else if (parsed.enabled && typeof parsed.enabled === 'object') {
      for (const [k, v] of Object.entries(parsed.enabled)) {
        if (v === true) enabled.add(k)
        else if (v === false) disabled.add(k)
      }
    }
    if (Array.isArray(parsed.disabled)) {
      for (const id of parsed.disabled) if (typeof id === 'string' && id.trim()) disabled.add(id.trim())
    } else if (parsed.disabled && typeof parsed.disabled === 'object') {
      for (const [k, v] of Object.entries(parsed.disabled)) {
        if (v === true) disabled.add(k)
      }
    }
    return { enabled, disabled, globalDefault: parsed.globalDefault === true, unreadable: false }
  } catch {
    return { enabled: new Set(), disabled: new Set(), globalDefault: false, unreadable: true }
  }
}

function readLedgerStateSync(filePath) {
  const rpSessions = new Set()
  const globalDefaultPauseWindows = []
  if (!filePath || !fs.existsSync(filePath)) return { rpSessions, globalDefaultPauseWindows }
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const ev = JSON.parse(trimmed)
        if (ev?.domain === 'rp' && typeof ev.sessionId === 'string' && ev.sessionId.trim()) {
          rpSessions.add(ev.sessionId.trim())
        }
        if (ev?.type === 'pause_window' && ev.window) {
          globalDefaultPauseWindows.push(ev.window)
        }
      } catch { /* skip malformed line */ }
    }
  } catch { /* optional file */ }
  return { rpSessions, globalDefaultPauseWindows }
}

function buildPaths(dshHome) {
  const root = path.resolve(dshHome || resolveStoreHome())
  const memoryDir = path.join(root, 'memory')
  return {
    storeHome: root,
    memoryDir,
    indexDir: path.join(memoryDir, 'index'),
    notesGlobalDir: path.join(memoryDir, 'notes', 'global'),
    notesProjectsDir: path.join(memoryDir, 'notes', 'projects'),
    snapshotsDir: path.join(memoryDir, 'index-snapshots'),
    currentPointerPath: path.join(memoryDir, 'index', 'current.json'),
    indexRenderPath: path.join(memoryDir, 'index-render.json'),
    rpStatePath: path.join(root, 'isolated-sessions.json'),
    ledgerPath: path.join(root, 'session-ledger.jsonl'),
    notesLockPath: path.join(root, 'notes.lock'),
    forgetLogPath: path.join(memoryDir, 'forget.jsonl'),
  }
}

export async function loadCore() {
  return {
    RP_CWD_RE,
    UNKNOWN_PROJECT_KEY: 'unknown',
    classifyDiskDomain,
    writeFileAtomicSync,
    resolvePaths({ dshHome }) { return buildPaths(dshHome) },
    deriveProjectKeySync(cwd) { return deriveWorkspaceProjectKeySync(null, cwd) },
    createEpochDb(_dbPath) {
      const notes = []
      return {
        _notes: notes,
        prepare() { return { run() {} } },
        close() {},
      }
    },
    async saveNote(db, _paths, note) {
      const id = `n_20261209_${crypto.randomBytes(3).toString('hex')}`
      if (Array.isArray(db?._notes)) db._notes.push({ id, ...note })
      return { id }
    },
    rebuildIndexRender(db, paths) {
      const notes = Array.isArray(db?._notes) ? db._notes : []
      const scopes = {}
      for (const n of notes) {
        const scopeKey = n.scope === 'global' ? 'global' : (n.projectKey || 'global')
        if (!scopes[scopeKey]) scopes[scopeKey] = { renderedLines: [], noteHashes: {} }
        scopes[scopeKey].renderedLines.push(`- [${n.kind || 'fact'}] ${n.title} (note:${n.id})`)
        scopes[scopeKey].noteHashes[n.id] = `hash_${n.id}`
      }
      const outScopes = {}
      for (const [k, v] of Object.entries(scopes)) {
        outScopes[k] = { rendered: v.renderedLines.join('\n'), noteHashes: v.noteHashes }
      }
      writeFileAtomicSync(paths.indexRenderPath, JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        scopes: outScopes,
        tentativeNotes: [],
      }, null, 2))
    },
  }
}

export function resolveStorePaths(core, storeHome = resolveStoreHome()) {
  if (typeof core?.resolvePaths === 'function') return core.resolvePaths({ dshHome: storeHome })
  return buildPaths(storeHome)
}

export function createGateCaches(_core, paths) {
  let rpRev = ''
  let rpSnap = null
  let ledgerRev = ''
  let ledgerSnap = null
  return {
    rpWatcher: {
      refresh() {
        const rev = statRevSync(paths?.rpStatePath)
        if (rpSnap && rev === rpRev) return rpSnap
        rpRev = rev
        rpSnap = readIsolatedStateSync(paths?.rpStatePath)
        return rpSnap
      },
    },
    ledger: {
      sync() {
        const rev = statRevSync(paths?.ledgerPath)
        if (ledgerSnap && rev === ledgerRev) return ledgerSnap
        ledgerRev = rev
        ledgerSnap = readLedgerStateSync(paths?.ledgerPath)
        return ledgerSnap
      },
    },
    forgetWatcher: {
      refresh() { return { forgotten: new Set() } },
    },
  }
}

export function buildAndRefreshGeneralL2SnapshotSync(core, paths, opts = {}) {
  const { conversationId = '', rootConversationId = '', workspaceRoots = [], storeHome = paths?.storeHome || resolveStoreHome(), deferCommit = false } = opts
  const rpState = readIsolatedStateSync(paths?.rpStatePath)
  const ledgerState = readLedgerStateSync(paths?.ledgerPath)
  if (rpState.unreadable || rpState.globalDefault) return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  if (Array.isArray(ledgerState.globalDefaultPauseWindows) && ledgerState.globalDefaultPauseWindows.some((w) => w && w.to == null)) {
    return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  }
  for (const ws of workspaceRoots) {
    if (ws && RP_CWD_RE.test(String(ws))) return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  }
  const variants = collectSessionIdVariants(conversationId, rootConversationId, storeHome)
  for (const sid of variants) {
    if (rpState.enabled.has(sid) || rpState.disabled.has(sid) || ledgerState.rpSessions.has(sid)) {
      return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
    }
  }
  if (!paths?.indexRenderPath || !fs.existsSync(paths.indexRenderPath)) {
    return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  }
  let data
  try {
    data = JSON.parse(fs.readFileSync(paths.indexRenderPath, 'utf8'))
  } catch {
    return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  }
  const lines = []
  const seen = new Set()
  const addScope = (sc) => {
    const raw = String(sc?.rendered || '')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        lines.push(sanitizePromptBraces(trimmed))
      }
    }
  }
  addScope(data?.scopes?.global)
  for (const ws of workspaceRoots) {
    const pk = deriveWorkspaceProjectKeySync(core, ws)
    if (data?.scopes?.[pk]) addScope(data.scopes[pk])
  }
  if (lines.length === 0) return { allowed: false, rendered: '', hasExistingSnapshot: false, commitSnapshot: null }
  const rendered = lines.join('\n')
  const snapPath = getAgySnapshotPath(core, paths, conversationId || rootConversationId || 'session')
  const hasExistingSnapshot = fs.existsSync(snapPath)
  const commitSnapshot = () => {
    try { writeFileAtomicSync(snapPath, rendered + '\n') } catch { /* best-effort */ }
  }
  if (!deferCommit) commitSnapshot()
  return { allowed: true, rendered, hasExistingSnapshot, commitSnapshot }
}
