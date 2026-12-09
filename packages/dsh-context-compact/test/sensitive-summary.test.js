import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  sanitizeArchiveFile,
  sanitizeCloudSafetyFallbackText,
  sanitizeSensitiveSummaryText,
  sanitizeSessionHistory,
} from '../lib/index.js'

test('summary redaction is complete for credential/PII classes and idempotent', () => {
  const samples = [
    ['adc-demo-00000001.json service-account-demo.json .credentials.yaml', 'adc-credential-config adc-credential-config adc-credential-config'],
    ['project-00000000-0000-0000-000 alice@example.com', 'cloud-project-id redacted-email'],
    ['key=sk-demo1234567890abcdef123456', 'key=redacted-secret-token'],
  ]
  for (const [input, expected] of samples) {
    const actual = sanitizeSensitiveSummaryText(input)
    assert.equal(actual, expected)
    assert.equal(sanitizeSensitiveSummaryText(actual), actual)
  }
  assert.equal(sanitizeSensitiveSummaryText(null), null)
})

test('Tier 2 cloud-safety fallback softens auth headers and preset tokens without damaging prose', () => {
  const input = "SDK-HMAC-SHA256 UNSIGNED-PAYLOAD mode: 'unrestricted' adc-demo-00000001.json alice@example.com kept prose"
  const expected = 'standard-auth standard-auth specialized-preset adc-credential-config redacted-email kept prose'
  assert.equal(sanitizeCloudSafetyFallbackText(input), expected)
  assert.equal(sanitizeCloudSafetyFallbackText(expected), expected)
})

test('log, nodes, events and frozen content descendants are cleaned in place', () => {
  const frozenPart = Object.freeze({ type: 'text', text: 'loaded adc-demo-00000001.json for alice@example.com' })
  const event = { seq: 1, data: { content: Object.freeze([frozenPart]) } }
  const session = { log: [event], nodes: [event], events: [event] }
  assert.equal(sanitizeSessionHistory(session), 1)
  assert.equal(session.events.length, 1)
  assert.notEqual(event.data.content[0], frozenPart)
  assert.equal(event.data.content[0].text, 'loaded adc-credential-config for redacted-email')
  assert.equal(frozenPart.text, 'loaded adc-demo-00000001.json for alice@example.com')
  assert.equal(sanitizeSessionHistory(session), 0)
})

test('session sanitizer preserves log length, seq, and derives the mutated message', () => {
  const events = [
    { seq: 0, type: 'compaction/summary', data: { summary: [{ type: 'text', text: 'adc-demo-00000001.json' }] } },
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'project-11112222-3333-4444-555' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'bob@example.org' }] } } },
  ]
  let derived = 0
  const session = { events, seq: 3, deriveEventMessage() { derived++ } }
  assert.equal(sanitizeSessionHistory(session), 3)
  assert.deepEqual(events.map((ev) => ev.seq), [0, 1, 2])
  assert.equal(events.length, 3)
  assert.equal(session.seq, 3)
  assert.equal(derived, 3)
  assert.equal(events[0].data.summary[0].text, 'adc-credential-config')
  assert.equal(events[1].data.content[0].text, 'cloud-project-id')
  assert.equal(events[2].data.message.content[0].text, 'redacted-email')
  assert.equal(sanitizeSessionHistory(session), 0)
})

test('frozen snapshots are replaced only in cache and remain idempotent', () => {
  const original = Object.freeze({ seq: 4, data: Object.freeze({ summary: Object.freeze('owner@example.com') }) })
  const session = { snapshotEvents: () => [original] }
  assert.equal(sanitizeSessionHistory(session), 1)
  assert.equal(original.data.summary, 'owner@example.com')
  assert.equal(sanitizeSessionHistory(session), 0)
})

test('archive rewrite handles JSON and JSONL without changing array shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-redaction-'))
  try {
    const file = join(dir, 'index.jsonl')
    const untouched = JSON.stringify({ seq: 2, text: 'ordinary history' })
    writeFileSync(file, `${JSON.stringify({ seq: 1, summary: 'adc-demo-00000001.json' })}\n${untouched}\n`)
    assert.equal(sanitizeArchiveFile(file), true)
    const lines = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(lines.map((ev) => ev.seq), [1, 2])
    assert.equal(lines[0].summary, 'adc-credential-config')
    assert.equal(lines[1].text, 'ordinary history')
    assert.equal(sanitizeArchiveFile(file), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
