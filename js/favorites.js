// js/favorites.js
// 追剧收藏夹 + 新集更新检测（与 Cloudflare D1 云同步打通）

(function () {
    const FAV_KEY = 'watchFavorites';
    const CHECK_META_KEY = 'watchFavoritesLastCheck';
    const MAX_FAVORITES = 60;
    const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000; // 30 分钟

    function normalizeFavId(title) {
        if (!title) return '';
        return String(title).toLowerCase().trim()
            .replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function getRawList() {
        try {
            const parsed = JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    function saveRawList(list) {
        try {
            localStorage.setItem(FAV_KEY, JSON.stringify(list.slice(0, MAX_FAVORITES * 2)));
        } catch {}
    }

    function getAll() {
        return getRawList()
            .filter(item => item && !item.deleted && item.title)
            .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
            .slice(0, MAX_FAVORITES);
    }

    function isFavorited(title) {
        const id = normalizeFavId(title);
        if (!id) return false;
        return getAll().some(it => it.id === id);
    }

    function scheduleSync() {
        if (window.CloudSync && typeof window.CloudSync.schedulePush === 'function') {
            window.CloudSync.schedulePush();
        }
    }

    function toggle(item) {
        if (!item || !item.title) return false;
        const id = normalizeFavId(item.title);
        if (!id) return false;

        const list = getRawList();
        const idx = list.findIndex(x => x && x.id === id);
        const now = Date.now();
        let added = false;

        if (idx >= 0 && !list[idx].deleted) {
            list[idx] = { ...list[idx], deleted: true, updatedAt: now };
            added = false;
        } else {
            const entry = {
                id,
                title: String(item.title).trim(),
                pic: item.pic || (idx >= 0 ? list[idx].pic : ''),
                sourceCode: item.sourceCode || (idx >= 0 ? list[idx].sourceCode : ''),
                sourceName: item.sourceName || (idx >= 0 ? list[idx].sourceName : ''),
                vodId: item.vodId != null ? String(item.vodId) : (idx >= 0 ? list[idx].vodId : ''),
                lastKnownEpisodes: Number(item.episodeCount) || (idx >= 0 ? Number(list[idx].lastKnownEpisodes) || 0 : 0),
                latestEpisodes: Number(item.episodeCount) || (idx >= 0 ? Number(list[idx].latestEpisodes) || 0 : 0),
                hasNewUpdate: false,
                newCount: 0,
                deleted: false,
                updatedAt: now
            };
            if (idx >= 0) {
                list[idx] = entry;
            } else {
                list.unshift(entry);
            }
            added = true;
        }

        saveRawList(list);
        renderHomeSection();
        scheduleSync();
        return added;
    }

    function remove(id) {
        if (!id) return;
        const list = getRawList();
        const idx = list.findIndex(x => x && x.id === id);
        if (idx >= 0) {
            list[idx] = { ...list[idx], deleted: true, updatedAt: Date.now() };
            saveRawList(list);
            renderHomeSection();
            scheduleSync();
        }
    }

    function renderHomeSection() {
        if (typeof document === 'undefined') return;
        const area = document.getElementById('favoritesArea');
        const container = document.getElementById('favoritesList');
        if (!area || !container) return;

        const resultsArea = document.getElementById('resultsArea');
        const isSearching = resultsArea && !resultsArea.classList.contains('hidden');
        if (isSearching) {
            area.classList.add('hidden');
            return;
        }

        const favs = getAll();
        if (favs.length === 0) {
            area.classList.add('hidden');
            container.innerHTML = '';
            return;
        }

        container.innerHTML = favs.map((it, idx) => {
            const title = escapeHtml(it.title);
            const pic = it.pic && /^https?:\/\//i.test(it.pic) ? escapeHtml(it.pic) : 'image/nomedia.png';
            const epCount = it.latestEpisodes || it.lastKnownEpisodes || 0;
            const updateBadge = it.hasNewUpdate && it.newCount > 0
                ? `<span class="absolute top-1.5 left-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-gradient-to-r from-amber-500 to-rose-500 text-white shadow">+${it.newCount} 新集</span>`
                : '';

            return `
                <div class="continue-card group relative rounded-xl overflow-hidden cursor-pointer flex flex-col" data-fav-idx="${idx}">
                    <button type="button" data-fav-del="${escapeHtml(it.id)}" title="移除追剧"
                            class="absolute top-1.5 right-1.5 z-10 w-6 h-6 rounded-full bg-black/70 text-gray-300 hover:bg-red-500 hover:text-white text-xs flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">×</button>
                    <div class="relative aspect-[2/3] w-full bg-slate-900 overflow-hidden">
                        <img src="${pic}" alt="${title}" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                             loading="lazy" onerror="this.onerror=null; this.src='image/nomedia.png'; this.classList.add('object-contain');">
                        <div class="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent"></div>
                        ${updateBadge}
                        ${epCount > 0 ? `<span class="absolute bottom-1.5 left-1.5 text-[10px] text-white/90 bg-black/60 px-1.5 py-0.5 rounded">共 ${epCount} 集</span>` : ''}
                    </div>
                    <div class="p-2 text-center">
                        <div class="text-xs font-medium text-white truncate group-hover:text-cyan-300 transition-colors" title="${title}">${title}</div>
                    </div>
                </div>
            `;
        }).join('');

        container.querySelectorAll('[data-fav-idx]').forEach(el => {
            el.onclick = (e) => {
                if (e.target.closest('[data-fav-del]')) return;
                const it = favs[parseInt(el.dataset.favIdx, 10)];
                if (!it) return;
                // 若有更新，点击即清除红点并记为已读
                if (it.hasNewUpdate) {
                    const list = getRawList();
                    const found = list.find(x => x && x.id === it.id);
                    if (found) {
                        found.lastKnownEpisodes = found.latestEpisodes || found.lastKnownEpisodes;
                        found.hasNewUpdate = false;
                        found.newCount = 0;
                        saveRawList(list);
                        renderHomeSection();
                    }
                }
                if (typeof fillAndSearch === 'function') {
                    fillAndSearch(it.title);
                } else {
                    const input = document.getElementById('searchInput');
                    if (input) {
                        input.value = it.title;
                        typeof search === 'function' && search();
                    }
                }
            };
        });

        container.querySelectorAll('[data-fav-del]').forEach(btn => {
            btn.onclick = (e) => {
                e.stopPropagation();
                remove(btn.dataset.favDel);
            };
        });

        area.classList.remove('hidden');
    }

    async function checkAllUpdates(manual = false) {
        if (typeof fetch !== 'function') return { checked: 0, updated: 0 };
        const now = Date.now();
        if (!manual) {
            const lastCheck = Number(localStorage.getItem(CHECK_META_KEY) || '0') || 0;
            if (now - lastCheck < AUTO_CHECK_INTERVAL_MS) {
                return { checked: 0, updated: 0 };
            }
        }
        const targets = getAll().filter(x => x.sourceCode && x.vodId && !x.sourceCode.startsWith('custom_')).slice(0, 8);
        if (targets.length === 0) return { checked: 0, updated: 0 };

        localStorage.setItem(CHECK_META_KEY, String(now));
        const updates = [];

        await Promise.all(targets.map(async (it) => {
            try {
                const resp = await fetch(`/api/detail?id=${encodeURIComponent(it.vodId)}&source=${encodeURIComponent(it.sourceCode)}`);
                if (!resp.ok) return;
                const data = await resp.json();
                if (!data || !Array.isArray(data.episodes)) return;
                updates.push({ id: it.id, liveCount: data.episodes.length });
            } catch {}
        }));

        // 网络请求完成后重新读取最新列表再合并写入，避免覆盖期间的用户增删操作
        let updatedCount = 0;
        const freshList = getRawList();
        const checkedAt = Date.now();
        for (const u of updates) {
            const stored = freshList.find(x => x && x.id === u.id && !x.deleted);
            if (!stored) continue;
            const prevKnown = Number(stored.lastKnownEpisodes) || 0;
            if (u.liveCount > prevKnown) {
                stored.latestEpisodes = u.liveCount;
                stored.hasNewUpdate = true;
                stored.newCount = u.liveCount - prevKnown;
                stored.updatedAt = checkedAt;
                updatedCount++;
            }
        }

        if (updatedCount > 0) {
            saveRawList(freshList);
            renderHomeSection();
            scheduleSync();
            if (typeof showToast === 'function') {
                showToast(`追剧更新：发现 ${updatedCount} 部作品有新集`, 'success');
            }
        } else if (manual && typeof showToast === 'function') {
            showToast('追剧列表已是最新', 'info');
        }

        return { checked: targets.length, updated: updatedCount };
    }

    window.FavoritesManager = {
        normalizeFavId,
        getAll,
        getRawList,
        saveRawList,
        isFavorited,
        toggle,
        remove,
        renderHomeSection,
        checkAllUpdates
    };

    if (typeof document !== 'undefined') {
        document.addEventListener('DOMContentLoaded', () => {
            renderHomeSection();
            // 仅在首页存在追剧区时才自动检查更新，避免播放页首屏抢占带宽
            if (!document.getElementById('favoritesArea')) return;
            setTimeout(() => {
                if (window.isPasswordProtected && window.isPasswordVerified) {
                    if (window.isPasswordProtected() && !window.isPasswordVerified()) return;
                }
                checkAllUpdates(false);
            }, 3500);
        });
    }
})();
