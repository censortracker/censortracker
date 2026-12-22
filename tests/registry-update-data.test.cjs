const test = require('node:test')
const assert = require('node:assert/strict')
const load = require('./load.cjs')

const { registryRefreshDue, shadowRegistryUpdateMinutes } = load('background/registry-update-data')
const period = shadowRegistryUpdateMinutes * 60000
const now = 1_800_000_000_000

test('a chosen period always allows a registry refresh', () => {
  for (const interval of [30, 60, 1440, undefined]) {
    assert.equal(registryRefreshDue(interval, now, now), true)
  }
})

test('disabled updates refresh only after two weeks', () => {
  assert.equal(shadowRegistryUpdateMinutes, 20160)
  assert.equal(registryRefreshDue(0, now - period + 1, now), false)
  assert.equal(registryRefreshDue(0, now - period, now), true)
})

test('a missing, invalid or future check time is due', () => {
  for (const checkedAt of [undefined, null, 0, 'yesterday', NaN, now + 1]) {
    assert.equal(registryRefreshDue(0, checkedAt, now), true)
  }
})
