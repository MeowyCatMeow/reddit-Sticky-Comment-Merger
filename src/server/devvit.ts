/**
 * Wires the platform-independent engine to the real Devvit clients.
 */
import { context, reddit, redis, settings } from '@devvit/web/server';
import type { Comment } from '@devvit/web/server';
import type { T1, T3 } from '@devvit/web/shared';
import { StickyMerger } from './core/engine';
import { parseSettings } from './core/settings';
import type { CommentSnapshot, PinLogEntry, RedditPort } from './core/types';

/**
 * Mod-log action types read for pin history. Comment pins are logged as
 * "sticky"; "distinguish" is read too in case a pin only shows up as that.
 */
const PIN_LOG_TYPES = ['sticky', 'distinguish'] as const;
/** The mod log has no per-post filter, so cap how far back a scan goes (entries per type). */
const MAX_LOG_SCAN = 1000;
/** How many of the app's own recent comments to check for its combined comment. */
const OWN_COMMENTS_SCAN = 50;

export const toT1 = (id: string): T1 => (id.startsWith('t1_') ? id : `t1_${id}`) as T1;
export const toT3 = (id: string): T3 => (id.startsWith('t3_') ? id : `t3_${id}`) as T3;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const decodeEntities = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function snapshot(c: Comment): CommentSnapshot {
  const authorName = c.authorName ?? '';
  const body = decodeEntities(c.body ?? '');
  return {
    id: c.id,
    postId: c.postId,
    parentId: c.parentId,
    authorName,
    body,
    permalink: c.permalink ?? '',
    stickied: !!c.stickied,
    distinguished: !!c.distinguishedBy,
    removed: !!(c.removed || c.spam) || body === '[removed]',
    deleted: authorName === '[deleted]' || body === '[deleted]',
    createdAt: c.createdAt instanceof Date ? c.createdAt.getTime() : 0,
  };
}

/** The app account is the same for every install, so it's safe to cache per process. */
let cachedAppUsername: string | undefined;

async function appUsername(): Promise<string> {
  if (!cachedAppUsername) {
    try {
      cachedAppUsername = (await reddit.getAppUser())?.username;
    } catch (error) {
      console.warn(`[sticky-merger] getAppUser failed, using app slug: ${errorText(error)}`);
    }
  }
  // The app account is named after the app slug, so that's a safe fallback.
  return cachedAppUsername ?? context.appSlug;
}

function createRedditPort(): RedditPort {
  // Comment objects fetched during this request, so edit/sticky don't re-fetch.
  const cache = new Map<string, Comment>();
  const keep = (c: Comment) => {
    cache.set(c.id, c);
    return snapshot(c);
  };
  const cached = async (id: string) => cache.get(toT1(id)) ?? reddit.getCommentById(toT1(id));

  return {
    async getComment(id) {
      try {
        return { ok: true, comment: keep(await reddit.getCommentById(toT1(id))) };
      } catch (error) {
        // getCommentById throws "not found" when Reddit has no such comment any more.
        return { ok: false, error: errorText(error), gone: /not found/i.test(errorText(error)) };
      }
    },

    async getPinLog(postId) {
      const post = await reddit.getPostById(toT3(postId));
      const since = post.createdAt.getTime() - 60_000;
      const shortId = toT3(postId).slice(3);
      const entries: PinLogEntry[] = [];
      for (const type of PIN_LOG_TYPES) {
        let scanned = 0;
        const listing = reddit.getModerationLog({
          subredditName: context.subredditName,
          type,
          limit: MAX_LOG_SCAN,
          pageSize: 100,
        });
        // Newest first: stop at entries older than the post.
        for await (const action of listing) {
          if (action.createdAt.getTime() < since || ++scanned > MAX_LOG_SCAN) break;
          const target = action.target;
          if (!target?.id?.startsWith('t1_')) continue;
          if (!target.permalink?.includes(`/comments/${shortId}/`)) continue;
          entries.push({ commentId: target.id, actorName: action.moderatorName, at: action.createdAt.getTime(), type });
        }
      }
      return entries;
    },

    async getOwnComments(postId) {
      const comments = await reddit
        .getCommentsByUser({ username: await appUsername(), sort: 'new', limit: OWN_COMMENTS_SCAN, pageSize: OWN_COMMENTS_SCAN })
        .all();
      return comments.filter((c) => c.postId === toT3(postId)).map(keep);
    },

    async getTopLevelComments(postId, limit) {
      const comments = await reddit
        .getComments({ postId: toT3(postId), sort: 'old', limit, pageSize: Math.min(limit, 100), depth: 1 })
        .all();
      return comments.filter((c) => c.parentId.startsWith('t3_')).map(keep);
    },

    async submitComment(postId, text) {
      return keep(await reddit.submitComment({ id: toT3(postId), text, runAs: 'APP' }));
    },
    async editComment(id, text) {
      await (await cached(id)).edit({ text });
    },
    async stickyComment(id) {
      await (await cached(id)).distinguish(true);
    },
    async undistinguishComment(id) {
      await (await cached(id)).undistinguish();
    },
    async removeComment(id) {
      await (await cached(id)).remove(false);
    },
    async approveComment(id) {
      await (await cached(id)).approve();
    },
    async deleteComment(id) {
      await (await cached(id)).delete();
    },
    getAppUsername: appUsername,
  };
}

export async function isModerator(username: string): Promise<boolean> {
  try {
    const mods = await reddit.getModerators({ subredditName: context.subredditName, username }).get(1);
    return mods.length > 0;
  } catch {
    return false;
  }
}

export function createEngine(): StickyMerger {
  const subredditName = context.subredditName;
  return new StickyMerger({
    reddit: createRedditPort(),
    kv: redis,
    loadSettings: async () => parseSettings(await settings.getAll<Record<string, unknown>>()),
    subredditName,
    log: (message) => console.log(`[sticky-merger] r/${subredditName} ${message}`),
  });
}
