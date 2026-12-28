// worker-adapter/src/worker.js
// LibreTV 通用多适配器 Cloudflare Worker（零依赖单文件版）
// 支持：MacCMS JSON 清洗优选 / MacCMS XML 转 JSON / 自定义 JSON 字段映射 / 多源聚合 / 签名 M3U8 播放反代
// 可直接粘贴到 Cloudflare Workers 网页编辑器，或通过 wrangler deploy 部署。

const VERSION = '1.2.4';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const QUARK_API_BASE = 'https://drive-pc.quark.cn/1/clouddrive';
const QUARK_DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
const QUARK_RESOLUTION_ORDER = ['4k', '2k', 'super', 'high', 'normal', 'low'];
const DEFAULT_QUARK_TG_CHANNELS = ['Quark_Movies', 'yunpanx', 'gotopan', 'Aliyun_4K_Movies', 'tgsearchers7', 'baicaoZY', 'PanjClub'];
const DEFAULT_QUARK_CACHE_DIR = 'LibreTV缓存';
const DEFAULT_QUARK_CACHE_MAX = 15;
const VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|ts|flv|m3u8|avi|wmv)$/i;
const DEFAULT_STREAM_TTL_SEC = 6 * 3600;
const DEFAULT_RESOLVER_TTL_SEC = 30 * 86400;
const RESOLVED_URL_TTL_MS = 120 * 1000;
const RESOLVED_URL_CACHE_MAX = 64;
const ALIST_TOKEN_TTL_MS = 12 * 3600 * 1000;
const ALIST_TOKEN_CACHE_MAX = 16;
const QUARK_STOKEN_TTL_MS = 15 * 60 * 1000;
const QUARK_STOKEN_CACHE_MAX = 64;
const QUARK_CACHE_DIR_TTL_MS = 30 * 60 * 1000;
const QUARK_CACHE_DIR_MAX = 16;
const QUARK_SAVED_TTL_MS = 30 * 60 * 1000;
const QUARK_SAVED_MAX = 128;
const MAX_REDIRECT_HOPS = 5;
const MAX_CACHEABLE_SEGMENT_BYTES = 25 * 1024 * 1024;
const SAFE_PLAIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const resolvedUrlCache = new Map();
const alistTokenCache = new Map();
const quarkStokenCache = new Map();
const quarkCacheDirCache = new Map();
const quarkSavedShareCache = new Map();
const quarkSaveInFlight = new Map();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getCachedMapEntry(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.exp) {
        map.delete(key);
        return null;
    }
    return entry.value;
}

function setCachedMapEntry(map, key, value, ttlMs, maxSize) {
    if (map.size >= maxSize && !map.has(key)) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, { value, exp: Date.now() + ttlMs });
}

function isVideoFileName(name) {
    return VIDEO_EXT_RE.test(String(name || '').trim());
}

