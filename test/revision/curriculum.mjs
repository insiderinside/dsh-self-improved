/**
 * M20 self-curriculum: proposals from evidence, a verification gate, and a closed loop.
 *
 *   node test/revision/curriculum.mjs
 *
 * The three tables already existed in the store with 31 tasks and one rollout, and that
 * single rollout was `kind=manual` / `output="marked solved"` / `duration_ms=0` — a label,
 * not a result. So the assertions here are aimed at exactly what was missing: a proposal
 * that comes from evidence, a verification that can actually run, a safety rule that keeps
 * production operations out of the automatic path, a score that refuses to exist before
 * there is evidence, and a distillation that lands in the M17 ledger with its gate result.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../lib/storage.js'
import { Config, apply, mergeRuntimeConfig } from '../../lib/index.js'
import {
  CURRICULUM_DEDUPE_THRESHOLD,
  MIN_ROLLOUTS_FOR_SCORE,
  archiveTasks,
  buildProposal,
  dedupeProposals,
  distillExercise,
  failuresOf,
  proposeFromStruggling,
  requiresApproval,
  runExercise,
  shouldRetire,
  taskScore,
  validateScaffold,
  verificationCommands,
  wilsonLower,
} from '../../lib/curriculum.js'

const dirs = []
const tmp = (tag) => {
  const d = mkdtempSync(join(tmpdir(), `dsi-cur-${tag}-`))
  dirs.push(d)
  return d
}
const store = (tag) => new MemoryStore(tmp(tag))

/** A shell stand-in: reports the commands it was asked to run and fails the ones matching. */
function fakeShell(fails = () => false) {
  const seen = []
  return {
    seen,
    resolve: (request) => ({ ...request, stdoutMaxBytes: 65_536, sandboxPolicy: undefined }),
    run: async (spec) => {
      seen.push(spec.command)
      return { exitCode: fails(spec.command) ? 1 : 0, stdout: 'ok', stderr: '' }
    },
  }
}
const GOOD_SCAFFOLD = {
  steps: ['构造最小场景', '跑检查'],
  tools: ['node'],
  // Both commands are backticked: the detector is deliberately conservative and only
  // trusts backticked spans or a line that starts with the command.
  verification: '运行 `node check.mjs`，退出码必须为 0；再执行 `grep -c FAIL out.log` 应为 0',
  successCriteria: ['检查通过', '没有 FAIL'],
}

// --- the verification gate: a check that cannot run is not a check -----------------
{
  assert.deepEqual(verificationCommands('跑 `node check.mjs` 看结果'), ['node check.mjs'])
  assert.deepEqual(verificationCommands('1. `python3 verify.py`'), ['python3 verify.py'])
  assert.deepEqual(verificationCommands('人工确认结果符合预期'), [], 'prose is not a check')
  // A model-authored string ends up being executed, so only whitelisted runners count.
  assert.deepEqual(verificationCommands('`rm -rf /tmp/x`'), [], 'not a whitelisted runner')
  assert.ok(validateScaffold(GOOD_SCAFFOLD).ok)
  assert.equal(verificationCommands(GOOD_SCAFFOLD.verification).length, 2, 'both marked commands are found')
  const noCheck = validateScaffold({ ...GOOD_SCAFFOLD, verification: '看起来对了就行' })
  assert.equal(noCheck.ok, false)
  assert.match(noCheck.reasons.join(' '), /可执行的命令/)
  assert.equal(validateScaffold({ steps: [], verification: '`node x.mjs`', successCriteria: [] }).ok, false)
}

