import { context, reddit, type TaskRequest } from '@devvit/web/server';
import { isT3, type MenuItemRequest, type OnPostFlairUpdateRequest, type TriggerResponse, type UiResponse } from '@devvit/web/shared';
import { Hono } from 'hono';
import { choosePair, reviewPair, submitPair } from './apply';
import { chooseSavedPair, configureSave, deleteSelectedPair, editSelectedPair, pairEditor } from './config';
import { restoreProtectedFlair } from './protectedFlair';

export const app = new Hono();

// Both the flair trigger and a deferred check run without a moderator session.
app.post('/internal/restore-flair', async (c) => {
  try {
    const request = await c.req.json<OnPostFlairUpdateRequest | TaskRequest<{ postId: string }>>();
    const postId = 'type' in request ? request.post?.id : request.data?.postId;
    if (isT3(postId)) await restoreProtectedFlair(postId);
    return c.json<TriggerResponse>({});
  } catch (error) {
    console.error('Could not process the post flair update', error);
    return c.json({}, 503);
  }
});

app.use('/internal/*', async (c, next) => {
  const { userId, subredditName } = context;
  if (userId && subredditName) {
    const username = context.username ?? (await reddit.getUserById(userId))?.username;
    if (username) {
      const moderators = await reddit.getModerators({ subredditName, username }).all();
      const moderator = moderators.find((mod) => mod.id === userId);
      if (moderator) {
        const permissions = moderator.moderatorInfo.modPermissions;
        if (permissions.includes('all') || (permissions.includes('flair') && permissions.includes('posts'))) {
          return next();
        }
        return c.json<UiResponse>({ showToast: 'This action requires both Flair and Posts & Comments moderator permissions.' });
      }
    }
  }
  return c.json<UiResponse>({ showToast: 'Only moderators of this community can use this action.' });
});

app.post('/internal/menu/add', async (c) => c.json(await pairEditor()));
app.post('/internal/menu/delete', async (c) => c.json(await chooseSavedPair('delete')));
app.post('/internal/form/edit', async (c) => c.json(await editSelectedPair(await c.req.json())));
app.post('/internal/form/delete', async (c) => c.json(await deleteSelectedPair(await c.req.json())));
app.post('/internal/form/save', async (c) => c.json(await configureSave(await c.req.json())));

app.post('/internal/menu/edit', async (c) => {
  const { location, targetId } = await c.req.json<MenuItemRequest>();
  if (location !== 'subreddit' || targetId !== context.subredditId) {
    return c.json<UiResponse>({ showToast: 'Open this action from the subreddit menu.' });
  }
  return c.json(await chooseSavedPair('edit'));
});

app.post('/internal/menu/apply', async (c) => {
  const { location, targetId } = await c.req.json<MenuItemRequest>();
  if (location !== 'post' || typeof targetId !== 'string' || !isT3(targetId) ||
      (context.postId && context.postId !== targetId)) {
    return c.json<UiResponse>({ showToast: 'Open this action from the post you want to flair.' });
  }
  return c.json(await choosePair(targetId));
});

app.post('/internal/form/review', async (c) => c.json(await reviewPair(await c.req.json(), context.postId)));
app.post('/internal/form/apply', async (c) => c.json(await submitPair(await c.req.json(), context.postId)));

app.onError((error, c) => {
  console.error('ModTeamNotes request failed', c.req.path, error.message);
  return c.json<UiResponse>({ showToast: 'The app could not complete this action. Reopen the menu and try again.' });
});
