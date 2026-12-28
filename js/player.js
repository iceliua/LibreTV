const selectedAPIs = JSON.parse(localStorage.getItem('selectedAPIs') || '[]');
const customAPIs = JSON.parse(localStorage.getItem('customAPIs') || '[]'); // 存储自定义API列表

// 安全校验同源返回链接（兼容旧版双重编码）
function sanitizeSameOriginReturnUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    let candidate = rawUrl;
    for (let i = 0; i < 2; i++) {
        try {
            const decoded = decodeURIComponent(candidate);
            if (decoded === candidate) break;
            candidate = decoded;
        } catch {
            break;
        }
    }
    try {
        const parsed = new URL(candidate, window.location.origin);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === window.location.origin) {
            return parsed.href;
        }
    } catch {}
    return '';
}

// 改进返回功能
function goBack(event) {
    // 防止默认链接行为
    if (event) event.preventDefault();
    
    // 1. 优先检查URL参数中的returnUrl（校验同源防 javascript:/开放重定向）
    const urlParams = new URLSearchParams(window.location.search);
    const returnUrl = urlParams.get('returnUrl');
    
    if (returnUrl) {
        const safeUrl = sanitizeSameOriginReturnUrl(returnUrl);
        if (safeUrl) {
            window.location.href = safeUrl;
            return;
        }
    }
    
    // 2. 检查localStorage中保存的lastPageUrl
    const lastPageUrl = localStorage.getItem('lastPageUrl');
    const safeLastPage = sanitizeSameOriginReturnUrl(lastPageUrl);
    if (safeLastPage && safeLastPage !== window.location.href) {
        window.location.href = safeLastPage;
        return;
    }
    
    // 3. 检查是否是从搜索页面进入的播放器
    const referrer = document.referrer;
    
    // 检查 referrer 是否包含搜索参数
    if (referrer && (referrer.includes('/s=') || referrer.includes('?s='))) {
        const safeReferrer = sanitizeSameOriginReturnUrl(referrer);
        if (safeReferrer) {
            window.location.href = safeReferrer;
            return;
        }
    }
    
    // 4. 如果是在iframe中打开的，尝试关闭iframe
    if (window.self !== window.top) {
        try {
            // 尝试调用父窗口的关闭播放器函数
            window.parent.closeVideoPlayer && window.parent.closeVideoPlayer();
            return;
        } catch (e) {
            console.error('调用父窗口closeVideoPlayer失败:', e);
        }
    }
    
    // 5. 无法确定上一页，则返回首页
    if (!referrer || referrer === '') {
        window.location.href = '/';
        return;
    }
    
    // 6. 以上都不满足，使用默认行为：返回上一页
    window.history.back();
}

// 页面加载时保存当前URL到localStorage，作为返回目标
window.addEventListener('load', function () {
    // 保存前一页面URL
    if (document.referrer && document.referrer !== window.location.href) {
        localStorage.setItem('lastPageUrl', document.referrer);
    }

    // 提取当前URL中的重要参数，以便在需要时能够恢复当前页面
    const urlParams = new URLSearchParams(window.location.search);
    const videoId = urlParams.get('id');
    const sourceCode = urlParams.get('source');

    if (videoId && sourceCode) {
        // 保存当前播放状态，以便其他页面可以返回
        localStorage.setItem('currentPlayingId', videoId);
        localStorage.setItem('currentPlayingSource', sourceCode);
    }
});


// =================================
// ============== PLAYER ==========
// =================================
// 全局变量
let currentVideoTitle = '';
let currentEpisodeIndex = 0;
let art = null; // 用于 ArtPlayer 实例
let currentHls = null; // 跟踪当前HLS实例
let currentEpisodes = [];
let currentEpisodeLabels = [];
let currentVideoIsVariety = false;
let varietyMainOnly = false;
let episodesReversed = false;
let autoplayEnabled = true; // 默认开启自动连播
let videoHasEnded = false; // 跟踪视频是否已经自然结束
let userClickedPosition = null; // 记录用户点击的位置
let shortcutHintTimeout = null; // 用于控制快捷键提示显示时间
let adFilteringEnabled = true; // 默认开启广告过滤
let progressSaveInterval = null; // 定期保存进度的计时器
let currentVideoUrl = ''; // 记录当前实际的视频URL
let autoFailoverEnabled = true; // 自动切源开关（默认开启）
let currentGroupSources = []; // 同片候选源列表（供自动切源与换源弹窗复用）
let failedSourceCodes = new Set(); // 已失败/卡顿的源
let lastExpiredRefreshKey = ''; // 防止 403 过期自动刷新死循环
let stallWatchdogTimer = null;
let startupWatchdogTimer = null;
let qualityDropTimer = null;
let lastCloudProgressPushAt = 0;
let hasCheckedProgressQuota = false;
let pendingResumeTime = 0; // 自动切源后需要续播的秒数
let isAutoSwitching = false;
let skipIntroSeconds = 0;
let skipOutroSeconds = 0;
let outroTriggeredEpisodeIndex = -1;
const isWebkit = (typeof window.webkitConvertPointFromNodeToPage === 'function')
Artplayer.FULLSCREEN_WEB_IN_BODY = true;

function normalizeTitleForMatch(str) {
    if (!str) return '';
    return String(str).toLowerCase().trim()
        .replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
}

function getSkipSettingsKey() {
    return 'skipSettings_' + normalizeTitleForMatch(currentVideoTitle || 'default');
}

function loadSkipSettings() {
    skipIntroSeconds = 0;
    skipOutroSeconds = 0;
    try {
        const raw = localStorage.getItem(getSkipSettingsKey());
        if (raw) {
            const obj = JSON.parse(raw);
            skipIntroSeconds = Math.max(0, parseInt(obj.intro, 10) || 0);
            skipOutroSeconds = Math.max(0, parseInt(obj.outro, 10) || 0);
        }
    } catch {}
    const introInput = document.getElementById('skipIntroInput');
    const outroInput = document.getElementById('skipOutroInput');
    if (introInput) introInput.value = skipIntroSeconds > 0 ? String(skipIntroSeconds) : '';
    if (outroInput) outroInput.value = skipOutroSeconds > 0 ? String(skipOutroSeconds) : '';
}

function saveSkipSettings() {
    const introInput = document.getElementById('skipIntroInput');
    const outroInput = document.getElementById('skipOutroInput');
    skipIntroSeconds = Math.max(0, parseInt(introInput?.value || '0', 10) || 0);
    skipOutroSeconds = Math.max(0, parseInt(outroInput?.value || '0', 10) || 0);
    try {
        localStorage.setItem(getSkipSettingsKey(), JSON.stringify({
            intro: skipIntroSeconds,
            outro: skipOutroSeconds
        }));
        if (window.CloudSync && typeof window.CloudSync.schedulePush === 'function') {
            window.CloudSync.schedulePush();
        }
    } catch {}
}

let playerAbortController = null;
let mediaAbortController = null;
let slowLoadTimer = null;
let currentBrightness = 1.0;
let probedGroupSources = [];
let probedGroupSourcesAt = 0;
let playerSourceProbeRunning = false;
let currentPlaybackMode = 'm3u8';
let manualSourceLocked = false;
let autoUpgradedBitrate = false;
const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;

