#!/usr/bin/env node
/**
 * Deterministic zero-exemption privacy & hygiene scanner for the public portfolio.
 * Blocks local user/encoded/OS-profile/volume paths, private/Tailnet/LAN/link-local/ULA IPs,
 * non-whitelisted internal service ports, local machine hostnames, private domain/character/channel
 * identifiers, data-URI and bare base64 image payloads, credential/token patterns, and
 * forbidden backup/report artifacts.
 *
 * Uses structural/whitelist rules + SHA-256 token digests so the scanner itself never
 * embeds sensitive plaintext literals or reverse-crackable port hashes.
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist'])
const SAFE_USER_SEGMENTS = new Set([
  'user', 'users', 'dev', 'example', 'alice', 'bob', 'test', 'runner',
  'workspace', 'yourname', 'your-user', 'placeholder', 'public', 'default',
])

const FORBIDDEN_PATH_SEGMENT_RE = /^(?:\.bak(?:$|[.-])|\.backup|_backup$|\.env(?:\.|$)|\.credentials\.yaml$|secrets?$)|(?:\.bak(?:$|[.-])|\.broken(?:$|[.-]))/i
const FORBIDDEN_FILENAMES = new Set([
  'MIGRATION.md',
  'PROGRESS.md',
  'VERIFY.md',
  'sidecar-enrichment-staging-3rounds-report.md',
  'verify-main-session-topics.mjs',
  'sync-staging.cjs',
  'session-cleanup.mjs',
  'three-end-sync.test.mjs',
  'three-end-hash.test.mjs',
])

const PLACEHOLDER_UUID_PREFIX_RE = /^(?:00000000-0000-|11111111-1111-|aaaaaaaa-aaaa-|deadbeef-|cafebabe-|12345678-1234-|ffffffff-ffff-)/i
const REPEATED_GROUP_UUID_RE = /^([0-9a-f])\1{7}-([0-9a-f])\2{3}-([0-9a-f])\3{3}-([0-9a-f])\4{3}-([0-9a-f])\5{11}$/i

// Standard well-known service ports & synthetic example port range allowed in public code/tests.
// Any other port in URL, loopback, CLI, config, or port-list contexts is blocked without storing port hashes.
const ALLOWED_STANDARD_PORTS = new Set([80, 443, 3000, 5432, 6379, 8000, 8080, 8443])
const ALLOWED_EXAMPLE_PORT_MIN = 18080
const ALLOWED_EXAMPLE_PORT_MAX = 18299

export function isAllowedPort(numStr) {
  const n = Number(numStr)
  if (!Number.isInteger(n) || n < 1 || n > 65535) return true
  return ALLOWED_STANDARD_PORTS.has(n) || (n >= ALLOWED_EXAMPLE_PORT_MIN && n <= ALLOWED_EXAMPLE_PORT_MAX)
}

const STRUCTURAL_RULES = [
  {
    id: 'local-user-path',
    desc: 'Absolute, encoded, OS profile, or mounted volume local path',
    check(line) {
      const hits = []
      const winRe = /[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9._-]+)/gi
      const posixRe = /(?:^|[\s"'`(=,\[])\/(?:Users|home)\/([A-Za-z0-9._-]+)/g
      for (const re of [winRe, posixRe]) {
        let m
        while ((m = re.exec(line)) !== null) {
          const seg = String(m[1] || '').toLowerCase()
          if (seg && !SAFE_USER_SEGMENTS.has(seg) && !seg.startsWith('<')) {
            hits.push(m[0].trim())
          }
        }
      }
      const encodedDashRe = /--[A-Za-z]-Users-([A-Za-z0-9._-]+)(?:--)?|--(?:Users|home)-([A-Za-z0-9._-]+)--/gi
      let em
      while ((em = encodedDashRe.exec(line)) !== null) {
        const seg = String(em[1] || em[2] || '').replace(/-+$/, '').toLowerCase()
        if (seg && !SAFE_USER_SEGMENTS.has(seg) && !seg.startsWith('<')) {
          hits.push(em[0].trim())
        }
      }
      const encodedDriveRe = /(?:^|[\s"'`(=,\[\\/])(?:--)?[A-Za-z]--Users-([A-Za-z0-9._]+)(?=-|$|[\s"'`),\]\\/])/gi
      while ((em = encodedDriveRe.exec(line)) !== null) {
        const seg = String(em[1] || '').toLowerCase()
        if (seg && !SAFE_USER_SEGMENTS.has(seg) && !seg.startsWith('<')) {
          hits.push(em[0].trim())
        }
      }
      const appDataRe = /(?:\bApp(?:Data)[\\/](?:Roaming|Local|LocalLow)(?:[\\/][^\s"'`)\]]*)?|\bApp(?:Data)\\[A-Za-z0-9._-]+|[\\/]App(?:Data)(?=$|[\s"'`),\]\\]))/gi
      for (const am of line.matchAll(appDataRe)) {
        hits.push(am[0].trim())
      }
      const volumesRe = /(?:^|[\s"'`(=,\[])\/Vol(?:umes)\/(?!<)[^\s"'`),\]\/]+/g
      for (const vm of line.matchAll(volumesRe)) {
        hits.push(vm[0].trim())
      }
      return hits
    },
  },
  {
    id: 'private-ip',
    desc: 'Private / Tailnet / LAN / Link-Local IPv4 or Link-Local / ULA IPv6 address',
    check(line) {
      const hits = []
      const v4Re = /\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})\b/g
      const v6Re = /(?:^|[^0-9a-fA-F:])((?:fe[89ab][0-9a-f]|f[cd][0-9a-f]{2}):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?:%[A-Za-z0-9._-]+)?)(?![0-9a-fA-F:])/gi
      const m4 = line.match(v4Re)
      if (m4) hits.push(...m4)
      for (const m6 of line.matchAll(v6Re)) {
        hits.push(m6[1])
      }
      return hits
    },
  },
  {
    id: 'private-hostname',
    desc: 'Local machine hostnames (Windows/Apple/mDNS/Tailscale MagicDNS)',
    check(line) {
      const hits = []
      const patterns = [
        /\b(?:DESKTOP|LAPTOP)-[A-Za-z0-9]{4,}\b/gi,
        /\bWIN-(?!(?:x64|x86|arm64|ia32|win32)\b)[A-Za-z0-9]{5,}\b/gi,
        /\b[A-Za-z0-9_-]*Mac(?:Book)[A-Za-z0-9._-]*\b/gi,
        /\b[a-z0-9][a-z0-9-]{0,62}\.(?:ts\.net|local)\b/gi,
      ]
      for (const re of patterns) {
        const m = line.match(re)
        if (m) hits.push(...m)
      }
      return hits
    },
  },
  {
    id: 'internal-port',
    desc: 'Non-whitelisted internal service port in URL, loopback, CLI, or config context',
    check(line) {
      const hits = []
      const seen = new Set()
      const pushPort = (numStr, display) => {
        if (!numStr || isAllowedPort(numStr)) return
        if (!seen.has(numStr)) {
          seen.add(numStr)
          hits.push(display || numStr)
        }
      }

      for (const m of line.matchAll(/(?:https?|wss?|tcp|ftp|socks5?|grpc|redis|postgres(?:ql)?|mysql|mongodb):\/\/(?:\[[0-9a-f:]+\]|[A-Za-z0-9._-]+):(\d{2,5})\b/gi)) {
        pushPort(m[1], m[0])
      }
      for (const m of line.matchAll(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|(?:\d{1,3}\.){3}\d{1,3}):(\d{2,5})\b|\[::1\]:(\d{2,5})\b|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|dev|app|ai|cn|local|internal|lan|home|arpa):(\d{2,5})\b/gi)) {
        pushPort(m[1] || m[2] || m[3], m[0])
      }
      for (const m of line.matchAll(/(?:^|[\s(`\[（【，、/\u4e00-\u9fff])\:(\d{4,5})\b/g)) {
        pushPort(m[1], `:${m[1]}`)
      }
      for (const m of line.matchAll(/(?:^|[\s(\[,=:{])(['"]):(\d{4,5})\1/g)) {
        pushPort(m[2], `:${m[2]}`)
      }
      for (const m of line.matchAll(/(?:(?:^|[^\w])["']?(?:(?:local|server|service|listen|bind|target|proxy|relay|gateway|http|ws|api|host|upstream))?port|(?:_|-)port)["']?(?:\s*[=:]\s*|\s+)(\d{2,5})\b/gi)) {
        pushPort(m[1], m[0].trim())
      }
      for (const m of line.matchAll(/\b(?:listen|bind|proxy|relay|gateway)\s*[=:]\s*(\d{4,5})\b|(?:\b(?:listen|bind)\s+|端口\s*[=:]?\s*)(\d{4,5})\b/gi)) {
        pushPort(m[1] || m[2], m[0].trim())
      }
      for (const m of line.matchAll(/\b(\d{4,5})-(?:down|up|port|local|relay|api|proxy|server|staging|prod|dev|health|http|ws)\b/gi)) {
        pushPort(m[1], m[0])
      }
      if (/\b(?:(?:loopback|forbidden|allowed|blocked|local|service|internal|server|listen|target|default|extra|custom)_?ports?|LOOPBACK_PORTS|FORBIDDEN_PORTS|[a-z0-9]+_ports?)\b|\bports?\s*(?:[=:]\s*|of\s+)\[/i.test(line)) {
        for (const arr of line.matchAll(/\[([0-9,\s]+)\]/g)) {
          for (const num of arr[1].match(/\d{2,5}/g) || []) {
            pushPort(num, `port:${num}`)
          }
        }
      }
      return hits
    },
  },
  {
    id: 'real-uuid',
    desc: 'Non-placeholder UUID (v1-v8)',
    check(line) {
      const hits = []
      const re = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
      for (const m of line.matchAll(re)) {
        const u = m[0]
        if (!PLACEHOLDER_UUID_PREFIX_RE.test(u) && !REPEATED_GROUP_UUID_RE.test(u)) {
          hits.push(u)
        }
      }
      return hits
    },
  },
  {
    id: 'real-kb-note-id',
    desc: 'Non-demo local-kb note identifier',
    check(line) {
      const re = /\bn_202\d{5}_(?!demo\d*\b)[a-z0-9]{4,}\b/gi
      return line.match(re) || []
    },
  },
  {
    id: 'base64-image',
    desc: 'Embedded data:image or bare base64 image payload (PNG/JPEG/WebP/GIF)',
    check(line) {
      const hits = []
      const dataUriRe = /data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=]{20,}/gi
      const m = line.match(dataUriRe)
      if (m) hits.push(...m.map((x) => `${x.slice(0, 48)}...(${x.length}c)`))
      const remainder = m ? line.replace(dataUriRe, ' ') : line
      const bareRe = /(?:iVBORw0KGgo[A-Za-z0-9+/=]{32,}|(?:^|[^A-Za-z0-9+/])(\/9j\/[A-Za-z0-9+/=]{36,})|\bUklGR[A-Za-z0-9+/=]{36,}|\bR0lGOD[ld]h[A-Za-z0-9+/=]{32,})/g
      for (const bm of remainder.matchAll(bareRe)) {
        const payload = bm[1] || bm[0]
        hits.push(`${payload.slice(0, 48)}...(${payload.length}c)`)
      }
      return hits
    },
  },
  {
    id: 'secret-or-key',
    desc: 'Potential private key, JWT, auth header, API token, or personal email',
    check(line) {
      const hits = []
      const patterns = [
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
        /\b(?:ghp_[A-Za-z0-9]{36}|gho_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{16,}|nvapi-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
        /\bsk-(?!demo|test|example|fake|placeholder|redacted)[A-Za-z0-9_-]{24,}\b/g,
        /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g,
        /\bBearer\s+(?!(?:token|redacted|example|demo|test|fake|placeholder|dummy|xxx+|<[^>]+>|\$\{?|\{\{)\b)[A-Za-z0-9._~+/-]{10,}=*/gi,
        /\bCookie:\s*(?!(?:redacted|example|demo|test|placeholder|<[^>]+>|\$\{?))[A-Za-z0-9_.-]+=[A-Za-z0-9._~%/+-]{8,}/gi,
        /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)|localhost|test\.local|users\.noreply\.github\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi,
      ]
      for (const re of patterns) {
        const m = line.match(re)
        if (m) hits.push(...m)
      }
      return hits
    },
  },
]

