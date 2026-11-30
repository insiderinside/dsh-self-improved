/**
 * Agent System Revision 2 evidence - backlog compaction retires existing duplicates
 * without ever dropping one.
 *
 *   node test/revision/backlog-merge.mjs
 *
 * Not part of the frozen regression set: that set judges whether a revision broke
 * something that already worked, this file is the evidence the revision does what it
 * claims. The frozen set is run separately in the same change.
 *
 * The model is stubbed, so this proves the mechanics - which cluster is chosen who
 * survives, what is written, what is retired, and what happens when the model fails.
 * It cannot prove the merged sentence actually preserves every condition; that is the
 * arbiter prompt's job and can only be observed in production. Recorded as such.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { BacklogCompactor } from '../../lib/compact.js'

const dir = mkdtempSync(join(tmpdir(), 'dsi-compact-'))
const store = new MemoryStore(dir)
const SCOPE = '/work/alpha'

const seed = (content, extra = {}) =>
  store.insertMemory({ kind: 'instruction', importance: 7, scope: SCOPE, ...extra, content })

// A cluster of three rewordings, plus one unrelated memory that must be left alone.
const a1 = seed('重启 DSH 服务前必须获得用户明确批准，不得自行重启')
const a2 = seed('重启 DSH 服务前必须获得用户明确批准，不能自行重启')
const a3 = seed('重启 DSH 服务之前必须获得用户明确批准，不得自行重启')
const lone = seed('数据表格中主数据来源的列筛选必须改为下拉 select')

const calls = []
const mergingLlm = async ({ user }) => {
  calls.push(user)
  return JSON.stringify({ action: 'merge', target: 1, content: '重启 DSH 服务前必须获得用户明确批准，不得自行重启或重启服务。' })
}
const keepingLlm = async () => JSON.stringify({ action: 'keep' })
const throwingLlm = async () => { throw new Error('router down') }

const activeCount = () => store.getActiveMemories(1000).length

// --- dry run: deterministic, free, and writes nothing --------------------------
{
  const before = activeCount()
  const report = await new BacklogCompactor(store, throwingLlm).run({ dryRun: true })
  assert.equal(report.clusters, 1, 'exactly one candidate cluster must be found')
  assert.equal(report.details[0].size, 3)
  assert.equal(report.retired, 2, 'a 3-cluster would retire 2 rows at most')
  assert.equal(report.calls, 0, 'a dry run must not call the model')
  assert.equal(activeCount(), before, 'a dry run must not write')
}

// --- the arbiter declines: nothing is written or retired ------------------------
{
  const before = activeCount()
  const report = await new BacklogCompactor(store, keepingLlm).run()
  assert.equal(report.merged, 0)
  assert.equal(report.kept, 1, 'a declined cluster must be reported as kept, not dropped')
  assert.equal(activeCount(), before, 'declining must change nothing')
}

// --- a failing model degrades to keep, never to deletion ------------------------
{
  const before = activeCount()
  const report = await new BacklogCompactor(store, throwingLlm).run()
  assert.equal(report.merged, 0)
  assert.ok(report.errors >= 1, 'a failed arbiter call must be counted as an error')
  assert.equal(report.kept, 0, 'a failure must not be reported as a decline, or an outage reads as a cautious model')
  assert.equal(report.details[0].action, 'error', 'the cluster outcome must surface the failure')
  assert.equal(activeCount(), before, 'a model failure must not remove memories')
}

// --- a merge retires the duplicates but keeps them auditable --------------------
{
  const before = activeCount()
  const report = await new BacklogCompactor(store, mergingLlm).run()
  assert.equal(report.merged, 1)
  assert.equal(report.written, 1, 'a merged sentence needs a new row')
  assert.equal(report.retired, 2, 'two redundant rows must retire')
  assert.equal(activeCount(), before - 2, 'the active pool must actually shrink')

  const merged = store.getActiveMemories(1000).find((m) => m.content.includes('或重启服务'))
  assert.ok(merged, 'the merged sentence must be stored')
  assert.equal(merged.scope, SCOPE, 'the merged row must inherit the cluster scope')
  assert.equal(merged.kind, 'instruction')
  assert.ok(merged.supersedes, 'the merged row must record what it supersedes (§3.5.4)')

  // The replaced rows stay in the store as corrected, so the merge can be audited
  // back to the exact wordings it combined.
  for (const id of [a1.id, a2.id, a3.id]) {
    assert.equal(store.getMemory(id).status, 'corrected', `${id} must be marked corrected, not deleted`)
  }
  // The unrelated memory is untouched - over-merging is a regression too.
  assert.equal(store.getMemory(lone.id).status, 'active')
}

// --- a skip verdict collapses the cluster onto the more complete wording ---------
// `skip` means "the running sentence adds no condition the member lacks". That is a
// duplicate resolved, not a cluster left alone, and it must not write a redundant row.
{
  const skipDir = mkdtempSync(join(tmpdir(), 'dsi-compact-skip-'))
  const skipStore = new MemoryStore(skipDir)
  // Similarity 0.82: a wording pair that actually clusters. An earlier fixture pair
  // scored 0.18 and so tested nothing while appearing to pass.
  //
  // The weaker wording carries the higher importance so it starts as the representative,
  // which is the only situation `skip` describes: the running sentence is the one that
  // adds nothing, and the member is the wording to keep.
  const short = skipStore.insertMemory({ kind: 'fact', content: '重启 DSH 服务前必须获得用户明确批准', importance: 9, scope: SCOPE })
  const full = skipStore.insertMemory({ kind: 'fact', content: '重启 DSH 服务前必须获得用户明确批准，不得自行重启服务', importance: 5, scope: SCOPE })
  const skips = await new BacklogCompactor(skipStore, async () => JSON.stringify({ action: 'skip' })).run()
  assert.equal(skips.merged, 1, 'skip must collapse the cluster')
  assert.equal(skips.written, 0, 'skip reuses the stored wording, so it writes no new row')
  assert.equal(skips.retired, 1)
  assert.equal(skips.details[0].verdicts.join(','), 'skip')
  assert.equal(skipStore.getMemory(short.id).status, 'corrected', 'the wording that added nothing retires')
  assert.equal(skipStore.getMemory(full.id).status, 'active', 'the member row survives in place')
  assert.equal(skipStore.getActiveMemories(100)[0].id, full.id, 'the survivor keeps its id, trials and created_at')
  assert.ok(skipStore.getActiveMemories(100)[0].content.includes('不得自行重启服务'), 'the fuller wording must be the one that survives')
  skipStore.close()
  rmSync(skipDir, { recursive: true, force: true })
}

// --- the command surface reports the outcome and refuses bad input ---------------
{
  const { handleMemoryCommand } = await import('../../lib/commands.js')
  const store2 = new MemoryStore(mkdtempSync(join(tmpdir(), 'dsi-compact-cmd-')))

  const unavailable = handleMemoryCommand(store2, 'compact')
  assert.equal(unavailable.kind, 'error', 'compact must fail loudly when the LLM channel is absent')

  const badMax = handleMemoryCommand(store2, 'compact --max 0', { compact: mergingLlm })
  assert.equal(badMax.kind, 'error')

  const preview = await handleMemoryCommand(store2, 'compact --dry-run', {
    compact: async ({ dryRun, maxMerges }) => ({ clusters: 2, merged: 0, written: 0, kept: 0, retired: 3, calls: 0, errors: 0, dryRun, maxMerges, details: [{ action: 'candidate', size: 2, preview: 'x' }] }),
  })
  assert.equal(preview.kind, 'success')
  assert.ok(preview.text.includes('未调用模型'), 'the preview must say that nothing was called or written')

  const done = await handleMemoryCommand(store2, 'compact', {
    compact: async ({ dryRun, maxMerges }) => ({ clusters: 2, merged: 1, written: 1, kept: 1, retired: 2, calls: 3, errors: 0, dryRun, maxMerges, details: [] }),
  })
  assert.ok(done.text.includes('合并 1 簇') && done.text.includes('退休 2 条'), 'the report must carry the real counts')

  const failed = await handleMemoryCommand(store2, 'compact', { compact: async () => { throw new Error('router down') } })
  assert.equal(failed.kind, 'error', 'a failing compaction must surface as an error, not a silent success')
  store2.close()
}

// --- scope isolation: identical wording in another scope is not a cluster -------
{
  store.close()
  const scoped = mkdtempSync(join(tmpdir(), 'dsi-compact-scope-'))
  const s2 = new MemoryStore(scoped)
  s2.insertMemory({ kind: 'fact', content: '本项目的部署窗口是每周三', importance: 7, scope: '/work/alpha' })
  s2.insertMemory({ kind: 'fact', content: '本项目的部署窗口是每周三', importance: 7, scope: '/work/beta' })
  const report = await new BacklogCompactor(s2, mergingLlm).run({ dryRun: true })
  assert.equal(report.clusters, 0, 'identical wording in different scopes must not be merged')
  s2.close()
  rmSync(scoped, { recursive: true, force: true })
  assert.equal(calls.length > 0, true, 'the merge path must have exercised the model')
}

// --- the agent-facing tool defaults to a free preview ---------------------------
{
  const { registerMemoryTools } = await import('../../lib/tools.js')
  const toolDir = mkdtempSync(join(tmpdir(), 'dsi-compact-tool-'))
  const s3 = new MemoryStore(toolDir)
  // Existing duplicates, so the default preview has something real to report.
  s3.insertMemory({ kind: 'fact', content: '生产环境部署窗口是每周三凌晨', importance: 7, scope: '/w' })
  s3.insertMemory({ kind: 'fact', content: '生产环境部署窗口是每周三凌晨进行', importance: 7, scope: '/w' })
  const registered = new Map()
  const ctx = { tools: { register: (def) => { registered.set(def.name, def); return () => {} } } }
  const seen = []
  const compact = async (options) => {
    seen.push(options)
    return { clusters: 1, merged: options.dryRun ? 0 : 1, kept: 0, retired: 1, calls: 2, errors: 0, dryRun: options.dryRun, details: [{ action: 'candidate', size: 2, preview: 'x' }] }
  }
  registerMemoryTools(ctx, s3, 5, compact)
  assert.ok(registered.has('memory_compact'), 'the compact tool must be registered when a compactor exists')

  const tool = registered.get('memory_compact')
  const preview = await tool.execute({})
  assert.equal(preview.dryRun, true, 'calling the tool with no arguments must preview, not merge')
  const rendered = tool.output.render({}, preview)[0].text
  assert.ok(rendered.includes('未调用模型'), 'the preview must state that nothing was called or written')

  const real = await tool.execute({ dryRun: false, maxMerges: 3 })
  assert.equal(real.dryRun, false)
  assert.equal(real.merged, 1)
  assert.deepEqual(seen.map((o) => o.dryRun), [true, false], 'preview must precede the real run')

  // Absent compactor: the tool is simply not offered, rather than offered and broken.
  const none = new Map()
  registerMemoryTools({ tools: { register: (d) => { none.set(d.name, d); return () => {} } } }, s3, 5)
  assert.ok(none.has('memory_search'), 'the other memory tools must still register')
  assert.ok(!none.has('memory_compact'), 'no compactor means no compact tool')
  s3.close()
  rmSync(toolDir, { recursive: true, force: true })
}

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: revision 2 backlog compaction check passed')
