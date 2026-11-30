import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyEntry, feedVerdict } from '../src/policy.js';
import { parseFeed } from '../src/feed.js';

const NOW = Date.parse('2026-11-30T06:41:15Z') / 1000;
const base = { now: NOW, ttlDays: 30, editGapMinutes: 60, announceUpdates: false, seen: false };
const iso = (unix) => new Date(unix * 1000).toISOString();
const feedEntries = parseFeed(readFileSync(new URL('./fixtures/uploads-feed.xml', import.meta.url), 'utf8'));

test('fresh upload (updated seconds after published) posts', () => {
    const published = NOW - 30;
    const d = classifyEntry({ ...base, publishedAt: iso(published), updatedAt: iso(NOW - 5) });
    assert.equal(d.post, true);
    assert.equal(d.expires, published + 30 * 86400);
});

test('never-announced video updated long after publishing needs the feed check', () => {
    // Real cases: a title edit (published Oct 23, edited Nov 6) and a video
    // that went public (uploaded Nov 27, public Nov 30) look the same here.
    for (const [publishedAt, updatedAt] of [
        ['2026-10-23T12:00:25+00:00', '2026-11-06T20:44:22.241024484+00:00'],
        ['2026-11-27T06:13:32+00:00', '2026-11-30T06:41:13.59987798+00:00'],
    ]) {
        const d = classifyEntry({ ...base, publishedAt, updatedAt });
        assert.equal(d.post, false);
        assert.equal(d.checkFeed, true);
        assert.match(d.reason, /^never announced here and /);
    }
});

test('never-announced video older than the TTL also needs the feed check', () => {
    const d = classifyEntry({ ...base, publishedAt: iso(NOW - 120 * 86400), updatedAt: iso(NOW) });
    assert.equal(d.checkFeed, true);
    assert.match(d.reason, /over 30 days ago/);
});

test('already announced: skipped unless re-post edits is on, no feed check', () => {
    const entry = { publishedAt: iso(NOW - 2 * 3600), updatedAt: iso(NOW) };
    const skipped = classifyEntry({ ...base, ...entry, seen: true });
    assert.equal(skipped.post, false);
    assert.equal(skipped.checkFeed, undefined);
    assert.equal(classifyEntry({ ...base, ...entry, seen: true, announceUpdates: true }).post, true);
});

test('gap is configurable; missing or unparseable timestamps count as new', () => {
    const entry = { publishedAt: iso(NOW - 90 * 60), updatedAt: iso(NOW) }; // 90 min gap
    assert.equal(classifyEntry({ ...base, ...entry }).checkFeed, true);
    assert.equal(classifyEntry({ ...base, ...entry, editGapMinutes: 120 }).post, true);
    assert.equal(classifyEntry({ ...base, publishedAt: iso(NOW - 60), updatedAt: '' }).post, true);
    assert.equal(classifyEntry({ ...base, publishedAt: 'garbage', updatedAt: 'garbage' }).post, true);
});

test('feed: video that just went public is posted', () => {
    const v = feedVerdict({ feedEntries, videoId: 'wentPublic1', pingUpdatedAt: '2026-11-30T06:41:13.59987798+00:00', editGapMinutes: 60 });
    assert.equal(v.status, 'became-public');
    assert.equal(v.publishedAt, Date.parse('2026-11-30T06:41:13Z') / 1000);
    assert.equal(v.entry.videoTitle, 'Was members-only, now public');
    assert.equal(v.entry.channelName, 'Cool Channel');
});

test('feed: video public since long before the ping is an edit', () => {
    const v = feedVerdict({ feedEntries, videoId: 'oldEdited01', pingUpdatedAt: '2026-11-06T20:44:22.241024484+00:00', editGapMinutes: 60 });
    assert.equal(v.status, 'edit');
});

test('feed: missing video or unreadable feed is pending', () => {
    assert.equal(feedVerdict({ feedEntries, videoId: 'notInFeed00', pingUpdatedAt: iso(NOW), editGapMinutes: 60 }).status, 'missing');
    assert.equal(feedVerdict({ feedEntries: null, videoId: 'wentPublic1', pingUpdatedAt: iso(NOW), editGapMinutes: 60 }).status, 'missing');
});
