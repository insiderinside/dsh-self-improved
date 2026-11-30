import fs from 'node:fs'

const ACCOUNT = '/Applications/DSH Desktop.app/Contents/Resources/app/node_modules/@deepseek-ai/dsh-client-ui-settings-account/lib/client.js'
const THEME  = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/@eternalnight/dsh-theme/lib/client.js`
const DSI_SRC = new URL('../../client.js', import.meta.url).pathname
const DSI_WEB = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/web/node_modules/dsh-self-improved/client.js`
const DSI_WP  = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/dsh-self-improved/client.js`
const DSI_LIB = new URL('../../lib/index.js', import.meta.url).pathname
const DSI_LIB_WEB = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/web/node_modules/dsh-self-improved/lib/index.js`

const results = []
const check = (name, pass) => { results.push([name, !!pass]) }

// ── settings-account: icons + wiring ───────────────────────────────────────
const acc = fs.readFileSync(ACCOUNT, 'utf8')
check('account: IconCordisPluginOutlineMedium for market', acc.includes('IconCordisPluginOutlineMedium'))
check('account: IconGlobeOutlineMedium for remote',        acc.includes('IconGlobeOutlineMedium'))
check('account: IconPersonalizationOutlineMedium for theme', acc.includes('IconPersonalizationOutlineMedium'))
check('account: no inline raw svg in items[]', !/id: "market"[\s\S]{0,120}?react_jsx_runtime\.jsx\)\("svg"/.test(acc))
check('account: theme dispatches dsh:open-theme-modal', acc.includes('dsh:open-theme-modal'))
check('account: native items preserved (settings/contact/signin)', acc.includes('id: "settings"') && acc.includes('id: "contact"') && (acc.includes('id: "signin"') || acc.includes('id: "signout"')))
check('account: no syntax error', (() => { try { new Function(acc.replace(/^/,'')) ; return true } catch { return false } })())

