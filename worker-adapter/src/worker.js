// worker-adapter/src/worker.js
// LibreTV 通用多适配器 Cloudflare Worker（零依赖单文件版）
// 支持：MacCMS JSON 清洗优选 / MacCMS XML 转 JSON / 自定义 JSON 字段映射 / 多源聚合 / 签名 M3U8 播放反代
// 可直接粘贴到 Cloudflare Workers 网页编辑器，或通过 wrangler deploy 部署。

const VERSION = '1.0.0';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DEFAULT_STREAM_TTL_SEC = 6 * 3600;
const MAX_REDIRECT_HOPS = 5;
const SAFE_PLAIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ADULT_CATEGORY_KEYWORDS = [
    '伦理', '理论片', '三级', '福利', '色情', '情色', '成人', '里番',
    '无码', '有码', '门事件', '萝莉', '制服诱惑', '黑丝', '国产传媒',
    '网红主播', 'swag', '同性片', '限制级', '写真', '禁片', '18+',
    'av女优', '中文字幕av'
];

function isAdultContentItem(item) {
    if (!item || typeof item !== 'object') return false;
    const typeName = String(item.type_name || '').toLowerCase().trim();
    if (!typeName) return false;
    if (ADULT_CATEGORY_KEYWORDS.some(kw => typeName.includes(kw))) return true;
    return /\bav\b/i.test(typeName);
}

function parseBoolParam(raw) {
    if (raw === null || raw === undefined) return null;
    const v = String(raw).trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
    return null;
}

let ephemeralStreamSecret = '';

// ============================================================
// 基础工具与安全函数
// ============================================================

function clampInt(raw, fallback, min, max) {
    const n = parseInt(String(raw ?? ''), 10);
    if (Number.isNaN(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function getCorsHeaders() {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Max-Age': '86400'
    };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
    const headers = new Headers(getCorsHeaders());
    headers.set('Content-Type', 'application/json; charset=utf-8');
    for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null) headers.set(k, String(v));
    }
    return new Response(JSON.stringify(data), { status, headers });
}

function normalizeIncomingUrl(rawUrl) {
    const firstQ = rawUrl.indexOf('?');
    if (firstQ === -1) return new URL(rawUrl);
    const secondQ = rawUrl.indexOf('?', firstQ + 1);
    if (secondQ === -1) return new URL(rawUrl);
    // 兼容用户误将带 ?token=... 的地址填入 LibreTV 后产生的双问号 URL
    const fixed = rawUrl.slice(0, firstQ + 1) + rawUrl.slice(firstQ + 1).replace(/\?/g, '&');
    return new URL(fixed);
}

function timingSafeEqualStr(a, b) {
    const enc = new TextEncoder();
    const ba = enc.encode(String(a ?? ''));
    const bb = enc.encode(String(b ?? ''));
    const len = Math.max(ba.length, bb.length);
    let diff = ba.length ^ bb.length;
    for (let i = 0; i < len; i++) {
        diff |= (ba[i] || 0) ^ (bb[i] || 0);
    }
    return diff === 0;
}

function bytesToBase64Url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
    const b64 = String(str).replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const bin = atob(b64 + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

function getStreamSecret(config) {
    if (config.streamSecret) return config.streamSecret;
    if (!ephemeralStreamSecret) {
        const rand = new Uint8Array(32);
        crypto.getRandomValues(rand);
        ephemeralStreamSecret = bytesToBase64Url(rand);
        console.warn('[libretv-api-adapter] STREAM_SECRET / AUTH_TOKEN 未配置，已生成临时随机签名密钥（多节点或重启后会失效）');
    }
    return ephemeralStreamSecret;
}

async function hmacSignHex(secret, message) {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        'raw',
        enc.encode(String(secret)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(String(message)));
    const bytes = new Uint8Array(sigBuf);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

// ============================================================
// 安全 vod_id 编解码（严格满足 LibreTV /^[\w-]+$/ 校验）
// ============================================================

export function encodeSafeId(rawId) {
    const str = String(rawId ?? '').trim();
    if (!str) return '';
    if (SAFE_PLAIN_ID_RE.test(str) && !str.startsWith('b64_') && !str.startsWith('agg_')) {
        return str;
    }
    return 'b64_' + bytesToBase64Url(new TextEncoder().encode(str));
}

export function decodeSafeId(safeId) {
    const str = String(safeId ?? '').trim();
    if (!str) return '';
    if (!str.startsWith('b64_')) return str;
    try {
        return new TextDecoder().decode(base64UrlToBytes(str.slice(4)));
    } catch {
        return str;
    }
}

function encodeAggregateId(sourceKey, rawOrSafeId) {
    const safeChild = encodeSafeId(rawOrSafeId);
    const safeKey = String(sourceKey).replace(/[^A-Za-z0-9-]/g, (ch) => ch === '_' ? '_' : '');
    if (!safeKey || safeKey !== sourceKey || safeKey.includes('__')) {
        return `agg_k_${bytesToBase64Url(new TextEncoder().encode(sourceKey))}__${safeChild}`;
    }
    return `agg_${safeKey}__${safeChild}`;
}

function decodeAggregateId(aggId, knownSourceKeys = []) {
    const str = String(aggId ?? '').trim();
    if (!str.startsWith('agg_')) return null;

    if (str.startsWith('agg_k_')) {
        const sep = str.indexOf('__', 6);
        if (sep === -1) return null;
        try {
            const sourceKey = new TextDecoder().decode(base64UrlToBytes(str.slice(6, sep)));
            const childSafeId = str.slice(sep + 2);
            return { sourceKey, childSafeId };
        } catch {
            return null;
        }
    }

    const rest = str.slice(4);
    // 优先匹配已知源键，避免 sourceKey 本身包含下划线时误切分
    const sortedKeys = [...knownSourceKeys].sort((a, b) => b.length - a.length);
    for (const key of sortedKeys) {
        const prefix = `${key}__`;
        if (rest.startsWith(prefix)) {
            return { sourceKey: key, childSafeId: rest.slice(prefix.length) };
        }
    }
    const sep = rest.indexOf('__');
    if (sep <= 0) return null;
    return { sourceKey: rest.slice(0, sep), childSafeId: rest.slice(sep + 2) };
}

// ============================================================
// SSRF 防护（用于 /stream 播放反代）
// ============================================================

function parseIpv4(host) {
    const parts = host.split('.');
    if (parts.length !== 4) return null;
    const nums = [];
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const n = Number(p);
        if (n < 0 || n > 255) return null;
        nums.push(n);
    }
    return nums;
}

function isPrivateIpv4(octets) {
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / Reserved
    return false;
}

export function isBlockedTargetUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return true;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return true;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;

    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === 'metadata.google.internal'
    ) {
        return true;
    }

    // 拒绝纯十进制整数或十六进制 IPv4 字面量（防绕过）
    if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
        return true;
    }

    const ipv4 = parseIpv4(host);
    if (ipv4 && isPrivateIpv4(ipv4)) {
        return true;
    }

    // IPv6 检查
    if (host.includes(':')) {
        if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
        if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true;
        if (host.startsWith('fc') || host.startsWith('fd')) return true;
        if (host.startsWith('::ffff:')) {
            const mapped = host.slice(7);
            const mappedV4 = parseIpv4(mapped);
            if (mappedV4 && isPrivateIpv4(mappedV4)) return true;
            // 处理 ::ffff:7f00:0001 形式
            const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
            if (hexMatch) {
                const hi = parseInt(hexMatch[1], 16);
                const lo = parseInt(hexMatch[2], 16);
                const octets = [(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255];
                if (isPrivateIpv4(octets)) return true;
            }
        }
    }

    return false;
}