function formatPlayerBitrate(probe) {
    if (!probe) return '';
    const kbps = Number(probe.bitrateKbps) || 0;
    if (probe.isDirectVideo && kbps <= 0) return '原画';
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)}M`;
    if (kbps > 0) return `${Math.round(kbps)}K`;
    return '';
}

function getBitrateBadgeClass(probe) {
    const kbps = Number(probe?.bitrateKbps) || 0;
    if (probe?.isDirectVideo || kbps >= 8000) return 'res-bitrate-ultra';
    if (kbps >= 3500) return 'res-bitrate-high';
    if (kbps >= 1800) return 'res-bitrate-mid';
    return 'res-bitrate-low';
}

function getProbeQualityScore(r) {
    if (!r) return 0;
    const explicit = Number(r.qualityScore) || 0;
    if (explicit > 0) return explicit;
    const kbps = Number(r.bitrateKbps) || 0;
    if (kbps > 0) return kbps;
    if (r.isDirectVideo) {
        const size = Number(r.fileSizeBytes) || 0;
        if (size >= 1500 * 1024 * 1024) return 15000;
        if (size >= 300 * 1024 * 1024) return 8000;
        return 5000;
    }
    const baseMap = { 4: 12000, 3: 3000, 2: 1500, 1: 700, 0: 0 };
    return baseMap[Number(r.resolutionRank) || 0] || 0;
}

function compareProbeByQuality(a, b) {
    const bucketA = Math.round(getProbeQualityScore(a) / 300);
    const bucketB = Math.round(getProbeQualityScore(b) / 300);
    if (bucketB !== bucketA) return bucketB - bucketA;
    if ((b?.resolutionRank || 0) !== (a?.resolutionRank || 0)) {
        return (b?.resolutionRank || 0) - (a?.resolutionRank || 0);
    }
    if (Boolean(a?.corsOk) !== Boolean(b?.corsOk)) return a?.corsOk ? -1 : 1;
    const msA = (a && a.ms >= 0) ? a.ms : 999999;
    const msB = (b && b.ms >= 0) ? b.ms : 999999;
    return msA - msB;
}

function detectPlaybackType(rawUrl) {
    const urlStr = String(rawUrl || '').trim();
    if (!urlStr) return 'm3u8';
    if (/[?&]fmt=direct(?:&|$)/i.test(urlStr)) return 'direct';
    if (/\.m3u8(\?|$|#)/i.test(urlStr) || /[?&]ext=\.m3u8(?:&|$)/i.test(urlStr)) return 'm3u8';

    let checked = urlStr;
    try {
        const parsed = new URL(urlStr, window.location.origin);
        const embedded = parsed.searchParams.get('u');
        if (embedded) {
            checked = embedded;
        } else if (parsed.pathname.includes('/proxy/')) {
            const idx = parsed.pathname.indexOf('/proxy/');
            try { checked = decodeURIComponent(parsed.pathname.slice(idx + 7)); } catch {}
        }
    } catch {}

    if (/[?&]ext=\.(mp4|mkv|webm|mov|m4v)(?:&|$)/i.test(urlStr)) return 'direct';
    if (/\.(mp4|mkv|webm|mov|m4v)(\?|$|#)/i.test(checked)) return 'direct';
    if (/\.m3u8(\?|$|#)/i.test(checked)) return 'm3u8';
    return 'm3u8';
}

function loadGroupSourcesForPlayer(currentSourceCode) {
    currentGroupSources = [];
    probedGroupSources = [];
    probedGroupSourcesAt = 0;
    failedSourceCodes = new Set();
    if (currentSourceCode) failedSourceCodes.add(String(currentSourceCode));
    try {
        const raw = localStorage.getItem('currentGroupSources');
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.sources)) {
            const storedNorm = normalizeTitleForMatch(parsed.title || '');
            const curNorm = normalizeTitleForMatch(currentVideoTitle || '');
            if (!storedNorm || !curNorm || storedNorm === curNorm || storedNorm.includes(curNorm) || curNorm.includes(storedNorm)) {
                currentGroupSources = parsed.sources;
                if (Array.isArray(parsed.probedResults) && parsed.probedAt && (Date.now() - Number(parsed.probedAt) < PROBE_CACHE_TTL_MS)) {
                    probedGroupSources = parsed.probedResults.filter(r => r && r.ok);
                    probedGroupSourcesAt = Number(parsed.probedAt) || 0;
                }
            }
        }
    } catch {}
}

function persistProbedGroupSources(results) {
    probedGroupSources = Array.isArray(results) ? results.filter(r => r && r.ok) : [];
    probedGroupSources.sort(compareProbeByQuality);
    probedGroupSourcesAt = Date.now();
    try {
        const raw = localStorage.getItem('currentGroupSources');
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') {
                parsed.probedResults = probedGroupSources;
                parsed.probedAt = probedGroupSourcesAt;
                localStorage.setItem('currentGroupSources', JSON.stringify(parsed));
            }
        }
    } catch {}
}

function clearWatchdogs() {
    if (stallWatchdogTimer) {
        clearTimeout(stallWatchdogTimer);
        stallWatchdogTimer = null;
    }
    if (startupWatchdogTimer) {
        clearTimeout(startupWatchdogTimer);
        startupWatchdogTimer = null;
    }
    if (qualityDropTimer) {
        clearTimeout(qualityDropTimer);
        qualityDropTimer = null;
    }
}

function getSafeCustomApiInfo(idx) {
    if (typeof getCustomApiInfo === 'function') return getCustomApiInfo(idx);
    const n = parseInt(idx, 10);
    if (isNaN(n) || n < 0) return null;
    try {
        const fresh = JSON.parse(localStorage.getItem('customAPIs') || '[]');
        if (Array.isArray(fresh) && fresh[n]) return fresh[n];
    } catch {}
    if (n < customAPIs.length) return customAPIs[n];
    return null;
}

async function tryRefreshExpiredAdapterUrl(resumePos) {
    try {
        const curParams = new URLSearchParams(window.location.search);
        const srcCode = curParams.get('source') || localStorage.getItem('currentSourceCode') || localStorage.getItem('currentPlayingSource') || '';
        const vid = curParams.get('id') || '';
        const key = `${srcCode}::${vid}::${currentEpisodeIndex}`;
        if (!srcCode || !vid || lastExpiredRefreshKey === key) return false;
        lastExpiredRefreshKey = key;
        pendingResumeTime = resumePos || 0;
        if (typeof showToast === 'function') {
            showToast('播放链接已过期，正在自动刷新...', 'info');
        }
        const prevUrl = currentVideoUrl;
        await switchToResource(srcCode, vid, true);
        return Boolean(currentVideoUrl && currentVideoUrl !== prevUrl);
    } catch {
        return false;
    }
}

function escapePlayerHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function autoSwitchToNextSource(resumeSeconds = 0, reason = '线路卡顿') {
    if (!autoFailoverEnabled || isAutoSwitching) return false;
    isAutoSwitching = true;

    try {
        let candidates = (currentGroupSources || []).filter(s => s && !failedSourceCodes.has(String(s.source_code)));

        // 若无预存候选源，快速用当前选中的 API 搜第 1 页兜底
        if (candidates.length === 0 && currentVideoTitle && selectedAPIs.length > 0) {
            const fallbackSearch = [];
            await Promise.all(selectedAPIs.map(async (apiKey) => {
                if (failedSourceCodes.has(String(apiKey))) return;
                try {
                    const res = await searchByAPIAndKeyWord(apiKey, currentVideoTitle, { maxPages: 1, timeoutMs: 3500 });
                    if (Array.isArray(res) && res.length > 0) {
                        const exact = res.find(r => r.vod_name === currentVideoTitle) || res[0];
                        fallbackSearch.push({
                            source_code: apiKey,
                            source_name: API_SITES[apiKey]?.name || apiKey,
                            vod_id: String(exact.vod_id),
                            vod_name: exact.vod_name,
                            vod_pic: exact.vod_pic || ''
                        });
                    }
                } catch {}
            }));
            candidates = fallbackSearch;
            if (candidates.length > 0) {
                currentGroupSources = [...currentGroupSources, ...candidates];
            }
        }

        if (candidates.length === 0) {
            if (typeof showToast === 'function') showToast('已无其他可用备用源，请手动点击“切换资源”', 'warning');
            return false;
        }

        if (Array.isArray(probedGroupSources) && probedGroupSources.length > 0) {
            const probeLookup = new Map(
                probedGroupSources.map(r => [`${r.source_code}::${r.vod_id}`, r])
            );
            candidates = [...candidates].sort((a, b) => {
                const pA = probeLookup.get(`${a.source_code}::${a.vod_id}`);
                const pB = probeLookup.get(`${b.source_code}::${b.vod_id}`);
                if (pA && pB) return compareProbeByQuality(pA, pB);
                if (pA) return -1;
                if (pB) return 1;
                return 0;
            });
        }

        const nextSrc = candidates[0];
        failedSourceCodes.add(String(nextSrc.source_code));
        pendingResumeTime = resumeSeconds > 5 ? resumeSeconds : 0;

        if (typeof showToast === 'function') {
            showToast(`${reason}，正在自动切换至「${nextSrc.source_name || nextSrc.source_code}」...`, 'info');
        }
        await switchToResource(nextSrc.source_code, nextSrc.vod_id, true);
        return true;
    } finally {
        isAutoSwitching = false;
    }
}

// 页面加载
document.addEventListener('DOMContentLoaded', function () {
    // 先检查用户是否已通过密码验证
    if (!isPasswordVerified()) {
        // 隐藏加载提示
        document.getElementById('player-loading').style.display = 'none';
        return;
    }

    initializePageContent();
});

// 监听密码验证成功事件
document.addEventListener('passwordVerified', () => {
    document.getElementById('player-loading').style.display = 'block';

    initializePageContent();
});

// 初始化页面内容
function initializePageContent() {

    // 解析URL参数
    const urlParams = new URLSearchParams(window.location.search);
    let videoUrl = urlParams.get('url');
    const title = urlParams.get('title');
    const sourceCode = urlParams.get('source');
    let index = parseInt(urlParams.get('index') || '0');
    const episodesList = urlParams.get('episodes'); // 从URL获取集数信息
    const savedPosition = parseInt(urlParams.get('position') || '0'); // 获取保存的播放位置
    // 解决历史记录问题：检查URL是否是player.html开头的链接
    // 如果是，说明这是历史记录重定向，需要解析真实的视频URL
    if (videoUrl && videoUrl.includes('player.html')) {
        try {
            // 尝试从嵌套URL中提取真实的视频链接
            const nestedUrlParams = new URLSearchParams(videoUrl.split('?')[1]);
            // 从嵌套参数中获取真实视频URL
            const nestedVideoUrl = nestedUrlParams.get('url');
            // 检查嵌套URL是否包含播放位置信息
            const nestedPosition = nestedUrlParams.get('position');
            const nestedIndex = nestedUrlParams.get('index');
            const nestedTitle = nestedUrlParams.get('title');

            if (nestedVideoUrl) {
                videoUrl = nestedVideoUrl;

                // 更新当前URL参数
                const url = new URL(window.location.href);
                if (!urlParams.has('position') && nestedPosition) {
                    url.searchParams.set('position', nestedPosition);
                }
                if (!urlParams.has('index') && nestedIndex) {
                    url.searchParams.set('index', nestedIndex);
                }
                if (!urlParams.has('title') && nestedTitle) {
                    url.searchParams.set('title', nestedTitle);
                }
                // 替换当前URL
                window.history.replaceState({}, '', url);
            } else {
                showError('历史记录链接无效，请返回首页重新访问');
            }
        } catch (e) {
        }
    }

    // 保存当前视频URL
    currentVideoUrl = videoUrl || '';

    // 从localStorage获取数据
    currentVideoTitle = title || localStorage.getItem('currentVideoTitle') || '未知视频';
    currentEpisodeIndex = index;

    // 设置自动连播开关状态
    autoplayEnabled = localStorage.getItem('autoplayEnabled') !== 'false'; // 默认为true
    document.getElementById('autoplayToggle').checked = autoplayEnabled;

    // 设置自动切源开关状态（默认开启）
    autoFailoverEnabled = localStorage.getItem('autoFailoverEnabled') !== 'false';
    const failoverToggle = document.getElementById('autoFailoverToggle');
    if (failoverToggle) {
        failoverToggle.checked = autoFailoverEnabled;
        failoverToggle.addEventListener('change', function (e) {
            autoFailoverEnabled = e.target.checked;
            localStorage.setItem('autoFailoverEnabled', autoFailoverEnabled);
        });
    }

    // 加载同片候选源 & 跳过片头片尾记忆
    loadGroupSourcesForPlayer(sourceCode);
    loadSkipSettings();
    const introInput = document.getElementById('skipIntroInput');
    const outroInput = document.getElementById('skipOutroInput');
    if (introInput) introInput.addEventListener('change', saveSkipSettings);
    if (outroInput) outroInput.addEventListener('change', saveSkipSettings);

    // 获取广告过滤设置（默认关闭以减少卡顿）
    adFilteringEnabled = localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) === 'true';

    // 监听自动连播开关变化
    document.getElementById('autoplayToggle').addEventListener('change', function (e) {
        autoplayEnabled = e.target.checked;
        localStorage.setItem('autoplayEnabled', autoplayEnabled);
    });

    // 优先使用URL传递的集数信息，否则从localStorage获取
    try {
        if (episodesList) {
            // 如果URL中有集数数据，优先使用它
            currentEpisodes = JSON.parse(decodeURIComponent(episodesList));

        } else {
            // 否则从localStorage获取
            currentEpisodes = JSON.parse(localStorage.getItem('currentEpisodes') || '[]');

        }

        // 检查集数索引是否有效，如果无效则调整为0
        if (index < 0 || (currentEpisodes.length > 0 && index >= currentEpisodes.length)) {
            // 如果索引太大，则使用最大有效索引
            if (index >= currentEpisodes.length && currentEpisodes.length > 0) {
                index = currentEpisodes.length - 1;
            } else {
                index = 0;
            }

            // 更新URL以反映修正后的索引
            const newUrl = new URL(window.location.href);
            newUrl.searchParams.set('index', index);
            window.history.replaceState({}, '', newUrl);
        }

        // 更新当前索引为验证过的值
        currentEpisodeIndex = index;

        try {
            const savedLabels = JSON.parse(localStorage.getItem('currentEpisodeLabels') || '[]');
            currentEpisodeLabels = (Array.isArray(savedLabels) && savedLabels.length === currentEpisodes.length) ? savedLabels : [];
        } catch {
            currentEpisodeLabels = [];
        }
        currentVideoIsVariety = localStorage.getItem('currentVideoIsVariety') === 'true';
        if (currentVideoIsVariety && currentEpisodes.length > 0) {
            const mainCount = countVarietyMainEpisodes(currentEpisodes.length, currentEpisodeLabels);
            const hasExtras = mainCount > 0 && mainCount < currentEpisodes.length;
            varietyMainOnly = hasExtras && !isVarietyExtraLabel(currentEpisodeLabels[currentEpisodeIndex]);
        } else {
            varietyMainOnly = false;
        }

        episodesReversed = localStorage.getItem('episodesReversed') === 'true';
    } catch (e) {
        currentEpisodes = [];
        currentEpisodeLabels = [];
        currentVideoIsVariety = false;
        varietyMainOnly = false;
        currentEpisodeIndex = 0;
        episodesReversed = false;
    }

    // 设置页面标题
    document.title = currentVideoTitle + ' - LibreTV播放器';
    document.getElementById('videoTitle').textContent = currentVideoTitle;

    // 初始化画质增强滤镜按钮与状态
    applyEnhanceMode();
    populateQualitySelect(null);

    // 初始化播放器
    if (videoUrl) {
        initPlayer(videoUrl);
    } else {
        showError('无效的视频链接');
    }

    // 渲染源信息
    renderResourceInfoBar();

    // 后台异步探测同片各源真实清晰度，填充画质下拉框（若 5 分钟内已有缓存直接复用）
    if (Array.isArray(currentGroupSources) && currentGroupSources.length > 1) {
        if (probedGroupSources.length > 0 && probedGroupSourcesAt && (Date.now() - probedGroupSourcesAt < PROBE_CACHE_TTL_MS)) {
            populateQualitySelect(currentHls);
        } else {
            probePlayerSourcesForQuality();
        }
    }

    // 更新集数信息
    updateEpisodeInfo();

    // 渲染集数列表
    renderEpisodes();

    // 更新按钮状态
    updateButtonStates();

    // 更新排序按钮状态
    updateOrderButton();

    // 添加键盘快捷键事件监听
    document.addEventListener('keydown', handleKeyboardShortcuts);

    // 添加页面离开事件监听，保存播放位置
    window.addEventListener('beforeunload', saveCurrentProgress);

    // 新增：页面隐藏（切后台/切标签）时也保存
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') {
            saveCurrentProgress();
        }
    });
}

// 处理键盘快捷键
function handleKeyboardShortcuts(e) {
    // 忽略输入框中的按键事件
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    // Alt + 左箭头 = 上一集
    if (e.altKey && e.key === 'ArrowLeft') {
        if (currentEpisodeIndex > 0) {
            playPreviousEpisode();
            showShortcutHint('上一集', 'left');
            e.preventDefault();
        }
    }

    // Alt + 右箭头 = 下一集
    if (e.altKey && e.key === 'ArrowRight') {
        if (currentEpisodeIndex < currentEpisodes.length - 1) {
            playNextEpisode();
            showShortcutHint('下一集', 'right');
            e.preventDefault();
        }
    }

    // 左箭头 = 快退
    if (!e.altKey && e.key === 'ArrowLeft') {
        if (art && art.currentTime > 5) {
            art.currentTime -= 5;
            showShortcutHint('快退', 'left');
            e.preventDefault();
        }
    }

    // 右箭头 = 快进
    if (!e.altKey && e.key === 'ArrowRight') {
        if (art && art.currentTime < art.duration - 5) {
            art.currentTime += 5;
            showShortcutHint('快进', 'right');
            e.preventDefault();
        }
    }

    // 上箭头 = 音量+
    if (e.key === 'ArrowUp') {
        if (art && art.volume < 1) {
            art.volume += 0.1;
            showShortcutHint('音量+', 'up');
            e.preventDefault();
        }
    }

    // 下箭头 = 音量-
    if (e.key === 'ArrowDown') {
        if (art && art.volume > 0) {
            art.volume -= 0.1;
            showShortcutHint('音量-', 'down');
            e.preventDefault();
        }
    }

    // 空格 = 播放/暂停
    if (e.key === ' ') {
        if (art) {
            art.toggle();
            showShortcutHint('播放/暂停', 'play');
            e.preventDefault();
        }
    }

    // f 键 = 切换全屏
    if (e.key === 'f' || e.key === 'F') {
        if (art) {
            art.fullscreen = !art.fullscreen;
            showShortcutHint('切换全屏', 'fullscreen');
            e.preventDefault();
        }
    }
}

// 显示快捷键提示
function showShortcutHint(text, direction) {
    const hintElement = document.getElementById('shortcutHint');
    const textElement = document.getElementById('shortcutText');
    const iconElement = document.getElementById('shortcutIcon');

    // 清除之前的超时
    if (shortcutHintTimeout) {
        clearTimeout(shortcutHintTimeout);
    }

    // 设置文本和图标方向
    textElement.textContent = text;

    if (direction === 'left') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"></path>';
    } else if (direction === 'right') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path>';
    }  else if (direction === 'up') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 15l7-7 7 7"></path>';
    } else if (direction === 'down') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>';
    } else if (direction === 'fullscreen') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5v-4m0 4h-4m4 0l-5-5"></path>';
    } else if (direction === 'play') {
        iconElement.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 3l14 9-14 9V3z"></path>';
    }

    // 显示提示
    hintElement.classList.add('show');

    // 两秒后隐藏
    shortcutHintTimeout = setTimeout(() => {
        hintElement.classList.remove('show');
    }, 2000);
}

// 初始化播放器
function initPlayer(videoUrl, hasTriedProxy = false) {
    if (!videoUrl) {
        return;
    }

    // 销毁旧实例、清理看门狗定时器和事件监听
    clearWatchdogs();
    if (slowLoadTimer) {
        clearTimeout(slowLoadTimer);
        slowLoadTimer = null;
    }
    if (playerAbortController) {
        try { playerAbortController.abort(); } catch {}
    }
    if (mediaAbortController) {
        try { mediaAbortController.abort(); } catch {}
    }
    playerAbortController = new AbortController();
    mediaAbortController = new AbortController();
    const playerSignal = playerAbortController.signal;
    outroTriggeredEpisodeIndex = -1;
    if (art) {
        art.destroy();
        art = null;
    }

    const isProxiedUrl = videoUrl.startsWith(PROXY_URL) || videoUrl.includes('/proxy/');
    const isAdapterStreamUrl = videoUrl.includes('/stream?');
    const playbackMode = detectPlaybackType(videoUrl);
    currentPlaybackMode = playbackMode;
    let proxyFallbackTriggered = hasTriedProxy;

    // 配置HLS.js选项
    const hlsConfig = {
        debug: false,
        loader: adFilteringEnabled ? CustomHlsJsLoader : Hls.DefaultConfig.loader,
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 90,
        maxBufferLength: 45,
        maxMaxBufferLength: 90,
        maxBufferSize: 80 * 1000 * 1000,
        maxBufferHole: 0.5,
        fragLoadingTimeOut: 25000,
        fragLoadingMaxRetry: 4,
        fragLoadingMaxRetryTimeout: 32000,
        fragLoadingRetryDelay: 1000,
        manifestLoadingTimeOut: 15000,
        manifestLoadingMaxRetry: 2,
        manifestLoadingRetryDelay: 1000,
        levelLoadingMaxRetry: 3,
        levelLoadingRetryDelay: 1000,
        startLevel: -1,
        capLevelToPlayerSize: false,
        abrEwmaDefaultEstimate: 4000000,
        abrBandWidthFactor: 0.95,
        abrBandWidthUpFactor: 0.7,
        abrMaxWithRealBitrate: true,
        stretchShortVideoTrack: true,
        appendErrorMaxRetry: 5,  // 增加尝试次数
        liveSyncDurationCount: 3,
        liveDurationInfinity: false
    };

    // Create new ArtPlayer instance
    art = new Artplayer({
        container: '#player',
        url: videoUrl,
        type: playbackMode,
        title: currentVideoTitle,
        volume: 0.8,
        isLive: false,
        muted: false,
        autoplay: true,
        pip: true,
        autoSize: false,
        autoMini: true,
        screenshot: true,
        setting: true,
        loop: false,
        flip: false,
        playbackRate: true,
        aspectRatio: false,
        fullscreen: true,
        fullscreenWeb: true,
        subtitleOffset: false,
        miniProgressBar: true,
        mutex: true,
        backdrop: true,
        playsInline: true,
        autoPlayback: false,
        airplay: true,
        hotkey: false,
        theme: '#23ade5',
        lang: navigator.language.toLowerCase(),
        moreVideoAttr: {
            crossOrigin: 'anonymous',
        },
        customType: {
            direct: function (video, url) {
                if (currentHls && currentHls.destroy) {
                    try { currentHls.destroy(); } catch {}
                    currentHls = null;
                }
                if (mediaAbortController) {
                    try { mediaAbortController.abort(); } catch {}
                }
                mediaAbortController = new AbortController();
                const mediaSignal = mediaAbortController.signal;
                let playbackStarted = false;
                let errorHandled = false;

                video.addEventListener('playing', function () {
                    playbackStarted = true;
                    clearWatchdogs();
                    if (slowLoadTimer) {
                        clearTimeout(slowLoadTimer);
                        slowLoadTimer = null;
                    }
                    document.getElementById('player-loading').style.display = 'none';
                    document.getElementById('error').style.display = 'none';
                }, { signal: mediaSignal });

                video.addEventListener('loadedmetadata', function () {
                    document.getElementById('player-loading').style.display = 'none';
                    const detected = formatResolutionLabel(video.videoHeight);
                    if (detected) {
                        lastDetectedResolution = detected;
                        updateQualityOptionResolutionSuffix();
                    }
                }, { signal: mediaSignal });

                video.addEventListener('pause', () => saveCurrentProgress(true), { signal: mediaSignal });
                let lastProgressSave = 0;
                video.addEventListener('timeupdate', function () {
                    const now = Date.now();
                    if (now - lastProgressSave > 10000) {
                        saveCurrentProgress(false);
                        lastProgressSave = now;
                    }
                    if (video.currentTime > 1) {
                        document.getElementById('error').style.display = 'none';
                    }
                    if (stallWatchdogTimer && video.readyState >= 3) {
                        clearTimeout(stallWatchdogTimer);
                        stallWatchdogTimer = null;
                    }
                    if (
                        autoplayEnabled &&
                        skipOutroSeconds > 0 &&
                        outroTriggeredEpisodeIndex !== currentEpisodeIndex &&
                        video.duration > skipOutroSeconds + 30 &&
                        (video.duration - video.currentTime) <= skipOutroSeconds &&
                        currentEpisodeIndex < currentEpisodes.length - 1
                    ) {
                        outroTriggeredEpisodeIndex = currentEpisodeIndex;
                        if (typeof showToast === 'function') {
                            showToast('已跳过片尾，自动播放下一集', 'info');
                        }
                        playNextEpisode();
                    }
                }, { signal: mediaSignal });

                video.addEventListener('waiting', function () {
                    if (video.paused || !autoFailoverEnabled || window.isSwitchingVideo) return;
                    if (stallWatchdogTimer) clearTimeout(stallWatchdogTimer);
                    stallWatchdogTimer = setTimeout(() => {
                        if (!video.paused && video.readyState < 3 && autoFailoverEnabled) {
                            autoSwitchToNextSource(video.currentTime || 0, '直链缓冲卡顿');
                        }
                    }, 12000);
                }, { signal: mediaSignal });

                video.addEventListener('error', function () {
                    if (errorHandled || window.isSwitchingVideo) return;
                    errorHandled = true;
                    clearWatchdogs();
                    if (!proxyFallbackTriggered && !isProxiedUrl && !isAdapterStreamUrl && /^https?:\/\//i.test(url)) {
                        proxyFallbackTriggered = true;
                        pendingResumeTime = video.currentTime || pendingResumeTime || 0;
                        const proxyBuilder = window.ProxyAuth?.addAuthToProxyUrl
                            ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
                            : Promise.resolve(PROXY_URL + encodeURIComponent(url));
                        proxyBuilder.then(proxiedVideoUrl => {
                            initPlayer(proxiedVideoUrl, true);
                        }).catch(() => {
                            if (autoFailoverEnabled) {
                                autoSwitchToNextSource(pendingResumeTime || 0, '直链播放失败').then(switched => {
                                    if (!switched) showError('直链视频播放失败（可能是浏览器不支持该编码格式，如 HEVC/MKV/DTS）');
                                });
                            } else {
                                showError('直链视频播放失败（可能是浏览器不支持该编码格式）');
                            }
                        });
                        return;
                    }
                    if (autoFailoverEnabled) {
                        autoSwitchToNextSource(video.currentTime || pendingResumeTime || 0, '直链播放失败').then(switched => {
                            if (!switched) showError('直链视频播放失败（可能是浏览器不支持该编码格式，如 HEVC/MKV/DTS）');
                        });
                    } else {
                        showError('直链视频播放失败（可能是浏览器不支持该编码格式）');
                    }
                }, { signal: mediaSignal });

                if (startupWatchdogTimer) clearTimeout(startupWatchdogTimer);
                startupWatchdogTimer = setTimeout(() => {
                    if (!playbackStarted && !window.isSwitchingVideo) {
                        if (!proxyFallbackTriggered && !isProxiedUrl && !isAdapterStreamUrl && /^https?:\/\//i.test(url)) {
                            proxyFallbackTriggered = true;
                            const proxyBuilder = window.ProxyAuth?.addAuthToProxyUrl
                                ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
                                : Promise.resolve(PROXY_URL + encodeURIComponent(url));
                            proxyBuilder.then(proxiedVideoUrl => {
                                initPlayer(proxiedVideoUrl, true);
                            }).catch(() => {
                                if (autoFailoverEnabled) {
                                    autoSwitchToNextSource(pendingResumeTime || 0, '直链起播超时');
                                }
                            });
                            return;
                        }
                        if (autoFailoverEnabled) {
                            autoSwitchToNextSource(pendingResumeTime || 0, '直链起播超时');
                        }
                    }
                }, 12000);

                populateQualitySelect(null);
                applyEnhanceMode();
                video.src = url;
                video.load();
                video.play().catch(() => {});
            },
            m3u8: function (video, url) {
                // 清理之前的HLS实例与旧 <video> 监听器（防止 art.switch 切集时重复绑定）
                if (currentHls && currentHls.destroy) {
                    try {
                        currentHls.destroy();
                    } catch (e) {
                    }
                }
                if (mediaAbortController) {
                    try { mediaAbortController.abort(); } catch {}
                }
                mediaAbortController = new AbortController();
                const mediaSignal = mediaAbortController.signal;

                // 创建新的HLS实例
                const hls = new Hls(hlsConfig);
                currentHls = hls;

                // 跟踪是否已经显示错误
                let errorDisplayed = false;
                // 跟踪是否有错误发生
                let errorCount = 0;
                // 跟踪播放中途断流恢复次数
                let midStreamNetRetries = 0;
                let midStreamMediaRetries = 0;
                // 跟踪视频是否开始播放
                let playbackStarted = false;
                // 跟踪视频是否出现bufferAppendError
                let bufferAppendErrorCount = 0;
                // 智能高画质：仅在缓冲卡顿时临时放开 ABR 降一档，恢复后自动升回
                let autoDemotedFromHighest = false;

                function tryDemoteQualityOnStall() {
                    const selectVal = document.getElementById('qualitySelect')?.value || '';
                    if (
                        autoDemotedFromHighest ||
                        !Array.isArray(hls.levels) ||
                        hls.levels.length < 2 ||
                        /^\d+$/.test(selectVal) ||
                        (localStorage.getItem('preferredQuality') || 'highest') !== 'highest'
                    ) {
                        return false;
                    }
                    const ranked = hls.levels
                        .map((lvl, idx) => ({
                            idx,
                            score: (Number(lvl?.height) || 0) * 1e6 + (Number(lvl?.bitrate) || 0)
                        }))
                        .sort((a, b) => b.score - a.score);
                    const lowerIdx = ranked.length >= 2 ? ranked[1].idx : -1;
                    if (lowerIdx < 0) return false;
                    autoDemotedFromHighest = true;
                    hls.currentLevel = -1;
                    hls.nextLevel = -1;
                    hls.nextAutoLevel = lowerIdx;
                    if (typeof showToast === 'function') {
                        showToast('网络波动，已临时降码保流畅（网速恢复后自动升回高画质）', 'info');
                    }
                    return true;
                }

                // 监听视频播放事件
                video.addEventListener('playing', function () {
                    playbackStarted = true;
                    clearWatchdogs();
                    if (slowLoadTimer) {
                        clearTimeout(slowLoadTimer);
                        slowLoadTimer = null;
                    }
                    document.getElementById('player-loading').style.display = 'none';
                    document.getElementById('error').style.display = 'none';
                }, { signal: mediaSignal });

                // 暂停即时同步 + 播放中每 10 秒本地保存（云同步节流到 45 秒）
                video.addEventListener('pause', () => saveCurrentProgress(true), { signal: mediaSignal });

                // 播放中卡顿看门狗：5 秒先临时降码保流畅，18/12 秒仍卡顿再自动切源
                video.addEventListener('waiting', function () {
                    if (video.paused || window.isSwitchingVideo) return;
                    if (qualityDropTimer) clearTimeout(qualityDropTimer);
                    qualityDropTimer = setTimeout(() => {
                        if (!video.paused && video.readyState < 3 && !window.isSwitchingVideo) {
                            tryDemoteQualityOnStall();
                        }
                    }, 5000);
                    if (!autoFailoverEnabled) return;
                    if (stallWatchdogTimer) clearTimeout(stallWatchdogTimer);
                    stallWatchdogTimer = setTimeout(() => {
                        if (!video.paused && video.readyState < 3 && autoFailoverEnabled) {
                            autoSwitchToNextSource(video.currentTime || 0, '线路缓冲卡顿');
                        }
                    }, isAdapterStreamUrl ? 18000 : 12000);
                }, { signal: mediaSignal });

                // 合并为单个 timeupdate 监听器（带 mediaSignal，防止切集泄漏）
                let lastProgressSave = 0;
                video.addEventListener('timeupdate', function () {
                    const now = Date.now();
                    if (now - lastProgressSave > 10000) {
                        saveCurrentProgress(false);
                        lastProgressSave = now;
                    }
                    if (video.currentTime > 1) {
                        document.getElementById('error').style.display = 'none';
                    }
                    if (video.readyState >= 3) {
                        if (stallWatchdogTimer) {
                            clearTimeout(stallWatchdogTimer);
                            stallWatchdogTimer = null;
                        }
                        if (qualityDropTimer) {
                            clearTimeout(qualityDropTimer);
                            qualityDropTimer = null;
                        }
                    }
                    if (
                        autoplayEnabled &&
                        skipOutroSeconds > 0 &&
                        outroTriggeredEpisodeIndex !== currentEpisodeIndex &&
                        video.duration > skipOutroSeconds + 30 &&
                        (video.duration - video.currentTime) <= skipOutroSeconds &&
                        currentEpisodeIndex < currentEpisodes.length - 1
                    ) {
                        outroTriggeredEpisodeIndex = currentEpisodeIndex;
                        if (typeof showToast === 'function') {
                            showToast('已跳过片尾，自动播放下一集', 'info');
                        }
                        playNextEpisode();
                    }
                }, { signal: mediaSignal });

                // 起播看门狗：夸克冷起播较慢放宽到 18 秒，其他源 10 秒
                if (startupWatchdogTimer) clearTimeout(startupWatchdogTimer);
                startupWatchdogTimer = setTimeout(() => {
                    if (!playbackStarted && !window.isSwitchingVideo) {
                        if (!proxyFallbackTriggered && !isProxiedUrl && !isAdapterStreamUrl && /^https?:\/\//i.test(url)) {
                            proxyFallbackTriggered = true;
                            const proxyBuilder = window.ProxyAuth?.addAuthToProxyUrl
                                ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
                                : Promise.resolve(PROXY_URL + encodeURIComponent(url));
                            proxyBuilder.then(proxiedVideoUrl => {
                                console.warn('直连起播超时，尝试通过内部代理播放...');
                                initPlayer(proxiedVideoUrl, true);
                            }).catch(() => {
                                if (autoFailoverEnabled) {
                                    autoSwitchToNextSource(pendingResumeTime || 0, '线路起播超时');
                                }
                            });
                            return;
                        }
                        if (autoFailoverEnabled) {
                            autoSwitchToNextSource(pendingResumeTime || 0, '线路起播超时');
                        }
                    }
                }, isAdapterStreamUrl ? 18000 : 10000);

                hls.loadSource(url);
                hls.attachMedia(video);

                // enable airplay, from https://github.com/video-dev/hls.js/issues/5989
                // 检查是否已存在source元素，使用当前剧集 url（而非外层 videoUrl）
                let sourceElement = video.querySelector('source');
                if (sourceElement) {
                    sourceElement.src = url;
                } else {
                    sourceElement = document.createElement('source');
                    sourceElement.src = url;
                    video.appendChild(sourceElement);
                }
                video.disableRemotePlayback = false;

                hls.on(Hls.Events.MANIFEST_PARSED, function () {
                    populateQualitySelect(hls);
                    if ((localStorage.getItem('preferredQuality') || 'highest') === 'highest' && Array.isArray(hls.levels) && hls.levels.length > 1) {
                        const bestIdx = getHighestHlsLevelIndex(hls);
                        if (bestIdx >= 0) {
                            hls.currentLevel = bestIdx;
                            hls.nextLevel = bestIdx;
                        }
                    }
                    video.play().catch(e => {
                    });
                });

                video.addEventListener('loadedmetadata', function () {
                    const detected = formatResolutionLabel(video.videoHeight);
                    if (detected) {
                        lastDetectedResolution = detected;
                        updateQualityOptionResolutionSuffix();
                    }
                }, { signal: mediaSignal });

                applyEnhanceMode();

                hls.on(Hls.Events.ERROR, function (event, data) {
                    // 增加错误计数
                    errorCount++;

                    // 处理bufferAppendError
                    if (data.details === 'bufferAppendError') {
                        bufferAppendErrorCount++;
                        if (bufferAppendErrorCount >= 3 && !data.fatal) {
                            hls.recoverMediaError();
                        }
                    }

                    if (!data.fatal) return;

                    const resumeFromFailover = (reason) => {
                        const resumePos = video.currentTime || pendingResumeTime || 0;
                        if (autoFailoverEnabled) {
                            autoSwitchToNextSource(resumePos, reason).then(switched => {
                                if (!switched) showError('视频源加载失败，请切换其他播放源');
                            });
                        } else {
                            showError('视频源加载失败，请切换其他播放源');
                        }
                    };

                    // 播放中途致命错误恢复（之前仅处理 !playbackStarted 导致中途断流永久卡死）
                    if (playbackStarted) {
                        const httpCode = Number(data?.response?.code || data?.networkDetails?.status || 0);
                        switch (data.type) {
                            case Hls.ErrorTypes.NETWORK_ERROR:
                                if (httpCode === 403 && isAdapterStreamUrl) {
                                    if (!errorDisplayed) {
                                        errorDisplayed = true;
                                        tryRefreshExpiredAdapterUrl(video.currentTime || pendingResumeTime || 0).then(ok => {
                                            if (!ok) showError('夸克播放链接已过期，请返回首页重新点开该影片');
                                        });
                                    }
                                    break;
                                }
                                if (midStreamNetRetries < 2) {
                                    midStreamNetRetries++;
                                    hls.startLoad();
                                } else if (!proxyFallbackTriggered && !isProxiedUrl && !isAdapterStreamUrl && /^https?:\/\//i.test(url)) {
                                    proxyFallbackTriggered = true;
                                    pendingResumeTime = video.currentTime || 0;
                                    const proxyBuilder = window.ProxyAuth?.addAuthToProxyUrl
                                        ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
                                        : Promise.resolve(PROXY_URL + encodeURIComponent(url));
                                    proxyBuilder.then(proxiedVideoUrl => {
                                        console.warn('播放中途直连断流，切换内部代理续播...');
                                        initPlayer(proxiedVideoUrl, true);
                                    }).catch(() => {
                                        if (!errorDisplayed) {
                                            errorDisplayed = true;
                                            resumeFromFailover('播放中途断流');
                                        }
                                    });
                                } else if (!errorDisplayed) {
                                    errorDisplayed = true;
                                    resumeFromFailover('播放中途断流');
                                }
                                break;
                            case Hls.ErrorTypes.MEDIA_ERROR:
                                if (midStreamMediaRetries < 2) {
                                    midStreamMediaRetries++;
                                    hls.recoverMediaError();
                                } else if (!errorDisplayed) {
                                    errorDisplayed = true;
                                    resumeFromFailover('解码错误');
                                }
                                break;
                            default:
                                if (!errorDisplayed) {
                                    errorDisplayed = true;
                                    resumeFromFailover('播放异常中断');
                                }
                                break;
                        }
                        return;
                    }

                    // 起播前致命错误
                    const preStartHttpCode = Number(data?.response?.code || data?.networkDetails?.status || 0);
                    switch (data.type) {
                        case Hls.ErrorTypes.NETWORK_ERROR:
                            if (preStartHttpCode === 403 && isAdapterStreamUrl) {
                                if (!errorDisplayed) {
                                    errorDisplayed = true;
                                    tryRefreshExpiredAdapterUrl(video.currentTime || pendingResumeTime || 0).then(ok => {
                                        if (!ok) showError('夸克播放链接已过期，请返回首页重新点开该影片');
                                    });
                                }
                                break;
                            }
                            if (!proxyFallbackTriggered && !isProxiedUrl && !isAdapterStreamUrl && /^https?:\/\//i.test(url)) {
                                proxyFallbackTriggered = true;
                                const proxyBuilder = window.ProxyAuth?.addAuthToProxyUrl
                                    ? window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url))
                                    : Promise.resolve(PROXY_URL + encodeURIComponent(url));
                                proxyBuilder.then(proxiedVideoUrl => {
                                    console.warn('直连视频源失败，尝试通过内部代理播放...');
                                    initPlayer(proxiedVideoUrl, true);
                                }).catch(() => {
                                    if (!errorDisplayed) {
                                        errorDisplayed = true;
                                        showError('视频源加载失败（可能被跨域拦截或已失效）');
                                    }
                                });
                            } else if (errorCount <= 2) {
                                hls.startLoad();
                            } else if (!errorDisplayed) {
                                errorDisplayed = true;
                                resumeFromFailover('线路不可用');
                            }
                            break;
                        case Hls.ErrorTypes.MEDIA_ERROR:
                            if (midStreamMediaRetries < 2) {
                                midStreamMediaRetries++;
                                hls.recoverMediaError();
                            } else if (!errorDisplayed) {
                                errorDisplayed = true;
                                resumeFromFailover('解码错误');
                            }
                            break;
                        default:
                            if (errorCount > 3 && !errorDisplayed) {
                                errorDisplayed = true;
                                showError('视频加载失败，可能是格式不兼容或源不可用');
                            }
                            break;
                    }
                });

                // 监听分段加载事件（重置中途重试计数并清理慢加载提示计时器）
                hls.on(Hls.Events.FRAG_LOADED, function () {
                    midStreamNetRetries = 0;
                    midStreamMediaRetries = 0;
                    if (slowLoadTimer) {
                        clearTimeout(slowLoadTimer);
                        slowLoadTimer = null;
                    }
                    document.getElementById('player-loading').style.display = 'none';
                });

                // 监听级别加载事件
                hls.on(Hls.Events.LEVEL_LOADED, function () {
                    document.getElementById('player-loading').style.display = 'none';
                });
            }
        }
    });

    // artplayer 没有 'fullscreenWeb:enter', 'fullscreenWeb:exit' 等事件
    // 所以原控制栏隐藏代码并没有起作用
    // 实际起作用的是 artplayer 默认行为，它支持自动隐藏工具栏
    // 但有一个 bug： 在副屏全屏时，鼠标移出副屏后不会自动隐藏工具栏
    // 下面进一并重构和修复：
    let hideTimer;

    // 隐藏控制栏
    function hideControls() {
        if (art && art.controls) {
            art.controls.show = false;
        }
    }

    // 重置计时器，计时器超时时间与 artplayer 保持一致
    function resetHideTimer() {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            hideControls();
        }, Artplayer.CONTROL_HIDE_TIME);
    }

    // 处理鼠标离开浏览器窗口
    function handleMouseOut(e) {
        if (e && !e.relatedTarget) {
            resetHideTimer();
        }
    }

    // 全屏状态切换时注册/移除 mouseout 事件，监听鼠标移出屏幕事件
    // 从而对播放器状态栏进行隐藏倒计时
    function handleFullScreen(isFullScreen, isWeb) {
        if (isFullScreen) {
            document.addEventListener('mouseout', handleMouseOut);
        } else {
            document.removeEventListener('mouseout', handleMouseOut);
            // 退出全屏时清理计时器
            clearTimeout(hideTimer);
        }

        if (!isWeb) {
            if (window.screen.orientation && window.screen.orientation.lock) {
                window.screen.orientation.lock('landscape')
                    .then(() => {
                    })
                    .catch((error) => {
                    });
            }
        }
    }

    // 播放器加载完成后初始隐藏工具栏并仅绑定一次双击全屏
    art.on('ready', () => {
        hideControls();
        if (art && art.video) {
            art.video.addEventListener('dblclick', () => {
                if (!art) return;
                art.fullscreen = !art.fullscreen;
                art.play();
            }, { signal: playerSignal });
        }
    });

    // 全屏 Web 模式处理
    art.on('fullscreenWeb', function (isFullScreen) {
        handleFullScreen(isFullScreen, true);
    });

    // 全屏模式处理
    art.on('fullscreen', function (isFullScreen) {
        handleFullScreen(isFullScreen, false);
    });

    art.on('video:loadedmetadata', function() {
        document.getElementById('player-loading').style.display = 'none';
        videoHasEnded = false; // 视频加载时重置结束标志

        // 优先使用自动切源续播位置或 URL 传递的 position 参数
        const urlParams = new URLSearchParams(window.location.search);
        const urlSavedPos = parseInt(urlParams.get('position') || '0', 10);
        const resumePos = pendingResumeTime > 5 ? pendingResumeTime : urlSavedPos;
        pendingResumeTime = 0;

        let restored = false;
        if (resumePos > 10 && resumePos < art.duration - 2) {
            art.currentTime = resumePos;
            showPositionRestoreHint(resumePos);
            restored = true;
        } else {
            try {
                const progressKey = 'videoProgress_' + getVideoId();
                const progressStr = localStorage.getItem(progressKey);
                if (progressStr && art.duration > 0) {
                    const progress = JSON.parse(progressStr);
                    if (
                        progress &&
                        typeof progress.position === 'number' &&
                        progress.position > 10 &&
                        progress.position < art.duration - 2
                    ) {
                        art.currentTime = progress.position;
                        showPositionRestoreHint(progress.position);
                        restored = true;
                    }
                }
            } catch (e) {}
        }

        // 未恢复历史进度时，自动跳过片头
        if (!restored && skipIntroSeconds > 0 && art.duration > skipIntroSeconds + 10) {
            art.currentTime = skipIntroSeconds;
            if (typeof showToast === 'function') {
                showToast(`已跳过片头 ${skipIntroSeconds}s`, 'info');
            }
        }

        // 视频加载成功后，在稍微延迟后将其添加到观看历史
        setTimeout(saveToHistory, 3000);

        // 启动定期保存播放进度
        startProgressSaveInterval();
    })

    // 错误处理
    art.on('video:error', function (error) {
        // 如果正在切换视频，忽略错误
        if (window.isSwitchingVideo) {
            return;
        }

        // 隐藏所有加载指示器
        const loadingElements = document.querySelectorAll('#player-loading, .player-loading-container');
        loadingElements.forEach(el => {
            if (el) el.style.display = 'none';
        });

        showError('视频播放失败: ' + (error.message || '未知错误'));
    });

    // 添加移动端长按三倍速播放功能
    setupLongPressSpeedControl();

    // 视频播放结束事件
    art.on('video:ended', function () {
        videoHasEnded = true;

        clearVideoProgress();

        // 如果自动播放下一集开启，且确实有下一集
        if (autoplayEnabled && currentEpisodeIndex < currentEpisodes.length - 1) {
            // 稍长延迟以确保所有事件处理完成
            setTimeout(() => {
                // 确认不是因为用户拖拽导致的假结束事件
                playNextEpisode();
                videoHasEnded = false; // 重置标志
            }, 1000);
        } else {
            art.fullscreen = false;
        }
    });

    // 10秒后如果仍在加载，但不立即显示错误
    slowLoadTimer = setTimeout(function () {
        slowLoadTimer = null;
        // 如果视频已经播放开始，则不显示错误
        if (art && art.video && art.video.currentTime > 0) {
            return;
        }

        const loadingElement = document.getElementById('player-loading');
        if (loadingElement && loadingElement.style.display !== 'none') {
            loadingElement.innerHTML = `
                <div class="loading-spinner"></div>
                <div>视频加载时间较长，请耐心等待...</div>
                <div style="font-size: 12px; color: #aaa; margin-top: 10px;">如长时间无响应，请尝试其他视频源</div>
            `;
        }
    }, 10000);
}

// 自定义M3U8 Loader用于过滤广告
class CustomHlsJsLoader extends Hls.DefaultConfig.loader {
    constructor(config) {
        super(config);
        const load = this.load.bind(this);
        this.load = function (context, config, callbacks) {
            // 拦截manifest和level请求
            if (context.type === 'manifest' || context.type === 'level') {
                const onSuccess = callbacks.onSuccess;
                callbacks.onSuccess = function (response, stats, context) {
                    // 如果是m3u8文件，处理内容以移除广告分段
                    if (response.data && typeof response.data === 'string') {
                        // 过滤掉广告段 - 实现更精确的广告过滤逻辑
                        response.data = filterAdsFromM3U8(response.data, true);
                    }
                    return onSuccess(response, stats, context);
                };
            }
            // 执行原始load方法
            load(context, config, callbacks);
        };
    }
}

// 智能过滤切片广告：仅移除插入在正片中间、总时长 <= 45s 且分片目录/域名与主正片不一致的短 discontinuity 块
function filterAdsFromM3U8(m3u8Content) {
    if (!m3u8Content) return '';
    if (!m3u8Content.includes('#EXT-X-DISCONTINUITY')) return m3u8Content;

    const getDirSignature = (uri) => {
        const clean = String(uri || '').trim().split('?')[0];
        const idx = clean.lastIndexOf('/');
        return idx > 0 ? clean.slice(0, idx) : clean;
    };

    const lines = m3u8Content.split('\n');
    const blocks = [];
    let current = [];
    for (const raw of lines) {
        const line = raw.trim();
        if (line === '#EXT-X-DISCONTINUITY') {
            blocks.push(current);
            current = [];
        } else {
            current.push(raw);
        }
    }
    blocks.push(current);

    if (blocks.length < 3) return m3u8Content;

    // 统计各块时长与分片目录签名
    const sigCounts = new Map();
    const meta = blocks.map(blk => {
        let dur = 0;
        const sigs = [];
        for (const raw of blk) {
            const l = raw.trim();
            if (l.startsWith('#EXTINF:')) {
                const m = l.match(/#EXTINF:([0-9.]+)/);
                if (m) dur += parseFloat(m[1]) || 0;
            } else if (l && !l.startsWith('#')) {
                const sig = getDirSignature(l);
                sigs.push(sig);
                sigCounts.set(sig, (sigCounts.get(sig) || 0) + 1);
            }
        }
        return { dur, sigs };
    });

    let dominantSig = '';
    let maxCount = 0;
    for (const [sig, count] of sigCounts.entries()) {
        if (count > maxCount) {
            maxCount = count;
            dominantSig = sig;
        }
    }

    const keptBlocks = [];
    for (let i = 0; i < blocks.length; i++) {
        const m = meta[i];
        const isInterior = i > 0 && i < blocks.length - 1;
        const isDifferentDir = dominantSig && m.sigs.length > 0 && m.sigs.every(s => s !== dominantSig);
        if (isInterior && m.dur > 0 && m.dur <= 45 && isDifferentDir) {
            // 丢弃疑似插入广告块（及其成对 discontinuity 边界）
            continue;
        }
        keptBlocks.push(blocks[i]);
    }

    return keptBlocks.map(b => b.join('\n')).join('\n#EXT-X-DISCONTINUITY\n');
}


// 显示错误
function showError(message) {
    // 在视频已经播放的情况下不显示错误
    if (art && art.video && art.video.currentTime > 1) {
        return;
    }
    const loadingEl = document.getElementById('player-loading');
    if (loadingEl) loadingEl.style.display = 'none';
    const errorEl = document.getElementById('error');
    if (errorEl) {
        errorEl.style.display = 'flex';
        if (!document.getElementById('errorSwitchSourceBtn')) {
            const btn = document.createElement('button');
            btn.id = 'errorSwitchSourceBtn';
            btn.type = 'button';
            btn.textContent = '切换其他播放源';
            btn.className = 'mt-3 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm rounded-lg transition-colors';
            btn.onclick = () => showSwitchResourceModal();
            errorEl.appendChild(btn);
        }
    }
    const errorMsgEl = document.getElementById('error-message');
    if (errorMsgEl) errorMsgEl.textContent = message;
}

// 更新集数信息 + 同步收藏按钮状态
function updateFavoriteButtonUI() {
    const btn = document.getElementById('favoriteVideoBtn');
    if (!btn || !window.FavoritesManager) return;
    const fav = window.FavoritesManager.isFavorited(currentVideoTitle);
    btn.textContent = fav ? '★ 已追剧' : '☆ 追剧';
    btn.className = `px-3 py-1 rounded-lg transition-colors flex items-center gap-1 text-xs sm:text-sm flex-shrink-0 border ${fav ? 'bg-amber-500/20 border-amber-400/50 text-amber-300' : 'bg-[#222] hover:bg-[#333] border-[#333] text-white'}`;
}

function toggleCurrentPlayerFavorite() {
    if (!window.FavoritesManager) return;
    const urlParams = new URLSearchParams(window.location.search);
    const sourceCode = urlParams.get('source') || '';
    const vodId = urlParams.get('id') || '';
    const added = window.FavoritesManager.toggle({
        title: currentVideoTitle,
        pic: (currentGroupSources[0] && currentGroupSources[0].vod_pic) || '',
        sourceCode,
        sourceName: API_SITES[sourceCode]?.name || sourceCode,
        vodId,
        episodeCount: currentEpisodes.length
    });
    updateFavoriteButtonUI();
    if (typeof showToast === 'function') {
        showToast(added ? '已加入我的追剧' : '已取消追剧', 'info');
    }
}
window.toggleCurrentPlayerFavorite = toggleCurrentPlayerFavorite;

// 画面比例 / 填充模式切换
const ASPECT_MODES = [
    { key: 'default', label: '默认', cls: '' },
    { key: 'cover', label: '铺满', cls: 'aspect-mode-cover' },
    { key: '16-9', label: '16:9', cls: 'aspect-mode-16-9' },
    { key: '4-3', label: '4:3', cls: 'aspect-mode-4-3' }
];
let currentAspectIndex = 0;

let preferredQuality = localStorage.getItem('preferredQuality') || 'highest';
const ENHANCE_MODES = [
    { key: 'default', label: '标准', cls: '' },
    { key: 'sharpen', label: '清晰锐化', cls: 'video-enhance-sharpen' },
    { key: 'vivid', label: '影院鲜艳', cls: 'video-enhance-vivid' },
    { key: 'soft', label: '柔和护眼', cls: 'video-enhance-soft' }
];
let currentEnhanceIndex = Math.max(0, ENHANCE_MODES.findIndex(m => m.key === (localStorage.getItem('videoEnhanceMode') || 'default')));
let lastDetectedResolution = '';

function formatResolutionLabel(height) {
    const h = parseInt(height, 10) || 0;
    if (h >= 2160) return '4K';
    if (h >= 1080) return '1080P';
    if (h >= 720) return '720P';
    if (h > 0) return `${h}P`;
    return '';
}

function applyEnhanceMode() {
    const mode = ENHANCE_MODES[currentEnhanceIndex] || ENHANCE_MODES[0];
    const playerEl = document.getElementById('player');
    if (playerEl) {
        ENHANCE_MODES.forEach(m => { if (m.cls) playerEl.classList.remove(m.cls); });
        if (mode.cls) playerEl.classList.add(mode.cls);
    }
    const btn = document.getElementById('enhanceModeBtn');
    if (btn) btn.textContent = `增强: ${mode.label}`;
}

function cycleEnhanceMode() {
    currentEnhanceIndex = (currentEnhanceIndex + 1) % ENHANCE_MODES.length;
    const mode = ENHANCE_MODES[currentEnhanceIndex];
    try { localStorage.setItem('videoEnhanceMode', mode.key); } catch {}
    window.CloudSync?.markUserConfigUpdated?.('prefs');
    applyEnhanceMode();
    if (typeof showShortcutHint === 'function') {
        showShortcutHint(`画质增强: ${mode.label}`, 'fullscreen');
    }
}
window.cycleEnhanceMode = cycleEnhanceMode;

function getHighestHlsLevelIndex(hls) {
    if (!hls || !Array.isArray(hls.levels) || hls.levels.length === 0) return -1;
    let bestIdx = 0;
    let bestScore = -1;
    hls.levels.forEach((lvl, idx) => {
        const h = parseInt(lvl?.height, 10) || 0;
        const br = parseInt(lvl?.bitrate, 10) || 0;
        const score = h * 1e7 + br;
        if (score > bestScore) {
            bestScore = score;
            bestIdx = idx;
        }
    });
    return bestIdx;
}

function updateQualityOptionResolutionSuffix() {
    const select = document.getElementById('qualitySelect');
    if (!select) return;
    let brText = '';
    if (Array.isArray(probedGroupSources) && probedGroupSources.length > 0) {
        const curParams = new URLSearchParams(window.location.search);
        const curSrc = curParams.get('source') || '';
        const curVid = curParams.get('id') || '';
        const matched = probedGroupSources.find(
            s => String(s.source_code) === String(curSrc) && String(s.vod_id) === String(curVid)
        );
        if (matched) brText = formatPlayerBitrate(matched);
    }
    const parts = [lastDetectedResolution, brText].filter(Boolean);
    const suffix = parts.length > 0 ? ` (${parts.join(' · ')})` : '';
    const highestOpt = select.querySelector('option[value="highest"]');
    const autoOpt = select.querySelector('option[value="auto"]');
    if (highestOpt) highestOpt.textContent = `画质: 最高优先${select.value === 'highest' ? suffix : ''}`;
    if (autoOpt) autoOpt.textContent = `画质: 自动${select.value === 'auto' ? suffix : ''}`;
}

async function probePlayerSourcesForQuality() {
    if (playerSourceProbeRunning || !Array.isArray(currentGroupSources) || currentGroupSources.length < 2) return;
    playerSourceProbeRunning = true;
    try {
        const candidates = currentGroupSources.slice(0, 6);
        const detailList = await Promise.all(candidates.map(async (src) => {
            try {
                const detail = await fetchDetailForSwitch(src.source_code, src.vod_id);
                const eps = detail?.episodes || [];
                if (eps.length === 0) return null;
                const pickUrl = eps[currentEpisodeIndex] || eps[0];
                return { src, pickUrl };
            } catch {
                return null;
            }
        }));
        const valid = detailList.filter(Boolean);
        if (valid.length === 0) return;

        const probeUrl = window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl('/edge/probe')
            : '/edge/probe';
        const probeResp = await fetch(probeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                candidates: valid.map(v => ({
                    source_code: v.src.source_code,
                    source_name: v.src.source_name,
                    vod_id: v.src.vod_id,
                    url: v.pickUrl
                }))
            })
        });
        if (!probeResp.ok) return;
        const probeData = await probeResp.json();
        persistProbedGroupSources(probeData.results || []);
        populateQualitySelect(currentHls);

        // 若为最高画质偏好且未手动锁定源：发现显著更高码率源时自动升级一次
        const pref = localStorage.getItem('preferredQuality') || 'highest';
        if (
            pref === 'highest' &&
            !manualSourceLocked &&
            !autoUpgradedBitrate &&
            !isAutoSwitching &&
            probedGroupSources.length > 0
        ) {
            const curParams = new URLSearchParams(window.location.search);
            const curSrc = curParams.get('source') || '';
            const curVid = curParams.get('id') || '';
            const best = probedGroupSources[0];
            const isDifferent = best && (
                String(best.source_code) !== String(curSrc) ||
                String(best.vod_id) !== String(curVid)
            );
            const curTime = art?.video?.currentTime || 0;
            if (isDifferent && curTime < 15) {
                const curProbe = probedGroupSources.find(
                    s => String(s.source_code) === String(curSrc) && String(s.vod_id) === String(curVid)
                );
                const curScore = curProbe ? getProbeQualityScore(curProbe) : 0;
                const bestScore = getProbeQualityScore(best);
                if (bestScore >= Math.max(curScore * 1.5, curScore + 1200)) {
                    autoUpgradedBitrate = true;
                    pendingResumeTime = curTime > 3 ? curTime : 0;
                    const desc = [best.resolution, formatPlayerBitrate(best)].filter(Boolean).join(' · ');
                    if (typeof showToast === 'function') {
                        showToast(`发现更高码率源「${best.source_name}」${desc ? ` (${desc})` : ''}，正在自动切换...`, 'info');
                    }
                    switchToResource(best.source_code, best.vod_id, true);
                }
            }
        }
    } catch {
        // 忽略探测异常
    } finally {
        playerSourceProbeRunning = false;
    }
}

function getResBadgeClass(resolution) {
    const res = String(resolution || '').trim().toUpperCase();
    if (res === '4K' || res === '2160P') return 'res-badge-4k';
    if (res === '1080P') return 'res-badge-1080';
    if (res === '720P') return 'res-badge-720';
    return 'res-badge-sd';
}

function populateQualitySelect(hls) {
    const select = document.getElementById('qualitySelect');
    if (!select) return;
    const prevVal = select.value;
    const savedPref = localStorage.getItem('preferredQuality') || 'highest';
    preferredQuality = savedPref;

    let html = `<option value="highest">画质: 最高优先</option><option value="auto">画质: 自动</option>`;
    if (hls && Array.isArray(hls.levels) && hls.levels.length > 1) {
        const sorted = hls.levels
            .map((lvl, idx) => ({
                idx,
                height: parseInt(lvl?.height, 10) || 0,
                bitrate: parseInt(lvl?.bitrate, 10) || 0
            }))
            .sort((a, b) => (b.height - a.height) || (b.bitrate - a.bitrate));
        html += `<optgroup label="当前流多档位">`;
        sorted.forEach(item => {
            const label = item.height > 0 ? formatResolutionLabel(item.height) : `${Math.round(item.bitrate / 1000)}k`;
            html += `<option value="${item.idx}">清晰度: ${label}</option>`;
        });
        html += `</optgroup>`;
    }

    if (Array.isArray(probedGroupSources) && probedGroupSources.length > 0) {
        const curParams = new URLSearchParams(window.location.search);
        const curSrc = curParams.get('source') || '';
        const curVid = curParams.get('id') || '';
        html += `<optgroup label="切换同片清晰度源">`;
        probedGroupSources.forEach(s => {
            const isCur = String(s.source_code) === String(curSrc) && String(s.vod_id) === String(curVid);
            const resText = s.resolution || '标清/未知';
            const brText = formatPlayerBitrate(s);
            const tail = isCur ? '当前' : `${s.ms}ms`;
            html += `<option value="src::${escapePlayerHtml(s.source_code)}::${escapePlayerHtml(s.vod_id)}">${escapePlayerHtml(resText)}${brText ? ' · ' + escapePlayerHtml(brText) : ''} · ${escapePlayerHtml(s.source_name)} (${tail})</option>`;
        });
        html += `</optgroup>`;
    }

    select.innerHTML = html;
    // 若用户已手动选定某档位/源且仍存在于选项中，保留其选择
    const isManualChoice = prevVal && (/^\d+$/.test(prevVal) || prevVal.startsWith('src::'));
    if (isManualChoice && Array.from(select.options).some(opt => opt.value === prevVal)) {
        select.value = prevVal;
    } else {
        select.value = (savedPref === 'auto') ? 'auto' : 'highest';
    }
    updateQualityOptionResolutionSuffix();
}

function onQualitySelectChange(val) {
    const select = document.getElementById('qualitySelect');
    if (String(val || '').startsWith('src::')) {
        const parts = String(val).split('::');
        const sourceCode = parts[1] || '';
        const vodId = parts[2] || '';
        const curParams = new URLSearchParams(window.location.search);
        const curSrc = curParams.get('source') || '';
        const curVid = curParams.get('id') || '';
        if (sourceCode && vodId && (sourceCode !== curSrc || vodId !== curVid)) {
            const optText = select?.selectedOptions?.[0]?.textContent || sourceCode;
            if (typeof showToast === 'function') showToast(`正在切换至 ${optText}...`, 'info');
            switchToResource(sourceCode, vodId, false);
        }
        return;
    }
    if (val === 'highest') {
        preferredQuality = 'highest';
        try { localStorage.setItem('preferredQuality', 'highest'); } catch {}
        window.CloudSync?.markUserConfigUpdated?.('prefs');
        if (currentHls && Array.isArray(currentHls.levels) && currentHls.levels.length > 1) {
            const bestIdx = getHighestHlsLevelIndex(currentHls);
            currentHls.currentLevel = bestIdx;
            currentHls.nextLevel = bestIdx;
        }
        updateQualityOptionResolutionSuffix();
        if (typeof showToast === 'function') showToast('已设为优先最高画质', 'info');
        return;
    }
    if (val === 'auto') {
        preferredQuality = 'auto';
        try { localStorage.setItem('preferredQuality', 'auto'); } catch {}
        window.CloudSync?.markUserConfigUpdated?.('prefs');
        if (currentHls) {
            currentHls.currentLevel = -1;
            currentHls.nextLevel = -1;
        }
        updateQualityOptionResolutionSuffix();
        if (typeof showToast === 'function') showToast('已切换为自动画质', 'info');
        return;
    }
    const idx = parseInt(val, 10);
    if (!isNaN(idx) && currentHls && Array.isArray(currentHls.levels) && currentHls.levels[idx]) {
        currentHls.currentLevel = idx;
        currentHls.nextLevel = idx;
        const optText = select?.selectedOptions?.[0]?.textContent || `${idx}`;
        if (typeof showToast === 'function') showToast(`已切换${optText}`, 'info');
    }
}
window.onQualitySelectChange = onQualitySelectChange;

function cycleAspectRatio() {
    currentAspectIndex = (currentAspectIndex + 1) % ASPECT_MODES.length;
    const mode = ASPECT_MODES[currentAspectIndex];
    const playerEl = document.getElementById('player');
    if (playerEl) {
        ASPECT_MODES.forEach(m => { if (m.cls) playerEl.classList.remove(m.cls); });
        if (mode.cls) playerEl.classList.add(mode.cls);
    }
    const btn = document.getElementById('aspectRatioBtn');
    if (btn) btn.textContent = `比例: ${mode.label}`;
    showShortcutHint(`画面: ${mode.label}`, 'fullscreen');
}
window.cycleAspectRatio = cycleAspectRatio;

function isVarietyExtraLabel(label) {
    const text = String(label || '').trim();
    if (!text) return false;
    return /回顾|特辑|加更|花絮|纯享|衍生|未播|看点|番外|彩蛋|超前|先导|预告|片花|幕后|直拍|vlog|reaction|独家|陪看|抢先|企划|舞台|cut|合集|精编/i.test(text);
}

function formatEpisodeButtonLabel(realIndex, labels, isVariety) {
    const raw = String((labels && labels[realIndex]) || '').trim();
    if (isVariety) {
        if (raw && !/^\d+$/.test(raw)) return raw;
        if (/^\d+$/.test(raw)) return `第${parseInt(raw, 10)}期`;
        return `第${realIndex + 1}期`;
    }
    if (!raw) return `${realIndex + 1}`;
    const numMatch = raw.match(/^第?\s*0*(\d+)\s*集?$/);
    if (numMatch) return String(parseInt(numMatch[1], 10));
    const seMatch = raw.match(/S0*(\d{1,2})\s*E0*(\d{1,4})/i);
    if (seMatch) {
        const s = parseInt(seMatch[1], 10);
        const e = parseInt(seMatch[2], 10);
        return s > 1 ? `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}` : String(e);
    }
    const epMatch = raw.match(/(?:^|[\s._\-\[\(])E[Pp]?0*(\d{1,4})(?:$|[\s._\-\]\)])/i);
    if (epMatch) return String(parseInt(epMatch[1], 10));
    return raw;
}

function countVarietyMainEpisodes(total, labels) {
    let count = 0;
    for (let i = 0; i < total; i++) {
        if (!isVarietyExtraLabel(labels && labels[i])) count++;
    }
    return count;
}

function setPlayerVarietyFilter(mainOnly) {
    varietyMainOnly = Boolean(mainOnly);
    activePlayerChunk = -1;
    renderEpisodes();
}
window.setPlayerVarietyFilter = setPlayerVarietyFilter;

function updateEpisodeInfo() {
    const el = document.getElementById('episodeInfo');
    if (!el) return;
    if (currentEpisodes.length > 0) {
        if (currentVideoIsVariety) {
            const label = formatEpisodeButtonLabel(currentEpisodeIndex, currentEpisodeLabels, true);
            el.textContent = label
                ? `${label} (${currentEpisodeIndex + 1}/${currentEpisodes.length})`
                : `第 ${currentEpisodeIndex + 1}/${currentEpisodes.length} 期`;
        } else {
            el.textContent = `第 ${currentEpisodeIndex + 1}/${currentEpisodes.length} 集`;
        }
    } else {
        el.textContent = '无集数信息';
    }
    updateFavoriteButtonUI();
}

// 更新按钮状态
function updateButtonStates() {
    const prevButton = document.getElementById('prevButton');
    const nextButton = document.getElementById('nextButton');

    // 处理上一集按钮
    if (currentEpisodeIndex > 0) {
        prevButton.classList.remove('bg-gray-700', 'cursor-not-allowed');
        prevButton.classList.add('bg-[#222]', 'hover:bg-[#333]');
        prevButton.removeAttribute('disabled');
    } else {
        prevButton.classList.add('bg-gray-700', 'cursor-not-allowed');
        prevButton.classList.remove('bg-[#222]', 'hover:bg-[#333]');
        prevButton.setAttribute('disabled', '');
    }

    // 处理下一集按钮
    if (currentEpisodeIndex < currentEpisodes.length - 1) {
        nextButton.classList.remove('bg-gray-700', 'cursor-not-allowed');
        nextButton.classList.add('bg-[#222]', 'hover:bg-[#333]');
        nextButton.removeAttribute('disabled');
    } else {
        nextButton.classList.add('bg-gray-700', 'cursor-not-allowed');
        nextButton.classList.remove('bg-[#222]', 'hover:bg-[#333]');
        nextButton.setAttribute('disabled', '');
    }
}

// 渲染集数按钮（超过 50 集自动分段，默认高亮当前集所在分段）
const PLAYER_EP_CHUNK_SIZE = 50;
let activePlayerChunk = -1;

function renderEpisodes(forceChunk = null) {
    const episodesList = document.getElementById('episodesList');
    const chunkTabsEl = document.getElementById('episodeChunkTabs');
    const filterBarEl = document.getElementById('episodeFilterBar');
    if (!episodesList) return;

    if (!currentEpisodes || currentEpisodes.length === 0) {
        episodesList.innerHTML = '<div class="col-span-full text-center text-gray-400 py-8">没有可用的集数</div>';
        if (chunkTabsEl) chunkTabsEl.classList.add('hidden');
        if (filterBarEl) filterBarEl.classList.add('hidden');
        return;
    }

    const total = currentEpisodes.length;
    const mainCount = currentVideoIsVariety ? countVarietyMainEpisodes(total, currentEpisodeLabels) : total;
    const hasVarietyExtras = currentVideoIsVariety && mainCount > 0 && mainCount < total;

    if (filterBarEl) {
        if (hasVarietyExtras) {
            const activeCls = 'px-2.5 py-1 rounded-lg text-xs border transition-colors bg-cyan-500 text-black border-cyan-400 font-semibold';
            const inactiveCls = 'px-2.5 py-1 rounded-lg text-xs border transition-colors bg-white/10 text-gray-300 border-white/10 hover:bg-white/20';
            filterBarEl.innerHTML = `
                <button type="button" onclick="setPlayerVarietyFilter(true)" class="${varietyMainOnly ? activeCls : inactiveCls}">正片期 (${mainCount})</button>
                <button type="button" onclick="setPlayerVarietyFilter(false)" class="${!varietyMainOnly ? activeCls : inactiveCls}">全部 (${total})</button>
                <span class="text-xs text-gray-400 ml-1">${varietyMainOnly ? `当前显示 ${mainCount} 期正片` : `共 ${total} 项（含特辑/花絮/加更）`}</span>
            `;
            filterBarEl.classList.remove('hidden');
        } else {
            filterBarEl.classList.add('hidden');
            filterBarEl.innerHTML = '';
        }
    }

    const orderedAll = [];
    if (episodesReversed) {
        for (let i = total - 1; i >= 0; i--) orderedAll.push(i);
    } else {
        for (let i = 0; i < total; i++) orderedAll.push(i);
    }

    let allIndices = orderedAll;
    if (hasVarietyExtras && varietyMainOnly) {
        const filtered = orderedAll.filter(i => !isVarietyExtraLabel(currentEpisodeLabels[i]) || i === currentEpisodeIndex);
        if (filtered.length > 0) allIndices = filtered;
    }

    const visibleTotal = allIndices.length;
    let displayIndices = allIndices;
    if (visibleTotal > PLAYER_EP_CHUNK_SIZE) {
        const chunkCount = Math.ceil(visibleTotal / PLAYER_EP_CHUNK_SIZE);
        if (forceChunk !== null && forceChunk >= 0 && forceChunk < chunkCount) {
            activePlayerChunk = forceChunk;
        } else if (activePlayerChunk < 0 || activePlayerChunk >= chunkCount) {
            const posOfCurrent = allIndices.indexOf(currentEpisodeIndex);
            activePlayerChunk = posOfCurrent >= 0 ? Math.floor(posOfCurrent / PLAYER_EP_CHUNK_SIZE) : 0;
        }
        const start = activePlayerChunk * PLAYER_EP_CHUNK_SIZE;
        const end = Math.min(visibleTotal, start + PLAYER_EP_CHUNK_SIZE);
        displayIndices = allIndices.slice(start, end);

        if (chunkTabsEl) {
            let tabsHtml = '';
            for (let c = 0; c < chunkCount; c++) {
                const s = c * PLAYER_EP_CHUNK_SIZE;
                const e = Math.min(visibleTotal, s + PLAYER_EP_CHUNK_SIZE);
                const label = `${s + 1}-${e}`;
                tabsHtml += `<button type="button" onclick="renderEpisodes(${c})" class="px-2.5 py-1 rounded-lg text-xs transition-colors ${c === activePlayerChunk ? 'bg-cyan-500 text-black font-semibold' : 'bg-white/10 text-gray-300 hover:bg-white/20'}">${label}</button>`;
            }
            chunkTabsEl.innerHTML = tabsHtml;
            chunkTabsEl.classList.remove('hidden');
        }
    } else if (chunkTabsEl) {
        chunkTabsEl.classList.add('hidden');
        chunkTabsEl.innerHTML = '';
        activePlayerChunk = -1;
    }

    const wide = currentVideoIsVariety || displayIndices.some(idx => formatEpisodeButtonLabel(idx, currentEpisodeLabels, currentVideoIsVariety).length > 5);
    episodesList.className = wide
        ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2'
        : 'grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2';

    const escapeBtn = (s) => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    let html = '';
    displayIndices.forEach(realIndex => {
        const isActive = realIndex === currentEpisodeIndex;
        const label = formatEpisodeButtonLabel(realIndex, currentEpisodeLabels, currentVideoIsVariety);
        const safeLabel = escapeBtn(label);
        html += `
            <button id="episode-${realIndex}" 
                    onclick="playEpisode(${realIndex})" 
                    title="${safeLabel}"
                    class="px-3 py-2 ${isActive ? 'episode-active' : '!bg-[#222] hover:!bg-[#333] hover:!shadow-none'} !border ${isActive ? '!border-blue-500' : '!border-[#333]'} rounded-lg transition-colors text-center text-xs sm:text-sm truncate episode-btn">
                ${safeLabel}
            </button>
        `;
    });

    episodesList.innerHTML = html;
}

// 播放指定集数
function playEpisode(index) {
    // 确保index在有效范围内
    if (index < 0 || index >= currentEpisodes.length) {
        return;
    }

    // 保存当前播放进度（如果正在播放）
    if (art && art.video && !art.video.paused && !videoHasEnded) {
        saveCurrentProgress();
    }

    // 清除进度保存计时器
    if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
        progressSaveInterval = null;
    }

    // 首先隐藏之前可能显示的错误
    document.getElementById('error').style.display = 'none';
    // 显示加载指示器
    document.getElementById('player-loading').style.display = 'flex';
    document.getElementById('player-loading').innerHTML = `
        <div class="loading-spinner"></div>
        <div>正在加载视频...</div>
    `;

    // 获取 sourceCode
    const urlParams2 = new URLSearchParams(window.location.search);
    const sourceCode = urlParams2.get('source_code');

    // 准备切换剧集的URL
    const url = currentEpisodes[index];

    // 更新当前剧集索引
    currentEpisodeIndex = index;
    currentVideoUrl = url;
    videoHasEnded = false; // 重置视频结束标志

    // 更新URL参数（不刷新页面）
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.set('index', index);
    currentUrl.searchParams.set('url', url);
    currentUrl.searchParams.delete('position');
    window.history.replaceState({}, '', currentUrl.toString());

    const nextMode = detectPlaybackType(url);
    if (isWebkit || nextMode !== currentPlaybackMode || nextMode === 'direct') {
        initPlayer(url);
    } else {
        art.switch = url;
    }

    // 更新UI
    updateEpisodeInfo();
    updateButtonStates();
    renderEpisodes();

    // 重置用户点击位置记录
    userClickedPosition = null;

    // 三秒后保存到历史记录
    setTimeout(() => saveToHistory(), 3000);
}

// 播放上一集
function playPreviousEpisode() {
    if (currentEpisodeIndex > 0) {
        playEpisode(currentEpisodeIndex - 1);
    }
}

// 播放下一集
function playNextEpisode() {
    if (currentEpisodeIndex < currentEpisodes.length - 1) {
        playEpisode(currentEpisodeIndex + 1);
    }
}

// 复制播放链接
function copyLinks() {
    // 尝试从URL中获取参数
    const urlParams = new URLSearchParams(window.location.search);
    const linkUrl = urlParams.get('url') || '';
    if (linkUrl !== '') {
        navigator.clipboard.writeText(linkUrl).then(() => {
            showToast('播放链接已复制', 'success');
        }).catch(err => {
            showToast('复制失败，请检查浏览器权限', 'error');
        });
    }
}

// 切换集数排序
function toggleEpisodeOrder() {
    episodesReversed = !episodesReversed;

    // 保存到localStorage
    localStorage.setItem('episodesReversed', episodesReversed);

    // 重新渲染集数列表
    renderEpisodes();

    // 更新排序按钮
    updateOrderButton();
}

// 更新排序按钮状态
function updateOrderButton() {
    const orderText = document.getElementById('orderText');
    const orderIcon = document.getElementById('orderIcon');

    if (orderText && orderIcon) {
        orderText.textContent = episodesReversed ? '正序排列' : '倒序排列';
        orderIcon.style.transform = episodesReversed ? 'rotate(180deg)' : '';
    }
}

// 在播放器初始化后添加视频到历史记录
function saveToHistory() {
    // 确保 currentEpisodes 非空且有当前视频URL
    if (!currentEpisodes || currentEpisodes.length === 0 || !currentVideoUrl) {
        return;
    }

    // 尝试从URL中获取参数
    const urlParams = new URLSearchParams(window.location.search);
    const sourceName = urlParams.get('source') || '';
    const sourceCode = urlParams.get('source') || '';
    const id_from_params = urlParams.get('id'); // Get video ID from player URL (passed as 'id')

    // 获取当前播放进度
    let currentPosition = 0;
    let videoDuration = 0;

    if (art && art.video) {
        currentPosition = art.video.currentTime;
        videoDuration = art.video.duration;
    }

    // Define a show identifier: Prioritize sourceName_id, fallback to first episode URL or current video URL
    let show_identifier_for_video_info;
    if (sourceName && id_from_params) {
        show_identifier_for_video_info = `${sourceName}_${id_from_params}`;
    } else {
        show_identifier_for_video_info = (currentEpisodes && currentEpisodes.length > 0) ? currentEpisodes[0] : currentVideoUrl;
    }

    // 构建要保存的视频信息对象
    const videoInfo = {
        title: currentVideoTitle,
        directVideoUrl: currentVideoUrl, // Current episode's direct URL
        url: `player.html?url=${encodeURIComponent(currentVideoUrl)}&title=${encodeURIComponent(currentVideoTitle)}&source=${encodeURIComponent(sourceName)}&source_code=${encodeURIComponent(sourceCode)}&id=${encodeURIComponent(id_from_params || '')}&index=${currentEpisodeIndex}&position=${Math.floor(currentPosition || 0)}`,
        episodeIndex: currentEpisodeIndex,
        sourceName: sourceName,
        vod_id: id_from_params || '', // Store the ID from params as vod_id in history item
        sourceCode: sourceCode,
        showIdentifier: show_identifier_for_video_info, // Identifier for the show/series
        timestamp: Date.now(),
        playbackPosition: currentPosition,
        duration: videoDuration,
        episodes: currentEpisodes && currentEpisodes.length > 0 ? [...currentEpisodes] : []
    };
    
    try {
        const history = JSON.parse(localStorage.getItem('viewingHistory') || '[]');

        // 检查是否已经存在相同的系列记录 (基于标题、来源和 showIdentifier)
        const existingIndex = history.findIndex(item => 
            item.title === videoInfo.title && 
            item.sourceName === videoInfo.sourceName && 
            item.showIdentifier === videoInfo.showIdentifier
        );

        if (existingIndex !== -1) {
            // 存在则更新现有记录的当前集数、时间戳、播放进度和URL等
            const existingItem = history[existingIndex];
            existingItem.episodeIndex = videoInfo.episodeIndex;
            existingItem.timestamp = videoInfo.timestamp;
            existingItem.sourceName = videoInfo.sourceName; // Should be consistent, but update just in case
            existingItem.sourceCode = videoInfo.sourceCode;
            existingItem.vod_id = videoInfo.vod_id;
            
            // Update URLs to reflect the current episode being watched
            existingItem.directVideoUrl = videoInfo.directVideoUrl; // Current episode's direct URL
            existingItem.url = videoInfo.url; // Player link for the current episode

            // 更新播放进度信息
            existingItem.playbackPosition = videoInfo.playbackPosition > 10 ? videoInfo.playbackPosition : (existingItem.playbackPosition || 0);
            existingItem.duration = videoInfo.duration || existingItem.duration;
            
            // 更新集数列表（如果新的集数列表与存储的不同，例如集数增加了）
            if (videoInfo.episodes && videoInfo.episodes.length > 0) {
                if (!existingItem.episodes || 
                    !Array.isArray(existingItem.episodes) || 
                    existingItem.episodes.length !== videoInfo.episodes.length || 
                    !videoInfo.episodes.every((ep, i) => ep === existingItem.episodes[i])) { // Basic check for content change
                    existingItem.episodes = [...videoInfo.episodes]; // Deep copy
                }
            }
            
            // 移到最前面
            const updatedItem = history.splice(existingIndex, 1)[0];
            history.unshift(updatedItem);
        } else {
            // 添加新记录到最前面
            history.unshift(videoInfo);
        }

        // 限制历史记录数量为50条
        if (history.length > 50) history.splice(50);

        localStorage.setItem('viewingHistory', JSON.stringify(history));
        if (window.CloudSync && typeof window.CloudSync.schedulePush === 'function') {
            window.CloudSync.schedulePush();
        }
    } catch (e) {
    }
}

// 显示恢复位置提示
function showPositionRestoreHint(position) {
    if (!position || position < 10) return;

    // 创建提示元素
    const hint = document.createElement('div');
    hint.className = 'position-restore-hint';
    hint.innerHTML = `
        <div class="hint-content">
            已从 ${formatTime(position)} 继续播放
        </div>
    `;

    // 添加到播放器容器
    const playerContainer = document.querySelector('.player-container'); // Ensure this selector is correct
    if (playerContainer) { // Check if playerContainer exists
        playerContainer.appendChild(hint);
    } else {
        return; // Exit if container not found
    }

    // 显示提示
    setTimeout(() => {
        hint.classList.add('show');

        // 3秒后隐藏
        setTimeout(() => {
            hint.classList.remove('show');
            setTimeout(() => hint.remove(), 300);
        }, 3000);
    }, 100);
}

// 格式化时间为 mm:ss 格式
function formatTime(seconds) {
    if (isNaN(seconds)) return '00:00';

    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = Math.floor(seconds % 60);

    return `${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
}

