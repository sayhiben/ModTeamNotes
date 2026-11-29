# Flair and Comment

A Devvit mod tool for applying a post flair and maintaining one pinned, top-level Markdown comment per post. Each subreddit manages its own list of named pairs. The installed app account writes and edits the comment.

Configuring and applying pairs requires both **Flair** and **Posts & Comments** moderator permissions, or **Everything**.

## Manage saved pairs

Open the subreddit's menu and choose the action you need.

- **Add flair and comment pair** opens a blank editor. Give the pair a distinct name, choose a post flair, enter the Markdown comment, and select **Save pair**. Multiple pairs can use the same flair.
- **Edit flair and comment pair** lets you choose a saved name and select **Open editor**. If there’s only one pair, its editor opens directly. Change the name, flair, or Markdown and select **Save changes**. The next application uses the updated pair.
- **Delete flair and comment pair** opens a list with no selection. Choose the pair by name and select **Delete pair** to remove it from the Apply menu, or **Cancel** to keep it.

## Apply a pair

Open the post’s menu and select **Apply flair and comment**. Choose a saved pair and select **Review**. If there’s only one pair, its review form opens directly.

The form starts with the pair’s post flair and Markdown. Choose a different flair or edit the comment as needed, then select **Apply**. These edits apply only to this post. **Cancel** leaves the post as it was.

- If the app’s comment is pinned, Apply edits it in place, preserving its link and replies. An identical comment needs no edit.
- If the pin slot is empty, Apply posts and pins a new comment. If you previously unpinned an app comment, you can remove the old copy manually.
- If another account’s comment is pinned, Apply leaves both the pin and the flair alone. Unpin that comment first if you want the app to use the slot.

Apply checks only the first top-level comment in Reddit’s **Top** order. If Reddit times out during submission or pinning, check the post before retrying. A submitted comment may have been left unpinned.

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
