// 豆瓣热门电影电视剧推荐功能

// 豆瓣标签列表 - 修改为默认标签
let defaultMovieTags = ['热门', '最新', '经典', '豆瓣高分', '科幻', '动作', '喜剧', '悬疑', '爱情', '恐怖', '冷门佳片', '华语', '欧美', '韩国', '日本', '治愈'];
let defaultTvTags = ['热门', '美剧', '英剧', '韩剧', '日剧', '国产剧', '港剧', '日本动画', '综艺', '纪录片'];
const DOUBAN_MOVIE_GENRE_TAGS = new Set(['科幻', '动作', '喜剧', '爱情', '悬疑', '恐怖', '动画', '犯罪', '惊悚', '战争', '奇幻', '冒险', '剧情', '纪录片']);

// 用户标签列表 - 存储用户实际使用的标签（包含保留的系统标签和用户添加的自定义标签）
let movieTags = [];
let tvTags = [];

// 加载用户标签
function loadUserTags() {
    try {
        // 尝试从本地存储加载用户保存的标签
        const savedMovieTags = localStorage.getItem('userMovieTags');
        const savedTvTags = localStorage.getItem('userTvTags');
        
        // 如果本地存储中有标签数据，则使用它（过滤已移除的误分类电影标签 日综）
        if (savedMovieTags) {
            const parsed = JSON.parse(savedMovieTags);
            movieTags = Array.isArray(parsed) ? parsed.filter(t => t !== '日综') : [...defaultMovieTags];
        } else {
            // 否则使用默认标签
            movieTags = [...defaultMovieTags];
        }
        
        if (savedTvTags) {
            tvTags = JSON.parse(savedTvTags);
        } else {
            // 否则使用默认标签
            tvTags = [...defaultTvTags];
        }
    } catch (e) {
        console.error('加载标签失败：', e);
        // 初始化为默认值，防止错误
        movieTags = [...defaultMovieTags];
        tvTags = [...defaultTvTags];
    }
}

// 保存用户标签
function saveUserTags() {
    try {
        localStorage.setItem('userMovieTags', JSON.stringify(movieTags));
        localStorage.setItem('userTvTags', JSON.stringify(tvTags));
    } catch (e) {
        console.error('保存标签失败：', e);
        showToast('保存标签失败', 'error');
    }
}

let doubanMovieTvCurrentSwitch = 'movie';
let doubanChannel = 'movie'; // 'movie' | 'tv' | 'variety' | 'anime' | 'doc'
let doubanCurrentTag = '热门';
let doubanFilterGenre = '';
let doubanFilterCountry = '';
let doubanFilterYear = '';
let doubanFilterSort = 'U';
let doubanPageStart = 0;
const doubanPageSize = 16; // 默认快捷推荐条数
let doubanLoadedItems = [];
let doubanLoadedIds = new Set();
let doubanHasMore = true;
let doubanIsLoading = false;
let doubanAbortController = null;
let doubanLoadSeq = 0;

const CHANNEL_TAG_MAP = {
    movie: '电影',
    tv: '电视剧',
    variety: '综艺',
    anime: '动漫',
    doc: '纪录片'
};

const GENRE_OPTIONS = [
    '', '科幻', '动作', '喜剧', '爱情', '悬疑', '恐怖', '剧情',
    '犯罪', '奇幻', '冒险', '惊悚', '战争', '动画', '纪录片'
];

const COUNTRY_OPTIONS = [
    '', '中国大陆', '美国', '中国香港', '中国台湾',
    '日本', '韩国', '英国', '法国', '印度'
];

const YEAR_OPTIONS = [
    { label: '全部', value: '' },
    { label: '2026', value: '2026,2026' },
    { label: '2025', value: '2025,2025' },
    { label: '2024', value: '2024,2024' },
    { label: '2023', value: '2023,2023' },
    { label: '2022', value: '2022,2022' },
    { label: '2020-2021', value: '2020,2021' },
    { label: '2010年代', value: '2010,2019' },
    { label: '更早', value: '1900,2009' }
];

const SORT_OPTIONS = [
    { label: '近期热门', value: 'U' },
    { label: '评分最高', value: 'S' },
    { label: '最新上映', value: 'R' },
    { label: '标记最多', value: 'T' }
];

function isMultiFilterActive() {
    return (doubanChannel !== 'movie' && doubanChannel !== 'tv') ||
        Boolean(doubanFilterGenre) ||
        Boolean(doubanFilterCountry) ||
        Boolean(doubanFilterYear) ||
        doubanFilterSort !== 'U';
}

function buildDoubanMultiFilterUrl({ channel, genre, country, yearRange, sort, pageStart }) {
    const channelTag = CHANNEL_TAG_MAP[channel] || '电影';
    let url = `https://movie.douban.com/j/new_search_subjects?sort=${encodeURIComponent(sort || 'U')}&range=0,10&tags=${encodeURIComponent(channelTag)}&start=${Math.max(0, pageStart || 0)}`;
    if (genre) url += `&genres=${encodeURIComponent(genre)}`;
    if (country) url += `&countries=${encodeURIComponent(country)}`;
    if (yearRange) url += `&year_range=${encodeURIComponent(yearRange)}`;
    return url;
}

function updateChannelTabsUI() {
    const bar = document.getElementById('doubanChannelBar');
    if (!bar) return;
    bar.querySelectorAll('[data-channel]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.channel === doubanChannel);
    });
}

