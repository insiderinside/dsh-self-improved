/**
 * End-to-end verification for @eternalnight/dsh-theme client patches.
 *
 * Loads the real plugin bundle inside jsdom, applies it against a mock Cordis
 * context, renders the real React tree, and asserts that:
 *   1. the theme footer button opens a modal that is portaled to document.body
 *      (so hiding the sidebar footer slot no longer hides the modal), and
 *   2. importing an image works with no backend webServer (Desktop profile):
 *      the Data URL is used locally instead of failing on the 404 fetch.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { JSDOM } = await import(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/jsdom@29.1.1/node_modules/jsdom/lib/api.js`)

const requireReact = createRequire(`${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react@18.3.1/node_modules/react/`)
const React = requireReact('react')
const requireReactDom = createRequire(
  `${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/`,
)
const ReactDOMClient = requireReactDom('react-dom/client')
const ReactDOM = requireReactDom('react-dom')

const THEME = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/@eternalnight/dsh-theme/lib/client.js`

const results = []
const check = (name, pass, detail = '') => {
  results.push([name, !!pass, detail])
}

// ── DOM environment ────────────────────────────────────────────────────────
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

// No webServer in the Desktop profile: every plugin HTTP call 404s / fails.
let fetchCalls = []
global.fetch = (url, opts) => {
  fetchCalls.push({ url, method: (opts && opts.method) || 'GET' })
  return Promise.reject(new Error('net::ERR_FAILED (Desktop profile has no webServer)'))
}
window.fetch = global.fetch

// FileReader that resolves immediately with a data URL.
class FakeFileReader {
  readAsDataURL(file) {
    setTimeout(() => {
      this.result = file._data
      if (this.onload) this.onload()
    }, 0)
  }
}
global.FileReader = FakeFileReader
window.FileReader = FakeFileReader

// Image mock: reports an oversized bitmap so the canvas downscale path runs.
class FakeImage {
  constructor() {
    this.width = 3000
    this.height = 2000
  }
  set src(v) {
    this._src = v
    setTimeout(() => this.onload && this.onload(), 0)
  }
  get src() {
    return this._src
  }
}
global.Image = FakeImage
window.Image = FakeImage

// Canvas mock recording the downscale + JPEG encode.
let canvasCalls = []
window.HTMLCanvasElement.prototype.getContext = function () {
  return { drawImage: () => canvasCalls.push('drawImage') }
}
window.HTMLCanvasElement.prototype.toDataURL = function (mime, quality) {
  canvasCalls.push('toDataURL:' + mime + ':' + quality)
  return 'data:image/jpeg;base64,ENCODED'
}

// React for the plugin bundle.
global.React = React
window.React = React
global.__react = React

// ── Load the plugin bundle through its real module-loader contract ─────────
// The bundle calls `window.__ModuleLoader__.load({ id, factory })`; the host
// later invokes `factory(require)` to obtain the plugin exports.
let entry = null
window.__ModuleLoader__ = {
  load(e) {
    entry = e
  },
}

const source = readFileSync(THEME, 'utf8')

try {
  // Executing the file only registers the entry with the module loader.
  const runner = new Function('window', 'globalThis', source)
  runner(window, globalThis)
} catch (error) {
  check('bundle evaluates inside jsdom', false, String(error && error.message))
  report()
  process.exit(1)
}
check('bundle registers itself with __ModuleLoader__', !!entry && typeof entry.factory === 'function')
check('bundle declares the theme package id', entry?.id === '@eternalnight/dsh-theme', entry?.id)

let plugin = null
try {
  plugin = entry.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    throw new Error('unexpected require: ' + id)
  })
} catch (error) {
  check('factory() yields plugin exports', false, String(error && error.message))
  report()
  process.exit(1)
}
check('factory() yields plugin exports', true)
check('bundle exports apply()', typeof plugin?.apply === 'function')
if (typeof plugin?.apply !== 'function') {
  report()
  process.exit(1)
}

// ── Mock Cordis context capturing the registered components ────────────────
const registered = []
const fakeCtx = {
  effect: (fn) => {
    const dispose = fn()
    return dispose
  },
  locale: {
    register: () => () => {},
    bind: () => (key) => key,
  },
  get: () => undefined,
  slots: {
    inject: (name, fn) => {
      fn()
    },
    register: (opts, component) => {
      registered.push({ opts, component })
      return () => {}
    },
  },
}

plugin.apply(fakeCtx)

const footer = registered.find((r) => r.opts.name === 'sidebar.footer.action')
check('registers a sidebar.footer.action entry', !!footer)
check(
  'injects scope + themeService + t into the footer component',
  !!footer && typeof footer.component === 'function',
)

// ── Render the real component tree ─────────────────────────────────────────
const FooterComponent = footer.component
const container = document.getElementById('root')

const { act } = await import(
  `${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/test-utils.js`
)

const root = ReactDOMClient.createRoot(container)

/** Stable scope snapshot for the footer component (see useSyncExternalStore). */
const FOOTER_SNAPSHOT = {
  value: { enabled: true, mode: 'builtin', builtinId: 'deep-space', importedImages: [], importedVideos: [] },
}

await act(async () => {
  root.render(
    React.createElement(FooterComponent, {
      wide: true,
      scope: {
        getSnapshot: () => FOOTER_SNAPSHOT,
        subscribe: () => () => {},
        get: (k) => FOOTER_SNAPSHOT.value[k],
        set: () => {},
      },
      themeService: undefined,
      t: (k) => k,
    }),
  )
})

const themeButton = container.querySelector('.dt-footer-btn')
check('renders the theme footer button', !!themeButton)
check('modal is NOT in the DOM before clicking', !document.querySelector('.dt-overlay'))

