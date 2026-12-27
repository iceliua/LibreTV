// js/adult.js
// LibreTV 18+ 独立专区模块（与电视点播页、搜索历史、观看记录彻底隔离）
// 特点：
// 1. 仅读取/管理 localStorage.customAPIs 中 isAdult === true 的源，保留非成人源不动
// 2. 列表与分类串行延迟加载，避免触发上游采集站（如 api.xjzyapi.com）并发限流
// 3. 优先直接解析列表项自带的 vod_play_url，绕过部分站点的 ids= 错片问题
// 4. 直连优先 + 失败自动切换签名 /proxy/ 回退播放

(function () {
    const PROXY_BASE = (typeof PROXY_URL !== 'undefined' && PROXY_URL) ? PROXY_URL : '/proxy/';
    const REQUEST_TIMEOUT_MS = 12000;
    const CATEGORY_LOAD_DELAY_MS = 650;
    const RETRY_DELAY_MS = 900;
    const PLAYER_TIMEOUT_MS = 14000;

    let initialized = false;
    let adultSources = [];
    let activeSourceIndex = 0;
    let activeTypeId = '';
    let activeQuery = '';
    let currentPage = 1;
    let totalPages = 1;
    let totalItems = 0;
    let currentItems = [];
    let loadSeq = 0;
    let categoryTimer = null;
    const categoryCache = new Map();

    // 播放器状态
    let art = null;
    let activePlayItem = null;
    let activeEpisodes = [];
    let activeEpisodeIdx = 0;
    let activeUseProxy = false;
    let autoProxyRetried = false;
    let playerWatchdog = null;
    let playModalSeq = 0;
    let playerLibsPromise = null;

    function loadScriptOnce(src) {
        return new Promise((resolve, reject) => {
            const existing = document.querySelector(`script[src="${src}"]`);
            if (existing && existing.dataset.loaded === '1') {
                resolve();
                return;
            }
            const s = document.createElement('script');
            s.src = src;
            s.crossOrigin = 'anonymous';
            s.onload = () => { s.dataset.loaded = '1'; resolve(); };
            s.onerror = () => reject(new Error(`加载 ${src} 失败`));
            document.head.appendChild(s);
        });
    }

    function ensurePlayerLibsLoaded() {
        if (typeof Hls !== 'undefined' && typeof Artplayer !== 'undefined') {
            return Promise.resolve();
        }
        if (!playerLibsPromise) {
            playerLibsPromise = (async () => {
                if (typeof Hls === 'undefined') await loadScriptOnce('libs/hls.min.js');
                if (typeof Artplayer === 'undefined') await loadScriptOnce('libs/artplayer.min.js');
            })().catch(err => {
                playerLibsPromise = null;
                throw err;
            });
        }
        return playerLibsPromise;
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function normalizeUrl(urlStr) {
        if (!urlStr || typeof urlStr !== 'string') return '';
        return urlStr.trim().replace(/\/+$/, '');
    }

    function delay(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function notify(msg, type = 'info') {
        if (typeof showToast === 'function') {
            showToast(msg, type);
        } else {
            console.log(`[adult:${type}] ${msg}`);
        }
    }

    // 解析 vod_play_url，优先选择含 .m3u8 的线路
    function parsePlayUrls(rawPlayUrl) {
        const text = String(rawPlayUrl || '').trim();
        if (!text) return [];

        const sources = text.split('$$$').map(s => s.trim()).filter(Boolean);
        if (sources.length === 0) return [];

        const parseSource = (srcText) => {
            const eps = [];
            const parts = srcText.split('#').map(p => p.trim()).filter(Boolean);
            for (let i = 0; i < parts.length; i++) {
                const seg = parts[i];
                const dollarIdx = seg.indexOf('$');
                if (dollarIdx >= 0) {
                    const label = seg.slice(0, dollarIdx).trim() || `第${i + 1}集`;
                    const url = seg.slice(dollarIdx + 1).trim();
                    if (/^https?:\/\//i.test(url)) {
                        eps.push({ label, url });
                    }
                } else if (/^https?:\/\//i.test(seg)) {
                    eps.push({ label: `第${i + 1}集`, url: seg });
                }
            }
            return eps;
        };

        const parsedSources = sources.map(parseSource).filter(list => list.length > 0);
        if (parsedSources.length === 0) return [];

        const m3u8Line = parsedSources.find(list => list.some(ep => /\.m3u8(\?|$)/i.test(ep.url)));
        return m3u8Line || parsedSources[0];
    }

    // 批量导入 JSON 源解析（仅校验 HTTP(S) 格式与去重，导入后统一标记 isAdult: true）
    function parseAdultSourcesJson(rawData, existingUrlsSet = new Set()) {
        let data = rawData;
        if (typeof rawData === 'string') {
            data = JSON.parse(rawData);
        }
        if (!data || typeof data !== 'object') {
            throw new Error('JSON 内容格式无效');
        }

        const candidates = [];
        if (Array.isArray(data)) {
            data.forEach((entry, idx) => candidates.push({ key: entry?.key || `item_${idx}`, entry }));
        } else if (data.api_site && typeof data.api_site === 'object' && !Array.isArray(data.api_site)) {
            Object.entries(data.api_site).forEach(([key, entry]) => candidates.push({ key, entry }));
        } else if (Array.isArray(data.sites)) {
            data.sites.forEach((entry, idx) => candidates.push({ key: entry?.key || `site_${idx}`, entry }));
        } else {
            Object.entries(data).forEach(([key, entry]) => candidates.push({ key, entry }));
        }

        const seen = new Set();
        for (const u of existingUrlsSet) {
            const norm = normalizeUrl(u).toLowerCase();
            if (norm) seen.add(norm);
        }

        const sources = [];
        let skipped = 0;
        for (const { key, entry } of candidates) {
            if (!entry || typeof entry !== 'object') {
                skipped++;
                continue;
            }
            const url = normalizeUrl(entry.api || entry.url || '');
            const name = String(entry.name || key || '').trim();
            const detail = entry.detail ? normalizeUrl(entry.detail) : '';
            if (!url || !/^https?:\/\//i.test(url) || !name) {
                skipped++;
                continue;
            }
            const keyLower = url.toLowerCase();
            if (seen.has(keyLower)) {
                skipped++;
                continue;
            }
            seen.add(keyLower);
            sources.push({ name, url, detail, isAdult: true });
        }
        return { sources, skipped };
    }

    function readAllCustomApis() {
        try {
            const raw = JSON.parse(localStorage.getItem('customAPIs') || '[]');
            return Array.isArray(raw) ? raw : [];
        } catch {
            return [];
        }
    }

    function loadAdultSources() {
        const all = readAllCustomApis();
        adultSources = all
            .map((item, rawIndex) => ({ ...item, rawIndex, url: normalizeUrl(item?.url || '') }))
            .filter(item => item && item.isAdult && /^https?:\/\//i.test(item.url));
        if (activeSourceIndex >= adultSources.length) {
            activeSourceIndex = 0;
        }
    }

    function saveAdultSourceAdditions(newItems) {
        const all = readAllCustomApis();
        const now = Date.now();
        let deletedMap = {};
        try {
            const rawDel = JSON.parse(localStorage.getItem('deletedCustomAPIs') || '{}');
            if (rawDel && typeof rawDel === 'object' && !Array.isArray(rawDel)) deletedMap = rawDel;
        } catch {}
        let delChanged = false;
        for (const item of newItems) {
            const url = normalizeUrl(item.url);
            const normKey = url.replace(/\/+$/, '').toLowerCase();
            if (normKey && deletedMap[normKey] !== undefined) {
                delete deletedMap[normKey];
                delChanged = true;
            }
            all.push({
                name: item.name,
                url,
                detail: item.detail ? normalizeUrl(item.detail) : '',
                isAdult: true,
                updatedAt: now
            });
        }
        if (delChanged) {
            try { localStorage.setItem('deletedCustomAPIs', JSON.stringify(deletedMap)); } catch {}
        }
        localStorage.setItem('customAPIs', JSON.stringify(all));
        try { localStorage.setItem('userConfigUpdatedAt', String(now)); } catch {}
        window.CloudSync?.markUserConfigUpdated?.('custom');
        loadAdultSources();
    }

    function deleteAdultSourceByRawIndex(rawIndex) {
        const all = readAllCustomApis();
        if (rawIndex < 0 || rawIndex >= all.length) return;
        const removedUrl = all[rawIndex]?.url || '';
        const normKey = String(removedUrl).trim().replace(/\/+$/, '').toLowerCase();
        const now = Date.now();
        all.splice(rawIndex, 1);
        localStorage.setItem('customAPIs', JSON.stringify(all));
        if (normKey) {
            try {
                const rawDel = JSON.parse(localStorage.getItem('deletedCustomAPIs') || '{}');
                const deletedMap = (rawDel && typeof rawDel === 'object' && !Array.isArray(rawDel)) ? rawDel : {};
                deletedMap[normKey] = now;
                localStorage.setItem('deletedCustomAPIs', JSON.stringify(deletedMap));
            } catch {}
        }
        try { localStorage.setItem('userConfigUpdatedAt', String(now)); } catch {}
        window.CloudSync?.markCustomApiDeleted?.(removedUrl);

        // 同步修正 selectedAPIs 中的 custom_ 下标（仅清理/前移非成人源引用）
        try {
            const sel = JSON.parse(localStorage.getItem('selectedAPIs') || '[]');
            if (Array.isArray(sel)) {
                const updated = sel
                    .map(id => {
                        if (!String(id).startsWith('custom_')) return id;
                        const idx = parseInt(String(id).replace('custom_', ''), 10);
                        if (Number.isNaN(idx) || idx === rawIndex) return null;
                        return idx > rawIndex ? `custom_${idx - 1}` : id;
                    })
                    .filter(Boolean);
                localStorage.setItem('selectedAPIs', JSON.stringify(updated));
            }
        } catch {
            // 忽略 selectedAPIs 解析失败
        }

        loadAdultSources();
    }

    async function buildSignedProxyUrl(targetUrl) {
        const raw = PROXY_BASE + encodeURIComponent(targetUrl);
        if (typeof window !== 'undefined' && window.ProxyAuth?.addAuthToProxyUrl) {
            return await window.ProxyAuth.addAuthToProxyUrl(raw);
        }
        return raw;
    }

    async function fetchViaProxyJson(targetUrl, timeoutMs = REQUEST_TIMEOUT_MS, bypassCache = false) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            let proxied = await buildSignedProxyUrl(targetUrl);
            if (bypassCache) {
                proxied += (proxied.includes('?') ? '&' : '?') + `_t=${Date.now()}`;
            }
            const resp = await fetch(proxied, {
                headers: { Accept: 'application/json, text/plain, */*' },
                cache: bypassCache ? 'no-store' : 'default',
                signal: controller.signal
            });
            clearTimeout(timer);
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            const text = await resp.text();
            if (!text) return null;
            return JSON.parse(text);
        } catch (err) {
            clearTimeout(timer);
            throw err;
        }
    }

    function renderSourceTabs() {
        const container = document.getElementById('adultSourceTabs');
        if (!container) return;
        if (adultSources.length === 0) {
            container.innerHTML = '<span class="text-xs text-gray-500">暂无 18+ 源</span>';
            return;
        }
        container.innerHTML = adultSources.map((src, idx) => {
            const active = idx === activeSourceIndex;
            const cls = active ? 'adult-chip-active shadow-sm' : 'adult-chip';
            return `<button type="button" data-source-idx="${idx}" class="px-3 py-1.5 rounded-xl text-xs font-medium transition-all whitespace-nowrap flex-shrink-0 ${cls}">${escapeHtml(src.name)}</button>`;
        }).join('');
        container.querySelectorAll('[data-source-idx]').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.dataset.sourceIdx, 10);
                if (idx === activeSourceIndex) return;
                activeSourceIndex = idx;
                activeTypeId = '';
                activeQuery = '';
                currentPage = 1;
                const searchInput = document.getElementById('adultSearchInput');
                if (searchInput) searchInput.value = '';
                renderSourceTabs();
                renderCategoryTabs([]);
                loadCurrentView();
            };
        });
    }

    function pickUsableCategories(rawClasses) {
        if (!Array.isArray(rawClasses) || rawClasses.length === 0) return [];
        const valid = rawClasses
            .map(c => ({
                id: String(c?.type_id ?? '').trim(),
                name: String(c?.type_name ?? '').trim(),
                pid: String(c?.type_pid ?? '0').trim()
            }))
            .filter(c => c.id && c.name);
        if (valid.length === 0) return [];

        const parentIds = new Set(valid.filter(c => c.pid && c.pid !== '0').map(c => c.pid));
        if (parentIds.size === 0) return valid;
        // 若存在层级，优先展示子分类以及没有子分类的顶层分类，避免点到空父分类
        return valid.filter(c => (c.pid && c.pid !== '0') || !parentIds.has(c.id));
    }

    function renderCategoryTabs(categories) {
        const container = document.getElementById('adultCategoryTabs');
        if (!container) return;
        const list = [{ id: '', name: '全部' }, ...(Array.isArray(categories) ? categories : [])];
        container.innerHTML = list.map(cat => {
            const active = String(activeTypeId) === String(cat.id);
            const cls = active ? 'adult-chip-active' : 'adult-chip';
            return `<button type="button" data-type-id="${escapeHtml(cat.id)}" class="px-3 py-1 rounded-full text-xs transition-all whitespace-nowrap flex-shrink-0 ${cls}">${escapeHtml(cat.name)}</button>`;
        }).join('');
        container.querySelectorAll('[data-type-id]').forEach(btn => {
            btn.onclick = () => {
                const nextType = btn.dataset.typeId || '';
                if (nextType === activeTypeId && !activeQuery) return;
                activeTypeId = nextType;
                activeQuery = '';
                currentPage = 1;
                const searchInput = document.getElementById('adultSearchInput');
                if (searchInput) searchInput.value = '';
                renderCategoryTabs(categories);
                loadCurrentView();
            };
        });
    }

    async function loadCategories(source, seq) {
        if (!source) return;
        if (categoryCache.has(source.url)) {
            renderCategoryTabs(categoryCache.get(source.url));
            return;
        }
        const base = normalizeUrl(source.url);
        let cats = [];
        try {
            // 先请求根地址（api.xjzyapi.com 等站点在根地址返回完整 class 列表）
            const rootData = await fetchViaProxyJson(base);
            if (seq !== loadSeq) return;
            cats = pickUsableCategories(rootData?.class);
            if (cats.length === 0) {
                await delay(RETRY_DELAY_MS);
                if (seq !== loadSeq) return;
                const listData = await fetchViaProxyJson(`${base}?ac=list`);
                if (seq !== loadSeq) return;
                cats = pickUsableCategories(listData?.class);
            }
            categoryCache.set(source.url, cats);
            renderCategoryTabs(cats);
        } catch (err) {
            console.warn('加载分类失败:', err?.message || err);
        }
    }

    async function loadVideos({ source, typeId, query, page, bypassCache = false }) {
        const base = normalizeUrl(source.url);
        let primaryUrl;
        let fallbackUrl;

        if (query) {
            primaryUrl = `${base}?ac=detail&wd=${encodeURIComponent(query)}&pg=${page}`;
            fallbackUrl = `${base}?ac=videolist&wd=${encodeURIComponent(query)}&pg=${page}`;
        } else if (typeId) {
            primaryUrl = `${base}?ac=detail&t=${encodeURIComponent(typeId)}&pg=${page}`;
            fallbackUrl = `${base}?ac=videolist&t=${encodeURIComponent(typeId)}&pg=${page}`;
        } else {
            primaryUrl = `${base}?ac=videolist&pg=${page}`;
            fallbackUrl = `${base}?ac=detail&pg=${page}`;
        }

        let data = null;
        try {
            data = await fetchViaProxyJson(primaryUrl, REQUEST_TIMEOUT_MS, bypassCache);
        } catch (err) {
            console.warn('主列表请求失败，将重试备用参数:', err?.message || err);
        }

        let list = Array.isArray(data?.list) ? data.list : [];
        if (list.length === 0) {
            await delay(RETRY_DELAY_MS);
            data = await fetchViaProxyJson(fallbackUrl, REQUEST_TIMEOUT_MS, bypassCache);
            list = Array.isArray(data?.list) ? data.list : [];
        }

        if (query && list.length > 0) {
            const qLower = query.toLowerCase();
            list = [...list].sort((a, b) => {
                const aHit = String(a?.vod_name || '').toLowerCase().includes(qLower) ? 1 : 0;
                const bHit = String(b?.vod_name || '').toLowerCase().includes(qLower) ? 1 : 0;
                return bHit - aHit;
            });
        }

        return {
            list,
            page: parseInt(data?.page, 10) || page,
            pagecount: parseInt(data?.pagecount, 10) || (list.length > 0 ? page : 1),
            total: parseInt(data?.total, 10) || list.length
        };
    }

    function showEmptyState(title, desc, showAddBtn = false) {
        const empty = document.getElementById('adultEmptyState');
        const emptyTitle = document.getElementById('adultEmptyTitle');
        const emptyDesc = document.getElementById('adultEmptyDesc');
        const addBtn = document.getElementById('adultEmptyAddBtn');
        const grid = document.getElementById('adultVideoGrid');
        const pagination = document.getElementById('adultPagination');
        if (grid) grid.innerHTML = '';
        if (pagination) {
            pagination.classList.add('hidden');
            pagination.classList.remove('flex');
        }
        if (emptyTitle) emptyTitle.textContent = title;
        if (emptyDesc) emptyDesc.textContent = desc;
        if (addBtn) addBtn.classList.toggle('hidden', !showAddBtn);
        if (empty) empty.classList.remove('hidden');
    }

    function renderVideoGrid(items) {
        const grid = document.getElementById('adultVideoGrid');
        const empty = document.getElementById('adultEmptyState');
        if (!grid) return;

        if (!Array.isArray(items) || items.length === 0) {
            showEmptyState('未找到相关内容', '可尝试更换关键词、切换分类，或稍后重试（部分源存在短时频控）。', false);
            return;
        }
        if (empty) empty.classList.add('hidden');

        grid.innerHTML = items.map((item, idx) => {
            const title = escapeHtml(item?.vod_name || '未命名');
            const cover = item?.vod_pic && /^https?:\/\//i.test(item.vod_pic) ? escapeHtml(item.vod_pic) : 'image/nomedia.png';
            const badge = escapeHtml(item?.vod_remarks || item?.vod_duration || '');
            const typeName = escapeHtml(item?.type_name || '');
            const year = escapeHtml(item?.vod_year || '');
            return `
                <article data-item-idx="${idx}" class="group adult-card overflow-hidden cursor-pointer shadow-lg flex flex-col">
                    <div class="relative aspect-video bg-black overflow-hidden">
                        <img src="${cover}" alt="${title}" loading="lazy" referrerpolicy="no-referrer"
                             onerror="this.onerror=null; this.src='image/nomedia.png';"
                             class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300">
                        <div class="absolute inset-0" style="background: linear-gradient(to top, rgba(0,0,0,0.82), transparent 55%);"></div>
                        ${typeName ? `<span class="absolute top-1.5 left-1.5 text-[10px] px-1.5 py-0.5 rounded adult-badge-solid truncate max-w-[75%]">${typeName}</span>` : ''}
                        ${badge ? `<span class="absolute bottom-1.5 right-1.5 text-[10px] px-1.5 py-0.5 rounded adult-badge-dark font-medium">${badge}</span>` : ''}
                    </div>
                    <div class="p-2.5 flex flex-col gap-1 flex-1">
                        <h3 class="text-xs font-medium text-white line-clamp-2 leading-snug" title="${title}">${title}</h3>
                        ${year ? `<span class="text-[10px] text-gray-400 mt-auto">${year}</span>` : ''}
                    </div>
                </article>
            `;
        }).join('');

        grid.querySelectorAll('[data-item-idx]').forEach(card => {
            card.onclick = () => {
                const idx = parseInt(card.dataset.itemIdx, 10);
                const item = currentItems[idx];
                if (item) openItemPlayer(item);
            };
        });
    }

    function renderPagination() {
        const pagination = document.getElementById('adultPagination');
        const prevBtn = document.getElementById('adultPrevPageBtn');
        const nextBtn = document.getElementById('adultNextPageBtn');
        const info = document.getElementById('adultPageInfo');
        if (!pagination || !prevBtn || !nextBtn || !info) return;

        if (currentItems.length === 0 || totalPages <= 1) {
            pagination.classList.add('hidden');
            pagination.classList.remove('flex');
            return;
        }
        pagination.classList.remove('hidden');
        pagination.classList.add('flex');
        prevBtn.disabled = currentPage <= 1;
        nextBtn.disabled = currentPage >= totalPages;
        info.textContent = `第 ${currentPage} / ${totalPages} 页`;
    }

    function hideUpstreamWarn() {
        const warnEl = document.getElementById('adultUpstreamWarn');
        if (warnEl) {
            warnEl.classList.add('hidden');
            warnEl.innerHTML = '';
        }
    }

    function showUpstreamWarn(source, count) {
        const warnEl = document.getElementById('adultUpstreamWarn');
        if (!warnEl) return;
        warnEl.innerHTML = `
            <span class="leading-relaxed">⚠️ 当前源「${escapeHtml(source.name)}」仅返回 ${count} 条结果（疑似上游站开启了防采集/随机诱饵限流，并非播放器故障）。建议在右上角「管理成人源」更换其他标准苹果 CMS JSON 源，或点击右侧重试。</span>
            <button type="button" id="adultWarnRetryBtn" class="px-3 py-1 rounded-lg text-xs font-semibold adult-btn-ghost whitespace-nowrap flex-shrink-0">重新拉取</button>
        `;
        warnEl.classList.remove('hidden');
        const retryBtn = warnEl.querySelector('#adultWarnRetryBtn');
        if (retryBtn) {
            retryBtn.onclick = () => loadCurrentView(true);
        }
    }

    async function loadCurrentView(bypassCache = false) {
        const statusBar = document.getElementById('adultStatusBar');
        const loading = document.getElementById('adultLoading');
        const empty = document.getElementById('adultEmptyState');
        const grid = document.getElementById('adultVideoGrid');

        if (categoryTimer) {
            clearTimeout(categoryTimer);
            categoryTimer = null;
        }
        hideUpstreamWarn();

        const source = adultSources[activeSourceIndex];
        if (!source) {
            if (loading) loading.classList.add('hidden');
            if (statusBar) statusBar.textContent = '未配置 18+ 源';
            showEmptyState(
                '尚未添加 18+ 独立源',
                '在点播页添加时勾选「黄色资源站」的源会自动归入这里，也可以点击下方按钮直接添加或批量导入。',
                true
            );
            return;
        }

        const seq = ++loadSeq;
        if (empty) empty.classList.add('hidden');
        if (grid) grid.innerHTML = '';
        if (loading) loading.classList.remove('hidden');
        if (statusBar) statusBar.textContent = `正在加载 ${source.name}...`;

        try {
            const res = await loadVideos({
                source,
                typeId: activeTypeId,
                query: activeQuery,
                page: currentPage,
                bypassCache
            });
            if (seq !== loadSeq) return;

            currentItems = res.list;
            currentPage = res.page;
            totalPages = Math.max(res.pagecount, 1);
            totalItems = res.total;

            if (loading) loading.classList.add('hidden');
            renderVideoGrid(currentItems);
            renderPagination();

            const queryLower = activeQuery.toLowerCase();
            const isDecoyBrowse = !activeQuery && res.total <= 1 && res.list.length <= 1;
            const isDecoySearch = Boolean(activeQuery) && res.list.length <= 1 &&
                !res.list.some(it => String(it?.vod_name || '').toLowerCase().includes(queryLower));
            if (isDecoyBrowse || isDecoySearch) {
                showUpstreamWarn(source, res.list.length);
            }

            if (statusBar) {
                const modeLabel = activeQuery ? `搜索「${activeQuery}」` : (activeTypeId ? '分类浏览' : '最新更新');
                statusBar.textContent = `${source.name} · ${modeLabel} · 共 ${totalItems} 条`;
            }

            // 列表加载完成后再延迟拉取分类，防止触发上游接口频控
            if (categoryCache.has(source.url)) {
                renderCategoryTabs(categoryCache.get(source.url));
            } else {
                categoryTimer = setTimeout(() => {
                    if (seq === loadSeq) loadCategories(source, seq);
                }, CATEGORY_LOAD_DELAY_MS);
            }
        } catch (err) {
            if (seq !== loadSeq) return;
            if (loading) loading.classList.add('hidden');
            if (statusBar) statusBar.textContent = `加载失败：${err?.message || err}`;
            showEmptyState(
                '资源加载失败',
                `无法从「${source.name}」获取数据（${err?.message || err}），请稍后重试或检查源地址。`,
                false
            );
        }
    }

    // 播放相关
    function clearPlayerWatchdog() {
        if (playerWatchdog) {
            clearTimeout(playerWatchdog);
            playerWatchdog = null;
        }
    }

    function destroyAdultPlayer() {
        clearPlayerWatchdog();
        if (art) {
            try { art.destroy(); } catch {}
            art = null;
        }
    }

    function showPlayerError(msg) {
        const el = document.getElementById('adultPlayerError');
        const text = document.getElementById('adultPlayerErrorText');
        if (text) text.textContent = msg || '播放失败';
        if (el) {
            el.classList.remove('hidden');
            el.classList.add('flex');
        }
    }

    function hidePlayerError() {
        const el = document.getElementById('adultPlayerError');
        if (el) {
            el.classList.add('hidden');
            el.classList.remove('flex');
        }
    }

    function updateProxyButtonLabel() {
        const btn = document.getElementById('adultToggleProxyBtn');
        if (!btn) return;
        btn.textContent = activeUseProxy ? '当前：代理模式（切直连）' : '当前：直连模式（切代理）';
    }

    function renderEpisodes() {
        const sec = document.getElementById('adultEpisodeSection');
        const listEl = document.getElementById('adultEpisodeList');
        if (!sec || !listEl) return;

        if (activeEpisodes.length <= 1) {
            sec.classList.add('hidden');
            listEl.innerHTML = '';
            return;
        }
        sec.classList.remove('hidden');
        listEl.innerHTML = activeEpisodes.map((ep, idx) => {
            const active = idx === activeEpisodeIdx;
            const cls = active ? 'adult-chip-active' : 'adult-chip';
            return `<button type="button" data-ep-idx="${idx}" class="px-2.5 py-1 rounded-lg text-xs transition-colors ${cls}">${escapeHtml(ep.label)}</button>`;
        }).join('');
        listEl.querySelectorAll('[data-ep-idx]').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.dataset.epIdx, 10);
                if (activeEpisodes[idx]) {
                    activeEpisodeIdx = idx;
                    autoProxyRetried = false;
                    renderEpisodes();
                    startAdultPlayer(activeEpisodes[idx].url, activeUseProxy);
                }
            };
        });
    }

    async function startAdultPlayer(rawUrl, useProxy = false, modalSeq = playModalSeq) {
        if (!rawUrl) return;
        activeUseProxy = Boolean(useProxy);
        updateProxyButtonLabel();
        hidePlayerError();
        destroyAdultPlayer();

        try {
            await ensurePlayerLibsLoaded();
        } catch (err) {
            if (modalSeq !== playModalSeq) return;
            showPlayerError(err?.message || '播放器核心库加载失败');
            return;
        }
        if (modalSeq !== playModalSeq) return;

        const playUrl = activeUseProxy ? await buildSignedProxyUrl(rawUrl) : rawUrl;
        if (modalSeq !== playModalSeq) return;
        const container = document.getElementById('adultPlayerContainer');
        if (!container) return;

        // 仅依据原始流地址判断是否为 M3U8，避免代理模式下误把 MP4 当 HLS
        const isM3u8 = /\.m3u8(\?|$)/i.test(rawUrl);

        const triggerProxyFallback = (reason) => {
            if (modalSeq !== playModalSeq) return;
            if (!activeUseProxy && !autoProxyRetried) {
                autoProxyRetried = true;
                notify(`${reason}，正在自动切换代理模式重试...`, 'info');
                startAdultPlayer(rawUrl, true, modalSeq);
                return;
            }
            showPlayerError(reason);
        };

        playerWatchdog = setTimeout(() => {
            triggerProxyFallback('视频加载超时');
        }, PLAYER_TIMEOUT_MS);

        try {
            art = new Artplayer({
                container,
                url: playUrl,
                type: isM3u8 ? 'm3u8' : 'auto',
                title: activePlayItem?.vod_name || '',
                volume: 0.8,
                autoplay: true,
                playbackRate: true,
                setting: true,
                fullscreen: true,
                fullscreenWeb: true,
                pip: true,
                mutex: true,
                customType: {
                    m3u8: function (video, url, artInstance) {
                        if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                            if (artInstance.hls) artInstance.hls.destroy();
                            let mediaRetries = 0;
                            const hls = new Hls({
                                enableWorker: true,
                                lowLatencyMode: false,
                                fragLoadingMaxRetry: 3,
                                manifestLoadingMaxRetry: 2,
                                levelLoadingMaxRetry: 2
                            });
                            hls.loadSource(url);
                            hls.attachMedia(video);
                            artInstance.hls = hls;
                            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                                clearPlayerWatchdog();
                            });
                            hls.on(Hls.Events.FRAG_LOADED, () => {
                                mediaRetries = 0;
                            });
                            hls.on(Hls.Events.ERROR, (event, data) => {
                                if (!data || !data.fatal || modalSeq !== playModalSeq) return;
                                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
                                    mediaRetries++;
                                    hls.recoverMediaError();
                                    return;
                                }
                                clearPlayerWatchdog();
                                triggerProxyFallback('视频流加载失败');
                            });
                            artInstance.on('destroy', () => {
                                try { hls.destroy(); } catch {}
                            });
                        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                            video.src = url;
                        } else {
                            clearPlayerWatchdog();
                            showPlayerError('当前浏览器不支持 HLS 播放');
                        }
                    }
                }
            });

            art.on('ready', () => clearPlayerWatchdog());
            art.on('video:playing', () => clearPlayerWatchdog());
            art.on('video:error', () => {
                clearPlayerWatchdog();
                triggerProxyFallback('播放器解码或网络错误');
            });
        } catch (err) {
            clearPlayerWatchdog();
            triggerProxyFallback(`初始化播放器失败: ${err?.message || err}`);
        }
    }

    async function openItemPlayer(item) {
        const modal = document.getElementById('adultPlayerModal');
        const titleEl = document.getElementById('adultPlayerTitle');
        const metaEl = document.getElementById('adultPlayerMeta');
        if (!modal) return;

        const seq = ++playModalSeq;
        activePlayItem = item;
        activeEpisodeIdx = 0;
        activeUseProxy = false;
        autoProxyRetried = false;

        if (titleEl) titleEl.textContent = item?.vod_name || '正在播放';
        const srcName = adultSources[activeSourceIndex]?.name || '';
        const metaParts = [srcName, item?.type_name, item?.vod_duration || item?.vod_remarks].filter(Boolean);
        if (metaEl) metaEl.textContent = metaParts.join(' · ');

        modal.classList.remove('hidden');
        modal.classList.add('flex');
        hidePlayerError();

        // 优先直接解析列表项自带的 vod_play_url，绕过部分站点的 ids= 错片问题
        let episodes = parsePlayUrls(item?.vod_play_url);

        if (episodes.length === 0 && item?.vod_id) {
            const source = adultSources[activeSourceIndex];
            if (source) {
                try {
                    const detailData = await fetchViaProxyJson(`${normalizeUrl(source.url)}?ac=detail&ids=${encodeURIComponent(item.vod_id)}`);
                    if (seq !== playModalSeq) return;
                    const list = Array.isArray(detailData?.list) ? detailData.list : [];
                    const matched = list.find(entry => String(entry?.vod_id) === String(item.vod_id)) || list[0];
                    if (matched) {
                        episodes = parsePlayUrls(matched.vod_play_url);
                    }
                } catch (err) {
                    console.warn('回退详情请求失败:', err?.message || err);
                }
            }
        }
        if (seq !== playModalSeq) return;

        if (episodes.length === 0) {
            activeEpisodes = [];
            renderEpisodes();
            showPlayerError('未解析到有效播放地址');
            return;
        }

        activeEpisodes = episodes;
        renderEpisodes();
        startAdultPlayer(episodes[0].url, false, seq);
    }

    function closePlayerModal() {
        playModalSeq++;
        const modal = document.getElementById('adultPlayerModal');
        destroyAdultPlayer();
        if (modal) {
            modal.classList.add('hidden');
            modal.classList.remove('flex');
        }
    }

    // 源管理弹窗
    function renderSourceModalList() {
        const box = document.getElementById('adultSourceListBox');
        if (!box) return;
        if (adultSources.length === 0) {
            box.innerHTML = '<div class="text-xs text-gray-500 text-center py-4 adult-subpanel">暂无 18+ 独立源</div>';
            return;
        }
        box.innerHTML = adultSources.map(src => `
            <div class="flex items-center justify-between gap-2 p-2.5 adult-subpanel">
                <div class="min-w-0 flex-1">
                    <div class="text-xs font-medium text-pink-300 truncate">${escapeHtml(src.name)}</div>
                    <div class="text-[11px] text-gray-400 truncate">${escapeHtml(src.url)}</div>
                </div>
                <button type="button" data-del-raw="${src.rawIndex}" class="px-2 py-1 rounded-lg adult-btn-danger text-xs flex-shrink-0">删除</button>
            </div>
        `).join('');
        box.querySelectorAll('[data-del-raw]').forEach(btn => {
            btn.onclick = () => {
                const rawIdx = parseInt(btn.dataset.delRaw, 10);
                deleteAdultSourceByRawIndex(rawIdx);
                renderSourceModalList();
                renderSourceTabs();
                activeTypeId = '';
                activeQuery = '';
                currentPage = 1;
                loadCurrentView();
                notify('已删除该成人源', 'success');
            };
        });
    }

    function openSourceModal() {
        const modal = document.getElementById('adultSourceModal');
        if (!modal) return;
        loadAdultSources();
        renderSourceModalList();
        const resText = document.getElementById('adultBatchResultText');
        if (resText) resText.textContent = '';
        modal.classList.remove('hidden');
        modal.classList.add('flex');
    }

    function closeSourceModal() {
        const modal = document.getElementById('adultSourceModal');
        if (modal) {
            modal.classList.add('hidden');
            modal.classList.remove('flex');
        }
    }

    function bindEvents() {
        const manageBtn = document.getElementById('adultManageSourcesBtn');
        const emptyAddBtn = document.getElementById('adultEmptyAddBtn');
        const closeSourceBtn = document.getElementById('closeAdultSourceModalBtn');
        const sourceModal = document.getElementById('adultSourceModal');
        const addSingleBtn = document.getElementById('adultAddSingleBtn');
        const batchImportBtn = document.getElementById('adultBatchImportBtn');

        if (manageBtn) manageBtn.onclick = openSourceModal;
        if (emptyAddBtn) emptyAddBtn.onclick = openSourceModal;
        if (closeSourceBtn) closeSourceBtn.onclick = closeSourceModal;
        if (sourceModal) {
            sourceModal.addEventListener('click', (e) => {
                if (e.target === sourceModal) closeSourceModal();
            });
        }

        if (addSingleBtn) {
            addSingleBtn.onclick = () => {
                const nameInput = document.getElementById('adultAddNameInput');
                const urlInput = document.getElementById('adultAddUrlInput');
                const name = nameInput?.value.trim() || '';
                const url = normalizeUrl(urlInput?.value || '');
                if (!name || !/^https?:\/\//i.test(url)) {
                    notify('请输入名称和有效的 http:// 或 https:// 接口地址', 'warning');
                    return;
                }
                const exists = readAllCustomApis().some(c => normalizeUrl(c?.url || '').toLowerCase() === url.toLowerCase());
                if (exists) {
                    notify('该接口地址已存在，无需重复添加', 'warning');
                    return;
                }
                saveAdultSourceAdditions([{ name, url }]);
                activeSourceIndex = Math.max(0, adultSources.length - 1);
                activeTypeId = '';
                activeQuery = '';
                currentPage = 1;
                if (nameInput) nameInput.value = '';
                if (urlInput) urlInput.value = '';
                renderSourceModalList();
                renderSourceTabs();
                loadCurrentView();
                notify(`已添加 18+ 源：${name}`, 'success');
            };
        }

        if (batchImportBtn) {
            batchImportBtn.onclick = () => {
                const area = document.getElementById('adultBatchJsonInput');
                const resText = document.getElementById('adultBatchResultText');
                const raw = area?.value.trim() || '';
                if (!raw) {
                    notify('请先粘贴 JSON 清单', 'warning');
                    return;
                }
                try {
                    const existing = new Set(readAllCustomApis().map(c => c?.url || '').filter(Boolean));
                    const { sources, skipped } = parseAdultSourcesJson(raw, existing);
                    if (sources.length === 0) {
                        if (resText) resText.textContent = `未找到新的可用源（跳过/去重 ${skipped} 条）`;
                        return;
                    }
                    saveAdultSourceAdditions(sources);
                    activeSourceIndex = Math.max(0, adultSources.length - sources.length);
                    activeTypeId = '';
                    activeQuery = '';
                    currentPage = 1;
                    if (area) area.value = '';
                    if (resText) resText.textContent = `已导入 ${sources.length} 个（跳过/去重 ${skipped} 条）`;
                    renderSourceModalList();
                    renderSourceTabs();
                    loadCurrentView();
                    notify(`成功导入 ${sources.length} 个 18+ 源`, 'success');
                } catch (err) {
                    if (resText) resText.textContent = `解析失败：${err?.message || err}`;
                }
            };
        }

        // 搜索与重置
        const searchInput = document.getElementById('adultSearchInput');
        const searchBtn = document.getElementById('adultSearchBtn');
        const resetBtn = document.getElementById('adultResetBtn');
        const doSearch = () => {
            activeQuery = searchInput?.value.trim() || '';
            activeTypeId = '';
            currentPage = 1;
            const cached = adultSources[activeSourceIndex] ? categoryCache.get(adultSources[activeSourceIndex].url) : [];
            renderCategoryTabs(cached || []);
            loadCurrentView();
        };
        if (searchBtn) searchBtn.onclick = doSearch;
        if (searchInput) {
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') doSearch();
            });
        }
        if (resetBtn) {
            resetBtn.onclick = () => {
                activeQuery = '';
                activeTypeId = '';
                currentPage = 1;
                if (searchInput) searchInput.value = '';
                const cached = adultSources[activeSourceIndex] ? categoryCache.get(adultSources[activeSourceIndex].url) : [];
                renderCategoryTabs(cached || []);
                loadCurrentView();
            };
        }

        // 分页
        const prevBtn = document.getElementById('adultPrevPageBtn');
        const nextBtn = document.getElementById('adultNextPageBtn');
        if (prevBtn) {
            prevBtn.onclick = () => {
                if (currentPage <= 1) return;
                currentPage--;
                loadCurrentView();
                window.scrollTo({ top: 0, behavior: 'smooth' });
            };
        }
        if (nextBtn) {
            nextBtn.onclick = () => {
                if (currentPage >= totalPages) return;
                currentPage++;
                loadCurrentView();
                window.scrollTo({ top: 0, behavior: 'smooth' });
            };
        }

        // 播放器弹窗控制
        const closePlayerBtn = document.getElementById('adultClosePlayerBtn');
        const playerModal = document.getElementById('adultPlayerModal');
        const toggleProxyBtn = document.getElementById('adultToggleProxyBtn');
        const retryDirectBtn = document.getElementById('adultPlayerRetryDirectBtn');
        const retryProxyBtn = document.getElementById('adultPlayerRetryProxyBtn');

        if (closePlayerBtn) closePlayerBtn.onclick = closePlayerModal;
        if (playerModal) {
            playerModal.addEventListener('click', (e) => {
                if (e.target === playerModal) closePlayerModal();
            });
        }
        if (toggleProxyBtn) {
            toggleProxyBtn.onclick = () => {
                const ep = activeEpisodes[activeEpisodeIdx];
                if (!ep) return;
                autoProxyRetried = true;
                startAdultPlayer(ep.url, !activeUseProxy);
            };
        }
        if (retryDirectBtn) {
            retryDirectBtn.onclick = () => {
                const ep = activeEpisodes[activeEpisodeIdx];
                if (ep) {
                    autoProxyRetried = true;
                    startAdultPlayer(ep.url, false);
                }
            };
        }
        if (retryProxyBtn) {
            retryProxyBtn.onclick = () => {
                const ep = activeEpisodes[activeEpisodeIdx];
                if (ep) {
                    autoProxyRetried = true;
                    startAdultPlayer(ep.url, true);
                }
            };
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const pModal = document.getElementById('adultPlayerModal');
                const sModal = document.getElementById('adultSourceModal');
                if (pModal && !pModal.classList.contains('hidden')) closePlayerModal();
                else if (sModal && !sModal.classList.contains('hidden')) closeSourceModal();
            }
        });
    }

    function initAdultPage() {
        if (initialized) return;
        initialized = true;
        loadAdultSources();
        bindEvents();
        renderSourceTabs();
        renderCategoryTabs([]);
        loadCurrentView();
    }

    window.AdultZone = {
        parsePlayUrls,
        parseAdultSourcesJson
    };

    document.addEventListener('DOMContentLoaded', () => {
        if (typeof isPasswordVerified === 'function' && !isPasswordVerified()) {
            return;
        }
        initAdultPage();
    });
    document.addEventListener('passwordVerified', initAdultPage);
})();
