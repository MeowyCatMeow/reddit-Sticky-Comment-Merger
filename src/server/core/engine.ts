import { dedupeKey, hasMarker, parseRefs, renderMerged } from './render';
import type {
  AuthorKind,
  CleanupAction,
  CleanupResult,
  CommentLookup,
  CommentSnapshot,
  KVPort,
  MergedRef,
  MergerSettings,
  Outcome,
  OutcomeStatus,
  PinEntry,
  PinLogEntry,
  RedditPort,
} from './types';

const HOUR_MS = 3_600_000;
/** Mod-menu choices for a post expire after this long without changes. */
const RETAIN_SECONDS = 180 * 24 * 3600;
/** A lock expires by itself after this long, in case a run dies while holding it. */
const LOCK_TTL_MS = 60_000;
/** Mod-menu actions wait this long for a running merge (20 x 500 ms) before giving up. */
const LOCK_WAIT_TRIES = 20;
const LOCK_WAIT_MS = 500;
/** Events waiting for a pass are forgotten after this long. */
const PENDING_SECONDS = 3600;
/** Top-level comments read when looking for the combined comment, backfilling, or finding bot comments. */
const SCAN_LIMIT = 200;
/** A part this short is too generic to count as "repeated" inside another comment. */
const MIN_REPEAT_LENGTH = 20;
/** Field in the pending hash for an event that has no comment to point at. */
const NO_HINT = '_';

/**
 * Redis is not used for pin history. It holds only a short-lived lock per
 * post, the events waiting for it, the mod-menu choices (stop / leave out /
 * add), which accounts are apps, and one fact about Reddit's mod log.
 */
export const keys = {
  /** Hash: `stopped` → reason, `x:<commentId>` → left out by a mod, `m:<commentId>` → added by a mod. */
  post: (postId: string) => `scm:post:${postId}`,
  /** Hash: comment ids from events that still need a pass (`_` for an event without one). */
  pending: (postId: string) => `scm:pending:${postId}`,
  lock: (postId: string) => `scm:lock:${postId}`,
  appUsers: 'scm:app-users',
  /** Set once the mod log has shown a comment pin as a "sticky" entry. */
  stickyLogged: 'scm:sticky-logged',
} as const;

export type EngineDeps = {
  reddit: RedditPort;
  kv: KVPort;
  loadSettings: () => Promise<MergerSettings>;
  subredditName: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
};

export type RefreshOptions = {
  /**
   * The comment an event was about. Counted if it's pinned right now (the mod
   * log can lag a few seconds). With the bot-comments option on, an unpinned
   * bot comment counts too. Kept in Redis until a pass has used it, so an
   * event that arrives during another merge isn't lost.
   */
  hint?: string;
  /** Mod-requested: lift "stop", replace a removed combined comment, re-pin, drop comments that won't load. */
  force?: boolean;
  /** Mod-requested: also pick up pins the mod log no longer shows. */
  backfill?: boolean;
  /** Create the combined comment even below the minimum number of pins. */
  ignoreMinPins?: boolean;
  /** Mod-requested: wait for a running merge instead of leaving it to the follow-up pass. */
  wait?: boolean;
};

/** Everything known about a comment that might belong in the merge. */
type Candidate = {
  id: string;
  /** Earliest mod-log time it was pinned by someone other than this app. */
  pinnedAt?: number;
  ref?: MergedRef;
  loggedSticky: boolean;
  loggedDistinguish: boolean;
  hint: boolean;
  manual: boolean;
  backfillSticky: boolean;
  backfillDistinguished: boolean;
  /** Already fetched in a comment listing, so it isn't fetched again. */
  snapshot?: CommentSnapshot;
};

const lower = (text: string) => text.toLowerCase();
const outcome = (status: OutcomeStatus, message: string): Outcome => ({ status, message });
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isTopLevel = (c: CommentSnapshot) => c.parentId === c.postId || c.parentId.startsWith('t3_');

/** Reddit may hand bodies back with &amp; &lt; &gt; escaped; compare on the plain text. */
const comparable = (text: string) =>
  text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\r\n?/g, '\n').trim();

/**
 * Counts pin actions. One pin may be logged as both "distinguish" and
 * "sticky", but never twice as the same type, so count one type only.
 */