// ============================================================
// 配置加载与路由鉴权
// ============================================================

function loadConfig(env = {}) {
    const sources = {};
    if (env.UPSTREAMS_JSON) {
        try {
            const parsed = JSON.parse(String(env.UPSTREAMS_JSON));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                for (const [k, v] of Object.entries(parsed)) {
                    if (v && typeof v === 'object') {
                        sources[k] = {
                            key: k,
                            name: String(v.name || k),
                            type: String(v.type || 'auto').toLowerCase(),
                            ...v
                        };
                    }
                }
            }
        } catch (err) {
            console.error('[libretv-api-adapter] UPSTREAMS_JSON 解析失败:', err?.message || err);
        }
    }

    const singleUrl = String(env.UPSTREAM_URL || '').trim();
    if (singleUrl && !sources.default) {
        sources.default = {
            key: 'default',
            name: String(env.UPSTREAM_NAME || 'Default'),
            type: String(env.UPSTREAM_TYPE || 'auto').toLowerCase(),
            url: singleUrl,
            referer: String(env.UPSTREAM_REFERER || '').trim(),
            proxyStream: String(env.PROXY_PLAY_URLS || '').toLowerCase() === 'true'
        };
    }

    const authToken = String(env.AUTH_TOKEN || '').trim();
    const streamSecret = String(env.STREAM_SECRET || authToken || '').trim();

    return {
        sources,
        cacheTtl: clampInt(env.CACHE_TTL, 300, 0, 3600),
        timeoutMs: clampInt(env.TIMEOUT_MS, 3800, 1000, 12000),
        authToken,
        streamSecret,
        globalProxyStream: String(env.PROXY_PLAY_URLS || '').toLowerCase() === 'true',
        streamTtlSec: clampInt(env.STREAM_TTL_SEC, DEFAULT_STREAM_TTL_SEC, 60, 86400),
        filterAdult: String(env.FILTER_ADULT || '').toLowerCase() !== 'false',
        lockFilterAdult: String(env.LOCK_FILTER_ADULT || '').toLowerCase() === 'true'
    };
}

function parseRoute(pathname) {
    let cleanPath = pathname.replace(/\/+$/, '') || '/';
    let pathToken = '';
    let filterMode = null; // 'clean' | 'raw' | null

    const tokenMatch = cleanPath.match(/^\/t\/([^/]+)(\/.*)?$/);
    if (tokenMatch) {
        try {
            pathToken = decodeURIComponent(tokenMatch[1]);
        } catch {
            pathToken = tokenMatch[1];
        }
        cleanPath = tokenMatch[2] || '/';
    }

    const filterMatch = cleanPath.match(/^\/(clean|raw)(\/.*)?$/i);
    if (filterMatch) {
        filterMode = filterMatch[1].toLowerCase();
        cleanPath = filterMatch[2] || '/';
    }

    if (cleanPath === '/' || cleanPath === '/health') {
        return { kind: 'health', pathToken, filterMode };
    }
    if (cleanPath === '/stream') {
        return { kind: 'stream', pathToken, filterMode };
    }
    if (cleanPath === '/api' || cleanPath === '/api.php/provide/vod') {
        return { kind: 'api', sourceKey: 'default', pathToken, filterMode };
    }

    const srcMatch = cleanPath.match(/^\/s\/([^/]+)(?:\/api\.php\/provide\/vod|\/api)?$/);
    if (srcMatch) {
        let sourceKey = srcMatch[1];
        try {
            sourceKey = decodeURIComponent(srcMatch[1]);
        } catch {}
        return { kind: 'api', sourceKey, pathToken, filterMode };
    }

    return { kind: 'notfound', pathToken, filterMode };
}

function resolveEffectiveFilterAdult(route, url, config) {
    if (config.lockFilterAdult) return true;
    if (route.filterMode === 'clean') return true;
    if (route.filterMode === 'raw') return false;
    const paramOverride =
        parseBoolParam(url.searchParams.get('filterAdult')) ??
        parseBoolParam(url.searchParams.get('yellowFilter'));
    if (paramOverride !== null) return paramOverride;
    return Boolean(config.filterAdult);
}

