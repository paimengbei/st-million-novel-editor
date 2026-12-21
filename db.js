// db.js - IndexedDB 千万字小说本地存储、对照账本与断点持久化引擎 (v0.2.0)

const DB_NAME = 'ST_NovelForge_DB';
const DB_VERSION = 2;

let dbPromise = null;

export function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('books')) {
                db.createObjectStore('books', { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains('chapters')) {
                const store = db.createObjectStore('chapters', { keyPath: 'id' });
                store.createIndex('bookId', 'bookId', { unique: false });
                store.createIndex('bookIndex', ['bookId', 'index'], { unique: true });
            }
            if (!db.objectStoreNames.contains('history')) {
                const store = db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
                store.createIndex('chapterId', 'chapterId', { unique: false });
                store.createIndex('bookId', 'bookId', { unique: false });
            }
            if (!db.objectStoreNames.contains('entities')) {
                const store = db.createObjectStore('entities', { keyPath: 'id' });
                store.createIndex('bookId', 'bookId', { unique: false });
            }
            // v0.2.0: Persistent Auto-Director jobs (survives Android WebView / TauriTavern restarts)
            if (!db.objectStoreNames.contains('director_jobs')) {
                db.createObjectStore('director_jobs', { keyPath: 'bookId' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
            dbPromise = null;
            reject(req.error);
        };
    });
    return dbPromise;
}

function txDone(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
}

function reqPromise(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

export function generateId(prefix = 'id') {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

// ==================== Books ====================

export async function listBooks() {
    const db = await openDB();
    const tx = db.transaction('books', 'readonly');
    const all = await reqPromise(tx.objectStore('books').getAll());
    return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function getBook(bookId) {
    const db = await openDB();
    const tx = db.transaction('books', 'readonly');
    return reqPromise(tx.objectStore('books').get(bookId));
}

export async function saveBook(book) {
    const db = await openDB();
    book.updatedAt = Date.now();
    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').put(book);
    await txDone(tx);
    return book;
}

export async function deleteBook(bookId) {
    const db = await openDB();

    const deleteByBookId = async (storeName) => {
        const tx = db.transaction(storeName, 'readwrite');
        const idx = tx.objectStore(storeName).index('bookId');
        const range = IDBKeyRange.only(bookId);
        await new Promise((resolve, reject) => {
            const cursorReq = idx.openCursor(range);
            cursorReq.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    cursor.delete();
                    cursor.continue();
                } else {
                    resolve();
                }
            };
            cursorReq.onerror = () => reject(cursorReq.error);
        });
        await txDone(tx);
    };

    await deleteByBookId('chapters');
    await deleteByBookId('history');
    await deleteByBookId('entities');

    const txJob = db.transaction('director_jobs', 'readwrite');
    txJob.objectStore('director_jobs').delete(bookId);
    await txDone(txJob);

    const tx = db.transaction('books', 'readwrite');
    tx.objectStore('books').delete(bookId);
    await txDone(tx);
}

// ==================== Director Jobs (Persistent Checkpoints) ====================

export async function getDirectorJob(bookId) {
    const db = await openDB();
    const tx = db.transaction('director_jobs', 'readonly');
    return reqPromise(tx.objectStore('director_jobs').get(bookId));
}

export async function saveDirectorJob(job) {
    const db = await openDB();
    job.updatedAt = Date.now();
    const tx = db.transaction('director_jobs', 'readwrite');
    tx.objectStore('director_jobs').put(job);
    await txDone(tx);
    return job;
}

export async function deleteDirectorJob(bookId) {
    const db = await openDB();
    const tx = db.transaction('director_jobs', 'readwrite');
    tx.objectStore('director_jobs').delete(bookId);
    await txDone(tx);
}

// ==================== Chapters ====================

export async function bulkInsertChapters(bookId, chaptersArray, onProgress) {
    const db = await openDB();
    const BATCH_SIZE = 100;
    const total = chaptersArray.length;

    for (let i = 0; i < total; i += BATCH_SIZE) {
        const batch = chaptersArray.slice(i, i + BATCH_SIZE);
        const tx = db.transaction('chapters', 'readwrite');
        const store = tx.objectStore('chapters');

        for (let j = 0; j < batch.length; j++) {
            const idx = i + j + 1;
            const ch = batch[j];
            store.put({
                id: `${bookId}_${idx}`,
                bookId,
                index: idx,
                title: ch.title || `第 ${idx} 章`,
                content: ch.content || '',
                originalContent: ch.content || '',
                draftContent: '',
                summary: '',
                status: 'raw',
                charCount: (ch.content || '').length,
                updatedAt: Date.now(),
            });
        }
        await txDone(tx);

        if (onProgress) {
            onProgress(Math.min(i + BATCH_SIZE, total), total);
        }
        await new Promise((r) => setTimeout(r, 0));
    }
}

export async function getChapterByIndex(bookId, index) {
    const db = await openDB();
    const tx = db.transaction('chapters', 'readonly');
    const idx = tx.objectStore('chapters').index('bookIndex');
    return reqPromise(idx.get([bookId, Number(index)]));
}

export async function getChapterById(chapterId) {
    const db = await openDB();
    const tx = db.transaction('chapters', 'readonly');
    return reqPromise(tx.objectStore('chapters').get(chapterId));
}

export async function saveChapter(chapter) {
    const db = await openDB();
    chapter.charCount = (chapter.content || '').length;
    chapter.updatedAt = Date.now();
    const tx = db.transaction('chapters', 'readwrite');
    tx.objectStore('chapters').put(chapter);
    await txDone(tx);
    return chapter;
}

export async function getChapterListPage(bookId, page = 1, pageSize = 50) {
    const db = await openDB();
    const startIdx = (page - 1) * pageSize + 1;
    const endIdx = page * pageSize;

    const tx = db.transaction('chapters', 'readonly');
    const idx = tx.objectStore('chapters').index('bookIndex');
    const range = IDBKeyRange.bound([bookId, startIdx], [bookId, endIdx]);

    const items = [];
    await new Promise((resolve, reject) => {
        const req = idx.openCursor(range);
        req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const v = cursor.value;
                items.push({
                    id: v.id,
                    index: v.index,
                    title: v.title,
                    charCount: v.charCount || (v.content ? v.content.length : 0),
                    status: v.status || 'raw',
                    hasSummary: Boolean(v.summary && v.summary.trim()),
                    hasDraft: Boolean(v.draftContent && v.draftContent.trim()),
                });
                cursor.continue();
            } else {
                resolve();
            }
        };
        req.onerror = () => reject(req.error);
    });
    return items;
}

