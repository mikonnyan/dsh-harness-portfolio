import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRecallArgv, MAIN_SESSION_IDS, foldHeaders, loadAncestorChain } from '../bin/recall-cli.mjs'

const CLI = fileURLToPath(new URL('../bin/recall-cli.mjs', import.meta.url))
const PARENT = 'session-00000000-0000-4000-8000-000000000001'
const ALIAS = '00000000-0000-7000-8000-000000000002'
const ROOT = 'main-A'
const MID = 'child-B'
const LEAF = 'grandchild-C'

function writeSession(home, id, events) {
  const dir = join(home, 'sessions', 'proj', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n')
}
function headerEvent(id, parentSessionId) {
  return { seq: 0, type: 'session/header', header: { id, ...(parentSessionId ? { parentSessionId } : {}) } }
}
function rootEvents() {
  return [
    { seq: 10, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: 'root-leaf-alpha' }] } },
    { seq: 11, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: 'root-leaf-tail' }] } },
    {
      seq: 12, type: 'user/message', surfaceOp: { op: 'replace', start: 10, end: 11 }, sourceEventSeqs: [10, 11],
      data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '[Compact topics:maas-bridge] stage [recall: @span:S10-12]' }] },
    },
  ]
}

function run(home, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, DSH_RECALL_HOME: home },
    encoding: 'utf8',
  })
}

test('parseRecallArgv accepts target, mode, query and line_range', () => {
  assert.deepEqual(parseRecallArgv(['@topics']), { target: '@topics' })
  assert.deepEqual(parseRecallArgv(['@span:S1-2', 'full', 'alpha', '1,20']), {
    target: '@span:S1-2', mode: 'full', query: 'alpha', line_range: [1, 20],
  })
  assert.deepEqual(parseRecallArgv(['@topic:gate', 'summaries_only', 'x', '[3-4]']).line_range, [3, 4])
  assert.throws(() => parseRecallArgv([]))
  assert.equal(MAIN_SESSION_IDS.includes(PARENT) && MAIN_SESSION_IDS.includes(ALIAS), true)
})

test('CLI reads parent checkpoints and does not require a host tool', () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-cli-'))
  const dir = join(home, 'sessions', 'proj', PARENT)
  mkdirSync(dir, { recursive: true })
  const events = []
  events[10] = { seq: 10, type: 'user/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: 'parent-leaf-alpha' }] } }
  events[12] = {
    seq: 12, type: 'user/message', surfaceOp: { op: 'replace', start: 10, end: 11 }, sourceEventSeqs: [10],
    data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '[Compact] gate stage [recall: @span:S10-12]' }] },
  }
  writeFileSync(join(dir, 'session.jsonl'), events.filter(Boolean).map((event) => JSON.stringify(event)).join('\n') + '\n')
  const res = run(home, ['@span:S10-12'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /parent-leaf-alpha/)
  assert.match(res.stdout, /parent-recall read-only/)
})

test('CLI falls through to the aliased topic sidecar', () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-cli-side-'))
  const folder = join(home, 'context-compact', 'topic-backfill')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, `${ALIAS}.json`), JSON.stringify({
    version: 1, sessionId: ALIAS, entries: [{ span: '@span:S4-5', topics: ['tool-gate'] }],
  }))
  const res = run(home, ['@topics', 'summaries_only'])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /tool-gate/)
  assert.match(res.stdout, /parent-recall read-only via sidecar/)
})

test('foldHeaders keeps parentSessionId from any header payload and drops config', () => {
  assert.deepEqual(foldHeaders([]), {})
  assert.deepEqual(
    foldHeaders([{ type: 'request/header', data: { header: { config: { model: 'x' }, parentSessionId: 'p1' } } }]),
    { parentSessionId: 'p1' },
  )
  assert.deepEqual(foldHeaders([{ header: { parentSession: 'p2' } }, { header: { parentSession: 'p3' } }]), { parentSession: 'p3' })
})

test('CLI --session replays a grandchild and walks two hops to the root archive', () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-cli-hop-'))
  writeSession(home, LEAF, [headerEvent(LEAF, MID), { seq: 1, type: 'turn/start', data: { turn: 1 } }])
  writeSession(home, MID, [headerEvent(MID, ROOT), { seq: 1, type: 'turn/start', data: { turn: 1 } }])
  writeSession(home, ROOT, [headerEvent(ROOT, ''), ...rootEvents()])
  const res = run(home, ['@span:S10-12', 'full', '', '', `--session=${LEAF}`])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /root-leaf-alpha/)
  assert.match(res.stdout, /parent-recall read-only via parent-memory main-A hops=2/)
})

test('CLI --session on a session that owns checkpoints reads itself', () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-cli-self-'))
  writeSession(home, ROOT, [headerEvent(ROOT, ''), ...rootEvents()])
  const res = run(home, ['@span:S10-12', 'full', '', '', `--session=${ROOT}`])
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /root-leaf-alpha/)
  assert.ok(!/parent-recall read-only/.test(res.stdout), res.stdout)
})

test('loadAncestorChain is bounded and cycle-safe', () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-cli-chain-'))
  writeSession(home, LEAF, [headerEvent(LEAF, MID)])
  writeSession(home, MID, [headerEvent(MID, LEAF)])
  const chain = loadAncestorChain(home, LEAF)
  assert.deepEqual(chain.chain.map((hop) => hop.id), [MID])
  assert.equal(chain.sessions.size, 2)
  assert.equal(chain.visited.has(LEAF), true)

  const missing = loadAncestorChain(home, 'no-such-session')
  assert.equal(missing.child, null)
  assert.equal(missing.sessions.size, 0)
})