function getFileExt(name) {
    const m = String(name || '').trim().match(/(\.[a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : '';
}

function stripFileExt(name) {
    return String(name || '').trim().replace(/\.[a-z0-9]{2,5}$/i, '');
}

function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n >= 1024 ** 3) return `${(n / (1024 ** 3)).toFixed(1)} GB`;
    if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(0)} MB`;
    return `${Math.round(n / 1024)} KB`;
}

function extractQualityHintFromName(name) {
    const s = String(name || '');
    if (/(?:^|[\s._\-\[\]()])(4k|2160p|uhd)(?:$|[\s._\-\[\]()])/i.test(s)) return '4K';
    if (/(?:^|[\s._\-\[\]()])(2k|1440p)(?:$|[\s._\-\[\]()])/i.test(s)) return '2K';
    if (/(?:^|[\s._\-\[\]()])(1080p|fhd|蓝光|remux)(?:$|[\s._\-\[\]()])/i.test(s)) return '1080P';
    if (/(?:^|[\s._\-\[\]()])(720p|hd)(?:$|[\s._\-\[\]()])/i.test(s)) return '720P';
    return '';
}

function naturalCompare(a, b) {
    return String(a || '').localeCompare(String(b || ''), 'zh-CN', { numeric: true, sensitivity: 'base' });
}

function encodePathSegments(pathStr) {
    const clean = String(pathStr || '/').trim();
    const parts = clean.split('/').filter(Boolean);
    return '/' + parts.map(p => encodeURIComponent(p)).join('/');
}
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

async function importHmacKey(secret) {
    const enc = new TextEncoder();
    return await crypto.subtle.importKey(
        'raw',
        enc.encode(String(secret)),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
}

async function hmacSignHexWithKey(cryptoKey, message) {
    const enc = new TextEncoder();
    const sigBuf = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(String(message)));
    const bytes = new Uint8Array(sigBuf);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
}

async function hmacSignHex(secret, message) {
    const key = await importHmacKey(secret);
    return await hmacSignHexWithKey(key, message);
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

    const quarkCookie = String(env.QUARK_COOKIE || '').trim();
    const quarkRootFid = String(env.QUARK_ROOT_FID || '0').trim() || '0';
    const quarkPlayMode = String(env.QUARK_PLAY_MODE || 'auto').trim().toLowerCase() || 'auto';
    const quarkName = String(env.QUARK_NAME || '夸克网盘').trim() || '夸克网盘';
    const quarkPanSouEnabled = String(env.QUARK_PANSOU_ENABLED || '').toLowerCase() === 'true';
    const quarkPanSouName = String(env.QUARK_PANSOU_NAME || '夸克全网4K').trim() || '夸克全网4K';
    const quarkTgChannelsRaw = String(env.QUARK_TG_CHANNELS || '').trim();
    const quarkTgChannels = quarkTgChannelsRaw
        ? quarkTgChannelsRaw.split(',').map(s => s.trim().replace(/^@/, '')).filter(Boolean)
        : DEFAULT_QUARK_TG_CHANNELS;
    const quarkPanSouUrlsRaw = String(env.PANSOU_URLS || '').trim();
    const quarkPanSouUrls = quarkPanSouUrlsRaw
        ? quarkPanSouUrlsRaw.split(',').map(s => s.trim()).filter(Boolean)
        : [];
    const quarkCacheDir = String(env.QUARK_CACHE_DIR || DEFAULT_QUARK_CACHE_DIR).trim() || DEFAULT_QUARK_CACHE_DIR;
    const quarkCacheMaxItems = clampInt(env.QUARK_CACHE_MAX_ITEMS, DEFAULT_QUARK_CACHE_MAX, 3, 100);
    const envAlistToken = String(env.ALIST_TOKEN || '').trim();
    const envAlistPassword = String(env.ALIST_PASSWORD || '').trim();
    const envEmbyApiKey = String(env.EMBY_API_KEY || '').trim();

    let hasQuarkSource = false;
    let hasQuarkPanSouSource = false;
    for (const src of Object.values(sources)) {
        if (src.type === 'quark') {
            hasQuarkSource = true;
            if (!src.cookie && quarkCookie) src.cookie = quarkCookie;
            if (!src.rootFid) src.rootFid = quarkRootFid;
            if (!src.playMode) src.playMode = quarkPlayMode;
            if (src.enablePanSou === undefined) src.enablePanSou = quarkPanSouEnabled;
            if (!Array.isArray(src.channels) || src.channels.length === 0) src.channels = quarkTgChannels;
            if (!Array.isArray(src.pansouUrls)) src.pansouUrls = quarkPanSouUrls;
            if (!src.cacheDir) src.cacheDir = quarkCacheDir;
            if (!src.cacheMaxItems) src.cacheMaxItems = quarkCacheMaxItems;
        } else if (src.type === 'quark-pansou') {
            hasQuarkPanSouSource = true;
            if (!src.cookie && quarkCookie) src.cookie = quarkCookie;
            if (!src.playMode) src.playMode = quarkPlayMode;
            if (!Array.isArray(src.channels) || src.channels.length === 0) src.channels = quarkTgChannels;
            if (!Array.isArray(src.pansouUrls)) src.pansouUrls = quarkPanSouUrls;
            if (!src.cacheDir) src.cacheDir = quarkCacheDir;
            if (!src.cacheMaxItems) src.cacheMaxItems = quarkCacheMaxItems;
        } else if (src.type === 'alist' || src.type === 'openlist') {
            if (!src.token && envAlistToken) src.token = envAlistToken;
            if (!src.password && envAlistPassword) src.password = envAlistPassword;
        } else if (src.type === 'emby' || src.type === 'jellyfin') {
            if (!src.apiKey && envEmbyApiKey) src.apiKey = envEmbyApiKey;
        }
    }

    if (quarkCookie && !hasQuarkSource) {
        sources.quark = {
            key: 'quark',
            name: quarkName,
            type: 'quark',
            cookie: quarkCookie,
            rootFid: quarkRootFid,
            playMode: quarkPlayMode,
            enablePanSou: quarkPanSouEnabled,
            channels: quarkTgChannels,
            pansouUrls: quarkPanSouUrls,
            cacheDir: quarkCacheDir,
            cacheMaxItems: quarkCacheMaxItems,
            proxyStream: true
        };
    }

    if (quarkCookie && !hasQuarkPanSouSource && !sources['quark-pansou']) {
        sources['quark-pansou'] = {
            key: 'quark-pansou',
            name: quarkPanSouName,
            type: 'quark-pansou',
            cookie: quarkCookie,
            playMode: quarkPlayMode,
            channels: quarkTgChannels,
            pansouUrls: quarkPanSouUrls,
            cacheDir: quarkCacheDir,
            cacheMaxItems: quarkCacheMaxItems,
            proxyStream: true
        };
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
    } else if (!sources.default && sources.quark) {
        sources.default = { ...sources.quark, key: 'default' };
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
        resolverTtlSec: clampInt(env.RESOLVER_TTL_SEC, DEFAULT_RESOLVER_TTL_SEC, 300, 365 * 86400),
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
    const srcType = String(source?.type || '').toLowerCase();
    const isQuarkLike = srcType === 'quark' || srcType === 'quark-pansou';
    headers.set('User-Agent', isQuarkLike ? (source?.userAgent || QUARK_DEFAULT_UA) : DEFAULT_UA);
    headers.set('Accept', 'application/json, application/xml, text/xml, */*');
    if (isQuarkLike) {
        headers.set('Referer', source?.referer || 'https://pan.quark.cn/');
        headers.set('Origin', 'https://pan.quark.cn');
        if (source?.cookie) headers.set('Cookie', String(source.cookie));
    } else if (source?.referer) {
        headers.set('Referer', source.referer);
    }
    if ((srcType === 'emby' || srcType === 'jellyfin') && source?.apiKey) {
        headers.set('X-Emby-Token', String(source.apiKey));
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

async function signResolverStreamUrl(mode, ref, sourceKey, ctx, extraParams = {}) {
    const secret = getStreamSecret(ctx.config);
    const exp = Math.floor(Date.now() / 1000) + ctx.config.resolverTtlSec;
    const payload = `mode:${mode}|${ref}|${sourceKey}|${exp}`;
    const sig = await hmacSignHex(secret, payload);
    const qp = new URLSearchParams();
    qp.set('mode', mode);
    qp.set('ref', ref);
    qp.set('src', sourceKey);
    qp.set('exp', String(exp));
    qp.set('sig', sig);
    for (const [k, v] of Object.entries(extraParams || {})) {
        if (v !== undefined && v !== null && v !== '') qp.set(k, String(v));
    }
    return `${ctx.origin}/stream?${qp.toString()}`;
}

async function normalizePlayLines(input, sourceKey, ctx, options = {}) {
    const preserveOrder = Boolean(options.preserveOrder);
    let lines = [];

    if (Array.isArray(input)) {
        lines = input.map((l, idx) => ({
            from: String(l?.from || `line${idx + 1}`).trim() || `line${idx + 1}`,
            episodes: Array.isArray(l?.episodes)
                ? l.episodes
                    .map((ep, epIdx) => ({
                        name: String(ep?.name || `第${epIdx + 1}集`).trim() || `第${epIdx + 1}集`,
                        url: normalizeUrl(ep?.url),
                        alreadySigned: Boolean(ep?.alreadySigned)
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

    // 默认按直链优先排序（LibreTV 仅读取 playSources[0]）；显式 playMode 源保留顺序
    if (!preserveOrder) {
        lines.sort((a, b) => scorePlayLine(b) - scorePlayLine(a));
    }

    const playFromParts = [];
    const playUrlParts = [];

    for (const line of lines) {
        playFromParts.push(line.from);
        const epStrings = [];
        for (const ep of line.episodes) {
            const finalUrl = ep.alreadySigned ? ep.url : await signStreamUrl(ep.url, sourceKey, ctx);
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
        ctx,
        { preserveOrder: Boolean(raw.preserveLineOrder) }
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
// Adapter 5: 夸克网盘直连 (quark)
// ============================================================

function buildQuarkHeaders(source, extra = {}) {
    const headers = new Headers();
    headers.set('User-Agent', String(source?.userAgent || QUARK_DEFAULT_UA));
    headers.set('Accept', 'application/json, text/plain, */*');
    headers.set('Referer', 'https://pan.quark.cn/');
    headers.set('Origin', 'https://pan.quark.cn');
    if (source?.cookie) headers.set('Cookie', String(source.cookie));
    for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) headers.set(k, String(v));
    }
    return headers;
}

async function quarkFetchJson(pathWithQuery, source, ctx, options = {}) {
    if (!source?.cookie) {
        throw new Error(`quark 源 "${source?.key || 'quark'}" 缺少 QUARK_COOKIE 配置`);
    }
    const method = options.method || 'GET';
    const extra = method === 'POST' ? { 'Content-Type': 'application/json' } : {};
    const resp = await fetchWithTimeout(
        `${QUARK_API_BASE}${pathWithQuery}`,
        {
            method,
            headers: buildQuarkHeaders(source, extra),
            body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
            redirect: 'follow'
        },
        Math.max(ctx.config.timeoutMs, 6000)
    );
    if (!resp.ok) {
        throw new Error(`夸克接口请求失败: HTTP ${resp.status}`);
    }
    return await resp.json();
}

function isQuarkVideoItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.dir === true || item.file_type === 0) return false;
    return item.obj_category === 'video' || isVideoFileName(item.file_name);
}

function buildQuarkSummaryItem(item, source) {
    const isDir = item.dir === true || item.file_type === 0;
    const rawName = String(item.file_name || '').trim();
    if (!rawName || !item.fid) return null;
    if (!isDir && !isQuarkVideoItem(item)) return null;

    if (isDir) {
        const cleanTitle = rawName.slice(0, 80);
        return {
            vod_id: encodeSafeId(`d|${item.fid}|${cleanTitle.slice(0, 60)}`),
            vod_name: cleanTitle,
            vod_sub: '',
            vod_pic: '',
            vod_year: '',
            type_name: '网盘合集',
            vod_remarks: '夸克合集',
            vod_area: '',
            vod_director: '',
            vod_actor: '',
            vod_content: `${source.name || '夸克网盘'} 文件夹：${rawName}`,
            vod_play_from: '',
            vod_play_url: ''
        };
    }

    const ext = getFileExt(rawName);
    const title = stripFileExt(rawName);
    const qHint = extractQualityHintFromName(rawName);
    const sizeText = formatFileSize(item.size);
    const remarks = [qHint || '原画', sizeText].filter(Boolean).join(' · ');

    return {
        vod_id: encodeSafeId(`f|${item.fid}|${ext}|${title.slice(0, 60)}`),
        vod_name: title || rawName,
        vod_sub: '',
        vod_pic: normalizeUrl(item.preview_url || item.big_thumbnail || item.thumbnail || ''),
        vod_year: '',
        type_name: '网盘视频',
        vod_remarks: remarks,
        vod_area: '',
        vod_director: '',
        vod_actor: '',
        vod_content: `${source.name || '夸克网盘'} 文件：${rawName}${sizeText ? ` (${sizeText})` : ''}`,
        vod_play_from: '',
        vod_play_url: ''
    };
}

async function handleQuarkSource(source, params, ctx) {
    if (!source?.cookie) {
        throw new Error(`quark 源 "${source.key}" 缺少 QUARK_COOKIE 配置`);
    }
    const playMode = String(source.playMode || 'auto').toLowerCase();

    if (params.ids) {
        return await handleQuarkDetailByIds(source, params.ids, playMode, ctx);
    }

    let apiPath;
    if (params.wd) {
        apiPath = `/file/search?pr=ucpro&fr=pc&q=${encodeURIComponent(params.wd)}&_page=${params.pg}&_size=30&_fetch_total=1&_sort=file_type:desc,updated_at:desc`;
    } else {
        const rootFid = encodeURIComponent(String(source.rootFid || '0'));
        apiPath = `/file/sort?pr=ucpro&fr=pc&pdir_fid=${rootFid}&_page=${params.pg}&_size=50&_fetch_total=1&_sort=file_type:asc,updated_at:desc`;
    }

    if (params.wd && source.enablePanSou) {
        const [ownSettled, panSettled] = await Promise.allSettled([
            quarkFetchJson(apiPath, source, ctx),
            searchQuarkPanSou(params.wd, params.pg, source, ctx)
        ]);
        const ownList = [];
        let ownTotal = 0;
        if (ownSettled.status === 'fulfilled') {
            const rawList = Array.isArray(ownSettled.value?.data?.list) ? ownSettled.value.data.list : [];
            for (const row of rawList) {
                const item = buildQuarkSummaryItem(row, source);
                if (item) ownList.push(item);
            }
            const tRaw = Number(ownSettled.value?.metadata?._total ?? ownSettled.value?.data?._total);
            ownTotal = Number.isFinite(tRaw) && tRaw >= 0 ? tRaw : ownList.length;
        }
        const panRes = panSettled.status === 'fulfilled' ? panSettled.value : buildMacCmsResponse([], params.pg, 1, 0);
        const merged = [...ownList, ...(panRes.list || [])];
        const total = ownTotal + (Number(panRes.total) || 0);
        const pagecount = Math.max(1, Number(panRes.pagecount) || 1, Math.ceil(total / 20));
        return buildMacCmsResponse(merged, params.pg, pagecount, total);
    }

    const res = await quarkFetchJson(apiPath, source, ctx);
    const rawList = Array.isArray(res?.data?.list) ? res.data.list : [];
    const list = [];
    for (const row of rawList) {
        const item = buildQuarkSummaryItem(row, source);
        if (item) list.push(item);
    }

    const totalRaw = Number(res?.metadata?._total ?? res?.data?._total);
    const total = Number.isFinite(totalRaw) && totalRaw >= 0 ? totalRaw : list.length;
    const pageSize = params.wd ? 30 : 50;
    const pagecount = Math.max(1, Math.ceil(total / pageSize));
    return buildMacCmsResponse(list, params.pg, pagecount, total);
}

function parseEpisodeInfo(fileName) {
    const base = stripFileExt(String(fileName || '').trim());
    if (!base) return null;

    // 0. 纯数字文件名（如 01.mkv ~ 16.mkv，避免 8/10 被黑名单误伤）
    const pureNum = base.match(/^0*(\d{1,4})$/);
    if (pureNum) {
        return { season: 1, episode: parseInt(pureNum[1], 10) };
    }
    // 1. 标准 S01E01 / s1e02
    const se = base.match(/S0*(\d{1,2})\s*E0*(\d{1,4})/i);
    if (se) {
        return { season: parseInt(se[1], 10), episode: parseInt(se[2], 10) };
    }
    // 2. EP01 / E01
    const ep = base.match(/(?:^|[\s._\-\[\(])E[Pp]?0*(\d{1,4})(?:$|[\s._\-\]\)])/i);
    if (ep) {
        return { season: 1, episode: parseInt(ep[1], 10) };
    }
    // 3. 第01集 / 第1话
    const zh = base.match(/第\s*0*(\d{1,4})\s*[集话話期]/);
    if (zh) {
        return { season: 1, episode: parseInt(zh[1], 10) };
    }
    // 4. 独立编号（排除年份和常见分辨率/帧率/编码数字）
    const blacklist = new Set([2160, 1440, 1080, 720, 480, 360, 240, 60, 120, 264, 265]);
    const nums = Array.from(base.matchAll(/(?:^|[\s._\-\[\(])0*(\d{1,3})(?:$|[\s._\-\]\)])/g));
    if (nums.length > 0) {
        for (let i = nums.length - 1; i >= 0; i--) {
            const n = parseInt(nums[i][1], 10);
            if (n >= 1 && n <= 999 && !blacklist.has(n)) {
                return { season: 1, episode: n };
            }
        }
    }
    return null;
}

function scoreBrowserColorAndQuality(fileName, dirName = '') {
    const combined = `${dirName || ''} ${fileName || ''}`;
    const isDV = /(?:^|[\s._\-\[\]()])(dv|dovi|dolby[\s._-]*vision|杜比视界)(?:$|[\s._\-\[\]()])/i.test(combined);
    const isHDR = !isDV && /(?:^|[\s._\-\[\]()])(hdr\d*|hlg|pq10)(?:$|[\s._\-\[\]()])/i.test(combined);
    const isSDR = !isDV && !isHDR;

    let score = isSDR ? 100 : (isHDR ? 40 : -120);
    if (/(?:^|[\s._\-\[\]()])(4k|2160p|uhd)(?:$|[\s._\-\[\]()])/i.test(combined)) score += 30;
    else if (/(?:^|[\s._\-\[\]()])(2k|1440p)(?:$|[\s._\-\[\]()])/i.test(combined)) score += 22;
    else if (/(?:^|[\s._\-\[\]()])(1080p|fhd|蓝光|remux)(?:$|[\s._\-\[\]()])/i.test(combined)) score += 15;
    else if (/(?:^|[\s._\-\[\]()])(720p|hd)(?:$|[\s._\-\[\]()])/i.test(combined)) score += 8;

    if (/\.mp4$/i.test(String(fileName || ''))) score += 5;

    return { score, isDV, isHDR, isSDR, tag: isDV ? 'DV' : (isHDR ? 'HDR' : 'SDR') };
}

function dedupeAndLabelEpisodes(rawFiles) {
    if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
        return { episodes: [], allDV: false };
    }

    const enriched = rawFiles.map(r => {
        const epInfo = parseEpisodeInfo(r.file_name);
        const qual = scoreBrowserColorAndQuality(r.file_name, r._dirName || '');
        return { ...r, _epInfo: epInfo, _qual: qual };
    });

    const seasons = new Set();
    const groups = new Map();
    const ungrouped = [];

    for (const item of enriched) {
        if (item._epInfo) {
            seasons.add(item._epInfo.season);
            const key = `S${item._epInfo.season}E${item._epInfo.episode}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(item);
        } else {
            ungrouped.push(item);
        }
    }

    const sortByBestColor = (a, b) => {
        if (b._qual.score !== a._qual.score) return b._qual.score - a._qual.score;
        return (Number(b.size) || 0) - (Number(a.size) || 0);
    };

    const primaryEps = [];
    const multiSeason = seasons.size > 1;

    for (const candidates of groups.values()) {
        candidates.sort(sortByBestColor);
        const best = candidates[0];
        const { season, episode } = best._epInfo;
        const label = multiSeason
            ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
            : `第${episode}集`;
        primaryEps.push({ ...best, label });
    }

    primaryEps.sort((a, b) =>
        (a._epInfo.season - b._epInfo.season) || (a._epInfo.episode - b._epInfo.episode)
    );

    if (ungrouped.length > 0) {
        ungrouped.sort((a, b) => {
            if (primaryEps.length === 0) {
                const diff = sortByBestColor(a, b);
                if (diff !== 0) return diff;
            }
            return naturalCompare(a.file_name, b.file_name);
        });
        for (const item of ungrouped) {
            const label = (primaryEps.length === 0 && ungrouped.length === 1)
                ? '正片'
                : (stripFileExt(item.file_name).slice(0, 24) || '正片');
            primaryEps.push({ ...item, label });
        }
    }

    const allDV = primaryEps.length > 0 && primaryEps.every(e => e._qual?.isDV);
    return { episodes: primaryEps, allDV };
}

