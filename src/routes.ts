import { context, reddit } from '@devvit/web/server';
import { isT3, type MenuItemRequest, type UiResponse } from '@devvit/web/shared';
import { Hono } from 'hono';
import { choosePair, submitPair } from './apply';
import { configure, configureManage, configureSave } from './config';

export const app = new Hono();

app.use('/internal/*', async (c, next) => {
  const { userId, subredditName } = context;
  if (userId && subredditName) {
    const username = context.username ?? (await reddit.getUserById(userId))?.username;
    if (username) {
      const moderators = await reddit.getModerators({ subredditName, username }).all();
      if (moderators.some((mod) => mod.id === userId)) return next();
    }
  }
  return c.json<UiResponse>({ showToast: 'Only moderators of this community can use this action.' });
});

app.post('/internal/menu/configure', async (c) => c.json(await configure()));
app.post('/internal/form/manage', async (c) => c.json(await configureManage(await c.req.json())));
app.post('/internal/form/save', async (c) => c.json(await configureSave(await c.req.json())));

app.post('/internal/menu/apply', async (c) => {
  const { location, targetId } = await c.req.json<MenuItemRequest>();
  if (location !== 'post' || typeof targetId !== 'string' || !isT3(targetId) ||
      (context.postId && context.postId !== targetId)) {
    return c.json<UiResponse>({ showToast: 'Open this action from the post you want to flair.' });
  }
  return c.json(await choosePair(targetId));
});

app.post('/internal/form/apply', async (c) => c.json(await submitPair(await c.req.json(), context.postId)));

app.onError((error, c) => {
  console.error('Flair and comment request failed', c.req.path, error.message);
  return c.json<UiResponse>({ showToast: 'The app could not complete this action. Reopen the menu and try again.' });
});
