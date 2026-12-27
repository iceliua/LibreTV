// functions/edge/probe.js
// 边缘播放源探测：检测 .m3u8 可用性、CORS 状态、真实清晰度（4K/1080P/720P/SD）与延迟并排序

import { validateEdgeAuth, jsonResponse, corsPreflightResponse } from '../../edge-lib/auth.js';

const PROBE_TIMEOUT_MS = 3500;
const SEGMENT_PROBE_TIMEOUT_MS = 2000;
const MAX_CANDIDATES = 8;

function classifyDimensions(width, height) {
    const w = parseInt(width, 10) || 0;
    const h = parseInt(height, 10) || 0;
    const maxDim = Math.max(w, h);
    const minDim = Math.min(w, h);
    if (maxDim >= 3840 || minDim >= 2160) return { label: '4K', rank: 4, width: w, height: h };
    if (maxDim >= 1920 || minDim >= 1080) return { label: '1080P', rank: 3, width: w, height: h };
    if (maxDim >= 1280 || minDim >= 720) return { label: '720P', rank: 2, width: w, height: h };
    if (maxDim > 0) return { label: 'SD', rank: 1, width: w, height: h };
    return { label: '', rank: 0, width: 0, height: 0 };
}

function parseResolutionFromPathHint(text) {
    const str = String(text || '');
    if (/(?:^|[/_.-])(4k|2160p?)(?:[/_.-]|$)/i.test(str)) return { label: '4K', rank: 4, width: 0, height: 0 };
    if (/(?:^|[/_.-])1080p?(?:[/_.-]|$)/i.test(str)) return { label: '1080P', rank: 3, width: 0, height: 0 };
    if (/(?:^|[/_.-])720p?(?:[/_.-]|$)/i.test(str)) return { label: '720P', rank: 2, width: 0, height: 0 };
    if (/(?:^|[/_.-])(480p?|360p?)(?:[/_.-]|$)/i.test(str)) return { label: 'SD', rank: 1, width: 0, height: 0 };
    return { label: '', rank: 0, width: 0, height: 0 };
}

function parseResolutionFromM3u8(m3u8Text, targetUrl = '') {
    const text = String(m3u8Text || '');
    let best = { label: '', rank: 0, width: 0, height: 0 };

    // 策略 1：解析标准 RESOLUTION=WxH 标签
    const resRegex = /RESOLUTION=(\d+)x(\d+)/gi;
    let match;
    while ((match = resRegex.exec(text)) !== null) {
        const cls = classifyDimensions(match[1], match[2]);
        if (cls.rank > best.rank || (cls.rank === best.rank && cls.width * cls.height > best.width * best.height)) {
            best = cls;
        }
    }
    if (best.rank > 0) return best;

    // 策略 2：检查 URL / 子列表路径中的分辨率提示
    const urlHint = parseResolutionFromPathHint(targetUrl);
    if (urlHint.rank > 0) return urlHint;

    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const lineHint = parseResolutionFromPathHint(line);
        if (lineHint.rank > best.rank) best = lineHint;
    }
    if (best.rank > 0) return best;

    // 策略 3：BANDWIDTH 兜底估算
    let maxBw = 0;
    const bwRegex = /BANDWIDTH=(\d+)/gi;
    while ((match = bwRegex.exec(text)) !== null) {
        const bw = parseInt(match[1], 10) || 0;
        if (bw > maxBw) maxBw = bw;
    }
    if (maxBw >= 4500000) return { label: '1080P', rank: 3, width: 0, height: 0 };
    if (maxBw >= 1800000) return { label: '720P', rank: 2, width: 0, height: 0 };
    return { label: '', rank: 0, width: 0, height: 0 };
}

