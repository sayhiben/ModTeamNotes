import { randomUUID } from 'node:crypto';
import { context, reddit, redis, type Comment } from '@devvit/web/server';
import type { T3, UiResponse } from '@devvit/web/shared';
import { getPair, listPairs, type Pair } from './config';
import { findManagedComment, updatePinnedComment } from './pinnedComment';

export async function choosePair(postId: T3): Promise<UiResponse> {
  const pairs = await listPairs();
  if (!pairs.length) {
    return { showToast: 'Choose “Add flair and comment pair” in the subreddit menu first.' };
  }
  const requestId = randomUUID();
  const options = pairs.map(({ id, revision, label }) => ({
    label,
    value: [postId, id, revision, requestId].join('|'),
  }));
  return {
    showForm: {
      name: 'applyPair',
      form: {
        title: 'Apply flair and comment',
        acceptLabel: 'Apply',
        fields: [{
          type: 'select',
          name: 'pair',
          label: 'Saved pair',
          required: true,
          options,
          defaultValue: options.length === 1 ? [options[0]!.value] : [],
        }],
      },
    },
  };
}

export async function submitPair(data: unknown, postId: T3 | undefined): Promise<UiResponse> {
  const discoveryDeadline = Date.now() + 12_000;
  if (!postId || !context.subredditName) {
    return { showToast: 'Reopen this action from the post you want to update.' };
  }
  const selected = data && typeof data === 'object' && 'pair' in data ? data.pair : undefined;
  if (!Array.isArray(selected) || selected.length !== 1 || typeof selected[0] !== 'string') {
    return { showToast: 'Choose one saved pair.' };
  }
  const [targetId, id, revision, requestId, ...extra] = selected[0].split('|');
  if (targetId !== postId || !id || !revision || requestId?.length !== 36 || extra.length) {
    return { showToast: 'Reopen the post action and choose a saved pair.' };
  }
  const pair = await getPair(id);
  if (!pair || pair.revision !== revision) {
    return { showToast: 'This pair was changed or deleted. Reopen the action to see the current pairs.' };
  }
  const { subredditName } = context;
  const templates = await reddit.getPostFlairTemplates(subredditName);
  if (!templates.some((template) => template.id === pair.flairTemplateId)) {
    return { showToast: 'The saved flair template is gone. Choose “Edit flair and comment pair” in the subreddit menu to replace it.' };
  }
  // The claim outlives Devvit's ten-minute moderator form, so a replay cannot post twice.
  const claimed = await redis.set(`apply:${postId}:${requestId}`, '1', {
    nx: true, expiration: new Date(Date.now() + 15 * 60_000),
  });
  if (claimed !== 'OK') {
    return { showToast: 'This form was already submitted. Check the post before opening the action again.' };
  }
  const lock = `apply-lock:${postId}`;
  const acquired = await redis.set(lock, requestId, { nx: true, expiration: new Date(Date.now() + 5 * 60_000) });
  if (acquired !== 'OK') return { showToast: 'Another flair and comment action is running on this post. Try again shortly.' };
  try {
    const managed = await findManagedComment(postId, discoveryDeadline);
    if ('showToast' in managed) return managed;
    // Discovery may page through a large thread on the first application.
    if (await redis.get(lock) !== requestId) return { showToast: 'The action expired while checking this post. Reopen it and try again.' };
    return await applyToPost(postId, subredditName, pair, managed.comment);
  } finally {
    // If this lease expired, a slower handler must not release its successor's lock.
    try {
      const txn = await redis.watch(lock);
      if (await redis.get(lock) === requestId) {
        await txn.multi();
        await txn.del(lock);
        await txn.exec();
      } else {
        await txn.unwatch();
      }
    } catch (error) {
      console.error('Could not release the flair and comment lock', postId, error);
    }
  }
}

async function applyToPost(postId: T3, subredditName: string, pair: Pair, existing?: Comment): Promise<UiResponse> {
  try {
    await reddit.setPostFlair({ subredditName, postId, flairTemplateId: pair.flairTemplateId });
    // The SDK's flair setter discards the Reddit JSON status, including validation errors.
    const post = await reddit.getPostById(postId);
    if (post.flair?.templateId !== pair.flairTemplateId) {
      return { showToast: 'The post does not show the selected flair. No comment was sent. Check the post before reopening.' };
    }
  } catch {
    return { showToast: 'Reddit did not confirm the flair change. No comment was sent. Check the post before reopening.' };
  }

  return updatePinnedComment(postId, pair.markdown, existing);
}