export async function getBookStats(bookId) {
    const db = await openDB();
    const tx = db.transaction('chapters', 'readonly');
    const idx = tx.objectStore('chapters').index('bookId');
    const range = IDBKeyRange.only(bookId);

    let chapterCount = 0;
    let totalChars = 0;
    let editedCount = 0;
    let draftCount = 0;
    let summarizedCount = 0;

    await new Promise((resolve, reject) => {
        const req = idx.openCursor(range);
        req.onsuccess = (e) => {
            const cursor = e.target.result;
            if (cursor) {
                const v = cursor.value;
                chapterCount++;
                totalChars += v.charCount || (v.content ? v.content.length : 0);
                if (v.status === 'edited') editedCount++;
                if (v.draftContent && v.draftContent.trim()) draftCount++;
                if (v.summary && v.summary.trim()) summarizedCount++;
                cursor.continue();
            } else {
                resolve();
            }
        };
        req.onerror = () => reject(req.error);
    });

    return { chapterCount, totalChars, editedCount, draftCount, summarizedCount };
}

/**
 * Get previous N chapter summaries + previous chapter tail text
 * preferDraft: when Auto-Director runs in draft-review mode, chain from prev draft!
 */
export async function getChapterContext(bookId, currentIndex, prevSummaryCount = 3, tailChars = 500, preferDraft = false) {
    const summaries = [];
    const start = Math.max(1, currentIndex - prevSummaryCount);
    for (let i = start; i < currentIndex; i++) {
        const ch = await getChapterByIndex(bookId, i);
        if (ch && ch.summary && ch.summary.trim()) {
            summaries.push(`【第${ch.index}章 ${ch.title}】${ch.summary.trim()}`);
        }
    }

    let prevTail = '';
    if (currentIndex > 1 && tailChars > 0) {
        const prevCh = await getChapterByIndex(bookId, currentIndex - 1);
        const body = preferDraft ? (prevCh?.draftContent || prevCh?.content || '') : (prevCh?.content || '');
        if (body) {
            prevTail = body.slice(-tailChars);
        }
    }

    return { summaries, prevTail };
}

/**
 * Sample opening chapters so Auto-Director understands the novel's genre/protagonist/style
 */
