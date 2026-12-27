// 全局变量
const DEFAULT_SELECTED_APIS = ["zy360", "ruyi", "tyyszy", "lzi"];
const RESULTS_PAGE_SIZE = 24;
let selectedAPIs = JSON.parse(localStorage.getItem('selectedAPIs') || JSON.stringify(DEFAULT_SELECTED_APIS)); // 默认选中资源
let customAPIs = JSON.parse(localStorage.getItem('customAPIs') || '[]'); // 存储自定义API列表

// 搜索分页、聚合同名影片与竞态控制状态
let currentSearchSeq = 0;
let currentSearchResults = [];
let currentSearchGroups = [];
let activeDetailGroup = null;
let activeDetailSourceIdx = 0;
let visibleSearchCount = RESULTS_PAGE_SIZE;
let isBenchmarkingAPIs = false;
let suggestDebounceTimer = null;
let suggestActiveIndex = -1;
let suggestItems = [];
let suppressNextSuggest = false;

// 添加当前播放的集数索引
let currentEpisodeIndex = 0;
// 添加当前视频的所有集数与标签
let currentEpisodes = [];
let currentEpisodeLabels = [];
let currentVideoIsVariety = false;
let varietyMainOnly = true;
// 添加当前视频的标题
let currentVideoTitle = '';
// 全局变量用于倒序状态
let episodesReversed = false;

// 页面初始化
document.addEventListener('DOMContentLoaded', function () {
    // 设置默认API选择（如果是第一次加载）
    if (!localStorage.getItem('hasInitializedDefaults')) {
        // 默认选中资源
        selectedAPIs = [...DEFAULT_SELECTED_APIS];
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

        // 默认选中过滤开关
        localStorage.setItem('yellowFilterEnabled', 'true');
        localStorage.setItem(PLAYER_CONFIG.adFilteringStorage, 'false');

        // 默认启用豆瓣功能
        localStorage.setItem('doubanEnabled', 'true');

        // 标记已初始化默认值
        localStorage.setItem('hasInitializedDefaults', 'true');
    }

    // 一次性迁移：移除旧默认中的失效/垃圾源，默认关闭分片广告过滤
    if (!localStorage.getItem('migratedPerf_v2')) {
        try {
            let currentSelected = JSON.parse(localStorage.getItem('selectedAPIs') || '[]');
            if (!Array.isArray(currentSelected)) currentSelected = [];
            const hadBrokenDefault = currentSelected.includes('bfzy') || currentSelected.includes('dyttzy');
            if (hadBrokenDefault) {
                currentSelected = currentSelected.filter(id => id !== 'bfzy' && id !== 'dyttzy');
                if (!currentSelected.includes('zy360') && API_SITES.zy360) {
                    currentSelected.unshift('zy360');
                }
            }
            if (currentSelected.length === 0) {
                currentSelected = [...DEFAULT_SELECTED_APIS];
            }
            selectedAPIs = [...new Set(currentSelected)];
            localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
            localStorage.setItem(PLAYER_CONFIG.adFilteringStorage, 'false');
            localStorage.setItem('migratedPerf_v2', '1');
        } catch (e) {
            console.warn('配置迁移失败:', e);
        }
    }

    // 初始化API复选框
    initAPICheckboxes();

    // 初始化自定义API列表
    renderCustomAPIsList();

    // 初始化显示选中的API数量
    updateSelectedApiCount();

    // 渲染搜索历史与继续观看条
    renderSearchHistory();
    renderContinueWatching();

    // 事件委托：点击搜索结果聚合卡片
    const resultsDiv = document.getElementById('results');
    if (resultsDiv) {
        resultsDiv.addEventListener('click', function (e) {
            const card = e.target.closest('[data-group-index]');
            if (!card) return;
            const idx = parseInt(card.dataset.groupIndex, 10);
            if (!isNaN(idx)) {
                showGroupDetails(idx);
            }
        });
    }

    // 设置黄色内容过滤器开关初始状态
    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    if (yellowFilterToggle) {
        yellowFilterToggle.checked = localStorage.getItem('yellowFilterEnabled') === 'true';
    }

    // 设置广告过滤开关初始状态
    const adFilterToggle = document.getElementById('adFilterToggle');
    if (adFilterToggle) {
        adFilterToggle.checked = localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) === 'true'; // 默认为false
    }

    // 设置优先最高画质开关初始状态（默认开启）
    const highQualityToggle = document.getElementById('highQualityToggle');
    if (highQualityToggle) {
        const isHighQuality = (localStorage.getItem('preferredQuality') || 'highest') === 'highest';
        highQualityToggle.checked = isHighQuality;
        const hqBg = highQualityToggle.nextElementSibling;
        const hqDot = hqBg ? hqBg.nextElementSibling : null;
        if (isHighQuality) {
            if (hqBg) hqBg.classList.add('bg-pink-600');
            if (hqDot) hqDot.classList.add('translate-x-6');
        }
        highQualityToggle.addEventListener('change', function (e) {
            const checked = e.target.checked;
            localStorage.setItem('preferredQuality', checked ? 'highest' : 'auto');
            if (hqBg) hqBg.classList.toggle('bg-pink-600', checked);
            if (hqDot) hqDot.classList.toggle('translate-x-6', checked);
            window.CloudSync?.markUserConfigUpdated?.('prefs');
            showToast(checked ? '已设为优先最高画质' : '已设为自动画质', 'info');
        });
    }

    // 设置事件监听器
    setupEventListeners();

    // 初始检查成人API选中状态
    setTimeout(checkAdultAPIsSelected, 100);
});

// 初始化API复选框
function initAPICheckboxes() {
    const container = document.getElementById('apiCheckboxes');
    container.innerHTML = '';

    // 添加普通API组标题
    const normaldiv = document.createElement('div');
    normaldiv.id = 'normaldiv';
    normaldiv.className = 'grid grid-cols-2 gap-2';
    const normalTitle = document.createElement('div');
    normalTitle.className = 'api-group-title';
    normalTitle.textContent = '普通资源';
    normaldiv.appendChild(normalTitle);

    // 创建普通API源的复选框
    Object.keys(API_SITES).forEach(apiKey => {
        const api = API_SITES[apiKey];
        if (api.adult) return; // 跳过成人内容API，稍后添加

        const checked = selectedAPIs.includes(apiKey);

        const checkbox = document.createElement('div');
        checkbox.className = 'flex items-center min-w-0';
        checkbox.innerHTML = `
            <input type="checkbox" id="api_${apiKey}" 
                   class="form-checkbox h-3 w-3 text-blue-600 bg-[#222] border border-[#333] flex-shrink-0" 
                   ${checked ? 'checked' : ''} 
                   data-api="${apiKey}">
            <label for="api_${apiKey}" class="ml-1 text-xs text-gray-400 truncate flex-1">${api.name}</label>
            <span id="api_speed_${apiKey}" class="ml-1 text-[10px] text-gray-500 flex-shrink-0"></span>
        `;
        normaldiv.appendChild(checkbox);

        // 添加事件监听器
        checkbox.querySelector('input').addEventListener('change', function () {
            updateSelectedAPIs();
            checkAdultAPIsSelected();
        });
    });
    container.appendChild(normaldiv);

    // 电视点播页与 18+ 专区彻底分离：此处不再渲染内置成人源，仅保留常规影视源
    checkAdultAPIsSelected();
}

// 兼容保留空实现：成人源已独立至 adult.html 专区，不再混入电视点播页
function addAdultAPI() {
    return;
}

// 检查是否有成人API被选中
function checkAdultAPIsSelected() {
    // 查找所有内置成人API复选框
    const adultBuiltinCheckboxes = document.querySelectorAll('#apiCheckboxes .api-adult:checked');

    // 查找所有自定义成人API复选框
    const customApiCheckboxes = document.querySelectorAll('#customApisList .api-adult:checked');

    const hasAdultSelected = adultBuiltinCheckboxes.length > 0 || customApiCheckboxes.length > 0;

    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    const yellowFilterContainer = yellowFilterToggle.closest('div').parentNode;
    const filterDescription = yellowFilterContainer.querySelector('p.filter-description');

    // 如果选择了成人API，禁用黄色内容过滤器
    if (hasAdultSelected) {
        yellowFilterToggle.checked = false;
        yellowFilterToggle.disabled = true;
        localStorage.setItem('yellowFilterEnabled', 'false');

        // 添加禁用样式
        yellowFilterContainer.classList.add('filter-disabled');

        // 修改描述文字
        if (filterDescription) {
            filterDescription.innerHTML = '<strong class="text-pink-300">选中黄色资源站时无法启用此过滤</strong>';
        }

        // 移除提示信息（如果存在）
        const existingTooltip = yellowFilterContainer.querySelector('.filter-tooltip');
        if (existingTooltip) {
            existingTooltip.remove();
        }
    } else {
        // 启用黄色内容过滤器
        yellowFilterToggle.disabled = false;
        yellowFilterContainer.classList.remove('filter-disabled');

        // 恢复原来的描述文字
        if (filterDescription) {
            filterDescription.innerHTML = '过滤"伦理片/福利/成人"等敏感分类（同步控制聚合源）';
        }

        // 移除提示信息
        const existingTooltip = yellowFilterContainer.querySelector('.filter-tooltip');
        if (existingTooltip) {
            existingTooltip.remove();
        }
    }
}

// 渲染自定义API列表
function renderCustomAPIsList() {
    const container = document.getElementById('customApisList');
    if (!container) return;

    if (customAPIs.length === 0) {
        container.innerHTML = '<p class="text-xs text-gray-500 text-center my-2">未添加自定义API</p>';
        return;
    }

    container.innerHTML = '';
    customAPIs.forEach((api, index) => {
        const apiItem = document.createElement('div');
        apiItem.className = 'flex items-center justify-between p-1 mb-1 bg-[#222] rounded';
        const textColorClass = api.isAdult ? 'text-pink-400' : 'text-white';
        const adultTag = api.isAdult ? '<span class="text-xs text-pink-400 mr-1">(18+)</span>' : '';
        const safeName = escapeHtmlStr(api.name || '');
        const safeUrl = escapeHtmlStr(api.url || '');
        const safeDetail = api.detail ? escapeHtmlStr(api.detail) : '';
        // 新增 detail 地址显示
        const detailLine = safeDetail ? `<div class="text-xs text-gray-400 truncate">detail: ${safeDetail}</div>` : '';
        if (api.isAdult) {
            apiItem.innerHTML = `
                <div class="flex items-center flex-1 min-w-0">
                    <div class="flex-1 min-w-0 pl-1">
                        <div class="text-xs font-medium ${textColorClass} truncate">
                            ${adultTag}${safeName}
                        </div>
                        <div class="text-xs text-gray-500 truncate">${safeUrl}</div>
                        ${detailLine}
                    </div>
                </div>
                <div class="flex items-center flex-shrink-0">
                    <a href="adult.html" class="text-[10px] px-1.5 py-0.5 rounded bg-pink-500/20 hover:bg-pink-500/35 text-pink-300 border border-pink-400/30 mr-1 whitespace-nowrap">进专区</a>
                    <button class="text-blue-500 hover:text-blue-700 text-xs px-1" onclick="editCustomApi(${index})">✎</button>
                    <button class="text-red-500 hover:text-red-700 text-xs px-1" onclick="removeCustomApi(${index})">✕</button>
                </div>
            `;
            container.appendChild(apiItem);
            return;
        }
        apiItem.innerHTML = `
            <div class="flex items-center flex-1 min-w-0">
                <input type="checkbox" id="custom_api_${index}" 
                       class="form-checkbox h-3 w-3 text-blue-600 mr-1" 
                       ${selectedAPIs.includes('custom_' + index) ? 'checked' : ''} 
                       data-custom-index="${index}">
                <div class="flex-1 min-w-0">
                    <div class="text-xs font-medium ${textColorClass} truncate">
                        ${safeName}
                    </div>
                    <div class="text-xs text-gray-500 truncate">${safeUrl}</div>
                    ${detailLine}
                </div>
            </div>
            <div class="flex items-center">
                <span id="api_speed_custom_${index}" class="mr-1 text-[10px] text-gray-500 flex-shrink-0"></span>
                <button class="text-blue-500 hover:text-blue-700 text-xs px-1" onclick="editCustomApi(${index})">✎</button>
                <button class="text-red-500 hover:text-red-700 text-xs px-1" onclick="removeCustomApi(${index})">✕</button>
            </div>
        `;
        container.appendChild(apiItem);
        apiItem.querySelector('input').addEventListener('change', function () {
            updateSelectedAPIs();
            checkAdultAPIsSelected();
        });
    });
}

// 编辑自定义API
function editCustomApi(index) {
    if (index < 0 || index >= customAPIs.length) return;
    const api = customAPIs[index];
    document.getElementById('customApiName').value = api.name;
    document.getElementById('customApiUrl').value = api.url;
    document.getElementById('customApiDetail').value = api.detail || '';
    const isAdultInput = document.getElementById('customApiIsAdult');
    if (isAdultInput) isAdultInput.checked = api.isAdult || false;
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        form.classList.remove('hidden');
        const buttonContainer = form.querySelector('div:last-child');
        buttonContainer.innerHTML = `
            <button onclick="updateCustomApi(${index})" class="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1 rounded text-xs">更新</button>
            <button onclick="cancelEditCustomApi()" class="bg-[#444] hover:bg-[#555] text-white px-3 py-1 rounded text-xs">取消</button>
        `;
    }
}

