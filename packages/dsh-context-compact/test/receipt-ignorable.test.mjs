import test from 'node:test'
import assert from 'node:assert/strict'
import * as compact from '../lib/index.js'

test('landSyntheticReceipt is not exported and cannot write a session log', () => {
  assert.equal('landSyntheticReceipt' in compact, false)
  assert.equal(compact.landSyntheticReceipt, undefined)
})