export async function getBookSampleText(bookId, maxChapters = 2, maxCharsTotal = 2200) {
    const parts = [];
    let acc = 0;
    for (let i = 1; i <= maxChapters; i++) {
        const ch = await getChapterByIndex(bookId, i);
        if (!ch) break;
        const remain = maxCharsTotal - acc;
        if (remain <= 100) break;
        const slice = (ch.originalContent || ch.content || '').slice(0, remain);
        parts.push(`【第${ch.index}章 ${ch.title}】\n${slice}`);
        acc += slice.length;
    }
    return parts.join('\n\n');
}

/**
 * Streaming Full-Text Search across 10M+ characters
 */
export async function searchBookFullText(bookId, query, options = {}, onProgress = null) {
    const { useRegex = false, searchTitleOnly = false, maxResults = 500, signal = null } = options;
    const db = await openDB();
    const book = await getBook(bookId);
    const totalChapters = book?.chapterCount || 1;

    let matcher = null;
    if (useRegex) {
        matcher = new RegExp(query, 'gi');
    }
    const lowerQuery = query.toLowerCase();

    const matches = [];
    let scanned = 0;

    const CHUNK = 200;
    for (let start = 1; start <= totalChapters; start += CHUNK) {
        if (signal?.aborted) break;
        const end = Math.min(start + CHUNK - 1, totalChapters);

        const tx = db.transaction('chapters', 'readonly');
        const idx = tx.objectStore('chapters').index('bookIndex');
        const range = IDBKeyRange.bound([bookId, start], [bookId, end]);

        await new Promise((resolve, reject) => {
            const req = idx.openCursor(range);
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                const ch = cursor.value;
                scanned++;

                const title = ch.title || '';
                const content = ch.content || '';
                let hitCount = 0;
                let snippet = '';

                if (useRegex) {
                    matcher.lastIndex = 0;
                    const titleMatches = title.match(matcher);
                    if (titleMatches) hitCount += titleMatches.length;

                    if (!searchTitleOnly) {
                        matcher.lastIndex = 0;
                        const firstMatch = matcher.exec(content);
                        if (firstMatch) {
                            const pos = firstMatch.index;
                            const s = Math.max(0, pos - 30);
                            const ePos = Math.min(content.length, pos + firstMatch[0].length + 50);
                            snippet = (s > 0 ? '...' : '') + content.slice(s, ePos).replace(/\s+/g, ' ') + (ePos < content.length ? '...' : '');
                            matcher.lastIndex = 0;
                            const allMatches = content.match(matcher);
                            hitCount += allMatches ? allMatches.length : 1;
                        }
                    }
                } else {
                    const lowerTitle = title.toLowerCase();
                    if (lowerTitle.includes(lowerQuery)) hitCount++;

                    if (!searchTitleOnly) {
                        const lowerContent = content.toLowerCase();
                        let pos = lowerContent.indexOf(lowerQuery);
                        if (pos !== -1) {
                            const s = Math.max(0, pos - 30);
                            const ePos = Math.min(content.length, pos + query.length + 50);
                            snippet = (s > 0 ? '...' : '') + content.slice(s, ePos).replace(/\s+/g, ' ') + (ePos < content.length ? '...' : '');
                            while (pos !== -1) {
                                hitCount++;
                                pos = lowerContent.indexOf(lowerQuery, pos + lowerQuery.length);
                            }
                        }
                    }
                }

                if (hitCount > 0 && matches.length < maxResults) {
                    matches.push({
                        index: ch.index,
                        title: ch.title,
                        hitCount,
                        snippet: snippet || title,
                        status: ch.status || 'raw',
                    });
                }

                cursor.continue();
            };
            req.onerror = () => reject(req.error);
        });

        if (onProgress) onProgress(scanned, totalChapters, matches.length);
        if (matches.length >= maxResults) break;
        await new Promise((r) => setTimeout(r, 0));
    }

    return matches;
}

/**
 * Multi-keyword streaming scan for Auto-Director targeted mode (finds all affected chapter indices)
 */
