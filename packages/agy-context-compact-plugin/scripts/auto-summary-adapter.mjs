/**
 * Independent v3.3 Shield Purifier Adapter for `context-compact`.
 *
 * Isolates all post-processing purification outside `dsh-context-compact` so the upstream
 * core engine remains 100% untouched and this adapter can be cleanly detached in the future.
 *
 * Exports:
 * - `adaptL0SpanSummary`: transforms `@auto` L0 summaries (`fix:/open:/ask:/concl:`) into
 *   high-density `req: ... | done: ...` (zero stale `| open:` tails, zero dead staging leaks),
 *   while preserving custom summaries, `[Compact ...]` headers, and `[recall: ...]` suffixes.
 * - `adaptL1EpochBlock`: synthesizes structured `[Epoch L1]` blocks with only non-empty buckets
 *   (`## 决定与纠正`, `## 锚点`, `## 经过`), never printing `（无）`, filtering dead staging files,
 *   and preserving the exact header and full `mergedAnchorTags` footer.
 * - `purifyStandingCorrections`: strips pure questions, cross-session banter quotes, pure filler,
 *   and one-off compaction triggers; deduplicates against visible L0 text with a `minKeep` floor.
 */

const DEAD_STAGING_PATH_RE = /(\.agy-[^\\/]*-staging|\.context-compact-backup)/i

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit',
  'write',
  'patch',
  'apply_patch',
  'str_replace',
  'create_file',
  'update_file',
])

const CMD_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'execute_command',
  'relay_dispatch',
])

const FILE_PATH_KEYS = [
  'Path',
  'path',
  'TargetFile',
  'target_file',
  'AbsolutePath',
  'absolute_path',
  'FilePath',
  'file_path',
  'file',
  'filename',
]

const AUTO_FIELD_MARKER_RE = /\b(?:fix|open|ask|concl)\s*:/i
const AUTO_PREFIX_RE = /^(\[(?:Compact\b|Auto\s+T)[^\]]*\])\s*/i
const RECALL_TAG_RE = /\[recall:\s*[^\]]+\]/gi

const PURE_FILLER_RE = /^(?:(?:是的+|对(?:的|对|呀|呢)?|好的+|好嘞|可以+|没问题|行(?:的|吧)?|就这么做吧|就这么办|就这样吧?|嗯+|哦+|哈哈+|嘿嘿+|辛苦了|收到|知道了|ok(?:ay)?|yes|sure|继续吧?|开始吧?|动手吧?|好呀|不用了|好了好了|来吧)[，。！？!?,.\s~～✨👍👌]*)+$/i
const ONE_OFF_TRIGGER_RE = /读(?:取)?\s*\d+\s*k\s*(?:上下文)?(?:的文件)?[，,\s]*(?:触发自动上下文压缩|然后再对比)/i

const CHITCHAT_USER_LINE_RE = /^(?:好的+|收到+|真不错|太棒了|感谢+|谢谢+|辛苦了|继续吧?|没问题|删了吧[，,\s]*我的问题[。！!.\s]*|ok(?:ay)?|thanks?|sounds good|got it|nice work)[，。！？!?,.\s~～]*$/i
const SUBSTANTIVE_TASK_HINT_RE = /(?:插件|面板|统计|计费|日均|跨会话|说明|规则|约定|压缩|无损|派发|记忆|知识库|索引|颗粒度|护盾|状态机|熔断|测试|单测|修复|更新|升级|设计|实现|落地|部署|搜索|搜搜|打不开|崩了|异常|接口|端口|侧边栏|右侧栏|文件|文档|代码|脚本|模型|思考强度|转述|阅后即焚|截图|图片附件|@span|@turn|local-kb|context|relay|dsh|agy|GEMINI\.md)/i

const BANTER_KEYWORD_RE = /^\/compact\b|哈哈+|2333|闲聊|开个玩笑|随便聊聊/i
const BANTER_SINGLE_QUOTE_RE = /^(?:「[^」]+」|“[^”]+”)$/
const BANTER_QUOTE_CUE_RE = /串门|闲聊便签|轻松吐槽/

