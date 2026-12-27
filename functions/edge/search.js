// functions/edge/search.js
// 边缘单接口聚合搜索 + 别名匹配 + 相关性过滤 + 同片多源合并 + 边缘缓存

import { validateEdgeAuth, jsonResponse, corsPreflightResponse } from '../../edge-lib/auth.js';
import { BUILTIN_API_SITES, DEFAULT_EDGE_SOURCES } from '../../edge-lib/sites.js';
import { scoreSearchResult, groupSearchResults } from '../../edge-lib/search-core.js';

const SOURCE_TIMEOUT_MS = 6500;
const EDGE_CACHE_TTL = 300; // 5 分钟
const BANNED_CATEGORIES = [
    '伦理', '理论片', '三级', '福利', '里番', '门事件', '萝莉', '制服诱惑', '国产传媒',
    'cosplay', '黑丝', '无码', '有码', 'swag', '网红主播', '色情', '情色', '同性片',
    '成人', '限制级', '写真', '18+'
];

function hasChinese(str) {
    return /[\u4e00-\u9fff]/.test(str || '');
}

function buildVodSearchUrl(apiBase, params) {
    const u = new URL(apiBase);
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') {
            u.searchParams.set(k, String(v));
        }
    }
    return u.toString();
}

function createConcurrencyLimiter(maxConcurrent) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= maxConcurrent || queue.length === 0) return;
        const { fn, resolve, reject } = queue.shift();
        active++;
        Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
                active--;
                next();
            });
    };
    return (fn) => new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        next();
    });
}

async function fetchJsonSafe(targetUrl, runtimeCtx, timeoutMs = SOURCE_TIMEOUT_MS) {
    return runtimeCtx.runQueued(async () => {
        if (runtimeCtx.budget.remaining <= 0) return null;
        runtimeCtx.budget.remaining--;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const resp = await fetch(targetUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Accept': 'application/json'
                },
                redirect: 'follow',
                signal: controller.signal
            });
            if (!resp.ok) {
                try { await resp.body?.cancel(); } catch {}
                return null;
            }
            const text = await resp.text();
            if (!text) return null;
            try {
                return JSON.parse(text);
            } catch {
                return null;
            }
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
        }
    });
}

async function searchSingleSource(source, primaryQuery, upstreamQueries, scoreQueries, yellowFilter, runtimeCtx, totalSourceCount) {
    const started = Date.now();
    const seenIds = new Set();
    const collected = [];
    let ok = false;

    const queryList = upstreamQueries.slice(0, 2);

    for (let qi = 0; qi < queryList.length; qi++) {
        const q = queryList[qi];
        // 若主词已有 >= 3 条相关结果或子请求预算紧张，跳过别名二次查询
        if (qi > 0 && (collected.length >= 3 || runtimeCtx.budget.remaining < 4)) {
            break;
        }
        const params = { ac: 'videolist', wd: q };
        if (source.isCustom) params.filterAdult = yellowFilter ? '1' : '0';
        const page1Url = buildVodSearchUrl(source.api, params);
        const data = await fetchJsonSafe(page1Url, runtimeCtx);
        if (!data || !Array.isArray(data.list)) continue;
        ok = true;

        const processPage = (list) => {
            let addedRelevant = 0;
            for (const item of list) {
                const vodId = item && item.vod_id != null ? String(item.vod_id) : '';
                if (!vodId || seenIds.has(vodId)) continue;
                const score = scoreSearchResult(item, scoreQueries);
                if (score <= 0) continue;
                seenIds.add(vodId);
                addedRelevant++;
                collected.push({
                    vod_id: vodId,
                    vod_name: item.vod_name || '',
                    vod_sub: item.vod_sub || '',
                    vod_pic: item.vod_pic || '',
                    vod_year: item.vod_year || '',
                    type_name: item.type_name || '',
                    vod_remarks: item.vod_remarks || '',
                    vod_actor: item.vod_actor || '',
                    vod_director: item.vod_director || '',
                    _relevanceScore: score,
                    source_code: source.code,
                    source_name: source.name,
                    api_url: source.isCustom ? source.api : undefined
                });
            }
            return addedRelevant;
        };

        const relevantOnPage1 = processPage(data.list);
        const pageCount = parseInt(data.pagecount, 10) || 1;
        // 防垃圾抓取保护 + 子请求预算保护：仅源数 <= 10 且预算充足时拉第 2 页
        if (pageCount > 1 && pageCount <= 20 && relevantOnPage1 > 0 && totalSourceCount <= 10 && runtimeCtx.budget.remaining >= 8) {
            const page2Url = buildVodSearchUrl(source.api, { ...params, pg: 2 });
            const page2Data = await fetchJsonSafe(page2Url, runtimeCtx);
            if (page2Data && Array.isArray(page2Data.list)) {
                processPage(page2Data.list);
            }
        }
    }

    return {
        stat: {
            code: source.code,
            name: source.name,
            ok,
            count: collected.length,
            ms: Date.now() - started
        },
        items: collected
    };
}

