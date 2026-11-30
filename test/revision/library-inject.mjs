/**
 * Experience-library surface in the context (v0.1.5).
 *
 *   node test/revision/library-inject.mjs
 *
 * Harness² hands the improver its domain library *by construction* — it is a directory in
 * the prompt's reach, not something the agent has to remember to ask for. Until now the
 * DSH library was write-only in practice: a lesson was stored, then nobody read it, so the
 * store cost tokens and returned none.
 *
 * What this file pins down:
 *   - the block lists CUES (recognisable) not file contents (expensive);
 *   - an empty or disabled library costs zero context characters;
 *   - it never crowds out recalled memory (it truncates into the remaining budget);
 *   - it is injected once per query, and not at all on later steps.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExperienceLibrary, defaultLibraryRoot } from '../../lib/library.js'
import { installRecallInjection, renderLibraryBlock } from '../../lib/inject.js'

const dirs = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dsi-libinj-'))
  dirs.push(d)
  return d
}
const EXP = (cue) => ({ cue, lesson: 'terapkan lagi', evidence: 'satu kejadian', confidence: 'medium' })

const seed = (root) => {
  const a = new ExperienceLibrary(root, 'dsh-plugin')
  a.add('patch-placement', { 'p/lib/client.js': 'x'.repeat(500) }, { experience: EXP('saat patch menyentuh paket npm yang di-update') })
  a.add('broken-load', { 'q/y.js': 'y' }, { experience: EXP('saat plugin gagal load setelah update DSH') })
  const b = new ExperienceLibrary(root, 'db-migration')
  b.add('reversible', { 'm.sql': 'select 1' }, { experience: EXP('ketika migrasi harus bisa dibatalkan') })
  return root
}
const CFG = { enabled: true, maxDomains: 5, maxEntries: 3, maxChars: 600 }

// --- the block is cues, not trees --------------------------------------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  const out = renderLibraryBlock({ libraryRoot: root, library: CFG })
  assert.match(out, /patch-placement/, 'entries must be listed')
  assert.match(out, /saat patch menyentuh paket npm yang di-update/, 'the cue is what makes an entry recognisable')
  assert.match(out, /db-migration/, 'every domain with entries is surfaced')
  assert.equal(out.includes('x'.repeat(500)), false, 'file contents must NOT be injected — the tree stays one op=show away')
  assert.match(out, /memory_library op=index/, 'the block must say how to get the full tree')
}

// --- silence when there is nothing to say -----------------------------------------
{
  const root = defaultLibraryRoot(tmp())
  assert.equal(renderLibraryBlock({ libraryRoot: root, library: CFG }), '', 'an empty library costs zero chars')
  assert.equal(renderLibraryBlock({ libraryRoot: root, library: { ...CFG, enabled: false } }), '', 'disabled costs zero chars')
  assert.equal(renderLibraryBlock({ libraryRoot: '/tmp/definitely-not-a-library-xyz', library: CFG }), '', 'a missing root is silent, not an error')
  assert.equal(renderLibraryBlock({ library: CFG }), '', 'no root configured is silent')
  // A domain directory that exists but holds no entries must not create an empty heading.
  const seeded = seed(root)
  const lib = new ExperienceLibrary(seeded, 'empty-domain')
  lib.rebuildIndex()
  assert.equal(renderLibraryBlock({ libraryRoot: seeded, library: { ...CFG, maxDomains: 20 } }).includes('empty-domain'), false)
}

// --- budgets are honoured ----------------------------------------------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  const tight = renderLibraryBlock({ libraryRoot: root, library: { ...CFG, maxChars: 220 } })
  assert.ok(tight.length <= 220 + 20, `maxChars must bound the block (got ${tight.length})`)
  const one = renderLibraryBlock({ libraryRoot: root, library: { ...CFG, maxEntries: 1 } })
  assert.equal((one.match(/^- `/gm) ?? []).length, 2, 'maxEntries applies per domain')
}

// --- the pre-step path ------------------------------------------------------------
const install = (recallHits, libraryRoot, cfg = CFG) => {
  let handler
  installRecallInjection(
    { on: (event, fn) => { if (event === 'agent/pre-step') handler = fn } },
    { search: async () => recallHits },
    { enabled: () => true, maxHits: 5, maxChars: 800, debug: false, libraryRoot, library: cfg },
  )
  return handler
}
const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const nextOf = (text) => async () => ({ kind: 'enter', messages: [userMsg(text)] })
const LAST = (decision) => decision.messages[decision.messages.length - 1]

// --- with no recalled memory, the library block still arrives ----------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  const handler = install([], root)
  const decision = await handler({ step: 1, signal: { aborted: false }, agent: { session: { header: { cwd: '/tmp' } } } }, nextOf('kenapa patch hilang setelah update?'))
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2, 'the library block must arrive even with zero recall hits')
  const injected = LAST(decision)
  assert.match(injected.content[0].text, /patch-placement/)
  assert.equal(injected.source.kind, 'plugin:dsh-self-improved', 'it must be marked as plugin injection')
  assert.equal(injected.source.form, 'snapshot', 'and as a snapshot, so it is not treated as user text')
  assert.equal(injected.source.sections[0].name, 'memory-recall', 'the section name stays stable for the host')
}

// --- later steps and repeated queries are not re-injected --------------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  const handler = install([], root)
  const payload = { step: 1, signal: { aborted: false }, agent: { session: { header: { cwd: '/tmp' } } } }
  assert.equal((await handler({ ...payload, step: 2 }, nextOf('x'))).messages.length, 1, 'only the first step injects')
  await handler(payload, nextOf('same query'))
  assert.equal((await handler(payload, nextOf('same query'))).messages.length, 1, 'a repeated query is cached, not re-injected')
  assert.equal((await handler(payload, nextOf('different query'))).messages.length, 2, 'a new query injects again')
}

// --- recalled memory is not crowded out --------------------------------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  // With recall empty the block still respects the configured budget.
  const handler = install([], root)
  const decision = await handler({ step: 1, signal: { aborted: false }, agent: { session: { header: { cwd: '/tmp' } } } }, nextOf('q1'))
  const text = LAST(decision).content[0].text
  assert.ok(text.length <= 800 + 800, 'the combined block stays within the recall budget')

  // Recall fills the budget; the library must still not evict recalled memory.
  const hits = Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, kind: 'fact', content: `memori ${i} `.repeat(40), importance: 8, scope: '', score: 1 }))
  const withRecall = install(hits, root)
  const d2 = await withRecall({ step: 1, signal: { aborted: false }, agent: { session: { header: { cwd: '/tmp' } } } }, nextOf('q2'))
  const combined = LAST(d2).content[0].text
  assert.ok(combined.includes('memori 0'), 'recalled memory must survive the library block')
  assert.ok(combined.length > 0)

  // Disabled library: recall alone, unchanged.
  const off = install(hits, root, { ...CFG, enabled: false })
  const d3 = await off({ step: 1, signal: { aborted: false }, agent: { session: { header: { cwd: '/tmp' } } } }, nextOf('q3'))
  assert.equal(LAST(d3).content[0].text.includes('经验库'), false, 'disabled means the block is absent entirely')
}

// --- an aborted or rejected step injects nothing -----------------------------------
{
  const root = seed(defaultLibraryRoot(tmp()))
  const handler = install([], root)
  const aborted = await handler({ step: 1, signal: { aborted: true }, agent: {} }, nextOf('q'))
  assert.equal(aborted.messages.length, 1, 'an aborted step gets nothing')
  let handler2 = install([], root)
  const rejected = await handler2({ step: 1, signal: { aborted: false }, agent: {} }, async () => ({ kind: 'reject', messages: [] }))
  assert.equal(rejected.kind, 'reject', 'a rejected step is passed through untouched')
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: harness2 library-injection check passed')
