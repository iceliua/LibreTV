import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import worker, { encodeSafeId, decodeSafeId, isBlockedTargetUrl } from '../src/worker.js';

const ORIGINAL_FETCH = globalThis.fetch;

function hmacHex(secret, msg) {
    return crypto.createHmac('sha256', secret).update(msg).digest('hex');
}

function assertLibreTvCompatible(data) {
    assert.equal(data.code, 1);
    assert.ok(Array.isArray(data.list), 'data.list must be an array');
    for (const item of data.list) {
        assert.match(item.vod_id, /^[\w-]+$/, `Invalid vod_id for LibreTV: ${item.vod_id}`);
        assert.ok(typeof item.vod_name === 'string' && item.vod_name.length > 0);
        if (item.vod_play_url) {
            // 复刻 LibreTV js/api.js 的播放地址解析逻辑
            const playSources = item.vod_play_url.split('$$$');
            const episodeList = playSources[0].split('#');
            const urls = episodeList
                .map(ep => {
                    const parts = ep.split('$');
                    return parts.length > 1 ? parts[1] : '';
                })
                .filter(u => u && (u.startsWith('http://') || u.startsWith('https://')));
            assert.ok(urls.length > 0, `playSources[0] must yield valid http(s) URLs, got: ${playSources[0]}`);
        }
    }
}

test.afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
});

test('health endpoint returns ok without leaking secrets or upstream URLs', async () => {
    const env = {
        AUTH_TOKEN: 'super-secret-token',
        STREAM_SECRET: 'stream-secret',
        UPSTREAMS_JSON: JSON.stringify({
            srcA: { name: 'A', type: 'maccms-json', url: 'https://private-upstream.example/api', headers: { Authorization: 'Bearer xyz' } }
        })
    };
    const res = await worker.fetch(new Request('https://adapter.example/health'), env);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.authRequired, true);
    assert.deepEqual(body.sources, ['srcA']);
    const raw = JSON.stringify(body);
    assert.ok(!raw.includes('super-secret-token'));
    assert.ok(!raw.includes('stream-secret'));
    assert.ok(!raw.includes('private-upstream.example'));
    assert.ok(!raw.includes('Bearer xyz'));
});

test('safe vod_id round-trip for slashes, dots, and Chinese characters', () => {
    const cases = ['12345', 'abc_def-99', 'movie/2026/三体:第1季', 'b64_already_prefixed', 'agg_collision'];
    for (const raw of cases) {
        const safe = encodeSafeId(raw);
        assert.match(safe, /^[\w-]+$/);
        assert.equal(decodeSafeId(safe), raw);
    }
});

test('path-based token auth and double-question-mark recovery', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
        code: 1,
        page: 1,
        pagecount: 1,
        list: [{
            vod_id: '101',
            vod_name: '测试片',
            vod_play_from: 'm3u8',
            vod_play_url: 'HD$https://cdn.example/test.m3u8'
        }]
    }), { headers: { 'content-type': 'application/json' } });

    const env = {
        AUTH_TOKEN: 'tok_abc123',
        UPSTREAM_URL: 'https://up.example/api.php/provide/vod'
    };

    const unauth = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=测试'), env);
    assert.equal(unauth.status, 401);

    const wrong = await worker.fetch(new Request('https://adapter.example/t/wrong/api?ac=videolist&wd=测试'), env);
    assert.equal(wrong.status, 401);

    const okPath = await worker.fetch(new Request('https://adapter.example/t/tok_abc123/api?ac=videolist&wd=测试'), env);
    assert.equal(okPath.status, 200);
    assertLibreTvCompatible(await okPath.json());

    // 兼容 LibreTV 误拼接出的双问号 ?token=... ?ac=videolist
    const doubleQ = await worker.fetch(new Request('https://adapter.example/api?token=tok_abc123?ac=videolist&wd=测试'), env);
    assert.equal(doubleQ.status, 200);
    assertLibreTvCompatible(await doubleQ.json());
});

test('maccms-json prioritizes direct m3u8 line over html embed line', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({
        code: 1,
        page: 1,
        pagecount: 1,
        list: [{
            vod_id: '55',
            vod_name: '流浪地球',
            vod_pic: '//img.example/poster.jpg',
            vod_content: '<p>科幻大片</p>',
            vod_play_from: 'webplayer$$$hls_m3u8',
            vod_play_url: '第1集$https://embed.example/share/55.html#第2集$https://embed.example/share/56.html$$$第1集$https://cdn.example/1.m3u8#第2集$https://cdn.example/2.m3u8'
        }]
    }), { headers: { 'content-type': 'application/json' } });

    const env = { UPSTREAM_URL: 'https://up.example/api.php/provide/vod' };
    const res = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=流浪地球'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assertLibreTvCompatible(data);
    assert.equal(data.list[0].vod_pic, 'https://img.example/poster.jpg');
    assert.equal(data.list[0].vod_content, '科幻大片');
    assert.equal(data.list[0].vod_play_from.split('$$$')[0], 'hls_m3u8');
    assert.ok(data.list[0].vod_play_url.split('$$$')[0].includes('.m3u8'));
});

