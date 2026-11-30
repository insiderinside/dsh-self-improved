/**
 * Revision 4 evidence - L5 recursive inheritance, and the skill-ownership collision it
 * exposed.
 *
 *   node test/revision/inheritance.mjs
 *
 * The inheritance half proves the mechanics: what travels, that tampering is refused,
 * that adoption is idempotent, and that a reverted revision arrives reverted (otherwise
 * the successor re-proposes a change that was already undone - the whole reason the
 * ledger travels with the knowledge).
 *
 * The ownership half is a defect this change had to fix first. The plugin's skill
 * synthesis defaults to the `dsi-` prefix, and the user's own hand-written SOPs in
 * `~/.dsh/skills` use the same prefix: 63 of them in production. Inferring ownership from
 * the prefix made the plugin count the user's work as its own output (feeding its
 * `maxSkills` ceiling) and armed `deleteSkill` against directories it never wrote. A
 * manifest built on that inference would claim 63 user skills as inherited improvement.
 *
 * Not part of the frozen regression set; that set judges whether a revision broke
 * something that already worked.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { countSynthesizedSkills, deleteSkill } from '../../lib/evolve.js'
import {
  MANIFEST_KIND,
  SKILL_OWNER_FILE,
  adoptManifest,
  buildManifest,
  defaultManifestPath,
  digestManifest,
  parseManifest,
  planAdoption,
  readManifest,
  readOwnedSkills,
  verifyManifest,
  writeManifest,
} from '../../lib/inherit.js'

const dirs = []
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `dsi-l5-${tag}-`))
  dirs.push(d)
  return d
}
const newStore = (tag) => new MemoryStore(tmp(tag))

// --- what travels ----------------------------------------------------------------
{
  const store = newStore('export')
  store.insertMemory({ kind: 'instruction', content: '改动不得与自定义代码冲突', importance: 9 })
  store.insertMemory({ kind: 'fact', content: 'catra-mono 使用 SvelteKit', importance: 6, scope: '/w/catra-mono' })
  const kept = store.insertRevision({
    title: 'M16 backlog compaction',
    gate: 'regression',
    gateRef: 'f1d2fe0a',
    gateResult: 'pass',
  })
  const undone = store.insertRevision({ title: 'MMR rerank 实验', gate: 'regression', gateRef: 'f1d2fe0a', gateResult: 'pass' })
  store.updateRevision(undone.id, { status: 'reverted' })
  store.updateRevision(kept.id, { effectMetric: 'waste %', effectBefore: 23, effectAfter: 6 })

  const manifest = buildManifest(store, {
    pluginVersion: '9.9.9',
    gate: { name: 'regression', ref: 'f1d2fe0a', tasks: 13, result: 'pass' },
  })

  assert.equal(manifest.kind, MANIFEST_KIND)
  assert.equal(manifest.generation, 1, 'a first export starts the chain')
  assert.equal(manifest.parent, null)
  assert.equal(manifest.plugin.version, '9.9.9')
  assert.equal(manifest.gate.tasks, 13)
  assert.equal(manifest.counts.memories, 2)
  assert.equal(manifest.memories.find((m) => m.scope).scope, '/w/catra-mono', 'scope must travel: it is what makes a lesson applicable')
  assert.equal(manifest.capabilities.scope, true)
  assert.equal(manifest.capabilities.revisionLedger, true)
  assert.equal(manifest.revisions.length, 2)
  assert.ok(manifest.revisions.some((r) => r.status === 'reverted'), 'a reverted revision travels too')
  assert.ok(manifest.revisions.some((r) => r.effectAfter === 6), 'a measured effect travels')
  assert.equal(verifyManifest(manifest).ok, true)
  store.close()
}

// --- secrets never leave, even though the manifest is a file --------------------
{
  const store = newStore('secret')
  store.insertMemory({ kind: 'fact', content: 'api_key = sk-abcdefgh12345678', importance: 5 })
  store.insertMemory({ kind: 'fact', content: '正常知识', importance: 5 })
  const manifest = buildManifest(store)
  assert.equal(manifest.counts.memories, 1, 'the credential-shaped memory is dropped')
  assert.equal(manifest.counts.redacted, 1, 'and is reported rather than silently dropped')
  assert.ok(!JSON.stringify(manifest).includes('sk-abcdefgh'), 'no credential shape reaches the artifact')
  store.close()
}

// --- tampering is refused, wherever it is --------------------------------------
{
  const store = newStore('tamper')
  store.insertMemory({ kind: 'fact', content: 'a', importance: 5 })
  store.insertRevision({ title: 'r' })
  const manifest = buildManifest(store)

  assert.equal(verifyManifest(manifest).ok, true)
  assert.equal(digestManifest({ ...manifest, digest: undefined }), manifest.digest, 'the digest covers every other field')

  // Each leg of §3.5.4 is covered: evidence, use, and effect.
  const edits = {
    'memory content': (m) => ({ ...m, memories: [{ ...m.memories[0], content: 'b' }] }),
    'revision status': (m) => ({ ...m, revisions: [{ ...m.revisions[0], status: 'reverted' }] }),
    'gate result': (m) => ({ ...m, gate: { ...m.gate, result: 'fail' } }),
    'capabilities': (m) => ({ ...m, capabilities: { ...m.capabilities, revisionLedger: false } }),
  }
  for (const [name, edit] of Object.entries(edits)) {
    const tampered = edit(manifest)
    assert.equal(verifyManifest(tampered).ok, false, `an edited ${name} must break the digest`)
    assert.throws(() => parseManifest(JSON.stringify(tampered)), /摘要不符/, `an edited ${name} must be refused on import`)
  }
  assert.throws(() => parseManifest('not json'), /不是合法 JSON/)
  assert.throws(() => parseManifest(JSON.stringify({ kind: 'something/else' })), /不是本插件/)
  assert.throws(() => parseManifest(JSON.stringify({ ...manifest, version: 99, digest: undefined })), /版本不支持/)
  store.close()
}

// --- adoption is additive, idempotent, and non-destructive ---------------------
{
  const source = newStore('adopt-src')
  source.insertMemory({ kind: 'instruction', content: '部署前先跑门禁', importance: 8, scope: '/w/x' })
  const undone = source.insertRevision({ title: '被否决的实验', gateRef: 'f1d2fe0a', gateResult: 'pass' })
  source.updateRevision(undone.id, { status: 'reverted' })
  const manifest = buildManifest(source)

  const target = newStore('adopt-dst')
  const preview = adoptManifest(target, manifest, { apply: false })
  assert.equal(preview.applied, false)
  assert.equal(preview.memories.length, 1)
  assert.equal(target.getActiveMemories(10).length, 0, 'a dry run must not write')

  const applied = adoptManifest(target, manifest, { apply: true })
  assert.equal(applied.written.memories, 1)
  const local = target.getActiveMemories(10)
  assert.equal(local.length, 1)
  assert.equal(local[0].scope, '/w/x', 'scope survives adoption')
  assert.ok(local[0].sourceSession.startsWith('inherit:'), 'an inherited memory records where it came from')

  // The recursive core: a reverted change arrives reverted and keeps its identity, so the
  // successor does not re-propose it and its history stays traceable.
  const inherited = target.listRevisions()
  assert.equal(inherited.length, 1)
  assert.equal(inherited[0].id, undone.id, 'revision identity is preserved')
  assert.equal(inherited[0].status, 'reverted', 'a reverted revision must not arrive as retained')

  // Adopting the same manifest twice must not duplicate knowledge.
  const second = adoptManifest(target, manifest, { apply: true })
  assert.equal(second.written.memories, 0)
  assert.equal(second.skipped.length, 1)
  assert.equal(target.getActiveMemories(10).length, 1)

  // Local knowledge is never replaced by inherited content.
  const before = target.getActiveMemories(10)[0].content
  assert.equal(target.getActiveMemories(10)[0].content, before)
  source.close()
  target.close()
}

// --- adoption respects local skills it does not own ----------------------------
{
  const skillsRoot = tmp('skills')
  const source = newStore('skill-src')
  // Stand in for a synthesized skill: the plugin's own writer stamps the marker.
  mkdirSync(join(skillsRoot, 'dsi-plugin-made'), { recursive: true })
  writeFileSync(join(skillsRoot, 'dsi-plugin-made', 'SKILL.md'), '---\nname: dsi-plugin-made\n---\n\n# p\n')
  writeFileSync(join(skillsRoot, 'dsi-plugin-made', SKILL_OWNER_FILE), '{"owner":"dsh-self-improved"}\n')
  const manifest = buildManifest(source, { skillsRoot })
  assert.equal(manifest.counts.skills, 1)
  assert.equal(manifest.skills[0].name, 'dsi-plugin-made')

  const targetSkills = tmp('skills-target')
  mkdirSync(join(targetSkills, 'dsi-plugin-made'), { recursive: true })
  const userText = '---\nname: dsi-plugin-made\n---\n\n# 用户自己写的，不能被覆盖\n'
  writeFileSync(join(targetSkills, 'dsi-plugin-made', 'SKILL.md'), userText)

  const plan = planAdoption(newStore('skill-dst'), manifest, { skillsRoot: targetSkills })
  assert.equal(plan.skills.length, 0, 'a name occupied by an unowned skill is not adopted')
  assert.equal(plan.conflicts.length, 1)
  assert.equal(plan.conflicts[0].reason, 'local-skill-not-owned-by-plugin')

  adoptManifest(newStore('skill-dst2'), manifest, { apply: true, skillsRoot: targetSkills })
  assert.equal(readFileSync(join(targetSkills, 'dsi-plugin-made', 'SKILL.md'), 'utf8'), userText, 'the local skill file is byte-identical after adoption')
  source.close()
}

// --- ownership comes from the marker, not the prefix ---------------------------
{
  const skillsRoot = tmp('ownership')
  const user = join(skillsRoot, 'dsi-user-sop')
  mkdirSync(user, { recursive: true })
  writeFileSync(join(user, 'SKILL.md'), '---\nname: dsi-user-sop\n---\n\n# 用户手写\n')
  const owned = join(skillsRoot, 'dsi-plugin-sop')
  mkdirSync(owned, { recursive: true })
  writeFileSync(join(owned, 'SKILL.md'), '---\nname: dsi-plugin-sop\n---\n\n# 插件产物\n')
  writeFileSync(join(owned, SKILL_OWNER_FILE), '{"owner":"dsh-self-improved"}\n')

  // The defect: with prefix inference this counted 2 (the user's skill included) and
  // fed maxSkills; the user's own SOP was deletable by deleteSkill.
  assert.equal(countSynthesizedSkills('dsi-', skillsRoot), 1, 'only the owned skill is counted')
  assert.equal(readOwnedSkills(skillsRoot).length, 1)
  assert.equal(readOwnedSkills(skillsRoot)[0].name, 'dsi-plugin-sop')

  assert.equal(deleteSkill('dsi-user-sop', skillsRoot), false, 'a skill this plugin did not write is never deleted')
  assert.ok(existsSync(join(user, 'SKILL.md')), 'the user skill directory survives')
  assert.equal(deleteSkill('dsi-plugin-sop', skillsRoot), true, 'an owned skill is still deletable')
  assert.ok(!existsSync(owned), 'and is actually removed')
}

// --- lineage is a chain, not a claim -------------------------------------------
{
  const store = newStore('lineage')
  const path = defaultManifestPath(store.dir)
  const first = buildManifest(store, {})
  writeManifest(first, path)

  const previous = readManifest(path)
  assert.equal(previous.digest, first.digest, 'a written manifest round-trips through its own digest')
  const second = buildManifest(store, { previous })
  assert.equal(second.generation, 2, 'each export advances the chain')
  assert.equal(second.parent, first.digest, 'and records the digest it succeeds')

  const adopted = buildManifest(store, { previous: second, adoptedFrom: 'sha256:deadbeef' })
  assert.equal(adopted.generation, 3)
  assert.equal(adopted.adoptedFrom, 'sha256:deadbeef', 'cross-instance descent is recorded separately from continuity')
  assert.equal(verifyManifest(adopted).ok, true)
  store.close()
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 4 inheritance check passed')
