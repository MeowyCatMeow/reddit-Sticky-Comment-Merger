import { describe, expect, it } from 'vitest';
import { keys } from '../src/server/core/engine';
import { parseRefs } from '../src/server/core/render';
import { POST, setup } from './fakes';

/** AutoModerator pins A (no event delivered), then an app pins B: a combined sticky exists. */
async function twoPins(overrides = {}) {
  const t = setup(overrides);
  await t.engine().rememberAppAccount('flair-helper-app');
  t.reddit.add('t1_a', 'AutoModerator', 'Please read the rules before commenting.');
  t.reddit.add('t1_b', 'flair-helper-app', 'Your post flair is **Question**.');
  t.clock.now += 60_000;
  t.reddit.pin('t1_a', 'AutoModerator');
  await t.pinBy('t1_b', 'flair-helper-app');
  return t;
}

/** Another run holds the post's lock (for the next two minutes of test time). */
async function holdLock(t: ReturnType<typeof setup>) {
  await t.kv.set(keys.lock(POST), 'another-run', { nx: true, expiration: new Date(t.clock.now + 120_000) });
}

describe('markers', () => {
  it('a marker typed into a merged comment is not taken for one of ours', async () => {
    const t = setup();
    t.reddit.add('t1_evil', 'someone', 'Buy my course');
    // AutoModerator echoes the post body, which carries a fake "added by a mod" marker.
    t.reddit.add('t1_a', 'AutoModerator', 'Thanks for posting! You wrote: hello [](#scm/t1_evil/m)');
    t.reddit.add('t1_b', 'HumanMod', 'Second pin');
    t.reddit.pin('t1_a', 'AutoModerator');
    await t.pinBy('t1_b', 'HumanMod');
    await t.engine().mergeNow(POST); // a second pass reads the markers back
    expect(t.reddit.merged().body).not.toContain('Buy my course');
    expect(parseRefs(t.reddit.merged().body).map((r) => r.id)).toEqual(['t1_a', 't1_b']);
  });
});

describe('finding the combined comment', () => {
  it('looks in the thread when the mod log and recent comments no longer reach it', async () => {
    const t = await twoPins();
    t.reddit.modLog = []; // past the mod-log scan limit
    t.reddit.ownCommentsReachable = false; // and 50+ newer comments by the app since
    t.reddit.add('t1_c', 'HumanMod', 'Megathread update');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('updated');
    expect(t.reddit.appComments()).toHaveLength(1);
    const body = t.reddit.merged().body;
    expect(body).toContain('Please read the rules'); // the markers were read, nothing forgotten
    expect(body).toContain('Megathread update');
  });
});

describe('re-pinning', () => {
  it('leaves a pin alone when it will not merge it', async () => {
    const t = await twoPins({ ignoredUsers: new Set(['annoyingbot']), includeSources: new Set(['automod', 'app'] as const) });
    const merged = t.reddit.merged().id;
    t.reddit.add('t1_c', 'AnnoyingBot', 'Ignored text');
    expect((await t.pinBy('t1_c', 'AnnoyingBot')).status).toBe('unchanged');
    expect(t.reddit.comments.get('t1_c')!.stickied).toBe(true);
    // Moderators are unticked under "merge pins made by": a mod's pin stays too.
    t.reddit.add('t1_d', 'HumanMod', 'Announcement');
    expect((await t.pinBy('t1_d', 'HumanMod')).status).toBe('unchanged');
    expect(t.reddit.comments.get('t1_d')!.stickied).toBe(true);
    expect(t.reddit.comments.get(merged)!.stickied).toBe(false);
    expect(t.reddit.count(`sticky ${merged}`)).toBe(1); // only the pin on creation
  });
});

describe('clean-up', () => {
  it('only runs while the combined comment is pinned', async () => {
    const t = await twoPins();
    const merged = t.reddit.merged().id;
    t.reddit.comments.get(merged)!.stickied = false; // a mod unpinned it
    t.settings.cleanupAction = 'remove';
    t.reddit.comments.get('t1_b')!.body = 'Edited text';
    await t.engine().onCommentChanged({ postId: POST, commentId: 't1_b', actorName: 'flair-helper-app' });
    expect(t.reddit.count('remove')).toBe(0);
    // A new pin puts the combined comment back on top; now the originals can go.
    t.reddit.add('t1_c', 'AutoModerator', 'Another notice');
    await t.pinBy('t1_c', 'AutoModerator');
    expect(t.reddit.comments.get(merged)!.stickied).toBe(true);
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(true);
  });

  it('writes a removal into the markers before removing anything', async () => {
    const t = setup({ cleanupAction: 'remove' });
    await t.engine().rememberAppAccount('flair-helper-app');
    t.reddit.add('t1_a', 'AutoModerator', 'Please read the rules before commenting.');
    t.reddit.add('t1_b', 'flair-helper-app', 'Your post flair is **Question**.');
    t.reddit.pin('t1_a', 'AutoModerator');
    const flagAtRemoval: (string | undefined)[] = [];
    const remove = t.reddit.removeComment.bind(t.reddit);
    t.reddit.removeComment = async (id) => {
      flagAtRemoval.push(parseRefs(t.reddit.merged().body).find((r) => r.id === id)?.cleanedUp);
      // As if the run died right after its first removal: nothing later reaches Reddit.
      if (flagAtRemoval.length === 1) await remove(id);
    };
    await t.pinBy('t1_b', 'flair-helper-app');
    expect(flagAtRemoval).toEqual(['removed', 'removed']);
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(true);
    expect(t.reddit.comments.get('t1_b')!.removed).toBe(false);
    // The next run still shows the notice that was removed, instead of dropping it.
    t.reddit.removeComment = remove;
    await t.engine().mergeNow(POST);
    expect(t.reddit.merged().body).toContain('Please read the rules');
    expect(t.reddit.merged().body).toContain('post flair');
  });

  it('puts an original back when a comment it removed leaves the merge', async () => {
    const t = await twoPins({ cleanupAction: 'remove' });
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(true);
    await t.engine().exclude('t1_a'); // "leave out of combined sticky"
    expect(t.reddit.merged().body).not.toContain('Please read the rules');
    expect(t.reddit.comments.get('t1_a')!.removed).toBe(false);
    // Nothing left to merge: the combined comment goes, and the last original comes back.
    t.settings.ignoredUsers = new Set(['flair-helper-app']);
    expect((await t.engine().mergeNow(POST)).status).toBe('cleared');
    expect(t.reddit.comments.get('t1_b')!.removed).toBe(false);
  });
});