test('maccms-xml auto-detection parses CDATA, entities, and sorts play lines', async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
    <rss version="5.1">
      <list page="1" pagecount="3" pagesize="20" recordcount="42">
        <video>
          <id>888</id>
          <name><![CDATA[Tom & Jerry <Classic>]]></name>
          <type>动漫</type>
          <pic><![CDATA[//img.example/tj.jpg]]></pic>
          <year>2024</year>
          <note><![CDATA[更新至10集]]></note>
          <des><![CDATA[<b>经典</b> &amp; 搞笑]]></des>
          <dl>
            <dd flag="iframe"><![CDATA[第1集$https://player.example/embed/1.html]]></dd>
            <dd flag="ffm3u8"><![CDATA[第1集$https://cdn.example/ep1.m3u8#第2集$https://cdn.example/ep2.m3u8]]></dd>
          </dl>
        </video>
      </list>
    </rss>`;

    globalThis.fetch = async () => new Response(xml, { headers: { 'content-type': 'text/xml; charset=utf-8' } });
    const env = { UPSTREAM_URL: 'https://xml.example/api.php/provide/vod/at/xml/', UPSTREAM_TYPE: 'auto' };
    const res = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=tom'), env);
    assert.equal(res.status, 200);
    const data = await res.json();
    assertLibreTvCompatible(data);
    assert.equal(data.pagecount, 3);
    assert.equal(data.total, 42);
    assert.equal(data.list[0].vod_name, 'Tom & Jerry <Classic>');
    assert.equal(data.list[0].vod_pic, 'https://img.example/tj.jpg');
    assert.equal(data.list[0].vod_remarks, '更新至10集');
    assert.equal(data.list[0].vod_content, '经典 & 搞笑');
    assert.equal(data.list[0].vod_play_from.split('$$$')[0], 'ffm3u8');
});

test('json-map converts non-standard search/detail JSON and round-trips special vod_id', async () => {
    const calledUrls = [];
    globalThis.fetch = async (url) => {
        calledUrls.push(String(url));
        if (String(url).includes('/search?')) {
            return new Response(JSON.stringify({
                meta: { pages: 2, count: 1 },
                data: {
                    items: [{
                        uid: 'series/三体-2024',
                        title: '三体',
                        cover: 'https://img.example/santi.jpg',
                        year: '2024',
                        category: '科幻',
                        badge: '全30集',
                        summary: '地球往事'
                    }]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
            data: {
                uid: 'series/三体-2024',
                title: '三体',
                episodes: [
                    { label: '第01集', src: 'https://media.example/santi/01.m3u8' },
                    { label: '第02集', src: 'https://media.example/santi/02.m3u8' }
                ]
            }
        }), { headers: { 'content-type': 'application/json' } });
    };

    const env = {
        UPSTREAMS_JSON: JSON.stringify({
            custom1: {
                name: '自定义JSON',
                type: 'json-map',
                searchUrl: 'https://custom.example/search?q={wd}&page={pg}',
                detailUrl: 'https://custom.example/detail?id={id}',
                listPath: 'data.items',
                detailPath: 'data',
                pagecountPath: 'meta.pages',
                totalPath: 'meta.count',
                fields: {
                    id: 'uid',
                    name: 'title',
                    pic: 'cover',
                    year: 'year',
                    type: 'category',
                    remarks: 'badge',
                    content: 'summary',
                    episodesPath: 'episodes',
                    episodeName: 'label',
                    episodeUrl: 'src'
                }
            }
        })
    };

    const searchRes = await worker.fetch(new Request('https://adapter.example/s/custom1?ac=videolist&wd=三体'), env);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assertLibreTvCompatible(searchData);
    assert.equal(searchData.pagecount, 2);
    const safeId = searchData.list[0].vod_id;
    assert.ok(safeId.startsWith('b64_'));

    const detailRes = await worker.fetch(new Request(`https://adapter.example/s/custom1?ac=videolist&ids=${safeId}`), env);
    assert.equal(detailRes.status, 200);
    const detailData = await detailRes.json();
    assertLibreTvCompatible(detailData);
    assert.ok(calledUrls[1].includes(encodeURIComponent('series/三体-2024')));
    assert.equal(detailData.list[0].vod_play_url, '第01集$https://media.example/santi/01.m3u8#第02集$https://media.example/santi/02.m3u8');
});

test('aggregate merges XML and json-map sources and routes detail lookups', async () => {
    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.startsWith('https://xml.example/')) {
            return new Response(
                `<list page="1" pagecount="1"><video><id>11</id><name>XML片</name><dl><dd flag="m3u8">正片$https://cdn1.example/a.m3u8</dd></dl></video></list>`,
                { headers: { 'content-type': 'text/xml' } }
            );
        }
        if (u.includes('/detail/')) {
            return new Response(JSON.stringify({
                item: {
                    id: 'x/22',
                    name: 'JSON片',
                    eps: [{ n: 'HD', u: 'https://cdn2.example/b.m3u8' }]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
            items: [{ id: 'x/22', name: 'JSON片' }]
        }), { headers: { 'content-type': 'application/json' } });
    };

    const env = {
        UPSTREAMS_JSON: JSON.stringify({
            s_xml: { name: 'XML站', type: 'maccms-xml', url: 'https://xml.example/api' },
            s_json: {
                name: 'JSON站',
                type: 'json-map',
                searchUrl: 'https://json.example/s?q={wd}',
                detailUrl: 'https://json.example/detail/{id}',
                listPath: 'items',
                detailPath: 'item',
                fields: { id: 'id', name: 'name', episodesPath: 'eps', episodeName: 'n', episodeUrl: 'u' }
            },
            mix: { name: '聚合', type: 'aggregate', sources: ['s_xml', 's_json'] }
        })
    };

    const searchRes = await worker.fetch(new Request('https://adapter.example/s/mix?ac=videolist&wd=片'), env);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assertLibreTvCompatible(searchData);
    assert.equal(searchData.list.length, 2);

    const jsonEntry = searchData.list.find(i => i.vod_name === 'JSON片');
    assert.ok(jsonEntry.vod_id.startsWith('agg_s_json__'));

    const detailRes = await worker.fetch(new Request(`https://adapter.example/s/mix?ac=videolist&ids=${jsonEntry.vod_id}`), env);
    assert.equal(detailRes.status, 200);
    const detailData = await detailRes.json();
    assertLibreTvCompatible(detailData);
    assert.equal(detailData.list.length, 1);
    assert.equal(detailData.list[0].vod_id, jsonEntry.vod_id);
    assert.ok(detailData.list[0].vod_play_url.includes('https://cdn2.example/b.m3u8'));
});

test('/stream enforces HMAC signature, blocks SSRF, rewrites M3U8, and forwards Range', async () => {
    const secret = 'my-stream-secret';
    const env = {
        STREAM_SECRET: secret,
        PROXY_PLAY_URLS: 'true',
        UPSTREAM_URL: 'https://up.example/api.php/provide/vod',
        UPSTREAM_REFERER: 'https://ref.example/'
    };

    // 1. SSRF check helper
    assert.equal(isBlockedTargetUrl('http://127.0.0.1/secret'), true);
    assert.equal(isBlockedTargetUrl('http://169.254.169.254/latest/meta-data/'), true);
    assert.equal(isBlockedTargetUrl('http://10.0.0.1/admin'), true);
    assert.equal(isBlockedTargetUrl('http://192.168.1.1/router'), true);
    assert.equal(isBlockedTargetUrl('http://[::1]/'), true);
    assert.equal(isBlockedTargetUrl('file:///etc/passwd'), true);
    assert.equal(isBlockedTargetUrl('https://cdn.example.com/video.m3u8'), false);

    // 2. Forged / expired signatures return 403
    const forged = await worker.fetch(
        new Request(`https://adapter.example/stream?u=${encodeURIComponent('https://cdn.example/a.m3u8')}&src=default&exp=${Math.floor(Date.now() / 1000) + 600}&sig=${'0'.repeat(64)}`),
        env
    );
    assert.equal(forged.status, 403);

    const pastExp = Math.floor(Date.now() / 1000) - 60;
    const pastSig = hmacHex(secret, `https://cdn.example/a.m3u8|default|${pastExp}`);
    const expired = await worker.fetch(
        new Request(`https://adapter.example/stream?u=${encodeURIComponent('https://cdn.example/a.m3u8')}&src=default&exp=${pastExp}&sig=${pastSig}`),
        env
    );
    assert.equal(expired.status, 403);

    // 3. Valid signature pointing to private IP is blocked with 403
    const validExp = Math.floor(Date.now() / 1000) + 600;
    const ssrfUrl = 'http://169.254.169.254/latest/meta-data/';
    const ssrfSig = hmacHex(secret, `${ssrfUrl}|default|${validExp}`);
    const ssrfRes = await worker.fetch(
        new Request(`https://adapter.example/stream?u=${encodeURIComponent(ssrfUrl)}&src=default&exp=${validExp}&sig=${ssrfSig}`),
        env
    );
    assert.equal(ssrfRes.status, 403);

    // 4. M3U8 rewriting + Range forwarding + Referer injection
    const seenRequests = [];
    globalThis.fetch = async (url, init) => {
        seenRequests.push({ url: String(url), headers: init?.headers });
        if (String(url).endsWith('playlist.m3u8')) {
            return new Response(
                `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI="enc.key"\n#EXTINF:5.0,\nseg1.ts\n`,
                { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
            );
        }
        return new Response('fake-ts-bytes', {
            status: 206,
            headers: {
                'content-type': 'video/mp2t',
                'content-range': 'bytes 0-12/13',
                'accept-ranges': 'bytes'
            }
        });
    };

    const m3u8Url = 'https://cdn.example/live/playlist.m3u8';
    const m3u8Sig = hmacHex(secret, `${m3u8Url}|default|${validExp}`);
    const m3u8Res = await worker.fetch(
        new Request(`https://adapter.example/stream?u=${encodeURIComponent(m3u8Url)}&src=default&exp=${validExp}&sig=${m3u8Sig}`),
        env
    );
    assert.equal(m3u8Res.status, 200);
    assert.equal(seenRequests[0].headers.get('Referer'), 'https://ref.example/');
    const rewritten = await m3u8Res.text();
    assert.ok(rewritten.includes('URI="https://adapter.example/stream?u=https%3A%2F%2Fcdn.example%2Flive%2Fenc.key'), rewritten);
    assert.ok(rewritten.includes('https://adapter.example/stream?u=https%3A%2F%2Fcdn.example%2Flive%2Fseg1.ts'), rewritten);

    // Follow rewritten segment URL with Range header
    const segLine = rewritten.split('\n').find(l => l.startsWith('https://adapter.example/stream?'));
    const segRes = await worker.fetch(new Request(segLine, { headers: { Range: 'bytes=0-12' } }), env);
    assert.equal(segRes.status, 206);
    assert.equal(segRes.headers.get('content-range'), 'bytes 0-12/13');
    assert.equal(seenRequests[1].headers.get('Range'), 'bytes=0-12');
});

test('adult content filter defaults ON, supports per-request override, and honors LOCK_FILTER_ADULT', async () => {
    const sampleList = [
        { vod_id: '1', vod_name: 'Avatar', type_name: '科幻片', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/avatar.m3u8' },
        { vod_id: '2', vod_name: '某伦理电影', type_name: '伦理片', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/2.m3u8' },
        { vod_id: '3', vod_name: '某理论电影', type_name: '理论片', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/3.m3u8' },
        { vod_id: '4', vod_name: '某福利视频', type_name: '福利视频', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/4.m3u8' },
        { vod_id: '5', vod_name: '某成人动漫', type_name: '成人动漫', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/5.m3u8' },
        { vod_id: '6', vod_name: '某电影', type_name: 'AV', vod_play_from: 'm3u8', vod_play_url: 'HD$https://cdn.example/6.m3u8' }
    ];

    globalThis.fetch = async () => new Response(JSON.stringify({
        code: 1,
        page: 1,
        pagecount: 1,
        total: sampleList.length,
        list: sampleList
    }), { headers: { 'content-type': 'application/json' } });

    const baseEnv = { UPSTREAM_URL: 'https://up.example/api.php/provide/vod' };

    // 1. /health reports filterAdultDefault: true
    const health = await (await worker.fetch(new Request('https://adapter.example/health'), baseEnv)).json();
    assert.equal(health.filterAdultDefault, true);

    // 2. Default ON filters out adult categories while keeping normal Avatar
    const defRes = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=test'), baseEnv);
    assert.equal(defRes.headers.get('X-Adapter-Filter-Adult'), '1');
    const defData = await defRes.json();
    assert.equal(defData.list.length, 1);
    assert.equal(defData.list[0].vod_name, 'Avatar');
    assert.equal(defData.total, 1);

    // 3. Query param override (&filterAdult=0 / &yellowFilter=false)
    const off1 = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=test&filterAdult=0'), baseEnv);
    assert.equal(off1.headers.get('X-Adapter-Filter-Adult'), '0');
    assert.equal((await off1.json()).list.length, 6);

    const off2 = await worker.fetch(new Request('https://adapter.example/api?ac=videolist&wd=test&yellowFilter=false'), baseEnv);
    assert.equal(off2.headers.get('X-Adapter-Filter-Adult'), '0');
    assert.equal((await off2.json()).list.length, 6);

    // 4. Route prefix override (/raw/api and /clean/api)
    const rawRes = await worker.fetch(new Request('https://adapter.example/raw/api?ac=videolist&wd=test'), baseEnv);
    assert.equal(rawRes.headers.get('X-Adapter-Filter-Adult'), '0');
    assert.equal((await rawRes.json()).list.length, 6);

    const cleanRes = await worker.fetch(new Request('https://adapter.example/clean/api?ac=videolist&wd=test'), { ...baseEnv, FILTER_ADULT: 'false' });
    assert.equal(cleanRes.headers.get('X-Adapter-Filter-Adult'), '1');
    assert.equal((await cleanRes.json()).list.length, 1);

    // 5. LOCK_FILTER_ADULT=true blocks all bypasses
    const lockedEnv = { ...baseEnv, LOCK_FILTER_ADULT: 'true' };
    const locked1 = await worker.fetch(new Request('https://adapter.example/raw/api?ac=videolist&wd=test&filterAdult=0'), lockedEnv);
    assert.equal(locked1.headers.get('X-Adapter-Filter-Adult'), '1');
    assert.equal((await locked1.json()).list.length, 1);
});

test('quark adapter auto-mounts via QUARK_COOKIE, sorts folder episodes, proxies 4K HLS & raw fallback without leaking cookie', async () => {
    const cookie = '__pus=secret_quark_cookie_123';
    const seenHeaders = [];
    const seenUrls = [];

    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        const h = new Headers(opts.headers || {});
        seenUrls.push(u);
        seenHeaders.push({ url: u, cookie: h.get('cookie'), referer: h.get('referer'), range: h.get('range') });

        if (u.includes('/file/search?')) {
            return new Response(JSON.stringify({
                metadata: { _total: 2 },
                data: {
                    list: [
                        { fid: 'dir1', file_name: '三体 4K合集', dir: true, file_type: 0 },
                        { fid: 'vid1', file_name: '流浪地球2.2160p.Remux.mkv', dir: false, file_type: 1, obj_category: 'video', size: 12 * 1024 ** 3 },
                        { fid: 'doc1', file_name: '字幕说明.txt', dir: false, file_type: 1, obj_category: 'doc', size: 1024 }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }

        if (u.includes('/file/sort?')) {
            return new Response(JSON.stringify({
                data: {
                    list: [
                        { fid: 'ep10', file_name: '第10集.mp4', dir: false, file_type: 1, obj_category: 'video', size: 2e9 },
                        { fid: 'ep2', file_name: '第2集.mp4', dir: false, file_type: 1, obj_category: 'video', size: 2e9 },
                        { fid: 'ep1', file_name: '第1集.mp4', dir: false, file_type: 1, obj_category: 'video', size: 2e9 }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }

        if (u.includes('/file/v2/play?')) {
            const body = JSON.parse(opts.body || '{}');
            if (body.fid === 'ep1') {
                return new Response(JSON.stringify({
                    data: {
                        video_list: [
                            { resolution: 'high', video_info: { url: 'https://qcdn.example/high.m3u8' } },
                            { resolution: '4k', video_info: { url: 'https://qcdn.example/4k.m3u8' } }
                        ]
                    }
                }), { headers: { 'content-type': 'application/json' } });
            }
            // ep2 simulates un-transcoded file -> fallback to raw download
            return new Response(JSON.stringify({ data: { video_list: [] } }), { headers: { 'content-type': 'application/json' } });
        }

        if (u.includes('/file/download?')) {
            const body = JSON.parse(opts.body || '{}');
            return new Response(JSON.stringify({
                data: [{ fid: body.fids[0], download_url: `https://qdl.example/raw/${body.fids[0]}.mp4` }]
            }), { headers: { 'content-type': 'application/json' } });
        }

        if (u === 'https://qcdn.example/4k.m3u8') {
            return new Response('#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n', {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            });
        }

        if (u.startsWith('https://qdl.example/raw/')) {
            return new Response('FAKE_MP4_BYTES', {
                status: 206,
                headers: {
                    'content-type': 'video/mp4',
                    'content-length': '14',
                    'content-range': 'bytes 0-13/1000',
                    'accept-ranges': 'bytes'
                }
            });
        }

        if (u === 'https://qcdn.example/seg0.ts') {
            return new Response('TSDATA', { headers: { 'content-type': 'video/mp2t' } });
        }

        return new Response('not found', { status: 404 });
    };

    const env = {
        AUTH_TOKEN: 'tok_quark',
        STREAM_SECRET: 'sec_quark',
        QUARK_COOKIE: cookie,
        QUARK_PLAY_MODE: 'auto'
    };

    // 1. /health lists quark & default without leaking QUARK_COOKIE
    const healthRaw = await (await worker.fetch(new Request('https://adapter.example/health'), env)).text();
    const health = JSON.parse(healthRaw);
    assert.ok(health.sources.includes('quark'));
    assert.ok(health.sources.includes('default'));
    assert.ok(!healthRaw.includes(cookie));

    // 2. Search returns folder + video (filters out doc), formats quality & size remarks
    const searchRes = await worker.fetch(new Request('https://adapter.example/t/tok_quark/s/quark?ac=videolist&wd=三体'), env);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assertLibreTvCompatible(searchData);
    assert.equal(searchData.list.length, 2);
    assert.equal(searchData.list[0].vod_remarks, '夸克合集');
    assert.equal(searchData.list[1].vod_remarks, '4K · 12.0 GB');
    assert.ok(!JSON.stringify(searchData).includes(cookie));

    // 3. Folder detail natural-sorts episodes (第1集, 第2集, 第10集)
    const folderId = searchData.list[0].vod_id;
    const detailRes = await worker.fetch(new Request(`https://adapter.example/t/tok_quark/s/quark?ac=videolist&ids=${folderId}`), env);
    const detailData = await detailRes.json();
    assertLibreTvCompatible(detailData);
    const froms = detailData.list[0].vod_play_from.split('$$$');
    assert.deepEqual(froms, ['quark_hls', 'quark_raw']);
    const hlsEps = detailData.list[0].vod_play_url.split('$$$')[0].split('#');
    assert.deepEqual(hlsEps.map(e => e.split('$')[0]), ['第1集', '第2集', '第10集']);

    // 4. Play ep1 via quark_auto -> returns multi-bitrate Master M3U8 with 4k & high variants
    const ep1Url = hlsEps[0].split('$')[1];
    const masterRes = await worker.fetch(new Request(ep1Url), env);
    assert.equal(masterRes.status, 200);
    const masterText = await masterRes.text();
    assert.ok(masterText.includes('#EXT-X-STREAM-INF'));
    assert.ok(masterText.includes(encodeURIComponent('https://qcdn.example/4k.m3u8')));
    assert.ok(masterText.includes(encodeURIComponent('https://qcdn.example/high.m3u8')));

    // 4b. Fetch 4k variant -> returns rewritten media playlist referencing seg0.ts
    const var4kUrl = masterText.split('\n').find(l => l.includes(encodeURIComponent('https://qcdn.example/4k.m3u8')));
    const m3u8Res = await worker.fetch(new Request(var4kUrl), env);
    assert.equal(m3u8Res.status, 200);
    const m3u8Text = await m3u8Res.text();
    assert.ok(m3u8Text.includes('/stream?u='));
    assert.ok(m3u8Text.includes(encodeURIComponent('https://qcdn.example/seg0.ts')));

    // 5. Fetch rewritten TS segment -> forwards Quark Cookie & Referer and sets cache header
    const segUrl = m3u8Text.split('\n').find(l => l.startsWith('https://adapter.example/stream?'));
    const segRes = await worker.fetch(new Request(segUrl), env);
    assert.equal(segRes.status, 200);
    assert.equal(segRes.headers.get('cache-control'), 'public, max-age=3600');
    const segCall = seenHeaders.find(h => h.url === 'https://qcdn.example/seg0.ts');
    assert.equal(segCall.cookie, cookie);
    assert.equal(segCall.referer, 'https://pan.quark.cn/');

    // 6. Play ep2 via quark_auto -> falls back to raw MP4 with Range header
    const ep2Url = hlsEps[1].split('$')[1];
    const rawRes = await worker.fetch(new Request(ep2Url, { headers: { Range: 'bytes=0-13' } }), env);
    assert.equal(rawRes.status, 206);
    assert.equal(rawRes.headers.get('content-range'), 'bytes 0-13/1000');
    const rawCall = seenHeaders.find(h => h.url === 'https://qdl.example/raw/ep2.mp4');
    assert.equal(rawCall.range, 'bytes=0-13');
    assert.equal(rawCall.cookie, cookie);

    // 7. Reject tampered HMAC signature
    const badUrl = ep1Url.replace(/sig=[0-9a-f]{64}/, 'sig=' + '0'.repeat(64));
    const badRes = await worker.fetch(new Request(badUrl), env);
    assert.equal(badRes.status, 403);

    // 8. playMode: 'raw' keeps quark_raw first
    const rawModeEnv = { ...env, QUARK_PLAY_MODE: 'raw' };
    const rawDetail = await (await worker.fetch(new Request(`https://adapter.example/t/tok_quark/s/quark?ac=videolist&ids=${folderId}`), rawModeEnv)).json();
    assert.equal(rawDetail.list[0].vod_play_from.split('$$$')[0], 'quark_raw');
    assert.ok(rawDetail.list[0].vod_play_url.split('$$$')[0].includes('fmt=direct'));
});

test('alist/openlist adapter logs in, falls back when search disabled, and forwards data.header + Range', async () => {
    const seen = [];
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        const h = new Headers(opts.headers || {});
        seen.push({ url: u, auth: h.get('authorization'), range: h.get('range'), referer: h.get('referer'), ua: h.get('user-agent') });

        if (u.endsWith('/api/auth/login')) {
            return new Response(JSON.stringify({ code: 200, data: { token: 'alist_tok_xyz' } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.endsWith('/api/fs/search')) {
            return new Response(JSON.stringify({ code: 500, message: 'search not available' }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.endsWith('/api/fs/list')) {
            return new Response(JSON.stringify({
                code: 200,
                data: {
                    total: 2,
                    content: [
                        { name: '奥本海默.2160p.mp4', is_dir: false, type: 2, size: 8 * 1024 ** 3, sign: 's1' },
                        { name: '说明.pdf', is_dir: false, type: 4, size: 100 }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/api/fs/get')) {
            return new Response(JSON.stringify({
                code: 200,
                data: {
                    name: '奥本海默.2160p.mp4',
                    is_dir: false,
                    size: 8 * 1024 ** 3,
                    raw_url: 'https://pan-cdn.example/oppenheimer.mp4',
                    header: { Referer: 'https://pan.quark.cn/', 'User-Agent': 'QuarkCustomUA' }
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u === 'https://pan-cdn.example/oppenheimer.mp4') {
            return new Response('OPPENHEIMER', {
                status: 206,
                headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-10/9999' }
            });
        }
        return new Response('not found', { status: 404 });
    };

    const env = {
        STREAM_SECRET: 'sec_alist',
        UPSTREAMS_JSON: JSON.stringify({
            pan: {
                name: 'OpenList',
                type: 'openlist',
                url: 'https://alist.example',
                rootPath: '/电影',
                username: 'admin',
                password: 'pw_secret_never_leak'
            }
        })
    };

    const searchRes = await worker.fetch(new Request('https://adapter.example/s/pan?ac=videolist&wd=奥本海默'), env);
    assert.equal(searchRes.status, 200);
    const searchData = await searchRes.json();
    assertLibreTvCompatible(searchData);
    assert.equal(searchData.list.length, 1);
    assert.equal(searchData.list[0].vod_remarks, '4K · 8.0 GB');

    const vid = searchData.list[0].vod_id;
    const detailData = await (await worker.fetch(new Request(`https://adapter.example/s/pan?ac=videolist&ids=${vid}`), env)).json();
    assertLibreTvCompatible(detailData);
    const streamUrl = detailData.list[0].vod_play_url.split('$')[1];
    assert.ok(streamUrl.includes('mode=alist'));
    assert.ok(streamUrl.includes('fmt=direct'));

    const streamRes = await worker.fetch(new Request(streamUrl, { headers: { Range: 'bytes=0-10' } }), env);
    assert.equal(streamRes.status, 206);
    const cdnCall = seen.find(s => s.url === 'https://pan-cdn.example/oppenheimer.mp4');
    assert.equal(cdnCall.referer, 'https://pan.quark.cn/');
    assert.equal(cdnCall.ua, 'QuarkCustomUA');
    assert.equal(cdnCall.range, 'bytes=0-10');
});

test('emby/jellyfin adapter handles series episodes and never exposes apiKey to client', async () => {
    const apiKey = 'emby_super_secret_key';
    const seen = [];
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        const h = new Headers(opts.headers || {});
        seen.push({ url: u, token: h.get('x-emby-token'), range: h.get('range') });

        if (u.includes('/Items?Ids=')) {
            return new Response(JSON.stringify({
                Items: [{
                    Id: 'series-1',
                    Name: '黑镜',
                    Type: 'Series',
                    ProductionYear: 2023,
                    Genres: ['科幻'],
                    Overview: '科技寓言'
                }]
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/Shows/series-1/Episodes')) {
            return new Response(JSON.stringify({
                Items: [
                    { Id: 'ep-b', Name: '第二集', ParentIndexNumber: 1, IndexNumber: 2 },
                    { Id: 'ep-a', Name: '第一集', ParentIndexNumber: 1, IndexNumber: 1 }
                ]
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/Items?')) {
            return new Response(JSON.stringify({
                TotalRecordCount: 1,
                Items: [{
                    Id: 'series-1',
                    Name: '黑镜',
                    Type: 'Series',
                    ProductionYear: 2023,
                    Genres: ['科幻'],
                    MediaSources: [{ Bitrate: 18500000, MediaStreams: [{ Type: 'Video', Width: 3840, Height: 2160 }] }]
                }]
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/Videos/ep-a/stream?static=true')) {
            return new Response('EMBY_STREAM', {
                status: 206,
                headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-10/5000' }
            });
        }
        return new Response('not found', { status: 404 });
    };

    const env = {
        STREAM_SECRET: 'sec_emby',
        EMBY_API_KEY: apiKey,
        UPSTREAMS_JSON: JSON.stringify({
            emby: { name: '家庭Emby', type: 'emby', url: 'https://emby.example', playMode: 'direct' }
        })
    };

    const searchRaw = await (await worker.fetch(new Request('https://adapter.example/s/emby?ac=videolist&wd=黑镜'), env)).text();
    assert.ok(!searchRaw.includes(apiKey));
    const searchData = JSON.parse(searchRaw);
    assertLibreTvCompatible(searchData);
    assert.equal(searchData.list[0].vod_remarks, '4K · 18.5M');

    const detailRaw = await (await worker.fetch(new Request(`https://adapter.example/s/emby?ac=videolist&ids=${searchData.list[0].vod_id}`), env)).text();
    assert.ok(!detailRaw.includes(apiKey));
    const detailData = JSON.parse(detailRaw);
    assertLibreTvCompatible(detailData);
    const eps = detailData.list[0].vod_play_url.split('$$$')[0].split('#');
    assert.equal(eps[0].split('$')[0], 'S01E01 第一集');
    assert.equal(eps[1].split('$')[0], 'S01E02 第二集');

    const streamUrl = eps[0].split('$')[1];
    const streamRes = await worker.fetch(new Request(streamUrl, { headers: { Range: 'bytes=0-10' } }), env);
    assert.equal(streamRes.status, 206);
    const embyCall = seen.find(s => s.url.includes('/Videos/ep-a/stream?static=true'));
    assert.equal(embyCall.token, apiKey);
    assert.equal(embyCall.range, 'bytes=0-10');
});

test('quark-pansou searches Telegram & PanSou API, drills nested share read-only, skips save on probe, auto-saves & cleans cache on play, and merges with /s/quark', async () => {
    const cookie = '__pus=secret_pansou_cookie';
    const events = {
        saves: 0,
        mkdirs: 0,
        deletes: [],
        probeReused: false
    };
    let cacheFiles = [
        { fid: 'old1', file_name: '旧片1.mp4', dir: false, file_type: 1, obj_category: 'video' },
        { fid: 'old2', file_name: '旧片2.mp4', dir: false, file_type: 1, obj_category: 'video' },
        { fid: 'old3', file_name: '旧片3.mp4', dir: false, file_type: 1, obj_category: 'video' }
    ];
    let cacheDirCreated = false;

    const tgHtml = `
      <div class="tgme_widget_message_wrap js-widget_message_wrap">
        <div class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn1.telesco.pe/file/earth.jpg')"></div>
        <div class="tgme_widget_message_text js-message_text">名称：流浪地球 (2019) 4K HDR<br/>描述：太阳急速衰老膨胀<br/>链接：https://pan.quark.cn/s/shareEarth1?pwd=ab12<br/>📁 大小：12.99GB<br/>🏷 标签：#科幻 #灾难</div>
      </div>
      <div class="tgme_widget_message_wrap js-widget_message_wrap">
        <div class="tgme_widget_message_text js-message_text">名称：无关短剧<br/>链接：https://pan.quark.cn/s/unrelated99</div>
      </div>
    `;

    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);

        if (u.startsWith('https://t.me/s/Quark_Movies')) {
            return new Response(tgHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
        }
        if (u === 'https://pansou.example/api/search') {
            return new Response(JSON.stringify({
                data: {
                    merged_by_type: {
                        quark: [
                            // Duplicate of shareEarth1 (should deduplicate cleanly)
                            { url: 'https://pan.quark.cn/s/shareEarth1', note: '流浪地球 4K' },
                            { url: 'https://pan.quark.cn/s/shareEarth2?pwd=9999', note: '流浪地球2 (2023) 4K DV 21.5GB' }
                        ]
                    }
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/share/sharepage/token?')) {
            const body = JSON.parse(opts.body || '{}');
            return new Response(JSON.stringify({
                data: { stoken: `stk_${body.pwd_id}`, title: '流浪地球 (2019) 4K HDR' }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/share/sharepage/detail?')) {
            if (u.includes('pdir_fid=0')) {
                return new Response(JSON.stringify({
                    data: { list: [{ fid: 'subdir_1', file_name: '流浪地球 (2019) 4K HDR', dir: true, file_type: 0 }] }
                }), { headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({
                data: {
                    list: [
                        {
                            fid: 's_vid_1',
                            file_name: 'The.Wandering.Earth.2019.2160p.HDR.mkv',
                            dir: false,
                            file_type: 1,
                            obj_category: 'video',
                            size: 13942852707,
                            share_fid_token: 'tok_vid_1'
                        }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/file/search?')) {
            return new Response(JSON.stringify({
                metadata: { _total: 1 },
                data: {
                    list: [
                        { fid: 'my_vid_1', file_name: '我存的流浪地球.4K.mp4', dir: false, file_type: 1, obj_category: 'video', size: 5 * 1024 ** 3 }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/file/sort?')) {
            if (u.includes('pdir_fid=0')) {
                return new Response(JSON.stringify({
                    data: { list: cacheDirCreated ? [{ fid: 'cache_dir_fid', file_name: 'LibreTV缓存', dir: true, file_type: 0 }] : [] }
                }), { headers: { 'content-type': 'application/json' } });
            }
            if (u.includes('pdir_fid=cache_dir_fid')) {
                return new Response(JSON.stringify({ data: { list: cacheFiles } }), { headers: { 'content-type': 'application/json' } });
            }
        }
        if (u.includes('/1/clouddrive/file?pr=ucpro&fr=pc&uc_param_str=') && opts.method === 'POST') {
            events.mkdirs++;
            cacheDirCreated = true;
            return new Response(JSON.stringify({ data: { fid: 'cache_dir_fid' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/share/sharepage/save?')) {
            events.saves++;
            return new Response(JSON.stringify({ data: { task_id: 'task_save_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/1/clouddrive/task?')) {
            cacheFiles = [
                { fid: 'saved_vid_1', file_name: 'The.Wandering.Earth.2019.2160p.HDR.mkv', dir: false, file_type: 1, obj_category: 'video' },
                ...cacheFiles
            ];
            return new Response(JSON.stringify({
                data: { status: 2, save_as: { save_as_top_fids: ['saved_vid_1'] } }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/file/delete?')) {
            const body = JSON.parse(opts.body || '{}');
            events.deletes.push(...(body.filelist || []));
            return new Response(JSON.stringify({ data: { task_id: 'task_del_1' } }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/file/v2/play?')) {
            return new Response(JSON.stringify({
                data: { video_list: [{ resolution: '4k', video_info: { url: 'https://qcdn.example/share4k.m3u8' } }] }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u === 'https://qcdn.example/share4k.m3u8') {
            return new Response('#EXTM3U\n#EXTINF:6.0,\nchunk0.ts\n', {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            });
        }
        return new Response('not found', { status: 404 });
    };

    const env = {
        AUTH_TOKEN: 'tok_ps',
        STREAM_SECRET: 'sec_ps',
        QUARK_COOKIE: cookie,
        QUARK_PANSOU_ENABLED: 'true',
        QUARK_TG_CHANNELS: 'Quark_Movies',
        PANSOU_URLS: 'https://pansou.example/api/search',
        QUARK_CACHE_MAX_ITEMS: '3'
    };

    // 1. /health lists quark-pansou without leaking cookie
    const healthRaw = await (await worker.fetch(new Request('https://adapter.example/health'), env)).text();
    const health = JSON.parse(healthRaw);
    assert.ok(health.sources.includes('quark'));
    assert.ok(health.sources.includes('quark-pansou'));
    assert.ok(!healthRaw.includes(cookie));

    // 2. Search /s/quark-pansou deduplicates & filters unrelated item
    const psSearch = await (await worker.fetch(new Request('https://adapter.example/t/tok_ps/s/quark-pansou?ac=videolist&wd=流浪地球'), env)).json();
    assertLibreTvCompatible(psSearch);
    assert.equal(psSearch.list.length, 2);
    assert.ok(psSearch.list[0].vod_pic.includes('earth.jpg') || psSearch.list[1].vod_pic.includes('earth.jpg'));

    // 3. Detail drills into nested folder read-only (zero saves / mkdirs)
    const earth1 = psSearch.list.find(x => x.vod_name.includes('流浪地球 (2019)'));
    assert.ok(earth1);
    const detail = await (await worker.fetch(new Request(`https://adapter.example/t/tok_ps/s/quark-pansou?ac=videolist&ids=${earth1.vod_id}`), env)).json();
    assertLibreTvCompatible(detail);
    assert.equal(events.saves, 0);
    assert.equal(events.mkdirs, 0);
    const playUrl = detail.list[0].vod_play_url.split('$$$')[0].split('$')[1];
    assert.ok(playUrl.includes('mode=quark_share_auto'));

    // 4. Probe request with X-LibreTV-Probe: 1 returns instant 200 without saving
    const probeRes = await worker.fetch(new Request(playUrl, { headers: { 'X-LibreTV-Probe': '1' } }), env);
    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.headers.get('content-type'), 'video/mp4');
    assert.equal(events.saves, 0);
    assert.equal(events.mkdirs, 0);

    // 5. Real playback creates cache dir, saves share, polls task, cleans oldest item, returns rewritten 4K M3U8
    const pendingTasks = [];
    const execCtx = { waitUntil: (p) => pendingTasks.push(p) };
    const playRes = await worker.fetch(new Request(playUrl), env, execCtx);
    assert.equal(playRes.status, 200);
    const m3u8 = await playRes.text();
    assert.ok(m3u8.includes(encodeURIComponent('https://qcdn.example/chunk0.ts')));
    await Promise.all(pendingTasks);
    assert.equal(events.mkdirs, 1);
    assert.equal(events.saves, 1);
    assert.deepEqual(events.deletes, ['old3']);

    // 6. Second playback hits cache -> no extra save
    const playRes2 = await worker.fetch(new Request(playUrl), env, execCtx);
    assert.equal(playRes2.status, 200);
    assert.equal(events.saves, 1);

    // 7. /s/quark with QUARK_PANSOU_ENABLED=true merges personal drive + pan search
    const merged = await (await worker.fetch(new Request('https://adapter.example/t/tok_ps/s/quark?ac=videolist&wd=流浪地球'), env)).json();
    assertLibreTvCompatible(merged);
    assert.ok(merged.list.some(i => i.vod_name.includes('我存的流浪地球')));
    assert.ok(merged.list.some(i => i.vod_name.includes('流浪地球 (2019)')));
});

test('quark-pansou deduplicates multi-version DV/HDR/SDR episodes, prefers SDR, uses clean labels, and warns on DV-only shares', async () => {
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/share/sharepage/token?')) {
            const body = JSON.parse(opts.body || '{}');
            return new Response(JSON.stringify({ data: { stoken: `stk_${body.pwd_id}`, title: '测试剧集' } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.includes('/share/sharepage/detail?')) {
            if (u.includes('pwd_id=multiVer')) {
                return new Response(JSON.stringify({
                    data: {
                        list: [
                            { fid: 'e1_dv', file_name: 'S01E01.2026.2160p.60fps.WEB-DL.DV.H.265.10bit.AAC.mkv', dir: false, file_type: 1, obj_category: 'video', size: 4e9, share_fid_token: 't1dv' },
                            { fid: 'e1_hdr', file_name: 'S01E01.2026.2160p.60fps.WEB-DL.HDR.H.265.10bit.AAC.mkv', dir: false, file_type: 1, obj_category: 'video', size: 4e9, share_fid_token: 't1hdr' },
                            { fid: 'e1_sdr', file_name: 'S01E01.2026.2160p.60fps.WEB-DL.H.265.AAC.mp4', dir: false, file_type: 1, obj_category: 'video', size: 3e9, share_fid_token: 't1sdr' },
                            { fid: 'e2_dv', file_name: 'S01E02.2026.2160p.60fps.WEB-DL.DV.H.265.10bit.AAC.mkv', dir: false, file_type: 1, obj_category: 'video', size: 4e9, share_fid_token: 't2dv' },
                            { fid: 'e2_hdr', file_name: 'S01E02.2026.2160p.60fps.WEB-DL.HDR.H.265.10bit.AAC.mkv', dir: false, file_type: 1, obj_category: 'video', size: 4e9, share_fid_token: 't2hdr' },
                            { fid: 'e2_sdr', file_name: 'S01E02.2026.2160p.60fps.WEB-DL.H.265.AAC.mp4', dir: false, file_type: 1, obj_category: 'video', size: 3e9, share_fid_token: 't2sdr' }
                        ]
                    }
                }), { headers: { 'content-type': 'application/json' } });
            }
            return new Response(JSON.stringify({
                data: {
                    list: [
                        { fid: 'dv_only_1', file_name: 'S01E01.2160p.DV.mkv', dir: false, file_type: 1, obj_category: 'video', size: 5e9, share_fid_token: 'tdv1' },
                        { fid: 'dv_only_2', file_name: 'S01E02.2160p.DV.mkv', dir: false, file_type: 1, obj_category: 'video', size: 5e9, share_fid_token: 'tdv2' }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
    };

    const env = { AUTH_TOKEN: 'tok_d', STREAM_SECRET: 'sec_d', QUARK_COOKIE: '__pus=dummy' };

    const multiId = encodeSafeId('s|multiVer||测试剧集');
    const multiDetail = await (await worker.fetch(new Request(`https://adapter.example/t/tok_d/s/quark-pansou?ac=videolist&ids=${multiId}`), env)).json();
    assertLibreTvCompatible(multiDetail);
    const multiEps = multiDetail.list[0].vod_play_url.split('$$$')[0].split('#');
    // 6 files deduplicated to 2 clean episodes
    assert.equal(multiEps.length, 2);
    assert.deepEqual(multiEps.map(e => e.split('$')[0]), ['第1集', '第2集']);
    // Must pick SDR over DV/HDR
    const ep1Ref = new URL(multiEps[0].split('$')[1]).searchParams.get('ref');
    const ep2Ref = new URL(multiEps[1].split('$')[1]).searchParams.get('ref');
    assert.ok(ep1Ref.includes('|e1_sdr|'), `expected SDR version, got ${ep1Ref}`);
    assert.ok(ep2Ref.includes('|e2_sdr|'), `expected SDR version, got ${ep2Ref}`);
    assert.ok(!multiDetail.list[0].vod_remarks.includes('偏色'));

    const dvOnlyId = encodeSafeId('s|dvOnly||杜比测试');
    const dvDetail = await (await worker.fetch(new Request(`https://adapter.example/t/tok_d/s/quark-pansou?ac=videolist&ids=${dvOnlyId}`), env)).json();
    assert.ok(dvDetail.list[0].vod_remarks.includes('偏色'));
});

test('quark-pansou sorts pure numeric 01.mkv..16.mkv in exact order (08 & 10 not last) and /stream retries once on 502', async () => {
    const numFiles = Array.from({ length: 16 }, (_, i) => {
        const ep = String(i + 1).padStart(2, '0');
        return {
            fid: `nf_${ep}`,
            file_name: `${ep}.mkv`,
            dir: false,
            file_type: 1,
            obj_category: 'video',
            size: 5e8,
            share_fid_token: `tok_${ep}`
        };
    }).reverse();

    let segAttempts = 0;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/share/sharepage/token?')) {
            return new Response(JSON.stringify({ data: { stoken: 'stk_num', title: '纯数字剧集' } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.includes('/share/sharepage/detail?')) {
            return new Response(JSON.stringify({ data: { list: numFiles } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u === 'https://cdn.example/flaky.ts') {
            segAttempts++;
            if (segAttempts === 1) return new Response('bad gateway', { status: 502 });
            return new Response('TS_OK', { status: 200, headers: { 'content-type': 'video/mp2t' } });
        }
        return new Response('not found', { status: 404 });
    };

    const secret = 'sec_retry';
    const env = { AUTH_TOKEN: 'tok_r', STREAM_SECRET: secret, QUARK_COOKIE: '__pus=dummy' };

    const shareId = encodeSafeId('s|numShare||纯数字剧集');
    const detail = await (await worker.fetch(new Request(`https://adapter.example/t/tok_r/s/quark-pansou?ac=videolist&ids=${shareId}`), env)).json();
    assertLibreTvCompatible(detail);
    const eps = detail.list[0].vod_play_url.split('$$$')[0].split('#').map(e => e.split('$')[0]);
    assert.deepEqual(eps, Array.from({ length: 16 }, (_, i) => `第${i + 1}集`));
    assert.equal(eps[7], '第8集');
    assert.equal(eps[9], '第10集');

    // /stream auto-retries once on upstream 502
    const exp = Math.floor(Date.now() / 1000) + 600;
    const target = 'https://cdn.example/flaky.ts';
    const sig = hmacHex(secret, `${target}|quark|${exp}`);
    const retryRes = await worker.fetch(
        new Request(`https://adapter.example/stream?u=${encodeURIComponent(target)}&src=quark&exp=${exp}&sig=${sig}`),
        env
    );
    assert.equal(retryRes.status, 200);
    assert.equal(await retryRes.text(), 'TS_OK');
    assert.equal(segAttempts, 2);
});

test('resolver stream URLs use 30-day TTL while child variants/segments clamp to 6-hour streamTtlSec and expired returns STREAM_EXPIRED', async () => {
    const secret = 'sec_ttl_test';
    const env = {
        AUTH_TOKEN: 'tok_ttl',
        STREAM_SECRET: secret,
        QUARK_COOKIE: '__pus=dummy'
    };

    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.includes('/file/v2/play?')) {
            return new Response(JSON.stringify({
                data: {
                    video_list: [
                        { resolution: '4k', video_info: { url: 'https://qcdn.example/ttl_4k.m3u8', width: 3840, height: 2160, bitrate: 12000 } },
                        { resolution: '2k', video_info: { url: 'https://qcdn.example/ttl_2k.m3u8', width: 2560, height: 1440, bitrate: 6000 } }
                    ]
                }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u === 'https://qcdn.example/ttl_4k.m3u8') {
            return new Response('#EXTM3U\n#EXTINF:6,\nhttps://qcdn.example/ttl_seg0.ts\n', {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            });
        }
        return new Response('not found', { status: 404 });
    };

    const nowSec = Math.floor(Date.now() / 1000);
    // 1. Expired link returns 403 STREAM_EXPIRED
    const expiredExp = nowSec - 60;
    const expiredSig = hmacHex(secret, `mode:quark_auto|fid_exp|quark|${expiredExp}`);
    const expiredRes = await worker.fetch(
        new Request(`https://adapter.example/stream?mode=quark_auto&ref=fid_exp&src=quark&exp=${expiredExp}&sig=${expiredSig}`),
        env
    );
    assert.equal(expiredRes.status, 403);
    const expiredJson = await expiredRes.json();
    assert.equal(expiredJson.code, 'STREAM_EXPIRED');

    // 2. Detail URL generated by signResolverStreamUrl has ~30-day exp
    const fileId = encodeSafeId('f|fid_ttl|mkv|TTL测试');
    const detail = await (await worker.fetch(
        new Request(`https://adapter.example/t/tok_ttl/s/quark?ac=videolist&ids=${fileId}`),
        env
    )).json();
    const epUrl = detail.list[0].vod_play_url.split('$$$')[0].split('#')[0].split('$')[1];
    const epExp = Number(new URL(epUrl).searchParams.get('exp'));
    assert.ok(epExp - nowSec > 29 * 86400 && epExp - nowSec <= 30 * 86400 + 60);

    // 3. Master playlist variant URL clamps exp to ~6h
    const masterRes = await worker.fetch(new Request(epUrl), env);
    assert.equal(masterRes.status, 200);
    const masterText = await masterRes.text();
    const var4k = masterText.split('\n').find(l => l.includes('ttl_4k.m3u8'));
    assert.ok(var4k);
    const varExp = Number(new URL(var4k).searchParams.get('exp'));
    assert.ok(varExp - nowSec <= 6 * 3600 + 60 && varExp - nowSec > 5 * 3600);

    // 4. Rewritten segment URL also clamps exp to ~6h
    const segM3u8Res = await worker.fetch(new Request(var4k), env);
    assert.equal(segM3u8Res.status, 200);
    const segM3u8Text = await segM3u8Res.text();
    const segUrl = segM3u8Text.split('\n').find(l => l.includes('ttl_seg0.ts'));
    assert.ok(segUrl);
    const segExp = Number(new URL(segUrl).searchParams.get('exp'));
    assert.ok(segExp - nowSec <= 6 * 3600 + 60 && segExp - nowSec > 5 * 3600);
});

test('quark share save refreshes stoken on 403 and deduplicates concurrent in-flight saves', async () => {
    let tokenCalls = 0;
    let saveCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
        const u = String(url);
        if (u.includes('/file/sort?')) {
            const pdir = new URL(u).searchParams.get('pdir_fid');
            if (pdir === '0') {
                return new Response(JSON.stringify({ data: { list: [{ fid: 'cache_dir_1', file_name: 'LibreTV缓存', dir: true, file_type: 0 }] } }), {
                    headers: { 'content-type': 'application/json' }
                });
            }
            return new Response(JSON.stringify({ data: { list: [] } }), { headers: { 'content-type': 'application/json' } });
        }
        if (u.includes('/share/sharepage/token?')) {
            tokenCalls++;
            return new Response(JSON.stringify({ data: { stoken: `stk_v${tokenCalls}`, title: '并发测试' } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.includes('/share/sharepage/save?')) {
            saveCalls++;
            const body = JSON.parse(opts.body || '{}');
            if (body.stoken === 'stk_v1') {
                return new Response('forbidden stale stoken', { status: 403 });
            }
            await new Promise(r => setTimeout(r, 40));
            return new Response(JSON.stringify({ data: { save_as: { save_as_top_fids: ['saved_fid_99'] } } }), {
                headers: { 'content-type': 'application/json' }
            });
        }
        if (u.includes('/file/v2/play?')) {
            return new Response(JSON.stringify({
                data: { video_list: [{ resolution: '4k', video_info: { url: 'https://qcdn.example/dedup_4k.m3u8', width: 3840, height: 2160, bitrate: 10000 } }] }
            }), { headers: { 'content-type': 'application/json' } });
        }
        if (u === 'https://qcdn.example/dedup_4k.m3u8') {
            return new Response('#EXTM3U\n#EXTINF:5,\nhttps://qcdn.example/d0.ts\n', {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            });
        }
        return new Response('not found', { status: 404 });
    };

    const secret = 'sec_dedup';
    const env = { AUTH_TOKEN: 'tok_d', STREAM_SECRET: secret, QUARK_COOKIE: '__pus=dummy' };
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const ref = 'pwdDedup||sfidDedup|sfidTokDedup|dedup_ep1.mkv';
    const sig = hmacHex(secret, `mode:quark_share_auto|${ref}|quark|${exp}`);
    const streamUrl = `https://adapter.example/stream?mode=quark_share_auto&ref=${encodeURIComponent(ref)}&src=quark&exp=${exp}&sig=${sig}`;

    const [r1, r2] = await Promise.all([
        worker.fetch(new Request(streamUrl), env),
        worker.fetch(new Request(streamUrl), env)
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    // Token refreshed once (stk_v1 -> stk_v2), save retried once (2 total instead of 4 from concurrent duplicates)
    assert.equal(tokenCalls, 2);
    assert.equal(saveCalls, 2);
});

test('/stream caches non-Range TS segments in caches.default across different signatures and bypasses cache for Range requests', async () => {
    const prevCaches = globalThis.caches;
    const store = new Map();
    globalThis.caches = {
        default: {
            async match(req) {
                const key = typeof req === 'string' ? req : req.url;
                const hit = store.get(key);
                return hit ? hit.clone() : undefined;
            },
            async put(req, res) {
                const key = typeof req === 'string' ? req : req.url;
                store.set(key, res.clone());
            }
        }
    };

    try {
        let upstreamCalls = 0;
        globalThis.fetch = async (url, opts = {}) => {
            const u = String(url);
            if (u === 'https://cdn.example/cached_seg.ts') {
                upstreamCalls++;
                const h = new Headers(opts.headers || {});
                if (h.get('range')) {
                    return new Response('PART', {
                        status: 206,
                        headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/100' }
                    });
                }
                return new Response('FULL_SEGMENT_BODY', {
                    status: 200,
                    headers: { 'content-type': 'video/mp2t', 'content-length': '17' }
                });
            }
            return new Response('not found', { status: 404 });
        };

        const secret = 'sec_edge_cache';
        const env = { AUTH_TOKEN: 'tok_c', STREAM_SECRET: secret };
        const target = 'https://cdn.example/cached_seg.ts';
        const nowSec = Math.floor(Date.now() / 1000);
        const exp1 = nowSec + 600;
        const exp2 = nowSec + 1200;
        const url1 = `https://adapter.example/stream?u=${encodeURIComponent(target)}&src=default&exp=${exp1}&sig=${hmacHex(secret, `${target}|default|${exp1}`)}`;
        const url2 = `https://adapter.example/stream?u=${encodeURIComponent(target)}&src=default&exp=${exp2}&sig=${hmacHex(secret, `${target}|default|${exp2}`)}`;

        // 1st request: MISS
        const r1 = await worker.fetch(new Request(url1), env);
        assert.equal(r1.status, 200);
        assert.equal(r1.headers.get('x-adapter-cache'), 'MISS');
        assert.equal(await r1.text(), 'FULL_SEGMENT_BODY');
        assert.equal(upstreamCalls, 1);

        // 2nd request with different exp/sig: HIT (same underlying target URL)
        const r2 = await worker.fetch(new Request(url2), env);
        assert.equal(r2.status, 200);
        assert.equal(r2.headers.get('x-adapter-cache'), 'HIT');
        assert.equal(await r2.text(), 'FULL_SEGMENT_BODY');
        assert.equal(upstreamCalls, 1);

        // Range request bypasses edge cache
        const r3 = await worker.fetch(new Request(url2, { headers: { Range: 'bytes=0-3' } }), env);
        assert.equal(r3.status, 206);
        assert.equal(await r3.text(), 'PART');
        assert.equal(upstreamCalls, 2);
    } finally {
        globalThis.caches = prevCaches;
    }
});
