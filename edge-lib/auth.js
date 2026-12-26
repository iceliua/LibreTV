// edge-lib/auth.js
// Cloudflare Edge Functions 共享鉴权与响应工具

export async function sha256Hex(input) {
    const encoder = new TextEncoder();
    const data = encoder.encode(String(input));
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function validateEdgeAuth(request, env = {}) {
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
        const expectedHash = await sha256Hex(serverPassword);
        if (authHash !== expectedHash) {
            return false;
        }
    } catch (e) {
        return false;
    }

    if (timestamp) {
        const now = Date.now();
        const maxAge = 10 * 60 * 1000; // 10 分钟
        const tsNum = parseInt(timestamp, 10);
        if (isNaN(tsNum) || (now - tsNum) > maxAge) {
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