// 更新自定义API
function updateCustomApi(index) {
    if (index < 0 || index >= customAPIs.length) return;
    const nameInput = document.getElementById('customApiName');
    const urlInput = document.getElementById('customApiUrl');
    const detailInput = document.getElementById('customApiDetail');
    const isAdultInput = document.getElementById('customApiIsAdult');
    const name = nameInput.value.trim();
    let url = urlInput.value.trim();
    const detail = detailInput ? detailInput.value.trim() : '';
    const isAdult = isAdultInput ? isAdultInput.checked : false;
    if (!name || !url) {
        showToast('请输入API名称和链接', 'warning');
        return;
    }
    if (!/^https?:\/\/.+/.test(url)) {
        showToast('API链接格式不正确，需以http://或https://开头', 'warning');
        return;
    }
    if (url.endsWith('/')) url = url.slice(0, -1);
    // 保存 detail 字段
    const oldUrl = customAPIs[index]?.url || '';
    customAPIs[index] = { name, url, detail, isAdult, updatedAt: Date.now() };
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));
    if (isAdult) {
        selectedAPIs = selectedAPIs.filter(id => id !== 'custom_' + index);
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    }
    const normOld = String(oldUrl).trim().replace(/\/+$/, '').toLowerCase();
    const normNew = String(url).trim().replace(/\/+$/, '').toLowerCase();
    if (normOld && normOld !== normNew) {
        window.CloudSync?.markCustomApiDeleted?.(oldUrl);
    }
    renderCustomAPIsList();
    updateSelectedApiCount();
    window.CloudSync?.markUserConfigUpdated?.(isAdult ? 'custom_and_selected' : 'custom');
    checkAdultAPIsSelected();
    restoreAddCustomApiButtons();
    nameInput.value = '';
    urlInput.value = '';
    if (detailInput) detailInput.value = '';
    if (isAdultInput) isAdultInput.checked = false;
    document.getElementById('addCustomApiForm').classList.add('hidden');
    if (isAdult) {
        showToast(`已更新成人源「${name}」，请前往顶部「🔞 专区」独立浏览观看`, 'success');
    } else {
        showToast('已更新自定义API: ' + name, 'success');
    }
}

// 取消编辑自定义API
function cancelEditCustomApi() {
    // 清空表单
    document.getElementById('customApiName').value = '';
    document.getElementById('customApiUrl').value = '';
    document.getElementById('customApiDetail').value = '';
    const isAdultInput = document.getElementById('customApiIsAdult');
    if (isAdultInput) isAdultInput.checked = false;

    // 隐藏表单
    document.getElementById('addCustomApiForm').classList.add('hidden');

    // 恢复添加按钮
    restoreAddCustomApiButtons();
}

// 恢复自定义API添加按钮
function restoreAddCustomApiButtons() {
    const form = document.getElementById('addCustomApiForm');
    const buttonContainer = form.querySelector('div:last-child');
    buttonContainer.innerHTML = `
        <button onclick="addCustomApi()" class="bg-blue-600 hover:bg-blue-700 text-white px-3 py-1 rounded text-xs">添加</button>
        <button onclick="cancelAddCustomApi()" class="bg-[#444] hover:bg-[#555] text-white px-3 py-1 rounded text-xs">取消</button>
    `;
}

// 更新选中的API列表
function updateSelectedAPIs() {
    // 获取所有内置API复选框
    const builtInApiCheckboxes = document.querySelectorAll('#apiCheckboxes input:checked');

    // 获取选中的内置API
    const builtInApis = Array.from(builtInApiCheckboxes).map(input => input.dataset.api);

    // 获取选中的自定义API
    const customApiCheckboxes = document.querySelectorAll('#customApisList input:checked');
    const customApiIndices = Array.from(customApiCheckboxes).map(input => 'custom_' + input.dataset.customIndex);

    // 合并内置和自定义API
    selectedAPIs = [...builtInApis, ...customApiIndices];

    // 保存到localStorage
    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

    // 更新显示选中的API数量
    updateSelectedApiCount();
    window.CloudSync?.markUserConfigUpdated?.('selected');
}

// 更新选中的API数量显示
function updateSelectedApiCount() {
    const countEl = document.getElementById('selectedApiCount');
    if (countEl) {
        countEl.textContent = selectedAPIs.length;
    }
}

// 全选或取消全选API
function selectAllAPIs(selectAll = true, excludeAdult = false) {
    const checkboxes = document.querySelectorAll('#apiCheckboxes input[type="checkbox"]');

    checkboxes.forEach(checkbox => {
        if (excludeAdult && checkbox.classList.contains('api-adult')) {
            checkbox.checked = false;
        } else {
            checkbox.checked = selectAll;
        }
    });

    updateSelectedAPIs();
    checkAdultAPIsSelected();
}

// 一键测速筛选最快的精准可用源（并发 5，单源超时 4s）
async function benchmarkAndSelectFastAPIs() {
    if (isBenchmarkingAPIs) return;
    isBenchmarkingAPIs = true;

    const btn = document.getElementById('benchmarkApisBtn');
    const statusEl = document.getElementById('siteStatus');
    const originalBtnText = btn ? btn.textContent : '一键测速筛选';

    const builtinCandidates = Object.keys(API_SITES).filter(apiKey => {
        const api = API_SITES[apiKey];
        return api && !api.adult && api.api && !api.api.includes('example.com');
    });
    const customCandidates = (Array.isArray(customAPIs) ? customAPIs : [])
        .map((c, i) => (c && !c.isAdult && c.url ? `custom_${i}` : null))
        .filter(Boolean);
    const candidates = [...builtinCandidates, ...customCandidates];

    if (btn) {
        btn.disabled = true;
        btn.textContent = '测速中...';
    }
    if (statusEl) {
        statusEl.textContent = `测速 0/${candidates.length}...`;
    }

    candidates.forEach(apiKey => {
        const badge = document.getElementById(`api_speed_${apiKey}`);
        if (badge) {
            badge.textContent = '...';
            badge.className = 'ml-1 text-[10px] text-gray-500 flex-shrink-0';
        }
    });

    const results = [];
    let completed = 0;
    const concurrency = 5;
    let cursor = 0;

    async function worker() {
        while (cursor < candidates.length) {
            const idx = cursor++;
            const apiKey = candidates[idx];
            const start = performance.now();
            let ok = false;
            let count = 0;
            try {
                const list = await searchByAPIAndKeyWord(apiKey, '流浪地球', {
                    maxPages: 1,
                    timeoutMs: 4000,
                    bypassCache: true
                });
                count = Array.isArray(list) ? list.length : 0;
                ok = count > 0;
            } catch (e) {
                ok = false;
            }
            const ms = Math.round(performance.now() - start);
            completed++;

            const badge = document.getElementById(`api_speed_${apiKey}`);
            if (badge) {
                if (ok) {
                    badge.textContent = `${ms}ms`;
                    badge.className = `ml-1 text-[10px] flex-shrink-0 ${ms <= 1500 ? 'text-green-400' : 'text-yellow-400'}`;
                } else {
                    badge.textContent = '✗';
                    badge.className = 'ml-1 text-[10px] text-red-400 flex-shrink-0';
                }
            }
            if (statusEl) {
                statusEl.textContent = `测速 ${completed}/${candidates.length}...`;
            }
            results.push({ apiKey, ok, ms, count });
        }
    }

    try {
        const workers = [];
        for (let i = 0; i < Math.min(concurrency, candidates.length); i++) {
            workers.push(worker());
        }
        await Promise.all(workers);

        const fastAPIs = results
            .filter(r => r.ok)
            .sort((a, b) => a.ms - b.ms)
            .slice(0, 4)
            .map(r => r.apiKey);

        if (fastAPIs.length > 0) {
            const checkboxes = document.querySelectorAll('#apiCheckboxes input[type="checkbox"]');
            checkboxes.forEach(cb => {
                cb.checked = fastAPIs.includes(cb.dataset.api);
            });
            const customCheckboxes = document.querySelectorAll('#customApisList input[type="checkbox"]');
            customCheckboxes.forEach(cb => {
                cb.checked = fastAPIs.includes('custom_' + cb.dataset.customIndex);
            });
            updateSelectedAPIs();
            checkAdultAPIsSelected();
            const names = fastAPIs.map(k => {
                if (k.startsWith('custom_')) {
                    const idx = parseInt(k.replace('custom_', ''), 10);
                    return customAPIs[idx]?.name || k;
                }
                return API_SITES[k]?.name || k;
            }).join('、');
            if (statusEl) statusEl.textContent = `已选 ${fastAPIs.length} 个最快源`;
            showToast(`已自动勾选最快源：${names}`, 'success');
        } else {
            if (statusEl) statusEl.textContent = '未测出可用源';
            showToast('未检测到返回精准结果的可用源，请稍后重试', 'warning');
        }
    } finally {
        isBenchmarkingAPIs = false;
        if (btn) {
            btn.disabled = false;
            btn.textContent = originalBtnText;
        }
    }
}

// 显示添加自定义API表单
function showAddCustomApiForm() {
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        form.classList.remove('hidden');
    }
}

// 取消添加自定义API - 修改函数来重用恢复按钮逻辑
function cancelAddCustomApi() {
    const form = document.getElementById('addCustomApiForm');
    if (form) {
        form.classList.add('hidden');
        document.getElementById('customApiName').value = '';
        document.getElementById('customApiUrl').value = '';
        document.getElementById('customApiDetail').value = '';
        const isAdultInput = document.getElementById('customApiIsAdult');
        if (isAdultInput) isAdultInput.checked = false;

        // 确保按钮是添加按钮
        restoreAddCustomApiButtons();
    }
}

// 添加自定义API
function addCustomApi() {
    const nameInput = document.getElementById('customApiName');
    const urlInput = document.getElementById('customApiUrl');
    const detailInput = document.getElementById('customApiDetail');
    const isAdultInput = document.getElementById('customApiIsAdult');
    const name = nameInput.value.trim();
    let url = urlInput.value.trim();
    const detail = detailInput ? detailInput.value.trim() : '';
    const isAdult = isAdultInput ? isAdultInput.checked : false;
    if (!name || !url) {
        showToast('请输入API名称和链接', 'warning');
        return;
    }
    if (!/^https?:\/\/.+/.test(url)) {
        showToast('API链接格式不正确，需以http://或https://开头', 'warning');
        return;
    }
    if (url.endsWith('/')) {
        url = url.slice(0, -1);
    }
    // 保存 detail 字段
    customAPIs.push({ name, url, detail, isAdult, updatedAt: Date.now() });
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));
    const newApiIndex = customAPIs.length - 1;
    if (!isAdult) {
        selectedAPIs.push('custom_' + newApiIndex);
        localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    }

    // 重新渲染自定义API列表
    renderCustomAPIsList();
    updateSelectedApiCount();
    checkAdultAPIsSelected();
    window.CloudSync?.markUserConfigUpdated?.(isAdult ? 'custom' : 'custom_and_selected');
    nameInput.value = '';
    urlInput.value = '';
    if (detailInput) detailInput.value = '';
    if (isAdultInput) isAdultInput.checked = false;
    document.getElementById('addCustomApiForm').classList.add('hidden');
    if (isAdult) {
        showToast(`已添加成人源「${name}」，请前往顶部「🔞 专区」独立浏览观看`, 'success');
    } else {
        showToast('已添加自定义API: ' + name, 'success');
    }
}

// 移除自定义API
function removeCustomApi(index) {
    if (index < 0 || index >= customAPIs.length) return;

    const apiName = customAPIs[index].name;
    const removedUrl = customAPIs[index].url || '';

    // 从列表中移除API
    customAPIs.splice(index, 1);
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));

    // 从选中列表中移除此API
    const customApiId = 'custom_' + index;
    selectedAPIs = selectedAPIs.filter(id => id !== customApiId);

    // 更新大于此索引的自定义API索引
    selectedAPIs = selectedAPIs.map(id => {
        if (id.startsWith('custom_')) {
            const currentIndex = parseInt(id.replace('custom_', ''));
            if (currentIndex > index) {
                return 'custom_' + (currentIndex - 1);
            }
        }
        return id;
    });

    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));

    // 重新渲染自定义API列表
    renderCustomAPIsList();

    // 更新选中的API数量
    updateSelectedApiCount();
    window.CloudSync?.markCustomApiDeleted?.(removedUrl);
    window.CloudSync?.markUserConfigUpdated?.('selected');

    // 重新检查成人API选中状态
    checkAdultAPIsSelected();

    showToast('已移除自定义API: ' + apiName, 'info');
}

