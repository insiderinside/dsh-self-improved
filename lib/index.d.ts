/**
 * dsh-self-improved —— DeepSeek Harness 长期记忆与自进化插件（纯本地）。
 *
 * M1 状态：记忆库（SQLite + FTS5 + sqlite-vec 骨架）+ L0 捕获落盘 + 记忆/对话搜索工具。
 * 设计文档见 docs/（design/ 与 research/）。
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-session";
import "@deepseek-ai/dsh-agent";
import "@deepseek-ai/dsh-system-prompt";
import "@deepseek-ai/dsh-llm";
import "@deepseek-ai/dsh-schedule";
import "@deepseek-ai/dsh-session-query";
export declare const name = "self-improved";
/** 需要的宿主服务（Cordis inject 列表；M1 新增 sessionQuery 用于对话全文搜索） */
export declare const inject: readonly ["sessions", "settings", "tools", "sessionQuery", "llm"];
/** 模块开关（联动规则见 docs/design/dsh-memory-detailed-design.md §2.5） */
export interface ModuleSwitches {
    capture: boolean;
    extract: boolean;
    consolidate: boolean;
    evolve: boolean;
    recall: boolean;
    tools: boolean;
    /** L3：把回合结果（turn/end reason）记为来源记忆的证据 */
    outcome: boolean;
}
export interface ExtractConfig {
    /** 定时轮询间隔（分钟） */
    intervalMinutes: number;
    /** 单次提取输入字符上限 */
    batchMaxChars: number;
    maxOutputTokens: number;
    timeoutMs: number;
    /** 去重 */
    dedup: boolean;
    /** 坏 JSON 回退原文摘要（默认关闭，避免产生低价值摘要噪音） */
    fallbackOnBadJson: boolean;
    /** 丢弃重要度低于该值的提取结果（降噪，默认 3） */
    minImportance: number;
    /** headless：flush 时同步排空 */
    flushDrain: boolean;
    /** L4 失败归因阈值 */
    failureMinOccurrences: number;
    /** 提取模型（留空跟随 DSH 默认） */
    model: string;
    provider: string;
}
export interface EmbeddingConfig {
    /** OpenAI 兼容 embedding 端点；留空 = 纯关键词召回 */
    baseUrl: string;
    apiKey: string;
    model: string;
    dimensions: number;
    timeoutMs: number;
}
export interface RecallConfig {
    strategy: "keyword" | "hybrid";
    maxResults: number;
    scoreThreshold: number;
    timeoutMs: number;
    /** 注入块字符上限（防单次注入撑爆上下文） */
    maxInjectChars: number;
    embedding: EmbeddingConfig;
}
export interface Config {
    /** L1 总开关：随时关闭/开启，热切换，不重启 */
    enabled: boolean;
    /** 探针/调试日志 */
    debug: boolean;
    /** 记忆库根目录；留空 = $DSH_HOME/memory */
    storageRoot: string;
    /** 工具默认返回条数 */
    searchLimit: number;
    /** L2 模块开关 */
    modules: ModuleSwitches;
    /** L1 提取管线参数 */
    extract: ExtractConfig;
    /** M3 召回参数 */
    recall: RecallConfig;
    /** M4 巩固（L2/L3）参数 */
    consolidate: {
        sceneMaxMemories: number;
        personaMaxMemories: number;
        sceneBatchSize: number;
    };
    /** M4 自进化参数 */
    evolve: {
        decay: {
            enabled: boolean;
            minAgeDays: number;
            threshold: number;
            retentionDays: number;
            maxActiveMemories: number;
        };
        /** L3 证据治理：反复失败的经验隔离，未验证经验不许进入技能合成 */
        evidence: {
            quarantineScore: number;
            minTrials: number;
            minScore: number;
            verifiedOnly: boolean;
        };
        skillSynthesis: {
            enabled: boolean;
            minImportance: number;
            skillsRoot: string;
            prefix: string;
            maxSkills: number;
        };
    };
    /** M6 成长治理：画像版本/场景/对话切片的上限与清理 */
    housekeeping: {
        personaVersions: number;
        maxScenes: number;
        sceneActiveRatio: number;
        conversationRetentionDays: number;
    };
    /** M6 夜间回顾计划：每天固定时刻做一次完整进化（提取排空+巩固+技能+治理） */
    review: {
        enabled: boolean;
        time: string;
    };
}
export declare const Config: z<Schemastery.ObjectS<{
    enabled: z<boolean, boolean>;
    debug: z<boolean, boolean>;
    storageRoot: z<string, string>;
    searchLimit: z<number, number>;
    modules: z<Schemastery.ObjectS<{
        capture: z<boolean, boolean>;
        extract: z<boolean, boolean>;
        consolidate: z<boolean, boolean>;
        evolve: z<boolean, boolean>;
        recall: z<boolean, boolean>;
        tools: z<boolean, boolean>;
        outcome: z<boolean, boolean>;
    }>, Schemastery.ObjectT<{
        capture: z<boolean, boolean>;
        extract: z<boolean, boolean>;
        consolidate: z<boolean, boolean>;
        evolve: z<boolean, boolean>;
        recall: z<boolean, boolean>;
        tools: z<boolean, boolean>;
        outcome: z<boolean, boolean>;
    }>>;
    extract: z<Schemastery.ObjectS<{
        intervalMinutes: z<number, number>;
        batchMaxChars: z<number, number>;
        maxOutputTokens: z<number, number>;
        timeoutMs: z<number, number>;
        dedup: z<boolean, boolean>;
        existingContext: z<boolean, boolean>;
        existingContextLimit: z<number, number>;
        arbitrate: z<boolean, boolean>;
        fallbackOnBadJson: z<boolean, boolean>;
        minImportance: z<number, number>;
        flushDrain: z<boolean, boolean>;
        failureMinOccurrences: z<number, number>;
        model: z<string, string>;
        provider: z<string, string>;
    }>, Schemastery.ObjectT<{
        intervalMinutes: z<number, number>;
        batchMaxChars: z<number, number>;
        maxOutputTokens: z<number, number>;
        timeoutMs: z<number, number>;
        dedup: z<boolean, boolean>;
        fallbackOnBadJson: z<boolean, boolean>;
        minImportance: z<number, number>;
        flushDrain: z<boolean, boolean>;
        failureMinOccurrences: z<number, number>;
        model: z<string, string>;
        provider: z<string, string>;
    }>>;
    recall: z<Schemastery.ObjectS<{
        strategy: z<string, string>;
        maxResults: z<number, number>;
        scoreThreshold: z<number, number>;
        timeoutMs: z<number, number>;
        maxInjectChars: z<number, number>;
        embedding: z<Schemastery.ObjectS<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>, Schemastery.ObjectT<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>>;
    }>, Schemastery.ObjectT<{
        strategy: z<string, string>;
        maxResults: z<number, number>;
        scoreThreshold: z<number, number>;
        timeoutMs: z<number, number>;
        maxInjectChars: z<number, number>;
        embedding: z<Schemastery.ObjectS<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>, Schemastery.ObjectT<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>>;
    }>>;
    consolidate: z<Schemastery.ObjectS<{
        sceneMaxMemories: z<number, number>;
        personaMaxMemories: z<number, number>;
        sceneBatchSize: z<number, number>;
    }>, Schemastery.ObjectT<{
        sceneMaxMemories: z<number, number>;
        personaMaxMemories: z<number, number>;
        sceneBatchSize: z<number, number>;
    }>>;
    evolve: z<Schemastery.ObjectS<{
        decay: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>>;
        evidence: z<Schemastery.ObjectS<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>, Schemastery.ObjectT<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>>;
        failure: z<Schemastery.ObjectS<{
            minOccurrences: z<number, number>;
        }>, Schemastery.ObjectT<{
            minOccurrences: z<number, number>;
        }>>;
        skillSynthesis: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>>;
    }>, Schemastery.ObjectT<{
        decay: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>>;
        evidence: z<Schemastery.ObjectS<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>, Schemastery.ObjectT<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>>;
        failure: z<Schemastery.ObjectS<{
            minOccurrences: z<number, number>;
        }>, Schemastery.ObjectT<{
            minOccurrences: z<number, number>;
        }>>;
        skillSynthesis: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>>;
    }>>;
    housekeeping: z<Schemastery.ObjectS<{
        personaVersions: z<number, number>;
        maxScenes: z<number, number>;
        sceneActiveRatio: z<number, number>;
        conversationRetentionDays: z<number, number>;
    }>, Schemastery.ObjectT<{
        personaVersions: z<number, number>;
        maxScenes: z<number, number>;
        sceneActiveRatio: z<number, number>;
        conversationRetentionDays: z<number, number>;
    }>>;
    review: z<Schemastery.ObjectS<{
        enabled: z<boolean, boolean>;
        time: z<string, string>;
    }>, Schemastery.ObjectT<{
        enabled: z<boolean, boolean>;
        time: z<string, string>;
    }>>;
}>, Schemastery.ObjectT<{
    enabled: z<boolean, boolean>;
    debug: z<boolean, boolean>;
    storageRoot: z<string, string>;
    searchLimit: z<number, number>;
    modules: z<Schemastery.ObjectS<{
        capture: z<boolean, boolean>;
        extract: z<boolean, boolean>;
        consolidate: z<boolean, boolean>;
        evolve: z<boolean, boolean>;
        recall: z<boolean, boolean>;
        tools: z<boolean, boolean>;
        outcome: z<boolean, boolean>;
    }>, Schemastery.ObjectT<{
        capture: z<boolean, boolean>;
        extract: z<boolean, boolean>;
        consolidate: z<boolean, boolean>;
        evolve: z<boolean, boolean>;
        recall: z<boolean, boolean>;
        tools: z<boolean, boolean>;
        outcome: z<boolean, boolean>;
    }>>;
    extract: z<Schemastery.ObjectS<{
        intervalMinutes: z<number, number>;
        batchMaxChars: z<number, number>;
        maxOutputTokens: z<number, number>;
        timeoutMs: z<number, number>;
        dedup: z<boolean, boolean>;
        fallbackOnBadJson: z<boolean, boolean>;
        minImportance: z<number, number>;
        flushDrain: z<boolean, boolean>;
        failureMinOccurrences: z<number, number>;
        model: z<string, string>;
        provider: z<string, string>;
    }>, Schemastery.ObjectT<{
        intervalMinutes: z<number, number>;
        batchMaxChars: z<number, number>;
        maxOutputTokens: z<number, number>;
        timeoutMs: z<number, number>;
        dedup: z<boolean, boolean>;
        fallbackOnBadJson: z<boolean, boolean>;
        minImportance: z<number, number>;
        flushDrain: z<boolean, boolean>;
        failureMinOccurrences: z<number, number>;
        model: z<string, string>;
        provider: z<string, string>;
    }>>;
    recall: z<Schemastery.ObjectS<{
        strategy: z<string, string>;
        maxResults: z<number, number>;
        scoreThreshold: z<number, number>;
        timeoutMs: z<number, number>;
        maxInjectChars: z<number, number>;
        embedding: z<Schemastery.ObjectS<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>, Schemastery.ObjectT<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>>;
    }>, Schemastery.ObjectT<{
        strategy: z<string, string>;
        maxResults: z<number, number>;
        scoreThreshold: z<number, number>;
        timeoutMs: z<number, number>;
        maxInjectChars: z<number, number>;
        embedding: z<Schemastery.ObjectS<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>, Schemastery.ObjectT<{
            baseUrl: z<string, string>;
            apiKey: z<string, string>;
            model: z<string, string>;
            dimensions: z<number, number>;
            timeoutMs: z<number, number>;
        }>>;
    }>>;
    consolidate: z<Schemastery.ObjectS<{
        sceneMaxMemories: z<number, number>;
        personaMaxMemories: z<number, number>;
        sceneBatchSize: z<number, number>;
    }>, Schemastery.ObjectT<{
        sceneMaxMemories: z<number, number>;
        personaMaxMemories: z<number, number>;
        sceneBatchSize: z<number, number>;
    }>>;
    evolve: z<Schemastery.ObjectS<{
        decay: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>>;
        evidence: z<Schemastery.ObjectS<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>, Schemastery.ObjectT<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>>;
        failure: z<Schemastery.ObjectS<{
            minOccurrences: z<number, number>;
        }>, Schemastery.ObjectT<{
            minOccurrences: z<number, number>;
        }>>;
        skillSynthesis: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>>;
    }>, Schemastery.ObjectT<{
        decay: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minAgeDays: z<number, number>;
            threshold: z<number, number>;
            retentionDays: z<number, number>;
            maxActiveMemories: z<number, number>;
        }>>;
        evidence: z<Schemastery.ObjectS<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>, Schemastery.ObjectT<{
            quarantineScore: z<number, number>;
            minTrials: z<number, number>;
            minScore: z<number, number>;
            verifiedOnly: z<boolean, boolean>;
        }>>;
        failure: z<Schemastery.ObjectS<{
            minOccurrences: z<number, number>;
        }>, Schemastery.ObjectT<{
            minOccurrences: z<number, number>;
        }>>;
        skillSynthesis: z<Schemastery.ObjectS<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>, Schemastery.ObjectT<{
            enabled: z<boolean, boolean>;
            minImportance: z<number, number>;
            skillsRoot: z<string, string>;
            prefix: z<string, string>;
            maxSkills: z<number, number>;
        }>>;
    }>>;
    housekeeping: z<Schemastery.ObjectS<{
        personaVersions: z<number, number>;
        maxScenes: z<number, number>;
        sceneActiveRatio: z<number, number>;
        conversationRetentionDays: z<number, number>;
    }>, Schemastery.ObjectT<{
        personaVersions: z<number, number>;
        maxScenes: z<number, number>;
        sceneActiveRatio: z<number, number>;
        conversationRetentionDays: z<number, number>;
    }>>;
    review: z<Schemastery.ObjectS<{
        enabled: z<boolean, boolean>;
        time: z<string, string>;
    }>, Schemastery.ObjectT<{
        enabled: z<boolean, boolean>;
        time: z<string, string>;
    }>>;
}>>;
export declare function apply(ctx: Context, config: Config): void;
//# sourceMappingURL=index.d.ts.map