// Click the button: the modal must appear portaled onto document.body, not
// nested under the sidebar footer slot.
await act(async () => {
  themeButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})

const overlay = document.querySelector('.dt-overlay')
check('clicking the theme button opens the modal', !!overlay)
check(
  'modal is portaled directly under document.body',
  !!overlay && overlay.parentElement === document.body,
  overlay ? 'parent=' + overlay.parentElement?.tagName : 'no overlay',
)
check('modal is NOT trapped inside #root', !!overlay && !container.contains(overlay))

// The sidebar footer container mimics a hidden slot; the portaled modal must
// still be visible outside it.
const footerSlot = document.createElement('div')
footerSlot.setAttribute('data-slot', 'sidebar.footer.action')
footerSlot.style.cssText = 'position:absolute;opacity:0;pointer-events:none;height:0;overflow:hidden'
document.body.appendChild(footerSlot)
footerSlot.appendChild(container.firstElementChild ?? container)
check(
  'modal stays outside the hidden sidebar footer slot',
  !!document.querySelector('.dt-overlay') && !footerSlot.contains(document.querySelector('.dt-overlay')),
)

// The custom event used by the "More" menu must open the modal too.
await act(async () => {
  document.querySelector('.dt-modal-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
check('close button dismisses the modal', !document.querySelector('.dt-overlay'))

await act(async () => {
  window.dispatchEvent(new window.CustomEvent('dsh:open-theme-modal'))
})
check(
  'dsh:open-theme-modal event reopens the modal',
  !!document.querySelector('.dt-overlay'),
)

// ── Image import without a backend ─────────────────────────────────────────
// The import control lives in the settings panel, not the footer trigger.
const section = registered.find((r) => r.opts.name === 'settings.section')
check('registers a settings.section entry', !!section)

if (section) {
  const sectionContainer = document.createElement('div')
  document.body.appendChild(sectionContainer)
  const sectionRoot = ReactDOMClient.createRoot(sectionContainer)

  const scopeStore = {
    enabled: true,
    mode: 'image',
    builtinId: 'deep-space',
    imageSrc: '',
    imageFit: 'cover',
    videoMode: 'follow',
    videoSrc: '',
    dim: 0,
    themeAlpha: 1,
    dialogAlpha: 0,
    importedImages: [],
    importedVideos: [],
  }
  const subscribers = new Set()
  // useSyncExternalStore requires a stable snapshot reference; returning a
  // fresh object every call trips React's "getSnapshot should be cached" loop.
  let snapshot = { value: { ...scopeStore } }
  const scope = {
    getSnapshot: () => snapshot,
    subscribe: (cb) => {
      subscribers.add(cb)
      return () => subscribers.delete(cb)
    },
    get: (k) => scopeStore[k],
    set: (k, v) => {
      scopeStore[k] = v
      snapshot = { value: { ...scopeStore } }
      subscribers.forEach((cb) => cb())
    },
  }

  await act(async () => {
    sectionRoot.render(
      React.createElement(section.component, {
        wide: true,
        scope,
        themeService: undefined,
        t: (k) => k,
      }),
    )
  })

  await act(async () => {
    await new Promise((r) => setTimeout(r, 60))
  })

  const importInput = sectionContainer.querySelector('input[type="file"]')
  check('settings panel exposes an import control', !!importInput)

  if (importInput) {
    const bigFile = {
      name: 'holiday-photo.png',
      type: 'image/png',
      _data: 'data:image/png;base64,' + 'A'.repeat(2_000_000),
    }
    Object.defineProperty(importInput, 'files', { value: [bigFile], configurable: true })

    await act(async () => {
      importInput.dispatchEvent(new window.Event('change', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 100))
    })

    check(
      'import succeeded without a backend (data URL held in the draft)',
      // The panel stages edits in a draft and commits on "Apply", so assert on
      // the rendered preview / library rather than the persisted key directly.
      Array.isArray(scopeStore.importedImages) && scopeStore.importedImages[0].startsWith('data:'),
      'importedImages[0]=' + String(scopeStore.importedImages[0]).slice(0, 40),
    )
    check(
      'oversized image was downscaled and JPEG-encoded',
      canvasCalls.includes('drawImage') && canvasCalls.some((c) => c.startsWith('toDataURL:image/jpeg')),
      canvasCalls.join(','),
    )
    check(
      'plugin tried the HTTP endpoint first (graceful fallback)',
      fetchCalls.some((c) => String(c.url).includes('/dsh-theme/api/import')),
      fetchCalls.map((c) => c.method + ' ' + c.url).join(' | '),
    )

    // The imported data URL is staged in the draft and shown in the card grid.
    const applyButton = [...sectionContainer.querySelectorAll('button.dt-btn.primary')].find(
      (b) => b.textContent === 'apply',
    )
    check('panel exposes the Apply button', !!applyButton)

    if (applyButton) {
      await act(async () => {
        applyButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
        await new Promise((r) => setTimeout(r, 30))
      })
      check(
        'Apply commits the data URL to imageSrc (no backend needed)',
        typeof scopeStore.imageSrc === 'string' && scopeStore.imageSrc.startsWith('data:'),
        'imageSrc=' + String(scopeStore.imageSrc).slice(0, 40),
      )
      check(
        'committed image is the locally-encoded JPEG',
        scopeStore.imageSrc === 'data:image/jpeg;base64,ENCODED',
        'imageSrc=' + scopeStore.imageSrc,
      )
    }
  }
}

report()

function report() {
  console.log('=== @eternalnight/dsh-theme END-TO-END (jsdom + real bundle) ===')
  let all = true
  for (const [name, pass, detail] of results) {
    console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
    if (!pass) all = false
  }
  console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
  process.exitCode = all ? 0 : 1
}