function renderFilterPanel() {
    const genreRow = document.getElementById('doubanGenreRow');
    const countryRow = document.getElementById('doubanCountryRow');
    const yearRow = document.getElementById('doubanYearRow');
    const sortRow = document.getElementById('doubanSortRow');
    const resetBtn = document.getElementById('doubanFilterResetBtn');

    if (genreRow) {
        genreRow.innerHTML = GENRE_OPTIONS.map(g => `
            <button type="button" data-genre="${escapeDoubanHtml(g)}" class="filter-pill ${doubanFilterGenre === g ? 'is-active' : ''}">${g ? escapeDoubanHtml(g) : '全部'}</button>
        `).join('');
        genreRow.querySelectorAll('[data-genre]').forEach(btn => {
            btn.onclick = () => {
                doubanFilterGenre = btn.dataset.genre || '';
                doubanPageStart = 0;
                renderFilterPanel();
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
            };
        });
    }

    if (countryRow) {
        countryRow.innerHTML = COUNTRY_OPTIONS.map(c => `
            <button type="button" data-country="${escapeDoubanHtml(c)}" class="filter-pill ${doubanFilterCountry === c ? 'is-active' : ''}">${c ? escapeDoubanHtml(c) : '全部'}</button>
        `).join('');
        countryRow.querySelectorAll('[data-country]').forEach(btn => {
            btn.onclick = () => {
                doubanFilterCountry = btn.dataset.country || '';
                doubanPageStart = 0;
                renderFilterPanel();
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
            };
        });
    }

    if (yearRow) {
        yearRow.innerHTML = YEAR_OPTIONS.map(y => `
            <button type="button" data-year="${escapeDoubanHtml(y.value)}" class="filter-pill ${doubanFilterYear === y.value ? 'is-active' : ''}">${escapeDoubanHtml(y.label)}</button>
        `).join('');
        yearRow.querySelectorAll('[data-year]').forEach(btn => {
            btn.onclick = () => {
                doubanFilterYear = btn.dataset.year || '';
                doubanPageStart = 0;
                renderFilterPanel();
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
            };
        });
    }

    if (sortRow) {
        sortRow.innerHTML = SORT_OPTIONS.map(s => `
            <button type="button" data-sort="${escapeDoubanHtml(s.value)}" class="filter-pill ${doubanFilterSort === s.value ? 'is-active' : ''}">${escapeDoubanHtml(s.label)}</button>
        `).join('');
        sortRow.querySelectorAll('[data-sort]').forEach(btn => {
            btn.onclick = () => {
                doubanFilterSort = btn.dataset.sort || 'U';
                doubanPageStart = 0;
                renderFilterPanel();
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
            };
        });
    }

    if (resetBtn) {
        const hasFilter = Boolean(doubanFilterGenre || doubanFilterCountry || doubanFilterYear || doubanFilterSort !== 'U');
        resetBtn.classList.toggle('hidden', !hasFilter);
    }
}

function updateLoadMoreUI() {
    const summaryEl = document.getElementById('doubanLoadSummary');
    const moreBtn = document.getElementById('doubanLoadMoreBtn');
    const parts = [CHANNEL_TAG_MAP[doubanChannel] || '电影'];
    if (doubanFilterGenre) parts.push(doubanFilterGenre);
    if (doubanFilterCountry) parts.push(doubanFilterCountry);
    if (doubanFilterYear) {
        const matched = YEAR_OPTIONS.find(y => y.value === doubanFilterYear);
        parts.push(matched ? matched.label : doubanFilterYear);
    }
    if (!isMultiFilterActive() && doubanCurrentTag && doubanCurrentTag !== '热门') {
        parts.push(doubanCurrentTag);
    }
    const sortObj = SORT_OPTIONS.find(s => s.value === doubanFilterSort);
    if (sortObj && doubanFilterSort !== 'U') parts.push(sortObj.label);

    if (summaryEl) {
        summaryEl.textContent = `当前：${parts.join(' · ')} · 已加载 ${doubanLoadedItems.length} 部`;
    }
    if (moreBtn) {
        if (doubanIsLoading) {
            moreBtn.disabled = true;
            moreBtn.textContent = '加载中...';
        } else if (!doubanHasMore) {
            moreBtn.disabled = true;
            moreBtn.textContent = '已加载全部';
        } else {
            moreBtn.disabled = false;
            moreBtn.textContent = '查看更多 / 加载更多 ↓';
        }
    }
}

function setupFilterControls() {
    const toggleBtn = document.getElementById('doubanFilterToggleBtn');
    const panel = document.getElementById('doubanFilterPanel');
    const resetBtn = document.getElementById('doubanFilterResetBtn');
    const loadMoreBtn = document.getElementById('doubanLoadMoreBtn');
    const scrollTopBtn = document.getElementById('doubanScrollTopBtn');

    if (toggleBtn && panel) {
        toggleBtn.onclick = () => {
            const isHidden = panel.classList.toggle('hidden');
            toggleBtn.textContent = isHidden ? '筛选 ▸' : '筛选 ▾';
        };
    }

    if (resetBtn) {
        resetBtn.onclick = () => {
            doubanFilterGenre = '';
            doubanFilterCountry = '';
            doubanFilterYear = '';
            doubanFilterSort = 'U';
            doubanCurrentTag = '热门';
            doubanPageStart = 0;
            renderFilterPanel();
            renderDoubanTags();
            renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
        };
    }

    if (loadMoreBtn) {
        loadMoreBtn.onclick = () => {
            if (doubanIsLoading || !doubanHasMore) return;
            renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart, true);
        };
    }

    if (scrollTopBtn) {
        scrollTopBtn.onclick = () => {
            const area = document.getElementById('doubanArea');
            if (area) area.scrollIntoView({ behavior: 'smooth', block: 'start' });
            else window.scrollTo({ top: 0, behavior: 'smooth' });
        };
    }
}

