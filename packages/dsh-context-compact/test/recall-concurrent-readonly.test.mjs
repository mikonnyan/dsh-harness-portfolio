// R5: 10 concurrent read-only penetrations must not change a single byte.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recallMain, loadSessionById } from '../bin/recall-cli.mjs'

const CLI = fileURLToPath(new URL('../bin/recall-cli.mjs', import.meta.url))
const PARENT = 'session-00000000-0000-4000-8000-000000000001'
const TARGETS = [
  ['@topics'],
  ['@topic:creative-assets'],
  ['@search', 'full', 'ZERO_POLLUTION_MARKER', `--session=${PARENT}`],
]

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function writeFixture(home) {
  const dir = join(home, 'sessions', 'proj', PARENT)
  mkdirSync(dir, { recursive: true })
  const events = []
  events[10] = {
    seq: 10, type: 'user/message', surfaceOp: 'append',
    data: { content: [{ type: 'text', text: 'ZERO_POLLUTION_MARKER creative-assets leaf' }] },
  }
  events[12] = {
    seq: 12, type: 'user/message',
    surfaceOp: { op: 'replace', start: 10, end: 11 },
    sourceEventSeqs: [10, 11],
    data: {
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '[Compact topics:creative-assets] stage [recall: @span:S10-12]' }],
    },
  }
  writeFileSync(join(dir, 'session.jsonl'), `${events.filter(Boolean).map((event) => JSON.stringify(event)).join('\n')}\n`)
}

function jsonSnapshot(home) {
  const session = loadSessionById(home, PARENT)
  return JSON.stringify({
    id: session?.id ?? null,
    header: session?.header ?? null,
    events: session?.events ?? null,
    nodes: session?.surface?.nodes ?? null,
    gen: session?.surface?.replaceGeneration ?? null,
  })
}

function treeSnapshot(root) {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      const st = statSync(abs)
      if (st.isDirectory()) walk(abs)
      else files.push({ rel: relative(root, abs), size: st.size, sha256: sha256(readFileSync(abs)) })
    }
  }
  walk(root)
  return JSON.stringify(files)
}

function spawnCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stdout, stderr }))
  })
}

test('10 concurrent sub-sessions leave the parent state JSON and SHA-256 unchanged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'recall-r5-'))
  writeFixture(home)
  const env = { ...process.env, DSH_RECALL_HOME: home }
  const beforeJson = jsonSnapshot(home)
  const beforeTree = treeSnapshot(home)

  const calls = Array.from({ length: 10 }, (_, i) => TARGETS[i % 3])
  const inProc = await Promise.all(calls.map((args) => Promise.resolve().then(() => ({ args, res: recallMain(args, env) }))))
  assert.equal(inProc.length, 10)
  for (const { args, res } of inProc) {
    const kind = args[0]
    assert.equal(typeof res?.text, 'string', kind)
    if (kind === '@topics') assert.match(res.text, /creative-assets[\s\S]*parent-recall read-only/)
    else if (kind === '@topic:creative-assets') assert.match(res.text, /\[Stage [\s\S]*parent-recall read-only/)
    else {
      assert.match(res.text, /unique_leaves=[1-9]/)
      assert.match(res.text, /ZERO_POLLUTION_MARKER creative-assets leaf/)
    }
  }
  assert.equal(jsonSnapshot(home), beforeJson)
  assert.equal(treeSnapshot(home), beforeTree)

  const spawned = await Promise.all(Array.from({ length: 10 }, (_, i) => spawnCli(TARGETS[i % 3], env)))
  assert.equal(spawned.length, 10)
  for (const [index, res] of spawned.entries()) {
    assert.equal(res.status, 0, res.stderr)
    const kind = TARGETS[index % 3][0]
    if (kind === '@topics') assert.match(res.stdout, /creative-assets[\s\S]*parent-recall read-only/)
    else if (kind === '@topic:creative-assets') assert.match(res.stdout, /\[Stage [\s\S]*parent-recall read-only/)
    else {
      assert.match(res.stdout, /unique_leaves=[1-9]/)
      assert.match(res.stdout, /ZERO_POLLUTION_MARKER creative-assets leaf/)
    }
  }

  const afterJson = jsonSnapshot(home)
  const afterTree = treeSnapshot(home)
  assert.equal(afterJson, beforeJson)
  assert.equal(afterTree, beforeTree)
  assert.equal(sha256(Buffer.from(afterJson)), sha256(Buffer.from(beforeJson)))
  const beforeFiles = JSON.parse(beforeTree)
  const afterFiles = JSON.parse(afterTree)
  assert.equal(afterFiles.length, beforeFiles.length)
  for (let i = 0; i < beforeFiles.length; i++) {
    assert.equal(afterFiles[i].size, beforeFiles[i].size)
    assert.equal(afterFiles[i].sha256, beforeFiles[i].sha256)
  }
})
