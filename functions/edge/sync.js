// functions/edge/sync.js
// Cloudflare D1 多端观看记录 / 搜索历史 / 跳过片头片尾设置同步

import { validateEdgeAuth, jsonResponse, corsPreflightResponse, sha256Hex } from '../../edge-lib/auth.js';

const MAX_BODY_BYTES = 512 * 1024; // 512KB
const MAX_HISTORY_ITEMS = 50;
const MAX_SEARCH_ITEMS = 10;
const MAX_SKIP_SETTINGS = 200;
const MAX_DELETED_HISTORY = 200;
const MAX_CUSTOM_APIS = 50;
const MAX_DELETED_CUSTOM_APIS = 100;
const MAX_SELECTED_APIS = 100;
const ALLOWED_PREF_KEYS = [
    'yellowFilterEnabled',
    'adFilteringEnabled',
    'doubanEnabled',
    'preferredQuality',
    'videoEnhanceMode'
];

function normalizeCustomApiKey(url) {
    return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function sanitizeDeletedCustomAPIs(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const map = new Map();
    for (const [k, v] of Object.entries(raw)) {
        const key = normalizeCustomApiKey(k);
        const ts = Number(v) || 0;
        if (!key || ts <= 0) continue;
        const prev = map.get(key) || 0;
        if (ts > prev) map.set(key, ts);
    }
    const entries = Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_DELETED_CUSTOM_APIS);
    return Object.fromEntries(entries);
}

function mergeDeletedCustomAPIs(existingObj, incomingObj) {
    const map = new Map();
    const ingest = (obj) => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        for (const [k, v] of Object.entries(obj)) {
            const key = normalizeCustomApiKey(k);
            const ts = Number(v) || 0;
            if (!key || ts <= 0) continue;
            const prev = map.get(key) || 0;
            if (ts > prev) map.set(key, ts);
        }
    };
    ingest(existingObj);
    ingest(incomingObj);
    const entries = Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_DELETED_CUSTOM_APIS);
    return Object.fromEntries(entries);
}

function resolveCustomSelectedUrls(cfg) {
    if (!cfg || typeof cfg !== 'object') return [];
    if (Array.isArray(cfg.selectedCustomUrls) && cfg.selectedCustomUrls.length > 0) {
        return Array.from(new Set(cfg.selectedCustomUrls.map(normalizeCustomApiKey).filter(Boolean)));
    }
    const urls = [];
    const customList = Array.isArray(cfg.customAPIs) ? cfg.customAPIs : [];
    const selectedList = Array.isArray(cfg.selectedAPIs) ? cfg.selectedAPIs : [];
    for (const id of selectedList) {
        const s = String(id || '').trim();
        if (!s.startsWith('custom_')) continue;
        const idx = parseInt(s.slice(7), 10);
        if (!Number.isNaN(idx) && customList[idx] && customList[idx].url) {
            const norm = normalizeCustomApiKey(customList[idx].url);
            if (norm) urls.push(norm);
        }
    }
    return Array.from(new Set(urls));
}

function sanitizeUserConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const updatedAt = Math.max(0, Number(raw.updatedAt) || 0);
    const customAPIs = Array.isArray(raw.customAPIs)
        ? raw.customAPIs
            .filter(a => a && typeof a === 'object' && String(a.url || '').trim())
            .slice(0, MAX_CUSTOM_APIS)
            .map(a => ({
                name: String(a.name || '').trim().slice(0, 80),
                url: String(a.url || '').trim().slice(0, 500),
                detail: String(a.detail || '').trim().slice(0, 500),
                isAdult: Boolean(a.isAdult),
                updatedAt: Math.max(0, Number(a.updatedAt) || 0)
            }))
        : [];
    const deletedCustomAPIs = sanitizeDeletedCustomAPIs(raw.deletedCustomAPIs);
    const selectedAPIs = Array.isArray(raw.selectedAPIs)
        ? Array.from(new Set(
            raw.selectedAPIs
                .map(s => String(s || '').trim())
                .filter(Boolean)
        )).slice(0, MAX_SELECTED_APIS)
        : [];
    const selectedCustomUrls = Array.isArray(raw.selectedCustomUrls)
        ? Array.from(new Set(
            raw.selectedCustomUrls
                .map(normalizeCustomApiKey)
                .filter(Boolean)
        )).slice(0, MAX_CUSTOM_APIS)
        : [];
    // Back-compat with v10: if selectedUpdatedAt omitted, infer updatedAt only when selectedAPIs is non-empty
    const selectedUpdatedAt = raw.selectedUpdatedAt !== undefined
        ? Math.max(0, Number(raw.selectedUpdatedAt) || 0)
        : (selectedAPIs.length > 0 ? updatedAt : 0);
    const prefs = {};
    if (raw.prefs && typeof raw.prefs === 'object' && !Array.isArray(raw.prefs)) {
        for (const k of ALLOWED_PREF_KEYS) {
            if (raw.prefs[k] !== undefined && raw.prefs[k] !== null && raw.prefs[k] !== '') {
                prefs[k] = String(raw.prefs[k]).slice(0, 32);
            }
        }
    }
    const prefsUpdatedAt = raw.prefsUpdatedAt !== undefined
        ? Math.max(0, Number(raw.prefsUpdatedAt) || 0)
        : (Object.keys(prefs).length > 0 ? updatedAt : 0);
    if (
        updatedAt <= 0 &&
        selectedUpdatedAt <= 0 &&
        prefsUpdatedAt <= 0 &&
        customAPIs.length === 0 &&
        Object.keys(deletedCustomAPIs).length === 0 &&
        selectedAPIs.length === 0 &&
        Object.keys(prefs).length === 0
    ) {
        return null;
    }
    return {
        updatedAt,
        customAPIs,
        deletedCustomAPIs,
        selectedAPIs,
        selectedCustomUrls,
        selectedUpdatedAt,
        prefs,
        prefsUpdatedAt
    };
}

