/**
 * Reproduces and guards the "Memory tab renders blank" bug.
 *
 * `BrowserSection` calls `react.useState` for its collapse-panel state *after*
 * two early returns (`snapshot.status === "unavailable"` and `!data`). On the
 * first render the browse snapshot has no data yet, so the component returns
 * early having called 7 hooks; once the server snapshot arrives the component
 * reaches the 8th hook and React throws
 * "Rendered more hooks than during the previous render." The host's
 * `SlotErrorBoundary` catches it and renders an empty placeholder, which is
 * the blank panel the user sees.
 *
 * Usage: node test/theme/memory-tab-hooks.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

const requireReact = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react@18.3.1/node_modules/react/`)
const React = requireReact('react')
const requireReactDom = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/`)
const ReactDOMClient = requireReactDom('react-dom/client')

const CLIENT = process.env.DSI_CLIENT || new URL('../../client.js', import.meta.url).pathname

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

// ── DOM + globals ──────────────────────────────────────────────────────────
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

// Capture React's diagnostics instead of letting them pollute the output.
const reactErrors = []
const originalError = console.error
console.error = (...args) => {
  const text = args.map(String).join(' ')
  if (/hooks|Rendered more|change in the order/i.test(text)) reactErrors.push(text)
  else originalError(...args)
}

// ── Load the real bundle ───────────────────────────────────────────────────
let entry = null
window.__ModuleLoader__ = { load(e) { entry = e } }
new Function('window', 'globalThis', readFileSync(CLIENT, 'utf8'))(window, globalThis)
const plugin = entry.factory((id) => {
  if (id === 'react') return React
  throw new Error('unexpected require: ' + id)
})
check('bundle exposes apply()', typeof plugin.apply === 'function')

// The plugin resolves its scopes from `ctx.get("configForms")` — the settings
// service the DSH client really provides, reached through the inject-free
// `ctx.get` accessor. `configForms.get(entryId)` returns a controller whose
// snapshot starts `loading` with no value and turns `ready` only after the
// describe mirror answers. Reproducing that pre-mirror state is the whole point
// of this harness: a controller that is already ready at activation silently
// hides the readiness-gate bug that leaves the panel on "Loading…".
const emptyValue = {}
const loadedValue = {
  snapshot: JSON.stringify({
    memories: [
      {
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
      },
    ],
    scenes: [],
    skills: [],
    persona: null,
    pending: 0,
  }),
}

let snapshot = { status: 'loading', value: undefined, revision: undefined }
const subs = new Set()
let subscribed = 0
const controller = {
  getSnapshot: () => snapshot,
  subscribe: (fn) => { subscribed += 1; subs.add(fn); return () => subs.delete(fn) },
  set: () => {},
  mutate: () => Promise.resolve(true),
  load: () => {},
  dispose: () => {},
}
/** Settle the mirror answer, exactly as the real controller does on derive(). */
const settle = (value) => {
  snapshot = { status: 'ready', value, revision: 1 }
  subs.forEach((fn) => fn())
}

const controllerRequests = []
const configForms = {
  get: (ns) => { controllerRequests.push(ns); return controller },
}

const registered = []
plugin.apply({
  effect: (fn) => fn(),
  locale: { register: () => () => {}, bind: () => (k) => k },
  get: (name) => {
    if (name === 'configForms') return configForms
    return undefined
  },
  slots: {
    inject: (n, fn) => fn(),
    register: (o, c) => { registered.push({ o, c }); return () => {} },
  },
})

// ── Drive the real settings.section through its Memory tab ────────────────
const section = registered.find((r) => r.o.name === 'settings.section')
check('registers settings.section', !!section)
check(
  'resolution is deferred: activation does not touch the settings service yet',
  controllerRequests.length === 0,
  'requested=' + JSON.stringify(controllerRequests),
)

const container = document.getElementById('root')
const root = ReactDOMClient.createRoot(container)
const { act } = requireReactDom('react-dom/test-utils')

// Render the section wrapper so we go through the real tab switch.
let renderError = null
class Boundary extends React.Component {
  constructor(p) { super(p); this.state = { failed: false } }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error) { renderError = error }
  render() { return this.state.failed ? React.createElement('div', { 'data-slot-error': 'settings.section' }) : this.props.children }
}

await act(async () => {
  root.render(
    React.createElement(
      Boundary,
      null,
      React.createElement(section.c, {
        t: (k) => k,
      }),
    ),
  )
})

// Switch to the Memory tab (the click that triggers the blank panel).
const tabs = [...container.querySelectorAll('button')]
const memoryTab = tabs.find((b) => b.textContent === 'tabMemories')
check('renders the Memory tab button', !!memoryTab)

