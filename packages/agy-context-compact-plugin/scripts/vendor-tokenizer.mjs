/**
 * Zero-dependency local tokenizer, anchor classifier, SpanFacetCard extractor,
 * and zoned BM25 + polarity-anchor + 6+2 Co-Retrieval turn search engine
 * for `context-compact` (v2.0 Index Granularity).
 *
 * Strictly zero external or Node-only dependencies (pure ESM).
 */

const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g
const HAS_CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/
const CJK_SEGMENT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+|[^\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g
const TERM_SPLIT_RE = /[\s,?!;()[\]{}<>"'`，。！？、；：（）【】「」『』《》“”‘’]+/
const ASCII_TOKEN_RE = /[a-z0-9_]{3,}/g

// Chinese functional particles used to split natural-language clauses into content chunks.
// Intentionally excludes directional/temporal morphemes like 上/下/前/后/中/时 so technical
// compounds (上下文, 前端, 后端, 中文, 实时, 下载, 上传) remain intact.
const ZH_FUNC_SPLIT_RE = /[的了在是把被给和与或对于着过吗呢啊吧嘛哪啥这那些很都也就又还才再最挺老么]/

// Safe multi-character Chinese discourse/interrogative phrases stripped before bigramming
// to eliminate cross-word noise bigrams (e.g. "前我" from "之前我们").
const ZH_DISCOURSE_SPLIT_RE = /(?:为什么|有没有|实现了|怎么了|之前|之后|我们|咱们|你们|他们|它们|为啥|什么|怎么|怎样|如何|哪些|哪个|哪次|哪场|这个|那个|这些|那些|请问|帮忙|是否|能否|实现|功能)/g

// General Chinese discourse/question stopwords filtered out from query bigrams
const ZH_STOP_CHUNKS = new Set([
  '之前', '之后', '我们', '咱们', '你们', '他们', '它们', '是在', '哪场', '哪个', '哪次', '哪些',
  '会话', '对话', '里面', '时候', '什么', '为什么', '为什', '为啥', '怎么', '怎样', '后来', '最后',
  '最初', '改了', '改成', '改为', '做了', '做完', '提到', '讨论', '总结', '排查', '定位', '记录',
  '这个', '那个', '这些', '那些', '一个', '一种', '具体', '如何', '还是', '但是', '然后', '因为',
  '所以', '以及', '关于', '通过', '对应', '分别', '原来', '原本', '当时', '历史', '项目', '系统',
  '功能', '方案', '原因', '问题', '导致', '解决', '打开', '出现', '记得', '记在', '敲定', '整理',
  '不是', '没有', '不能', '无法', '需要', '可以', '已经', '现在', '上次', '那次', '工作', '请问',
  '帮忙', '查过', '说过', '做过', '改过', '定下', '下来', '是否', '能否', '有没有', '要不', '不要',
  '还要', '顺带', '主要', '实现', '其实', '就是', '也是', '都是', '先后', '一直', '一起', '一下',
  '一些', '一点', '刚才', '目前', '大家', '这边', '那边', '哪里', '哪儿', '干嘛', '干啥', '多少',
  '几个', '上面', '下面', '其中',
])

// Standard English function stopwords & universal JS boilerplate tokens
// (domain words like context/cache/token/plugin/billing are kept and handled by BM25 IDF)
const GENERIC_ASCII_WORDS = new Set([
  'the', 'and', 'for', 'not', 'are', 'was', 'were', 'with', 'this', 'that', 'from', 'have', 'has', 'had',
  'into', 'onto', 'about', 'can', 'will', 'all', 'any', 'but', 'use', 'used', 'using', 'how', 'why', 'what',
  'when', 'where', 'who', 'which', 'then', 'than', 'there', 'here', 'just', 'only', 'also', 'very', 'more',
  'some', 'such', 'does', 'did', 'been', 'being', 'would', 'could', 'should', 'they', 'them', 'their', 'you',
  'your', 'our', 'ours', 'its', 'undefined', 'null', 'true', 'false', 'const', 'let', 'var', 'function',
  'class', 'return', 'import', 'export', 'default', 'async', 'await', 'try', 'catch', 'finally', 'throw',
  'new', 'old', 'get', 'set', 'add', 'del', 'http', 'https',
])

// Anchor classification patterns
const PATH_ANCHOR_RE = /(?:^|[a-z]:)?[\\/][^\\/\s]+|[^\\/\s]+[\\/][^\\/\s]+/i
const FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|cmd|bat|md|json|jsonl|yml|yaml|toml|ini|cfg|conf|xml|html|css|scss|sql|txt|log|vue|svelte|smali|sav|apk|db|zstd)$/i
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])
const HOST_PORT_WITH_PATH_RE = /^(localhost|(?:\d{1,3}\.){3}\d{1,3}|\[::1\]):(\d{2,5})(?:\/.*)?$/i
const BARE_PORT_RE = /^:(\d{2,5})$/
const DOMAIN_PORT_RE = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+):(\d{2,5})(?:\/.*)?$/i
const COMMIT_ANCHOR_RE = /^[0-9a-f]{7,40}$/i
const ERRCODE_RAW_RE = /^(?:[A-Z][A-Z0-9]{1,15}_E_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|ERR_[A-Z0-9_]+|E[A-Z]{3,}[A-Z0-9_]*)$/
const ERRCODE_NORM_RE = /^(?:dsh_e_|recall_e_|memory_e_|sqlite_)[a-z0-9_]+$/i
const CAMEL_SYMBOL_RE = /^(?:[a-z_$][a-z0-9_$]*[A-Z][A-Za-z0-9_$]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9_$]*)$/
const SNAKE_SYMBOL_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/
const UPPER_SNAKE_SYMBOL_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const KEBAB_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/
const DATE_LIKE_RE = /^\d{4}-\d{2}(?:-\d{2})?$/

// Tool classification & path keys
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

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file_outline',
  'view_file',
  'view_code_item',
  'read',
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

const GENERIC_BASENAMES = new Set([
  'index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.tsx',
  'main.js', 'main.ts', 'main.py', 'main.go', 'mod.rs', 'lib.rs',
  'extension.js', 'extension.ts', 'package.json', 'tsconfig.json',
  'config.json', 'settings.json', 'agents.md', 'skill.md', 'readme.md',
  'hooks.json', 'plugin.json', 'common.mjs', 'common.js', 'utils.js',
  'utils.ts', 'types.ts', 'constants.js',
])

const GENERIC_PARENT_DIRS = new Set([
  'src', 'lib', 'tmp', 'temp', 'work', 'workspace', 'project', 'app', 'test', 'tests',
])

const GENERIC_SYMBOL_NAMES = new Set([
  'res', 'out', 'tmp', 'err', 'data', 'item', 'items', 'list', 'idx', 'len', 'str', 'num',
  'val', 'key', 'keys', 'obj', 'arr', 'map', 'set', 'buf', 'raw', 'msg', 'text', 'line',
  'lines', 'result', 'results', 'value', 'values', 'count', 'index', 'start', 'end', 'file',
  'files', 'path', 'dir', 'name', 'type', 'args', 'opts', 'config', 'state', 'props', 'node',
  'nodes', 'entry', 'entries', 'part', 'parts', 'chunk', 'chunks', 'match', 'matches', 'info',
  'status', 'code', 'body', 'head', 'tail', 'root', 'base', 'target', 'source', 'seen',
  'output', 'input', 'payload', 'record', 'records', 'turn', 'turns', 'event', 'events',
  'true', 'false', 'null', 'undefined', 'default', 'async', 'await', 'return', 'export',
  'main',
])

// Salience patterns (aligned with dsh-context-compact/lib/salience.js)
const CORRECTION_RE = /不要|别|不是|改成|改用|改为|错了|修正|不对|wrong|don't|instead|\bnot\b/i
const OPEN_ITEM_RE = /下一步|接下来|TODO|待办|之后再|要不要|是否|待确认/i

