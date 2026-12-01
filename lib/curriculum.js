/**
 * M20 自我课程（self-curriculum）：把自己反复失败的那条教训变成一道带检查的练习题。
 *
 * 三张表（curriculum_tasks / scaffolds / rollouts）在库里已经存在但没有任何代码读它，
 * 而且唯一的 rollout 是 `kind=manual` / `output="marked solved"` / `duration_ms=0`——
 * 没有执行，只有人工标记。这一版补的是**闭环**，同时补上当初缺的两道闸：
 *
 * 1. **提议来自证据**：从 `getStrugglingMemories` 取"有证据但成功率低"的经验，
 *    不凭空出题（凭空出题正是当年 31 条任务的来源）。提议是确定性计算，不调用模型。
 * 2. **去重走已有机制**：用 M10/M11 的同一份 `similarity()` 拦掉近似重复的提议。
 *    当年的生成器给两条几乎相同的回填任务打了 1.0 和 0.47 的 novelty——它从没用过插件自己的去重。
 * 3. **验证必须能执行**：`verification` 里必须有一条可跑的命令，否则在脚手架阶段就拒绝。
 *    没有可执行的检查，`success` 只能靠人填，而"人填"的终点就是那条 `marked solved`。
 * 4. **生产任务永不自动执行**：命中生产信号的任务 `requires_approval=1`，只有显式命令才能跑。
 * 5. **蒸馏接进 M17 台账**：验证通过的练习写一条记忆 + 一条带 gate 结果的修订，
 *    于是课程产物和其它变更走同一套审计。
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { similarity } from "./storage.js";

/** 任务状态。`archived` 是给历史数据用的：留着当记录，但不再进入执行队列。 */
export const TASK_STATUSES = ["proposed", "ready", "solved", "retired", "archived"];
/** rollout 达到这个数量之前 score 恒为 0——把"从未验证"和"分数很低"分开。 */
export const MIN_ROLLOUTS_FOR_SCORE = 2;
/** 连续失败这么多次就退役，不再重试（无限重试不是练习，是噪音）。 */
export const RETIRE_AFTER_FAILURES = 2;
/** 提议去重阈值：与 M16 的簇阈值一致，因为这里判的正是同一件事。 */
export const CURRICULUM_DEDUPE_THRESHOLD = 0.45;
/**
 * 生产信号。命中就不许自动执行——误判的代价只是少自动跑一道练习，
 * 反向误判的代价是在用户的生产系统上跑模型写的命令。
 */