const hash16 = (s) => crypto.createHash('sha256').update(String(s).toLowerCase()).digest('hex').slice(0, 16)

// SHA-256 (16-hex) digests of banned private identifiers, relative workspace segments,
// and private CJK / mixed-script terms
const BANNED_ASCII_HASHES = new Set([
  'aafa8e8f9aed8462', '2656536f4a5785c7', 'e44abd01bea8cd60', 'c931355a81320081',
  '9c382fb5653e3f04', 'b545cc6cbc25758e', '60651b61b3540e4e', '1b06b7c6c5ef3f79',
  '2c23e3cf84852593', 'dabe55ae866c1cff', 'f68f5cfb016e637f', '78c0b13a459d293a',
  '12ae8aff8b402187', 'd8a451a7f30d8d87', 'a6d685f67ee84635', '1e60902d30c0fe53',
  'e4781e3f5945ef0b', '21b143fd095fa031', '510d9944995b0e2a', 'dd0d433f6fd66419',
  '82c5b949c468063f', 'fde6ab40e45bba5f', '11b814da2bc66408', 'eec4ce7c90b00d65',
  '98fdf4b76f25d751', '657f07c63f72823f', 'cc9c24c3ffebc5de', '493474f8721dc397',
  '729d64a06991b089', 'a69ad71068a44c20', '056d50bfd91ddd7e', '51e79ec98a812116',
  'bc70266b0c9aa031', 'c8a9b7766a9a2fc9',
])

