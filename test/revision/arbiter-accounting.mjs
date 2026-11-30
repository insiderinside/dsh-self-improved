/**
 * Revision 2 evidence - the arbiter's failure accounting.
 *
 *   node test/revision/arbiter-accounting.mjs
 *
 * Two things went wrong in the first live compaction run, and neither was a crash:
 * `skip` was reported as "could not merge", and an arbiter call that never produced a
 * verdict was reported exactly like a model that declined. Both handed back a plausible
 * number, which is why the run read as a cautious model rather than a broken one.
 *
 * These assertions live here rather than in test/arbitrate.mjs on purpose: that file is
 * part of the frozen regression set, and the freeze exists so the evidence a revision
 * was judged against cannot be relaxed afterwards. Editing it tripped
 * `REGRESSION CHECK FILES EDITED`, which is the gate working as intended.
 *
 * The model is stubbed, so this proves the accounting - which reply maps to which
 * counter - and nothing about model quality.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { Extractor } from '../../lib/extract.js'

const SCOPE = '/work/alpha'
const BASE = 'DSH 服务重启必须获得用户明确批准'
const CONDITION = '批准提示被禁用时不得自行重启服务'

const dirs = []
function newStore() {
  const d = mkdtempSync(join(tmpdir(), 'dsi-arb-acc-'))
  dirs.push(d)
  return new MemoryStore(d)
}

/** One extraction against a fresh store whose arbiter replies with `verdict`. */
async function run(verdict) {
  const store = newStore()
  store.insertMemory({ kind: 'instruction', content: `${BASE}；${CONDITION}。`, importance: 9, scope: SCOPE })
  store.appendConversationSlice('s1', [
    { type: 'user', seq: 1, ts: 1, text: 'tolong konfirmasi dulu sebelum restart server', sessionId: 's1' },
  ])
  store.markPending('s1', 1)
  const extractor = new Extractor(
    store,
    {
      minImportance: 3, dedup: true, batchMaxChars: 4000, timeoutMs: 5000, fallbackOnBadJson: false,
      existingContext: false, arbitrate: true, failureMinOccurrences: 3,
    },
    async ({ system }) => {
      if (system.includes('仲裁器')) {
        if (verdict === 'THROW') throw new Error('arbiter down')
        return verdict
      }
      return JSON.stringify({ memories: [{ kind: 'instruction', content: `${BASE}，不得擅自重启服务器`, importance: 8 }] })
    },
    null,
  )
  const result = await extractor.extractForSession('s1', -1, 1, SCOPE)
  const linked = store.db
    .prepare("SELECT id, supersedes FROM memories WHERE supersedes IS NOT NULL AND supersedes<>''")
    .all()
  return { result, store, linked }
}

// 1) An explicit decline is a verdict: counted as arbitrated, never as a failure.
{
  const { result, linked } = await run('{"action":"keep"}')
  assert.equal(result.arbitrated, 1, 'the arbiter must have been consulted')
  assert.equal(result.arbitrateFailed, 0, '{"action":"keep"} is a decision, not a failure')
  assert.equal(result.memories, 1, 'a decline still writes the draft')
  assert.equal(linked.length, 0, 'a memory that superseded nothing must record NULL, not ""')
}

// 2) A call that never returned is a failure, even though it degrades to keep.
{
  const { result, linked } = await run('THROW')
  assert.equal(result.arbitrateFailed, 1, 'a thrown call must be counted as a failure')
  assert.equal(result.memories, 1, 'a failure must still not cost the memory')
  assert.equal(linked.length, 0)
}

// 3) Output that arrived but cannot be used is also a failure.
{
  const { result } = await run('not json at all')
  assert.equal(result.arbitrateFailed, 1, 'unparseable output is a failure, not a decline')
  assert.equal(result.memories, 1)
}

// 4) A merge that points at a memory which is not there is not honoured.
{
  const { result, linked } = await run('{"action":"merge","target":9,"content":"x"}')
  assert.equal(result.merged, 0, 'an out-of-range target must not be honoured')
  assert.equal(result.arbitrateFailed, 1, 'an unusable verdict counts as a failure')
  assert.equal(linked.length, 0, 'nothing was superseded, so no link may be written')
}

// 5) A real merge records a link that resolves to the row it replaced.
{
  const merged = `${BASE}，不得擅自重启服务器；且${CONDITION}。`
  const { result, linked, store } = await run(JSON.stringify({ action: 'merge', target: 1, content: merged }))
  assert.equal(result.merged, 1)
  assert.equal(result.arbitrateFailed, 0, 'a usable verdict is not a failure')
  assert.equal(linked.length, 1, 'exactly the merged row carries a link')
  const target = store.db.prepare('SELECT status FROM memories WHERE id=?').get(linked[0].supersedes)
  assert.ok(target, 'the link must resolve - a dangling supersedes loses the evidence chain (§3.5.4)')
  assert.equal(target.status, 'corrected')
}

// 6) A skip is a decision too: the draft is dropped, and nothing is counted as failed.
{
  const { result, linked } = await run('{"action":"skip"}')
  assert.equal(result.memories, 0, 'a skip verdict writes nothing')
  assert.equal(result.arbitrateFailed, 0, 'a skip is a verdict, not a failure')
  assert.equal(linked.length, 0)
}

// 7) The compactor must hand the model adapter a real signal.
//    Without one the shared adapter threw on the first streamed chunk, every call was
//    counted as a failed verdict, and a total outage was reported as a cautious model.
{
  const store = newStore()
  // Two wordings at similarity 0.82, so a cluster exists and the model is actually asked.
  store.insertMemory({ kind: 'instruction', content: 'DSH 服务重启前必须获得用户明确批准', importance: 9, scope: SCOPE })
  store.insertMemory({ kind: 'instruction', content: 'DSH 服务重启前必须获得用户明确批准，不得自行重启服务', importance: 6, scope: SCOPE })
  const signals = []
  const compactor = new (await import('../../lib/compact.js')).BacklogCompactor(store, async ({ signal }) => {
    signals.push(signal)
    return JSON.stringify({ action: 'keep', target: 1, content: 'x' })
  })
  await compactor.run()
  assert.ok(signals.length > 0, 'the compactor must actually consult the model')
  for (const s of signals)
    assert.ok(s instanceof AbortSignal && !s.aborted, 'every call needs a live signal, not undefined')
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 2 arbiter accounting check passed')