// 开始定期保存播放进度
function startProgressSaveInterval() {
    // 清除可能存在的旧计时器
    if (progressSaveInterval) {
        clearInterval(progressSaveInterval);
    }

    // 每30秒保存一次播放进度
    progressSaveInterval = setInterval(saveCurrentProgress, 30000);
}

// 保存当前播放进度（云同步默认按 45 秒节流，暂停/切集/关页传 true 立即触发）
function saveCurrentProgress(forceCloudSync = false) {
    if (!art || !art.video) return;
    const currentTime = art.video.currentTime;
    const duration = art.video.duration;
    if (!duration || currentTime < 1) return;

    // 在localStorage中保存进度
    const progressKey = `videoProgress_${getVideoId()}`;
    const progressData = {
        position: currentTime,
        duration: duration,
        timestamp: Date.now()
    };
    try {
        const isNewProgressKey = !localStorage.getItem(progressKey);
        localStorage.setItem(progressKey, JSON.stringify(progressData));
        // 仅在新增条目或首次检查时扫描淘汰超量 videoProgress_*（上限 50）
        if (isNewProgressKey || !hasCheckedProgressQuota) {
            hasCheckedProgressQuota = true;
            try {
                const keys = [];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k && k.startsWith('videoProgress_')) {
                        let ts = 0;
                        try { ts = Number(JSON.parse(localStorage.getItem(k) || '{}').timestamp) || 0; } catch {}
                        keys.push({ k, ts });
                    }
                }
                if (keys.length > 50) {
                    keys.sort((a, b) => a.ts - b.ts);
                    const toRemove = keys.length - 50;
                    for (let i = 0; i < toRemove; i++) {
                        localStorage.removeItem(keys[i].k);
                    }
                }
            } catch {}
        }
        // --- 新增：同步更新 viewingHistory 中的进度 ---
        try {
            const historyRaw = localStorage.getItem('viewingHistory');
            if (historyRaw) {
                const history = JSON.parse(historyRaw);
                // 用 title + 集数索引唯一标识
                const idx = history.findIndex(item =>
                    item.title === currentVideoTitle &&
                    (item.episodeIndex === undefined || item.episodeIndex === currentEpisodeIndex)
                );
                if (idx !== -1) {
                    // 只在进度有明显变化时才更新，减少写入
                    if (
                        Math.abs((history[idx].playbackPosition || 0) - currentTime) > 2 ||
                        Math.abs((history[idx].duration || 0) - duration) > 2
                    ) {
                        const now = Date.now();
                        history[idx].playbackPosition = currentTime;
                        history[idx].duration = duration;
                        history[idx].timestamp = now;
                        localStorage.setItem('viewingHistory', JSON.stringify(history));
                        if (
                            window.CloudSync &&
                            typeof window.CloudSync.schedulePush === 'function' &&
                            (forceCloudSync || (now - lastCloudProgressPushAt >= 45000))
                        ) {
                            lastCloudProgressPushAt = now;
                            window.CloudSync.schedulePush();
                        }
                    }
                }
            }
        } catch (e) {
        }
    } catch (e) {
    }
}