async function handleQuarkDetailByIds(source, idsStr, playMode, ctx) {
    const tokens = String(idsStr || '').split(',').map(s => s.trim()).filter(Boolean);
    const list = [];
    const timeoutMs = Math.max(ctx.config.timeoutMs, 6000);

    for (const token of tokens) {
        const decoded = decodeSafeId(token);
        const parts = decoded.split('|');
        const kind = parts[0];
        const idPart = parts[1] || '';
        if (!idPart) continue;

        let title = '';
        let eps = [];
        let pic = '';
        let isShare = false;
        let allDV = false;
        let pwdId = '';
        let passcode = '';

        if (kind === 's') {
            isShare = true;
            pwdId = idPart;
            passcode = parts[2] || '';
            title = parts.slice(3).join('|') || '夸克分享资源';
            const tokenRes = await getQuarkShareToken(pwdId, passcode, source, timeoutMs);
            if (tokenRes.title && (!title || title === '夸克分享资源')) title = tokenRes.title;
            const shareVideos = await collectQuarkShareVideos(pwdId, tokenRes.stoken, source, timeoutMs);
            const deduped = dedupeAndLabelEpisodes(shareVideos);
            allDV = deduped.allDV;
            eps = deduped.episodes.map(r => ({
                fid: String(r.fid),
                share_fid_token: String(r.share_fid_token || ''),
                file_name: String(r.file_name || ''),
                label: r.label,
                size: Number(r.size) || 0,
                qualTag: r._qual?.tag || ''
            }));
            const thumb = shareVideos.find(r => r.big_thumbnail || r.preview_url || r.thumbnail);
            if (thumb) pic = thumb.preview_url || thumb.big_thumbnail || thumb.thumbnail || '';
        } else if (kind === 'd') {
            title = parts.slice(2).join('|') || '夸克合集';
            const res = await quarkFetchJson(
                `/file/sort?pr=ucpro&fr=pc&pdir_fid=${encodeURIComponent(idPart)}&_page=1&_size=200&_fetch_total=1&_sort=file_name:asc`,
                source,
                ctx
            );
            const rows = Array.isArray(res?.data?.list) ? res.data.list : [];
            const deduped = dedupeAndLabelEpisodes(rows.filter(isQuarkVideoItem).map(r => ({ ...r, _dirName: title })));
            allDV = deduped.allDV;
            eps = deduped.episodes.map(r => ({
                fid: String(r.fid),
                file_name: String(r.file_name || ''),
                label: r.label,
                size: Number(r.size) || 0,
                qualTag: r._qual?.tag || ''
            }));
            const firstThumb = rows.find(r => r.big_thumbnail || r.preview_url || r.thumbnail);
            if (firstThumb) pic = firstThumb.preview_url || firstThumb.big_thumbnail || firstThumb.thumbnail || '';
        } else if (kind === 'f') {
            const ext = parts[2] || '';
            title = parts.slice(3).join('|') || '夸克视频';
            eps = [{ fid: idPart, file_name: `${title}${ext}`, label: '正片', size: 0 }];
        } else {
            title = decoded;
            eps = [{ fid: decoded, file_name: 'video.mp4', label: '正片', size: 0 }];
        }

        if (eps.length === 0) continue;

        const hlsEpisodes = [];
        const rawEpisodes = [];
        for (let i = 0; i < eps.length; i++) {
            const ep = eps[i];
            const epLabel = eps.length === 1 ? '正片' : (ep.label || `第${i + 1}集`);
            const ext = getFileExt(ep.file_name) || '.mp4';
            if (isShare) {
                const ref = `${pwdId}|${passcode}|${ep.fid}|${ep.share_fid_token}|${ep.file_name.slice(0, 80)}`;
                hlsEpisodes.push({
                    name: epLabel,
                    url: await signResolverStreamUrl(
                        playMode === 'hls' ? 'quark_share_hls' : 'quark_share_auto',
                        ref,
                        source.key,
                        ctx,
                        { ext: '.m3u8', sz: ep.size || '' }
                    ),
                    alreadySigned: true
                });
                rawEpisodes.push({
                    name: epLabel,
                    url: await signResolverStreamUrl(
                        'quark_share_raw',
                        ref,
                        source.key,
                        ctx,
                        { fmt: 'direct', ext, sz: ep.size || '' }
                    ),
                    alreadySigned: true
                });
            } else {
                hlsEpisodes.push({
                    name: epLabel,
                    url: await signResolverStreamUrl(
                        playMode === 'hls' ? 'quark_hls' : 'quark_auto',
                        ep.fid,
                        source.key,
                        ctx,
                        { ext: '.m3u8' }
                    ),
                    alreadySigned: true
                });
                rawEpisodes.push({
                    name: epLabel,
                    url: await signResolverStreamUrl(
                        'quark_raw',
                        ep.fid,
                        source.key,
                        ctx,
                        { fmt: 'direct', ext }
                    ),
                    alreadySigned: true
                });
            }
        }

        let lines = [];
        if (playMode === 'raw') {
            lines = [
                { from: 'quark_raw', episodes: rawEpisodes },
                { from: 'quark_hls', episodes: hlsEpisodes }
            ];
        } else if (playMode === 'hls') {
            lines = [{ from: 'quark_hls', episodes: hlsEpisodes }];
        } else {
            lines = [
                { from: 'quark_hls', episodes: hlsEpisodes },
                { from: 'quark_raw', episodes: rawEpisodes }
            ];
        }

        const firstHint = [extractQualityHintFromName(eps[0].file_name || title), formatFileSize(eps[0].size)].filter(Boolean).join(' · ');
        const baseRemarks = eps.length > 1 ? `共${eps.length}集` : (firstHint || '原画');
        const finalRemarks = allDV ? `${baseRemarks} · 杜比视界(网页可能偏色)` : baseRemarks;
        const std = await buildStandardItem({
            id: decoded,
            name: title,
            pic,
            type: isShare ? '夸克盘源' : (kind === 'd' ? '网盘合集' : '网盘视频'),
            remarks: finalRemarks,
            content: `${source.name || '夸克网盘'} · ${isShare ? '播放时自动转存至缓存目录' : (playMode === 'raw' ? '原画直链优先' : '高码率转码优先')}`,
            lines,
            preserveLineOrder: true
        }, source.key, ctx);
        if (std) list.push(std);
    }

    return buildMacCmsResponse(list, 1, 1, list.length);
}

// ============================================================
// Adapter 5b: 夸克全网盘搜 + 自动静默转存 (quark-pansou)
// ============================================================

function extractQuarkQualityLabel(text) {
    const s = String(text || '');
    const parts = [];
    const base = extractQualityHintFromName(s);
    if (base) parts.push(base);
    if (/杜比视界|\bdv\b|dolby\s*vision/i.test(s)) parts.push('DV');
    else if (/\bhdr\d*\b/i.test(s)) parts.push('HDR');
    if (/remux/i.test(s) && !parts.includes('1080P')) parts.push('Remux');
    return parts.join(' ');
}

function parseQuarkShareLinks(text) {
    const results = [];
    const re = /https?:\/\/pan\.quark\.cn\/s\/([A-Za-z0-9]+)(?:\?pwd=([A-Za-z0-9]+))?/gi;
    const seen = new Set();
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        const pwdId = m[1];
        const passcode = m[2] || '';
        if (!pwdId || seen.has(pwdId)) continue;
        seen.add(pwdId);
        results.push({ pwdId, passcode });
    }
    return results;
}

function parsePasscodeFromText(text) {
    const m = String(text || '').match(/(?:提取码|密码|口令)\s*[:：]?\s*([A-Za-z0-9]{4})\b/i);
    return m ? m[1] : '';
}

function parseSizeFromText(text) {
    const s = String(text || '');
    const labeled = s.match(/大小\s*[:：]\s*([0-9]+(?:\.[0-9]+)?\s*[TGMK]B)/i);
    if (labeled) return labeled[1].replace(/\s+/g, '');
    const plain = s.match(/\b([0-9]+(?:\.[0-9]+)?\s*[TG]B)\b/i);
    return plain ? plain[1].replace(/\s+/g, '') : '';
}

