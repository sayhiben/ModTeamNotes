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

function recoveryForm(pair: Pair, value: string, description: string, reference: string): UiResponse {
  return {
    showForm: {
      name: 'applyPair',
      form: {
        title: 'Find existing app comment', description, acceptLabel: 'Apply', cancelLabel: 'Cancel',
        fields: [
          {
            type: 'select', name: 'pair', label: 'Saved pair', required: true,
            options: [{ label: pair.label, value }], defaultValue: [value],
          },
          {
            type: 'string', name: 'commentReference', label: 'Existing app comment permalink or ID',
            defaultValue: reference,
          },
          {
            type: 'boolean', name: 'confirmCreate', label: 'I checked the post. Create a new app comment.',
            defaultValue: false,
          },
        ],
      },
    },
  };
}

export async function submitPair(data: unknown, postId: T3 | undefined): Promise<UiResponse> {
  if (!postId || !context.subredditName) {
    return { showToast: 'Reopen this action from the post you want to update.' };
  }
  const fields = data && typeof data === 'object' ? data : {};
  const selected = 'pair' in fields ? fields.pair : undefined;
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
  const claim = `apply:${postId}:${requestId}`;
  const lock = `apply-lock:${postId}`;
  const owner = randomUUID();
  const acquired = await redis.set(lock, owner, { nx: true, expiration: new Date(Date.now() + 5 * 60_000) });
  if (acquired !== 'OK') return { showToast: 'Another flair and comment action is running on this post. Try again shortly.' };
  try {
    const submitted = { showToast: 'This form was already submitted. Check the post before opening the action again.' };
    if (await redis.get(claim)) return submitted;
    const reference = 'commentReference' in fields && typeof fields.commentReference === 'string' ? fields.commentReference.trim() : '';
    const confirmCreate = 'confirmCreate' in fields && fields.confirmCreate === true;
    const managed = await findManagedComment(postId, reference, confirmCreate);
    if ('showToast' in managed) return managed;
    if ('recovery' in managed) return recoveryForm(pair, selected[0], managed.recovery, reference);
    if (await redis.get(lock) !== owner) return { showToast: 'The action expired while checking this post. Reopen it and try again.' };
    // Claim only when ready to write. A busy post or a recovery form can be retried.
    const claimed = await redis.set(claim, '1', { nx: true, expiration: new Date(Date.now() + 15 * 60_000) });
    if (claimed !== 'OK') return submitted;
    return await applyToPost(postId, subredditName, pair, managed.comment);
  } finally {
    // If this lease expired, a slower handler must not release its successor's lock.
    try {
      const txn = await redis.watch(lock);
      if (await redis.get(lock) === owner) {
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