// 初始化豆瓣功能
function initDouban() {
    // 先完成标签、频道与筛选面板初始化，避免重复请求
    loadUserTags();
    renderFilterPanel();
    setupFilterControls();
    renderDoubanMovieTvSwitch();
    updateChannelTabsUI();
    renderDoubanTags();
    setupDoubanRefreshBtn();

    // 设置豆瓣开关的初始状态
    const doubanToggle = document.getElementById('doubanToggle');
    if (doubanToggle) {
        const isEnabled = localStorage.getItem('doubanEnabled') === 'true';
        doubanToggle.checked = isEnabled;
        
        // 设置开关外观
        const toggleBg = doubanToggle.nextElementSibling;
        const toggleDot = toggleBg.nextElementSibling;
        if (isEnabled) {
            toggleBg.classList.add('bg-pink-600');
            toggleDot.classList.add('translate-x-6');
        }
        
        // 添加事件监听
        doubanToggle.addEventListener('change', function(e) {
            const isChecked = e.target.checked;
            localStorage.setItem('doubanEnabled', isChecked);
            window.CloudSync?.markUserConfigUpdated?.('prefs');
            
            // 更新开关外观
            if (isChecked) {
                toggleBg.classList.add('bg-pink-600');
                toggleDot.classList.add('translate-x-6');
            } else {
                toggleBg.classList.remove('bg-pink-600');
                toggleDot.classList.remove('translate-x-6');
            }
            
            // 更新显示状态
            updateDoubanVisibility();
        });
        
        // 初始更新显示状态（仅在需要时触发一次加载）
        updateDoubanVisibility();

        // 滚动到页面顶部
        window.scrollTo(0, 0);
    } else if (localStorage.getItem('doubanEnabled') === 'true') {
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart, false);
    }
}

// 根据设置更新豆瓣区域的显示状态
function updateDoubanVisibility() {
    const doubanArea = document.getElementById('doubanArea');
    const heroArea = document.getElementById('heroBannerArea');
    const quickCats = document.getElementById('homeQuickCategories');
    if (!doubanArea) return;
    
    const isEnabled = localStorage.getItem('doubanEnabled') === 'true';
    const isSearching = document.getElementById('resultsArea') && 
        !document.getElementById('resultsArea').classList.contains('hidden');
    
    // 只有在启用且没有搜索结果显示时才显示豆瓣区域
    if (isEnabled && !isSearching) {
        doubanArea.classList.remove('hidden');
        if (quickCats) quickCats.classList.remove('hidden');
        if (heroArea && heroSlides.length > 0) heroArea.classList.remove('hidden');
        // 如果豆瓣结果为空，重新加载
        if (document.getElementById('douban-results').children.length === 0) {
            renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
        }
    } else {
        doubanArea.classList.add('hidden');
        if (heroArea) heroArea.classList.add('hidden');
        if (quickCats) quickCats.classList.add('hidden');
    }
}

// 精选横幅轮播与快捷分类跳转
let heroSlides = [];
let heroCurrentIndex = 0;
let heroTimer = null;

function escapeDoubanHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function renderHeroBanner(subjects) {
    const heroArea = document.getElementById('heroBannerArea');
    const quickCats = document.getElementById('homeQuickCategories');
    const resultsArea = document.getElementById('resultsArea');
    const isSearching = resultsArea && !resultsArea.classList.contains('hidden');
    if (!heroArea || isSearching || !Array.isArray(subjects) || subjects.length === 0) return;

    heroSlides = subjects.slice(0, 5);
    heroCurrentIndex = 0;
    if (quickCats) quickCats.classList.remove('hidden');
    updateHeroSlide();
    heroArea.classList.remove('hidden');

    if (heroTimer) clearInterval(heroTimer);
    heroTimer = setInterval(() => {
        if (!document.hidden && heroSlides.length > 1 && !heroArea.classList.contains('hidden')) {
            heroCurrentIndex = (heroCurrentIndex + 1) % heroSlides.length;
            updateHeroSlide();
        }
    }, 6000);

    heroArea.onmouseenter = () => { if (heroTimer) { clearInterval(heroTimer); heroTimer = null; } };
    heroArea.onmouseleave = () => {
        if (heroTimer) clearInterval(heroTimer);
        heroTimer = setInterval(() => {
            if (!document.hidden && heroSlides.length > 1 && !heroArea.classList.contains('hidden')) {
                heroCurrentIndex = (heroCurrentIndex + 1) % heroSlides.length;
                updateHeroSlide();
            }
        }, 6000);
    };
}

function updateHeroSlide() {
    const heroArea = document.getElementById('heroBannerArea');
    if (!heroArea || heroSlides.length === 0) return;
    const item = heroSlides[heroCurrentIndex];
    const title = escapeDoubanHtml(item.title || '');
    const jsTitle = title.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const rate = escapeDoubanHtml(item.rate || '热映');
    const cover = item.cover ? (PROXY_URL + encodeURIComponent(item.cover)) : 'image/nomedia.png';
    const typeLabel = doubanMovieTvCurrentSwitch === 'tv' ? '精选剧集' : '精选电影';

    heroArea.innerHTML = `
        <div class="relative rounded-2xl overflow-hidden border border-white/10 shadow-2xl h-52 sm:h-64 bg-[#0b1120]">
            <div class="absolute inset-0 bg-cover bg-center scale-110 blur-xl opacity-45" style="background-image:url('${cover}');"></div>
            <div class="absolute inset-0 bg-gradient-to-r from-[#080c14]/95 via-[#080c14]/70 to-[#080c14]/35"></div>
            <div class="relative z-10 h-full flex items-center justify-between gap-4 px-5 sm:px-8">
                <div class="flex-1 min-w-0">
                    <div class="flex items-center gap-2 mb-2">
                        <span class="text-[11px] px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-400/30">${typeLabel}</span>
                        <span class="text-xs text-amber-400 font-semibold">★ ${rate}</span>
                    </div>
                    <h2 class="text-2xl sm:text-4xl font-bold text-white truncate mb-3 drop-shadow">${title}</h2>
                    <div class="flex items-center gap-3">
                        <button type="button" onclick="fillAndSearchWithDouban('${jsTitle}')"
                                class="px-5 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-500 hover:from-cyan-400 hover:to-blue-400 text-white text-sm font-semibold shadow-lg transition-all">
                            ▶ 立即找源观看
                        </button>
                        <button type="button" onclick="stepHeroSlide(-1)" class="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center text-sm" aria-label="上一部">‹</button>
                        <button type="button" onclick="stepHeroSlide(1)" class="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center text-sm" aria-label="下一部">›</button>
                    </div>
                </div>
                <img src="${cover}" alt="${title}" class="hidden sm:block h-44 sm:h-52 aspect-[2/3] object-cover rounded-xl shadow-2xl border border-white/15 flex-shrink-0"
                     onerror="this.onerror=null; this.src='image/nomedia.png';">
            </div>
            <div class="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5">
                ${heroSlides.map((_, idx) => `
                    <button type="button" onclick="goHeroSlide(${idx})" class="h-1.5 rounded-full transition-all ${idx === heroCurrentIndex ? 'w-6 bg-cyan-400' : 'w-1.5 bg-white/35 hover:bg-white/60'}" aria-label="第${idx + 1}部"></button>
                `).join('')}
            </div>
        </div>
    `;
}