function parseYearFromText(text) {
    const m = String(text || '').match(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/);
    return m ? m[1] : '';
}

function decodeHtmlText(rawHtml) {
    return decodeXmlEntities(
        String(rawHtml || '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/gi, ' ')
    ).trim();
}

function parseTelegramQuarkMessages(html, channel) {
    const blocks = String(html || '').split('<div class="tgme_widget_message_wrap').slice(1);
    const hits = [];

    for (const block of blocks) {
        const links = parseQuarkShareLinks(block);
        if (links.length === 0) continue;

        const textMatch = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
        const rawText = textMatch ? decodeHtmlText(textMatch[1]) : '';
        if (!rawText) continue;

        const imgMatch = block.match(/tgme_widget_message_photo_wrap[\s\S]*?background-image:url\('([^']+)'\)/);
        const pic = imgMatch ? normalizeUrl(imgMatch[1]) : '';

        const titleMatch = rawText.match(/(?:名称|片名|剧名|标题)\s*[:：]\s*([^\n]+)/);
        let title = titleMatch ? titleMatch[1].trim() : '';
        if (!title) {
            const firstLine = rawText.split(/\r?\n/).map(l => l.trim()).find(l => l && !/^https?:\/\//i.test(l) && !/^(链接|夸克|📁|🏷|描述|简介)/.test(l));
            title = (firstLine || '').trim();
        }
        title = title.replace(/\s+/g, ' ').slice(0, 90);
        if (!title) continue;

        const descMatch = rawText.match(/(?:描述|简介|剧情)\s*[:：]\s*([\s\S]+?)(?:\n\s*\n|\n(?:链接|夸克|📁|🏷|资源|提取码)|$)/);
        const desc = (descMatch ? descMatch[1] : rawText).replace(/\s+/g, ' ').trim().slice(0, 260);
        const textPasscode = parsePasscodeFromText(rawText);
        const sizeText = parseSizeFromText(rawText);
        const year = parseYearFromText(title) || parseYearFromText(rawText);
        const qualityHint = extractQuarkQualityLabel(`${title} ${rawText}`);
        const tagMatches = Array.from(rawText.matchAll(/#([\p{L}\p{N}_-]{1,12})/gu)).map(m => m[1]).slice(0, 3);

        for (const lk of links) {
            hits.push({
                pwdId: lk.pwdId,
                passcode: lk.passcode || textPasscode || '',
                title,
                desc,
                pic,
                sizeText,
                year,
                qualityHint,
                tags: tagMatches.join('/'),
                channel
            });
        }
    }

    return hits;
}

async function fetchTelegramQuarkChannel(channel, wd, timeoutMs) {
    const ch = String(channel || '').trim().replace(/^@/, '');
    if (!ch) return [];
    const qs = wd ? `?q=${encodeURIComponent(wd)}` : '';
    const resp = await fetchWithTimeout(
        `https://t.me/s/${encodeURIComponent(ch)}${qs}`,
        {
            method: 'GET',
            headers: {
                'User-Agent': DEFAULT_UA,
                'Accept': 'text/html,application/xhtml+xml,*/*'
            },
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!resp.ok) return [];
    const html = await resp.text();
    return parseTelegramQuarkMessages(html, ch);
}

async function fetchPanSouApi(apiUrl, wd, timeoutMs) {
    const resp = await fetchWithTimeout(
        String(apiUrl).trim(),
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'application/json',
                'User-Agent': DEFAULT_UA
            },
            body: JSON.stringify({ kw: wd, cloud_types: ['quark'], res: 'merge' }),
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!resp.ok) return [];
    const json = await resp.json().catch(() => null);
    const data = json?.data || json || {};
    const quarkRows = Array.isArray(data?.merged_by_type?.quark)
        ? data.merged_by_type.quark
        : (Array.isArray(data?.results) ? data.results : (Array.isArray(data?.list) ? data.list : []));

    const hits = [];
    for (const row of quarkRows) {
        const rawUrl = String(row?.url || row?.link || '');
        const links = parseQuarkShareLinks(rawUrl);
        if (links.length === 0) continue;
        const title = String(row?.note || row?.title || row?.name || '').replace(/\s+/g, ' ').trim().slice(0, 90);
        if (!title) continue;
        const passcode = links[0].passcode || String(row?.password || row?.code || '').trim();
        hits.push({
            pwdId: links[0].pwdId,
            passcode,
            title,
            desc: String(row?.content || row?.note || title).slice(0, 260),
            pic: normalizeUrl(row?.images?.[0] || row?.pic || ''),
            sizeText: parseSizeFromText(`${title} ${row?.note || ''}`),
            year: parseYearFromText(title),
            qualityHint: extractQuarkQualityLabel(`${title} ${row?.note || ''}`),
            tags: '夸克盘源',
            channel: 'pansou'
        });
    }
    return hits;
}

function scorePanSouHit(hit, queryNorm) {
    let score = 0;
    const tNorm = String(hit.title || '').toLowerCase().replace(/\s+/g, '');
    const hint = String(hit.qualityHint || '');
    const desc = String(hit.desc || '');
    if (queryNorm && tNorm.includes(queryNorm)) score += 60;
    if (queryNorm && tNorm.startsWith(queryNorm)) score += 20;
    if (/4k|2160p/i.test(hint)) score += 35;
    else if (/2k|1440p/i.test(hint)) score += 22;
    else if (/1080p|remux/i.test(hint)) score += 15;
    const hasDV = /\bdv\b|杜比视界/i.test(hint);
    const hasSDRorHDR = /\bsdr\b|\bhdr\b/i.test(`${hit.title || ''} ${hint} ${desc}`);
    if (hasDV && !hasSDRorHDR) score -= 25;
    else if (/\bsdr\b/i.test(`${hit.title || ''} ${hint}`)) score += 18;
    else if (/\bhdr\b/i.test(hint)) score += 8;
    if (hit.sizeText) score += 10;
    if (hit.pic) score += 8;
    return score;
}

async function searchQuarkPanSou(wd, pg, source, ctx) {
    const query = String(wd || '').trim();
    const channels = Array.isArray(source.channels) && source.channels.length > 0
        ? source.channels
        : DEFAULT_QUARK_TG_CHANNELS;
    const pansouUrls = Array.isArray(source.pansouUrls) ? source.pansouUrls : [];
    const reqTimeout = Math.min(Math.max(ctx.config.timeoutMs, 3500), 5000);

    const tasks = [
        ...pansouUrls.map(u => fetchPanSouApi(u, query, reqTimeout)),
        ...channels.map(ch => fetchTelegramQuarkChannel(ch, query, reqTimeout))
    ];
    const settled = await Promise.allSettled(tasks);

    const dedup = new Map();
    for (const s of settled) {
        if (s.status !== 'fulfilled' || !Array.isArray(s.value)) continue;
        for (const hit of s.value) {
            if (!hit?.pwdId) continue;
            const prev = dedup.get(hit.pwdId);
            if (!prev) {
                dedup.set(hit.pwdId, hit);
            } else {
                const prevScore = (prev.pic ? 2 : 0) + (prev.sizeText ? 2 : 0) + (prev.passcode ? 1 : 0);
                const curScore = (hit.pic ? 2 : 0) + (hit.sizeText ? 2 : 0) + (hit.passcode ? 1 : 0);
                if (curScore > prevScore || (curScore === prevScore && hit.title.length > prev.title.length)) {
                    dedup.set(hit.pwdId, { ...prev, ...hit, pic: hit.pic || prev.pic, passcode: hit.passcode || prev.passcode, sizeText: hit.sizeText || prev.sizeText });
                }
            }
        }
    }

    let items = Array.from(dedup.values());
    const queryNorm = query.toLowerCase().replace(/\s+/g, '');
    if (queryNorm) {
        const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
        const filtered = items.filter(it => {
            const hay = `${it.title} ${it.desc}`.toLowerCase();
            return hay.replace(/\s+/g, '').includes(queryNorm) || tokens.every(tok => hay.includes(tok));
        });
        if (filtered.length > 0) items = filtered;
    }

    items.sort((a, b) => scorePanSouHit(b, queryNorm) - scorePanSouHit(a, queryNorm));

    const total = items.length;
    const pageSize = 20;
    const pagecount = Math.max(1, Math.ceil(total / pageSize));
    const start = (Math.max(1, pg) - 1) * pageSize;
    const slice = items.slice(start, start + pageSize);

    const list = slice.map(it => ({
        vod_id: encodeSafeId(`s|${it.pwdId}|${it.passcode || ''}|${it.title.slice(0, 50)}`),
        vod_name: it.title,
        vod_sub: '',
        vod_pic: it.pic || '',
        vod_year: it.year || '',
        type_name: it.tags || '夸克盘源',
        vod_remarks: [it.qualityHint || '4K/原画', it.sizeText].filter(Boolean).join(' · ') || '夸克分享',
        vod_area: '',
        vod_director: '',
        vod_actor: '',
        vod_content: it.desc || `来源：${it.channel}`,
        vod_play_from: '',
        vod_play_url: ''
    }));

    return buildMacCmsResponse(list, pg, pagecount, total);
}

async function handleQuarkPanSouSource(source, params, ctx) {
    if (!source?.cookie) {
        throw new Error(`quark-pansou 源 "${source.key}" 缺少 QUARK_COOKIE 配置`);
    }
    const playMode = String(source.playMode || 'auto').toLowerCase();
    if (params.ids) {
        return await handleQuarkDetailByIds(source, params.ids, playMode, ctx);
    }
    return await searchQuarkPanSou(params.wd, params.pg, source, ctx);
}

async function getQuarkShareToken(pwdId, passcode, source, timeoutMs) {
    const cacheKey = `${pwdId}:${passcode || ''}`;
    const cached = getCachedMapEntry(quarkStokenCache, cacheKey);
    if (cached) return cached;

    const resp = await fetchWithTimeout(
        `${QUARK_API_BASE}/share/sharepage/token?pr=ucpro&fr=pc`,
        {
            method: 'POST',
            headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ pwd_id: pwdId, passcode: passcode || '' }),
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!resp.ok) throw new Error(`获取夸克分享令牌失败: HTTP ${resp.status}`);
    const json = await resp.json().catch(() => null);
    const stoken = String(json?.data?.stoken || '').trim();
    if (!stoken) {
        throw new Error(`夸克分享链接无效或已失效: ${json?.message || '无 stoken'}`);
    }
    const out = { stoken, title: String(json?.data?.title || '').trim() };
    setCachedMapEntry(quarkStokenCache, cacheKey, out, QUARK_STOKEN_TTL_MS, QUARK_STOKEN_CACHE_MAX);
    return out;
}

async function fetchQuarkShareDetailList(pwdId, stoken, pdirFid, source, timeoutMs) {
    const url = `${QUARK_API_BASE}/share/sharepage/detail?pr=ucpro&fr=pc&pwd_id=${encodeURIComponent(pwdId)}&stoken=${encodeURIComponent(stoken)}&pdir_fid=${encodeURIComponent(pdirFid || '0')}&_page=1&_size=100&_fetch_total=1&_fetch_share=1`;
    const resp = await fetchWithTimeout(
        url,
        { method: 'GET', headers: buildQuarkHeaders(source), redirect: 'follow' },
        timeoutMs
    );
    if (!resp.ok) return [];
    const json = await resp.json().catch(() => null);
    return Array.isArray(json?.data?.list) ? json.data.list : [];
}

async function collectQuarkShareVideos(pwdId, stoken, source, timeoutMs) {
    const collected = [];
    const visitedDirs = new Set();

    const walk = async (pdirFid, depth, dirName) => {
        if (depth > 2 || visitedDirs.has(pdirFid)) return;
        visitedDirs.add(pdirFid);
        const rows = await fetchQuarkShareDetailList(pwdId, stoken, pdirFid, source, timeoutMs);
        const subDirs = [];
        for (const r of rows) {
            if (!r || !r.fid) continue;
            if (isQuarkVideoItem(r)) {
                collected.push({ ...r, _dirName: dirName || '' });
            } else if ((r.dir === true || r.file_type === 0) && depth < 2 && subDirs.length < 6) {
                subDirs.push({ fid: String(r.fid), name: String(r.file_name || '') });
            }
        }
        if (subDirs.length > 0 && collected.length < 150) {
            await Promise.allSettled(subDirs.map(d => walk(d.fid, depth + 1, `${dirName} ${d.name}`.trim())));
        }
    };

    await walk('0', 0, '');
    collected.sort((a, b) => naturalCompare(a.file_name, b.file_name));
    return collected;
}

async function ensureQuarkCacheDir(source, timeoutMs) {
    const dirName = String(source.cacheDir || DEFAULT_QUARK_CACHE_DIR).trim() || DEFAULT_QUARK_CACHE_DIR;
    const cacheKey = `${source.key}:${dirName}`;
    const cached = getCachedMapEntry(quarkCacheDirCache, cacheKey);
    if (cached) return cached;

    const listResp = await fetchWithTimeout(
        `${QUARK_API_BASE}/file/sort?pr=ucpro&fr=pc&pdir_fid=0&_page=1&_size=100&_fetch_total=1&_sort=file_type:asc,updated_at:desc`,
        { method: 'GET', headers: buildQuarkHeaders(source), redirect: 'follow' },
        timeoutMs
    );
    if (listResp.ok) {
        const listJson = await listResp.json().catch(() => null);
        const rows = Array.isArray(listJson?.data?.list) ? listJson.data.list : [];
        const existing = rows.find(r => (r.dir === true || r.file_type === 0) && String(r.file_name || '') === dirName);
        if (existing?.fid) {
            const fid = String(existing.fid);
            setCachedMapEntry(quarkCacheDirCache, cacheKey, fid, QUARK_CACHE_DIR_TTL_MS, QUARK_CACHE_DIR_MAX);
            return fid;
        }
    }

    const mkResp = await fetchWithTimeout(
        `${QUARK_API_BASE}/file?pr=ucpro&fr=pc&uc_param_str=`,
        {
            method: 'POST',
            headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ pdir_fid: '0', file_name: dirName, dir_path: '', dir_init_lock: false }),
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!mkResp.ok) throw new Error(`创建夸克缓存目录失败: HTTP ${mkResp.status}`);
    const mkJson = await mkResp.json().catch(() => null);
    const fid = String(mkJson?.data?.fid || '').trim();
    if (!fid) throw new Error(`创建夸克缓存目录异常: ${mkJson?.message || '无 fid'}`);
    setCachedMapEntry(quarkCacheDirCache, cacheKey, fid, QUARK_CACHE_DIR_TTL_MS, QUARK_CACHE_DIR_MAX);
    return fid;
}

async function cleanupQuarkCacheDir(cacheDirFid, keepFid, source, timeoutMs) {
    const maxItems = clampInt(source.cacheMaxItems, DEFAULT_QUARK_CACHE_MAX, 3, 100);
    const resp = await fetchWithTimeout(
        `${QUARK_API_BASE}/file/sort?pr=ucpro&fr=pc&pdir_fid=${encodeURIComponent(cacheDirFid)}&_page=1&_size=100&_fetch_total=1&_sort=updated_at:desc`,
        { method: 'GET', headers: buildQuarkHeaders(source), redirect: 'follow' },
        timeoutMs
    );
    if (!resp.ok) return;
    const json = await resp.json().catch(() => null);
    const rows = Array.isArray(json?.data?.list) ? json.data.list : [];
    if (rows.length <= maxItems) return;

    const toDelete = rows
        .slice(maxItems)
        .map(r => String(r.fid || ''))
        .filter(fid => fid && fid !== String(keepFid || ''));
    if (toDelete.length === 0) return;

    await fetchWithTimeout(
        `${QUARK_API_BASE}/file/delete?pr=ucpro&fr=pc&uc_param_str=`,
        {
            method: 'POST',
            headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action_type: 2, filelist: toDelete, exclude_fids: [] }),
            redirect: 'follow'
        },
        timeoutMs
    ).catch(() => {});
}