// HTML 转义辅助
function escapeHtmlStr(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// 渲染首页“继续观看”条（从 viewingHistory 读取最近 6 条）
function renderContinueWatching() {
    const area = document.getElementById('continueWatchingArea');
    const container = document.getElementById('continueWatchingList');
    if (!area || !container) return;

    const resultsArea = document.getElementById('resultsArea');
    const isSearching = resultsArea && !resultsArea.classList.contains('hidden');
    if (isSearching) {
        area.classList.add('hidden');
        return;
    }

    let history = [];
    try {
        history = JSON.parse(localStorage.getItem('viewingHistory') || '[]');
        if (!Array.isArray(history)) history = [];
    } catch {
        history = [];
    }

    if (history.length === 0) {
        area.classList.add('hidden');
        container.innerHTML = '';
        return;
    }

    const recent = history.slice(0, 6);
    container.innerHTML = recent.map((item, idx) => {
        const title = escapeHtmlStr(item.title || '未知视频');
        const epText = item.episodeIndex !== undefined ? `第${item.episodeIndex + 1}集` : '';
        const sourceText = escapeHtmlStr(API_SITES[item.sourceCode]?.name || item.sourceName || '');
        const hasProgress = item.playbackPosition && item.duration && item.duration > 0 && item.playbackPosition > 5;
        const pct = hasProgress ? Math.min(100, Math.round((item.playbackPosition / item.duration) * 100)) : 0;
        const timeText = typeof formatTimestamp === 'function' ? formatTimestamp(item.timestamp || Date.now()) : '';
        const urlSafe = encodeURIComponent(item.url || '');
        const pos = Math.floor(item.playbackPosition || 0);
        const epIdx = item.episodeIndex || 0;

        return `
            <div class="continue-card group cursor-pointer rounded-xl p-3 flex flex-col justify-between transition-all"
                 data-cw-index="${idx}"
                 data-cw-url="${urlSafe}"
                 data-cw-title="${title}"
                 data-cw-ep="${epIdx}"
                 data-cw-pos="${pos}">
                <div class="flex items-start justify-between gap-2 mb-2">
                    <h3 class="text-sm font-semibold text-white truncate flex-1 group-hover:text-cyan-300 transition-colors" title="${title}">${title}</h3>
                    <span class="text-[10px] px-1.5 py-0.5 rounded bg-cyan-500/20 text-cyan-300 flex-shrink-0">${epText || '继续'}</span>
                </div>
                <div class="flex items-center justify-between text-[11px] text-gray-400 mb-2">
                    <span class="truncate">${sourceText || '上次播放'}</span>
                    <span class="flex-shrink-0 ml-2">${hasProgress ? `${pct}%` : timeText}</span>
                </div>
                <div class="w-full h-1 bg-white/10 rounded-full overflow-hidden">
                    <div class="h-full bg-gradient-to-r from-cyan-400 to-blue-500 rounded-full" style="width:${hasProgress ? pct : 12}%"></div>
                </div>
            </div>
        `;
    }).join('');

    container.querySelectorAll('[data-cw-index]').forEach(el => {
        el.onclick = () => {
            const url = decodeURIComponent(el.dataset.cwUrl || '');
            const title = el.dataset.cwTitle || '';
            const ep = parseInt(el.dataset.cwEp || '0', 10);
            const pos = parseInt(el.dataset.cwPos || '0', 10);
            if (typeof playFromHistory === 'function') {
                playFromHistory(url, title, ep, pos);
            }
        };
    });

    area.classList.remove('hidden');
}
window.renderContinueWatching = renderContinueWatching;

// 智能搜索联想下拉
function hideSearchSuggest() {
    const dropdown = document.getElementById('searchSuggestDropdown');
    if (dropdown) {
        dropdown.classList.add('hidden');
        dropdown.innerHTML = '';
    }
    suggestActiveIndex = -1;
}

function renderSearchSuggestDropdown(items, engine) {
    const dropdown = document.getElementById('searchSuggestDropdown');
    if (!dropdown) return;
    suggestItems = Array.isArray(items) ? items.slice(0, 6) : [];
    suggestActiveIndex = -1;

    if (suggestItems.length === 0) {
        hideSearchSuggest();
        return;
    }

    const engineBadge = engine === 'tmdb'
        ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300">TMDB</span>'
        : '<span class="text-[10px] px-1.5 py-0.5 rounded bg-pink-500/20 text-pink-300">豆瓣联想</span>';

    dropdown.innerHTML = `
        <div class="flex items-center justify-between px-3 py-1.5 border-b border-white/10 text-[11px] text-gray-400">
            <span>智能片名联想</span>
            ${engineBadge}
        </div>
        ${suggestItems.map((item, idx) => {
            const title = escapeHtmlStr(item.title);
            const orig = item.originalTitle ? escapeHtmlStr(item.originalTitle) : '';
            const year = item.year ? escapeHtmlStr(item.year) : '';
            const type = item.type ? escapeHtmlStr(item.type) : '';
            const rating = item.rating ? escapeHtmlStr(item.rating) : '';
            const poster = item.poster ? escapeHtmlStr(item.poster) : 'image/nomedia.png';
            return `
                <button type="button" data-suggest-index="${idx}"
                        class="suggest-item w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-white/10 transition-colors">
                    <img src="${poster}" alt="${title}" class="w-8 h-11 rounded object-cover flex-shrink-0 bg-slate-800"
                         loading="lazy" onerror="this.onerror=null; this.src='image/nomedia.png';">
                    <div class="flex-1 min-w-0">
                        <div class="flex items-center gap-2">
                            <span class="text-sm font-medium text-white truncate">${title}</span>
                            ${type ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-300 flex-shrink-0">${type}</span>` : ''}
                            ${rating ? `<span class="text-[10px] text-amber-400 flex-shrink-0">★ ${rating}</span>` : ''}
                        </div>
                        <div class="text-xs text-gray-400 truncate mt-0.5">
                            ${[year, orig].filter(Boolean).join(' · ') || '点击精准匹配播放源'}
                        </div>
                    </div>
                </button>
            `;
        }).join('')}
    `;

    dropdown.querySelectorAll('[data-suggest-index]').forEach(btn => {
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const idx = parseInt(btn.dataset.suggestIndex, 10);
            selectSuggestItem(idx);
        });
    });

    dropdown.classList.remove('hidden');
}

function updateSuggestActiveHighlight() {
    const dropdown = document.getElementById('searchSuggestDropdown');
    if (!dropdown) return;
    dropdown.querySelectorAll('[data-suggest-index]').forEach((el, idx) => {
        if (idx === suggestActiveIndex) {
            el.classList.add('bg-white/15');
        } else {
            el.classList.remove('bg-white/15');
        }
    });
}

function selectSuggestItem(idx) {
    const item = suggestItems[idx];
    if (!item) return;
    const input = document.getElementById('searchInput');
    if (input) {
        suppressNextSuggest = true;
        input.value = item.title;
        toggleClearButton();
    }
    hideSearchSuggest();
    search(Array.isArray(item.aliases) ? item.aliases : []);
}
window.selectSuggestItem = selectSuggestItem;

async function fetchSearchSuggestions(query) {
    if (!query || query.length < 1) {
        hideSearchSuggest();
        return;
    }
    try {
        if (window.isPasswordProtected && window.isPasswordVerified) {
            if (window.isPasswordProtected() && !window.isPasswordVerified()) return;
        }
        const rawUrl = `/edge/suggest?q=${encodeURIComponent(query)}`;
        const signedUrl = window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(rawUrl)
            : rawUrl;
        const resp = await fetch(signedUrl);
        if (!resp.ok) return;
        const data = await resp.json();
        const currentVal = (document.getElementById('searchInput')?.value || '').trim();
        if (currentVal !== query) return;
        renderSearchSuggestDropdown(data.items || [], data.engine || 'douban');
    } catch {
        // 静默失败，不影响正常输入与搜索
    }
}

// 设置事件监听器
function setupEventListeners() {
    const searchInput = document.getElementById('searchInput');

    // 输入联想防抖（260ms）
    searchInput.addEventListener('input', function () {
        if (suggestDebounceTimer) clearTimeout(suggestDebounceTimer);
        if (suppressNextSuggest) {
            suppressNextSuggest = false;
            return;
        }
        const q = searchInput.value.trim();
        if (!q) {
            hideSearchSuggest();
            return;
        }
        suggestDebounceTimer = setTimeout(() => fetchSearchSuggestions(q), 260);
    });

    // 键盘导航与回车搜索
    searchInput.addEventListener('keydown', function (e) {
        const dropdown = document.getElementById('searchSuggestDropdown');
        const isDropdownOpen = dropdown && !dropdown.classList.contains('hidden') && suggestItems.length > 0;

        if (e.key === 'ArrowDown' && isDropdownOpen) {
            e.preventDefault();
            suggestActiveIndex = (suggestActiveIndex + 1) % suggestItems.length;
            updateSuggestActiveHighlight();
            return;
        }
        if (e.key === 'ArrowUp' && isDropdownOpen) {
            e.preventDefault();
            suggestActiveIndex = (suggestActiveIndex - 1 + suggestItems.length) % suggestItems.length;
            updateSuggestActiveHighlight();
            return;
        }
        if (e.key === 'Escape') {
            hideSearchSuggest();
            return;
        }
        if (e.key === 'Enter') {
            e.preventDefault();
            if (isDropdownOpen && suggestActiveIndex >= 0) {
                selectSuggestItem(suggestActiveIndex);
            } else {
                hideSearchSuggest();
                search();
            }
        }
    });

    // 点击外部关闭联想、设置面板和历史记录面板
    document.addEventListener('click', function (e) {
        const searchBoxWrap = document.getElementById('searchBoxWrapper');
        if (searchBoxWrap && !searchBoxWrap.contains(e.target)) {
            hideSearchSuggest();
        }

        // 关闭设置面板
        const settingsPanel = document.querySelector('#settingsPanel.show');
        const settingsButton = document.querySelector('#settingsPanel .close-btn');

        if (settingsPanel && settingsButton &&
            !settingsPanel.contains(e.target) &&
            !settingsButton.contains(e.target)) {
            settingsPanel.classList.remove('show');
        }

        // 关闭历史记录面板
        const historyPanel = document.querySelector('#historyPanel.show');
        const historyButton = document.querySelector('#historyPanel .close-btn');

        if (historyPanel && historyButton &&
            !historyPanel.contains(e.target) &&
            !historyButton.contains(e.target)) {
            historyPanel.classList.remove('show');
        }
    });

    // 黄色内容过滤开关事件绑定
    const yellowFilterToggle = document.getElementById('yellowFilterToggle');
    if (yellowFilterToggle) {
        yellowFilterToggle.addEventListener('change', function (e) {
            localStorage.setItem('yellowFilterEnabled', e.target.checked);
            window.CloudSync?.markUserConfigUpdated?.('prefs');

            // 控制黄色内容接口的显示状态
            const adultdiv = document.getElementById('adultdiv');
            if (adultdiv) {
                if (e.target.checked === true) {
                    adultdiv.style.display = 'none';
                } else if (e.target.checked === false) {
                    adultdiv.style.display = ''
                }
            } else {
                // 添加成人API列表
                addAdultAPI();
            }
        });
    }

    // 广告过滤开关事件绑定
    const adFilterToggle = document.getElementById('adFilterToggle');
    if (adFilterToggle) {
        adFilterToggle.addEventListener('change', function (e) {
            localStorage.setItem(PLAYER_CONFIG.adFilteringStorage, e.target.checked);
            window.CloudSync?.markUserConfigUpdated?.('prefs');
        });
    }
}

// 重置搜索区域
function resetSearchArea() {
    // 取消进行中的搜索更新
    currentSearchSeq++;
    currentSearchResults = [];
    currentSearchGroups = [];
    visibleSearchCount = RESULTS_PAGE_SIZE;
    suppressNextSuggest = true;
    hideSearchSuggest();

    // 清理搜索结果
    document.getElementById('results').innerHTML = '';
    document.getElementById('searchInput').value = '';

    const loadMoreContainer = document.getElementById('loadMoreContainer');
    if (loadMoreContainer) loadMoreContainer.classList.add('hidden');
    const progressEl = document.getElementById('searchProgressStatus');
    if (progressEl) {
        progressEl.textContent = '';
        progressEl.classList.add('hidden');
    }

    // 恢复搜索区域的样式
    document.getElementById('searchArea').classList.add('flex-1');
    document.getElementById('searchArea').classList.remove('mb-8');
    document.getElementById('resultsArea').classList.add('hidden');

    // 确保页脚正确显示，移除相对定位
    const footer = document.querySelector('.footer');
    if (footer) {
        footer.style.position = '';
    }

    // 恢复继续观看、追剧收藏与豆瓣推荐区域
    renderContinueWatching();
    if (window.FavoritesManager && typeof window.FavoritesManager.renderHomeSection === 'function') {
        window.FavoritesManager.renderHomeSection();
    }
    if (typeof updateDoubanVisibility === 'function') {
        updateDoubanVisibility();
    }

    // 重置URL为主页
    try {
        window.history.pushState(
            {},
            `LibreTV - 免费在线视频搜索与观看平台`,
            `/`
        );
        document.title = `LibreTV - 免费在线视频搜索与观看平台`;
    } catch (e) {
        console.error('更新浏览器历史失败:', e);
    }
}

// 获取自定义API信息
function getCustomApiInfo(customApiIndex) {
    const index = parseInt(customApiIndex);
    if (isNaN(index) || index < 0 || index >= customAPIs.length) {
        return null;
    }
    return customAPIs[index];
}