// --- proposals come from evidence, and duplicates are dropped ----------------------
{
  const s = store('propose')
  const weak = s.insertMemory({ kind: 'instruction', content: '上传前必须重试失败的 FTP 连接', importance: 8, scope: '/w/a' })
  s.seedEvidence(weak.id, 1, 4)
  const strong = s.insertMemory({ kind: 'instruction', content: '无关的、已经被验证有效的经验', importance: 8, scope: '' })
  s.seedEvidence(strong.id, 5, 0)
  const result = proposeFromStruggling(s, { limit: 5, minTrials: 3, minFailures: 2 })
  assert.equal(result.created.length, 1, 'only the lesson with recorded failures becomes a proposal')
  assert.equal(result.candidates, 1, 'the lesson with no failure is not a practice candidate')
  assert.match(result.created[0].title, /重试失败的 FTP 连接/)
  assert.equal(result.created[0].status, 'proposed')
  assert.equal(result.created[0].scope, '/w/a', 'the task keeps the lesson scope')
  assert.equal(result.created[0].rationale, `memory:${weak.id}（trials=5, failures=4）`)

  // The measured production distribution: the lowest score anywhere in the live store is
  // 0.857 (6 of 7). A score threshold therefore selects nothing at all, and one recorded
  // failure out of seven is not yet a lesson worth drilling.
  const barely = s.insertMemory({ kind: 'instruction', content: '只失败过一次的经验', importance: 9, scope: '' })
  s.seedEvidence(barely.id, 6, 1)
  assert.equal(failuresOf(s.getMemory(barely.id)), 1)
  assert.equal(s.getStrugglingMemories(5, 3, 2).some((m) => m.id === barely.id), false, 'one failure is below minFailures')
  assert.equal(s.getStrugglingMemories(5, 3, 1).some((m) => m.id === barely.id), true, 'minFailures=1 includes it')
  assert.equal(failuresOf({ trials: 89, score: 0.933 }), 6, 'failure count is what varies in the real store')

  // The same lesson must not become a second task next round.
  const again = proposeFromStruggling(s, { limit: 5, minTrials: 3, minFailures: 2 })
  assert.equal(again.created.length, 0, 'an identical proposal is dropped, not duplicated')
  assert.equal(again.dropped.length, 1)

  // Backpressure: 544 memories qualify on the live store, so without a queue ceiling a
  // couple of proposals per round would pile up hundreds of exercises nobody runs.
  s.insertCurriculumTask({ title: 'sudah menunggu', goal: 'x', difficulty: 5, requiresApproval: false, status: 'proposed' })
  const capped = proposeFromStruggling(s, { limit: 5, minTrials: 3, minFailures: 2, maxOpenTasks: 2 })
  assert.equal(capped.created.length, 0)
  assert.match(String(capped.skipped), /open=2>=2/)
  s.close()
}

// --- the measured duplicate that the old generator scored 1.0 ----------------------
{
  // These are the two real tasks in the store. Their titles score 0.529 under the plugin's
  // own similarity(), yet the old novelty scorer rated them 1.0 and 0.47.
  const a = {
    title: 'AGUSTUS 物流回填幂等应用脚本（dry-run + apply）',
    goal: '读取 KINO/MNN 的 Excel，筛选 STATUS 为 T/K 或 K 且尚未出现在有效 logistik_detail（有关联发票且非 batal）的行；对 T/K 中 tipeBayar=tunai 且 nominal=lunas 的行生成 tagihan，K 仅生成 kirim 记录。',
  }
  const b = {
    title: 'AGUSTUS 物流回填幂等脚本：基于 (provider, faktur, sequence) 唯一约束实现 dry-run + apply',
    goal: '编写幂等回填脚本：dry-run 输出待回填记录、apply 执行插入且重复运行不产生重复发票关联；对既有 batch 校验 tagihan 仅对 status T/K、tipeBayar=tunai、nominal lunas 创建。',
  }
  const { kept, dropped } = dedupeProposals([b], [a])
  assert.equal(dropped.length, 1, 'a near-identical task must not be proposed again')
  assert.ok(dropped[0].similarity > CURRICULUM_DEDUPE_THRESHOLD)
  assert.equal(kept.length, 0)
}

