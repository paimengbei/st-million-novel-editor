// index.js - 千万字小说AI改写工坊 (NovelForge) SillyTavern 扩展主入口

import {
    generateId,
    listBooks,
    getBook,
    saveBook,
    deleteBook,
    bulkInsertChapters,
    getChapterByIndex,
    saveChapter,
    getChapterListPage,
    getBookStats,
    getChapterContext,
    searchBookFullText,
    exportBookChaptersStream,
    addChapterSnapshot,
    getChapterSnapshots,
    listEntities,
    saveEntity,
    deleteEntity,
    matchEntitiesForText,
} from './db.js';

import {
    SPLIT_PRESETS,
    readTxtFileSmart,
    splitNovelToChapters,
    triggerTxtDownload,
} from './parser.js';

import { renderDiffHtml } from './diff.js';

import {
    getSTContext,
    runGeneration,
    fetchOpenAIModels,
    buildRewritePrompt,
    buildSummaryPrompt,
    buildEntityExtractPrompt,
    RefusalOrError,
} from './llm.js';

const MODULE_NAME = 'st_million_novel_editor';

const DEFAULT_REWRITE_PRESETS = [
    {
        id: 'polish',
        name: '文风精修润色（保留原剧情）',
        prompt: '在不改变核心剧情、出场人物和事件结果的前提下，大幅提升文笔质感：增强画面感、动作细节、心理描写与对话张力，消除网文口水话和重复用词。',
    },
    {
        id: 'expand',
        name: '细节扩写（增强沉浸与情绪）',
        prompt: '将原文扩写约 30%~50%，重点补足环境氛围、微表情、动作交锋和感官细节，放慢关键场景的节奏，让阅读体验更具沉浸感。',
    },
    {
        id: 'condense',
        name: '去水精简（加快节奏）',
        prompt: '剔除注水废话、重复心理活动和拖沓铺垫，保留所有核心剧情、伏笔和精彩对话，使整体叙事干脆利落、节奏紧凑。',
    },
    {
        id: 'rewrite_plot',
        name: '剧情/人设魔改（强执行改写）',
        prompt: '严格按照【全书魔改铁律】与【本次高优先级具体修改指令】对本章剧情、人物性格、互动关系或结局走向进行彻底改写，确保逻辑自洽且与前文自然衔接。',
    },
    {
        id: 'dark_mature',
        name: '暗黑写实 / 成人向风格改写',
        prompt: '将整体基调改为冷峻、写实、充满张力与成人文学质感的叙事风格，强化人物欲望、权谋冲突与真实感，摒弃幼稚说教与廉价爽文腔。',
    },
    {
        id: 'custom_blank',
        name: '空白模板（完全听高优先级指令）',
        prompt: '',
    },
];

const DEFAULT_SETTINGS = {
    mainEngine: 'st_quiet', // st_quiet | st_raw | main_custom_api
    inheritSTPreset: true,
    customPrefill: '',
    maxTokens: 6000,
    maxRetries: 2,
    enableRefusalGuard: true,
    stripThinkTags: true,
    stripCodeFences: true,
    customCleanRegex: '',
    alertSoundVibrate: true,
    prevSummaryCount: 3,
    prevTailChars: 500,
    autoInjectEntities: true,
    activeBookId: '',
    activeRewritePresetId: 'polish',
    rewritePresets: DEFAULT_REWRITE_PRESETS,
    secondaryApi: {
        url: 'https://api.deepseek.com/v1',
        key: '',
        model: 'deepseek-chat',
        maxTokens: 2048,
        temperature: 0.3,
    },
    mainCustomApi: {
        url: '',
        key: '',
        model: '',
        maxTokens: 6000,
        temperature: 0.75,
    },
};

// Runtime state
const state = {
    activeTab: 'library', // library | editor | bible | settings
    books: [],
    currentBook: null,
    currentBookStats: null,
    chapterPage: 1,
    chapterPageSize: 50,
    currentChapter: null,
    diffViewMode: 'diff', // diff | edit_draft
    isGenerating: false,
    searchResults: [],
    searchAbort: null,
    entities: [],
    editingEntityId: null,
    // Batch queue state
    batch: {
        running: false,
        paused: false,
        stopRequested: false,
        taskType: 'summary', // summary | entity | rewrite
        indices: [],
        cursor: 0,
        doneCount: 0,
        failCount: 0,
        logs: [],
    },
};

// ==================== Settings Helpers ====================

function getSettings() {
    const ctx = getSTContext();
    if (!ctx.extensionSettings) ctx.extensionSettings = {};
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = ctx.extensionSettings[MODULE_NAME];
    // Fill missing defaults
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) {
            s[k] = typeof v === 'object' ? structuredClone(v) : v;
        }
    }
    if (!Array.isArray(s.rewritePresets) || s.rewritePresets.length === 0) {
        s.rewritePresets = structuredClone(DEFAULT_REWRITE_PRESETS);
    }
    if (!s.secondaryApi) s.secondaryApi = structuredClone(DEFAULT_SETTINGS.secondaryApi);
    if (!s.mainCustomApi) s.mainCustomApi = structuredClone(DEFAULT_SETTINGS.mainCustomApi);
    return s;
}

function saveSettings() {
    const ctx = getSTContext();
    if (typeof ctx.saveSettingsDebounced === 'function') {
        ctx.saveSettingsDebounced();
    }
}

function notify(msg, type = 'info') {
    if (window.toastr && typeof window.toastr[type] === 'function') {
        window.toastr[type](msg, '小说改写工坊');
    } else {
        console.log(`[NovelForge][${type}]`, msg);
    }
}

function triggerAlertFeedback() {
    const s = getSettings();
    if (!s.alertSoundVibrate) return;
    try {
        if (navigator.vibrate) navigator.vibrate([180, 80, 180]);
    } catch { /* ignore */ }
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
            const ac = new AudioCtx();
            const osc = ac.createOscillator();
            const gain = ac.createGain();
            osc.type = 'sine';
            osc.frequency.value = 660;
            gain.gain.value = 0.08;
            osc.connect(gain);
            gain.connect(ac.destination);
            osc.start();
            setTimeout(() => {
                osc.stop();
                ac.close().catch(() => {});
            }, 220);
        }
    } catch { /* ignore */ }
}

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function formatNumber(n) {
    const num = Number(n) || 0;
    if (num >= 10000) return `${(num / 10000).toFixed(2)} 万`;
    return String(num);
}

// ==================== UI Construction ====================

