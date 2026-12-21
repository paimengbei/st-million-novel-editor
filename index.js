// index.js - 千万字小说AI改写工坊 (NovelForge v0.2.0) - 一句话全自动导演 + TauriTavern 移动端适配

import {
    generateId,
    listBooks,
    getBook,
    saveBook,
    deleteBook,
    getDirectorJob,
    saveDirectorJob,
    deleteDirectorJob,
    bulkInsertChapters,
    getChapterByIndex,
    saveChapter,
    getChapterListPage,
    getBookStats,
    getChapterContext,
    getBookSampleText,
    searchBookFullText,
    scanChaptersByKeywords,
    exportBookChaptersStream,
    addChapterSnapshot,
    getChapterSnapshots,
    listEntities,
    saveEntity,
    deleteEntity,
    matchEntitiesForText,
} from './db.js';

import {
    readTxtFileSmart,
    splitNovelToChapters,
    triggerTxtDownload,
} from './parser.js';

import { renderDiffHtml } from './diff.js';

import {
    getSTContext,
    runGeneration,
    fetchOpenAIModels,
    extractJsonFromText,
    buildRewritePrompt,
    buildDirectorPlanPrompt,
    buildBookkeepingPrompt,
    buildSummaryPrompt,
    buildEntityExtractPrompt,
    RefusalOrError,
} from './llm.js';

const MODULE_NAME = 'st_million_novel_editor';

const DEFAULT_REWRITE_PRESETS = [
    {
        id: 'rewrite_plot',
        name: '全书剧情/人设魔改（默认推荐）',
        prompt: '严格按照【全书魔改宪章】【动态对照账本】与【核心指令】对本章剧情、人物性别/性格、互动关系与场景进行彻底改写，确保前后逻辑严密、自然合理且衔接顺畅。',
    },
    {
        id: 'sensual_novel',
        name: '官能/成人向文学质感改写',
        prompt: '强化人物情感张力、感官氛围、细腻的肢体与心理描写，将原作桥段自然重塑为富有成人文学质感与官能张力的叙事，摒弃生硬说教与机械流水账。',
    },
    {
        id: 'polish',
        name: '文风精修润色（保留原剧情）',
        prompt: '在不改变核心剧情与事件结果的前提下，大幅提升文笔质感：增强画面感、动作细节、心理描写与对话张力，消除网文口水话和重复用词。',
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
        id: 'custom_blank',
        name: '空白模板（完全听魔改宪章与酒馆预设）',
        prompt: '',
    },
];

const DEFAULT_SETTINGS = {
    mainEngine: 'st_quiet', // st_quiet | st_raw | main_custom_api
    inheritSTPreset: true,
    customPrefill: '',
    maxTokens: 8000,
    maxRetries: 2,
    enableRefusalGuard: true,
    stripThinkTags: true,
    stripCodeFences: true,
    customCleanRegex: '',
    alertSoundVibrate: true,
    keepAwakeOnMobile: true,
    prevSummaryCount: 3,
    prevTailChars: 500,
    autoInjectEntities: true,
    activeBookId: '',
    activeRewritePresetId: 'rewrite_plot',
    rewritePresets: DEFAULT_REWRITE_PRESETS,
    secondaryApi: {
        url: 'https://api.deepseek.com/v1',
        key: '',
        model: 'deepseek-chat',
        maxTokens: 2048,
        temperature: 0.25,
    },
    mainCustomApi: {
        url: '',
        key: '',
        model: '',
        maxTokens: 8000,
        temperature: 0.75,
    },
};

const state = {
    activeTab: 'director', // director | library | editor | bible | settings
    isTauriTavern: Boolean(window.__TAURITAVERN__),
    wakeLock: null,
    books: [],
    currentBook: null,
    currentBookStats: null,
    chapterPage: 1,
    chapterPageSize: 50,
    currentChapter: null,
    diffViewMode: 'diff',
    isGenerating: false,
    searchResults: [],
    searchAbort: null,
    entities: [],
    editingEntityId: null,
    // Persistent Auto-Director runtime state
    director: {
        running: false,
        paused: false,
        stopRequested: false,
        planning: false,
        job: null, // Loaded/saved in IndexedDB director_jobs
    },
    // Manual batch queue (Tab 4)
    batch: {
        running: false,
        paused: false,
        stopRequested: false,
        taskType: 'summary',
        indices: [],
        cursor: 0,
        doneCount: 0,
        failCount: 0,
        logs: [],
    },
};

// ==================== Settings & Utilities ====================

function getSettings() {
    const ctx = getSTContext();
    if (!ctx.extensionSettings) ctx.extensionSettings = {};
    if (!ctx.extensionSettings[MODULE_NAME]) {
        ctx.extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = ctx.extensionSettings[MODULE_NAME];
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

async function acquireWakeLock() {
    const s = getSettings();
    if (!s.keepAwakeOnMobile) return;
    try {
        if ('wakeLock' in navigator && !state.wakeLock) {
            state.wakeLock = await navigator.wakeLock.request('screen');
            state.wakeLock.addEventListener('release', () => {
                state.wakeLock = null;
            });
        }
    } catch { /* Android WebView may disallow silently; ignore */ }
}

async function releaseWakeLock() {
    try {
        if (state.wakeLock) {
            await state.wakeLock.release();
            state.wakeLock = null;
        }
    } catch { /* ignore */ }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (state.director.running || state.batch.running)) {
        acquireWakeLock();
    }
});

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

function getUtilityEngine() {
    const s = getSettings();
    if (s.secondaryApi?.url && s.secondaryApi?.model && s.secondaryApi?.key) {
        return 'secondary_api';
    }
    return s.mainEngine || 'st_quiet';
}

function hasSecondaryApiConfigured() {
    const s = getSettings();
    return Boolean(s.secondaryApi?.url && s.secondaryApi?.model && s.secondaryApi?.key);
}

// ==================== UI Construction ====================

