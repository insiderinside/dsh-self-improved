/**
 * dsh-self-improved —— DeepSeek Harness 长期记忆与自进化插件（纯本地）。
 *
 * M1 状态：记忆库（SQLite + FTS5 + sqlite-vec 骨架）+ L0 捕获落盘 + 记忆/对话搜索工具。
 * 设计文档见 docs/（design/ 与 research/）。
 */
import z from "@deepseek-ai/schemastery";
const settingsNamespace = (value) => value;
/**
 * 宿主是否支持 `.volatile()`（schemastery 3.18.4 起）。
 *
 * DSH 0.1.7 删掉了 `ctx.settings.register`：设置命名空间改为从插件自己的 Config 派生，
 * 且只有标了 `.volatile()` 的字段会出现在 `describe()`（也就是 Web 设置页能看到的全部内容）。
 * 0.1.0-rc.7 … 0.1.6 用的是 `register()`，schemastery 3.18.1 没有 `.volatile()`——
 * 无守卫地调用会让模块求值直接抛错、整个条目加载失败，所以 schema 必须按能力构造。
 */
const supportsVolatile = typeof z.object({}).volatile === "function";
/**
 * 判断一个解析后的配置值是否为 volatile 引用。
 *
 * `.volatile()` 节点解析成 `Object.freeze({ get, [write] })`（cosmokit 的 `createVolatile`），
 * 读值要经 `.get()`，写值只能由 loader 的 `_commitVolatile` 经内部符号完成。
 * @param value - 解析后的配置值。
 * @returns 是 volatile 引用时为 true。
 */
const isVolatileRef = (value) => Boolean(value) && typeof value === "object" && Object.isFrozen(value) && typeof value.get === "function";