function mergeUserConfig(existingCfg, incomingCfg) {
    const ext = sanitizeUserConfig(existingCfg);
    const inc = sanitizeUserConfig(incomingCfg);
    if (!ext) return inc;
    if (!inc) return ext;

    // 1. 合并自定义源删除墓碑
    const deletedCustomAPIs = mergeDeletedCustomAPIs(ext.deletedCustomAPIs, inc.deletedCustomAPIs);

    // 2. 按规范化 URL 取并集合并 customAPIs（仅在存在更新的删除墓碑时移除）
    const apiMap = new Map();
    const ingestApis = (list, isIncoming) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            const key = normalizeCustomApiKey(item?.url);
            if (!key) continue;
            const ts = Math.max(0, Number(item.updatedAt) || 0);
            const deletedTs = Number(deletedCustomAPIs[key]) || 0;
            if (deletedTs > 0 && ts <= deletedTs) continue;
            const prev = apiMap.get(key);
            if (!prev) {
                apiMap.set(key, item);
            } else {
                const prevTs = Math.max(0, Number(prev.updatedAt) || 0);
                if (ts > prevTs || (ts === prevTs && isIncoming)) {
                    apiMap.set(key, item);
                }
            }
        }
    };
    ingestApis(ext.customAPIs, false);
    ingestApis(inc.customAPIs, true);
    const mergedCustomAPIs = Array.from(apiMap.values()).slice(0, MAX_CUSTOM_APIS);

    // 3. 独立合并 selectedAPIs & selectedCustomUrls（按 selectedUpdatedAt，空旧记录不覆盖非空）
    let winner = inc;
    let other = ext;
    if (ext.selectedUpdatedAt > inc.selectedUpdatedAt) {
        winner = ext;
        other = inc;
    } else if (ext.selectedUpdatedAt === inc.selectedUpdatedAt) {
        if (inc.selectedAPIs.length === 0 && ext.selectedAPIs.length > 0) {
            winner = ext;
            other = inc;
        }
    }

    const builtInSelected = winner.selectedAPIs.filter(s => !String(s).startsWith('custom_'));
    const winnerKnownUrls = new Set(winner.customAPIs.map(a => normalizeCustomApiKey(a.url)).filter(Boolean));
    const winnerCustomUrls = resolveCustomSelectedUrls(winner);
    const otherCustomUrls = resolveCustomSelectedUrls(other);
    const mergedUrlSet = new Set(winnerCustomUrls);
    for (const u of otherCustomUrls) {
        if (!winnerKnownUrls.has(u)) {
            mergedUrlSet.add(u);
        }
    }

    const urlToMergedIndex = new Map();
    mergedCustomAPIs.forEach((a, idx) => {
        const key = normalizeCustomApiKey(a.url);
        if (key && !urlToMergedIndex.has(key)) {
            urlToMergedIndex.set(key, idx);
        }
    });

    const mappedCustomIds = [];
    const finalSelectedCustomUrls = [];
    for (const u of mergedUrlSet) {
        if (urlToMergedIndex.has(u)) {
            mappedCustomIds.push(`custom_${urlToMergedIndex.get(u)}`);
            finalSelectedCustomUrls.push(u);
        }
    }

    const mergedSelectedAPIs = Array.from(new Set([...builtInSelected, ...mappedCustomIds])).slice(0, MAX_SELECTED_APIS);
    const mergedSelectedUpdatedAt = Math.max(ext.selectedUpdatedAt, inc.selectedUpdatedAt);

    // 4. 独立合并偏好开关（按 prefsUpdatedAt）
    let mergedPrefs;
    if (inc.prefsUpdatedAt > ext.prefsUpdatedAt) {
        mergedPrefs = { ...ext.prefs, ...inc.prefs };
    } else if (ext.prefsUpdatedAt > inc.prefsUpdatedAt) {
        mergedPrefs = { ...inc.prefs, ...ext.prefs };
    } else if (Object.keys(inc.prefs).length > 0) {
        mergedPrefs = { ...ext.prefs, ...inc.prefs };
    } else {
        mergedPrefs = { ...ext.prefs };
    }
    const mergedPrefsUpdatedAt = Math.max(ext.prefsUpdatedAt, inc.prefsUpdatedAt);

    // 5. 计算聚合时间戳
    let maxItemTs = 0;
    for (const a of mergedCustomAPIs) {
        const t = Math.max(0, Number(a.updatedAt) || 0);
        if (t > maxItemTs) maxItemTs = t;
    }
    let maxTombstoneTs = 0;
    for (const t of Object.values(deletedCustomAPIs)) {
        const n = Math.max(0, Number(t) || 0);
        if (n > maxTombstoneTs) maxTombstoneTs = n;
    }
    const updatedAt = Math.max(
        ext.updatedAt,
        inc.updatedAt,
        mergedSelectedUpdatedAt,
        mergedPrefsUpdatedAt,
        maxItemTs,
        maxTombstoneTs
    );

    return {
        updatedAt,
        customAPIs: mergedCustomAPIs,
        deletedCustomAPIs,
        selectedAPIs: mergedSelectedAPIs,
        selectedCustomUrls: finalSelectedCustomUrls.slice(0, MAX_CUSTOM_APIS),
        selectedUpdatedAt: mergedSelectedUpdatedAt,
        prefs: mergedPrefs,
        prefsUpdatedAt: mergedPrefsUpdatedAt
    };
}