async function ensureQuarkShareFileSaved(pwdId, passcode, shareFid, shareFidToken, fileName, source, config, execCtx) {
    const cacheKey = `${source.key}:${pwdId}:${shareFid}`;
    const cachedFid = getCachedMapEntry(quarkSavedShareCache, cacheKey);
    if (cachedFid) return cachedFid;

    if (quarkSaveInFlight.has(cacheKey)) {
        return await quarkSaveInFlight.get(cacheKey);
    }

    const taskPromise = (async () => {
        const timeoutMs = Math.max(config.timeoutMs, 8000);
        const cacheDirFid = await ensureQuarkCacheDir(source, timeoutMs);

        const listCacheDir = async () => {
            const resp = await fetchWithTimeout(
                `${QUARK_API_BASE}/file/sort?pr=ucpro&fr=pc&pdir_fid=${encodeURIComponent(cacheDirFid)}&_page=1&_size=100&_fetch_total=1&_sort=updated_at:desc`,
                { method: 'GET', headers: buildQuarkHeaders(source), redirect: 'follow' },
                timeoutMs
            );
            if (!resp.ok) return [];
            const json = await resp.json().catch(() => null);
            return Array.isArray(json?.data?.list) ? json.data.list : [];
        };

        const existingRows = await listCacheDir();
        if (fileName) {
            const matched = existingRows.find(r => isQuarkVideoItem(r) && String(r.file_name || '') === fileName);
            if (matched?.fid) {
                const fid = String(matched.fid);
                setCachedMapEntry(quarkSavedShareCache, cacheKey, fid, QUARK_SAVED_TTL_MS, QUARK_SAVED_MAX);
                return fid;
            }
        }

        const doSave = async (stoken) => fetchWithTimeout(
            `${QUARK_API_BASE}/share/sharepage/save?pr=ucpro&fr=pc`,
            {
                method: 'POST',
                headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                    fid_list: [shareFid],
                    fid_token_list: [shareFidToken],
                    to_pdir_fid: cacheDirFid,
                    pwd_id: pwdId,
                    stoken,
                    pdir_fid: '0',
                    scene: 'link'
                }),
                redirect: 'follow'
            },
            timeoutMs
        );

        let { stoken } = await getQuarkShareToken(pwdId, passcode, source, timeoutMs);
        let saveResp = await doSave(stoken);
        if (saveResp.status === 403 || saveResp.status === 400) {
            try { await saveResp.body?.cancel(); } catch {}
            quarkStokenCache.delete(`${pwdId}:${passcode || ''}`);
            await sleep(300);
            ({ stoken } = await getQuarkShareToken(pwdId, passcode, source, timeoutMs));
            saveResp = await doSave(stoken);
        }
        if (!saveResp.ok) throw new Error(`夸克自动转存失败: HTTP ${saveResp.status}`);
        const saveJson = await saveResp.json().catch(() => null);
        let savedFid = String(saveJson?.data?.save_as?.save_as_top_fids?.[0] || '').trim();
        const taskId = String(saveJson?.data?.task_id || '').trim();

        if (!savedFid && taskId) {
            for (let i = 0; i < 12; i++) {
                await sleep(350);
                const taskResp = await fetchWithTimeout(
                    `${QUARK_API_BASE}/task?pr=ucpro&fr=pc&task_id=${encodeURIComponent(taskId)}&retry_index=${i}`,
                    { method: 'GET', headers: buildQuarkHeaders(source), redirect: 'follow' },
                    timeoutMs
                );
                if (!taskResp.ok) continue;
                const taskJson = await taskResp.json().catch(() => null);
                const status = Number(taskJson?.data?.status);
                const fids = taskJson?.data?.save_as?.save_as_top_fids;
                if (Array.isArray(fids) && fids[0]) {
                    savedFid = String(fids[0]);
                }
                if (status === 2) break;
                if (status === 3) {
                    throw new Error(`夸克转存任务失败: ${taskJson?.data?.task_title || taskJson?.message || '未知错误'}`);
                }
            }
        }

        if (!savedFid) {
            const afterRows = await listCacheDir();
            const found = (fileName ? afterRows.find(r => isQuarkVideoItem(r) && String(r.file_name || '') === fileName) : null) ||
                afterRows.find(isQuarkVideoItem);
            if (found?.fid) savedFid = String(found.fid);
        }

        if (!savedFid) {
            throw new Error('夸克自动转存未返回新文件 ID（可能是分享失效或网盘空间不足）');
        }

        setCachedMapEntry(quarkSavedShareCache, cacheKey, savedFid, QUARK_SAVED_TTL_MS, QUARK_SAVED_MAX);

        const cleanupPromise = cleanupQuarkCacheDir(cacheDirFid, savedFid, source, timeoutMs).catch(() => {});
        if (execCtx && typeof execCtx.waitUntil === 'function') {
            execCtx.waitUntil(cleanupPromise);
        }

        return savedFid;
    })();

    quarkSaveInFlight.set(cacheKey, taskPromise);
    try {
        return await taskPromise;
    } finally {
        quarkSaveInFlight.delete(cacheKey);
    }
}