const IMPERATIVE_OR_RULE_RE = /(?:严禁|禁止|绝不|必须|务必|切勿|不要|不准|(?<![特区级识个判类差派告辞])别|不能|铁律|记住|默认|一律|优先|改成|改为|改用|统一|保持|must|never|don't|do not)/i
const ACTION_DIRECTIVE_IN_Q_RE = /(?:严禁|禁止|绝不|必须|务必|切勿|不准|铁律|记住|一律|改成|改为|改用|设为|统一|保持|优先用|写进|写入|加上|删掉|移除|must|never|don't|do not)/i
const INTERROGATIVE_Q_RE = /(?:是谁|什么|哪个|怎么|为什么|为啥|多少|哪里|何时|难道|主会话[?？])\s*[?？]*$/i
const CORE_BAN_OR_RULE_RE = /(?:严禁|禁止|绝不|必须|铁律|默认)/
const CORE_PRIORITY_RULE_RE = /(?:严禁|禁止|绝不|必须|务必|切勿|铁律|默认|一律|must|never)/i
const STRONG_CONSTRAINT_OR_ANCHOR_RE = /(?:不|(?<![特区级识个判类差派告辞])别|严禁|禁止|不要|必须|保持|默认|改为|改用|改成|错了|修正|不对|只|不能|铁律|边界|合规|母本|测试|模型|wrong|don't|instead|\bnot\b|400k|500k|inherit|xhigh|high|zstd|@span|@turn|\.[a-z]{2,4}\b)/i

const SYSTEM_TAG_BLOCK_RE = /^\s*<(system-reminder|ADDITIONAL_METADATA|SYSTEM_MESSAGE|USER_SETTINGS_CHANGE|RULE\[[^\]]+\])>[\s\S]*?<\/\1>\s*/gm
const DELEGATED_METADATA_BLOCK_RE = /^\s*Delegated task metadata:[\s\S]*?Do not write outside writeScope\.\s*/gm
const SYSTEM_INJECTED_LINE_RE = /^\s*(?:Current runtime context\.|The following workspace instructions may be relevant[^\n]*|Approval prompts are disabled in this session[^\n]*|Current DSH file policy:[^\n]*|改文件\/验证→relay_dispatch[^\n]*|Instructions from:[^\n]*|主会话不要调用 subagent[^\n]*|Treat reviewTargets[^\n]*)\r?$/gm
const COMPACT_HINT_TAG_RE = /\[context-compact-hint\s+[^\]]*\]/gi
const WATCH_VITALS_TAG_RE = /\[⌚\s*[^\]]*\]/gu
const INLINE_APPROVAL_POLICY_RE = /\bThe approval policy changed\b(?:[^.\r\n!?。！？\u4e00-\u9fff]*\.|\s+[^\r\n.!?。！？\u4e00-\u9fff]+?(?=\s*[\u4e00-\u9fff]|\r?\n|$))(?:\s*(?:No need to comment on this change|Approval prompts are disabled in this session)[^.\r\n!?。！？\u4e00-\u9fff]*\.)?[ \t]*/gi
const SYSTEM_NOISE_DETECT_RE = /(?:The following workspace instructions may be relevant|Current (?:runtime context|DSH file policy)|Approval prompts are disabled|改文件\/验证→relay_dispatch|Delegated task metadata:|<system-reminder>|<RULE\[|主会话不要调用 subagent|Treat reviewTargets|Instructions from:|^\[context-compact-hint\s+[^\]]*\]$|^\[⌚\s*[^\]]*\]$|^The approval policy changed\b[^\r\n]*\.$)/i
const TECH_ENTITY_RE = /(?:[A-Za-z0-9._-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|json|jsonl|md|yml|yaml|sh|ps1|txt|log)\b|[\\/][A-Za-z0-9._-]+|`[^`]+`|\b(?:node|npm|git|pnpm|yarn|pytest|cargo)\s|--[a-z0-9-]+|@\w+:|\bv?\d+\.\d+\b|\b\d+\s*(?:k|mb|gb|tb|ms|s|m|h|%|px|tok|tokens|chars|bytes)\b|\b(?:P[0-3]|L[0-2]|T\d+)\b|#\d+|\b\d{3,}\b)/i
const POLITE_SOCIAL_QUESTION_RE = /(?:想歇会儿|继续推进哪一块|还有什么|怎么样|还想聊点什么|要不要歇会儿|先歇一会|随时告诉我|需要继续排查吗|还是你先重启)/i
const UNCONDITIONAL_SOCIAL_SIGNOFF_RE = /(?:接下来想推进哪块|随时告诉我|接下来想歇会儿还是继续推进|可以安心休息|我讲明白了吗|是不是正好契合|是不是既省心又兼顾)/i
const MERGED_INTO_PLACEHOLDER_RE = /^\[已并入\s+turns:[^\]]*主模型摘要\]$/i
const MAIN_ORIGIN_MARKER_RE = /\borigin:(?:main|mixed|pending)\b/i
const AUTO_LEGACY_DIGEST_RE = /(?:^|\n|\]\s*)\[Auto\s+T[\d,.\-?]+\]\s+ask:|(?:^|\n|\]\s+)(?:ask|fix):\s[\s\S]*?\s\|\s*(?:concl|pipeline|files|ids|fails|fix|open):\s/i
const ADAPTED_AUTO_BODY_RE = /(?:^|\n|\]\s+)req\s*:[\s\S]*?\s\|\s*done\s*:|(?:^|\n)\s*(?:req|done)\s*:\s+\S/i
const PENDING_BACKFILL_BODY_RE = /\[待主模型回填(?:\s|\])/i
const COMPACT_OR_EPOCH_HEADER_TOKEN_RE = /\[(?:Compact(?<carried>\s+carried)?|Epoch\s+L\d+|Era)\b(?<attrs>[^\]]*)\]/gi
const INLINE_ATTACHMENT_JSON_RE = /\{\s*"type"\s*:\s*"image"\s*,\s*"attachment"\s*:\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*\}|\{\s*"attachment"\s*:\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*,\s*"type"\s*:\s*"image"\s*\}/g

export function stripInlineAttachmentJson(text) {
  return String(text ?? '').replace(INLINE_ATTACHMENT_JSON_RE, '[图片附件]')
}

function isAnyAutoDigestBody(body) {
  const s = String(body ?? '').trim()
  if (!s) return false
  return AUTO_LEGACY_DIGEST_RE.test(s) || ADAPTED_AUTO_BODY_RE.test(s)
}

/**
 * Synchronized 4th copy of `parseBlockOrigin` (Stage 38 §5.4 P1-5):
 * Accurately resolves `'main' | 'auto' | 'mixed' | 'pending' | 'era' | ''` across
 * arbitrary `[Compact ...]`, `[Compact carried ...]`, and `[Epoch L1 ...]` headers
 * as well as legacy (`ask:/fix:`), adapted (`req: ... | done: ...`), `[Main]`, and
 * `[待主模型回填 ...]` bodies (including recovering mistagged `origin:main` on pure auto/pending bodies).
 */
export function parseBlockOrigin(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return ''
  const origins = new Set()

  const inferFromBody = (body) => {
    const cleanBody = String(body ?? '').trim()
    if (!cleanBody) return 'main'
    const hasMainTag = /\[Main(?:\s+turns:[^\]]+)?\]/.test(cleanBody)
    const hasPendingTag = PENDING_BACKFILL_BODY_RE.test(cleanBody)
    const l1 = /^\[epoch\s+L\d+\b[^\]]*\borigin:(main|auto|mixed|pending|era)\b/im.exec(cleanBody)
    if (l1) {
      const l1Origin = l1[1].toLowerCase()
      if (hasPendingTag) return 'pending'
      return hasMainTag && l1Origin === 'auto' ? 'mixed' : l1Origin
    }
    if (hasPendingTag) return 'pending'
    const isAuto = isAnyAutoDigestBody(cleanBody)
    if (hasMainTag) return isAuto ? 'mixed' : 'main'
    if (isAuto) return 'auto'
    if (/^##\s*决定与纠正\b/m.test(cleanBody)) return 'auto'
    return 'main'
  }

  const resolveSegmentOrigin = (headerOrigin, body, fallbackCarriedOrigin = '') => {
    const cleanBody = String(body ?? '').trim()
    const hasMainTag = /\[Main(?:\s+turns:[^\]]+)?\]/.test(cleanBody)
    const hasPendingTag = PENDING_BACKFILL_BODY_RE.test(cleanBody)
    const norm = headerOrigin ? headerOrigin.toLowerCase() : ''
    if (!norm) {
      if (hasPendingTag) return 'pending'
      if (isAnyAutoDigestBody(cleanBody)) return hasMainTag ? 'mixed' : 'auto'
      if (hasMainTag) return 'main'
      if (fallbackCarriedOrigin) return fallbackCarriedOrigin
      return inferFromBody(cleanBody)
    }
    if (norm === 'main') {
      if (hasPendingTag) return 'pending'
      if (cleanBody && isAnyAutoDigestBody(cleanBody)) return hasMainTag ? 'mixed' : 'auto'
    }
    return norm
  }

  COMPACT_OR_EPOCH_HEADER_TOKEN_RE.lastIndex = 0
  const matches = [...raw.matchAll(COMPACT_OR_EPOCH_HEADER_TOKEN_RE)]
  if (matches.length > 0) {
    let pendingCarriedOrigin = ''
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i]
      const start = m.index + m[0].length
      const end = i + 1 < matches.length ? matches[i + 1].index : raw.length
      const body = raw.slice(start, end).trim()
      const explicitM = /\borigin:(main|auto|mixed|pending|era)\b/i.exec(m.groups?.attrs || '')
      const explicitOrigin = explicitM ? explicitM[1].toLowerCase() : ''
      if (m.groups?.carried) {
        if (!body) {
          if (explicitOrigin) pendingCarriedOrigin = explicitOrigin
          continue
        }
        const l1 = /^\[epoch\s+L\d+\b[^\]]*\borigin:(main|auto|mixed|pending|era)\b/im.exec(body)
        if (l1) origins.add(l1[1].toLowerCase())
        else origins.add(resolveSegmentOrigin(explicitOrigin, body))
        pendingCarriedOrigin = ''
        continue
      }
      origins.add(resolveSegmentOrigin(explicitOrigin, body, pendingCarriedOrigin))
      pendingCarriedOrigin = ''
    }
  } else {
    origins.add(inferFromBody(raw))
  }

  if (origins.size === 0) return ''
  if (origins.size === 1) return [...origins][0]
  return 'mixed'
}

function isMistaggedAutoWithMainHeader(rawText) {
  const s = String(rawText ?? '').trim()
  if (!s) return false
  const topHdr = (/^((?:\[Compact[^\]]*\]\s*)+)/i.exec(s)?.[1] || '')
  if (/\borigin:(?:mixed|pending)\b/i.test(topHdr) || /\[Main(?:\s+turns:[^\]]+)?\]/.test(s) || PENDING_BACKFILL_BODY_RE.test(s)) return false
  const parsed = parseBlockOrigin(s)
  if (parsed === 'auto') return true
  const segments = s
    .replace(/^\[Compact\s+carried[^\]]*\]\s*/i, '')
    .split(/(?=\n\[Compact\b(?!\s+carried\b))/i)
    .map((seg) => seg.trim())
    .filter(Boolean)
  if (segments.length === 0) return false
  return segments.every((seg) => {
    const segHdr = (/^((?:\[Compact[^\]]*\]\s*)+)/i.exec(seg)?.[1] || '')
    if (/\borigin:(?:mixed|pending)\b/i.test(segHdr) || /\[Main(?:\s+turns:[^\]]+)?\]/.test(seg) || PENDING_BACKFILL_BODY_RE.test(seg)) return false
    if (/\borigin:auto\b/i.test(segHdr)) return true
    const body = seg.replace(/^(?:\[Compact[^\]]*\]\s*)+/i, '').trim()
    return Boolean(body) && isAnyAutoDigestBody(body)
  })
}

const QUESTION_START_RE = /^(?:(?:说起来|所以|那|那么|不过|话说|对了|哎|诶)[，,\s]*)?(?:(?:你|你们)?理解为什么|为什么|为啥|怎么|是不是|这测试|还有没有|哪段|刚才|请问|能不能|可不可以|难道)/i
const QUESTION_MID_RE = /(?:怎么(?:还在|会|没|不|这么|又|一直|突然)|为什么(?:会|还|没|不|[^\n]{1,40}(?:吗|么|[?？]))|是不是(?:也|还|因为|说明)|有没有(?:漏|丢|测|问题|生效)|没测出来|怎么回事|为啥(?:还在|会|没)|(?:是否|难道|应该)[^\n]{1,20}(?:吗|么|[?？]))/
const ASSISTANT_QUESTION_CUE_RE = /(?:要不要|是否需要|需要我现在|想先看|好不好|行不行|吗[?？]?$)/

const HIGH_SIGNAL_DONE_RE = /(?:已经(?:帮|全部|把|顺手|成功|完成|更新|升级|修复|配置|安排|落地|部署|将)|(?:做好|修好|改好|配好|救活|升级完毕|热重启|上线|落盘|闭环通过|冲线完赛|安排上啦|清理干净)|已完成|已部署|已落地|已通过|已更新|已生成|已存入|已解决|已根除|全绿|破案啦|双保险都已经|VERDICT:\s*PASS|\d+\s*Pass\s*\/\s*0\s*Fail|\d+\/\d+\s*PASS|pass\s+\d+\s*\/\s*fail\s+0|ℹ\s*pass\s+\d+)/i
const DONE_HEADING_OR_INTRO_RE = /(?:[:：]\s*$|^(?:✅\s*)?(?:现在是怎么工作的|以下是|主要有以下|给你几个点子|工作原理|具体步骤|目录|总结如下))/i
const DONE_CHITCHAT_NOISE_RE = /(?:闲聊一下|随便聊聊|开个玩笑|搞笑段子|日常吐槽|哈哈大笑|笑死我了|先休息一下|早点休息|晚安好梦|明天再继续)/i
const DONE_MILESTONE_BOOST_RE = /(?:插件|面板|上下文监控|Context Monitor|计费|日均|救活|热更新|热部署|热重启|上线|单测|PASS|全绿|冲线完赛|local-kb|GEMINI\.md|handoff-builder|auto-summary-adapter|mcp-server|relay-dispatch)/i
const CMD_FAIL_RE = /(?:Command exited with code [1-9]|ℹ fail [1-9]|ERR_ASSERTION|SyntaxError:|ReferenceError:|TypeError:|VERDICT:\s*FAIL)/i

function stripLoneSurrogates(str) {
  let s = String(str ?? '')
  if (!s) return ''
  const first = s.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) s = s.slice(1)
  if (s.length > 0) {
    const last = s.charCodeAt(s.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1)
  }
  return s
}

function safeClip(text, maxChars, suffix = '…') {
  const s = String(text ?? '').trim()
  if (!s || maxChars <= 0) return ''
  if (s.length <= maxChars) return s
  const cut = Math.max(0, maxChars - suffix.length)
  if (cut === 0) return s.slice(0, maxChars)
  let rawSlice = stripLoneSurrogates(s.slice(0, cut))
  if (maxChars >= 40) {
    let bestSentEnd = -1
    for (const m of rawSlice.matchAll(/[。！？；!?;]|\./g)) {
      if (m[0] === '.') {
        const prevCh = m.index > 0 ? s[m.index - 1] : ''
        const nextCh = m.index + 1 < s.length ? s[m.index + 1] : ''
        // Reject `.` inside numbers/list markers (`5.5`, `1. `) or mid-token/filename (`compact.test.mjs` even if `cut` fell right after `.`)
        if (/\d/.test(prevCh) || (nextCh && !/\s/.test(nextCh))) continue
      } else if ((m[0] === '!' || m[0] === '?') && m.index + 1 < s.length && !/\s/.test(s[m.index + 1])) {
        // Reject ASCII `!` / `?` inside code tokens (`rec?.isError`, `a !== b`, URLs)
        continue
      }
      const endPos = m.index + m[0].length
      if (endPos >= Math.floor(cut * 0.55)) bestSentEnd = endPos
    }
    if (bestSentEnd > 0) {
      return rawSlice.slice(0, bestSentEnd).trimEnd()
    }
    // Avoid cutting in the middle of a numeric ratio (e.g. "198/") or trailing digit/slash/unit fragment
    rawSlice = rawSlice.replace(/[\s,，、/\\]+\d*$/, '')
  }
  return `${rawSlice.trimEnd()}${suffix}`
}

function getBasename(rawPath) {
  const s = String(rawPath ?? '').trim().replace(/^"+|"+$/g, '')
  if (!s) return ''
  const parts = s.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : s
}

function normalizeDeadSet(deadFileBasenames) {
  const set = new Set()
  if (!deadFileBasenames) return set
  if (deadFileBasenames instanceof Set || Array.isArray(deadFileBasenames)) {
    for (const item of deadFileBasenames) {
      const s = String(item ?? '').trim().toLowerCase()
      if (!s) continue
      set.add(s)
      const base = getBasename(s).toLowerCase()
      if (base) set.add(base)
    }
  } else if (typeof deadFileBasenames[Symbol.iterator] === 'function') {
    for (const item of deadFileBasenames) {
      const s = String(item ?? '').trim().toLowerCase()
      if (!s) continue
      set.add(s)
      const base = getBasename(s).toLowerCase()
      if (base) set.add(base)
    }
  }
  return set
}

function isDeadPathOrName(rawPath, deadSet, fallbackStagingCheck = false) {
  const s = String(rawPath ?? '').trim()
  if (!s) return false
  const lower = s.replace(/\\/g, '/').toLowerCase()
  const baseLower = getBasename(s).toLowerCase()
  if (deadSet.size > 0 && (deadSet.has(lower) || (baseLower && deadSet.has(baseLower)))) {
    return true
  }
  if (fallbackStagingCheck && DEAD_STAGING_PATH_RE.test(s)) {
    return true
  }
  return false
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function scrubDeadBasenamesFromText(text, deadSet) {
  let out = String(text ?? '')
  if (!out || deadSet.size === 0) return out
  for (const dead of deadSet) {
    if (!dead || dead.length < 3) continue
    const base = getBasename(dead)
    const target = base || dead
    if (!target || target.length < 3) continue
    const pathRe = new RegExp(`(?:[A-Za-z0-9._:\\\\/-]*[\\\\/])?(?<![A-Za-z0-9._-])${escapeRegExp(target)}(?![A-Za-z0-9._-])`, 'gi')
    out = out.replace(pathRe, '')
  }
  return out
    .replace(/\s*[,，、;；]\s*(?=[,，、;；]|$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,，、;；|]+|[\s,，、;；|]+$/g, '')
    .trim()
}

function hasLexicalContent(text) {
  return /[\p{L}\p{N}]/u.test(String(text ?? ''))
}

function isBanterText(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (BANTER_KEYWORD_RE.test(s)) return true
  if (BANTER_SINGLE_QUOTE_RE.test(s) && BANTER_QUOTE_CUE_RE.test(s)) return true
  return false
}

function isPureFillerText(text) {
  const s = String(text ?? '').trim()
  if (!s) return true
  if (/^\(continued turn\)$/i.test(s)) return true
  if (PURE_FILLER_RE.test(s)) return true
  if (ONE_OFF_TRIGGER_RE.test(s)) return true
  return false
}

function isPureQuestionWithoutRule(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  const endsWithQ = (/[?？]\s*$/.test(s) || /(?:吗|么|呢)[。！!.\s]*$/.test(s)) && !/https?:\/\/\S*\?/.test(s)
  const hasQuestionCue = endsWithQ || QUESTION_START_RE.test(s) || QUESTION_MID_RE.test(s)
  if (hasQuestionCue && INTERROGATIVE_Q_RE.test(s) && !ACTION_DIRECTIVE_IN_Q_RE.test(s)) return true
  if (hasQuestionCue && !ACTION_DIRECTIVE_IN_Q_RE.test(s) && !/(?:不要|别|不能|不准)/.test(s)) return true
  if (IMPERATIVE_OR_RULE_RE.test(s)) return false
  if (hasQuestionCue) return true
  return false
}

export function stripInjectedSystemBlocks(text) {
  let s = stripInlineAttachmentJson(text)
  if (!s) return ''
  let prev = ''
  while (s !== prev) {
    prev = s
    s = s
      .replace(SYSTEM_TAG_BLOCK_RE, '\n')
      .replace(DELEGATED_METADATA_BLOCK_RE, '\n')
      .replace(COMPACT_HINT_TAG_RE, '')
      .replace(WATCH_VITALS_TAG_RE, '')
      .replace(INLINE_APPROVAL_POLICY_RE, '')
      .replace(SYSTEM_INJECTED_LINE_RE, '')
      .replace(INLINE_ATTACHMENT_JSON_RE, '[图片附件]')
  }
  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function stripFencedCodeBlocks(text, { mode = 'drop' } = {}) {
  const s = String(text ?? '')
  if (!s) return ''
  const lines = s.split(/\r?\n/)
  const out = []
  let inFence = false
  let fenceEmittedPlaceholder = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inFence) {
        inFence = true
        fenceEmittedPlaceholder = false
      } else {
        inFence = false
      }
      continue
    }
    if (inFence) {
      if (mode === 'collapse' && !fenceEmittedPlaceholder) {
        out.push('[code]')
        fenceEmittedPlaceholder = true
      }
      continue
    }
    out.push(line)
  }
  return out.join('\n').trim()
}

export function isSystemOrCompactNoise(text) {
  const s = String(text ?? '').trim()
  if (!s) return true
  if (SYSTEM_NOISE_DETECT_RE.test(s)) return true
  if (/^\s*```/.test(s)) return true
  return false
}