// 服务类型增强：把各 dsh-* 包的 `declare module '@deepseek-ai/cordis'` 类型增强引入本次编译。
import "@deepseek-ai/dsh-session";
import "@deepseek-ai/dsh-agent";
import "@deepseek-ai/dsh-system-prompt";
import "@deepseek-ai/dsh-llm";
import "@deepseek-ai/dsh-schedule";
// import "@deepseek-ai/dsh-session-query";
import { MemoryStore, defaultMemoryDir } from "./storage.js";
import { installCapture } from "./capture.js";
import { registerMemoryTools } from "./tools.js";
import { defaultLibraryRoot } from "./library.js";
import { readFileSync as readPkg } from "node:fs";
/** 插件版本写进继承清单，便于判断一份清单来自哪一代实现。读不到就留空而不是让加载失败。 */
function readPluginVersion() {
    try {
        return String(JSON.parse(readPkg(new URL("../package.json", import.meta.url), { encoding: "utf8" })).version ?? "");
    }
    catch {
        return "";
    }
}
import { Extractor } from "./extract.js";
import { RecallService, createOpenAiEmbedding } from "./recall.js";
import { BacklogCompactor, planScheduledCompaction } from "./compact.js";
import { proposeFromStruggling, runNextReady } from "./curriculum.js";
import { installRecallInjection } from "./inject.js";
import { Consolidator } from "./consolidate.js";
import { applyDecay, synthesizeSkills, deleteSkill } from "./evolve.js";
import { installOutcomeCapture } from "./outcome.js";
import { installMemoryCommands, browserSnapshot } from "./commands.js";
import { BlockAssembler, createUserMessage } from "@deepseek-ai/dsh-llm";
export const name = "self-improved";
/** 需要的宿主服务（Cordis inject 列表；M1 新增 sessionQuery 用于对话全文搜索） */
export const inject = ["sessions", "settings", "tools", "sessionQuery", "llm"];
export const Config = z.object({
    enabled: z.boolean().default(true),
    debug: z.boolean().default(false),
    storageRoot: z.string().default(""),
    searchLimit: z.number().min(1).max(50).default(5),
    modules: z.object({
        capture: z.boolean().default(true),
        extract: z.boolean().default(true),
        consolidate: z.boolean().default(true),
        evolve: z.boolean().default(true),
        recall: z.boolean().default(true),
        tools: z.boolean().default(true),
        outcome: z.boolean().default(true),
    }),
    extract: z.object({
        intervalMinutes: z.number().min(1).default(15),
        batchMaxChars: z.number().min(2000).max(100000).default(12000),
        maxOutputTokens: z.number().min(128).default(2000),
        timeoutMs: z.number().min(5000).default(60000),
        dedup: z.boolean().default(true),
        // L4 选择性保留：把同范围内已有的相关记忆交给提取器，由它判断语义重复。
        // 词面阈值无法识别"措辞各异的同主题冗余"（实测相似度仅 0.06–0.85）。
        existingContext: z.boolean().default(true),
        existingContextLimit: z.number().min(0).max(50).default(10),
        // 灰度区仲裁：词面相似但不足以判定重复的草稿，由 LLM 判断"等价/合并/共存"。
        // 用合并而非丢弃，因为实测部分近重复对是超集/子集，硬丢会丢条件。
        arbitrate: z.boolean().default(true),
        fallbackOnBadJson: z.boolean().default(false),
        minImportance: z.number().min(1).max(10).default(3),
        flushDrain: z.boolean().default(false),
        model: z.string().default(""),
        provider: z.string().default(""),
    }),
    recall: z.object({
        strategy: z.string().default("keyword"),
        maxResults: z.number().min(1).max(20).default(5),
        scoreThreshold: z.number().min(0).default(0),
        timeoutMs: z.number().min(1000).default(5000),
        maxInjectChars: z.number().min(100).default(800),
        // Harness² library di permukaan konteks: tanpa ini, pengalaman yang tersimpan
        // tidak pernah ditawarkan, dan Bot harus ingat sendiri untuk memintanya.
        library: z.object({
            enabled: z.boolean().default(true),
            maxDomains: z.number().min(1).max(20).default(5),
            maxEntries: z.number().min(1).max(10).default(3),
            maxChars: z.number().min(100).default(600),
        }),
        embedding: z.object({
            baseUrl: z.string().default(""),
            apiKey: z.string().default(""),
            model: z.string().default(""),
            dimensions: z.number().min(64).default(1024),
            timeoutMs: z.number().min(1000).default(10000),
        }),
    }),
    consolidate: z.object({
        sceneMaxMemories: z.number().min(1).default(50),
        personaMaxMemories: z.number().min(1).default(30),
        sceneBatchSize: z.number().min(1).max(20).default(8),
    }),
    evolve: z.object({
        decay: z.object({
            enabled: z.boolean().default(true),
            minAgeDays: z.number().min(1).default(7),
            threshold: z.number().min(0).default(2),
            retentionDays: z.number().min(0).default(180),
            maxActiveMemories: z.number().min(0).default(500),
        }),
        /** L3：证据治理——反复失败的经验退出检索，未验证经验不许进入技能合成 */
        evidence: z.object({
            /** 已有 minTrials 次证据且成功率低于此值时隔离该记忆 */
            quarantineScore: z.number().min(0).max(1).default(0.34),
            /** 触发隔离所需的最少证据数（1 次结果不足以定性） */
            minTrials: z.number().min(1).default(2),
            /** 技能合成只取证据成功率不低于此值的记忆 */
            minScore: z.number().min(0).max(1).default(0.5),
            /** false = 回退旧行为（按重要度取活跃记忆，不做成功过滤） */
            verifiedOnly: z.boolean().default(true),
        }),
        /** L4：失败归因——把工具+错误的重复模式沉淀成可复用经验 */
        failure: z.object({
            /** 同一「工具 + 错误」出现多少次才作为重复模式提取 */
            minOccurrences: z.number().min(1).default(3),
        }),
        /** L4/M19：积压合并的自动维护——15 分钟轮在提取后处理重复积压，避免再次堆到上限 */
        compactSchedule: z.object({
            /** 每轮最多合并的簇数；0 = 不自动合并（仍做零成本的簇扫描并上报积压规模） */
            maxMergesPerRun: z.number().min(0).default(0),
        }),
        /** M20 自我课程：把自己反复失败的那条教训变成一道带可执行检查的练习 */
        curriculum: z.object({
            /** 默认关闭：打开后维护轮才会计提议；提议本身不调用模型 */
            enabled: z.boolean().default(false),
            /** 每轮最多提议几条 */
            maxProposals: z.number().min(0).default(2),
            /** 至少被验证过多少次才算有证据 */
            minTrials: z.number().min(2).default(3),
            /**
             * 至少记录了几次失败才值得练。
             * 不用成功率阈值：线上库实测最低分是 0.857，用 score<0.5 筛永远是空集；
             * 真正在变的是失败次数（6 次 / 2 次 / 1 次）。
             */
            minFailures: z.number().min(1).default(2),
            /** 未完成练习的队列上限：到顶就停止提议，避免堆出一批没人做的题 */
            maxOpenTasks: z.number().min(1).default(5),
            /** 自动执行本地练习。生产任务（requires_approval=1）永不自动执行，与此开关无关 */
            autoRun: z.boolean().default(false),
            /** 单条验证命令的超时 */
            timeoutMs: z.number().min(1_000).default(30_000),
        }),
        skillSynthesis: z.object({
            enabled: z.boolean().default(true),
            minImportance: z.number().min(1).max(10).default(7),
            skillsRoot: z.string().default(""),
            prefix: z.string().default("dsi-"),
            maxSkills: z.number().min(0).default(100),
        }),
    }),
    housekeeping: z.object({
        personaVersions: z.number().min(1).default(10),
        maxScenes: z.number().min(1).default(50),
        sceneActiveRatio: z.number().min(0).max(1).default(0.3),
        conversationRetentionDays: z.number().min(0).default(14),
    }),
    review: z.object({
        enabled: z.boolean().default(true),
        time: z.string().default("22:00"),
    }),
    // 设置页数据通道（仅 DSH 0.1.7+ 存在）。0.1.7 的 settings 服务只把插件 Config 里标了
    // `.volatile()` 的字段暴露给 Web 端，所以「宿主 → 设置页」的快照/配置回读与
    // 「设置页 → 宿主」的操作/提交都挤在这一个字段里，靠下面的字段对拷传递。
    // 标 `.volatile()` 的节点解析后是引用对象，宿主侧一律经 `.get()` 读、经
    // `ctx.settings.update()` 写（写 volatile 字段不会重挂插件，只发 loader/volatile-update）。
    ...supportsVolatile ? {
        ui: z.object({
            /** 宿主写：当前生效配置的纯值 JSON，设置页据此渲染表单 */
            config: z.string().default("{}"),
            /** 设置页写：一次表单提交（ops 数组 JSON），宿主据此调用 settings.update */
            set: z.string().default(""),
            /** 设置页写：快照请求令牌（每次请求换一个值），宿主据此回填 snapshot */
            want: z.string().default(""),
            /** 宿主写：记忆浏览器快照 JSON */
            snapshot: z.string().default("{}"),
            /** 设置页写：一次记忆操作（detail/forget/correct/deleteSkill） */
            action: z.string().default(""),
            /** 宿主写：一次记忆操作的详情 JSON */
            detail: z.string().default(""),
        }).default({}).volatile(),
    } : {},
});

