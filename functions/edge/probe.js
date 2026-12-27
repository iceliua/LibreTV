// functions/edge/probe.js
// 边缘播放源探测：检测 .m3u8 可用性、CORS 状态、真实清晰度（4K/1080P/720P/SD）与延迟并排序

import { validateEdgeAuth, jsonResponse, corsPreflightResponse } from '../../edge-lib/auth.js';

const PROBE_TIMEOUT_MS = 3500;
const SEGMENT_PROBE_TIMEOUT_MS = 2000;
const HEAD_PROBE_TIMEOUT_MS = 1500;
const MAX_CANDIDATES = 8;
const MAX_CONCURRENCY = 6;
const MAX_SEGMENT_PROBE_BYTES = 65536;
const MAX_PLAYLIST_BYTES = 512 * 1024;
const DIRECT_VIDEO_EXT_RE = /\.(mp4|mkv|webm|mov|m4v)(\?|$|#)/i;
const DIRECT_FMT_PARAM_RE = /[?&]fmt=direct(?:&|$)/i;
const RESOLUTION_RANK_BASE_SCORE = { 4: 12000, 3: 3000, 2: 1500, 1: 700, 0: 0 };

async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const workerCount = Math.min(limit, items.length);
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
        workers.push((async () => {
            while (nextIndex < items.length) {
                const idx = nextIndex++;
                results[idx] = await fn(items[idx], idx);
            }
        })());
    }
    await Promise.all(workers);
    return results;
}