function buildModalHtml() {
    const ttBadge = window.__TAURITAVERN__
        ? '<span class="nf-badge-tt">TauriTavern 已适配</span>'
        : '';

    return `
    <div id="nf-modal-overlay" class="nf-hidden">
        <div id="nf-dialog" class="nf-dialog">
            <div class="nf-header">
                <div class="nf-header-title">
                    <i class="fa-solid fa-book-open-reader" style="color:#818cf8;"></i>
                    <span>千万字小说AI改写工坊</span>
                    <span class="nf-badge-ver">v0.2</span>
                    ${ttBadge}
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
                <button class="nf-tab-btn active" data-tab="director"><i class="fa-solid fa-clapperboard"></i><span>导演</span></button>
                <button class="nf-tab-btn" data-tab="library"><i class="fa-solid fa-book"></i><span>书库</span></button>
                <button class="nf-tab-btn" data-tab="editor"><i class="fa-solid fa-pen-nib"></i><span>精修</span></button>
                <button class="nf-tab-btn" data-tab="bible"><i class="fa-solid fa-sitemap"></i><span>账本</span></button>
                <button class="nf-tab-btn" data-tab="settings"><i class="fa-solid fa-sliders"></i><span>引擎</span></button>
            </div>

            <div class="nf-body">
                <!-- ==================== TAB 1: ONE-SENTENCE AUTO-DIRECTOR ==================== -->
                <div id="nf-pane-director" class="nf-pane active">
                    <div id="nf-dir-no-book-box" class="nf-warn-box" style="display:none;">
                        📚 你还没有导入小说！请先点上方 <b>「书库」</b> 导入 TXT 小说，再回来下达一句话全自动改书指令。
                        <div style="margin-top:8px;">
                            <button type="button" id="nf-dir-goto-lib-btn" class="nf-btn nf-btn-sm nf-btn-primary">前往书库导入 TXT</button>
                        </div>
                    </div>

                    <div id="nf-dir-book-bar" class="nf-card" style="padding:10px 12px;">
                        <div class="nf-row" style="justify-content:space-between;">
                            <span id="nf-dir-book-label" style="font-size:13px; font-weight:700; color:#e0e7ff;">📖 当前小说：未选择</span>
                            <div class="nf-row-nowrap">
                                <span id="nf-dir-api-pill" class="nf-status-tag nf-tag-raw">未配副API</span>
                                <button type="button" id="nf-dir-export-quick" class="nf-btn nf-btn-sm nf-btn-success"><i class="fa-solid fa-download"></i> 导出TXT</button>
                            </div>
                        </div>
                    </div>

                    <!-- Resumable Checkpoint Banner -->
                    <div id="nf-dir-resume-banner" class="nf-resume-banner" style="display:none;">
                        <div style="font-size:13px; font-weight:700; color:#d1fae5;" id="nf-dir-resume-title">📌 检测到上次断点进度</div>
                        <div class="nf-hint" id="nf-dir-resume-desc" style="color:#ecfdf5;"></div>
                        <div class="nf-row">
                            <button type="button" id="nf-dir-resume-btn" class="nf-btn nf-btn-success" style="flex:1;">
                                <i class="fa-solid fa-play"></i> 从断点继续全自动改写
                            </button>
                            <button type="button" id="nf-dir-clear-job-btn" class="nf-btn nf-btn-sm nf-btn-danger">重置任务</button>
                        </div>
                    </div>

                    <!-- Step 1: One-Sentence Wish -->
                    <div class="nf-card nf-card-director">
                        <div class="nf-card-title">
                            <span>🎬 一句话全自动导演（自动找章 + 串行改写 + 滚动记账防吃设定）</span>
                        </div>

                        <div class="nf-field">
                            <label style="color:#fcd34d; font-weight:700;">用一句话说出你想怎么魔改整本书：</label>
                            <textarea id="nf-dir-wish-input" class="nf-textarea nf-priority-box" style="min-height:82px;" placeholder="例如：把书里所有男性角色全部性转成女性，世界观自动圆合理，并把整本小说改写成细腻拉扯的官能小说..."></textarea>
                        </div>

                        <div class="nf-chips">
                            <span class="nf-chip" data-wish="把书里所有男性角色全部性转成女性，保留核心性格并合理重塑女性化名字与称谓，把全书世界观圆合理。">✨ 全员男变女</span>
                            <span class="nf-chip" data-wish="把整本小说改写成细腻、张力拉满的成人向官能小说，保留主线骨架但在关键互动处自然展开感官与情感描写。">🔥 改为官能小说</span>
                            <span class="nf-chip" data-wish="把书里所有男性全部性转成女性，同时把整本小说改写成高张力的百合向官能小说，全书逻辑自圆其说。">💫 全员性转+官能</span>
                            <span class="nf-chip" data-wish="把主角改成冷酷果断的幕后黑手性格，删掉原著所有圣母犹豫桥段，全书改为暗黑权谋写实文风。">🗡️ 暗黑腹黑重构</span>
                        </div>

                        <div class="nf-row nf-row-2col">
                            <div class="nf-field">
                                <label>范围起始章</label>
                                <input type="number" id="nf-dir-start" class="nf-input" value="1" min="1" />
                            </div>
                            <div class="nf-field">
                                <label>范围结束章（默认全书）</label>
                                <input type="number" id="nf-dir-end" class="nf-input" value="1" min="1" />
                            </div>
                        </div>

                        <div class="nf-row nf-row-2col">
                            <div class="nf-field">
                                <label>试跑检查点（每 N 章暂停验收，0=不暂停）</label>
                                <input type="number" id="nf-dir-pause-every" class="nf-input" value="10" min="0" max="5000" />
                            </div>
                            <div class="nf-field">
                                <label>范围判定策略</label>
                                <select id="nf-dir-mode-override" class="nf-select">
                                    <option value="auto">AI 自动判断（全书洗稿 / 仅改关联章）</option>
                                    <option value="full">强制全书逐章改写</option>
                                    <option value="targeted">强制仅搜关联章节改写</option>
                                </select>
                            </div>
                        </div>

                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-dir-auto-accept" checked /> 自动写入正文（每章自动存原稿回滚快照，强烈推荐勾选以保证前后连贯）</label>
                            <label class="nf-check"><input type="checkbox" id="nf-dir-auto-bookkeep" checked /> 每章改完自动用便宜副API记账（更新改后摘要 + 原名→新名对照账本）</label>
                        </div>

                        <div class="nf-row">
                            <button type="button" id="nf-dir-plan-btn" class="nf-btn nf-btn-warn" style="flex:1;">
                                <i class="fa-solid fa-scroll"></i> 1. 生成魔改方案预览
                            </button>
                            <button type="button" id="nf-dir-oneclick-btn" class="nf-btn nf-btn-primary" style="flex:1;">
                                <i class="fa-solid fa-rocket"></i> 一键规划并直接开跑
                            </button>
                        </div>
                    </div>

                    <!-- Step 2: Generated Charter & Target Preview -->
                    <div id="nf-dir-plan-card" class="nf-card" style="display:none;">
                        <div class="nf-card-title">
                            <span>📜 AI 生成的《全书魔改宪章》与执行计划</span>
                            <span id="nf-dir-plan-mode-tag" class="nf-status-tag nf-tag-summary">全书逐章</span>
                        </div>
                        <div id="nf-dir-plan-reason" class="nf-hint"></div>
                        <div class="nf-field">
                            <label>《全书魔改宪章》（可手动微调后再开跑，会自动同步到全书铁律）</label>
                            <textarea id="nf-dir-charter-text" class="nf-textarea" style="min-height:110px;"></textarea>
                        </div>
                        <div id="nf-dir-keywords-wrap" class="nf-field" style="display:none;">
                            <label>AI 自动提取的全书关联扫描关键词（逗号分隔）</label>
                            <input type="text" id="nf-dir-keywords-input" class="nf-input" />
                        </div>
                        <div id="nf-dir-targets-info" class="nf-hint" style="color:#a5b4fc; font-weight:600;"></div>
                        <div class="nf-row">
                            <button type="button" id="nf-dir-start-btn" class="nf-btn nf-btn-success" style="flex:1;">
                                <i class="fa-solid fa-play"></i> 启动全自动串行改写
                            </button>
                            <button type="button" id="nf-dir-pause-btn" class="nf-btn nf-btn-warn" disabled>
                                <i class="fa-solid fa-pause"></i> 暂停
                            </button>
                            <button type="button" id="nf-dir-stop-btn" class="nf-btn nf-btn-danger" disabled>
                                <i class="fa-solid fa-stop"></i> 停止
                            </button>
                        </div>
                    </div>

                    <!-- Step 3: Live Progress & Logs -->
                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📡 全自动执行状态（每章落盘，杀后台不断链）</span>
                            <span id="nf-dir-eta-text" class="nf-hint"></span>
                        </div>
                        <div class="nf-progress-wrap"><div id="nf-dir-progress-bar" class="nf-progress-bar"></div></div>
                        <div id="nf-dir-status-text" class="nf-hint">等待下达一句话指令...</div>
                        <div id="nf-dir-log" class="nf-log-box">就绪：建议先在「引擎」页配置好便宜副 API（如 DeepSeek / Gemini Flash），先试跑前 10 章检查文风和账单，满意再放量挂机！</div>
                        <div class="nf-tip-box">
                            <b>📱 TauriTavern 手机挂机小贴士：</b><br>
                            1. 建议在手机系统设置里将 TauriTavern 的电池策略设为<b>「无限制 / 允许后台高耗电」</b>，并在多任务界面锁定卡片。<br>
                            2. 跑几十章时保持亮屏最稳（插件已自动请求防熄屏 Wake Lock）；如果中途手机锁屏中断，重新打开后点上方绿色<b>「从断点继续」</b>即可无缝续跑。<br>
                            3. 如需连续通宵跑完 3000+ 章，可直接在电脑/掌机上用 TauriTavern 挂机跑完后导出 TXT。
                        </div>
                    </div>
                </div>

                <!-- ==================== TAB 2: LIBRARY & FULL-TEXT SEARCH ==================== -->
                <div id="nf-pane-library" class="nf-pane">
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
                        <div class="nf-row">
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
                                <button type="button" id="nf-export-book-btn" class="nf-btn nf-btn-sm nf-btn-success"><i class="fa-solid fa-download"></i> 导出改后TXT</button>
                                <button type="button" id="nf-delete-book-btn" class="nf-btn nf-btn-sm nf-btn-danger"><i class="fa-solid fa-trash"></i> 删书</button>
                            </div>
                        </div>
                        <div class="nf-row">
                            <select id="nf-book-select" class="nf-select" style="flex:1;"></select>
                        </div>
                        <div id="nf-book-stats" class="nf-stats-bar">尚未导入小说</div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>🔍 全书千万字手动检索</span>
                        </div>
                        <div class="nf-row">
                            <input type="text" id="nf-search-input" class="nf-input" style="flex:1;" placeholder="输入人物名、道具、地名或台词，秒搜全书命中章节..." />
                            <button type="button" id="nf-search-btn" class="nf-btn nf-btn-primary"><i class="fa-solid fa-magnifying-glass"></i> 检索</button>
                        </div>
                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-search-regex" /> 正则搜索</label>
                            <label class="nf-check"><input type="checkbox" id="nf-search-title-only" /> 仅搜标题</label>
                            <button type="button" id="nf-search-to-batch-btn" class="nf-btn nf-btn-sm nf-btn-warn" style="display:none; margin-left:auto;">
                                <i class="fa-solid fa-bolt"></i> 送入手动批量队列
                            </button>
                        </div>
                        <div id="nf-search-status" class="nf-hint"></div>
                        <div id="nf-search-results" class="nf-chapter-list" style="display:none;"></div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📑 章节目录</span>
                            <div class="nf-row-nowrap">
                                <input type="number" id="nf-jump-ch-input" class="nf-input" style="width:82px; padding:4px 8px; min-height:32px;" placeholder="章号" min="1" />
                                <button type="button" id="nf-jump-ch-btn" class="nf-btn nf-btn-sm">直达</button>
                            </div>
                        </div>
                        <div id="nf-chapter-list" class="nf-chapter-list"></div>
                        <div class="nf-row" style="justify-content:space-between;">
                            <button type="button" id="nf-page-prev" class="nf-btn nf-btn-sm">上一页</button>
                            <span id="nf-page-info" class="nf-hint">第 1 页</span>
                            <button type="button" id="nf-page-next" class="nf-btn nf-btn-sm">下一页</button>
                        </div>
                    </div>
                </div>

                <!-- ==================== TAB 3: SINGLE CHAPTER EDITOR & DIFF ==================== -->
                <div id="nf-pane-editor" class="nf-pane">
                    <div class="nf-card">
                        <div class="nf-row" style="justify-content:space-between;">
                            <div class="nf-row-nowrap">
                                <button type="button" id="nf-ed-prev" class="nf-btn nf-btn-sm"><i class="fa-solid fa-chevron-left"></i> 上一章</button>
                                <button type="button" id="nf-ed-next" class="nf-btn nf-btn-sm">下一章 <i class="fa-solid fa-chevron-right"></i></button>
                            </div>
                            <div class="nf-row-nowrap">
                                <button type="button" id="nf-ed-save-manual" class="nf-btn nf-btn-sm"><i class="fa-solid fa-floppy-disk"></i> 保存</button>
                                <button type="button" id="nf-ed-history-btn" class="nf-btn nf-btn-sm"><i class="fa-solid fa-clock-rotate-left"></i> 回滚</button>
                            </div>
                        </div>
                        <div class="nf-row">
                            <input type="text" id="nf-ed-title" class="nf-input" style="flex:1; font-weight:700;" placeholder="请先在书库中选择一章..." />
                            <span id="nf-ed-meta" class="nf-hint"></span>
                        </div>
                        <textarea id="nf-ed-content" class="nf-textarea nf-editor-textarea" placeholder="此处显示当前章节正文。可手动微调，也可划选局部片段单独精修。"></textarea>

                        <details>
                            <summary class="nf-hint" style="cursor:pointer; font-weight:600; color:#a5b4fc;">📌 本章新版摘要（供后续章节自动注入上下文，点击展开）</summary>
                            <div style="margin-top:8px; display:flex; flex-direction:column; gap:6px;">
                                <textarea id="nf-ed-summary" class="nf-textarea" style="min-height:66px;" placeholder="本章剧情摘要（全自动导演会自动更新此处，也可手动编辑）"></textarea>
                                <div class="nf-row">
                                    <button type="button" id="nf-ed-gen-summary" class="nf-btn nf-btn-sm"><i class="fa-solid fa-wand-magic-sparkles"></i> 生成本章摘要</button>
                                    <button type="button" id="nf-ed-extract-entities" class="nf-btn nf-btn-sm"><i class="fa-solid fa-user-plus"></i> 提取本章设定</button>
                                    <button type="button" id="nf-ed-save-summary" class="nf-btn nf-btn-sm nf-btn-success">保存摘要</button>
                                </div>
                            </div>
                        </details>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>⚡ 单章/划段精修（自动挂载酒馆破甲与文风预设）</span>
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
                                    <option value="selection">仅改写选中片段</option>
                                </select>
                            </div>
                        </div>

                        <div class="nf-field">
                            <label style="color:#fcd34d; font-weight:700;">🔥 本章高优先级具体修改要求</label>
                            <textarea id="nf-high-priority-req" class="nf-textarea nf-priority-box" placeholder="输入针对本章的临时精修要求..."></textarea>
                        </div>

                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-summary" checked /> 注入前文摘要</label>
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-tail" checked /> 注入上章末尾衔接</label>
                            <label class="nf-check"><input type="checkbox" id="nf-ctx-entities" checked /> 匹配原名→新名账本</label>
                        </div>

                        <div class="nf-row">
                            <button type="button" id="nf-run-rewrite-btn" class="nf-btn nf-btn-primary" style="flex:1;">
                                <i class="fa-solid fa-wand-sparkles"></i> 立即调用 AI 改写本章
                            </button>
                            <button type="button" id="nf-edit-preset-btn" class="nf-btn nf-btn-sm">模板管理</button>
                        </div>
                        <div id="nf-rewrite-status" class="nf-hint"></div>
                    </div>

                    <div id="nf-diff-card" class="nf-card" style="display:none;">
                        <div class="nf-card-title">
                            <span>🔍 AI 改写结果红绿对比审核</span>
                            <button type="button" id="nf-toggle-diff-view" class="nf-btn nf-btn-sm">切换手动微调</button>
                        </div>
                        <div id="nf-diff-container"></div>
                        <textarea id="nf-draft-textarea" class="nf-textarea nf-editor-textarea" style="display:none;"></textarea>
                        <div class="nf-row">
                            <button type="button" id="nf-accept-draft-btn" class="nf-btn nf-btn-success" style="flex:1;">
                                <i class="fa-solid fa-check"></i> 采纳覆盖原文（自动存快照）
                            </button>
                            <button type="button" id="nf-discard-draft-btn" class="nf-btn nf-btn-danger">
                                <i class="fa-solid fa-trash"></i> 丢弃
                            </button>
                        </div>
                    </div>

                    <div id="nf-history-card" class="nf-card" style="display:none;">
                        <div class="nf-card-title">
                            <span>🕒 本章历史快照（随时一键回滚初版原稿）</span>
                            <button type="button" id="nf-close-history-btn" class="nf-btn nf-btn-sm">关闭</button>
                        </div>
                        <div id="nf-history-list" class="nf-entity-list"></div>
                    </div>
                </div>

                <!-- ==================== TAB 4: CHARTER, MAPPING BIBLE & MANUAL BATCH ==================== -->
                <div id="nf-pane-bible" class="nf-pane">
                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>📜 全书魔改宪章 / 铁律（每章改写置顶注入）</span>
                            <button type="button" id="nf-save-global-bible-btn" class="nf-btn nf-btn-sm nf-btn-success">保存铁律</button>
                        </div>
                        <textarea id="nf-global-bible-input" class="nf-textarea" style="min-height:95px;" placeholder="由「导演」页自动生成，也可随时在这里手动补充或修改..."></textarea>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title">
                            <span>🗂️ 动态对照账本（原名 → 魔改新设定，自动滚动更新）</span>
                            <button type="button" id="nf-new-entity-btn" class="nf-btn nf-btn-sm nf-btn-primary"><i class="fa-solid fa-plus"></i> 新增</button>
                        </div>
                        <div class="nf-hint">当下一章原文出现「原名」「新名」或「别名」时，插件会自动把这条魔改映射塞进上下文，防止 AI 忘记性转或吃设定。</div>

                        <div id="nf-entity-form" style="display:none; flex-direction:column; gap:8px; padding:10px; background:rgba(0,0,0,0.3); border-radius:8px;">
                            <div class="nf-row nf-row-2col">
                                <div class="nf-field">
                                    <label>原书原名（触发用）</label>
                                    <input type="text" id="nf-ent-orig-name" class="nf-input" placeholder="如：张猛" />
                                </div>
                                <div class="nf-field">
                                    <label>魔改后新名</label>
                                    <input type="text" id="nf-ent-name" class="nf-input" placeholder="如：张孟瑶" />
                                </div>
                            </div>
                            <div class="nf-row">
                                <div class="nf-field" style="max-width:120px;">
                                    <label>分类</label>
                                    <select id="nf-ent-cat" class="nf-select">
                                        <option value="人物">人物</option>
                                        <option value="势力">势力</option>
                                        <option value="物品">物品</option>
                                        <option value="地点">地点</option>
                                        <option value="世界观">世界观</option>
                                        <option value="伏笔">伏笔</option>
                                    </select>
                                </div>
                                <div class="nf-field">
                                    <label>触发别名（逗号分隔）</label>
                                    <input type="text" id="nf-ent-aliases" class="nf-input" placeholder="如：大师兄,大师姐,孟瑶" />
                                </div>
                            </div>
                            <label class="nf-check"><input type="checkbox" id="nf-ent-always" /> 常驻蓝灯（全书每章必注入）</label>
                            <div class="nf-field">
                                <label>魔改后设定 / 当前最新状态</label>
                                <textarea id="nf-ent-desc" class="nf-textarea" placeholder="描述性转后的性别、性格、当前关系和剧情变动..."></textarea>
                            </div>
                            <div class="nf-row">
                                <button type="button" id="nf-save-entity-btn" class="nf-btn nf-btn-sm nf-btn-success">保存条目</button>
                                <button type="button" id="nf-cancel-entity-btn" class="nf-btn nf-btn-sm">取消</button>
                            </div>
                        </div>

                        <div id="nf-entity-list" class="nf-entity-list"></div>
                    </div>

                    <details class="nf-card">
                        <summary class="nf-card-title" style="cursor:pointer;">🛠️ 高级手动批量队列（单独跑摘要 / 单独提设定 / 手动指定章号改写）</summary>
                        <div style="display:flex; flex-direction:column; gap:10px; margin-top:8px;">
                            <div class="nf-row">
                                <div class="nf-field">
                                    <label>任务类型</label>
                                    <select id="nf-batch-type" class="nf-select">
                                        <option value="summary">批量生成章节摘要（走便宜副API）</option>
                                        <option value="entity">批量提取人物/设定台账（走便宜副API）</option>
                                        <option value="rewrite">手动指定章节批量改写</option>
                                    </select>
                                </div>
                                <div class="nf-field">
                                    <label>目标章节来源</label>
                                    <select id="nf-batch-source" class="nf-select">
                                        <option value="range">按章节范围</option>
                                        <option value="custom_list">指定章号列表</option>
                                    </select>
                                </div>
                            </div>
                            <div id="nf-batch-range-row" class="nf-row nf-row-2col">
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
                                <label>指定章节号（逗号分隔）</label>
                                <input type="text" id="nf-batch-indices-input" class="nf-input" placeholder="5,12,88,301" />
                            </div>
                            <div id="nf-batch-rewrite-opts" style="display:none; flex-direction:column; gap:8px;">
                                <div class="nf-field">
                                    <label>统一改写指令</label>
                                    <textarea id="nf-batch-req-input" class="nf-textarea nf-priority-box" placeholder="输入适用于这批章节的改写指令..."></textarea>
                                </div>
                                <label class="nf-check"><input type="checkbox" id="nf-batch-auto-accept" checked /> 自动采纳覆盖原文（自动存快照）</label>
                            </div>
                            <label class="nf-check"><input type="checkbox" id="nf-batch-skip-done" checked /> 摘要任务跳过已有摘要的章节</label>
                            <div class="nf-row">
                                <button type="button" id="nf-batch-start-btn" class="nf-btn nf-btn-primary"><i class="fa-solid fa-play"></i> 启动</button>
                                <button type="button" id="nf-batch-pause-btn" class="nf-btn nf-btn-warn" disabled><i class="fa-solid fa-pause"></i> 暂停</button>
                                <button type="button" id="nf-batch-stop-btn" class="nf-btn nf-btn-danger" disabled><i class="fa-solid fa-stop"></i> 终止</button>
                            </div>
                            <div class="nf-progress-wrap"><div id="nf-batch-progress-bar" class="nf-progress-bar"></div></div>
                            <div id="nf-batch-status-text" class="nf-hint">队列空闲</div>
                            <div id="nf-batch-log" class="nf-log-box">等待任务启动...</div>
                        </div>
                    </details>
                </div>

                <!-- ==================== TAB 5: DUAL-MODEL ENGINE & SETTINGS ==================== -->
                <div id="nf-pane-settings" class="nf-pane">
                    <div class="nf-tip-box">
                        <b>💡 双模型分流省钱架构（TauriTavern 最佳实践）：</b><br>
                        • <b>主力引擎（动笔改写正文）</b>：默认走酒馆当前<b>破甲/文风预设</b>，建议开一张空白角色卡（0 条聊天记录）防污染。<br>
                        • <b>便宜副 API（规划宪章 + 每章滚动记账）</b>：强烈建议配置 DeepSeek / Gemini Flash 等极低价模型，每章改完自动用几分钱算力更新新版摘要与「原名→新名对照账本」！
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>💸 便宜副 API（专跑导演规划 & 滚动记账，省钱核心）</span></div>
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
                            <button type="button" id="nf-sec-fetch-models" class="nf-btn nf-btn-sm">拉取模型</button>
                            <button type="button" id="nf-sec-test-btn" class="nf-btn nf-btn-sm nf-btn-primary">测试连通</button>
                        </div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>🧠 主力改写引擎（负责挂载破甲改写正文）</span></div>
                        <div class="nf-row">
                            <div class="nf-field">
                                <label>改写调用模式</label>
                                <select id="nf-set-main-engine" class="nf-select">
                                    <option value="st_quiet">模式1：酒馆完整破甲预设模式 (generateQuietPrompt - 推荐)</option>
                                    <option value="st_raw">模式2：酒馆纯净无聊天记录模式 (generateRaw + 提取预设破甲)</option>
                                    <option value="main_custom_api">模式3：独立自定义 OpenAI 兼容主力 API</option>
                                </select>
                            </div>
                            <div class="nf-field" style="max-width:150px;">
                                <label>最大输出 Token</label>
                                <input type="number" id="nf-set-max-tokens" class="nf-input" value="8000" min="500" max="32000" />
                            </div>
                        </div>

                        <label class="nf-check"><input type="checkbox" id="nf-set-inherit-preset" checked /> 模式2自动提取当前酒馆预设中的破甲/文风词与 Prefill</label>

                        <div class="nf-field">
                            <label>自定义 Prefill 预填充（模式2/模式3可用，留空则用预设自带）</label>
                            <input type="text" id="nf-set-custom-prefill" class="nf-input" placeholder="例如：好的，以下是改写后的小说正文：\n" />
                        </div>

                        <div id="nf-main-custom-api-box" style="display:none; flex-direction:column; gap:8px; padding:10px; background:rgba(0,0,0,0.28); border-radius:8px;">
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
                                <button type="button" id="nf-main-fetch-models" class="nf-btn nf-btn-sm">拉取模型</button>
                            </div>
                        </div>
                    </div>

                    <div class="nf-card">
                        <div class="nf-card-title"><span>🛡️ 防拒答、保活与清洗</span></div>
                        <div class="nf-row nf-row-2col">
                            <div class="nf-field">
                                <label>注入前文摘要章数</label>
                                <input type="number" id="nf-set-prev-sum" class="nf-input" value="3" min="0" max="20" />
                            </div>
                            <div class="nf-field">
                                <label>上章末尾衔接字数</label>
                                <input type="number" id="nf-set-prev-tail" class="nf-input" value="500" min="0" max="3000" />
                            </div>
                        </div>
                        <div class="nf-field" style="max-width:180px;">
                            <label>失败/拒答自动重试次数</label>
                            <input type="number" id="nf-set-retries" class="nf-input" value="2" min="0" max="5" />
                        </div>
                        <div class="nf-row">
                            <label class="nf-check"><input type="checkbox" id="nf-set-keep-awake" checked /> 挂机改写时启用防熄屏锁 (Screen Wake Lock)</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-refusal-guard" checked /> 拒答/截断检测（绝不把报错写进正文，自动暂停保护）</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-strip-think" checked /> 自动清洗 &lt;think&gt; 思维链</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-strip-fence" checked /> 自动清洗 Markdown 代码块外壳</label>
                            <label class="nf-check"><input type="checkbox" id="nf-set-alert" checked /> 到达检查点/暂停/完成时震动与提示音</label>
                        </div>
                        <div class="nf-field">
                            <label>额外自定义输出清洗正则（每行一条）</label>
                            <textarea id="nf-set-clean-regex" class="nf-textarea" style="min-height:52px;" placeholder="例如：^以下是修改后的正文[:：]?\\s*"></textarea>
                        </div>
                        <button type="button" id="nf-save-settings-btn" class="nf-btn nf-btn-success nf-btn-full-mobile">
                            <i class="fa-solid fa-check"></i> 保存全部配置
                        </button>
                    </div>
                </div>
            </div>
        </div>
    </div>

    <!-- Floating Mini Status Pill for Background Runs -->
    <div id="nf-floating-pill" class="nf-hidden">
        <span class="nf-pulse-dot"></span>
        <span id="nf-pill-text">小说全自动改写中...</span>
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

function refreshDirectorApiBadge() {
    const pill = document.getElementById('nf-dir-api-pill');
    if (!pill) return;
    if (hasSecondaryApiConfigured()) {
        pill.className = 'nf-status-tag nf-tag-edited';
        pill.textContent = `双模型分流就绪 (${getSettings().secondaryApi.model})`;
    } else {
        pill.className = 'nf-status-tag nf-tag-draft';
        pill.textContent = '未配副API（记账走主API）';
    }
}

async function refreshBooksList(selectBookId = null) {
    state.books = await listBooks();
    const sel = document.getElementById('nf-book-select');
    if (!sel) return;

    refreshDirectorApiBadge();

    if (state.books.length === 0) {
        sel.innerHTML = '<option value="">（尚未导入小说）</option>';
        state.currentBook = null;
        state.director.job = null;
        document.getElementById('nf-book-stats').innerHTML = '请先在上方导入 TXT 小说文件';
        document.getElementById('nf-chapter-list').innerHTML = '';
        document.getElementById('nf-dir-no-book-box').style.display = 'block';
        document.getElementById('nf-dir-book-label').textContent = '📖 当前小说：尚未导入';
        document.getElementById('nf-dir-resume-banner').style.display = 'none';
        document.getElementById('nf-dir-plan-card').style.display = 'none';
        return;
    }

    document.getElementById('nf-dir-no-book-box').style.display = 'none';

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
        <span class="nf-stat-pill">📝 草稿 <b>${stats.draftCount}</b></span>
        <span class="nf-stat-pill">🧠 已记账 <b>${stats.summarizedCount}</b> 章</span>
    `;

    document.getElementById('nf-dir-book-label').textContent =
        `📖 《${book.title}》（${stats.chapterCount} 章 · 已改 ${stats.editedCount} 章）`;
    document.getElementById('nf-dir-end').value = stats.chapterCount || 1;
    document.getElementById('nf-global-bible-input').value = book.globalBible || '';
    document.getElementById('nf-batch-end').value = Math.min(stats.chapterCount || 1, 10);

    state.chapterPage = 1;
    await renderChapterList();
    await refreshEntitiesList();
    await loadDirectorJobForBook(bookId);

    if (!state.currentChapter || state.currentChapter.bookId !== bookId) {
        if (stats.chapterCount > 0) {
            await loadChapterIntoEditor(1, false);
        }
    }
}

