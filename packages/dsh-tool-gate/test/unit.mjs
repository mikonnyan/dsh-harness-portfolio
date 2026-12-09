import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileCapabilityManifest } from '../../dsh-relay-dispatch/lib/index.js'
import { normalizeCommand, permissionDecision, DEFAULT_LOOPBACK_PORTS, isAllowedLoopbackUrl } from '../lib/index.js'

const work = mkdtempSync(join(tmpdir(), 'loopback-probe-'))
const NOW = Date.now()
const manifest = compileCapabilityManifest(
  { workspace: work, contextReadScope: [work], writeScope: [work], permissionPreset: 'workspace-write' },
  { taskId: 'loopback-probe', parentSession: 'parent', now: NOW },
)
const session = { header: { id: 'child', parentSession: 'parent', cwd: work, capabilityManifest: manifest } }
const decide = (command) => permissionDecision('pwsh', { command, workdir: work }, session, { now: NOW + 1 })

test('default loopback ports include 18092 and still name 18080', () => {
  assert.deepEqual(DEFAULT_LOOPBACK_PORTS, [18080, 18090, 18091, 18092, 18180])
  assert.equal(isAllowedLoopbackUrl('http://127.0.0.1:18092/health'), true)
  assert.equal(isAllowedLoopbackUrl('http://[::1]:18180/status'), true)
  assert.equal(isAllowedLoopbackUrl('http://127.0.0.1:18080/status'), true)
})

test('read-only loopback HTTP GET probes are allowed', () => {
  const allow = [
    'curl -s http://127.0.0.1:18180/status',
    'curl.exe -ks --max-time 5 http://127.0.0.1:18092/health',
    'curl -s -i http://localhost:18090/v1',
    'curl -X GET http://127.0.0.1:18091/status',
    'curl -s http://[::1]:18180/status',
    'Invoke-RestMethod -Uri http://127.0.0.1:18180/status -Method Get -TimeoutSec 5',
    'irm -Uri http://127.0.0.1:18092/health',
    'Invoke-WebRequest http://127.0.0.1:18090/v1 -Method GET',
    'iwr -Uri http://127.0.0.1:18091/status -UseBasicParsing',
  ]
  for (const command of allow) {
    assert.equal(normalizeCommand(command, work).risk, 'PORT_PROBE', command)
    assert.equal(decide(command).kind, 'allow', command)
  }
})

test('mutating, off-loopback, and port 18080 HTTP probes are denied', () => {
  const deny = [
    'curl -X POST http://127.0.0.1:18180/status',
    'curl -X PUT http://127.0.0.1:18180/status',
    'curl -X DELETE http://127.0.0.1:18092/status',
    'curl -d {} http://127.0.0.1:18180/status',
    'curl --data foo http://127.0.0.1:18180/status',
    'curl -o out.txt http://127.0.0.1:18180/status',
    'curl -s http://127.0.0.1:18080/status',
    'curl -s http://127.0.0.1:18099/status',
    'curl -s https://127.0.0.1:18180/status',
    'Invoke-RestMethod -Uri http://127.0.0.1:18180/status -Method Post',
    'irm -Uri http://127.0.0.1:18180/status -Body hi',
    'iwr -Uri http://127.0.0.1:18180/status -OutFile out.txt',
    'Invoke-WebRequest -Uri http://example.com:18180/status',
  ]
  for (const command of deny) assert.equal(decide(command).kind, 'deny', command)
})