function isAuthorized(request, url, route, config) {
    if (!config.authToken) return true;
    const provided =
        route.pathToken ||
        request.headers.get('X-Adapter-Token') ||
        url.searchParams.get('token') ||
        '';
    if (!provided) return false;
    return timingSafeEqualStr(provided, config.authToken);
}

// ============================================================
// 网络请求与 HTML/XML 文本工具
// ============================================================

function stripHtml(input) {
    return String(input ?? '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .trim();
}

function decodeXmlEntities(str) {
    return String(str ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, ent) => {
        switch (ent) {
            case 'amp': return '&';
            case 'lt': return '<';
            case 'gt': return '>';
            case 'quot': return '"';
            case 'apos': return "'";
            default:
                if (ent.startsWith('#x')) {
                    const code = parseInt(ent.slice(2), 16);
                    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
                }
                if (ent.startsWith('#')) {
                    const code = parseInt(ent.slice(1), 10);
                    return Number.isFinite(code) ? String.fromCodePoint(code) : '';
                }
                return '';
        }
    });
}

function normalizeUrl(raw) {
    let s = String(raw ?? '').trim();
    if (!s) return '';
    if (s.startsWith('//')) s = 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    return '';
}

function buildUpstreamHeaders(source, extra = {}) {
    const headers = new Headers();
    headers.set('User-Agent', DEFAULT_UA);
    headers.set('Accept', 'application/json, application/xml, text/xml, */*');
    if (source?.referer) {
        headers.set('Referer', source.referer);
    }
    if (source?.headers && typeof source.headers === 'object') {
        for (const [k, v] of Object.entries(source.headers)) {
            if (v !== undefined && v !== null) headers.set(k, String(v));
        }
    }
    for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) headers.set(k, String(v));
    }
    return headers;
}

async function fetchWithTimeout(targetUrl, options = {}, timeoutMs = 3800) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(targetUrl, {
            ...options,
            signal: controller.signal
        });
    } finally {
        clearTimeout(timer);
    }
}

function getByPath(obj, pathStr) {
    if (!obj || !pathStr) return undefined;
    const parts = String(pathStr).split('.').filter(Boolean);
    let cur = obj;
    for (const part of parts) {
        if (cur === null || cur === undefined) return undefined;
        cur = cur[part];
    }
    return cur;
}

function applyTemplate(template, vars = {}) {
    return String(template || '').replace(/\{(\w+)\}/g, (_, key) => {
        const val = vars[key];
        return val !== undefined && val !== null ? encodeURIComponent(String(val)) : '';
    });
}

// ============================================================
// 播放线路归一化与 M3U8 优选（确保 playSources[0] 最优可播）
// ============================================================

function parseMacCmsEpisodeList(rawList) {
    const episodes = [];
    const items = String(rawList ?? '').split('#');
    for (let i = 0; i < items.length; i++) {
        const seg = items[i].trim();
        if (!seg) continue;
        let name = '';
        let url = '';
        const dollarIdx = seg.indexOf('$');
        if (dollarIdx !== -1) {
            name = seg.slice(0, dollarIdx).trim();
            url = seg.slice(dollarIdx + 1).trim();
        } else {
            url = seg;
        }
        // 丢弃部分站点的尾巴说明括号
        if (url.includes('(') && /\.m3u8/i.test(url)) {
            url = url.slice(0, url.indexOf('(')).trim();
        }
        const norm = normalizeUrl(url);
        if (!norm) continue;
        episodes.push({
            name: name || `第${episodes.length + 1}集`,
            url: norm
        });
    }
    return episodes;
}

function scorePlayLine(line) {
    const from = String(line.from || '').toLowerCase();
    const eps = line.episodes || [];
    if (eps.length === 0) return -10000;

    let m3u8Count = 0;
    let videoCount = 0;
    let embedCount = 0;
    let httpsCount = 0;

    for (const ep of eps) {
        const u = String(ep.url || '').toLowerCase();
        const pathOnly = u.split('#')[0].split('?')[0];
        if (u.includes('.m3u8')) {
            m3u8Count++;
        } else if (/\.(mp4|flv|mkv|webm|mov)$/.test(pathOnly)) {
            videoCount++;
        } else if (/\.(html?|php|aspx?)$/.test(pathOnly) || /\/(?:share|player|embed|jx)\//.test(pathOnly)) {
            embedCount++;
        }
        if (u.startsWith('https://')) httpsCount++;
    }

    let score = 0;
    if (m3u8Count > 0) score += 1000 * (m3u8Count / eps.length);
    else if (videoCount > 0) score += 500 * (videoCount / eps.length);
    if (embedCount > 0) score -= 500 * (embedCount / eps.length);
    if (from.includes('m3u8')) score += 150;
    if (from.includes('mp4')) score += 80;
    score += Math.min(50, eps.length);
    score += Math.round((httpsCount / eps.length) * 15);
    return score;
}

async function signStreamUrl(rawUrl, sourceKey, ctx) {
    if (!ctx || !ctx.shouldProxy) return rawUrl;
    const secret = getStreamSecret(ctx.config);
    const exp = Math.floor(Date.now() / 1000) + ctx.config.streamTtlSec;
    const payload = `${rawUrl}|${sourceKey}|${exp}`;
    const sig = await hmacSignHex(secret, payload);
    return `${ctx.origin}/stream?u=${encodeURIComponent(rawUrl)}&src=${encodeURIComponent(sourceKey)}&exp=${exp}&sig=${sig}`;
}

