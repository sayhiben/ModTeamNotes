# Flair and Comment

A Devvit mod tool for applying a post flair and maintaining one pinned, top-level Markdown comment per post. Each subreddit manages its own list of named pairs. The installed app account writes and edits the comment.

Configuring and applying pairs requires both **Flair** and **Posts & Comments** moderator permissions, or **Everything**.

## Manage saved pairs

Open the subreddit's menu and choose the action you need.

- **Add flair and comment pair** opens a blank editor. Give the pair a distinct name, choose a post flair, enter the Markdown comment, and select **Save pair**. Multiple pairs can use the same flair.
- **Edit flair and comment pair** lets you choose a saved name and select **Open editor**. If there’s only one pair, its editor opens directly. Change the name, flair, or Markdown and select **Save changes**. The next application uses the updated pair.
- **Delete flair and comment pair** opens a list with no selection. Choose the pair by name and select **Delete pair** to remove it from the Apply menu, or **Cancel** to keep it.

## Apply a pair

Open the post's menu, select **Apply flair and comment**, choose the pair by name, and select **Apply**. The first application pins a comment from the app account. Applying a different pair edits that comment in place, preserving its link and replies. Reapplying identical Markdown skips the edit. If the app comment was unpinned, the action pins it again.

The app can adopt one of its existing top-level comments, including a reply created by an earlier version. If its comment was deleted or removed, the next application can create a replacement. When another account already has a pinned comment, the moderator sees a notice before the flair changes. If Reddit times out during creation, a retry checks the thread for the submitted comment before attempting a replacement.

On a large thread, the app may show how many comments remain to check. Reopen **Apply flair and comment** to continue from the saved position. The app applies the selected pair once discovery finishes. If Reddit explicitly rejects a comment, you can correct the pair and retry immediately.

## Development

Use Node.js 24.18 or later in the 24.x series. The Devvit CLI, SDK, and build plugin are pinned to `0.15.6`.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The local test suite runs with simulated Reddit and Redis responses. The production server bundle is written to `dist/server/index.cjs`.

For the first Reddit playtest, register the configured app name `flair-and-comment` with `npx devvit init --force` from this directory. Once registered, run `npm run dev -- r/your_test_subreddit` to playtest in a community you moderate. [Devvit CLI guide](https://developers.reddit.com/docs/guides/tools/devvit_cli)
