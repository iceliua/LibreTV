// edge-lib/auth.js
// Cloudflare Edge Functions 共享鉴权与响应工具

let cachedPasswordRaw = null;
let cachedPasswordHash = '';

export async function sha256Hex(input) {
    const encoder = new TextEncoder();
    const data = encoder.encode(String(input));
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function getCachedPasswordHash(serverPassword) {
    const raw = String(serverPassword || '');
    if (!raw) return '';
    if (cachedPasswordRaw === raw && cachedPasswordHash) {
        return cachedPasswordHash;
    }
    const hash = await sha256Hex(raw);
    cachedPasswordRaw = raw;
    cachedPasswordHash = hash;
    return hash;
}

export function timingSafeEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const encoder = new TextEncoder();
    const ba = encoder.encode(a);
    const bb = encoder.encode(b);
    if (ba.length !== bb.length) return false;
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.timingSafeEqual === 'function') {
        return crypto.subtle.timingSafeEqual(ba, bb);
    }
    let diff = 0;
    for (let i = 0; i < ba.length; i++) {
        diff |= ba[i] ^ bb[i];
    }
    return diff === 0;
}

export async function validateEdgeAuth(request, env = {}, options = {}) {
    const serverPassword = env.PASSWORD;
    if (!serverPassword) {
        return false;
    }

    const reqUrl = new URL(request.url);
    const authHash = reqUrl.searchParams.get('auth');
    const timestamp = reqUrl.searchParams.get('t');

    if (!authHash) {
        return false;
    }

    try {
        const expectedHash = await getCachedPasswordHash(serverPassword);
        if (!timingSafeEqualStr(authHash, expectedHash)) {
            return false;
        }
    } catch (e) {
        return false;
    }

    if (timestamp !== null && timestamp !== '') {
        const now = Date.now();
        const maxAgeMs = typeof options.maxAgeMs === 'number' && options.maxAgeMs > 0
            ? options.maxAgeMs
            : 10 * 60 * 1000; // 默认 10 分钟
        const maxFutureSkewMs = 5 * 60 * 1000; // 允许 5 分钟时钟偏差
        const tsNum = parseInt(timestamp, 10);
        if (!Number.isFinite(tsNum) || String(tsNum) !== timestamp.trim()) {
            return false;
        }
        if ((now - tsNum) > maxAgeMs || (tsNum - now) > maxFutureSkewMs) {
            return false;
        }
    }

    return true;
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
    const headers = new Headers(extraHeaders);
    headers.set('Content-Type', 'application/json; charset=utf-8');
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', '*');
    return new Response(JSON.stringify(data), { status, headers });
}

export function corsPreflightResponse() {
    return new Response(null, {
        status: 204,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Max-Age': '86400'
        }
    });
}
