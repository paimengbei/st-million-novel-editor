// llm.js - 酒馆破甲预设桥接 + 便宜副API + 一句话导演规划与自动记账引擎 (v0.2.0)

export class RefusalOrError extends Error {
    constructor(message, isRefusal = false) {
        super(message);
        this.name = 'RefusalOrError';
        this.isRefusal = isRefusal;
    }
}

const DEFAULT_REFUSAL_PATTERNS = [
    /I(?:'m| am) sorry,? (?:but )?I (?:cannot|can't|am unable to)/i,
    /I cannot fulfill this request/i,
    /I can't assist with that/i,
    /As an AI(?: language model)?,? I (?:cannot|can't)/i,
    /抱歉，我无法(?:满足|协助|处理|生成|继续)/,
    /作为(?:一个)?(?:AI|人工智能).*?(?:无法|不能)/,
    /违反(?:了)?(?:安全|内容|使用)(?:政策|规范|准则)/,
    /涉及(?:敏感|色情|暴力|违法)内容.*?无法/,
];

export function getSTContext() {
    return window.SillyTavern?.getContext?.() || {};
}

export function extractActiveSTPreset() {
    try {
        const ctx = getSTContext();
        const oai = ctx.chatCompletionSettings;
        if (!oai || !Array.isArray(oai.prompts)) return { systemText: '', prefill: '' };

        const promptMap = new Map();
        for (const p of oai.prompts) {
            if (p && p.identifier) promptMap.set(p.identifier, p);
        }

        let orderList = null;
        if (Array.isArray(oai.prompt_order)) {
            const found = oai.prompt_order.find((x) => x.character_id === 100001) || oai.prompt_order[0];
            orderList = found?.order || null;
        }

        const SKIP_MARKERS = new Set([
            'chatHistory', 'charDescription', 'charPersonality', 'scenario',
            'personaDescription', 'worldInfoBefore', 'worldInfoAfter',
            'dialogueExamples', 'enhanceDefinitions',
        ]);

        const sysParts = [];
        let lastAssistantPrefill = '';

        const items = orderList
            ? orderList.filter((item) => item.enabled).map((item) => promptMap.get(item.identifier)).filter(Boolean)
            : oai.prompts.filter((p) => p && p.enabled !== false);

        for (const p of items) {
            if (p.marker || SKIP_MARKERS.has(p.identifier)) continue;
            const content = (p.content || '').trim();
            if (!content) continue;

            if (p.role === 'assistant') {
                lastAssistantPrefill = content;
            } else {
                sysParts.push(content);
            }
        }

        return {
            systemText: sysParts.join('\n\n'),
            prefill: lastAssistantPrefill,
        };
    } catch (err) {
        console.warn('[NovelForge] Failed to extract ST preset:', err);
        return { systemText: '', prefill: '' };
    }
}

export function cleanAIOutput(rawText, settings = {}) {
    let text = String(rawText || '').trim();

    if (settings.stripThinkTags !== false) {
        text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        text = text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '').trim();
        text = text.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
    }

    if (settings.stripCodeFences !== false) {
        text = text.replace(/^```(?:txt|text|markdown|md|novel|json)?\s*\n?/i, '');
        text = text.replace(/\n?```\s*$/i, '');
    }

    if (settings.customCleanRegex && settings.customCleanRegex.trim()) {
        try {
            const lines = settings.customCleanRegex.split('\n').map((l) => l.trim()).filter(Boolean);
            for (const pattern of lines) {
                const re = new RegExp(pattern, 'gi');
                text = text.replace(re, '');
            }
        } catch (e) {
            console.warn('[NovelForge] Invalid custom clean regex:', e);
        }
    }

    return text.trim();
}