// D2 Recall / KB echo detection
const RECALL_TOOL_NAME_RE = /(?:^|[/:.])(?:context_recall|local[-_]kb|memory_(?:search|read))(?:\b|$)/i
const RECALL_SERVER_RE = /(?:context[-_]compact|local[-_]kb)/i
const RECALL_ECHO_TEXT_RE = /\[Recall\s+@|\[Recall-Burn-Guard|\[Recall-Gate|\[AGY_COMPACT_HANDOFF_V1|\[memory:ok\b/i

// Anchor extraction regexes for events / facets
const TEXT_HOST_PORT_RE = /(?:https?:\/\/([a-z0-9.-]+|\[::1\])|(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)):(\d{2,5})(?=\b|\/|$)/gi
const TEXT_BARE_PORT_RE = /(?:^|[\s`'"（(\[，。、；：,.;|\u4e00-\u9fff]):(\d{2,5})(?=$|[\s`'"）)\]，。、；：,.;|/\u4e00-\u9fff])/g
const TEXT_ERRCODE_RE = /\b(?:[A-Z][A-Z0-9]{1,15}_E_[A-Z0-9_]{2,}|SQLITE_[A-Z0-9_]{2,}|ERR_[A-Z0-9_]{2,}|E(?:NOENT|ACCES|PERM|EXIST|INVAL|ISDIR|NOTDIR|BUSY|AGAIN|PIPE|CONNREFUSED|CONNRESET|TIMEDOUT|ADDRINUSE|ADDRNOTAVAIL|HOSTUNREACH|NETUNREACH|NOTFOUND|MFILE|NOSPC|ROFS))\b/g

// Code symbol extraction regexes (priority ordered: functions/classes/exports first, then consts)
const HIGH_PRI_SYMBOL_RES = [
  /(?:^|[\s;{(])(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\s*\(/gm,
  /(?:^|[\s;{(])(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\b/gm,
  /(?:^|[\s;])export\s+(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})\s*=/gm,
  /(?:^|[\s;])(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/gm,
  /(?:^|[\s;])func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]{2,})\s*\(/gm,
  /(?:^|[\s;])(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]{2,})\s*[<(]/gm,
]

const LOW_PRI_SYMBOL_RES = [
  /(?:^|[\s;])(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b|Object\.freeze\()/gm,
]

const MAX_ANCHOR_LENGTH = 260
const MAX_QUERY_LENGTH = 300
const MAX_FACET_BYTES = 1024
const D1_MAX_SUMMARY_CHARS = 120
const D1_LARGE_RESULT_THRESHOLD = 1024
const BM25_K1 = 1.2
const BM25_B = 0.75
const WEIGHT_U = 1.8
const WEIGHT_A = 1.0
const WEIGHT_X = 2.2
const ANCHOR_LOG_SCALE = 3.5
const POLARITY_MODIFIED = 2.5
const POLARITY_MENTION = 1.0

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

function utf8ByteLength(str) {
  const s = String(str ?? '')
  if (utf8Encoder) return utf8Encoder.encode(s).length
  return s.length
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

function stripOuterPunct(term) {
  return String(term ?? '').replace(
    /^[`"'()[\]{}<>《》【】「」『』，。！？；：、,.!?;]+|[`"'()[\]{}<>《》【】「」『』，。！？；：、,.!?;:]+$/g,
    '',
  )
}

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

function isValidPortNumber(portStr) {
  const n = Number(portStr)
  return Number.isInteger(n) && n >= 1 && n <= 65535
}

function isLikelyBarePort(portStr) {
  const n = Number(portStr)
  return Number.isInteger(n) && n >= 80 && n <= 65535
}

function round3(n) {
  return Math.round(n * 1000) / 1000
}

// ============================================================================
// 1. Text Normalization, FTS Tokenization & Anchor Classification
// ============================================================================

/** Strip NUL/control chars + NFKC + lowercase. */
export function normalizeText(text) {
  return String(text ?? '').replace(CONTROL_CHARS_RE, ' ').normalize('NFKC').toLowerCase()
}

/**
 * Pre-tokenize text into space-delimited ASCII tokens and overlapping CJK bigrams.
 * CJK runs of length >= 2 emit overlapping bigrams padded with spaces; length 1 emits single char.
 */
export function tokenizeForFts(text) {
  const norm = normalizeText(text)
  if (!norm) return ''
  const replaced = norm.replace(CJK_RUN_RE, (run) => {
    if (run.length === 1) return ` ${run} `
    const grams = []
    for (let i = 0; i < run.length - 1; i++) {
      grams.push(run.slice(i, i + 2))
    }
    return ` ${grams.join(' ')} `
  })
  return replaced.replace(/\s+/g, ' ').trim()
}

/**
 * Classify whether a raw token is a high-selectivity technical anchor:
 * - ports (`:18080`, `:18090`, `http://127.0.0.1:18080`, `localhost:18090`)
 * - file paths & filenames (`context-monitor/extension.js`, `billing.js`)
 * - error codes (`RECALL_E_DENIED`, `DSH_E_RECALL_LOOP`, `SQLITE_BUSY`, `ENOENT`)
 * - code identifiers / symbols (`decideAutoCompact`, `computeWeeklyQuota`, `OLD_QUOTA_V1`)
 * - technical kebab-case slugs (`context-monitor`, `context-compact`)
 * - commit hashes & scoped npm packages
 */
export function classifyAnchorTerm(rawTerm) {
  const rawNormalized = String(rawTerm ?? '').replace(CONTROL_CHARS_RE, ' ').normalize('NFKC').trim()
  const rawStripped = stripOuterPunct(rawNormalized)
  if (!rawStripped) return []
  const cleaned = rawStripped.toLowerCase()
  const out = []
  const seen = new Set()
  const push = (kind, value, normOverride = null) => {
    const norm = (normOverride ?? value).toLowerCase()
    const key = `${kind}\0${norm}`
    if (!norm || seen.has(key)) return
    seen.add(key)
    out.push({ kind, value, norm })
  }

  // 1. URL host + port
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const u = new URL(cleaned)
      const host = (u.hostname || '').toLowerCase()
      const hasPort = Boolean(u.port && isValidPortNumber(u.port))
      if (hasPort) push('port', `:${u.port}`)
      if (host && !(hasPort && LOOPBACK_HOSTS.has(host))) {
        push('host', host)
      }
    } catch { /* ignore malformed url */ }
    return out
  }

  // 2. Direct IPv4 / localhost / [::1] with port
  const ipPortMatch = HOST_PORT_WITH_PATH_RE.exec(cleaned)
  if (ipPortMatch && isValidPortNumber(ipPortMatch[2])) {
    const host = ipPortMatch[1].toLowerCase()
    push('port', `:${ipPortMatch[2]}`)
    if (!LOOPBACK_HOSTS.has(host)) {
      push('host', host)
    }
    return out
  }

  // 3. Bare port (`:18080`, `:18090`) or labelled port (`port:18080`, `listen:18090`)
  const barePort = BARE_PORT_RE.exec(cleaned) || /^(?:port|listen|addr|bind):(\d{2,5})$/i.exec(cleaned)
  if (barePort && isValidPortNumber(barePort[1])) {
    push('port', `:${barePort[1]}`)
    return out
  }

  // Strip optional `:line` or `:line-line` suffix from source code references (e.g. billing.js:99-106)
  const fileLineMatch = /^(.+?):(\d+)(?:-\d+)?$/.exec(rawStripped)
  const rawWithoutLine = fileLineMatch && FILE_EXT_RE.test(fileLineMatch[1]) ? fileLineMatch[1] : null
  const cleanedWithoutLine = rawWithoutLine ? rawWithoutLine.toLowerCase() : null

  // 4. Domain:port (only when left side is NOT a file extension)
  if (!cleanedWithoutLine) {
    const domPort = DOMAIN_PORT_RE.exec(cleaned)
    if (domPort && !FILE_EXT_RE.test(domPort[1]) && isValidPortNumber(domPort[2])) {
      push('port', `:${domPort[2]}`)
      push('host', domPort[1].toLowerCase())
    }
  }

  // 5. Scoped npm package (`@scope/pkg`)
  if (/^@[a-z0-9._-]+\/[a-z0-9._-]+$/.test(cleaned)) {
    push('pkg', cleaned)
    return out
  }

  // 6. Path anchor (contains `/` or `\`)
  const pathCandidate = cleanedWithoutLine || cleaned
  if (PATH_ANCHOR_RE.test(pathCandidate) && !out.some((a) => a.kind === 'host')) {
    const normPath = pathCandidate.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '')
    if (normPath.length >= 3 && normPath.length <= MAX_ANCHOR_LENGTH) {
      const displayPath = (rawWithoutLine || rawStripped).replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '')
      push('path', displayPath, normPath)
    }
    return out
  }

  // 7. Bare filename with known extension (`extension.js`, `billing.js`, `AGENTS.md`)
  const fileCandidate = cleanedWithoutLine || cleaned
  if (
    FILE_EXT_RE.test(fileCandidate)
    && /^[a-z0-9._-]+$/i.test(fileCandidate)
    && !fileCandidate.startsWith('.')
    && fileCandidate.length >= 4
    && fileCandidate.length <= MAX_ANCHOR_LENGTH
  ) {
    push('file', rawWithoutLine || rawStripped, fileCandidate)
    return out
  }

  // 8. Error code anchor (`RECALL_E_DENIED`, `DSH_E_RECALL_LOOP`, `SQLITE_BUSY`, `ENOENT`)
  if (ERRCODE_RAW_RE.test(rawStripped) || ERRCODE_NORM_RE.test(cleaned)) {
    push('errcode', rawStripped.toUpperCase(), cleaned)
    return out
  }

  // 9. Code identifier / symbol (`decideAutoCompact`, `computeWeeklyQuota`, `OLD_QUOTA_V1`, `render_panel`)
  if (rawStripped.length >= 4 && rawStripped.length <= 96 && !HAS_CJK_RE.test(rawStripped)) {
    if (
      CAMEL_SYMBOL_RE.test(rawStripped)
      || UPPER_SNAKE_SYMBOL_RE.test(rawStripped)
      || (SNAKE_SYMBOL_RE.test(rawStripped) && rawStripped.length >= 5)
    ) {
      if (!GENERIC_ASCII_WORDS.has(cleaned)) {
        push('symbol', rawStripped, cleaned)
        return out
      }
    }
  }

  // 10. Technical kebab-case slug (`context-monitor`, `context-compact`, `local-kb`)
  if (
    cleaned.length >= 5
    && cleaned.length <= 64
    && KEBAB_SLUG_RE.test(cleaned)
    && !DATE_LIKE_RE.test(cleaned)
  ) {
    push('slug', cleaned)
    return out
  }

  // 11. Commit hash (7..40 hex chars containing both digit and a-f)
  if (COMMIT_ANCHOR_RE.test(cleaned) && /[0-9]/.test(cleaned) && /[a-f]/.test(cleaned)) {
    push('commit', cleaned)
  }

  return out
}

/**
 * Extract effective query terms (`T_Q`) and technical anchors (`A_Q`) from a raw query.
 * - Strips Chinese discourse/question phrases & particles before overlapping CJK bigramming.
 * - Preserves `>= 3`-char non-stopword ASCII terms.
 * - Handles mixed CJK + ASCII queries without spaces (e.g. "修改billing.js里的computeWeeklyQuota").
 */
export function extractQueryTerms(rawQuery) {
  const input = String(rawQuery ?? '').replace(CONTROL_CHARS_RE, ' ').trim().slice(0, MAX_QUERY_LENGTH)
  const normalized = normalizeText(input).trim()
  if (!normalized) {
    return {
      normalized: '',
      terms: [],
      anchors: [],
      cjkTerms: [],
      asciiTerms: [],
      isEmpty: true,
    }
  }

  const cjkTerms = []
  const asciiTerms = []
  const anchors = []
  const seenCjk = new Set()
  const seenAscii = new Set()
  const seenAnchor = new Set()

  const addAnchor = (a) => {
    const key = `${a.kind}\0${a.norm}`
    if (!seenAnchor.has(key)) {
      seenAnchor.add(key)
      anchors.push(a)
    }
  }

  const addCjkBigram = (bg) => {
    if (!bg || bg.length < 2 || ZH_STOP_CHUNKS.has(bg) || seenCjk.has(bg)) return
    seenCjk.add(bg)
    cjkTerms.push(bg)
  }

  const addAsciiTerm = (tok) => {
    if (!tok || tok.length < 3 || /^\d+$/.test(tok) || GENERIC_ASCII_WORDS.has(tok) || seenAscii.has(tok)) return
    seenAscii.add(tok)
    asciiTerms.push(tok)
  }

  const processCjkChunk = (cjkRun) => {
    const strippedDiscourse = cjkRun.replace(ZH_DISCOURSE_SPLIT_RE, ' ')
    for (const seg of strippedDiscourse.split(/\s+/)) {
      if (!seg) continue
      const subParts = seg.split(ZH_FUNC_SPLIT_RE).filter((s) => s.length >= 2)
      for (const part of subParts) {
        if (part.length < 2 || ZH_STOP_CHUNKS.has(part)) continue
        for (let i = 0; i < part.length - 1; i++) {
          addCjkBigram(part.slice(i, i + 2))
        }
      }
    }
  }

  const processAsciiSegment = (seg) => {
    const trimmed = stripOuterPunct(seg)
    if (!trimmed) return
    const classified = classifyAnchorTerm(trimmed)
    for (const a of classified) addAnchor(a)

    const lower = trimmed.toLowerCase()
    for (const m of lower.matchAll(ASCII_TOKEN_RE)) {
      addAsciiTerm(m[0])
    }
  }

  const rawParts = input.split(TERM_SPLIT_RE).filter(Boolean)
  for (const part of rawParts) {
    const hasCjk = HAS_CJK_RE.test(part)
    if (!hasCjk) {
      processAsciiSegment(part)
      continue
    }

    // If a mixed token is a path containing CJK dirs (e.g. C:\文档\billing.js), capture path anchor first
    if (PATH_ANCHOR_RE.test(part)) {
      for (const a of classifyAnchorTerm(part)) addAnchor(a)
    }

    // Segment mixed CJK/ASCII boundaries so "修改billing.js里的computeWeeklyQuota:18080" works cleanly
    for (const m of part.matchAll(CJK_SEGMENT_RE)) {
      const seg = m[0]
      if (!seg) continue
      if (HAS_CJK_RE.test(seg)) {
        processCjkChunk(seg.normalize('NFKC'))
      } else {
        processAsciiSegment(seg)
      }
    }
  }

  const terms = [...cjkTerms, ...asciiTerms]
  return {
    normalized,
    terms,
    anchors,
    cjkTerms,
    asciiTerms,
    isEmpty: terms.length === 0 && anchors.length === 0,
  }
}

// ============================================================================
// 2. Shared Event / Path / Tool / Symbol Helpers
// ============================================================================

function isCheckpointEvent(ev) {
  return Boolean(
    ev?.type === 'user/message'
    && ev.surfaceOp !== 'append'
    && (
      ev.data?.source?.kind === 'compact-checkpoint'
      || (ev.data?.source?.kind === 'plugin' && ev.data.source.plugin === 'compact')
    ),
  )
}

function flattenContentText(val) {
  if (typeof val === 'string') return val
  if (Array.isArray(val)) {
    const parts = []
    for (const block of val) {
      if (typeof block === 'string') {
        parts.push(block)
      } else if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          parts.push(block.text)
        } else if (!block.type && typeof block.text === 'string') {
          parts.push(block.text)
        } else if (block.type === 'output_text' && typeof block.text === 'string') {
          parts.push(block.text)
        }
      }
    }
    return parts.join('\n')
  }
  if (val && typeof val === 'object') {
    if (typeof val.text === 'string') return val.text
    if (typeof val.output === 'string') return val.output
    if (typeof val.content === 'string') return val.content
    if (Array.isArray(val.content)) return flattenContentText(val.content)
  }
  return ''
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch { /* ignore malformed json */ }
  }
  return {}
}

function extractFilePathFromToolArgs(args, isWriteOrRead = false) {
  if (!args || typeof args !== 'object') return ''
  for (const key of FILE_PATH_KEYS) {
    let val = args[key]
    if (typeof val === 'string' && val.trim()) {
      val = val.trim().replace(/^"+|"+$/g, '')
      if (val) return val
    }
  }
  if (isWriteOrRead && typeof args.target === 'string' && args.target.trim()) {
    const t = args.target.trim().replace(/^"+|"+$/g, '')
    if (t && !t.startsWith('@') && (PATH_ANCHOR_RE.test(t) || FILE_EXT_RE.test(t))) {
      return t
    }
  }
  return ''
}

function splitPathSegments(rawPath) {
  const cleaned = String(rawPath ?? '')
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/^\\\\\?\\/, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  if (!cleaned) return []
  return cleaned.split('/').filter(Boolean)
}

function basenameOfPath(rawPath) {
  const segs = splitPathSegments(rawPath)
  return segs.length > 0 ? segs[segs.length - 1] : ''
}

function normalizeShortFilePath(rawPath, duplicateBasenames = null) {
  const segs = splitPathSegments(rawPath)
  if (segs.length === 0) return ''
  const base = segs[segs.length - 1]
  if (segs.length === 1) return base
  const parent = segs[segs.length - 2]
  const baseLower = base.toLowerCase()
  const parentLower = parent.toLowerCase()
  const parentIsDriveOrGeneric = /^[a-z]:$/i.test(parent) || parent === '.' || parent === '..' || GENERIC_PARENT_DIRS.has(parentLower)
  const needsDisambig = Boolean(duplicateBasenames && duplicateBasenames.has(baseLower))
  if (needsDisambig && !/^[a-z]:$/i.test(parent)) {
    return `${parent}/${base}`
  }
  if (GENERIC_BASENAMES.has(baseLower) && !parentIsDriveOrGeneric) {
    return `${parent}/${base}`
  }
  return base
}

function isRecallOrKbToolCall(name, args) {
  const n = String(name ?? '').trim()
  if (!n) return false
  if (RECALL_TOOL_NAME_RE.test(n)) return true
  if (n.toLowerCase() === 'call_mcp_tool' && args && typeof args === 'object') {
    const server = String(args.ServerName || args.serverName || args.server || '')
    const tool = String(args.ToolName || args.toolName || args.tool || '')
    if (RECALL_SERVER_RE.test(server) || RECALL_TOOL_NAME_RE.test(tool)) return true
  }
  return false
}

function extractWriteCodePayload(args) {
  if (!args || typeof args !== 'object') return ''
  const chunks = []
  for (const key of ['Content', 'content', 'Replacement', 'replacement', 'ReplacementContent', 'CodeContent', 'new_string', 'newText', 'patch', 'diff']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      chunks.push(args[key])
    }
  }
  if (Array.isArray(args.ReplacementChunks)) {
    for (const rc of args.ReplacementChunks) {
      if (rc && typeof rc.ReplacementContent === 'string' && rc.ReplacementContent.trim()) {
        chunks.push(rc.ReplacementContent)
      }
    }
  }
  return chunks.join('\n')
}

function extractSymbolsFromCode(text, limit = 16) {
  const s = String(text ?? '')
  if (!s) return []
  const found = []
  const seen = new Set()
  const addSym = (name) => {
    if (!name || name.length < 3 || name.length > 64) return
    const lower = name.toLowerCase()
    if (GENERIC_SYMBOL_NAMES.has(lower) || GENERIC_ASCII_WORDS.has(lower) || seen.has(lower)) return
    seen.add(lower)
    found.push(name)
  }

  for (const re of HIGH_PRI_SYMBOL_RES) {
    re.lastIndex = 0
    for (const m of s.matchAll(re)) {
      addSym(m[1])
      if (found.length >= limit) return found
    }
  }
  for (const re of LOW_PRI_SYMBOL_RES) {
    re.lastIndex = 0
    for (const m of s.matchAll(re)) {
      addSym(m[1])
      if (found.length >= limit) return found
    }
  }
  return found
}

function extractFencedCodeBlocks(text) {
  const s = String(text ?? '')
  if (!s.includes('```')) return ''
  const blocks = []
  const re = /```[^\n]*\n([\s\S]*?)```/g
  for (const m of s.matchAll(re)) {
    if (m[1]) blocks.push(m[1])
  }
  return blocks.join('\n')
}

function extractHighSelectivityAnchors(text, limit = 16) {
  const s = String(text ?? '')
  if (!s) return []
  const found = []
  const seen = new Set()
  const addAnc = (val) => {
    const key = val.toLowerCase()
    if (!val || seen.has(key)) return
    seen.add(key)
    found.push(val)
  }

  TEXT_HOST_PORT_RE.lastIndex = 0
  for (const m of s.matchAll(TEXT_HOST_PORT_RE)) {
    const host = m[1] || m[2] || ''
    const portStr = m[3] || ''
    if (host && FILE_EXT_RE.test(host)) continue
    if (isValidPortNumber(portStr)) {
      addAnc(`:${portStr}`)
      if (found.length >= limit) return found
    }
  }

  TEXT_BARE_PORT_RE.lastIndex = 0
  for (const m of s.matchAll(TEXT_BARE_PORT_RE)) {
    if (isLikelyBarePort(m[1])) {
      addAnc(`:${m[1]}`)
      if (found.length >= limit) return found
    }
  }

  TEXT_ERRCODE_RE.lastIndex = 0
  for (const m of s.matchAll(TEXT_ERRCODE_RE)) {
    addAnc(m[0].toUpperCase())
    if (found.length >= limit) return found
  }

  return found
}

function extractToolCallsFromEvent(ev) {
  const out = []
  if (!ev || typeof ev !== 'object') return out
  if (ev.type === 'tool/call') {
    const name = String(ev.data?.name || ev.data?.toolName || '').trim()
    const callId = String(ev.data?.callId || ev.data?.id || '').trim()
    const rawArgs = ev.data?.args ?? ev.data?.arguments ?? ev.data?.input ?? ev.data
    const args = parseToolArgs(rawArgs)
    if (name) out.push({ callId, name, args })
    return out
  }
  if (ev.type === 'assistant/message') {
    const blocks = ev.data?.message?.content || ev.data?.content || []
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'tool-call' || b.type === 'tool_use' || b.type === 'toolCall') {
          const name = String(b.name || b.toolName || '').trim()
          const callId = String(b.id || b.callId || b.call_id || '').trim()
          const args = parseToolArgs(b.arguments ?? b.args ?? b.input)
          if (name) out.push({ callId, name, args })
        }
      }
    }
  }
  return out
}

function extractToolResultInfo(ev) {
  const data = ev?.data || {}
  const msg = data.message || {}
  const callId = String(data.callId || data.call_id || msg.source?.callId || '').trim()
  const toolName = String(data.name || data.toolName || msg.toolName || '').trim()
  const isError = Boolean(data.isError === true || data.is_error === true || msg.isError === true)
  const rawText = (
    (typeof data.result === 'string' && data.result)
    || (typeof data.output === 'string' && data.output)
    || flattenContentText(data.content)
    || flattenContentText(msg.content)
    || ''
  )
  return { callId, toolName, isError, rawText }
}

function stripRecallEchoLines(text) {
  const s = String(text ?? '')
  if (!s) return ''
  const trimmed = s.trim()
  if (
    trimmed.startsWith('[AGY_COMPACT_HANDOFF_V1')
    || trimmed.startsWith('[Recall @')
    || trimmed.startsWith('[Recall-Burn-Guard')
  ) {
    return ''
  }
  if (!RECALL_ECHO_TEXT_RE.test(s)) return s
  const kept = []
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim()
    if (
      t.startsWith('[Recall @')
      || t.startsWith('[Recall-Burn-Guard')
      || t.startsWith('[Recall-Gate')
      || t.startsWith('[AGY_COMPACT_HANDOFF_V1')
      || t.startsWith('[memory:ok')
    ) {
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').trim()
}

function resolveEventSeq(ev, fallbackIdx) {
  return typeof ev?.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : fallbackIdx
}

function isPathSegmentSuffix(shorterSegs, longerSegs) {
  if (shorterSegs.length > longerSegs.length) return false
  const offset = longerSegs.length - shorterSegs.length
  for (let i = 0; i < shorterSegs.length; i++) {
    if (shorterSegs[i] !== longerSegs[offset + i]) return false
  }
  return true
}

function computeDuplicateBasenames(rawPaths) {
  const byBase = new Map()
  for (const rp of rawPaths) {
    const segs = splitPathSegments(rp).filter((s) => s !== '.' && s !== '..').map((s) => s.toLowerCase())
    if (segs.length === 0) continue
    const baseLower = segs[segs.length - 1]
    if (!byBase.has(baseLower)) byBase.set(baseLower, [])
    byBase.get(baseLower).push(segs)
  }
  const dups = new Set()
  for (const [baseLower, segLists] of byBase) {
    if (segLists.length <= 1) continue
    // Two paths with the same basename are distinct files only if neither is a path-segment suffix of the other
    let hasDistinctPair = false
    for (let i = 0; i < segLists.length && !hasDistinctPair; i++) {
      for (let j = i + 1; j < segLists.length; j++) {
        const a = segLists[i]
        const b = segLists[j]
        const suffixMatch = a.length <= b.length ? isPathSegmentSuffix(a, b) : isPathSegmentSuffix(b, a)
        if (!suffixMatch) {
          hasDistinctPair = true
          break
        }
      }
    }
    if (hasDistinctPair) dups.add(baseLower)
  }
  return dups
}

// ============================================================================
// 3. SpanFacetCard Extractor & Compact Summary Formatter
// ============================================================================

function enforceFacetSizeBudget(facets, maxBytes = MAX_FACET_BYTES) {
  const fits = () => {
    const json = JSON.stringify(facets)
    return json.length <= maxBytes && utf8ByteLength(json) <= maxBytes
  }
  if (fits()) return facets

  // Trim least critical arrays first: r -> anc -> sym -> m turn lists -> m entries
  while (facets.r.length > 0 && !fits()) facets.r.pop()
  while (facets.anc.length > 0 && !fits()) facets.anc.pop()
  while (facets.sym.length > 0 && !fits()) facets.sym.pop()

  if (!fits()) {
    for (const key of Object.keys(facets.m)) {
      if (facets.m[key].length > 2) {
        facets.m[key] = [facets.m[key][0], facets.m[key][facets.m[key].length - 1]]
      }
      if (fits()) break
    }
  }
  const mKeys = Object.keys(facets.m)
  while (mKeys.length > 1 && !fits()) {
    delete facets.m[mKeys.pop()]
  }
  return facets
}

/**
 * Scan session events within `[startSeq, endSeq]` and construct a compact `SpanFacetCard` (`<= 1.0 KB`):
 * `{ m: { [shortPath]: number[] }, r: string[], sym: string[], anc: string[] }`
 */
export function extractSpanFacetsFromEvents(events, startSeq = 0, endSeq = Infinity) {
  const list = Array.isArray(events) ? events : []
  const rawWritePaths = []
  const recallCallIds = new Set()
  const turnWriteRecords = [] // { rawPath, turn }
  const readBasenames = []
  const symPriority = []
  const symFallback = []
  const ancList = []

  let currentTurn = 0
  let sawAssistantOrToolInTurn = false
  let lastToolWasRecall = false
  const seenCallIds = new Set()

  // Single pass over events up to endSeq (tracking turn numbers accurately from seq 0)
  for (let i = 0; i < list.length; i++) {
    const ev = list[i]
    if (!ev || typeof ev !== 'object') continue
    const seq = resolveEventSeq(ev, i)
    if (seq > endSeq) continue

    if (ev.type === 'turn/start') {
      const t = Number(ev.data?.turn)
      if (Number.isInteger(t) && t > 0) {
        currentTurn = t
        sawAssistantOrToolInTurn = false
      }
      lastToolWasRecall = false
      continue
    }

    if (isCheckpointEvent(ev)) continue

    if (ev.type === 'user/message') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0 || sawAssistantOrToolInTurn) {
        currentTurn += 1
      }
      sawAssistantOrToolInTurn = false
      lastToolWasRecall = false
    } else if (ev.type === 'assistant/message' || ev.type === 'tool/call' || ev.type === 'tool/result') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0) {
        currentTurn = 1
      }
      sawAssistantOrToolInTurn = true
    }

    // Track D2 recall callIds even across boundaries
    if (ev.type === 'tool/call' || ev.type === 'assistant/message') {
      for (const tc of extractToolCallsFromEvent(ev)) {
        if (isRecallOrKbToolCall(tc.name, tc.args)) {
          if (tc.callId) recallCallIds.add(tc.callId)
        }
      }
    }

    if (seq < startSeq) continue

    const turnNum = currentTurn || 1

    if (ev.type === 'user/message') {
      const uText = stripRecallEchoLines(flattenContentText(ev.data?.content ?? ev.data?.message?.content))
      if (uText) {
        for (const a of extractHighSelectivityAnchors(uText, 8)) ancList.push(a)
      }
      continue
    }

    if (ev.type === 'assistant/message') {
      const aText = stripRecallEchoLines(flattenContentText(ev.data?.message?.content ?? ev.data?.content))
      if (aText) {
        const fenced = extractFencedCodeBlocks(aText)
        if (fenced) {
          for (const s of extractSymbolsFromCode(fenced, 8)) symFallback.push(s)
        }
        for (const a of extractHighSelectivityAnchors(aText, 8)) ancList.push(a)
      }
    }

    if (ev.type === 'tool/call' || ev.type === 'assistant/message') {
      for (const tc of extractToolCallsFromEvent(ev)) {
        const dedupKey = tc.callId ? `${turnNum}:${tc.callId}` : ''
        if (dedupKey && seenCallIds.has(dedupKey)) continue
        if (dedupKey) seenCallIds.add(dedupKey)

        if (isRecallOrKbToolCall(tc.name, tc.args)) {
          if (tc.callId) recallCallIds.add(tc.callId)
          lastToolWasRecall = true
          continue
        }
        lastToolWasRecall = false

        const lowerName = tc.name.toLowerCase()
        const isWrite = WRITE_TOOL_NAMES.has(lowerName)
        const isRead = READ_TOOL_NAMES.has(lowerName)
        const fp = extractFilePathFromToolArgs(tc.args, isWrite || isRead)

        if (isWrite) {
          if (fp) {
            rawWritePaths.push(fp)
            turnWriteRecords.push({ rawPath: fp, turn: turnNum })
          }
          const codePayload = extractWriteCodePayload(tc.args)
          if (codePayload) {
            for (const s of extractSymbolsFromCode(codePayload, 10)) symPriority.push(s)
            for (const a of extractHighSelectivityAnchors(codePayload, 6)) ancList.push(a)
          }
          const targetPayload = typeof tc.args?.Target === 'string' ? tc.args.Target : ''
          if (targetPayload) {
            for (const s of extractSymbolsFromCode(targetPayload, 4)) symFallback.push(s)
          }
        } else if (isRead) {
          if (fp) {
            const base = basenameOfPath(fp)
            if (base) readBasenames.push(base)
          }
        } else if (tc.args && typeof tc.args === 'object') {
          const cmd = typeof tc.args.CommandLine === 'string' ? tc.args.CommandLine : ''
          if (cmd) {
            for (const a of extractHighSelectivityAnchors(cmd, 4)) ancList.push(a)
          }
        }
      }
      continue
    }

    if (ev.type === 'tool/result') {
      const info = extractToolResultInfo(ev)
      const isRecallEcho = (
        (info.callId && recallCallIds.has(info.callId))
        || (!info.callId && lastToolWasRecall)
        || isRecallOrKbToolCall(info.toolName, null)
        || RECALL_ECHO_TEXT_RE.test(info.rawText.slice(0, 512))
      )
      lastToolWasRecall = false
      if (isRecallEcho) continue

      const head = info.rawText.slice(0, 2048)
      for (const a of extractHighSelectivityAnchors(head, 6)) ancList.push(a)
    }
  }

  // Build `m` (up to 8 modified files -> sorted unique turn array)
  const dupBases = computeDuplicateBasenames(rawWritePaths)
  const mMap = new Map() // shortPathLower -> { display, turns: Set<number> }
  const modifiedBaseSet = new Set()
  for (const rec of turnWriteRecords) {
    const shortPath = normalizeShortFilePath(rec.rawPath, dupBases)
    if (!shortPath) continue
    const key = shortPath.toLowerCase()
    const baseLower = basenameOfPath(rec.rawPath).toLowerCase()
    if (baseLower) modifiedBaseSet.add(baseLower)
    if (!mMap.has(key)) {
      if (mMap.size >= 8) continue
      mMap.set(key, { display: shortPath, turns: new Set() })
    }
    mMap.get(key).turns.add(rec.turn)
  }

  const m = {}
  for (const entry of mMap.values()) {
    m[entry.display] = [...entry.turns].sort((a, b) => a - b)
  }

  // Build `r` (up to 6 deduplicated read-only basenames NOT in `m`)
  const r = []
  const seenR = new Set()
  for (const base of readBasenames) {
    const lower = base.toLowerCase()
    if (modifiedBaseSet.has(lower) || seenR.has(lower)) continue
    seenR.add(lower)
    r.push(base)
    if (r.length >= 6) break
  }

  // Build `sym` (up to 8 symbols: write-tool symbols first, then fenced code block fallback)
  const sym = []
  const seenSym = new Set()
  for (const s of [...symPriority, ...symFallback]) {
    const lower = s.toLowerCase()
    if (seenSym.has(lower)) continue
    seenSym.add(lower)
    sym.push(s)
    if (sym.length >= 8) break
  }

  // Build `anc` (up to 8 high-selectivity technical anchors)
  const anc = []
  const seenAnc = new Set()
  for (const a of ancList) {
    const lower = a.toLowerCase()
    if (seenAnc.has(lower)) continue
    seenAnc.add(lower)
    anc.push(a)
    if (anc.length >= 8) break
  }

  return enforceFacetSizeBudget({ m, r, sym, anc }, MAX_FACET_BYTES)
}

/**
 * Render a compact single-line `@topics` view summary (`<= maxChars`, default 140).
 * Strictly renders ONLY `m` (Top-3, `file@t1,t2`), `sym` (Top-2), and `anc` (Top-2).
 * NEVER renders read-only `r` files!
 */
export function formatFacetSummaryLine(facets, maxChars = 140) {
  if (!facets || typeof facets !== 'object') return ''
  const budget = Math.max(24, Number(maxChars) || 140)

  const mEntriesRaw = facets.m && typeof facets.m === 'object' ? Object.entries(facets.m) : []
  const mSorted = mEntriesRaw.length <= 3
    ? mEntriesRaw
    : [...mEntriesRaw]
      .sort((a, b) => {
        const at = Array.isArray(a[1]) ? a[1] : []
        const bt = Array.isArray(b[1]) ? b[1] : []
        const countDiff = bt.length - at.length
        if (countDiff !== 0) return countDiff
        const aMax = at.length ? at[at.length - 1] : 0
        const bMax = bt.length ? bt[bt.length - 1] : 0
        return bMax - aMax
      })
      .slice(0, 3)

  const mTokens = mSorted.map(([file, turns]) => {
    const cleanFile = String(file || '').replace(/[\r\n]+/g, ' ').trim()
    if (!cleanFile) return ''
    const arr = Array.isArray(turns) ? turns.filter((n) => Number.isFinite(Number(n))) : []
    if (arr.length === 0) return cleanFile
    const turnLabel = arr.length <= 3 ? arr.join(',') : `${arr[0]}..${arr[arr.length - 1]}`
    return `${cleanFile}@${turnLabel}`
  }).filter(Boolean)

  const symTokens = (Array.isArray(facets.sym) ? facets.sym : [])
    .map((s) => String(s || '').replace(/[\r\n]+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)

  const ancTokens = (Array.isArray(facets.anc) ? facets.anc : [])
    .map((a) => String(a || '').replace(/[\r\n]+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 2)

  if (mTokens.length === 0 && symTokens.length === 0 && ancTokens.length === 0) {
    return ''
  }

  const assemble = (mN, sN, aN) => {
    const parts = []
    if (mN > 0 && mTokens.length > 0) parts.push(`M: ${mTokens.slice(0, mN).join(', ')}`)
    if (sN > 0 && symTokens.length > 0) parts.push(`sym: ${symTokens.slice(0, sN).join(', ')}`)
    if (aN > 0 && ancTokens.length > 0) parts.push(`anc: ${ancTokens.slice(0, aN).join(', ')}`)
    return parts.length > 0 ? `[${parts.join(' | ')}]` : ''
  }

  const plans = [
    [mTokens.length, symTokens.length, ancTokens.length],
    [mTokens.length, symTokens.length, Math.min(1, ancTokens.length)],
    [mTokens.length, Math.min(1, symTokens.length), Math.min(1, ancTokens.length)],
    [mTokens.length, symTokens.length, 0],
    [mTokens.length, Math.min(1, symTokens.length), 0],
    [mTokens.length, 0, Math.min(1, ancTokens.length)],
    [Math.min(2, mTokens.length), Math.min(1, symTokens.length), 0],
    [Math.min(2, mTokens.length), 0, 0],
    [Math.min(1, mTokens.length), Math.min(1, symTokens.length), 0],
    [Math.min(1, mTokens.length), 0, 0],
    [0, Math.min(1, symTokens.length), Math.min(1, ancTokens.length)],
    [0, Math.min(1, symTokens.length), 0],
    [0, 0, Math.min(1, ancTokens.length)],
  ]

  for (const [mN, sN, aN] of plans) {
    const candidate = assemble(mN, sN, aN)
    if (candidate && candidate.length <= budget) return candidate
  }

  const fallback = assemble(Math.min(1, mTokens.length), Math.min(1, symTokens.length), Math.min(1, ancTokens.length))
  if (!fallback) return ''
  const inner = fallback.slice(1, -1)
  return `[${stripLoneSurrogates(inner.slice(0, Math.max(1, budget - 3)))}…]`
}

// ============================================================================
// 4. Compact Turn Index Builder (D1 / D2 / D3 Noise Immunity + Zoned TFs)
// ============================================================================

function countIndexTerms(text) {
  const tf = new Map()
  let total = 0
  const norm = normalizeText(text)
  if (!norm) return { tf, total }

  const inc = (tok) => {
    tf.set(tok, (tf.get(tok) || 0) + 1)
    total += 1
  }

  // Overlapping CJK bigrams
  CJK_RUN_RE.lastIndex = 0
  for (const m of norm.matchAll(CJK_RUN_RE)) {
    const run = m[0]
    if (run.length === 1) {
      inc(run)
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        inc(run.slice(i, i + 2))
      }
    }
  }

  // ASCII tokens >= 3 chars (+ underscore sub-parts for snake_case recall)
  ASCII_TOKEN_RE.lastIndex = 0
  for (const m of norm.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0]
    if (/^\d+$/.test(tok)) continue
    inc(tok)
    if (tok.includes('_')) {
      for (const part of tok.split('_')) {
        if (part.length >= 3 && !/^\d+$/.test(part) && part !== tok) {
          inc(part)
        }
      }
    }
  }

  return { tf, total }
}

function parseTurnsRangeSpec(spec) {
  const s = String(spec ?? '').trim()
  if (!s) return null
  const rangeM = /^(\d+)\s*(?:\.\.|-)\s*(\d+)$/.exec(s)
  if (rangeM) {
    const from = Number(rangeM[1])
    const to = Number(rangeM[2])
    if (Number.isFinite(from) && Number.isFinite(to)) return { from: Math.min(from, to), to: Math.max(from, to) }
  }
  const singleM = /^(\d+)$/.exec(s)
  if (singleM) {
    const n = Number(singleM[1])
    if (Number.isFinite(n)) return { from: n, to: n }
  }
  return null
}

/**
 * Build an in-memory Turn-level Zoned BM25 + Polarity Anchor + Entity Write Map index
 * from DSH/AGY session events with D1/D2/D3 pre-index denoising.
 */
export function buildCompactTurnIndex(events) {
  const list = Array.isArray(events) ? events : []
  const turnMap = new Map()
  const turnToSpan = new Map()
  const recallCallIds = new Set()
  const allWritePaths = []

  let currentTurn = 0
  let sawAssistantOrToolInTurn = false
  let lastToolWasRecall = false

  const getTurnBucket = (t, seq) => {
    let bucket = turnMap.get(t)
    if (!bucket) {
      bucket = {
        turn: t,
        minSeq: seq,
        maxSeq: seq,
        uParts: [],
        aParts: [],
        xParts: [],
        rawWritePaths: [],
        rawReadPaths: [],
        modifiedSymbols: [],
        modifiedSymbolSet: new Set(),
        anchors: [],
        anchorSet: new Set(),
        seenCallIds: new Set(),
        hasCorrection: false,
        hasOpenItemOrTodo: false,
      }
      turnMap.set(t, bucket)
    } else {
      if (seq < bucket.minSeq) bucket.minSeq = seq
      if (seq > bucket.maxSeq) bucket.maxSeq = seq
    }
    return bucket
  }

  for (let i = 0; i < list.length; i++) {
    const ev = list[i]
    if (!ev || typeof ev !== 'object') continue
    const seq = resolveEventSeq(ev, i)

    if (ev.type === 'turn/start') {
      const t = Number(ev.data?.turn)
      if (Number.isInteger(t) && t > 0) {
        currentTurn = t
        sawAssistantOrToolInTurn = false
      }
      lastToolWasRecall = false
      continue
    }

    // Parse compact checkpoint metadata to map turn -> @span, but never index checkpoint prose!
    if (isCheckpointEvent(ev)) {
      const cpText = flattenContentText(ev.data?.content ?? ev.data?.message?.content)
      const spanMatch = /(@span:S\d+-\d+(?:\+S\d+-\d+)*)/i.exec(cpText)
      const turnsMatch = /\bturns:(\d+(?:\.\.\d+)?)/i.exec(cpText)
      if (spanMatch && turnsMatch) {
        const range = parseTurnsRangeSpec(turnsMatch[1])
        if (range) {
          for (let t = range.from; t <= range.to; t++) {
            turnToSpan.set(t, spanMatch[1])
          }
        }
      }
      continue
    }

    if (ev.type === 'user/message') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0 || sawAssistantOrToolInTurn) {
        currentTurn += 1
      }
      sawAssistantOrToolInTurn = false
      lastToolWasRecall = false

      const bucket = getTurnBucket(currentTurn, seq)
      const uText = stripRecallEchoLines(flattenContentText(ev.data?.content ?? ev.data?.message?.content))
      if (uText) {
        bucket.uParts.push(uText)
        if (CORRECTION_RE.test(uText)) bucket.hasCorrection = true
        if (OPEN_ITEM_RE.test(uText)) bucket.hasOpenItemOrTodo = true
        for (const a of extractHighSelectivityAnchors(uText, 12)) {
          const k = a.toLowerCase()
          if (!bucket.anchorSet.has(k)) {
            bucket.anchorSet.add(k)
            bucket.anchors.push(a)
          }
        }
      }
      continue
    }

    if (ev.type === 'assistant/message') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0) {
        currentTurn = 1
      }
      sawAssistantOrToolInTurn = true

      const bucket = getTurnBucket(currentTurn, seq)
      const aText = stripRecallEchoLines(flattenContentText(ev.data?.message?.content ?? ev.data?.content))
      if (aText) {
        bucket.aParts.push(aText)
        for (const a of extractHighSelectivityAnchors(aText, 12)) {
          const k = a.toLowerCase()
          if (!bucket.anchorSet.has(k)) {
            bucket.anchorSet.add(k)
            bucket.anchors.push(a)
          }
        }
      }
    }

    if (ev.type === 'tool/call' || ev.type === 'assistant/message') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0) {
        currentTurn = 1
      }
      sawAssistantOrToolInTurn = true

      const bucket = getTurnBucket(currentTurn, seq)
      for (const tc of extractToolCallsFromEvent(ev)) {
        const dedupKey = tc.callId || ''
        if (dedupKey && bucket.seenCallIds.has(dedupKey)) continue
        if (dedupKey) bucket.seenCallIds.add(dedupKey)

        // D2: Skip recall / local-kb tool calls completely so query echo never pollutes X
        if (isRecallOrKbToolCall(tc.name, tc.args)) {
          if (tc.callId) recallCallIds.add(tc.callId)
          lastToolWasRecall = true
          continue
        }
        lastToolWasRecall = false

        const lowerName = tc.name.toLowerCase()
        if (lowerName === 'todo_write' || lowerName === 'update_steps') {
          bucket.hasOpenItemOrTodo = true
        }
        bucket.xParts.push(tc.name)

        const isWrite = WRITE_TOOL_NAMES.has(lowerName)
        const isRead = READ_TOOL_NAMES.has(lowerName)
        const fp = extractFilePathFromToolArgs(tc.args, isWrite || isRead)

        if (isWrite) {
          if (fp) {
            allWritePaths.push(fp)
            bucket.rawWritePaths.push(fp)
            bucket.xParts.push(fp)
          }
          const codePayload = extractWriteCodePayload(tc.args)
          if (codePayload) {
            const syms = extractSymbolsFromCode(codePayload, 12)
            for (const s of syms) {
              const sk = s.toLowerCase()
              if (!bucket.modifiedSymbolSet.has(sk)) {
                bucket.modifiedSymbolSet.add(sk)
                bucket.modifiedSymbols.push(s)
              }
              bucket.xParts.push(s)
            }
            for (const a of extractHighSelectivityAnchors(codePayload, 8)) {
              const ak = a.toLowerCase()
              if (!bucket.anchorSet.has(ak)) {
                bucket.anchorSet.add(ak)
                bucket.anchors.push(a)
              }
              bucket.xParts.push(a)
            }
          }
        } else if (isRead) {
          if (fp) {
            bucket.rawReadPaths.push(fp)
            bucket.xParts.push(basenameOfPath(fp) || fp)
          }
        } else if (tc.args && typeof tc.args === 'object') {
          const cmd = typeof tc.args.CommandLine === 'string' ? tc.args.CommandLine : ''
          if (cmd) {
            bucket.xParts.push(cmd.slice(0, 120))
            for (const a of extractHighSelectivityAnchors(cmd, 6)) {
              const ak = a.toLowerCase()
              if (!bucket.anchorSet.has(ak)) {
                bucket.anchorSet.add(ak)
                bucket.anchors.push(a)
              }
            }
          }
        }
      }
      continue
    }

    if (ev.type === 'tool/result') {
      const explicitTurn = Number(ev.data?.turn ?? ev.turn)
      if (Number.isInteger(explicitTurn) && explicitTurn > 0) {
        currentTurn = explicitTurn
      } else if (currentTurn === 0) {
        currentTurn = 1
      }
      sawAssistantOrToolInTurn = true

      const info = extractToolResultInfo(ev)
      // D2: Completely skip recall / local-kb results and recall echo blocks
      const isRecallEcho = (
        (info.callId && recallCallIds.has(info.callId))
        || (!info.callId && lastToolWasRecall)
        || isRecallOrKbToolCall(info.toolName, null)
        || RECALL_ECHO_TEXT_RE.test(info.rawText.slice(0, 512))
      )
      lastToolWasRecall = false
      if (isRecallEcho) continue

      // D1: Never index massive non-error tool/result bodies!
      // Extract isError status, high-selectivity error codes/ports from head, and <= 120-char summary (for errors or short results).
      const bucket = getTurnBucket(currentTurn, seq)
      if (info.isError) bucket.xParts.push('tool_error')

      const headForAnchors = info.rawText.slice(0, 2048)
      const resAnchors = extractHighSelectivityAnchors(headForAnchors, 8)
      for (const a of resAnchors) {
        const ak = a.toLowerCase()
        if (!bucket.anchorSet.has(ak)) {
          bucket.anchorSet.add(ak)
          bucket.anchors.push(a)
        }
        bucket.xParts.push(a)
      }

      if (info.isError || info.rawText.length <= D1_LARGE_RESULT_THRESHOLD) {
        const compactSummary = info.rawText.replace(/\s+/g, ' ').trim().slice(0, D1_MAX_SUMMARY_CHARS)
        if (compactSummary) bucket.xParts.push(compactSummary)
      }
    }
  }

  // Resolve consistent short file paths across the whole session
  const dupBases = computeDuplicateBasenames(allWritePaths)
  const orderedBuckets = [...turnMap.values()].sort((a, b) => a.turn - b.turn)

  // Map bare filenames to a unique parent/basename if the session also wrote a disambiguated path for the same basename
  const uniqueShortByBase = new Map()
  for (const rp of allWritePaths) {
    const sp = normalizeShortFilePath(rp, dupBases)
    if (!sp) continue
    const baseLower = basenameOfPath(rp).toLowerCase()
    const spLower = sp.toLowerCase()
    if (!uniqueShortByBase.has(baseLower)) {
      uniqueShortByBase.set(baseLower, sp)
    } else if (spLower.includes('/') && !uniqueShortByBase.get(baseLower).includes('/')) {
      uniqueShortByBase.set(baseLower, sp)
    }
  }

  const turns = []
  const df = new Map()
  const entityWriteTurns = new Map() // canonicalKey -> { display, kind, turns: number[] }
  const entityLatestWriteTurnMap = new Map() // canonicalKey -> { turn, display, kind }
  let totalWeightedLen = 0

  for (const bucket of orderedBuckets) {
    const userText = bucket.uParts.join('\n').trim()
    const assistantText = bucket.aParts.join('\n').trim()
    const xText = bucket.xParts.join(' ').trim()

    const modifiedFiles = []
    const modifiedFileSet = new Set()
    const modifiedEntityKeys = new Set()
    const modifiedCanonicalEntities = []
    const seenCanonical = new Set()

    for (const rp of bucket.rawWritePaths) {
      let shortPath = normalizeShortFilePath(rp, dupBases)
      const base = basenameOfPath(rp)
      const baseLower = base.toLowerCase()
      if (!shortPath.includes('/') && !dupBases.has(baseLower) && uniqueShortByBase.has(baseLower)) {
        shortPath = uniqueShortByBase.get(baseLower)
      }
      if (!shortPath) continue
      const canonicalKey = shortPath.toLowerCase()
      if (!modifiedFileSet.has(canonicalKey)) {
        modifiedFileSet.add(canonicalKey)
        modifiedFiles.push(shortPath)
      }
      modifiedEntityKeys.add(canonicalKey)
      if (baseLower) modifiedEntityKeys.add(baseLower)
      const fullNorm = splitPathSegments(rp).join('/').toLowerCase()
      if (fullNorm) modifiedEntityKeys.add(fullNorm)

      if (!seenCanonical.has(canonicalKey)) {
        seenCanonical.add(canonicalKey)
        modifiedCanonicalEntities.push({ key: canonicalKey, display: shortPath, kind: 'file' })
      }
    }

    const modifiedSymbolKeys = new Set()
    for (const sym of bucket.modifiedSymbols) {
      const sk = sym.toLowerCase()
      modifiedSymbolKeys.add(sk)
      const symEntityKey = `sym:${sk}`
      if (!seenCanonical.has(symEntityKey)) {
        seenCanonical.add(symEntityKey)
        modifiedCanonicalEntities.push({ key: symEntityKey, display: sym, kind: 'symbol' })
      }
    }

    // Update global entityWriteTurns & entityLatestWriteTurnMap
    for (const ent of modifiedCanonicalEntities) {
      let rec = entityWriteTurns.get(ent.key)
      if (!rec) {
        rec = { display: ent.display, kind: ent.kind, turns: [] }
        entityWriteTurns.set(ent.key, rec)
      }
      if (rec.turns[rec.turns.length - 1] !== bucket.turn) {
        rec.turns.push(bucket.turn)
      }
      entityLatestWriteTurnMap.set(ent.key, {
        turn: bucket.turn,
        display: rec.display,
        kind: rec.kind,
      })
    }

    // Read-only files (excluding files modified in this turn)
    const readFiles = []
    const readEntityKeys = new Set()
    const seenRead = new Set()
    for (const rp of bucket.rawReadPaths) {
      const base = basenameOfPath(rp)
      const baseLower = base.toLowerCase()
      if (!baseLower || modifiedEntityKeys.has(baseLower)) continue
      readEntityKeys.add(baseLower)
      const fullNorm = splitPathSegments(rp).join('/').toLowerCase()
      if (fullNorm) readEntityKeys.add(fullNorm)
      if (!seenRead.has(baseLower)) {
        seenRead.add(baseLower)
        readFiles.push(base)
      }
    }

    // Zone term frequencies
    const uStats = countIndexTerms(userText)
    const aStats = countIndexTerms(assistantText)
    const xStats = countIndexTerms(xText)
    const weightedLen = WEIGHT_U * uStats.total + WEIGHT_A * aStats.total + WEIGHT_X * xStats.total
    totalWeightedLen += weightedLen

    // Document frequency across all 3 zones
    const turnTerms = new Set([...uStats.tf.keys(), ...aStats.tf.keys(), ...xStats.tf.keys()])
    for (const tok of turnTerms) {
      df.set(tok, (df.get(tok) || 0) + 1)
    }

    // Bounded discrete salience multiplier M_sal(t) ∈ {1.0, 1.15, 1.25}
    let salienceMult = 1.0
    if (bucket.hasCorrection) {
      salienceMult = 1.25
    } else if (modifiedFiles.length > 0 || bucket.hasOpenItemOrTodo) {
      salienceMult = 1.15
    }

    const allLowerText = normalizeText(`${userText}\n${assistantText}\n${xText}`)

    turns.push({
      turn: bucket.turn,
      minSeq: bucket.minSeq,
      maxSeq: bucket.maxSeq,
      userText,
      assistantText,
      xText,
      allLowerText,
      tfU: uStats.tf,
      tfA: aStats.tf,
      tfX: xStats.tf,
      weightedLen,
      modifiedFiles,
      modifiedEntityKeys,
      modifiedSymbols: bucket.modifiedSymbols,
      modifiedSymbolKeys,
      modifiedCanonicalEntities,
      readFiles,
      readEntityKeys,
      anchors: bucket.anchors,
      anchorKeys: bucket.anchorSet,
      salienceMult,
    })
  }

  const N = turns.length
  const avgDocLen = N > 0 ? Math.max(1, totalWeightedLen / N) : 1
  const turnByNumber = new Map(turns.map((t) => [t.turn, t]))

  return {
    version: 2,
    N,
    avgDocLen,
    df,
    turns,
    turnByNumber,
    turnToSpan,
    entityWriteTurns,
    entityLatestWriteTurnMap,
  }
}