async function fetchQuarkHlsVariants(fid, source, timeoutMs) {
    const resp = await fetchWithTimeout(
        `${QUARK_API_BASE}/file/v2/play?pr=ucpro&fr=pc`,
        {
            method: 'POST',
            headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                fid,
                resolutions: 'normal,low,high,super,2k,4k',
                supports: 'fmp4,m3u8'
            }),
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!resp.ok) return [];
    const json = await resp.json().catch(() => null);
    const videoList = Array.isArray(json?.data?.video_list) ? json.data.video_list : [];
    if (videoList.length === 0) return [];

    const ordered = [];
    const seenUrls = new Set();
    const pushEntry = (v) => {
        const u = String(v?.video_info?.url || '').trim();
        if (!u || seenUrls.has(u)) return;
        seenUrls.add(u);
        const vi = v.video_info || {};
        ordered.push({
            resolution: String(v?.resolution || '').toLowerCase(),
            url: u,
            width: Number(vi.width) || 0,
            height: Number(vi.height) || 0,
            bitrateKbps: Number(vi.bitrate) || 0
        });
    };

    for (const wantRes of QUARK_RESOLUTION_ORDER) {
        const hit = videoList.find(v => String(v?.resolution || '').toLowerCase() === wantRes && v?.video_info?.url);
        if (hit) pushEntry(hit);
    }
    for (const v of videoList) pushEntry(v);
    return ordered;
}

async function fetchQuarkRawUrl(fid, source, timeoutMs) {
    const resp = await fetchWithTimeout(
        `${QUARK_API_BASE}/file/download?pr=ucpro&fr=pc`,
        {
            method: 'POST',
            headers: buildQuarkHeaders(source, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ fids: [fid] }),
            redirect: 'follow'
        },
        timeoutMs
    );
    if (!resp.ok) return '';
    const json = await resp.json().catch(() => null);
    const rows = Array.isArray(json?.data) ? json.data : [];
    return rows[0]?.download_url ? String(rows[0].download_url) : '';
}

async function resolveQuarkStream(mode, fid, source, config) {
    if (!source?.cookie) throw new Error('QUARK_COOKIE 未配置');
    const timeoutMs = Math.max(config.timeoutMs, 10000);
    let targetUrl = '';
    let variants = [];
    let isM3u8 = false;

    if (mode === 'quark_hls') {
        variants = await fetchQuarkHlsVariants(fid, source, timeoutMs);
        targetUrl = variants[0]?.url || '';
        isM3u8 = true;
    } else if (mode === 'quark_raw') {
        targetUrl = await fetchQuarkRawUrl(fid, source, timeoutMs);
        isM3u8 = /\.m3u8(?:$|\?)/i.test(targetUrl);
    } else {
        variants = await fetchQuarkHlsVariants(fid, source, timeoutMs);
        if (variants.length > 0) {
            targetUrl = variants[0].url;
            isM3u8 = true;
        } else {
            targetUrl = await fetchQuarkRawUrl(fid, source, timeoutMs);
            isM3u8 = /\.m3u8(?:$|\?)/i.test(targetUrl);
        }
    }

    if (!targetUrl) {
        throw new Error('未能从夸克网盘获取到播放地址（请检查 Cookie 是否有效）');
    }

    return {
        targetUrl,
        variants: variants.length >= 2 ? variants : null,
        headers: buildQuarkHeaders(source, { 'Accept': '*/*' }),
        isM3u8
    };
}

// ============================================================
// Adapter 6: AList / OpenList 适配器 (alist / openlist)
// ============================================================

function getAlistBaseUrl(source) {
    const base = String(source?.url || source?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error(`alist/openlist 源 "${source?.key || ''}" 缺少 url 配置`);
    return base;
}

async function getAlistToken(source, ctx, forceRefresh = false) {
    if (source.token) return String(source.token).trim();
    if (!source.username || !source.password) return '';
    const base = getAlistBaseUrl(source);
    const cacheKey = `${source.key}::${base}::${source.username}`;
    if (!forceRefresh) {
        const cached = getCachedMapEntry(alistTokenCache, cacheKey);
        if (cached) return cached;
    }
    const resp = await fetchWithTimeout(
        `${base}/api/auth/login`,
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': DEFAULT_UA },
            body: JSON.stringify({ username: String(source.username), password: String(source.password) }),
            redirect: 'follow'
        },
        ctx.config.timeoutMs
    );
    if (!resp.ok) throw new Error(`AList 登录失败: HTTP ${resp.status}`);
    const json = await resp.json().catch(() => null);
    const token = String(json?.data?.token || '').trim();
    if (!token) throw new Error(`AList 登录返回异常: ${json?.message || '无 token'}`);
    setCachedMapEntry(alistTokenCache, cacheKey, token, ALIST_TOKEN_TTL_MS, ALIST_TOKEN_CACHE_MAX);
    return token;
}

async function alistPostJson(apiPath, body, source, ctx) {
    const base = getAlistBaseUrl(source);
    const doPost = async (token) => {
        const headers = new Headers({
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': DEFAULT_UA
        });
        if (token) headers.set('Authorization', token);
        return await fetchWithTimeout(
            `${base}${apiPath}`,
            { method: 'POST', headers, body: JSON.stringify(body), redirect: 'follow' },
            Math.max(ctx.config.timeoutMs, 6000)
        );
    };

    let token = await getAlistToken(source, ctx, false);
    let resp = await doPost(token);
    if (resp.status === 401 && !source.token && source.username && source.password) {
        token = await getAlistToken(source, ctx, true);
        resp = await doPost(token);
    }
    if (!resp.ok) throw new Error(`AList 请求失败: HTTP ${resp.status}`);
    return await resp.json();
}

function joinAlistPath(parent, name) {
    const p = String(parent || '/').replace(/\/+$/, '');
    const n = String(name || '').replace(/^\/+/, '');
    return p ? `${p}/${n}` : `/${n}`;
}

async function handleAlistSource(source, params, ctx) {
    const base = getAlistBaseUrl(source);
    const rootPath = String(source.rootPath || '/').trim() || '/';
    const dirPassword = String(source.dirPassword || '');
    const useProxy = ctx.shouldProxy !== false;

    if (params.ids) {
        const rawIds = params.ids.split(',').map(s => decodeSafeId(s.trim())).filter(Boolean);
        const list = [];

        for (const fullPath of rawIds) {
            const getRes = await alistPostJson('/api/fs/get', { path: fullPath, password: dirPassword }, source, ctx);
            if (getRes?.code !== 200 || !getRes?.data) continue;
            const info = getRes.data;
            let eps = [];
            let pic = normalizeUrl(info.thumb || '');

            if (info.is_dir) {
                const listRes = await alistPostJson(
                    '/api/fs/list',
                    { path: fullPath, password: dirPassword, page: 1, per_page: 200, refresh: false },
                    source,
                    ctx
                );
                const rows = Array.isArray(listRes?.data?.content) ? listRes.data.content : [];
                eps = rows
                    .filter(r => !r.is_dir && (r.type === 2 || isVideoFileName(r.name)))
                    .sort((a, b) => naturalCompare(a.name, b.name))
                    .map(r => ({
                        name: r.name,
                        path: joinAlistPath(fullPath, r.name),
                        sign: r.sign || '',
                        size: Number(r.size) || 0
                    }));
                const thumbRow = rows.find(r => r.thumb);
                if (!pic && thumbRow) pic = normalizeUrl(thumbRow.thumb);
            } else {
                eps = [{
                    name: info.name || fullPath.split('/').pop() || 'video.mp4',
                    path: fullPath,
                    sign: info.sign || '',
                    size: Number(info.size) || 0
                }];
            }

            if (eps.length === 0) continue;

            const episodes = [];
            for (let i = 0; i < eps.length; i++) {
                const ep = eps[i];
                const epExt = getFileExt(ep.name) || '.mp4';
                const isM3u8 = epExt === '.m3u8';
                const epLabel = eps.length === 1 ? '正片' : (stripFileExt(ep.name) || `第${i + 1}集`);
                let url;
                if (useProxy) {
                    url = await signResolverStreamUrl(
                        'alist',
                        ep.path,
                        source.key,
                        ctx,
                        isM3u8 ? { ext: '.m3u8' } : { fmt: 'direct', ext: epExt }
                    );
                } else {
                    const signQs = ep.sign ? `?sign=${encodeURIComponent(ep.sign)}` : '';
                    url = `${base}/d${encodePathSegments(ep.path)}${signQs}`;
                }
                episodes.push({ name: epLabel, url, alreadySigned: true });
            }

            const title = info.is_dir ? (info.name || fullPath.split('/').pop()) : stripFileExt(info.name || fullPath.split('/').pop());
            const std = await buildStandardItem({
                id: fullPath,
                name: title || 'AList视频',
                pic,
                type: info.is_dir ? '网盘合集' : '网盘视频',
                remarks: eps.length > 1 ? `共${eps.length}集` : (extractQualityHintFromName(eps[0].name) || '原画'),
                content: `${source.name || 'AList'} 路径：${fullPath}`,
                lines: [{ from: 'alist', episodes }],
                preserveLineOrder: true
            }, source.key, ctx);
            if (std) list.push(std);
        }

        return buildMacCmsResponse(list, 1, 1, list.length);
    }

    let items = [];
    let total = 0;
    if (params.wd) {
        const searchRes = await alistPostJson(
            '/api/fs/search',
            { parent: rootPath, keywords: params.wd, scope: 0, page: params.pg, per_page: 30, password: dirPassword },
            source,
            ctx
        ).catch(() => null);

        if (searchRes?.code === 200 && Array.isArray(searchRes?.data?.content)) {
            items = searchRes.data.content.map(r => ({
                ...r,
                _fullPath: joinAlistPath(r.parent || rootPath, r.name)
            }));
            total = Number(searchRes.data.total) || items.length;
        } else {
            // 搜索索引未启用时回退根目录列表过滤
            const listRes = await alistPostJson(
                '/api/fs/list',
                { path: rootPath, password: dirPassword, page: 1, per_page: 200, refresh: false },
                source,
                ctx
            );
            const kw = params.wd.toLowerCase();
            const rows = Array.isArray(listRes?.data?.content) ? listRes.data.content : [];
            items = rows
                .filter(r => String(r.name || '').toLowerCase().includes(kw))
                .map(r => ({ ...r, _fullPath: joinAlistPath(rootPath, r.name) }));
            total = items.length;
        }
    } else {
        const listRes = await alistPostJson(
            '/api/fs/list',
            { path: rootPath, password: dirPassword, page: params.pg, per_page: 30, refresh: false },
            source,
            ctx
        );
        const rows = Array.isArray(listRes?.data?.content) ? listRes.data.content : [];
        items = rows.map(r => ({ ...r, _fullPath: joinAlistPath(rootPath, r.name) }));
        total = Number(listRes?.data?.total) || items.length;
    }

    const list = [];
    for (const r of items) {
        if (!r || !r.name) continue;
        if (!r.is_dir && r.type !== 2 && !isVideoFileName(r.name)) continue;
        const sizeText = !r.is_dir ? formatFileSize(r.size) : '';
        const qHint = !r.is_dir ? extractQualityHintFromName(r.name) : '';
        list.push({
            vod_id: encodeSafeId(r._fullPath),
            vod_name: r.is_dir ? String(r.name) : (stripFileExt(r.name) || String(r.name)),
            vod_sub: '',
            vod_pic: normalizeUrl(r.thumb || ''),
            vod_year: '',
            type_name: r.is_dir ? '网盘合集' : '网盘视频',
            vod_remarks: r.is_dir ? '合集' : ([qHint || '原画', sizeText].filter(Boolean).join(' · ')),
            vod_area: '',
            vod_director: '',
            vod_actor: '',
            vod_content: `${source.name || 'AList'} 路径：${r._fullPath}`,
            vod_play_from: '',
            vod_play_url: ''
        });
    }

    const pagecount = Math.max(1, Math.ceil(total / 30));
    return buildMacCmsResponse(list, params.pg, pagecount, total);
}