// 设置移动端手势控制（长按三倍速 + 左右滑进度 + 右半上下滑音量 + 左半上下滑亮度）
function setupLongPressSpeedControl() {
    if (!art || !art.video) return;

    const playerElement = document.getElementById('player');
    if (!playerElement) return;
    const gestureSignal = playerAbortController ? playerAbortController.signal : undefined;
    let longPressTimer = null;
    let originalPlaybackRate = 1.0;
    let isLongPress = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let gestureMode = null; // 'seek' | 'volume' | 'brightness'
    let startVolume = 0.8;
    let startBrightness = currentBrightness;
    let startSeekTime = 0;
    let pendingSeekTime = null;

    function showSpeedHint(speed) {
        showShortcutHint(`${speed}倍速`, 'right');
    }

    playerElement.oncontextmenu = () => {
        const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
        return !isMobile;
    };

    playerElement.addEventListener('touchstart', function (e) {
        if (!e.touches || e.touches.length !== 1 || !art || !art.video) return;
        const touch = e.touches[0];
        touchStartX = touch.clientX;
        touchStartY = touch.clientY;
        gestureMode = null;
        pendingSeekTime = null;
        startVolume = art.volume;
        startBrightness = currentBrightness;
        startSeekTime = art.video.currentTime || 0;

        if (!art.video.paused) {
            originalPlaybackRate = art.video.playbackRate;
            longPressTimer = setTimeout(() => {
                if (gestureMode || !art || !art.video || art.video.paused) {
                    clearTimeout(longPressTimer);
                    longPressTimer = null;
                    return;
                }
                art.video.playbackRate = 3.0;
                isLongPress = true;
                showSpeedHint(3.0);
            }, 500);
        }
    }, { passive: true, signal: gestureSignal });

    playerElement.addEventListener('touchmove', function (e) {
        if (!e.touches || e.touches.length !== 1 || !art || !art.video) return;
        const touch = e.touches[0];
        const dx = touch.clientX - touchStartX;
        const dy = touch.clientY - touchStartY;

        if (isLongPress) {
            e.preventDefault();
            return;
        }

        // 一旦手指滑动 > 10px，取消 3 倍速长按定时器
        if ((Math.abs(dx) > 10 || Math.abs(dy) > 10) && longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }

        if (!gestureMode) {
            if (Math.abs(dx) > 24 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                gestureMode = 'seek';
            } else if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.2) {
                const rect = playerElement.getBoundingClientRect();
                gestureMode = (touchStartX - rect.left) > (rect.width / 2) ? 'volume' : 'brightness';
            } else {
                return;
            }
        }

        e.preventDefault();
        if (gestureMode === 'seek' && art.video.duration > 0) {
            const deltaSec = (dx / Math.max(playerElement.clientWidth, 1)) * 120;
            pendingSeekTime = Math.max(0, Math.min(art.video.duration - 1, startSeekTime + deltaSec));
            const diffStr = deltaSec >= 0 ? `+${Math.round(deltaSec)}s` : `${Math.round(deltaSec)}s`;
            showShortcutHint(`${formatTime(pendingSeekTime)} (${diffStr})`, deltaSec >= 0 ? 'right' : 'left');
        } else if (gestureMode === 'volume') {
            const nextVol = Math.max(0, Math.min(1, startVolume - (dy / 180)));
            art.volume = nextVol;
            showShortcutHint(`音量 ${Math.round(nextVol * 100)}%`, dy < 0 ? 'up' : 'down');
        } else if (gestureMode === 'brightness') {
            const nextBri = Math.max(0.4, Math.min(1.0, startBrightness - (dy / 220)));
            currentBrightness = nextBri;
            // 通过 CSS 变量叠加亮度，避免覆盖画质增强 filter
            playerElement.style.setProperty('--video-brightness', nextBri.toFixed(2));
            showShortcutHint(`亮度 ${Math.round(nextBri * 100)}%`, dy < 0 ? 'up' : 'down');
        }
    }, { passive: false, signal: gestureSignal });

    playerElement.addEventListener('touchend', function (e) {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
        if (isLongPress && art && art.video) {
            art.video.playbackRate = originalPlaybackRate;
            isLongPress = false;
            showSpeedHint(originalPlaybackRate);
            e.preventDefault();
            return;
        }
        if (gestureMode === 'seek' && pendingSeekTime !== null && art) {
            art.seek(pendingSeekTime);
            pendingSeekTime = null;
        }
        gestureMode = null;
    }, { signal: gestureSignal });

    playerElement.addEventListener('touchcancel', function () {
        if (longPressTimer) {
            clearTimeout(longPressTimer);
            longPressTimer = null;
        }
        if (isLongPress && art && art.video) {
            art.video.playbackRate = originalPlaybackRate;
            isLongPress = false;
        }
        gestureMode = null;
        pendingSeekTime = null;
    }, { signal: gestureSignal });

    // 视频暂停时取消长按状态
    if (art && art.video) {
        art.video.addEventListener('pause', function () {
            if (isLongPress && art && art.video) {
                art.video.playbackRate = originalPlaybackRate;
                isLongPress = false;
            }
            if (longPressTimer) {
                clearTimeout(longPressTimer);
                longPressTimer = null;
            }
        }, { signal: gestureSignal });
    }
}

