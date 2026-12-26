// edge-lib/search-core.js
// 相关性评分与同名影片聚合核心逻辑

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

export function toSimplifiedBasic(str) {
    let out = '';
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        out += TRAD_TO_SIMP_MAP[ch] || ch;
    }
    return out;
}

export function normalizeSearchText(str) {
    if (!str) return '';
    return toSimplifiedBasic(String(str).toLowerCase().trim())
        .replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
}

export function normalizeGroupKey(title) {
    if (!title) return '';
    const cleaned = toSimplifiedBasic(String(title).toLowerCase().trim())
        .replace(/[（(\[【][^）)\]】]*(?:国语|粤语|双语|中字|修复|重映|4k|1080p|720p|hd|bd|tc|ts|抢先|未删减|完整版|加长版|导演剪辑|台版|港版|日版)[^）)\]】]*[）)\]】]/gi, '')
        .replace(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/g, '');
    return cleaned || normalizeSearchText(title);
}

function tokenizeQuery(query) {
    if (!query) return [];
    return toSimplifiedBasic(String(query).toLowerCase().trim())
        .split(/[\s\-_:：·•.,，。!！?？'"“”‘’()（）【】\[\]《》/\\]+/)
        .map(t => t.trim())
        .filter(Boolean);
}

function scoreSingleQuery(item, query) {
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

    const lenDiff = Math.abs(normTitle.length - normQuery.length);
    const lenBonus = Math.max(0, 30 - Math.min(30, lenDiff * 2));

    const year = parseInt(item.vod_year, 10);
    let yearBonus = 0;
    if (!isNaN(year) && year >= 1990 && year <= 2030) {
        yearBonus = Math.round(((year - 1990) / 40) * 10);
    }

    return baseScore + lenBonus + yearBonus;
}

export function scoreSearchResult(item, queries) {
    const queryList = Array.isArray(queries) ? queries : [queries];
    let best = 0;
    for (const q of queryList) {
        if (!q || !String(q).trim()) continue;
        const s = scoreSingleQuery(item, q);
        if (s > best) best = s;
    }
    return best;
}

function parseValidYear(yearVal) {
    const y = parseInt(yearVal, 10);
    if (!isNaN(y) && y >= 1900 && y <= 2035) return y;
    return 0;
}

export function groupSearchResults(items) {
    const buckets = new Map(); // baseKey -> Array<groupObj>

    for (const item of items) {
        if (!item || !item.vod_name) continue;
        const baseKey = normalizeGroupKey(item.vod_name);
        if (!baseKey) continue;

        const itemYear = parseValidYear(item.vod_year);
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

        // 若年份均有效且相差 > 2 年，视为翻拍/不同作品，单独建组
        let targetGroup = null;
        for (const g of candidates) {
            const gYear = parseValidYear(g.year);
            if (itemYear > 0 && gYear > 0 && Math.abs(itemYear - gYear) > 2) {
                continue;
            }
            targetGroup = g;
            break;
        }

        if (!targetGroup) {
            const groupKey = itemYear > 0 ? `${baseKey}::${itemYear}` : baseKey;
            targetGroup = {
                groupKey,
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

        // 防止同源同ID重复
        const duplicate = targetGroup.sources.some(
            s => s.source_code === entry.source_code && s.vod_id === entry.vod_id
        );
        if (duplicate) continue;

        targetGroup.sources.push(entry);

        if (entry.score > targetGroup.score) {
            targetGroup.score = entry.score;
            targetGroup.title = entry.vod_name;
        }
        if (!targetGroup.pic && entry.vod_pic.startsWith('http')) {
            targetGroup.pic = entry.vod_pic;
        } else if (
            targetGroup.pic &&
            targetGroup.pic.startsWith('http://') &&
            entry.vod_pic.startsWith('https://')
        ) {
            targetGroup.pic = entry.vod_pic;
        }
        if (!targetGroup.year && entry.vod_year) targetGroup.year = entry.vod_year;
        if (!targetGroup.type && entry.type_name) targetGroup.type = entry.type_name;
        if (!targetGroup.remarks && entry.vod_remarks) targetGroup.remarks = entry.vod_remarks;
    }

    const groups = [];
    for (const candidates of buckets.values()) {
        for (const g of candidates) {
            g.sources.sort((a, b) => {
                if (b.score !== a.score) return b.score - a.score;
                const aHasRem = a.vod_remarks ? 1 : 0;
                const bHasRem = b.vod_remarks ? 1 : 0;
                return bHasRem - aHasRem;
            });
            g.sourceCount = g.sources.length;
            groups.push(g);
        }
    }

    groups.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.sourceCount !== a.sourceCount) return b.sourceCount - a.sourceCount;
        const yearDiff = parseValidYear(b.year) - parseValidYear(a.year);
        if (yearDiff !== 0) return yearDiff;
        return a.title.localeCompare(b.title);
    });

    return groups;
}