// ============================================================================
// 5. KWIC 200-Char Dynamic Centered Preview (`buildKwicSnippet`)
// ============================================================================

function findBestHighlightPos(text, terms, anchors, idfMap, extraHints = []) {
  const lower = text.toLowerCase()
  if (!lower) return -1

  // 1. Prefer exact technical anchor match in Assistant prose
  for (const a of anchors) {
    const needle = typeof a === 'string' ? a.toLowerCase() : String(a?.norm || a?.value || '').toLowerCase()
    if (!needle) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0) return idx
    // For paths, fall back to basename
    if (needle.includes('/')) {
      const base = basenameOfPath(needle)
      if (base) {
        const bIdx = lower.indexOf(base)
        if (bIdx >= 0) return bIdx
      }
    }
  }

  // 2. Highest-IDF query term match
  const sortedTerms = [...terms].sort((a, b) => {
    const ia = idfMap ? (idfMap.get(a) || 0) : a.length
    const ib = idfMap ? (idfMap.get(b) || 0) : b.length
    return ib - ia
  })
  for (const t of sortedTerms) {
    const needle = String(t || '').toLowerCase()
    if (!needle) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0) return idx
  }

  // 3. Optional extra hints (e.g. companion entity name like `billing.js`)
  for (const hint of extraHints) {
    const needle = String(hint || '').toLowerCase()
    if (!needle) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0) return idx
  }

  return -1
}

