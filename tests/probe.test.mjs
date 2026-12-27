import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { onRequest } from '../functions/edge/probe.js';

const ORIGINAL_FETCH = globalThis.fetch;

function makeAuthedRequest(candidates, password = 'test-password') {
    const auth = crypto.createHash('sha256').update(password).digest('hex');
    const ts = String(Date.now());
    const url = `https://libretv.example/edge/probe?auth=${auth}&t=${ts}`;
    return new Request(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Origin: 'https://libretv.example'
        },
        body: JSON.stringify({ candidates })
    });
}

test.afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
});

test('probe ranks high-bitrate 1080P above low-bitrate fake 1080P and measures encrypted M3U8 bitrate', async () => {
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);

        // Low-bitrate fake 1080P (1.2 Mbps: 600 KB for 4s)
        if (u === 'https://low.example/index.m3u8') {
            return new Response(
                '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n',
                { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*' } }
            );
        }
        if (u === 'https://low.example/seg1.ts') {
            return new Response(new Uint8Array(64), {
                status: 206,
                headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-63/600000' }
            });
        }

        // High-bitrate encrypted 1080P (5.2 Mbps: 2.6 MB for 4s)
        if (u === 'https://high.example/1080p/index.m3u8') {
            return new Response(
                '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.key"\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n',
                { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*' } }
            );
        }
        if (u === 'https://high.example/1080p/seg1.ts') {
            return new Response(new Uint8Array(64), {
                status: 206,
                headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-63/2600000' }
            });
        }

        // Master playlist: must pick 1080p (5.0M) instead of first 480p (0.8M)
        if (u === 'https://master.example/master.m3u8') {
            return new Response(
                '#EXTM3U\n' +
                '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480\n480p.m3u8\n' +
                '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\n1080p.m3u8\n',
                { headers: { 'content-type': 'application/vnd.apple.mpegurl', 'access-control-allow-origin': '*' } }
            );
        }
        if (u === 'https://master.example/1080p.m3u8') {
            return new Response(
                '#EXTM3U\n#EXTINF:5.0,\nchunk0.ts\n#EXTINF:5.0,\nchunk1.ts\n',
                { headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
            );
        }
        if (u === 'https://master.example/chunk1.ts') {
            // 5s, 4MB => 6.4 Mbps
            return new Response(new Uint8Array(64), {
                status: 206,
                headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-63/4000000' }
            });
        }

        return new Response('missing', { status: 404 });
    };

    const req = makeAuthedRequest([
        { source_code: 'low', source_name: '低码率站', vod_id: '1', url: 'https://low.example/index.m3u8' },
        { source_code: 'high', source_name: '高码率加密站', vod_id: '2', url: 'https://high.example/1080p/index.m3u8' },
        { source_code: 'master', source_name: '多档位站', vod_id: '3', url: 'https://master.example/master.m3u8' }
    ]);

    const res = await onRequest({ request: req, env: { PASSWORD: 'test-password' } });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.results.length, 3);

    // Order must be: master (6.4M) > high (5.2M) > low (1.2M)
    assert.equal(data.results[0].source_code, 'master');
    assert.equal(data.results[0].resolution, '1080P');
    assert.equal(data.results[0].bitrateKbps, 6400);
    assert.equal(data.results[0].bitrateMbps, 6.4);
    assert.equal(data.results[0].bitrateSource, 'segment');

    assert.equal(data.results[1].source_code, 'high');
    assert.equal(data.results[1].resolution, '1080P');
    assert.equal(data.results[1].bitrateKbps, 5200);
    assert.equal(data.results[1].bitrateSource, 'segment');

    assert.equal(data.results[2].source_code, 'low');
    assert.equal(data.results[2].bitrateKbps, 1200);
});

test('probe handles direct 4GB MP4 video without reading body and ranks it above low-bitrate M3U8', async () => {
    let bodyCancelled = false;
    let sawProbeHeader = false;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        const h = new Headers(opts.headers || {});
        if (h.get('x-libretv-probe') === '1') sawProbeHeader = true;
        if (u.includes('/stream?mode=quark_raw')) {
            const stream = new ReadableStream({
                pull() {},
                cancel() {
                    bodyCancelled = true;
                }
            });
            return new Response(stream, {
                status: 200,
                headers: {
                    'content-type': 'video/mp4',
                    'content-length': String(4 * 1024 ** 3),
                    'access-control-allow-origin': '*'
                }
            });
        }
        if (u === 'https://cms.example/index.m3u8') {
            return new Response('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n', {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            });
        }
        if (u === 'https://cms.example/seg0.ts') {
            // 1.5 Mbps
            return new Response(new Uint8Array(64), {
                status: 206,
                headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-63/750000' }
            });
        }
        return new Response('missing', { status: 404 });
    };

    const req = makeAuthedRequest([
        { source_code: 'cms', source_name: '采集站', vod_id: '1', url: 'https://cms.example/index.m3u8' },
        { source_code: 'quark', source_name: '夸克原画', vod_id: '2', url: 'https://adapter.example/stream?mode=quark_raw&fmt=direct&ext=.mp4' }
    ]);

    const res = await onRequest({ request: req, env: { PASSWORD: 'test-password' } });
    assert.equal(res.status, 200);
    const data = await res.json();

    assert.equal(sawProbeHeader, true, 'probe must send X-LibreTV-Probe: 1 header');
    assert.equal(bodyCancelled, true, 'direct video body must be cancelled immediately');
    assert.equal(data.results[0].source_code, 'quark');
    assert.equal(data.results[0].ok, true);
    assert.equal(data.results[0].isDirectVideo, true);
    assert.equal(data.results[0].fileSizeBytes, 4 * 1024 ** 3);
    assert.equal(data.results[0].qualityScore, 15000);
    assert.equal(data.results[1].source_code, 'cms');
});
