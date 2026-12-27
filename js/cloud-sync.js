// js/cloud-sync.js
// Cloudflare D1 个人专属口令多端同步客户端（默认纯本地独立保存，绝不自动同步公共 default）

(function () {
    const SYNC_KEY_HASH_STORAGE = 'cloudSyncKeyHash';
    const SYNC_FINGERPRINT_STORAGE = 'cloudSyncKeyFingerprint';
    const LEGACY_PROFILE_KEY = 'syncProfileName';
    const CLEARED_AT_KEY = 'historyClearedAt';
    const CONFIG_UPDATED_AT_KEY = 'userConfigUpdatedAt';
    const DELETED_CUSTOM_APIS_KEY = 'deletedCustomAPIs';
    const SELECTED_UPDATED_AT_KEY = 'selectedApisUpdatedAt';
    const PREFS_UPDATED_AT_KEY = 'prefsUpdatedAt';
    const MAX_CUSTOM_APIS = 50;
    const MAX_DELETED_CUSTOM_APIS = 100;
    const MAX_SELECTED_APIS = 100;
    const PREF_SYNC_KEYS = [
        'yellowFilterEnabled',
        'adFilteringEnabled',
        'doubanEnabled',
        'preferredQuality',
        'videoEnhanceMode'
    ];
    const PUSH_DEBOUNCE_MS = 2500;
    const SEARCH_KEY = (typeof SEARCH_HISTORY_KEY !== 'undefined') ? SEARCH_HISTORY_KEY : 'videoSearchHistory';
    const SYNC_KEY_HEX_REGEX = /^[0-9a-f]{64}$/;

    const WEAK_PASSPHRASES = new Set([
        'default', '123456', '12345678', '000000', '111111', '666666', '888888',
        'password', 'admin', 'admin123', 'guest', 'test', 'public', 'libretv',
        'qwerty', 'abc123'
    ]);

    let pushTimer = null;
    let isSyncAvailable = null;
    let isSyncing = false;
    let pendingKeepalive = false;

    async function sha256Hex(message) {
        const str = String(message);
        if (window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function') {
            const msgBuffer = new TextEncoder().encode(str);
            const hashBuffer = await window.crypto.subtle.digest('SHA-256', msgBuffer);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
        }
        if (typeof window._jsSha256 === 'function') {
            return String(window._jsSha256(str)).toLowerCase();
        }
        throw new Error('当前环境不支持 SHA-256 哈希计算');
    }

    async function deriveSyncKey(passphrase) {
        return sha256Hex('LibreTV-SyncKey-v2::' + String(passphrase || '').trim());
    }

    async function deriveFingerprint(clientKey) {
        return (await sha256Hex('display::' + String(clientKey || '').trim().toLowerCase())).slice(0, 6).toUpperCase();
    }

    function validatePassphrase(raw) {
        const trimmed = String(raw || '').trim();
        if (!trimmed || trimmed.length < 6) {
            return { ok: false, error: '同步口令至少需要 6 位字符（如 昵称+密码）' };
        }
        if (trimmed.length > 128) {
            return { ok: false, error: '同步口令长度不能超过 128 位字符' };
        }
        const lower = trimmed.toLowerCase();
        if (WEAK_PASSPHRASES.has(lower) || /^(.)\1+$/.test(lower)) {
            return { ok: false, error: '请勿使用 default / 123456 等公共弱口令，请设置个人专属口令' };
        }
        return { ok: true, value: trimmed };
    }

    function getSyncKey() {
        try {
            const val = String(localStorage.getItem(SYNC_KEY_HASH_STORAGE) || '').trim().toLowerCase();
            return SYNC_KEY_HEX_REGEX.test(val) ? val : '';
        } catch {
            return '';
        }
    }

    function isConfigured() {
        return Boolean(getSyncKey());
    }

    function getSyncFingerprint() {
        try {
            return String(localStorage.getItem(SYNC_FINGERPRINT_STORAGE) || '').trim().toUpperCase();
        } catch {
            return '';
        }
    }

    function updateStatusUI(state, message) {
        const configured = isConfigured();
        const fp = getSyncFingerprint() || '------';

        // 1. 顶部导航栏状态徽章（index.html / player.html 通用）
        const navBadge = document.getElementById('navSyncBadge');
        const navText = document.getElementById('navSyncText');
        if (navBadge && navText) {
            if (state === 'connected') {
                navBadge.className = 'sync-nav-badge is-connected';
                navText.textContent = '已连个人云同步';
                navBadge.title = `已连个人云同步（标识 #${fp}），跨设备输入相同口令即可同步`;
            } else if (state === 'syncing') {
                navBadge.className = 'sync-nav-badge is-syncing';
                navText.textContent = '同步中...';
                navBadge.title = '正在同步个人云端记录...';
            } else if (state === 'error') {
                navBadge.className = 'sync-nav-badge is-error';
                navText.textContent = '云同步离线';
                navBadge.title = '个人云同步暂不可用，记录已暂存本机';
            } else {
                navBadge.className = 'sync-nav-badge is-local';
                navText.textContent = '本地独立';
                navBadge.title = '当前为本地独立保存，记录仅存本机；点击设置个人同步口令';
            }
        }

        // 2. 设置面板状态文字与连接/断开表单切换（index.html）
        const statusEl = document.getElementById('cloudSyncStatus');
        if (statusEl) {
            if (state === 'connected') {
                statusEl.textContent = message || `🟢 已连个人云同步（标识 #${fp}）`;
                statusEl.className = 'text-xs text-emerald-400';
            } else if (state === 'syncing') {
                statusEl.textContent = message || '🔄 正在同步...';
                statusEl.className = 'text-xs text-cyan-300';
            } else if (state === 'error') {
                statusEl.textContent = message || '⚠ 云同步暂不可用（记录已保存在本机）';
                statusEl.className = 'text-xs text-amber-400';
            } else {
                statusEl.textContent = message || '⚪ 本地独立保存（未设置同步口令，绝不与他人混用）';
                statusEl.className = 'text-xs text-gray-400';
            }
        }

        const disconnectedBox = document.getElementById('syncDisconnectedBox');
        const connectedBox = document.getElementById('syncConnectedBox');
        const fpEl = document.getElementById('syncKeyFingerprint');
        if (disconnectedBox) disconnectedBox.classList.toggle('hidden', configured);
        if (connectedBox) connectedBox.classList.toggle('hidden', !configured);
        if (fpEl) fpEl.textContent = `#${fp}`;
    }

    function isAuthedReady() {
        if (window.isPasswordProtected && window.isPasswordVerified) {
            if (window.isPasswordProtected() && !window.isPasswordVerified()) {
                return false;
            }
        }
        return true;
    }

    function stripHistoryForSync(list) {
        if (!Array.isArray(list)) return [];
        return list.slice(0, 50).map(item => {
            if (!item || typeof item !== 'object') return null;
            const { episodes, episodeLabels, ...rest } = item;
            if (Array.isArray(episodes) && !rest.totalEpisodes) {
                rest.totalEpisodes = episodes.length;
            }
            return rest;
        }).filter(Boolean);
    }

    function normalizeCustomApiKey(url) {
        return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
    }

    function readDeletedCustomAPIs() {
        try {
            const parsed = JSON.parse(localStorage.getItem(DELETED_CUSTOM_APIS_KEY) || '{}');
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
            const out = {};
            for (const [k, v] of Object.entries(parsed)) {
                const key = normalizeCustomApiKey(k);
                const ts = Number(v) || 0;
                if (key && ts > 0) out[key] = ts;
            }
            return out;
        } catch {
            return {};
        }
    }

    function writeDeletedCustomAPIs(mapObj) {
        const entries = Object.entries(mapObj || {})
            .map(([k, v]) => [normalizeCustomApiKey(k), Number(v) || 0])
            .filter(([k, v]) => k && v > 0)
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX_DELETED_CUSTOM_APIS);
        const out = Object.fromEntries(entries);
        try {
            localStorage.setItem(DELETED_CUSTOM_APIS_KEY, JSON.stringify(out));
        } catch {}
        return out;
    }

    function resolveCustomSelectedUrls(cfg) {
        if (!cfg || typeof cfg !== 'object') return [];
        if (Array.isArray(cfg.selectedCustomUrls) && cfg.selectedCustomUrls.length > 0) {
            return Array.from(new Set(cfg.selectedCustomUrls.map(normalizeCustomApiKey).filter(Boolean)));
        }
        const urls = [];
        const customList = Array.isArray(cfg.customAPIs) ? cfg.customAPIs : [];
        const selectedList = Array.isArray(cfg.selectedAPIs) ? cfg.selectedAPIs : [];
        for (const id of selectedList) {
            const s = String(id || '').trim();
            if (!s.startsWith('custom_')) continue;
            const idx = parseInt(s.slice(7), 10);
            if (!Number.isNaN(idx) && customList[idx] && customList[idx].url) {
                const norm = normalizeCustomApiKey(customList[idx].url);
                if (norm) urls.push(norm);
            }
        }
        return Array.from(new Set(urls));
    }

    function collectUserConfig() {
        let customAPIs = [];
        let selectedAPIs = [];
        const prefs = {};
        let updatedAt = 0;
        let selectedUpdatedAt = 0;
        let prefsUpdatedAt = 0;

        try {
            const parsed = JSON.parse(localStorage.getItem('customAPIs') || '[]');
            if (Array.isArray(parsed)) customAPIs = parsed.slice(0, MAX_CUSTOM_APIS);
        } catch {}
        const deletedCustomAPIs = readDeletedCustomAPIs();
        try {
            const parsed = JSON.parse(localStorage.getItem('selectedAPIs') || '[]');
            if (Array.isArray(parsed)) selectedAPIs = parsed.slice(0, MAX_SELECTED_APIS);
        } catch {}
        const selectedCustomUrls = resolveCustomSelectedUrls({ customAPIs, selectedAPIs });
        for (const k of PREF_SYNC_KEYS) {
            try {
                const v = localStorage.getItem(k);
                if (v !== null && v !== undefined && v !== '') prefs[k] = String(v);
            } catch {}
        }
        try {
            updatedAt = Math.max(0, Number(localStorage.getItem(CONFIG_UPDATED_AT_KEY) || '0') || 0);
        } catch {}
        try {
            selectedUpdatedAt = Math.max(0, Number(localStorage.getItem(SELECTED_UPDATED_AT_KEY) || '0') || 0);
        } catch {}
        try {
            prefsUpdatedAt = Math.max(0, Number(localStorage.getItem(PREFS_UPDATED_AT_KEY) || '0') || 0);
        } catch {}
        return {
            updatedAt,
            customAPIs,
            deletedCustomAPIs,
            selectedAPIs,
            selectedCustomUrls,
            selectedUpdatedAt,
            prefs,
            prefsUpdatedAt
        };
    }

    function collectLocalPayload() {
        let history = [];
        let searchHistory = [];
        const skipSettings = {};
        let deletedHistory = {};

        try {
            const parsed = JSON.parse(localStorage.getItem('viewingHistory') || '[]');
            history = stripHistoryForSync(parsed);
        } catch {}

        try {
            const parsed = JSON.parse(localStorage.getItem(SEARCH_KEY) || '[]');
            if (Array.isArray(parsed)) searchHistory = parsed.slice(0, 10);
        } catch {}

        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith('skipSettings_')) {
                    skipSettings[k] = JSON.parse(localStorage.getItem(k) || '{}');
                }
            }
        } catch {}

        try {
            const parsed = JSON.parse(localStorage.getItem('deletedViewingHistory') || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                deletedHistory = parsed;
            }
        } catch {}

        let favorites = [];
        try {
            const parsed = JSON.parse(localStorage.getItem('watchFavorites') || '[]');
            if (Array.isArray(parsed)) favorites = parsed.slice(0, 120);
        } catch {}

        const userConfig = collectUserConfig();
        const clearedHistoryAt = Number(localStorage.getItem(CLEARED_AT_KEY) || '0') || 0;
        return {
            history,
            searchHistory,
            settings: { skipSettings, favorites, deletedHistory, userConfig },
            clearedHistoryAt
        };
    }

    function getHistoryKey(item) {
        if (!item || typeof item !== 'object') return '';
        if (item.showIdentifier) return String(item.showIdentifier);
        if (!item.title) return '';
        return `${String(item.title).trim()}::${String(item.sourceName || item.sourceCode || '').trim()}`;
    }

    function mergeAndSaveLocal(remote) {
        const local = collectLocalPayload();
        let rawLocalHistory = [];
        try {
            const p = JSON.parse(localStorage.getItem('viewingHistory') || '[]');
            if (Array.isArray(p)) rawLocalHistory = p;
        } catch {}
        const localEpisodesByKey = new Map();
        for (const it of rawLocalHistory) {
            const k = getHistoryKey(it);
            if (k && Array.isArray(it.episodes) && it.episodes.length > 0) {
                localEpisodesByKey.set(k, it.episodes);
            }
        }

        let localHasExtra = false;

        // 0. 合并删除墓碑
        const remoteDeleted = (remote.settings && remote.settings.deletedHistory && typeof remote.settings.deletedHistory === 'object')
            ? remote.settings.deletedHistory
            : {};
        const deletedMap = new Map();
        for (const [k, v] of Object.entries(remoteDeleted)) {
            const ts = Number(v) || 0;
            if (k && ts > 0) deletedMap.set(k, ts);
        }
        for (const [k, v] of Object.entries(local.settings.deletedHistory || {})) {
            const ts = Number(v) || 0;
            if (!k || ts <= 0) continue;
            if (ts > (deletedMap.get(k) || 0)) {
                deletedMap.set(k, ts);
                localHasExtra = true;
            }
        }
        const mergedDeletedObj = Object.fromEntries(
            Array.from(deletedMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, 200)
        );
        if (Object.keys(mergedDeletedObj).length > 0) {
            localStorage.setItem('deletedViewingHistory', JSON.stringify(mergedDeletedObj));
        }

        // 1. 合并观看历史（尊重清空时间与单条删除墓碑）
        const clearedAt = local.clearedHistoryAt || 0;
        const histMap = new Map();
        const remoteHist = Array.isArray(remote.history) ? remote.history : [];
        for (const it of remoteHist) {
            const k = getHistoryKey(it);
            if (!k) continue;
            const ts = Number(it.timestamp) || 0;
            const delTs = deletedMap.get(k) || 0;
            if ((delTs > 0 && ts <= delTs) || (clearedAt > 0 && ts <= clearedAt)) continue;
            const localEps = localEpisodesByKey.get(k);
            histMap.set(k, localEps ? { ...it, episodes: localEps } : it);
        }
        for (const it of rawLocalHistory) {
            const k = getHistoryKey(it);
            if (!k) continue;
            const ts = Number(it.timestamp) || 0;
            const delTs = deletedMap.get(k) || 0;
            if ((delTs > 0 && ts <= delTs) || (clearedAt > 0 && ts <= clearedAt)) continue;
            const r = histMap.get(k);
            if (!r) {
                histMap.set(k, it);
                localHasExtra = true;
            } else if (ts > (Number(r.timestamp) || 0)) {
                histMap.set(k, it);
                localHasExtra = true;
            }
        }
        const mergedHist = Array.from(histMap.values())
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
            .slice(0, 50);

        localStorage.setItem('viewingHistory', JSON.stringify(mergedHist));

        // 2. 合并搜索历史
        const searchMap = new Map();
        const normSearch = (it) => {
            if (typeof it === 'string') return { text: it.trim(), timestamp: 0 };
            if (it && typeof it === 'object' && it.text) return { text: String(it.text).trim(), timestamp: Number(it.timestamp) || 0 };
            return null;
        };
        const remoteSearch = Array.isArray(remote.searchHistory) ? remote.searchHistory : [];
        for (const raw of remoteSearch) {
            const s = normSearch(raw);
            if (s && s.text) searchMap.set(s.text, s);
        }
        for (const raw of local.searchHistory) {
            const s = normSearch(raw);
            if (!s || !s.text) continue;
            const r = searchMap.get(s.text);
            if (!r || s.timestamp > r.timestamp) {
                searchMap.set(s.text, s);
                localHasExtra = true;
            }
        }
        const mergedSearch = Array.from(searchMap.values())
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
            .slice(0, 10);
        if (mergedSearch.length > 0) {
            localStorage.setItem(SEARCH_KEY, JSON.stringify(mergedSearch));
        }

        // 3. 合并跳过片头片尾（以云端有效值补充更新本地）
        const remoteSkip = (remote.settings && typeof remote.settings.skipSettings === 'object')
            ? remote.settings.skipSettings
            : {};
        for (const [k, v] of Object.entries(remoteSkip)) {
            if (k.startsWith('skipSettings_') && v && typeof v === 'object') {
                try {
                    const localRaw = localStorage.getItem(k);
                    if (!localRaw) {
                        localStorage.setItem(k, JSON.stringify(v));
                    } else {
                        const localObj = JSON.parse(localRaw) || {};
                        if ((Number(v.intro) || 0) !== (Number(localObj.intro) || 0) || (Number(v.outro) || 0) !== (Number(localObj.outro) || 0)) {
                            localStorage.setItem(k, JSON.stringify({
                                intro: Number(v.intro) || Number(localObj.intro) || 0,
                                outro: Number(v.outro) || Number(localObj.outro) || 0
                            }));
                        }
                    }
                } catch {}
            }
        }
        for (const [k, v] of Object.entries(local.settings.skipSettings)) {
            if (!remoteSkip[k] && (v.intro > 0 || v.outro > 0)) {
                localHasExtra = true;
            }
        }

        // 4. 合并追剧收藏（按 updatedAt 取新，保留 deleted 标记实现多端删除同步）
        const remoteFavs = (remote.settings && Array.isArray(remote.settings.favorites))
            ? remote.settings.favorites
            : [];
        const favMap = new Map();
        for (const it of remoteFavs) {
            if (it && it.id) favMap.set(it.id, it);
        }
        for (const it of (local.settings.favorites || [])) {
            if (!it || !it.id) continue;
            const r = favMap.get(it.id);
            if (!r || (Number(it.updatedAt) || 0) > (Number(r.updatedAt) || 0)) {
                favMap.set(it.id, it);
                localHasExtra = true;
            }
        }
        if (favMap.size > 0) {
            const mergedFavs = Array.from(favMap.values())
                .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
                .slice(0, 120);
            localStorage.setItem('watchFavorites', JSON.stringify(mergedFavs));
        }

        // 5. 合并个人配置（自定义 API 并集 + 墓碑删除，selectedAPIs / prefs 独立时间戳）
        const remoteCfg = (remote.settings && remote.settings.userConfig && typeof remote.settings.userConfig === 'object')
            ? remote.settings.userConfig
            : null;
        const localCfg = local.settings.userConfig || {
            updatedAt: 0,
            customAPIs: [],
            deletedCustomAPIs: {},
            selectedAPIs: [],
            selectedCustomUrls: [],
            selectedUpdatedAt: 0,
            prefs: {},
            prefsUpdatedAt: 0
        };

        const remoteCfgTs = remoteCfg ? Math.max(0, Number(remoteCfg.updatedAt) || 0) : 0;
        const localCfgTs = Math.max(0, Number(localCfg.updatedAt) || 0);
        let uiNeedsRefresh = false;

        // 5a. 合并自定义源删除墓碑
        const deletedApiMap = new Map();
        const remoteDeletedApis = (remoteCfg && remoteCfg.deletedCustomAPIs && typeof remoteCfg.deletedCustomAPIs === 'object')
            ? remoteCfg.deletedCustomAPIs
            : {};
        for (const [k, v] of Object.entries(remoteDeletedApis)) {
            const key = normalizeCustomApiKey(k);
            const ts = Number(v) || 0;
            if (key && ts > 0) deletedApiMap.set(key, ts);
        }
        for (const [k, v] of Object.entries(localCfg.deletedCustomAPIs || {})) {
            const key = normalizeCustomApiKey(k);
            const ts = Number(v) || 0;
            if (!key || ts <= 0) continue;
            if (ts > (deletedApiMap.get(key) || 0)) {
                deletedApiMap.set(key, ts);
                localHasExtra = true;
            }
        }
        const mergedDeletedApisObj = Object.fromEntries(
            Array.from(deletedApiMap.entries()).sort((a, b) => b[1] - a[1]).slice(0, MAX_DELETED_CUSTOM_APIS)
        );
        if (Object.keys(mergedDeletedApisObj).length > 0 || Object.keys(remoteDeletedApis).length > 0) {
            try {
                localStorage.setItem(DELETED_CUSTOM_APIS_KEY, JSON.stringify(mergedDeletedApisObj));
            } catch {}
        }

        // 5b. 按规范化 URL 并集合并 customAPIs（尊重删除墓碑，永不被空设备抹掉）
        const remoteCustomList = (remoteCfg && Array.isArray(remoteCfg.customAPIs)) ? remoteCfg.customAPIs : [];
        const localCustomList = Array.isArray(localCfg.customAPIs) ? localCfg.customAPIs : [];
        const remoteApiByUrl = new Map();
        const apiMap = new Map();

        for (const item of remoteCustomList) {
            const key = normalizeCustomApiKey(item?.url);
            if (!key) continue;
            const normItem = {
                name: String(item.name || '').trim(),
                url: String(item.url || '').trim(),
                detail: String(item.detail || '').trim(),
                isAdult: Boolean(item.isAdult),
                updatedAt: Math.max(0, Number(item.updatedAt) || 0)
            };
            remoteApiByUrl.set(key, normItem);
            const delTs = deletedApiMap.get(key) || 0;
            if (delTs > 0 && normItem.updatedAt <= delTs) continue;
            apiMap.set(key, normItem);
        }

        for (const item of localCustomList) {
            const key = normalizeCustomApiKey(item?.url);
            if (!key) continue;
            const normItem = {
                name: String(item.name || '').trim(),
                url: String(item.url || '').trim(),
                detail: String(item.detail || '').trim(),
                isAdult: Boolean(item.isAdult),
                updatedAt: Math.max(0, Number(item.updatedAt) || 0)
            };
            const delTs = deletedApiMap.get(key) || 0;
            if (delTs > 0 && normItem.updatedAt <= delTs) continue;

            const remoteItem = remoteApiByUrl.get(key);
            if (!remoteItem) {
                localHasExtra = true;
                apiMap.set(key, normItem);
            } else {
                const prev = apiMap.get(key);
                const prevTs = prev ? prev.updatedAt : -1;
                if (normItem.updatedAt > prevTs) {
                    apiMap.set(key, normItem);
                    localHasExtra = true;
                } else if (
                    normItem.updatedAt === prevTs &&
                    (normItem.name !== prev.name || normItem.detail !== prev.detail || normItem.isAdult !== prev.isAdult)
                ) {
                    apiMap.set(key, normItem);
                    localHasExtra = true;
                }
            }
        }

        const mergedCustomAPIs = Array.from(apiMap.values()).slice(0, MAX_CUSTOM_APIS);
        const prevLocalCustomJson = JSON.stringify(localCustomList.map(a => ({
            name: String(a?.name || '').trim(),
            url: String(a?.url || '').trim(),
            detail: String(a?.detail || '').trim(),
            isAdult: Boolean(a?.isAdult),
            updatedAt: Math.max(0, Number(a?.updatedAt) || 0)
        })));
        const nextCustomJson = JSON.stringify(mergedCustomAPIs);
        if (nextCustomJson !== prevLocalCustomJson) {
            try {
                localStorage.setItem('customAPIs', nextCustomJson);
                uiNeedsRefresh = true;
            } catch {}
        }

        // 5c. 独立合并 selectedAPIs（按 selectedUpdatedAt，按 URL 重映射 custom_ 下标）
        const remoteSelectedList = (remoteCfg && Array.isArray(remoteCfg.selectedAPIs))
            ? remoteCfg.selectedAPIs.map(s => String(s || '').trim()).filter(Boolean)
            : [];
        const localSelectedList = Array.isArray(localCfg.selectedAPIs)
            ? localCfg.selectedAPIs.map(s => String(s || '').trim()).filter(Boolean)
            : [];
        const remoteSelectedTs = remoteCfg
            ? (remoteCfg.selectedUpdatedAt !== undefined
                ? Math.max(0, Number(remoteCfg.selectedUpdatedAt) || 0)
                : (remoteSelectedList.length > 0 ? remoteCfgTs : 0))
            : 0;
        const localSelectedTs = Math.max(0, Number(localCfg.selectedUpdatedAt) || 0);

        let selWinnerIsRemote = false;
        if (remoteSelectedTs > localSelectedTs) {
            selWinnerIsRemote = true;
        } else if (remoteSelectedTs === localSelectedTs && localSelectedList.length === 0 && remoteSelectedList.length > 0) {
            selWinnerIsRemote = true;
        }

        const localCustomUrls = resolveCustomSelectedUrls(localCfg);
        const remoteCustomUrls = remoteCfg ? resolveCustomSelectedUrls({
            customAPIs: remoteCustomList,
            selectedAPIs: remoteSelectedList,
            selectedCustomUrls: remoteCfg.selectedCustomUrls
        }) : [];

        const winnerSelected = selWinnerIsRemote ? remoteSelectedList : localSelectedList;
        const winnerKnownUrls = new Set(
            (selWinnerIsRemote ? remoteCustomList : localCustomList).map(a => normalizeCustomApiKey(a?.url)).filter(Boolean)
        );
        const winnerCustomUrls = selWinnerIsRemote ? remoteCustomUrls : localCustomUrls;
        const otherCustomUrls = selWinnerIsRemote ? localCustomUrls : remoteCustomUrls;
        const urlSet = new Set(winnerCustomUrls);
        let addedLocalCustomUrl = false;
        for (const u of otherCustomUrls) {
            if (!winnerKnownUrls.has(u)) {
                urlSet.add(u);
                if (selWinnerIsRemote) addedLocalCustomUrl = true;
            }
        }

        const urlToIdx = new Map();
        mergedCustomAPIs.forEach((a, idx) => {
            const k = normalizeCustomApiKey(a.url);
            if (k && !urlToIdx.has(k)) urlToIdx.set(k, idx);
        });
        const builtInSel = winnerSelected.filter(s => !s.startsWith('custom_'));
        const mappedCustomSel = [];
        for (const u of urlSet) {
            if (urlToIdx.has(u)) mappedCustomSel.push(`custom_${urlToIdx.get(u)}`);
        }
        const mergedSelectedAPIs = Array.from(new Set([...builtInSel, ...mappedCustomSel])).slice(0, MAX_SELECTED_APIS);

        if (selWinnerIsRemote || JSON.stringify(mergedSelectedAPIs) !== JSON.stringify(localSelectedList)) {
            if (mergedSelectedAPIs.length > 0 || (remoteSelectedTs > localSelectedTs)) {
                try {
                    localStorage.setItem('selectedAPIs', JSON.stringify(mergedSelectedAPIs));
                    uiNeedsRefresh = true;
                } catch {}
            }
            if (remoteSelectedTs > localSelectedTs) {
                try { localStorage.setItem(SELECTED_UPDATED_AT_KEY, String(remoteSelectedTs)); } catch {}
            }
        }
        if (
            localSelectedTs > remoteSelectedTs ||
            (remoteSelectedList.length === 0 && localSelectedList.length > 0) ||
            addedLocalCustomUrl
        ) {
            localHasExtra = true;
        }

        // 5d. 独立合并偏好开关（按 prefsUpdatedAt）
        const remotePrefs = (remoteCfg && remoteCfg.prefs && typeof remoteCfg.prefs === 'object') ? remoteCfg.prefs : {};
        const localPrefs = (localCfg.prefs && typeof localCfg.prefs === 'object') ? localCfg.prefs : {};
        const remotePrefsTs = remoteCfg
            ? (remoteCfg.prefsUpdatedAt !== undefined
                ? Math.max(0, Number(remoteCfg.prefsUpdatedAt) || 0)
                : (Object.keys(remotePrefs).length > 0 ? remoteCfgTs : 0))
            : 0;
        const localPrefsTs = Math.max(0, Number(localCfg.prefsUpdatedAt) || 0);

        if (remotePrefsTs > localPrefsTs) {
            let prefChanged = false;
            for (const k of PREF_SYNC_KEYS) {
                if (remotePrefs[k] !== undefined && remotePrefs[k] !== null && remotePrefs[k] !== '') {
                    const nextVal = String(remotePrefs[k]);
                    if (localStorage.getItem(k) !== nextVal) {
                        try { localStorage.setItem(k, nextVal); } catch {}
                        prefChanged = true;
                    }
                }
            }
            try { localStorage.setItem(PREFS_UPDATED_AT_KEY, String(remotePrefsTs)); } catch {}
            if (prefChanged) uiNeedsRefresh = true;
        } else {
            // 对本地缺失的偏好键从云端补齐
            for (const k of PREF_SYNC_KEYS) {
                if (
                    (localPrefs[k] === undefined || localPrefs[k] === '') &&
                    remotePrefs[k] !== undefined && remotePrefs[k] !== null && remotePrefs[k] !== ''
                ) {
                    try { localStorage.setItem(k, String(remotePrefs[k])); } catch {}
                    uiNeedsRefresh = true;
                }
            }
            if (localPrefsTs > remotePrefsTs) {
                localHasExtra = true;
            }
        }

        const nextCfgTs = Math.max(remoteCfgTs, localCfgTs);
        if (nextCfgTs > localCfgTs) {
            try { localStorage.setItem(CONFIG_UPDATED_AT_KEY, String(nextCfgTs)); } catch {}
        }
        if (uiNeedsRefresh && typeof window.refreshSettingsFromStorage === 'function') {
            window.refreshSettingsFromStorage();
        }

        // 刷新页面 UI
        if (typeof renderContinueWatching === 'function') renderContinueWatching();
        if (window.FavoritesManager && typeof window.FavoritesManager.renderHomeSection === 'function') {
            window.FavoritesManager.renderHomeSection();
        }
        if (typeof loadViewingHistory === 'function') loadViewingHistory();
        if (typeof renderSearchHistory === 'function') renderSearchHistory();

        return localHasExtra;
    }

    async function getSignedSyncUrl() {
        const raw = '/edge/sync';
        return window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(raw)
            : raw;
    }

    async function pullAndMerge(manual = false) {
        if (!isConfigured()) {
            updateStatusUI('local');
            return false;
        }
        if (!isAuthedReady() || isSyncing) return false;
        const clientKey = getSyncKey();
        if (!clientKey) {
            updateStatusUI('local');
            return false;
        }

        isSyncing = true;
        if (manual) updateStatusUI('syncing');

        try {
            const url = await getSignedSyncUrl();
            const resp = await fetch(url, {
                cache: 'no-store',
                headers: {
                    'X-Sync-Key': clientKey
                }
            });
            if (!resp.ok) {
                isSyncAvailable = false;
                updateStatusUI('error');
                if (manual && typeof showToast === 'function') {
                    showToast('个人云同步暂不可用，记录已暂存本机', 'warning');
                }
                return false;
            }
            const data = await resp.json();
            if (!data || !data.enabled) {
                isSyncAvailable = false;
                updateStatusUI('error', data?.reason || '⚠ D1 未绑定，记录仅保存在本机');
                if (manual && typeof showToast === 'function') {
                    showToast(data?.reason || 'D1 未绑定，当前仍为本地独立保存', 'info');
                }
                return false;
            }

            if (data.keyFingerprint) {
                localStorage.setItem(SYNC_FINGERPRINT_STORAGE, String(data.keyFingerprint).toUpperCase());
            }

            isSyncAvailable = true;
            const localHasExtra = mergeAndSaveLocal(data);
            updateStatusUI('connected');

            if (localHasExtra) {
                schedulePush();
            } else if (manual && typeof showToast === 'function') {
                const histCount = Array.isArray(data.history) ? data.history.length : 0;
                const customCount = Array.isArray(data.settings?.userConfig?.customAPIs)
                    ? data.settings.userConfig.customAPIs.length
                    : 0;
                showToast(`个人云端已同步（观看记录 ${histCount} 条，自定义API ${customCount} 个）`, 'success');
            }
            return true;
        } catch {
            isSyncAvailable = false;
            updateStatusUI('error');
            if (manual && typeof showToast === 'function') {
                showToast('网络异常，个人云同步暂不可用', 'warning');
            }
            return false;
        } finally {
            isSyncing = false;
        }
    }

    async function pushNow(options = {}) {
        if (!isConfigured() || !isAuthedReady() || isSyncAvailable === false) return false;
        const clientKey = getSyncKey();
        if (!clientKey) return false;

        const payload = collectLocalPayload();
        try {
            const url = await getSignedSyncUrl();
            const resp = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Sync-Key': clientKey
                },
                body: JSON.stringify(payload),
                keepalive: Boolean(options.keepalive)
            });
            if (!resp.ok) {
                updateStatusUI('error');
                return false;
            }
            const data = await resp.json();
            if (!data || !data.enabled) {
                isSyncAvailable = false;
                updateStatusUI('error', data?.reason || '⚠ D1 未绑定，记录仅保存在本机');
                return false;
            }
            if (data.keyFingerprint) {
                localStorage.setItem(SYNC_FINGERPRINT_STORAGE, String(data.keyFingerprint).toUpperCase());
            }
            isSyncAvailable = true;
            updateStatusUI('connected');
            if (options.manual && typeof showToast === 'function') {
                const histCount = Array.isArray(data.history) ? data.history.length : payload.history.length;
                const customCount = Array.isArray(data.settings?.userConfig?.customAPIs)
                    ? data.settings.userConfig.customAPIs.length
                    : payload.settings.userConfig.customAPIs.length;
                showToast(`已同步到个人云端（观看记录 ${histCount} 条，自定义API ${customCount} 个）`, 'success');
            }
            return true;
        } catch {
            updateStatusUI('error');
            return false;
        }
    }

    function schedulePush() {
        if (!isConfigured() || isSyncAvailable === false) return;
        pendingKeepalive = true;
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
            pushTimer = null;
            pendingKeepalive = false;
            pushNow();
        }, PUSH_DEBOUNCE_MS);
    }

    function markHistoryCleared() {
        if (!isConfigured()) return;
        localStorage.setItem(CLEARED_AT_KEY, String(Date.now()));
        schedulePush();
    }

    function markUserConfigUpdated(scope = 'all') {
        const now = Date.now();
        const normScope = String(scope || 'all');
        const touchCustom = normScope === 'all' || normScope === 'custom' || normScope === 'custom_and_selected';
        const touchSelected = normScope === 'all' || normScope === 'selected' || normScope === 'custom_and_selected';
        const touchPrefs = normScope === 'all' || normScope === 'prefs';

        try {
            if (touchCustom) {
                const rawCustom = JSON.parse(localStorage.getItem('customAPIs') || '[]');
                if (Array.isArray(rawCustom)) {
                    const deleted = readDeletedCustomAPIs();
                    let deletedChanged = false;
                    let customChanged = false;
                    for (const item of rawCustom) {
                        const key = normalizeCustomApiKey(item?.url);
                        if (!key) continue;
                        if (deleted[key] !== undefined) {
                            delete deleted[key];
                            deletedChanged = true;
                        }
                        if (!Number(item.updatedAt)) {
                            item.updatedAt = now;
                            customChanged = true;
                        }
                    }
                    if (deletedChanged) writeDeletedCustomAPIs(deleted);
                    if (customChanged) localStorage.setItem('customAPIs', JSON.stringify(rawCustom));
                }
            }
            if (touchSelected) {
                localStorage.setItem(SELECTED_UPDATED_AT_KEY, String(now));
            }
            if (touchPrefs) {
                localStorage.setItem(PREFS_UPDATED_AT_KEY, String(now));
            }
            localStorage.setItem(CONFIG_UPDATED_AT_KEY, String(now));
        } catch {}
        if (!isConfigured()) return;
        schedulePush();
    }

    function markCustomApiDeleted(urls) {
        const list = Array.isArray(urls) ? urls : [urls];
        const now = Date.now();
        const deleted = readDeletedCustomAPIs();
        let changed = false;
        for (const raw of list) {
            const key = normalizeCustomApiKey(raw);
            if (!key) continue;
            deleted[key] = now;
            changed = true;
        }
        if (changed) {
            writeDeletedCustomAPIs(deleted);
            try { localStorage.setItem(CONFIG_UPDATED_AT_KEY, String(now)); } catch {}
        }
        if (!isConfigured()) return;
        schedulePush();
    }

    async function connectWithPassphrase() {
        const input = document.getElementById('syncPassphraseInput');
        const raw = input ? input.value : '';
        const validation = validatePassphrase(raw);
        if (!validation.ok) {
            if (typeof showToast === 'function') showToast(validation.error, 'warning');
            if (input) input.focus();
            return false;
        }
        if (!isAuthedReady()) {
            if (typeof showToast === 'function') showToast('请先完成站点访问密码验证', 'warning');
            return false;
        }

        let clientKey = '';
        let fingerprint = '';
        try {
            clientKey = await deriveSyncKey(validation.value);
            fingerprint = await deriveFingerprint(clientKey);
        } catch (err) {
            if (typeof showToast === 'function') showToast(err.message || '口令哈希计算失败', 'error');
            return false;
        }

        updateStatusUI('syncing');

        try {
            const url = await getSignedSyncUrl();
            const resp = await fetch(url, {
                cache: 'no-store',
                headers: {
                    'X-Sync-Key': clientKey
                }
            });
            if (!resp.ok) {
                let errMsg = '云同步暂不可用，当前仍为本地独立保存';
                try {
                    const errBody = await resp.json();
                    if (errBody && errBody.error) errMsg = errBody.error;
                } catch {}
                updateStatusUI('local');
                if (typeof showToast === 'function') showToast(errMsg, 'warning');
                return false;
            }
            const data = await resp.json();
            if (!data || !data.enabled) {
                updateStatusUI('local', data?.reason || '⚪ D1 未绑定，当前仍为本地独立保存');
                if (typeof showToast === 'function') {
                    showToast(data?.reason || '云同步暂不可用，当前仍为本地独立保存', 'info');
                }
                return false;
            }

            const finalFp = String(data.keyFingerprint || fingerprint).toUpperCase();
            localStorage.setItem(SYNC_KEY_HASH_STORAGE, clientKey);
            localStorage.setItem(SYNC_FINGERPRINT_STORAGE, finalFp);
            localStorage.removeItem(LEGACY_PROFILE_KEY);

            if (input) {
                input.value = '';
                input.type = 'password';
            }
            const toggleBtn = document.getElementById('toggleSyncPassBtn');
            if (toggleBtn) toggleBtn.textContent = '显示';

            // 仅当云端尚无 selectedAPIs 且本机已有自定义源时，标记本机选择时间戳以便随并集一起上传
            const remoteSelLen = Array.isArray(data?.settings?.userConfig?.selectedAPIs)
                ? data.settings.userConfig.selectedAPIs.length
                : 0;
            if (remoteSelLen === 0) {
                try {
                    const localCustom = JSON.parse(localStorage.getItem('customAPIs') || '[]');
                    if (Array.isArray(localCustom) && localCustom.length > 0) {
                        localStorage.setItem(SELECTED_UPDATED_AT_KEY, String(Date.now()));
                    }
                } catch {}
            }

            isSyncAvailable = true;
            mergeAndSaveLocal(data);
            updateStatusUI('connected');
            await pushNow({ manual: false });

            if (typeof showToast === 'function') {
                showToast(`已连接个人云同步（标识 #${finalFp}）`, 'success');
            }
            return true;
        } catch {
            updateStatusUI('local');
            if (typeof showToast === 'function') {
                showToast('云同步暂不可用，当前仍为本地独立保存', 'warning');
            }
            return false;
        }
    }

    function disconnectSync() {
        if (pushTimer) {
            clearTimeout(pushTimer);
            pushTimer = null;
        }
        pendingKeepalive = false;
        isSyncAvailable = null;
        isSyncing = false;

        try {
            localStorage.removeItem(SYNC_KEY_HASH_STORAGE);
            localStorage.removeItem(SYNC_FINGERPRINT_STORAGE);
        } catch {}

        updateStatusUI('local');
        if (typeof showToast === 'function') {
            showToast('已断开云同步，切换为本地独立保存', 'info');
        }
    }

    async function manualSync() {
        if (!isConfigured()) {
            const input = document.getElementById('syncPassphraseInput');
            if (input && input.value.trim()) {
                return connectWithPassphrase();
            }
            if (input) input.focus();
            if (typeof showToast === 'function') {
                showToast('请先输入个人同步口令以开启云同步', 'info');
            }
            return false;
        }
        isSyncAvailable = null;
        if (pushTimer) {
            clearTimeout(pushTimer);
            pushTimer = null;
        }
        const pulled = await pullAndMerge(true);
        if (pulled) {
            if (pushTimer) {
                clearTimeout(pushTimer);
                pushTimer = null;
            }
            await pushNow({ manual: true });
        }
        return pulled;
    }

    function togglePassphraseVisibility() {
        const input = document.getElementById('syncPassphraseInput');
        const btn = document.getElementById('toggleSyncPassBtn');
        if (!input) return;
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        if (btn) btn.textContent = show ? '隐藏' : '显示';
    }

    function openSyncSettings(event) {
        if (event && typeof event.stopPropagation === 'function') {
            event.stopPropagation();
        }
        const settingsPanel = document.getElementById('settingsPanel');
        if (settingsPanel) {
            if (!settingsPanel.classList.contains('show') && typeof toggleSettings === 'function') {
                toggleSettings(event);
            }
            const section = document.getElementById('cloudSyncSection');
            if (section) {
                section.scrollIntoView({ behavior: 'smooth', block: 'center' });
                section.classList.remove('sync-highlight-ring');
                void section.offsetWidth;
                section.classList.add('sync-highlight-ring');
                setTimeout(() => section.classList.remove('sync-highlight-ring'), 1500);
            }
            if (!isConfigured()) {
                setTimeout(() => {
                    const input = document.getElementById('syncPassphraseInput');
                    if (input) input.focus();
                }, 150);
            }
            return;
        }

        // player.html 无设置面板时的交互
        if (isConfigured()) {
            manualSync();
        } else if (typeof showToast === 'function') {
            showToast('当前为本地独立保存，可在首页右上角「设置」中设置个人同步口令', 'info');
        }
    }

    function init() {
        // 清理旧版公共 default 档案标记，绝不自动迁移或同步
        try {
            if (localStorage.getItem(LEGACY_PROFILE_KEY) === 'default') {
                localStorage.removeItem(LEGACY_PROFILE_KEY);
            }
        } catch {}

        const input = document.getElementById('syncPassphraseInput');
        if (input) {
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    connectWithPassphrase();
                }
            });
        }

        if (!isConfigured()) {
            updateStatusUI('local');
            return;
        }

        updateStatusUI('syncing');
        if (isAuthedReady()) {
            pullAndMerge(false);
        }
    }

    window.addEventListener('storage', (e) => {
        if (e.key === SYNC_KEY_HASH_STORAGE || e.key === SYNC_FINGERPRINT_STORAGE) {
            if (isConfigured()) {
                isSyncAvailable = null;
                updateStatusUI('syncing');
                if (isAuthedReady()) pullAndMerge(false);
            } else {
                if (pushTimer) {
                    clearTimeout(pushTimer);
                    pushTimer = null;
                }
                pendingKeepalive = false;
                isSyncAvailable = null;
                updateStatusUI('local');
            }
        }
    });

    document.addEventListener('DOMContentLoaded', init);
    document.addEventListener('passwordVerified', () => {
        if (isConfigured()) {
            pullAndMerge(false);
        } else {
            updateStatusUI('local');
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && pendingKeepalive && isConfigured() && isSyncAvailable) {
            if (pushTimer) {
                clearTimeout(pushTimer);
                pushTimer = null;
            }
            pendingKeepalive = false;
            pushNow({ keepalive: true });
        }
    });

    window.CloudSync = {
        isConfigured,
        getSyncFingerprint,
        connectWithPassphrase,
        disconnectSync,
        togglePassphraseVisibility,
        openSyncSettings,
        pullAndMerge,
        pushNow,
        schedulePush,
        markHistoryCleared,
        markUserConfigUpdated,
        markCustomApiDeleted,
        manualSync
    };
})();