function buildModalHtml() {
    return `
    <div id="nf-modal-overlay" class="nf-hidden">
        <div class="nf-dialog">
            <div class="nf-header">
                <div class="nf-header-title">
                    <i class="fa-solid fa-book-open-reader" style="color:#818cf8;"></i>
                    <span>千万字小说AI改写工坊</span>
                    <span class="nf-badge-ver">v0.1.1</span>
                </div>
                <div class="nf-header-actions">
                    <button type="button" id="nf-minimize-btn" class="nf-btn nf-icon-btn" title="最小化（后台队列继续运行）">
                        <i class="fa-solid fa-minus"></i>
                    </button>
                    <button type="button" id="nf-close-btn" class="nf-btn nf-icon-btn nf-btn-danger" title="关闭面板">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <div class="nf-tabs">
                <button class="nf-tab-btn active" data-tab="library"><i class="fa-solid fa-book"></i><span>书库/检索</span></button>
                <button class="nf-tab-btn" data-tab="editor"><i class="fa-solid fa-pen-nib"></i><span>精修/对比</span></button>
                <button class="nf-tab-btn" data-tab="bible"><i class="fa-solid fa-sitemap"></i><span>设定/批量</span></button>
                <button class="nf-tab-btn" data-tab="settings"><i class="fa-solid fa-sliders"></i><span>引擎/预设</span></button>
            </div>

            <div class="nf-body">
                <!-- ==================== TAB 1: LIBRARY & FULL-TEXT SEARCH ==================== -->
                <div id="nf-pane-library" class="nf-pane active">
                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📥 导入千万字小说（TXT 本地分库，不卡酒馆）</span>
                        </div>
                        <div class="nf-field" style="width:100%;">
                            <label>第一步：选择 TXT 小说文件（支持 1000 万字+）</label>
                            <input type="file" id="nf-file-input" class="nf-file-input-hidden" />
                            <label for="nf-file-input" id="nf-file-picker-btn" class="nf-file-picker">
                                <i class="fa-solid fa-folder-open"></i>
                                <span id="nf-file-picker-text">点击这里选择手机/电脑里的 TXT 文件</span>
                            </label>
                        </div>
                        <div class="nf-row nf-import-opts-row">
                            <div class="nf-field">
                                <label>文件编码</label>
                                <select id="nf-encoding-select" class="nf-select">
                                    <option value="auto">自动识别 (UTF8 / GBK)</option>
                                    <option value="utf-8">强制 UTF-8</option>
                                    <option value="gb18030">强制 GBK / GB18030</option>
                                </select>
                            </div>
                            <div class="nf-field">
                                <label>分章规则</label>
                                <select id="nf-split-mode" class="nf-select">
                                    <option value="cn_standard">中文标准（第X章/回/节/卷）</option>
                                    <option value="cn_loose">中文宽松（含 001. / Chapter）</option>
                                    <option value="en_chapter">英文（Chapter X）</option>
                                    <option value="fixed_length">按固定字数强制切分</option>
                                    <option value="custom">自定义正则表达式</option>
                                </select>
                            </div>
                        </div>
                        <div id="nf-split-extra-row" class="nf-row" style="display:none;">
                            <div class="nf-field" id="nf-fixed-len-wrap" style="display:none;">
                                <label>每章切分字数</label>
                                <input type="number" id="nf-fixed-chars" class="nf-input" value="3000" min="500" max="20000" />
                            </div>
                            <div class="nf-field" id="nf-custom-regex-wrap" style="display:none;">
                                <label>自定义章节标题正则（每行匹配）</label>
                                <input type="text" id="nf-custom-split-regex" class="nf-input" placeholder="例如：^第\\d+章.*$" />
                            </div>
                        </div>
                        <div class="nf-row">
                            <button type="button" id="nf-import-btn" class="nf-btn nf-btn-primary nf-btn-full-mobile">
                                <i class="fa-solid fa-file-import"></i> 第二步：开始解析并存入本地数据库
                            </button>
                            <span id="nf-import-status" class="nf-hint"></span>
                        </div>
                        <div id="nf-import-progress-box" style="display:none;">
                            <div class="nf-progress-wrap"><div id="nf-import-progress-bar" class="nf-progress-bar"></div></div>
                        </div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📚 当前书库</span>
                            <div class="nf-row-nowrap">
                                <button id="nf-export-book-btn" class="nf-btn nf-btn-sm nf-btn-success"><i class="fa-solid fa-download"></i> 导出改后TXT</button>
                                <button id="nf-delete-book-btn" class="nf-btn nf-btn-sm nf-btn-danger"><i class="fa-solid fa-trash"></i> 删书</button>
                            </div>
                        </div>
                        <div class="nf-row">
                            <select id="nf-book-select" class="nf-select" style="flex:1;"></select>
                        </div>
                        <div id="nf-book-stats" class="nf-stats-bar">尚未导入小说</div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>🔍 全书千万字跨章检索（蝴蝶效应定位）</span>
                        </div>
                        <div class="nf-row">
                            <input type="text" id="nf-search-input" class="nf-input" style="flex:1;" placeholder="输入人物名、道具、地名或台词，秒搜全书命中章节..." />
                            <button id="nf-search-btn" class="nf-btn nf-btn-primary"><i class="fa-solid fa-magnifying-glass"></i> 全文检索</button>
                        </div>
                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-search-regex" /> 正则搜索</label>
                            <label class="nf-check"><input type="checkbox" id="nf-search-title-only" /> 仅搜标题</label>
                            <button id="nf-search-to-batch-btn" class="nf-btn nf-btn-sm nf-btn-warn" style="display:none; margin-left:auto;">
                                <i class="fa-solid fa-bolt"></i> 将命中章节送入批量改写队列
                            </button>
                        </div>
                        <div id="nf-search-status" class="nf-hint"></div>
                        <div id="nf-search-results" class="nf-chapter-list" style="display:none;"></div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📑 章节目录</span>
                            <div class="nf-row-nowrap">
                                <input type="number" id="nf-jump-ch-input" class="nf-input" style="width:82px; padding:4px 8px;" placeholder="章号" min="1" />
                                <button id="nf-jump-ch-btn" class="nf-btn nf-btn-sm">直达</button>
                            </div>
                        </div>
                        <div id="nf-chapter-list" class="nf-chapter-list"></div>
                        <div class="nf-row" style="justify-content:space-between;">
                            <button id="nf-page-prev" class="nf-btn nf-btn-sm">上一页</button>
                            <span id="nf-page-info" class="nf-hint">第 1 页</span>
                            <button id="nf-page-next" class="nf-btn nf-btn-sm">下一页</button>
                        </div>
                    </div>
                </div>

                <!-- ==================== TAB 2: EDITOR & REWRITE & DIFF ==================== -->
                <div id="nf-pane-editor" class="nf-pane">
                    <div class="nf-card">
                        <div class="nf-row" style="justify-content:space-between;">
                            <div class="nf-row-nowrap">
                                <button id="nf-ed-prev" class="nf-btn nf-btn-sm"><i class="fa-solid fa-chevron-left"></i> 上一章</button>
                                <button id="nf-ed-next" class="nf-btn nf-btn-sm">下一章 <i class="fa-solid fa-chevron-right"></i></button>
                            </div>
                            <div class="nf-row-nowrap">
                                <button id="nf-ed-save-manual" class="nf-btn nf-btn-sm"><i class="fa-solid fa-floppy-disk"></i> 手动保存</button>
                                <button id="nf-ed-history-btn" class="nf-btn nf-btn-sm"><i class="fa-solid fa-clock-rotate-left"></i> 历史回滚</button>
                            </div>
                        </div>
                        <div class="nf-row">
                            <input type="text" id="nf-ed-title" class="nf-input" style="flex:1; font-weight:700;" placeholder="请先在书库中选择一章..." />
                            <span id="nf-ed-meta" class="nf-hint"></span>
                        </div>
                        <textarea id="nf-ed-content" class="nf-textarea nf-editor-textarea" placeholder="此处显示当前章节正文。你可以直接手动编辑，也可以用手指/鼠标划选一段文字进行局部精修。"></textarea>

                        <details>
                            <summary class="nf-hint" style="cursor:pointer; font-weight:600; color:#a5b4fc;">📌 本章摘要（供后续章节自动注入上下文，点击展开）</summary>
                            <div style="margin-top:8px; display:flex; flex-direction:column; gap:6px;">
                                <textarea id="nf-ed-summary" class="nf-textarea" style="min-height:66px;" placeholder="本章剧情摘要（可点下方按钮用便宜副API自动生成，也可手写）"></textarea>
                                <div class="nf-row">
                                    <button id="nf-ed-gen-summary" class="nf-btn nf-btn-sm"><i class="fa-solid fa-wand-magic-sparkles"></i> 生成本章摘要</button>
                                    <button id="nf-ed-extract-entities" class="nf-btn nf-btn-sm"><i class="fa-solid fa-user-plus"></i> 提取本章人物/设定</button>
                                    <button id="nf-ed-save-summary" class="nf-btn nf-btn-sm nf-btn-success">保存摘要</button>
                                </div>
                            </div>
                        </details>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>⚡ AI 改写控制台（自动挂载酒馆破甲与文风预设）</span>
                        </div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>改写模板预设</label>
                                <select id="nf-rewrite-preset-select" class="nf-select"></select>
                            </div>
                            <div class="nf-field" style="max-width:170px;">
                                <label>改写范围</label>
                                <select id="nf-rewrite-scope" class="nf-select">
                                    <option value="full">整章改写</option>
                                    <option value="selection">仅改写正文选中片段</option>
                                </select>
                            </div>
                        </div>

                        <div class="nf-field">
                            <label style="color:#fcd34d; font-weight:700;">🔥 高优先级具体修改要求（随心所欲提要求，优先级高于模板）</label>
                            <textarea id="nf-high-priority-req" class="nf-textarea nf-priority-box" placeholder="例如：把反派张三改成冷艳女反派张素霜，删掉主角圣母心独白，把后半段打斗改得极其血腥写实且压迫感拉满..."></textarea>
                        </div>

                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-summary" checked /> 注入前文摘要</label>
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-tail" checked /> 注入上章末尾衔接</label>
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-entities" checked /> 自动匹配设定台账</label>
                        </div>

                        <div class="nf-row">
                            <button id="nf-run-rewrite-btn" class="nf-btn nf-btn-primary" style="flex:1;">
                                <i class="fa-solid fa-wand-sparkles"></i> 立即调用 AI 改写
                            </button>
                            <button id="nf-edit-preset-btn" class="nf-btn nf-btn-sm" title="管理/新增改写模板">模板管理</button>
                        </div>
                        <div id="nf-rewrite-status" class="nf-hint"></div>
                    </div>

                    <!-- Diff & Draft Review Card -->
                    <div id="nf-diff-card" class="nf-card" style="display:none;">
                        <div class="nf-card-title">
                            <span>🔍 AI 改写结果审核（确认后才会覆盖原文）</span>
                            <div class="nf-row-nowrap">
                                <button id="nf-toggle-diff-view" class="nf-btn nf-btn-sm">切换手动微调</button>
                            </div>
                        </div>
                        <div id="nf-diff-container"></div>
                        <textarea id="nf-draft-textarea" class="nf-textarea nf-editor-textarea" style="display:none;"></textarea>
                        <div class="nf-row">
                            <button id="nf-accept-draft-btn" class="nf-btn nf-btn-success" style="flex:1;">
                                <i class="fa-solid fa-check"></i> 采纳覆盖原文（自动存回滚快照）
                            </button>
                            <button id="nf-discard-draft-btn" class="nf-btn nf-btn-danger">
                                <i class="fa-solid fa-trash"></i> 丢弃草稿
                            </button>
                        </div>
                    </div>

                    <!-- History Rollback Box -->
                    <div id="nf-history-card" class="nf-card" style="display:none;">
                        <div class="nf-card-title">
                            <span>🕒 本章历史快照（一键回滚）</span>
                            <button id="nf-close-history-btn" class="nf-btn nf-btn-sm">关闭</button>
                        </div>
                        <div id="nf-history-list" class="nf-entity-list"></div>
                    </div>
                </div>

                <!-- ==================== TAB 3: GLOBAL BIBLE & BATCH QUEUE ==================== -->
                <div id="nf-pane-bible" class="nf-pane">
                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📜 全书魔改铁律 / 总纲（每次改写自动置顶注入）</span>
                            <button id="nf-save-global-bible-btn" class="nf-btn nf-btn-sm nf-btn-success">保存铁律</button>
                        </div>
                        <textarea id="nf-global-bible-input" class="nf-textarea" style="min-height:90px;" placeholder="写下你想贯通全书的修改总原则。例如：1. 主角林风性格全程冷酷果断；2. 角色李四从第50章起改为女性李思瑶且暗恋主角；3. 禁止出现任何现代网络热梗..."></textarea>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>🗂️ 动态设定台账（自动世界书：正文出现关键词自动注入）</span>
                            <button id="nf-new-entity-btn" class="nf-btn nf-btn-sm nf-btn-primary"><i class="fa-solid fa-plus"></i> 新增条目</button>
                        </div>

                        <div id="nf-entity-form" style="display:none; flex-direction:column; gap:8px; padding:10px; background:rgba(0,0,0,0.28); border-radius:8px;">
                            <div class="nf-row">
                                <div class="nf-field">
                                    <label>名称</label>
                                    <input type="text" id="nf-ent-name" class="nf-input" placeholder="如：林风 / 青霜剑" />
                                </div>
                                <div class="nf-field" style="max-width:120px;">
                                    <label>分类</label>
                                    <select id="nf-ent-cat" class="nf-select">
                                        <option value="人物">人物</option>
                                        <option value="势力">势力</option>
                                        <option value="物品">物品</option>
                                        <option value="地点">地点</option>
                                        <option value="伏笔">伏笔</option>
                                    </select>
                                </div>
                            </div>
                            <div class="nf-row">
                                <div class="nf-field">
                                    <label>触发别名（逗号分隔）</label>
                                    <input type="text" id="nf-ent-aliases" class="nf-input" placeholder="如：风哥,林师兄" />
                                </div>
                                <label class="nf-check" style="margin-top:16px;"><input type="checkbox" id="nf-ent-always" /> 常驻蓝灯（每章必注入）</label>
                            </div>
                            <div class="nf-field">
                                <label>设定描述 / 最新状态</label>
                                <textarea id="nf-ent-desc" class="nf-textarea" placeholder="描述人设、性格、修改后的关系或境界变化..."></textarea>
                            </div>
                            <div class="nf-row">
                                <button id="nf-save-entity-btn" class="nf-btn nf-btn-sm nf-btn-success">保存条目</button>
                                <button id="nf-cancel-entity-btn" class="nf-btn nf-btn-sm">取消</button>
                            </div>
                        </div>

                        <div id="nf-entity-list" class="nf-entity-list"></div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>🚀 后台批量任务队列（支持断点暂停、防拒答保护）</span>
                        </div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>任务类型</label>
                                <select id="nf-batch-type" class="nf-select">
                                    <option value="summary">批量生成章节摘要（推荐用便宜副API）</option>
                                    <option value="entity">批量提取人物/设定台账（推荐用便宜副API）</option>
                                    <option value="rewrite">批量AI改写章节（挂载酒馆破甲/文风预设）</option>
                                </select>
                            </div>
                            <div class="nf-field">
                                <label>目标章节来源</label>
                                <select id="nf-batch-source" class="nf-select">
                                    <option value="range">按章节范围（如第 1 ~ 50 章）</option>
                                    <option value="custom_list">指定章节号列表（或搜索命中章节）</option>
                                </select>
                            </div>
                        </div>

                        <div id="nf-batch-range-row" class="nf-row">
                            <div class="nf-field">
                                <label>起始章号</label>
                                <input type="number" id="nf-batch-start" class="nf-input" value="1" min="1" />
                            </div>
                            <div class="nf-field">
                                <label>结束章号</label>
                                <input type="number" id="nf-batch-end" class="nf-input" value="10" min="1" />
                            </div>
                        </div>

                        <div id="nf-batch-list-row" class="nf-field" style="display:none;">
                            <label>指定章节号（用逗号分隔，例如 5,12,88,301）</label>
                            <input type="text" id="nf-batch-indices-input" class="nf-input" placeholder="5,12,88,301" />
                        </div>

                        <div id="nf-batch-rewrite-opts" style="display:none; flex-direction:column; gap:8px;">
                            <div class="nf-field">
                                <label>批量改写指令（将与当前选中的改写模板叠加）</label>
                                <textarea id="nf-batch-req-input" class="nf-textarea nf-priority-box" placeholder="输入适用于这批章节的统一改写指令..."></textarea>
                            </div>
                            <div class="nf-row">
                                <label class="nf-check"><input type="checkbox" id="nf-batch-auto-accept" /> 自动采纳覆盖原文（留回滚快照；不勾选则存为待审核草稿）</label>
                            </div>
                        </div>

                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-batch-skip-done" checked /> 摘要/设定任务跳过已有摘要的章节</label>
                        </div>

                        <div class="nf-row">
                            <button id="nf-batch-start-btn" class="nf-btn nf-btn-primary"><i class="fa-solid fa-play"></i> 启动队列</button>
                            <button id="nf-batch-pause-btn" class="nf-btn nf-btn-warn" disabled><i class="fa-solid fa-pause"></i> 暂停</button>
                            <button id="nf-batch-stop-btn" class="nf-btn nf-btn-danger" disabled><i class="fa-solid fa-stop"></i> 终止</button>
                        </div>

                        <div class="nf-progress-wrap"><div id="nf-batch-progress-bar" class="nf-progress-bar"></div></div>
                        <div id="nf-batch-status-text" class="nf-hint">队列空闲</div>
                        <div id="nf-batch-log" class="nf-log-box">等待任务启动...</div>
                    </div>
                </div>

                <!-- ==================== TAB 4: ENGINE & API SETTINGS ==================== -->
                <div id="nf-pane-settings" class="nf-pane">
                    <div class="nf-tip-box">
                        <b>💡 最佳破甲与文风实战建议：</b><br>
                        选择<b>「酒馆完整预设模式」</b>时，会 100% 走你酒馆当前选中的<b>破甲/文风预设、Prefill 和 API</b>。为了避免无关聊天记录污染改书，强烈建议在酒馆新建一张<b>空白角色卡（改书专用卡）</b>并开一个空白对话，然后点 🪄 魔棒进入本插件改书！
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>🧠 主力改写引擎（负责动笔改正文）</span></div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>改写调用模式</label>
                                <select id="nf-set-main-engine" class="nf-select">
                                    <option value="st_quiet">模式1：酒馆完整破甲预设模式 (generateQuietPrompt - 推荐)</option>
                                    <option value="st_raw">模式2：酒馆纯净无聊天记录模式 (generateRaw + 提取预设破甲)</option>
                                    <option value="main_custom_api">模式3：独立自定义 OpenAI 兼容主力 API</option>
                                </select>
                            </div>
                            <div class="nf-field" style="max-width:140px;">
                                <label>最大输出 Token</label>
                                <input type="number" id="nf-set-max-tokens" class="nf-input" value="6000" min="500" max="32000" />
                            </div>
                        </div>

                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-set-inherit-preset" checked /> 模式2自动提取当前酒馆预设中的破甲/文风词与 Prefill</label>
                        </div>

                        <div class="nf-field">
                            <label>自定义 Prefill 预填充（模式2/模式3可用，留空则自动使用预设自带）</label>
                            <input type="text" id="nf-set-custom-prefill" class="nf-input" placeholder="例如：好的，以下是严格按照要求改写后的小说正文：\n" />
                        </div>

                        <div id="nf-main-custom-api-box" style="display:none; flex-direction:column; gap:8px; padding:10px; background:rgba(0,0,0,0.25); border-radius:8px;">
                            <div class="nf-row">
                                <div class="nf-field">
                                    <label>主力 API Base URL</label>
                                    <input type="text" id="nf-main-api-url" class="nf-input" placeholder="https://api.example.com/v1" />
                                </div>
                                <div class="nf-field">
                                    <label>API Key</label>
                                    <input type="password" id="nf-main-api-key" class="nf-input" placeholder="sk-..." />
                                </div>
                            </div>
                            <div class="nf-row">
                                <div class="nf-field">
                                    <label>模型名称</label>
                                    <input type="text" id="nf-main-api-model" class="nf-input" placeholder="claude-sonnet-4 / gemini-2.5-pro..." />
                                </div>
                                <button id="nf-main-fetch-models" class="nf-btn nf-btn-sm" style="margin-top:18px;">拉取模型</button>
                            </div>
                        </div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>💸 便宜副 API（专跑千万字摘要建库 & 设定提取，省钱核心）</span></div>
                        <div class="nf-hint">如果不填副 API Key，摘要与设定提取会自动回退到酒馆主 API。强烈建议填入 DeepSeek / Gemini Flash 等极低价高速接口！</div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>副 API Base URL</label>
                                <input type="text" id="nf-sec-api-url" class="nf-input" placeholder="https://api.deepseek.com/v1" />
                            </div>
                            <div class="nf-field">
                                <label>副 API Key</label>
                                <input type="password" id="nf-sec-api-key" class="nf-input" placeholder="sk-..." />
                            </div>
                        </div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>副模型名称</label>
                                <input type="text" id="nf-sec-api-model" class="nf-input" placeholder="deepseek-chat / gemini-2.5-flash" list="nf-sec-model-datalist" />
                                <datalist id="nf-sec-model-datalist"></datalist>
                            </div>
                            <button id="nf-sec-fetch-models" class="nf-btn nf-btn-sm" style="margin-top:18px;">拉取模型</button>
                            <button id="nf-sec-test-btn" class="nf-btn nf-btn-sm nf-btn-primary" style="margin-top:18px;">测试连通</button>
                        </div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>🛡️ 防拒答、上下文与输出清洗</span></div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>默认注入前文摘要章数</label>
                                <input type="number" id="nf-set-prev-sum" class="nf-input" value="3" min="0" max="20" />
                            </div>
                            <div class="nf-field">
                                <label>默认上章末尾衔接字数</label>
                                <input type="number" id="nf-set-prev-tail" class="nf-input" value="500" min="0" max="3000" />
                            </div>
                            <div class="nf-field">
                                <label>失败/拒答自动重试次数</label>
                                <input type="number" id="nf-set-retries" class="nf-input" value="2" min="0" max="5" />
                            </div>
                        </div>
                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-set-refusal-guard" checked /> 拒答/截断检测（绝不把报错写进正文，批量时自动暂停）</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-strip-think" checked /> 自动清洗 &lt;think&gt; 思维链</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-strip-fence" checked /> 自动清洗 Markdown 代码块外壳</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-alert" checked /> 批量暂停/完成时震动与提示音</label>
                        </div>
                        <div class="nf-field">
                            <label>额外自定义输出清洗正则（每行一条，匹配到的内容将被删除）</label>
                            <textarea id="nf-set-clean-regex" class="nf-textarea" style="min-height:56px;" placeholder="例如：^以下是修改后的正文[:：]?\\s*"></textarea>
                        </div>
                        <div class="nf-row">
                            <button id="nf-save-settings-btn" class="nf-btn nf-btn-success"><i class="fa-solid fa-check"></i> 保存全部配置</button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <!-- Floating Mini Status Pill for Background Batch Jobs -->
    <div id="nf-floating-pill" class="nf-hidden">
        <span class="nf-pulse-dot"></span>
        <span id="nf-pill-text">小说批量任务运行中...</span>
    </div>
    `;
}

