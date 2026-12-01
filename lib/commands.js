import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dirname } from "node:path";
import { defaultSkillsDir } from "./evolve.js";
import { adoptManifest, buildManifest, defaultManifestPath, readManifest, verifyManifest, writeManifest } from "./inherit.js";
import { archiveTasks, distillExercise, runExercise, validateScaffold, verificationCommands } from "./curriculum.js";
function ok(text) {
    return { kind: "success", text };
}
function err(text) {
    return { kind: "error", text };
}
/** 解析继承相关选项：skill 根目录与插件版本由 index.js 传入，缺省时回落到默认技能目录。 */
function inheritOptions(opts) {
    return {
        skillsRoot: opts?.inherit?.skillsRoot || defaultSkillsDir(),
        pluginVersion: opts?.inherit?.pluginVersion ?? "",
    };
}
/** 清单里已继承自别处的来源（若曾执行过 /memory inherit --apply）。 */
function adoptedManifestPath(store) {
    return join(store.dir, "inheritance", "adopted.json");
}
/** 一行清单摘要：这是 L5 里人会想看的全部信息。 */
function describeManifest(m) {
    const effects = m.revisions.filter((r) => r.effectMetric).length;
    const reverted = m.revisions.filter((r) => r.status !== "retained").length;
    return [
        `继承清单 第 ${m.generation} 代 · ${m.digest.slice(0, 20)}…`,
        `  知识：${m.counts.memories} 条记忆（已写入范围 ${m.memories.filter((x) => x.scope).length} 条）` +
            (m.counts.redacted ? ` · 凭据疑似 ${m.counts.redacted} 条已剔除` : ""),
        `  修订：${m.revisions.length} 条（已撤销/被取代 ${reverted} 条 · 带实测效果 ${effects} 条）`,
        `  技能：${m.counts.skills} 条（仅本插件写入的）`,
        `  能力：${Object.entries(m.capabilities).filter(([, v]) => v).map(([k]) => k).join(", ") || "无"}`,
        `  门槛：${m.gate.name || "-"} @ ${(m.gate.ref || "-").slice(0, 12)} → ${m.gate.result || "-"}`,
        m.parent ? `  上一代：${m.parent.slice(0, 20)}…` : "  上一代：无（这是链条起点）",
        m.adoptedFrom ? `  继承自：${m.adoptedFrom.slice(0, 20)}…` : "",
    ].filter(Boolean);
}
/** 记忆命令处理器（纯函数）。末尾带 `--json` 时 text 输出 JSON（供设置页记忆浏览器解析） */
export function handleMemoryCommand(store, rawInput, opts) {
    const args = rawInput.trim().split(/\s+/).filter(Boolean);
    const json = args.includes("--json");
    const sub = (args[0] ?? "help").toLowerCase();
    if (json && sub === "browser") {
        return ok(JSON.stringify(browserSnapshot(store, opts?.inherit?.skillsRoot)));
    }
    switch (sub) {
        case "evolve": {
            if (!opts?.evolve)
                return err("进化功能未安装（仅定时运行）");
            const p = opts.evolve();
            if (json)
                return ok(JSON.stringify({ kind: "success", text: "进化已触发", value: {} }));
            return ok("进化已触发，后台执行中（巩固/衰减/技能/治理）…");
        }
        case "search": {
            const q = args.slice(1).join(" ");
            if (!q)
                return err("用法：/memory search <关键词>");
            const hits = store.searchMemories(q, { limit: 8, matchAny: true });
            return hits.length > 0
                ? ok(hits.map((h, i) => `${i + 1}. [${h.kind}] ${h.content}`).join("\n"))
                : ok("没有相关记忆");
        }
        case "list": {
            const recs = store.listMemories({ limit: 20 });
            return recs.length > 0
                ? ok(recs.map((r) => `[${r.status}] ${r.kind} ${r.content}`).join("\n"))
                : ok("记忆库为空");
        }
        case "forget": {
            const id = args[1];
            if (!id)
                return err("用法：/memory forget <id>");
            return ok(store.forgetMemory(id) ? `已遗忘 ${id}` : `未找到 ${id}`);
        }
        case "correct": {
            const id = args[1];
            const content = args.slice(2).join(" ");
            if (!id || !content)
                return err("用法：/memory correct <id> <新内容>");
            const old = store.getMemory(id);
            if (!old)
                return err(`未找到 ${id}`);
            const rec = store.insertMemory({ kind: old.kind, content, importance: old.importance, supersedes: old.id });
            store.setMemoryStatus(id, "corrected");
            return ok(`已纠正，新 id: ${rec.id}`);
        }
        case "why": {
            const id = args[1];
            if (!id)
                return err("用法：/memory why <id>");
            const m = store.getMemory(id);
            if (!m)
                return err(`未找到 ${id}`);
            // L4：把"保留的变更"连回产出它的证据（论文 §3.5.4）。
            // 没有出处的手工记忆（correct/技能合成）如实说明，而不是伪装成有证据。
            if (!m.sourceSession || m.evidenceTo <= m.evidenceFrom) {
                return ok(`记忆 ${m.id}\n内容：${m.content}\n来源：无对话出处（手工写入或合成）\n` +
                    `范围：${m.scope || "未限定"}｜证据：trials=${m.trials} score=${m.score.toFixed(2)}`);
            }
            const slices = store.readSlices(m.sourceSession, m.evidenceFrom, m.evidenceTo);
            const kinds = {};
            for (const s of slices)
                kinds[s.type] = (kinds[s.type] ?? 0) + 1;
            const breakdown = Object.entries(kinds).map(([k, v]) => `${k}×${v}`).join(" ");
            // 存的是提取游标（左开右闭，会话首批的起点是 -1），人读的应该是
            // 实际取到的切片序号，所以这里展示解析后的区间。
            const range = slices.length > 0 ? `[${slices[0].seq}, ${slices[slices.length - 1].seq}]` : `[${m.evidenceFrom}, ${m.evidenceTo}]`;
            return ok(`记忆 ${m.id}\n内容：${m.content}\n来源会话：${m.sourceSession}\n` +
                `切片区间：${range}（${slices.length} 条：${breakdown || "切片已不可读"}）\n` +
                `范围：${m.scope || "未限定"}｜证据：trials=${m.trials} score=${m.score.toFixed(2)}`);
        }
        case "status": {
            const all = store.listMemories({ limit: 10_000 });
            const active = all.filter((m) => m.status === "active").length;
            const pending = store.pendingSessions().length;
            const scenes = store.listScenes(100).length;
            const persona = store.getPersona();
            // L3：已验证（有结果证据）与因反复失败被隔离的记忆数
            const verified = all.filter((m) => m.trials > 0 && m.status === "active").length;
            const quarantined = all.filter((m) => m.status === "quarantined").length;
            // L4 选择性保留：把最近一次提取的去重结果摆出来。没有它，"重复是否减少"
            // 只能靠翻数据库统计，而这件事恰恰需要持续观察才有答案。
            const p = opts?.stats?.();
            const last = p
                ? `\n最近提取：${p.sessions} 会话 / 写入 ${p.memories} / 跳过 ${p.skipped}` +
                    `（其中灰度区仲裁 ${p.arbitrated ?? 0}、合并 ${p.merged ?? 0}）` +
                    (p.errors ? ` / 错误 ${p.errors}` : "")
                : "\n最近提取：本进程内尚未运行";
            return ok(`记忆 ${active} 活跃 / ${all.length} 总计；已验证 ${verified}；隔离 ${quarantined}；` +
                `待提取会话 ${pending}；场景 ${scenes}；画像 v${persona?.ver ?? "-"}` + last);
        }
        case "manifest": {
            const write = !args.includes("--dry-run");
            const writeAt = args.indexOf("--write");
            const path = writeAt >= 0 && args[writeAt + 1] ? args[writeAt + 1] : defaultManifestPath(store.dir);
            const options = inheritOptions(opts);
            let previous;
            let adoptedFrom = null;
            try {
                previous = readManifest(defaultManifestPath(store.dir));
                const adopted = readManifest(adoptedManifestPath(store));
                adoptedFrom = adopted?.digest ?? null;
            }
            catch (e) {
                // 旧清单被改过或格式不对：宁可拒绝，也不要基于一个坏清单继续链接血缘
                return err(`已有清单无法读取，已停止导出：${e.message}`);
            }
            const gateAt = args.indexOf("--gate");
            const manifest = buildManifest(store, {
                ...options,
                previous,
                adoptedFrom,
                gate: gateAt >= 0 && args[gateAt + 1] ? { ref: args[gateAt + 1], name: "regression" } : undefined,
            });
            if (write) {
                try {
                    writeManifest(manifest, path);
                }
                catch (e) {
                    return err(`清单写入失败：${e.message}`);
                }
            }
            if (json)
                return ok(JSON.stringify(manifest));
            return ok([...describeManifest(manifest), write ? `  已写入：${path}` : "  （演练，未写入）"].join("\n"));
        }
        case "inherit": {
            const path = args.slice(1).find((a) => !a.startsWith("--"));
            if (!path)
                return err("用法：/memory inherit <清单路径> [--apply]");
            const apply = args.includes("--apply");
            let manifest;
            try {
                manifest = readManifest(path);
            }
            catch (e) {
                return err(`清单拒绝导入：${e.message}`);
            }
            if (!manifest)
                return err(`找不到清单 ${path}`);
            if (!verifyManifest(manifest).ok)
                return err("清单摘要不符，拒绝导入");
            const options = inheritOptions(opts);
            const report = adoptManifest(store, manifest, { apply, skillsRoot: options.skillsRoot });
            if (apply) {
                try {
                    writeManifest(manifest, adoptedManifestPath(store));
                }
                catch { /* 血缘记录失败不影响已完成的导入，下次导出会少一个 adoptedFrom */ }
            }
            if (json)
                return ok(JSON.stringify(report));
            return ok([
                apply ? "已导入继承清单" : "演练（未写入，加 --apply 才真的导入）",
                `  新增记忆：${report.memories.length} 条`,
                `  跳过（本地已有等价知识）：${report.skipped.length} 条`,
                `  新增修订：${report.revisions.length} 条`,
                `  新增技能：${report.skills.length} 条`,
                report.conflicts.length ? `  技能冲突（本地同名且非本插件所有，已保留本地）：${report.conflicts.map((c) => c.name).join(", ")}` : "",
            ].filter(Boolean).join("\n"));
        }
        case "revisions": {
            const rows = store.listRevisions({ limit: 20 });
            if (json)
                return ok(JSON.stringify(rows));
            if (rows.length === 0)
                return ok("修订台账为空（尚无被保留的变更）");
            const lines = [`修订台账：${rows.length} 条`];
            for (const r of rows)
                lines.push(`  [${r.status}] ${r.id.slice(0, 8)} ${r.title}\n` +
                    `      门槛 ${r.gate || "-"} @ ${(r.gateRef || "-").slice(0, 12)} → ${r.gateResult || "-"}` +
                    ` | ${r.effectMetric ? `${r.effectMetric} ${r.effectBefore ?? "?"} → ${r.effectAfter ?? "?"}` : "效果未测"}`);
            lines.push("详情：/memory revision <id>");
            return ok(lines.join("\n"));
        }
        case "revision": {
            const id = args[1];
            if (!id)
                return err("用法：/memory revision <id>");
            // 允许前缀匹配：台账里手抄 8 位前缀比抄全 uuid 现实
            const all = store.listRevisions({ limit: 1000 });
            const r = all.find((x) => x.id === id) ?? all.find((x) => x.id.startsWith(id));
            if (!r)
                return err(`找不到修订 ${id}`);
            if (json)
                return ok(JSON.stringify(r));
            // 三段对应 §3.5.4 的三项要求，缺哪一项就直说缺
            return ok([
                `${r.title}（${r.status}）  id ${r.id}`,
                `改了什么：${r.summary || "（未记录）"}`,
                `(a) 证据：${r.motivation || "（未记录）"}`,
                `    记忆：${r.evidenceIds.length > 0 ? r.evidenceIds.map((i) => i.slice(0, 8)).join(", ") : "（未关联）"}`,
                `(b) 使用：${r.status}，最后更新 ${new Date(r.updatedAt).toISOString().slice(0, 16).replace("T", " ")}`,
                r.effectMetric
                    ? `(c) 效果：${r.effectMetric} ${r.effectBefore ?? "?"} → ${r.effectAfter ?? "?"}` +
                        (r.effectMeasuredAt ? `（测于 ${new Date(r.effectMeasuredAt).toISOString().slice(0, 16).replace("T", " ")}）` : "")
                    : "(c) 效果：尚未测量",
                `门槛：${r.gate || "-"} @ ${r.gateRef || "-"} → ${r.gateResult || "-"}`,
                `验证范围：${r.validationScope || "（未记录）"}`,
                `未证实：${r.uncertainty || "（未记录）"}`,
                `代价：${r.cost || "（未记录）"}`,
            ].join("\n"));
        }
        case "curriculum": {
            // 子命令：/memory curriculum [show|run|archive] <id>；没有动作时列出。
            // 动作放在 args[1] 而不是拆成独立 case，是因为这个命令注册成单一名 "/memory"，
            // 只有 args[0] 会被 dispatch。
            const action = (args[1] ?? "").toLowerCase();
            const id = action === "archive" && (args[2] ?? "").toLowerCase() === "all" ? undefined : args[2];
            const findTask = (needle) => {
                const all = store.listCurriculumTasks({ limit: 500 });
                return all.find((x) => x.id === needle) ?? all.find((x) => x.id.startsWith(String(needle)));
            };
            if (action === "show") {
                if (!id)
                    return err("用法：/memory curriculum show <id>");
                const t = findTask(id);
                if (!t)
                    return err(`找不到练习 ${id}`);
                const scaffold = store.getScaffold(t.id);
                const rollouts = store.listRollouts(t.id);
                if (json)
                    return ok(JSON.stringify({ task: t, scaffold, rollouts }));
                const lines = [
                    `${t.title}（${t.status}）  id ${t.id}`,
                    `目标：${t.goal}`,
                    `难度 ${t.difficulty} | 分数 ${t.score.toFixed(2)} | 来源 ${t.rationale}`,
                    t.requiresApproval
                        ? "⚠ 命中生产信号：只有显式 run 才会执行，永不自动跑"
                        : "本地练习：autoRun 打开时可被自动执行",
                ];
                if (!scaffold)
                    lines.push("脚手架：无（先注册一个，否则不会被执行）");
                else {
                    const gate = validateScaffold(scaffold);
                    lines.push(`验证命令：${verificationCommands(scaffold.verification).join(" && ") || "（无）"}`);
                    lines.push(`闸门：${gate.ok ? "通过" : `拒绝 —— ${gate.reasons.join("；")}`}`);
                }
                for (const r of rollouts.slice(-3))
                    lines.push(`  跑 ${new Date(r.createdAt).toISOString().slice(0, 19)} ${r.kind} ${r.success ? "通过" : "未通过"} ${r.durationMs}ms`);
                if (t.distilledRevision)
                    lines.push(`已蒸馏 → 修订 ${t.distilledRevision.slice(0, 8)}`);
                return ok(lines.join("\n"));
            }
            if (action === "scaffold") {
                if (!id || !args[2] || !args[3])
                    return err("用法：/memory curriculum scaffold <id> <verification 文本>（步骤请用 memory_curriculum 工具）");
                const t = findTask(id);
                if (!t)
                    return err(`找不到练习 ${id}`);
                const verification = args.slice(3).join(" ");
                const gate = validateScaffold({ steps: ["（命令行注册）"], verification, successCriteria: ["验证命令退出码为 0"] });
                if (!gate.ok)
                    return err(`脚手架被闸门拒绝：${gate.reasons.join("；")}`);
                store.insertScaffold({ taskId: t.id, steps: ["（命令行注册）"], verification, successCriteria: ["验证命令退出码为 0"] });
                if (t.status === "proposed")
                    store.updateCurriculumTask(t.id, { status: "ready" });
                return ok(`脚手架已入库，验证命令：${verificationCommands(verification).join(" && ")}`);
            }
            if (action === "run") {
                if (!id)
                    return err("用法：/memory curriculum run <id>");
                const t = findTask(id);
                if (!t)
                    return err(`找不到练习 ${id}`);
                const shell = typeof opts.shell === "function" ? opts.shell() : undefined;
                // 显式请求 = 批准：这是 requires_approval 任务唯一能被执行的方式
                return runExercise(store, t, store.getScaffold(t.id), shell, { explicit: true, timeoutMs: opts.curriculum?.timeoutMs })
                    .then((run) => {
                    if (!run.ok)
                        return err(`未执行或未通过：${run.reason}${run.rollout ? `（rollout ${run.rollout.id.slice(0, 8)}）` : ""}`);
                    const d = distillExercise(store, store.getCurriculumTask(t.id), run.rollout, store.getScaffold(t.id));
                    return ok(`练习通过（${run.commands.length} 条命令）→ 蒸馏：记忆 ${String(d.memoryId ?? "-").slice(0, 8)} / 修订 ${String(d.revisionId ?? d.reason).slice(0, 8)}`);
                });
            }
            if (action === "archive") {
                if (!id)
                    return err("用法：/memory curriculum archive <id|all>");
                const n = archiveTasks(store, id === undefined ? undefined : [findTask(id)?.id ?? id]);
                return ok(`已归档 ${n} 条练习（保留记录，不再进入执行队列）`);
            }
            const tasks = store.listCurriculumTasks({ limit: 200 });
            if (tasks.length === 0)
                return ok("自我课程为空（打开 evolve.curriculum.enabled 后会从「没生效的经验」里提议练习）");
            const byStatus = new Map();
            for (const t of tasks)
                byStatus.set(t.status, (byStatus.get(t.status) ?? 0) + 1);
            if (json)
                return ok(JSON.stringify(tasks));
            const lines = [`自我课程：${tasks.length} 条（${[...byStatus].map(([k, v]) => `${k}=${v}`).join(" ")}）`];
            for (const t of tasks.filter((x) => x.status !== "archived").slice(0, 15)) {
                const rollouts = store.listRollouts(t.id);
                lines.push(`  [${t.status}] ${t.id.slice(0, 8)} ${t.title.slice(0, 52)}\n` +
                    `      难度 ${t.difficulty} 分 ${t.score.toFixed(2)} 跑 ${rollouts.length} 次` +
                    `${t.requiresApproval ? " ⚠ 需批准（永不自动执行）" : ""}` +
                    `${store.getScaffold(t.id) ? " 脚手架✓" : " 无脚手架"}`);
            }
            lines.push("详情：/memory curriculum show <id>。执行：/memory curriculum run <id>");
            return ok(lines.join("\n"));
        }
        case "compact": {
            // 积压清理：--dry-run 只列候选（不调用模型也不写入），--max N 限制合并次数。
            // 这是唯一异步返回的分支——合并必须等结果才能报告，而处理器本身是 async，
            // 因此返回 Promise 会被正确处理（status/search 等仍同步返回）。
            if (!opts?.compact)
                return err("compact 不可用（缺少 LLM 通道或插件未启用）");
            const dryRun = args.includes("--dry-run");
            const maxArg = args.indexOf("--max");
            const maxMerges = maxArg >= 0 && args[maxArg + 1] ? Number(args[maxArg + 1]) : 25;
            if (!Number.isFinite(maxMerges) || maxMerges < 1)
                return err("--max 需要一个正整数");
            return opts.compact({ dryRun, maxMerges }).then((r) => {
                if (json)
                    return ok(JSON.stringify(r));
                const lines = [
                    `${dryRun ? "候选" : "已处理"}：${r.clusters} 个近似重复簇`,
                    dryRun
                        ? `最多可退休 ${r.retired} 条（仲裁可能全部拒绝）——本次未调用模型、未写入`
                        : `合并 ${r.merged} 簇（新写入 ${r.written} 条，其余沿用较完整的原文）/ 保留 ${r.kept} 簇 / 退休 ${r.retired} 条 / 调用 ${r.calls} 次` +
                            (r.errors ? ` / 仲裁失败 ${r.errors} 次（失败不计为"模型拒绝"）` : ""),
                ];
                for (const d of r.details.slice(0, 8))
                    lines.push(`  [${d.action}] ${d.size} 条：${(d.content ?? d.preview ?? "").slice(0, 60)}`);
                lines.push(dryRun ? "确认后执行：/memory compact --max 25" : "被合并的旧记忆状态为 corrected，可用 /memory why <id> 追溯");
                return ok(lines.join("\n"));
            }, (error) => err(`compact 失败：${String(error?.message ?? error)}`));
        }
        default:
            return ok("dsh-self-improved 记忆命令：\n" +
                "/memory search <关键词>\n" +
                "/memory list\n" +
                "/memory browser --json\n" +
                "/memory forget <id>\n" +
                "/memory correct <id> <新内容>\n" +
                "/memory why <id>\n" +
                "/memory status\n" +
                "/memory compact [--dry-run] [--max N]\n" +
                "/memory revisions | /memory revision <id>\n" +
                "/memory manifest [--dry-run] [--write <路径>] | /memory inherit <路径> [--apply]");
    }
}
/** 记忆浏览器快照（设置页前端用；content 截断 + 数量上限控制体积） */
export function browserSnapshot(store, skillsRoot) {
    const memories = store.listMemories({ status: "active", limit: 300 }).map((m) => ({
        id: m.id,
        kind: m.kind,
        content: m.content.slice(0, 120),
        importance: m.importance,
        accessCount: m.accessCount,
        status: m.status,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        supersedes: m.supersedes ?? null,
        // L3：证据（score/trials）随记忆一起进浏览器，便于人工核对"这条经验到底验证过没有"
        score: m.score,
        trials: m.trials,
    }));
    const scenes = store.listScenes(50).map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt }));
    const persona = store.getPersona();
    return {
        memories,
        scenes,
        persona: persona ? { ver: persona.ver, content: persona.content.slice(0, 500), createdAt: persona.createdAt } : null,
        skills: listSkills(skillsRoot),
        pending: store.pendingSessions().length,
        updatedAt: Date.now(),
    };
}
/** 列出技能仓库中的技能（名称 + 描述 + 适用场景 + 是否插件合成） */
export function listSkills(skillsRoot, limit = 100) {
    let root = defaultSkillsDir();
    let maxCount = limit;
    if (typeof skillsRoot === "number") {
        maxCount = skillsRoot;
    }
    else if (typeof skillsRoot === "string" && skillsRoot.trim()) {
        root = skillsRoot.trim();
    }
    let dirNames = [];
    try {
        dirNames = readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
    }
    catch {
        return [];
    }
    const out = [];
    for (const dirName of dirNames.slice(0, maxCount)) {
        const file = join(root, dirName, "SKILL.md");
        let raw;
        try {
            raw = readFileSync(file, "utf8");
        }
        catch {
            continue;
        }
        const fmMatch = raw.match(/^---\s*\n([\s\S]*?)\n---/);
        let description = "";
        let whenToUse = "";
        let name = dirName;
        if (fmMatch) {
            const fm = fmMatch[1];
            name = fm.match(/^name:\s*([^\n]+)/m)?.[1]?.trim() ?? dirName;
            description = fm.match(/^description:\s*([^\n]+)/m)?.[1]?.trim() ?? "";
            whenToUse = fm.match(/^whenToUse:\s*([^\n]+)/m)?.[1]?.trim() ?? "";
        }
        const body = fmMatch ? raw.slice(fmMatch[0].length) : raw;
        const excerpt = body.replace(/\s+/g, " ").trim().slice(0, 120);
        out.push({
            name,
            description,
            whenToUse,
            excerpt,
            synthesized: name.startsWith("dsi-"),
        });
    }
    return out;
}
/** 注册 /memory 命令（仅当宿主存在 commands 服务时；可选能力，不阻塞插件）。
 *  返回 register 的 disposer（调用即注销），供插件跟随总开关热切换注册/注销。 */
export function installMemoryCommands(ctx, store, opts) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const commands = ctx.get?.("commands");
    if (!commands)
        return null;
    return commands.register({
        name: "memory",
        description: "管理 dsh-self-improved 记忆库（search/list/forget/correct/status/evolve/compact/revisions/curriculum）",
        // 关键：声明 input 后命令系统才会接管带参输入（如 /memory status），
        // 否则带参输入被判定为"命令不接受参数"而回落为普通消息发给 LLM。
        input: { hint: "search <词> | list | status | forget <id> | correct <id> <内容> | evolve | compact [--dry-run] | revisions | manifest | inherit <路径> | curriculum [show|run|archive] <id> | browser" },
        handler: async (invocation) => {
            // 兜底：即使注销存在时序窗口，关闭状态下也拒绝执行
            if (opts?.isEnabled && !opts.isEnabled()) {
                return { kind: "error", text: "插件已关闭（dsh-self-improved enabled=false），/memory 命令不可用" };
            }
            return handleMemoryCommand(store, invocation.rawInput ?? "", opts);
        },
    });
}
//# sourceMappingURL=commands.js.map