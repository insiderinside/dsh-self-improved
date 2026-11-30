/**
 * CLI/文本命令（M5）：/memory 命令组（search / list / forget / correct / status）。
 * 处理器为纯函数，便于单元测试；installMemoryCommands 仅在宿主提供 commands 服务时注册。
 */
import type { Context } from "@deepseek-ai/cordis";
import type { MemoryStore } from "./storage.js";
export interface CommandOutcome {
    kind: "success" | "error";
    text: string;
}
/**
 * 记忆命令处理器（纯函数）。
 *
 * 末尾带 `--json` 时 text 输出 JSON（供设置页记忆浏览器解析）。
 * 除 `compact` 外全部同步返回；`compact` 需要等待合并结果，因此返回 Promise
 * （注册用的 handler 是 async，会正确等待）。
 */
export declare function handleMemoryCommand(store: MemoryStore, rawInput: string, opts?: {
    evolve?: () => Promise<Record<string, unknown>>;
    /** 积压清理（/memory compact）：合并已存在的近似重复，dryRun 时不调用模型 */
    compact?: (options: { dryRun: boolean; maxMerges: number }) => Promise<{
        clusters: number;
        merged: number;
        /** Collapsed clusters that needed a new row; the rest reused the better wording. */
        written: number;
        kept: number;
        retired: number;
        calls: number;
        /** Arbiter calls that failed outright, never counted as declines. */
        errors: number;
        dryRun: boolean;
        details: Array<{
            action: string;
            size: number;
            content?: string;
            preview?: string;
        }>;
    }>;
    /** 最近一次提取的统计（供 /memory status 展示去重效果） */
    stats?: () => {
        sessions: number;
        memories: number;
        skipped: number;
        arbitrated?: number;
        merged?: number;
        errors: number;
    } | null;
}): CommandOutcome | Promise<CommandOutcome>;
/** 记忆浏览器快照（设置页前端用；content 截断 + 数量上限控制体积） */
export declare function browserSnapshot(store: MemoryStore): Record<string, unknown>;
/** 列出技能仓库中的技能（名称 + 描述 + 适用场景 + 是否插件合成） */
export declare function listSkills(limit?: number): Array<{
    name: string;
    description: string;
    whenToUse: string;
    excerpt: string;
    synthesized: boolean;
}>;
/** 注册 /memory 命令（仅当宿主存在 commands 服务时；可选能力，不阻塞插件）。
 *  返回 register 的 disposer（调用即注销），供插件跟随总开关热切换注册/注销。 */
export declare function installMemoryCommands(ctx: Context, store: MemoryStore, opts?: {
    evolve?: () => Promise<Record<string, unknown>>;
    isEnabled?: () => boolean;
    /** 最近一次提取的统计（供 /memory status 展示去重效果） */
    stats?: () => {
        sessions: number;
        memories: number;
        skipped: number;
        arbitrated?: number;
        merged?: number;
        errors: number;
    } | null;
    /** 积压合并（M16）：/memory compact 的入口；缺省时该子命令拒绝执行。 */
    compact?: (options: {
        dryRun: boolean;
        maxMerges: number;
    }) => Promise<{
        clusters: number;
        merged: number;
        written: number;
        kept: number;
        retired: number;
        calls: number;
        errors: number;
        dryRun: boolean;
        details: unknown[];
    }>;
    /** 继承清单（M18）：技能根目录与插件版本，供 /memory manifest 与 /memory inherit 使用。 */
    inherit?: {
        skillsRoot?: string;
        pluginVersion?: string;
    };
}): (() => void) | null;
//# sourceMappingURL=commands.d.ts.map