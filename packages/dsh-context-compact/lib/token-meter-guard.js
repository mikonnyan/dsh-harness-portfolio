/**
 * Live patch for a TokenMeter already constructed inside the running DSH
 * process. Node keeps the startup prototype, so editing dsh-token-meter on
 * disk does not unblock measure() until the next process start.
 *
 * An assistant/message with no open step/start (seq 64635) throws inside
 * _foldEvent BEFORE consumedEvents increments, and every later measure()
 * retries the same event. This wrapper swallows only that mismatch, still
 * folds append/replace surface tokens, and returns so the caller can advance.
 */

const ORIG_FOLD = Symbol.for('dsh.tokenMeter.origFoldEvent')

function estimateBlockTokens(block) {
  if (!block || typeof block !== 'object') return 4
  if (block.type === 'text' || block.type === 'reasoning') {
    return Math.ceil(String(block.text ?? '').length / 4) + 4
  }
  if (block.type === 'tool-call') {
    return Math.ceil(String(block.name ?? '').length / 4) + Math.ceil(String(block.arguments ?? '').length / 4) + 4
  }
  if (block.type === 'tool-result') {
    const inner = Array.isArray(block.content) ? block.content.reduce((sum, child) => sum + estimateBlockTokens(child), 0) : 0
    return inner + 4
  }
  try {
    return 4 + Math.ceil(JSON.stringify(block).length / 4)
  } catch {
    return 4
  }
}

function estimateSurfaceMessage(message) {
  if (!message || !Array.isArray(message.content) || message.content.length === 0) return 0
  return message.content.reduce((sum, block) => sum + estimateBlockTokens(block), 0) + 4
}

function messageOf(event) {
  if (!event || event.surfaceOp === undefined || event.type !== 'assistant/message') return null
  const message = event.data?.message
  if (!message || !Array.isArray(message.content) || message.content.length === 0) return null
  return message
}

/** Append/replace surface accounting for an orphan assistant/message. */
export function accountOrphanAssistantSurface(state, event) {
  if (!state || !event || event.type !== 'assistant/message' || event.surfaceOp === undefined) return
  const tokens = estimateSurfaceMessage(messageOf(event))
  const nodes = Array.isArray(state.surface) ? state.surface : []
  const op = event.surfaceOp
  if (op === 'append') {
    state.surface = [...nodes, { seq: event.seq, tokens }]
    state.surfaceTokens = (state.surfaceTokens || 0) + tokens
    return
  }
  if (!op || typeof op !== 'object') return
  const start = op.start ?? op.startSeq
  const end = op.end ?? op.endSeq
  if (!Number.isInteger(start) || !Number.isInteger(end)) return
  const startIdx = nodes.findIndex((node) => node.seq === start)
  const endIdx = nodes.findIndex((node) => node.seq === end)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
    throw new Error(`token surface: replace at seq ${event.seq} has invalid current range ${start}-${end}`)
  }
  const removed = nodes.slice(startIdx, endIdx + 1).reduce((total, node) => total + (node.tokens || 0), 0)
  const next = nodes.slice()
  next.splice(startIdx, endIdx - startIdx + 1, { seq: event.seq, tokens })
  state.surface = next
  state.surfaceTokens = (state.surfaceTokens || 0) + (tokens - removed)
}

function installFoldGuard(host) {
  if (!host || typeof host._foldEvent !== 'function' || host[ORIG_FOLD]) return
  const orig = host._foldEvent
  host[ORIG_FOLD] = orig
  host._foldEvent = function patchedFoldEvent(session, state, event) {
    try {
      return orig.call(this, session, state, event)
    } catch (err) {
      const msg = err && typeof err.message === 'string' ? err.message : ''
      if (!(msg.includes('has no matching step/start event') && event?.type === 'assistant/message')) throw err
      const anchor = state.anchor
      const prevStep = state.stepStart
      state.stepStart = { turn: event.data?.turn, step: event.data?.step, surfaceTokens: state.surfaceTokens }
      try {
        return orig.call(this, session, state, event)
      } catch {
        try { accountOrphanAssistantSurface(state, event) } catch { /* keep measure() moving */ }
      } finally {
        state.stepStart = prevStep
        state.anchor = anchor
      }
    }
  }
}

/**
 * Idempotent prototype/instance wrap. Repeated hot reloads keep the first
 * original _foldEvent on Symbol.for('dsh.tokenMeter.origFoldEvent').
 */
export function patchTokenMeterInstance(tokenMeter) {
  if (!tokenMeter || typeof tokenMeter._foldEvent !== 'function') return tokenMeter
  const proto = Object.getPrototypeOf(tokenMeter)
  if (proto && typeof proto._foldEvent === 'function') installFoldGuard(proto)
  if (Object.prototype.hasOwnProperty.call(tokenMeter, '_foldEvent')) installFoldGuard(tokenMeter)
  return tokenMeter
}

function listSessions(sessions) {
  if (!sessions) return []
  if (typeof sessions.list === 'function') return sessions.list() || []
  if (typeof sessions.values === 'function') return [...sessions.values()]
  if (typeof sessions[Symbol.iterator] === 'function' && typeof sessions !== 'string') return [...sessions]
  return []
}

/** Patch the live meter, then measure every open session so a stuck seq advances now. */
export function drainTokenMeterSessions(ctx) {
  const tokenMeter = ctx?.tokenMeter
  if (!tokenMeter || typeof tokenMeter.measure !== 'function') return
  patchTokenMeterInstance(tokenMeter)
  let sessions = []
  try { sessions = listSessions(ctx.sessions) } catch { sessions = [] }
  for (const session of sessions) {
    try { tokenMeter.measure(session) } catch (err) {
      try { ctx.logger?.('context-compact')?.warn?.(`token meter drain skipped: ${err instanceof Error ? err.message : String(err)}`) } catch {}
    }
  }
}

/** Drain immediately, then once more on the first pre-step or session event. */
export function armTokenMeterDrain(ctx) {
  try { drainTokenMeterSessions(ctx) } catch {}
  if (!ctx || typeof ctx.on !== 'function') return
  let pending = true
  const kick = (_payload, next) => {
    if (pending) {
      pending = false
      try { drainTokenMeterSessions(ctx) } catch {}
    }
    if (typeof next === 'function') return next()
  }
  try { ctx.on('agent/pre-step', kick) } catch {}
  try { ctx.on('session/event', kick) } catch {}
}
