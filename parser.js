// parser.js - 千万字 TXT 编码识别、智能分章与导出模块

export const SPLIT_PRESETS = {
    cn_standard: {
        name: '中文标准章节（第X章/回/节/卷）',
        regex: /^[ \t\u3000]*(?:第[0-9零一二两三四五六七八九十百千万〇]+[章节回卷集部篇]|楔子|序章|序言|引子|番外|尾声|终章|后记)[^\n]{0,50}$/gm,
    },
    cn_loose: {
        name: '中文宽松章节（含数字编号如 001. / 1、）',
        regex: /^[ \t\u3000]*(?:(?:第[0-9零一二两三四五六七八九十百千万〇]+[章节回卷集部篇])|(?:Chapter\s*\d+)|(?:\d{1,5}[\.、\s]\s*\S+)|楔子|序章|番外|尾声)[^\n]{0,50}$/gim,
    },
    en_chapter: {
        name: '英文章节（Chapter / Prologue / Epilogue）',
        regex: /^[ \t]*(?:Chapter\s+\d+|Prologue|Epilogue|Part\s+\d+)[^\n]{0,60}$/gim,
    },
    fixed_length: {
        name: '按固定字数强制切分（无章节标题时用）',
        regex: null,
    },
};

/**
 * Read File as text with automatic UTF-8 / GB18030 detection
 */
export async function readTxtFileSmart(file, encodingMode = 'auto') {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    // Check UTF-8 BOM
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return { text: new TextDecoder('utf-8').decode(bytes), detected: 'utf-8-bom' };
    }
    // Check UTF-16LE / BE BOM
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return { text: new TextDecoder('utf-16le').decode(bytes), detected: 'utf-16le' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return { text: new TextDecoder('utf-16be').decode(bytes), detected: 'utf-16be' };
    }

    if (encodingMode === 'utf-8') {
        return { text: new TextDecoder('utf-8').decode(bytes), detected: 'utf-8' };
    }
    if (encodingMode === 'gb18030') {
        return { text: new TextDecoder('gb18030').decode(bytes), detected: 'gb18030' };
    }

    // Auto-detect: test first 128KB strictly as UTF-8
    const sample = bytes.subarray(0, Math.min(bytes.length, 131072));
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(sample);
        // Full decode with UTF-8
        return { text: new TextDecoder('utf-8').decode(bytes), detected: 'utf-8' };
    } catch {
        // Fallback to GB18030 (superset of GBK / GB2312)
        try {
            return { text: new TextDecoder('gb18030').decode(bytes), detected: 'gb18030' };
        } catch {
            return { text: new TextDecoder('utf-8').decode(bytes), detected: 'utf-8-fallback' };
        }
    }
}

/**
 * Split full novel text into chapters array
 */
export function splitNovelToChapters(rawText, options = {}) {
    const {
        mode = 'cn_standard',
        customRegex = '',
        fixedChars = 3000,
    } = options;

    const text = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    if (mode === 'fixed_length') {
        return {
            chapters: splitByFixedLength(text, Math.max(500, Number(fixedChars) || 3000)),
            fallbackUsed: false,
        };
    }

    let regex = null;
    if (mode === 'custom' && customRegex.trim()) {
        regex = new RegExp(customRegex.trim(), 'gm');
    } else {
        const preset = SPLIT_PRESETS[mode] || SPLIT_PRESETS.cn_standard;
        regex = new RegExp(preset.regex.source, preset.regex.flags);
    }

    const markers = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
        const title = match[0].trim();
        if (title.length > 0 && title.length <= 65) {
            markers.push({
                index: match.index,
                end: match.index + match[0].length,
                title,
            });
        }
        // Guard against zero-length infinite loop
        if (match.index === regex.lastIndex) regex.lastIndex++;
    }

    // If regex found too few markers (< 2) on a long text, fallback to fixed length
    if (markers.length < 2 && text.length > 15000) {
        return {
            chapters: splitByFixedLength(text, Math.max(1000, Number(fixedChars) || 3000)),
            fallbackUsed: true,
        };
    }

    if (markers.length === 0) {
        return {
            chapters: [{ title: '正文', content: text.trim() }],
            fallbackUsed: false,
        };
    }

    const chapters = [];

    // Preamble before first chapter marker
    const preamble = text.slice(0, markers[0].index).trim();
    if (preamble.length > 30) {
        chapters.push({ title: '卷首 / 序言', content: preamble });
    }

    for (let i = 0; i < markers.length; i++) {
        const cur = markers[i];
        const nextStart = i + 1 < markers.length ? markers[i + 1].index : text.length;
        const body = text.slice(cur.end, nextStart).trim();
        // Skip empty TOC lines (consecutive chapter headings with no body)
        if (!body && i + 1 < markers.length && (nextStart - cur.end) < 10) {
            continue;
        }
        chapters.push({
            title: cur.title,
            content: body,
        });
    }

    return { chapters, fallbackUsed: false };
}

function splitByFixedLength(text, chunkSize) {
    const chapters = [];
    let pos = 0;
    let idx = 1;
    const len = text.length;

    while (pos < len) {
        let end = Math.min(pos + chunkSize, len);
        if (end < len) {
            // Try to break cleanly at a newline within +400 chars
            const nl = text.indexOf('\n', end);
            if (nl !== -1 && nl - end < 400) {
                end = nl;
            }
        }
        const chunk = text.slice(pos, end).trim();
        if (chunk) {
            chapters.push({
                title: `第 ${idx} 节`,
                content: chunk,
            });
            idx++;
        }
        pos = end + 1;
    }
    return chapters;
}

/**
 * Trigger browser file download for exported TXT
 */
export function triggerTxtDownload(filename, textParts) {
    const blob = new Blob(textParts, { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }, 3000);
}
