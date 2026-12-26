// js/live.js
// LibreTV 电视直播 / IPTV 模块（支持 M3U / TXT 订阅解析、分组筛选、频道收藏、换台、代理回退）

(function () {
    const SUBS_KEY = 'iptvSubscriptions';
    const FAVS_KEY = 'iptvFavorites';
    const CHANNELS_KEY = 'iptvCachedChannels';
    const LAST_URL_KEY = 'iptvLastChannelUrl';

    // 内置公开测试/示例 HLS 流（开箱即测，不依赖任何盗版源）
    const DEFAULT_DEMO_CHANNELS = [
        { name: 'Mux 公开测试流 (1080P)', group: '公开示例频道', logo: '', url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8' },
        { name: 'Apple BipBop 高清流', group: '公开示例频道', logo: '', url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8' },
        { name: 'Tears of Steel 演示片', group: '公开示例频道', logo: '', url: 'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8' }
    ];

    function parseM3UPlaylist(text) {
        const raw = String(text || '').replace(/^\uFEFF/, '');
        const lines = raw.split(/\r?\n/);
        const channels = [];
        const seenUrls = new Set();

        let pendingMeta = null;
        let currentGenre = '未分类';

        const addChannel = (name, url, group, logo) => {
            const cleanUrl = String(url || '').trim();
            const cleanName = String(name || '').trim() || '未命名频道';
            if (!/^https?:\/\//i.test(cleanUrl)) return;
            if (seenUrls.has(cleanUrl)) return;
            seenUrls.add(cleanUrl);
            channels.push({
                name: cleanName,
                url: cleanUrl,
                group: String(group || '').trim() || '未分类',
                logo: logo && /^https?:\/\//i.test(logo.trim()) ? logo.trim() : ''
            });
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;

            // 标准 M3U EXTINF
            if (line.startsWith('#EXTINF:')) {
                const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
                const groupMatch = line.match(/group-title="([^"]*)"/i);
                const commaIdx = line.lastIndexOf(',');
                const name = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '未命名频道';
                pendingMeta = {
                    name,
                    logo: logoMatch ? logoMatch[1] : '',
                    group: groupMatch ? groupMatch[1] : '未分类'
                };
                continue;
            }

            if (line.startsWith('#')) {
                continue;
            }

            // TXT 格式：分类,#genre#
            if (line.includes('#genre#')) {
                const genreName = line.split(',')[0].trim();
                if (genreName) currentGenre = genreName;
                pendingMeta = null;
                continue;
            }

            // M3U URL 行
            if (pendingMeta && /^https?:\/\//i.test(line)) {
                addChannel(pendingMeta.name, line, pendingMeta.group, pendingMeta.logo);
                pendingMeta = null;
                continue;
            }

            // TXT 格式：频道名,http(s)://...
            const commaIdx = line.indexOf(',');
            if (commaIdx > 0) {
                const possibleName = line.slice(0, commaIdx).trim();
                const possibleUrl = line.slice(commaIdx + 1).trim().split('#')[0].trim();
                if (/^https?:\/\//i.test(possibleUrl)) {
                    addChannel(possibleName, possibleUrl, currentGenre, '');
                    pendingMeta = null;
                    continue;
                }
            }

            // 裸 URL 行兜底
            if (/^https?:\/\//i.test(line)) {
                addChannel(pendingMeta?.name || `频道 ${channels.length + 1}`, line, pendingMeta?.group || currentGenre, pendingMeta?.logo || '');
                pendingMeta = null;
            }
        }

        return channels;
    }

    // 导出解析器供 Node 单元测试使用
    window.LiveTVParser = {
        parseM3UPlaylist,
        DEFAULT_DEMO_CHANNELS
    };

    if (typeof document === 'undefined') return;

    let allChannels = [];
    let filteredChannels = [];
    let activeGroup = '全部';
    let searchTerm = '';
    let currentChannelUrl = '';
    let art = null;
    let currentHls = null;
    let subscriptions = [];
    let favorites = new Set();

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function loadState() {
        try {
            const s = JSON.parse(localStorage.getItem(SUBS_KEY) || '[]');
            subscriptions = Array.isArray(s) ? s : [];
        } catch {
            subscriptions = [];
        }
        try {
            const f = JSON.parse(localStorage.getItem(FAVS_KEY) || '[]');
            favorites = new Set(Array.isArray(f) ? f : []);
        } catch {
            favorites = new Set();
        }
        try {
            const cached = JSON.parse(localStorage.getItem(CHANNELS_KEY) || '[]');
            if (Array.isArray(cached) && cached.length > 0) {
                allChannels = cached;
            } else {
                allChannels = [...DEFAULT_DEMO_CHANNELS];
            }
        } catch {
            allChannels = [...DEFAULT_DEMO_CHANNELS];
        }
        currentChannelUrl = localStorage.getItem(LAST_URL_KEY) || (allChannels[0]?.url || '');
    }

    function saveChannels(channels) {
        allChannels = channels.length > 0 ? channels : [...DEFAULT_DEMO_CHANNELS];
        try {
            localStorage.setItem(CHANNELS_KEY, JSON.stringify(allChannels.slice(0, 1500)));
        } catch {}
    }

    function saveSubscriptions() {
        try {
            localStorage.setItem(SUBS_KEY, JSON.stringify(subscriptions));
        } catch {}
    }

    function saveFavorites() {
        try {
            localStorage.setItem(FAVS_KEY, JSON.stringify(Array.from(favorites)));
        } catch {}
    }

    function getGroups() {
        const set = new Set();
        for (const ch of allChannels) {
            set.add(ch.group || '未分类');
        }
        return ['全部', '⭐ 收藏', ...Array.from(set)];
    }

    function renderGroupTabs() {
        const container = document.getElementById('liveGroupTabs');
        if (!container) return;
        const groups = getGroups();
        container.innerHTML = groups.map(g => {
            const active = g === activeGroup;
            return `
                <button type="button" data-live-group="${escapeHtml(g)}"
                        class="px-2.5 py-1 rounded-lg text-xs font-medium whitespace-nowrap transition-all flex-shrink-0 ${active ? 'bg-cyan-500 text-black' : 'bg-white/5 text-gray-300 hover:bg-white/15'}">
                    ${escapeHtml(g)}
                </button>
            `;
        }).join('');
        container.querySelectorAll('[data-live-group]').forEach(btn => {
            btn.onclick = () => {
                activeGroup = btn.dataset.liveGroup;
                renderGroupTabs();
                renderChannelList();
            };
        });
    }

    function renderChannelList() {
        const container = document.getElementById('liveChannelList');
        const countEl = document.getElementById('liveChannelCount');
        if (!container) return;

        const q = searchTerm.toLowerCase().trim();
        filteredChannels = allChannels.filter(ch => {
            if (activeGroup === '⭐ 收藏' && !favorites.has(ch.url)) return false;
            if (activeGroup !== '全部' && activeGroup !== '⭐ 收藏' && (ch.group || '未分类') !== activeGroup) return false;
            if (q && !ch.name.toLowerCase().includes(q) && !(ch.group || '').toLowerCase().includes(q)) return false;
            return true;
        });

        if (countEl) countEl.textContent = `${filteredChannels.length} 个频道`;

        if (filteredChannels.length === 0) {
            container.innerHTML = `<div class="text-center text-gray-500 text-sm py-10">暂无匹配频道</div>`;
            return;
        }

        container.innerHTML = filteredChannels.map((ch, idx) => {
            const isActive = ch.url === currentChannelUrl;
            const isFav = favorites.has(ch.url);
            return `
                <div data-ch-idx="${idx}"
                     class="flex items-center gap-2.5 p-2 rounded-xl cursor-pointer transition-all border ${isActive ? 'bg-cyan-500/20 border-cyan-400/50 text-white' : 'bg-white/5 border-transparent hover:bg-white/10 text-gray-200'}">
                    <div class="w-9 h-9 rounded-lg bg-black/40 flex items-center justify-center flex-shrink-0 overflow-hidden text-xs text-cyan-300 font-bold">
                        ${ch.logo ? `<img src="${escapeHtml(ch.logo)}" alt="" class="w-full h-full object-contain" loading="lazy" onerror="this.remove();">` : 'TV'}
                    </div>
                    <div class="flex-1 min-w-0">
                        <div class="text-sm font-medium truncate">${escapeHtml(ch.name)}</div>
                        <div class="text-[10px] text-gray-400 truncate">${escapeHtml(ch.group || '未分类')}</div>
                    </div>
                    <button type="button" data-fav-url="${escapeHtml(ch.url)}" title="${isFav ? '取消收藏' : '收藏频道'}"
                            class="px-1.5 py-1 text-base leading-none hover:scale-110 transition-transform ${isFav ? 'text-amber-400' : 'text-gray-500 hover:text-amber-300'}">
                        ${isFav ? '★' : '☆'}
                    </button>
                </div>
            `;
        }).join('');

        container.querySelectorAll('[data-ch-idx]').forEach(el => {
            el.onclick = (e) => {
                if (e.target.closest('[data-fav-url]')) return;
                const ch = filteredChannels[parseInt(el.dataset.chIdx, 10)];
                if (ch) playChannel(ch);
            };
        });

        container.querySelectorAll('[data-fav-url]').forEach(btn => {
            btn.onclick = (e) => {
                e.stopPropagation();
                toggleFavoriteChannel(btn.dataset.favUrl);
            };
        });
    }

    function toggleFavoriteChannel(url) {
        if (!url) return;
        if (favorites.has(url)) {
            favorites.delete(url);
        } else {
            favorites.add(url);
        }
        saveFavorites();
        updateCurrentChannelBar();
        renderChannelList();
    }

    function updateCurrentChannelBar() {
        const ch = allChannels.find(c => c.url === currentChannelUrl);
        const nameEl = document.getElementById('liveCurrentName');
        const groupEl = document.getElementById('liveCurrentGroup');
        const favBtn = document.getElementById('liveFavCurrentBtn');
        if (nameEl) nameEl.textContent = ch ? ch.name : '请选择频道';
        if (groupEl) groupEl.textContent = ch ? (ch.group || '直播') : '';
        if (favBtn) {
            const isFav = ch && favorites.has(ch.url);
            favBtn.textContent = isFav ? '★ 已收藏' : '☆ 收藏';
            favBtn.className = `px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${isFav ? 'bg-amber-500/20 border-amber-400/50 text-amber-300' : 'bg-white/5 border-white/15 text-gray-200 hover:bg-white/15'}`;
        }
    }

    function playChannel(ch, hasTriedProxy = false) {
        if (!ch || !ch.url) return;
        currentChannelUrl = ch.url;
        localStorage.setItem(LAST_URL_KEY, ch.url);
        updateCurrentChannelBar();
        renderChannelList();

        const errorEl = document.getElementById('liveError');
        const loadingEl = document.getElementById('liveLoading');
        if (errorEl) errorEl.style.display = 'none';
        if (loadingEl) loadingEl.style.display = 'flex';

        if (art) {
            try { art.destroy(); } catch {}
            art = null;
        }
        if (currentHls) {
            try { currentHls.destroy(); } catch {}
            currentHls = null;
        }

        const targetUrl = hasTriedProxy
            ? null
            : ch.url;

        const startArt = (streamUrl, proxied) => {
            art = new Artplayer({
                container: '#livePlayer',
                url: streamUrl,
                type: 'm3u8',
                title: ch.name,
                volume: 0.8,
                isLive: true,
                autoplay: true,
                pip: true,
                fullscreen: true,
                fullscreenWeb: true,
                playsInline: true,
                setting: true,
                theme: '#22d3ee',
                moreVideoAttr: { crossOrigin: 'anonymous' },
                customType: {
                    m3u8: function (video, url) {
                        if (Hls.isSupported()) {
                            const hls = new Hls({
                                enableWorker: true,
                                lowLatencyMode: true,
                                liveSyncDurationCount: 3,
                                manifestLoadingMaxRetry: 2,
                                fragLoadingMaxRetry: 3
                            });
                            currentHls = hls;
                            let started = false;
                            video.addEventListener('playing', () => {
                                started = true;
                                if (loadingEl) loadingEl.style.display = 'none';
                                if (errorEl) errorEl.style.display = 'none';
                            });
                            hls.loadSource(url);
                            hls.attachMedia(video);
                            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                                video.play().catch(() => {});
                            });
                            hls.on(Hls.Events.ERROR, (ev, data) => {
                                if (data.fatal && !started) {
                                    if (!proxied && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                                        const rawProxy = PROXY_URL + encodeURIComponent(ch.url);
                                        const build = window.ProxyAuth?.addAuthToProxyUrl
                                            ? window.ProxyAuth.addAuthToProxyUrl(rawProxy)
                                            : Promise.resolve(rawProxy);
                                        build.then(pUrl => {
                                            if (art) { try { art.destroy(); } catch {} }
                                            startArt(pUrl, true);
                                        }).catch(() => {
                                            if (loadingEl) loadingEl.style.display = 'none';
                                            if (errorEl) errorEl.style.display = 'flex';
                                        });
                                    } else {
                                        if (loadingEl) loadingEl.style.display = 'none';
                                        if (errorEl) errorEl.style.display = 'flex';
                                    }
                                }
                            });
                        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                            video.src = url;
                            video.addEventListener('loadedmetadata', () => {
                                if (loadingEl) loadingEl.style.display = 'none';
                                video.play().catch(() => {});
                            });
                        }
                    }
                }
            });
        };

        if (targetUrl) {
            startArt(targetUrl, false);
        }
    }

    function switchAdjacentChannel(delta) {
        const list = filteredChannels.length > 0 ? filteredChannels : allChannels;
        if (list.length === 0) return;
        let idx = list.findIndex(c => c.url === currentChannelUrl);
        if (idx < 0) idx = 0;
        const nextIdx = (idx + delta + list.length) % list.length;
        playChannel(list[nextIdx]);
    }

    async function fetchAndParseSubscription(url) {
        const rawProxy = PROXY_URL + encodeURIComponent(url);
        const signed = window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(rawProxy)
            : rawProxy;
        const resp = await fetch(signed);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        return parseM3UPlaylist(text);
    }

    function showImportLiveModal() {
        const old = document.getElementById('importLiveModal');
        if (old) old.remove();

        const modal = document.createElement('div');
        modal.id = 'importLiveModal';
        modal.className = 'fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-[70] p-4';
        modal.innerHTML = `
            <div class="bg-[#0f172a] border border-white/15 rounded-2xl p-6 w-full max-w-xl max-h-[90vh] flex flex-col shadow-2xl">
                <div class="flex items-center justify-between mb-4">
                    <h3 class="text-lg font-bold text-white">导入 M3U / TXT 直播源</h3>
                    <button id="closeLiveModal" class="text-gray-400 hover:text-white text-2xl leading-none">&times;</button>
                </div>
                <p class="text-xs text-gray-400 mb-3">支持标准 <code class="text-cyan-300">.m3u / .m3u8</code> 与 <code class="text-cyan-300">#genre#</code> TXT 格式。全部保存在你的浏览器本地。</p>
                <input id="liveSubNameInput" type="text" placeholder="订阅名称（可选，如：我的直播源）"
                       class="w-full bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs mb-2 focus:outline-none focus:border-cyan-400">
                <div class="flex gap-2 mb-3">
                    <input id="liveSubUrlInput" type="text" placeholder="输入远程 M3U / TXT 订阅 URL (https://...)"
                           class="flex-1 bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs focus:outline-none focus:border-cyan-400 min-w-0">
                    <button id="liveFetchSubBtn" class="px-3.5 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold rounded-lg flex-shrink-0">拉取并导入</button>
                </div>
                <textarea id="liveSubTextArea" rows="5" placeholder="或直接粘贴 M3U / TXT 频道内容..."
                          class="w-full bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs font-mono mb-3 focus:outline-none focus:border-cyan-400"></textarea>
                <div class="flex items-center justify-between mb-4">
                    <button id="liveResetDemoBtn" class="px-3 py-1.5 bg-white/10 hover:bg-white/20 text-gray-300 text-xs rounded-lg">恢复公开示例</button>
                    <div class="flex gap-2">
                        <button id="liveCancelBtn" class="px-4 py-1.5 bg-white/10 hover:bg-white/20 text-gray-200 text-xs rounded-lg">关闭</button>
                        <button id="liveImportTextBtn" class="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg">导入文本</button>
                    </div>
                </div>
                <div class="border-t border-white/10 pt-3">
                    <div class="text-xs text-gray-400 mb-2">已保存订阅（${subscriptions.length}）</div>
                    <div id="liveSubsList" class="space-y-1.5 max-h-32 overflow-y-auto">
                        ${subscriptions.length === 0 ? '<div class="text-xs text-gray-500">暂无订阅</div>' : subscriptions.map((s, idx) => `
                            <div class="flex items-center justify-between gap-2 bg-white/5 px-2.5 py-1.5 rounded-lg text-xs">
                                <div class="min-w-0 flex-1">
                                    <div class="text-white truncate">${escapeHtml(s.name)} (${s.count} 频道)</div>
                                    <div class="text-[10px] text-gray-400 truncate">${escapeHtml(s.url)}</div>
                                </div>
                                <button data-del-sub="${idx}" class="text-red-400 hover:text-red-300 px-1.5">删除</button>
                            </div>
                        `).join('')}
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        const close = () => modal.remove();
        modal.querySelector('#closeLiveModal').onclick = close;
        modal.querySelector('#liveCancelBtn').onclick = close;
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

        modal.querySelector('#liveResetDemoBtn').onclick = () => {
            saveChannels([...DEFAULT_DEMO_CHANNELS]);
            activeGroup = '全部';
            renderGroupTabs();
            renderChannelList();
            if (allChannels[0]) playChannel(allChannels[0]);
            showToast && showToast('已恢复公开示例频道', 'info');
            close();
        };

        modal.querySelectorAll('[data-del-sub]').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.dataset.delSub, 10);
                subscriptions.splice(idx, 1);
                saveSubscriptions();
                showImportLiveModal();
            };
        });

        modal.querySelector('#liveFetchSubBtn').onclick = async () => {
            const url = modal.querySelector('#liveSubUrlInput').value.trim();
            const name = modal.querySelector('#liveSubNameInput').value.trim() || '自定义直播源';
            if (!/^https?:\/\//i.test(url)) {
                showToast && showToast('请输入有效的 http:// 或 https:// 订阅地址', 'warning');
                return;
            }
            try {
                showToast && showToast('正在拉取直播源...', 'info');
                const parsed = await fetchAndParseSubscription(url);
                if (parsed.length === 0) {
                    showToast && showToast('未解析出有效频道，请检查格式', 'warning');
                    return;
                }
                const merged = [...parsed, ...allChannels.filter(c => !parsed.some(p => p.url === c.url))];
                saveChannels(merged);
                subscriptions.unshift({ name, url, count: parsed.length, updatedAt: Date.now() });
                saveSubscriptions();
                activeGroup = '全部';
                renderGroupTabs();
                renderChannelList();
                playChannel(parsed[0]);
                showToast && showToast(`成功导入 ${parsed.length} 个直播频道`, 'success');
                close();
            } catch (err) {
                showToast && showToast(`拉取失败：${err.message || err}`, 'error');
            }
        };

        modal.querySelector('#liveImportTextBtn').onclick = () => {
            const raw = modal.querySelector('#liveSubTextArea').value.trim();
            if (!raw) {
                showToast && showToast('请粘贴 M3U 或 TXT 频道列表', 'warning');
                return;
            }
            const parsed = parseM3UPlaylist(raw);
            if (parsed.length === 0) {
                showToast && showToast('未解析出有效频道，请检查格式', 'warning');
                return;
            }
            const merged = [...parsed, ...allChannels.filter(c => !parsed.some(p => p.url === c.url))];
            saveChannels(merged);
            activeGroup = '全部';
            renderGroupTabs();
            renderChannelList();
            playChannel(parsed[0]);
            showToast && showToast(`成功导入 ${parsed.length} 个直播频道`, 'success');
            close();
        };
    }

    function initLivePage() {
        loadState();
        renderGroupTabs();
        renderChannelList();
        updateCurrentChannelBar();

        const searchInput = document.getElementById('liveSearchInput');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                searchTerm = searchInput.value;
                renderChannelList();
            });
        }

        const prevBtn = document.getElementById('livePrevBtn');
        const nextBtn = document.getElementById('liveNextBtn');
        const favBtn = document.getElementById('liveFavCurrentBtn');
        const importBtn = document.getElementById('liveImportBtn');

        if (prevBtn) prevBtn.onclick = () => switchAdjacentChannel(-1);
        if (nextBtn) nextBtn.onclick = () => switchAdjacentChannel(1);
        if (favBtn) favBtn.onclick = () => toggleFavoriteChannel(currentChannelUrl);
        if (importBtn) importBtn.onclick = showImportLiveModal;

        document.addEventListener('keydown', (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
            if (e.key === 'ArrowUp') { e.preventDefault(); switchAdjacentChannel(-1); }
            if (e.key === 'ArrowDown') { e.preventDefault(); switchAdjacentChannel(1); }
        });

        const initial = allChannels.find(c => c.url === currentChannelUrl) || allChannels[0];
        if (initial) {
            playChannel(initial);
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        if (typeof isPasswordVerified === 'function' && !isPasswordVerified()) {
            return;
        }
        initLivePage();
    });
    document.addEventListener('passwordVerified', initLivePage);
    window.showImportLiveModal = showImportLiveModal;
})();