/**
 * 把一次设置更新就地深合并进运行中的 `config`。
 *
 * 就地（而不是整体替换）是必须的：`apply` 在加载时把 `config.evolve.skillSynthesis`、
 * `config.evolve.curriculum` 等子对象按引用交给工具与命令，替换整个子树会让那些引用
 * 停在旧值上，于是设置页显示新值、运行时还用旧值。
 *
 * 普通对象递归合并；数组与标量直接赋值（数组按整体替换更可预测）。
 *
 * @param target - 运行中的 config 对象，会被就地修改。
 * @param source - 本次设置解析出的完整文档。
 * @returns target，便于串联。
 */
export function mergeRuntimeConfig(target, source) {
    for (const [key, value] of Object.entries(source ?? {})) {
        const current = target[key];
        // volatile 引用是冻结对象：递归进去会把它的 `get` 当配置字段写，ESM 严格模式下直接
        // 抛 TypeError。整体赋值即可，引用内部的值由 loader 自己维护。
        if (isVolatileRef(value) || isVolatileRef(current)) {
            target[key] = value;
            continue;
        }
        if (value && typeof value === "object" && !Array.isArray(value) &&
            current && typeof current === "object" && !Array.isArray(current)) {
            mergeRuntimeConfig(current, value);
            continue;
        }
        target[key] = value;
    }
    return target;
}
function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function deepMergePatch(target, patch) {
    const next = { ...(isPlainObject(target) ? target : {}) };
    for (const [k, v] of Object.entries(patch ?? {})) {
        if (v === void 0) {
            delete next[k];
        }
        else if (isPlainObject(v) && isPlainObject(next[k])) {
            next[k] = deepMergePatch(next[k], v);
        }
        else {
            next[k] = v;
        }
    }
    return next;
}
export function apply(ctx, config) {
    const log = (...args) => {
        if (config.debug)
            console.log("[dsh-self-improved]", ...args);
    };
    // ① 设置命名空间：Web UI 设置页自动渲染表单 + settings/updated 热应用（随时开关的核心）
    const ns = settingsNamespace("dsh-self-improved");
    const scope = ctx.settings?.register ? ctx.settings.register(ns, Config, { base: config }) : null;
    // 设置文档必须在这里就生效：`watch` 只在"变化"时触发、不补发初始值，
    // 而运行时读的是 `config`（cordis 的 base）而不是 `scope.get()`。
    // 只靠 watch 的话，settings.yaml 里的值要等到下一次设置提交才被读到——
    // 也就是"打开开关后没反应，直到某次无关的写入把它带进来"。
    // 就地合并进 config，于是后续每一处读取（state、extractSettings、
    // curriculumOptions、维护轮）看到的都是生效值。
    if (scope) mergeRuntimeConfig(config, scope.get());
    log("settings namespace registered");
    // 运行时可变状态（M5：总开关/模块开关随时切换，无需重启）
    const state = { enabled: config.enabled, modules: { ...config.modules } };
    const readModule = (m) => state.enabled && state.modules[m];
    // ② 记忆库（M1）：SQLite + FTS5 + sqlite-vec 骨架
    const dir = config.storageRoot.trim() || defaultMemoryDir();
    const store = new MemoryStore(dir);
    log("memory store ready:", dir);
    // ③ L0 捕获 + L1 提取：session/flush 屏障内落盘切片并标记队列；
    //    headless（flushDrain）时同步排空提取，防止 5s 关停超时杀掉管线。
    const extractSettings = {
        enabled: readModule("extract"),
        intervalMinutes: config.extract.intervalMinutes,
        batchMaxChars: config.extract.batchMaxChars,
        maxOutputTokens: config.extract.maxOutputTokens,
        timeoutMs: config.extract.timeoutMs,
        dedup: config.extract.dedup,
        existingContext: config.extract.existingContext,
        existingContextLimit: config.extract.existingContextLimit,
        arbitrate: config.extract.arbitrate,
        fallbackOnBadJson: config.extract.fallbackOnBadJson,
        minImportance: config.extract.minImportance,
        flushDrain: config.extract.flushDrain,
        // L4 失败归因阈值：同一工具+错误反复出现多少次才算"重复模式"
        failureMinOccurrences: config.evolve.failure.minOccurrences,
    };
    const embeddingProvider = createOpenAiEmbedding(config.recall.embedding);
    // 通用 LLM 调用器（提取/巩固/技能合成共用；复用 DSH 模型栈）
    const makeLlmCall = (purpose, maxTokens) => async (input) => {
        const assembler = new BlockAssembler();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const options = {
            messages: [
                createUserMessage({
                    content: [{ type: "text", text: input.user }],
                    source: { kind: "plugin:dsh-self-improved" },
                }),
            ],
            system: input.system,
            maxTokens,
            purpose,
            signal: input.signal,
        };
        if (input.sessionId)
            options.sessionId = input.sessionId;
        // 提取/巩固/技能模型：优先显式配置，其次回退到 DSH 默认模型（agentDefaultModel）
        let provider = config.extract.provider;
        let model = config.extract.model;
        if (!provider || !model) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const dm = ctx.get?.("agentDefaultModel");
                const sel = dm?.currentSelection?.();
                if (sel && typeof sel.provider === "string" && typeof sel.model === "string") {
                    provider = provider || sel.provider;
                    model = model || sel.model;
                }
            }
            catch {
                /* 无默认模型则保持未配置 */
            }
        }
        if (provider)
            options.provider = provider;
        if (model)
            options.model = model;
        for await (const chunk of ctx.llm.stream(options)) {
            // 适配器不能要求调用方必须提供 signal：是否设超时是调用方的选择。
            // 这里曾经写成 input.signal.throwIfAborted()，于是漏传 signal 的调用方
            // 会在第一个 chunk 上抛 TypeError——而仲裁器把任何异常都记作"没有可用裁决"，
            // 于是一次彻头彻尾的故障在统计里长得和"模型拒绝合并"一模一样。
            input.signal?.throwIfAborted();
            assembler.push(chunk);
        }
        return assembler
            .blocks()
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
    };
    const extractLlm = makeLlmCall("memory-extract", extractSettings.maxOutputTokens);
    const extractor = new Extractor(store, extractSettings, async ({ system, user, sessionId, signal }) => {
        if (config.debug) {
            console.log("[dsh-self-improved] extract llm input:", typeof user, "len:", String(user).length, "session:", sessionId);
        }
        return extractLlm({ system, user, sessionId, signal });
    }, embeddingProvider);
    // 积压清理（M16）：只处理**已存在**的近似重复——提取期的 M11/M12 永远看不到它们。
    // 复用同一份仲裁契约（arbitrateDraft），因此同样是"合并而非丢弃"。
    const compactor = new BacklogCompactor(store, async ({ system, user, sessionId, signal }) => {
        return extractLlm({ system, user, sessionId, signal });
    });
    const runCompact = (options) => compactor.run(options);
    // 最近一次提取的统计，供 /memory status 展示——否则"去重是否生效"只能靠翻数据库
    let lastPump = null;
    const recordPump = (result) => {
        result.then((r) => { lastPump = r; }, () => { }); // 失败不改变展示的旧值
        return result;
    };
    installCapture(ctx, store, { enabled: () => readModule("capture") }, () => {
        if (!extractSettings.enabled)
            return;
        const result = recordPump(extractor.pump());
        if (extractSettings.flushDrain)
            return result;
        result.catch((error) => console.warn("[dsh-self-improved] extract pump error:", String(error)));
    });
    log("capture + extract installed");
    // ③b L3 结果观测：session/flush 时把 turn 结果记为来源记忆的证据（learner state）
    installOutcomeCapture(ctx, store, { enabled: () => readModule("outcome") }, (sessionId, counter, result) => {
        if (config.debug) {
            console.log("[dsh-self-improved] outcome:", sessionId, `${counter.completed}/${counter.completed + counter.failed}`, "ok:", result.ok, "evidence updates:", result.applied);
        }
    });
    log("L3 outcome capture installed");
    // 定时进化管线（dsh-schedule 不在 headless base 装配中，用进程内定时器）
    const consolidateLlm = makeLlmCall("memory-consolidate", 2000);
    const consolidator = new Consolidator(store, {
        sceneMaxMemories: config.consolidate.sceneMaxMemories,
        personaMaxMemories: config.consolidate.personaMaxMemories,
        sceneBatchSize: config.consolidate.sceneBatchSize,
    }, async ({ system, user, signal }) => consolidateLlm({ system, user, signal }), embeddingProvider);
    const skillLlm = makeLlmCall("memory-skill", 3000);
    let lastEvolveTs = 0;
    /**
     * 进化一轮。
     * heavy=true：执行巩固+技能（LLM 重活）——夜间回顾 / 手动 / 启动补跑用；
     * heavy=false：只做免费维护（衰减+治理）——15 分钟定时轮用。
     * force=true：忽略"无新记忆"跳过条件（手动/夜间/启动）。
     */
    const runEvolution = async (force, heavy = true) => {
        const summary = { forced: force, heavy };
        const jobs = [];
        const newest = store.newestMemoryTs();
        const hasNew = newest > lastEvolveTs;
        const doHeavy = heavy && (force || hasNew) && (readModule("consolidate") || readModule("evolve"));
        if (doHeavy && readModule("consolidate")) {
            jobs.push(consolidator.consolidate().then((r) => { summary.consolidate = r; }).catch((e) => console.warn("[dsh-self-improved] consolidate error:", String(e))));
        }
        if (doHeavy && readModule("evolve")) {
            jobs.push(synthesizeSkills(store, async ({ system, user, signal }) => skillLlm({ system, user, signal }), {
                enabled: config.evolve.skillSynthesis.enabled,
                minImportance: config.evolve.skillSynthesis.minImportance,
                skillsRoot: config.evolve.skillSynthesis.skillsRoot,
                prefix: config.evolve.skillSynthesis.prefix,
                maxSkills: config.evolve.skillSynthesis.maxSkills,
                verifiedOnly: config.evolve.evidence.verifiedOnly,
                minEvidenceScore: config.evolve.evidence.minScore,
            }, config.evolve.skillSynthesis.skillsRoot)
                .then((n) => { summary.skills = n; if (n > 0)
                log("skills synthesized:", n); })
                .catch((e) => console.warn("[dsh-self-improved] skill synthesis error:", String(e))));
        }
        if (heavy && !doHeavy)
            summary.skipped = "no new memories";
        // 免费维护：衰减 + 成长治理（无 LLM，每轮都做）
        jobs.push(Promise.resolve()
            .then(() => applyDecay(store, {
            enabled: config.evolve.decay.enabled,
            minAgeDays: config.evolve.decay.minAgeDays,
            threshold: config.evolve.decay.threshold,
            retentionDays: config.evolve.decay.retentionDays,
            maxActiveMemories: config.evolve.decay.maxActiveMemories,
            // L3 隔离跟随 outcome 开关：关掉 L3 就不再改动任何记忆状态（只保留原有衰减）
            evidence: readModule("outcome") ? {
                quarantineScore: config.evolve.evidence.quarantineScore,
                minTrials: config.evolve.evidence.minTrials,
            } : undefined,
        }))
            .then((r) => { summary.decay = r; if (r.decayed > 0 || r.deleted > 0 || r.quarantined > 0)
            log("decay applied:", JSON.stringify(r)); })
            .catch((e) => console.warn("[dsh-self-improved] decay error:", String(e))));
        // M19：积压合并的自动维护。先按配置决定"合并"还是"只扫描"，
        // 两者共用同一个入口，差别只在 dryRun——扫描不花钱，合并才花钱。
        const compaction = planScheduledCompaction(config.evolve.compactSchedule);
        {
            jobs.push(Promise.resolve()
                .then(() => runCompact({ dryRun: compaction.dryRun, maxMerges: compaction.maxMerges }))
                .then((r) => {
                summary.compact = { clusters: r.clusters, merged: r.merged, written: r.written, retired: r.retired, errors: r.errors, dryRun: r.dryRun };
                if (r.errors > 0)
                    console.warn(`[dsh-self-improved] backlog compaction: ${r.errors} 次仲裁失败`);
                else if (r.merged > 0)
                    log("backlog compaction:", JSON.stringify({ merged: r.merged, written: r.written, retired: r.retired, calls: r.calls }));
                else if (r.clusters > 0)
                    log(`backlog compaction pending: ${r.clusters} 簇（设置 evolve.compactSchedule.maxMergesPerRun 可自动合并）`);
            })
                .catch((e) => console.warn("[dsh-self-improved] backlog compaction error:", String(e))));
        }
        // M20：自我课程。提议是确定性计算（不调用模型），所以关闭时零成本；
        // 打开后每轮从"有证据但没生效"的经验里长出一条练习，autoRun 时才执行本地练习。
        if (config.evolve.curriculum.enabled) {
            const c = config.evolve.curriculum;
            jobs.push(Promise.resolve()
                .then(() => {
                const r = proposeFromStruggling(store, { limit: c.maxProposals, minTrials: c.minTrials, minFailures: c.minFailures, maxOpenTasks: c.maxOpenTasks });
                if (r.created.length > 0)
                    log("curriculum proposals:", JSON.stringify({ created: r.created.length, dropped: r.dropped.length, candidates: r.candidates }));
                const brief = { created: r.created.length, dropped: r.dropped.length, candidates: r.candidates };
                if (!c.autoRun)
                    return brief;
                return runNextReady(store, ctx.get?.("shell", false), { timeoutMs: c.timeoutMs }).then((run) => {
                    if (run.ok)
                        log("curriculum exercise passed:", run.task.title, "->", JSON.stringify(run.distilled ?? {}));
                    else if (run.reason !== 'no-ready-task')
                        log("curriculum exercise not passed:", run.reason);
                    return { ...brief, run: { ok: run.ok, reason: run.reason } };
                });
            })
                .then((r) => { summary.curriculum = r; })
                .catch((e) => console.warn("[dsh-self-improved] curriculum error:", String(e))));
        }
        jobs.push(Promise.resolve()
            .then(() => {
            const g = {
                personaVersions: store.prunePersonaVersions(config.housekeeping.personaVersions),
                scenes: store.pruneScenes(config.housekeeping.maxScenes, config.housekeeping.sceneActiveRatio),
                slices: store.pruneConversationSlices(
                    Date.now() - config.housekeeping.conversationRetentionDays * 86_400_000,
                    Date.now() - Math.min(config.housekeeping.conversationRetentionDays, 3) * 86_400_000,
                ),
            };
            if (g.personaVersions > 0 || g.scenes > 0 || g.slices > 0)
                log("housekeeping:", JSON.stringify(g));
            return g;
        })
            .then((g) => { summary.housekeeping = g; })
            .catch((e) => console.warn("[dsh-self-improved] housekeeping error:", String(e))));
        await Promise.allSettled(jobs);
        if (newest > 0)
            lastEvolveTs = newest;
        return summary;
    };
    // 完整回顾：排空待提取 + 完整进化（巩固/技能/衰减/治理）
    const fullReview = async (reason) => {
        const pumped = await recordPump(extractor.pump()).catch((e) => {
            console.warn("[dsh-self-improved] review pump error:", String(e));
            return { sessions: 0, memories: 0, skipped: 0, arbitrated: 0, merged: 0, errors: 1 };
        });
        const summary = await runEvolution(true, true);
        log(`review(${reason}) done:`, JSON.stringify({ pumped, ...summary }));
        return { pumped, ...summary };
    };
    // 定时器统一管理：跟随总开关——关闭立即全部停止，重新打开自动恢复武装
    let timer;
    let reviewTimer;
    let startupTimer;
    let startupReviewDone = false;
    const parseHHMM = (s) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
        if (!m)
            return 22 * 3_600_000; // 非法配置回退 22:00
        return Number(m[1]) * 3_600_000 + Number(m[2]) * 60_000;
    };
    // 15 分钟轮：只做"提取 + 免费维护"，不碰 LLM 重活（进化交给夜间回顾/手动/启动补跑）
    const armMaintenanceTimer = () => {
        if (timer)
            clearInterval(timer);
        timer = undefined;
        if (!state.enabled)
            return;
        timer = setInterval(() => {
            void extractor
                .pump()
                .then(() => runEvolution(false, false))
                .then((s) => {
                if (s.skipped)
                    log("maintenance round (no heavy work)");
            })
                .catch((e) => console.warn("[dsh-self-improved] extract pump error:", String(e)));
        }, config.extract.intervalMinutes * 60_000);
        timer.unref?.();
    };
    // 夜间回顾：每天 config.review.time（默认 22:00）做一次；完成后重新武装下一天
    const armNightlyReview = () => {
        if (reviewTimer)
            clearTimeout(reviewTimer);
        reviewTimer = undefined;
        if (!state.enabled || !config.review.enabled)
            return;
        const hhmm = parseHHMM(config.review.time);
        const now = new Date();
        const target = new Date(now);
        target.setHours(0, 0, 0, 0);
        target.setTime(target.getTime() + hhmm);
        let diff = target.getTime() - now.getTime();
        if (diff <= 0)
            diff += 24 * 3_600_000;
        reviewTimer = setTimeout(() => {
            void fullReview("nightly")
                .catch((e) => console.warn("[dsh-self-improved] nightly review error:", String(e)))
                .finally(() => armNightlyReview());
        }, diff);
        reviewTimer.unref?.();
        log("nightly review armed at", config.review.time, "(in", Math.round(diff / 60_000), "min)");
    };
    // 启动补跑：~60s 后若有活跃记忆，做一次完整回顾（重启不丢数据、不用等夜间）；只补跑一次
    const armStartupReview = () => {
        if (startupTimer)
            clearTimeout(startupTimer);
        startupTimer = undefined;
        if (startupReviewDone || !state.enabled)
            return;
        if (store.newestMemoryTs() <= 0)
            return;
        startupTimer = setTimeout(() => {
            startupReviewDone = true;
            void fullReview("startup").catch((e) => console.warn("[dsh-self-improved] startup review error:", String(e)));
        }, 60_000);
        startupTimer.unref?.();
    };
    const syncSchedulers = () => {
        armMaintenanceTimer();
        armNightlyReview();
        armStartupReview();
    };
    syncSchedulers();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx.on("dispose", () => {
        if (timer)
            clearInterval(timer);
        if (startupTimer)
            clearTimeout(startupTimer);
        if (reviewTimer)
            clearTimeout(reviewTimer);
        if (commandsDispose)
            commandsDispose();
        store.close();
    });
    log("schedulers armed (15min maintenance, nightly review, 60s startup backfill); disabling master switch stops all timers");
    // ④ 记忆工具（M1/M4）：可运行时开关（tools 模块）
    let toolsDispose = null;
    // 继承清单（L5）需要技能根目录与插件版本；两者由 syncTools 与 syncCommands 共用。
    const inheritOptions = {
        skillsRoot: config.evolve.skillSynthesis.skillsRoot,
        pluginVersion: readPluginVersion(),
    };
    // 经验库（Harness² library）：条目落在 <storageRoot>/library，与 inheritance/ 并列，
    // 这样一次备份能同时带走台账、清单和经验树。
    const libraryRoot = defaultLibraryRoot(dir);
    // 自我课程设置（M20）：shell 由命令/工具自己从 ctx 里取，这里只传配置。
    const curriculumOptions = config.evolve.curriculum;
    const syncTools = () => {
        const want = readModule("tools");
        if (want && !toolsDispose) {
            toolsDispose = registerMemoryTools(ctx, store, config.searchLimit, runCompact, inheritOptions, curriculumOptions, () => ctx.get?.("shell", false), inheritOptions.skillsRoot || null, libraryRoot);
            log("tools enabled");
        }
        else if (!want && toolsDispose) {
            toolsDispose();
            toolsDispose = null;
            log("tools disabled");
        }
    };
    syncTools();
    // ⑤ 召回注入（M3）：agent/pre-step 自动注入相关记忆
    const recallSettings = {
        strategy: config.recall.strategy === "hybrid" ? "hybrid" : "keyword",
        maxResults: config.recall.maxResults,
        scoreThreshold: config.recall.scoreThreshold,
        timeoutMs: config.recall.timeoutMs,
    };
    const recall = new RecallService(store, recallSettings, embeddingProvider);
    const recallController = {
        enabled: () => readModule("recall"),
        maxHits: config.recall.maxResults,
        maxChars: config.recall.maxInjectChars,
        debug: config.debug,
        // 经验库随召回一起进入上下文；它可以单独关闭，而不必连召回一起停。
        libraryRoot,
        library: {
            enabled: Boolean(config.recall.library?.enabled) && readModule("recall"),
            maxDomains: config.recall.library?.maxDomains ?? 5,
            maxEntries: config.recall.library?.maxEntries ?? 3,
            maxChars: config.recall.library?.maxChars ?? 600,
        },
    };
    installRecallInjection(ctx, recall, recallController);
    log("recall injection installed (strategy:", recallSettings.strategy, ")");
    // ⑥ CLI 命令（M5）：/memory（宿主提供 commands 服务时生效）；跟随总开关热切换注册/注销
    let commandsDispose = null;
    const syncCommands = () => {
        if (!state.enabled) {
            if (commandsDispose) {
                commandsDispose();
                commandsDispose = null;
                log("/memory command disabled");
            }
            return;
        }
        if (commandsDispose)
            return;
        commandsDispose = installMemoryCommands(ctx, store, {
            evolve: () => fullReview("manual"),
            isEnabled: () => state.enabled,
            stats: () => lastPump,
            compact: runCompact,
            inherit: inheritOptions,
            curriculum: curriculumOptions,
            // shell 延迟解析：命令/工具在真正执行时才需要它，而它可能比插件晚挂载
            shell: () => ctx.get?.("shell", false),
        });
        if (commandsDispose) {
            log("memory command installed (/memory)");
        }
        else {
            log("commands service unavailable in this host — skip /memory command");
        }
    };
    syncCommands();
    // ⑦ 热应用：settings/updated → 更新运行时状态（随时开关，无需重启）
    scope?.watch?.((next) => {
        // 全部设置热应用（就地深合并），不只是 review：设置页会渲染 evolve.* 的每一格，
        // 而此前只有 review 被回写，于是改 evolve.* 看着生效、实际要等重启——
        // 一个"改了没反应"的开关比没有这个开关更糟。
        mergeRuntimeConfig(config, next);
        state.enabled = next.enabled;
        state.modules = { ...next.modules };
        extractSettings.enabled = readModule("extract");
        recallSettings.strategy = config.recall.strategy === "hybrid" ? "hybrid" : "keyword";
        recallSettings.maxResults = config.recall.maxResults;
        recallSettings.scoreThreshold = config.recall.scoreThreshold;
        recallSettings.timeoutMs = config.recall.timeoutMs;
        recallController.maxHits = config.recall.maxResults;
        recallController.maxChars = config.recall.maxInjectChars;
        recallController.debug = config.debug;
        recallController.library.enabled = Boolean(config.recall.library?.enabled) && readModule("recall");
        recallController.library.maxDomains = config.recall.library?.maxDomains ?? 5;
        recallController.library.maxEntries = config.recall.library?.maxEntries ?? 3;
        recallController.library.maxChars = config.recall.library?.maxChars ?? 600;
        syncTools();
        syncCommands(); // 总开关关闭 → 注销 /memory 命令；打开 → 重新注册
        // 任何运行时配置变化 → 统一重挂功能定时器（关闭总开关=全部定时器立即停止）
        syncSchedulers();
        log("runtime config applied:", "enabled=", next.enabled, "modules=", JSON.stringify(next.modules));
    });
    // ⑧ 记忆浏览器数据通道（设置页前端无需 session 即可读取/操作记忆）：
    //    · DSH ≤0.1.6：settings.register 的专用命名空间 dsh-self-improved-browser
    //      （snapshot=快照 JSON，action=前端发来的操作）
    //    · DSH 0.1.7+：register 被删，命名空间改由插件 Config 派生，且只有 .volatile() 字段
    //      会对 Web 端可见，于是快照/操作/表单回读都走 Config.ui 这一个字段。
    //      读值经 `.get()`，写值经 `ctx.settings.update()`（写 volatile 字段不重挂插件，
    //      loader 只更新引用并发 loader/volatile-update）。
    const browserNs = settingsNamespace("dsh-self-improved-browser");
    const BrowserSchema = z.object({
        snapshot: z.string().default("{}"),
        action: z.string().default(""),
        detail: z.string().default(""),
    });
    const browserScope = ctx.settings?.register ? ctx.settings.register(browserNs, BrowserSchema) : null;
    const entryId = ctx.fiber?.entry?.options?.id ?? ns;
    const uiRef = isVolatileRef(config.ui) ? config.ui : null;
    const readUi = () => { try {
        return uiRef ? uiRef.get() : null;
    }
    catch {
        return null;
    } };
    const canUpdate = Boolean(uiRef) && typeof ctx.settings?.update === "function";
    let uiWriteChain = Promise.resolve();
    /** 把一批 ui 字段写回 Config.ui（整对象覆盖，volatile 引用按值替换；串行队列防并发丢更新）。 */
    const writeUi = (patch) => {
        if (!canUpdate)
            return Promise.resolve(false);
        const task = uiWriteChain.then(() => {
            try {
                return Promise.resolve(ctx.settings.update(entryId, { ui: { ...readUi(), ...patch } })).then(() => true, () => false);
            }
            catch {
                return false;
            }
        });
        uiWriteChain = task.then(() => undefined, () => undefined);
        return task;
    };
    /** 剥掉 volatile 引用，得到可 JSON 化的纯值。 */
    const plainValue = (value) => {
        if (isVolatileRef(value))
            return plainValue(value.get());
        if (Array.isArray(value))
            return value.map(plainValue);
        if (value && typeof value === "object") {
            const out = {};
            for (const [key, child] of Object.entries(value))
                out[key] = plainValue(child);
            return out;
        }
        return value;
    };
    /**
     * 当前生效配置的纯值 JSON——0.1.7 上设置页表单的唯一数据来源。
     * 必须排除 `ui` 子树：`ui.config` 存的就是本函数上一次的输出，带上它会让
     * 值自引用，每次 settings.update 都把整段 JSON 再转义一层（实测 10 余轮即
     * 膨胀到 48 MB，load 时解析耗尽堆）。
     */
    const plainOwnConfig = () => {
        try {
            const plain = plainValue(config);
            if (plain && typeof plain === "object")
                delete plain.ui;
            return JSON.stringify(plain);
        }
        catch {
            return "{}";
        }
    };
    let lastSnapshotJson = "";
    let lastHandledAction = "";
    let lastServedWant = "";
    let lastHandledSet = "";
    /** 把快照推给设置页；clearAction 用于确认已处理的操作，避免重挂后重复执行。 */
    const publishSnapshot = (json, clearAction) => {
        if (json !== lastSnapshotJson || clearAction) {
            lastSnapshotJson = json;
            if (browserScope?.replace) {
                browserScope.replace({ snapshot: json, action: clearAction ? "" : readUi()?.action ?? "" }).catch(() => { });
                return;
            }
            writeUi(clearAction ? { snapshot: json, action: "" } : { snapshot: json });
        }
    };
    const refreshBrowserSnapshot = (force) => {
        try {
            if (force)
                lastSnapshotJson = "";
            publishSnapshot(JSON.stringify(browserSnapshot(store, config.evolve.skillSynthesis?.skillsRoot)), false);
        }
        catch {
            /* noop */
        }
    };
    const handleBrowserAction = (raw) => {
        if (!raw || raw === lastHandledAction)
            return;
        lastHandledAction = raw;
        try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const action = JSON.parse(raw);
            // 详情：按需返回完整记忆（快照里内容是截断的）
            if (action.op === "detail" && typeof action.id === "string") {
                const m = store.getMemory(action.id);
                if (m) {
                    const detail = JSON.stringify(m);
                    if (uiRef) {
                        writeUi({ action: "", detail, snapshot: lastSnapshotJson });
                        return;
                    }
                    browserScope
                        .replace({ snapshot: lastSnapshotJson, action: "", detail })
                        .catch(() => { });
                }
                return; // 详情不需要刷新快照
            }
            if (action.op === "forget" && typeof action.id === "string") {
                store.forgetMemory(action.id);
                log("browser action: forget", action.id.slice(0, 8));
            }
            else if (action.op === "correct" && typeof action.id === "string" && typeof action.content === "string") {
                const old = store.getMemory(action.id);
                if (old) {
                    store.insertMemory({ kind: old.kind, content: action.content, importance: old.importance, supersedes: old.id });
                    store.setMemoryStatus(old.id, "corrected");
                    log("browser action: correct", action.id.slice(0, 8));
                }
            }
            else if (action.op === "deleteSkill" && typeof action.name === "string") {
                if (deleteSkill(action.name, config.evolve.skillSynthesis.skillsRoot)) {
                    log("browser action: deleteSkill", action.name);
                }
            }
        }
        catch {
            /* noop */
        }
        if (uiRef)
            lastSnapshotJson = "";
        refreshBrowserSnapshot(true);
        publishSnapshot(lastSnapshotJson, true);
    };
    /** 设置页表单提交：把 ops 翻译成 settings.update 的补丁（unset 回落 schema 默认值）。 */
    const applyClientOps = async (raw) => {
        let ops = null;
        try {
            const parsed = JSON.parse(raw);
            ops = Array.isArray(parsed?.ops) ? parsed.ops : null;
        }
        catch {
            ops = null;
        }
        await writeUi({ set: "" }); // 先确认收到，重挂后不会重复应用
        if (!ops?.length)
            return;
        let defaults = {};
        try {
            defaults = plainValue(Config({}));
        }
        catch {
            defaults = {};
        }
        const patch = {};
        for (const op of ops) {
            if (!op || !Array.isArray(op.path) || op.path.length === 0)
                continue;
            const parent = op.path.slice(0, -1).reduce((node, key) => (node[key] ??= {}), patch);
            const leaf = op.path[op.path.length - 1];
            if (op.op === "unset") {
                const fallback = op.path.reduce((node, key) => (node == null ? void 0 : node[key]), defaults);
                if (fallback === void 0)
                    delete parent[leaf];
                else
                    parent[leaf] = fallback;
                continue;
            }
            parent[leaf] = op.value;
        }
        if (Object.keys(patch).length === 0)
            return;
        try {
            const entry = ctx.fiber?.entry;
            const editor = ctx.get("configEditor");
            if (editor && entry) {
                await editor.edit(entry, (current) => deepMergePatch(current, patch));
                log("settings saved via configEditor for entry:", entryId);
            } else {
                await ctx.settings.update(entryId, patch);
            }
        }
        catch (error) {
            log("settings update rejected:", String(error));
        }
    };
    /** 0.1.7：把设置页写下的请求（操作/提交/快照请求）取出来执行。 */
    const pumpUi = () => {
        if (!uiRef)
            return;
        const ui = readUi();
        if (!ui)
            return;
        if (ui.action && ui.action !== lastHandledAction) {
            handleBrowserAction(ui.action);
            return;
        }
        if (ui.set && ui.set !== lastHandledSet) {
            lastHandledSet = ui.set;
            void applyClientOps(ui.set);
            return;
        }
        if (ui.want && ui.want !== lastServedWant) {
            lastServedWant = ui.want;
            writeUi({ config: plainOwnConfig() });
            refreshBrowserSnapshot(true);
        } else {
            const patch = {};
            if (!ui.config || ui.config === "{}") {
                patch.config = plainOwnConfig();
            }
            if (!ui.snapshot || ui.snapshot === "{}") {
                refreshBrowserSnapshot(true);
            }
            if (Object.keys(patch).length > 0) {
                writeUi(patch);
            }
        }
    };
    let browserTimer = null;
    if (browserScope) {
        browserScope.watch?.((next, _prev) => {
            if (next.action)
                handleBrowserAction(next.action);
        });
        refreshBrowserSnapshot(true);
        browserTimer = setInterval(() => refreshBrowserSnapshot(false), 60_000);
        browserTimer.unref?.();
    }
    ctx.on("loader/volatile-update", () => pumpUi());
    ctx.on("settings/updated", () => pumpUi());
    pumpUi();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx.on("dispose", () => { if (browserTimer)
        clearInterval(browserTimer); });
    log("memory browser channel ready (legacy=", Boolean(browserScope), "volatile=", Boolean(uiRef), ")");
    // ⑥ 后台管线（M2 起：extract/consolidate/evolve，dsh-schedule 驱动）
    // 注：M0 已确认 schedule 服务不在 headless base 装配中，引入时需按装配判断
    log("dsh-self-improved 已加载（M5 完整版）");
}
//# sourceMappingURL=index.js.map