// ── dsh-theme: modal portal + event + local-first import ───────────────────
const th = fs.readFileSync(THEME, 'utf8')
check('theme: Fe portals modal to document.body', th.includes('ne.createPortal') && th.includes('createPortal(modal,document.body)'))
check('theme: Fe listens dsh:open-theme-modal',    th.includes('dsh:open-theme-modal'))
check('theme: fe has local-first saveDirectly',    th.includes('saveDirectly'))
check('theme: fe falls back when fetch fails',     th.includes('.catch(()=>{saveDirectly(finalData)})'))
check('theme: large image downscaled via canvas',  th.includes('canvas.toDataURL("image/jpeg",0.85)') || th.includes('toDataURL("image/jpeg",0.85)'))
check('theme: W labels data URLs human-readably',  th.includes('startsWith("data:")'))
check('theme: delete still tolerates absent API',  /\{method:"DELETE"[\s\S]{0,80}?\.catch\(\(\)=>\{\}\)/.test(th))
check(
  'theme: scaffolding uses configForms without a settled-snapshot gate',
  th.includes('cf.get(D)') && !th.includes('a.get("settingsScope")') && !th.includes('s.status!=="unavailable"'),
)
check(
  'theme: an unserved namespace falls back instead of freezing on unavailable',
  th.includes('s.status==="unavailable"?null:r') && th.includes('createFallbackThemeScope()'),
)
check('theme: no syntax error', (() => { try { new Function(th); return true } catch { return false } })())

// ── dsh-self-improved: hide rule + sync ────────────────────────────────────
const src = fs.readFileSync(DSI_SRC, 'utf8')
const web = fs.readFileSync(DSI_WEB, 'utf8')
const wp  = fs.readFileSync(DSI_WP, 'utf8')
check('dsi: web profile copy in sync', web === src)
check('dsi: webplugins profile copy in sync', wp === src)
check(
  'dsi: footer slot children hidden (anchor is display:contents)',
  src.includes('[data-slot="sidebar.footer.action"] > * { display: none !important; }') &&
    !src.includes('[data-slot="sidebar.footer.action"] { position: absolute'),
)
check('dsi: original settings.section registration intact', src.includes('ctx.slots.inject("settings.section"'))
check('dsi: no leftover custom MoreFooterAction', !src.includes('MoreFooterAction'))

// Settings-panel invariants. Both of these produced a blank Memory tab, so
// they are cheap static tripwires in front of the jsdom render suites.
check(
  'dsi: reloadScope is declared at module scope (BrowserSection uses it too)',
  /\n {4}function reloadScope\(scope\) \{/.test(src) && !/\n {6}function reloadScope\(scope\) \{/.test(src),
)
check(
  'dsi: every hook in BrowserSection precedes its early returns',
  (() => {
    const start = src.indexOf('function BrowserSection(props)')
    const end = src.indexOf('function MainSection(props)', start)
    const body = src.slice(start, end)
    const firstEarlyReturn = body.search(/if \(snapshot\.status === "unavailable"\)|if \(!data\) \{/)
    const lastHook = body.lastIndexOf('react.useState')
    return firstEarlyReturn !== -1 && lastHook !== -1 && lastHook < firstEarlyReturn
  })(),
)

// Settings transport invariants. The panel showed "Loading…" forever whenever
// the scope resolved to the localStorage stub, because activation always ran
// before the describe mirror answered. `settingsScope` is not a service this
// runtime provides at all, so probing it only ever produced dead code.
check(
  'dsi: scaffolds its scope from the configForms service, not a fictional settingsScope',
  src.includes('ctx.get("configForms")') && !src.includes('"settingsScope"'),
)
check(
  'dsi: the scope probe never gates on an already-settled snapshot',
  // `snap.value !== void 0` is the exact predicate that froze the localStorage
  // stub in place whenever the plugin activated before the mirror answered.
  src.includes('function probeConfigForm(ns)') && !src.includes('snap.value !== void 0'),
)
check(
  'dsi: scope resolution is deferred past activation (settings service may be late)',
  src.includes('function createDeferredScope(ns, probe)') &&
    src.includes('createDeferredScope("dsh-self-improved-browser", probeConfigForm)'),
)
check(
  'dsi: mutateScope lives at module scope and every write rides it',
  /\n {4}function mutateScope\(api, ns, scope, ops, revision\) \{/.test(src) &&
    !src.includes('api.settings.mutate({'),
)

// 0.1.7 settings model. `ctx.settings.register` was deleted there, so a namespace only exists
// if the plugin's own Config declares a `.volatile()` field; without one `describe()` drops the
// entry and the panel renders "Settings namespace unavailable". schemastery 3.18.1 (still used by
// the `web` profile, DSH 0.1.0-rc.7) has no `.volatile()` at all, so an unguarded call would stop
// the module from evaluating there — the guard is load-bearing, not cosmetic.
const lib = fs.readFileSync(DSI_LIB, 'utf8')
const libWeb = fs.readFileSync(DSI_LIB_WEB, 'utf8')
check('dsi: web profile server half in sync', libWeb === lib)
check(
  'dsi: .volatile() is capability-guarded before use',
  lib.includes('const supportsVolatile = typeof z.object({}).volatile === "function"') &&
    lib.includes('...supportsVolatile ? {'),
)
check(
  'dsi: the volatile channel is declared once, under the guard',
  (lib.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n').match(/\.volatile\(\)/g) || []).length === 1 &&
    lib.includes('}).default({}).volatile(),'),
)
check(
  'dsi: both settings transports kept (register for <=0.1.6, update for 0.1.7+)',
  lib.includes('ctx.settings?.register ? ctx.settings.register(browserNs, BrowserSchema)') &&
    lib.includes('ctx.settings.update(entryId,'),
)
check(
  'dsi: volatile writes are observed via loader/volatile-update',
  lib.includes('ctx.on("loader/volatile-update", () => pumpUi())'),
)
check(
  'dsi: mergeRuntimeConfig never recurses into a frozen volatile ref',
  /for \(const \[key, value\] of Object\.entries\(source \?\? \{\}\)\) \{\n {8}const current = target\[key\];\n {8}\/\/ volatile/.test(lib),
)
check(
  'dsi: client picks the browser channel that is actually served',
  src.includes('function createBrowserChannel(legacyScope, entryScope)') &&
    src.includes('createBrowserChannel(createDeferredScope("dsh-self-improved-browser", probeConfigForm), scope)'),
)
check(
  'dsi: client rewrites writes with the ui path prefix on 0.1.7',
  src.includes('path: ["ui"].concat(op.path)'),
)
check(
  'dsi: Config tab renders from the host-projected ui.config, not the volatile-only value',
  src.includes('volatileMode') && src.includes('JSON.parse(value.ui.config)'),
)
check(
  'dsi: Config tab submits through ui.set when fields are not volatile',
  src.includes('path: ["ui", "set"]'),
)

console.log('=== VERIFICATION MATRIX ===')
let all = true
for (const [n, p] of results) { console.log((p ? '✅' : '❌') + '  ' + n); if (!p) all = false }
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exit(all ? 0 : 1)
