/**
 * 记忆工具模块（M1/M4）：memory_search / conversation_search / memory_correct / memory_forget。
 * 返回注销函数（运行时开关工具组用）。
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { join } from "node:path";
import { adoptManifest, buildManifest, defaultManifestPath, readManifest, verifyManifest, writeManifest } from "./inherit.js";
import { archiveTasks, distillExercise, runExercise, validateScaffold, verificationCommands } from "./curriculum.js";
import { COMPONENTS, SURFACE_COMPONENTS, VERDICTS, componentToKind, diffSummary, formatExperience, gradeEdit, normalizeComponent, parseExperience } from "./harness2.js";
import { validateClaims } from "./harness2.js";
import { ExperienceLibrary, hasExperience, inventory, listDomains } from "./library.js";
import { readFileSync } from "node:fs";
/** 一条修订是否已经声明了"动了哪个组件 + 证据支持什么"。 */
const hasClaim = (r) => Boolean(r && (r.component || r.verdict || r.lesson));
export function registerMemoryTools(ctx, store, defaultLimit, compact, inherit, curriculum, shell, skillsDir, libraryRoot) {
    const disposers = [];
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_search",
        description: "在长期记忆库中搜索结构化记忆（事实/偏好/事件/指令）。当你需要回忆跨会话的历史信息、用户偏好、过往决策时使用。",
        parameters: {
            query: { type: "string", description: "关键词或一句话描述", required: true },
            kind: {
                type: "string",
                description: "记忆类型过滤：fact 事实 / preference 偏好 / event 事件 / instruction 指令（可选）",
            },
            limit: { type: "integer", description: "返回条数上限" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    hits: {
                        type: "array",
                        items: { type: "json" },
                        required: true,
                    },
                },
            },
            render: (_args, value) => renderMemoryHits(value),
        },
        async execute(args) {
            const limit = typeof args.limit === "number" ? args.limit : defaultLimit;
            const hits = store.searchMemories(String(args.query), { limit });
            if (typeof args.kind === "string" && args.kind) {
                return {
                    hits: hits
                        .filter((h) => h.kind === args.kind)
                        .map((h) => ({ id: h.id, kind: h.kind, content: h.content, importance: h.importance })),
                };
            }
            return { hits: hits.map((h) => ({ id: h.id, kind: h.kind, content: h.content, importance: h.importance })) };
        },
    })));
    disposers.push(ctx.tools.register(defineTool({
        name: "conversation_search",
        description: "在全部历史会话原文中全文搜索（复用 DSH 会话全文索引）。当你需要找到某次对话的原始表述或细节时使用。",
        parameters: {
            query: { type: "string", description: "全文检索关键词", required: true },
            limit: { type: "integer", description: "返回条数上限" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    hits: {
                        type: "array",
                        items: { type: "json" },
                        required: true,
                    },
                },
            },
            render: (_args, value) => renderConversationHits(value),
        },
        async execute(args) {
            const limit = typeof args.limit === "number" ? args.limit : defaultLimit;
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const sessionQuery = ctx.sessionQuery;
                const page = await sessionQuery.searchSessions({
                    query: String(args.query),
                    limit,
                });
                const items = page?.items ?? [];
                return {
                    hits: items.map((hit) => {
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        const h = hit;
                        return {
                            sessionId: String(h.id ?? h.sessionId ?? ""),
                            title: h.title ? String(h.title) : "",
                            snippet: h.snippet ? String(h.snippet) : "",
                        };
                    }),
                };
            }
            catch (error) {
                return { hits: [], error: String(error) };
            }
        },
    })));
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_correct",
        description: "纠正一条记忆：把新内容写入（supersedes 指向旧记忆），旧记忆标记为 corrected。用户明确纠正你记住的内容时使用。",
        parameters: {
            memory_id: { type: "string", description: "要纠正的旧记忆 id", required: true },
            new_content: { type: "string", description: "纠正后的内容（一句话）", required: true },
            kind: { type: "string", description: "新记忆类型（可选，默认沿用旧记忆类型）" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: { new_id: { type: "string" }, error: { type: "string" } },
            },
            render: (_args, value) => [{ type: "text", text: value.new_id ? `已纠正记忆，新 id: ${value.new_id}` : `纠正失败：${value.error}` }],
        },
        async execute(args) {
            const old = store.getMemory(String(args.memory_id));
            if (!old)
                return { error: "未找到该记忆" };
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const kind = args.kind || old.kind;
            const record = store.insertMemory({
                kind,
                content: String(args.new_content),
                importance: old.importance,
                supersedes: old.id,
            });
            store.setMemoryStatus(old.id, "corrected");
            return { new_id: record.id };
        },
    })));
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_forget",
        description: "遗忘一条记忆（标记 forgotten，不再参与检索与注入）。",
        parameters: {
            memory_id: { type: "string", description: "要遗忘的记忆 id", required: true },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: { ok: { type: "boolean" } },
            },
            render: (_args, value) => [{ type: "text", text: value.ok ? "已遗忘该记忆" : "未找到该记忆" }],
        },
        async execute(args) {
            return { ok: store.forgetMemory(String(args.memory_id)) };
        },
    })));
    // 积压清理工具：让 agent 能自行触发维护，而不是只有用户敲 /memory compact 才可达。
    // 默认 dryRun=true——预览免费且不写入，要真正合并必须显式传 false。
    // 权限上这并不越界：插件早已允许 agent 自行调用 memory_forget（破坏性）与 memory_correct，
    // 而本工具只会合并、从不丢弃。
    if (compact) {
        disposers.push(ctx.tools.register(defineTool({
            name: "memory_compact",
            description: "合并记忆库中已存在的近似重复记忆（积压清理，提取期去重看不到它们）。默认为预览：只列出候选簇，不调用模型也不写入。确认后才传 dryRun=false 执行。合并非破坏性——写出合并句并在旧记忆上记 supersedes，被合并的旧记忆标记为 corrected，可追溯。",
            parameters: {
                dryRun: { type: "boolean", description: "只列候选簇，不调用模型也不写入（默认 true）" },
                maxMerges: { type: "integer", description: "最多合并多少个簇（默认 10）" },
            },
            output: {
                schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        clusters: { type: "integer" },
                        merged: { type: "integer" },
                        written: { type: "integer" },
                        kept: { type: "integer" },
                        retired: { type: "integer" },
                        calls: { type: "integer" },
                        errors: { type: "integer" },
                        dryRun: { type: "boolean" },
                        details: { type: "array", items: { type: "json" } },
                    },
                },
                render: (_args, value) => renderCompact(value),
            },
            async execute(args) {
                const dryRun = args.dryRun !== false; // 默认只预览
                const maxMerges = typeof args.maxMerges === "number" ? args.maxMerges : 10;
                const report = await compact({ dryRun, maxMerges });
                return { ...report, details: report.details.slice(0, 20) };
            },
        })));
    }
    // 修订台账（M17）：论文 §3.5.4 要求每个被保留的变更都能连回证据、使用与效果。
    // 让 agent 能自己读写它，否则台账又会退化成只有人记得的散文。
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_revision",
        description: "L4 修订台账：记录/查看被保留的变更及其证据、门槛结果与实测效果。op=record 记录一条修订；op=effect 补测效果；op=revert 标记撤销；op=list（默认）查看。当你要改动这个插件的自身行为时，先用它查是否已有相关修订，保留后再补效果测量。带 component/verdict/cue/lesson 记录即成为一条可迁移经验（Harness² 语义）。",
        parameters: {
            op: { type: "string", description: "record 记录 / effect 补测效果 / revert 标记撤销 / list 查看（默认）" },
            id: { type: "string", description: "op=effect/revert 时的修订 id" },
            title: { type: "string", description: "op=record：变更的名字" },
            summary: { type: "string", description: "op=record：改了什么" },
            motivation: { type: "string", description: "op=record：触发它的观察或测量" },
            evidenceIds: { type: "array", items: { type: "string" }, description: "op=record：产出它的记忆 id" },
            gate: { type: "string", description: "op=record：保留门槛名（如 regression）" },
            gateRef: { type: "string", description: "op=record：门槛对照物（如冻结任务集哈希）" },
            gateResult: { type: "string", description: "op=record：门槛结果 pass/fail" },
            validationScope: { type: "string", description: "op=record：实际验证到了什么" },
            uncertainty: { type: "string", description: "op=record：仍未证实的是什么" },
            cost: { type: "string", description: "op=record：代价" },
            component: { type: "string", description: "op=record：这条变更动的是哪个可编辑组件（system-prompt/guardrails/memory/skills/tool-guidance/scripts/subagents/plugins）" },
            verdict: { type: "string", description: "op=record：证据支持什么（helped/hurt/no observed effect/confounded）。多个组件同时改动或只有一次观察时，必须用 confounded" },
            cue: { type: "string", description: "op=record：这条经验适用的『局面形状』，要能在别的事情上触发，不要写本次任务的事实" },
            lesson: { type: "string", description: "op=record：可迁移的操作，必须点名它关心的组件" },
            confidence: { type: "string", description: "op=record：high/medium/low，以及理由" },
            effectMetric: { type: "string", description: "op=effect：指标名" },
            effectBefore: { type: "number", description: "op=effect：改变前的取值" },
            effectAfter: { type: "number", description: "op=effect：改变后的取值" },
            limit: { type: "integer", description: "op=list：返回条数（默认 20）" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    revisions: { type: "array", items: { type: "json" } },
                    revision: { type: "json" },
                },
            },
            render: (_args, value) => [{ type: "text", text: renderLedger(value) }],
        },
        async execute(args) {
            const op = String(args.op ?? "list");
            if (op === "list") {
                const rows = store.listRevisions({ limit: typeof args.limit === "number" ? args.limit : 20 });
                return { revisions: rows, claims: rows.filter(hasClaim).length };
            }
            if (op === "record") {
                const title = args.title ?? args.summary;
                if (!title)
                    throw new Error("op=record 需要 title 或 summary");
                // Harness² 纪律：一条 lesson 必须点名组件、必须有 cue，且不能只靠
                // confounded 的行成立。校验放在写入之前——写进台账再说是"记错了"，
                // 比一开始就拒绝更糟，因为后续任务会读到这条假经验。
                if (args.lesson || args.cue || args.component || args.verdict) {
                    const check = validateClaims({ ...args, source: "lesson" });
                    if (!check.ok)
                        throw new Error(`claim 不成立：${check.errors.join("；")}`);
                }
                return { revision: store.insertRevision({ ...args, title: String(title) }) };
            }
            const id = String(args.id ?? "");
            if (!id)
                throw new Error(`op=${op} 需要 id`);
            const patch = op === "revert"
                ? { status: "reverted" }
                : op === "effect"
                    ? { effectMetric: String(args.effectMetric ?? ""), effectBefore: typeof args.effectBefore === "number" ? args.effectBefore : null, effectAfter: typeof args.effectAfter === "number" ? args.effectAfter : null }
                    : op === "grade"
                        ? Object.fromEntries(Object.entries({
                            verdict: args.verdict === undefined ? undefined : String(args.verdict),
                            confidence: args.confidence === undefined ? undefined : String(args.confidence),
                            validationScope: args.validationScope === undefined ? undefined : String(args.validationScope),
                            uncertainty: args.uncertainty === undefined ? undefined : String(args.uncertainty),
                        }).filter(([, v]) => v !== undefined))
                        : null;
            if (!patch)
                throw new Error(`未知 op：${op}（应为 record/effect/grade/revert/list）`);
            if (op === "grade") {
                if (Object.keys(patch).length === 0)
                    throw new Error("op=grade 至少需要 verdict/confidence/validationScope/uncertainty 之一");
                const check = validateClaims({ ...patch, cue: "x", lesson: "x", source: "grade" });
                // cue/lesson 是占位：这一步只校验 verdict 词表，不要求它承担 lesson 的完整性。
                if (!check.ok && check.errors.some((e) => e.startsWith("verdict")))
                    throw new Error(`claim 不成立：${check.errors.join("；")}`);
            }
            const updated = store.updateRevision(id, patch);
            if (!updated)
                throw new Error(`找不到修订 ${id}`);
            return { revision: updated };
        },
    })));
    // Harness² 采纳：把"可编辑面"与"经验语法"显式化。
    // 此前这个插件只会说"学到了什么"，说不出"学到的是关于哪个组件的"，于是同一条经验
    // 既无法被复核，也无法在改另一个组件时被拦住。这个工具补上这两件事。
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_harness",
        description: "可编辑面与经验语法（Harness² 语义）。op=surface（默认）列出 8 个可编辑组件及其在本实例的文件类别；op=grade 按证据给一次改动定 verdict（多组件同时改动或只有一次观察 → confounded）；op=lessons 列出已声明组件与结论的修订（可迁移经验）；op=ack 点名一条 lesson 已被应用到哪次任务，让「记住了」和「用上了」分开计数。",
        parameters: {
            op: { type: "string", description: "surface 组件面 / grade 定 verdict / lessons 经验列表 / ack 标记已应用" },
            component: { type: "string", description: "组件名，见 op=surface 的清单" },
            componentsChanged: { type: "integer", description: "op=grade：这次改动同时动了几个组件" },
            observations: { type: "integer", description: "op=grade：有多少次独立观察支撑" },
            improved: { type: "boolean", description: "op=grade：是否观察到变好" },
            regressed: { type: "boolean", description: "op=grade：是否观察到变差" },
            id: { type: "string", description: "op=ack：要标记的修订 id（可用前缀）" },
            appliedTo: { type: "string", description: "op=ack：这条 lesson 被应用到哪次任务/会话" },
            limit: { type: "integer", description: "op=lessons：返回条数（默认 20）" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    surface: { type: "json" },
                    components: { type: "array", items: { type: "string" } },
                    verdicts: { type: "array", items: { type: "string" } },
                    grade: { type: "string" },
                    revisions: { type: "array", items: { type: "json" } },
                    revision: { type: "json" },
                    skills: { type: "array", items: { type: "string" } },
                },
            },
        },
        async execute(args) {
            const op = String(args.op ?? "surface");
            if (op === "surface") {
                // 本实例真实存在的可编辑面：技能目录由调用方注入（skillsDir），不存在就明说，
                // 而不是列出一个不存在的目录让调用方以为能写。
                const kinds = {};
                for (const component of COMPONENTS)
                    kinds[component] = componentToKind(component);
                return {
                    surface: { groups: SURFACE_COMPONENTS, kinds, skillsDir: skillsDir ?? null },
                    components: [...COMPONENTS],
                    verdicts: [...VERDICTS],
                };
            }
            if (op === "grade") {
                const verdict = gradeEdit({
                    componentsChanged: Number(args.componentsChanged ?? 1),
                    observations: Number(args.observations ?? 1),
                    improved: Boolean(args.improved),
                    regressed: Boolean(args.regressed),
                });
                return { grade: verdict, verdicts: [...VERDICTS] };
            }
            if (op === "lessons") {
                const rows = store.listRevisions({ limit: typeof args.limit === "number" ? args.limit : 20 }).filter(hasClaim);
                const component = normalizeComponent(args.component);
                const filtered = component ? rows.filter((r) => r.component === component) : rows;
                return { revisions: filtered };
            }
            if (op === "ack") {
                const raw = String(args.id ?? "");
                if (!raw)
                    throw new Error("op=ack 需要 id");
                const all = store.listRevisions({ limit: 500 });
                const hit = all.find((r) => r.id === raw) ?? all.find((r) => r.id.startsWith(raw));
                if (!hit)
                    throw new Error(`找不到修订 ${raw}`);
                // ack 不改 verdict：应用了不等于有效。它只在 validationScope 里留一行出处，
                // 这样"这条经验被用过几次"可数，而"它有没有用"仍要等效果测量。
                const note = `applied: ${String(args.appliedTo ?? "").trim() || "(未指明)"}`;
                const scope = hit.validationScope ? `${hit.validationScope}\n${note}` : note;
                const updated = store.updateRevision(hit.id, { validationScope: scope });
                return { revision: updated };
            }
            throw new Error(`未知 op：${op}（应为 surface/grade/lessons/ack）`);
        },
    })));
    // Harness² library：一条经验没有产出它的那份配置就无法复现。
    // 台账记"哪个组件、证据支持什么"，library 记"当时的整棵树长什么样"。
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_library",
        description: "经验库（Harness² library）：把一次被采纳的配置连同其完整组件树存进某个 domain，而不是存一段摘要。op=add 存入（必须带完整经验 cue/lesson/evidence）；op=index 查看该 domain 的 INDEX.md；op=show 读回某个条目的完整树；op=forget 删除条目；op=list 列出所有 domain。下次遇到同 domain 的问题时，先 op=index 再 op=show 把当时那棵树整棵取回来。",
        parameters: {
            op: { type: "string", description: "add 存入 / index 查看索引（默认）/ show 读回条目 / forget 删除 / list 列出 domain" },
            domain: { type: "string", description: "经验所属领域，如 dsh-plugin、db-migration；不同领域彼此不可见" },
            task: { type: "string", description: "op=add/show/forget：该经验的标识（通常是用例/任务 id）" },
            why: { type: "string", description: "op=add：为什么选择这份配置" },
            cue: { type: "string", description: "op=add：这条经验适用的局面形状" },
            lesson: { type: "string", description: "op=add：可迁移的操作，必须点名组件" },
            evidence: { type: "string", description: "op=add：支撑这条经验的证据" },
            confidence: { type: "string", description: "op=add：high/medium/low 及理由" },
            tree: { type: "json", description: "op=add：对象，相对路径 → 文件内容；这是要被整棵保留下来的配置" },
            limit: { type: "integer", description: "op=list：返回条数（默认 50）" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    entry: { type: "string" },
                    index: { type: "string" },
                    text: { type: "string" },
                    tree: { type: "json" },
                    entries: { type: "array", items: { type: "string" } },
                    domains: { type: "array", items: { type: "string" } },
                    removed: { type: "boolean" },
                },
            },
            render: (_args, value) => [{ type: "text", text: value.text ?? value.entry ?? value.index ?? "" }],
        },
        async execute(args) {
            const op = String(args.op ?? "index");
            const root = libraryRoot;
            const domain = String(args.domain ?? "").trim();
            if (!root)
                throw new Error("storageRoot 未配置，经验库没有落盘位置");
            if (op === "list") {
                const domains = listDomains(root).slice(0, typeof args.limit === "number" ? args.limit : 50);
                return {
                    domains,
                    text: domains.length ? domains.map((d) => `- ${d}`).join("\n") : "_(belum ada domain)_",
                };
            }
            if (!domain)
                throw new Error(`op=${op} 需要 domain`);
            const lib = new ExperienceLibrary(root, domain);
            if (op === "index") {
                // Membaca indeks yang ada tidak boleh menulis apa pun; hanya domain kosong
                // yang perlu dibuatkan indeks supaya jawabannya tidak berupa file hilang.
                if (!lib.exists())
                    lib.rebuildIndex();
                return { index: lib.index, entries: lib.entries(), text: readFileSync(lib.index, "utf8") };
            }
            if (op === "show") {
                const task = String(args.task ?? "").trim();
                if (!task)
                    throw new Error("op=show 需要 task");
                const tree = lib.treeOf(task);
                if (Object.keys(tree).length === 0)
                    throw new Error(`找不到条目 ${task}（domain ${domain}）`);
                const exp = lib.experienceOf(task);
                const head = [`# ${task}`, `domain: ${domain}`, `files: ${inventory(tree)}`];
                for (const f of ["cue", "lesson", "evidence", "confidence"])
                    if (exp[f])
                        head.push(`${f}: ${exp[f]}`);
                return { tree, text: head.join("\n") };
            }
            if (op === "forget") {
                const task = String(args.task ?? "").trim();
                if (!task)
                    throw new Error("op=forget 需要 task");
                const removed = lib.forget([task]);
                return { removed, entries: lib.entries(), text: `forget ${task}: ${removed ? "dihapus" : "tidak ada"}` };
            }
            if (op === "add") {
                const task = String(args.task ?? "").trim();
                if (!task)
                    throw new Error("op=add 需要 task");
                const experience = { cue: args.cue, lesson: args.lesson, evidence: args.evidence, confidence: args.confidence };
                if (!hasExperience(experience))
                    throw new Error("op=add 需要完整经验：cue、lesson、evidence 三项都不能空（只有树、没有可迁移经验 = 快照，不是知识）");
                const entry = lib.add(task, args.tree ?? {}, { why: String(args.why ?? ""), experience });
                if (!entry)
                    throw new Error("op=add 没有可存的 tree");
                return { entry, entries: lib.entries(), text: `tersimpan: ${entry}` };
            }
            throw new Error(`未知 op：${op}（应为 add/index/show/forget/list）`);
        },
    })));
    // L5 继承清单（M18）：让改进跨实例存活，而不是随进程消失。
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_manifest",
        description: "L5 继承清单：把当前改进状态导出为可校验的清单（记忆 + 修订台账 + 技能 + 门槛），或从清单导入到本实例。op=export 导出（默认写入 storageRoot/inheritance/manifest.json）；op=inspect 只校验并查看；op=adopt 导入（默认演练，apply=true 才写入）。导入是纯增量的：绝不覆盖已有记忆、修订或技能。",
        parameters: {
            op: { type: "string", description: "export 导出 / inspect 查看 / adopt 导入（默认 export）" },
            path: { type: "string", description: "清单路径；op=inspect/adopt 时必填，op=export 时默认 storageRoot/inheritance/manifest.json" },
            apply: { type: "boolean", description: "op=adopt：true 才真的写入，默认 false 只演练" },
            gateRef: { type: "string", description: "op=export：保留门槛的对照物，如冻结任务集哈希" },
            gateResult: { type: "string", description: "op=export：门槛结果 pass/fail" },
            gateTasks: { type: "integer", description: "op=export：门槛任务数" },
            dryRun: { type: "boolean", description: "op=export：true 则只在内存里构建，不写文件" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    manifest: { type: "json" },
                    report: { type: "json" },
                },
            },
            render: (_args, value) => [{ type: "text", text: renderManifest(value) }],
        },
        async execute(args) {
            const op = String(args.op ?? "export");
            const create = (previous, adoptedFrom) => buildManifest(store, {
                skillsRoot: inherit?.skillsRoot ?? "",
                pluginVersion: inherit?.pluginVersion ?? "",
                previous,
                adoptedFrom,
                gate: { name: "regression", ref: String(args.gateRef ?? ""), result: String(args.gateResult ?? ""), tasks: typeof args.gateTasks === "number" ? args.gateTasks : 0 },
            });
            const defaultPath = defaultManifestPath(store.dir);
            const adoptedFrom = () => {
                try {
                    return readManifest(join(store.dir, "inheritance", "adopted.json"))?.digest ?? null;
                }
                catch { return null; }
            };
            if (op === "export") {
                let previous;
                try {
                    previous = readManifest(defaultPath);
                }
                catch (e) {
                    throw new Error(`已有清单无法读取：${e.message}`);
                }
                const manifest = create(previous, adoptedFrom());
                const path = String(args.path ?? defaultPath);
                if (args.dryRun !== true)
                    writeManifest(manifest, path);
                const { memories, skills, ...cleanManifest } = manifest;
                return { manifest: { ...cleanManifest, path, written: args.dryRun !== true } };
            }
            const path = String(args.path ?? "");
            if (!path)
                throw new Error(`op=${op} 需要 path`);
            const target = readManifest(path);
            if (!target)
                throw new Error(`找不到清单 ${path}`);
            if (!verifyManifest(target).ok)
                throw new Error("清单摘要不符，拒绝使用");
            if (op === "inspect") {
                const { memories, skills, ...cleanTarget } = target;
                return { manifest: { ...cleanTarget, path, verified: true } };
            }
            if (op !== "adopt")
                throw new Error(`未知 op：${op}（应为 export/inspect/adopt）`);
            const report = adoptManifest(store, target, { apply: args.apply === true, skillsRoot: inherit?.skillsRoot ?? "" });
            if (args.apply === true) {
                try {
                    writeManifest(target, join(store.dir, "inheritance", "adopted.json"));
                }
                catch { /* 血缘记录失败不影响已完成的导入 */ }
            }
            return { report: { ...report, memories: report.memories.length, target: target.digest.slice(0, 20) } };
        },
    })));
    // 自我课程（M20）：提议 → 脚手架 → 执行 → 蒸馏。
    // 执行走宿主 ctx.shell（沙箱由宿主负责），因为插件自己 spawn 会绕过沙箱。
    // 生产任务（requires_approval=1）只有 op=run 才会执行，永远不会被自动跑。
    disposers.push(ctx.tools.register(defineTool({
        name: "memory_curriculum",
        description: "L3 自我课程：把自己反复失败的经验变成一道带可执行检查的练习。op=list 列出练习；op=show 看详情；op=scaffold 注册脚手架（verification 里必须含至少一条可执行命令，否则被闸门拒绝）；op=run 执行验证命令并在通过后蒸馏成记忆+修订台账；op=archive 归档（保留记录但不再执行）。命中生产操作的任务只会作为提议存在，只有 op=run 才会执行。",
        parameters: {
            op: { type: "string", description: "list 列表 / show 详情 / scaffold 注册脚手架 / run 执行 / archive 归档（默认 list）" },
            id: { type: "string", description: "op=show/scaffold/run/archive 的任务 id（可用前缀）" },
            steps: { type: "array", items: { type: "string" }, description: "op=scaffold：练习步骤" },
            tools: { type: "array", items: { type: "string" }, description: "op=scaffold：涉及的工具" },
            verification: { type: "string", description: "op=scaffold：验证方式，必须含至少一条可执行命令（反引号包裹或行首）" },
            successCriteria: { type: "array", items: { type: "string" }, description: "op=scaffold：成功判据" },
            all: { type: "boolean", description: "op=archive：归档全部（而不是单个 id）" },
            limit: { type: "integer", description: "op=list：返回条数（默认 20）" },
        },
        output: {
            schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                    op: { type: "string" },
                    tasks: { type: "array", items: { type: "json" } },
                    task: { type: "json" },
                    scaffold: { type: "json" },
                    rollouts: { type: "array", items: { type: "json" } },
                    gate: { type: "json" },
                    result: { type: "json" },
                    archived: { type: "integer" },
                },
            },
            render: (_args, value) => renderCurriculum(value),
        },
        async execute(args) {
            const op = String(args.op ?? "list");
            const findTask = (id) => {
                const all = store.listCurriculumTasks({ limit: 500 });
                return all.find((t) => t.id === id) ?? all.find((t) => t.id.startsWith(String(id)));
            };
            if (op === "list")
                return { op, tasks: store.listCurriculumTasks({ limit: typeof args.limit === "number" ? args.limit : 20 }) };
            if (op === "show") {
                const task = findTask(args.id);
                if (!task)
                    throw new Error(`找不到练习 ${args.id}`);
                const scaffold = store.getScaffold(task.id);
                return {
                    op, task, scaffold: scaffold ?? null, rollouts: store.listRollouts(task.id).slice(-5),
                    gate: scaffold ? validateScaffold(scaffold) : { ok: false, reasons: ["没有脚手架"] },
                };
            }
            if (op === "scaffold") {
                const task = findTask(args.id);
                if (!task)
                    throw new Error(`找不到练习 ${args.id}`);
                const candidate = {
                    steps: args.steps ?? [], tools: args.tools ?? [],
                    verification: String(args.verification ?? ""), successCriteria: args.successCriteria ?? [],
                };
                const gate = validateScaffold(candidate);
                // 闸门是硬约束：没有可执行检查的脚手架不入库——入库就等于承认它以后会被"人工判成功"。
                if (!gate.ok)
                    return { op, gate, result: { written: false, reasons: gate.reasons } };
                store.insertScaffold({ taskId: task.id, ...candidate });
                if (task.status === "proposed")
                    store.updateCurriculumTask(task.id, { status: "ready" });
                return { op, gate, result: { written: true, commands: verificationCommands(candidate.verification) } };
            }
            if (op === "run") {
                const task = findTask(args.id);
                if (!task)
                    throw new Error(`找不到练习 ${args.id}`);
                const scaffold = store.getScaffold(task.id);
                // 显式 run = 用户/agent 的批准：requires_approval 任务唯一能被执行的方式
                const run = await runExercise(store, task, scaffold, typeof shell === "function" ? shell() : undefined, { explicit: true, timeoutMs: curriculum?.timeoutMs });
                const distilled = run.ok ? distillExercise(store, store.getCurriculumTask(task.id), run.rollout, scaffold) : null;
                return { op, result: { ok: run.ok, reason: run.reason ?? "", commands: run.commands ?? [], distilled } };
            }
            if (op === "archive")
                return { op, archived: archiveTasks(store, args.all === true ? undefined : [findTask(args.id)?.id ?? args.id]) };
            throw new Error(`未知 op：${op}（应为 list/show/scaffold/run/archive）`);
        },
    })));
    return () => { for (const d of disposers)
        d(); };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderCurriculum(value) {
    if (value?.result) {
        const r = value.result;
        if (value.op === "scaffold")
            return [{ type: "text", text: r.written ? `脚手架已入库，验证命令：${(r.commands ?? []).join(" && ")}` : `脚手架被闸门拒绝：${(r.reasons ?? []).join("；")}` }];
        const lines = [`执行结果：${r.ok ? "通过" : `未通过（${r.reason}）`}`];
        if (r.distilled)
            lines.push(`已蒸馏：记忆 ${String(r.distilled.memoryId ?? "").slice(0, 8)} / 修订 ${String(r.distilled.revisionId ?? "").slice(0, 8)}`);
        else if (r.distilled?.reason)
            lines.push(`未蒸馏：${r.distilled.reason}`);
        return [{ type: "text", text: lines.join("\n") }];
    }
    if (value?.op === "archive")
        return [{ type: "text", text: `已归档 ${value.archived ?? 0} 条练习` }];
    if (value?.task) {
        const t = value.task;
        const lines = [`${t.title}（${t.status}）  id ${t.id}`, `目标：${t.goal}`, `难度 ${t.difficulty} 分 ${Number(t.score ?? 0).toFixed(2)}${t.requiresApproval ? " ⚠ 需批准" : ""}`];
        if (value.scaffold)
            lines.push(`验证命令：${verificationCommands(value.scaffold.verification).join(" && ") || "（无）"}`);
        if (value.gate && value.gate.ok === false)
            lines.push(`闸门：拒绝 —— ${(value.gate.reasons ?? []).join("；")}`);
        for (const r of value.rollouts ?? [])
            lines.push(`  跑 ${r.kind} ${r.success ? "通过" : "未通过"} ${r.durationMs}ms`);
        return [{ type: "text", text: lines.join("\n") }];
    }
    const tasks = value?.tasks ?? [];
    if (tasks.length === 0)
        return [{ type: "text", text: "（没有练习；打开 evolve.curriculum.enabled 后会从没生效的经验里提议）" }];
    return [{ type: "text", text: tasks.map((t) => `[${t.status}] ${t.id.slice(0, 8)} 难度${t.difficulty} 分${Number(t.score ?? 0).toFixed(2)} ${t.title}${t.requiresApproval ? " ⚠" : ""}`).join("\n") }];
}
function renderManifest(value) {
    if (value?.report) {
        const r = value.report;
        return [
            r.applied ? "已导入继承清单" : "演练（未写入）",
            `  新增记忆 ${r.written?.memories ?? 0} / 跳过 ${r.skipped?.length ?? 0} / 新增修订 ${r.written?.revisions ?? 0} / 新增技能 ${r.written?.skills ?? 0}`,
            r.conflicts?.length ? `  技能冲突（已保留本地）：${r.conflicts.map((c) => c.name).join(", ")}` : "",
        ].filter(Boolean).join("\n");
    }
    const m = value?.manifest;
    if (!m)
        return "（没有内容）";
    return [
        `继承清单 第 ${m.generation} 代 · ${String(m.digest).slice(0, 20)}…${m.verified ? " · 摘要校验通过" : ""}`,
        `  记忆 ${m.counts.memories}（剔除凭据 ${m.counts.redacted}）· 修订 ${m.counts.revisions} · 技能 ${m.counts.skills}`,
        `  门槛 ${m.gate?.name || "-"} @ ${(m.gate?.ref || "-").slice(0, 12)} → ${m.gate?.result || "-"}`,
        m.path ? `  ${m.written === false ? "（演练，未写入）" : "已写入"}：${m.path}` : "",
    ].filter(Boolean).join("\n");
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderLedger(value) {
    if (value?.revisions) {
        const rows = value.revisions;
        if (rows.length === 0)
            return "（修订台账为空）";
        return rows.map((r) => formatRevisionLine(r)).join("\n");
    }
    if (value?.revision)
        return formatRevisionLine(value.revision);
    return "（没有内容）";
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatRevisionLine(r) {
    const effect = r.effectMetric
        ? `${r.effectMetric} ${r.effectBefore ?? "?"} → ${r.effectAfter ?? "?"}`
        : "效果未测";
    return `[${r.status}] ${r.title}\n   门槛 ${r.gate || "-"} @ ${(r.gateRef || "-").slice(0, 12)} → ${r.gateResult || "-"} | ${effect}`;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderCompact(value) {
    const lines = [
        `${value?.dryRun ? "候选" : "已处理"}：${value?.clusters ?? 0} 个近似重复簇`,
        value?.dryRun
            ? `最多可退休 ${value?.retired ?? 0} 条（仲裁可能全部拒绝）——未调用模型、未写入`
            : `合并 ${value?.merged ?? 0}（新写入 ${value?.written ?? 0}）/ 保留 ${value?.kept ?? 0} / 退休 ${value?.retired ?? 0} / 调用 ${value?.calls ?? 0}` +
                (value?.errors ? ` / 仲裁失败 ${value.errors} 次` : ""),
    ];
    for (const d of value?.details ?? [])
        lines.push(`  [${d.action}] ${d.size} 条：${String(d.content ?? d.preview ?? "").slice(0, 60)}` +
            (d.verdicts?.length ? `（裁决 ${d.verdicts.join(",")}）` : ""));
    return [{ type: "text", text: lines.join("\n") }];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderMemoryHits(value) {
    const hits = value?.hits ?? [];
    if (hits.length === 0)
        return [{ type: "text", text: "（没有找到相关记忆）" }];
    const lines = hits.map(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h, i) => `${i + 1}. [${h.kind}] ${h.content}（重要度 ${h.importance}/10，id: ${h.id}）`);
    return [{ type: "text", text: lines.join("\n") }];
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderConversationHits(value) {
    const hits = value?.hits ?? [];
    if (hits.length === 0)
        return [{ type: "text", text: "（没有找到相关对话）" }];
    const lines = hits.map(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (h, i) => `${i + 1}. [会话 ${h.sessionId}] ${h.title ? h.title + " — " : ""}${h.snippet}`);
    return [{ type: "text", text: lines.join("\n") }];
}
//# sourceMappingURL=tools.js.map