export function checkRefusalOrBroken(text, minExpectedChars = 15, enableRefusalGuard = true) {
    if (!text || text.trim().length < minExpectedChars) {
        return { bad: true, isRefusal: false, reason: `返回内容过短（仅 ${(text || '').trim().length} 字）` };
    }
    if (enableRefusalGuard) {
        const head = text.slice(0, 350);
        for (const pat of DEFAULT_REFUSAL_PATTERNS) {
            if (pat.test(head)) {
                return { bad: true, isRefusal: true, reason: `检测到模型拒答或安全拦截：${head.slice(0, 80)}` };
            }
        }
    }
    return { bad: false };
}

/**
 * Safely parse a JSON object or array from noisy LLM text
 */
export function extractJsonFromText(rawText, expectArray = false) {
    const cleaned = String(rawText || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

    try {
        return JSON.parse(cleaned);
    } catch { /* try substring extraction */ }

    const pattern = expectArray ? /\[[\s\S]*\]/ : /\{[\s\S]*\}/;
    const m = cleaned.match(pattern);
    if (!m) return null;
    try {
        return JSON.parse(m[0]);
    } catch {
        return null;
    }
}

async function callSTQuiet(prompt, responseLength) {
    const ctx = getSTContext();
    const fn = ctx.generateQuietPrompt;
    if (typeof fn !== 'function') {
        throw new Error('当前酒馆版本未暴露 generateQuietPrompt 接口，请升级或切换其他引擎。');
    }

    if (fn.length >= 2) {
        return await fn(prompt, false, true);
    }
    return await fn({
        quietPrompt: prompt,
        quietToLoud: false,
        skipWIAN: true,
        responseLength: responseLength || undefined,
    });
}

async function callSTRaw(prompt, systemPrompt, prefill, responseLength) {
    const ctx = getSTContext();
    const fn = ctx.generateRaw;
    if (typeof fn !== 'function') {
        throw new Error('当前酒馆版本未暴露 generateRaw 接口。');
    }

    if (fn.length >= 2) {
        return await fn(prompt, null, false, false, systemPrompt || '', responseLength || null);
    }
    return await fn({
        prompt,
        systemPrompt: systemPrompt || '',
        prefill: prefill || '',
        responseLength: responseLength || undefined,
        trimNames: false,
    });
}

export async function callOpenAICompatible(apiConfig, messages, maxTokens = 6000) {
    const baseUrl = (apiConfig.url || '').trim().replace(/\/+$/, '');
    const apiKey = (apiConfig.key || '').trim();
    const model = (apiConfig.model || '').trim();

    if (!baseUrl) throw new Error('未配置自定义/副 API 地址');
    if (!model) throw new Error('未配置自定义/副 API 模型名称');

    const endpoint = baseUrl.endsWith('/chat/completions')
        ? baseUrl
        : `${baseUrl}/chat/completions`;

    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const payload = {
        model,
        messages,
        max_tokens: Number(maxTokens || apiConfig.maxTokens || 6000),
        temperature: Number(apiConfig.temperature ?? 0.7),
        stream: false,
    };

    const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    });

    if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(`API HTTP ${resp.status}: ${errText.slice(0, 200)}`);
    }

    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
        throw new Error('API 返回结构异常，未找到 choices[0].message.content');
    }
    return content;
}

export async function fetchOpenAIModels(apiConfig) {
    const baseUrl = (apiConfig.url || '').trim().replace(/\/+$/, '');
    const apiKey = (apiConfig.key || '').trim();
    if (!baseUrl) throw new Error('请先填写 API Base URL');

    const endpoint = baseUrl.endsWith('/chat/completions')
        ? baseUrl.replace(/\/chat\/completions$/, '/models')
        : `${baseUrl}/models`;

    const headers = {};
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const resp = await fetch(endpoint, { headers });
    if (!resp.ok) throw new Error(`拉取模型失败 HTTP ${resp.status}`);
    const data = await resp.json();
    const list = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
    return list.sort();
}

