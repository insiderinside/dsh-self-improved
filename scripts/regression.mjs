/**
 * Fixed regression task set runner (paper §3.5.3 selective retention).
 *
 *   npm run regression              # run every frozen task
 *   npm run regression -- --freeze  # (re)record the manifest hash - only on purpose
 *
 * Why this exists: before an Agent System Revision can be judged, there has to be a
 * task set that was fixed in advance. Judging a change with a task set edited after
 * seeing the result proves nothing, so the manifest hash is recorded and re-checked
 * on every run. The hash is a tripwire, not a security control - whoever can edit
 * tasks.json can also regenerate the hash; the external anchor is the copy of this
 * hash kept outside the repository (README + ICM).
 *
 * The set covers only what a deterministic check can promise. Anything whose
 * correctness depends on the model (does the prompt actually change extraction
 * behaviour?) is NOT a task here - that is what `npm run novelty` and
 * `/memory status` observe in production instead.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifestPath = join(root, 'test/regression/tasks.json')
const hashPath = join(root, 'test/regression/tasks.sha256')
const lockPath = join(root, 'test/regression/tasks.lock')
const manifestText = readFileSync(manifestPath, 'utf8')
const digest = createHash('sha256').update(manifestText).digest('hex')
const manifest = JSON.parse(manifestText)

/**
 * Hash every check file the manifest points at, not just the manifest.
 *
 * Hashing only tasks.json left the obvious hole: a task could stay listed while its
 * test body was weakened until it passed. The task list would be intact and the gate
 * would be worthless. The check files are the evidence, so they are locked too.
 *
 * The path comes from the `check` command rather than a new manifest field, so the
 * approved manifest (and its recorded hash) does not change.
 */
const checkFiles = manifest.tasks
  .map((task) => (task.check.match(/([\w./-]+\.mjs)/) ?? [])[1])
  .filter(Boolean)
const sha256 = (text) => createHash('sha256').update(text).digest('hex')

if (process.argv.includes('--freeze')) {
  const files = {}
  for (const file of checkFiles) files[file] = sha256(readFileSync(join(root, file), 'utf8'))
  writeFileSync(hashPath, `${digest}\n`)
  writeFileSync(lockPath, `${JSON.stringify({ manifest: digest, files }, null, 2)}\n`)
  console.log(`frozen tasks.json @ ${digest.slice(0, 16)} + ${checkFiles.length} check files`)
  process.exit(0)
}

if (!existsSync(hashPath)) {
  console.error('tasks.sha256 missing - run `npm run regression -- --freeze` once to freeze the set')
  process.exit(1)
}
const recorded = readFileSync(hashPath, 'utf8').trim()
if (recorded !== digest) {
  console.error('REGRESSION SET TAMPERED OR EDITED')
  console.error(`  recorded ${recorded.slice(0, 16)}`)
  console.error(`  current  ${digest.slice(0, 16)}`)
  console.error('  A task set changed after seeing results cannot judge anything.')
  console.error('  If the edit is intentional, re-freeze and re-record the hash outside the repo.')
  process.exit(1)
}

if (!existsSync(lockPath)) {
  console.error('tasks.lock missing - run `npm run regression -- --freeze` once to lock the check files')
  process.exit(1)
}
const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
const drifted = []
for (const [file, expected] of Object.entries(lock.files)) {
  if (!existsSync(join(root, file))) { drifted.push(`${file} (missing)`); continue }
  if (sha256(readFileSync(join(root, file), 'utf8')) !== expected) drifted.push(file)
}
if (drifted.length > 0) {
  console.error('REGRESSION CHECK FILES EDITED')
  for (const file of drifted) console.error(`  ${file}`)
  console.error('  The task list is intact but its evidence changed, so the gate proves nothing.')
  console.error('  Re-freeze only if the edit is intentional, then re-record the lock outside the repo.')
  process.exit(1)
}

const results = []
for (const task of manifest.tasks) {
  const started = Date.now()
  let ok = true
  let detail = ''
  try {
    execFileSync(task.check, { cwd: root, shell: true, stdio: 'pipe' })
  } catch (error) {
    ok = false
    const out = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim().split('\n')
    detail = out.find((l) => /Error|assert|not ok/i.test(l)) ?? out[out.length - 1] ?? 'failed'
    detail = detail.replace(/^.*Error/, 'Error').slice(0, 88)
  }
  results.push({ ...task, ok, ms: Date.now() - started, detail })
}

const width = Math.max(...results.map((r) => r.id.length))
console.log(`regression task set v${manifest.version} (frozen ${manifest.frozenAt}, sha ${digest.slice(0, 8)})\n`)
for (const r of results) {
  const mark = r.ok ? 'PASS' : 'FAIL'
  console.log(`${r.id.padEnd(width)}  ${mark}  ${String(r.ms).padStart(5)}ms  ${r.capability}`)
  if (!r.ok) console.log(`${' '.repeat(width)}        -> ${r.detail}`)
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} tasks pass`)
if (failed.length > 0) {
  console.log(`failed: ${failed.map((r) => r.id).join(', ')}`)
  process.exit(1)
}
