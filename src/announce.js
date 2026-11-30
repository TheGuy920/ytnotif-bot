// Posting one video to its channel's Discord webhook, shared by live
// notifications and the delayed feed re-check.

import { webhookUrl, lastPostKey, TEMPLATE } from './channels.js';
import { render, sendDiscordMessage } from './discord.js';
import { isShort } from './shorts.js';

// Returns 'posted', 'short' (skipped as a Short) or 'failed'. 'posted' and
// 'short' both mean the video is done and belongs in the seen list.
export async function postVideo(entry, channel, env, tag) {
    if (channel.filterShorts ?? true) {
        const short = await isShort(entry.videoId, entry.videoUrl);
        if (short === true) {
            console.log(`${tag} Skipping: YouTube Short.`);
            return 'short';
        }
        if (short === null) console.log(`${tag} Couldn't tell if it's a Short; allowing.`);
    }

    const url = webhookUrl(channel, env);
    if (!url) {
        console.error(`${tag} Secret ${channel.webhook} is not set; can't post.`);
        return 'failed';
    }

    try {
        await sendDiscordMessage(url, render(channel.template ?? TEMPLATE, entry));
    } catch (err) {
        console.error(`${tag} Failed to post:`, err.message);
        return 'failed';
    }
    console.log(`${tag} Posted to Discord.`);
    await env.STORE.put(
        lastPostKey(entry.channelId),
        JSON.stringify({
            videoId: entry.videoId,
            title: entry.videoTitle,
            url: entry.videoUrl,
            publishedAt: entry.publishedAt,
            postedAt: new Date().toISOString(),
        })
    ).catch((err) => console.error(`${tag} Couldn't record last post:`, err.message));
    return 'posted';
}
