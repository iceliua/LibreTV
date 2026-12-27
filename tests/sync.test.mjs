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

    // 4. Explicit deletion via deletedCustomAPIs tombstone removes API and updates selectedAPIs/prefs
    const newerPost = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 9000,
                    customAPIs: [],
                    deletedCustomAPIs: { 'https://adapter.example/t/tok/s/quark': 9000 },
                    selectedAPIs: ['bfzy'],
                    selectedUpdatedAt: 9000,
                    prefs: { preferredQuality: 'auto' },
                    prefsUpdatedAt: 9000
                }
            }
        }),
        env
    });
    const d4 = await newerPost.json();
    assert.equal(d4.settings.userConfig.updatedAt, 9000);
    assert.equal(d4.settings.userConfig.customAPIs.length, 0);
    assert.deepEqual(d4.settings.userConfig.selectedAPIs, ['bfzy']);
    assert.equal(d4.settings.userConfig.prefs.preferredQuality, 'auto');
});

test('sync recovers customAPIs when legacy v10 row had empty userConfig with newer timestamp', async () => {
    const db = createMockD1();
    const env = { PASSWORD: 'test-password', LIBRETV_DB: db };
    const key = sha256('LibreTV-SyncKey-v2::legacy-v10-recover-1');

    // Seed legacy v10 shape directly into D1 (matches real bug state)
    const legacyPost = await onRequest({
        request: makeReq('POST', key, {
            history: [{ showIdentifier: 'show1', title: '隐瞒之事', sourceCode: 'custom_17', timestamp: 1798385387015 }],
            searchHistory: [],
            settings: {
                skipSettings: {},
                favorites: [],
                deletedHistory: {},
                userConfig: {
                    updatedAt: 1798386728960,
                    customAPIs: [],
                    selectedAPIs: [],
                    prefs: {
                        yellowFilterEnabled: 'true',
                        adFilteringEnabled: 'false',
                        doubanEnabled: 'true'
                    }
                }
            }
        }),
        env
    });
    assert.equal(legacyPost.status, 200);

    // PC pushes pre-existing customAPIs with updatedAt: 0 (no per-item timestamps yet)
    const pcPost = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 0,
                    customAPIs: [
                        { name: '夸克网盘', url: 'https://adapter.example/t/tok/s/quark', detail: '', isAdult: false },
                        { name: '我的源2', url: 'https://example.com/api.php/provide/vod/', detail: '', isAdult: false }
                    ],
                    selectedAPIs: ['custom_0', 'zy360'],
                    selectedCustomUrls: ['https://adapter.example/t/tok/s/quark'],
                    selectedUpdatedAt: 0,
                    prefs: {}
                }
            }
        }),
        env
    });
    const merged = await pcPost.json();
    assert.equal(merged.settings.userConfig.customAPIs.length, 2);
    assert.equal(merged.settings.userConfig.customAPIs[0].name, '夸克网盘');
    assert.deepEqual(merged.settings.userConfig.selectedAPIs.sort(), ['custom_0', 'zy360'].sort());
    assert.equal(merged.settings.userConfig.prefs.yellowFilterEnabled, 'true');
});

test('sync preference toggle from empty device does not wipe customAPIs or selectedAPIs', async () => {
    const db = createMockD1();
    const env = { PASSWORD: 'test-password', LIBRETV_DB: db };
    const key = sha256('LibreTV-SyncKey-v2::prefs-toggle-no-wipe-1');

    await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 2000,
                    customAPIs: [
                        { name: '夸克网盘', url: 'https://adapter.example/t/tok/s/quark', detail: '', isAdult: false, updatedAt: 2000 }
                    ],
                    selectedAPIs: ['custom_0', 'ruyi'],
                    selectedCustomUrls: ['https://adapter.example/t/tok/s/quark'],
                    selectedUpdatedAt: 2000,
                    prefs: { yellowFilterEnabled: 'true', preferredQuality: 'highest' },
                    prefsUpdatedAt: 2000
                }
            }
        }),
        env
    });

    // Empty Device B toggles a pref with newer prefsUpdatedAt and empty customAPIs/selectedAPIs
    const toggleRes = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 99999,
                    customAPIs: [],
                    selectedAPIs: [],
                    selectedUpdatedAt: 0,
                    prefs: { preferredQuality: 'auto' },
                    prefsUpdatedAt: 99999
                }
            }
        }),
        env
    });
    const data = await toggleRes.json();
    assert.equal(data.settings.userConfig.customAPIs.length, 1);
    assert.equal(data.settings.userConfig.customAPIs[0].name, '夸克网盘');
    assert.deepEqual(data.settings.userConfig.selectedAPIs.sort(), ['custom_0', 'ruyi'].sort());
    assert.equal(data.settings.userConfig.prefs.preferredQuality, 'auto');
    assert.equal(data.settings.userConfig.prefs.yellowFilterEnabled, 'true');
});