// 清除视频进度记录
function clearVideoProgress() {
    const progressKey = `videoProgress_${getVideoId()}`;
    try {
        localStorage.removeItem(progressKey);
    } catch (e) {
    }
}

// 获取视频唯一标识
function getVideoId() {
    // 使用视频标题和集数索引作为唯一标识
    // If currentVideoUrl is available and more unique, prefer it. Otherwise, fallback.
    if (currentVideoUrl) {
        return `${encodeURIComponent(currentVideoUrl)}`;
    }
    return `${encodeURIComponent(currentVideoTitle)}_${currentEpisodeIndex}`;
}

let controlsLocked = false;
function toggleControlsLock() {
    const container = document.getElementById('playerContainer');
    controlsLocked = !controlsLocked;
    container.classList.toggle('controls-locked', controlsLocked);
    const icon = document.getElementById('lockIcon');
    // 切换图标：锁 / 解锁
    icon.innerHTML = controlsLocked
        ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d=\"M12 15v2m0-8V7a4 4 0 00-8 0v2m8 0H4v8h16v-8H6v-6z\"/>'
        : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d=\"M15 11V7a3 3 0 00-6 0v4m-3 4h12v6H6v-6z\"/>';
}

// 支持在iframe中关闭播放器
function closeEmbeddedPlayer() {
    try {
        if (window.self !== window.top) {
            // 如果在iframe中，尝试调用父窗口的关闭方法
            if (window.parent && typeof window.parent.closeVideoPlayer === 'function') {
                window.parent.closeVideoPlayer();
                return true;
            }
        }
    } catch (e) {
        console.error('尝试关闭嵌入式播放器失败:', e);
    }
    return false;
}