// 客户端同名影片聚合（与 edge-lib/search-core.js 逻辑一致，作为回退模式）
function groupSearchResultsClient(items) {
    const normKey = (title) => {
        if (!title) return '';
        const base = String(title).toLowerCase().trim()
            .replace(/[（(\[【][^）)\]】]*(?:国语|粤语|双语|中字|修复|重映|4k|1080p|720p|hd|bd|tc|ts|抢先|未删减|完整版|加长版|导演剪辑|台版|港版|日版)[^）)\]】]*[）)\]】]/gi, '');
        return (window.SearchUtils && window.SearchUtils.normalizeSearchText)
            ? window.SearchUtils.normalizeSearchText(base)
            : base.replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
    };
    const parseYear = (v) => {
        const y = parseInt(v, 10);
        return (!isNaN(y) && y >= 1900 && y <= 2035) ? y : 0;
    };

    const buckets = new Map();
    for (const item of items) {
        if (!item || !item.vod_name) continue;
        const baseKey = normKey(item.vod_name);
        if (!baseKey) continue;
        const itemYear = parseYear(item.vod_year);
        const entry = {
            source_code: item.source_code || '',
            source_name: item.source_name || item.source_code || '未知源',
            vod_id: item.vod_id != null ? String(item.vod_id) : '',
            vod_name: String(item.vod_name),
            vod_pic: item.vod_pic || '',
            vod_year: item.vod_year ? String(item.vod_year) : '',
            type_name: item.type_name ? String(item.type_name) : '',
            vod_remarks: item.vod_remarks ? String(item.vod_remarks) : '',
            api_url: item.api_url || undefined,
            score: item._relevanceScore || item.score || 0
        };

        let candidates = buckets.get(baseKey);
        if (!candidates) {
            candidates = [];
            buckets.set(baseKey, candidates);
        }

        let targetGroup = null;
        for (const g of candidates) {
            const gYear = parseYear(g.year);
            if (itemYear > 0 && gYear > 0 && Math.abs(itemYear - gYear) > 2) continue;
            targetGroup = g;
            break;
        }

        if (!targetGroup) {
            targetGroup = {
                groupKey: itemYear > 0 ? `${baseKey}::${itemYear}` : baseKey,
                title: entry.vod_name,
                pic: entry.vod_pic.startsWith('http') ? entry.vod_pic : '',
                year: entry.vod_year,
                type: entry.type_name,
                remarks: entry.vod_remarks,
                score: entry.score,
                sourceCount: 0,
                sources: []
            };
            candidates.push(targetGroup);
        }

        if (targetGroup.sources.some(s => s.source_code === entry.source_code && s.vod_id === entry.vod_id)) {
            continue;
        }
        targetGroup.sources.push(entry);
        if (entry.score > targetGroup.score) {
            targetGroup.score = entry.score;
            targetGroup.title = entry.vod_name;
        }
        if (!targetGroup.pic && entry.vod_pic.startsWith('http')) targetGroup.pic = entry.vod_pic;
        if (!targetGroup.year && entry.vod_year) targetGroup.year = entry.vod_year;
        if (!targetGroup.type && entry.type_name) targetGroup.type = entry.type_name;
        if (!targetGroup.remarks && entry.vod_remarks) targetGroup.remarks = entry.vod_remarks;
    }

    const groups = [];
    for (const candidates of buckets.values()) {
        for (const g of candidates) {
            g.sources.sort((a, b) => (b.score || 0) - (a.score || 0));
            g.sourceCount = g.sources.length;
            groups.push(g);
        }
    }
    groups.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.sourceCount !== a.sourceCount) return b.sourceCount - a.sourceCount;
        return parseYear(b.year) - parseYear(a.year);
    });
    return groups;
}

// 构建聚合影视卡片HTML
function buildGroupCardHTML(group, groupIndex) {
    const safeTitle = escapeHtmlStr(group.title || '未知影片');
    const safeRemarks = escapeHtmlStr(group.remarks || '');
    const safeType = escapeHtmlStr(group.type || '');
    const safeYear = escapeHtmlStr(group.year || '');
    const hasCover = group.pic && group.pic.startsWith('http');
    const sourceCount = group.sourceCount || (group.sources ? group.sources.length : 1);
    const sourceBadgeCls = sourceCount >= 2
        ? 'bg-gradient-to-r from-cyan-500 to-blue-500 text-white shadow-sm'
        : 'bg-white/15 text-gray-200';
    const sourceChips = (group.sources || []).slice(0, 3).map(s =>
        `<span class="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-gray-300 truncate max-w-[78px]">${escapeHtmlStr(s.source_name)}</span>`
    ).join('');
    const moreChip = sourceCount > 3 ? `<span class="text-[10px] text-gray-400">+${sourceCount - 3}</span>` : '';

    return `
        <div class="card-hover movie-group-card rounded-xl overflow-hidden cursor-pointer h-full"
             data-group-index="${groupIndex}">
            <div class="flex h-full">
                <div class="relative flex-shrink-0 search-card-img-container bg-slate-900/90 overflow-hidden">
                    <img src="${hasCover ? escapeHtmlStr(group.pic) : 'image/nomedia.png'}" alt="${safeTitle}"
                         class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                         onerror="this.onerror=null; this.src='image/nomedia.png'; this.classList.add('object-contain');"
                         loading="lazy">
                    <div class="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent"></div>
                    <span class="absolute top-1.5 left-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${sourceBadgeCls}">
                        ${sourceCount} 源
                    </span>
                    ${safeRemarks ? `<span class="absolute bottom-1.5 left-1.5 right-1.5 text-[10px] text-white/95 truncate drop-shadow">${safeRemarks}</span>` : ''}
                </div>

                <div class="p-2.5 flex flex-col flex-grow min-w-0">
                    <div class="flex-grow">
                        <h3 class="font-semibold text-sm text-white mb-2 break-words line-clamp-2" title="${safeTitle}">${safeTitle}</h3>
                        <div class="flex flex-wrap gap-1 mb-2">
                            ${safeType ? `<span class="text-[10px] py-0.5 px-1.5 rounded bg-blue-500/20 text-blue-300">${safeType}</span>` : ''}
                            ${safeYear ? `<span class="text-[10px] py-0.5 px-1.5 rounded bg-purple-500/20 text-purple-300">${safeYear}</span>` : ''}
                        </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-1 mt-1 pt-2 border-t border-white/10">
                        ${sourceChips}${moreChip}
                    </div>
                </div>
            </div>
        </div>
    `;
}

// 渲染当前分页内的聚合搜索结果
function renderSearchResultsSlice() {
    const resultsDiv = document.getElementById('results');
    const searchResultsCount = document.getElementById('searchResultsCount');
    const loadMoreContainer = document.getElementById('loadMoreContainer');
    const loadMoreBtn = document.getElementById('loadMoreBtn');
    if (!resultsDiv) return;

    const total = currentSearchGroups.length;
    if (searchResultsCount) {
        searchResultsCount.textContent = total;
    }

    if (total === 0) {
        resultsDiv.innerHTML = `
            <div class="col-span-full text-center py-16">
                <svg class="mx-auto h-12 w-12 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                          d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <h3 class="mt-2 text-lg font-medium text-gray-400">没有找到匹配的结果</h3>
                <p class="mt-1 text-sm text-gray-500">请尝试其他关键词或点击设置中的“一键测速筛选”更换数据源</p>
            </div>
        `;
        if (loadMoreContainer) loadMoreContainer.classList.add('hidden');
        return;
    }

    const slice = currentSearchGroups.slice(0, visibleSearchCount);
    resultsDiv.innerHTML = slice.map((group, idx) => buildGroupCardHTML(group, idx)).join('');

    if (loadMoreContainer && loadMoreBtn) {
        if (total > visibleSearchCount) {
            loadMoreBtn.textContent = `加载更多（已显示 ${slice.length} / ${total} 部）`;
            loadMoreContainer.classList.remove('hidden');
        } else {
            loadMoreContainer.classList.add('hidden');
        }
    }
}

function loadMoreResults() {
    if (visibleSearchCount >= currentSearchGroups.length) return;
    visibleSearchCount += RESULTS_PAGE_SIZE;
    renderSearchResultsSlice();
}

// 搜索功能 - 优先走 Cloudflare 边缘单接口聚合，不可用时无缝回退前端并发搜索
async function search(extraAliases = []) {
    try {
        if (window.ensurePasswordProtection) {
            window.ensurePasswordProtection();
        } else if (window.isPasswordProtected && window.isPasswordVerified) {
            if (window.isPasswordProtected() && !window.isPasswordVerified()) {
                showPasswordModal && showPasswordModal();
                return;
            }
        }
    } catch (error) {
        console.warn('Password protection check failed:', error.message);
        return;
    }

    const query = document.getElementById('searchInput').value.trim();
    if (!query) {
        showToast('请输入搜索内容', 'info');
        return;
    }
    const tvSelectedAPIs = selectedAPIs.filter(id => {
        if (id.startsWith('custom_')) {
            const info = getCustomApiInfo(id.replace('custom_', ''));
            return info && !info.isAdult;
        }
        return API_SITES[id] && !API_SITES[id].adult;
    });
    if (tvSelectedAPIs.length === 0) {
        showToast('当前未选择常规影视源，请在设置中勾选常规源（成人源请前往顶部「🔞 专区」）', 'warning');
        return;
    }

    hideSearchSuggest();
    const searchSeq = ++currentSearchSeq;
    const totalSources = tvSelectedAPIs.length;
    const yellowFilterEnabled = localStorage.getItem('yellowFilterEnabled') === 'true';
    const banned = [
        '伦理', '理论片', '三级', '福利', '里番', '门事件', '萝莉', '制服诱惑', '国产传媒',
        'cosplay', '黑丝', '无码', '有码', 'swag', '网红主播', '色情', '情色', '同性片',
        '成人', '限制级', '写真', '18+'
    ];
    const aliases = Array.isArray(extraAliases)
        ? extraAliases.map(a => String(a || '').trim()).filter(a => a && a.toLowerCase() !== query.toLowerCase()).slice(0, 3)
        : [];

    currentSearchResults = [];
    currentSearchGroups = [];
    visibleSearchCount = RESULTS_PAGE_SIZE;

    const progressEl = document.getElementById('searchProgressStatus');
    const resultsDiv = document.getElementById('results');
    const loadMoreContainer = document.getElementById('loadMoreContainer');

    showLoading();
    if (loadMoreContainer) loadMoreContainer.classList.add('hidden');
    saveSearchHistory(query);

    document.getElementById('searchArea').classList.remove('flex-1');
    document.getElementById('searchArea').classList.add('mb-8');
    document.getElementById('resultsArea').classList.remove('hidden');

    const doubanArea = document.getElementById('doubanArea');
    if (doubanArea) doubanArea.classList.add('hidden');
    const cwArea = document.getElementById('continueWatchingArea');
    if (cwArea) cwArea.classList.add('hidden');
    const favArea = document.getElementById('favoritesArea');
    if (favArea) favArea.classList.add('hidden');
    const heroArea = document.getElementById('heroBannerArea');
    if (heroArea) heroArea.classList.add('hidden');
    const quickCats = document.getElementById('homeQuickCategories');
    if (quickCats) quickCats.classList.add('hidden');

    if (progressEl) {
        progressEl.textContent = '边缘聚合搜索中...';
        progressEl.classList.remove('hidden');
    }
    if (resultsDiv) resultsDiv.innerHTML = '';

    // 1. 优先尝试 Cloudflare Edge 单接口聚合搜索
    let edgeSucceeded = false;
    try {
        const builtinSources = tvSelectedAPIs.filter(id => !id.startsWith('custom_'));
        const customSourceObjs = tvSelectedAPIs
            .filter(id => id.startsWith('custom_'))
            .map(id => {
                const idx = id.replace('custom_', '');
                const info = getCustomApiInfo(idx);
                return info ? { id, name: info.name, url: info.url } : null;
            })
            .filter(Boolean);

        const params = new URLSearchParams({
            q: query,
            sources: builtinSources.join(','),
            yellowFilter: String(yellowFilterEnabled)
        });
        if (aliases.length > 0) params.set('aliases', aliases.join(','));
        if (customSourceObjs.length > 0) params.set('custom', JSON.stringify(customSourceObjs));

        const rawEdgeUrl = `/edge/search?${params.toString()}`;
        const signedEdgeUrl = window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(rawEdgeUrl)
            : rawEdgeUrl;

        const controller = new AbortController();
        const edgeTimer = setTimeout(() => controller.abort(), 9500);
        const edgeResp = await fetch(signedEdgeUrl, { signal: controller.signal });
        clearTimeout(edgeTimer);

        if (edgeResp.ok) {
            const edgeData = await edgeResp.json();
            if (searchSeq !== currentSearchSeq) return;
            if (edgeData && Array.isArray(edgeData.groups)) {
                edgeSucceeded = true;
                currentSearchGroups = edgeData.groups;
                renderSearchResultsSlice();
                hideLoading();

                try {
                    const encodedQuery = encodeURIComponent(query);
                    window.history.pushState({ search: query }, `搜索: ${query} - LibreTV`, `/s=${encodedQuery}`);
                    document.title = `搜索: ${query} - LibreTV`;
                } catch (e) {}

                if (progressEl) {
                    const okCount = Array.isArray(edgeData.sourceStats) ? edgeData.sourceStats.filter(s => s.ok).length : totalSources;
                    const secs = edgeData.tookMs ? (edgeData.tookMs / 1000).toFixed(2) : '0.00';
                    const cacheTag = edgeData.cached ? ' · 边缘缓存' : '';
                    progressEl.textContent = `${okCount}/${totalSources} 个源 · ${secs}s${cacheTag}`;
                    progressEl.classList.remove('hidden');
                }
                return;
            }
        }
    } catch (edgeErr) {
        console.info('边缘聚合搜索不可用，自动回退前端并发搜索:', edgeErr?.message || edgeErr);
    }

    if (edgeSucceeded || searchSeq !== currentSearchSeq) return;

    // 2. 无缝回退：前端增量并发搜索 + 客户端同名聚合
    let completedSources = 0;
    let loadingHidden = false;
    let urlUpdated = false;
    const seenKeys = new Set();

    if (progressEl) {
        progressEl.textContent = `搜索中 0/${totalSources} 个源...`;
        progressEl.classList.remove('hidden');
    }

    try {
        const searchPromises = tvSelectedAPIs.map(async (apiId) => {
            try {
                const results = await searchByAPIAndKeyWord(apiId, query);
                if (searchSeq !== currentSearchSeq) return;

                completedSources++;
                let addedAny = false;

                if (Array.isArray(results) && results.length > 0) {
                    for (const item of results) {
                        if (yellowFilterEnabled) {
                            const typeName = String(item.type_name || '').toLowerCase();
                            if (banned.some(keyword => typeName.includes(keyword)) || /\bav\b/i.test(typeName)) continue;
                        }
                        const key = `${item.source_code}_${item.vod_id}`;
                        if (seenKeys.has(key)) continue;
                        seenKeys.add(key);
                        currentSearchResults.push(item);
                        addedAny = true;
                    }
                }

                if (addedAny) {
                    currentSearchGroups = groupSearchResultsClient(currentSearchResults);
                    renderSearchResultsSlice();

                    if (!loadingHidden) {
                        hideLoading();
                        loadingHidden = true;
                    }
                    if (!urlUpdated) {
                        urlUpdated = true;
                        try {
                            const encodedQuery = encodeURIComponent(query);
                            window.history.pushState(
                                { search: query },
                                `搜索: ${query} - LibreTV`,
                                `/s=${encodedQuery}`
                            );
                            document.title = `搜索: ${query} - LibreTV`;
                        } catch (e) {
                            console.error('更新浏览器历史失败:', e);
                        }
                    }
                }

                if (progressEl) {
                    if (completedSources < totalSources) {
                        progressEl.textContent = `搜索中 ${completedSources}/${totalSources} 个源...`;
                        progressEl.classList.remove('hidden');
                    } else {
                        progressEl.textContent = '';
                        progressEl.classList.add('hidden');
                    }
                }
            } catch (err) {
                console.warn(`源 ${apiId} 搜索异常:`, err);
                if (searchSeq === currentSearchSeq) {
                    completedSources++;
                    if (progressEl && completedSources >= totalSources) {
                        progressEl.textContent = '';
                        progressEl.classList.add('hidden');
                    }
                }
            }
        });

        await Promise.all(searchPromises);

        if (searchSeq !== currentSearchSeq) return;

        if (currentSearchGroups.length === 0) {
            renderSearchResultsSlice();
        }
    } catch (error) {
        console.error('搜索错误:', error);
        if (error.name === 'AbortError') {
            showToast('搜索请求超时，请检查网络连接', 'error');
        } else {
            showToast('搜索请求失败，请稍后重试', 'error');
        }
    } finally {
        if (searchSeq === currentSearchSeq) {
            if (!loadingHidden) {
                hideLoading();
            }
            if (progressEl) {
                progressEl.textContent = '';
                progressEl.classList.add('hidden');
            }
        }
    }
}

