// functions/edge/probe.js
// 边缘播放源探测：检测 .m3u8 可用性、CORS 状态、清晰度与延迟并排序

import { validateEdgeAuth, jsonResponse, corsPreflightResponse } from '../../edge-lib/auth.js';

const PROBE_TIMEOUT_MS = 3500;
const MAX_CANDIDATES = 8;

function parseResolutionLabel(m3u8Text) {
    let maxHeight = 0;
    const regex = /RESOLUTION=\d+x(\d+)/gi;
    let match;
    while ((match = regex.exec(m3u8Text)) !== null) {
        const h = parseInt(match[1], 10);
        if (!isNaN(h) && h > maxHeight) {
            maxHeight = h;
        }
    }
    if (maxHeight >= 2160) return { label: '4K', rank: 4, height: maxHeight };
    if (maxHeight >= 1080) return { label: '1080P', rank: 3, height: maxHeight };
    if (maxHeight >= 720) return { label: '720P', rank: 2, height: maxHeight };
    if (maxHeight > 0) return { label: 'SD', rank: 1, height: maxHeight };
    return { label: '', rank: 0, height: 0 };
}

async function probeCandidate(candidate) {
    const targetUrl = String(candidate?.url || '').trim();
    const base = {
        source_code: candidate?.source_code || '',
        source_name: candidate?.source_name || '',
        vod_id: candidate?.vod_id != null ? String(candidate.vod_id) : '',
        url: targetUrl,
        ok: false,
        corsOk: false,
        resolution: '',
        resolutionRank: 0,
        ms: -1,
        error: ''
    };

    if (!/^https?:\/\//i.test(targetUrl)) {
        return { ...base, error: '无效链接' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const started = Date.now();

    try {
        const resp = await fetch(targetUrl, {
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            redirect: 'follow',
            signal: controller.signal
        });
        const ms = Date.now() - started;
        clearTimeout(timer);

        if (!resp.ok) {
            return { ...base, ms, error: `HTTP ${resp.status}` };
        }

        const allowOrigin = resp.headers.get('access-control-allow-origin') || '';
        const corsOk = Boolean(allowOrigin && (allowOrigin === '*' || allowOrigin.length > 0));
        const text = await resp.text();
        const trimmed = (text || '').trim();

        if (!trimmed.startsWith('#EXTM3U')) {
            return { ...base, ms, corsOk, error: '非 M3U8' };
        }

        const res = parseResolutionLabel(trimmed);
        return {
            ...base,
            ok: true,
            corsOk,
            resolution: res.label,
            resolutionRank: res.rank,
            ms,
            error: ''
        };
    } catch (err) {
        clearTimeout(timer);
        return {
            ...base,
            ms: Date.now() - started,
            error: err && err.name === 'AbortError' ? '超时' : '连接失败'
        };
    }
}

export async function onRequest(context) {
    const { request, env = {} } = context;

    if (request.method === 'OPTIONS') {
        return corsPreflightResponse();
    }

    if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const isAuthed = await validateEdgeAuth(request, env);
    if (!isAuthed) {
        return jsonResponse({
            success: false,
            error: '代理访问未授权：请检查密码配置或鉴权参数'
        }, 401);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse({ error: '无效的 JSON 请求体' }, 400);
    }

    const candidates = Array.isArray(body?.candidates)
        ? body.candidates.slice(0, MAX_CANDIDATES)
        : [];

    if (candidates.length === 0) {
        return jsonResponse({ results: [] });
    }

    const results = await Promise.all(candidates.map(probeCandidate));

    results.sort((a, b) => {
        if (a.ok !== b.ok) return a.ok ? -1 : 1;
        if (a.corsOk !== b.corsOk) return a.corsOk ? -1 : 1;
        if (b.resolutionRank !== a.resolutionRank) return b.resolutionRank - a.resolutionRank;
        const msA = a.ms >= 0 ? a.ms : 999999;
        const msB = b.ms >= 0 ? b.ms : 999999;
        return msA - msB;
    });

    return jsonResponse({ results }, 200, {
        'Cache-Control': 'no-store'
    });
}