async function resolveAlistStream(filePath, source, config) {
    const base = getAlistBaseUrl(source);
    const dirPassword = String(source.dirPassword || '');
    const res = await alistPostJson('/api/fs/get', { path: filePath, password: dirPassword }, source, { config });
    if (res?.code !== 200 || !res?.data) {
        throw new Error(`AList 文件解析失败: ${res?.message || '未知错误'}`);
    }
    const data = res.data;
    let targetUrl = normalizeUrl(data.raw_url || '');
    if (!targetUrl) {
        const signQs = data.sign ? `?sign=${encodeURIComponent(data.sign)}` : '';
        targetUrl = `${base}/d${encodePathSegments(filePath)}${signQs}`;
    }

    const headers = new Headers({ 'User-Agent': DEFAULT_UA, 'Accept': '*/*' });
    if (data.header && typeof data.header === 'object') {
        for (const [k, v] of Object.entries(data.header)) {
            const lk = k.toLowerCase();
            if (['user-agent', 'referer', 'cookie', 'authorization', 'origin'].includes(lk) && v !== undefined && v !== null) {
                headers.set(k, String(v));
            }
        }
    }
    if (source.headers && typeof source.headers === 'object') {
        for (const [k, v] of Object.entries(source.headers)) {
            if (v !== undefined && v !== null) headers.set(k, String(v));
        }
    }
    return {
        targetUrl,
        headers,
        isM3u8: /\.m3u8(?:$|\?)/i.test(targetUrl) || /\.m3u8$/i.test(filePath)
    };
}

// ============================================================
// Adapter 7: Emby / Jellyfin 适配器 (emby / jellyfin)
// ============================================================

function getEmbyBaseUrl(source) {
    const base = String(source?.url || source?.baseUrl || '').trim().replace(/\/+$/, '');
    if (!base) throw new Error(`emby/jellyfin 源 "${source?.key || ''}" 缺少 url 配置`);
    return base;
}

async function embyFetchJson(pathWithQuery, source, ctx) {
    const base = getEmbyBaseUrl(source);
    if (!source?.apiKey) {
        throw new Error(`emby/jellyfin 源 "${source.key}" 缺少 apiKey / EMBY_API_KEY 配置`);
    }
    const resp = await fetchWithTimeout(
        `${base}${pathWithQuery}`,
        {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'User-Agent': DEFAULT_UA,
                'X-Emby-Token': String(source.apiKey)
            },
            redirect: 'follow'
        },
        Math.max(ctx.config.timeoutMs, 6000)
    );
    if (!resp.ok) throw new Error(`Emby/Jellyfin 接口失败: HTTP ${resp.status}`);
    return await resp.json();
}

function getEmbyRemarks(item) {
    const ms = Array.isArray(item?.MediaSources) ? item.MediaSources[0] : null;
    const vs = Array.isArray(ms?.MediaStreams) ? ms.MediaStreams.find(s => s.Type === 'Video') : null;
    const parts = [];
    if (vs?.Height >= 2160 || vs?.Width >= 3840) parts.push('4K');
    else if (vs?.Height >= 1080 || vs?.Width >= 1920) parts.push('1080P');
    else if (vs?.Height >= 720 || vs?.Width >= 1280) parts.push('720P');
    if (ms?.Bitrate > 0) parts.push(`${(ms.Bitrate / 1_000_000).toFixed(1)}M`);
    else if (ms?.Size > 0) parts.push(formatFileSize(ms.Size));
    if (parts.length === 0 && item?.Type === 'Series') return '剧集';
    return parts.join(' · ') || '原画';
}

async function handleEmbySource(source, params, ctx) {
    const userPrefix = source.userId ? `/Users/${encodeURIComponent(String(source.userId))}` : '';
    const playMode = String(source.playMode || 'direct').toLowerCase();

    if (params.ids) {
        const rawIds = params.ids.split(',').map(s => decodeSafeId(s.trim())).filter(Boolean);
        const list = [];

        for (const rawId of rawIds) {
            const data = await embyFetchJson(
                `${userPrefix}/Items?Ids=${encodeURIComponent(rawId)}&Fields=Overview,ProductionYear,Genres,People,MediaSources`,
                source,
                ctx
            );
            const item = Array.isArray(data?.Items) ? data.Items[0] : null;
            if (!item) continue;

            let eps = [];
            if (item.Type === 'Series') {
                const userQs = source.userId ? `&UserId=${encodeURIComponent(String(source.userId))}` : '';
                const epData = await embyFetchJson(
                    `/Shows/${encodeURIComponent(rawId)}/Episodes?Fields=MediaSources${userQs}`,
                    source,
                    ctx
                );
                const rawEps = Array.isArray(epData?.Items) ? epData.Items : [];
                rawEps.sort((a, b) =>
                    ((Number(a.ParentIndexNumber) || 1) - (Number(b.ParentIndexNumber) || 1)) ||
                    ((Number(a.IndexNumber) || 0) - (Number(b.IndexNumber) || 0))
                );
                eps = rawEps.map(ep => {
                    const s = String(Number(ep.ParentIndexNumber) || 1).padStart(2, '0');
                    const e = String(Number(ep.IndexNumber) || 0).padStart(2, '0');
                    return { id: String(ep.Id), label: `S${s}E${e} ${ep.Name || ''}`.trim() };
                });
            } else {
                eps = [{ id: String(item.Id), label: '正片' }];
            }

            if (eps.length === 0) continue;

            const directEpisodes = [];
            const hlsEpisodes = [];
            for (const ep of eps) {
                directEpisodes.push({
                    name: ep.label,
                    url: await signResolverStreamUrl('emby_direct', ep.id, source.key, ctx, { fmt: 'direct', ext: '.mp4' }),
                    alreadySigned: true
                });
                hlsEpisodes.push({
                    name: ep.label,
                    url: await signResolverStreamUrl('emby_hls', ep.id, source.key, ctx, { ext: '.m3u8' }),
                    alreadySigned: true
                });
            }

            const lines = playMode === 'hls'
                ? [{ from: 'emby_hls', episodes: hlsEpisodes }, { from: 'emby_direct', episodes: directEpisodes }]
                : [{ from: 'emby_direct', episodes: directEpisodes }, { from: 'emby_hls', episodes: hlsEpisodes }];

            const director = Array.isArray(item.People)
                ? item.People.filter(p => p.Type === 'Director').map(p => p.Name).join(',')
                : '';
            const actor = Array.isArray(item.People)
                ? item.People.filter(p => p.Type === 'Actor').slice(0, 6).map(p => p.Name).join(',')
                : '';

            const std = await buildStandardItem({
                id: String(item.Id),
                name: String(item.Name || ''),
                year: item.ProductionYear ? String(item.ProductionYear) : '',
                type: Array.isArray(item.Genres) ? item.Genres.join('/') : (item.Type === 'Series' ? '剧集' : '电影'),
                remarks: getEmbyRemarks(item),
                director,
                actor,
                content: String(item.Overview || ''),
                pic: '', // 不把 apiKey 暴露在客户端可见的封面 URL 中
                lines,
                preserveLineOrder: true
            }, source.key, ctx);
            if (std) list.push(std);
        }

        return buildMacCmsResponse(list, 1, 1, list.length);
    }

    const startIndex = (params.pg - 1) * 20;
    const qp = new URLSearchParams({
        IncludeItemTypes: 'Movie,Series',
        Recursive: 'true',
        Fields: 'Overview,ProductionYear,Genres,MediaSources',
        StartIndex: String(startIndex),
        Limit: '20'
    });
    if (params.wd) qp.set('SearchTerm', params.wd);
    const data = await embyFetchJson(`${userPrefix}/Items?${qp.toString()}`, source, ctx);
    const rows = Array.isArray(data?.Items) ? data.Items : [];

    const list = rows.map(item => ({
        vod_id: encodeSafeId(String(item.Id)),
        vod_name: String(item.Name || '').trim(),
        vod_sub: String(item.OriginalTitle || '').trim(),
        vod_pic: '',
        vod_year: item.ProductionYear ? String(item.ProductionYear) : '',
        type_name: Array.isArray(item.Genres) ? item.Genres.join('/') : (item.Type === 'Series' ? '剧集' : '电影'),
        vod_remarks: getEmbyRemarks(item),
        vod_area: '',
        vod_director: '',
        vod_actor: '',
        vod_content: stripHtml(item.Overview || ''),
        vod_play_from: '',
        vod_play_url: ''
    })).filter(x => x.vod_name);

    const total = Number(data?.TotalRecordCount) || list.length;
    const pagecount = Math.max(1, Math.ceil(total / 20));
    return buildMacCmsResponse(list, params.pg, pagecount, total);
}

async function resolveEmbyStream(mode, itemId, source) {
    const base = getEmbyBaseUrl(source);
    if (!source?.apiKey) throw new Error('EMBY_API_KEY 未配置');
    const isHls = mode === 'emby_hls';
    const targetUrl = isHls
        ? `${base}/Videos/${encodeURIComponent(itemId)}/master.m3u8?VideoCodec=h264&AudioCodec=aac&TranscodingMaxAudioChannels=2`
        : `${base}/Videos/${encodeURIComponent(itemId)}/stream?static=true`;
    const headers = new Headers({
        'User-Agent': DEFAULT_UA,
        'Accept': '*/*',
        'X-Emby-Token': String(source.apiKey)
    });
    return { targetUrl, headers, isM3u8: isHls };
}

// ============================================================
// Adapter 4: 多源聚合 (aggregate)
// ============================================================