// ==================== Render & State Sync ====================

function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.nf-tab-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.nf-pane').forEach((pane) => {
        pane.classList.toggle('active', pane.id === `nf-pane-${tabName}`);
    });
}

async function refreshBooksList(selectBookId = null) {
    state.books = await listBooks();
    const sel = document.getElementById('nf-book-select');
    if (!sel) return;

    if (state.books.length === 0) {
        sel.innerHTML = '<option value="">（尚未导入小说）</option>';
        state.currentBook = null;
        document.getElementById('nf-book-stats').innerHTML = '请先在上方导入 TXT 小说文件';
        document.getElementById('nf-chapter-list').innerHTML = '';
        return;
    }

    sel.innerHTML = state.books.map((b) =>
        `<option value="${b.id}">${escapeHtml(b.title)}（${b.chapterCount || 0} 章 / ${formatNumber(b.totalChars)}字）</option>`
    ).join('');

    const s = getSettings();
    const targetId = selectBookId || s.activeBookId || state.books[0].id;
    const valid = state.books.find((b) => b.id === targetId) ? targetId : state.books[0].id;
    sel.value = valid;
    await selectBook(valid);
}

async function selectBook(bookId) {
    if (!bookId) return;
    const book = await getBook(bookId);
    if (!book) return;
    state.currentBook = book;
    const s = getSettings();
    s.activeBookId = bookId;
    saveSettings();

    const stats = await getBookStats(bookId);
    state.currentBookStats = stats;

    document.getElementById('nf-book-stats').innerHTML = `
        <span class="nf-stat-pill">📖 <b>${stats.chapterCount}</b> 章</span>
        <span class="nf-stat-pill">✍️ 总字数 <b>${formatNumber(stats.totalChars)}</b></span>
        <span class="nf-stat-pill">✅ 已改 <b>${stats.editedCount}</b> 章</span>
        <span class="nf-stat-pill">📝 待审草稿 <b>${stats.draftCount}</b></span>
        <span class="nf-stat-pill">🧠 已摘要 <b>${stats.summarizedCount}</b> 章</span>
    `;

    // Sync Global Bible
    document.getElementById('nf-global-bible-input').value = book.globalBible || '';
    document.getElementById('nf-batch-end').value = Math.min(stats.chapterCount || 1, 10);

    state.chapterPage = 1;
    await renderChapterList();
    await refreshEntitiesList();

    // Load chapter 1 into editor if none loaded for this book
    if (!state.currentChapter || state.currentChapter.bookId !== bookId) {
        if (stats.chapterCount > 0) {
            await loadChapterIntoEditor(1, false);
        }
    }
}