let tableEnsured = false;

async function runWithTableEnsure(db, fn) {
    try {
        const res = await fn();
        tableEnsured = true;
        return res;
    } catch (err) {
        const msg = String(err?.message || err || '');
        if (!tableEnsured && /no such table/i.test(msg)) {
            await db.prepare(CREATE_TABLE_SQL).run();
            tableEnsured = true;
            return await fn();
        }
        throw err;
    }
}

async function readBodyTextWithLimit(request, maxBytes) {
    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader) {
        const declaredLen = parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            return { tooLarge: true, text: '' };
        }
    }
    if (!request.body || typeof request.body.getReader !== 'function') {
        const text = await request.text();
        const byteLen = new TextEncoder().encode(text).byteLength;
        return byteLen > maxBytes ? { tooLarge: true, text: '' } : { tooLarge: false, text };
    }
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                try { await reader.cancel(); } catch {}
                return { tooLarge: true, text: '' };
            }
            chunks.push(value);
        }
    } finally {
        try { reader.releaseLock(); } catch {}
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
    }
    return { tooLarge: false, text: new TextDecoder().decode(merged) };
}

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS sync_profiles (
    sync_key TEXT PRIMARY KEY,
    history_json TEXT NOT NULL DEFAULT '[]',
    search_history_json TEXT NOT NULL DEFAULT '[]',
    settings_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL
)`;

const SYNC_KEY_HEX_REGEX = /^[0-9a-f]{64}$/;

function extractClientSyncKey(request, url) {
    const headerKey = request.headers.get('X-Sync-Key');
    const queryKey = url.searchParams.get('key');
    const candidate = String(headerKey || queryKey || '').trim().toLowerCase();
    if (!SYNC_KEY_HEX_REGEX.test(candidate)) {
        return '';
    }
    return candidate;
}

function safeJsonParse(str, fallback) {
    if (!str || typeof str !== 'string') return fallback;
    try {
        return JSON.parse(str);
    } catch {
        return fallback;
    }
}

function getHistoryMergeKey(item) {
    if (!item || typeof item !== 'object') return '';
    if (item.showIdentifier) return String(item.showIdentifier);
    const title = String(item.title || '').trim();
    const source = String(item.sourceName || item.sourceCode || '').trim();
    if (!title) return '';
    return `${title}::${source}`;
}

function mergeDeletedHistory(existingObj, incomingObj) {
    const map = new Map();
    const ingest = (obj) => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
        for (const [k, v] of Object.entries(obj)) {
            if (!k) continue;
            const ts = Number(v) || 0;
            if (ts <= 0) continue;
            const prev = map.get(k) || 0;
            if (ts > prev) map.set(k, ts);
        }
    };
    ingest(existingObj);
    ingest(incomingObj);
    const entries = Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_DELETED_HISTORY);
    return Object.fromEntries(entries);
}

function mergeViewingHistory(existingArr, incomingArr, deletedHistory = {}) {
    const map = new Map();
    const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            const key = getHistoryMergeKey(item);
            if (!key) continue;
            const ts = Number(item.timestamp) || 0;
            const deletedTs = Number(deletedHistory[key]) || 0;
            if (deletedTs > 0 && ts <= deletedTs) continue;
            const prev = map.get(key);
            const prevTs = prev ? (Number(prev.timestamp) || 0) : -1;
            if (!prev || ts >= prevTs) {
                map.set(key, item);
            }
        }
    };
    ingest(existingArr);
    ingest(incomingArr);
    const merged = Array.from(map.values());
    merged.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    return merged.slice(0, MAX_HISTORY_ITEMS);
}

function mergeSearchHistory(existingArr, incomingArr) {
    const map = new Map();
    const normalizeItem = (it) => {
        if (typeof it === 'string') return { text: it.trim(), timestamp: 0 };
        if (it && typeof it === 'object' && it.text) {
            return { text: String(it.text).trim(), timestamp: Number(it.timestamp) || 0 };
        }
        return null;
    };
    const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const raw of list) {
            const item = normalizeItem(raw);
            if (!item || !item.text) continue;
            const prev = map.get(item.text);
            if (!prev || item.timestamp >= prev.timestamp) {
                map.set(item.text, item);
            }
        }
    };
    ingest(existingArr);
    ingest(incomingArr);
    const merged = Array.from(map.values());
    merged.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    return merged.slice(0, MAX_SEARCH_ITEMS);
}

function mergeFavorites(existingArr, incomingArr) {
    const map = new Map();
    const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const it of list) {
            if (!it || typeof it !== 'object' || !it.id) continue;
            const prev = map.get(it.id);
            const ts = Number(it.updatedAt) || 0;
            const prevTs = prev ? (Number(prev.updatedAt) || 0) : -1;
            if (!prev || ts >= prevTs) {
                map.set(it.id, it);
            }
        }
    };
    ingest(existingArr);
    ingest(incomingArr);
    return Array.from(map.values())
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
        .slice(0, 120);
}

function mergeSettings(existingObj, incomingObj) {
    const base = (existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj)) ? existingObj : {};
    const inc = (incomingObj && typeof incomingObj === 'object' && !Array.isArray(incomingObj)) ? incomingObj : {};
    const baseSkip = (base.skipSettings && typeof base.skipSettings === 'object' && !Array.isArray(base.skipSettings)) ? base.skipSettings : {};
    const incSkip = (inc.skipSettings && typeof inc.skipSettings === 'object' && !Array.isArray(inc.skipSettings)) ? inc.skipSettings : {};
    const mergedSkipEntries = Object.entries({ ...baseSkip, ...incSkip }).slice(-MAX_SKIP_SETTINGS);
    const skipSettings = Object.fromEntries(mergedSkipEntries);
    const deletedHistory = mergeDeletedHistory(base.deletedHistory, inc.deletedHistory);
    const userConfig = mergeUserConfig(base.userConfig, inc.userConfig);
    return {
        skipSettings,
        favorites: mergeFavorites(base.favorites, inc.favorites),
        deletedHistory,
        userConfig
    };
}

export async function onRequest(context) {
    const { request, env = {} } = context;

    if (request.method === 'OPTIONS') {
        return corsPreflightResponse();
    }

    if (request.method !== 'GET' && request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const isAuthed = await validateEdgeAuth(request, env);
    if (!isAuthed) {
        return jsonResponse({
            success: false,
            error: '代理访问未授权：请检查密码配置或鉴权参数'
        }, 401);
    }

    const db = env.LIBRETV_DB || env.DB;
    if (!db) {
        return jsonResponse({
            enabled: false,
            reason: 'D1 未绑定（请在 Cloudflare Pages 设置中绑定 D1 变量 LIBRETV_DB）'
        }, 200, { 'Cache-Control': 'no-store' });
    }

    const url = new URL(request.url);
    const clientKey = extractClientSyncKey(request, url);
    if (!clientKey) {
        return jsonResponse({
            enabled: true,
            configured: false,
            error: '未提供有效的个人同步口令密钥，已拒绝公共默认同步'
        }, 400, { 'Cache-Control': 'no-store' });
    }

    const storageKey = 'v2:' + await sha256Hex(`LibreTV-D1-Key-v2::${env.SYNC_SALT || ''}::${clientKey}`);
    const keyFingerprint = (await sha256Hex(`display::${clientKey}`)).slice(0, 6).toUpperCase();

    try {
        if (request.method === 'GET') {
            const row = await runWithTableEnsure(db, () =>
                db.prepare(
                    'SELECT history_json, search_history_json, settings_json, updated_at FROM sync_profiles WHERE sync_key = ?'
                ).bind(storageKey).first()
            );

            if (!row) {
                return jsonResponse({
                    enabled: true,
                    configured: true,
                    keyFingerprint,
                    history: [],
                    searchHistory: [],
                    settings: { skipSettings: {}, favorites: [], deletedHistory: {}, userConfig: null },
                    updatedAt: 0
                }, 200, { 'Cache-Control': 'no-store' });
            }

            return jsonResponse({
                enabled: true,
                configured: true,
                keyFingerprint,
                history: safeJsonParse(row.history_json, []),
                searchHistory: safeJsonParse(row.search_history_json, []),
                settings: safeJsonParse(row.settings_json, { skipSettings: {}, favorites: [], deletedHistory: {}, userConfig: null }),
                updatedAt: Number(row.updated_at) || 0
            }, 200, { 'Cache-Control': 'no-store' });
        }

        // POST: 流式限制大小后合并写入
        const { tooLarge, text: rawText } = await readBodyTextWithLimit(request, MAX_BODY_BYTES);
        if (tooLarge) {
            return jsonResponse({ error: '同步数据超出 512KB 上限' }, 413);
        }

        const body = safeJsonParse(rawText, null);
        if (!body || typeof body !== 'object') {
            return jsonResponse({ error: '无效的 JSON 请求体' }, 400);
        }

        const existing = await runWithTableEnsure(db, () =>
            db.prepare(
                'SELECT history_json, search_history_json, settings_json, updated_at FROM sync_profiles WHERE sync_key = ?'
            ).bind(storageKey).first()
        );

        const existingUpdatedAt = existing ? (Number(existing.updated_at) || 0) : 0;
        const existingHistory = existing ? safeJsonParse(existing.history_json, []) : [];
        const existingSearch = existing ? safeJsonParse(existing.search_history_json, []) : [];
        const existingSettings = existing ? safeJsonParse(existing.settings_json, { skipSettings: {} }) : { skipSettings: {} };

        const incomingHistory = Array.isArray(body.history) ? body.history : [];
        const incomingSearch = Array.isArray(body.searchHistory) ? body.searchHistory : [];
        const incomingSettings = (body.settings && typeof body.settings === 'object') ? body.settings : {};
        const clearedHistoryAt = Number(body.clearedHistoryAt) || 0;

        const mergedSettings = mergeSettings(existingSettings, incomingSettings);
        let mergedHistory;
        if (clearedHistoryAt > existingUpdatedAt && incomingHistory.length === 0) {
            mergedHistory = [];
        } else {
            mergedHistory = mergeViewingHistory(existingHistory, incomingHistory, mergedSettings.deletedHistory);
        }

        const mergedSearch = mergeSearchHistory(existingSearch, incomingSearch);
        const now = Date.now();

        await runWithTableEnsure(db, () =>
            db.prepare(
                `INSERT INTO sync_profiles (sync_key, history_json, search_history_json, settings_json, updated_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(sync_key) DO UPDATE SET
                   history_json = excluded.history_json,
                   search_history_json = excluded.search_history_json,
                   settings_json = excluded.settings_json,
                   updated_at = excluded.updated_at`
            ).bind(
                storageKey,
                JSON.stringify(mergedHistory),
                JSON.stringify(mergedSearch),
                JSON.stringify(mergedSettings),
                now
            ).run()
        );

        return jsonResponse({
            enabled: true,
            configured: true,
            keyFingerprint,
            history: mergedHistory,
            searchHistory: mergedSearch,
            settings: mergedSettings,
            updatedAt: now
        }, 200, { 'Cache-Control': 'no-store' });
    } catch (error) {
        return jsonResponse({
            enabled: false,
            error: `D1 同步异常: ${error.message || error}`
        }, 500, { 'Cache-Control': 'no-store' });
    }
}