async function loadDirectorJobForBook(bookId) {
    const job = await getDirectorJob(bookId);
    if (!state.director.running) {
        state.director.job = job || null;
    }
    renderDirectorJobUI();
}

function renderDirectorJobUI() {
    const d = state.director;
    const job = d.job;
    const resumeBanner = document.getElementById('nf-dir-resume-banner');
    const planCard = document.getElementById('nf-dir-plan-card');
    const startBtn = document.getElementById('nf-dir-start-btn');
    const pauseBtn = document.getElementById('nf-dir-pause-btn');
    const stopBtn = document.getElementById('nf-dir-stop-btn');
    const bar = document.getElementById('nf-dir-progress-bar');
    const statusText = document.getElementById('nf-dir-status-text');
    const etaText = document.getElementById('nf-dir-eta-text');
    const logBox = document.getElementById('nf-dir-log');

    if (!job) {
        resumeBanner.style.display = 'none';
        planCard.style.display = 'none';
        if (bar) bar.style.width = '0%';
        if (statusText) statusText.textContent = '等待下达一句话指令...';
        if (etaText) etaText.textContent = '';
        updateFloatingPill();
        return;
    }

    // Restore wish & charter inputs if not actively editing
    const wishInput = document.getElementById('nf-dir-wish-input');
    if (wishInput && !wishInput.value.trim() && job.userWish) {
        wishInput.value = job.userWish;
    }

    planCard.style.display = 'flex';
    document.getElementById('nf-dir-charter-text').value = job.charter || '';
    document.getElementById('nf-dir-plan-mode-tag').textContent =
        job.mode === 'targeted' ? '局部关联精准改写' : '全书逐章连贯改写';
    document.getElementById('nf-dir-plan-reason').textContent = job.reason ? `规划依据：${job.reason}` : '';

    const kwWrap = document.getElementById('nf-dir-keywords-wrap');
    if (job.mode === 'targeted') {
        kwWrap.style.display = 'flex';
        document.getElementById('nf-dir-keywords-input').value = (job.keywords || []).join(', ');
    } else {
        kwWrap.style.display = 'none';
    }

    const total = (job.targetIndices || []).length;
    const cursor = job.cursor || 0;
    const pct = total > 0 ? Math.min(100, Math.round((cursor / total) * 100)) : 0;

    document.getElementById('nf-dir-targets-info').textContent =
        `🎯 目标共 ${total} 章 | 当前进度：${cursor} / ${total}（成功 ${job.doneCount || 0}，失败 ${job.failCount || 0}）`;

    if (bar) bar.style.width = `${pct}%`;

    const remaining = Math.max(0, total - cursor);
    if (etaText && remaining > 0) {
        const minEst = Math.round((remaining * 25) / 60);
        const maxEst = Math.round((remaining * 45) / 60);
        const fmtTime = (mins) => mins >= 60 ? `${(mins / 60).toFixed(1)}h` : `${mins}m`;
        etaText.textContent = `剩余约 ${fmtTime(minEst)}~${fmtTime(maxEst)}`;
    } else if (etaText) {
        etaText.textContent = total > 0 && remaining === 0 ? '已完成' : '';
    }

    const canResume = !d.running && cursor < total && total > 0;
    if (canResume && (cursor > 0 || job.status === 'paused')) {
        resumeBanner.style.display = 'flex';
        document.getElementById('nf-dir-resume-title').textContent =
            `📌 断点已保存：已跑完 ${cursor} / ${total} 章（下一章：第 ${job.targetIndices[cursor]} 章）`;
        document.getElementById('nf-dir-resume-desc').textContent =
            `指令：${(job.userWish || '').slice(0, 60)}${(job.userWish || '').length > 60 ? '...' : ''}`;
    } else {
        resumeBanner.style.display = 'none';
    }

    if (startBtn) {
        startBtn.disabled = d.running && !d.paused;
        startBtn.innerHTML = cursor > 0 && cursor < total
            ? `<i class="fa-solid fa-play"></i> 从第 ${job.targetIndices[cursor]} 章继续跑`
            : `<i class="fa-solid fa-play"></i> 启动全自动串行改写`;
    }
    if (pauseBtn) {
        pauseBtn.disabled = !d.running;
        pauseBtn.innerHTML = d.paused
            ? '<i class="fa-solid fa-play"></i> 恢复'
            : '<i class="fa-solid fa-pause"></i> 暂停';
    }
    if (stopBtn) stopBtn.disabled = !d.running;

    const stateLabel = d.planning
        ? '正在制定《全书魔改宪章》...'
        : d.running
            ? (d.paused ? '已暂停（断点已落盘）' : '全自动串行运行中')
            : (cursor >= total && total > 0 ? '🎉 全部目标章节已完成' : '就绪（断点已保存）');
    if (statusText) {
        statusText.textContent = `[${stateLabel}] 进度 ${cursor}/${total} (${pct}%) · 成功 ${job.doneCount || 0} · 失败 ${job.failCount || 0}`;
    }

    if (logBox && Array.isArray(job.logs) && job.logs.length > 0) {
        logBox.textContent = job.logs.join('\n');
    }

    updateFloatingPill();
}

