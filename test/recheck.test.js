import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recheck, scheduleRecheck } from '../src/recheck.js';
import { uploadsFeedUrl } from '../src/feed.js';

const CH = 'UCabcdefghijklmnopqrstuv';
const FEED = readFileSync(new URL('./fixtures/uploads-feed.xml', import.meta.url), 'utf8');

function setup(t, { seen = '' } = {}) {
    const data = new Map([
        ['channels', JSON.stringify([{ channelId: CH, name: 'Cool', webhook: 'WEBHOOK_TEST', filterShorts: true }])],
        ['seen', seen],
    ]);
    const STORE = { data, get: async (k) => data.get(k) ?? null, put: async (k, v) => void data.set(k, v) };
    const posts = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url) === uploadsFeedUrl(CH, { includeShorts: false })) return new Response(FEED);
        if (String(url) === 'https://discord.test/hook') {
            posts.push(JSON.parse(init.body));
            return new Response(null, { status: 204 });
        }
        throw new Error(`unexpected fetch ${url}`);
    });
    return { env: { STORE, WEBHOOK_TEST: 'https://discord.test/hook' }, data, posts };
}

test('scheduleRecheck queues one delayed message, and is a no-op without a queue', async () => {
    const sent = [];
    const RECHECK = { send: async (...a) => void sent.push(a) };
    const entry = { channelId: CH, videoId: 'wentPublic1', updatedAt: '2026-11-30T06:41:13.5+00:00', videoTitle: 'x' };
    assert.equal(await scheduleRecheck({ RECHECK }, entry), 10);
    assert.equal(await scheduleRecheck({ RECHECK, RECHECK_DELAY_MINUTES: '0.5' }, entry), 0.5);
    assert.deepEqual(sent, [
        [{ channelId: CH, videoId: 'wentPublic1', pingUpdatedAt: entry.updatedAt }, { delaySeconds: 600 }],
        [{ channelId: CH, videoId: 'wentPublic1', pingUpdatedAt: entry.updatedAt }, { delaySeconds: 30 }],
    ]);
    assert.equal(await scheduleRecheck({}, entry), 0);
});

test('recheck posts a video that has since shown up as just gone public', async (t) => {
    const { env, data, posts } = setup(t);
    await recheck({ channelId: CH, videoId: 'wentPublic1', pingUpdatedAt: '2026-11-30T06:41:13.59987798+00:00' }, env);
    assert.equal(posts.length, 1);
    assert.match(posts[0].content, /wentPublic1/);
    assert.match(data.get('seen'), new RegExp(`^${CH}:wentPublic1:\\d+\\n$`));
    assert.match(data.get(`last:${CH}`), /wentPublic1/);
});

test('recheck skips edits, videos still missing, and videos posted meanwhile', async (t) => {
    const { env, posts } = setup(t, { seen: `${CH}:wentPublic1:9999999999\n` });
    await recheck({ channelId: CH, videoId: 'oldEdited01', pingUpdatedAt: '2026-11-06T20:44:22+00:00' }, env);
    await recheck({ channelId: CH, videoId: 'notInFeed00', pingUpdatedAt: '2026-11-30T06:41:13+00:00' }, env);
    await recheck({ channelId: CH, videoId: 'wentPublic1', pingUpdatedAt: '2026-11-30T06:41:13+00:00' }, env);
    await recheck({ channelId: 'UCzzzzzzzzzzzzzzzzzzzzzz', videoId: 'whatever000', pingUpdatedAt: '2026-11-30T06:41:13+00:00' }, env);
    assert.equal(posts.length, 0);
});
