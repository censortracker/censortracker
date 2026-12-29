const assert = require('node:assert/strict')
const { test } = require('node:test')
const ui = require('./render.cjs')

const fixture = async (count) => {
  const removed = []
  let proxies = Array.from({ length: count }, (_, i) => ({
    id: `p${i}`, name: `Proxy ${i}`, protocol: 'HTTP', host: `p${i}.example`, port: 8080 }))
  const { ProxyList } = ui.moduleFor('pages/proxy/list', {
    'browser-api': { default: { isFirefox: false, storage: { onChanged: {
      addListener: () => {}, removeListener: () => {} } } } },
    'background-rpc': { callBackground: async (name, args) => {
      if (name === 'proxyCheckState') return { checks: {} }
      if (args.operation === 'remove') {
        removed.push(Array.from(args.ids))
        proxies = proxies.filter(({ id }) => !args.ids.includes(id))
      }
      return { builtin: { id: 'builtin', name: 'Built-in', protocol: 'HTTPS' }, proxies, selectedProxyIds: ['builtin'] }
    } },
    checks: { ProxyChecks: () => null },
    import: { ProxyImport: () => null },
  })
  ui.testing.render(ui.h(ProxyList, { hidden: false }))
  await ui.testing.waitFor(() => assert.equal(rows().length, Math.min(count + 1, 100)))
  return { removed }
}
const rows = () => [...document.querySelectorAll('#proxyRows tr')]
const marks = () => [...document.querySelectorAll('#proxyRows input[name=proxyMark]')]
const button = () => ui.byId('proxyRemoveMarked')
const click = element => ui.testing.fireEvent.click(element)

test('marked custom proxies are deleted in one confirmed request', async () => {
  const { removed } = await fixture(4)
  assert.equal(marks().length, 4, 'the built-in proxy cannot be marked')
  assert.equal(rows()[0].querySelector('input[name=proxyMark]'), null)
  assert.equal(button().disabled, true)
  click(marks()[0])
  click(marks()[2])
  click(marks()[3])
  click(marks()[3])
  assert.equal(button().disabled, false)
  assert.equal(button().textContent, 'proxyRemoveMarked:2')
  let prompt
  window.confirm = (text) => { prompt = text; return false }
  click(button())
  assert.equal(prompt, 'proxyRemoveMarkedConfirm:2')
  assert.deepEqual(removed, [])
  window.confirm = () => true
  click(button())
  await ui.testing.waitFor(() => assert.equal(rows().length, 3))
  assert.deepEqual(removed, [['p0', 'p2']])
  assert.equal(button().disabled, true)
  assert.ok(marks().every(({ checked }) => !checked))
})

test('the header marks one page and marks survive paging', async () => {
  const { removed } = await fixture(120)
  click(ui.byId('proxyMarkPage'))
  assert.equal(button().textContent, 'proxyRemoveMarked:99')
  assert.equal(ui.byId('proxyMarkPage').checked, true)
  click(marks()[0])
  assert.equal(ui.byId('proxyMarkPage').checked, false)
  click(ui.byId('proxyNext'))
  await ui.testing.waitFor(() => assert.equal(rows().length, 21))
  assert.equal(ui.byId('proxyMarkPage').checked, false)
  click(marks()[20])
  assert.equal(button().textContent, 'proxyRemoveMarked:99')
  click(ui.byId('proxyMarkPage'))
  assert.equal(button().textContent, 'proxyRemoveMarked:119')
  click(ui.byId('proxyMarkPage'))
  assert.equal(button().textContent, 'proxyRemoveMarked:98')
  window.confirm = () => true
  click(button())
  await ui.testing.waitFor(() => assert.equal(rows().length, 23))
  assert.equal(removed[0].length, 98)
  assert.ok(!removed[0].includes('p0') && !removed[0].includes('p119'))
})

test('deleting one row keeps the other marks', async () => {
  const { removed } = await fixture(3)
  click(marks()[0])
  click(marks()[1])
  click(rows()[1].querySelectorAll('button')[1])
  await ui.testing.waitFor(() => assert.equal(rows().length, 3))
  assert.deepEqual(removed, [['p0']])
  assert.equal(button().textContent, 'proxyRemoveMarked:1')
  assert.deepEqual(marks().map(({ checked }) => checked), [true, false])
})
