import type { MemoryStore } from "./storage.js";
export interface DecaySettings {
    enabled: boolean;
    /** 记忆至少存在多少天才能被衰减 */
    minAgeDays: number;
    /** 评分阈值，低于即标记 decayed */
    threshold: number;
    /** forgotten 记忆超过多少天被物理清理（0 = 不清理） */
    retentionDays: number;
    /** 活跃记忆总量上限（0 = 不限）；超限时自动把最低分记忆降级 */
    maxActiveMemories: number;
    /** L3 证据治理：反复失败的经验标记 quarantined（缺省则跳过该步） */
    evidence?: {
        quarantineScore: number;
        minTrials: number;
    };
}
export interface SkillSynthesisSettings {
    enabled: boolean;
    /** 参与合成的记忆最低重要度 */
    minImportance: number;
    /** 技能根目录；留空 = $DSH_HOME/skills */
    skillsRoot: string;
    /** 合成技能的名称前缀（标识来源、避免与系统技能撞名）；留空 = 不加前缀 */
    prefix: string;
    /** 合成技能总数上限（0 = 不限）；达到后停止新合成 */
    maxSkills: number;
    /** L3 成功过滤：true（默认）= 只从已验证有效的记忆提炼；false = 旧行为（按重要度取活跃记忆） */
    verifiedOnly?: boolean;
    /** 成功过滤的最低证据成功率 */
    minEvidenceScore?: number;
}
export interface EvolveCallLlm {
    (input: {
        system: string;
        user: string;
        signal: AbortSignal;
    }): Promise<string>;
}
export declare const SKILL_SYSTEM_PROMPT = "\u4F60\u662F\u6280\u80FD\u63D0\u70BC\u5668\u3002\u57FA\u4E8E\u7528\u6237\u4E0E AI \u534F\u4F5C\u4E2D\u6C89\u6DC0\u7684\u8BB0\u5FC6\uFF0C\u63D0\u70BC\u4E00\u6761\u53EF\u590D\u7528\u7684\u6807\u51C6\u64CD\u4F5C\u6D41\u7A0B\uFF08SOP\uFF09\u6280\u80FD\u3002\n\u8F93\u51FA\u4E00\u4E2A Markdown \u6587\u4EF6\uFF0C\u683C\u5F0F\u4E25\u683C\u5982\u4E0B\uFF1A\n---\nname: \u6280\u80FD\u540D\uFF08\u5C0F\u5199 kebab-case\uFF0C\u5982 bump-pnpm-deps\uFF09\ndescription: \u4E00\u53E5\u8BDD\u8BF4\u660E\uFF0830 \u5B57\u5185\uFF09\nwhenToUse: \u4EC0\u4E48\u573A\u666F\u4E0B\u4F7F\u7528\n---\n\u6280\u80FD\u6B63\u6587\uFF1A\u89E6\u53D1\u6761\u4EF6\u3001\u64CD\u4F5C\u6B65\u9AA4\uFF081. 2. 3.\uFF09\u3001\u6CE8\u610F\u4E8B\u9879\u3001\u53CD\u4F8B\u3002\n\u53EA\u8F93\u51FA\u8FD9\u4E2A Markdown\uFF0C\u4E0D\u8981\u989D\u5916\u6587\u5B57\u3002";
/** 记忆评分：importance × recency × (1 + log(1+access)) × evidence */
export declare function memoryScore(record: {
    importance: number;
    accessCount: number;
    createdAt: number;
    score?: number;
    trials?: number;
}, now: number): number;
/** 证据因子：未验证（trials=0）→ 1 中性；已验证 → 0.5 + score（0.5～1.5） */
export declare function evidenceFactor(record: {
    score?: number;
    trials?: number;
}): number;
/** 执行遗忘衰减、清理与 L3 隔离；返回各类计数 */
export declare function applyDecay(store: MemoryStore, settings: DecaySettings, now?: number): {
    decayed: number;
    deleted: number;
    quarantined: number;
};
/** 删除一个合成的技能目录（仅允许 dsi- 前缀或显式授权名，防路径穿越） */
export declare function deleteSkill(name: string, skillsRoot?: string): boolean;
/** 统计已合成的技能数（带前缀的目录） */
export declare function countSynthesizedSkills(prefix: string, skillsRoot?: string): number;
/** 技能合成（L3 起默认只从已验证有效的记忆提炼）；返回写入的技能数 */
export declare function synthesizeSkills(store: MemoryStore, callLlm: EvolveCallLlm, settings: SkillSynthesisSettings, skillsRoot: string): Promise<number>;
export declare function defaultSkillsDir(): string;
//# sourceMappingURL=evolve.d.ts.map