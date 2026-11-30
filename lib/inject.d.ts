/**
 * 召回注入模块（M3）：在 agent/pre-step 瀑布中，把相关记忆渲染成一条 user 消息
 * 追加进 decision.messages（官方注入正路，仿 dsh-time-context 范式）。
 *
 * 规则：
 * - 仅在 step 1 注入（对话开始前，对齐腾讯 Auto-Recall）；
 * - 按当前用户消息文本做去重缓存（同一消息不重复注入）；
 * - 检索超时/失败 → 跳过注入，绝不阻塞回合；
 * - 注入消息 source: { kind: "plugin", plugin: "dsh-self-improved", form: "snapshot" }（可回放、可审计）。
 */
import type { Context } from "@deepseek-ai/cordis";
import type { RecallService } from "./recall.js";
export interface InjectController {
    enabled(): boolean;
    maxHits: number;
    /** 注入块字符上限（防单次注入撑爆上下文） */
    maxChars?: number;
    debug?: boolean;
}
export declare function installRecallInjection(ctx: Context, recall: RecallService, controller: InjectController): void;
//# sourceMappingURL=inject.d.ts.map