function countPins(entries: PinLogEntry[]): number {
  const sticky = entries.filter((e) => e.type === 'sticky').length;
  return sticky > 0 ? sticky : entries.filter((e) => e.type === 'distinguish').length;
}

/**
 * Leaves out a bot's comment that repeats two or more of the other parts:
 * another bot's merge, or a quote of ours. Keeping the parts rather than the
 * merge is what stops two merging bots from folding each other's comments in
 * forever. A person's comment is never dropped this way: a moderator's notice
 * may well repeat the bots' reminders.
 */
function withoutCombinations(pins: PinEntry[]): PinEntry[] {
  const key = new Map(pins.map((p) => [p, dedupeKey(p.body)] as const));
  return pins.filter((p) => {
    if (p.manual || p.authorKind === 'mod') return true;
    const own = key.get(p)!;
    let repeated = 0;
    for (const other of pins) {
      const part = key.get(other)!;
      if (other === p || part.length < MIN_REPEAT_LENGTH || part === own || !own.includes(part)) continue;
      if (++repeated >= 2) return false;
    }
    return true;
  });
}

/** Outcomes worth reporting over a later no-op round. */
const SIGNIFICANT: ReadonlySet<OutcomeStatus> = new Set(['created', 'updated', 'repinned', 'cleared', 'paused', 'disabled', 'error']);

export class StickyMerger {
  #appUser: string | undefined;
  /** Identifies this run as the holder of a lock. */
  readonly #token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

  constructor(private readonly d: EngineDeps) {}

  // ---------------------------------------------------------------- events

  /** A comment was distinguished or pinned. Pins are always top-level, so replies are skipped cheaply. */
  async onPinSignal(event: { postId: string; commentId: string; actorName?: string }): Promise<Outcome> {
    if (await this.isSelf(event.actorName)) return outcome('ignored', 'Caused by this app.');
    const lookup = await this.d.reddit.getComment(event.commentId);
    if (!lookup.ok) return outcome('error', `Couldn't load ${event.commentId}: ${lookup.error}`);
    const c = lookup.comment;
    if (await this.isOwn(c)) return outcome('ignored', 'This is a combined sticky.');
    if (!isTopLevel(c)) return outcome('ignored', 'A reply, so not a pin.');
    return this.refresh(c.postId, { hint: c.id });
  }

  /**
   * A comment was edited, removed, approved or deleted. Refreshes only if it
   * may be in the merge: a comment a mod added through the menu, or a
   * top-level comment that is distinguished, pinned, a merged bot's, or the
   * combined comment itself. Callers that can't or needn't fetch the comment
   * (deletions, replies) decide the second part themselves with `pinLike`.
   */
  async onCommentChanged(event: { postId: string; commentId: string; actorName?: string; pinLike?: boolean }): Promise<Outcome> {
    if (await this.isSelf(event.actorName)) return outcome('ignored', 'Done by this app.');
    // Mod-added comments don't look like pins, so they're recognised by the mod's choice.
    if (await this.d.kv.hGet(keys.post(event.postId), `m:${event.commentId}`)) return this.refresh(event.postId, {});
    if (event.pinLike === undefined) {
      const lookup = await this.d.reddit.getComment(event.commentId);
      if (!lookup.ok) return outcome('ignored', `Couldn't load ${event.commentId}: ${lookup.error}`);
      const c = lookup.comment;
      const pinLike =
        isTopLevel(c) &&
        (c.distinguished || c.stickied || (await this.isOwn(c)) || (await this.mergesUnpinned(c.authorName, await this.d.loadSettings())));
      if (!pinLike) return outcome('ignored', 'Not a pinned or distinguished top-level comment.');
    } else if (!event.pinLike) {
      return outcome('ignored', 'Not a pinned or distinguished top-level comment.');
    }
    return this.refresh(event.postId, {});
  }

  /**
   * A new top-level comment. Merged only with the "bot comments" option on,
   * and only if AutoModerator, an app, or a listed bot account wrote it.
   * `isApp` comes from the event's accountType; it's how apps get recognised.
   */
  async onBotComment(event: { postId: string; commentId: string; authorName: string; isApp: boolean }): Promise<Outcome> {
    if (await this.isSelf(event.authorName)) return outcome('ignored', 'Posted by this app.');
    if (event.isApp) await this.rememberAppAccount(event.authorName);
    if (!(await this.mergesUnpinned(event.authorName, await this.d.loadSettings()))) {
      return outcome('ignored', 'Not a bot comment that gets merged.');
    }
    return this.refresh(event.postId, { hint: event.commentId });
  }

