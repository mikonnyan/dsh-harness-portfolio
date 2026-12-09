/** Salience tags for @auto (v5 §7 / v3.7). Corrections and open items are kept verbatim. */

const CORRECTION = /不要|(?<![特区级识个判类差派告辞])别|(?<!是)不是|改成|改用|改为|错了|修正|不对|wrong|don't|instead|\bnot\b/i
const STRONG_CORRECTION_RULE = /不要|(?<![特区级识个判类差派告辞])别|(?<!是)不是|禁止|必须|改成|改用|改为|错了|(?<!(?:可以|能|能够|需要|要|怎么|如何))修正|不对|wrong|don't|instead|\bnot\b/i
const OPEN_ITEM = /下一步|接下来|TODO|待办|之后再|要不要|是否|待确认/i
const EXPLICIT_DEFERRED_TODO_RE = /(?:^|[\s，。；：])(?:TODO|待办|之后再|下一步\s*[:：]|接下来\s*[:：])/i
const META_OPEN_ITEMS_DISCUSS_RE = /###\s*待办与未决事项|\bopenItems\b|\bsalience\.openItems\b/i
const ASSISTANT_PROPOSAL_OPEN_RE = /(?:[?？]\s*$|要不要|是否|需要我|还是你先)/i
const DEFERRED_TODO_OPEN_RE = /(?:TODO|待办|之后再)/i
const DONE_STATUS = new Set(['completed', 'complete', 'done', 'cancelled', 'canceled'])

export const NON_HUMAN_USER_SOURCE_KINDS = new Set([
  'runtime-context', 'plugin', 'agent-instructions', 'skill-catalog',
  'tool-manager-catalog', 'time-context', 'compact-checkpoint',
  'compaction', 'context-compact-elide', 'synthetic-receipt',
])

const INJECTED_TAG_BLOCK_RE = /^[ \t]*<(system-reminder|ADDITIONAL_METADATA|SYSTEM_MESSAGE|RULE\[[^\]]+\])>[\s\S]*?<\/\1>[ \t]*\r?\n?/gm
const DELEGATED_META_BLOCK_RE = /^[ \t]*Delegated task metadata:[\s\S]*?Do not write outside writeScope\.[ \t]*\r?\n?/gm
const INJECTED_SINGLE_LINE_RE = /^[ \t]*(?:Current runtime context\.[^\n]*|The following workspace instructions may be relevant[^\n]*|Approval prompts are disabled in this session[^\n]*|Current DSH file policy:[^\n]*|改文件\/验证→relay_dispatch[^\n]*|Instructions from:[^\n]*|主会话不要调用 subagent[^\n]*)\r?$/gm
const COMPACT_HINT_TAIL_RE = /[ \t]*\[context-compact-hint(?:\s+[^\]]*)?\][ \t]*/g
const WATCH_VITALS_TAIL_RE = /[ \t]*\[⌚\s*[^\]]*\][ \t]*/g
const INLINE_APPROVAL_POLICY_CHANGED_RE = /[ \t]*The approval policy changed from ["'][^"'\r\n]+["'] to ["'][^"'\r\n]+["'](?:\s*\([^)\r\n]+\))?\.[ \t]*/g
const INLINE_ATTACHMENT_JSON_RE = /\{\s*"type"\s*:\s*"image"\s*,\s*"attachment"\s*:\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*\}|\{\s*"attachment"\s*:\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*,\s*"type"\s*:\s*"image"\s*\}/g

function replaceInlineInjectedSpan(match, offset, str) {
  const atStart = offset === 0 || str[offset - 1] === '\n' || str[offset - 1] === '\r'
  const afterIdx = offset + match.length
  const atEnd = afterIdx >= str.length || str[afterIdx] === '\n' || str[afterIdx] === '\r'
  return (atStart || atEnd) ? '' : ' '
}

export function stripInlineAttachmentJson(text) {
  return String(text ?? '').replace(INLINE_ATTACHMENT_JSON_RE, '[图片附件]')
}

