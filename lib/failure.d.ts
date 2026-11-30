import type { ConversationSliceRecord } from "./storage.js";
/** 出现次数达到该阈值才认为是"重复模式"而非偶发 */
export declare const MIN_OCCURRENCES = 3;
/** 一种「工具 + 错误」的重复失败模式 */
export interface FailurePattern {
    /** 工具名（tool/call 事件解析；无法解析时为 "unknown"） */
    tool: string;
    /** 错误名（来自 tool/result 的 error.name） */
    error: string;
    /** 错误码（来自 tool/result 的 error.code） */
    code: string;
    /** 出现次数 */
    count: number;
    /** 出现过的 step（去重升序，最多 20 个） */
    steps: number[];
    /** 首次出现的时间戳 */
    firstTs: number;
    /** 最近一次出现的时间戳 */
    lastTs: number;
}
/**
 * 聚合失败模式（仅统计带结构化 error 的 tool 切片），按出现次数降序。
 * @param slices 会话切片（含 toolName / step / error）
 */
export declare function aggregateFailures(slices: ConversationSliceRecord[]): FailurePattern[];
/**
 * 把失败模式渲染成一条经验陈述（只陈述观察到的重复事实，不臆断根因）。
 * @param pattern 失败模式
 */
export declare function describePattern(pattern: FailurePattern): string;
/**
 * 过滤出达到阈值的重复失败模式（偶发失败不构成经验）。
 * @param slices 会话切片
 * @param threshold 最少出现次数，默认 {@link MIN_OCCURRENCES}
 */
export declare function repeatedFailures(slices: ConversationSliceRecord[], threshold?: number): FailurePattern[];