export function isPoliteSocialRhetoricalQuestion(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  if (/^\s*#{1,6}\s+.*[:：]\s*$/.test(s)) return true
  if (UNCONDITIONAL_SOCIAL_SIGNOFF_RE.test(s)) return true
  if (!TECH_ENTITY_RE.test(s) && POLITE_SOCIAL_QUESTION_RE.test(s)) return true
  return false
}

export function cleanSummaryLine(text) {
  const withoutSys = stripInjectedSystemBlocks(text)
  const withoutCode = stripFencedCodeBlocks(withoutSys, { mode: 'drop' })
  if (!withoutCode) return ''
  const kept = []
  for (const rawLine of withoutCode.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (isSystemOrCompactNoise(trimmed)) continue
    if (isPoliteSocialRhetoricalQuestion(trimmed)) continue
    kept.push(trimmed)
  }
  return kept.join('\n').trim()
}

function unwrapUserRequest(text) {
  const s = String(text ?? '').trim()
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(s)
  return stripInjectedSystemBlocks(m ? m[1].trim() : s)
}

function cleanAssistantProse(text) {
  return stripFencedCodeBlocks(stripInjectedSystemBlocks(text), { mode: 'drop' })
    .replace(/\[本轮工具轨迹\]:[^\n]*/g, '')
    .replace(/\[本轮已执行工具:[^\n]*/g, '')
    .replace(/\[压缩发生时本轮进行中[^\n]*/g, '')
    .replace(/\[本轮执行工具后转向[^\n]*/g, '')
    .trim()
}

function isAssistantQuestionSentence(seg) {
  const s = String(seg ?? '').trim()
  if (!s) return true
  if (/[?？]\s*$/.test(s) && !/https?:\/\/\S*\?/.test(s)) return true
  if (ASSISTANT_QUESTION_CUE_RE.test(s)) return true
  return false
}

function stripMarkdownDecorators(line) {
  return String(line ?? '')
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/^\s*(?:[-*•>]+|\d+[.)、])\s+/, '')
    .replace(/\[([^\]]+)\]\((?:file|https?|conversation|sidecar):\/\/[^)]+\)/gi, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripConversationalLeadIn(text) {
  let s = String(text ?? '').trim()
  if (!s) return ''
  // Strip markdown link URLs `[label](file:///...)` -> `label` so compact L1 lines don't waste budget on `file:///C:/...`
  s = s.replace(/\[([^\]]+)\]\((?:file|https?|conversation|sidecar):\/\/[^)]+\)/gi, '$1')
  const stripped = s
    .replace(
      /^(?:(?:哦+|嘿嘿+|哈哈+|哎+|嗯+|好的+|是的(?:呢|呀)?|说起来|对了|不过)[，,！!~～\s]*)+(?:(?:真不错(?:呢)?|太好了|辛苦了)[，,！!~～\s]*)*(?:(?:对了|不过|那你|麻烦)[，,\s]*)?/i,
      '',
    )
    .trim()
  return stripped.length >= 6 ? stripped : s
}

function extractFilePathFromToolArgs(args) {
  if (!args || typeof args !== 'object') return ''
  for (const k of FILE_PATH_KEYS) {
    let val = args[k]
    if (typeof val === 'string' && val.trim()) {
      val = val.trim()
      if (val.startsWith('"') && val.endsWith('"')) {
        try {
          const parsed = JSON.parse(val)
          if (typeof parsed === 'string') val = parsed.trim()
        } catch {}
      }
      if (val) return val
    }
  }
  return ''
}

function extractPassedTestDigest(resText) {
  const s = String(resText ?? '')
  if (!s || CMD_FAIL_RE.test(s)) return ''
  const nodeM = /ℹ\s*pass\s+(\d+)\s+ℹ\s*fail\s+0/i.exec(s)
  if (nodeM) return `${nodeM[1]}/${nodeM[1]} PASS`
  const ratioM = /(\d+\/\d+\s*PASS|\d+\s*Pass\s*\/\s*0\s*Fail)/i.exec(s)
  if (ratioM) return ratioM[1].replace(/\s+/g, ' ').trim()
  if (/VERDICT:\s*PASS/i.test(s)) return 'VERDICT: PASS'
  const passingM = /([1-9]\d*\s+passing\b)/i.exec(s)
  if (passingM) return passingM[1]
  const passPrefixM = /(PASS\s+\d+\/\d+[^\r\n]{0,24})/i.exec(s)
  if (passPrefixM) return passPrefixM[1].replace(/\s+/g, ' ').trim()
  return ''
}

function parseLegacyAutoFields(bodyText) {
  const askParts = []
  const fixParts = []
  const conclParts = []
  const otherParts = []

  // Split by pipe delimiters while stripping all `open:` segments unconditionally
  const segments = String(bodyText ?? '')
    .split(/\s*\|\s*/)
    .map((seg) => seg.trim())
    .filter(Boolean)

  for (const seg of segments) {
    if (/^open\s*:/i.test(seg)) continue
    const autoAskM = /(?:^|\n)\[Auto\s+T[\d,.\-?]+\]\s+ask\s*:\s*([\s\S]*)$/i.exec(seg)
    if (autoAskM) {
      if (autoAskM[1].trim()) askParts.push(autoAskM[1].trim())
      continue
    }
    const askM = /^(?:ask|req)\s*:\s*([\s\S]*)$/i.exec(seg)
    if (askM) {
      if (askM[1].trim()) askParts.push(askM[1].trim())
      continue
    }
    const fixM = /^fix\s*:\s*([\s\S]*)$/i.exec(seg)
    if (fixM) {
      if (fixM[1].trim()) fixParts.push(fixM[1].trim())
      continue
    }
    const conclM = /^(?:concl|done)\s*:\s*([\s\S]*)$/i.exec(seg)
    if (conclM) {
      if (conclM[1].trim()) conclParts.push(conclM[1].trim())
      continue
    }
    // Strip any inline trailing `open:...` if present without pipe
    const cleaned = seg.replace(/\s+open\s*:[\s\S]*$/i, '').trim()
    if (cleaned) otherParts.push(cleaned)
  }

  return { askParts, fixParts, conclParts, otherParts }
}

function normalizeOverlapKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s`'"“”「」『』()[\]{}，。！？、；：,.!?;:-]+/g, '')
}

function parseTurnsIntervals(turnsStr) {
  const s = String(turnsStr ?? '').trim()
  if (!s) return []
  const out = []
  for (const piece of s.split(',')) {
    const trimmed = piece.trim()
    if (!trimmed) continue
    const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(trimmed)
    if (rangeM) {
      const a = Number(rangeM[1])
      const b = Number(rangeM[2])
      if (Number.isFinite(a) && Number.isFinite(b)) {
        out.push([Math.min(a, b), Math.max(a, b)])
      }
      continue
    }
    const singleM = /^(\d+)$/.exec(trimmed)
    if (singleM) {
      const n = Number(singleM[1])
      if (Number.isFinite(n)) out.push([n, n])
    }
  }
  return out
}

function turnInIntervals(turnNum, intervals) {
  if (!Number.isFinite(turnNum) || intervals.length === 0) return false
  for (const [lo, hi] of intervals) {
    if (turnNum >= lo && turnNum <= hi) return true
  }
  return false
}

function inferMergedTurnsRange(blocks) {
  const nums = []
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (Number.isFinite(Number(b?.fromTurn)) && Number(b.fromTurn) > 0) nums.push(Number(b.fromTurn))
    if (Number.isFinite(Number(b?.toTurn)) && Number(b.toTurn) > 0) nums.push(Number(b.toTurn))
    for (const [lo, hi] of parseTurnsIntervals(b?.turns)) {
      nums.push(lo, hi)
    }
  }
  if (nums.length === 0) return ''
  const minT = Math.min(...nums)
  const maxT = Math.max(...nums)
  return minT === maxT ? `${minT}` : `${minT}..${maxT}`
}

/**
 * 1.1 Adapt an `@auto` L0 span summary into high-density `req: ... | done: ...`
 * with zero stale `| open:` tails and zero dead staging filename leaks.
 * Never appends `facetLine` (`[M:...]`), leaving single-point facet rendering to `handoff-builder.mjs`.
 */
export function adaptL0SpanSummary({
  rawSummary = '',
  spanTurns = [],
  isCustomSummary = false,
  deadFileBasenames = null,
  maxChars = undefined,
} = {}) {
  if (isCustomSummary === true) return rawSummary
  const raw = String(rawSummary ?? '').trim()
  if (!raw) return rawSummary

  // v3.7/v3.8.2 Main-Model Origin Protection: NEVER rewrite `origin:main`, `origin:mixed`, or `[Main]` summaries
  // (except historical pre-fix mis-tagged `origin:main` blocks whose body is purely `@auto` without `[Main]`)!
  const recoveredMistaggedAuto = isMistaggedAutoWithMainHeader(raw)
  if ((MAIN_ORIGIN_MARKER_RE.test(raw) || /\[Main\]/.test(raw)) && !recoveredMistaggedAuto) {
    const deadSet = normalizeDeadSet(deadFileBasenames)
    const cleanedMain = deadSet.size > 0 ? scrubDeadBasenamesFromText(raw, deadSet) : raw
    const effectiveMainMax = (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0)
      ? maxChars
      : Infinity
    if (cleanedMain.length <= effectiveMainMax) return cleanedMain
    const leadPrefixM = /^((?:\[Compact[^\]]*\]\s*)+)/i.exec(cleanedMain)
    const headPrefix = leadPrefixM ? leadPrefixM[1].trim() : ''
    const afterPrefix = leadPrefixM ? cleanedMain.slice(leadPrefixM[0].length) : cleanedMain
    const mainRecallTags = [
      ...new Set((afterPrefix.match(RECALL_TAG_RE) || []).map((t) => t.trim()).filter(Boolean)),
    ]
    const tailRecall = mainRecallTags.join(' ')
    const mainBody = afterPrefix.replace(RECALL_TAG_RE, '').trim()
    const fixedOverhead = (headPrefix ? headPrefix.length + 1 : 0) + (tailRecall ? tailRecall.length + 1 : 0)
    const bodyBudget = Math.max(64, effectiveMainMax - fixedOverhead)
    const clippedBody = safeClip(mainBody, bodyBudget)
    return [headPrefix, clippedBody, tailRecall].filter(Boolean).join(' ')
  }

  const turns = Array.isArray(spanTurns) ? spanTurns : []
  const hasAutoFields = AUTO_FIELD_MARKER_RE.test(raw)
  const prefixMatch = AUTO_PREFIX_RE.exec(raw)
  const startsWithAutoPrefix = Boolean(prefixMatch)
  const alreadyAdapted = /\b(?:req|done)\s*:/i.test(raw) && !hasAutoFields

  if (alreadyAdapted) {
    const deadSet = normalizeDeadSet(deadFileBasenames)
    return deadSet.size > 0 ? scrubDeadBasenamesFromText(raw, deadSet) : raw
  }

  // Passthrough for custom / non-@auto summaries (preserves T-3 / T-4 custom summaryBlocks 100%)
  if (!hasAutoFields && !(startsWithAutoPrefix && (turns.length > 0 || /^\[Auto\s+T/i.test(raw)))) {
    return rawSummary
  }

  const deadSet = normalizeDeadSet(deadFileBasenames)
  const fallbackStagingCheck = deadFileBasenames === null

  const rawPrefix = prefixMatch ? prefixMatch[1].trim() : ''
  const prefix = /^\[Compact\b/i.test(rawPrefix)
    ? (recoveredMistaggedAuto ? rawPrefix.replace(/\borigin:main\b/i, 'origin:auto') : rawPrefix)
    : ''
  const withoutPrefix = (prefixMatch ? raw.slice(prefixMatch[0].length) : raw)
    .replace(/^(?:\[(?:Compact\b|Auto\s+T)[^\]]*\]\s*)+/i, '')
  const recallTags = [
    ...new Set((withoutPrefix.match(RECALL_TAG_RE) || []).map((t) => t.trim()).filter(Boolean)),
  ]
  const recallSuffix = recallTags.join(' ')
  const rawBody = withoutPrefix.replace(RECALL_TAG_RE, '').trim()

  const legacy = parseLegacyAutoFields(rawBody)

  // --- Synthesize `req:` (<= 600 chars) ---
  const L0_REQ_MAX_CHARS = 600
  const reqCandidates = []
  const reqSeen = new Set()
  const addReqCandidate = (rawText, priority = 0) => {
    let cleaned = stripMarkdownDecorators(stripFencedCodeBlocks(unwrapUserRequest(rawText), { mode: 'collapse' }))
    if (deadSet.size > 0) cleaned = scrubDeadBasenamesFromText(cleaned, deadSet)
    if (
      !cleaned
      || !hasLexicalContent(cleaned)
      || isSystemOrCompactNoise(cleaned)
      || isPureFillerText(cleaned)
      || isBanterText(cleaned)
      || isPoliteSocialRhetoricalQuestion(cleaned)
    ) return
    const isChitchat = CHITCHAT_USER_LINE_RE.test(cleaned) && !SUBSTANTIVE_TASK_HINT_RE.test(cleaned)
    const effectivePrio = isChitchat ? 0 : priority
    const key = normalizeOverlapKey(cleaned)
    if (!key || key.length < 2 || reqSeen.has(key)) return
    reqSeen.add(key)
    reqCandidates.push({ text: cleaned, priority: effectivePrio, order: reqCandidates.length })
  }

  for (const t of turns) {
    const uRaw = stripFencedCodeBlocks(unwrapUserRequest(t?.user || ''), { mode: 'collapse' })
    if (!uRaw) continue
    const taskNotifBody = /<task-notification>([\s\S]*?)<\/task-notification>/i.exec(uRaw)?.[1] || ''
    const taskNotifId = taskNotifBody
      ? (
          /pipeline_id:\s*(p-[a-z0-9-]+)/i.exec(taskNotifBody)?.[1]
          || /<task-id>([^<\s\r\n]+)<\/task-id>/i.exec(taskNotifBody)?.[1]
          || /job[_\s-]*id:\s*([^\s<\r\n]+)/i.exec(taskNotifBody)?.[1]
          || 'task'
        )
      : ''
    const bgWakeM = /background job\s+([^\s(]+)(?:\s*\([^)]*?pipeline\s+(p-[a-z0-9-]+)\))?.*?finished/i.exec(uRaw)
      || /pipeline_id:\s*(p-[a-z0-9-]+)/i.exec(uRaw)
    const wakeId = bgWakeM
      ? (bgWakeM[2] || bgWakeM[1])
      : taskNotifId
    if (wakeId) {
      addReqCandidate(`[派发唤醒 ${wakeId}]`, 2)
    }
    const cleanedURaw = uRaw.replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, '').trim()
    const lines = cleanedURaw
      .split(/\r?\n/)
      .map((l) => stripMarkdownDecorators(l))
      .filter(
        (l) => l
          && !isSystemOrCompactNoise(l)
          && !isPureFillerText(l)
          && !isBanterText(l)
          && !isPoliteSocialRhetoricalQuestion(l)
          && !/^(?:pipeline|files|ids|fails|status|full_in_detail|pipeline_id|next)\s*:/i.test(l)
          && !/^background job\s+[^\s(]+.*?finished\b/i.test(l)
          && !/^\[task#\d+\]/i.test(l),
      )
    if (lines.length === 0) continue
    const picked = lines.find((l) => IMPERATIVE_OR_RULE_RE.test(l) || SUBSTANTIVE_TASK_HINT_RE.test(l)) || lines[0]
    const turnHasTools = Array.isArray(t?.toolRecords) && t.toolRecords.length > 0
    const hasTaskHint = SUBSTANTIVE_TASK_HINT_RE.test(picked)
    let prio = CORE_PRIORITY_RULE_RE.test(picked)
      ? 4
      : (IMPERATIVE_OR_RULE_RE.test(picked) ? 3 : (hasTaskHint ? 2 : 1))
    if (turnHasTools && prio >= 2) prio += 1
    addReqCandidate(picked, prio)
  }

  if (reqCandidates.length === 0) {
    for (const part of [...legacy.askParts, ...legacy.fixParts]) {
      for (const piece of part.split(/\s*;\s*/)) addReqCandidate(piece, 2)
    }
  }
  if (reqCandidates.length === 0 && legacy.otherParts.length > 0) {
    for (const part of legacy.otherParts) addReqCandidate(part, 1)
  }

  const substantiveReqs = reqCandidates.filter((c) => c.priority >= 2)
  const reqPool = substantiveReqs.length > 0 ? substantiveReqs : reqCandidates.filter((c) => c.priority > 0)
  const activeReqPool = reqPool.length > 0 ? reqPool : reqCandidates

  let selectedReqs = []
  if (activeReqPool.length <= 3) {
    selectedReqs = activeReqPool
  } else {
    // Pick up to 3 distinct high-signal intents: earliest substantive, highest-priority middle rule/task, and latest substantive
    const first = activeReqPool[0]
    const last = activeReqPool[activeReqPool.length - 1]
    const middleHigh = activeReqPool
      .slice(1, -1)
      .sort((a, b) => (b.priority - a.priority) || (b.order - a.order))[0]
    selectedReqs = [first, middleHigh, last].filter(Boolean)
    selectedReqs.sort((a, b) => a.order - b.order)
  }

  const reqBudget = L0_REQ_MAX_CHARS
  const perReqLimit = selectedReqs.length >= 3
    ? Math.floor(reqBudget * 0.35)
    : (selectedReqs.length === 2 ? Math.floor(reqBudget * 0.50) : L0_REQ_MAX_CHARS)
  let reqText = selectedReqs
    .map((item) => safeClip(item.text, perReqLimit))
    .filter(Boolean)
    .join(' ; ')
  reqText = safeClip(reqText, L0_REQ_MAX_CHARS)

  // --- Synthesize `done:` (<= 480 chars default via maxChars) ---
  const highSignalDone = []
  const highSignalSeen = new Set()
  const fallbackAsstLines = []
  const modifiedBasenames = []
  const modifiedSeen = new Set()
  let latestTestPassDigest = ''

  const pushHighSignal = (seg, toolBacked = false) => {
    let cleaned = stripMarkdownDecorators(seg)
    if (deadSet.size > 0) cleaned = scrubDeadBasenamesFromText(cleaned, deadSet)
    if (!cleaned || cleaned.length < 6 || !hasLexicalContent(cleaned)) return
    if (isSystemOrCompactNoise(cleaned) || DONE_HEADING_OR_INTRO_RE.test(cleaned) || DONE_CHITCHAT_NOISE_RE.test(cleaned)) return
    if (isBanterText(cleaned) || isAssistantQuestionSentence(cleaned) || isPoliteSocialRhetoricalQuestion(cleaned)) return
    const key = normalizeOverlapKey(cleaned)
    if (!key || highSignalSeen.has(key)) return
    highSignalSeen.add(key)
    const milestoneBoost = DONE_MILESTONE_BOOST_RE.test(cleaned) ? 2 : 0
    const score = (toolBacked ? 3 : 0) + milestoneBoost
    highSignalDone.push({ text: cleaned, toolBacked, score, order: highSignalDone.length })
  }

  for (const t of turns) {
    const recs = Array.isArray(t?.toolRecords) ? t.toolRecords : []
    const turnHasTools = recs.length > 0
    const cleanedAsst = cleanAssistantProse(t?.assistant || '')
    if (cleanedAsst) {
      const asstLines = cleanedAsst.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      for (const rawLine of asstLines) {
        // Skip Markdown table rows (`| col1 | col2 |`) so comparison cells are never split into fragments
        if (/^\s*\|/.test(rawLine) || (rawLine.includes(' | ') && /\|.*\|/.test(rawLine))) continue
        if (isSystemOrCompactNoise(rawLine) || isBanterText(rawLine) || DONE_HEADING_OR_INTRO_RE.test(stripMarkdownDecorators(rawLine))) continue
        // Split sentences so trailing rhetorical questions on the same line are stripped
        const sentences = rawLine
          .split(/(?<=[。！!?？])\s*/)
          .map((s) => s.trim())
          .filter(Boolean)
        const declarativeSegs = sentences.filter(
          (seg) => hasLexicalContent(seg)
            && !isSystemOrCompactNoise(seg)
            && !isAssistantQuestionSentence(seg)
            && !isPoliteSocialRhetoricalQuestion(seg)
            && !isBanterText(seg)
            && !DONE_HEADING_OR_INTRO_RE.test(stripMarkdownDecorators(seg))
            && !DONE_CHITCHAT_NOISE_RE.test(seg),
        )
        if (declarativeSegs.length === 0) continue
        const joinedDeclarative = stripMarkdownDecorators(declarativeSegs.join(' '))
        if (!joinedDeclarative || joinedDeclarative.length < 6 || !hasLexicalContent(joinedDeclarative)) continue
        if (DONE_HEADING_OR_INTRO_RE.test(joinedDeclarative) || DONE_CHITCHAT_NOISE_RE.test(joinedDeclarative)) continue
        if (HIGH_SIGNAL_DONE_RE.test(joinedDeclarative)) {
          pushHighSignal(joinedDeclarative, turnHasTools)
        } else if (turnHasTools || !DONE_CHITCHAT_NOISE_RE.test(joinedDeclarative)) {
          fallbackAsstLines.push({ text: joinedDeclarative, toolBacked: turnHasTools })
        }
      }
    }

    for (const rec of recs) {
      if (!rec || typeof rec !== 'object' || rec.isError) continue
      const lowerRaw = String(rec.rawName || rec.name || '').trim().toLowerCase()
      const lowerDsh = String(rec.dshName || '').trim().toLowerCase()
      if (WRITE_TOOL_NAMES.has(lowerRaw) || WRITE_TOOL_NAMES.has(lowerDsh)) {
        const fp = extractFilePathFromToolArgs(rec.rawArgs || rec.args)
        if (fp && !fp.startsWith('\\\\') && !isDeadPathOrName(fp, deadSet, fallbackStagingCheck)) {
          const base = getBasename(fp)
          const key = base.toLowerCase()
          if (base && !modifiedSeen.has(key)) {
            modifiedSeen.add(key)
            modifiedBasenames.push(base)
          }
        }
      }
      const isCmd = CMD_TOOL_NAMES.has(lowerRaw)
        || CMD_TOOL_NAMES.has(lowerDsh)
        || (lowerRaw === 'call_mcp_tool' && String(rec.rawArgs?.ToolName || rec.args?.ToolName || '').trim().toLowerCase() === 'relay_dispatch')
      if (isCmd) {
        const resText = String(rec.resultDigest || rec.resultSnippet || '')
        const passDigest = extractPassedTestDigest(resText)
        if (passDigest) latestTestPassDigest = passDigest
      }
    }
  }

  const L0_DONE_MAX_CHARS = (typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0)
    ? Math.max(240, maxChars)
    : 1200
  const doneParts = []
  if (highSignalDone.length > 0) {
    // Select up to 2 highest-signal completion milestones in chronological order
    let pickedDone
    if (highSignalDone.length <= 2) {
      pickedDone = highSignalDone
    } else {
      const ranked = [...highSignalDone].sort((a, b) => (b.score - a.score) || (b.order - a.order))
      const topTwo = ranked.slice(0, 2).sort((a, b) => a.order - b.order)
      pickedDone = topTwo
    }
    const dedupedPicked = []
    const seenPicked = new Set()
    for (const item of pickedDone) {
      if (!item?.text || seenPicked.has(item.text)) continue
      seenPicked.add(item.text)
      dedupedPicked.push(item.text)
    }
    for (const d of dedupedPicked) doneParts.push(safeClip(d, dedupedPicked.length > 1 ? 520 : 950))
  } else if (fallbackAsstLines.length > 0) {
    const toolBackedFb = fallbackAsstLines.filter((d) => d.toolBacked)
    const fbPool = toolBackedFb.length > 0 ? toolBackedFb : fallbackAsstLines
    let lastDecl = fbPool[fbPool.length - 1].text
    if (deadSet.size > 0) lastDecl = scrubDeadBasenamesFromText(lastDecl, deadSet)
    if (lastDecl) doneParts.push(safeClip(lastDecl, 800))
  } else if (legacy.conclParts.length > 0) {
    for (const c of legacy.conclParts.slice(-2)) {
      let cleaned = stripMarkdownDecorators(cleanSummaryLine(c))
      if (deadSet.size > 0) cleaned = scrubDeadBasenamesFromText(cleaned, deadSet)
      if (cleaned && !isAssistantQuestionSentence(cleaned) && !isBanterText(cleaned) && !isSystemOrCompactNoise(cleaned)) {
        doneParts.push(safeClip(cleaned, 800))
      }
    }
  }

  // v3.7 Anchor-First L0 doneText (<= 480 chars): lock `修改 <files>` & `验证 <pass>` suffix FIRST so prose never pushes anchors off!
  let proseText = doneParts.filter(Boolean).join('；')
  if (deadSet.size > 0) proseText = scrubDeadBasenamesFromText(proseText, deadSet)

  const buildLockedSuffix = (visibleProse) => {
    const lower = String(visibleProse || '').toLowerCase()
    const parts = []
    const missingFiles = modifiedBasenames.filter((f) => !lower.includes(f.toLowerCase()))
    if (missingFiles.length > 0) {
      parts.push(`修改 ${missingFiles.slice(0, 4).join(', ')}`)
    }
    if (latestTestPassDigest && !lower.includes(latestTestPassDigest.toLowerCase())) {
      parts.push(`验证 ${latestTestPassDigest}`)
    }
    let sfx = parts.join('；')
    if (deadSet.size > 0 && sfx) sfx = scrubDeadBasenamesFromText(sfx, deadSet)
    return sfx
  }

  let suffixText = buildLockedSuffix(proseText)
  let doneText = ''
  if (!proseText) {
    doneText = safeClip(suffixText, L0_DONE_MAX_CHARS)
  } else if (!suffixText && proseText.length <= L0_DONE_MAX_CHARS) {
    doneText = proseText
  } else {
    const sep = '；'
    // First pass: clip prose reserving space for suffix, then recompute suffix in case clipping dropped an inline file/pass mention
    const reserve1 = suffixText ? Math.min(suffixText.length, 220) + sep.length : 0
    let clippedProse = safeClip(proseText, Math.max(24, L0_DONE_MAX_CHARS - reserve1))
    suffixText = buildLockedSuffix(clippedProse)
    if (suffixText) {
      const lockedSuffix = safeClip(suffixText, Math.min(suffixText.length, 220))
      const finalProseBudget = L0_DONE_MAX_CHARS - lockedSuffix.length - sep.length
      if (finalProseBudget >= 24) {
        clippedProse = safeClip(proseText, finalProseBudget)
        doneText = `${clippedProse}${sep}${lockedSuffix}`
      } else {
        doneText = safeClip(lockedSuffix, L0_DONE_MAX_CHARS)
      }
    } else {
      doneText = clippedProse
    }
  }

  let newBody = ''
  if (reqText && doneText) {
    newBody = `req: ${reqText} | done: ${doneText}`
  } else if (reqText) {
    newBody = `req: ${reqText}`
  } else if (doneText) {
    newBody = `done: ${doneText}`
  } else {
    // Safety fallback: keep legacy non-open text rather than returning empty body
    const fallbackJoined = [...legacy.askParts, ...legacy.fixParts, ...legacy.conclParts, ...legacy.otherParts]
      .map((p) => cleanSummaryLine(p))
      .filter(Boolean)
      .join(' ; ')
    newBody = deadSet.size > 0 ? scrubDeadBasenamesFromText(fallbackJoined, deadSet) : fallbackJoined
  }

  if (!newBody) {
    return rawSummary
  }

  return [prefix, newBody, recallSuffix].filter(Boolean).join(' ')
}

/**
 * 1.3 Purify standing corrections & architectural constraints:
 * - Drops pure questions/rhetorical queries lacking explicit imperative/rule words
 * - Drops cross-session banter quotes & pure conversational filler / one-off triggers
 * - Deduplicates against visible L0 summary text while enforcing a `minKeep` floor
 */
export function purifyStandingCorrections(
  rawCorrections = [],
  turns = [],
  { visibleL0Text = '', minKeep = 3, maxKeep = 10 } = {},
) {
  const coreRuleOut = []
  const otherImperativeOut = []
  const anchorOut = []
  const fallbackOut = []
  const compactFallbackOut = []
  const seen = new Set()

  const ingestLine = (rawItem) => {
    const rawPre = stripFencedCodeBlocks(stripInjectedSystemBlocks(rawItem), { mode: 'drop' })
    const raw = String(rawPre ?? '').trim()
    if (!raw || raw === '<compacted-summary>' || raw === '</compacted-summary>') return
    if (isSystemOrCompactNoise(raw)) return
    const isCompactLine = /^\[(?:Compact|Epoch\s+L1)[^\]]*\]/i.test(raw)
    let stripped = raw
      .replace(/^\[(?:Compact|Epoch\s+L1)[^\]]*\]\s*/i, '')
      .replace(/\[recall:\s*[^\]]+\]/gi, '')
      .replace(/\s*\|\s*open\s*:[\s\S]*$/i, '')
      .replace(/^fix\s*:\s*/i, '')
      .trim()
    if (!stripped) return
    if (isSystemOrCompactNoise(stripped)) return
    if (isPureFillerText(stripped)) return
    if (isBanterText(stripped)) return
    if (isPoliteSocialRhetoricalQuestion(stripped)) return
    if (isPureQuestionWithoutRule(stripped)) return

    const normKey = stripped.toLowerCase()
    if (seen.has(normKey)) return

    if (isCompactLine) {
      seen.add(normKey)
      compactFallbackOut.push(stripped)
      return
    }

    const hasCorePriority = CORE_PRIORITY_RULE_RE.test(stripped)
    const hasImperative = hasCorePriority || IMPERATIVE_OR_RULE_RE.test(stripped)
    const hasStrongSignal = hasImperative || STRONG_CONSTRAINT_OR_ANCHOR_RE.test(stripped)
    if (!hasStrongSignal && stripped.length < 14) return

    seen.add(normKey)
    const cleanOut = raw.replace(/\s*\|\s*open\s*:[\s\S]*$/i, '').trim()
    const clippedOut = cleanOut.length > 2000 ? safeClip(cleanOut, 2000) : cleanOut
    if (hasCorePriority) {
      coreRuleOut.push(clippedOut)
    } else if (hasImperative) {
      otherImperativeOut.push(clippedOut)
    } else if (hasStrongSignal) {
      anchorOut.push(clippedOut)
    } else {
      fallbackOut.push(clippedOut)
    }
  }

  if (Array.isArray(turns) && turns.length > 0) {
    for (const t of turns) {
      const uText = stripFencedCodeBlocks(unwrapUserRequest(t?.user || ''), { mode: 'collapse' })
      if (!uText) continue
      for (const line of uText.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed || trimmed === '[code]' || isSystemOrCompactNoise(trimmed) || isPureFillerText(trimmed) || isBanterText(trimmed)) continue
        if (isPoliteSocialRhetoricalQuestion(trimmed) || isPureQuestionWithoutRule(trimmed)) continue
        if (IMPERATIVE_OR_RULE_RE.test(trimmed) || STRONG_CONSTRAINT_OR_ANCHOR_RE.test(trimmed)) {
          ingestLine(trimmed.length > 2000 ? safeClip(trimmed, 2000) : trimmed)
        }
      }
    }
  }

  if (Array.isArray(rawCorrections)) {
    for (const item of rawCorrections) ingestLine(item)
  }

  let cleanPool
  if (coreRuleOut.length > 0 || otherImperativeOut.length > 0 || anchorOut.length > 0) {
    cleanPool = [
      ...otherImperativeOut,
      ...anchorOut,
      ...coreRuleOut,
    ]
  } else if (fallbackOut.length > 0) {
    cleanPool = fallbackOut
  } else {
    cleanPool = compactFallbackOut
  }

  if (cleanPool.length === 0) return []

  const effectiveMax = Math.max(1, Number(maxKeep) || 10)
  const effectiveMin = Math.max(0, Number(minKeep) || 0)
  const visibleStr = String(visibleL0Text ?? '').trim()

  if (!visibleStr) {
    return cleanPool.slice(-effectiveMax)
  }

  const normVisible = normalizeOverlapKey(visibleStr)
  const notInVisibleL0 = []
  const inVisibleL0 = []

  for (const item of cleanPool) {
    const stripped = item
      .replace(/^\[(?:Compact|Epoch\s+L1)[^\]]*\]\s*/i, '')
      .replace(/^fix\s*:\s*/i, '')
      .trim()
    if (CORE_BAN_OR_RULE_RE.test(stripped)) {
      notInVisibleL0.push(item)
      continue
    }
    const normItem = normalizeOverlapKey(stripped)
    const probe = normItem.length > 24 ? normItem.slice(0, 24) : normItem
    const alreadyVisible = Boolean(probe && probe.length >= 8 && normVisible.includes(probe))
    if (alreadyVisible) {
      inVisibleL0.push(item)
    } else {
      notInVisibleL0.push(item)
    }
  }

  const floorCount = Math.min(effectiveMin, cleanPool.length)
  const selected = [...notInVisibleL0]
  if (selected.length < floorCount) {
    for (let i = inVisibleL0.length - 1; i >= 0; i--) {
      selected.push(inVisibleL0[i])
      if (selected.length >= floorCount) break
    }
  }

  return selected.slice(-effectiveMax)
}

/**
 * 1.2 Synthesize a high-signal `[Epoch L1]` block from coalesced `oldHeadBlocks`:
 * - Renders only non-empty buckets (`## 决定与纠正`, `## 锚点`, `## 经过`); NEVER outputs `（无）`
 * - Filters `deadFileBasenames` across `## 锚点` and `## 经过`
 * - Strictly preserves `[Epoch L1 turns:... topics:...]` header and full `mergedAnchorTags` footer
 */