// 切换清空按钮的显示状态
function toggleClearButton() {
    const searchInput = document.getElementById('searchInput');
    const clearButton = document.getElementById('clearSearchInput');
    if (searchInput.value !== '') {
        clearButton.classList.remove('hidden');
    } else {
        clearButton.classList.add('hidden');
    }
}

// 清空搜索框内容
function clearSearchInput() {
    const searchInput = document.getElementById('searchInput');
    searchInput.value = '';
    const clearButton = document.getElementById('clearSearchInput');
    clearButton.classList.add('hidden');
}

// 劫持搜索框的value属性以同步清除按钮显示（不再派发伪 input 事件避免误弹搜索联想）
function hookInput() {
    const input = document.getElementById('searchInput');
    if (!input) return;
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

    Object.defineProperty(input, 'value', {
        get: function () {
            const originalValue = descriptor.get.call(this);
            return originalValue != null ? String(originalValue) : '';
        },
        set: function (value) {
            const strValue = String(value);
            descriptor.set.call(this, strValue);
            if (typeof toggleClearButton === 'function') {
                toggleClearButton();
            }
        }
    });

    input.value = '';
}
document.addEventListener('DOMContentLoaded', hookInput);

function buildDetailApiParams(sourceCode) {
    if (sourceCode.startsWith('custom_')) {
        const customIndex = sourceCode.replace('custom_', '');
        const customApi = getCustomApiInfo(customIndex);
        if (!customApi) return null;
        if (customApi.detail) {
            return '&customApi=' + encodeURIComponent(customApi.url) + '&customDetail=' + encodeURIComponent(customApi.detail) + '&source=custom';
        }
        return '&customApi=' + encodeURIComponent(customApi.url) + '&source=custom';
    }
    return '&source=' + encodeURIComponent(sourceCode);
}

function saveGroupSourcesForPlayer(group, currentTitle) {
    try {
        const sources = (group && Array.isArray(group.sources)) ? group.sources : [];
        const payload = {
            title: currentTitle || group?.title || '',
            sources
        };
        if (group && group._probedMap && group._probedAt) {
            payload.probedResults = Array.from(group._probedMap.values()).filter(r => r && r.ok);
            payload.probedAt = group._probedAt;
        }
        localStorage.setItem('currentGroupSources', JSON.stringify(payload));
    } catch (e) {}
}

// 多源聚合详情弹窗：顶部源切换标签 + 一键智能选最快源播放
async function showGroupDetails(groupIndex) {
    const group = currentSearchGroups[groupIndex];
    if (!group || !Array.isArray(group.sources) || group.sources.length === 0) return;

    if (window.isPasswordProtected && window.isPasswordVerified) {
        if (window.isPasswordProtected() && !window.isPasswordVerified()) {
            showPasswordModal && showPasswordModal();
            return;
        }
    }

    activeDetailGroup = group;
    activeDetailSourceIdx = 0;
    await renderGroupDetailSource(0);
}
window.showGroupDetails = showGroupDetails;

async function switchGroupDetailTab(srcIdx) {
    if (!activeDetailGroup || !activeDetailGroup.sources[srcIdx]) return;
    activeDetailSourceIdx = srcIdx;
    await renderGroupDetailSource(srcIdx);
}
window.switchGroupDetailTab = switchGroupDetailTab;

function renderResolutionBadgeHtml(resolution) {
    const res = String(resolution || '').trim().toUpperCase();
    if (!res) return '';
    let cls = 'res-badge-sd';
    if (res === '4K' || res === '2160P') cls = 'res-badge-4k';
    else if (res === '1080P') cls = 'res-badge-1080';
    else if (res === '720P') cls = 'res-badge-720';
    return `<span class="res-badge ${cls}">${escapeHtmlStr(res)}</span>`;
}

