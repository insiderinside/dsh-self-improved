import type { Context } from "@deepseek-ai/cordis";
import type { MemoryStore } from "./storage.js";
/**
 * Registers the agent-facing memory tools.
 *
 * @param ctx - Plugin context providing the tools registry.
 * @param store - Memory store the tools read and write.
 * @param defaultLimit - Result cap for searches when the caller omits one.
 * @param compact - Backlog compaction runner. When omitted the `memory_compact`
 *   tool is not registered at all, rather than registered and failing on use.
 * @returns Disposer that unregisters every tool this call added.
 */
export declare function registerMemoryTools(ctx: unknown, store: unknown, defaultLimit: number, compact?: (options: {
    dryRun: boolean;
    maxMerges: number;
}) => Promise<Record<string, unknown>>, inherit?: {
    skillsRoot?: string;
    pluginVersion?: string;
}): () => void;
//# sourceMappingURL=tools.d.ts.map