// llm.js - 酒馆破甲预设桥接 + 副API + 防拒答与清洗引擎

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

/**
 * Extract active SillyTavern Chat Completion preset system/jailbreak prompts & trailing prefill
 * (Used when engine === 'st_raw' and user enables 'inheritSTPreset')
 */
export function extractActiveSTPreset() {
    try {
        const ctx = getSTContext();
        const oai = ctx.chatCompletionSettings;
        if (!oai || !Array.isArray(oai.prompts)) return { systemText: '', prefill: '' };

        const promptMap = new Map();
        for (const p of oai.prompts) {
            if (p && p.identifier) promptMap.set(p.identifier, p);
        }

        // Find active prompt order (character_id 100001 is global default in ST)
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

/**
 * Clean AI output: remove <think>...</think>, markdown code blocks, custom regex
 */
export function cleanAIOutput(rawText, settings = {}) {
    let text = String(rawText || '').trim();

    if (settings.stripThinkTags !== false) {
        text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
        text = text.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '').trim();
        text = text.replace(/<thought>[\s\S]*?<\/thought>/gi, '').trim();
    }

    if (settings.stripCodeFences !== false) {
        text = text.replace(/^```(?:txt|text|markdown|md|novel)?\s*\n?/i, '');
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

/**
 * Detect refusal or empty/broken response
 */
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
 * Call SillyTavern's native generateQuietPrompt (Uses 100% of current ST Jailbreak & Style Preset!)
 */
async function callSTQuiet(prompt, responseLength) {
    const ctx = getSTContext();
    const fn = ctx.generateQuietPrompt;
    if (typeof fn !== 'function') {
        throw new Error('当前酒馆版本未暴露 generateQuietPrompt 接口，请升级酒馆或切换其他引擎。');
    }

    // Compatibility: ST 1.13+ uses options object (fn.length <= 1), legacy uses positional args (fn.length >= 2)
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

/**
 * Call SillyTavern's native generateRaw (Skips chat history, optional ST preset extraction + Prefill)
 */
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

/**
 * Call OpenAI-compatible Custom / Secondary API
 */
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

/**
 * Unified generation wrapper with retries & refusal guard
 */
export async function runGeneration({
    engine = 'st_quiet', // st_quiet | st_raw | secondary_api | main_custom_api
    systemPrompt = '',
    userPrompt = '',
    prefill = '',
    settings = {},
    minExpectedChars = 15,
    onRetry = null,
}) {
    const maxRetries = Math.max(0, Number(settings.maxRetries ?? 2));
    const maxTokens = Number(settings.maxTokens || 6000);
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

            const cleaned = cleanAIOutput(rawResult, settings);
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

    sections.push(`【当前任务】你正在协助修改长篇小说《${bookTitle}》的第 ${chapterIndex} 章《${chapterTitle}》${isPartial ? '（局部选中片段）' : '（完整章节）'}。`);

    if (globalDirective && globalDirective.trim()) {
        sections.push(`【全书魔改铁律 / 全局设定（最高优先级，绝不可违背）】\n${globalDirective.trim()}`);
    }

    if (entities.length > 0) {
        const entLines = entities.map((e) => `- [${e.category || '设定'}] ${e.name}${e.aliases ? `（别名：${e.aliases}）` : ''}：${e.description}`).join('\n');
        sections.push(`【本章关联人物与设定台账（必须严格保持人设与设定一致）】\n${entLines}`);
    }

    if (prevSummaries.length > 0) {
        sections.push(`【前文剧情摘要】\n${prevSummaries.join('\n')}`);
    }

    if (prevTail && prevTail.trim()) {
        sections.push(`【上一章末尾衔接参考（请自然承接，不要重复写这段内容）】\n${prevTail.trim()}`);
    }

    if (presetPrompt && presetPrompt.trim()) {
        sections.push(`【改写模板要求】\n${presetPrompt.trim()}`);
    }

    if (highPriorityRequirement && highPriorityRequirement.trim()) {
        sections.push(`【本次高优先级具体修改指令（若与模板冲突，以此处为准）】\n${highPriorityRequirement.trim()}`);
    }

    sections.push(`【待修改原文】\n${originalText}`);

    sections.push(
        `【输出铁律】\n` +
        `1. 直接输出修改后的小说正文，绝对不要输出任何开场白、解释说明、修改总结或章节标题外的多余废话。\n` +
        `2. 严格保留中文小说段落排版与沉浸感，服从上述所有修改指令与当前文风设定。`
    );

    return {
        systemPrompt: '你是顶级长篇小说改写与文风精修专家。请严格服从用户给出的全书铁律、设定台账和具体修改指令，直接输出高质量的小说正文。',
        userPrompt: sections.join('\n\n'),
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
            `[{"name":"名称","category":"人物|势力|物品|地点|伏笔","aliases":"逗号分隔别名","description":"简明设定与当前状态（50-120字）"}]\n\n` +
            `【本章正文】\n${content}`,
    };
}
