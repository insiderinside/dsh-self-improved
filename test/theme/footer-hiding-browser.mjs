/**
 * Real-browser proof that the sidebar footer actions are actually hidden.
 *
 * The host renders every slot through
 * `<div data-slot="<key>" style="display:contents">` (scoped-slots.tsx:652),
 * so the anchor generates no box. CSS box properties set on the anchor
 * (`position`, `opacity`, `height`, `overflow`) therefore have no effect, and
 * a rule that relies on them leaves the plugin buttons visible in the sidebar.
 * jsdom performs no cascade or layout, so this check needs Chromium.
 *
 * The stylesheet is read from the shipped `client.js`, so the test always
 * asserts what the plugin actually injects.
 *
 * Usage: node test/theme/footer-hiding-browser.mjs
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const { chromium } = createRequire(
  `${process.env.DSH_REPO || `${process.env.HOME}/Projects/deepseek-harness`}/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright/`,
)('playwright')

const CLIENT = new URL('../../client.js', import.meta.url).pathname
const source = readFileSync(CLIENT, 'utf8')

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

// ── Extract the stylesheet the plugin really injects ───────────────────────
const cssMatch = source.match(/style\.textContent\s*=\s*\n?\s*('(?:[^'\\]|\\.)*'|\s*'[^']*'\s*\+[\s\S]*?);\n/)
const cssLiteral = cssMatch
  ? cssMatch[1].replace(/\n\s*\+\s*/g, ' + ')
  : null

let css = ''
if (cssLiteral) {
  // Evaluate the JS string-concatenation expression without running the bundle.
  css = new Function('return ' + cssLiteral)()
}
check('extracted the injected stylesheet from client.js', css.length > 0)
check(
  'stylesheet hides the slot children, not the display:contents anchor',
  /\[data-slot="sidebar\.footer\.action"\]\s*>\s*\*/.test(css),
  css.split('\n')[0],
)
check(
  'stylesheet does not rely on box properties on the anchor',
  !/\[data-slot="sidebar\.footer\.action"\]\s*(?:,|\{)[^}]*opacity:\s*0/.test(css),
)

// ── Reproduce the real sidebar DOM ─────────────────────────────────────────
const ANCHOR = 'display: contents;'
const page = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<div class="footArea">
  <div class="footerActions">
    <div data-slot="sidebar.footer.action" style="${ANCHOR}">
      <button class="dshMarketLauncher">market</button>
      <button class="bridge-btn">remote</button>
      <div class="dt-footer"><button class="dt-footer-btn">theme</button></div>
    </div>
  </div>
  <div class="settingsArea">
    <div data-slot="sidebar.settings" style="${ANCHOR}">
      <button class="settings-btn">settings</button>
    </div>
  </div>
</div>
<div id="portal-mount"></div>
</body></html>`

const browser = await chromium.launch()
const browserPage = await browser.newPage({ viewport: { width: 400, height: 600 } })
await browserPage.setContent(page)

const probe = async () =>
  browserPage.evaluate(() => {
    const vis = (el) => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return {
        display: s.display,
        rect: { w: Math.round(r.width), h: Math.round(r.height) },
        visible: r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden',
      }
    }
    const footer = document.querySelector('.footerActions')
    const slot = document.querySelector('[data-slot="sidebar.footer.action"]')
    return {
      market: vis(document.querySelector('.dshMarketLauncher')),
      remote: vis(document.querySelector('.bridge-btn')),
      theme: vis(document.querySelector('.dt-footer-btn')),
      settings: vis(document.querySelector('.settings-btn')),
      footerHeight: Math.round(footer.getBoundingClientRect().height),
      anchorDisplay: getComputedStyle(slot).display,
    }
  })

// ── Baseline: without the stylesheet the buttons are visible ───────────────
const before = await probe()
check('anchor really is display:contents (the regression precondition)', before.anchorDisplay === 'contents', before.anchorDisplay)
check('baseline: market trigger visible without the stylesheet', before.market.visible)
check('baseline: theme trigger visible without the stylesheet', before.theme.visible)

// ── Regression proof: the OLD anchor-level rule does NOT hide anything ─────
await browserPage.addStyleTag({
  content:
    'body [data-slot="sidebar.footer.action"] { position: absolute !important; opacity: 0 !important; pointer-events: none !important; height: 0 !important; overflow: hidden !important; margin: 0 !important; padding: 0 !important; }',
})
const oldRule = await probe()
check(
  'REGRESSION PROOF: box properties on the display:contents anchor fail to hide the triggers',
  oldRule.market.visible && oldRule.theme.visible,
  'market=' + (oldRule.market.visible ? 'visible' : 'hidden') + ' theme=' + (oldRule.theme.visible ? 'visible' : 'hidden'),
)
await browserPage.evaluate(() => {
  for (const el of document.querySelectorAll('style')) if (!el.id) el.remove()
})

// ── Apply the shipped stylesheet ───────────────────────────────────────────
await browserPage.addStyleTag({ content: css })
const after = await probe()

check('market trigger is hidden', !after.market.visible, JSON.stringify(after.market.rect))
check('remote trigger is hidden', !after.remote.visible, JSON.stringify(after.remote.rect))
check('theme trigger is hidden', !after.theme.visible, JSON.stringify(after.theme.rect))
check('hidden triggers use display:none', after.market.display === 'none', after.market.display)
check('the footer action row collapses to zero height', after.footerHeight === 0, 'h=' + after.footerHeight)
check('Settings below stays visible and reachable', after.settings.visible)

// ── A portaled overlay must stay visible (that was the earlier bug) ────────
await browserPage.evaluate(() => {
  const overlay = document.createElement('div')
  overlay.className = 'dt-overlay'
  overlay.setAttribute('role', 'presentation')
  overlay.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh'
  document.body.appendChild(overlay)
})
const overlayVisible = await browserPage.evaluate(() => {
  const el = document.querySelector('.dt-overlay')
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none'
})
check('a body-portaled theme overlay stays visible', overlayVisible)

// ── Programmatic click delegation must still work on hidden triggers ──────
const clickDelegation = await browserPage.evaluate(() => {
  const out = {}
  for (const [key, sel] of [['market', '.dshMarketLauncher'], ['theme', '.dt-footer-btn']]) {
    let fired = false
    const el = document.querySelector(sel)
    el.addEventListener('click', () => { fired = true }, { once: true })
    el.click()
    out[key] = fired
  }
  return out
})
check('clicking the hidden market trigger still fires (More menu delegation)', clickDelegation.market)
check('clicking the hidden theme trigger still fires (More menu delegation)', clickDelegation.theme)

await browser.close()

console.log('=== sidebar footer hiding (real Chromium) ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