async function readUpToBytes(resp, maxBytes) {
    if (!resp.body || typeof resp.body.getReader !== 'function') {
        const ab = await resp.arrayBuffer();
        const u8 = new Uint8Array(ab);
        return u8.length > maxBytes ? u8.subarray(0, maxBytes) : u8;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    let reachedEof = false;
    try {
        while (total < maxBytes) {
            const { value, done } = await reader.read();
            if (done) {
                reachedEof = true;
                break;
            }
            if (!value) continue;
            const remaining = maxBytes - total;
            if (value.byteLength > remaining) {
                chunks.push(value.subarray(0, remaining));
                total += remaining;
                break;
            }
            chunks.push(value);
            total += value.byteLength;
        }
        if (!reachedEof) {
            try { await reader.cancel(); } catch {}
        }
    } catch {
        try { await reader.cancel(); } catch {}
    } finally {
        try { reader.releaseLock(); } catch {}
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
    }
    return out;
}

async function readTextUpToBytes(resp, maxBytes = MAX_PLAYLIST_BYTES) {
    const bytes = await readUpToBytes(resp, maxBytes);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function parseContentRangeTotal(headerVal) {
    if (!headerVal) return 0;
    const m = String(headerVal).match(/bytes\s+(?:\d+-\d+|\*)\/(\d+)/i);
    if (!m) return 0;
    const n = parseInt(m[1], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseContentLength(headerVal) {
    if (!headerVal) return 0;
    const n = parseInt(String(headerVal), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function isDirectVideoResponse(resp, targetUrl, finalUrl) {
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    const contentLength = parseContentLength(resp.headers.get('content-length')) ||
        parseContentRangeTotal(resp.headers.get('content-range'));
    const hasDirectExt = DIRECT_VIDEO_EXT_RE.test(finalUrl || '') || DIRECT_VIDEO_EXT_RE.test(targetUrl || '');
    const hasDirectParam = DIRECT_FMT_PARAM_RE.test(targetUrl || '') || DIRECT_FMT_PARAM_RE.test(finalUrl || '');

    if (contentType.startsWith('video/')) return true;
    if (hasDirectParam && !contentType.includes('mpegurl') && !contentType.includes('json') && !contentType.includes('html')) {
        return true;
    }
    if (contentType.includes('octet-stream') && (contentLength > 2 * 1024 * 1024 || hasDirectExt)) {
        return true;
    }
    return false;
}

function pickBestVariantFromMaster(m3u8Text, baseUrl) {
    const lines = String(m3u8Text || '').split(/\r?\n/);
    let best = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

        let uri = '';
        for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j].trim();
            if (!next) continue;
            if (next.startsWith('#')) {
                if (next.startsWith('#EXT-X-STREAM-INF:')) break;
                continue;
            }
            uri = next;
            i = j;
            break;
        }
        if (!uri) continue;

        let variantUrl = '';
        try {
            variantUrl = new URL(uri, baseUrl).toString();
        } catch {
            continue;
        }

        const avgBwMatch = line.match(/AVERAGE-BANDWIDTH=(\d+)/i);
        const bwMatch = line.match(/(?:^|,)BANDWIDTH=(\d+)/i);
        const bandwidth = avgBwMatch ? (parseInt(avgBwMatch[1], 10) || 0) : (bwMatch ? (parseInt(bwMatch[1], 10) || 0) : 0);
        const manifestBitrateKbps = bandwidth > 0 ? Math.round(bandwidth / 1000) : 0;

        let res = { label: '', rank: 0, width: 0, height: 0 };
        const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        if (resMatch) {
            res = classifyDimensions(resMatch[1], resMatch[2]);
        } else {
            const hint = parseResolutionFromPathHint(variantUrl);
            if (hint.rank > 0) res = hint;
        }

        const candidate = { variantUrl, manifestBitrateKbps, resolution: res, bandwidth };
        if (
            !best ||
            candidate.resolution.rank > best.resolution.rank ||
            (candidate.resolution.rank === best.resolution.rank && candidate.bandwidth > best.bandwidth)
        ) {
            best = candidate;
        }
    }

    return best;
}

function pickRepresentativeSegment(mediaPlaylistText, baseUrl) {
    const lines = String(mediaPlaylistText || '').split(/\r?\n/);
    const segments = [];
    let pendingDuration = 0;
    let sawDiscontinuity = false;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#EXT-X-DISCONTINUITY')) {
            sawDiscontinuity = true;
            continue;
        }
        if (line.startsWith('#EXTINF:')) {
            const m = line.match(/^#EXTINF:([0-9]+(?:\.[0-9]+)?)/i);
            pendingDuration = m ? (parseFloat(m[1]) || 0) : 0;
            continue;
        }
        if (line.startsWith('#')) continue;

        let segUrl = '';
        try {
            segUrl = new URL(line, baseUrl).toString();
        } catch {
            pendingDuration = 0;
            continue;
        }

        segments.push({
            url: segUrl,
            duration: pendingDuration,
            afterDiscontinuity: sawDiscontinuity
        });
        pendingDuration = 0;
        sawDiscontinuity = false;
        if (segments.length >= 6) break;
    }

    if (segments.length === 0) return { segUrl: '', durationSec: 0 };

    // 优先选择非 discontinuity 后的第 2 个分片（跳过常见的片头广告切片）
    if (segments.length > 1) {
        const nonDiscIdx1 = segments.slice(1).find(s => !s.afterDiscontinuity && s.duration >= 2.0);
        if (nonDiscIdx1) return { segUrl: nonDiscIdx1.url, durationSec: nonDiscIdx1.duration };
    }
    const firstNonDisc = segments.find(s => !s.afterDiscontinuity && s.duration >= 2.0);
    if (firstNonDisc) return { segUrl: firstNonDisc.url, durationSec: firstNonDisc.duration };

    const firstWithDur = segments.find(s => s.duration > 0);
    if (firstWithDur) return { segUrl: firstWithDur.url, durationSec: firstWithDur.duration };

    return { segUrl: segments[0].url, durationSec: 0 };
}

function computeQualityScore({ bitrateKbps = 0, isDirectVideo = false, fileSizeBytes = 0, resolutionRank = 0 }) {
    if (bitrateKbps > 0) return bitrateKbps;
    if (isDirectVideo) {
        if (fileSizeBytes >= 1500 * 1024 * 1024) return 15000;
        if (fileSizeBytes >= 300 * 1024 * 1024) return 8000;
        return 5000;
    }
    return RESOLUTION_RANK_BASE_SCORE[resolutionRank] || 0;
}

function extractTsPayloads(uint8Array) {
    if (!uint8Array || uint8Array.length < 376) return null;
    if (uint8Array[0] !== 0x47 || uint8Array[188] !== 0x47) return null;
    const parts = [];
    let total = 0;
    for (let i = 0; i + 188 <= uint8Array.length; i += 188) {
        if (uint8Array[i] !== 0x47) {
            // 同步丢失则停止剥离
            break;
        }
        const afc = (uint8Array[i + 3] >> 4) & 0x03;
        const hasAdaptation = (afc & 0x02) !== 0;
        const hasPayload = (afc & 0x01) !== 0;
        if (!hasPayload) continue;
        let offset = i + 4;
        if (hasAdaptation) {
            if (offset >= i + 188) continue;
            const adaptLen = uint8Array[offset];
            offset += 1 + adaptLen;
        }
        if (offset < i + 188) {
            const slice = uint8Array.subarray(offset, i + 188);
            parts.push(slice);
            total += slice.byteLength;
        }
    }
    if (total === 0) return null;
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
        merged.set(p, pos);
        pos += p.byteLength;
    }
    return merged;
}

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

        const readSpsAt = (buf, nalStart) => {
            // 移除防竞争字节 00 00 03 -> 00 00
            const rbsp = [];
            const maxScan = Math.min(buf.length, nalStart + 128);
            for (let i = nalStart; i < maxScan; i++) {
                if (i + 2 < maxScan && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
                    break;
                }
                if (i + 3 < maxScan && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
                    break;
                }
                if (i + 2 < maxScan && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 3) {
                    rbsp.push(0, 0);
                    i += 2;
                    continue;
                }
                rbsp.push(buf[i]);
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

        const scanAnnexB = (buf) => {
            for (let i = 0; i < buf.length - 6; i++) {
                if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
                    const nalHeader = buf[i + 3];
                    if ((nalHeader & 0x80) === 0 && (nalHeader & 0x1f) === 7) {
                        const parsed = readSpsAt(buf, i + 4);
                        if (parsed) return parsed;
                    }
                }
            }
            return null;
        };

        const demuxed = extractTsPayloads(uint8Array);
        if (demuxed) {
            const fromTs = scanAnnexB(demuxed);
            if (fromTs) return fromTs;
        }
        return scanAnnexB(uint8Array);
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
        if (!resp.ok) {
            try { await resp.body?.cancel(); } catch {}
            return { text: '', finalUrl: url };
        }
        const text = await readTextUpToBytes(resp, MAX_PLAYLIST_BYTES);
        return { text, finalUrl: resp.url || url };
    } catch {
        return { text: '', finalUrl: url };
    } finally {
        clearTimeout(timer);
    }
}