const BANNED_PATH_PAIR_HASHES = new Set([
  'bf8c8854ef530e12',
])

const BANNED_MACRO_HASHES = new Set([
  '688787d8ff144c50',
])

const BANNED_CJK_HASHES = new Set([
  '82bcbcca5e2d0237', '6637fc93d5b5c9a9', '198e23f7080b3794', 'b0aa742d77daec93',
  '908462f088b842de', 'e3c81e2b2cab6f5c', 'ed9a9365bd96ea05', '2e3e538d08504f70',
  '1ee4592b3eab715f', 'c61fa4c65fa0056f', '805469960dd840a9', '8e7ee680b895230b',
  '1f0fc0905b40eebc', '003d86b994df34ec', '9f65ff2f94ece822', '1f993e416fe73dbf',
  '7ba5812b50898d2a', 'f315924b69902f09', '4f5d0b82a300f296', 'cc346bb181897604',
  '8ef12f7491f2e692', 'c26dfe5dbee2e113', 'cea0a4ffefda3f5a', 'e3a5fde9bf1047a4',
  '3a19fc54f42778bd', '6ac6674b5c8f43b2', '31fef76fb88e80e6', '63440b07cc48d04e',
  '4d0009a3fcf5a12b', 'aaaf02da9a2f79d7', '846ce2170606111e', '8d439007c6ee519a',
  'a37073c386ae44ac', '5b5fbdf97252d410', '035368e88b07c439', '982cf3dc76fabd77',
  'b46025deef6d6430', 'b6aab67aa275a771',
])

