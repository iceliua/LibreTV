// 搜索相关性与防垃圾抓取工具
const TRAD_TO_SIMP_MAP = {
    '體': '体', '國': '国', '華': '华', '電': '电', '視': '视', '劇': '剧', '動': '动',
    '遊': '游', '戲': '戏', '愛': '爱', '戀': '恋', '傳': '传', '戰': '战', '鬥': '斗',
    '龍': '龙', '鳳': '凤', '風': '风', '雲': '云', '無': '无', '雙': '双', '萬': '万',
    '與': '与', '為': '为', '這': '这', '個': '个', '們': '们', '來': '来', '時': '时',
    '間': '间', '說': '说', '開': '开', '關': '关', '機': '机', '長': '长', '門': '门',
    '問': '问', '東': '东', '車': '车', '馬': '马', '鳥': '鸟', '魚': '鱼', '飛': '飞',
    '學': '学', '實': '实', '書': '书', '寫': '写', '畫': '画', '語': '语', '話': '话',
    '記': '记', '憶': '忆', '夢': '梦', '漢': '汉', '邊': '边', '緣': '缘', '過': '过',
    '進': '进', '還': '还', '遠': '远', '達': '达', '選': '选', '點': '点', '線': '线',
    '網': '网', '絡': '络', '終': '终', '結': '结', '絕': '绝', '對': '对', '師': '师',
    '親': '亲', '兒': '儿', '歲': '岁', '幾': '几', '後': '后', '裡': '里', '裏': '里',
    '發': '发', '見': '见', '現': '现', '異': '异', '殺': '杀', '護': '护', '衛': '卫',
    '鐵': '铁', '鋼': '钢', '銀': '银', '銅': '铜', '鏡': '镜', '鐘': '钟', '錄': '录',
    '寶': '宝', '島': '岛', '嶺': '岭', '險': '险', '難': '难', '離': '离', '歸': '归',
    '榮': '荣', '勝': '胜', '敗': '败', '聲': '声', '響': '响', '聽': '听', '觀': '观',
    '歡': '欢', '樂': '乐', '場': '场', '館': '馆', '處': '处', '號': '号', '碼': '码',
    '業': '业', '義': '义', '藝': '艺', '術': '术', '醫': '医', '藥': '药', '總': '总',
    '統': '统', '隊': '队', '軍': '军', '偵': '侦', '懸': '悬', '驚': '惊', '災': '灾',
    '滅': '灭', '別': '别', '復': '复', '聯': '联', '俠': '侠', '盜': '盗', '賊': '贼',
    '騙': '骗', '賭': '赌', '聖': '圣', '宮': '宫', '樓': '楼', '蘭': '兰', '紅': '红',
    '藍': '蓝', '綠': '绿', '黃': '黄', '顏': '颜', '麗': '丽', '優': '优', '廣': '广',
    '鄉': '乡', '鎮': '镇', '區': '区', '縣': '县', '灣': '湾', '臺': '台', '歐': '欧',
    '亞': '亚', '韓': '韩', '櫻': '樱', '創': '创', '紀': '纪', '鏈': '链', '鎖': '锁',
    '鑰': '钥', '熱': '热', '輝': '辉', '閃': '闪', '擊': '击', '腳': '脚', '頂': '顶',
    '極': '极', '飆': '飙', '謎': '谜', '圖': '图', '騰': '腾', '靈': '灵', '覺': '觉',
    '變': '变', '剛': '刚', '龐': '庞', '貝': '贝', '爾': '尔', '薩': '萨', '萊': '莱',
    '奧': '奥', '運': '运', '會': '会', '議': '议', '證': '证', '據': '据', '審': '审',
    '獄': '狱', '監': '监', '蹤': '踪', '獵': '猎', '鷹': '鹰', '貓': '猫', '頭': '头',
    '鯨': '鲸', '鯊': '鲨', '獅': '狮'
};

