import { describe, expect, it } from 'vitest';
import { keys } from '../src/server/core/engine';
import { MARKER, parseRefs } from '../src/server/core/render';
import { APP, AUTOMOD_FOOTER, POST, setup } from './fakes';

/**
 * AutoModerator pins A, then another app pins B (which unpins A on Reddit).
 * The app never sees an event for A: it has to find A in the mod log.
 */
async function twoPins(overrides = {}) {
  const t = setup(overrides);
  await t.engine().rememberAppAccount('flair-helper-app');
  t.reddit.add('t1_a', 'AutoModerator', `Please read the rules before commenting.\n\n${AUTOMOD_FOOTER}`);
  t.reddit.add('t1_b', 'flair-helper-app', 'Your post flair is **Question**.');
  t.clock.now += 60_000;
  t.reddit.pin('t1_a', 'AutoModerator');
  const second = await t.pinBy('t1_b', 'flair-helper-app');
  return { ...t, second };
}

/** Another run holds the post's lock (for the next two minutes of test time). */
async function holdLock(t: ReturnType<typeof setup>) {
  await t.kv.set(keys.lock(POST), 'another-run', { nx: true, expiration: new Date(t.clock.now + 120_000) });
}

describe('rebuilding pin history from the mod log', () => {
  it('finds a replaced pin in the mod log and combines it with the new one', async () => {
    const t = await twoPins();
    expect(t.second.status).toBe('created');
    const merged = t.reddit.merged();
    expect(merged.stickied).toBe(true);
    expect(merged.body).toContain('Please read the rules');
    expect(merged.body).toContain('Your post flair is **Question**.');
    expect(merged.body.indexOf('Please read the rules')).toBeLessThan(merged.body.indexOf('post flair'));
    expect(merged.body).not.toContain('I am a bot'); // footer stripped
    expect(merged.body).toContain(MARKER);
    expect(merged.body).not.toMatch(/(^|\s)\/?u\/AutoModerator/); // no pings
    expect(parseRefs(merged.body).map((r) => r.id)).toEqual(['t1_a', 't1_b']);
  });

  it('keeps no pin history in Redis', async () => {
    const t = await twoPins();
    // Left behind: which accounts are apps, and that Reddit logs comment pins as "sticky".
    // No pins, no comment text, no per-post state.
    expect(t.kv.usedKeys()).toEqual([keys.appUsers, keys.stickyLogged]);
  });

  it('a lone pin is left alone (minimum is 2)', async () => {
    const t = setup();
    t.reddit.add('t1_a', 'AutoModerator', 'Rules reminder');
    expect((await t.pinBy('t1_a', 'AutoModerator')).status).toBe('not-enough');
    expect(t.reddit.appComments()).toHaveLength(0);
  });

  it('keeps every pin after the mod-log entries age out, using its own markers', async () => {
    const t = await twoPins();
    t.reddit.modLog = []; // older than the mod log keeps, or past the scan limit
    t.reddit.add('t1_c', 'HumanMod', 'Thread locked in 24h.');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('updated');
    const body = t.reddit.merged().body;
    expect(body).toContain('Please read the rules');
    expect(body).toContain('post flair');
    expect(body).toContain('Thread locked in 24h.');
  });

  it('counts the triggering pin even before it shows up in the mod log', async () => {
    const t = await twoPins();
    t.reddit.logLag = true;
    t.reddit.add('t1_c', 'HumanMod', 'Brand new pin');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('Brand new pin');
    expect(t.reddit.merged().stickied).toBe(true);
  });

  it('newest-first order is respected', async () => {
    const t = await twoPins({ order: 'newest' });
    const body = t.reddit.merged().body;
    expect(body.indexOf('post flair')).toBeLessThan(body.indexOf('Please read the rules'));
  });

  it('honours the source filter and the ignore list', async () => {
    const t = await twoPins({ includeSources: new Set(['automod', 'mod'] as const), ignoredUsers: new Set(['annoyingbot']) });
    expect(t.second.status).toBe('not-enough'); // the app pin doesn't count
    t.reddit.add('t1_c', 'AnnoyingBot', 'Ignored text');
    expect((await t.pinBy('t1_c', 'AnnoyingBot')).status).toBe('not-enough');
    t.reddit.add('t1_d', 'HumanMod', 'Mod note');
    expect((await t.pinBy('t1_d', 'HumanMod')).status).toBe('created');
    const body = t.reddit.merged().body;
    expect(body).toContain('Mod note');
    expect(body).not.toContain('Ignored text');
    expect(body).not.toContain('post flair');
  });

  it('skips distinguished replies without reading the mod log', async () => {
    const t = setup();
    t.reddit.add('t1_r', 'HumanMod', 'Removed, rule 2', { parentId: 't1_x', distinguished: true });
    expect((await t.engine().onPinSignal({ postId: POST, commentId: 't1_r', actorName: 'HumanMod' })).status).toBe('ignored');
    expect(t.reddit.count('log')).toBe(0);
  });
});