async function renderChapterList() {
    const container = document.getElementById('nf-chapter-list');
    if (!state.currentBook) {
        container.innerHTML = '<div class="nf-hint">无章节</div>';
        return;
    }

    const totalChapters = state.currentBookStats?.chapterCount || state.currentBook.chapterCount || 0;
    const totalPages = Math.max(1, Math.ceil(totalChapters / state.chapterPageSize));
    state.chapterPage = Math.max(1, Math.min(state.chapterPage, totalPages));

    const items = await getChapterListPage(state.currentBook.id, state.chapterPage, state.chapterPageSize);
    document.getElementById('nf-page-info').textContent = `第 ${state.chapterPage} / ${totalPages} 页（共 ${totalChapters} 章）`;

    if (items.length === 0) {
        container.innerHTML = '<div class="nf-hint">当前页无章节</div>';
        return;
    }

    container.innerHTML = items.map((ch) => {
        const isCurrent = state.currentChapter && state.currentChapter.id === ch.id;
        const statusBadge = ch.status === 'edited'
            ? '<span class="nf-status-tag nf-tag-edited">已改</span>'
            : '<span class="nf-status-tag nf-tag-raw">原稿</span>';
        const draftBadge = ch.hasDraft ? '<span class="nf-status-tag nf-tag-draft">有草稿</span>' : '';
        const sumBadge = ch.hasSummary ? '<span class="nf-status-tag nf-tag-summary">已摘要</span>' : '';
        return `
            <div class="nf-chapter-item ${isCurrent ? 'active' : ''}" data-ch-index="${ch.index}">
                <div class="nf-chapter-item-main">
                    <div class="nf-chapter-item-title">#${ch.index} ${escapeHtml(ch.title)}</div>
                    <div class="nf-chapter-item-meta">
                        <span>${ch.charCount} 字</span>
                        ${statusBadge}${draftBadge}${sumBadge}
                    </div>
                </div>
                <i class="fa-solid fa-angle-right" style="opacity:0.5;"></i>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.nf-chapter-item').forEach((el) => {
        el.addEventListener('click', () => {
            const idx = Number(el.dataset.chIndex);
            loadChapterIntoEditor(idx, true);
        });
    });
}

async function loadChapterIntoEditor(chapterIndex, goToEditorTab = true) {
    if (!state.currentBook) return;
    const ch = await getChapterByIndex(state.currentBook.id, chapterIndex);
    if (!ch) {
        notify(`未找到第 ${chapterIndex} 章`, 'warning');
        return;
    }
    state.currentChapter = ch;

    document.getElementById('nf-ed-title').value = ch.title || '';
    document.getElementById('nf-ed-content').value = ch.content || '';
    document.getElementById('nf-ed-summary').value = ch.summary || '';
    document.getElementById('nf-ed-meta').textContent = `#${ch.index} / ${state.currentBookStats?.chapterCount || '?'} · ${(ch.content || '').length} 字`;
    document.getElementById('nf-history-card').style.display = 'none';

    renderDraftReviewArea();

    if (goToEditorTab) {
        switchTab('editor');
    }
}

function renderDraftReviewArea() {
    const ch = state.currentChapter;
    const card = document.getElementById('nf-diff-card');
    if (!ch || !ch.draftContent || !ch.draftContent.trim()) {
        card.style.display = 'none';
        return;
    }
    card.style.display = 'flex';
    const diffContainer = document.getElementById('nf-diff-container');
    const draftArea = document.getElementById('nf-draft-textarea');
    draftArea.value = ch.draftContent;

    if (state.diffViewMode === 'diff') {
        diffContainer.innerHTML = renderDiffHtml(ch.content || '', ch.draftContent);
        diffContainer.style.display = 'block';
        draftArea.style.display = 'none';
        document.getElementById('nf-toggle-diff-view').textContent = '切换手动微调';
    } else {
        diffContainer.style.display = 'none';
        draftArea.style.display = 'block';
        document.getElementById('nf-toggle-diff-view').textContent = '切换红绿对比';
    }
}

function renderRewritePresetsSelect() {
    const s = getSettings();
    const sel = document.getElementById('nf-rewrite-preset-select');
    if (!sel) return;
    sel.innerHTML = s.rewritePresets.map((p) =>
        `<option value="${p.id}">${escapeHtml(p.name)}</option>`
    ).join('');
    sel.value = s.activeRewritePresetId || s.rewritePresets[0]?.id || '';
}

async function refreshEntitiesList() {
    const container = document.getElementById('nf-entity-list');
    if (!state.currentBook) {
        container.innerHTML = '<div class="nf-hint">请先选择小说</div>';
        return;
    }
    state.entities = await listEntities(state.currentBook.id);
    if (state.entities.length === 0) {
        container.innerHTML = '<div class="nf-hint">暂无设定条目。你可以手动新增，或在精修页/批量队列中用便宜副 API 自动提取。</div>';
        return;
    }

    container.innerHTML = state.entities.map((e) => `
        <div class="nf-entity-item" data-ent-id="${e.id}">
            <div class="nf-row" style="justify-content:space-between;">
                <div>
                    <span class="nf-status-tag nf-tag-summary">${escapeHtml(e.category || '设定')}</span>
                    <b style="margin-left:4px;">${escapeHtml(e.name)}</b>
                    ${e.alwaysInject ? '<span class="nf-status-tag nf-tag-edited" style="margin-left:4px;">蓝灯常驻</span>' : ''}
                    ${e.aliases ? `<span class="nf-hint" style="margin-left:6px;">别名: ${escapeHtml(e.aliases)}</span>` : ''}
                </div>
                <div class="nf-row-nowrap">
                    <button class="nf-btn nf-btn-sm nf-ent-edit-btn" data-id="${e.id}">编辑</button>
                    <button class="nf-btn nf-btn-sm nf-btn-danger nf-ent-del-btn" data-id="${e.id}">删</button>
                </div>
            </div>
            <div class="nf-hint" style="color:#e2e8f0;">${escapeHtml(e.description)}</div>
        </div>
    `).join('');

    container.querySelectorAll('.nf-ent-edit-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const ent = state.entities.find((x) => x.id === btn.dataset.id);
            if (!ent) return;
            state.editingEntityId = ent.id;
            document.getElementById('nf-ent-name').value = ent.name || '';
            document.getElementById('nf-ent-cat').value = ent.category || '人物';
            document.getElementById('nf-ent-aliases').value = ent.aliases || '';
            document.getElementById('nf-ent-always').checked = Boolean(ent.alwaysInject);
            document.getElementById('nf-ent-desc').value = ent.description || '';
            document.getElementById('nf-entity-form').style.display = 'flex';
        });
    });

    container.querySelectorAll('.nf-ent-del-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
            if (!confirm('确定删除这条设定吗？')) return;
            await deleteEntity(btn.dataset.id);
            await refreshEntitiesList();
        });
    });
}

function loadSettingsToUI() {
    const s = getSettings();
    document.getElementById('nf-set-main-engine').value = s.mainEngine || 'st_quiet';
    document.getElementById('nf-set-max-tokens').value = s.maxTokens || 6000;
    document.getElementById('nf-set-inherit-preset').checked = s.inheritSTPreset !== false;
    document.getElementById('nf-set-custom-prefill').value = s.customPrefill || '';

    document.getElementById('nf-main-api-url').value = s.mainCustomApi?.url || '';
    document.getElementById('nf-main-api-key').value = s.mainCustomApi?.key || '';
    document.getElementById('nf-main-api-model').value = s.mainCustomApi?.model || '';

    document.getElementById('nf-sec-api-url').value = s.secondaryApi?.url || '';
    document.getElementById('nf-sec-api-key').value = s.secondaryApi?.key || '';
    document.getElementById('nf-sec-api-model').value = s.secondaryApi?.model || '';

    document.getElementById('nf-set-prev-sum').value = s.prevSummaryCount ?? 3;
    document.getElementById('nf-set-prev-tail').value = s.prevTailChars ?? 500;
    document.getElementById('nf-set-retries').value = s.maxRetries ?? 2;
    document.getElementById('nf-set-refusal-guard').checked = s.enableRefusalGuard !== false;
    document.getElementById('nf-set-strip-think').checked = s.stripThinkTags !== false;
    document.getElementById('nf-set-strip-fence').checked = s.stripCodeFences !== false;
    document.getElementById('nf-set-alert').checked = s.alertSoundVibrate !== false;
    document.getElementById('nf-set-clean-regex').value = s.customCleanRegex || '';

    document.getElementById('nf-main-custom-api-box').style.display =
        s.mainEngine === 'main_custom_api' ? 'flex' : 'none';
}

function saveSettingsFromUI() {
    const s = getSettings();
    s.mainEngine = document.getElementById('nf-set-main-engine').value;
    s.maxTokens = Number(document.getElementById('nf-set-max-tokens').value) || 6000;
    s.inheritSTPreset = document.getElementById('nf-set-inherit-preset').checked;
    s.customPrefill = document.getElementById('nf-set-custom-prefill').value;

    s.mainCustomApi = {
        ...s.mainCustomApi,
        url: document.getElementById('nf-main-api-url').value.trim(),
        key: document.getElementById('nf-main-api-key').value.trim(),
        model: document.getElementById('nf-main-api-model').value.trim(),
        maxTokens: s.maxTokens,
    };

    s.secondaryApi = {
        ...s.secondaryApi,
        url: document.getElementById('nf-sec-api-url').value.trim(),
        key: document.getElementById('nf-sec-api-key').value.trim(),
        model: document.getElementById('nf-sec-api-model').value.trim(),
    };

    s.prevSummaryCount = Math.max(0, Number(document.getElementById('nf-set-prev-sum').value) || 0);
    s.prevTailChars = Math.max(0, Number(document.getElementById('nf-set-prev-tail').value) || 0);
    s.maxRetries = Math.max(0, Number(document.getElementById('nf-set-retries').value) || 0);
    s.enableRefusalGuard = document.getElementById('nf-set-refusal-guard').checked;
    s.stripThinkTags = document.getElementById('nf-set-strip-think').checked;
    s.stripCodeFences = document.getElementById('nf-set-strip-fence').checked;
    s.alertSoundVibrate = document.getElementById('nf-set-alert').checked;
    s.customCleanRegex = document.getElementById('nf-set-clean-regex').value;

    saveSettings();
    notify('配置已保存', 'success');
}