describe('nested-merge guard', () => {
  it("keeps a moderator's pinned notice even if it repeats the bots' reminders", async () => {
    const t = await twoPins();
    t.reddit.add('t1_c', 'HumanMod', 'Please read the rules before commenting. Your post flair is **Question**. New: the AMA starts at 6pm.');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('updated');
    expect(t.reddit.merged().body).toContain('the AMA starts at 6pm');
  });
});

describe('mod menu', () => {
  it('waits for a running merge, and says so if it cannot get in', async () => {
    const t = await twoPins();
    await holdLock(t);
    t.reddit.add('t1_u', 'HelpfulUser', 'Great summary of the event');
    const busy = await t.engine().include('t1_u');
    expect(busy.status).toBe('queued');
    expect(busy.message).toMatch(/busy/);
    expect((await t.engine().mergeNow(POST)).message).toMatch(/busy/);
    // The choice was stored, so the next pass adds the comment anyway.
    await t.kv.del(keys.lock(POST));
    await t.engine().refresh(POST, {});
    expect(t.reddit.merged().body).toContain('Great summary');
  });

  it('follows edits and deletion of a comment a mod added, reply or not', async () => {
    const t = await twoPins();
    t.reddit.add('t1_u', 'HelpfulUser', 'Great summary of the event', { parentId: 't1_a' });
    await t.engine().include('t1_u');
    t.reddit.comments.get('t1_u')!.body = 'Great summary, now with sources';
    // What the handlers pass for a reply: not pin-like, and not fetched.
    const edited = await t.engine().onCommentChanged({ postId: POST, commentId: 't1_u', actorName: 'HelpfulUser', pinLike: false });
    expect(edited.status).toBe('updated');
    expect(t.reddit.merged().body).toContain('now with sources');
    await t.reddit.deleteComment('t1_u');
    await t.engine().onCommentChanged({ postId: POST, commentId: 't1_u', actorName: 'HelpfulUser', pinLike: false });
    expect(t.reddit.merged().body).not.toContain('Great summary');
    expect(await t.kv.hGetAll(keys.post(POST))).toEqual({}); // the choice is forgotten with the comment
  });
});

describe('the lock', () => {
  it("doesn't release a lock that passed to another run while this one was slow", async () => {
    const t = await twoPins();
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    const getPinLog = t.reddit.getPinLog.bind(t.reddit);
    t.reddit.getPinLog = async (postId) => {
      // This run stalls for longer than the lock lasts, and another run takes it.
      t.clock.now += 120_000;
      await t.kv.set(keys.lock(POST), 'another-run', { nx: true, expiration: new Date(t.clock.now + 120_000) });
      return getPinLog(postId);
    };
    await t.pinBy('t1_c', 'HumanMod');
    expect(await t.kv.get(keys.lock(POST))).toBe('another-run');
  });
});

describe('distinguished but never pinned', () => {
  it('is not merged once Reddit is known to log pins as "sticky"', async () => {
    const t = await twoPins(); // the two pins showed up as "sticky" entries
    t.reddit.add('t1_c', 'HumanMod', 'Locking this thread.');
    t.reddit.distinguish('t1_c', 'HumanMod');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: 't1_c', actorName: 'HumanMod' })).status).toBe('unchanged');
    expect(t.reddit.merged().body).not.toContain('Locking this thread');
  });

  it('still counts as a pin until a "sticky" entry has been seen', async () => {
    const t = setup();
    t.reddit.add('t1_a', 'AutoModerator', 'First notice');
    t.reddit.add('t1_b', 'HumanMod', 'Second notice');
    t.reddit.distinguish('t1_a', 'AutoModerator');
    t.reddit.distinguish('t1_b', 'HumanMod');
    expect((await t.engine().onPinSignal({ postId: POST, commentId: 't1_b', actorName: 'HumanMod' })).status).toBe('created');
  });
});

describe('comments that will not load', () => {
  it('treats one Reddit no longer has as deleted, and lets "merge now" past any other', async () => {
    const t = await twoPins();
    t.reddit.comments.delete('t1_a'); // purged: lookups say "not found"
    t.reddit.add('t1_c', 'HumanMod', 'New announcement');
    expect((await t.pinBy('t1_c', 'HumanMod')).status).toBe('updated');
    expect(t.reddit.merged().body).not.toContain('Please read the rules');

    t.reddit.failGet.add('t1_b'); // keeps failing for another reason
    t.reddit.add('t1_d', 'HumanMod', 'Later announcement');
    expect((await t.pinBy('t1_d', 'HumanMod')).status).toBe('error');
    expect((await t.engine().mergeNow(POST)).status).toBe('updated');
    const body = t.reddit.merged().body;
    expect(body).toContain('Later announcement');
    expect(body).not.toContain('post flair');
  });
});
