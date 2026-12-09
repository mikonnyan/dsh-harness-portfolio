import test from 'node:test'
import assert from 'node:assert/strict'
import { armTokenMeterDrain } from '../lib/token-meter-guard.js'

test('agent/pre-step returns next() and does not read a missing decision', () => {
  const hooks = {}
  const ctx = {
    tokenMeter: { measure() { return { totalTokens: 0 } } },
    sessions: [],
    on(name, fn) { hooks[name] = fn },
  }
  armTokenMeterDrain(ctx)
  const decision = { kind: 'allow' }
  assert.equal(hooks['agent/pre-step']({}, () => decision), decision)
  assert.equal(hooks['agent/pre-step']({}, () => undefined), undefined)
  assert.equal(hooks['session/event']({}, () => decision), decision)
})