// --- production work never enters the automatic path --------------------------------
{
  const production = {
    title: 'AGUSTUS 物流回填幂等应用脚本',
    goal: 'apply 执行插入到生产库，并重启 PID 54804 的在线服务',
  }
  assert.ok(requiresApproval(production), 'production signals must be detected')
  assert.equal(requiresApproval({ title: '给 SQL 分块写一个断言测试', goal: '本地跑 node --test' }), false)

  const s = store('safety')
  const task = s.insertCurriculumTask({ ...production, difficulty: 6, scope: '' })
  assert.equal(task.requiresApproval, true)
  // 未填该字段 = 需要批准（而不是可以自动执行）：忘记填不该等于获得执行权限
  assert.equal(s.insertCurriculumTask({ title: '忘了填', goal: 'x', difficulty: 3 }).requiresApproval, true)
  assert.equal(s.insertCurriculumTask({ title: '显式本地', goal: 'x', difficulty: 3, requiresApproval: false }).requiresApproval, false)
  s.insertScaffold({ taskId: task.id, ...GOOD_SCAFFOLD })
  const shell = fakeShell()
  const auto = await runExercise(s, task, s.getScaffold(task.id), shell)
  assert.equal(auto.ok, false)
  assert.equal(auto.reason, 'requires-approval')
  assert.equal(shell.seen.length, 0, 'the host shell must never be reached for a production task')
  assert.equal(s.listRollouts(task.id).length, 0, 'a refused run is not evidence')
  // An explicit request is the approval.
  const explicit = await runExercise(s, task, s.getScaffold(task.id), shell, { explicit: true })
  assert.equal(explicit.ok, true)
  assert.equal(shell.seen.length, 2)
  s.close()
}

// --- without the host sandbox there is no execution ---------------------------------
{
  const s = store('noshell')
  const task = s.insertCurriculumTask({ title: '本地练习', goal: '跑检查', difficulty: 4, requiresApproval: false })
  s.insertScaffold({ taskId: task.id, ...GOOD_SCAFFOLD })
  for (const absent of [undefined, null, {}]) {
    const r = await runExercise(s, task, s.getScaffold(task.id), absent)
    assert.equal(r.reason, 'no-shell-service', 'no sandbox service must mean no execution, stated plainly')
  }
  // Refusing is not the same as failing, and it must not look like "the round never ran":
  // one blocked rollout records the missing service, without touching score or retirement.
  const statusBefore = s.getCurriculumTask(task.id).status
  const blocked = s.listRollouts(task.id)
  assert.equal(blocked.length, 1, 'one blocked rollout, not one per attempt')
  assert.equal(blocked[0].kind, 'blocked')
  assert.equal(blocked[0].output, 'no-shell-service')
  assert.equal(s.getCurriculumTask(task.id).score, 0, 'a blocked attempt is not evidence of success')
  assert.equal(s.getCurriculumTask(task.id).status, statusBefore, 'and it leaves the task status untouched')
  assert.equal(taskScore(blocked, 5), 0, 'blocked rollouts are filtered out of the score')
  assert.equal(shouldRetire(blocked), false)
  s.close()
}

// --- the host returns collected-output objects, and a policy denial is not a failure ---
{
  const s = store('real-output')
  const task = s.insertCurriculumTask({ title: '真实输出', goal: 'x', difficulty: 5, requiresApproval: false, status: 'ready' })
  s.insertScaffold({ taskId: task.id, ...GOOD_SCAFFOLD })
  const collected = (text) => ({ text, truncated: false })

  // Production wrote a literal `[object Object]` into its first evidence row: the host's
  // ShellRunResult.stdout is {text, truncated, spillPath}, not a string, and the failure
  // message lives on stderr where nothing was reading.
  const failing = {
    resolve: (r) => ({ ...r }),
    run: async () => ({ exitCode: 1, stdout: collected(''), stderr: collected('第 3 行：找不到 dist') }),
  }
  const failed = await runExercise(s, task, s.getScaffold(task.id), failing)
  assert.equal(failed.ok, false)
  const evidence = s.listRollouts(task.id)[0].output
  assert.equal(evidence.includes('[object Object]'), false, 'collected output must be flattened to text')
  assert.match(evidence, /exit=1/)
  assert.match(evidence, /找不到 dist/, 'a failure message arrives on stderr and must be kept in the evidence')

  // Two sandbox denials would otherwise retire a perfectly good exercise.
  const denying = {
    resolve: (r) => ({ ...r }),
    run: async () => ({ exitCode: 1, stdout: collected(''), stderr: collected('denied'), sandbox: { mode: 'read-only', denied: true } }),
  }
  const before = s.listRollouts(task.id).filter((r) => r.kind === 'local').length
  const denied = await runExercise(s, task, s.getScaffold(task.id), denying)
  assert.equal(denied.reason, 'sandbox-denied')
  assert.equal(s.listRollouts(task.id).filter((r) => r.kind === 'local').length, before, 'a denial writes no local rollout')
  assert.ok(s.listRollouts(task.id).some((r) => r.kind === 'blocked' && r.output.startsWith('sandbox-denied:')))
  await runExercise(s, task, s.getScaffold(task.id), denying)
  assert.equal(s.listRollouts(task.id).filter((r) => r.kind === 'blocked').length, 1, 'one blocked row per reason')
  assert.equal(s.getCurriculumTask(task.id).status, 'ready', 'a denied attempt does not retire the exercise')
  assert.equal(shouldRetire(s.listRollouts(task.id)), false)
  s.close()
}