const MARKDOWN_HEADING_COLON_RE = /^(?:#{1,6}\s+.*[:：]|(?:\*\*|__).+[:：](?:\*\*|__)|.+：)\s*$/
const TECHNICAL_ENTITY_RE = /(?:[A-Za-z0-9_.-]+[\\/])+[A-Za-z0-9_.-]+|\b[A-Za-z0-9_-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|css|scss|vue|py|rs|go|sh|ps1|toml|sql|txt|log)\b|`[^`]+`|--[a-z0-9-]+|\b(?:npm|pnpm|yarn|node|git|ssh|curl|pytest|cargo|bash|pwsh|docker|adb)\b|\b[a-z]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\bv?\d+\.\d+\b|\b\d+\s*(?:k|mb|gb|tb|ms|s|m|h|%|px|tok|tokens|chars|bytes)\b|\b(?:P[0-3]|L[0-2]|T\d+)\b|#\d+|\b\d{3,}\b/i
const CHITCHAT_QUESTION_RE = /想歇会儿|歇会儿|继续推进哪一块|推进哪一块|还有什么|怎么样|要不要歇|休息一下|聊点别的|还有别的吗|需要我做什么|随时告诉我|需要继续排查吗|还是你先重启/
const UNCONDITIONAL_SOCIAL_SIGNOFF_RE = /接下来想推进哪块|随时告诉我|接下来想歇会儿还是继续推进|可以安心休息|我讲明白了吗|是不是正好契合|是不是既省心又兼顾/

const WRITE_TOOL_NAMES = new Set([
  'write', 'edit', 'write_file', 'edit_file',
  'replace_file_content', 'multi_replace_file_content',
])
const TEST_CMD_TOOL_NAMES = new Set([
  'bash', 'shell', 'exec', 'run_command', 'terminal', 'command', 'powershell', 'pwsh',
])
const TEST_CMD_RE = /(?:^|\s)--test\b|\b(?:pytest|vitest|jest|mocha|cargo\s+test|go\s+test|npm\s+test|pnpm\s+test|yarn\s+test)\b|node\s+--test/i
const TEST_OPEN_ITEM_RE = /--test|单测|测试|\btest\b/i
const TEST_PASS_RE = /\bpass(?:ed|ing)?\b|exit code:\s*0|\b0\s+fail(?:ed|ures?)?\b|fail\s+0\b/i
const RESULT_FAIL_RE = /\[exit code:\s*[1-9]\d*\]|\b[1-9]\d*\s+fail(?:ed|ures?)?\b|\bfail(?:ed|ures?)?\s+[1-9]\d*\b/i
const USER_REJECT_RE = /^(?:不用|先不用|算了|不加|不需要|还是不加的好)/

export function isSystemPromptSnapshotEvent(ev) {
  return ev?.data?.source?.plugin === '@deepseek-ai/dsh-system-prompt'
    || ev?.data?.source?.kind === 'runtime-context'
}

export function isNonHumanUserEvent(ev) {
  if (!ev || ev.type !== 'user/message') return false
  if (ev.ignorable === true || ev?.data?.ignorable === true) return true
  if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') return true
  const src = ev?.data?.source ?? ev?.data?.message?.source ?? ev?.source
  const kind = String(src?.kind ?? '').trim()
  if (kind && NON_HUMAN_USER_SOURCE_KINDS.has(kind)) return true
  const plugin = String(src?.plugin ?? '').trim()
  if (plugin && kind !== 'user' && kind !== 'human') return true
  return isSystemPromptSnapshotEvent(ev)
}

export function stripInjectedSystemBlocks(text) {
  let out = stripInlineAttachmentJson(text)
  if (!out) return ''
  let prev = ''
  while (out !== prev) {
    prev = out
    out = out
      .replace(INJECTED_TAG_BLOCK_RE, '')
      .replace(DELEGATED_META_BLOCK_RE, '')
      .replace(INJECTED_SINGLE_LINE_RE, '')
      .replace(COMPACT_HINT_TAIL_RE, replaceInlineInjectedSpan)
      .replace(WATCH_VITALS_TAIL_RE, replaceInlineInjectedSpan)
      .replace(INLINE_APPROVAL_POLICY_CHANGED_RE, replaceInlineInjectedSpan)
      .replace(INLINE_ATTACHMENT_JSON_RE, '[图片附件]')
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

export function stripFencedCodeBlocks(text, options = {}) {
  const mode = options?.mode === 'placeholder' ? 'placeholder' : 'drop'
  const lines = String(text ?? '').split(/\r?\n/)
  const out = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line)
    if (!inFence) {
      if (m && !(m[1][0] === '`' && line.slice(m[0].length).includes('`'))) {
        inFence = true
        fenceChar = m[1][0]
        fenceLen = m[1].length
        if (mode === 'placeholder') out.push('[code]')
        continue
      }
      out.push(line)
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
      if (closeRe.test(line)) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
    }
  }
  return out.join('\n')
}

const CASUAL_QUESTION_CUE_RE = /(?:[?？]\s*$|怎么报名|怎么弄|有哪些|哪个好|觉得怎么样|感觉怎么样|(?:吗|么|呀|呢)[?？]+\s*$)/i

export function isPureQuestionWithoutRule(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed) return false
  return CASUAL_QUESTION_CUE_RE.test(trimmed) && !STRONG_CORRECTION_RULE.test(trimmed)
}

export function isFilteredOpenItemLine(line) {
  const trimmed = String(line || '').trim()
  if (!trimmed) return true
  if (MARKDOWN_HEADING_COLON_RE.test(trimmed)) return true
  if (UNCONDITIONAL_SOCIAL_SIGNOFF_RE.test(trimmed)) return true
  const withoutInlineCode = trimmed.replace(/`[^`]*`/g, '')
  if (META_OPEN_ITEMS_DISCUSS_RE.test(withoutInlineCode)) return true
  if (!TECHNICAL_ENTITY_RE.test(trimmed) && CHITCHAT_QUESTION_RE.test(trimmed)) return true
  return false
}