function stepHeroSlide(delta) {
    if (heroSlides.length === 0) return;
    heroCurrentIndex = (heroCurrentIndex + delta + heroSlides.length) % heroSlides.length;
    updateHeroSlide();
}

function goHeroSlide(idx) {
    if (idx < 0 || idx >= heroSlides.length) return;
    heroCurrentIndex = idx;
    updateHeroSlide();
}

function updateQuickCategoryActiveState(type, tag) {
    const quickCats = document.getElementById('homeQuickCategories');
    if (!quickCats) return;
    const activeClasses = ['bg-cyan-500', 'text-black', 'border-cyan-400', 'font-semibold'];
    const inactiveClasses = ['bg-white/10', 'hover:bg-cyan-500', 'hover:text-black', 'text-gray-200', 'border-white/10'];
    quickCats.querySelectorAll('[data-quick-type][data-quick-tag]').forEach(btn => {
        const qt = btn.dataset.quickType;
        const qTag = btn.dataset.quickTag;
        let isMatch = false;
        if (doubanChannel === 'variety' && qTag === '综艺') isMatch = true;
        else if (doubanChannel === 'anime' && qTag === '日本动画') isMatch = true;
        else if (doubanChannel === 'doc' && qTag === '纪录片') isMatch = true;
        else if (doubanChannel === qt && !['综艺', '日本动画', '纪录片'].includes(qTag)) {
            isMatch = (qTag === (doubanFilterGenre || tag));
        } else if (qt === type && qTag === tag && (doubanChannel === 'movie' || doubanChannel === 'tv')) {
            isMatch = true;
        }
        if (isMatch) {
            btn.classList.remove(...inactiveClasses);
            btn.classList.add(...activeClasses);
        } else {
            btn.classList.remove(...activeClasses);
            btn.classList.add(...inactiveClasses);
        }
    });
}

