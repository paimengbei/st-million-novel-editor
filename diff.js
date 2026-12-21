// diff.js - 轻量级中文段落/句子红绿对比引擎

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function tokenizeChinese(text) {
    // Split into paragraphs and sentences while preserving newlines for fast LCS
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const tokens = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length > 0) {
            // Split long paragraph into sentences for finer diff granularity
            const parts = line.match(/[^。！？!?\n]+[。！？!?]?/g) || [line];
            for (const p of parts) tokens.push(p);
        }
        if (i < lines.length - 1) tokens.push('\n');
    }
    return tokens;
}

/**
 * Compute LCS-based diff array: [{ type: 'same'|'add'|'del', text }]
 */
export function computeDiff(oldText, newText) {
    const a = tokenizeChinese(oldText);
    const b = tokenizeChinese(newText);

    // Safety guard for ultra-long single chapters (> 1500 tokens): fallback to paragraph-level
    if (a.length * b.length > 1200000) {
        return computeLineDiff(
            String(oldText || '').split('\n'),
            String(newText || '').split('\n'),
        );
    }

    return computeLineDiff(a, b, false);
}

function computeLineDiff(a, b, addNewline = true) {
    const n = a.length;
    const m = b.length;

    // Trim common prefix and suffix to dramatically speed up LCS
    let start = 0;
    while (start < n && start < m && a[start] === b[start]) start++;

    let endA = n - 1;
    let endB = m - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
        endA--;
        endB--;
    }

    const midA = a.slice(start, endA + 1);
    const midB = b.slice(start, endB + 1);

    const res = [];
    for (let i = 0; i < start; i++) {
        res.push({ type: 'same', text: a[i] + (addNewline ? '\n' : '') });
    }

    // If still too large after trimming, emit delete-then-add block cleanly
    if (midA.length * midB.length > 900000) {
        if (midA.length) res.push({ type: 'del', text: midA.join(addNewline ? '\n' : '') });
        if (midB.length) res.push({ type: 'add', text: midB.join(addNewline ? '\n' : '') });
    } else {
        const dp = Array.from({ length: midA.length + 1 }, () => new Uint16Array(midB.length + 1));
        for (let i = midA.length - 1; i >= 0; i--) {
            for (let j = midB.length - 1; j >= 0; j--) {
                if (midA[i] === midB[j]) {
                    dp[i][j] = dp[i + 1][j + 1] + 1;
                } else {
                    dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
                }
            }
        }

        let i = 0;
        let j = 0;
        while (i < midA.length && j < midB.length) {
            if (midA[i] === midB[j]) {
                res.push({ type: 'same', text: midA[i] + (addNewline ? '\n' : '') });
                i++;
                j++;
            } else if (dp[i + 1][j] >= dp[i][j + 1]) {
                res.push({ type: 'del', text: midA[i] + (addNewline ? '\n' : '') });
                i++;
            } else {
                res.push({ type: 'add', text: midB[j] + (addNewline ? '\n' : '') });
                j++;
            }
        }
        while (i < midA.length) {
            res.push({ type: 'del', text: midA[i++] + (addNewline ? '\n' : '') });
        }
        while (j < midB.length) {
            res.push({ type: 'add', text: midB[j++] + (addNewline ? '\n' : '') });
        }
    }

    for (let i = endA + 1; i < n; i++) {
        res.push({ type: 'same', text: a[i] + (addNewline ? '\n' : '') });
    }

    // Merge adjacent chunks of the same type
    const merged = [];
    for (const item of res) {
        if (merged.length > 0 && merged[merged.length - 1].type === item.type) {
            merged[merged.length - 1].text += item.text;
        } else {
            merged.push({ ...item });
        }
    }
    return merged;
}

export function renderDiffHtml(oldText, newText) {
    const chunks = computeDiff(oldText, newText);
    const oldLen = (oldText || '').length;
    const newLen = (newText || '').length;
    const delta = newLen - oldLen;
    const deltaStr = delta >= 0 ? `+${delta}` : `${delta}`;

    const bodyHtml = chunks.map((c) => {
        const safe = escapeHtml(c.text).replace(/\n/g, '<br>');
        if (c.type === 'del') return `<del class="nf-diff-del">${safe}</del>`;
        if (c.type === 'add') return `<ins class="nf-diff-add">${safe}</ins>`;
        return `<span class="nf-diff-same">${safe}</span>`;
    }).join('');

    return `
        <div class="nf-diff-stats">
            <span>原文：<b>${oldLen}</b> 字</span>
            <span>改后：<b>${newLen}</b> 字 (${deltaStr})</span>
            <span class="nf-diff-legend"><del class="nf-diff-del">删除</del> <ins class="nf-diff-add">新增</ins></span>
        </div>
        <div class="nf-diff-body">${bodyHtml}</div>
    `;
}