export function clipVerbatim(text, max = 1500) {
  const chars = Array.from(String(text || '').trim())
  if (chars.length <= max) return chars.join('')
  return chars.slice(0, max).join('')
}

function isMachineWakeupUserText(strippedText) {
  const s = String(strippedText || '').trim()
  if (!s) return true
  const withoutTaskNotif = s.replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '').trim()
  if (!withoutTaskNotif) return true
  const nonWakeLines = withoutTaskNotif
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => (
      l
      && !/^background job\s+[^\s(]+.*?finished\b/i.test(l)
      && !/^(?:pipeline_id|status|full_in_detail|next|pipeline|files|ids|fails)\s*:/i.test(l)
      && !/^\[task#\d+\]/i.test(l)
    ))
  return nonWakeLines.length === 0
}

export function userTextOf(ev) {
  const blocks = ev?.data?.content || ev?.data?.message?.content || []
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

export function assistantTextOf(ev) {
  const blocks = ev?.data?.message?.content || ev?.data?.content || []
  if (!Array.isArray(blocks)) return ''
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

function linesOf(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function basenameOf(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  const parts = s.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || ''
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || !raw.trim()) return null
  try { return JSON.parse(raw) } catch { return null }
}

function buildToolCallMeta(name, rawArgs) {
  const toolName = String(name || '').trim()
  const args = parseToolArgs(rawArgs)
  const isWrite = WRITE_TOOL_NAMES.has(toolName)
  const rawPath = args?.file_path || args?.Path || args?.TargetFile || args?.path || ''
  const basename = isWrite ? basenameOf(rawPath) : ''
  const cmdText = String(args?.command || args?.CommandLine || args?.cmd || '')
  const isTestCmd = (TEST_CMD_TOOL_NAMES.has(toolName) || Boolean(cmdText)) && TEST_CMD_RE.test(cmdText)
  return { name: toolName, isWrite, basename, isTestCmd }
}

function toolResultTextOf(ev) {
  const msg = ev?.data?.message
  const inner = Array.isArray(msg?.content?.[0]?.content)
    ? msg.content[0].content
    : (msg?.content ?? ev?.data?.content ?? [])
  if (typeof inner === 'string') return inner
  if (!Array.isArray(inner)) return ''
  return inner.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

function isToolResultError(ev, resText) {
  return ev?.data?.isError === true
    || ev?.data?.message?.isError === true
    || ev?.data?.message?.content?.[0]?.isError === true
    || RESULT_FAIL_RE.test(resText)
}

function matchesBasename(itemText, basename) {
  if (!basename || basename.length < 2) return false
  const re = new RegExp(`(?:^|[^A-Za-z0-9_.-])${escapeRegExp(basename)}(?:$|[^A-Za-z0-9_.-])`, 'i')
  return re.test(itemText)
}

function todoPayload(ev) {
  if (ev?.type !== 'tool/call' || ev.data?.name !== 'todo_write') return null
  const args = parseToolArgs(ev.data.arguments ?? ev.data.args)
  const todos = args?.todos || args?.items
  return Array.isArray(todos) ? todos : null
}

/** Resolve candidate open items against subsequent events (writes, passing tests, or next human rejection). */
export function filterResolvedOpenItems(items, laterEvents) {
  const list = Array.isArray(items) ? items.filter(Boolean) : []
  const events = Array.isArray(laterEvents) ? laterEvents.filter(Boolean) : []
  if (!list.length || !events.length) return list
  const openMap = new Map(list.map((it) => [it, it]))
  const recentKeys = new Set(openMap.keys())
  const pendingCalls = new Map()
  for (const ev of events) {
    if (ev.type === 'assistant/message') {
      for (const block of ev.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && block.id) {
          pendingCalls.set(String(block.id), buildToolCallMeta(block.name, block.arguments))
        }
      }
    } else if (ev.type === 'tool/call') {
      const cid = ev.data?.callId
      if (cid) pendingCalls.set(String(cid), buildToolCallMeta(ev.data?.name, ev.data?.arguments ?? ev.data?.args))
    } else if (ev.type === 'tool/result') {
      const cid = String(ev.data?.message?.source?.callId ?? ev.data?.callId ?? ev.data?.message?.content?.[0]?.toolCallId ?? '')
      const meta = cid ? pendingCalls.get(cid) : null
      if (cid) pendingCalls.delete(cid)
      if (!meta) continue
      const resText = toolResultTextOf(ev)
      if (isToolResultError(ev, resText)) continue
      if (meta.isWrite && meta.basename) {
        for (const key of [...openMap.keys()]) {
          if (matchesBasename(key, meta.basename)) { openMap.delete(key); recentKeys.delete(key) }
        }
      }
      if (meta.isTestCmd && TEST_PASS_RE.test(resText)) {
        for (const key of [...openMap.keys()]) {
          if (TEST_OPEN_ITEM_RE.test(key)) { openMap.delete(key); recentKeys.delete(key) }
        }
      }
    } else if (ev.type === 'user/message') {
      if (isNonHumanUserEvent(ev)) continue
      const cleaned = stripInjectedSystemBlocks(userTextOf(ev)).trim()
      if (!cleaned) continue
      if (recentKeys.size > 0) {
        const firstLine = linesOf(cleaned)[0] || ''
        if (USER_REJECT_RE.test(cleaned) || USER_REJECT_RE.test(firstLine)) {
          for (const key of recentKeys) openMap.delete(key)
        }
        recentKeys.clear()
      }
    }
  }
  return [...openMap.values()]
}

/** Pull user corrections, structured todos, and tail open-items. Order is preserved. */
export function collectSalience(events, options = {}) {
  const list = Array.isArray(events) ? events.filter(Boolean) : []
  const excludeIntervals = Array.isArray(options?.excludeCorrectionTurnIntervals)
    ? options.excludeCorrectionTurnIntervals
        .map((pair) => {
          if (!Array.isArray(pair) || pair.length < 2) return null
          const a = Number(pair[0])
          const b = Number(pair[1])
          return Number.isFinite(a) && Number.isFinite(b) ? [Math.min(a, b), Math.max(a, b)] : null
        })
        .filter(Boolean)
    : []
  const corrections = []
  const seen = new Set()
  const openMap = new Map()
  const recentAssistantOpenKeys = new Set()
  const genericAssistantProposalKeys = new Set()
  const FILE_BASENAME_IN_OPEN_RE = /\b[A-Za-z0-9_-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|css|scss|vue|py|rs|go|sh|ps1|toml|sql|txt|log)\b/i
  const pendingToolCalls = new Map()

  const pushCorrection = (line) => {
    if (isPureQuestionWithoutRule(line)) return
    const text = clipVerbatim(line)
    if (!text || seen.has(text)) return
    seen.add(text)
    corrections.push(text)
  }
  const normOpenKey = (s) => String(s || '').toLowerCase().replace(/[\s`'"“”「」『』()[\]{}，。！？、；：,.!?;:*_-]+|[🐾✨🎯🛡️🚀💡✅⏳❌]+/gu, '')
  const openNormToKey = new Map()
  const findMatchingOpenNormKey = (nk) => {
    if (!nk) return null
    if (openNormToKey.has(nk)) return nk
    if (nk.length >= 14) {
      for (const existingNk of openNormToKey.keys()) {
        if (existingNk.length >= 14 && (existingNk.startsWith(nk) || nk.startsWith(existingNk))) {
          return existingNk
        }
      }
    }
    return null
  }
  const deleteOpenEntry = (key) => {
    const nk = normOpenKey(key)
    const matchedNk = findMatchingOpenNormKey(nk)
    const canonicalKey = (matchedNk && openNormToKey.get(matchedNk)) || key
    openMap.delete(key)
    openMap.delete(canonicalKey)
    recentAssistantOpenKeys.delete(key)
    recentAssistantOpenKeys.delete(canonicalKey)
    genericAssistantProposalKeys.delete(key)
    genericAssistantProposalKeys.delete(canonicalKey)
    if (nk) openNormToKey.delete(nk)
    if (matchedNk) openNormToKey.delete(matchedNk)
  }
  const pushOpen = (line, fromAssistant = false) => {
    const cleaned = String(line || '').replace(/^[-*•]+\s*/, '').replace(/^\d+[.)]\s*/, '').trim()
    if (isFilteredOpenItemLine(cleaned)) return
    const text = clipVerbatim(cleaned)
    const nk = normOpenKey(text)
    const matchedNk = findMatchingOpenNormKey(nk)
    if (!text || openMap.has(text) || matchedNk) return
    openMap.set(text, text)
    if (nk) openNormToKey.set(nk, text)
    if (fromAssistant) {
      recentAssistantOpenKeys.add(text)
      if (
        ASSISTANT_PROPOSAL_OPEN_RE.test(text)
        && !DEFERRED_TODO_OPEN_RE.test(text)
        && !FILE_BASENAME_IN_OPEN_RE.test(text)
      ) {
        genericAssistantProposalKeys.add(text)
      }
    }
  }

  let lastHumanUserIdx = -1
  let lastTextAssistantIdx = -1
  list.forEach((ev, i) => {
    if (ev.type === 'user/message' && !isNonHumanUserEvent(ev)) {
      const strippedU = stripInjectedSystemBlocks(userTextOf(ev)).trim()
      if (strippedU && !isMachineWakeupUserText(strippedU)) lastHumanUserIdx = i
    }
    if (ev.type === 'assistant/message') {
      const visText = stripFencedCodeBlocks(assistantTextOf(ev), { mode: 'drop' }).trim()
      if (visText) lastTextAssistantIdx = i
    }
  })

  let curTurn = 0
  for (let i = 0; i < list.length; i++) {
    const ev = list[i]
    if (ev.type === 'turn/start') {
      const startedTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isFinite(startedTurn) && startedTurn > 0) curTurn = startedTurn
    }
    const explicitEvTurn = Number(ev.data?.turn ?? ev.turn)
    const evTurn = Number.isFinite(explicitEvTurn) && explicitEvTurn > 0 ? explicitEvTurn : curTurn
    const excludeCorr = evTurn > 0 && excludeIntervals.some(([a, b]) => evTurn >= a && evTurn <= b)
    const weightTail = i === lastHumanUserIdx || i === lastTextAssistantIdx
    const todos = todoPayload(ev)
    if (todos) {
      for (const item of todos) {
        const content = typeof item === 'string' ? item : item?.content || item?.text || ''
        const status = String(item?.status || 'pending').toLowerCase()
        const text = clipVerbatim(content)
        if (!text) continue
        if (DONE_STATUS.has(status)) {
          deleteOpenEntry(text)
        } else if (!openMap.has(text)) {
          const nk = normOpenKey(text)
          if (!nk || !openNormToKey.has(nk)) {
            openMap.set(text, text)
            if (nk) openNormToKey.set(nk, text)
          }
        }
      }
    } else if (ev.type === 'tool/call') {
      const cid = ev.data?.callId
      if (cid) {
        pendingToolCalls.set(String(cid), buildToolCallMeta(ev.data?.name, ev.data?.arguments ?? ev.data?.args))
      }
    } else if (ev.type === 'tool/result') {
      const cid = String(ev.data?.message?.source?.callId ?? ev.data?.callId ?? ev.data?.message?.content?.[0]?.toolCallId ?? '')
      const meta = cid ? pendingToolCalls.get(cid) : null
      if (cid) pendingToolCalls.delete(cid)
      if (meta) {
        const resText = toolResultTextOf(ev)
        if (!isToolResultError(ev, resText)) {
          if (meta.isWrite && meta.basename) {
            for (const key of [...openMap.keys()]) {
              if (matchesBasename(key, meta.basename) || genericAssistantProposalKeys.has(key)) {
                deleteOpenEntry(key)
              }
            }
          }
          if (meta.isTestCmd && TEST_PASS_RE.test(resText)) {
            for (const key of [...openMap.keys()]) {
              if (TEST_OPEN_ITEM_RE.test(key) || genericAssistantProposalKeys.has(key)) {
                deleteOpenEntry(key)
              }
            }
          }
        }
      }
    } else if (ev.type === 'user/message') {
      if (isNonHumanUserEvent(ev)) continue
      const stripped = stripInjectedSystemBlocks(userTextOf(ev)).trim()
      if (!stripped || isMachineWakeupUserText(stripped)) continue
      const text = stripFencedCodeBlocks(stripped, { mode: 'placeholder' }).trim()
      if (recentAssistantOpenKeys.size > 0) {
        const firstLine = linesOf(text)[0] || ''
        if (USER_REJECT_RE.test(text) || USER_REJECT_RE.test(firstLine)) {
          for (const key of [...recentAssistantOpenKeys]) deleteOpenEntry(key)
        }
        recentAssistantOpenKeys.clear()
      }
      for (const line of linesOf(text)) {
        const lineNoCode = line.replace(/`[^`]*`/g, '')
        if (CORRECTION.test(line)) {
          if (!excludeCorr) pushCorrection(line)
        } else if (weightTail && OPEN_ITEM.test(lineNoCode) && !META_OPEN_ITEMS_DISCUSS_RE.test(line) && !META_OPEN_ITEMS_DISCUSS_RE.test(lineNoCode)) {
          pushOpen(line, false)
        }
      }
    } else if (ev.type === 'assistant/message') {
      for (const block of ev.data?.message?.content ?? []) {
        if (block?.type === 'tool-call' && block.id) {
          pendingToolCalls.set(String(block.id), buildToolCallMeta(block.name, block.arguments))
        }
      }
      const text = stripFencedCodeBlocks(assistantTextOf(ev), { mode: 'drop' })
      const isUnansweredTailAssistant = i > lastHumanUserIdx && i === lastTextAssistantIdx
      const tail = linesOf(text).slice(weightTail ? -8 : -4)
      for (const line of tail) {
        const sentences = line.split(/(?<=[。！？])\s*|(?<=[!?])(?=\s|$)/).map((s) => s.trim()).filter(Boolean)
        for (const seg of (sentences.length > 0 ? sentences : [line])) {
          const cleanedSeg = seg.replace(/^[-*•]+\s*/, '').replace(/^\d+[.)]\s*/, '').trim()
          const segNoCode = cleanedSeg.replace(/`[^`]*`/g, '')
          if (META_OPEN_ITEMS_DISCUSS_RE.test(cleanedSeg) || META_OPEN_ITEMS_DISCUSS_RE.test(segNoCode)) continue
          const isExplicitDeferred = EXPLICIT_DEFERRED_TODO_RE.test(segNoCode)
          if (isExplicitDeferred) {
            pushOpen(seg, true)
          } else if (isUnansweredTailAssistant && OPEN_ITEM.test(segNoCode)) {
            pushOpen(seg, true)
          }
        }
      }
    }
  }
  return { corrections, openItems: [...openMap.values()] }
}

export function renderSalienceSections({ corrections = [], openItems = [], anchors = [], narrative = [] } = {}) {
  const section = (title, rows, cap) => {
    const body = []
    for (const row of rows) {
      if (!row) continue
      if (cap && body.join('\n').length > cap) break
      body.push(row)
    }
    return `## ${title}\n${body.join('\n') || '（无）'}`
  }
  return [
    section('决定与纠正', corrections),
    section('未完成事项', openItems),
    section('锚点', anchors),
    section('经过', narrative, 1500),
  ].join('\n')
}