function formatBitrateText(probeResult) {
    if (!probeResult) return '';
    const kbps = Number(probeResult.bitrateKbps) || 0;
    if (probeResult.isDirectVideo && kbps <= 0) return '原画';
    if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)}M`;
    if (kbps > 0) return `${Math.round(kbps)}K`;
    return '';
}

function renderBitrateBadgeHtml(probeResult) {
    const text = formatBitrateText(probeResult);
    if (!text) return '';
    const kbps = Number(probeResult?.bitrateKbps) || 0;
    let cls = 'res-bitrate-low';
    if (probeResult?.isDirectVideo || kbps >= 8000) cls = 'res-bitrate-ultra';
    else if (kbps >= 3500) cls = 'res-bitrate-high';
    else if (kbps >= 1800) cls = 'res-bitrate-mid';
    return `<span class="res-badge ${cls} ml-1">${escapeHtmlStr(text)}</span>`;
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

function updateModalSourceTabBadge(idx, probeResult) {
    const el = document.getElementById(`modal_src_res_${idx}`);
    if (!el || !probeResult) return;
    if (!probeResult.ok) {
        el.innerHTML = `<span class="res-badge res-status-err">不可用</span>`;
        return;
    }
    const resBadge = renderResolutionBadgeHtml(probeResult.resolution);
    const bitrateBadge = renderBitrateBadgeHtml(probeResult);
    const msText = probeResult.ms >= 0 ? `<span class="text-[10px] opacity-80 ml-1">${probeResult.ms}ms</span>` : '';
    el.innerHTML = `${resBadge}${bitrateBadge}${msText}`;
}

const DETAIL_PROBE_TTL_MS = 5 * 60 * 1000;

async function probeActiveDetailGroupQualities(group) {
    if (!group || !Array.isArray(group.sources) || group.sources.length === 0) return;
    if (group._probedAt && (Date.now() - group._probedAt < DETAIL_PROBE_TTL_MS) && group._probedMap) {
        if (activeDetailGroup === group) {
            group.sources.forEach((s, idx) => {
                const matched = group._probedMap.get(`${s.source_code}::${s.vod_id}`);
                if (matched) updateModalSourceTabBadge(idx, matched);
            });
        }
        return;
    }
    if (group._probePromise) return group._probePromise;
    group._probeStarted = true;
    const candidates = group.sources.slice(0, 6);

    group._probePromise = (async () => {
        try {
            const detailMap = group._detailMap instanceof Map ? group._detailMap : new Map();
            const detailResults = await Promise.all(candidates.map(async (src, idx) => {
                try {
                    const key = `${src.source_code}::${src.vod_id}`;
                    const cached = detailMap.get(key);
                    if (cached && Array.isArray(cached.episodes) && cached.episodes.length > 0) {
                        return { idx, src, firstUrl: cached.episodes[0], detail: cached };
                    }
                    const apiParams = buildDetailApiParams(src.source_code);
                    if (!apiParams) return null;
                    const resp = await fetch(`/api/detail?id=${encodeURIComponent(src.vod_id)}${apiParams}`);
                    if (!resp.ok) return null;
                    const data = await resp.json();
                    if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) return null;
                    const entry = {
                        src,
                        episodes: data.episodes,
                        episodeLabels: Array.isArray(data.episodeLabels) ? data.episodeLabels : [],
                        isVariety: Boolean(data.videoInfo?.isVariety),
                        firstUrl: data.episodes[0],
                        title: data.videoInfo?.title || src.vod_name || group.title
                    };
                    detailMap.set(key, entry);
                    return { idx, src, firstUrl: entry.firstUrl, detail: entry };
                } catch {
                    return null;
                }
            }));
            group._detailMap = detailMap;

            const valid = detailResults.filter(Boolean);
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
                        url: v.firstUrl
                    }))
                })
            });
            if (!probeResp.ok) return;
            const probeData = await probeResp.json();
            const probedMap = new Map();
            for (const r of (probeData.results || [])) {
                probedMap.set(`${r.source_code}::${r.vod_id}`, r);
            }
            group._probedMap = probedMap;
            group._probedAt = Date.now();

            if (activeDetailGroup === group) {
                group.sources.forEach((s, idx) => {
                    const matched = probedMap.get(`${s.source_code}::${s.vod_id}`);
                    if (matched) updateModalSourceTabBadge(idx, matched);
                });
            }
        } catch {
            // 后台清晰度探测失败不影响正常选集
        } finally {
            group._probePromise = null;
        }
    })();

    return group._probePromise;
}

async function smartPlayGroup() {
    if (!activeDetailGroup || !Array.isArray(activeDetailGroup.sources) || activeDetailGroup.sources.length === 0) return;
    const group = activeDetailGroup;
    const candidates = group.sources.slice(0, 6);
    const pref = localStorage.getItem('preferredQuality') || 'highest';
    showLoading(pref === 'auto' ? '正在筛选最快可用播放源...' : '正在探测各源真实清晰度与速度...');

    try {
        // 优先等待或复用弹窗内已触发的探测结果，避免重复请求
        if (group._probePromise) {
            await group._probePromise;
        } else if (!(group._probedAt && (Date.now() - group._probedAt < DETAIL_PROBE_TTL_MS) && group._probedMap)) {
            await probeActiveDetailGroupQualities(group);
        }

        const detailMap = group._detailMap instanceof Map ? group._detailMap : new Map();
        const valid = [];
        for (const src of candidates) {
            const key = `${src.source_code}::${src.vod_id}`;
            if (detailMap.has(key)) valid.push(detailMap.get(key));
        }

        // 若仍无详情缓存，兜底拉取一次
        if (valid.length === 0) {
            const fetched = await Promise.all(candidates.map(async (src) => {
                try {
                    const apiParams = buildDetailApiParams(src.source_code);
                    if (!apiParams) return null;
                    const resp = await fetch(`/api/detail?id=${encodeURIComponent(src.vod_id)}${apiParams}`);
                    if (!resp.ok) return null;
                    const data = await resp.json();
                    if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) return null;
                    return {
                        src,
                        episodes: data.episodes,
                        episodeLabels: Array.isArray(data.episodeLabels) ? data.episodeLabels : [],
                        isVariety: Boolean(data.videoInfo?.isVariety),
                        firstUrl: data.episodes[0],
                        title: data.videoInfo?.title || src.vod_name || group.title
                    };
                } catch {
                    return null;
                }
            }));
            for (const f of fetched) if (f) valid.push(f);
        }

        if (valid.length === 0) {
            showToast('所有候选源暂未返回播放地址', 'error');
            return;
        }

        let chosen = valid[0];
        if (group._probedMap instanceof Map) {
            const okResults = Array.from(group._probedMap.values()).filter(r => r && r.ok);
            okResults.sort((a, b) => {
                if (pref === 'auto') {
                    const msDiff = (a.ms >= 0 ? a.ms : 999999) - (b.ms >= 0 ? b.ms : 999999);
                    if (msDiff !== 0) return msDiff;
                    return compareProbeByQuality(a, b);
                }
                return compareProbeByQuality(a, b);
            });
            const best = okResults[0];
            if (best) {
                const matched = valid.find(v => v.src.source_code === best.source_code && String(v.src.vod_id) === String(best.vod_id));
                if (matched) {
                    chosen = matched;
                    const label = [best.resolution, formatBitrateText(best), `${best.ms}ms`].filter(Boolean).join(' · ');
                    const desc = pref === 'auto' ? '最快源' : '最高码率源';
                    showToast(`已选中${desc}：${chosen.src.source_name}${label ? ` (${label})` : ''}`, 'success');
                }
            }
        }

        currentEpisodes = chosen.episodes;
        currentEpisodeLabels = chosen.episodeLabels || [];
        currentVideoIsVariety = Boolean(chosen.isVariety);
        currentEpisodeIndex = 0;
        currentVideoTitle = chosen.title;
        saveGroupSourcesForPlayer(group, chosen.title);
        playVideo(chosen.episodes[0], chosen.title, chosen.src.source_code, 0, chosen.src.vod_id);
    } finally {
        hideLoading();
    }
}
window.smartPlayGroup = smartPlayGroup;

async function renderGroupDetailSource(srcIdx) {
    const group = activeDetailGroup;
    const src = group?.sources[srcIdx];
    if (!group || !src) return;

    showLoading();
    try {
        const apiParams = buildDetailApiParams(src.source_code);
        if (!apiParams) {
            showToast('自定义API配置无效', 'error');
            return;
        }
        const response = await fetch(`/api/detail?id=${encodeURIComponent(src.vod_id)}${apiParams}`);
        const data = await response.json();

        const modal = document.getElementById('modal');
        const modalTitle = document.getElementById('modalTitle');
        const modalContent = document.getElementById('modalContent');

        const displayTitle = group.title || src.vod_name || '未知视频';
        modalTitle.innerHTML = `<span class="break-words">${escapeHtmlStr(displayTitle)}</span> <span class="text-sm font-normal text-cyan-300">(${group.sources.length} 个源)</span>`;
        currentVideoTitle = displayTitle;
        saveGroupSourcesForPlayer(group, displayTitle);

        const isFav = window.FavoritesManager ? window.FavoritesManager.isFavorited(displayTitle) : false;
        const preferHighQuality = (localStorage.getItem('preferredQuality') || 'highest') === 'highest';
        const smartPlayLabel = preferHighQuality ? '⚡ 自动选最高清源播放' : '⚡ 智能选最快源播放';
        const tabsHtml = `
            <div class="flex flex-wrap items-center justify-between gap-2 mb-4 pb-3 border-b border-white/10">
                <div class="flex flex-wrap gap-1.5">
                    ${group.sources.map((s, idx) => `
                        <button type="button" onclick="switchGroupDetailTab(${idx})"
                                class="px-3 py-1.5 rounded-lg text-xs font-medium transition-all flex items-center gap-1 ${idx === srcIdx ? 'bg-cyan-500 text-white shadow-sm' : 'bg-white/10 text-gray-300 hover:bg-white/20'}">
                            <span>${escapeHtmlStr(s.source_name)}${s.vod_remarks ? ` <span class="opacity-75">· ${escapeHtmlStr(s.vod_remarks)}</span>` : ''}</span>
                            <span id="modal_src_res_${idx}" class="ml-0.5"></span>
                        </button>
                    `).join('')}
                </div>
                <div class="flex items-center gap-2 flex-shrink-0">
                    <button type="button" id="modalFavoriteBtn" onclick="toggleModalFavorite('${src.source_code}', '${src.vod_id}')"
                            class="px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${isFav ? 'bg-amber-500/20 border-amber-400/50 text-amber-300' : 'bg-white/10 border-white/15 text-gray-200 hover:bg-white/20'}">
                        ${isFav ? '★ 已追剧' : '☆ 追剧'}
                    </button>
                    <button type="button" onclick="smartPlayGroup()"
                            class="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-black shadow-md transition-all flex items-center gap-1 flex-shrink-0">
                        ${smartPlayLabel}
                    </button>
                </div>
            </div>
        `;

        if (data.episodes && data.episodes.length > 0) {
            let detailInfoHtml = '';
            if (data.videoInfo) {
                const descriptionText = data.videoInfo.desc ? data.videoInfo.desc.replace(/<[^>]+>/g, '').trim() : '';
                const hasGridContent = data.videoInfo.type || data.videoInfo.year || data.videoInfo.area || data.videoInfo.director || data.videoInfo.actor || data.videoInfo.remarks;
                if (hasGridContent || descriptionText) {
                    detailInfoHtml = `
                        <div class="modal-detail-info mb-4 text-sm text-gray-300">
                            ${hasGridContent ? `
                            <div class="detail-grid">
                                ${data.videoInfo.type ? `<div class="detail-item"><span class="detail-label text-gray-400">类型:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.type)}</span></div>` : ''}
                                ${data.videoInfo.year ? `<div class="detail-item"><span class="detail-label text-gray-400">年份:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.year)}</span></div>` : ''}
                                ${data.videoInfo.area ? `<div class="detail-item"><span class="detail-label text-gray-400">地区:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.area)}</span></div>` : ''}
                                ${data.videoInfo.director ? `<div class="detail-item"><span class="detail-label text-gray-400">导演:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.director)}</span></div>` : ''}
                                ${data.videoInfo.actor ? `<div class="detail-item"><span class="detail-label text-gray-400">主演:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.actor)}</span></div>` : ''}
                                ${data.videoInfo.remarks ? `<div class="detail-item"><span class="detail-label text-gray-400">备注:</span> <span class="detail-value">${escapeHtmlStr(data.videoInfo.remarks)}</span></div>` : ''}
                            </div>` : ''}
                            ${descriptionText ? `
                            <div class="detail-desc mt-2">
                                <p class="detail-label text-gray-400">简介:</p>
                                <p class="detail-desc-content text-gray-300 leading-relaxed">${escapeHtmlStr(descriptionText)}</p>
                            </div>` : ''}
                        </div>
                    `;
                }
            }

            currentEpisodes = data.episodes;
            currentEpisodeLabels = Array.isArray(data.episodeLabels) ? data.episodeLabels : [];
            currentVideoIsVariety = Boolean(
                data.videoInfo?.isVariety || /综艺|真人秀|脱口秀|晚会/i.test(data.videoInfo?.type || group?.type || '')
            );
            const mainCount = currentVideoIsVariety
                ? countVarietyMainEpisodes(currentEpisodes.length, currentEpisodeLabels)
                : currentEpisodes.length;
            const hasVarietyExtras = currentVideoIsVariety && mainCount > 0 && mainCount < currentEpisodes.length;
            varietyMainOnly = hasVarietyExtras;
            activeModalEpChunk = 0;
            currentEpisodeIndex = 0;

            const countText = currentVideoIsVariety
                ? (hasVarietyExtras ? `共 ${mainCount} 期正片 / ${currentEpisodes.length} 项` : `共 ${currentEpisodes.length} 期`)
                : `共 ${currentEpisodes.length} 集`;

            const varietyFilterHtml = hasVarietyExtras ? `
                <div class="flex items-center gap-1" id="modalVarietyFilterBar">
                    <button type="button" id="modalVarietyMainBtn" onclick="setModalVarietyFilter(true, '${src.source_code}', '${src.vod_id}')"
                            class="px-2.5 py-1 rounded-lg text-xs border transition-colors ${varietyMainOnly ? 'bg-cyan-500 text-black border-cyan-400 font-semibold' : 'bg-white/10 text-gray-300 border-white/10 hover:bg-white/20'}">
                        正片期 (${mainCount})
                    </button>
                    <button type="button" id="modalVarietyAllBtn" onclick="setModalVarietyFilter(false, '${src.source_code}', '${src.vod_id}')"
                            class="px-2.5 py-1 rounded-lg text-xs border transition-colors ${!varietyMainOnly ? 'bg-cyan-500 text-black border-cyan-400 font-semibold' : 'bg-white/10 text-gray-300 border-white/10 hover:bg-white/20'}">
                        全部 (${currentEpisodes.length})
                    </button>
                </div>
            ` : '';

            modalContent.innerHTML = `
                ${tabsHtml}
                ${detailInfoHtml}
                <div class="flex flex-wrap items-center justify-between mb-4 gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                        <button onclick="toggleEpisodeOrder('${src.source_code}', '${src.vod_id}')"
                                class="px-3 py-1.5 bg-white/10 hover:bg-white/20 border border-white/10 rounded-lg text-sm transition-colors flex items-center gap-1">
                            <svg class="w-4 h-4 transform ${episodesReversed ? 'rotate-180' : ''}" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 14l-7 7m0 0l-7-7m7 7V3"></path>
                            </svg>
                            <span>${episodesReversed ? '正序排列' : '倒序排列'}</span>
                        </button>
                        ${varietyFilterHtml}
                        <span class="text-gray-400 text-sm">${countText}</span>
                    </div>
                    <button onclick="copyLinks()" class="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm transition-colors">
                        复制链接
                    </button>
                </div>
                <div id="episodesGrid" class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2">
                    ${renderEpisodes(displayTitle, src.source_code, src.vod_id)}
                </div>
            `;
            updateModalEpisodeGridLayout();
        } else {
            modalContent.innerHTML = `
                ${tabsHtml}
                <div class="text-center py-8">
                    <div class="text-red-400 mb-2">❌ 该源暂未找到播放资源</div>
                    <div class="text-gray-500 text-sm">请点击上方切换其他源，或使用“智能选最快源播放”</div>
                </div>
            `;
        }

        modal.classList.remove('hidden');

        // 渲染已缓存的清晰度探测徽章，或启动后台异步探测
        if (group._probedMap instanceof Map) {
            group.sources.forEach((s, idx) => {
                const matched = group._probedMap.get(`${s.source_code}::${s.vod_id}`);
                if (matched) updateModalSourceTabBadge(idx, matched);
            });
        } else {
            probeActiveDetailGroupQualities(group);
        }
    } catch (error) {
        console.error('获取详情错误:', error);
        showToast('获取详情失败，请稍后重试', 'error');
    } finally {
        hideLoading();
    }
}

// 兼容旧单源调用
async function showDetails(id, vod_name, sourceCode) {
    activeDetailGroup = {
        groupKey: `${sourceCode}_${id}`,
        title: vod_name || '未知视频',
        sources: [{ source_code: sourceCode, source_name: API_SITES[sourceCode]?.name || sourceCode, vod_id: id, vod_name }]
    };
    activeDetailSourceIdx = 0;
    await renderGroupDetailSource(0);
}

// 更新播放视频函数，直达 player.html 消除 watch.html 二次跳转延迟
function playVideo(url, vod_name, sourceCode, episodeIndex = 0, vodId = '') {
    // 密码保护校验
    if (window.isPasswordProtected && window.isPasswordVerified) {
        if (window.isPasswordProtected() && !window.isPasswordVerified()) {
            showPasswordModal && showPasswordModal();
            return;
        }
    }

    // 获取当前路径作为返回页面
    const currentPath = window.location.href;

    // 直接构建播放页面URL，消除 watch.html 中间跳转
    let playerUrl = `player.html?id=${encodeURIComponent(vodId || '')}&source=${encodeURIComponent(sourceCode || '')}&url=${encodeURIComponent(url)}&index=${episodeIndex}&title=${encodeURIComponent(vod_name || '')}&returnUrl=${encodeURIComponent(currentPath)}`;

    // 保存当前状态到localStorage（含同片多源信息供播放器自动切源）
    try {
        localStorage.setItem('currentVideoTitle', vod_name || '未知视频');
        localStorage.setItem('currentEpisodes', JSON.stringify(currentEpisodes));
        localStorage.setItem('currentEpisodeLabels', JSON.stringify(currentEpisodeLabels || []));
        localStorage.setItem('currentVideoIsVariety', String(Boolean(currentVideoIsVariety)));
        localStorage.setItem('currentEpisodeIndex', episodeIndex);
        localStorage.setItem('currentSourceCode', sourceCode || '');
        localStorage.setItem('lastPlayTime', Date.now());
        localStorage.setItem('lastSearchPage', currentPath);
        localStorage.setItem('lastPageUrl', currentPath);
        if (activeDetailGroup && Array.isArray(activeDetailGroup.sources)) {
            saveGroupSourcesForPlayer(activeDetailGroup, vod_name || activeDetailGroup.title);
        }
    } catch (e) {
        console.error('保存播放状态失败:', e);
    }

    // 在当前标签页中直接打开播放器
    window.location.href = playerUrl;
}

// 弹出播放器页面
function showVideoPlayer(url) {
    // 在打开播放器前，隐藏详情弹窗
    const detailModal = document.getElementById('modal');
    if (detailModal) {
        detailModal.classList.add('hidden');
    }
    // 临时隐藏搜索结果和豆瓣区域，防止高度超出播放器而出现滚动条
    document.getElementById('resultsArea').classList.add('hidden');
    document.getElementById('doubanArea').classList.add('hidden');
    // 在框架中打开播放页面
    videoPlayerFrame = document.createElement('iframe');
    videoPlayerFrame.id = 'VideoPlayerFrame';
    videoPlayerFrame.className = 'fixed w-full h-screen z-40';
    videoPlayerFrame.src = url;
    document.body.appendChild(videoPlayerFrame);
    // 将焦点移入iframe
    videoPlayerFrame.focus();
}

// 关闭播放器页面
function closeVideoPlayer(home = false) {
    videoPlayerFrame = document.getElementById('VideoPlayerFrame');
    if (videoPlayerFrame) {
        videoPlayerFrame.remove();
        // 恢复搜索结果显示
        document.getElementById('resultsArea').classList.remove('hidden');
        // 关闭播放器时也隐藏详情弹窗
        const detailModal = document.getElementById('modal');
        if (detailModal) {
            detailModal.classList.add('hidden');
        }
        // 如果启用豆瓣区域则显示豆瓣区域
        if (localStorage.getItem('doubanEnabled') === 'true') {
            document.getElementById('doubanArea').classList.remove('hidden');
        }
    }
    if (home) {
        // 刷新主页
        window.location.href = '/'
    }
}

// 播放上一集
function playPreviousEpisode(sourceCode) {
    if (currentEpisodeIndex > 0) {
        const prevIndex = currentEpisodeIndex - 1;
        const prevUrl = currentEpisodes[prevIndex];
        playVideo(prevUrl, currentVideoTitle, sourceCode, prevIndex);
    }
}

// 播放下一集
function playNextEpisode(sourceCode) {
    if (currentEpisodeIndex < currentEpisodes.length - 1) {
        const nextIndex = currentEpisodeIndex + 1;
        const nextUrl = currentEpisodes[nextIndex];
        playVideo(nextUrl, currentVideoTitle, sourceCode, nextIndex);
    }
}

// 处理播放器加载错误
function handlePlayerError() {
    hideLoading();
    showToast('视频播放加载失败，请尝试其他视频源', 'error');
}

// 辅助函数：分块渲染剧集（超过 50 集自动显示分段标签）
const MODAL_EP_CHUNK_SIZE = 50;
let activeModalEpChunk = 0;

function computeEpisodeChunks(total, chunkSize = 50) {
    const chunks = [];
    for (let start = 0; start < total; start += chunkSize) {
        const end = Math.min(total, start + chunkSize);
        chunks.push({ start, end, label: `${start + 1}-${end}` });
    }
    return chunks;
}
window.computeEpisodeChunks = computeEpisodeChunks;

function toggleModalFavorite(sourceCode, vodId) {
    if (!window.FavoritesManager || !activeDetailGroup) return;
    const title = activeDetailGroup.title || currentVideoTitle;
    const src = activeDetailGroup.sources.find(s => s.source_code === sourceCode) || activeDetailGroup.sources[0];
    const added = window.FavoritesManager.toggle({
        title,
        pic: activeDetailGroup.pic || src?.vod_pic || '',
        sourceCode: src?.source_code || sourceCode,
        sourceName: src?.source_name || API_SITES[sourceCode]?.name || sourceCode,
        vodId: src?.vod_id || vodId,
        episodeCount: currentEpisodes.length
    });
    const btn = document.getElementById('modalFavoriteBtn');
    if (btn) {
        btn.textContent = added ? '★ 已追剧' : '☆ 追剧';
        btn.className = `px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${added ? 'bg-amber-500/20 border-amber-400/50 text-amber-300' : 'bg-white/10 border-white/15 text-gray-200 hover:bg-white/20'}`;
    }
    showToast(added ? '已加入我的追剧' : '已取消追剧', 'info');
}
window.toggleModalFavorite = toggleModalFavorite;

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
    return raw;
}

function countVarietyMainEpisodes(total, labels) {
    let count = 0;
    for (let i = 0; i < total; i++) {
        if (!isVarietyExtraLabel(labels && labels[i])) count++;
    }
    return count;
}

function getVisibleEpisodeIndices(total, labels, isVariety, mainOnly, reversed) {
    const ordered = [];
    if (reversed) {
        for (let i = total - 1; i >= 0; i--) ordered.push(i);
    } else {
        for (let i = 0; i < total; i++) ordered.push(i);
    }
    if (isVariety && mainOnly) {
        const filtered = ordered.filter(i => !isVarietyExtraLabel(labels && labels[i]));
        if (filtered.length > 0) return filtered;
    }
    return ordered;
}

function shouldUseWideEpisodeGrid(indices, labels, isVariety) {
    if (isVariety) return true;
    return indices.some(idx => formatEpisodeButtonLabel(idx, labels, isVariety).length > 5);
}

function updateModalEpisodeGridLayout() {
    const grid = document.getElementById('episodesGrid');
    if (!grid) return;
    const indices = getVisibleEpisodeIndices(
        currentEpisodes.length,
        currentEpisodeLabels,
        currentVideoIsVariety,
        varietyMainOnly,
        episodesReversed
    );
    const wide = shouldUseWideEpisodeGrid(indices, currentEpisodeLabels, currentVideoIsVariety);
    grid.className = wide
        ? 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2'
        : 'grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2';
}

function setModalVarietyFilter(mainOnly, sourceCode, vodId) {
    varietyMainOnly = Boolean(mainOnly);
    activeModalEpChunk = 0;
    const mainBtn = document.getElementById('modalVarietyMainBtn');
    const allBtn = document.getElementById('modalVarietyAllBtn');
    const activeCls = 'px-2.5 py-1 rounded-lg text-xs border transition-colors bg-cyan-500 text-black border-cyan-400 font-semibold';
    const inactiveCls = 'px-2.5 py-1 rounded-lg text-xs border transition-colors bg-white/10 text-gray-300 border-white/10 hover:bg-white/20';
    if (mainBtn) mainBtn.className = varietyMainOnly ? activeCls : inactiveCls;
    if (allBtn) allBtn.className = !varietyMainOnly ? activeCls : inactiveCls;
    const episodesGrid = document.getElementById('episodesGrid');
    if (episodesGrid) {
        episodesGrid.innerHTML = renderEpisodes(currentVideoTitle, sourceCode, vodId);
        updateModalEpisodeGridLayout();
    }
}
window.setModalVarietyFilter = setModalVarietyFilter;

function renderEpisodes(vodName, sourceCode, vodId) {
    const allVisible = getVisibleEpisodeIndices(
        currentEpisodes.length,
        currentEpisodeLabels,
        currentVideoIsVariety,
        varietyMainOnly,
        episodesReversed
    );
    const visibleTotal = allVisible.length;
    const useChunks = visibleTotal > MODAL_EP_CHUNK_SIZE;
    const chunks = useChunks ? computeEpisodeChunks(visibleTotal, MODAL_EP_CHUNK_SIZE) : [];
    if (activeModalEpChunk >= chunks.length) activeModalEpChunk = 0;

    let sliceIndices = allVisible;
    if (useChunks) {
        const chunk = chunks[activeModalEpChunk];
        sliceIndices = allVisible.slice(chunk.start, chunk.end);
    }

    const safeJsTitle = vodName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const chunkTabs = useChunks ? `
        <div class="col-span-full flex flex-wrap gap-1.5 mb-2">
            ${chunks.map((c, idx) => `
                <button type="button" onclick="activeModalEpChunk=${idx}; document.getElementById('episodesGrid').innerHTML=renderEpisodes('${safeJsTitle}', '${sourceCode}', '${vodId}'); updateModalEpisodeGridLayout();"
                        class="px-2.5 py-1 rounded text-xs ${idx === activeModalEpChunk ? 'bg-cyan-500 text-black font-semibold' : 'bg-white/10 text-gray-300 hover:bg-white/20'}">
                    ${c.label}
                </button>
            `).join('')}
        </div>
    ` : '';

    const btns = sliceIndices.map(realIndex => {
        const episode = currentEpisodes[realIndex];
        const label = formatEpisodeButtonLabel(realIndex, currentEpisodeLabels, currentVideoIsVariety);
        const safeLabel = escapeHtmlStr(label);
        return `
            <button id="episode-${realIndex}" onclick="playVideo('${episode}','${vodName.replace(/"/g, '&quot;')}', '${sourceCode}', ${realIndex}, '${vodId}')" 
                    title="${safeLabel}"
                    class="px-3 py-2 bg-[#222] hover:bg-[#333] border border-[#333] rounded-lg transition-colors text-center text-xs sm:text-sm truncate episode-btn">
                ${safeLabel}
            </button>
        `;
    }).join('');

    return chunkTabs + btns;
}

// 复制视频链接到剪贴板
function copyLinks() {
    const episodes = episodesReversed ? [...currentEpisodes].reverse() : currentEpisodes;
    const linkList = episodes.join('\r\n');
    navigator.clipboard.writeText(linkList).then(() => {
        showToast('播放链接已复制', 'success');
    }).catch(err => {
        showToast('复制失败，请检查浏览器权限', 'error');
    });
}

// 切换排序状态的函数
function toggleEpisodeOrder(sourceCode, vodId) {
    episodesReversed = !episodesReversed;
    // 重新渲染剧集区域，使用 currentVideoTitle 作为视频标题
    const episodesGrid = document.getElementById('episodesGrid');
    if (episodesGrid) {
        episodesGrid.innerHTML = renderEpisodes(currentVideoTitle, sourceCode, vodId);
        updateModalEpisodeGridLayout();
    }

    // 更新按钮文本和箭头方向
    const toggleBtn = document.querySelector(`button[onclick="toggleEpisodeOrder('${sourceCode}', '${vodId}')"]`);
    if (toggleBtn) {
        toggleBtn.querySelector('span').textContent = episodesReversed ? '正序排列' : '倒序排列';
        const arrowIcon = toggleBtn.querySelector('svg');
        if (arrowIcon) {
            arrowIcon.style.transform = episodesReversed ? 'rotate(180deg)' : 'rotate(0deg)';
        }
    }
}

// 从URL导入配置
async function importConfigFromUrl() {
    // 创建模态框元素
    let modal = document.getElementById('importUrlModal');
    if (modal) {
        document.body.removeChild(modal);
    }

    modal = document.createElement('div');
    modal.id = 'importUrlModal';
    modal.className = 'fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-40';

    modal.innerHTML = `
        <div class="bg-[#191919] rounded-lg p-6 max-w-md w-full max-h-[90vh] overflow-y-auto relative">
            <button id="closeUrlModal" class="absolute top-4 right-4 text-gray-400 hover:text-white text-xl">&times;</button>
            
            <h3 class="text-xl font-bold mb-4">从URL导入配置</h3>
            
            <div class="mb-4">
                <input type="text" id="configUrl" placeholder="输入配置文件URL" 
                       class="w-full px-3 py-2 bg-[#222] border border-[#333] rounded-lg text-white focus:outline-none focus:ring-1 focus:ring-blue-500">
            </div>
            
            <div class="flex justify-end space-x-2">
                <button id="confirmUrlImport" class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded">导入</button>
                <button id="cancelUrlImport" class="bg-[#444] hover:bg-[#555] text-white px-4 py-2 rounded">取消</button>
            </div>
        </div>`;

    document.body.appendChild(modal);

    // 关闭按钮事件
    document.getElementById('closeUrlModal').addEventListener('click', () => {
        document.body.removeChild(modal);
    });

    // 取消按钮事件
    document.getElementById('cancelUrlImport').addEventListener('click', () => {
        document.body.removeChild(modal);
    });

    // 确认导入按钮事件
    document.getElementById('confirmUrlImport').addEventListener('click', async () => {
        const url = document.getElementById('configUrl').value.trim();
        if (!url) {
            showToast('请输入配置文件URL', 'warning');
            return;
        }

        // 验证URL格式
        try {
            const urlObj = new URL(url);
            if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
                showToast('URL必须以http://或https://开头', 'warning');
                return;
            }
        } catch (e) {
            showToast('URL格式不正确', 'warning');
            return;
        }

        showLoading('正在从URL导入配置...');

        try {
            // 获取配置文件 - 直接请求URL
            const response = await fetch(url, {
                mode: 'cors',
                headers: {
                    'Accept': 'application/json'
                }
            });
            if (!response.ok) throw '获取配置文件失败';

            // 验证响应内容类型
            const contentType = response.headers.get('content-type');
            if (!contentType || !contentType.includes('application/json')) {
                throw '响应不是有效的JSON格式';
            }

            const config = await response.json();
            if (config.name !== 'LibreTV-Settings') throw '配置文件格式不正确';

            // 验证哈希
            const dataHash = await sha256(JSON.stringify(config.data));
            if (dataHash !== config.hash) throw '配置文件哈希值不匹配';

            // 导入配置
            for (let item in config.data) {
                localStorage.setItem(item, config.data[item]);
            }
            window.CloudSync?.markUserConfigUpdated?.('all');
            if (window.CloudSync?.pushNow) {
                try { await window.CloudSync.pushNow(); } catch {}
            }

            showToast('配置文件导入成功，3 秒后自动刷新本页面。', 'success');
            setTimeout(() => {
                window.location.reload();
            }, 3000);
        } catch (error) {
            const message = typeof error === 'string' ? error : '导入配置失败';
            showToast(`从URL导入配置出错 (${message})`, 'error');
        } finally {
            hideLoading();
            document.body.removeChild(modal);
        }
    });

    // 点击模态框外部关闭
    modal.addEventListener('click', (e) => {
        if (e.target === modal) {
            document.body.removeChild(modal);
        }
    });
}

// 配置文件导入功能
async function importConfig() {
    showImportBox(async (file) => {
        try {
            // 检查文件类型
            if (!(file.type === 'application/json' || file.name.endsWith('.json'))) throw '文件类型不正确';

            // 检查文件大小
            if (file.size > 1024 * 1024 * 10) throw new Error('文件大小超过 10MB');

            // 读取文件内容
            const content = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject('文件读取失败');
                reader.readAsText(file);
            });

            // 解析并验证配置
            const config = JSON.parse(content);
            if (config.name !== 'LibreTV-Settings') throw '配置文件格式不正确';

            // 验证哈希
            const dataHash = await sha256(JSON.stringify(config.data));
            if (dataHash !== config.hash) throw '配置文件哈希值不匹配';

            // 导入配置
            for (let item in config.data) {
                localStorage.setItem(item, config.data[item]);
            }
            window.CloudSync?.markUserConfigUpdated?.('all');
            if (window.CloudSync?.pushNow) {
                try { await window.CloudSync.pushNow(); } catch {}
            }

            showToast('配置文件导入成功，3 秒后自动刷新本页面。', 'success');
            setTimeout(() => {
                window.location.reload();
            }, 3000);
        } catch (error) {
            const message = typeof error === 'string' ? error : '配置文件格式错误';
            showToast(`配置文件读取出错 (${message})`, 'error');
        }
    });
}

// 配置文件导出功能
async function exportConfig() {
    // 存储配置数据
    const config = {};
    const items = {};

    const settingsToExport = [
        'selectedAPIs',
        'customAPIs',
        'yellowFilterEnabled',
        'adFilteringEnabled',
        'doubanEnabled',
        'hasInitializedDefaults'
    ];

    // 导出设置项
    settingsToExport.forEach(key => {
        const value = localStorage.getItem(key);
        if (value !== null) {
            items[key] = value;
        }
    });

    // 导出历史记录
    const viewingHistory = localStorage.getItem('viewingHistory');
    if (viewingHistory) {
        items['viewingHistory'] = viewingHistory;
    }

    const searchHistory = localStorage.getItem(SEARCH_HISTORY_KEY);
    if (searchHistory) {
        items[SEARCH_HISTORY_KEY] = searchHistory;
    }

    const times = Date.now().toString();
    config['name'] = 'LibreTV-Settings';  // 配置文件名，用于校验
    config['time'] = times;               // 配置文件生成时间
    config['cfgVer'] = '1.0.0';           // 配置文件版本
    config['data'] = items;               // 配置文件数据
    config['hash'] = await sha256(JSON.stringify(config['data']));  // 计算数据的哈希值，用于校验

    // 将配置数据保存为 JSON 文件
    saveStringAsFile(JSON.stringify(config), 'LibreTV-Settings_' + times + '.json');
}

// 将字符串保存为文件
function saveStringAsFile(content, fileName) {
    // 创建Blob对象并指定类型
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    // 生成临时URL
    const url = window.URL.createObjectURL(blob);
    // 创建<a>标签并触发下载
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    // 清理临时对象
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
}

// ============================================================
// 通用影视 JSON 源清单导入（仅校验 HTTP(S) 接口格式与去重）
// ============================================================
const MAX_CUSTOM_APIS = 30;

function normalizeSourceApiUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    return urlStr.trim().replace(/\/+$/, '');
}

function parseRegularSourcesJson(rawData, existingUrlsSet = new Set()) {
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
    if (existingUrlsSet && typeof existingUrlsSet[Symbol.iterator] === 'function') {
        for (const u of existingUrlsSet) {
            const norm = normalizeSourceApiUrl(u).toLowerCase();
            if (norm) seen.add(norm);
        }
    }

    const sources = [];
    let skippedCount = 0;

    for (const { key, entry } of candidates) {
        if (!entry || typeof entry !== 'object') {
            skippedCount++;
            continue;
        }
        const rawUrl = normalizeSourceApiUrl(entry.api || entry.url || '');
        const name = String(entry.name || key || '').trim();
        const detail = entry.detail ? normalizeSourceApiUrl(entry.detail) : '';

        if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || !name) {
            skippedCount++;
            continue;
        }
        const normKey = rawUrl.toLowerCase();
        if (seen.has(normKey)) {
            skippedCount++;
            continue;
        }
        seen.add(normKey);
        sources.push({
            name,
            url: rawUrl,
            detail,
            isAdult: Boolean(entry.adult === true || entry.isAdult === true || entry.mature === true)
        });
    }

    return { sources, skippedCount };
}

window.SourceImporter = {
    parseRegularSourcesJson,
    normalizeSourceApiUrl
};

function clearAllCustomApis() {
    const regularCount = Array.isArray(customAPIs) ? customAPIs.filter(api => !api?.isAdult).length : 0;
    if (regularCount === 0) {
        showToast('当前没有常规自定义API', 'info');
        return;
    }
    // 保留 18+ 独立专区源，避免误删 adult.html 配置
    const removedUrls = customAPIs.filter(api => api && !api.isAdult && api.url).map(api => api.url);
    const keptAdultApis = customAPIs.filter(api => api && api.isAdult);
    customAPIs = keptAdultApis;
    localStorage.setItem('customAPIs', JSON.stringify(customAPIs));
    selectedAPIs = selectedAPIs.filter(id => !id.startsWith('custom_'));
    if (selectedAPIs.length === 0) {
        selectedAPIs = [...DEFAULT_SELECTED_APIS];
    }
    localStorage.setItem('selectedAPIs', JSON.stringify(selectedAPIs));
    initAPICheckboxes();
    renderCustomAPIsList();
    updateSelectedApiCount();
    window.CloudSync?.markCustomApiDeleted?.(removedUrls);
    window.CloudSync?.markUserConfigUpdated?.('selected');
    showToast(
        keptAdultApis.length > 0
            ? `已清空 ${regularCount} 个常规自定义API（已保留 ${keptAdultApis.length} 个独立专区源）`
            : '已清空所有常规自定义API',
        'success'
    );
}
window.clearAllCustomApis = clearAllCustomApis;

function showImportSourcesModal() {
    const existing = document.getElementById('importSourcesModal');
    if (existing) existing.remove();

    let parsedCandidates = [];

    const modal = document.createElement('div');
    modal.id = 'importSourcesModal';
    modal.className = 'fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-[70] p-4';
    modal.innerHTML = `
        <div class="bg-[#0f172a] border border-white/15 rounded-2xl p-6 w-full max-w-xl max-h-[90vh] flex flex-col shadow-2xl">
            <div class="flex items-center justify-between mb-4 flex-none">
                <h3 class="text-lg font-bold text-white">批量导入影视 JSON 源</h3>
                <button id="closeImportSourcesBtn" class="text-gray-400 hover:text-white text-2xl leading-none">&times;</button>
            </div>
            <p class="text-xs text-gray-400 mb-3 flex-none">
                支持标准 MacCMS JSON 接口清单（自动识别 <code class="text-cyan-300">api_site</code> / <code class="text-cyan-300">sites</code> / 数组 / 对象映射）。仅校验接口格式并自动去重，仅保存在你的浏览器本地。
            </p>
            <div class="flex gap-2 mb-3 flex-none">
                <input id="importSourceUrlInput" type="text" placeholder="输入远程 JSON 订阅 URL (https://...)"
                       class="flex-1 bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs focus:outline-none focus:border-cyan-400 min-w-0">
                <button id="fetchImportSourceUrlBtn" class="px-3 py-2 bg-white/10 hover:bg-white/20 text-white text-xs rounded-lg flex-shrink-0">拉取</button>
            </div>
            <textarea id="importSourceTextArea" rows="5" placeholder="或在此直接粘贴 JSON 文本..."
                      class="w-full bg-black/40 border border-white/15 text-white px-3 py-2 rounded-lg text-xs font-mono focus:outline-none focus:border-cyan-400 mb-3 flex-none"></textarea>
            <div class="flex items-center justify-between gap-2 mb-3 flex-none">
                <button id="parseImportSourcesBtn" class="px-4 py-2 bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold rounded-lg transition-colors">解析源清单</button>
                <span id="importSourcesSummary" class="text-xs text-gray-400"></span>
            </div>
            <div id="importSourcesPreview" class="flex-1 min-h-0 overflow-y-auto space-y-1.5 mb-4 hidden"></div>
            <div class="flex justify-end gap-2 flex-none">
                <button id="cancelImportSourcesBtn" class="px-4 py-2 bg-white/10 hover:bg-white/20 text-gray-200 text-xs rounded-lg">取消</button>
                <button id="confirmImportSourcesBtn" class="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg hidden">确认导入选中源</button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    const close = () => modal.remove();
    modal.querySelector('#closeImportSourcesBtn').onclick = close;
    modal.querySelector('#cancelImportSourcesBtn').onclick = close;
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    const summaryEl = modal.querySelector('#importSourcesSummary');
    const previewEl = modal.querySelector('#importSourcesPreview');
    const confirmBtn = modal.querySelector('#confirmImportSourcesBtn');
    const textArea = modal.querySelector('#importSourceTextArea');
    const urlInput = modal.querySelector('#importSourceUrlInput');

    const getExistingUrls = () => {
        const urls = new Set();
        Object.values(API_SITES || {}).forEach(s => s?.api && urls.add(s.api));
        (customAPIs || []).forEach(c => c?.url && urls.add(c.url));
        return urls;
    };

    const runParse = (raw) => {
        try {
            const { sources, skippedCount } = parseRegularSourcesJson(raw, getExistingUrls());
            parsedCandidates = sources;
            if (sources.length === 0) {
                summaryEl.textContent = `未找到新的可用源（已跳过/去重 ${skippedCount} 条）`;
                previewEl.classList.add('hidden');
                previewEl.innerHTML = '';
                confirmBtn.classList.add('hidden');
                return;
            }
            summaryEl.textContent = `识别到 ${sources.length} 个新源（已跳过/去重 ${skippedCount} 条）`;
            previewEl.innerHTML = sources.map((s, idx) => `
                <label class="flex items-center gap-2 p-2 rounded-lg bg-white/5 hover:bg-white/10 cursor-pointer text-xs">
                    <input type="checkbox" class="import-source-cb form-checkbox flex-shrink-0" data-idx="${idx}" checked>
                    <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5 min-w-0">
                            <span class="text-white font-medium truncate">${escapeHtmlStr(s.name)}</span>
                            ${s.isAdult ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-pink-500/20 text-pink-300 border border-pink-400/30 flex-shrink-0">18+ 专区</span>' : ''}
                        </div>
                        <div class="text-gray-400 text-[10px] truncate">${escapeHtmlStr(s.url)}</div>
                    </div>
                </label>
            `).join('');
            previewEl.classList.remove('hidden');
            confirmBtn.classList.remove('hidden');
        } catch (err) {
            summaryEl.textContent = `解析失败：${err.message || err}`;
            previewEl.classList.add('hidden');
            confirmBtn.classList.add('hidden');
        }
    };

    modal.querySelector('#fetchImportSourceUrlBtn').onclick = async () => {
        const target = urlInput.value.trim();
        if (!/^https?:\/\//i.test(target)) {
            showToast('请输入有效的 http:// 或 https:// JSON 地址', 'warning');
            return;
        }
        summaryEl.textContent = '正在拉取订阅...';
        try {
            const rawProxy = PROXY_URL + encodeURIComponent(target);
            const signedProxy = window.ProxyAuth?.addAuthToProxyUrl
                ? await window.ProxyAuth.addAuthToProxyUrl(rawProxy)
                : rawProxy;
            const resp = await fetch(signedProxy);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const text = await resp.text();
            textArea.value = text;
            runParse(text);
        } catch (err) {
            summaryEl.textContent = `拉取失败：${err.message || err}`;
        }
    };

    modal.querySelector('#parseImportSourcesBtn').onclick = () => {
        const raw = textArea.value.trim();
        if (!raw) {
            showToast('请先输入订阅 URL 并拉取，或粘贴 JSON 文本', 'warning');
            return;
        }
        runParse(raw);
    };

    confirmBtn.onclick = () => {
        const checked = Array.from(previewEl.querySelectorAll('.import-source-cb:checked'))
            .map(cb => parsedCandidates[parseInt(cb.dataset.idx, 10)])
            .filter(Boolean);
        if (checked.length === 0) {
            showToast('请至少勾选一个源', 'warning');
            return;
        }
        const regularCurrentCount = customAPIs.filter(a => !a?.isAdult).length;
        const checkedRegular = checked.filter(s => !s.isAdult);
        const checkedAdult = checked.filter(s => s.isAdult);
        const remainingRegular = Math.max(0, MAX_CUSTOM_APIS - regularCurrentCount);
        const toAddRegular = checkedRegular.slice(0, remainingRegular);
        const toAdd = [...toAddRegular, ...checkedAdult];
        if (toAdd.length === 0) {
            showToast(`常规自定义源已达上限 (${MAX_CUSTOM_APIS} 个)，请先清空或删除部分源`, 'warning');
            return;
        }
        const importTs = Date.now();
        toAdd.forEach(s => {
            customAPIs.push({ name: s.name, url: s.url, detail: s.detail || '', isAdult: Boolean(s.isAdult), updatedAt: importTs });
        });
        localStorage.setItem('customAPIs', JSON.stringify(customAPIs));
        renderCustomAPIsList();
        updateSelectedApiCount();
        window.CloudSync?.markUserConfigUpdated?.('custom');
        close();
        const extraHint = checkedAdult.length > 0 ? `（含 ${checkedAdult.length} 个 18+ 源已隔离至独立专区）` : '，建议点击“一键测速筛选”选出最快源';
        showToast(`已导入 ${toAdd.length} 个影视源${extraHint}`, 'success');
    };
}
window.showImportSourcesModal = showImportSourcesModal;

