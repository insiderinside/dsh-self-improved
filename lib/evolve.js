/**
 * 自进化模块（M4）：
 * 1) 遗忘衰减：importance × recency × access 评分，低于阈值标记 decayed；过期 forgotten 清理；
 * 2) 技能合成：把高价值记忆（指令/事件）提炼为可复用 SOP，写入 dsh-skill 文件系统仓库
 *    （$DSH_HOME/skills/<name>/SKILL.md，YAML frontmatter；dsh-skill-filesystem watch 自动加载）。
 */
import { SKILL_OWNER_FILE } from "./inherit.js";
import { mkdirSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
export const SKILL_SYSTEM_PROMPT = `你是技能提炼器。基于用户与 AI 协作中沉淀的记忆，提炼一条可复用的标准操作流程（SOP）技能。
输出一个 Markdown 文件，格式严格如下：
---
name: 技能名（小写 kebab-case，如 bump-pnpm-deps）
description: 一句话说明（30 字内）
whenToUse: 什么场景下使用
---
技能正文：触发条件、操作步骤（1. 2. 3.）、注意事项、反例。
只输出这个 Markdown，不要额外文字。`;
/**
 * 记忆评分：importance × recency × (1 + log(1+access)) × evidence。
 *
 * evidence（L3）来自已验证的会话结果：trials=0（尚未验证）取中性 1.0，保持原有行为；
 * 已有证据时落在 0.5（全失败）～1.5（全成功），使"经验证有效"的记忆更快胜出，
 * 而反复失败的记忆自然衰减得更快。
 */
export function memoryScore(record, now) {
    const ageDays = Math.max(0, (now - record.createdAt) / 86_400_000);
    const recency = Math.pow(0.5, ageDays / 30); // 30 天半衰期
    return record.importance * recency * (1 + Math.log1p(record.accessCount)) * evidenceFactor(record);
}
/** 证据因子：未验证 → 1；已验证 → 0.5 + score（0.5～1.5） */
export function evidenceFactor(record) {
    const trials = record.trials ?? 0;
    if (trials <= 0)
        return 1;
    return 0.5 + Math.max(0, Math.min(1, record.score ?? 0));
}
/** 执行遗忘衰减与清理；返回衰减/清理计数 */
export function applyDecay(store, settings, now = Date.now()) {
    if (!settings.enabled)
        return { decayed: 0, deleted: 0, quarantined: 0 };
    const run = () => {
        const memories = store.getActiveMemories(10_000);
        let decayed = 0;
        const minAgeMs = settings.minAgeDays * 86_400_000;
        for (const m of memories) {
            if (now - m.createdAt < minAgeMs)
                continue;
            if (memoryScore(m, now) < settings.threshold) {
                if (store.setMemoryStatus(m.id, "decayed"))
                    decayed++;
            }
        }
        let deleted = 0;
        if (settings.retentionDays > 0) {
            deleted = store.deleteForgottenOlderThan(now - settings.retentionDays * 86_400_000);
        }
        // 总量上限：超出时把最低分活跃记忆降级，直到回到上限内
        if (settings.maxActiveMemories > 0) {
            const active = store.getActiveMemories(100_000);
            const overflow = active.length - settings.maxActiveMemories;
            if (overflow > 0) {
                const sorted = [...active].sort((a, b) => memoryScore(a, now) - memoryScore(b, now));
                for (let i = 0; i < overflow; i++) {
                    if (store.setMemoryStatus(sorted[i].id, "decayed"))
                        decayed++;
                }
            }
        }
        // L3 隔离：拿到足够证据却反复失败的记忆退出检索与技能合成
        const quarantined = settings.evidence
            ? store.quarantineLowScore(settings.evidence.quarantineScore, settings.evidence.minTrials)
            : 0;
        return { decayed, deleted, quarantined };
    };
    return typeof store.withTransaction === "function" ? store.withTransaction(run) : run();
}
/** 删除一个合成的技能目录（仅允许 dsi- 前缀或显式授权名，防路径穿越） */
export function deleteSkill(name, skillsRoot = "") {
    const trimmed = name.trim();
    // 只允许删除带前缀的合成技能（本插件产物）
    const prefix = "dsi-";
    if (!trimmed.startsWith(prefix))
        return false;
    if (!/^dsi-[a-z0-9-]+$/.test(trimmed))
        return false;
    const root = skillsRoot.trim() || defaultSkillsDir();
    const dir = join(root, trimmed);
    if (!existsSync(join(dir, "SKILL.md")))
        return false;
    // 没有归属标记就不是本插件写的，一律不删——这条目录里放的是用户自己的 SOP。
    if (!existsSync(join(dir, SKILL_OWNER_FILE)))
        return false;
    try {
        rmSync(dir, { recursive: true, force: true });
        return true;
    }
    catch {
        return false;
    }
}
/** 统计已合成的技能数（带前缀的目录） */
export function countSynthesizedSkills(prefix, skillsRoot = "") {
    const root = skillsRoot.trim() || defaultSkillsDir();
    try {
        return readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
            .filter((d) => existsSync(join(root, d.name, SKILL_OWNER_FILE)))
            .length;
    }
    catch {
        return 0;
    }
}
/**
 * 技能合成：一次调用生成一条 SOP 并写入 dsh-skill 仓库；返回写入的技能数。
 *
 * L3（成功过滤）：只从"已验证有效"的记忆里提炼技能——即来源会话的 turn 正常完成、
 * 没有反复失败的记录。未验证的记忆仍可参与 consolidate（场景/画像），但不能变成 SOP：
 * 一旦把失败经验固化成技能，错误会跨会话继承。
 *
 * settings.verifiedOnly=false 时回退到旧的"按重要度取活跃记忆"行为。
 */
export async function synthesizeSkills(store, callLlm, settings, skillsRoot) {
    if (!settings.enabled)
        return 0;
    // 技能上限：已合成的 dsi-* 技能达到上限则跳过
    const prefix = (settings.prefix ?? "").trim();
    if (settings.maxSkills > 0 && prefix) {
        const root0 = skillsRoot.trim() || defaultSkillsDir();
        if (countSynthesizedSkills(prefix, root0) >= settings.maxSkills) {
            console.warn(`[dsh-self-improved] skill synthesis skipped: reached maxSkills=${settings.maxSkills}`);
            return 0;
        }
    }
    const memories = settings.verifiedOnly === false
        ? store.getActiveMemories(50, settings.minImportance)
        : store.getVerifiedMemories(50, settings.minImportance, settings.minEvidenceScore ?? 0.5);
    if (memories.length === 0)
        return 0;
    const root = skillsRoot.trim() || defaultSkillsDir();
    mkdirSync(root, { recursive: true });
    const input = memories.map((m) => `- [${m.kind}] ${m.content}`).join("\n");
    const signal = AbortSignal.timeout(180_000);
    const text = (await callLlm({ system: SKILL_SYSTEM_PROMPT, user: input, signal })).trim();
    const parsed = parseSkillMarkdown(text);
    if (!parsed || !parsed.name) {
        // 失败原因落盘，便于排查（web 控制台日志用户看不到）
        try {
            mkdirSync(join(store.dir, "skills-debug"), { recursive: true });
            writeFileSync(join(store.dir, "skills-debug", "rejected-latest.txt"), text, { encoding: "utf8" });
        }
        catch { /* noop */ }
        console.warn("[dsh-self-improved] skill synthesis rejected model output (see skills-debug/rejected-latest.txt):", text.slice(0, 120));
        return 0;
    }
    // 名称加前缀（标识来源 / 避免与系统技能撞名），并同步改写 frontmatter 的 name
    const baseName = prefix && !parsed.name.startsWith(prefix) ? `${prefix}${parsed.name}` : parsed.name;
    let finalText = text;
    if (baseName !== parsed.name) {
        finalText = text.replace(/^(name:\s*).*$/m, `name: ${baseName}`);
    }
    const dir = join(root, baseName);
    const file = join(dir, "SKILL.md");
    if (existsSync(file) && !existsSync(join(dir, SKILL_OWNER_FILE))) {
        // 同名目录不是本插件写的：这条知识已经由用户自己的技能覆盖。
        //
        // 这里曾经自动加 -2/-3 后缀"容错"，结果是把插件产物塞进用户的技能目录，
        // 并留下两个 SKILL.md 声明同一个 name（实测已有 12 个这样的目录）。
        // 用户的技能目录不是插件的命名空间，所以放弃写入而不是另起一个名字。
        // 说清楚原因是必要的：静默跳过与"模型认为知识已经够了"在日志里无法区分。
        console.warn(`[dsh-self-improved] skill synthesis skipped: ${baseName} 已存在且不是本插件所写，不覆盖用户技能`);
        return 0;
    }
    // 同名且是本插件写的：原地更新（它本来就是从记忆派生的产物），不再堆 -2/-3。
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, finalText.endsWith("\n") ? finalText : finalText + "\n", { encoding: "utf8" });
    // 归属标记：技能目录里绝大多数是用户手写的 SOP，而前缀 dsi- 两类都在用。
    // 靠前缀推断归属会让插件把自己的产物和用户的作品混为一谈（计数虚高、甚至误删）。
    // 标记文件对技能加载器不可见，不污染 frontmatter。
    writeFileSync(join(dir, SKILL_OWNER_FILE), `${JSON.stringify({ owner: "dsh-self-improved", at: Date.now() }, null, 2)}\n`, { encoding: "utf8" });
    return 1;
}
export function defaultSkillsDir() {
    return join(resolveDshHome(undefined, process.env), "skills");
}
/** 解析技能 Markdown：优先 frontmatter；无 frontmatter 时容错提取标题作为技能名 */
function parseSkillMarkdown(text) {
    const fmMatch = text.match(/^---\s*\n([\s\S]*?)\n---/);
    if (fmMatch) {
        const fm = fmMatch[1];
        const name = fm.match(/^name:\s*([a-z0-9]+(?:-[a-z0-9]+)*)/m)?.[1];
        const description = fm.match(/^description:\s*(.+)/m)?.[1];
        if (name && description)
            return { name };
    }
    // 容错：从一级标题提取技能名（转 kebab-case）
    const heading = text.match(/^#\s+([^\n]+)/m)?.[1]?.trim();
    if (heading && text.length > 80) {
        const name = heading
            .toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 40);
        if (name)
            return { name };
    }
    return null;
}
//# sourceMappingURL=evolve.js.map