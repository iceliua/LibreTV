// functions/edge/suggest.js
// 智能搜索联想：有 TMDB_TOKEN / TMDB_API_KEY 时走 TMDB，零配置默认走豆瓣联想

import { validateEdgeAuth, jsonResponse, corsPreflightResponse } from '../../edge-lib/auth.js';

const SUGGEST_TIMEOUT_MS = 4000;
const SUGGEST_CACHE_TTL = 3600; // 1 小时

async function fetchWithTimeout(targetUrl, options = {}, timeoutMs = SUGGEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const resp = await fetch(targetUrl, { ...options, signal: controller.signal });
    return { resp, clear: () => clearTimeout(timer) };
}

async function queryTmdb(query, env) {
    const params = new URLSearchParams({
        language: 'zh-CN',
        include_adult: 'false',
        query
    });
    const headers = { 'Accept': 'application/json' };
    if (env.TMDB_TOKEN) {
        headers['Authorization'] = `Bearer ${env.TMDB_TOKEN}`;
    } else if (env.TMDB_API_KEY) {
        params.set('api_key', env.TMDB_API_KEY);
    } else {
        return null;
    }

    const { resp, clear } = await fetchWithTimeout(
        `https://api.themoviedb.org/3/search/multi?${params.toString()}`,
        { headers }
    );
    try {
        if (!resp.ok) {
            try { await resp.body?.cancel(); } catch {}
            return null;
        }
        const data = await resp.json();
        const raw = Array.isArray(data.results) ? data.results : [];

        const items = [];
        for (const r of raw) {
            if (r.media_type !== 'movie' && r.media_type !== 'tv') continue;
            const title = r.title || r.name || '';
            if (!title) continue;
            const originalTitle = r.original_title || r.original_name || '';
            const dateStr = r.release_date || r.first_air_date || '';
            const year = dateStr ? dateStr.slice(0, 4) : '';
            const aliases = [];
            if (originalTitle && originalTitle.toLowerCase() !== title.toLowerCase()) {
                aliases.push(originalTitle);
            }
            items.push({
                title,
                originalTitle: originalTitle !== title ? originalTitle : '',
                year,
                type: r.media_type === 'tv' ? '剧集' : '电影',
                rating: r.vote_average ? Number(r.vote_average).toFixed(1) : '',
                poster: r.poster_path ? `https://image.tmdb.org/t/p/w185${r.poster_path}` : '',
                overview: r.overview ? String(r.overview).slice(0, 80) : '',
                aliases
            });
            if (items.length >= 8) break;
        }
        return items;
    } finally {
        clear();
    }
}

async function queryDoubanSuggest(query) {
    const { resp, clear } = await fetchWithTimeout(
        `https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(query)}`,
        {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Referer': 'https://movie.douban.com/',
                'Accept': 'application/json'
            }
        }
    );
    try {
        if (!resp.ok) {
            try { await resp.body?.cancel(); } catch {}
            return [];
        }
        const raw = await resp.json();
        if (!Array.isArray(raw)) return [];

        const items = [];
        for (const r of raw) {
            if (!r || !r.title) continue;
            if (r.type && r.type !== 'movie' && r.type !== 'tv') continue;
            const title = String(r.title).trim();
            const originalTitle = r.sub_title ? String(r.sub_title).trim() : '';
            const aliases = [];
            if (originalTitle && originalTitle.toLowerCase() !== title.toLowerCase()) {
                aliases.push(originalTitle);
            }
            const img = r.img && /^https?:\/\//i.test(r.img) ? `/proxy/${encodeURIComponent(r.img)}` : '';
            items.push({
                title,
                originalTitle: originalTitle !== title ? originalTitle : '',
                year: r.year ? String(r.year) : '',
                type: r.type === 'tv' || r.episode ? '剧集' : '电影',
                rating: '',
                poster: img,
                overview: '',
                aliases
            });
            if (items.length >= 8) break;
        }
        return items;
    } finally {
        clear();
    }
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
    const query = (url.searchParams.get('q') || '').trim().slice(0, 60);
    if (!query) {
        return jsonResponse({ engine: 'none', query: '', items: [] });
    }

    const hasTmdb = Boolean(env.TMDB_TOKEN || env.TMDB_API_KEY);
    const cacheUrl = new URL(url.origin + url.pathname);
    cacheUrl.searchParams.set('q', query.toLowerCase());
    cacheUrl.searchParams.set('e', hasTmdb ? 'tmdb' : 'douban');

    const edgeCache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    const edgeCacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

    if (edgeCache) {
        try {
            const cachedResp = await edgeCache.match(edgeCacheKey);
            if (cachedResp) {
                return cachedResp;
            }
        } catch {
            // 忽略缓存读取异常
        }
    }

    let engine = 'douban';
    let items = [];

    try {
        if (hasTmdb) {
            const tmdbItems = await queryTmdb(query, env);
            if (tmdbItems && tmdbItems.length > 0) {
                engine = 'tmdb';
                items = tmdbItems;
            }
        }
        if (items.length === 0) {
            engine = 'douban';
            items = await queryDoubanSuggest(query);
        }
    } catch {
        items = [];
    }

    const response = jsonResponse({ engine, query, items }, 200, {
        'Cache-Control': items.length > 0 ? `public, max-age=${SUGGEST_CACHE_TTL}` : 'no-store'
    });

    if (edgeCache && items.length > 0) {
        try {
            const p = edgeCache.put(edgeCacheKey, response.clone());
            if (typeof context.waitUntil === 'function') context.waitUntil(p);
        } catch {
            // 忽略缓存写入异常
        }
    }

    return response;
}