function updateFloatingPill() {
    const pill = document.getElementById('nf-floating-pill');
    const pillText = document.getElementById('nf-pill-text');
    const modalHidden = document.getElementById('nf-modal-overlay')?.classList.contains('nf-hidden');
    if (!pill || !pillText) return;

    if (modalHidden && state.director.running && state.director.job) {
        const j = state.director.job;
        const total = j.targetIndices?.length || 0;
        pillText.textContent = `🎬 导演改书中 ${j.cursor || 0}/${total}${state.director.paused ? ' (暂停)' : ''}`;
        pill.classList.remove('nf-hidden');
    } else if (modalHidden && state.batch.running) {
        const b = state.batch;
        const label = b.taskType === 'summary' ? '摘要' : b.taskType === 'entity' ? '提取' : '批量改写';
        pillText.textContent = `${label} ${b.cursor}/${b.indices.length}${b.paused ? ' (暂停)' : ''}`;
        pill.classList.remove('nf-hidden');
    } else {
        pill.classList.add('nf-hidden');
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
        const sumBadge = ch.hasSummary ? '<span class="nf-status-tag nf-tag-summary">已记账</span>' : '';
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
            loadChapterIntoEditor(Number(el.dataset.chIndex), true);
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
    if (goToEditorTab) switchTab('editor');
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
        container.innerHTML = '<div class="nf-hint">暂无对照账本条目。启动「一句导演」后会自动创建并逐章滚动更新。</div>';
        return;
    }

    container.innerHTML = state.entities.map((e) => {
        const orig = (e.originalName || '').trim();
        const cur = (e.name || '').trim();
        const titleHtml = orig && cur && orig !== cur
            ? `<span class="nf-status-tag nf-tag-map">映射</span> <b>${escapeHtml(orig)} → ${escapeHtml(cur)}</b>`
            : `<b>${escapeHtml(cur || orig)}</b>`;
        return `
            <div class="nf-entity-item" data-ent-id="${e.id}">
                <div class="nf-row" style="justify-content:space-between;">
                    <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
                        <span class="nf-status-tag nf-tag-summary">${escapeHtml(e.category || '设定')}</span>
                        ${titleHtml}
                        ${e.alwaysInject ? '<span class="nf-status-tag nf-tag-edited">蓝灯常驻</span>' : ''}
                        ${e.updatedChapter ? `<span class="nf-hint">更新于第${e.updatedChapter}章</span>` : ''}
                    </div>
                    <div class="nf-row-nowrap">
                        <button type="button" class="nf-btn nf-btn-sm nf-ent-edit-btn" data-id="${e.id}">改</button>
                        <button type="button" class="nf-btn nf-btn-sm nf-btn-danger nf-ent-del-btn" data-id="${e.id}">删</button>
                    </div>
                </div>
                ${e.aliases ? `<div class="nf-hint">触发别名：${escapeHtml(e.aliases)}</div>` : ''}
                <div class="nf-hint" style="color:#e2e8f0;">${escapeHtml(e.description)}</div>
            </div>
        `;
    }).join('');

    container.querySelectorAll('.nf-ent-edit-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const ent = state.entities.find((x) => x.id === btn.dataset.id);
            if (!ent) return;
            state.editingEntityId = ent.id;
            document.getElementById('nf-ent-orig-name').value = ent.originalName || '';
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
            if (!confirm('确定删除这条对照账本吗？')) return;
            await deleteEntity(btn.dataset.id);
            await refreshEntitiesList();
        });
    });
}