describe('self-loop protection', () => {
  it('ignores events caused by its own pin and edits', async () => {
    const t = await twoPins();
    const merged = t.reddit.merged();
    const edits = t.reddit.count('edit');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: merged.id, actorName: APP })).status).toBe('ignored');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: merged.id })).status).toBe('ignored');
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: merged.id, actorName: APP })).status).toBe('ignored');
    expect(t.reddit.count('edit')).toBe(edits);
    expect(t.reddit.appComments()).toHaveLength(1);
  });

  it('never merges a comment that is itself a merge (marker), even from another account', async () => {
    const t = await twoPins();
    t.reddit.add('t1_x', 'other-merger', `Merged stuff\n\n${MARKER}`);
    expect((await t.pinBy('t1_x', 'other-merger')).status).toBe('ignored');
    await t.engine().mergeNow(POST);
    expect(t.reddit.merged().body).not.toContain('Merged stuff');
  });

  it("its own removals don't drop the originals it removed", async () => {
    const t = await twoPins({ cleanupAction: 'remove' });
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(true);
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_a', actorName: APP })).status).toBe('ignored');
    // Even a refresh from elsewhere keeps them, thanks to the "removed by this app" flag.
    t.reddit.modLog = [];
    expect((await t.engine().mergeNow(POST)).status).toBe('unchanged');
    expect(t.reddit.merged().body).toContain('Please read the rules');
    expect(parseRefs(t.reddit.merged().body).find((r) => r.id === 't1_a')?.cleanedUp).toBe('removed');
  });
});