// 从 TS/Annex-B 字节流中解析 H.264 SPS NAL 单元获取真实宽高
function parseH264SpsFromTs(uint8Array) {
    try {
        if (!uint8Array || uint8Array.length < 16) return null;
        const len = uint8Array.length;

        const readSpsAt = (nalStart) => {
            // 移除防竞争字节 00 00 03 -> 00 00
            const rbsp = [];
            const maxScan = Math.min(len, nalStart + 128);
            for (let i = nalStart; i < maxScan; i++) {
                if (i + 2 < maxScan && uint8Array[i] === 0 && uint8Array[i + 1] === 0 && uint8Array[i + 2] === 1) {
                    break;
                }
                if (i + 3 < maxScan && uint8Array[i] === 0 && uint8Array[i + 1] === 0 && uint8Array[i + 2] === 0 && uint8Array[i + 3] === 1) {
                    break;
                }
                if (i + 2 < maxScan && uint8Array[i] === 0 && uint8Array[i + 1] === 0 && uint8Array[i + 2] === 3) {
                    rbsp.push(0, 0);
                    i += 2;
                    continue;
                }
                rbsp.push(uint8Array[i]);
            }
            if (rbsp.length < 6) return null;

            let bitPos = 0;
            const totalBits = rbsp.length * 8;
            const readBits = (n) => {
                if (bitPos + n > totalBits) throw new Error('EOF');
                let val = 0;
                for (let k = 0; k < n; k++) {
                    const byteIdx = (bitPos + k) >> 3;
                    const bitOffset = 7 - ((bitPos + k) & 7);
                    val = (val << 1) | ((rbsp[byteIdx] >> bitOffset) & 1);
                }
                bitPos += n;
                return val;
            };
            const readUE = () => {
                let zeros = 0;
                while (bitPos < totalBits && readBits(1) === 0) {
                    zeros++;
                    if (zeros > 31) throw new Error('Bad UE');
                }
                if (zeros === 0) return 0;
                return ((1 << zeros) - 1) + readBits(zeros);
            };
            const readSE = () => {
                const v = readUE();
                return (v & 1) ? ((v + 1) >> 1) : -(v >> 1);
            };
            const skipScalingList = (size) => {
                let lastScale = 8;
                let nextScale = 8;
                for (let j = 0; j < size; j++) {
                    if (nextScale !== 0) {
                        const delta = readSE();
                        nextScale = (lastScale + delta + 256) % 256;
                    }
                    lastScale = nextScale === 0 ? lastScale : nextScale;
                }
            };

            const profileIdc = readBits(8);
            readBits(8); // constraint flags + reserved
            readBits(8); // level_idc
            readUE(); // seq_parameter_set_id

            let chromaFormatIdc = 1;
            let separateColourPlaneFlag = 0;
            const highProfiles = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
            if (highProfiles.includes(profileIdc)) {
                chromaFormatIdc = readUE();
                if (chromaFormatIdc === 3) {
                    separateColourPlaneFlag = readBits(1);
                }
                readUE(); // bit_depth_luma_minus8
                readUE(); // bit_depth_chroma_minus8
                readBits(1); // qpprime_y_zero_transform_bypass_flag
                const seqScalingMatrixPresentFlag = readBits(1);
                if (seqScalingMatrixPresentFlag) {
                    const count = chromaFormatIdc !== 3 ? 8 : 12;
                    for (let i = 0; i < count; i++) {
                        if (readBits(1)) {
                            skipScalingList(i < 6 ? 16 : 64);
                        }
                    }
                }
            }

            readUE(); // log2_max_frame_num_minus4
            const picOrderCntType = readUE();
            if (picOrderCntType === 0) {
                readUE(); // log2_max_pic_order_cnt_lsb_minus4
            } else if (picOrderCntType === 1) {
                readBits(1); // delta_pic_order_always_zero_flag
                readSE(); // offset_for_non_ref_pic
                readSE(); // offset_for_top_to_bottom_field
                const numRefFramesInPocCycle = readUE();
                for (let i = 0; i < numRefFramesInPocCycle; i++) {
                    readSE();
                }
            }

            readUE(); // max_num_ref_frames
            readBits(1); // gaps_in_frame_num_value_allowed_flag

            const picWidthInMbsMinus1 = readUE();
            const picHeightInMapUnitsMinus1 = readUE();
            const frameMbsOnlyFlag = readBits(1);
            if (!frameMbsOnlyFlag) {
                readBits(1); // mb_adaptive_frame_field_flag
            }
            readBits(1); // direct_8x8_inference_flag

            let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
            const frameCroppingFlag = readBits(1);
            if (frameCroppingFlag) {
                cropLeft = readUE();
                cropRight = readUE();
                cropTop = readUE();
                cropBottom = readUE();
            }

            const chromaArrayType = separateColourPlaneFlag ? 0 : chromaFormatIdc;
            const subWidthC = (chromaArrayType === 1 || chromaArrayType === 2) ? 2 : 1;
            const subHeightC = chromaArrayType === 1 ? 2 : 1;
            const cropUnitX = chromaArrayType === 0 ? 1 : subWidthC;
            const cropUnitY = (chromaArrayType === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

            const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
            const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY;

            if (width >= 160 && width <= 7680 && height >= 90 && height <= 4320) {
                return { width, height };
            }
            return null;
        };

        for (let i = 0; i < len - 6; i++) {
            if (uint8Array[i] === 0 && uint8Array[i + 1] === 0 && uint8Array[i + 2] === 1) {
                const nalHeader = uint8Array[i + 3];
                if ((nalHeader & 0x80) === 0 && (nalHeader & 0x1f) === 7) {
                    const parsed = readSpsAt(i + 4);
                    if (parsed) return parsed;
                }
            }
        }
        return null;
    } catch {
        return null;
    }
}

async function fetchTextWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, {
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            redirect: 'follow',
            signal: controller.signal
        });
        clearTimeout(timer);
        if (!resp.ok) return '';
        return await resp.text();
    } catch {
        clearTimeout(timer);
        return '';
    }
}

