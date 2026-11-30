/**
 * Runner for the dsh-theme + dsh-self-improved client patch suite.
 *
 * Verifies the patches applied to both plugins:
 *   1. the theme modal survives the hidden sidebar footer slot (portal +
 *      `dsh:open-theme-modal` event),
 *   2. image/video import keeps working when the Desktop profile has no plugin
 *      `webServer` (local-first Data URL fallback),
 *   3. the theme scope prefers `configForms` but still falls back to
 *      localStorage when the Host does not serve its namespace, and
 *   4. the dsh-self-improved settings panel loads its Memory tab instead of
 *      showing a blank face or "Loading…" forever, and
 *   5. the entry stays visible under the 0.1.7 settings model, which drops
 *      every namespace whose Config declares no `.volatile()` field.
 *
 * Usage: node test/theme/run-all.mjs
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const suites = [
  ['static patch assertions', 'verify-patches.mjs'],
  ['0.1.7 volatile entry visibility', 'volatile-entry-visibility.mjs'],
  ['theme card label behaviour', 'card-label.mjs'],
  ['dsh-self-improved sidebar footer isolation', 'sidebar-footer-isolation.mjs'],
  ['sidebar footer hiding (real Chromium)', 'footer-hiding-browser.mjs'],
  ['theme bundle end-to-end (jsdom)', 'theme-client-e2e.mjs'],
  ['theme settings scope resolution', 'theme-scope.mjs'],
  ['More-menu -> theme modal integration', 'theme-menu-integration.mjs'],
  ['settings panel scope + hook order (Memory tab)', 'memory-tab-hooks.mjs'],
  ['settings panel interaction walkthrough', 'memory-tab-interactions.mjs'],
]

let failed = 0
for (const [label, file] of suites) {
  const result = spawnSync(process.execPath, [join(here, file)], { stdio: 'inherit' })
  const ok = result.status === 0
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] ${label} (${file})\n`)
  if (!ok) failed += 1
}

console.log(`\n${failed === 0 ? 'ALL SUITES PASS' : failed + ' SUITE(S) FAILED'}`)
process.exit(failed === 0 ? 0 : 1)