function loadSettingsToUI() {
    const s = getSettings();
    document.getElementById('nf-set-main-engine').value = s.mainEngine || 'st_quiet';
    document.getElementById('nf-set-max-tokens').value = s.maxTokens || 8000;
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
    document.getElementById('nf-set-keep-awake').checked = s.keepAwakeOnMobile !== false;
    document.getElementById('nf-set-refusal-guard').checked = s.enableRefusalGuard !== false;
    document.getElementById('nf-set-strip-think').checked = s.stripThinkTags !== false;
    document.getElementById('nf-set-strip-fence').checked = s.stripCodeFences !== false;
    document.getElementById('nf-set-alert').checked = s.alertSoundVibrate !== false;
    document.getElementById('nf-set-clean-regex').value = s.customCleanRegex || '';

    document.getElementById('nf-main-custom-api-box').style.display =
        s.mainEngine === 'main_custom_api' ? 'flex' : 'none';
    refreshDirectorApiBadge();
}

function saveSettingsFromUI() {
    const s = getSettings();
    s.mainEngine = document.getElementById('nf-set-main-engine').value;
    s.maxTokens = Number(document.getElementById('nf-set-max-tokens').value) || 8000;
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
    s.keepAwakeOnMobile = document.getElementById('nf-set-keep-awake').checked;
    s.enableRefusalGuard = document.getElementById('nf-set-refusal-guard').checked;
    s.stripThinkTags = document.getElementById('nf-set-strip-think').checked;
    s.stripCodeFences = document.getElementById('nf-set-strip-fence').checked;
    s.alertSoundVibrate = document.getElementById('nf-set-alert').checked;
    s.customCleanRegex = document.getElementById('nf-set-clean-regex').value;

    saveSettings();
    refreshDirectorApiBadge();
    notify('配置已保存', 'success');
}

// ==================== Auto-Director Engine (One Sentence -> Whole Book) ====================

