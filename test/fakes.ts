import { StickyMerger } from '../src/server/core/engine';
import { DEFAULT_SETTINGS } from '../src/server/core/settings';
import type {
  CommentLookup,
  CommentSnapshot,
  KVPort,
  MergerSettings,
  PinLogEntry,
  RedditPort,
} from '../src/server/core/types';

export const POST = 't3_post1';
export const APP = 'sticky-merger';

/**
 * Behaves like Reddit where it matters: one sticky per thread, every pin is
 * written to the mod log (as both "distinguish" and "sticky"), and only an
 * author can un-distinguish their comment.
 */
export class FakeReddit implements RedditPort {
  comments = new Map<string, CommentSnapshot>();
  modLog: PinLogEntry[] = [];
  /** While true, new mod-log entries are written but not visible yet. */
  logLag = false;
  private hiddenLog: PinLogEntry[] = [];
  calls: string[] = [];
  failGet = new Set<string>();
  /** False = the app has posted 50+ newer comments, so its recent comments no longer show this post's. */
  ownCommentsReachable = true;
  private seq = 0;

  constructor(private readonly now: () => number) {}

  add(id: string, authorName: string, body: string, extra: Partial<CommentSnapshot> = {}): CommentSnapshot {
    const c: CommentSnapshot = {
      id,
      postId: POST,
      parentId: POST,
      authorName,
      body,
      permalink: `/r/test/comments/post1/_/${id.slice(3)}/`,
      stickied: false,
      distinguished: false,
      removed: false,
      deleted: false,
      createdAt: this.now() - 1000 + this.seq++,
      ...extra,
    };
    this.comments.set(id, c);
    return c;
  }

  /** `actor` pins comment `id`: unpins whatever was pinned and writes the mod log. */
  pin(id: string, actor: string): void {
    const target = this.comments.get(id)!;
    for (const c of this.comments.values()) if (c.postId === target.postId) c.stickied = false;
    target.stickied = true;
    target.distinguished = true;
    const at = this.now();
    const entries: PinLogEntry[] = [
      { commentId: id, actorName: actor, at, type: 'distinguish' },
      { commentId: id, actorName: actor, at, type: 'sticky' },
    ];
    (this.logLag ? this.hiddenLog : this.modLog).push(...entries);
  }

  /** `actor` distinguishes comment `id` as a mod without pinning it. */
  distinguish(id: string, actor: string): void {
    this.comments.get(id)!.distinguished = true;
    this.modLog.push({ commentId: id, actorName: actor, at: this.now(), type: 'distinguish' });
  }

  flushLog(): void {
    this.modLog.push(...this.hiddenLog);
    this.hiddenLog = [];
    this.logLag = false;
  }

  appComments(): CommentSnapshot[] {
    return [...this.comments.values()].filter((c) => c.authorName === APP && !c.deleted);
  }

  merged(): CommentSnapshot {
    const own = this.appComments();
    if (own.length !== 1) throw new Error(`expected exactly one combined comment, found ${own.length}`);
    return own[0]!;
  }

  count(prefix: string): number {
    return this.calls.filter((entry) => entry.startsWith(prefix)).length;
  }

  async getComment(id: string): Promise<CommentLookup> {
    this.calls.push(`get ${id}`);
    if (this.failGet.has(id)) return { ok: false, error: 'HTTP 503' };
    const c = this.comments.get(id);
    return c ? { ok: true, comment: { ...c } } : { ok: false, error: 'not found', gone: true };
  }

  async getPinLog(postId: string): Promise<PinLogEntry[]> {
    this.calls.push('log');
    return this.modLog.filter((e) => this.comments.get(e.commentId)?.postId === postId).map((e) => ({ ...e }));
  }

  async getOwnComments(postId: string): Promise<CommentSnapshot[]> {
    if (!this.ownCommentsReachable) return [];
    return [...this.comments.values()].filter((c) => c.postId === postId && c.authorName === APP).map((c) => ({ ...c }));
  }

  async getTopLevelComments(postId: string, limit: number): Promise<CommentSnapshot[]> {
    this.calls.push('list');
    return [...this.comments.values()]
      .filter((c) => c.postId === postId && c.parentId === postId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit)
      .map((c) => ({ ...c }));
  }

  async submitComment(postId: string, text: string): Promise<CommentSnapshot> {
    const c = this.add(`t1_m${++this.seq}`, APP, text, { postId, parentId: postId, createdAt: this.now() });
    this.calls.push(`submit ${c.id}`);
    return { ...c };
  }

  async editComment(id: string, text: string): Promise<void> {
    this.comments.get(id)!.body = text;
    this.calls.push(`edit ${id}`);
  }

