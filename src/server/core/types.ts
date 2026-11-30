/**
 * Platform-independent types for the merge engine. Nothing in src/server/core
 * imports @devvit/*, so the engine can be unit-tested with in-memory fakes.
 *
 * The app keeps no pin history of its own. Each merge rebuilds it from:
 *  1. the subreddit's moderation log (`sticky` / `distinguish` entries for the post),
 *  2. invisible markers in the app's own combined comment, listing what it merged
 *     (so nothing is lost once old entries age out of the mod log),
 *  3. the comment that triggered the event, if it's pinned right now.
 */

/** Who wrote a pinned comment. Only mods and apps can pin, so there's no "user" kind. */
export type AuthorKind = 'automod' | 'app' | 'mod';

/** What the app did to an original after merging it. Recorded in the combined comment's markers. */
export type CleanupResult = 'undistinguished' | 'removed' | 'failed';

/** A mod-log entry about a comment in the post. */
export type PinLogEntry = {
  commentId: string;
  /** The account that performed the action. */
  actorName: string;
  at: number;
  type: 'sticky' | 'distinguish';
};

/** An entry listed in the combined comment's markers. */
export type MergedRef = {
  id: string;
  cleanedUp?: CleanupResult;
  /** Added by a mod through the menu rather than by being pinned. */
  manual?: boolean;
  /** Merged as an unpinned bot comment; dropped again if that option is turned off. */
  bot?: boolean;
};

/** One comment going into the combined sticky, built fresh on every merge. */
export type PinEntry = {
  id: string;
  authorName: string;
  authorKind: AuthorKind;
  /** Sort key: first time the mod log shows it pinned, or its creation time. */
  pinnedAt: number;
  body: string;
  permalink: string;
  cleanedUp?: CleanupResult;
  manual?: boolean;
  bot?: boolean;
};

/** The subset of a Reddit comment the engine needs. */
export type CommentSnapshot = {
  id: string;
  postId: string;
  parentId: string;
  authorName: string;
  body: string;
  permalink: string;
  stickied: boolean;
  distinguished: boolean;
  removed: boolean;
  deleted: boolean;
  createdAt: number;
};

/**
 * `ok: false` means the fetch failed. The engine treats that as "unknown", not
 * "deleted", so a flaky API call can never drop a pin or cause a duplicate merge.
 * `gone` is the exception: Reddit says the comment doesn't exist any more.
 */
export type CommentLookup = { ok: true; comment: CommentSnapshot } | { ok: false; error: string; gone?: boolean };

export interface RedditPort {
  getComment(id: string): Promise<CommentLookup>;
  /** Mod-log `sticky` and `distinguish` entries targeting comments in this post (any order). */
  getPinLog(postId: string): Promise<PinLogEntry[]>;
  /** The app account's own recent comments in this post (covers mod-log delay). */
  getOwnComments(postId: string): Promise<CommentSnapshot[]>;
  /** Top-level comments, oldest first (bots usually comment right after a post goes up). */
  getTopLevelComments(postId: string, limit: number): Promise<CommentSnapshot[]>;
  /** Creates a top-level comment as the app account. */
  submitComment(postId: string, text: string): Promise<CommentSnapshot>;
  editComment(id: string, text: string): Promise<void>;
  /** Distinguish as moderator and pin to the top of the thread. */
  stickyComment(id: string): Promise<void>;
  undistinguishComment(id: string): Promise<void>;
  removeComment(id: string): Promise<void>;
  /** Puts a comment this app removed back on show. */
  approveComment(id: string): Promise<void>;
  deleteComment(id: string): Promise<void>;
  getAppUsername(): Promise<string>;
}

/**
 * Structural subset of the Devvit Redis client, so `redis` can be passed straight in.
 * Only used for a short-lived lock, events waiting for it, mod-menu choices, which accounts
 * are apps, and whether Reddit logs comment pins as "sticky".
 */
export interface KVPort {
  get(key: string): Promise<string | undefined>;
  /** With `nx` the key is only set if it doesn't exist yet. */
  set(key: string, value: string, options?: { nx?: boolean; expiration?: Date }): Promise<unknown>;
  del(...keys: string[]): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  hGet(key: string, field: string): Promise<string | undefined>;
  hSet(key: string, fieldValues: { [field: string]: string }): Promise<unknown>;
  hSetNX(key: string, field: string, value: string): Promise<unknown>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hDel(key: string, fields: string[]): Promise<unknown>;
}

export type Order = 'oldest' | 'newest';
export type CleanupAction = 'none' | 'undistinguish' | 'undistinguish_or_remove' | 'remove';
export type CleanupScope = 'bots' | 'all';
export type Backfill = 'log' | 'distinguished';

export type MergerSettings = {
  includeSources: ReadonlySet<AuthorKind>;
  /** Lower-cased usernames. */
  ignoredUsers: ReadonlySet<string>;
  minPins: number;
  backfill: Backfill;
  /** Also merge top-level comments from AutoModerator and apps that nobody pinned. */
  botComments: boolean;
  /** Lower-cased usernames of non-Devvit bots, treated as apps. */
  botAccounts: ReadonlySet<string>;
  header: string;
  footer: string;
  order: Order;
  showAttribution: boolean;
  stripBotFooters: boolean;
  cleanupAction: CleanupAction;
  cleanupScope: CleanupScope;
  /** Lower-cased usernames. */
  cleanupExempt: ReadonlySet<string>;
  maxRepinsPerHour: number;
};

export type OutcomeStatus =
  | 'created'
  | 'updated'
  | 'repinned'
  | 'unchanged'
  | 'not-enough'
  | 'ignored'
  | 'queued'
  | 'paused'
  | 'disabled'
  | 'cleared'
  | 'error';

export type Outcome = { status: OutcomeStatus; message: string };
