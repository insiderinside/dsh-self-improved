/**
 * Behaviour test for the theme plugin's card-label helper `W`.
 *
 * Imported images used to be stored only under a server path, so the card
 * label could be the file stem. With the Desktop local-first fallback the
 * source is a `data:` URL, whose stem is a multi-hundred-KB base64 blob —
 * unusable as a label. `W` must therefore return a short, human-readable and
 * stable-but-distinct label for data URLs.
 *
 * Usage: node test/theme/card-label.mjs
 */
import { readFileSync } from 'node:fs'

const THEME = `${process.env.DSH_HOME || `${process.env.HOME}/.dsh`}/profiles/webplugins/node_modules/@eternalnight/dsh-theme/lib/client.js`
const source = readFileSync(THEME, 'utf8')

const start = source.indexOf('function W(a){')
const end = source.indexOf('function Me(', start)

const results = []
const check = (name, pass, detail = '') => results.push([name, !!pass, detail])

check('extracted the W helper from the real bundle', start !== -1 && end > start)

if (start !== -1 && end > start) {
  // `W` closes over `Le`; supply the same truncation helper.
  const Le = (s, n) => (s == null ? '' : ((s = String(s)), s.length <= n ? s : s.slice(0, n - 1) + '\u2026'))
  const W = new Function('Le', 'return ' + source.slice(start, end))(Le)

  const a = 'data:image/jpeg;base64,AAAA1111BBBB2222'
  const b = 'data:image/jpeg;base64,CCCC3333DDDD4444'
  const labelA = W(a)
  const labelB = W(b)

  check('data URL yields a short human-readable label', labelA.startsWith('\u81EA\u5B9A\u4E49\u56FE\u7247'), labelA)
  check('label stays short', labelA.length <= 20, 'len=' + labelA.length)
  check('label never leaks base64 payload', !labelA.includes('AAAA1111'), labelA)
  check('distinct data URLs get distinct labels', labelA !== labelB, labelA + ' vs ' + labelB)
  check('same data URL yields a stable label', W(a) === labelA)
  check('server path still uses the file stem', W('/dsh-theme/assets/import-images/holiday.jpg') === 'holiday')
  check('long stem is truncated to 15 chars', W('/dsh-theme/assets/import-images/ChatGPT_Image_16_Sep_2026_11.04.00.png').length === 15)
  check('empty input is safe', W('') === '')
}

console.log('=== theme card label (W) behaviour ===')
let all = true
for (const [name, pass, detail] of results) {
  console.log((pass ? '✅' : '❌') + '  ' + name + (detail ? '   [' + detail + ']' : ''))
  if (!pass) all = false
}
console.log('\nRESULT:', all ? 'ALL PASS' : 'FAILURES PRESENT')
process.exitCode = all ? 0 : 1
