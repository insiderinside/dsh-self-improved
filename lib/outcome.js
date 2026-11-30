/**
 * L3 经验获取模块：把会话的执行结果（DSH 的 turn/end reason）变成记忆的证据。
 *
 * 对齐论文 §3.4 的 L3 循环：
 *   observe learner state → choose learning experience → acquire → update persistent state
 *   → reshape future experience
 *
 * 本模块只负责第一步（观察）：从事件流里取权威的成功/失败信号。
 * 后续步骤分布在 extract.js（归属来源会话）、evolve.js（成功过滤 + 隔离）、recall.js（证据参与排序）。
 *
 * 判定规则刻意保守——只有 `completed` 记为成功：
 *   completed                             → 成功
 *   error / blocked / aborted / max-tokens → 失败（含被中断与超限）
 * 未列出的 reason（插件可合并扩展 TurnEndReasonMap）同样记为失败：证据宁缺毋滥。
 */
/** 把 turn/end 的 reason 归一化为成功/失败；undefined 表示"非 turn/end 事件，无判定" */
export function outcomeOfEvent(event) {
    if (event?.type !== "turn/end")
        return undefined;
    const kind = event.data?.reason?.kind;
    return kind === "completed";
}
/**
 * 从会话事件快照里统计累计的 completed / failed turn 数。
 * 与 capture.js 一致，兼容 0.1.5（snapshotEvents）与 0.1.0（events）两种运行时。
 *
 * 返回累计值（而非增量）让上层写入幂等：flush 重复触发或进程重启后重放同一事件流，
 * 得到的是同一个计数。
 */
export function collectOutcome(session) {
    const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : session.events;
    if (!Array.isArray(events))
        return undefined;
    let completed = 0;
    let failed = 0;
    for (const event of events) {
        const ok = outcomeOfEvent(event);
        if (ok === undefined)
            continue;
        if (ok)
            completed++;
        else
            failed++;
    }
    if (completed === 0 && failed === 0)
        return undefined;
    return { completed, failed };
}
/**
 * 安装 L3 结果监听器：session/flush 时把本会话累计的 turn 结果写入记忆库。
 *
 * 为什么挂在 session/flush（而不是 turn/end）：turn/end 在回合边界触发，但 DSH 不在回合边界
 * 强制 flush；flush 是保证事件已落盘的屏障，且此时 turn/end 一定已进入事件流。
 *
 * @param onOutcome 结果入账后调用（可选，供测试与调试观察）
 */
export function installOutcomeCapture(ctx, store, controller, onOutcome) {
    ctx.on("session/flush", async (session) => {
        if (!controller.enabled())
            return;
        const counter = collectOutcome(session);
        if (!counter)
            return;
        const result = store.recordSessionOutcome(session.id, counter);
        onOutcome?.(session.id, counter, result);
    });
}