/**
 * Build a `<= 200`-char KWIC snippet:
 * - User: first <= 60 chars
 * - Assistant: centered `[pos - 50, pos + 90]` (<= 140 chars) around the highest-IDF term or anchor
 */
export function buildKwicSnippet(turnDoc, queryInfo = {}, idfMap = null, opts = {}) {
  const maxTotal = Math.max(40, Number(opts.maxTotal) || 200)
  const maxUser = Math.min(Number(opts.maxUser) || 60, Math.floor(maxTotal * 0.45))
  const defaultMaxAsst = maxTotal > 200 ? Math.max(140, maxTotal - 40) : 140
  const maxAsst = Math.min(Number(opts.maxAssistant) || defaultMaxAsst, maxTotal)

  let rawUser = ''
  let rawAsst = ''
  if (typeof turnDoc === 'string') {
    rawAsst = turnDoc
  } else if (turnDoc && typeof turnDoc === 'object') {
    rawUser = String(turnDoc.userText ?? turnDoc.user ?? '')
    rawAsst = String(turnDoc.assistantText ?? turnDoc.assistant ?? '')
  }

  const uClean = rawUser.replace(/\s+/g, ' ').trim()
  const aClean = rawAsst.replace(/\s+/g, ' ').trim()

  let terms = []
  let anchors = []
  if (typeof queryInfo === 'string') {
    const q = extractQueryTerms(queryInfo)
    terms = q.terms
    anchors = q.anchors
  } else if (Array.isArray(queryInfo)) {
    terms = queryInfo.map((x) => String(x || '').toLowerCase()).filter(Boolean)
  } else if (queryInfo && typeof queryInfo === 'object') {
    terms = Array.isArray(queryInfo.terms) ? queryInfo.terms : []
    anchors = Array.isArray(queryInfo.anchors) ? queryInfo.anchors : []
  }

  const extraHints = Array.isArray(opts.extraHints) ? opts.extraHints : []

  const sliceAssistant = (budget) => {
    if (!aClean || budget <= 0) return ''
    if (aClean.length <= budget) return aClean

    const pos = findBestHighlightPos(aClean, terms, anchors, idfMap, extraHints)
    if (pos < 0) {
      return `${stripLoneSurrogates(aClean.slice(0, Math.max(1, budget - 1))).trimEnd()}…`
    }

    // Center around [pos - 50, pos + 90] clamped to `budget`
    let start = Math.max(0, pos - 50)
    const hasLeadEllipsis = start > 0
    const availAfterLead = budget - (hasLeadEllipsis ? 1 : 0)
    let end = Math.min(aClean.length, start + availAfterLead)
    if (end - start < availAfterLead && start > 0) {
      start = Math.max(0, end - availAfterLead)
    }
    const lead = start > 0
    const trail = end < aClean.length
    const innerBudget = Math.max(1, budget - (lead ? 1 : 0) - (trail ? 1 : 0))
    end = Math.min(aClean.length, start + innerBudget)

    const core = stripLoneSurrogates(aClean.slice(start, end))
    return `${lead ? '…' : ''}${core}${trail ? '…' : ''}`
  }

  if (uClean && aClean) {
    const uPart = uClean.length <= maxUser
      ? uClean
      : `${stripLoneSurrogates(uClean.slice(0, Math.max(1, maxUser - 1))).trimEnd()}…`
    const prefix = `U: ${uPart} | A: `
    const aBudget = Math.min(maxAsst, Math.max(0, maxTotal - prefix.length))
    const aPart = sliceAssistant(aBudget)
    const combined = `${prefix}${aPart}`
    return combined.length <= maxTotal
      ? combined
      : `${stripLoneSurrogates(combined.slice(0, maxTotal - 1))}…`
  }

  if (uClean) {
    const prefix = 'U: '
    const avail = Math.max(1, maxTotal - prefix.length)
    return uClean.length <= avail
      ? `${prefix}${uClean}`
      : `${prefix}${stripLoneSurrogates(uClean.slice(0, avail - 1)).trimEnd()}…`
  }

  if (aClean) {
    const prefix = 'A: '
    const avail = Math.min(maxAsst, Math.max(1, maxTotal - prefix.length))
    return `${prefix}${sliceAssistant(avail)}`
  }

  return ''
}