// 云同步拉取新配置后，立即刷新内存变量与设置面板 UI
window.refreshSettingsFromStorage = function () {
    try {
        const rawCustom = JSON.parse(localStorage.getItem('customAPIs') || '[]');
        customAPIs = Array.isArray(rawCustom) ? rawCustom : [];
    } catch {}
    try {
        const rawSelected = JSON.parse(localStorage.getItem('selectedAPIs') || '[]');
        if (Array.isArray(rawSelected)) selectedAPIs = rawSelected;
    } catch {}
    try {
        const yf = document.getElementById('yellowFilterToggle');
        if (yf && localStorage.getItem('yellowFilterEnabled') !== null) {
            yf.checked = localStorage.getItem('yellowFilterEnabled') === 'true';
        }
        const af = document.getElementById('adFilterToggle');
        if (af && localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) !== null) {
            af.checked = localStorage.getItem(PLAYER_CONFIG.adFilteringStorage) === 'true';
        }
        const df = document.getElementById('doubanToggle');
        if (df && localStorage.getItem('doubanEnabled') !== null) {
            const isDouban = localStorage.getItem('doubanEnabled') === 'true';
            df.checked = isDouban;
            const dBg = df.nextElementSibling;
            const dDot = dBg ? dBg.nextElementSibling : null;
            if (dBg) dBg.classList.toggle('bg-pink-600', isDouban);
            if (dDot) dDot.classList.toggle('translate-x-6', isDouban);
            if (typeof updateDoubanVisibility === 'function') updateDoubanVisibility();
        }
        const hq = document.getElementById('highQualityToggle');
        if (hq && localStorage.getItem('preferredQuality') !== null) {
            const isHigh = (localStorage.getItem('preferredQuality') || 'highest') === 'highest';
            hq.checked = isHigh;
            const hBg = hq.nextElementSibling;
            const hDot = hBg ? hBg.nextElementSibling : null;
            if (hBg) hBg.classList.toggle('bg-pink-600', isHigh);
            if (hDot) hDot.classList.toggle('translate-x-6', isHigh);
        }
    } catch {}
    if (typeof initAPICheckboxes === 'function') initAPICheckboxes();
    if (typeof renderCustomAPIsList === 'function') renderCustomAPIsList();
    if (typeof updateSelectedApiCount === 'function') updateSelectedApiCount();
    if (typeof checkAdultAPIsSelected === 'function') checkAdultAPIsSelected();
};

// 移除Node.js的require语句，因为这是在浏览器环境中运行的