function appendDirectorLog(msg) {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${ts}] ${msg}`;
    if (state.director.job) {
        if (!Array.isArray(state.director.job.logs)) state.director.job.logs = [];
        state.director.job.logs.unshift(line);
        if (state.director.job.logs.length > 100) state.director.job.logs.pop();
    }
    const box = document.getElementById('nf-dir-log');
    if (box) {
        box.textContent = state.director.job?.logs?.length
            ? state.director.job.logs.join('\n')
            : line;
    }
}

async function mergeEntitiesIntoBook(bookId, newItems = [], chapterIndex = 0) {
    if (!Array.isArray(newItems) || newItems.length === 0) return 0;
    const existing = await listEntities(bookId);

    const byOrig = new Map();
    const byName = new Map();
    for (const e of existing) {
        if (e.originalName) byOrig.set(e.originalName.trim(), e);
        if (e.name) byName.set(e.name.trim(), e);
    }

    let count = 0;
    for (const item of newItems) {
        const name = String(item?.name || '').trim();
        const orig = String(item?.originalName || '').trim();
        const desc = String(item?.description || '').trim();
        if ((!name && !orig) || !desc) continue;

        const matched = (orig && byOrig.get(orig)) || (name && byName.get(name)) || (orig && byName.get(orig)) || null;

        // Merge aliases cleanly without duplicates
        const aliasSet = new Set(
            `${matched?.aliases || ''},${item.aliases || ''}`
                .split(/[,，、;；\s]+/)
                .map((x) => x.trim())
                .filter(Boolean)
        );

        const saved = await saveEntity({
            id: matched?.id || generateId('ent'),
            bookId,
            originalName: orig || matched?.originalName || name,
            name: name || matched?.name || orig,
            category: item.category || matched?.category || '人物',
            aliases: Array.from(aliasSet).join(','),
            description: desc,
            alwaysInject: Boolean(item.alwaysInject ?? matched?.alwaysInject ?? false),
            updatedChapter: chapterIndex || matched?.updatedChapter || 0,
        });

        if (saved.originalName) byOrig.set(saved.originalName, saved);
        if (saved.name) byName.set(saved.name, saved);
        count++;
    }
    return count;
}

async function planDirectorJob(autoStartAfterPlan = false) {
    if (!state.currentBook) {
        notify('请先到「书库」导入小说', 'warning');
        switchTab('library');
        return;
    }
    if (state.director.running || state.director.planning) {
        notify('导演任务正在运行或规划中，请稍候', 'warning');
        return;
    }

    const wish = document.getElementById('nf-dir-wish-input').value.trim();
    if (!wish) {
        notify('请先输入你的一句话魔改要求', 'warning');
        return;
    }

    const book = state.currentBook;
    const totalCh = state.currentBookStats?.chapterCount || book.chapterCount || 0;
    if (totalCh === 0) {
        notify('当前小说没有章节', 'warning');
        return;
    }

    const rangeStart = Math.max(1, Number(document.getElementById('nf-dir-start').value) || 1);
    const rangeEnd = Math.min(totalCh, Number(document.getElementById('nf-dir-end').value) || totalCh);
    const pauseEvery = Math.max(0, Number(document.getElementById('nf-dir-pause-every').value) || 0);
    const modeOverride = document.getElementById('nf-dir-mode-override').value;
    const autoAccept = document.getElementById('nf-dir-auto-accept').checked;
    const autoBookkeep = document.getElementById('nf-dir-auto-bookkeep').checked;

    state.director.planning = true;
    const planBtn = document.getElementById('nf-dir-plan-btn');
    const oneclickBtn = document.getElementById('nf-dir-oneclick-btn');
    planBtn.disabled = true;
    oneclickBtn.disabled = true;

    const tempJob = {
        bookId: book.id,
        userWish: wish,
        mode: 'full',
        reason: '',
        charter: '',
        keywords: [],
        targetIndices: [],
        cursor: 0,
        doneCount: 0,
        failCount: 0,
        autoAccept,
        autoBookkeep,
        pauseEvery,
        sinceLastPause: 0,
        status: 'planning',
        logs: [],
    };
    state.director.job = tempJob;
    appendDirectorLog(`🧠 正在阅读原书开篇并由 ${hasSecondaryApiConfigured() ? '副API' : '主API'} 起草《全书魔改宪章》...`);
    renderDirectorJobUI();

    try {
        const s = getSettings();
        const sampleText = await getBookSampleText(book.id, 2, 2200);
        const { systemPrompt, userPrompt } = buildDirectorPlanPrompt(book.title, totalCh, sampleText, wish);

        const raw = await runGeneration({
            engine: getUtilityEngine(),
            systemPrompt,
            userPrompt,
            settings: { ...s, enableRefusalGuard: false },
            minExpectedChars: 30,
            skipCleanCustomRegex: true,
        });

        const parsed = extractJsonFromText(raw, false);
        let finalMode = (parsed?.mode === 'targeted') ? 'targeted' : 'full';
        if (modeOverride === 'full') finalMode = 'full';
        if (modeOverride === 'targeted') finalMode = 'targeted';

        const charter = (parsed?.charter || `【用户核心魔改要求】\n${wish}`).trim();
        const reason = parsed?.reason || (finalMode === 'full' ? '全书范围逐章连贯改写' : '按关键词精准定位受影响章节');
        const keywords = Array.isArray(parsed?.keywords) ? parsed.keywords.filter(Boolean) : [];

        // Save charter into book.globalBible
        book.globalBible = charter;
        await saveBook(book);
        document.getElementById('nf-global-bible-input').value = charter;

        // Import initial entity mappings if generated
        if (Array.isArray(parsed?.initialEntities) && parsed.initialEntities.length > 0) {
            const added = await mergeEntitiesIntoBook(book.id, parsed.initialEntities, 0);
            appendDirectorLog(`🗂️ 已自动初始化 ${added} 条核心设定/对照映射写入账本。`);
            await refreshEntitiesList();
        }

        // Determine target chapter list automatically!
        let targetIndices = [];
        if (finalMode === 'targeted' && keywords.length > 0) {
            appendDirectorLog(`🔍 正在用关键词 [${keywords.join('、')}] 流式扫描第 ${rangeStart}~${rangeEnd} 章...`);
            targetIndices = await scanChaptersByKeywords(book.id, keywords, rangeStart, rangeEnd, (scanned, totalScan, hits) => {
                document.getElementById('nf-dir-status-text').textContent =
                    `正在自动扫描关联章节：${scanned}/${totalScan} · 已命中 ${hits} 章`;
            });
            appendDirectorLog(`✅ 全书自动定位完成：共命中 ${targetIndices.length} 个关联章节。`);
        }

        if (targetIndices.length === 0) {
            if (finalMode === 'targeted') {
                appendDirectorLog('⚠️ 关键词未命中章节，自动切换为范围逐章改写模式。');
                finalMode = 'full';
            }
            for (let i = rangeStart; i <= rangeEnd; i++) targetIndices.push(i);
        }

        tempJob.mode = finalMode;
        tempJob.reason = reason;
        tempJob.charter = charter;
        tempJob.keywords = keywords;
        tempJob.targetIndices = targetIndices;
        tempJob.status = 'planned';

        await saveDirectorJob(tempJob);
        appendDirectorLog(`📜 《全书魔改宪章》已就绪，锁定 ${targetIndices.length} 章待改写。`);
        notify('《全书魔改方案》已生成！', 'success');
    } catch (err) {
        console.error('[NovelForge] Director plan error:', err);
        appendDirectorLog(`❌ 规划失败：${err.message}`);
        notify(`规划失败：${err.message}`, 'error');
        state.director.job = null;
        return;
    } finally {
        state.director.planning = false;
        planBtn.disabled = false;
        oneclickBtn.disabled = false;
        renderDirectorJobUI();
    }

    if (autoStartAfterPlan && state.director.job) {
        await runDirectorLoop();
    }
}

async function runDirectorLoop() {
    if (!state.currentBook || !state.director.job) {
        notify('请先生成魔改方案', 'warning');
        return;
    }

    const d = state.director;
    const job = d.job;

    // If paused inside running loop, just resume
    if (d.running && d.paused) {
        d.paused = false;
        job.sinceLastPause = 0;
        job.status = 'running';
        await saveDirectorJob(job);
        appendDirectorLog('▶ 导演队列恢复继续执行...');
        renderDirectorJobUI();
        return;
    }

    if (d.running) return;

    // Sync any manual user edits to charter & checkboxes before starting
    const editedCharter = document.getElementById('nf-dir-charter-text').value.trim();
    if (editedCharter) {
        job.charter = editedCharter;
        state.currentBook.globalBible = editedCharter;
        await saveBook(state.currentBook);
        document.getElementById('nf-global-bible-input').value = editedCharter;
    }
    job.pauseEvery = Math.max(0, Number(document.getElementById('nf-dir-pause-every').value) || 0);
    job.autoAccept = document.getElementById('nf-dir-auto-accept').checked;
    job.autoBookkeep = document.getElementById('nf-dir-auto-bookkeep').checked;
    job.sinceLastPause = 0;
    job.status = 'running';

    d.running = true;
    d.paused = false;
    d.stopRequested = false;

    await acquireWakeLock();
    await saveDirectorJob(job);
    appendDirectorLog(`🚀 启动全自动串行改写（共 ${job.targetIndices.length} 章，从第 ${job.cursor + 1} 项开始）...`);
    renderDirectorJobUI();

    const s = getSettings();
    const book = state.currentBook;
    const preset = s.rewritePresets.find((p) => p.id === (s.activeRewritePresetId || 'rewrite_plot'));

    while (job.cursor < job.targetIndices.length) {
        if (d.stopRequested) {
            job.status = 'paused';
            await saveDirectorJob(job);
            appendDirectorLog('⏹ 已手动停止，当前断点已永久保存，随时可续跑。');
            break;
        }
        if (d.paused) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
        }

        // Check pilot-run / checkpoint pause interval
        if (job.pauseEvery > 0 && job.sinceLastPause >= job.pauseEvery) {
            d.paused = true;
            job.status = 'paused';
            await saveDirectorJob(job);
            appendDirectorLog(`🏁 已到达检查点（连续完成 ${job.sinceLastPause} 章），已自动暂停供你验收效果与 API 账单！满意后点「恢复」继续。`);
            notify(`已连续改写 ${job.sinceLastPause} 章，暂停供你验收！`, 'info');
            triggerAlertFeedback();
            renderDirectorJobUI();
            continue;
        }

        const chIdx = job.targetIndices[job.cursor];
        const ch = await getChapterByIndex(book.id, chIdx);
        if (!ch) {
            appendDirectorLog(`⚠️ 第 ${chIdx} 章不存在，跳过。`);
            job.cursor++;
            await saveDirectorJob(job);
            renderDirectorJobUI();
            continue;
        }

        const stepStart = Date.now();
        appendDirectorLog(`✍️ [1/2 改写] 第 ${chIdx} 章《${ch.title}》（原文 ${(ch.content || '').length} 字）...`);
        renderDirectorJobUI();

        try {
            // Pull continuity context: rewritten prev summaries + prev tail + matched Original->New mappings!
            const ctxData = await getChapterContext(
                book.id,
                ch.index,
                s.prevSummaryCount ?? 3,
                s.prevTailChars ?? 500,
                !job.autoAccept
            );
            const sourceTextForMatch = `${ch.title}\n${ch.originalContent || ch.content || ''}`;
            const matchedEnts = await matchEntitiesForText(book.id, sourceTextForMatch, 25);

            const { systemPrompt, userPrompt } = buildRewritePrompt({
                bookTitle: book.title,
                chapterIndex: ch.index,
                chapterTitle: ch.title,
                originalText: ch.content,
                isPartial: false,
                globalDirective: job.charter || book.globalBible || '',
                entities: matchedEnts,
                prevSummaries: ctxData.summaries,
                prevTail: ctxData.prevTail,
                presetPrompt: preset?.prompt || '',
                highPriorityRequirement: job.userWish,
            });

            const rewritten = await runGeneration({
                engine: s.mainEngine || 'st_quiet',
                systemPrompt,
                userPrompt,
                settings: s,
                minExpectedChars: Math.min(40, Math.floor((ch.content?.length || 120) * 0.2)),
                onRetry: (att, max, reason) => {
                    appendDirectorLog(`⚠️ 第 ${chIdx} 章改写重试 (${att}/${max})：${reason}`);
                    renderDirectorJobUI();
                },
            });

            // Save rewritten chapter immediately so progress is NEVER lost
            const rawBeforeEdit = ch.content;
            if (job.autoAccept) {
                await addChapterSnapshot(book.id, ch.id, rawBeforeEdit, `导演全自动改写前快照`);
                ch.content = rewritten;
                ch.draftContent = '';
                ch.status = 'edited';
            } else {
                ch.draftContent = rewritten;
            }
            await saveChapter(ch);

            // Step 2: Automatic Bookkeeping via Cheap Secondary API (New Summary + Original->New Mapping Table)
            if (job.autoBookkeep) {
                appendDirectorLog(`🧾 [2/2 记账] 第 ${chIdx} 章写入新版摘要与对照账本（挂载 ${matchedEnts.length} 条）...`);
                renderDirectorJobUI();
                try {
                    const allExisting = await listEntities(book.id);
                    const bkPrompt = buildBookkeepingPrompt(
                        book.title,
                        ch.index,
                        ch.title,
                        ch.originalContent || rawBeforeEdit,
                        rewritten,
                        allExisting
                    );
                    const bkRaw = await runGeneration({
                        engine: getUtilityEngine(),
                        systemPrompt: bkPrompt.systemPrompt,
                        userPrompt: bkPrompt.userPrompt,
                        settings: { ...s, enableRefusalGuard: false, maxRetries: 1 },
                        minExpectedChars: 10,
                        skipCleanCustomRegex: true,
                    });
                    const bkData = extractJsonFromText(bkRaw, false);
                    if (bkData) {
                        if (bkData.summary && typeof bkData.summary === 'string') {
                            ch.summary = bkData.summary.trim();
                            await saveChapter(ch);
                        }
                        let updatedEnts = 0;
                        if (Array.isArray(bkData.entities) && bkData.entities.length > 0) {
                            updatedEnts = await mergeEntitiesIntoBook(book.id, bkData.entities, ch.index);
                        }
                        const secCost = ((Date.now() - stepStart) / 1000).toFixed(1);
                        appendDirectorLog(`✅ 第 ${chIdx} 章完成（${rewritten.length}字，更新 ${updatedEnts} 条映射，耗时 ${secCost}s）。`);
                    } else {
                        appendDirectorLog(`⚠️ 第 ${chIdx} 章正文已保存，但副API记账JSON解析异常（已自动跳过，不影响继续）。`);
                    }
                } catch (bkErr) {
                    appendDirectorLog(`⚠️ 第 ${chIdx} 章正文已保存，副API记账失败：${bkErr.message}`);
                }
            } else {
                const secCost = ((Date.now() - stepStart) / 1000).toFixed(1);
                appendDirectorLog(`✅ 第 ${chIdx} 章改写完成（${rewritten.length}字，耗时 ${secCost}s）。`);
            }

            job.doneCount = (job.doneCount || 0) + 1;
            job.cursor = (job.cursor || 0) + 1;
            job.sinceLastPause = (job.sinceLastPause || 0) + 1;
            await saveDirectorJob(job);
            renderDirectorJobUI();
        } catch (err) {
            job.failCount = (job.failCount || 0) + 1;
            d.paused = true;
            job.status = 'paused';
            await saveDirectorJob(job);

            if (err instanceof RefusalOrError && err.isRefusal) {
                appendDirectorLog(`🛑 第 ${chIdx} 章触发防拒答保护：${err.message}。已自动暂停且未污染原文，请调整破甲预设后点「恢复」。`);
                notify(`第 ${chIdx} 章触发防拒答拦截，已安全暂停`, 'warning');
            } else {
                appendDirectorLog(`❌ 第 ${chIdx} 章出错已暂停：${err.message}（修复后点「恢复」将从本章续跑）。`);
                notify(`第 ${chIdx} 章出错，已保存断点并暂停`, 'error');
            }
            triggerAlertFeedback();
            renderDirectorJobUI();
        }

        // Gentle pacing delay to respect API rate limits
        await new Promise((r) => setTimeout(r, 700));
    }

    d.running = false;
    d.paused = false;
    await releaseWakeLock();

    if (job.cursor >= job.targetIndices.length) {
        job.status = 'completed';
        await saveDirectorJob(job);
        appendDirectorLog(`🎉 全书全自动改写任务全部完成！共成功 ${job.doneCount} 章，可点击「导出TXT」下载完整成书。`);
        notify(`全自动导演任务完成！共成功 ${job.doneCount} 章`, 'success');
        triggerAlertFeedback();
    }

    renderDirectorJobUI();
    await selectBook(book.id);
}

// ==================== Standard Library / Single Editor / Manual Batch Actions ====================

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

        statusEl.textContent = `共切分出 ${chapters.length} 章${fallbackUsed ? '（未匹配到标准章名，已按固定字数切分）' : ''}，正在分批入库...`;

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
        notify(`成功导入《${bookTitle}》（${chapters.length} 章），可直接去「导演」页一句话改全书！`, 'success');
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

        statusEl.textContent = `✅ 共命中 ${matches.length} 章${matches.length >= 500 ? '（上限 500 章）' : ''}：`;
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
            notify('请先在正文框里划选一段文字，或切换为“整章改写”。', 'warning');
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
    statusEl.textContent = '⏳ 正在拼装对照账本与酒馆破甲预设，请求 AI 改写中...';

    try {
        const ctxData = await getChapterContext(
            state.currentBook.id,
            ch.index,
            useSummary ? (s.prevSummaryCount ?? 3) : 0,
            useTail ? (s.prevTailChars ?? 500) : 0
        );

        const matchedEntities = useEntities
            ? await matchEntitiesForText(state.currentBook.id, `${ch.originalContent || ''}\n${targetText}`, 25)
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

        statusEl.textContent = `⏳ 等待模型回复（已挂载 ${matchedEntities.length} 条对照账本、${ctxData.summaries.length} 章摘要）...`;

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

        const fullDraft = isPartial
            ? currentText.slice(0, selStart) + rewritten + currentText.slice(selEnd)
            : rewritten;

        ch.content = currentText;
        ch.draftContent = fullDraft;
        await saveChapter(ch);

        state.diffViewMode = 'diff';
        renderDraftReviewArea();
        statusEl.textContent = `✅ 改写完成！请在下方红绿对比区审核后采纳。`;
        notify('AI 改写完成，请审核对比结果', 'success');
    } catch (err) {
        console.error('[NovelForge] Rewrite error:', err);
        statusEl.textContent = `❌ 改写失败（原文未改动）：${err.message}`;
        notify(`改写失败：${err.message}`, 'error');
    } finally {
        state.isGenerating = false;
        btn.disabled = false;
    }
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
    const { systemPrompt, userPrompt } = buildEntityExtractPrompt(
        book.title,
        ch.index,
        ch.title,
        ch.content,
        existing.map((e) => e.name)
    );

    const raw = await runGeneration({
        engine: getUtilityEngine(),
        systemPrompt,
        userPrompt,
        settings: { ...s, enableRefusalGuard: false },
        minExpectedChars: 2,
        skipCleanCustomRegex: true,
    });

    const arr = extractJsonFromText(raw, true);
    if (!Array.isArray(arr)) return 0;
    return await mergeEntitiesIntoBook(book.id, arr, ch.index);
}

// ==================== Manual Batch Queue Runner ====================

function appendBatchLog(msg) {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    state.batch.logs.unshift(`[${ts}] ${msg}`);
    if (state.batch.logs.length > 120) state.batch.logs.pop();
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

    if (bar) bar.style.width = `${pct}%`;
    const typeLabel = b.taskType === 'summary' ? '批量摘要' : b.taskType === 'entity' ? '批量提取设定' : '批量改写';
    const stateLabel = !b.running ? '空闲' : b.paused ? '已暂停' : '运行中';
    if (txt) txt.textContent = b.indices.length ? `${typeLabel} [${stateLabel}]：${b.cursor}/${b.indices.length}（成功 ${b.doneCount}）` : '队列空闲';
    if (startBtn) startBtn.disabled = b.running && !b.paused;
    if (pauseBtn) {
        pauseBtn.disabled = !b.running;
        pauseBtn.innerHTML = b.paused
            ? '<i class="fa-solid fa-play"></i> 继续'
            : '<i class="fa-solid fa-pause"></i> 暂停';
    }
    if (stopBtn) stopBtn.disabled = !b.running;
    updateFloatingPill();
}

async function startBatchQueue() {
    if (!state.currentBook) {
        notify('请先导入并选择小说', 'warning');
        return;
    }

    const b = state.batch;
    if (b.running && b.paused) {
        b.paused = false;
        appendBatchLog('▶ 手动批量队列恢复...');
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

    await acquireWakeLock();
    appendBatchLog(`🚀 启动手动队列：共 ${indices.length} 章（${taskType}）`);
    updateBatchUI();

    const s = getSettings();
    const book = state.currentBook;
    const preset = s.rewritePresets.find((p) => p.id === (s.activeRewritePresetId || 'rewrite_plot'));

    while (b.cursor < b.indices.length) {
        if (b.stopRequested) {
            appendBatchLog('⏹ 用户终止队列。');
            break;
        }
        if (b.paused) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
        }

        const chIdx = b.indices[b.cursor];
        const ch = await getChapterByIndex(book.id, chIdx);
        if (!ch) {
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

        appendBatchLog(`⏳ 处理第 ${chIdx} 章《${ch.title}》...`);
        try {
            if (taskType === 'summary') {
                await generateSummaryForChapter(book, ch);
                appendBatchLog(`✅ 第 ${chIdx} 章摘要完成。`);
            } else if (taskType === 'entity') {
                const count = await extractEntitiesForChapter(book, ch);
                appendBatchLog(`✅ 第 ${chIdx} 章更新 ${count} 条设定。`);
            } else if (taskType === 'rewrite') {
                const ctxData = await getChapterContext(book.id, ch.index, s.prevSummaryCount ?? 3, s.prevTailChars ?? 500);
                const matchedEnts = await matchEntitiesForText(book.id, ch.originalContent || ch.content, 25);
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
                    await addChapterSnapshot(book.id, ch.id, ch.content, `手动批量改写前快照`);
                    ch.content = rewritten;
                    ch.draftContent = '';
                    ch.status = 'edited';
                } else {
                    ch.draftContent = rewritten;
                }
                await saveChapter(ch);
                appendBatchLog(`✅ 第 ${chIdx} 章改写完成。`);
            }

            b.doneCount++;
            b.cursor++;
            updateBatchUI();
        } catch (err) {
            b.failCount++;
            b.paused = true;
            appendBatchLog(`❌ 第 ${chIdx} 章失败已暂停：${err.message}`);
            notify(`第 ${chIdx} 章执行失败，队列已暂停`, 'error');
            triggerAlertFeedback();
            updateBatchUI();
        }

        await new Promise((r) => setTimeout(r, 600));
    }

    b.running = false;
    b.paused = false;
    await releaseWakeLock();
    updateBatchUI();
    await selectBook(book.id);
    if (!b.stopRequested) {
        notify(`手动批量队列完成！成功 ${b.doneCount} 章`, 'success');
        triggerAlertFeedback();
    }
}

// ==================== Event Wiring ====================

function bindEvents() {
    const overlay = document.getElementById('nf-modal-overlay');
    const closeModal = () => {
        overlay.classList.add('nf-hidden');
        updateFloatingPill();
    };
    document.getElementById('nf-close-btn').addEventListener('click', closeModal);
    document.getElementById('nf-minimize-btn').addEventListener('click', closeModal);
    document.getElementById('nf-floating-pill').addEventListener('click', openModal);

    document.querySelectorAll('.nf-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // ---- Tab 1: Auto-Director events ----
    document.getElementById('nf-dir-goto-lib-btn').addEventListener('click', () => switchTab('library'));
    document.getElementById('nf-dir-export-quick').addEventListener('click', handleExportBook);

    document.querySelectorAll('.nf-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
            document.getElementById('nf-dir-wish-input').value = chip.dataset.wish || '';
        });
    });

    document.getElementById('nf-dir-plan-btn').addEventListener('click', () => planDirectorJob(false));
    document.getElementById('nf-dir-oneclick-btn').addEventListener('click', () => planDirectorJob(true));
    document.getElementById('nf-dir-start-btn').addEventListener('click', runDirectorLoop);
    document.getElementById('nf-dir-resume-btn').addEventListener('click', runDirectorLoop);

    document.getElementById('nf-dir-pause-btn').addEventListener('click', async () => {
        if (!state.director.running) return;
        state.director.paused = !state.director.paused;
        if (state.director.job) {
            state.director.job.status = state.director.paused ? 'paused' : 'running';
            if (!state.director.paused) state.director.job.sinceLastPause = 0;
            await saveDirectorJob(state.director.job);
        }
        appendDirectorLog(state.director.paused ? '⏸ 已暂停（断点已落盘）' : '▶ 恢复执行...');
        renderDirectorJobUI();
    });

    document.getElementById('nf-dir-stop-btn').addEventListener('click', () => {
        if (!state.director.running) return;
        state.director.stopRequested = true;
        state.director.paused = false;
        renderDirectorJobUI();
    });

    document.getElementById('nf-dir-clear-job-btn').addEventListener('click', async () => {
        if (!state.currentBook) return;
        if (!confirm('确定清除当前断点任务记录？（不会删除已改写好的章节和账本）')) return;
        await deleteDirectorJob(state.currentBook.id);
        state.director.job = null;
        renderDirectorJobUI();
        notify('已重置导演任务断点', 'info');
    });

    // ---- Tab 2: Library events ----
    document.getElementById('nf-split-mode').addEventListener('change', (e) => {
        const val = e.target.value;
        const extraRow = document.getElementById('nf-split-extra-row');
        document.getElementById('nf-fixed-len-wrap').style.display = val === 'fixed_length' ? 'flex' : 'none';
        document.getElementById('nf-custom-regex-wrap').style.display = val === 'custom' ? 'flex' : 'none';
        extraRow.style.display = (val === 'fixed_length' || val === 'custom') ? 'flex' : 'none';
    });

    document.getElementById('nf-file-input').addEventListener('change', (e) => {
        updateSelectedFileUI(e.target.files?.[0] || null);
    });
    document.getElementById('nf-import-btn').addEventListener('click', handleImportTxt);
    document.getElementById('nf-book-select').addEventListener('change', (e) => selectBook(e.target.value));
    document.getElementById('nf-export-book-btn').addEventListener('click', handleExportBook);
    document.getElementById('nf-delete-book-btn').addEventListener('click', async () => {
        if (!state.currentBook) return;
        if (!confirm(`确定彻底删除《${state.currentBook.title}》及其全部章节、账本与历史版本？`)) return;
        await deleteBook(state.currentBook.id);
        state.currentChapter = null;
        state.director.job = null;
        notify('已删除小说', 'info');
        await refreshBooksList();
    });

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
        notify(`已将 ${state.searchResults.length} 个命中章节填入手动批量队列`, 'success');
    });

    // ---- Tab 3: Editor events ----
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
        notify('已保存并备份快照', 'success');
    });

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
            notify('摘要已生成', 'success');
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
            notify(`已更新 ${count} 条对照账本`, 'success');
        } catch (err) {
            notify(`提取失败：${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-user-plus"></i> 提取本章设定';
        }
    });

    document.getElementById('nf-run-rewrite-btn').addEventListener('click', handleRewriteCurrentChapter);
    document.getElementById('nf-edit-preset-btn').addEventListener('click', () => {
        const s = getSettings();
        const selId = document.getElementById('nf-rewrite-preset-select').value;
        const cur = s.rewritePresets.find((p) => p.id === selId);
        const action = prompt(
            `当前模板：【${cur?.name || ''}】\n提示词：${cur?.prompt || '（空）'}\n\n输入 1 = 修改当前模板\n输入 2 = 新增模板槽位\n输入 3 = 删除当前模板`,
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
        notify('已采纳覆盖正文，旧版已存快照！', 'success');
        await selectBook(state.currentBook.id);
    });
    document.getElementById('nf-discard-draft-btn').addEventListener('click', async () => {
        if (!state.currentChapter) return;
        state.currentChapter.draftContent = '';
        await saveChapter(state.currentChapter);
        renderDraftReviewArea();
        notify('草稿已丢弃', 'info');
    });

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
                        <button type="button" class="nf-btn nf-btn-sm nf-btn-warn" id="nf-restore-origin-btn">恢复初版</button>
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
                        <button type="button" class="nf-btn nf-btn-sm nf-restore-snap-btn" data-snap-id="${sn.id}">回滚</button>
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
                notify('已回滚至所选版本', 'success');
                card.style.display = 'none';
            });
        });
    });
    document.getElementById('nf-close-history-btn').addEventListener('click', () => {
        document.getElementById('nf-history-card').style.display = 'none';
    });

    // ---- Tab 4: Bible & Manual Batch ----
    document.getElementById('nf-save-global-bible-btn').addEventListener('click', async () => {
        if (!state.currentBook) return;
        state.currentBook.globalBible = document.getElementById('nf-global-bible-input').value;
        await saveBook(state.currentBook);
        if (state.director.job) {
            state.director.job.charter = state.currentBook.globalBible;
            await saveDirectorJob(state.director.job);
            document.getElementById('nf-dir-charter-text').value = state.currentBook.globalBible;
        }
        notify('全书魔改铁律已保存', 'success');
    });

    document.getElementById('nf-new-entity-btn').addEventListener('click', () => {
        state.editingEntityId = null;
        document.getElementById('nf-ent-orig-name').value = '';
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
        const origName = document.getElementById('nf-ent-orig-name').value.trim();
        const name = document.getElementById('nf-ent-name').value.trim();
        const desc = document.getElementById('nf-ent-desc').value.trim();
        if ((!name && !origName) || !desc) {
            notify('名称和设定描述不能为空', 'warning');
            return;
        }
        await saveEntity({
            id: state.editingEntityId || generateId('ent'),
            bookId: state.currentBook.id,
            originalName: origName || name,
            name: name || origName,
            category: document.getElementById('nf-ent-cat').value,
            aliases: document.getElementById('nf-ent-aliases').value.trim(),
            alwaysInject: document.getElementById('nf-ent-always').checked,
            description: desc,
        });
        document.getElementById('nf-entity-form').style.display = 'none';
        await refreshEntitiesList();
        notify('对照账本已保存', 'success');
    });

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
        appendBatchLog(state.batch.paused ? '⏸ 已暂停' : '▶ 继续执行');
        updateBatchUI();
    });
    document.getElementById('nf-batch-stop-btn').addEventListener('click', () => {
        if (!state.batch.running) return;
        state.batch.stopRequested = true;
        state.batch.paused = false;
        updateBatchUI();
    });

    // ---- Tab 5: Settings ----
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
            notify(`成功拉取 ${models.length} 个模型`, 'success');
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