// ============================================================================
// 6. Zoned BM25 + Polarity Anchor + 6+2 Co-Retrieval Search Engine
// ============================================================================

function computeAnchorPolarity(anchor, turnDoc) {
  const norm = anchor.norm
  if (!norm) return 0

  // Check write polarity (w_pol = 2.5)
  if (anchor.kind === 'file' || anchor.kind === 'path') {
    if (turnDoc.modifiedEntityKeys.has(norm)) return POLARITY_MODIFIED
    if (anchor.kind === 'path') {
      const suffix = `/${norm}`
      for (const mk of turnDoc.modifiedEntityKeys) {
        if (mk === norm || mk.endsWith(suffix)) return POLARITY_MODIFIED
      }
      const base = basenameOfPath(norm)
      if (base && turnDoc.modifiedEntityKeys.has(base)) return POLARITY_MODIFIED
    }
  } else if (anchor.kind === 'symbol') {
    if (turnDoc.modifiedSymbolKeys.has(norm)) return POLARITY_MODIFIED
  } else if (anchor.kind === 'slug') {
    for (const mk of turnDoc.modifiedEntityKeys) {
      if (mk === norm || mk.includes(`/${norm}/`) || mk.startsWith(`${norm}/`) || mk.includes(norm)) {
        return POLARITY_MODIFIED
      }
    }
  }

  // Check read / mention polarity across U/A/X (w_pol = 1.0)
  if (turnDoc.anchorKeys.has(norm) || turnDoc.readEntityKeys.has(norm)) {
    return POLARITY_MENTION
  }
  if (anchor.kind === 'path') {
    const base = basenameOfPath(norm)
    if (base && turnDoc.readEntityKeys.has(base)) return POLARITY_MENTION
  }
  if (turnDoc.allLowerText.includes(norm)) {
    return POLARITY_MENTION
  }

  return 0
}