function jumpToDoubanCategory(type, tag) {
    if (!CHANNEL_TAG_MAP[type]) return;
    doubanChannel = type;
    doubanMovieTvCurrentSwitch = (type === 'movie' || type === 'doc') ? 'movie' : 'tv';
    doubanFilterCountry = '';
    doubanFilterYear = '';
    doubanFilterSort = 'U';
    doubanPageStart = 0;

    if (tag === '豆瓣高分') {
        doubanFilterGenre = '';
        doubanFilterSort = 'S';
        doubanCurrentTag = '豆瓣高分';
    } else if (tag === '综艺') {
        doubanChannel = 'variety';
        doubanMovieTvCurrentSwitch = 'tv';
        doubanFilterGenre = '';
        doubanCurrentTag = '热门';
    } else if (tag === '日本动画') {
        doubanChannel = 'anime';
        doubanMovieTvCurrentSwitch = 'tv';
        doubanFilterGenre = '';
        doubanFilterCountry = '日本';
        doubanCurrentTag = '热门';
    } else if (tag === '纪录片') {
        doubanChannel = 'doc';
        doubanMovieTvCurrentSwitch = 'movie';
        doubanFilterGenre = '';
        doubanCurrentTag = '热门';
    } else if (tag && DOUBAN_MOVIE_GENRE_TAGS.has(tag)) {
        doubanFilterGenre = tag;
        doubanCurrentTag = tag;
    } else {
        doubanFilterGenre = '';
        doubanCurrentTag = tag || '热门';
    }

    const area = document.getElementById('doubanArea');
    if (localStorage.getItem('doubanEnabled') !== 'true') {
        localStorage.setItem('doubanEnabled', 'true');
        const doubanToggle = document.getElementById('doubanToggle');
        if (doubanToggle) {
            doubanToggle.checked = true;
            const toggleBg = doubanToggle.nextElementSibling;
            const toggleDot = toggleBg?.nextElementSibling;
            if (toggleBg) toggleBg.classList.add('bg-pink-600');
            if (toggleDot) toggleDot.classList.add('translate-x-6');
        }
    }

    updateChannelTabsUI();
    renderFilterPanel();
    updateQuickCategoryActiveState(type, tag || '热门');
    renderDoubanTags();
    renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
    if (area) {
        area.classList.remove('hidden');
        area.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

window.stepHeroSlide = stepHeroSlide;
window.goHeroSlide = goHeroSlide;
window.jumpToDoubanCategory = jumpToDoubanCategory;

// 只填充搜索框，不执行搜索，让用户自主决定搜索时机
function fillSearchInput(title) {
    if (!title) return;
    
    // 安全处理标题，防止XSS
    const safeTitle = title
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    
    const input = document.getElementById('searchInput');
    if (input) {
        input.value = safeTitle;
        
        // 聚焦搜索框，便于用户立即使用键盘操作
        input.focus();
        
        // 显示一个提示，告知用户点击搜索按钮进行搜索
        showToast('已填充搜索内容，点击搜索按钮开始搜索', 'info');
    }
}

// 填充搜索框并执行搜索
function fillAndSearch(title) {
    if (!title) return;
    
    // 安全处理标题，防止XSS
    const safeTitle = title
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    
    const input = document.getElementById('searchInput');
    if (input) {
        input.value = safeTitle;
        search(); // 使用已有的search函数执行搜索
        
        // 同时更新浏览器URL，使其反映当前的搜索状态
        try {
            // 使用URI编码确保特殊字符能够正确显示
            const encodedQuery = encodeURIComponent(safeTitle);
            // 使用HTML5 History API更新URL，不刷新页面
            window.history.pushState(
                { search: safeTitle }, 
                `搜索: ${safeTitle} - LibreTV`, 
                `/s=${encodedQuery}`
            );
            // 更新页面标题
            document.title = `搜索: ${safeTitle} - LibreTV`;
        } catch (e) {
            console.error('更新浏览器历史失败:', e);
        }
    }
}

// 填充搜索框，确保豆瓣资源API被选中，然后执行搜索
async function fillAndSearchWithDouban(title) {
    if (!title) return;
    
    // 安全处理标题，防止XSS
    const safeTitle = title
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    
    // 仅在用户未选择任何源时，才兜底勾选豆瓣资源API
    if (typeof selectedAPIs !== 'undefined' && selectedAPIs.length === 0) {
        const doubanCheckbox = document.querySelector('input[id="api_dbzy"]');
        if (doubanCheckbox) {
            doubanCheckbox.checked = true;
            if (typeof updateSelectedAPIs === 'function') {
                updateSelectedAPIs();
            } else {
                selectedAPIs.push('dbzy');
                localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
                const countEl = document.getElementById('selectedApiCount');
                if (countEl) {
                    countEl.textContent = selectedAPIs.length;
                }
            }
            showToast('已自动选择豆瓣资源API', 'info');
        }
    }
    
    // 填充搜索框并执行搜索
    const input = document.getElementById('searchInput');
    if (input) {
        input.value = safeTitle;
        await search(); // 使用已有的search函数执行搜索
        
        // 更新浏览器URL，使其反映当前的搜索状态
        try {
            // 使用URI编码确保特殊字符能够正确显示
            const encodedQuery = encodeURIComponent(safeTitle);
            // 使用HTML5 History API更新URL，不刷新页面
            window.history.pushState(
                { search: safeTitle }, 
                `搜索: ${safeTitle} - LibreTV`, 
                `/s=${encodedQuery}`
            );
            // 更新页面标题
            document.title = `搜索: ${safeTitle} - LibreTV`;
        } catch (e) {
            console.error('更新浏览器历史失败:', e);
        }

        if (window.innerWidth <= 768) {
          window.scrollTo({
              top: 0,
              behavior: 'smooth'
          });
        }
    }
}

// 渲染 5 频道切换器（电影 / 电视剧 / 综艺 / 动漫 / 纪录片）
function renderDoubanMovieTvSwitch() {
    const bar = document.getElementById('doubanChannelBar');
    if (!bar) return;

    bar.querySelectorAll('[data-channel]').forEach(btn => {
        btn.addEventListener('click', function () {
            const nextChannel = btn.dataset.channel;
            if (!nextChannel || nextChannel === doubanChannel) return;

            doubanChannel = nextChannel;
            doubanMovieTvCurrentSwitch = (nextChannel === 'movie' || nextChannel === 'doc') ? 'movie' : 'tv';
            doubanCurrentTag = '热门';
            doubanFilterGenre = '';
            doubanPageStart = 0;

            updateChannelTabsUI();
            renderFilterPanel();
            renderDoubanTags();
            setupDoubanRefreshBtn();

            if (localStorage.getItem('doubanEnabled') === 'true') {
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
            }
        });
    });
}

// 渲染豆瓣标签选择器
function renderDoubanTags(tags) {
    const tagContainer = document.getElementById('douban-tags');
    if (!tagContainer) return;
    
    // 确定当前应该使用的标签列表
    const currentTags = doubanMovieTvCurrentSwitch === 'movie' ? movieTags : tvTags;
    
    // 清空标签容器
    tagContainer.innerHTML = '';

    // 先添加标签管理按钮
    const manageBtn = document.createElement('button');
    manageBtn.className = 'py-1.5 px-3.5 rounded text-sm font-medium transition-all duration-300 bg-[#1a1a1a] text-gray-300 hover:bg-pink-700 hover:text-white border border-[#333] hover:border-white';
    manageBtn.innerHTML = '<span class="flex items-center"><svg class="w-3 h-3 mr-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6v6m0 0v6m0-6h6m-6 0H6"></path></svg>管理标签</span>';
    manageBtn.onclick = function() {
        showTagManageModal();
    };
    tagContainer.appendChild(manageBtn);

    // 添加所有标签
    currentTags.forEach(tag => {
        const btn = document.createElement('button');
        
        // 设置样式
        let btnClass = 'py-1.5 px-3.5 rounded text-sm font-medium transition-all duration-300 border ';
        
        // 当前选中的标签使用高亮样式
        if (tag === doubanCurrentTag) {
            btnClass += 'bg-pink-600 text-white shadow-md border-white';
        } else {
            btnClass += 'bg-[#1a1a1a] text-gray-300 hover:bg-pink-700 hover:text-white border-[#333] hover:border-white';
        }
        
        btn.className = btnClass;
        btn.textContent = tag;
        
        btn.onclick = function() {
            const needChannelReset = doubanChannel === 'variety' || doubanChannel === 'anime' || doubanChannel === 'doc';
            if (doubanCurrentTag !== tag || isMultiFilterActive() || needChannelReset) {
                if (needChannelReset) {
                    doubanChannel = doubanMovieTvCurrentSwitch;
                    updateChannelTabsUI();
                }
                doubanCurrentTag = tag;
                doubanFilterGenre = DOUBAN_MOVIE_GENRE_TAGS.has(tag) ? tag : '';
                doubanFilterCountry = '';
                doubanFilterYear = '';
                doubanFilterSort = (tag === '豆瓣高分') ? 'S' : 'U';
                doubanPageStart = 0;
                renderFilterPanel();
                renderRecommend(doubanCurrentTag, doubanPageSize, 0, false);
                renderDoubanTags();
            }
        };
        
        tagContainer.appendChild(btn);
    });
}

// 设置换一批按钮事件
function setupDoubanRefreshBtn() {
    const btn = document.getElementById('douban-refresh');
    if (!btn) return;

    btn.onclick = function () {
        if (!doubanHasMore) {
            doubanPageStart = 0;
        } else if (doubanPageStart > 200) {
            doubanPageStart = 0;
        }
        renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart, false);
    };
}

function fetchDoubanTags() {
    const movieTagsTarget = `https://movie.douban.com/j/search_tags?type=movie`
    fetchDoubanData(movieTagsTarget)
        .then(data => {
            movieTags = data.tags;
            if (doubanMovieTvCurrentSwitch === 'movie') {
                renderDoubanTags(movieTags);
            }
        })
        .catch(error => {
            console.error("获取豆瓣热门电影标签失败：", error);
        });
    const tvTagsTarget = `https://movie.douban.com/j/search_tags?type=tv`
    fetchDoubanData(tvTagsTarget)
       .then(data => {
            tvTags = data.tags;
            if (doubanMovieTvCurrentSwitch === 'tv') {
                renderDoubanTags(tvTags);
            }
        })
       .catch(error => {
            console.error("获取豆瓣热门电视剧标签失败：", error);
        });
}

async function fetchDoubanNewSearchSubjects(optsOrType, tag, pageLimit, pageStart, externalSignal) {
    let url;
    if (optsOrType && typeof optsOrType === 'object') {
        url = buildDoubanMultiFilterUrl(optsOrType);
    } else {
        url = buildDoubanMultiFilterUrl({
            channel: optsOrType === 'tv' ? 'tv' : 'movie',
            genre: tag || '',
            country: '',
            yearRange: '',
            sort: 'U',
            pageStart: pageStart || 0
        });
    }
    const raw = await fetchDoubanData(url, externalSignal);
    const list = Array.isArray(raw?.data) ? raw.data : [];
    return {
        rawCount: list.length,
        subjects: list.map(item => ({
            id: item.id,
            title: item.title || '',
            rate: item.rate || '',
            url: item.url || '',
            cover: item.cover || ''
        }))
    };
}

// 渲染热门推荐与多维筛选内容（支持 replace 与 append，并用 AbortController 消除快速切换竞态）
async function renderRecommend(tag, pageLimit, pageStart, append = false) {
    const container = document.getElementById("douban-results");
    if (!container) return;

    if (append && doubanIsLoading) return;
    if (!append && doubanAbortController) {
        try { doubanAbortController.abort(); } catch {}
    }

    const mySeq = ++doubanLoadSeq;
    const myAbort = new AbortController();
    doubanAbortController = myAbort;
    doubanIsLoading = true;

    if (!append) {
        doubanLoadedItems = [];
        doubanLoadedIds = new Set();
        doubanHasMore = true;
    }

    updateQuickCategoryActiveState(doubanChannel === 'variety' ? 'tv' : (doubanChannel === 'doc' ? 'movie' : doubanMovieTvCurrentSwitch), tag);
    updateLoadMoreUI();

    if (!append) {
        const existingOverlay = container.querySelector('.douban-loading-overlay');
        if (existingOverlay) existingOverlay.remove();
        const loadingOverlayHTML = `
            <div class="douban-loading-overlay absolute inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-10">
                <div class="flex items-center justify-center">
                    <div class="w-6 h-6 border-2 border-pink-500 border-t-transparent rounded-full animate-spin inline-block"></div>
                    <span class="text-pink-500 ml-4">加载中...</span>
                </div>
            </div>
        `;
        container.classList.add("relative");
        container.insertAdjacentHTML('beforeend', loadingOverlayHTML);
    }

    const useMultiFilter = isMultiFilterActive() || (doubanChannel === 'movie' && DOUBAN_MOVIE_GENRE_TAGS.has(tag));

    try {
        let data;
        let fetchedRawCount = 0;

        if (useMultiFilter) {
            data = await fetchDoubanNewSearchSubjects({
                channel: doubanChannel,
                genre: doubanFilterGenre || (DOUBAN_MOVIE_GENRE_TAGS.has(tag) ? tag : ''),
                country: doubanFilterCountry,
                yearRange: doubanFilterYear,
                sort: doubanFilterSort,
                pageStart: pageStart || 0
            }, undefined, undefined, undefined, myAbort.signal);
            fetchedRawCount = data.rawCount || 0;
        } else {
            const target = `https://movie.douban.com/j/search_subjects?type=${doubanMovieTvCurrentSwitch}&tag=${encodeURIComponent(tag)}&sort=recommend&page_limit=${pageLimit}&page_start=${pageStart || 0}`;
            data = await fetchDoubanData(target, myAbort.signal);
            fetchedRawCount = Array.isArray(data?.subjects) ? data.subjects.length : 0;
            if (fetchedRawCount === 0 && !append && mySeq === doubanLoadSeq) {
                data = await fetchDoubanNewSearchSubjects({
                    channel: doubanChannel,
                    genre: tag || '',
                    country: '',
                    yearRange: '',
                    sort: 'U',
                    pageStart: pageStart || 0
                }, undefined, undefined, undefined, myAbort.signal);
                fetchedRawCount = data.rawCount || 0;
            }
        }

        if (mySeq !== doubanLoadSeq) return;

        const incoming = Array.isArray(data?.subjects) ? data.subjects : [];
        const freshItems = [];
        for (const item of incoming) {
            const idKey = String(item?.id || item?.url || item?.title || '');
            if (!idKey || doubanLoadedIds.has(idKey)) continue;
            doubanLoadedIds.add(idKey);
            doubanLoadedItems.push(item);
            freshItems.push(item);
        }

        doubanPageStart = (pageStart || 0) + fetchedRawCount;
        doubanHasMore = fetchedRawCount > 0;

        renderDoubanCards({ subjects: append ? freshItems : doubanLoadedItems }, container, append);

        if (!append && (pageStart || 0) === 0 && doubanLoadedItems.length > 0 && heroSlides.length === 0) {
            renderHeroBanner(doubanLoadedItems);
        }
    } catch (error) {
        if (mySeq !== doubanLoadSeq || (error && error.name === 'AbortError')) return;
        console.error("获取豆瓣数据失败：", error);
        if (!append) {
            container.innerHTML = `
                <div class="col-span-full text-center py-8">
                    <div class="text-red-400">❌ 获取豆瓣数据失败，请稍后重试</div>
                    <div class="text-gray-500 text-sm mt-2">提示：使用VPN可能有助于解决此问题</div>
                </div>
            `;
        } else if (typeof showToast === 'function') {
            showToast('加载更多失败，请稍后重试', 'error');
        }
    } finally {
        if (mySeq === doubanLoadSeq) {
            doubanIsLoading = false;
            doubanAbortController = null;
            updateLoadMoreUI();
        }
    }
}

async function fetchDoubanData(url, externalSignal) {
    // 添加超时控制（6秒），并支持外部 AbortSignal 取消旧请求
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
        if (externalSignal.aborted) {
            clearTimeout(timeoutId);
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const fetchOptions = {
        signal: controller.signal,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
            'Referer': 'https://movie.douban.com/',
            'Accept': 'application/json, text/plain, */*',
        }
    };

    try {
        const proxiedUrl = await window.ProxyAuth?.addAuthToProxyUrl ?
            await window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(url)) :
            PROXY_URL + encodeURIComponent(url);

        const response = await fetch(proxiedUrl, fetchOptions);
        if (!response.ok) {
            throw new Error(`HTTP error! Status: ${response.status}`);
        }
        return await response.json();
    } catch (err) {
        if (!err || err.name !== 'AbortError') {
            console.error("豆瓣 API 请求失败：", err);
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
        if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }
}

// 抽取渲染豆瓣卡片的逻辑到单独函数（支持 append 追加模式）
function renderDoubanCards(data, container, append = false) {
    // 创建文档片段以提高性能
    const fragment = document.createDocumentFragment();
    
    // 如果没有数据
    if (!data.subjects || data.subjects.length === 0) {
        if (!append) {
            const emptyEl = document.createElement("div");
            emptyEl.className = "col-span-full text-center py-8";
            emptyEl.innerHTML = `
                <div class="text-pink-500">❌ 暂无数据，请尝试调整筛选条件或刷新</div>
            `;
            fragment.appendChild(emptyEl);
            container.innerHTML = "";
            container.appendChild(fragment);
        }
        return;
    }

    // 循环创建每个影视卡片
    data.subjects.forEach(item => {
        const card = document.createElement("div");
        card.className = "bg-[#111] hover:bg-[#222] transition-all duration-300 rounded-lg overflow-hidden flex flex-col transform hover:scale-105 shadow-md hover:shadow-lg";
        
        // 生成卡片内容，确保安全显示（防止XSS）
        const safeTitle = String(item.title || '')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
        
        const safeRate = String(item.rate || "暂无")
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        
        // 直接通过内部代理加载豆瓣封面（服务端已对 img*.doubanio.com 免鉴权放行并启用边缘缓存）
        const originalCoverUrl = item.cover || '';
        const proxiedCoverUrl = originalCoverUrl ? (PROXY_URL + encodeURIComponent(originalCoverUrl)) : 'image/nomedia.png';
        
        // 为不同设备优化卡片布局
        card.innerHTML = `
            <div class="relative w-full aspect-[2/3] overflow-hidden cursor-pointer" onclick="fillAndSearchWithDouban('${safeTitle}')">
                <img src="${proxiedCoverUrl}" alt="${safeTitle}" 
                    class="w-full h-full object-cover transition-transform duration-500 hover:scale-110"
                    onerror="this.onerror=null; this.src='image/nomedia.png'; this.classList.add('object-contain');"
                    loading="lazy">
                <div class="absolute inset-0 bg-gradient-to-t from-black to-transparent opacity-60"></div>
                <div class="absolute bottom-2 left-2 bg-black/70 text-white text-xs px-2 py-1 rounded-sm">
                    <span class="text-yellow-400">★</span> ${safeRate}
                </div>
                <div class="absolute bottom-2 right-2 bg-black/70 text-white text-xs px-2 py-1 rounded-sm hover:bg-[#333] transition-colors">
                    <a href="${item.url}" target="_blank" rel="noopener noreferrer" title="在豆瓣查看" onclick="event.stopPropagation();">
                        🔗
                    </a>
                </div>
            </div>
            <div class="p-2 text-center bg-[#111]">
                <button onclick="fillAndSearchWithDouban('${safeTitle}')" 
                        class="text-sm font-medium text-white truncate w-full hover:text-pink-400 transition"
                        title="${safeTitle}">
                    ${safeTitle}
                </button>
            </div>
        `;
        
        fragment.appendChild(card);
    });
    
    if (!append) {
        container.innerHTML = "";
    }
    container.appendChild(fragment);
}

// 重置到首页
function resetToHome() {
    resetSearchArea();
    updateDoubanVisibility();
}

// 加载豆瓣首页内容
document.addEventListener('DOMContentLoaded', initDouban);

// 显示标签管理模态框
function showTagManageModal() {
    // 确保模态框在页面上只有一个实例
    let modal = document.getElementById('tagManageModal');
    if (modal) {
        document.body.removeChild(modal);
    }
    
    // 创建模态框元素
    modal = document.createElement('div');
    modal.id = 'tagManageModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-40';
    
    // 当前使用的标签类型和默认标签
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;
    const defaultTags = isMovie ? defaultMovieTags : defaultTvTags;
    
    // 模态框内容
    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeTagModal" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl">&times;</button>
            
            <h3 class="text-xl font-bold text-white mb-4">标签管理 (${isMovie ? '电影' : '电视剧'})</h3>
            
            <div class="mb-4">
                <div class="flex justify-between items-center mb-2">
                    <h4 class="text-lg font-medium text-gray-300">标签列表</h4>
                    <button id="resetTagsBtn" class="text-xs px-2 py-1 bg-gray-700 hover:bg-gray-600 text-white rounded">
                        恢复默认标签
                    </button>
                </div>
                <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 mb-4" id="tagsGrid">
                    ${currentTags.length ? currentTags.map(tag => {
                        // "热门"标签不能删除
                        const canDelete = tag !== '热门';
                        return `
                            <div class="bg-[#1a1a1a] text-gray-300 py-1.5 px-3 rounded text-sm font-medium flex justify-between items-center group">
                                <span>${tag}</span>
                                ${canDelete ? 
                                    `<button class="delete-tag-btn text-gray-500 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-opacity" 
                                        data-tag="${tag}">✕</button>` : 
                                    `<span class="text-gray-500 text-xs italic opacity-0 group-hover:opacity-100">必需</span>`
                                }
                            </div>
                        `;
                    }).join('') : 
                    `<div class="col-span-full text-center py-4 text-gray-500">无标签，请添加或恢复默认</div>`}
                </div>
            </div>
            
            <div class="border-t border-gray-700 pt-4">
                <h4 class="text-lg font-medium text-gray-300 mb-3">添加新标签</h4>
                <form id="addTagForm" class="flex items-center">
                    <input type="text" id="newTagInput" placeholder="输入标签名称..." 
                           class="flex-1 bg-[#222] text-white border border-gray-700 rounded px-3 py-2 focus:outline-none focus:border-pink-500">
                    <button type="submit" class="ml-2 bg-pink-600 hover:bg-pink-700 text-white px-4 py-2 rounded">添加</button>
                </form>
                <p class="text-xs text-gray-500 mt-2">提示：标签名称不能为空，不能重复，不能包含特殊字符</p>
            </div>
        </div>
    `;
    
    // 添加模态框到页面
    document.body.appendChild(modal);
    
    // 焦点放在输入框上
    setTimeout(() => {
        document.getElementById('newTagInput').focus();
    }, 100);
    
    // 添加事件监听器 - 关闭按钮
    document.getElementById('closeTagModal').addEventListener('click', function() {
        document.body.removeChild(modal);
    });
    
    // 添加事件监听器 - 点击模态框外部关闭
    modal.addEventListener('click', function(e) {
        if (e.target === modal) {
            document.body.removeChild(modal);
        }
    });
    
    // 添加事件监听器 - 恢复默认标签按钮
    document.getElementById('resetTagsBtn').addEventListener('click', function() {
        resetTagsToDefault();
        showTagManageModal(); // 重新加载模态框
    });
    
    // 添加事件监听器 - 删除标签按钮
    const deleteButtons = document.querySelectorAll('.delete-tag-btn');
    deleteButtons.forEach(btn => {
        btn.addEventListener('click', function() {
            const tagToDelete = this.getAttribute('data-tag');
            deleteTag(tagToDelete);
            showTagManageModal(); // 重新加载模态框
        });
    });
    
    // 添加事件监听器 - 表单提交
    document.getElementById('addTagForm').addEventListener('submit', function(e) {
        e.preventDefault();
        const input = document.getElementById('newTagInput');
        const newTag = input.value.trim();
        
        if (newTag) {
            addTag(newTag);
            input.value = '';
            showTagManageModal(); // 重新加载模态框
        }
    });
}

// 添加标签
function addTag(tag) {
    // 安全处理标签名，防止XSS
    const safeTag = tag
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    
    // 确定当前使用的是电影还是电视剧标签
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;
    
    // 检查是否已存在（忽略大小写）
    const exists = currentTags.some(
        existingTag => existingTag.toLowerCase() === safeTag.toLowerCase()
    );
    
    if (exists) {
        showToast('标签已存在', 'warning');
        return;
    }
    
    // 添加到对应的标签数组
    if (isMovie) {
        movieTags.push(safeTag);
    } else {
        tvTags.push(safeTag);
    }
    
    // 保存到本地存储
    saveUserTags();
    
    // 重新渲染标签
    renderDoubanTags();
    
    showToast('标签添加成功', 'success');
}

// 删除标签
function deleteTag(tag) {
    // 热门标签不能删除
    if (tag === '热门') {
        showToast('热门标签不能删除', 'warning');
        return;
    }
    
    // 确定当前使用的是电影还是电视剧标签
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    const currentTags = isMovie ? movieTags : tvTags;
    
    // 寻找标签索引
    const index = currentTags.indexOf(tag);
    
    // 如果找到标签，则删除
    if (index !== -1) {
        currentTags.splice(index, 1);
        
        // 保存到本地存储
        saveUserTags();
        
        // 如果当前选中的是被删除的标签，则重置为"热门"
        if (doubanCurrentTag === tag) {
            doubanCurrentTag = '热门';
            doubanPageStart = 0;
            renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
        }
        
        // 重新渲染标签
        renderDoubanTags();
        
        showToast('标签删除成功', 'success');
    }
}

// 重置为默认标签
function resetTagsToDefault() {
    // 确定当前使用的是电影还是电视剧
    const isMovie = doubanMovieTvCurrentSwitch === 'movie';
    
    // 重置为默认标签
    if (isMovie) {
        movieTags = [...defaultMovieTags];
    } else {
        tvTags = [...defaultTvTags];
    }
    
    // 设置当前标签为热门
    doubanCurrentTag = '热门';
    doubanPageStart = 0;
    
    // 保存到本地存储
    saveUserTags();
    
    // 重新渲染标签和内容
    renderDoubanTags();
    renderRecommend(doubanCurrentTag, doubanPageSize, doubanPageStart);
    
    showToast('已恢复默认标签', 'success');
}