function updateSelectedFileUI(file) {
    const btn = document.getElementById('nf-file-picker-btn');
    const txt = document.getElementById('nf-file-picker-text');
    if (!btn || !txt) return;
    if (!file) {
        btn.classList.remove('has-file');
        txt.textContent = '点击这里选择手机/电脑里的 TXT 文件';
        return;
    }
    const mb = (file.size / 1024 / 1024).toFixed(2);
    btn.classList.add('has-file');
    txt.textContent = `已选择：${file.name}（${mb} MB）`;
    if (!/\.txt$/i.test(file.name)) {
        notify('注意：所选文件不是 .txt 后缀，解析时将尝试按纯文本读取', 'warning');
    }
}

// ==================== Core Actions ====================

async function handleImportTxt() {
    const fileInput = document.getElementById('nf-file-input');
    const file = fileInput.files?.[0];
    if (!file) {
        notify('请先点击上方虚线框选择 TXT 小说文件', 'warning');
        const picker = document.getElementById('nf-file-picker-btn');
        if (picker) {
            picker.classList.remove('nf-picker-shake');
            void picker.offsetWidth;
            picker.classList.add('nf-picker-shake');
        }
        return;
    }

    const btn = document.getElementById('nf-import-btn');
    const statusEl = document.getElementById('nf-import-status');
    const progBox = document.getElementById('nf-import-progress-box');
    const progBar = document.getElementById('nf-import-progress-bar');

    btn.disabled = true;
    progBox.style.display = 'block';
    progBar.style.width = '5%';
    statusEl.textContent = `正在读取文件 (${(file.size / 1024 / 1024).toFixed(2)} MB)...`;

    try {
        const encodingMode = document.getElementById('nf-encoding-select').value;
        const splitMode = document.getElementById('nf-split-mode').value;
        const fixedChars = Number(document.getElementById('nf-fixed-chars').value) || 3000;
        const customRegex = document.getElementById('nf-custom-split-regex').value;

        const { text, detected } = await readTxtFileSmart(file, encodingMode);
        statusEl.textContent = `编码识别为 ${detected}，共 ${formatNumber(text.length)} 字，正在切分章节...`;
        progBar.style.width = '20%';
        await new Promise((r) => setTimeout(r, 20));

        const { chapters, fallbackUsed } = splitNovelToChapters(text, {
            mode: splitMode,
            fixedChars,
            customRegex,
        });

        const bookId = generateId('book');
        const bookTitle = file.name.replace(/\.txt$/i, '');
        const totalChars = chapters.reduce((acc, c) => acc + (c.content?.length || 0), 0);

        statusEl.textContent = `共切分出 ${chapters.length} 章${fallbackUsed ? '（未匹配到标准章名，已按固定字数切分）' : ''}，正在分批写入 IndexedDB...`;

        await bulkInsertChapters(bookId, chapters, (done, total) => {
            const pct = 20 + Math.round((done / total) * 80);
            progBar.style.width = `${pct}%`;
            statusEl.textContent = `入库中：${done} / ${total} 章...`;
        });

        await saveBook({
            id: bookId,
            title: bookTitle,
            totalChars,
            chapterCount: chapters.length,
            globalBible: '',
            createdAt: Date.now(),
        });

        progBar.style.width = '100%';
        statusEl.textContent = `✅ 导入完成：《${bookTitle}》（${chapters.length} 章，${formatNumber(totalChars)} 字）`;
        notify(`成功导入《${bookTitle}》，共 ${chapters.length} 章！`, 'success');
        fileInput.value = '';
        updateSelectedFileUI(null);
        await refreshBooksList(bookId);
    } catch (err) {
        console.error('[NovelForge] Import failed:', err);
        statusEl.textContent = `❌ 导入失败：${err.message}`;
        notify(`导入失败：${err.message}`, 'error');
    } finally {
        btn.disabled = false;
    }
}

async function handleExportBook() {
    if (!state.currentBook) {
        notify('没有可导出的小说', 'warning');
        return;
    }
    const book = state.currentBook;
    notify('正在打包导出全文 TXT，请稍候...', 'info');
    const parts = [];
    await exportBookChaptersStream(book.id, (ch) => {
        parts.push(`${ch.title}\n\n${ch.content}\n\n`);
    });
    triggerTxtDownload(`${book.title}_改写版.txt`, parts);
    notify(`《${book.title}》已开始下载`, 'success');
}

async function handleFullTextSearch() {
    if (!state.currentBook) {
        notify('请先导入并选择小说', 'warning');
        return;
    }
    const query = document.getElementById('nf-search-input').value.trim();
    if (!query) {
        notify('请输入搜索关键词', 'warning');
        return;
    }

    if (state.searchAbort) state.searchAbort.abort();
    state.searchAbort = new AbortController();

    const useRegex = document.getElementById('nf-search-regex').checked;
    const searchTitleOnly = document.getElementById('nf-search-title-only').checked;
    const statusEl = document.getElementById('nf-search-status');
    const resEl = document.getElementById('nf-search-results');
    const toBatchBtn = document.getElementById('nf-search-to-batch-btn');

    statusEl.textContent = '正在流式扫描全书...';
    resEl.style.display = 'none';
    toBatchBtn.style.display = 'none';

    try {
        const matches = await searchBookFullText(
            state.currentBook.id,
            query,
            { useRegex, searchTitleOnly, maxResults: 500, signal: state.searchAbort.signal },
            (scanned, total, hitCount) => {
                statusEl.textContent = `扫描进度：${scanned} / ${total} 章 · 已命中 ${hitCount} 章`;
            }
        );

        state.searchResults = matches;
        if (matches.length === 0) {
            statusEl.textContent = `全书检索完成，未找到匹配“${query}”的章节。`;
            resEl.innerHTML = '';
            return;
        }

        statusEl.textContent = `✅ 共命中 ${matches.length} 章${matches.length >= 500 ? '（已达单次显示上限 500 章）' : ''}，点击任意项直接跳转精修：`;
        toBatchBtn.style.display = 'inline-flex';
        resEl.style.display = 'flex';

        resEl.innerHTML = matches.map((m) => `
            <div class="nf-chapter-item" data-hit-index="${m.index}">
                <div class="nf-chapter-item-main">
                    <div class="nf-chapter-item-title">#${m.index} ${escapeHtml(m.title)} <span class="nf-status-tag nf-tag-summary">命中 ${m.hitCount} 次</span></div>
                    <div class="nf-search-snippet">${escapeHtml(m.snippet)}</div>
                </div>
            </div>
        `).join('');

        resEl.querySelectorAll('.nf-chapter-item').forEach((el) => {
            el.addEventListener('click', () => {
                loadChapterIntoEditor(Number(el.dataset.hitIndex), true);
            });
        });
    } catch (err) {
        statusEl.textContent = `❌ 搜索出错：${err.message}`;
    }
}

async function handleRewriteCurrentChapter() {
    if (!state.currentBook || !state.currentChapter) {
        notify('请先在书库中选择一个章节', 'warning');
        return;
    }
    if (state.isGenerating) {
        notify('正在生成中，请稍候...', 'warning');
        return;
    }

    const s = getSettings();
    const ch = state.currentChapter;
    const editorEl = document.getElementById('nf-ed-content');
    const currentText = editorEl.value;
    const scope = document.getElementById('nf-rewrite-scope').value;

    let targetText = currentText;
    let selStart = 0;
    let selEnd = currentText.length;
    let isPartial = false;

    if (scope === 'selection') {
        selStart = editorEl.selectionStart;
        selEnd = editorEl.selectionEnd;
        if (selEnd <= selStart) {
            notify('当前为“仅改写选中片段”模式，请先在正文框里划选一段文字，或切换为“整章改写”。', 'warning');
            return;
        }
        targetText = currentText.slice(selStart, selEnd);
        isPartial = true;
    }

    if (!targetText.trim()) {
        notify('待改写内容为空', 'warning');
        return;
    }

    const presetId = document.getElementById('nf-rewrite-preset-select').value;
    s.activeRewritePresetId = presetId;
    saveSettings();
    const preset = s.rewritePresets.find((p) => p.id === presetId);
    const highPriorityReq = document.getElementById('nf-high-priority-req').value.trim();

    const useSummary = document.getElementById('nf-ctx-summary').checked;
    const useTail = document.getElementById('nf-ctx-tail').checked;
    const useEntities = document.getElementById('nf-ctx-entities').checked;

    const btn = document.getElementById('nf-run-rewrite-btn');
    const statusEl = document.getElementById('nf-rewrite-status');
    state.isGenerating = true;
    btn.disabled = true;
    statusEl.textContent = '⏳ 正在拼装上下文与酒馆破甲/文风预设，请求 AI 改写中...';

    try {
        const ctxData = await getChapterContext(
            state.currentBook.id,
            ch.index,
            useSummary ? (s.prevSummaryCount ?? 3) : 0,
            useTail ? (s.prevTailChars ?? 500) : 0
        );

        const matchedEntities = useEntities
            ? await matchEntitiesForText(state.currentBook.id, targetText, 15)
            : [];

        const { systemPrompt, userPrompt } = buildRewritePrompt({
            bookTitle: state.currentBook.title,
            chapterIndex: ch.index,
            chapterTitle: document.getElementById('nf-ed-title').value || ch.title,
            originalText: targetText,
            isPartial,
            globalDirective: state.currentBook.globalBible || '',
            entities: matchedEntities,
            prevSummaries: ctxData.summaries,
            prevTail: ctxData.prevTail,
            presetPrompt: preset?.prompt || '',
            highPriorityRequirement: highPriorityReq,
        });

        statusEl.textContent = `⏳ 正在等待模型回复（已挂载 ${matchedEntities.length} 条设定、${ctxData.summaries.length} 章摘要）...`;

        const rewritten = await runGeneration({
            engine: s.mainEngine || 'st_quiet',
            systemPrompt,
            userPrompt,
            settings: s,
            minExpectedChars: Math.min(20, Math.floor(targetText.length * 0.2)),
            onRetry: (attempt, max, reason) => {
                statusEl.textContent = `⚠️ 第 ${attempt}/${max} 次重试（原因：${reason}）...`;
            },
        });

        // Assemble final chapter draft (if partial, splice back into full chapter)
        const fullDraft = isPartial
            ? currentText.slice(0, selStart) + rewritten + currentText.slice(selEnd)
            : rewritten;

        ch.content = currentText;
        ch.draftContent = fullDraft;
        await saveChapter(ch);

        state.diffViewMode = 'diff';
        renderDraftReviewArea();
        statusEl.textContent = `✅ 改写完成！请在下方红绿对比区审核，满意后点击“采纳覆盖原文”。`;
        notify('AI 改写完成，请审核对比结果', 'success');
    } catch (err) {
        console.error('[NovelForge] Rewrite error:', err);
        statusEl.textContent = `❌ 改写失败（原文未被改动）：${err.message}`;
        notify(`改写失败：${err.message}`, 'error');
    } finally {
        state.isGenerating = false;
        btn.disabled = false;
    }
}