// --- a score requires evidence; two failures retire the task ------------------------
{
  assert.equal(MIN_ROLLOUTS_FOR_SCORE, 2)
  assert.equal(taskScore([], 8), 0)
  assert.equal(taskScore([{ success: true, kind: 'local' }], 8), 0, 'one run is not a success rate')
  assert.ok(wilsonLower(1, 1) < 1, '1/1 must not read as a certainty')
  assert.ok(taskScore([{ success: true, kind: 'local' }, { success: true, kind: 'local' }], 8) > 0)
  assert.equal(
    taskScore([{ success: true, kind: 'blocked' }, { success: true, kind: 'blocked' }], 8),
    0,
    'a run that never happened is not evidence',
  )
  assert.ok(taskScore([{ success: true, kind: 'local' }, { success: true, kind: 'local' }], 9) >
    taskScore([{ success: true, kind: 'local' }, { success: true, kind: 'local' }], 3), 'harder tasks score higher')

  assert.equal(shouldRetire([]), false)
  assert.equal(shouldRetire([{ success: false, kind: 'local' }]), false, 'one failure is not a pattern')
  assert.equal(shouldRetire([{ success: false, kind: 'local' }, { success: false, kind: 'local' }]), true)
  assert.equal(shouldRetire([{ success: false, kind: 'local' }, { success: true, kind: 'local' }]), false)

  const s = store('retire')
  const task = s.insertCurriculumTask({ title: '本地练习', goal: '跑检查', difficulty: 4, requiresApproval: false })
  s.insertScaffold({ taskId: task.id, ...GOOD_SCAFFOLD })
  const failing = fakeShell(() => true)
  const first = await runExercise(s, task, s.getScaffold(task.id), failing)
  assert.equal(first.ok, false)
  assert.equal(s.getCurriculumTask(task.id).status, 'ready', 'still retryable after one failure')
  await runExercise(s, task, s.getScaffold(task.id), failing)
  assert.equal(s.getCurriculumTask(task.id).status, 'retired', 'two consecutive failures retire it')
  const after = await runExercise(s, task, s.getScaffold(task.id), failing)
  assert.equal(after.reason, 'status-retired', 'a retired task is not attempted again')
  s.close()
}

// --- a verified exercise is distilled into memory + the M17 ledger ------------------
{
  const s = store('distill')
  const task = s.insertCurriculumTask({ title: '给 SQL 分块写断言测试', goal: '本地验证分块边界', difficulty: 7, scope: '/w/b', requiresApproval: false })
  s.insertScaffold({ taskId: task.id, ...GOOD_SCAFFOLD })
  const run = await runExercise(s, task, s.getScaffold(task.id), fakeShell())
  assert.equal(run.ok, true)
  const solved = s.getCurriculumTask(task.id)
  assert.equal(solved.status, 'solved')
  assert.equal(solved.score, 0, 'one run is not a success rate, so the score stays 0')
  await runExercise(s, task, s.getScaffold(task.id), fakeShell())
  assert.ok(s.getCurriculumTask(task.id).score > 0, 'the second run makes the score real')
  const latest = s.listRollouts(task.id).at(-1)

  const distilled = distillExercise(s, s.getCurriculumTask(task.id), latest, s.getScaffold(task.id))
  assert.ok(distilled.memoryId && distilled.revisionId)
  const revision = s.getRevision(distilled.revisionId)
  assert.equal(revision.gate, 'curriculum')
  assert.equal(revision.gateResult, 'pass')
  assert.equal(revision.gateRef, latest.id, 'the ledger entry points at the evidence that produced it')
  assert.deepEqual(revision.evidenceIds, [distilled.memoryId])
  assert.match(revision.validationScope, /node check\.mjs/)
  assert.equal(revision.effectAfter, null, 'the effect is left unmeasured, not assumed')
  const memory = s.getMemory(distilled.memoryId)
  assert.match(memory.content, /已验证练习/)
  assert.equal(memory.scope, '/w/b', 'distilled knowledge keeps the scope of the lesson it came from')

  assert.equal(s.getCurriculumTask(task.id).distilledRevision, distilled.revisionId)
  assert.equal(distillExercise(s, s.getCurriculumTask(task.id), latest, s.getScaffold(task.id)).reason, 'already-distilled')
  assert.equal(distillExercise(s, task, { ...latest, success: false }, s.getScaffold(task.id)).reason, 'rollout-not-successful')
  s.close()
}

