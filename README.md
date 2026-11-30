# Sticky Comment Merger

Reddit allows only one pinned comment per thread. When AutoModerator pins a rules reminder and then another bot pins its own notice, the first one disappears. Sticky Comment Merger combines every pinned comment in a thread into **one pinned comment**, so nothing gets lost.

It works with pins from moderators, AutoModerator and other apps. As an option, it can also merge comments that mod apps post without pinning them (see **Also merge bot comments that weren't pinned** under Settings).

There's nothing to set up: it starts with the next pin after you install it.

## What it looks like

```
📌 Pinned messages for this thread
──────────────
AutoModerator · original comment
Please read the rules before commenting.
──────────────
flair-helper-app · original comment
Your post flair is Question.
──────────────
Reddit only allows one pinned comment, so these were combined. Contact the mods
```

- Once two different comments have been pinned in a thread (or posted by a mod app, with that option on), the app posts the combined comment and pins it.
- New pins are added to the same comment. Edits to the originals show up in it, and deleted ones drop out.
- Names are shown in bold, not as u/ mentions, so nobody gets pinged. "I am a bot" footers are stripped.
- If it gets too long, long parts are shortened with a link to the full comment, and the oldest parts are left out.

## Mod menu

| Menu item | Where | What it does |
|---|---|---|
| Sticky Merger: merge pins now | Post | Rebuilds the combined comment and pins it again. Also turns the app back on for that post. |
| Sticky Merger: stop on this post | Post | Stops updating and re-pinning in this thread. |
| Sticky Merger: add to combined sticky | Comment | Adds any comment, even one that was never pinned. |
| Sticky Merger: leave out of combined sticky | Comment | Keeps a comment out, even if it's pinned again. |

The app also steps back on its own:
- If you **remove** the combined comment, it leaves that post alone.
- If you **unpin** it, it won't pin it back until something new is pinned.
- It never pins over a comment it isn't allowed to merge.

## Settings

**What gets merged**
- **Merge pins made by:** AutoModerator, other apps, moderators. All on by default.
- **Never merge comments from these accounts:** their pins are left alone.
- **Pins needed before merging:** 2 by default, so a lone pin is never touched.
- **Also merge bot comments that weren't pinned:** off by default. Merges top-level comments from AutoModerator and other apps even if nobody pinned them. Don't use it for apps people reply to or vote on, such as polls, or add those apps to "Never merge".
- **Other bot accounts to treat as apps:** for bots that aren't Reddit apps, such as a script running on a mod account. The app recognises another app the first time that app does something in your subreddit after install; to include one before then, add it here too.
- **When a mod runs "merge pins now", also pick up:** optionally every distinguished top-level comment, for old pins your mod log no longer shows.

**Combined sticky:** the header, footer, order, whether to show who wrote each part, and whether to strip "I am a bot" footers.

**Clean up the original comments:** off by default.
- Reddit only lets an account un-distinguish or delete its own comments. For AutoModerator and other apps, the option that works is **Remove**.
- "Bots only" (the default) never touches human moderators' comments. Comments you added through the menu are never cleaned up.
- Clean-up only happens while the combined comment is pinned. If an original later leaves the combined comment, the app approves it again so its text is back in the thread.

**Loop protection:** if another bot keeps re-pinning its own comment, the app gives way after 6 re-pins in an hour and tries again later.

## Good to know

- The app doesn't store your comments. It reads pins from your mod log and the thread each time.
- Until the app has seen a pin in your mod log, it may treat a comment a mod only distinguished as a pin. Use "leave out" if that happens.