function renderResourceInfoBar() {
    // 获取容器元素
    const container = document.getElementById('resourceInfoBarContainer');
    if (!container) {
        console.error('找不到资源信息卡片容器');
        return;
    }
    
    // 获取当前视频 source_code
    const urlParams = new URLSearchParams(window.location.search);
    const currentSource = urlParams.get('source') || '';
    
    // 显示临时加载状态
    container.innerHTML = `
      <div class="resource-info-bar-left flex">
        <span>加载中...</span>
        <span class="resource-info-bar-videos">-</span>
      </div>
      <button class="resource-switch-btn flex" id="switchResourceBtn" onclick="showSwitchResourceModal()">
        <span class="resource-switch-icon">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v16m0 0l-6-6m6 6l6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
        切换资源
      </button>
    `;

    // 查找当前源名称，从 API_SITES 和 custom_api 中查找即可
    let resourceName = currentSource
    if (currentSource && API_SITES[currentSource]) {
        resourceName = API_SITES[currentSource].name;
    }
    if (resourceName === currentSource) {
        const customAPIs = JSON.parse(localStorage.getItem('customAPIs') || '[]');
        const customIndex = parseInt(currentSource.replace('custom_', ''), 10);
        if (customAPIs[customIndex]) {
            resourceName = customAPIs[customIndex].name || '自定义资源';
        }
    }

    container.innerHTML = `
      <div class="resource-info-bar-left flex">
        <span>${escapePlayerHtml(resourceName)}</span>
        <span class="resource-info-bar-videos">${currentEpisodes.length} 个视频</span>
      </div>
      <button class="resource-switch-btn flex" id="switchResourceBtn" onclick="showSwitchResourceModal()">
        <span class="resource-switch-icon">
          <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M12 4v16m0 0l-6-6m6 6l6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
        切换资源
      </button>
    `;
}