function toSimplifiedBasic(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        out += TRAD_TO_SIMP_MAP[ch] || ch;
    }
    return out;
}

function normalizeSearchText(str) {
    if (!str) return '';
    return toSimplifiedBasic(String(str).toLowerCase().trim())
        .replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
}

function tokenizeQuery(query) {
    if (!query) return [];
    return toSimplifiedBasic(String(query).toLowerCase().trim())
        .split(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/)
        .map(t => t.trim())
        .filter(Boolean);
}

function scoreSearchResult(item, query) {
    if (!item || !query) return 0;
    const rawQuery = String(query).toLowerCase().trim();
    const rawTitle = String(item.vod_name || '').toLowerCase().trim();
    if (!rawQuery || !rawTitle) return 0;

    const normQuery = normalizeSearchText(rawQuery);
    const normTitle = normalizeSearchText(rawTitle);
    if (!normQuery || !normTitle) return 0;

    let baseScore = 0;

    if (rawTitle === rawQuery) {
        baseScore = 1000;
    } else if (normTitle === normQuery) {
        baseScore = 900;
    } else if (normTitle.startsWith(normQuery)) {
        baseScore = 750;
    } else if (normTitle.includes(normQuery)) {
        baseScore = 600;
    } else {
        const tokens = tokenizeQuery(rawQuery);
        if (tokens.length >= 2 && tokens.every(t => normTitle.includes(t))) {
            baseScore = 400;
        } else {
            const normSub = normalizeSearchText(item.vod_sub || '');
            if (normSub && normSub.includes(normQuery)) {
                baseScore = 250;
            } else {
                const actor = String(item.vod_actor || '').toLowerCase();
                const director = String(item.vod_director || '').toLowerCase();
                if (actor.includes(rawQuery) || director.includes(rawQuery)) {
                    baseScore = 120;
                }
            }
        }
    }

    if (baseScore === 0) return 0;

    // 长度越接近越靠前（0..30）
    const lenDiff = Math.abs(normTitle.length - normQuery.length);
    const lenBonus = Math.max(0, 30 - Math.min(30, lenDiff * 2));

    // 年份越新越靠前（0..10）
    const year = parseInt(item.vod_year, 10);
    let yearBonus = 0;
    if (!isNaN(year) && year >= 1990 && year <= 2030) {
        yearBonus = Math.round(((year - 1990) / 40) * 10);
    }

    return baseScore + lenBonus + yearBonus;
}

const SearchUtils = {
    normalizeSearchText,
    scoreSearchResult
};

if (typeof window !== 'undefined') {
    window.SearchUtils = SearchUtils;
}

// 内存搜索缓存（3分钟有效）
const SEARCH_CACHE_TTL_MS = 3 * 60 * 1000;
const SEARCH_TIMEOUT_MS = (typeof AGGREGATED_SEARCH_CONFIG !== 'undefined' && AGGREGATED_SEARCH_CONFIG.timeout) ? AGGREGATED_SEARCH_CONFIG.timeout : 5000;
const searchResultCache = new Map();

function getCachedSearch(key) {
    const entry = searchResultCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > SEARCH_CACHE_TTL_MS) {
        searchResultCache.delete(key);
        return null;
    }
    return entry.data;
}

function setCachedSearch(key, data) {
    if (searchResultCache.size > 100) {
        const oldestKey = searchResultCache.keys().next().value;
        searchResultCache.delete(oldestKey);
    }
    searchResultCache.set(key, {
        timestamp: Date.now(),
        data
    });
}

async function fetchJsonWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const proxiedUrl = await (typeof window !== 'undefined' && window.ProxyAuth?.addAuthToProxyUrl
            ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
            : Promise.resolve(PROXY_URL + encodeURIComponent(url)));

        const response = await fetch(proxiedUrl, {
            headers: API_CONFIG.search.headers,
            signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
            return null;
        }

        const text = await response.text();
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch (parseError) {
            // 非 JSON（如 HTML 防爬虫验证页）直接忽略
            return null;
        }
    } catch (error) {
        clearTimeout(timeoutId);
        throw error;
    }
}