function buildSpanLookup(index, backfillEntries) {
  const ranges = []
  if (Array.isArray(backfillEntries)) {
    for (const entry of backfillEntries) {
      if (!entry || typeof entry !== 'object') continue
      const span = String(entry.span || '').trim()
      if (!span) continue
      const r = parseTurnsRangeSpec(entry.turns)
      if (r) ranges.push({ from: r.from, to: r.to, span })
    }
  }
  return (turnNum) => {
    for (const r of ranges) {
      if (turnNum >= r.from && turnNum <= r.to) return r.span
    }
    return index.turnToSpan?.get(turnNum) || ''
  }
}

function findParentSessionHints(parentBackfills, queryInfo, limit = 3) {
  if (!Array.isArray(parentBackfills) || parentBackfills.length === 0) return []
  const hints = []
  const flatEntries = []

  for (const item of parentBackfills) {
    if (!item || typeof item !== 'object') continue
    if (Array.isArray(item.entries)) {
      for (const e of item.entries) {
        if (e && typeof e === 'object') flatEntries.push({ sessionId: item.sessionId || '', entry: e })
      }
    } else if (item.span || item.facets) {
      flatEntries.push({ sessionId: item.sessionId || '', entry: item })
    }
  }

  for (const { sessionId, entry } of flatEntries) {
    const facets = entry.facets && typeof entry.facets === 'object' ? entry.facets : null
    const mFiles = facets?.m && typeof facets.m === 'object' ? Object.keys(facets.m) : []
    const rFiles = Array.isArray(facets?.r) ? facets.r : []
    const syms = Array.isArray(facets?.sym) ? facets.sym : []
    const ancs = Array.isArray(facets?.anc) ? facets.anc : []
    const haystack = normalizeText([
      ...mFiles,
      ...rFiles,
      ...syms,
      ...ancs,
      ...(Array.isArray(entry.topics) ? entry.topics : []),
      String(entry.summary || ''),
    ].join(' '))

    const matched = []
    let score = 0
    for (const a of queryInfo.anchors) {
      const mHit = mFiles.some((f) => f.toLowerCase().includes(a.norm) || basenameOfPath(f).toLowerCase() === a.norm)
        || syms.some((s) => s.toLowerCase() === a.norm)
      if (mHit) {
        score += 3
        matched.push(a.value)
      } else if (haystack.includes(a.norm)) {
        score += 1.5
        matched.push(a.value)
      }
    }
    for (const t of queryInfo.terms) {
      if (haystack.includes(t)) {
        score += 1
        if (matched.length < 6) matched.push(t)
      }
    }
    if (score > 0) {
      hints.push({
        sessionId,
        span: String(entry.span || ''),
        turns: String(entry.turns || ''),
        score: round3(score),
        matched: [...new Set(matched)].slice(0, 6),
        summaryLine: facets ? formatFacetSummaryLine(facets, 140) : '',
      })
    }
  }

  hints.sort((a, b) => b.score - a.score)
  return hints.slice(0, limit)
}

