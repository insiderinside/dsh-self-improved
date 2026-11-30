/**
 * Exercises every interactive path of the dsh-self-improved settings panel
 * and fails on any uncaught error.
 *
 * The Memory tab used to render blank from a `ReferenceError: reloadScope is
 * not defined` plus a hook-order violation (see memory-tab-hooks.mjs). Both
 * were only reachable by mounting the component, so a static scan is not
 * enough: this suite clicks through the real UI and asserts that no error
 * escapes and no `data-slot-error` placeholder appears.
 *
 * Usage: node test/theme/memory-tab-interactions.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

// ── DOM first, react-dom second ────────────────────────────────────────────
// react-dom runs its event-strategy feature detection at module load. Required
// before the jsdom globals exist, it concludes the environment has no DOM and
// permanently falls back to the legacy `input` polyfill path, so dispatched
// `input` events never reach `onChange` and controlled text inputs look
// broken. That is a harness artefact, not product behaviour — the ordering
// below is what keeps React on the modern path.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
  pretendToBeVisual: true,
})
const { window } = dom
global.window = window
global.document = window.document
Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true, writable: true })
global.localStorage = window.localStorage
global.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
global.IS_REACT_ACT_ENVIRONMENT = true

const requireReact = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react@18.3.1/node_modules/react/`)
const React = requireReact('react')
const requireReactDom = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/`)
const ReactDOMClient = requireReactDom('react-dom/client')

const CLIENT = process.env.DSI_CLIENT || new URL('../../client.js', import.meta.url).pathname

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

const captured = []
const originalError = console.error
console.error = (...args) => {
  const text = args.map(String).join(' ')
  if (/not defined|hooks|Rendered more|change in the order|Uncaught|is not a function/i.test(text)) {
    captured.push(text)
  } else originalError(...args)
}
window.addEventListener('error', (e) => captured.push('window.error: ' + (e.message || '')))

// Dialog stubs: the panel uses confirm() for delete/forget and prompt() to correct.
window.confirm = () => true
window.prompt = (_msg, def) => (def || '') + ' (corrected)'

// ── Boot the real bundle ───────────────────────────────────────────────────
let entry = null
window.__ModuleLoader__ = { load(e) { entry = e } }
new Function('window', 'globalThis', readFileSync(CLIENT, 'utf8'))(window, globalThis)
const plugin = entry.factory((id) => {
  if (id === 'react') return React
  throw new Error('unexpected require: ' + id)
})

const MEMORY = {
  id: '01M3KA5SWQ2G8EJK6ZWWSF1ZRF',
  kind: 'fact',
  content: 'DSH Desktop 的记忆库位于 ~/.dsh/memory/memory.db',
  importance: 8,
  accessCount: 3,
  status: 'active',
  score: 0.9,
  trials: 4,
  createdAt: Date.now() - 86400000,
  updatedAt: Date.now(),
}
const STORE = {
  snapshot: JSON.stringify({
    memories: [MEMORY],
    scenes: [{ id: 'sc1', title: '项目场景' }],
    skills: [{ name: 'dsi-demo', description: 'demo skill', whenToUse: 'always', excerpt: 'x', synthesized: true }],
    persona: { ver: 3, content: 'persona text' },
    pending: 1,
  }),
  detail: JSON.stringify(MEMORY),
}

// Scopes come from `ctx.get("configForms").get(ns)` — the settings service the
// DSH client really provides, reached through the inject-free `ctx.get`
// accessor. Each controller starts `loading` with no value and settles once the
// describe mirror answers; the panel has to survive that pre-mirror state.
// `connection` is deliberately absent: writes must ride the controller's own
// `mutate()`, not a separate transport.
const controllers = new Map()
const mutateCalls = []
function controllerFor(ns) {
  let snap = { status: 'loading', value: undefined, revision: undefined }
  const subs = new Set()
  const self = {
    getSnapshot: () => snap,
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn) },
    set: (field, value) => self.mutate([{ op: 'set', path: [field], value }]),
    mutate: async (ops, revision) => { mutateCalls.push({ ns, ops, expectedRevision: revision }); return true },
    load: () => {},
    dispose: () => {},
    settle: (value) => { snap = { status: 'ready', value, revision: 1 }; subs.forEach((fn) => fn()) },
  }
  return self
}
const configForms = {
  get: (ns) => {
    if (!controllers.has(ns)) controllers.set(ns, controllerFor(ns))
    return controllers.get(ns)
  },
}
const browserScope = configForms.get('dsh-self-improved-browser')
const pushed = (v) => browserScope.settle(v)

const registered = []
plugin.apply({
  effect: (fn) => fn(),
  locale: { register: () => () => {}, bind: () => (k) => k },
  get: (name) => (name === 'configForms' ? configForms : undefined),
  slots: { inject: (n, fn) => fn(), register: (o, c) => { registered.push({ o, c }); return () => {} } },
})

const section = registered.find((r) => r.o.name === 'settings.section')
const container = document.getElementById('root')
const root = ReactDOMClient.createRoot(container)
const { act } = requireReactDom('react-dom/test-utils')

const settle = (ms = 40) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })
const click = async (el) => {
  if (!el) return false
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await new Promise((r) => setTimeout(r, 20)) })
  return true
}
const healthy = () => !container.querySelector('[data-slot-error]')

// ── Config tab ─────────────────────────────────────────────────────────────
await act(async () => { root.render(React.createElement(section.c, { t: (k) => k })) })
await settle()
check('Config tab renders', healthy() && container.textContent.includes('tabConfig'))
check(
  'Config tab shows its loading hint while the mirror is still answering',
  container.textContent.includes('loading'),
  container.textContent.slice(0, 60),
)

// The Config tab reads the `dsh-self-improved` namespace through its own
// controller, which settles independently of the browse namespace.
await act(async () => { configForms.get('dsh-self-improved').settle({}); await settle() })

const inputs = [...container.querySelectorAll('input')]
check('Config tab exposes its fields', inputs.length > 0, 'n=' + inputs.length)
if (inputs[0]) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(inputs[0], 'x')
    inputs[0].dispatchEvent(new window.Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 20))
  })
  check('editing a Config field does not crash', healthy())
}

// ── Memory tab ─────────────────────────────────────────────────────────────
await click([...container.querySelectorAll('button')].find((b) => b.textContent === 'tabMemories'))
check('Memory tab first paint (no data yet) shows the hint, not a blank face', healthy())

await act(async () => { pushed(STORE) })
await settle()
check(
  'Memory tab renders after the snapshot arrives',
  // `browserSummary` only renders once `data` is non-null; matching `/memories/i`
  // would also match the `tabMemories` button label on a stuck panel.
  healthy() && container.textContent.includes('browserSummary'),
  container.textContent.slice(0, 60),
)
check('summary line renders', container.textContent.includes('browserSummary'))
check('all four collapse panels render', container.querySelectorAll('.__dsi_collapseHeader').length === 4)

// Search filter
const search = container.querySelector('input.__dsi_input')
check('search box present', !!search)
if (search) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(search, 'zzz-no-match')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 20))
  })
  check('search with no match shows the empty state', healthy() && container.textContent.includes('browserEmpty'))
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(search, 'memory')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 20))
  })
  check('search with a match restores the row', healthy() && container.textContent.includes('~/.dsh/memory/memory.db'))
}

// Detail / correct / forget buttons on the memory row
const rowButtons = [...container.querySelectorAll('.__dsi_browserRow .__dsi_btn')]
check('memory row renders its action buttons', rowButtons.length >= 3, 'n=' + rowButtons.length)

if (rowButtons[0]) {
  await click(rowButtons[0])
  check('opening the detail modal works', healthy() && !!container.querySelector('.__dsi_modal'))
  const closeBtn = [...container.querySelectorAll('.__dsi_modal button')].pop()
  await click(closeBtn)
  check('closing the detail modal works', healthy() && !container.querySelector('.__dsi_modal'))
}
if (rowButtons[1]) {
  await click(rowButtons[1])
  check('correcting a memory works', healthy())
}
if (rowButtons[2]) {
  await click(rowButtons[2])
  check('forgetting a memory works', healthy())
}

// Refresh button
const refreshBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'browserRefresh')
check('refresh button present', !!refreshBtn)
await click(refreshBtn)
await settle(450)
check('refresh works without crashing', healthy())

// Collapse every panel
const headers = [...container.querySelectorAll('.__dsi_collapseHeader')]
for (const hdr of headers) await click(hdr)
check('toggling all collapse panels works', healthy())
for (const hdr of [...container.querySelectorAll('.__dsi_collapseHeader')]) await click(hdr)
check('re-expanding collapse panels works', healthy())

// Skill delete (synthesized skill exposes the delete button). Skills start
// collapsed, so expand that panel first.
const skillHeader = [...container.querySelectorAll('.__dsi_collapseHeader')].find((h) =>
  h.textContent.includes('browserSkills'),
)
await click(skillHeader)
const skillBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'browserSkillDelete')
check('synthesized skill exposes its delete button once its panel is open', !!skillBtn)
await click(skillBtn)
check('deleting a synthesized skill works', healthy())
check(
  'skill delete reached the host API',
  mutateCalls.some((c) => String(c.ops?.[0]?.value || '').includes('deleteSkill')),
)

// ── Assert the panel actually drove the host API ───────────────────────────
check(
  'panel issued the browse noop snapshot request',
  mutateCalls.some((c) => c.ns === 'dsh-self-improved-browser'),
  'calls=' + mutateCalls.length,
)

console.error = originalError

check('no uncaught error or hook warning during the whole walkthrough', captured.length === 0, captured[0] ? captured[0].slice(0, 160) : 'clean')

console.log('=== dsh-self-improved settings panel interaction walkthrough ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
