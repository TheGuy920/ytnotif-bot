// Post-or-skip decisions for notification entries.

// Decides what to do with one notification entry for a tracked channel.
// Returns { post: true, expires }, { post: false, reason } or, when the
// ping alone can't tell, { post: false, checkFeed: true, reason }.
//
//   publishedAt      the entry's <published> timestamp
//   updatedAt        the entry's <updated> timestamp
//   seen             whether this video is already in the seen list
//   announceUpdates  the channel's "re-post edits" setting
//   now              unix seconds
//   ttlDays          SEEN_TTL_DAYS
//   editGapMinutes   EDIT_GAP_MINUTES
export function classifyEntry({ publishedAt, updatedAt, seen, announceUpdates, now, ttlDays, editGapMinutes }) {
    const published = Math.floor(Date.parse(publishedAt) / 1000) || now;
    const expires = published + ttlDays * 86400;

    if (seen) return announceUpdates ? { post: true, expires } : { post: false, reason: 'already announced.' };

    // Never announced here. A new upload's <published> and <updated> are
    // seconds apart (never exactly equal: <updated> carries fractional
    // seconds). Without a usable <updated> there's nothing to compare, so
    // treat it as new.
    const updated = Date.parse(updatedAt) / 1000;
    const gapMinutes = (updated - published) / 60;
    if (expires > now && !(gapMinutes > editGapMinutes)) return { post: true, expires };

    // Either an edit to an old video, or a video that just became public
    // (members-only, private, unlisted or scheduled until now): the ping
    // keeps the original upload time as <published> in both cases. Only the
    // public feed tells them apart.
    return {
        post: false,
        checkFeed: true,
        reason:
            expires <= now
                ? `never announced here and published over ${ttlDays} days ago`
                : `never announced here and updated ${formatGap(gapMinutes)} after publishing`,
    };
}

// Looks a video up in the channel's public uploads feed. The feed's
// <published> is when the video became public, so matching the ping's
// <updated> means the ping was it going public.
//
// Returns { status: 'became-public', entry, publishedAt },
// { status: 'edit', publishedAt } or { status: 'missing' } (not in the
// feed, or the feed couldn't be read).
export function feedVerdict({ feedEntries, videoId, pingUpdatedAt, editGapMinutes }) {
    const entry = feedEntries?.find((e) => e.videoId === videoId);
    if (!entry) return { status: 'missing' };
    const publishedAt = Math.floor(Date.parse(entry.publishedAt) / 1000);
    const pingUpdated = Date.parse(pingUpdatedAt) / 1000;
    if (Math.abs(pingUpdated - publishedAt) / 60 <= editGapMinutes) return { status: 'became-public', entry, publishedAt };
    return { status: 'edit', publishedAt };
}

export function formatGap(minutes) {
    if (minutes < 120) return `${Math.round(minutes)} min`;
    if (minutes < 2880) return `${Math.round(minutes / 60)} h`;
    return `${Math.round(minutes / 1440)} days`;
}