async function probeResolutionFromFirstSegment(m3u8Text, baseUrl) {
    if (!m3u8Text || m3u8Text.includes('#EXT-X-KEY')) {
        return { label: '', rank: 0, width: 0, height: 0 };
    }
    try {
        let playlistText = m3u8Text;
        let currentBase = baseUrl;

        const firstLine = (playlistText.split(/\r?\n/).find(l => l.trim() && !l.trim().startsWith('#')) || '').trim();
        if (!firstLine) return { label: '', rank: 0, width: 0, height: 0 };

        let targetUrl = new URL(firstLine, currentBase).toString();
        if (playlistText.includes('#EXT-X-STREAM-INF') || /\.m3u8(\?|$)/i.test(targetUrl)) {
            const subText = await fetchTextWithTimeout(targetUrl, SEGMENT_PROBE_TIMEOUT_MS);
            if (!subText || subText.includes('#EXT-X-KEY')) {
                return { label: '', rank: 0, width: 0, height: 0 };
            }
            const subHint = parseResolutionFromM3u8(subText, targetUrl);
            if (subHint.rank > 0) return subHint;
            const subFirst = (subText.split(/\r?\n/).find(l => l.trim() && !l.trim().startsWith('#')) || '').trim();
            if (!subFirst) return { label: '', rank: 0, width: 0, height: 0 };
            targetUrl = new URL(subFirst, targetUrl).toString();
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SEGMENT_PROBE_TIMEOUT_MS);
        try {
            const segResp = await fetch(targetUrl, {
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Range': 'bytes=0-65535'
                },
                redirect: 'follow',
                signal: controller.signal
            });
            clearTimeout(timer);
            if (!segResp.ok && segResp.status !== 206) {
                return { label: '', rank: 0, width: 0, height: 0 };
            }
            const buf = new Uint8Array(await segResp.arrayBuffer());
            const dims = parseH264SpsFromTs(buf);
            if (dims) return classifyDimensions(dims.width, dims.height);
        } catch {
            clearTimeout(timer);
        }
    } catch {
        // 忽略探测异常
    }
    return { label: '', rank: 0, width: 0, height: 0 };
}

async function probeCandidate(candidate) {
    const targetUrl = String(candidate?.url || '').trim();
    const base = {
        source_code: candidate?.source_code || '',
        source_name: candidate?.source_name || '',
        vod_id: candidate?.vod_id != null ? String(candidate.vod_id) : '',
        url: targetUrl,
        ok: false,
        corsOk: false,
        resolution: '',
        resolutionRank: 0,
        width: 0,
        height: 0,
        ms: -1,
        error: ''
    };

    if (!/^https?:\/\//i.test(targetUrl)) {
        return { ...base, error: '无效链接' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const started = Date.now();

    try {
        const resp = await fetch(targetUrl, {
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            redirect: 'follow',
            signal: controller.signal
        });
        const ms = Date.now() - started;
        clearTimeout(timer);

        if (!resp.ok) {
            return { ...base, ms, error: `HTTP ${resp.status}` };
        }

        const allowOrigin = resp.headers.get('access-control-allow-origin') || '';
        const corsOk = Boolean(allowOrigin && (allowOrigin === '*' || allowOrigin.length > 0));
        const text = await resp.text();
        const trimmed = (text || '').trim();

        if (!trimmed.startsWith('#EXTM3U')) {
            return { ...base, ms, corsOk, error: '非 M3U8' };
        }

        let res = parseResolutionFromM3u8(trimmed, targetUrl);
        if (res.rank === 0) {
            res = await probeResolutionFromFirstSegment(trimmed, targetUrl);
        }

        return {
            ...base,
            ok: true,
            corsOk,
            resolution: res.label,
            resolutionRank: res.rank,
            width: res.width || 0,
            height: res.height || 0,
            ms,
            error: ''
        };
    } catch (err) {
        clearTimeout(timer);
        return {
            ...base,
            ms: Date.now() - started,
            error: err && err.name === 'AbortError' ? '超时' : '连接失败'
        };
    }
}

export async function onRequest(context) {
    const { request, env = {} } = context;

    if (request.method === 'OPTIONS') {
        return corsPreflightResponse();
    }

    if (request.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405);
    }

    const isAuthed = await validateEdgeAuth(request, env);
    if (!isAuthed) {
        return jsonResponse({
            success: false,
            error: '代理访问未授权：请检查密码配置或鉴权参数'
        }, 401);
    }

    let body;
    try {
        body = await request.json();
    } catch {
        return jsonResponse({ error: '无效的 JSON 请求体' }, 400);
    }

    const candidates = Array.isArray(body?.candidates)
        ? body.candidates.slice(0, MAX_CANDIDATES)
        : [];

    if (candidates.length === 0) {
        return jsonResponse({ results: [] });
    }

    const results = await Promise.all(candidates.map(probeCandidate));

    // 按可用性 > 真实清晰度(4K>1080P>720P>SD) > CORS 直连 > 延迟 排序
    results.sort((a, b) => {
        if (a.ok !== b.ok) return a.ok ? -1 : 1;
        if (b.resolutionRank !== a.resolutionRank) return b.resolutionRank - a.resolutionRank;
        if (a.corsOk !== b.corsOk) return a.corsOk ? -1 : 1;
        const msA = a.ms >= 0 ? a.ms : 999999;
        const msB = b.ms >= 0 ? b.ms : 999999;
        return msA - msB;
    });

    return jsonResponse({ results }, 200, {
        'Cache-Control': 'no-store'
    });
}
