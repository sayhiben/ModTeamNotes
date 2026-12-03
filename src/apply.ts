import { randomUUID } from 'node:crypto';
import { context, reddit, redis } from '@devvit/web/server';
import type { T3, UiResponse } from '@devvit/web/shared';
import { flairAndCommentFields, formFields, isId, parseMarkdown, selection } from './forms';
import { getPair, listPairs, type Pair } from './pairs';
import { readPin, updatePinnedComment } from './pinnedComment';

export async function choosePair(postId: T3): Promise<UiResponse> {
  const pairs = await listPairs();
  const first = pairs[0];
  if (!first) {
    return { showToast: 'Choose “Add flair and comment pair” in the subreddit menu first.' };
  }
  const requestId = randomUUID();
  const token = (pair: Pair) => [postId, pair.id, pair.revision, requestId].join('|');
  if (pairs.length === 1) return reviewForm(first, token(first));
  return {
    showForm: {
      name: 'reviewPair',
      form: {
        title: 'Apply flair and comment',
        acceptLabel: 'Review',
        fields: [{
          type: 'select',
          name: 'pair',
          label: 'Saved pair',
          required: true,
          options: pairs.map(pair => ({ label: pair.label, value: token(pair) })),
          defaultValue: [],
        }],
      },
    },
  };
}

async function resolvePair(token: string, postId: T3 | undefined): Promise<
  { pair: Pair; postId: T3; requestId: string } | { showToast: string }
> {
  if (!postId || !context.subredditName) {
    return { showToast: 'Reopen this action from the post you want to update.' };
  }
  const [targetId, id, revision, requestId, extra] = token.split('|');
  if (targetId !== postId || !isId(id) || !isId(revision) || !isId(requestId) || extra !== undefined) {
    return { showToast: 'Reopen the post action and choose a saved pair.' };
  }
  const pair = await getPair(id);
  if (!pair || pair.revision !== revision) {
    return { showToast: 'This pair was changed or deleted. Reopen the action to see the current pairs.' };
  }
  return { pair, postId, requestId };
}

async function reviewForm(pair: Pair, token: string): Promise<UiResponse> {
  const templates = await reddit.getPostFlairTemplates(context.subredditName);
  if (!templates.length) return { showToast: 'Create a post flair in Mod Tools, then open this action again.' };
  return {
    showForm: {
      name: 'applyPair',
      form: {
        title: `Apply “${pair.label}”`,
        description: 'Changes to the flair and comment apply only to this post.',
        acceptLabel: 'Apply',
        cancelLabel: 'Cancel',
        fields: flairAndCommentFields(templates, token, pair),
      },
    },
  };
}

export async function reviewPair(data: unknown, postId: T3 | undefined): Promise<UiResponse> {
  const token = selection(formFields(data).pair);
  if (!token) return { showToast: 'Choose one saved pair.' };
  const selected = await resolvePair(token, postId);
  return 'showToast' in selected ? selected : reviewForm(selected.pair, token);
}

export async function submitPair(data: unknown, targetPost: T3 | undefined): Promise<UiResponse> {
  const fields = formFields(data);
  const [token, flairTemplateId, extra] = selection(fields.flair).split(':');
  if (!token || !flairTemplateId || extra !== undefined) return { showToast: 'Select one post flair.' };
  const selected = await resolvePair(token, targetPost);
  if ('showToast' in selected) return selected;
  const { postId, requestId } = selected;
  const comment = parseMarkdown(fields.markdown);
  if ('showToast' in comment) return comment;
  const { subredditName } = context;
  const templates = await reddit.getPostFlairTemplates(subredditName);
  if (!templates.some((template) => template.id === flairTemplateId)) {
    return { showToast: 'That post flair is no longer available. Reopen the action and choose another.' };
  }
  const claim = `apply:${postId}:${requestId}`;
  const lock = `apply-lock:${postId}`;
  const owner = randomUUID();
  const acquired = await redis.set(lock, owner, { nx: true, expiration: new Date(Date.now() + 5 * 60_000) });
  if (acquired !== 'OK') return { showToast: 'Another flair and comment action is running on this post. Try again shortly.' };
  try {
    const submitted = { showToast: 'This form was already submitted. Check the post before opening the action again.' };
    if (await redis.get(claim)) return submitted;
    if (await readPin(postId) === 'occupied') {
      return { showToast: 'Another account has a pinned comment here. Unpin it before applying this pair.' };
    }
    if (await redis.get(lock) !== owner) return { showToast: 'The action expired while checking this post. Reopen it and try again.' };
    // Claim only when ready to write so a busy form can be retried.
    const claimed = await redis.set(claim, '1', { nx: true, expiration: new Date(Date.now() + 15 * 60_000) });
    if (claimed !== 'OK') return submitted;
    return await applyToPost(postId, subredditName, flairTemplateId, comment.markdown);
  } finally {
    await releaseApplyLock(lock, owner);
  }
}

async function releaseApplyLock(lock: string, owner: string): Promise<void> {
  try {
    const txn = await redis.watch(lock);
    if (await redis.get(lock) !== owner) {
      await txn.unwatch();
      return;
    }
    await txn.multi();
    await txn.del(lock);
    await txn.exec();
  } catch (error) {
    console.error('Could not release the flair and comment lock', lock, error);
  }
}

async function applyToPost(postId: T3, subredditName: string, flairTemplateId: string, markdown: string): Promise<UiResponse> {
  try {
    await reddit.setPostFlair({ subredditName, postId, flairTemplateId });
    // The SDK's flair setter discards the Reddit JSON status, including validation errors.
    const post = await reddit.getPostById(postId);
    if (post.flair?.templateId !== flairTemplateId) {
      return { showToast: 'The post does not show the selected flair. No comment was sent. Check the post before reopening.' };
    }
  } catch {
    return { showToast: 'Reddit did not confirm the flair change. No comment was sent. Check the post before reopening.' };
  }

  return updatePinnedComment(postId, markdown);
}