// --- archived history stays as a record but leaves the queue ------------------------
{
  const s = store('archive')
  const kept = s.insertCurriculumTask({ title: 'a', goal: 'x', difficulty: 5, requiresApproval: false })
  s.insertCurriculumTask({ title: 'b', goal: 'y', difficulty: 5 })
  const n = archiveTasks(s, [kept.id])
  assert.equal(n, 1)
  assert.equal(s.getCurriculumTask(kept.id).status, 'archived')
  assert.equal(s.listCurriculumTasks({ limit: 10 }).length, 2, 'archiving keeps the row')
  const rest = archiveTasks(s)
  assert.equal(rest, 1, 'the remaining task is archived by the bulk form')
  const archived = s.getCurriculumTask(kept.id)
  const refused = await runExercise(s, archived, { ...GOOD_SCAFFOLD }, fakeShell())
  assert.equal(refused.reason, 'status-archived', 'archived history is never executed')
  s.close()
}

// --- the proposal itself is deterministic -------------------------------------------
{
  const memory = { id: 'm1', content: '必须分批执行 SQL IN 查询', trials: 4, score: 0.2, scope: '/w/c' }
  assert.deepEqual(buildProposal(memory), buildProposal(memory), 'same evidence, same task')
  assert.equal(buildProposal(memory).scope, '/w/c')
}

// --- settings apply at load, not only on the next commit --------------------------
{
  // `watch` fires on change only — it never replays the initial value — and the plugin
  // reads its runtime config from the cordis base, not from `scope.get()`. Left at that,
  // a value written to settings.yaml stays unread until some unrelated settings write
  // happens to carry it in: the switch looks enabled and does nothing.
  const held = { enabled: false, autoRun: false, timeoutMs: 30_000 }
  const base = { evolve: { curriculum: held }, review: { enabled: false } }
  mergeRuntimeConfig(base, { evolve: { curriculum: { enabled: true, autoRun: true } } })
  assert.equal(base.evolve.curriculum.enabled, true)
  assert.equal(held.enabled, true, 'the object captured at load must be updated in place, not replaced')
  assert.equal(held.timeoutMs, 30_000, 'untouched fields survive the merge')

  const originalInterval = globalThis.setInterval
  globalThis.setInterval = () => ({ unref() {} })
  try {
    const dir = tmp('load')
    const effective = Config({
      storageRoot: dir,
      evolve: { curriculum: { enabled: true, autoRun: true, maxProposals: 7 } },
    })
    const ctx = {
      // The settings document the user wrote: curriculum ON, while the plugin's own
      // cordis base still says OFF. The load path must honour the document.
      settings: { register: () => ({ get: () => effective, watch: () => () => {} }) },
      get: (n) => (n === 'commands' ? { register: () => ({ dispose() {} }) } : undefined),
      llm: { stream: async function* () { throw new Error('no model call expected') } },
      on: () => () => {},
      effect: () => () => {},
      tools: { register: () => ({ dispose() {} }) },
      sessions: {}, sessionQuery: {}, schedule: {}, systemPrompt: {},
      logger: { info() {}, warn() {}, debug() {} },
      commands: { register: () => ({ dispose() {} }) },
    }
    const userConfig = Config({ storageRoot: dir, evolve: { curriculum: { enabled: false } } })
    const result = apply(ctx, userConfig)
    if (result instanceof Promise)
      await result
    assert.equal(userConfig.evolve.curriculum.enabled, true, 'settings.yaml wins over the cordis base at load')
    assert.equal(userConfig.evolve.curriculum.autoRun, true)
    assert.equal(userConfig.evolve.curriculum.maxProposals, 7)
  }
  finally {
    globalThis.setInterval = originalInterval
  }
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log('dsh-self-improved: revision 7 curriculum check passed')