async function normalizePlayLines(input, sourceKey, ctx) {
    let lines = [];

    if (Array.isArray(input)) {
        lines = input.map((l, idx) => ({
            from: String(l?.from || `line${idx + 1}`).trim() || `line${idx + 1}`,
            episodes: Array.isArray(l?.episodes)
                ? l.episodes
                    .map((ep, epIdx) => ({
                        name: String(ep?.name || `第${epIdx + 1}集`).trim() || `第${epIdx + 1}集`,
                        url: normalizeUrl(ep?.url)
                    }))
                    .filter(ep => ep.url)
                : []
        })).filter(l => l.episodes.length > 0);
    } else if (input && typeof input === 'object') {
        const fromArr = String(input.playFrom ?? '').split('$$$');
        const urlArr = String(input.playUrl ?? '').split('$$$');
        const count = Math.max(fromArr.length, urlArr.length);
        for (let i = 0; i < count; i++) {
            const episodes = parseMacCmsEpisodeList(urlArr[i] || '');
            if (episodes.length === 0) continue;
            const from = (fromArr[i] || '').trim() || `line${i + 1}`;
            lines.push({ from, episodes });
        }
    }

    if (lines.length === 0) {
        return { vod_play_from: '', vod_play_url: '' };
    }

    // 评分排序，确保最优直链线路排在第一位（LibreTV 仅读取 playSources[0]）
    lines.sort((a, b) => scorePlayLine(b) - scorePlayLine(a));

    const playFromParts = [];
    const playUrlParts = [];

    for (const line of lines) {
        playFromParts.push(line.from);
        const epStrings = [];
        for (const ep of line.episodes) {
            const finalUrl = await signStreamUrl(ep.url, sourceKey, ctx);
            const cleanName = String(ep.name).replace(/[$#]/g, ' ').trim() || `第${epStrings.length + 1}集`;
            epStrings.push(`${cleanName}$${finalUrl}`);
        }
        playUrlParts.push(epStrings.join('#'));
    }

    return {
        vod_play_from: playFromParts.join('$$$'),
        vod_play_url: playUrlParts.join('$$$')
    };
}

async function buildStandardItem(raw, sourceKey, ctx) {
    const rawId = raw.id ?? raw.vod_id ?? '';
    const vod_id = encodeSafeId(rawId);
    if (!vod_id) return null;

    const play = await normalizePlayLines(
        raw.lines ?? { playFrom: raw.playFrom ?? raw.vod_play_from, playUrl: raw.playUrl ?? raw.vod_play_url },
        sourceKey,
        ctx
    );

    return {
        vod_id,
        vod_name: String(raw.name ?? raw.vod_name ?? '').trim(),
        vod_sub: String(raw.sub ?? raw.vod_sub ?? '').trim(),
        vod_pic: normalizeUrl(raw.pic ?? raw.vod_pic ?? ''),
        vod_year: String(raw.year ?? raw.vod_year ?? '').trim(),
        type_name: String(raw.type ?? raw.type_name ?? '').trim(),
        vod_remarks: String(raw.remarks ?? raw.vod_remarks ?? '').trim(),
        vod_area: String(raw.area ?? raw.vod_area ?? '').trim(),
        vod_director: String(raw.director ?? raw.vod_director ?? '').trim(),
        vod_actor: String(raw.actor ?? raw.vod_actor ?? '').trim(),
        vod_content: stripHtml(raw.content ?? raw.vod_content ?? ''),
        vod_play_from: play.vod_play_from,
        vod_play_url: play.vod_play_url
    };
}

function buildMacCmsResponse(list, page = 1, pagecount = 1, total = null) {
    const count = total !== null && Number.isFinite(total) ? total : list.length;
    return {
        code: 1,
        msg: '数据列表',
        page: Math.max(1, page),
        pagecount: Math.max(1, pagecount),
        limit: String(Math.max(20, list.length)),
        total: Math.max(0, count),
        list
    };
}

// ============================================================
// Adapter 1: MacCMS JSON 清洗与优选
// ============================================================

async function adaptMacCmsJsonObject(data, sourceKey, ctx, fallbackPage = 1) {
    const rawList = Array.isArray(data?.list) ? data.list : [];
    const list = [];
    for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        const std = await buildStandardItem(item, sourceKey, ctx);
        if (std && std.vod_name) list.push(std);
    }
    const page = clampInt(data?.page, fallbackPage, 1, 10000);
    const pagecount = clampInt(data?.pagecount, 1, 1, 10000);
    const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : list.length;
    return buildMacCmsResponse(list, page, pagecount, total);
}

// ============================================================
// Adapter 2: MacCMS XML 转标准 JSON（零依赖 CDATA 安全解析）
// ============================================================

function extractXmlTag(block, tagName) {
    const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
    const m = block.match(re);
    if (!m) return '';
    let content = m[1];
    content = content.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    return decodeXmlEntities(content).trim();
}

function extractXmlAttr(tagText, attrName) {
    const re = new RegExp(`${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
    const m = String(tagText || '').match(re);
    return m ? decodeXmlEntities(m[1] ?? m[2] ?? '').trim() : '';
}

export async function parseMacCmsXml(xmlText, sourceKey, ctx, fallbackPage = 1) {
    const text = String(xmlText || '');
    const listOpenMatch = text.match(/<list\b([^>]*)>/i);
    const listAttrs = listOpenMatch ? listOpenMatch[1] : '';
    const page = clampInt(extractXmlAttr(listAttrs, 'page'), fallbackPage, 1, 10000);
    const pagecount = clampInt(extractXmlAttr(listAttrs, 'pagecount'), 1, 1, 10000);
    const recordcountRaw = extractXmlAttr(listAttrs, 'recordcount');

    const videoRegex = /<video\b[^>]*>([\s\S]*?)<\/video>/gi;
    const list = [];
    let match;
    while ((match = videoRegex.exec(text)) !== null) {
        const block = match[1];
        const lines = [];
        const dlMatch = block.match(/<dl\b[^>]*>([\s\S]*?)<\/dl>/i);
        if (dlMatch) {
            const ddRegex = /<dd\b([^>]*)>([\s\S]*?)<\/dd>/gi;
            let ddMatch;
            while ((ddMatch = ddRegex.exec(dlMatch[1])) !== null) {
                const flag = extractXmlAttr(ddMatch[1], 'flag') || `line${lines.length + 1}`;
                const inner = decodeXmlEntities(
                    ddMatch[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
                ).trim();
                const episodes = parseMacCmsEpisodeList(inner);
                if (episodes.length > 0) {
                    lines.push({ from: flag, episodes });
                }
            }
        }

        const std = await buildStandardItem({
            id: extractXmlTag(block, 'id'),
            name: extractXmlTag(block, 'name'),
            sub: extractXmlTag(block, 'subname') || extractXmlTag(block, 'sub'),
            pic: extractXmlTag(block, 'pic'),
            year: extractXmlTag(block, 'year'),
            type: extractXmlTag(block, 'type'),
            remarks: extractXmlTag(block, 'note') || extractXmlTag(block, 'state'),
            area: extractXmlTag(block, 'area'),
            director: extractXmlTag(block, 'director'),
            actor: extractXmlTag(block, 'actor'),
            content: extractXmlTag(block, 'des') || extractXmlTag(block, 'content'),
            lines
        }, sourceKey, ctx);
        if (std && std.vod_name) list.push(std);
    }

    const total = recordcountRaw !== '' && Number.isFinite(Number(recordcountRaw))
        ? Number(recordcountRaw)
        : list.length;
    return buildMacCmsResponse(list, page, pagecount, total);
}

async function handleMacCmsSource(source, params, ctx) {
    const base = String(source.url || '').trim().replace(/\/+$/, '');
    if (!base) {
        throw new Error(`源 "${source.key}" 缺少 url 配置`);
    }

    const targetUrl = new URL(base);
    if (params.ids) {
        const decodedIds = params.ids.split(',').map(s => decodeSafeId(s.trim())).filter(Boolean);
        targetUrl.searchParams.set('ac', 'videolist');
        targetUrl.searchParams.set('ids', decodedIds.join(','));
    } else if (params.wd) {
        targetUrl.searchParams.set('ac', 'videolist');
        targetUrl.searchParams.set('wd', params.wd);
        targetUrl.searchParams.set('pg', String(params.pg));
    } else {
        targetUrl.searchParams.set('ac', 'videolist');
        targetUrl.searchParams.set('pg', String(params.pg));
    }

    const resp = await fetchWithTimeout(
        targetUrl.toString(),
        { method: 'GET', headers: buildUpstreamHeaders(source), redirect: 'follow' },
        ctx.config.timeoutMs
    );
    if (!resp.ok) {
        throw new Error(`上游请求失败: HTTP ${resp.status}`);
    }

    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    const rawText = await resp.text();
    const trimmed = rawText.trim();

    const isXml =
        source.type === 'maccms-xml' ||
        (source.type === 'auto' && (contentType.includes('xml') || trimmed.startsWith('<')));

    if (isXml) {
        return await parseMacCmsXml(rawText, source.key, ctx, params.pg);
    }

    let json;
    try {
        json = JSON.parse(rawText);
    } catch {
        throw new Error('上游返回的不是有效 JSON 或 XML');
    }
    return await adaptMacCmsJsonObject(json, source.key, ctx, params.pg);
}

// ============================================================
// Adapter 3: 自定义非标 JSON 字段映射 (json-map)
// ============================================================

function extractMappedLines(item, fields) {
    const playFromRaw = fields.playFrom ? getByPath(item, fields.playFrom) : undefined;
    const playUrlRaw = fields.playUrl ? getByPath(item, fields.playUrl) : undefined;

    if (typeof playUrlRaw === 'string' && playUrlRaw.trim()) {
        // 如果本身已经是 MacCMS 格式（含 $ 或 $$$ 或 #）直接交给归一化器
        if (playUrlRaw.includes('$') || playUrlRaw.includes('$$$') || playUrlRaw.includes('#')) {
            return { playFrom: playFromRaw || 'default', playUrl: playUrlRaw };
        }
        const single = normalizeUrl(playUrlRaw);
        if (single) {
            return [{ from: String(playFromRaw || 'default'), episodes: [{ name: '正片', url: single }] }];
        }
    }

    const episodesRaw = fields.episodesPath
        ? getByPath(item, fields.episodesPath)
        : Array.isArray(playUrlRaw) ? playUrlRaw : undefined;

    if (!Array.isArray(episodesRaw) || episodesRaw.length === 0) {
        return [];
    }

    const nameKey = fields.episodeName || 'name';
    const urlKey = fields.episodeUrl || 'url';

    // 多线路分组结构：[{ from/name, episodes: [...] }]
    const looksGrouped = episodesRaw.some(el => el && typeof el === 'object' && Array.isArray(el.episodes));
    if (looksGrouped) {
        return episodesRaw.map((group, idx) => ({
            from: String(group.from || group.name || `line${idx + 1}`),
            episodes: (group.episodes || []).map((ep, epIdx) => {
                if (typeof ep === 'string') return { name: `第${epIdx + 1}集`, url: ep };
                return {
                    name: String(getByPath(ep, nameKey) ?? `第${epIdx + 1}集`),
                    url: String(getByPath(ep, urlKey) ?? '')
                };
            })
        }));
    }

    // 单线路数组：['https://...'] 或 [{ name, url }]
    const episodes = episodesRaw.map((ep, epIdx) => {
        if (typeof ep === 'string') return { name: `第${epIdx + 1}集`, url: ep };
        if (ep && typeof ep === 'object') {
            return {
                name: String(getByPath(ep, nameKey) ?? `第${epIdx + 1}集`),
                url: String(getByPath(ep, urlKey) ?? '')
            };
        }
        return null;
    }).filter(Boolean);

    return episodes.length > 0
        ? [{ from: String(playFromRaw || 'default'), episodes }]
        : [];
}

function mapCustomJsonItem(item, fields) {
    const f = fields || {};
    const joinIfArray = (val) => Array.isArray(val) ? val.filter(Boolean).join(',') : val;
    return {
        id: getByPath(item, f.id || 'id'),
        name: getByPath(item, f.name || 'title'),
        sub: f.sub ? getByPath(item, f.sub) : '',
        pic: f.pic ? getByPath(item, f.pic) : '',
        year: f.year ? getByPath(item, f.year) : '',
        type: f.type ? getByPath(item, f.type) : '',
        remarks: f.remarks ? getByPath(item, f.remarks) : '',
        area: f.area ? getByPath(item, f.area) : '',
        director: f.director ? joinIfArray(getByPath(item, f.director)) : '',
        actor: f.actor ? joinIfArray(getByPath(item, f.actor)) : '',
        content: f.content ? getByPath(item, f.content) : '',
        lines: extractMappedLines(item, f)
    };
}

async function fetchMappedJson(urlStr, source, bodyVars, ctx) {
    const method = String(source.method || 'GET').toUpperCase();
    const fetchOpts = {
        method,
        headers: buildUpstreamHeaders(source, method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        redirect: 'follow'
    };
    if (method === 'POST' && source.bodyTemplate) {
        fetchOpts.body = String(source.bodyTemplate).replace(/\{(\w+)\}/g, (_, k) => {
            const v = bodyVars[k];
            return v !== undefined && v !== null ? String(v) : '';
        });
    }
    const resp = await fetchWithTimeout(urlStr, fetchOpts, ctx.config.timeoutMs);
    if (!resp.ok) {
        throw new Error(`自定义 JSON 上游失败: HTTP ${resp.status}`);
    }
    return await resp.json();
}

async function handleJsonMapSource(source, params, ctx) {
    const fields = source.fields || {};

    if (params.ids) {
        if (!source.detailUrl) {
            throw new Error(`json-map 源 "${source.key}" 未配置 detailUrl`);
        }
        const rawIds = params.ids.split(',').map(s => decodeSafeId(s.trim())).filter(Boolean);
        const list = [];

        const results = await Promise.allSettled(
            rawIds.map(async (rawId) => {
                const detailUrl = applyTemplate(source.detailUrl, { id: rawId });
                const data = await fetchMappedJson(detailUrl, source, { id: rawId }, ctx);
                const target = source.detailPath ? getByPath(data, source.detailPath) : (data?.data ?? data);
                if (Array.isArray(target)) {
                    const out = [];
                    for (const row of target) {
                        const mapped = mapCustomJsonItem(row, fields);
                        if (mapped.id === undefined || mapped.id === null || mapped.id === '') mapped.id = rawId;
                        const std = await buildStandardItem(mapped, source.key, ctx);
                        if (std && std.vod_name) out.push(std);
                    }
                    return out;
                }
                if (target && typeof target === 'object') {
                    const mapped = mapCustomJsonItem(target, fields);
                    if (mapped.id === undefined || mapped.id === null || mapped.id === '') mapped.id = rawId;
                    const std = await buildStandardItem(mapped, source.key, ctx);
                    return std && std.vod_name ? [std] : [];
                }
                return [];
            })
        );

        for (const r of results) {
            if (r.status === 'fulfilled') list.push(...r.value);
        }
        return buildMacCmsResponse(list, 1, 1, list.length);
    }

    if (!source.searchUrl) {
        throw new Error(`json-map 源 "${source.key}" 未配置 searchUrl`);
    }

    const searchUrl = applyTemplate(source.searchUrl, { wd: params.wd || '', pg: params.pg || 1 });
    const data = await fetchMappedJson(searchUrl, source, { wd: params.wd || '', pg: params.pg || 1 }, ctx);
    const rawList = source.listPath ? getByPath(data, source.listPath) : (Array.isArray(data) ? data : data?.list);
    const arr = Array.isArray(rawList) ? rawList : [];

    const list = [];
    for (const item of arr) {
        if (!item || typeof item !== 'object') continue;
        const std = await buildStandardItem(mapCustomJsonItem(item, fields), source.key, ctx);
        if (std && std.vod_name) list.push(std);
    }

    const pagecountRaw = source.pagecountPath ? getByPath(data, source.pagecountPath) : undefined;
    const totalRaw = source.totalPath ? getByPath(data, source.totalPath) : undefined;
    const pagecount = clampInt(pagecountRaw, 1, 1, 10000);
    const total = totalRaw !== undefined && Number.isFinite(Number(totalRaw)) ? Number(totalRaw) : list.length;

    return buildMacCmsResponse(list, params.pg, pagecount, total);
}

// ============================================================
// Adapter 4: 多源聚合 (aggregate)
// ============================================================

async function dispatchSource(source, params, ctx) {
    const childCtx = {
        ...ctx,
        shouldProxy: source.proxyStream !== undefined ? Boolean(source.proxyStream) : ctx.config.globalProxyStream
    };
    if (source.type === 'json-map') {
        return await handleJsonMapSource(source, params, childCtx);
    }
    if (source.type === 'aggregate') {
        return await handleAggregateSource(source, params, childCtx);
    }
    return await handleMacCmsSource(source, params, childCtx);
}

async function handleAggregateSource(aggSource, params, ctx) {
    const childKeys = Array.isArray(aggSource.sources)
        ? aggSource.sources.filter(k => typeof k === 'string' && k !== aggSource.key && ctx.config.sources[k])
        : [];

    if (childKeys.length === 0) {
        throw new Error(`aggregate 源 "${aggSource.key}" 未配置有效的子源列表 sources`);
    }

    // 详情模式：按 agg_<sourceKey>__<safeId> 分组路由到对应子源
    if (params.ids) {
        const grouped = new Map();
        for (const rawToken of params.ids.split(',')) {
            const parsed = decodeAggregateId(rawToken.trim(), childKeys);
            if (!parsed || !ctx.config.sources[parsed.sourceKey]) continue;
            if (!grouped.has(parsed.sourceKey)) grouped.set(parsed.sourceKey, []);
            grouped.get(parsed.sourceKey).push(parsed.childSafeId);
        }

        const results = await Promise.allSettled(
            Array.from(grouped.entries()).map(async ([childKey, childIds]) => {
                const res = await dispatchSource(
                    ctx.config.sources[childKey],
                    { ac: params.ac, ids: childIds.join(','), pg: 1, wd: '' },
                    ctx
                );
                return (res.list || []).map(item => ({
                    ...item,
                    vod_id: encodeAggregateId(childKey, item.vod_id)
                }));
            })
        );

        const list = [];
        for (const r of results) {
            if (r.status === 'fulfilled') list.push(...r.value);
        }
        return buildMacCmsResponse(list, 1, 1, list.length);
    }

    // 搜索模式：并行 fan-out，单源失败不影响整体结果
    const settled = await Promise.allSettled(
        childKeys.map(async (childKey) => {
            const child = ctx.config.sources[childKey];
            const res = await dispatchSource(child, params, ctx);
            return {
                childKey,
                childName: child.name || childKey,
                pagecount: res.pagecount || 1,
                list: res.list || []
            };
        })
    );

    const merged = [];
    let maxPagecount = 1;
    for (const s of settled) {
        if (s.status !== 'fulfilled') continue;
        if (s.value.pagecount > maxPagecount) maxPagecount = s.value.pagecount;
        for (const item of s.value.list) {
            merged.push({
                ...item,
                vod_id: encodeAggregateId(s.value.childKey, item.vod_id),
                vod_remarks: item.vod_remarks
                    ? `[${s.value.childName}] ${item.vod_remarks}`
                    : `[${s.value.childName}]`
            });
        }
    }

    return buildMacCmsResponse(merged, params.pg, maxPagecount, merged.length);
}

// ============================================================
// /stream 签名播放代理与 M3U8 地址重写
// ============================================================

async function fetchWithSafeRedirects(targetUrl, headers, timeoutMs) {
    let currentUrl = targetUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        if (isBlockedTargetUrl(currentUrl)) {
            throw new Error('BLOCKED_TARGET');
        }
        const resp = await fetchWithTimeout(
            currentUrl,
            { method: 'GET', headers, redirect: 'manual' },
            timeoutMs
        );
        if ([301, 302, 303, 307, 308].includes(resp.status)) {
            const loc = resp.headers.get('location');
            if (!loc) return { resp, finalUrl: currentUrl };
            currentUrl = new URL(loc, currentUrl).toString();
            continue;
        }
        return { resp, finalUrl: currentUrl };
    }
    throw new Error('TOO_MANY_REDIRECTS');
}

async function rewriteM3u8Playlist(playlistText, baseUrl, sourceKey, ctx, exp) {
    const secret = getStreamSecret(ctx.config);
    const signAbs = async (absUrl) => {
        const sig = await hmacSignHex(secret, `${absUrl}|${sourceKey}|${exp}`);
        return `${ctx.origin}/stream?u=${encodeURIComponent(absUrl)}&src=${encodeURIComponent(sourceKey)}&exp=${exp}&sig=${sig}`;
    };

    const resolveAbs = (ref) => {
        try {
            return new URL(ref, baseUrl).toString();
        } catch {
            return '';
        }
    };

    const lines = playlistText.split(/\r?\n/);
    const out = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            out.push(line);
            continue;
        }

        if (trimmed.startsWith('#')) {
            // 重写 #EXT-X-KEY / #EXT-X-MAP / #EXT-X-MEDIA 等标签中的 URI="..."
            if (/URI="[^"]+"/i.test(line)) {
                const matches = Array.from(line.matchAll(/URI="([^"]+)"/gi));
                let rewritten = line;
                for (const m of matches) {
                    const abs = resolveAbs(m[1]);
                    if (abs && /^https?:\/\//i.test(abs) && !isBlockedTargetUrl(abs)) {
                        const signed = await signAbs(abs);
                        rewritten = rewritten.replace(m[0], `URI="${signed}"`);
                    }
                }
                out.push(rewritten);
            } else {
                out.push(line);
            }
            continue;
        }

        const abs = resolveAbs(trimmed);
        if (abs && /^https?:\/\//i.test(abs) && !isBlockedTargetUrl(abs)) {
            out.push(await signAbs(abs));
        } else {
            out.push(line);
        }
    }

    return out.join('\n');
}

async function handleStreamProxy(request, url, config) {
    const targetUrl = String(url.searchParams.get('u') || '').trim();
    const sourceKey = String(url.searchParams.get('src') || 'default').trim();
    const expStr = String(url.searchParams.get('exp') || '').trim();
    const sig = String(url.searchParams.get('sig') || '').trim().toLowerCase();

    if (!targetUrl || !expStr || !sig || !/^[0-9a-f]{64}$/.test(sig)) {
        return jsonResponse({ error: '缺少或无效的流代理签名参数' }, 403);
    }

    const exp = parseInt(expStr, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(exp) || exp < nowSec) {
        return jsonResponse({ error: '流代理签名已过期' }, 403);
    }

    const secret = getStreamSecret(config);
    const expectedSig = await hmacSignHex(secret, `${targetUrl}|${sourceKey}|${exp}`);
    if (!timingSafeEqualStr(sig, expectedSig)) {
        return jsonResponse({ error: '流代理签名校验失败' }, 403);
    }

    if (isBlockedTargetUrl(targetUrl)) {
        return jsonResponse({ error: '拒绝访问内网或非法目标地址' }, 403);
    }

    const source = config.sources[sourceKey] || null;
    const reqHeaders = buildUpstreamHeaders(source, { 'Accept': '*/*' });
    const range = request.headers.get('Range');
    if (range) reqHeaders.set('Range', range);

    let resp;
    let finalUrl;
    try {
        ({ resp, finalUrl } = await fetchWithSafeRedirects(targetUrl, reqHeaders, Math.max(config.timeoutMs, 8000)));
    } catch (err) {
        if (err?.message === 'BLOCKED_TARGET') {
            return jsonResponse({ error: '拒绝跳转到内网或非法目标地址' }, 403);
        }
        return jsonResponse({ error: `流代理请求失败: ${err?.message || err}` }, 502);
    }

    if (!resp.ok && resp.status !== 206) {
        return jsonResponse({ error: `上游媒体响应异常: HTTP ${resp.status}` }, resp.status);
    }

    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    const isLikelyM3u8 =
        contentType.includes('mpegurl') ||
        contentType.includes('x-mpegurl') ||
        /\.m3u8(?:$|\?)/i.test(finalUrl);

    if (isLikelyM3u8) {
        const text = await resp.text();
        if (text.trimStart().startsWith('#EXTM3U')) {
            const rewritten = await rewriteM3u8Playlist(
                text,
                finalUrl,
                sourceKey,
                { config, origin: url.origin },
                exp
            );
            const headers = new Headers(getCorsHeaders());
            headers.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            headers.set('Cache-Control', 'no-store');
            return new Response(rewritten, { status: 200, headers });
        }
        const headers = new Headers(getCorsHeaders());
        headers.set('Content-Type', resp.headers.get('content-type') || 'text/plain; charset=utf-8');
        return new Response(text, { status: resp.status, headers });
    }

    const outHeaders = new Headers(getCorsHeaders());
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const v = resp.headers.get(h);
        if (v) outHeaders.set(h, v);
    }
    return new Response(resp.body, { status: resp.status, headers: outHeaders });
}

// ============================================================
// 主入口
// ============================================================

export default {
    async fetch(request, env = {}, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: getCorsHeaders() });
        }
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            return jsonResponse({ error: 'Method Not Allowed' }, 405);
        }

        const url = normalizeIncomingUrl(request.url);
        const config = loadConfig(env);
        const route = parseRoute(url.pathname);

        if (route.kind === 'health') {
            return jsonResponse({
                status: 'ok',
                service: 'libretv-api-adapter',
                version: VERSION,
                authRequired: Boolean(config.authToken),
                filterAdultDefault: Boolean(config.filterAdult),
                sources: Object.keys(config.sources)
            }, 200, { 'Cache-Control': 'no-store' });
        }

        if (route.kind === 'stream') {
            return await handleStreamProxy(request, url, config);
        }

        if (route.kind === 'notfound') {
            return jsonResponse({ error: 'Not Found' }, 404);
        }

        if (!isAuthorized(request, url, route, config)) {
            return jsonResponse({ code: 0, msg: '未授权：请提供正确的访问令牌', list: [] }, 401);
        }

        const source = config.sources[route.sourceKey];
        if (!source) {
            return jsonResponse({
                code: 0,
                msg: `未找到数据源 "${route.sourceKey}"，请检查 UPSTREAM_URL 或 UPSTREAMS_JSON 配置`,
                list: []
            }, 404);
        }

        const acRaw = String(url.searchParams.get('ac') || 'videolist').toLowerCase();
        const ac = acRaw === 'detail' ? 'videolist' : acRaw;
        const wd = String(url.searchParams.get('wd') || '').trim();
        const ids = String(url.searchParams.get('ids') || '').trim();
        const pg = clampInt(url.searchParams.get('pg'), 1, 1, 10000);
        const nocache = url.searchParams.get('nocache') === '1';
        const effectiveFilterAdult = resolveEffectiveFilterAdult(route, url, config);
        const params = { ac, wd, ids, pg };

        // Cloudflare Workers 边缘缓存（Node 测试环境自动跳过）
        const edgeCache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
        const cacheKeyUrl = new URL(`${url.origin}/__cache/${encodeURIComponent(route.sourceKey)}`);
        cacheKeyUrl.searchParams.set('ac', ac);
        cacheKeyUrl.searchParams.set('fa', effectiveFilterAdult ? '1' : '0');
        if (ids) cacheKeyUrl.searchParams.set('ids', ids);
        else {
            if (wd) cacheKeyUrl.searchParams.set('wd', wd);
            cacheKeyUrl.searchParams.set('pg', String(pg));
        }
        const cacheReq = new Request(cacheKeyUrl.toString(), { method: 'GET' });

        if (edgeCache && config.cacheTtl > 0 && !nocache) {
            const hit = await edgeCache.match(cacheReq);
            if (hit) {
                const hitHeaders = new Headers(hit.headers);
                hitHeaders.set('X-Adapter-Cache', 'HIT');
                hitHeaders.set('X-Adapter-Source', route.sourceKey);
                hitHeaders.set('X-Adapter-Filter-Adult', effectiveFilterAdult ? '1' : '0');
                return new Response(hit.body, { status: hit.status, headers: hitHeaders });
            }
        }

        try {
            let payload = await dispatchSource(source, params, {
                config,
                origin: url.origin,
                shouldProxy: source.proxyStream !== undefined ? Boolean(source.proxyStream) : config.globalProxyStream
            });

            if (effectiveFilterAdult && (!params.ids || config.lockFilterAdult) && Array.isArray(payload?.list)) {
                const origLen = payload.list.length;
                const filteredList = payload.list.filter(item => !isAdultContentItem(item));
                const removed = origLen - filteredList.length;
                if (removed > 0) {
                    payload = {
                        ...payload,
                        total: Math.max(0, (Number(payload.total) || origLen) - removed),
                        list: filteredList
                    };
                }
            }

            const cacheControl = config.cacheTtl > 0
                ? `public, max-age=${config.cacheTtl}`
                : 'no-store';

            const response = jsonResponse(payload, 200, {
                'Cache-Control': cacheControl,
                'X-Adapter-Cache': 'MISS',
                'X-Adapter-Source': route.sourceKey,
                'X-Adapter-Filter-Adult': effectiveFilterAdult ? '1' : '0'
            });

            if (edgeCache && config.cacheTtl > 0 && !nocache) {
                const clone = response.clone();
                if (ctx && typeof ctx.waitUntil === 'function') {
                    ctx.waitUntil(edgeCache.put(cacheReq, clone));
                } else {
                    await edgeCache.put(cacheReq, clone);
                }
            }

            return response;
        } catch (err) {
            const isAbort = err?.name === 'AbortError';
            return jsonResponse({
                code: 0,
                msg: isAbort ? '上游请求超时' : (err?.message || '转换接口异常'),
                list: []
            }, isAbort ? 504 : 502, {
                'Cache-Control': 'no-store',
                'X-Adapter-Source': route.sourceKey
            });
        }
    }
};