test('sync union-merges customAPIs across two devices and remaps selectedCustomUrls', async () => {
    const db = createMockD1();
    const env = { PASSWORD: 'test-password', LIBRETV_DB: db };
    const key = sha256('LibreTV-SyncKey-v2::union-merge-two-devices-1');

    // Device A has Quark at index 0
    await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 1000,
                    customAPIs: [
                        { name: '夸克', url: 'https://adapter.example/t/a/s/quark/', detail: '', isAdult: false, updatedAt: 1000 }
                    ],
                    selectedAPIs: ['custom_0', 'lzi'],
                    selectedCustomUrls: ['https://adapter.example/t/a/s/quark'],
                    selectedUpdatedAt: 1000,
                    prefs: {}
                }
            }
        }),
        env
    });

    // Device B has AList at index 0 with newer selectedUpdatedAt
    const res = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 2000,
                    customAPIs: [
                        { name: 'AList', url: 'https://alist.example/api', detail: '', isAdult: false, updatedAt: 2000 }
                    ],
                    selectedAPIs: ['custom_0', 'zy360'],
                    selectedCustomUrls: ['https://alist.example/api'],
                    selectedUpdatedAt: 2000,
                    prefs: {}
                }
            }
        }),
        env
    });
    const data = await res.json();
    assert.equal(data.settings.userConfig.customAPIs.length, 2);
    assert.deepEqual(
        data.settings.userConfig.customAPIs.map(a => a.name).sort(),
        ['AList', '夸克']
    );
    // Built-in selection comes from Device B (newer), while BOTH custom URLs remain selected and remapped
    assert.ok(data.settings.userConfig.selectedAPIs.includes('zy360'));
    assert.ok(!data.settings.userConfig.selectedAPIs.includes('lzi'));
    assert.ok(data.settings.userConfig.selectedAPIs.includes('custom_0'));
    assert.ok(data.settings.userConfig.selectedAPIs.includes('custom_1'));
    assert.equal(data.settings.userConfig.selectedCustomUrls.length, 2);
});

test('sync respects deletedCustomAPIs tombstones and restores on newer re-add', async () => {
    const db = createMockD1();
    const env = { PASSWORD: 'test-password', LIBRETV_DB: db };
    const key = sha256('LibreTV-SyncKey-v2::tombstone-restore-1');

    // Add API at t=1000
    await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 1000,
                    customAPIs: [{ name: 'Old', url: 'https://old.example/api/', detail: '', isAdult: false, updatedAt: 1000 }],
                    selectedAPIs: ['custom_0'],
                    selectedUpdatedAt: 1000,
                    prefs: {}
                }
            }
        }),
        env
    });

    // Delete API at t=2000
    const delRes = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 2000,
                    customAPIs: [],
                    deletedCustomAPIs: { 'https://old.example/api': 2000 },
                    selectedAPIs: [],
                    selectedUpdatedAt: 2000,
                    prefs: {}
                }
            }
        }),
        env
    });
    assert.equal((await delRes.json()).settings.userConfig.customAPIs.length, 0);

    // Stale device with old API at t=1000 cannot resurrect it
    const staleRes = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 1000,
                    customAPIs: [{ name: 'Old', url: 'https://old.example/api', detail: '', isAdult: false, updatedAt: 1000 }],
                    selectedAPIs: ['custom_0'],
                    selectedUpdatedAt: 1000,
                    prefs: {}
                }
            }
        }),
        env
    });
    assert.equal((await staleRes.json()).settings.userConfig.customAPIs.length, 0);

    // Re-adding at t=3000 restores it
    const readdRes = await onRequest({
        request: makeReq('POST', key, {
            history: [],
            searchHistory: [],
            settings: {
                userConfig: {
                    updatedAt: 3000,
                    customAPIs: [{ name: 'Restored', url: 'https://old.example/api', detail: '', isAdult: false, updatedAt: 3000 }],
                    selectedAPIs: ['custom_0'],
                    selectedUpdatedAt: 3000,
                    prefs: {}
                }
            }
        }),
        env
    });
    const restored = await readdRes.json();
    assert.equal(restored.settings.userConfig.customAPIs.length, 1);
    assert.equal(restored.settings.userConfig.customAPIs[0].name, 'Restored');
});