// ==================== TauriTavern Layout ABI & Mount ====================

let modalMounted = false;

async function applyTauriTavernLayoutABI() {
    if (!window.__TAURITAVERN__) return;
    try {
        const mod = await import('/scripts/tauritavern/layout-kit.js');
        if (typeof mod.waitForHostReady === 'function') {
            await mod.waitForHostReady();
        }
        if (typeof mod.applySurface === 'function' && mod.SURFACE) {
            const overlay = document.getElementById('nf-modal-overlay');
            const dialog = document.getElementById('nf-dialog');
            const pill = document.getElementById('nf-floating-pill');
            if (overlay && mod.SURFACE.Backdrop) mod.applySurface(overlay, mod.SURFACE.Backdrop);
            if (dialog && mod.SURFACE.FullscreenWindow) mod.applySurface(dialog, mod.SURFACE.FullscreenWindow);
            if (pill && mod.SURFACE.FreeWindow) mod.applySurface(pill, mod.SURFACE.FreeWindow);
        }
    } catch (err) {
        console.debug('[NovelForge] TauriTavern layout-kit optional hook skipped:', err?.message);
    }
}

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
    applyTauriTavernLayoutABI();
}

async function openModal() {
    ensureModalMounted();
    document.getElementById('nf-modal-overlay').classList.remove('nf-hidden');
    document.getElementById('nf-floating-pill').classList.add('nf-hidden');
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
    // Auto-land on Library tab only if user has zero books yet
    if (state.books.length === 0) {
        switchTab('library');
    }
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
                <b>📚 千万字小说AI改写工坊 (NovelForge v0.2)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <p style="font-size:12px; opacity:0.8; margin:6px 0;">
                    已挂载到输入框左侧 <b>🪄 魔棒菜单</b>，支持一句话全自动全书魔改与 TauriTavern 移动端适配。
                </p>
                <button type="button" id="nf_open_from_settings" class="menu_button">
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

function init() {
    ensureModalMounted();

    let tries = 0;
    const tryMount = () => {
        const ok = mountWandMenuButton();
        mountSettingsDrawerShortcut();
        if (!ok && tries < 25) {
            tries++;
            setTimeout(tryMount, 500);
        }
    };
    tryMount();

    const ctx = getSTContext();
    if (ctx.eventSource && ctx.event_types?.APP_READY) {
        ctx.eventSource.on(ctx.event_types.APP_READY, () => {
            mountWandMenuButton();
            mountSettingsDrawerShortcut();
            applyTauriTavernLayoutABI();
        });
    }

    console.log('[NovelForge] 千万字小说AI改写工坊 v0.2.0 已加载');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
