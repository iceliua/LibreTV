// functions/edge/sync.js
// Cloudflare D1 多端观看记录 / 搜索历史 / 跳过片头片尾设置同步

import { validateEdgeAuth, jsonResponse, corsPreflightResponse, sha256Hex } from '../../edge-lib/auth.js';

const MAX_BODY_BYTES = 512 * 1024; // 512KB
const MAX_HISTORY_ITEMS = 50;
const MAX_SEARCH_ITEMS = 10;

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

function mergeViewingHistory(existingArr, incomingArr) {
    const map = new Map();
    const ingest = (list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
            const key = getHistoryMergeKey(item);
            if (!key) continue;
            const prev = map.get(key);
            const ts = Number(item.timestamp) || 0;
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
    const baseSkip = (base.skipSettings && typeof base.skipSettings === 'object') ? base.skipSettings : {};
    const incSkip = (inc.skipSettings && typeof inc.skipSettings === 'object') ? inc.skipSettings : {};
    return {
        ...base,
        ...inc,
        skipSettings: {
            ...baseSkip,
            ...incSkip
        },
        favorites: mergeFavorites(base.favorites, inc.favorites)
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
        await db.prepare(CREATE_TABLE_SQL).run();

        if (request.method === 'GET') {
            const row = await db.prepare(
                'SELECT history_json, search_history_json, settings_json, updated_at FROM sync_profiles WHERE sync_key = ?'
            ).bind(storageKey).first();

            if (!row) {
                return jsonResponse({
                    enabled: true,
                    configured: true,
                    keyFingerprint,
                    history: [],
                    searchHistory: [],
                    settings: { skipSettings: {} },
                    updatedAt: 0
                }, 200, { 'Cache-Control': 'no-store' });
            }

            return jsonResponse({
                enabled: true,
                configured: true,
                keyFingerprint,
                history: safeJsonParse(row.history_json, []),
                searchHistory: safeJsonParse(row.search_history_json, []),
                settings: safeJsonParse(row.settings_json, { skipSettings: {} }),
                updatedAt: Number(row.updated_at) || 0
            }, 200, { 'Cache-Control': 'no-store' });
        }

        // POST: 合并并写入
        const rawText = await request.text();
        const byteLen = new TextEncoder().encode(rawText).byteLength;
        if (byteLen > MAX_BODY_BYTES) {
            return jsonResponse({ error: '同步数据超出 512KB 上限' }, 413);
        }

        const body = safeJsonParse(rawText, null);
        if (!body || typeof body !== 'object') {
            return jsonResponse({ error: '无效的 JSON 请求体' }, 400);
        }

        const existing = await db.prepare(
            'SELECT history_json, search_history_json, settings_json, updated_at FROM sync_profiles WHERE sync_key = ?'
        ).bind(storageKey).first();

        const existingUpdatedAt = existing ? (Number(existing.updated_at) || 0) : 0;
        const existingHistory = existing ? safeJsonParse(existing.history_json, []) : [];
        const existingSearch = existing ? safeJsonParse(existing.search_history_json, []) : [];
        const existingSettings = existing ? safeJsonParse(existing.settings_json, { skipSettings: {} }) : { skipSettings: {} };

        const incomingHistory = Array.isArray(body.history) ? body.history : [];
        const incomingSearch = Array.isArray(body.searchHistory) ? body.searchHistory : [];
        const incomingSettings = (body.settings && typeof body.settings === 'object') ? body.settings : {};
        const clearedHistoryAt = Number(body.clearedHistoryAt) || 0;

        let mergedHistory;
        if (clearedHistoryAt > existingUpdatedAt && incomingHistory.length === 0) {
            mergedHistory = [];
        } else {
            mergedHistory = mergeViewingHistory(existingHistory, incomingHistory);
        }

        const mergedSearch = mergeSearchHistory(existingSearch, incomingSearch);
        const mergedSettings = mergeSettings(existingSettings, incomingSettings);
        const now = Date.now();

        await db.prepare(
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
        ).run();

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
