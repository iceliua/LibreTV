import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { onRequest } from '../functions/edge/sync.js';

function sha256(str) {
    return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function createMockD1() {
    const rows = new Map();
    return {
        prepare(sql) {
            return {
                params: [],
                bind(...args) {
                    this.params = args;
                    return this;
                },
                async first() {
                    if (sql.includes('SELECT')) {
                        return rows.get(this.params[0]) || null;
                    }
                    return null;
                },
                async run() {
                    if (sql.includes('INSERT INTO sync_profiles')) {
                        const [sync_key, history_json, search_history_json, settings_json, updated_at] = this.params;
                        rows.set(sync_key, { sync_key, history_json, search_history_json, settings_json, updated_at });
                    }
                    return { success: true };
                }
            };
        }
    };
}

function makeReq(method, syncKey, body = null, password = 'test-password') {
    const auth = sha256(password);
    const ts = String(Date.now());
    const headers = { 'X-Sync-Key': syncKey };
    if (body !== null) headers['Content-Type'] = 'application/json';
    return new Request(`https://libretv.example/edge/sync?auth=${auth}&t=${ts}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined
    });
}

test('sync returns enabled: false when D1 is unbound', async () => {
    const key = sha256('LibreTV-SyncKey-v2::test-passphrase-1');
    const res = await onRequest({
        request: makeReq('GET', key),
        env: { PASSWORD: 'test-password' }
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.enabled, false);
});

test('sync persists and merges userConfig across PC and new device without clobbering newer config', async () => {
    const db = createMockD1();
    const env = { PASSWORD: 'test-password', LIBRETV_DB: db };
    const key = sha256('LibreTV-SyncKey-v2::demo-passphrase-123');

    // 1. PC uploads config (Quark custom API + selectedAPIs + prefs)
    const pcPayload = {
        history: [{ showIdentifier: 'show1', title: '隐瞒之事', timestamp: 1000 }],
        searchHistory: [{ text: '隐瞒之事', timestamp: 1000 }],
        settings: {
            skipSettings: { skipSettings_test: { intro: 90, outro: 120 } },
            favorites: [],
            deletedHistory: {},
            userConfig: {
                updatedAt: 5000,
                customAPIs: [
                    { name: '夸克网盘', url: 'https://adapter.example/t/tok/s/quark', detail: '', isAdult: false }
                ],
                selectedAPIs: ['custom_0', 'bfzy'],
                prefs: {
                    yellowFilterEnabled: 'true',
                    adFilteringEnabled: 'false',
                    preferredQuality: 'highest',
                    videoEnhanceMode: 'cinema'
                }
            }
        }
    };
    const post1 = await onRequest({ request: makeReq('POST', key, pcPayload), env });
    assert.equal(post1.status, 200);
    const d1 = await post1.json();
    assert.equal(d1.enabled, true);
    assert.equal(d1.settings.userConfig.customAPIs.length, 1);
    assert.equal(d1.settings.userConfig.customAPIs[0].name, '夸克网盘');
    assert.deepEqual(d1.settings.userConfig.selectedAPIs, ['custom_0', 'bfzy']);
    assert.equal(d1.settings.userConfig.prefs.preferredQuality, 'highest');

    // 2. Fresh device GET receives exact PC config
    const getRes = await onRequest({ request: makeReq('GET', key), env });
    const d2 = await getRes.json();
    assert.equal(d2.settings.userConfig.updatedAt, 5000);
    assert.equal(d2.settings.userConfig.customAPIs[0].url, 'https://adapter.example/t/tok/s/quark');

    // 3. Stale device POST with older updatedAt=0 does NOT overwrite PC config
    const stalePost = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: { userConfig: { updatedAt: 0, customAPIs: [], selectedAPIs: ['heimuer'], prefs: {} } }
        }),
        env
    });
    const d3 = await stalePost.json();
    assert.equal(d3.settings.userConfig.updatedAt, 5000);
    assert.equal(d3.settings.userConfig.customAPIs.length, 1);

    // 4. Newer PC update (updatedAt=9000) overwrites config (e.g. removing custom API)
    const newerPost = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: { userConfig: { updatedAt: 9000, customAPIs: [], selectedAPIs: ['bfzy'], prefs: { preferredQuality: 'auto' } } }
        }),
        env
    });
    const d4 = await newerPost.json();
    assert.equal(d4.settings.userConfig.updatedAt, 9000);
    assert.equal(d4.settings.userConfig.customAPIs.length, 0);
    assert.deepEqual(d4.settings.userConfig.selectedAPIs, ['bfzy']);
    assert.equal(d4.settings.userConfig.prefs.preferredQuality, 'auto');
});
