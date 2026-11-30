/**
 * Revision 5 evidence - a real generational relay.
 *
 *   node test/revision/relay.mjs
 *
 * Revision 4 proved the inheritance mechanics (what travels, tampering refused, adoption
 * idempotent, reverted entries arriving reverted). It could not show that inheritance
 * makes a successor better, because that needs a successor. This file runs the relay:
 * a fresh, empty instance inherits the accumulated state, is measured before and after,
 * and then continues improving from what it inherited.
 *
 * The measurement is recall on a real query, because that is the capability the knowledge
 * is for. "Starts better" is only meaningful if the successor can answer something it
 * could not answer before; a count of imported rows is not that.
 *
 * Not part of the frozen regression set; that set judges whether a revision broke
 * something that already worked.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { RecallService } from '../../lib/recall.js'
import { adoptManifest, buildManifest, readManifest, verifyManifest, writeManifest, defaultManifestPath } from '../../lib/inherit.js'

const dirs = []
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `dsi-relay-${tag}-`))
  dirs.push(d)
  return d
}
const newStore = (tag) => new MemoryStore(tmp(tag))
const recallOf = (store, scope) =>
  new RecallService(store, { strategy: 'keyword', maxResults: 5, timeoutMs: 5000, scoreThreshold: 0 })
const hits = (store, query, scope) => recallOf(store).search(query, { maxResults: 5, scope })

// --- generation 1: a running instance that has learned things --------------------
const FIRST = '部署门禁怎么跑'
const SCOPED = 'catra 的发票页面'
const gateRef = 'f1d2fe0a31b13b2ac8a386076ee9be490f1595959800281d3ba24bc917a78605'

const gen1 = newStore('gen1')
gen1.insertMemory({
  kind: 'instruction',
  content: `${FIRST}：push 前必须本地跑等价 CI 门禁并修到全绿`,
  importance: 9,
  scope: '/w/any',
})
gen1.insertMemory({
  kind: 'fact',
  content: `${SCOPED}：发票详情页的操作按钮要合并成一个 Action 下拉`,
  importance: 8,
  scope: '/w/catra-mono',
})
const kept = gen1.insertRevision({
  title: 'M16 backlog compaction',
  motivation: '23% of injected slots were redundant',
  gate: 'regression',
  gateRef,
  gateResult: 'pass',
  effectMetric: 'read-side waste %',
  effectBefore: 23,
  effectAfter: 6,
})
const undone = gen1.insertRevision({
  title: 'MMR rerank experiment',
  motivation: 'try to spread recall across sources',
  gate: 'regression',
  gateRef,
  gateResult: 'pass',
  validationScope: 'unit only',
  uncertainty: 'never measured on a real query mix',
})
gen1.updateRevision(undone.id, { status: 'reverted' })

const manifest1 = buildManifest(gen1, {
  pluginVersion: '0.1.2-dsh.1',
  gate: { name: 'regression', ref: gateRef, tasks: 13, result: 'pass' },
})
assert.equal(manifest1.generation, 1)
assert.ok(manifest1.counts.memories >= 2)

// --- the successor starts from nothing -------------------------------------------
const gen2 = newStore('gen2')
const before = await hits(gen2, FIRST, '/w/any')
assert.equal(before.length, 0, 'a fresh instance knows nothing: this is the baseline the relay must beat')

// --- relay ------------------------------------------------------------------------
const applied = adoptManifest(gen2, manifest1, { apply: true })
assert.ok(applied.written.memories >= 2)

const after = await hits(gen2, FIRST, '/w/any')
assert.ok(after.length > 0, 'after inheriting, the successor can answer what it could not before')
assert.ok(
  after.some((h) => h.content.includes('本地跑等价 CI 门禁')),
  'and it answers with the inherited content, not with something else',
)

// Scoped knowledge survives the relay with its scope intact, so the successor inherits
// the applicability conditions and not just the text.
const scopedHit = await hits(gen2, SCOPED, '/w/catra-mono')
assert.ok(scopedHit.some((h) => h.content.includes('Action 下拉')), 'scoped knowledge is usable in its own scope')

// The recursive core: the undone revision must not arrive as an untried proposal.
const inheritedRevisions = gen2.listRevisions()
assert.equal(inheritedRevisions.length, 2)
assert.equal(inheritedRevisions.find((r) => r.id === undone.id).status, 'reverted', 'a reverted change arrives reverted')
assert.equal(inheritedRevisions.find((r) => r.id === kept.id).effectAfter, 6, 'a measured effect arrives with its number')

// --- the successor continues improving -------------------------------------------
const next = gen2.insertRevision({
  title: 'M19 relay follow-up',
  summary: 'a change made by the successor, on top of what it inherited',
  motivation: 'the successor should be able to extend the inherited state',
  gate: 'regression',
  gateRef,
  gateResult: 'pass',
})
const manifest2 = buildManifest(gen2, { pluginVersion: '0.1.2-dsh.1', previous: manifest1, gate: { name: 'regression', ref: gateRef, tasks: 13, result: 'pass' } })

assert.equal(manifest2.generation, 2, 'the successor exports the next generation')
assert.equal(manifest2.parent, manifest1.digest, 'and records the manifest it descends from')
assert.equal(verifyManifest(manifest2).ok, true)

// Improvements accumulate rather than reset: generation 2 carries the inherited
// knowledge plus its own new revision, and keeps the reverted one.
assert.ok(manifest2.counts.memories >= manifest1.counts.memories, 'inherited knowledge is still present in generation 2')
assert.equal(manifest2.revisions.length, 3)
assert.ok(manifest2.revisions.some((r) => r.id === next.id), 'the new revision travels forward')
assert.ok(manifest2.revisions.some((r) => r.id === undone.id && r.status === 'reverted'), 'and the undone one is still recorded')

// --- the chain survives on disk --------------------------------------------------
const path = defaultManifestPath(gen2.dir)
writeManifest(manifest2, path)
const reread = readManifest(path)
assert.equal(reread.parent, manifest1.digest, 'the lineage is readable from the file, not just in memory')
assert.equal(verifyManifest(reread).ok, true)

// A third relay: adopting generation 2 into yet another empty instance carries the
// whole accumulated state, not only the newest entry.
const gen3 = newStore('gen3')
adoptManifest(gen3, manifest2, { apply: true })
assert.ok((await hits(gen3, FIRST, '/w/any')).length > 0, 'generation 3 inherits the original knowledge through generation 2')
assert.equal(gen3.listRevisions().length, 3)
assert.equal(gen3.listRevisions().find((r) => r.id === undone.id).status, 'reverted', 'the block against re-proposing survives two hops')

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 5 relay check passed')
