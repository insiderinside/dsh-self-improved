/**
 * Harness² library — the full adopted tree per domain (v0.1.4).
 *
 *   node test/revision/library.mjs
 *
 * The ledger records a *claim*; this store records the *configuration that produced it*.
 * A lesson read without the tree it was learned on is not reproducible: the harness drifts,
 * the lesson gets applied to something else, and the result disagrees with the record.
 *
 * Two invariants are tested hardest because they are the ones a hand-edited store breaks:
 *   - no path may escape its entry (a traversal bug must be refused, not discovered later
 *     by finding files elsewhere on disk);
 *   - a tree without a complete experience is a snapshot, not knowledge, and is not stored.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ExperienceLibrary,
  defaultLibraryRoot,
  domainDir,
  hasExperience,
  inventory,
  isDir,
  listDomains,
  normalizeRel,
  taskSlug,
} from '../../lib/library.js'

const dirs = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dsi-lib-'))
  dirs.push(d)
  return d
}

const EXP = {
  cue: 'ketika sebuah plugin menyentuh node_modules paket pihak ketiga',
  lesson: 'taruh patch di plugin sendiri, bukan di paket yang akan ditimpa update',
  evidence: 'ds-bot 0.2.7 menimpa tools.js',
  confidence: 'high: dua kali kejadian',
}
const TREE = {
  'dsh-dsbot-grokbot-ui/lib/client.js': 'export const x = 1\n',
  'dsh-dsbot-grokbot-ui/cordis.patch.yml': '- insert:\n    - id: x\n',
}

// --- path guards ------------------------------------------------------------------
{
  assert.equal(normalizeRel('a/b/c.txt'), 'a/b/c.txt')
  assert.equal(normalizeRel('./a/b.txt'), 'a/b.txt', 'a leading ./ is normalised away')
  assert.equal(normalizeRel('a/./b.txt'), 'a/b.txt')
  for (const bad of ['', '   ', '/etc/passwd', '../../escape.txt', 'a/../../b.txt', 'INDEX.md', 'EXPERIENCE.md', 'C:\\windows\\x'])
    assert.equal(normalizeRel(bad), undefined, `must refuse ${JSON.stringify(bad)}`)
  assert.equal(domainDir('dsh plugin'), 'dsh plugin', 'spaces inside a domain are preserved')
  assert.equal(domainDir('a/b'), 'a__b', 'a separator must never become a path')
  assert.equal(domainDir('a / b'), 'a__b')
  assert.equal(domainDir(''), 'unknown')
  assert.equal(taskSlug('fix/thing'), 'fix__thing')
}

// --- a complete experience is the gate --------------------------------------------
{
  assert.equal(hasExperience(EXP), true)
  assert.equal(hasExperience({ ...EXP, cue: '  ' }), false, 'a blank cue does not fire anywhere')
  assert.equal(hasExperience({ cue: 'c', lesson: 'l' }), false, 'evidence is required')
  assert.equal(hasExperience(null), false)
}

// --- store, index, read back ------------------------------------------------------
{
  const root = defaultLibraryRoot(tmp())
  const lib = new ExperienceLibrary(root, 'dsh-plugin')
  assert.equal(lib.exists(), false)

  assert.equal(lib.add('no-lesson', TREE, { experience: { cue: 'c' } }), undefined, 'a tree with no complete lesson is not stored')
  assert.equal(lib.exists(), false, 'and nothing was written')

  const entry = lib.add('fix-patch-placement', TREE, { why: 'satu-satunya tempat yang tidak ditimpa update', experience: EXP })
  assert.ok(entry && existsSync(join(entry, 'harness', 'dsh-dsbot-grokbot-ui', 'lib', 'client.js')), 'the full tree lands on disk')
  assert.equal(
    readFileSync(join(entry, 'harness', 'dsh-dsbot-grokbot-ui', 'lib', 'client.js'), 'utf8'),
    TREE['dsh-dsbot-grokbot-ui/lib/client.js'],
    'file contents survive byte for byte',
  )
  const expMd = readFileSync(join(entry, 'EXPERIENCE.md'), 'utf8')
  assert.match(expMd, /Transferable lesson/)
  assert.match(expMd, /satu-satunya tempat yang tidak ditimpa/)

  // The index is regenerated from disk, so it cannot claim an entry that is not there.
  const index = readFileSync(lib.index, 'utf8')
  assert.match(index, /fix-patch-placement/)
  assert.match(index, /cue:/, 'the cue is what makes the index browsable')

  const tree = lib.treeOf('fix-patch-placement')
  assert.deepEqual(Object.keys(tree).sort(), Object.keys(TREE).sort(), 'the tree reads back whole')
  assert.deepEqual(lib.experienceOf('fix-patch-placement').cue, EXP.cue)

  // Re-adding the same task replaces it rather than listing one lesson twice.
  lib.add('fix-patch-placement', { 'only.txt': 'one\n' }, { experience: EXP })
  assert.deepEqual(Object.keys(lib.treeOf('fix-patch-placement')), ['only.txt'], 'stale files are removed on replace')
  assert.equal(lib.entries().length, 1)
}

// --- a traversal attempt is refused before anything is written --------------------
{
  const root = defaultLibraryRoot(tmp())
  const lib = new ExperienceLibrary(root, 'safe')
  assert.throws(
    () => lib.add('evil', { '../../escaped.txt': 'pwned' }, { experience: EXP }),
    /路径不允许写入条目/,
    'an escaping path must be refused',
  )
  assert.equal(existsSync(join(root, '..', 'escaped.txt')), false, 'and nothing was written outside')
  assert.throws(() => lib.add('evil', { '/tmp/abs.txt': 'x' }, { experience: EXP }), /路径不允许写入条目/)
  assert.throws(() => lib.add('evil', { 'INDEX.md': 'x' }, { experience: EXP }), /路径不允许写入条目/, 'an entry must not overwrite the index')
  assert.equal(lib.entries().length, 0, 'a refused entry leaves no trace')
}

// --- domains are isolated ---------------------------------------------------------
{
  const root = defaultLibraryRoot(tmp())
  const a = new ExperienceLibrary(root, 'dsh-plugin')
  const b = new ExperienceLibrary(root, 'db-migration')
  a.add('t1', TREE, { experience: EXP })
  b.add('t2', { 'm.sql': 'select 1;\n' }, { experience: { ...EXP, cue: 'ketika migrasi harus reversible' } })

  assert.deepEqual(a.entries(), ['t1'], 'one domain never sees another domain entries')
  assert.deepEqual(b.entries(), ['t2'])
  assert.deepEqual(listDomains(root), ['db-migration', 'dsh-plugin'])
  assert.equal(listDomains(join(root, 'does-not-exist')).length, 0, 'a missing root is empty, not an error')
  assert.equal(readFileSync(a.index, 'utf8').includes('t2'), false, 'the other domain must not leak into this index')
}

// --- forget -----------------------------------------------------------------------
{
  const root = defaultLibraryRoot(tmp())
  const lib = new ExperienceLibrary(root, 'd')
  lib.add('keep', TREE, { experience: EXP })
  lib.add('drop', TREE, { experience: EXP })
  assert.equal(lib.forget(['drop']).valueOf(), true)
  assert.deepEqual(lib.entries(), ['keep'])
  assert.equal(lib.forget(['never-existed']), false, 'forgetting an unknown task is a no-op, not an error')
  assert.equal(readFileSync(lib.index, 'utf8').includes('drop'), false, 'the index is rebuilt after a removal')
  assert.equal(isDir(lib.dir), true)
  assert.equal(isDir(join(lib.dir, 'INDEX.md')), false, 'a file is not a dir')
}

// --- the agent-facing tool --------------------------------------------------------
{
  const store = mkdtempSync(join(tmpdir(), 'dsi-lib-tool-'))
  dirs.push(store)
  rmSync(store, { recursive: true, force: true })
  mkdirSync(store, { recursive: true })
  const { MemoryStore } = await import('../../lib/storage.js')
  const { registerMemoryTools } = await import('../../lib/tools.js')

  const memory = new MemoryStore(store)
  const registered = new Map()
  const ctx = { tools: { register: (def) => { registered.set(def.name, def); return () => {} } } }
  const libRoot = defaultLibraryRoot(store)
  registerMemoryTools(ctx, memory, 5, undefined, { skillsRoot: '/tmp/skills' }, {}, () => undefined, '/tmp/skills', libRoot)

  const tool = registered.get('memory_library')
  assert.ok(tool, 'the library tool must be registered')

  // index on an empty library explains the emptiness instead of returning a missing file.
  const emptyIndex = await tool.execute({ op: 'index', domain: 'dsh-plugin' })
  assert.match(emptyIndex.text, /kosong/)
  assert.deepEqual(emptyIndex.entries, [])

  await assert.rejects(() => tool.execute({ op: 'index' }), /需要 domain/)
  await assert.rejects(
    () => tool.execute({ op: 'add', domain: 'dsh-plugin', task: 't', tree: TREE, cue: 'c' }),
    /需要完整经验/,
    'the tool must refuse a snapshot with no transferable lesson',
  )

  const added = await tool.execute({ op: 'add', domain: 'dsh-plugin', task: 't', tree: TREE, ...EXP })
  assert.ok(added.entry.includes('dsh-plugin'))
  assert.deepEqual(added.entries, ['t'])

  const shown = await tool.execute({ op: 'show', domain: 'dsh-plugin', task: 't' })
  assert.deepEqual(Object.keys(shown.tree).sort(), Object.keys(TREE).sort(), 'show returns the whole tree')
  assert.match(shown.text, /cue: /)

  const listed = await tool.execute({ op: 'list' })
  assert.ok(listed.domains.includes('dsh-plugin'))

  await assert.rejects(() => tool.execute({ op: 'show', domain: 'dsh-plugin', task: 'nope' }), /找不到条目/)
  assert.equal((await tool.execute({ op: 'forget', domain: 'dsh-plugin', task: 't' })).removed, true)
  assert.deepEqual((await tool.execute({ op: 'index', domain: 'dsh-plugin' })).entries, [])
  await assert.rejects(() => tool.execute({ op: 'nonsense', domain: 'd' }), /未知 op/)

  memory.close()
}

// --- inventory is a census of what is really there --------------------------------
{
  const inv = inventory({ 'a/SKILL.md': 'x', 'a/scripts/run.mjs': 'yy', 'b/client.js': 'zzz' })
  assert.match(inv, /1 skills/)
  assert.match(inv, /1 scripts/)
  assert.match(inv, /1 plugins/)
  assert.match(inventory({ 'x.txt': 'abc' }), /1 files/)
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: harness2 library check passed')