function getUtilityEngine() {
    const s = getSettings();
    if (s.secondaryApi?.url && s.secondaryApi?.model && s.secondaryApi?.key) {
        return 'secondary_api';
    }
    return s.mainEngine || 'st_quiet';
}

async function generateSummaryForChapter(book, ch) {
    const s = getSettings();
    const { systemPrompt, userPrompt } = buildSummaryPrompt(book.title, ch.index, ch.title, ch.content);
    const summary = await runGeneration({
        engine: getUtilityEngine(),
        systemPrompt,
        userPrompt,
        settings: s,
        minExpectedChars: 15,
    });
    ch.summary = summary.trim();
    await saveChapter(ch);
    return ch.summary;
}

async function extractEntitiesForChapter(book, ch) {
    const s = getSettings();
    const existing = await listEntities(book.id);
    const existingMap = new Map(existing.map((e) => [e.name.trim(), e]));
    const { systemPrompt, userPrompt } = buildEntityExtractPrompt(
        book.title,
        ch.index,
        ch.title,
        ch.content,
        Array.from(existingMap.keys())
    );

    const raw = await runGeneration({
        engine: getUtilityEngine(),
        systemPrompt,
        userPrompt,
        settings: s,
        minExpectedChars: 2,
    });

    // Extract JSON array from response
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) return 0;
    const arr = JSON.parse(match[0]);
    if (!Array.isArray(arr)) return 0;

    let saved = 0;
    for (const item of arr) {
        if (!item?.name || !item?.description) continue;
        const name = String(item.name).trim();
        const prev = existingMap.get(name);
        await saveEntity({
            id: prev?.id || generateId('ent'),
            bookId: book.id,
            name,
            category: item.category || prev?.category || '人物',
            aliases: item.aliases || prev?.aliases || '',
            description: String(item.description).trim(),
            alwaysInject: prev?.alwaysInject || false,
            updatedChapter: ch.index,
        });
        saved++;
    }
    return saved;
}

// ==================== Batch Queue Runner ====================

function appendBatchLog(msg) {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    state.batch.logs.unshift(`[${ts}] ${msg}`);
    if (state.batch.logs.length > 150) state.batch.logs.pop();
    const box = document.getElementById('nf-batch-log');
    if (box) box.textContent = state.batch.logs.join('\n');
}

function updateBatchUI() {
    const b = state.batch;
    const total = b.indices.length || 1;
    const pct = Math.min(100, Math.round((b.cursor / total) * 100));

    const bar = document.getElementById('nf-batch-progress-bar');
    const txt = document.getElementById('nf-batch-status-text');
    const startBtn = document.getElementById('nf-batch-start-btn');
    const pauseBtn = document.getElementById('nf-batch-pause-btn');
    const stopBtn = document.getElementById('nf-batch-stop-btn');
    const pill = document.getElementById('nf-floating-pill');
    const pillText = document.getElementById('nf-pill-text');

    if (bar) bar.style.width = `${pct}%`;

    const typeLabel = b.taskType === 'summary' ? '批量摘要' : b.taskType === 'entity' ? '批量提取设定' : '批量改写';
    const stateLabel = !b.running ? '空闲' : b.paused ? '已暂停' : '运行中';
    const summaryStr = `${typeLabel} [${stateLabel}]：${b.cursor} / ${b.indices.length}（成功 ${b.doneCount}，失败 ${b.failCount}）`;

    if (txt) txt.textContent = b.indices.length ? summaryStr : '队列空闲';
    if (startBtn) startBtn.disabled = b.running && !b.paused;
    if (pauseBtn) {
        pauseBtn.disabled = !b.running;
        pauseBtn.innerHTML = b.paused
            ? '<i class="fa-solid fa-play"></i> 继续'
            : '<i class="fa-solid fa-pause"></i> 暂停';
    }
    if (stopBtn) stopBtn.disabled = !b.running;

    // Show floating pill if modal is closed and batch is active
    const modalHidden = document.getElementById('nf-modal-overlay')?.classList.contains('nf-hidden');
    if (pill && pillText) {
        if (b.running && modalHidden) {
            pillText.textContent = `${typeLabel}: ${b.cursor}/${b.indices.length}${b.paused ? ' (已暂停)' : ''}`;
            pill.classList.remove('nf-hidden');
        } else {
            pill.classList.add('nf-hidden');
        }
    }
}

async function startBatchQueue() {
    if (!state.currentBook) {
        notify('请先导入并选择小说', 'warning');
        return;
    }

    const b = state.batch;
    if (b.running && b.paused) {
        b.paused = false;
        appendBatchLog('▶ 队列恢复继续执行...');
        updateBatchUI();
        return;
    }

    const taskType = document.getElementById('nf-batch-type').value;
    const source = document.getElementById('nf-batch-source').value;
    const maxCh = state.currentBookStats?.chapterCount || state.currentBook.chapterCount || 0;

    let indices = [];
    if (source === 'range') {
        const start = Math.max(1, Number(document.getElementById('nf-batch-start').value) || 1);
        const end = Math.min(maxCh, Number(document.getElementById('nf-batch-end').value) || start);
        for (let i = start; i <= end; i++) indices.push(i);
    } else {
        const rawList = document.getElementById('nf-batch-indices-input').value;
        indices = [...new Set(
            rawList.split(/[,，\s]+/).map((n) => Number(n.trim())).filter((n) => n >= 1 && n <= maxCh)
        )].sort((a, b2) => a - b2);
    }

    if (indices.length === 0) {
        notify('没有有效的目标章节号', 'warning');
        return;
    }

    b.running = true;
    b.paused = false;
    b.stopRequested = false;
    b.taskType = taskType;
    b.indices = indices;
    b.cursor = 0;
    b.doneCount = 0;
    b.failCount = 0;
    b.logs = [];

    const skipDone = document.getElementById('nf-batch-skip-done').checked;
    const autoAccept = document.getElementById('nf-batch-auto-accept').checked;
    const batchReq = document.getElementById('nf-batch-req-input').value.trim();

    appendBatchLog(`🚀 启动队列：共 ${indices.length} 章（${taskType}）`);
    updateBatchUI();

    const s = getSettings();
    const book = state.currentBook;
    const preset = s.rewritePresets.find((p) => p.id === (s.activeRewritePresetId || 'polish'));

    while (b.cursor < b.indices.length) {
        if (b.stopRequested) {
            appendBatchLog('⏹ 用户手动终止队列。');
            break;
        }
        if (b.paused) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
        }

        const chIdx = b.indices[b.cursor];
        const ch = await getChapterByIndex(book.id, chIdx);
        if (!ch) {
            appendBatchLog(`⚠️ 第 ${chIdx} 章不存在，跳过。`);
            b.cursor++;
            updateBatchUI();
            continue;
        }

        if (taskType === 'summary' && skipDone && ch.summary && ch.summary.trim()) {
            appendBatchLog(`⏭ 第 ${chIdx} 章已有摘要，跳过。`);
            b.cursor++;
            updateBatchUI();
            continue;
        }

        appendBatchLog(`⏳ 正在处理第 ${chIdx} 章《${ch.title}》...`);
        try {
            if (taskType === 'summary') {
                await generateSummaryForChapter(book, ch);
                appendBatchLog(`✅ 第 ${chIdx} 章摘要完成。`);
            } else if (taskType === 'entity') {
                const count = await extractEntitiesForChapter(book, ch);
                appendBatchLog(`✅ 第 ${chIdx} 章提取并更新 ${count} 条设定。`);
            } else if (taskType === 'rewrite') {
                const ctxData = await getChapterContext(book.id, ch.index, s.prevSummaryCount ?? 3, s.prevTailChars ?? 500);
                const matchedEnts = await matchEntitiesForText(book.id, ch.content, 15);
                const { systemPrompt, userPrompt } = buildRewritePrompt({
                    bookTitle: book.title,
                    chapterIndex: ch.index,
                    chapterTitle: ch.title,
                    originalText: ch.content,
                    isPartial: false,
                    globalDirective: book.globalBible || '',
                    entities: matchedEnts,
                    prevSummaries: ctxData.summaries,
                    prevTail: ctxData.prevTail,
                    presetPrompt: preset?.prompt || '',
                    highPriorityRequirement: batchReq,
                });

                const rewritten = await runGeneration({
                    engine: s.mainEngine || 'st_quiet',
                    systemPrompt,
                    userPrompt,
                    settings: s,
                    minExpectedChars: Math.min(30, Math.floor((ch.content?.length || 100) * 0.25)),
                });

                if (autoAccept) {
                    await addChapterSnapshot(book.id, ch.id, ch.content, `批量改写前快照 (${batchReq.slice(0, 20)})`);
                    ch.content = rewritten;
                    ch.draftContent = '';
                    ch.status = 'edited';
                } else {
                    ch.draftContent = rewritten;
                }
                await saveChapter(ch);
                appendBatchLog(`✅ 第 ${chIdx} 章改写完成（${autoAccept ? '已采纳并存快照' : '已存待审核草稿'}）。`);
            }

            b.doneCount++;
            b.cursor++;
            updateBatchUI();
        } catch (err) {
            b.failCount++;
            appendBatchLog(`❌ 第 ${chIdx} 章出错：${err.message}`);
            if (err instanceof RefusalOrError && err.isRefusal) {
                b.paused = true;
                appendBatchLog('🛑 触发防拒答保护：已自动暂停队列，请调整破甲预设或指令后点“继续”。');
                notify(`批量队列在第 ${chIdx} 章触发防拒答保护并已暂停`, 'warning');
                triggerAlertFeedback();
                updateBatchUI();
                continue;
            }
            // Pause on repeated hard failure so we don't burn API quota
            b.paused = true;
            appendBatchLog('⏸ 遇到接口错误，已暂停队列（修复后点“继续”可从本章续跑）。');
            notify(`第 ${chIdx} 章执行失败，队列已暂停`, 'error');
            triggerAlertFeedback();
            updateBatchUI();
        }

        // Small courtesy cooldown between requests
        await new Promise((r) => setTimeout(r, 600));
    }

    b.running = false;
    b.paused = false;
    updateBatchUI();
    await selectBook(book.id);
    if (!b.stopRequested) {
        appendBatchLog(`🎉 批量队列全部完成！成功 ${b.doneCount} 章，失败 ${b.failCount} 章。`);
        notify(`批量任务完成！成功 ${b.doneCount} 章`, 'success');
        triggerAlertFeedback();
    }
}

