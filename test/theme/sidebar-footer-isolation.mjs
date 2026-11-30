/**
 * Verifies the dsh-self-improved sidebar footer isolation patch.
 *
 * The unified "More" menu lives in the app's own AccountMenu, so the original
 * footer launchers must be hidden without removing them from the DOM (the menu
 * delegates clicks to them). Hiding via `display:none` also hid the theme
 * modal, which used to render inside the slot — hence the opacity trick.
 *
 * Usage: node test/theme/sidebar-footer-isolation.mjs
 */
import { readFileSync } from 'node:fs'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

const CLIENT = new URL('../../client.js', import.meta.url).pathname
const WEB_COPY = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/web/node_modules/dsh-self-improved/client.js`
const WEBPLUGINS_COPY = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/dsh-self-improved/client.js`

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

const dom = new JSDOM(
  '<!doctype html><html><head></head><body>' +
    '<div data-slot="sidebar.footer.action">' +
    '<button class="dshMarketLauncher">market</button>' +
    '<button class="dt-footer-btn">theme</button>' +
    '</div></body></html>',
  { url: 'http://127.0.0.1/' },
)
global.window = dom.window
global.document = dom.window.document
global.localStorage = dom.window.localStorage

const source = readFileSync(CLIENT, 'utf8')

// Profile copies must stay byte-identical with the canonical source.
check('canonical client.js matches the web profile copy', readFileSync(WEB_COPY, 'utf8') === source)
check('canonical client.js matches the webplugins profile copy', readFileSync(WEBPLUGINS_COPY, 'utf8') === source)

let entry = null
dom.window.__ModuleLoader__ = { load: (e) => { entry = e } }
new Function('window', 'globalThis', source)(dom.window, globalThis)

const React = {
  createElement: () => null,
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useMemo: (f) => f(),
  useCallback: (f) => f,
  useSyncExternalStore: (_s, g) => g(),
}
const plugin = entry.factory((id) => (id === 'react' ? { __esModule: true, default: React, ...React } : {}))

const slots = []
plugin.apply({
  effect: (fn) => fn(),
  locale: { register: () => () => {}, bind: () => (k) => k },
  get: () => undefined,
  slots: {
    inject: (n, fn) => fn(),
    register: (o, c) => { slots.push({ o, c }); return () => {} },
  },
})

const style = document.getElementById('dsh-hide-footer-actions')
check('injects the footer isolation stylesheet', !!style)

const rule = style?.textContent ?? ''
// The slot anchor carries `display: contents` (scoped-slots.tsx:652), so it
// generates no box: hiding has to target its rendered children. A rule that
// sets box properties (position/opacity/height/overflow) on the anchor is a
// silent no-op that leaves the plugin buttons in the sidebar — see
// footer-hiding-browser.mjs for the Chromium proof.
check('hides the slot children, not the display:contents anchor', /\[data-slot="sidebar\.footer\.action"\]\s*>\s*\*/.test(rule))
check('uses display:none, which applies regardless of the anchor display', /display:\s*none\s*!important/.test(rule))
check('does NOT rely on box properties on the anchor', !/\[data-slot="sidebar\.footer\.action"\]\s*\{[^}]*opacity/.test(rule))
check('keeps a non-portaled overlay reachable as a safety net', /\[role="dialog"\]/.test(rule) && /\[role="presentation"\]/.test(rule))
check('original launchers stay in the DOM for click delegation', !!document.querySelector('.dshMarketLauncher') && !!document.querySelector('.dt-footer-btn'))
check('settings.section registration is preserved', slots.some((s) => s.o.name === 'settings.section'))
check('does not register a duplicate footer action', !slots.some((s) => s.o.name === 'sidebar.footer.action'))
check('no leftover bespoke MoreFooterAction component', !source.includes('MoreFooterAction'))

console.log('=== dsh-self-improved sidebar footer isolation ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