async function searchByAPIAndKeyWord(apiId, query, options = {}) {
    try {
        const trimmedQuery = String(query || '').trim();
        if (!trimmedQuery) return [];

        const configuredMax = (API_CONFIG && API_CONFIG.search && API_CONFIG.search.maxPages) ? API_CONFIG.search.maxPages : 2;
        const maxPages = Math.min(Math.max(1, options.maxPages || configuredMax), 2);
        const timeoutMs = options.timeoutMs || SEARCH_TIMEOUT_MS;
        const cacheKey = `${apiId}::${trimmedQuery}::${maxPages}`;

        if (!options.bypassCache) {
            const cached = getCachedSearch(cacheKey);
            if (cached !== null) {
                return cached;
            }
        }

        let apiUrl, apiName, apiBaseUrl, customApiUrl;

        // 处理自定义API
        if (apiId.startsWith('custom_')) {
            const customIndex = apiId.replace('custom_', '');
            const customApi = getCustomApiInfo(customIndex);
            if (!customApi) return [];

            apiBaseUrl = customApi.url;
            customApiUrl = customApi.url;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(trimmedQuery);
            apiName = customApi.name;
        } else {
            // 内置API
            if (!API_SITES[apiId]) return [];
            apiBaseUrl = API_SITES[apiId].api;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(trimmedQuery);
            apiName = API_SITES[apiId].name;
        }

        const data = await fetchJsonWithTimeout(apiUrl, timeoutMs);

        if (!data || !data.list || !Array.isArray(data.list) || data.list.length === 0) {
            if (!options.bypassCache) setCachedSearch(cacheKey, []);
            return [];
        }

        const decorateAndFilter = (list) => {
            const out = [];
            for (const item of list) {
                const score = scoreSearchResult(item, trimmedQuery);
                if (score <= 0) continue;
                out.push({
                    ...item,
                    _relevanceScore: score,
                    source_name: apiName,
                    source_code: apiId,
                    api_url: customApiUrl
                });
            }
            return out;
        };

        // 处理并过滤第一页结果
        const results = decorateAndFilter(data.list);

        // 防垃圾抓取保护：仅当总页数合理 (<= 20) 且第一页确实有相关结果时，才拉取第 2 页
        const pageCount = parseInt(data.pagecount, 10) || 1;
        const canFetchMore = pageCount > 1 && pageCount <= 20 && results.length > 0 && maxPages > 1;

        if (canFetchMore) {
            const pagesToFetch = Math.min(pageCount - 1, maxPages - 1);
            const additionalPagePromises = [];

            for (let page = 2; page <= pagesToFetch + 1; page++) {
                const pageUrl = apiBaseUrl + API_CONFIG.search.pagePath
                    .replace('{query}', encodeURIComponent(trimmedQuery))
                    .replace('{page}', page);

                const pagePromise = fetchJsonWithTimeout(pageUrl, timeoutMs)
                    .then(pageData => {
                        if (!pageData || !pageData.list || !Array.isArray(pageData.list)) return [];
                        return decorateAndFilter(pageData.list);
                    })
                    .catch(error => {
                        console.warn(`API ${apiId} 第${page}页搜索失败:`, error);
                        return [];
                    });

                additionalPagePromises.push(pagePromise);
            }

            const additionalResults = await Promise.all(additionalPagePromises);
            additionalResults.forEach(pageResults => {
                if (pageResults.length > 0) {
                    results.push(...pageResults);
                }
            });
        }

        results.sort((a, b) => (b._relevanceScore || 0) - (a._relevanceScore || 0));

        if (!options.bypassCache) {
            setCachedSearch(cacheKey, results);
        }

        return results;
    } catch (error) {
        console.warn(`API ${apiId} 搜索失败:`, error);
        return [];
    }
}