// ==================== Event Wiring ====================

function bindEvents() {
    // Modal open/close/minimize
    const overlay = document.getElementById('nf-modal-overlay');
    const closeModal = () => {
        overlay.classList.add('nf-hidden');
        updateBatchUI();
    };
    document.getElementById('nf-close-btn').addEventListener('click', closeModal);
    document.getElementById('nf-minimize-btn').addEventListener('click', closeModal);
    document.getElementById('nf-floating-pill').addEventListener('click', openModal);

    // Tabs
    document.querySelectorAll('.nf-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Split mode extra inputs
    document.getElementById('nf-split-mode').addEventListener('change', (e) => {
        const val = e.target.value;
        const extraRow = document.getElementById('nf-split-extra-row');
        const fixedWrap = document.getElementById('nf-fixed-len-wrap');
        const regexWrap = document.getElementById('nf-custom-regex-wrap');
        fixedWrap.style.display = val === 'fixed_length' ? 'flex' : 'none';
        regexWrap.style.display = val === 'custom' ? 'flex' : 'none';
        extraRow.style.display = (val === 'fixed_length' || val === 'custom') ? 'flex' : 'none';
    });

    // Library actions
    document.getElementById('nf-file-input').addEventListener('change', (e) => {
        const file = e.target.files?.[0] || null;
        updateSelectedFileUI(file);
    });
    document.getElementById('nf-import-btn').addEventListener('click', handleImportTxt);
    document.getElementById('nf-book-select').addEventListener('change', (e) => selectBook(e.target.value));
    document.getElementById('nf-export-book-btn').addEventListener('click', handleExportBook);
    document.getElementById('nf-delete-book-btn').addEventListener('click', async () => {
        if (!state.currentBook) return;
        if (!confirm(`确定彻底删除《${state.currentBook.title}》及其全部章节、设定与历史版本？`)) return;
        await deleteBook(state.currentBook.id);
        state.currentChapter = null;
        notify('已删除小说', 'info');
        await refreshBooksList();
    });

    // Chapter pagination & jump
    document.getElementById('nf-page-prev').addEventListener('click', () => {
        if (state.chapterPage > 1) {
            state.chapterPage--;
            renderChapterList();
        }
    });
    document.getElementById('nf-page-next').addEventListener('click', () => {
        state.chapterPage++;
        renderChapterList();
    });
    document.getElementById('nf-jump-ch-btn').addEventListener('click', () => {
        const idx = Number(document.getElementById('nf-jump-ch-input').value);
        if (idx >= 1) loadChapterIntoEditor(idx, true);
    });

    // Full-text search
    document.getElementById('nf-search-btn').addEventListener('click', handleFullTextSearch);
    document.getElementById('nf-search-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') handleFullTextSearch();
    });
    document.getElementById('nf-search-to-batch-btn').addEventListener('click', () => {
        if (!state.searchResults.length) return;
        const idxStr = state.searchResults.map((m) => m.index).join(',');
        document.getElementById('nf-batch-type').value = 'rewrite';
        document.getElementById('nf-batch-source').value = 'custom_list';
        document.getElementById('nf-batch-range-row').style.display = 'none';
        document.getElementById('nf-batch-list-row').style.display = 'flex';
        document.getElementById('nf-batch-rewrite-opts').style.display = 'flex';
        document.getElementById('nf-batch-indices-input').value = idxStr;
        switchTab('bible');
        notify(`已将 ${state.searchResults.length} 个命中章节填入批量改写队列`, 'success');
    });

    // Editor navigation & manual save
    document.getElementById('nf-ed-prev').addEventListener('click', () => {
        if (state.currentChapter && state.currentChapter.index > 1) {
            loadChapterIntoEditor(state.currentChapter.index - 1, false);
        }
    });
    document.getElementById('nf-ed-next').addEventListener('click', () => {
        const max = state.currentBookStats?.chapterCount || 0;
        if (state.currentChapter && state.currentChapter.index < max) {
            loadChapterIntoEditor(state.currentChapter.index + 1, false);
        }
    });
    document.getElementById('nf-ed-save-manual').addEventListener('click', async () => {
        if (!state.currentChapter) return;
        const ch = state.currentChapter;
        await addChapterSnapshot(state.currentBook.id, ch.id, ch.content, '手动编辑前快照');
        ch.title = document.getElementById('nf-ed-title').value.trim() || ch.title;
        ch.content = document.getElementById('nf-ed-content').value;
        ch.status = 'edited';
        await saveChapter(ch);
        document.getElementById('nf-ed-meta').textContent = `#${ch.index} · ${ch.content.length} 字`;
        notify('手动修改已保存（已自动备份快照）', 'success');
    });

    // Chapter summary & entity extract
    document.getElementById('nf-ed-save-summary').addEventListener('click', async () => {
        if (!state.currentChapter) return;
        state.currentChapter.summary = document.getElementById('nf-ed-summary').value.trim();
        await saveChapter(state.currentChapter);
        notify('摘要已保存', 'success');
    });
    document.getElementById('nf-ed-gen-summary').addEventListener('click', async () => {
        if (!state.currentBook || !state.currentChapter) return;
        const btn = document.getElementById('nf-ed-gen-summary');
        btn.disabled = true;
        btn.textContent = '生成中...';
        try {
            const sum = await generateSummaryForChapter(state.currentBook, state.currentChapter);
            document.getElementById('nf-ed-summary').value = sum;
            notify('章节摘要已生成', 'success');
        } catch (err) {
            notify(`摘要生成失败：${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-wand-magic-sparkles"></i> 生成本章摘要';
        }
    });
    document.getElementById('nf-ed-extract-entities').addEventListener('click', async () => {
        if (!state.currentBook || !state.currentChapter) return;
        const btn = document.getElementById('nf-ed-extract-entities');
        btn.disabled = true;
        btn.textContent = '提取中...';
        try {
            const count = await extractEntitiesForChapter(state.currentBook, state.currentChapter);
            await refreshEntitiesList();
            notify(`成功提取并更新 ${count} 条人物/设定台账`, 'success');
        } catch (err) {
            notify(`设定提取失败：${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-user-plus"></i> 提取本章人物/设定';
        }
    });

    // AI Rewrite & Preset manager
    document.getElementById('nf-run-rewrite-btn').addEventListener('click', handleRewriteCurrentChapter);
    document.getElementById('nf-edit-preset-btn').addEventListener('click', () => {
        const s = getSettings();
        const selId = document.getElementById('nf-rewrite-preset-select').value;
        const cur = s.rewritePresets.find((p) => p.id === selId);
        const action = prompt(
            `当前模板：【${cur?.name || ''}】\n提示词：${cur?.prompt || '（空）'}\n\n输入 1 = 修改当前模板提示词\n输入 2 = 新增自定义模板槽位\n输入 3 = 删除当前模板`,
            '1'
        );
        if (action === '1' && cur) {
            const nextPrompt = prompt('请输入新的模板提示词：', cur.prompt);
            if (nextPrompt !== null) {
                cur.prompt = nextPrompt;
                saveSettings();
                notify('模板已更新', 'success');
            }
        } else if (action === '2') {
            const name = prompt('请输入新模板名称：', '我的自定义文风');
            if (!name) return;
            const pText = prompt('请输入新模板提示词：', '');
            if (pText === null) return;
            const id = generateId('preset');
            s.rewritePresets.push({ id, name: name.trim(), prompt: pText });
            s.activeRewritePresetId = id;
            saveSettings();
            renderRewritePresetsSelect();
            notify('已新增模板槽位', 'success');
        } else if (action === '3' && cur) {
            if (s.rewritePresets.length <= 1) {
                notify('至少保留一个模板', 'warning');
                return;
            }
            s.rewritePresets = s.rewritePresets.filter((p) => p.id !== cur.id);
            s.activeRewritePresetId = s.rewritePresets[0].id;
            saveSettings();
            renderRewritePresetsSelect();
            notify('模板已删除', 'info');
        }
    });

    // Diff & Draft actions
    document.getElementById('nf-toggle-diff-view').addEventListener('click', () => {
        if (state.diffViewMode === 'edit_draft' && state.currentChapter) {
            state.currentChapter.draftContent = document.getElementById('nf-draft-textarea').value;
        }
        state.diffViewMode = state.diffViewMode === 'diff' ? 'edit_draft' : 'diff';
        renderDraftReviewArea();
    });
    document.getElementById('nf-accept-draft-btn').addEventListener('click', async () => {
        if (!state.currentBook || !state.currentChapter) return;
        const ch = state.currentChapter;
        const finalDraft = state.diffViewMode === 'edit_draft'
            ? document.getElementById('nf-draft-textarea').value
            : ch.draftContent;
        if (!finalDraft) return;

        await addChapterSnapshot(state.currentBook.id, ch.id, ch.content, 'AI改写采纳前快照');
        ch.content = finalDraft;
        ch.draftContent = '';
        ch.status = 'edited';
        await saveChapter(ch);

        document.getElementById('nf-ed-content').value = ch.content;
        document.getElementById('nf-ed-meta').textContent = `#${ch.index} · ${ch.content.length} 字`;
        renderDraftReviewArea();
        notify('已采纳新版本覆盖正文，旧版本已存入历史快照！', 'success');
        await selectBook(state.currentBook.id);
    });
    document.getElementById('nf-discard-draft-btn').addEventListener('click', async () => {
        if (!state.currentChapter) return;
        state.currentChapter.draftContent = '';
        await saveChapter(state.currentChapter);
        renderDraftReviewArea();
        notify('草稿已丢弃', 'info');
    });

    // History rollback
    document.getElementById('nf-ed-history-btn').addEventListener('click', async () => {
        if (!state.currentChapter) return;
        const card = document.getElementById('nf-history-card');
        const listEl = document.getElementById('nf-history-list');
        const snaps = await getChapterSnapshots(state.currentChapter.id);
        card.style.display = 'flex';

        const rows = [];
        if (state.currentChapter.originalContent) {
            rows.push(`
                <div class="nf-entity-item">
                    <div class="nf-row" style="justify-content:space-between;">
                        <b>📦 最初导入原稿（${state.currentChapter.originalContent.length} 字）</b>
                        <button class="nf-btn nf-btn-sm nf-btn-warn" id="nf-restore-origin-btn">恢复初版原稿</button>
                    </div>
                </div>
            `);
        }
        for (const sn of snaps) {
            const dt = new Date(sn.timestamp).toLocaleString('zh-CN');
            rows.push(`
                <div class="nf-entity-item">
                    <div class="nf-row" style="justify-content:space-between;">
                        <span><b>${dt}</b> · ${escapeHtml(sn.note || '快照')}（${(sn.content || '').length} 字）</span>
                        <button class="nf-btn nf-btn-sm nf-restore-snap-btn" data-snap-id="${sn.id}">回滚此版</button>
                    </div>
                </div>
            `);
        }
        listEl.innerHTML = rows.join('') || '<div class="nf-hint">暂无历史快照</div>';

        const origBtn = document.getElementById('nf-restore-origin-btn');
        if (origBtn) {
            origBtn.addEventListener('click', async () => {
                if (!confirm('确定恢复到最初导入的未修改原稿吗？')) return;
                const ch = state.currentChapter;
                await addChapterSnapshot(state.currentBook.id, ch.id, ch.content, '恢复初版前备份');
                ch.content = ch.originalContent;
                await saveChapter(ch);
                document.getElementById('nf-ed-content').value = ch.content;
                notify('已恢复至最初原稿', 'success');
                card.style.display = 'none';
            });
        }

        listEl.querySelectorAll('.nf-restore-snap-btn').forEach((btn) => {
            btn.addEventListener('click', async () => {
                const sn = snaps.find((x) => String(x.id) === btn.dataset.snapId);
                if (!sn) return;
                const ch = state.currentChapter;
                await addChapterSnapshot(state.currentBook.id, ch.id, ch.content, '回滚前备份');
                ch.content = sn.content;
                await saveChapter(ch);
                document.getElementById('nf-ed-content').value = ch.content;
                notify('已回滚至所选历史版本', 'success');
                card.style.display = 'none';
            });
        });
    });
    document.getElementById('nf-close-history-btn').addEventListener('click', () => {
        document.getElementById('nf-history-card').style.display = 'none';
    });

    // Global Bible & Entities
    document.getElementById('nf-save-global-bible-btn').addEventListener('click', async () => {
        if (!state.currentBook) return;
        state.currentBook.globalBible = document.getElementById('nf-global-bible-input').value;
        await saveBook(state.currentBook);
        notify('全书魔改铁律已保存', 'success');
    });
    document.getElementById('nf-new-entity-btn').addEventListener('click', () => {
        state.editingEntityId = null;
        document.getElementById('nf-ent-name').value = '';
        document.getElementById('nf-ent-cat').value = '人物';
        document.getElementById('nf-ent-aliases').value = '';
        document.getElementById('nf-ent-always').checked = false;
        document.getElementById('nf-ent-desc').value = '';
        document.getElementById('nf-entity-form').style.display = 'flex';
    });
    document.getElementById('nf-cancel-entity-btn').addEventListener('click', () => {
        document.getElementById('nf-entity-form').style.display = 'none';
    });
    document.getElementById('nf-save-entity-btn').addEventListener('click', async () => {
        if (!state.currentBook) {
            notify('请先选择小说', 'warning');
            return;
        }
        const name = document.getElementById('nf-ent-name').value.trim();
        const desc = document.getElementById('nf-ent-desc').value.trim();
        if (!name || !desc) {
            notify('名称和设定描述不能为空', 'warning');
            return;
        }
        await saveEntity({
            id: state.editingEntityId || generateId('ent'),
            bookId: state.currentBook.id,
            name,
            category: document.getElementById('nf-ent-cat').value,
            aliases: document.getElementById('nf-ent-aliases').value.trim(),
            alwaysInject: document.getElementById('nf-ent-always').checked,
            description: desc,
        });
        document.getElementById('nf-entity-form').style.display = 'none';
        await refreshEntitiesList();
        notify('设定条目已保存', 'success');
    });

    // Batch Queue controls
    document.getElementById('nf-batch-type').addEventListener('change', (e) => {
        document.getElementById('nf-batch-rewrite-opts').style.display = e.target.value === 'rewrite' ? 'flex' : 'none';
    });
    document.getElementById('nf-batch-source').addEventListener('change', (e) => {
        document.getElementById('nf-batch-range-row').style.display = e.target.value === 'range' ? 'flex' : 'none';
        document.getElementById('nf-batch-list-row').style.display = e.target.value === 'custom_list' ? 'flex' : 'none';
    });
    document.getElementById('nf-batch-start-btn').addEventListener('click', startBatchQueue);
    document.getElementById('nf-batch-pause-btn').addEventListener('click', () => {
        if (!state.batch.running) return;
        state.batch.paused = !state.batch.paused;
        appendBatchLog(state.batch.paused ? '⏸ 用户手动暂停队列' : '▶ 队列继续执行');
        updateBatchUI();
    });
    document.getElementById('nf-batch-stop-btn').addEventListener('click', () => {
        if (!state.batch.running) return;
        state.batch.stopRequested = true;
        state.batch.paused = false;
        updateBatchUI();
    });

    // Settings controls
    document.getElementById('nf-set-main-engine').addEventListener('change', (e) => {
        document.getElementById('nf-main-custom-api-box').style.display =
            e.target.value === 'main_custom_api' ? 'flex' : 'none';
    });
    document.getElementById('nf-save-settings-btn').addEventListener('click', saveSettingsFromUI);

    document.getElementById('nf-sec-fetch-models').addEventListener('click', async () => {
        try {
            const models = await fetchOpenAIModels({
                url: document.getElementById('nf-sec-api-url').value,
                key: document.getElementById('nf-sec-api-key').value,
            });
            const dl = document.getElementById('nf-sec-model-datalist');
            dl.innerHTML = models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
            notify(`成功拉取 ${models.length} 个模型，可在输入框下拉选择`, 'success');
        } catch (err) {
            notify(err.message, 'error');
        }
    });

    document.getElementById('nf-main-fetch-models').addEventListener('click', async () => {
        try {
            const models = await fetchOpenAIModels({
                url: document.getElementById('nf-main-api-url').value,
                key: document.getElementById('nf-main-api-key').value,
            });
            if (models.length) {
                const picked = prompt(`拉取到 ${models.length} 个模型（前10个）：\n${models.slice(0, 10).join('\n')}\n\n请输入要使用的模型名：`, models[0]);
                if (picked) document.getElementById('nf-main-api-model').value = picked.trim();
            }
        } catch (err) {
            notify(err.message, 'error');
        }
    });

    document.getElementById('nf-sec-test-btn').addEventListener('click', async () => {
        saveSettingsFromUI();
        const btn = document.getElementById('nf-sec-test-btn');
        btn.disabled = true;
        btn.textContent = '测试中...';
        try {
            const res = await runGeneration({
                engine: 'secondary_api',
                systemPrompt: 'Reply OK.',
                userPrompt: 'Ping',
                settings: { ...getSettings(), maxRetries: 0, enableRefusalGuard: false },
                minExpectedChars: 1,
            });
            notify(`副 API 连通成功！回复：${res.slice(0, 40)}`, 'success');
        } catch (err) {
            notify(`副 API 测试失败：${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '测试连通';
        }
    });
}

// ==================== Mount Modal & Magic Wand Entry ====================

let modalMounted = false;

function ensureModalMounted() {
    if (modalMounted && document.getElementById('nf-modal-overlay')) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = buildModalHtml();
    while (wrapper.firstElementChild) {
        document.body.appendChild(wrapper.firstElementChild);
    }
    modalMounted = true;
    bindEvents();
    renderRewritePresetsSelect();
    loadSettingsToUI();
}

async function openModal() {
    ensureModalMounted();
    document.getElementById('nf-modal-overlay').classList.remove('nf-hidden');
    document.getElementById('nf-floating-pill').classList.add('nf-hidden');
    // Close SillyTavern's magic wand menu dropdown smoothly
    const extMenu = document.getElementById('extensionsMenu');
    if (extMenu) {
        if (window.$) {
            window.$('#extensionsMenu').hide();
        } else {
            extMenu.style.display = 'none';
        }
    }
    loadSettingsToUI();
    renderRewritePresetsSelect();
    await refreshBooksList();
}

function mountWandMenuButton() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    if (document.getElementById('nf_wand_menu_btn')) return true;

    const item = document.createElement('div');
    item.id = 'nf_wand_menu_btn';
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.setAttribute('tabindex', '0');
    item.innerHTML = `
        <i class="fa-solid fa-book-open-reader"></i>
        <span>千万字小说改写工坊</span>
    `;
    item.addEventListener('click', (e) => {
        e.stopPropagation();
        openModal();
    });
    menu.appendChild(item);
    return true;
}

function mountSettingsDrawerShortcut() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('nf_settings_drawer')) return;

    const html = `
        <div id="nf_settings_drawer" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>📚 千万字小说AI改写工坊 (NovelForge)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <p style="font-size:12px; opacity:0.8; margin:6px 0;">
                    已将快捷入口挂载到输入框左侧 <b>🪄 魔棒菜单</b> 中，手机与电脑均可一键打开。
                </p>
                <button id="nf_open_from_settings" class="menu_button">
                    <i class="fa-solid fa-book-open-reader"></i> 打开小说改写工坊
                </button>
            </div>
        </div>
    `;
    const div = document.createElement('div');
    div.innerHTML = html;
    container.appendChild(div.firstElementChild);
    document.getElementById('nf_open_from_settings')?.addEventListener('click', openModal);
}

// ==================== Bootstrap ====================

function init() {
    ensureModalMounted();

    // Try mounting immediately, and retry in case mobile DOM renders slowly
    let tries = 0;
    const tryMount = () => {
        const ok = mountWandMenuButton();
        mountSettingsDrawerShortcut();
        if (!ok && tries < 20) {
            tries++;
            setTimeout(tryMount, 500);
        }
    };
    tryMount();

    // Also hook SillyTavern APP_READY if available
    const ctx = getSTContext();
    if (ctx.eventSource && ctx.event_types?.APP_READY) {
        ctx.eventSource.on(ctx.event_types.APP_READY, () => {
            mountWandMenuButton();
            mountSettingsDrawerShortcut();
        });
    }

    console.log('[NovelForge] 千万字小说AI改写工坊 v0.1.1 已加载');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
