/**
 * Integration test for the "More" menu -> theme modal wiring.
 *
 * The patched AccountMenu ("... More") dispatches `dsh:open-theme-modal` and
 * also clicks the hidden native theme trigger. The patched theme footer
 * listens for that event. This test runs the real account-menu branch against
 * the real theme bundle in jsdom and asserts the modal actually opens.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

const requireReact = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react@18.3.1/node_modules/react/`)
const React = requireReact('react')
const requireReactDom = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/`)
const ReactDOMClient = requireReactDom('react-dom/client')
const ReactDOM = requireReactDom('react-dom')

const ACCOUNT = '/Applications/DSH Desktop.app/Contents/Resources/app/node_modules/@deepseek-ai/dsh-client-ui-settings-account/lib/client.js'
const THEME = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/@eternalnight/dsh-theme/lib/client.js`

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
  pretendToBeVisual: true,
})
const { window } = dom
global.window = window
global.document = window.document
Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true, writable: true })
global.localStorage = window.localStorage
global.CustomEvent = window.CustomEvent
global.Event = window.Event
global.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
global.IS_REACT_ACT_ENVIRONMENT = true
global.fetch = () => Promise.reject(new Error('no webServer'))
window.fetch = global.fetch
global.FileReader = class { readAsDataURL() {} }
global.Image = class { constructor() { this.width = 100; this.height = 100 } }

// ── Boot the real theme bundle ─────────────────────────────────────────────
let entry = null
window.__ModuleLoader__ = { load(e) { entry = e } }
new Function('window', 'globalThis', readFileSync(THEME, 'utf8'))(window, globalThis)
const themePlugin = entry.factory((id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  throw new Error('unexpected require: ' + id)
})

const themeRegistered = []
themePlugin.apply({
  effect: (fn) => fn(),
  locale: { register: () => () => {}, bind: () => (k) => k },
  get: () => undefined,
  slots: { inject: (n, fn) => fn(), register: (o, c) => { themeRegistered.push({ o, c }); return () => {} } },
})

const FOOTER = themeRegistered.find((r) => r.o.name === 'sidebar.footer.action')
const FOOTER_SNAPSHOT = { value: { enabled: true, mode: 'builtin', builtinId: 'deep-space', importedImages: [] } }

const root = ReactDOMClient.createRoot(document.getElementById('root'))
const { act } = requireReactDom('react-dom/test-utils')

await act(async () => {
  root.render(
    React.createElement(FOOTER.c, {
      wide: true,
      scope: { getSnapshot: () => FOOTER_SNAPSHOT, subscribe: () => () => {}, get: (k) => FOOTER_SNAPSHOT.value[k], set: () => {} },
      themeService: undefined,
      t: (k) => k,
    }),
  )
})

// The account menu reachable from the sidebar footer; the theme trigger is
// hidden by the dsh-self-improved CSS but stays clickable for delegation.
const themeTrigger = document.querySelector('.dt-footer-btn')
check('theme footer trigger rendered', !!themeTrigger)
check('theme modal closed initially', !document.querySelector('.dt-overlay'))

// ── Execute the REAL patched AccountMenu "theme" branch ────────────────────
// Extracted verbatim from the patched bundle so drift in that code is caught.
const accountSource = readFileSync(ACCOUNT, 'utf8')
const themeBranch = accountSource.match(
  /\} else if \(id === "theme"\) \{([\s\S]*?)\} else if \(id === "contact"\)/,
)
check('patched AccountMenu has a "theme" branch', !!themeBranch)

if (themeBranch) {
  const body = themeBranch[1]
  check('theme branch dispatches dsh:open-theme-modal', body.includes('dsh:open-theme-modal'))
  check('theme branch falls back to clicking the native trigger', body.includes('.dt-footer-btn'))

  // Run the branch body against a real `setOpen`, `window`, `document`.
  let closed = false
  const runBranch = new Function('setOpen', 'window', 'document', 'CustomEvent', body)
  await act(async () => {
    runBranch(() => { closed = true }, window, document, window.CustomEvent)
    await new Promise((r) => setTimeout(r, 20))
  })

  check('branch closes the More menu before acting', closed)
  check(
    'clicking "Theme" in the More menu opens the theme modal',
    !!document.querySelector('.dt-overlay'),
  )
  check(
    'opened modal is portaled onto document.body',
    document.querySelector('.dt-overlay')?.parentElement === document.body,
  )
}

console.log('=== More-menu -> theme modal INTEGRATION (real bundles, jsdom) ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