export async function scanChaptersByKeywords(bookId, keywords = [], rangeStart = 1, rangeEnd = null, onProgress = null) {
    const cleanKeywords = keywords.map((k) => String(k || '').trim()).filter((k) => k.length >= 1);
    if (cleanKeywords.length === 0) return [];

    const db = await openDB();
    const book = await getBook(bookId);
    const total = book?.chapterCount || 0;
    const startCh = Math.max(1, Number(rangeStart) || 1);
    const endCh = Math.min(total, Number(rangeEnd) || total);

    const lowerKeys = cleanKeywords.map((k) => k.toLowerCase());
    const hitIndices = [];
    let scanned = 0;
    const totalToScan = Math.max(1, endCh - startCh + 1);

    const CHUNK = 200;
    for (let start = startCh; start <= endCh; start += CHUNK) {
        const end = Math.min(start + CHUNK - 1, endCh);
        const tx = db.transaction('chapters', 'readonly');
        const idx = tx.objectStore('chapters').index('bookIndex');
        const range = IDBKeyRange.bound([bookId, start], [bookId, end]);

        await new Promise((resolve, reject) => {
            const req = idx.openCursor(range);
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                const ch = cursor.value;
                scanned++;
                const hay = `${ch.title || ''}\n${ch.content || ''}`.toLowerCase();
                if (lowerKeys.some((kw) => hay.includes(kw))) {
                    hitIndices.push(ch.index);
                }
                cursor.continue();
            };
            req.onerror = () => reject(req.error);
        });

        if (onProgress) onProgress(scanned, totalToScan, hitIndices.length);
        await new Promise((r) => setTimeout(r, 0));
    }

    return hitIndices;
}

export async function exportBookChaptersStream(bookId, onChapter) {
    const db = await openDB();
    const book = await getBook(bookId);
    const total = book?.chapterCount || 0;
    const CHUNK = 200;

    for (let start = 1; start <= total; start += CHUNK) {
        const end = Math.min(start + CHUNK - 1, total);
        const tx = db.transaction('chapters', 'readonly');
        const idx = tx.objectStore('chapters').index('bookIndex');
        const range = IDBKeyRange.bound([bookId, start], [bookId, end]);

        await new Promise((resolve, reject) => {
            const req = idx.openCursor(range);
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    onChapter(cursor.value);
                    cursor.continue();
                } else {
                    resolve();
                }
            };
            req.onerror = () => reject(req.error);
        });
        await new Promise((r) => setTimeout(r, 0));
    }
}

// ==================== Version History (Snapshots) ====================

export async function addChapterSnapshot(bookId, chapterId, content, note = '') {
    const db = await openDB();
    const tx = db.transaction('history', 'readwrite');
    tx.objectStore('history').add({
        bookId,
        chapterId,
        content,
        note,
        timestamp: Date.now(),
    });
    await txDone(tx);
}

export async function getChapterSnapshots(chapterId) {
    const db = await openDB();
    const tx = db.transaction('history', 'readonly');
    const idx = tx.objectStore('history').index('chapterId');
    const list = await reqPromise(idx.getAll(IDBKeyRange.only(chapterId)));
    return list.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

// ==================== Dynamic Entity Bible & Original->New Mapping (动态对照账本) ====================

export async function listEntities(bookId) {
    const db = await openDB();
    const tx = db.transaction('entities', 'readonly');
    const idx = tx.objectStore('entities').index('bookId');
    const list = await reqPromise(idx.getAll(IDBKeyRange.only(bookId)));
    return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveEntity(entity) {
    const db = await openDB();
    if (!entity.id) entity.id = generateId('ent');
    entity.updatedAt = Date.now();
    const tx = db.transaction('entities', 'readwrite');
    tx.objectStore('entities').put(entity);
    await txDone(tx);
    return entity;
}

export async function deleteEntity(entityId) {
    const db = await openDB();
    const tx = db.transaction('entities', 'readwrite');
    tx.objectStore('entities').delete(entityId);
    await txDone(tx);
}

/**
 * Match entities against raw chapter text using BOTH originalName, new name, and aliases!
 */
export async function matchEntitiesForText(bookId, text, maxEntities = 25) {
    if (!text) return [];
    const all = await listEntities(bookId);
    const alwaysList = [];
    const keywordMatched = [];

    for (const ent of all) {
        if (ent.alwaysInject) {
            alwaysList.push(ent);
            continue;
        }
        const keywords = [
            ent.originalName || '',
            ent.name || '',
            ...(ent.aliases || '').split(/[,，、;；\s]+/),
        ]
            .map((k) => k.trim())
            .filter((k) => k.length >= 1);

        if (keywords.some((k) => text.includes(k))) {
            keywordMatched.push(ent);
        }
    }

    const combined = [...alwaysList, ...keywordMatched];
    return combined.slice(0, maxEntities);
}
