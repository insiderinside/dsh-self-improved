/**
 * L4 失败归因模块：把"工具在什么位置、因为什么失败"聚合成可复用的经验。
 *
 * 对齐论文 §3.5（Fig. 7）的 L4 定位：L3 决定"学哪些经验"，L4 决定
 * "经验的哪些后果应当持久保留并影响后续任务"。本模块只做其中风险最低、
 * 证据最直接的一步——**失败归因**（Table 2 的 D1 执行/单测验证 + D4 修订类）：
 *
 *   tool/call(turn, step, name) + tool/result(error{name,code}) → 失败模式
 *
 * 与 L3 的区别：L3 的证据单位是"会话"，粒度太粗（一个会话里成功的 turn 也会
 * 被算进失败率）；L4 归因到**具体工具与具体步骤**，才可能形成
 * "在 X 场景下不要用 Y"这类可执行的经验。
 *
 * 刻意不做的事：不自动改写工具参数、不自动禁用工具、不修改 harness。
 * 那属于 HarnessDev 式的 Agent System Revision，需要 paired/held-out 评估
 * （论文 §3.5.3 "Selective Retention"）才能安全上线，本模块只产出证据与建议。
 */
/** 出现次数达到该阈值才认为是"重复模式"而非偶发 */
export const MIN_OCCURRENCES = 3;
/**
 * 从对话切片里聚合失败模式。
 *
 * 只统计带结构化 `error` 的 tool 切片——自然语言里的"失败了"不可靠，
 * 而 `error.name/code` 是 DSH 给出的失败事实。
 *
 * @param slices 会话切片（含 toolName / turn / step / error）
 * @returns 按出现次数降序的失败模式
 */
export function aggregateFailures(slices) {
    const patterns = new Map();
    for (const s of slices) {
        if (s.type !== "tool" || !s.error)
            continue;
        const key = `${s.toolName ?? "unknown"}\u0000${s.error.name}\u0000${s.error.code}`;
        const found = patterns.get(key);
        if (found) {
            found.count++;
            found.lastTs = s.ts;
            if (found.steps.size < 20)
                found.steps.add(s.step ?? -1);
            continue;
        }
        patterns.set(key, {
            tool: s.toolName ?? "unknown",
            error: s.error.name,
            code: s.error.code,
            count: 1,
            steps: new Set([s.step ?? -1]),
            firstTs: s.ts,
            lastTs: s.ts,
        });
    }
    return [...patterns.values()]
        .map((p) => ({
        tool: p.tool,
        error: p.error,
        code: p.code,
        count: p.count,
        steps: [...p.steps].filter((n) => n >= 0).sort((a, b) => a - b),
        firstTs: p.firstTs,
        lastTs: p.lastTs,
    }))
        .sort((a, b) => b.count - a.count || a.tool.localeCompare(b.tool));
}
/**
 * 把失败模式渲染成一条经验陈述。
 *
 * 只描述"观察到的重复失败"，不臆断根因：具体怎么改是后续（需要评估）的事，
 * 写成因果断言会让未经证实的结论进入长期记忆——论文 §3.5.4 的
 * "experience corruption" 正是这样发生的。
 */
export function describePattern(pattern) {
    const where = pattern.steps.length > 0 ? `（常见于 step ${pattern.steps.slice(0, 5).join("/")}）` : "";
    return `工具 ${pattern.tool} 反复以 ${pattern.error}/${pattern.code} 失败，累计 ${pattern.count} 次${where}；` +
        `在该错误出现时应先确认前置条件，而不是直接重试同一调用。`;
}
/**
 * 过滤出达到阈值的重复失败模式（偶发失败不构成经验）。
 * @param threshold 最少出现次数，默认 {@link MIN_OCCURRENCES}
 */
export function repeatedFailures(slices, threshold = MIN_OCCURRENCES) {
    return aggregateFailures(slices).filter((p) => p.count >= threshold);
}