  /** Learn that an account is a Devvit app, from an event payload's accountType. */
  async rememberAppAccount(username: string): Promise<void> {
    if (!username || (await this.isSelf(username))) return;
    if (await this.d.kv.hGet(keys.appUsers, lower(username))) return;
    await this.d.kv.hSet(keys.appUsers, { [lower(username)]: '1' });
  }

  // ---------------------------------------------------------------- mod menu

  async mergeNow(postId: string): Promise<Outcome> {
    return this.refresh(postId, { force: true, backfill: true, wait: true });
  }

  async stop(postId: string, actorName?: string): Promise<Outcome> {
    if (!(await this.waitForLock(postId))) return outcome('queued', 'This post is busy right now. Try again in a few seconds.');
    try {
      await this.d.kv.hSet(keys.post(postId), { stopped: `Stopped${actorName ? ` by u/${actorName}` : ''}.` });
      await this.d.kv.expire(keys.post(postId), RETAIN_SECONDS);
      return outcome(
        'disabled',
        'Stopped. The combined sticky in this post will no longer be updated or re-pinned. Use "merge pins now" to turn it back on.',
      );
    } finally {
      await this.unlock(postId);
    }
  }

  async include(commentId: string): Promise<Outcome> {
    const lookup = await this.d.reddit.getComment(commentId);
    if (!lookup.ok) return outcome('error', `Couldn't load that comment: ${lookup.error}`);
    const c = lookup.comment;
    if (await this.isOwn(c)) return outcome('ignored', "That's a combined sticky; it can't be merged into itself.");
    if (c.deleted) return outcome('ignored', 'That comment is deleted.');
    // The choice is stored, so it holds even if this pass has to give way to a running one.
    await this.d.kv.hDel(keys.post(c.postId), [`x:${c.id}`]);
    await this.d.kv.hSet(keys.post(c.postId), { [`m:${c.id}`]: '1' });
    await this.d.kv.expire(keys.post(c.postId), RETAIN_SECONDS);
    return this.refresh(c.postId, { force: true, ignoreMinPins: true, wait: true });
  }

  async exclude(commentId: string): Promise<Outcome> {
    const lookup = await this.d.reddit.getComment(commentId);
    if (!lookup.ok) return outcome('error', `Couldn't load that comment: ${lookup.error}`);
    const c = lookup.comment;
    if (await this.isOwn(c)) return outcome('ignored', 'That is the combined sticky. Use "stop on this post" instead.');
    await this.d.kv.hDel(keys.post(c.postId), [`m:${c.id}`]);
    await this.d.kv.hSet(keys.post(c.postId), { [`x:${c.id}`]: '1' });
    await this.d.kv.expire(keys.post(c.postId), RETAIN_SECONDS);
    const result = await this.refresh(c.postId, { wait: true });
    return outcome(result.status, `Left out of the combined sticky. ${result.message}`);
  }

  // ---------------------------------------------------------------- refresh

  /**
   * Serialises refreshes per post. If another run holds the lock, the event is
   * left in the pending hash and this returns; the running refresh does another
   * pass before it's done, so bursts of events collapse into one or two edits.
   */
  async refresh(postId: string, options: RefreshOptions): Promise<Outcome> {
    const { kv } = this.d;
    // Record the event, hint included, before trying the lock: a holder that is about
    // to finish will see it, and its follow-up pass needs the hint as much as ours would.
    await kv.hSet(keys.pending(postId), { [options.hint ?? NO_HINT]: '1' });
    await kv.expire(keys.pending(postId), PENDING_SECONDS);
    let result = outcome('queued', 'Another update for this post is running and will include this change.');
    let opts = options;
    for (let attempt = 0; attempt < 3; attempt++) {
      const waiting = attempt === 0 && !!options.wait;
      if (!(waiting ? await this.waitForLock(postId) : await this.tryLock(postId))) {
        return waiting ? outcome('queued', 'This post is busy right now. Try again in a few seconds.') : result;
      }
      try {
        for (let round = 0; round < 3; round++) {
          const waitingEvents = await this.pendingEvents(postId);
          if (round > 0 && waitingEvents.length === 0) break;
          if (waitingEvents.length > 0) await kv.hDel(keys.pending(postId), waitingEvents);
          const hints = waitingEvents.filter((id) => id !== NO_HINT);
          const next = await this.rebuild(postId, opts, hints);
          if (round === 0 && attempt === 0) result = next;
          else if (SIGNIFICANT.has(next.status)) result = next;
          opts = {}; // mod-requested options apply to the first pass only
        }
      } finally {
        await this.unlock(postId);
      }
      if ((await this.pendingEvents(postId)).length === 0) return result;
    }
    return result;
  }