export async function runGeneration({
    engine = 'st_quiet',
    systemPrompt = '',
    userPrompt = '',
    prefill = '',
    settings = {},
    minExpectedChars = 15,
    skipCleanCustomRegex = false,
    onRetry = null,
}) {
    const maxRetries = Math.max(0, Number(settings.maxRetries ?? 2));
    const maxTokens = Number(settings.maxTokens || 8000);
    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            let rawResult = '';

            if (engine === 'st_quiet') {
                const combined = systemPrompt
                    ? `${systemPrompt}\n\n${userPrompt}`
                    : userPrompt;
                rawResult = await callSTQuiet(combined, maxTokens);
            } else if (engine === 'st_raw') {
                let finalSys = systemPrompt;
                let finalPrefill = prefill || settings.customPrefill || '';
                if (settings.inheritSTPreset !== false) {
                    const extracted = extractActiveSTPreset();
                    if (extracted.systemText) {
                        finalSys = `${extracted.systemText}\n\n${systemPrompt}`.trim();
                    }
                    if (!finalPrefill && extracted.prefill) {
                        finalPrefill = extracted.prefill;
                    }
                }
                rawResult = await callSTRaw(userPrompt, finalSys, finalPrefill, maxTokens);
            } else {
                const apiCfg = engine === 'secondary_api' ? settings.secondaryApi : settings.mainCustomApi;
                const messages = [];
                if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
                messages.push({ role: 'user', content: userPrompt });
                const pf = prefill || settings.customPrefill || '';
                if (pf && engine !== 'secondary_api') {
                    messages.push({ role: 'assistant', content: pf });
                }
                rawResult = await callOpenAICompatible(apiCfg || {}, messages, apiCfg?.maxTokens || maxTokens);
            }

            const cleanOpts = skipCleanCustomRegex
                ? { ...settings, customCleanRegex: '' }
                : settings;
            const cleaned = cleanAIOutput(rawResult, cleanOpts);
            const check = checkRefusalOrBroken(cleaned, minExpectedChars, settings.enableRefusalGuard !== false);
            if (check.bad) {
                throw new RefusalOrError(check.reason, check.isRefusal);
            }
            return cleaned;
        } catch (err) {
            lastError = err;
            if (attempt < maxRetries) {
                if (onRetry) onRetry(attempt + 1, maxRetries, err.message);
                await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            }
        }
    }

    throw lastError || new Error('生成失败');
}

// ==================== Prompt Builders ====================

export function formatEntityForPrompt(e) {
    const orig = (e.originalName || '').trim();
    const cur = (e.name || '').trim();
    const aliasStr = e.aliases ? `（原/现别名：${e.aliases}）` : '';
    if (orig && cur && orig !== cur) {
        return `- [${e.category || '设定'}] 【原名「${orig}」→ 魔改新名「${cur}」】${aliasStr}：${e.description}`;
    }
    return `- [${e.category || '设定'}] ${cur || orig}${aliasStr}：${e.description}`;
}

