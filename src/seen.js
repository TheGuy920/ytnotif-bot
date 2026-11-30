// "Already announced" list, stored as ONE plain-text KV value:
//
//   channelId:videoId:expiresAtUnixSeconds\n
//
// One key means one KV read per notification and one write only when
// something changed, which sits comfortably inside KV's free tier.
// Expired lines are dropped whenever the list is rewritten.

export const SEEN_KEY = 'seen';

export function parseSeen(text, now = nowSec()) {
    const map = new Map();
    for (const line of (text || '').split('\n')) {
        // channel IDs and video IDs never contain ':', so split from the right.
        const i = line.lastIndexOf(':');
        const j = line.lastIndexOf(':', i - 1);
        if (i < 0 || j < 0) continue;
        const expires = Number(line.slice(i + 1));
        if (!(expires > now)) continue;
        map.set(line.slice(0, i), expires);
    }
    return map;
}

export function serializeSeen(map, now = nowSec()) {
    let out = '';
    for (const [key, expires] of map) {
        if (expires > now) out += `${key}:${expires}\n`;
    }
    return out;
}

export const seenKey = (channelId, videoId) => `${channelId}:${videoId}`;

export function nowSec() {
    return Math.floor(Date.now() / 1000);
}

// Re-reads the list just before writing so a notification handled in
// parallel isn't clobbered, then merges our additions in.
export async function saveSeen(env, added) {
    if (added.size === 0) return;
    for (let attempt = 1; ; attempt++) {
        const current = parseSeen(await env.STORE.get(SEEN_KEY));
        for (const [key, expires] of added) current.set(key, expires);
        try {
            await env.STORE.put(SEEN_KEY, serializeSeen(current));
            return;
        } catch (err) {
            // KV allows ~1 write/sec per key; back off once and retry.
            if (attempt >= 2) throw err;
            await new Promise((r) => setTimeout(r, 1100));
        }
    }
}
