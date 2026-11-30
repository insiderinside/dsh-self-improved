/**
 * Scope resolution for @eternalnight/dsh-theme.
 *
 * The theme reads and writes its settings through a scope object. Three worlds
 * have to work, and each used to break differently:
 *
 *   1. `configForms` is present and the `dsh-theme` namespace is served — the
 *      controller persists through the Host settings document.
 *   2. `configForms` is present but the namespace is NOT served — the controller
 *      reports `unavailable` forever, so the scope must fall back to localStorage
 *      or the panel sits on "Loading…" permanently.
 *   3. `configForms` is absent entirely (older runtime) — localStorage only.
 *
 * The bundle is minified, so these are asserted through the public scope the
 * plugin hands to its components, not through internal identifiers.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

// ── DOM first, react-dom second ────────────────────────────────────────────
// react-dom runs its event-strategy feature detection at module load; requiring
// it before the jsdom globals exist pins it to the legacy `input` polyfill path.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
  pretendToBeVisual: true,
})
const { window } = dom
global.window = window
global.document = window.document
Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true, writable: true })
global.HTMLElement = window.HTMLElement
global.Node = window.Node
global.Event = window.Event
global.CustomEvent = window.CustomEvent
global.localStorage = window.localStorage
global.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
global.cancelAnimationFrame = (id) => clearTimeout(id)
global.IS_REACT_ACT_ENVIRONMENT = true

const requireReact = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react@18.3.1/node_modules/react/`)
const React = requireReact('react')
const requireReactDom = createRequire(
  `${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/`,
)
const ReactDOM = requireReactDom('react-dom')

const THEME = process.env.DTH_THEME || `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/@eternalnight/dsh-theme/lib/client.js`
const SOURCE = readFileSync(THEME, 'utf8')

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

const loadPlugin = () => {
  // The bundle calls `window.__ModuleLoader__.load({ id, factory })`; the host
  // later invokes `factory(require)` to obtain the plugin exports.
  let entry = null
  window.__ModuleLoader__ = { load: (e) => { entry = e } }
  // Executing the file only registers the entry with the module loader.
  // eslint-disable-next-line no-new-func
  new Function('window', 'globalThis', SOURCE)(window, globalThis)
  if (!entry || typeof entry.factory !== 'function') {
    throw new Error('bundle did not register with __ModuleLoader__')
  }
  return entry.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    throw new Error('unexpected require: ' + id)
  })
}

/** Build a controller stub matching ConfigFormController's public surface. */
const makeController = () => {
  const subscribers = new Set()
  let snap = { status: 'loading', value: undefined, revision: undefined }
  const writes = []
  const self = {
    writes,
    getSnapshot: () => snap,
    subscribe: (fn) => {
      subscribers.add(fn)
      return () => subscribers.delete(fn)
    },
    get: (k) => (snap.value ? snap.value[k] : undefined),
    set: (k, v) => {
      writes.push([k, v])
      return Promise.resolve(true)
    },
    unsettle: () => {
      snap = { status: 'unavailable', value: undefined, revision: undefined }
      subscribers.forEach((fn) => fn())
    },
    settle: (value) => {
      snap = { status: 'ready', value, revision: 1 }
      subscribers.forEach((fn) => fn())
    },
  }
  return self
}

/** Apply the bundle and return the scope object handed to every component. */
const scopeFor = (configForms) => {
  const registered = []
  const plugin = loadPlugin()
  plugin.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (k) => k },
    get: (name) => (name === 'configForms' ? configForms : undefined),
    slots: {
      inject: (name, fn) => fn(),
      register: (opts, component) => {
        registered.push({ opts, component })
        return () => {}
      },
    },
  })
  const section = registered.find((r) => r.opts.name === 'settings.section')
  if (!section) throw new Error('settings.section was not registered')
  return section.opts.inject().scope
}

// ── 1. controller present, namespace served ────────────────────────────────
{
  const controller = makeController()
  const scope = scopeFor({ get: (ns) => (ns === 'dsh-theme' ? controller : undefined) })

  check(
    'served namespace: the scope is not the localStorage fallback',
    scope.getSnapshot().status === 'loading',
    'status=' + scope.getSnapshot().status,
  )

  let notified = 0
  const off = scope.subscribe(() => { notified += 1 })
  controller.settle({ enabled: true, imageSrc: '/dsh-theme/assets/import-images/x.png' })
  check('served namespace: controller changes reach subscribers', notified > 0, 'notified=' + notified)
  check(
    'served namespace: reads come from the controller',
    scope.getSnapshot().value.imageSrc === '/dsh-theme/assets/import-images/x.png',
    String(scope.getSnapshot().value && scope.getSnapshot().value.imageSrc),
  )
  check('served namespace: get() reads a single field', scope.get('enabled') === true)

  scope.set('dim', 0.3)
  check(
    'served namespace: writes ride the controller (Host persistence)',
    controller.writes.length === 1 && controller.writes[0][0] === 'dim',
    JSON.stringify(controller.writes),
  )
  off()
}

// ── 2. controller present, namespace NOT served ────────────────────────────
{
  window.localStorage.setItem('dsh-theme:settings', JSON.stringify({ dim: 0.42, mode: 'image' }))
  const controller = makeController()
  const scope = scopeFor({ get: () => controller })
  // The mirror answers, but the Host never registered `dsh-theme`.
  controller.unsettle()

  const unserved = scope.getSnapshot()
  check(
    'unserved namespace: falls back instead of staying unavailable',
    unserved.status !== 'unavailable' && unserved.value !== undefined,
    'status=' + unserved.status,
  )
  check(
    'unserved namespace: the fallback exposes the persisted localStorage value',
    !!unserved.value && unserved.value.dim === 0.42,
    JSON.stringify(unserved.value && unserved.value.dim),
  )

  const before = controller.writes.length
  scope.set('dim', 0.11)
  check(
    'unserved namespace: writes do not reach a controller that cannot accept them',
    controller.writes.length === before,
    'controller writes=' + controller.writes.length,
  )
  check(
    'unserved namespace: writes land in localStorage instead',
    JSON.parse(window.localStorage.getItem('dsh-theme:settings')).dim === 0.11,
  )
  window.localStorage.removeItem('dsh-theme:settings')
}

// ── 3. no settings service at all (older runtime) ──────────────────────────
{
  const scope = scopeFor(undefined)
  check(
    'no settings service: the scope still yields a usable snapshot',
    scope.getSnapshot().value !== undefined && typeof scope.getSnapshot().value.mode === 'string',
    JSON.stringify(scope.getSnapshot().value && scope.getSnapshot().value.mode),
  )
  scope.set('themeAlpha', 0.5)
  check(
    'no settings service: writes still persist to localStorage',
    JSON.parse(window.localStorage.getItem('dsh-theme:settings')).themeAlpha === 0.5,
  )
  window.localStorage.removeItem('dsh-theme:settings')
}

console.log('=== dsh-theme scope resolution ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
