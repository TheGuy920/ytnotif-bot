// One delayed second look at the public feed. A video that just went
// public can be missing or stale in the feed for a while (it's cached), so
// when the feed check doesn't confirm it went public, the notification
// queues a single re-check RECHECK_DELAY_MINUTES (default 10) later.

import { loadChannels } from './channels.js';
import { fetchUploadsFeed } from './feed.js';
import { feedVerdict } from './policy.js';
import { postVideo } from './announce.js';
import { SEEN_KEY, parseSeen, seenKey, saveSeen } from './seen.js';

// Returns the delay in minutes, or 0 if the queue isn't bound (e.g. in a
// Worker Preview).
export async function scheduleRecheck(env, entry) {
    if (!env.RECHECK) return 0;
    const delayMinutes = Number(env.RECHECK_DELAY_MINUTES || 10);
    await env.RECHECK.send(
        { channelId: entry.channelId, videoId: entry.videoId, pingUpdatedAt: entry.updatedAt },
        { delaySeconds: Math.round(delayMinutes * 60) }
    );
    return delayMinutes;
}

export async function recheck({ channelId, videoId, pingUpdatedAt }, env) {
    const [channels, seenText] = await Promise.all([loadChannels(env), env.STORE.get(SEEN_KEY)]);
    const channel = channels.find((c) => c.channelId === channelId);
    const tag = `[recheck] [${channel?.name ?? channelId}] ${videoId}`;
    if (!channel) {
        console.log(`${tag} Skipping: channel no longer tracked.`);
        return;
    }
    const key = seenKey(channelId, videoId);
    if (parseSeen(seenText).has(key)) {
        console.log(`${tag} Skipping: already announced.`);
        return;
    }

    const editGapMinutes = Number(env.EDIT_GAP_MINUTES || 60);
    const verdict = feedVerdict({ feedEntries: await fetchUploadsFeed(channel), videoId, pingUpdatedAt, editGapMinutes });
    if (verdict.status !== 'became-public') {
        console.log(`${tag} Skipping: ${verdict.status === 'edit' ? `the public feed still shows it public since ${new Date(verdict.publishedAt * 1000).toISOString()}` : 'still not in the public feed'}, so it was an edit ping.`);
        return;
    }

    console.log(`${tag} The public feed now shows it became public at ${verdict.entry.publishedAt}; posting.`);
    const result = await postVideo(verdict.entry, channel, env, tag);
    if (result === 'failed') return;
    const ttlDays = Number(env.SEEN_TTL_DAYS || 30);
    await saveSeen(env, new Map([[key, verdict.publishedAt + ttlDays * 86400]]));
}