  async stickyComment(id: string): Promise<void> {
    this.pin(id, APP);
    this.calls.push(`sticky ${id}`);
  }

  async undistinguishComment(id: string): Promise<void> {
    const c = this.comments.get(id)!;
    if (c.authorName !== APP) throw new Error('403: only the author can change distinguish');
    c.distinguished = false;
    c.stickied = false;
    this.calls.push(`undistinguish ${id}`);
  }

  async removeComment(id: string): Promise<void> {
    this.comments.get(id)!.removed = true;
    this.calls.push(`remove ${id}`);
  }

  async approveComment(id: string): Promise<void> {
    this.comments.get(id)!.removed = false;
    this.calls.push(`approve ${id}`);
  }

  async deleteComment(id: string): Promise<void> {
    const c = this.comments.get(id)!;
    c.deleted = true;
    c.stickied = false;
    c.body = '[deleted]';
    c.authorName = '[deleted]';
    this.calls.push(`delete ${id}`);
  }

  async getAppUsername(): Promise<string> {
    return APP;
  }
}

export class FakeKV implements KVPort {
  strings = new Map<string, string>();
  private expires = new Map<string, number>();

  constructor(private readonly now: () => number = () => 0) {}

  /** Drops a string key whose expiry has passed, like Redis does. */
  private live(key: string): void {
    const at = this.expires.get(key);
    if (at !== undefined && this.now() >= at) {
      this.strings.delete(key);
      this.expires.delete(key);
    }
  }
  hashes = new Map<string, Map<string, string>>();

  private hash(key: string): Map<string, string> {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    return h;
  }
  async get(key: string) {
    this.live(key);
    return this.strings.get(key);
  }
  async set(key: string, value: string, options?: { nx?: boolean; expiration?: Date }) {
    this.live(key);
    if (options?.nx && this.strings.has(key)) return '';
    this.strings.set(key, value);
    if (options?.expiration) this.expires.set(key, options.expiration.getTime());
    else this.expires.delete(key);
    return 'OK';
  }
  async del(...keys: string[]) {
    for (const key of keys) {
      this.strings.delete(key);
      this.hashes.delete(key);
    }
  }
  async expire() {}
  async hGet(key: string, field: string) {
    return this.hashes.get(key)?.get(field);
  }
  async hSet(key: string, values: Record<string, string>) {
    const h = this.hash(key);
    for (const [k, v] of Object.entries(values)) h.set(k, v);
    return Object.keys(values).length;
  }
  async hSetNX(key: string, field: string, value: string) {
    const h = this.hash(key);
    if (h.has(field)) return 0;
    h.set(field, value);
    return 1;
  }
  async hGetAll(key: string) {
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }
  async hDel(key: string, fields: string[]) {
    for (const f of fields) this.hashes.get(key)?.delete(f);
  }
  /** Every non-empty key, to check what the app keeps. */
  usedKeys(): string[] {
    for (const key of [...this.strings.keys()]) this.live(key);
    return [...this.strings.keys(), ...[...this.hashes].filter(([, h]) => h.size > 0).map(([k]) => k)].sort();
  }
}

export function setup(overrides: Partial<MergerSettings> = {}) {
  const clock = { now: 5_000_000 };
  const reddit = new FakeReddit(() => clock.now);
  const kv = new FakeKV(() => clock.now);
  const settings: MergerSettings = { ...DEFAULT_SETTINGS, ...overrides };
  const logs: string[] = [];
  const engine = () =>
    new StickyMerger({
      reddit,
      kv,
      loadSettings: async () => settings,
      subredditName: 'test',
      now: () => clock.now,
      sleep: async () => {},
      log: (m) => logs.push(m),
    });
  /** `actor` pins comment `id`, then the mod-action event for it is delivered. */
  const pinBy = async (id: string, actor: string) => {
    clock.now += 60_000;
    reddit.pin(id, actor);
    return engine().onPinSignal({ postId: POST, commentId: id, actorName: actor });
  };
  /** `author` posts a top-level comment, then the comment-create event for it is delivered. */
  const postBy = async (id: string, author: string, body: string, isApp = true) => {
    clock.now += 60_000;
    reddit.add(id, author, body, { createdAt: clock.now });
    return engine().onBotComment({ postId: POST, commentId: id, authorName: author, isApp });
  };
  return { reddit, kv, settings, clock, logs, engine, pinBy, postBy };
}

export const AUTOMOD_FOOTER =
  '*I am a bot, and this action was performed automatically. Please [contact the moderators of this subreddit](/message/compose/?to=/r/test) if you have any questions or concerns.*';
