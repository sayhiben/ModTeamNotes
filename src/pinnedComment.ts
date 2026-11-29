import { context, reddit, redis, type Comment } from '@devvit/web/server';
import { isT1, type T1, type T3, type UiResponse } from '@devvit/web/shared';
import { currentPin, discoverComment } from './commentDiscovery';

const commentKey = (postId: T3) => `managed-comment:${postId}`;

function isAppComment(comment: Comment, postId: T3): boolean {
  return comment.postId === postId && comment.parentId === postId &&
    !comment.removed && !comment.spam &&
    comment.authorName.toLowerCase() === context.appSlug.toLowerCase();
}

async function getAppComment(postId: T3, id: T1): Promise<Comment | undefined> {
  try {
    const comment = await reddit.getCommentById(id);
    return isAppComment(comment, postId) ? comment : undefined;
  } catch (error) {
    // Devvit 0.15.6 uses this error for an empty /api/info response.
    if (error instanceof Error && error.message === 'not found') return undefined;
    throw error;
  }
}

/** Called under the post lock, before changing the flair. */
export async function findManagedComment(postId: T3, deadline: number): Promise<{ comment?: Comment } | { showToast: string }> {
  const saved = await redis.get(commentKey(postId));
  const known = isT1(saved) ? await getAppComment(postId, saved) : undefined;
  if (known?.stickied) return { comment: known };
  const match = await discoverComment(postId, known?.id, saved === 'creating', deadline);
  if ('showToast' in match) return match;
  if (match.id) {
    const comment = known?.id === match.id ? known : await getAppComment(postId, match.id);
    if (comment) return { comment };
    return { showToast: 'The comment changed during discovery. Reopen the action to check again.' };
  }
  if (saved === 'creating') {
    return { showToast: 'A recent comment submission is unconfirmed. Check the post and try again in a few minutes.' };
  }
  return {};
}

export async function updatePinnedComment(postId: T3, markdown: string, existing?: Comment): Promise<UiResponse> {
  let comment = existing;
  try {
    if (!comment) {
      // The Reddit submission and Redis write cannot be atomic. On an ambiguous
      // response, allow time for Reddit's listing to reveal an accepted comment.
      await redis.set(commentKey(postId), 'creating', { expiration: new Date(Date.now() + 5 * 60_000) });
      try {
        comment = await reddit.submitComment({ id: postId, text: markdown, runAs: 'APP' });
      } catch (error) {
        // Only this SDK error confirms that Reddit returned JSON validation errors.
        if (!(error instanceof Error && error.message === 'failed to reply to comment')) throw error;
        await redis.del(commentKey(postId));
        return { showToast: 'Flair applied. Reddit rejected the comment. Check the pair and reopen the action to retry.' };
      }
    }
    // Remember the ID before editing or pinning, so either operation is retryable.
    await redis.set(commentKey(postId), comment.id);
    if (existing && comment.body !== markdown) await comment.edit({ text: markdown });
    const pin = await currentPin(postId);
    if (pin && pin.id !== comment.id) {
      return { showToast: 'Flair applied. Another comment was pinned during this action. Its pin was preserved.' };
    }
    if (!pin) await comment.distinguish(true);
    if (pin || comment.stickied) return { showToast: 'Flair applied and pinned app comment is up to date.' };
  } catch (error) {
    console.error('Could not update the pinned app comment', postId, error);
  }
  return { showToast: 'Flair applied. The app could not confirm the pinned comment. Reopen the action to retry.' };
}
