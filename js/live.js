// js/live.js
// LibreTV 电视直播 / IPTV 模块（内置精选官方公开流、iptv-org 一键订阅、分组筛选、频道收藏、换台、超时与代理回退）

(function () {
    const SUBS_KEY = 'iptvSubscriptions';
    const FAVS_KEY = 'iptvFavorites';
    const CHANNELS_KEY = 'iptvCachedChannels';
    const LAST_URL_KEY = 'iptvLastChannelUrl';
    const CATALOG_VERSION_KEY = 'iptvDefaultCatalogVersion';
    const CATALOG_VERSION = '20261226v4';
    const LOAD_TIMEOUT_MS = 10000;

    // 旧版 3 条演示测试流（用于老用户自动升级迁移）
    const LEGACY_DEMO_URLS = new Set([
        'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
        'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8',
        'https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8'
    ]);

    // 内置 17 条实测可用、HTTPS 且支持 CORS 的官方/公开免费直播频道
    const DEFAULT_LIVE_CHANNELS = [
        // 华语频道 (9)
        { name: 'CCTV-4 中文国际', group: '华语频道', logo: '', url: 'https://h5cul1yar48um3t.wcetv.com/hls/cctv4.m3u8' },
        { name: '浙江国际频道 (1080P)', group: '华语频道', logo: '', url: 'https://ali-m-l.cztv.com/channels/lantian/channel10/1080p.m3u8' },
        { name: '广东卫视国际', group: '华语频道', logo: '', url: 'https://h5cul1yar48um3t.wcetv.com/hls/gdtv.m3u8' },
        { name: '贵州卫视 (4K)', group: '华语频道', logo: '', url: 'https://gc6b9g2jvpee.gzstv.com/live/20261203zbtest_4K.m3u8' },
        { name: '湖南经视', group: '华语频道', logo: '', url: 'https://p8.vzan.com/slowlive/415983998730568937/live.m3u8' },
        { name: '内蒙古卫视', group: '华语频道', logo: '', url: 'https://cdn4.skygo.mn/live/disk1/NeigMGL/HLSv3-FTA/NeigMGL.m3u8' },
        { name: '澳门莲花卫视 (720P)', group: '华语频道', logo: '', url: 'https://cdn4.skygo.mn/live/disk1/Lotus/HLSv3-FTA/Lotus.m3u8' },
        { name: '兰州新闻综合 (HD)', group: '华语频道', logo: '', url: 'https://liveplus.lzr.com.cn/xwzh/HD/live.m3u8' },
        { name: '兰州文旅频道 (HD)', group: '华语频道', logo: '', url: 'https://liveplus.lzr.com.cn/wlpd/HD/live.m3u8' },

        // 国际新闻 (5)
        { name: 'CNA 新加坡亚洲新闻台 (1080P)', group: '国际新闻', logo: '', url: 'https://d2e1asnsl7br7b.cloudfront.net/7782e205e72f43aeb4a48ec97f66ebbe/index.m3u8' },
        { name: 'Bloomberg 彭博亚太财经', group: '国际新闻', logo: '', url: 'https://www.bloomberg.com/media-manifest/streams/asia.m3u8' },
        { name: 'DW 德国之声 (英语)', group: '国际新闻', logo: '', url: 'https://dwamdstream102.akamaized.net/hls/live/2015525/dwstream102/master.m3u8' },
        { name: 'France 24 法兰西24 (英语)', group: '国际新闻', logo: '', url: 'https://live.france24.com/hls/live/2037218/F24_EN_HI_HLS/master_5000.m3u8' },
        { name: 'Arirang 韩国阿里郎TV', group: '国际新闻', logo: '', url: 'https://amdlive-ch01-ctnd-com.akamaized.net/arirang_1ch/smil:arirang_1ch.smil/playlist.m3u8' },

        // 影视纪实与少儿 (3)
        { name: 'KCM 亚洲影剧 (1080P)', group: '影视纪实与少儿', logo: '', url: 'https://cdn-apse1-prod.tsv2.amagi.tv/linear/amg02159-kcglobalmediasi-kcm-asia-hls-sooka-sooka/playlist.m3u8' },
        { name: 'Love Nature 自然纪录片 (1080P)', group: '影视纪实与少儿', logo: '', url: 'https://mumbai-edge.smartplaytv.in/LoveNature/index.m3u8' },
        { name: 'BabyFirst 宝宝启蒙 (720P)', group: '影视纪实与少儿', logo: '', url: 'https://cdn.fast.jwp.services/v1/channel/1_jB6940Ei_TvhvIHDL/manifest.m3u8' }
    ];

    // 官方公开推荐源（iptv-org，支持 CORS 直连）
    const PRESET_PUBLIC_PLAYLISTS = [
        { name: '🇨🇳 全部华语频道', url: 'https://iptv-org.github.io/iptv/languages/zho.m3u' },
        { name: '📺 中国大陆', url: 'https://iptv-org.github.io/iptv/countries/cn.m3u' },
        { name: '🇭🇰 香港地区', url: 'https://iptv-org.github.io/iptv/countries/hk.m3u' },
        { name: '🇹🇼 台湾地区', url: 'https://iptv-org.github.io/iptv/countries/tw.m3u' },
        { name: '🇸🇬 新加坡', url: 'https://iptv-org.github.io/iptv/countries/sg.m3u' },
        { name: '🌍 国际新闻', url: 'https://iptv-org.github.io/iptv/categories/news.m3u' },
        { name: '🎬 纪录片', url: 'https://iptv-org.github.io/iptv/categories/documentary.m3u' }
    ];

    function parseM3UPlaylist(text, options = {}) {
        const httpsOnly = Boolean(options.httpsOnly);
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
            if (httpsOnly && !/^https:\/\//i.test(cleanUrl)) return;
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

    // 导出解析器与内置列表供 Node 单元测试使用
    window.LiveTVParser = {
        parseM3UPlaylist,
        DEFAULT_DEMO_CHANNELS: DEFAULT_LIVE_CHANNELS,
        DEFAULT_LIVE_CHANNELS,
        PRESET_PUBLIC_PLAYLISTS
    };

    if (typeof document === 'undefined') return;

    let initialized = false;
    let searchDebounceTimer = null;
    let allChannels = [];
    let filteredChannels = [];
    let activeGroup = '全部';
    let searchTerm = '';
    let currentChannelUrl = '';
    let currentPlayProxied = false;
    let art = null;
    let currentHls = null;
    let subscriptions = [];
    let favorites = new Set();
    let playToken = 0;
    let loadTimeoutId = null;
    let mutedAutoplayToastShown = false;

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function clearLoadTimeout() {
        if (loadTimeoutId) {
            clearTimeout(loadTimeoutId);
            loadTimeoutId = null;
        }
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

        let cached = [];
        try {
            const parsed = JSON.parse(localStorage.getItem(CHANNELS_KEY) || '[]');
            if (Array.isArray(parsed)) cached = parsed;
        } catch {
            cached = [];
        }

        const isOnlyLegacyDemo =
            cached.length > 0 &&
            subscriptions.length === 0 &&
            cached.every(c => c && LEGACY_DEMO_URLS.has(c.url));

        if (cached.length === 0 || isOnlyLegacyDemo) {
            allChannels = [...DEFAULT_LIVE_CHANNELS];
            try {
                localStorage.setItem(CHANNELS_KEY, JSON.stringify(allChannels));
                localStorage.setItem(CATALOG_VERSION_KEY, CATALOG_VERSION);
            } catch {}
        } else {
            allChannels = cached;
        }

        const lastUrl = localStorage.getItem(LAST_URL_KEY) || '';
        if (!lastUrl || (isOnlyLegacyDemo && LEGACY_DEMO_URLS.has(lastUrl))) {
            currentChannelUrl = allChannels[0]?.url || '';
        } else {
            currentChannelUrl = allChannels.some(c => c.url === lastUrl)
                ? lastUrl
                : (allChannels[0]?.url || '');
        }
    }

    function saveChannels(channels) {
        allChannels = channels.length > 0 ? channels : [...DEFAULT_LIVE_CHANNELS];
        try {
            localStorage.setItem(CHANNELS_KEY, JSON.stringify(allChannels.slice(0, 1500)));
            localStorage.setItem(CATALOG_VERSION_KEY, CATALOG_VERSION);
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
                <div data-ch-idx="${idx}" data-ch-url="${escapeHtml(ch.url)}"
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
    }

    function updateActiveChannelHighlight(prevUrl, nextUrl) {
        const container = document.getElementById('liveChannelList');
        if (!container) return;
        const rows = container.querySelectorAll('[data-ch-url]');
        for (const el of rows) {
            const rowUrl = el.dataset.chUrl;
            if (rowUrl === prevUrl && prevUrl !== nextUrl) {
                el.className = 'flex items-center gap-2.5 p-2 rounded-xl cursor-pointer transition-all border bg-white/5 border-transparent hover:bg-white/10 text-gray-200';
            } else if (rowUrl === nextUrl) {
                el.className = 'flex items-center gap-2.5 p-2 rounded-xl cursor-pointer transition-all border bg-cyan-500/20 border-cyan-400/50 text-white';
            }
        }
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
        if (groupEl) {
            const baseGroup = ch ? (ch.group || '直播') : '';
            groupEl.textContent = ch
                ? (currentPlayProxied ? `${baseGroup} · 代理加速` : baseGroup)
                : '';
        }
        if (favBtn) {
            const isFav = ch && favorites.has(ch.url);
            favBtn.textContent = isFav ? '★ 已收藏' : '☆ 收藏';
            favBtn.className = `px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${isFav ? 'bg-amber-500/20 border-amber-400/50 text-amber-300' : 'bg-white/5 border-white/15 text-gray-200 hover:bg-white/15'}`;
        }
    }

    function destroyPlayerInstances() {
        if (currentHls) {
            try { currentHls.destroy(); } catch {}
            currentHls = null;
        }
        if (art) {
            try { art.destroy(); } catch {}
            art = null;
        }
    }

    function playChannel(ch, forceProxy = false) {
        if (!ch || !ch.url) return;
        const myToken = ++playToken;
        clearLoadTimeout();
        const prevUrl = currentChannelUrl;
        currentChannelUrl = ch.url;
        currentPlayProxied = Boolean(forceProxy);
        localStorage.setItem(LAST_URL_KEY, ch.url);
        updateCurrentChannelBar();
        updateActiveChannelHighlight(prevUrl, ch.url);

        const errorEl = document.getElementById('liveError');
        const loadingEl = document.getElementById('liveLoading');
        const hideLoading = () => {
            if (myToken !== playToken) return;
            clearLoadTimeout();
            if (loadingEl) loadingEl.style.display = 'none';
        };
        const showError = () => {
            if (myToken !== playToken) return;
            clearLoadTimeout();
            if (loadingEl) loadingEl.style.display = 'none';
            if (errorEl) errorEl.style.display = 'flex';
        };

        if (errorEl) errorEl.style.display = 'none';
        if (loadingEl) loadingEl.style.display = 'flex';
        destroyPlayerInstances();

        const tryFallbackProxy = () => {
            if (myToken !== playToken || currentPlayProxied) {
                showError();
                return;
            }
            currentPlayProxied = true;
            updateCurrentChannelBar();
            const rawProxy = PROXY_URL + encodeURIComponent(ch.url);
            const build = window.ProxyAuth?.addAuthToProxyUrl
                ? window.ProxyAuth.addAuthToProxyUrl(rawProxy)
                : Promise.resolve(rawProxy);
            build.then(pUrl => {
                if (myToken !== playToken) return;
                destroyPlayerInstances();
                startArt(pUrl, true);
            }).catch(() => {
                showError();
            });
        };

        const attemptAutoplay = (video) => {
            if (!video || myToken !== playToken) return;
            const p = video.play();
            if (p && typeof p.catch === 'function') {
                p.catch(() => {
                    if (myToken !== playToken) return;
                    // 浏览器拦截有声自动播放时，先静音自动起播，避免黑屏卡在加载遮罩
                    video.muted = true;
                    const p2 = video.play();
                    if (p2 && typeof p2.then === 'function') {
                        p2.then(() => {
                            if (myToken !== playToken) return;
                            hideLoading();
                            if (!mutedAutoplayToastShown && typeof showToast === 'function') {
                                mutedAutoplayToastShown = true;
                                showToast('已静音自动起播，点击音量图标开启声音', 'info');
                            }
                        }).catch(() => {
                            // 即使静音播放也被拦截，也要移除加载遮罩让用户直接点击播放按钮
                            hideLoading();
                        });
                    } else {
                        hideLoading();
                    }
                });
            }
        };

        const armTimeout = (proxied) => {
            clearLoadTimeout();
            loadTimeoutId = setTimeout(() => {
                if (myToken !== playToken) return;
                if (!proxied) {
                    tryFallbackProxy();
                } else {
                    showError();
                }
            }, LOAD_TIMEOUT_MS);
        };

        const startArt = (streamUrl, proxied) => {
            if (myToken !== playToken) return;
            armTimeout(proxied);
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
                        if (myToken !== playToken) return;
                        let started = false;
                        const markReady = () => {
                            if (myToken !== playToken) return;
                            started = true;
                            hideLoading();
                            if (errorEl) errorEl.style.display = 'none';
                        };

                        video.addEventListener('playing', markReady);
                        video.addEventListener('canplay', markReady);
                        video.addEventListener('loadeddata', markReady);

                        if (typeof Hls !== 'undefined' && Hls.isSupported()) {
                            const hls = new Hls({
                                enableWorker: true,
                                lowLatencyMode: true,
                                liveSyncDurationCount: 3,
                                manifestLoadingMaxRetry: 2,
                                fragLoadingMaxRetry: 3
                            });
                            currentHls = hls;
                            let midNetRetries = 0;
                            let midMediaRetries = 0;
                            let reconnectScheduled = false;
                            hls.loadSource(url);
                            hls.attachMedia(video);
                            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                                if (myToken !== playToken) return;
                                attemptAutoplay(video);
                            });
                            hls.on(Hls.Events.FRAG_LOADED, () => {
                                if (myToken !== playToken) return;
                                midNetRetries = 0;
                                midMediaRetries = 0;
                            });
                            hls.on(Hls.Events.ERROR, (ev, data) => {
                                if (myToken !== playToken || !data || !data.fatal) return;
                                if (!started) {
                                    if (!proxied && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                                        tryFallbackProxy();
                                    } else {
                                        showError();
                                    }
                                    return;
                                }
                                // 直播中途断流自动恢复与重连
                                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && midNetRetries < 2) {
                                    midNetRetries++;
                                    hls.startLoad();
                                    return;
                                }
                                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && midMediaRetries < 2) {
                                    midMediaRetries++;
                                    hls.recoverMediaError();
                                    return;
                                }
                                if (!reconnectScheduled) {
                                    reconnectScheduled = true;
                                    setTimeout(() => {
                                        if (myToken === playToken) {
                                            playChannel(ch, proxied);
                                        }
                                    }, 1200);
                                    return;
                                }
                                showError();
                            });
                        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                            video.src = url;
                            video.addEventListener('loadedmetadata', () => {
                                if (myToken !== playToken) return;
                                hideLoading();
                                attemptAutoplay(video);
                            });
                            video.addEventListener('error', () => {
                                if (myToken !== playToken || started) return;
                                if (!proxied) tryFallbackProxy();
                                else showError();
                            });
                        } else {
                            showError();
                        }
                    }
                }
            });
        };

        if (forceProxy) {
            currentPlayProxied = false;
            tryFallbackProxy();
        } else {
            startArt(ch.url, false);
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

    async function fetchAndParseSubscription(url, options = {}) {
        const httpsOnly = options.httpsOnly !== undefined
            ? Boolean(options.httpsOnly)
            : (typeof location !== 'undefined' && location.protocol === 'https:');

        let text = '';
        // 优先直连（iptv-org 等公开源均支持 CORS: *），失败后再走站内代理回退
        try {
            const resp = await fetch(url, { cache: 'no-store' });
            if (resp.ok) {
                text = await resp.text();
            } else {
                throw new Error(`HTTP ${resp.status}`);
            }
        } catch {
            const rawProxy = PROXY_URL + encodeURIComponent(url);
            const signed = window.ProxyAuth?.addAuthToProxyUrl
                ? await window.ProxyAuth.addAuthToProxyUrl(rawProxy)
                : rawProxy;
            const resp = await fetch(signed);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            text = await resp.text();
        }

        return parseM3UPlaylist(text, { httpsOnly });
    }

    function mergeImportedChannels(parsed) {
        const seen = new Set(parsed.map(p => p.url));
        return [...parsed, ...allChannels.filter(c => !seen.has(c.url))];
    }

    function showImportLiveModal() {
        const old = document.getElementById('importLiveModal');
        if (old) old.remove();

        const defaultHttpsOnly = (typeof location === 'undefined') ? true : (location.protocol === 'https:' || true);

        const modal = document.createElement('div');
        modal.id = 'importLiveModal';
        modal.className = 'fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-[70] p-4';
        modal.innerHTML = `
            <div class="bg-[#0f172a] border border-white/15 rounded-2xl p-6 w-full max-w-xl max-h-[90vh] flex flex-col shadow-2xl overflow-y-auto">
                <div class="flex items-center justify-between mb-3">
                    <h3 class="text-lg font-bold text-white">导入 M3U / TXT 直播源</h3>
                    <button id="closeLiveModal" class="text-gray-400 hover:text-white text-2xl leading-none">&times;</button>
                </div>

                <!-- 一键导入官方公开推荐源 (iptv-org) -->
                <div class="mb-4 p-3 rounded-xl bg-white/5 border border-white/10">
                    <div class="flex items-center justify-between gap-2 mb-2">
                        <span class="text-xs font-semibold text-cyan-300">一键导入公开推荐源 (IPTV-org)</span>
                        <label class="flex items-center gap-1.5 text-[11px] text-gray-300 cursor-pointer select-none">
                            <input id="liveHttpsOnlyToggle" type="checkbox" ${defaultHttpsOnly ? 'checked' : ''} class="accent-cyan-500">
                            <span>仅保留 HTTPS 频道</span>
                        </label>
                    </div>
                    <div class="flex flex-wrap gap-1.5">
                        ${PRESET_PUBLIC_PLAYLISTS.map((p, idx) => `
                            <button type="button" data-preset-idx="${idx}"
                                    class="px-2.5 py-1 rounded-full text-xs bg-white/10 hover:bg-cyan-500 hover:text-black text-gray-200 border border-white/10 transition-all">
                                ${escapeHtml(p.name)}
                            </button>
                        `).join('')}
                    </div>
                </div>

                <p class="text-xs text-gray-400 mb-2">支持标准 <code class="text-cyan-300">.m3u / .m3u8</code> 与 <code class="text-cyan-300">#genre#</code> TXT 格式。全部保存在你的浏览器本地。</p>
                <input id="liveSubNameInput" type="text" placeholder="订阅名称（可选，如：我的直播源）"
                       class="w-full bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs mb-2 focus:outline-none focus:border-cyan-400">
                <div class="flex gap-2 mb-3">
                    <input id="liveSubUrlInput" type="text" placeholder="输入远程 M3U / TXT 订阅 URL (https://...)"
                           class="flex-1 bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs focus:outline-none focus:border-cyan-400 min-w-0">
                    <button id="liveFetchSubBtn" class="px-3.5 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold rounded-lg flex-shrink-0">拉取并导入</button>
                </div>
                <textarea id="liveSubTextArea" rows="4" placeholder="或直接粘贴 M3U / TXT 频道内容..."
                          class="w-full bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs font-mono mb-3 focus:outline-none focus:border-cyan-400"></textarea>
                <div class="flex items-center justify-between mb-4">
                    <button id="liveResetDemoBtn" class="px-3 py-1.5 bg-white/10 hover:bg-white/20 text-gray-300 text-xs rounded-lg">恢复内置精选频道</button>
                    <div class="flex gap-2">
                        <button id="liveCancelBtn" class="px-4 py-1.5 bg-white/10 hover:bg-white/20 text-gray-200 text-xs rounded-lg">关闭</button>
                        <button id="liveImportTextBtn" class="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg">导入文本</button>
                    </div>
                </div>
                <div class="border-t border-white/10 pt-3">
                    <div class="text-xs text-gray-400 mb-2">已保存订阅（${subscriptions.length}）</div>
                    <div id="liveSubsList" class="space-y-1.5 max-h-36 overflow-y-auto">
                        ${subscriptions.length === 0 ? '<div class="text-xs text-gray-500">暂无订阅</div>' : subscriptions.map((s, idx) => `
                            <div class="flex items-center justify-between gap-2 bg-white/5 px-2.5 py-1.5 rounded-lg text-xs">
                                <div class="min-w-0 flex-1">
                                    <div class="text-white truncate">${escapeHtml(s.name)} (${s.count} 频道)</div>
                                    <div class="text-[10px] text-gray-400 truncate">${escapeHtml(s.url)}</div>
                                </div>
                                <div class="flex items-center gap-2 flex-shrink-0">
                                    <button data-refresh-sub="${idx}" class="text-cyan-400 hover:text-cyan-300 px-1">刷新</button>
                                    <button data-del-sub="${idx}" class="text-red-400 hover:text-red-300 px-1">删除</button>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        const close = () => modal.remove();
        const getHttpsOnly = () => Boolean(modal.querySelector('#liveHttpsOnlyToggle')?.checked);

        const importRemoteSubscription = async (url, name, existingIdx = -1) => {
            if (!/^https?:\/\//i.test(url)) {
                showToast && showToast('请输入有效的 http:// 或 https:// 订阅地址', 'warning');
                return;
            }
            try {
                showToast && showToast(`正在拉取「${name}」...`, 'info');
                const parsed = await fetchAndParseSubscription(url, { httpsOnly: getHttpsOnly() });
                if (parsed.length === 0) {
                    showToast && showToast('未解析出有效频道，可取消勾选“仅保留 HTTPS 频道”后重试', 'warning');
                    return;
                }
                const merged = mergeImportedChannels(parsed);
                saveChannels(merged);
                if (existingIdx >= 0 && subscriptions[existingIdx]) {
                    subscriptions[existingIdx] = { ...subscriptions[existingIdx], count: parsed.length, updatedAt: Date.now() };
                } else {
                    const dupIdx = subscriptions.findIndex(s => s.url === url);
                    if (dupIdx >= 0) {
                        subscriptions[dupIdx] = { ...subscriptions[dupIdx], name, count: parsed.length, updatedAt: Date.now() };
                    } else {
                        subscriptions.unshift({ name, url, count: parsed.length, updatedAt: Date.now() });
                    }
                }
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

        modal.querySelector('#closeLiveModal').onclick = close;
        modal.querySelector('#liveCancelBtn').onclick = close;
        modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

        modal.querySelectorAll('[data-preset-idx]').forEach(btn => {
            btn.onclick = () => {
                const preset = PRESET_PUBLIC_PLAYLISTS[parseInt(btn.dataset.presetIdx, 10)];
                if (preset) importRemoteSubscription(preset.url, preset.name);
            };
        });

        modal.querySelector('#liveResetDemoBtn').onclick = () => {
            saveChannels([...DEFAULT_LIVE_CHANNELS]);
            activeGroup = '全部';
            renderGroupTabs();
            renderChannelList();
            if (allChannels[0]) playChannel(allChannels[0]);
            showToast && showToast(`已恢复 ${DEFAULT_LIVE_CHANNELS.length} 个内置精选频道`, 'info');
            close();
        };

        modal.querySelectorAll('[data-refresh-sub]').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.dataset.refreshSub, 10);
                const sub = subscriptions[idx];
                if (sub) importRemoteSubscription(sub.url, sub.name, idx);
            };
        });

        modal.querySelectorAll('[data-del-sub]').forEach(btn => {
            btn.onclick = () => {
                const idx = parseInt(btn.dataset.delSub, 10);
                subscriptions.splice(idx, 1);
                saveSubscriptions();
                showImportLiveModal();
            };
        });

        modal.querySelector('#liveFetchSubBtn').onclick = () => {
            const url = modal.querySelector('#liveSubUrlInput').value.trim();
            const name = modal.querySelector('#liveSubNameInput').value.trim() || '自定义直播源';
            importRemoteSubscription(url, name);
        };

        modal.querySelector('#liveImportTextBtn').onclick = () => {
            const raw = modal.querySelector('#liveSubTextArea').value.trim();
            if (!raw) {
                showToast && showToast('请粘贴 M3U 或 TXT 频道列表', 'warning');
                return;
            }
            const parsed = parseM3UPlaylist(raw, { httpsOnly: getHttpsOnly() });
            if (parsed.length === 0) {
                showToast && showToast('未解析出有效频道，请检查格式或取消仅 HTTPS 限制', 'warning');
                return;
            }
            const merged = mergeImportedChannels(parsed);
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
        if (initialized) return;
        initialized = true;
        loadState();
        renderGroupTabs();
        renderChannelList();
        updateCurrentChannelBar();

        const channelListEl = document.getElementById('liveChannelList');
        if (channelListEl) {
            channelListEl.addEventListener('click', (e) => {
                const favBtn = e.target.closest('[data-fav-url]');
                if (favBtn) {
                    e.stopPropagation();
                    toggleFavoriteChannel(favBtn.dataset.favUrl);
                    return;
                }
                const row = e.target.closest('[data-ch-idx]');
                if (row) {
                    const ch = filteredChannels[parseInt(row.dataset.chIdx, 10)];
                    if (ch) playChannel(ch);
                }
            });
        }

        const searchInput = document.getElementById('liveSearchInput');
        if (searchInput) {
            searchInput.addEventListener('input', () => {
                if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
                searchDebounceTimer = setTimeout(() => {
                    searchTerm = searchInput.value;
                    renderChannelList();
                }, 150);
            });
        }

        const prevBtn = document.getElementById('livePrevBtn');
        const nextBtn = document.getElementById('liveNextBtn');
        const favBtn = document.getElementById('liveFavCurrentBtn');
        const importBtn = document.getElementById('liveImportBtn');
        const retryBtn = document.getElementById('liveRetryBtn');
        const errorNextBtn = document.getElementById('liveErrorNextBtn');

        if (prevBtn) prevBtn.onclick = () => switchAdjacentChannel(-1);
        if (nextBtn) nextBtn.onclick = () => switchAdjacentChannel(1);
        if (favBtn) favBtn.onclick = () => toggleFavoriteChannel(currentChannelUrl);
        if (importBtn) importBtn.onclick = showImportLiveModal;
        if (retryBtn) {
            retryBtn.onclick = () => {
                const ch = allChannels.find(c => c.url === currentChannelUrl);
                if (ch) playChannel(ch, false);
            };
        }
        if (errorNextBtn) errorNextBtn.onclick = () => switchAdjacentChannel(1);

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