if (memoryTab) {
  await act(async () => {
    memoryTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
}

// First paint on the Memory tab: no browse data yet. Showing the loading hint
// here is correct — the controller has not settled.
check(
  'Memory tab first paint shows the loading hint (no crash yet)',
  !container.querySelector('[data-slot-error]'),
  container.textContent.slice(0, 60),
)
check(
  'REGRESSION PROOF: adopts the configForms controller for both namespaces',
  controllerRequests.includes('dsh-self-improved') && controllerRequests.includes('dsh-self-improved-browser'),
  'requested=' + JSON.stringify(controllerRequests),
)
check(
  'the pre-mirror panel subscribes to the controller it adopted',
  subscribed > 0,
  'subscribers=' + subscribed,
)

// The describe mirror answers -> the controller settles to `ready`.
await act(async () => {
  settle(loadedValue)
  await new Promise((r) => setTimeout(r, 30))
})

check(
  'REGRESSION PROOF: no hook-order error when the snapshot arrives',
  !reactErrors.some((e) => /Rendered more hooks|change in the order of Hooks/i.test(e)),
  reactErrors[0] ? reactErrors[0].slice(0, 140) : 'no hook warning',
)
check(
  'acceptance: the loading hint is gone once the mirror answers',
  !/Loading…|browserHint/.test(container.textContent),
  container.textContent.slice(0, 80),
)
check(
  'acceptance: the Memory panel renders content instead of a blank error face',
  // `browserSummary` is the `t()` key of the summary line, which only renders
  // once `data` is non-null. Matching the tab label (`tabMemories`) instead
  // would pass on the broken build too.
  !container.querySelector('[data-slot-error]') && container.textContent.includes('browserSummary'),
  container.querySelector('[data-slot-error]') ? 'rendered data-slot-error (blank)' : container.textContent.slice(0, 80),
)
check(
  'acceptance: the loaded memory row is visible',
  container.textContent.includes('~/.dsh/memory/memory.db') || container.textContent.includes('fact'),
)
check('no render error escaped to the boundary', renderError === null, renderError ? String(renderError.message).slice(0, 120) : 'clean')

// Collapse panels must still be interactive after the fix.
const collapseHeaders = [...container.querySelectorAll('.__dsi_collapseHeader')]
check('renders the four collapse panels (persona/memories/scenes/skills)', collapseHeaders.length >= 4, 'n=' + collapseHeaders.length)
if (collapseHeaders.length) {
  await act(async () => {
    collapseHeaders[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  check('collapse panel toggles without crashing', !container.querySelector('[data-slot-error]'))
}

// ── Phase 2: the settings service is not up yet when the plugin activates ──
// Cordis starts plugins as their own declared dependencies become ready, and
// this bundle declares none for the settings transport. A probe that ran once at
// activation would freeze the localStorage stub for the whole session, so the
// panel must keep looking until `configForms` appears.
let lateController = null
{
  const lateSubs = new Set()
  let lateSnapshot = { status: 'loading', value: undefined, revision: undefined }
  lateController = {
    getSnapshot: () => lateSnapshot,
    subscribe: (fn) => { lateSubs.add(fn); return () => lateSubs.delete(fn) },
    set: () => {},
    mutate: () => Promise.resolve(true),
    load: () => {},
    dispose: () => {},
    settle: (value) => {
      lateSnapshot = { status: 'ready', value, revision: 1 }
      lateSubs.forEach((fn) => fn())
    },
  }

  let serviceUp = false
  const lateRegistered = []
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (k) => k },
    // Absent on purpose until `serviceUp` flips: `ctx.get` returns undefined for
    // a service whose providing fiber is not active yet.
    get: (name) => (name === 'configForms' && serviceUp ? { get: () => lateController } : undefined),
    slots: {
      inject: (n, fn) => fn(),
      register: (o, c) => { lateRegistered.push({ o, c }); return () => {} },
    },
  })
  check(
    'deferred: activation with no settings service still registers the section',
    lateRegistered.some((r) => r.o.name === 'settings.section'),
  )

  const lateContainer = document.createElement('div')
  document.body.appendChild(lateContainer)
  const lateRoot = ReactDOMClient.createRoot(lateContainer)
  const lateSection = lateRegistered.find((r) => r.o.name === 'settings.section')

  // The service comes up before the user opens Settings, which is what really
  // happens: the boot settles, then the section mounts.
  serviceUp = true

  await act(async () => { lateRoot.render(React.createElement(lateSection.c, { t: (k) => k })) })
  const lateTab = [...lateContainer.querySelectorAll('button')].find((b) => b.textContent === 'tabMemories')
  check('deferred: the late-mounted section renders the Memory tab', !!lateTab)
  await act(async () => { lateTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  check(
    'deferred: the panel shows its loading hint rather than a stuck stub',
    lateContainer.textContent.includes('browserHint'),
    lateContainer.textContent.slice(0, 60),
  )

  await act(async () => { lateController.settle(loadedValue); await new Promise((r) => setTimeout(r, 30)) })
  check(
    'deferred: the panel adopts the controller that appeared after activation',
    lateContainer.textContent.includes('browserSummary') &&
      !lateContainer.querySelector('[data-slot-error]'),
    lateContainer.textContent.slice(0, 70),
  )
}

// ── Phase 3: DSH 0.1.7 shape — the entry exposes only its volatile `ui` field ──
// `ctx.settings.register` was deleted there, so the browser snapshot AND the host-projected
// config travel inside the entry namespace's single volatile field. The browser namespace is
// not a loader entry at all and answers `unavailable`; the panel must still work, and every
// write must be addressed under the `ui` prefix (the only paths 0.1.7 accepts).
{
  const entrySubs = new Set()
  const unavailableSnap = { status: 'unavailable', value: undefined, revision: undefined }
  let entrySnapshot = { status: 'loading', value: undefined, revision: undefined }
  const uiMutations = []
  const projectedConfig = {
    enabled: true,
    searchLimit: 5,
    storageRoot: '~/.dsh/memory',
    modules: { capture: true, extract: true, consolidate: true, evolve: true, recall: true, tools: true, outcome: true },
  }
  const entryController = {
    getSnapshot: () => entrySnapshot,
    subscribe: (fn) => { entrySubs.add(fn); return () => entrySubs.delete(fn) },
    set: () => {},
    mutate: (ops) => { uiMutations.push(ops); return Promise.resolve(true) },
    load: () => {},
    dispose: () => {},
  }
  const browserController = {
    getSnapshot: () => unavailableSnap,
    subscribe: () => () => {},
    set: () => {},
    mutate: () => Promise.resolve(true),
    load: () => {},
    dispose: () => {},
  }
  const volatileRegistered = []
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (k) => k },
    get: (name) => (name === 'configForms'
      ? { get: (ns) => (ns === 'dsh-self-improved-browser' ? browserController : entryController) }
      : undefined),
    slots: {
      inject: (n, fn) => fn(),
      register: (o, c) => { volatileRegistered.push({ o, c }); return () => {} },
    },
  })

  const volatileContainer = document.createElement('div')
  document.body.appendChild(volatileContainer)
  const volatileRoot = ReactDOMClient.createRoot(volatileContainer)
  const volatileSection = volatileRegistered.find((r) => r.o.name === 'settings.section')
  await act(async () => { volatileRoot.render(React.createElement(volatileSection.c, { t: (k) => k })) })

  const pathsOf = () => uiMutations.map((ops) => ops.map((o) => (o.path || []).join('.')))
  /** 0.1.7 条目镜像的形态：真实配置不在 value 里，全部塞在 volatile 的 ui 字段。 */
  const settleEntry = async (ui) => {
    entrySnapshot = { status: 'ready', revision: 1, value: { ui } }
    await act(async () => {
      entrySubs.forEach((fn) => fn())
      await new Promise((r) => setTimeout(r, 30))
    })
  }

  // 第一拍：镜像就绪，但宿主还没投影过配置 —— 字段里是 schema 默认值。
  // 这一拍正是旧版卡住的地方（value 里没有任何普通字段可渲染）。
  await settleEntry({
    config: '{}', set: '', want: '', snapshot: loadedValue.snapshot, action: '', detail: '',
  })
  check(
    '0.1.7: Config tab asks the host to project the config (ui.want) when only defaults are present',
    pathsOf().some((p) => p.includes('ui.want')),
    JSON.stringify(pathsOf()),
  )

  // 第二拍：宿主把当前生效配置投影过来，表单数据随之出现。
  await settleEntry({
    config: JSON.stringify(projectedConfig), set: '', want: '', snapshot: loadedValue.snapshot, action: '', detail: '',
  })
  check(
    '0.1.7: every form write is addressed under the ui prefix',
    uiMutations.every((ops) => ops.every((o) => (o.path || [])[0] === 'ui')),
    JSON.stringify(pathsOf()),
  )
  check(
    '0.1.7: Config tab renders the fields from ui.config, not the volatile-only value',
    volatileContainer.querySelectorAll('.__dsi_field').length > 0 && !volatileContainer.querySelector('[data-slot-error]'),
    'fields=' + volatileContainer.querySelectorAll('.__dsi_field').length,
  )

  const volatileTab = [...volatileContainer.querySelectorAll('button')].find((b) => b.textContent === 'tabMemories')
  await act(async () => { volatileTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  await act(async () => { await new Promise((r) => setTimeout(r, 30)) })

  check(
    '0.1.7: Memory tab renders the snapshot carried in ui.snapshot',
    volatileContainer.textContent.includes('browserSummary') &&
      !volatileContainer.querySelector('[data-slot-error]') &&
      !volatileContainer.textContent.includes('unavailable'),
    volatileContainer.textContent.slice(0, 70),
  )
  check(
    '0.1.7: the browse action rides the ui prefix',
    pathsOf().some((p) => p.includes('ui.action')),
    JSON.stringify(pathsOf()),
  )
  check(
    '0.1.7: no render error escaped during the volatile walkthrough',
    !reactErrors.some((e) => /Rendered more hooks|change in the order of Hooks/i.test(e)),
    reactErrors[0] ? reactErrors[0].slice(0, 120) : 'clean',
  )
}

console.error = originalError

console.log('=== Memory tab scope resolution + hook order ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