export const PRODUCTION_SIGNAL_RE = /(restart|重启|\bapply\b|回填|生产|production|deploy|部署|push\s*(?:to\s*)?main|推送\s*main|在线服务|live\s+service|PID\s*\d+)/i;
/** 可执行的验证命令只能以这些程序开头。 */
const RUNNER_RE = /^(?:node|python3?|npm|npx|pnpm|bash|sh|grep|diff|test|awk|sed|jq|wc|head|tail|find|ls)\b/;
const COMMAND_SPAN_RE = /`([^`\n]+)`/g;

/**
 * 从验证文本里抽出可执行的命令。
 *
 * 接受两种写法：反引号包裹的命令，以及行首（可带列表符号）就是命令的行。
 * 只认白名单里的程序名——`verification` 是模型写的文本，而这个文本最终会被执行。
 *
 * @param text - 脚手架的 verification 字段。
 * @returns 去重后的命令列表，可能为空。
 */
export function verificationCommands(text) {
    const out = [];
    for (const m of String(text ?? '').matchAll(COMMAND_SPAN_RE)) {
        const cmd = m[1].trim();
        if (RUNNER_RE.test(cmd))
            out.push(cmd);
    }
    for (const line of String(text ?? '').split('\n')) {
        const cmd = line.replace(/^\s*(?:\d+[.、)]|[-*])\s*/, '').trim();
        if (RUNNER_RE.test(cmd))
            out.push(cmd);
    }
    return [...new Set(out)];
}
/**
 * @param text - 脚手架的 verification 字段。
 * @returns 验证是否至少包含一条可执行的命令。
 */
export function hasExecutableVerification(text) {
    return verificationCommands(text).length > 0;
}
/**
 * @param task - 任务（title/goal 任一命中即算）。
 * @returns 命中的生产信号词，空数组表示可以自动执行。
 */
export function productionSignals(task) {
    const text = `${task?.title ?? ''} ${task?.goal ?? ''}`;
    const m = PRODUCTION_SIGNAL_RE.exec(text);
    return m ? [m[1]] : [];
}
/**
 * @param task - 任务。
 * @returns 这条任务是否必须显式批准才能执行。
 */
export function requiresApproval(task) {
    return productionSignals(task).length > 0;
}
/**
 * 脚手架闸门：结构完整 **且** 验证可执行。
 *
 * @param scaffold - `{steps, tools, verification, successCriteria}`。
 * @returns `{ok, reasons}`；`reasons` 说明拒绝原因，便于在命令输出里讲清楚。
 */
export function validateScaffold(scaffold) {
    const reasons = [];
    const steps = Array.isArray(scaffold?.steps) ? scaffold.steps.filter((s) => String(s ?? '').trim()) : [];
    if (steps.length === 0)
        reasons.push('steps 为空');
    if (!String(scaffold?.verification ?? '').trim())
        reasons.push('缺少 verification');
    else if (!hasExecutableVerification(scaffold.verification))
        reasons.push('verification 里没有可执行的命令（无法机器判定，只能靠人填）');
    const criteria = Array.isArray(scaffold?.successCriteria) ? scaffold.successCriteria.filter((s) => String(s ?? '').trim()) : [];
    if (criteria.length === 0)
        reasons.push('success_criteria 为空');
    return { ok: reasons.length === 0, reasons };
}
/**
 * Wilson 下界：小样本的成功率不能当成功率用（1/1 不等于 100%）。
 *
 * @param successes - 成功次数。
 * @param trials - 总次数。
 * @param z - 置信水平对应的 z 值，默认 95%。
 * @returns 成功率下界，0..1。
 */
export function wilsonLower(successes, trials, z = 1.96) {
    if (trials <= 0)
        return 0;
    const p = successes / trials;
    const denom = 1 + (z * z) / trials;
    const centre = p + (z * z) / (2 * trials);
    const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * trials)) / trials);
    return Math.max(0, (centre - margin) / denom);
}
/**
 * 分数只来自 rollout 结果，不来自模型自评。
 *
 * `blocked` 的 rollout 不算证据（没跑成不等于失败）。
 * 不足 MIN_ROLLOUTS_FOR_SCORE 次时返回 0——这正是历史数据里 30 条 score=0 的含义。
 *
 * @param rollouts - 该任务的 rollout 列表。
 * @param difficulty - 任务难度 1..10，越难的任务同样的成功率得分越高。
 * @returns 0..10 的分数。
 */
export function taskScore(rollouts, difficulty) {
    const decided = (rollouts ?? []).filter((r) => r.kind !== 'blocked');
    if (decided.length < MIN_ROLLOUTS_FOR_SCORE)
        return 0;
    const successes = decided.filter((r) => r.success).length;
    return wilsonLower(successes, decided.length) * Math.min(10, Math.max(1, Number(difficulty) || 5));
}
/**
 * @param rollouts - 该任务的 rollout 列表。
 * @returns 最近 RETIRE_AFTER_FAILURES 次是否连续失败。
 */
export function shouldRetire(rollouts) {
    const decided = (rollouts ?? []).filter((r) => r.kind !== 'blocked');
    if (decided.length < RETIRE_AFTER_FAILURES)
        return false;
    return decided.slice(-RETIRE_AFTER_FAILURES).every((r) => !r.success);
}
/**
 * 把"有证据但没生效"的经验变成一条提议。
 *
 * 不调用模型：提议是确定性计算，所以同样的记忆总会得到同样的任务，
 * 而且这个函数可以被测试直接钉住。
 *
 * @param memory - `getStrugglingMemories` 返回的记忆记录。
 * @returns 任务草稿（尚未落库）。
 */
export function buildProposal(memory) {
    const gist = String(memory.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const trials = Number(memory.trials) || 0;
    const score = Number(memory.score) || 0;
    const failures = failuresOf(memory);
    return {
        title: `练习：让这条经验真正生效（${gist}）`,
        goal: `${String(memory.content ?? '').trim()}\n\n背景：这条经验已带着 ${failures} 次失败记录（共验证 ${trials} 次，成功率 ${(score * 100).toFixed(0)}%）。`
            + `练习目标：构造一个最小场景，用一条可执行的检查证明它在正确条件下确实成立；如果被证伪，就修正它的措辞或适用范围。`,
        // 难度只由失败次数决定：线上库实测 score 全部 ≥ 0.857，拿 score 当区分度是自欺。
        difficulty: Math.min(10, Math.max(3, 3 + failures)),
        rationale: `memory:${memory.id}（trials=${trials}, failures=${failures}）`,
        scope: String(memory.scope ?? ''),
        source: 'auto',
        evidenceMemoryId: memory.id,
    };
}
/**
 * 一条记忆记录了多少次失败。
 *
 * @param memory - 记忆记录（含 trials/score）。
 * @returns 失败次数（四舍五入到整数）。
 */
export function failuresOf(memory) {
    const trials = Number(memory?.trials) || 0;
    const score = Number(memory?.score) || 0;
    return Math.max(0, Math.round(trials * (1 - score)));
}
/**
 * 提议去重：与已有任务、以及同批已保留的提议比较，超过阈值就丢弃。
 *
 * @param drafts - 待入库的提议。
 * @param existing - 已有任务（含 title/goal）。
 * @param threshold - Jaccard 阈值。
 * @returns `{kept, dropped}`；`dropped` 带上与谁相似、相似度多少。
 */
export function taskSimilarity(a, b) {
    return Math.max(similarity(String(a.title ?? ''), String(b.title ?? '')), similarity(String(a.goal ?? ''), String(b.goal ?? '')));
}
/**
 * 提议去重：与已有任务、以及同批已保留的提议比较，超过阈值就丢弃。
 *
 * 按字段分别比较取最大值，而不是比较 `title + goal` 的拼接：拼接会把共享的标题
 * 稀释在措辞不同的 goal 里。库里那两条几乎相同的回填任务就是这种情况——
 * 标题相似度 0.529（超过阈值），拼接后却掉到 0.38（低于阈值），于是重复被放行。
 * 两个任务只要有**任何**一个字段近乎相同，就是同一道练习。
 *
 * @param drafts - 待入库的提议。
 * @param existing - 已有任务（含 title/goal）。
 * @param threshold - Jaccard 阈值。
 * @returns `{kept, dropped}`；`dropped` 带上与谁相似、相似度多少。
 */
export function dedupeProposals(drafts, existing = [], threshold = CURRICULUM_DEDUPE_THRESHOLD) {
    const kept = [];
    const dropped = [];
    const pool = existing.map((t) => ({ title: t.title, goal: t.goal, id: t.id }));
    for (const draft of drafts) {
        let worst = null;
        for (const other of pool) {
            const sim = taskSimilarity(draft, other);
            if (!worst || sim > worst.sim)
                worst = { sim, other };
        }
        if (worst && worst.sim > threshold) {
            dropped.push({ draft, similarTo: worst.other.id ?? worst.other.title, similarity: worst.sim });
            continue;
        }
        kept.push(draft);
        pool.push({ title: draft.title, goal: draft.goal, id: draft.title });
    }
    return { kept, dropped };
}
/**
 * 提议并落库：取几条"没生效的经验"，去重后写成 `proposed` 任务。
 *
 * @param store - MemoryStore。
 * @param options - `{limit, minTrials, maxScore}`。
 * @returns `{created, dropped, candidates}`。
 */
export function proposeFromStruggling(store, options = {}) {
    const existing = store.listCurriculumTasks({ limit: 500 }).filter((t) => t.status !== 'archived');
    // 背压：练习队列不该比能处理的量长得快。没有这一条，544 条候选 × 每轮 2 条
    // 会在一天里堆出上百道没人做的题——那正是被归档的 31 条历史任务的成因。
    const open = existing.filter((t) => t.status === 'proposed' || t.status === 'ready');
    const maxOpen = options.maxOpenTasks ?? 5;
    if (open.length >= maxOpen)
        return { created: [], dropped: [], candidates: 0, skipped: `open=${open.length}>=${maxOpen}` };
    const room = Math.min(options.limit ?? 5, maxOpen - open.length);
    const memories = store.getStrugglingMemories(room, options.minTrials ?? 3, options.minFailures ?? 2);
    if (memories.length === 0)
        return { created: [], dropped: [], candidates: 0 };
    const drafts = memories.map(buildProposal);
    const { kept, dropped } = dedupeProposals(drafts, existing);
    const created = kept.map((draft) => store.insertCurriculumTask({
        title: draft.title,
        goal: draft.goal,
        difficulty: draft.difficulty,
        rationale: draft.rationale,
        scope: draft.scope,
        source: draft.source,
        requiresApproval: requiresApproval(draft),
    }));
    return { created, dropped, candidates: memories.length };
}
/**
 * 执行一道练习：用宿主 `ctx.shell` 在任务自己的临时目录里跑验证命令。
 *
 * 为什么必须走 `ctx.shell` 而不是 `child_process`：插件进程带着宿主权限，
 * 自己 spawn 等于绕过沙箱；`ctx.shell` 的 `resolve()` 会套用宿主的沙箱策略与上限。
 * 拿不到这个服务就**不执行**——没跑成要如实返回原因，而不是退化成"看起来没人反对"。
 *
 * @param store - MemoryStore。
 * @param task - 任务记录。
 * @param scaffold - 脚手架记录。
 * @param shell - `ctx.shell`（可选）。
 * @param options - `{explicit, timeoutMs}`；`explicit=true` 表示用户显式要求执行，可越过 requires_approval。
 * @returns `{ok, reason, rollout, commands}`。
 */
/**
 * 把一个输出流摊平成文本。
 *
 * 宿主的 `ShellRunResult.stdout` 是 `{ text, truncated, spillPath }` 而不是字符串——
 * 直接插值会往证据里写一行 `[object Object]`（生产库里第一次执行留下的就是这行）。
 * 字符串输入仍然接受：测试用的假 shell 返回字符串。截断提示与官方 render 一致。
 *
 * @param stream - stdout/stderr 流（对象或字符串）。
 * @returns 可直接写进 rollout 的文本。
 */
function outputText(stream) {
    if (stream == null)
        return '';
    if (typeof stream === 'string')
        return stream;
    const text = typeof stream.text === 'string' ? stream.text : '';
    if (!stream.truncated)
        return text;
    return `${text}\n[output truncated; full output: ${stream.spillPath ?? '(unavailable)'}]`;
}
/**
 * 记一次"没能执行"。
 *
 * 沙箱不可用、策略拒绝都不是"这条经验错了"的证据，所以记成 `blocked`：它不参与
 * score、不触发退役。同一个原因只记一次，否则每个维护轮都会堆一行。
 *
 * @param store - 记忆库。
 * @param taskId - 练习任务 id。
 * @param reason - 未能执行的原因（同时作为去重键）。
 * @returns 是否新写入了一行。
 */
function recordBlocked(store, taskId, reason) {
    const seen = store.listRollouts(taskId).some((r) => r.kind === 'blocked' && r.output === reason);
    if (seen)
        return false;
    store.insertRollout({ taskId, kind: 'blocked', success: false, output: reason, durationMs: 0 });
    return true;
}
export async function runExercise(store, task, scaffold, shell, options = {}) {
    // 以库里的状态为准，不用调用方手里的那份快照：调用方拿到任务之后可能已经过了两轮，
    // 一个陈旧的副本会让"已退役"或"需要批准"的任务照样跑起来。
    const current = store.getCurriculumTask(task?.id) ?? task;
    if (!current)
        return { ok: false, reason: 'unknown-task' };
    if (current.status === 'archived' || current.status === 'retired')
        return { ok: false, reason: `status-${current.status}` };
    if (current.requiresApproval && !options.explicit)
        return { ok: false, reason: 'requires-approval' };
    const validation = validateScaffold(scaffold);
    if (!validation.ok)
        return { ok: false, reason: `scaffold-invalid: ${validation.reasons.join('; ')}` };
    if (typeof shell?.resolve !== 'function' || typeof shell?.run !== 'function') {
        // 拿不到 sandbox 服务时任务会一直停在 ready，跟"这一轮维护根本没跑"长得
        // 一模一样，而这两件事的处置完全不同——所以留一行 blocked 作为证据。
        recordBlocked(store, current.id, 'no-shell-service');
        return { ok: false, reason: 'no-shell-service' };
    }
    const commands = verificationCommands(scaffold.verification);
    const timeoutMs = options.timeoutMs ?? 30_000;
    const workdir = join(store.dir, 'curriculum', current.id);
    mkdirSync(workdir, { recursive: true });
    const log = [];
    let success = true;
    const started = Date.now();
    let blockedReason;
    for (const command of commands) {
        try {
            const spec = shell.resolve({ command, workdir, timeoutMs, signal: AbortSignal.timeout(timeoutMs + 5_000) });
            const result = await shell.run(spec);
            const stdout = outputText(result?.stdout);
            const stderr = outputText(result?.stderr);
            // 策略拒绝与沙箱自身故障不是"这条经验错了"：记 blocked 并立刻停下。
            // 否则两次拒绝就会让 shouldRetire 把一道好题判退役。
            if (result?.sandbox?.denied || result?.sandbox?.runnerFailed) {
                blockedReason = result.sandbox.denied ? `sandbox-denied:${command}` : `sandbox-runner-failed:${command}`;
                log.push(`$ ${command}\n[sandbox] ${blockedReason}${stderr ? `\n[stderr]\n${stderr}` : ''}`);
                break;
            }
            log.push(`$ ${command}\nexit=${result?.exitCode}\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.slice(0, 2000));
            if (result?.exitCode !== 0) {
                success = false;
                break;
            }
        }
        catch (e) {
            // 基础设施失败（不是非零退出）也算这次练习没通过，但原因要写进 rollout：
            // 一个吞掉异常的 catch 会让"命令炸了"和"命令说不对"长得一模一样。
            log.push(`$ ${command}\nerror=${String(e)}`);
            success = false;
            break;
        }
    }
    if (blockedReason) {
        recordBlocked(store, current.id, blockedReason);
        return { ok: false, reason: 'sandbox-denied', commands };
    }
    const rollout = store.insertRollout({
        taskId: current.id,
        kind: 'local',
        success,
        output: log.join('\n---\n'),
        durationMs: Date.now() - started,
    });
    const rollouts = store.listRollouts(current.id);
    store.updateCurriculumTask(current.id, {
        score: taskScore(rollouts, current.difficulty),
        status: shouldRetire(rollouts) ? 'retired' : success ? 'solved' : 'ready',
        solvedAt: success ? Date.now() : current.solvedAt,
    });
    return { ok: success, reason: success ? 'passed' : 'verification-failed', rollout, commands };
}
/**
 * 蒸馏：验证通过的练习变成一条记忆 + 一条 M17 修订。
 *
 * 修订的三条腿都填：motivation 指向产生它的证据（rollout 的命令与退出码），
 * validation_scope 说明验证到了什么，effect_metric 记下**基线**并把效果留空——
 * 修完就说自己有效果，是这份台账最该防的事。
 *
 * @param store - MemoryStore。
 * @param task - 任务记录。
 * @param rollout - 通过的那次 rollout。
 * @param scaffold - 脚手架记录。
 * @returns `{memoryId, revisionId}` 或 `{reason}`。
 */
