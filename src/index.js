import { loadChannels } from './channels.js';
import { renderStatus } from './status.js';
import { handleApi, renewSubscriptions } from './admin.js';
import { isFeed, parseFeed, fetchUploadsFeed } from './feed.js';
import { SEEN_KEY, parseSeen, seenKey, saveSeen, nowSec } from './seen.js';
import { verifySignature, channelIdFromTopic } from './hub.js';
import { classifyEntry, feedVerdict } from './policy.js';
import { postVideo } from './announce.js';
import { scheduleRecheck, recheck } from './recheck.js';
import ADMIN_HTML from './admin.html';

const NOTIFY_PATH = '/notifs';
const MAX_BODY_BYTES = 1024 * 1024;

export default {
    async fetch(req, env, ctx) {
        const url = new URL(req.url);
        const path = normalizePath(url.pathname);

        // e.g. a Worker Preview whose "previews" block in wrangler.jsonc has no KV binding.
        if (!env.STORE) return text('No KV namespace is bound to this deployment.', 503);

        if (path === '/admin') return html(ADMIN_HTML, 'no-store');
        if (path.startsWith('/api/')) return handleApi(req, env, path);

        if (path === NOTIFY_PATH || path === callbackPath(env)) {
            if (req.method === 'GET') return handleVerification(url);
            if (req.method === 'POST') return handleNotification(req, env, ctx);
            return text('Method Not Allowed', 405, { Allow: 'GET, POST' });
        }

        // Everything else is the public status page.
        if (req.method !== 'GET' && req.method !== 'HEAD') return text('Method Not Allowed', 405, { Allow: 'GET' });
        return html(await renderStatus(env), 'public, max-age=60');
    },

    // Hourly: renews hub subscriptions that are due (see `triggers.crons` in wrangler.jsonc).
    async scheduled(event, env, ctx) {
        if (env.STORE) await renewSubscriptions(env);
    },

    // Delayed feed re-checks queued by notifications (see src/recheck.js).
    async queue(batch, env) {
        for (const msg of batch.messages) {
            try {
                await recheck(msg.body, env);
                msg.ack();
            } catch (err) {
                console.error('[recheck] Unhandled error:', err);
                msg.retry();
            }
        }
    },
};

function handleVerification(url) {
    const mode = url.searchParams.get('hub.mode');
    const challenge = url.searchParams.get('hub.challenge');
    const topic = url.searchParams.get('hub.topic');
    console.log(`[verify] hub.mode=${mode} hub.topic=${topic}`);

    if (!challenge || (mode !== 'subscribe' && mode !== 'unsubscribe')) {
        return text('Bad Request: missing/invalid hub.mode or hub.challenge', 400);
    }
    // We only send subscribe requests for tracked channels, and notifications
    // for anything else are ignored, so any YouTube topic can be confirmed.
    // (Checking the channel list here would race KV propagation right after
    // a channel is added.)
    if (!channelIdFromTopic(topic)) return text('Not Found', 404);
    return text(challenge);
}

async function handleNotification(req, env, ctx) {
    const raw = await req.arrayBuffer();
    if (raw.byteLength > MAX_BODY_BYTES) return text('Payload Too Large', 413);

    // Per the WebSub spec a bad signature still gets a 2xx; we just drop it.
    if (!(await verifySignature(raw, req.headers.get('x-hub-signature'), env.HUB_SECRET))) {
        console.log('[notify] Signature verification failed, ignoring.');
        return new Response(null, { status: 204 });
    }

    const xml = new TextDecoder().decode(raw);
    if (!isFeed(xml)) {
        console.log('[notify] Not an Atom feed, ignoring:', xml.slice(0, 500));
        return new Response(null, { status: 204 });
    }

    // Ack the hub right away and finish the work in the background.
    ctx.waitUntil(
        processEntries(parseFeed(xml), env).catch((err) => console.error('[notify] Unhandled error:', err))
    );
    return new Response(null, { status: 204 });
}

async function processEntries(entries, env) {
    if (entries.length === 0) {
        console.log('[notify] No <entry> elements (probably a deletion); ignoring.');
        return;
    }

    const now = nowSec();
    const ttlDays = Number(env.SEEN_TTL_DAYS || 30);
    const editGapMinutes = Number(env.EDIT_GAP_MINUTES || 60);
    const [channels, seenText] = await Promise.all([loadChannels(env), env.STORE.get(SEEN_KEY)]);
    const seen = parseSeen(seenText, now);
    const added = new Map();

    for (const entry of entries) {
        const channel = channels.find((c) => c.channelId === entry.channelId);
        const tag = `[notify] [${channel?.name ?? entry.channelId}] ${entry.videoId}`;
        if (!channel) {
            console.log(`${tag} Skipping: channel not tracked.`);
            continue;
        }
        console.log(`${tag} "${entry.videoTitle}" published=${entry.publishedAt} updated=${entry.updatedAt}`);

        const key = seenKey(entry.channelId, entry.videoId);
        let decision = classifyEntry({
            publishedAt: entry.publishedAt,
            updatedAt: entry.updatedAt,
            seen: seen.has(key) || added.has(key),
            announceUpdates: channel.announceUpdates,
            now,
            ttlDays,
            editGapMinutes,
        });

        // Looks like an edit, but could be a video that just went public:
        // the public feed's <published> is when it became public.
        if (decision.checkFeed) {
            const verdict = feedVerdict({
                feedEntries: await fetchUploadsFeed(channel),
                videoId: entry.videoId,
                pingUpdatedAt: entry.updatedAt,
                editGapMinutes,
            });
            if (verdict.status !== 'became-public') {
                // The feed is cached, so a video that just went public may be
                // missing or stale in it: take one more look later.
                const found = verdict.status === 'edit'
                    ? `the public feed shows it public since ${new Date(verdict.publishedAt * 1000).toISOString()}`
                    : "it isn't in the public feed";
                const delayMinutes = await scheduleRecheck(env, entry).catch((err) => {
                    console.error(`${tag} Couldn't queue a re-check:`, err.message);
                    return 0;
                });
                console.log(`${tag} Skipping for now: ${decision.reason}, and ${found}${delayMinutes ? `; re-checking in ${delayMinutes} min` : ''}.`);
                continue;
            }
            console.log(`${tag} ${decision.reason}, but the public feed shows it became public at ${verdict.entry.publishedAt}; posting.`);
            decision = { post: true, expires: verdict.publishedAt + ttlDays * 86400 };
        }

        if (!decision.post) {
            console.log(`${tag} Skipping: ${decision.reason}`);
            continue;
        }
        const result = await postVideo(entry, channel, env, tag);
        if (result !== 'failed') added.set(key, seen.get(key) ?? decision.expires);
    }

    await saveSeen(env, added);
}

function callbackPath(env) {
    try {
        return normalizePath(new URL(env.CALLBACK_URL).pathname);
    } catch {
        return NOTIFY_PATH;
    }
}

function normalizePath(p) {
    return p.replace(/\/+$/, '') || '/';
}

function html(body, cacheControl) {
    return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': cacheControl } });
}

function text(body, status = 200, headers = {}) {
    return new Response(body, { status, headers: { 'Content-Type': 'text/plain', ...headers } });
}
