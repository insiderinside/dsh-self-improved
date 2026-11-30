/**
 * Preview the near-duplicate backlog using the same clustering the merge uses.
 *
 *   npm run backlog              # live store, read-only copy
 *   npm run backlog -- --threshold 0.6
 *
 * Deliberately calls BacklogCompactor.clusters() rather than reimplementing the
 * grouping: a preview computed by different code than the thing it previews is a
 * preview of nothing. The model is never called here, so this costs nothing and
 * writes nothing - `/memory compact --dry-run` is the in-session equivalent.
 */
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/storage.js'
import { BacklogCompactor, BACKLOG_CANDIDATE_THRESHOLD } from '../lib/compact.js'

const args = process.argv.slice(2)
const argOf = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const threshold = Number(argOf('--threshold') ?? BACKLOG_CANDIDATE_THRESHOLD)
const src = argOf('--db') ?? join(process.env.HOME ?? '', '.dsh/memory')

const work = mkdtempSync(join(tmpdir(), 'dsi-backlog-'))
for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm']) {
  if (existsSync(join(src, f))) cpSync(join(src, f), join(work, f))
}
const store = new MemoryStore(work)
const compactor = new BacklogCompactor(store, null)
const report = await compactor.run({ dryRun: true, threshold })

const active = store.getActiveMemories(100_000)
const involved = report.clusters > 0 ? report.details.reduce((n, d) => n + d.size, 0) : 0
console.log(`active memories: ${active.length} | candidate threshold ${threshold}`)
console.log(`clusters (size >= 2): ${report.clusters}`)
console.log(`memories inside clusters: ${involved} (${((involved / active.length) * 100).toFixed(1)}%)`)
console.log(`rows that would retire at most: ${report.retired}`)
console.log(`active slots the store caps at 500, so each retired row is a slot returned to new knowledge\n`)

const bySize = new Map()
for (const d of report.details) bySize.set(d.size, (bySize.get(d.size) ?? 0) + 1)
if (bySize.size > 0) console.log('size distribution:', [...bySize.entries()].sort((a, b) => a[0] - b[0]).map(([s, n]) => `${s}x${n}`).join(' '), '\n')

for (const cluster of compactor.clusters(threshold).slice(0, 6)) {
  console.log(`[${cluster.length}] scope=${cluster[0].scope || '(universal)'}`)
  for (const m of cluster.slice(0, 4)) console.log(`    ${m.content.slice(0, 76)}`)
}

store.close()
rmSync(work, { recursive: true, force: true })
