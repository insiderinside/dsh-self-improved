/**
 * L0 捕获模块（M1/M2）：把会话事件流归一化为提取管线输入切片（JSONL），
 * 在 session/flush 持久化屏障内落盘并标记提取队列水位。
 *
 * 设计对齐：docs/design/dsh-memory-plugin-design.md §4.3
 */
import type { Context } from "@deepseek-ai/cordis";
import type { MemoryStore } from "./storage.js";
export interface CaptureController {
    /** 当前是否启用（总开关 && capture 模块开关） */
    enabled(): boolean;
}
/**
 * 安装捕获监听器。
 * @param onCaptured 落盘并标记队列后调用；若返回 Promise 且被 await，会阻塞 flush（headless 收尾用）
 */
export declare function installCapture(ctx: Context, store: MemoryStore, controller: CaptureController, onCaptured?: () => void | Promise<unknown>): void;
//# sourceMappingURL=capture.d.ts.map