// 测试视频源速率的函数
async function testVideoSourceSpeed(sourceKey, vodId) {
    try {
        const startTime = performance.now();
        
        // 构建API参数
        let apiParams = '';
        if (sourceKey.startsWith('custom_')) {
            const customIndex = sourceKey.replace('custom_', '');
            const customApi = getCustomApiInfo(customIndex);
            if (!customApi) {
                return { speed: -1, error: 'API配置无效' };
            }
            if (customApi.detail) {
                apiParams = '&customApi=' + encodeURIComponent(customApi.url) + '&customDetail=' + encodeURIComponent(customApi.detail) + '&source=custom';
            } else {
                apiParams = '&customApi=' + encodeURIComponent(customApi.url) + '&source=custom';
            }
        } else {
            apiParams = '&source=' + sourceKey;
        }
        
        // 获取视频详情（移除破坏缓存的时间戳）
        const response = await fetch(`/api/detail?id=${encodeURIComponent(vodId)}${apiParams}`, {
            method: 'GET'
        });
        
        if (!response.ok) {
            return { speed: -1, error: '获取失败' };
        }
        
        const data = await response.json();
        
        if (!data.episodes || data.episodes.length === 0) {
            return { speed: -1, error: '无播放源' };
        }
        
        // 测试第一个播放链接的响应速度
        const firstEpisodeUrl = data.episodes[0];
        if (!firstEpisodeUrl) {
            return { speed: -1, error: '链接无效' };
        }
        
        // 测试视频链接响应时间（超时缩短至3秒）
        try {
            await fetch(firstEpisodeUrl, {
                method: 'HEAD',
                mode: 'no-cors',
                cache: 'no-cache',
                signal: AbortSignal.timeout(3000)
            });
            
            const videoTestEnd = performance.now();
            const totalTime = videoTestEnd - startTime;
            
            // 返回总响应时间（毫秒）
            return { 
                speed: Math.round(totalTime),
                episodes: data.episodes.length,
                error: null 
            };
        } catch (videoError) {
            // 如果视频链接测试失败，只返回API响应时间
            const apiTime = performance.now() - startTime;
            return { 
                speed: Math.round(apiTime),
                episodes: data.episodes.length,
                error: null,
                note: 'API响应' 
            };
        }
        
    } catch (error) {
        return { 
            speed: -1, 
            error: error.name === 'AbortError' ? '超时' : '测试失败' 
        };
    }
}

