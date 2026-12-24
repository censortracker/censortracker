const test = require('node:test')
const assert = require('node:assert/strict')
const ui = require('./render.cjs')

test('registry controls wait for the running action instead of dropping a click', async () => {
  const state = ui.storageFixture({ useRegistry: true, registryUpdateInterval: 0 })
  const calls = []
  const pending = Promise.withResolvers()
  const { RegistryPage } = ui.moduleFor('pages/registry', {
    'browser-api': { default: state.browser },
    'background-rpc': { callBackground: async (action, value) => {
      calls.push([action, value])
      await pending.promise
      if (action === 'setRegistryEnabled') await state.browser.storage.local.set({ useRegistry: value })
    } },
    'registry-status': { RegistryStatus: () => null },
    'registry-source': { RegistrySource: () => null },
  })
  ui.testing.render(ui.h(RegistryPage))
  const toggle = () => ui.byId('useRegistryCheckbox')
  await ui.testing.waitFor(() => assert.equal(toggle().checked, true))
  assert.equal(toggle().disabled, false)

  ui.testing.fireEvent.click(toggle())
  await ui.testing.waitFor(() => assert.deepEqual(calls, [['setRegistryEnabled', false]]))
  assert.equal(toggle().disabled, true)
  assert.equal(ui.byId('registryUpdateToggle').disabled, true)
  assert.equal(ui.byId('select-toggle').disabled, true)

  pending.resolve()
  await ui.testing.waitFor(() => assert.equal(toggle().disabled, false))
  assert.equal(toggle().checked, false)
  assert.equal(ui.byId('registryUpdateToggle').disabled, false)
  assert.equal(calls.length, 1)
})