export function distillExercise(store, task, rollout, scaffold) {
    if (!rollout?.success)
        return { reason: 'rollout-not-successful' };
    // 同样以库里的状态为准：调用方手上的副本可能还不知道这条练习已经蒸馏过了，
    // 那会写出第二条一模一样的记忆和修订。
    const current = store.getCurriculumTask(task?.id) ?? task;
    if (!current)
        return { reason: 'unknown-task' };
    if (current.distilledRevision)
        return { reason: 'already-distilled', revisionId: current.distilledRevision };
    const memory = store.insertMemory({
        kind: 'instruction',
        content: `【已验证练习】${current.title}\n${current.goal}\n验证方式：${scaffold.verification}`,
        importance: Math.min(10, Math.max(1, current.difficulty)),
        scope: current.scope,
        sourceSession: 'curriculum',
    });
    const memoryId = String(memory?.id ?? memory?.new_id ?? '');
    const revision = store.insertRevision({
        title: `课程练习：${current.title}`,
        summary: `由自我课程提出的练习经过可执行验证后保留：${scaffold.successCriteria.join('；')}`,
        motivation: `练习任务 ${current.id} 来自 ${current.rationale}；验证通过的命令记录在 rollout ${rollout.id}`,
        evidenceIds: memoryId ? [memoryId] : [],
        gate: 'curriculum',
        gateRef: rollout.id,
        gateResult: 'pass',
        validationScope: `在隔离目录执行：${verificationCommands(scaffold.verification).join(' && ')}（exit=0，耗时 ${rollout.durationMs}ms）`,
        uncertainty: '验证只覆盖脚手架里写出的检查；检查之外的收益没有被测量。',
        cost: `一次练习执行（${rollout.durationMs}ms）`,
        effectMetric: '同一失败模式的出现次数',
        effectBefore: null,
        effectAfter: null,
    });
    store.updateCurriculumTask(current.id, {
        distilledAt: Date.now(),
        distilledRevision: revision.id,
        status: 'solved',
    });
    return { memoryId, revisionId: revision.id };
}
/**
 * 归档历史任务：留着当记录，但不再进入执行队列。
 *
 * @param store - MemoryStore。
 * @param taskIds - 要归档的任务 id；省略则归档所有非 archived 任务。
 * @returns 归档条数。
 */