export function buildRewritePrompt({
    bookTitle,
    chapterIndex,
    chapterTitle,
    originalText,
    isPartial = false,
    globalDirective = '',
    entities = [],
    prevSummaries = [],
    prevTail = '',
    presetPrompt = '',
    highPriorityRequirement = '',
}) {
    const sections = [];

    sections.push(`【当前任务】你正在协助魔改/重写长篇小说《${bookTitle}》的第 ${chapterIndex} 章《${chapterTitle}》${isPartial ? '（局部选中片段）' : '（完整章节）'}。`);

    if (globalDirective && globalDirective.trim()) {
        sections.push(`【全书魔改宪章 / 铁律（最高优先级，全书必须严格一致、合乎逻辑，绝不可违背）】\n${globalDirective.trim()}`);
    }

    if (entities.length > 0) {
        const entLines = entities.map(formatEntityForPrompt).join('\n');
        sections.push(`【原书→魔改新设定动态对照账本（若原文出现下列原名/称谓，必须无缝替换为魔改后的新名、新性别与最新人设状态）】\n${entLines}`);
    }

    if (prevSummaries.length > 0) {
        sections.push(`【前文（改写后新版）剧情摘要】\n${prevSummaries.join('\n')}`);
    }

    if (prevTail && prevTail.trim()) {
        sections.push(`【上一章（改写后新版）末尾衔接参考（请自然承接情绪与剧情，不要重复复述这段）】\n${prevTail.trim()}`);
    }

    if (presetPrompt && presetPrompt.trim()) {
        sections.push(`【改写文风模板要求】\n${presetPrompt.trim()}`);
    }

    if (highPriorityRequirement && highPriorityRequirement.trim()) {
        sections.push(`【本次高优先级核心指令（若与模板冲突，以此处为准）】\n${highPriorityRequirement.trim()}`);
    }

    sections.push(`【待修改原文章节】\n${originalText}`);

    sections.push(
        `【输出铁律】\n` +
        `1. 直接输出修改后的完整小说正文，绝对不要输出任何开场白、解释说明、修改总结或“以下是修改后的内容”等废话。\n` +
        `2. 严格保持中文小说段落排版与沉浸感，确保与【全书魔改宪章】【对照账本】【前文摘要】逻辑高度自洽、自然合理。`
    );

    return {
        systemPrompt: '你是顶级长篇小说全书魔改总编与文风精修专家。请严格服从全书魔改宪章、动态对照账本与修改指令，直接输出高质量、逻辑自洽的小说正文。',
        userPrompt: sections.join('\n\n'),
    };
}

/**
 * Stage 1 of Auto-Director: Turn ONE user sentence into a full-book Charter + Strategy + Initial Mappings
 */
export function buildDirectorPlanPrompt(bookTitle, totalChapters, sampleText, userWish) {
    return {
        systemPrompt: '你是长篇小说全书重构总导演。你只输出合法的 JSON 对象，不输出任何多余文字或解释。',
        userPrompt:
            `用户想对长篇小说《${bookTitle}》（共 ${totalChapters} 章）执行全书自动魔改，用户的原始一句话需求如下：\n` +
            `「${userWish}」\n\n` +
            `以下是原书开篇片段样本，供你了解原书题材、世界观、主角及开局人物：\n` +
            `${sampleText || '（暂无样本）'}\n\n` +
            `请你制定可直接用于全书逐章执行的《全书魔改方案》，严格按以下 JSON 格式返回：\n` +
            `{\n` +
            `  "mode": "full 或 targeted（全员性转、全文换文风、改成官能小说等影响几乎每一章的选 full；只改特定配角命运或特定支线事件的选 targeted）",\n` +
            `  "reason": "用一句话说明选择 full 还是 targeted 的原因",\n` +
            `  "charter": "完整的《全书魔改宪章》（300~700字，分条写清楚：1.核心世界观如何自圆其说且合乎逻辑；2.人物改写与称谓/性转命名铁律；3.文风基调、尺度与剧情改写原则；4.绝对禁止出现的违和点）",\n` +
            `  "keywords": ["仅当 mode 为 targeted 时必填：用于全书精准定位关联章节的 3~12 个关键词/人名/别名；full 模式填 []"],\n` +
            `  "initialEntities": [\n` +
            `    {\n` +
            `      "originalName": "样本中出现的原书人物或核心概念原名",\n` +
            `      "name": "魔改后的对应新名（如未改名则填原名）",\n` +
            `      "category": "人物|势力|物品|地点|世界观",\n` +
            `      "aliases": "原称谓、新称谓逗号分隔",\n` +
            `      "description": "魔改后的性别、身份、性格与核心设定（40~100字）",\n` +
            `      "alwaysInject": true\n` +
            `    }\n` +
            `  ]\n` +
            `}`,
    };
}

/**
 * Stage 3 of Auto-Director: Single cheap secondary-API call after EACH rewritten chapter
 * Extracts BOTH the new chapter summary AND Original->New mapping updates to prevent continuity drift!
 */
