/**
 * Regression: a profile patch file must stay bounded.
 *
 *   node test/regression/ui-config-recursion.mjs
 *
 * `plainOwnConfig()` used to serialize the whole config — including `ui`,
 * whose `config` field *is* that same serialization. Every write re-embedded
 * the previous string, so the value doubled per round-trip: a user profile
 * patch file grew to 105 MB / 1.34M lines, YAML-parsed to ~1.7 GB heap, and
 * the service OOM-crashed in a restart loop.
 *
 * Fixed by dropping `ui` from the projection. This gate reads profile patch
 * files and fails if any grows past a ceiling again. It deliberately checks
 * whole-file size and line count, not a single folded line: the folded YAML
 * kept each physical line ~80 chars even while the file ballooned.
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Healthy profiles are <1 MB (the memory-browser snapshot is the bulk of it).
const MAX_BYTES = 4 * 1024 * 1024
const MAX_LINES = 20_000
const home = process.env.DSH_HOME || join(process.env.HOME ?? '', '.dsh')
const profiles = join(home, 'profiles')

if (!existsSync(profiles)) {
  console.log('ui-config-recursion check skipped (no profiles dir)')
  process.exit(0)
}

let checked = 0
for (const name of readdirSync(profiles)) {
  const file = join(profiles, name, 'cordis.patch.yml')
  if (!existsSync(file)) continue
  checked++
  const { size } = statSync(file)
  assert.ok(
    size < MAX_BYTES,
    `${name}: cordis.patch.yml is ${size} bytes (limit ${MAX_BYTES}) — config self-embedding regressed`,
  )
  const lines = readFileSync(file, 'utf8').split('\n').length
  assert.ok(
    lines < MAX_LINES,
    `${name}: cordis.patch.yml has ${lines} lines (limit ${MAX_LINES}) — config self-embedding regressed`,
  )
}

console.log(`ui-config-recursion check passed (${checked} profile patch file(s))`)
