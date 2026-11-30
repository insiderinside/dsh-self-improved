export interface OutcomeCaptureController {
    enabled(): boolean;
}
/** 把 turn/end 的 reason 归一化为成功/失败；undefined 表示"非 turn/end 事件，无判定" */
export declare function outcomeOfEvent(event: {
    type?: string;
    data?: {
        reason?: {
            kind?: string;
        };
    };
}): boolean | undefined;
/** 从会话事件快照里统计累计的 completed / failed turn 数（无 turn/end 时返回 undefined） */
export declare function collectOutcome(session: {
    snapshotEvents?: () => unknown[];
    events?: unknown[];
}): {
    completed: number;
    failed: number;
} | undefined;
/**
 * 安装 L3 结果监听器：session/flush 时把本会话累计的 turn 结果写入记忆库。
 * @param onOutcome 结果入账后调用（可选，供测试与调试观察）
 */
export declare function installOutcomeCapture(ctx: {
    on: (name: string, fn: (session: unknown) => unknown) => unknown;
}, store: {
    recordSessionOutcome: (sessionId: string, counter: {
        completed: number;
        failed: number;
    }) => unknown;
}, controller: OutcomeCaptureController, onOutcome?: (sessionId: string, counter: {
    completed: number;
    failed: number;
}, result: unknown) => void): void;
