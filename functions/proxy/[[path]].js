// functions/proxy/[[path]].js

// --- 配置 (从 Cloudflare 环境变量读取) ---
// CACHE_TTL (默认 86400)
// MAX_RECURSION (默认 5)
// USER_AGENTS_JSON (JSON 字符串数组)
// DEBUG ('true' 开启调试日志)
// PASSWORD (鉴权密码)

const MEDIA_FILE_EXTENSIONS = [
    '.mp4', '.webm', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.f4v', '.m4v', '.3gp', '.3g2', '.ts', '.mts', '.m2ts',
    '.mp3', '.wav', '.ogg', '.aac', '.m4a', '.flac', '.wma', '.alac', '.aiff', '.opus',
    '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tiff', '.svg', '.avif', '.heic'
];
const BINARY_CONTENT_TYPE_PREFIXES = ['image/', 'video/', 'audio/', 'application/octet-stream', 'font/'];
const UPSTREAM_TIMEOUT_MS = 8000;
const DOUBAN_IMAGE_CACHE_TTL = 86400; // 24 小时
const API_CACHE_TTL = 300; // 5 分钟

/**
 * 主要的 Pages Function 处理函数
 * 拦截发往 /proxy/* 的请求
 */
export async function onRequest(context) {
    const { request, env = {}, waitUntil } = context;
    const url = new URL(request.url);

    // 预检请求直接放行
    if (request.method === 'OPTIONS') {
        return onOptions(context);
    }

    const DEBUG_ENABLED = (env.DEBUG === 'true');
    const CACHE_TTL = parseInt(env.CACHE_TTL || '86400', 10);
    const MAX_RECURSION = parseInt(env.MAX_RECURSION || '5', 10);
    let USER_AGENTS = [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
    ];
    try {
        const agentsJson = env.USER_AGENTS_JSON;
        if (agentsJson) {
            const parsedAgents = JSON.parse(agentsJson);
            if (Array.isArray(parsedAgents) && parsedAgents.length > 0) {
                USER_AGENTS = parsedAgents;
            }
        }
    } catch (e) {
        logDebug(`解析环境变量 USER_AGENTS_JSON 失败: ${e.message}，使用默认值`);
    }

    function logDebug(message) {
        if (DEBUG_ENABLED) {
            console.log(`[Proxy Func] ${message}`);
        }
    }

    function createResponse(body, status = 200, headers = {}) {
        const responseHeaders = new Headers(headers);
        responseHeaders.set('Access-Control-Allow-Origin', '*');
        responseHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        responseHeaders.set('Access-Control-Allow-Headers', '*');
        return new Response(body, { status, headers: responseHeaders });
    }

    function createM3u8Response(content) {
        const isLivePlaylist = typeof content === 'string' && !content.includes('#EXT-X-ENDLIST');
        return createResponse(content, 200, {
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Cache-Control': isLivePlaylist ? 'no-store' : `public, max-age=${CACHE_TTL}`
        });
    }

    function getRandomUserAgent() {
        return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    }

    function getTargetUrlFromPath(pathname) {
        const encodedUrl = pathname.replace(/^\/proxy\//, '');
        if (!encodedUrl) return null;
        try {
            let decodedUrl = decodeURIComponent(encodedUrl);
            if (!/^https?:\/\//i.test(decodedUrl)) {
                if (/^https?:\/\//i.test(encodedUrl)) {
                    decodedUrl = encodedUrl;
                } else {
                    return null;
                }
            }
            return decodedUrl;
        } catch (e) {
            logDebug(`解码目标URL时出错: ${encodedUrl} - ${e.message}`);
            return null;
        }
    }

    function isDoubanImageUrl(target) {
        return /^https:\/\/img\d*\.doubanio\.com\//i.test(target);
    }

    function isCacheableJsonApi(target) {
        return target.includes('ac=videolist') || target.includes('ac=detail') || target.includes('movie.douban.com/j/');
    }

    function isSuspiciousEmptyOrDecoyVodList(target, content) {
        if (!target || typeof content !== 'string') return false;
        if (!(target.includes('ac=videolist') || target.includes('ac=detail'))) return false;
        if (target.includes('ids=')) return false;
        try {
            const data = JSON.parse(content);
            return Boolean(data && Array.isArray(data.list) && data.list.length <= 1);
        } catch {
            return false;
        }
    }

    function isBinaryContent(target, contentType) {
        if (isDoubanImageUrl(target)) return true;
        if (contentType) {
            const ct = contentType.toLowerCase();
            if (BINARY_CONTENT_TYPE_PREFIXES.some(prefix => ct.startsWith(prefix))) {
                return true;
            }
        }
        const lower = target.toLowerCase().split('?')[0];
        return MEDIA_FILE_EXTENSIONS.some(ext => lower.endsWith(ext));
    }

    // 验证代理请求的鉴权
    async function validateAuth(req, environment) {
        const reqUrl = new URL(req.url);
        const authHash = reqUrl.searchParams.get('auth');
        const timestamp = reqUrl.searchParams.get('t');

        const serverPassword = environment.PASSWORD;
        if (!serverPassword) {
            console.error('服务器未设置 PASSWORD 环境变量，代理访问被拒绝');
            return false;
        }

        try {
            const encoder = new TextEncoder();
            const data = encoder.encode(serverPassword);
            const hashBuffer = await crypto.subtle.digest('SHA-256', data);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            const serverPasswordHash = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

            if (!authHash || authHash !== serverPasswordHash) {
                return false;
            }
        } catch (error) {
            console.error('计算密码哈希失败:', error);
            return false;
        }

        if (timestamp) {
            const now = Date.now();
            const maxAge = 10 * 60 * 1000; // 10 分钟
            if (now - parseInt(timestamp, 10) > maxAge) {
                return false;
            }
        }

        return true;
    }

    const targetUrl = getTargetUrlFromPath(url.pathname);
    if (!targetUrl) {
        return createResponse('无效的代理请求。路径应为 /proxy/<经过编码的URL>', 400);
    }

    const isDoubanImage = isDoubanImageUrl(targetUrl);
    const allowUnauth = isDoubanImage && (request.method === 'GET' || request.method === 'HEAD');

    if (!allowUnauth) {
        const isValidAuth = await validateAuth(request, env);
        if (!isValidAuth) {
            return createResponse(JSON.stringify({
                success: false,
                error: '代理访问未授权：请检查密码配置或鉴权参数'
            }), 401, {
                'Content-Type': 'application/json'
            });
        }
    }

    // 边缘缓存（Cloudflare caches.default），去除临时 auth 和 t 参数
    const isCacheableGet = request.method === 'GET' && (isDoubanImage || isCacheableJsonApi(targetUrl));
    const edgeCacheTtl = isDoubanImage ? DOUBAN_IMAGE_CACHE_TTL : API_CACHE_TTL;
    const edgeCache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
    const edgeCacheKey = isCacheableGet
        ? new Request(`${url.origin}${url.pathname}`, { method: 'GET' })
        : null;

    if (edgeCache && edgeCacheKey) {
        try {
            const cachedResp = await edgeCache.match(edgeCacheKey);
            if (cachedResp) {
                logDebug(`[Edge Cache HIT] ${targetUrl}`);
                return cachedResp;
            }
        } catch (cacheErr) {
            logDebug(`读取边缘缓存失败: ${cacheErr.message}`);
        }
    }

    function getBaseUrl(urlStr) {
        try {
            const parsedUrl = new URL(urlStr);
            if (!parsedUrl.pathname || parsedUrl.pathname === '/') {
                return `${parsedUrl.origin}/`;
            }
            const pathParts = parsedUrl.pathname.split('/');
            pathParts.pop();
            return `${parsedUrl.origin}${pathParts.join('/')}/`;
        } catch (e) {
            const lastSlashIndex = urlStr.lastIndexOf('/');
            return lastSlashIndex > urlStr.indexOf('://') + 2 ? urlStr.substring(0, lastSlashIndex + 1) : urlStr + '/';
        }
    }

    function resolveUrl(baseUrl, relativeUrl) {
        if (/^https?:\/\//i.test(relativeUrl)) {
            return relativeUrl;
        }
        try {
            return new URL(relativeUrl, baseUrl).toString();
        } catch (e) {
            if (relativeUrl.startsWith('/')) {
                const urlObj = new URL(baseUrl);
                return `${urlObj.origin}${relativeUrl}`;
            }
            return `${baseUrl.replace(/\/[^/]*$/, '/')}${relativeUrl}`;
        }
    }

    function rewriteUrlToProxy(target) {
        const auth = url.searchParams.get('auth');
        const t = url.searchParams.get('t');
        const base = `/proxy/${encodeURIComponent(target)}`;
        if (auth) {
            return `${base}?auth=${encodeURIComponent(auth)}${t ? `&t=${encodeURIComponent(t)}` : ''}`;
        }
        return base;
    }

    async function fetchUpstream(target) {
        const headers = new Headers({
            'User-Agent': getRandomUserAgent(),
            'Accept': isDoubanImageUrl(target) ? 'image/avif,image/webp,image/*,*/*;q=0.8' : '*/*',
            'Accept-Language': request.headers.get('Accept-Language') || 'zh-CN,zh;q=0.9,en;q=0.8',
            'Referer': (isDoubanImageUrl(target) || target.includes('douban.com'))
                ? 'https://movie.douban.com/'
                : `${new URL(target).origin}/`
        });

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

        try {
            logDebug(`请求上游: ${target}`);
            const response = await fetch(target, {
                headers,
                redirect: 'follow',
                signal: controller.signal
            });
            clearTimeout(timeoutId);

            if (!response.ok) {
                throw new Error(`HTTP error ${response.status}: ${response.statusText}. URL: ${target}`);
            }

            const contentType = response.headers.get('Content-Type') || '';
            if (isBinaryContent(target, contentType)) {
                const buffer = await response.arrayBuffer();
                return { isBinary: true, body: buffer, contentType, responseHeaders: response.headers };
            }

            const content = await response.text();
            return { isBinary: false, content, contentType, responseHeaders: response.headers };
        } catch (error) {
            clearTimeout(timeoutId);
            throw new Error(`请求目标URL失败 ${target}: ${error.name === 'AbortError' ? '上游请求超时' : error.message}`);
        }
    }

    function isM3u8Content(content, contentType) {
        if (contentType && (contentType.includes('application/vnd.apple.mpegurl') || contentType.includes('application/x-mpegurl') || contentType.includes('audio/mpegurl'))) {
            return true;
        }
        return content && typeof content === 'string' && content.trim().startsWith('#EXTM3U');
    }

    function processKeyLine(line, baseUrl) {
        return line.replace(/URI="([^"]+)"/, (match, uri) => {
            const absoluteUri = resolveUrl(baseUrl, uri);
            return `URI="${rewriteUrlToProxy(absoluteUri)}"`;
        });
    }

    function processMapLine(line, baseUrl) {
        return line.replace(/URI="([^"]+)"/, (match, uri) => {
            const absoluteUri = resolveUrl(baseUrl, uri);
            return `URI="${rewriteUrlToProxy(absoluteUri)}"`;
        });
    }

    function processMediaPlaylist(playlistUrl, content) {
        const baseUrl = getBaseUrl(playlistUrl);
        const lines = content.split('\n');
        const output = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line && i === lines.length - 1) {
                output.push(line);
                continue;
            }
            if (!line) continue;

            if (line.startsWith('#EXT-X-KEY')) {
                output.push(processKeyLine(line, baseUrl));
                continue;
            }
            if (line.startsWith('#EXT-X-MAP')) {
                output.push(processMapLine(line, baseUrl));
                continue;
            }
            if (line.startsWith('#EXTINF')) {
                output.push(line);
                continue;
            }
            if (!line.startsWith('#')) {
                const absoluteUrl = resolveUrl(baseUrl, line);
                output.push(rewriteUrlToProxy(absoluteUrl));
                continue;
            }
            output.push(line);
        }
        return output.join('\n');
    }

    async function processM3u8Content(playlistUrl, content, recursionDepth = 0) {
        if (content.includes('#EXT-X-STREAM-INF') || content.includes('#EXT-X-MEDIA:')) {
            return await processMasterPlaylist(playlistUrl, content, recursionDepth);
        }
        return processMediaPlaylist(playlistUrl, content);
    }

    async function processMasterPlaylist(masterUrl, content, recursionDepth) {
        if (recursionDepth > MAX_RECURSION) {
            throw new Error(`处理主列表时递归层数过多 (${MAX_RECURSION}): ${masterUrl}`);
        }

        const baseUrl = getBaseUrl(masterUrl);
        const lines = content.split('\n');
        let highestBandwidth = -1;
        let bestVariantUrl = '';

        for (let i = 0; i < lines.length; i++) {
            if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
                const bandwidthMatch = lines[i].match(/BANDWIDTH=(\d+)/);
                const currentBandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;

                let variantUriLine = '';
                for (let j = i + 1; j < lines.length; j++) {
                    const line = lines[j].trim();
                    if (line && !line.startsWith('#')) {
                        variantUriLine = line;
                        i = j;
                        break;
                    }
                }

                if (variantUriLine && currentBandwidth >= highestBandwidth) {
                    highestBandwidth = currentBandwidth;
                    bestVariantUrl = resolveUrl(baseUrl, variantUriLine);
                }
            }
        }

        if (!bestVariantUrl) {
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                if (line && !line.startsWith('#') && (line.endsWith('.m3u8') || line.includes('.m3u8?'))) {
                    bestVariantUrl = resolveUrl(baseUrl, line);
                    break;
                }
            }
        }

        if (!bestVariantUrl) {
            return processMediaPlaylist(masterUrl, content);
        }

        const upstream = await fetchUpstream(bestVariantUrl);
        if (upstream.isBinary || !isM3u8Content(upstream.content, upstream.contentType)) {
            return processMediaPlaylist(bestVariantUrl, upstream.content || '');
        }
        return await processM3u8Content(bestVariantUrl, upstream.content, recursionDepth + 1);
    }

    function putInEdgeCache(resp) {
        if (!edgeCache || !edgeCacheKey) return;
        try {
            const p = edgeCache.put(edgeCacheKey, resp.clone());
            if (typeof waitUntil === 'function') {
                waitUntil(p);
            }
        } catch (cacheErr) {
            logDebug(`写入边缘缓存失败: ${cacheErr.message}`);
        }
    }

    try {
        // KV 缓存（仅非二进制文本内容）
        let kvNamespace = null;
        if (!isDoubanImage && env.LIBRETV_PROXY_KV) {
            kvNamespace = env.LIBRETV_PROXY_KV;
        }

        if (kvNamespace) {
            try {
                const cachedDataJson = await kvNamespace.get(`proxy_raw:${targetUrl}`);
                if (cachedDataJson) {
                    const cachedData = JSON.parse(cachedDataJson);
                    const content = cachedData.body;
                    let headers = {};
                    try { headers = JSON.parse(cachedData.headers); } catch (e) {}
                    const contentType = headers['content-type'] || headers['Content-Type'] || '';
                    if (isM3u8Content(content, contentType)) {
                        const processedM3u8 = await processM3u8Content(targetUrl, content, 0);
                        return createM3u8Response(processedM3u8);
                    }
                    const kvResp = createResponse(content, 200, headers);
                    putInEdgeCache(kvResp);
                    return kvResp;
                }
            } catch (kvError) {
                logDebug(`从 KV 读取缓存失败: ${kvError.message}`);
            }
        }

        const upstream = await fetchUpstream(targetUrl);

        // 二进制响应（图片/音视频分片）直接以原始字节流返回，绝不经 text() 解码
        if (upstream.isBinary) {
            const finalHeaders = new Headers();
            finalHeaders.set('Content-Type', upstream.contentType || 'application/octet-stream');
            finalHeaders.set('Cache-Control', `public, max-age=${edgeCacheTtl}`);
            finalHeaders.set('Access-Control-Allow-Origin', '*');
            finalHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
            finalHeaders.set('Access-Control-Allow-Headers', '*');
            const binaryResp = new Response(upstream.body, { status: 200, headers: finalHeaders });
            putInEdgeCache(binaryResp);
            return binaryResp;
        }

        const isLiveM3u8 = isM3u8Content(upstream.content, upstream.contentType) && !upstream.content.includes('#EXT-X-ENDLIST');
        const isDecoyVod = isSuspiciousEmptyOrDecoyVodList(targetUrl, upstream.content);
        if (kvNamespace && !isLiveM3u8 && !isDecoyVod) {
            try {
                const headersToCache = {};
                upstream.responseHeaders.forEach((value, key) => {
                    headersToCache[key.toLowerCase()] = value;
                });
                const kvTask = kvNamespace.put(
                    `proxy_raw:${targetUrl}`,
                    JSON.stringify({ body: upstream.content, headers: JSON.stringify(headersToCache) }),
                    { expirationTtl: CACHE_TTL }
                );
                if (typeof waitUntil === 'function') {
                    waitUntil(kvTask);
                }
            } catch (kvError) {
                logDebug(`写入 KV 缓存失败: ${kvError.message}`);
            }
        }

        if (isM3u8Content(upstream.content, upstream.contentType)) {
            const processedM3u8 = await processM3u8Content(targetUrl, upstream.content, 0);
            return createM3u8Response(processedM3u8);
        }

        const shouldCacheText = isCacheableGet && !isDecoyVod;
        const finalHeaders = new Headers(upstream.responseHeaders);
        finalHeaders.delete('content-encoding');
        finalHeaders.delete('content-length');
        finalHeaders.set('Cache-Control', shouldCacheText ? `public, max-age=${edgeCacheTtl}` : 'no-store');
        finalHeaders.set('Access-Control-Allow-Origin', '*');
        finalHeaders.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
        finalHeaders.set('Access-Control-Allow-Headers', '*');
        const textResp = new Response(upstream.content, { status: 200, headers: finalHeaders });
        if (shouldCacheText) {
            putInEdgeCache(textResp);
        }
        return textResp;
    } catch (error) {
        logDebug(`处理代理请求时发生错误: ${error.message}`);
        return createResponse(`代理处理错误: ${error.message}`, 500);
    }
}

export async function onOptions() {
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
