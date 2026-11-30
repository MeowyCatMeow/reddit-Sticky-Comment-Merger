import { context } from '@devvit/web/server';
import type {
  MenuItemRequest,
  OnCommentCreateRequest,
  OnCommentDeleteRequest,
  OnCommentUpdateRequest,
  OnModActionRequest,
  UiResponse,
  UserV2,
} from '@devvit/web/shared';
import type { Outcome } from './core/types';
import { createEngine, isModerator, toT1, toT3 } from './devvit';

/** Mod-log action names. Comment pins show up as "sticky" and/or "distinguish". */
const PIN_ACTIONS = new Set(['sticky', 'distinguish']);
const CHANGE_ACTIONS = new Set(['removecomment', 'spamcomment', 'approvecomment']);

/** ACCOUNT_TYPE_APP is 3; JSON payloads may carry the enum as a number or its name. */
function isAppAccount(user: UserV2 | undefined): boolean {
  const type = user?.accountType as unknown;
  return type === 3 || type === 'ACCOUNT_TYPE_APP';
}

const isTopLevel = (parentId: string | undefined) => !!parentId && parentId.startsWith('t3_');

function report(where: string, result: Outcome): void {
  if (result.status !== 'ignored') console.log(`[sticky-merger] ${where}: ${result.status}: ${result.message}`);
}

/**
 * Event payloads are the only place Devvit says an account is an app (there's
 * no installed-apps API, and user lookups don't say). So every event an app
 * causes is used to learn it: any mod action, any comment including replies,
 * edits and deletions.
 */
async function learnApp(user: UserV2 | undefined): Promise<void> {
  if (user?.name && isAppAccount(user)) await createEngine().rememberAppAccount(user.name);
}

// ------------------------------------------------------------------ triggers

/**
 * Pins by mods, AutoModerator and apps all land in the mod log, which fires
 * this trigger. Removals and approvals of pinned comments come through here too.
 */
export async function onModAction(req: OnModActionRequest): Promise<void> {
  await learnApp(req.moderator); // before filtering: an app editing flair is still an app
  const action = (req.action ?? '').toLowerCase();
  const target = req.targetComment;
  if (!target?.id || (!PIN_ACTIONS.has(action) && !CHANGE_ACTIONS.has(action))) return;
  const rawPostId = target.postId || req.targetPost?.id;
  if (!rawPostId) return;

  const postId = toT3(rawPostId);
  const commentId = toT1(target.id);
  const actorName = req.moderator?.name;
  const engine = createEngine();
  const result = PIN_ACTIONS.has(action)
    ? await engine.onPinSignal({ postId, commentId, actorName })
    : await engine.onCommentChanged({ postId, commentId, actorName });
  report(`mod action ${action}`, result);
}

/**
 * New top-level comments, for the "also merge bot comments that weren't
 * pinned" option. Replies only teach which accounts are apps.
 */
export async function onCommentCreate(req: OnCommentCreateRequest): Promise<void> {
  const comment = req.comment;
  const authorName = req.author?.name;
  if (!comment?.id || !comment.postId || !authorName) return;
  if (!isTopLevel(comment.parentId)) {
    await learnApp(req.author);
    return;
  }
  report(
    'comment posted',
    await createEngine().onBotComment({
      postId: toT3(comment.postId),
      commentId: toT1(comment.id),
      authorName,
      isApp: isAppAccount(req.author),
    }),
  );
}

/**
 * Keeps the combined comment's copy of an edited pin up to date. A reply can
 * only be in the merge if a mod added it; the engine checks that cheaply, so
 * replies are passed on without being fetched.
 */
export async function onCommentUpdate(req: OnCommentUpdateRequest): Promise<void> {
  await learnApp(req.author);
  const comment = req.comment;
  if (!comment?.id || !comment.postId) return;
  report(
    'comment edited',
    await createEngine().onCommentChanged({
      postId: toT3(comment.postId),
      commentId: toT1(comment.id),
      actorName: req.author?.name,
      pinLike: isTopLevel(comment.parentId) ? undefined : false,
    }),
  );
}

/**
 * Drops a deleted pin from the combined comment. The comment can't be fetched
 * any more, so it counts as a possible pin if it was top-level and a bot or a
 * moderator wrote it. Anything else only matters if a mod added it by hand.
 */
export async function onCommentDelete(req: OnCommentDeleteRequest): Promise<void> {
  await learnApp(req.author);
  if (!req.commentId || !req.postId) return;
  const name = req.author?.name ?? '';
  const pinLike =
    isTopLevel(req.parentId) &&
    (name.toLowerCase() === 'automoderator' || isAppAccount(req.author) || (!!name && (await isModerator(name))));
  report(
    'comment deleted',
    await createEngine().onCommentChanged({
      postId: toT3(req.postId),
      commentId: toT1(req.commentId),
      actorName: name,
      pinLike,
    }),
  );
}

// ------------------------------------------------------------------ menu

const GOOD: ReadonlySet<Outcome['status']> = new Set(['created', 'updated', 'repinned', 'unchanged', 'cleared', 'disabled']);

function toast(result: Outcome): UiResponse {
  return { showToast: { text: result.message, appearance: GOOD.has(result.status) ? 'success' : 'neutral' } };
}

export async function menuMergeNow(req: MenuItemRequest): Promise<UiResponse> {
  return toast(await createEngine().mergeNow(toT3(req.targetId)));
}

export async function menuStop(req: MenuItemRequest): Promise<UiResponse> {
  return toast(await createEngine().stop(toT3(req.targetId), context.username));
}

export async function menuInclude(req: MenuItemRequest): Promise<UiResponse> {
  return toast(await createEngine().include(toT1(req.targetId)));
}

export async function menuExclude(req: MenuItemRequest): Promise<UiResponse> {
  return toast(await createEngine().exclude(toT1(req.targetId)));
}
