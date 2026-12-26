// js/cloud-sync.js
// Cloudflare D1 多端观看记录 / 搜索历史 / 跳过片头片尾同步客户端

(function () {
    const PROFILE_KEY = 'syncProfileName';
    const CLEARED_AT_KEY = 'historyClearedAt';
    const PUSH_DEBOUNCE_MS = 2500;
    const SEARCH_KEY = (typeof SEARCH_HISTORY_KEY !== 'undefined') ? SEARCH_HISTORY_KEY : 'videoSearchHistory';

    let pushTimer = null;
    let isSyncAvailable = null;
    let isSyncing = false;
    let pendingKeepalive = false;

    function getProfile() {
        const raw = localStorage.getItem(PROFILE_KEY) || 'default';
        const cleaned = raw.replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '').slice(0, 32);
        return cleaned || 'default';
    }

    function setProfile(name) {
        const cleaned = String(name || '').trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, '').slice(0, 32) || 'default';
        localStorage.setItem(PROFILE_KEY, cleaned);
        const input = document.getElementById('syncProfileInput');
        if (input && input.value !== cleaned) input.value = cleaned;
        return cleaned;
    }

    function updateStatusBadge(state, message) {
        const el = document.getElementById('cloudSyncStatus');
        if (!el) return;
        if (state === 'connected') {
            el.textContent = message || '🟢 D1 云同步已连接';
            el.className = 'text-xs text-emerald-400';
        } else if (state === 'syncing') {
            el.textContent = message || '🔄 正在同步...';
            el.className = 'text-xs text-cyan-300';
        } else if (state === 'local') {
            el.textContent = message || '⚪ 本地模式（绑定 D1 变量 LIBRETV_DB 开启多端同步）';
            el.className = 'text-xs text-gray-400';
        } else {
            el.textContent = message || '⚠ 云同步暂不可用';
            el.className = 'text-xs text-amber-400';
        }
    }

    function isAuthedReady() {
        if (window.isPasswordProtected && window.isPasswordVerified) {
            if (window.isPasswordProtected() && !window.isPasswordVerified()) {
                return false;
            }
        }
        return true;
    }

    function collectLocalPayload() {
        let history = [];
        let searchHistory = [];
        const skipSettings = {};

        try {
            const parsed = JSON.parse(localStorage.getItem('viewingHistory') || '[]');
            if (Array.isArray(parsed)) history = parsed.slice(0, 50);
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

        let favorites = [];
        try {
            const parsed = JSON.parse(localStorage.getItem('watchFavorites') || '[]');
            if (Array.isArray(parsed)) favorites = parsed.slice(0, 120);
        } catch {}

        const clearedHistoryAt = Number(localStorage.getItem(CLEARED_AT_KEY) || '0') || 0;
        return { history, searchHistory, settings: { skipSettings, favorites }, clearedHistoryAt };
    }

    function getHistoryKey(item) {
        if (!item || typeof item !== 'object') return '';
        if (item.showIdentifier) return String(item.showIdentifier);
        if (!item.title) return '';
        return `${String(item.title).trim()}::${String(item.sourceName || item.sourceCode || '').trim()}`;
    }

    function mergeAndSaveLocal(remote) {
        const local = collectLocalPayload();
        let localHasExtra = false;

        // 1. 合并观看历史
        const histMap = new Map();
        const remoteHist = Array.isArray(remote.history) ? remote.history : [];
        for (const it of remoteHist) {
            const k = getHistoryKey(it);
            if (k) histMap.set(k, it);
        }
        for (const it of local.history) {
            const k = getHistoryKey(it);
            if (!k) continue;
            const r = histMap.get(k);
            if (!r) {
                histMap.set(k, it);
                localHasExtra = true;
            } else if ((Number(it.timestamp) || 0) > (Number(r.timestamp) || 0)) {
                histMap.set(k, it);
                localHasExtra = true;
            }
        }
        const mergedHist = Array.from(histMap.values())
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
            .slice(0, 50);

        if (mergedHist.length > 0 || (remote.updatedAt > 0 && local.history.length === 0)) {
            localStorage.setItem('viewingHistory', JSON.stringify(mergedHist));
        }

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

        // 3. 合并跳过片头片尾
        const remoteSkip = (remote.settings && typeof remote.settings.skipSettings === 'object')
            ? remote.settings.skipSettings
            : {};
        for (const [k, v] of Object.entries(remoteSkip)) {
            if (k.startsWith('skipSettings_') && !localStorage.getItem(k)) {
                try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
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
        const profile = getProfile();
        const raw = `/edge/sync?profile=${encodeURIComponent(profile)}`;
        return window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(raw)
            : raw;
    }

    async function pullAndMerge(manual = false) {
        if (!isAuthedReady() || isSyncing) return false;
        isSyncing = true;
        if (manual) updateStatusBadge('syncing');

        try {
            const url = await getSignedSyncUrl();
            const resp = await fetch(url, { cache: 'no-store' });
            if (!resp.ok) {
                isSyncAvailable = false;
                updateStatusBadge('local');
                return false;
            }
            const data = await resp.json();
            if (!data || !data.enabled) {
                isSyncAvailable = false;
                updateStatusBadge('local');
                if (manual && typeof showToast === 'function') {
                    showToast(data?.reason || 'D1 未绑定，当前为本地模式', 'info');
                }
                return false;
            }

            isSyncAvailable = true;
            const localHasExtra = mergeAndSaveLocal(data);
            updateStatusBadge('connected', `🟢 D1 已同步（档案: ${data.profile}）`);

            if (localHasExtra) {
                schedulePush();
            } else if (manual && typeof showToast === 'function') {
                showToast('多端观看记录已同步', 'success');
            }
            return true;
        } catch {
            isSyncAvailable = false;
            updateStatusBadge('local');
            return false;
        } finally {
            isSyncing = false;
        }
    }

    async function pushNow(options = {}) {
        if (!isAuthedReady() || isSyncAvailable === false) return false;
        const payload = collectLocalPayload();
        try {
            const url = await getSignedSyncUrl();
            const resp = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                keepalive: Boolean(options.keepalive)
            });
            if (!resp.ok) return false;
            const data = await resp.json();
            if (!data || !data.enabled) {
                isSyncAvailable = false;
                updateStatusBadge('local');
                return false;
            }
            isSyncAvailable = true;
            updateStatusBadge('connected', `🟢 D1 已同步（档案: ${data.profile}）`);
            if (options.manual && typeof showToast === 'function') {
                showToast('已同步到 Cloudflare D1', 'success');
            }
            return true;
        } catch {
            return false;
        }
    }

    function schedulePush() {
        if (isSyncAvailable === false) return;
        pendingKeepalive = true;
        if (pushTimer) clearTimeout(pushTimer);
        pushTimer = setTimeout(() => {
            pushTimer = null;
            pendingKeepalive = false;
            pushNow();
        }, PUSH_DEBOUNCE_MS);
    }

    function markHistoryCleared() {
        localStorage.setItem(CLEARED_AT_KEY, String(Date.now()));
        schedulePush();
    }

    async function manualSync() {
        const input = document.getElementById('syncProfileInput');
        if (input && input.value.trim()) {
            setProfile(input.value.trim());
        }
        isSyncAvailable = null; // 允许重新探测 D1 绑定状态
        const pulled = await pullAndMerge(true);
        if (pulled) {
            await pushNow({ manual: true });
        }
    }

    function init() {
        const input = document.getElementById('syncProfileInput');
        if (input) {
            input.value = getProfile();
            input.addEventListener('change', () => {
                setProfile(input.value);
                pullAndMerge(true);
            });
        }
        if (isAuthedReady()) {
            pullAndMerge(false);
        }
    }

    document.addEventListener('DOMContentLoaded', init);
    document.addEventListener('passwordVerified', () => pullAndMerge(false));
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && pendingKeepalive && isSyncAvailable) {
            if (pushTimer) {
                clearTimeout(pushTimer);
                pushTimer = null;
            }
            pendingKeepalive = false;
            pushNow({ keepalive: true });
        }
    });

    window.CloudSync = {
        getProfile,
        setProfile,
        pullAndMerge,
        pushNow,
        schedulePush,
        markHistoryCleared,
        manualSync
    };
})();