export function archiveTasks(store, taskIds) {
    const run = () => {
        const ids = taskIds ?? store.listCurriculumTasks({ limit: 1000 }).filter((t) => t.status !== 'archived').map((t) => t.id);
        let n = 0;
        for (const id of ids) {
            const updated = store.updateCurriculumTask(id, { status: 'archived' });
            if (updated?.status === 'archived')
                n += 1;
        }
        return n;
    };
    return typeof store.withTransaction === 'function' ? store.withTransaction(run) : run();
}
/** 生成一个任务 id 供调用方预分配（测试与命令共用）。 */
export function newTaskId() {
    return randomUUID();
}

/**
 * 在维护轮里跑一道就绪的本地练习：跑完就蒸馏。
 *
 * 只挑 `status='ready'`、`requires_approval=0`、且已经有脚手架的题——
 * 生产任务（requires_approval=1）不会出现在这里，这是 M20 的安全边界本身。
 *
 * @param store - MemoryStore。
 * @param shell - `ctx.shell`（可选）。
 * @param options - `{timeoutMs}`。
 * @returns 执行的详情，或 `{reason}`。
 */
export async function runNextReady(store, shell, options = {}) {
    const candidate = store
        .listCurriculumTasks({ status: 'ready', limit: 50 })
        .find((t) => !t.requiresApproval && store.getScaffold(t.id));
    if (!candidate)
        return { reason: 'no-ready-task' };
    const scaffold = store.getScaffold(candidate.id);
    const run = await runExercise(store, candidate, scaffold, shell, { timeoutMs: options.timeoutMs });
    if (run.ok)
        run.distilled = distillExercise(store, store.getCurriculumTask(candidate.id), run.rollout, scaffold);
    return { task: candidate, ...run };
}
