/**
 * Regression task R13 - the retention gate: a frozen corpus of rewordings must
 * still be caught, and genuinely different memories must still be kept.
 *
 *   node test/regression/retention.mjs
 *
 * This is the "new capability must not silently regress" half of the task set.
 * M10 fixed duplicate writes only because candidates were retrieved with OR
 * semantics; with AND the candidate list came back empty, similarity was never
 * computed, and duplicates were written silently - a change that looks like a
 * tightening in review and is a no-op at runtime. Nothing in the other suites
 * would notice, because each suite tests one mechanism in isolation.
 *
 * The corpus is FROZEN and the test first proves the fixture is genuinely hard:
 * every variant must exceed SIMILARITY_THRESHOLD against its seed, otherwise the
 * fixture could be quietly weakened until the assertions pass trivially.
 *
 * Two deliberate exclusions:
 * - No credentials in the fixture (see R11 for that invariant).
 * - No paraphrase that a lexical metric provably cannot catch. The 0.45-0.6 band
 *   is handled by LLM arbitration (M12), which cannot run deterministically here;
 *   this gate covers only what the deterministic path promises.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, similarity, SIMILARITY_THRESHOLD } from '../../lib/storage.js'
import { Extractor } from '../../lib/extract.js'

const SCOPE = '/work/alpha'

/** One cluster = a seed plus rewordings that must all be recognised as duplicates. */
const CLUSTERS = [
  {
    name: 'deploy-by-playbook',
    drafts: [
      'nginx 生产环境部署必须使用 ansible playbook 发布，不得手工改配置',
      'nginx 生产环境部署必须使用 ansible playbook 发布，不能手工改配置',
      'nginx 生产环境部署必须用 ansible playbook 发布，不得手工修改配置',
    ],
  },
  {
    name: 'restart-approval',
    drafts: [
      '重启 DSH 服务前必须获得用户明确批准，不得自行重启',
      '重启 DSH 服务前必须获得用户明确批准，不能自行重启进程',
      '重启 DSH 服务之前必须获得用户明确批准，不得自行重启',
    ],
  },
  {
    name: 'masterdata-filter',
    drafts: [
      '数据表格中主数据来源的列筛选必须改为下拉 select',
      '数据表格中主数据来源的列筛选必须改成下拉 select',
      '数据表格里主数据来源的列筛选必须改为下拉 select 组件',
    ],
  },
  {
    name: 'verdict-footer',
    drafts: [
      '每条最终回复必须以 Verdict 区块结尾，包含 Status、Hasil、Penyebab',
      '每条最终回复必须以 Verdict 区块结尾，包含 Status、Hasil、Penyebab 三项',
      '最终的每条回复必须以 Verdict 区块结尾，包含 Status、Hasil、Penyebab',
    ],
  },
]

/** Memories about unrelated subjects; flagging any of these is a false positive. */
const DISTINCT = [
  '用户要求所有回复使用印尼语',
  'Dokploy 部署会用数据库中的 env 覆盖项目 dotenv 文件',
  'OpenArchiver 禁止 git pull、merge、rebase，只能按文件 checkout',
  'SSH 到生产服务器必须使用 sshpass 指定的密钥文件',
]

const dir = mkdtempSync(join(tmpdir(), 'dsi-retention-'))
const store = new MemoryStore(dir)
const extractor = new Extractor(store, { dedup: true, arbitrate: false, existingContext: false }, null, null)
const draftOf = (content) => ({ kind: 'instruction', content, importance: 7 })

// 1. The fixture must be genuinely near-duplicate. A weakened corpus fails here
//    rather than passing all the more interesting assertions below.
const floor = SIMILARITY_THRESHOLD
for (const cluster of CLUSTERS) {
  const [seed, ...variants] = cluster.drafts
  for (const variant of variants) {
    const sim = similarity(variant, seed)
    assert.ok(sim > floor,
      `fixture regression: ${cluster.name} variant is only ${sim.toFixed(3)} similar to its seed (need > ${floor})`)
  }
}

// 2. The distinct memories must be far from every seed, or "keep" is meaningless.
for (const text of DISTINCT) {
  for (const cluster of CLUSTERS) {
    const sim = similarity(text, cluster.drafts[0])
    assert.ok(sim <= floor, `fixture regression: distinct memory is ${sim.toFixed(3)} similar to ${cluster.name}`)
  }
}

// 3. Every reworded duplicate must be refused once its seed is stored.
let checked = 0
for (const cluster of CLUSTERS) {
  const [seed] = cluster.drafts
  store.insertMemory({ kind: 'instruction', content: seed, importance: 7, scope: SCOPE, sourceSession: 'seed' })
  for (const variant of cluster.drafts.slice(1)) {
    assert.equal(extractor.isDuplicate(draftOf(variant), SCOPE), true,
      `${cluster.name}: reworded duplicate must be detected`)
    checked++
  }
}

// 4. Every unrelated memory must still be accepted - over-collapsing is a
//    regression too, and it is the failure mode a lower threshold would cause.
for (const text of DISTINCT) {
  assert.equal(extractor.isDuplicate(draftOf(text), SCOPE), false,
    `unrelated memory must not be treated as a duplicate: ${text}`)
}

// 5. Scope still wins over similarity: the same wording from another project is
//    NOT a duplicate here, so a lesson is not silently suppressed across scopes.
assert.equal(extractor.isDuplicate(draftOf(CLUSTERS[0].drafts[1]), '/work/beta'), false,
  'an identical wording in a different scope must not be collapsed')

assert.equal(checked, CLUSTERS.length * 2, 'every reworded variant must be exercised')

rmSync(dir, { recursive: true, force: true })
console.log('dsh-self-improved: regression R13 retention gate check passed')