async function fetchHeadContentLength(url, timeoutMs = HEAD_PROBE_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, {
            method: 'HEAD',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                'Accept': '*/*'
            },
            redirect: 'follow',
            signal: controller.signal
        });
        if (!resp.ok) return 0;
        return parseContentLength(resp.headers.get('content-length'));
    } catch {
        return 0;
    } finally {
        clearTimeout(timer);
    }
}

async function probeMediaSegmentStats(m3u8Text, baseUrl, currentRes) {
    const out = {
        resolution: currentRes || { label: '', rank: 0, width: 0, height: 0 },
        manifestBitrateKbps: 0,
        realBitrateKbps: 0
    };
    if (!m3u8Text) return out;

    try {
        let playlistText = m3u8Text;
        let currentBase = baseUrl;

        if (playlistText.includes('#EXT-X-STREAM-INF')) {
            const bestVar = pickBestVariantFromMaster(playlistText, currentBase);
            if (!bestVar) return out;
            if (bestVar.manifestBitrateKbps > 0) {
                out.manifestBitrateKbps = bestVar.manifestBitrateKbps;
            }
            if (
                bestVar.resolution.rank > out.resolution.rank ||
                (bestVar.resolution.rank === out.resolution.rank &&
                    bestVar.resolution.width * bestVar.resolution.height > out.resolution.width * out.resolution.height)
            ) {
                out.resolution = bestVar.resolution;
            }

            const subRes = await fetchTextWithTimeout(bestVar.variantUrl, SEGMENT_PROBE_TIMEOUT_MS);
            if (!subRes.text) return out;
            playlistText = subRes.text;
            currentBase = subRes.finalUrl || bestVar.variantUrl;

            const subHint = parseResolutionFromM3u8(playlistText, currentBase);
            if (subHint.rank > out.resolution.rank) {
                out.resolution = subHint;
            }
        } else {
            const firstLine = (playlistText.split(/\r?\n/).find(l => l.trim() && !l.trim().startsWith('#')) || '').trim();
            if (firstLine && /\.m3u8(\?|$)/i.test(firstLine)) {
                const subUrl = new URL(firstLine, currentBase).toString();
                const subRes = await fetchTextWithTimeout(subUrl, SEGMENT_PROBE_TIMEOUT_MS);
                if (!subRes.text) return out;
                playlistText = subRes.text;
                currentBase = subRes.finalUrl || subUrl;
            }
        }

        const { segUrl, durationSec } = pickRepresentativeSegment(playlistText, currentBase);
        if (!segUrl) return out;

        const isEncrypted = playlistText.includes('#EXT-X-KEY');
        const needDimensions = out.resolution.rank === 0 || out.resolution.width === 0;

        let totalBytes = 0;
        let segBuf = null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SEGMENT_PROBE_TIMEOUT_MS);
        try {
            const segResp = await fetch(segUrl, {
                method: 'GET',
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
                    'Range': `bytes=0-${MAX_SEGMENT_PROBE_BYTES - 1}`
                },
                redirect: 'follow',
                signal: controller.signal
            });
            if (segResp.ok || segResp.status === 206) {
                totalBytes = parseContentRangeTotal(segResp.headers.get('content-range'));
                if (totalBytes === 0 && segResp.status === 200) {
                    totalBytes = parseContentLength(segResp.headers.get('content-length'));
                }
                if (!isEncrypted && needDimensions) {
                    segBuf = await readUpToBytes(segResp, MAX_SEGMENT_PROBE_BYTES);
                } else {
                    try { await segResp.body?.cancel(); } catch {}
                }
            } else {
                try { await segResp.body?.cancel(); } catch {}
            }
        } catch {
            // 忽略分片读取异常
        } finally {
            clearTimeout(timer);
        }

        if (totalBytes === 0) {
            totalBytes = await fetchHeadContentLength(segUrl, HEAD_PROBE_TIMEOUT_MS);
        }

        if (totalBytes > 0 && durationSec > 0) {
            const kbps = Math.round((totalBytes * 8) / (durationSec * 1000));
            if (kbps >= 50 && kbps <= 120000) {
                out.realBitrateKbps = kbps;
            }
        }

        if (segBuf && !isEncrypted && needDimensions) {
            const dims = parseH264SpsFromTs(segBuf);
            if (dims) {
                const cls = classifyDimensions(dims.width, dims.height);
                if (
                    cls.rank > out.resolution.rank ||
                    (cls.rank === out.resolution.rank && out.resolution.width === 0)
                ) {
                    out.resolution = cls;
                }
            }
        }
    } catch {
        // 忽略探测异常
    }
    return out;
}

