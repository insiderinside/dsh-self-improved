/**
 * Harness² adoption — the claim vocabulary and the component surface (v0.1.3).
 *
 *   node test/revision/harness2-claims.mjs
 *
 * Why this file exists: the L4 ledger can already record "a change was retained" and
 * "an effect was measured". What it could not record is the thing Harness² insists on —
 * *which editable component* the change concerned and *what the evidence actually
 * supports*. Without that, a lesson learned on one component is silently re-applied to
 * another, and a single-rollout guess is filed as a conclusion.
 *
 * The three rules being tested are the ones that stop a poisoned library:
 *   1. A lesson must name a component from the closed set.
 *   2. A lesson needs both a cue and an operation (one without the other never fires).
 *   3. `confounded` may not carry a lesson, because it isolates no change.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import {
  COMPONENTS,
  SURFACE_COMPONENTS,
  VERDICTS,
  componentToKind,
  diffSummary,
  formatExperience,
  gradeEdit,
  normalizeComponent,
  parseExperience,
  validateClaims,
} from '../../lib/harness2.js'

const dirs = []
const newStore = () => {
  const d = mkdtempSync(join(tmpdir(), 'dsi-h2-'))
  dirs.push(d)
  return new MemoryStore(d)
}

// --- the surface is closed and every component maps to a DSH file kind -------------
{
  assert.equal(COMPONENTS.length, 8, 'Harness² names exactly eight components')
  assert.deepEqual(Object.keys(SURFACE_COMPONENTS), ['context', 'interface', 'orchestration', 'middleware'])
  for (const component of COMPONENTS) {
    const kind = componentToKind(component)
    assert.ok(kind && Object.keys(kind).length === 1, `${component} must map to exactly one DSH file kind`)
  }
  // An unknown component is refused, not silently accepted under a default.
  assert.equal(componentToKind('nonsense'), undefined)
  assert.equal(normalizeComponent('System Prompt'), 'system-prompt', 'the prompt spelling must resolve')
  assert.equal(normalizeComponent('system_prompt'), 'system-prompt', 'underscores must resolve')
}

// --- claim validation -------------------------------------------------------------
{
  const good = validateClaims({ component: 'skills', cue: 'when a skill says "always"', lesson: 'narrow the trigger to a situation shape', verdict: 'helped', confidence: 'medium', source: 'lesson' })
  assert.equal(good.ok, true, `a well-formed lesson must pass: ${good.errors.join(' / ')}`)
  assert.equal(good.component, 'skills')

  assert.equal(validateClaims({ component: 'nope', cue: 'c', lesson: 'l' }).ok, false, 'unknown component is refused')
  assert.equal(validateClaims({ component: 'skills', lesson: 'l' }).ok, false, 'a lesson without a cue never fires and is refused')
  assert.equal(validateClaims({ component: 'skills', cue: 'c' }).ok, false, 'a cue without an operation is refused')
  assert.equal(validateClaims({ component: 'skills', cue: 'c', lesson: 'l', verdict: 'maybe' }).ok, false, 'invented verdicts are refused')
  assert.equal(
    validateClaims({ component: 'skills', cue: 'c', lesson: 'l', verdict: 'confounded', source: 'lesson' }).ok,
    false,
    'a confounded row isolates nothing, so it cannot carry a lesson',
  )
  // Empty input is not an error: old rows predate the vocabulary and stay readable.
  assert.equal(validateClaims({}).ok, true, 'an undeclared claim is absent, not invalid')
}

// --- verdict grading prefers `confounded` over a guess ----------------------------
{
  assert.deepEqual([...VERDICTS], ['helped', 'hurt', 'no observed effect', 'confounded'])
  assert.equal(gradeEdit({ componentsChanged: 2, observations: 5, improved: true }), 'confounded', 'several components changed at once')
  assert.equal(gradeEdit({ componentsChanged: 1, observations: 1, improved: true }), 'confounded', 'a single rollout cannot isolate the edit')
  assert.equal(gradeEdit({ componentsChanged: 1, observations: 2, improved: true }), 'helped')
  assert.equal(gradeEdit({ componentsChanged: 1, observations: 2, regressed: true }), 'hurt')
  assert.equal(gradeEdit({ componentsChanged: 1, observations: 2 }), 'no observed effect')
}

// --- diff summary: "no change" is keeping the base, not a failure -----------------
{
  assert.equal(diffSummary({ a: 1 }, { a: 1 }).unchanged, true)
  const d = diffSummary({ a: 1, b: 2 }, { a: 1, b: 3, c: 4 })
  assert.deepEqual(d.modified, ['b'])
  assert.deepEqual(d.added, ['c'])
  assert.deepEqual(d.removed, [])
  assert.equal(d.unchanged, false)
}

// --- the <experience> round trip --------------------------------------------------
{
  const text = formatExperience({ cue: 'when a tool silently truncates output', lesson: 'report the truncation instead of parsing the tail', evidence: 'edit row 2', confidence: 'high' })
  const parsed = parseExperience(text)
  assert.equal(parsed.cue, 'when a tool silently truncates output')
  assert.equal(parsed.lesson, 'report the truncation instead of parsing the tail')
  assert.equal(parsed.confidence, 'high', 'a confidence with a reason must survive the round trip')
  assert.deepEqual(parseExperience('no block here'), {})
}

// --- the ledger stores the claim, and a migrated database gains the columns --------
{
  const store = newStore()
  const rec = store.insertRevision({
    title: 'narrow the skill trigger',
    component: 'skills',
    verdict: 'helped',
    cue: 'when a skill fires on every task',
    lesson: 'restate the trigger as a situation shape',
    confidence: 'medium: two sessions, one rollout each',
  })
  const read = store.getRevision(rec.id)
  assert.equal(read.component, 'skills')
  assert.equal(read.verdict, 'helped')
  assert.equal(read.cue, 'when a skill fires on every task')
  assert.equal(read.lesson, 'restate the trigger as a situation shape')
  assert.ok(read.confidence.startsWith('medium'), 'the reason is stored, not just the level')

  // A verdict may be sharpened later, which is the whole point of recording it.
  const graded = store.updateRevision(rec.id, { verdict: 'confounded', validationScope: 'only one rollout' })
  assert.equal(graded.verdict, 'confounded')
  assert.equal(store.listRevisions()[0].component, 'skills', 'grading does not lose the component')
  store.close()
}

// --- the migration: a database that predates these columns ------------------------
{
  const d = mkdtempSync(join(tmpdir(), 'dsi-h2-migrate-'))
  dirs.push(d)
  const store = new MemoryStore(d)
  // Simulate the live database: the ledger exists, the five new columns do not.
  for (const col of ['component', 'verdict', 'cue', 'lesson', 'confidence'])
    store.db.exec(`ALTER TABLE revisions DROP COLUMN ${col}`)
  const legacy = store.db
    .prepare("INSERT INTO revisions (id, title, summary, motivation, evidence_ids, gate, gate_ref, gate_result, validation_scope, uncertainty, cost, effect_metric, status, created_at, updated_at) VALUES ('legacy','old','','','[]','','','','','','','','retained',?,?)")
    .run(Date.now(), Date.now())
  assert.equal(legacy.changes, 1, 'the fixture must start as an old-schema row')
  store.close()

  const reopened = new MemoryStore(d)
  const cols = new Set(reopened.db.prepare('PRAGMA table_info(revisions)').all().map((r) => String(r.name)))
  for (const col of ['component', 'verdict', 'cue', 'lesson', 'confidence'])
    assert.ok(cols.has(col), `opening an older database must add ${col}`)
  const migrated = reopened.getRevision('legacy')
  assert.equal(migrated.component, '', 'an old row reads as undeclared, not as undefined')
  assert.equal(migrated.verdict, '')
  // And the old row is still fully usable afterwards.
  assert.equal(reopened.updateRevision('legacy', { verdict: 'no observed effect' }).verdict, 'no observed effect')
  reopened.close()
}

// --- the agent-facing tools -------------------------------------------------------
{
  const store = newStore()
  const registered = new Map()
  const ctx = { tools: { register: (def) => { registered.set(def.name, def); return () => {} } } }
  const { registerMemoryTools } = await import('../../lib/tools.js')
  registerMemoryTools(ctx, store, 5, undefined, { skillsRoot: '/tmp/skills' }, {}, () => undefined, '/tmp/skills')

  const harness = registered.get('memory_harness')
  assert.ok(harness, 'the surface tool must be registered')

  const surface = await harness.execute({})
  assert.deepEqual(surface.components, [...COMPONENTS])
  assert.deepEqual(surface.verdicts, [...VERDICTS])
  assert.equal(surface.surface.skillsDir, '/tmp/skills', 'the real skills dir is reported, not invented')

  assert.equal((await harness.execute({ op: 'grade', componentsChanged: 3, observations: 4, improved: true })).grade, 'confounded')
  assert.equal((await harness.execute({ op: 'grade', componentsChanged: 1, observations: 2, improved: true })).grade, 'helped')

  const revision = registered.get('memory_revision')
  await assert.rejects(
    () => revision.execute({ op: 'record', title: 'x', component: 'skills', lesson: 'no cue here' }),
    /claim 不成立/,
    'the tool must refuse a lesson that cannot fire',
  )
  assert.equal(store.listRevisions().length, 0, 'a refused claim writes nothing')

  const created = await revision.execute({
    op: 'record',
    title: 'narrow the trigger',
    component: 'skills',
    verdict: 'helped',
    cue: 'when a skill fires on everything',
    lesson: 'restate the trigger as a situation shape',
  })
  assert.equal(created.revision.component, 'skills')

  const listed = await harness.execute({ op: 'lessons' })
  assert.equal(listed.revisions.length, 1, 'lessons lists only rows that declared a claim')
  const byComponent = await harness.execute({ op: 'lessons', component: 'memory' })
  assert.equal(byComponent.revisions.length, 0, 'filtering by component must not over-match')

  const acked = await harness.execute({ op: 'ack', id: created.revision.id.slice(0, 8), appliedTo: 'session-42' })
  assert.match(acked.revision.validationScope, /applied: session-42/, 'ack records where the lesson was used')
  assert.equal(acked.revision.verdict, 'helped', 'ack does not claim the lesson worked')

  await assert.rejects(() => harness.execute({ op: 'nonsense' }), /未知 op/)
  await assert.rejects(() => harness.execute({ op: 'ack' }), /需要 id/)
  await assert.rejects(() => revision.execute({ op: 'record', title: 'x', component: 'skills', cue: 'c', lesson: 'l', verdict: 'maybe' }), /claim 不成立/)
  store.close()
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: harness2 claim + surface check passed')