  /** Rebuilds the pin list from Reddit and brings the combined comment in line with it. */
  private async rebuild(postId: string, opts: RefreshOptions, hints: string[]): Promise<Outcome> {
    const { reddit, kv } = this.d;
    const settings = await this.d.loadSettings();
    const app = await this.appUsername();
    const now = this.now();

    const prefs = (await kv.hGetAll(keys.post(postId))) ?? {};
    if (prefs.stopped && opts.force) {
      await kv.hDel(keys.post(postId), ['stopped']);
    } else if (prefs.stopped) {
      return outcome('disabled', `Merging is off for this post. ${prefs.stopped}`);
    }
    const choices = (prefix: string) =>
      new Set(
        Object.keys(prefs)
          .filter((k) => k.startsWith(prefix))
          .map((k) => k.slice(prefix.length)),
      );
    const excluded = choices('x:');
    const added = choices('m:');

    // 1. The mod log: other accounts' pins, and this app's own (which also locate our comment).
    const log = await reddit.getPinLog(postId);
    const ownLog = log.filter((e) => lower(e.actorName) === app);
    const othersLog = log.filter((e) => lower(e.actorName) !== app);
    // Reddit may log a comment pin as "sticky", as "distinguish", or both. Until a "sticky"
    // entry has been seen here, a distinguished comment has to count as a possible pin.
    // After that it doesn't: mods distinguish plenty of comments they never pin.
    let stickyLogged = !!(await kv.get(keys.stickyLogged));
    if (!stickyLogged && log.some((e) => e.type === 'sticky')) {
      stickyLogged = true;
      await kv.set(keys.stickyLogged, '1');
    }

    // 2. Our combined comment, if any. If it can't be checked, stop: a second one would be worse.
    let threadCache: CommentSnapshot[] | undefined;
    const thread = async () => (threadCache ??= await reddit.getTopLevelComments(postId, SCAN_LIMIT));
    const found = await this.findCombined(postId, ownLog, app, thread);
    if (!found.ok) return outcome('error', found.error);
    let current = found.current;
    const refs = current ? parseRefs(current.body) : [];
    if (current?.removed) {
      if (!opts.force) {
        return outcome('disabled', 'The combined sticky was removed by a moderator, so this post is left alone. "Merge pins now" brings it back.');
      }
      await reddit.deleteComment(current.id); // replace the hidden copy (its markers were read above)
      current = undefined;
    }

    // 3. Everything that might belong in the merge.
    const candidates = new Map<string, Candidate>();
    const candidate = (id: string) => {
      let c = candidates.get(id);
      if (!c) {
        c = { id, loggedSticky: false, loggedDistinguish: false, hint: false, manual: false, backfillSticky: false, backfillDistinguished: false };
        candidates.set(id, c);
      }
      return c;
    };
    for (const ref of refs) candidate(ref.id).ref = ref;
    for (const e of othersLog) {
      const c = candidate(e.commentId);
      if (e.type === 'sticky') c.loggedSticky = true;
      else c.loggedDistinguish = true;
      c.pinnedAt = Math.min(c.pinnedAt ?? Infinity, e.at);
    }
    for (const id of hints) candidate(id).hint = true;
    for (const id of added) candidate(id).manual = true;
    // Unpinned bot comments leave no trace in the mod log. Once they're merged the
    // markers remember them and new ones arrive as hints, so the thread itself
    // only needs reading when there's no combined comment yet (or a mod asked).
    const scanForBots = settings.botComments && (!current || opts.backfill);
    if (opts.backfill || scanForBots) {
      for (const c of await thread()) {
        if (opts.backfill && c.stickied) candidate(c.id).backfillSticky = true;
        else if (opts.backfill && settings.backfill === 'distinguished' && c.distinguished) candidate(c.id).backfillDistinguished = true;
        else if (!(scanForBots && !c.deleted && (await this.mergesUnpinned(c.authorName, settings)))) continue;
        candidate(c.id).snapshot = c;
      }
    }

    // 4. Check each against the live comment.
    const resolved: PinEntry[] = [];
    // True if a comment that belongs in the merge holds the pin right now.
    let pinHeld = false;
    for (const cand of candidates.values()) {
      if (excluded.has(cand.id) && !cand.manual) continue;
      const lookup: CommentLookup = cand.snapshot ? { ok: true, comment: cand.snapshot } : await reddit.getComment(cand.id);
      const gone = lookup.ok ? lookup.comment.deleted : !!lookup.gone;
      if (gone && added.has(cand.id)) await kv.hDel(keys.post(postId), [`m:${cand.id}`]);
      if (!lookup.ok) {
        // A comment Reddit no longer has is as good as deleted. Any other failure may be a
        // hiccup: dropping a listed comment over it would make the combined sticky flicker,
        // so stop — unless a mod asked for a rebuild, their way out if it never loads again.
        if (!gone && cand.ref && !opts.force) {
          return outcome('error', `Couldn't load ${cand.id} (${lookup.error}); leaving the combined sticky as it is.`);
        }
        continue;
      }
      const c = lookup.comment;
      if (c.deleted || c.postId !== postId || (await this.isOwn(c))) continue;
      const manual = cand.manual || !!cand.ref?.manual;
      if (!manual && !isTopLevel(c)) continue;
      const wasPinned =
        manual ||
        (!!cand.ref && !cand.ref.bot) ||
        cand.loggedSticky ||
        (!stickyLogged && cand.loggedDistinguish && c.distinguished) ||
        ((cand.hint || cand.backfillSticky) && c.stickied) ||
        (cand.backfillDistinguished && c.distinguished);
      // Not pinned, but a bot's top-level comment. Checked fresh every time, so turning
      // the option off drops it again.
      const asBotComment = !wasPinned && (await this.mergesUnpinned(c.authorName, settings));
      if (!wasPinned && !asBotComment) continue;
      const cleanedUp = cand.ref?.cleanedUp;
      if (c.removed && cleanedUp !== 'removed') continue; // removed by someone else: their call
      const authorKind = await this.classify(c.authorName, settings);
      if (!manual && (!settings.includeSources.has(authorKind) || settings.ignoredUsers.has(lower(c.authorName)))) continue;
      // Set only past the filters: a pin the app won't merge is left alone, not pinned over.
      if (c.stickied) pinHeld = true;
      resolved.push({
        id: c.id,
        authorName: c.authorName,
        authorKind,
        pinnedAt: cand.pinnedAt ?? c.createdAt,
        body: c.body,
        permalink: c.permalink,
        cleanedUp,
        manual: manual || undefined,
        bot: asBotComment || undefined,
      });
    }

    // Oldest first; the same text pinned twice (a bot re-posting its notice) appears once.
    resolved.sort((a, b) => a.pinnedAt - b.pinnedAt || a.id.localeCompare(b.id));
    const seen = new Set<string>();
    const entries = withoutCombinations(resolved).filter((p) => {
      const key = dedupeKey(p.body);
      if (key && seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // An original this app removed in clean-up goes back on show when it leaves the
    // merge (left out, filtered, option turned off). Otherwise its text would be gone
    // from the thread altogether.
    const kept = new Set(entries.map((e) => e.id));
    for (const ref of refs) {
      if (ref.cleanedUp !== 'removed' || kept.has(ref.id)) continue;
      try {
        await reddit.approveComment(ref.id);
        this.log(`post ${postId}: put ${ref.id} back, it's no longer in the combined sticky`);
      } catch (error) {
        this.log(`post ${postId}: couldn't put ${ref.id} back: ${String(error)}`);
      }
    }

    // 5. Bring the combined comment in line.
    if (entries.length === 0) {
      if (!current) return outcome('not-enough', 'Nothing to merge yet.');
      await reddit.deleteComment(current.id);
      return outcome('cleared', 'Nothing is left to merge, so the combined sticky was deleted.');
    }
    if (!current && entries.length < settings.minPins && !opts.ignoreMinPins) {
      return outcome('not-enough', `Found ${plural(entries.length, 'comment')} to merge; the combined sticky starts at ${settings.minPins}.`);
    }

    const render = () => renderMerged(entries, settings, this.d.subredditName);
    let status: OutcomeStatus = 'unchanged';
    if (!current) {
      const created = await reddit.submitComment(postId, render());
      await reddit.stickyComment(created.id);
      current = { ...created, stickied: true };
      status = 'created';
    } else {
      const body = render();
      if (comparable(current.body) !== comparable(body)) {
        await reddit.editComment(current.id, body);
        current = { ...current, body };
        status = 'updated';
      }
      // Re-pin only when a merged comment took the pin (or a mod asked), so a mod who
      // unpins the combined comment by hand isn't overridden by an edit or removal.
      if (!current.stickied && (opts.force || pinHeld)) {
        // Loop protection. The pin made when the comment was created isn't a re-pin.
        const recent = ownLog.filter((e) => e.commentId === current!.id && now - e.at < HOUR_MS);
        const repins = countPins(recent) - (now - current.createdAt < HOUR_MS ? 1 : 0);
        if (repins >= settings.maxRepinsPerHour) {
          this.log(`post ${postId}: re-pin limit hit, holding off`);
          return outcome(
            'paused',
            `Another account keeps re-pinning its own comment here. This app already re-pinned ${plural(settings.maxRepinsPerHour, 'time')} in the last hour, so it is holding off.`,
          );
        }
        await reddit.stickyComment(current.id);
        current = { ...current, stickied: true };
        if (status === 'unchanged') status = 'repinned';
      }
    }

    // 6. Clean up originals, but only while the combined comment is pinned. A removal is
    // written into the markers before it happens: if this run died in between, the next
    // one would otherwise take the original for removed by someone else and drop it.
    const targets = current.stickied ? this.cleanupTargets(entries, settings) : [];
    if (targets.length > 0) {
      const save = async () => {
        const body = render();
        if (comparable(body) === comparable(current!.body)) return;
        await reddit.editComment(current!.id, body);
        current = { ...current!, body };
      };
      if (settings.cleanupAction !== 'undistinguish') {
        for (const pin of targets) pin.cleanedUp = 'removed';
        await save();
      }
      for (const pin of targets) pin.cleanedUp = await this.cleanOne(pin.id, settings.cleanupAction);
      await save();
    }

    const n = plural(entries.length, 'comment');
    const messages: Record<string, string> = {
      created: `Combined ${n} into one sticky.`,
      updated: `Updated the combined sticky (${n}).`,
      repinned: `Re-pinned the combined sticky (${n}).`,
      unchanged: `The combined sticky is already up to date (${n}).`,
    };
    this.log(`post ${postId}: ${status} with ${n}`);
    return outcome(status, messages[status] ?? status);
  }

  /**
   * Finds this app's combined comment in the post: its recent comments, the
   * comments it pinned (from the mod log), and failing both, the thread itself.
   * The first two only reach so far back (50 comments, 1,000 log entries), so
   * without the third an older post's combined comment would be forgotten.
   * Extra copies are deleted; they're the app's own comments.
   */
  private async findCombined(
    postId: string,
    ownLog: PinLogEntry[],
    app: string,
    thread: () => Promise<CommentSnapshot[]>,
  ): Promise<{ ok: true; current?: CommentSnapshot } | { ok: false; error: string }> {
    const byId = new Map<string, CommentSnapshot>();
    for (const c of await this.d.reddit.getOwnComments(postId)) byId.set(c.id, c);
    for (const id of new Set(ownLog.map((e) => e.commentId))) {
      if (byId.has(id)) continue;
      const lookup = await this.d.reddit.getComment(id);
      if (!lookup.ok) {
        if (lookup.gone) continue;
        return { ok: false, error: `Couldn't check the combined sticky ${id} (${lookup.error}); will retry on the next change.` };
      }
      byId.set(id, lookup.comment);
    }
    const isMine = (c: CommentSnapshot) => !c.deleted && c.postId === postId && lower(c.authorName) === app && hasMarker(c.body);
    let mine = [...byId.values()].filter(isMine);
    if (mine.length === 0) mine = (await thread()).filter(isMine);
    mine.sort((a, b) => Number(a.removed) - Number(b.removed) || Number(b.stickied) - Number(a.stickied) || b.createdAt - a.createdAt);
    const [current, ...extras] = mine;
    for (const extra of extras) {
      this.log(`post ${postId}: deleting duplicate combined sticky ${extra.id}`);
      await this.d.reddit.deleteComment(extra.id);
    }
    return { ok: true, current };
  }

  /** The originals clean-up applies to, per the settings. */
  private cleanupTargets(entries: PinEntry[], settings: MergerSettings): PinEntry[] {
    if (settings.cleanupAction === 'none') return [];
    return entries.filter(
      (pin) =>
        !pin.cleanedUp &&
        !pin.manual &&
        !(settings.cleanupScope === 'bots' && pin.authorKind === 'mod') &&
        !settings.cleanupExempt.has(lower(pin.authorName)),
    );
  }

  private async cleanOne(commentId: string, action: CleanupAction): Promise<CleanupResult> {
    if (action === 'undistinguish' || action === 'undistinguish_or_remove') {
      try {
        await this.d.reddit.undistinguishComment(commentId);
        return 'undistinguished';
      } catch (error) {
        this.log(`un-distinguish ${commentId} not allowed: ${String(error)}`);
        if (action === 'undistinguish') return 'failed';
      }
    }
    try {
      await this.d.reddit.removeComment(commentId);
      return 'removed';
    } catch (error) {
      this.log(`remove ${commentId} failed: ${String(error)}`);
      return 'failed';
    }
  }

  // ---------------------------------------------------------------- helpers

  private async classify(authorName: string, settings: MergerSettings): Promise<AuthorKind> {
    const name = lower(authorName);
    if (name === 'automoderator') return 'automod';
    if (settings.botAccounts.has(name) || (await this.d.kv.hGet(keys.appUsers, name))) return 'app';
    return 'mod';
  }

  /** Whether this account's top-level comments get merged without being pinned. */
  private async mergesUnpinned(authorName: string, settings: MergerSettings): Promise<boolean> {
    if (!settings.botComments || !authorName || settings.ignoredUsers.has(lower(authorName))) return false;
    if (await this.isSelf(authorName)) return false;
    const kind = await this.classify(authorName, settings);
    return kind !== 'mod' && settings.includeSources.has(kind);
  }

  private async pendingEvents(postId: string): Promise<string[]> {
    return Object.keys((await this.d.kv.hGetAll(keys.pending(postId))) ?? {});
  }

  /**
   * Takes the post's lock if it's free. Setting a key only if it doesn't exist
   * is atomic, and the key expires by itself, so a run that died never has to be
   * "taken over" (which two runs could do at once). Reading the key back says
   * who holds it, whatever the client returns for a refused set.
   */
  private async tryLock(postId: string): Promise<boolean> {
    const { kv } = this.d;
    await kv.set(keys.lock(postId), this.#token, { nx: true, expiration: new Date(this.now() + LOCK_TTL_MS) });
    return (await kv.get(keys.lock(postId))) === this.#token;
  }

  /** Releases the lock only if this run still holds it. */
  private async unlock(postId: string): Promise<void> {
    if ((await this.d.kv.get(keys.lock(postId))) === this.#token) await this.d.kv.del(keys.lock(postId));
  }

  /** For mod actions, which must not be dropped: waits a while for the lock. */
  private async waitForLock(postId: string): Promise<boolean> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let i = 0; i < LOCK_WAIT_TRIES; i++) {
      if (await this.tryLock(postId)) return true;
      await sleep(LOCK_WAIT_MS);
    }
    return false;
  }

  private async appUsername(): Promise<string> {
    this.#appUser ??= lower(await this.d.reddit.getAppUsername());
    return this.#appUser;
  }

  private async isSelf(name: string | undefined): Promise<boolean> {
    return !!name && lower(name) === (await this.appUsername());
  }

  /** Never merge our own comment or anything that is itself a merge. */
  private async isOwn(c: CommentSnapshot): Promise<boolean> {
    return hasMarker(c.body) || lower(c.authorName) === (await this.appUsername());
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private log(message: string): void {
    this.d.log?.(message);
  }
}
