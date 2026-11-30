/**
 * M19 scheduled compaction: the 15-minute maintenance round handles the duplicate backlog.
 *
 *   node test/compact-schedule.mjs
 *
 * Backlog compaction was manual (`/memory compact`). Left manual, the backlog rebuilds
 * between runs: the first production run retired 7 rows, the next retired 14, because
 * extraction kept adding near-duplicates in between.
 *
 * The decision this file pins down is about cost. Merging spends model calls, scanning
 * spends none: `BacklogCompactor.run({dryRun:true})` returns immediately after the cluster
 * scan, before any call. So the round always scans (making the backlog visible as a
 * number) and only merges when configured to, which is what turns "should I enable this"
 * into a decision made from a number rather than a guess.
 *
 * The end-to-end part stubs `ctx.llm.stream` to THROW. That is the point: if the scan
 * path made even one model call, the round would report arbiter failures instead of a
 * pending count, so the assertion that it reports pending proves the claim.
 *
 * The seeded duplicate pair is written BEFORE the plugin opens the store and nothing is
 * extracted during the round, which is deliberate: it is the backlog-left-behind case that
 * an earlier version of the schedule never scanned for.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { planScheduledCompaction } from '../lib/compact.js'
import { Config, apply } from '../lib/index.js'

const dirs = []
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `dsi-c-sched-${tag}-`))
  dirs.push(d)
  return d
}

// --- the decision is pure and cost-aware ------------------------------------------
{
  // Off: scan only. The scan makes no model call, so reporting the backlog costs nothing
  // and is what makes enabling merging a decision made from a number.
  assert.deepEqual(planScheduledCompaction({ maxMergesPerRun: 0 }), { dryRun: true, maxMerges: 0 })
  // On: merge, up to the cap. Independent of whether this round extracted anything, since
  // an earlier round (or a period with the plugin off) may have left clusters behind.
  assert.deepEqual(planScheduledCompaction({ maxMergesPerRun: 3 }), { dryRun: false, maxMerges: 3 })
  // A missing schedule must not throw.
  assert.deepEqual(planScheduledCompaction(undefined), { dryRun: true, maxMerges: 0 })
  assert.deepEqual(planScheduledCompaction({}), { dryRun: true, maxMerges: 0 })
  assert.equal(planScheduledCompaction({ maxMergesPerRun: 5 }).maxMerges, 5)
}

// --- automatic merging is opt-in --------------------------------------------------
{
  const d = tmp('default')
  const cfg = Config({ storageRoot: d })
  assert.equal(
    cfg.evolve.compactSchedule.maxMergesPerRun,
    0,
    'automatic merging spends model calls on a timer, so it must be off until asked for',
  )
}

/**
 * Runs one REAL maintenance round of the plugin against an isolated store.
 *
 * @param maxMergesPerRun - Schedule setting under test.
 * @returns Captured console output plus the store, so the round's effect is observable.
 */
async function runMaintenanceRound(maxMergesPerRun) {
  const dir = tmp(`round-${maxMergesPerRun}`)
  // Two near-identical memories in the same scope, seeded before the plugin opens the store.
  const seed = new MemoryStore(dir)
  seed.insertMemory({ kind: 'instruction', content: '部署前必须先在本地跑等价 CI 门禁并修到全绿', importance: 8, scope: '/w/x' })
  seed.insertMemory({ kind: 'instruction', content: '部署前必须先在本地跑等价 CI 门禁，修到全绿再提交', importance: 7, scope: '/w/x' })
  seed.close()

  const output = []
  const realLog = console.log
  const realWarn = console.warn
  const realSetInterval = globalThis.setInterval
  let maintenance = null
  const intervalMs = 15 * 60_000
  try {
    console.log = (...a) => output.push(a.join(' '))
    console.warn = (...a) => output.push(a.join(' '))
    globalThis.setInterval = (fn, ms) => {
      // The plugin arms several timers; the maintenance round is the 15-minute one.
      if (ms === intervalMs)
        maintenance = fn
      return { unref() {} }
    }
    const listeners = new Map()
    const ctx = {
      settings: { register: () => ({ get: () => ({}), watch: () => () => {} }) },
      get: (n) => (n === 'commands' ? { register: () => ({ dispose() {} }) } : undefined),
      // Any model call throws: the scan path must not make one.
      llm: { stream: async function* () { throw new Error('model call made in scan mode') } },
      on: (n, f) => {
        const a = listeners.get(n) ?? []
        a.push(f)
        listeners.set(n, a)
        return () => {}
      },
      effect: () => () => {},
      tools: { register: () => ({ dispose() {} }) },
      sessions: {},
      sessionQuery: {},
      schedule: {},
      logger: { info() {}, warn() {}, debug() {} },
      systemPrompt: {},
      commands: { register: () => ({ dispose() {} }) },
    }
    const result = apply(ctx, Config({ storageRoot: dir, debug: true, evolve: { compactSchedule: { maxMergesPerRun } } }))
    if (result instanceof Promise)
      await result
    assert.ok(maintenance, 'the maintenance timer must be armed')

    maintenance()
    // The timer callback does not return the async chain, so wait for the round's output.
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !output.some((l) => l.includes('backlog compaction')))
      await new Promise((r) => setTimeout(r, 20))
  }
  finally {
    console.log = realLog
    console.warn = realWarn
    globalThis.setInterval = realSetInterval
  }
  return { output, dir }
}

// --- scan mode: the backlog is reported and no model call is made -----------------
{
  const { output, dir } = await runMaintenanceRound(0)
  const line = output.find((l) => l.includes('backlog compaction'))
  assert.ok(line, `the round must report the backlog; got: ${output.join(' | ')}`)
  assert.match(line, /pending: 1 簇/, 'the seeded pair must be found as one cluster')
  assert.ok(!line.includes('仲裁失败'), 'the scan must not have called the model at all')
  // Nothing was written and nothing was retired: scan mode is read-only.
  const after = new MemoryStore(dir)
  assert.equal(after.getActiveMemories(10).length, 2, 'scan mode must not modify memories')
  after.close()
}

// --- merge mode: configured cap is attempted, and failures stay visible -----------
{
  const { output } = await runMaintenanceRound(3)
  const line = output.find((l) => l.includes('backlog compaction'))
  assert.ok(line, 'the round must report an outcome')
  // The model stub throws, so this round must surface failures rather than report success.
  // That is the M16 lesson enforced: an outage must not look like a cautious model.
  assert.match(line, /仲裁失败/, 'a failed model call must be reported as a failure')
  assert.ok(!/pending/.test(line), 'merge mode does not report a pending backlog')
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: compact schedule check passed')