export function adaptL1EpochBlock({
  oldHeadBlocks = [],
  allTurns = [],
  mergedTurnsRange = '',
  mergedApproxTokensTag = '',
  mergedTopics = [],
  mergedAnchorTags = [],
  deadFileBasenames = null,
  maxChars = 32000,
} = {}) {
  const blocks = Array.isArray(oldHeadBlocks) ? oldHeadBlocks : []
  const turnsList = Array.isArray(allTurns) ? allTurns : []
  const deadSet = normalizeDeadSet(deadFileBasenames)
  const fallbackStagingCheck = deadFileBasenames === null

  const effectiveTurnsRange = String(mergedTurnsRange || '').trim() || inferMergedTurnsRange(blocks)
  const cleanTokTag = String(mergedApproxTokensTag || '').trim().replace(/^tok:/i, '')
  const topicsList = (Array.isArray(mergedTopics) && mergedTopics.length > 0
    ? mergedTopics
    : blocks.flatMap((b) => (Array.isArray(b?.topics) ? b.topics : [])))
    .map((t) => String(t || '').trim())
    .filter(Boolean)
  const dedupedTopics = [...new Set(topicsList)].slice(0, 3)

  const header = `[Epoch L1${effectiveTurnsRange ? ` turns:${effectiveTurnsRange}` : ''}${cleanTokTag ? ` tok:${cleanTokTag}` : ''}${dedupedTopics.length ? ` topics:${dedupedTopics.join(',')}` : ''}]`

  const rawAnchors = Array.isArray(mergedAnchorTags) && mergedAnchorTags.length > 0
    ? mergedAnchorTags
    : blocks.flatMap((b) => [
        ...(Array.isArray(b?.recallTags) ? b.recallTags : []),
        ...(b?.recallTag ? [b.recallTag] : []),
      ])
  const uniqueAnchors = [
    ...new Set(rawAnchors.map((t) => String(t || '').trim()).filter(Boolean)),
  ]
  const anchorFooter = uniqueAnchors.join(' ')

  // 1. Collect turns belonging to this epoch
  const epochIntervals = []
  const mainCoveredEpochIntervals = []
  let allBlocksAreMain = blocks.length > 0
  for (const b of blocks) {
    const bIntervals = (Number.isFinite(Number(b?.fromTurn)) && Number.isFinite(Number(b?.toTurn)))
      ? [[Number(b.fromTurn), Number(b.toTurn)]]
      : parseTurnsIntervals(b?.turns)
    epochIntervals.push(...bIntervals)
    const rawBlockText = String(b?.text || b?.summary || '')
    const parsedOrigin = b?.origin ? String(b.origin).toLowerCase() : parseBlockOrigin(rawBlockText)
    const isMainBlock = parsedOrigin === 'main' && !isMistaggedAutoWithMainHeader(rawBlockText)
    if (isMainBlock) {
      mainCoveredEpochIntervals.push(...bIntervals)
    } else {
      allBlocksAreMain = false
    }
  }
  if (epochIntervals.length === 0 && effectiveTurnsRange) {
    epochIntervals.push(...parseTurnsIntervals(effectiveTurnsRange))
  }
  const epochTurns = epochIntervals.length > 0
    ? turnsList.filter((t) => turnInIntervals(Number(t?.turn), epochIntervals))
    : turnsList
  const uncoveredEpochTurns = allBlocksAreMain
    ? []
    : (mainCoveredEpochIntervals.length > 0
        ? epochTurns.filter((t) => !turnInIntervals(Number(t?.turn), mainCoveredEpochIntervals))
        : epochTurns)

  // 2. Bucket: `## 决定与纠正` (v3.8.2: maxKeep=8, <= 2000 chars per decision; v3.8.3: omit for origin:main-covered turns)
  const decisions = (allBlocksAreMain || uncoveredEpochTurns.length === 0)
    ? []
    : purifyStandingCorrections([], uncoveredEpochTurns, { visibleL0Text: '', minKeep: 3, maxKeep: 8 })
        .map((d) => (deadSet.size > 0 ? scrubDeadBasenamesFromText(d, deadSet) : d))
        .filter(Boolean)
        .map((d) => `- ${safeClip(d, 2000)}`)

  // 3. Bucket: `## 锚点` (filtered strictly against deadFileBasenames)
  const fileTurnsMap = new Map()
  const symFreq = new Map()
  const ancFreq = new Map()

  for (const b of blocks) {
    const facets = b?.facets
    if (!facets || typeof facets !== 'object') continue
    if (facets.m && typeof facets.m === 'object') {
      for (const [shortPath, tArr] of Object.entries(facets.m)) {
        const cleanFile = String(shortPath || '').trim()
        if (!cleanFile || isDeadPathOrName(cleanFile, deadSet, fallbackStagingCheck)) continue
        const key = cleanFile.toLowerCase()
        let entry = fileTurnsMap.get(key)
        if (!entry) {
          entry = { display: cleanFile, turns: new Set(), count: 0 }
          fileTurnsMap.set(key, entry)
        }
        const nums = Array.isArray(tArr) ? tArr.map(Number).filter((n) => Number.isFinite(n) && n > 0) : []
        if (nums.length > 0) {
          for (const n of nums) entry.turns.add(n)
          entry.count += nums.length
        } else {
          entry.count += 1
        }
      }
    }
    if (Array.isArray(facets.sym)) {
      for (const s of facets.sym) {
        const cleanSym = String(s || '').trim()
        if (!cleanSym || isDeadPathOrName(cleanSym, deadSet, fallbackStagingCheck)) continue
        symFreq.set(cleanSym, (symFreq.get(cleanSym) || 0) + 1)
      }
    }
    if (Array.isArray(facets.anc)) {
      for (const a of facets.anc) {
        const cleanAnc = String(a || '').trim()
        if (!cleanAnc || isDeadPathOrName(cleanAnc, deadSet, fallbackStagingCheck)) continue
        ancFreq.set(cleanAnc, (ancFreq.get(cleanAnc) || 0) + 1)
      }
    }
  }

  const topFiles = [...fileTurnsMap.values()]
    .sort((a, b) => (b.count - a.count) || (Math.max(0, ...b.turns) - Math.max(0, ...a.turns)))
    .slice(0, 6)
    .map((entry) => {
      const sortedTurns = [...entry.turns].sort((a, b) => a - b)
      const turnsTag = sortedTurns.length > 0 ? `@${sortedTurns.slice(-3).join(',')}` : ''
      return `${entry.display}${turnsTag}`
    })
  const topSyms = [...symFreq.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([sym]) => sym)
  const topAncs = [...ancFreq.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([anc]) => anc)

  const anchorLines = []
  if (topFiles.length > 0) anchorLines.push(`- 修改文件: ${topFiles.join(', ')}`)
  if (topSyms.length > 0) anchorLines.push(`- 核心符号: ${topSyms.join(', ')}`)
  if (topAncs.length > 0) anchorLines.push(`- 关键锚点: ${topAncs.join(', ')}`)

  // 4. Bucket: `## 经过` (adapt per-block line length to `blocks.length` so ALL stages fit inside `[Epoch L1]`,
  //    with unclipped core module/filename prefix tag on every `[T...]` line)
  const GENERIC_DIR_SEGMENTS = new Set([
    'c:', 'd:', 'e:', 'users', 'user', 'desktop', 'workspace', 'projects', 'src', 'lib', 'scripts', 'test', 'tests',
    'app', 'dist', 'build', 'config', 'plugins', 'antigravity', 'brain', 'scratch', '.gemini', '.dsh',
    'sessions', 'handoffs', 'logs', '.system_generated', 'steps', 'tasks', 'tmp', 'temp',
  ])
  const GENERIC_TOPICS = new Set(['agy-400k', 'general', 'auto', 'misc', 'compact', 'session', 'init'])

  const extractModuleLabelFromPath = (rawPath) => {
    const clean = String(rawPath || '').replace(/^["']+|["']+$/g, '').trim()
    if (!clean || isDeadPathOrName(clean, deadSet, fallbackStagingCheck)) return ''
    const segs = clean.replace(/\\/g, '/').split('/').filter(Boolean)
    if (segs.length === 0) return ''
    const base = segs[segs.length - 1]
    for (let i = segs.length - 2; i >= 0; i--) {
      const seg = segs[i]
      const low = seg.toLowerCase()
      if (!seg || seg.startsWith('.') || GENERIC_DIR_SEGMENTS.has(low) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(seg)) {
        continue
      }
      if (/^[A-Za-z0-9._-]{2,28}$/.test(seg)) {
        return seg
      }
    }
    return base.length <= 28 ? base : safeClip(base, 28)
  }

  const pickBlockModuleTag = (b, bTurns) => {
    const counts = new Map()
    const bump = (label, weight) => {
      const clean = String(label || '').trim()
      if (!clean || isDeadPathOrName(clean, deadSet, fallbackStagingCheck)) return
      const key = clean.toLowerCase()
      const cur = counts.get(key)
      if (cur) cur.score += weight
      else counts.set(key, { display: clean, score: weight })
    }
    if (b?.facets?.m && typeof b.facets.m === 'object') {
      for (const [shortPath, tArr] of Object.entries(b.facets.m)) {
        const w = Array.isArray(tArr) && tArr.length > 0 ? tArr.length * 3 : 3
        bump(extractModuleLabelFromPath(shortPath), w)
      }
    }
    for (const t of bTurns) {
      for (const rec of Array.isArray(t?.toolRecords) ? t.toolRecords : []) {
        if (!rec || typeof rec !== 'object' || rec.isError) continue
        const lowerRaw = String(rec.rawName || rec.name || '').trim().toLowerCase()
        const lowerDsh = String(rec.dshName || '').trim().toLowerCase()
        const isWrite = WRITE_TOOL_NAMES.has(lowerRaw) || WRITE_TOOL_NAMES.has(lowerDsh)
        const fp = extractFilePathFromToolArgs(rec.rawArgs || rec.args)
        if (fp) bump(extractModuleLabelFromPath(fp), isWrite ? 3 : 1)
      }
    }
    if (counts.size > 0) {
      const best = [...counts.values()].sort((a, b2) => (b2.score - a.score) || a.display.localeCompare(b2.display))[0]
      return best.display
    }
    const topics = Array.isArray(b?.topics) ? b.topics : []
    const meaningfulTopic = topics.map((x) => String(x || '').trim()).find((x) => x && !GENERIC_TOPICS.has(x.toLowerCase()))
    if (meaningfulTopic) return meaningfulTopic.length <= 24 ? meaningfulTopic : safeClip(meaningfulTopic, 24)
    return ''
  }

  const effectiveMax = Math.max(240, Number(maxChars) || 32000)
  const fixedCost = header.length + (anchorFooter ? anchorFooter.length + 1 : 0) + 2
  const estDecisionsCost = decisions.length > 0 ? ('## 决定与纠正\n'.length + decisions.join('\n').length + 1) : 0
  const estAnchorsCost = anchorLines.length > 0 ? ('## 锚点\n'.length + anchorLines.join('\n').length + 1) : 0
  const estJourneyAvail = Math.max(280, effectiveMax - fixedCost - estDecisionsCost - estAnchorsCost - 12)
  const blockCount = Math.max(1, blocks.length)

  const formatBlockApproxTokensTag = (b) => {
    const rawTag = String(b?.approxTokensTag || '').trim().replace(/^tok:/i, '').trim()
    if (rawTag) {
      const m = /^~?(\d+(?:\.\d+)?k?)$/i.exec(rawTag)
      if (m) return `~${m[1].toLowerCase()}`
    }
    const n = Number(b?.recallableTokens)
    if (Number.isFinite(n) && n > 0) {
      if (n < 1000) {
        const rounded = Math.max(10, Math.round(n / 10) * 10)
        return rounded >= 1000 ? '~1k' : `~${rounded}`
      }
      return `~${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
    }
    return ''
  }

  const isMainOriginBlock = (b, rawBlockText) => {
    const hdrPrefix = (/^((?:\[Compact[^\]]*\]\s*)+)/i.exec(rawBlockText)?.[1] || '')
    const parsed = parseBlockOrigin(rawBlockText)
    if (b?.origin === 'pending' || parsed === 'pending' || /\borigin:pending\b/i.test(hdrPrefix)) return false
    if (b?.origin === 'mixed' || parsed === 'mixed' || /\borigin:mixed\b/i.test(hdrPrefix) || /\[Main(?:\s+turns:[^\]]+)?\]/.test(rawBlockText)) return true
    const mistaggedAuto = isMistaggedAutoWithMainHeader(rawBlockText)
    if (b?.origin === 'main') return !mistaggedAuto
    if (parsed === 'main') return !mistaggedAuto
    if (parsed === 'auto' || b?.origin === 'auto') return false
    if (!rawBlockText) return false
    if (/\borigin:(?:auto|pending)\b/i.test(hdrPrefix)) return false
    const body = rawBlockText.replace(/^(?:\[Compact[^\]]*\]\s*)+/i, '').trim()
    if (AUTO_LEGACY_DIGEST_RE.test(body) || AUTO_FIELD_MARKER_RE.test(body) || ADAPTED_AUTO_BODY_RE.test(body)) return false
    return true
  }

  const nonTombstoneBlockCount = Math.max(
    1,
    blocks.filter((b) => {
      const t = String(b?.text || b?.summary || '')
        .replace(/^(?:\[Compact[^\]]*\]\s*)+/gim, '')
        .replace(RECALL_TAG_RE, '')
        .replace(/\[(?:M|sym|anc):\s*[^\]]+\]/gi, '')
        .trim()
      return Boolean(t) && !MERGED_INTO_PLACEHOLDER_RE.test(t)
    }).length,
  )

  const journeyItems = []
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const b = blocks[bIdx]
    const bTurnsLabel = String(b?.turns || '').trim()
      || (Number.isFinite(Number(b?.fromTurn)) && Number.isFinite(Number(b?.toTurn))
        ? (b.fromTurn === b.toTurn ? `${b.fromTurn}` : `${b.fromTurn}..${b.toTurn}`)
        : '')
    const bIntervals = Number.isFinite(Number(b?.fromTurn)) && Number.isFinite(Number(b?.toTurn))
      ? [[Number(b.fromTurn), Number(b.toTurn)]]
      : parseTurnsIntervals(bTurnsLabel)
    const minTurnOrder = bIntervals.length > 0
      ? Math.min(...bIntervals.map((iv) => iv[0]))
      : (Number(b?.fromTurn) || (bIdx + 1) * 1000)
    const bTurns = bIntervals.length > 0
      ? epochTurns.filter((t) => turnInIntervals(Number(t?.turn), bIntervals))
      : []

    const rawBlockText = String(b?.text || b?.summary || '').trim()
    const isMainOrigin = isMainOriginBlock(b, rawBlockText)
    const moduleTag = pickBlockModuleTag(b, bTurns)
    const bTokTag = formatBlockApproxTokensTag(b)
    const tagPrefix = `${bTurnsLabel ? `[T${bTurnsLabel}${bTokTag ? ` tok:${bTokTag}` : ''}] ` : ''}${moduleTag ? `(${moduleTag}) ` : ''}`
    const linePrefix = `- ${tagPrefix}`

    // v3.8.2 Main-Model Origin Zero-Truncation Direct Passthrough:
    // NEVER clip `origin:main` / `origin:mixed` prose with `perLineContentBudget`, NEVER split by `req:`/`done:`,
    // strip trailing `[M:/sym:/anc:]` facet tails and drop empty `[已并入 turns:...]` tombstones inside Epoch L1!
    if (isMainOrigin && rawBlockText) {
      let mainProse = rawBlockText
        .replace(/^(?:\[Compact[^\]]*\]\s*)+/gim, '')
        .replace(RECALL_TAG_RE, '')
        .replace(/\[(?:M|sym|anc):\s*[^\]]+\]/gi, '')
        .replace(/\s*\r?\n\s*/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim()
      // Strip one or more leading `[已并入 turns:... 主模型摘要]；` prefixes when followed by real prose, or skip pure tombstone lines
      mainProse = mainProse.replace(/^(?:\[已并入\s+turns:[^\]]*主模型摘要\]\s*[；;，,\s]*)+/i, '').trim()
      if (!mainProse || MERGED_INTO_PLACEHOLDER_RE.test(mainProse)) continue
      if (deadSet.size > 0) mainProse = scrubDeadBasenamesFromText(mainProse, deadSet)
      if (!mainProse) continue
      journeyItems.push({
        order: minTurnOrder,
        idx: bIdx,
        isMain: true,
        prefix: linePrefix,
        body: mainProse,
        line: `${linePrefix}${mainProse}`,
      })
      continue
    }

    const perLineContentBudget = Math.min(
      480,
      Math.max(96, Math.min(Math.floor(estJourneyAvail * 0.45), Math.floor(estJourneyAvail / nonTombstoneBlockCount) - 34)),
    )
    const reqClipBudget = Math.max(36, Math.floor(perLineContentBudget * 0.42))
    const doneClipBudget = Math.max(44, perLineContentBudget - reqClipBudget)

    // Re-synthesize pure `@auto` blocks from `bTurns` when available so early spans reflect purified req/done
    const adapted = bTurns.length > 0
      ? adaptL0SpanSummary({
          rawSummary: '[Auto] fix: resynthesize',
          spanTurns: bTurns,
          isCustomSummary: false,
          deadFileBasenames,
        })
      : adaptL0SpanSummary({
          rawSummary: rawBlockText,
          spanTurns: bTurns,
          isCustomSummary: false,
          deadFileBasenames,
        })

    // Strip [Compact ...], [recall: ...], [M:/sym:/anc:...], and any lingering `| open: ...`
    let inner = String(adapted || '')
      .replace(AUTO_PREFIX_RE, '')
      .replace(RECALL_TAG_RE, '')
      .replace(/\[(?:M|sym|anc):\s*[^\]]+\]/gi, '')
      .replace(/\s*\|\s*open\s*:[\s\S]*$/i, '')
      .trim()
    if (deadSet.size > 0) inner = scrubDeadBasenamesFromText(inner, deadSet)
    if (!inner || /^\[Auto\]\s*fix:\s*resynthesize$/i.test(inner)) continue

    const reqM = /\breq\s*:\s*([\s\S]*?)(?=\s*\|\s*done\s*:|$)/i.exec(inner)
    const doneM = /\bdone\s*:\s*([\s\S]*)$/i.exec(inner)
    let formattedStep = ''
    if (reqM && doneM) {
      const rClean = reqM[1].replace(/^\[Auto\]\s*fix:\s*resynthesize\s*;?\s*/i, '').trim()
      const rPart = safeClip(stripConversationalLeadIn(rClean), reqClipBudget)
      const dPart = safeClip(stripConversationalLeadIn(doneM[1].trim()), doneClipBudget)
      formattedStep = rPart && dPart ? `${rPart} -> ${dPart}` : (rPart || dPart)
    } else if (reqM) {
      const rClean = reqM[1].replace(/^\[Auto\]\s*fix:\s*resynthesize\s*;?\s*/i, '').trim()
      formattedStep = safeClip(stripConversationalLeadIn(rClean), reqClipBudget + doneClipBudget)
    } else if (doneM) {
      formattedStep = safeClip(stripConversationalLeadIn(doneM[1].trim()), reqClipBudget + doneClipBudget)
    } else {
      formattedStep = safeClip(stripConversationalLeadIn(inner), reqClipBudget + doneClipBudget)
    }
    if (!formattedStep) continue

    journeyItems.push({
      order: minTurnOrder,
      idx: bIdx,
      isMain: false,
      prefix: linePrefix,
      body: formattedStep,
      line: `${linePrefix}${formattedStep}`,
    })
  }
  journeyItems.sort((a, b) => (a.order - b.order) || (a.idx - b.idx))

  // 5. Assemble only non-empty buckets within `maxChars` while NEVER clipping header or anchorFooter.
  //    For `## 经过`, reserve budget for `origin:main` items FIRST (newest-first so recent stages survive budget pressure),
  //    fill remaining budget with `origin:auto` items (newest-first), never clip inside `- [T...] (module) ` prefix,
  //    and then emit the surviving lines in strict chronological turn order!
  let remaining = Math.max(0, effectiveMax - fixedCost)
  const sections = []

  const appendBucket = (title, lines) => {
    if (!Array.isArray(lines) || lines.length === 0 || remaining < title.length + 12) return
    const kept = []
    let used = title.length
    for (const line of lines) {
      const sep = 1
      if (used + sep + line.length <= remaining) {
        kept.push(line)
        used += sep + line.length
      } else {
        const avail = remaining - used - sep
        if (avail >= 24) {
          kept.push(safeClip(line, avail))
          used += sep + Math.min(line.length, avail)
        }
        break
      }
    }
    if (kept.length > 0) {
      const blockStr = `${title}\n${kept.join('\n')}`
      sections.push(blockStr)
      remaining = Math.max(0, remaining - blockStr.length - 1)
    }
  }

  appendBucket('## 决定与纠正', decisions)
  appendBucket('## 锚点', anchorLines)

  if (journeyItems.length > 0 && remaining >= '## 经过'.length + 12) {
    let journeyAvail = remaining - '## 经过'.length
    const selectedByIdx = new Map()
    const clipDualTrackBody = (body, avail) => {
      const companionIdx = body.indexOf('【陪伴')
      if (avail >= 64 && companionIdx > 0) {
        const engRaw = body.slice(0, companionIdx).replace(/[；;\s]+$/, '').trim()
        const compRaw = body.slice(companionIdx).trim()
        if (engRaw && compRaw) {
          const sepStr = '；'
          const usable = avail - sepStr.length
          const engBudget = Math.max(20, Math.floor(usable * 0.55))
          const compBudget = Math.max(20, usable - engBudget)
          const engClip = safeClip(engRaw, engBudget)
          const compClip = safeClip(compRaw, compBudget)
          if (engClip && compClip) {
            const combined = `${engClip}${sepStr}${compClip}`
            return combined.length <= avail ? combined : safeClip(combined, avail)
          }
        }
      }
      return safeClip(body, avail)
    }
    const allocateJourneyPass = (wantMain) => {
      for (let i = journeyItems.length - 1; i >= 0; i--) {
        const item = journeyItems[i]
        if (Boolean(item.isMain) !== wantMain) continue
        const sep = 1
        if (sep + item.line.length <= journeyAvail) {
          selectedByIdx.set(item.idx, item.line)
          journeyAvail -= (sep + item.line.length)
        } else {
          const bodyAvail = journeyAvail - sep - item.prefix.length
          if (bodyAvail >= 20) {
            const clippedBody = wantMain ? clipDualTrackBody(item.body, bodyAvail) : safeClip(item.body, bodyAvail)
            if (clippedBody) {
              selectedByIdx.set(item.idx, `${item.prefix}${clippedBody}`)
              journeyAvail = 0
            }
          }
          break
        }
      }
    }
    // Pass 1: reserve budget for `origin:main` lines first (newest-first)
    allocateJourneyPass(true)
    // Pass 2: fill remaining budget with `origin:auto` lines (newest-first)
    allocateJourneyPass(false)
    // Emit in strict chronological order (`journeyItems` is already sorted by `order, idx`)
    const orderedJourneyLines = journeyItems
      .filter((item) => selectedByIdx.has(item.idx))
      .map((item) => selectedByIdx.get(item.idx))
    if (orderedJourneyLines.length > 0) {
      const blockStr = `## 经过\n${orderedJourneyLines.join('\n')}`
      sections.push(blockStr)
      remaining = Math.max(0, remaining - blockStr.length - 1)
    }
  }

  const parts = [header, ...sections]
  if (anchorFooter) parts.push(anchorFooter)
  return parts.join('\n')
}
