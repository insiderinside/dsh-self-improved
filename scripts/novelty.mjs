/**
 * Report how much genuinely new knowledge each extraction cycle produced.
 *
 *   npm run novelty                 # last 24h, copy of the live DB
 *   npm run novelty -- --hours 6
 *
 * The question this answers: after M10/M11/M12, is the store still accumulating
 * memories that restate something already stored?
 *
 * Method: bucket memories by creation time; for each memory, take the highest
 * lexical similarity against memories created BEFORE it in the same scope. A high
 * share of near-duplicates in a bucket means extraction is re-learning what the
 * store already holds. Comparing buckets before and after a milestone shows
 * whether that milestone changed anything.
 *
 * Similarity is a lexical proxy: it cannot see a paraphrase below the band, so
 * treat "near-duplicate" here as a LOWER BOUND on real redundancy, never as proof
 * that the rest is novel.
 *
 * The live database is READ through a copy: MemoryStore runs schema migration on
 * open, so pointing it at ~/.dsh/memory would mutate production.
 */
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, similarity } from '../lib/storage.js'

const args = process.argv.slice(2)
function argOf(name) {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}
const hours = Number(argOf('--hours') ?? 24)
const bucketMinutes = Number(argOf('--bucket') ?? 15)
const src = argOf('--db') ?? join(process.env.HOME ?? '', '.dsh/memory')
if (!existsSync(join(src, 'memory.db'))) {
  console.error(`no memory.db under ${src}`)
  process.exit(1)
}
const work = mkdtempSync(join(tmpdir(), 'dsi-novelty-'))
for (const f of ['memory.db', 'memory.db-wal', 'memory.db-shm']) {
  if (existsSync(join(src, f))) cpSync(join(src, f), join(work, f))
}
const store = new MemoryStore(work)

const since = Date.now() - hours * 3600_000
const rows = store.db
  .prepare("SELECT id, content, scope, created_at FROM memories WHERE created_at >= ? ORDER BY created_at")
  .all(since)

/**
 * Highest similarity of `row` against same-scope memories created BEFORE it.
 *
 * Candidates come from the same FTS lookup the plugin itself uses, rather than a
 * scan of every older row: comparing against the full store is O(n*m) and made a
 * 24h report time out, and the plugin never considers such a candidate either.
 */
function noveltyOf(row) {
  let best = 0
  for (const other of store.searchMemories(row.content, { limit: 20, matchAny: true })) {
    if ((other.scope ?? '') !== (row.scope ?? '')) continue
    if (other.createdAt >= row.created_at) continue
    if (other.content === row.content) continue
    const v = similarity(row.content, other.content)
    if (v > best) best = v
  }
  return best
}

const buckets = new Map()
for (const row of rows) {
  const key = Math.floor(row.created_at / (bucketMinutes * 60_000))
  if (!buckets.has(key)) buckets.set(key, [])
  buckets.get(key).push(row)
}
const fmt = (ms) => new Date(ms).toLocaleTimeString('id-ID', { hour12: false })
console.log(`window: last ${hours}h | bucket: ${bucketMinutes}min | ${rows.length} new memories\n`)
console.log('bucket            new  dup>0.6  gray 0.45-0.6  novel<0.45')
let totalDup = 0
let totalGray = 0
let totalNew = 0
for (const key of [...buckets.keys()].sort((a, b) => a - b)) {
  const batch = buckets.get(key)
  let dup = 0
  let gray = 0
  for (const row of batch) {
    const v = noveltyOf(row)
    if (v > 0.6) dup++
    else if (v > 0.45) gray++
  }
  totalDup += dup
  totalGray += gray
  totalNew += batch.length
  console.log(
    `${fmt(key * bucketMinutes * 60_000)}  ${String(batch.length).padStart(4)}  ` +
    `${String(dup).padStart(6)}  ${String(gray).padStart(11)}  ${String(batch.length - dup - gray).padStart(12)}`,
  )
}
const pct = (n) => (totalNew === 0 ? 'n/a' : `${((n / totalNew) * 100).toFixed(0)}%`)
console.log(`\ntotal: ${totalNew} new | near-duplicate(>0.6) ${totalDup} (${pct(totalDup)}) | gray ${totalGray} (${pct(totalGray)})`)
console.log('note: lexical proxy — a paraphrase below 0.45 counts as novel here.')
store.close()
rmSync(work, { recursive: true, force: true })
