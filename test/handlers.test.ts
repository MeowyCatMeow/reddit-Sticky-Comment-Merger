import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StickyMerger } from '../src/server/core/engine';
import { keys } from '../src/server/core/engine';
import { APP, POST, setup } from './fakes';

// The handlers import the Devvit runtime; swap it for the in-memory fakes.
const h = vi.hoisted(() => ({ engine: undefined as undefined | (() => StickyMerger) }));
vi.mock('@devvit/web/server', () => ({ context: { username: 'HumanMod' } }));
vi.mock('../src/server/devvit', () => ({
  createEngine: () => h.engine!(),
  isModerator: async () => false,
  toT1: (id: string) => (id.startsWith('t1_') ? id : `t1_${id}`),
  toT3: (id: string) => (id.startsWith('t3_') ? id : `t3_${id}`),
}));
const { onCommentCreate, onCommentUpdate, onModAction } = await import('../src/server/handlers');

const app = (name: string, accountType: unknown = 3) => ({ name, id: 't2_x', accountType });
const human = (name: string) => ({ name, id: 't2_y', accountType: 1 });
const req = (body: Record<string, unknown>) => body as never;

let t: ReturnType<typeof setup>;
const knownApps = async () => Object.keys(await t.kv.hGetAll(keys.appUsers)).sort();

beforeEach(() => {
  t = setup({ botComments: true });
  h.engine = t.engine;
});

describe('learning which accounts are apps', () => {
  it('learns from any mod action, not just pins', async () => {
    await onModAction(req({ action: 'editflair', moderator: app('flair-app'), targetPost: { id: POST } }));
    await onModAction(req({ action: 'removelink', moderator: app('spam-app', 'ACCOUNT_TYPE_APP'), targetPost: { id: POST } }));
    await onModAction(req({ action: 'removelink', moderator: human('HumanMod'), targetPost: { id: POST } }));
    expect(await knownApps()).toEqual(['flair-app', 'spam-app']);
  });

  it('learns from replies and edits too', async () => {
    t.reddit.add('t1_r', 'reply-app', 'Thanks!', { parentId: 't1_a' });
    await onCommentCreate(req({ comment: { id: 't1_r', postId: POST, parentId: 't1_a' }, author: app('reply-app') }));
    t.reddit.add('t1_e', 'someone', 'hi');
    await onCommentUpdate(req({ comment: { id: 't1_e', postId: POST, parentId: POST }, author: app('edit-app') }));
    expect(await knownApps()).toEqual(['edit-app', 'reply-app']);
  });

  it('never lists this app itself', async () => {
    await onModAction(req({ action: 'sticky', moderator: app(APP), targetPost: { id: POST } }));
    expect(await knownApps()).toEqual([]);
  });

  it('an app learned from a mod action has its earlier comment found later', async () => {
    t.reddit.add('t1_old', 'flair-app', 'Your post flair is **Question**.');
    await onModAction(req({ action: 'editflair', moderator: app('flair-app'), targetPost: { id: POST } }));
    t.reddit.add('t1_p', 'HumanMod', 'Thread locked in 24h.');
    await t.pinBy('t1_p', 'HumanMod');
    expect(t.reddit.merged().body).toContain('post flair');
  });
});

describe('edited comments', () => {
  it('passes on an edited reply, which only counts if a mod added it', async () => {
    t.reddit.add('t1_a', 'AutoModerator', 'Please read the rules before commenting.');
    t.reddit.pin('t1_a', 'AutoModerator');
    t.reddit.add('t1_u', 'HelpfulUser', 'Great summary of the event', { parentId: 't1_a' });
    t.reddit.add('t1_v', 'someone', 'unrelated reply', { parentId: 't1_a' });
    await t.engine().include('t1_u');
    const lookups = t.reddit.count('get');

    t.reddit.comments.get('t1_u')!.body = 'Great summary, now with sources';
    await onCommentUpdate(req({ comment: { id: 't1_u', postId: POST, parentId: 't1_a' }, author: human('HelpfulUser') }));
    expect(t.reddit.merged().body).toContain('now with sources');

    // An ordinary reply costs one Redis read and no Reddit calls.
    const before = t.reddit.count('get');
    await onCommentUpdate(req({ comment: { id: 't1_v', postId: POST, parentId: 't1_a' }, author: human('someone') }));
    expect(t.reddit.count('get')).toBe(before);
    expect(before).toBeGreaterThan(lookups);
  });
});

describe('new comments', () => {
  it('merges a top-level app comment through the trigger', async () => {
    t.reddit.add('t1_a', 'AutoModerator', 'Please read the rules before commenting.');
    t.reddit.pin('t1_a', 'AutoModerator');
    t.reddit.add('t1_c', 'welcome-app', 'Welcome! Please read the wiki before posting.');
    await onCommentCreate(req({ comment: { id: 't1_c', postId: POST, parentId: POST }, author: app('welcome-app') }));
    const body = t.reddit.merged().body;
    expect(body).toContain('read the rules');
    expect(body).toContain('read the wiki');
  });

  it("ignores people's comments without touching Reddit", async () => {
    t.reddit.add('t1_u', 'someone', 'First!');
    await onCommentCreate(req({ comment: { id: 't1_u', postId: POST, parentId: POST }, author: human('someone') }));
    expect(t.reddit.calls).toEqual([]);
    expect(t.reddit.appComments()).toHaveLength(0);
  });
});