describe('duplicate-merge protection', () => {
  it('does not re-edit or re-post when nothing changed', async () => {
    const t = await twoPins();
    const edits = t.reddit.count('edit');
    expect((await t.engine().mergeNow(POST)).status).toBe('unchanged');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' })).status).toBe('unchanged');
    expect(t.reddit.count('edit')).toBe(edits);
    expect(t.reddit.count('submit')).toBe(1);
  });

  it('shows the same message pinned twice only once', async () => {
    const t = await twoPins();
    t.reddit.add('t1_b2', 'flair-helper-app', 'Your post flair is **Question**.\n');
    await t.pinBy('t1_b2', 'flair-helper-app');
    expect(t.reddit.merged().body.split('post flair').length - 1).toBe(1);
  });

  it('finds its own comment while the mod log lags, instead of posting another', async () => {
    const t = setup();
    t.reddit.logLag = true; // even our own pin isn't in the log yet
    t.reddit.add('t1_a', 'AutoModerator', 'First');
    t.reddit.add('t1_b', 'HumanMod', 'Second');
    await t.engine().include('t1_a');
    t.reddit.add('t1_c', 'HumanMod', 'Third');
    await t.pinBy('t1_c', 'HumanMod');
    expect(t.reddit.appComments()).toHaveLength(1);
    expect(t.reddit.merged().body).toContain('Third');
  });

  it('leaves the combined comment alone if an original it lists fails to load', async () => {
    const t = await twoPins();
    const before = t.reddit.merged().body;
    t.reddit.failGet.add('t1_a');
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('error');
    expect(t.reddit.merged().body).toBe(before);
    t.reddit.failGet.clear();
    expect((await t.engine().mergeNow(POST)).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('New announcement');
    expect(t.reddit.appComments()).toHaveLength(1);
  });

  it('queues behind a running merge instead of merging twice', async () => {
    const t = await twoPins();
    await holdLock(t);
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('queued');
    expect(await t.kv.hGetAll(keys.pending(POST))).toEqual({ t1_c: '1' });
    expect(await t.kv.get(keys.lock(POST))).toBe('another-run'); // and it didn't release a lock it doesn't hold
    // A lock from a run that died expires by itself.
    t.clock.now += 120_000;
    expect((await t.engine().refresh(POST, {})).status).toBe('updated');
    expect(await t.kv.hGetAll(keys.pending(POST))).toEqual({});
    expect(await t.kv.get(keys.lock(POST))).toBeUndefined();
  });

  it('a pin that arrives during another merge keeps its hint for the follow-up pass', async () => {
    const t = await twoPins();
    await holdLock(t);
    t.reddit.logLag = true; // the mod log doesn't show the new pin yet
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('queued');
    // The run that held the lock finishes and does its follow-up pass, with no hint of its own.
    await t.kv.del(keys.lock(POST));
    expect((await t.engine().refresh(POST, {})).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('New announcement');
    expect(t.reddit.merged().stickied).toBe(true); // and takes the pin back
  });

  it('deletes stray duplicate combined comments of its own', async () => {
    const t = await twoPins();
    t.reddit.add('t1_dupe', APP, `old copy\n\n${MARKER}`, { createdAt: 1 });
    await t.engine().mergeNow(POST);
    expect(t.reddit.comments.get('t1_dupe')!.deleted).toBe(true);
    expect(t.reddit.appComments()).toHaveLength(1);
  });
});

describe('keeping the merge in sync', () => {
  it('carries edits of an original into the combined comment', async () => {
    const t = await twoPins();
    t.reddit.comments.get('t1_b')!.body = 'Your post flair is **Solved**.';
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' })).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('**Solved**');
    expect(t.reddit.merged().body).not.toContain('**Question**');
  });

  it('ignores edits of ordinary comments', async () => {
    const t = await twoPins();
    t.reddit.add('t1_u', 'someone', 'hello');
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_u', actorName: 'someone' })).status).toBe('ignored');
  });

  it('drops deleted originals and deletes the combined comment when none are left', async () => {
    const t = await twoPins();
    await t.reddit.deleteComment('t1_a');
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_a', pinLike: true })).status).toBe('updated');
    expect(t.reddit.merged().body).not.toContain('Please read the rules');

    await t.reddit.deleteComment('t1_b');
    const merged = t.reddit.merged();
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_b', pinLike: true })).status).toBe('cleared');
    expect(t.reddit.comments.get(merged.id)!.deleted).toBe(true);
  });

  it('drops an original removed by a human mod, and restores it on approval', async () => {
    const t = await twoPins();
    t.reddit.comments.get('t1_a')!.removed = true;
    await t.engine().onCommentChanged({ postId: POST, commentId: 't1_a', actorName: 'HumanMod' });
    expect(t.reddit.merged().body).not.toContain('Please read the rules');
    t.reddit.comments.get('t1_a')!.removed = false;
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_a', actorName: 'HumanMod' })).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('Please read the rules');
  });

  it("doesn't re-pin after a mod unpinned it by hand, unless something new is pinned", async () => {
    const t = await twoPins();
    const merged = t.reddit.merged();
    t.reddit.comments.get(merged.id)!.stickied = false; // mod unpinned it
    t.reddit.comments.get('t1_b')!.body = 'Edited text';
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' })).status).toBe('updated');
    expect(t.reddit.comments.get(merged.id)!.stickied).toBe(false);
    t.reddit.add('t1_c', 'HumanMod', 'New pin');
    await t.pinBy('t1_c', 'HumanMod');
    expect(t.reddit.comments.get(merged.id)!.stickied).toBe(true);
  });
});

describe('fighting another bot', () => {
  it('holds off after the re-pin limit (counted from the mod log) and resumes an hour later', async () => {
    const t = await twoPins({ maxRepinsPerHour: 3 });
    const merged = t.reddit.merged().id;
    const statuses: string[] = [];
    for (let i = 0; i < 4; i++) {
      t.clock.now += 1_000;
      t.reddit.pin('t1_b', 'flair-helper-app'); // the other app grabs the pin back
      statuses.push((await t.engine().onPinSignal({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' })).status);
    }
    // Three re-pins are allowed; the pin made on creation doesn't count as one.
    expect(statuses).toEqual(['repinned', 'repinned', 'repinned', 'paused']);
    expect(t.reddit.comments.get('t1_b')!.stickied).toBe(true); // we let it win for now
    expect(t.reddit.comments.get(merged)!.stickied).toBe(false);
    expect(t.kv.usedKeys()).toEqual([keys.appUsers, keys.stickyLogged]); // still no pins stored

    t.clock.now += 61 * 60_000;
    t.reddit.pin('t1_b', 'flair-helper-app');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' })).status).toBe('repinned');
  });
});

describe('cleaning up originals', () => {
  it('removes bot originals when un-distinguish is not allowed, leaves human mods alone', async () => {
    const t = await twoPins({ cleanupAction: 'undistinguish_or_remove', cleanupScope: 'bots' });
    t.reddit.add('t1_c', 'HumanMod', 'Mod announcement');
    await t.pinBy('t1_c', 'HumanMod');
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(true);
    expect(t.reddit.comments.get('t1_b')!.removed).toBe(true);
    expect(t.reddit.comments.get('t1_c')!.removed).toBe(false);
    const body = t.reddit.merged().body;
    expect(body).toContain('Please read the rules');
    expect(body).toContain('post flair');
    expect(body).not.toContain('/_/a/'); // no dead link to a removed original
  });

  it('un-distinguish only: a refusal is recorded and not retried', async () => {
    const t = await twoPins({ cleanupAction: 'undistinguish' });
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(false);
    expect(parseRefs(t.reddit.merged().body).find((r) => r.id === 't1_a')?.cleanedUp).toBe('failed');
    const attempts = t.reddit.count('get t1_a');
    await t.engine().mergeNow(POST);
    expect(t.reddit.count('remove')).toBe(0);
    expect(t.reddit.count('get t1_a')).toBe(attempts + 1); // looked at, not cleaned again
  });

  it('respects the exempt list', async () => {
    const t = await twoPins({ cleanupAction: 'remove', cleanupExempt: new Set(['automoderator']) });
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(false);
    expect(t.reddit.comments.get('t1_b')!.removed).toBe(true);
  });
});

describe('moderator controls', () => {
  it('a mod removing the combined comment leaves the post alone until "merge now"', async () => {
    const t = await twoPins();
    const merged = t.reddit.merged();
    t.reddit.comments.get(merged.id)!.removed = true;
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: merged.id, actorName: 'HumanMod' })).status).toBe('disabled');
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('disabled');

    expect((await t.engine().mergeNow(POST)).status).toBe('created');
    expect(t.reddit.comments.get(merged.id)!.deleted).toBe(true);
    const body = t.reddit.merged().body;
    expect(body).toContain('New announcement');
    expect(body).toContain('Please read the rules');
  });

  it('"stop on this post" freezes it until "merge now"', async () => {
    const t = await twoPins();
    await t.engine().stop(POST, 'HumanMod');
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('disabled');
    expect(t.reddit.merged().body).not.toContain('New announcement');
    expect((await t.engine().mergeNow(POST)).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('New announcement');
  });

  it('exclude keeps a comment out, even if it is pinned again', async () => {
    const t = await twoPins();
    t.reddit.add('t1_c', 'HumanMod', 'Third pin');
    await t.pinBy('t1_c', 'HumanMod');
    await t.engine().exclude('t1_a');
    expect(t.reddit.merged().body).not.toContain('Please read the rules');
    await t.pinBy('t1_a', 'AutoModerator');
    expect(t.reddit.merged().body).not.toContain('Please read the rules');
  });

  it('include adds a never-pinned comment, and it stays after the log is gone', async () => {
    const t = setup();
    t.reddit.add('t1_u', 'HelpfulUser', 'Great summary of the event');
    expect((await t.engine().include('t1_u')).status).toBe('created');
    t.reddit.modLog = [];
    t.reddit.add('t1_c', 'HumanMod', 'A pin');
    await t.pinBy('t1_c', 'HumanMod');
    const body = t.reddit.merged().body;
    expect(body).toContain('Great summary');
    expect(body).toContain('A pin');
  });

  it('"merge now" can also pick up distinguished top-level comments', async () => {
    const t = setup({ backfill: 'distinguished' });
    t.reddit.add('t1_old', 'AutoModerator', 'Old automod notice', { distinguished: true });
    t.reddit.add('t1_cur', 'HumanMod', 'Current pin', { stickied: true, distinguished: true });
    t.reddit.add('t1_user', 'someone', 'just a user comment');
    expect((await t.engine().mergeNow(POST)).status).toBe('created');
    const body = t.reddit.merged().body;
    expect(body).toContain('Old automod notice');
    expect(body).toContain('Current pin');
    expect(body).not.toContain('just a user comment');
  });
});

describe('unpinned bot comments (option)', () => {
  const on = { botComments: true };
  const WELCOME = 'Welcome! Please read the wiki before posting.';

  it('is off by default: a bot comment nobody pinned stays separate', async () => {
    const t = await twoPins();
    expect((await t.postBy('t1_c', 'welcome-app', WELCOME)).status).toBe('ignored');
    expect(t.reddit.merged().body).not.toContain('read the wiki');
  });

  it('merges a new top-level comment from an app, recognised from the event', async () => {
    const t = await twoPins(on);
    expect((await t.postBy('t1_c', 'welcome-app', WELCOME)).status).toBe('updated');
    const merged = t.reddit.merged();
    expect(merged.stickied).toBe(true);
    expect(merged.body).toContain('read the wiki');
    expect(parseRefs(merged.body).find((r) => r.id === 't1_c')).toEqual({ id: 't1_c', bot: true });
  });

  it('counts bot comments toward the minimum, and finds earlier ones without storing them', async () => {
    const t = setup(on);
    expect((await t.postBy('t1_c', 'welcome-app', WELCOME)).status).toBe('not-enough');
    expect(t.kv.usedKeys()).toEqual([keys.appUsers]); // the app's name, nothing about the comment
    t.reddit.add('t1_p', 'HumanMod', 'Thread locked in 24h.');
    expect((await t.pinBy('t1_p', 'HumanMod')).status).toBe('created');
    const body = t.reddit.merged().body;
    expect(body).toContain('read the wiki');
    expect(body).toContain('Thread locked');
  });

  it('treats AutoModerator and listed bot accounts as bots, never people or human mods', async () => {
    const t = setup({ ...on, botAccounts: new Set(['legacymodbot']) });
    expect((await t.postBy('t1_am', 'AutoModerator', 'Reminder: be civil.', false)).status).toBe('not-enough');
    expect((await t.postBy('t1_lb', 'LegacyModBot', 'This post is under review.', false)).status).toBe('created');
    expect((await t.postBy('t1_hm', 'HumanMod', 'A plain comment from a mod.', false)).status).toBe('ignored');
    expect((await t.postBy('t1_u', 'someone', 'First!', false)).status).toBe('ignored');
    const body = t.reddit.merged().body;
    expect(body).toContain('be civil');
    expect(body).toContain('under review');
    expect(body).not.toContain('plain comment');
    expect(body).not.toContain('First!');
  });

  it('respects "never merge" and the source filter', async () => {
    const t = await twoPins({ ...on, ignoredUsers: new Set(['poll-app']) });
    expect((await t.postBy('t1_c', 'poll-app', 'Vote in the poll below!')).status).toBe('ignored');
    const u = await twoPins({ ...on, includeSources: new Set(['automod', 'mod'] as const) });
    expect((await u.postBy('t1_c', 'welcome-app', WELCOME)).status).toBe('ignored');
  });

  it('never merges replies', async () => {
    const t = await twoPins(on);
    t.reddit.add('t1_r', 'welcome-app', 'Thanks for your reply!', { parentId: 't1_a' });
    await t.engine().onBotComment({ postId: POST, commentId: 't1_r', authorName: 'welcome-app', isApp: true });
    expect(t.reddit.merged().body).not.toContain('Thanks for your reply');
  });

  it("ignores this app's own new comment", async () => {
    const t = await twoPins(on);
    const merged = t.reddit.merged();
    expect((await t.engine().onBotComment({ postId: POST, commentId: merged.id, authorName: APP, isApp: true })).status).toBe('ignored');
  });

  it('keeps the merged copy in sync with edits and deletion', async () => {
    const t = await twoPins(on);
    await t.postBy('t1_c', 'welcome-app', WELCOME);
    t.reddit.comments.get('t1_c')!.body = 'Welcome! The wiki moved to the sidebar.';
    expect((await t.engine().onCommentChanged({ postId: POST, commentId: 't1_c', actorName: 'welcome-app' })).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('wiki moved');
    await t.reddit.deleteComment('t1_c');
    await t.engine().onCommentChanged({ postId: POST, commentId: 't1_c', pinLike: true });
    expect(t.reddit.merged().body).not.toContain('wiki moved');
  });

  it('turning the option off drops unpinned bot comments again, but keeps pins', async () => {
    const t = await twoPins(on);
    await t.postBy('t1_c', 'welcome-app', WELCOME);
    t.settings.botComments = false;
    expect((await t.engine().mergeNow(POST)).status).toBe('updated');
    const body = t.reddit.merged().body;
    expect(body).not.toContain('read the wiki');
    expect(body).toContain('Please read the rules');
    expect(body).toContain('post flair');
  });

  it('clean-up removes merged bot comments, and puts them back if the option is turned off', async () => {
    const t = await twoPins({ ...on, cleanupAction: 'remove' });
    await t.postBy('t1_c', 'welcome-app', WELCOME);
    expect(t.reddit.comments.get('t1_c')!.removed).toBe(true);
    expect(parseRefs(t.reddit.merged().body).find((r) => r.id === 't1_c')).toEqual({ id: 't1_c', cleanedUp: 'removed', bot: true });
    t.settings.botComments = false;
    await t.engine().mergeNow(POST);
    expect(t.reddit.merged().body).not.toContain('read the wiki');
    expect(t.reddit.comments.get('t1_c')!.removed).toBe(false); // visible in the thread again
  });

  it("leaves out another bot's merge of the same comments, but keeps a longer notice", async () => {
    const t = await twoPins(on);
    const copy = 'Pinned messages:\n\nPlease read the rules before commenting.\n\n---\n\nYour post flair is **Question**.';
    expect((await t.postBy('t1_m', 'other-merger', copy)).status).toBe('unchanged');
    expect(parseRefs(t.reddit.merged().body).map((r) => r.id)).toEqual(['t1_a', 't1_b']);

    await t.postBy('t1_n', 'rules-app', 'Please read the rules before commenting. Also, flair your post.');
    expect(t.reddit.merged().body).toContain('Also, flair your post.');
  });

  it('reads the thread only while there is no combined comment yet', async () => {
    const t = await twoPins(on);
    const lists = t.reddit.count('list');
    expect(lists).toBe(1);
    t.reddit.add('t1_p', 'HumanMod', 'Another pin');
    await t.pinBy('t1_p', 'HumanMod');
    await t.postBy('t1_c', 'welcome-app', WELCOME);
    expect(t.reddit.count('list')).toBe(lists);
  });
});
