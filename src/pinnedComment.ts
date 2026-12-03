import { context, reddit, type Comment } from '@devvit/web/server';
import type { T3, UiResponse } from '@devvit/web/shared';

export async function readPin(postId: T3): Promise<Comment | 'occupied' | undefined> {
  // Reddit puts the sticky first in Top order. Read only that top-level result.
  const listing = reddit.getComments({ postId, sort: 'top', depth: 1, pageSize: 1, limit: 1 });
  for await (const first of listing) {
    if (first.stickied && first.parentId === postId && first.postId === postId && !first.removed && !first.spam) {
      return first.authorName.toLowerCase() === context.appSlug.toLowerCase() ? first : 'occupied';
    }
    break;
  }
  return undefined;
}

export async function updatePinnedComment(postId: T3, markdown: string): Promise<UiResponse> {
  const success = { showToast: 'Flair applied and pinned app comment is up to date.' };
  const changed = { showToast: 'Flair applied. The pinned comment changed during this action. Check the post.' };
  try {
    // A moderator can change the pin while Reddit is applying the flair.
    const existing = await readPin(postId);
    if (existing === 'occupied') return changed;
    if (existing?.locked && existing.body === markdown) return success;

    const comment = existing ?? await reddit.submitComment({ id: postId, text: markdown, runAs: 'APP' });
    if (!comment.locked) await comment.lock();
    if (existing && comment.body !== markdown) await comment.edit({ text: markdown });

    const pin = await readPin(postId);
    if (pin) return pin !== 'occupied' && pin.id === comment.id && pin.locked ? success : changed;
    if (existing) return changed;
    await comment.distinguish(true);
    if (comment.stickied) return success;
  } catch (error) {
    // Devvit 0.15.6 uses this error for an explicit Reddit submission rejection.
    if (error instanceof Error && error.message === 'failed to reply to comment') {
      return { showToast: 'Flair applied. Reddit rejected the comment. Check the pair and reopen the action to retry.' };
    }
    console.error('Could not update the pinned app comment', postId, error);
  }
  return { showToast: 'Flair applied. The app could not confirm the comment is pinned and locked. Check the post before retrying.' };
}