export function buildBookkeepingPrompt(bookTitle, chapterIndex, chapterTitle, originalText, rewrittenText, existingEntities = []) {
    const existingLines = existingEntities.slice(0, 100).map((e) => {
        const orig = e.originalName && e.originalName !== e.name ? `${e.originalName}→` : '';
        return `${orig}${e.name}(${e.category || '人物'})`;
    }).join('、');

    // Keep prompt compact for ultra-low cost on secondary API
    const origClip = (originalText || '').slice(0, 4500);
    const newClip = (rewrittenText || '').slice(0, 5500);

    return {
        systemPrompt: '你是长篇小说魔改连续性记账员。你只输出合法 JSON 对象，不输出任何多余文字。',
        userPrompt:
            `小说《${bookTitle}》第 ${chapterIndex} 章《${chapterTitle}》刚刚完成了 AI 魔改。\n` +
            `请对比【原章】与【魔改后新章】，完成两项记账工作，确保后续几千章绝不吃设定、不错乱人名与性别：\n` +
            `1. 撰写 150~250 字的【改后新版剧情摘要】（必须以改后新章为准，记录最新剧情走向、人物亲密/敌对关系变化、伏笔与地点）。\n` +
            `2. 提取或更新本章出现的重要人物/势力/物品/关键设定对照条目（最多 8 条）。如果某人物发生了性转、改名、身份变动或重大关系突破，务必把 originalName（原书名）和 name（魔改后新名）准确对应！\n` +
            (existingLines ? `（已有对照账本参考：${existingLines}。已有条目请沿用原名和已定新名，仅在状态/关系发生新变化时更新描述。）\n` : '') +
            `\n严格按以下 JSON 格式返回：\n` +
            `{\n` +
            `  "summary": "改后新版剧情摘要...",\n` +
            `  "entities": [\n` +
            `    {\n` +
            `      "originalName": "原书人名/称谓（若与新名一致也填上）",\n` +
            `      "name": "改后最新名称",\n` +
            `      "category": "人物|势力|物品|地点|伏笔",\n` +
            `      "aliases": "原别名,新别名,原称谓,新称谓",\n` +
            `      "description": "改后性别、身份、性格、与主角关系及当前状态（50~120字）"\n` +
            `    }\n` +
            `  ]\n` +
            `}\n\n` +
            `【原章片段】\n${origClip}\n\n` +
            `【魔改后新章】\n${newClip}`,
    };
}

export function buildSummaryPrompt(bookTitle, chapterIndex, chapterTitle, content) {
    return {
        systemPrompt: '你是小说剧情分析师。请用精炼、客观的中文总结本章核心剧情，不遗漏关键人物变动、伏笔、物品获得和地点转换。',
        userPrompt: `请为小说《${bookTitle}》第 ${chapterIndex} 章《${chapterTitle}》撰写 150~250 字的精简剧情摘要（纯文本，不要标题和废话）：\n\n${content}`,
    };
}

export function buildEntityExtractPrompt(bookTitle, chapterIndex, chapterTitle, content, existingNames = []) {
    const existingHint = existingNames.length
        ? `\n（已有设定名参考：${existingNames.slice(0, 60).join('、')}。如果已有角色在本章出现重大状态/身份/关系变化，请输出更新后的条目；没有新信息则忽略。）`
        : '';

    return {
        systemPrompt: '你是小说世界书设定提取器。你只输出合法的 JSON 数组，不输出任何多余文字。',
        userPrompt:
            `请从小说《${bookTitle}》第 ${chapterIndex} 章《${chapterTitle}》中提取本章重要或有状态变化的人物、势力、关键物品、重要地点或核心伏笔。${existingHint}\n\n` +
            `严格按以下 JSON 数组格式返回（最多 6 条，如果没有值得记录的则返回 []）：\n` +
            `[{"originalName":"原名","name":"名称","category":"人物|势力|物品|地点|伏笔","aliases":"逗号分隔别名","description":"简明设定与当前状态（50-120字）"}]\n\n` +
            `【本章正文】\n${content}`,
    };
}