function decodeUnicodeEscapes(line) {
  if (!line.includes('\\u')) return line
  return line.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function checkHashedTokens(line) {
  const hits = []
  const seen = new Set()
  const addHit = (rule, token) => {
    const k = `${rule}:${token}`
    if (!seen.has(k)) {
      seen.add(k)
      hits.push({ rule, token })
    }
  }

  // 1. ASCII identifier, camelCase sub-parts, & compound slug tokens
  const asciiTokens = []
  for (const m of line.matchAll(/[A-Za-z0-9][A-Za-z0-9_-]{1,40}/g)) {
    const tok = m[0]
    asciiTokens.push({ tok, start: m.index, end: m.index + tok.length })
    if (BANNED_ASCII_HASHES.has(hash16(tok))) addHit('private-identifier', tok)
    const expanded = tok.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    if (expanded.includes('_') || expanded.includes('-')) {
      for (const part of expanded.split(/[_-]+/)) {
        if (part.length >= 4 && BANNED_ASCII_HASHES.has(hash16(part))) {
          addHit('private-identifier', part)
        }
      }
    }
  }
  for (let i = 0; i + 1 < asciiTokens.length; i += 1) {
    const a = asciiTokens[i]
    const b = asciiTokens[i + 1]
    const gap = line.slice(a.end, b.start)
    if (/^[ \t]+$/.test(gap)) {
      const slug = `${a.tok}-${b.tok}`
      if (BANNED_ASCII_HASHES.has(hash16(slug))) addHit('private-identifier', `${a.tok} ${b.tok}`)
    }
  }

  // 1b. Relative private workspace path pairs (drive-letterless) & root macro aliases
  for (const m of line.matchAll(/[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)+/g)) {
    const segs = m[0].split(/[\\/]+/).filter(Boolean)
    for (let i = 0; i + 1 < segs.length; i += 1) {
      const pair = `${segs[i]}/${segs[i + 1]}`
      if (BANNED_PATH_PAIR_HASHES.has(hash16(pair))) addHit('private-workspace-path', pair)
    }
  }
  for (const m of line.matchAll(/@([A-Za-z0-9_-]{2,24})\b/g)) {
    if (BANNED_MACRO_HASHES.has(hash16(m[1]))) addHit('private-workspace-macro', m[0])
  }
  for (const m of line.matchAll(/\broots\s*:\s*\{\s*([A-Za-z0-9_-]{2,24})\b/g)) {
    if (BANNED_MACRO_HASHES.has(hash16(m[1]))) addHit('private-workspace-macro', m[1])
  }

  // 2. CJK / mixed-script 2..7 char n-grams
  const runs = line.match(/[A-Za-z0-9\u4e00-\u9fff]{2,}/g) || []
  for (const run of runs) {
    if (!/[\u4e00-\u9fff]/.test(run)) continue
    const chars = Array.from(run)
    for (let i = 0; i < chars.length; i += 1) {
      for (let len = 2; len <= 7 && i + len <= chars.length; len += 1) {
        const sub = chars.slice(i, i + len).join('')
        if (BANNED_CJK_HASHES.has(hash16(sub))) addHit('private-term', sub)
      }
    }
  }

  return hits
}

function isBinaryBuffer(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 4096))
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true
  }
  return false
}