export async function onRequest(context) {
    const { request, env = {} } = context;

    if (request.method === 'OPTIONS') {
        return corsPreflightResponse();
    }

    if (request.method !== 'GET') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const isAuthed = await validateEdgeAuth(request, env);
    if (!isAuthed) {
        return jsonResponse({
            success: false,
            error: '代理访问未授权：请检查密码配置或鉴权参数'
        }, 401);
    }

    const url = new URL(request.url);
    const query = (url.searchParams.get('q') || '').trim();
    if (!query) {
        return jsonResponse({ error: '缺少搜索关键词 q' }, 400);
    }

    const aliasesParam = (url.searchParams.get('aliases') || '').trim();
    const aliases = aliasesParam
        ? aliasesParam.split(',').map(s => s.trim()).filter(Boolean).slice(0, 3)
        : [];
    const yellowFilter = url.searchParams.get('yellowFilter') !== 'false';

    // 解析内置源列表：仅当内置源和自定义源都未传时才回退默认内置源
    const customParam = url.searchParams.get('custom');
    const sourcesParam = (url.searchParams.get('sources') || '').trim();
    const requestedCodes = sourcesParam
        ? sourcesParam.split(',').map(s => s.trim()).filter(Boolean)
        : (customParam ? [] : [...DEFAULT_EDGE_SOURCES]);

    const resolvedSources = [];
    const addedCodes = new Set();
    for (const code of requestedCodes) {
        if (addedCodes.has(code) || !BUILTIN_API_SITES[code]) continue;
        addedCodes.add(code);
        resolvedSources.push({
            code,
            name: BUILTIN_API_SITES[code].name,
            api: BUILTIN_API_SITES[code].api,
            isCustom: false
        });
    }

    // 解析自定义源（可选，最多 15 个）
    if (customParam) {
        try {
            const customArr = JSON.parse(customParam);
            if (Array.isArray(customArr)) {
                for (const c of customArr.slice(0, 15)) {
                    if (!c || !c.url || !/^https?:\/\//i.test(c.url)) continue;
                    const code = String(c.id || `custom_${resolvedSources.length}`);
                    if (addedCodes.has(code)) continue;
                    addedCodes.add(code);
                    resolvedSources.push({
                        code,
                        name: String(c.name || '自定义源'),
                        api: String(c.url).replace(/\/+$/, ''),
                        isCustom: true
                    });
                }
            }
        } catch {
            // 忽略无效 JSON
        }
    }

    if (resolvedSources.length === 0) {
        return jsonResponse({ error: '没有有效的视频源' }, 400);
    }

    // 规范化边缘缓存 key（剥离临时 auth / t 参数）
    const cacheUrl = new URL(url.origin + url.pathname);
    cacheUrl.searchParams.set('q', query);
    cacheUrl.searchParams.set('sources', resolvedSources.map(s => s.code).sort().join(','));
    if (aliases.length > 0) cacheUrl.searchParams.set('aliases', aliases.join(','));
    if (customParam) cacheUrl.searchParams.set('custom', customParam);
    cacheUrl.searchParams.set('yellowFilter', String(yellowFilter));

    const edgeCache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    const edgeCacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

    if (edgeCache) {
        try {
            const cachedResp = await edgeCache.match(edgeCacheKey);
            if (cachedResp) {
                const headers = new Headers(cachedResp.headers);
                headers.set('X-Cache', 'HIT');
                return new Response(cachedResp.body, {
                    status: cachedResp.status,
                    headers
                });
            }
        } catch {
            // 缓存读取失败继续走实时查询
        }
    }

    const scoreQueries = [query, ...aliases];
    const chineseAlias = aliases.find(a => hasChinese(a) && a.toLowerCase() !== query.toLowerCase());
    let upstreamQueries;
    if (!hasChinese(query) && chineseAlias) {
        upstreamQueries = [chineseAlias, query];
    } else if (aliases.length > 0 && aliases[0].toLowerCase() !== query.toLowerCase()) {
        upstreamQueries = [query, aliases[0]];
    } else {
        upstreamQueries = [query];
    }

    const runtimeCtx = {
        runQueued: createConcurrencyLimiter(6),
        budget: { remaining: 45 }
    };

    const startedAt = Date.now();
    const outcomes = await Promise.all(
        resolvedSources.map(src => searchSingleSource(src, query, upstreamQueries, scoreQueries, yellowFilter, runtimeCtx, resolvedSources.length))
    );

    let allItems = [];
    const sourceStats = [];
    for (const outcome of outcomes) {
        sourceStats.push(outcome.stat);
        if (outcome.items.length > 0) {
            allItems = allItems.concat(outcome.items);
        }
    }

    if (yellowFilter) {
        allItems = allItems.filter(item => {
            const typeName = String(item.type_name || '').toLowerCase();
            if (!typeName) return true;
            if (BANNED_CATEGORIES.some(kw => typeName.includes(kw))) return false;
            return !/\bav\b/i.test(typeName);
        });
    }

    const groups = groupSearchResults(allItems);
    const payload = {
        query,
        aliases,
        tookMs: Date.now() - startedAt,
        cached: false,
        sourceStats,
        totalItems: allItems.length,
        groups
    };

    const response = jsonResponse(payload, 200, {
        'Cache-Control': `public, max-age=${EDGE_CACHE_TTL}`,
        'X-Cache': 'MISS'
    });

    if (edgeCache && groups.length > 0) {
        try {
            const cachedCopy = jsonResponse({ ...payload, cached: true }, 200, {
                'Cache-Control': `public, max-age=${EDGE_CACHE_TTL}`
            });
            const p = edgeCache.put(edgeCacheKey, cachedCopy);
            if (typeof context.waitUntil === 'function') context.waitUntil(p);
        } catch {
            // 忽略缓存写入错误
        }
    }

    return response;
}
