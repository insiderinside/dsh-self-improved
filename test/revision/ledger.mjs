/**
 * Revision 3 evidence - the L4 revision ledger (M17).
 *
 *   node test/revision/ledger.mjs
 *
 * §3.5.4 requires every retained change to be connectable to (a) the evidence that
 * produced it, (b) its later use, and (c) its effects. Before this ledger, those three
 * lived in README prose and one-off measurements: nothing in the system could answer
 * "which revision produced this behaviour, and did it help?".
 *
 * Not part of the frozen regression set: that set judges whether a revision broke
 * something that already worked; this file is the evidence the ledger does what it
 * claims. Both run in the same change.
 *
 * The migration case matters most: the live database predates this table, so a ledger
 * that only works on a fresh database would be useless exactly where it is needed.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { handleMemoryCommand } from '../../lib/commands.js'

const dirs = []
const newStore = () => {
  const d = mkdtempSync(join(tmpdir(), 'dsi-ledger-'))
  dirs.push(d)
  return new MemoryStore(d)
}
const TABLES = (store) =>
  store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name))

// --- the three §3.5.4 legs survive a round trip ---------------------------------
{
  const store = newStore()
  const rec = store.insertRevision({
    title: 'M16 backlog compaction',
    summary: 'Merge near-duplicate memories that already exist',
    motivation: '8 of 35 injected slots (23%) were redundant',
    evidenceIds: ['mem-1', 'mem-2'],
    gate: 'regression',
    gateRef: 'f1d2fe0a31b13b2a',
    gateResult: 'pass',
    validationScope: 'unit + stub model + live run',
    uncertainty: 'whether merged sentences keep every condition',
    cost: 'about 1 model call per cluster',
  })
  assert.equal(rec.status, 'retained', 'a new revision starts retained')
  assert.equal(rec.effectMetric, '', 'the effect is unknown at retention time')
  assert.equal(rec.effectMeasuredAt, null)

  const read = store.getRevision(rec.id)
  assert.deepEqual(read.evidenceIds, ['mem-1', 'mem-2'], '(a) evidence links must survive storage')
  assert.equal(read.gateResult, 'pass')
  assert.equal(read.uncertainty, 'whether merged sentences keep every condition')

  // (c) the effect is recorded later, when it can actually be measured
  const measured = store.updateRevision(rec.id, { effectMetric: 'read-side waste %', effectBefore: 23, effectAfter: 6 })
  assert.equal(measured.effectBefore, 23)
  assert.equal(measured.effectAfter, 6)
  assert.ok(measured.effectMeasuredAt !== null, 'measuring an effect must stamp when it was measured')

  // (b) later use
  assert.equal(store.updateRevision(rec.id, { status: 'superseded' }).status, 'superseded')

  // A reverted revision stays in the ledger: the record of what did not work is the
  // part that stops the same change being proposed again.
  assert.equal(store.updateRevision(rec.id, { status: 'reverted' }).status, 'reverted')
  assert.equal(store.listRevisions().length, 1, 'nothing is ever removed from the ledger')
  store.close()
}

// --- unknown input is refused, not stored ---------------------------------------
{
  const store = newStore()
  const rec = store.insertRevision({ title: 'x' })
  // Silently dropping a correction is worse than refusing it: the caller believes the
  // record changed while the ledger keeps the stale claim.
  assert.throws(() => store.updateRevision(rec.id, { nonsense: 'y' }), /不支持的字段/, 'unknown patch keys are refused')
  assert.equal(store.getRevision(rec.id).title, 'x', 'and nothing was written')
  // What later evidence may legitimately sharpen.
  const sharpened = store.updateRevision(rec.id, {
    validationScope: '在副本上验证到 X',
    uncertainty: 'X 之外没有被测量',
  })
  assert.equal(sharpened.validationScope, '在副本上验证到 X')
  assert.equal(sharpened.uncertainty, 'X 之外没有被测量')
  assert.equal(store.updateRevision('does-not-exist', { status: 'reverted' }), undefined, 'unknown id reports absence')
  assert.equal(store.getRevision('does-not-exist'), undefined)
  // A hand-edited row must not make the whole ledger unreadable.
  store.db.prepare('UPDATE revisions SET evidence_ids = ? WHERE id = ?').run('not json', rec.id)
  assert.deepEqual(store.getRevision(rec.id).evidenceIds, [])
  store.close()
}

// --- the ledger appears on a database that predates it --------------------------
{
  const d = mkdtempSync(join(tmpdir(), 'dsi-ledger-migrate-'))
  dirs.push(d)
  const store = new MemoryStore(d)
  store.db.exec('DROP TABLE revisions')
  assert.ok(!TABLES(store).includes('revisions'), 'the fixture must start without the table')
  store.close()

  const reopened = new MemoryStore(d)
  assert.ok(TABLES(reopened).includes('revisions'), 'opening an older database must create the ledger')
  const rec = reopened.insertRevision({ title: 'after migration' })
  assert.equal(reopened.getRevision(rec.id).title, 'after migration')
  // And the pre-existing table is untouched by the migration.
  assert.ok(reopened.db.prepare("SELECT COUNT(*) AS n FROM memories").get().n === 0)
  reopened.close()
}

// --- filters and ordering -------------------------------------------------------
{
  const store = newStore()
  const a = store.insertRevision({ title: 'first' })
  const b = store.insertRevision({ title: 'second' })
  store.updateRevision(a.id, { status: 'reverted' })
  assert.equal(store.listRevisions({ limit: 10 }).length, 2)
  assert.equal(store.listRevisions({ limit: 10 })[0].id, b.id, 'newest first')
  const reverted = store.listRevisions({ status: 'reverted' })
  assert.equal(reverted.length, 1)
  assert.equal(reverted[0].id, a.id)
  store.close()
}

// --- the user-facing command states what is missing -----------------------------
{
  const store = newStore()
  assert.ok(handleMemoryCommand(store, 'revisions').text.includes('台账为空'))

  store.insertRevision({ title: 'M17 ledger', summary: 'record revisions', motivation: 'no ledger', evidenceIds: ['e1'] })
  const listed = handleMemoryCommand(store, 'revisions').text
  assert.ok(listed.includes('效果未测'), 'an unmeasured effect must be visible as missing, not blank')

  const rec = store.listRevisions()[0]
  store.updateRevision(rec.id, { effectMetric: 'waste %', effectBefore: 23, effectAfter: 6 })
  assert.ok(handleMemoryCommand(store, 'revisions').text.includes('waste % 23 → 6'))

  const detail = handleMemoryCommand(store, `revision ${rec.id.slice(0, 8)}`).text
  for (const leg of ['(a) 证据', '(b) 使用', '(c) 效果'])
    assert.ok(detail.includes(leg), `the detail view must show ${leg}`)
  assert.ok(detail.includes('未证实'), 'the unproven part must be shown, not omitted')
  assert.ok(handleMemoryCommand(store, 'revision zzz').kind === 'error', 'an unknown id is an error')
  assert.equal(handleMemoryCommand(store, 'revision').kind, 'error', 'a missing id is an error')
  store.close()
}

// --- the agent-facing tool ------------------------------------------------------
{
  const store = newStore()
  const registered = new Map()
  const ctx = { tools: { register: (def) => { registered.set(def.name, def); return () => {} } } }
  const { registerMemoryTools } = await import('../../lib/tools.js')
  registerMemoryTools(ctx, store, 5)
  const tool = registered.get('memory_revision')
  assert.ok(tool, 'the ledger tool must be registered')

  assert.deepEqual((await tool.execute({})).revisions, [], 'list is the default operation')

  const created = await tool.execute({ op: 'record', title: 't', evidenceIds: ['e1'] })
  assert.equal(created.revision.status, 'retained')

  const measured = await tool.execute({ op: 'effect', id: created.revision.id, effectMetric: 'm', effectBefore: 1, effectAfter: 0 })
  assert.equal(measured.revision.effectAfter, 0)

  assert.equal((await tool.execute({ op: 'revert', id: created.revision.id })).revision.status, 'reverted')
  assert.equal((await tool.execute({ op: 'list' })).revisions.length, 1)

  await assert.rejects(() => tool.execute({ op: 'nonsense', id: created.revision.id }), /未知 op/)
  await assert.rejects(() => tool.execute({ op: 'revert' }), /需要 id/)
  await assert.rejects(() => tool.execute({ op: 'record' }), /需要 title/)
  store.close()
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 3 revision-ledger check passed')