function listGitTrackedFiles(rootDir) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024,
    })
    return out.split('\0').map((s) => s.replace(/\\/g, '/').trim()).filter(Boolean)
  } catch {
    return []
  }
}

export function scanLine(rawLine) {
  const hits = []
  const decodedLine = decodeUnicodeEscapes(rawLine)
  const variants = decodedLine === rawLine ? [rawLine] : [rawLine, decodedLine]
  const reportedOnLine = new Set()

  for (const variant of variants) {
    for (const rule of STRUCTURAL_RULES) {
      for (const hit of rule.check(variant)) {
        const key = `${rule.id}:${hit}`
        if (!reportedOnLine.has(key)) {
          reportedOnLine.add(key)
          hits.push({ rule: rule.id, detail: hit })
        }
      }
    }
    for (const hit of checkHashedTokens(variant)) {
      const key = `${hit.rule}:${hit.token}`
      if (!reportedOnLine.has(key)) {
        reportedOnLine.add(key)
        hits.push({ rule: hit.rule, detail: hit.token })
      }
    }
  }
  return hits
}

export function scanRepo(rootDir = ROOT) {
  const violations = []
  const reportedArtifacts = new Set()
  const candidateRelFiles = new Set()

  const flagArtifact = (rel, seg) => {
    const key = `${rel}:${seg}`
    if (!reportedArtifacts.has(key)) {
      reportedArtifacts.add(key)
      violations.push({ file: rel, line: 0, rule: 'forbidden-artifact', detail: seg })
    }
  }

  const checkRelPathSegments = (rel) => {
    for (const seg of rel.split('/')) {
      if (!seg) continue
      if (FORBIDDEN_PATH_SEGMENT_RE.test(seg) || FORBIDDEN_FILENAMES.has(seg)) {
        flagArtifact(rel, seg)
      }
    }
  }

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      const rel = path.relative(rootDir, full).replace(/\\/g, '/')

      if (FORBIDDEN_PATH_SEGMENT_RE.test(ent.name) || FORBIDDEN_FILENAMES.has(ent.name)) {
        flagArtifact(rel, ent.name)
      }
      if (ent.isDirectory()) {
        walk(full)
        continue
      }
      candidateRelFiles.add(rel)
    }
  }

  walk(rootDir)
  // Union with git-tracked existing files to prevent `git add -f` inside ignored dirs (e.g. dist/) from bypassing scans
  for (const rel of listGitTrackedFiles(rootDir)) {
    const full = path.join(rootDir, rel)
    if (!fs.existsSync(full)) continue
    checkRelPathSegments(rel)
    candidateRelFiles.add(rel)
  }

  let filesScanned = 0
  for (const rel of [...candidateRelFiles].sort()) {
    const full = path.join(rootDir, rel)
    let st
    try {
      st = fs.statSync(full)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    filesScanned += 1
    let buf
    try {
      buf = fs.readFileSync(full)
    } catch {
      continue
    }
    if (isBinaryBuffer(buf)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx += 1) {
      for (const hit of scanLine(lines[idx])) {
        violations.push({ file: rel, line: idx + 1, rule: hit.rule, detail: hit.detail })
      }
    }
  }

  return { filesScanned, violations }
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    const entry = fs.realpathSync(process.argv[1])
    const self = fs.realpathSync(fileURLToPath(import.meta.url))
    return entry.toLowerCase() === self.toLowerCase()
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
  }
}

if (isMainModule()) {
  const result = scanRepo(ROOT)
  if (result.violations.length > 0) {
    console.error(`PRIVACY_SCAN_FAILED: ${result.violations.length} violation(s) across ${result.filesScanned} file(s):`)
    for (const v of result.violations.slice(0, 80)) {
      const loc = v.line > 0 ? `${v.file}:${v.line}` : v.file
      console.error(`  [${v.rule}] ${loc} -> ${v.detail}`)
    }
    if (result.violations.length > 80) {
      console.error(`  ... and ${result.violations.length - 80} more`)
    }
    process.exit(1)
  }
  console.log(`PRIVACY_SCAN_OK: 0 violations across ${result.filesScanned} file(s).`)
}