/**
 * Search a `CompactTurnIndex` using Zoned BM25 + query-length damping +
 * polarity-aware log-saturated anchors + bounded salience modulation +
 * 6 Main + 2 Latest-Write Companion Slots (Co-Retrieval).
 */
export function searchCompactTurnIndex(index, rawQuery, opts = {}) {
  const t0 = nowMs()
  const q = extractQueryTerms(rawQuery)
  const maxMain = Math.max(1, Number(opts.maxMain) || 6)
  const maxCompanion = Math.max(0, opts.maxCompanion === undefined ? 2 : Number(opts.maxCompanion))
  const maxSnippetChars = Math.max(60, Number(opts.maxSnippetChars) || 200)

  if (!index || !Array.isArray(index.turns) || index.turns.length === 0 || q.isEmpty) {
    return {
      emptyQuery: q.isEmpty,
      query: String(rawQuery ?? ''),
      terms: q.terms,
      anchors: q.anchors,
      hits: [],
      mainHits: [],
      companionHits: [],
      evolutionChain: [],
      parentHints: !q.isEmpty ? findParentSessionHints(opts.parentBackfills, q) : [],
      searchMs: round3(nowMs() - t0),
      totalTurnsIndexed: Array.isArray(index?.turns) ? index.turns.length : 0,
    }
  }

  const { N, avgDocLen, df, turns, turnByNumber, entityWriteTurns, entityLatestWriteTurnMap } = index
  const termCount = q.terms.length
  const lengthDamping = 1 / Math.sqrt(Math.max(1, termCount))

  // Precompute IDF for query terms
  const idfMap = new Map()
  for (const g of q.terms) {
    const docFreq = df.get(g) || 0
    if (docFreq > 0) {
      idfMap.set(g, Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5)))
    }
  }

  // Score every turn
  const scored = []
  for (const doc of turns) {
    let bm25Raw = 0
    if (idfMap.size > 0) {
      const normFactor = BM25_K1 * (1 - BM25_B + BM25_B * (doc.weightedLen / avgDocLen))
      for (const [g, idf] of idfMap) {
        const tfU = doc.tfU.get(g) || 0
        const tfA = doc.tfA.get(g) || 0
        const tfX = doc.tfX.get(g) || 0
        if (tfU === 0 && tfA === 0 && tfX === 0) continue
        const tfW = WEIGHT_U * tfU + WEIGHT_A * tfA + WEIGHT_X * tfX
        bm25Raw += idf * ((tfW * (BM25_K1 + 1)) / (tfW + normFactor))
      }
    }
    const bm25Score = bm25Raw * lengthDamping

    let polSum = 0
    for (const a of q.anchors) {
      polSum += computeAnchorPolarity(a, doc)
    }
    const anchorScore = polSum > 0 ? ANCHOR_LOG_SCALE * Math.log(1 + polSum) : 0

    const baseScore = bm25Score + anchorScore
    if (baseScore <= 0) continue

    const finalScore = baseScore * doc.salienceMult
    scored.push({
      doc,
      score: finalScore,
      bm25Score,
      anchorScore,
    })
  }

  // Sort by descending score, tie-break by newer turn
  scored.sort((a, b) => (b.score - a.score) || (b.doc.turn - a.doc.turn))
  const topMain = scored.slice(0, maxMain)
  const mainTurnSet = new Set(topMain.map((s) => s.doc.turn))

  // Co-Retrieval temporal superseding analysis on Top-6 main hits
  const companionCandidates = new Map() // latestTurn -> { turn, entity, entityKey, kind, priority, triggerScore }
  const latestEntitiesByTurn = new Map() // turn -> string[] (entities for which this turn is the latest write of a superseded earlier hit)
  const evolutionEntities = new Map() // entityKey -> { entity, turns, latestTurn }
  const mainLaterInfo = new Map() // turn -> { laterModifiedBy, laterModifiedEntities }

  for (const item of topMain) {
    const doc = item.doc
    const laterList = []
    let maxLaterTurn = null

    for (const ent of doc.modifiedCanonicalEntities) {
      const latest = entityLatestWriteTurnMap.get(ent.key)
      if (!latest || latest.turn <= doc.turn) continue

      laterList.push({ entity: latest.display, entityKey: ent.key, kind: ent.kind, latestTurn: latest.turn })
      if (maxLaterTurn === null || latest.turn > maxLaterTurn) {
        maxLaterTurn = latest.turn
      }

      const writeHist = entityWriteTurns.get(ent.key)
      if (writeHist && writeHist.turns.length >= 2) {
        const cleanTurns = [...writeHist.turns]
        const compactChain = cleanTurns.length <= 4
          ? cleanTurns.map((t) => `@turn:${t}`).join(' -> ')
          : `@turn:${cleanTurns[0]} -> ... -> ${cleanTurns.slice(-2).map((t) => `@turn:${t}`).join(' -> ')}`
        evolutionEntities.set(ent.key, {
          entity: writeHist.display,
          kind: ent.kind,
          turns: cleanTurns,
          totalTurns: cleanTurns.length,
          compactChain,
          latestTurn: latest.turn,
        })
      }

      if (!latestEntitiesByTurn.has(latest.turn)) latestEntitiesByTurn.set(latest.turn, [])
      const arr = latestEntitiesByTurn.get(latest.turn)
      if (!arr.includes(latest.display)) arr.push(latest.display)

      if (!mainTurnSet.has(latest.turn)) {
        const kindPriority = ent.kind === 'file' ? 2 : 1
        const prev = companionCandidates.get(latest.turn)
        if (
          !prev
          || kindPriority > prev.priority
          || (kindPriority === prev.priority && item.score > prev.triggerScore)
        ) {
          companionCandidates.set(latest.turn, {
            turn: latest.turn,
            entity: latest.display,
            entityKey: ent.key,
            kind: ent.kind,
            priority: kindPriority,
            triggerScore: item.score,
          })
        }
      }
    }

    if (laterList.length > 0) {
      // Prioritize file superseding over symbol superseding when selecting headline laterModifiedBy
      const fileLater = laterList.filter((x) => x.kind === 'file')
      const chosenMax = fileLater.length > 0
        ? Math.max(...fileLater.map((x) => x.latestTurn))
        : maxLaterTurn
      mainLaterInfo.set(doc.turn, {
        laterModifiedBy: chosenMax,
        laterModifiedEntities: laterList.map(({ entity, latestTurn }) => ({ entity, latestTurn })),
      })
    }
  }

  // Pick up to `maxCompanion` (default 2) promoted latest-write companion turns
  const promotedCompanions = [...companionCandidates.values()]
    .sort((a, b) => (b.priority - a.priority) || (b.triggerScore - a.triggerScore) || (b.turn - a.turn))
    .slice(0, maxCompanion)

  const resolveSpan = buildSpanLookup(index, opts.backfillEntries)

  const formatHit = (doc, { score, bm25Score, anchorScore, slot, rankIdx = 0, latestWriteOf = null }) => {
    const laterInfo = mainLaterInfo.get(doc.turn) || { laterModifiedBy: null, laterModifiedEntities: [] }
    const latestWriteEntities = latestEntitiesByTurn.get(doc.turn) || []
    const primaryLatest = latestWriteOf || (latestWriteEntities.length > 0 ? latestWriteEntities[0] : null)

    const tags = []
    if (laterInfo.laterModifiedBy !== null) {
      tags.push(`[⚠️ LATER_MODIFIED -> @turn:${laterInfo.laterModifiedBy}]`)
    }
    if (primaryLatest) {
      tags.push(`[★ LATEST_WRITE of ${primaryLatest}]`)
    }

    const isTopOrCompanion = slot === 'companion' || rankIdx < 2 || primaryLatest !== null
    const topFloor = Math.max(Number(opts.topSnippetChars) || 320, maxSnippetChars)
    const effectiveSnippetMax = isTopOrCompanion
      ? topFloor
      : maxSnippetChars
    const extraHints = primaryLatest ? [primaryLatest, ...doc.modifiedFiles, ...doc.modifiedSymbols] : [...doc.modifiedFiles]
    const snippet = buildKwicSnippet(doc, q, idfMap, {
      maxTotal: effectiveSnippetMax,
      maxUser: isTopOrCompanion ? 80 : 55,
      extraHints,
    })

    return {
      turn: doc.turn,
      span: resolveSpan(doc.turn),
      score: round3(score),
      bm25Score: round3(bm25Score),
      anchorScore: round3(anchorScore),
      salienceMult: doc.salienceMult,
      slot,
      isCompanion: slot === 'companion',
      modifiedFiles: [...doc.modifiedFiles],
      modifiedSymbols: [...doc.modifiedSymbols],
      readFiles: [...doc.readFiles],
      anchors: [...doc.anchors],
      laterModifiedBy: laterInfo.laterModifiedBy,
      laterModifiedEntities: laterInfo.laterModifiedEntities,
      latestWriteOf: primaryLatest,
      latestWriteEntities,
      tags,
      snippet,
    }
  }

  const mainHits = topMain.map((s, idx) => formatHit(s.doc, {
    score: s.score,
    bm25Score: s.bm25Score,
    anchorScore: s.anchorScore,
    slot: 'main',
    rankIdx: idx,
  }))

  const companionHits = []
  for (const cand of promotedCompanions) {
    const doc = turnByNumber.get(cand.turn)
    if (!doc) continue
    companionHits.push(formatHit(doc, {
      score: 0,
      bm25Score: 0,
      anchorScore: 0,
      slot: 'companion',
      latestWriteOf: cand.entity,
    }))
  }

  const hits = [...mainHits, ...companionHits]
  const evolutionChain = [...evolutionEntities.values()].sort(
    (a, b) => ((b.kind === 'file' ? 1 : 0) - (a.kind === 'file' ? 1 : 0)) || (b.latestTurn - a.latestTurn),
  )
  const parentHints = findParentSessionHints(opts.parentBackfills, q)

  return {
    emptyQuery: false,
    query: String(rawQuery ?? ''),
    terms: q.terms,
    anchors: q.anchors,
    hits,
    mainHits,
    companionHits,
    evolutionChain,
    parentHints,
    searchMs: round3(nowMs() - t0),
    totalTurnsIndexed: N,
  }
}
