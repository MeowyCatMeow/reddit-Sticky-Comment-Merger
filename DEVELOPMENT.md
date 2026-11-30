# Sticky Comment Merger: developer notes

What moderators see is in [README.md](README.md). This file covers how the app works inside, what to check in playtesting, and how to build and test it.

## How it works

The app keeps no pin history of its own. Every time something happens, it rebuilds the list from Reddit:

1. **The moderation log.** Every pin by a mod, AutoModerator or an app is logged. The app reads the subreddit's `sticky` and `distinguish` entries back to when the post was created, and keeps the ones for this post. A `sticky` entry is a pin. A `distinguish` entry only counts as one until the app has seen its first `sticky` entry in the subreddit, because mods distinguish plenty of comments they never pin.
2. **The combined comment itself.** It carries an invisible marker for each comment it merged (`[](#scm/t1_…)`). In a busy subreddit an old post's mod-log entries can fall past the scan limit (1,000 entries per type); the markers keep those pins in the merge anyway. Only the marker block the app writes at the very end is read back: a marker typed into someone's comment is ignored, and copied text is defused so it can't look like one.
3. **The comment the event was about.** It's counted even if the mod log hasn't caught up yet.
4. **Unpinned bot comments**, if that option is on.

Each candidate is then checked against the live comment. Deleted ones are dropped. Ones removed by someone else are dropped until they're approved. Edits show up automatically, because the text is always read fresh.

**What Redis is used for.** No pins or comment text are stored. Redis holds only:
- a lock that stops two events from merging the same post at once, plus the ids of events that arrived while it was held
- the mod-menu choices: stop, leave out, add
- which accounts are Devvit apps (learned from event data; used by the "apps" filter and the "bots only" clean-up scope)
- one flag: that Reddit logs comment pins as `sticky` in this subreddit

### Recognising apps

Devvit gives apps no way to read a subreddit's installed apps, and user lookups don't say whether an account is an app. The only place Devvit marks an app account is event data (`accountType` on a comment author or a mod action's moderator). So the app learns an app from the first thing it does after install: any mod action, any comment including replies, or an edit. The mod log also records app installs, but the format of those entries isn't documented, so the app doesn't use them: a wrong read could make a human mod count as a bot.

Unpinned bot comments leave no mod-log entry. While there's no combined comment yet, they're found in the thread's first 200 top-level comments, oldest first. After that, the markers remember them and new ones arrive through the new-comment trigger.

### Self-loop and duplicate protection

- Events caused by the app itself are ignored, recognised by the acting account and by the marker `[](#sticky-comment-merger)`. Any comment carrying that marker is never merged, even from another account.
- Merges for a post run one at a time. An event that arrives during a merge is remembered, with the comment it was about, and folded into a follow-up pass. The lock expires by itself after a minute if a run dies, and a run only releases a lock it still holds.
- If the text hasn't changed, the comment isn't edited. The same message pinned twice appears once.
- A bot's comment that repeats two or more of the other parts (another bot's merge, or a quote of this one) is left out, so two merging bots can't keep folding each other's comments in. A person's comment is never dropped this way.
- The app finds its own combined comment through its recent comments, its own mod-log entries, and failing both, the thread itself. If there are ever two, it deletes the extra one.
- If an original it already lists fails to load, the app leaves the combined comment as it is rather than drop that part. If Reddit says the comment no longer exists, it's treated as deleted. "Merge pins now" drops anything that still won't load.
- Loop protection counts the app's own re-pins in the mod log. The pin made on creation doesn't count. Clean-up is skipped while it holds off.

### Clean-up

What was done to each original is recorded in its marker, so each one is cleaned up at most once. A removal is written to the marker before it happens, so if a run dies in between, the next one still knows the app removed it. If a removed original later leaves the merge, the app approves it. The only comments the app ever deletes are its own: duplicate combined comments, and the combined comment once nothing is left to merge.

## Check during playtesting

- **Which mod-log types Reddit uses for comment pins.** Pin a comment, then check the log. If a `sticky` entry appears for it, the app stops treating distinguished-only comments as pins from then on. If Reddit only ever logs `distinguish`, every distinguished top-level comment keeps counting as a pin.
- **Cost on busy subreddits.** The mod log can't be filtered by post, so each merge scans the subreddit's recent pin entries, up to 1,000 per type, newest first. It stops at the post's creation time, so new posts are cheap. While a post has no combined comment, each merge also reads the first 200 top-level comments once.
- **"Remove" clean-up.** This relies on the app, as a moderator, still being able to read a removed comment's text. If Reddit returns `[removed]` instead, that part is dropped from the combined comment.
- **Unpinned bot comments.** Check that the new-comment event reports another app's account type, by having a test app post a comment. The new-comment trigger fires for every comment in the subreddit, even with the option off. Replies return straight away, and a top-level comment costs one settings read.

## Setup

Requires Node.js 22+ and a Reddit account that moderates a test subreddit.

```powershell
npm install
```

```powershell
npm run login
```

Playtest on r/sticky_comment_me_dev (or any test subreddit you moderate with fewer than 200 members). It rebuilds, reinstalls and streams logs on every save:

```powershell
npx devvit playtest
```

When it works, upload a version and install it on your real subreddit:

```powershell
npm run deploy
```

```powershell
npx devvit install YourSubreddit
```

The app is registered on Reddit as `sticky-comment-merge` (the `name` in `devvit.json`), which is also the name of its Reddit account, u/sticky-comment-merge. Its playtest subreddit is r/sticky_comment_me_dev (`dev.subreddit` in `devvit.json`). App page: https://developers.reddit.com/apps/sticky-comment-merge

**Try it:** with the app installed, pin a comment as a mod (or let AutoModerator pin one with `comment_stickied: true`), then pin a second one. The app posts the combined comment and pins it. Logs: `npm run logs`.

## Development

```powershell
npm run check
```

That runs the type-check, the unit tests, and the build. The tests drive the merge engine, and the event handlers that feed it, against an in-memory Reddit with a mod log. Like the real one, it allows one pin per thread and only lets authors un-distinguish.

| Path | What's in it |
|---|---|
| `devvit.json` | Triggers, menu items, settings |
| `src/server/index.ts` | HTTP routes for every endpoint in `devvit.json` |
| `src/server/handlers.ts` | Turns Devvit events into engine calls |
| `src/server/devvit.ts` | Adapters: mod-log reader, Reddit, Redis and settings clients |
| `src/server/core/` | The engine: rebuilding the pin list, merge, rendering and markers, settings. No Devvit imports, so it's unit-testable |
| `test/` | Unit tests and the in-memory fakes. `review-fixes.test.ts` covers each fix from the code review |

Built on Devvit Web 0.15.6 (`@devvit/web`, `@devvit/start` Vite plugin).