async function probeCandidate(candidate, reqOrigin = '') {
    const targetUrl = String(candidate?.url || '').trim();
    const base = {
        source_code: candidate?.source_code || '',
        source_name: candidate?.source_name || '',
        vod_id: candidate?.vod_id != null ? String(candidate.vod_id) : '',
        url: targetUrl,
        ok: false,
        corsOk: false,
        isDirectVideo: false,
        fileSizeBytes: 0,
        bitrateKbps: 0,
        bitrateMbps: 0,
        bitrateSource: '',
        qualityScore: 0,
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
        const reqHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': '*/*',
            'X-LibreTV-Probe': '1'
        };
        if (reqOrigin) reqHeaders['Origin'] = reqOrigin;

        const resp = await fetch(targetUrl, {
            method: 'GET',
            headers: reqHeaders,
            redirect: 'follow',
            signal: controller.signal
        });
        const ms = Date.now() - started;

        if (!resp.ok && resp.status !== 206) {
            try { await resp.body?.cancel(); } catch {}
            return { ...base, ms, error: `HTTP ${resp.status}` };
        }

        const allowOrigin = (resp.headers.get('access-control-allow-origin') || '').trim();
        const corsOk = Boolean(allowOrigin && (allowOrigin === '*' || (reqOrigin && allowOrigin === reqOrigin)));
        const finalUrl = resp.url || targetUrl;

        // 直链视频（MP4/MKV/网盘原画流）：立即取消 body 读取，防止大文件 OOM
        if (isDirectVideoResponse(resp, targetUrl, finalUrl)) {
            const fileSizeBytes = parseContentRangeTotal(resp.headers.get('content-range')) ||
                parseContentLength(resp.headers.get('content-length'));
            try { await resp.body?.cancel(); } catch {}
            clearTimeout(timer);

            let res = parseResolutionFromPathHint(finalUrl);
            if (res.rank === 0) res = parseResolutionFromPathHint(targetUrl);
            const qualityScore = computeQualityScore({
                bitrateKbps: 0,
                isDirectVideo: true,
                fileSizeBytes,
                resolutionRank: res.rank
            });

            return {
                ...base,
                ok: true,
                corsOk,
                isDirectVideo: true,
                fileSizeBytes,
                bitrateKbps: 0,
                bitrateMbps: 0,
                bitrateSource: 'direct',
                qualityScore,
                resolution: res.label,
                resolutionRank: res.rank,
                width: res.width || 0,
                height: res.height || 0,
                ms,
                error: ''
            };
        }

        const text = await readTextUpToBytes(resp, MAX_PLAYLIST_BYTES);
        clearTimeout(timer);
        const trimmed = (text || '').trim();

        if (!trimmed.startsWith('#EXTM3U')) {
            return { ...base, ms, corsOk, error: '非 M3U8' };
        }

        let res = parseResolutionFromM3u8(trimmed, finalUrl);
        const segStats = await probeMediaSegmentStats(trimmed, finalUrl, res);
        res = segStats.resolution;

        const bitrateKbps = segStats.realBitrateKbps || segStats.manifestBitrateKbps || 0;
        const bitrateMbps = bitrateKbps > 0 ? Number((bitrateKbps / 1000).toFixed(2)) : 0;
        const bitrateSource = segStats.realBitrateKbps > 0
            ? 'segment'
            : (segStats.manifestBitrateKbps > 0 ? 'manifest' : '');
        const qualityScore = computeQualityScore({
            bitrateKbps,
            isDirectVideo: false,
            fileSizeBytes: 0,
            resolutionRank: res.rank
        });

        return {
            ...base,
            ok: true,
            corsOk,
            isDirectVideo: false,
            fileSizeBytes: 0,
            bitrateKbps,
            bitrateMbps,
            bitrateSource,
            qualityScore,
            resolution: res.label,
            resolutionRank: res.rank,
            width: res.width || 0,
            height: res.height || 0,
            ms,
            error: ''
        };
    } catch (err) {
        return {
            ...base,
            ms: Date.now() - started,
            error: err && err.name === 'AbortError' ? '超时' : '连接失败'
        };
    } finally {
        clearTimeout(timer);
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

    const reqOrigin = request.headers.get('Origin') || new URL(request.url).origin;
    const results = await mapWithConcurrency(candidates, MAX_CONCURRENCY, (c) => probeCandidate(c, reqOrigin));

    // 按可用性 > 真实码率/画质分桶 > 分辨率(4K>1080P>720P>SD) > CORS 直连 > 延迟 排序（严格可传递）
    results.sort((a, b) => {
        if (a.ok !== b.ok) return a.ok ? -1 : 1;
        const bucketA = Math.round((a.qualityScore || 0) / 300);
        const bucketB = Math.round((b.qualityScore || 0) / 300);
        if (bucketB !== bucketA) return bucketB - bucketA;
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