// 格式化速度显示
function formatSpeedDisplay(speedResult) {
    if (speedResult.speed === -1) {
        return `<span class="speed-indicator error">❌ ${speedResult.error}</span>`;
    }
    
    const speed = speedResult.speed;
    let className = 'speed-indicator good';
    let icon = '🟢';
    
    if (speed > 2000) {
        className = 'speed-indicator poor';
        icon = '🔴';
    } else if (speed > 1000) {
        className = 'speed-indicator medium';
        icon = '🟡';
    }
    
    const note = speedResult.note ? ` (${speedResult.note})` : '';
    return `<span class="${className}">${icon} ${speed}ms${note}</span>`;
}

async function fetchDetailForSwitch(sourceKey, vodId) {
    let apiParams = '';
    if (sourceKey.startsWith('custom_')) {
        const customIndex = sourceKey.replace('custom_', '');
        const customApi = getSafeCustomApiInfo(customIndex);
        if (!customApi) return null;
        apiParams = customApi.detail
            ? `&customApi=${encodeURIComponent(customApi.url)}&customDetail=${encodeURIComponent(customApi.detail)}&source=custom`
            : `&customApi=${encodeURIComponent(customApi.url)}&source=custom`;
    } else {
        apiParams = `&source=${encodeURIComponent(sourceKey)}`;
    }
    try {
        const resp = await fetch(`/api/detail?id=${encodeURIComponent(vodId)}${apiParams}`);
        if (!resp.ok) return null;
        const data = await resp.json();
        if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) return null;
        return data;
    } catch {
        return null;
    }
}

async function showSwitchResourceModal() {
    const urlParams = new URLSearchParams(window.location.search);
    const currentSourceCode = urlParams.get('source') || '';
    const currentVideoId = urlParams.get('id') || '';

    const modal = document.getElementById('modal');
    const modalTitle = document.getElementById('modalTitle');
    const modalContent = document.getElementById('modalContent');

    modalTitle.innerHTML = `<span class="break-words">${escapePlayerHtml(currentVideoTitle)}</span>`;
    modalContent.innerHTML = '<div style="text-align:center;padding:24px;color:#94a3b8;grid-column:1/-1;">正在汇总并探测可用播放源...</div>';
    modal.classList.remove('hidden');

    // 1. 优先复用 currentGroupSources，并补充已选中但未包含的源（仅拉第 1 页）
    const candidateMap = new Map();
    for (const s of (currentGroupSources || [])) {
        if (!s || !s.source_code || !s.vod_id) continue;
        candidateMap.set(`${s.source_code}`, {
            source_code: s.source_code,
            source_name: s.source_name || API_SITES[s.source_code]?.name || s.source_code,
            vod_id: String(s.vod_id),
            vod_name: s.vod_name || currentVideoTitle,
            vod_pic: s.vod_pic || ''
        });
    }

    const extraAPIs = selectedAPIs.filter(k => !candidateMap.has(String(k)));
    if (extraAPIs.length > 0) {
        await Promise.all(extraAPIs.map(async (apiKey) => {
            try {
                const queryResult = await searchByAPIAndKeyWord(apiKey, currentVideoTitle, { maxPages: 1, timeoutMs: 3500 });
                if (!Array.isArray(queryResult) || queryResult.length === 0) return;
                const matched = queryResult.find(r => r.vod_name === currentVideoTitle) || queryResult[0];
                const customIndex = parseInt(apiKey.replace('custom_', ''), 10);
                const sourceName = API_SITES[apiKey]?.name || customAPIs[customIndex]?.name || apiKey;
                candidateMap.set(`${apiKey}`, {
                    source_code: apiKey,
                    source_name: sourceName,
                    vod_id: String(matched.vod_id),
                    vod_name: matched.vod_name,
                    vod_pic: matched.vod_pic || ''
                });
            } catch {}
        }));
    }

    const entries = Array.from(candidateMap.values());
    if (entries.length === 0) {
        modalContent.innerHTML = '<div style="text-align:center;padding:24px;color:#94a3b8;">未找到其他可用播放源</div>';
        return;
    }

    // 2. 并行拉取各源详情
    const detailList = await Promise.all(entries.map(async (entry) => {
        const started = performance.now();
        const detail = await fetchDetailForSwitch(entry.source_code, entry.vod_id);
        return {
            entry,
            episodes: detail?.episodes || [],
            firstUrl: detail?.episodes?.[0] || '',
            apiMs: Math.round(performance.now() - started)
        };
    }));

    // 3. 复用 5 分钟内已有探测缓存，仅为未探测源调用 /edge/probe
    const probeMap = new Map();
    const isCacheFresh = probedGroupSourcesAt && (Date.now() - probedGroupSourcesAt < PROBE_CACHE_TTL_MS);
    if (isCacheFresh) {
        for (const r of probedGroupSources) {
            probeMap.set(`${r.source_code}::${r.vod_id}`, r);
        }
    }
    const missingProbe = detailList.filter(d => d.firstUrl && !probeMap.has(`${d.entry.source_code}::${d.entry.vod_id}`));
    if (missingProbe.length > 0) {
        try {
            const probeUrl = window.ProxyAuth?.addAuthToProxyUrl
                ? await window.ProxyAuth.addAuthToProxyUrl('/edge/probe')
                : '/edge/probe';
            const probeResp = await fetch(probeUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    candidates: missingProbe.map(d => ({
                        source_code: d.entry.source_code,
                        source_name: d.entry.source_name,
                        vod_id: d.entry.vod_id,
                        url: d.firstUrl
                    }))
                })
            });
            if (probeResp.ok) {
                const probeData = await probeResp.json();
                for (const r of (probeData.results || [])) {
                    probeMap.set(`${r.source_code}::${r.vod_id}`, r);
                }
                persistProbedGroupSources(Array.from(probeMap.values()));
            }
        } catch {}
    }

    // 4. 排序：当前播放源排第一，其余按可用性 > 真实清晰度 > CORS 直连 > 延迟排序
    detailList.sort((a, b) => {
        const isCurA = String(a.entry.source_code) === String(currentSourceCode) && String(a.entry.vod_id) === String(currentVideoId);
        const isCurB = String(b.entry.source_code) === String(currentSourceCode) && String(b.entry.vod_id) === String(currentVideoId);
        if (isCurA && !isCurB) return -1;
        if (!isCurA && isCurB) return 1;

        const pA = probeMap.get(`${a.entry.source_code}::${a.entry.vod_id}`);
        const pB = probeMap.get(`${b.entry.source_code}::${b.entry.vod_id}`);
        const okA = pA ? (pA.ok ? 1 : 0) : (a.firstUrl ? 1 : 0);
        const okB = pB ? (pB.ok ? 1 : 0) : (b.firstUrl ? 1 : 0);
        if (okB !== okA) return okB - okA;
        if (pA && pB) {
            return compareProbeByQuality(pA, pB);
        }
        return a.apiMs - b.apiMs;
    });

    // 5. 渲染卡片
    let html = '<div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 p-2">';
    for (const item of detailList) {
        const { entry, episodes, firstUrl, apiMs } = item;
        const isCurrentSource = String(entry.source_code) === String(currentSourceCode) && String(entry.vod_id) === String(currentVideoId);
        const probe = probeMap.get(`${entry.source_code}::${entry.vod_id}`);

        let statusBadge = '';
        if (!firstUrl) {
            statusBadge = `<span class="res-badge res-status-err">❌ 无源</span>`;
        } else if (probe) {
            if (probe.ok) {
                const msCls = probe.ms <= 1200 ? 'res-status-ok' : 'res-status-slow';
                statusBadge = `<span class="res-badge ${msCls}">✅ ${probe.ms}ms</span>`;
            } else {
                statusBadge = `<span class="res-badge res-status-err">❌ ${escapePlayerHtml(probe.error || '不可用')}</span>`;
            }
        } else {
            statusBadge = `<span class="res-badge res-badge-sd">${apiMs}ms</span>`;
        }

        const resBadge = (probe && probe.ok && probe.resolution)
            ? `<span class="res-badge ${getResBadgeClass(probe.resolution)}">${escapePlayerHtml(probe.resolution)}</span>`
            : '';
        const brText = (probe && probe.ok) ? formatPlayerBitrate(probe) : '';
        const brBadge = brText
            ? `<span class="res-badge ${getBitrateBadgeClass(probe)}">${escapePlayerHtml(brText)}</span>`
            : '';
        const corsBadge = (probe && probe.ok)
            ? `<span class="text-[10px] px-1 py-0.5 rounded" style="background:${probe.corsOk ? 'rgba(16,185,129,0.2)' : 'rgba(245,158,11,0.2)'}; color:${probe.corsOk ? '#6ee7b7' : '#fcd34d'};">${probe.corsOk ? '直连' : '代理'}</span>`
            : '';

        html += `
            <div class="relative group res-source-card p-1.5 ${isCurrentSource ? 'opacity-65 cursor-not-allowed' : 'cursor-pointer'}"
                 ${!isCurrentSource && firstUrl ? `onclick="switchToResource('${entry.source_code}', '${entry.vod_id}')"` : ''}>
                <div class="aspect-[2/3] rounded-lg overflow-hidden bg-slate-800 relative">
                    <img src="${entry.vod_pic ? escapePlayerHtml(entry.vod_pic) : 'image/nomedia.png'}"
                         alt="${escapePlayerHtml(entry.vod_name)}"
                         class="w-full h-full object-cover"
                         onerror="this.onerror=null; this.src='image/nomedia.png'; this.classList.add('object-contain');">
                    <div class="absolute top-1.5 right-1.5 flex flex-col items-end gap-1">
                        ${statusBadge}
                        ${resBadge}
                        ${brBadge}
                    </div>
                    ${isCurrentSource ? `
                        <div class="absolute inset-0 flex items-center justify-center" style="background: rgba(0,0,0,0.45);">
                            <span class="res-badge res-badge-1080" style="font-size:11px; padding:3px 8px;">当前播放</span>
                        </div>
                    ` : ''}
                </div>
                <div class="mt-2 px-0.5">
                    <div class="text-xs font-medium text-gray-100 truncate">${escapePlayerHtml(entry.vod_name)}</div>
                    <div class="flex items-center justify-between gap-1 mt-1">
                        <span class="text-[10px] text-gray-400 truncate">${escapePlayerHtml(entry.source_name)}</span>
                        ${corsBadge}
                    </div>
                    <div class="text-[10px] text-gray-500 mt-0.5">${episodes.length ? `${episodes.length} 集` : '暂无剧集'}</div>
                </div>
            </div>
        `;
    }
    html += '</div>';
    modalContent.innerHTML = html;
}

// 切换资源的函数（支持自动切源续播）
async function switchToResource(sourceKey, vodId, isAuto = false) {
    const modal = document.getElementById('modal');
    if (modal) modal.classList.add('hidden');
    if (!isAuto) {
        manualSourceLocked = true;
        autoUpgradedBitrate = true;
        pendingResumeTime = (art && art.video && art.video.currentTime > 5) ? art.video.currentTime : 0;
        showLoading();
    }
    try {
        let apiParams = '';
        if (sourceKey.startsWith('custom_')) {
            const customIndex = sourceKey.replace('custom_', '');
            const customApi = getSafeCustomApiInfo(customIndex);
            if (!customApi) {
                showToast('自定义API配置无效', 'error');
                return;
            }
            apiParams = customApi.detail
                ? '&customApi=' + encodeURIComponent(customApi.url) + '&customDetail=' + encodeURIComponent(customApi.detail) + '&source=custom'
                : '&customApi=' + encodeURIComponent(customApi.url) + '&source=custom';
        } else {
            apiParams = '&source=' + encodeURIComponent(sourceKey);
        }

        const response = await fetch(`/api/detail?id=${encodeURIComponent(vodId)}${apiParams}`);
        const data = await response.json();

        if (!data.episodes || data.episodes.length === 0) {
            if (!isAuto) showToast('未找到播放资源', 'error');
            return;
        }

        const currentIndex = currentEpisodeIndex;
        const targetIndex = currentIndex < data.episodes.length ? currentIndex : 0;
        const targetUrl = data.episodes[targetIndex];
        const nextTitle = (data.videoInfo && data.videoInfo.title) || data.vod_name || currentVideoTitle || '未知视频';

        window.isSwitchingVideo = true;
        currentEpisodes = data.episodes;
        currentEpisodeLabels = Array.isArray(data.episodeLabels) ? data.episodeLabels : [];
        currentVideoIsVariety = Boolean(data.videoInfo?.isVariety);
        currentEpisodeIndex = targetIndex;
        currentVideoUrl = targetUrl;
        currentVideoTitle = nextTitle;
        videoHasEnded = false;

        if (currentVideoIsVariety) {
            const mainCount = countVarietyMainEpisodes(currentEpisodes.length, currentEpisodeLabels);
            varietyMainOnly = mainCount > 0 && mainCount < currentEpisodes.length && !isVarietyExtraLabel(currentEpisodeLabels[targetIndex]);
        } else {
            varietyMainOnly = false;
        }
        activePlayerChunk = -1;

        try {
            localStorage.setItem('currentVideoTitle', currentVideoTitle);
            localStorage.setItem('currentEpisodes', JSON.stringify(currentEpisodes));
            localStorage.setItem('currentEpisodeLabels', JSON.stringify(currentEpisodeLabels));
            localStorage.setItem('currentVideoIsVariety', String(currentVideoIsVariety));
            localStorage.setItem('currentEpisodeIndex', targetIndex);
            localStorage.setItem('currentSourceCode', sourceKey);
            localStorage.setItem('lastPlayTime', Date.now());
        } catch (e) {}

        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.set('id', vodId);
        nextUrl.searchParams.set('source', sourceKey);
        nextUrl.searchParams.set('url', targetUrl);
        nextUrl.searchParams.set('index', targetIndex);
        nextUrl.searchParams.set('title', currentVideoTitle);
        nextUrl.searchParams.delete('position');
        window.history.replaceState({}, '', nextUrl.toString());

        const titleEl = document.getElementById('videoTitle');
        if (titleEl) titleEl.textContent = currentVideoTitle;
        document.title = currentVideoTitle + ' - LibreTV播放器';

        const errorEl = document.getElementById('error');
        if (errorEl) errorEl.style.display = 'none';
        const loadingEl = document.getElementById('player-loading');
        if (loadingEl) {
            loadingEl.style.display = 'flex';
            loadingEl.innerHTML = `<div class="loading-spinner"></div><div>正在切换视频源...</div>`;
        }

        renderResourceInfoBar();
        renderEpisodes();
        updateEpisodeInfo();
        updateButtonStates();
        initPlayer(targetUrl);
        setTimeout(() => { window.isSwitchingVideo = false; }, 500);
    } catch (error) {
        window.isSwitchingVideo = false;
        console.error('切换资源失败:', error);
        if (!isAuto) showToast('切换资源失败，请稍后重试', 'error');
    } finally {
        if (!isAuto) hideLoading();
    }
}