async function dispatchSource(source, params, ctx) {
    const isResolverType = ['quark', 'quark-pansou', 'alist', 'openlist', 'emby', 'jellyfin'].includes(source.type);
    const childCtx = {
        ...ctx,
        shouldProxy: source.proxyStream !== undefined
            ? Boolean(source.proxyStream)
            : (isResolverType ? true : ctx.config.globalProxyStream)
    };
    if (source.type === 'json-map') {
        return await handleJsonMapSource(source, params, childCtx);
    }
    if (source.type === 'quark') {
        return await handleQuarkSource(source, params, childCtx);
    }
    if (source.type === 'quark-pansou') {
        return await handleQuarkPanSouSource(source, params, childCtx);
    }
    if (source.type === 'alist' || source.type === 'openlist') {
        return await handleAlistSource(source, params, childCtx);
    }
    if (source.type === 'emby' || source.type === 'jellyfin') {
        return await handleEmbySource(source, params, childCtx);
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
    const cryptoKey = await importHmacKey(secret);
    const signAbs = async (absUrl) => {
        const sig = await hmacSignHexWithKey(cryptoKey, `${absUrl}|${sourceKey}|${exp}`);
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

async function handleStreamProxy(request, url, config, execCtx = null) {
    const mode = String(url.searchParams.get('mode') || '').trim().toLowerCase();
    const targetUrlParam = String(url.searchParams.get('u') || '').trim();
    const ref = String(url.searchParams.get('ref') || '').trim();
    const sourceKey = String(url.searchParams.get('src') || 'default').trim();
    const expStr = String(url.searchParams.get('exp') || '').trim();
    const sig = String(url.searchParams.get('sig') || '').trim().toLowerCase();

    if ((!mode && !targetUrlParam) || (mode && !ref) || !expStr || !sig || !/^[0-9a-f]{64}$/.test(sig)) {
        return jsonResponse({ error: '缺少或无效的流代理签名参数' }, 403);
    }

    const exp = parseInt(expStr, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(exp) || exp < nowSec) {
        return jsonResponse({ error: '流代理签名已过期', code: 'STREAM_EXPIRED' }, 403);
    }
    const childExp = Math.min(exp, nowSec + config.streamTtlSec);

    const secret = getStreamSecret(config);
    const signPayload = mode ? `mode:${mode}|${ref}|${sourceKey}|${exp}` : `${targetUrlParam}|${sourceKey}|${exp}`;
    const expectedSig = await hmacSignHex(secret, signPayload);
    if (!timingSafeEqualStr(sig, expectedSig)) {
        return jsonResponse({ error: '流代理签名校验失败' }, 403);
    }

    // 探测请求跳过夸克分享自动转存，避免用户未点击播放就写入网盘
    const isShareMode = mode === 'quark_share_auto' || mode === 'quark_share_hls' || mode === 'quark_share_raw';
    if (isShareMode && request.headers.get('X-LibreTV-Probe') === '1') {
        const sizeBytes = parseInt(url.searchParams.get('sz') || '', 10) || (4 * 1024 ** 3);
        const probeHeaders = new Headers(getCorsHeaders());
        probeHeaders.set('Content-Type', 'video/mp4');
        probeHeaders.set('Content-Length', String(sizeBytes));
        probeHeaders.set('Cache-Control', 'no-store');
        return new Response(null, { status: 200, headers: probeHeaders });
    }

    const source = config.sources[sourceKey] || null;
    let targetUrl = targetUrlParam;
    let reqHeaders;
    let forceM3u8Check = false;

    if (mode) {
        if (!source) {
            return jsonResponse({ error: `未找到数据源 "${sourceKey}"` }, 404);
        }
        const cacheKey = `${sourceKey}:${mode}:${ref}`;
        let resolved = getCachedMapEntry(resolvedUrlCache, cacheKey);
        if (!resolved) {
            try {
                if (isShareMode) {
                    const refParts = ref.split('|');
                    const pwdId = refParts[0] || '';
                    const passcode = refParts[1] || '';
                    const shareFid = refParts[2] || '';
                    const shareFidToken = refParts[3] || '';
                    const fileName = refParts.slice(4).join('|') || '';
                    if (!pwdId || !shareFid || !shareFidToken) {
                        return jsonResponse({ error: '夸克分享参数不完整' }, 400);
                    }
                    const savedFid = await ensureQuarkShareFileSaved(
                        pwdId, passcode, shareFid, shareFidToken, fileName, source, config, execCtx
                    );
                    const mappedMode = mode === 'quark_share_raw'
                        ? 'quark_raw'
                        : (mode === 'quark_share_hls' ? 'quark_hls' : 'quark_auto');
                    resolved = await resolveQuarkStream(mappedMode, savedFid, source, config);
                } else if (mode === 'quark_raw' || mode === 'quark_hls' || mode === 'quark_auto') {
                    resolved = await resolveQuarkStream(mode, ref, source, config);
                } else if (mode === 'alist') {
                    resolved = await resolveAlistStream(ref, source, config);
                } else if (mode === 'emby_direct' || mode === 'emby_hls') {
                    resolved = await resolveEmbyStream(mode, ref, source);
                } else {
                    return jsonResponse({ error: '不支持的流代理模式' }, 400);
                }
                setCachedMapEntry(resolvedUrlCache, cacheKey, resolved, RESOLVED_URL_TTL_MS, RESOLVED_URL_CACHE_MAX);
            } catch (err) {
                return jsonResponse({ error: err?.message || '上游媒体解析失败' }, 502);
            }
        }
        // 多档位合成 Master M3U8：解锁播放器画质切换（4K / 2K / 720P / 480P）与自动防卡顿降码
        if (Array.isArray(resolved?.variants) && resolved.variants.length >= 2) {
            const cryptoKey = await importHmacKey(secret);
            const masterLines = ['#EXTM3U', '#EXT-X-VERSION:3'];
            const defaultBw = { '4k': 8000000, '2k': 4500000, 'super': 2200000, 'high': 1200000, 'normal': 800000, 'low': 400000 };
            for (const v of resolved.variants) {
                if (!v?.url || isBlockedTargetUrl(v.url)) continue;
                const bw = v.bitrateKbps > 0 ? Math.round(v.bitrateKbps * 1000) : (defaultBw[v.resolution] || 1500000);
                const resAttr = (v.width > 0 && v.height > 0) ? `,RESOLUTION=${v.width}x${v.height}` : '';
                const sigV = await hmacSignHexWithKey(cryptoKey, `${v.url}|${sourceKey}|${childExp}`);
                const signedVarUrl = `${url.origin}/stream?u=${encodeURIComponent(v.url)}&src=${encodeURIComponent(sourceKey)}&exp=${childExp}&sig=${sigV}`;
                masterLines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw}${resAttr}`);
                masterLines.push(signedVarUrl);
            }
            if (masterLines.length > 2) {
                const headers = new Headers(getCorsHeaders());
                headers.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
                headers.set('Cache-Control', 'no-store');
                return new Response(masterLines.join('\n'), { status: 200, headers });
            }
        }

        targetUrl = resolved.targetUrl;
        reqHeaders = new Headers(resolved.headers);
        forceM3u8Check = Boolean(resolved.isM3u8);
    } else {
        reqHeaders = buildUpstreamHeaders(source, { 'Accept': '*/*' });
    }

    if (isBlockedTargetUrl(targetUrl)) {
        return jsonResponse({ error: '拒绝访问内网或非法目标地址' }, 403);
    }

    const range = request.headers.get('Range');
    if (range) reqHeaders.set('Range', range);

    const isLikelyM3u8Target = forceM3u8Check || /\.m3u8(?:$|\?)/i.test(targetUrl);
    const upstreamTimeoutMs = isLikelyM3u8Target ? 10000 : 12000;
    const resolvedCacheKey = mode ? `${sourceKey}:${mode}:${ref}` : '';

    // TS/媒体分片接入 Workers 边缘缓存（仅限非 Range、非 m3u8、非动态 mode 的 GET 请求）
    const canEdgeCacheSeg = !mode && !isLikelyM3u8Target && request.method === 'GET' && !range;
    const edgeCache = (canEdgeCacheSeg && typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    const segCacheKey = edgeCache
        ? new Request(`${url.origin}/__seg_cache?src=${encodeURIComponent(sourceKey)}&u=${encodeURIComponent(targetUrl)}`, { method: 'GET' })
        : null;
    if (edgeCache && segCacheKey) {
        const cachedSeg = await edgeCache.match(segCacheKey).catch(() => null);
        if (cachedSeg) {
            const hitHeaders = new Headers(cachedSeg.headers);
            hitHeaders.set('X-Adapter-Cache', 'HIT');
            return new Response(cachedSeg.body, { status: cachedSeg.status, headers: hitHeaders });
        }
    }

    let resp;
    let finalUrl;
    let lastFetchErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            ({ resp, finalUrl } = await fetchWithSafeRedirects(targetUrl, reqHeaders, upstreamTimeoutMs));
            lastFetchErr = null;
            if (resp.status >= 500 && attempt === 0) {
                try { await resp.body?.cancel(); } catch {}
                await sleep(250);
                continue;
            }
            break;
        } catch (err) {
            if (err?.message === 'BLOCKED_TARGET') {
                return jsonResponse({ error: '拒绝跳转到内网或非法目标地址' }, 403);
            }
            lastFetchErr = err;
            if (attempt === 0) {
                await sleep(250);
                continue;
            }
        }
    }
    if (lastFetchErr) {
        if (resolvedCacheKey) resolvedUrlCache.delete(resolvedCacheKey);
        return jsonResponse({ error: `流代理请求失败: ${lastFetchErr?.message || lastFetchErr}` }, 502);
    }

    if (!resp.ok && resp.status !== 206) {
        if (resolvedCacheKey) resolvedUrlCache.delete(resolvedCacheKey);
        return jsonResponse({ error: `上游媒体响应异常: HTTP ${resp.status}` }, resp.status);
    }

    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    const isLikelyM3u8 =
        forceM3u8Check ||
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
                childExp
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
    if (!outHeaders.has('cache-control')) {
        outHeaders.set('Cache-Control', 'public, max-age=3600');
    }
    if (edgeCache && segCacheKey && resp.status === 200) {
        const cl = parseInt(resp.headers.get('content-length') || '0', 10);
        if (!cl || cl <= MAX_CACHEABLE_SEGMENT_BYTES) {
            outHeaders.set('X-Adapter-Cache', 'MISS');
            const outResp = new Response(resp.body, { status: resp.status, headers: outHeaders });
            const putPromise = edgeCache.put(segCacheKey, outResp.clone()).catch(() => {});
            if (execCtx && typeof execCtx.waitUntil === 'function') {
                execCtx.waitUntil(putPromise);
            }
            return outResp;
        }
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
            return await handleStreamProxy(request, url, config, ctx);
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
